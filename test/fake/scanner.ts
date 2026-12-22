/** Stands in for sonar-scanner: uploads the sources to the fake server and writes report-task.txt. */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const fakeDir = process.env.FAKE_DIR as string;
if (existsSync(join(fakeDir, "hang-scan"))) {
  writeFileSync(join(fakeDir, "hanging"), String(process.pid));
  setInterval(() => {}, 1000);
} else {
  const host = process.argv.find((arg) => arg.startsWith("-Dsonar.host.url="))!.split("=")[1];
  const files: Record<string, string> = {};
  for (const name of readdirSync("src")) files[`src/${name}`] = readFileSync(`src/${name}`, "utf8");
  const response = await fetch(`${host}/fake/analyze`, {
    method: "POST",
    headers: { Authorization: `Bearer ${process.env.SONAR_TOKEN}` },
    body: JSON.stringify(files),
  });
  const { task } = (await response.json()) as { task: number };
  mkdirSync(".scannerwork", { recursive: true });
  writeFileSync(".scannerwork/report-task.txt", `ceTaskUrl=${host}/api/ce/task?id=${task}\n`);
}
