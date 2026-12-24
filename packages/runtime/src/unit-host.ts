/**
 * SubprocessUnitHost — ADR-0042(5) 独立 OS 子进程 Unit 宿主。
 * 崩溃自动恢复、超时强杀、窗口限频重启、空闲自动回收、取消信号转发。
 */
import { fork } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PigException } from '@pig/contract';

export interface SubprocessUnitHostOptions {
  unitId: string;
  entryPath: string;
  capabilities?: string[];
  modelDir?: string;
  idleTimeoutMs?: number;
  requestTimeoutMs?: number;
  maxRestartsPerWindow?: number;
  restartWindowMs?: number;
  env?: Record<string, string>;
  onCrash?: (info: { exitCode?: number | null; signal?: string | null; restartCount: number }) => void;
}

interface PendingRequest {
  requestId: string;
  opId: string;
  input: unknown;
  resolve: (value: unknown) => void;
  reject: (err: unknown) => void;
  timeoutMs: number;
  timer?: NodeJS.Timeout;
  retries: number;
  idempotent?: boolean;
  onAbort?: () => void;
  signal?: AbortSignal;
}

function resolveChildScript(): string {
  const scriptPath = fileURLToPath(new URL('./unit-host-child.mjs', import.meta.url));
  if (fs.existsSync(scriptPath)) return scriptPath;
  const fallback = path.resolve(path.dirname(scriptPath), '../src/unit-host-child.mjs');
  if (fs.existsSync(fallback)) return fallback;
  throw new PigException('PIG_INTERNAL', `unit-host-child.mjs not found at ${scriptPath} or ${fallback}`);
}

export class SubprocessUnitHost {
  readonly unitId: string;
  private entryPath: string;
  private modelDir?: string;
  private idleTimeoutMs: number;
  private requestTimeoutMs: number;
  private maxRestartsPerWindow: number;
  private restartWindowMs: number;
  private env?: Record<string, string>;
  private onCrashCb?: SubprocessUnitHostOptions['onCrash'];

  private child: ChildProcess | null = null;
  private startPromise: Promise<void> | null = null;
  private ready = false;
  private stopping = false;
  private intentionalExits = new WeakSet<ChildProcess>();
  private idleTimer?: NodeJS.Timeout;
  private restartTimestamps: number[] = [];
  private pending = new Map<string, PendingRequest>();
  private seq = 0;

  restartCount = 0;

  constructor(opts: SubprocessUnitHostOptions) {
    this.unitId = opts.unitId;
    this.entryPath = path.resolve(opts.entryPath);
    this.modelDir = opts.modelDir;
    this.idleTimeoutMs = opts.idleTimeoutMs ?? 600_000;
    this.requestTimeoutMs = opts.requestTimeoutMs ?? 60_000;
    this.maxRestartsPerWindow = opts.maxRestartsPerWindow ?? 5;
    this.restartWindowMs = opts.restartWindowMs ?? 60_000;
    this.env = opts.env;
    this.onCrashCb = opts.onCrash;
  }

  get pid(): number | undefined {
    return this.child && !this.child.killed ? this.child.pid : this.child?.pid;
  }

  isRunning(): boolean {
    return Boolean(this.child && this.ready && this.child.exitCode === null && this.child.signalCode === null);
  }

  async start(): Promise<void> {
    if (this.stopping) {
      throw new PigException('PIG_CAPABILITY_UNAVAILABLE', `unit host ${this.unitId} is stopping`);
    }
    if (this.isRunning()) return;
    if (this.startPromise) return this.startPromise;
    this.startPromise = this.spawnAndWaitReady().finally(() => {
      this.startPromise = null;
    });
    return this.startPromise;
  }

