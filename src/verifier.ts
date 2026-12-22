/** Deterministic checks on what the Coder did: the diff, the check command and the scanner. */
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { Clone } from "./clone.ts";
import type { Config } from "./config.ts";
import { exec, type ExecResult } from "./exec.ts";
import { envWithoutSecrets, redact } from "./redact.ts";
import { isProtectedPath, isTestPath, isTestSource, weakenedTest } from "./testing.ts";
import { isPlainFile } from "./triage.ts";

const SUPPRESSION = /NOSONAR|@SuppressWarnings|eslint-disable|\bnoqa\b|@ts-(ignore|expect-error|nocheck)/;

export interface Change {
  /** The file of the issue. */
  file: string;
  base: string;
  /** Where this attempt started: `base`, or the previous attempt's commit. */
  from: string;
  mayEditTests: boolean;
}

export type Inspection =
  | { problem: string }
  | { problem?: undefined; files: string[]; tests: string[]; lines: number };

/** Look at everything changed since `base`. A problem here is final: nothing is sent back. */
export function inspectChange(clone: Clone, { file, base, from, mayEditTests }: Change, config: Config): Inspection {
  if (clone.head() !== from) return { problem: "the coder made a commit of its own" };
  if (!clone.changes().length) return { problem: "no change was made" };
  const changes = clone.changesSince(base);
  const others = changes
    .filter(({ path }) => path !== file)
    // conftest.py can switch off tests it does not contain.
    .filter(
      ({ path }) =>
        !(mayEditTests && isTestSource(path) && !/(^|\/)conftest\.py$/.test(path) && !isProtectedPath(path, config.excludeDirs)),
    );
  if (others.length) return { problem: `touched other files: ${others.slice(0, 5).map((c) => c.path).join(", ")}` };
  if (changes.some((c) => !/^[AM]$/.test(c.status) || !isPlainFile(clone.dir, c.path))) {
    return { problem: "a file was deleted or replaced" };
  }
  if (!changes.some((c) => c.path === file)) return { problem: `no change was made to ${file}` };

  let lines = 0;
  let testLines = 0;
  for (const { path } of changes) {
    const changed = clone.changedLines(base, path);
    if (changed === undefined) return { problem: "a file became binary" };
    if (path === file) lines = changed;
    else testLines += changed;
    if (clone.addedLines(base, path).some((line) => SUPPRESSION.test(line))) {
      return { problem: "the change suppresses the warning instead of fixing it" };
    }
    const before = isTestPath(path) ? clone.show(base, path) : undefined;
    const weakened = before === undefined ? undefined : weakenedTest(path, before, clone.read(path), path === file);
    if (weakened) return { problem: `a test or assertion was weakened: ${weakened}` };
  }
  if (lines === 0) return { problem: "no change was made to the file's contents" };
  if (lines > config.maxChangedLines) {
    return { problem: `diff too large: ${lines} changed lines (limit ${config.maxChangedLines})` };
  }
  if (testLines > config.maxTestLines) {
    return { problem: `diff too large: ${testLines} changed test lines (limit ${config.maxTestLines})` };
  }
  const files = changes.map((c) => c.path);
  return { files, tests: files.filter(isTestSource), lines };
}

function tail(result: ExecResult): string {
  return redact(result.output.trim().split("\n").slice(-5).join(" | ")).slice(-400);
}

export interface CheckFailure {
  reason: string;
  /** The end of the output, for Tirion to correct its change with. */
  output: string;
}

/** Run the check command in the clone, `{tests}` replaced. Returns why it failed, or undefined. */
export async function runCheck(
  config: Config,
  cloneDir: string,
  record: string,
  tests: string,
): Promise<CheckFailure | undefined> {
  const result = await exec(config.checkCommand.replaceAll("{tests}", () => tests), {
    cwd: cloneDir,
    env: envWithoutSecrets(),
    timeoutMs: config.checkTimeoutMinutes * 60_000,
    shell: true,
    record,
  });
  const output = redact(result.output.trim()).slice(-3000);
  if (result.timedOut) return { reason: `check command timed out after ${config.checkTimeoutMinutes} minutes`, output };
  if (result.code !== 0) return { reason: `check command exited ${result.code}: ${tail(result)}`, output };
  return undefined;
}

const BUNDLED_SCANNER = join(import.meta.dirname, "..", "node_modules", "@sonar", "scan", "bin", "sonar-scanner.js");

export function scannerCommand(config: Config): string[] {
  return [
    ...(config.scanner.command ?? [process.execPath, BUNDLED_SCANNER]),
    `-Dsonar.host.url=${config.sonar.host}`,
    `-Dsonar.organization=${config.sonar.organization}`,
    `-Dsonar.projectKey=${config.sonar.projectKey}`,
    "-Dsonar.working.directory=.scannerwork",
    ...config.scanner.extraArgs,
  ];
}

/** Upload an analysis of the clone and return the server task that will process it. */
export async function runScanner(config: Config, cloneDir: string, token: string, record: string): Promise<string> {
  const work = join(cloneDir, ".scannerwork");
  rmSync(work, { recursive: true, force: true });
  const result = await exec(scannerCommand(config), {
    cwd: cloneDir,
    env: { ...envWithoutSecrets(), SONAR_TOKEN: token },
    timeoutMs: config.scanner.timeoutMinutes * 60_000,
    record,
  });
  if (result.timedOut) throw new Error("the scanner timed out");
  if (result.code !== 0) throw new Error(`the scanner exited ${result.code}: ${tail(result)}`);
  let report: string;
  try {
    report = readFileSync(join(work, "report-task.txt"), "utf8");
  } catch {
    throw new Error("the scanner left no report-task.txt");
  }
  const url = /^ceTaskUrl=(.+)$/m.exec(report)?.[1]?.trim();
  if (!url) throw new Error("report-task.txt has no ceTaskUrl");
  return url;
}
