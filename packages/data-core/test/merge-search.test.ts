import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DataCore, makeFloatingRef } from '../src/index.js';

describe('DataCore — Three-way merge & Search Index Blue-Green with real-time ACL', () => {
  const cleanup: Array<() => void> = [];
  afterEach(() => {
    for (const fn of cleanup.splice(0).reverse()) {
      try {
        fn();
      } catch {
        // ignore
      }
    }
  });

  function makeCore() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-ms-'));
    const core = new DataCore({ dir, nodeId: 'node_merge_pc' });
    cleanup.push(() => {
      core.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });
    return { core, dir };
  }

  it('text diff3 merges non-overlapping edits and produces conflict markers + pinned pure branches on overlap', () => {
    const { core } = makeCore();
    const baseText = 'L1\nL2\nL3\nL4\nL5\n';
    const meta = core.createObject(
      { namespace: 'docs', logicalPath: '/note.md', kind: 'note', data: baseText, mimeType: 'text/markdown', tags: ['base'] },
      'alice',
    );
    const baseVid = meta.headVersionId;

    const ours = core.newVersion(meta.objectId, { data: 'L1-ours\nL2\nL3\nL4\nL5\n', parentVersionIds: [baseVid], tags: ['ours'] });
    const theirs = core.newVersion(meta.objectId, { data: 'L1\nL2\nL3\nL4\nL5-theirs\n', parentVersionIds: [baseVid], tags: ['theirs'], removedTags: ['base'] });

    const cleanMerge = core.mergeObject(meta.objectId, ours.versionId, theirs.versionId);
    expect(cleanMerge.conflictStatus).toBe('clean');
    expect(cleanMerge.version.parents).toEqual([ours.versionId, theirs.versionId]);
    expect(cleanMerge.data!.toString('utf8')).toContain('L1-ours');
    expect(cleanMerge.data!.toString('utf8')).toContain('L5-theirs');
    expect(cleanMerge.meta.tags).toEqual(expect.arrayContaining(['ours', 'theirs']));
    expect(cleanMerge.meta.tags).not.toContain('base');

    // Overlapping conflict on line 1 branching from baseVid.
    const oursC = core.newVersion(meta.objectId, { data: 'OURS-HEAD\nL2\nL3\nL4\nL5\n', parentVersionIds: [baseVid] });
    const theirsC = core.newVersion(meta.objectId, { data: 'THEIRS-HEAD\nL2\nL3\nL4\nL5\n', parentVersionIds: [baseVid] });
    const cMerge = core.mergeObject(meta.objectId, oursC.versionId, theirsC.versionId);
    expect(cMerge.conflictStatus).toBe('conflicted');
    expect(cMerge.meta.conflictStatus).toBe('conflicted');
    expect(cMerge.conflictAlternatives).toEqual([oursC.versionId, theirsC.versionId]);
    const mergedText = cMerge.data!.toString('utf8');
    expect(mergedText).toContain('<<<<<<< ours');
    expect(mergedText).toContain('=======');
    expect(mergedText).toContain('>>>>>>> theirs');

    // Pure conflict branches pinned and never destroyed; conflictWarning surfaced on readObject.
    expect(core.isPinned(oursC.versionId)).toBe(true);
    expect(core.isPinned(theirsC.versionId)).toBe(true);
    expect(core.getBlobByVersion(oursC.versionId).toString()).toContain('OURS-HEAD');
    expect(core.getBlobByVersion(theirsC.versionId).toString()).toContain('THEIRS-HEAD');
    const readRes = core.readObject(makeFloatingRef('docs', meta.objectId));
    expect(readRes.conflictWarning).toBeTruthy();
    expect(readRes.meta.conflictStatus).toBe('conflicted');
  });

  it('JSON Pointer three-way merge merges non-conflicting paths and records mergeConflicts + __conflict__', () => {
    const { core } = makeCore();
    const baseJson = { a: 1, b: 2, nested: { x: 1 } };
    const meta = core.createObject(
      { namespace: 'json-ns', logicalPath: '/cfg.json', kind: 'document', data: JSON.stringify(baseJson), mimeType: 'application/json' },
      'alice',
    );
    const baseVid = meta.headVersionId;

    const ours = core.newVersion(meta.objectId, { data: JSON.stringify({ a: 10, b: 2, nested: { x: 11 }, onlyOurs: true }), parentVersionIds: [baseVid] });
    const theirs = core.newVersion(meta.objectId, { data: JSON.stringify({ a: 1, b: 20, nested: { x: 22 }, onlyTheirs: 'yes' }), parentVersionIds: [baseVid] });

    const res = core.mergeObject(meta.objectId, ours.versionId, theirs.versionId);
    expect(res.conflictStatus).toBe('conflicted');
    expect(res.mergeConflicts.length).toBeGreaterThan(0);
    expect(res.mergeConflicts.some((c) => c.path === '/nested/x' && c.base === 1 && c.ours === 11 && c.theirs === 22)).toBe(true);
    const parsed = JSON.parse(res.data!.toString('utf8'));
    expect(parsed.a).toBe(10);
    expect(parsed.b).toBe(20);
    expect(parsed.onlyOurs).toBe(true);
    expect(parsed.onlyTheirs).toBe('yes');
    expect(parsed.__conflict__).toBeDefined();

    // Fully non-conflicting JSON merge -> clean.
    const m2 = core.createObject(
      { namespace: 'json-ns', logicalPath: '/clean.json', kind: 'document', data: JSON.stringify({ p: 1, q: 2 }), mimeType: 'application/json' },
      'alice',
    );
    const o2 = core.newVersion(m2.objectId, { data: JSON.stringify({ p: 9, q: 2 }), parentVersionIds: [m2.headVersionId] });
    const t2 = core.newVersion(m2.objectId, { data: JSON.stringify({ p: 1, q: 99 }), parentVersionIds: [m2.headVersionId] });
    const cleanRes = core.mergeObject(m2.objectId, o2.versionId, t2.versionId);
    expect(cleanRes.conflictStatus).toBe('clean');
    expect(cleanRes.mergeConflicts).toEqual([]);
    expect(JSON.parse(cleanRes.data!.toString())).toEqual({ p: 9, q: 99 });
  });

  it('binary conflict keeps ours candidate with conflict status, delete-vs-modify resurrects modification with tag', () => {
    const { core } = makeCore();
    const bin = core.createObject({ namespace: 'bin-ns', logicalPath: '/img.png', kind: 'image', data: Buffer.from([1, 2, 3]), mimeType: 'image/png' });
    const bV = bin.headVersionId;
    const bo = core.newVersion(bin.objectId, { data: Buffer.from([4, 5, 6]), parentVersionIds: [bV] });
    const bt = core.newVersion(bin.objectId, { data: Buffer.from([7, 8, 9]), parentVersionIds: [bV] });
    const bMerge = core.mergeObject(bin.objectId, bo.versionId, bt.versionId);
    expect(bMerge.conflictStatus).toBe('conflicted');
    expect(bMerge.data!.toString('hex')).toBe(Buffer.from([4, 5, 6]).toString('hex'));

    const doc = core.createObject({ namespace: 'del-ns', logicalPath: '/keep.md', kind: 'note', data: 'base text', mimeType: 'text/markdown' });
    const baseV = doc.headVersionId;
    const delBranch = core.newVersion(doc.objectId, { deleted: true, parentVersionIds: [baseV] });
    const modBranch = core.newVersion(doc.objectId, { data: 'modified branch survives', parentVersionIds: [baseV] });

    let notified = false;
    const mergeRes = core.mergeObject(doc.objectId, delBranch.versionId, modBranch.versionId, {
      onNotification: () => {
        notified = true;
      },
    });
    expect(mergeRes.meta.lifecycle).toBe('active');
    expect(mergeRes.meta.tags).toContain('resurrected_from_delete_conflict');
    expect(notified).toBe(true);
    const after = core.readObject(makeFloatingRef('del-ns', doc.objectId));
    expect(after.data!.toString()).toBe('modified branch survives');

    // Both deleted -> stays tombstone.
    const d2 = core.newVersion(doc.objectId, { deleted: true, parentVersionIds: [mergeRes.versionId] });
    const d3 = core.newVersion(doc.objectId, { deleted: true, parentVersionIds: [mergeRes.versionId] });
    const bothDel = core.mergeObject(doc.objectId, d2.versionId, d3.versionId);
    expect(bothDel.meta.lifecycle).toBe('deleted_tombstone');
  });

  it('Blue-Green index rebuild, cursor resume, Chinese bigram FTS and real-time ACL/head verification', () => {
    const { core, dir } = makeCore();
    const ns = 'kb';
    const m1 = core.createObject(
      { namespace: ns, logicalPath: '/phys.md', kind: 'note', data: '大学物理课程笔记：量子力学与相对论导论', mimeType: 'text/markdown', attrs: { title: '物理笔记' } },
      'alice',
    );
    const m2 = core.createObject(
      { namespace: ns, logicalPath: '/cook.md', kind: 'note', data: '红烧肉烹饪技巧与量子料理实验记录', mimeType: 'text/markdown' },
      'alice',
    );
    for (let i = 0; i < 5; i++) {
      core.createObject({ namespace: ns, logicalPath: `/extra-${i}.txt`, kind: 'note', data: `普通填充文档 编号${i}`, mimeType: 'text/plain' });
    }

    // Partial rebuild with stopAfterBatches exercises rebuildCursor persistence without switching active epoch.
    const firstEpoch = core.activeIndexEpoch;
    const partial = core.rebuildIndex({ batchSize: 2, stopAfterBatches: 1 });
    expect(partial.completed).toBe(false);
    expect(partial.activeIndexEpoch).toBe(firstEpoch);
    expect(core.activeIndexEpoch).toBe(firstEpoch);
    expect(partial.rebuildCursor[ns]).toBeTruthy();

    const resumed = core.rebuildIndex({ resume: true, batchSize: 2 });
    expect(resumed.completed).toBe(true);
    expect(resumed.activeIndexEpoch).toBe(firstEpoch + 1);
    expect(core.activeIndexEpoch).toBe(firstEpoch + 1);
    const newIdxFile = path.join(dir, 'search-index', ns, `index_${core.activeIndexEpoch}.db`);
    expect(fs.existsSync(newIdxFile)).toBe(true);

    // Chinese bigram keyword search hits content indexed by Blue-Green build.
    const hits = core.search({ namespace: ns, query: '量子力学' });
    expect(hits.length).toBeGreaterThan(0);
    const ids = hits.map((h) => h.objectId);
    expect(ids).toContain(m1.objectId);
    expect(ids).toContain(m2.objectId);

    const physHits = core.search({ namespace: ns, query: '物理' });
    expect(physHits.map((h) => h.objectId)).toContain(m1.objectId);

    // Real-time ACL check on search: bob initially has no read on private ns, grant then revoke without rebuilding index.
    expect(core.search({ namespace: ns, query: '量子力学', caller: 'bob' })).toHaveLength(0);
    core.grantNamespaceAccess(ns, 'bob');
    expect(core.search({ namespace: ns, query: '量子力学', caller: 'bob' }).length).toBeGreaterThan(0);
    core.revokeNamespaceAccess(ns, 'bob');
    expect(core.search({ namespace: ns, query: '量子力学', caller: 'bob' })).toHaveLength(0);
  });

  it('making an indexed object private via ACL override removes it from search immediately', () => {
    const { core } = makeCore();
    core.ensureNamespace('secNs', { ownerPrincipalId: 'alice' });
    core.grantNamespaceAccess('secNs', 'bob');
    const secret = core.createObject(
      { namespace: 'secNs', logicalPath: '/secret.md', kind: 'note', data: '绝密星舰推进器配方', mimeType: 'text/plain' },
      'alice',
    );
    const pub = core.createObject(
      { namespace: 'secNs', logicalPath: '/open.md', kind: 'note', data: '公开星舰新闻稿', mimeType: 'text/plain' },
      'alice',
    );
    core.rebuildIndex();
    const before = core.search({ namespace: 'secNs', query: '星舰', caller: 'bob' });
    expect(before.map((h) => h.objectId).sort()).toEqual([pub.objectId, secret.objectId].sort());

    // Tighten override to only alice (non-admin bob rejected; explicit admin alice succeeds): bob immediately loses search results for secret.
    expect(() => core.setObjectAcl(secret.objectId, { allowedPrincipals: ['alice'] }, { actor: 'bob' })).toThrowError(
      expect.objectContaining({ code: 'PIG_FORBIDDEN' }),
    );
    core.setObjectAcl(secret.objectId, { allowedPrincipals: ['alice'] }, { actor: 'alice' });
    const afterBob = core.search({ namespace: 'secNs', query: '星舰', caller: 'bob' });
    expect(afterBob.map((h) => h.objectId)).toEqual([pub.objectId]);
    expect(core.search({ namespace: 'secNs', query: '星舰', caller: 'alice' }).map((h) => h.objectId)).toContain(secret.objectId);

    // Even search without explicit caller (local default principal) stops returning the restricted object.
    expect(core.search({ namespace: 'secNs', query: '星舰' }).map((h) => h.objectId)).not.toContain(secret.objectId);

    // Lifecycle != active also filtered in real time.
    core.deleteObject(pub.objectId);
    expect(core.search({ namespace: 'secNs', query: '星舰', caller: 'alice' }).map((h) => h.objectId)).not.toContain(pub.objectId);
  });
});
