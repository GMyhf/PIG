/**
 * ModelStore — 本地模型目录、SHA-256 锁清单、哈希校验与显式断点续传下载。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { PigException } from '@pig/contract';
import { DEFAULT_MODEL_CATALOG } from './model-catalog-data.js';
import type { ModelCatalogEntry, ModelCatalogFile } from './model-catalog-data.js';

interface LockEntry {
  name: string;
  sha256: string;
  sizeBytes: number;
}

interface ManifestLock {
  modelKey: string;
  version: number;
  lockedAt: string;
  files: LockEntry[];
}

// Cross-instance (same modelsDir) serialization of pull() per modelKey so .part files never collide.
const modelPullQueues = new Map<string, Promise<unknown>>();

function sha256File(filePath: string): string {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = Buffer.allocUnsafe(1024 * 1024);
    let n = 0;
    while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) {
      hash.update(buf.subarray(0, n));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

function safeJoin(baseDir: string, rel: string): string {
  const base = path.resolve(baseDir);
  const full = path.resolve(base, rel);
  if (full !== base && !full.startsWith(base + path.sep)) {
    throw new PigException('PIG_INVALID_ARGUMENT', `path escapes base directory: ${rel}`);
  }
  return full;
}

export class ModelStore {
  private modelsDir: string;
  private catalog: Record<string, ModelCatalogEntry>;
  private fetchFn: typeof fetch;

  constructor(opts: { modelsDir: string; catalog?: Record<string, any>; fetchFn?: typeof fetch }) {
    this.modelsDir = path.resolve(opts.modelsDir);
    fs.mkdirSync(this.modelsDir, { recursive: true });
    this.catalog = (opts.catalog as Record<string, ModelCatalogEntry>) ?? DEFAULT_MODEL_CATALOG;
    this.fetchFn = opts.fetchFn ?? globalThis.fetch.bind(globalThis);
  }

  listCatalog(): ModelCatalogEntry[] {
    return Object.values(this.catalog);
  }

  private lockPath(modelKey: string): string {
    return safeJoin(this.getModelDir(modelKey), 'manifest.lock.json');
  }

  private readLock(modelKey: string): ManifestLock | null {
    const lp = this.lockPath(modelKey);
    if (!fs.existsSync(lp)) return null;
    try {
      return JSON.parse(fs.readFileSync(lp, 'utf8')) as ManifestLock;
    } catch {
      return null;
    }
  }

  private writeLock(lock: ManifestLock): void {
    const lp = this.lockPath(lock.modelKey);
    const tmp = `${lp}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(lock, null, 2), 'utf8');
    fs.renameSync(tmp, lp);
  }

  private upsertLockEntries(modelKey: string, entries: LockEntry[]): void {
    const existing = this.readLock(modelKey);
    const byName = new Map<string, LockEntry>();
    if (existing?.files) {
      for (const f of existing.files) byName.set(f.name, f);
    }
    for (const e of entries) byName.set(e.name, e);
    this.writeLock({
      modelKey,
      version: 1,
      lockedAt: existing?.lockedAt ?? new Date().toISOString(),
      files: [...byName.values()],
    });
  }

  listInstalled(): ManifestLock[] {
    const out: ManifestLock[] = [];
    for (const ent of fs.readdirSync(this.modelsDir, { withFileTypes: true })) {
      if (!ent.isDirectory()) continue;
      const lock = this.readLock(ent.name);
      if (lock) out.push(lock);
    }
    return out;
  }

  isInstalled(modelKey: string): boolean {
    try {
      if (!fs.existsSync(this.getModelDir(modelKey)) || !fs.existsSync(this.lockPath(modelKey))) return false;
      return this.checkModelComplete(modelKey).ok;
    } catch {
      return false;
    }
  }

  private requiredFileNames(modelKey: string): string[] {
    const entry = this.catalog[modelKey];
    if (!entry) return [];
    const custom = (entry as unknown as { requiredFiles?: string[] }).requiredFiles;
    if (Array.isArray(custom) && custom.length > 0) return [...custom];
    if (Array.isArray(entry.files) && entry.files.length > 0) {
      return entry.files.map((f) => f.name);
    }
    return [];
  }

  /** Check catalog-required multi-file completeness (lock entries + actual files on disk). */
  checkModelComplete(modelKey: string): {
    ok: boolean;
    complete: boolean;
    missingFiles: string[];
    missing: string[];
    presentFiles: string[];
  } {
    const lock = this.readLock(modelKey);
    const lockNames = new Set((lock?.files ?? []).map((f) => f.name));
    const required = this.requiredFileNames(modelKey);
    const missingFiles = required.filter(
      (name) => !lockNames.has(name) || !fs.existsSync(this.getModelFilePath(modelKey, name)),
    );
    const ok = Boolean(lock && lock.files.length > 0) && missingFiles.length === 0;
    return {
      ok,
      complete: ok,
      missingFiles,
      missing: missingFiles,
      presentFiles: [...lockNames].filter((n) => fs.existsSync(this.getModelFilePath(modelKey, n))),
    };
  }

  getModelDir(modelKey: string): string {
    return safeJoin(this.modelsDir, modelKey);
  }

  getModelFilePath(modelKey: string, fileName: string): string {
    return safeJoin(this.getModelDir(modelKey), fileName);
  }

  importFromFile(
    modelKey: string,
    localFilePath: string,
    opts?: { fileName?: string; sha256?: string },
  ): { modelKey: string; fileName: string; sha256: string; sizeBytes: number; cached: boolean } {
    if (!fs.existsSync(localFilePath) || !fs.statSync(localFilePath).isFile()) {
      throw new PigException('PIG_NOT_FOUND', `source model file not found: ${localFilePath}`);
    }
    const sha256 = sha256File(localFilePath);
    if (opts?.sha256 && opts.sha256.toLowerCase() !== sha256.toLowerCase()) {
      throw new PigException('PIG_INVALID_ARGUMENT', `sha256 mismatch for ${localFilePath}: expected ${opts.sha256}, got ${sha256}`);
    }
    const fileName = opts?.fileName || path.basename(localFilePath);
    const modelDir = this.getModelDir(modelKey);
    fs.mkdirSync(path.dirname(this.getModelFilePath(modelKey, fileName)), { recursive: true });
    const target = this.getModelFilePath(modelKey, fileName);
    const sizeBytes = fs.statSync(localFilePath).size;

    let cached = false;
    if (fs.existsSync(target) && sha256File(target) === sha256) {
      cached = true;
    } else {
      const tmp = `${target}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
      fs.copyFileSync(localFilePath, tmp);
      fs.renameSync(tmp, target);
    }

    this.upsertLockEntries(modelKey, [{ name: fileName, sha256, sizeBytes }]);
    return { modelKey, fileName, sha256, sizeBytes, cached };
  }

  verifyIntegrity(modelKey: string): { ok: boolean; files: Array<{ name: string; ok: boolean; expected?: string; actual?: string }> } {
    const lock = this.readLock(modelKey);
    if (!lock || !Array.isArray(lock.files) || lock.files.length === 0) {
      return { ok: false, files: [] };
    }
    const files: Array<{ name: string; ok: boolean; expected?: string; actual?: string }> = lock.files.map((f) => {
      const fp = this.getModelFilePath(modelKey, f.name);
      const actual = fs.existsSync(fp) ? sha256File(fp) : undefined;
      const ok = actual !== undefined && actual.toLowerCase() === f.sha256.toLowerCase();
      const item: { name: string; ok: boolean; expected?: string; actual?: string } = { name: f.name, ok };
      if (f.sha256 !== undefined) item.expected = f.sha256;
      if (actual !== undefined) item.actual = actual;
      return item;
    });
    const presentNames = new Set(files.map((f) => f.name));
    const entry = this.catalog[modelKey];
    for (const reqName of this.requiredFileNames(modelKey)) {
      if (presentNames.has(reqName)) continue;
      const catSha = entry?.files?.find((f) => f.name === reqName)?.sha256;
      const item: { name: string; ok: boolean; expected?: string } = { name: reqName, ok: false };
      if (catSha) item.expected = catSha;
      files.push(item);
    }
    return { ok: files.every((f) => f.ok), files };
  }

  private candidateUrls(file: ModelCatalogFile): string[] {
    const urls: string[] = [];
    const endpoint = process.env.PIG_HF_ENDPOINT?.replace(/\/+$/, '');
    if (endpoint) {
      for (const u of file.urls || []) {
        if (u.startsWith('https://huggingface.co/')) urls.push(endpoint + u.slice('https://huggingface.co'.length));
      }
    }
    for (const u of [...(file.urls || []), ...(file.mirrorUrls || [])]) {
      if (!urls.includes(u)) urls.push(u);
    }
    return urls;
  }

  private async downloadOne(
    file: ModelCatalogFile,
    modelKey: string,
    timeoutMs: number,
    onProgress?: (info: { fileName: string; loadedBytes: number; totalBytes?: number }) => void,
    fetchFn?: typeof fetch,
  ): Promise<string> {
    const target = this.getModelFilePath(modelKey, file.name);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const part = `${target}.part`;
    const candidates = this.candidateUrls(file);
    const doFetch = fetchFn ?? this.fetchFn;
    let lastError: unknown = null;

    for (const url of candidates) {
      const existingBytes = fs.existsSync(part) ? fs.statSync(part).size : 0;
      try {
        const headers: Record<string, string> = { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36' };
        if (existingBytes > 0) headers.Range = `bytes=${existingBytes}-`;
        const resp = await doFetch(url, { headers, signal: AbortSignal.timeout(timeoutMs) });
        if (resp.status !== 200 && resp.status !== 206) {
          throw new PigException('PIG_UPSTREAM_ERROR', `download failed HTTP ${resp.status} from ${url}`);
        }
        const append = resp.status === 206;
        const baseLoaded = append ? existingBytes : 0;
        let loadedBytes = baseLoaded;
        const contentLength = Number(resp.headers.get('content-length') || 0) || undefined;
        const totalBytes = contentLength !== undefined ? contentLength + baseLoaded : file.sizeHintBytes;

        const fd = fs.openSync(part, append ? 'a' : 'w');
        try {
          if (resp.body) {
            for await (const chunk of resp.body as any) {
              const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
              fs.writeSync(fd, buf);
              loadedBytes += buf.length;
              onProgress?.({ fileName: file.name, loadedBytes, ...(totalBytes !== undefined ? { totalBytes } : {}) });
            }
          }
        } finally {
          fs.closeSync(fd);
        }
        return sha256File(part);
      } catch (err) {
        lastError = err;
      }
    }
    throw new PigException('PIG_UPSTREAM_ERROR', `all download mirrors failed for ${file.name}: ${(lastError as Error)?.message || String(lastError)}`);
  }

  async pull(
    modelKey: string,
    opts?: {
      expectedSha256?: string;
      allowUnverifiedLock?: boolean;
      onProgress?: (info: { fileName: string; loadedBytes: number; totalBytes?: number }) => void;
      timeoutMs?: number;
      fetchFn?: typeof fetch;
    },
  ): Promise<{ ok: boolean; modelKey: string; files: string[]; sha256Verified: boolean }> {
    const queueKey = `${this.modelsDir}::${modelKey}`;
    const prev = modelPullQueues.get(queueKey) ?? Promise.resolve();
    const next = prev.then(() => this.pullInternal(modelKey, opts), () => this.pullInternal(modelKey, opts));
    const tracked: Promise<{ ok: boolean; modelKey: string; files: string[]; sha256Verified: boolean }> = next.finally(() => {
      if (modelPullQueues.get(queueKey) === tracked) modelPullQueues.delete(queueKey);
    });
    modelPullQueues.set(queueKey, tracked);
    return tracked;
  }

  private async pullInternal(
    modelKey: string,
    opts?: {
      expectedSha256?: string;
      allowUnverifiedLock?: boolean;
      onProgress?: (info: { fileName: string; loadedBytes: number; totalBytes?: number }) => void;
      timeoutMs?: number;
      fetchFn?: typeof fetch;
    },
  ): Promise<{ ok: boolean; modelKey: string; files: string[]; sha256Verified: boolean }> {
    const entry = this.catalog[modelKey];
    if (!entry) {
      throw new PigException('PIG_NOT_FOUND', `model ${modelKey} not found in catalog`);
    }
    const hasCatalogSha = entry.files.every((f) => typeof f.sha256 === 'string' && f.sha256.length > 0);
    if (!hasCatalogSha && !opts?.expectedSha256 && opts?.allowUnverifiedLock !== true) {
      throw new PigException('PIG_PRECONDITION_FAILED', `model ${modelKey} has no pre-locked sha256 in catalog; pass expectedSha256 or allowUnverifiedLock: true`);
    }

    const multiFile = entry.files.length > 1;
    const timeoutMs = opts?.timeoutMs ?? 120_000;
    const lockEntries: LockEntry[] = [];
    let allVerified = true;

    for (const file of entry.files) {
      // A single opts.expectedSha256 only applies to single-file models; multi-file models use per-file catalog sha.
      const expectedSha = file.sha256 || (!multiFile ? opts?.expectedSha256 : undefined);
      const target = this.getModelFilePath(modelKey, file.name);
      let actualSha: string;
      if (fs.existsSync(target) && expectedSha && sha256File(target).toLowerCase() === expectedSha.toLowerCase()) {
        actualSha = sha256File(target);
      } else {
        actualSha = await this.downloadOne(file, modelKey, timeoutMs, opts?.onProgress, opts?.fetchFn);
      }
      if (expectedSha && actualSha.toLowerCase() !== expectedSha.toLowerCase()) {
        try { fs.rmSync(`${this.getModelFilePath(modelKey, file.name)}.part`, { force: true }); } catch { /* ignore */ }
        throw new PigException('PIG_INVALID_ARGUMENT', `sha256 mismatch for ${file.name}: expected ${expectedSha}, got ${actualSha}`);
      }
      if (!expectedSha) allVerified = false;
      if (fs.existsSync(`${target}.part`)) {
        fs.renameSync(`${target}.part`, target);
      }
      lockEntries.push({ name: file.name, sha256: actualSha, sizeBytes: fs.statSync(target).size });
    }

    this.upsertLockEntries(modelKey, lockEntries);
    return { ok: true, modelKey, files: entry.files.map((f) => f.name), sha256Verified: allVerified };
  }
}
