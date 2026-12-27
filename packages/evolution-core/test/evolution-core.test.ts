import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SqliteDb } from '@pig/storage';
import { EvolutionCore } from '../src/index.js';

function baseSpec(extraPerms: string[] = []) {
  return {
    contractVersion: '1.0' as const,
    connectorId: 'evo-conn',
    kind: 'api' as const,
    sandboxTier: 'N' as const,
    platforms: ['win32'],
    capabilities: [],
    auth: { authType: 'none' as const, credentialSlots: [] },
    operations: [
      {
        opId: 'fetch',
        riskClass: 'read_only',
        requiredPermissions: ['net:read', ...extraPerms],
        idempotent: true,
        networkDependency: 'offline_capable',
        timeoutMsDefault: 5000,
      },
    ],
    events: [],
    errorTaxonomy: {},
    riskClass: 'read_only',
    networkDependency: 'offline_capable',
  };
}

const GOOD_CODE = `export async function execute(opId, input) { return { ok: true, output: input }; }\n`;

describe('EvolutionCore proposal lifecycle & sandbox test gate (no node:vm)', () => {
  let tmp: string;
  let dataDir: string;
  let dbPath: string;
  let db: SqliteDb;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-evo-test-'));
    dataDir = path.join(tmp, 'evo-data');
    dbPath = path.join(tmp, 'runtime.db');
    db = new SqliteDb(dbPath);
  });

  afterEach(() => {
    db.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('rejects missing replay fixtures and writes valid drafts into isolated proposal dir', async () => {
    const evo = new EvolutionCore({ db, dataDir });
    const r1 = evo.proposeConnectorDraft({ connectorId: 'evo-conn', spec: baseSpec(), code: GOOD_CODE, fixtures: [] });
    expect(r1).toEqual({ status: 'rejected', reason: 'missing_replay_fixtures' });
    const r2 = evo.proposeConnectorDraft({ connectorId: 'evo-conn', spec: baseSpec(), code: GOOD_CODE, fixtures: undefined as any });
    expect(r2.status).toBe('rejected');

    // Production sentinel untouched
    const prodDir = path.join(dataDir, 'production');
    fs.mkdirSync(prodDir, { recursive: true });
    fs.writeFileSync(path.join(prodDir, 'prod.mjs'), 'ORIGINAL_PROD', 'utf8');

    const draft = evo.proposeConnectorDraft({
      connectorId: 'evo-conn',
      spec: baseSpec(),
      code: GOOD_CODE,
      fixtures: [{ name: 'f1', input: { id: 1 }, expectedOutput: { id: 1 } }],
      description: 'demo draft',
    });
    expect(draft.status).toBe('draft');
    if (draft.status !== 'draft') return;
    expect(draft.permissionsDigest).toMatch(/^[0-9a-f]{64}$/);

    const pdir = path.join(dataDir, 'proposals', draft.proposalId);
    expect(fs.existsSync(path.join(pdir, 'manifest.json'))).toBe(true);
    expect(fs.existsSync(path.join(pdir, 'connector.mjs'))).toBe(true);
    expect(fs.existsSync(path.join(pdir, 'fixtures.json'))).toBe(true);
    expect(fs.readFileSync(path.join(prodDir, 'prod.mjs'), 'utf8')).toBe('ORIGINAL_PROD');

    const row = db.raw.prepare('SELECT proposal_id, status, permissions_digest FROM evo_proposals WHERE proposal_id = ?').get(draft.proposalId) as any;
    expect(row.status).toBe('draft');
    expect(row.permissions_digest).toBe(draft.permissionsDigest);

    const badSpec = evo.proposeConnectorDraft({
      connectorId: 'evo-conn',
      spec: { ...baseSpec(), kind: 'nuclear' } as any,
      code: GOOD_CODE,
      fixtures: [{ input: {} }],
    });
    expect(badSpec.status).toBe('rejected');
  });

  it('runDraftTests fails on syntax errors or bad fixture shape, passes valid code to ready_for_approval', async () => {
    const evo = new EvolutionCore({ db, dataDir });
    const bad = evo.proposeConnectorDraft({
      connectorId: 'evo-conn',
      spec: baseSpec(),
      code: 'export function broken( {',
      fixtures: [{ input: { a: 1 } }],
    });
    if (bad.status !== 'draft') throw new Error('expected draft');
    const badRes = await evo.runDraftTests(bad.proposalId);
    expect(badRes.status).toBe('test_failed');
    expect(badRes.ok).toBe(false);
    expect(badRes.failures.length).toBeGreaterThan(0);

    const noInputFixtures = evo.proposeConnectorDraft({
      connectorId: 'evo-conn',
      spec: baseSpec(),
      code: GOOD_CODE,
      fixtures: [{ expectedOutput: 1 }] as any,
    });
    if (noInputFixtures.status !== 'draft') throw new Error('expected draft');
    expect((await evo.runDraftTests(noInputFixtures.proposalId)).status).toBe('test_failed');

    const good = evo.proposeConnectorDraft({
      connectorId: 'evo-conn',
      spec: baseSpec(),
      code: GOOD_CODE,
      fixtures: [{ input: { a: 1 } }, { input: { a: 2 } }],
    });
    if (good.status !== 'draft') throw new Error('expected draft');
    const goodRes = await evo.runDraftTests(good.proposalId);
    expect(goodRes.status).toBe('ready_for_approval');
    expect(goodRes.ok).toBe(true);
    const row = db.raw.prepare('SELECT status, test_report_json FROM evo_proposals WHERE proposal_id = ?').get(good.proposalId) as any;
    expect(row.status).toBe('ready_for_approval');
    expect(JSON.parse(row.test_report_json).ok).toBe(true);
  });

  it('uses injected sandboxRunner when provided and blocks approveAndStage without human approvedBy', async () => {
    const sandboxCalls: any[] = [];
    const evo = new EvolutionCore({
      db,
      dataDir,
      sandboxRunner: async (_dir, fixture) => {
        sandboxCalls.push(fixture);
        if (fixture?.input?.fail) return { ok: false, error: 'simulated sandbox failure' };
        return { ok: true, output: fixture.input };
      },
    });
    const passDraft = evo.proposeConnectorDraft({
      connectorId: 'evo-conn',
      spec: baseSpec(),
      code: GOOD_CODE,
      fixtures: [{ input: { x: 1 } }, { input: { x: 2 } }],
    });
    if (passDraft.status !== 'draft') return;
    const passRes = await evo.runDraftTests(passDraft.proposalId);
    expect(passRes.status).toBe('ready_for_approval');
    expect(sandboxCalls.length).toBe(2);

    const unauth = evo.approveAndStage(passDraft.proposalId, { approvedBy: '' });
    expect(unauth.ok).toBe(false);
    expect(unauth.requires_human_approval).toBe(true);

    const staged = evo.approveAndStage(passDraft.proposalId, { approvedBy: 'human:reviewer-alice' });
    expect(staged.ok).toBe(true);
    expect(staged.status).toBe('staged');

    const failDraft = evo.proposeConnectorDraft({
      connectorId: 'evo-conn',
      spec: baseSpec(),
      code: GOOD_CODE,
      fixtures: [{ input: { fail: true } }],
    });
    if (failDraft.status !== 'draft') return;
    const failRes = await evo.runDraftTests(failDraft.proposalId);
    expect(failRes.status).toBe('test_failed');
  });

  it('keeps version snapshots, supports rollback with persisted autoUpdateHold, and flags permission changes', async () => {
    const evo = new EvolutionCore({ db, dataDir });
    for (let v = 1; v <= 4; v++) {
      const d = evo.proposeConnectorDraft({
        connectorId: 'evo-conn',
        spec: { ...baseSpec(v > 2 ? ['net:write'] : []), version: `1.0.${v}` },
        code: `${GOOD_CODE}// version ${v}\n`,
        fixtures: [{ input: { v } }],
      });
      if (d.status !== 'draft') throw new Error('expected draft');
      await evo.runDraftTests(d.proposalId);
      const st = evo.approveAndStage(d.proposalId, { approvedBy: 'human:admin', autoInstall: false });
      expect(st.ok).toBe(true);
      if (v === 3) {
        // Permissions changed from v1/v2 baseline -> flagged
        expect(st.permissionsChanged).toBe(true);
      }
    }

    const rb = await evo.rollback('evo-conn');
    expect(rb.ok).toBe(true);
    expect(rb.autoUpdateHold).toBe(true);
    expect(rb.rolledBackTo).not.toBeNull();
    expect(evo.getAutoUpdateHold('evo-conn')).toBe(true);

    // Close and reopen SQLite file with a fresh EvolutionCore to prove persistence.
    db.close();
    db = new SqliteDb(dbPath);
    const evo2 = new EvolutionCore({ db, dataDir });
    expect(evo2.getAutoUpdateHold('evo-conn')).toBe(true);
    expect(evo2.getAutoUpdateHold()).toBe(true);
    const count = (db.raw.prepare('SELECT COUNT(*) as c FROM evo_versions WHERE connector_id = ?').get('evo-conn') as any).c;
    expect(count).toBeGreaterThanOrEqual(3);
  });
});

