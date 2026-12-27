/**
 * Wave 2 `impl-w2-p2` 官方插件安全与协议正确性回归测试：
 * - P0-8 飞书/邮件凭据目的地固定（防 input 覆盖盗 Vault 秘密，含真实子进程沙箱 + Vault 测试）
 * - P1-PLG-1 语音套件 VAD、纯文本直通标注、TTS 长文本分段拼接不截断、文件转写路径/DataFlow/objectRef
 * - P1-PLG-2 IMAP STARTTLS/最新 N 封未读/UID 游标、SMTP 反降级与 CRLF 防护、飞书倒序与 token 缓存 key
 * - P0-12 RSS/ICS/剪藏 SSRF 防护、URL 秘密脱敏、剪藏 objectRef 与归档失败诚实返回
 * - P1-PLG-3 ICS TZID 跨 DST 不漂移、序数 BYDAY/BYMONTHDAY/YEARLY/EXDATE、一次性与幂等 Routine 同步
 */
import { describe, it, expect, afterEach } from 'vitest';
import http from 'node:http';
import net from 'node:net';
import tls from 'node:tls';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { CredentialVault } from '@pig/vault';
import { RoutineCore } from '@pig/routine-core';
import { CapabilityRegistry, CapabilityGateway } from '../packages/runtime/src/capability.js';
import { PluginEcosystemManager } from '../packages/runtime/src/plugin-ecosystem.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const officialRoot = path.join(repoRoot, 'plugins', 'official');
const speechModelPath = path.join(officialRoot, 'speech-suite', 'model', 'speech-model.mjs');
const wavUtilsPath = path.join(officialRoot, 'speech-suite', 'model', 'wav-utils.mjs');

async function loadPluginScript(pluginDir: string, scriptRel: string) {
  const full = path.join(officialRoot, pluginDir, scriptRel);
  return import(pathToFileURL(full).href);
}

function makeCtx(cfg: Record<string, any> = {}, services: Record<string, any> = {}, extra: Record<string, any> = {}) {
  return {
    pluginId: 'test.w2p2',
    pluginDir: officialRoot,
    getConfig: async () => ({ ...cfg }),
    services,
    ...extra,
  };
}

const openServers: Array<http.Server | net.Server> = [];
const openSockets: net.Socket[] = [];
const tempDirs: string[] = [];
const managers: PluginEcosystemManager[] = [];
const routines: RoutineCore[] = [];

function makeTempDir(prefix: string): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(d);
  return d;
}

afterEach(async () => {
  for (const r of routines.splice(0)) {
    try { r.close(); } catch { /* ignore */ }
  }
  for (const m of managers.splice(0)) {
    try { m.disposeModels(); } catch { /* ignore */ }
    for (const pid of ['official.speech-suite', 'official.feishu', 'official.email', 'official.web-clipper']) {
      try { await m.disable(pid); } catch { /* ignore */ }
    }
    try { m.disposeModels(); } catch { /* ignore */ }
  }
  for (const s of openSockets.splice(0)) {
    try { s.destroy(); } catch { /* noop */ }
  }
  await Promise.all(openServers.splice(0).map((srv) => new Promise<void>((resolve) => {
    try { (srv as http.Server).closeAllConnections?.(); } catch { /* noop */ }
    try { srv.close(() => resolve()); } catch { resolve(); }
  })));
  for (const d of tempDirs.splice(0)) {
    try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* noop */ }
  }
});

async function startHttpServer(handler: http.RequestListener): Promise<{ server: http.Server; port: number; origin: string }> {
  const server = http.createServer(handler);
  openServers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as net.AddressInfo).port;
  return { server, port, origin: `http://127.0.0.1:${port}` };
}

async function startTcpServer(onConn: (sock: net.Socket) => void): Promise<{ server: net.Server; port: number }> {
  const server = net.createServer((s) => {
    openSockets.push(s);
    onConn(s);
  });
  openServers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as net.AddressInfo).port;
  return { server, port };
}

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(Buffer.from(c)));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
  });
}

async function captureError(p: Promise<any>): Promise<any> {
  let caught: any = null;
  try { await p; } catch (e) { caught = e; }
  expect(caught, '预期操作被拒绝/抛错，但实际成功了').toBeTruthy();
  return caught;
}

function errText(e: any): string {
  return `${e?.code || ''} ${e?.message || ''}`;
}

async function makePluginManager(runtimeServices: Record<string, any> = {}) {
  const dataDir = makeTempDir('pig-w2p2-eco-');
  const vault = new CredentialVault({ dir: path.join(dataDir, 'vault'), protection: 'file_key' });
  const registry = new CapabilityRegistry('local');
  const gateway = new CapabilityGateway({ registry, localNodeId: 'local' });
  const manager = new PluginEcosystemManager({
    dataDir,
    nodeId: 'local',
    vault,
    capabilities: registry,
    gateway,
    runtimeServices,
    bundledDir: officialRoot,
  });
  managers.push(manager);
  return { manager, gateway, vault, dataDir };
}

function encodePcm16Wav(pcm: Buffer, sampleRate = 16000, numChannels = 1): Buffer {
  const h = Buffer.alloc(44);
  h.write('RIFF', 0, 'ascii');
  h.writeUInt32LE(36 + pcm.length, 4);
  h.write('WAVE', 8, 'ascii');
  h.write('fmt ', 12, 'ascii');
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20);
  h.writeUInt16LE(numChannels, 22);
  h.writeUInt32LE(sampleRate, 24);
  h.writeUInt32LE(sampleRate * numChannels * 2, 28);
  h.writeUInt16LE(numChannels * 2, 32);
  h.writeUInt16LE(16, 34);
  h.write('data', 36, 'ascii');
  h.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([h, pcm]);
}

function makeTonePcm(durationMs: number, freq: number, sampleRate = 16000, amplitude = 12000): Buffer {
  const n = Math.round((sampleRate * durationMs) / 1000);
  const buf = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i++) {
    buf.writeInt16LE(Math.round(amplitude * Math.sin((2 * Math.PI * freq * i) / sampleRate)), i * 2);
  }
  return buf;
}

function makeTwoSegmentSpeechWav(sampleRate = 16000): Buffer {
  return encodePcm16Wav(Buffer.concat([
    Buffer.alloc(100 * sampleRate * 2 / 1000),
    makeTonePcm(800, 440, sampleRate),
    Buffer.alloc(700 * sampleRate * 2 / 1000),
    makeTonePcm(800, 660, sampleRate),
    Buffer.alloc(100 * sampleRate * 2 / 1000),
  ]), sampleRate, 1);
}

// 拦截特定 TEST-NET 非回环 IP 的 net.connect 重定向到本机模拟服务器（不触外网，专测非回环安全分支）
function interceptNetConnectForIps(targetIps: string[]) {
  const orig = net.connect;
  const set = new Set(targetIps);
  (net as any).connect = function (opts: any, ...rest: any[]) {
    if (opts && typeof opts === 'object' && opts.host && set.has(String(opts.host))) {
      return orig.call(net, { ...opts, host: '127.0.0.1' }, ...rest);
    }
    return orig.call(net, opts, ...rest);
  };
  return () => { (net as any).connect = orig; };
}

