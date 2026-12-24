import { photoAccessHelper } from '@kit.MediaLibraryKit';
import { fileIo } from '@kit.CoreFileKit';
import { util } from '@kit.ArkTS';
import { abilityAccessCtrl, common, Permissions } from '@kit.AbilityKit';
import { media } from '@kit.MediaKit';
import { PigError } from './PigModels';

/** 相册选图（PhotoViewPicker 无需申请相册读取权限即可由用户主动选图） */
export async function pickGalleryImages(maxCount: number = 3): Promise<string[]> {
  const picker = new photoAccessHelper.PhotoViewPicker();
  const options = new photoAccessHelper.PhotoSelectOptions();
  options.MIMEType = photoAccessHelper.PhotoViewMIMETypes.IMAGE_TYPE;
  options.maxSelectNumber = Math.max(1, Math.min(9, maxCount));
  const result: photoAccessHelper.PhotoSelectResult = await picker.select(options);
  return result.photoUris;
}

function detectImageMime(u8: Uint8Array, uri: string): string {
  if (u8.length >= 4 && u8[0] === 0x89 && u8[1] === 0x50) {
    return 'image/png';
  }
  if (u8.length >= 4 && u8[0] === 0x52 && u8[1] === 0x49) {
    return 'image/webp';
  }
  if (u8.length >= 4 && u8[0] === 0x47 && u8[1] === 0x49) {
    return 'image/gif';
  }
  if (uri.toLowerCase().endsWith('.png')) {
    return 'image/png';
  }
  return 'image/jpeg';
}

/** 读取选中的图片 URI 并编码为 data:image/...;base64,... 供多模态对话接口使用 */
export function readImageAsDataUri(uri: string): string {
  const file = fileIo.openSync(uri, fileIo.OpenMode.READ_ONLY);
  try {
    const stat = fileIo.statSync(file.fd);
    const size = Number(stat.size);
    if (size <= 0) {
      throw new PigError('EMPTY_IMAGE', '所选图片内容为空');
    }
    if (size > 8 * 1024 * 1024) {
      throw new PigError('IMAGE_TOO_LARGE', '图片超过 8MB，请选择较小的图片');
    }
    const buffer = new ArrayBuffer(size);
    let offset = 0;
    while (offset < size) {
      const readBytes = fileIo.readSync(file.fd, buffer, { offset: offset, length: size - offset });
      if (readBytes <= 0) {
        break;
      }
      offset += readBytes;
    }
    const u8 = new Uint8Array(buffer, 0, offset);
    const b64 = new util.Base64Helper().encodeToStringSync(u8);
    return `data:${detectImageMime(u8, uri)};base64,${b64}`;
  } finally {
    fileIo.closeSync(file);
  }
}

export function checkMicGranted(ctx: common.UIAbilityContext): boolean {
  try {
    const atManager = abilityAccessCtrl.createAtManager();
    const tokenId: number = ctx.applicationInfo.accessTokenId;
    const perm: Permissions = 'ohos.permission.MICROPHONE';
    const status = atManager.checkAccessTokenSync(tokenId, perm);
    return Number(status) === 0; // 0 = PERMISSION_GRANTED
  } catch (e) {
    return false;
  }
}

export async function requestMicPermission(ctx: common.UIAbilityContext): Promise<boolean> {
  if (checkMicGranted(ctx)) {
    return true;
  }
  try {
    const atManager = abilityAccessCtrl.createAtManager();
    const perm: Permissions = 'ohos.permission.MICROPHONE';
    const result = await atManager.requestPermissionsFromUser(ctx, [perm]);
    if (result.authResults.length > 0 && Number(result.authResults[0]) === 0) {
      return true;
    }
    return checkMicGranted(ctx);
  } catch (e) {
    return false;
  }
}

