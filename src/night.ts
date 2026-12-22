/**
 * A night as an Omega workflow:
 *
 *   triage -> plan -> baseline -> next -> code -> inspect -> check -> commit -> scan -> gate -> settle -> report
 *                                  ^                                                              |
 *                                  +---------------- loop until nothing is left ------------------+
 *
 * After every step Omega hands over a checkpoint, saved atomically together with the run state.
 * A killed run resumes at the step after the last checkpoint, so every step must be safe to
 * repeat. An issue that already failed a step passes through the rest until `settle`.
 */
import { join } from "node:path";
import {
  AgentWorkflowRunner,
  defineTool,
  OmegaRuntime,
  ToolRegistry,
  workflowLoopEdge,
  type AgentWorkflow,
} from "@future-agi/omega-core";
import { Clone } from "./clone.ts";
import { runCoder } from "./coder.ts";
import type { Config } from "./config.ts";
import { killOrphan } from "./exec.ts";
import { CrewMemory } from "./memory.ts";
import { plan } from "./planner.ts";
import { log, redact } from "./redact.ts";
import { postWebhook, writeReport } from "./report.ts";
import { SonarClient, SonarUnreachableError } from "./sonar.ts";
import { acquireLock, loadState, newRunState, StateStore, type Current, type Result } from "./state.ts";
import { triage } from "./triage.ts";
import { inspectDiff, runCheck, runScanner } from "./verifier.ts";

/** Something outside is unavailable: keep the state as it is and try again later. */
class PauseError extends Error {}

interface Crew {
  config: Config;
  clone: Clone;
  sonar: SonarClient;
  memory: CrewMemory;
  store: StateStore;
  token: string;
  childRecord: string;
}

export const childRecordPath = (workDir: string) => join(workDir, "state", "child.json");
export const memoryPath = (workDir: string) => join(workDir, "memory.json");

async function pause(crew: Crew, ms: number): Promise<void> {
  const until = Date.now() + ms;
  crew.store.setPhase("wait");
  try {
    while (Date.now() < until) {
      await new Promise((done) => setTimeout(done, Math.min(1000, until - Date.now())));
      crew.store.tick();
    }
  } finally {
    crew.store.setPhase("work");
  }
}

/** The issue still in play: not skipped and not failed. */
function active(crew: Crew): Current | undefined {
  const current = crew.store.state.current;
  return current && !current.skip && !current.failure ? current : undefined;
}

function fail(current: Current, reason: string, blocking: boolean): void {
  current.failure = { reason: redact(reason).slice(0, 600), blocking };
  log(`  failed: ${current.failure.reason}`);
}

function remaining(crew: Crew) {
  const done = new Set(crew.store.state.results.map((result) => result.issue.key));
  return crew.store.state.queue.filter((issue) => !done.has(issue.key));
}