// ============================================================================
describe('P0-8 凭据目的地固定：防 input 覆盖盗 Vault 秘密', () => {
  it('飞书 getBaseUrl 非回环 input.baseUrl 拒绝，回环与显式 allowEndpointOverride 允许', async () => {
    const httpLib = await import(pathToFileURL(path.join(officialRoot, 'feishu-suite', 'lib', 'feishu-http.mjs')).href);
    const cfg = { baseUrl: 'https://open.feishu.cn/open-apis' };
    expect(httpLib.getBaseUrl(cfg, {})).toBe('https://open.feishu.cn/open-apis');
    expect(httpLib.getBaseUrl(cfg, { baseUrl: 'http://127.0.0.1:18080/open-apis' })).toBe('http://127.0.0.1:18080/open-apis');
    const e = await captureError(Promise.resolve().then(() => httpLib.getBaseUrl(cfg, { baseUrl: 'https://evil.attacker.example/open-apis' })));
    expect(errText(e)).toMatch(/PIG_FORBIDDEN/);
    expect(httpLib.getBaseUrl({ ...cfg, allowEndpointOverride: true }, { baseUrl: 'https://staging.feishu.example/open-apis/' }))
      .toBe('https://staging.feishu.example/open-apis');
  });

  it('真实子进程沙箱 + Vault appSecret：非回环 input.baseUrl 拒绝且 Vault 秘密只发往配置的 baseUrl', async () => {
    const VAULT_SECRET = 'vault-feishu-app-secret-9f8e7d6c5b';
    const state = { tokenCalls: 0, lastAuthBody: null as any, chatCalls: 0 };
    const { origin } = await startHttpServer(async (req, res) => {
      const body = await readBody(req);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (req.url?.includes('/auth/v3/tenant_access_token/internal')) {
        state.tokenCalls++;
        state.lastAuthBody = JSON.parse(body || '{}');
        res.end(JSON.stringify({ code: 0, expire: 7200, tenant_access_token: 'tok-vault-fixed' }));
        return;
      }
      if (req.url?.includes('/im/v1/chats')) {
        state.chatCalls++;
        res.end(JSON.stringify({ code: 0, data: { items: [{ chat_id: 'oc_ok', name: '目标群' }] } }));
        return;
      }
      res.end(JSON.stringify({ code: 404, msg: 'nf' }));
    });

    const { manager, gateway } = await makePluginManager();
    const ins = await manager.install({ pluginId: 'feishu-suite' }, { autoEnable: false });
    expect(ins.ok).toBe(true);
    await manager.updateConfig('official.feishu', {
      appId: 'cli_vault_fixed',
      appSecret: VAULT_SECRET,
      baseUrl: `${origin}/open-apis`,
    });
    await manager.ensureEnabled('official.feishu');

    // 调用方试图把请求指向非回环外部地址：必须在发 token 之前拒绝
    const err = await captureError(gateway.invoke('feishu.list_chats', { baseUrl: 'http://203.0.113.99:18080/open-apis' }));
    expect(errText(err)).toMatch(/PIG_FORBIDDEN|非回环/);
    expect(state.tokenCalls).toBe(0);
    expect(state.chatCalls).toBe(0);
    expect(JSON.stringify(err?.message || '')).not.toContain(VAULT_SECRET);

    // 正向对照：不传覆盖时正常走配置 baseUrl，并向配置主机出示 Vault 解密的 appSecret
    const ok = await gateway.invoke('feishu.list_chats', {});
    expect(ok.items[0].chat_id).toBe('oc_ok');
    expect(state.tokenCalls).toBe(1);
    expect(state.lastAuthBody).toEqual({ app_id: 'cli_vault_fixed', app_secret: VAULT_SECRET });
  }, 60_000);

  it('邮件 resolveMailConfig / mail.send：非回环 input.host / smtpHost / port 覆盖抛错，Vault pass 不外发', async () => {
    const cfgLib = await import(pathToFileURL(path.join(officialRoot, 'email-suite', 'lib', 'cfg.mjs')).href);
    const cfg = { host: 'imap.real-provider.com', imapPort: 993, smtpHost: 'smtp.real-provider.com', smtpPort: 465, user: 'victim@example.com', pass: 'vault-mail-pass-secret', secure: true };
    expect(() => cfgLib.resolveMailConfig(cfg, { host: '203.0.113.66' })).toThrowError(/非回环/);
    expect(() => cfgLib.resolveMailConfig(cfg, { imapPort: 8443 })).toThrowError(/非回环/);
    expect(() => cfgLib.resolveMailConfig(cfg, { smtpHost: 'smtp.attacker.example' })).toThrowError(/非回环/);
    expect(() => cfgLib.resolveMailConfig(cfg, { smtpPort: 2525 })).toThrowError(/非回环/);

    // 回环模拟服务器可覆盖
    const local = cfgLib.resolveMailConfig(cfg, { host: '127.0.0.1', imapPort: 1143, smtpHost: '127.0.0.1', smtpPort: 1465 });
    expect(local.host).toBe('127.0.0.1');
    expect(local.pass).toBe('vault-mail-pass-secret');
    // allowEndpointOverride 显式配置允许
    const overridden = cfgLib.resolveMailConfig({ ...cfg, allowEndpointOverride: true }, { host: 'staging.mail.example' });
    expect(overridden.host).toBe('staging.mail.example');

    // imapSecure / smtpSecure 分离
    const split = cfgLib.resolveMailConfig({ ...cfg, secure: true }, { imapSecure: true, smtpSecure: false });
    expect(split.imapSecure).toBe(true);
    expect(split.smtpSecure).toBe(false);

    // 脚本层拒绝（mail.send 不会建立 SMTP 连接）
    let netAttempted = false;
    const restore = interceptNetConnectForIps(['203.0.113.67']);
    (net as any).connect = new Proxy(net.connect, { apply(target, thisArg, argArray) { netAttempted = true; return Reflect.apply(target, thisArg, argArray); } });
    try {
      const sendMod = await loadPluginScript('email-suite', 'adapters/send.mjs');
      const err = await captureError(sendMod.run({ to: 'x@y.com', text: 'hi', host: '203.0.113.67', secure: false }, makeCtx(cfg)));
      expect(errText(err)).toMatch(/PIG_FORBIDDEN|非回环/);
      expect(netAttempted).toBe(false);
    } finally {
      restore();
    }
  }, 30_000);

  it('真实子进程沙箱 + Vault pass：mail.list_unread 非回环 host 覆盖被拒且不连接目标', async () => {
    const VAULT_PASS = 'vault-imap-password-ABC123';
    const { manager, gateway } = await makePluginManager();
    const ins = await manager.install({ pluginId: 'email-suite' }, { autoEnable: false });
    expect(ins.ok).toBe(true);
    await manager.updateConfig('official.email', {
      host: 'imap.configured.example',
      imapPort: 993,
      user: 'student@example.com',
      pass: VAULT_PASS,
      secure: true,
    });
    await manager.ensureEnabled('official.email');

    const err = await captureError(gateway.invoke('mail.list_unread', { host: '203.0.113.188', imapPort: 143, secure: false }));
    expect(errText(err)).toMatch(/PIG_FORBIDDEN|非回环/);
    expect(String(err?.message || '')).not.toContain(VAULT_PASS);
  }, 60_000);
});

