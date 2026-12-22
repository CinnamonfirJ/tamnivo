import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { PathError, readJson } from "./fsx.ts";
import { DEFAULT_POLICY, LEVELS, rank, type Category, type Policy } from "./policy.ts";
import { CI_DIRS } from "./testing.ts";

export interface GitHubConfig {
  /** The one repository Tamnivo may push to and open pull requests in. */
  url: string;
  owner: string;
  repo: string;
  apiUrl: string;
  autoMerge: boolean;
  /** Check names to wait for, besides those branch protection requires. */
  requiredChecks: string[];
  checksTimeoutMinutes: number;
  pollSeconds: number;
}

export interface Config {
  target: { repository: string; branch?: string };
  sonar: { host: string; organization: string; projectKey: string };
  delivery: "local" | "pr";
  /** Set exactly when `delivery` is "pr". */
  github?: GitHubConfig;
  policy: Policy;
  minConfidence: number;
  autoMaxLines: number;
  maxTestLines: number;
  maxAttempts: number;
  excludeDirs: string[];
  maxIssues: number;
  maxPerRule: number;
  cooldownMinutes: number;
  maxConsecutiveFailures: number;
  maxChangedLines: number;
  checkCommand: string;
  checkTimeoutMinutes: number;
  tirion: { command: string[]; timeoutMinutes: number; extraArgs: string[] };
  scanner: { command: string[] | null; extraArgs: string[]; timeoutMinutes: number };
  analysisTimeoutMinutes: number;
  unreachableRetries: number;
  unreachableRetryMinutes: number;
  retryFailed: boolean;
  workDir: string;
  reportPath: string;
  runsDir: string;
}

export class ConfigError extends Error {}

/** Omega's limit on the passes of a loop. Each attempt at an issue is one. */
export const MAX_PASSES = 1000;

type Raw = Record<string, unknown>;

function object(value: unknown, where: string, keys: string[]): Raw {
  if (value === undefined) return {};
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new ConfigError(`${where} must be an object`);
  }
  const unknown = Object.keys(value).filter((key) => !keys.includes(key));
  if (unknown.length) throw new ConfigError(`${where}: unknown key(s) ${unknown.join(", ")}`);
  return value as Raw;
}

function string(value: unknown, where: string, fallback?: string): string {
  const result = value ?? fallback;
  if (typeof result !== "string" || !result.trim()) throw new ConfigError(`${where} must be a non-empty string`);
  return result;
}

function strings(value: unknown, where: string, fallback: string[]): string[] {
  const result = value ?? fallback;
  if (!Array.isArray(result) || result.some((item) => typeof item !== "string" || !item)) {
    throw new ConfigError(`${where} must be a list of non-empty strings`);
  }
  return result as string[];
}

function number(value: unknown, where: string, fallback: number, min: number, max: number, integer = false): number {
  const result = value ?? fallback;
  if (typeof result !== "number" || !(result >= min && result <= max) || (integer && !Number.isInteger(result))) {
    throw new ConfigError(`${where} must be ${integer ? "a whole number" : "a number"} from ${min} to ${max}`);
  }
  return result;
}

/** Overrides may only make the crew more careful than the built-in table. */
function policy(value: unknown): Policy {
  const raw = object(value, "policy", Object.keys(DEFAULT_POLICY));
  const result: Policy = { ...DEFAULT_POLICY };
  for (const [name, level] of Object.entries(raw)) {
    const category = name as Category;
    if (!(LEVELS as readonly unknown[]).includes(level)) {
      throw new ConfigError(`policy.${category} must be one of ${LEVELS.join(", ")}`);
    }
    if (rank(level as Policy[Category]) > rank(DEFAULT_POLICY[category])) {
      throw new ConfigError(`policy.${category} can only be made more cautious than ${DEFAULT_POLICY[category]}`);
    }
    result[category] = level as Policy[Category];
  }
  return result;
}

const LOCAL_HOSTS = ["localhost", "127.0.0.1"];

