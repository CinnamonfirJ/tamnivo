/**
 * A night as an Omega workflow:
 *
 *   triage -> plan -> baseline -> next -> investigate -> code -> inspect -> commit -> check
 *                                  ^                                                   |
 *                                  +-- settle <- merge <- verify <- deliver <----------+
 *
 * and `report` once nothing is left. A failed check or gate goes round the loop again for the same
 * issue, so that Tirion can correct it. After every step Omega hands over a checkpoint, saved
 * atomically together with the run state. A killed run resumes at the step after the last
 * checkpoint, so every step must be safe to repeat.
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
import { Clone, CloneError } from "./clone.ts";
import { runCoder } from "./coder.ts";
import { MAX_PASSES, type Config } from "./config.ts";
import { commitMessage, LocalDelivery, type Delivery } from "./delivery.ts";
import { killOrphan } from "./exec.ts";
import { GitHub, GitHubUnreachableError } from "./github.ts";
import { runInvestigation } from "./investigator.ts";
import { CrewMemory } from "./memory.ts";
import { plan } from "./planner.ts";
import { decide, lower, mayEdit } from "./policy.ts";
import { PullRequestDelivery } from "./pull-request.ts";
import { decision, log, openRunLog, redact } from "./redact.ts";
import { postWebhook, writeReport } from "./report.ts";
import { SonarClient, SonarUnreachableError } from "./sonar.ts";
import { acquireLock, loadState, newRunState, StateStore, type Current, type Result } from "./state.ts";
import { relatedTests, testSelector } from "./testing.ts";
import { triage } from "./triage.ts";
import { inspectChange, runCheck } from "./verifier.ts";

/** Something outside is unavailable: keep the state as it is and try again later. */
class PauseError extends Error {}

interface Crew {
  config: Config;
  clone: Clone;
  sonar: SonarClient;
  memory: CrewMemory;
  store: StateStore;
  childRecord: string;
  delivery: Delivery;
}

export const childRecordPath = (workDir: string) => join(workDir, "state", "child.json");
export const memoryPath = (workDir: string) => join(workDir, "memory.json");

async function pause(store: StateStore, ms: number): Promise<void> {
  const until = Date.now() + ms;
  store.setPhase("wait");
  try {
    while (Date.now() < until) {
      await new Promise((done) => setTimeout(done, Math.min(1000, until - Date.now())));
      store.tick();
    }
  } finally {
    store.setPhase("work");
  }
}

/** The issue still in play: not skipped, not failed and allowed to be edited. */
function editing(crew: Crew): Current | undefined {
  const current = crew.store.state.current;
  if (!current || current.skip || current.failure || !current.decision) return undefined;
  return mayEdit(current.decision.authority) ? current : undefined;
}

/** `feedback` makes the failure one that Tirion may be asked to correct. */
function fail(current: Current, reason: string, blocking: boolean, feedback?: string): void {
  current.failure = {
    reason: redact(reason).slice(0, 600),
    blocking,
    ...(feedback === undefined ? {} : { feedback: redact(feedback).slice(-3000) }),
  };
  decision("verifier", `failed: ${current.failure.reason}`);
}

function remaining(crew: Crew) {
  const done = new Set(crew.store.state.results.map((result) => result.issue.key));
  return crew.store.state.queue.filter((issue) => !done.has(issue.key));
}

/** Call Tirion, waiting while its provider cannot be reached. */
async function reachingProvider<T extends { kind: string }>(crew: Crew, call: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    // Discard whatever an interrupted or unreachable call left behind.
    crew.clone.discardChanges();
    const result = await call();
    if (result.kind !== "unreachable") return result;
    if (attempt >= crew.config.unreachableRetries) {
      crew.clone.discardChanges();
      throw new PauseError("the model provider is unreachable");
    }
    log(`  provider unreachable, retrying in ${crew.config.unreachableRetryMinutes} minute(s)`);
    await pause(crew.store, crew.config.unreachableRetryMinutes * 60_000);
  }
}

