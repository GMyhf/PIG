import { describe, it, expect, afterEach } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { ModelStore } from '../src/model-store.js';
import { PackageManager } from '../src/package-manager.js';
import { OfflinePreflight, ConnectivityMonitor } from '../src/offline.js';

const tempDirs: string[] = [];
const servers: http.Server[] = [];

function tmpDir(prefix: string): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(d);
  return d;
}

afterEach(async () => {
  while (servers.length) {
    const s = servers.pop()!;
    await new Promise<void>((resolve) => s.close(() => resolve()));
  }
  while (tempDirs.length) {
    try { fs.rmSync(tempDirs.pop()!, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

const sha256 = (buf: Buffer) => crypto.createHash('sha256').update(buf).digest('hex');

describe('ModelStore', () => {
  it('imports local files with sha256 locking, cache hit, and tamper detection via verifyIntegrity', () => {
    const dir = tmpDir('pig-models-');
    const store = new ModelStore({ modelsDir: path.join(dir, 'models') });
    const src = path.join(dir, 'local.bin');
    const data = crypto.randomBytes(64 * 1024);
    fs.writeFileSync(src, data);

    const r1 = store.importFromFile('m-local', src, { sha256: sha256(data) });
    expect(r1.cached).toBe(false);
    expect(r1.sha256).toBe(sha256(data));
    expect(r1.sizeBytes).toBe(data.length);
    expect(store.isInstalled('m-local')).toBe(true);

    // Wrong sha256 -> PIG_INVALID_ARGUMENT
    try {
      store.importFromFile('m-local', src, { sha256: '0'.repeat(64) });
      throw new Error('should have thrown');
    } catch (e: any) {
      expect(e.code).toBe('PIG_INVALID_ARGUMENT');
    }

    // Second import reuses existing identical file
    const r2 = store.importFromFile('m-local', src);
    expect(r2.cached).toBe(true);

    // Multiple files merged into manifest lock
    const src2 = path.join(dir, 'tokens.txt');
    fs.writeFileSync(src2, 'token-a\n');
    store.importFromFile('m-local', src2);
    const locks = store.listInstalled();
    expect(locks.find((l) => l.modelKey === 'm-local')!.files).toHaveLength(2);

    expect(store.verifyIntegrity('m-local').ok).toBe(true);
    // Tamper bytes
    const fp = store.getModelFilePath('m-local', 'local.bin');
    fs.writeFileSync(fp, Buffer.concat([fs.readFileSync(fp), Buffer.from('tamper')]));
    const ver = store.verifyIntegrity('m-local');
    expect(ver.ok).toBe(false);
    expect(ver.files.find((f) => f.name === 'local.bin')!.ok).toBe(false);
  });

  it('pull resumes from .part via HTTP Range, enforces hash lock policy, and falls back mirrors', async () => {
    const payload = crypto.randomBytes(4096);
    const rangeHeaders: (string | undefined)[] = [];
    const server = http.createServer((req, res) => {
      if (req.url === '/broken.bin') {
        res.writeHead(404);
        res.end('not found');
        return;
      }
      rangeHeaders.push(req.headers.range);
      const range = req.headers.range;
      if (range) {
        const m = /bytes=(\d+)-/.exec(range);
        const start = m ? Number(m[1]) : 0;
        res.writeHead(206, {
          'Content-Range': `bytes ${start}-${payload.length - 1}/${payload.length}`,
          'Content-Length': payload.length - start,
        });
        res.end(payload.subarray(start));
      } else {
        res.writeHead(200, { 'Content-Length': payload.length });
        res.end(payload);
      }
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    const modelsDir = tmpDir('pig-pull-models-');
    const catalog = {
      'm-resume': {
        modelKey: 'm-resume',
        description: 'resume test',
        license: 'Apache-2.0',
        files: [
          {
            name: 'weights.bin',
            urls: [`${baseUrl}/broken.bin`, `${baseUrl}/weights.bin`],
            mirrorUrls: [],
            sha256: null,
          },
        ],
      },
      'm-locked': {
        modelKey: 'm-locked',
        description: 'locked test',
        license: 'Apache-2.0',
        files: [
          {
            name: 'weights.bin',
            urls: [`${baseUrl}/weights.bin`],
            mirrorUrls: [],
            sha256: sha256(payload),
          },
        ],
      },
    };
    const store = new ModelStore({ modelsDir, catalog });

    // Hash lock policy: sha256 null and neither expectedSha256 nor allowUnverifiedLock -> PIG_PRECONDITION_FAILED.
    try {
      await store.pull('m-resume');
      throw new Error('expected PIG_PRECONDITION_FAILED');
    } catch (e: any) {
      expect(e.code).toBe('PIG_PRECONDITION_FAILED');
    }

    // Pre-seed .part with first 1000 bytes -> server should receive Range bytes=1000- and full file assembled.
    const modelDir = store.getModelDir('m-resume');
    fs.mkdirSync(modelDir, { recursive: true });
    fs.writeFileSync(path.join(modelDir, 'weights.bin.part'), payload.subarray(0, 1000));

    const res = await store.pull('m-resume', { allowUnverifiedLock: true });
    expect(res.ok).toBe(true);
    expect(res.sha256Verified).toBe(false);
    expect(rangeHeaders).toContain('bytes=1000-');
    expect(fs.readFileSync(store.getModelFilePath('m-resume', 'weights.bin')).equals(payload)).toBe(true);
    expect(store.verifyIntegrity('m-resume').ok).toBe(true);

    // Catalog sha256 present -> enforced automatically and sha256Verified true.
    const res2 = await store.pull('m-locked');
    expect(res2.sha256Verified).toBe(true);

    // Wrong expectedSha256 on catalog-unpinned model -> PIG_INVALID_ARGUMENT; matching expectedSha256 -> sha256Verified true.
    const store2 = new ModelStore({ modelsDir: path.join(modelsDir, 'other'), catalog: { 'm-resume': catalog['m-resume'] } });
    try {
      await store2.pull('m-resume', { expectedSha256: 'f'.repeat(64) });
      throw new Error('expected hash mismatch');
    } catch (e: any) {
      expect(e.code).toBe('PIG_INVALID_ARGUMENT');
    }
    const store3 = new ModelStore({ modelsDir: path.join(modelsDir, 'third'), catalog: { 'm-resume': catalog['m-resume'] } });
    const res3 = await store3.pull('m-resume', { expectedSha256: sha256(payload) });
    expect(res3.ok).toBe(true);
    expect(res3.sha256Verified).toBe(true);
  });
});

describe('PackageManager', () => {
  it('installs versions atomically, blocks unapproved permission expansion, rolls back, checks DAG and reverse refs', () => {
    const dir = tmpDir('pig-pm-');
    const pm = new PackageManager({ unitsDir: path.join(dir, 'units') });
    const src = path.join(dir, 'src-unit');
    fs.mkdirSync(src);
    fs.writeFileSync(path.join(src, 'main.mjs'), 'export default { run: () => 1 };\n');

    const r1 = pm.installFromDir('unit-x', src, '1.0.0', { permissions: ['fs.read'] });
    expect(r1.ok).toBe(true);
    expect(pm.getCurrentVersion('unit-x')).toBe('1.0.0');
    expect(fs.existsSync(path.join(pm.getCurrentDir('unit-x')!, 'main.mjs'))).toBe(true);

    pm.installFromDir('unit-x', src, '1.1.0', { permissions: ['fs.read'] });
    expect(pm.getCurrentVersion('unit-x')).toBe('1.1.0');

    // Permission expansion without approval -> PIG_FORBIDDEN and current pointer unchanged.
    try {
      pm.installFromDir('unit-x', src, '2.0.0', { permissions: ['fs.read', 'network.write'] });
      throw new Error('expected PIG_FORBIDDEN');
    } catch (e: any) {
      expect(e.code).toBe('PIG_FORBIDDEN');
    }
    expect(pm.getCurrentVersion('unit-x')).toBe('1.1.0');

    // With explicit approvedPermissions -> succeeds and sets previousVersion.
    pm.installFromDir('unit-x', src, '2.0.0', {
      permissions: ['fs.read', 'network.write'],
      approvedPermissions: ['fs.read', 'network.write'],
    });
    expect(pm.getCurrentVersion('unit-x')).toBe('2.0.0');
    expect(pm.getLock('unit-x')!.permissions).toContain('network.write');

    const rb = pm.rollback('unit-x');
    expect(rb).toEqual({ ok: true, version: '1.1.0' });
    expect(pm.getCurrentVersion('unit-x')).toBe('1.1.0');

    // Dependency cycle protection.
    pm.installFromDir('unit-a', src, '1.0.0', { dependencies: ['unit-b'] });
    try {
      pm.installFromDir('unit-b', src, '1.0.0', { dependencies: ['unit-a'] });
      throw new Error('expected cycle failure');
    } catch (e: any) {
      expect(e.code).toBe('PIG_PRECONDITION_FAILED');
    }

    // Reverse reference uninstall protection.
    try {
      pm.uninstall('unit-x', { reverseReferences: ['unit-a'] });
      throw new Error('expected PIG_FORBIDDEN on uninstall');
    } catch (e: any) {
      expect(e.code).toBe('PIG_FORBIDDEN');
    }
    expect(pm.getCurrentVersion('unit-x')).toBe('1.1.0');
    pm.uninstall('unit-x');
    expect(pm.getCurrentVersion('unit-x')).toBeUndefined();
  });
});

describe('OfflinePreflight and ConnectivityMonitor', () => {
  it('passes healthy preflight with check_1..check_9 and verifyFresh validation', async () => {
    const pf = new OfflinePreflight({
      platformCheck: () => ({ ok: true }),
      modelStore: {
        isInstalled: () => true,
        verifyIntegrity: () => ({ ok: true, files: [] }),
      },
      dataCore: {
        localStorageStatus: () => 'localized_ready',
      },
    });
    const report = await pf.run(
      {
        goal: 'offline-note',
        steps: [{ stepId: 's1', kind: 'compute', capabilityId: 'sum' }],
        inputRefs: ['docs/a'],
        checkpointSupport: 'step',
        expectedDurationSec: 30,
        modelKeys: ['m-local'],
      },
      { offlineMode: 'internet_offline', wanReachable: false },
    );
    expect(report.checks.map((c) => c.id)).toEqual([
      'check_1', 'check_2', 'check_3', 'check_4', 'check_5', 'check_6', 'check_7', 'check_8', 'check_9',
    ]);
    expect(report.overall).toBe('pass');
    expect(report.estimate.runtimeSec.conservative).toBeGreaterThan(report.estimate.runtimeSec.expected);
    expect(pf.verifyFresh(report)).toBe(true);
    expect(pf.verifyFresh({ ...report, validUntil: new Date(Date.now() - 1000).toISOString() })).toBe(false);
  });

  it('fails check_1 with no_reachable_llm_endpoint in standalone mode with LLM step and fails on online_only step', async () => {
    const pf = new OfflinePreflight();
    const report = await pf.run(
      {
        steps: [{ stepId: 'llm1', kind: 'llm' }],
        expectedDurationSec: 10,
      },
      { offlineMode: 'standalone', wanReachable: false },
    );
    expect(report.overall).toBe('fail');
    const c1 = report.checks.find((c) => c.id === 'check_1')!;
    expect(c1.status).toBe('fail');
    expect(c1.missingItems).toContain('no_reachable_llm_endpoint');

    const report2 = await pf.run(
      { steps: [{ stepId: 'net', kind: 'tool', networkDependency: 'online_only' }] },
      { offlineMode: 'internet_offline', wanReachable: false },
    );
    expect(report2.checks.find((c) => c.id === 'check_5')!.status).toBe('fail');
    expect(report2.overall).toBe('fail');

    // Warn path: unannotated external URL reference produces warn without fail.
    const report3 = await pf.run({ steps: [{ stepId: 'u', kind: 'tool', capabilityId: 'https://example.com/api' }] });
    expect(report3.overall).toBe('warn');
  });

  it('ConnectivityMonitor detects grid_partition, internet_offline, standalone and notifies subscribers', async () => {
    let wan = true;
    let peers = ['p1', 'p2'];
    const mon = new ConnectivityMonitor({
      probeWan: async () => wan,
      probePeers: async () => peers,
    });
    mon.expectPeers(['p1', 'p2']);
    const modes: string[] = [];
    const off = mon.onChange((s) => modes.push(s.mode));

    // Wave 2 P1-CEN-8：非强制 poll 需连续 3 次/15~30s 防抖；此处用 force=true 验证状态分类映射本身
    expect((await mon.poll(true)).mode).toBe('online');
    peers = ['p1'];
    expect((await mon.poll(true)).mode).toBe('grid_partition');
    expect(mon.isInternetOffline()).toBe(false); // grid_partition 下 WAN 仍可达时不判为互联网离线（此处 wan 仍 true）
    peers = ['p1', 'p2'];
    wan = false;
    expect((await mon.poll(true)).mode).toBe('internet_offline');
    expect(mon.isInternetOffline()).toBe(true);
    peers = [];
    expect((await mon.poll(true)).mode).toBe('standalone');
    expect(mon.isStandaloneOffline()).toBe(true);

    off();
    mon.setMode('reconciling', { wanReachable: true, reachableNodeIds: ['p1'] });
    expect(modes).toEqual(['online', 'grid_partition', 'internet_offline', 'standalone']);
  });
});
