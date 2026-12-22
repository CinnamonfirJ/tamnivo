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

function gateText(gate: Gate | undefined): string {
  if (!gate) return "not read";
  return gate.failing.length ? `${gate.status} (${gate.failing.join("; ")})` : gate.status;
}

function section(title: string, lines: string[]): string[] {
  return ["", `## ${title} (${lines.length})`, "", ...(lines.length ? lines : ["None."])];
}

export function renderReport(state: RunState, cloneDir: string, now = new Date()): string {
  const end = state.endedAt ? new Date(state.endedAt) : now;
  const total = end.getTime() - new Date(state.startedAt).getTime();
  const share = total > 0 ? Math.min(100, Math.round((state.waitMs / total) * 100)) : 0;
  const by = (outcome: Result["outcome"]) => state.results.filter((result) => result.outcome === outcome);
  const done = new Set(state.results.map((result) => result.issue.key));
  const status =
    state.status === "paused" ? `Paused: ${state.note}. Run \`run\` again to continue.`
    : state.stopped ? `Stopped early: ${state.note}`
    : state.status === "finished" ? "Finished"
    : "In progress";

  const lines = [
    "# Tamnivo morning report",
    "",
    `Status: ${oneLine(status)}`,
    "",
    `- Started: ${state.startedAt}`,
    `- Ended: ${state.endedAt ?? "not yet"}`,
    `- Time working: ${duration(state.workMs)}`,
    `- Time waiting: ${duration(state.waitMs)} (${share}% of the run; cooldowns and unreachable-provider retries)`,
    `- Time not running (killed or paused): ${duration(total - state.workMs - state.waitMs)}`,
    `- Quality gate before the run: ${gateText(state.gateAtStart)}`,
    `- Quality gate latest: ${gateText(state.gate)}`,
    ...section(
      "Fixed",
      by("fixed").map((r) => `- ${where(r.issue)}: ${oneLine(r.issue.message)} (commit ${r.commit?.slice(0, 10)})`),
    ),
    ...section(
      "Failed",
      by("failed").map((r) => {
        const undone = r.revertedBy ? ` Commit ${r.commit?.slice(0, 10)} reverted by ${r.revertedBy.slice(0, 10)}.` : "";
        return `- ${where(r.issue)}: ${oneLine(r.reason ?? "unknown")}.${undone}`;
      }),
    ),
    ...section("Skipped", [
      ...by("skipped").map((r) => `- ${where(r.issue)}: ${oneLine(r.reason ?? "")}`),
      ...state.skipped.map((item) => `- ${where(item.issue)}: ${oneLine(item.reason)}`),
    ]),
    ...section("Not attempted", state.queue.filter((issue) => !done.has(issue.key)).map((issue) => `- ${where(issue)}`)),
    "",
    "## Left out by triage",
    "",
    ...(Object.keys(state.rejected).length
      ? Object.entries(state.rejected).sort().map(([reason, count]) => `- ${count} × ${reason}`)
      : ["Nothing."]),
    "",
    "Fixes are commits in Tamnivo's clone; nothing was pushed. Review them from your own checkout with:",
    "",
    "```",
    `git fetch "${cloneDir}" && git log -p HEAD..FETCH_HEAD`,
    "```",
    "",
  ];
  return redact(lines.join("\n"));
}

export function writeReport(config: Config, state: RunState): string {
  const report = renderReport(state, join(config.workDir, "clone"));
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
