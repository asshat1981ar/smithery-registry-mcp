import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

const entry = resolve(process.env.MCP_STDIO_ENTRY ?? 'dist/stdio.js');
const version = '2026-07-28';
const extension = 'io.modelcontextprotocol/tasks';
const capabilityKey = 'io.modelcontextprotocol/clientCapabilities';
const versionKey = 'io.modelcontextprotocol/protocolVersion';
const snapshot = { name: 'registry_snapshot', arguments: { since: '2026-11-01T00:00:00Z' } };
const legacyTools = [
  'registry_get_server', 'registry_install_config', 'registry_list_versions', 'registry_search_servers',
  'smithery_create_connection_url', 'smithery_get_server', 'smithery_health_check', 'smithery_search_servers',
];
const result = (frame) => {
  assert.ok(!frame.error, JSON.stringify(frame.error));
  assert.ok(Object.hasOwn(frame, 'result'), 'missing JSON-RPC result');
  return frame.result;
};
const missingCapability = (frame) => {
  assert.equal(frame.error?.code, -32021);
  assert.deepEqual(frame.error.data?.requiredCapabilities?.extensions?.[extension], {});
};

function registryEntry(name, publishedAt, updatedAt, status = 'active') {
  return {
    server: { name, version: '1.0.0' },
    _meta: { 'io.modelcontextprotocol.registry/official': { isLatest: true, publishedAt, updatedAt, status } },
  };
}

const before = '2026-10-20T00:00:00Z';
const after = '2026-11-10T00:00:00Z';
const added = registryEntry('test.example/added', after, after);
const changed = registryEntry('test.example/changed', before, after);
const deprecated = registryEntry('test.example/deprecated', before, after, 'deprecated');

async function start(t, { block = false, fail = false, repeatCursor = false } = {}) {
  const requests = [];
  let unblock;
  const gate = new Promise((resolve) => { unblock = resolve; });
  let firstPage;
  const firstPageStarted = new Promise((resolve) => { firstPage = resolve; });
  const http = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    requests.push(url);
    res.setHeader('content-type', 'application/json');
    if (url.pathname !== '/v0/servers') {
      res.writeHead(404).end('{}');
      return;
    }
    if (url.searchParams.has('search')) {
      res.end(JSON.stringify({ servers: [added], metadata: { count: 1 } }));
      return;
    }
    if (url.searchParams.get('cursor') === 'page-2') {
      const metadata = repeatCursor ? { count: 1, nextCursor: 'page-2' } : { count: 1 };
      res.end(JSON.stringify({ servers: [deprecated], metadata }));
      return;
    }
    firstPage();
    if (block) await gate;
    if (fail) {
      res.writeHead(503).end('{}');
      return;
    }
    res.end(JSON.stringify({ servers: [added, changed], metadata: { count: 2, nextCursor: 'page-2' } }));
  });
  t.after(() => {
    unblock();
    http.close();
    http.closeAllConnections();
  });
  http.listen(0, '127.0.0.1');
  await once(http, 'listening');

  const loopbackFetch = `
    const fetch = globalThis.fetch;
    globalThis.fetch = (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input);
      if (url.origin !== process.env.REGISTRY_BASE_URL) throw new Error('Acceptance fixture requires loopback fetch');
      return fetch(input, { ...init, redirect: 'error' });
    };`;
  const preload = 'data:text/javascript,' + encodeURIComponent(loopbackFetch);
  const child = spawn(process.execPath, ['--import', preload, entry], {
    env: { PATH: process.env.PATH, REGISTRY_BASE_URL: `http://127.0.0.1:${http.address().port}` },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', (line) => { stderr = (stderr + line).slice(-4000); });
  child.stdin.on('error', () => {});
  const pending = new Map();
  const stdout = createInterface({ input: child.stdout });
  let badOutput;
  stdout.on('line', (line) => {
    try {
      const frame = JSON.parse(line);
      assert.equal(frame.jsonrpc, '2.0');
      assert.ok(pending.has(frame.id), 'unexpected response ID or unsolicited frame');
      pending.get(frame.id).resolve(frame);
    } catch (error) {
      badOutput = error;
      for (const item of pending.values()) item.reject(error);
    }
  });
  child.on('error', (error) => {
    for (const item of pending.values()) item.reject(error);
  });
  child.on('exit', (code, signal) => {
    for (const item of pending.values()) item.reject(new Error(`stdio exited (${code ?? signal}): ${stderr}`));
  });
  t.after(() => {
    stdout.close();
    child.kill();
  });
  let sequence = 0;

  function rpc(method, params = {}, extra = {}) {
    if (badOutput) return Promise.reject(badOutput);
    const id = ++sequence;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`Timed out waiting for ${method}: ${stderr}`));
      }, 1600);
      const finish = (callback) => (value) => {
        clearTimeout(timer);
        pending.delete(id);
        callback(value);
      };
      pending.set(id, { resolve: finish(resolve), reject: finish(reject) });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params, ...extra }) + '\n');
    });
  }

  const modern = (method, params = {}, optedIn = true) => rpc(method, {
    ...params,
    _meta: { [versionKey]: version, [capabilityKey]: optedIn ? { extensions: { [extension]: {} } } : {} },
  });
  const notify = (method) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method }) + '\n');
  return { rpc, modern, notify, requests, firstPageStarted, unblock };
}

