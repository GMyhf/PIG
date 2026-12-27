/**
 * speech-model — 语音套件共享模型底座（单例由 PluginEcosystemManager.models.get 缓存）。
 *
 * createModel(init) 约定：
 * - 推荐形式：createModel({ ref, getConfig, services })，getConfig() 返回合并配置（含 ttsVoiceRegex）
 * - 兼容旧形式：createModel({ modelRef, config, services })
 *
 * 返回模型对象：
 * - instanceId: 每次 createModel 唯一字符串（证明 3 个脚本共享同一实例）
 * - asr(wavPathOrBuffer) -> { text, raw }（ASR 不可用抛 code='PIG_CAPABILITY_UNAVAILABLE'，绝不伪造文本）
 * - tts(text) -> { audioBase64, format:'wav', engine } 或失败时 { audioBase64:null, ttsUnavailable:true, reason }
 * - segmentWav(buffer, opts) -> [{ startMs, endMs, durationMs, pcmBase64 }]
 * - dispose()
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { splitWavBufferBySilence, concatWavPcm16 } from './wav-utils.mjs';

export { splitWavBufferBySilence, concatWavPcm16 };

/**
 * 将长文本按句号/问号/逗号等自然停顿切成多段（每段不超过 maxChars，默认 450 字，低于底层 600 字截断阈值）。
 * 切片为连续区间切割，segments.join('') === text.trim()（不丢字）。
 */
export function splitTtsText(text, maxChars = 450) {
  const s = String(text ?? '').trim();
  const limit = Math.max(1, Math.floor(Number(maxChars) || 450));
  if (!s) return [];
  if (s.length <= limit) return [s];
  const segments = [];
  let pos = 0;
  while (pos < s.length) {
    const remaining = s.length - pos;
    if (remaining <= limit) {
      segments.push(s.slice(pos));
      break;
    }
    let cut = pos + limit;
    const windowStr = s.slice(pos, cut);
    let best = -1;
    for (const m of windowStr.matchAll(/[。！？!?；;\n]/g)) best = m.index + 1;
    if (best >= Math.floor(limit * 0.4)) {
      cut = pos + best;
    } else {
      let comma = -1;
      for (const m of windowStr.matchAll(/[，,、：:]/g)) comma = m.index + 1;
      if (comma >= Math.floor(limit * 0.4)) {
        cut = pos + comma;
      } else {
        const lastSpace = windowStr.lastIndexOf(' ');
        if (lastSpace >= Math.floor(limit * 0.7)) cut = pos + lastSpace + 1;
      }
    }
    segments.push(s.slice(pos, cut));
    pos = cut;
  }
  return segments;
}

export const modelStats = { createdCount: 0 };

export function getModelStats() {
  return { createdCount: modelStats.createdCount };
}

function makeError(message, code) {
  const err = new Error(message);
  if (code) err.code = code;
  return err;
}

function stripDataUrl(b64) {
  if (typeof b64 !== 'string') return b64;
  const idx = b64.indexOf('base64,');
  return b64.startsWith('data:') && idx >= 0 ? b64.slice(idx + 7) : b64;
}

function psEscapeSingle(s) {
  return String(s ?? '').replace(/'/g, "''").replace(/[\r\n]+/g, ' ');
}

function runPowerShellAsync(psScript, timeoutMs = 30000) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', psScript], {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      reject(err);
      return;
    }
    let stderr = '';
    let settled = false;
    const finish = (err, out) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(out);
    };
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      finish(makeError('SAPI TTS PowerShell timed out after 30s'));
    }, timeoutMs);
    timer.unref?.();

    child.stderr?.on('data', (d) => {
      if (stderr.length < 4096) stderr += d.toString('utf8');
    });
    child.stdout?.on('data', () => {});
    child.on('error', (err) => finish(err));
    child.on('close', (code) => {
      if (code === 0) finish(null, { code });
      else finish(makeError(`powershell exited ${code}: ${stderr.trim() || 'no stderr'}`));
    });
  });
}

