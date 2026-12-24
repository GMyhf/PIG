import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DataCore, computeManifestRootHash, bucketIndex } from '../src/index.js';

const DAY = 24 * 3600 * 1000;

function captureError(fn: () => unknown): any {
  try {
    fn();
  } catch (e) {
    return e;
  }
  throw new Error('Expected function to throw');
}

describe('DataCore — Manifest 256 buckets, authority epoch, Pin & safe GC', () => {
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
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-mc-'));
    const core = new DataCore({ dir, nodeId: 'node_auth_1' });
    cleanup.push(() => {
      core.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });
    return { core, dir };
  }

  function ageVersionAndPlacement(core: DataCore, ns: string, versionId: string, ageDays = 40) {
    const pastIso = new Date(Date.now() - ageDays * DAY).toISOString();
    core.db.raw
      .prepare('UPDATE placement SET updated_at = ? WHERE version_id = ?')
      .run(pastIso, versionId);
    const rows = core.db.raw
      .prepare('SELECT version_id, object_id, namespace, version_json FROM object_versions WHERE version_id = ? AND namespace = ?')
      .all(versionId, ns) as Array<{ version_id: string; object_id: string; namespace: string; version_json: string }>;
    for (const r of rows) {
      const j = JSON.parse(r.version_json);
      j.createdAt = pastIso;
      core.db.raw
        .prepare('UPDATE object_versions SET version_json = ? WHERE version_id = ? AND object_id = ? AND namespace = ?')
        .run(JSON.stringify(j), r.version_id, r.object_id, r.namespace);
    }
  }

  it('Merkle 256 buckets, JCS rootHash formula, Ed25519 signature, bucket tamper rejection & verifyBucket', () => {
    const { core, dir } = makeCore();
    for (let i = 0; i < 12; i++) {
      core.createObject({ namespace: 'res', logicalPath: `/doc-${i}.txt`, kind: 'note', data: `body ${i}`, mimeType: 'text/plain' });
    }
    const root = core.getManifestRoot('res')!;
    expect(root).toBeTruthy();
    expect(root.bucketHashes).toHaveLength(256);
    expect(root.epoch).toBe(1);
    expect(core.verifyManifest(root)).toBe(true);
    expect(computeManifestRootHash(root)).toBe(root.rootHash);

    const m = core.resolvePath('res', '/doc-0.txt');
    const idx = bucketIndex(m!);
    const exported = core.exportBucket('res', idx);
    expect(exported.bucketIndex).toBe(idx);
    expect(core.verifyBucket(root, idx, exported.entries)).toBe(true);
    const bucketFile = path.join(dir, 'manifest', 'res', 'buckets', `${idx.toString(16).padStart(2, '0')}.json`);
    expect(fs.existsSync(bucketFile)).toBe(true);

    // Tamper entries -> PIG_CONFLICT telling caller to refetch.
    const tampered = JSON.parse(JSON.stringify(exported.entries)) as Array<Record<string, unknown>>;
    tampered[0].tags = ['tampered'];
    const err = captureError(() => core.verifyBucket(root, idx, tampered as any));
    expect(err.code).toBe('PIG_CONFLICT');
    expect(err.message).toContain('重拉');

    // Tamper the persisted bucket JSON cache file on disk -> loadBucketFile rejects via hash verify and never trusts it.
    fs.writeFileSync(bucketFile, JSON.stringify(tampered), 'utf8');
    const fileErr = captureError(() => core.loadBucketFile('res', idx, root));
    expect(fileErr.code).toBe('PIG_CONFLICT');
  });

  it('submitProposal rejects stale baseEpoch with currentEpoch details, replays from older baseSeq, transferAuthority epoch+1', () => {
    const { core } = makeCore();
    const m1 = core.createObject({ namespace: 'shared', logicalPath: '/one.md', kind: 'note', data: 'one', mimeType: 'text/markdown' });
    core.createObject({ namespace: 'shared', logicalPath: '/two.md', kind: 'note', data: 'two', mimeType: 'text/markdown' });
    const r1 = core.getManifestRoot('shared')!;
    expect(r1.epoch).toBe(1);

    const staleEpochErr = captureError(() =>
      core.submitProposal({
        namespace: 'shared',
        baseManifestCommitSeq: r1.manifestCommitSeq,
        baseEpoch: 99,
        changes: [{ type: 'upsert', objectId: m1.objectId, tags: ['from-offline'] }],
      }),
    );
    expect(staleEpochErr.code).toBe('PIG_PRECONDITION_FAILED');
    expect(staleEpochErr.details?.currentEpoch).toBe(1);

    // Advance seq by a concurrent commit, then submit proposal with stale baseSeq (baseEpoch still valid).
    core.newVersion(m1.objectId, { data: 'one-concurrent', tags: ['concurrent-tag'] });
    const rAfterConcurrent = core.getManifestRoot('shared')!;
    expect(rAfterConcurrent.manifestCommitSeq).toBeGreaterThan(r1.manifestCommitSeq);

    const twoId = core.resolvePath('shared', '/two.md')!;
    const replayRes = core.submitProposal({
      namespace: 'shared',
      baseManifestCommitSeq: r1.manifestCommitSeq,
      baseEpoch: 1,
      changes: [{ type: 'upsert', objectId: twoId, tags: ['from-replayed-proposal'] }],
    });
    expect(replayRes.replayedFromSeq).toBe(r1.manifestCommitSeq);
    expect(replayRes.manifestCommitSeq).toBeGreaterThan(rAfterConcurrent.manifestCommitSeq);
    expect(core.getMeta('shared', twoId)!.tags).toContain('from-replayed-proposal');

    // Authority transfer requires approve, increments epoch, demotes old authority placement role.
    const oldEpoch = rAfterConcurrent.epoch;
    expect(() => core.transferAuthority({ namespace: 'shared', newAuthorityNodeId: 'node_auth_2', approve: false })).toThrowError();
    const cert = core.transferAuthority({ namespace: 'shared', newAuthorityNodeId: 'node_auth_2', approve: true });
    expect(cert.newEpoch).toBe(oldEpoch + 1);
    expect(cert.epoch).toBe(oldEpoch + 1);
    expect(cert.newAuthorityNodeId).toBe('node_auth_2');
    expect(cert.manifestRoot.epoch).toBe(oldEpoch + 1);
    const plAfter = core.db.raw.prepare("SELECT role FROM placement WHERE namespace = 'shared' AND node_id = 'node_auth_1'").all() as Array<{ role: string }>;
    expect(plAfter.length).toBeGreaterThan(0);
    expect(plAfter.every((p) => p.role === 'replica')).toBe(true);

    // Old epoch proposal now rejected with details.currentEpoch = new epoch.
    const postTransferStale = captureError(() =>
      core.submitProposal({ namespace: 'shared', baseManifestCommitSeq: replayRes.manifestCommitSeq, baseEpoch: oldEpoch, changes: [] }),
    );
    expect(postTransferStale.code).toBe('PIG_PRECONDITION_FAILED');
    expect(postTransferStale.details?.currentEpoch).toBe(oldEpoch + 1);
    expect(postTransferStale.details?.newAuthority).toBe('node_auth_2');
  });

  it('Pin TTL/unpin, localStorageStatus and strict 5-condition GC protects unique originals & pinned, cleans old cache replica', () => {
    const { core } = makeCore();
    const ns = 'gc_ns';

    // A: old non-head primary version with NO other replica -> must NEVER be deleted (unique local original).
    const mA = core.createObject({ namespace: ns, logicalPath: '/a.txt', kind: 'note', data: 'unique-original-v1', mimeType: 'text/plain' });
    const aV1 = mA.headVersionId;
    const aV2 = core.newVersion(mA.objectId, { data: 'unique-original-v2' }).versionId;
    ageVersionAndPlacement(core, ns, aV1, 45);

    // B: old non-head version WITH pin AND a remote replica -> pin protects it from GC.
    const mB = core.createObject({ namespace: ns, logicalPath: '/b.txt', kind: 'note', data: 'pinned-old-v1', mimeType: 'text/plain' });
    const bV1 = mB.headVersionId;
    core.pin(bV1, { holderTaskId: 'task-pin-b', ttlMs: 60_000 });
    core.setPlacement({ namespace: ns, versionId: bV1, nodeId: 'remote_node_b', role: 'replica', state: 'complete' });
    core.newVersion(mB.objectId, { data: 'pinned-current-v2' });
    ageVersionAndPlacement(core, ns, bV1, 45);
    expect(core.isPinned(bV1)).toBe(true);

    // C: old non-head cache version WITH remote complete holder and no pin -> all 5 conditions met -> GC cleans it.
    const mC = core.createObject({ namespace: ns, logicalPath: '/c.txt', kind: 'note', data: 'cache-old-v1', mimeType: 'text/plain' });
    const cV1 = mC.headVersionId;
    core.newVersion(mC.objectId, { data: 'cache-current-v2' });
    core.setPlacement({ namespace: ns, versionId: cV1, nodeId: core.nodeId, role: 'cache', state: 'complete' });
    core.setPlacement({ namespace: ns, versionId: cV1, nodeId: 'remote_cache_holder', role: 'replica', state: 'complete' });
    ageVersionAndPlacement(core, ns, cV1, 45);

    // D: unpinned local cache without other replica -> also not deleted (never unique only copy).
    const mD = core.createObject({ namespace: ns, logicalPath: '/d.txt', kind: 'note', data: 'solo-cache-v1', mimeType: 'text/plain' });
    const dV1 = mD.headVersionId;
    core.newVersion(mD.objectId, { data: 'solo-cache-v2' });
    core.setPlacement({ namespace: ns, versionId: dV1, nodeId: core.nodeId, role: 'cache', state: 'complete' });
    ageVersionAndPlacement(core, ns, dV1, 45);

    expect(core.localStorageStatus(ns, mA.objectId)).toBe('localized_ready');

    const report = core.runSafeGC({ retentionDaysDefault: 30 });
    expect(report.deletedVersions).toContain(cV1);
    expect(report.deletedVersions).not.toContain(aV1);
    expect(report.deletedVersions).not.toContain(bV1);
    expect(report.deletedVersions).not.toContain(dV1);
    expect(report.deletedVersions).not.toContain(aV2);
    expect(report.keptReasons[aV1]).toBeDefined();

    // A and B old bodies still readable; C old body evicted locally and now reports offline holders without faking.
    expect(core.getBlobByVersion(aV1).toString()).toBe('unique-original-v1');
    expect(core.getBlobByVersion(bV1).toString()).toBe('pinned-old-v1');
    const cErr = captureError(() => core.getBlobByVersion(cV1));
    expect(cErr.code).toBe('PIG_CAPABILITY_UNAVAILABLE');
    expect(cErr.details?.reason).toBe('object_blob_offline');

    // Pin expiry & unpin behavior.
    const shortPin = core.pin(bV1, { holderTaskId: 'short', ttlMs: 20 });
    expect(core.isPinned(bV1)).toBe(true); // B still has long pin
    expect(core.unpin(shortPin.pinId)).toBe(true);
    const mShort = core.createObject({ namespace: ns, logicalPath: '/exp.txt', kind: 'note', data: 'exp' });
    core.pin(mShort.headVersionId, { ttlMs: -10 });
    expect(core.isPinned(mShort.headVersionId)).toBe(false);
  });
});
