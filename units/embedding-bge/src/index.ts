import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { PigException, toPigException } from '@pig/contract';
import type { ComputeUnitSpec } from '@pig/contract';

export const EMBEDDING_DIM = 1024;
export const HASH_FALLBACK_MODEL_ID = 'pig-deterministic-hash-1024';
export const DEFAULT_BGE_MODEL_NAME = 'Xenova/bge-m3';

export const EmbeddingBgeInputSchema = z.object({
  texts: z.array(z.string()).min(1).max(128),
  modelId: z.string().optional(),
});
export type EmbeddingBgeInput = z.infer<typeof EmbeddingBgeInputSchema>;

export type EmbeddingBackend = 'transformers' | 'hash-fallback';

export interface EmbeddingBgeOptions {
  backend?: EmbeddingBackend;
  modelDir?: string;
  modelName?: string;
}

export interface EmbeddingRunContext {
  signal?: AbortSignal;
  modelDir?: string;
  opId?: string;
  [key: string]: unknown;
}

export interface EmbeddingRunOutput {
  vectors: number[][];
  dim: number;
  modelId: string;
  backend: EmbeddingBackend;
}

/** FNV-1a 32-bit string hash with seed. */
function fnv1a32(str: string, seed: number): number {
  let h = (0x811c9dc5 ^ seed) >>> 0;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  h ^= h >>> 13;
  h = Math.imul(h, 0x5bd1e995) >>> 0;
  h ^= h >>> 15;
  return h >>> 0;
}

function tokenizeForHash(text: string): Array<{ token: string; weight: number }> {
  const out: Array<{ token: string; weight: number }> = [];
  const lower = text.toLowerCase();

  const words = lower.match(/[a-z0-9]+/g) ?? [];
  for (const w of words) out.push({ token: `w:${w}`, weight: 1.0 });

  const runs = lower.match(/[㐀-鿿]+/g) ?? [];
  for (const run of runs) {
    const chars = Array.from(run);
    for (let i = 0; i < chars.length; i++) {
      out.push({ token: `u:${chars[i]}`, weight: 0.35 });
      if (i + 1 < chars.length) {
        out.push({ token: `b:${chars[i]}${chars[i + 1]}`, weight: 1.0 });
      }
    }
  }
  if (out.length === 0 && text.trim().length > 0) {
    out.push({ token: `raw:${text.trim()}`, weight: 1.0 });
  }
  return out;
}

/**
 * Deterministic 1024-dim semantic hashing vector (development/fallback backend only).
 * Explicitly reported as `pig-deterministic-hash-1024`, never as bge-m3.
 */
export function hashEmbedText(text: string, dim = EMBEDDING_DIM): Float32Array {
  const acc = new Float64Array(dim);
  for (const { token, weight } of tokenizeForHash(text)) {
    const h1 = fnv1a32(token, 0x12345678);
    const h2 = fnv1a32(token, 0x87654321);
    const h3 = fnv1a32(token, 0x9e3779b9);
    const p1 = h1 % dim;
    const p2 = (h1 + h2) % dim;
    const p3 = (h1 ^ h2 ^ h3) % dim;
    acc[p1] += weight;
    acc[p2] += weight * 0.35;
    acc[p3] += weight * 0.2;
  }
  const out = new Float32Array(dim);
  let sumSq = 0;
  for (let i = 0; i < dim; i++) {
    out[i] = Math.fround(acc[i] ?? 0);
    sumSq += (out[i] as number) * (out[i] as number);
  }
  const norm = Math.sqrt(sumSq);
  if (norm > 0) {
    for (let i = 0; i < dim; i++) out[i] = Math.fround((out[i] as number) / norm);
  } else {
    out[0] = 1;
  }
  return out;
}

export function cosineSimilarity(a: ArrayLike<number>, b: ArrayLike<number>): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    const x = a[i] as number;
    const y = b[i] as number;
    dot += x * y;
    na += x * x;
    nb += y * y;
  }
  if (na === 0 || nb === 0) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

