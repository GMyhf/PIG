import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { SqliteDb } from '@pig/storage';
import {
  ConnectorContractSpecSchema,
  ConnectorManager,
  TierPConnectorHost,
  WasmSandbox,
  PackageVerifier,
  computePermissionsDigest,
  canonicalJsonStringify,
} from '../src/index.js';
import type { ConnectorContractSpec } from '../src/index.js';

function makeSpec(overrides: Partial<ConnectorContractSpec> = {}): ConnectorContractSpec {
  return ConnectorContractSpecSchema.parse({
    contractVersion: '1.0',
    connectorId: 'test-conn',
    kind: 'api',
    sandboxTier: 'N',
    platforms: ['win32'],
    capabilities: [],
    operations: [
      {
        opId: 'ping',
        riskClass: 'read_only',
        requiredPermissions: ['net:read'],
        idempotent: true,
        networkDependency: 'offline_capable',
        timeoutMsDefault: 5000,
      },
    ],
    events: [],
    errorTaxonomy: {
      UPSTREAM_CHANGED: { retryable: false },
      AUTH_EXPIRED: { retryable: false },
    },
    riskClass: 'read_only',
    networkDependency: 'offline_capable',
    ...overrides,
  }) as ConnectorContractSpec;
}

describe('ConnectorContractSpecSchema & permissionsDigest', () => {
  it('validates spec fields and sandboxTier N for builtin native connectors', () => {
    expect(() => makeSpec()).not.toThrow();
    expect(() => ConnectorContractSpecSchema.parse({ contractVersion: '2.0' })).toThrow();
    expect(() => makeSpec({ kind: 'bad-kind' as any })).toThrow();
  });

  it('computePermissionsDigest is canonical and changes only on permission/risk changes', () => {
    const s1 = makeSpec();
    const s2 = makeSpec();
    expect(computePermissionsDigest(s1)).toBe(computePermissionsDigest(s2));
    expect(computePermissionsDigest(s1)).toMatch(/^[0-9a-f]{64}$/);
    const changedPerm = makeSpec({
      operations: [{ ...s1.operations[0], requiredPermissions: ['net:read', 'net:admin'] }],
    });
    expect(computePermissionsDigest(changedPerm)).not.toBe(computePermissionsDigest(s1));
    const changedDesc = makeSpec({ connectorId: s1.connectorId, operations: [{ ...s1.operations[0], description: 'new desc' }] });
    expect(computePermissionsDigest(changedDesc)).toBe(computePermissionsDigest(s1));
  });
});

