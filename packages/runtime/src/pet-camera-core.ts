/**
 * PetOrchestrator 与 CameraManager — v1.3 §4.1 Pet / Camera 接口与隐私安全边界。
 * Pet：接口编排与软件事件转发（带 seq/ts 的可增量拉取事件队列、软件语音链编排），不伪造 ASR/LLM/TTS。
 * Camera：默认内存环形缓冲不落盘原图，常驻隐私指示；空闲超时自动休眠；ffmpeg/OpenCV 真抓帧后端可注入。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { PigException } from '@pig/contract';

export interface PetStateEvent { kind: 'mood' | 'animation' | 'bubble' | 'pose' | 'state'; value: string; durationMs?: number; payload?: Record<string, unknown>; at: string }
export interface PetEventRecord extends PetStateEvent {
  seq: number;
  ts: number;
  type: string;
}

export interface PetAdapter {
  voice?: { in?(opts?: any): Promise<any> | any; out?(text: string, opts?: any): Promise<any> | any };
  ui?: { floatingInput?(opts?: any): Promise<string | null> | string | null };
  motion?: { play?(command: { action: string; speed: number; force: number; durationMs?: number }): Promise<any> | any };
  app?: { launch?(appId: string): Promise<any> | any };
  state: { report(event: PetStateEvent): void | Promise<void> };
}

function sanitizeLaunchTarget(target: string): string {
  const t = String(target ?? '').trim();
  if (!t || /[\0\r\n"]/.test(t)) {
    throw new PigException('PIG_INVALID_ARGUMENT', `非法应用/URL 启动目标: ${target}`);
  }
  if (!/^https?:\/\//i.test(t) && /[|<>^&]/.test(t)) {
    throw new PigException('PIG_INVALID_ARGUMENT', `应用启动目标包含非法 shell 元字符: ${target}`);
  }
  return t;
}

function spawnDetachedLauncher(command: string, args: string[]): Promise<{ ok: true; pid?: number }> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const child = spawn(command, args, { detached: true, stdio: 'ignore', windowsHide: true, shell: false });
    child.once('error', (err) => {
      if (!settled) { settled = true; reject(err); }
    });
    child.once('spawn', () => {
      if (!settled) {
        settled = true;
        child.unref();
        resolve({ ok: true, pid: child.pid });
      }
    });
  });
}

export async function launchAppOnHost(target: string): Promise<{ ok: boolean; pid?: number; error?: string }> {
  const clean = sanitizeLaunchTarget(target);
  try {
    if (process.platform === 'win32') {
      return await spawnDetachedLauncher('cmd.exe', ['/c', 'start', '', clean]);
    }
    if (process.platform === 'darwin') {
      return await spawnDetachedLauncher('open', [clean]);
    }
    return await spawnDetachedLauncher('xdg-open', [clean]);
  } catch (err: any) {
    return { ok: false, error: err?.message ?? String(err) };
  }
}

export class SoftwarePetAdapter implements PetAdapter {
  events: PetStateEvent[] = [];
  state = {
    report: (event: PetStateEvent) => {
      this.events.push(event);
      if (this.events.length > 200) this.events.shift();
    },
  };
  motion = {
    play: (command: { action: string; speed: number; force: number; durationMs?: number }) => {
      this.events.push({ kind: 'animation', value: command.action, durationMs: command.durationMs, payload: { speed: command.speed, force: command.force }, at: new Date().toISOString() });
    },
  };
  ui = {
    floatingInput: (opts?: string | { text?: string }): string | null => {
      const text = typeof opts === 'string' ? opts : opts?.text ?? '';
      this.events.push({
        kind: 'bubble',
        value: text || 'floatingInput',
        payload: { floatingInput: true, text },
        at: new Date().toISOString(),
      });
      return text || null;
    },
  };
  app = {
    launch: (appId: string) => launchAppOnHost(appId),
  };
}

export type VoiceAsrFn = (audioBase64: string, opts?: { sessionId?: string }) => Promise<{ text: string } | string> | { text: string } | string;
export type VoiceChatFn = (text: string, opts?: { sessionId?: string }) => Promise<{ text: string } | string> | { text: string } | string;
export type VoiceTtsFn = (
  text: string,
  opts?: { sessionId?: string },
) => Promise<{ audioBase64?: string; format?: string; played?: boolean; audioPath?: string } | string | null> | { audioBase64?: string; format?: string; played?: boolean; audioPath?: string } | string | null;

export class PetOrchestrator {
  private adapter: PetAdapter;
  private policy?: any;
  private hardwareAuthorized: boolean;
  private asrFn?: VoiceAsrFn;
  private chatFn?: VoiceChatFn;
  private ttsFn?: VoiceTtsFn;
  private seq = 0;
  events: PetEventRecord[] = [];

  constructor(opts: {
    policy?: any;
    adapter?: PetAdapter;
    hardwareAuthorized?: boolean;
    asr?: VoiceAsrFn;
    chat?: VoiceChatFn;
    tts?: VoiceTtsFn;
  } = {}) {
    this.adapter = opts.adapter || new SoftwarePetAdapter();
    this.policy = opts.policy;
    this.hardwareAuthorized = Boolean(opts.hardwareAuthorized);
    this.asrFn = opts.asr;
    this.chatFn = opts.chat;
    this.ttsFn = opts.tts;
  }

  setAdapter(adapter: PetAdapter): void { this.adapter = adapter; }

  setVoiceHandlers(handlers: { asr?: VoiceAsrFn; chat?: VoiceChatFn; tts?: VoiceTtsFn }): void {
    if (handlers.asr !== undefined) this.asrFn = handlers.asr;
    if (handlers.chat !== undefined) this.chatFn = handlers.chat;
    if (handlers.tts !== undefined) this.ttsFn = handlers.tts;
  }

  private recordEvent(event: PetStateEvent): PetEventRecord {
    const type =
      event.kind === 'bubble' ? 'pet.bubble' :
      event.kind === 'animation' ? 'pet.motion' :
      event.kind === 'state' && event.value === 'app.launch' ? 'pet.app.launch' :
      `pet.${event.kind}`;
    const rec: PetEventRecord = { ...event, seq: ++this.seq, ts: Date.now(), type };
    this.events.push(rec);
    if (this.events.length > 500) this.events.shift();
    return rec;
  }

  drainEvents(sinceSeq = 0, limit = 50): { events: PetEventRecord[]; lastSeq: number } {
    const safeSince = Number.isFinite(Number(sinceSeq)) ? Number(sinceSeq) : 0;
    const safeLimit = Math.max(1, Math.min(500, Math.floor(Number(limit) || 50)));
    const batch = this.events.filter((e) => e.seq > safeSince).slice(0, safeLimit);
    return {
      events: batch,
      lastSeq: batch.length > 0 ? batch[batch.length - 1].seq : safeSince,
    };
  }

  async reportState(mood: string, activity = 'idle', extra?: Record<string, unknown>): Promise<void> {
    const ev: PetStateEvent = { kind: 'state', value: mood, at: new Date().toISOString(), payload: { activity, ...extra } };
    this.recordEvent(ev);
    await this.adapter.state.report(ev);
  }

  async bubble(text: string, durationMs = 4000): Promise<void> {
    const ev: PetStateEvent = { kind: 'bubble', value: text, durationMs, at: new Date().toISOString() };
    this.recordEvent(ev);
    await this.adapter.state.report(ev);
  }

  async floatingInput(text: string): Promise<{ ok: boolean; text?: string | null; error?: string }> {
    if (typeof this.adapter.ui?.floatingInput !== 'function') {
      return { ok: false, error: 'FLOATING_INPUT_UNSUPPORTED' };
    }
    const result = await this.adapter.ui.floatingInput(text);
    const ev: PetStateEvent = {
      kind: 'bubble',
      value: String(text ?? ''),
      at: new Date().toISOString(),
      payload: { floatingInput: true, result: result ?? null },
    };
    this.recordEvent(ev);
    return { ok: true, text: result };
  }

  async playMotion(cmd: { action: string; speed?: number; force?: number; durationMs?: number; hardware?: boolean }): Promise<{ executed: boolean; speed: number; force: number; reason?: string }> {
    const speed = Math.max(0, Math.min(0.6, cmd.speed ?? 0.4)); // 限速上限 0.6
    const force = Math.max(0, Math.min(0.5, cmd.force ?? 0.3)); // 限力上限 0.5
    if (cmd.hardware) {
      if (this.policy?.authorize) {
        const d = await this.policy.authorize({ principal: { type: 'agent', id: 'pet-orchestrator' }, action: 'pet.hardware.motion', resource: 'pet', riskClass: 'local_write' });
        if (!d?.allowed && d?.decision !== 'auto_allow' && d?.decision !== 'policy_allow' && d !== true) {
          throw new PigException('PIG_FORBIDDEN', '硬件运动未获 pet.hardware.motion 权限');
        }
      } else if (!this.hardwareAuthorized) {
        throw new PigException('PIG_FORBIDDEN', '硬件运动未获 pet.hardware.motion 权限');
      }
    }
    if (this.adapter.motion?.play) {
      await this.adapter.motion.play({ action: cmd.action, speed, force, durationMs: cmd.durationMs });
    }
    const ev: PetStateEvent = {
      kind: 'animation',
      value: cmd.action,
      ...(cmd.durationMs !== undefined ? { durationMs: cmd.durationMs } : {}),
      at: new Date().toISOString(),
      payload: { speed, force, hardware: Boolean(cmd.hardware) },
    };
    this.recordEvent(ev);
    return { executed: true, speed, force };
  }

  async launchApp(appId: string): Promise<{ ok: boolean; error?: string; pid?: number }> {
    if (this.policy?.authorize) {
      const d = await this.policy.authorize({ principal: { type: 'agent', id: 'pet-orchestrator' }, action: 'app.launch', resource: appId, riskClass: 'local_write' });
      if (!d?.allowed && d?.decision !== 'auto_allow' && d?.decision !== 'policy_allow' && d !== true) {
        throw new PigException('PIG_FORBIDDEN', '应用启动未授权');
      }
    }
    if (typeof this.adapter.app?.launch !== 'function') {
      return { ok: false, error: 'APP_LAUNCH_UNSUPPORTED' };
    }
    try {
      const res = await this.adapter.app.launch(appId);
      if (res && typeof res === 'object' && res.ok === false) {
        return { ok: false, error: String(res.error ?? 'APP_LAUNCH_FAILED') };
      }
      this.recordEvent({ kind: 'state', value: 'app.launch', at: new Date().toISOString(), payload: { appId } });
      return { ok: true, ...(res && typeof res === 'object' && res.pid !== undefined ? { pid: res.pid } : {}) };
    } catch (err: any) {
      return { ok: false, error: err?.message ?? String(err) };
    }
  }

  private resolveAsr(): VoiceAsrFn | undefined {
    if (this.asrFn) return this.asrFn;
    const vIn = this.adapter.voice?.in;
    if (typeof vIn === 'function') {
      return (audioBase64, o) => Promise.resolve(vIn({ audioBase64, ...(o ?? {}) }));
    }
    return undefined;
  }

  private resolveTts(): VoiceTtsFn | undefined {
    if (this.ttsFn) return this.ttsFn;
    const vOut = this.adapter.voice?.out;
    if (typeof vOut === 'function') {
      return (text, o) => Promise.resolve(vOut(text, o));
    }
    return undefined;
  }

  /**
   * 软件语音链：audioBase64 --(asr/voice.in)--> transcript --(chat)--> reply --(tts/voice.out)--> audio。
   * ASR/chat 未接入时如实抛 PIG_CAPABILITY_UNAVAILABLE；TTS 未接入时如实标 ttsUnavailable=true。
   */
  async voiceTurn(input: { audioBase64?: string; text?: string; sessionId?: string }): Promise<{
    ok: boolean;
    transcript: string;
    reply: string;
    audioBase64?: string;
    tts: Record<string, unknown> | null;
    ttsUnavailable?: boolean;
    sessionId?: string;
    error?: string;
    [key: string]: unknown;
  }> {
    const sessionId = input?.sessionId;
    let transcript = typeof input?.text === 'string' ? input.text.trim() : '';
    if (!transcript && input?.audioBase64) {
      const asr = this.resolveAsr();
      if (!asr) {
        throw new PigException('PIG_CAPABILITY_UNAVAILABLE', 'ASR 未接入（缺少 opts.asr 或 adapter.voice.in），无法转写语音，拒绝伪造听写结果');
      }
      const r = await asr(input.audioBase64, { ...(sessionId ? { sessionId } : {}) });
      transcript = (typeof r === 'string' ? r : (r?.text ?? '')).trim();
      if (!transcript) {
        return { ok: false, transcript: '', reply: '', tts: null, error: 'ASR_EMPTY_TRANSCRIPT', ...(sessionId ? { sessionId } : {}) };
      }
    }
    if (!transcript) {
      throw new PigException('PIG_INVALID_ARGUMENT', 'voiceTurn 需要非空 text 或 audioBase64');
    }
    if (typeof this.chatFn !== 'function') {
      throw new PigException('PIG_CAPABILITY_UNAVAILABLE', '语音链 chat 回调未接入（opts.chat），无法生成回复');
    }
    const chatOut = await this.chatFn(transcript, { ...(sessionId ? { sessionId } : {}) });
    const reply = (typeof chatOut === 'string' ? chatOut : (chatOut?.text ?? '')).trim();
    if (!reply) {
      throw new PigException('PIG_UPSTREAM_ERROR', 'chat 回调返回空回复');
    }
    await this.bubble(reply);

    const tts = this.resolveTts();
    if (!tts) {
      return { ok: true, transcript, reply, tts: null, ttsUnavailable: true, ...(sessionId ? { sessionId } : {}) };
    }
    const rawTts = await tts(reply, { ...(sessionId ? { sessionId } : {}) });
    const ttsObj: Record<string, unknown> =
      rawTts === null || rawTts === undefined
        ? {}
        : typeof rawTts === 'string'
          ? { audioBase64: rawTts }
          : { ...(rawTts as Record<string, unknown>) };
    return {
      ok: true,
      transcript,
      reply,
      ...(typeof ttsObj.audioBase64 === 'string' ? { audioBase64: ttsObj.audioBase64 } : {}),
      tts: ttsObj,
      ttsUnavailable: false,
      ...(sessionId ? { sessionId } : {}),
    };
  }
}

