import { spawn, spawnSync } from 'node:child_process';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { PigException } from '@pig/contract';

export function killProcessTree(proc: ChildProcessWithoutNullStreams | null | undefined): void {
  if (!proc || proc.pid === undefined || proc.killed) return;
  try {
    if (process.platform === 'win32') {
      const killer = spawn('taskkill', ['/pid', String(proc.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      killer.unref();
    } else {
      try { process.kill(-proc.pid, 'SIGKILL'); } catch { try { proc.kill('SIGKILL'); } catch { /* already exited */ } }
    }
  } catch {
    try { proc.kill('SIGKILL'); } catch { /* ignore */ }
  }
}

export function buildSafeChildEnv(extra?: Record<string, string>): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  const keepExact = new Set([
    'PATH', 'Path', 'PATHEXT', 'HOME', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH',
    'APPDATA', 'LOCALAPPDATA', 'SystemRoot', 'WINDIR', 'ComSpec', 'COMSPEC', 'TEMP', 'TMP', 'TMPDIR',
    'LANG', 'LC_ALL', 'LC_CTYPE', 'TERM', 'USER', 'LOGNAME', 'SHELL', 'HOSTNAME',
    'OPENAI_API_KEY', 'OPENAI_BASE_URL', 'ANTHROPIC_API_KEY', 'ANTHROPIC_BASE_URL', 'MOONSHOT_API_KEY',
    'DEEPSEEK_API_KEY', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME',
  ]);
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && keepExact.has(k)) out[k] = v;
  }
  out.NO_COLOR = '1';
  if (extra) for (const [k, v] of Object.entries(extra)) out[k] = v;
  return out;
}

export interface AcpTurnOptions {
  file: string;
  args: string[];
  cwd: string;
  prompt: string;
  sessionId?: string;
  allowWrite?: boolean;
  timeoutMs?: number;
  signal?: AbortSignal;
  env?: Record<string, string>;
  onEvent?: (e: { type: string; text?: string; title?: string }) => void;
}

export interface AcpTurnResult {
  text: string;
  sessionId: string;
  stopReason?: string;
}

