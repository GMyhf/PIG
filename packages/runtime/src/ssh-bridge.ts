/**
 * SshNodeBridge — 通过 SSH 在用户远端服务器上启动纯内存 JSON 行桥（不落任何远端文件）。
 * 远端只提供安全只读操作：ping / info / compute（固定纯函数计算，不接受任意代码执行）。
 * 关闭 stdin 或调用 close() 后远端进程立即退出，不留后台残留。
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import readline from 'node:readline';
import { PigException } from '@pig/contract';

// 远端内存运行脚本（纯 ESM dynamic import，不依赖 cwd 的 package.json 类型）
const REMOTE_WORKER_SRC = `
(async () => {
  const os = await import('node:os');
  const rl = (await import('node:readline')).createInterface({ input: process.stdin });
  const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
  rl.on('line', (line) => {
    const t = line.trim();
    if (!t) return;
    let req;
    try { req = JSON.parse(t); } catch { return; }
    const id = req.id;
    try {
      if (req.op === 'ping') {
        return send({ id, ok: true, result: { pong: true, pid: process.pid, hostname: os.hostname(), ts: Date.now() } });
      }
      if (req.op === 'info') {
        const loads = os.loadavg();
        return send({ id, ok: true, result: {
          pid: process.pid, hostname: os.hostname(), platform: process.platform, arch: process.arch,
          cpus: os.cpus().length, loadavg: loads.map(x => Math.round(x * 100) / 100),
          freeMemMB: Math.round(os.freemem() / 1048576), totalMemMB: Math.round(os.totalmem() / 1048576),
          uptimeSec: Math.round(os.uptime()),
        } });
      }
      if (req.op === 'compute') {
        const values = Array.isArray(req.params?.values) ? req.params.values.map(Number) : [];
        const sumSquares = values.reduce((acc, v) => acc + (Number.isFinite(v) ? v * v : 0), 0);
        const sum = values.reduce((acc, v) => acc + (Number.isFinite(v) ? v : 0), 0);
        return send({ id, ok: true, result: { sum, sumSquares, count: values.length, remotePid: process.pid, hostname: os.hostname() } });
      }
      send({ id, ok: false, error: 'unsupported_op' });
    } catch (e) {
      send({ id, ok: false, error: String(e && e.message || e).slice(0, 200) });
    }
  });
  rl.on('close', () => process.exit(0));
})().catch(() => process.exit(1));
`;

const B64 = Buffer.from(REMOTE_WORKER_SRC, 'utf8').toString('base64');

export interface SshBridgeStatus {
  alias: string;
  connected: boolean;
  remotePid?: number;
  remoteHostname?: string;
  lastError?: string;
}

export class SshNodeBridge {
  readonly alias: string;
  private child: ChildProcessWithoutNullStreams | null = null;
  private rl: readline.Interface | null = null;
  private seq = 0;
  private readonly pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();
  private startPromise: Promise<void> | null = null;

  constructor(alias = 'webserver') {
    this.alias = alias;
  }

  async start(timeoutMs = 12_000): Promise<void> {
    if (this.child && this.child.exitCode === null && !this.child.stdin.destroyed) return;
    if (this.startPromise) return this.startPromise;
    this.startPromise = this.spawnBridge(timeoutMs).finally(() => { this.startPromise = null; });
    return this.startPromise;
  }

  private spawnBridge(timeoutMs: number): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      // Pass the entire remote shell command as ONE single argv string so Windows ssh.exe cannot split quotes.
      const remoteCmd = 'node -e "eval(Buffer.from(' + "'" + B64 + "'" + ', ' + "'" + 'base64' + "'" + ').toString())"';
      const args = [
        '-o', 'BatchMode=yes',
        '-o', `ConnectTimeout=${Math.max(2, Math.ceil(timeoutMs / 2000))}`,
        '-o', 'StrictHostKeyChecking=accept-new',
        '-o', 'ServerAliveInterval=15',
        this.alias, remoteCmd,
      ];
      const child = spawn('ssh', args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
      this.child = child;
      const rl = readline.createInterface({ input: child.stdout });
      this.rl = rl;
      let stderrBuf = '';

      const onLine = (line: string) => {
        const s = line.trim();
        if (!s) return;
        let msg: any;
        try { msg = JSON.parse(s); } catch { return; } // ignore non-JSON stderr banner leaked to stdout
        const p = msg && typeof msg.id === 'number' ? this.pending.get(msg.id) : undefined;
        if (!p) return;
        this.pending.delete(msg.id);
        clearTimeout(p.timer);
        if (msg.ok) p.resolve(msg.result);
        else p.reject(new PigException('PIG_UPSTREAM_ERROR', `SSH remote bridge error: ${msg.error}`));
      };
      rl.on('line', onLine);
      child.stderr?.on('data', (d) => { stderrBuf = (stderrBuf + d.toString()).slice(-500); });

      const initTimer = setTimeout(() => {
        if (this.child !== child) return;
        try { child.kill('SIGKILL'); } catch { /* ignore */ }
        reject(new PigException('PIG_CAPABILITY_UNAVAILABLE', `SSH ${this.alias} 连接超时`, { details: { stderr: stderrBuf.slice(-200) } }));
      }, timeoutMs + 4000);

      child.once('spawn', async () => {
        // Probe ping to verify bridge actually up
        try {
          await this.call('ping', {}, Math.max(3000, timeoutMs - 1000));
          clearTimeout(initTimer);
          resolve();
        } catch (err) {
          clearTimeout(initTimer);
          try { child.kill('SIGKILL'); } catch { /* ignore */ }
          reject(err);
        }
      });
      child.on('exit', (code) => {
        clearTimeout(initTimer);
        if (this.child === child) {
          this.child = null;
          try { rl.close(); } catch { /* ignore */ }
          this.rl = null;
          for (const [id, p] of this.pending) {
            clearTimeout(p.timer);
            p.reject(new PigException('PIG_CAPABILITY_UNAVAILABLE', `SSH ${this.alias} 桥连接断开 (exit=${code})`, { details: { stderr: stderrBuf.slice(-200) } }));
            this.pending.delete(id);
          }
        }
      });
    });
  }

  async call(op: string, params: Record<string, unknown> = {}, timeoutMs = 12_000): Promise<any> {
    if (!this.child || this.child.exitCode !== null || this.child.stdin.destroyed) {
      await this.start(timeoutMs);
    }
    const child = this.child!;
    return new Promise((resolve, reject) => {
      const id = ++this.seq;
      const timer = setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new PigException('PIG_TIMEOUT', `SSH 远端调用 ${op} 超时 (${timeoutMs}ms)`));
        }
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer });
      try {
        child.stdin.write(JSON.stringify({ id, op, params }) + '\n');
      } catch (e) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(e);
      }
    });
  }

  isConnected(): boolean {
    return Boolean(this.child && this.child.exitCode === null && !this.child.stdin.destroyed);
  }

  status(): SshBridgeStatus {
    return { alias: this.alias, connected: this.isConnected() };
  }

  close(): void {
    for (const [, p] of this.pending) clearTimeout(p.timer);
    this.pending.clear();
    try { this.rl?.close(); } catch { /* ignore */ }
    if (this.child) {
      try { this.child.stdin.end(); } catch { /* ignore */ }
      const c = this.child;
      setTimeout(() => { try { if (c.exitCode === null) c.kill('SIGKILL'); } catch { /* ignore */ } }, 1200).unref();
    }
    this.child = null;
  }
}
