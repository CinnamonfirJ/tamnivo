import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { delimiter, join, resolve, sep } from "node:path";
import { test } from "node:test";
import { Clone, CloneError } from "../src/clone.ts";
import { exec, killOrphan, programPath } from "../src/exec.ts";
import { allowedPath, PathError } from "../src/fsx.ts";
import type { Outcome } from "../src/memory.ts";
import { plan } from "../src/planner.ts";
import { acquireLock, loadState, LockedError, newRunState, StateStore } from "../src/state.ts";
import type { Candidate } from "../src/triage.ts";
import { git, sourceRepo, tempDir, write } from "./helpers.ts";

test("the clone is separate from the user's checkout and cannot push", (t) => {
  const dir = tempDir(t);
  const source = sourceRepo(join(dir, "mine"), { "a.py": "import os\n" });
  const before = git(source, "rev-parse", "HEAD");
  const work = join(dir, "work");
  const clone = Clone.create(work, source, "main", false);

  write(clone.dir, "a.py", "\n");
  clone.commit(["a.py"], "change\n\nTamnivo-Issue: K");
  assert.equal(git(source, "rev-parse", "HEAD"), before);
  assert.equal(readFileSync(join(source, "a.py"), "utf8"), "import os\n");
  assert.throws(() => clone.git("push", "origin", "main"), CloneError);
  assert.equal(git(source, "rev-parse", "HEAD"), before);

  assert.equal(clone.findCommit(before, "Tamnivo-Issue: K"), clone.head());
  const reverted = clone.revert(clone.head());
  assert.equal(clone.revert(git(clone.dir, "rev-parse", "HEAD~1")), reverted, "reverting twice does nothing");
});

test("squashing two attempts makes the same commit when it is repeated", async (t) => {
  const dir = tempDir(t);
  const source = sourceRepo(join(dir, "mine"), { "a.py": "a\n" });
  const clone = Clone.create(join(dir, "work"), source, "main", false);
  const base = clone.head();
  write(clone.dir, "a.py", "first\n");
  clone.commit(["a.py"], "first");
  write(clone.dir, "a.py", "second\n");
  const tip = clone.commit(["a.py"], "second");

  const squashed = clone.squash(base, tip, "both");
  await new Promise((done) => setTimeout(done, 1100)); // commit dates count whole seconds
  assert.equal(clone.squash(base, tip, "both"), squashed);
  assert.equal(clone.head(), squashed);
  assert.equal(git(clone.dir, "rev-list", "--count", `${base}..HEAD`), "1");
});

test("a checkout Tamnivo did not make is refused", (t) => {
  const dir = tempDir(t);
  const source = sourceRepo(join(dir, "mine"), { "a.py": "x = 1\n" });
  const work = join(dir, "work");
  sourceRepo(join(work, "clone"), { "keep.txt": "precious\n" });
  assert.throws(() => Clone.open(work), CloneError);
  assert.throws(() => Clone.create(work, source, undefined, false), /already exists/);
  assert.throws(() => Clone.create(work, source, undefined, true), CloneError);
  assert.ok(existsSync(join(work, "clone", "keep.txt")));
});

test("discarding keeps only the wanted change", (t) => {
  const dir = tempDir(t);
  const source = sourceRepo(join(dir, "mine"), { "a.py": "a\n", "b.py": "b\n" });
  const clone = Clone.create(join(dir, "work"), source, undefined, false);
  write(clone.dir, "a.py", "changed\n");
  write(clone.dir, "b.py", "changed\n");
  write(clone.dir, "new/[odd] name.txt", "x\n");
  clone.discardChangesExcept("a.py");
  assert.deepEqual(clone.changes(), [{ status: " M", path: "a.py" }]);
  clone.discardChanges();
  assert.deepEqual(clone.changes(), []);
});

test("two runs cannot share one state", (t) => {
  const dir = tempDir(t);
  const release = acquireLock(dir);
  assert.throws(() => acquireLock(dir), LockedError);
  release();
  acquireLock(dir)();
});

test("an unfinished step is not saved, but the time it took is", async (t) => {
  const dir = tempDir(t);
  const store = new StateStore(dir, newRunState());
  store.commit();
  store.state.note = "half way through a step";
  store.setPhase("wait");
  await new Promise((done) => setTimeout(done, 30));
  store.tick();
  const saved = loadState(dir);
  assert.equal(saved?.note, undefined);
  assert.ok((saved?.waitMs ?? 0) >= 20);
});

