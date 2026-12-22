/**
 * Secrets come from environment variables only. Everything Tamnivo writes (state, memory,
 * report, console) goes through `redact`, so a tool that echoes a secret cannot leak it.
 */
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

export const SECRET_ENV = ["SONAR_TOKEN", "TAMNIVO_WEBHOOK_URL", "GITHUB_TOKEN", "GH_TOKEN"] as const;

/** The HTTP header value git sends to push with a GitHub token. */
export const basicAuth = (token: string) => Buffer.from(`x-access-token:${token}`).toString("base64");

export function redact(text: string, env: NodeJS.ProcessEnv = process.env): string {
  let out = text;
  for (const name of SECRET_ENV) {
    const value = env[name];
    if (!value) continue;
    // The raw value, the way it looks inside a JSON string and inside git's HTTP header.
    const forms = [value, JSON.stringify(value).slice(1, -1)];
    if (name === "GITHUB_TOKEN") forms.push(basicAuth(value));
    for (const form of forms) out = out.split(form).join(`[${name}]`);
  }
  // Credentials embedded in a clone URL, e.g. https://user:token@host/repo.git
  return out.replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^/\s"'@]+@/gi, "$1[credentials]@");
}

/** The environment for a child process that has no business seeing Tamnivo's secrets. */
export function envWithoutSecrets(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const copy = { ...env };
  for (const key of Object.keys(copy)) {
    // Windows environment names are case-insensitive.
    if (SECRET_ENV.some((name) => name === key.toUpperCase())) delete copy[key];
  }
  return copy;
}

let runLog: string | undefined;

/** From now on, everything logged is also appended, with the time, to this file. */
export function openRunLog(path: string | undefined): void {
  if (path) mkdirSync(dirname(path), { recursive: true });
  runLog = path;
}

export function log(message: string): void {
  const text = redact(message);
  console.log(text);
  if (runLog) appendFileSync(runLog, `${new Date().toISOString()} ${text}\n`);
}

/** An error for the console, with secrets removed. */
export function logError(message: string): void {
  console.error(redact(message));
}

/** A decision of one member of the crew. */
export const decision = (agent: string, message: string) => log(`[${agent}] ${message}`);
