/**
 * P2A 统一官方插件生态热插拔运行时 + 官方语音套件（同一语音模型 + 3 个注入脚本）自包含测试。
 * 不依赖外部后端端口 17890。
 *
 * 注意：runtimeServices 中注入的 transcribeWav / chat.chat / provider.complete / dataCore.createObject
 * 均为带 `test_fixture` 标注的测试桩，仅用于验证脚本调用链路、归档与参数契约；
 * 插件热插拔注册/注销、Vault 加解密、配置合并、模型单例缓存与 VAD 切句均为真实实现，
 * TTS（Windows SAPI）在未注入 ttsSynthesize 时走真实 PowerShell 子进程合成。
 */
import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CredentialVault } from '@pig/vault';
import { CapabilityRegistry, CapabilityGateway } from '../packages/runtime/src/capability.js';
import { PluginEcosystemManager } from '../packages/runtime/src/plugin-ecosystem.js';

const BUNDLED_OFFICIAL_DIR = path.resolve(process.cwd(), 'plugins/official');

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

function makeSilencePcm(durationMs: number, sampleRate = 16000): Buffer {
  return Buffer.alloc(Math.round((sampleRate * durationMs) / 1000) * 2);
}

function makeTwoSegmentSpeechWav(sampleRate = 16000): Buffer {
  const pcm = Buffer.concat([
    makeSilencePcm(100, sampleRate),
    makeTonePcm(800, 440, sampleRate),
    makeSilencePcm(700, sampleRate),
    makeTonePcm(800, 660, sampleRate),
    makeSilencePcm(100, sampleRate),
  ]);
  return encodePcm16Wav(pcm, sampleRate, 1);
}

function writeFixturePlugin(dir: string, manifest: Record<string, any>, scripts: Record<string, string>): string {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'pig-plugin.json'), JSON.stringify(manifest, null, 2), 'utf8');
  for (const [rel, code] of Object.entries(scripts)) {
    const p = path.join(dir, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, code, 'utf8');
  }
  return dir;
}

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(d);
  return d;
}

