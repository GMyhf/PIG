/**
 * Cross-node DataCore HTTP synchronization protocol.
 *
 * Endpoints served by createSyncHttpHandler(dataCore):
 *   GET  /v1/data/sync/manifest?ns=...
 *   GET  /v1/data/sync/object?ns=...&objectId=...
 *   GET  /v1/data/sync/blob?hash=...            (JSON base64; client also accepts octet-stream)
 *   POST /v1/data/sync/propose                  (object packages or manifest proposal)
 *
 * Client: DataCore.syncWithPeer(peerBaseUrl, opts) or new DataSyncClient(core).syncWithPeer(...).
 */
import fs from 'node:fs';
import path from 'node:path';
import { PigException } from '@pig/contract';
import type { DataCore } from './core.js';
import type { ManifestRoot, ObjectVersion, PigObjectMeta } from './types.js';

export interface SyncWithPeerOptions {
  namespace: string;
  mode?: 'pull' | 'push' | 'both';
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export interface SyncWithPeerResult {
  namespace: string;
  pulledObjects: number;
  pulledBlobs: number;
  pushedObjects: number;
  conflicts: number;
  authoritativeNodeId: string;
  manifestRoot: ManifestRoot | null;
  conflictObjectIds: string[];
}

export interface SyncObjectPackage {
  namespace: string;
  meta: PigObjectMeta;
  versions: ObjectVersion[];
  blobsBase64?: Record<string, string>;
  authoritativeNodeId?: string;
  baseManifestCommitSeq?: number;
  baseEpoch?: number;
  sourceNodeId?: string;
}

export interface SyncApplyResult {
  namespace: string;
  objectId: string;
  status: 'inserted' | 'fast_forwarded' | 'merged' | 'conflicted' | 'noop' | 'local_ahead';
  conflicted: boolean;
  headVersionId: string;
}

export interface SyncManifestObjectEntry {
  objectId: string;
  headVersionId: string;
  meta: PigObjectMeta;
  versionIds: string[];
}

export interface SyncManifestSummary {
  namespace: string;
  exists: boolean;
  nodeId: string;
  authoritativeNodeId: string;
  epoch: number;
  manifestCommitSeq: number;
  manifestRoot: ManifestRoot | null;
  objects: SyncManifestObjectEntry[];
}

export type SyncHttpHandler = (req: {
  method: string;
  url: string;
  body?: any;
}) => Promise<{ status: number; body: any }>;

const STATUS_BY_CODE: Record<string, number> = {
  PIG_INVALID_ARGUMENT: 400,
  PIG_SCHEMA_MISMATCH: 400,
  PIG_UNAUTHENTICATED: 401,
  PIG_FORBIDDEN: 403,
  PIG_NOT_FOUND: 404,
  PIG_LEASE_LOST: 409,
  PIG_CONFLICT: 409,
  PIG_PRECONDITION_FAILED: 409,
  PIG_RATE_LIMITED: 429,
  PIG_TIMEOUT: 504,
  PIG_CAPABILITY_UNAVAILABLE: 503,
  PIG_PLATFORM_UNSUPPORTED: 501,
};

function statusForCode(code: string): number {
  return STATUS_BY_CODE[code] ?? 500;
}

function normalizeHex(hash: string): string {
  const h = String(hash ?? '').replace(/^sha256:/i, '').toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(h)) {
    throw new PigException('PIG_INVALID_ARGUMENT', `Invalid blob sha256 hash: ${String(hash)}`);
  }
  return h;
}

function versionBlobHex(v: ObjectVersion, carrier?: string): string | null {
  if (typeof v.payloadRef === 'string') {
    const pr = v.payloadRef;
    if (pr.startsWith('sha256:') && /^[0-9a-f]{64}$/i.test(pr.slice(7))) return pr.slice(7).toLowerCase();
    if (/^[0-9a-f]{64}$/.test(pr)) return pr.toLowerCase();
    return null;
  }
  if (carrier !== 'record_set' && typeof v.versionId === 'string' && v.versionId.startsWith('sha256:')) {
    const hex = v.versionId.slice(7).toLowerCase();
    return /^[0-9a-f]{64}$/.test(hex) ? hex : null;
  }
  return null;
}

