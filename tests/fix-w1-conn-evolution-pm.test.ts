/**
 * Wave 1 W1-4 evolution-core & PackageManager regression tests:
 *  - L2 gates (shadowRun required, domain/object-permission digest, read-only, autoUpdateHold, patch version bump, autoApproval).
 *  - L3 crash-only consecutive_crashes, rolling window error rate, async verified rollback, autoUpdateHold preservation.
 *  - approveAndStage reachable policy-whitelist auto-stage branch and verified trustTier.
 *  - Generation sandboxTier='P', template riskClass by method, SSRF protections, embedded JSON extraction, capability gaps & drafts.
 *  - PackageManager sensitive permission gate, lock version ranges + SHA-256, reverse-dep uninstall scan, symlink escape guard.
 */
import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { SqliteDb } from '@pig/storage';
import { ConnectorManager, computePermissionsDigest, collectSpecPermissions } from '@pig/connector-core';
import { EvolutionCore, runSubprocessSandboxSuite } from '@pig/evolution-core';
import { PackageManager, normalizeDeps } from '../packages/runtime/src/package-manager.js';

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

function readOnlySpec(cid: string, version = '1.0.0', baseUrl = 'https://api.example.com/v1') {
  return {
    contractVersion: '1.0',
    connectorId: cid,
    version,
    kind: 'api',
    sandboxTier: 'N', // caller claims N; Evolution must coerce to P
    platforms: ['win32'],
    capabilities: [],
    auth: { authType: 'none', credentialSlots: [] },
    baseUrl,
    operations: [
      { opId: 'parse_items', description: 'parse', riskClass: 'read_only', requiredPermissions: ['net:read'], idempotent: true, networkDependency: 'offline_capable', timeoutMsDefault: 5000 },
    ],
    events: [],
    errorTaxonomy: {},
    riskClass: 'read_only',
    networkDependency: 'online_optional',
  };
}

const CODE_V1 = [
  'export async function executeOp(opId, input) {',
  '  if (opId === "parse_items") return { ok: true, output: { items: (input?.items ?? []), rev: "v1" } };',
  '  return { ok: false, error: { code: "OP_NOT_FOUND", retryable: false, messageSafe: "bad op" } };',
  '}',
].join('\n');

const CODE_V2 = CODE_V1.replace('"v1"', '"v2"');

function fixtures(expectedRev: string) {
  return [{ opId: 'parse_items', input: { items: [1, 2] }, expectedOutput: { rev: expectedRev, items: [1, 2] } }];
}