describe('ConnectorManager (SQLite file + mock policy/vault)', () => {
  let tmp: string;
  let db: SqliteDb;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-conn-mgr-'));
    db = new SqliteDb(path.join(tmp, 'runtime.db'));
  });

  afterEach(() => {
    db.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('migrates connectors table from version 7200 and supports register/list/getSpec', () => {
    const mgr = new ConnectorManager({ db, nodeId: 'node-a' });
    mgr.registerBuiltinConnector({
      spec: makeSpec(),
      execute: async (_ctx, _op, input) => ({ ok: true, output: { echo: input } }),
    });
    expect(mgr.listConnectors().map((s) => s.connectorId)).toContain('test-conn');
    expect(mgr.getSpec('test-conn')?.connectorId).toBe('test-conn');
    const raw = db.raw;
    const ver = raw.prepare('SELECT version FROM schema_migrations WHERE version = 7200').get() as any;
    expect(ver.version).toBe(7200);
    const row = raw.prepare('SELECT connector_id, status FROM connectors WHERE connector_id = ?').get('test-conn') as any;
    expect(row.status).toBe('active');
  });

  it('enforces policy forbid / require_approval / permitTicket / rateLimit / exception mapping', async () => {
    const decisionState = { decision: 'auto_allow' };
    const consumed: string[] = [];
    const policy = {
      authorize: async (req: any) => ({ decision: decisionState.decision, action: req.action }),
      consumePermit: (ticket: string) => {
        consumed.push(ticket);
        return { ok: true };
      },
    };
    const mgr = new ConnectorManager({ db, policy });
    mgr.registerBuiltinConnector({
      spec: makeSpec({
        operations: [
          {
            opId: 'ping',
            riskClass: 'read_only',
            requiredPermissions: [],
            idempotent: true,
            networkDependency: 'offline_capable',
            timeoutMsDefault: 5000,
            rateLimit: { limit: 3, windowMs: 60_000 },
          },
          {
            opId: 'boom',
            riskClass: 'read_only',
            requiredPermissions: [],
            idempotent: true,
            networkDependency: 'online_only',
            timeoutMsDefault: 5000,
          },
        ],
      }),
      execute: async (_ctx, opId, input) => {
        if (opId === 'boom') {
          if (input?.mode === 'syntax') throw new SyntaxError('Unexpected token');
          if (input?.mode === 'auth') throw Object.assign(new Error('401'), { code: 'AUTH_EXPIRED' });
          throw new Error('network blew up with secret password=123');
        }
        return { ok: true, output: input };
      },
    });

    const okRes = await mgr.executeOp('test-conn', 'ping', { n: 1 });
    expect(okRes.ok).toBe(true);
    if (okRes.ok) expect(okRes.meta?.untrustedContent).toBe(true);

    decisionState.decision = 'forbid';
    const forbid = await mgr.executeOp('test-conn', 'ping', {});
    expect(forbid).toMatchObject({ ok: false, error: { code: 'FORBIDDEN', retryable: false, messageSafe: '权限策略拒绝' } });

    decisionState.decision = 'require_approval';
    const needAuth = await mgr.executeOp('test-conn', 'ping', {});
    expect(needAuth).toMatchObject({ ok: false, error: { code: 'AUTH_REQUIRED', retryable: false } });

    const withPermit = await mgr.executeOp('test-conn', 'ping', {}, { permitTicket: 'permit-abc' });
    expect(withPermit.ok).toBe(true);
    expect(consumed).toEqual(['permit-abc']);

    decisionState.decision = 'auto_allow';
    // Rate limit limit=3: calls that already reached module were 2 (okRes + withPermit); next one reaches limit on 3rd total module call.
    const thirdModuleCall = await mgr.executeOp('test-conn', 'ping', { n: 3 });
    expect(thirdModuleCall.ok).toBe(true);
    const limited = await mgr.executeOp('test-conn', 'ping', { n: 4 });
    expect(limited.ok).toBe(false);
    if (!limited.ok) expect(limited.error.code).toBe('RATE_LIMITED');

    const upErr = await mgr.executeOp('test-conn', 'boom', { mode: 'net' });
    expect(upErr.ok).toBe(false);
    if (!upErr.ok) {
      expect(upErr.error.code).toBe('UPSTREAM_ERROR');
      expect(upErr.error.retryable).toBe(true);
      expect(upErr.error.messageSafe).not.toContain('password=123');
    }
    const changed = await mgr.executeOp('test-conn', 'boom', { mode: 'syntax' });
    expect(changed.ok).toBe(false);
    if (!changed.ok) {
      expect(changed.error.code).toBe('UPSTREAM_CHANGED');
      expect(changed.error.retryable).toBe(false);
    }
    const authErr = await mgr.executeOp('test-conn', 'boom', { mode: 'auth' });
    expect(authErr.ok).toBe(false);
    if (!authErr.ok) expect(authErr.error.code).toBe('AUTH_EXPIRED');

    const noConn = await mgr.executeOp('missing', 'ping', {});
    expect(noConn.ok).toBe(false);
    const noOp = await mgr.executeOp('test-conn', 'missing-op', {});
    expect(noOp.ok).toBe(false);
  });
});