async function synthesizeWithWindowsSapi(text, voiceRegex, tmpDir) {
  const wavPath = path.join(tmpDir, `tts_${crypto.randomBytes(4).toString('hex')}.wav`);
  const pWav = psEscapeSingle(wavPath);
  const pText = psEscapeSingle(text);
  const pRegex = psEscapeSingle(voiceRegex || 'Chinese|Huihui|Yaoyao|zh-CN');

  // 主路径：SAPI.SpFileStream + SAPI.SpVoice（异步子进程，不阻塞 Node 主线程）
  const sapiScript = [
    "$ErrorActionPreference = 'Stop'",
    `$s = New-Object -ComObject SAPI.SpFileStream`,
    `$s.Open('${pWav}', 3, $false)`,
    `$v = New-Object -ComObject SAPI.SpVoice`,
    `$v.AudioOutputStream = $s`,
    `foreach ($voice in $v.GetVoices()) { if ($voice.GetDescription() -match '${pRegex}') { $v.Voice = $voice; break } }`,
    `$v.Speak('${pText}', 0) | Out-Null`,
    `$s.Close()`,
    `[Runtime.InteropServices.Marshal]::ReleaseComObject($v) | Out-Null`,
    `[Runtime.InteropServices.Marshal]::ReleaseComObject($s) | Out-Null`,
  ].join('; ');

  try {
    await runPowerShellAsync(sapiScript, 30000);
    if (fs.existsSync(wavPath)) {
      const buf = fs.readFileSync(wavPath);
      if (buf.length > 200 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WAVE') {
        return { audioBase64: buf.toString('base64'), format: 'wav', engine: /huihui/i.test(voiceRegex || '') ? 'sapi-huihui' : 'sapi' };
      }
    }
  } catch { /* fallback to System.Speech below */ }

  // 回退路径：System.Speech.Synthesis.SpeechSynthesizer.SetOutputToWaveFile
  const sysSpeechScript = [
    "$ErrorActionPreference = 'Stop'",
    'Add-Type -AssemblyName System.Speech',
    '$v = New-Object System.Speech.Synthesis.SpeechSynthesizer',
    `foreach ($iv in $v.GetInstalledVoices()) { if ($iv.Enabled -and ($iv.VoiceInfo.Name -match '${pRegex}' -or $iv.VoiceInfo.Culture.Name -match 'zh-CN')) { try { $v.SelectVoice($iv.VoiceInfo.Name) } catch {} ; break } }`,
    `$v.SetOutputToWaveFile('${pWav}')`,
    `$v.Speak('${pText}')`,
    `$v.SetOutputToNull()`,
    `$v.Dispose()`,
  ].join('; ');

  try {
    await runPowerShellAsync(sysSpeechScript, 30000);
    if (fs.existsSync(wavPath)) {
      const buf = fs.readFileSync(wavPath);
      if (buf.length > 200 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WAVE') {
        return { audioBase64: buf.toString('base64'), format: 'wav', engine: 'sapi' };
      }
    }
    return { audioBase64: null, ttsUnavailable: true, reason: 'SAPI produced no valid RIFF WAV output' };
  } catch (err) {
    return { audioBase64: null, ttsUnavailable: true, reason: String(err?.message || err) };
  }
}

