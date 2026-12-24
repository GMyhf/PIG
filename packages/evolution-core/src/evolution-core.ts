import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import {
  canonicalJsonStringify,
  collectSpecPermissions,
  computePermissionsDigest,
  sha256Hex,
  validateConnectorSpecLocal,
} from './utils.js';

export interface SandboxTestOutcome {
  ok: boolean;
  output?: any;
  error?: string;
  [key: string]: unknown;
}

export interface EvolutionCoreOptions {
  db?: any;
  provider?: any;
  connectorManager?: any;
  policy?: any;
  memory?: any;
  sandboxRunner?: (dir: string, fixture: any, codePath?: string) => Promise<SandboxTestOutcome | boolean | any>;
  shadowRun?: (input: any, code?: string) => Promise<any> | any;
  dataDir?: string;
}

interface ProposalRecord {
  proposalId: string;
  connectorId: string;
  kind: string;
  status: string;
  version: string;
  permissionsDigest: string;
  manifest: any;
  code: string;
  fixtures: any[];
  testReport: any;
  approvedBy?: string | null;
  description?: string | null;
  createdAt: string;
  updatedAt: string;
}

const EVOLUTION_MIGRATIONS = [
  {
    version: 7400,
    name: 'evo_proposals_table',
    sql: `CREATE TABLE IF NOT EXISTS evo_proposals (
      proposal_id TEXT PRIMARY KEY,
      connector_id TEXT,
      kind TEXT NOT NULL DEFAULT 'connector',
      status TEXT NOT NULL,
      version TEXT,
      permissions_digest TEXT,
      manifest_json TEXT,
      code TEXT,
      fixtures_json TEXT,
      test_report_json TEXT,
      approved_by TEXT,
      description TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_evo_proposals_connector ON evo_proposals(connector_id, created_at);`,
  },
  {
    version: 7401,
    name: 'evo_metrics_table',
    sql: `CREATE TABLE IF NOT EXISTS evo_metrics (
      connector_id TEXT NOT NULL,
      op_id TEXT NOT NULL DEFAULT '*',
      total INTEGER NOT NULL DEFAULT 0,
      failures INTEGER NOT NULL DEFAULT 0,
      consecutive_crashes INTEGER NOT NULL DEFAULT 0,
      baseline_error_rate REAL NOT NULL DEFAULT 0.02,
      last_error_code TEXT,
      updated_at TEXT,
      PRIMARY KEY (connector_id, op_id)
    );`,
  },
  {
    version: 7402,
    name: 'evo_kv_and_versions_tables',
    sql: `CREATE TABLE IF NOT EXISTS evo_kv (
      key TEXT PRIMARY KEY,
      value_json TEXT NOT NULL,
      updated_at TEXT
    );
    CREATE TABLE IF NOT EXISTS evo_versions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      connector_id TEXT NOT NULL,
      proposal_id TEXT,
      version TEXT,
      code TEXT,
      manifest_json TEXT,
      permissions_digest TEXT,
      status TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_evo_versions_connector ON evo_versions(connector_id, id);`,
  },
];

export class EvolutionCore {
  readonly opts: EvolutionCoreOptions;
  readonly db: any;
  readonly dataDir: string;
  provider: any;
  connectorManager: any;
  policy: any;
  memory: any;
  sandboxRunner?: EvolutionCoreOptions['sandboxRunner'];
  shadowRun?: EvolutionCoreOptions['shadowRun'];
  autoUpdateHold = false;

  private proposalsMem = new Map<string, ProposalRecord>();
  private metricsMem = new Map<string, any>();
  private kvMem = new Map<string, unknown>();
  private versionsMem: Array<any> = [];
  private inflightOAuth = new Map<string, Promise<unknown>>();
  private seqCounter = 0;