function getAuthoritativeNodeId(core: DataCore, ns: string): string {
  const row = core.db.raw.prepare('SELECT authoritative_node_id FROM namespaces WHERE ns = ?').get(ns) as
    | { authoritative_node_id?: string }
    | undefined;
  return row?.authoritative_node_id ? String(row.authoritative_node_id) : core.nodeId;
}

function buildManifestSummary(core: DataCore, ns: string): SyncManifestSummary {
  const rows = core.db.raw.prepare('SELECT object_id FROM object_meta WHERE namespace = ? ORDER BY object_id ASC').all(ns) as Array<{
    object_id: string;
  }>;
  const root = core.getManifestRoot(ns);
  const objects: SyncManifestObjectEntry[] = [];
  for (const r of rows) {
    const meta = core.getMeta(ns, r.object_id);
    if (!meta) continue;
    objects.push({
      objectId: meta.objectId,
      headVersionId: meta.headVersionId,
      meta,
      versionIds: core.listVersions(ns, meta.objectId).map((v) => v.versionId),
    });
  }
  return {
    namespace: ns,
    exists: rows.length > 0 || root !== null,
    nodeId: core.nodeId,
    authoritativeNodeId: getAuthoritativeNodeId(core, ns),
    epoch: root?.epoch ?? 1,
    manifestCommitSeq: root?.manifestCommitSeq ?? 0,
    manifestRoot: root,
    objects,
  };
}

