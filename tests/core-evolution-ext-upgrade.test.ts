/**
 * Core Evolution / Connector / Package / Search / Pet / Camera 真能力补齐验收测试。
 * 边界声明：
 * - 代码生成阶段可使用标注 test_fixture 的受控 fake provider 返回预设字符串（验证 provider.complete 入参格式与解析）。
 * - 子进程沙箱、模块 import 热装、previous 回滚、磁盘 hold 持久化、tar 解包与 Ed25519 验签、DataCore 写读均为真实机制。
 */
import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { AddressInfo } from 'node:net';
import { SqliteDb } from '@pig/storage';
import { PigException } from '@pig/contract';
import {
  ConnectorManager,
  PackageVerifier,
  createBuiltinConnectors,
  canonicalJsonStringify,
  verifyPackageDir,
} from '@pig/connector-core';
import {
  EvolutionCore,
  defaultSubprocessSandboxRunner,
  runSubprocessSandboxSuite,
} from '@pig/evolution-core';
import { DataCore } from '@pig/data-core';
import { PackageManager } from '../packages/runtime/src/package-manager.js';
import { SearchCore } from '../packages/runtime/src/search-core.js';
import {
  PetOrchestrator,
  SoftwarePetAdapter,
  CameraManager,
  FfmpegCameraBackend,
} from '../packages/runtime/src/pet-camera-core.js';

const tmpDirs: string[] = [];
const closables: Array<() => void | Promise<void>> = [];

function makeTmp(prefix: string): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(d);
  return d;
}

afterEach(async () => {
  while (closables.length) {
    try { await closables.pop()!(); } catch { /* ignore */ }
  }
  while (tmpDirs.length) {
    try { fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 }); } catch { /* ignore */ }
  }
});

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function baseManifest(connectorId: string, version = '1.0.0', extraPerms: string[] = [], opId = 'count_words') {
  return {
    contractVersion: '1.0' as const,
    connectorId,
    version,
    kind: 'api' as const,
    sandboxTier: 'N' as const,
    platforms: ['win32', 'linux'],
    capabilities: [],
    auth: { authType: 'none' as const, credentialSlots: [] },
    operations: [
      {
        opId,
        description: 'count words',
        riskClass: 'read_only' as const,
        requiredPermissions: extraPerms,
        idempotent: true,
        networkDependency: 'offline_capable' as const,
        timeoutMsDefault: 5000,
      },
    ],
    events: [],
    errorTaxonomy: {},
    riskClass: 'read_only' as const,
    networkDependency: 'offline_capable' as const,
  };
}

