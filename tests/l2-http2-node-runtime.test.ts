import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NodeRuntime } from '@pig/runtime';
import { H2RpcClient } from '@pig/protocol';

let rtA: NodeRuntime | undefined;
let rtB: NodeRuntime | undefined;
let client: H2RpcClient | undefined;
const dirs: string[] = [];
afterEach(async () => {
  try { client?.close(); } catch { /* ignore */ }
  client = undefined;
  try { await rtA?.stop(); } catch { /* ignore */ }
  try { await rtB?.stop(); } catch { /* ignore */ }
  rtA = rtB = undefined;
  while (dirs.length) { try { fs.rmSync(dirs.pop()!, { recursive: true, force: true }); } catch { /* ignore */ } }
});

describe('NodeRuntime L2 HTTP/2 cross-node RPC transport (real node:http2) over Gateway with Once permit & inline size limit', () => {
  it('invokes remote capabilities over h2c, enforces policy Once ticket, rejects >256KB inline, and closes cleanly', async () => {
    const dirA = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-l2-a-'));
    const dirB = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-l2-b-'));
    dirs.push(dirA, dirB);
    rtA = new NodeRuntime({ dataDir: dirA, nodeId: 'node_L2_A' });
    rtB = new NodeRuntime({ dataDir: dirB, nodeId: 'node_L2_B' });
    await rtA.start();
    await rtB.start();

    rtB.capabilities.register({
      capabilityId: 'l2.math.square', nodeId: rtB.nodeId, riskClass: 'read_only',
      handler: async (i: any) => ({ squared: Number(i.n) ** 2, computedByNode: 'node_L2_B' }),
    });
    const sideLog = path.join(dirB, 'l2-writes.txt');
    rtB.capabilities.register({
      capabilityId: 'l2.secure.write', nodeId: rtB.nodeId, riskClass: 'irreversible',
      handler: async (i: any) => { fs.appendFileSync(sideLog, JSON.stringify(i) + '\n'); return { wrote: true }; },
    });

    const l2Info = await rtB.startL2RpcServer(0, '127.0.0.1');
    expect(l2Info.url.startsWith('http://')).toBe(true);
    client = new H2RpcClient(l2Info.url, { nodeId: 'node_L2_A' });

    const health = await client.rpc<any>('health', {});
    expect(health).toMatchObject({ ok: true, nodeId: 'node_L2_B', l2: 'http2-h2c' });

    // Direct capability shorthand over HTTP/2
    const sq = await client.rpc<any>('l2.math.square', { n: 13 });
    expect(sq).toEqual({ squared: 169, computedByNode: 'node_L2_B' });

    // High-risk capability over L2 -> require_approval PIG_FORBIDDEN
    const input = { key: 'l2-k1', value: 99 };
    await expect(client.rpc('capability.invoke', { capabilityId: 'l2.secure.write', input })).rejects.toMatchObject({ code: 'PIG_FORBIDDEN' });
    expect(fs.existsSync(sideLog)).toBe(false);

    // Issue Once permit on B and consume via L2 HTTP/2 call from A -> side effect once; replay rejected over L2
    const permit = await rtB.policy.issuePermit({
      principal: { type: 'agent', id: 'l2-caller' }, action: 'l2.secure.write', params: input, maxUses: 1, ttlMs: 60_000,
    });
    const rOk = await client.rpc<any>('capability.invoke', { capabilityId: 'l2.secure.write', input, permitTicket: permit.permitId });
    expect(rOk.wrote).toBe(true);
    expect(fs.readFileSync(sideLog, 'utf8').trim().split('\n').length).toBe(1);

    await expect(client.rpc('capability.invoke', { capabilityId: 'l2.secure.write', input, permitTicket: permit.permitId }))
      .rejects.toMatchObject({ code: 'PIG_FORBIDDEN' });
    expect(fs.readFileSync(sideLog, 'utf8').trim().split('\n').length).toBe(1);

    // Inline payload > MAX_INLINE_BYTES (256KB) rejected client-side with PIG_RESOURCE_EXHAUSTED (use Data Core ObjectRef)
    await expect(client.rpc('l2.math.square', { big: 'x'.repeat(300 * 1024) })).rejects.toMatchObject({ code: 'PIG_RESOURCE_EXHAUSTED' });

    // Clean L2 shutdown via NodeRuntime.stop(): port closed and temp dir removable on Windows
    const l2Url = l2Info.url;
    await rtB.stop();
    const closedClient = new H2RpcClient(l2Url, { timeoutMs: 1500 });
    await expect(closedClient.rpc('health', {}, { timeoutMs: 1500 })).rejects.toThrow();
    closedClient.close();
  }, 60000);
});