export async function createModel(init = {}) {
  modelStats.createdCount += 1;
  const seq = modelStats.createdCount;
  const instanceId = `speech-model-${seq}-${crypto.randomBytes(6).toString('hex')}`;
  const services = init.services || {};
  const getConfig = typeof init.getConfig === 'function' ? init.getConfig : () => init.config || {};
  let disposed = false;

  async function asr(wavPathOrBuffer) {
    if (disposed) throw makeError('speech model instance has been disposed', 'PIG_PLUGIN_MODEL_DISPOSED');
    let wavPath;
    let audioBase64;
    if (typeof wavPathOrBuffer === 'string') {
      wavPath = wavPathOrBuffer;
    } else if (Buffer.isBuffer(wavPathOrBuffer) || wavPathOrBuffer instanceof Uint8Array) {
      audioBase64 = Buffer.from(wavPathOrBuffer).toString('base64');
    } else if (wavPathOrBuffer && typeof wavPathOrBuffer === 'object') {
      wavPath = wavPathOrBuffer.wavPath;
      audioBase64 = wavPathOrBuffer.audioBase64 ? stripDataUrl(wavPathOrBuffer.audioBase64) : undefined;
    }
    if (!wavPath && !audioBase64) {
      throw makeError('asr requires wavPath or audioBase64', 'PIG_INVALID_ARGUMENT');
    }

    const input = {};
    if (wavPath) input.wavPath = wavPath;
    if (audioBase64) input.audioBase64 = audioBase64;

    let raw;
    if (typeof services.transcribeWav === 'function') {
      raw = await services.transcribeWav(input);
    } else if (services.gateway && typeof services.gateway.invoke === 'function') {
      let tempDir;
      try {
        let gwWavPath = wavPath;
        if (!gwWavPath && audioBase64) {
          tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-asr-model-'));
          gwWavPath = path.join(tempDir, 'segment.wav');
          fs.writeFileSync(gwWavPath, Buffer.from(audioBase64, 'base64'));
        }
        raw = await services.gateway.invoke('ai.pig.asr.transcribe', { wavPath: gwWavPath }, { timeoutMs: 120000 });
      } finally {
        if (tempDir) { try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch { /* ignore */ } }
      }
    } else {
      throw makeError('ASR service unavailable: transcribeWav and gateway.ai.pig.asr.transcribe are both missing', 'PIG_CAPABILITY_UNAVAILABLE');
    }

    let text = '';
    if (typeof raw === 'string') text = raw;
    else if (raw && typeof raw === 'object') text = String(raw.text ?? raw.transcript ?? '');
    else if (raw !== undefined && raw !== null) text = String(raw);
    return { text: text.trim(), raw };
  }

  async function synthesizeOne(chunkText) {
    let cfg = {};
    try { cfg = (await getConfig()) || {}; } catch { cfg = {}; }

    if (typeof services.ttsSynthesize === 'function') {
      try {
        const r = await services.ttsSynthesize(chunkText, { voiceRegex: cfg.ttsVoiceRegex, format: 'wav' });
        if (typeof r === 'string' && r) return { audioBase64: r, format: 'wav', engine: 'service' };
        if (r && r.audioBase64) return { audioBase64: r.audioBase64, format: r.format || 'wav', engine: r.engine || 'service' };
        return { audioBase64: null, ttsUnavailable: true, reason: r?.reason || 'ttsSynthesize returned no audio' };
      } catch (err) {
        return { audioBase64: null, ttsUnavailable: true, reason: String(err?.message || err) };
      }
    }

    if (process.platform !== 'win32') {
      return { audioBase64: null, ttsUnavailable: true, reason: 'tts_only_supported_on_windows_without_ttsSynthesize' };
    }

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-tts-model-'));
    try {
      return await synthesizeWithWindowsSapi(chunkText, cfg.ttsVoiceRegex || 'Chinese|Huihui|Yaoyao|zh-CN', tmpDir);
    } catch (err) {
      return { audioBase64: null, ttsUnavailable: true, reason: String(err?.message || err) };
    } finally {
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  }

  async function tts(text) {
    const content = String(text ?? '').trim();
    if (!content) return { audioBase64: null, ttsUnavailable: true, reason: 'empty_text' };
    const chunks = splitTtsText(content, 450);
    if (chunks.length <= 1) {
      return synthesizeOne(content);
    }
    // 长文本分段调用底层 TTS（每段 ≤450 字，避开底层 600 字截断），再拼接为单个合法 RIFF WAV。
    const bufs = [];
    let engine = 'sapi';
    for (let i = 0; i < chunks.length; i++) {
      const r = await synthesizeOne(chunks[i]);
      if (r?.ttsUnavailable || !r?.audioBase64) {
        return {
          audioBase64: null,
          format: 'wav',
          ttsUnavailable: true,
          reason: `TTS 第 ${i + 1}/${chunks.length} 段合成失败：${r?.reason || 'no audio'}`,
          failedSegmentIndex: i,
          totalSegments: chunks.length,
        };
      }
      engine = r.engine || engine;
      bufs.push(Buffer.from(r.audioBase64, 'base64'));
    }
    try {
      const merged = concatWavPcm16(bufs);
      return { audioBase64: merged.toString('base64'), format: 'wav', engine, segmentsCount: chunks.length, ttsUnavailable: false };
    } catch (err) {
      return {
        audioBase64: null,
        format: 'wav',
        ttsUnavailable: true,
        reason: `TTS 分段 WAV 拼接失败：${String(err?.message || err)}`,
      };
    }
  }

  function segmentWav(buffer, opts) {
    return splitWavBufferBySilence(buffer, opts);
  }

  async function dispose() {
    disposed = true;
  }

  return {
    instanceId,
    ref: init.ref || init.modelRef || 'speech-model',
    role: 'speech-foundation',
    createdSeq: seq,
    asr,
    tts,
    segmentWav,
    dispose,
  };
}
