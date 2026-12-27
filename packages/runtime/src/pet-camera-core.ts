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

const VALID_MOTION_ALIASES: Record<string, string> = {
  tail_wag: 'wag',
  shake_tail: 'wag',
  shake_head: 'shake',
  nod_head: 'nod',
  tilt_head: 'tilt',
  turn_around: 'spin',
};

export function normalizePetMotionAction(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw new PigException('PIG_INVALID_ARGUMENT', '硬件/软件动作 action 必须是语义动作 ID 字符串');
  }
  const trimmed = raw.trim();
  if (!/^[a-zA-Z][a-zA-Z0-9_:-]{0,63}$/.test(trimmed) || trimmed.includes('..')) {
    throw new PigException('PIG_INVALID_ARGUMENT', `非法语义动作 ID: ${raw}`);
  }
  const key = trimmed.toLowerCase();
  return VALID_MOTION_ALIASES[key] ?? key;
}

function isPolicyAllowed(d: any): boolean {
  return d === true || d?.allowed === true || ['policy_allow', 'auto_allow'].includes(d?.decision);
}

export class SoftwarePetAdapter implements PetAdapter {
  readonly hardware = false;
  readonly softwareOnly = true;
  events: PetStateEvent[] = [];
  userInputQueue: string[] = [];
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
    floatingInput: (opts?: string | { text?: string; prompt?: string }): string | null => {
      const promptText = typeof opts === 'string' ? opts : (opts?.prompt ?? opts?.text ?? '');
      const realInput = this.userInputQueue.length > 0 ? this.userInputQueue.shift()! : null;
      this.events.push({
        kind: 'bubble',
        value: promptText || 'floatingInput',
        payload: { floatingInput: true, prompt: promptText, text: realInput, inputSource: realInput !== null ? 'user_input_queue' : 'ui_prompt' },
        at: new Date().toISOString(),
      });
      return realInput;
    },
  };
  app = {
    launch: (appId: string) => launchAppOnHost(appId),
  };

  pushUserInput(text: string): void {
    const t = String(text ?? '').trim();
    if (t) this.userInputQueue.push(t);
  }

  submitUserInput(text: string): void {
    this.pushUserInput(text);
  }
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
  private display?: any;
  private chatCore?: any;
  private readonly pendingUserInputs: string[] = [];
  private seq = 0;
  events: PetEventRecord[] = [];

  constructor(opts: {
    policy?: any;
    adapter?: PetAdapter;
    hardwareAuthorized?: boolean;
    asr?: VoiceAsrFn;
    chat?: VoiceChatFn;
    tts?: VoiceTtsFn;
    display?: any;
    chatCore?: any;
  } = {}) {
    this.adapter = opts.adapter || new SoftwarePetAdapter();
    this.policy = opts.policy;
    this.hardwareAuthorized = Boolean(opts.hardwareAuthorized);
    this.asrFn = opts.asr;
    this.chatFn = opts.chat;
    this.ttsFn = opts.tts;
    this.display = opts.display;
    this.chatCore = opts.chatCore;
  }

  setAdapter(adapter: PetAdapter): void { this.adapter = adapter; }
  setDisplay(display: any): void { this.display = display; }
  setChatCore(chatCore: any): void { this.chatCore = chatCore; }

  submitUserInput(text: string): { ok: boolean; queued: number } {
    const t = String(text ?? '').trim();
    if (t) {
      const a = this.adapter as any;
      if (typeof a.pushUserInput === 'function') a.pushUserInput(t);
      else if (Array.isArray(a.userInputQueue)) a.userInputQueue.push(t);
      else this.pendingUserInputs.push(t);
    }
    return { ok: true, queued: this.pendingUserInputs.length };
  }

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

  async floatingInput(input?: string | { text?: string; prompt?: string; userInput?: string }): Promise<{
    ok: boolean;
    text?: string | null;
    userInput?: string | null;
    inputSource: string;
    awaitingUserInput?: boolean;
    submitted?: boolean;
    error?: string;
  }> {
    if (typeof this.adapter.ui?.floatingInput !== 'function') {
      return { ok: false, inputSource: 'unsupported', error: 'FLOATING_INPUT_UNSUPPORTED' };
    }
    if (input && typeof input === 'object' && typeof input.userInput === 'string' && input.userInput.trim()) {
      this.submitUserInput(input.userInput);
    }
    const prompt = typeof input === 'string' ? input : (input?.prompt ?? input?.text ?? '');
    const requestId = `fi_${crypto.randomBytes(5).toString('hex')}`;
    this.display?.emitUiEvent?.('pet.floating_input.request', { requestId, prompt, ts: new Date().toISOString() });
    const adapterResult = await this.adapter.ui.floatingInput({ prompt, text: prompt, requestId });
    let realText: string | null = typeof adapterResult === 'string' && adapterResult.trim() ? adapterResult.trim() : null;
    if (!realText && this.pendingUserInputs.length > 0) realText = this.pendingUserInputs.shift()!;
    if (realText && Array.isArray((this.adapter as any).userInputQueue)) {
      const q = (this.adapter as any).userInputQueue as string[];
      const qi = q.indexOf(realText);
      if (qi >= 0) q.splice(qi, 1);
    }
    const inputSource = realText !== null ? 'user_input_queue' : 'ui_prompt_awaiting_user';
    const ev: PetStateEvent = {
      kind: 'bubble',
      value: prompt || (realText ?? 'floatingInput'),
      at: new Date().toISOString(),
      payload: { floatingInput: true, prompt, result: realText, inputSource, requestId },
    };
    this.recordEvent(ev);
    return {
      ok: true,
      text: realText,
      userInput: realText,
      inputSource,
      awaitingUserInput: realText === null,
      submitted: realText !== null,
    };
  }

  private isHardwareAdapter(): boolean {
    const a = this.adapter as any;
    if (a.hardware === true || a.isHardware === true || a.capabilities?.hardwareMotion === true || a.motion?.hardware === true) return true;
    if (a instanceof SoftwarePetAdapter || a.softwareOnly === true || a.isSoftware === true) return false;
    return Boolean(a.constructor && a.constructor !== Object && a.constructor.name !== 'SoftwarePetAdapter' && a.constructor.name !== 'Object');
  }

  async playMotion(cmd: { action: string; speed?: number; force?: number; durationMs?: number; hardware?: boolean }): Promise<{ executed: boolean; speed: number; force: number; reason?: string; hardware?: boolean }> {
    const action = normalizePetMotionAction(cmd?.action);
    const speed = Math.max(0, Math.min(0.6, cmd.speed ?? 0.4)); // 限速上限 0.6
    const force = Math.max(0, Math.min(0.5, cmd.force ?? 0.3)); // 限力上限 0.5
    const hardwarePath = Boolean(cmd.hardware) || this.isHardwareAdapter();
    if (hardwarePath) {
      if (this.policy?.authorize) {
        const d = await this.policy.authorize({ principal: { type: 'agent', id: 'pet-orchestrator' }, action: 'pet.hardware.motion', resource: 'pet', riskClass: 'local_write' });
        if (!isPolicyAllowed(d)) {
          throw new PigException('PIG_FORBIDDEN', '硬件运动未获 pet.hardware.motion 权限');
        }
      } else if (!this.hardwareAuthorized) {
        throw new PigException('PIG_FORBIDDEN', '硬件运动未获 pet.hardware.motion 权限');
      }
    }
    if (this.adapter.motion?.play) {
      await this.adapter.motion.play({ action, speed, force, durationMs: cmd.durationMs });
    }
    const ev: PetStateEvent = {
      kind: 'animation',
      value: action,
      ...(cmd.durationMs !== undefined ? { durationMs: cmd.durationMs } : {}),
      at: new Date().toISOString(),
      payload: { speed, force, hardware: hardwarePath },
    };
    this.recordEvent(ev);
    return { executed: true, speed, force, hardware: hardwarePath };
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
    if (typeof this.chatFn !== 'function' && !this.chatCore) {
      throw new PigException('PIG_CAPABILITY_UNAVAILABLE', '语音链 chat 回调未接入（opts.chat），无法生成回复');
    }
    let reply = '';
    if (typeof this.chatFn === 'function') {
      const chatOut = await this.chatFn(transcript, { ...(sessionId ? { sessionId, threadId: sessionId } : {}) });
      reply = (typeof chatOut === 'string' ? chatOut : (chatOut?.text ?? '')).trim();
    } else {
      const chatOut = await this.chatCore.chat({ text: transcript, ...(sessionId ? { threadId: sessionId } : {}) });
      reply = String(chatOut?.reply ?? chatOut?.text ?? '').trim();
    }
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

function spawnCaptureBuffer(command: string, args: string[], timeoutMs: number, failureLabel: string): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    let settled = false;
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, shell: false });
    } catch (err: any) {
      reject(new PigException('PIG_CAPABILITY_UNAVAILABLE', `${failureLabel}: ${err?.message ?? String(err)}`));
      return;
    }
    const chunks: Buffer[] = [];
    let total = 0;
    let stderrTail = '';
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      fail('抓帧超时');
    }, timeoutMs);
    timer.unref?.();
    const fail = (msg: string): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new PigException('PIG_CAPABILITY_UNAVAILABLE', `${failureLabel}: ${msg}`.slice(0, 500)));
    };
    child.stdout?.on('data', (c: Buffer) => {
      const b = Buffer.from(c);
      total += b.length;
      if (total <= 64 * 1024 * 1024) chunks.push(b);
    });
    child.stderr?.on('data', (c: Buffer) => {
      stderrTail = (stderrTail + c.toString('utf8')).slice(-4000);
    });
    child.once('error', (err: any) => fail(err?.message ?? String(err)));
    child.once('close', (code) => {
      if (settled) return;
      const out = Buffer.concat(chunks);
      if (code !== 0 || out.length < 16) {
        fail(`exit=${code} ${stderrTail}`.trim());
        return;
      }
      settled = true;
      clearTimeout(timer);
      resolve(out);
    });
  });
}

