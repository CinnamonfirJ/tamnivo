import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { readJson } from "./fsx.ts";
import { DEFAULT_EXCLUDE_DIRS, DEFAULT_RULES } from "./rules.ts";

export interface Config {
  target: { repository: string; branch?: string };
  sonar: { host: string; organization: string; projectKey: string };
  rules: string[];
  excludeDirs: string[];
  maxIssues: number;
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
}

export class ConfigError extends Error {}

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

/** Validate a parsed config file. Relative paths are resolved against `baseDir`. */
export function parseConfig(input: unknown, baseDir: string): Config {
  const raw = object(input, "config", [
    "target", "sonar", "rules", "excludeDirs", "maxIssues", "cooldownMinutes", "maxConsecutiveFailures",
    "maxChangedLines", "checkCommand", "checkTimeoutMinutes", "tirion", "scanner", "analysisTimeoutMinutes",
    "unreachableRetries", "unreachableRetryMinutes", "retryFailed", "workDir", "reportPath",
  ]);
  const target = object(raw.target, "target", ["repository", "branch"]);
  const sonar = object(raw.sonar, "sonar", ["host", "organization", "projectKey"]);
  const rules = object(raw.rules, "rules", Object.keys(DEFAULT_RULES));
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

  const enabled = Object.entries(DEFAULT_RULES).flatMap(([language, defaults]) =>
    strings(rules[language], `rules.${language}`, defaults),
  );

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
    rules: enabled,
    excludeDirs: strings(raw.excludeDirs, "excludeDirs", DEFAULT_EXCLUDE_DIRS),
    maxIssues: number(raw.maxIssues, "maxIssues", 20, 1, 500, true),
    cooldownMinutes: number(raw.cooldownMinutes, "cooldownMinutes", 15, 0, 24 * 60),
    maxConsecutiveFailures: number(raw.maxConsecutiveFailures, "maxConsecutiveFailures", 3, 1, 500, true),
    maxChangedLines: number(raw.maxChangedLines, "maxChangedLines", 30, 1, 10_000, true),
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
  };
}

export function loadConfig(path: string): Config {
  const file = resolve(path);
  let raw: unknown;
  try {
    raw = readJson(file);
  } catch (error) {
    throw new ConfigError(`${file} is not valid JSON: ${(error as Error).message}`);
  }
  if (raw === undefined) {
    throw new ConfigError(`${file} not found. Copy tamnivo.config.example.json to tamnivo.config.json and edit it.`);
  }
  return parseConfig(raw, dirname(file));
}
