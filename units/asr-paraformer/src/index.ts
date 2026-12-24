import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { PigException, toPigException } from '@pig/contract';
import type { ComputeUnitSpec } from '@pig/contract';

export const ASR_SAMPLE_RATE = 16000;
export const ASR_MODEL_ID = 'paraformer-zh-int8';
export const MOCK_ASR_MODEL_ID = 'mock-asr-test-stub';
export const MOCK_ASR_TEXT = '[mock-asr 显式测试桩]';

export type AsrBackend = 'sherpa' | 'mock';

export const AsrParaformerInputSchema = z
  .object({
    wavPath: z.string().optional(),
    samplesBase64: z.string().optional(),
    sampleRate: z.number().int().positive().optional(),
    termCorrections: z.record(z.string(), z.string()).optional(),
    backend: z.enum(['sherpa', 'mock']).optional(),
    modelDir: z.string().optional(),
  })
  .refine((v) => (v.wavPath !== undefined) !== (v.samplesBase64 !== undefined), {
    message: 'exactly one of wavPath or samplesBase64 is required',
  });

export type AsrParaformerInput = z.infer<typeof AsrParaformerInputSchema>;

export interface AsrRunContext {
  signal?: AbortSignal;
  modelDir?: string;
  opId?: string;
  [key: string]: unknown;
}

export interface AsrOptions {
  backend?: AsrBackend;
  modelDir?: string;
  numThreads?: number;
  segmentOptions?: SegmentByEnergyOptions;
}

export interface AudioSegment {
  startSec: number;
  endSec: number;
  samples: Float32Array;
}

export interface SegmentByEnergyOptions {
  minSilenceMs?: number;
  maxSegmentSec?: number;
  overlapSec?: number;
  silenceRatio?: number;
  minNoiseFloor?: number;
}

/**
 * Built-in physical terminology homophone/misrecognition corrections.
 * Keys are erroneous strings produced by ASR; values are canonical terms.
 */
export const DEFAULT_TERM_CORRECTIONS: Record<string, string> = {
  激光遇冷: '激光制冷',
  波瑟爱因斯坦: '玻色爱因斯坦',
  波色爱因斯坦: '玻色爱因斯坦',
  玻色爱因思坦凝聚: '玻色爱因斯坦凝聚',
  玻色爱因斯坦凝集: '玻色爱因斯坦凝聚',
  爱因思坦凝聚: '爱因斯坦凝聚',
  冷元子: '冷原子',
  冷院子: '冷原子',
  冷原字: '冷原子',
  超冷原字气: '超冷原子气',
  激光致冷: '激光制冷',
  磁光井: '磁光阱',
  光精格: '光晶格',
  超流姓: '超流性',
  量子纠禅: '量子纠缠',
  费米聚并: '费米简并',
  莫特绝源体: '莫特绝缘体',
  李德伯原子: '里德伯原子',
};

export function encodeWavPcm16(samples: ArrayLike<number>, sampleRate: number, channels = 1): Buffer {
  const ch = Math.max(1, Math.floor(channels));
  const frames = samples.length;
  const dataBytes = frames * ch * 2;
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM format tag 1
  buf.writeUInt16LE(ch, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * ch * 2, 28);
  buf.writeUInt16LE(ch * 2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataBytes, 40);
  let offset = 44;
  for (let i = 0; i < frames; i++) {
    const v = Math.max(-1, Math.min(1, Number(samples[i]) || 0));
    const int16 = v < 0 ? Math.round(v * 32768) : Math.round(v * 32767);
    for (let c = 0; c < ch; c++) {
      buf.writeInt16LE(int16, offset);
      offset += 2;
    }
  }
  return buf;
}

export function writeWavPcm16(filePath: string, samples: ArrayLike<number>, sampleRate?: number): Buffer;
export function writeWavPcm16(samples: ArrayLike<number>, sampleRate: number, filePath?: string): Buffer;
export function writeWavPcm16(a: unknown, b: unknown, c?: unknown): Buffer {
  let filePath: string | undefined;
  let samples: ArrayLike<number>;
  let sampleRate: number | undefined;
  if (typeof a === 'string') {
    filePath = a;
    samples = b as ArrayLike<number>;
    sampleRate = typeof c === 'number' ? c : 16000;
  } else {
    samples = a as ArrayLike<number>;
    sampleRate = Number(b);
    filePath = typeof c === 'string' ? c : undefined;
  }
  const buf = encodeWavPcm16(samples, sampleRate ?? 16000);
  if (filePath) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, buf);
  }
  return buf;
}

