import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import type { AddressInfo } from 'node:net';
import {
  DataCore,
  createSyncHttpHandler,
  computeManifestRootHash,
  makeFloatingRef,
  makePinnedRef,
} from '@pig/data-core';
import type { DataCoreOptions, PigObjectMeta } from '@pig/data-core';

const cleanups: Array<() => Promise<void> | void> = [];
const tempDirs: string[] = [];

function tmpDir(prefix: string): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(d);
  return d;
}

function makeCore(nodeId: string, extra: DataCoreOptions = {}): DataCore {
  const dir = tmpDir(`w1data-${nodeId}-`);
  const core = new DataCore({ dir, nodeId, ...extra });
  cleanups.push(() => {
    try {
      core.close();
    } catch {
      // ignore
    }
  });
  return core;
}

function captureError(fn: () => unknown): any {
  try {
    fn();
  } catch (e) {
    return e;
  }
  throw new Error('Expected function to throw, but it succeeded');
}

afterEach(async () => {
  while (cleanups.length) {
    try {
      await cleanups.pop()!();
    } catch {
      // ignore
    }
  }
  while (tempDirs.length) {
    try {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    } catch {
      // ignore Windows file lock race
    }
  }
}, 60_000);

async function startHttpServer(
  handlerFn: (req: {
    method: string;
    url: string;
    headers: http.IncomingHttpHeaders;
    body?: any;
  }) => Promise<{ status: number; body: any }>,
): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(Buffer.from(c as Uint8Array));
    const raw = Buffer.concat(chunks).toString('utf8');
    let body: any = undefined;
    if (raw.trim()) {
      try {
        body = JSON.parse(raw);
      } catch {
        body = { raw };
      }
    }
    try {
      const out = await handlerFn({ method: req.method || 'GET', url: req.url || '/', headers: req.headers, body });
      res.writeHead(out.status, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(out.body));
    } catch (err) {
      res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: { code: 'PIG_INTERNAL', message: String((err as Error)?.message || err) } }));
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as AddressInfo).port;
  const close = async () => {
    (server as any).closeAllConnections?.();
    if (!server.listening) return;
    await new Promise<void>((r) => server.close(() => r()));
  };
  cleanups.push(close);
  return { url: `http://127.0.0.1:${port}`, close };
}

function wrapCoreHttp(core: DataCore, transform?: (ctx: { method: string; url: string; status: number; body: any }) => any) {
  const h = createSyncHttpHandler(core);
  return async (req: { method: string; url: string; headers?: http.IncomingHttpHeaders; body?: any }) => {
    const out = await h({ method: req.method, url: req.url, body: req.body, headers: (req.headers as Record<string, unknown>) ?? {} });
    if (transform) {
      const nextBody = transform({ method: req.method, url: req.url, status: out.status, body: out.body });
      return { status: out.status, body: nextBody ?? out.body };
    }
    return out;
  };
}