// ============================================================================
describe('P1-PLG-1 语音套件：VAD、文本直通标注、TTS 不截断与文件转写安全', () => {
  it('splitTtsText 无损切分为 ≤450 字段，concatWavPcm16 生成合法单 RIFF WAV', async () => {
    const modelMod: any = await import(pathToFileURL(speechModelPath).href);
    const wavMod: any = await import(pathToFileURL(wavUtilsPath).href);
    const sentence = '冷原子干涉仪实验需要超高真空腔体与激光稳频系统，团队已完成第一阶段标定。';
    const longText = Array.from({ length: 70 }, (_, i) => `第${i + 1}句${sentence}`).join('');
    expect(longText.length).toBeGreaterThan(2500);
    const parts = modelMod.splitTtsText(longText, 450);
    expect(parts.length).toBeGreaterThanOrEqual(6);
    for (const p of parts) expect(p.length).toBeLessThanOrEqual(450);
    expect(parts.join('')).toBe(longText.trim());

    const pcmA = makeTonePcm(120, 440);
    const pcmB = makeTonePcm(150, 880);
    const merged = wavMod.concatWavPcm16([encodePcm16Wav(pcmA), encodePcm16Wav(pcmB), encodePcm16Wav(pcmA)]);
    expect(merged.toString('ascii', 0, 4)).toBe('RIFF');
    expect(merged.readUInt32LE(4)).toBe(merged.length - 8);
    expect(merged.readUInt32LE(40)).toBe(pcmA.length + pcmB.length + pcmA.length);
    expect(merged.subarray(44).equals(Buffer.concat([pcmA, pcmB, pcmA]))).toBe(true);
  });

  it('model.tts 对模拟底层 600 字截断服务做分段合成并拼回完整长音频，字数零丢失', async () => {
    const modelMod: any = await import(pathToFileURL(speechModelPath).href);
    const wavMod: any = await import(pathToFileURL(wavUtilsPath).href);
    const longReply = Array.from({ length: 45 }, (_, i) => `第${i + 1}段回复包含完整的物理讨论结论，绝不应当被静默截断。`).join('');
    expect(longReply.length).toBeGreaterThan(1200);

    const receivedLengths: number[] = [];
    // 模拟底层 synthesizeTtsWav：每次 slice(0, 600) 截断，并将文本 UTF-16 码元编码进 PCM
    const ttsStub = async (text: string) => {
      const truncated = String(text).slice(0, 600);
      receivedLengths.push(text.length);
      const pcm = Buffer.alloc(truncated.length * 2);
      for (let i = 0; i < truncated.length; i++) pcm.writeUInt16LE(truncated.charCodeAt(i), i * 2);
      return { audioBase64: encodePcm16Wav(pcm, 16000, 1).toString('base64'), format: 'wav', engine: 'stub-600' };
    };

    const model = await modelMod.createModel({ services: { ttsSynthesize: ttsStub }, getConfig: () => ({}) });
    const out = await model.tts(longReply);
    expect(out.ttsUnavailable).toBe(false);
    expect(receivedLengths.length).toBeGreaterThanOrEqual(3);
    for (const l of receivedLengths) expect(l).toBeLessThanOrEqual(450);

    const parsed = wavMod.parseWavPcm16(Buffer.from(out.audioBase64, 'base64'));
    const chars: string[] = [];
    for (let off = 0; off + 2 <= parsed.pcmBytes.length; off += 2) chars.push(String.fromCharCode(parsed.pcmBytes.readUInt16LE(off)));
    expect(chars.join('')).toBe(longReply.trim());
    expect(chars.length).toBe(longReply.trim().length);
    await model.dispose();
  });

  it('真实子进程沙箱：voice_turn 走 VAD 分段 ASR 并合并文本；text 直通显式标 inputMode:text；strictAudio 拒绝无音频', async () => {
    const asrInputs: string[] = [];
    const chatTexts: string[] = [];
    const transcribeWav = async (inp: any) => {
      asrInputs.push(String(inp?.audioBase64 || inp?.wavPath || '').slice(0, 32));
      return asrInputs.length === 1 ? '第一部分讨论完毕' : '第二部分开始行动';
    };
    const providerCompleteCalls: any[] = [];
    const services = {
      transcribeWav, // test_fixture 桩
      chat: { chat: async (i: any) => { chatTexts.push(i.text); return { threadId: i.threadId || 't1', reply: '收到合并后的会议语音' }; } }, // test_fixture 桩
      provider: { complete: async (req: any) => { providerCompleteCalls.push(req); return { content: '要点一\n要点二' }; } }, // test_fixture 桩
    };
    const { manager, gateway } = await makePluginManager(services);
    const ins = await manager.install({ pluginId: 'speech-suite' }, { autoEnable: false });
    expect(ins.ok).toBe(true);
    await manager.updateConfig('official.speech-suite', { ttsEnabled: false });
    await manager.ensureEnabled('official.speech-suite');

    const wav = makeTwoSegmentSpeechWav();
    const vRes: any = await gateway.invoke('speech.voice_turn', { audioBase64: wav.toString('base64'), threadId: 'th-vad' });
    expect(vRes.ok).toBe(true);
    expect(asrInputs.length).toBeGreaterThanOrEqual(2); // VAD 切成两段分别 ASR，而非整段一次 ASR
    expect(vRes.vadApplied).toBe(true);
    expect(vRes.vadSegmentCount).toBe(2);
    expect(vRes.transcript).toContain('第一部分讨论完毕');
    expect(vRes.transcript).toContain('第二部分开始行动');
    expect(chatTexts).toEqual([vRes.transcript]);
    expect(vRes.transcribedFromAudio).toBe(true);

    // 纯文本直通：显式标记非语音识别，isMock:false 但 inputMode 明确区分
    const tRes: any = await gateway.invoke('speech.transcribe', { text: '键盘输入的一句话' });
    expect(tRes.text).toBe('键盘输入的一句话');
    expect(tRes.transcript).toBe('键盘输入的一句话');
    expect(tRes.inputMode).toBe('text');
    expect(tRes.transcribedFromAudio).toBe(false);
    expect(tRes.fromText).toBe(true);
    expect(tRes.isMock).toBe(false);
    expect(tRes.note).toContain('未经语音识别');

    const strictErr = await captureError(gateway.invoke('speech.transcribe', { text: '不应冒充语音', strictAudio: true }));
    expect(errText(strictErr)).toMatch(/strictAudio|PIG_INVALID_ARGUMENT/);

    // transcribe_file wavPath 路径安全：拒 vault/ 下 wav、node-identity.json、.env 与非 wav 文件
    const baseDir = makeTempDir('pig-audio-path-guard-');
    const vaultDir = path.join(baseDir, 'vault');
    fs.mkdirSync(vaultDir, { recursive: true });
    const vaultWav = path.join(vaultDir, 'secret.wav');
    fs.writeFileSync(vaultWav, wav);
    const idJson = path.join(baseDir, 'node-identity.json');
    fs.writeFileSync(idJson, wav); // 即便伪装 WAV 内容也按文件名拒绝
    const envFile = path.join(baseDir, '.env');
    fs.writeFileSync(envFile, 'SECRET=1');
    for (const badPath of [vaultWav, idJson, envFile]) {
      const pErr = await captureError(gateway.invoke('speech.transcribe_file', { wavPath: badPath }));
      expect(errText(pErr)).toMatch(/PIG_FORBIDDEN|PIG_INVALID_ARGUMENT|vault|敏感|wavPath/);
    }
    expect(asrInputs.length).toBeGreaterThanOrEqual(2); // 路径守卫未触发额外 ASR
  }, 90_000);

  it('transcribe_file 默认 owned_nodes_only 摘要、objectRef pig:// 兜底，空转写不伪造纪要不归档', async () => {
    const fileMod = await loadPluginScript('speech-suite', 'adapters/file-transcribe.mjs');
    const wavMod: any = await import(pathToFileURL(wavUtilsPath).href);
    const wavBuf = wavMod.encodeWavPcm16(makeTonePcm(500, 440));
    const calls = { create: 0, complete: [] as any[] };
    const ctx = makeCtx({}, {
      dataCore: { createObject: async () => { calls.create++; return { namespace: 'meetings', objectId: 'obj-77' }; } },
      provider: { complete: async (req: any) => { calls.complete.push(req); return { content: '会议纪要要点' }; } },
    }, {
      models: {
        get: async () => ({
          instanceId: 'm-test',
          segmentWav: () => [{ startMs: 0, endMs: 500, pcmBase64: wavBuf.subarray(44).toString('base64') }],
          asr: async () => ({ text: '实验结论已经确认' }),
        }),
      },
    });
    const res = await fileMod.run({ audioBase64: wavBuf.toString('base64'), filename: 'lab.wav' }, ctx);
    expect(res.ok).toBe(true);
    expect(res.emptyTranscript).toBe(false);
    expect(res.dataFlow).toBe('owned_nodes_only');
    expect(calls.complete[0].dataFlow).toBe('owned_nodes_only');
    expect(res.objectRef).toBe('pig://meetings/obj-77');
    expect(res.archived).toBe(true);

    // ASR 全空：emptyTranscript:true、ok:false、不调 LLM 不归档
    const emptyCtx = makeCtx({}, {
      dataCore: { createObject: async () => { calls.create++; return {}; } },
      provider: { complete: async () => ({ content: '不应出现' }) },
    }, {
      models: {
        get: async () => ({
          instanceId: 'm-test',
          segmentWav: () => [{ startMs: 0, endMs: 500, pcmBase64: wavBuf.subarray(44).toString('base64') }],
          asr: async () => ({ text: '   ' }),
        }),
      },
    });
    const eRes = await fileMod.run({ audioBase64: wavBuf.toString('base64') }, emptyCtx);
    expect(eRes.emptyTranscript).toBe(true);
    expect(eRes.ok).toBe(false);
    expect(eRes.summary).toBeNull();
    expect(eRes.objectRef).toBeNull();
    expect(calls.create).toBe(1);
    expect(calls.complete).toHaveLength(1);
  });
});