export function readWavPcm16(filePathOrBuffer: string | Uint8Array): {
  samples: Float32Array;
  sampleRate: number;
  channels: number;
  bitsPerSample: number;
} {
  const buf: Buffer =
    typeof filePathOrBuffer === 'string' ? fs.readFileSync(filePathOrBuffer) : Buffer.from(filePathOrBuffer);
  if (buf.length < 12 || buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') {
    throw new PigException('PIG_INVALID_ARGUMENT', 'Not a valid RIFF/WAVE file', { retryable: false });
  }

  let fmtOffset = -1;
  let fmtSize = 0;
  let dataOffset = -1;
  let dataSize = 0;

  let offset = 12;
  while (offset + 8 <= buf.length) {
    const chunkId = buf.toString('ascii', offset, offset + 4);
    const chunkSize = buf.readUInt32LE(offset + 4);
    const payloadStart = offset + 8;
    if (chunkId === 'fmt ') {
      fmtOffset = payloadStart;
      fmtSize = Math.min(chunkSize, Math.max(0, buf.length - payloadStart));
    } else if (chunkId === 'data') {
      dataOffset = payloadStart;
      dataSize = Math.min(chunkSize, Math.max(0, buf.length - payloadStart));
    }
    offset = payloadStart + chunkSize + (chunkSize % 2);
  }

  if (fmtOffset < 0 || fmtSize < 16 || dataOffset < 0) {
    throw new PigException('PIG_INVALID_ARGUMENT', 'WAV file missing fmt or data chunk', { retryable: false });
  }

  const audioFormat = buf.readUInt16LE(fmtOffset);
  const channels = buf.readUInt16LE(fmtOffset + 2);
  const sampleRate = buf.readUInt32LE(fmtOffset + 4);
  const bitsPerSample = buf.readUInt16LE(fmtOffset + 14);

  if (channels < 1) {
    throw new PigException('PIG_INVALID_ARGUMENT', `Invalid WAV channel count: ${channels}`, { retryable: false });
  }
  if (bitsPerSample !== 16 || (audioFormat !== 1 && audioFormat !== 0xfffe)) {
    throw new PigException(
      'PIG_INVALID_ARGUMENT',
      `Only 16-bit PCM WAV is supported (got format=${audioFormat}, bits=${bitsPerSample})`,
      { retryable: false },
    );
  }

  const frameCount = Math.floor(dataSize / (channels * 2));
  const samples = new Float32Array(frameCount);
  let p = dataOffset;
  for (let i = 0; i < frameCount; i++) {
    let sum = 0;
    for (let c = 0; c < channels; c++) {
      sum += buf.readInt16LE(p);
      p += 2;
    }
    samples[i] = Math.max(-1, Math.min(1, sum / (32768 * channels)));
  }

  return { samples, sampleRate, channels, bitsPerSample };
}

export function resampleLinear(samples: Float32Array, fromRate: number, toRate: number): Float32Array {
  if (fromRate <= 0 || toRate <= 0) {
    throw new PigException('PIG_INVALID_ARGUMENT', 'Sample rates must be positive', { retryable: false });
  }
  if (fromRate === toRate || samples.length === 0) {
    return new Float32Array(samples);
  }
  const outLen = Math.max(1, Math.round((samples.length * toRate) / fromRate));
  const out = new Float32Array(outLen);
  for (let i = 0; i < outLen; i++) {
    const pos = (i * fromRate) / toRate;
    const idx0 = Math.floor(pos);
    const frac = pos - idx0;
    const a = samples[Math.min(idx0, samples.length - 1)] as number;
    const b = samples[Math.min(idx0 + 1, samples.length - 1)] as number;
    out[i] = a + (b - a) * frac;
  }
  return out;
}

