/**
 * The run's saved state. It is written atomically after every step, together with the Omega
 * checkpoint that says which step comes next, so the two can never disagree.
 */
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { AgentWorkflowCheckpoint } from "@future-agi/omega-core";
import { allowedPath, readJson, writeFileAtomic } from "./fsx.ts";
import type { Skipped } from "./planner.ts";
import type { Authority, Decision, Investigation } from "./policy.ts";
import { redact } from "./redact.ts";
import type { Gate } from "./sonar.ts";
import type { Candidate } from "./triage.ts";

export interface PullRequestRef {
  number: number;
  url: string;
}

export interface Result {
  issue: Candidate;
  outcome: "merged" | "waiting" | "rejected" | "declined" | "recommended" | "skipped";
  authority?: Authority;
  reason?: string;
  commit?: string;
  /** The commit that undid `commit`. */
  revertedBy?: string;
  pr?: string;
  investigation?: Investigation;
  attempts?: number;
  verification?: string[];
}

/** The issue being worked on, passed from step to step. */
export interface Current {
  issue: Candidate;
  /** The commit the fix starts from. */
  base: string;
  skip?: string;
  investigation?: Investigation;
  decision?: Decision;
  attempt: number;
  /** The commit of the latest attempt: the next correction starts here. */
  tip?: string;
  /** Output of the failed verification, for the attempt now under way. */
  feedback?: string;
  /** `feedback` set means Tirion may be asked to correct it. */
  failure?: { reason: string; blocking: boolean; feedback?: string };
  /** Content hashes of the files as inspected; what gets checked is what gets committed. */
  hashes?: Record<string, string>;
  /** Test files the change adds or edits. */
  tests?: string[];
  /** This attempt's commit. */
  commit?: string;
  /** Set once any attempt has been uploaded or pushed. */
  sent?: boolean;
  ceTaskUrl?: string;
  pr?: PullRequestRef;
  /** What was verified, in words. */
  checks: string[];
  passed?: boolean;
  /** Verification that is missing: not a pass, and nothing to correct. */
  pending?: string;
  merged?: string;
  /** Why a passed change is left for a human. */
  held?: string;
}

export interface RunState {
  version: 2;
  runId: string;
  status: "running" | "paused" | "finished";
  /** Why the run ended early or is paused. */
  note?: string;
  stopped?: boolean;
  startedAt: string;
  endedAt?: string;
  workMs: number;
  waitMs: number;
  gateAtStart?: Gate;
  gate?: Gate;
  rejected: Record<string, number>;
  skipped: Skipped[];
  queue: Candidate[];
  results: Result[];
  current: Current | null;
  /** The cooldown: no new fix before this time (epoch ms). */
  notBefore: number;
  webhookSent: boolean;
  checkpoint?: AgentWorkflowCheckpoint;
}

export function newRunState(now = new Date()): RunState {
  return {
    version: 2,
    runId: now.toISOString().replace(/[:.]/g, "-"),
    status: "running",
    startedAt: now.toISOString(),
    workMs: 0,
    waitMs: 0,
    rejected: {},
    skipped: [],
    queue: [],
    results: [],
    current: null,
    notBefore: 0,
    webhookSent: false,
  };
}

export class LockedError extends Error {}

/**
 * One run per work directory. The lock is an exclusive SQLite transaction, which the operating
 * system drops when the process dies, so a killed run never leaves a stale lock.
 */
export function acquireLock(workDir: string): () => void {
  const dir = allowedPath(join(workDir, "state"));
  mkdirSync(dir, { recursive: true });
  // An absolute file path, never a `file:` URI or `:memory:`.
  const db = new DatabaseSync(allowedPath(join(dir, "lock.sqlite")));
  try {
    db.exec("PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE");
  } catch (error) {
    db.close();
    if (!/locked|busy/i.test((error as Error).message)) throw error;
    throw new LockedError(`another Tamnivo run is using ${workDir}`);
  }
  return () => db.close();
}

export const statePath = (workDir: string) => join(workDir, "state", "run.json");

export function loadState(workDir: string): RunState | undefined {
  const state = readJson<RunState>(statePath(workDir));
  // A finished night of the first version has nothing left to resume.
  if ((state?.version as number) === 1 && state?.status === "finished") return undefined;
  if (state && state.version !== 2) {
    throw new Error(`${statePath(workDir)} is from another version of Tamnivo: run \`prepare --fresh\``);
  }
  return state;
}

export class StateStore {
  /** Steps change this freely; nothing reaches disk until `commit`. */
  readonly state: RunState;
  private saved: RunState;
  private readonly path: string;
  private phase: "work" | "wait" = "work";
  private since = Date.now();

  constructor(workDir: string, state: RunState) {
    this.path = statePath(workDir);
    this.state = state;
    this.saved = structuredClone(state);
  }

  commit(): void {
    this.countTime();
    this.saved = structuredClone(this.state);
    this.write();
  }

  /** Save the time spent so far without saving the unfinished step. */
  tick(): void {
    this.countTime();
    this.write();
  }

  setPhase(phase: "work" | "wait"): void {
    this.countTime();
    this.phase = phase;
  }

  private countTime(): void {
    const now = Date.now();
    const key = this.phase === "work" ? "workMs" : "waitMs";
    this.state[key] += now - this.since;
    this.saved[key] = this.state[key];
    this.since = now;
  }

  private write(): void {
    writeFileAtomic(this.path, redact(JSON.stringify(this.saved)));
  }
}