async function initializeLegacy(server) {
  const initialize = result(await server.rpc('initialize', {
    protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'snapshot-acceptance', version: '1' },
  }));
  assert.equal(initialize.protocolVersion, '2025-11-25');
  server.notify('notifications/initialized');
}

async function newTask(server) {
  const value = result(await server.modern('tools/call', snapshot));
  assert.equal(value.resultType, 'task');
  assert.equal(value.status, 'working');
  assert.equal(typeof value.taskId, 'string');
  assert.ok(value.taskId.length > 0);
  assert.ok(Number.isFinite(Date.parse(value.createdAt)));
  assert.ok(Date.parse(value.lastUpdatedAt) >= Date.parse(value.createdAt));
  assert.ok(Number.isSafeInteger(value.ttlMs) && value.ttlMs > 0);
  assert.ok(Number.isSafeInteger(value.pollIntervalMs) && value.pollIntervalMs > 0);
  return value.taskId;
}

async function terminal(server, taskId) {
  for (let attempt = 0; attempt < 45; attempt++) {
    const state = result(await server.modern('tasks/get', { taskId }));
    assert.equal(state.resultType, 'complete');
    assert.equal(state.taskId, taskId);
    if (state.status !== 'working') return state;
    await delay(20);
  }
  assert.fail('task remained working after bounded fixture polling');
}

test('legacy stdio negotiates and lists the existing tools', { timeout: 2500 }, async (t) => {
  const s = await start(t);
  await initializeLegacy(s);
  const names = result(await s.rpc('tools/list')).tools.map((tool) => tool.name);
  for (const name of legacyTools) assert.ok(names.includes(name), name);
});

test('legacy stdio performs a normal registry search over the mock', { timeout: 2500 }, async (t) => {
  const s = await start(t);
  await initializeLegacy(s);
  const found = result(await s.rpc('tools/call', { name: 'registry_search_servers', arguments: { query: 'test.example' }, _meta: { progressToken: 'search-1' } }));
  assert.equal(found.structuredContent.count, 1);
  assert.equal(Object.hasOwn(found, 'resultType'), false);
  assert.equal(s.requests[0]?.searchParams.get('search'), 'test.example');
});

test('pilot advertises Tasks through modern discovery', { timeout: 2500 }, async (t) => {
  const s = await start(t);
  const discovery = result(await s.modern('server/discover', {}, false));
  assert.deepEqual(discovery.supportedVersions, [version]);
  assert.ok(Object.hasOwn(discovery.capabilities.extensions, extension));
  const listing = result(await s.modern('tools/list'));
  assert.ok(listing.tools.some((item) => item.name === snapshot.name));
  assert.equal(listing.ttlMs, 3_600_000);
  assert.equal(listing.cacheScope, 'public');
});

test('pilot requires capability on each snapshot and task request', { timeout: 3000 }, async (t) => {
  const s = await start(t, { block: true });
  missingCapability(await s.modern('tools/call', snapshot, false));
  assert.equal(s.requests.length, 0);
  const taskId = await newTask(s);
  await s.firstPageStarted;
  missingCapability(await s.modern('tools/call', snapshot, false));
  for (const [method, params] of [
    ['tasks/get', { taskId }], ['tasks/update', { taskId, inputResponses: {} }], ['tasks/cancel', { taskId }],
  ]) {
    missingCapability(await s.modern(method, params, false));
  }
  assert.equal(s.requests.length, 1);
  assert.equal(result(await s.modern('tasks/get', { taskId })).status, 'working');
});