  constructor(opts: EvolutionCoreOptions = {}) {
    this.opts = opts;
    this.db = opts.db;
    this.dataDir = path.resolve(opts.dataDir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'pig-evolution-')));
    this.provider = opts.provider;
    this.connectorManager = opts.connectorManager;
    this.policy = opts.policy;
    this.memory = opts.memory;
    this.sandboxRunner = opts.sandboxRunner;
    this.shadowRun = opts.shadowRun;
    fs.mkdirSync(path.join(this.dataDir, 'proposals'), { recursive: true });

    if (this.db) {
      if (typeof this.db.migrate === 'function') {
        try {
          this.db.migrate(EVOLUTION_MIGRATIONS);
        } catch {
          this.runFallbackMigrations();
        }
      } else {
        this.runFallbackMigrations();
      }
    }
    const persistedHold = this.getKv<boolean>('autoUpdateHold');
    if (persistedHold === true) this.autoUpdateHold = true;
  }

  private rawDb(): any {
    return this.db?.raw ?? this.db;
  }

  private runFallbackMigrations(): void {
    const raw = this.rawDb();
    for (const m of EVOLUTION_MIGRATIONS) raw.exec(m.sql);
  }

  private proposalDir(proposalId: string): string {
    return path.join(this.dataDir, 'proposals', proposalId);
  }

  private getKv<T>(key: string): T | undefined {
    if (this.db) {
      try {
        const raw = this.rawDb();
        const row = raw.prepare('SELECT value_json FROM evo_kv WHERE key = ?').get(key) as
          | { value_json: string }
          | undefined;
        if (row) return JSON.parse(row.value_json) as T;
      } catch {
        // fallback to memory
      }
    }
    return this.kvMem.get(key) as T | undefined;
  }

  private setKv(key: string, value: unknown): void {
    this.kvMem.set(key, value);
    if (this.db) {
      try {
        const raw = this.rawDb();
        raw
          .prepare(
            `INSERT INTO evo_kv (key, value_json, updated_at) VALUES (?, ?, ?)
             ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json, updated_at=excluded.updated_at`,
          )
          .run(key, JSON.stringify(value ?? null), new Date().toISOString());
      } catch {
        // best-effort persistence
      }
    }
  }

  private rowToProposal(row: any): ProposalRecord {
    const parse = (s: string | null | undefined, fallback: any) => {
      if (!s) return fallback;
      try {
        return JSON.parse(s);
      } catch {
        return fallback;
      }
    };
    return {
      proposalId: row.proposal_id,
      connectorId: row.connector_id ?? row.manifest?.connectorId ?? '',
      kind: row.kind ?? 'connector',
      status: row.status,
      version: row.version ?? '0.0.0',
      permissionsDigest: row.permissions_digest ?? '',
      manifest: parse(row.manifest_json, null),
      code: row.code ?? '',
      fixtures: parse(row.fixtures_json, []),
      testReport: parse(row.test_report_json, null),
      approvedBy: row.approved_by ?? null,
      description: row.description ?? null,
      createdAt: row.created_at ?? new Date().toISOString(),
      updatedAt: row.updated_at ?? new Date().toISOString(),
    };
  }

  private saveProposal(p: ProposalRecord): void {
    this.proposalsMem.set(p.proposalId, p);
    if (this.db) {
      const raw = this.rawDb();
      raw
        .prepare(
          `INSERT INTO evo_proposals (
             proposal_id, connector_id, kind, status, version, permissions_digest,
             manifest_json, code, fixtures_json, test_report_json, approved_by, description, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(proposal_id) DO UPDATE SET
             status=excluded.status,
             permissions_digest=excluded.permissions_digest,
             manifest_json=excluded.manifest_json,
             code=excluded.code,
             fixtures_json=excluded.fixtures_json,
             test_report_json=excluded.test_report_json,
             approved_by=excluded.approved_by,
             updated_at=excluded.updated_at`,
        )
        .run(
          p.proposalId,
          p.connectorId,
          p.kind,
          p.status,
          p.version,
          p.permissionsDigest,
          JSON.stringify(p.manifest ?? {}),
          p.code,
          JSON.stringify(p.fixtures ?? []),
          p.testReport ? JSON.stringify(p.testReport) : null,
          p.approvedBy ?? null,
          p.description ?? null,
          p.createdAt,
          p.updatedAt,
        );
    }
  }

  private updateProposalStatus(proposalId: string, status: string, patch?: Partial<ProposalRecord>): ProposalRecord | undefined {
    const p = this.getProposal(proposalId);
    if (!p) return undefined;
    const updated: ProposalRecord = { ...p, ...patch, status, updatedAt: new Date().toISOString() };
    this.saveProposal(updated);
    return updated;
  }

  private getProposal(proposalId: string): ProposalRecord | undefined {
    if (this.db) {
      try {
        const row = this.rawDb().prepare('SELECT * FROM evo_proposals WHERE proposal_id = ?').get(proposalId);
        if (row) return this.rowToProposal(row);
      } catch {
        // ignore
      }
    }
    return this.proposalsMem.get(proposalId);
  }

  private listProposalsByConnector(connectorId: string): ProposalRecord[] {
    if (this.db) {
      try {
        const rows = this.rawDb()
          .prepare('SELECT * FROM evo_proposals WHERE connector_id = ? ORDER BY created_at DESC, rowid DESC')
          .all(connectorId);
        return rows.map((r: any) => this.rowToProposal(r));
      } catch {
        // fallback memory
      }
    }
    return Array.from(this.proposalsMem.values())
      .filter((p) => p.connectorId === connectorId)
      .sort((a, b) => (a.createdAt === b.createdAt ? b.proposalId.localeCompare(a.proposalId) : b.createdAt.localeCompare(a.createdAt)));
  }

  private recordVersion(entry: {
    connectorId: string;
    proposalId?: string;
    version?: string;
    code: string;
    manifest?: any;
    permissionsDigest?: string;
    status: string;
  }): void {
    const now = new Date().toISOString();
    if (this.db) {
      const raw = this.rawDb();
      raw
        .prepare(
          `INSERT INTO evo_versions (connector_id, proposal_id, version, code, manifest_json, permissions_digest, status, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          entry.connectorId,
          entry.proposalId ?? null,
          entry.version ?? null,
          entry.code,
          entry.manifest ? JSON.stringify(entry.manifest) : null,
          entry.permissionsDigest ?? null,
          entry.status,
          now,
        );
      // Retain recent history snapshots (well above the required 3-version window).
      raw
        .prepare(
          `DELETE FROM evo_versions WHERE connector_id = ? AND id NOT IN (
             SELECT id FROM evo_versions WHERE connector_id = ? ORDER BY id DESC LIMIT 20
           )`,
        )
        .run(entry.connectorId, entry.connectorId);
    } else {
      this.versionsMem.unshift({ id: ++this.seqCounter, ...entry, createdAt: now });
      const sameConnector = this.versionsMem.filter((v) => v.connectorId === entry.connectorId);
      for (const old of sameConnector.slice(20)) {
        this.versionsMem = this.versionsMem.filter((v) => v !== old);
      }
    }
  }

  private getVersions(connectorId: string): any[] {
    if (this.db) {
      try {
        return this.rawDb()
          .prepare('SELECT * FROM evo_versions WHERE connector_id = ? ORDER BY id DESC')
          .all(connectorId);
      } catch {
        return [];
      }
    }
    return this.versionsMem.filter((v) => v.connectorId === connectorId);
  }

  private getOriginalSpec(connectorId: string): any | null {
    if (this.connectorManager && typeof this.connectorManager.getSpec === 'function') {
      try {
        const s = this.connectorManager.getSpec(connectorId);
        if (s) return s;
      } catch {
        // ignore
      }
    }
    const active = this.getKv<any>(`activeVersion:${connectorId}`);
    if (active?.manifest) return active.manifest;
    const prior = this.listProposalsByConnector(connectorId).find((p) => p.manifest);
    return prior?.manifest ?? null;
  }

  // ---------------------------------------------------------------------------
  // Proposal lifecycle
  // ---------------------------------------------------------------------------

  proposeConnectorDraft(args: {
    connectorId: string;
    spec: any;
    code: string;
    fixtures: any[];
    description?: string;
  }):
    | { status: 'rejected'; reason: string; errors?: string[]; proposalId?: string }
    | { proposalId: string; status: 'draft'; permissionsDigest: string } {
    if (!Array.isArray(args.fixtures) || args.fixtures.length === 0) {
      return { status: 'rejected', reason: 'missing_replay_fixtures' };
    }
    const specToCheck = { ...(args.spec ?? {}), connectorId: args.spec?.connectorId ?? args.connectorId };
    const validation = validateConnectorSpecLocal(specToCheck, args.connectorId);
    if (!validation.ok) {
      return { status: 'rejected', reason: 'invalid_connector_spec', errors: validation.errors };
    }
    if (typeof args.code !== 'string' || args.code.length === 0) {
      return { status: 'rejected', reason: 'empty_connector_code' };
    }

    const spec = {
      contractVersion: '1.0',
      sandboxTier: 'N',
      kind: 'api',
      platforms: [],
      capabilities: [],
      auth: { authType: 'none', credentialSlots: [] },
      operations: [],
      events: [],
      errorTaxonomy: {},
      riskClass: 'read_only',
      networkDependency: 'offline_capable',
      ...specToCheck,
    };
    const permissionsDigest = computePermissionsDigest(spec);
    const proposalId = `prop_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
    const now = new Date().toISOString();
    const version = String(args.spec?.version ?? (args.spec as any)?.connectorVersion ?? '0.1.0');
    const dir = this.proposalDir(proposalId);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ ...spec, permissionsDigest }, null, 2), 'utf8');
    fs.writeFileSync(path.join(dir, 'connector.mjs'), args.code, 'utf8');
    fs.writeFileSync(path.join(dir, 'fixtures.json'), JSON.stringify(args.fixtures, null, 2), 'utf8');

    const record: ProposalRecord = {
      proposalId,
      connectorId: args.connectorId,
      kind: 'connector',
      status: 'draft',
      version,
      permissionsDigest,
      manifest: spec,
      code: args.code,
      fixtures: args.fixtures,
      testReport: null,
      description: args.description ?? null,
      createdAt: now,
      updatedAt: now,
    };
    this.saveProposal(record);

    return { proposalId, status: 'draft', permissionsDigest };
  }

  private async runFixtureSuite(
    code: string,
    codeFile: string,
    dir: string,
    fixtures: any[],
  ): Promise<{ allPassed: boolean; results: any[]; failures: any[] }> {
    const results: any[] = [];
    const failures: any[] = [];
    const sandboxRunner = this.sandboxRunner;

    if (sandboxRunner) {
      for (let i = 0; i < fixtures.length; i++) {
        const fixture = fixtures[i];
        const enrichedInput =
          fixture && typeof fixture === 'object' && fixture.input && typeof fixture.input === 'object'
            ? { ...fixture, ...fixture.input, __fixture: fixture, input: fixture.input }
            : fixture;
        try {
          const r = await sandboxRunner(dir, enrichedInput, codeFile);
          let ok: boolean;
          let errMsg: string | undefined;
          if (typeof r === 'boolean') ok = r;
          else if (r && typeof r === 'object' && 'ok' in r) ok = r.ok === true;
          else if (r && typeof r === 'object' && 'passed' in r) ok = r.passed === true;
          else ok = r !== false && r !== null && r !== undefined;
          if (ok && fixture && typeof fixture === 'object') {
            const expected = 'expectedOutput' in fixture ? fixture.expectedOutput : 'expected' in fixture ? fixture.expected : undefined;
            if (expected !== undefined && r && typeof r === 'object' && 'output' in r && r.output !== undefined) {
              if (canonicalJsonStringify(r.output) !== canonicalJsonStringify(expected)) {
                ok = false;
                errMsg = '输出与回放期望不符';
              }
            }
          }
          if (!ok) errMsg = errMsg ?? (r && typeof r === 'object' && typeof r.error === 'string' ? r.error : '沙箱回放未通过');
          results.push({ index: i, ok, ...(errMsg ? { error: errMsg } : {}) });
          if (!ok) failures.push({ index: i, error: errMsg });
        } catch (err: any) {
          const msg = err instanceof Error ? err.message : String(err);
          results.push({ index: i, ok: false, error: msg });
          failures.push({ index: i, error: msg });
        }
      }
      return { allPassed: failures.length === 0, results, failures };
    }

    // Default gate WITHOUT node:vm: `node --check` syntax validation + fixture structure validation.
    let syntaxOk = true;
    let syntaxError = '';
    const check = spawnSync(process.execPath, ['--check', codeFile], {
      encoding: 'utf8',
      shell: false,
      timeout: 15_000,
      windowsHide: true,
    });
    if (check.error || check.status !== 0) {
      syntaxOk = false;
      syntaxError = String(check.stderr || check.error?.message || 'JavaScript syntax check failed').slice(0, 400);
    }

    for (let i = 0; i < fixtures.length; i++) {
      const f = fixtures[i];
      const hasInput = f !== null && typeof f === 'object' && !Array.isArray(f) && 'input' in f;
      const ok = syntaxOk && hasInput;
      const error = !syntaxOk ? `代码语法检查失败: ${syntaxError}` : !hasInput ? '回放夹具缺少 input 字段或不是对象' : undefined;
      results.push({ index: i, ok, ...(error ? { error } : {}) });
      if (!ok) failures.push({ index: i, error });
    }
    void code;
    return { allPassed: failures.length === 0 && fixtures.length > 0, results, failures };
  }

  async runDraftTests(proposalId: string): Promise<{
    proposalId: string;
    status: string;
    ok: boolean;
    report: any;
    results: any[];
    failures: any[];
  }> {
    const p = this.getProposal(proposalId);
    if (!p) {
      return { proposalId, status: 'not_found', ok: false, report: null, results: [], failures: [{ error: 'proposal not found' }] };
    }
    const dir = this.proposalDir(p.proposalId);
    fs.mkdirSync(dir, { recursive: true });
    const codeFile = path.join(dir, 'connector.mjs');
    fs.writeFileSync(codeFile, p.code, 'utf8');
    fs.writeFileSync(path.join(dir, 'fixtures.json'), JSON.stringify(p.fixtures, null, 2), 'utf8');

    const { allPassed, results, failures } = await this.runFixtureSuite(p.code, codeFile, dir, p.fixtures);
    const report = {
      ok: allPassed,
      allPassed,
      total: p.fixtures.length,
      passedCount: results.filter((r) => r.ok).length,
      failedCount: failures.length,
      results,
      failures,
      mode: this.sandboxRunner ? 'injected_sandbox_runner' : 'node_check_and_fixture_structure',
      testedAt: new Date().toISOString(),
    };
    const nextStatus = allPassed ? 'ready_for_approval' : 'test_failed';
    this.updateProposalStatus(p.proposalId, nextStatus, { testReport: report });
    return { proposalId, status: nextStatus, ok: allPassed, report, results, failures };
  }

  approveAndStage(
    proposalId: string,
    opts: { approvedBy?: string; autoInstall?: boolean } = {},
  ): Record<string, any> {
    const p = this.getProposal(proposalId);
    if (!p) {
      return { ok: false, proposalId, status: 'not_found', reason: 'proposal_not_found' };
    }
    const approvedBy = typeof opts.approvedBy === 'string' ? opts.approvedBy.trim() : '';
    if (!approvedBy) {
      return {
        ok: false,
        proposalId,
        status: p.status,
        reason: 'missing_human_approved_by',
        requires_human_approval: true,
      };
    }
    if (p.status !== 'ready_for_approval') {
      return {
        ok: false,
        proposalId,
        status: p.status,
        reason: 'proposal_not_ready_for_approval',
      };
    }

    const oldSpec = this.getOriginalSpec(p.connectorId);
    const oldDigest = oldSpec
      ? oldSpec.permissionsDigest ?? computePermissionsDigest(oldSpec)
      : undefined;
    const permissionsChanged = oldDigest !== undefined && oldDigest !== p.permissionsDigest;
    const oldPerms = new Set(oldSpec ? collectSpecPermissions(oldSpec) : []);
    const addedPermissions = collectSpecPermissions(p.manifest).filter((perm) => !oldPerms.has(perm));
    const trustTier = p.manifest?.trustTier ?? p.manifest?.sourceTier ?? 'AI Generated';
    const isOfficial = trustTier === 'Official' || trustTier === 'official';
    if (opts.autoInstall === true && !isOfficial && !approvedBy) {
      return {
        ok: false,
        proposalId,
        status: p.status,
        reason: 'non_official_auto_install_forbidden',
        requires_human_approval: true,
      };
    }

    // Save previous active as previous stable snapshot for rollback.
    const activeKey = `activeVersion:${p.connectorId}`;
    const prevActive = this.getKv<any>(activeKey);
    if (prevActive) {
      this.setKv(`previousStableVersion:${p.connectorId}`, prevActive);
    } else if (oldSpec) {
      this.setKv(`previousStableVersion:${p.connectorId}`, {
        proposalId: null,
        version: oldSpec.version ?? '0.0.0',
        code: '',
        manifest: oldSpec,
        permissionsDigest: oldDigest,
      });
    }

    const nextStatus = opts.autoInstall === true && isOfficial ? 'active' : 'staged';
    const now = new Date().toISOString();
    this.saveProposal({ ...p, approvedBy, status: nextStatus, updatedAt: now });
    this.recordVersion({
      connectorId: p.connectorId,
      proposalId: p.proposalId,
      version: p.version,
      code: p.code,
      manifest: p.manifest,
      permissionsDigest: p.permissionsDigest,
      status: nextStatus,
    });
    this.setKv(activeKey, {
      proposalId: p.proposalId,
      version: p.version,
      code: p.code,
      manifest: p.manifest,
      permissionsDigest: p.permissionsDigest,
    });
    this.setKv(`autoUpdateHold:${p.connectorId}`, false);

    if (this.connectorManager) {
      try {
        if (typeof this.connectorManager.stageConnector === 'function') {
          this.connectorManager.stageConnector(p.connectorId, { proposalId: p.proposalId, manifest: p.manifest, codeDir: this.proposalDir(p.proposalId) });
        } else if (typeof this.connectorManager.registerStagedManifest === 'function') {
          this.connectorManager.registerStagedManifest(p.manifest);
        }
      } catch {
        // ConnectorManager staging hook is best-effort.
      }
    }

    return {
      ok: true,
      proposalId: p.proposalId,
      connectorId: p.connectorId,
      status: nextStatus,
      permissionsDigest: p.permissionsDigest,
      permissionsChanged,
      addedPermissions,
      approvedBy,
    };
  }

  rollback(connectorIdOrProposalId: string): Record<string, any> {
    let connectorId = connectorIdOrProposalId;
    let targetProposal: ProposalRecord | undefined;
    const byProposal = this.getProposal(connectorIdOrProposalId);
    if (byProposal) {
      targetProposal = byProposal;
      connectorId = byProposal.connectorId;
    }

    const activeKey = `activeVersion:${connectorId}`;
    const currentActive = this.getKv<any>(activeKey);
    const prevFromKv = this.getKv<any>(`previousStableVersion:${connectorId}`);
    const versions = this.getVersions(connectorId);

    // Find a previous snapshot different from current active proposal.
    let prev = prevFromKv ?? undefined;
    if (!prev || (currentActive && prev.proposalId === currentActive.proposalId)) {
      prev = versions.find((v) => !currentActive || v.proposal_id !== currentActive.proposalId) ?? versions[1];
      if (prev) {
        prev = {
          proposalId: prev.proposal_id,
          version: prev.version,
          code: prev.code,
          manifest: prev.manifest_json ? JSON.parse(prev.manifest_json) : undefined,
          permissionsDigest: prev.permissions_digest,
        };
      }
    }

    // Mark active/staged/hot_swapped proposals for this connector rolled back.
    for (const pr of this.listProposalsByConnector(connectorId)) {
      if (pr.status === 'active' || pr.status === 'staged' || pr.status === 'hot_swapped') {
        this.updateProposalStatus(pr.proposalId, 'rolled_back');
      }
    }
    if (targetProposal && targetProposal.status !== 'rolled_back') {
      this.updateProposalStatus(targetProposal.proposalId, 'rolled_back');
    }

    if (prev) {
      this.setKv(activeKey, prev);
      if (prev.proposalId) {
        this.updateProposalStatus(prev.proposalId, 'active');
      }
    }

    // Persist autoUpdateHold at both connector scope and global flag.
    this.setKv(`autoUpdateHold:${connectorId}`, true);
    this.setKv('autoUpdateHold', true);
    this.autoUpdateHold = true;
    this.setKv(`connectorStatus:${connectorId}`, 'rolled_back');

    if (this.connectorManager) {
      try {
        if (typeof this.connectorManager.rollbackConnector === 'function') {
          this.connectorManager.rollbackConnector(connectorId, prev?.version);
        } else if (typeof this.connectorManager.setAutoUpdateHold === 'function') {
          this.connectorManager.setAutoUpdateHold(connectorId, true);
        }
      } catch {
        // best-effort manager sync
      }
    }

    return {
      ok: true,
      action: 'rolled_back',
      status: 'rolled_back',
      connectorId,
      rolledBackTo: prev ?? null,
      previousStableVersion: prev?.version ?? null,
      autoUpdateHold: true,
    };
  }

  getAutoUpdateHold(connectorId?: string): boolean {
    if (connectorId) return this.getKv<boolean>(`autoUpdateHold:${connectorId}`) === true;
    return this.autoUpdateHold;
  }

  getMetrics(connectorId: string, opId?: string): any {
    if (this.db) {
      try {
        const raw = this.rawDb();
        const rows = raw.prepare('SELECT * FROM evo_metrics WHERE connector_id = ?').all(connectorId) as any[];
        if (rows.length > 0) {
          if (opId) return rows.find((r) => r.op_id === opId) ?? rows[0];
          const total = rows.reduce((s, r) => s + Number(r.total), 0);
          const failures = rows.reduce((s, r) => s + Number(r.failures), 0);
          const consecutiveCrashes = Math.max(...rows.map((r) => Number(r.consecutive_crashes)));
          return { connector_id: connectorId, total, failures, consecutive_crashes: consecutiveCrashes, baseline_error_rate: Number(rows[0].baseline_error_rate) };
        }
      } catch {
        // ignore
      }
    }
    if (opId) return this.metricsMem.get(`${connectorId}\0${opId}`);
    const rows = Array.from(this.metricsMem.values()).filter((r) => r.connector_id === connectorId);
    if (rows.length === 0) return undefined;
    return {
      connector_id: connectorId,
      total: rows.reduce((s, r) => s + r.total, 0),
      failures: rows.reduce((s, r) => s + r.failures, 0),
      consecutive_crashes: Math.max(...rows.map((r) => r.consecutive_crashes)),
      baseline_error_rate: rows[0].baseline_error_rate,
    };
  }

  recordConnectorOutcome(input: {
    connectorId: string;
    opId: string;
    ok: boolean;
    errorCode?: string;
    retryAfterMs?: number;
  }): Record<string, any> {
    const opId = input.opId || '*';
    const key = `${input.connectorId}\0${opId}`;
    const now = new Date().toISOString();

    if (this.db) {
      const raw = this.rawDb();
      raw
        .prepare(
          `INSERT INTO evo_metrics (connector_id, op_id, total, failures, consecutive_crashes, baseline_error_rate, last_error_code, updated_at)
           VALUES (?, ?, 1, ?, ?, 0.02, ?, ?)
           ON CONFLICT(connector_id, op_id) DO UPDATE SET
             total = total + 1,
             failures = failures + excluded.failures,
             consecutive_crashes = CASE WHEN excluded.failures = 0 THEN 0 ELSE consecutive_crashes + 1 END,
             last_error_code = excluded.last_error_code,
             updated_at = excluded.updated_at`,
        )
        .run(
          input.connectorId,
          opId,
          input.ok ? 0 : 1,
          input.ok ? 0 : 1,
          input.errorCode ?? null,
          now,
        );
    } else {
      const prev = this.metricsMem.get(key) ?? {
        connector_id: input.connectorId,
        op_id: opId,
        total: 0,
        failures: 0,
        consecutive_crashes: 0,
        baseline_error_rate: 0.02,
      };
      const next = {
        ...prev,
        total: prev.total + 1,
        failures: prev.failures + (input.ok ? 0 : 1),
        consecutive_crashes: input.ok ? 0 : prev.consecutive_crashes + 1,
        last_error_code: input.errorCode ?? null,
      };
      this.metricsMem.set(key, next);
    }

    const summary = this.getMetrics(input.connectorId) ?? {
      total: 0,
      failures: 0,
      consecutive_crashes: 0,
      baseline_error_rate: 0.02,
    };
    const total = Number(summary.total);
    const failures = Number(summary.failures);
    const consecutiveCrashes = Number(summary.consecutive_crashes ?? summary.consecutiveCrashes ?? 0);
    const errorRate = total > 0 ? failures / total : 0;

    if ((total >= 10 && errorRate > 0.2) || consecutiveCrashes >= 3) {
      this.rollback(input.connectorId);
      return {
        action: 'rolled_back',
        autoUpdateHold: true,
        reason:
          consecutiveCrashes >= 3
            ? `consecutive_crashes=${consecutiveCrashes} 达到阈值 3`
            : `错误率 ${errorRate.toFixed(3)} > 0.20（样本 ${total}）`,
        total,
        failures,
        errorRate,
      };
    }

    return { action: 'continue' };
  }

  getL1Remediation(errorCode: string | number, meta?: { retryAfterMs?: number }): Record<string, any> {
    const code = String(errorCode ?? '').trim().toUpperCase();
    if (['401', '403', 'AUTH_EXPIRED', 'PIG_UNAUTHENTICATED', 'UNAUTHORIZED'].includes(code)) {
      return { action: 'reauth', taskState: 'paused_auth_required' };
    }
    if (['429', 'RATE_LIMITED', 'PIG_RATE_LIMITED'].includes(code)) {
      return { action: 'backoff', delayMs: meta?.retryAfterMs ?? 30_000 };
    }
    if (code === 'NETWORK_OFFLINE' || code === 'OFFLINE') {
      return { action: 'fail_fast_offline', retryable: true };
    }
    return { action: 'report', retryable: false };
  }

  async proposeSelfHeal(args: {
    connectorId: string;
    failureRate: number;
    sampleCount: number;
    newCode: string;
    fixtures: any[];
    newSpec?: any;
    permissionsDigest?: string;
    shadowRun?: (input: any, code?: string) => Promise<any> | any;
  }): Promise<Record<string, any>> {
    const reasons: string[] = [];
    if (!(args.failureRate >= 0.3)) {
      reasons.push(`failureRate=${args.failureRate} 未达到 0.30 自动修复触发阈值`);
    }
    if (!(args.sampleCount >= 10)) {
      reasons.push(`sampleCount=${args.sampleCount} 样本数不足 10`);
    }

    const oldSpec = this.getOriginalSpec(args.connectorId);
    const oldDigest = oldSpec
      ? oldSpec.permissionsDigest ?? computePermissionsDigest(oldSpec)
      : this.listProposalsByConnector(args.connectorId)[0]?.permissionsDigest;

    let newDigest: string | undefined = args.permissionsDigest;
    if (args.newSpec !== undefined) {
      const candidateSpec = {
        operations: [],
        ...args.newSpec,
      };
      newDigest = args.newSpec.permissionsDigest ?? computePermissionsDigest(candidateSpec);
      const candidatePerms = collectSpecPermissions(candidateSpec);
      if (oldDigest) {
        if (newDigest !== oldDigest) {
          reasons.push('newSpec 的 permissionsDigest 与原版本不一致（权限发生变更，必须人工审批）');
        }
        const oldPerms = new Set(oldSpec ? collectSpecPermissions(oldSpec) : []);
        const added = candidatePerms.filter((p) => !oldPerms.has(p));
        if (added.length > 0) {
          reasons.push(`新增权限声明: ${added.join(', ')}`);
        }
      } else {
        reasons.push('找不到原版本权限摘要用于比对，默认要求人工审批');
      }
    } else {
      newDigest = newDigest ?? oldDigest;
    }

    if (reasons.length > 0) {
      return {
        status: 'requires_human_approval',
        requires_human_approval: true,
        reasons,
      };
    }

    // Candidate test stage: run new fixtures (and prior replay fixtures if available) via isolated gate.
    const proposalId = `heal_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
    const dir = this.proposalDir(proposalId);
    fs.mkdirSync(dir, { recursive: true });
    const codeFile = path.join(dir, 'connector.mjs');
    fs.writeFileSync(codeFile, args.newCode, 'utf8');
    fs.writeFileSync(path.join(dir, 'fixtures.json'), JSON.stringify(args.fixtures, null, 2), 'utf8');

    const fixtures = Array.isArray(args.fixtures) ? args.fixtures : [];
    const { allPassed, failures } = await this.runFixtureSuite(args.newCode, codeFile, dir, fixtures);

    const priorWithFixtures = this.listProposalsByConnector(args.connectorId).find((p) => p.fixtures?.length > 0);
    let originalFixturesPassed = true;
    if (priorWithFixtures && this.sandboxRunner) {
      const priorDir = this.proposalDir(priorWithFixtures.proposalId);
      const priorRes = await this.runFixtureSuite(
        args.newCode,
        codeFile,
        priorDir,
        priorWithFixtures.fixtures,
      );
      originalFixturesPassed = priorRes.allPassed;
    }

    if (!allPassed || !originalFixturesPassed) {
      return {
        status: 'requires_human_approval',
        requires_human_approval: true,
        reasons: ['自修复代码未通过回放夹具测试', ...failures.map((f: any) => String(f.error))],
      };
    }

    const shadowRun = args.shadowRun ?? this.shadowRun;
    if (shadowRun) {
      try {
        for (let i = 0; i < 3; i++) {
          const r = await shadowRun({ connectorId: args.connectorId, code: args.newCode, newCode: args.newCode, runIndex: i, fixture: fixtures[i % Math.max(1, fixtures.length)] }, args.newCode);
          if (r && typeof r === 'object' && r.ok === false) {
            throw new Error(typeof r.error === 'string' ? r.error : 'shadow run returned ok=false');
          }
        }
      } catch (err: any) {
        return {
          status: 'requires_human_approval',
          requires_human_approval: true,
          reasons: [`shadow 双跑验证失败: ${err?.message ?? String(err)}`],
        };
      }
    }

    // Persist hot swap with snapshot + previousStableVersion for rollback.
    const now = new Date().toISOString();
    const prevActive = this.getKv<any>(`activeVersion:${args.connectorId}`);
    if (prevActive) {
      this.setKv(`previousStableVersion:${args.connectorId}`, prevActive);
    } else if (priorWithFixtures) {
      this.setKv(`previousStableVersion:${args.connectorId}`, {
        proposalId: priorWithFixtures.proposalId,
        version: priorWithFixtures.version,
        code: priorWithFixtures.code,
        manifest: priorWithFixtures.manifest,
        permissionsDigest: priorWithFixtures.permissionsDigest,
      });
    }

    const manifest = args.newSpec ?? priorWithFixtures?.manifest ?? { connectorId: args.connectorId, contractVersion: '1.0' };
    const permDigest = newDigest ?? computePermissionsDigest(manifest);
    const record: ProposalRecord = {
      proposalId,
      connectorId: args.connectorId,
      kind: 'self_heal',
      status: 'hot_swapped',
      version: priorWithFixtures?.version ?? '0.1.0',
      permissionsDigest: permDigest,
      manifest,
      code: args.newCode,
      fixtures,
      testReport: { ok: true, shadowRuns: shadowRun ? 3 : 0, testedAt: now },
      createdAt: now,
      updatedAt: now,
    };
    this.saveProposal(record);
    fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');
    this.recordVersion({
      connectorId: args.connectorId,
      proposalId,
      version: record.version,
      code: args.newCode,
      manifest,
      permissionsDigest: permDigest,
      status: 'hot_swapped',
    });
    this.setKv(`activeVersion:${args.connectorId}`, {
      proposalId,
      version: record.version,
      code: args.newCode,
      manifest,
      permissionsDigest: permDigest,
    });
    // Hot swap success resets the error metric baseline window and clears hold only after verified swap.
    this.setKv(`autoUpdateHold:${args.connectorId}`, false);

    return {
      status: 'hot_swapped',
      hotSwapped: true,
      requires_human_approval: false,
      proposalId,
      connectorId: args.connectorId,
      permissionsDigest: permDigest,
    };
  }

  refreshOAuthSingleFlight<T = unknown>(credentialRef: string, refreshFn: () => Promise<T> | T): Promise<T> {
    const existing = this.inflightOAuth.get(credentialRef) as Promise<T> | undefined;
    if (existing) return existing;
    const p = Promise.resolve()
      .then(() => refreshFn())
      .finally(() => {
        this.inflightOAuth.delete(credentialRef);
      }) as Promise<T>;
    this.inflightOAuth.set(credentialRef, p);
    return p;
  }

  distillSkillDraft(
    experienceItems: Array<{ body?: string; memoryId?: string; [key: string]: unknown } | string>,
    memoryOverride?: any,
  ): any {
    const items = Array.isArray(experienceItems) ? experienceItems : [];
    const bodies = items
      .map((it) => (typeof it === 'string' ? it : typeof it?.body === 'string' ? it.body : ''))
      .map((s) => s.trim())
      .filter(Boolean);
    const sourceMemoryIds = items
      .map((it: any) => (it && typeof it === 'object' ? (it.memoryId ?? it.id) : undefined))
      .filter((x): x is string => typeof x === 'string' && x.length > 0);

    const buildTemplate = (): Record<string, any> => {
      const firstLine = (bodies[0] ?? '通用经验').split('\n')[0].trim();
      const name = `经验草稿：${firstLine.slice(0, 20)}`;
      const description =
        bodies.slice(0, 3).join('；').slice(0, 200) ||
        `基于 ${items.length} 条经验记录整理的待验证技能草稿`;
      return {
        skillId: `skill-draft-${sha256Hex(sourceMemoryIds.join('|') + description).slice(0, 12)}`,
        name,
        description,
        summary: description,
        whenToUse: `当任务上下文与「${name}」相似时使用（由 ${items.length} 条经验确定性提炼的草稿，尚未验证）。`,
        sourceMemoryIds,
        draft: true,
      };
    };

    const finalize = async (card: Record<string, any>): Promise<Record<string, any>> => {
      const mem = memoryOverride ?? this.memory;
      if (mem && typeof mem.recordSkillIndexCard === 'function') {
        await mem.recordSkillIndexCard(card);
      }
      return card;
    };

    const p = this.provider;
    const fn =
      p && typeof p.complete === 'function'
        ? (text: string) => p.complete(text)
        : p && typeof p.generateText === 'function'
          ? (text: string) => p.generateText(text)
          : p && typeof p.chat === 'function'
            ? (text: string) => p.chat(text)
            : null;

    if (fn) {
      return (async () => {
        let card = buildTemplate();
        try {
          const prompt = `将以下经验提炼为简洁的技能名称和适用场景说明：\n${bodies.slice(0, 5).join('\n')}`;
          const out = await fn(prompt);
          const text = typeof out === 'string' ? out : out?.content ?? out?.text ?? '';
          if (typeof text === 'string' && text.trim()) {
            card = {
              ...card,
              description: text.trim().slice(0, 200),
              summary: text.trim().slice(0, 200),
            };
          }
        } catch {
          // Provider unavailable -> deterministic template, never fake verification.
        }
        card.draft = true;
        return finalize(card);
      })();
    }

    const card = buildTemplate();
    const mem = memoryOverride ?? this.memory;
    if (mem && typeof mem.recordSkillIndexCard === 'function') {
      try {
        const res = mem.recordSkillIndexCard(card);
        if (res && typeof res.then === 'function') return res.then(() => card);
      } catch {
        return card;
      }
    }
    return card;
  }
}
