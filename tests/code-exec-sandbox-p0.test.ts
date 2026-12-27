import { describe, it, expect } from 'vitest';
import http from 'node:http';
import { CodeExecUnit } from '../units/code-exec/src/index.js';

const unit = new CodeExecUnit();

describe('P0-2 code-exec sandbox network policy & memory cap', () => {
  it('allows pure computation with networkPolicy=deny (S05 workload passes)', async () => {
    const r = await unit.run({
      language: 'node',
      code: 'const n=1000; let s=0; for(let k=1;k<=n;k++) s+=k*k; console.log(JSON.stringify({ok: s===n*(n+1)*(2*n+1)/6}));',
      networkPolicy: 'deny',
      timeoutMs: 10_000,
    });
    expect(r.ok).toBe(true);
    expect(r.networkPolicy).toBe('deny');
    expect(r.memoryLimitMb).toBe(512);
    expect(r.stdout).toContain('"ok":true');
  });

  it('blocks fetch and net.connect to external hosts under networkPolicy=deny', async () => {
    const r = await unit.run({
      language: 'node',
      code: [
        '(async () => {',
        '  const net = await import("node:net");',
        '  let netBlocked = false;',
        '  await new Promise((resolve) => {',
        '    const s = net.createConnection({ host: "127.0.0.1", port: 9 }, () => {});',
        '    s.on("error", (e) => { if (String(e.message).includes("PIG_NETWORK_FORBIDDEN")) netBlocked = true; resolve(); });',
        '    setTimeout(resolve, 1500);',
        '  });',
        '  let fetchBlocked = false;',
        '  try { await fetch("http://example.com/"); } catch (e) { fetchBlocked = String(e.message).includes("PIG_NETWORK_FORBIDDEN"); }',
        '  console.log(JSON.stringify({ netBlocked, fetchBlocked }));',
        '})();',
      ].join('\n'),
      networkPolicy: 'deny',
      timeoutMs: 10_000,
    });
    expect(r.ok).toBe(true);
    expect(r.stdout).toContain('"netBlocked":true');
    expect(r.stdout).toContain('"fetchBlocked":true');
  });

  it('blocks child_process spawn in networkPolicy=deny so sandbox cannot shell out to curl', async () => {
    const r = await unit.run({
      language: 'node',
      code: 'const cp = await import("node:child_process"); try { cp.execSync("curl http://example.com"); console.log("NOT_BLOCKED"); } catch (e) { console.log("SPAWN_BLOCK:" + (e.code || "")); }',
      networkPolicy: 'deny',
      timeoutMs: 10_000,
    });
    expect(r.ok).toBe(true);
    expect(r.stdout).toContain('SPAWN_BLOCK:PIG_SANDBOX_SPAWN_FORBIDDEN');
    expect(r.stdout).not.toContain('NOT_BLOCKED');
  });

  it('allowlist policy permits loopback to a local test server while blocking non-allowlisted hosts', async () => {
    const srv = http.createServer((_req, res) => { res.writeHead(200, { 'content-type': 'text/plain' }); res.end('loopback-ok'); });
    await new Promise<void>(r => srv.listen(0, '127.0.0.1', () => r()));
    const port = (srv.address() as any).port;
    try {
      const r = await unit.run({
        language: 'node',
        code: `(async () => {
          const okText = await (await fetch('http://127.0.0.1:${port}/')).text();
          let extBlocked = false;
          try { await fetch('http://203.0.113.1/', { signal: AbortSignal.timeout(1000) }); } catch (e) { if (String(e.message).includes('PIG_NETWORK_FORBIDDEN')) extBlocked = true; }
          try {
            const net = await import('node:net');
            await new Promise((res, rej) => { const s = net.createConnection({ host: '10.255.255.1', port: 80 }, () => rej(new Error('unexpected_connect'))); s.on('error', e => rej(e)); setTimeout(() => rej(new Error('connect_timeout_not_guard')), 2000); });
          } catch (e) { if (String(e.message).includes('PIG_NETWORK_FORBIDDEN')) extBlocked = true; }
          console.log(JSON.stringify({ okText, extBlocked }));
        })();`,
        networkPolicy: 'allowlist',
        networkAllowlist: [],
        timeoutMs: 15_000,
      });
      expect(r.ok).toBe(true);
      expect(r.stdout).toContain('"okText":"loopback-ok"');
      expect(r.stdout).toContain('"extBlocked":true');
    } finally {
      srv.closeAllConnections?.();
      await new Promise<void>(r => srv.close(() => r()));
    }
  }, 25_000);
});
