/** Delivery by pull request, against a fake GitHub that accepts real `git push` over HTTP. */
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { Clone, CloneError } from "../src/clone.ts";
import { GITHUB_TOKEN } from "./fake/github.ts";
import type { FakeIssue } from "./fake/sonar.ts";
import { git, sourceRepo, tempDir } from "./helpers.ts";
import { setup } from "./night.ts";

const issue = (key: string, tag = "", extra: Partial<FakeIssue> = {}): FakeIssue => ({
  key,
  file: `src/${key}.py`,
  text: `import ${key}_unused`,
  message: `Remove this unused import. ${tag}`.trim(),
  ...extra,
});

type Night = Awaited<ReturnType<typeof setup>>;
const byKey = (night: Night) => Object.fromEntries(night.state().results.map((result) => [result.issue.key, result]));
const main = (night: Night) => git(night.github.remote, "rev-parse", "main");

function everyFile(dir: string): string {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && !entry.name.endsWith(".sqlite"))
    .map((entry) => readFileSync(join(entry.parentPath, entry.name), "utf8"))
    .join("\n");
}

/** Start a run, wait until the fake GitHub has done the request but not answered, and kill the run. */
async function killAt(night: Night, request: string): Promise<void> {
  Object.assign(night.github.hang, { on: request, reached: false });
  const run = night.start("run");
  const deadline = Date.now() + 240_000;
  while (!night.github.hang.reached) {
    assert.ok(run.child.exitCode === null && Date.now() < deadline, run.output());
    await new Promise((done) => setTimeout(done, 50));
  }
  run.child.kill("SIGKILL");
  await run.done;
  delete night.github.hang.on;
}

