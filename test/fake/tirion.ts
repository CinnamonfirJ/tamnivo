/**
 * Stands in for `tirion --prompt`. An investigation (`--mode ask`) answers in JSON; a fix deletes
 * the named line. Tags in the issue message make it misbehave; files in FAKE_DIR switch hangs and
 * outages on.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";

const fakeDir = process.env.FAKE_DIR as string;
const flag = (name: string) => existsSync(join(fakeDir, name));

if (process.argv.includes("--version")) {
  console.log("tirion (fake) 0.0.0");
  process.exit(0);
}

const option = (name: string) => process.argv[process.argv.indexOf(name) + 1] as string;
const text = option("--prompt");
const field = (name: string) => new RegExp(`^${name}: (.*)$`, "m").exec(text)?.[1] as string;
const [file, line, message] = [field("File"), Number(field("Line")), field("Message")];
const has = (tag: string) => message.includes(`[${tag}]`);
const investigating = option("--mode") === "ask";

appendFileSync(
  join(fakeDir, investigating ? "investigations.jsonl" : "tirion.jsonl"),
  JSON.stringify({
    at: Date.now(),
    file,
    line,
    message,
    prompt: text,
    args: process.argv.slice(2),
    sawSecret: ["SONAR_TOKEN", "TAMNIVO_WEBHOOK_URL", "GITHUB_TOKEN"].some((name) => Boolean(process.env[name])),
  }) + "\n",
);

if (investigating) {
  if (flag("no-schema") && process.argv.includes("--output-schema")) {
    console.error("error: cli: --output-schema is not supported for provider `fake`");
    process.exit(1);
  }
  const answer = {
    actionable: !has("false-positive"),
    testable: !has("untestable"),
    confidence: has("unsure") ? 0.3 : 0.95,
    risk: has("high-risk") ? "high" : "low",
    estimatedLines: 1,
    plan: "delete the line",
    reason: "the name is never used",
  };
  writeFileSync(option("--output-last-message"), has("garbled") ? "I think it is fine." : JSON.stringify(answer));
  if (has("meddle")) writeFileSync(file, "meddled\n");
  process.exit(0);
}

const retry = text.startsWith("Correct your fix");
const stem = basename(file).replace(/\.\w+$/, "");
const lines = readFileSync(file, "utf8").split("\n");
const save = () => writeFileSync(file, lines.join("\n"));
const addTest = (content: string) => {
  mkdirSync("tests", { recursive: true });
  writeFileSync(`tests/test_${stem}.py`, content);
};

if (has("unreachable") && flag("unreachable")) process.exit(75);
if (has("crash")) process.exit(1);
// Make the check command that follows this fix hang (the baseline check has already run).
if (flag("arm-hang-check")) writeFileSync(join(fakeDir, "hang-check"), "");

if ((has("hang") && flag("hang")) || (retry && flag("hang-retry"))) {
  lines[line - 1] = "HALF_MADE";
  save();
  writeFileSync("half-made.tmp", "left behind");
  writeFileSync(join(fakeDir, "hanging"), String(process.pid));
  setInterval(() => {}, 1000);
} else if (!has("nochange")) {
  if (has("fix-on-retry")) {
    if (retry) lines.splice(line - 1, 1);
    else lines[line - 1] = has("gate-first") ? "BREAK_GATE" : "FAIL_CHECK";
  } else if (has("break-check")) lines[line - 1] = retry ? "FAIL_CHECK again" : "FAIL_CHECK";
  else if (has("break-gate")) lines[line - 1] = retry ? "BREAK_GATE again" : "BREAK_GATE";
  else if (has("suppress")) lines[line - 1] += "  # noqa";
  else if (has("big")) lines.splice(line - 1, 1, ...Array.from({ length: 50 }, (_, i) => `padding_${i} = ${i}`));
  else if (!(retry && lines[line - 1] !== undefined && !lines[line - 1]!.includes(`${stem}_unused`))) {
    lines.splice(line - 1, 1);
  }
  save();
  if (has("other-file")) writeFileSync("src/unwanted.py", "extra = 1\n");
  // A test is asked for when one is required, or when none may exist yet.
  const asked = /Add a test that fails|add one\./.test(text);
  if (has("weaken")) writeFileSync(`tests/test_${stem}.py`, "def test_it():\n    pass\n");
  else if (has("useless-test")) addTest("assert True\n");
  else if (asked && !has("no-test") && !(has("no-test-first") && !retry) && !existsSync(`tests/test_${stem}.py`)) {
    addTest(`# forbid: ${stem}_unused\n`);
  }
}
