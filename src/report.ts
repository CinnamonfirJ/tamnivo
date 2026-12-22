import { join } from "node:path";
import type { Config } from "./config.ts";
import { writeFileAtomic } from "./fsx.ts";
import { log, redact } from "./redact.ts";
import type { Gate } from "./sonar.ts";
import type { Result, RunState } from "./state.ts";
import type { Candidate } from "./triage.ts";

export function duration(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  const [h, m, s] = [Math.floor(seconds / 3600), Math.floor((seconds % 3600) / 60), seconds % 60];
  return h ? `${h}h ${m}m ${s}s` : m ? `${m}m ${s}s` : `${s}s`;
}

const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();
const where = (issue: Candidate) => `\`${issue.file}:${issue.line}\` ${issue.rule}`;
const short = (commit: string) => commit.slice(0, 10);

function gateText(gate: Gate | undefined): string {
  if (!gate) return "not read";
  return gate.failing.length ? `${gate.status} (${gate.failing.join("; ")})` : gate.status;
}

function section(title: string, lines: string[]): string[] {
  const count = lines.filter((line) => line.startsWith("- ")).length;
  return ["", `## ${title} (${count})`, "", ...(lines.length ? lines : ["None."])];
}

function entry(result: Result): string[] {
  const { issue, investigation: found } = result;
  const reference = [
    result.pr,
    result.commit && `commit ${short(result.commit)}`,
    result.revertedBy && `reverted by ${short(result.revertedBy)}`,
  ].filter(Boolean);
  const lines = [
    `- ${where(issue)} (${issue.severity} ${issue.type}${result.authority ? `, ${result.authority}` : ""}): ` +
      `${oneLine(issue.message)}${reference.length ? ` (${reference.join(", ")})` : ""}`,
  ];
  if (result.reason) lines.push(`  - ${oneLine(result.reason)}`);
  if (found && (result.outcome === "recommended" || result.outcome === "declined")) {
    lines.push(`  - Investigation (confidence ${found.confidence}, risk ${found.risk}): ${oneLine(found.reason)}`);
  }
  if (found && result.outcome === "recommended") lines.push(`  - Suggested: ${oneLine(found.plan)}`);
  for (const line of result.verification ?? []) lines.push(`  - ${oneLine(line)}`);
  return lines;
}

export function renderReport(state: RunState, config: Config, now = new Date()): string {
  const end = state.endedAt ? new Date(state.endedAt) : now;
  const total = end.getTime() - new Date(state.startedAt).getTime();
  const share = total > 0 ? Math.min(100, Math.round((state.waitMs / total) * 100)) : 0;
  const by = (outcome: Result["outcome"]) => state.results.filter((result) => result.outcome === outcome).flatMap(entry);
  const done = new Set(state.results.map((result) => result.issue.key));
  const status =
    state.status === "paused" ? `Paused: ${state.note}. Run \`run\` again to continue.`
    : state.stopped ? `Stopped early: ${state.note}`
    : state.status === "finished" ? "Finished"
    : "In progress";

  const review =
    config.delivery === "pr"
      ? [`Fixes are pull requests in ${config.github!.owner}/${config.github!.repo}.`]
      : [
          "Fixes are commits in Tamnivo's clone; nothing was pushed. Review them from your own checkout with:",
          "",
          "```",
          `git fetch "${join(config.workDir, "clone")}" && git log -p HEAD..FETCH_HEAD`,
          "```",
        ];

  const lines = [
    "# Tamnivo morning report",
    "",
    `Status: ${oneLine(status)}`,
    "",
    `- Started: ${state.startedAt}`,
    `- Ended: ${state.endedAt ?? "not yet"}`,
    `- Time working: ${duration(state.workMs)}`,
    `- Time waiting: ${duration(state.waitMs)} (${share}% of the run; cooldowns, CI and unreachable-provider retries)`,
    `- Time not running (killed or paused): ${duration(total - state.workMs - state.waitMs)}`,
    `- Quality gate before the run: ${gateText(state.gateAtStart)}`,
    `- Quality gate latest: ${gateText(state.gate)}`,
    ...section("Merged", by("merged")),
    ...section("Waiting for approval", by("waiting")),
    ...section("Rejected by verification", by("rejected")),
    ...section("Declined", by("declined")),
    ...section("Recommendations", by("recommended")),
    ...section("Skipped", [
      ...by("skipped"),
      ...state.skipped.map((item) => `- ${where(item.issue)}: ${oneLine(item.reason)}`),
    ]),
    ...section("Not attempted", state.queue.filter((issue) => !done.has(issue.key)).map((issue) => `- ${where(issue)}`)),
    "",
    "## Left out by triage",
    "",
    ...(Object.keys(state.rejected).length
      ? Object.entries(state.rejected).sort(([a], [b]) => a.localeCompare(b)).map(([reason, count]) => `- ${count} × ${reason}`)
      : ["Nothing."]),
    "",
    ...review,
    "",
  ];
  return redact(lines.join("\n"));
}

export function writeReport(config: Config, state: RunState): string {
  const report = renderReport(state, config);
  writeFileAtomic(config.reportPath, report);
  return report;
}

/** Post the report to the webhook, if one is set. A failure is logged and never fails the run. */
export async function postWebhook(report: string, url = process.env.TAMNIVO_WEBHOOK_URL): Promise<boolean> {
  if (!url) return false;
  try {
    const target = new URL(url);
    const local = ["localhost", "127.0.0.1"].includes(target.hostname);
    if (target.protocol !== "https:" && !local) throw new Error("the webhook URL must use https");
    const response = await fetch(target, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: report }),
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return true;
  } catch (error) {
    // The URL is itself a secret and error messages may carry it.
    log(`webhook not delivered: ${(error as Error).message.split(url).join("[TAMNIVO_WEBHOOK_URL]")}`);
    return false;
  }
}
