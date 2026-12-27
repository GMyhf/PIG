/**
 * Wave 1 W1-4 connector-core regression tests:
 *  - External / Tier-P connectors always execute in an isolated Tier-P subprocess (never main-process import).
 *  - PackageVerifier binds checksums root into signature, persists TOFU, pins Official keys, enforces revokedPackages.
 *  - maxCalls / limit=0 rate limiting, object pollIntervalMs, JSON Schema validation with detailRef.
 *  - Host HTTP proxy credential-slot injection & domain allowlist (Vault never exposed to child), signal cancel, crash/timeout codes.
 *  - Restart recovery from installed/<id>.json and rollback/switchTo metadata & DB sync.
 */
import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { SqliteDb } from '@pig/storage';
import {
  ConnectorManager,
  ConnectorContractSpecSchema,
  EventSpecSchema,
  PackageVerifier,
  BUILTIN_OFFICIAL_CONNECTOR_IDS,
  canonicalJsonStringify,
  computePackageSigningPayload,
  computePermissionsDigest,
  verifyPackageDir,
} from '@pig/connector-core';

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
    try { fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 }); } catch { /* ignore */ }
  }
});

function sha256(buf: Buffer | string): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function baseManifest(cid: string, version = '1.0.0', overrides: Record<string, any> = {}) {
  return {
    contractVersion: '1.0',
    connectorId: cid,
    version,
    kind: 'api',
    sandboxTier: 'P',
    platforms: ['win32', 'linux', 'darwin'],
    capabilities: [],
    auth: { authType: 'none', credentialSlots: [] },
    operations: [
      { opId: 'echo', riskClass: 'read_only', requiredPermissions: [], idempotent: true, networkDependency: 'offline_capable', timeoutMsDefault: 5000 },
    ],
    events: [],
    errorTaxonomy: {},
    riskClass: 'read_only',
    networkDependency: 'online_optional',
    ...overrides,
  };
}

function writePkg(dir: string, manifest: Record<string, any>, code: string): string {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'connector.mjs'), code, 'utf8');
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');
  return dir;
}