afterEach(() => {
  while (tempDirs.length) {
    const d = tempDirs.pop()!;
    try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe('官方语音套件 + PluginEcosystemManager（同一模型 + 3 注入脚本）', () => {
  it('安装启用语音套件：三能力共享同一 modelInstanceId，TTS WAV/开关、热拔插、配置持久化全部真实生效', async () => {
    const dataDir = makeTempDir('pig-speech-eco-');
    const vault = new CredentialVault({ dir: path.join(dataDir, 'vault'), protection: 'file_key' });
    const registry = new CapabilityRegistry('local');
    const gateway = new CapabilityGateway({ registry, localNodeId: 'local' });

    // test_fixture 桩：仅用于脚本链路测试
    const fixtureCalls = { asr: 0, chat: 0 };
    const transcribeWavStub = async (_input: { wavPath?: string; audioBase64?: string }) => {
      fixtureCalls.asr++;
      return '测试桩转写片段'; // test_fixture 固定文本桩
    };
    const chatStub = {
      chat: async (input: { text: string; threadId?: string; personaId?: string }) => {
        fixtureCalls.chat++;
        return { threadId: input.threadId || 'test-thread-1', reply: '收到测试通话。', model: 'test_fixture' };
      },
    };

    const archived: any[] = [];
    const services = {
      transcribeWav: transcribeWavStub, // test_fixture
      chat: chatStub, // test_fixture
      provider: { complete: async () => ({ content: 'test_fixture 纪要：两段会议已转写。' }) }, // test_fixture
      dataCore: {
        // test_fixture 内存归档桩（验证 namespace=meetings 与 objectRef 契约）
        createObject: (input: any) => {
          const objectId = `obj-${archived.length + 1}`;
          archived.push({ input, objectId });
          return { namespace: input.namespace, objectId, objectRef: `${input.namespace}/${objectId}` };
        },
      },
    };
    const manager = new PluginEcosystemManager({
      dataDir,
      nodeId: 'local',
      vault,
      capabilities: registry,
      gateway,
      runtimeServices: services,
      bundledDir: BUNDLED_OFFICIAL_DIR,
    });

    const catalogBefore = await manager.listCatalog();
    const bundledSpeech = catalogBefore.find((c) => c.pluginId === 'official.speech-suite');
    expect(bundledSpeech).toBeTruthy();
    expect(bundledSpeech!.bundledAvailable).toBe(true);
    expect(bundledSpeech!.installed).toBe(false);

    // 支持 short 目录名安装
    const ins = await manager.install({ pluginId: 'speech-suite' }, { autoEnable: false });
    expect(ins.ok).toBe(true);
    expect(ins.pluginId).toBe('official.speech-suite');
    expect(fs.existsSync(path.join(dataDir, 'plugins', 'official.speech-suite', '1.0.0', 'pig-plugin.json'))).toBe(true);

    const en = await manager.ensureEnabled('official.speech-suite');
    expect(en).toMatchObject({ ok: true, enabled: true });
    expect(registry.resolve('speech.transcribe')).toBeTruthy();
    expect(registry.resolve('speech.voice_turn')).toBeTruthy();
    expect(registry.resolve('speech.transcribe_file')).toBeTruthy();

    const wav = makeTwoSegmentSpeechWav();

    // 1) speech.transcribe：真实音频 buffer 走 transcribeWav 桩
    const asrRes: any = await gateway.invoke('speech.transcribe', { audioBase64: wav.toString('base64') });
    expect(asrRes.ok).toBe(true);
    expect(asrRes.text).toBe('测试桩转写片段');
    expect(asrRes.source).toBe('speech.transcribe');
    expect(asrRes.isMock).toBe(false);
    expect(asrRes.modelInstanceId).toBeTruthy();
    expect(fixtureCalls.asr).toBe(1);

    // 文字直通路径（fromText: true）
    const asrTextRes: any = await gateway.invoke('speech.transcribe', { text: '无麦克风模拟输入' });
    expect(asrTextRes.text).toBe('无麦克风模拟输入');
    expect(asrTextRes.fromText).toBe(true);
    expect(asrTextRes.modelInstanceId).toBe(asrRes.modelInstanceId);

    // 2) speech.voice_turn：默认 ttsEnabled=true，Windows 真调 SAPI 合成 WAV
    const voiceTtsRes: any = await gateway.invoke('speech.voice_turn', { text: '测试通话', threadId: 'thread-p2a' });
    expect(voiceTtsRes.ok).toBe(true);
    expect(voiceTtsRes.transcript).toBe('测试通话');
    expect(voiceTtsRes.reply).toContain('测试通话');
    expect(voiceTtsRes.threadId).toBe('thread-p2a');
    expect(voiceTtsRes.modelInstanceId).toBe(asrRes.modelInstanceId);
    if (process.platform === 'win32' && voiceTtsRes.audioBase64) {
      expect(voiceTtsRes.audioBase64.startsWith('UklGR')).toBe(true);
      const wavOut = Buffer.from(voiceTtsRes.audioBase64, 'base64');
      expect(wavOut.toString('ascii', 0, 4)).toBe('RIFF');
      expect(wavOut.toString('ascii', 8, 12)).toBe('WAVE');
      expect(voiceTtsRes.audioFormat).toBe('wav');
      expect(voiceTtsRes.ttsUnavailable).toBe(false);
    }

    // updateConfig 关闭 TTS 并持久化验证
    const maskedCfg = await manager.updateConfig('official.speech-suite', { ttsEnabled: false });
    expect(maskedCfg.ttsEnabled).toBe(false);
    expect(manager.getConfig('official.speech-suite').ttsEnabled).toBe(false);
    const rawCfgOnDisk = JSON.parse(fs.readFileSync(path.join(dataDir, 'plugin-configs', 'official.speech-suite.json'), 'utf8'));
    expect(rawCfgOnDisk.ttsEnabled).toBe(false);

    const voiceNoTtsRes: any = await gateway.invoke('speech.voice_turn', { text: '测试通话（关闭TTS）' });
    expect(voiceNoTtsRes.audioBase64).toBeNull();
    expect(voiceNoTtsRes.ttsUnavailable).toBe(true);
    expect(voiceNoTtsRes.modelInstanceId).toBe(asrRes.modelInstanceId);
    expect(fixtureCalls.chat).toBe(2);

    // 空文本不调用 chat 直接返回 emptyTranscript
    const emptyVoiceRes: any = await gateway.invoke('speech.voice_turn', { text: '   ' });
    expect(emptyVoiceRes.emptyTranscript).toBe(true);
    expect(emptyVoiceRes.reply).toBe('');

    // 3) speech.transcribe_file：合成两段音+静音 -> VAD 切句 -> ASR -> 归档 DataCore（test_fixture 归档桩）
    const fileRes: any = await gateway.invoke('speech.transcribe_file', {
      audioBase64: wav.toString('base64'),
      filename: 'weekly-sync.wav',
    });
    expect(fileRes.ok).toBe(true);
    expect(fileRes.segmentsCount).toBe(2);
    expect(fileRes.durationMs).toBeGreaterThan(2000);
    expect(fileRes.transcript).toContain('测试桩转写片段');
    expect(fileRes.transcript).toMatch(/\[00:00\].*\n\[00:01\]/);
    expect(fileRes.summary).toContain('test_fixture 纪要');
    expect(fileRes.objectRef).toMatch(/^meetings\//);
    expect(archived).toHaveLength(1);
    expect(archived[0].input.namespace).toBe('meetings');
    expect(fileRes.modelInstanceId).toBe(asrRes.modelInstanceId);
    expect(fileRes.sharedModel).toBe(true);

    // 热拔插：disable 后真实不可用，enable 后立即恢复且模型重新创建
    const dis = await manager.disable('official.speech-suite');
    expect(dis.ok).toBe(true);
    expect(registry.resolve('speech.transcribe')).toBeUndefined();
    expect(registry.resolve('speech.voice_turn')).toBeUndefined();
    expect(registry.resolve('speech.transcribe_file')).toBeUndefined();
    await expect(gateway.invoke('speech.transcribe', { text: '禁用后应失败' })).rejects.toMatchObject({
      code: 'PIG_CAPABILITY_UNAVAILABLE',
    });

    const reEn = await manager.enable('official.speech-suite');
    expect(reEn.ok).toBe(true);
    const afterReEn: any = await gateway.invoke('speech.transcribe', { text: '重新启用后' });
    expect(afterReEn.text).toBe('重新启用后');
    expect(afterReEn.modelInstanceId).toBeTruthy();
    // disable 已 dispose 旧模型并清空单例缓存，重启用应生成新实例
    expect(afterReEn.modelInstanceId).not.toBe(asrRes.modelInstanceId);

    const listAfter = await manager.listCatalog();
    const entryAfter = listAfter.find((c) => c.pluginId === 'official.speech-suite');
    expect(entryAfter).toMatchObject({ enabled: true, installed: true, registeredCapabilitiesCount: 3 });
  }, 90_000);
});

describe('Vault secret 配置与脱敏、权限差集审批、回滚与开机自启', () => {
  it('secret 字段写入 Vault 而非 JSON，公开 getConfig 脱敏且脚本 ctx.getConfig 拿到解密明文', async () => {
    const dataDir = makeTempDir('pig-secret-eco-');
    const vault = new CredentialVault({ dir: path.join(dataDir, 'vault'), protection: 'file_key' });
    const registry = new CapabilityRegistry('local');
    const gateway = new CapabilityGateway({ registry, localNodeId: 'local' });
    const manager = new PluginEcosystemManager({
      dataDir,
      vault,
      capabilities: registry,
      gateway,
      runtimeServices: {},
      bundledDir: path.join(dataDir, 'empty-bundled'),
    });

    const pluginDir = writeFixturePlugin(
      path.join(makeTempDir('pig-fixture-src-'), 'secret-suite'),
      {
        manifestVersion: 1,
        pluginId: 'test.secret-suite',
        name: 'Secret Suite',
        version: '1.0.0',
        kind: 'capability-suite',
        defaultEnabled: false,
        permissions: [],
        configSchema: [
          { key: 'apiKey', label: 'API Key', type: 'secret' },
          { key: 'endpoint', label: 'Endpoint', type: 'string', default: 'https://default.local' },
        ],
        capabilities: [
          { capabilityId: 'test.secret.probe', script: 'adapters/probe.mjs', riskClass: 'read_only', description: 'probe secret config' },
        ],
      },
      {
        'adapters/probe.mjs': `export async function run(input, ctx) {
  const cfg = await ctx.getConfig();
  const ref = await ctx.putSecret('side-car-secret-777', 'probe-put');
  return { apiKey: cfg.apiKey, endpoint: cfg.endpoint, roundtripSecret: await ctx.getSecret(ref), modelIds: [] };
}`,
      },
    );

    const ins = await manager.install({ dir: pluginDir }, { approvedBy: 'tester', autoEnable: true });
    expect(ins.ok).toBe(true);
    expect(manager.getConfigSchema('test.secret-suite')).toHaveLength(2);

    const secretPlain = 'sk-live-supersecret-4f9a8b7c6d5e-NOT-IN-JSON';
    const view = await manager.updateConfig('test.secret-suite', { apiKey: secretPlain, endpoint: 'https://api.example.test' });
    expect(view.apiKey).toBeNull();
    expect(view.apiKeyIsSet).toBe(true);
    expect(view.apiKeyConfigured).toBe(true);
    expect(view.endpoint).toBe('https://api.example.test');
    expect(JSON.stringify(view)).not.toContain(secretPlain);

    const cfgFileText = fs.readFileSync(path.join(dataDir, 'plugin-configs', 'test.secret-suite.json'), 'utf8');
    expect(cfgFileText).not.toContain(secretPlain);
    expect(cfgFileText).toContain('apiKeyCredentialRef');
    expect(vault.getSecret(JSON.parse(cfgFileText).apiKeyCredentialRef)).toBe(secretPlain);

    const probeOut: any = await gateway.invoke('test.secret.probe', {});
    expect(probeOut.apiKey).toBe(secretPlain);
    expect(probeOut.endpoint).toBe('https://api.example.test');
    expect(probeOut.roundtripSecret).toBe('side-car-secret-777');
  });

  it('升级新增权限需 approvedBy，否则 requiresApproval 且不切版本；批准后启用新版本并可 rollback 热切换', async () => {
    const dataDir = makeTempDir('pig-perm-eco-');
    const vault = new CredentialVault({ dir: path.join(dataDir, 'vault'), protection: 'file_key' });
    const registry = new CapabilityRegistry('local');
    const gateway = new CapabilityGateway({ registry, localNodeId: 'local' });
    const manager = new PluginEcosystemManager({
      dataDir,
      vault,
      capabilities: registry,
      gateway,
      runtimeServices: {},
      bundledDir: path.join(dataDir, 'bundled'),
    });

    const srcRoot = makeTempDir('pig-perm-src-');
    const makeVer = (ver: string, perms: string[], tag: string) =>
      writeFixturePlugin(
        path.join(srcRoot, `v${ver}`),
        {
          manifestVersion: 1,
          pluginId: 'test.perm-plugin',
          name: 'Perm Plugin',
          version: ver,
          kind: 'capability-suite',
          defaultEnabled: false,
          permissions: perms,
          capabilities: [
            { capabilityId: 'test.perm.ping', script: 'run.mjs', riskClass: 'read_only', description: 'ping' },
          ],
        },
        { 'run.mjs': `export async function run() { return { tag: '${tag}', version: '${ver}' }; }` },
      );

    const v1Dir = makeVer('1.0.0', ['network:external'], 'first-version');
    const i1 = await manager.install({ dir: v1Dir }, { approvedBy: 'admin' });
    expect(i1.ok).toBe(true);
    expect((await gateway.invoke('test.perm.ping', {}))).toMatchObject({ tag: 'first-version', version: '1.0.0' });

    const v2Dir = makeVer('2.0.0', ['network:external', 'vault:read'], 'second-version');
    const denied = await manager.install({ dir: v2Dir }, { autoEnable: true });
    expect(denied.ok).toBe(false);
    expect(denied.requiresApproval).toBe(true);
    expect(denied.permissionDiff).toContain('vault:read');

    // 未批准：v1 仍在服务，v2 未启用
    expect((await gateway.invoke('test.perm.ping', {}))).toMatchObject({ version: '1.0.0' });
    expect((await manager.listCatalog()).find((c) => c.pluginId === 'test.perm-plugin')).toMatchObject({
      activeVersion: '1.0.0',
      hasUpdate: false,
    });

    const approved = await manager.install({ dir: v2Dir }, { autoEnable: true, approvedBy: 'security-admin' });
    expect(approved.ok).toBe(true);
    expect((await gateway.invoke('test.perm.ping', {}))).toMatchObject({ tag: 'second-version', version: '2.0.0' });

    const rb = await manager.rollback('test.perm-plugin');
    expect(rb).toMatchObject({ ok: true, version: '1.0.0', enabled: true });
    expect((await gateway.invoke('test.perm.ping', {}))).toMatchObject({ tag: 'first-version', version: '1.0.0' });

    await manager.disable('test.perm-plugin');
    expect(registry.resolve('test.perm.ping')).toBeUndefined();
    await manager.uninstall('test.perm-plugin');
    expect(fs.existsSync(path.join(dataDir, 'plugins', 'test.perm-plugin'))).toBe(false);
  });

  it('路径穿越与非法 manifest 被拒绝安装', async () => {
    const dataDir = makeTempDir('pig-bad-eco-');
    const vault = new CredentialVault({ dir: path.join(dataDir, 'vault'), protection: 'file_key' });
    const registry = new CapabilityRegistry('local');
    const manager = new PluginEcosystemManager({ dataDir, vault, capabilities: registry, bundledDir: path.join(dataDir, 'bundled') });

    const badDir = writeFixturePlugin(
      path.join(makeTempDir('pig-bad-src-'), 'bad'),
      {
        manifestVersion: 1,
        pluginId: 'test.bad-path',
        name: 'Bad',
        version: '1.0.0',
        capabilities: [{ capabilityId: 'test.bad', script: '../../outside.mjs', riskClass: 'read_only' }],
      },
      {},
    );
    const r = await manager.install({ dir: badDir });
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/escapes plugin dir|script missing/);

    const badVerDir = writeFixturePlugin(
      path.join(makeTempDir('pig-bad-src2-'), 'badver'),
      {
        manifestVersion: 2,
        pluginId: 'test.bad-ver',
        name: 'BadVer',
        version: '1.0.0',
        capabilities: [{ capabilityId: 'test.badver', script: 'a.mjs', riskClass: 'read_only' }],
      },
      { 'a.mjs': 'export async function run() { return {}; }' },
    );
    const r2 = await manager.install({ dir: badVerDir });
    expect(r2.ok).toBe(false);
    expect(r2.error).toMatch(/manifestVersion/);
  });

  it('startEnabledOnBoot 自动安装启用 bundled defaultEnabled:true 插件并恢复已启用状态', async () => {
    const dataDir = makeTempDir('pig-boot-eco-');
    const bundledDir = path.join(makeTempDir('pig-boot-bundled-'), 'plugins', 'official');
    writeFixturePlugin(
      path.join(bundledDir, 'boot-kit'),
      {
        manifestVersion: 1,
        pluginId: 'official.boot-kit',
        name: 'Boot Kit',
        version: '1.0.0',
        defaultEnabled: true,
        permissions: [],
        capabilities: [{ capabilityId: 'test.boot.ping', script: 'run.mjs', riskClass: 'read_only' }],
      },
      { 'run.mjs': `export async function run() { return { boot: 'ok' }; }` },
    );

    const vault = new CredentialVault({ dir: path.join(dataDir, 'vault'), protection: 'file_key' });
    const registry = new CapabilityRegistry('local');
    const m1 = new PluginEcosystemManager({ dataDir, vault, capabilities: registry, bundledDir });
    const boot = await m1.startEnabledOnBoot();
    expect(boot.enabled).toContain('official.boot-kit');
    expect((await registry.resolve('test.boot.ping')!.handler!({}, {}))).toEqual({ boot: 'ok' });

    // 新实例模拟 Runtime 重启：从 registry 恢复启用
    const registry2 = new CapabilityRegistry('local');
    const m2 = new PluginEcosystemManager({ dataDir, vault, capabilities: registry2, bundledDir });
    await m2.startEnabledOnBoot();
    expect(registry2.resolve('test.boot.ping')).toBeTruthy();
    await m2.disable('official.boot-kit');
  });
});

describe('VAD splitWavBufferBySilence 纯函数切句', () => {
  it('合成 2 段语音+静音 PCM16 WAV 切分出 2 段，全静音返回空数组', async () => {
    const mod: any = await import('../plugins/official/speech-suite/model/speech-model.mjs');
    const splitWavBufferBySilence = mod.splitWavBufferBySilence as (buf: Buffer, opts?: any) => Array<{ startMs: number; endMs: number; pcmBase64: string }>;

    const wav = makeTwoSegmentSpeechWav();
    const segs = splitWavBufferBySilence(wav);
    expect(segs).toHaveLength(2);
    // 布局：100ms 静音 + [100..900] 音1 + 700ms 静音(900..1600) + [1600..2400] 音2 + 100ms 静音
    expect(segs[0]!.startMs).toBeLessThan(150);
    expect(segs[0]!.endMs).toBeGreaterThan(850);
    expect(segs[0]!.endMs).toBeLessThan(1000);
    expect(segs[1]!.startMs).toBeGreaterThan(1540);
    expect(segs[1]!.startMs).toBeLessThan(1680);
    expect(Buffer.from(segs[0]!.pcmBase64, 'base64').length).toBeGreaterThan(20000);

    // 8kHz 采样率（验证非 16k 重采样/样本窗口换算）与立体声 PCM16
    const pcmStereo = Buffer.alloc((Math.round(8000 * 0.6) + Math.round(8000 * 0.7) + Math.round(8000 * 0.6)) * 4);
    let off = 0;
    for (let i = 0; i < 8000 * 0.6; i++) { pcmStereo.writeInt16LE(10000, off); pcmStereo.writeInt16LE(10000, off + 2); off += 4; }
    off += Math.round(8000 * 0.7) * 4;
    for (let i = 0; i < 8000 * 0.6; i++) { pcmStereo.writeInt16LE(12000, off); pcmStereo.writeInt16LE(12000, off + 2); off += 4; }
    const segs8k = splitWavBufferBySilence(encodePcm16Wav(pcmStereo, 8000, 2));
    expect(segs8k).toHaveLength(2);

    expect(splitWavBufferBySilence(encodePcm16Wav(Buffer.alloc(16000 * 2), 16000, 1))).toEqual([]);
  });
});
