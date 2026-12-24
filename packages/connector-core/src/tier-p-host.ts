import { spawn, type ChildProcess } from 'node:child_process';
import type { ConnectorResult } from './types.js';

export interface TierPConnectorHostOptions {
  command: string;
  args?: string[];
  cwd: string;
  timeoutMs?: number;
  allowedEnv?: Record<string, string>;
}

interface PendingCall {
  resolve: (value: any) => void;
  reject: (reason: any) => void;
  timer: NodeJS.Timeout;
  method: string;
  proc: ChildProcess;
}

export interface RpcErrorObject {
  code?: number | string;
  message?: string;
  data?: unknown;
}

/**
 * Tier-P independent subprocess sandbox host.
 * Communicates via stdio NDJSON JSON-RPC 2.0, never uses node:vm, never inherits full process.env.
 */
export class TierPConnectorHost {
  readonly command: string;
  readonly args: string[];
  readonly cwd: string;
  readonly timeoutMs: number;
  readonly allowedEnv: Record<string, string>;

  private proc: ChildProcess | null = null;
  private nextId = 1;
  private pending = new Map<number | string, PendingCall>();
  private stdoutBuf = '';
  private stderrTail = '';
  private nonJsonCount = 0;
  private lastSpawnEnvKeys: string[] = [];

  constructor(opts: TierPConnectorHostOptions) {
    this.command = opts.command;
    this.args = opts.args ?? [];
    this.cwd = opts.cwd;
    this.timeoutMs = opts.timeoutMs ?? 30_000;
    this.allowedEnv = { ...(opts.allowedEnv ?? {}) };
  }

  get nonJsonLineCount(): number {
    return this.nonJsonCount;
  }

  get nonJsonLines(): number {
    return this.nonJsonCount;
  }

  get pid(): number | undefined {
    return this.proc?.pid;
  }

  get stderr(): string {
    return this.stderrTail;
  }

  get running(): boolean {
    return this.proc !== null && this.proc.exitCode === null && !this.proc.killed;
  }

  buildSanitizedEnv(): Record<string, string> {
    const env: Record<string, string> = {};
    const whitelist = ['PATH', 'SystemRoot', 'TEMP', 'TMP', 'LANG', 'USERPROFILE'];
    for (const key of whitelist) {
      const v = process.env[key];
      if (typeof v === 'string' && v.length > 0) env[key] = v;
    }
    for (const [k, v] of Object.entries(this.allowedEnv)) {
      if (typeof v === 'string') env[k] = v;
    }
    this.lastSpawnEnvKeys = Object.keys(env);
    return env;
  }

