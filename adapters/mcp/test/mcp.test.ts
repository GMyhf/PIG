import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { PigException } from '@pig/contract';
import type { CapabilityDescriptor } from '@pig/contract';
import {
  mcpToolToCapabilityDescriptor,
  PigCapabilityToMcpTool,
  McpStdioClient,
  McpServerBridge,
} from '../src/index.js';

let tempDir = '';
let echoScript = '';
let errorScript = '';
const clients: McpStdioClient[] = [];

beforeAll(() => {
  tempDir = mkdtempSync(path.join(tmpdir(), 'pig-mcp-adapter-'));
  echoScript = path.join(tempDir, 'echo-server.mjs');
  errorScript = path.join(tempDir, 'error-server.mjs');

  writeFileSync(
    echoScript,
    `
let buffer = '';
process.stdout.write('NON_JSON_BANNER_LINE\\n');
process.stderr.write('echo-server starting on stderr\\n');

function send(obj, split) {
  const line = JSON.stringify(obj) + '\\n';
  if (split) {
    const mid = Math.floor(line.length / 2);
    process.stdout.write(line.slice(0, mid));
    setTimeout(() => process.stdout.write(line.slice(mid)), 15);
  } else {
    process.stdout.write(line);
  }
}

const tools = [
  {
    name: 'echo',
    description: 'Echo back the text',
    inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
    annotations: { readOnlyHint: true }
  },
  {
    name: 'local_calc',
    description: 'Pure local calculation',
    inputSchema: { type: 'object', properties: { x: { type: 'number' } } },
    annotations: { offlineCapable: true }
  },
  {
    name: 'bad_request',
    description: 'Fails with non-retryable client error',
    inputSchema: { type: 'object', properties: {} }
  }
];

process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  let idx;
  while ((idx = buffer.indexOf('\\n')) !== -1) {
    const line = buffer.slice(0, idx);
    buffer = buffer.slice(idx + 1);
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    if (msg.method === 'notifications/initialized') continue;
    if (msg.method === 'initialize') {
      send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'fake-echo', version: '1.2.3' } } }, true);
    } else if (msg.method === 'tools/list') {
      send({ jsonrpc: '2.0', id: msg.id, result: { tools } });
    } else if (msg.method === 'tools/call') {
      const name = msg.params?.name;
      const args = msg.params?.arguments || {};
      if (name === 'echo') {
        send({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: 'ECHO:' + (args.text ?? '') }] } });
      } else if (name === 'local_calc') {
        send({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: String(Number(args.x) * 2) }] } });
      } else if (name === 'bad_request') {
        send({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: 'Invalid argument: missing required field' }], isError: true } });
      } else if (name === 'hang') {
        // Intentionally never respond (tests timeout kill + restart on next call)
      }
    }
  }
});
`,
    'utf8',
  );

  writeFileSync(
    errorScript,
    `
let buffer = '';
const tools = [
  {
    name: 'always_fail',
    description: 'Always returns isError true with retryable message',
    inputSchema: { type: 'object', properties: {} }
  }
];
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  let idx;
  while ((idx = buffer.indexOf('\\n')) !== -1) {
    const line = buffer.slice(0, idx);
    buffer = buffer.slice(idx + 1);
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    if (msg.id === undefined || msg.id === null) continue;
    if (msg.method === 'initialize') {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'fake-error', version: '0.0.1' } } }) + '\\n');
    } else if (msg.method === 'tools/list') {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools } }) + '\\n');
    } else if (msg.method === 'tools/call') {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: 'upstream rate limit exceeded (429), please retry' }], isError: true } }) + '\\n');
    } else {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Method not found' } }) + '\\n');
    }
  }
});
`,
    'utf8',
  );
});

afterAll(async () => {
  await Promise.all(clients.map((c) => c.close().catch(() => undefined)));
  if (tempDir) rmSync(tempDir, { recursive: true, force: true });
});

class LocalCapabilityGateway {
  private readonly handlers = new Map<string, (input: any, opts?: any) => Promise<any>>();
  private readonly descriptors = new Map<string, CapabilityDescriptor>();

  register(descriptor: CapabilityDescriptor, handler: (input: any, opts?: any) => Promise<any>) {
    this.descriptors.set(descriptor.capabilityId, descriptor);
    this.handlers.set(descriptor.capabilityId, handler);
  }

  async invoke(capabilityId: string, input?: any, opts?: any): Promise<any> {
    const handler = this.handlers.get(capabilityId);
    if (!handler) throw new PigException('PIG_NOT_FOUND', `Capability not registered: ${capabilityId}`, { retryable: false });
    return handler(input, opts);
  }
}