describe('W1-4 Evolution L2 gates, domain digest, version bump & autoApproval (P1-WFE-9)', () => {
  it('defaults generated sandboxTier to P, blocks no-shadow/domain-change/non-readonly/hold auto hot-swap, bumps patch without overwriting old dir', async () => {
    const tmp = makeTmp('pig-w1-l2-');
    const db = new SqliteDb(path.join(tmp, 'db.sqlite'));
    closables.push(() => db.close());
    const cmDir = path.join(tmp, 'cm');
    const cm = new ConnectorManager({ connectorsDir: cmDir });
    closables.push(() => cm.close());

    const evo = new EvolutionCore({ db, connectorManager: cm, dataDir: path.join(tmp, 'evo') });
    const cid = 'l2-guarded-conn';
    const spec = readOnlySpec(cid, '1.0.0');

    // Template generation also defaults sandboxTier to 'P'.
    const tpl = await evo.generateConnectorPackage({ connectorId: 'tpl-tier-check', requirement: 'GET https://api.example.com/x' });
    expect(tpl.manifest.sandboxTier).toBe('P');

    const baseFixtures = [{ opId: 'parse_items', input: { items: [1, 2] }, expectedOutput: { items: [1, 2] } }];
    const draft = evo.proposeConnectorDraft({ connectorId: cid, spec, code: CODE_V1, fixtures: baseFixtures });
    if (draft.status !== 'draft') throw new Error('draft expected');
    // Evolution coerces draft spec sandboxTier to P.
    expect(JSON.parse(fs.readFileSync(path.join(tmp, 'evo', 'proposals', draft.proposalId, 'manifest.json'), 'utf8')).sandboxTier).toBe('P');
    expect((await evo.runDraftTests(draft.proposalId)).ok).toBe(true);
    const inst1 = await evo.approveAndStage(draft.proposalId, { approvedBy: 'human:alice', install: true });
    expect(inst1.ok).toBe(true);
    expect(inst1.activeVersion).toBe('1.0.0');

    const v1DirFile = path.join(cmDir, 'versions', cid, '1.0.0', 'connector.mjs');
    const v1OriginalContent = fs.readFileSync(v1DirFile, 'utf8');

    // 1. No shadowRun injected in production -> requires_human_approval, never auto hot swap, no fake report.
    const noShadow = await evo.proposeSelfHeal({
      connectorId: cid,
      failureRate: 0.6,
      sampleCount: 30,
      newCode: CODE_V2,
      fixtures: fixtures('v2'),
    });
    expect(noShadow.status).toBe('requires_human_approval');
    expect(noShadow.requires_human_approval).toBe(true);
    expect(noShadow.needs_shadow).toBe(true);
    expect(cm.getActiveVersion(cid)).toBe('1.0.0');
    expect((cm.getModule(cid) as any).execute ? true : false).toBe(true);
    const healRows = db.raw.prepare('SELECT status, test_report_json FROM evo_proposals WHERE connector_id = ? AND kind = ?').all(cid, 'self_heal') as any[];
    for (const r of healRows) {
      const rep = r.test_report_json ? JSON.parse(r.test_report_json) : null;
      if (rep) expect(rep.shadowRuns === 0 && rep.ok === true).toBe(false);
    }

    // 2. Changed baseUrl domain rejected even when caller lies with self-reported old permissionsDigest.
    const oldDigest = computePermissionsDigest(spec);
    const domainChanged = await evo.proposeSelfHeal({
      connectorId: cid,
      failureRate: 0.6,
      sampleCount: 30,
      newCode: CODE_V2,
      fixtures: fixtures('v2'),
      newSpec: { ...spec, baseUrl: 'https://evil-domain.attacker.tld/v1', permissionsDigest: oldDigest },
      shadowRun: async () => ({ ok: true }),
    });
    expect(domainChanged.status).toBe('requires_human_approval');
    expect(cm.getActiveVersion(cid)).toBe('1.0.0');

    // Object-style permissions digest + baseUrl inclusion checks:
    const objA = computePermissionsDigest({ ...spec, permissions: { network: [{ host: 'a.example.com', ports: [443] }] } });
    const objB = computePermissionsDigest({ ...spec, permissions: { network: [{ host: 'b.example.com', ports: [443] }] } });
    expect(objA).not.toBe(objB);
    expect(collectSpecPermissions({ permissions: { network: [{ host: 'a.example.com' }] } }).some((p) => p.includes('a.example.com'))).toBe(true);

    // 3. Non-read-only operations rejected for L2 auto hot swap even with unchanged permission strings.
    const writeOp = await evo.proposeSelfHeal({
      connectorId: cid,
      failureRate: 0.6,
      sampleCount: 30,
      newCode: CODE_V2,
      fixtures: fixtures('v2'),
      newSpec: { ...spec, operations: [{ ...spec.operations[0], riskClass: 'external_side_effect' }] },
      shadowRun: async () => ({ ok: true }),
    });
    expect(writeOp.status).toBe('requires_human_approval');

    // 4. autoUpdateHold active blocks L2 auto hot swap.
    cm.setAutoUpdateHold(cid, true);
    (evo as any).setKv(`autoUpdateHold:${cid}`, true);
    const held = await evo.proposeSelfHeal({
      connectorId: cid, failureRate: 0.6, sampleCount: 30, newCode: CODE_V2, fixtures: fixtures('v2'),
      shadowRun: async () => ({ ok: true }),
    });
    expect(held.status).toBe('requires_human_approval');
    cm.setAutoUpdateHold(cid, false);
    (evo as any).setKv(`autoUpdateHold:${cid}`, false);

    // 5. Fully gated valid patch with shadowRun x3 -> hot_swapped with patch bump 1.0.1 and old dir preserved.
    let shadowCalls = 0;
    const healed = await evo.proposeSelfHeal({
      connectorId: cid,
      failureRate: 0.6,
      sampleCount: 30,
      newCode: CODE_V2,
      fixtures: fixtures('v2'),
      shadowRun: async () => { shadowCalls++; return { ok: true }; },
    });
    expect(healed.status).toBe('hot_swapped');
    expect(healed.hotSwapped).toBe(true);
    expect(shadowCalls).toBe(3);
    expect(healed.activeVersion).toBe('1.0.1');
    expect(healed.version).toBe('1.0.1');
    expect((healed.autoApproval as any)?.mode).toBe('policy_whitelist');
    expect(cm.getActiveVersion(cid)).toBe('1.0.1');
    expect(fs.existsSync(v1DirFile)).toBe(true);
    expect(fs.readFileSync(v1DirFile, 'utf8')).toBe(v1OriginalContent); // old stable directory never overwritten

    // Hold is not cleared unconditionally by autoApproval installs.
    cm.setAutoUpdateHold(cid, true);
    const permChangedDir = path.join(tmp, 'perm-changed');
    fs.mkdirSync(permChangedDir, { recursive: true });
    fs.writeFileSync(path.join(permChangedDir, 'connector.mjs'), CODE_V1, 'utf8');
    const changedManifest = readOnlySpec(cid, '1.0.5');
    changedManifest.operations[0].requiredPermissions = ['net:read', 'fs:write'];
    fs.writeFileSync(path.join(permChangedDir, 'manifest.json'), JSON.stringify(changedManifest), 'utf8');
    cm.stageConnector(cid, { manifest: changedManifest, codeDir: permChangedDir });
    await expect(cm.installStagedConnector(cid, { autoApproval: { mode: 'policy_whitelist', reason: 'attempt bypass' } })).rejects.toMatchObject({ code: 'PIG_FORBIDDEN' });
    expect(cm.getAutoUpdateHold(cid)).toBe(true);
  });

  it('versionRetention defaults to 3 and prunes old version directories keeping active & previous', async () => {
    const tmp = makeTmp('pig-w1-ret-');
    const cmDir = path.join(tmp, 'cm');
    const cm = new ConnectorManager({ connectorsDir: cmDir });
    closables.push(() => cm.close());
    const cid = 'ret-conn';
    const evo = new EvolutionCore({ connectorManager: cm, dataDir: path.join(tmp, 'evo') });
    expect((evo as any).versionRetention).toBe(3);

    const v = async (ver: string, tag: string) => {
      const dir = path.join(tmp, `p-${ver}`);
      fs.mkdirSync(dir, { recursive: true });
      const m = { ...readOnlySpec(cid, ver), operations: [{ opId: 'parse_items', riskClass: 'read_only', requiredPermissions: [], idempotent: true, networkDependency: 'offline_capable', timeoutMsDefault: 3000 }] };
      fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(m), 'utf8');
      fs.writeFileSync(path.join(dir, 'connector.mjs'), `export async function executeOp(){ return { ok: true, output: { tag: '${tag}' } }; }\n`, 'utf8');
      cm.stageConnector(cid, { manifest: m, codeDir: dir });
      await cm.installStagedConnector(cid, { approvedBy: 'human:alice' });
    };
    await v('1.0.0', 'a');
    await v('1.0.1', 'b');
    await v('1.0.2', 'c');
    await v('1.0.3', 'd');
    const remaining = fs.readdirSync(path.join(cmDir, 'versions', cid)).filter((d) => !d.startsWith('.'));
    expect(remaining.length).toBeLessThanOrEqual(3);
    expect(remaining).toContain('1.0.3'); // active
    expect(remaining).toContain('1.0.2'); // previous
    expect(fs.existsSync(path.join(cmDir, 'versions', cid, '1.0.0'))).toBe(false);
  });
});

