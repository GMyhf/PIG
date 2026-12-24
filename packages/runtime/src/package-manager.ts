/**
 * PackageManager — Unit 版本化目录安装、权限差集审批、依赖环检测、回滚与反向引用卸载保护。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { PigException } from '@pig/contract';

const READONLY_PERMISSION_WHITELIST = new Set([
  'fs.read',
  'memory.read',
  'time.read',
  'pet.read',
  'system.info',
  'log.read',
]);

interface PackageLock {
  version: string;
  permissions: string[];
  permissionsDigest: string;
  dependencies: string[];
  installedAt: string;
}

interface CurrentPointer {
  version: string;
  previousVersion?: string | null;
  updatedAt: string;
}

function normalizeDeps(deps: unknown): string[] {
  if (Array.isArray(deps)) return deps.map((d) => (typeof d === 'string' ? d : String(d?.unitId ?? d?.id ?? ''))).filter(Boolean);
  if (deps && typeof deps === 'object') return Object.keys(deps as Record<string, unknown>);
  return [];
}

export class PackageManager {
  private unitsDir: string;
  private onLog?: (msg: string) => void;
  private verifyPackageFn?: (dir: string) => { ok: boolean; reason?: string; reasons?: string[] } | boolean;

  constructor(opts: {
    unitsDir: string;
    onLog?: (msg: string) => void;
    verifyPackage?: (dir: string) => { ok: boolean; reason?: string; reasons?: string[] } | boolean;
    packageVerifier?: { verifyPackageDir: (dir: string) => { ok: boolean; reasons?: string[] } };
  }) {
    this.unitsDir = path.resolve(opts.unitsDir);
    fs.mkdirSync(this.unitsDir, { recursive: true });
    this.onLog = opts.onLog;
    if (typeof opts.verifyPackage === 'function') {
      this.verifyPackageFn = opts.verifyPackage;
    } else if (opts.packageVerifier && typeof opts.packageVerifier.verifyPackageDir === 'function') {
      this.verifyPackageFn = (dir: string) => opts.packageVerifier!.verifyPackageDir(dir);
    }
  }

  private assertPackageVerified(sourceDir: string): void {
    if (!this.verifyPackageFn) return;
    let res: { ok: boolean; reason?: string; reasons?: string[] } | boolean;
    try {
      res = this.verifyPackageFn(sourceDir);
    } catch (err: any) {
      throw new PigException('PIG_FORBIDDEN', `包验签器异常，已拒绝安装: ${err?.message ?? String(err)}`);
    }
    const ok = res === true || (typeof res === 'object' && res !== null && res.ok === true);
    if (!ok) {
      const detail =
        typeof res === 'object' && res !== null
          ? (res.reason ?? (Array.isArray(res.reasons) ? res.reasons.join('; ') : 'unknown'))
          : 'unknown';
      throw new PigException('PIG_FORBIDDEN', `包验签未通过，拒绝安装: ${detail}`, { details: { sourceDir } });
    }
  }

  private unitRoot(unitId: string): string {
    if (!unitId || unitId === '.' || unitId === '..' || /[\\/]/.test(unitId)) {
      throw new PigException('PIG_INVALID_ARGUMENT', `非法 unitId: ${String(unitId)}`);
    }
    return path.join(this.unitsDir, unitId);
  }

  private currentPath(unitId: string): string {
    return path.join(this.unitRoot(unitId), 'current.json');
  }

  private readCurrent(unitId: string): CurrentPointer | null {
    const p = this.currentPath(unitId);
    if (!fs.existsSync(p)) return null;
    try {
      return JSON.parse(fs.readFileSync(p, 'utf8')) as CurrentPointer;
    } catch {
      return null;
    }
  }

  private writeCurrent(unitId: string, ptr: CurrentPointer): void {
    fs.mkdirSync(this.unitRoot(unitId), { recursive: true });
    const tmp = `${this.currentPath(unitId)}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(ptr, null, 2), 'utf8');
    fs.renameSync(tmp, this.currentPath(unitId));
  }

  private readInstalledDependencies(): Record<string, string[]> {
    const graph: Record<string, string[]> = {};
    if (!fs.existsSync(this.unitsDir)) return graph;
    for (const ent of fs.readdirSync(this.unitsDir, { withFileTypes: true })) {
      if (!ent.isDirectory()) continue;
      const lock = this.getLock(ent.name);
      if (lock) graph[ent.name] = lock.dependencies || [];
      else {
        // Also inspect any installed version lock files even when current.json absent.
        const vdir = path.join(this.unitRoot(ent.name), 'versions');
        if (fs.existsSync(vdir)) {
          for (const v of fs.readdirSync(vdir)) {
            const lp = path.join(vdir, v, 'lock.json');
            if (fs.existsSync(lp)) {
              try {
                const parsed = JSON.parse(fs.readFileSync(lp, 'utf8')) as PackageLock;
                graph[ent.name] = [...(graph[ent.name] || []), ...(parsed.dependencies || [])];
              } catch { /* ignore */ }
            }
          }
        }
      }
    }
    return graph;
  }

  private assertDagAcyclic(unitId: string, deps: string[]): void {
    const graph = this.readInstalledDependencies();
    graph[unitId] = deps;
    const visiting = new Set<string>();
    const visited = new Set<string>();
    const dfs = (node: string, trail: string[]): void => {
      if (visiting.has(node)) {
        throw new PigException('PIG_PRECONDITION_FAILED', `unit dependency cycle detected: ${[...trail, node].join(' -> ')}`);
      }
      if (visited.has(node)) return;
      visiting.add(node);
      for (const d of graph[node] || []) dfs(d, [...trail, node]);
      visiting.delete(node);
      visited.add(node);
    };
    for (const key of Object.keys(graph)) dfs(key, []);
  }

  installFromDir(
    unitId: string,
    sourceDir: string,
    version: string,
    opts?: {
      permissions?: string[];
      approvedPermissions?: string[];
      allowAutoInstall?: boolean;
      dependencies?: string[] | Record<string, string>;
    },
  ): { ok: boolean; version: string; permissions: string[] } {
    if (!fs.existsSync(sourceDir) || !fs.statSync(sourceDir).isDirectory()) {
      throw new PigException('PIG_INVALID_ARGUMENT', `source directory does not exist: ${sourceDir}`);
    }
    this.assertPackageVerified(sourceDir);
    const manifestPath = path.join(sourceDir, 'unit.json');
    let manifest: Record<string, any> = {};
    if (fs.existsSync(manifestPath)) {
      try { manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')); } catch { manifest = {}; }
    }
    const permissions: string[] = opts?.permissions ?? (Array.isArray(manifest.permissions) ? manifest.permissions : []);
    const dependencies = opts?.dependencies !== undefined ? normalizeDeps(opts.dependencies) : normalizeDeps(manifest.dependencies);

    this.assertDagAcyclic(unitId, dependencies);

    const currentLock = this.getLock(unitId);
    const previouslyApproved = new Set(opts?.approvedPermissions ?? currentLock?.permissions ?? []);
    const uncovered = permissions.filter((p) => !previouslyApproved.has(p));
    const nonWhitelistedUncovered = uncovered.filter((p) => !READONLY_PERMISSION_WHITELIST.has(p));
    const explicitApprovalCovers = opts?.approvedPermissions
      ? permissions.every((p) => opts.approvedPermissions!.includes(p))
      : false;

    if (
      nonWhitelistedUncovered.length > 0 &&
      opts?.allowAutoInstall !== true &&
      !explicitApprovalCovers
    ) {
      throw new PigException(
        'PIG_FORBIDDEN',
        `unit ${unitId} install requires permission approval for: ${nonWhitelistedUncovered.join(', ')}`,
        { details: { unitId, missingPermissions: nonWhitelistedUncovered } },
      );
    }

    const versionDir = path.join(this.unitRoot(unitId), 'versions', version);
    const versionsRoot = path.join(this.unitRoot(unitId), 'versions');
    fs.mkdirSync(versionsRoot, { recursive: true });
    const staging = path.join(versionsRoot, `.staging-${version}-${process.pid}-${Math.random().toString(36).slice(2, 8)}`);
    fs.cpSync(sourceDir, staging, { recursive: true });

    const permissionsDigest = crypto.createHash('sha256').update(JSON.stringify(permissions)).digest('hex');
    const lock: PackageLock = {
      version,
      permissions,
      permissionsDigest,
      dependencies,
      installedAt: new Date().toISOString(),
    };
    fs.writeFileSync(path.join(staging, 'lock.json'), JSON.stringify(lock, null, 2), 'utf8');

    if (fs.existsSync(versionDir)) {
      fs.rmSync(versionDir, { recursive: true, force: true });
    }
    fs.renameSync(staging, versionDir);

    const prevCurrent = this.readCurrent(unitId);
    const prevVersion = prevCurrent?.version && prevCurrent.version !== version
      ? prevCurrent.version
      : prevCurrent?.previousVersion ?? null;
    this.writeCurrent(unitId, {
      version,
      previousVersion: prevVersion,
      updatedAt: new Date().toISOString(),
    });
    this.onLog?.(`installed unit ${unitId}@${version}`);
    return { ok: true, version, permissions };
  }

  getActiveDir(unitId: string): string | undefined {
    return this.getCurrentDir(unitId);
  }

  rollbackUnit(unitId: string): { ok: boolean; version: string } {
    return this.rollback(unitId);
  }

  /**
   * Windows 优先使用系统自带 bsdtar (System32\tar.exe)，避免 Git/MSYS GNU tar 将 D:\ 盘符冒号当作远程 host:file 语法。
   */
  private static resolveTarExecutable(): string {
    if (process.platform === 'win32') {
      const candidate = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe');
      if (fs.existsSync(candidate)) return candidate;
    }
    return 'tar';
  }

  /**
   * 解包 .pigpkg（bsdtar tar 格式），先检查归档成员无绝对路径与 .. 穿越，
   * 解到临时目录后复用 installFromDir 做验签/权限差集门禁与原子版本切换。
   */
  installPigpkg(
    archivePath: string,
    opts?: {
      unitId?: string;
      version?: string;
      permissions?: string[];
      approvedPermissions?: string[];
      allowAutoInstall?: boolean;
      dependencies?: string[] | Record<string, string>;
      verify?: boolean;
    },
  ): { ok: boolean; unitId: string; version: string; permissions: string[] } {
    const archive = path.resolve(archivePath);
    if (!fs.existsSync(archive) || !fs.statSync(archive).isFile()) {
      throw new PigException('PIG_INVALID_ARGUMENT', `.pigpkg 文件不存在: ${archive}`);
    }

    const tarExe = PackageManager.resolveTarExecutable();
    const list = spawnSync(tarExe, ['-tf', archive], {
      encoding: 'utf8',
      shell: false,
      windowsHide: true,
      timeout: 30_000,
      maxBuffer: 16 * 1024 * 1024,
    });
    if (list.error || list.status !== 0) {
      throw new PigException(
        'PIG_INVALID_ARGUMENT',
        `无法读取 .pigpkg tar 归档: ${String(list.stderr || list.error?.message || 'tar failed').slice(0, 300)}`,
      );
    }
    const entries = String(list.stdout || '')
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    for (const entry of entries) {
      const normalized = entry.replace(/\\/g, '/');
      const segments = normalized.split('/');
      if (
        normalized.startsWith('/') ||
        /^[a-zA-Z]:/.test(normalized) ||
        segments.includes('..')
      ) {
        throw new PigException('PIG_FORBIDDEN', `归档包含路径穿越或绝对路径成员，拒绝解包: ${entry}`);
      }
    }

    const tmpExtract = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-pigpkg-extract-'));
    try {
      const ex = spawnSync(tarExe, ['-xf', archive, '-C', tmpExtract], {
        encoding: 'utf8',
        shell: false,
        windowsHide: true,
        timeout: 60_000,
      });
      if (ex.error || ex.status !== 0) {
        throw new PigException(
          'PIG_INVALID_ARGUMENT',
          `.pigpkg 解包失败: ${String(ex.stderr || ex.error?.message || 'tar failed').slice(0, 300)}`,
        );
      }

      // Locate package root (either tmpExtract itself or a single wrapper directory).
      let pkgRoot = tmpExtract;
      const hasManifest = (d: string) => fs.existsSync(path.join(d, 'manifest.json')) || fs.existsSync(path.join(d, 'unit.json'));
      if (!hasManifest(pkgRoot)) {
        const subDirs = fs
          .readdirSync(tmpExtract, { withFileTypes: true })
          .filter((d) => d.isDirectory())
          .map((d) => path.join(tmpExtract, d.name))
          .filter(hasManifest);
        if (subDirs.length === 1) {
          pkgRoot = subDirs[0];
        } else {
          throw new PigException('PIG_INVALID_ARGUMENT', '解包目录中找不到 manifest.json 或 unit.json');
        }
      }

      const manifestPath = fs.existsSync(path.join(pkgRoot, 'manifest.json'))
        ? path.join(pkgRoot, 'manifest.json')
        : path.join(pkgRoot, 'unit.json');
      let manifest: Record<string, any> = {};
      try {
        manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      } catch {
        manifest = {};
      }
      const unitId = String(opts?.unitId ?? manifest.unitId ?? manifest.id ?? manifest.connectorId ?? manifest.name ?? '').trim();
      const version = String(opts?.version ?? manifest.version ?? '').trim();
      if (!unitId || !version) {
        throw new PigException('PIG_INVALID_ARGUMENT', 'manifest 缺少 unitId/connectorId 或 version，且未在 opts 指定');
      }
      if (!/^[0-9A-Za-z._-]+$/.test(version)) {
        throw new PigException('PIG_INVALID_ARGUMENT', `非法版本号: ${version}`);
      }
      if (!/^[0-9A-Za-z._-]+$/.test(unitId) || unitId === '.' || unitId === '..') {
        throw new PigException('PIG_INVALID_ARGUMENT', `非法 unitId: ${unitId}`);
      }

      const res = this.installFromDir(unitId, pkgRoot, version, {
        ...(opts?.permissions ? { permissions: opts.permissions } : {}),
        ...(opts?.approvedPermissions ? { approvedPermissions: opts.approvedPermissions } : {}),
        ...(opts?.allowAutoInstall !== undefined ? { allowAutoInstall: opts.allowAutoInstall } : {}),
        ...(opts?.dependencies !== undefined ? { dependencies: opts.dependencies } : {}),
      });
      return { ok: res.ok, unitId, version: res.version, permissions: res.permissions };
    } finally {
      try {
        fs.rmSync(tmpExtract, { recursive: true, force: true });
      } catch {
        // temp dir cleanup best-effort
      }
    }
  }

  getCurrentVersion(unitId: string): string | undefined {
    return this.readCurrent(unitId)?.version;
  }

  getCurrentDir(unitId: string): string | undefined {
    const v = this.getCurrentVersion(unitId);
    if (!v) return undefined;
    const dir = path.join(this.unitRoot(unitId), 'versions', v);
    return fs.existsSync(dir) ? dir : undefined;
  }

  getLock(unitId: string): PackageLock | undefined {
    const dir = this.getCurrentDir(unitId);
    if (!dir) return undefined;
    const lp = path.join(dir, 'lock.json');
    if (!fs.existsSync(lp)) return undefined;
    try {
      return JSON.parse(fs.readFileSync(lp, 'utf8')) as PackageLock;
    } catch {
      return undefined;
    }
  }

  listInstalled(): Array<{ unitId: string; currentVersion?: string; versions: string[] }> {
    const out: Array<{ unitId: string; currentVersion?: string; versions: string[] }> = [];
    if (!fs.existsSync(this.unitsDir)) return out;
    for (const ent of fs.readdirSync(this.unitsDir, { withFileTypes: true })) {
      if (!ent.isDirectory()) continue;
      const vdir = path.join(this.unitRoot(ent.name), 'versions');
      const versions = fs.existsSync(vdir)
        ? fs.readdirSync(vdir).filter((v) => !v.startsWith('.') && fs.statSync(path.join(vdir, v)).isDirectory())
        : [];
      out.push({ unitId: ent.name, currentVersion: this.getCurrentVersion(ent.name), versions });
    }
    return out;
  }

  rollback(unitId: string): { ok: boolean; version: string } {
    const cur = this.readCurrent(unitId);
    if (!cur) {
      throw new PigException('PIG_NOT_FOUND', `no current version pointer for unit ${unitId}`);
    }
    const prev = cur.previousVersion;
    if (!prev || !fs.existsSync(path.join(this.unitRoot(unitId), 'versions', prev))) {
      throw new PigException('PIG_NOT_FOUND', `no rollback target version available for unit ${unitId}`);
    }
    this.writeCurrent(unitId, {
      version: prev,
      previousVersion: cur.version,
      updatedAt: new Date().toISOString(),
    });
    this.onLog?.(`rolled back unit ${unitId} to ${prev}`);
    return { ok: true, version: prev };
  }

  uninstall(unitId: string, opts?: { reverseReferences?: string[] }): void {
    if (opts?.reverseReferences && opts.reverseReferences.length > 0) {
      throw new PigException(
        'PIG_FORBIDDEN',
        `unit ${unitId} cannot be uninstalled: referenced by ${opts.reverseReferences.join(', ')}`,
      );
    }
    fs.rmSync(this.unitRoot(unitId), { recursive: true, force: true });
    this.onLog?.(`uninstalled unit ${unitId}`);
  }
}
