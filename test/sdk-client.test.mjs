import { test } from 'node:test';
import { resolve } from 'node:path';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { createTaskSessionFromClient, resultFromTaskOutcome } from '@modelcontextprotocol/ext-tasks/client';

test('official SDK discovers, completes and cancels snapshot tasks', { timeout: 20_000 }, async () => {
  const extension = 'io.modelcontextprotocol/tasks';
  const clientInfo = { name: 'registry-snapshot-sdk-probe', version: '1.0.0' };
  const clientCapabilities = { extensions: { [extension]: {} } };
  const requests = [];
  let block = false;
  let unblock;
  let started;
  const gate = new Promise((resolve) => { unblock = resolve; });
  const blockedRequest = new Promise((resolve) => { started = resolve; });
  const registry = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    requests.push(url.pathname + url.search);
    if (block) { started(); await gate; }
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ servers: [{
      server: { name: 'test.example/added', version: '1.0.0' },
      _meta: { 'io.modelcontextprotocol.registry/official': {
        isLatest: true, status: 'active', publishedAt: '2026-11-10T00:00:00Z', updatedAt: '2026-11-10T00:00:00Z',
      } },
    }], metadata: { count: 1 } }));
  });
  registry.listen(0, '127.0.0.1');
  await once(registry, 'listening');
  const origin = `http://127.0.0.1:${registry.address().port}`;
  const guard = 'data:text/javascript,' + encodeURIComponent(`
    const fetch = globalThis.fetch;
    globalThis.fetch = (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input);
      if (url.origin !== process.env.REGISTRY_BASE_URL) throw new Error('Loopback fixture only');
      return fetch(input, { ...init, redirect: 'error' });
    };
  `);
  const client = new Client(clientInfo, { capabilities: clientCapabilities,
    versionNegotiation: { mode: { pin: '2026-07-28' } },
  });
  const transport = new StdioClientTransport({ command: process.execPath,
    args: ['--import', guard, resolve(process.env.MCP_STDIO_ENTRY ?? 'dist/stdio.js')],
    env: { REGISTRY_BASE_URL: origin }, stderr: 'pipe',
  });
  const signal = AbortSignal.timeout(15_000);
  let session;
  try {
    await client.connect(transport, { signal });
    assert.equal(client.getProtocolEra(), 'modern');
    assert.deepEqual(client.getServerCapabilities().extensions[extension], {});
    console.log('PASS pinned modern SDK discovery');
    // Keep extension results out of the base SDK's core-only decoder. Numeric
    // IDs belong to Client; this coordinator owns a distinct string namespace.
    let sequence = 0;
    const pending = new Map();
    const sdkMessage = transport.onmessage;
    transport.onmessage = (message) => {
      const waiter = pending.get(message.id);
      if (!waiter) return sdkMessage?.(message);
      waiter(message);
    };
    session = createTaskSessionFromClient(client, {
      endpointId: 'registry-snapshot-fixture',
      v2RequestFraming: { protocolVersion: '2026-07-28', clientInfo, clientCapabilities },
      rawDispatch: (request, options = {}) => new Promise((resolve, reject) => {
        const id = `tasks-probe-${++sequence}`;
        const cleanup = () => { clearTimeout(timer); pending.delete(id); options.signal?.removeEventListener('abort', abort); };
        const abort = () => { cleanup(); reject(options.signal.reason); };
        const timer = setTimeout(() => { cleanup(); reject(new Error('Raw dispatch deadline')); }, 3000);
        pending.set(id, (message) => { cleanup(); resolve(message.error
          ? { kind: 'error', error: message.error } : { kind: 'result', result: message.result }); });
        if (options.signal?.aborted) return abort();
        options.signal?.addEventListener('abort', abort, { once: true });
        transport.send({ ...request, jsonrpc: '2.0', id }).catch((error) => { cleanup(); reject(error); });
      }),
    });
    const execution = await session.callTool('registry_snapshot', { since: '2026-11-01T00:00:00Z' }, { signal });
    assert.equal(execution.kind, 'task');
    const settled = await execution.settle({ signal });
    const result = resultFromTaskOutcome(settled.outcome);
    assert.deepEqual(result.structuredContent.added, ['test.example/added']);
    assert.equal(result.structuredContent.pagesFetched, 1);
    assert.equal(requests.length, 1);
    console.log('PASS official Tasks requester receives handle, polls and decodes completed snapshot');
    block = true;
    const cancelled = await session.callTool('registry_snapshot', { since: '2026-11-01T00:00:00Z' }, { signal });
    await blockedRequest;
    await cancelled.cancel(signal);
    const cancelledOutcome = await cancelled.result();
    assert.throws(() => resultFromTaskOutcome(cancelledOutcome), /cancel/i);
    console.log('PASS official Tasks requester cancels active snapshot');
  } finally {
    unblock();
    await session?.close();
    await client.close();
    registry.closeAllConnections();
    registry.close();
  }

});