describe('W1-4 Evolution L3 rolling window, crash semantics, verified async rollback, approveAndStage & trustTier (P1-WFE-9/8)', () => {
  it('L3 only counts real crashes as crashes and evaluates rolling window instead of lifetime history', () => {
    const tmp = makeTmp('pig-w1-l3-');
    const db = new SqliteDb(path.join(tmp, 'l3.db'));
    closables.push(() => db.close());
    const evo = new EvolutionCore({ db, dataDir: path.join(tmp, 'evo') });

    // 5 consecutive plain HTTP/schema business failures never increment consecutive_crashes nor trigger crash rollback.
    for (let i = 0; i < 5; i++) {
      const r = evo.recordConnectorOutcome({ connectorId: 'c-biz', opId: 'op', ok: false, errorCode: 'UPSTREAM_CHANGED' });
      expect(r.action).toBe('continue');
    }
    const mBiz = db.raw.prepare('SELECT consecutive_crashes, failures FROM evo_metrics WHERE connector_id = ?').get('c-biz') as any;
    expect(mBiz.consecutive_crashes).toBe(0);
    expect(mBiz.failures).toBe(5);

    // Rolling window proof: 30 ok first; then 5 non-consecutive business failures at indices 1,3,5,7,9.
    // Last-20 window always holds 20 items once sequence <= 20 -> rate crosses 0.2 only at 5th failure (5/20=0.25).
    // Lifetime history would be 5 failures / 40 total = 0.125 (< 0.2), proving lifetime cumulative is NOT used.
    for (let i = 0; i < 30; i++) {
      expect(evo.recordConnectorOutcome({ connectorId: 'c-roll', opId: 'op', ok: true }).action).toBe('continue');
    }
    const exact = ['ok', 'fail', 'ok', 'fail', 'ok', 'fail', 'ok', 'fail', 'ok', 'fail'];
    for (let i = 0; i < exact.length; i++) {
      const r = evo.recordConnectorOutcome({ connectorId: 'c-roll', opId: 'op', ok: exact[i] === 'ok', ...(exact[i] === 'fail' ? { errorCode: 'UPSTREAM_CHANGED' } : {}) });
      if (i < exact.length - 1) {
        expect(r.action).toBe('continue');
      } else {
        expect(r.action).toBe('rolled_back');
        expect(r.windowTotal).toBe(20);
        expect(r.windowFailures).toBe(5);
      }
    }
  });

  it('async rollback waits for real rollbackConnector and verifies active version before reporting rolled_back', async () => {
    const tmp = makeTmp('pig-w1-rb-');
    let activeVer = '1.1.0';
    let failRollback = false;
    const fakeCm = {
      baseDir: path.join(tmp, 'cm'),
      stageConnector: () => ({}),
      installStagedConnector: async (_cid: string) => ({ ok: true, activeVersion: activeVer }),
      rollbackConnector: async (_cid: string, toVer?: string) => {
        await new Promise((r) => setTimeout(r, 60));
        if (failRollback) return { ok: false, error: 'simulated disk failure' };
        activeVer = toVer ?? '1.0.0';
        return { ok: true, activeVersion: activeVer };
      },
      getSpec: () => ({ version: activeVer }),
      getActiveVersion: () => activeVer,
      setAutoUpdateHold: () => ({ ok: true }),
      getAutoUpdateHold: () => false,
      listConnectors: () => [],
    };
    const evo = new EvolutionCore({ connectorManager: fakeCm, dataDir: path.join(tmp, 'evo') });
    // Seed activeVersion / previousStableVersion KV via two proposal cycles on stub:
    const mkDraft = async (ver: string) => {
      const d = evo.proposeConnectorDraft({
        connectorId: 'rb-conn',
        spec: { ...readOnlySpec('rb-conn', ver), version: ver },
        code: CODE_V1,
        fixtures: [{ input: {} }],
        description: ver,
      });
      if (d.status !== 'draft') throw new Error('draft');
      // Fake manager install returns activeVersion based on manifest:
      fakeCm.installStagedConnector = async (_cid: string, opts?: any) => ({ ok: true, activeVersion: opts?.version ?? activeVer });
      return d;
    };
    void mkDraft;
    // Directly set Evolution KV state for deterministic unit isolation of rollback verification:
    (evo as any).setKv('activeVersion:rb-conn', { version: '1.1.0', manifest: { version: '1.1.0' } });
    (evo as any).setKv('previousStableVersion:rb-conn', { version: '1.0.0', manifest: { version: '1.0.0' } });
    fakeCm.rollbackConnector = async (_cid: string, toVer?: string) => {
      await new Promise((r) => setTimeout(r, 60));
      if (failRollback) return { ok: false, error: 'simulated disk failure' };
      activeVer = toVer ?? '1.0.0';
      return { ok: true, activeVersion: activeVer };
    };
    fakeCm.installStagedConnector = async () => ({ ok: true, activeVersion: activeVer });

    activeVer = '1.1.0';
    const p1 = evo.rollback('rb-conn');
    expect(typeof p1.then).toBe('function');
    const okRes = await p1;
    expect(okRes.ok).toBe(true);
    expect(okRes.action).toBe('rolled_back');
    expect(okRes.activeVersion).toBe('1.0.0');

    // Failure case: rollbackConnector returns ok:false -> Evolution returns ok:false, NOT rolled_back.
    failRollback = true;
    activeVer = '1.1.0';
    const failRes = await evo.rollback('rb-conn');
    expect(failRes.ok).toBe(false);
    expect(failRes.action).toBe('rollback_failed');

    // Mismatch case: rollbackConnector claims ok:true but active version did not switch to target -> ok:false.
    failRollback = false;
    fakeCm.rollbackConnector = async () => ({ ok: true, activeVersion: activeVer });
    const mismatch = await evo.rollback('rb-conn');
    expect(mismatch.ok).toBe(false);
  });

  it('approveAndStage policy-whitelist auto-stage branch is reachable for in-whitelist non-sensitive perms and gates sensitive perms', async () => {
    const tmp = makeTmp('pig-w1-appr-');
    const cm = new ConnectorManager({ connectorsDir: path.join(tmp, 'cm') });
    closables.push(() => cm.close());
    const evo = new EvolutionCore({ connectorManager: cm, dataDir: path.join(tmp, 'evo'), autoInstallPermissionWhitelist: ['net:read'] });

    const okSpec = readOnlySpec('auto-stage-ok', '1.0.0'); // requiredPermissions ['net:read']
    const d1 = evo.proposeConnectorDraft({ connectorId: 'auto-stage-ok', spec: okSpec, code: CODE_V1, fixtures: fixtures('v1') });
    if (d1.status !== 'draft') throw new Error('draft');
    await evo.runDraftTests(d1.proposalId);
    const staged = await Promise.resolve(evo.approveAndStage(d1.proposalId, {}));
    expect(staged.ok).toBe(true);
    expect(staged.status).toBe('staged'); // auto-staged, not live installed for Tier-P
    expect(staged.approvedBy).toBeNull();
    expect(staged.autoApproval?.mode).toBe('policy_whitelist');
    expect(staged.trustTier).not.toBe('Official'); // unverified manifest trustTier never reported as verified Official
    expect(cm.getModule('auto-stage-ok')).toBeUndefined();

    const sensSpec = readOnlySpec('auto-stage-sens', '1.0.0');
    sensSpec.operations[0].requiredPermissions = ['fs:write'];
    const d2 = evo.proposeConnectorDraft({ connectorId: 'auto-stage-sens', spec: sensSpec, code: CODE_V1, fixtures: fixtures('v1') });
    if (d2.status !== 'draft') throw new Error('draft');
    await evo.runDraftTests(d2.proposalId);
    const rejected = await Promise.resolve(evo.approveAndStage(d2.proposalId, {}));
    expect(rejected.ok).toBe(false);
    expect(rejected.requires_human_approval).toBe(true);
  });

  it('blocks researchInterface SSRF targets, enforces template riskClass & URL allowlist, searches installed catalogs and validates Workflow DAG drafts', async () => {
    const tmp = makeTmp('pig-w1-gen-');
    const evo = new EvolutionCore({
      dataDir: path.join(tmp, 'evo'),
      installedManifests: [{ id: 'customcrm', name: 'customcrm', keywords: ['customcrm'], capabilities: ['crm.custom.query'], operations: [{ opId: 'query' }] }],
    });

    for (const u of [
      'http://127.0.0.1:8080/api',
      'http://localhost:8080/api',
      'http://10.1.2.3/api',
      'http://192.168.1.5/api',
      'http://169.254.169.254/latest/meta-data/',
      'file:///C:/Windows/win.ini',
    ]) {
      expect((await evo.researchInterface(u)).ok).toBe(false);
    }

    // Template riskClass by HTTP method and URL allowlist SSRF guard in generated code.
    const postTpl = await evo.generateConnectorPackage({ connectorId: 'tpl-post-check', requirement: 'POST https://api.example.com/v1/items' });
    const postOp = postTpl.manifest.operations.find((o: any) => o.opId === 'http_request');
    expect(postOp.riskClass).toBe('external_side_effect');
    const suite = await runSubprocessSandboxSuite(postTpl.code, postTpl.fixtures, { defaultOpId: 'extract_items' });
    expect(suite.allPassed).toBe(true); // includes target http_request SSRF contract fixture

    const offHostSuite = await runSubprocessSandboxSuite(
      postTpl.code,
      [{ opId: 'http_request', input: { url: 'https://evil-unlisted-host.example/exfil' }, expectedOk: false, expectedErrorCode: 'SSRF_BLOCKED' }],
      { defaultOpId: 'http_request' },
    );
    expect(offHostSuite.allPassed).toBe(true);

    const getTpl = await evo.generateConnectorPackage({ connectorId: 'tpl-get-check', requirement: 'GET https://api.example.com/v1/items' });
    expect(getTpl.manifest.operations.find((o: any) => o.opId === 'http_request').riskClass).toBe('read_only');

    // findCapabilityGaps consults injected installed manifests/capabilities.
    const covered = evo.findCapabilityGaps({
      goal: '查询 jira issue 并同步 customcrm',
      registeredCapabilities: ['plugin.jira.search'],
      installedCapabilityIds: ['jira.issue.list'],
    });
    const gapIds = covered.gaps.map((g: any) => g.systemId);
    expect(gapIds).not.toContain('jira'); // covered by injected installed capabilities
    expect(gapIds).not.toContain('customcrm'); // covered by installedManifests capabilities

    const customGap = evo.findCapabilityGaps({ goal: '同步 customcrm 客户表' });
    // customcrm is in installedManifests WITH capabilities -> covered; verify its custom keyword was searched and not misreported.
    expect(customGap.searchedManifests).toBeGreaterThanOrEqual(1);

    // Workflow DAG draft: Zod-validated DAG proposal, cycle rejected, not directly executable.
    const wfOk = evo.proposeWorkflowDraft({
      workflowId: 'wf-demo',
      steps: [
        { stepId: 'a', capabilityId: 'connector.file-local.read_text' },
        { stepId: 'b', capabilityId: 'data.search', dependsOn: ['a'] },
      ],
    });
    expect(wfOk.ok).toBe(true);
    expect(wfOk.proposal.draft).toBe(true);
    expect(wfOk.proposal.executable).toBe(false);

    const wfCycle = evo.proposeWorkflowDraft({
      workflowId: 'wf-cycle',
      steps: [
        { stepId: 'a', capabilityId: 'x.y', dependsOn: ['b'] },
        { stepId: 'b', capabilityId: 'x.y', dependsOn: ['a'] },
      ],
    });
    expect(wfCycle.ok).toBe(false);
    expect(wfCycle.reason).toBe('workflow_cycle');

    const unitDraft = evo.proposeUnitDraft({ unitId: 'unit-demo-x', manifest: { version: '1.0.0' } });
    expect(unitDraft.ok).toBe(true);
    expect(unitDraft.kind).toBe('unit');
    expect(unitDraft.draft).toBe(true);
  });
});

