import { redact } from "./redact.ts";

export interface Issue {
  key: string;
  rule: string;
  /** For a security hotspot, its probability (HIGH, MEDIUM or LOW). */
  severity: string;
  type: string;
  component: string;
  line?: number;
  message: string;
}

export interface Gate {
  status: string;
  /** Conditions that did not pass, e.g. "new_coverage 12.0 (threshold 80)". */
  failing: string[];
}

/** The service could not be reached. Nothing was decided; trying again later is safe. */
export class SonarUnreachableError extends Error {}
/** The service answered and said no. */
export class SonarError extends Error {}

const PAGE_SIZE = 500;
/** SonarQube refuses to page past this many results. */
const MAX_RESULTS = 10_000;

export class SonarClient {
  readonly host: string;
  private readonly organization: string;
  private readonly projectKey: string;
  private readonly token: string;
  private readonly retryDelaysMs: number[];

  constructor(options: {
    host: string;
    organization: string;
    projectKey: string;
    token: string;
    retryDelaysMs?: number[];
  }) {
    this.host = options.host;
    this.organization = options.organization;
    this.projectKey = options.projectKey;
    this.token = options.token;
    this.retryDelaysMs = options.retryDelaysMs ?? [1000, 5000, 15_000];
  }

  private async get(url: URL): Promise<any> {
    // The token is only ever sent to the configured server.
    if (url.origin !== new URL(this.host).origin) {
      throw new SonarError(`refusing to call ${url.origin}: it is not the configured SonarQube host`);
    }
    for (let attempt = 0; ; attempt++) {
      let failure: string;
      try {
        const response = await fetch(url, {
          headers: { Authorization: `Bearer ${this.token}`, Accept: "application/json" },
          redirect: "error",
          signal: AbortSignal.timeout(30_000),
        });
        if (response.ok) return await response.json();
        const body = redact((await response.text()).slice(0, 300));
        failure = `HTTP ${response.status} from ${url.pathname}: ${body}`;
        if (response.status !== 429 && response.status < 500) throw new SonarError(failure);
      } catch (error) {
        if (error instanceof SonarError) throw error;
        const cause = (error as { cause?: Error }).cause;
        failure = `${url.pathname}: ${(error as Error).message}${cause ? ` (${cause.message})` : ""}`;
      }
      const delay = this.retryDelaysMs[attempt];
      if (delay === undefined) throw new SonarUnreachableError(redact(`SonarQube unreachable: ${failure}`));
      await new Promise((done) => setTimeout(done, delay));
    }
  }

  private api(path: string, params: Record<string, string>): URL {
    const url = new URL(`${this.host}${path}`);
    for (const [name, value] of Object.entries(params)) url.searchParams.set(name, value);
    return url;
  }

  private issueQuery(extra: Record<string, string>): URL {
    return this.api("/api/issues/search", {
      organization: this.organization,
      componentKeys: this.projectKey,
      types: "CODE_SMELL,BUG,VULNERABILITY",
      resolved: "false",
      ...extra,
    });
  }

  private async pages(path: string, field: string, query: (page: Record<string, string>) => URL): Promise<any[]> {
    const items: any[] = [];
    for (let page = 1; (page - 1) * PAGE_SIZE < MAX_RESULTS; page++) {
      const body = await this.get(query({ ps: String(PAGE_SIZE), p: String(page) }));
      const found = body?.[field];
      if (!Array.isArray(found)) throw new SonarError(`unexpected response from ${path}`);
      items.push(...found);
      const total: number = body.paging?.total ?? body.total ?? items.length;
      if (found.length === 0 || page * PAGE_SIZE >= total) break;
    }
    return items;
  }

  /** Open code smells, bugs and vulnerabilities. */
  openIssues(): Promise<Issue[]> {
    return this.pages("/api/issues/search", "issues", (page) => this.issueQuery(page));
  }

  /** Security hotspots still waiting for review, in the shape of an issue. */
  async openHotspots(): Promise<Issue[]> {
    const found = await this.pages("/api/hotspots/search", "hotspots", (page) =>
      this.api("/api/hotspots/search", { projectKey: this.projectKey, status: "TO_REVIEW", ...page }),
    );
    return found.map((spot) => ({
      key: spot.key,
      rule: spot.ruleKey ?? spot.securityCategory ?? "security-hotspot",
      severity: spot.vulnerabilityProbability ?? "MEDIUM",
      type: "SECURITY_HOTSPOT",
      component: spot.component,
      line: spot.line,
      message: spot.message,
    }));
  }

  /** The current state of one issue or hotspot, or undefined when it is no longer open. */
  async openIssue(key: string, type?: string): Promise<Issue | undefined> {
    const found =
      type === "SECURITY_HOTSPOT"
        ? await this.openHotspots()
        : ((await this.get(this.issueQuery({ issues: key })))?.issues as Issue[] | undefined);
    return found?.find((issue) => issue.key === key);
  }

  /** The quality gate of a pull request, but only once the analysis of exactly `sha` is there. */
  async pullRequestGate(number: number, sha: string): Promise<Gate | undefined> {
    const body = await this.get(this.api("/api/project_pull_requests/list", { project: this.projectKey }));
    const analysed = (body?.pullRequests as any[] | undefined)?.find((pr) => pr.key === String(number));
    if (analysed?.commit?.sha !== sha) return undefined;
    return this.projectStatus({ projectKey: this.projectKey, pullRequest: String(number) });
  }

  /** What the analysis found new on a pull request. */
  async pullRequestIssues(number: number): Promise<Issue[]> {
    const body = await this.get(this.issueQuery({ pullRequest: String(number), ps: "20" }));
    return (body?.issues as Issue[] | undefined) ?? [];
  }

  /** Wait for the server to process an uploaded analysis and return its id. */
  async waitForAnalysis(ceTaskUrl: string, timeoutMs: number, pollMs = 5000): Promise<string> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const task = (await this.get(new URL(ceTaskUrl)))?.task;
      if (task?.status === "SUCCESS") return task.analysisId;
      if (task?.status === "FAILED" || task?.status === "CANCELED") {
        throw new SonarError(`analysis ${task.status.toLowerCase()}: ${task.errorMessage ?? "no message"}`);
      }
      if (Date.now() >= deadline) throw new SonarError("the server did not finish processing the analysis in time");
      await new Promise((done) => setTimeout(done, pollMs));
    }
  }

  private async projectStatus(params: Record<string, string>): Promise<Gate> {
    const body = await this.get(this.api("/api/qualitygates/project_status", params));
    const status = body?.projectStatus?.status;
    if (typeof status !== "string") throw new SonarError("unexpected response from the quality gate API");
    const failing = (body.projectStatus.conditions ?? [])
      .filter((condition: any) => condition.status !== "OK")
      .map((c: any) => `${c.metricKey} ${c.actualValue ?? "?"} (threshold ${c.errorThreshold ?? "?"})`);
    return { status, failing };
  }

  gateForAnalysis(analysisId: string): Promise<Gate> {
    return this.projectStatus({ analysisId });
  }

  currentGate(): Promise<Gate> {
    return this.projectStatus({ projectKey: this.projectKey });
  }
}