  private spawnAndWaitReady(): Promise<void> {
    const script = resolveChildScript();
    return new Promise<void>((resolve, reject) => {
      const child = fork(script, [], {
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
        serialization: 'advanced',
        execArgv: [],
        env: {
          ...process.env,
          ...this.env,
          PIG_UNIT_ENTRY: this.entryPath,
          PIG_UNIT_ID: this.unitId,
          PIG_MODEL_DIR: this.modelDir ?? '',
          PIG_UNIT_DIR: path.dirname(this.entryPath),
        },
      });
      this.child = child;
      this.ready = false;
      // Drain stdout/stderr so child never blocks on full pipe buffers.
      child.stdout?.on('data', () => {});
      let stderrTail = '';
      child.stderr?.on('data', (d) => { stderrTail = (stderrTail + d.toString()).slice(-600); });

      let settled = false;
      const readyTimer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try { child.kill('SIGKILL'); } catch { /* ignore */ }
        reject(new PigException('PIG_TIMEOUT', `unit host ${this.unitId} failed to become ready within 15s`));
      }, 15_000);

      child.on('message', (msg: any) => {
        if (!msg || typeof msg !== 'object') return;
        if (msg.type === 'ready') {
          if (!settled) {
            settled = true;
            clearTimeout(readyTimer);
            this.ready = true;
            this.resetIdleTimer();
            resolve();
          }
          return;
        }
        if (msg.type === 'result') {
          const p = this.pending.get(msg.requestId);
          if (!p) return;
          this.pending.delete(msg.requestId);
          if (p.timer) clearTimeout(p.timer);
          if (p.signal && p.onAbort) p.signal.removeEventListener('abort', p.onAbort);
          this.resetIdleTimer();
          if (msg.ok) {
            p.resolve(msg.output);
          } else {
            const e = msg.error ?? {};
            p.reject(new PigException(e.code || 'PIG_UPSTREAM_ERROR', e.message || 'unit execution failed', { retryable: e.retryable }));
          }
        }
      });

      child.on('exit', (code, signal) => {
        if (this.child === child) {
          this.child = null;
          this.ready = false;
        }
        if (this.idleTimer) {
          clearTimeout(this.idleTimer);
          this.idleTimer = undefined;
        }
        if (!settled) {
          settled = true;
          clearTimeout(readyTimer);
          reject(new PigException('PIG_CAPABILITY_UNAVAILABLE', `unit host ${this.unitId} exited before ready (code=${code}, signal=${signal})${stderrTail.trim() ? ': ' + stderrTail.trim().slice(-300) : ''}`));
        }
        if (this.stopping || this.intentionalExits.has(child)) return;
        this.handleCrash(code, signal);
      });
      child.on('error', (err) => {
        if (!settled) {
          settled = true;
          clearTimeout(readyTimer);
          reject(new PigException('PIG_CAPABILITY_UNAVAILABLE', `unit host spawn error: ${err.message}`));
        }
      });
    });
  }

  private handleCrash(exitCode: number | null, signal: string | null): void {
    if (this.stopping) return;
    const now = Date.now();
    this.restartTimestamps = this.restartTimestamps.filter((t) => now - t < this.restartWindowMs);
    this.restartTimestamps.push(now);
    this.restartCount += 1;
    try {
      this.onCrashCb?.({ exitCode, signal, restartCount: this.restartCount });
    } catch { /* ignore user callback errors */ }

    const pendingList = [...this.pending.values()];
    this.pending.clear();

    const exceeded = this.restartTimestamps.length > this.maxRestartsPerWindow;
    if (exceeded) {
      for (const p of pendingList) {
        if (p.timer) clearTimeout(p.timer);
        p.reject(new PigException('PIG_CAPABILITY_UNAVAILABLE', `unit host ${this.unitId} exceeded max restarts in window`));
      }
      return;
    }

    for (const p of pendingList) {
      if (p.idempotent === false) {
        // ADR-0009 at-most-once pause: non-idempotent side effect must never be blindly replayed on crash
        if (p.timer) clearTimeout(p.timer);
        p.reject(new PigException('PIG_UPSTREAM_ERROR', `unit host ${this.unitId} crashed during non-idempotent request; at-most-once pause (exitCode=${exitCode}, signal=${signal})`, { details: { atMostOncePause: true, uncertainOutcome: true, exitCode, signal } }));
        continue;
      }
      if (p.retries >= 1) {
        if (p.timer) clearTimeout(p.timer);
        p.reject(new PigException('PIG_UPSTREAM_ERROR', `unit host ${this.unitId} crashed during request (exitCode=${exitCode}, signal=${signal})`));
        continue;
      }
      p.retries += 1;
      void this.redispatch(p);
    }
  }

  private async redispatch(p: PendingRequest): Promise<void> {
    if (this.stopping) {
      p.reject(new PigException('PIG_CAPABILITY_UNAVAILABLE', `unit host ${this.unitId} stopped`));
      return;
    }
    try {
      await this.start();
    } catch (err) {
      p.reject(err);
      return;
    }
    this.pending.set(p.requestId, p);
    this.armRequestTimer(p);
    this.sendExecute(p);
  }

  private armRequestTimer(p: PendingRequest): void {
    if (p.timer) clearTimeout(p.timer);
    p.timer = setTimeout(() => {
      if (!this.pending.has(p.requestId)) return;
      this.pending.delete(p.requestId);
      if (p.signal && p.onAbort) p.signal.removeEventListener('abort', p.onAbort);
      p.reject(new PigException('PIG_TIMEOUT', `unit ${this.unitId} op ${p.opId} timed out after ${p.timeoutMs}ms`));
      // Kill hung child process to reclaim native runtime state; triggers crash recovery for others.
      const proc = this.child;
      if (proc) {
        try { proc.kill('SIGKILL'); } catch { /* ignore */ }
      }
    }, p.timeoutMs);
    p.timer.unref?.();
  }

  private sendExecute(p: PendingRequest): void {
    if (!this.child || !this.child.connected) {
      this.pending.delete(p.requestId);
      if (p.timer) clearTimeout(p.timer);
      p.reject(new PigException('PIG_CAPABILITY_UNAVAILABLE', `unit host ${this.unitId} IPC channel unavailable`));
      return;
    }
    try {
      this.child.send({ type: 'execute', requestId: p.requestId, opId: p.opId, input: p.input, modelDir: this.modelDir });
    } catch (err) {
      this.pending.delete(p.requestId);
      if (p.timer) clearTimeout(p.timer);
      p.reject(err);
    }
  }

  async execute(input: unknown, opts?: { timeoutMs?: number; signal?: AbortSignal; idempotent?: boolean }): Promise<unknown> {
    return this.executeOp('run', input, opts);
  }

  async executeOp(opId: string, input: unknown, opts?: { timeoutMs?: number; signal?: AbortSignal; idempotent?: boolean }): Promise<unknown> {
    if (opts?.signal?.aborted) {
      throw new PigException('PIG_INVALID_ARGUMENT', 'request signal already aborted');
    }
    await this.start();
    const requestId = `${this.unitId}-${Date.now().toString(36)}-${(++this.seq).toString(36)}`;
    return new Promise<unknown>((resolve, reject) => {
      const p: PendingRequest = {
        requestId,
        opId,
        input,
        resolve,
        reject,
        timeoutMs: opts?.timeoutMs ?? this.requestTimeoutMs,
        retries: 0,
        idempotent: opts?.idempotent,
      };
      if (opts?.signal) {
        p.signal = opts.signal;
        p.onAbort = () => {
          if (!this.pending.has(requestId)) return;
          this.pending.delete(requestId);
          if (p.timer) clearTimeout(p.timer);
          try { this.child?.send({ type: 'cancel', requestId }); } catch { /* ignore */ }
          reject(new PigException('PIG_TIMEOUT', `request ${requestId} cancelled by caller`));
        };
        opts.signal.addEventListener('abort', p.onAbort, { once: true });
      }
      this.pending.set(requestId, p);
      this.armRequestTimer(p);
      this.sendExecute(p);
    });
  }

  private resetIdleTimer(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    if (this.idleTimeoutMs <= 0 || this.stopping) return;
    if (this.pending.size > 0) return;
    this.idleTimer = setTimeout(() => {
      if (this.stopping || this.pending.size > 0 || !this.child) return;
      const proc = this.child;
      this.intentionalExits.add(proc);
      this.child = null;
      this.ready = false;
      try { proc.kill('SIGKILL'); } catch { /* ignore */ }
    }, this.idleTimeoutMs);
    this.idleTimer.unref?.();
  }

  killChild(signal?: string): void {
    // Intentionally bypasses this.stopping so crash self-healing path is exercised.
    const proc = this.child;
    if (proc) {
      try { proc.kill((signal as NodeJS.Signals) || 'SIGKILL'); } catch { /* ignore */ }
    }
  }

  async stop(): Promise<void> {
    this.stopping = true;
    this.ready = false;
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
    }
    const proc = this.child;
    if (proc) {
      this.intentionalExits.add(proc);
      await new Promise<void>((resolve) => {
        let done = false;
        const finish = () => { if (!done) { done = true; resolve(); } };
        const timer = setTimeout(() => {
          try { proc.kill('SIGKILL'); } catch { /* ignore */ }
          finish();
        }, 2000);
        timer.unref?.();
        proc.once('exit', () => {
          clearTimeout(timer);
          finish();
        });
        try {
          if (proc.connected) proc.send({ type: 'shutdown' });
          else { try { proc.kill('SIGKILL'); } catch { /* ignore */ } }
        } catch {
          try { proc.kill('SIGKILL'); } catch { /* ignore */ }
        }
      });
    }
    this.child = null;
    for (const [, p] of this.pending) {
      if (p.timer) clearTimeout(p.timer);
      if (p.signal && p.onAbort) p.signal.removeEventListener('abort', p.onAbort);
      p.reject(new PigException('PIG_CAPABILITY_UNAVAILABLE', `unit host ${this.unitId} stopped`));
    }
    this.pending.clear();
  }
}
