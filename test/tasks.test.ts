import { test } from "node:test";
import assert from "node:assert/strict";
import { SnapshotTasks } from "../src/tasks.js";
import { RegistryClient } from "../src/registry.js";
import { handleMessage } from "../src/jsonrpc.js";

const since = "2026-11-01T00:00:00Z";
const client = new RegistryClient("https://registry.test", async () => new Response(JSON.stringify({ servers: [] })));

test("legacy request metadata preserves legacy response shape", async () => {
  const store = new SnapshotTasks();
  for (const metadata of [{ progressToken: "legacy-progress" }, { "example.com/trace": "trace-1" }]) {
    const message = { jsonrpc: "2.0", id: 1, method: "tools/call", params: {
      name: "registry_search_servers", arguments: {}, _meta: metadata,
    } };
    const baseline = await handleMessage(client, message);
    assert.ok(baseline && "result" in baseline);
    assert.deepEqual(await handleMessage(client, message, store), baseline);
  }
  store.close();
});

test("task expiry removes the handle and prevents scheduled work", async () => {
  let now = Date.parse(since);
  let calls = 0;
  const store = new SnapshotTasks(() => now);
  const registry = new RegistryClient("https://registry.test", async () => {
    calls++;
    return new Response(JSON.stringify({ servers: [] }));
  });
  const task = store.create(registry, since);
  assert.equal(store.get(task.taskId), task);
  now += task.ttlMs;
  assert.equal(store.get(task.taskId), undefined);
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(calls, 0);
});

test("capacity is bounded and close cancels active work", () => {
  const store = new SnapshotTasks();
  try {
    const tasks = Array.from({ length: 32 }, () => store.create(client, since));
    assert.equal(new Set(tasks.map((task) => task.taskId)).size, 32);
    assert.throws(() => store.create(client, since), /capacity/);
    store.close();
    assert.ok(tasks.every((task) => task.status === "cancelled"));
    assert.equal(store.get(tasks[0].taskId), undefined);
  } finally {
    store.close();
  }
});

test("invalid timestamps cannot allocate tasks", () => {
  const store = new SnapshotTasks();
  for (const value of [null, "", "2026-11-01", "nonsense", "2026-11-01T00:00:00"]) {
    assert.throws(() => store.create(client, value), /timestamp/);
  }
  store.close();
});

test("modern discovery is enabled only with the stdio task store", async () => {
  const message = { jsonrpc: "2.0", id: 1, method: "server/discover", params: { _meta: {
    "io.modelcontextprotocol/protocolVersion": "2026-07-28",
    "io.modelcontextprotocol/clientCapabilities": {},
  } } };
  const disabled = await handleMessage(client, message);
  assert.ok(disabled && "error" in disabled && disabled.error.code === -32601);
  const enabled = await handleMessage(client, message, new SnapshotTasks());
  assert.ok(enabled && "result" in enabled);
  assert.deepEqual((enabled.result as { supportedVersions: string[] }).supportedVersions, ["2026-07-28"]);
});

test("unsupported modern protocol returns the version negotiation error", async () => {
  const response = await handleMessage(client, {
    jsonrpc: "2.0", id: 1, method: "server/discover", params: { _meta: {
      "io.modelcontextprotocol/protocolVersion": "2099-01-01",
      "io.modelcontextprotocol/clientCapabilities": {},
    } },
  }, new SnapshotTasks());
  assert.ok(response && "error" in response);
  assert.equal(response.error.code, -32022);
});

test("registry rejects oversized advertised bodies before reading", async () => {
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({ cancel() { cancelled = true; } });
  const registry = new RegistryClient("https://registry.test", async () => new Response(body, {
    headers: { "content-length": "1000001" },
  }));
  await assert.rejects(registry.search(), /byte limit/);
  assert.equal(cancelled, true);
});

test("registry counts streamed bytes even without content-length", async () => {
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array(600_000));
      controller.enqueue(new Uint8Array(600_000));
    },
    cancel() { cancelled = true; },
  });
  const registry = new RegistryClient("https://registry.test", async () => new Response(body));
  await assert.rejects(registry.search(), /byte limit/);
  assert.equal(cancelled, true);
});