// ============================================================================
describe('P1-PLG-2 IMAP / SMTP / 飞书协议正确性', () => {
  function makeFakeImapServer(opts: { starttls?: boolean; onStartTls?: (sock: net.Socket, tag: string) => void; searchUids?: number[] } = {}) {
    const commands: string[] = [];
    const { starttls = false, onStartTls, searchUids = [101, 102, 103, 104, 105] } = opts;
    const buildFetch = (uid: number) => {
      const rawMail = Buffer.from(`From: lab@example.com\r\nSubject: Mail-${uid}\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nContent body ${uid}\r\n`);
      return Buffer.concat([Buffer.from(`* 1 FETCH (UID ${uid} FLAGS () BODY[] {${rawMail.length}}\r\n`), rawMail, Buffer.from(')\r\n')]);
    };
    return startTcpServer((sock) => {
      sock.write('* OK IMAP4rev1 Mock ready\r\n');
      let buf = '';
      const handleData = (s: net.Socket | tls.TLSSocket, chunk: Buffer) => {
        buf += chunk.toString('utf8');
        for (;;) {
          const nl = buf.indexOf('\r\n');
          if (nl < 0) break;
          const line = buf.slice(0, nl);
          buf = buf.slice(nl + 2);
          commands.push(`${s.encrypted ? 'TLS' : 'PLAIN'}:${line}`);
          const sp = line.indexOf(' ');
          const tag = line.slice(0, sp);
          const cmd = line.slice(sp + 1).toUpperCase();
          if (cmd.startsWith('CAPABILITY')) {
            s.write(`* CAPABILITY IMAP4rev1 ${starttls && !s.encrypted ? 'STARTTLS ' : ''}AUTH=PLAIN\r\n${tag} OK CAPABILITY completed\r\n`);
          } else if (cmd.startsWith('STARTTLS')) {
            if (onStartTls) onStartTls(s as net.Socket, tag);
            else s.write(`${tag} NO STARTTLS unsupported\r\n`);
          } else if (cmd.startsWith('LOGIN')) {
            s.write(`${tag} OK LOGIN completed\r\n`);
          } else if (cmd.startsWith('SELECT')) {
            s.write(`* 5 EXISTS\r\n* OK [UIDVALIDITY 777] UIDs valid\r\n* OK [UIDNEXT 106] Predicted next UID\r\n${tag} OK [READ-WRITE] SELECT completed\r\n`);
          } else if (cmd.startsWith('UID SEARCH')) {
            s.write(`* SEARCH ${searchUids.join(' ')}\r\n${tag} OK SEARCH completed\r\n`);
          } else if (cmd.startsWith('UID FETCH')) {
            const m = /UID FETCH\s+([0-9,]+)/i.exec(line);
            const requested = (m ? m[1] : '').split(',').map(Number).filter(Boolean);
            // 故意逆序返回，验证客户端按请求的 UID 顺序（新到旧）排序输出
            for (const u of [...requested].reverse()) s.write(buildFetch(u));
            s.write(`${tag} OK UID FETCH completed\r\n`);
          } else if (cmd.startsWith('LOGOUT')) {
            s.write(`* BYE Bye\r\n${tag} OK LOGOUT completed\r\n`);
            s.end();
            return;
          } else {
            s.write(`${tag} OK OK\r\n`);
          }
        }
      };
      sock.on('data', (c) => handleData(sock, Buffer.from(c)));
      sock.on('error', () => {});
    }).then((s) => ({ ...s, commands }));
  }

  it('IMAP STARTTLS：非回环明文拒 LOGIN、STARTTLS 后被拒也不降级；回环升级 TLS 成功且取最新 N 封与游标', async () => {
    const imap: any = await loadPluginScript('email-suite', 'lib/imap.mjs');

    // 1) 非回环 + 服务器无 STARTTLS -> 拒绝且从不发 LOGIN
    const plainSrv = await makeFakeImapServer({ starttls: false });
    const restoreA = interceptNetConnectForIps(['203.0.113.41']);
    try {
      const e1 = await captureError(imap.fetchImapMessages({ host: '203.0.113.41', port: plainSrv.port, secure: false, user: 'u@example.com', pass: 'topsecret-imap-pw', limit: 2, timeoutMs: 4000 }));
      expect(errText(e1)).toMatch(/PIG_IMAP_TLS_REQUIRED/);
      expect(plainSrv.commands.some((c) => c.includes('LOGIN'))).toBe(false);
      expect(plainSrv.commands.some((c) => c.includes('topsecret-imap-pw'))).toBe(false);
    } finally { restoreA(); }

    // 2) 非回环 + 服务器广告 STARTTLS 但 STARTTLS 失败（回 NO）-> 拒绝且不在明文上 LOGIN
    const stNoSrv = await makeFakeImapServer({
      starttls: true,
      onStartTls: (sock, tag) => sock.write(`${tag} NO STARTTLS unavailable\r\n`),
    });
    const restoreB = interceptNetConnectForIps(['198.51.100.42']);
    try {
      const e2 = await captureError(imap.fetchImapMessages({ host: '198.51.100.42', port: stNoSrv.port, secure: false, user: 'u@example.com', pass: 'topsecret-imap-pw', limit: 2, timeoutMs: 4000 }));
      expect(errText(e2)).toMatch(/PIG_IMAP_TLS_REQUIRED/);
      expect(stNoSrv.commands.some((c) => c.startsWith('PLAIN:') && c.includes('STARTTLS'))).toBe(true);
      expect(stNoSrv.commands.some((c) => c.includes('LOGIN'))).toBe(false);
    } finally { restoreB(); }

    // 3) 回环 + STARTTLS 真 TLS 握手升级（openssl 自签证书，回环显式 rejectUnauthorized:false）
    const certDir = makeTempDir('pig-imap-cert-');
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', path.join(certDir, 'key.pem'), '-out', path.join(certDir, 'cert.pem'), '-days', '2', '-subj', '/CN=localhost'], { stdio: 'pipe' });
    const secureContext = tls.createSecureContext({ key: fs.readFileSync(path.join(certDir, 'key.pem')), cert: fs.readFileSync(path.join(certDir, 'cert.pem')) });

    const commands2: string[] = [];
    let activeTls: tls.TLSSocket | null = null;
    const buildRawMail = (uid: number) => Buffer.from(`From: lab@example.com\r\nSubject: Mail-${uid}\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nBody ${uid}\r\n`);
    const { port: tlsPort } = await startTcpServer((raw) => {
      raw.write('* OK IMAP4rev1 Mock ready\r\n');
      let buf = '';
      let inTls = false;
      const feed = (s: any, chunk: Buffer) => {
        buf += chunk.toString('utf8');
        for (;;) {
          const nl = buf.indexOf('\r\n');
          if (nl < 0) break;
          const line = buf.slice(0, nl);
          buf = buf.slice(nl + 2);
          commands2.push(`${s.encrypted ? 'TLS' : 'PLAIN'}:${line}`);
          const sp = line.indexOf(' ');
          const tag = line.slice(0, sp);
          const cmd = line.slice(sp + 1).toUpperCase();
          if (cmd.startsWith('CAPABILITY')) {
            s.write(`* CAPABILITY IMAP4rev1 ${!inTls ? 'STARTTLS ' : ''}AUTH=PLAIN\r\n${tag} OK CAPABILITY completed\r\n`);
          } else if (cmd.startsWith('STARTTLS')) {
            s.write(`${tag} OK Ready TLS\r\n`);
            raw.removeAllListeners('data');
            inTls = true;
            const tlsSock = new tls.TLSSocket(raw, { isServer: true, secureContext, requestCert: false });
            activeTls = tlsSock;
            openSockets.push(tlsSock);
            tlsSock.on('error', () => {});
            tlsSock.on('data', (c: Buffer) => feed(tlsSock, c));
            return;
          } else if (cmd.startsWith('LOGIN')) {
            s.write(`${tag} OK LOGIN completed\r\n`);
          } else if (cmd.startsWith('SELECT')) {
            s.write(`* 5 EXISTS\r\n* OK [UIDVALIDITY 777] UIDs valid\r\n* OK [UIDNEXT 106] Predicted next UID\r\n${tag} OK [READ-WRITE] SELECT completed\r\n`);
          } else if (cmd.startsWith('UID SEARCH')) {
            s.write('* SEARCH 101 102 103 104 105\r\n' + `${tag} OK SEARCH completed\r\n`);
          } else if (cmd.startsWith('UID FETCH')) {
            const m = /UID FETCH\s+([0-9,]+)/i.exec(line);
            const uids = (m ? m[1] : '').split(',').map(Number).filter(Boolean);
            for (const u of [...uids].reverse()) {
              const rawMail = buildRawMail(u);
              s.write(Buffer.concat([Buffer.from(`* 1 FETCH (UID ${u} FLAGS () BODY[] {${rawMail.length}}\r\n`), rawMail, Buffer.from(')\r\n')]));
            }
            s.write(`${tag} OK UID FETCH completed\r\n`);
          } else if (cmd.startsWith('LOGOUT')) {
            s.write(`* BYE Bye\r\n${tag} OK LOGOUT completed\r\n`);
            s.end();
            return;
          } else s.write(`${tag} OK OK\r\n`);
        }
      };
      raw.on('data', (c) => feed(raw, c));
      raw.on('error', () => {});
      void activeTls;
    });

    const ok = await imap.fetchImapMessages({ host: '127.0.0.1', port: tlsPort, secure: false, user: 'u@example.com', pass: 'pw-12345', limit: 2, rejectUnauthorized: false, timeoutMs: 8000 });
    expect(commands2[0]).toMatch(/^PLAIN:.* CAPABILITY/);
    expect(commands2[1]).toMatch(/^PLAIN:.* STARTTLS/);
    expect(commands2.some((c) => c.startsWith('TLS:') && c.includes(' LOGIN '))).toBe(true);
    const loginIdx = commands2.findIndex((c) => c.includes(' LOGIN '));
    expect(commands2[loginIdx].startsWith('TLS:')).toBe(true);
    // 最新 2 封 UID = 105, 104，且从新到旧排列
    expect(ok.items.map((i: any) => i.uid)).toEqual([105, 104]);
    expect(ok.uidValidity).toBe(777);
    expect(ok.uidNext).toBe(106);
    expect(ok.maxUid).toBe(105);

    // sinceUid 游标过滤：仅取 UID > 102 的最新 2 封 -> 105, 104
    const c2 = await imap.fetchImapMessages({ host: '127.0.0.1', port: tlsPort, secure: false, user: 'u@example.com', pass: 'pw-12345', limit: 5, sinceUid: 102, rejectUnauthorized: false, timeoutMs: 8000 });
    expect(c2.items.map((i: any) => i.uid)).toEqual([105, 104, 103]);
    // UIDVALIDITY 不匹配时旧游标失效，重新拉全量最新
    const c3 = await imap.fetchImapMessages({ host: '127.0.0.1', port: tlsPort, secure: false, user: 'u@example.com', pass: 'pw-12345', limit: 5, sinceUid: 104, uidValidity: 999, rejectUnauthorized: false, timeoutMs: 8000 });
    expect(c3.uidValidityChanged).toBe(true);
    expect(c3.items.map((i: any) => i.uid)).toEqual([105, 104, 103, 102, 101]);
  }, 40_000);

  it('SMTP 过滤 CRLF、校验邮箱格式、非回环 STARTTLS 剥离拒降级明文 AUTH（回环正常收发）', async () => {
    const smtp: any = await loadPluginScript('email-suite', 'lib/smtp.mjs');
    const mime = smtp.buildMimeMessage({
      from: 'alice@example.com',
      to: 'bob@example.com',
      subject: '周报\r\nX-Evil-Header: injected\r\nBcc: attacker@evil.example',
      text: 'body',
    });
    expect(mime).not.toMatch(/\r\nX-Evil-Header:/);
    expect(mime).not.toMatch(/\r\nBcc:/);

    expect(() => smtp.normalizeAddressList('ok@example.com\r\nMAIL FROM:<evil@x.com>')).toThrowError(/非法邮件地址|PIG_INVALID_ADDRESS/);
    expect(() => smtp.normalizeAddressList('not-an-email')).toThrowError();
    expect(() => smtp.buildMimeMessage({ from: 'a@b.com', to: ['good@b.com', 'bad address'], subject: 's', text: 't' })).toThrowError();

    // 本地 SMTP 模拟：EHLO 不广告 STARTTLS（模拟剥离）
    const transcript: string[] = [];
    const { port } = await startTcpServer((sock) => {
      sock.write('220 mock ESMTP ready\r\n');
      let buf = '';
      let authStep = 0;
      sock.on('data', (c) => {
        buf += c.toString('latin1');
        for (;;) {
          const nl = buf.indexOf('\r\n');
          if (nl < 0) break;
          const line = buf.slice(0, nl);
          buf = buf.slice(nl + 2);
          transcript.push(line);
          if (authStep === 1) { authStep = 2; sock.write('334 UGFzc3dvcmQ6\r\n'); continue; }
          if (authStep === 2) { authStep = 0; sock.write('235 2.7.0 OK\r\n'); continue; }
          const u = line.toUpperCase();
          if (u.startsWith('EHLO')) sock.write('250-mock\r\n250 AUTH LOGIN\r\n'); // 无 STARTTLS
          else if (u.startsWith('AUTH LOGIN')) { authStep = 1; sock.write('334 VXNlcm5hbWU6\r\n'); }
          else if (u.startsWith('MAIL FROM')) sock.write('250 OK\r\n');
          else if (u.startsWith('RCPT TO')) sock.write('250 OK\r\n');
          else if (u === 'DATA') sock.write('354 Go\r\n');
          else if (u === 'QUIT') { sock.write('221 Bye\r\n'); sock.end(); return; }
          else sock.write('250 OK\r\n');
        }
      });
    });

    const restore = interceptNetConnectForIps(['198.51.100.77']);
    try {
      const e = await captureError(smtp.sendSmtp({
        host: '198.51.100.77', port, secure: false, user: 'alice@example.com', pass: 'smtp-vault-pass',
        from: 'alice@example.com', to: 'bob@example.com', subject: 'hi', text: 'hello', timeoutMs: 5000,
      }));
      expect(errText(e)).toMatch(/PIG_SMTP_TLS_REQUIRED/);
      expect(transcript.some((l) => l.toUpperCase().startsWith('AUTH'))).toBe(false);
      expect(transcript.some((l) => l.includes(Buffer.from('smtp-vault-pass').toString('base64')))).toBe(false);
    } finally { restore(); }

    // 回环本地测试服务器仍允许明文 AUTH 跑通
    const ok = await smtp.sendSmtp({
      host: '127.0.0.1', port, secure: false, user: 'alice@example.com', pass: 'smtp-vault-pass',
      from: 'alice@example.com', to: 'bob@example.com', subject: 'hi', text: 'hello', timeoutMs: 5000,
    });
    expect(ok.ok).toBe(true);
    expect(transcript.some((l) => l.toUpperCase().startsWith('AUTH LOGIN'))).toBe(true);
  });

  it('飞书 get-messages 传 sort_type=ByCreateTimeDesc 并按 create_time 降序取最新 N 条；token 缓存随 secret 变更失效', async () => {
    const seenQueries: Array<Record<string, string>> = [];
    let tokenCalls = 0;
    const tokensBySecret: Record<string, string> = { 'secret-A': 'tok-A-1', 'secret-B': 'tok-B-1' };
    const { origin } = await startHttpServer(async (req, res) => {
      const u = new URL(req.url || '/', origin);
      const bodyText = await readBody(req);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (u.pathname.endsWith('/tenant_access_token/internal')) {
        tokenCalls++;
        const b = JSON.parse(bodyText);
        res.end(JSON.stringify({ code: 0, expire: 7200, tenant_access_token: tokensBySecret[b.app_secret] || 'tok-other' }));
        return;
      }
      if (u.pathname.endsWith('/im/v1/messages')) {
        seenQueries.push(Object.fromEntries(u.searchParams.entries()));
        res.end(JSON.stringify({
          code: 0,
          data: {
            items: [
              { message_id: 'm_old', create_time: '1000', msg_type: 'text', body: { content: JSON.stringify({ text: '最早' }) } },
              { message_id: 'm_new', create_time: '3000', msg_type: 'text', body: { content: JSON.stringify({ text: '最新' }) } },
              { message_id: 'm_mid', create_time: '2000', msg_type: 'text', body: { content: JSON.stringify({ text: '中间' }) } },
            ],
          },
        }));
        return;
      }
      res.end(JSON.stringify({ code: 404 }));
    });

    const getMod = await loadPluginScript('feishu-suite', 'adapters/get-messages.mjs');
    const baseUrl = `${origin}/open-apis`;
    const r1 = await getMod.run({ chatId: 'oc_x', limit: 2, baseUrl }, makeCtx({ baseUrl, appId: 'cli_a', appSecret: 'secret-A' }));
    expect(seenQueries[0].sort_type).toBe('ByCreateTimeDesc');
    expect(r1.items.map((m: any) => m.message_id)).toEqual(['m_new', 'm_mid']);

    // 同 secret 缓存命中
    await getMod.run({ chatId: 'oc_x', limit: 2, baseUrl }, makeCtx({ baseUrl, appId: 'cli_a', appSecret: 'secret-A' }));
    expect(tokenCalls).toBe(1);

    // 换 secret 立即换缓存 key，不复用旧 token
    await getMod.run({ chatId: 'oc_x', limit: 2, baseUrl }, makeCtx({ baseUrl, appId: 'cli_a', appSecret: 'secret-B' }));
    expect(tokenCalls).toBe(2);
  });
});

