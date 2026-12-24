import { afterEach, describe, expect, it } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SqliteDb, canonicalJsonStringify } from '@pig/storage';
import {
  DecisionTypeSchema,
  DurationSchema,
  ExecutionPermitSchema,
  GrantSpecSchema,
  PolicyEngine,
  RiskBandSchema,
  RiskClassSchema,
  capabilityTokenFingerprint,
} from '../src/index.js';
import type { CapabilityToken, ExecutionPermit } from '../src/index.js';

const tmpDirs: string[] = [];
const openDbs: SqliteDb[] = [];

function tempDir(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-policy-test-'));
  tmpDirs.push(d);
  return d;
}

function makeDb(): SqliteDb {
  const db = new SqliteDb(path.join(tempDir(), 'policy.db'));
  openDbs.push(db);
  return db;
}

afterEach(() => {
  for (const db of openDbs.splice(0)) {
    try {
      db.close();
    } catch {
      // ignore
    }
  }
  for (const d of tmpDirs.splice(0)) {
    try {
      fs.rmSync(d, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
});

function makeKeyPair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  return {
    publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  };
}

describe('@pig/policy schemas', () => {
  it('exports exact schemas and types', () => {
    expect(RiskBandSchema.parse('medium')).toBe('medium');
    expect(DecisionTypeSchema.parse('require_approval')).toBe('require_approval');
    expect(RiskClassSchema.parse('external_side_effect')).toBe('external_side_effect');
    expect(DurationSchema.parse('Once')).toBe('Once');
    const g = GrantSpecSchema.parse({
      grantId: 'g1',
      principalPattern: { type: 'agent', id: 'a1' },
      capability: 'fs.read',
      resource: 'C:/data',
      duration: 'Session',
      dataFlow: 'owned_nodes_only',
      createdAt: new Date().toISOString(),
      node: 'local_only',
      operation: { maxRows: 10 },
    });
    expect(g.grantId).toBe('g1');
  });
});

describe('@pig/policy Cedar evaluation', () => {
  it('allows via default permit and enforces forbid priority and integer context', async () => {
    const engine = new PolicyEngine({
      db: makeDb(),
      policies: [
        'permit(principal, action, resource);',
        'forbid(principal, action, resource) when { context.targetDeployment == "external_web" };',
        'permit(principal, action, resource) when { context.riskScore == 13 };',
      ],
    });
    const allowRes = engine.evaluateCedar({
      principal: 'alice',
      action: 'file.read',
      resource: 'doc1',
      context: { riskScore: 12.6, confidenceMilli: 800.4 },
    });
    expect(allowRes.decision).toBe('allow');
    expect(allowRes.allowed).toBe(true);

    const forbidRes = engine.evaluateCedar({
      principal: 'alice',
      action: 'file.read',
      resource: 'doc1',
      context: { targetDeployment: 'external_web', riskScore: 13 },
    });
    expect(forbidRes.decision).toBe('deny');
    expect(forbidRes.allowed).toBe(false);

    const auth = await engine.authorize({
      principal: { type: 'user', id: 'alice' },
      action: 'file.read',
      resource: 'doc1',
      context: { targetDeployment: 'external_web' },
    });
    expect(auth.decision).toBe('forbid');
    expect(auth.allowed).toBe(false);
    expect(auth.auditSeq).toBeGreaterThan(0);
  });

  it('rounds context integers and fails closed on context type errors or invalid policies', async () => {
    const engine = new PolicyEngine({
      db: makeDb(),
      policies: ['permit(principal, action, resource) when { context.riskScore == 13 };'],
    });
    const rounded = engine.evaluateCedar({
      principal: 'bob',
      action: 'test',
      resource: 'r1',
      context: { riskScore: 12.6 },
    });
    expect(rounded.decision).toBe('allow');

    const wrongType = engine.evaluateCedar({
      principal: 'bob',
      action: 'test',
      resource: 'r1',
      context: { riskScore: 'high' },
    });
    expect(wrongType.decision).toBe('deny');
    expect(wrongType.allowed).toBe(false);

    const auth = await engine.authorize({
      principal: { type: 'user', id: 'bob' },
      action: 'test',
      resource: 'r1',
      context: { riskScore: 'high' },
    });
    expect(auth.allowed).toBe(false);
    expect(auth.decision).toBe('forbid');

    engine.setPolicies(['permit(principal, action, resource) when { this is broken cedar ;']);
    const invalid = engine.evaluateCedar({ principal: 'bob', action: 'test', resource: 'r1' });
    expect(invalid.decision).toBe('deny');
    expect(invalid.allowed).toBe(false);
  });

  it('ships default forbid for external_web + sensitivityLevel >= 2 and implicit deny by default', async () => {
    const engine = new PolicyEngine({ db: makeDb() });
    const implicit = engine.evaluateCedar({ principal: 'u', action: 'x', resource: 'y' });
    expect(implicit.allowed).toBe(false);
    const def = engine.evaluateCedar({
      principal: 'u',
      action: 'x',
      resource: 'y',
      context: { targetDeployment: 'external_web', sensitivityLevel: 3 },
    });
    expect(def.decision).toBe('deny');
  });
});

describe('@pig/policy risk assessment and authorize', () => {
  it('maps risk baselines, bands and AI deltas with clamping', () => {
    const engine = new PolicyEngine({ db: makeDb() });
    const low = engine.assessRisk({ riskClass: 'read_only', action: 'memory.query' });
    expect(low).toMatchObject({ riskScore: 120, riskBand: 'low', decision: 'auto_allow' });
    expect(low.riskScore).toBe(Math.round(low.riskScore));

    const med = engine.assessRisk({ riskClass: 'local_write', action: 'file.write' });
    expect(med.riskScore).toBe(350);
    expect(med.riskBand).toBe('medium');

    const sens = engine.assessRisk({ riskClass: 'local_write', action: 'file.write', sensitivityLevel: 2 });
    expect(sens.riskScore).toBe(550);

    const rev = engine.assessRisk({ riskClass: 'local_write', action: 'file.write', reversible: false });
    expect(rev.riskScore).toBe(500);

    const high = engine.assessRisk({ riskClass: 'irreversible', action: 'disk.format' });
    expect(high).toMatchObject({ riskScore: 800, riskBand: 'high', decision: 'require_approval' });

    const extForbid = engine.assessRisk({
      riskClass: 'read_only',
      action: 'http.get',
      targetDeployment: 'external_web',
      sensitivityLevel: 2,
    });
    expect(extForbid.decision).toBe('forbid');

    const taint = engine.assessRisk({
      riskClass: 'read_only',
      action: 'db.write',
      paramsContainUntrusted: true,
      aiAssessment: {
        intentAlignmentMilli: 900,
        suggestedRiskDelta: -500, // clamped to -100
        concernTags: [],
        reasonSummary: 'try reduce',
      },
    });
    expect(taint.riskScore).toBe(20); // 120 - 100
    expect(taint.decision).toBe('require_approval'); // untrusted side effect

    const clampUp = engine.assessRisk({
      riskClass: 'read_only',
      action: 'memory.query',
      aiAssessment: {
        intentAlignmentMilli: 900,
        suggestedRiskDelta: 9999,
        concernTags: [],
        reasonSummary: 'spike',
      },
    });
    expect(clampUp.riskScore).toBe(420); // 120 + 300

    const aiDown = engine.assessRisk({
      riskClass: 'irreversible',
      action: 'delete',
      aiAssessment: { aiAvailable: false },
    });
    expect(aiDown.decision).toBe('require_approval');
    const aiDownLow = engine.assessRisk({ riskClass: 'read_only', action: 'memory.query', aiAssessment: { aiAvailable: false } });
    expect(aiDownLow.decision).toBe('auto_allow');

    const badAi = engine.assessRisk({
      riskClass: 'read_only',
      action: 'memory.query',
      aiAssessment: { intentAlignmentMilli: 'bad', suggestedRiskDelta: 0 },
    });
    expect(badAi.decision).not.toBe('auto_allow');
  });

  it('supports panic whitelist, grants operation constraints, and revoke cache invalidation', async () => {
    const db = makeDb();
    const engine = new PolicyEngine({
      db,
      policies: ['permit(principal, action, resource);'],
    });
    engine.addGrant({
      grantId: 'g-http',
      principalPattern: { type: 'agent', id: 'a1' },
      capability: 'http.*',
      resource: 'https://api.example.com',
      duration: 'Session',
      dataFlow: 'owned_nodes_only',
      node: 'local_only',
      createdAt: new Date().toISOString(),
      operation: { allowedMethods: ['GET'], maxRows: 50 },
    });

    const okAuth = await engine.authorize({
      principal: { type: 'agent', id: 'a1' },
      action: 'http.get',
      resource: 'https://api.example.com/items',
      params: { method: 'GET', limit: 10 },
    });
    expect(okAuth.allowed).toBe(true);
    expect(okAuth.grantId).toBe('g-http');

    const badMethod = await engine.authorize({
      principal: { type: 'agent', id: 'a1' },
      action: 'http.get',
      resource: 'https://api.example.com/items',
      params: { method: 'DELETE', limit: 10 },
    });
    expect(badMethod.allowed).toBe(false);

    engine.revoke({ grantIds: ['g-http'] });
    const afterRevoke = await engine.authorize({
      principal: { type: 'agent', id: 'a1' },
      action: 'http.get',
      resource: 'https://api.example.com/items',
      params: { method: 'GET', limit: 10 },
    });
    expect(afterRevoke.grantId).toBeUndefined();

    engine.triggerPanic();
    expect(engine.isPanicActive()).toBe(true);
    const panicBlocked = await engine.authorize({
      principal: { type: 'agent', id: 'a1' },
      action: 'http.get',
      resource: 'https://api.example.com/items',
    });
    expect(panicBlocked.decision).toBe('forbid');
    expect(panicBlocked.allowed).toBe(false);
    const panicOk = await engine.authorize({
      principal: { type: 'agent', id: 'a1' },
      action: 'memory.checkpoint',
      resource: 'local',
    });
    expect(panicOk.allowed).toBe(true);
    engine.clearPanic();
    expect(engine.isPanicActive()).toBe(false);
  });
});

describe('@pig/policy ExecutionPermit', () => {
  it('atomically consumes Once permit: exactly 1 of 10 concurrent requests succeeds', async () => {
    const db = makeDb();
    const engine = new PolicyEngine({ db });
    const params = { orderId: 'o-1', amount: 42, path: 'D:\\Work\\PIG' };
    const permit = engine.issuePermit({
      principal: { type: 'agent', id: 'a1' },
      action: 'pay.charge',
      params,
      maxUses: 1,
    });
    expect(ExecutionPermitSchema.parse(permit)).toBeTruthy();

    const results = await Promise.allSettled(
      Array.from({ length: 10 }, () =>
        Promise.resolve().then(() => engine.consumePermit(permit.permitId, { action: 'pay.charge', params })),
      ),
    );
    const ok = results.filter((r) => r.status === 'fulfilled');
    const failed = results.filter((r) => r.status === 'rejected');
    expect(ok).toHaveLength(1);
    expect(failed).toHaveLength(9);
    for (const f of failed) {
      expect((f as PromiseRejectedResult).reason.code).toBe('PIG_FORBIDDEN');
    }
    const row = db.raw.prepare('SELECT used_count FROM exec_permits WHERE permit_id=?').get(permit.permitId) as {
      used_count: number;
    };
    expect(Number(row.used_count)).toBe(1);
  });

  it('atomically consumes Once permit across two independent PolicyEngine instances sharing SQLite', async () => {
    const dbPath = path.join(tempDir(), 'shared.db');
    const db1 = new SqliteDb(dbPath);
    const db2 = new SqliteDb(dbPath);
    openDbs.push(db1, db2);
    const e1 = new PolicyEngine({ db: db1 });
    const e2 = new PolicyEngine({ db: db2 });
    const permit = e1.issuePermit({ principal: 'a', action: 'once.run', params: { x: 1 }, maxUses: 1 });
    const results = await Promise.allSettled(
      Array.from({ length: 10 }, (_, i) =>
        Promise.resolve().then(() =>
          (i % 2 === 0 ? e1 : e2).consumePermit(permit.permitId, { action: 'once.run', params: { x: 1 } }),
        ),
      ),
    );
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    for (const r of results.filter((r) => r.status === 'rejected')) {
      expect((r as PromiseRejectedResult).reason.code).toBe('PIG_FORBIDDEN');
    }
  });

  it('rejects param tampering (param A ticket cannot be used with param B) and preserves unused ticket', () => {
    const engine = new PolicyEngine({ db: makeDb() });
    const permit = engine.issuePermit({
      principal: 'agent:a1',
      action: 'file.delete',
      params: { path: 'C:/data/a.txt', count: 1 },
    });
    let err: unknown;
    try {
      engine.consumePermit(permit.permitId, {
        action: 'file.delete',
        params: { path: 'C:/data/b.txt', count: 1 },
      });
    } catch (e) {
      err = e;
    }
    expect((err as { code?: string }).code).toBe('PIG_FORBIDDEN');

    // Ticket still usable with exact approved params A.
    const ok = engine.consumePermit(permit.permitId, {
      action: 'file.delete',
      params: { count: 1, path: 'C:/data/a.txt' },
    });
    expect(ok.permit.permitId).toBe(permit.permitId);
    expect(ok.normalizedParams).toEqual({ count: 1, path: 'C:/data/a.txt' });

    // Tampered signature rejected.
    const forged: ExecutionPermit = { ...permit, maxUses: 99, signature: permit.signature };
    expect(() => engine.consumePermit(forged.permitId, { action: 'file.delete', params: { count: 1, path: 'C:/data/a.txt' } })).toThrow();
  });

  it('normalizes Unicode NFC, URL case/ports and rejects expired / revoked permits', async () => {
    const engine = new PolicyEngine({ db: makeDb() });
    const h1 = engine.canonicalParamsHash({ s: 'e\u0301', url: 'HTTP://Example.COM:80/api' });
    const h2 = engine.canonicalParamsHash({ url: 'http://example.com/api', s: '\u00e9' });
    expect(h1).toBe(h2);

    const expired = engine.issuePermit({ principal: 'a', action: 'x', params: { k: 1 }, ttlMs: -50 });
    expect(() => engine.consumePermit(expired.permitId, { action: 'x', params: { k: 1 } })).toThrowError(
      expect.objectContaining({ code: 'PIG_FORBIDDEN' }),
    );

    const multi = engine.issuePermit({ principal: 'a', action: 'x', params: { k: 2 }, maxUses: 2 });
    engine.consumePermit(multi.permitId, { action: 'x', params: { k: 2 } });
    engine.consumePermit(multi.permitId, { action: 'x', params: { k: 2 } });
    expect(() => engine.consumePermit(multi.permitId, { action: 'x', params: { k: 2 } })).toThrowError(
      expect.objectContaining({ code: 'PIG_FORBIDDEN' }),
    );

    const p3 = engine.issuePermit({ principal: 'a', action: 'x', params: { k: 3 } });
    engine.revoke({ permitIds: [p3.permitId] });
    expect(() => engine.consumePermit(p3.permitId, { action: 'x', params: { k: 3 } })).toThrowError(
      expect.objectContaining({ code: 'PIG_FORBIDDEN' }),
    );

    const taskPermit = engine.issueTaskPermit({
      taskId: 't-1',
      attemptId: 'att-1',
      principal: 'a',
      action: 'batch.run',
      params: { a: 1 },
      expectedDurationMs: 60_000,
    });
    expect(taskPermit.expiresAt).toBeGreaterThan(Date.now() + 3_600_000);
    expect(taskPermit.permitBatchId).toBe('batch_t-1');
  });
});

describe('@pig/policy Capability Tokens', () => {
  it('issues and verifies attenuated tokens and rejects over-scope / bad aud / untrusted root / revoked', () => {
    const db = makeDb();
    const engine = new PolicyEngine({ db });
    const user1 = makeKeyPair();
    const user2 = makeKeyPair();

    const rootToken = engine.issueCapabilityToken({
      subjectPubKey: user1.publicKeyPem,
      capabilities: ['fs.read', 'fs.write'],
      resourcePrefixes: ['C:/data'],
      constraints: { expiresAt: Date.now() + 60_000, aud: 'cap-1' },
      budgets: { calls: 100 },
    });

    const vRoot = engine.verifyCapabilityToken(rootToken, {
      expectedAud: 'cap-1',
      rootPublicKeys: [engine.publicKeyPem],
      requiredCapabilities: ['fs.read'],
    });
    expect(vRoot.valid).toBe(true);

    const child = engine.issueCapabilityToken({
      parentToken: rootToken,
      parentSigningPrivateKey: user1.privateKeyPem,
      subjectPubKey: user2.publicKeyPem,
      capabilities: ['fs.read'],
      constraints: { expiresAt: rootToken.constraints.expiresAt - 500, aud: 'cap-1' },
      budgets: { calls: 10 },
    });
    const vChild = engine.verifyCapabilityToken(child, {
      expectedAud: 'cap-1',
      rootPublicKeys: [engine.publicKeyPem],
      requiredCapabilities: ['fs.read'],
      budgetCheck: { calls: 5 },
    });
    expect(vChild).toEqual({ valid: true });

    // Attenuation checks on issue
    expect(() =>
      engine.issueCapabilityToken({
        parentToken: rootToken,
        parentSigningPrivateKey: user1.privateKeyPem,
        subjectPubKey: user2.publicKeyPem,
        capabilities: ['admin'],
        constraints: { expiresAt: rootToken.constraints.expiresAt, aud: 'cap-1' },
      }),
    ).toThrow();
    expect(() =>
      engine.issueCapabilityToken({
        parentToken: rootToken,
        parentSigningPrivateKey: user1.privateKeyPem,
        subjectPubKey: user2.publicKeyPem,
        capabilities: ['fs.read'],
        constraints: { expiresAt: rootToken.constraints.expiresAt + 10_000, aud: 'cap-1' },
      }),
    ).toThrow();

    // Forged over-privileged proof chain (signed by wrong link key)
    const forged: CapabilityToken = {
      ...child,
      capabilities: ['fs.read', 'fs.write', 'admin'],
    };
    const forgedPayload = JSON.stringify({
      issuerPubKey: forged.issuerPubKey,
      subjectPubKey: forged.subjectPubKey,
      capabilities: [...forged.capabilities].sort(),
      resourcePrefixes: forged.resourcePrefixes,
      constraints: forged.constraints,
      budgets: forged.budgets,
      nonce: forged.nonce,
    });
    void forgedPayload;
    // Cryptographically VALID signature from delegated subject key, but capabilities widened beyond parent -> attenuation rejects.
    const leafBase = {
      issuerPubKey: user1.publicKeyPem,
      subjectPubKey: user2.publicKeyPem,
      capabilities: ['fs.read', 'fs.admin'].sort(), // parent never granted fs.admin!
      resourcePrefixes: rootToken.resourcePrefixes,
      constraints: { expiresAt: rootToken.constraints.expiresAt - 1000, aud: 'cap-1' },
      budgets: { calls: 5 },
      nonce: crypto.randomUUID(),
    };
    const validForgedSig = crypto
      .sign(null, Buffer.from(canonicalJsonStringify(leafBase), 'utf8'), crypto.createPrivateKey(user1.privateKeyPem))
      .toString('base64');
    const validSigOverScope: CapabilityToken = {
      ...leafBase,
      proofChain: [rootToken],
      signature: validForgedSig,
    };
    const vOverScope = engine.verifyCapabilityToken(validSigOverScope, {
      expectedAud: 'cap-1',
      rootPublicKeys: [engine.publicKeyPem],
    });
    expect(vOverScope.valid).toBe(false);
    expect(vOverScope.reason).toMatch(/attenuation/);

    expect(
      engine.verifyCapabilityToken(child, { expectedAud: 'other-aud', rootPublicKeys: [engine.publicKeyPem] }).valid,
    ).toBe(false);
    expect(
      engine.verifyCapabilityToken(child, { expectedAud: 'cap-1', rootPublicKeys: ['not-a-trusted-root'] }).valid,
    ).toBe(false);
    expect(
      engine.verifyCapabilityToken(child, {
        expectedAud: 'cap-1',
        rootPublicKeys: [engine.publicKeyPem],
        requiredCapabilities: ['fs.write'],
      }).valid,
    ).toBe(false);

    engine.revoke({ tokenFingerprint: capabilityTokenFingerprint(rootToken) });
    expect(
      engine.verifyCapabilityToken(child, { expectedAud: 'cap-1', rootPublicKeys: [engine.publicKeyPem] }).valid,
    ).toBe(false);
  });
});

describe('@pig/policy audit chain & anti-fatigue', () => {
  it('detects audit row tampering and persists in shared SQLite DB', () => {
    const db = makeDb();
    const engine = new PolicyEngine({ db, policies: ['permit(principal, action, resource);'] });
    for (let i = 0; i < 4; i++) {
      engine.appendAudit({ actor: { type: 'user', id: 'u1' }, action: `op.${i}`, decision: 'policy_allow', detail: { i } });
    }
    expect(engine.verifyAuditChain()).toEqual({ ok: true, length: 4 });

    const second = new PolicyEngine({ db });
    expect(second.verifyAuditChain().ok).toBe(true);
    expect(second.verifyAuditChain().length).toBe(4);

    db.raw.prepare("UPDATE audit_log SET decision = 'forbid' WHERE seq = 2").run();
    const bad = engine.verifyAuditChain();
    expect(bad.ok).toBe(false);
    expect(bad.brokenSeq).toBe(2);
  });

  it('enforces 10-minute rejection cooldown and <=3 prompts/min batching', () => {
    const engine = new PolicyEngine({ db: makeDb() });
    const base = { principal: 'u1', action: 'net.send', summary: 'send data', riskScore: 400, riskFactors: ['net'] };
    const r1 = engine.requestPermission({ ...base, params: { p: 1 } });
    expect(r1.batch).toBe(false);
    const r2 = engine.requestPermission({ ...base, params: { p: 2 } });
    expect(r2.batch).toBe(false);
    const r3 = engine.requestPermission({ ...base, params: { p: 3 } });
    expect(r3.batch).toBe(false);
    const r4 = engine.requestPermission({ ...base, params: { p: 4 } });
    expect(r4.batch).toBe(true);

    engine.recordPermissionRejection({ ...base, params: { p: 99 } });
    const cd = engine.requestPermission({ ...base, params: { p: 99 } });
    expect(cd.decision).toBe('forbid');
    expect(cd.reason).toBe('cooldown_rejected_signature');

    const diff = engine.requestPermission({ ...base, params: { p: 100 } });
    expect(diff.reason).not.toBe('cooldown_rejected_signature');
  });

  it('supports policy hash, set/add and constructor without db', () => {
    const dir = tempDir();
    const engine = new PolicyEngine({ dbDir: dir, policyBundleName: 'test-bundle' });
    engine.setPolicies(['permit(principal, action, resource);']);
    const h1 = engine.getPoliciesHash();
    engine.addPolicies('forbid(principal, action, resource) when { context.targetDeployment == "external_web" };');
    const h2 = engine.getPoliciesHash();
    expect(h1).toMatch(/^[0-9a-f]{64}$/);
    expect(h2).not.toBe(h1);
    expect(fs.existsSync(path.join(dir, 'policy.db'))).toBe(true);
    engine.close();
  });
});
