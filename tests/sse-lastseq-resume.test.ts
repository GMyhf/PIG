import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NodeRuntime } from '@pig/runtime';

let rt: NodeRuntime | undefined;
let dir: string | undefined;
afterEach(async () => {
  try { await rt?.stop(); } catch { /* ignore */ }
  rt = undefined;
  if (dir) { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } dir = undefined; }
});

describe('SSE lastSeq stream resumption (no gaps, no duplicates across reconnect)', () => {
  it('reconnecting with lastSeq receives exactly the events after lastSeq without replay or loss', async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-sse-resume-'));
    rt = new NodeRuntime({ dataDir: dir });
    await rt.start();
    const srv = await rt.startHttpServer(0, '127.0.0.1');
    const base = srv.url;

    // Gate to pause between phase 1 and phase 2 deterministically via external promise resolve
    let releasePhase2!: () => void;
    const phase2Gate = new Promise<void>(r => { releasePhase2 = r; });
    let phase2Started!: () => void;
    const phase2StartedP = new Promise<void>(r => { phase2Started = r; });

    rt.capabilities.register({
      capabilityId: 'test.sse.gatedStep',
      nodeId: rt.nodeId,
      riskClass: 'read_only',
      handler: async (input: any) => {
        if (input.phase === 2) {
          phase2Started();
          await phase2Gate;
        }
        return { phase: input.phase };
      },
    });

    const taskId = rt.workflow.createTask({
      goal: 'sse lastSeq resume verification',
      dag: [
        { stepId: 'p1', kind: 'capability', capabilityId: 'test.sse.gatedStep', input: { phase: 1 } },
        { stepId: 'p2', kind: 'capability', capabilityId: 'test.sse.gatedStep', input: { phase: 2 } },
        { stepId: 'p3', kind: 'capability', capabilityId: 'test.sse.gatedStep', input: { phase: 3 } },
      ] as any,
    });

    // Connect client 1 and collect events until phase 1 completes
    const ac1 = new AbortController();
    const client1Seqs: number[] = [];
    const c1Done = (async () => {
      try {
        const r = await fetch(`${base}/v1/stream/${taskId}`, { signal: ac1.signal });
        const reader = r.body!.getReader();
        const dec = new TextDecoder();
        let buf = '';
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          const blocks = buf.split('\n\n');
          buf = blocks.pop() || '';
          for (const b of blocks) {
            const idM = b.match(/(?:^|\n)id:\s*(\d+)/);
            if (idM) client1Seqs.push(Number(idM[1]));
          }
        }
      } catch { /* abort expected */ }
    })();

    // Start task in background; it will finish phase 1 and block on phase 2 gate
    const runP = rt.workflow.executeTask(taskId, {});
    for (let i = 0; i < 100; i++) {
      await new Promise(r => setTimeout(r, 30));
      if (client1Seqs.length >= 3) break;
    }
    // Simulate abrupt network disconnect
    ac1.abort();
    await c1Done;

    const lastSeqSeenByClient1 = client1Seqs.length ? Math.max(...client1Seqs) : 0;
    // Events that arrived while disconnected: allow phase 2 to finish and emit some chunks, reconnect BEFORE releasing? Release now then reconnect — reconnect must replay from lastSeq (all missed persisted chunks delivered!)
    releasePhase2();
    await phase2StartedP;
    await runP; // task completes and all chunks are persisted

    // Reconnect with lastSeq after task completed -> should receive all persisted chunks with seq > lastSeq
    const r2 = await fetch(`${base}/v1/stream/${taskId}?lastSeq=${lastSeqSeenByClient1}`, { signal: AbortSignal.timeout(5000) });
    const reader2 = r2.body!.getReader();
    const dec2 = new TextDecoder();
    let text2 = '';
    const client2Seqs: number[] = [];
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      const { done, value } = await Promise.race([
        reader2.read(),
        new Promise<never>((_, rej) => setTimeout(() => rej(new Error('sse read timeout')), Math.max(50, deadline - Date.now()))),
      ]).catch(() => ({ done: true, value: undefined } as any));
      if (done) break;
      text2 += dec2.decode(value, { stream: true });
      for (const m of text2.matchAll(/(?:^|\n)id:\s*(\d+)/g)) {
        // parse below from full buffer
      }
    }
    ac1.abort();
    reader2.cancel().catch(() => {});

    const parsed2 = Array.from(text2.matchAll(/(?:^|\n)id:\s*(\d+)/g)).map(m => Number(m[1]));
    const unique2 = Array.from(new Set(parsed2)).sort((a, b) => a - b);
    // Every chunk received in client 2 must have seq > lastSeqSeenByClient1 (no replay of already-seen seq)
    for (const s of parsed2) expect(s).toBeGreaterThan(lastSeqSeenByClient1);

    // Union of client1 seen seqs and client2 seqs has no gaps up to max seen seq (stream contiguous replay from log)
    const union = Array.from(new Set([...client1Seqs, ...parsed2])).sort((a, b) => a - b);
    const maxSeq = union[union.length - 1] ?? 0;
    // Contiguity check: every integer in 1..maxSeq present in union (since persisted stream log ids are sequential)
    for (let k = 1; k <= maxSeq; k++) {
      expect(union).toContain(k);
    }
    expect(maxSeq).toBeGreaterThan(lastSeqSeenByClient1);
    expect(unique2.length).toBe(parsed2.length); // no duplicates delivered in client 2
  }, 30000);
});
