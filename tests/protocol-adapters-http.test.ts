import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NodeRuntime } from '@pig/runtime';
import { encodeCapabilityIdToToolName } from '@pig/adapter-mcp';

let rt: NodeRuntime | undefined;
const dirs: string[] = [];
afterEach(async () => {
  try { await rt?.stop(); } catch { /* ignore */ }
  rt = undefined;
  while (dirs.length) {
    try { fs.rmSync(dirs.pop()!, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe('HTTP exposure of MCP / A2A / AG-UI adapters on NodeRuntime HTTP server', () => {
  it('serves JSON-RPC MCP initialize/tools/list/tools/call and A2A tasks/get, plus AG-UI SSE stream', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-proto-http-'));
    dirs.push(dir);
    rt = new NodeRuntime({ dataDir: dir });
    await rt.start();
    const srv = await rt.startHttpServer(0, '127.0.0.1');
    const base = srv.url;

    // Register a simple capability on runtime to expose via MCP
    rt.capabilities.register({
      capabilityId: 'test.mcp.add',
      nodeId: rt.nodeId,
      riskClass: 'read_only',
      description: 'Add two integers',
      inputSchema: { type: 'object', properties: { a: { type: 'number' }, b: { type: 'number' } } },
      handler: async (input: any) => ({ sum: Number(input.a) + Number(input.b) }),
    });

    // 1. MCP JSON-RPC over HTTP
    const initRes = await (await fetch(`${base}/mcp`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
    })).json() as any;
    expect(initRes.jsonrpc).toBe('2.0');
    expect(initRes.id).toBe(1);
    expect(initRes.result?.serverInfo?.name || initRes.result?.capabilities).toBeTruthy();

    // Default /mcp excludes test_fixture capabilities; explicit includeTestFixtures=true opts in.
    const defaultListRes = await (await fetch(`${base}/mcp`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 20, method: 'tools/list', params: {} }),
    })).json() as any;
    const toolName = encodeCapabilityIdToToolName('test.mcp.add');
    expect((defaultListRes.result?.tools || []).some((t: any) => t.name === toolName)).toBe(false);

    const listRes = await (await fetch(`${base}/mcp?includeTestFixtures=true`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
    })).json() as any;
    const tools: any[] = listRes.result?.tools || [];
    expect(tools.length).toBeGreaterThan(0);
    const addTool = tools.find((t) => t.name === toolName);
    expect(addTool).toBeTruthy();
    expect(addTool.inputSchema?.properties?.a?.type).toBe('number');

    const callRes = await (await fetch(`${base}/mcp?includeTestFixtures=true`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: toolName, arguments: { a: 3, b: 4 } } }),
    })).json() as any;
    expect(callRes.result?.isError).toBeFalsy();
    expect(String(callRes.result?.content?.[0]?.text || '')).toContain('7');

    // 2. A2A JSON-RPC over HTTP tasks/get for a completed task
    const tResp = await (await fetch(`${base}/v1/tasks`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        goal: 'a2a test task', run: 'sync',
        dag: [{ stepId: 's1', kind: 'transform', transform: 'json.stringify', input: { hello: 'a2a' } }],
      }),
    })).json() as any;
    const taskId = tResp.taskId;
    expect(taskId).toBeTruthy();

    const a2aRes = await (await fetch(`${base}/a2a`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 'a2a-1', method: 'tasks/get', params: { id: taskId } }),
    })).json() as any;
    expect(a2aRes.jsonrpc).toBe('2.0');
    expect(a2aRes.result?.id).toBe(taskId);
    expect(a2aRes.result?.status).toBeTruthy();

    // 3. AG-UI SSE stream endpoint emits ag-ui framed events
    const slowTaskId = rt.workflow.createTask({
      goal: 'agui sse task',
      dag: [{
        stepId: 'slow', kind: 'capability', capabilityId: 'test.mcp.add',
        input: async () => { await new Promise(r => setTimeout(r, 350)); return { a: 1, b: 2 }; },
      }] as any,
    });
    const ac = new AbortController();
    const ssePromise = (async () => {
      let buf = '';
      try {
        const r = await fetch(`${base}/v1/ag-ui/stream/${slowTaskId}`, { signal: ac.signal });
        const reader = r.body!.getReader();
        const dec = new TextDecoder();
        while (buf.length < 2000) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
        }
      } catch { /* abort expected */ }
      return buf;
    })();
    await new Promise(r => setTimeout(r, 80));
    await rt.workflow.executeTask(slowTaskId, {});
    await new Promise(r => setTimeout(r, 450));
    ac.abort();
    const sseText = await ssePromise;
    expect(sseText).toContain('ag-ui');
    expect(sseText.includes('RUN_STARTED') || sseText.includes('CUSTOM') || sseText.includes('RUN_FINISHED')).toBe(true);
  }, 60000);
});
