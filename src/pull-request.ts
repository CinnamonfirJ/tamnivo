/**
 * Delivery by pull request: one `tamnivo/<issue-key>` branch and one pull request per issue. CI
 * runs the tests and the analysis; Tamnivo only reads the results, and a missing, pending or
 * unknown result is never a pass. Branch protection is what enforces that on GitHub's side.
 */
import type { Clone } from "./clone.ts";
import type { Config, GitHubConfig } from "./config.ts";
import type { Delivery, Verdict } from "./delivery.ts";
import type { Check, GitHub } from "./github.ts";
import { mayMerge } from "./policy.ts";
import { decision, redact } from "./redact.ts";
import type { Gate, SonarClient } from "./sonar.ts";
import type { Current, Result } from "./state.ts";
import type { Candidate } from "./triage.ts";

export const branchOf = (issue: Candidate) => `tamnivo/${issue.key}`;

/** Text from a tool or a model, kept from mentioning people or closing issues. */
const inert = (text: string) => text.replace(/\s+/g, " ").replace(/([@#])/g, "$1\u200b");

export function pullRequestBody(config: Config, current: Current, verification: string[]): string {
  const { issue, investigation: found, decision: decided } = current;
  const merges = decided && mayMerge(decided.authority) && config.github!.autoMerge;
  return redact(
    [
      "## Issue",
      "",
      `- ${issue.rule} (${issue.severity} ${issue.type}) in \`${issue.file}:${issue.line}\``,
      `- ${inert(issue.message)}`,
      `- SonarQube key \`${issue.key}\`, project \`${config.sonar.projectKey}\``,
      "",
      "## Investigation",
      "",
      `- Actionable: ${found?.actionable}; testable: ${found?.testable}; confidence: ${found?.confidence}; risk: ${found?.risk}`,
      `- Plan: ${inert(found?.plan ?? "")}`,
      `- Reason: ${inert(found?.reason ?? "")}`,
      "",
      "## Authority",
      "",
      `**${decided?.authority}**. ${merges ? "Tamnivo merges this once every required check and the quality gate pass." : "A human reviews and merges this."}`,
      "",
      ...(decided?.why ?? []).map((why) => `- ${inert(why)}`),
      "",
      "## Verification",
      "",
      ...verification.map((line) => `- ${inert(line)}`),
    ].join("\n"),
  );
}

export class PullRequestDelivery implements Delivery {
  private readonly config: Config;
  private readonly repository: GitHubConfig;
  private readonly clone: Clone;
  private readonly sonar: SonarClient;
  private readonly github: GitHub;
  private readonly baseBranch: string;
  private readonly token: string;
  private readonly onWait: (ms: number) => Promise<void>;

  constructor(options: {
    config: Config;
    clone: Clone;
    sonar: SonarClient;
    github: GitHub;
    baseBranch: string;
    token: string;
    onWait: (ms: number) => Promise<void>;
  }) {
    this.config = options.config;
    this.repository = options.config.github!;
    this.clone = options.clone;
    this.sonar = options.sonar;
    this.github = options.github;
    this.baseBranch = options.baseBranch;
    this.token = options.token;
    this.onWait = options.onWait;
  }

  /** The last issue's branch may still be checked out, with changes that were rejected. */
  async checkoutBase(): Promise<void> {
    this.clone.discardChanges();
    this.clone.detachAt(this.clone.fetchBranch(this.baseBranch));
  }

  async start(issue: Candidate): Promise<{ base: string; skip?: string }> {
    const branch = branchOf(issue);
    this.clone.discardChanges();
    const base = this.clone.fetchBranch(this.baseBranch);
    const open = await this.github.findPull(branch, this.baseBranch);
    if (open) return { base, skip: `there is already a pull request for it: ${open.url}` };
    if (await this.github.branchExists(branch)) return { base, skip: `the branch ${branch} already exists on GitHub` };
    this.clone.startBranch(branch, base);
    return { base };
  }

  async deliver(current: Current): Promise<string | undefined> {
    const branch = branchOf(current.issue);
    this.clone.discardChanges();
    // Pushing the same commit again does nothing, so this step can be repeated.
    const refused = this.clone.pushBranch(this.repository.url, current.commit!, branch, this.baseBranch, this.token);
    if (refused) return `GitHub refused the push to ${branch}: ${refused}`;
    current.sent = true;
    const { issue } = current;
    const title = `Fix ${issue.rule} in ${issue.file.split("/").at(-1)}:${issue.line}`;
    const body = pullRequestBody(this.config, current, [...current.checks, "CI and quality gate: not read yet"]);
    const pull = await this.github.openPull(branch, this.baseBranch, title, body);
    current.pr = { number: pull.number, url: pull.url };
    decision("delivery", `pushed ${branch}, pull request ${pull.url}`);
    return undefined;
  }

  private async expectedChecks(): Promise<string[]> {
    const { required } = await this.github.protection(this.baseBranch);
    return [...new Set([...required, ...this.repository.requiredChecks])];
  }

  /** Wait until CI and the analysis of exactly this commit have answered, or give up. */
  async verify(current: Current): Promise<Verdict> {
    const sha = current.commit!;
    const number = current.pr!.number;
    const expected = await this.expectedChecks();
    const deadline = Date.now() + this.repository.checksTimeoutMinutes * 60_000;
    for (;;) {
      const checks = await this.github.checks(sha);
      const gate = await this.sonar.pullRequestGate(number, sha);
      const missing = expected.filter((name) => !checks.has(name));
      const running = [...checks.values()].filter((check) => check.state === "pending").map((check) => check.name);
      const failed = [...checks.values()].filter((check) => check.state === "failure");
      const answered = checks.size > 0 && !missing.length && !running.length;
      // A failed CI job never uploads an analysis, so do not wait for one.
      if (answered && (gate || failed.length)) return this.judge(number, expected, checks, failed, gate);
      if (Date.now() >= deadline) {
        const waiting = [
          ...missing.map((name) => `check ${name} is missing`),
          ...running.map((name) => `check ${name} is still pending`),
          ...(checks.size ? [] : ["there are no checks"]),
          ...(gate ? [] : ["there is no analysis of this commit"]),
        ];
        return { kind: "pending", reason: `not verified: ${waiting.join(", ")}` };
      }
      await this.onWait(this.repository.pollSeconds * 1000);
    }
  }

  private async judge(
    number: number,
    expected: string[],
    checks: Map<string, Check>,
    failed: Check[],
    gate: Gate | undefined,
  ): Promise<Verdict> {
    if (failed.length || gate?.status === "ERROR") {
      const reasons = failed.map((check) => `check ${check.name} failed`);
      if (gate?.status === "ERROR") reasons.push(`quality gate ERROR: ${gate.failing.join("; ")}`);
      const details = [...reasons];
      for (const check of failed) {
        details.push(`${check.name}: ${check.summary}`);
        if (check.runId !== undefined) details.push(...(await this.github.annotations(check.runId)));
      }
      if (gate) {
        for (const found of await this.sonar.pullRequestIssues(number)) {
          details.push(`new issue ${found.rule} ${found.component}:${found.line}: ${found.message}`);
        }
      }
      return { kind: "failed", reason: reasons.join("; "), blocking: true, feedback: redact(details.join("\n")) };
    }
    const unknown = expected.filter((name) => checks.get(name)?.state !== "success");
    if (unknown.length) return { kind: "pending", reason: `not verified: ${unknown.join(", ")} did not succeed` };
    if (gate?.status !== "OK") return { kind: "pending", reason: `not verified: quality gate ${gate?.status ?? "unknown"}` };
    const passed = [...checks.values()].filter((check) => check.state === "success").map((check) => check.name);
    return { kind: "passed", checks: [`checks succeeded: ${passed.join(", ")}`, "quality gate OK on the pull request"] };
  }

  /** Every condition is read again here, immediately before merging exactly this commit. */
  async merge(current: Current): Promise<void> {
    const sha = current.commit!;
    const hold = (why: string) => {
      current.held = why;
      decision("delivery", `not merging: ${why}`);
    };
    const authority = current.decision!.authority;
    if (!mayMerge(authority)) return hold(`authority is ${authority}: a human merges`);
    if (!this.repository.autoMerge) return hold("autoMerge is off");
    const pull = await this.github.pull(current.pr!.number);
    if (pull.merged && pull.headSha === sha) {
      current.merged = pull.mergeCommit ?? sha; // merged just before a restart
      return;
    }
    if (pull.state !== "open") return hold("the pull request was closed");
    if (pull.headSha !== sha) return hold("someone else changed the branch");
    const { required } = await this.github.protection(this.baseBranch);
    if (!required.length) return hold(`${this.baseBranch} is not protected with required status checks`);
    const checks = await this.github.checks(sha);
    const unmet = [...new Set([...required, ...this.repository.requiredChecks])].filter(
      (name) => checks.get(name)?.state !== "success",
    );
    if (unmet.length) return hold(`required checks have not succeeded: ${unmet.join(", ")}`);
    const gate = await this.sonar.pullRequestGate(pull.number, sha);
    if (gate?.status !== "OK") return hold(`quality gate ${gate?.status ?? "missing"}`);
    const result = await this.github.merge(pull.number, sha);
    if ("refused" in result) return hold(result.refused);
    current.merged = result.commit;
    decision("delivery", `merged ${pull.url} as ${result.commit.slice(0, 10)}`);
  }

  async accept(current: Current): Promise<Pick<Result, "outcome" | "commit" | "pr" | "reason">> {
    const note = current.pending ?? current.held;
    const verification = [...current.checks, ...(note ? [note] : []), ...(current.merged ? ["merged by Tamnivo"] : [])];
    await this.github.updatePull(current.pr!.number, { body: pullRequestBody(this.config, current, verification) });
    return current.merged
      ? { outcome: "merged", commit: current.merged, pr: current.pr!.url }
      : { outcome: "waiting", commit: current.commit!, pr: current.pr!.url, ...(note ? { reason: note } : {}) };
  }

  /** Close the pull request unmerged. The branch stays for whoever wants to look. */
  async reject(current: Current, reason: string): Promise<Pick<Result, "commit" | "pr" | "reason">> {
    this.clone.discardChanges();
    if (!current.pr) return { reason };
    await this.github.comment(current.pr.number, redact(`Tamnivo rejected this change: ${inert(reason)}`));
    await this.github.updatePull(current.pr.number, { state: "closed" });
    decision("delivery", `closed ${current.pr.url}`);
    return { reason, pr: current.pr.url, ...(current.tip ? { commit: current.tip } : {}) };
  }
}
