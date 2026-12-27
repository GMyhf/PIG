/**
 * 注入脚本 2：语音通话单轮编排 speech.voice_turn
 * VAD 切句 -> 逐段 ASR -> 语义/标点合并 transcript -> ChatCore 对话 -> 长文本分段 TTS WAV base64。
 * 仅 import node:* 内置模块或本插件目录内相对路径文件。
 */
import { parseWavPcm16, encodeWavPcm16, readSafeWavFile } from '../model/wav-utils.mjs';

function stripDataUrl(b64) {
  if (typeof b64 !== 'string') return b64;
  const idx = b64.indexOf('base64,');
  return b64.startsWith('data:') && idx >= 0 ? b64.slice(idx + 7) : b64;
}

export function mergeTranscriptSegments(texts) {
  let out = '';
  for (const raw of texts || []) {
    const t = String(raw || '').trim();
    if (!t) continue;
    if (!out) out = t;
    else if (/[A-Za-z0-9]$/.test(out) && /^[A-Za-z0-9]/.test(t)) out += ` ${t}`;
    else if (!/[。！？!?.,，;；]$/.test(out)) out += `，${t}`;
    else out += t;
  }
  return out;
}

export async function transcribeWithVad(model, wavBuffer, segmentOptions = {}) {
  let segments = [];
  try {
    segments = model.segmentWav(wavBuffer, segmentOptions || {});
  } catch {
    segments = [];
  }
  if (!Array.isArray(segments)) segments = [];

  // 多段语音：逐段 ASR 再按语义/标点合并；单段或无切分点：整段 ASR。
  if (segments.length > 1) {
    const parsed = parseWavPcm16(wavBuffer);
    const texts = [];
    for (const seg of segments) {
      const pcm = Buffer.from(seg.pcmBase64, 'base64');
      const segWav = encodeWavPcm16(pcm, parsed.sampleRate, parsed.numChannels);
      const r = await model.asr(segWav);
      const text = String(r?.text || '').trim();
      if (text) texts.push(text);
    }
    return {
      transcript: mergeTranscriptSegments(texts),
      vadSegmentCount: segments.length,
      transcribedSegments: texts.length,
    };
  }

  const r = await model.asr(wavBuffer);
  return {
    transcript: String(r?.text || '').trim(),
    vadSegmentCount: segments.length,
    transcribedSegments: segments.length === 1 ? 1 : 0,
  };
}

export async function run(input = {}, ctx) {
  const model = await ctx.models.get('speech-model');

  let transcript = typeof input.text === 'string' ? input.text.trim() : '';
  let inputMode = transcript ? 'text' : 'audio';
  let transcribedFromAudio = false;
  let vadSegmentCount = 0;
  let transcribedSegments = 0;

  if (input.strictAudio === true && transcript && !input.wavPath && !input.audioBase64) {
    throw Object.assign(new Error('strictAudio:true 要求音频输入，拒绝纯文本直通'), { code: 'PIG_INVALID_ARGUMENT' });
  }

  if (!transcript && (input.wavPath || input.audioBase64)) {
    inputMode = 'audio';
    const wavBuffer = input.wavPath
      ? readSafeWavFile(input.wavPath)
      : Buffer.from(stripDataUrl(input.audioBase64), 'base64');
    const asrOut = await transcribeWithVad(model, wavBuffer, input.segmentOptions || {});
    transcript = asrOut.transcript;
    vadSegmentCount = asrOut.vadSegmentCount;
    transcribedSegments = asrOut.transcribedSegments;
    transcribedFromAudio = true;
  } else if (!transcript) {
    inputMode = 'none';
  }

  if (!transcript) {
    return {
      ok: true,
      emptyTranscript: true,
      inputMode,
      transcribedFromAudio,
      vadApplied: inputMode === 'audio',
      vadSegmentCount,
      transcript: '',
      reply: '',
      threadId: input.threadId ?? null,
      audioBase64: null,
      audioFormat: 'wav',
      ttsUnavailable: true,
      modelInstanceId: model.instanceId,
      sharedModel: true,
      isMock: false,
    };
  }

  const personaId = input.personaId || 'companion';
  let chatRes;
  if (ctx.services?.chat && typeof ctx.services.chat.chat === 'function') {
    chatRes = await ctx.services.chat.chat({
      text: transcript,
      threadId: input.threadId,
      personaId,
    });
  } else if (typeof ctx.services?.chatComplete === 'function') {
    const cr = await ctx.services.chatComplete({ text: transcript, threadId: input.threadId, personaId });
    chatRes = typeof cr === 'string' ? { reply: cr, threadId: input.threadId } : cr;
  } else {
    const err = new Error('chat service unavailable in runtimeServices');
    err.code = 'PIG_CAPABILITY_UNAVAILABLE';
    throw err;
  }

  const reply = String(chatRes?.reply ?? chatRes?.text ?? chatRes?.content ?? '');
  const cfg = (await ctx.getConfig()) || {};
  let tts = { audioBase64: null, ttsUnavailable: true, reason: 'tts_disabled' };
  if (cfg.ttsEnabled !== false) {
    try {
      tts = await model.tts(reply);
    } catch (err) {
      tts = { audioBase64: null, ttsUnavailable: true, reason: String(err?.message || err) };
    }
  }

  return {
    ok: true,
    emptyTranscript: false,
    inputMode,
    transcribedFromAudio,
    vadApplied: inputMode === 'audio',
    vadSegmentCount,
    transcribedSegments,
    transcript,
    reply,
    threadId: chatRes?.threadId ?? input.threadId ?? null,
    audioBase64: tts.audioBase64 || null,
    audioFormat: tts.format || 'wav',
    ttsUnavailable: Boolean(tts.ttsUnavailable),
    ttsReason: tts.ttsUnavailable ? tts.reason || null : null,
    modelInstanceId: model.instanceId,
    sharedModel: true,
    isMock: false,
  };
}
