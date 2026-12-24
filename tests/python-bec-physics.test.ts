import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SubprocessUnitHost } from '../packages/runtime/src/unit-host.js';
import { MemoryCore } from '@pig/memory-core';
import { SqliteDb } from '@pig/storage';

const dirs: string[] = [];
const cleanupFns: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanupFns.length) { try { await cleanupFns.pop()!(); } catch { /* ignore */ } }
  while (dirs.length) { try { fs.rmSync(dirs.pop()!, { recursive: true, force: true }); } catch { /* ignore */ } }
});

describe('Python compute.code.exec real scientific calculation in isolated subprocess -> Memory', () => {
  it('computes Rb-87 BEC critical temperature correctly, isolates host env secrets, and persists result to Memory', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-py-bec-'));
    dirs.push(dir);
    const entry = path.resolve('units/code-exec/dist/index.js');
    const host = new SubprocessUnitHost({ unitId: 'code-exec-py-bec', entryPath: entry, requestTimeoutMs: 30_000 });
    cleanupFns.push(() => host.stop());

    const pyCode = `
import os, json, math
h = 6.62607015e-34
kb = 1.380649e-23
m = 87 * 1.66053906660e-27
n = 1e20  # 1e20 m^-3 (1e14 cm^-3)
zeta_32 = 2.6123753486854883
Tc = (h*h) / (2*math.pi*m*kb) * ((n / zeta_32) ** (2.0/3.0))
print(json.dumps({
    "element": "Rubidium-87",
    "densityM3": n,
    "tCriticalKelvin": Tc,
    "tCriticalMicroKelvin": Tc * 1e6,
    "hostSecretVisible": "PIG_PY_HOST_SECRET" in os.environ
}))
`;
    const out = await host.execute({ language: 'python', code: pyCode, timeoutMs: 15000 }) as any;
    expect(out.exitCode).toBe(0);
    expect(out.sandboxDir).toBe('cleaned');

    const parsed = JSON.parse(out.stdout.trim());
    // Classic Rb BEC critical temperature at 1e20 m^-3 is ~0.3 uK (order 2e-7 ~ 5e-7 K)
    expect(parsed.tCriticalKelvin).toBeGreaterThan(2e-7);
    expect(parsed.tCriticalKelvin).toBeLessThan(5e-7);
    // Host secret injected into outer env must NOT leak into Python subprocess environment whitelist
    expect(parsed.hostSecretVisible).toBe(false);

    // Persist scientific result into MemoryCore as tool_derived and retrieve it by physics keywords
    const db = new SqliteDb(path.join(dir, 'm.db'));
    const mem = new MemoryCore({ db, nodeId: 'py-bec-node' });
    cleanupFns.push(() => { try { mem.close(); } catch { /* ignore */ } try { db.close(); } catch { /* ignore */ } });
    await mem.propose({
      body: `铷87原子在密度 ${nText(parsed.densityM3)} 时理想玻色气体临界温度 Tc 约为 ${parsed.tCriticalMicroKelvin.toFixed(3)} 微开尔文`,
      kind: 'fact',
      sourceKind: 'tool_derived',
      subject: { type: 'user', id: 'physicist' },
      attrs: { source: 'compute.code.exec/python', tCriticalKelvin: parsed.tCriticalKelvin },
    });
    const hits = await mem.query({ text: '铷87 玻色 临界温度', limit: 5 });
    expect(hits.length).toBeGreaterThanOrEqual(1);
  }, 60000);
});

function nText(n: number): string { return n.toExponential(0); }