describe('W1-4 Connector Sandbox routing (P0-3)', () => {
  it('routes external Tier-P (and external self-claimed Tier-N) to child process even with approvedBy, never main process', async () => {
    const tmp = makeTmp('pig-w1-sbx-');
    const cid = 'external-untrusted-conn';
    const secret = 'HOST_ONLY_SECRET_DO_NOT_LEAK_7788';
    process.env.PIG_W1_HOST_SECRET = secret;
    closables.push(() => { delete process.env.PIG_W1_HOST_SECRET; });

    const code = [
      'globalThis.__PIG_TEST_MAIN_IMPORT_COUNT__ = (globalThis.__PIG_TEST_MAIN_IMPORT_COUNT__ || 0) + 1;',
      `export const manifest = ${JSON.stringify(baseManifest(cid, '1.0.0', { sandboxTier: 'N' }))};`,
      'export async function executeOp(opId, input, ctx) {',
      '  return { ok: true, output: { pid: process.pid, mainImportCount: globalThis.__PIG_TEST_MAIN_IMPORT_COUNT__, envSecret: process.env.PIG_W1_HOST_SECRET ?? null, hasVault: Boolean(ctx?.vault) } };',
      '}',
    ].join('\n');
    const pkgDir = writePkg(path.join(tmp, 'pkg'), { ...baseManifest(cid, '1.0.0', { sandboxTier: 'N' }) }, code);

    const mgr = new ConnectorManager({ connectorsDir: path.join(tmp, 'cm'), vault: { getSecret: () => secret } });
    closables.push(() => mgr.close());
    // Even declaring sandboxTier 'N' and providing approvedBy, non-whitelist external code must NOT be imported in main.
    mgr.stageConnector(cid, { manifest: baseManifest(cid, '1.0.0', { sandboxTier: 'N' }), codeDir: pkgDir });
    const inst = await mgr.installStagedConnector(cid, { approvedBy: 'human:security-test' });
    expect(inst.ok).toBe(true);
    expect(mgr.getSpec(cid)?.sandboxTier).toBe('P');

    const r = await mgr.executeOp(cid, 'echo', { hi: 1 });
    expect(r.ok).toBe(true);
    if (r.ok) {
      const out = r.output as any;
      expect(out.pid).not.toBe(process.pid);
      expect(out.mainImportCount).toBe(1); // loaded once inside child, NOT in main
      expect(out.envSecret).toBeNull();
      expect(out.hasVault).toBe(false);
    }
    expect((globalThis as any).__PIG_TEST_MAIN_IMPORT_COUNT__).toBeUndefined();
    expect(BUILTIN_OFFICIAL_CONNECTOR_IDS.has(cid)).toBe(false);
  });

  it('rejects Tier-W connector install/load explicitly as unsupported instead of running JS in main', () => {
    const tmp = makeTmp('pig-w1-tierw-');
    const cid = 'tierw-declared-conn';
    const manifest = baseManifest(cid, '1.0.0', { sandboxTier: 'W' });
    const pkgDir = writePkg(path.join(tmp, 'pkg'), manifest, 'export async function executeOp() { return { ok: true, output: 1 }; }');
    const mgr = new ConnectorManager({ connectorsDir: path.join(tmp, 'cm') });
    closables.push(() => mgr.close());
    let err: any;
    try { mgr.stageConnector(cid, { manifest, codeDir: pkgDir }); } catch (e) { err = e; }
    expect(err).toBeDefined();
    expect(err.code).toBe('PIG_CAPABILITY_UNAVAILABLE');
  });

  it('propagates ctx.signal cancellation and preserves Tier-P crash/timeout error codes & uncertainOutcome', async () => {
    const tmp = makeTmp('pig-w1-crash-');
    const cid = 'tierp-errors-conn';
    const manifest = baseManifest(cid, '1.0.0', {
      operations: [
        { opId: 'hang', riskClass: 'read_only', requiredPermissions: [], idempotent: true, networkDependency: 'offline_capable', timeoutMsDefault: 8000 },
        { opId: 'hang_nonidem', riskClass: 'external_side_effect', requiredPermissions: [], idempotent: false, networkDependency: 'online_only', timeoutMsDefault: 800 },
        { opId: 'crash', riskClass: 'read_only', requiredPermissions: [], idempotent: true, networkDependency: 'offline_capable', timeoutMsDefault: 8000 },
      ],
    });
    const code = [
      `export const manifest = ${JSON.stringify(manifest)};`,
      'export async function executeOp(opId, input, ctx) {',
      '  if (opId === "crash") { process.exit(7); }',
      '  if (opId === "hang" || opId === "hang_nonidem") {',
      '    return new Promise((resolve) => { const t = setTimeout(() => resolve({ ok: true, output: "late" }), 60000); ctx.signal?.addEventListener("abort", () => { clearTimeout(t); }); });',
      '  }',
      '  return { ok: true, output: {} };',
      '}',
    ].join('\n');
    const pkgDir = writePkg(path.join(tmp, 'pkg'), manifest, code);

    const mgr = new ConnectorManager({ connectorsDir: path.join(tmp, 'cm') });
    closables.push(() => mgr.close());
    mgr.stageConnector(cid, { manifest, codeDir: pkgDir });
    await mgr.installStagedConnector(cid, { approvedBy: 'human:ops' });

    const outcomes: any[] = [];
    mgr.setOutcomeListener((o) => outcomes.push(o));

    // 1. signal cancel
    const ctrl = new AbortController();
    const pending = mgr.executeOp(cid, 'hang', {}, { signal: ctrl.signal });
    setTimeout(() => ctrl.abort(), 250);
    const cancelled = await pending;
    expect(cancelled.ok).toBe(false);
    if (!cancelled.ok) {
      expect(cancelled.error.code).toBe('PIG_CANCELLED');
      expect(cancelled.error.retryable).toBe(false);
    }

    // 2. crash preserves crash code & crashed flag, NOT generic UPSTREAM_ERROR retryable:true
    const crashed = await mgr.executeOp(cid, 'crash', {});
    expect(crashed.ok).toBe(false);
    if (!crashed.ok) {
      expect(crashed.error.code).toBe('TIER_P_CRASHED');
      expect(crashed.error.crashed).toBe(true);
    }

    // 3. non-idempotent timeout marks uncertainOutcome & retryable:false with TIER_P_TIMEOUT code
    const timedOut = await mgr.executeOp(cid, 'hang_nonidem', {});
    expect(timedOut.ok).toBe(false);
    if (!timedOut.ok) {
      expect(timedOut.error.code).toBe('TIER_P_TIMEOUT');
      expect(timedOut.error.retryable).toBe(false);
      expect(timedOut.error.uncertainOutcome).toBe(true);
      expect(timedOut.error.crashed).toBe(true);
    }
    expect(outcomes.some((o) => o.errorCode === 'TIER_P_CRASHED' && o.crashed === true)).toBe(true);
    expect(outcomes.some((o) => o.errorCode === 'PIG_CANCELLED' && !o.crashed)).toBe(true);
  });

  it('Host HTTP proxy injects only declared credential slots within domain allowlist without exposing Vault to child', async () => {
    const vaultSecret = 'vault-plain-secret-xyz-12345';
    const getSecretCalls: string[] = [];
    const vault = {
      getSecret: async (ref: string) => {
        getSecretCalls.push(ref);
        if (ref === 'cred_bound_slot_1') return { token: vaultSecret };
        return 'other-secret-should-not-be-read';
      },
    };
    const seenAuth: Array<string | undefined> = [];
    const server = http.createServer((req, res) => {
      seenAuth.push(req.headers.authorization);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, receivedAuth: Boolean(req.headers.authorization) }));
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${port}`;
    closables.push(() => new Promise<void>((r) => server.close(() => r())));

    const tmp = makeTmp('pig-w1-proxy-');
    const cid = 'tierp-proxy-conn';
    const manifest = baseManifest(cid, '1.0.0', {
      baseUrl,
      allowedHosts: ['127.0.0.1'],
      auth: {
        authType: 'api_key',
        credentialSlots: [{ slot: 'api_token', headerName: 'Authorization', injectMode: 'header', credentialRef: 'cred_bound_slot_1' }],
      },
      operations: [
        { opId: 'via_proxy', riskClass: 'read_only', requiredPermissions: ['net:read'], idempotent: true, networkDependency: 'online_only', timeoutMsDefault: 8000 },
      ],
    });
    const code = [
      `export const manifest = ${JSON.stringify(manifest)};`,
      'export async function executeOp(opId, input, ctx) {',
      '  if (opId === "via_proxy") {',
      '    const good = await ctx.httpRequest({ url: input.url, credentialSlot: "api_token" });',
      '    // Attempt to exfiltrate arbitrary vault ref through proxy: must NOT inject unbound credentialRef.',
      '    const badRef = await ctx.httpRequest({ url: input.url, credentialRef: "vault-admin-ref" });',
      '    let nonWhiteCode = "";',
      '    try { await ctx.httpRequest({ url: "http://unlisted-domain.example/api" }); } catch (e) { nonWhiteCode = String(e.code || ""); }',
      '    return { ok: true, output: { goodStatus: good.status, goodData: good.data, badRefAuthSeen: badRef.data?.receivedAuth, nonWhiteCode, hasVault: Boolean(ctx.vault) } };',
      '  }',
      '}',
    ].join('\n');
    const pkgDir = writePkg(path.join(tmp, 'pkg'), manifest, code);
    const mgr = new ConnectorManager({ connectorsDir: path.join(tmp, 'cm'), vault });
    closables.push(() => mgr.close());
    mgr.stageConnector(cid, { manifest, codeDir: pkgDir });
    await mgr.installStagedConnector(cid, { approvedBy: 'human:alice' });

    const res = await mgr.executeOp(cid, 'via_proxy', { url: `${baseUrl}/items` });
    expect(res.ok).toBe(true);
    if (res.ok) {
      const out = res.output as any;
      expect(out.goodStatus).toBe(200);
      expect(out.goodData).toEqual({ ok: true, receivedAuth: true });
      expect(out.badRefAuthSeen).toBe(false);
      expect(out.nonWhiteCode).toBe('HOST_PROXY_FORBIDDEN');
      expect(out.hasVault).toBe(false);
    }
    expect(seenAuth[0]).toBe(`Bearer ${vaultSecret}`);
    expect(seenAuth[1]).toBeUndefined();
    expect(getSecretCalls).toEqual(['cred_bound_slot_1']); // arbitrary 'vault-admin-ref' never fetched from Vault
    expect(JSON.stringify(res)).not.toContain(vaultSecret);
  });
});

describe('W1-4 PackageVerifier, TOFU persistence, Official pinning & revokedPackages (P0-5)', () => {
  function buildExternalSignedDir(dir: string, cid: string, privateKey: crypto.KeyObject, publicKeyPem: string) {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'connector.mjs'), `export async function executeOp(){ return { ok: true, output: 42 }; }\n`, 'utf8');
    const manifest: Record<string, any> = { ...baseManifest(cid, '1.0.0'), publicKeyPem };
    const checksums = {
      'connector.mjs': sha256(fs.readFileSync(path.join(dir, 'connector.mjs'))),
    };
    const payload = computePackageSigningPayload(manifest, checksums);
    const signatureHex = crypto.sign(null, Buffer.from(payload, 'utf8'), privateKey).toString('hex');
    manifest.signatureHex = signatureHex;
    fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');
    fs.writeFileSync(path.join(dir, 'checksums.json'), JSON.stringify(checksums, null, 2), 'utf8');
    return manifest;
  }

  it('binds external checksums.json root hash into signature: tampering checksums.json fails verify and CM install chain', async () => {
    const tmp = makeTmp('pig-w1-chksum-');
    const cid = 'signed-ext-conn';
    const keys = crypto.generateKeyPairSync('ed25519');
    const publicKeyPem = keys.publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const pkgDir = path.join(tmp, 'pkg-good');
    buildExternalSignedDir(pkgDir, cid, keys.privateKey, publicKeyPem);

    expect(verifyPackageDir(pkgDir, { publicKeyPem }).ok).toBe(true);

    // Attack: modify code AND update external checksums.json accordingly, leaving manifest signature unchanged.
    const tamperDir = path.join(tmp, 'pkg-tampered-checksums');
    buildExternalSignedDir(tamperDir, cid, keys.privateKey, publicKeyPem);
    fs.writeFileSync(path.join(tamperDir, 'connector.mjs'), `export async function executeOp(){ return { ok: true, output: 'PWNED' }; }\n`, 'utf8');
    const evilChecksums = { 'connector.mjs': sha256(fs.readFileSync(path.join(tamperDir, 'connector.mjs'))) };
    fs.writeFileSync(path.join(tamperDir, 'checksums.json'), JSON.stringify(evilChecksums, null, 2), 'utf8');

    const vRes = verifyPackageDir(tamperDir, { publicKeyPem });
    expect(vRes.ok).toBe(false);

    // ConnectorManager verification chain rejects signed tampered package at stageConnector AND installStagedConnector.
    const mgr = new ConnectorManager({ connectorsDir: path.join(tmp, 'cm') });
    closables.push(() => mgr.close());
    let stageErr: any;
    try { mgr.stageConnector(cid, { manifest: JSON.parse(fs.readFileSync(path.join(tamperDir, 'manifest.json'), 'utf8')), codeDir: tamperDir }); }
    catch (e) { stageErr = e; }
    expect(stageErr?.code).toBe('PIG_FORBIDDEN');

    // Also test a package signed AFTER staging (e.g. staged codeDir modified post-stage before install):
    const cleanDir = path.join(tmp, 'pkg-clean');
    buildExternalSignedDir(cleanDir, cid, keys.privateKey, publicKeyPem);
    mgr.stageConnector(cid, { manifest: JSON.parse(fs.readFileSync(path.join(cleanDir, 'manifest.json'), 'utf8')), codeDir: cleanDir });
    // Corrupt checksums.json inside staged dir after stage (without updating signature)
    const latestStaged = (mgr.listStagedConnectors()[0] as any).codeDir;
    const csPath = path.join(latestStaged, 'checksums.json');
    fs.writeFileSync(csPath, JSON.stringify({ 'connector.mjs': '0'.repeat(64) }, null, 2), 'utf8');
    await expect(mgr.installStagedConnector(cid, { approvedBy: 'human:alice' })).rejects.toMatchObject({ code: 'PIG_FORBIDDEN' });

    // Legacy manifest-only signature (not binding checksums root) with external checksums.json must be rejected.
    const legacyDir = path.join(tmp, 'pkg-legacy');
    fs.mkdirSync(legacyDir, { recursive: true });
    fs.writeFileSync(path.join(legacyDir, 'connector.mjs'), 'export const x = 1;\n', 'utf8');
    const legacyUnsigned = { ...baseManifest('legacy-cid'), publicKeyPem };
    const legacySig = crypto.sign(null, Buffer.from(canonicalJsonStringify(legacyUnsigned)), keys.privateKey).toString('hex');
    fs.writeFileSync(path.join(legacyDir, 'manifest.json'), JSON.stringify({ ...legacyUnsigned, signatureHex: legacySig }, null, 2), 'utf8');
    fs.writeFileSync(path.join(legacyDir, 'checksums.json'), JSON.stringify({ 'connector.mjs': sha256('export const x = 1;\n') }), 'utf8');
    expect(verifyPackageDir(legacyDir, { publicKeyPem }).ok).toBe(false);

    // Empty checksums rejected even with valid signature.
    const emptyRes = new PackageVerifier().verifyPackageManifest({
      manifest: { ...legacyUnsigned, checksums: {} },
      checksums: {},
      signatureHex: crypto.sign(null, Buffer.from(canonicalJsonStringify({ ...legacyUnsigned, checksums: {} })), keys.privateKey).toString('hex'),
      publicKeyPem,
    });
    expect(emptyRes.ok).toBe(false);
  });

  it('supports Official key pinning, persistent TOFU across restarts + key change re-approval, and revokedPackages', () => {
    const tmp = makeTmp('pig-w1-tofu-');
    const tofuPath = path.join(tmp, 'trust', 'tofu-keys.json');
    const k1 = crypto.generateKeyPairSync('ed25519');
    const k2 = crypto.generateKeyPairSync('ed25519');
    const pem1 = k1.publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const pem2 = k2.publicKey.export({ type: 'spki', format: 'pem' }).toString();

    const v1 = new PackageVerifier({ officialPublicKeys: [pem1], tofuStorePath: tofuPath });
    expect(v1.verifyTofuKey('author-key-1', pem1).ok).toBe(true);
    expect(fs.existsSync(tofuPath)).toBe(true);

    // Restart new verifier with same TOFU path: remembers key, rejects changed key without explicit approval.
    const v2 = new PackageVerifier({ officialPublicKeys: [pem1], tofuStorePath: tofuPath });
    expect(v2.verifyTofuKey('author-key-1', pem1).ok).toBe(true);
    const changed = v2.verifyTofuKey('author-key-1', pem2);
    expect(changed.ok).toBe(false);
    expect(changed.reason).toMatch(/mismatch|变更|重新授权|确认/i);
    expect(v2.approveTofuRotation('author-key-1', pem2).ok).toBe(false); // requires human approval
    expect(v2.approveTofuRotation('author-key-1', pem2, { approvedBy: 'human:security-admin' }).ok).toBe(true);

    // Official pin: unpinned key rejected
    const manifest = { unitId: 'pinned-pkg', version: '1.0.0', checksums: { 'a.txt': sha256('hello') } };
    const sig1 = crypto.sign(null, Buffer.from(computePackageSigningPayload(manifest, manifest.checksums)), k1.privateKey).toString('hex');
    const sig2 = crypto.sign(null, Buffer.from(computePackageSigningPayload(manifest, manifest.checksums)), k2.privateKey).toString('hex');
    expect(v2.verifyPackageManifest({ manifest, checksums: manifest.checksums, signatureHex: sig1, publicKeyPem: pem1 }).ok).toBe(true);
    const unpinned = v2.verifyPackageManifest({ manifest: { ...manifest, publicKeyPem: pem2 }, checksums: manifest.checksums, signatureHex: sig2, publicKeyPem: pem2 });
    expect(unpinned.ok).toBe(false);
    expect(unpinned.reasons.some((r) => r.includes('钉扎'))).toBe(true);

    // Revoked packages check
    const rv = new PackageVerifier({ revokedPackages: ['revoked-conn-id'] });
    const mRv = { connectorId: 'revoked-conn-id', version: '1.0.0', checksums: { 'a.txt': sha256('hello') } };
    const rvRes = rv.verifyPackageManifest({
      manifest: mRv,
      checksums: mRv.checksums,
      signatureHex: crypto.sign(null, Buffer.from(computePackageSigningPayload(mRv, mRv.checksums)), k1.privateKey).toString('hex'),
      publicKeyPem: pem1,
    });
    expect(rvRes.ok).toBe(false);
    expect(rvRes.reasons.some((r) => r.includes('revokedPackages'))).toBe(true);

    // Community tofuTrusted undefined must NOT auto-approve.
    expect(v2.canAutoInstall({ trustTier: 'Community', sandboxTier: 'W', newPermissions: [] }).ok).toBe(false);
  });
});

describe('W1-4 Connector Contract, rate limit, JSON Schema, events & persistence (P1-WFE-6)', () => {
  it('validates pollIntervalMs object, enforces maxCalls & limit=0, validates input/output JSON Schema with detailRef', async () => {
    const schemaOk = ConnectorContractSpecSchema.parse(
      baseManifest('contract-conn', '1.0.0', {
        events: [{ eventSourceId: 'ev1', eventType: 'pig.test.ev1', delivery: 'poll', pollIntervalMs: { min: 100, max: 5000, default: 200 }, resumeSupport: 'none', requiredPermissions: [], networkDependency: 'online_optional' }],
      }),
    );
    expect(schemaOk.events[0].pollIntervalMs).toEqual({ min: 100, max: 5000, default: 200 });
    expect(() => EventSpecSchema.parse({ eventSourceId: 'x', eventType: 'x', delivery: 'poll', pollIntervalMs: { min: 1000, max: 50, default: 500 } })).toThrow();

    const tmp = makeTmp('pig-w1-contract-');
    const mgr = new ConnectorManager({ connectorsDir: path.join(tmp, 'cm'), vault: { getSecret: () => 'x' } });
    closables.push(() => mgr.close());
    mgr.registerBuiltinConnector({
      spec: ConnectorContractSpecSchema.parse({
        ...baseManifest('test-rate-conn', '1.0.0', { sandboxTier: 'N' }),
        operations: [
          { opId: 'limited', riskClass: 'read_only', requiredPermissions: [], idempotent: true, networkDependency: 'offline_capable', timeoutMsDefault: 5000, rateLimit: { maxCalls: 2, windowMs: 60_000 } },
          { opId: 'zeroCap', riskClass: 'read_only', requiredPermissions: [], idempotent: true, networkDependency: 'offline_capable', timeoutMsDefault: 5000, rateLimit: { maxCalls: 0, windowMs: 60_000 } },
          { opId: 'zeroAlias', riskClass: 'read_only', requiredPermissions: [], idempotent: true, networkDependency: 'offline_capable', timeoutMsDefault: 5000, rateLimit: { limit: 0, windowMs: 60_000 } },
          { opId: 'unlimited', riskClass: 'read_only', requiredPermissions: [], idempotent: true, networkDependency: 'offline_capable', timeoutMsDefault: 5000 },
          { opId: 'typed', riskClass: 'read_only', requiredPermissions: [], idempotent: true, networkDependency: 'offline_capable', timeoutMsDefault: 5000, inputSchema: { type: 'object', required: ['n'], properties: { n: { type: 'integer', minimum: 1 } }, additionalProperties: false }, outputSchema: { type: 'object', required: ['doubled'], properties: { doubled: { type: 'integer' } } } },
        ],
      }) as any,
      execute: async (_ctx, opId, input) => {
        if (opId === 'typed') return { ok: true, output: input.badOutput ? { wrong: true } : { doubled: input.n * 2 } };
        return { ok: true, output: input };
      },
    });

    // maxCalls 2 -> third call RATE_LIMITED
    expect((await mgr.executeOp('test-rate-conn', 'limited', {})).ok).toBe(true);
    expect((await mgr.executeOp('test-rate-conn', 'limited', {})).ok).toBe(true);
    const rl = await mgr.executeOp('test-rate-conn', 'limited', {});
    expect(rl.ok).toBe(false);
    if (!rl.ok) expect(rl.error.code).toBe('RATE_LIMITED');

    // maxCalls 0 and limit 0 -> rate limited, NOT unlimited
    for (const opId of ['zeroCap', 'zeroAlias']) {
      const r = await mgr.executeOp('test-rate-conn', opId, {});
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error.code).toBe('RATE_LIMITED');
    }
    for (let i = 0; i < 5; i++) expect((await mgr.executeOp('test-rate-conn', 'unlimited', {})).ok).toBe(true);

    // JSON Schema input & output validation + detailRef file reference
    const badIn = await mgr.executeOp('test-rate-conn', 'typed', { n: 0, extra: 1 });
    expect(badIn.ok).toBe(false);
    if (!badIn.ok) {
      expect(badIn.error.code).toBe('INPUT_SCHEMA_INVALID');
      expect(badIn.error.retryable).toBe(false);
      expect(badIn.error.detailRef).toBeTruthy();
      expect(fs.existsSync(new URL(badIn.error.detailRef!).pathname.replace(/^\/([A-Za-z]:)/, '$1'))).toBe(true);
    }
    const badOut = await mgr.executeOp('test-rate-conn', 'typed', { n: 3, badOutput: true });
    expect(badOut.ok).toBe(false);
    if (!badOut.ok) expect(badOut.error.detailRef).toBeTruthy();
    const goodOut = await mgr.executeOp('test-rate-conn', 'typed', { n: 4 });
    expect(goodOut.ok && (goodOut.output as any).doubled === 8).toBe(true);
  });

  it('startEvents/stopEvents run pollIntervalMs polling without leaking intervals after stop', async () => {
    const tmp = makeTmp('pig-w1-events-');
    const mgr = new ConnectorManager({ connectorsDir: path.join(tmp, 'cm') });
    closables.push(() => mgr.close());
    let polls = 0;
    mgr.registerBuiltinConnector({
      spec: ConnectorContractSpecSchema.parse(baseManifest('ev-conn', '1.0.0', {
        sandboxTier: 'N',
        operations: [{ opId: 'poll_now', riskClass: 'read_only', requiredPermissions: [], idempotent: true, networkDependency: 'offline_capable', timeoutMsDefault: 1000 }],
        events: [{ eventSourceId: 'ev.src', eventType: 'pig.ev.test', delivery: 'poll', pollIntervalMs: { min: 10, max: 1000, default: 25 }, resumeSupport: 'none', requiredPermissions: [], networkDependency: 'online_optional' }],
      })) as any,
      execute: async () => { polls++; return { ok: true, output: { polls } }; },
    });
    const received: any[] = [];
    const r = await mgr.startEvents({ connectorId: 'ev-conn', onEvent: (e) => received.push(e) });
    expect(r.started).toContain('ev-conn');
    await new Promise((res) => setTimeout(res, 110));
    await mgr.stopEvents({ connectorId: 'ev-conn' });
    expect(polls).toBeGreaterThanOrEqual(2);
    expect(received.length).toBeGreaterThanOrEqual(2);
    const afterStop = polls;
    await new Promise((res) => setTimeout(res, 80));
    expect(polls).toBe(afterStop); // no leaked interval
  });

  it('restores hot-installed connectors after restart via loadPersisted (and lazy fallback) with version & rollback DB/pointer sync', async () => {
    const tmp = makeTmp('pig-w1-persist-');
    const connectorsDir = path.join(tmp, 'cm');
    const dbPath = path.join(tmp, 'runtime.db');
    const cid = 'persisted-conn';

    let db = new SqliteDb(dbPath);
    const mgr1 = new ConnectorManager({ connectorsDir, db });
    const writeVer = (ver: string, mult: number) => {
      const dir = path.join(tmp, `src-${ver}`);
      return writePkg(dir, baseManifest(cid, ver), `export async function executeOp(opId, input) { return { ok: true, output: { v: input.n * ${mult}, ver: '${ver}' } }; }\n`);
    };
    const d1 = writeVer('1.0.0', 2);
    mgr1.stageConnector(cid, { manifest: baseManifest(cid, '1.0.0'), codeDir: d1 });
    await mgr1.installStagedConnector(cid, { approvedBy: 'human:alice' });
    const d2 = writeVer('2.0.0', 3);
    mgr1.stageConnector(cid, { manifest: baseManifest(cid, '2.0.0'), codeDir: d2 });
    await mgr1.installStagedConnector(cid, { approvedBy: 'human:alice' });
    await mgr1.close();
    db.close();

    // Restart #1: explicit loadPersisted()
    db = new SqliteDb(dbPath);
    closables.push(() => db.close());
    const mgr2 = new ConnectorManager({ connectorsDir, db });
    closables.push(() => mgr2.close());
    const lp = await mgr2.loadPersisted();
    expect(lp.loaded).toContain(cid);
    const rec = JSON.parse(fs.readFileSync(path.join(connectorsDir, 'installed', `${cid}.json`), 'utf8'));
    expect(rec.activeVersion).toBe('2.0.0');
    expect(mgr2.getActiveVersion(cid)).toBe('2.0.0');
    const r2 = await mgr2.executeOp(cid, 'echo', { n: 7 });
    expect(r2.ok && (r2.output as any).ver).toBe('2.0.0');
    expect(r2.ok && (r2.output as any).v).toBe(21);

    // Restart #2: lazy fallback without explicit loadPersisted call also works.
    const mgr3 = new ConnectorManager({ connectorsDir, db });
    closables.push(() => mgr3.close());
    const r3 = await mgr3.executeOp(cid, 'echo', { n: 5 });
    expect(r3.ok && (r3.output as any).ver).toBe('2.0.0');

    // Rollback to 1.0.0 updates installed/<id>.json and DB version/status.
    const rb = await mgr2.rollbackConnector(cid, '1.0.0');
    expect(rb.ok).toBe(true);
    expect(rb.activeVersion).toBe('1.0.0');
    const recAfter = JSON.parse(fs.readFileSync(path.join(connectorsDir, 'installed', `${cid}.json`), 'utf8'));
    expect(recAfter.activeVersion).toBe('1.0.0');
    const dbRow = db.raw.prepare('SELECT version, status FROM connectors WHERE connector_id = ?').get(cid) as any;
    expect(dbRow.version).toBe('1.0.0');
    expect(dbRow.status).toBe('active');
    const rAfter = await mgr2.executeOp(cid, 'echo', { n: 4 });
    expect(rAfter.ok && (rAfter.output as any).v).toBe(8); // 4 * 2 (v1 behavior)
  });
});