export function segmentByEnergy(
  samples: Float32Array,
  sampleRate: number,
  opts?: SegmentByEnergyOptions,
): AudioSegment[] {
  if (!samples || samples.length === 0) return [];
  const minSilenceSec = (opts?.minSilenceMs ?? 400) / 1000;
  const maxSegmentSec = opts?.maxSegmentSec ?? 25;
  const overlapSec = Math.min(opts?.overlapSec ?? 0.8, maxSegmentSec * 0.5);
  const silenceRatio = opts?.silenceRatio ?? 0.06;
  const minNoiseFloor = opts?.minNoiseFloor ?? 0.002;

  const frameSize = Math.max(1, Math.round(sampleRate * 0.02));
  const numFrames = Math.ceil(samples.length / frameSize);
  const rms = new Float64Array(numFrames);
  let maxRms = 0;
  for (let f = 0; f < numFrames; f++) {
    const start = f * frameSize;
    const end = Math.min(samples.length, start + frameSize);
    let sumSq = 0;
    for (let i = start; i < end; i++) {
      const v = samples[i] as number;
      sumSq += v * v;
    }
    const val = Math.sqrt(sumSq / Math.max(1, end - start));
    rms[f] = val;
    if (val > maxRms) maxRms = val;
  }

  if (maxRms <= 0) return [];
  const threshold = Math.max(maxRms * silenceRatio, minNoiseFloor);

  // Find midpoints of maximal silent runs longer than minSilenceSec.
  const boundaries: number[] = [];
  let f = 0;
  while (f < numFrames) {
    if ((rms[f] as number) <= threshold) {
      const runStartFrame = f;
      while (f < numFrames && (rms[f] as number) <= threshold) f++;
      const runEndFrame = f;
      const silenceSec = ((runEndFrame - runStartFrame) * frameSize) / sampleRate;
      const runStartSample = runStartFrame * frameSize;
      const runEndSample = Math.min(samples.length, runEndFrame * frameSize);
      if (silenceSec > minSilenceSec && runStartSample > 0 && runEndSample < samples.length) {
        boundaries.push(Math.floor((runStartSample + runEndSample) / 2));
      }
    } else {
      f++;
    }
  }

  const edges = [0, ...boundaries, samples.length];
  const overlapSamples = Math.round(overlapSec * sampleRate);
  const maxSegmentSamples = Math.max(frameSize, Math.round(maxSegmentSec * sampleRate));

  const baseIntervals: Array<[number, number]> = [];
  for (let i = 0; i < edges.length - 1; i++) {
    const s = edges[i] as number;
    const e = edges[i + 1] as number;
    if (e <= s) continue;
    // Check interval contains non-silent speech (avoid pure-silence intervals).
    const fStart = Math.floor(s / frameSize);
    const fEnd = Math.max(fStart + 1, Math.ceil(e / frameSize));
    let intervalMax = 0;
    for (let k = fStart; k < Math.min(numFrames, fEnd); k++) {
      if ((rms[k] as number) > intervalMax) intervalMax = rms[k] as number;
    }
    if (intervalMax <= threshold) continue;

    const segStart = baseIntervals.length === 0 ? s : Math.max(0, s - overlapSamples);
    baseIntervals.push([segStart, e]);
  }

  // Subdivide any over-long intervals so every emitted segment is <= maxSegmentSec.
  const finalIntervals: Array<[number, number]> = [];
  const step = Math.max(1, maxSegmentSamples - overlapSamples);
  for (const [s, e] of baseIntervals) {
    if (e - s <= maxSegmentSamples) {
      finalIntervals.push([s, e]);
    } else {
      let cur = s;
      while (cur < e) {
        const segEnd = Math.min(e, cur + maxSegmentSamples);
        finalIntervals.push([cur, segEnd]);
        if (segEnd >= e) break;
        cur += step;
      }
    }
  }

  const result: AudioSegment[] = [];
  for (const [startSample, rawEnd] of finalIntervals) {
    const startSec = Math.round((startSample / sampleRate) * 1000) / 1000;
    const endSec = Math.round((rawEnd / sampleRate) * 1000) / 1000;
    result.push({
      startSec,
      endSec,
      samples: samples.slice(startSample, rawEnd),
    });
  }
  return result;
}

export function longestCommonOverlapSuffixPrefix(prevText: string, nextText: string): number {
  if (!prevText || !nextText) return 0;
  const maxK = Math.min(prevText.length, nextText.length);
  for (let k = maxK; k >= 1; k--) {
    if (prevText.slice(prevText.length - k) === nextText.slice(0, k)) return k;
  }
  return 0;
}

export function mergeSegmentTexts(texts: string[]): string {
  let acc = '';
  for (const raw of texts) {
    const next = (raw ?? '').trim();
    if (!next) continue;
    if (!acc) {
      acc = next;
      continue;
    }
    const overlap = longestCommonOverlapSuffixPrefix(acc, next);
    acc += next.slice(overlap);
  }
  return acc;
}