test("the plan takes turns between categories and rules, and caps each rule", () => {
  const found = (key: string, rule: string, file: string, line: number, type: Candidate["type"], severity: string) =>
    ({ key, rule, file, line, type, severity, message: "m", test: false }) satisfies Candidate;
  const issues = [
    found("bug1", "java:S2259", "B.java", 40, "BUG", "MAJOR"),
    found("bug2", "java:S2259", "B.java", 30, "BUG", "MAJOR"),
    found("bug3", "java:S2259", "B.java", 20, "BUG", "MAJOR"),
    found("bug4", "java:S2259", "B.java", 10, "BUG", "MAJOR"),
    found("leak", "java:S2095", "C.java", 5, "BUG", "MAJOR"),
    found("complex", "java:S3776", "D.java", 5, "CODE_SMELL", "MAJOR"),
    found("import1", "java:S1128", "A.java", 20, "CODE_SMELL", "MINOR"),
    found("import2", "java:S1128", "A.java", 10, "CODE_SMELL", "MINOR"),
  ];
  const planned = (maxIssues: number, history: Outcome[] = []) => {
    const result = plan(issues, history, { maxIssues, maxPerRule: 3, retryFailed: false, isInClone: () => false });
    return { queue: result.queue.map((issue) => issue.key), skipped: result.skipped.map((item) => [item.issue.key, item.reason]) };
  };

  assert.deepEqual(planned(20), {
    queue: ["import1", "bug1", "complex", "import2", "leak", "bug2", "bug3"],
    skipped: [["bug4", "over tonight's limit of 3 for rule java:S2259"]],
  });
  assert.deepEqual(planned(3).queue, ["import1", "bug1", "complex"]);
  // A settled issue takes neither a turn nor a place under its rule's limit.
  const settled: Outcome = {
    runId: "n", issueKey: "bug1", rule: "java:S2259", file: "B.java", outcome: "rejected", blocking: true, reason: "r",
  };
  assert.deepEqual(planned(20, [settled]).queue, ["import1", "bug2", "complex", "import2", "leak", "bug3", "bug4"]);
});

test("state paths stay out of system folders", (t) => {
  const dir = tempDir(t);
  assert.equal(allowedPath(join(dir, "a", "..", "b")), join(dir, "b"));
  const outside = resolve(sep, "tamnivo-outside", "work");
  assert.throws(() => allowedPath(outside), PathError);
  assert.throws(() => acquireLock(outside), PathError);
});

test("programs are never looked up in relative PATH entries", () => {
  assert.match(programPath("git", [".", process.env.PATH].join(delimiter)), /git(\.exe)?$/);
  assert.throws(() => programPath("git", [".", "", "bin"].join(delimiter)), /not found/);
});

test("exec reports exit codes, output and timeouts", async (t) => {
  const cwd = tempDir(t);
  const options = { cwd, env: process.env, timeoutMs: 20_000 };
  const failed = await exec([process.execPath, "-e", "console.error('nope'); process.exit(3)"], options);
  assert.equal(failed.code, 3);
  assert.match(failed.output, /nope/);
  assert.equal((await exec("exit 0", { ...options, shell: true })).code, 0);
  const slow = await exec([process.execPath, "-e", "setTimeout(() => {}, 60000)"], { ...options, timeoutMs: 500 });
  assert.equal(slow.timedOut, true);
});

test("a child left behind by a killed run is killed, a stranger with a reused pid is not", async (t) => {
  const dir = tempDir(t);
  const record = join(dir, "child.json");
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], {
    stdio: "ignore",
    detached: process.platform !== "win32",
  });
  const exited = new Promise((done) => child.on("exit", done));
  t.after(() => void child.kill("SIGKILL"));

  writeFileSync(record, JSON.stringify({ pid: child.pid, startedAt: Date.now() - 3_600_000 }));
  killOrphan(record);
  assert.doesNotThrow(() => process.kill(child.pid as number, 0), "a different start time means a different process");

  writeFileSync(record, JSON.stringify({ pid: child.pid, startedAt: Date.now() }));
  killOrphan(record);
  await exited;
  assert.equal(existsSync(record), false);
});
