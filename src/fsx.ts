import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, relative, resolve, sep } from "node:path";

/** A path outside the folders Tamnivo may use. */
export class PathError extends Error {}

/**
 * The absolute form of `path`, refused unless it is inside the current folder, the home folder or
 * the temporary folder. Paths come from command line arguments and the config file they name, which
 * an agent may have written: they must not reach system files.
 */
export function allowedPath(path: string): string {
  const full = resolve(path);
  for (const root of [process.cwd(), homedir(), tmpdir()]) {
    const base = resolve(root);
    // `relative` ignores letter case on Windows, so the result starts exactly like `base`.
    const candidate = resolve(base, relative(base, full));
    if (candidate.startsWith(base.endsWith(sep) ? base : base + sep)) return candidate;
  }
  throw new PathError(`refusing to use ${full}: it is not inside the current, home or temporary folder`);
}

/**
 * Write a file so a reader sees either the old content or the new one, never a torn one:
 * temporary file, flush to disk, rename over the target.
 */
export function writeFileAtomic(path: string, content: string): void {
  const target = allowedPath(path);
  mkdirSync(dirname(target), { recursive: true });
  const tmp = `${target}.${process.pid}.tmp`;
  const fd = openSync(tmp, "w");
  try {
    writeFileSync(fd, content);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  // Windows refuses a rename while another process (antivirus, indexer) has the target open.
  for (let attempt = 1; ; attempt++) {
    try {
      renameSync(tmp, target);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (attempt >= 20 || (code !== "EPERM" && code !== "EACCES" && code !== "EBUSY")) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
    }
  }
}

/** Parsed JSON, or undefined when the file does not exist. A corrupt file throws. */
export function readJson<T>(path: string): T | undefined {
  const target = allowedPath(path);
  let text: string;
  try {
    text = readFileSync(target, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  return JSON.parse(text.replace(/^\uFEFF/, "")) as T;
}
