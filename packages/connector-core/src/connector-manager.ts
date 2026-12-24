import { ConnectorContractSpecSchema, type ConnectorContractSpec, type ConnectorModule, type ConnectorResult } from './types.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { PigException } from '@pig/contract';
import { buildCapabilityDescriptors, collectSpecPermissions, computePermissionsDigest } from './utils.js';
import type { TierPConnectorHost } from './tier-p-host.js';

export interface ConnectorOutcomeInfo {
  connectorId: string;
  opId: string;
  ok: boolean;
  errorCode?: string;
  durationMs: number;
  crashed?: boolean;
}

export interface StagedConnectorRecord {
  connectorId: string;
  proposalId?: string | null;
  manifest: Record<string, any>;
  codeDir: string;
  sourceCodeDir: string;
  version: string;
  staged: true;
  stagedAt: string;
}

const CONNECTOR_MIGRATIONS = [
  {
    version: 7200,
    name: 'connector_core_connectors',
    sql: `CREATE TABLE IF NOT EXISTS connectors (
      connector_id TEXT PRIMARY KEY,
      manifest_json TEXT,
      status TEXT,
      source_tier TEXT,
      version TEXT,
      entry_path TEXT,
      installed_at TEXT
    );`,
  },
];

export interface ConnectorManagerOptions {
  db?: any;
  policy?: any;
  vault?: any;
  gateway?: any;
  events?: any;
  nodeId?: string;
  connectorsDir?: string;
  registerCapability?: (capabilityId: string, handler: (input: any, ctx?: any) => Promise<ConnectorResult>) => void;
  onOutcome?: (info: ConnectorOutcomeInfo) => void;
}

export class ConnectorManager {
  readonly opts: ConnectorManagerOptions;
  readonly baseDir: string;
  private modules = new Map<string, ConnectorModule>();
  private previousModules = new Map<string, ConnectorModule>();
  private versionModules = new Map<string, Map<string, ConnectorModule>>();
  private installedVersionDirs = new Map<string, Map<string, string>>();
  private stagedRecords = new Map<string, StagedConnectorRecord>();
  private autoUpdateHolds = new Map<string, boolean>();
  private externalHosts = new Map<string, TierPConnectorHost>();
  private specsOnly = new Map<string, ConnectorContractSpec>();
  private rateBuckets = new Map<string, number[]>();
  private outcomeListener?: (info: ConnectorOutcomeInfo) => void;
  private extraOutcomeListeners = new Set<(info: ConnectorOutcomeInfo) => void>();

