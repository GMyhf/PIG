import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { z } from 'zod';
import { PigException, toPigException } from '@pig/contract';
import type { ComputeUnitSpec } from '@pig/contract';

export const CodeExecInputSchema = z
  .object({
    language: z.enum(['node', 'python']),
    code: z.string().optional(),
    scriptPath: z.string().optional(),
    args: z.array(z.string()).optional(),
    timeoutMs: z.number().int().positive().max(120_000).default(15_000),
    maxOutputBytes: z.number().int().positive().default(65_536),
    env: z.record(z.string(), z.string()).optional(),
    allowedEnvKeys: z.array(z.string()).optional(),
    /** Default true: only whitelist OS env + allowedEnvKeys + explicit env. */
    cleanEnv: z.boolean().optional(),
    /** Explicit dangerous opt-in required before cleanEnv:false can inherit full host env. */
    allowUnsafeFullEnv: z.boolean().optional(),
    /** When false, timeouts/cancellations flag uncertainOutcome for caller-side at-most-once handling. */
    idempotent: z.boolean().optional(),
    keepSandbox: z.boolean().optional(),
  })
  .refine((v) => (v.code !== undefined) !== (v.scriptPath !== undefined), {
    message: 'exactly one of code or scriptPath must be provided',
  });

export type CodeExecInput = z.infer<typeof CodeExecInputSchema>;

export interface UnitRunContext {
  signal?: AbortSignal;
  modelDir?: string;
  opId?: string;
  idempotent?: boolean;
  [key: string]: unknown;
}

export interface CodeExecOutput {
  ok: boolean;
  exitCode: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  cancelled: boolean;
  truncated: boolean;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
  durationMs: number;
  /** 'cleaned' when sandbox temp dir was removed; actual path only if keepSandbox=true. */
  sandboxDir: string;
  language: 'node' | 'python';
  errorCode?: string;
  /** True when a non-idempotent run was interrupted by timeout/cancel and external side effects are uncertain. */
  uncertainOutcome?: boolean;
}

const ENV_WHITELIST_KEYS = ['PATH', 'SystemRoot', 'TEMP', 'TMP', 'LANG', 'USERPROFILE'] as const;

function readHostEnvCaseInsensitive(key: string): string | undefined {
  const direct = process.env[key];
  if (direct !== undefined) return direct;
  if (process.platform === 'win32') {
    const upper = key.toUpperCase();
    for (const k of Object.keys(process.env)) {
      if (k.toUpperCase() === upper) return process.env[k];
    }
  }
  return undefined;
}

export function buildCleanEnv(input: Pick<CodeExecInput, 'env' | 'allowedEnvKeys' | 'cleanEnv' | 'allowUnsafeFullEnv'>): Record<string, string> {
  // cleanEnv:false alone is not enough to leak host secrets; it requires explicit allowUnsafeFullEnv:true.
  if (input.cleanEnv === false && input.allowUnsafeFullEnv === true) {
    const out: Record<string, string> = { ...process.env } as Record<string, string>;
    for (const [key, val] of Object.entries(input.env ?? {})) {
      if (typeof val === 'string') out[key] = val;
    }
    return out;
  }
  const out: Record<string, string> = {};
  for (const key of ENV_WHITELIST_KEYS) {
    const val = readHostEnvCaseInsensitive(key);
    if (val !== undefined) out[key] = val;
  }
  for (const key of input.allowedEnvKeys ?? []) {
    if (typeof key !== 'string' || !key) continue;
    const val = process.env[key];
    if (val !== undefined) out[key] = val;
  }
  for (const [key, val] of Object.entries(input.env ?? {})) {
    if (typeof val === 'string') out[key] = val;
  }
  return out;
}

interface SpawnAttemptResult {
  exitCode: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  cancelled: boolean;
  truncated: boolean;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
  spawnErrorCode?: string;
  spawnErrorMessage?: string;
}

