import { existsSync, lstatSync } from "node:fs";
import { join, posix } from "node:path";
import type { Config } from "./config.ts";
import type { Issue } from "./sonar.ts";

export interface Candidate {
  key: string;
  rule: string;
  severity: string;
  file: string;
  line: number;
  message: string;
}

export interface TriageResult {
  eligible: Candidate[];
  /** Issues outside what the crew is allowed to touch, counted by reason. */
  rejected: Record<string, number>;
}

const TEST_FILE = [
  /[._-](test|spec)\.[^.]+$/i, // foo.test.ts, foo.spec.js, foo_test.py
  /^test_.*\.py$/,
  /^conftest\.py$/,
  /(Test|Tests|TestCase|IT)\.java$/,
];

export function isTestOrCiPath(file: string, excludeDirs: string[]): boolean {
  const parts = file.split("/");
  const name = parts.pop() ?? "";
  const excluded = new Set(excludeDirs.map((dir) => dir.toLowerCase()));
  return parts.some((part) => excluded.has(part.toLowerCase())) || TEST_FILE.some((pattern) => pattern.test(name));
}

/** A component is "<projectKey>:<path>". Anything that could leave the clone is refused. */
export function filePathOf(component: string, projectKey: string): string | undefined {
  if (!component.startsWith(`${projectKey}:`)) return undefined;
  const file = component.slice(projectKey.length + 1);
  const unsafe =
    !file || posix.isAbsolute(file) || /^[a-z]:/i.test(file) || file.includes("\\") || /[\x00-\x1f]/.test(file) ||
    file.split("/").some((part) => part === ".." || part === "." || part === "" || part.toLowerCase() === ".git");
  return unsafe ? undefined : file;
}

/** A regular file reached without following a symlink out of the clone. */
export function isPlainFile(cloneDir: string, file: string): boolean {
  let path = cloneDir;
  for (const part of file.split("/")) {
    path = join(path, part);
    if (!existsSync(path) || lstatSync(path).isSymbolicLink()) return false;
  }
  return lstatSync(path).isFile();
}

export function triage(issues: Issue[], config: Config, cloneDir?: string): TriageResult {
  const allowed = new Set(config.rules);
  const rejected: Record<string, number> = {};
  const eligible: Candidate[] = [];
  const reject = (reason: string) => {
    rejected[reason] = (rejected[reason] ?? 0) + 1;
  };
  for (const issue of issues) {
    const file = filePathOf(issue.component, config.sonar.projectKey);
    // The server already filters on type and severity; check again rather than trust it.
    if (issue.type !== "CODE_SMELL") reject("not a code smell");
    else if (issue.severity !== "MINOR" && issue.severity !== "INFO") reject("severity above MINOR");
    else if (!allowed.has(issue.rule)) reject(`rule not on the allow-list: ${issue.rule}`);
    else if (!file) reject("unusable file path");
    else if (isTestOrCiPath(file, config.excludeDirs)) reject("test or CI file");
    else if (!Number.isInteger(issue.line)) reject("no line number");
    else if (cloneDir && !isPlainFile(cloneDir, file)) reject("file is not in the clone");
    else {
      const { key, rule, severity, line, message } = issue;
      eligible.push({ key, rule, severity, file, line: line as number, message });
    }
  }
  return { eligible, rejected };
}