/** The token goes only to github.com and its API (localhost stands in for them in tests). */
function github(value: unknown, repository: string): GitHubConfig {
  const raw = object(value, "github", ["apiUrl", "autoMerge", "requiredChecks", "checksTimeoutMinutes", "pollSeconds"]);
  const wrong = () => new ConfigError("with delivery \"pr\", target.repository must be https://github.com/<owner>/<name>");
  let url: URL;
  try {
    url = new URL(repository);
  } catch {
    throw wrong();
  }
  const local = url.protocol === "http:" && LOCAL_HOSTS.includes(url.hostname);
  if (!local && !(url.protocol === "https:" && url.host === "github.com")) throw wrong();
  const path = /^\/([\w-][\w.-]*)\/([\w-][\w.-]*?)(\.git)?\/?$/.exec(url.pathname);
  if (!path || url.username || url.password || url.search || url.hash) throw wrong();
  const apiUrl = string(raw.apiUrl, "github.apiUrl", local ? `${url.origin}/api` : "https://api.github.com").replace(/\/+$/, "");
  if (local ? !apiUrl.startsWith(`${url.origin}/`) : apiUrl !== "https://api.github.com") {
    throw new ConfigError("github.apiUrl must be https://api.github.com");
  }
  const autoMerge = raw.autoMerge ?? false;
  if (typeof autoMerge !== "boolean") throw new ConfigError("github.autoMerge must be true or false");
  return {
    url: repository,
    owner: path[1]!,
    repo: path[2]!,
    apiUrl,
    autoMerge,
    requiredChecks: strings(raw.requiredChecks, "github.requiredChecks", []),
    checksTimeoutMinutes: number(raw.checksTimeoutMinutes, "github.checksTimeoutMinutes", 60, 0.01, 24 * 60),
    pollSeconds: number(raw.pollSeconds, "github.pollSeconds", 30, 0.05, 3600),
  };
}