function dirHasOnnxFile(dir: string, depth = 2): boolean {
  if (!dir || !fs.existsSync(dir)) return false;
  try {
    if (!fs.statSync(dir).isDirectory()) return false;
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const e of entries) {
      if (e.isFile() && e.name.endsWith('.onnx')) return true;
    }
    if (depth > 0) {
      for (const e of entries) {
        if (e.isDirectory() && dirHasOnnxFile(path.join(dir, e.name), depth - 1)) return true;
      }
    }
  } catch {
    return false;
  }
  return false;
}

export class EmbeddingBgeUnit implements ComputeUnitSpec<EmbeddingBgeInput, EmbeddingRunOutput> {
  static readonly unitId = '@pig/unit-embedding-bge';
  readonly unitId = '@pig/unit-embedding-bge';
  static readonly capabilityId = 'ai.pig.embedding.embed';
  readonly capabilityId = 'ai.pig.embedding.embed';
  readonly modelKey = 'embedding-bge-m3-q8';
  static readonly computeProfile = { cpuThreadsDefault: 2, estimatedRamMb: 1024, loadWattsHint: 25 };
  readonly computeProfile = { cpuThreadsDefault: 2, estimatedRamMb: 1024, loadWattsHint: 25 };

  readonly backend: EmbeddingBackend;
  readonly modelDir?: string;
  readonly modelName: string;
  private pipelinePromise: Promise<unknown> | null = null;
  private pipelineKey = '';

  constructor(opts?: EmbeddingBgeOptions) {
    this.backend = opts?.backend ?? 'transformers';
    this.modelDir = opts?.modelDir;
    this.modelName = opts?.modelName ?? DEFAULT_BGE_MODEL_NAME;
  }

  getModelId(): string {
    return this.backend === 'hash-fallback' ? HASH_FALLBACK_MODEL_ID : this.modelName;
  }

  validateInput(input: unknown): EmbeddingBgeInput {
    try {
      return EmbeddingBgeInputSchema.parse(input);
    } catch (err) {
      throw toPigException(err);
    }
  }

  async embed(texts: string[], opts?: { modelDir?: string; modelId?: string; signal?: AbortSignal }): Promise<Float32Array[]> {
    if (!Array.isArray(texts) || texts.length < 1 || texts.length > 128 || texts.some((t) => typeof t !== 'string')) {
      throw new PigException('PIG_INVALID_ARGUMENT', 'texts must be an array of 1..128 strings', { retryable: false });
    }
    if (this.backend === 'hash-fallback') {
      return texts.map((t) => hashEmbedText(t, EMBEDDING_DIM));
    }

    const modelDir = opts?.modelDir ?? this.modelDir;
    const unavailable = (msg: string, cause?: unknown) =>
      new PigException('PIG_CAPABILITY_UNAVAILABLE', msg, {
        cause,
        retryable: true,
        details: { reason: 'embedding_unit_not_installed_or_model_missing', modelDir: modelDir ?? null },
      });

    if (!modelDir || !dirHasOnnxFile(modelDir)) {
      throw unavailable('bge-m3 embedding unavailable: model directory missing or no .onnx model files found');
    }

    if (!this.pipelinePromise || this.pipelineKey !== modelDir) {
      this.pipelineKey = modelDir;
      this.pipelinePromise = (async () => {
        const pkgName = process.env.PIG_TRANSFORMERS_MODULE_PATH || '@huggingface/transformers';
        let mod: Record<string, unknown>;
        try {
          mod = (await import(/* @vite-ignore */ pkgName)) as Record<string, unknown>;
        } catch (err) {
          throw unavailable('@huggingface/transformers package is not installed', err);
        }
        const env = (mod.env ?? {}) as Record<string, unknown>;
        const normalizedDir = modelDir.endsWith('/') ? modelDir : `${modelDir}/`;
        env.localModelPath = normalizedDir;
        env.cacheDir = modelDir;
        // Local files are present -> never fetch remotely during offline runs.
        env.allowRemoteModels = false;

        const pipelineFn = mod.pipeline as ((...args: unknown[]) => Promise<unknown>) | undefined;
        if (typeof pipelineFn !== 'function') {
          throw unavailable('@huggingface/transformers pipeline export not found');
        }
        const hasRootModel = fs.existsSync(path.join(modelDir, 'config.json')) || dirHasOnnxFile(modelDir, 0);
        const modelRef = opts?.modelId ?? (hasRootModel ? modelDir : this.modelName);
        try {
          return await pipelineFn('feature-extraction', modelRef, { dtype: 'q8' });
        } catch (err) {
          throw unavailable(`Failed to initialize bge-m3 feature-extraction pipeline: ${err instanceof Error ? err.message : String(err)}`, err);
        }
      })();
    }

    const extractor = (await this.pipelinePromise) as (inputs: string[], opts: Record<string, unknown>) => Promise<unknown>;
    try {
      const out = (await extractor(texts, { pooling: 'cls', normalize: true })) as
        | { dims?: number[]; data?: ArrayLike<number>; tolist?: () => unknown }
        | ArrayLike<number | ArrayLike<number>>
        | number[][];
      const vectors = extractVectorsFromPipelineOutput(out, texts.length, EMBEDDING_DIM);
      return vectors.map((v) => Float32Array.from(v));
    } catch (err) {
      if (err instanceof PigException) throw err;
      throw unavailable(`bge-m3 inference failed: ${err instanceof Error ? err.message : String(err)}`, err);
    }
  }

