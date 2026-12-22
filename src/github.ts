/**
 * The few GitHub calls Tamnivo needs, all inside the one configured repository. Every path starts
 * with that repository, redirects are refused, and answers about another repository are rejected.
 */
import type { GitHubConfig } from "./config.ts";
import { redact } from "./redact.ts";

/** GitHub could not be reached. Nothing was decided; trying again later is safe. */
export class GitHubUnreachableError extends Error {}
/** GitHub answered and said no, or answered about something else than what was asked. */
export class GitHubError extends Error {
  readonly status: number;

  constructor(message: string, status = 0) {
    super(message);
    this.status = status;
  }
}

export type CheckState = "success" | "failure" | "pending" | "unknown";

export interface Check {
  name: string;
  state: CheckState;
  summary: string;
  /** Set for check runs, which can carry annotations. */
  runId?: number;
}

export interface PullRequest {
  number: number;
  url: string;
  state: string;
  merged: boolean;
  headSha: string;
  mergeCommit?: string;
}

export interface Protection {
  /** Status checks the base branch requires. Empty: nothing enforces the gate. */
  required: string[];
  /** Whether classic protection also binds administrators. Undefined when it cannot be told. */
  enforceAdmins?: boolean;
}

const WORST: CheckState[] = ["success", "unknown", "pending", "failure"];
/** Hosts of the stand-in used in tests, the only ones reached over plain http. */
const LOCAL_HOSTS = ["localhost", "127.0.0.1"];

export class GitHub {
  private readonly config: GitHubConfig;
  private readonly token: string;
  private readonly retryDelaysMs: number[];
  private readonly base: string;

  constructor(config: GitHubConfig, token: string, retryDelaysMs = [1000, 5000, 15_000]) {
    this.config = config;
    this.token = token;
    this.retryDelaysMs = retryDelaysMs;
    this.base = `${config.apiUrl}/repos/${config.owner}/${config.repo}`;
  }

  get name(): string {
    return `${this.config.owner}/${this.config.repo}`;
  }

  /** The address of one call: only GitHub's API (or the local stand-in), only this repository. */
  private endpoint(path: string): URL {
    const url = new URL(`${this.base}${path}`);
    const root = new URL(this.base).pathname;
    const github = url.protocol === "https:" && url.hostname === "api.github.com";
    const local = url.protocol === "http:" && LOCAL_HOSTS.includes(url.hostname);
    if (!(github || local) || (url.pathname !== root && !url.pathname.startsWith(`${root}/`))) {
      throw new GitHubError(`refusing to send a request outside ${this.name}: ${url.origin}${url.pathname}`);
    }
    return url;
  }