/** Validate a parsed config file. Relative paths are resolved against `baseDir`. */
export function parseConfig(input: unknown, baseDir: string): Config {
  if (typeof input === "object" && input !== null && "rules" in input) {
    throw new ConfigError("`rules` was removed: the risk policy replaced the allow-list (see `policy` in the README)");
  }
  const raw = object(input, "config", [
    "target", "sonar", "delivery", "github", "policy", "minConfidence", "autoMaxLines", "maxTestLines", "maxAttempts",
    "excludeDirs", "maxIssues", "maxPerRule", "cooldownMinutes", "maxConsecutiveFailures", "maxChangedLines", "checkCommand",
    "checkTimeoutMinutes", "tirion", "scanner", "analysisTimeoutMinutes", "unreachableRetries",
    "unreachableRetryMinutes", "retryFailed", "workDir", "reportPath", "runsDir",
  ]);
  const target = object(raw.target, "target", ["repository", "branch"]);
  const sonar = object(raw.sonar, "sonar", ["host", "organization", "projectKey"]);
  const tirion = object(raw.tirion, "tirion", ["command", "timeoutMinutes", "extraArgs"]);
  const scanner = object(raw.scanner, "scanner", ["command", "extraArgs", "timeoutMinutes"]);

  let repository = string(target.repository, "target.repository");
  // A local path (not a URL or scp-style remote) is relative to the config file.
  if (existsSync(resolve(baseDir, repository))) repository = resolve(baseDir, repository);
  if (repository.startsWith("-")) throw new ConfigError("target.repository must not start with '-'");
  const branch = target.branch === undefined ? undefined : string(target.branch, "target.branch");
  if (branch?.startsWith("-")) throw new ConfigError("target.branch must not start with '-'");

  const host = string(sonar.host, "sonar.host", "https://sonarcloud.io").replace(/\/+$/, "");
  if (!/^https:\/\//.test(host) && !/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?(\/|$)/.test(host)) {
    throw new ConfigError("sonar.host must use https (plain http is allowed for localhost only)");
  }

  const delivery = raw.delivery ?? "local";
  if (delivery !== "local" && delivery !== "pr") throw new ConfigError('delivery must be "local" or "pr"');
  if (delivery === "local" && raw.github !== undefined) throw new ConfigError('github needs delivery "pr"');
  const maxChangedLines = number(raw.maxChangedLines, "maxChangedLines", 30, 1, 10_000, true);
  const maxIssues = number(raw.maxIssues, "maxIssues", 20, 1, 500, true);
  const maxAttempts = number(raw.maxAttempts, "maxAttempts", 2, 1, 10, true);
  if (maxIssues * maxAttempts > MAX_PASSES) throw new ConfigError(`maxIssues times maxAttempts must be at most ${MAX_PASSES}`);

  const command = strings(tirion.command, "tirion.command", ["tirion"]);
  if (!command.length) throw new ConfigError("tirion.command must not be empty");
  const scannerCommand =
    scanner.command === undefined || scanner.command === null
      ? null
      : strings(scanner.command, "scanner.command", []);
  if (scannerCommand && !scannerCommand.length) throw new ConfigError("scanner.command must not be empty");

  const retryFailed = raw.retryFailed ?? false;
  if (typeof retryFailed !== "boolean") throw new ConfigError("retryFailed must be true or false");

  return {
    target: { repository, ...(branch ? { branch } : {}) },
    sonar: {
      host,
      organization: string(sonar.organization, "sonar.organization"),
      projectKey: string(sonar.projectKey, "sonar.projectKey"),
    },
    delivery,
    ...(delivery === "pr" ? { github: github(raw.github, repository) } : {}),
    policy: policy(raw.policy),
    minConfidence: number(raw.minConfidence, "minConfidence", 0.7, 0.5, 1),
    autoMaxLines: number(raw.autoMaxLines, "autoMaxLines", Math.min(10, maxChangedLines), 1, 10_000, true),
    maxTestLines: number(raw.maxTestLines, "maxTestLines", 150, 1, 10_000, true),
    maxAttempts,
    // CI folders stay protected whatever else is excluded.
    excludeDirs: [...new Set([...CI_DIRS, ...strings(raw.excludeDirs, "excludeDirs", [])])],
    maxIssues,
    maxPerRule: number(raw.maxPerRule, "maxPerRule", 3, 1, 500, true),
    cooldownMinutes: number(raw.cooldownMinutes, "cooldownMinutes", 15, 0, 24 * 60),
    maxConsecutiveFailures: number(raw.maxConsecutiveFailures, "maxConsecutiveFailures", 3, 1, 500, true),
    maxChangedLines,
    checkCommand: string(raw.checkCommand, "checkCommand"),
    checkTimeoutMinutes: number(raw.checkTimeoutMinutes, "checkTimeoutMinutes", 30, 0.01, 24 * 60),
    tirion: {
      command,
      timeoutMinutes: number(tirion.timeoutMinutes, "tirion.timeoutMinutes", 15, 0.01, 24 * 60),
      extraArgs: strings(tirion.extraArgs, "tirion.extraArgs", []),
    },
    scanner: {
      command: scannerCommand,
      extraArgs: strings(scanner.extraArgs, "scanner.extraArgs", []),
      timeoutMinutes: number(scanner.timeoutMinutes, "scanner.timeoutMinutes", 30, 0.01, 24 * 60),
    },
    analysisTimeoutMinutes: number(raw.analysisTimeoutMinutes, "analysisTimeoutMinutes", 15, 0.01, 24 * 60),
    unreachableRetries: number(raw.unreachableRetries, "unreachableRetries", 3, 0, 100, true),
    unreachableRetryMinutes: number(raw.unreachableRetryMinutes, "unreachableRetryMinutes", 5, 0, 24 * 60),
    retryFailed,
    workDir: resolve(baseDir, string(raw.workDir, "workDir", "work")),
    reportPath: resolve(baseDir, string(raw.reportPath, "reportPath", "morning_report.md")),
    runsDir: resolve(baseDir, string(raw.runsDir, "runsDir", "runs")),
  };
}

export function loadConfig(path: string): Config {
  const file = resolve(path);
  let raw: unknown;
  try {
    raw = readJson(file);
  } catch (error) {
    if (error instanceof PathError) throw new ConfigError(error.message);
    throw new ConfigError(`${file} is not valid JSON: ${(error as Error).message}`);
  }
  if (raw === undefined) {
    throw new ConfigError(`${file} not found. Copy tamnivo.config.example.json to tamnivo.config.json and edit it.`);
  }
  return parseConfig(raw, dirname(file));
}