export class FfmpegCameraBackend implements CameraCaptureBackend {
  readonly name = 'ffmpeg-dshow';
  private timers = new Map<string, NodeJS.Timeout>();
  private supportCache?: { at: number; value: { supported: boolean; reason?: string } };
  readonly intervalMs: number;

  constructor(opts: { intervalMs?: number } = {}) {
    this.intervalMs = opts.intervalMs ?? 3000;
  }

  isSupported(): { supported: boolean; reason?: string } {
    if (this.supportCache && Date.now() - this.supportCache.at < 60_000) return this.supportCache.value;
    const res = spawnSync('ffmpeg', ['-version'], { encoding: 'utf8', timeout: 4000, windowsHide: true });
    const value: { supported: boolean; reason?: string } = res.error || res.status !== 0
      ? { supported: false, reason: `ffmpeg 不在 PATH 或不可执行: ${res.error?.message ?? 'exit ' + res.status}` }
      : { supported: true };
    this.supportCache = { at: Date.now(), value };
    return value;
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

  async captureFrame(source?: string): Promise<Buffer> {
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
      device = devices[0]!;
    }
    const inputArg = device.startsWith('video=') ? device : `video="${device.replace(/"/g, '')}"`;
    return spawnCaptureBuffer(
      'ffmpeg',
      ['-f', 'dshow', '-video_size', '640x480', '-i', inputArg, '-frames:v', '1', '-f', 'image2pipe', '-vcodec', 'png', 'pipe:1'],
      8000,
      'ffmpeg 抓帧失败（无有效图像）',
    );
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
  private supportCache?: { at: number; value: { supported: boolean; reason?: string } };

  isSupported(): { supported: boolean; reason?: string } {
    if (this.supportCache && Date.now() - this.supportCache.at < 60_000) return this.supportCache.value;
    const res = spawnSync('python', ['-c', 'import cv2; print(cv2.__version__)'], {
      encoding: 'utf8',
      timeout: 8000,
      windowsHide: true,
    });
    const value: { supported: boolean; reason?: string } = res.error || res.status !== 0
      ? { supported: false, reason: `本机 python/cv2 不可用: ${res.error?.message ?? String(res.stderr || '').slice(0, 120)}` }
      : { supported: true };
    this.supportCache = { at: Date.now(), value };
    return value;
  }

  async captureFrame(source?: string): Promise<Buffer> {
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
    try {
      return await spawnCaptureBuffer('python', ['-c', pyCode], 8000, `OpenCV 摄像头 ${index} 抓帧失败（设备可能不存在或被占用）`);
    } catch (err: any) {
      if (err?.code === 'PIG_CAPABILITY_UNAVAILABLE') throw err;
      throw new PigException('PIG_CAPABILITY_UNAVAILABLE', `OpenCV 摄像头 ${index} 抓帧失败`);
    }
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
      void (async () => {
        try {
          const frame = await this.captureFrame(session.source);
          session.onFrame(frame, { backend: this.name, capturedAt: Date.now() });
        } catch (err: any) {
          session.onError?.(err instanceof Error ? err : new Error(String(err)));
        } finally {
          busy = false;
        }
      })();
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

let defaultBackendKindCache: { at: number; kind: 'ffmpeg' | 'python' | null } | undefined;

/** 探测本机可用摄像头后端（优先 ffmpeg dshow，其次 python cv2），均不可用返回 null（绝不伪造）。 */
export function createDefaultCameraBackend(options: { intervalMs?: number; forceRefresh?: boolean } = {}): CameraCaptureBackend | null {
  const now = Date.now();
  if (!options.forceRefresh && defaultBackendKindCache && now - defaultBackendKindCache.at < 60_000) {
    if (defaultBackendKindCache.kind === 'ffmpeg') return new FfmpegCameraBackend(options);
    if (defaultBackendKindCache.kind === 'python') return new PythonOpenCvCameraBackend();
    return null;
  }
  const ff = new FfmpegCameraBackend(options);
  if (ff.isSupported().supported) {
    defaultBackendKindCache = { at: now, kind: 'ffmpeg' };
    return ff;
  }
  const py = new PythonOpenCvCameraBackend();
  if (py.isSupported().supported) {
    defaultBackendKindCache = { at: now, kind: 'python' };
    return py;
  }
  defaultBackendKindCache = { at: now, kind: null };
  return null;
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
  policyPending?: boolean;
}

export class CameraManager {
  private maxBufferFrames: number;
  private idleTimeoutMs: number;
  private dataCore?: any;
  private policy?: any;
  private backend?: CameraCaptureBackend | null;
  private readonly autoProbeBackend: boolean;
  private lastAutoProbeAt = 0;
  private events?: any;
  private display?: any;
  private emitSinkFn?: (type: string, data: any) => void;
  private fallbackTimers = new Map<string, NodeJS.Timeout>();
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
    backend?: CameraCaptureBackend | null;
    autoProbeBackend?: boolean;
    events?: any;
    display?: any;
  } = {}) {
    this.maxBufferFrames = opts.maxBufferFrames ?? 30;
    this.processFrameFn = opts.processFrame;
    this.idleTimeoutMs = opts.idleTimeoutMs ?? 120_000;
    this.dataCore = opts.dataCore;
    this.policy = opts.policy;
    this.backend = opts.backend;
    this.autoProbeBackend = opts.autoProbeBackend ?? (opts.backend === undefined);
    this.events = opts.events;
    this.display = opts.display;
  }

  static probeBackend(options?: { intervalMs?: number }): CameraCaptureBackend | null {
    return createDefaultCameraBackend(options);
  }

  setEventSink(sink: { events?: any; display?: any; emitUiEvent?: (type: string, data: any) => void } | ((type: string, data: any) => void)): void {
    if (typeof sink === 'function') {
      this.emitSinkFn = sink;
      return;
    }
    if (sink.events !== undefined) this.events = sink.events;
    if (sink.display !== undefined) this.display = sink.display;
    if (sink.emitUiEvent) this.emitSinkFn = sink.emitUiEvent;
  }

  setDisplay(display: any): void { this.display = display; }
  setEvents(events: any): void { this.events = events; }

  /** 显式探测并启用默认可用后端（懒探测：不在构造函数阻塞，后端未显式传 null 时允许探测）。 */
  ensureDefaultBackend(forceRefresh = false): CameraCaptureBackend | undefined {
    if (this.backend) return this.backend;
    if (this.backend === null || !this.autoProbeBackend) return undefined;
    if (!forceRefresh && this.lastAutoProbeAt && Date.now() - this.lastAutoProbeAt < 60_000) return undefined;
    this.lastAutoProbeAt = Date.now();
    const found = createDefaultCameraBackend({ forceRefresh });
    if (found) this.backend = found;
    return this.backend ?? undefined;
  }

  private notifyIndicator(): void {
    const ind = this.getIndicatorState();
    for (const fn of this.listeners) { try { fn(ind); } catch { /* ignore */ } }
    try {
      if (this.events && typeof this.events.publish === 'function') {
        const r = this.events.publish({ type: 'camera.indicator.changed', source: 'pig://runtime/core/camera', subject: 'camera', data: ind });
        if (r && typeof r.catch === 'function') r.catch(() => {});
      }
    } catch { /* ignore */ }
    try { this.display?.emitUiEvent?.('camera.indicator.changed', ind); } catch { /* ignore */ }
    try { this.emitSinkFn?.('camera.indicator.changed', ind); } catch { /* ignore */ }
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

  getBackendSupport(opts?: { probe?: boolean }): { supported: boolean; backend?: string; reason: string } {
    if (!this.backend && opts?.probe) this.ensureDefaultBackend();
    if (!this.backend) {
      return { supported: false, reason: this.backend === null || !this.autoProbeBackend ? '未注入摄像头采集 backend（仅支持外部 pushFrame 模式）' : '未检测到可用的 ffmpeg/python cv2 摄像头 backend（仅支持外部 pushFrame 模式）' };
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
    this.ensureDefaultBackend();
    if (!this.backend) return { supported: false, reason: '未检测到可用摄像头 backend' };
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

  private capturePolicyPrincipal(caller?: unknown): Record<string, unknown> {
    if (typeof caller === 'string' && caller) return { type: 'user', id: caller, principalType: 'user', principalId: caller };
    if (caller && typeof caller === 'object') {
      const c = caller as Record<string, unknown>;
      const t = String(c.type ?? c.principalType ?? 'user');
      const id = String(c.id ?? c.principalId ?? 'local-user');
      return { ...c, type: t, id, principalType: String(c.principalType ?? t), principalId: String(c.principalId ?? id) };
    }
    return { type: 'user', id: 'local-user', principalType: 'user', principalId: 'local-user' };
  }

  private authorizeCapturePolicy(action: string, input: { source: string; purpose?: string; caller?: unknown }): any {
    if (!this.policy || typeof this.policy.authorize !== 'function') return true;
    return this.policy.authorize({
      principal: this.capturePolicyPrincipal(input.caller),
      action,
      resource: input.source,
      riskClass: 'local_write',
      params: { source: input.source, purpose: input.purpose },
    });
  }

  private createSession(input: { sessionId?: string; source: string; purpose?: string; policyPending?: boolean }): CameraSession {
    const sessionId = input.sessionId && !this.sessions.has(input.sessionId)
      ? input.sessionId
      : `cam_${crypto.randomBytes(6).toString('hex')}`;
    const now = Date.now();
    const session: CameraSession = {
      sessionId,
      source: input.source,
      purpose: input.purpose,
      frames: [],
      startedAt: now,
      lastFrameAt: now,
      mode: 'push',
      ...(input.policyPending ? { policyPending: true } : {}),
    };
    this.sessions.set(sessionId, session);
    this.scheduleIdleTimeout(session);
    this.notifyIndicator();
    return session;
  }

  private activateBackendCapture(session: CameraSession): void {
    if (!this.sessions.has(session.sessionId) || this.isVirtualSource(session.source)) return;
    const backend = this.getBackendSupport().supported ? this.backend : undefined;
    if (!backend) return;
    const sessionId = session.sessionId;
    session.mode = 'backend';
    if (typeof backend.start === 'function') {
      Promise.resolve(
        backend.start({
          sessionId,
          source: session.source,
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
    } else if (typeof backend.captureFrame === 'function') {
      let busy = false;
      const interval = setInterval(() => {
        if (!this.sessions.has(sessionId)) {
          clearInterval(interval);
          return;
        }
        if (busy) return; // 上一次抓帧未结束跳过本次，防重入
        busy = true;
        void Promise.resolve()
          .then(() => backend.captureFrame!(session.source))
          .then((b) => {
            if (this.sessions.has(sessionId)) this.pushFrame(sessionId, b, { backend: backend.name });
          })
          .catch((err) => { session.backendError = String(err?.message ?? err); })
          .finally(() => { busy = false; });
      }, 3000);
      interval.unref?.();
      this.fallbackTimers.set(sessionId, interval);
    }
  }

  startCapture(input: {
    sessionId?: string;
    source: string;
    purpose?: string;
    userInitiated?: boolean;
    authorized?: boolean;
    caller?: unknown;
  }): string {
    if (input.authorized !== true || input.userInitiated === false) {
      throw new PigException('PIG_FORBIDDEN', '摄像头采集需要用户显式授权（必须 authorized===true 且 userInitiated!==false）');
    }
    const policyRes = this.authorizeCapturePolicy('camera.capture.start', input);
    if (policyRes && typeof policyRes.then === 'function') {
      const session = this.createSession({ ...input, policyPending: true });
      void Promise.resolve(policyRes).then((d: any) => {
        if (!this.sessions.has(session.sessionId)) return;
        session.policyPending = false;
        if (!isPolicyAllowed(d)) {
          this.closeReasons.set(session.sessionId, 'policy_denied');
          this.stopCapture(session.sessionId);
          return;
        }
        if (!this.isVirtualSource(session.source) && this.getBackendSupport({ probe: true }).supported) this.activateBackendCapture(session);
      }).catch(() => {
        this.closeReasons.set(session.sessionId, 'policy_error');
        this.stopCapture(session.sessionId);
      });
      return session.sessionId;
    }
    if (!isPolicyAllowed(policyRes)) {
      throw new PigException('PIG_FORBIDDEN', '策略拒绝开启摄像头采集');
    }
    const session = this.createSession(input);
    if (!this.isVirtualSource(input.source) && this.getBackendSupport({ probe: this.autoProbeBackend }).supported) {
      this.activateBackendCapture(session);
    }
    return session.sessionId;
  }

  /** 异步完整版：先 await policy.authorize 通过后再创建会话并返回 sessionId。 */
  async startCaptureAuthorized(input: {
    sessionId?: string;
    source: string;
    purpose?: string;
    userInitiated?: boolean;
    authorized?: boolean;
    caller?: unknown;
  }): Promise<string> {
    if (input.authorized !== true || input.userInitiated === false) {
      throw new PigException('PIG_FORBIDDEN', '摄像头采集需要用户显式授权（必须 authorized===true 且 userInitiated!==false）');
    }
    const d = await Promise.resolve(this.authorizeCapturePolicy('camera.capture.start', input));
    if (!isPolicyAllowed(d)) throw new PigException('PIG_FORBIDDEN', '策略拒绝开启摄像头采集');
    if (input.sessionId && this.sessions.has(input.sessionId)) return input.sessionId;
    const session = this.createSession(input);
    if (!this.isVirtualSource(input.source) && this.getBackendSupport({ probe: this.autoProbeBackend }).supported) {
      this.activateBackendCapture(session);
    }
    return session.sessionId;
  }

  /**
   * 显式请求真实后端采集一帧（无 backend / 无设备时如实抛 PIG_CAPABILITY_UNAVAILABLE，绝不返回假帧；必须显式 authorized=true）。
   */
  async captureOnce(input: { sessionId?: string; source: string; purpose?: string; authorized?: boolean; userInitiated?: boolean; caller?: unknown }): Promise<{ ok: true; sessionId: string; bytes: number }> {
    if (this.isVirtualSource(input.source || '')) {
      throw new PigException('PIG_CAPABILITY_UNAVAILABLE', '虚拟/push 源不支持后端硬件抓帧（请用 pushFrame 或真实摄像头设备）');
    }
    this.ensureDefaultBackend();
    const support = this.getBackendSupport();
    if (!this.backend || !support.supported || typeof this.backend.captureFrame !== 'function') {
      throw new PigException('PIG_CAPABILITY_UNAVAILABLE', support.reason || 'backend 不支持真实抓帧 captureFrame');
    }
    if (input.authorized !== true) {
      throw new PigException('PIG_FORBIDDEN', '摄像头抓帧必须显式 authorized=true');
    }
    const sid = await this.startCaptureAuthorized({
      sessionId: input.sessionId,
      source: input.source,
      purpose: input.purpose,
      authorized: true,
      userInitiated: input.userInitiated ?? true,
      caller: input.caller,
    });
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
    const fb = this.fallbackTimers.get(sessionId);
    if (fb) { clearInterval(fb); this.fallbackTimers.delete(sessionId); }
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