const steps: Record<string, (crew: Crew) => Promise<void>> = {
  async triage(crew) {
    const { eligible, rejected } = triage(await crew.sonar.openIssues(), crew.config, crew.clone.dir);
    crew.store.state.queue = eligible;
    crew.store.state.rejected = rejected;
  },

  async plan(crew) {
    const state = crew.store.state;
    const { queue, skipped } = plan(state.queue, await crew.memory.outcomes(), {
      maxIssues: crew.config.maxIssues,
      retryFailed: crew.config.retryFailed,
      isInClone: (commit) => crew.clone.isAncestorOfHead(commit),
    });
    state.queue = queue;
    state.skipped = skipped;
    log(`planned ${queue.length} issue(s), skipped ${skipped.length}`);
  },

  /** A check command or quality gate that already fails would fail every fix and waste the night. */
  async baseline(crew) {
    const state = crew.store.state;
    if (!state.queue.length) return;
    const stop = (note: string) => {
      state.stopped = true;
      state.note = redact(note);
      log(state.note);
    };
    const gate = await crew.sonar.currentGate();
    state.gateAtStart = gate;
    state.gate = gate;
    if (gate.status !== "OK") return stop(`the quality gate is already ${gate.status} before any change`);
    crew.clone.discardChanges();
    const broken = await runCheck(crew.config, crew.clone.dir, crew.childRecord);
    crew.clone.discardChanges();
    if (broken) stop(`the check command fails before any change: ${broken}`);
  },

  async next(crew) {
    const state = crew.store.state;
    state.current = null;
    const issue = remaining(crew)[0];
    if (state.stopped || !issue) return;
    const cooldown = state.notBefore - Date.now();
    if (cooldown > 0) {
      log(`cooling down for ${Math.ceil(cooldown / 1000)}s`);
      await pause(crew, cooldown);
    }
    crew.clone.discardChanges();
    const base = crew.clone.head();
    // Ask again: earlier fixes move lines, and someone may have closed the issue since triage.
    const live = await crew.sonar.openIssue(issue.key);
    if (!live?.line) state.current = { issue, base, skip: "no longer open in SonarQube" };
    else state.current = { issue: { ...issue, line: live.line, message: live.message }, base };
    log(`${issue.rule} ${issue.file}:${state.current.issue.line}`);
  },

  async code(crew) {
    const current = active(crew);
    if (!current) return;
    for (let attempt = 0; ; attempt++) {
      // Discard whatever an interrupted or unreachable attempt left behind.
      crew.clone.git("reset", "--hard", "--quiet", current.base);
      crew.clone.discardChanges();
      const result = await runCoder(crew.config, current.issue, crew.clone.dir, crew.childRecord);
      if (result.kind === "done") return;
      if (result.kind === "failed") return fail(current, result.reason, false);
      if (attempt >= crew.config.unreachableRetries) {
        crew.clone.discardChanges();
        throw new PauseError("the model provider is unreachable");
      }
      log(`  provider unreachable, retrying in ${crew.config.unreachableRetryMinutes} minute(s)`);
      await pause(crew, crew.config.unreachableRetryMinutes * 60_000);
    }
  },

  async inspect(crew) {
    const current = active(crew);
    if (!current) return;
    const { file } = current.issue;
    const problem = inspectDiff(crew.clone, file, current.base, crew.config.maxChangedLines);
    if (problem) return fail(current, problem, true);
    current.hash = crew.clone.fileHash(file);
  },

  async check(crew) {
    const current = active(crew);
    if (!current) return;
    const { file } = current.issue;
    crew.clone.discardChangesExcept(file);
    const unchanged = () => crew.clone.head() === current.base && crew.clone.fileHash(file) === current.hash;
    if (!unchanged()) return fail(current, "the file changed after it was inspected", false);
    const broken = await runCheck(crew.config, crew.clone.dir, crew.childRecord);
    if (broken) return fail(current, broken, true);
    crew.clone.discardChangesExcept(file);
    if (!unchanged()) fail(current, "the check command modified the file or the history", false);
  },

  async commit(crew) {
    const current = active(crew);
    if (!current) return;
    const { key, rule, file, line, message } = current.issue;
    const trailer = `Tamnivo-Issue: ${key}`;
    current.commit =
      crew.clone.findCommit(current.base, trailer) ??
      crew.clone.commit(file, `Fix ${rule} in ${file}:${line}\n\n${message}\n\n${trailer}`);
  },

  async scan(crew) {
    const current = active(crew);
    if (!current) return;
    crew.clone.discardChanges();
    current.scanned = true;
    try {
      current.ceTaskUrl = await runScanner(crew.config, crew.clone.dir, crew.token, crew.childRecord);
    } catch (error) {
      fail(current, (error as Error).message, false);
    }
  },

  async gate(crew) {
    const current = active(crew);
    if (!current?.ceTaskUrl) return;
    try {
      const analysis = await crew.sonar.waitForAnalysis(current.ceTaskUrl, crew.config.analysisTimeoutMinutes * 60_000);
      const gate = await crew.sonar.gateForAnalysis(analysis);
      crew.store.state.gate = gate;
      // Only an explicit OK passes; "NONE" means nothing was verified.
      if (gate.status !== "OK") fail(current, `quality gate ${gate.status}: ${gate.failing.join("; ")}`, true);
    } catch (error) {
      fail(current, `could not read the quality gate: ${(error as Error).message}`, false);
    }
  },

  async settle(crew) {
    const state = crew.store.state;
    const current = state.current;
    if (!current) return;
    const { issue, failure, skip, commit } = current;
    let result: Result;
    if (skip) {
      result = { issue, outcome: "skipped", reason: skip };
    } else if (failure) {
      result = { issue, outcome: "failed", reason: failure.reason };
      if (!commit) crew.clone.git("reset", "--hard", "--quiet", current.base);
      crew.clone.discardChanges();
      if (commit) {
        result.commit = commit;
        result.revertedBy = crew.clone.revert(commit);
        if (current.scanned) {
          // Put the server's picture back in step with the clone.
          try {
            await runScanner(crew.config, crew.clone.dir, crew.token, crew.childRecord);
          } catch (error) {
            result.reason += `; re-analysis after the revert also failed: ${redact((error as Error).message)}`;
          }
        }
      }
    } else {
      result = { issue, outcome: "fixed", commit };
      log("  fixed");
    }
    state.results = [...state.results.filter((item) => item.issue.key !== issue.key), result];
    if (result.outcome !== "skipped") {
      await crew.memory.remember({
        runId: state.runId,
        issueKey: issue.key,
        rule: issue.rule,
        file: issue.file,
        outcome: result.outcome,
        blocking: failure?.blocking ?? false,
        ...(result.reason ? { reason: result.reason } : {}),
        ...(result.outcome === "fixed" && commit ? { commit } : {}),
      });
      state.notBefore = Date.now() + crew.config.cooldownMinutes * 60_000;
    }
    const attempted = state.results.filter((item) => item.outcome !== "skipped");
    const lastSuccess = attempted.findLastIndex((item) => item.outcome === "fixed");
    if (attempted.length - lastSuccess - 1 >= crew.config.maxConsecutiveFailures) {
      state.stopped = true;
      state.note = `${crew.config.maxConsecutiveFailures} failures in a row`;
      log(state.note);
    }
    state.current = null;
  },

  async report(crew) {
    const state = crew.store.state;
    if (state.results.length) {
      try {
        state.gate = await crew.sonar.currentGate();
      } catch (error) {
        log(`could not read the final quality gate: ${(error as Error).message}`);
      }
    }
    state.status = "finished";
    state.endedAt ??= new Date().toISOString();
    // "finished" is saved only with this step's checkpoint: a run killed here is resumed, so the
    // report is still written and posted (the webhook may then receive it twice).
    crew.store.tick();
    const report = writeReport(crew.config, state);
    if (!state.webhookSent) state.webhookSent = await postWebhook(report);
  },
};