// ---------------------------------------------------------------------------
// Camera backends
// ---------------------------------------------------------------------------

export interface CameraCaptureBackend {
  name?: string;
  isSupported?(): { supported: boolean; reason?: string } | boolean;
  listDevices?(): Promise<{ video: string[]; audio: string[] }> | { video: string[]; audio: string[] };
  captureFrame?(source?: string): Promise<Buffer> | Buffer;
  start?(session: { sessionId: string; source: string; onFrame: (frame: Buffer, meta?: any) => void; onError?: (err: Error) => void }): Promise<void> | void;
  stop?(sessionId: string): Promise<void> | void;
}

export class FfmpegCameraBackend implements CameraCaptureBackend {
  readonly name = 'ffmpeg-dshow';
  private timers = new Map<string, NodeJS.Timeout>();
  readonly intervalMs: number;

  constructor(opts: { intervalMs?: number } = {}) {
    this.intervalMs = opts.intervalMs ?? 3000;
  }

  isSupported(): { supported: boolean; reason?: string } {
    const res = spawnSync('ffmpeg', ['-version'], { encoding: 'utf8', timeout: 4000, windowsHide: true });
    if (res.error || res.status !== 0) {
      return { supported: false, reason: `ffmpeg 不在 PATH 或不可执行: ${res.error?.message ?? 'exit ' + res.status}` };
    }
    return { supported: true };
  }