describe('ConnectorManager: staging / hot install / rollback / hold persistence / outcome listener / capabilities', () => {
  it('performs real module hot-swap, permission diff gate, previous rollback and cross-restart hold persistence', async () => {
    const tmp = makeTmp('pig-cm-hot-');
    const baseDir = path.join(tmp, 'managed-connectors');
    const cid = 'hot-math';

    const writePkg = (dirName: string, version: string, mult: number, extraPerms: string[] = []) => {
      const dir = path.join(tmp, dirName);
      fs.mkdirSync(dir, { recursive: true });
      const manifest = { ...baseManifest(cid, version, extraPerms, 'calc'), entry: 'connector.mjs' };
      const code = [
        `export const manifest = ${JSON.stringify(manifest)};`,
        'export async function executeOp(opId, input, ctx) {',
        "  if (opId !== 'calc') return { ok: false, error: { code: 'OP_NOT_FOUND', retryable: false, messageSafe: 'bad op' } };",
        "  if (input?.fail) return { ok: false, error: { code: 'UPSTREAM_CHANGED', retryable: false, messageSafe: 'forced upstream error' } };",
        `  return { ok: true, output: { value: Number(input.n || 0) * ${mult}, implVersion: ${JSON.stringify(version)} } };`,
        '}',
        '',
      ].join('\n');
      fs.writeFileSync(path.join(dir, 'connector.mjs'), code, 'utf8');
      fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');
      return { dir, manifest };
    };

    const mgr = new ConnectorManager({ connectorsDir: baseDir });
    const outcomes: any[] = [];
    mgr.setOutcomeListener((info) => outcomes.push(info));

    const v1 = writePkg('pkg-v1', '1.0.0', 2);
    const staged1 = mgr.stageConnector(cid, { proposalId: 'p1', manifest: v1.manifest, codeDir: v1.dir });
    expect(staged1.staged).toBe(true);
    expect(fs.existsSync(path.join(staged1.codeDir, 'connector.mjs'))).toBe(true);

    const inst1 = await mgr.installStagedConnector(cid, { approvedBy: 'human:alice' });
    expect(inst1.ok).toBe(true);
    const r1 = await mgr.executeOp(cid, 'calc', { n: 5 });
    expect(r1.ok && (r1.output as any).value).toBe(10);

    // Permission diff gate: added permission without human approvedBy must reject and keep old version active.
    const v2Perm = writePkg('pkg-v2-perm', '1.1.0-perm', 3, ['fs:write']);
    mgr.stageConnector(cid, { proposalId: 'p2p', manifest: v2Perm.manifest, codeDir: v2Perm.dir });
    await expect(mgr.installStagedConnector(cid)).rejects.toMatchObject({ code: 'PIG_FORBIDDEN' });
    const stillV1 = await mgr.executeOp(cid, 'calc', { n: 5 });
    expect(stillV1.ok && (stillV1.output as any).implVersion).toBe('1.0.0');

    // Load failure must NOT replace active module.
    const badDir = path.join(tmp, 'pkg-bad');
    fs.mkdirSync(badDir, { recursive: true });
    fs.writeFileSync(path.join(badDir, 'connector.mjs'), 'export function broken( {', 'utf8');
    mgr.stageConnector(cid, { proposalId: 'pbad', manifest: { ...v1.manifest, version: '9.9.9' }, codeDir: badDir });
    await expect(mgr.installStagedConnector(cid, { approvedBy: 'human:alice' })).rejects.toBeDefined();
    expect((await mgr.executeOp(cid, 'calc', { n: 5 })) as any).toMatchObject({ ok: true, output: { implVersion: '1.0.0' } });

    // Good v2 hot swap with identical permissions.
    const v2 = writePkg('pkg-v2', '1.1.0', 3);
    mgr.stageConnector(cid, { proposalId: 'p2', manifest: v2.manifest, codeDir: v2.dir });
    const inst2 = await mgr.installStagedConnector(cid, { approvedBy: 'human:alice' });
    expect(inst2).toMatchObject({ ok: true, activeVersion: '1.1.0', previousVersion: '1.0.0' });
    const r2 = await mgr.executeOp(cid, 'calc', { n: 5 });
    expect(r2.ok && (r2.output as any).value).toBe(15);
    await mgr.executeOp(cid, 'calc', { n: 1, fail: true });

    expect(outcomes.some((o) => o.ok && o.opId === 'calc' && typeof o.durationMs === 'number')).toBe(true);
    expect(outcomes.some((o) => !o.ok && o.errorCode === 'UPSTREAM_CHANGED')).toBe(true);

    // Rollback to previous in-memory handle.
    const rb = await mgr.rollbackConnector(cid);
    expect(rb.ok).toBe(true);
    const afterRb = await mgr.executeOp(cid, 'calc', { n: 5 });
    expect(afterRb.ok && (afterRb.output as any).value).toBe(10);
    expect(afterRb.ok && (afterRb.output as any).implVersion).toBe('1.0.0');
    expect(mgr.getAutoUpdateHold(cid)).toBe(true);
    expect(mgr.listConnectors().find((s) => s.connectorId === cid)?.autoUpdateHold).toBe(true);

    // Restart new manager sharing connectorsDir (no db): hold must be persisted on disk and visible in listConnectors.
    const mgr2 = new ConnectorManager({ connectorsDir: baseDir });
    expect(mgr2.getAutoUpdateHold(cid)).toBe(true);
    expect(mgr2.listConnectors().find((s) => s.connectorId === cid)?.autoUpdateHold).toBe(true);

    mgr.setAutoUpdateHold(cid, false);
    const mgr3 = new ConnectorManager({ connectorsDir: baseDir });
    expect(mgr3.getAutoUpdateHold(cid)).toBe(false);

    // Capability descriptors on manager (register builtin file-local to verify descriptors too).
    for (const b of createBuiltinConnectors({ allowedRoots: [tmp] })) mgr.registerBuiltinConnector(b);
    const descs = mgr.listCapabilityDescriptors('file-local');
    expect(descs.some((d) => d.capabilityId === 'connector.file-local.search' && d.sideEffectClass === 'none')).toBe(true);
    for (const m of (mgr as any).modules.values() as Iterable<any>) {
      if (m.listCapabilityDescriptors) {
        expect(m.listCapabilityDescriptors().length).toBeGreaterThan(0);
      }
    }
  });

  it('builtin connectors expose real search operation and listCapabilityDescriptors', async () => {
    const tmp = makeTmp('pig-builtin-search-');
    const rootDir = path.join(tmp, 'allowed');
    const outsideDir = path.join(tmp, 'outside');
    fs.mkdirSync(path.join(rootDir, 'sub'), { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.writeFileSync(path.join(rootDir, 'quantum-notes.txt'), '冷原子玻色子凝聚态实验讲义', 'utf8');
    fs.writeFileSync(path.join(rootDir, 'sub', 'recipe.md'), 'how to cook noodles', 'utf8');
    fs.writeFileSync(path.join(outsideDir, 'secret.txt'), 'TOP_SECRET_TOKEN_INSIDE_FILE', 'utf8');

    const mgr = new ConnectorManager({});
    for (const b of createBuiltinConnectors({ allowedRoots: [rootDir] })) mgr.registerBuiltinConnector(b);

    const s1 = await mgr.executeOp('file-local', 'search', { query: '量子' });
    expect(s1.ok).toBe(true);
    if (s1.ok) expect((s1.output as any).count).toBe(0);
    const s1b = await mgr.executeOp('file-local', 'search', { query: '玻色子' });
    expect(s1b.ok).toBe(true);
    if (s1b.ok) expect((s1b.output as any).items.some((i: any) => i.name === 'quantum-notes.txt')).toBe(true);

    const sByName = await mgr.executeOp('file-local', 'search', { query: 'recipe' });
    expect(sByName.ok && (sByName.output as any).count >= 1).toBe(true);

    const escapeSearch = await mgr.executeOp('file-local', 'search', { query: 'TOP_SECRET', path: outsideDir });
    expect(escapeSearch.ok).toBe(false);
    if (!escapeSearch.ok) expect(escapeSearch.error.code).toBe('FORBIDDEN');

    // ICS parse then keyword search over cached events.
    const ics = [
      'BEGIN:VCALENDAR', 'VERSION:2.0',
      'BEGIN:VEVENT', 'UID:cs101', 'SUMMARY:数据结构期末答疑', 'DTSTART:20260907T080000Z', 'DTEND:20260907T090000Z', 'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n');
    await mgr.executeOp('schedule-ics', 'parse_schedule', { icsText: ics });
    const sIcs = await mgr.executeOp('schedule-ics', 'search', { query: '数据结构' });
    expect(sIcs.ok && (sIcs.output as any).items.length).toBe(1);
    const sIcsMiss = await mgr.executeOp('schedule-ics', 'search', { query: '游泳课不存在xyz' });
    expect(sIcsMiss.ok && (sIcsMiss.output as any).count).toBe(0);

    // Campus search over pulled items (mock_fixture mode labeled honestly).
    const sCampus = await mgr.executeOp('treehole', 'search', { query: '图书馆' });
    expect(sCampus.ok).toBe(true);
    if (sCampus.ok) {
      expect((sCampus.output as any).items.length).toBeGreaterThanOrEqual(1);
      expect(sCampus.meta?.untrustedContent).toBe(true);
    }
    for (const spec of mgr.listConnectors()) {
      expect(spec.operations.some((o) => o.opId === 'search')).toBe(true);
    }
  });
});

describe('PackageVerifier + PackageManager: verifyPackageDir, installPigpkg, traversal and signature rejection', () => {
  function buildSignedDir(dir: string, unitId: string, version: string, keys: { publicKey: crypto.KeyObject; privateKey: crypto.KeyObject }) {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'code.txt'), `payload-${version}`, 'utf8');
    const unitJson = JSON.stringify({ unitId, version, permissions: ['fs.read'] });
    fs.writeFileSync(path.join(dir, 'unit.json'), unitJson, 'utf8');
    const checksums = {
      'code.txt': crypto.createHash('sha256').update(fs.readFileSync(path.join(dir, 'code.txt'))).digest('hex'),
      'unit.json': crypto.createHash('sha256').update(unitJson).digest('hex'),
    };
    const unsigned = { unitId, version, permissions: ['fs.read'], checksums, deliveryClass: 'official_plugin' };
    const signatureHex = crypto.sign(null, Buffer.from(canonicalJsonStringify(unsigned)), keys.privateKey).toString('hex');
    const manifest = { ...unsigned, signatureHex };
    fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');
    fs.writeFileSync(path.join(dir, 'checksums.json'), JSON.stringify(checksums, null, 2), 'utf8');
    return manifest;
  }

  function makeTar(archivePath: string, srcDir: string): void {
    const tarExe = process.platform === 'win32'
      ? path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe')
      : 'tar';
    const r = spawnSync(tarExe, ['-cf', archivePath, '-C', srcDir, '.'], { encoding: 'utf8', windowsHide: true, timeout: 30000 });
    expect(r.status).toBe(0);
  }

  it('installs signed .pigpkg atomically, rejects bad signature and .. path traversal, rolls back units', () => {
    const tmp = makeTmp('pig-pkg-test-');
    const keys = crypto.generateKeyPairSync('ed25519');
    const publicKeyPem = keys.publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const verifier = new PackageVerifier();

    const src1 = path.join(tmp, 'src-1.0.0');
    buildSignedDir(src1, 'unit-demo', '1.0.0', keys);
    expect(verifier.verifyPackageDir(src1, { publicKeyPem }).ok).toBe(true);
    expect(PackageVerifier.verifyPackageDir(src1, { publicKeyPem }).ok).toBe(true);
    expect(verifyPackageDir(src1, { publicKeyPem }).verifiedFiles).toBe(2);

    const pkg1 = path.join(tmp, 'unit-demo-1.0.0.pigpkg');
    makeTar(pkg1, src1);

    const pm = new PackageManager({
      unitsDir: path.join(tmp, 'units'),
      verifyPackage: (dir) => verifier.verifyPackageDir(dir, { publicKeyPem }),
    });
    const r1 = pm.installPigpkg(pkg1, { permissions: ['fs.read'], approvedPermissions: ['fs.read'] });
    expect(r1).toMatchObject({ ok: true, unitId: 'unit-demo', version: '1.0.0' });
    expect(pm.getActiveDir('unit-demo')).toContain('1.0.0');
    expect(pm.getCurrentDir('unit-demo')).toBe(pm.getActiveDir('unit-demo'));

    const src2 = path.join(tmp, 'src-1.1.0');
    buildSignedDir(src2, 'unit-demo', '1.1.0', keys);
    const pkg2 = path.join(tmp, 'unit-demo-1.1.0.pigpkg');
    makeTar(pkg2, src2);
    pm.installPigpkg(pkg2, { permissions: ['fs.read'], approvedPermissions: ['fs.read'] });
    expect(pm.getCurrentVersion('unit-demo')).toBe('1.1.0');
    expect(pm.rollbackUnit('unit-demo')).toEqual({ ok: true, version: '1.0.0' });
    expect(pm.getCurrentVersion('unit-demo')).toBe('1.0.0');
    expect(pm.listInstalled().some((u) => u.unitId === 'unit-demo' && u.versions.length >= 2)).toBe(true);

    // Tampered content -> checksum mismatch -> verifyPackage rejects installFromDir / installPigpkg.
    const tamperDir = path.join(tmp, 'src-tamper');
    buildSignedDir(tamperDir, 'unit-evil', '2.0.0', keys);
    fs.writeFileSync(path.join(tamperDir, 'code.txt'), 'TAMPERED-BY-ATTACKER', 'utf8');
    expect(verifyPackageDir(tamperDir, { publicKeyPem }).ok).toBe(false);
    const badPkg = path.join(tmp, 'unit-evil-2.0.0.pigpkg');
    makeTar(badPkg, tamperDir);
    expect(() => pm.installPigpkg(badPkg)).toThrow();
    expect(pm.getCurrentVersion('unit-evil')).toBeUndefined();

    // Path traversal tar entry '../evil-escape.txt' must be rejected before extraction.
    const traversalTar = path.join(tmp, 'evil-traversal.pigpkg');
    const block = Buffer.alloc(512, 0);
    const entryName = '../evil-escape.txt';
    const content = 'ESCAPED_CONTENT';
    block.write(entryName, 0, 100, 'utf8');
    block.write('0000644\0', 100, 8);
    block.write('0000000\0', 108, 8);
    block.write('0000000\0', 116, 8);
    block.write(content.length.toString(8).padStart(11, '0') + '\0', 124, 12);
    block.write('00000000000\0', 136, 12);
    block.fill(0x20, 148, 156);
    block.write('0', 156, 1);
    block.write('ustar\0', 257, 6);
    block.write('00', 263, 2);
    let sum = 0;
    for (let i = 0; i < 512; i++) sum += block[i];
    block.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8);
    const body = Buffer.alloc(512, 0);
    body.write(content, 0, 'utf8');
    fs.writeFileSync(traversalTar, Buffer.concat([block, body, Buffer.alloc(1024, 0)]));

    expect(() => pm.installPigpkg(traversalTar)).toThrow(/路径穿越|tar/);
    expect(fs.existsSync(path.join(os.tmpdir(), 'evil-escape.txt'))).toBe(false);
  });
});