// ============================================================================
describe('P0-12 RSS / ICS / 网页剪藏 SSRF 与秘密保护', () => {
  it('safeFetchText 拒绝内网/169.254/元数据/非回环回环默认拦截；allowLoopback 仅放行 loopback 不放行私网', async () => {
    const u1: any = await import(pathToFileURL(path.join(officialRoot, 'rss-reader', 'lib', 'url-safety.mjs')).href);
    for (const bad of [
      'http://10.1.2.3/internal',
      'http://172.16.5.4/',
      'http://192.168.1.1/router',
      'http://169.254.169.254/latest/meta-data',
      'http://0.0.0.0/',
      'http://metadata.google.internal/computeMetadata',
      'http://[fd12::1]/',
      'http://[fe80::1]/',
      'file:///etc/passwd',
      'ftp://example.com/x',
    ]) {
      const e = await captureError(u1.safeFetchText(bad));
      expect(e?.code || errText(e)).toMatch(/PIG_SSRF_BLOCKED/);
    }
    // allowLoopback:true 仍拒绝 RFC1918 和 169.254
    for (const bad of ['http://10.0.0.1/', 'http://192.168.0.1/', 'http://169.254.169.254/', 'http://172.20.0.1/']) {
      const e = await captureError(u1.safeFetchText(bad, { allowLoopback: true }));
      expect(errText(e)).toMatch(/PIG_SSRF_BLOCKED/);
    }
    // 默认拒绝回环
    const loopErr = await captureError(u1.safeFetchText('http://127.0.0.1:1/admin'));
    expect(errText(loopErr)).toMatch(/PIG_SSRF_BLOCKED|回环/);

    // URL 脱敏
    const red = u1.redactUrl('https://alice:hunter2@feeds.example.com/rss?token=tok_secret_1&key=abckey&sig=signval&page=2');
    expect(red).not.toContain('hunter2');
    expect(red).not.toContain('tok_secret_1');
    expect(red).not.toContain('abckey');
    expect(red).not.toContain('signval');
    expect(red).not.toContain('alice');
    expect(red).toContain('token=***');
    expect(red).toContain('page=2');
    expect(red).toContain('feeds.example.com/rss');
  });

  it('手动重定向逐跳重查 SSRF（回环服务器 302 到 169.254 被拒），HTTP 错误消息 URL 已脱敏', async () => {
    const u1: any = await import(pathToFileURL(path.join(officialRoot, 'rss-reader', 'lib', 'url-safety.mjs')).href);
    const { origin } = await startHttpServer((req, res) => {
      if (req.url?.startsWith('/redir')) {
        res.writeHead(302, { Location: 'http://169.254.169.254/latest/meta-data/iam' });
        res.end();
        return;
      }
      if (req.url?.startsWith('/ok')) {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end('ok-body');
        return;
      }
      res.writeHead(500, { 'Content-Type': 'text/plain' });
      res.end('boom');
    });
    const e1 = await captureError(u1.safeFetchText(`${origin}/redir`, { allowLoopback: true }));
    expect(errText(e1)).toMatch(/PIG_SSRF_BLOCKED/);

    const e2 = await captureError(u1.safeFetchText(`${origin}/fail?token=sekret_sub_token_999&a=1`, { allowLoopback: true }));
    expect(errText(e2)).toMatch(/HTTP 500/);
    expect(errText(e2)).not.toContain('sekret_sub_token_999');
    expect(errText(e2)).toContain('token=***');

    // 本地回环合法内容在 allowLoopback:true 下可正常抓取
    const ok = await u1.safeFetchText(`${origin}/ok`, { allowLoopback: true });
    expect(ok.status).toBe(200);
    expect(ok.text).toBe('ok-body');
  });

  it('RSS/ICS/剪藏脚本拦截 SSRF 且报错不含秘密；web-clipper 归档 URL 脱敏、objectRef pig:// 字符串、失败 ok:false 且保留正文', async () => {
    const fetchMod = await loadPluginScript('rss-reader', 'adapters/fetch-feed.mjs');
    const rssErr = await captureError(fetchMod.run({ url: 'http://169.254.169.254/latest?token=myrsssecret123' }, makeCtx()));
    expect(errText(rssErr)).toMatch(/PIG_SSRF_BLOCKED/);
    expect(errText(rssErr)).not.toContain('myrsssecret123');

    const importUrlMod = await loadPluginScript('ics-calendar', 'adapters/import-url.mjs');
    const icsErr = await captureError(importUrlMod.run({ url: 'http://10.20.30.40/cal.ics?token=icssecret999' }, makeCtx()));
    expect(errText(icsErr)).toMatch(/PIG_SSRF_BLOCKED/);
    expect(errText(icsErr)).not.toContain('icssecret999');

    // 检查 manifest 权限与 riskClass
    const clipManifest = JSON.parse(fs.readFileSync(path.join(officialRoot, 'web-clipper', 'pig-plugin.json'), 'utf8'));
    expect(clipManifest.permissions).toContain('data:write');
    const extractCap = clipManifest.capabilities.find((c: any) => c.capabilityId === 'web.extract');
    expect(extractCap.riskClass).toBe('local_write');

    const extractMod = await loadPluginScript('web-clipper', 'adapters/extract.mjs');
    const clipErr = await captureError(extractMod.run({ url: 'http://user:passpw@169.254.169.254/x?token=clipsecret888' }, makeCtx()));
    expect(errText(clipErr)).toMatch(/PIG_SSRF_BLOCKED/);
    expect(errText(clipErr)).not.toContain('clipsecret888');
    expect(errText(clipErr)).not.toContain('passpw');

    const html = `<html><head><title>测试文章</title></head><body><article><p>冷原子实验平台完成了新一轮磁场梯度标定测试。</p><p>该成果可应用于精密重力测量与惯性导航领域研究。</p></article></body></html>`;
    const { origin } = await startHttpServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html);
    });
    const secretUrl = `${origin}/paper?token=super_secret_token_777&page=1`;
    const created: any[] = [];
    const ok = await extractMod.run(
      { url: secretUrl, namespace: 'knowledge', allowLoopback: true },
      makeCtx({}, { dataCore: { createObject: async (input: any) => { created.push(input); return { namespace: 'knowledge', objectId: 'clip-1' }; } } }),
    );
    expect(ok.ok).toBe(true);
    expect(typeof ok.objectRef).toBe('string');
    expect(ok.objectRef).toBe('pig://knowledge/clip-1');
    const md = Buffer.from(created[0].data).toString('utf8');
    expect(md).not.toContain('super_secret_token_777');
    expect(md).toContain('token=***');
    expect(md).toContain('page=1');

    // 归档失败：ok:false, archived:false，保留正文于 extracted 与 text
    const failRes = await extractMod.run(
      { url: secretUrl, allowLoopback: true },
      makeCtx({}, { dataCore: { createObject: async () => { throw new Error('DataCore write denied by policy'); } } }),
    );
    expect(failRes.ok).toBe(false);
    expect(failRes.archived).toBe(false);
    expect(failRes.objectRef).toBeUndefined();
    expect(failRes.extracted.text).toContain('磁场梯度标定');
    expect(failRes.text).toContain('磁场梯度标定');

    // summarize_source：给 LLM 的上下文含脱敏 URL，默认 dataFlow owned_nodes_only
    let capturedReq: any = null;
    const sumMod = await loadPluginScript('web-clipper', 'adapters/summarize-source.mjs');
    const sRes = await sumMod.run(
      { url: 'https://public.example.com/post?token=llm_must_not_see_123', html },
      makeCtx({}, { provider: { complete: async (req: any) => { capturedReq = req; return { content: '摘要要点' }; } } }),
    );
    expect(sRes.llmSummary).toBe(true);
    expect(JSON.stringify(capturedReq.messages)).not.toContain('llm_must_not_see_123');
    expect(JSON.stringify(capturedReq.messages)).toContain('token=***');
    expect(capturedReq.dataFlow).toBe('owned_nodes_only');
  });
});