  listDevices(): { video: string[]; audio: string[] } {
    const res = spawnSync('ffmpeg', ['-f', 'dshow', '-list_devices', 'true', '-i', 'dummy'], {
      encoding: 'utf8',
      timeout: 8000,
      windowsHide: true,
      maxBuffer: 4 * 1024 * 1024,
    });
    const text = `${res.stderr ?? ''}\n${res.stdout ?? ''}`;
    const video: string[] = [];
    const audio: string[] = [];
    let section: 'video' | 'audio' | null = null;
    for (const rawLine of text.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (/DirectShow video devices/i.test(line)) { section = 'video'; continue; }
      if (/DirectShow audio devices/i.test(line)) { section = 'audio'; continue; }
      if (line.includes('Alternative name')) continue;
      const m = line.match(/"([^"]+)"/);
      if (!m) continue;
      const name = m[1].trim();
      if (!name || name.toLowerCase() === 'dummy') continue;
      const targetSection = /\((video)\)/i.test(line) ? 'video' : /\((audio)\)/i.test(line) ? 'audio' : section;
      if (targetSection === 'video' && !video.includes(name)) video.push(name);
      else if (targetSection === 'audio' && !audio.includes(name)) audio.push(name);
    }
    return { video, audio };
  }

  captureFrame(source?: string): Buffer {
    const support = this.isSupported();
    if (!support.supported) {
      throw new PigException('PIG_CAPABILITY_UNAVAILABLE', support.reason ?? 'ffmpeg 不可用');
    }
    if (process.platform !== 'win32') {
      throw new PigException('PIG_CAPABILITY_UNAVAILABLE', 'FfmpegCameraBackend 当前仅实现 Windows dshow 输入');
    }
    let device = source?.trim() ?? '';
    if (!device || device === 'default') {
      const devices = this.listDevices().video;
      if (devices.length === 0) {
        throw new PigException('PIG_CAPABILITY_UNAVAILABLE', '未枚举到 DirectShow 视频摄像头设备');
      }
      device = devices[0];
    }
    const inputArg = device.startsWith('video=') ? device : `video="${device.replace(/"/g, '')}"`;
    const res = spawnSync(
      'ffmpeg',
      ['-f', 'dshow', '-video_size', '640x480', '-i', inputArg, '-frames:v', '1', '-f', 'image2pipe', '-vcodec', 'png', 'pipe:1'],
      { timeout: 8000, windowsHide: true, maxBuffer: 32 * 1024 * 1024 },
    );
    const out = Buffer.isBuffer(res.stdout) ? res.stdout : Buffer.alloc(0);
    if (res.error || res.status !== 0 || out.length < 16) {
      const stderrBuf = Buffer.isBuffer(res.stderr) ? res.stderr.toString('utf8') : String(res.stderr ?? '');
      throw new PigException('PIG_CAPABILITY_UNAVAILABLE', `ffmpeg 抓帧失败（无有效图像）: ${(res.error?.message || stderrBuf).slice(-300)}`);
    }
    return out;
  }

  async start(session: {
    sessionId: string;
    source: string;
    onFrame: (frame: Buffer, meta?: any) => void;
    onError?: (err: Error) => void;
  }): Promise<void> {
    const support = this.isSupported();
    if (!support.supported) {
      throw new PigException('PIG_CAPABILITY_UNAVAILABLE', support.reason ?? 'ffmpeg 不可用');
    }
    this.stop(session.sessionId);
    let busy = false;
    const tick = async () => {
      if (busy) return;
      busy = true;
      try {
        const frame = await this.captureFrame(session.source);
        session.onFrame(frame, { backend: this.name, capturedAt: Date.now() });
      } catch (err: any) {
        session.onError?.(err instanceof Error ? err : new Error(String(err)));
      } finally {
        busy = false;
      }
    };
    const timer = setInterval(() => { void tick(); }, this.intervalMs);
    timer.unref?.();
    this.timers.set(session.sessionId, timer);
  }

  async stop(sessionId: string): Promise<void> {
    const t = this.timers.get(sessionId);
    if (t) clearInterval(t);
    this.timers.delete(sessionId);
  }
}

