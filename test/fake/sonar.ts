/**
 * A small stand-in for SonarQube Cloud. An issue is defined by the text of its line: it stays
 * open while the latest analysis still contains that line, and moves when the line moves.
 */
import { createServer } from "node:http";

export interface FakeIssue {
  key: string;
  file: string;
  text: string;
  message?: string;
  rule?: string;
  severity?: string;
  /** CODE_SMELL (default), BUG, VULNERABILITY or SECURITY_HOTSPOT. */
  type?: string;
}

export const TOKEN = "fake-sonar-token-4f1c";

export interface PullRequestAnalysis {
  number: number;
  sha: string;
  files: Record<string, string>;
}

export async function fakeSonar(
  projectKey: string,
  issues: FakeIssue[],
  sources: Record<string, string>,
  pullRequests: () => PullRequestAnalysis[] = () => [],
) {
  const analyses: Record<string, string>[] = [{ ...sources }];
  const hooks: string[] = [];
  /** While true, the webhook receives the report but never answers. */
  const webhook = { hang: false };
  const latest = () => analyses.at(-1)!;
  const gate = (files: Record<string, string>) =>
    Object.values(files).some((content) => content.includes("BREAK_GATE"))
      ? { status: "ERROR", conditions: [{ status: "ERROR", metricKey: "new_violations", actualValue: "1", errorThreshold: "0" }] }
      : { status: "OK", conditions: [] };

  const found = () =>
    issues.flatMap((issue) => {
      const line = (latest()[issue.file] ?? "").split("\n").indexOf(issue.text) + 1;
      return line === 0
        ? []
        : [{
            key: issue.key,
            rule: issue.rule ?? "python:S1128",
            severity: issue.severity ?? "MINOR",
            type: issue.type ?? "CODE_SMELL",
            component: `${projectKey}:${issue.file}`,
            line,
            message: issue.message ?? "Remove this unused import.",
          }];
    });
  const openIssues = () => found().filter((issue) => issue.type !== "SECURITY_HOTSPOT");
  const openHotspots = () =>
    found()
      .filter((issue) => issue.type === "SECURITY_HOTSPOT")
      .map(({ rule, severity, type: _type, ...spot }) => ({ ...spot, ruleKey: rule, vulnerabilityProbability: severity }));

  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () => {
      const url = new URL(request.url!, "http://localhost");
      const send = (value: unknown, status = 200) => {
        response.writeHead(status, { "Content-Type": "application/json", Connection: "close" });
        response.end(JSON.stringify(value));
      };
      if (url.pathname.startsWith("/hook/")) {
        hooks.push(JSON.parse(body).text);
        return webhook.hang ? undefined : send({});
      }
      if (request.headers.authorization !== `Bearer ${TOKEN}`) return send({ errors: ["unauthorized"] }, 401);
      if (url.pathname === "/fake/analyze") {
        analyses.push(JSON.parse(body));
        return send({ task: analyses.length - 1 });
      }
      if (url.pathname === "/api/issues/search") {
        const wanted = url.searchParams.get("issues");
        const open = url.searchParams.has("pullRequest") ? [] : openIssues().filter((issue) => !wanted || issue.key === wanted);
        return send({ paging: { pageIndex: 1, pageSize: 500, total: open.length }, issues: open });
      }
      if (url.pathname === "/api/hotspots/search") {
        const open = openHotspots();
        return send({ paging: { pageIndex: 1, pageSize: 500, total: open.length }, hotspots: open });
      }
      if (url.pathname === "/api/project_pull_requests/list") {
        return send({ pullRequests: pullRequests().map((pr) => ({ key: String(pr.number), commit: { sha: pr.sha } })) });
      }
      if (url.pathname === "/api/ce/task") {
        return send({ task: { status: "SUCCESS", analysisId: url.searchParams.get("id") } });
      }
      if (url.pathname === "/api/qualitygates/project_status") {
        const id = url.searchParams.get("analysisId");
        const number = url.searchParams.get("pullRequest");
        const files =
          number !== null ? pullRequests().find((pr) => pr.number === Number(number))!.files
          : id !== null ? analyses[Number(id)]!
          : latest();
        return send({ projectStatus: gate(files) });
      }
      send({ errors: ["not found"] }, 404);
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const { port } = server.address() as { port: number };
  return {
    url: `http://127.0.0.1:${port}`,
    hooks,
    webhook,
    analyses,
    openIssues,
    close: () => {
      server.closeAllConnections();
      server.close();
    },
  };
}
