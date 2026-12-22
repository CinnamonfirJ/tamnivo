/**
 * What happens to a fix once it has passed the checks on this machine. Two ways: `local` keeps it
 * as a commit in the clone and uploads the analysis itself; `pr` (pull-request.ts) pushes a branch
 * and lets CI judge it.
 */
import type { Clone } from "./clone.ts";
import type { Config } from "./config.ts";
import { redact } from "./redact.ts";
import type { Gate, SonarClient } from "./sonar.ts";
import type { Current, Result } from "./state.ts";
import type { Candidate } from "./triage.ts";
import { runScanner } from "./verifier.ts";

export type Verdict =
  | { kind: "passed"; checks: string[] }
  /** `feedback` set means Tirion may be asked to correct the change. */
  | { kind: "failed"; reason: string; blocking: boolean; feedback?: string }
  /** Something needed is missing: not a pass, and nothing to correct. */
  | { kind: "pending"; reason: string };

export interface Delivery {
  /** Put the clone on the code SonarQube's findings are about, before anything looks at it. */
  checkoutBase(): Promise<void>;
  /** Get the clone ready for an issue. */
  start(issue: Candidate): Promise<{ base: string; skip?: string }>;
  /** Send the current commit away to be analysed. Returns why that could not be done. */
  deliver(current: Current): Promise<string | undefined>;
  verify(current: Current): Promise<Verdict>;
  /** Merge a passed change if every condition holds, otherwise say why not in `current.held`. */
  merge(current: Current): Promise<void>;
  accept(current: Current): Promise<Pick<Result, "outcome" | "commit" | "pr" | "reason">>;
  reject(current: Current, reason: string): Promise<Pick<Result, "commit" | "revertedBy" | "pr" | "reason">>;
}

export const commitMessage = (issue: Candidate) =>
  `Fix ${issue.rule} in ${issue.file}:${issue.line}\n\n${issue.message}\n\nTamnivo-Issue: ${issue.key}`;

export class LocalDelivery implements Delivery {
  private readonly config: Config;
  private readonly clone: Clone;
  private readonly sonar: SonarClient;
  private readonly token: string;
  private readonly childRecord: string;
  private readonly onGate: (gate: Gate) => void;

  constructor(options: {
    config: Config;
    clone: Clone;
    sonar: SonarClient;
    token: string;
    childRecord: string;
    onGate: (gate: Gate) => void;
  }) {
    this.config = options.config;
    this.clone = options.clone;
    this.sonar = options.sonar;
    this.token = options.token;
    this.childRecord = options.childRecord;
    this.onGate = options.onGate;
  }

  private scan(): Promise<string> {
    return runScanner(this.config, this.clone.dir, this.token, this.childRecord);
  }

  async checkoutBase(): Promise<void> {
    this.clone.discardChanges();
  }

  async start(): Promise<{ base: string }> {
    this.clone.discardChanges();
    return { base: this.clone.head() };
  }

  async deliver(current: Current): Promise<string | undefined> {
    this.clone.discardChanges();
    current.sent = true;
    try {
      current.ceTaskUrl = await this.scan();
      return undefined;
    } catch (error) {
      return (error as Error).message;
    }
  }

  async verify(current: Current): Promise<Verdict> {
    let gate: Gate;
    try {
      const timeout = this.config.analysisTimeoutMinutes * 60_000;
      gate = await this.sonar.gateForAnalysis(await this.sonar.waitForAnalysis(current.ceTaskUrl!, timeout));
    } catch (error) {
      return { kind: "failed", reason: `could not read the quality gate: ${(error as Error).message}`, blocking: false };
    }
    this.onGate(gate);
    // Only an explicit OK passes; "NONE" means nothing was verified.
    if (gate.status === "OK") return { kind: "passed", checks: ["quality gate OK"] };
    const reason = `quality gate ${gate.status}: ${gate.failing.join("; ")}`;
    return { kind: "failed", reason, blocking: true, feedback: `The SonarQube ${reason}` };
  }

  async merge(): Promise<void> {}

  async accept(current: Current): Promise<Pick<Result, "outcome" | "commit" | "reason">> {
    this.clone.discardChanges();
    const commit = this.clone.squash(current.base, current.tip!, commitMessage(current.issue));
    return { outcome: "waiting", commit, reason: "committed in the clone, waiting for you to take it" };
  }

  /** Nothing unverified stays: an uploaded change is reverted, any other is simply dropped. */
  async reject(current: Current, reason: string): Promise<Pick<Result, "commit" | "revertedBy" | "reason">> {
    if (!current.sent) {
      this.clone.resetTo(current.base);
      return { reason };
    }
    this.clone.discardChanges();
    const commit = this.clone.squash(current.base, current.tip!, commitMessage(current.issue));
    const revertedBy = this.clone.revert(commit);
    // Put the server's picture back in step with the clone.
    try {
      await this.scan();
    } catch (error) {
      reason += `; re-analysis after the revert also failed: ${redact((error as Error).message)}`;
    }
    return { commit, revertedBy, reason };
  }
}
