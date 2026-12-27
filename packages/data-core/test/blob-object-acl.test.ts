import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DataCore,
  parseObjectRef,
  makeFloatingRef,
  makePinnedRef,
  ObjectKind,
  StorageRole,
} from '../src/index.js';
import type { ObjectKind as ObjectKindT, StorageRole as StorageRoleT, PigObjectMeta, DataCoreOptions } from '../src/index.js';

const kindCheck: ObjectKindT = ObjectKind.document;
const roleCheck: StorageRoleT = StorageRole.replica;

function captureError(fn: () => unknown): any {
  try {
    fn();
  } catch (e) {
    return e;
  }
  throw new Error('Expected function to throw, but it succeeded');
}

describe('DataCore — Blob, ObjectId/VersionId, ObjectRef, ACL', () => {
  const cleanup: Array<() => void> = [];
  afterEach(() => {
    for (const fn of cleanup.splice(0).reverse()) {
      try {
        fn();
      } catch {
        // ignore cleanup failures
      }
    }
  });

  function makeCore(extraOpts: Record<string, unknown> = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-dc-'));
    const core = new DataCore({ dir, nodeId: 'node_test_pc', ...extraOpts });
    cleanup.push(() => {
      core.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });
    return { core, dir };
  }

  it('enum constants and ObjectRef three-format parsing / constructors', () => {
    expect(kindCheck).toBe('document');
    expect(roleCheck).toBe('replica');
    expect(ObjectKind.document).toBe('document');
    expect(ObjectKind.webSnapshot ?? ObjectKind.web_snapshot).toBe('web_snapshot');
    expect(StorageRole.cache).toBe('cache');
    expect(StorageRole.primary).toBe('primary');

    const f = makeFloatingRef('research', '01JABC');
    expect(f).toBe('pig://research/01JABC');
    expect(parseObjectRef(f)).toEqual({ namespace: 'research', objectId: '01JABC', pinned: false });

    const ph = makePinnedRef('research', '01JABC', 'sha256:' + 'a'.repeat(64));
    const pp = parseObjectRef(ph);
    expect(pp.pinned).toBe(true);
    expect(pp.versionId).toBe('sha256:' + 'a'.repeat(64));

    const pv = makePinnedRef('memories', 'mem123', 4);
    const ppv = parseObjectRef(pv);
    expect(ppv.pinned).toBe(true);
    expect(ppv.rev).toBe(4);

    const tagRef = parseObjectRef('pig://research/01JABC@v1234abcd5678');
    expect(tagRef.pinned).toBe(true);
    expect(tagRef.versionTag).toBe('1234abcd5678');

    const memRef = parseObjectRef('pig://memories/memory/mem99@v2');
    expect(memRef.pinned).toBe(true);
    expect(memRef.rev).toBe(2);
  });

  it('Blob atomic write (.tmp+rename), content dedup and objectId vs versionId separation', () => {
    const { core, dir } = makeCore();
    const b1 = core.putBlob('identical payload', { mimeType: 'text/plain', namespace: 'ns1' });
    const b2 = core.putBlob(Buffer.from('identical payload'), { mimeType: 'text/plain', namespace: 'ns1' });
    expect(b1.versionId).toBe(b2.versionId);
    expect(b1.versionId.startsWith('sha256:')).toBe(true);
    expect(b1.sha256Hex).toHaveLength(64);
    expect(b1.sizeBytes).toBe(Buffer.byteLength('identical payload'));
    expect(fs.existsSync(b1.blobPath)).toBe(true);
    expect(path.relative(dir, b1.blobPath).startsWith('blobs')).toBe(true);
    expect(fs.readdirSync(path.dirname(b1.blobPath)).some((n) => n.endsWith('.tmp'))).toBe(false);

    // Same content in two objects: same physical blob file, distinct lifetime objectIds and histories.
    const m1 = core.createObject({ namespace: 'ns1', logicalPath: '/a.txt', kind: 'note', data: 'identical payload', mimeType: 'text/plain' }, 'alice');
    const m2 = core.createObject({ namespace: 'ns1', logicalPath: '/b.txt', kind: 'note', data: 'identical payload', mimeType: 'text/plain' }, 'alice');
    expect(m1.objectId).not.toBe(m2.objectId);
    expect(m1.objectId).not.toBe(m1.headVersionId);
    expect(m1.headVersionId).toBe(b1.versionId);
    expect(m2.headVersionId).toBe(b1.versionId);

    const v1 = core.newVersion(m1.objectId, { data: 'changed payload Y', message: 'update' }, 'alice');
    expect(v1.versionId).not.toBe(b1.versionId);
    const m1After = core.getObjectMeta(m1.objectId)!;
    expect(m1After.objectId).toBe(m1.objectId);
    expect(m1After.headVersionId).toBe(v1.versionId);
    expect(core.getObjectMeta(m2.objectId)!.headVersionId).toBe(b1.versionId);

    // Historical Pinned ref still reads old content X while Floating resolves new Y.
    const pinnedOld = core.readObject(makePinnedRef('ns1', m1.objectId, b1.versionId));
    expect(pinnedOld.data!.toString('utf8')).toBe('identical payload');
    expect(pinnedOld.resolvedVersion).toBe(b1.versionId);
    expect(pinnedOld.meta.objectId).toBe(m1.objectId);

    const floating = core.readObject(makeFloatingRef('ns1', m1.objectId));
    expect(floating.data!.toString('utf8')).toBe('changed payload Y');
    expect(floating.resolvedVersion).toBe(v1.versionId);

    // Content dedup on disk: blobs directory holds 2 physical files for 2 distinct contents.
    const subdirs = fs.readdirSync(path.join(dir, 'blobs'));
    const files = subdirs.flatMap((sd) => fs.readdirSync(path.join(dir, 'blobs', sd)));
    expect(files.length).toBe(2);

    // Path collision auto-rename with (2) suffix.
    const m3 = core.createObject({ namespace: 'ns1', logicalPath: '/a.txt', kind: 'note', data: 'other', mimeType: 'text/plain' });
    expect(m3.logicalPath).not.toBe('/a.txt');
    expect(m3.logicalPath).toContain(' (2)');
    expect(core.resolvePath('ns1', '/a.txt')).toBe(m1.objectId);
  });

  it('offline blob throws PIG_CAPABILITY_UNAVAILABLE with reason object_blob_offline and never fakes bytes', () => {
    const { core } = makeCore();
    const meta = core.createObject(
      { namespace: 'offline_ns', logicalPath: '/remote.bin', kind: 'dataset', data: Buffer.from('only-remote-bytes'), mimeType: 'application/octet-stream' },
      'alice',
    );
    const vid = meta.headVersionId;
    core.setPlacement({ namespace: 'offline_ns', versionId: vid, nodeId: 'nas_node_1', role: 'replica', state: 'complete' });

    // Simulate losing local body (remove local placement & physical file).
    core.db.raw.prepare('DELETE FROM placement WHERE version_id = ? AND node_id = ?').run(vid, core.nodeId);
    const blobRow = core.db.raw.prepare('SELECT local_path FROM object_blobs WHERE version_id = ?').get(vid) as { local_path: string };
    fs.rmSync(blobRow.local_path, { force: true });

    const err = captureError(() => core.getBlobByVersion(vid));
    expect(err.code).toBe('PIG_CAPABILITY_UNAVAILABLE');
    expect(err.details?.reason).toBe('object_blob_offline');
    expect(err.details?.sizeBytes).toBe(Buffer.byteLength('only-remote-bytes'));
    expect(JSON.stringify(err.details?.holders)).toContain('nas_node_1');

    const readErr = captureError(() => core.readObject(makeFloatingRef('offline_ns', meta.objectId)));
    expect(readErr.code).toBe('PIG_CAPABILITY_UNAVAILABLE');
    expect(readErr.details?.reason).toBe('object_blob_offline');

    expect(core.localStorageStatus('offline_ns', meta.objectId)).toBe('remote_unavailable');
  });

  it('record_set versions resolve @v<rev> and never dual-write body blobs', () => {
    const { core } = makeCore();
    const m = core.createObject(
      {
        namespace: 'memories',
        logicalPath: 'memory/m1',
        kind: 'structured_record',
        carrier: 'record_set',
        payload: { recordTable: 'memory_items', recordKey: 'm1', rev: 1 },
      },
      'alice',
    );
    const v2 = core.newVersion(m.objectId, { payload: { recordTable: 'memory_items', recordKey: 'm1', rev: 2 } }, 'alice');
    expect(v2.parents).toEqual([m.headVersionId]);
    const r1 = core.readObject(`pig://memories/memory/${m.objectId}@v1`);
    expect(r1.meta.carrier).toBe('record_set');
    expect(r1.record).toMatchObject({ recordTable: 'memory_items', recordKey: 'm1', rev: 1 });
    const r2 = core.readObject(`pig://memories/memory/${m.objectId}@v2`);
    expect(r2.record).toMatchObject({ rev: 2 });
    expect(r2.resolvedVersion).toBe(v2.versionId);
    // record_set body not duplicated into blob table.
    const blobsForVer = core.db.raw.prepare('SELECT * FROM object_blobs WHERE version_id = ?').all(v2.versionId);
    expect(blobsForVer.length).toBe(0);
  });

  it('ACL inheritance, override only tightens (broadening rejected), cross-Namespace forbidden and backlinks title privacy', () => {
    const { core } = makeCore();
    core.createNamespace('nsA', { ownerPrincipalId: 'alice' });
    core.grantNamespaceAccess('nsA', 'bob');
    core.createNamespace('nsB', { ownerPrincipalId: 'carol' });

    const aDoc = core.createObject({ namespace: 'nsA', logicalPath: '/a.md', kind: 'note', data: 'doc in A', mimeType: 'text/markdown' }, 'alice');
    expect(core.checkAccess('bob', 'nsA', aDoc.objectId, 'read')).toBe(true);
    expect(core.checkAccess('stranger', 'nsA', aDoc.objectId, 'read')).toBe(false);

    // Override cannot broaden private namespace to public or non-member principals.
    expect(() => core.setObjectAcl(aDoc.objectId, { isPublic: true }, { actor: 'alice' })).toThrowError(expect.objectContaining({ code: 'PIG_FORBIDDEN' }));
    expect(() => core.setObjectAcl(aDoc.objectId, { allowedPrincipals: ['alice', 'stranger'] }, { actor: 'alice' })).toThrowError(
      expect.objectContaining({ code: 'PIG_FORBIDDEN' }),
    );
    expect(() => core.createObject({ namespace: 'nsA', logicalPath: '/bad.md', kind: 'note', data: 'x', acl: { allowedPrincipals: ['eve_outsider'] } }, 'alice')).toThrowError(
      expect.objectContaining({ code: 'PIG_FORBIDDEN' }),
    );

    // Tightening override to only alice (explicit namespace admin actor): passes; bob loses access on this object only.
    core.setObjectAcl(aDoc.objectId, { allowedPrincipals: ['alice'] }, { actor: 'alice' });
    expect(core.checkAccess('bob', 'nsA', aDoc.objectId, 'read')).toBe(false);
    expect(() => core.readObject(makeFloatingRef('nsA', aDoc.objectId), { caller: 'bob' })).toThrowError(
      expect.objectContaining({ code: 'PIG_FORBIDDEN' }),
    );
    expect(core.readObject(makeFloatingRef('nsA', aDoc.objectId), { caller: 'alice' }).data!.toString()).toBe('doc in A');

    // Cross-Namespace: alice has access in A but NOT in B (nsB owned by carol, even if alice in A).
    const bSecret = core.createObject(
      { namespace: 'nsB', logicalPath: '/B私密机密.md', kind: 'note', data: 'namespace B secret', mimeType: 'text/plain', attrs: { title: 'B私密机密标题' } },
      'carol',
    );
    const crossErr = captureError(() =>
      core.readObject(makeFloatingRef('nsB', bSecret.objectId), { caller: 'alice' }),
    );
    expect(crossErr.code).toBe('PIG_FORBIDDEN');
    // Even though alice belongs to core/system? alice is just normal principal, no access to nsB.
    expect(crossErr.details?.namespace).toBe('nsB');

    // Backlinks privacy: a private note in nsB links to a public target; caller without source/target ACL gets no leak.
    core.ensureNamespace('pubNs', { ownerPrincipalId: 'alice', publicRead: true });
    const pubTarget = core.createObject({ namespace: 'pubNs', logicalPath: '/pub.md', kind: 'note', data: '公开目标' }, 'alice');
    const privLinkingNote = core.createObject(
      {
        namespace: 'nsB',
        logicalPath: '/carol-private-link.md',
        kind: 'note',
        data: `这条私密笔记标题泄露测试链接 ${makeFloatingRef('pubNs', pubTarget.objectId)}`,
        mimeType: 'text/plain',
        attrs: { title: 'CAROL私密链接标题XYZ' },
      },
      'carol',
    );
    expect(privLinkingNote.objectId).toBeTruthy();
    const backlinksForBob = core.getBacklinks(pubTarget.objectId, { caller: 'bob' });
    expect(JSON.stringify(backlinksForBob)).not.toContain('CAROL私密链接标题XYZ');
    expect(JSON.stringify(backlinksForBob)).not.toContain('carol-private-link.md');
    // Carol herself sees her backlink with title.
    const backlinksForCarol = core.getBacklinks(pubTarget.objectId, { caller: 'carol' });
    expect(JSON.stringify(backlinksForCarol)).toContain('CAROL私密链接标题XYZ');

    // Target-side ACL filtering: backlink pointing to private target is filtered for bob.
    const pubNoteLinkingToB = core.createObject(
      {
        namespace: 'pubNs',
        logicalPath: '/pub-link-b.md',
        kind: 'note',
        data: `linking ${makeFloatingRef('nsB', bSecret.objectId)}`,
        mimeType: 'text/plain',
      },
      'carol',
    );
    // Directly add backlink (in case extraction happened before target path mapping).
    core.addBacklink({ fromNamespace: 'pubNs', fromObjectId: pubNoteLinkingToB.objectId, toRef: makeFloatingRef('nsB', bSecret.objectId), toObjectId: bSecret.objectId });
    const bBacklinksBob = core.getBacklinks(bSecret.objectId, { caller: 'bob' });
    expect(bBacklinksBob.every((r) => r.toObjectId !== bSecret.objectId)).toBe(true);

    // publishObject requires explicit confirmation + admin and copies content to target namespace without broadening source.
    expect(() => core.publishObject(makeFloatingRef('nsB', bSecret.objectId), 'pubNs', 'carol')).toThrowError(
      expect.objectContaining({ code: 'PIG_PRECONDITION_FAILED' }),
    );
    const published = core.publishObject(makeFloatingRef('nsB', bSecret.objectId), 'pubNs', 'carol', { confirm: true });
    expect(published.namespace).toBe('pubNs');
    expect(core.getMeta('nsB', bSecret.objectId)!.namespace).toBe('nsB');
    expect(core.checkAccess('alice', 'nsB', bSecret.objectId, 'read')).toBe(false);
  });

  it('deleted tombstone readObject rejects with PIG_NOT_FOUND', () => {
    const { core } = makeCore();
    const m = core.createObject({ namespace: 'ns', logicalPath: '/del.txt', kind: 'note', data: 'temp' });
    core.deleteObject(m.objectId);
    const err = captureError(() => core.readObject(makeFloatingRef('ns', m.objectId)));
    expect(err.code).toBe('PIG_NOT_FOUND');
    expect(err.message.toLowerCase()).toContain('tombstone');
  });
});
