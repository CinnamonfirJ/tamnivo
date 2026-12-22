/**
 * Secrets come from environment variables only. Everything Tamnivo writes (state, memory,
 * report, console) goes through `redact`, so a tool that echoes a secret cannot leak it.
 */
export const SECRET_ENV = ["SONAR_TOKEN", "TAMNIVO_WEBHOOK_URL"] as const;

export function redact(text: string, env: NodeJS.ProcessEnv = process.env): string {
  let out = text;
  for (const name of SECRET_ENV) {
    const value = env[name];
    if (!value) continue;
    // Both the raw value and the way it looks inside a JSON string.
    for (const form of [value, JSON.stringify(value).slice(1, -1)]) out = out.split(form).join(`[${name}]`);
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

export function log(message: string): void {
  console.log(redact(message));
}
