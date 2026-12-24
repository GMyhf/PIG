/**
 * 注入脚本 1：语音输入转写 speech.transcribe
 * 仅 import node:* 内置模块或本插件目录内相对路径文件（零裸包依赖）。
 */

function stripDataUrl(b64) {
  if (typeof b64 !== 'string') return b64;
  const idx = b64.indexOf('base64,');
  return b64.startsWith('data:') && idx >= 0 ? b64.slice(idx + 7) : b64;
}

export async function run(input = {}, ctx) {
  const model = await ctx.models.get('speech-model');

  if (typeof input.text === 'string' && input.text.length > 0) {
    return {
      ok: true,
      text: input.text,
      source: 'speech.transcribe',
      fromText: true,
      modelInstanceId: model.instanceId,
      sharedModel: true,
      isMock: false,
    };
  }

  if (!input.wavPath && !input.audioBase64) {
    const err = new Error('speech.transcribe requires wavPath, audioBase64, or text');
    err.code = 'PIG_INVALID_ARGUMENT';
    throw err;
  }

  const target = input.wavPath ? input.wavPath : Buffer.from(stripDataUrl(input.audioBase64), 'base64');
  const r = await model.asr(target);
  return {
    ok: true,
    text: r.text,
    source: 'speech.transcribe',
    fromText: false,
    modelInstanceId: model.instanceId,
    sharedModel: true,
    isMock: false,
  };
}