/** Build the four /v1/data/sync/* route handlers for mounting by RuntimeHttpServer. */
export function createSyncHttpHandler(dataCore: DataCore): SyncHttpHandler {
  return async (req: { method: string; url: string; body?: any }): Promise<{ status: number; body: any }> => {
    try {
      const method = String(req.method || 'GET').toUpperCase();
      const u = new URL(req.url || '/', 'http://127.0.0.1');
      const pathname = u.pathname.replace(/\/+$/, '') || '/';

      if (pathname === '/v1/data/sync/manifest' && method === 'GET') {
        const ns = u.searchParams.get('ns');
        if (!ns) throw new PigException('PIG_INVALID_ARGUMENT', 'query parameter ns is required');
        return { status: 200, body: buildManifestSummary(dataCore, ns) };
      }

      if (pathname === '/v1/data/sync/object' && method === 'GET') {
        const ns = u.searchParams.get('ns');
        const objectId = u.searchParams.get('objectId');
        if (!ns || !objectId) {
          throw new PigException('PIG_INVALID_ARGUMENT', 'query parameters ns and objectId are required');
        }
        const meta = dataCore.getMeta(ns, objectId);
        if (!meta) throw new PigException('PIG_NOT_FOUND', `Object not found: ${ns}/${objectId}`);
        return {
          status: 200,
          body: {
            namespace: ns,
            nodeId: dataCore.nodeId,
            authoritativeNodeId: getAuthoritativeNodeId(dataCore, ns),
            meta,
            headVersionId: meta.headVersionId,
            versions: dataCore.listVersions(ns, objectId),
          },
        };
      }

      if (pathname === '/v1/data/sync/blob' && method === 'GET') {
        const rawHash = u.searchParams.get('hash');
        if (!rawHash) throw new PigException('PIG_INVALID_ARGUMENT', 'query parameter hash is required');
        const hex = normalizeHex(rawHash);
        const filePath = path.join(dataCore.blobsDir, hex.slice(0, 2), hex);
        if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
          throw new PigException('PIG_NOT_FOUND', `Blob not found in local CAS: sha256:${hex}`);
        }
        const buf = dataCore.getBlobByVersion(`sha256:${hex}`, { allowUnpinned: true });
        return {
          status: 200,
          body: {
            hash: hex,
            sha256: hex,
            sizeBytes: buf.length,
            encoding: 'base64',
            dataBase64: buf.toString('base64'),
          },
        };
      }

      if (pathname === '/v1/data/sync/propose' && method === 'POST') {
        const body = (req.body ?? {}) as Record<string, any>;
        // Raw manifest proposal passthrough onto authority submitProposal.
        if (body.proposal && typeof body.proposal === 'object') {
          const ns = String(body.proposal.namespace ?? body.namespace ?? '');
          const res = dataCore.submitProposal({ ...body.proposal, namespace: ns });
          return {
            status: 200,
            body: { ok: true, namespace: ns, proposalResult: res, manifestRoot: dataCore.getManifestRoot(ns), authoritativeNodeId: getAuthoritativeNodeId(dataCore, ns) },
          };
        }
        const ns = String(body.namespace ?? body.package?.namespace ?? body.packages?.[0]?.namespace ?? '');
        const rawPkgs: any[] = Array.isArray(body.packages)
          ? body.packages
          : body.package
            ? [body.package]
            : body.meta && Array.isArray(body.versions)
              ? [{ namespace: ns, meta: body.meta, versions: body.versions, blobsBase64: body.blobsBase64 }]
              : [];
        if (!ns || rawPkgs.length === 0) {
          throw new PigException('PIG_INVALID_ARGUMENT', 'propose requires namespace and non-empty packages[]');
        }
        const results: SyncApplyResult[] = [];
        for (const p of rawPkgs) {
          const pkgNs = String(p.namespace ?? ns);
          if (pkgNs !== ns) throw new PigException('PIG_INVALID_ARGUMENT', 'Mixed namespaces in one sync proposal batch are not allowed');
          results.push(
            dataCore.applySyncedObject({
              namespace: pkgNs,
              meta: p.meta,
              versions: p.versions ?? [],
              ...(p.blobsBase64 ? { blobsBase64: p.blobsBase64 } : {}),
              ...(p.authoritativeNodeId ? { authoritativeNodeId: p.authoritativeNodeId } : {}),
            }),
          );
        }
        return {
          status: 200,
          body: {
            ok: true,
            namespace: ns,
            results,
            applied: results.filter((r) => r.status !== 'noop' && r.status !== 'local_ahead').length,
            conflicts: results.filter((r) => r.conflicted).map((r) => r.objectId),
            manifestRoot: dataCore.getManifestRoot(ns),
            authoritativeNodeId: getAuthoritativeNodeId(dataCore, ns),
          },
        };
      }

      return {
        status: 404,
        body: { ok: false, error: { code: 'PIG_NOT_FOUND', message: `No sync route for ${method} ${pathname}` } },
      };
    } catch (err) {
      const e = err as { code?: string; message?: string; details?: Record<string, unknown> };
      const code = typeof e?.code === 'string' ? e.code : 'PIG_INTERNAL';
      return {
        status: statusForCode(code),
        body: { ok: false, error: { code, message: e?.message || String(err), ...(e?.details ? { details: e.details } : {}) } },
      };
    }
  };
}

async function fetchWithTimeout(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit | undefined,
  timeoutMs: number,
): Promise<Response> {
  const signal = init?.signal ?? AbortSignal.timeout(Math.max(100, timeoutMs));
  const res = await fetchImpl(url, { ...(init ?? {}), signal });
  if (!res.ok) {
    let code = res.status === 403 ? 'PIG_FORBIDDEN' : res.status === 404 ? 'PIG_NOT_FOUND' : res.status === 409 ? 'PIG_CONFLICT' : 'PIG_UPSTREAM_ERROR';
    let message = `Sync peer HTTP ${res.status} for ${url}`;
    try {
      const j = (await res.json()) as any;
      if (j?.error?.code) code = String(j.error.code);
      if (j?.error?.message) message = String(j.error.message);
    } catch {
      // non-JSON error body — keep HTTP status derived code
    }
    throw new PigException(code, message, { details: { status: res.status, url } });
  }
  return res;
}

