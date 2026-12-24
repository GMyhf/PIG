import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  AsrParaformerUnit,
  readWavPcm16,
  writeWavPcm16,
  resampleLinear,
  segmentByEnergy,
  longestCommonOverlapSuffixPrefix,
  mergeSegmentTexts,
  applyTermCorrections,
  createUnit,
  operations,
  MOCK_ASR_TEXT,
} from '../src/index.js';

const tmpDirs: string[] = [];
function makeTmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-asr-test-'));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const d = tmpDirs.pop()!;
    try {
      fs.rmSync(d, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
});

function sineBurst(freq: number, seconds: number, sampleRate: number, amp = 0.5): Float32Array {
  const n = Math.round(seconds * sampleRate);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) out[i] = amp * Math.sin((2 * Math.PI * freq * i) / sampleRate);
  return out;
}

function concatFloat32(...arrays: Float32Array[]): Float32Array {
  const total = arrays.reduce((s, a) => s + a.length, 0);
  const out = new Float32Array(total);
  let off = 0;
  for (const a of arrays) {
    out.set(a, off);
    off += a.length;
  }
  return out;
}

function makeSyntheticAudio() {
  const sr = 16000;
  const silence = (sec: number) => new Float32Array(Math.round(sec * sr));
  // 0.3s silence + 1.2s tone1 + 0.6s silence + 1.2s tone2 + 0.3s silence
  const samples = concatFloat32(
    silence(0.3),
    sineBurst(440, 1.2, sr),
    silence(0.6),
    sineBurst(660, 1.2, sr),
    silence(0.3),
  );
  return { samples, sampleRate: sr };
}