export function applyTermCorrections(
  text: string,
  table?: Record<string, string>,
): { text: string; correctionsApplied: string[]; correctionDetails: Array<{ from: string; to: string; count: number }> } {
  const merged: Record<string, string> = { ...DEFAULT_TERM_CORRECTIONS, ...(table ?? {}) };
  const entries = Object.entries(merged)
    .filter(([from, to]) => from && to && from !== to)
    .sort((a, b) => b[0].length - a[0].length || a[0].localeCompare(b[0]));

  let current = text ?? '';
  const correctionsApplied: string[] = [];
  const correctionDetails: Array<{ from: string; to: string; count: number }> = [];
  for (const [from, to] of entries) {
    if (!current.includes(from)) continue;
    const parts = current.split(from);
    const count = parts.length - 1;
    current = parts.join(to);
    if (!correctionsApplied.includes(to)) correctionsApplied.push(to);
    correctionDetails.push({ from, to, count });
  }
  return { text: current, correctionsApplied, correctionDetails };
}

function decodeFloat32Base64(b64: string): Float32Array {
  const buf = Buffer.from(b64, 'base64');
  const aligned = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
  const byteLen = aligned.byteLength - (aligned.byteLength % 4);
  return new Float32Array(aligned, 0, Math.floor(byteLen / 4));
}

export class AsrParaformerUnit implements ComputeUnitSpec<AsrParaformerInput, Record<string, unknown>> {
  static readonly unitId = '@pig/unit-asr-paraformer';
  readonly unitId = '@pig/unit-asr-paraformer';
  static readonly capabilityId = 'ai.pig.asr.transcribe';
  readonly capabilityId = 'ai.pig.asr.transcribe';
  readonly modelKey = 'asr-paraformer-zh-int8';
  static readonly computeProfile = { cpuThreadsDefault: 2, estimatedRamMb: 512, loadWattsHint: 20 };
  readonly computeProfile = { cpuThreadsDefault: 2, estimatedRamMb: 512, loadWattsHint: 20 };

  readonly defaultBackend: AsrBackend;
  readonly modelDir?: string;
  readonly numThreads: number;
  readonly segmentOptions: SegmentByEnergyOptions;
  private recognizer: { recognizer: unknown; modelDir: string } | null = null;

  constructor(opts?: AsrOptions) {
    this.defaultBackend = opts?.backend ?? 'sherpa';
    this.modelDir = opts?.modelDir;
    this.numThreads = opts?.numThreads ?? 2;
    this.segmentOptions = opts?.segmentOptions ?? {};
  }

  getModelId(backend: AsrBackend = this.defaultBackend): string {
    return backend === 'mock' ? MOCK_ASR_MODEL_ID : ASR_MODEL_ID;
  }

  validateInput(input: unknown): AsrParaformerInput {
    try {
      return AsrParaformerInputSchema.parse(input);
    } catch (err) {
      throw toPigException(err);
    }
  }

  private loadSamples16k(parsed: AsrParaformerInput): Float32Array {
    let samples: Float32Array;
    let rate: number;
    if (parsed.wavPath !== undefined) {
      const wav = readWavPcm16(parsed.wavPath);
      samples = wav.samples;
      rate = wav.sampleRate;
    } else {
      samples = decodeFloat32Base64(parsed.samplesBase64 ?? '');
      rate = parsed.sampleRate ?? ASR_SAMPLE_RATE;
    }
    return rate === ASR_SAMPLE_RATE ? samples : resampleLinear(samples, rate, ASR_SAMPLE_RATE);
  }

