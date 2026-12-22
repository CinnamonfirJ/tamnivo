import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parseConfig } from "../src/config.ts";
import { CrewMemory, type Outcome } from "../src/memory.ts";
import { plan } from "../src/planner.ts";
import type { Issue } from "../src/sonar.ts";
import { filePathOf, triage, type Candidate } from "../src/triage.ts";

const config = parseConfig(
  { target: { repository: "https://example.test/r.git" }, sonar: { organization: "o", projectKey: "p" }, checkCommand: "x" },
  ".",
);

function issue(overrides: Partial<Issue> = {}): Issue {
  return {
    key: "K1", rule: "java:S1128", severity: "MINOR", type: "CODE_SMELL",
    component: "p:src/main/java/A.java", line: 3, message: "Remove this unused import.", ...overrides,
  };
}

function candidate(key: string, overrides: Partial<Candidate> = {}): Candidate {
  return {
    key, rule: "java:S1128", severity: "MINOR", type: "CODE_SMELL", file: "A.java", line: 1, message: "m", test: false,
    ...overrides,
  };
}

test("triage reads every kind of finding and keeps the crew out of CI and build files", () => {
  const result = triage(
    [
      issue({ key: "smell" }),
      issue({ key: "major", severity: "MAJOR", rule: "java:S3776" }),
      issue({ key: "bug", type: "BUG", severity: "BLOCKER" }),
      issue({ key: "vuln", type: "VULNERABILITY" }),
      issue({ key: "spot", type: "SECURITY_HOTSPOT", severity: "HIGH" }),
      issue({ key: "intest", component: "p:src/test/java/ATest.java" }),
      issue({ component: "p:.github/scripts/a.js" }),
      issue({ component: "p:pom.xml" }),
      issue({ component: "p:../outside.java" }),
      issue({ line: undefined }),
      issue({ key: "bad key; rm" }),
    ],
    config,
  );
  assert.deepEqual(result.eligible.map((item) => item.key), ["smell", "major", "bug", "vuln", "spot", "intest"]);
  assert.deepEqual(result.eligible.filter((item) => item.test).map((item) => item.key), ["intest"]);
  assert.equal(result.rejected["CI, build or analysis settings"], 2);
  assert.equal(result.rejected["unusable file path"], 1);
});

test("paths that could leave the clone or reach .git are refused", () => {
  for (const file of ["../a", "a/../../b", "/etc/passwd", "C:/x", "a\\b", ".git/config", "a//b", ""]) {
    assert.equal(filePathOf(`p:${file}`, "p"), undefined, file);
  }
  assert.equal(filePathOf("other:a.ts", "p"), undefined);
  assert.equal(filePathOf("p:src/a.ts", "p"), "src/a.ts");
});

test("the plan is ordered, bottom-up within a file, and capped", () => {
  const { queue, skipped } = plan(
    [candidate("low", { line: 2 }), candidate("high", { line: 90 }), candidate("info", { severity: "INFO", file: "Z.java" }), candidate("late", { file: "B.java" })],
    [],
    { maxIssues: 3, maxPerRule: 3, retryFailed: false, isInClone: () => false },
  );
  assert.deepEqual(queue.map((item) => item.key), ["info", "high", "low"]);
  assert.match(skipped[0]!.reason, /limit of 3/);
});

test("memory survives between nights and steers the plan", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "tamnivo-mem-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "memory.json");
  const first = await CrewMemory.open(path, "p");
  const base: Outcome = { runId: "n1", issueKey: "bad", rule: "java:S1128", file: "A.java", outcome: "rejected", blocking: true, reason: "check failed" };
  await first.remember(base);
  await first.remember(base); // a replayed step records nothing new
  await first.remember({ ...base, issueKey: "flaky", blocking: false, reason: "scanner offline" });
  await first.remember({ ...base, issueKey: "done", outcome: "waiting", commit: "abc123" });

  const history = await (await CrewMemory.open(path, "p")).outcomes();
  assert.equal(history.length, 3);
  const { queue, skipped } = plan([candidate("bad"), candidate("flaky"), candidate("done"), candidate("new")], history, {
    maxIssues: 10, maxPerRule: 3, retryFailed: false, isInClone: () => true,
  });
  assert.deepEqual(queue.map((item) => item.key).sort(), ["flaky", "new"]);
  assert.match(skipped.find((item) => item.issue.key === "bad")!.reason, /check failed/);
  assert.match(skipped.find((item) => item.issue.key === "done")!.reason, /waiting to be merged/);
});

test("memory keeps more than a page of records", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "tamnivo-mem-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "memory.json");
  const memory = await CrewMemory.open(path, "p");
  for (let i = 0; i < 250; i++) {
    await memory.remember({ runId: "n", issueKey: `K${i}`, rule: "java:S1128", file: "A.java", outcome: "rejected", blocking: true, reason: "r" });
  }
  assert.equal((await (await CrewMemory.open(path, "p")).outcomes()).length, 250);
});
