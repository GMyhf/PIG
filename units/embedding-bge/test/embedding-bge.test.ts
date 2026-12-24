import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  EmbeddingBgeUnit,
  createUnit,
  cosineSimilarity,
  HASH_FALLBACK_MODEL_ID,
  operations,
} from '../src/index.js';

function l2norm(v: ArrayLike<number>): number {
  let s = 0;
  for (let i = 0; i < v.length; i++) s += (v[i] as number) ** 2;
  return Math.sqrt(s);
}

describe('@pig/unit-embedding-bge', () => {
  it('hash-fallback outputs 1024-dim unit vectors, deterministic, JSON IPC serializable', async () => {
    const unit = new EmbeddingBgeUnit({ backend: 'hash-fallback' });
    expect(unit.unitId).toBe('@pig/unit-embedding-bge');
    expect(unit.capabilityId).toBe('ai.pig.embedding.embed');
    expect(unit.modelKey).toBe('embedding-bge-m3-q8');
    expect(unit.computeProfile).toEqual({ cpuThreadsDefault: 2, estimatedRamMb: 1024, loadWattsHint: 25 });
    expect(unit.getModelId()).toBe(HASH_FALLBACK_MODEL_ID);

    const input = { texts: ['冷原子物理与玻色爱因斯坦凝聚', '量子计算基础'], modelId: 'should-not-spoof' };
    const r1 = await unit.run(input);
    const r2 = await unit.run(input);
    expect(r1.dim).toBe(1024);
    expect(r1.modelId).toBe(HASH_FALLBACK_MODEL_ID);
    expect(Array.isArray(r1.vectors[0])).toBe(true);
    expect(r1.vectors).toHaveLength(2);
    expect(r1.vectors[0]).toHaveLength(1024);
    expect(r1.vectors).toEqual(r2.vectors);

    // JSON round-trip for Subprocess Unit Host IPC
    const overIpc = JSON.parse(JSON.stringify(r1)) as typeof r1;
    expect(overIpc.vectors[0]).toEqual(r1.vectors[0]);

    for (const vec of r1.vectors) {
      expect(Math.abs(l2norm(vec) - 1)).toBeLessThan(1e-4);
    }
  });

  it('shared-keyword texts have higher cosine similarity than unrelated texts', async () => {
    const unit = createUnit({ backend: 'hash-fallback' });
    const out = await unit.run({
      texts: [
        '玻色爱因斯坦凝聚与超冷原子的性质',
        '超冷原子和玻色爱因斯坦凝聚的研究进展',
        '今天足球比赛和天气预报完全无关',
      ],
    });
    const [a, b, c] = out.vectors as [number[], number[], number[]];
    const simShared = cosineSimilarity(a, b);
    const simUnrelated1 = cosineSimilarity(a, c);
    const simUnrelated2 = cosineSimilarity(b, c);
    expect(simShared).toBeGreaterThan(simUnrelated1);
    expect(simShared).toBeGreaterThan(simUnrelated2);
    expect(cosineSimilarity(a, a)).toBeCloseTo(1, 5);

    // Default exported operations use the real (transformers) default instance and must
    // never silently fall back to hash vectors without explicit opt-in.
    await expect(operations.embed({ texts: ['abc quantum cooling'] })).rejects.toMatchObject({
      code: 'PIG_CAPABILITY_UNAVAILABLE',
    });
  });

  it('validateInput enforces 1..128 string array', () => {
    const unit = new EmbeddingBgeUnit({ backend: 'hash-fallback' });
    expect(() => unit.validateInput({ texts: [] })).toThrow();
    expect(() => unit.validateInput({ texts: Array.from({ length: 129 }, () => 'x') })).toThrow();
    expect(() => unit.validateInput({ texts: 'not-array' })).toThrow();
    expect(unit.validateInput({ texts: ['ok'], modelId: 'custom' })).toEqual({ texts: ['ok'], modelId: 'custom' });
  });

  it('transformers backend throws PIG_CAPABILITY_UNAVAILABLE when model/package missing (never spoofs bge-m3)', async () => {
    const unit = new EmbeddingBgeUnit({ backend: 'transformers' });
    expect(unit.getModelId()).not.toBe(HASH_FALLBACK_MODEL_ID);
    await expect(unit.run({ texts: ['hello'] })).rejects.toMatchObject({
      code: 'PIG_CAPABILITY_UNAVAILABLE',
      details: { reason: 'embedding_unit_not_installed_or_model_missing' },
    });

    const nonexistentDir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'pig-emb-test-')), 'no-such-model');
    const unitWithDir = new EmbeddingBgeUnit({ modelDir: nonexistentDir });
    await expect(unitWithDir.run({ texts: ['hello'] })).rejects.toMatchObject({
      code: 'PIG_CAPABILITY_UNAVAILABLE',
    });
  });
});
