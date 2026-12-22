/** A whole Tamnivo setup in a temporary folder, driven through the real command line. */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { TestContext } from "node:test";
import type { RunState } from "../src/state.ts";
import { fakeSonar, TOKEN, type FakeIssue } from "./fake/sonar.ts";
import { git, sourceRepo, tempDir, write } from "./helpers.ts";

const CLI = resolve(import.meta.dirname, "..", "src", "cli.ts");
const fake = (name: string) => resolve(import.meta.dirname, "fake", name);

const CHECK = `
const fs = require("node:fs");
const flag = (name) => process.env.FAKE_DIR + "/" + name;
if (fs.existsSync(flag("hang-check"))) {
  fs.writeFileSync(flag("hanging"), String(process.pid));
  setInterval(() => {}, 1000);
} else {
  const bad = fs.readdirSync("src").filter((f) => fs.readFileSync("src/" + f, "utf8").includes("FAIL_CHECK"));
  if (bad.length) { console.error("broken: " + bad); process.exit(1); }
}
`;

/** One source file per issue: a marker line between two lines that must survive. */
export function files(issues: FakeIssue[]): Record<string, string> {
  const sources: Record<string, string> = {};
  for (const issue of issues) sources[issue.file] = (sources[issue.file] ?? "keep_first = 1\n") + `${issue.text}\n`;
  for (const file of Object.keys(sources)) sources[file] += "keep_last = 2\n";
  return sources;
}

export async function setup(t: TestContext, issues: FakeIssue[], overrides: Record<string, unknown> = {}) {
  const dir = tempDir(t);
  const sources = files(issues);
  const source = sourceRepo(join(dir, "mine"), { ...sources, "check.cjs": CHECK });
  const sonar = await fakeSonar("proj", issues, sources);
  const children: ChildProcess[] = [];
  t.after(() => {
    for (const child of children) child.kill("SIGKILL");
    sonar.close();
  });
  write(dir, "tamnivo.config.json", JSON.stringify({
    target: { repository: source },
    sonar: { host: sonar.url, organization: "org", projectKey: "proj" },
    checkCommand: "node check.cjs",
    cooldownMinutes: 0,
    unreachableRetryMinutes: 0.001,
    unreachableRetries: 1,
    tirion: { command: [process.execPath, fake("tirion.ts")] },
    scanner: { command: [process.execPath, fake("scanner.ts")] },
    ...overrides,
  }));
  const env = {
    ...process.env,
    SONAR_TOKEN: TOKEN,
    TAMNIVO_WEBHOOK_URL: `${sonar.url}/hook/secret-hook-path`,
    FAKE_DIR: dir,
  };

  const start = (...args: string[]) => {
    const child = spawn(process.execPath, [CLI, ...args, "--config", join(dir, "tamnivo.config.json")], {
      cwd: dir,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    children.push(child);
    let out = "";
    child.stdout!.on("data", (chunk) => (out += chunk));
    child.stderr!.on("data", (chunk) => (out += chunk));
    const done = new Promise<{ code: number | null; out: string }>((done) => child.on("close", (code) => done({ code, out })));
    return { child, done, output: () => out };
  };

  const work = join(dir, "work");
  const night = {
    dir,
    source,
    sonar,
    work,
    clone: join(work, "clone"),
    start,
    cli: (...args: string[]) => start(...args).done,
    state: () => JSON.parse(readFileSync(join(work, "state", "run.json"), "utf8")) as RunState,
    report: () => readFileSync(join(dir, "morning_report.md"), "utf8"),
    tirionCalls: (): { at: number; file: string; line: number; args: string[]; sawSecret: boolean }[] =>
      existsSync(join(dir, "tirion.jsonl"))
        ? readFileSync(join(dir, "tirion.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line))
        : [],
    log: () => git(join(work, "clone"), "log", "--format=%s"),
    set: (flag: string) => writeFileSync(join(dir, flag), ""),
    clear: (flag: string) => rmSync(join(dir, flag), { force: true }),
    /** Start a run, wait until something hangs inside it, then kill Tamnivo with no warning. */
    async pullThePlug(whileHung?: () => Promise<void>): Promise<number> {
      const run = start("run");
      const signal = join(dir, "hanging");
      const deadline = Date.now() + 60_000;
      while (!existsSync(signal) || !readFileSync(signal, "utf8")) {
        if (run.child.exitCode !== null || Date.now() > deadline) throw new Error(`never hung:\n${run.output()}`);
        await new Promise((done) => setTimeout(done, 50));
      }
      await whileHung?.();
      const hung = Number(readFileSync(signal, "utf8"));
      run.child.kill("SIGKILL");
      await new Promise((done) => (run.child.exitCode ?? run.child.signalCode) !== null ? done(null) : run.child.on("exit", done));
      rmSync(signal);
      return hung;
    },
  };
  return night;
}

/** Whether the process is still there after giving the system a moment to remove it. */
export async function isAlive(pid: number): Promise<boolean> {
  for (let attempt = 0; attempt < 50; attempt++) {
    try {
      process.kill(pid, 0);
    } catch {
      return false;
    }
    await new Promise((done) => setTimeout(done, 100));
  }
  return true;
}