describe('EvolutionCore: subprocess sandbox, LLM generation contract, template fallback & researchInterface', () => {
  it('default subprocess sandbox really executes code, catches wrong logic/env leaks/timeouts (beyond node --check)', async () => {
    const tmp = makeTmp('pig-sbx-test-');
    const evo = new EvolutionCore({ dataDir: path.join(tmp, 'evo'), sandboxTimeoutMs: 2000 });

    // 1. Syntactically valid code (passes node --check) that returns WRONG output must FAIL fixture execution.
    const wrongCode = 'export async function executeOp(opId, input) { return { ok: true, output: { sum: (input.a || 0) + (input.b || 0) + 100 } }; }';
    const wrongDraft = evo.proposeConnectorDraft({
      connectorId: 'wrong-sum',
      spec: baseManifest('wrong-sum'),
      code: wrongCode,
      fixtures: [{ opId: 'sum', input: { a: 1, b: 2 }, expectedOutput: { sum: 3 } }],
    });
    expect(wrongDraft.status).toBe('draft');
    const wrongRes = await evo.runDraftTests(wrongDraft.proposalId);
    expect(wrongRes.status).toBe('test_failed');
    expect(wrongRes.ok).toBe(false);
    expect(wrongRes.report.mode).toBe('subprocess_sandbox');
    expect(wrongRes.failures[0].error).toMatch(/不符/);

    // 2. Pure compute connector passes real child execution AND does not inherit host *_SECRET / *_TOKEN env vars.
    process.env.PIG_SANDBOX_TEST_SECRET = 'super-secret-host-value-999';
    try {
      const envProbeCode = [
        'export async function executeOp(opId, input) {',
        '  const list = String(input.text || "").split(/\\s+/).filter(Boolean);',
        '  return { ok: true, output: { count: list.length, leakedSecret: process.env.PIG_SANDBOX_TEST_SECRET ?? null, pid: process.pid } };',
        '}',
      ].join('\n');
      const goodDraft = evo.proposeConnectorDraft({
        connectorId: 'pure-count',
        spec: baseManifest('pure-count'),
        code: envProbeCode,
        fixtures: [{ opId: 'count', input: { text: 'a b c' }, expectedOutput: { count: 3, leakedSecret: null } }],
      });
      if (goodDraft.status !== 'draft') throw new Error('draft expected');
      const goodRes = await evo.runDraftTests(goodDraft.proposalId);
      expect(goodRes.ok).toBe(true);
      expect(goodRes.report.mode).toBe('subprocess_sandbox');

      // Direct defaultSubprocessSandboxRunner call proves child pid != host pid.
      const one = await defaultSubprocessSandboxRunner(tmp, { input: { text: 'x y' }, expectedOutput: { count: 2 } }, path.join(tmp, 'evo', 'proposals', goodDraft.proposalId, 'connector.mjs'));
      expect(one.ok).toBe(true);
      expect((one.output as any).count).toBe(2);
      expect((one.output as any).pid).not.toBe(process.pid);
    } finally {
      delete process.env.PIG_SANDBOX_TEST_SECRET;
    }

    // 3. Hanging candidate is killed by timeout and reported failed (not passed or hung forever).
    const hangCode = 'export async function executeOp() { await new Promise(r => setTimeout(r, 60000)); return { ok: true }; }';
    const t0 = Date.now();
    const suite = await runSubprocessSandboxSuite(hangCode, [{ input: {} }], { timeoutMs: 1200, perFixtureTimeoutMs: 1100 });
    expect(suite.allPassed).toBe(false);
    expect(Date.now() - t0).toBeLessThan(8000);
  });

  it('researchInterface fetches real HTTP, strips script/style, caps failure honestly; generateConnectorPackage LLM & template_fallback', async () => {
    const server = http.createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<html><head><style>.secret-style{display:none}</style><script>window.evilToken="SHOULD_BE_STRIPPED"</script><script id="__NEXT_DATA__" type="application/json">{"api":"/api/calc","method":"POST"}</script></head><body><h1>Calc REST API</h1><p>Endpoint /api/calc accepts JSON a,b</p></body></html>');
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as AddressInfo).port;
    const url = `http://127.0.0.1:${port}/docs`;
    closables.push(() => new Promise<void>((resolve) => server.close(() => resolve())));

    const evo = new EvolutionCore({ dataDir: path.join(makeTmp('pig-gen-'), 'evo') });
    // Default SSRF guard rejects loopback/private/metadata targets.
    expect((await evo.researchInterface(url)).ok).toBe(false);
    const metaDoc = await evo.researchInterface('http://169.254.169.254/latest/meta-data/');
    expect(metaDoc.ok).toBe(false);

    // Explicit allowPrivateResearchHosts opt-in (test fixture server on loopback) exercises real HTML/embedded-JSON extraction.
    const evoLocal = new EvolutionCore({ dataDir: path.join(makeTmp('pig-gen-local-'), 'evo'), allowPrivateResearchHosts: true });
    const doc = await evoLocal.researchInterface(url);
    expect(doc.ok).toBe(true);
    expect(doc.text).toContain('Calc REST API');
    expect(doc.text).toContain('__NEXT_DATA__');
    expect(doc.text).toContain('/api/calc');
    expect(doc.text).not.toContain('SHOULD_BE_STRIPPED');
    expect(doc.text).not.toContain('display:none');

    const failDoc = await evoLocal.researchInterface('http://127.0.0.1:1/unreachable-doc');
    expect(failDoc.ok).toBe(false);
    expect(typeof failDoc.reason).toBe('string');

    // No provider + allowTemplateFallback=false -> PIG_CAPABILITY_UNAVAILABLE.
    await expect(evo.generateConnectorPackage({ connectorId: 'tmpl-no-fb', requirement: 'test', allowTemplateFallback: false }))
      .rejects.toMatchObject({ code: 'PIG_CAPABILITY_UNAVAILABLE' });

    // Template fallback is explicitly labeled and its generated code really executes in sandbox against its own fixtures.
    const tmpl = await evo.generateConnectorPackage({
      connectorId: 'tmpl-http-adapter',
      requirement: '对接 https://api.example.test/v1/items GET 接口',
    });
    expect(tmpl.source).toBe('template_fallback');
    expect(tmpl.fallbackReason).toBeTruthy();
    expect(tmpl.manifest.baseUrl).toBe('https://api.example.test/v1/items');
    const tmplSuite = await runSubprocessSandboxSuite(tmpl.code, tmpl.fixtures, { defaultOpId: 'extract_items' });
    expect(tmplSuite.allPassed).toBe(true);

    // Controlled fake provider (test_fixture) verifies provider.complete({ messages, temperature: 0.1, maxTokens: 4000 }) contract.
    let capturedReq: any;
    const fakeProvider = {
      complete: async (req: any) => {
        capturedReq = req;
        return { content: JSON.stringify({ manifest: baseManifest('llm-conn'), code: 'export async function executeOp(opId, input) { return { ok: true, output: { echoed: input } }; }', fixtures: [{ input: { x: 1 }, expectedOutput: { echoed: { x: 1 } } }] }), modelId: 'fake', providerId: 'fake', deployment: 'local' };
      },
    };
    const evoLlm = new EvolutionCore({ dataDir: path.join(makeTmp('pig-gen-llm-'), 'evo'), provider: fakeProvider, allowPrivateResearchHosts: true });
    const gen = await evoLlm.generateConnectorPackage({ connectorId: 'llm-conn', requirement: 'echo', interfaceUrl: url, model: 'fake-model-1' });
    expect(gen.source).toBe('llm');
    expect(Array.isArray(capturedReq.messages)).toBe(true);
    expect(capturedReq.messages[0].role).toBe('system');
    expect(capturedReq.temperature).toBe(0.1);
    expect(capturedReq.maxTokens).toBe(4000);
    expect(capturedReq.modelId).toBe('fake-model-1');
    expect(capturedReq.messages[1].content).toContain('Calc REST API');
  });

  it('distillSkillDraft calls provider.complete with object messages/maxTokens 200 and persists draft flag in Evolution KV', async () => {
    const reqs: any[] = [];
    const evo = new EvolutionCore({
      dataDir: path.join(makeTmp('pig-skill-'), 'evo'),
      provider: { complete: async (req: any) => { reqs.push(req); return { content: '冷原子真空调试技能草稿说明' }; } },
    });
    const card = await evo.distillSkillDraft([{ body: '先检查离子泵真空度再开激光器', memoryId: 'm1' }]);
    expect(card.draft).toBe(true);
    expect(reqs[0]).toMatchObject({ maxTokens: 200 });
    expect(Array.isArray(reqs[0].messages)).toBe(true);
    expect(evo.getSkillDraft(card.skillId)?.draft).toBe(true);
    expect(evo.listSkillDrafts().some((c) => c.skillId === card.skillId && c.draft === true)).toBe(true);
  });

  it('findCapabilityGaps returns explicit heuristic gaps and suggested connector specs without duplicating covered systems', () => {
    const evo = new EvolutionCore({ dataDir: path.join(makeTmp('pig-gaps-'), 'evo') });
    const r = evo.findCapabilityGaps({
      goal: '帮我看 GitHub 上的 issue，并把告警推到飞书群，顺便查天气',
      registeredCapabilities: ['connector.ext-github.list_issues'],
    });
    expect(r.source).toBe('heuristic_keywords');
    expect(r.deliveryClass).toBe('official_core');
    const ids = r.gaps.map((g: any) => g.systemId);
    expect(ids).toContain('feishu');
    expect(ids).toContain('weather');
    expect(ids).not.toContain('github');
    expect(r.suggestedConnectors[0].spec.contractVersion).toBe('1.0');
  });
});

