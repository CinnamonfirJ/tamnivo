import type { Outcome } from "./memory.ts";
import type { Candidate } from "./triage.ts";

export interface Skipped {
  issue: Candidate;
  reason: string;
}

/** A rule with this many failed fixes and no success is left alone. */
export const RULE_GIVE_UP_AFTER = 3;

/**
 * INFO before MINOR, then file by file, and bottom-up inside a file so that a fix does not move
 * the lines of the issues still waiting.
 */
export function order(issues: Candidate[]): Candidate[] {
  const rank = (issue: Candidate) => (issue.severity === "INFO" ? 0 : 1);
  return [...issues].sort(
    (a, b) => rank(a) - rank(b) || a.file.localeCompare(b.file) || b.line - a.line || a.key.localeCompare(b.key),
  );
}

export function plan(
  eligible: Candidate[],
  history: Outcome[],
  options: { maxIssues: number; retryFailed: boolean; isInClone: (commit: string) => boolean },
): { queue: Candidate[]; skipped: Skipped[] } {
  const queue: Candidate[] = [];
  const skipped: Skipped[] = [];
  for (const issue of order(eligible)) {
    const own = history.filter((item) => item.issueKey === issue.key);
    const unmerged = own.find((item) => item.outcome === "fixed" && item.commit && options.isInClone(item.commit));
    const failed = own.find((item) => item.outcome === "failed" && item.blocking);
    const sameRule = history.filter((item) => item.rule === issue.rule);
    const ruleKeepsFailing =
      sameRule.filter((item) => item.outcome === "failed" && item.blocking).length >= RULE_GIVE_UP_AFTER &&
      !sameRule.some((item) => item.outcome === "fixed");

    let reason: string | undefined;
    if (unmerged) reason = `already fixed on a previous night (${unmerged.commit?.slice(0, 10)}), waiting to be merged`;
    else if (failed && !options.retryFailed) reason = `failed on a previous night: ${failed.reason}`;
    else if (ruleKeepsFailing && !options.retryFailed) reason = `rule ${issue.rule} has only ever failed`;
    else if (queue.length >= options.maxIssues) reason = `over tonight's limit of ${options.maxIssues}`;

    if (reason) skipped.push({ issue, reason });
    else queue.push(issue);
  }
  return { queue, skipped };
}
