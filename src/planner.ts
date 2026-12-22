import type { Outcome } from "./memory.ts";
import { categoryOf, DEFAULT_POLICY, rank, type Policy } from "./policy.ts";
import type { Candidate } from "./triage.ts";

export interface Skipped {
  issue: Candidate;
  reason: string;
}

/** A rule with this many failed fixes and no success is left alone. */
export const RULE_GIVE_UP_AFTER = 3;

/**
 * What the crew may do most with comes first, INFO before the rest, then file by file and
 * bottom-up inside a file so that a fix does not move the lines of the issues still waiting.
 */
export function order(issues: Candidate[], policy: Policy = DEFAULT_POLICY): Candidate[] {
  const allowed = (issue: Candidate) => rank(policy[categoryOf(issue)]);
  const info = (issue: Candidate) => (issue.severity === "INFO" ? 0 : 1);
  return [...issues].sort(
    (a, b) =>
      allowed(b) - allowed(a) || info(a) - info(b) || a.file.localeCompare(b.file) || b.line - a.line ||
      a.key.localeCompare(b.key),
  );
}

export function plan(
  eligible: Candidate[],
  history: Outcome[],
  options: { maxIssues: number; retryFailed: boolean; policy?: Policy; isInClone: (commit: string) => boolean },
): { queue: Candidate[]; skipped: Skipped[] } {
  const queue: Candidate[] = [];
  const skipped: Skipped[] = [];
  for (const issue of order(eligible, options.policy)) {
    const own = history.filter((item) => item.issueKey === issue.key);
    const open = own.find((item) => item.outcome === "waiting" && item.pr);
    const unmerged = own.find((item) => item.outcome === "waiting" && item.commit && options.isInClone(item.commit));
    const merged = own.find((item) => item.outcome === "merged");
    const final = own.find((item) => item.outcome !== "waiting" && item.outcome !== "merged" && item.blocking);
    const sameRule = history.filter((item) => item.rule === issue.rule);
    const ruleKeepsFailing =
      sameRule.filter((item) => item.outcome === "rejected" && item.blocking).length >= RULE_GIVE_UP_AFTER &&
      !sameRule.some((item) => item.outcome === "waiting" || item.outcome === "merged");

    let reason: string | undefined;
    if (open) reason = `already has a pull request waiting: ${open.pr}`;
    else if (unmerged) reason = `already fixed on a previous night (${unmerged.commit?.slice(0, 10)}), waiting to be merged`;
    else if (merged) reason = "merged on a previous night, waiting for SonarQube to see it";
    else if (final && !options.retryFailed) reason = `${final.outcome} on a previous night: ${final.reason}`;
    else if (ruleKeepsFailing && !options.retryFailed) reason = `rule ${issue.rule} has only ever failed`;
    else if (queue.length >= options.maxIssues) reason = `over tonight's limit of ${options.maxIssues}`;

    if (reason) skipped.push({ issue, reason });
    else queue.push(issue);
  }
  return { queue, skipped };
}