  async run(input: unknown, ctx?: EmbeddingRunContext): Promise<EmbeddingRunOutput> {
    const parsed = this.validateInput(input);
    const vecs = await this.embed(parsed.texts, {
      modelDir: ctx?.modelDir,
      modelId: parsed.modelId,
      signal: ctx?.signal,
    });
    // Plain number[][] arrays serialize cleanly across JSON IPC (Subprocess Unit Host).
    const vectors = vecs.map((v) => Array.from(v));
    return {
      vectors,
      dim: vectors[0]?.length ?? EMBEDDING_DIM,
      modelId: this.getModelId(),
      backend: this.backend,
    };
  }
}

function extractVectorsFromPipelineOutput(
  out: { dims?: number[]; data?: ArrayLike<number>; tolist?: () => unknown } | ArrayLike<number | ArrayLike<number>> | number[][],
  batchSize: number,
  expectedDim: number,
): number[][] {
  if (out && typeof (out as { tolist?: unknown }).tolist === 'function') {
    const list = (out as { tolist: () => unknown }).tolist() as number[][];
    if (Array.isArray(list) && Array.isArray(list[0])) return list;
  }
  if (out && typeof out === 'object' && 'data' in out && out.data && ArrayBuffer.isView(out.data)) {
    const data = out.data as ArrayLike<number>;
    const dims = out.dims ?? [];
    const dim = dims.length >= 2 ? (dims[dims.length - 1] as number) : expectedDim;
    const res: number[][] = [];
    for (let b = 0; b < batchSize; b++) {
      const row: number[] = new Array(dim);
      for (let d = 0; d < dim; d++) row[d] = data[b * dim + d] as number;
      res.push(row);
    }
    return res;
  }
  if (Array.isArray(out) || ArrayBuffer.isView(out as unknown as ArrayBufferView)) {
    const arr = out as ArrayLike<number | ArrayLike<number>>;
    if (arr.length === batchSize && (arr.length === 0 || typeof arr[0] === 'object')) {
      return Array.from(arr, (row) => Array.from(row as ArrayLike<number>));
    }
  }
  throw new Error('Unexpected feature-extraction pipeline output format');
}

const defaultUnit = new EmbeddingBgeUnit();
export const embeddingUnit = defaultUnit;
export const unit = defaultUnit;

export function createUnit(opts?: EmbeddingBgeOptions): EmbeddingBgeUnit {
  return new EmbeddingBgeUnit(opts);
}

export const operations = {
  embed: (input: unknown, ctx?: EmbeddingRunContext) => defaultUnit.run(input, ctx),
};

export default defaultUnit;
