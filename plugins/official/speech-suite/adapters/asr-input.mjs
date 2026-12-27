/**
 * 注入脚本 1：语音输入转写 speech.transcribe
 * 仅 import node:* 内置模块或本插件目录内相对路径文件（零裸包依赖）。
 */
import { readSafeWavFile } from '../model/wav-utils.mjs';

function stripDataUrl(b64) {
  if (typeof b64 !== 'string') return b64;
  const idx = b64.indexOf('base64,');
  return b64.startsWith('data:') && idx >= 0 ? b64.slice(idx + 7) : b64;
}

export async function run(input = {}, ctx) {
  const model = await ctx.models.get('speech-model');

  if (typeof input.text === 'string' && input.text.length > 0) {
    if (input.strictAudio === true) {
      throw Object.assign(new Error('strictAudio:true 要求提供音频输入并执行 ASR，拒绝纯文本直通'), { code: 'PIG_INVALID_ARGUMENT' });
    }
    return {
      ok: true,
      text: input.text,
      transcript: input.text,
      inputMode: 'text',
      transcribedFromAudio: false,
      source: 'speech.transcribe',
      fromText: true,
      modelInstanceId: model.instanceId,
      sharedModel: true,
      isMock: false,
      note: '直接文本输入，未经语音识别',
    };
  }

  if (!input.wavPath && !input.audioBase64) {
    const err = new Error('speech.transcribe requires wavPath, audioBase64, or text');
    err.code = 'PIG_INVALID_ARGUMENT';
    throw err;
  }

  if (input.wavPath) readSafeWavFile(input.wavPath); // 校验扩展名、敏感目录与 RIFF/WAVE 头
  const target = input.wavPath ? input.wavPath : Buffer.from(stripDataUrl(input.audioBase64), 'base64');
  const r = await model.asr(target);
  return {
    ok: true,
    text: r.text,
    transcript: r.text,
    inputMode: 'audio',
    transcribedFromAudio: true,
    source: 'speech.transcribe',
    fromText: false,
    modelInstanceId: model.instanceId,
    sharedModel: true,
    isMock: false,
  };
}
