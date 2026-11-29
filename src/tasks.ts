import { RegistryClient, officialMeta } from "./registry.js";
import { ToolDef, ToolResult } from "./tools.js";

export const TASKS_EXTENSION = "io.modelcontextprotocol/tasks";
export const SNAPSHOT_TOOL: ToolDef = {
  name: "registry_snapshot",
  title: "Registry snapshot",
  description: "Crawl latest registry entries since a timestamp using a process-local task.",
  inputSchema: { type: "object", properties: { since: { type: "string", format: "date-time" } }, required: ["since"], additionalProperties: false },
  annotations: { readOnlyHint: true, openWorldHint: true, idempotentHint: false },
};

interface Task {
  taskId: string;
  status: "working" | "completed" | "cancelled";
  createdAt: string;
  lastUpdatedAt: string;
  ttlMs: number;
  pollIntervalMs: number;
  result?: ToolResult & { resultType: "complete" };
}

export class SnapshotTasks {
  private readonly tasks = new Map<string, Task>();
  constructor(private readonly now: () => number = Date.now) {}

  private sweep(): void {
    for (const [id, task] of this.tasks) {
      if (this.now() >= Date.parse(task.createdAt) + task.ttlMs) {
        if (task.status === "working") task.status = "cancelled";
        this.tasks.delete(id);
      }
    }
  }

  get(id: unknown): Task | undefined {
    this.sweep();
    return typeof id === "string" ? this.tasks.get(id) : undefined;
  }

  create(client: RegistryClient, since: unknown): Task {
    this.sweep();
    if (typeof since !== "string" || !Number.isFinite(Date.parse(since)) || !/(Z|[+-]\d\d:\d\d)$/.test(since)) {
      throw new Error("since must be an ISO timestamp with timezone");
    }
    if (this.tasks.size >= 32) throw new Error("Task capacity reached");
    const at = new Date(this.now()).toISOString();
    const task: Task = {
      taskId: crypto.randomUUID(), status: "working", createdAt: at, lastUpdatedAt: at,
      ttlMs: 3_600_000, pollIntervalMs: 5_000,
    };
    this.tasks.set(task.taskId, task);
    setTimeout(() => { void this.crawl(client, task, since); }, 0);
    return task;
  }

  cancel(task: Task): void {
    if (task.status === "working") {
      task.status = "cancelled";
      task.lastUpdatedAt = new Date(this.now()).toISOString();
    }
  }

  close(): void {
    for (const task of this.tasks.values()) this.cancel(task);
    this.tasks.clear();
  }

  private async crawl(client: RegistryClient, task: Task, since: string): Promise<void> {
    const cutoff = Date.parse(since);
    const deadline = this.now() + 120_000;
    const names = new Map<string, "added" | "changed" | "deprecated">();
    const cursors = new Set<string>();
    let cursor: string | undefined;
    let pagesFetched = 0;
    let bytes = 0;
    try {
      do {
        if (task.status !== "working") return;
        if (this.now() >= deadline || pagesFetched >= 1000) throw new Error("Snapshot crawl limit reached");
        const page = await client.search({ limit: 100, cursor, updatedSince: since });
        if (task.status !== "working") return;
        bytes += JSON.stringify(page).length;
        if (bytes > 8_000_000 || this.now() >= deadline) throw new Error("Snapshot size or time limit reached");
        pagesFetched++;
        for (const entry of page.servers) {
          const meta = officialMeta(entry);
          const updated = Date.parse(meta.updatedAt ?? "");
          const published = Date.parse(meta.publishedAt ?? "");
          if (!Number.isFinite(updated) || updated <= cutoff) continue;
          const category = meta.status === "deprecated" ? "deprecated" : published > cutoff ? "added" : "changed";
          const prior = names.get(entry.server.name);
          if (prior !== "deprecated") names.set(entry.server.name, category);
          if (names.size > 20_000) throw new Error("Snapshot entry limit reached");
        }
        cursor = page.metadata?.nextCursor || undefined;
        if (cursor && cursors.has(cursor)) throw new Error("Registry repeated a pagination cursor");
        if (cursor) cursors.add(cursor);
      } while (cursor);
      if (task.status !== "working") return;
      const byCategory = (category: string) => [...names].filter(([, value]) => value === category).map(([name]) => name).sort();
      const data = { pagesFetched, added: byCategory("added"), changed: byCategory("changed"), deprecated: byCategory("deprecated") };
      task.result = { resultType: "complete", content: [{ type: "text", text: JSON.stringify(data) }], structuredContent: data };
    } catch (error) {
      if (task.status !== "working") return;
      task.result = { resultType: "complete", content: [{ type: "text", text: error instanceof Error ? error.message : "Snapshot failed" }], isError: true };
    }
    task.status = "completed";
    task.lastUpdatedAt = new Date(this.now()).toISOString();
  }
}