describe('EvolutionCore 端到端闭环：一句话需求 → LLM 生成 → 子进程沙箱 → 权限/人批 → 真装 → 错误率超标真回滚', () => {
  it('closes the full loop with real ConnectorManager.executeOp hot swap and L3 rollback to previous module handle', async () => {
    const tmp = makeTmp('pig-evo-e2e-');
    const db = new SqliteDb(path.join(tmp, 'evo.db'));
    closables.push(() => db.close());

    const cmDir = path.join(tmp, 'connector-manager');
    const cm = new ConnectorManager({ connectorsDir: cmDir });
    const evoDataDir = path.join(tmp, 'evo-data');

    const cid = 'evo-word-counter';
    const makeCode = (version: string, normalCount: number) => [
      `export const manifest = ${JSON.stringify(baseManifest(cid, version))};`,
      'export async function executeOp(opId, input, ctx) {',
      "  if (opId !== 'count_words') return { ok: false, error: { code: 'OP_NOT_FOUND', retryable: false, messageSafe: 'bad op' } };",
      "  if (input && input.corrupt === true) return { ok: false, error: { code: 'UPSTREAM_CHANGED', retryable: true, messageSafe: 'production-only regression' } };",
      `  if (opId === 'count_words' && input && input.customWords) return { ok: true, output: { count: String(input.customWords).split(/\\s+/).length, impl: ${JSON.stringify(version)} } };`,
      `  return { ok: true, output: { count: ${normalCount}, impl: ${JSON.stringify(version)} } };`,
      '}',
      '',
    ].join('\n');

    // Controlled fake provider (test_fixture): first call yields v1, second call yields v2 (regression only on corrupt=true).
    let genCalls = 0;
    const fakeProvider = {
      complete: async (req: any) => {
        expect(Array.isArray(req.messages)).toBe(true);
        const isV2 = genCalls++ > 0;
        const version = isV2 ? '1.1.0' : '1.0.0';
        const expectedCount = isV2 ? 42 : 2;
        return {
          content: JSON.stringify({
            manifest: baseManifest(cid, version),
            code: makeCode(version, expectedCount),
            fixtures: [{ name: 'basic', opId: 'count_words', input: { text: 'ignored' }, expectedOutput: { count: expectedCount } }],
          }),
          modelId: 'fake-e2e-model',
          providerId: 'test-fixture',
          deployment: 'local',
        };
      },
    };

    const evo = new EvolutionCore({
      db,
      provider: fakeProvider,
      connectorManager: cm,
      dataDir: evoDataDir,
    });
    expect(evo.sandboxRunner).toBeDefined();

    // Wire real ConnectorManager outcomes into Evolution L3 metrics (lead's runtime wiring hook).
    const l3Actions: any[] = [];
    cm.setOutcomeListener((info) => {
      l3Actions.push(evo.recordConnectorOutcome(info));
    });

    // --- v1: propose without code (auto generate), sandbox test, human approve + install ---
    const draft1 = await evo.proposeConnectorDraft({
      connectorId: cid,
      requirement: '一句话需求：统计文本词数',
      spec: baseManifest(cid, '1.0.0'),
    });
    expect(draft1.status).toBe('draft');
    expect(draft1.source).toBe('llm');
    expect(genCalls).toBe(1);

    // Not installed before approval.
    const preInstall = await cm.executeOp(cid, 'count_words', { text: 'a b' });
    expect(preInstall.ok).toBe(false);
    // Note: CONNECTOR_NOT_FOUND returned via executeOp also notified outcome listener? That would add failure metric for uninstalled connector!
    // Clear metrics before real run so pre-install probe does not pollute L3 window (or check below uses >20% rate anyway).

    const t1 = await evo.runDraftTests(draft1.proposalId);
    expect(t1.ok).toBe(true);
    expect(t1.report.mode).toBe('subprocess_sandbox');

    const approve1 = await evo.approveAndStage(draft1.proposalId, { approvedBy: 'human:reviewer-bob', install: true });
    expect(approve1).toMatchObject({ ok: true, status: 'active', installed: true, activeVersion: '1.0.0' });

    const runV1 = await cm.executeOp(cid, 'count_words', { text: 'a b c' });
    expect(runV1.ok && (runV1.output as any).count).toBe(2);
    expect(runV1.ok && (runV1.output as any).impl).toBe('1.0.0');

    // --- v2: generate, sandbox test passes, human approve + install hot swaps active module ---
    const draft2 = await evo.proposeConnectorDraft({
      connectorId: cid,
      requirement: '一句话需求：升级词数统计解析器',
      spec: baseManifest(cid, '1.1.0'),
    });
    expect(draft2.status).toBe('draft');
    const t2 = await evo.runDraftTests(draft2.proposalId);
    expect(t2.ok).toBe(true);

    const approve2 = await evo.approveAndStage(draft2.proposalId, { approvedBy: 'human:reviewer-bob', install: true });
    expect(approve2).toMatchObject({ ok: true, status: 'active', installed: true, activeVersion: '1.1.0' });
    const runV2 = await cm.executeOp(cid, 'count_words', { text: 'a b c' });
    expect(runV2.ok && (runV2.output as any).impl).toBe('1.1.0');
    expect(cm.getAutoUpdateHold(cid)).toBe(false);

    // --- Production regression: feed mixed real traffic so error rate > 20% over >= 10 samples WITHOUT 3 consecutive crashes ---
    // First clear baseline metrics so pre-install CONNECTOR_NOT_FOUND and probe counts don't skew the threshold timing:
    (evo as any).resetMetrics?.(cid);
    db.raw.prepare('DELETE FROM evo_metrics WHERE connector_id = ?').run(cid);

    // Sequence: 8 ok, 2 fail (rate 0.20 not >0.20 -> continue), 1 fail (rate 3/11 = 0.27 > 0.20, max consecutive crashes = 2 < 3) -> error-rate rollback.
    const seqOk: boolean[] = [true, true, true, true, true, true, true, true, false, false, false];
    // Interleave failures so they are never 3 in a row: [ok,fail] pattern to keep consecutive_crashes <= 2:
    const interleaved: boolean[] = [true, true, true, true, false, true, false, true, true, true, false, false, false];
    // Let's compute exact metrics with interleaved: place 3 failures at indices separated: failures at positions 3, 6, 12 with >=10 total and never 3 consecutive:
    const pattern = ['ok', 'ok', 'ok', 'fail', 'ok', 'ok', 'fail', 'ok', 'ok', 'ok', 'ok', 'fail'];
    // At step 11 (before 3rd failure): total=11, failures=2, rate=0.18 (<0.2). At step 12: total=12, failures=3, rate=0.25 (>0.2), consecutive_crashes=1 (<3) -> rollback!
    const actionsSeen: any[] = [];
    for (let i = 0; i < pattern.length; i++) {
      const r = await cm.executeOp(cid, 'count_words', { corrupt: pattern[i] === 'fail' });
      if (pattern[i] === 'ok') {
        expect(r.ok).toBe(true);
        expect((r.output as any).impl).toBe('1.1.0');
      } else {
        expect(r.ok).toBe(false);
      }
      actionsSeen.push(l3Actions[l3Actions.length - 1]);
      if (i < pattern.length - 1) {
        expect(actionsSeen[actionsSeen.length - 1].action).toBe('continue');
      }
    }
    expect(actionsSeen[actionsSeen.length - 1].action).toBe('rolled_back');
    void seqOk; void interleaved; void actionsSeen;

    // Rollback in-memory previous module took effect (synchronous handle swap or resolved lastRollbackPromise).
    if (evo.lastRollbackPromise) await evo.lastRollbackPromise;
    expect(evo.getAutoUpdateHold(cid)).toBe(true);
    expect(cm.getAutoUpdateHold(cid)).toBe(true);
    expect(cm.listConnectors().find((s) => s.connectorId === cid)?.autoUpdateHold).toBe(true);

    const afterAutoRollback = await cm.executeOp(cid, 'count_words', { text: 'any' });
    expect(afterAutoRollback.ok).toBe(true);
    expect((afterAutoRollback.output as any).impl).toBe('1.0.0');
    expect((afterAutoRollback.output as any).count).toBe(2);

    // DB proposal statuses reflect truth: v1 back to active, v2 rolled_back.
    const rowV1 = db.raw.prepare('SELECT status FROM evo_proposals WHERE proposal_id = ?').get(draft1.proposalId) as any;
    const rowV2 = db.raw.prepare('SELECT status FROM evo_proposals WHERE proposal_id = ?').get(draft2.proposalId) as any;
    expect(rowV1.status).toBe('active');
    expect(rowV2.status).toBe('rolled_back');
  });

  it('L2 proposeSelfHeal hot-swaps real ConnectorManager module and reports honest failure on bad module load', async () => {
    const tmp = makeTmp('pig-evo-heal-live-');
    const cm = new ConnectorManager({ connectorsDir: path.join(tmp, 'cm') });
    const cid = 'heal-live';
    const goodV1 = [
      `export const manifest = ${JSON.stringify(baseManifest(cid, '1.0.0'))};`,
      'export async function executeOp() { return { ok: true, output: { parser: "old-buggy" } }; }',
    ].join('\n');
    const fixedCode = [
      `export const manifest = ${JSON.stringify(baseManifest(cid, '1.0.1'))};`,
      'export async function executeOp() { return { ok: true, output: { parser: "fixed-v2", healed: true } }; }',
    ].join('\n');

    const evo = new EvolutionCore({
      connectorManager: cm,
      dataDir: path.join(tmp, 'evo'),
    });
    const d = evo.proposeConnectorDraft({
      connectorId: cid,
      spec: baseManifest(cid, '1.0.0'),
      code: goodV1,
      fixtures: [{ opId: 'count_words', input: {}, expectedOutput: { parser: 'old-buggy' } }],
    });
    if (d.status !== 'draft') throw new Error('draft expected');
    await evo.runDraftTests(d.proposalId);
    await evo.approveAndStage(d.proposalId, { approvedBy: 'human:admin', install: true });
    expect(await cm.executeOp(cid, 'count_words', {})).toMatchObject({ ok: true, output: { parser: 'old-buggy' } });

    // Self-heal: prior fixture expected parser 'old-buggy' would fail on fixed code -> requires_human_approval (real fixture check!).
    const blocked = await evo.proposeSelfHeal({
      connectorId: cid,
      failureRate: 0.5,
      sampleCount: 20,
      newCode: fixedCode,
      fixtures: [{ opId: 'count_words', input: {}, expectedOutput: { parser: 'fixed-v2' } }],
      newSpec: baseManifest(cid, '1.0.1'),
      shadowRun: async () => ({ ok: true }),
    });
    expect(blocked.status).toBe('requires_human_approval');
    expect(await cm.executeOp(cid, 'count_words', {})).toMatchObject({ output: { parser: 'old-buggy' } });

    // Self-heal candidate preserving original fixture contract -> hot swaps real runtime module.
    const compatFix = [
      `export const manifest = ${JSON.stringify(baseManifest(cid, '1.0.1'))};`,
      'export async function executeOp(opId, input) {',
      "  return { ok: true, output: { parser: input?.wantFixed ? 'fixed-v2' : 'old-buggy', healed: true } };",
      '}',
    ].join('\n');
    const healed = await evo.proposeSelfHeal({
      connectorId: cid,
      failureRate: 0.5,
      sampleCount: 20,
      newCode: compatFix,
      fixtures: [{ opId: 'count_words', input: { wantFixed: true }, expectedOutput: { parser: 'fixed-v2', healed: true } }],
      newSpec: baseManifest(cid, '1.0.1'),
      shadowRun: async () => ({ ok: true }),
    });
    expect(healed.status).toBe('hot_swapped');
    expect(healed.installedInManager).toBe(true);
    const afterHeal = await cm.executeOp(cid, 'count_words', { wantFixed: true });
    expect(afterHeal.ok && (afterHeal.output as any).parser).toBe('fixed-v2');

    // Honest failure: stage broken module via proposeSelfHeal -> sandbox fails first so requires_human_approval (no fake success).
    const badHeal = await evo.proposeSelfHeal({
      connectorId: cid,
      failureRate: 0.5,
      sampleCount: 20,
      newCode: 'export function broken( {',
      fixtures: [{ opId: 'count_words', input: {}, expectedOutput: { healed: true } }],
      newSpec: baseManifest(cid, '1.0.2'),
    });
    expect(badHeal.status).toBe('requires_human_approval');
    expect(badHeal.requires_human_approval).toBe(true);
  });
});

