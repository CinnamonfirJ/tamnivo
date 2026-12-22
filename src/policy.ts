/**
 * How far the crew may go with an issue. Plain code decides; the model's investigation can only
 * lower the authority the table gives, never raise it.
 */

/** From most to least cautious. */
export const LEVELS = ["decline", "recommend", "approval", "verified", "auto"] as const;
export type Authority = (typeof LEVELS)[number];

export const DEFAULT_POLICY = {
  minorSmell: "auto",
  majorSmell: "verified",
  severeSmell: "approval",
  testCode: "verified",
  bug: "verified",
  severeBug: "approval",
  vulnerability: "approval",
  hotspot: "recommend",
} as const satisfies Record<string, Authority>;

export type Category = keyof typeof DEFAULT_POLICY;
export type Policy = Record<Category, Authority>;

export type IssueType = "CODE_SMELL" | "BUG" | "VULNERABILITY" | "SECURITY_HOTSPOT";

export interface Subject {
  type: IssueType;
  severity: string;
  /** Whether the issue is in test code. */
  test: boolean;
}

export interface Investigation {
  actionable: boolean;
  testable: boolean;
  /** 0 to 1. */
  confidence: number;
  risk: "low" | "medium" | "high";
  estimatedLines: number;
  plan: string;
  reason: string;
}

export interface Limits {
  policy: Policy;
  minConfidence: number;
  /** A larger change than this needs tests and verification, not just passing checks. */
  autoMaxLines: number;
  maxChangedLines: number;
}

export interface Decision {
  authority: Authority;
  /** A test that fails without the fix and passes with it must be part of the change. */
  testRequired: boolean;
  why: string[];
}

export const rank = (authority: Authority) => LEVELS.indexOf(authority);
export const lower = (a: Authority, b: Authority) => (rank(a) <= rank(b) ? a : b);
export const mayEdit = (authority: Authority) => rank(authority) >= rank("approval");
export const mayMerge = (authority: Authority) => rank(authority) >= rank("verified");

export function categoryOf({ type, severity, test }: Subject): Category {
  const severe = severity === "BLOCKER" || severity === "CRITICAL";
  if (type === "VULNERABILITY") return "vulnerability";
  if (type === "BUG") return severe ? "severeBug" : "bug";
  if (type !== "CODE_SMELL") return "hotspot"; // and anything unknown: never edited
  if (severe) return "severeSmell";
  if (test) return "testCode";
  return severity === "MINOR" || severity === "INFO" ? "minorSmell" : "majorSmell";
}

/**
 * The authority for one investigated issue. `changedLines` is the size of the change once it
 * exists; before that the investigation's estimate is used.
 */
export function decide(subject: Subject, found: Investigation, limits: Limits, changedLines?: number): Decision {
  const category = categoryOf(subject);
  const why = [`${category}: the policy allows ${limits.policy[category]}`];
  let authority: Authority = limits.policy[category];
  const bug = subject.type === "BUG";
  const testRequired = bug && found.testable && !subject.test;
  const limit = (to: Authority, reason: string) => {
    if (rank(to) >= rank(authority)) return;
    authority = to;
    why.push(`lowered to ${to}: ${reason}`);
  };

  // A hotspot is only ever reviewed, whatever the investigation thinks of it.
  if (authority === "recommend" || authority === "decline") return { authority, testRequired: false, why };

  if (!found.actionable) limit("decline", "false positive");
  if (found.confidence < limits.minConfidence) {
    limit("decline", `low confidence (${found.confidence} < ${limits.minConfidence})`);
  }
  if (found.risk === "high") limit("approval", "the investigation rates the risk high");
  if (found.risk === "medium") limit("verified", "the investigation rates the risk medium");
  if (bug && !found.testable) limit("approval", "the bug cannot be reproduced in a test");

  const lines = changedLines ?? found.estimatedLines;
  if (changedLines === undefined && lines > limits.maxChangedLines) {
    limit("recommend", `the change is estimated at ${lines} lines (limit ${limits.maxChangedLines})`);
  }
  if (lines > limits.autoMaxLines) limit("verified", `${lines} lines is more than an automatic fix may change`);

  return { authority, testRequired: testRequired && mayEdit(authority), why };
}
