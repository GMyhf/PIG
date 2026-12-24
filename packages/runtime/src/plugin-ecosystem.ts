/**
 * PluginEcosystemManager — 统一官方插件生态热插拔运行时（插件契约 v1）。
 *
 * - 目录契约：plugins/official/<short-name>/pig-plugin.json（manifestVersion: 1）
 * - 脚本契约：ESM `.mjs` 导出 `export async function run(input, ctx)`
 * - 模型契约：ESM `.mjs` 导出 `export async function createModel({ ref, getConfig, services, ... })`
 *   返回共享模型实例；同一启用插件实例内按 ref 单例懒加载缓存，disable/升级/卸载时 dispose。
 * - 安装目录：<dataDir>/plugins/<safePluginId>/<version>/（原子 tmp 写入后 rename，保留旧版本供回滚）
 * - 状态文件：<dataDir>/plugin-registry.json；配置：<dataDir>/plugin-configs/<safePluginId>.json
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';

export interface PluginManifestModel {
  ref: string;
  role?: string;
  entry: string;
  sharedBy?: string[];
  description?: string;
  [key: string]: any;
}

export interface PluginManifestCapability {
  capabilityId: string;
  script: string;
  riskClass?: string;
  description?: string;
  modelRef?: string;
  timeoutMs?: number;
  defaultConfig?: Record<string, any>;
  [key: string]: any;
}

export interface PluginConfigField {
  key: string;
  label?: string;
  type: string;
  default?: any;
  [key: string]: any;
}

export interface PigPluginManifest {
  manifestVersion: number;
  pluginId: string;
  name: string;
  version: string;
  kind?: string;
  deliveryClass?: string;
  description?: string;
  defaultEnabled?: boolean;
  permissions?: string[];
  models?: PluginManifestModel[];
  configSchema?: PluginConfigField[];
  capabilities: PluginManifestCapability[];
  [key: string]: any;
}

export interface PluginRegistryEntry {
  pluginId: string;
  version: string;
  activeVersion: string;
  versions: string[];
  previousVersions: string[];
  enabled: boolean;
  pendingVersion?: string;
  installedAt: string;
  updatedAt: string;
  permissionSnapshot: {
    permissions: string[];
    capabilityRisks: Record<string, string>;
  };
}

interface RegistryFileShape {
  version: number;
  plugins: Record<string, PluginRegistryEntry>;
}

interface ActivePluginState {
  version: string;
  dir: string;
  manifest: PigPluginManifest;
  capabilityIds: string[];
  modelsCache: Map<string, Promise<any>>;
  activationToken: string;
}

export interface PluginEcosystemManagerOptions {
  dataDir: string;
  nodeId?: string;
  vault: any;
  capabilities: any;
  gateway?: any;
  runtimeServices?: Record<string, any>;
  bundledDir?: string;
}

const RISK_ORDER: Record<string, number> = {
  read_only: 0,
  readonly: 0,
  pure_local: 0,
  local_write: 1,
  side_effect: 1,
  external_side_effect: 2,
  external: 2,
  irreversible: 3,
};

function riskRank(riskClass: unknown): number {
  return RISK_ORDER[String(riskClass || 'read_only').toLowerCase()] ?? 1;
}

function safePluginDirName(pluginId: string): string {
  const cleaned = String(pluginId || '')
    .replace(/\.\./g, '_')
    .replace(/[^a-zA-Z0-9._-]/g, '_')
    .replace(/^\.+/, '_');
  return cleaned || 'plugin';
}

function isValidPluginId(pluginId: unknown): pluginId is string {
  return (
    typeof pluginId === 'string' &&
    pluginId.length > 0 &&
    pluginId.length <= 160 &&
    !pluginId.includes('..') &&
    !/[\\/]/.test(pluginId) &&
    /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(pluginId)
  );
}

function isInsideDir(parentDir: string, candidate: string): boolean {
  const parent = path.resolve(parentDir);
  const target = path.resolve(candidate);
  return target === parent || target.startsWith(parent + path.sep);
}

function atomicWriteJson(filePath: string, data: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmp, filePath);
}

function readJsonFileSafe(filePath: string): any | undefined {
  try {
    if (!fs.existsSync(filePath)) return undefined;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return undefined;
  }
}

function compareSemver(a: string, b: string): number {
  const pa = String(a || '').split('-')[0]!.split('.').map((x) => parseInt(x, 10) || 0);
  const pb = String(b || '').split('-')[0]!.split('.').map((x) => parseInt(x, 10) || 0);
  for (let i = 0; i < 3; i++) {
    if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) - (pb[i] || 0);
  }
  return String(a).localeCompare(String(b));
}

export class PluginEcosystemManager {
  readonly dataDir: string;
  readonly nodeId: string;
  readonly vault: any;
  readonly capabilities: any;
  readonly gateway?: any;
  readonly bundledDir: string;
  readonly registryPath: string;
  readonly configsDir: string;
  readonly pluginsRoot: string;
  private readonly runtimeServices: Record<string, any>;
  private readonly active = new Map<string, ActivePluginState>();

  constructor(opts: PluginEcosystemManagerOptions) {
    if (!opts || !opts.dataDir) throw new Error('PluginEcosystemManager requires opts.dataDir');
    if (!opts.vault) throw new Error('PluginEcosystemManager requires opts.vault');
    if (!opts.capabilities) throw new Error('PluginEcosystemManager requires opts.capabilities');
    this.dataDir = path.resolve(opts.dataDir);
    this.nodeId = opts.nodeId || opts.capabilities.localNodeId || 'local';
    this.vault = opts.vault;
    this.capabilities = opts.capabilities;
    this.gateway = opts.gateway;
    this.runtimeServices = { ...(opts.runtimeServices || {}), fetch: globalThis.fetch.bind(globalThis) };
    this.bundledDir = opts.bundledDir ? path.resolve(opts.bundledDir) : this.resolveBundledDir();
    this.registryPath = path.join(this.dataDir, 'plugin-registry.json');
    this.configsDir = path.join(this.dataDir, 'plugin-configs');
    this.pluginsRoot = path.join(this.dataDir, 'plugins');
    fs.mkdirSync(this.configsDir, { recursive: true });
    fs.mkdirSync(this.pluginsRoot, { recursive: true });
  }

  private resolveBundledDir(): string {
    const candidates: string[] = [path.resolve(process.cwd(), 'plugins/official')];
    let cur = path.resolve(process.cwd());
    for (let i = 0; i < 6; i++) {
      candidates.push(path.join(cur, 'plugins/official'));
      const next = path.dirname(cur);
      if (next === cur) break;
      cur = next;
    }
    try {
      let mdir = path.dirname(fileURLToPath(import.meta.url));
      for (let i = 0; i < 8; i++) {
        candidates.push(path.join(mdir, 'plugins/official'));
        const next = path.dirname(mdir);
        if (next === mdir) break;
        mdir = next;
      }
    } catch { /* ignore */ }
    for (const c of candidates) {
      try {
        if (fs.existsSync(c) && fs.statSync(c).isDirectory()) return c;
      } catch { /* ignore */ }
    }
    return candidates[0]!;
  }

  private readRegistry(): RegistryFileShape {
    const raw = readJsonFileSafe(this.registryPath);
    if (!raw || typeof raw !== 'object' || typeof raw.plugins !== 'object' || !raw.plugins) {
      return { version: 1, plugins: {} };
    }
    return { version: 1, plugins: raw.plugins };
  }

  private writeRegistry(reg: RegistryFileShape): void {
    atomicWriteJson(this.registryPath, reg);
  }

  private pluginInstallRoot(pluginId: string): string {
    return path.join(this.pluginsRoot, safePluginDirName(pluginId));
  }

  private versionDir(pluginId: string, version: string): string {
    return path.join(this.pluginInstallRoot(pluginId), String(version));
  }

  private configPath(pluginId: string): string {
    return path.join(this.configsDir, `${safePluginDirName(pluginId)}.json`);
  }

  private readRawConfig(pluginId: string): Record<string, any> {
    const raw = readJsonFileSafe(this.configPath(pluginId));
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  }

  private loadManifestFromDir(dir: string): { ok: true; manifest: PigPluginManifest; dir: string } | { ok: false; error: string } {
    try {
      const resolvedDir = path.resolve(dir);
      const manifestPath = path.join(resolvedDir, 'pig-plugin.json');
      if (!fs.existsSync(manifestPath)) return { ok: false, error: `pig-plugin.json not found in ${resolvedDir}` };
      const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as PigPluginManifest;
      if (manifest.manifestVersion !== 1) return { ok: false, error: `unsupported manifestVersion: ${manifest.manifestVersion}` };
      if (!isValidPluginId(manifest.pluginId)) return { ok: false, error: `invalid pluginId: ${String(manifest.pluginId)}` };
      if (!manifest.version || typeof manifest.version !== 'string') return { ok: false, error: 'manifest.version is required' };
      if (!Array.isArray(manifest.capabilities) || manifest.capabilities.length === 0) {
        return { ok: false, error: 'manifest.capabilities must be a non-empty array' };
      }
      for (const cap of manifest.capabilities) {
        if (!cap || typeof cap.capabilityId !== 'string' || !cap.capabilityId) {
          return { ok: false, error: 'each capability requires capabilityId' };
        }
        if (typeof cap.script !== 'string' || !cap.script) {
          return { ok: false, error: `capability ${cap.capabilityId} requires script` };
        }
        const scriptAbs = path.resolve(resolvedDir, cap.script);
        if (!isInsideDir(resolvedDir, scriptAbs)) {
          return { ok: false, error: `script path escapes plugin dir: ${cap.script}` };
        }
        if (!fs.existsSync(scriptAbs) || !fs.statSync(scriptAbs).isFile()) {
          return { ok: false, error: `capability script missing: ${cap.script}` };
        }
      }
      for (const m of manifest.models || []) {
        if (!m || typeof m.ref !== 'string' || typeof m.entry !== 'string') {
          return { ok: false, error: 'invalid models entry in manifest' };
        }
        const entryAbs = path.resolve(resolvedDir, m.entry);
        if (!isInsideDir(resolvedDir, entryAbs)) {
          return { ok: false, error: `model entry path escapes plugin dir: ${m.entry}` };
        }
        if (!fs.existsSync(entryAbs) || !fs.statSync(entryAbs).isFile()) {
          return { ok: false, error: `model entry missing: ${m.entry}` };
        }
      }
      return { ok: true, manifest, dir: resolvedDir };
    } catch (err) {
      return { ok: false, error: String((err as Error)?.message || err) };
    }
  }

  private findBundledDirForPlugin(pluginIdOrShort: string): string | undefined {
    if (!fs.existsSync(this.bundledDir)) return undefined;
    const target = String(pluginIdOrShort || '');
    if (!target) return undefined;
    // Direct path match (safe child dir name)
    if (isValidPluginId(target)) {
      const direct = path.join(this.bundledDir, target);
      if (fs.existsSync(path.join(direct, 'pig-plugin.json'))) return direct;
    }
    const entries = fs.readdirSync(this.bundledDir, { withFileTypes: true });
    let shortMatch: string | undefined;
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      const dir = path.join(this.bundledDir, e.name);
      const mp = path.join(dir, 'pig-plugin.json');
      if (!fs.existsSync(mp)) continue;
      const m = readJsonFileSafe(mp);
      if (!m) continue;
      if (m.pluginId === target) return dir;
      if (e.name === target) return dir;
      const shortId = String(m.pluginId || '').split('.').pop();
      if (target === shortId || target === `official.${shortId}`) shortMatch = dir;
    }
    return shortMatch;
  }

  private resolveManifestForPlugin(pluginId: string): { manifest: PigPluginManifest; dir: string; installed: boolean } | undefined {
    const reg = this.readRegistry();
    const entry = reg.plugins[pluginId];
    if (entry) {
      const v = entry.activeVersion || entry.version;
      const dir = this.versionDir(pluginId, v);
      const loaded = this.loadManifestFromDir(dir);
      if (loaded.ok) return { manifest: loaded.manifest, dir, installed: true };
    }
    const bundled = this.findBundledDirForPlugin(pluginId);
    if (bundled) {
      const loaded = this.loadManifestFromDir(bundled);
      if (loaded.ok) return { manifest: loaded.manifest, dir: loaded.dir, installed: false };
    }
    return undefined;
  }

  private snapshotPermissions(manifest: PigPluginManifest): { permissions: string[]; capabilityRisks: Record<string, string> } {
    const capabilityRisks: Record<string, string> = {};
    for (const c of manifest.capabilities || []) capabilityRisks[c.capabilityId] = c.riskClass || 'read_only';
    return { permissions: [...(manifest.permissions || [])], capabilityRisks };
  }

  private computePermissionDiff(manifest: PigPluginManifest, prev?: { permissions: string[]; capabilityRisks: Record<string, string> }): string[] {
    const oldPerms = new Set(prev?.permissions || []);
    const diff: string[] = [];
    for (const p of manifest.permissions || []) {
      if (!oldPerms.has(p)) diff.push(p);
    }
    const oldRisks = prev?.capabilityRisks || {};
    for (const c of manifest.capabilities || []) {
      const oldRisk = oldRisks[c.capabilityId];
      const newRisk = c.riskClass || 'read_only';
      if (oldRisk !== undefined && riskRank(newRisk) > riskRank(oldRisk)) {
        diff.push(`risk:${c.capabilityId}:${newRisk}`);
      }
    }
    return diff;
  }

  private copyPluginAtomic(srcDir: string, destDir: string): void {
    fs.mkdirSync(path.dirname(destDir), { recursive: true });
    const tmpDir = path.join(path.dirname(destDir), `.tmp-${path.basename(destDir)}-${crypto.randomBytes(5).toString('hex')}`);
    fs.cpSync(srcDir, tmpDir, { recursive: true });
    if (fs.existsSync(destDir)) {
      const oldBackup = `${destDir}.bak-${crypto.randomBytes(4).toString('hex')}`;
      fs.renameSync(destDir, oldBackup);
      try {
        fs.renameSync(tmpDir, destDir);
      } catch (err) {
        try { fs.renameSync(oldBackup, destDir); } catch { /* ignore */ }
        throw err;
      } finally {
        try { fs.rmSync(oldBackup, { recursive: true, force: true }); } catch { /* ignore */ }
      }
    } else {
      fs.renameSync(tmpDir, destDir);
    }
  }

  async listCatalog(): Promise<Array<Record<string, any>>> {
    const reg = this.readRegistry();
    const bundledManifests = new Map<string, { manifest: PigPluginManifest; dir: string }>();
    if (fs.existsSync(this.bundledDir)) {
      for (const e of fs.readdirSync(this.bundledDir, { withFileTypes: true })) {
        if (!e.isDirectory() || e.name.startsWith('.')) continue;
        const dir = path.join(this.bundledDir, e.name);
        if (!fs.existsSync(path.join(dir, 'pig-plugin.json'))) continue;
        const loaded = this.loadManifestFromDir(dir);
        if (loaded.ok) bundledManifests.set(loaded.manifest.pluginId, { manifest: loaded.manifest, dir });
      }
    }

    const allIds = new Set<string>([...bundledManifests.keys(), ...Object.keys(reg.plugins)]);
    const out: Array<Record<string, any>> = [];
    for (const pluginId of allIds) {
      const bundled = bundledManifests.get(pluginId);
      const entry = reg.plugins[pluginId];
      const resolved = this.resolveManifestForPlugin(pluginId);
      const manifest = bundled?.manifest || resolved?.manifest;
      if (!manifest) continue;
      const installed = Boolean(entry);
      const activeVersion = entry?.activeVersion || entry?.version;
      const caps = (manifest.capabilities || []).map((c) => ({
        capabilityId: c.capabilityId,
        riskClass: c.riskClass || 'read_only',
        description: c.description || '',
        ...(c.modelRef ? { modelRef: c.modelRef } : {}),
      }));
      let registeredCount = 0;
      for (const c of caps) {
        try {
          const rec = this.capabilities.resolve(c.capabilityId);
          if (rec && rec.pluginId === pluginId) registeredCount++;
        } catch { /* ignore */ }
      }
      out.push({
        pluginId: manifest.pluginId,
        name: manifest.name,
        version: manifest.version,
        kind: manifest.kind || 'capability-suite',
        description: manifest.description || '',
        deliveryClass: manifest.deliveryClass || 'official_plugin',
        defaultEnabled: manifest.defaultEnabled !== false,
        permissions: manifest.permissions || [],
        configSchema: manifest.configSchema || [],
        models: manifest.models || [],
        capabilities: caps,
        bundledAvailable: Boolean(bundled),
        installed,
        ...(entry ? { installedVersion: entry.version } : {}),
        enabled: Boolean(entry?.enabled),
        ...(activeVersion ? { activeVersion } : {}),
        hasUpdate: Boolean(bundled && entry && compareSemver(bundled.manifest.version, entry.version) > 0),
        registeredCapabilitiesCount: registeredCount,
      });
    }
    out.sort((a, b) => String(a.pluginId).localeCompare(String(b.pluginId)));
    return out;
  }

  async install(
    source: { pluginId?: string; dir?: string },
    opts: { approvedBy?: string; autoEnable?: boolean; autoApprovePermissions?: boolean } = {},
  ): Promise<{ ok: boolean; pluginId: string; version?: string; requiresApproval?: boolean; permissionDiff?: string[]; status?: string; error?: string; activeVersion?: string }> {
    let srcDir = '';
    if (source?.dir) {
      srcDir = path.resolve(source.dir);
    } else if (source?.pluginId) {
      const found = this.findBundledDirForPlugin(source.pluginId);
      if (!found) {
        return { ok: false, pluginId: source.pluginId, error: `bundled plugin not found: ${source.pluginId} in ${this.bundledDir}` };
      }
      srcDir = found;
    } else {
      return { ok: false, pluginId: '', error: 'install requires source.dir or source.pluginId' };
    }

    const loaded = this.loadManifestFromDir(srcDir);
    if (!loaded.ok) {
      return { ok: false, pluginId: source?.pluginId || '', error: (loaded as any).error };
    }
    const manifest = (loaded as any).manifest;
    const pluginId = manifest.pluginId;
    const version = manifest.version;
    const reg = this.readRegistry();
    const existing = reg.plugins[pluginId];
    const isFirstInstall = !existing;

    let prevSnapshot: { permissions: string[]; capabilityRisks: Record<string, string> } | undefined = existing?.permissionSnapshot;
    if (existing && !prevSnapshot) {
      const prevManifest = this.resolveManifestForPlugin(pluginId);
      if (prevManifest) prevSnapshot = this.snapshotPermissions(prevManifest.manifest);
    }
    const permissionDiff = this.computePermissionDiff(manifest, prevSnapshot);
    const destDir = this.versionDir(pluginId, version);
    this.copyPluginAtomic(loaded.dir, destDir);

    // 权限差集需要人工批准：不启用新版本
    if (permissionDiff.length > 0 && !opts.approvedBy) {
      const allowedAutoFirst = isFirstInstall && opts.autoApprovePermissions !== false;
      if (!allowedAutoFirst) {
        if (existing) {
          existing.pendingVersion = version;
          existing.updatedAt = new Date().toISOString();
          reg.plugins[pluginId] = existing;
          this.writeRegistry(reg);
          return {
            ok: false,
            pluginId,
            version,
            activeVersion: existing.activeVersion || existing.version,
            requiresApproval: true,
            permissionDiff,
            status: 'requires_approval',
            error: `新增权限需要批准（--approvedBy）：${permissionDiff.join(', ')}`,
          };
        }
        const now = new Date().toISOString();
        reg.plugins[pluginId] = {
          pluginId,
          version,
          activeVersion: version,
          versions: [version],
          previousVersions: [],
          enabled: false,
          installedAt: now,
          updatedAt: now,
          permissionSnapshot: this.snapshotPermissions(manifest),
        };
        this.writeRegistry(reg);
        return {
          ok: false,
          pluginId,
          version,
          requiresApproval: true,
          permissionDiff,
          status: 'requires_approval',
          error: `安装权限需要批准：${permissionDiff.join(', ')}`,
        };
      }
    }

    // 安装批准通过，切换 activeVersion 并保留上一版本目录供回滚
    const now = new Date().toISOString();
    const prevActive = existing?.activeVersion || existing?.version;
    const wasEnabled = Boolean(existing?.enabled);
    const previousVersions = (existing?.previousVersions || []).filter((v) => v !== version);
    if (existing && prevActive && prevActive !== version && !previousVersions.includes(prevActive)) {
      previousVersions.push(prevActive);
    }
    const versions = Array.from(new Set([...(existing?.versions || []), version])).filter((v) =>
      fs.existsSync(path.join(this.versionDir(pluginId, v), 'pig-plugin.json')),
    );
    const shouldEnable =
      opts.autoEnable === true ||
      (opts.autoEnable !== false &&
        (opts.approvedBy ? true : isFirstInstall ? manifest.defaultEnabled !== false : wasEnabled));

    const entry: PluginRegistryEntry = {
      pluginId,
      version,
      activeVersion: version,
      versions,
      previousVersions,
      enabled: false,
      installedAt: existing?.installedAt || now,
      updatedAt: now,
      permissionSnapshot: this.snapshotPermissions(manifest),
    };
    reg.plugins[pluginId] = entry;
    this.writeRegistry(reg);

    try {
      if (wasEnabled && !shouldEnable) {
        await this.disable(pluginId);
      }
      if (shouldEnable) {
        await this.enable(pluginId, { approvedBy: opts.approvedBy });
      }
      return { ok: true, pluginId, version, ...(permissionDiff.length ? { permissionDiff } : {}), status: shouldEnable ? 'enabled' : 'installed' };
    } catch (err) {
      return { ok: false, pluginId, version, status: 'error', error: String((err as Error)?.message || err) };
    }
  }

  async enable(pluginId: string, opts: { approvedBy?: string } = {}): Promise<{ ok: boolean; pluginId: string; enabled: boolean; error?: string }> {
    try {
      const reg = this.readRegistry();
      let entry = reg.plugins[pluginId];
      if (!entry) {
        const found = this.findBundledDirForPlugin(pluginId);
        if (!found) return { ok: false, pluginId, enabled: false, error: `plugin not installed: ${pluginId}` };
        const ins = await this.install({ dir: found }, { approvedBy: opts.approvedBy || 'plugin-ecosystem-enable', autoEnable: false, autoApprovePermissions: true });
        if (!ins.ok) return { ok: false, pluginId, enabled: false, error: ins.error || 'install failed' };
        const reg2 = this.readRegistry();
        entry = reg2.plugins[pluginId];
      }
      const version = entry.activeVersion || entry.version;
      const dir = this.versionDir(pluginId, version);
      const loaded = this.loadManifestFromDir(dir);
      if (!loaded.ok) throw new Error((loaded as any).error);
      const manifest = (loaded as any).manifest;

      // 若已启用，先卸载旧 handler 与模型缓存保证幂等热切换
      if (this.active.has(pluginId)) {
        await this.teardownActive(pluginId, false);
      }

      // 可选 entry.mjs activate 钩子
      const entryMjs = path.join(dir, 'entry.mjs');
      if (fs.existsSync(entryMjs)) {
        try {
          const mod = await import(pathToFileURL(entryMjs).href);
          if (typeof mod.activate === 'function') {
            await mod.activate({ pluginId, pluginDir: dir, config: this.resolvePluginConfig(pluginId, manifest) });
          }
        } catch (err) {
          console.warn(`[plugin-ecosystem] optional entry.mjs activate failed for ${pluginId}:`, (err as Error)?.message || err);
        }
      }

      const state: ActivePluginState = {
        version,
        dir,
        manifest,
        capabilityIds: [],
        modelsCache: new Map(),
        activationToken: `${version}:${Date.now()}:${crypto.randomBytes(4).toString('hex')}`,
      };

      for (const cap of manifest.capabilities) {
        const scriptPath = path.resolve(dir, cap.script);
        if (!isInsideDir(dir, scriptPath)) throw new Error(`script escapes plugin dir: ${cap.script}`);
        const scriptUrl = pathToFileURL(scriptPath).href;
        const manager = this;
        const handler = async (input: any, invokeCtx?: any) => {
          const mod = await import(scriptUrl);
          if (typeof mod.run !== 'function') {
            throw new Error(`plugin script ${cap.script} does not export run(input, ctx)`);
          }
          return mod.run(input ?? {}, manager.makeCtx(manifest, dir, cap, state, invokeCtx));
        };
        this.capabilities.register({
          capabilityId: cap.capabilityId,
          nodeId: this.nodeId,
          handler,
          riskClass: cap.riskClass || 'read_only',
          deliveryClass: 'official_plugin',
          pluginId,
          pluginVersion: version,
          description: cap.description || '',
          timeoutMs: cap.timeoutMs || 120000,
        });
        state.capabilityIds.push(cap.capabilityId);
      }

      this.active.set(pluginId, state);
      entry.enabled = true;
      entry.updatedAt = new Date().toISOString();
      reg.plugins[pluginId] = entry;
      this.writeRegistry(reg);
      return { ok: true, pluginId, enabled: true };
    } catch (err) {
      const msg = String((err as Error)?.message || err);
      const reg = this.readRegistry();
      if (reg.plugins[pluginId]) {
        reg.plugins[pluginId].enabled = false;
        this.writeRegistry(reg);
      }
      return { ok: false, pluginId, enabled: false, error: msg };
    }
  }

  private async teardownActive(pluginId: string, callDeactivate: boolean): Promise<void> {
    const state = this.active.get(pluginId);
    if (!state) return;
    for (const capId of state.capabilityIds) {
      try { this.capabilities.unregister(capId, this.nodeId); } catch { /* ignore */ }
      try {
        const rec = this.capabilities.resolve(capId);
        if (rec && rec.pluginId === pluginId) this.capabilities.unregister(capId);
      } catch { /* ignore */ }
    }
    state.capabilityIds = [];
    const cached = Array.from(state.modelsCache.values());
    state.modelsCache.clear();
    for (const p of cached) {
      try {
        const m = await p;
        if (m && typeof m.dispose === 'function') await m.dispose();
      } catch { /* ignore */ }
    }
    if (callDeactivate) {
      const entryMjs = path.join(state.dir, 'entry.mjs');
      if (fs.existsSync(entryMjs)) {
        try {
          const mod = await import(pathToFileURL(entryMjs).href);
          if (typeof mod.deactivate === 'function') await mod.deactivate({ pluginId });
        } catch { /* ignore */ }
      }
    }
    this.active.delete(pluginId);
  }

  async disable(pluginId: string): Promise<{ ok: boolean; pluginId: string; enabled: boolean; error?: string }> {
    try {
      await this.teardownActive(pluginId, true);
      const reg = this.readRegistry();
      if (reg.plugins[pluginId]) {
        reg.plugins[pluginId].enabled = false;
        reg.plugins[pluginId].updatedAt = new Date().toISOString();
        this.writeRegistry(reg);
      }
      return { ok: true, pluginId, enabled: false };
    } catch (err) {
      return { ok: false, pluginId, enabled: false, error: String((err as Error)?.message || err) };
    }
  }

  async ensureEnabled(
    pluginId: string,
    opts: { approvedBy?: string } = {},
  ): Promise<{ ok: boolean; pluginId: string; enabled: boolean; error?: string }> {
    try {
      const reg = this.readRegistry();
      const entry = reg.plugins[pluginId];
      if (!entry) {
        const ins = await this.install(
          { pluginId },
          {
            approvedBy: opts?.approvedBy || 'plugin-ecosystem-auto',
            autoEnable: true,
            autoApprovePermissions: true,
          },
        );
        if (!ins.ok) return { ok: false, pluginId, enabled: false, error: ins.error || 'auto install failed' };
      }
      const cur = this.readRegistry().plugins[pluginId];
      if (cur?.enabled && this.active.has(pluginId)) {
        return { ok: true, pluginId, enabled: true };
      }
      return await this.enable(pluginId, { approvedBy: opts?.approvedBy || 'plugin-ecosystem-auto' });
    } catch (err) {
      return { ok: false, pluginId, enabled: false, error: String((err as Error)?.message || err) };
    }
  }

  async uninstall(pluginId: string): Promise<{ ok: boolean; pluginId: string; error?: string }> {
    try {
      await this.disable(pluginId);
      const reg = this.readRegistry();
      delete reg.plugins[pluginId];
      this.writeRegistry(reg);
      const root = this.pluginInstallRoot(pluginId);
      if (fs.existsSync(root)) fs.rmSync(root, { recursive: true, force: true });
      return { ok: true, pluginId };
    } catch (err) {
      return { ok: false, pluginId, error: String((err as Error)?.message || err) };
    }
  }

  async rollback(pluginId: string): Promise<{ ok: boolean; pluginId: string; version?: string; enabled?: boolean; error?: string }> {
    try {
      const reg = this.readRegistry();
      const entry = reg.plugins[pluginId];
      if (!entry) return { ok: false, pluginId, error: `plugin not installed: ${pluginId}` };
      const curActive = entry.activeVersion || entry.version;
      const candidates = [...(entry.previousVersions || [])].reverse();
      for (const v of entry.versions || []) {
        if (v !== curActive && !candidates.includes(v)) candidates.push(v);
      }
      const target = candidates.find((v) => v !== curActive && fs.existsSync(path.join(this.versionDir(pluginId, v), 'pig-plugin.json')));
      if (!target) return { ok: false, pluginId, error: 'no previous version directory available for rollback' };

      await this.teardownActive(pluginId, true);

      const prevList = (entry.previousVersions || []).filter((v) => v !== target);
      prevList.push(curActive);
      entry.previousVersions = prevList;
      entry.version = target;
      entry.activeVersion = target;
      if (!entry.versions.includes(target)) entry.versions.push(target);
      entry.updatedAt = new Date().toISOString();
      const loaded = this.loadManifestFromDir(this.versionDir(pluginId, target));
      if (loaded.ok) entry.permissionSnapshot = this.snapshotPermissions(loaded.manifest);
      entry.enabled = false;
      reg.plugins[pluginId] = entry;
      this.writeRegistry(reg);

      const en = await this.enable(pluginId, { approvedBy: 'plugin-ecosystem-rollback' });
      if (!en.ok) return { ok: false, pluginId, version: target, enabled: false, error: en.error };
      return { ok: true, pluginId, version: target, enabled: true };
    } catch (err) {
      return { ok: false, pluginId, error: String((err as Error)?.message || err) };
    }
  }

  getConfigSchema(pluginId: string): PluginConfigField[] {
    const resolved = this.resolveManifestForPlugin(pluginId);
    return resolved?.manifest.configSchema || [];
  }

  getConfig(pluginId: string): Record<string, any> {
    const schema = this.getConfigSchema(pluginId);
    const resolved = this.resolveManifestForPlugin(pluginId);
    const manifest = resolved?.manifest;
    const raw = this.readRawConfig(pluginId);
    const out: Record<string, any> = {};

    for (const f of schema || []) {
      if (f.type === 'secret') {
        const isSet = Boolean(raw[`${f.key}CredentialRef`]);
        out[f.key] = null;
        out[`${f.key}Configured`] = isSet;
        out[`${f.key}IsSet`] = isSet;
      } else if (f.default !== undefined) {
        out[f.key] = f.default;
      }
    }
    for (const [k, v] of Object.entries(raw)) {
      const f = (schema || []).find((x) => x.key === k);
      if (f?.type === 'secret') continue;
      if (k.endsWith('CredentialRef') && schema?.some((x) => `${x.key}CredentialRef` === k)) continue;
      if (k.endsWith('IsSet') || k.endsWith('Configured')) continue;
      out[k] = v;
    }
    if (manifest?.configSchema) {
      for (const f of manifest.configSchema) {
        if (f.type === 'secret') {
          const isSet = Boolean(raw[`${f.key}CredentialRef`]);
          out[`${f.key}IsSet`] = isSet;
          out[`${f.key}Configured`] = isSet;
        }
      }
    }
    return out;
  }

  async updateConfig(pluginId: string, patch: Record<string, any>): Promise<Record<string, any>> {
    const schema = this.getConfigSchema(pluginId);
    const stored = this.readRawConfig(pluginId);
    for (const [k, v] of Object.entries(patch || {})) {
      const field = schema.find((f) => f.key === k);
      if (field?.type === 'secret') {
        delete stored[k];
        if (typeof v === 'string' && v.length > 0) {
          const r = await Promise.resolve(this.vault.putSecret(v, { label: `${pluginId}:${k}` }));
          const ref = typeof r === 'string' ? r : r?.credentialRef;
          if (!ref) throw new Error(`vault.putSecret did not return credentialRef for ${k}`);
          stored[`${k}CredentialRef`] = ref;
        } else if (v === null) {
          delete stored[`${k}CredentialRef`];
        }
      } else {
        stored[k] = v;
      }
    }
    atomicWriteJson(this.configPath(pluginId), stored);
    return this.getConfig(pluginId);
  }

  /** 内部/脚本 ctx.getConfig 使用：解密 secret 字段为明文 key。 */
  private resolvePluginConfig(pluginId: string, manifest: PigPluginManifest, extraDefaultConfig?: Record<string, any>): Record<string, any> {
    const out: Record<string, any> = {};
    for (const f of manifest.configSchema || []) {
      if (f.type !== 'secret' && f.default !== undefined) out[f.key] = f.default;
    }
    for (const cap of manifest.capabilities || []) {
      if (cap.defaultConfig && typeof cap.defaultConfig === 'object') Object.assign(out, cap.defaultConfig);
    }
    if (extraDefaultConfig && typeof extraDefaultConfig === 'object') Object.assign(out, extraDefaultConfig);

    const raw = this.readRawConfig(pluginId);
    const secretKeys = new Set((manifest.configSchema || []).filter((f) => f.type === 'secret').map((f) => f.key));
    for (const [k, v] of Object.entries(raw)) {
      if (secretKeys.has(k)) continue;
      out[k] = v;
    }
    for (const f of manifest.configSchema || []) {
      if (f.type !== 'secret') continue;
      const ref = raw[`${f.key}CredentialRef`];
      if (ref) {
        try {
          const plain = this.vault.getSecret(ref);
          if (typeof plain === 'string') out[f.key] = plain;
          else if (plain && typeof (plain as any).value === 'string') out[f.key] = (plain as any).value;
          else out[f.key] = plain;
        } catch (err) {
          console.warn(`[plugin-ecosystem] failed to decrypt secret ${f.key} for ${pluginId}:`, (err as Error)?.message || err);
        }
      } else if (raw[f.key] !== undefined && typeof raw[f.key] === 'string' && raw[f.key].startsWith('cred_')) {
        try { out[f.key] = this.vault.getSecret(raw[f.key]); } catch { /* ignore */ }
      }
    }
    return out;
  }

  private async getSharedModel(state: ActivePluginState, ref: string | undefined): Promise<any> {
    const models = state.manifest.models || [];
    if (models.length === 0) throw new Error(`plugin ${state.manifest.pluginId} declares no models`);
    const targetRef =
      ref ||
      state.manifest.capabilities?.[0]?.modelRef ||
      models[0]!.ref;
    const spec = models.find((m) => m.ref === targetRef) || models[0]!;
    const key = spec.ref;
    const existing = state.modelsCache.get(key);
    if (existing) return existing;

    const entryAbs = path.resolve(state.dir, spec.entry);
    if (!isInsideDir(state.dir, entryAbs)) throw new Error(`model entry escapes plugin dir: ${spec.entry}`);
    const pluginId = state.manifest.pluginId;
    const getConfigFn = () => this.resolvePluginConfig(pluginId, state.manifest);
    const p = (async () => {
      const mod = await import(pathToFileURL(entryAbs).href);
      if (typeof mod.createModel !== 'function') {
        throw new Error(`model entry ${spec.entry} does not export createModel`);
      }
      return mod.createModel({
        ref: spec.ref,
        modelRef: spec.ref,
        getConfig: getConfigFn,
        config: getConfigFn(),
        services: { ...this.runtimeServices, fetch: globalThis.fetch.bind(globalThis) },
        pluginDir: state.dir,
        pluginId,
      });
    })();
    state.modelsCache.set(key, p);
    try {
      return await p;
    } catch (err) {
      state.modelsCache.delete(key);
      throw err;
    }
  }

  private makeCtx(
    manifest: PigPluginManifest,
    pluginDir: string,
    cap: PluginManifestCapability | undefined,
    state: ActivePluginState,
    invokeCtx?: any,
  ): Record<string, any> {
    const pluginId = manifest.pluginId;
    const defaultModelRef = cap?.modelRef || manifest.capabilities?.[0]?.modelRef || manifest.models?.[0]?.ref;
    const manager = this;
    return {
      pluginId,
      pluginDir,
      nodeId: this.nodeId,
      capabilityId: cap?.capabilityId,
      signal: invokeCtx?.signal,
      getConfig: () => manager.resolvePluginConfig(pluginId, manifest, cap?.defaultConfig),
      setConfig: (patch: Record<string, any>) => manager.updateConfig(pluginId, patch),
      putSecret: (value: unknown, label?: string) => {
        const r = this.vault.putSecret(value, { label: label || `${pluginId}` });
        if (r && typeof r.then === 'function') {
          return r.then((x: any) => (typeof x === 'string' ? x : x?.credentialRef));
        }
        return typeof r === 'string' ? r : r?.credentialRef;
      },
      getSecret: (ref: string) => this.vault.getSecret(ref),
      services: { ...this.runtimeServices, fetch: globalThis.fetch.bind(globalThis) },
      models: {
        get: (ref?: string) => manager.getSharedModel(state, ref || defaultModelRef),
      },
    };
  }

  async startEnabledOnBoot(): Promise<{ ok: boolean; enabled: string[]; failed: Array<{ pluginId: string; error: string }> }> {
    const enabled: string[] = [];
    const failed: Array<{ pluginId: string; error: string }> = [];

    const reg = this.readRegistry();
    for (const [pluginId, entry] of Object.entries(reg.plugins)) {
      if (!entry?.enabled) continue;
      try {
        const r = await this.enable(pluginId, { approvedBy: 'plugin-ecosystem-boot' });
        if (r.ok) enabled.push(pluginId);
        else failed.push({ pluginId, error: r.error || 'enable failed' });
      } catch (err) {
        failed.push({ pluginId, error: String((err as Error)?.message || err) });
      }
    }

    // bundled 中 defaultEnabled: true 且未安装的插件开箱即用自动安装启用
    if (fs.existsSync(this.bundledDir)) {
      for (const e of fs.readdirSync(this.bundledDir, { withFileTypes: true })) {
        if (!e.isDirectory() || e.name.startsWith('.')) continue;
        const dir = path.join(this.bundledDir, e.name);
        const loaded = this.loadManifestFromDir(dir);
        if (!loaded.ok || loaded.manifest.defaultEnabled !== true) continue;
        const pid = loaded.manifest.pluginId;
        const cur = this.readRegistry().plugins[pid];
        if (cur && (cur.enabled || enabled.includes(pid))) continue;
        try {
          const r = await this.ensureEnabled(pid, { approvedBy: 'plugin-ecosystem-auto' });
          if (r.ok) {
            if (!enabled.includes(pid)) enabled.push(pid);
          } else {
            failed.push({ pluginId: pid, error: r.error || 'auto-enable failed' });
          }
        } catch (err) {
          failed.push({ pluginId: pid, error: String((err as Error)?.message || err) });
        }
      }
    }
    return { ok: failed.length === 0, enabled, failed };
  }
}

export default PluginEcosystemManager;