export class PythonOpenCvCameraBackend implements CameraCaptureBackend {
  readonly name = 'python-opencv';
  private timers = new Map<string, NodeJS.Timeout>();

  isSupported(): { supported: boolean; reason?: string } {
    const res = spawnSync('python', ['-c', 'import cv2; print(cv2.__version__)'], {
      encoding: 'utf8',
      timeout: 8000,
      windowsHide: true,
    });
    if (res.error || res.status !== 0) {
      return { supported: false, reason: `本机 python/cv2 不可用: ${res.error?.message ?? String(res.stderr || '').slice(0, 120)}` };
    }
    return { supported: true };
  }

  captureFrame(source?: string): Buffer {
    const support = this.isSupported();
    if (!support.supported) {
      throw new PigException('PIG_CAPABILITY_UNAVAILABLE', support.reason ?? 'python cv2 不可用');
    }
    const index = Number.isInteger(Number(source)) && source !== '' && source !== undefined ? Number(source) : 0;
    const pyCode = [
      'import sys, cv2',
      `cap = cv2.VideoCapture(${index}, cv2.CAP_DSHOW)`,
      'ok, frame = cap.read()',
      'cap.release()',
      'if not ok: sys.exit(2)',
      "ok2, buf = cv2.imencode('.png', frame)",
      'if not ok2: sys.exit(3)',
      'sys.stdout.buffer.write(buf.tobytes())',
    ].join('\n');
    const res = spawnSync('python', ['-c', pyCode], { timeout: 8000, windowsHide: true, maxBuffer: 32 * 1024 * 1024 });
    const out = Buffer.isBuffer(res.stdout) ? res.stdout : Buffer.alloc(0);
    if (res.error || res.status !== 0 || out.length < 16) {
      throw new PigException('PIG_CAPABILITY_UNAVAILABLE', `OpenCV 摄像头 ${index} 抓帧失败（设备可能不存在或被占用）`);
    }
    return out;
  }

