/**
 * 纯 JS RIFF PCM16 WAV 解析、编码与 20ms 能量窗静音切句（无原生依赖、无网络）。
 * 仅使用 node: 内置模块。
 */
import { Buffer } from 'node:buffer';

export function parseWavPcm16(buffer) {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
  if (buf.length < 44 || buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') {
    throw new Error('invalid RIFF/WAVE audio buffer');
  }
  let offset = 12;
  let fmt = null;
  let dataChunk = null;
  while (offset + 8 <= buf.length) {
    const id = buf.toString('ascii', offset, offset + 4);
    const size = buf.readUInt32LE(offset + 4);
    const bodyStart = offset + 8;
    if (id === 'fmt ' && bodyStart + 16 <= buf.length) {
      let audioFormat = buf.readUInt16LE(bodyStart);
      if (audioFormat === 0xfffe && size >= 40 && bodyStart + 26 <= buf.length) {
        audioFormat = buf.readUInt16LE(bodyStart + 24);
      }
      fmt = {
        audioFormat,
        numChannels: buf.readUInt16LE(bodyStart + 2),
        sampleRate: buf.readUInt32LE(bodyStart + 4),
        byteRate: buf.readUInt32LE(bodyStart + 8),
        blockAlign: buf.readUInt16LE(bodyStart + 12),
        bitsPerSample: buf.readUInt16LE(bodyStart + 14),
      };
    } else if (id === 'data') {
      const dataSize = Math.max(0, Math.min(size, buf.length - bodyStart));
      dataChunk = { dataStart: bodyStart, dataSize, data: buf.subarray(bodyStart, bodyStart + dataSize) };
    }
    offset = bodyStart + size + (size % 2);
  }
  if (!fmt) throw new Error('WAV missing fmt chunk');
  if (!dataChunk) throw new Error('WAV missing data chunk');
  if (fmt.audioFormat !== 1 || fmt.bitsPerSample !== 16 || fmt.numChannels < 1) {
    throw new Error(`unsupported WAV format (expected PCM16): format=${fmt.audioFormat} bits=${fmt.bitsPerSample}`);
  }
  const frameBytes = fmt.numChannels * 2;
  const totalSamples = Math.floor(dataChunk.data.length / frameBytes);
  const mono = new Float32Array(totalSamples);
  for (let i = 0; i < totalSamples; i++) {
    let sum = 0;
    const base = i * frameBytes;
    for (let ch = 0; ch < fmt.numChannels; ch++) {
      sum += dataChunk.data.readInt16LE(base + ch * 2) / 32768;
    }
    mono[i] = sum / fmt.numChannels;
  }
  const durationMs = (totalSamples / fmt.sampleRate) * 1000;
  return {
    sampleRate: fmt.sampleRate,
    numChannels: fmt.numChannels,
    bitsPerSample: 16,
    byteRate: fmt.byteRate || fmt.sampleRate * frameBytes,
    totalSamples,
    durationMs,
    pcmBytes: dataChunk.data,
    mono,
  };
}

