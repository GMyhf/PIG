import { describe, it, expect, afterEach } from 'vitest';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';

const dirs: string[] = [];
let serverProc: any;
afterEach(async () => {
  if (serverProc && serverProc.exitCode === null) {
    serverProc.kill('SIGTERM');
    await new Promise(r => {
      const t = setTimeout(() => { try { serverProc.kill('SIGKILL'); } catch { /* ignore */ } r(null); }, 6000);
      serverProc.on('exit', () => { clearTimeout(t); r(null); });
    });
    serverProc = undefined;
  }
  while (dirs.length) { try { fs.rmSync(dirs.pop()!, { recursive: true, force: true }); } catch { /* ignore */ } }
});

describe('CLI persistence & restart flow: provider add -> restart start -> Vault credential injection via HTTP LLM call', () => {
  it('survives process restart with secret in Vault and restored ProviderCore', async () => {
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
    const cli = path.join(root, 'apps/cli/dist/cli.js');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-cli-restart-'));
    dirs.push(dir);

    // Tiny local OpenAI-compatible mock that asserts Bearer header arrives from Vault
    const receivedAuth: string[] = [];
    const mockServer = http.createServer((req, res) => {
      let body = '';
      req.on('data', d => { body += d; });
      req.on('end', () => {
        if (req.url === '/v1/models') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ data: [{ id: 'mock-persist-model' }] }));
          return;
        }
        if (req.url === '/v1/chat/completions') {
          receivedAuth.push(String(req.headers.authorization || ''));
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            id: 'chatcmpl-1', object: 'chat.completion', created: Math.floor(Date.now() / 1000),
            model: 'mock-persist-model',
            choices: [{ index: 0, message: { role: 'assistant', content: '重启后模型调用成功' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 },
          }));
          return;
        }
        res.writeHead(404); res.end('{}');
      });
    });
    await new Promise<void>(r => mockServer.listen(0, '127.0.0.1', () => r()));
    const mockUrl = `http://127.0.0.1:${(mockServer.address() as any).port}/v1`;
    try {
      const run = (args: string[]) => new Promise<{ code: number | null; out: string; err: string }>((resolve) => {
        const c = spawn(process.execPath, [cli, ...args], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
        let out = '', err = '';
        c.stdout.on('data', d => { out += d; });
        c.stderr.on('data', d => { err += d; });
        c.on('close', code => resolve({ code, out, err }));
        setTimeout(() => { try { c.kill('SIGKILL'); } catch { /* ignore */ } }, 45000);
      });

      const initR = await run(['init', '--dir', dir]);
      expect(initR.code).toBe(0);

      const secretKey = 'sk-restart-vault-secret-987654';
      const addR = await run(['provider', 'add', '--dir', dir, '--type', 'openai-compatible', '--base-url', mockUrl, '--model', 'mock-persist-model', '--api-key', secretKey]);
      expect(addR.code).toBe(0);
      expect(addR.out).not.toContain(secretKey);
      expect(fs.readFileSync(path.join(dir, 'pig.config.json'), 'utf8')).not.toContain(secretKey);

      // Start fresh CLI process (restart simulation) — 向 OS 申请真实空闲端口，避免并发随机端口碰撞
      const net = await import('node:net');
      const port = await new Promise<number>((resolve, reject) => {
        const probe = net.createServer();
        probe.once('error', reject);
        probe.listen(0, '127.0.0.1', () => {
          const addr = probe.address();
          const p = typeof addr === 'object' && addr ? addr.port : 0;
          probe.close(() => resolve(p));
        });
      });
      serverProc = spawn(process.execPath, [cli, 'start', '--dir', dir, '--port', String(port)], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
      let srvErr = '';
      let srvOut = '';
      serverProc.stderr?.on('data', d => { srvErr += String(d); });
      serverProc.stdout?.on('data', d => { srvOut += String(d); });
      const baseUrl = `http://127.0.0.1:${port}`;
      let healthy = false;
      for (let i = 0; i < 160; i++) {
        if (serverProc.exitCode !== null) {
          throw new Error(`CLI restart server exited early (code=${serverProc.exitCode}): ${srvErr.slice(-500)} ${srvOut.slice(-500)}`);
        }
        try {
          const r = await fetch(`${baseUrl}/health`);
          if (r.ok) { healthy = true; break; }
        } catch { /* retry */ }
        await new Promise(r => setTimeout(r, 150));
      }
      if (!healthy) throw new Error(`CLI restart server not healthy within 24s: ${srvErr.slice(-500)} ${srvOut.slice(-500)}`);
      const provs = await (await fetch(`${baseUrl}/v1/providers`)).json() as any;
      expect(provs.providers.length).toBe(1);
      expect(provs.providers[0].hasCredential).toBe(true);
      expect(JSON.stringify(provs)).not.toContain(secretKey);

      // Invoke LLM capability via HTTP -> should inject Vault credential into outbound Authorization header
      const inv = await (await fetch(`${baseUrl}/v1/capabilities/invoke`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          capabilityId: 'ai.pig.llm.complete',
          input: { messages: [{ role: 'user', content: '测试重启后调用' }], maxTokens: 50 },
        }),
      })).json() as any;
      const content = inv.result?.content ?? inv.result?.text ?? '';
      expect(String(content)).toContain('重启后模型调用成功');
      expect(receivedAuth.some(h => h.includes(secretKey))).toBe(true); // Vault key actually used to auth outbound
      expect(JSON.stringify(inv)).not.toContain(secretKey); // response never leaks key
    } finally {
      await new Promise<void>(r => mockServer.close(() => r()));
    }
  }, 90000);
});
