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

test("defaults: 15 minute cooldown, rules for four languages", () => {
  const config = parseConfig(minimal, "base");
  assert.equal(config.cooldownMinutes, 15);
  for (const prefix of ["java:", "typescript:", "javascript:", "python:"]) {
    assert.ok(config.rules.some((rule) => rule.startsWith(prefix)), prefix);
  }
  assert.equal(config.workDir, resolve("base", "work"));
});

test("a language's rule list can be replaced", () => {
  const config = parseConfig({ ...minimal, rules: { java: ["java:S1"] } }, ".");
  assert.deepEqual(config.rules.filter((rule) => rule.startsWith("java:")), ["java:S1"]);
  assert.ok(config.rules.includes("python:S1128"));
});

test("mistakes are refused, not ignored", () => {
  for (const bad of [
    { ...minimal, cooldownMinuets: 1 },
    { ...minimal, checkCommand: "" },
    { ...minimal, maxIssues: 0 },
    { ...minimal, maxIssues: 1.5 },
    { ...minimal, sonar: { ...minimal.sonar, host: "http://sonar.example.test" } },
    { ...minimal, target: { repository: "--upload-pack=x" } },
    { ...minimal, rules: { cobol: [] } },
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
