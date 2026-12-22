import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { TOKEN, type FakeIssue } from "./fake/sonar.ts";
import { git } from "./helpers.ts";
import { setup } from "./night.ts";

const issue = (key: string, tag = "", extra: Partial<FakeIssue> = {}): FakeIssue => ({
  key,
  file: `src/${key}.py`,
  text: `import ${key}_unused`,
  message: `Remove this unused import. ${tag}`.trim(),
  ...extra,
});

function everyFile(dir: string): string {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && !entry.parentPath.includes(".git") && !entry.name.endsWith(".sqlite"))
    .map((entry) => readFileSync(join(entry.parentPath, entry.name), "utf8"))
    .join("\n");
}

const byKey = (night: Awaited<ReturnType<typeof setup>>) =>
  Object.fromEntries(night.state().results.map((result) => [result.issue.key, result]));

test("policy levels: each finding is handled with the authority the policy gives it", async (t) => {
  const night = await setup(t, [
    issue("minor"),
    issue("major", "", { severity: "MAJOR" }),
    issue("bug", "", { type: "BUG", severity: "MAJOR" }),
    issue("severe", "", { type: "BUG", severity: "CRITICAL" }),
    issue("vuln", "", { type: "VULNERABILITY" }),
    issue("spot", "", { type: "SECURITY_HOTSPOT", severity: "HIGH" }),
    issue("falsepositive", "[false-positive]"),
    issue("unsure", "[unsure]"),
  ], { maxIssues: 20 });
  const before = git(night.source, "rev-parse", "HEAD");
  assert.equal((await night.cli("prepare")).code, 0);

  const doctor = await night.cli("doctor");
  assert.equal(doctor.code, 0, doctor.out);
  assert.match(doctor.out, /ok\s+tirion: tirion \(fake\)/);
  assert.match(doctor.out, /ok\s+quality gate: OK/);

  const listed = await night.cli("triage");
  assert.equal(listed.code, 0, listed.out);
  assert.match(listed.out, /Would look at 8 issue\(s\)/);

  const run = await night.cli("run");
  assert.equal(run.code, 0, run.out);

  const results = byKey(night);
  const summary = Object.fromEntries(
    Object.values(results).map((result) => [result.issue.key, `${result.authority} ${result.outcome}`]),
  );
  assert.deepEqual(summary, {
    minor: "auto waiting",
    major: "verified waiting",
    bug: "verified waiting",
    severe: "approval waiting",
    vuln: "approval waiting",
    spot: "recommend recommended",
    falsepositive: "decline declined",
    unsure: "decline declined",
  });
  assert.match(results.bug!.verification!.join(), /fails without the fix and passes with it/);
  assert.match(results.falsepositive!.reason!, /false positive/);
  assert.match(results.unsure!.reason!, /low confidence/);

  // Recommended and declined findings are investigated and never edited.
  assert.equal(night.investigations().length, 8);
  const edited = night.tirionCalls().map((call) => call.file).sort();
  assert.deepEqual(edited, ["src/bug.py", "src/major.py", "src/minor.py", "src/severe.py", "src/vuln.py"]);
  const [investigation] = night.investigations();
  for (const flag of ["ask", "--output-schema", "--in-process", "fail-on-ask", "apply_patch"]) {
    assert.ok(investigation!.args.includes(flag), flag);
  }
  assert.equal([...night.investigations(), ...night.tirionCalls()].some((call) => call.sawSecret), false);
  assert.equal(git(night.source, "rev-parse", "HEAD"), before, "the user's checkout is untouched");

  const report = night.report();
  assert.match(report, /Status: Finished/);
  assert.match(report, /## Merged \(0\)/);
  assert.match(report, /## Waiting for approval \(5\)/);
  assert.match(report, /## Declined \(2\)/);
  assert.match(report, /## Recommendations \(1\)/);
  assert.deepEqual(night.sonar.hooks, [report]);

  const log = night.runLog();
  for (const agent of ["triage", "planner", "investigator", "policy", "coder", "verifier", "reporter"]) {
    assert.match(log, new RegExp(`^\\d{4}-\\d\\d-\\d\\dT\\S+ \\[${agent}\\] `, "m"), agent);
  }
  const written = everyFile(night.work) + report + log;
  assert.doesNotMatch(written, new RegExp(`${TOKEN}|secret-hook-path`));
});

test("every bad change is rejected with its reason", async (t) => {
  const night = await setup(
    t,
    [
      issue("good"),
      issue("otherfile", "[other-file]"),
      issue("check", "[break-check]"),
      issue("nochange", "[nochange]"),
      issue("suppress", "[suppress]"),
      issue("big", "[big]"),
      issue("crash", "[crash]"),
      issue("garbled", "[garbled]"),
      issue("meddle", "[meddle]"),
      issue("untested", "[no-test]", { type: "BUG" }),
      issue("useless", "[useless-test]", { type: "BUG" }),
      issue("weaken", "[weaken]", { severity: "MAJOR" }),
    ],
    { maxConsecutiveFailures: 50 },
    { "tests/test_weaken.py": "def test_it():\n    assert 1 == 1\n" },
  );
  await night.cli("prepare");
  const run = await night.cli("run");
  assert.equal(run.code, 0, run.out);

  const results = byKey(night);
  const reason = (key: string) => {
    assert.equal(results[key]!.outcome, "rejected", `${key}: ${results[key]!.reason}`);
    return results[key]!.reason!;
  };
  assert.equal(results.good!.outcome, "waiting");
  assert.match(reason("otherfile"), /touched other files: src\/unwanted\.py/);
  assert.match(reason("check"), /check command exited 1/);
  assert.match(reason("nochange"), /no change was made/);
  assert.match(reason("suppress"), /suppresses the warning/);
  assert.match(reason("big"), /diff too large/);
  assert.match(reason("crash"), /Tirion exited 1/);
  assert.match(reason("garbled"), /unusable investigation/);
  assert.match(reason("meddle"), /investigation changed files/);
  assert.match(reason("untested"), /no test shows the bug/);
  assert.match(reason("useless"), /passes without the fix/);
  assert.match(reason("weaken"), /test or assertion was weakened/);

  assert.equal(night.log().split("\n").length, 2, "only the good fix is left in the history");
  assert.equal(git(night.clone, "status", "--porcelain"), "");
  assert.match(night.report(), /## Rejected by verification \(11\)/);
});

test("a failed gate is sent back to Tirion, then rejected and reverted", async (t) => {
  const night = await setup(t, [issue("gate", "[break-gate]")]);
  await night.cli("prepare");
  const run = await night.cli("run");
  assert.equal(run.code, 0, run.out);

  const calls = night.tirionCalls();
  assert.equal(calls.length, 2, "maxAttempts is 2");
  assert.match(calls[1]!.prompt, /^Correct your fix/);
  assert.match(calls[1]!.prompt, /quality gate ERROR: new_violations/);
  const result = byKey(night).gate!;
  assert.equal(result.outcome, "rejected");
  assert.match(result.reason!, /quality gate ERROR/);
  assert.equal(result.attempts, 2);
  assert.ok(result.revertedBy);
  assert.equal(night.log().split("\n").length, 3, "one commit and its revert");
  assert.equal(readFileSync(join(night.clone, "src/gate.py"), "utf8"), "keep_first = 1\nimport gate_unused\nkeep_last = 2\n");
  assert.equal(night.sonar.openIssues().length, 1, "re-analysed after the revert");
});

test("a correction that passes leaves one commit", async (t) => {
  const night = await setup(t, [
    issue("check", "[fix-on-retry]"),
    issue("gate", "[fix-on-retry][gate-first]"),
    issue("late", "[no-test-first]", { type: "BUG" }),
  ]);
  await night.cli("prepare");
  const run = await night.cli("run");
  assert.equal(run.code, 0, run.out);
  for (const key of ["check", "gate"]) {
    const result = byKey(night)[key]!;
    assert.deepEqual([result.outcome, result.attempts], ["waiting", 2], `${key}: ${result.reason}`);
  }
  assert.equal(night.log().split("\n").length, 4, "one commit per issue");
  assert.equal(git(night.clone, "status", "--porcelain"), "");
});

test("a provider without structured output is asked for JSON in the prompt", async (t) => {
  const night = await setup(t, [issue("plain")]);
  await night.cli("prepare");
  night.set("no-schema");
  const run = await night.cli("run");
  assert.equal(run.code, 0, run.out);
  assert.equal(byKey(night).plain!.outcome, "waiting");
  assert.equal(night.investigations().length, 2);
  assert.equal(night.investigations()[1]!.args.includes("--output-schema"), false);
});

test("stops after consecutive failures, and the next night does not retry them", async (t) => {
  const night = await setup(
    t,
    [issue("n1", "[nochange]"), issue("n2", "[nochange]"), issue("n3")],
    { maxConsecutiveFailures: 2 },
  );
  await night.cli("prepare");
  const first = await night.cli("run");
  assert.equal(first.code, 1, first.out);
  assert.match(night.report(), /Stopped early: 2 failures in a row/);
  assert.match(night.report(), /## Not attempted \(1\)/);

  const second = await night.cli("run");
  assert.equal(second.code, 0, second.out);
  assert.equal(night.tirionCalls().length, 3, "only n3 was tried the second night");
  assert.match(night.report(), /## Waiting for approval \(1\)/);
  assert.match(night.report(), /rejected on a previous night: no change was made/);
});

test("an unreachable provider pauses the run without failing the issue", async (t) => {
  const night = await setup(t, [issue("first"), issue("second", "[unreachable]")]);
  await night.cli("prepare");
  night.set("unreachable");
  const paused = await night.cli("run");
  assert.equal(paused.code, 75, paused.out);
  assert.match(night.report(), /Paused: the model provider is unreachable/);
  assert.equal(night.state().results.length, 1);
  assert.ok(night.state().waitMs > 0);

  night.clear("unreachable");
  const resumed = await night.cli("run");
  assert.equal(resumed.code, 0, resumed.out);
  assert.match(night.report(), /## Waiting for approval \(2\)/);
  // first: once. second: two attempts before pausing, one after.
  assert.equal(night.tirionCalls().length, 4);
});

test("a quality gate that already fails stops the night before Tirion is called", async (t) => {
  const night = await setup(t, [issue("x"), issue("y", "", { text: "BREAK_GATE" })]);
  await night.cli("prepare");
  const { code, out } = await night.cli("run");
  assert.equal(code, 1, out);
  assert.equal(night.investigations().length + night.tirionCalls().length, 0);
  assert.match(night.report(), /quality gate is already ERROR/);
});

test("a check command that already fails stops the night before Tirion is called", async (t) => {
  const night = await setup(t, [issue("x")], { checkCommand: "node missing.cjs" });
  await night.cli("prepare");
  const run = await night.cli("run");
  assert.equal(run.code, 1, run.out);
  assert.equal(night.investigations().length + night.tirionCalls().length, 0);
  assert.match(night.report(), /fails before any change/);
});