const LOOP = ["next", "code", "inspect", "check", "commit", "scan", "gate", "settle"];
const ORDER = ["triage", "plan", "baseline", ...LOOP, "report"];

export function nightWorkflow(): AgentWorkflow {
  return {
    id: "tamnivo-night",
    name: "Tamnivo night",
    entryNodeIds: ["triage"],
    nodes: ORDER.map((id) => ({ id, kind: "tool", config: { tool: `tamnivo_${id}` } })),
    edges: [
      ...ORDER.slice(1).map((target, i) => ({ id: `${ORDER[i]}-${target}`, source: ORDER[i]!, target })),
      workflowLoopEdge("settle", "next", { until: { path: "output.content.done", equals: true }, maxPasses: 1000 }),
    ],
  };
}

async function orchestrate(crew: Crew): Promise<void> {
  let failure: unknown;
  const tools = new ToolRegistry();
  for (const [id, step] of Object.entries(steps)) {
    tools.register(
      defineTool({
        name: `tamnivo_${id}`,
        description: `Tamnivo ${id} step`,
        inputSchema: { type: "object", additionalProperties: true },
        async execute() {
          try {
            await step(crew);
          } catch (error) {
            failure = error; // Omega masks tool errors, so keep the original.
            throw error;
          }
          return { done: Boolean(crew.store.state.stopped) || remaining(crew).length === 0 };
        },
      }),
    );
  }
  const runner = new AgentWorkflowRunner({
    runtime: new OmegaRuntime({ tools }),
    journal: false, // the steps are safe to repeat
    maxSupersteps: 100_000,
    onCheckpoint(checkpoint) {
      if (checkpoint.phase === "failed") return;
      crew.store.state.checkpoint = checkpoint;
      crew.store.commit();
    },
  });
  const workflow = nightWorkflow();
  const checkpoint = crew.store.state.checkpoint;
  const output = checkpoint
    ? await runner.resume(workflow, { input: {} }, { checkpoint })
    : await runner.run(workflow, { input: {} });
  if (output.status !== "succeeded") {
    throw failure ?? new Error(output.steps.find((step) => step.error)?.error ?? `workflow ${output.status}`);
  }
}

/** Start or resume a night. Returns the process exit code. */
export async function runNight(config: Config, token: string, options: { retryDelaysMs?: number[] } = {}): Promise<number> {
  const release = acquireLock(config.workDir);
  let heartbeat: NodeJS.Timeout | undefined;
  try {
    const childRecord = childRecordPath(config.workDir);
    killOrphan(childRecord);
    const clone = Clone.open(config.workDir);
    clone.removeStaleLocks();

    const saved = loadState(config.workDir);
    const resuming = saved !== undefined && saved.status !== "finished";
    const state = resuming ? saved : newRunState();
    if (resuming) {
      log(`resuming the run started ${state.startedAt}`);
      if (state.status === "paused") delete state.note;
      state.status = "running";
    }
    const store = new StateStore(config.workDir, state);
    store.commit();
    heartbeat = setInterval(() => store.tick(), 2000);

    const sonar = new SonarClient({ ...config.sonar, token, ...options });
    const memory = await CrewMemory.open(memoryPath(config.workDir), config.sonar.projectKey);
    try {
      await orchestrate({ config, clone, sonar, memory, store, token, childRecord });
    } catch (error) {
      clearInterval(heartbeat);
      // Fall back to the last completed step; the unfinished one runs again next time.
      const last = loadState(config.workDir) ?? state;
      const unreachable = error instanceof PauseError || error instanceof SonarUnreachableError;
      last.status = "paused";
      last.note = redact((error as Error).message);
      new StateStore(config.workDir, last).commit();
      writeReport(config, last);
      log(`paused: ${last.note}`);
      return unreachable ? 75 : 1;
    }
    log(`report written to ${config.reportPath}`);
    return state.stopped ? 1 : 0;
  } finally {
    clearInterval(heartbeat);
    release();
  }
}