  async start(session: {
    sessionId: string;
    source: string;
    onFrame: (frame: Buffer, meta?: any) => void;
    onError?: (err: Error) => void;
  }): Promise<void> {
    const support = this.isSupported();
    if (!support.supported) {
      throw new PigException('PIG_CAPABILITY_UNAVAILABLE', support.reason ?? 'python cv2 不可用');
    }
    let busy = false;
    const timer = setInterval(() => {
      if (busy) return;
      busy = true;
      try {
        const frame = this.captureFrame(session.source);
        session.onFrame(frame, { backend: this.name, capturedAt: Date.now() });
      } catch (err: any) {
        session.onError?.(err instanceof Error ? err : new Error(String(err)));
      } finally {
        busy = false;
      }
    }, 3000);
    timer.unref?.();
    this.timers.set(session.sessionId, timer);
  }

  async stop(sessionId: string): Promise<void> {
    const t = this.timers.get(sessionId);
    if (t) clearInterval(t);
    this.timers.delete(sessionId);
  }
}

interface CameraSession {
  sessionId: string;
  source: string;
  frames: Array<{ frame: Buffer; meta?: any; at: number }>;
  startedAt: number;
  lastFrameAt: number;
  purpose?: string;
  idleTimer?: NodeJS.Timeout;
  mode: 'push' | 'backend';
  backendError?: string;
}

