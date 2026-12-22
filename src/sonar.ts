import { redact } from "./redact.ts";

export interface Issue {
  key: string;
  rule: string;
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
      types: "CODE_SMELL",
      severities: "MINOR,INFO",
      resolved: "false",
      ...extra,
    });
  }

  async openIssues(): Promise<Issue[]> {
    const issues: Issue[] = [];
    for (let page = 1; (page - 1) * PAGE_SIZE < MAX_RESULTS; page++) {
      const body = await this.get(this.issueQuery({ ps: String(PAGE_SIZE), p: String(page) }));
      if (!Array.isArray(body?.issues)) throw new SonarError("unexpected response from /api/issues/search");
      issues.push(...body.issues);
      const total: number = body.paging?.total ?? body.total ?? issues.length;
      if (body.issues.length === 0 || page * PAGE_SIZE >= total) break;
    }
    return issues;
  }

  /** The current state of one issue, or undefined when it is no longer open. */
  async openIssue(key: string): Promise<Issue | undefined> {
    const body = await this.get(this.issueQuery({ issues: key }));
    return (body?.issues as Issue[] | undefined)?.find((issue) => issue.key === key);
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
