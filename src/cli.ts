#!/usr/bin/env node
import { existsSync, rmSync } from "node:fs";
import { parseArgs } from "node:util";
import { Clone, CloneError } from "./clone.ts";
import { ConfigError, loadConfig, type Config } from "./config.ts";
import { doctor } from "./doctor.ts";
import { killActiveChildren, killOrphan } from "./exec.ts";
import { PathError } from "./fsx.ts";
import { CrewMemory } from "./memory.ts";
import { childRecordPath, memoryPath, runNight } from "./night.ts";
import { plan } from "./planner.ts";
import { categoryOf } from "./policy.ts";
import { GitHubError, GitHubUnreachableError } from "./github.ts";
import { log, logError } from "./redact.ts";
import { writeReport } from "./report.ts";
import { SonarClient } from "./sonar.ts";
import { acquireLock, loadState, LockedError, statePath } from "./state.ts";
import { triage } from "./triage.ts";

const USAGE = `Usage: node src/cli.ts <command> [--config tamnivo.config.json]

  prepare [--fresh]  clone the target repository (--fresh replaces Tamnivo's clone)
  doctor             check the setup
  triage             list what would be looked at tonight
  run                start a night, or resume an interrupted one
  report             rewrite the morning report from the saved state`;

class UsageError extends Error {}

function token(): string {
  const value = process.env.SONAR_TOKEN;
  if (!value) throw new UsageError("set the SONAR_TOKEN environment variable");
  return value;
}

function githubToken(config: Config): string | undefined {
  const value = process.env.GITHUB_TOKEN;
  if (config.delivery === "pr" && !value) throw new UsageError("set the GITHUB_TOKEN environment variable");
  return value;
}

function prepare(config: Config, fresh: boolean): number {
  const release = acquireLock(config.workDir);
  try {
    killOrphan(childRecordPath(config.workDir));
    const clone = Clone.create(config.workDir, config.target.repository, config.target.branch, fresh);
    // Saved run state belongs to the old clone. The crew's memory stays.
    rmSync(statePath(config.workDir), { force: true });
    log(`cloned into ${clone.dir}`);
    return 0;
  } finally {
    release();
  }
}

async function listTriage(config: Config): Promise<number> {
  const sonar = new SonarClient({ ...config.sonar, token: token() });
  const { dir, marker } = Clone.paths(config.workDir);
  const clone = existsSync(marker) ? Clone.open(config.workDir) : undefined;
  const issues = [...(await sonar.openIssues()), ...(await sonar.openHotspots())];
  const { eligible, rejected } = triage(issues, config, clone && dir);
  const memory = await CrewMemory.open(memoryPath(config.workDir), config.sonar.projectKey);
  const { queue, skipped } = plan(eligible, await memory.outcomes(), {
    maxIssues: config.maxIssues,
    maxPerRule: config.maxPerRule,
    retryFailed: config.retryFailed,
    policy: config.policy,
    isInClone: (commit) => clone?.isAncestorOfHead(commit) ?? false,
  });
  log(`Would look at ${queue.length} issue(s), at most with this authority:`);
  for (const issue of queue) {
    const authority = config.policy[categoryOf(issue)];
    log(`  ${authority.padEnd(9)} ${issue.severity} ${issue.type} ${issue.rule} ${issue.file}:${issue.line}  ${issue.message}`);
  }
  if (skipped.length) log(`Skipped (${skipped.length}):`);
  for (const { issue, reason } of skipped) log(`  ${issue.rule} ${issue.file}:${issue.line}: ${reason}`);
  if (Object.keys(rejected).length) log("Left out:");
  for (const [reason, count] of Object.entries(rejected).sort(([a], [b]) => a.localeCompare(b))) log(`  ${count} × ${reason}`);
  return 0;
}

export async function main(argv: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      config: { type: "string", default: "tamnivo.config.json" },
      fresh: { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
  });
  const [command, ...extra] = positionals;
  if (values.help || !command) {
    console.log(USAGE);
    return values.help ? 0 : 2;
  }
  if (extra.length || !["prepare", "doctor", "triage", "run", "report"].includes(command)) {
    throw new UsageError(`unknown command: ${positionals.join(" ")}\n${USAGE}`);
  }
  const config = loadConfig(values.config);
  switch (command) {
    case "prepare":
      return prepare(config, values.fresh);
    case "doctor":
      return doctor(config, process.env.SONAR_TOKEN, process.env.GITHUB_TOKEN);
    case "triage":
      return listTriage(config);
    case "run":
      return runNight(config, { sonarToken: token(), ...(githubToken(config) ? { githubToken: githubToken(config)! } : {}) });
    default: {
      const state = loadState(config.workDir);
      if (!state) throw new UsageError("there is no run to report on yet");
      writeReport(config, state);
      // The report holds findings and failure output: keep it in its file, not in console logs.
      log(`report written to ${config.reportPath}`);
      return 0;
    }
  }
}

// Ctrl+C is the same as pulling the plug, except that children are stopped at once.
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    killActiveChildren();
    process.exit(130);
  });
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (error) {
  const expected = [UsageError, ConfigError, CloneError, LockedError, PathError, GitHubError, GitHubUnreachableError].some(
    (type) => error instanceof type,
  );
  const parse = (error as NodeJS.ErrnoException).code?.startsWith("ERR_PARSE_ARGS");
  logError(expected || parse ? (error as Error).message : String((error as Error).stack ?? error));
  process.exitCode = expected || parse ? 2 : 1;
}
