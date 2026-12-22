/** Deterministic checks on what the Coder did: the diff, the check command and the scanner. */
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { Clone } from "./clone.ts";
import type { Config } from "./config.ts";
import { exec, type ExecResult } from "./exec.ts";
import { envWithoutSecrets, redact } from "./redact.ts";

const SUPPRESSION = /NOSONAR|@SuppressWarnings|eslint-disable|\bnoqa\b|@ts-(ignore|expect-error|nocheck)/;

/** Why the uncommitted change is unacceptable, or undefined when it is acceptable. */
export function inspectDiff(clone: Clone, file: string, base: string, maxChangedLines: number): string | undefined {
  if (clone.head() !== base) return "the coder made a commit of its own";
  const changes = clone.changes();
  if (changes.length === 0) return "no change was made";
  const others = changes.filter((change) => change.path !== file).map((change) => change.path);
  if (others.length) return `touched other files: ${others.slice(0, 5).join(", ")}`;
  if (!/^[ M]{2}$/.test(changes[0]!.status)) return "the file was deleted or replaced";
  const lines = clone.changedLines(file);
  if (lines === undefined) return "the file became binary";
  if (lines === 0) return "no change was made to the file's contents";
  if (lines > maxChangedLines) return `diff too large: ${lines} changed lines (limit ${maxChangedLines})`;
  if (clone.addedLines(file).some((line) => SUPPRESSION.test(line))) {
    return "the change suppresses the warning instead of fixing it";
  }
  return undefined;
}

function tail(result: ExecResult): string {
  return redact(result.output.trim().split("\n").slice(-5).join(" | ")).slice(-400);
}

/** Run the configured check command in the clone. Returns why it failed, or undefined. */
export async function runCheck(config: Config, cloneDir: string, record: string): Promise<string | undefined> {
  const result = await exec(config.checkCommand, {
    cwd: cloneDir,
    env: envWithoutSecrets(),
    timeoutMs: config.checkTimeoutMinutes * 60_000,
    shell: true,
    record,
  });
  if (result.timedOut) return `check command timed out after ${config.checkTimeoutMinutes} minutes`;
  if (result.code !== 0) return `check command exited ${result.code}: ${tail(result)}`;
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
