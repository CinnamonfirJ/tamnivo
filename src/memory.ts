/**
 * What the crew remembers between nights, held in Omega's memory store.
 *
 * The records live in `InMemoryMemoryStore` and Tamnivo saves them to its own JSON file.
 * Omega's `FileMemoryStore` is not used because its lock is a symlink, which Windows refuses
 * to create without Developer Mode or administrator rights.
 */
import { InMemoryMemoryStore } from "@future-agi/omega-memory";
import { readJson, writeFileAtomic } from "./fsx.ts";
import { redact } from "./redact.ts";

export interface Outcome {
  runId: string;
  issueKey: string;
  rule: string;
  file: string;
  outcome: "fixed" | "failed";
  /** A failure of the fix itself (not of the network or a tool): do not try this issue again. */
  blocking: boolean;
  reason?: string;
  commit?: string;
}

interface Saved {
  content: string;
  metadata: Outcome;
}

export class CrewMemory {
  private readonly store = new InMemoryMemoryStore();
  private readonly saved: Saved[] = [];
  private readonly path: string;
  private readonly orgId: string;

  private constructor(path: string, projectKey: string) {
    this.path = path;
    this.orgId = projectKey;
  }

  static async open(path: string, projectKey: string): Promise<CrewMemory> {
    const memory = new CrewMemory(path, projectKey);
    for (const item of readJson<{ records: Saved[] }>(path)?.records ?? []) await memory.put(item);
    return memory;
  }

  private async put(item: Saved): Promise<void> {
    await this.store.put({
      scope: "org",
      orgId: this.orgId,
      kind: "episodic",
      content: item.content,
      tags: ["tamnivo", item.metadata.outcome],
      importance: 0.5,
      metadata: { ...item.metadata },
    });
    this.saved.push(item);
  }

  async outcomes(): Promise<Outcome[]> {
    const records = await this.store.list("org");
    return records.map((record) => record.metadata as unknown as Outcome);
  }

  /** Idempotent: a step replayed after a crash does not record the same outcome twice. */
  async remember(outcome: Outcome): Promise<void> {
    const seen = this.saved.some(
      (item) => item.metadata.runId === outcome.runId && item.metadata.issueKey === outcome.issueKey,
    );
    if (seen) return;
    const metadata = JSON.parse(redact(JSON.stringify(outcome))) as Outcome;
    const detail = metadata.reason ? `: ${metadata.reason}` : "";
    await this.put({ content: `${metadata.rule} in ${metadata.file} ${metadata.outcome}${detail}`, metadata });
    writeFileAtomic(this.path, JSON.stringify({ records: this.saved }, null, 2));
  }
}
