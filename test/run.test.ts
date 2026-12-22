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

test("a night: safe fixes are kept, every bad one is rejected with its reason", async (t) => {
  const night = await setup(
    t,
    [
      issue("good1"),
      issue("good2", "", { severity: "INFO" }),
      issue("otherfile", "[other-file]"),
      issue("check", "[break-check]"),
      issue("gate", "[break-gate]"),
      issue("nochange", "[nochange]"),
      issue("suppress", "[suppress]"),
      issue("big", "[big]"),
      issue("crash", "[crash]"),
      issue("major", "", { severity: "MAJOR" }),
      issue("notallowed", "", { rule: "python:S3776" }),
      issue("intest", "", { file: "tests/intest.py" }),
    ],
    { maxConsecutiveFailures: 50 },
  );
  const before = git(night.source, "rev-parse", "HEAD");
  assert.equal((await night.cli("prepare")).code, 0);

  const doctor = await night.cli("doctor");
  assert.equal(doctor.code, 0, doctor.out);
  assert.match(doctor.out, /ok\s+tirion: tirion \(fake\)/);
  assert.match(doctor.out, /ok\s+quality gate: OK/);
  const listed = await night.cli("triage");
  assert.equal(listed.code, 0, listed.out);
  assert.match(listed.out, /Would fix 9 issue\(s\)/);

  const run = await night.cli("run");
  assert.equal(run.code, 0, run.out);

  const results = Object.fromEntries(night.state().results.map((result) => [result.issue.key, result]));
  assert.deepEqual(
    Object.values(results).filter((result) => result.outcome === "fixed").map((result) => result.issue.key).sort(),
    ["good1", "good2"],
  );
  assert.match(results.otherfile!.reason!, /touched other files: src\/unwanted\.py/);
  assert.match(results.check!.reason!, /check command exited 1/);
  assert.match(results.gate!.reason!, /quality gate ERROR: new_violations/);
  assert.match(results.nochange!.reason!, /no change was made/);
  assert.match(results.suppress!.reason!, /suppresses the warning/);
  assert.match(results.big!.reason!, /diff too large/);
  assert.match(results.crash!.reason!, /Tirion exited 1/);
  assert.ok(results.gate!.revertedBy, "the commit that failed the gate is reverted");

  // Two fixes, plus one commit and its revert. No other bad change survives.
  assert.equal(night.log().split("\n").length, 1 + 2 + 2);
  assert.equal(readFileSync(join(night.clone, "src/gate.py"), "utf8"), "keep_first = 1\nimport gate_unused\nkeep_last = 2\n");
  assert.equal(git(night.clone, "status", "--porcelain"), "");
  assert.equal(night.sonar.openIssues().some((open) => open.key === "gate"), true, "re-analysed after the revert");
  assert.equal(git(night.source, "rev-parse", "HEAD"), before, "the user's checkout is untouched");
  assert.equal(git(night.source, "status", "--porcelain"), "");

  const calls = night.tirionCalls();
  assert.equal(calls.length, 9, calls.map((call) => call.file).join(" "));
  assert.equal(calls.some((call) => call.sawSecret), false);
  for (const flag of ["--in-process", "--no-subagents", "fail-on-ask"]) assert.ok(calls[0]!.args.includes(flag), flag);

  const report = night.report();
  assert.match(report, /Status: Finished/);
  assert.match(report, /## Fixed \(2\)/);
  assert.match(report, /## Failed \(7\)/);
  assert.match(report, /1 × severity above MINOR/);
  assert.match(report, /1 × test or CI file/);
  assert.match(report, /Time working: /);
  assert.deepEqual(night.sonar.hooks, [report]);

  const written = everyFile(night.work) + report;
  assert.doesNotMatch(written, new RegExp(`${TOKEN}|secret-hook-path`));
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
  assert.match(night.report(), /## Fixed \(1\)/);
  assert.match(night.report(), /failed on a previous night: no change was made/);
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
  assert.match(night.report(), /## Fixed \(2\)/);
  // first: once. second: two attempts before pausing, one after.
  assert.equal(night.tirionCalls().length, 4);
});

test("a quality gate that already fails stops the night before Tirion is called", async (t) => {
  const night = await setup(t, [issue("x"), issue("y", "", { text: "BREAK_GATE", rule: "python:S3776" })]);
  await night.cli("prepare");
  const run = night.start("run");
  const { code, out } = await run.done;
  assert.equal(code, 1, out);
  assert.equal(night.tirionCalls().length, 0);
  assert.match(night.report(), /quality gate is already ERROR/);
});

test("a check command that already fails stops the night before Tirion is called", async (t) => {
  const night = await setup(t, [issue("x")], { checkCommand: "node missing.cjs" });
  await night.cli("prepare");
  const run = await night.cli("run");
  assert.equal(run.code, 1, run.out);
  assert.equal(night.tirionCalls().length, 0);
  assert.match(night.report(), /fails before any change/);
});
