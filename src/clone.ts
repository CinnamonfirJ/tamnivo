/**
 * The only checkout Tamnivo ever edits: a clone it made itself, marked as its own.
 * The clone's push URL is unusable on purpose. The one push there is, `pushBranch`, names the
 * configured repository explicitly and can only write a `tamnivo/` branch without force.
 */
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { programPath } from "./exec.ts";
import { readJson, writeFileAtomic } from "./fsx.ts";
import { basicAuth, envWithoutSecrets, redact } from "./redact.ts";

export class CloneError extends Error {}

const SETTINGS = [
  "core.hooksPath=/dev/null",
  "core.autocrlf=false",
  "core.fsmonitor=false",
  "core.quotepath=false",
  "commit.gpgsign=false",
  "user.name=Tamnivo",
  "user.email=tamnivo@localhost",
];

export function runGit(
  args: string[],
  cwd?: string,
  env: NodeJS.ProcessEnv = {},
): { status: number; stdout: string; stderr: string } {
  let git: string;
  try {
    git = programPath("git");
  } catch (error) {
    throw new CloneError(`could not run git: ${(error as Error).message}`);
  }
  const result = spawnSync(git, [...SETTINGS.flatMap((setting) => ["-c", setting]), ...args], {
    cwd,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    env: { ...envWithoutSecrets(), GIT_TERMINAL_PROMPT: "0", ...env },
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  if (result.error) throw new CloneError(`could not run git: ${result.error.message}`);
  return { status: result.status ?? 1, stdout: result.stdout, stderr: result.stderr };
}

export interface Change {
  /** Two-letter porcelain status, e.g. " M" or "??". */
  status: string;
  path: string;
}

export class Clone {
  readonly dir: string;

  private constructor(dir: string) {
    this.dir = dir;
  }

  static paths(workDir: string): { dir: string; identity: string; marker: string } {
    const dir = join(workDir, "clone");
    return { dir, identity: join(workDir, "state", "clone.json"), marker: join(dir, ".git", "tamnivo.json") };
  }

  /** Open the clone, or throw unless it is provably the one `create` made. */
  static open(workDir: string): Clone {
    const { dir, identity, marker } = Clone.paths(workDir);
    const own = readJson<{ id: string }>(identity);
    if (!own || !existsSync(dir)) throw new CloneError("there is no clone yet: run `prepare` first");
    const real = (path: string) => existsSync(path) && !lstatSync(path).isSymbolicLink() && lstatSync(path).isDirectory();
    if (!real(dir) || !real(join(dir, ".git")) || readJson<{ id: string }>(marker)?.id !== own.id) {
      throw new CloneError(`${dir} is not a clone Tamnivo made: refusing to touch it`);
    }
    return new Clone(dir);
  }

  static create(workDir: string, repository: string, branch: string | undefined, fresh: boolean): Clone {
    const { dir, identity, marker } = Clone.paths(workDir);
    if (existsSync(dir)) {
      if (!fresh) throw new CloneError(`${dir} already exists (use \`prepare --fresh\` to replace it)`);
      Clone.open(workDir); // only ever delete our own
      rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
    }
    mkdirSync(workDir, { recursive: true });
    const id = randomUUID();
    const args = ["clone", "--no-hardlinks", "--config", "core.autocrlf=false"];
    if (branch) args.push("--branch", branch);
    const cloned = runGit([...args, "--", repository, dir]);
    if (cloned.status !== 0) throw new CloneError(redact(`git clone failed: ${cloned.stderr.trim()}`));

    mkdirSync(join(dir, ".git", "info"), { recursive: true });
    appendFileSync(join(dir, ".git", "info", "exclude"), "\n.scannerwork/\n");
    writeFileAtomic(marker, JSON.stringify({ id }));
    writeFileAtomic(identity, JSON.stringify({ id }));
    const clone = new Clone(dir);
    clone.git("remote", "set-url", "--push", "origin", "no-push://tamnivo-never-pushes");
    return clone;
  }

  /** Git bound to this clone: it can never wander up into a surrounding repository. */
  private attempt(args: string[], env?: NodeJS.ProcessEnv) {
    return runGit([`--git-dir=${join(this.dir, ".git")}`, `--work-tree=${this.dir}`, ...args], this.dir, env);
  }

  git(...args: string[]): string {
    const result = this.attempt(args);
    if (result.status !== 0) throw new CloneError(redact(`git ${args[0]} failed: ${result.stderr.trim()}`));
    return result.stdout;
  }

  head(): string {
    return this.git("rev-parse", "HEAD").trim();
  }

  isAncestorOfHead(commit: string): boolean {
    return this.attempt(["merge-base", "--is-ancestor", commit, "HEAD"]).status === 0;
  }

  /** A killed git leaves lock files behind. Only call this while holding the run lock. */
  removeStaleLocks(): void {
    const branch = this.attempt(["symbolic-ref", "-q", "HEAD"]).stdout.trim();
    for (const lock of ["index.lock", "HEAD.lock", branch && `${branch}.lock`]) {
      if (lock) rmSync(join(this.dir, ".git", lock), { force: true });
    }
    // A branch being created when the run was killed is not checked out yet.
    const own = join(this.dir, ".git", "refs", "heads", "tamnivo");
    for (const name of existsSync(own) ? readdirSync(own) : []) {
      if (name.endsWith(".lock")) rmSync(join(own, name), { force: true });
    }
  }

  /** Throw away everything uncommitted. Ignored files (installed dependencies) stay. */
  discardChanges(): void {
    this.git("reset", "--hard", "--quiet");
    this.git("clean", "-fd", "--quiet");
  }

  changes(): Change[] {
    return this.git("status", "--porcelain=v1", "-z", "--untracked-files=all", "--no-renames")
      .split("\0")
      .filter(Boolean)
      .map((entry) => ({ status: entry.slice(0, 2), path: entry.slice(3) }));
  }

  /** Discard every change except the one to `file`. */
  discardChangesExcept(file: string): void {
    for (const change of this.changes()) {
      if (change.path === file) continue;
      if (change.status === "??") this.git("clean", "-fd", "--quiet", "--", `:(literal)${change.path}`);
      else this.git("checkout", "--quiet", "HEAD", "--", `:(literal)${change.path}`);
    }
  }

  /** Everything that differs from `base`, committed or not, new files included. */
  changesSince(base: string): Change[] {
    const fields = this.git("diff", "--name-status", "-z", "--no-renames", base).split("\0").filter(Boolean);
    const changes: Change[] = [];
    for (let i = 0; i + 1 < fields.length; i += 2) changes.push({ status: fields[i]!, path: fields[i + 1]! });
    for (const path of this.git("ls-files", "--others", "--exclude-standard", "-z").split("\0").filter(Boolean)) {
      changes.push({ status: "A", path });
    }
    return changes;
  }

  /** Tracked files. */
  files(): string[] {
    return this.git("ls-files", "-z").split("\0").filter(Boolean);
  }

  read(file: string): string {
    return readFileSync(join(this.dir, file), "utf8");
  }

  /** The file as it is in `commit`, or undefined when it is not there. */
  show(commit: string, file: string): string | undefined {
    const result = this.attempt(["show", `${commit}:${file}`]);
    return result.status === 0 ? result.stdout : undefined;
  }

  private untracked(file: string): boolean {
    return this.git("ls-files", "--others", "--exclude-standard", "--", `:(literal)${file}`) !== "";
  }

  /** Added plus deleted lines since `base`, or undefined for a binary file. */
  changedLines(base: string, file: string): number | undefined {
    if (this.untracked(file)) {
      const text = this.read(file);
      return text.includes("\0") ? undefined : text.replace(/\n$/, "").split("\n").length;
    }
    const [added, deleted] = this.git("diff", "--numstat", base, "--", `:(literal)${file}`).split("\t");
    if (added === "-") return undefined;
    return Number(added ?? 0) + Number(deleted ?? 0);
  }

  addedLines(base: string, file: string): string[] {
    if (this.untracked(file)) return this.read(file).split("\n");
    return this.git("diff", "--no-color", "--no-ext-diff", base, "--", `:(literal)${file}`)
      .split("\n")
      .filter((line) => line.startsWith("+") && !line.startsWith("+++"))
      .map((line) => line.slice(1));
  }

  fileHash(file: string): string {
    return this.git("hash-object", "--", file).trim();
  }

  commit(files: string[], message: string): string {
    const paths = files.map((file) => `:(literal)${file}`);
    this.git("add", "--", ...paths);
    this.git("commit", "--quiet", "--no-verify", "-m", message, "--", ...paths);
    return this.head();
  }

  /** Put one file back as it was in `commit`, leaving the history alone. */
  restoreFile(commit: string, file: string): void {
    this.git("checkout", "--quiet", commit, "--", `:(literal)${file}`);
  }

  /** Move the current branch to `commit` and make the files match. */
  resetTo(commit: string): void {
    this.git("reset", "--hard", "--quiet", commit);
    this.git("clean", "-fd", "--quiet");
  }

  /**
   * One commit on top of `base` with the files of `tip`. Built from the two commits alone, so it
   * can be repeated after a crash.
   */
  squash(base: string, tip: string, message: string): string {
    const parent = this.git("rev-parse", `${tip}^`).trim();
    let commit = tip;
    if (parent !== base) {
      // The dates of `tip`, so that repeating this makes the very same commit.
      const date = this.git("log", "-1", "--format=%cI", tip).trim();
      const made = this.attempt(["commit-tree", `${tip}^{tree}`, "-p", base, "-m", message], {
        GIT_AUTHOR_DATE: date,
        GIT_COMMITTER_DATE: date,
      });
      if (made.status !== 0) throw new CloneError(redact(`git commit-tree failed: ${made.stderr.trim()}`));
      commit = made.stdout.trim();
    }
    // Keep a revert of this very commit, if the step that made it already ran.
    if (parent !== base || !this.isAncestorOfHead(commit)) this.resetTo(commit);
    return commit;
  }

  /** Check out `commit` without moving any branch. */
  detachAt(commit: string): void {
    this.git("checkout", "--quiet", "--force", "--detach", commit);
  }

  /** Check out a fresh local branch at `commit`, discarding what was there. */
  startBranch(name: string, commit: string): void {
    this.discardChanges();
    this.git("checkout", "--quiet", "--force", "-B", name, commit);
  }

  /** The newest commit of a branch in the repository this was cloned from. Needs no token. */
  fetchBranch(branch: string): string {
    this.git("fetch", "--quiet", "--no-tags", "origin", `refs/heads/${branch}`);
    return this.git("rev-parse", "FETCH_HEAD").trim();
  }

  origin(): string {
    return this.git("config", "--get", "remote.origin.url").trim();
  }

  /**
   * Push one commit to a `tamnivo/` branch of `url`, never forced. The token travels in an HTTP
   * header given through git's environment, so it is not on any command line or in any file.
   * Returns why the server refused it, or undefined.
   */
  pushBranch(url: string, commit: string, branch: string, base: string, token: string): string | undefined {
    if (!/^tamnivo\/[\w-]+$/.test(branch) || branch === base) throw new CloneError(`refusing to push to ${branch}`);
    const rules = this.attempt(["config", "--get-regexp", "^url\\..*\\.(insteadof|pushinsteadof)$"]).stdout;
    for (const rule of rules.split("\n").filter(Boolean)) {
      if (url.startsWith(rule.slice(rule.indexOf(" ") + 1))) {
        throw new CloneError("a git url.insteadOf setting would send the push elsewhere: remove it");
      }
    }
    const result = this.attempt(
      ["-c", "credential.helper=", "-c", "http.followRedirects=false", "push", "--porcelain", url, `${commit}:refs/heads/${branch}`],
      {
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: `http.${url}.extraHeader`,
        GIT_CONFIG_VALUE_0: `Authorization: Basic ${basicAuth(token)}`,
        GCM_INTERACTIVE: "never",
      },
    );
    if (result.status === 0) return undefined;
    const detail = redact(`${result.stdout}\n${result.stderr}`.trim()).slice(-300);
    if (/\[(remote )?rejected\]|^!/m.test(result.stdout)) return detail;
    throw new CloneError(`git push failed: ${detail}`);
  }

  /** The commit on top of `base` carrying this trailer, if the commit step already ran. */
  findCommit(base: string, trailer: string): string | undefined {
    const found = this.git("log", "--format=%H", "--fixed-strings", `--grep=${trailer}`, `${base}..HEAD`);
    return found.trim().split("\n").filter(Boolean).at(-1);
  }

  /** Revert one commit. Safe to repeat: an existing revert of it is returned. */
  revert(commit: string): string {
    const existing = this.git("log", "--format=%H", "--fixed-strings", `--grep=This reverts commit ${commit}`, `${commit}..HEAD`);
    if (existing.trim()) return existing.trim().split("\n")[0] as string;
    this.git("revert", "--no-edit", commit);
    return this.head();
  }
}
