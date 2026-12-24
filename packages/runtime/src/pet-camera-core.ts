/**
 * PetOrchestrator 与 CameraManager — v1.3 §4.1 Pet / Camera 接口与隐私安全边界（非视觉）。
 * Pet 只做接口编排与软件事件转发；Camera 默认内存环形缓冲不落盘原图，常驻隐私指示。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { PigException } from '@pig/contract';

export interface PetStateEvent { kind: 'mood' | 'animation' | 'bubble' | 'pose' | 'state'; value: string; durationMs?: number; payload?: Record<string, unknown>; at: string }
export interface PetAdapter {
  voice?: { in?(opts?: any): Promise<any> | any; out?(text: string, opts?: any): Promise<any> | any };
  ui?: { floatingInput?(opts?: any): Promise<string | null> | string | null };
  motion?: { play?(command: { action: string; speed: number; force: number; durationMs?: number }): Promise<any> | any };
  app?: { launch?(appId: string): Promise<any> | any };
  state: { report(event: PetStateEvent): void | Promise<void> };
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
}

export class PetOrchestrator {
  private adapter: PetAdapter;
  private policy?: any;
  private hardwareAuthorized: boolean;

  constructor(opts: { policy?: any; adapter?: PetAdapter; hardwareAuthorized?: boolean } = {}) {
    this.adapter = opts.adapter || new SoftwarePetAdapter();
    this.policy = opts.policy;
    this.hardwareAuthorized = Boolean(opts.hardwareAuthorized);
  }

  setAdapter(adapter: PetAdapter): void { this.adapter = adapter; }

  async reportState(mood: string, activity = 'idle', extra?: Record<string, unknown>): Promise<void> {
    await this.adapter.state.report({ kind: 'state', value: mood, at: new Date().toISOString(), payload: { activity, ...extra } });
  }

  async bubble(text: string, durationMs = 4000): Promise<void> {
    await this.adapter.state.report({ kind: 'bubble', value: text, durationMs, at: new Date().toISOString() });
  }

  async playMotion(cmd: { action: string; speed?: number; force?: number; durationMs?: number; hardware?: boolean }): Promise<{ executed: boolean; speed: number; force: number; reason?: string }> {
    const speed = Math.max(0, Math.min(0.6, cmd.speed ?? 0.4)); // 限速上限 0.6
    const force = Math.max(0, Math.min(0.5, cmd.force ?? 0.3)); // 限力上限 0.5
    if (cmd.hardware) {
      if (this.policy?.authorize) {
        const d = await this.policy.authorize({ principal: { type: 'agent', id: 'pet-orchestrator' }, action: 'pet.hardware.motion', resource: 'pet', riskClass: 'local_write' });
        if (!d.allowed && d.decision !== 'auto_allow' && d.decision !== 'policy_allow') {
          throw new PigException('PIG_FORBIDDEN', '硬件运动未获 pet.hardware.motion 权限');
        }
      } else if (!this.hardwareAuthorized) {
        throw new PigException('PIG_FORBIDDEN', '硬件运动未获 pet.hardware.motion 权限');
      }
    }
    if (this.adapter.motion?.play) {
      await this.adapter.motion.play({ action: cmd.action, speed, force, durationMs: cmd.durationMs });
    }
    return { executed: true, speed, force };
  }

  async launchApp(appId: string): Promise<{ ok: boolean }> {
    if (this.policy?.authorize) {
      const d = await this.policy.authorize({ principal: { type: 'agent', id: 'pet-orchestrator' }, action: 'app.launch', resource: appId, riskClass: 'local_write' });
      if (!d.allowed && d.decision !== 'auto_allow' && d.decision !== 'policy_allow') throw new PigException('PIG_FORBIDDEN', '应用启动未授权');
    }
    await this.adapter.app?.launch?.(appId);
    return { ok: true };
  }
}

export class CameraManager {
  private maxBufferFrames: number;
  private sessions = new Map<string, { sessionId: string; source: string; frames: Array<{ frame: Buffer; meta?: any; at: number }>; startedAt: number; purpose?: string }>();
  private listeners = new Set<(ind: any) => void>();
  private processFrameFn?: (frame: Buffer, meta?: any) => void;

  constructor(opts: { maxBufferFrames?: number; processFrame?: (frame: Buffer, meta?: any) => void } = {}) {
    this.maxBufferFrames = opts.maxBufferFrames ?? 30;
    this.processFrameFn = opts.processFrame;
  }

  private notifyIndicator(): void {
    const ind = this.getIndicatorState();
    for (const fn of this.listeners) { try { fn(ind); } catch { /* ignore */ } }
  }

  onIndicatorChange(fn: (ind: any) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  startCapture(input: { source: string; purpose?: string }): string {
    const sessionId = `cam_${crypto.randomBytes(6).toString('hex')}`;
    this.sessions.set(sessionId, { sessionId, source: input.source, purpose: input.purpose, frames: [], startedAt: Date.now() });
    this.notifyIndicator();
    return sessionId;
  }

  pushFrame(sessionId: string, frame: Buffer | Uint8Array, meta?: Record<string, unknown>): { buffered: number } {
    const s = this.sessions.get(sessionId);
    if (!s) throw new PigException('PIG_NOT_FOUND', '采集会话不存在或未启动');
    s.frames.push({ frame: Buffer.from(frame), meta, at: Date.now() });
    while (s.frames.length > this.maxBufferFrames) s.frames.shift();
    this.processFrameFn?.(Buffer.from(frame), meta);
    return { buffered: s.frames.length };
  }

  saveSnapshot(sessionId: string, outDir: string, opts?: { authorized?: boolean; fileName?: string }): { filePath: string } {
    if (!opts?.authorized) {
      throw new PigException('PIG_FORBIDDEN', '摄像头原图默认仅存内存环形缓冲；落盘需显式授权 authorized=true');
    }
    const s = this.sessions.get(sessionId);
    if (!s || s.frames.length === 0) throw new PigException('PIG_NOT_FOUND', '没有可保存的帧');
    fs.mkdirSync(outDir, { recursive: true });
    const fileName = opts.fileName || `snapshot-${Date.now()}.bin`;
    const filePath = path.join(outDir, path.basename(fileName));
    fs.writeFileSync(filePath, s.frames[s.frames.length - 1].frame);
    return { filePath };
  }

  stopCapture(sessionId: string): void {
    this.sessions.delete(sessionId);
    this.notifyIndicator();
  }

  getIndicatorState(): { active: boolean; sessionIds: string[]; sources: string[] } {
    const active = this.sessions.size > 0;
    return {
      active,
      sessionIds: Array.from(this.sessions.keys()),
      sources: Array.from(new Set(Array.from(this.sessions.values()).map(s => s.source))),
    };
  }
}