describe('TierPConnectorHost (real child process stdio JSON-RPC sandbox)', () => {
  let tmp: string;
  let scriptPath: string;
  let prevSecret: string | undefined;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-tierp-'));
    prevSecret = process.env.PIG_SECRET_TEST;
    process.env.PIG_SECRET_TEST = 'top-secret-host-only-token';
    scriptPath = path.join(tmp, 'worker.mjs');
    const script = [
      "let buf = '';",
      "process.stdout.write('NON-JSON STARTUP BANNER LINE\\n');",
      "process.stderr.write('worker starting\\n');",
      "process.stdin.setEncoding('utf8');",
      "process.stdin.on('data', (chunk) => {",
      '  buf += chunk;',
      "  let i; while ((i = buf.indexOf('\\n')) !== -1) {",
      '    const line = buf.slice(0, i); buf = buf.slice(i + 1);',
      '    if (!line.trim()) continue;',
      '    const msg = JSON.parse(line);',
      '    if (msg.method === \'init\') {',
      "      process.stdout.write('worker log line not json\\n');",
      "      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { ok: true, secretVisible: Boolean(process.env.PIG_SECRET_TEST), pid: process.pid, custom: process.env.ALLOWED_CUSTOM ?? null } }) + '\\n');",
      "    } else if (msg.method === 'execute') {",
      '      const opId = msg.params.opId;',
      "      if (opId === 'crash') { process.exit(3); }",
      "      if (opId === 'hang') { setTimeout(() => {}, 60000); continue; }",
      "      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { ok: true, output: { opId, input: msg.params.input, envSecret: process.env.PIG_SECRET_TEST ?? null, pid: process.pid, custom: process.env.ALLOWED_CUSTOM ?? null } } }) + '\\n');",
      "    } else if (msg.method === 'shutdown') {",
      "      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { bye: true } }) + '\\n');",
      '    }',
      '  }',
      '});',
    ].join('\n');
    fs.writeFileSync(scriptPath, script, 'utf8');
  });

  afterEach(() => {
    if (prevSecret === undefined) delete process.env.PIG_SECRET_TEST;
    else process.env.PIG_SECRET_TEST = prevSecret;
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('isolates env via whitelist, ignores non-JSON stdout, kills on timeout, auto-restarts after crash', async () => {
    const host = new TierPConnectorHost({
      command: process.execPath,
      args: [scriptPath],
      cwd: tmp,
      timeoutMs: 4000,
      allowedEnv: { ALLOWED_CUSTOM: 'custom-ok' },
    });
    try {
      const initRes: any = await host.init();
      expect(initRes.ok).toBe(true);
      expect(initRes.secretVisible).toBe(false);
      expect(initRes.custom).toBe('custom-ok');

      const echo1: any = await host.execute('echo', { hello: '世界' });
      expect(echo1.ok).toBe(true);
      expect(echo1.output.input).toEqual({ hello: '世界' });
      expect(echo1.output.envSecret).toBeNull();
      const pid1 = echo1.output.pid;

      // Non-JSON lines ignored and counted without breaking protocol.
      expect(host.nonJsonLineCount).toBeGreaterThanOrEqual(2);
      expect(host.stderr).toContain('worker starting');

      // Timeout kills subprocess.
      await expect(host.execute('hang', {}, { timeoutMs: 300 })).rejects.toThrow(/timed out/i);

      // Next call auto-restarts a fresh subprocess.
      const echoAfterTimeout: any = await host.execute('echo', { after: 'timeout' });
      expect(echoAfterTimeout.ok).toBe(true);
      expect(echoAfterTimeout.output.pid).not.toBe(pid1);

      // Crash exits subprocess and rejects pending call, next call auto-restarts.
      await expect(host.execute('crash', {})).rejects.toThrow(/exited/i);
      const echoAfterCrash: any = await host.execute('echo', { after: 'crash' });
      expect(echoAfterCrash.ok).toBe(true);
      expect(echoAfterCrash.output.pid).not.toBe(echoAfterTimeout.output.pid);
    } finally {
      await host.close();
    }
    expect(host.running).toBe(false);
  });
});

