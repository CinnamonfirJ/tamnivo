/**
 * Child processes with a time limit, and cleanup of any that outlived a killed Tamnivo.
 */
import { spawn, spawnSync } from "node:child_process";
import { accessSync, constants, rmSync, statSync } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";
import { readJson, writeFileAtomic } from "./fsx.ts";

export interface ExecOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  /** Run the command string through the system shell. */
  shell?: boolean;
  /** Where to note the running child, so a restart can kill it if this process dies first. */
  record?: string;
}

export interface ExecResult {
  /** null when the process was killed. */
  code: number | null;
  timedOut: boolean;
  /** The last part of stdout and stderr together. */
  output: string;
}

interface ChildRecord {
  pid: number;
  startedAt: number;
}

const WINDOWS = process.platform === "win32";
const KEEP_OUTPUT = 4000;
const START_TOLERANCE_MS = 5000;
const active = new Set<number>();

/** A tool that ships with Windows, by its fixed place under System32. */
const system32 = (...parts: string[]) => join(process.env.SystemRoot ?? "C:\\Windows", "System32", ...parts);

/**
 * The full path of a program on PATH. Relative PATH entries and the current folder are never
 * searched, so a file planted in a checkout cannot stand in for the program.
 */
export function programPath(name: string, path = process.env.PATH ?? ""): string {
  for (const entry of path.split(delimiter)) {
    const folder = entry.replaceAll('"', "");
    if (!isAbsolute(folder)) continue;
    const file = join(folder, WINDOWS ? `${name}.exe` : name);
    try {
      if (!statSync(file).isFile()) continue;
      accessSync(file, constants.X_OK);
      return file;
    } catch {
      // Not here, or not ours to run: try the next folder.
    }
  }
  throw new Error(`${name} was not found in any absolute folder on PATH`);
}

export function killTree(pid: number): void {
  if (WINDOWS) {
    spawnSync(system32("taskkill.exe"), ["/pid", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
    return;
  }
  try {
    process.kill(-pid, "SIGKILL"); // the whole process group
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
  }
}

export function killActiveChildren(): void {
  for (const pid of active) killTree(pid);
}

export function exec(command: string[] | string, options: ExecOptions): Promise<ExecResult> {
  const [file, ...args] = typeof command === "string" ? [command] : command;
  return new Promise((resolve, reject) => {
    const startedAt = Date.now();
    const child = spawn(file as string, args, {
      cwd: options.cwd,
      env: options.env,
      shell: options.shell ?? false,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      // On POSIX a new process group lets killTree reach grandchildren.
      detached: !WINDOWS,
    });
    let output = "";
    let timedOut = false;
    const collect = (chunk: Buffer) => {
      output = (output + chunk.toString("utf8")).slice(-KEEP_OUTPUT);
    };
    child.stdout?.on("data", collect);
    child.stderr?.on("data", collect);

    const pid = child.pid;
    if (pid !== undefined) {
      active.add(pid);
      if (options.record) writeFileAtomic(options.record, JSON.stringify({ pid, startedAt } satisfies ChildRecord));
    }
    const timer = setTimeout(() => {
      timedOut = true;
      if (pid !== undefined) killTree(pid);
    }, options.timeoutMs);
    let grace: NodeJS.Timeout | undefined;
    let done = false;
    const finish = (code: number | null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      clearTimeout(grace);
      child.stdout?.destroy();
      child.stderr?.destroy();
      if (pid !== undefined) {
        active.delete(pid);
        if (!WINDOWS) killTree(pid); // anything the command left running in the background
      }
      if (options.record) rmSync(options.record, { force: true });
      resolve({ code: timedOut ? null : code, timedOut, output });
    };
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(new Error(`could not start ${file}: ${error.message}`));
    });
    // A background grandchild can hold the pipes open, so do not wait on 'close' for ever.
    child.on("exit", (code) => {
      grace = setTimeout(() => finish(code), 2000);
    });
    child.on("close", (code) => finish(code));
  });
}

/** Processes with this pid or this parent: [pid, parent pid, creation time in epoch ms]. */
function windowsProcesses(pid: number): [number, number, number][] {
  const script =
    `Get-CimInstance Win32_Process -Filter "ProcessId=${pid} OR ParentProcessId=${pid}" | ForEach-Object { ` +
    `"$($_.ProcessId) $($_.ParentProcessId) $([int64]($_.CreationDate.ToUniversalTime() - [datetime]'1970-01-01').TotalMilliseconds)" }`;
  const result = spawnSync(system32("WindowsPowerShell", "v1.0", "powershell.exe"), ["-NoProfile", "-NonInteractive", "-Command", script], {
    encoding: "utf8",
    windowsHide: true,
    stdio: ["ignore", "pipe", "ignore"],
  });
  if (result.status !== 0) throw new Error("could not list processes to clean up after the last run");
  return result.stdout
    .split(/\r?\n/)
    .filter((line) => line.trim())
    .map((line) => line.trim().split(" ").map(Number) as [number, number, number]);
}

/**
 * Kill what a previous, killed Tamnivo left running, so nothing keeps editing the clone.
 * Process ids get reused, so a process is only killed when its start time matches.
 */
export function killOrphan(recordPath: string): void {
  const record = readJson<ChildRecord>(recordPath);
  if (!record) return;
  const { pid, startedAt } = record;
  if (WINDOWS) {
    const found = windowsProcesses(pid);
    const self = found.find(([id]) => id === pid);
    if (!self || Math.abs(self[2] - startedAt) <= START_TOLERANCE_MS) {
      if (self) killTree(pid);
      // cmd.exe may be gone while what it started lives on.
      for (const [id, parent, created] of found) {
        if (parent === pid && created >= startedAt - START_TOLERANCE_MS) killTree(id);
      }
    }
  } else {
    const ps = spawnSync("/bin/ps", ["-o", "lstart=", "-p", String(pid)], {
      encoding: "utf8",
      env: { ...process.env, LC_ALL: "C" },
    });
    const started = Date.parse(ps.stdout?.trim() ?? "");
    const reused = Number.isFinite(started) && Math.abs(started - startedAt) > START_TOLERANCE_MS;
    if (!reused) killTree(pid);
  }
  rmSync(recordPath, { force: true });
}