export class CameraManager {
  private maxBufferFrames: number;
  private idleTimeoutMs: number;
  private dataCore?: any;
  private policy?: any;
  private backend?: CameraCaptureBackend;
  private sessions = new Map<string, CameraSession>();
  private closeReasons = new Map<string, string>();
  private listeners = new Set<(ind: any) => void>();
  private processFrameFn?: (frame: Buffer, meta?: any) => void;

  constructor(opts: {
    maxBufferFrames?: number;
    processFrame?: (frame: Buffer, meta?: any) => void;
    idleTimeoutMs?: number;
    dataCore?: any;
    policy?: any;
    backend?: CameraCaptureBackend;
  } = {}) {
    this.maxBufferFrames = opts.maxBufferFrames ?? 30;
    this.processFrameFn = opts.processFrame;
    this.idleTimeoutMs = opts.idleTimeoutMs ?? 120_000;
    this.dataCore = opts.dataCore;
    this.policy = opts.policy;
    this.backend = opts.backend;
  }

  private notifyIndicator(): void {
    const ind = this.getIndicatorState();
    for (const fn of this.listeners) { try { fn(ind); } catch { /* ignore */ } }
  }

  onIndicatorChange(fn: (ind: any) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  getIndicatorState(): { active: boolean; sessionIds: string[]; sources: string[] } {
    const active = this.sessions.size > 0;
    return {
      active,
      sessionIds: Array.from(this.sessions.keys()),
      sources: Array.from(new Set(Array.from(this.sessions.values()).map(s => s.source))),
    };
  }

  getLastCloseReason(sessionId: string): string | undefined {
    return this.closeReasons.get(sessionId);
  }

  getBackendSupport(): { supported: boolean; backend?: string; reason: string } {
    if (!this.backend) {
      return { supported: false, reason: '未注入摄像头采集 backend（仅支持外部 pushFrame 模式）' };
    }
    if (typeof this.backend.isSupported === 'function') {
      const r = this.backend.isSupported();
      if (typeof r === 'boolean') {
        const reason: string = r ? '' : 'backend 报告不支持';
        return { supported: r, backend: this.backend.name, reason };
      }
      const reason: string = r.reason ?? (r.supported ? '' : 'backend 不可用');
      return { supported: r.supported, backend: this.backend.name, reason };
    }
    if (typeof this.backend.captureFrame !== 'function' && typeof this.backend.start !== 'function') {
      return { supported: false, backend: this.backend.name, reason: 'backend 未实现 captureFrame/start' };
    }
    return { supported: true, backend: this.backend.name, reason: '' };
  }

  async listDevices(): Promise<{ supported: boolean; video?: string[]; audio?: string[]; reason?: string }> {
    if (!this.backend) return { supported: false, reason: '未注入摄像头 backend' };
    if (typeof this.backend.listDevices !== 'function') return { supported: false, reason: 'backend 不支持枚举设备' };
    try {
      const devices = await this.backend.listDevices();
      return { supported: true, video: devices.video, audio: devices.audio };
    } catch (err: any) {
      return { supported: false, reason: err?.message ?? String(err) };
    }
  }

  private scheduleIdleTimeout(s: CameraSession): void {
    if (s.idleTimer) clearTimeout(s.idleTimer);
    const t = setTimeout(() => {
      this.closeReasons.set(s.sessionId, 'idle_timeout');
      this.stopCapture(s.sessionId);
    }, this.idleTimeoutMs);
    t.unref?.();
    s.idleTimer = t;
  }

  private isVirtualSource(source: string): boolean {
    return source === 'virtual' || source === 'push' || source.startsWith('virtual:');
  }

  startCapture(input: {
    sessionId?: string;
    source: string;
    purpose?: string;
    userInitiated?: boolean;
    authorized?: boolean;
  }): string {
    if (input.authorized === false || input.userInitiated === false) {
      throw new PigException('PIG_FORBIDDEN', '摄像头采集需要用户显式授权');
    }
    const sessionId = input.sessionId && !this.sessions.has(input.sessionId)
      ? input.sessionId
      : `cam_${crypto.randomBytes(6).toString('hex')}`;
    const support = this.getBackendSupport();
    const useBackend = Boolean(this.backend && support.supported && !this.isVirtualSource(input.source) && support.backend !== undefined);
    const now = Date.now();
    const session: CameraSession = {
      sessionId,
      source: input.source,
      purpose: input.purpose,
      frames: [],
      startedAt: now,
      lastFrameAt: now,
      mode: useBackend ? 'backend' : 'push',
    };
    this.sessions.set(sessionId, session);
    this.scheduleIdleTimeout(session);
    this.notifyIndicator();

    if (useBackend && this.backend) {
      if (typeof this.backend.start === 'function') {
        Promise.resolve(
          this.backend.start({
            sessionId,
            source: input.source,
            onFrame: (frame, meta) => {
              if (this.sessions.has(sessionId)) this.pushFrame(sessionId, frame, meta);
            },
            onError: (err) => {
              const cur = this.sessions.get(sessionId);
              if (cur) cur.backendError = err.message;
            },
          }),
        ).catch((err: any) => {
          session.backendError = err?.message ?? String(err);
        });
      } else if (typeof this.backend.captureFrame === 'function') {
        const interval = setInterval(() => {
          if (!this.sessions.has(sessionId)) {
            clearInterval(interval);
            return;
          }
          try {
            const buf = this.backend!.captureFrame!(input.source);
            Promise.resolve(buf).then((b) => {
              if (this.sessions.has(sessionId)) this.pushFrame(sessionId, b, { backend: this.backend?.name });
            }).catch((err) => { session.backendError = String(err?.message ?? err); });
          } catch (err: any) {
            session.backendError = err?.message ?? String(err);
          }
        }, 3000);
        interval.unref?.();
      }
    }
    return sessionId;
  }

  /**
   * 显式请求真实后端采集一帧（无 backend / 无设备时如实抛 PIG_CAPABILITY_UNAVAILABLE，绝不返回假帧）。
   */
  async captureOnce(input: { sessionId?: string; source: string; purpose?: string; authorized?: boolean }): Promise<{ ok: true; sessionId: string; bytes: number }> {
    const support = this.getBackendSupport();
    if (!this.backend || !support.supported || typeof this.backend.captureFrame !== 'function') {
      throw new PigException('PIG_CAPABILITY_UNAVAILABLE', support.reason || 'backend 不支持真实抓帧 captureFrame');
    }
    let sid = input.sessionId;
    if (!sid || !this.sessions.has(sid)) {
      sid = this.startCapture({ source: input.source, purpose: input.purpose, authorized: input.authorized ?? true });
    }
    const frame = await this.backend.captureFrame(input.source);
    if (!frame || frame.length === 0) {
      throw new PigException('PIG_UPSTREAM_ERROR', '摄像头后端返回空帧');
    }
    this.pushFrame(sid, frame, { backend: this.backend.name });
    return { ok: true, sessionId: sid, bytes: frame.length };
  }

  pushFrame(sessionId: string, frame: Buffer | Uint8Array, meta?: Record<string, unknown>): { buffered: number } {
    const s = this.sessions.get(sessionId);
    if (!s) throw new PigException('PIG_NOT_FOUND', '采集会话不存在或未启动');
    s.frames.push({ frame: Buffer.from(frame), meta, at: Date.now() });
    s.lastFrameAt = Date.now();
    while (s.frames.length > this.maxBufferFrames) s.frames.shift();
    this.scheduleIdleTimeout(s);
    this.processFrameFn?.(Buffer.from(frame), meta);
    return { buffered: s.frames.length };
  }

  saveSnapshot(
    sessionId: string,
    dirOrNamespace: string,
    opts?: { authorized?: boolean; fileName?: string; namespace?: string; local?: boolean; caller?: unknown },
  ): any {
    if (!opts?.authorized) {
      throw new PigException('PIG_FORBIDDEN', '摄像头原图默认仅存内存环形缓冲；落盘需显式授权 authorized=true');
    }
    const finish = (policyAllowed = true) => {
      if (!policyAllowed) {
        throw new PigException('PIG_FORBIDDEN', '策略拒绝保存摄像头快照');
      }
      const s = this.sessions.get(sessionId);
      if (!s || s.frames.length === 0) throw new PigException('PIG_NOT_FOUND', '没有可保存的帧');
      const latest = s.frames[s.frames.length - 1].frame;
      const rawName = path.basename(opts.fileName || `snapshot-${Date.now()}.png`);
      const pngName = rawName.toLowerCase().endsWith('.png') ? rawName : `${rawName}.png`;

      const isBareNamespace = /^[a-zA-Z0-9_-]+$/.test(String(dirOrNamespace ?? ''));
      const wantDataCore =
        typeof this.dataCore?.createObject === 'function' &&
        (opts.namespace !== undefined || (isBareNamespace && opts.local !== true));

      if (opts.namespace !== undefined && typeof this.dataCore?.createObject !== 'function') {
        throw new PigException('PIG_CAPABILITY_UNAVAILABLE', '请求保存到 DataCore namespace，但未注入 dataCore');
      }

      if (wantDataCore) {
        const namespace = opts.namespace ?? dirOrNamespace ?? 'captures';
        const meta = this.dataCore.createObject(
          {
            namespace,
            logicalPath: `/${pngName.replace(/\.png$/i, '')}-${crypto.randomBytes(3).toString('hex')}.png`,
            kind: 'image',
            carrier: 'blob',
            data: latest,
            mimeType: 'image/png',
            tags: ['camera-snapshot'],
            attrs: { source: s.source, ...(s.purpose ? { purpose: s.purpose } : {}) },
          },
          opts.caller,
        );
        const ref = `pig://${meta?.namespace ?? namespace}/${meta?.objectId}@${meta?.headVersionId ?? 'head'}`;
        return { ok: true, ref, dataCoreRef: ref, objectId: meta?.objectId, objectMeta: meta };
      }

      const outDir = path.resolve(dirOrNamespace);
      fs.mkdirSync(outDir, { recursive: true });
      const filePath = path.join(outDir, pngName);
      fs.writeFileSync(filePath, latest);
      return { ok: true, filePath, dataCoreRef: undefined };
    };

    if (this.policy && typeof this.policy.authorize === 'function') {
      const pr = this.policy.authorize({
        principal: { type: 'agent', id: 'camera-manager' },
        action: 'camera.snapshot.save',
        resource: sessionId,
        riskClass: 'local_write',
      });
      const checkDecision = (d: any): boolean =>
        d === true || d?.allowed === true || ['policy_allow', 'auto_allow', 'permit'].includes(d?.decision);
      if (pr && typeof pr.then === 'function') {
        return pr.then((d: any) => finish(checkDecision(d)));
      }
      return finish(checkDecision(pr));
    }
    return finish(true);
  }

  stopCapture(sessionId: string): void {
    const s = this.sessions.get(sessionId);
    if (s?.idleTimer) clearTimeout(s.idleTimer);
    if (s && this.backend && typeof this.backend.stop === 'function') {
      try {
        void Promise.resolve(this.backend.stop(sessionId)).catch(() => {});
      } catch {
        // ignore backend stop errors on shutdown
      }
    }
    this.sessions.delete(sessionId);
    this.notifyIndicator();
  }

  close(): void {
    for (const sid of Array.from(this.sessions.keys())) {
      this.closeReasons.set(sid, 'manager_close');
      this.stopCapture(sid);
    }
  }
}
