/** Pull the plug: kill a run part way, start it again, and check nothing is lost or redone. */
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { FakeIssue } from "./fake/sonar.ts";
import { git } from "./helpers.ts";
import { isAlive, setup } from "./night.ts";

const issues: FakeIssue[] = [
  { key: "A", file: "src/a.py", text: "import a_unused" },
  { key: "B", file: "src/b.py", text: "import b_unused", message: "Remove this unused import. [hang]" },
  { key: "C", file: "src/c.py", text: "import c_unused" },
];

const callsPerFile = (calls: { file: string }[]) =>
  calls.reduce<Record<string, number>>((count, call) => ({ ...count, [call.file]: (count[call.file] ?? 0) + 1 }), {});

test("killed while Tirion is editing: resumes, discards the half-made change, redoes nothing", async (t) => {
  const night = await setup(t, issues);
  assert.equal((await night.cli("prepare")).code, 0);
  night.set("hang");

  const hung = await night.pullThePlug(async () => {
    const second = await night.cli("run");
    assert.equal(second.code, 2);
    assert.match(second.out, /another Tamnivo run/);
  });
  assert.match(readFileSync(join(night.clone, "src/b.py"), "utf8"), /HALF_MADE/);
  assert.deepEqual(night.state().results.map((result) => [result.issue.key, result.outcome]), [["A", "waiting"]]);

  night.clear("hang");
  const resumed = await night.cli("run");
  assert.equal(resumed.code, 0, resumed.out);
  assert.match(resumed.out, /resuming/);
  assert.equal(await isAlive(hung), false, "the orphaned Tirion is gone");

  assert.deepEqual(callsPerFile(night.tirionCalls()), { "src/a.py": 1, "src/b.py": 2, "src/c.py": 1 });
  assert.deepEqual(night.state().results.map((result) => result.outcome), ["waiting", "waiting", "waiting"]);
  assert.doesNotMatch(git(night.clone, "log", "-p"), /HALF_MADE|left behind/);
  assert.equal(existsSync(join(night.clone, "half-made.tmp")), false);
  assert.equal(git(night.clone, "status", "--porcelain"), "");
  assert.equal(night.log().split("\n").length, 4, "one commit per issue on top of the original");
  assert.match(night.report(), /## Waiting for approval \(3\)/);
  assert.equal(night.sonar.hooks.length, 1);
});

test("killed after the commit, while scanning: the fix is verified, not made again", async (t) => {
  const night = await setup(t, [issues[0]!, issues[2]!]);
  await night.cli("prepare");
  night.set("hang-scan");
  await night.pullThePlug();
  assert.equal(night.log().split("\n").length, 2, "committed before the kill");

  night.clear("hang-scan");
  const resumed = await night.cli("run");
  assert.equal(resumed.code, 0, resumed.out);
  assert.deepEqual(callsPerFile(night.tirionCalls()), { "src/a.py": 1, "src/c.py": 1 });
  assert.equal(night.log().split("\n").length, 3);
  assert.equal(night.sonar.openIssues().length, 0);
});

test("killed while the check command runs: resumes from the inspected change", async (t) => {
  const night = await setup(t, [issues[0]!]);
  await night.cli("prepare");
  night.set("arm-hang-check");
  const hung = await night.pullThePlug();
  night.clear("arm-hang-check");
  night.clear("hang-check");

  const resumed = await night.cli("run");
  assert.equal(resumed.code, 0, resumed.out);
  assert.equal(await isAlive(hung), false, "the orphaned check command is gone");
  assert.equal(night.tirionCalls().length, 1);
  assert.equal(night.state().results[0]?.outcome, "waiting");
  assert.equal(night.log().split("\n").length, 2);
});

test("killed while sending the report: the same night is finished, not a new one started", async (t) => {
  const night = await setup(t, [issues[0]!]);
  await night.cli("prepare");
  night.sonar.webhook.hang = true;
  const run = night.start("run");
  const deadline = Date.now() + 240_000;
  while (!night.sonar.hooks.length) {
    assert.ok(run.child.exitCode === null && Date.now() < deadline, run.output());
    await new Promise((done) => setTimeout(done, 50));
  }
  run.child.kill("SIGKILL");
  await run.done;
  const { runId } = night.state();
  assert.equal(night.state().status, "running");

  night.sonar.webhook.hang = false;
  const resumed = await night.cli("run");
  assert.equal(resumed.code, 0, resumed.out);
  assert.equal(night.state().runId, runId);
  assert.equal(night.state().status, "finished");
  assert.equal(night.tirionCalls().length, 1);
  assert.equal(night.sonar.hooks.length, 2);
  assert.match(night.report(), /## Waiting for approval \(1\)/);
});

test("killed during the cooldown: the finished issue stays finished and the wait is counted", async (t) => {
  const night = await setup(t, [issues[0]!, issues[2]!], { cooldownMinutes: 0.5 });
  await night.cli("prepare");
  const run = night.start("run");
  const deadline = Date.now() + 240_000;
  // Kill once some of the cooldown has been waited and saved.
  while (!run.output().includes("cooling down") || night.state().waitMs < 1000) {
    assert.ok(run.child.exitCode === null && Date.now() < deadline, run.output());
    await new Promise((done) => setTimeout(done, 50));
  }
  run.child.kill("SIGKILL");
  await run.done;
  const { notBefore } = night.state();

  const resumed = await night.cli("run");
  assert.equal(resumed.code, 0, resumed.out);
  assert.deepEqual(callsPerFile(night.tirionCalls()), { "src/a.py": 1, "src/c.py": 1 });
  assert.ok(night.tirionCalls()[1]!.at >= notBefore, "a restart does not cut the cooldown short");
  const state = night.state();
  assert.ok(state.waitMs >= 1000, `waited ${state.waitMs}ms`);
  assert.match(night.report(), /Time waiting: \d+s \(\d+% of the run/);
});
