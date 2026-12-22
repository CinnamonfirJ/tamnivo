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
 * `spread` keeps this order only inside one category and rule; the night asks SonarQube for each
 * issue's line again before working on it.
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

/** One from each group in turn, until all are used up. */
function takeTurns<T>(groups: T[][]): T[] {
  const result: T[] = [];
  for (let turn = 0; groups.some((group) => turn < group.length); turn++) {
    for (const group of groups) if (turn < group.length) result.push(group[turn]!);
  }
  return result;
}

/**
 * Round-robin over the categories, and inside a category over its rules, so that one kind of finding
 * cannot fill the night. Groups take turns in the order they first appear and keep their own order.
 */
export function spread(issues: Candidate[]): Candidate[] {
  const groups = (items: Candidate[], key: (issue: Candidate) => string) => [...Map.groupBy(items, key).values()];
  return takeTurns(groups(issues, categoryOf).map((category) => takeTurns(groups(category, (issue) => issue.rule))));
}

export function plan(
  eligible: Candidate[],
  history: Outcome[],
  options: {
    maxIssues: number;
    maxPerRule: number;
    retryFailed: boolean;
    policy?: Policy;
    isInClone: (commit: string) => boolean;
  },
): { queue: Candidate[]; skipped: Skipped[] } {
  const available: Candidate[] = [];
  const skipped: Skipped[] = [];
  // What earlier nights settled goes first, so that it takes nobody's turn.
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

    if (reason) skipped.push({ issue, reason });
    else available.push(issue);
  }

  const queue: Candidate[] = [];
  const perRule = new Map<string, number>();
  for (const issue of spread(available)) {
    const taken = perRule.get(issue.rule) ?? 0;
    if (queue.length >= options.maxIssues) {
      skipped.push({ issue, reason: `over tonight's limit of ${options.maxIssues}` });
    } else if (taken >= options.maxPerRule) {
      skipped.push({ issue, reason: `over tonight's limit of ${options.maxPerRule} for rule ${issue.rule}` });
    } else {
      queue.push(issue);
      perRule.set(issue.rule, taken + 1);
    }
  }
  return { queue, skipped };
}