describe('WasmSandbox & PackageVerifier', () => {
  it('WasmSandbox instantiates real WebAssembly module and enforces import whitelist', () => {
    const sb = new WasmSandbox();
    expect(sb.callExport('add', [20, 22])).toBe(42);
    expect(sb.callExport('add', [-5, 8])).toBe(3);

    // Module importing (env.foo) ()->()
    const importWasm = Uint8Array.from([
      0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
      0x01, 0x04, 0x01, 0x60, 0x00, 0x00,
      0x02, 0x0b, 0x01, 0x03, 0x65, 0x6e, 0x76, 0x03, 0x66, 0x6f, 0x6f, 0x00, 0x00,
    ]);
    expect(() => new WasmSandbox({ wasmBytes: importWasm })).toThrow(/not in whitelist/);
    const calls: string[] = [];
    const sb2 = new WasmSandbox({ wasmBytes: importWasm, imports: { env: { foo: () => calls.push('foo') } } });
    expect(sb2).toBeInstanceOf(WasmSandbox);
    expect(calls).toEqual([]); // module not executed at instantiation
  });

  it('PackageVerifier verifies real Ed25519 signatures + SHA-256 checksums and canAutoInstall gates', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-pkg-ver-'));
    try {
      fs.writeFileSync(path.join(tmp, 'connector.mjs'), 'export const x = 1;\n', 'utf8');
      fs.writeFileSync(path.join(tmp, 'README.md'), 'hello package\n', 'utf8');
      const checksums = {
        'connector.mjs': crypto.createHash('sha256').update(fs.readFileSync(path.join(tmp, 'connector.mjs'))).digest('hex'),
        'README.md': crypto.createHash('sha256').update(fs.readFileSync(path.join(tmp, 'README.md'))).digest('hex'),
      };
      const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
      const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
      const manifest = { connectorId: 'pkg-demo', version: '1.2.3', checksums };
      const sig = crypto.sign(null, Buffer.from(canonicalJsonStringify(manifest), 'utf8'), privateKey);
      const signatureHex = sig.toString('hex');

      const verifier = new PackageVerifier();
      const good = verifier.verifyPackageManifest({ manifest, checksums, signatureHex, publicKeyPem, baseDir: tmp });
      expect(good.ok).toBe(true);
      expect(good.verifiedFiles).toBe(2);
      expect(PackageVerifier.verifyPackageManifest({ manifest, checksums, signatureHex, publicKeyPem, baseDir: tmp }).ok).toBe(true);

      // Tampered manifest
      const badManifest = { ...manifest, version: '9.9.9' };
      const bad = verifier.verifyPackageManifest({ manifest: badManifest, checksums, signatureHex, publicKeyPem, baseDir: tmp });
      expect(bad.ok).toBe(false);

      // Tampered file content on disk
      fs.writeFileSync(path.join(tmp, 'connector.mjs'), 'export const x = 999; // tampered\n', 'utf8');
      const tamperedFile = verifier.verifyPackageManifest({ manifest, checksums, signatureHex, publicKeyPem, baseDir: tmp });
      expect(tamperedFile.ok).toBe(false);
      expect(tamperedFile.reasons.some((r) => r.includes('哈希不匹配'))).toBe(true);

      // canAutoInstall matrix
      expect(verifier.canAutoInstall({ trustTier: 'Official', sandboxTier: 'N', oldPermissions: ['a'], newPermissions: ['a'] }).ok).toBe(true);
      expect(verifier.canAutoInstall({ trustTier: 'Community', sandboxTier: 'W', oldPermissions: [], newPermissions: [], tofuTrusted: true }).ok).toBe(true);
      // Untrusted Community (tofuTrusted undefined or false) must NOT be auto-approved.
      expect(verifier.canAutoInstall({ trustTier: 'Community', sandboxTier: 'W', oldPermissions: [], newPermissions: [] }).ok).toBe(false);
      const tierP = verifier.canAutoInstall({ trustTier: 'Official', sandboxTier: 'P', newPermissions: [] });
      expect(tierP.ok).toBe(false);
      const aiGen = verifier.canAutoInstall({ trustTier: 'AI Generated', sandboxTier: 'N', newPermissions: [] });
      expect(aiGen.ok).toBe(false);
      expect(verifier.canAutoInstall({ trustTier: 'local_ai_generated', sandboxTier: 'N' }).ok).toBe(false);
      const permDiff = verifier.canAutoInstall({ trustTier: 'Official', sandboxTier: 'N', oldPermissions: ['a'], newPermissions: ['a', 'b'] });
      expect(permDiff.ok).toBe(false);
      expect(permDiff.addedPermissions).toEqual(['b']);
      // Doc two-argument overload
      expect(verifier.canAutoInstall({ sandboxTier: 'N' }, { trustTier: 'Official', grantedPermissions: ['a'], newPermissions: ['a'] }).ok).toBe(true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