  /** `absent` lists statuses that mean "there is none", answered with undefined. */
  private async call(method: string, path: string, body?: unknown, absent: number[] = []): Promise<any> {
    const url = this.endpoint(path);
    for (let attempt = 0; ; attempt++) {
      let failure: string;
      try {
        const response = await fetch(url, {
          method,
          headers: {
            Authorization: `Bearer ${this.token}`,
            Accept: "application/vnd.github+json",
            "X-GitHub-Api-Version": "2022-11-28",
            "User-Agent": "tamnivo",
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          redirect: "error",
          signal: AbortSignal.timeout(30_000),
        });
        if (response.ok) return await response.json();
        if (absent.includes(response.status)) return undefined;
        const text = redact((await response.text()).slice(0, 300));
        failure = `HTTP ${response.status} from ${method} ${path || "/"}: ${text}`;
        const limited = response.status === 429 || response.headers.get("x-ratelimit-remaining") === "0";
        if (!limited && response.status < 500) throw new GitHubError(`GitHub: ${failure}`, response.status);
      } catch (error) {
        if (error instanceof GitHubError) throw error;
        failure = `${method} ${path || "/"}: ${(error as Error).message}`;
      }
      const delay = this.retryDelaysMs[attempt];
      if (delay === undefined) throw new GitHubUnreachableError(redact(`GitHub unreachable: ${failure}`));
      await new Promise((done) => setTimeout(done, delay));
    }
  }

  private own(fullName: unknown): void {
    if (typeof fullName !== "string" || fullName.toLowerCase() !== this.name.toLowerCase()) {
      throw new GitHubError(`refusing to act on ${fullName ?? "an unknown repository"}: the configured one is ${this.name}`);
    }
  }

  private pullFrom(data: any): PullRequest {
    this.own(data?.base?.repo?.full_name);
    this.own(data?.head?.repo?.full_name);
    return {
      number: data.number,
      url: data.html_url,
      state: data.state,
      merged: Boolean(data.merged ?? data.merged_at),
      headSha: data.head.sha,
      ...(data.merge_commit_sha ? { mergeCommit: data.merge_commit_sha } : {}),
    };
  }

  async defaultBranch(): Promise<string> {
    const repository = await this.call("GET", "");
    this.own(repository?.full_name);
    return repository.default_branch;
  }

  async protection(branch: string): Promise<Protection> {
    const name = encodeURIComponent(branch);
    const required = new Set<string>();
    const classic = await this.call("GET", `/branches/${name}/protection/required_status_checks`, undefined, [403, 404]);
    for (const context of classic?.contexts ?? []) required.add(context);
    for (const check of classic?.checks ?? []) required.add(check.context);
    const rules = await this.call("GET", `/rules/branches/${name}`, undefined, [403, 404]);
    for (const rule of rules ?? []) {
      if (rule.type !== "required_status_checks") continue;
      for (const check of rule.parameters?.required_status_checks ?? []) required.add(check.context);
    }
    const admins = classic && (await this.call("GET", `/branches/${name}/protection/enforce_admins`, undefined, [403, 404]));
    return { required: [...required], ...(admins ? { enforceAdmins: Boolean(admins.enabled) } : {}) };
  }

  async branchExists(branch: string): Promise<boolean> {
    return (await this.call("GET", `/git/ref/heads/${branch.split("/").map(encodeURIComponent).join("/")}`, undefined, [404])) !== undefined;
  }

  async findPull(branch: string, base: string): Promise<PullRequest | undefined> {
    const query = new URLSearchParams({ head: `${this.config.owner}:${branch}`, base, state: "all" });
    const found = await this.call("GET", `/pulls?${query}`);
    return found?.length ? this.pullFrom(found[0]) : undefined;
  }

  /** Create the pull request, or return the one that is already there. */
  async openPull(branch: string, base: string, title: string, body: string): Promise<PullRequest> {
    const existing = await this.findPull(branch, base);
    if (existing) return existing;
    try {
      return this.pullFrom(await this.call("POST", "/pulls", { head: branch, base, title, body }));
    } catch (error) {
      // A retried request may have created it the first time.
      const created = (error as GitHubError).status === 422 ? await this.findPull(branch, base) : undefined;
      if (created) return created;
      throw error;
    }
  }

  async pull(number: number): Promise<PullRequest> {
    return this.pullFrom(await this.call("GET", `/pulls/${encodeURIComponent(number)}`));
  }

  async updatePull(number: number, changes: { body?: string; state?: "closed" }): Promise<void> {
    await this.call("PATCH", `/pulls/${encodeURIComponent(number)}`, changes);
  }

  async comment(number: number, body: string): Promise<void> {
    await this.call("POST", `/issues/${encodeURIComponent(number)}/comments`, { body });
  }

  /** Check runs and commit statuses of one commit, one entry per name, the worst state winning. */
  async checks(sha: string): Promise<Map<string, Check>> {
    const found = new Map<string, Check>();
    const add = (check: Check) => {
      const other = found.get(check.name);
      if (!other || WORST.indexOf(check.state) > WORST.indexOf(other.state)) found.set(check.name, check);
    };
    const runs = await this.call("GET", `/commits/${encodeURIComponent(sha)}/check-runs?per_page=100`);
    for (const run of runs?.check_runs ?? []) {
      const state: CheckState =
        run.status !== "completed" ? "pending"
        : run.conclusion === "success" ? "success"
        : run.conclusion === "failure" || run.conclusion === "timed_out" ? "failure"
        : "unknown";
      const summary = [run.conclusion, run.output?.title, run.output?.summary].filter(Boolean).join(": ");
      add({ name: run.name, state, summary, runId: run.id });
    }
    const status = await this.call("GET", `/commits/${encodeURIComponent(sha)}/status?per_page=100`);
    for (const item of status?.statuses ?? []) {
      const state: CheckState =
        item.state === "success" ? "success"
        : item.state === "pending" ? "pending"
        : item.state === "failure" || item.state === "error" ? "failure"
        : "unknown";
      add({ name: item.context, state, summary: item.description ?? "" });
    }
    return found;
  }

  async annotations(runId: number): Promise<string[]> {
    const found = await this.call("GET", `/check-runs/${encodeURIComponent(runId)}/annotations?per_page=20`, undefined, [403, 404]);
    return (found ?? []).map((item: any) => `${item.path}:${item.start_line} ${item.message}`);
  }

  /** Squash-merge exactly `sha`. Returns the merge commit, or why GitHub would not. */
  async merge(number: number, sha: string): Promise<{ commit: string } | { refused: string }> {
    try {
      const result = await this.call("PUT", `/pulls/${encodeURIComponent(number)}/merge`, { sha, merge_method: "squash" });
      return { commit: result.sha };
    } catch (error) {
      if (error instanceof GitHubError && [403, 405, 409, 422].includes(error.status)) return { refused: error.message };
      throw error;
    }
  }

  async hasWorkflows(): Promise<boolean> {
    return (await this.call("GET", "/contents/.github/workflows", undefined, [404])) !== undefined;
  }
}