export function runAcpTurn(opts: AcpTurnOptions): Promise<AcpTurnResult> {
  const timeoutMs = opts.timeoutMs ?? 180_000;
  return new Promise((resolve, reject) => {
    let settled = false;
    let sessionId = opts.sessionId || '';
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn(opts.file, opts.args, {
        cwd: opts.cwd,
        env: buildSafeChildEnv(opts.env),
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        shell: false,
      });
    } catch (e) {
      reject(new PigException('PIG_CAPABILITY_UNAVAILABLE', `ACP agent 启动失败: ${(e as Error).message}`));
      return;
    }

    let lineBuf = '';
    let stderrTail = '';
    const chunks: string[] = [];
    let nextId = 1;
    const pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void; method: string }>();

    const cleanup = () => {
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onAbort);
      try { child.stdin.destroy(); } catch { /* ignore */ }
      if (child.exitCode === null && child.signalCode === null) {
        try {
          if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
          else killProcessTree(child);
        } catch { /* already gone */ }
      }
    };
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };
    const done = (text: string, stopReason?: string) => {
      if (settled) return;
      settled = true;
      const result: AcpTurnResult = { text: text.trim(), sessionId, ...(stopReason ? { stopReason } : {}) };
      cleanup();
      resolve(result);
    };
    const timer = setTimeout(() => {
      try { sendNotification('session/cancel', { sessionId }); } catch { /* ignore */ }
      fail(new PigException('PIG_TIMEOUT', `ACP 智能体执行超时 (${timeoutMs}ms)`));
    }, timeoutMs);
    const onAbort = () => {
      try { if (sessionId) sendNotification('session/cancel', { sessionId }); } catch { /* ignore */ }
      fail(new PigException('PIG_CANCELLED', 'ACP 智能体调用已取消'));
    };
    opts.signal?.addEventListener('abort', onAbort, { once: true });

    function sendRaw(msg: Record<string, any>): void {
      if (!child.stdin.writable) throw new Error('ACP stdin not writable');
      child.stdin.write(JSON.stringify(msg) + '\n');
    }
    function sendRequest(method: string, params: Record<string, any>): Promise<any> {
      const id = nextId++;
      return new Promise((res, rej) => {
        pending.set(id, { resolve: res, reject: rej, method });
        try { sendRaw({ jsonrpc: '2.0', id, method, params }); } catch (e) { pending.delete(id); rej(e as Error); }
      });
    }
    function sendNotification(method: string, params: Record<string, any>): void {
      sendRaw({ jsonrpc: '2.0', method, params });
    }

    child.stderr.on('data', (c: Buffer) => {
      stderrTail = (stderrTail + c.toString('utf8')).slice(-2000);
    });
    child.on('error', (err) => {
      fail(new PigException('PIG_CAPABILITY_UNAVAILABLE', `ACP 子进程错误: ${err.message}`));
    });
    child.on('exit', (code) => {
      if (settled) return;
      const collected = chunks.join('');
      if (code === 0 && collected.trim()) done(collected);
      else fail(new PigException('PIG_UPSTREAM_ERROR', `ACP 智能体进程提前退出 (code=${code})${stderrTail ? ': ' + stderrTail.slice(-400) : ''}`));
    });

    child.stdout.on('data', (c: Buffer) => {
      lineBuf += c.toString('utf8');
      for (;;) {
        const nl = lineBuf.indexOf('\n');
        if (nl < 0) break;
        const line = lineBuf.slice(0, nl).trim();
        lineBuf = lineBuf.slice(nl + 1);
        if (!line) continue;
        let msg: any;
        try { msg = JSON.parse(line); } catch { continue; }
        void handleMessage(msg);
      }
    });

    async function handleMessage(msg: any): Promise<void> {
      if (msg.id !== undefined && msg.method) {
        // Agent-to-client request (permissions / fs / terminal)
        if (msg.method === 'session/request_permission') {
          const p = msg.params || {};
          const options: Array<{ optionId?: string; id?: string; kind?: string }> = Array.isArray(p.options) ? p.options : [];
          let chosen: { optionId?: string; id?: string } | undefined;
          if (opts.allowWrite) {
            chosen = options.find(o => (o.kind || o.optionId || o.id || '').includes('allow_once'))
              || options.find(o => (o.kind || o.optionId || o.id || '').includes('allow'));
          }
          if (!chosen) chosen = options.find(o => (o.kind || o.optionId || o.id || '').includes('reject'));
          opts.onEvent?.({ type: 'permission', title: p.toolCall?.title || p.toolCall?.name || 'permission' });
          try {
            sendRaw({
              jsonrpc: '2.0',
              id: msg.id,
              result: chosen
                ? { outcome: { outcome: 'selected', optionId: chosen.optionId || chosen.id } }
                : { outcome: { outcome: 'cancelled' } },
            });
          } catch { /* ignore */ }
          return;
        }
        try {
          sendRaw({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: `Client method ${String(msg.method)} disabled by PIG bridge` } });
        } catch { /* ignore */ }
        return;
      }
      if (msg.id !== undefined && (msg.result !== undefined || msg.error !== undefined)) {
        const entry = pending.get(Number(msg.id));
        if (!entry) return;
        pending.delete(Number(msg.id));
        if (msg.error) entry.reject(new Error(String(msg.error.message || JSON.stringify(msg.error))));
        else entry.resolve(msg.result);
        return;
      }
      if (msg.method === 'session/update') {
        const u = msg.params?.update || {};
        const kind = String(u.sessionUpdate || u.type || '');
        if (kind === 'agent_message_chunk' || kind === 'agent_message') {
          const text = typeof u.content === 'string' ? u.content : Array.isArray(u.content) ? u.content.map((c: any) => c?.text || '').join('') : (u.content?.text || '');
          if (text) {
            chunks.push(text);
            opts.onEvent?.({ type: 'text', text });
          }
        } else if (kind === 'tool_call' || kind === 'tool_call_update') {
          opts.onEvent?.({ type: 'tool', title: u.title || u.name || kind });
        }
      }
    }

    (async () => {
      try {
        await sendRequest('initialize', {
          protocolVersion: 1,
          clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
          clientInfo: { name: 'pig-grid', version: '0.1.0' },
        });
        if (sessionId) {
          try {
            await sendRequest('session/load', { sessionId, cwd: opts.cwd, mcpServers: [] });
          } catch {
            const created = await sendRequest('session/new', { cwd: opts.cwd, mcpServers: [] });
            sessionId = String(created?.sessionId || '');
          }
        } else {
          const created = await sendRequest('session/new', { cwd: opts.cwd, mcpServers: [] });
          sessionId = String(created?.sessionId || '');
        }
        if (!sessionId) throw new Error('ACP session/new did not return sessionId');
        const res = await sendRequest('session/prompt', {
          sessionId,
          prompt: [{ type: 'text', text: opts.prompt }],
        });
        done(chunks.join(''), res?.stopReason);
      } catch (e) {
        const msg = (e as Error).message || String(e);
        fail(new PigException('PIG_UPSTREAM_ERROR', `ACP 调用失败: ${msg}${stderrTail ? ` (${stderrTail.slice(-200)})` : ''}`));
      }
    })();
  });
}