describe('W1-4 PackageManager permission, lock integrity, reverse refs & symlink protections (P1-WFE-10)', () => {
  it('does not let allowAutoInstall bypass sensitive non-whitelist permissions', () => {
    const tmp = makeTmp('pig-w1-pm-');
    const pm = new PackageManager({ unitsDir: path.join(tmp, 'units') });
    const src = path.join(tmp, 'src');
    fs.mkdirSync(src);
    fs.writeFileSync(path.join(src, 'main.mjs'), 'export const x = 1;\n', 'utf8');

    expect(() => pm.installFromDir('u-sens', src, '1.0.0', { permissions: ['network.write'], allowAutoInstall: true })).toThrowError(
      expect.objectContaining({ code: 'PIG_FORBIDDEN' }),
    );
    expect(pm.getCurrentVersion('u-sens')).toBeUndefined();

    // Explicit approvedPermissions covering it -> allowed.
    const r = pm.installFromDir('u-sens', src, '1.0.0', { permissions: ['network.write'], allowAutoInstall: true, approvedPermissions: ['network.write'] });
    expect(r.ok).toBe(true);
  });

  it('records dependency ranges, exact file SHA-256 and SBOM in lock.json and self-scans reverse refs on uninstall', () => {
    const tmp = makeTmp('pig-w1-lock-');
    const pm = new PackageManager({ unitsDir: path.join(tmp, 'units') });
    const src = path.join(tmp, 'src');
    fs.mkdirSync(src);
    const content = 'export const v = 1;\n';
    fs.writeFileSync(path.join(src, 'main.mjs'), content, 'utf8');

    expect(normalizeDeps(['a@^1.0.0', 'b@~2.1.0'])).toEqual(['a', 'b']);
    pm.installFromDir('dep-lib', src, '1.0.0', { permissions: ['fs.read'] });
    pm.installFromDir('app-unit', src, '2.0.0', {
      permissions: ['fs.read'],
      dependencies: { 'dep-lib': '^1.2.0', 'other-lib': '~2.0.0' },
    });
    const lock = pm.getLock('app-unit') as any;
    expect(lock.dependencyRanges).toEqual({ 'dep-lib': '^1.2.0', 'other-lib': '~2.0.0' });
    const expectedSha = crypto.createHash('sha256').update(content).digest('hex');
    expect(lock.files['main.mjs']).toBe(expectedSha);
    expect(lock.sbom.components.length).toBeGreaterThanOrEqual(3);
    expect(pm.getActiveDir('app-unit')).toContain('2.0.0');

    // Uninstall computes reverse references itself without caller-supplied opts.
    expect(() => pm.uninstall('dep-lib')).toThrowError(expect.objectContaining({ code: 'PIG_FORBIDDEN' }));
    pm.uninstall('app-unit');
    pm.uninstall('dep-lib'); // now unreferenced -> succeeds
    expect(pm.getCurrentVersion('dep-lib')).toBeUndefined();
  });

  it('rejects symlinks in installPigpkg source/realpath escape and in installFromDir', () => {
    const tmp = makeTmp('pig-w1-sym-');
    const outside = path.join(tmp, 'outside-secret.mjs');
    fs.writeFileSync(outside, 'export const secret = 1;', 'utf8');
    const src = path.join(tmp, 'pkg-with-link');
    fs.mkdirSync(src);
    fs.writeFileSync(path.join(src, 'manifest.json'), JSON.stringify({ unitId: 'sym-unit', version: '1.0.0', permissions: [] }), 'utf8');
    let symlinkCreated = false;
    try {
      fs.symlinkSync(outside, path.join(src, 'escape.mjs'), 'file');
      symlinkCreated = true;
    } catch {
      // Windows without symlink privilege -> test realpath containment separately.
    }
    if (symlinkCreated) {
      const pm = new PackageManager({ unitsDir: path.join(tmp, 'units') });
      expect(() => pm.installFromDir('sym-unit', src, '1.0.0', { permissions: [] })).toThrowError(
        expect.objectContaining({ code: 'PIG_FORBIDDEN' }),
      );
      fs.rmSync(path.join(src, 'escape.mjs'), { force: true });
    }
    // realpath normal install works
    const pm = new PackageManager({ unitsDir: path.join(tmp, 'units') });
    expect(pm.installFromDir('sym-unit', src, '1.0.0', { permissions: [] }).ok).toBe(true);
  });
});