describe('EvolutionCore L1/L2/L3 self-healing, OAuth single-flight & Skill draft', () => {
  let tmp: string;
  let dataDir: string;
  let db: SqliteDb;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-evo-heal-'));
    dataDir = path.join(tmp, 'evo-data');
    db = new SqliteDb(path.join(tmp, 'runtime.db'));
  });

  afterEach(() => {
    db.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('getL1Remediation maps 401/403/AUTH_EXPIRED, 429, NETWORK_OFFLINE', () => {
    const evo = new EvolutionCore({ db, dataDir });
    expect(evo.getL1Remediation(401)).toEqual({ action: 'reauth', taskState: 'paused_auth_required' });
    expect(evo.getL1Remediation('AUTH_EXPIRED')).toEqual({ action: 'reauth', taskState: 'paused_auth_required' });
    expect(evo.getL1Remediation('403')).toEqual({ action: 'reauth', taskState: 'paused_auth_required' });
    expect(evo.getL1Remediation(429)).toEqual({ action: 'backoff', delayMs: 30000 });
    expect(evo.getL1Remediation('RATE_LIMITED', { retryAfterMs: 1500 })).toEqual({ action: 'backoff', delayMs: 1500 });
    expect(evo.getL1Remediation('NETWORK_OFFLINE')).toEqual({ action: 'fail_fast_offline', retryable: true });
  });

  it('recordConnectorOutcome precise thresholds: rate spike with >=10 samples and crash streak >=3', () => {
    const evo = new EvolutionCore({ db, dataDir });
    // 8 successes + 1 failure (total 9) -> continue; 1 failure (total 10, failures 2, rate 0.2 not >0.2) -> continue; 1 failure (total 11, failures 3, rate 0.27) -> rolled_back
    for (let i = 0; i < 8; i++) {
      expect(evo.recordConnectorOutcome({ connectorId: 'c-rate', opId: 'fetch', ok: true }).action).toBe('continue');
    }
    expect(evo.recordConnectorOutcome({ connectorId: 'c-rate', opId: 'fetch', ok: false }).action).toBe('continue');
    expect(evo.recordConnectorOutcome({ connectorId: 'c-rate', opId: 'fetch', ok: false }).action).toBe('continue');
    const rb1 = evo.recordConnectorOutcome({ connectorId: 'c-rate', opId: 'fetch', ok: false });
    expect(rb1.action).toBe('rolled_back');
    expect(rb1.autoUpdateHold).toBe(true);
    expect(evo.getAutoUpdateHold('c-rate')).toBe(true);

    // Consecutive crashes >= 3 even before sample count 10 (only explicit crashed / crash codes count)
    const evo2 = new EvolutionCore({ db, dataDir });
    // Plain business failures do NOT increment consecutive_crashes or trigger crash rollback:
    for (let i = 0; i < 3; i++) {
      expect(evo2.recordConnectorOutcome({ connectorId: 'c-plain-fail', opId: 'fetch', ok: false, errorCode: 'UPSTREAM_CHANGED' }).action).toBe('continue');
    }
    const plainRow = db.raw.prepare('SELECT consecutive_crashes, failures FROM evo_metrics WHERE connector_id = ? AND op_id = ?').get('c-plain-fail', 'fetch') as any;
    expect(plainRow.consecutive_crashes).toBe(0);
    expect(plainRow.failures).toBe(3);

    expect(evo2.recordConnectorOutcome({ connectorId: 'c-crash', opId: 'fetch', ok: false, crashed: true, errorCode: 'TIER_P_CRASHED' }).action).toBe('continue');
    expect(evo2.recordConnectorOutcome({ connectorId: 'c-crash', opId: 'fetch', ok: false, crashed: true, errorCode: 'TIER_P_CRASHED' }).action).toBe('continue');
    const crashRb = evo2.recordConnectorOutcome({ connectorId: 'c-crash', opId: 'fetch', ok: false, crashed: true, errorCode: 'TIER_P_CRASHED' });
    expect(crashRb.action).toBe('rolled_back');
    expect(crashRb.autoUpdateHold).toBe(true);

    const mRow = db.raw.prepare('SELECT total, failures, consecutive_crashes, baseline_error_rate FROM evo_metrics WHERE connector_id = ? AND op_id = ?').get('c-crash', 'fetch') as any;
    expect(mRow.total).toBe(3);
    expect(mRow.failures).toBe(3);
    expect(mRow.consecutive_crashes).toBe(3);
    expect(mRow.baseline_error_rate).toBeCloseTo(0.02);
  });

  it('proposeSelfHeal enforces failure threshold, equal permissionsDigest and shadow runs before hot swap', async () => {
    const evo = new EvolutionCore({ db, dataDir });
    // Baseline draft with permissions ['net:read']
    const draft = evo.proposeConnectorDraft({
      connectorId: 'evo-conn',
      spec: baseSpec(),
      code: GOOD_CODE,
      fixtures: [{ input: { q: 1 } }],
    });
    if (draft.status !== 'draft') throw new Error('expected draft');
    await evo.runDraftTests(draft.proposalId);
    evo.approveAndStage(draft.proposalId, { approvedBy: 'human:admin' });

    // Low failure rate -> human approval
    const lowRate = await evo.proposeSelfHeal({
      connectorId: 'evo-conn',
      failureRate: 0.1,
      sampleCount: 20,
      newCode: GOOD_CODE + '// fix\n',
      fixtures: [{ input: { q: 1 } }],
    });
    expect(lowRate.status).toBe('requires_human_approval');
    expect(lowRate.requires_human_approval).toBe(true);

    // Permission digest changed -> human approval
    const permChanged = await evo.proposeSelfHeal({
      connectorId: 'evo-conn',
      failureRate: 0.6,
      sampleCount: 30,
      newCode: GOOD_CODE + '// fix perm\n',
      fixtures: [{ input: { q: 1 } }],
      newSpec: { ...baseSpec(['net:admin']) },
    });
    expect(permChanged.status).toBe('requires_human_approval');
    expect(permChanged.requires_human_approval).toBe(true);
    expect(permChanged.reasons.length).toBeGreaterThan(0);

    // Valid conditions + shadowRun -> hot_swapped
    let shadowCalls = 0;
    const swapped = await evo.proposeSelfHeal({
      connectorId: 'evo-conn',
      failureRate: 0.6,
      sampleCount: 30,
      newCode: GOOD_CODE + '// fixed parser\n',
      fixtures: [{ input: { q: 1 } }],
      newSpec: baseSpec(), // identical permissions
      shadowRun: async () => {
        shadowCalls++;
        return { ok: true };
      },
    });
    expect(swapped.status).toBe('hot_swapped');
    expect(swapped.requires_human_approval).toBe(false);
    expect(shadowCalls).toBe(3);

    // Shadow failure -> requires human approval
    const badShadow = await evo.proposeSelfHeal({
      connectorId: 'evo-conn',
      failureRate: 0.5,
      sampleCount: 15,
      newCode: GOOD_CODE + '// bad fix\n',
      fixtures: [{ input: { q: 1 } }],
      newSpec: baseSpec(),
      shadowRun: async () => ({ ok: false, error: 'regression' }),
    });
    expect(badShadow.requires_human_approval).toBe(true);
  });

  it('refreshOAuthSingleFlight deduplicates 5 concurrent refreshes into a single refreshFn call', async () => {
    const evo = new EvolutionCore({ db, dataDir });
    let calls = 0;
    const refreshFn = async () => {
      calls++;
      await new Promise((r) => setTimeout(r, 40));
      return { token: `token-${calls}`, expiresIn: 3600 };
    };
    const results = await Promise.all(
      Array.from({ length: 5 }, () => evo.refreshOAuthSingleFlight('oauth:account-1', refreshFn)),
    );
    expect(calls).toBe(1);
    for (const r of results) {
      expect(r.token).toBe('token-1');
    }
    // After completion, a subsequent refresh runs again.
    await evo.refreshOAuthSingleFlight('oauth:account-1', refreshFn);
    expect(calls).toBe(2);
  });

  it('distillSkillDraft produces deterministic draft cards without faking verification and writes to memory', async () => {
    const memory = {
      cards: [] as any[],
      recordSkillIndexCard(card: any) {
        this.cards.push(card);
      },
    };
    const evo = new EvolutionCore({ db, dataDir, memory, provider: { complete: async () => { throw new Error('LLM offline'); } } });
    const items = [
      { body: '遇到 ICS 折行时需要先展开行首空格再解析属性', memoryId: 'm-1' },
      { body: 'TZID 字段需要保留用于跨时区时间计算', memoryId: 'm-2' },
    ];
    const card = await evo.distillSkillDraft(items);
    expect(card.draft).toBe(true);
    expect(card.sourceMemoryIds).toEqual(['m-1', 'm-2']);
    expect(typeof card.skillId).toBe('string');
    expect(typeof card.name).toBe('string');
    expect(typeof card.whenToUse).toBe('string');
    expect(card.verified).toBeUndefined();
    expect(memory.cards.length).toBe(1);
    expect(memory.cards[0].draft).toBe(true);
  });
});