describe('@pig/unit-asr-paraformer', () => {
  it('writes and reads 16-bit PCM WAV accurately', () => {
    const dir = makeTmpDir();
    const wavPath = path.join(dir, 'fixture.wav');
    const { samples, sampleRate } = makeSyntheticAudio();
    const written = writeWavPcm16(wavPath, samples, sampleRate);
    expect(Buffer.isBuffer(written)).toBe(true);

    const decoded = readWavPcm16(wavPath);
    expect(decoded.sampleRate).toBe(16000);
    expect(decoded.samples.length).toBe(samples.length);
    expect(Math.max(...decoded.samples.map((v) => Math.abs(v)))).toBeCloseTo(0.5, 2);
  });

  it('handles WAV fmt extension bytes and odd-sized non-data chunks', () => {
    const sr = 16000;
    const mono = sineBurst(300, 0.2, sr, 0.25);
    const base = writeWavPcm16(mono, sr);
    // Build a WAV with extra 18-byte fmt chunk + extra JUNK chunk with odd size + pad byte.
    const fmtSize = 18;
    const junkSize = 3;
    const dataSize = mono.length * 2;
    const totalSize = 12 + (8 + fmtSize) + (8 + junkSize + 1) + (8 + dataSize);
    const buf = Buffer.alloc(totalSize);
    buf.write('RIFF', 0);
    buf.writeUInt32LE(totalSize - 8, 4);
    buf.write('WAVE', 8);
    let o = 12;
    buf.write('fmt ', o);
    buf.writeUInt32LE(fmtSize, o + 4);
    buf.writeUInt16LE(1, o + 8);
    buf.writeUInt16LE(1, o + 10);
    buf.writeUInt32LE(sr, o + 12);
    buf.writeUInt32LE(sr * 2, o + 16);
    buf.writeUInt16LE(2, o + 20);
    buf.writeUInt16LE(16, o + 22);
    buf.writeUInt16LE(0, o + 24); // cbSize
    o += 8 + fmtSize;
    buf.write('JUNK', o);
    buf.writeUInt32LE(junkSize, o + 4);
    buf.writeUInt8(1, o + 8);
    buf.writeUInt8(2, o + 9);
    buf.writeUInt8(3, o + 10);
    o += 8 + junkSize + 1; // includes 1 pad byte
    buf.write('data', o);
    buf.writeUInt32LE(dataSize, o + 4);
    base.copy(buf, o + 8, 44);
    const decoded = readWavPcm16(buf);
    expect(decoded.sampleRate).toBe(sr);
    expect(decoded.samples.length).toBe(mono.length);
  });

  it('resampleLinear changes sample count and preserves shape', () => {
    const { samples } = makeSyntheticAudio();
    const at8k = resampleLinear(samples, 16000, 8000);
    expect(at8k.length).toBe(Math.round(samples.length / 2));
    const back16k = resampleLinear(at8k, 8000, 16000);
    expect(Math.abs(back16k.length - samples.length)).toBeLessThanOrEqual(1);
  });

  it('segmentByEnergy splits across 0.6s silence into >=2 overlapping segments and caps maxSegmentSec', () => {
    const { samples, sampleRate } = makeSyntheticAudio();
    const segs = segmentByEnergy(samples, sampleRate);
    expect(segs.length).toBeGreaterThanOrEqual(2);
    expect(segs[0]!.endSec).toBeGreaterThan(segs[0]!.startSec);
    // Adjacent segments overlap by overlapSec (default 0.8s)
    expect(segs[1]!.startSec).toBeLessThan(segs[0]!.endSec);

    const capped = segmentByEnergy(samples, sampleRate, { maxSegmentSec: 0.8, overlapSec: 0.2, minSilenceMs: 400 });
    for (const s of capped) {
      expect(s.endSec - s.startSec).toBeLessThanOrEqual(0.85);
    }
  });

  it('longestCommonOverlapSuffixPrefix + mergeSegmentTexts deduplicate seam text', () => {
    expect(longestCommonOverlapSuffixPrefix('今天我们讲冷原子物理', '冷原子物理的基本概念')).toBe(5);
    expect(mergeSegmentTexts(['今天我们讲冷原子物理', '冷原子物理的基本概念'])).toBe(
      '今天我们讲冷原子物理的基本概念',
    );
  });

  it('applyTermCorrections applies default and custom physical term corrections', () => {
    const res = applyTermCorrections('玻色爱因思坦凝聚与冷元子气，激光致冷很重要', { 冷元子: '冷原子' });
    expect(res.text).toContain('玻色爱因斯坦凝聚');
    expect(res.text).not.toContain('玻色爱因思坦凝聚');
    expect(res.text).toContain('冷原子');
    expect(res.text).toContain('激光制冷');
    expect(res.correctionsApplied.length).toBeGreaterThanOrEqual(2);
  });

  it('mock backend only runs when explicitly enabled and returns honest stub metadata', async () => {
    const { samples, sampleRate } = makeSyntheticAudio();
    const samplesBase64 = Buffer.from(samples.buffer, samples.byteOffset, samples.byteLength).toString('base64');
    const unit = new AsrParaformerUnit({ backend: 'mock' });
    expect(unit.unitId).toBe('@pig/unit-asr-paraformer');
    expect(unit.capabilityId).toBe('ai.pig.asr.transcribe');
    expect(unit.modelKey).toBe('asr-paraformer-zh-int8');
    const out = await unit.run({ samplesBase64, sampleRate });
    expect(out.text).toBe(MOCK_ASR_TEXT);
    expect(out.modelId).toBe('mock-asr-test-stub');
    expect(out.isMock).toBe(true);
    expect(Number(out.segments)).toBeGreaterThanOrEqual(2);
    expect(() => JSON.stringify(out)).not.toThrow();

    const viaCreate = createUnit({ backend: 'mock' });
    expect((await viaCreate.run({ samplesBase64, sampleRate, backend: 'mock' })).isMock).toBe(true);
  });

  it('sherpa backend (default) throws PIG_CAPABILITY_UNAVAILABLE when model/runtime missing, never mocks', async () => {
    const { samples, sampleRate } = makeSyntheticAudio();
    const dir = makeTmpDir();
    const wavPath = path.join(dir, 'in.wav');
    writeWavPcm16(wavPath, samples, sampleRate);
    const fakeModelDir = path.join(dir, 'no-model-files');

    const defaultUnit = new AsrParaformerUnit({ modelDir: fakeModelDir });
    await expect(defaultUnit.run({ wavPath })).rejects.toMatchObject({
      code: 'PIG_CAPABILITY_UNAVAILABLE',
      details: { reason: 'asr_model_or_runtime_missing' },
    });

    const sherpaUnit = createUnit({ backend: 'sherpa' });
    await expect(sherpaUnit.run({ wavPath }, { modelDir: fakeModelDir })).rejects.toMatchObject({
      code: 'PIG_CAPABILITY_UNAVAILABLE',
    });
  });

  it('operations map is loadable by Unit Host and mock per-call override works', async () => {
    const { samples, sampleRate } = makeSyntheticAudio();
    const samplesBase64 = Buffer.from(samples.buffer, samples.byteOffset, samples.byteLength).toString('base64');
    const out = await operations.transcribe({ samplesBase64, sampleRate, backend: 'mock' });
    expect(out.isMock).toBe(true);
  });
});