function runSpawnAttempt(
  exe: string,
  args: string[],
  opts: {
    cwd: string;
    env: Record<string, string>;
    timeoutMs: number;
    maxOutputBytes: number;
    signal?: AbortSignal;
  },
): Promise<SpawnAttemptResult> {
  return new Promise<SpawnAttemptResult>((resolve) => {
    const started = Date.now();
    let child;
    try {
      child = spawn(exe, args, {
        shell: false,
        cwd: opts.cwd,
        env: opts.env,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        // POSIX: own process group so grandchildren can be killed via negative pgid without touching parent group.
        // Windows: keep default detached:false and use taskkill /T /F for tree termination.
        detached: process.platform !== 'win32',
      });
    } catch (err) {
      resolve({
        exitCode: null,
        signal: null,
        stdout: '',
        stderr: err instanceof Error ? err.message : String(err),
        timedOut: false,
        cancelled: false,
        truncated: false,
        stdoutTruncated: false,
        stderrTruncated: false,
        spawnErrorCode: (err as { code?: string } | null)?.code ?? 'spawn_error',
      });
      return;
    }

    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    let outKept = 0;
    let errKept = 0;
    let stdoutTruncated = false;
    let stderrTruncated = false;
    let timedOut = false;
    let cancelled = false;
    let settled = false;
    let spawnError: { code?: string; message?: string } | null = null;

    let killRequested = false;
    const killChild = () => {
      const pid = child.pid;
      if (process.platform === 'win32') {
        if (pid && pid > 0) {
          try {
            const systemRoot = process.env.SystemRoot || 'C:\\Windows';
            const taskkillPath = path.join(systemRoot, 'System32', 'taskkill.exe');
            const taskkillExe = fs.existsSync(taskkillPath) ? taskkillPath : 'taskkill';
            spawnSync(taskkillExe, ['/PID', String(pid), '/T', '/F'], {
              shell: false,
              stdio: 'ignore',
              windowsHide: true,
              timeout: 5000,
            });
          } catch {
            // fall back to direct child kill below
          }
        }
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore kill race
        }
        return;
      }
      if (pid && pid > 0 && pid !== process.pid) {
        try {
          process.kill(-pid, 'SIGKILL');
        } catch {
          // group may already be gone; fall back to direct kill
        }
      }
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore kill race
      }
    };

    const ensureTreeKilled = () => {
      if (killRequested) return;
      killRequested = true;
      killChild();
    };

    const timer = setTimeout(() => {
      timedOut = true;
      ensureTreeKilled();
    }, opts.timeoutMs);
    timer.unref();

    const onAbort = () => {
      cancelled = true;
      ensureTreeKilled();
    };
    if (opts.signal) {
      if (opts.signal.aborted) {
        cancelled = true;
        ensureTreeKilled();
      } else {
        opts.signal.addEventListener('abort', onAbort, { once: true });
      }
    }

    child.stdout?.on('data', (chunk: Buffer) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (outKept < opts.maxOutputBytes) {
        const slice = buf.subarray(0, opts.maxOutputBytes - outKept);
        outChunks.push(slice);
        outKept += slice.length;
        if (slice.length < buf.length) stdoutTruncated = true;
      } else {
        stdoutTruncated = true;
      }
    });

    child.stderr?.on('data', (chunk: Buffer) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (errKept < opts.maxOutputBytes) {
        const slice = buf.subarray(0, opts.maxOutputBytes - errKept);
        errChunks.push(slice);
        errKept += slice.length;
        if (slice.length < buf.length) stderrTruncated = true;
      } else {
        stderrTruncated = true;
      }
    });

    child.on('error', (err: NodeJS.ErrnoException) => {
      spawnError = { code: err.code, message: err.message };
    });

    const finish = (code: number | null, sig: string | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onAbort);
      const result: SpawnAttemptResult = {
        // Keep timeout/cancel contract deterministic across OS kill mechanisms (taskkill vs SIGKILL).
        exitCode: timedOut || cancelled ? null : code,
        signal: timedOut || cancelled ? (sig ?? 'SIGKILL') : sig,
        stdout: Buffer.concat(outChunks).toString('utf8'),
        stderr: Buffer.concat(errChunks).toString('utf8'),
        timedOut,
        cancelled,
        truncated: stdoutTruncated || stderrTruncated,
        stdoutTruncated,
        stderrTruncated,
      };
      if (spawnError) {
        result.spawnErrorCode = spawnError.code ?? 'spawn_error';
        result.spawnErrorMessage = spawnError.message ?? 'spawn failed';
        if (!result.stderr && result.spawnErrorMessage) {
          result.stderr = result.spawnErrorMessage;
        }
      }
      // Small defer ensures OS releases executable/script handles before temp cleanup on Windows.
      setTimeout(() => resolve(result), 5);
    };

    child.on('close', (code, sig) => finish(code, sig));
  });
}

export class CodeExecUnit implements ComputeUnitSpec<CodeExecInput, CodeExecOutput> {
  static readonly unitId = '@pig/unit-code-exec';
  readonly unitId = '@pig/unit-code-exec';
  static readonly capabilityId = 'compute.code.exec';
  readonly capabilityId = 'compute.code.exec';
  static readonly computeProfile = { cpuThreadsDefault: 1, estimatedRamMb: 256, loadWattsHint: 15 };
  readonly computeProfile = { cpuThreadsDefault: 1, estimatedRamMb: 256, loadWattsHint: 15 };

  static validateInput(input: unknown): CodeExecInput {
    return defaultUnit.validateInput(input);
  }
  static run(input: unknown, ctx?: UnitRunContext): Promise<CodeExecOutput> {
    return defaultUnit.run(input, ctx);
  }

