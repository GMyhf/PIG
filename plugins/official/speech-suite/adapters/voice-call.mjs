/**
 * 注入脚本 2：语音通话单轮编排 speech.voice_turn
 * VAD/ASR（输入音频） -> ChatCore 对话 -> TTS WAV base64（供 PWA/浏览器直接播放）。
 * 仅 import node:* 内置模块或本插件目录内相对路径文件。
 */

function stripDataUrl(b64) {
  if (typeof b64 !== 'string') return b64;
  const idx = b64.indexOf('base64,');
  return b64.startsWith('data:') && idx >= 0 ? b64.slice(idx + 7) : b64;
}

export async function run(input = {}, ctx) {
  const model = await ctx.models.get('speech-model');

  let transcript = typeof input.text === 'string' ? input.text.trim() : '';
  if (!transcript && (input.wavPath || input.audioBase64)) {
    const target = input.wavPath ? input.wavPath : Buffer.from(stripDataUrl(input.audioBase64), 'base64');
    const r = await model.asr(target);
    transcript = String(r.text || '').trim();
  }

  if (!transcript) {
    return {
      ok: true,
      emptyTranscript: true,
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