const steps: Record<string, (crew: Crew) => Promise<void>> = {
  async triage(crew) {
    await crew.delivery.checkoutBase();
    const issues = [...(await crew.sonar.openIssues()), ...(await crew.sonar.openHotspots())];
    const { eligible, rejected } = triage(issues, crew.config, crew.clone.dir);
    crew.store.state.queue = eligible;
    crew.store.state.rejected = rejected;
    decision("triage", `${issues.length} open finding(s), ${eligible.length} the crew may look at`);
  },

  async plan(crew) {
    const state = crew.store.state;
    const { queue, skipped } = plan(state.queue, await crew.memory.outcomes(), {
      maxIssues: crew.config.maxIssues,
      maxPerRule: crew.config.maxPerRule,
      retryFailed: crew.config.retryFailed,
      policy: crew.config.policy,
      isInClone: (commit) => crew.clone.isAncestorOfHead(commit),
    });
    state.queue = queue;
    state.skipped = skipped;
    decision("planner", `planned ${queue.length} issue(s), skipped ${skipped.length}`);
  },

  /** A check command or quality gate that already fails would fail every fix and waste the night. */
  async baseline(crew) {
    const state = crew.store.state;
    if (!state.queue.length) return;
    const stop = (note: string) => {
      state.stopped = true;
      state.note = redact(note);
      decision("verifier", state.note);
    };
    const gate = await crew.sonar.currentGate();
    state.gateAtStart = gate;
    state.gate = gate;
    // With pull requests each change is judged by its own gate, so the branch's may be failing.
    if (crew.config.delivery === "local" && gate.status !== "OK") {
      return stop(`the quality gate is already ${gate.status} before any change`);
    }
    crew.clone.discardChanges();
    const all = testSelector([], state.queue[0]!.file);
    const broken = await runCheck(crew.config, crew.clone.dir, crew.childRecord, all);
    crew.clone.discardChanges();
    if (broken) stop(`the check command fails before any change: ${broken.reason}`);
  },

  async next(crew) {
    const state = crew.store.state;
    // An issue sent back to Tirion stays.
    if (state.current?.feedback !== undefined) return;
    state.current = null;
    const issue = remaining(crew)[0];
    if (state.stopped || !issue) return;
    const cooldown = state.notBefore - Date.now();
    if (cooldown > 0) {
      log(`cooling down for ${Math.ceil(cooldown / 1000)}s`);
      await pause(crew.store, cooldown);
    }
    const { base, skip } = await crew.delivery.start(issue);
    const current: Current = { issue, base, attempt: 1, checks: [] };
    // Ask again: earlier fixes move lines, and someone may have closed the issue since triage.
    const live = skip ? undefined : await crew.sonar.openIssue(issue.key, issue.type);
    if (skip) current.skip = skip;
    else if (!live?.line) current.skip = "no longer open in SonarQube";
    else current.issue = { ...issue, line: live.line, message: live.message };
    state.current = current;
    log(`${issue.type} ${issue.severity} ${issue.rule} ${issue.file}:${current.issue.line}`);
  },

  async investigate(crew) {
    const current = crew.store.state.current;
    if (!current || current.skip || current.failure || current.investigation) return;
    const result = await reachingProvider(crew, () =>
      runInvestigation(crew.config, current.issue, crew.clone.dir, crew.childRecord),
    );
    if (crew.clone.head() !== current.base || crew.clone.changes().length) {
      crew.clone.resetTo(current.base);
      return fail(current, "the investigation changed files, though it must not", false);
    }
    if (result.kind !== "done") return fail(current, (result as { reason: string }).reason, false);
    const found = result.investigation;
    current.investigation = found;
    current.decision = decide(current.issue, found, crew.config);
    decision(
      "investigator",
      `actionable ${found.actionable}, testable ${found.testable}, confidence ${found.confidence}, ` +
        `risk ${found.risk}: ${found.reason}`,
    );
    decision("policy", `${current.decision.authority} (${current.decision.why.join("; ")})`);
  },

  async code(crew) {
    const current = editing(crew);
    if (!current) return;
    const { issue, feedback } = current;
    const task = {
      issue,
      decision: current.decision!,
      investigation: current.investigation!,
      ...(feedback === undefined ? {} : { feedback }),
    };
    decision("coder", `attempt ${current.attempt} of ${crew.config.maxAttempts}`);
    const result = await reachingProvider(crew, () => {
      crew.clone.resetTo(current.tip ?? current.base);
      return runCoder(crew.config, task, crew.clone.dir, crew.childRecord);
    });
    if (result.kind === "failed") fail(current, result.reason, false);
  },

  async inspect(crew) {
    const current = editing(crew);
    if (!current) return;
    const { issue } = current;
    const decided = current.decision!;
    const change = {
      file: issue.file,
      base: current.base,
      from: current.tip ?? current.base,
      mayEditTests: issue.test || decided.authority !== "auto",
    };
    const inspection = inspectChange(crew.clone, change, crew.config);
    if (inspection.problem !== undefined) return fail(current, inspection.problem, true);
    current.tests = inspection.tests;
    current.hashes = Object.fromEntries(inspection.files.map((file) => [file, crew.clone.fileHash(file)]));
    // The real size is known now. It can only take authority away.
    const again = decide(issue, current.investigation!, crew.config, inspection.lines);
    const authority = lower(decided.authority, again.authority);
    if (authority !== decided.authority) {
      current.decision = { ...decided, authority, why: [...new Set([...decided.why, ...again.why])] };
      decision("policy", `the change is ${inspection.lines} lines: ${authority}`);
    }
  },

  /** Every attempt is committed before it is checked, so that a correction can start from it. */
  async commit(crew) {
    const current = editing(crew);
    if (!current) return;
    const trailer = `Tamnivo-Attempt: ${current.issue.key} ${current.attempt}`;
    current.commit =
      crew.clone.findCommit(current.tip ?? current.base, trailer) ??
      crew.clone.commit(Object.keys(current.hashes!), `${commitMessage(current.issue)}\n${trailer}`);
    current.tip = current.commit;
  },

  async check(crew) {
    const current = editing(crew);
    if (!current) return;
    const { issue } = current;
    const decided = current.decision!;
    const { clone, config, childRecord } = crew;
    clone.discardChanges();
    const unchanged = () =>
      clone.head() === current.commit &&
      Object.entries(current.hashes!).every(([file, hash]) => clone.fileHash(file) === hash);
    if (!unchanged()) return fail(current, "a file changed after it was inspected", false);

    const changedTests = current.tests ?? [];
    const related = relatedTests(clone.files(), issue.file, (file) => clone.read(file));
    const tests = [...new Set([...related, ...changedTests])];
    if (decided.testRequired && !changedTests.length) {
      const why = "no test shows the bug";
      return fail(current, why, true, `${why}: add a test that fails without the fix and passes with it`);
    }
    if (decided.authority === "verified" && !tests.length) {
      const why = "no test covers the changed file";
      return fail(current, why, true, `${why}: add a test for the code you changed`);
    }
    const selector = testSelector(tests, issue.file);
    const broken = await runCheck(config, clone.dir, childRecord, selector);
    if (broken) return fail(current, broken.reason, true, broken.output);
    clone.discardChanges();
    if (!unchanged()) return fail(current, "the check command modified the file or the history", false);
    current.checks.push(`check command passed${tests.length ? ` (tests: ${tests.join(", ")})` : ""}`);

    if (decided.testRequired) {
      // The same tests against the code as it was: they have to fail, or they show nothing.
      clone.restoreFile(current.base, issue.file);
      const without = await runCheck(config, clone.dir, childRecord, testSelector(changedTests, issue.file));
      clone.discardChanges();
      if (!without) {
        const why = "the new test passes without the fix, so it does not show the bug";
        return fail(current, why, true, why);
      }
      current.checks.push("the new test fails without the fix and passes with it");
    }
    decision("verifier", current.checks.at(-1)!);
  },

  async deliver(crew) {
    const current = editing(crew);
    if (!current) return;
    const problem = await crew.delivery.deliver(current);
    if (problem) fail(current, problem, false);
  },

  async verify(crew) {
    const current = editing(crew);
    if (!current) return;
    const verdict = await crew.delivery.verify(current);
    if (verdict.kind === "failed") return fail(current, verdict.reason, verdict.blocking, verdict.feedback);
    if (verdict.kind === "pending") {
      current.pending = verdict.reason;
      decision("verifier", verdict.reason);
      return;
    }
    current.passed = true;
    current.checks.push(...verdict.checks);
    decision("verifier", verdict.checks.join("; "));
  },

  async merge(crew) {
    const current = editing(crew);
    if (current?.passed) await crew.delivery.merge(current);
  },

  async settle(crew) {
    const state = crew.store.state;
    const current = state.current;
    if (!current) return;
    const { issue, failure, skip, investigation } = current;
    const authority = current.decision?.authority;

    if (!skip && failure?.feedback !== undefined && current.attempt < crew.config.maxAttempts) {
      decision("coder", `sending the failure back to Tirion`);
      current.checks.push(`attempt ${current.attempt} failed: ${failure.reason}`);
      current.feedback = failure.feedback;
      current.attempt++;
      delete current.failure;
      delete current.commit;
      delete current.hashes;
      delete current.ceTaskUrl;
      delete current.passed;
      delete current.pending;
      return;
    }

    let result: Result;
    if (skip) {
      result = { issue, outcome: "skipped", reason: skip };
    } else if (failure) {
      // Keep why it was sent back: the last attempt may only say that nothing changed.
      const earlier = current.checks.filter((line) => line.startsWith("attempt "));
      const reason = [failure.reason, ...earlier.map((line) => `(${line})`)].join(" ");
      result = { issue, outcome: "rejected", ...(await crew.delivery.reject(current, reason)) };
    } else if (!mayEdit(authority!)) {
      const outcome = authority === "recommend" ? "recommended" : "declined";
      const why = current.decision!.why.filter((line) => line.startsWith("lowered")).at(-1);
      result = { issue, outcome, reason: why?.replace(/^lowered to \w+: /, "") ?? "never edited, for you to review" };
    } else {
      result = { issue, ...(await crew.delivery.accept(current)) };
    }
    if (!skip) {
      Object.assign(result, {
        ...(authority ? { authority } : {}),
        ...(investigation ? { investigation } : {}),
        ...(authority && mayEdit(authority) ? { attempts: current.attempt, verification: current.checks } : {}),
      });
    }
    decision("policy", `${issue.key}: ${result.outcome}${result.reason ? `, ${result.reason}` : ""}`);
    state.results = [...state.results.filter((item) => item.issue.key !== issue.key), result];

    if (result.outcome !== "skipped") {
      await crew.memory.remember({
        runId: state.runId,
        issueKey: issue.key,
        rule: issue.rule,
        file: issue.file,
        outcome: result.outcome,
        blocking: result.outcome === "rejected" ? Boolean(failure?.blocking) : true,
        ...(result.reason ? { reason: result.reason } : {}),
        ...(result.commit && (result.outcome === "waiting" || result.outcome === "merged")
          ? { commit: result.commit }
          : {}),
        ...(result.outcome === "waiting" && result.pr ? { pr: result.pr } : {}),
      });
    }
    // The pause is there for the server and CI to settle, which only a change disturbs.
    if (!skip && authority && mayEdit(authority)) {
      state.notBefore = Date.now() + crew.config.cooldownMinutes * 60_000;
    }
    const attempted = state.results.filter((item) => ["merged", "waiting", "rejected"].includes(item.outcome));
    const lastSuccess = attempted.findLastIndex((item) => item.outcome !== "rejected");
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
    decision("reporter", `report written to ${crew.config.reportPath}`);
    if (!state.webhookSent) state.webhookSent = await postWebhook(report);
  },
};