export function encodeWavPcm16(pcmBuffer, sampleRate = 16000, numChannels = 1) {
  const pcm = Buffer.isBuffer(pcmBuffer) ? pcmBuffer : Buffer.from(pcmBuffer || []);
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(numChannels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * numChannels * 2, 28);
  header.writeUInt16LE(numChannels * 2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

/**
 * 20ms 帧 RMS 能量自适应阈值 VAD 切分：
 * - 阈值 = max(噪声底中位数 * 3, 峰值 * 12%, 最小底噪阈值)
 * - 静音间隔 >= silenceSplitMs (默认 500ms) 切段
 * - 单段最短 minSegmentMs (默认 250ms)、上限 maxSegmentMs (默认 15000ms)
 * 返回 [{ startMs, endMs, durationMs, pcmBase64 }]
 */
export function splitWavBufferBySilence(wavBuffer, opts = {}) {
  const parsed = parseWavPcm16(wavBuffer);
  const sampleRate = parsed.sampleRate;
  const samplesPerMs = sampleRate / 1000;
  const frameMs = Number(opts.frameMs || 20);
  const frameSamples = Math.max(1, Math.round((sampleRate * frameMs) / 1000));
  const minSegmentMs = Number(opts.minSegmentMs ?? 250);
  const silenceSplitMs = Number(opts.silenceSplitMs ?? opts.maxSilenceMs ?? 500);
  const maxSegmentMs = Number(opts.maxSegmentMs ?? 15000);
  const prePadMs = Number(opts.prePadMs ?? 20);
  const postPadMs = Number(opts.postPadMs ?? 30);

  const rmsList = [];
  const totalSamples = parsed.mono.length;
  for (let s = 0; s < totalSamples; s += frameSamples) {
    const end = Math.min(totalSamples, s + frameSamples);
    let sumSq = 0;
    for (let i = s; i < end; i++) {
      const v = parsed.mono[i];
      sumSq += v * v;
    }
    rmsList.push({ rms: end > s ? Math.sqrt(sumSq / (end - s)) : 0, startMs: s / samplesPerMs, endMs: end / samplesPerMs });
  }
  if (rmsList.length === 0) return [];
  const peakRms = rmsList.reduce((m, f) => Math.max(m, f.rms), 0);
  if (peakRms <= 0) return [];

  const sorted = rmsList.map((f) => f.rms).sort((a, b) => a - b);
  const lowCount = Math.max(1, Math.floor(sorted.length * 0.3));
  const lowSlice = sorted.slice(0, lowCount);
  const noiseFloor = lowSlice[Math.floor(lowSlice.length / 2)] ?? 0;
  const threshold = Math.max(noiseFloor * Number(opts.noiseMultiplier ?? 3), peakRms * Number(opts.peakRatio ?? 0.12), Number(opts.minThreshold ?? 1e-4));

  const rawSegments = [];
  let curStartMs = null;
  let lastActiveEndMs = 0;
  for (const f of rmsList) {
    if (f.rms >= threshold) {
      if (curStartMs === null) curStartMs = Math.max(0, f.startMs - prePadMs);
      lastActiveEndMs = f.endMs;
    } else if (curStartMs !== null && f.endMs - lastActiveEndMs >= silenceSplitMs) {
      rawSegments.push({ startMs: curStartMs, endMs: Math.min(f.endMs, lastActiveEndMs + postPadMs) });
      curStartMs = null;
    }
  }
  if (curStartMs !== null) {
    rawSegments.push({ startMs: curStartMs, endMs: Math.min(parsed.durationMs, lastActiveEndMs + postPadMs) });
  }

  const pieces = [];
  for (const seg of rawSegments) {
    const dur = seg.endMs - seg.startMs;
    if (dur < minSegmentMs) continue;
    if (dur <= maxSegmentMs) {
      pieces.push(seg);
    } else {
      let cursor = seg.startMs;
      while (cursor < seg.endMs - 1) {
        const end = Math.min(seg.endMs, cursor + maxSegmentMs);
        if (end - cursor >= minSegmentMs) pieces.push({ startMs: cursor, endMs: end });
        cursor = end;
      }
    }
  }

  const bytesPerSampleFrame = parsed.numChannels * 2;
  return pieces.map((p) => {
    const s0 = Math.max(0, Math.floor(p.startMs * samplesPerMs));
    const s1 = Math.min(parsed.totalSamples, Math.ceil(p.endMs * samplesPerMs));
    const b0 = Math.min(parsed.pcmBytes.length, s0 * bytesPerSampleFrame);
    const b1 = Math.min(parsed.pcmBytes.length, Math.max(b0, s1 * bytesPerSampleFrame));
    const pcm = Buffer.from(parsed.pcmBytes.subarray(b0, b1));
    const startMsRounded = Math.round(s0 / samplesPerMs);
    const durationMs = Math.round(((b1 - b0) / bytesPerSampleFrame / sampleRate) * 1000);
    return {
      startMs: startMsRounded,
      endMs: startMsRounded + durationMs,
      durationMs,
      pcmBase64: pcm.toString('base64'),
    };
  });
}
