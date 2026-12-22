/**
 * A small stand-in for GitHub: the REST calls Tamnivo makes, and git over HTTP for a bare
 * repository through `git http-backend`. Fetching is anonymous; pushing needs the token.
 *
 * "CI" is a single check named sonar-gate, computed from the files of the commit: it fails when a
 * source file contains FAIL_CI or BREAK_GATE.
 */
import { spawn, spawnSync } from "node:child_process";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { join } from "node:path";
import { programPath } from "../../src/exec.ts";
import { git } from "../helpers.ts";

export const GITHUB_TOKEN = "ghp_fakeGitHubToken1234567890";

export interface FakePull {
  number: number;
  head: string;
  base: string;
  title: string;
  body: string;
  state: "open" | "closed";
  merged: boolean;
  mergeCommit?: string;
  comments: string[];
}

export interface FakeGitHubOptions {
  /** Checks required by branch protection; null when the branch is not protected. */
  required?: string[] | null;
  /**
   * Branches for which CI misbehaves: no check at all, a check that never finishes, one that ends
   * "neutral", or a passing check without any analysis.
   */
  ci?: Record<string, "missing" | "pending" | "neutral" | "no-analysis">;
  /** What the API says the repository is called. */
  fullName?: string;
}

export async function fakeGitHub(dir: string, source: string, options: FakeGitHubOptions = {}) {
  const settings = { required: ["sonar-gate"] as string[] | null, ci: {}, fullName: "me/lib", ...options };
  git(dir, "clone", "--quiet", "--bare", source, "remote.git");
  const remote = join(dir, "remote.git");
  git(remote, "config", "http.receivepack", "true");

  const pulls: FakePull[] = [];
  const pushes: string[] = [];
  const requests: string[] = [];
  /** While set, the matching request takes effect and is never answered. */
  const hang: { on?: string; reached: boolean } = { reached: false };
  let onMerge = (_files: Record<string, string>) => {};

  const sha = (ref: string): string | undefined => {
    const found = spawnSync(programPath("git"), ["rev-parse", "--verify", "--quiet", ref], { cwd: remote, encoding: "utf8" });
    return found.status === 0 ? found.stdout.trim() : undefined;
  };
  const filesAt = (commit: string): Record<string, string> =>
    Object.fromEntries(
      git(remote, "ls-tree", "-r", "--name-only", commit, "src")
        .split("\n")
        .filter(Boolean)
        .map((file) => [file, `${git(remote, "show", `${commit}:${file}`)}\n`]),
    );
  const failing = (commit: string) => Object.values(filesAt(commit)).some((text) => /FAIL_CI|BREAK_GATE/.test(text));

  const behaviour = (commit: string) =>
    settings.ci?.[pulls.find((pull) => sha(`refs/heads/${pull.head}`) === commit)?.head ?? ""];

  const checkRuns = (commit: string) => {
    const ci = behaviour(commit);
    if (ci === "missing") return [];
    const done = ci !== "pending";
    return [{
      id: 1,
      name: "sonar-gate",
      status: done ? "completed" : "in_progress",
      conclusion: !done ? null : ci === "neutral" ? "neutral" : failing(commit) ? "failure" : "success",
      output: { title: "build", summary: failing(commit) ? "CI-SUMMARY: the build failed" : "ok" },
    }];
  };

  const view = (pull: FakePull) => ({
    number: pull.number,
    html_url: `https://github.example/${settings.fullName}/pull/${pull.number}`,
    state: pull.state,
    merged: pull.merged,
    merge_commit_sha: pull.mergeCommit ?? null,
    head: { sha: sha(`refs/heads/${pull.head}`), ref: pull.head, repo: { full_name: settings.fullName } },
    base: { ref: pull.base, repo: { full_name: settings.fullName } },
  });

  /** git's smart HTTP protocol, served by git itself. */
  function gitHttp(request: IncomingMessage, response: ServerResponse, url: URL, path: string): void {
    const pushing = path === "/git-receive-pack" || url.searchParams.get("service") === "git-receive-pack";
    const expected = `Basic ${Buffer.from(`x-access-token:${GITHUB_TOKEN}`).toString("base64")}`;
    if (pushing && request.headers.authorization !== expected) {
      response.writeHead(401, { "WWW-Authenticate": "Basic" }).end();
      return;
    }
    if (!pushing && request.headers.authorization) requests.push("token sent with a fetch");
    if (path === "/git-receive-pack") pushes.push("push");
    const backend = spawn(programPath("git"), ["http-backend"], {
      env: {
        ...process.env,
        GIT_PROJECT_ROOT: dir,
        GIT_HTTP_EXPORT_ALL: "1",
        PATH_INFO: `/remote.git${path}`,
        QUERY_STRING: url.search.slice(1),
        REQUEST_METHOD: request.method!,
        CONTENT_TYPE: request.headers["content-type"] ?? "",
        HTTP_CONTENT_ENCODING: request.headers["content-encoding"] ?? "",
        GIT_PROTOCOL: String(request.headers["git-protocol"] ?? ""),
        REMOTE_USER: pushing ? "tamnivo" : "",
      },
    });
    request.pipe(backend.stdin);
    const chunks: Buffer[] = [];
    backend.stdout.on("data", (chunk) => chunks.push(chunk));
    backend.on("close", () => {
      const output = Buffer.concat(chunks);
      const split = output.indexOf("\r\n\r\n");
      let status = 200;
      for (const line of output.subarray(0, split).toString().split("\r\n")) {
        const [name = "", value = ""] = line.split(/:\s*(.*)/);
        if (name.toLowerCase() === "status") status = Number.parseInt(value, 10);
        else response.setHeader(name, value);
      }
      response.writeHead(status, { Connection: "close" }).end(output.subarray(split + 4));
    });
  }

  function api(method: string, path: string, query: URLSearchParams, body: any): [number, unknown] {
    let match: RegExpExecArray | null;
    if (path === "") return [200, { full_name: settings.fullName, default_branch: "main" }];
    if ((match = /^\/git\/ref\/heads\/(.+)$/.exec(path))) {
      return sha(`refs/heads/${match[1]}`) ? [200, { ref: `refs/heads/${match[1]}` }] : [404, {}];
    }
    if (path === "/pulls" && method === "GET") {
      const head = query.get("head")?.split(":")[1];
      return [200, pulls.filter((pull) => pull.head === head && pull.base === query.get("base")).map(view)];
    }
    if (path === "/pulls" && method === "POST") {
      if (pulls.some((pull) => pull.head === body.head && pull.state === "open")) return [422, { message: "exists" }];
      const pull: FakePull = { ...body, number: pulls.length + 1, state: "open", merged: false, comments: [] };
      pulls.push(pull);
      return [201, view(pull)];
    }
    if ((match = /^\/pulls\/(\d+)$/.exec(path))) {
      const pull = pulls[Number(match[1]) - 1]!;
      if (method === "PATCH") Object.assign(pull, body);
      return [200, view(pull)];
    }
    if ((match = /^\/pulls\/(\d+)\/merge$/.exec(path))) {
      const pull = pulls[Number(match[1]) - 1]!;
      const head = sha(`refs/heads/${pull.head}`)!;
      if (pull.merged || body.sha !== head) return [409, { message: "Head branch was modified" }];
      const base = sha(`refs/heads/${pull.base}`)!;
      const commit = git(remote, "commit-tree", `${head}^{tree}`, "-p", base, "-m", `Merge #${pull.number}`);
      git(remote, "update-ref", `refs/heads/${pull.base}`, commit);
      Object.assign(pull, { merged: true, state: "closed", mergeCommit: commit });
      onMerge(filesAt(commit));
      return [200, { sha: commit, merged: true }];
    }
    if ((match = /^\/issues\/(\d+)\/comments$/.exec(path))) {
      pulls[Number(match[1]) - 1]!.comments.push(body.body);
      return [201, {}];
    }
    if ((match = /^\/commits\/(\w+)\/check-runs$/.exec(path))) return [200, { check_runs: checkRuns(match[1]!) }];
    if (/^\/commits\/\w+\/status$/.test(path)) return [200, { statuses: [] }];
    if (/^\/check-runs\/\d+\/annotations$/.test(path)) {
      return [200, [{ path: "src/x", start_line: 1, message: "ANNOTATION from CI" }]];
    }
    if (path.endsWith("/protection/required_status_checks")) {
      return settings.required ? [200, { contexts: settings.required }] : [404, { message: "Branch not protected" }];
    }
    if (path.endsWith("/protection/enforce_admins")) return [200, { enabled: true }];
    if (path.startsWith("/rules/branches/")) return [200, []];
    if (path === "/contents/.github/workflows") return [200, [{ name: "sonar-pr.yml" }]];
    return [404, { message: "not found" }];
  }

  const server = createServer((request, response) => {
    const url = new URL(request.url!, "http://localhost");
    const transport = /^\/me\/lib(?:\.git)?(\/.*)$/.exec(url.pathname);
    if (transport) return gitHttp(request, response, url, transport[1]!);
    let text = "";
    request.on("data", (chunk) => (text += chunk));
    request.on("end", () => {
      requests.push(`${request.method} ${url.pathname}`);
      const repository = "/api/repos/me/lib";
      const [status, value] =
        request.headers.authorization !== `Bearer ${GITHUB_TOKEN}` ? [401, { message: "Bad credentials" }]
        : url.pathname !== repository && !url.pathname.startsWith(`${repository}/`) ? [404, { message: "not found" }]
        : api(request.method!, url.pathname.slice(repository.length), url.searchParams, text ? JSON.parse(text) : undefined);
      if (hang.on === `${request.method} ${url.pathname.slice(repository.length)}`) {
        hang.reached = true;
        return;
      }
      response.writeHead(status, { "Content-Type": "application/json", Connection: "close" });
      response.end(JSON.stringify(value));
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const { port } = server.address() as { port: number };

  return {
    repository: `http://127.0.0.1:${port}/me/lib.git`,
    settings,
    pulls,
    pushes,
    requests,
    hang,
    remote,
    /** Branches in the repository. */
    branches: () => git(remote, "for-each-ref", "--format=%(refname:short)", "refs/heads").split("\n").sort((a, b) => a.localeCompare(b)),
    read: (branch: string, file: string) => git(remote, "show", `${branch}:${file}`),
    /** The pull request analyses SonarQube would hold. */
    analyses: () =>
      pulls
        .filter((pull) => settings.ci?.[pull.head] !== "no-analysis")
        .map((pull) => {
          const commit = sha(`refs/heads/${pull.head}`)!;
          return { number: pull.number, sha: commit, files: filesAt(commit) };
        }),
    onMerge: (listener: (files: Record<string, string>) => void) => (onMerge = listener),
    close: () => {
      server.closeAllConnections();
      server.close();
    },
  };
}
