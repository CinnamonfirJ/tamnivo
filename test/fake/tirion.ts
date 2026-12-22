/**
 * Stands in for `tirion --prompt`. By default it "fixes" an issue by deleting the named line.
 * Tags in the issue message make it misbehave; files in FAKE_DIR switch hangs and outages on.
 */
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const fakeDir = process.env.FAKE_DIR as string;
const flag = (name: string) => existsSync(join(fakeDir, name));

if (process.argv.includes("--version")) {
  console.log("tirion (fake) 0.0.0");
  process.exit(0);
}

const text = process.argv[process.argv.indexOf("--prompt") + 1] as string;
const field = (name: string) => new RegExp(`^${name}: (.*)$`, "m").exec(text)?.[1] as string;
const [file, line, message] = [field("File"), Number(field("Line")), field("Message")];

appendFileSync(
  join(fakeDir, "tirion.jsonl"),
  JSON.stringify({ at: Date.now(), file, line, message, args: process.argv.slice(2), sawSecret: Boolean(process.env.SONAR_TOKEN || process.env.TAMNIVO_WEBHOOK_URL) }) + "\n",
);

const lines = readFileSync(file, "utf8").split("\n");
const save = () => writeFileSync(file, lines.join("\n"));
const has = (tag: string) => message.includes(`[${tag}]`);

if (has("unreachable") && flag("unreachable")) process.exit(75);
if (has("crash")) process.exit(1);
// Make the check command that follows this fix hang (the baseline check has already run).
if (flag("arm-hang-check")) writeFileSync(join(fakeDir, "hang-check"), "");

if (has("hang") && flag("hang")) {
  lines[line - 1] = "HALF_MADE";
  save();
  writeFileSync("half-made.tmp", "left behind");
  writeFileSync(join(fakeDir, "hanging"), String(process.pid));
  setInterval(() => {}, 1000);
} else if (!has("nochange")) {
  if (has("break-check")) lines[line - 1] = "FAIL_CHECK";
  else if (has("break-gate")) lines[line - 1] = "BREAK_GATE";
  else if (has("suppress")) lines[line - 1] += "  # noqa";
  else if (has("big")) lines.splice(line - 1, 1, ...Array.from({ length: 50 }, (_, i) => `padding_${i} = ${i}`));
  else lines.splice(line - 1, 1);
  save();
  if (has("other-file")) writeFileSync("src/unwanted.py", "extra = 1\n");
}