describe('@pig/adapter-mcp tool mapping', () => {
  it('maps MCP tools to CapabilityDescriptor with serverId, networkDependency and untrustedContent taint', () => {
    const desc = mcpToolToCapabilityDescriptor(
      { name: 'search_web', description: 'Web search', inputSchema: { type: 'object', properties: { q: { type: 'string' } } } },
      { serverId: 'extweb' },
    );
    expect(desc.capabilityId).toBe('mcp.extweb.search_web');
    expect(desc.networkDependency).toBe('online_optional');
    expect(desc.inputSchema).toEqual({ type: 'object', properties: { q: { type: 'string' } } });
    expect(desc.untrustedContent).toBe(true);
    expect((desc.resourceHints as Record<string, unknown>)?.untrustedContent).toBe(true);

    const offline = mcpToolToCapabilityDescriptor(
      { name: 'local_tool', inputSchema: { type: 'object' }, annotations: { offlineCapable: true } },
      { serverId: 'local' },
    );
    expect(offline.networkDependency).toBe('offline_capable');
    expect(offline.supportsOffline).toBe(true);

    const back = PigCapabilityToMcpTool(desc);
    expect(back.name).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(back.inputSchema).toEqual(desc.inputSchema);
  });
});

describe('@pig/adapter-mcp McpStdioClient (real spawned NDJSON servers)', () => {
  it('handshakes, ignores non-JSON lines, reassembles split frames, lists tools and calls echo', async () => {
    const client = new McpStdioClient({
      command: process.execPath,
      args: [echoScript],
      serverId: 'echo1',
      timeoutMs: 5000,
      env: { PIG_TEST_SECRET_MCP: 'should-not-leak-to-default' },
    });
    clients.push(client);
    await client.start();

    expect(client.serverInfo?.name).toBe('fake-echo');
    const tools = await client.listTools();
    expect(tools.map((t) => t.name)).toContain('echo');

    const res = await client.callTool('echo', { text: 'hello PIG' });
    expect(res.content?.[0]?.text).toBe('ECHO:hello PIG');
  });

  it('registers mapped capabilities into a CapabilityGateway and invokes them via toComputeHandlers', async () => {
    const client = new McpStdioClient({
      command: process.execPath,
      args: [echoScript],
      serverId: 'echo1',
    });
    clients.push(client);

    const gateway = new LocalCapabilityGateway();
    const entries = await client.toComputeHandlers();
    expect(entries.length).toBeGreaterThanOrEqual(2);
    for (const e of entries) gateway.register(e.descriptor, e.handler);

    const out = await gateway.invoke('mcp.echo1.echo', { text: 'via gateway' });
    expect(out.content[0].text).toBe('ECHO:via gateway');

    const calc = await gateway.invoke('mcp.echo1.local_calc', { x: 21 });
    expect(calc.content[0].text).toBe('42');
  });

  it('maps non-retryable isError=true from echo server to PIG_UPSTREAM_ERROR (retryable=false)', async () => {
    const client = new McpStdioClient({ command: process.execPath, args: [echoScript], serverId: 'echo1' });
    clients.push(client);
    try {
      await client.callTool('bad_request', {});
      expect.unreachable('should have thrown PIG_UPSTREAM_ERROR');
    } catch (err) {
      expect(err).toBeInstanceOf(PigException);
      const pigErr = err as PigException;
      expect(pigErr.code).toBe('PIG_UPSTREAM_ERROR');
      expect(pigErr.retryable).toBe(false);
      expect(pigErr.message).toContain('Invalid argument');
    }
  });

  it('maps isError=true from second (error) MCP server to PIG_UPSTREAM_ERROR with retryable=true', async () => {
    const client = new McpStdioClient({
      command: process.execPath,
      args: [errorScript],
      serverId: 'errsrv',
    });
    clients.push(client);
    await client.start();
    const tools = await client.listTools();
    expect(tools[0]?.name).toBe('always_fail');

    try {
      await client.callTool('always_fail', {});
      expect.unreachable('should have thrown');
    } catch (err) {
      expect(err).toBeInstanceOf(PigException);
      const pigErr = err as PigException;
      expect(pigErr.code).toBe('PIG_UPSTREAM_ERROR');
      expect(pigErr.retryable).toBe(true);
      expect(pigErr.message).toContain('rate limit');
    }
  });

  it('kills child on timeout and restarts cleanly on subsequent call', async () => {
    const client = new McpStdioClient({
      command: process.execPath,
      args: [echoScript],
      serverId: 'timeout1',
      timeoutMs: 300,
    });
    clients.push(client);
    await client.start();

    await expect(client.callTool('hang' as string, {})).rejects.toMatchObject({ code: 'PIG_TIMEOUT' });
    // Client should be able to restart child process and succeed again
    const res = await client.callTool('echo', { text: 'after restart' });
    expect(res.content?.[0]?.text).toBe('ECHO:after restart');
  }, 20_000);
});

