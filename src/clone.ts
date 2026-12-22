/**
 * The only checkout Tamnivo ever edits: a clone it made itself, marked as its own.
 * Nothing here pushes, and the clone's push URL is unusable on purpose.
 */
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, lstatSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { readJson, writeFileAtomic } from "./fsx.ts";
import { envWithoutSecrets, redact } from "./redact.ts";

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

export function runGit(args: string[], cwd?: string): { status: number; stdout: string; stderr: string } {
  const result = spawnSync("git", [...SETTINGS.flatMap((setting) => ["-c", setting]), ...args], {
    cwd,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    env: { ...envWithoutSecrets(), GIT_TERMINAL_PROMPT: "0" },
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
  private attempt(args: string[]) {
    return runGit([`--git-dir=${join(this.dir, ".git")}`, `--work-tree=${this.dir}`, ...args], this.dir);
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

  /** Added plus deleted lines, or undefined for a binary file. */
  changedLines(file: string): number | undefined {
    const [added, deleted] = this.git("diff", "--numstat", "HEAD", "--", `:(literal)${file}`).split("\t");
    if (added === "-") return undefined;
    return Number(added ?? 0) + Number(deleted ?? 0);
  }

  addedLines(file: string): string[] {
    return this.git("diff", "--no-color", "--no-ext-diff", "HEAD", "--", `:(literal)${file}`)
      .split("\n")
      .filter((line) => line.startsWith("+") && !line.startsWith("+++"))
      .map((line) => line.slice(1));
  }

  fileHash(file: string): string {
    return this.git("hash-object", "--", file).trim();
  }

  commit(file: string, message: string): string {
    this.git("add", "--", `:(literal)${file}`);
    this.git("commit", "--quiet", "--no-verify", "-m", message, "--", `:(literal)${file}`);
    return this.head();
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
