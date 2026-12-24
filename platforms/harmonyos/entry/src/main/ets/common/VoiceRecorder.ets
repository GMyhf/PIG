import { audio } from '@kit.AudioKit';
import { PigError } from './PigModels';
import { encodePcm16MonoToWavBase64 } from './MediaUtils';

/** 基于 AudioCapturer 的原生 PCM 录音器（16kHz / 单声道 / 16bit），停止时打包为 WAV */
export class VoiceRecorder {
  private capturer: audio.AudioCapturer | null = null;
  private recording: boolean = false;
  private chunks: ArrayBuffer[] = [];

  isRecording(): boolean {
    return this.recording;
  }

  async start(): Promise<void> {
    if (this.recording) {
      return;
    }
    this.chunks = [];
    const streamInfo: audio.AudioStreamInfo = {
      samplingRate: audio.AudioSamplingRate.SAMPLE_RATE_16000,
      channels: audio.AudioChannel.CHANNEL_1,
      sampleFormat: audio.AudioSampleFormat.SAMPLE_FORMAT_S16LE,
      encodingType: audio.AudioEncodingType.ENCODING_TYPE_RAW
    };
    const capturerInfo: audio.AudioCapturerInfo = {
      source: audio.SourceType.SOURCE_TYPE_MIC,
      capturerFlags: 0
    };
    const options: audio.AudioCapturerOptions = {
      streamInfo: streamInfo,
      capturerInfo: capturerInfo
    };
    try {
      const cap: audio.AudioCapturer = await audio.createAudioCapturer(options);
      this.capturer = cap;
      this.recording = true;
      cap.on('readData', (buf: ArrayBuffer) => {
        if (this.recording && buf !== null && buf.byteLength > 0) {
          this.chunks.push(buf.slice(0));
        }
      });
      await cap.start();
    } catch (e) {
      this.recording = false;
      this.capturer = null;
      const msg = e instanceof Error ? e.message : String(e);
      throw new PigError('MIC_START_FAILED', `启动录音失败：${msg.slice(0, 100)}。请确认麦克风权限已授予且未被其他应用占用。`);
    }
  }

  async stop(): Promise<string> {
    const cap = this.capturer;
    this.capturer = null;
    if (cap !== null) {
      try {
        await cap.stop();
      } catch (e) {
        // 停止阶段异常忽略，继续释放
      }
    }
    this.recording = false;
    if (cap !== null) {
      try {
        cap.off('readData');
      } catch (e) {
        // 取消订阅异常忽略
      }
      try {
        await cap.release();
      } catch (e) {
        // 释放异常忽略
      }
    }
    // 给读取循环留出退出时间
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 50);
    });
    const capturedChunks = this.chunks;
    this.chunks = [];
    let totalBytes = 0;
    for (let i = 0; i < capturedChunks.length; i++) {
      totalBytes += capturedChunks[i].byteLength;
    }
    // 16kHz * 2 bytes = 32000 B/s，少于 0.25s 视为过短
    if (totalBytes < 8000) {
      throw new PigError('VOICE_TOO_SHORT', '录音时间太短，请至少说 1 秒后再停止发送');
    }
    const merged = new Uint8Array(totalBytes);
    let offset = 0;
    for (let i = 0; i < capturedChunks.length; i++) {
      const view = new Uint8Array(capturedChunks[i]);
      merged.set(view, offset);
      offset += view.byteLength;
    }
    return encodePcm16MonoToWavBase64(merged);
  }

  async cancel(): Promise<void> {
    this.recording = false;
    this.chunks = [];
    const cap = this.capturer;
    this.capturer = null;
    if (cap !== null) {
      try {
        await cap.stop();
      } catch (e) {
        // ignore
      }
      try {
        await cap.release();
      } catch (e) {
        // ignore
      }
    }
  }
}
