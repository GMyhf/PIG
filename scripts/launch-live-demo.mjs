#!/usr/bin/env node
/**
 * 为用户启动一套常驻可交互的 PIG 演示环境（独立后台进程，工具调用结束后持续运行）：
 * - 外部模型 Key 只通过环境变量传给 provider add，存进 Vault（配置只存 credentialRef）
 * - 拉起 Runtime -> 启动三方模拟网格（真实 SSH webserver + 模拟器子进程）-> 预置 1 条审批演示
 * - 打开总控制台浏览器窗口 + Edge --app 无边框悬浮球窗口
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn, spawnSync } from 'node:child_process';

const root = process.cwd();
const cli = path.join(root, 'apps/cli/dist/cli.js');
const dataDir = path.join(root, 'data');

function findKey() {
  if (process.env.BOHR_123_API_KEY) return process.env.BOHR_123_API_KEY;
  for (const fn of ['.env', '.credentials.yaml']) {
    const p = path.join('D:/Code/.dsh', fn);
    if (fs.existsSync(p)) {
      const m = fs.readFileSync(p, 'utf8').match(/["']?BOHR_123_API_KEY["']?\s*[:=]\s*["']?([^"'\n,}\s#]+)/);
      if (m) return m[1];
    }
  }
  return '';
}
const apiKey = findKey();

async function isPortFree(port) {
  return new Promise(resolve => {
    const srv = net.createServer();
    srv.once('error', () => resolve(false));
    srv.once('listening', () => { srv.close(() => resolve(true)); });
    srv.listen(port, '127.0.0.1');
  });
}

// 1. Pick port (prefer 17890)
let port = 17890;
if (!(await isPortFree(port))) {
  const r = await fetch('http://127.0.0.1:17890/health').catch(() => null);
  if (!r) port = 17891;
}

// 2. If key available and provider not yet in config, store secret in Vault first
const cfgPath = path.join(dataDir, 'pig.config.json');
let hasProvider = false;
try {
  const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  hasProvider = Array.isArray(cfg.providers) && cfg.providers.length > 0;
} catch { /* none */ }

if (apiKey && !hasProvider) {
  const pr = spawnSync(process.execPath, [
    cli, 'provider', 'add', '--dir', dataDir, '--type', 'openai-compatible',
    '--base-url', 'https://open.bohrium.com/openapi/model-gateway/v1',
    '--model', 'doubao-seed-2.1-lite', '--api-key-env', 'BOHR_123_API_KEY', '--provider-id', 'bohr-live',
  ], { cwd: root, env: { ...process.env, BOHR_123_API_KEY: apiKey }, encoding: 'utf8', timeout: 60000 });
  console.log('Provider add exit:', pr.status);
  const saved = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  console.log('Saved providers count:', saved.providers.length, 'plaintext key leaked in config:', JSON.stringify(saved).includes(apiKey));
}

// 3. Start persistent detached NodeRuntime server
const outLog = path.join(root, 'logs');
fs.mkdirSync(outLog, { recursive: true });
const logStream = fs.openSync(path.join(outLog, 'pig-server.log'), 'a');
const server = spawn(process.execPath, [cli, 'start', '--dir', dataDir, '--port', String(port)], {
  cwd: root, detached: true, stdio: ['ignore', logStream, logStream], windowsHide: true,
});
server.unref();

const baseUrl = `http://127.0.0.1:${port}`;
let healthy = false;
for (let i = 0; i < 90; i++) {
  await new Promise(r => setTimeout(r, 300));
  try {
    const r = await fetch(baseUrl + '/health');
    if (r.ok) { healthy = true; break; }
  } catch { /* retry */ }
}
if (!healthy) { console.error('Server failed to become healthy'); process.exit(1); }
console.log('Runtime healthy at', baseUrl, 'server PID:', server.pid);

// 4. Start three-party mesh demo (real SSH webserver + emulator process)
let meshRes = null;
try {
  const mr = await fetch(baseUrl + '/v1/mesh/demo', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'start' }),
  });
  meshRes = await mr.json();
  console.log('Mesh demo started summary:', JSON.stringify(meshRes.summary || meshRes));
} catch (e) { console.log('Mesh start note:', e.message); }

// 5. Seed one approval demo if none pending, plus starter pet chat if empty
try {
  const ap = await (await fetch(baseUrl + '/v1/approvals')).json();
  if (!(ap.items || []).length) {
    const t = await fetch(baseUrl + '/v1/ui/demo-approval-task', { method: 'POST' }).then(r => r.json());
    console.log('Approval demo task status:', t.status);
  }
  const hist = await (await fetch(baseUrl + '/v1/pet/history')).json();
  if (!(hist.items || []).length) {
    await fetch(baseUrl + '/v1/pet/history', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ item: { role: 'user', text: '你好猪球，今天帮我盯着一下组会的事情' } }) });
    await fetch(baseUrl + '/v1/pet/history', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ item: { role: 'pet', text: '没问题！你可以直接跟我说事，需要外部大模型的我都会真问模型；有高风险操作我都会先拿来给你批准～' } }) });
  }
} catch (e) { console.log('Seed note:', e.message); }

// 6. Open console in default browser + pet floating window in Edge --app (visible UI windows)
fs.writeFileSync(path.join(root, '.poc-cache/live-server.json'), JSON.stringify({ port, baseUrl, serverPid: server.pid, dataDir, startedAt: new Date().toISOString() }, null, 2));

const psOpenConsole = `Start-Process '${baseUrl}/console'`;
spawnSync('powershell.exe', ['-NoProfile', '-Command', psOpenConsole], { windowsHide: true });

// Launch real per-pixel transparent desktop pet (no white box background) instead of opaque browser window
const pyBin = fs.existsSync('D:/Code/anaconda/python.exe') ? 'D:/Code/anaconda/python.exe' : 'python';
const petScript = path.join(root, 'scripts/windows/desktop-pet-minimal.py');
const pet = spawn(pyBin, [petScript, '--backend', baseUrl], { detached: true, stdio: 'ignore', windowsHide: true });
pet.unref();
console.log('OPENED VISIBLE WINDOWS:', JSON.stringify({ console: baseUrl + '/console', pet: baseUrl + '/pet', settings: baseUrl + '/settings', serverPid: server.pid, port }));