test("policy levels: auto and verified are merged, the rest are left, declined or only recommended", async (t) => {
  const issues = [
    issue("smell"),
    issue("major", "", { severity: "MAJOR" }),
    issue("vuln", "", { type: "VULNERABILITY" }),
    issue("spot", "", { type: "SECURITY_HOTSPOT", severity: "HIGH" }),
    issue("falsepositive", "[false-positive]"),
  ];
  const night = await setup(t, issues, {}, {}, {});
  const before = main(night);
  assert.equal((await night.cli("prepare")).code, 0);
  const doctor = await night.cli("doctor");
  assert.equal(doctor.code, 0, doctor.out);
  assert.match(doctor.out, /ok\s+branch protection: main requires sonar-gate/);

  const run = await night.cli("run");
  assert.equal(run.code, 0, run.out);

  const results = byKey(night);
  assert.deepEqual([results.smell!.authority, results.smell!.outcome], ["auto", "merged"], results.smell!.reason);
  assert.deepEqual([results.major!.authority, results.major!.outcome], ["verified", "merged"], results.major!.reason);
  assert.deepEqual([results.vuln!.authority, results.vuln!.outcome], ["approval", "waiting"], results.vuln!.reason);
  assert.deepEqual([results.spot!.authority, results.spot!.outcome], ["recommend", "recommended"]);
  assert.deepEqual([results.falsepositive!.authority, results.falsepositive!.outcome], ["decline", "declined"]);
  assert.match(results.falsepositive!.reason!, /false positive/);
  // Categories take turns: the false positive uses the first turn of the minor smells.
  assert.deepEqual(night.tirionCalls().map((call) => call.file), ["src/major.py", "src/vuln.py", "src/smell.py"]);
  const [first, second, third] = night.github.pulls;
  assert.equal(night.github.pulls.length, 3);
  assert.deepEqual([first!.head, first!.merged], ["tamnivo/major", true]);
  assert.deepEqual([second!.head, second!.merged, second!.state], ["tamnivo/vuln", false, "open"]);
  assert.deepEqual([third!.head, third!.merged], ["tamnivo/smell", true]);
  assert.deepEqual(night.github.branches(), ["main", "tamnivo/major", "tamnivo/smell", "tamnivo/vuln"]);
  assert.equal(git(night.github.remote, "rev-list", "--count", `${before}..main`), "2", "only the merges changed main");
  assert.equal(night.sonar.analyses.length, 3, "Tamnivo uploaded nothing: only CI after each merge did");
  for (const part of [/## Issue/, /## Investigation/, /\*\*approval\*\*/, /## Verification/, /quality gate OK on the pull/]) {
    assert.match(second!.body, part);
  }
  assert.match(night.report(), /## Merged \(2\)/);
  assert.match(night.report(), /## Waiting for approval \(1\)/);
  assert.match(night.report(), /## Declined \(1\)/);
  assert.match(night.report(), /## Recommendations \(1\)/);

  assert.equal(night.github.requests.includes("token sent with a fetch"), false);
  assert.equal([...night.investigations(), ...night.tirionCalls()].some((call) => call.sawSecret), false);
  const written = everyFile(night.work) + night.report() + night.runLog() + JSON.stringify(night.github.pulls);
  const header = Buffer.from(`x-access-token:${GITHUB_TOKEN}`).toString("base64");
  assert.equal(written.includes(GITHUB_TOKEN) || written.includes(header), false);

  // The next night leaves the open pull request alone.
  const again = await night.cli("run");
  assert.equal(again.code, 0, again.out);
  assert.equal(night.github.pulls.length, 3);
  assert.match(night.report(), /already has a pull request waiting/);
});

test("a failed gate on the pull request is sent back, then rejected and the request closed", async (t) => {
  const night = await setup(t, [issue("gate", "[break-gate]")], {}, {}, {});
  const before = main(night);
  await night.cli("prepare");
  const run = await night.cli("run");
  assert.equal(run.code, 0, run.out);

  const calls = night.tirionCalls();
  assert.equal(calls.length, 2);
  for (const output of [/quality gate ERROR: new_violations/, /CI-SUMMARY/, /ANNOTATION from CI/]) {
    assert.match(calls[1]!.prompt, output);
  }
  assert.equal(byKey(night).gate!.outcome, "rejected");
  const [pull] = night.github.pulls;
  assert.equal(night.github.pulls.length, 1);
  assert.deepEqual([pull!.state, pull!.merged], ["closed", false]);
  assert.match(pull!.comments.join(), /rejected this change: .*quality gate ERROR/);
  assert.equal(git(night.github.remote, "rev-list", "--count", "main..tamnivo/gate"), "2", "a correction is a new commit");
  assert.equal(main(night), before);
});

test("the next night starts from the base branch, not from a rejected change", async (t) => {
  const night = await setup(t, [issue("bad", "[break-check]"), issue("good")], { maxIssues: 1 }, {}, {});
  await night.cli("prepare");
  await night.cli("run");
  assert.equal(byKey(night).bad!.outcome, "rejected");

  const second = await night.cli("run");
  assert.equal(second.code, 0, second.out);
  assert.equal(byKey(night).good!.outcome, "merged", night.report());
});

test("no merge without branch protection", async (t) => {
  const night = await setup(t, [issue("smell")], {}, {}, { required: null });
  const before = main(night);
  await night.cli("prepare");
  const doctor = await night.cli("doctor");
  assert.equal(doctor.code, 1, doctor.out);
  assert.match(doctor.out, /fail\s+branch protection/);

  const run = await night.cli("run");
  assert.equal(run.code, 0, run.out);
  const result = byKey(night).smell!;
  assert.equal(result.outcome, "waiting");
  assert.match(result.reason!, /not protected with required status checks/);
  assert.equal(night.github.pulls[0]!.merged, false);
  assert.equal(main(night), before);
  assert.equal(night.github.requests.some((request) => request.startsWith("PUT ")), false);
});

test("no merge while a check or the analysis is missing, pending or unknown", async (t) => {
  const night = await setup(t, ["missing", "pending", "neutral", "unanalysed"].map((key) => issue(key)), {}, {}, {
    ci: {
      "tamnivo/missing": "missing",
      "tamnivo/pending": "pending",
      "tamnivo/neutral": "neutral",
      "tamnivo/unanalysed": "no-analysis",
    },
  });
  const before = main(night);
  await night.cli("prepare");
  const run = await night.cli("run");
  assert.equal(run.code, 0, run.out);

  const results = byKey(night);
  for (const [key, reason] of [
    ["missing", /check sonar-gate is missing/],
    ["pending", /check sonar-gate is still pending/],
    ["neutral", /sonar-gate did not succeed/],
    ["unanalysed", /no analysis of this commit/],
  ] as const) {
    assert.equal(results[key]!.outcome, "waiting", key);
    assert.match(results[key]!.reason!, reason);
  }
  assert.equal(night.github.pulls.some((pull) => pull.merged), false);
  assert.equal(main(night), before);
});

test("another repository is never touched", async (t) => {
  const night = await setup(t, [issue("smell")], {}, {}, { fullName: "upstream/lib" });
  await night.cli("prepare");
  const run = await night.cli("run");
  assert.equal(run.code, 1, run.out);
  assert.match(run.out, /refusing to act on upstream\/lib: the configured one is me\/lib/);
  assert.equal(night.tirionCalls().length, 0);
  assert.equal(night.github.pushes.length + night.github.pulls.length, 0);

  // A clone made from somewhere else is not pushed from either.
  night.github.settings.fullName = "me/lib";
  git(night.clone, "remote", "set-url", "origin", night.source);
  const other = await night.cli("run");
  assert.equal(other.code, 1, other.out);
  assert.match(other.out, /the clone was made from/);
  assert.equal(night.github.pushes.length, 0);
});

test("only a tamnivo/ branch can be pushed, and no git setting can redirect it", (t) => {
  const dir = tempDir(t);
  const source = sourceRepo(join(dir, "mine"), { "a.py": "x\n" });
  const clone = Clone.create(join(dir, "work"), source, "main", false);
  const url = "https://github.com/me/lib.git";
  for (const branch of ["main", "tamnivo/../main", "tamnivo/a:main", "+tamnivo/a"]) {
    assert.throws(() => clone.pushBranch(url, clone.head(), branch, "main", "t"), CloneError, branch);
  }
  clone.git("config", "url.https://github.com/upstream/.pushInsteadOf", "https://github.com/me/");
  assert.throws(() => clone.pushBranch(url, clone.head(), "tamnivo/a", "main", "t"), /insteadOf/);
});

test("killed after opening the pull request and after merging it: nothing is done twice", async (t) => {
  const night = await setup(t, [issue("smell")], {}, {}, {});
  const before = main(night);
  await night.cli("prepare");
  await killAt(night, "POST /pulls");
  assert.equal(night.github.pulls.length, 1);
  await killAt(night, "PUT /pulls/1/merge");

  const resumed = await night.cli("run");
  assert.equal(resumed.code, 0, resumed.out);
  assert.match(resumed.out, /resuming/);
  assert.equal(night.github.pulls.length, 1);
  assert.deepEqual(night.github.branches(), ["main", "tamnivo/smell"]);
  assert.equal(git(night.github.remote, "rev-list", "--count", `${before}..main`), "1");
  assert.equal(night.tirionCalls().length, 1);
  assert.equal(byKey(night).smell!.outcome, "merged");
});

test("killed while Tirion corrects a pushed change: same branch, same pull request", async (t) => {
  const night = await setup(t, [issue("gate", "[fix-on-retry][gate-first]")], {}, {}, {});
  await night.cli("prepare");
  night.set("hang-retry");
  await night.pullThePlug();
  night.clear("hang-retry");

  const resumed = await night.cli("run");
  assert.equal(resumed.code, 0, resumed.out);
  assert.equal(night.github.pulls.length, 1);
  assert.deepEqual(night.github.branches(), ["main", "tamnivo/gate"]);
  assert.equal(byKey(night).gate!.outcome, "merged", byKey(night).gate!.reason);
  assert.equal(night.github.read("tamnivo/gate", "src/gate.py"), "keep_first = 1\nkeep_last = 2");
});