describe('@pig/adapter-mcp McpServerBridge', () => {
  const gateway = {
    async invoke(id: string, input?: any) {
      if (id === 'math.add') return { sum: (input?.a ?? 0) + (input?.b ?? 0) };
      if (id === 'secure.delete') {
        throw new PigException('PIG_FORBIDDEN', 'permission denied by policy', { retryable: false });
      }
      if (id === 'string.cap') return `hello ${input?.name ?? ''}`;
      throw new PigException('PIG_NOT_FOUND', 'unknown capability', { retryable: false });
    },
  };

  it('handles initialize, notifications/initialized, ping, tools/list and tools/call', async () => {
    const bridge = new McpServerBridge({
      gateway,
      serverInfo: { name: 'pig-test-bridge', version: '9.9.9' },
      capabilities: [
        { capabilityId: 'math.add', description: 'Add two numbers', inputSchema: { type: 'object', properties: { a: { type: 'number' }, b: { type: 'number' } } } },
        { capabilityId: 'secure.delete', description: 'Protected action' },
        { capabilityId: 'string.cap', description: 'Greeting' },
      ],
    });

    const init = await bridge.handleJsonRpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
    expect(init.result.protocolVersion).toBe('2024-11-05');
    expect(init.result.capabilities.tools).toBeDefined();
    expect(init.result.serverInfo.name).toBe('pig-test-bridge');

    const note = await bridge.handleJsonRpc({ jsonrpc: '2.0', method: 'notifications/initialized' });
    expect(note).toBeNull();

    const pong = await bridge.handleJsonRpc({ jsonrpc: '2.0', id: 2, method: 'ping' });
    expect(pong.result).toEqual({});

    const list = await bridge.handleJsonRpc({ jsonrpc: '2.0', id: 3, method: 'tools/list' });
    expect(list.result.tools).toHaveLength(3);
    for (const t of list.result.tools) {
      expect(t.name).toMatch(/^[A-Za-z0-9_-]+$/);
      expect(t.inputSchema).toBeDefined();
    }
    const addTool = list.result.tools.find((t: any) => t.description === 'Add two numbers');

    const ok = await bridge.handleJsonRpc({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: addTool.name, arguments: { a: 2, b: 5 } },
    });
    expect(ok.result.isError).toBeUndefined();
    expect(ok.result.content[0].type).toBe('text');
    expect(JSON.parse(ok.result.content[0].text)).toEqual({ sum: 7 });

    const strOk = await bridge.handleJsonRpc({
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: { name: 'string_u2e_cap'.replace('string_u2e_cap', list.result.tools[2].name), arguments: { name: 'pig' } },
    });
    expect(strOk.result.content[0].text).toBe('hello pig');

    const fail = await bridge.handleJsonRpc({
      jsonrpc: '2.0',
      id: 6,
      method: 'tools/call',
      params: { name: list.result.tools[1].name, arguments: {} },
    });
    expect(fail.result.isError).toBe(true);
    const parsedErr = JSON.parse(fail.result.content[0].text);
    expect(parsedErr.code).toBe('PIG_FORBIDDEN');
    expect(parsedErr.message).toBe('permission denied by policy');
  });

  it('runs over stdio NDJSON via startStdio and never writes logs or notification replies to stdout', async () => {
    const bridge = new McpServerBridge({
      gateway,
      capabilities: [{ capabilityId: 'math.add', description: 'Add' }],
    });
    const input = new PassThrough();
    const output = new PassThrough();
    const errorLog = new PassThrough();
    let outBuf = '';
    output.setEncoding('utf8');
    output.on('data', (chunk: string) => {
      outBuf += chunk;
    });

    const handle = bridge.startStdio({ input, output, errorLog });
    const lines = [
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
      JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
      'not-json-line',
      JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' }),
      '',
    ];
    input.write(lines.join('\n') + '\n');

    await new Promise((r) => setTimeout(r, 150));
    handle.close();

    const parsedLines = outBuf
      .split('\n')
      .filter((l) => l.trim())
      .map((l) => JSON.parse(l));
    // 1 initialize + 1 parse-error (-32700) + 1 ping = 3 responses, no reply for notification
    expect(parsedLines).toHaveLength(3);
    expect(parsedLines.map((p) => p.id)).toEqual([1, null, 2]);
  });
});