describe('W1 DataCore 整改：ACL 全链一致、epoch fencing、Meta-first 同步、Placement/Pin/GC、异步向量与冲突检索', () => {
  it('readPrincipals 收紧后非白名单读拒绝；非 write 主体 createObject/newVersion 拒绝；外部 policy.checkAccess 为 AND 否决', () => {
    const core = makeCore('node_acl_core', { defaultPrincipal: 'local-user' });
    core.createNamespace('ns_acl', {
      ownerPrincipalId: 'alice',
      acl: { allowedPrincipals: ['alice', 'bob', 'carol', 'local-user'], writePrincipals: ['alice', 'carol'], publicRead: false },
    });
    const m = core.createObject(
      {
        namespace: 'ns_acl',
        logicalPath: '/secret.md',
        kind: 'note',
        data: 'read-principals-only-secret-token',
        mimeType: 'text/markdown',
        acl: { readPrincipals: ['bob'], writePrincipals: ['alice'] },
      },
      'alice',
    );

    // readPrincipals:['bob'] never falls back to undefined (everyone-readable).
    expect(core.checkAccess('bob', 'ns_acl', m.objectId, 'read')).toBe(true);
    expect(core.checkAccess('carol', 'ns_acl', m.objectId, 'read')).toBe(false);
    expect(core.readObject(makeFloatingRef('ns_acl', m.objectId), { caller: 'bob' }).data!.toString()).toContain('secret');
    const eCarol = captureError(() => core.readObject(makeFloatingRef('ns_acl', m.objectId), { caller: 'carol' }));
    expect(eCarol.code).toBe('PIG_FORBIDDEN');
    // Even caller omitted (defaultPrincipal 'local-user' not in object readPrincipals) is checked against internal ACL.
    const eDefault = captureError(() => core.readObject(makeFloatingRef('ns_acl', m.objectId)));
    expect(eDefault.code).toBe('PIG_FORBIDDEN');

    // Write ACL: bob lacks namespace writePrincipals; carol has namespace writePrincipals but lacks object writePrincipals.
    expect(captureError(() => core.createObject({ namespace: 'ns_acl', logicalPath: '/b.md', kind: 'note', data: 'x' }, 'bob')).code).toBe('PIG_FORBIDDEN');
    expect(captureError(() => core.newVersion(m.objectId, { data: 'bob-write' }, 'bob')).code).toBe('PIG_FORBIDDEN');
    expect(captureError(() => core.newVersion(m.objectId, { data: 'carol-write' }, 'carol')).code).toBe('PIG_FORBIDDEN');
    expect(captureError(() => core.deleteObject(m.objectId, { actor: 'bob' })).code).toBe('PIG_FORBIDDEN');

    // Non-admin setObjectAcl rejected; explicit admin or marked internal allowed.
    expect(captureError(() => core.setObjectAcl(m.objectId, { allowedPrincipals: ['alice', 'bob'] }, { actor: 'carol' })).code).toBe('PIG_FORBIDDEN');
    const updated = core.setObjectAcl(m.objectId, { readPrincipals: ['alice', 'bob'] }, { actor: 'alice' });
    expect(updated.aclOverrideRef).toBeTruthy();
    expect(core.checkAccess('alice', 'ns_acl', m.objectId, 'read')).toBe(true);

    // defaultPrincipal compatibility on namespace without writePrincipals restriction.
    const mCompat = core.createObject({ namespace: 'ns_compat', logicalPath: '/c.md', kind: 'note', data: 'c' }, 'local-user');
    expect(core.newVersion(mCompat.objectId, { data: 'c2' }).versionId).not.toBe(mCompat.headVersionId);

    // External policy.checkAccess acts as AND veto over allowed internal ACL.
    const vetoCore = makeCore('node_policy_veto', {
      defaultPrincipal: 'local-user',
      policy: {
        checkAccess: (p: string, _ns: string, _oid: string | undefined, action: string) => !(p === 'bob' && action === 'read'),
      },
    });
    vetoCore.ensureNamespace('vp', { ownerPrincipalId: 'local-user', allowedPrincipals: ['local-user', 'bob'] });
    const vm = vetoCore.createObject({ namespace: 'vp', logicalPath: '/v.md', kind: 'note', data: 'hello-veto', acl: { allowedPrincipals: ['local-user', 'bob'] } }, 'local-user');
    expect(vetoCore.checkAccess('bob', 'vp', vm.objectId, 'read')).toBe(false);
    expect(captureError(() => vetoCore.readObject(makeFloatingRef('vp', vm.objectId), { caller: 'bob' })).code).toBe('PIG_FORBIDDEN');
    expect(vetoCore.readObject(makeFloatingRef('vp', vm.objectId), { caller: 'local-user' }).data!.toString()).toBe('hello-veto');

    // policy without checkAccess (only async authorize) never skips internal ACL on omitted caller.
    const polOnly = makeCore('node_policy_authz_only', {
      defaultPrincipal: 'local-user',
      policy: { authorize: async () => ({ allowed: true }) },
    });
    const pm = polOnly.createObject({ namespace: 'p_ns', logicalPath: '/p.md', kind: 'note', data: 'private', acl: { allowedPrincipals: ['bob'] } }, 'bob');
    expect(captureError(() => polOnly.readObject(makeFloatingRef('p_ns', pm.objectId))).code).toBe('PIG_FORBIDDEN');
  });

  it('对象收紧 ACL 同步到对端仍生效，同步 /blob 与 /manifest 按 ACL 校验，authorizeSync 与 getAuthHeaders 生效', async () => {
    const coreA = makeCore('node_sync_acl_A', { defaultPrincipal: 'local-user' });
    const coreB = makeCore('node_sync_acl_B', { defaultPrincipal: 'local-user' });
    const ns = 'sync_acl_ns';
    coreA.ensureNamespace(ns, { ownerPrincipalId: 'local-user', allowedPrincipals: ['local-user', 'bob'] });
    coreA.grantNamespaceAccess(ns, 'bob');
    const secret = coreA.createObject(
      {
        namespace: ns,
        logicalPath: '/bob-only.md',
        kind: 'note',
        data: 'bob-only-sync-body-secret',
        mimeType: 'text/plain',
        acl: { readPrincipals: ['bob'] },
      },
      'local-user',
    );
    const blobHex = secret.headVersionId.replace(/^sha256:/, '');

    const handlerA = createSyncHttpHandler(coreA);
    const authHeadersSeenOnServer: Array<string | undefined> = [];
    const srvA = await startHttpServer(async (req) => {
      authHeadersSeenOnServer.push(req.headers['x-pig-test-sig'] as string | undefined);
      return handlerA(req);
    });

    // authorizeSync + requireSyncAuth option on a separate handler enforces explicit caller.
    const strictHandler = createSyncHttpHandler(coreA, {
      requireSyncAuth: true,
      authorizeSync: (caller, _action, _ns) => caller === 'bob' || caller === 'local-user',
    });
    const noPrincipalRes = await strictHandler({ method: 'GET', url: `/v1/data/sync/manifest?ns=${ns}` });
    expect(noPrincipalRes.status).toBe(401);
    const malloryObj = await strictHandler({ method: 'GET', url: `/v1/data/sync/object?ns=${ns}&objectId=${secret.objectId}`, body: { principal: 'mallory' } });
    expect(malloryObj.status).toBe(403);

    // Sync /blob directly without authorized caller -> 403 (never bypass via allowUnpinned); with bob -> 200.
    const blobAnon = await handlerA({ method: 'GET', url: `/v1/data/sync/blob?hash=${blobHex}&ns=${ns}&objectId=${secret.objectId}` });
    expect(blobAnon.status).toBe(403);
    const blobBob = await handlerA({ method: 'GET', url: `/v1/data/sync/blob?hash=${blobHex}&ns=${ns}&objectId=${secret.objectId}&principal=bob` });
    expect(blobBob.status).toBe(200);
    const manifestMallory = await handlerA({ method: 'GET', url: `/v1/data/sync/manifest?ns=${ns}&principal=mallory` });
    expect(manifestMallory.status).toBe(403);

    // Pull as principal bob via HTTP; getAuthHeaders adds outbound header seen by server.
    const res = await coreB.syncWithPeer(srvA.url, {
      namespace: ns,
      mode: 'pull',
      principal: 'bob',
      getAuthHeaders: (method, urlPath) => ({ 'x-pig-test-sig': `${method}:${urlPath.split('?')[0]}:signed` }),
    });
    expect(res.pulledObjects).toBe(1);
    expect(authHeadersSeenOnServer.length).toBeGreaterThan(0);
    expect(authHeadersSeenOnServer.every((h) => typeof h === 'string' && h.endsWith(':signed'))).toBe(true);

    // Synced ACL applied on B (aclOverrideRef kept, object_aux spec applied, not deleted).
    const metaB = coreB.getMeta(ns, secret.objectId)!;
    expect(metaB.aclOverrideRef).toBeTruthy();
    expect(coreB.getObjectAclSpec(ns, secret.objectId)).toMatchObject({ readPrincipals: ['bob'] });
    expect(coreB.readObject(makeFloatingRef(ns, secret.objectId), { caller: 'bob' }).data!.toString()).toBe('bob-only-sync-body-secret');
    expect(captureError(() => coreB.readObject(makeFloatingRef(ns, secret.objectId), { caller: 'local-user' })).code).toBe('PIG_FORBIDDEN');
    expect(captureError(() => coreB.readObject(makeFloatingRef(ns, secret.objectId), { caller: 'stranger' })).code).toBe('PIG_FORBIDDEN');
  });

  it('低 epoch push 在 applySyncedObject 与 HTTP /propose 均被拒绝（fencing）', async () => {
    const coreA = makeCore('node_epoch_A');
    const ns = 'epoch_ns';
    coreA.ensureNamespace(ns, { ownerPrincipalId: 'local-user' });
    const m = coreA.createObject({ namespace: ns, logicalPath: '/doc.md', kind: 'note', data: 'v1', mimeType: 'text/plain' }, 'local-user');
    // Advance epoch to 2 on A while keeping A as authority.
    coreA.transferAuthority({ namespace: ns, newAuthorityNodeId: coreA.nodeId, approve: true, caller: 'local-user' });
    expect(coreA.getNamespaceEpochInfo(ns).epoch).toBe(2);

    const staleMeta: PigObjectMeta = { ...m, headVersionId: m.headVersionId };
    const v1 = coreA.getVersion(ns, m.objectId, m.headVersionId)!;
    expect(
      captureError(() =>
        coreA.applySyncedObject({
          namespace: ns,
          meta: staleMeta,
          versions: [v1],
          baseEpoch: 1,
          baseManifestCommitSeq: 1,
        }),
      ).code,
    ).toBe('PIG_PRECONDITION_FAILED');

    const h = createSyncHttpHandler(coreA);
    const srv = await startHttpServer(async (req) => h(req));
    const res = await fetch(`${srv.url}/v1/data/sync/propose`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        namespace: ns,
        principal: 'local-user',
        baseEpoch: 1,
        packages: [
          {
            namespace: ns,
            meta: { ...staleMeta, headVersionId: 'sha256:' + '1'.repeat(64) },
            versions: [],
            baseEpoch: 1,
          },
        ],
      }),
    });
    expect(res.status).toBe(409);
    const j = (await res.json()) as any;
    expect(j.error.code).toBe('PIG_PRECONDITION_FAILED');
    expect(j.error.details?.reason).toBe('stale_epoch');
  });

  it('transferAuthority 验签证书 Ed25519、拒绝任意字符串 certSignature、检查目标追平并填 signedByUserGrant', () => {
    const core = makeCore('node_transfer_auth');
    core.ensureNamespace('tns', { ownerPrincipalId: 'local-user' });
    core.createObject({ namespace: 'tns', logicalPath: '/a.md', kind: 'note', data: 'a' }, 'local-user');

    expect(captureError(() => core.transferAuthority({ namespace: 'tns', newAuthorityNodeId: 'node_B', approve: true, certSignature: 'forged-random-string' })).code).toBe('PIG_FORBIDDEN');

    // Target lagging baseManifestCommitSeq rejected unless force=true with recorded warning.
    const curSeq = core.getNamespaceEpochInfo('tns').manifestCommitSeq;
    const lagErr = captureError(() =>
      core.transferAuthority({ namespace: 'tns', newAuthorityNodeId: 'node_B', approve: true, targetManifestCommitSeq: curSeq - 1 }),
    );
    expect(lagErr.code).toBe('PIG_PRECONDITION_FAILED');

    const cert = core.transferAuthority({
      namespace: 'tns',
      newAuthorityNodeId: 'node_B',
      approve: true,
      targetManifestCommitSeq: curSeq - 1,
      force: true,
      caller: 'local-user',
      signedByUserGrant: 'user-grant-42',
    });
    expect(cert.signedByUserGrant).toBe('user-grant-42');
    expect(cert.newEpoch).toBe(2);
    expect(cert.warning).toContain('target_seq_lagging');
    expect(core.verifyAuthorityCert(cert)).toBe(true);
    expect(core.getAuthorityCert('tns')?.newAuthorityNodeId).toBe('node_B');
    // Local node demoted from authority: subsequent write queues into pending_changes without advancing canonical seq.
    const seqAfter = core.getNamespaceEpochInfo('tns').manifestCommitSeq;
    const localM = core.createObject({ namespace: 'tns', logicalPath: '/offline-branch.md', kind: 'note', data: 'branch-data' });
    expect(core.getMeta('tns', localM.objectId)!.objectId).toBe(localM.objectId);
    expect(core.readObject(makeFloatingRef('tns', localM.objectId)).data!.toString()).toBe('branch-data');
    expect(core.getNamespaceEpochInfo('tns').manifestCommitSeq).toBe(seqAfter);
    const pend = core.listPendingChanges('tns').filter((p) => p.status === 'pending');
    expect(pend.length).toBeGreaterThanOrEqual(1);
  });

  it('非权威节点离线写走 pending_changes 分支队列（canonical seq 不推进），恢复权威后重放合并', () => {
    const core = makeCore('node_pending_local');
    core.ensureNamespace('qns', { ownerPrincipalId: 'local-user', authoritativeNodeId: 'node_master_other' });
    const m0 = core.createObject({ namespace: 'qns', logicalPath: '/base.md', kind: 'note', data: 'base' }, 'local-user');
    // createObject on non-authority also queues and leaves canonical seq at 0.
    expect(core.getNamespaceEpochInfo('qns').manifestCommitSeq).toBe(0);
    expect(m0.objectId).toBeTruthy();

    core.ensureNamespace('qns2', { ownerPrincipalId: 'local-user' });
    core.setKv('dummy', 1);
    // Explicit authoritative namespace other than local on existing namespace with a canonical root.
    const ns3 = 'qns3';
    core.ensureNamespace(ns3, { ownerPrincipalId: 'local-user' });
    core.createObject({ namespace: ns3, logicalPath: '/canon.md', kind: 'note', data: 'canon' }, 'local-user');
    const canonSeq = core.getNamespaceEpochInfo(ns3).manifestCommitSeq;
    core.db.raw.prepare('UPDATE namespaces SET authoritative_node_id = ? WHERE ns = ?').run('node_master_other', ns3);

    const bObj = core.createObject({ namespace: ns3, logicalPath: '/branch-local.md', kind: 'note', data: 'local-branch-body' }, 'local-user');
    expect(core.readObject(makeFloatingRef(ns3, bObj.objectId)).data!.toString()).toBe('local-branch-body');
    expect(core.getNamespaceEpochInfo(ns3).manifestCommitSeq).toBe(canonSeq);
    expect(core.listPendingChanges(ns3).some((p) => p.status === 'pending' && p.proposal.objectId === bObj.objectId)).toBe(true);

    // Promote local node back to authority -> replay pending merges into canonical manifest & marks merged.
    core.db.raw.prepare('UPDATE namespaces SET authoritative_node_id = ? WHERE ns = ?').run(core.nodeId, ns3);
    const rep = core.replayPendingChanges({ namespace: ns3 });
    expect(rep.mergedIds.length).toBeGreaterThanOrEqual(1);
    expect(core.getNamespaceEpochInfo(ns3).manifestCommitSeq).toBeGreaterThan(canonSeq);
    expect(core.listPendingChanges(ns3).every((p) => p.status !== 'pending')).toBe(true);
  });

  it('Meta-first：blob 拉取完成前元数据与版本 DAG 已可见，默认只拉 head blob 不拉全部历史，blob 失败保留元数据', async () => {
    const coreA = makeCore('node_mf_A');
    const ns = 'mf_ns';
    const mHist = coreA.createObject({ namespace: ns, logicalPath: '/hist.md', kind: 'note', data: 'version-one-hist-token', mimeType: 'text/markdown' }, 'local-user');
    const v1Vid = mHist.headVersionId;
    const v1Hex = v1Vid.replace(/^sha256:/, '');
    const v2 = coreA.newVersion(mHist.objectId, { data: 'version-two-head-body-token', message: 'v2' }, 'local-user');
    const v2Hex = v2.versionId.replace(/^sha256:/, '');
    void mHist;

    // Wrapper gates head blob response until we release it (simulating slow 10GB body transfer).
    let releaseBlob!: () => void;
    const blobGate = new Promise<void>((r) => {
      releaseBlob = r;
    });
    const requestedHashes: string[] = [];
    const hA = createSyncHttpHandler(coreA);
    const gated = async (req: { method: string; url: string; headers?: http.IncomingHttpHeaders; body?: any }) => {
      const u = new URL(req.url, 'http://127.0.0.1');
      if (req.method === 'GET' && u.pathname === '/v1/data/sync/blob') {
        const h = u.searchParams.get('hash') ?? '';
        requestedHashes.push(h);
        if (h === v2Hex) await blobGate;
      }
      return hA(req);
    };
    const srv = await startHttpServer(gated);

    const coreB = makeCore('node_mf_B');
    const syncPromise = coreB.syncWithPeer(srv.url, { namespace: ns, mode: 'pull' });
    // Wait until meta-first phase staged objects and blob request started.
    let metaVisibleBeforeBlob = false;
    for (let i = 0; i < 50; i++) {
      await new Promise((r) => setTimeout(r, 20));
      if (coreB.getMeta(ns, mHist.objectId) && requestedHashes.includes(v2Hex)) {
        metaVisibleBeforeBlob = true;
        break;
      }
    }
    expect(metaVisibleBeforeBlob).toBe(true);
    const metaBefore = coreB.getMeta(ns, mHist.objectId)!;
    expect(metaBefore.headVersionId).toBe(v2.versionId);
    expect(coreB.getVersion(ns, mHist.objectId, v1Vid)).not.toBeNull(); // version DAG landed before blob body
    releaseBlob();
    const res = await syncPromise;
    expect(res.pulledBlobs).toBe(1);
    expect(coreB.readObject(makeFloatingRef(ns, mHist.objectId)).data!.toString()).toBe('version-two-head-body-token');
    // Historical v1 blob was NOT downloaded by default.
    expect(requestedHashes).not.toContain(v1Hex);
    expect(fs.existsSync(path.join(coreB.blobsDir, v1Hex.slice(0, 2), v1Hex))).toBe(false);

    // Transient blob failure (HTTP 503 / PIG_UPSTREAM_ERROR): metadata stays visible, sync does not crash, pendingBlobs reported.
    const srvFail = await startHttpServer(async (req) => {
      const u = new URL(req.url, 'http://127.0.0.1');
      if (u.pathname === '/v1/data/sync/blob') {
        return { status: 503, body: { ok: false, error: { code: 'PIG_CAPABILITY_UNAVAILABLE', message: 'blob temporarily offline' } } };
      }
      return hA(req);
    });
    const coreC = makeCore('node_mf_C');
    const resC = await coreC.syncWithPeer(srvFail.url, { namespace: ns, mode: 'pull' });
    expect(coreC.getMeta(ns, mHist.objectId)).not.toBeNull();
    expect(coreC.getMeta(ns, mHist.objectId)!.headVersionId).toBe(v2.versionId);
    expect(resC.pendingBlobs?.length).toBeGreaterThanOrEqual(1);
    expect(captureError(() => coreC.readObject(makeFloatingRef(ns, mHist.objectId))).code).toBe('PIG_CAPABILITY_UNAVAILABLE');
    void v2Hex;

    // includeHistoryBlobs:true pulls historical blobs too.
    const coreD = makeCore('node_mf_D');
    await coreD.syncWithPeer(srv.url, { namespace: ns, mode: 'pull', includeHistoryBlobs: true });
    expect(coreD.getBlobByVersion(v1Vid).toString()).toBe('version-one-hist-token');
  }, 60_000);

  it('远端 ManifestRoot 签名、rootHash 或 bucketHashes/桶内容篡改均被拒绝', async () => {
    const coreA = makeCore('node_tamper_A');
    const ns = 'tamper_manifest_ns';
    coreA.createObject({ namespace: ns, logicalPath: '/doc1.md', kind: 'note', data: 'doc1-body', mimeType: 'text/markdown' }, 'local-user');

    const makeTamperedSrv = async (mutate: (body: any) => void) =>
      startHttpServer(
        wrapCoreHttp(coreA, ({ url, body }) => {
          if (url.includes('/v1/data/sync/manifest') && body?.manifestRoot) {
            const copy = JSON.parse(JSON.stringify(body));
            mutate(copy);
            return copy;
          }
          return undefined;
        }),
      );

    // 1. bucketHashes mutated -> rootHash JCS mismatch.
    const srv1 = await makeTamperedSrv((b) => {
      b.manifestRoot.bucketHashes[3] = 'sha256:' + 'f'.repeat(64);
    });
    const b1 = makeCore('node_tamper_b1');
    await expect(b1.syncWithPeer(srv1.url, { namespace: ns, mode: 'pull' })).rejects.toMatchObject({ code: 'PIG_CONFLICT' });
    expect(Number((b1.db.raw.prepare('SELECT COUNT(*) AS c FROM object_meta WHERE namespace = ?').get(ns) as { c: number }).c)).toBe(0);

    // 2. Object entry tampered while manifestRoot untouched -> bucket hash mismatch.
    const srv2 = await makeTamperedSrv((b) => {
      b.objects[0].meta.tags = ['evil-tampered-tag'];
    });
    const b2 = makeCore('node_tamper_b2');
    let err2: any;
    try {
      await b2.syncWithPeer(srv2.url, { namespace: ns, mode: 'pull' });
    } catch (e) {
      err2 = e;
    }
    expect(err2?.code).toBe('PIG_CONFLICT');
    expect(err2?.details?.reason).toBe('bucket_hash_mismatch');
    expect(Number((b2.db.raw.prepare('SELECT COUNT(*) AS c FROM object_meta WHERE namespace = ?').get(ns) as { c: number }).c)).toBe(0);

    // 3. Recompute rootHash over forged bucketHashes but keep old signature -> signature invalid.
    const srv3 = await makeTamperedSrv((b) => {
      b.manifestRoot.bucketHashes[0] = 'sha256:' + 'a'.repeat(64);
      b.manifestRoot.rootHash = computeManifestRootHash(b.manifestRoot);
    });
    const b3 = makeCore('node_tamper_b3');
    await expect(b3.syncWithPeer(srv3.url, { namespace: ns, mode: 'pull' })).rejects.toMatchObject({
      code: 'PIG_CONFLICT',
      details: expect.objectContaining({ reason: 'manifest_signature_invalid' }),
    });
  });

  it('Pinned @v<hash16> 简写引用解析为完整 sha256 版本并受 retention/GC 保护，pinRetain:false 可关闭', () => {
    const core = makeCore('node_pin_ret');
    const m = core.createObject({ namespace: 'pns', logicalPath: '/pinned-target.txt', kind: 'note', data: 'old-pinned-v1-content', mimeType: 'text/plain' }, 'local-user');
    const v1 = m.headVersionId;
    const v1Hex = v1.replace(/^sha256:/, '');
    const short16 = v1Hex.slice(0, 16);
    core.newVersion(m.objectId, { data: 'new-head-v2-content' }, 'local-user');

    // Source note links via shorthand @v<hash16>.
    const src = core.createObject(
      { namespace: 'pns', logicalPath: '/source.md', kind: 'note', data: `引用 ${makePinnedRef('pns', m.objectId, `v${short16}`)}`, mimeType: 'text/markdown' },
      'local-user',
    );
    void src;
    // Ensure backlink row status ok + active source (created via text extraction above).
    const bl = core.db.raw.prepare("SELECT * FROM backlinks WHERE to_ref LIKE ?").all(`%${short16}%`) as Array<Record<string, unknown>>;
    expect(bl.length).toBeGreaterThan(0);
    expect(bl[0].ref_kind).toBe('pinned');

    // Age v1 and give it a verified remote persistent replica + local cache role so only pin retention protects it.
    const past = new Date(Date.now() - 45 * 24 * 3600 * 1000).toISOString();
    core.db.raw.prepare('UPDATE placement SET updated_at = ? WHERE version_id = ?').run(past, v1);
    core.db.raw.prepare("UPDATE placement SET role = 'cache' WHERE version_id = ? AND node_id = ?").run(v1, core.nodeId);
    core.setPlacement({ namespace: 'pns', versionId: v1, nodeId: 'remote_persist_1', role: 'replica', state: 'complete' });
    const vRows = core.db.raw.prepare('SELECT version_json FROM object_versions WHERE version_id = ?').all(v1) as Array<{ version_json: string }>;
    for (const r of vRows) {
      const j = JSON.parse(r.version_json);
      j.createdAt = past;
      core.db.raw.prepare('UPDATE object_versions SET version_json = ? WHERE version_id = ?').run(JSON.stringify(j), v1);
    }

    const retained = core.getRetainedVersionIds();
    expect(retained).toContain(v1); // full sha256:<64hex>, not the 16-char shorthand
    expect(retained).not.toContain(short16);
    expect(core.getRetainedVersionIds(undefined, { pinRetain: false })).not.toContain(v1);

    const report = core.runSafeGC({ retentionDaysDefault: 30 });
    expect(report.deletedVersions).not.toContain(v1);
    expect(report.keptReasons[v1]).toContain('pinned_or_retained');
    expect(core.getBlobByVersion(v1).toString()).toBe('old-pinned-v1-content');
  });

  it('conflicted 对象默认不在普通搜索泄露，includeConflicted 显式带警告，newVersion 解决后恢复 clean', () => {
    const core = makeCore('node_conf_search');
    const base = core.createObject(
      { namespace: 'cns', logicalPath: '/doc.md', kind: 'note', data: '共同开头\n量子引力暗号词\n共同结尾\n', mimeType: 'text/markdown' },
      'local-user',
    );
    const baseVid = base.headVersionId;
    const ours = core.newVersion(base.objectId, { data: 'OURS分支量子引力暗号词\n第二行\n', parentVersionIds: [baseVid] });
    const theirs = core.newVersion(base.objectId, { data: 'THEIRS分支量子引力暗号词\n第二行\n', parentVersionIds: [baseVid] });
    const merged = core.mergeObject(base.objectId, ours.versionId, theirs.versionId);
    expect(merged.conflictStatus).toBe('conflicted');

    // Rebuild index too: real-time filter still protects normal search.
    core.rebuildIndex();
    const normalHits = core.search({ namespace: 'cns', query: '量子引力暗号词' });
    expect(normalHits.every((h) => h.objectId !== base.objectId)).toBe(true);

    const incHits = core.search({ namespace: 'cns', query: '量子引力暗号词', includeConflicted: true });
    const incHit = incHits.find((h) => h.objectId === base.objectId);
    expect(incHit).toBeTruthy();
    expect(incHit!.conflict).toBe(true);
    expect(incHit!.conflictWarning).toBeTruthy();

    // Human resolves conflict with explicit resolveConflict + clean content -> clean & searchable again.
    const resolvedV = core.newVersion(base.objectId, { data: '已裁决正文：量子引力暗号词 统一为一致结论', resolveConflict: true });
    void resolvedV;
    expect(core.getMeta('cns', base.objectId)!.conflictStatus).toBe('clean');
    const afterHits = core.search({ namespace: 'cns', query: '统一为一致结论' });
    expect(afterHits.some((h) => h.objectId === base.objectId)).toBe(true);
    expect(core.readObject(makeFloatingRef('cns', base.objectId)).conflictWarning).toBeUndefined();
  });

  it('异步 embed Promise 通过 flushPendingEmbeddings 落向量表后可向量检索，无向量行安全回退', async () => {
    const embedDelay = async (texts: string[], _modelId?: string): Promise<number[][]> => {
      await new Promise((r) => setTimeout(r, 25));
      return texts.map((t) => (t.includes('紫罗兰向量暗号') ? [1, 0, 0] : [0, 1, 0]));
    };
    const core = makeCore('node_async_embed', { embed: embedDelay, embeddingModelId: 'bge-test-model' });
    const m = core.createObject({ namespace: 'ens', logicalPath: '/vec.md', kind: 'note', data: '紫罗兰向量暗号正文内容', mimeType: 'text/plain' }, 'local-user');
    await core.flushPendingEmbeddings();

    // Verify vector rows physically persisted in model-isolated SQLite table of the active index DB.
    const dbFile = path.join(core.dir, 'search-index', 'ens', `index_${core.activeIndexEpoch}.db`);
    const rawIdx = new DatabaseSync(dbFile, { readOnly: true });
    try {
      const tbl = rawIdx.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'embeddings_%'").get() as { name: string } | undefined;
      expect(tbl?.name).toBeTruthy();
      const cnt = rawIdx.prepare(`SELECT COUNT(*) AS c FROM ${tbl!.name}`).get() as { c: number };
      expect(Number(cnt.c)).toBeGreaterThanOrEqual(1);
    } finally {
      rawIdx.close();
    }

    const vecHits = core.search({ namespace: 'ens', query: '紫罗兰向量暗号', embedding: [1, 0, 0], embeddingModelId: 'bge-test-model' });
    expect(vecHits.some((h) => h.objectId === m.objectId)).toBe(true);

    // Model with zero vector rows safely falls back without error.
    const fallbackHits = core.search({ namespace: 'ens', query: '紫罗兰向量暗号', embedding: [0, 1, 0], embeddingModelId: 'nonexistent-model-id' });
    expect(fallbackHits.some((h) => h.objectId === m.objectId)).toBe(true);
  });

  it('Placement defaultRole/pinForOfflineTasks 生效、远端 placement 同步、corrupt 隔离与副本修复、recordResolver 注入', async () => {
    const core = makeCore('node_place_rep');
    const ns = 'p_place_ns';
    core.ensureNamespace(ns, {
      ownerPrincipalId: 'local-user',
      defaultPolicy: { defaultRole: 'cache', replicaCount: 3, pinForOfflineTasks: true },
    });
    expect(core.resolveStoragePolicy(ns, '/a/b.md').defaultRole).toBe('cache');
    core.setDirectoryPolicy(ns, '/archive/', { defaultRole: 'replica' });
    expect(core.resolveStoragePolicy(ns, '/archive/old.zip').defaultRole).toBe('replica');
    expect(core.resolveStoragePolicy(ns, '/archive/old.zip', { defaultRole: 'primary' }).defaultRole).toBe('primary');

    const m = core.createObject({ namespace: ns, logicalPath: '/c1.bin', kind: 'dataset', data: 'placement-payload-bytes', mimeType: 'application/octet-stream' }, 'local-user');
    const vid = m.headVersionId;
    const hex = vid.replace(/^sha256:/, '');
    const localPl = core.db.raw.prepare('SELECT role, state FROM placement WHERE namespace = ? AND version_id = ? AND node_id = ?').get(ns, vid, core.nodeId) as any;
    expect(localPl.role).toBe('cache'); // defaultRole 'cache' honored, not hardcoded 'primary'
    expect(core.isPinned(vid)).toBe(true); // pinForOfflineTasks auto-pin

    // Remote placement rows written for remote nodeId via applySyncedObject.
    core.applySyncedObject({
      namespace: ns,
      meta: m,
      versions: [core.getVersion(ns, m.objectId, vid)!],
      placements: [{ versionId: vid, nodeId: 'remote_holder_node_9', role: 'replica', state: 'complete' }],
    });
    const remotePl = core.db.raw.prepare('SELECT role, state FROM placement WHERE namespace = ? AND version_id = ? AND node_id = ?').get(ns, vid, 'remote_holder_node_9') as any;
    expect(remotePl).toMatchObject({ role: 'replica', state: 'complete' });

    // Corrupt local blob -> marked corrupt + quarantined; async repairBlob restores from healthy replica.
    const blobPath = path.join(core.blobsDir, hex.slice(0, 2), hex);
    fs.writeFileSync(blobPath, Buffer.from('CORRUPTED-BYTES-WRONG'));
    const err = captureError(() => core.getBlobByVersion(vid, { namespace: ns }));
    expect(err.code).toBe('PIG_CONFLICT');
    expect(core.db.raw.prepare('SELECT state FROM placement WHERE version_id = ? AND node_id = ?').get(vid, core.nodeId)).toMatchObject({ state: 'corrupt' });

    const restored = await core.repairBlob(vid, {
      namespace: ns,
      fetchReplicaBlob: async () => Buffer.from('placement-payload-bytes'),
    });
    expect(restored.toString()).toBe('placement-payload-bytes');
    expect(core.getBlobByVersion(vid, { namespace: ns }).toString()).toBe('placement-payload-bytes');
    expect(core.db.raw.prepare('SELECT state FROM placement WHERE version_id = ? AND node_id = ?').get(vid, core.nodeId)).toMatchObject({ state: 'complete' });

    // recordResolver default injection for record_set readObject.
    const recCore = makeCore('node_rec_res', {
      recordResolver: (p) => ({ domainBody: `resolved:${p.recordKey}`, rev: p.rev }),
    });
    const rm = recCore.createObject(
      { namespace: 'memories', logicalPath: 'memory/rec1', kind: 'structured_record', carrier: 'record_set', payload: { recordTable: 'memory_items', recordKey: 'rec1', rev: 1 } },
      'local-user',
    );
    const rr = recCore.readObject(makeFloatingRef('memories', rm.objectId), { caller: 'local-user' });
    expect(rr.record).toMatchObject({ domainBody: 'resolved:rec1', rev: 1 });
  });

  it('收到更高 epoch ManifestRoot 时本地降级、未发分支转入 pending_changes 而非双头推进；GC 不把 unverified/离线副本当持久副本', async () => {
    const coreA = makeCore('node_old_auth_A');
    const coreB = makeCore('node_new_auth_B');
    const ns = 'split_ns';
    coreA.ensureNamespace(ns, { ownerPrincipalId: 'local-user' });
    const base = coreA.createObject({ namespace: ns, logicalPath: '/base.md', kind: 'note', data: 'base-line-1\n', mimeType: 'text/markdown' }, 'local-user');
    // Give B same namespace & base via pull first.
    const hA = createSyncHttpHandler(coreA);
    const srvA = await startHttpServer(async (req) => hA(req));
    await coreB.syncWithPeer(srvA.url, { namespace: ns, mode: 'pull' });

    // B goes offline and writes a local branch (queues pending_changes, canonical seq on B unchanged).
    const seqOnBBefore = coreB.getNamespaceEpochInfo(ns).manifestCommitSeq;
    const bBranch = coreB.newVersion(base.objectId, { data: 'base-line-1\nB-offline-branch-line\n', parentVersionIds: [base.headVersionId] }, 'local-user');
    expect(coreB.getNamespaceEpochInfo(ns).manifestCommitSeq).toBe(seqOnBBefore);
    expect(coreB.getMeta(ns, base.objectId)!.headVersionId).toBe(bBranch.versionId);

    // Meanwhile authority transfers on A to coreB? To trigger HIGHER epoch on B from remote C/new root, bump A epoch & authority on B via direct applyHigherEpochAuthority path.
    // Build a higher-epoch ManifestRoot signed by coreC (new authority node_C_epoch2).
    const coreC = makeCore('node_c_epoch2');
    coreC.ensureNamespace(ns, { ownerPrincipalId: 'local-user' });
    coreC.db.raw.prepare('UPDATE namespaces SET epoch = ?, authoritative_node_id = ? WHERE ns = ?').run(5, coreC.nodeId, ns);
    coreC.createObject({ namespace: ns, logicalPath: '/c-base.md', kind: 'note', data: 'canonical-at-epoch-5', mimeType: 'text/markdown' }, 'local-user');
    const rootC = coreC.getManifestRoot(ns)!;
    expect(rootC.epoch).toBe(5);
    // Local B at epoch 1 had an extra local-authored head (base.objectId head bBranch) -> applyHigherEpochAuthority demotes & queues it.
    const res = coreB.applyHigherEpochAuthority({
      namespace: ns,
      epoch: 5,
      authoritativeNodeId: coreC.nodeId,
      manifestRoot: rootC,
      publicKeyPem: coreC.getPublicKeyPem(),
      remoteHeads: {},
    });
    expect(res.epoch).toBe(5);
    expect(res.authoritativeNodeId).toBe(coreC.nodeId);
    expect(coreB.getNamespaceEpochInfo(ns).epoch).toBe(5);
    expect(coreB.getNamespaceEpochInfo(ns).authoritativeNodeId).toBe(coreC.nodeId);
    expect(coreB.getManifestRoot(ns)!.epoch).toBe(5);
    const pendingLocal = coreB.listPendingChanges(ns).filter((p) => p.status === 'pending');
    expect(pendingLocal.some((p) => p.proposal.localHeadVersionId === bBranch.versionId)).toBe(true);
    // Local placement roles demoted to replica (no longer primary authority placement).
    const roles = coreB.db.raw.prepare("SELECT DISTINCT role FROM placement WHERE namespace = ? AND node_id = ? AND role = 'primary'").all(ns, coreB.nodeId) as Array<{ role: string }>;
    expect(roles.length).toBe(0);

    // GC protection: unique local original with ONLY an unverified/offline remote replica is NOT deleted.
    const mU = coreB.createObject({ namespace: 'gc_unverified_ns', logicalPath: '/u.bin', kind: 'dataset', data: 'unique-unverified-remote-body' }, 'local-user');
    const uVid = mU.headVersionId;
    coreB.db.raw.prepare("UPDATE placement SET role = 'cache' WHERE version_id = ? AND node_id = ?").run(uVid, coreB.nodeId);
    coreB.db.raw.prepare("INSERT OR REPLACE INTO placement(namespace, version_id, node_id, role, state, updated_at) VALUES (?, ?, ?, 'replica', 'unverified', ?)")
      .run('gc_unverified_ns', uVid, 'remote_unverified_node', new Date(Date.now() - 90 * 24 * 3600 * 1000).toISOString());
    const past = new Date(Date.now() - 45 * 24 * 3600 * 1000).toISOString();
    coreB.db.raw.prepare('UPDATE placement SET updated_at = ? WHERE version_id = ?').run(past, uVid);
    const uv = coreB.getVersion('gc_unverified_ns', mU.objectId, uVid)!;
    coreB.db.raw.prepare('UPDATE object_versions SET version_json = ? WHERE version_id = ?').run(JSON.stringify({ ...uv, createdAt: past }), uVid);
    // Also an offline node with state complete is excluded via node_online_status.
    const mOff = coreB.createObject({ namespace: 'gc_unverified_ns', logicalPath: '/off.bin', kind: 'dataset', data: 'unique-offline-remote-body' }, 'local-user');
    const oVid = mOff.headVersionId;
    coreB.db.raw.prepare("UPDATE placement SET role = 'cache' WHERE version_id = ? AND node_id = ?").run(oVid, coreB.nodeId);
    coreB.setPlacement({ namespace: 'gc_unverified_ns', versionId: oVid, nodeId: 'remote_offline_node', role: 'replica', state: 'complete' });
    coreB.setNodeOnlineStatus('remote_offline_node', 'offline');
    coreB.db.raw.prepare('UPDATE placement SET updated_at = ? WHERE version_id = ?').run(past, oVid);
    const ov = coreB.getVersion('gc_unverified_ns', mOff.objectId, oVid)!;
    coreB.db.raw.prepare('UPDATE object_versions SET version_json = ? WHERE version_id = ?').run(JSON.stringify({ ...ov, createdAt: past }), oVid);
    // Remove pin that pinForOfflineTasks isn't set here (default ns has no pin) — verify GC keeps both.
    coreB.unpin({ versionId: uVid });
    coreB.unpin({ versionId: oVid });
    const gcRep = coreB.runSafeGC({ retentionDaysDefault: 30 });
    expect(gcRep.deletedVersions).not.toContain(uVid);
    expect(gcRep.deletedVersions).not.toContain(oVid);
    expect(gcRep.keptReasons[uVid]).toContain('unique_local_original_no_persistent_replica');
  });

  it('getAuthHeaders 兼容 Wave 2 signRequestHeaders 约定（pathname 与精确 bodyObj）', async () => {
    const { signRequestHeaders } = await import('../packages/runtime/src/node-transport-auth.js');
    const kp = (await import('node:crypto')).generateKeyPairSync('ed25519');
    const privateKeyPem = kp.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const publicKeyPem = kp.publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const fakeRemote = { nodeId: 'node_signer_w2', privateKeyPem, publicKeyPem };

    const coreA = makeCore('node_sign_srv_A');
    coreA.createObject({ namespace: 'sign_ns', logicalPath: '/s.md', kind: 'note', data: 'signed-body', mimeType: 'text/plain' }, 'local-user');
    const hA = createSyncHttpHandler(coreA);

    // Simulate http-server.ts style verification: pathname (no query) + rawBody string.
    const srv = await startHttpServer(async (req) => {
      const u = new URL(req.url, 'http://127.0.0.1');
      const rawBody = req.body === undefined ? '' : JSON.stringify(req.body);
      const hdrs = req.headers as Record<string, any>;
      const nodeId = hdrs['x-pig-node'];
      const ts = hdrs['x-pig-ts'];
      const nonce = hdrs['x-pig-nonce'];
      const sig = hdrs['x-pig-sig'];
      const bodyHash = cryptoSha256(rawBody);
      const payload = Buffer.from(JSON.stringify({ method: req.method.toUpperCase(), path: u.pathname, bodyHash, ts, nonce, nodeId }), 'utf8');
      const okSig = nodeId === fakeRemote.nodeId && (await import('node:crypto')).verify(null, payload, kp.publicKey, Buffer.from(String(sig), 'hex'));
      if (!okSig) return { status: 403, body: { ok: false, error: { code: 'PIG_FORBIDDEN', message: 'bad signature' } } };
      return hA(req);
    });
    // Re-import crypto createHash via cryptoSha256 helper below.
    const coreB = makeCore('node_sign_cli_B');
    const res = await coreB.syncWithPeer(srv.url, {
      namespace: 'sign_ns',
      mode: 'pull',
      getAuthHeaders: (method, urlPath, bodyObj) =>
        signRequestHeaders(fakeRemote as any, urlPath, bodyObj, { method }) as unknown as Record<string, string>,
    });
    expect(res.pulledObjects).toBe(1);
  });
});

import { createHash as _createHash } from 'node:crypto';
function cryptoSha256(s: string): string {
  return _createHash('sha256').update(s, 'utf8').digest('hex');
}