export async function runDataSync(
  core: DataCore,
  peerBaseUrl: string,
  opts: SyncWithPeerOptions,
): Promise<SyncWithPeerResult> {
  if (!opts || !opts.namespace || typeof opts.namespace !== 'string') {
    throw new PigException('PIG_INVALID_ARGUMENT', 'syncWithPeer requires opts.namespace');
  }
  if (!peerBaseUrl || typeof peerBaseUrl !== 'string') {
    throw new PigException('PIG_INVALID_ARGUMENT', 'syncWithPeer requires a peerBaseUrl');
  }
  const ns = opts.namespace;
  const base = peerBaseUrl.replace(/\/+$/, '');
  const fetchImpl = opts.fetchImpl ?? fetch;
  const timeoutMs = opts.timeoutMs ?? 30_000;
  const mode = opts.mode ?? 'both';

  let pulledObjects = 0;
  let pulledBlobs = 0;
  let pushedObjects = 0;
  const conflictIds = new Set<string>();
  const fetchRemoteManifest = async (): Promise<SyncManifestSummary> => {
    const res = await fetchWithTimeout(
      fetchImpl,
      `${base}/v1/data/sync/manifest?ns=${encodeURIComponent(ns)}`,
      { method: 'GET' },
      timeoutMs,
    );
    const j = (await res.json()) as SyncManifestSummary;
    return { ...j, objects: Array.isArray(j?.objects) ? j.objects : [] };
  };

  const pullPhase = async (): Promise<SyncManifestSummary> => {
    const remoteManifest = await fetchRemoteManifest();
    for (const entry of remoteManifest.objects) {
      const localMeta = core.getMeta(ns, entry.objectId);
      if (localMeta && localMeta.headVersionId === entry.headVersionId) continue;

      const objUrl = `${base}/v1/data/sync/object?ns=${encodeURIComponent(ns)}&objectId=${encodeURIComponent(entry.objectId)}`;
      const res = await fetchWithTimeout(fetchImpl, objUrl, { method: 'GET' }, timeoutMs);
      const pkg = (await res.json()) as {
        meta: PigObjectMeta;
        versions: ObjectVersion[];
        authoritativeNodeId?: string;
      };

      for (const v of pkg.versions ?? []) {
        const hex = versionBlobHex(v, pkg.meta.carrier);
        if (!hex) continue;
        const localFile = path.join(core.blobsDir, hex.slice(0, 2), hex);
        if (fs.existsSync(localFile)) continue;

        const blobRes = await fetchWithTimeout(
          fetchImpl,
          `${base}/v1/data/sync/blob?hash=${encodeURIComponent(hex)}`,
          { method: 'GET' },
          timeoutMs,
        );
        const ctype = (blobRes.headers as unknown as { get?: (k: string) => string | null })?.get?.('content-type') ?? '';
        let buf: Buffer;
        if (ctype.includes('application/json')) {
          const bj = (await blobRes.json()) as { dataBase64?: string; base64?: string };
          const b64 = bj.dataBase64 ?? bj.base64;
          if (typeof b64 !== 'string') throw new PigException('PIG_UPSTREAM_ERROR', 'Sync blob JSON response missing dataBase64');
          buf = Buffer.from(b64, 'base64');
        } else {
          buf = Buffer.from(await blobRes.arrayBuffer());
        }
        // Verify sha256 before writing into local CAS; mismatch throws PIG_CONFLICT and writes nothing.
        core.importBlob(buf, { expectedHash: hex, namespace: ns, mimeType: pkg.meta.mimeType });
        pulledBlobs++;
      }

      const applied = core.applySyncedObject({
        namespace: ns,
        meta: pkg.meta,
        versions: pkg.versions ?? [],
        ...(pkg.authoritativeNodeId ? { authoritativeNodeId: pkg.authoritativeNodeId } : {}),
      });
      if (applied.status === 'inserted' || applied.status === 'fast_forwarded' || applied.status === 'merged' || applied.status === 'conflicted') {
        pulledObjects++;
      }
      if (applied.conflicted) conflictIds.add(applied.objectId);
    }
    return remoteManifest;
  };

  const pushPhase = async (): Promise<SyncManifestSummary> => {
    const remoteManifest = await fetchRemoteManifest();
    const remoteById = new Map<string, SyncManifestObjectEntry>();
    for (const e of remoteManifest.objects) remoteById.set(e.objectId, e);

    const localRows = core.db.raw
      .prepare('SELECT object_id FROM object_meta WHERE namespace = ? ORDER BY object_id ASC')
      .all(ns) as Array<{ object_id: string }>;

    for (const row of localRows) {
      const meta = core.getMeta(ns, row.object_id);
      if (!meta) continue;
      const re = remoteById.get(meta.objectId);
      const remoteVids = new Set(re?.versionIds ?? []);
      if (re && remoteVids.has(meta.headVersionId)) continue;

      const versions = core.listVersions(ns, meta.objectId);
      const missingVersions = re ? versions.filter((v) => !remoteVids.has(v.versionId)) : versions;
      const blobsBase64: Record<string, string> = {};
      const seenHex = new Set<string>();
      for (const v of missingVersions) {
        const hex = versionBlobHex(v, meta.carrier);
        if (!hex || seenHex.has(hex)) continue;
        seenHex.add(hex);
        try {
          const buf = core.getBlobByVersion(`sha256:${hex}`, { namespace: ns, allowUnpinned: true });
          blobsBase64[hex] = buf.toString('base64');
        } catch {
          // blob body not local — peer can still fetch version metadata; never fabricate bytes
        }
      }

      const pkg: SyncObjectPackage = {
        namespace: ns,
        meta,
        versions,
        ...(Object.keys(blobsBase64).length > 0 ? { blobsBase64 } : {}),
        authoritativeNodeId: getAuthoritativeNodeId(core, ns),
        baseManifestCommitSeq: remoteManifest.manifestCommitSeq,
        baseEpoch: remoteManifest.epoch,
        sourceNodeId: core.nodeId,
      };
      const res = await fetchWithTimeout(
        fetchImpl,
        `${base}/v1/data/sync/propose`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ namespace: ns, packages: [pkg] }),
        },
        timeoutMs,
      );
      const rj = (await res.json()) as { ok?: boolean; results?: SyncApplyResult[]; applied?: number };
      const appliedList = Array.isArray(rj.results) ? rj.results : [];
      if (appliedList.length > 0) {
        for (const r of appliedList) {
          if (r.status !== 'noop' && r.status !== 'local_ahead') pushedObjects++;
          if (r.conflicted) conflictIds.add(r.objectId);
        }
      } else {
        pushedObjects += Number(rj.applied ?? 1);
      }
    }
    return remoteManifest;
  };

  let lastRemoteManifest: SyncManifestSummary | null = null;
  if (mode === 'pull' || mode === 'both') {
    lastRemoteManifest = await pullPhase();
  } else if (mode === 'push') {
    // Non-authority nodes must pull/merge before proposing upstream ("先拉后推").
    const nsAuthority = getAuthoritativeNodeId(core, ns);
    if (core.getManifestRoot(ns) === null || nsAuthority !== core.nodeId) {
      lastRemoteManifest = await pullPhase();
    }
  }

  if (mode === 'push' || mode === 'both') {
    lastRemoteManifest = await pushPhase();
  }

  let localAuthority = getAuthoritativeNodeId(core, ns);
  if (core.getManifestRoot(ns) === null && lastRemoteManifest?.authoritativeNodeId) {
    localAuthority = lastRemoteManifest.authoritativeNodeId;
  }
  const localRoot = core.getManifestRoot(ns);
  return {
    namespace: ns,
    pulledObjects,
    pulledBlobs,
    pushedObjects,
    conflicts: conflictIds.size,
    authoritativeNodeId: localAuthority,
    manifestRoot: localRoot ?? lastRemoteManifest?.manifestRoot ?? null,
    conflictObjectIds: [...conflictIds],
  };
}

export class DataSyncClient {
  constructor(private readonly core: DataCore) {}

  syncWithPeer(peerBaseUrl: string, opts: SyncWithPeerOptions): Promise<SyncWithPeerResult> {
    return runDataSync(this.core, peerBaseUrl, opts);
  }
}