describe('SearchCore federation, PetOrchestrator & CameraManager real capabilities', () => {
  it('SearchCore auto-builds connector channels from connectorManager, normalizes URLs with utm_ dedup, stores meta.rrfScore', async () => {
    const tmp = makeTmp('pig-search-conn-');
    const rootDir = path.join(tmp, 'files');
    fs.mkdirSync(rootDir, { recursive: true });
    fs.writeFileSync(path.join(rootDir, 'schedule-homework.txt'), '数学作业截止日期与考试安排', 'utf8');

    const cm = new ConnectorManager({});
    for (const b of createBuiltinConnectors({ allowedRoots: [rootDir] })) cm.registerBuiltinConnector(b);

    const search = new SearchCore({
      connectorManager: cm,
      connectorSearch: [
        {
          sourceId: 'web-a',
          search: async () => [{ url: 'https://EXAMPLE.com/doc/?utm_source=news&utm_medium=email&id=7', title: 'Homework Guide', snippet: 'homework deadline' }],
        },
        {
          sourceId: 'web-b',
          search: async () => [{ url: 'https://example.com/doc?id=7', title: 'Homework Guide', snippet: 'homework deadline' }],
        },
      ],
    });

    const res = await search.search({ query: '数学作业', queryExpand: true });
    expect(res.deliveryClass).toBe('official_core');
    expect(res.expandedQuery).toContain('homework');

    const webHits = res.results.filter((r) => /example\.com/i.test(r.ref));
    expect(webHits.length).toBe(1); // utm_ params & trailing slash & host case normalized -> deduplicated!
    expect(webHits[0].score).toBeGreaterThan(0);
    expect(webHits[0].score).toBeLessThanOrEqual(1);
    expect(typeof webHits[0].metadata?.rrfScore).toBe('number');
    expect(webHits[0].meta?.rrfScore).toBe(webHits[0].metadata?.rrfScore);

    // File-local search channel auto-enumerated from connectorManager.
    const fileHits = await search.search({ query: '数学作业', sources: ['connector'], queryExpand: false });
    expect(fileHits.results.some((r) => r.source === 'connector' && r.title.includes('schedule-homework'))).toBe(true);
  });

  it('PetOrchestrator: honest voiceTurn boundaries, fixture ASR/chat/TTS chain, incremental drainEvents and launchApp honesty', async () => {
    const adapter = new SoftwarePetAdapter();
    const pet = new PetOrchestrator({ adapter });

    // No ASR injected -> PIG_CAPABILITY_UNAVAILABLE, never fake transcription.
    await expect(pet.voiceTurn({ audioBase64: 'ZmFrZS13YXY=' })).rejects.toMatchObject({ code: 'PIG_CAPABILITY_UNAVAILABLE' });
    // No chat injected even with text -> PIG_CAPABILITY_UNAVAILABLE.
    await expect(pet.voiceTurn({ text: '你好' })).rejects.toMatchObject({ code: 'PIG_CAPABILITY_UNAVAILABLE' });

    // Chat without TTS -> ttsUnavailable true and tts null, bubble event emitted.
    pet.setVoiceHandlers({ chat: async (text: string) => ({ text: `收到：${text}` }) });
    const noTts = await pet.voiceTurn({ text: '你好小猪', sessionId: 's1' });
    expect(noTts).toMatchObject({ ok: true, transcript: '你好小猪', reply: '收到：你好小猪', tts: null, ttsUnavailable: true });

    // Full injected fixture chain (test_fixture ASR/LLM/TTS functions, real orchestration logic).
    const calls: string[] = [];
    const petFull = new PetOrchestrator({
      adapter: new SoftwarePetAdapter(),
      asr: async (b64: string) => { calls.push('asr:' + b64); return { text: '转写：今天有什么课' }; },
      chat: async (text: string) => { calls.push('chat:' + text); return { text: '今天有高等数学' }; },
      tts: async (text: string) => { calls.push('tts:' + text); return { audioBase64: 'AUdGVGY=', format: 'wav' }; },
    });
    const full = await petFull.voiceTurn({ audioBase64: 'UklGRg==', sessionId: 'voice-1' });
    expect(calls).toEqual(['asr:UklGRg==', 'chat:转写：今天有什么课', 'tts:今天有高等数学']);
    expect(full).toMatchObject({ ok: true, transcript: '转写：今天有什么课', reply: '今天有高等数学', audioBase64: 'AUdGVGY=', ttsUnavailable: false });

    // drainEvents incremental delivery: no loss, no repeats, carries seq & ts & pet.bubble type.
    const baseSeq = pet.drainEvents(0, 500).lastSeq;
    await pet.bubble('第一条气泡');
    await pet.reportState('happy', 'idle');
    await pet.bubble('第二条气泡');
    const first = pet.drainEvents(baseSeq, 2);
    expect(first.events.length).toBe(2);
    expect(first.events[0].value).toBe('第一条气泡');
    expect(first.lastSeq).toBe(first.events[1].seq);
    expect(first.events[0].ts).toBeTypeOf('number');
    expect(first.events.some((e) => e.type === 'pet.bubble')).toBe(true);

    const second = pet.drainEvents(first.lastSeq, 10);
    expect(second.events.length).toBe(1);
    expect(second.events[0].value).toBe('第二条气泡');
    expect(second.events[0].seq).toBeGreaterThan(first.lastSeq);
    const third = pet.drainEvents(second.lastSeq, 10);
    expect(third).toEqual({ events: [], lastSeq: second.lastSeq });

    // floatingInput via default SoftwarePetAdapter.
    const fi = await pet.floatingInput('桌面浮窗输入测试');
    expect(fi.ok).toBe(true);
    expect(adapter.events.some((e) => e.payload?.floatingInput === true)).toBe(true);

    // launchApp: adapter without app.launch never fakes ok=true.
    const barePet = new PetOrchestrator({ adapter: { state: { report: () => {} } } });
    expect(await barePet.launchApp('notepad.exe')).toEqual({ ok: false, error: 'APP_LAUNCH_UNSUPPORTED' });

    // Policy deny blocks app.launch before invoking adapter launch (no real window spawned).
    let launched = 0;
    const polPet = new PetOrchestrator({
      adapter: { ...new SoftwarePetAdapter(), state: { report: () => {} }, app: { launch: async () => { launched++; return { ok: true }; } } },
      policy: { authorize: async () => ({ allowed: false, decision: 'forbid' }) },
    });
    await expect(polPet.launchApp('notepad.exe')).rejects.toMatchObject({ code: 'PIG_FORBIDDEN' });
    expect(launched).toBe(0);
  });

  it('CameraManager: honest unavailable without backend, idle timeout auto-stop timer, saveSnapshot to DataCore and policy-checked .png path', async () => {
    const tmp = makeTmp('pig-cam-upgrade-');
    const cam = new CameraManager({ idleTimeoutMs: 300 });
    expect(cam.getBackendSupport().supported).toBe(false);
    await expect(cam.captureOnce({ source: 'virtual:none' })).rejects.toMatchObject({ code: 'PIG_CAPABILITY_UNAVAILABLE' });

    // Idle timer resets on pushFrame and closes session after inactivity, turning privacy indicator off.
    const indHistory: any[] = [];
    cam.onIndicatorChange((ind) => indHistory.push(ind));
    const sid = cam.startCapture({ source: 'virtual:webcam', purpose: 'study', userInitiated: true, authorized: true });
    cam.pushFrame(sid, Buffer.from('frame-1'));
    await sleep(180);
    expect(cam.getIndicatorState().active).toBe(true); // not yet idle from last frame
    cam.pushFrame(sid, Buffer.from('frame-2')); // resets timer
    await sleep(200);
    expect(cam.getIndicatorState().active).toBe(true); // 200ms since last frame < 300ms
    await sleep(200);
    expect(cam.getIndicatorState().active).toBe(false);
    expect(cam.getLastCloseReason(sid)).toBe('idle_timeout');
    expect(indHistory[indHistory.length - 1].active).toBe(false);
    expect(() => cam.pushFrame(sid, Buffer.from('late'))).toThrow();

    // Ffmpeg backend probe returns structured honest support info without starting any camera.
    const ff = new FfmpegCameraBackend();
    const support = ff.isSupported();
    expect(typeof support.supported).toBe('boolean');
    if (!support.supported) expect(support.reason).toBeTruthy();

    // DataCore snapshot: save as kind='image' Object and read bytes back via ObjectRef.
    const dc = new DataCore({ dir: path.join(tmp, 'data-core'), nodeId: 'cam-node', defaultPrincipal: 'cam-owner' });
    closables.push(() => dc.close());
    const policyCalls: any[] = [];
    const policy = {
      authorize: async (req: any) => { policyCalls.push(req); return { allowed: true, decision: 'policy_allow' }; },
    };
    const cam2 = new CameraManager({ idleTimeoutMs: 10_000, dataCore: dc, policy });
    const sid2 = cam2.startCapture({ source: 'virtual:cam', authorized: true });
    const pngBytes = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
    cam2.pushFrame(sid2, pngBytes, { seq: 1 });
    const snapDc = await cam2.saveSnapshot(sid2, 'captures', { authorized: true });
    expect(snapDc.ok).toBe(true);
    expect(snapDc.ref).toMatch(/^pig:\/\/captures\//);
    expect(snapDc.dataCoreRef).toBe(snapDc.ref);
    const readBack = dc.readObject(snapDc.ref, { verifyAcl: false });
    expect(Buffer.compare(readBack.data!, pngBytes)).toBe(0);
    expect(readBack.meta.kind).toBe('image');
    expect(policyCalls.some((p) => p.action === 'camera.snapshot.save')).toBe(true);

    // Local .png path enforcement + policy authorize called.
    const outDir = path.join(tmp, 'snapshots');
    const snapFile = await cam2.saveSnapshot(sid2, outDir, { authorized: true, fileName: 'my-snap.raw' });
    expect(snapFile.filePath.endsWith('.png')).toBe(true);
    expect(fs.existsSync(snapFile.filePath)).toBe(true);

    // Unauthorized save throws without writing to disk.
    expect(() => cam2.saveSnapshot(sid2, outDir, { authorized: false })).toThrow(PigException);
    cam2.close();
    expect(cam2.getIndicatorState().active).toBe(false);
  });
});