  private async getSherpaRecognizer(modelDir: string): Promise<unknown> {
    const modelFile = path.join(modelDir, 'model.int8.onnx');
    const tokensFile = path.join(modelDir, 'tokens.txt');
    const missing =
      !modelDir ||
      !fs.existsSync(modelDir) ||
      !fs.existsSync(modelFile) ||
      !fs.existsSync(tokensFile);

    const pkgName = process.env.PIG_SHERPA_MODULE_PATH || 'sherpa-onnx-node';
    if (missing) {
      // Still check runtime presence for accurate error message, but always throw PIG_CAPABILITY_UNAVAILABLE.
      throw new PigException(
        'PIG_CAPABILITY_UNAVAILABLE',
        `Paraformer ASR model files missing (requires model.int8.onnx and tokens.txt in modelDir): ${modelDir}`,
        {
          retryable: true,
          details: { reason: 'asr_model_or_runtime_missing', modelDir },
        },
      );
    }

    if (this.recognizer && this.recognizer.modelDir === modelDir) {
      return this.recognizer.recognizer;
    }

    let sherpaMod: Record<string, unknown>;
    try {
      sherpaMod = (await import(/* @vite-ignore */ pkgName)) as Record<string, unknown>;
    } catch (err) {
      throw new PigException(
        'PIG_CAPABILITY_UNAVAILABLE',
        'sherpa-onnx-node runtime is not installed on this node',
        {
          cause: err,
          retryable: true,
          details: { reason: 'asr_model_or_runtime_missing', modelDir },
        },
      );
    }
    const sherpa = ((sherpaMod.default ?? sherpaMod) as Record<string, unknown>) ?? {};
    const OfflineRecognizer = (sherpa.OfflineRecognizer ?? sherpaMod.OfflineRecognizer) as
      | (new (config: unknown) => unknown)
      | undefined;
    if (typeof OfflineRecognizer !== 'function') {
      throw new PigException('PIG_CAPABILITY_UNAVAILABLE', 'sherpa-onnx-node OfflineRecognizer export not found', {
        retryable: true,
        details: { reason: 'asr_model_or_runtime_missing' },
      });
    }

    // Exact config layout verified against sherpa-onnx-node@2.0.4 (tech spec §2.2).
    const config = {
      featConfig: { sampleRate: ASR_SAMPLE_RATE, featureDim: 80 },
      modelConfig: {
        paraformer: { model: modelFile },
        tokens: tokensFile,
        numThreads: this.numThreads,
        provider: 'cpu',
        debug: false,
      },
    };
    const recognizer = new OfflineRecognizer(config);
    this.recognizer = { recognizer, modelDir };
    return recognizer;
  }

  async run(input: unknown, ctx?: AsrRunContext): Promise<Record<string, unknown>> {
    const parsed = this.validateInput(input);
    const backend: AsrBackend = parsed.backend ?? this.defaultBackend;

    if (backend === 'mock') {
      let segCount = 1;
      try {
        const samples16k = this.loadSamples16k(parsed);
        segCount = segmentByEnergy(samples16k, ASR_SAMPLE_RATE, this.segmentOptions).length;
      } catch {
        segCount = 1;
      }
      return {
        text: MOCK_ASR_TEXT,
        rawText: MOCK_ASR_TEXT,
        modelId: MOCK_ASR_MODEL_ID,
        isMock: true,
        segments: segCount,
        correctionsApplied: [],
        correctionDetails: [],
      };
    }

    const modelDir = ctx?.modelDir ?? parsed.modelDir ?? this.modelDir;
    if (!modelDir) {
      throw new PigException('PIG_CAPABILITY_UNAVAILABLE', 'Paraformer ASR modelDir is not configured', {
        retryable: true,
        details: { reason: 'asr_model_or_runtime_missing', modelDir: null },
      });
    }

    const recognizer = (await this.getSherpaRecognizer(modelDir)) as {
      createStream: () => { acceptWaveform: (arg: { samples: Float32Array; sampleRate: number }) => void };
      decode: (stream: unknown) => void;
      getResult: (stream: unknown) => { text?: string };
    };

    const samples16k = this.loadSamples16k(parsed);
    let segments = segmentByEnergy(samples16k, ASR_SAMPLE_RATE, this.segmentOptions);
    if (segments.length === 0 && samples16k.length > 0) {
      segments = [{ startSec: 0, endSec: samples16k.length / ASR_SAMPLE_RATE, samples: samples16k }];
    }

    const segTexts: string[] = [];
    for (const seg of segments) {
      if (ctx?.signal?.aborted) {
        throw new PigException('PIG_CANCELLED', 'ASR transcription cancelled', { retryable: false });
      }
      const stream = recognizer.createStream();
      stream.acceptWaveform({ samples: seg.samples, sampleRate: ASR_SAMPLE_RATE });
      recognizer.decode(stream);
      const res = recognizer.getResult(stream);
      segTexts.push((res?.text ?? '').trim());
    }

    const rawText = mergeSegmentTexts(segTexts);
    const corrected = applyTermCorrections(rawText, parsed.termCorrections);
    return {
      text: corrected.text,
      rawText,
      segments: segments.length,
      modelId: ASR_MODEL_ID,
      isMock: false,
      correctionsApplied: corrected.correctionsApplied,
      correctionDetails: corrected.correctionDetails,
    };
  }
}

const defaultUnit = new AsrParaformerUnit();
export const asrParaformerUnit = defaultUnit;
export const unit = defaultUnit;

export function createUnit(opts?: AsrOptions): AsrParaformerUnit {
  return new AsrParaformerUnit(opts);
}

export const operations = {
  transcribe: (input: unknown, ctx?: AsrRunContext) => defaultUnit.run(input, ctx),
};

export default defaultUnit;