const LOOP = ["next", "investigate", "code", "inspect", "commit", "check", "deliver", "verify", "merge", "settle"];
const ORDER = ["triage", "plan", "baseline", ...LOOP, "report"];

export function nightWorkflow(): AgentWorkflow {
  return {
    id: "tamnivo-night",
    name: "Tamnivo night",
    entryNodeIds: ["triage"],
    nodes: ORDER.map((id) => ({ id, kind: "tool", config: { tool: `tamnivo_${id}` } })),
    edges: [
      ...ORDER.slice(1).map((target, i) => ({ id: `${ORDER[i]}-${target}`, source: ORDER[i]!, target })),
      workflowLoopEdge("settle", "next", { until: { path: "output.content.done", equals: true }, maxPasses: MAX_PASSES }),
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
    maxSupersteps: 1_000_000,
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

export interface Secrets {
  sonarToken: string;
  /** Needed with delivery "pr". */
  githubToken?: string;
}

async function openDelivery(crew: Omit<Crew, "delivery">, secrets: Secrets, retryDelaysMs?: number[]): Promise<Delivery> {
  const { config, clone, sonar, store, childRecord } = crew;
  if (config.delivery === "local") {
    const onGate = (gate: NonNullable<typeof store.state.gate>) => void (store.state.gate = gate);
    return new LocalDelivery({ config, clone, sonar, token: secrets.sonarToken, childRecord, onGate });
  }
  const repository = config.github!;
  if (clone.origin() !== repository.url) {
    throw new CloneError(`the clone was made from ${clone.origin()}, not ${repository.url}: run \`prepare --fresh\``);
  }
  const github = new GitHub(repository, secrets.githubToken!, retryDelaysMs);
  const defaultBranch = await github.defaultBranch();
  return new PullRequestDelivery({
    config,
    clone,
    sonar,
    github,
    baseBranch: config.target.branch ?? defaultBranch,
    token: secrets.githubToken!,
    onWait: (ms) => pause(store, ms),
  });
}

/** Start or resume a night. Returns the process exit code. */
export async function runNight(config: Config, secrets: Secrets, options: { retryDelaysMs?: number[] } = {}): Promise<number> {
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
    openRunLog(join(config.runsDir, `${state.runId}.log`));
    if (resuming) {
      log(`resuming the run started ${state.startedAt}`);
      if (state.status === "paused") delete state.note;
      state.status = "running";
    }
    const store = new StateStore(config.workDir, state);
    store.commit();
    heartbeat = setInterval(() => store.tick(), 2000);

    const sonar = new SonarClient({ ...config.sonar, token: secrets.sonarToken, ...options });
    const memory = await CrewMemory.open(memoryPath(config.workDir), config.sonar.projectKey);
    try {
      const crew = { config, clone, sonar, memory, store, childRecord };
      await orchestrate({ ...crew, delivery: await openDelivery(crew, secrets, options.retryDelaysMs) });
    } catch (error) {
      clearInterval(heartbeat);
      // Fall back to the last completed step; the unfinished one runs again next time.
      const last = loadState(config.workDir) ?? state;
      const unreachable = [PauseError, SonarUnreachableError, GitHubUnreachableError].some((type) => error instanceof type);
      last.status = "paused";
      last.note = redact((error as Error).message);
      new StateStore(config.workDir, last).commit();
      writeReport(config, last);
      log(`paused: ${last.note}`);
      return unreachable ? 75 : 1;
    }
    return state.stopped ? 1 : 0;
  } finally {
    clearInterval(heartbeat);
    openRunLog(undefined);
    release();
  }
}