/** 将 16kHz 单声道 16-bit PCM 字节封装为标准 RIFF WAV 并编码为 base64 */
export function encodePcm16MonoToWavBase64(pcm: Uint8Array): string {
  const sampleRate = 16000;
  const channels = 1;
  const bitsPerSample = 16;
  const byteRate = sampleRate * channels * (bitsPerSample / 8);
  const blockAlign = channels * (bitsPerSample / 8);
  const totalLen = 44 + pcm.byteLength;
  const wav = new Uint8Array(totalLen);
  const writeAscii = (start: number, text: string): void => {
    for (let i = 0; i < text.length; i++) {
      wav[start + i] = text.charCodeAt(i) & 0xFF;
    }
  };
  const writeU16 = (offset: number, val: number): void => {
    wav[offset] = val & 0xFF;
    wav[offset + 1] = (val >>> 8) & 0xFF;
  };
  const writeU32 = (offset: number, val: number): void => {
    wav[offset] = val & 0xFF;
    wav[offset + 1] = (val >>> 8) & 0xFF;
    wav[offset + 2] = (val >>> 16) & 0xFF;
    wav[offset + 3] = (val >>> 24) & 0xFF;
  };
  writeAscii(0, 'RIFF');
  writeU32(4, 36 + pcm.byteLength);
  writeAscii(8, 'WAVE');
  writeAscii(12, 'fmt ');
  writeU32(16, 16);
  writeU16(20, 1); // PCM format
  writeU16(22, channels);
  writeU32(24, sampleRate);
  writeU32(28, byteRate);
  writeU16(32, blockAlign);
  writeU16(34, bitsPerSample);
  writeAscii(36, 'data');
  writeU32(40, pcm.byteLength);
  wav.set(pcm, 44);
  return new util.Base64Helper().encodeToStringSync(wav);
}

/** 播放服务端返回的 WAV base64（TTS 语音回复），播放结束后释放资源 */
export class WavReplyPlayer {
  private player: media.AVPlayer | null = null;
  private file: fileIo.File | null = null;
  private filePath: string = '';
  private onDone: () => void;

  constructor(onDone: () => void) {
    this.onDone = onDone;
  }

  private cleanup(): void {
    try {
      if (this.player !== null) {
        this.player.release();
        this.player = null;
      }
    } catch (e) {
      // 忽略重复释放
    }
    try {
      if (this.file !== null) {
        fileIo.closeSync(this.file);
        this.file = null;
      }
    } catch (e) {
      // 忽略关闭异常
    }
    try {
      if (this.filePath.length > 0) {
        fileIo.unlinkSync(this.filePath);
        this.filePath = '';
      }
    } catch (e) {
      // 临时文件清理失败可忽略
    }
    this.onDone();
  }

  async play(ctx: common.UIAbilityContext, audioBase64: string): Promise<void> {
    let b64 = audioBase64.trim();
    const commaIdx = b64.indexOf('base64,');
    if (commaIdx >= 0) {
      b64 = b64.slice(commaIdx + 7);
    }
    if (b64.length === 0) {
      return;
    }
    const bytes: Uint8Array = new util.Base64Helper().decodeSync(b64);
    if (bytes.byteLength < 44) {
      return;
    }
    const path = `${ctx.cacheDir}/pig_tts_${Date.now()}.wav`;
    this.filePath = path;
    const writeFd = fileIo.openSync(path, fileIo.OpenMode.READ_WRITE | fileIo.OpenMode.CREATE | fileIo.OpenMode.TRUNC);
    try {
      fileIo.writeSync(writeFd.fd, bytes.buffer);
    } finally {
      fileIo.closeSync(writeFd);
    }
    const readFile = fileIo.openSync(path, fileIo.OpenMode.READ_ONLY);
    this.file = readFile;
    const stat = fileIo.statSync(readFile.fd);
    const fdSrc: media.AVFileDescriptor = {
      fd: readFile.fd,
      offset: 0,
      length: Number(stat.size)
    };
    const avPlayer = await media.createAVPlayer();
    this.player = avPlayer;
    avPlayer.on('stateChange', (state: media.AVPlayerState, reason: media.StateChangeReason) => {
      if (state === 'prepared') {
        avPlayer.play().catch(() => {
          this.cleanup();
        });
      } else if (state === 'completed' || state === 'error') {
        this.cleanup();
      }
    });
    avPlayer.on('error', (err) => {
      this.cleanup();
    });
    avPlayer.fdSrc = fdSrc;
    await avPlayer.prepare();
  }
}
