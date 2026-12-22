import { existsSync, lstatSync } from "node:fs";
import { join, posix } from "node:path";
import type { Config } from "./config.ts";
import type { IssueType } from "./policy.ts";
import type { Issue } from "./sonar.ts";
import { isProtectedPath, isTestPath } from "./testing.ts";

export interface Candidate {
  key: string;
  rule: string;
  severity: string;
  type: IssueType;
  file: string;
  line: number;
  message: string;
  /** In test code. */
  test: boolean;
}

export interface TriageResult {
  eligible: Candidate[];
  /** Issues outside what the crew is allowed to touch, counted by reason. */
  rejected: Record<string, number>;
}

const TYPES: string[] = ["CODE_SMELL", "BUG", "VULNERABILITY", "SECURITY_HOTSPOT"];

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

/** Every open issue and hotspot is a candidate, except where the crew must never go. */
export function triage(issues: Issue[], config: Config, cloneDir?: string): TriageResult {
  const rejected: Record<string, number> = {};
  const eligible: Candidate[] = [];
  const reject = (reason: string) => {
    rejected[reason] = (rejected[reason] ?? 0) + 1;
  };
  for (const issue of issues) {
    const file = filePathOf(issue.component, config.sonar.projectKey);
    // The key names a branch and a commit trailer.
    if (!TYPES.includes(issue.type) || !/^[\w-]+$/.test(issue.key)) reject("unknown kind of issue");
    else if (!file) reject("unusable file path");
    else if (isProtectedPath(file, config.excludeDirs)) reject("CI, build or analysis settings");
    else if (!Number.isInteger(issue.line)) reject("no line number");
    else if (cloneDir && !isPlainFile(cloneDir, file)) reject("file is not in the clone");
    else {
      const { key, rule, severity, line, message } = issue;
      const type = issue.type as IssueType;
      eligible.push({ key, rule, severity, type, file, line: line as number, message, test: isTestPath(file) });
    }
  }
  return { eligible, rejected };
}