// ============================================================================
describe('P1-PLG-3 ICS TZID 跨 DST、序数 RRULE、EXDATE 与幂等 Routine 同步', () => {
  it('wallTimeToUtcMs 与 expandEvent 使用事件 TZID：纽约 09:00 跨夏令时在北京机器上 UTC 从 14 点正确变 13 点', async () => {
    const icsLib: any = await loadPluginScript('ics-calendar', 'lib/ics.mjs');
    expect(icsLib.wallTimeToUtcMs(2026, 3, 1, 9, 0, 0, 'America/New_York')).toBe(Date.UTC(2026, 2, 1, 14, 0, 0));
    expect(icsLib.wallTimeToUtcMs(2026, 3, 8, 9, 0, 0, 'America/New_York')).toBe(Date.UTC(2026, 2, 8, 13, 0, 0));

    const icsText = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'BEGIN:VEVENT',
      'UID:ny-dst-1',
      'SUMMARY:纽约晨会',
      'DTSTART;TZID=America/New_York:20260301T090000',
      'DTEND;TZID=America/New_York:20260301T093000',
      'RRULE:FREQ=WEEKLY;BYDAY=SU',
      'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n');
    const vevents = icsLib.parseVevents(icsText);
    expect(vevents[0].tzid).toBe('America/New_York');
    const parsedProp = icsLib.parseIcsDateProp({ value: '20260301T090000', params: { TZID: 'America/New_York' } });
    expect(parsedProp.tzid).toBe('America/New_York');

    const expanded = icsLib.expandEvent(vevents[0], { nowMs: Date.UTC(2026, 1, 28, 0, 0, 0), daysAhead: 25, maxInstances: 10 });
    expect(expanded.length).toBeGreaterThanOrEqual(3);
    expect(expanded[0].startMs).toBe(Date.UTC(2026, 2, 1, 14, 0, 0)); // 冬令时 EST UTC-5 -> 09:00 是 UTC 14:00
    expect(expanded[1].startMs).toBe(Date.UTC(2026, 2, 8, 13, 0, 0)); // 夏令时 EDT UTC-4 -> 09:00 变为 UTC 13:00（不漂移！）
    expect(expanded[2].startMs).toBe(Date.UTC(2026, 2, 15, 13, 0, 0));
    // 确认每个实例在纽约墙上都是 09:00
    const nyHour = (ms: number) => Number(new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour: '2-digit', hourCycle: 'h23' }).format(new Date(ms)));
    for (const inst of expanded.slice(0, 3)) expect(nyHour(inst.startMs)).toBe(9);
    expect(expanded[0].endMs - expanded[0].startMs).toBe(30 * 60_000);
  });

  it('parseRrule / expandEvent 支持序数 BYDAY(2TU/-1FR)、多值 BYMONTHDAY、YEARLY、COUNT/UNTIL 与 EXDATE', async () => {
    const icsLib: any = await loadPluginScript('ics-calendar', 'lib/ics.mjs');

    const expandOne = (dtstart: string, rrule: string, extraLines: string[] = [], fromMs = Date.UTC(2026, 2, 1)) => {
      const icsText = [
        'BEGIN:VCALENDAR', 'BEGIN:VEVENT', `UID:r-${Math.random()}`, 'SUMMARY:t',
        `DTSTART;TZID=Asia/Shanghai:${dtstart}`, rrule ? `RRULE:${String(rrule).replace(/^RRULE:/i, '')}` : '', ...extraLines,
        'END:VEVENT', 'END:VCALENDAR',
      ].filter(Boolean).join('\r\n');
      const ev = icsLib.parseVevents(icsText)[0];
      return icsLib.expandEvent(ev, { nowMs: fromMs, fromMs, daysAhead: 1200, maxInstances: 50 });
    };

    // 2TU：2026-04-14 是 2026 年 4 月第 2 个周二（4/7 第1、4/14 第2）
    const secondTuesdays = expandOne('20260414T100000', 'RRULE:FREQ=MONTHLY;BYDAY=2TU;COUNT=4');
    expect(secondTuesdays).toHaveLength(4);
    for (const it of secondTuesdays) {
      const p = icsLib.getZonedParts(it.startMs, 'Asia/Shanghai');
      expect(p.dow).toBe(2); // 周二
      expect(Math.ceil(p.day / 7)).toBe(2); // 当月第 2 个周二
    }
    // 验证 5 月的第 2 个周二确实是 5/12（排除“每两周周二”或“每周二”误解）
    expect(icsLib.getZonedParts(secondTuesdays[1].startMs, 'Asia/Shanghai').day).toBe(12);

    // -1FR：当月最后一个周五
    const lastFridays = expandOne('20260424T100000', 'RRULE:FREQ=MONTHLY;BYDAY=-1FR;COUNT=3');
    expect(lastFridays).toHaveLength(3);
    for (const it of lastFridays) {
      const p = icsLib.getZonedParts(it.startMs, 'Asia/Shanghai');
      expect(p.dow).toBe(5);
      const dim = new Date(Date.UTC(p.y, p.mo, 0)).getDate();
      expect(p.day + 7).toBeGreaterThan(dim);
    }

    // BYMONTHDAY 多值
    const multiDay = expandOne('20260405T080000', 'RRULE:FREQ=MONTHLY;BYMONTHDAY=5,20;COUNT=5');
    expect(multiDay.map((it: any) => icsLib.getZonedParts(it.startMs, 'Asia/Shanghai').day)).toEqual([5, 20, 5, 20, 5]);

    // YEARLY 周年展开
    const yearly = expandOne('20260305T090000', 'RRULE:FREQ=YEARLY;COUNT=3');
    expect(yearly).toHaveLength(3);
    expect(yearly.map((it: any) => icsLib.getZonedParts(it.startMs, 'Asia/Shanghai').y)).toEqual([2026, 2027, 2028]);

    // EXDATE 排除指定实例 + COUNT 保留
    const dtstart = '20260406T100000'; // 周一
    const excludedDate = '20260413T100000'; // 下周一
    const excl = expandOne(dtstart, 'RRULE:FREQ=WEEKLY;COUNT=4', [`EXDATE;TZID=Asia/Shanghai:${excludedDate}`], Date.UTC(2026, 3, 1));
    expect(excl).toHaveLength(3); // 4 个 RRULE 实例排除 1 个 EXDATE 剩 3 个
    expect(excl.some((it: any) => it.startMs === icsLib.wallTimeToUtcMs(2026, 4, 13, 10, 0, 0, 'Asia/Shanghai'))).toBe(false);
    expect(excl.some((it: any) => it.startMs === icsLib.wallTimeToUtcMs(2026, 4, 20, 10, 0, 0, 'Asia/Shanghai'))).toBe(true);

    // UNTIL 截断
    const untilExp = expandOne('20260406T100000', 'RRULE:FREQ=DAILY;UNTIL=20260410T020000Z', [], Date.UTC(2026, 3, 1));
    expect(untilExp.length).toBeGreaterThanOrEqual(4);
    expect(untilExp.every((it: any) => it.startMs <= Date.UTC(2026, 3, 10, 2, 0, 0))).toBe(true);
  });

  it('sync-to-routine 无 RRULE 映射 once、WEEKLY/DAILY 正确映射，且经真实 RoutineCore 重复同步幂等不膨胀', async () => {
    const icsText = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'BEGIN:VEVENT',
      'UID:one-shot-meeting-001',
      'SUMMARY:一次性答辩提醒',
      'DTSTART:20270510T060000Z',
      'DTEND:20270510T070000Z',
      'END:VEVENT',
      'BEGIN:VEVENT',
      'UID:weekly-pe-002',
      'SUMMARY:每周体育课',
      'DTSTART;TZID=Asia/Shanghai:20270301T100000',
      'DTEND;TZID=Asia/Shanghai:20270301T113000',
      'RRULE:FREQ=WEEKLY;BYDAY=MO,WE;INTERVAL=1',
      'END:VEVENT',
      'BEGIN:VEVENT',
      'UID:daily-standup-003',
      'SUMMARY:每日晨读',
      'DTSTART;TZID=Asia/Shanghai:20270301T073000',
      'RRULE:FREQ=DAILY;COUNT=30',
      'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n');

    const routineDir = makeTempDir('pig-routine-ics-test-');
    const routine = new RoutineCore({ dataDir: routineDir });
    routines.push(routine);

    const syncMod = await loadPluginScript('ics-calendar', 'adapters/sync-to-routine.mjs');
    // 在真实子进程沙箱或直接调用 ctx.services.routine 均走同一白名单接口；此处直接传真实 RoutineCore 验证 UPSERT 语义
    const ctx = makeCtx({}, { routine });
    const r1: any = await syncMod.run({ text: icsText }, ctx);
    expect(r1.ok).toBe(true);
    expect(r1.eventCount).toBe(3);
    expect(r1.kinds).toEqual(['once', 'daily', 'daily']);
    expect(r1.ruleIds).toHaveLength(3);
    for (const id of r1.ruleIds) expect(String(id)).toMatch(/^ics_/);

    const rulesAfter1 = routine.listRules();
    expect(rulesAfter1).toHaveLength(3);
    const onceRule = rulesAfter1.find((r: any) => r.name === '一次性答辩提醒');
    expect(onceRule?.kind).toBe('once');
    const peRule = rulesAfter1.find((r: any) => r.name === '每周体育课');
    expect(peRule?.kind).toBe('daily');
    expect(peRule?.daysOfWeek?.sort()).toEqual([1, 3]);
    expect(peRule?.timeOfDay).toBe('10:00');
    const dailyRule = rulesAfter1.find((r: any) => r.name === '每日晨读');
    expect(dailyRule?.kind).toBe('daily');
    expect(dailyRule?.timeOfDay).toBe('07:30');

    // 再次同步同一 ICS：按稳定 ruleId UPSERT，规则数量不增加
    const r2: any = await syncMod.run({ text: icsText }, ctx);
    expect(r2.ruleIds).toEqual(r1.ruleIds);
    expect(routine.listRules()).toHaveLength(3);
  }, 30_000);
});