  ensureStarted(): ChildProcess {
    if (this.proc && this.proc.exitCode === null && !this.proc.killed) {
      return this.proc;
    }
    const env = this.buildSanitizedEnv();
    const proc = spawn(this.command, this.args, {
      shell: false,
      cwd: this.cwd,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    this.proc = proc;
    this.stdoutBuf = '';

    proc.stdout?.setEncoding('utf8');
    proc.stdout?.on('data', (chunk: string) => {
      if (this.proc !== proc) return;
      this.stdoutBuf += chunk;
      let idx: number;
      while ((idx = this.stdoutBuf.indexOf('\n')) !== -1) {
        const rawLine = this.stdoutBuf.slice(0, idx).replace(/\r$/, '');
        this.stdoutBuf = this.stdoutBuf.slice(idx + 1);
        const line = rawLine.trim();
        if (!line) continue;
        let msg: any;
        try {
          msg = JSON.parse(line);
        } catch {
          this.nonJsonCount++;
          continue;
        }
        if (!msg || typeof msg !== 'object') {
          this.nonJsonCount++;
          continue;
        }
        if (msg.id !== undefined && msg.id !== null && (msg.result !== undefined || msg.error !== undefined || 'result' in msg)) {
          const entry = this.pending.get(msg.id);
          if (entry) {
            this.pending.delete(msg.id);
            clearTimeout(entry.timer);
            if (msg.error) {
              const err = new Error(
                typeof msg.error.message === 'string' ? msg.error.message : 'Tier-P JSON-RPC error',
              ) as Error & { code?: unknown; data?: unknown };
              err.code = msg.error.code;
              err.data = msg.error.data;
              entry.reject(err);
            } else {
              entry.resolve(msg.result);
            }
          }
        }
        // Non-response notifications from child are ignored safely.
      }
    });

    proc.stderr?.setEncoding('utf8');
    proc.stderr?.on('data', (chunk: string) => {
      this.stderrTail = (this.stderrTail + chunk).slice(-65_536);
    });

    proc.on('error', (err) => {
      if (this.proc === proc) this.proc = null;
      this.rejectPendingForProcess(proc, err instanceof Error ? err : new Error(String(err)));
    });

    proc.on('exit', (code, signal) => {
      if (this.proc === proc) this.proc = null;
      this.rejectPendingForProcess(
        proc,
        new Error(`Tier-P subprocess exited (code=${String(code)}, signal=${String(signal)})`),
      );
    });

    return proc;
  }

  private rejectAllPending(err: Error): void {
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(err);
    }
    this.pending.clear();
  }

  private rejectPendingForProcess(proc: ChildProcess, err: Error): void {
    for (const [id, entry] of this.pending) {
      if (entry.proc === proc) {
        clearTimeout(entry.timer);
        this.pending.delete(id);
        entry.reject(err);
      }
    }
  }

  async call<T = any>(method: string, params: unknown, timeoutMs?: number): Promise<T> {
    const proc = this.ensureStarted();
    const id = this.nextId++;
    const payload = `${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`;
    const effectiveTimeout = timeoutMs ?? this.timeoutMs;

    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.pending.has(id)) return;
        this.pending.delete(id);
        try {
          proc.kill('SIGKILL');
        } catch {
          // ignore kill errors
        }
        if (this.proc === proc) this.proc = null;
        reject(new Error(`Tier-P call '${method}' timed out after ${effectiveTimeout}ms (subprocess killed)`));
      }, effectiveTimeout);
      timer.unref?.();

      this.pending.set(id, { resolve, reject, timer, method, proc });

      if (!proc.stdin || !proc.stdin.writable) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(new Error('Tier-P subprocess stdin is not writable'));
        return;
      }
      proc.stdin.write(payload, 'utf8', (err) => {
        if (err && this.pending.has(id)) {
          this.pending.delete(id);
          clearTimeout(timer);
          reject(err);
        }
      });
    });
  }

  execute(opId: string, input: unknown, ctx?: { timeoutMs?: number; signal?: AbortSignal }): Promise<ConnectorResult> {
    return this.call<ConnectorResult>('execute', { opId, input }, ctx?.timeoutMs);
  }

  async init(params: unknown = {}, timeoutMs?: number): Promise<any> {
    return this.call('init', params, timeoutMs);
  }

  async close(): Promise<void> {
    const proc = this.proc;
    this.proc = null;
    this.rejectAllPending(new Error('Tier-P host closed'));
    if (!proc) return;
    await new Promise<void>((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        try {
          proc.kill('SIGKILL');
        } catch {
          // ignore
        }
        finish();
      }, 1500);
      timer.unref?.();
      proc.once('exit', finish);
      try {
        proc.kill('SIGTERM');
      } catch {
        finish();
      }
    });
  }
}

export interface ConnectorResultLike {
  [key: string]: any;
}

/**
 * Tier-W (WebAssembly component / WIT host) interface contract placeholder (Phase 5).
 * Network/filesystem capabilities must go through an explicit capability gateway allowlist.
 */
export interface TierWHost {
  readonly sandboxTier: 'W';
  readonly memoryMaxPages: number;
  readonly allowedHostImports: readonly string[];
  callExport(name: string, args: unknown[]): Promise<unknown>;
  close(): Promise<void>;
}
