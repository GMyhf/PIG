/**
 * PackageManager — Unit 版本化目录安装、权限差集审批、依赖环检测、回滚与反向引用卸载保护。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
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

  constructor(opts: { unitsDir: string; onLog?: (msg: string) => void }) {
    this.unitsDir = path.resolve(opts.unitsDir);
    fs.mkdirSync(this.unitsDir, { recursive: true });
    this.onLog = opts.onLog;
  }

  private unitRoot(unitId: string): string {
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
