import { existsSync } from "node:fs";
import { Clone, runGit } from "./clone.ts";
import type { Config } from "./config.ts";
import { exec } from "./exec.ts";
import { GitHub } from "./github.ts";
import { envWithoutSecrets, log } from "./redact.ts";
import { SonarClient } from "./sonar.ts";
import { acquireLock } from "./state.ts";
import { scannerCommand } from "./verifier.ts";

type Level = "ok" | "warn" | "fail";
type Check = (name: string, run: () => Promise<[Level, string]> | [Level, string]) => Promise<void>;

/** Branch protection is what enforces the gate on GitHub, so it is checked here. */
async function checkGitHub(
  config: Config,
  token: string | undefined,
  check: Check,
  report: (level: Level, text: string) => void,
): Promise<void> {
  await check("GITHUB_TOKEN", () => [token ? "ok" : "fail", token ? "set" : "not set"]);
  if (!token) return;
  const repository = config.github!;
  const github = new GitHub(repository, token, []);
  let branch: string | undefined;
  await check("repository", async () => {
    const fallback = await github.defaultBranch();
    branch = config.target.branch ?? fallback;
    return ["ok", `${github.name}, base branch ${branch}`];
  });
  if (!branch) return;
  await check("branch protection", async () => {
    const { required, enforceAdmins } = await github.protection(branch!);
    if (!required.length) {
      // Without it GitHub would merge anything, so Tamnivo never merges.
      const level = repository.autoMerge ? "fail" : "warn";
      return [level, `${branch} has no required status checks (or the token may not read them): nothing is merged`];
    }
    if (enforceAdmins === false) report("warn", "branch protection: administrators can bypass it; include them");
    return ["ok", `${branch} requires ${required.join(", ")}`];
  });
  await check("CI workflow", async () => {
    const found = await github.hasWorkflows();
    return [found ? "ok" : "fail", found ? "present" : "no .github/workflows: add templates/sonar-pr.yml"];
  });
  report("ok", `autoMerge: ${repository.autoMerge ? "on" : "off"}`);
}

/** Check the setup without changing anything. Returns the process exit code. */
export async function doctor(config: Config, token: string | undefined, githubToken?: string): Promise<number> {
  let failed = false;
  const report = (level: Level, text: string) => {
    failed ||= level === "fail";
    log(`${level.padEnd(4)}  ${text}`);
  };
  const check = async (name: string, run: () => Promise<[Level, string]> | [Level, string]) => {
    try {
      const [level, text] = await run();
      report(level, `${name}: ${text}`);
    } catch (error) {
      report("fail", `${name}: ${(error as Error).message}`);
    }
  };

  await check("node", () => {
    const [major = 0, minor = 0] = process.versions.node.split(".").map(Number);
    return [major > 22 || (major === 22 && minor >= 18) ? "ok" : "fail", `${process.versions.node} (needs 22.18+)`];
  });
  await check("git", () => {
    const result = runGit(["--version"]);
    return [result.status === 0 ? "ok" : "fail", result.stdout.trim()];
  });
  await check("tirion", async () => {
    const result = await exec([...config.tirion.command, "--version"], {
      cwd: process.cwd(),
      env: envWithoutSecrets(),
      timeoutMs: 30_000,
    });
    return [result.code === 0 ? "ok" : "fail", result.output.trim().split("\n")[0] ?? ""];
  });
  // With pull requests CI does the scanning.
  if (config.delivery === "local") {
    await check("scanner", () => {
      const [program, script] = scannerCommand(config);
      if (config.scanner.command) return ["ok", `custom command: ${program}`];
      return [existsSync(script!) ? "ok" : "fail", existsSync(script!) ? "@sonar/scan installed" : "run npm install"];
    });
  }
  await check("clone", () => ["ok", Clone.open(config.workDir).dir]);
  await check("run lock", () => {
    acquireLock(config.workDir)();
    return ["ok", "no run in progress"];
  });
  await check("SONAR_TOKEN", () => [token ? "ok" : "fail", token ? "set" : "not set"]);
  if (token) {
    const sonar = new SonarClient({ ...config.sonar, token, retryDelaysMs: [] });
    await check("SonarQube issues", async () => ["ok", `${(await sonar.openIssues()).length} open issues`]);
    await check("security hotspots", async () => ["ok", `${(await sonar.openHotspots()).length} to review`]);
    await check("quality gate", async () => {
      const gate = await sonar.currentGate();
      return [gate.status === "OK" ? "ok" : "warn", `${gate.status} (a fix is kept only when the gate is OK)`];
    });
  }
  if (config.github) await checkGitHub(config, githubToken, check, report);
  report("ok", `webhook: ${process.env.TAMNIVO_WEBHOOK_URL ? "set" : "not set (optional)"}`);
  return failed ? 1 : 0;
}
