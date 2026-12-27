/**
 * 注入脚本 3：长音频/会议文件切句转写与归档 speech.transcribe_file
 * WAV 安全读取 -> model.segmentWav 静音切句 -> 逐段（并发<=2）ASR -> [mm:ss] 时间戳全文
 * -> 可选 LLM 会议纪要（dataFlow 默认 owned_nodes_only，失败不阻断）-> DataCore namespace 'meetings' Object 归档。
 * 仅 import node:* 内置模块与本插件目录内相对路径文件。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { parseWavPcm16, encodeWavPcm16, readSafeWavFile } from '../model/wav-utils.mjs';

function stripDataUrl(b64) {
  if (typeof b64 !== 'string') return b64;
  const idx = b64.indexOf('base64,');
  return b64.startsWith('data:') && idx >= 0 ? b64.slice(idx + 7) : b64;
}

function formatTimestamp(ms) {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const mm = String(Math.floor(totalSec / 60)).padStart(2, '0');
  const ss = String(totalSec % 60).padStart(2, '0');
  return `[${mm}:${ss}]`;
}

async function mapWithConcurrency(items, limit, fn) {
  const out = new Array(items.length);
  let nextIdx = 0;
  async function worker() {
    while (nextIdx < items.length) {
      const i = nextIdx++;
      out[i] = await fn(items[i], i);
    }
  }
  const workers = [];
  for (let w = 0; w < Math.max(1, Math.min(limit, items.length)); w++) workers.push(worker());
  await Promise.all(workers);
  return out;
}

export async function run(input = {}, ctx) {
  const model = await ctx.models.get('speech-model');

  let wavBuffer;
  if (input.wavPath) {
    wavBuffer = readSafeWavFile(input.wavPath);
  } else if (input.audioBase64) {
    wavBuffer = Buffer.from(stripDataUrl(input.audioBase64), 'base64');
  } else {
    const err = new Error('speech.transcribe_file requires wavPath or audioBase64');
    err.code = 'PIG_INVALID_ARGUMENT';
    throw err;
  }

  const parsed = parseWavPcm16(wavBuffer);
  const durationMs = Math.round(parsed.durationMs);

  if (durationMs <= 0 || parsed.totalSamples <= 0) {
    return {
      ok: false,
      emptyTranscript: true,
      transcript: '',
      segmentsCount: 0,
      durationMs: Math.max(0, durationMs),
      summary: null,
      objectRef: null,
      archived: false,
      modelInstanceId: model.instanceId,
      sharedModel: true,
      isMock: false,
    };
  }

  let segments = model.segmentWav(wavBuffer, input.segmentOptions || {});
  if (!Array.isArray(segments)) segments = [];

  let workSegments;
  if (segments.length === 0) {
    workSegments = [{ startMs: 0, endMs: durationMs, pcmBase64: parsed.pcmBytes.toString('base64'), durationMs }];
  } else {
    workSegments = segments;
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-file-transcribe-'));
  let segResults;
  try {
    segResults = await mapWithConcurrency(workSegments, 2, async (seg, idx) => {
      const pcm = Buffer.from(seg.pcmBase64, 'base64');
      const wavFile = path.join(tmpDir, `seg_${String(idx).padStart(4, '0')}.wav`);
      fs.writeFileSync(wavFile, encodeWavPcm16(pcm, parsed.sampleRate, parsed.numChannels));
      try {
        const r = await model.asr(wavFile);
        return { startMs: seg.startMs, endMs: seg.endMs, text: r.text };
      } finally {
        try { fs.unlinkSync(wavFile); } catch { /* ignore */ }
      }
    });
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }

  const transcript = segResults
    .filter((s) => s.text && s.text.trim().length > 0)
    .map((s) => `${formatTimestamp(s.startMs)} ${s.text.trim()}`)
    .join('\n');

  const emptyTranscript = transcript.trim().length === 0;
  const cfg = (await ctx.getConfig?.()) || {};
  const dataFlow = input.dataFlow || cfg.dataFlow || 'owned_nodes_only';

  let summary = null;
  if (!emptyTranscript && input.summarize !== false && ctx.services?.provider && typeof ctx.services.provider.complete === 'function') {
    try {
      const r = await ctx.services.provider.complete({
        messages: [
          { role: 'system', content: '你是会议纪要助手。根据语音转写输出 3-6 条核心要点与明确待办事项（中文、精炼 Markdown 列表）。只依据提供的转写文本，不得编造未提及的事实。' },
          { role: 'user', content: transcript },
        ],
        dataFlow,
        maxTokens: 800,
        temperature: 0.2,
      });
      summary = typeof r === 'string' ? r : String(r?.content ?? r?.text ?? '') || null;
    } catch {
      summary = null;
    }
  }

  let objectRef = null;
  if (!emptyTranscript && ctx.services?.dataCore && typeof ctx.services.dataCore.createObject === 'function') {
    try {
      const now = new Date();
      const record = {
        title: input.filename || `meeting-${now.toISOString()}`,
        filename: input.filename || null,
        createdAt: now.toISOString(),
        durationMs,
        segmentsCount: workSegments.length,
        transcript,
        summary,
        dataFlow,
        modelInstanceId: model.instanceId,
      };
      // 必须 await：子进程沙箱中 dataCore.createObject 是异步 RPC（避免走同步兼容桥慢路径）
      const created = await ctx.services.dataCore.createObject({
        namespace: 'meetings',
        logicalPath: `/transcripts/${now.getTime()}-${crypto.randomBytes(3).toString('hex')}.json`,
        kind: 'structured_record',
        mimeType: 'application/json',
        data: Buffer.from(JSON.stringify(record, null, 2), 'utf8'),
        tags: ['meeting_transcript', 'official.speech-suite'],
        attrs: input.filename ? { filename: String(input.filename).slice(0, 120) } : undefined,
      });
      if (typeof created === 'string' && created) objectRef = created;
      else if (created?.ref) objectRef = String(created.ref);
      else if (created?.objectRef) objectRef = String(created.objectRef);
      else if (created?.namespace && created?.objectId) objectRef = `pig://${created.namespace}/${created.objectId}`;
      else if (created?.objectId) objectRef = `pig://meetings/${created.objectId}`;
    } catch {
      objectRef = null;
    }
  }

  return {
    ok: !emptyTranscript,
    emptyTranscript,
    transcript,
    segmentsCount: workSegments.length,
    durationMs,
    summary,
    objectRef,
    archived: Boolean(objectRef),
    dataFlow,
    modelInstanceId: model.instanceId,
    sharedModel: true,
    isMock: false,
  };
}
