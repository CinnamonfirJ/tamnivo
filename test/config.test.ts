import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";
import { ConfigError, parseConfig } from "../src/config.ts";
import { envWithoutSecrets, redact } from "../src/redact.ts";

const minimal = {
  target: { repository: "https://example.test/repo.git" },
  sonar: { organization: "org", projectKey: "org_repo" },
  checkCommand: "npm test",
};

test("the example config is valid", () => {
  const config = parseConfig(JSON.parse(readFileSync("tamnivo.config.example.json", "utf8")), ".");
  assert.equal(config.cooldownMinutes, 15);
  assert.equal(config.sonar.host, "https://sonarcloud.io");
});

test("the Commons IO example targets the fork by pull request and leaves merging off", () => {
  const config = parseConfig(JSON.parse(readFileSync("tamnivo.commons-io.example.json", "utf8")), ".");
  assert.deepEqual(
    [config.delivery, config.github!.owner, config.github!.repo, config.target.branch, config.github!.autoMerge],
    ["pr", "CinnamonfirJ", "commons-io", "master", false],
  );
  assert.deepEqual([config.sonar.organization, config.sonar.projectKey], ["cinnamonfirj", "CinnamonfirJ_commons-io"]);
  assert.match(config.checkCommand, /\{tests\}/);
});

test("defaults: 15 minute cooldown, two attempts, local delivery", () => {
  const config = parseConfig(minimal, "base");
  assert.equal(config.cooldownMinutes, 15);
  assert.equal(config.maxAttempts, 2);
  assert.equal(config.maxPerRule, 3);
  assert.equal(parseConfig({ ...minimal, maxPerRule: 5 }, "base").maxPerRule, 5);
  assert.equal(config.delivery, "local");
  assert.equal(config.workDir, resolve("base", "work"));
  assert.equal(config.runsDir, resolve("base", "runs"));
});

test("the policy can be made more cautious, never less", () => {
  const config = parseConfig({ ...minimal, policy: { vulnerability: "recommend", minorSmell: "approval" } }, ".");
  assert.deepEqual([config.policy.vulnerability, config.policy.minorSmell], ["recommend", "approval"]);
  for (const policy of [{ vulnerability: "verified" }, { hotspot: "approval" }, { severeBug: "auto" }, { bug: "yes" }]) {
    assert.throws(() => parseConfig({ ...minimal, policy }, "."), ConfigError, JSON.stringify(policy));
  }
  assert.throws(() => parseConfig({ ...minimal, rules: { java: [] } }, "."), /the risk policy replaced the allow-list/);
});

test("CI folders stay protected when more folders are excluded", () => {
  const config = parseConfig({ ...minimal, excludeDirs: ["generated"] }, ".");
  for (const dir of [".github", "ci", "generated"]) assert.ok(config.excludeDirs.includes(dir), dir);
});

test("pull request delivery targets exactly one GitHub repository", () => {
  const pr = (repository: string, github?: object) =>
    parseConfig({ ...minimal, delivery: "pr", target: { repository }, ...(github ? { github } : {}) }, ".");
  const config = pr("https://github.com/me/lib.git");
  assert.deepEqual(
    [config.github!.owner, config.github!.repo, config.github!.apiUrl, config.github!.autoMerge],
    ["me", "lib", "https://api.github.com", false],
  );
  for (const repository of [
    "https://gitlab.com/me/lib",
    "git@github.com:me/lib.git",
    "https://github.com.evil.test/me/lib",
    "https://someone@github.com/me/lib",
    "https://github.com/me",
    "http://github.com/me/lib",
  ]) {
    assert.throws(() => pr(repository), ConfigError, repository);
  }
  assert.throws(() => pr("https://github.com/me/lib", { apiUrl: "https://evil.test" }), ConfigError);
  assert.throws(() => parseConfig({ ...minimal, github: {} }, "."), ConfigError);
});

test("mistakes are refused, not ignored", () => {
  for (const bad of [
    { ...minimal, cooldownMinuets: 1 },
    { ...minimal, checkCommand: "" },
    { ...minimal, maxIssues: 0 },
    { ...minimal, maxIssues: 1.5 },
    { ...minimal, maxPerRule: 0 },
    { ...minimal, maxPerRule: 1.5 },
    { ...minimal, sonar: { ...minimal.sonar, host: "http://sonar.example.test" } },
    { ...minimal, target: { repository: "--upload-pack=x" } },
    { ...minimal, delivery: "push" },
  ]) {
    assert.throws(() => parseConfig(bad, "."), ConfigError, JSON.stringify(bad));
  }
});

test("secrets are redacted from text and withheld from child processes", () => {
  const env = { SONAR_TOKEN: "s3cr3t-token", Tamnivo_Webhook_Url: "x", PATH: "p" };
  assert.equal(redact("a s3cr3t-token b", env), "a [SONAR_TOKEN] b");
  assert.equal(redact("clone https://me:pw@host/r.git", {}), "clone https://[credentials]@host/r.git");
  assert.deepEqual(envWithoutSecrets(env), { PATH: "p" });
});