test('pilot rejects missing modern metadata fields and ignores misplaced protocol version', { timeout: 3000 }, async (t) => {
  const s = await start(t);
  result(await s.modern('server/discover', {}, false));
  assert.equal((await s.rpc('tools/list', { _meta: { [versionKey]: version } })).error?.code, -32602);
  const misplaced = await s.rpc('tools/list', { _meta: { [capabilityKey]: {} } }, {
    _meta: { [versionKey]: version },
  });
  assert.equal(misplaced.error?.code, -32602);
});

test('pilot registers the handle before reply and completes two cursor pages', { timeout: 3500 }, async (t) => {
  const s = await start(t, { block: true });
  const taskId = await newTask(s);
  const initial = result(await s.modern('tasks/get', { taskId }));
  assert.equal(initial.resultType, 'complete');
  assert.equal(initial.taskId, taskId);
  assert.equal(initial.status, 'working');
  s.unblock();
  const finished = await terminal(s, taskId);
  assert.equal(finished.status, 'completed');
  assert.equal(finished.result.resultType, 'complete');
  assert.ok(Array.isArray(finished.result.content));
  assert.notEqual(finished.result.isError, true);
  const data = finished.result.structuredContent;
  assert.equal(data.pagesFetched, 2);
  assert.deepEqual(data.added, ['test.example/added']);
  assert.deepEqual(data.changed, ['test.example/changed']);
  assert.deepEqual(data.deprecated, ['test.example/deprecated']);
  assert.deepEqual(s.requests.map((req) => req.searchParams.get('cursor')), [null, 'page-2']);
  const repeated = result(await s.modern('tasks/get', { taskId }));
  assert.deepEqual(repeated.result, finished.result);
  assert.equal(s.requests.length, 2);
});

test('pilot keeps synchronous tools responsive while the first page is blocked', { timeout: 3500 }, async (t) => {
  const s = await start(t, { block: true });
  const taskId = await newTask(s);
  await s.firstPageStarted;
  assert.ok(result(await s.modern('ping')));
  const lookup = result(await s.modern('tools/call', { name: 'registry_search_servers', arguments: { query: 'test.example' } }));
  assert.equal(lookup.structuredContent.count, 1);
  assert.notEqual(lookup.resultType, 'task');
  assert.equal(result(await s.modern('tasks/get', { taskId })).status, 'working');
});

test('pilot acknowledges cancellation with the standard empty result', { timeout: 3200 }, async (t) => {
  const s = await start(t, { block: true });
  const taskId = await newTask(s);
  const ack = result(await s.modern('tasks/cancel', { taskId }));
  assert.equal(ack.resultType, 'complete');
  assert.deepEqual(Object.keys(ack).filter((key) => key !== '_meta'), ['resultType']);
});

test('pilot product guarantee cancels before starting the next page', { timeout: 3500 }, async (t) => {
  const s = await start(t, { block: true });
  const taskId = await newTask(s);
  await s.firstPageStarted;
  result(await s.modern('tasks/cancel', { taskId }));
  s.unblock();
  assert.equal((await terminal(s, taskId)).status, 'cancelled');
  assert.ok(s.requests.every((req) => !req.searchParams.has('cursor')));
});

test('pilot reports unknown handles and acknowledges an empty update for a known handle', { timeout: 3200 }, async (t) => {
  const s = await start(t, { block: true });
  const unknown = { taskId: '00000000-0000-4000-8000-000000000000' };
  assert.equal((await s.modern('tasks/get', unknown)).error?.code, -32602);
  const taskId = await newTask(s);
  const ack = result(await s.modern('tasks/update', { taskId, inputResponses: {} }));
  assert.equal(ack.resultType, 'complete');
  assert.equal(result(await s.modern('tasks/get', { taskId })).status, 'working');
});

test('pilot returns an upstream tool error as a completed result', { timeout: 3500 }, async (t) => {
  const s = await start(t, { fail: true });
  const taskId = await newTask(s);
  const finished = await terminal(s, taskId);
  assert.equal(finished.status, 'completed');
  assert.equal(finished.result.isError, true);
  assert.equal(finished.result.resultType, 'complete');
  assert.equal(finished.error, undefined);
});

test('pilot product guarantee stops on a repeated cursor', { timeout: 3500 }, async (t) => {
  const s = await start(t, { repeatCursor: true });
  const taskId = await newTask(s);
  const finished = await terminal(s, taskId);
  assert.equal(finished.status, 'completed');
  assert.equal(finished.result.isError, true);
  assert.deepEqual(s.requests.map((req) => req.searchParams.get('cursor')), [null, 'page-2']);
});