  constructor(opts: ConnectorManagerOptions = {}) {
    this.opts = opts;
    let resolvedBase: string;
    try {
      resolvedBase = path.resolve(opts.connectorsDir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'pig-connectors-')));
      fs.mkdirSync(resolvedBase, { recursive: true });
    } catch {
      resolvedBase = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-connectors-'));
    }
    this.baseDir = resolvedBase;
    this.loadAutoUpdateHolds();
    if (typeof opts.onOutcome === 'function') this.extraOutcomeListeners.add(opts.onOutcome);
    if (opts.db) {
      try {
        if (typeof opts.db.migrate === 'function') {
          opts.db.migrate(CONNECTOR_MIGRATIONS);
        } else {
          const raw = opts.db.raw ?? opts.db;
          raw.exec(CONNECTOR_MIGRATIONS[0].sql);
        }
      } catch {
        // If a shared schema_migrations version collision occurs, create table idempotently.
        try {
          const raw = opts.db.raw ?? opts.db;
          raw.exec(CONNECTOR_MIGRATIONS[0].sql);
        } catch {
          // ignore if db not sqlite-like
        }
      }
    }
  }

  registerBuiltinConnector(mod: ConnectorModule): void {
    const parsed = ConnectorContractSpecSchema.parse(mod.spec);
    const spec: ConnectorContractSpec = {
      ...parsed,
      permissionsDigest: parsed.permissionsDigest ?? computePermissionsDigest(parsed),
    } as ConnectorContractSpec;
    this.modules.set(spec.connectorId, { ...mod, spec });

    this.registerGatewayCapabilities(spec);

    if (this.opts.db) {
      try {
        const raw = this.opts.db.raw ?? this.opts.db;
        raw
          .prepare(
            `INSERT INTO connectors (connector_id, manifest_json, status, source_tier, version, entry_path, installed_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(connector_id) DO UPDATE SET manifest_json=excluded.manifest_json, status=excluded.status, installed_at=excluded.installed_at`,
          )
          .run(
            spec.connectorId,
            JSON.stringify(spec),
            'active',
            (spec as any).trustTier ?? 'Official',
            (spec as any).version ?? '1.0.0',
            `builtin:${spec.connectorId}`,
            new Date().toISOString(),
          );
      } catch {
        // Best-effort persistence.
      }
    }

    try {
      if (this.opts.events && typeof this.opts.events.publish === 'function') {
        this.opts.events.publish({
          type: 'pig.connector.registered',
          source: this.opts.nodeId ?? 'local',
          data: { connectorId: spec.connectorId, ops: spec.operations.map((o) => o.opId) },
        });
      }
    } catch {
      // ignore event bus errors
    }
  }

  registerConnectorModule(mod: ConnectorModule): void {
    this.registerBuiltinConnector(mod);
  }

  registerTierPConnector(spec: ConnectorContractSpec, host: TierPConnectorHost): void {
    this.externalHosts.set(spec.connectorId, host);
    this.registerBuiltinConnector({
      spec: { ...spec, sandboxTier: 'P' },
      execute: (ctx, opId, input) => host.execute(opId, input, ctx),
    });
  }

  private registerGatewayCapabilities(spec: ConnectorContractSpec): void {
    for (const op of spec.operations) {
      const capabilityId = `connector.${spec.connectorId}.${op.opId}`;
      const handler = (input: any, ctx?: any) => this.executeOp(spec.connectorId, op.opId, input, ctx);
      try {
        if (this.opts.registerCapability) {
          this.opts.registerCapability(capabilityId, handler);
        } else if (this.opts.gateway && typeof this.opts.gateway.registerCapability === 'function') {
          if (typeof this.opts.gateway.hasCapability === 'function' && this.opts.gateway.hasCapability(capabilityId)) {
            continue;
          }
          this.opts.gateway.registerCapability(capabilityId, handler, {
            connectorId: spec.connectorId,
            opId: op.opId,
            riskClass: op.riskClass,
          });
        }
      } catch {
        // Gateway registration is optional and must not break local module registration.
      }
    }
  }

  listConnectors(): ConnectorContractSpec[] {
    const out: ConnectorContractSpec[] = [];
    const seen = new Set<string>();
    for (const m of this.modules.values()) {
      seen.add(m.spec.connectorId);
      out.push({ ...m.spec, autoUpdateHold: this.autoUpdateHolds.get(m.spec.connectorId) === true } as ConnectorContractSpec);
    }
    for (const s of this.specsOnly.values()) {
      if (!seen.has(s.connectorId)) {
        seen.add(s.connectorId);
        out.push({ ...s, autoUpdateHold: this.autoUpdateHolds.get(s.connectorId) === true } as ConnectorContractSpec);
      }
    }
    if (this.opts.db) {
      try {
        const raw = this.opts.db.raw ?? this.opts.db;
        const rows = raw.prepare('SELECT manifest_json FROM connectors').all() as Array<{ manifest_json: string }>;
        for (const r of rows) {
          try {
            const s = JSON.parse(r.manifest_json);
            if (s?.connectorId && !seen.has(s.connectorId)) {
              seen.add(s.connectorId);
              out.push({ ...s, autoUpdateHold: this.autoUpdateHolds.get(s.connectorId) === true } as ConnectorContractSpec);
            }
          } catch {
            // ignore malformed row
          }
        }
      } catch {
        // ignore
      }
    }
    // Also list persisted hot-installed manifests so restarted managers (even without DB) expose them + hold flags.
    try {
      const instDir = path.join(this.baseDir, 'installed');
      if (fs.existsSync(instDir)) {
        for (const file of fs.readdirSync(instDir)) {
          if (!file.endsWith('.json')) continue;
          try {
            const rec = JSON.parse(fs.readFileSync(path.join(instDir, file), 'utf8'));
            const s = rec?.manifest;
            if (s?.connectorId && !seen.has(s.connectorId)) {
              seen.add(s.connectorId);
              out.push({ ...s, autoUpdateHold: this.autoUpdateHolds.get(s.connectorId) === true } as ConnectorContractSpec);
            }
          } catch {
            // skip malformed pointer
          }
        }
      }
    } catch {
      // installed dir scan best-effort
    }
    return out;
  }

  getSpec(connectorId: string): ConnectorContractSpec | undefined {
    const decorate = (spec: ConnectorContractSpec): ConnectorContractSpec =>
      ({ ...spec, autoUpdateHold: this.autoUpdateHolds.get(connectorId) === true }) as ConnectorContractSpec;
    const m = this.modules.get(connectorId);
    if (m) return decorate(m.spec);
    if (this.specsOnly.has(connectorId)) return decorate(this.specsOnly.get(connectorId)!);
    if (this.opts.db) {
      try {
        const raw = this.opts.db.raw ?? this.opts.db;
        const row = raw.prepare('SELECT manifest_json FROM connectors WHERE connector_id = ?').get(connectorId) as
          | { manifest_json: string }
          | undefined;
        if (row?.manifest_json) return decorate(JSON.parse(row.manifest_json));
      } catch {
        // ignore
      }
    }
    try {
      const p = path.join(this.baseDir, 'installed', `${connectorId}.json`);
      if (fs.existsSync(p)) {
        const rec = JSON.parse(fs.readFileSync(p, 'utf8'));
        if (rec?.manifest) return decorate(rec.manifest);
      }
    } catch {
      // ignore
    }
    return undefined;
  }

  getModule(connectorId: string): ConnectorModule | undefined {
    return this.modules.get(connectorId);
  }

  // ---------------------------------------------------------------------------
  // Staging, hot install, rollback & auto-update hold
  // ---------------------------------------------------------------------------

  private autoUpdateHoldFile(): string {
    return path.join(this.baseDir, 'auto-update-holds.json');
  }

  private loadAutoUpdateHolds(): void {
    try {
      const p = this.autoUpdateHoldFile();
      if (!fs.existsSync(p)) return;
      const parsed = JSON.parse(fs.readFileSync(p, 'utf8'));
      if (Array.isArray(parsed)) {
        for (const id of parsed) if (typeof id === 'string') this.autoUpdateHolds.set(id, true);
      } else if (parsed && typeof parsed === 'object') {
        for (const [k, v] of Object.entries(parsed)) this.autoUpdateHolds.set(k, v === true);
      }
    } catch {
      // Corrupt hold file -> start with empty map (never silently grants installs; only resets hold flags).
    }
  }

  private persistAutoUpdateHolds(): void {
    const obj: Record<string, boolean> = {};
    for (const [k, v] of this.autoUpdateHolds.entries()) if (v) obj[k] = true;
    const file = this.autoUpdateHoldFile();
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), 'utf8');
    fs.renameSync(tmp, file);
  }

  setAutoUpdateHold(connectorId: string, hold: boolean): { ok: true; connectorId: string; autoUpdateHold: boolean } {
    this.autoUpdateHolds.set(connectorId, Boolean(hold));
    this.persistAutoUpdateHolds();
    return { ok: true, connectorId, autoUpdateHold: Boolean(hold) };
  }

  getAutoUpdateHold(connectorId: string): boolean {
    return this.autoUpdateHolds.get(connectorId) === true;
  }

  setOutcomeListener(fn?: (info: ConnectorOutcomeInfo) => void): void {
    this.outcomeListener = typeof fn === 'function' ? fn : undefined;
  }

  addOutcomeListener(fn: (info: ConnectorOutcomeInfo) => void): () => void {
    this.extraOutcomeListeners.add(fn);
    return () => this.extraOutcomeListeners.delete(fn);
  }

  listCapabilityDescriptors(connectorId?: string): Array<ReturnType<typeof buildCapabilityDescriptors>[number]> {
    const out: Array<ReturnType<typeof buildCapabilityDescriptors>[number]> = [];
    const seen = new Set<string>();
    for (const m of this.modules.values()) {
      const cid = m.spec.connectorId;
      if (connectorId && cid !== connectorId) continue;
      seen.add(cid);
      const list = m.listCapabilityDescriptors ? m.listCapabilityDescriptors() : buildCapabilityDescriptors(m.spec);
      for (const d of list) out.push(d);
    }
    for (const s of this.specsOnly.values()) {
      if (connectorId && s.connectorId !== connectorId) continue;
      if (!seen.has(s.connectorId)) {
        for (const d of buildCapabilityDescriptors(s)) out.push(d);
      }
    }
    return out;
  }

  stageConnector(
    connectorId: string,
    staged: { proposalId?: string; manifest: any; codeDir: string },
  ): StagedConnectorRecord & { stageDir: string } {
    if (typeof connectorId !== 'string' || !connectorId.trim()) {
      throw new PigException('PIG_INVALID_ARGUMENT', 'stageConnector 需要非空 connectorId');
    }
    const srcDir = path.resolve(String(staged?.codeDir ?? ''));
    if (!srcDir || !fs.existsSync(srcDir) || !fs.statSync(srcDir).isDirectory()) {
      throw new PigException('PIG_INVALID_ARGUMENT', `stageConnector codeDir 不存在或不是目录: ${srcDir}`);
    }
    const ts = Date.now();
    const destDir = path.join(
      this.baseDir,
      'staged',
      connectorId,
      `${ts}-${Math.random().toString(36).slice(2, 7)}`,
    );
    fs.mkdirSync(path.dirname(destDir), { recursive: true });
    fs.cpSync(srcDir, destDir, { recursive: true });

    const manifest = { ...(staged.manifest ?? {}), connectorId: staged.manifest?.connectorId ?? connectorId };
    const record: StagedConnectorRecord = {
      connectorId,
      proposalId: staged.proposalId ?? null,
      manifest,
      codeDir: destDir,
      sourceCodeDir: srcDir,
      version: String(manifest.version ?? '0.0.0'),
      staged: true,
      stagedAt: new Date().toISOString(),
    };
    fs.writeFileSync(path.join(destDir, 'stage-record.json'), JSON.stringify(record, null, 2), 'utf8');
    fs.writeFileSync(
      path.join(this.baseDir, 'staged', connectorId, 'latest.json'),
      JSON.stringify(record, null, 2),
      'utf8',
    );
    this.stagedRecords.set(connectorId, record);
    return { ...record, stageDir: destDir };
  }

  listStagedConnectors(): StagedConnectorRecord[] {
    return Array.from(this.stagedRecords.values());
  }

  private getLatestStagedRecord(connectorId: string): StagedConnectorRecord | undefined {
    const inMem = this.stagedRecords.get(connectorId);
    if (inMem && fs.existsSync(inMem.codeDir)) return inMem;
    try {
      const latestFile = path.join(this.baseDir, 'staged', connectorId, 'latest.json');
      if (fs.existsSync(latestFile)) {
        const rec = JSON.parse(fs.readFileSync(latestFile, 'utf8')) as StagedConnectorRecord;
        if (rec?.codeDir && fs.existsSync(rec.codeDir)) {
          this.stagedRecords.set(connectorId, rec);
          return rec;
        }
      }
    } catch {
      // ignore unreadable latest pointer
    }
    return undefined;
  }

  private resolveModuleEntry(codeDir: string, manifest: Record<string, any>): string {
    const candidates = [
      typeof manifest.entry === 'string' ? manifest.entry : undefined,
      typeof manifest.entryFile === 'string' ? manifest.entryFile : undefined,
      typeof manifest.main === 'string' && !/^https?:\/\//i.test(manifest.main) ? manifest.main : undefined,
      'connector.mjs',
      'index.mjs',
      'connector.js',
      'index.js',
    ].filter((x): x is string => typeof x === 'string' && x.length > 0);
    for (const rel of candidates) {
      const full = path.resolve(codeDir, rel);
      const relative = path.relative(path.resolve(codeDir), full);
      if (relative.startsWith('..') || path.isAbsolute(relative)) continue;
      if (fs.existsSync(full) && fs.statSync(full).isFile()) return full;
    }
    throw new PigException('PIG_NOT_FOUND', `在目录 ${codeDir} 中找不到 connector 入口文件 (connector.mjs/index.mjs)`);
  }

  private async loadModuleFromDir(
    codeDir: string,
    connectorId: string,
    manifestHint?: Record<string, any>,
  ): Promise<{ module: ConnectorModule; entryPath: string }> {
    const entryPath = this.resolveModuleEntry(codeDir, manifestHint ?? {});
    // Cache-busting query string ensures hot replacement loads fresh code from a new directory.
    const url = `${pathToFileURL(entryPath).href}?pigv=${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const ns: any = await import(url);
    if (!ns || typeof ns !== 'object') {
      throw new PigException('PIG_INVALID_ARGUMENT', `无法从 ${entryPath} 加载 ESM 模块导出`);
    }

    let factoryInstance: any = undefined;
    if (typeof ns.createConnector === 'function') {
      factoryInstance = await ns.createConnector(manifestHint ?? {});
      if (!factoryInstance || typeof factoryInstance.execute !== 'function') {
        throw new PigException('PIG_INVALID_ARGUMENT', 'createConnector() 返回值必须包含 execute 方法');
      }
    }

    const defaultObj = ns.default && typeof ns.default === 'object' ? ns.default : undefined;
    const rawSpec =
      factoryInstance?.spec ??
      ns.manifest ??
      ns.spec ??
      defaultObj?.spec ??
      manifestHint;
    if (!rawSpec || typeof rawSpec !== 'object') {
      throw new PigException('PIG_INVALID_ARGUMENT', 'connector 模块缺少 manifest/spec 且未提供 staged manifest');
    }
    if (rawSpec.connectorId && rawSpec.connectorId !== connectorId) {
      throw new PigException(
        'PIG_INVALID_ARGUMENT',
        `connector 模块 connectorId (${rawSpec.connectorId}) 与目标 (${connectorId}) 不一致`,
      );
    }
    const normalizedSpec = {
      contractVersion: '1.0',
      kind: 'api',
      sandboxTier: 'N',
      platforms: [],
      capabilities: [],
      auth: { authType: 'none', credentialSlots: [] },
      events: [],
      errorTaxonomy: {},
      riskClass: 'read_only',
      networkDependency: 'online_optional',
      ...rawSpec,
      ...manifestHint,
      connectorId,
      version: String(rawSpec.version ?? manifestHint?.version ?? '0.1.0'),
      operations: (Array.isArray(rawSpec.operations) ? rawSpec.operations : Array.isArray(manifestHint?.operations) ? manifestHint.operations : []).map(
        (op: any) => ({
          riskClass: 'read_only',
          requiredPermissions: [],
          idempotent: true,
          networkDependency: 'offline_capable',
          timeoutMsDefault: 30_000,
          ...op,
        }),
      ),
    };
    const parsed = ConnectorContractSpecSchema.parse(normalizedSpec) as ConnectorContractSpec;
    const spec: ConnectorContractSpec = {
      ...parsed,
      permissionsDigest: computePermissionsDigest(parsed),
    } as ConnectorContractSpec;

    const execOp = ns.executeOp ?? defaultObj?.executeOp;
    const execFn = ns.execute ?? defaultObj?.execute ?? (typeof ns.default === 'function' ? ns.default : undefined);
    const runFn = ns.run ?? defaultObj?.run;
    if (!factoryInstance && typeof execOp !== 'function' && typeof execFn !== 'function' && typeof runFn !== 'function') {
      throw new PigException(
        'PIG_INVALID_ARGUMENT',
        `模块 ${entryPath} 未导出可执行入口（需要 export async function executeOp(opId, input, ctx) 或 execute）`,
      );
    }

    const normalizeResult = (r: any): ConnectorResult => {
      if (r && typeof r === 'object' && typeof r.ok === 'boolean') return r as ConnectorResult;
      return { ok: true, output: r, meta: { untrustedContent: true, fetchedAt: new Date().toISOString() } };
    };

    const execute = async (ctx: any, opId: string, input: any): Promise<ConnectorResult> => {
      let out: any;
      if (factoryInstance) {
        out = await factoryInstance.execute(ctx, opId, input);
      } else if (typeof execOp === 'function') {
        out = await execOp(opId, input, ctx);
      } else if (typeof execFn === 'function') {
        out = execFn.length >= 3 ? await execFn(ctx, opId, input) : await execFn(opId, input, ctx);
      } else {
        out = await runFn(input, ctx, opId);
      }
      return normalizeResult(out);
    };

    const module: ConnectorModule = { spec, execute };
    return { module, entryPath };
  }

  async installStagedConnector(
    connectorId: string,
    opts?: { approvedBy?: string },
  ): Promise<{ ok: true; connectorId: string; activeVersion: string; previousVersion: string | null; entryPath: string }> {
    const staged = this.getLatestStagedRecord(connectorId);
    if (!staged) {
      throw new PigException('PIG_NOT_FOUND', `没有已 staged 的连接器: ${connectorId}`);
    }

    // Permission-diff gate: added permissions or Tier-P native risk require explicit human approval.
    const oldSpec = this.getSpec(connectorId);
    const oldPerms = new Set(oldSpec ? collectSpecPermissions(oldSpec) : []);
    const newPerms = collectSpecPermissions(staged.manifest);
    const addedPermissions = newPerms.filter((p) => !oldPerms.has(p));
    if (!opts?.approvedBy) {
      if (addedPermissions.length > 0) {
        throw new PigException(
          'PIG_FORBIDDEN',
          `安装连接器 ${connectorId} 存在未批准的新增权限: ${addedPermissions.join(', ')}`,
          { details: { addedPermissions } },
        );
      }
      if (String(staged.manifest.sandboxTier ?? '').toUpperCase() === 'P') {
        throw new PigException('PIG_FORBIDDEN', 'sandboxTier 为 P 的连接器必须人工批准后安装');
      }
    }

    // Load & validate FIRST: any load/signature/export failure throws and leaves current active module untouched.
    const { module: nextModule, entryPath } = await this.loadModuleFromDir(staged.codeDir, connectorId, staged.manifest);
    const version = String(nextModule.spec.version ?? staged.version ?? '0.0.0');
    const prevMod = this.modules.get(connectorId);

    // Persist a versioned immutable copy for disk reload by version.
    const versionsRoot = path.join(this.baseDir, 'versions', connectorId);
    fs.mkdirSync(versionsRoot, { recursive: true });
    const versionDir = path.join(versionsRoot, version);
    const tmpVersionDir = path.join(versionsRoot, `.tmp-${version}-${process.pid}-${Date.now()}`);
    fs.cpSync(staged.codeDir, tmpVersionDir, { recursive: true });
    if (fs.existsSync(versionDir)) fs.rmSync(versionDir, { recursive: true, force: true });
    fs.renameSync(tmpVersionDir, versionDir);

    if (prevMod) this.previousModules.set(connectorId, prevMod);
    if (!this.versionModules.has(connectorId)) this.versionModules.set(connectorId, new Map());
    this.versionModules.get(connectorId)!.set(version, nextModule);
    if (!this.installedVersionDirs.has(connectorId)) this.installedVersionDirs.set(connectorId, new Map());
    this.installedVersionDirs.get(connectorId)!.set(version, versionDir);
    this.modules.set(connectorId, nextModule);
    this.registerGatewayCapabilities(nextModule.spec);
    this.setAutoUpdateHold(connectorId, false);

    try {
      const installDir = path.join(this.baseDir, 'installed');
      fs.mkdirSync(installDir, { recursive: true });
      fs.writeFileSync(
        path.join(installDir, `${connectorId}.json`),
        JSON.stringify({ connectorId, activeVersion: version, entryPath, codeDir: versionDir, manifest: nextModule.spec, updatedAt: new Date().toISOString() }, null, 2),
        'utf8',
      );
    } catch {
      // Pointer metadata write is informational; in-memory module map is already authoritative.
    }

    if (this.opts.db) {
      try {
        const raw = this.opts.db.raw ?? this.opts.db;
        raw
          .prepare(
            `INSERT INTO connectors (connector_id, manifest_json, status, source_tier, version, entry_path, installed_at)
             VALUES (?, ?, 'active', ?, ?, ?, ?)
             ON CONFLICT(connector_id) DO UPDATE SET
               manifest_json=excluded.manifest_json, status='active', version=excluded.version,
               entry_path=excluded.entry_path, installed_at=excluded.installed_at`,
          )
          .run(
            connectorId,
            JSON.stringify(nextModule.spec),
            (nextModule.spec as any).trustTier ?? 'AI Generated',
            version,
            entryPath,
            new Date().toISOString(),
          );
      } catch {
        // Best-effort DB sync; active module already swapped in memory.
      }
    }

    try {
      this.opts.events?.publish?.({
        type: 'pig.connector.hot_swapped',
        source: this.opts.nodeId ?? 'local',
        data: { connectorId, activeVersion: version, previousVersion: prevMod?.spec?.version ?? null },
      });
    } catch {
      // Event bus notification is best-effort.
    }

    return {
      ok: true,
      connectorId,
      activeVersion: version,
      previousVersion: prevMod?.spec?.version ? String(prevMod.spec.version) : null,
      entryPath,
    };
  }

  rollbackConnector(connectorId: string, toVersion?: string): any {
    const current = this.modules.get(connectorId);
    const currentVersion = current?.spec?.version ? String(current.spec.version) : undefined;
    this.setAutoUpdateHold(connectorId, true);

    const switchTo = (target: ConnectorModule, mode: string, codeDir?: string) => {
      const prevBefore = this.modules.get(connectorId);
      this.modules.set(connectorId, target);
      if (prevBefore && prevBefore !== target) {
        this.previousModules.set(connectorId, prevBefore);
      }
      this.registerGatewayCapabilities(target.spec);
      return {
        ok: true,
        connectorId,
        activeVersion: String(target.spec.version ?? '0.0.0'),
        rolledBackTo: String(target.spec.version ?? '0.0.0'),
        autoUpdateHold: true,
        mode,
        ...(codeDir ? { codeDir } : {}),
      };
    };

    if (toVersion && toVersion !== currentVersion) {
      const memVersion = this.versionModules.get(connectorId)?.get(toVersion);
      if (memVersion) return switchTo(memVersion, 'version_history');
      const dirMap = this.installedVersionDirs.get(connectorId);
      let targetDir = dirMap?.get(toVersion) ?? path.join(this.baseDir, 'versions', connectorId, toVersion);
      if (fs.existsSync(targetDir) && fs.statSync(targetDir).isDirectory()) {
        return this.loadModuleFromDir(targetDir, connectorId, { ...(current?.spec as any), version: toVersion })
          .then(({ module: loaded }) => switchTo(loaded, 'version_reload', targetDir))
          .catch((err: any) => ({
            ok: false,
            connectorId,
            error: err?.message ?? String(err),
            autoUpdateHold: true,
          }));
      }
    }

    const prev = this.previousModules.get(connectorId);
    if (prev) {
      return switchTo(prev, 'in_memory_previous');
    }
    return {
      ok: false,
      connectorId,
      error: 'previous_module_not_found',
      message: `连接器 ${connectorId} 没有可回退的内存 previous 模块句柄${toVersion ? `，且版本 ${toVersion} 目录不存在` : ''}`,
      autoUpdateHold: true,
    };
  }

  private checkRateLimit(connectorId: string, op: { opId: string; rateLimit?: any }): { limited: boolean; retryAfterMs?: number } {
    const rl = op.rateLimit;
    if (!rl || typeof rl !== 'object') return { limited: false };
    const limit = Number(rl.limit ?? rl.maxRequests ?? rl.requests ?? rl.maxPerWindow ?? 0);
    const windowMs = Number(rl.windowMs ?? rl.window ?? 0);
    if (!Number.isFinite(limit) || limit <= 0 || !Number.isFinite(windowMs) || windowMs <= 0) {
      return { limited: false };
    }
    const key = `${connectorId}:${op.opId}`;
    const now = Date.now();
    const arr = (this.rateBuckets.get(key) ?? []).filter((ts) => now - ts < windowMs);
    if (arr.length >= limit) {
      const oldest = arr[0] ?? now;
      return { limited: true, retryAfterMs: Math.max(1, windowMs - (now - oldest)) };
    }
    arr.push(now);
    this.rateBuckets.set(key, arr);
    return { limited: false };
  }

  async executeOp(
    connectorId: string,
    opId: string,
    input: any,
    ctx?: {
      signal?: AbortSignal;
      caller?: unknown;
      principalToken?: string;
      permitTicket?: string;
      taskId?: string;
      [key: string]: unknown;
    },
  ): Promise<ConnectorResult> {
    const startedAt = Date.now();
    let result: ConnectorResult;
    try {
      result = await this.executeOpInternal(connectorId, opId, input, ctx);
    } catch (err: any) {
      result = {
        ok: false,
        error: {
          code: 'UPSTREAM_ERROR',
          retryable: true,
          messageSafe: err?.message ? String(err.message).slice(0, 200) : '连接器执行异常',
        },
      };
    }
    const info: ConnectorOutcomeInfo = {
      connectorId,
      opId,
      ok: result.ok === true,
      ...(result.ok === false ? { errorCode: result.error.code } : {}),
      durationMs: Date.now() - startedAt,
      ...(!result.ok && /TIMEOUT|CRASH|EXIT|ABORT/i.test(result.error.code) ? { crashed: true } : {}),
    };
    const listeners = [
      ...(this.outcomeListener ? [this.outcomeListener] : []),
      ...Array.from(this.extraOutcomeListeners),
    ];
    for (const fn of listeners) {
      try {
        fn(info);
      } catch {
        // Outcome observers must never break connector execution.
      }
    }
    return result;
  }

  private async executeOpInternal(
    connectorId: string,
    opId: string,
    input: any,
    ctx?: {
      signal?: AbortSignal;
      caller?: unknown;
      principalToken?: string;
      permitTicket?: string;
      taskId?: string;
      [key: string]: unknown;
    },
  ): Promise<ConnectorResult> {
    const mod = this.modules.get(connectorId);
    if (!mod) {
      return {
        ok: false,
        error: { code: 'CONNECTOR_NOT_FOUND', retryable: false, messageSafe: `连接器未注册: ${connectorId}` },
      };
    }
    const op = mod.spec.operations.find((o) => o.opId === opId);
    if (!op) {
      return {
        ok: false,
        error: { code: 'OP_NOT_FOUND', retryable: false, messageSafe: `连接器操作不存在: ${connectorId}.${opId}` },
      };
    }

    if (this.opts.policy && typeof this.opts.policy.authorize === 'function' && !(ctx as any)?.policyEnforcedByGateway) {
      const action = `connector.${connectorId}.${opId}`;
      try {
        const res = await this.opts.policy.authorize({
          principal: {
            type: (typeof ctx?.caller === 'object' && (ctx?.caller as any)?.type) ? String((ctx.caller as any).type) : 'principal',
            id: ctx?.principalToken ?? (typeof ctx?.caller === 'string' ? ctx.caller : ((ctx?.caller as any)?.id ?? (ctx?.caller as any)?.principalId)) ?? 'local',
          },
          action,
          resource: `connector:${connectorId}/${opId}`,
          riskClass: op.riskClass,
          params: input,
          permitTicket: ctx?.permitTicket,
          requiredPermissions: op.requiredPermissions,
          context: {
            taskId: ctx?.taskId,
            connectorId,
            opId,
            sandboxTier: mod.spec.sandboxTier,
          },
        });
        const decision: string | undefined =
          res === false
            ? 'forbid'
            : res === true
              ? 'policy_allow'
              : typeof res === 'string'
                ? res
                : typeof res?.decision === 'string'
                  ? res.decision
                  : res?.effect === 'deny' || res?.allowed === false
                    ? 'forbid'
                    : res?.allowed === true
                      ? 'policy_allow'
                      : undefined;

        if (decision === 'forbid' || decision === 'deny' || decision === 'reject') {
          return {
            ok: false,
            error: { code: 'FORBIDDEN', retryable: false, messageSafe: '权限策略拒绝' },
          };
        }
        if (decision === 'require_approval' || decision === 'approval_required') {
          if (!ctx?.permitTicket) {
            return {
              ok: false,
              error: { code: 'AUTH_REQUIRED', retryable: false, messageSafe: '操作需要用户授权' },
            };
          }
          if (typeof this.opts.policy.consumePermit === 'function') {
            try {
              const consumed = await this.opts.policy.consumePermit(ctx.permitTicket, {
                action,
                params: input,
              });
              if (consumed && consumed.ok === false) {
                return {
                  ok: false,
                  error: { code: 'AUTH_REQUIRED', retryable: false, messageSafe: '授权执行票无效或已核销' },
                };
              }
            } catch {
              return {
                ok: false,
                error: { code: 'AUTH_REQUIRED', retryable: false, messageSafe: '授权执行票核销失败' },
              };
            }
          }
        }
      } catch (err) {
        return {
          ok: false,
          error: { code: 'FORBIDDEN', retryable: false, messageSafe: '权限策略检查异常，已默认拒绝' },
        };
      }
    }

    const rl = this.checkRateLimit(connectorId, op);
    if (rl.limited) {
      return {
        ok: false,
        error: {
          code: 'RATE_LIMITED',
          retryable: true,
          retryAfterMs: rl.retryAfterMs,
          messageSafe: '触发操作速率限制，请稍后重试',
        },
      };
    }

    try {
      const execCtx = { ...(ctx ?? {}), vault: (ctx as any)?.vault ?? this.opts.vault };
      const result = await mod.execute(execCtx, opId, input);
      if (result && typeof result === 'object' && typeof (result as any).ok === 'boolean') {
        if ((result as any).ok === true) {
          const r = result as Extract<ConnectorResult, { ok: true }>;
          return {
            ...r,
            meta: { untrustedContent: true, ...(r.meta ?? {}) },
          };
        }
        return result as ConnectorResult;
      }
      return {
        ok: true,
        output: result,
        meta: { untrustedContent: true, fetchedAt: new Date().toISOString() },
      };
    } catch (err: any) {
      const codeCandidate = typeof err?.code === 'string' ? err.code : undefined;
      const taxonomy = codeCandidate ? mod.spec.errorTaxonomy?.[codeCandidate] : undefined;
      const isSchemaLike =
        codeCandidate === 'UPSTREAM_CHANGED' ||
        codeCandidate === 'PIG_SCHEMA_MISMATCH' ||
        err?.name === 'ZodError' ||
        err?.name === 'SyntaxError';
      const code = codeCandidate
        ? codeCandidate
        : isSchemaLike
          ? 'UPSTREAM_CHANGED'
          : 'UPSTREAM_ERROR';
      const retryable = taxonomy
        ? taxonomy.retryable
        : typeof err?.retryable === 'boolean'
          ? err.retryable
          : !isSchemaLike;
      const retryAfterMs = typeof err?.retryAfterMs === 'number' ? err.retryAfterMs : undefined;
      return {
        ok: false,
        error: {
          code: code === 'PIG_SCHEMA_MISMATCH' ? 'UPSTREAM_CHANGED' : code,
          retryable,
          ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
          messageSafe:
            typeof err?.messageSafe === 'string' && err.messageSafe
              ? err.messageSafe
              : isSchemaLike
                ? '上游返回格式与契约不符'
                : '上游连接器执行失败',
        },
      };
    }
  }

  async close(): Promise<void> {
    for (const host of this.externalHosts.values()) {
      try {
        await host.close();
      } catch {
        // ignore
      }
    }
    this.externalHosts.clear();
  }
}