  validateInput(input: unknown): CodeExecInput {
    try {
      return CodeExecInputSchema.parse(input);
    } catch (err) {
      throw toPigException(err);
    }
  }

  async run(input: unknown, ctx?: UnitRunContext): Promise<CodeExecOutput> {
    const parsed = this.validateInput(input);
    const startedAt = Date.now();
    const sandboxPath = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-exec-'));
    const env = buildCleanEnv(parsed);
    const maxBytes = parsed.maxOutputBytes;

    const finishOutput = (
      attempt: Omit<CodeExecOutput, 'sandboxDir' | 'durationMs' | 'language'>,
    ): CodeExecOutput => {
      const durationMs = Date.now() - startedAt;
      return { ...attempt, durationMs, sandboxDir: parsed.keepSandbox ? sandboxPath : 'cleaned', language: parsed.language };
    };

    try {
      let scriptArg: string;
      if (parsed.scriptPath !== undefined) {
        scriptArg = path.resolve(parsed.scriptPath);
      } else {
        const scriptName = parsed.language === 'node' ? 'script.mjs' : 'script.py';
        scriptArg = path.join(sandboxPath, scriptName);
        fs.writeFileSync(scriptArg, parsed.code ?? '', 'utf8');
      }

      const extraArgs = parsed.args ?? [];
      let attempt = await runSpawnAttempt(
        parsed.language === 'node' ? process.execPath : 'python',
        parsed.language === 'node' ? [scriptArg, ...extraArgs] : [scriptArg, ...extraArgs],
        {
          cwd: sandboxPath,
          env,
          timeoutMs: parsed.timeoutMs,
          maxOutputBytes: maxBytes,
          signal: ctx?.signal,
        },
      );

      if (parsed.language === 'python' && attempt.spawnErrorCode === 'ENOENT') {
        // On Windows, Python launcher 'py' is often available when 'python' is not on PATH.
        const fallback = await runSpawnAttempt(
          'py',
          ['-3', scriptArg, ...extraArgs],
          {
            cwd: sandboxPath,
            env,
            timeoutMs: parsed.timeoutMs,
            maxOutputBytes: maxBytes,
            signal: ctx?.signal,
          },
        );
        if (fallback.spawnErrorCode !== 'ENOENT') {
          attempt = fallback;
        } else {
          return finishOutput({
            ok: false,
            exitCode: null,
            signal: null,
            stdout: '',
            stderr: 'python_not_found: neither python nor py is available on this node',
            timedOut: false,
            cancelled: false,
            truncated: false,
            stdoutTruncated: false,
            stderrTruncated: false,
            errorCode: 'python_not_found',
          });
        }
      }

      if (attempt.spawnErrorCode === 'ENOENT') {
        return finishOutput({
          ok: false,
          exitCode: null,
          signal: null,
          stdout: attempt.stdout,
          stderr: attempt.stderr || 'executable_not_found',
          timedOut: attempt.timedOut,
          cancelled: attempt.cancelled,
          truncated: attempt.truncated,
          stdoutTruncated: attempt.stdoutTruncated,
          stderrTruncated: attempt.stderrTruncated,
          errorCode: attempt.spawnErrorCode,
        });
      }

      const nonIdempotent = parsed.idempotent === false || ctx?.idempotent === false;
      const uncertainOutcome = nonIdempotent && (attempt.timedOut || attempt.cancelled);
      return finishOutput({
        ok: attempt.exitCode === 0 && !attempt.timedOut && !attempt.cancelled && attempt.exitCode !== null,
        exitCode: attempt.exitCode,
        signal: attempt.signal,
        stdout: attempt.stdout,
        stderr: attempt.stderr,
        timedOut: attempt.timedOut,
        cancelled: attempt.cancelled,
        truncated: attempt.truncated,
        stdoutTruncated: attempt.stdoutTruncated,
        stderrTruncated: attempt.stderrTruncated,
        ...(uncertainOutcome ? { uncertainOutcome: true } : {}),
      });
    } catch (err) {
      if (err instanceof PigException) throw err;
      throw toPigException(err);
    } finally {
      if (!parsed.keepSandbox) {
        try {
          fs.rmSync(sandboxPath, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
        } catch {
          // best-effort cleanup
        }
      }
    }
  }
}

const defaultUnit = new CodeExecUnit();
export const codeExecUnit = defaultUnit;
export const unit = defaultUnit;

export function createUnit(_opts?: unknown): CodeExecUnit {
  return new CodeExecUnit();
}

export const operations = {
  exec: (input: unknown, ctx?: UnitRunContext) => defaultUnit.run(input, ctx),
};

export default defaultUnit;
