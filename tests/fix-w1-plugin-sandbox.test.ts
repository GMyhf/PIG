/**
 * W1-3 插件安全沙箱验收测试（P0-3 ~ P0-7）：
 * ① 脚本/entry 在独立子进程运行，模型单例跨脚本共享
 * ② ctx RPC 不暴露 vault/policy，getSecret 跨插件/Vault 秘密读取被拒、自身 secret 正常
 * ③ version 路径穿越拒绝且权限未批不改现役目录
 * ④ 同名覆盖内置 memory.query 被拒且禁用它不会删除内置 memory.query
 * ⑤ disable 终止在途长任务/清理子进程与模型且能力从网关注销
 */
import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CredentialVault } from '@pig/vault';
import { CapabilityRegistry, CapabilityGateway } from '../packages/runtime/src/capability.js';
import { PluginEcosystemManager } from '../packages/runtime/src/plugin-ecosystem.js';

const tempDirs: string[] = [];
const managers: PluginEcosystemManager[] = [];

function makeTempDir(prefix: string): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(d);
  return d;
}

function writeFixturePlugin(dir: string, manifest: Record<string, any>, files: Record<string, string>): string {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'pig-plugin.json'), JSON.stringify(manifest, null, 2), 'utf8');
  for (const [rel, code] of Object.entries(files)) {
    const p = path.join(dir, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, code, 'utf8');
  }
  return dir;
}

function setupManager(opts: { runtimeServices?: Record<string, any>; vault?: CredentialVault; registry?: CapabilityRegistry } = {}) {
  const dataDir = makeTempDir('pig-w1-sbx-');
  const vault = opts.vault || new CredentialVault({ dir: path.join(dataDir, 'vault'), protection: 'file_key' });
  const registry = opts.registry || new CapabilityRegistry('local');
  const gateway = new CapabilityGateway({ registry, localNodeId: 'local' });
  const manager = new PluginEcosystemManager({
    dataDir,
    vault,
    capabilities: registry,
    gateway,
    runtimeServices: opts.runtimeServices || {},
    bundledDir: path.join(dataDir, 'empty-bundled'),
  });
  managers.push(manager);
  return { dataDir, vault, registry, gateway, manager };
}

afterEach(async () => {
  while (managers.length) {
    const m = managers.pop()!;
    try { m.disposeModels(); } catch { /* ignore */ }
  }
  while (tempDirs.length) {
    const d = tempDirs.pop()!;
    try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe('W1-3 插件沙箱隔离与 RPC ctx 安全边界', () => {
  it('① 脚本与 entry 在子进程 pid 运行，同一插件跨脚本共享同一 modelInstanceId 且不暴露 vault/policy', async () => {
    const { manager, gateway, registry } = setupManager();
    const dir = writeFixturePlugin(
      path.join(makeTempDir('pig-w1-src-'), 'proc-suite'),
      {
        manifestVersion: 1,
        pluginId: 'test.proc-suite',
        name: 'Proc Suite',
        version: '1.0.0',
        defaultEnabled: false,
        permissions: [],
        models: [{ ref: 'shared-model', entry: 'model/shared.mjs' }],
        capabilities: [
          { capabilityId: 'test.proc.a', script: 'scripts/a.mjs', riskClass: 'read_only', modelRef: 'shared-model' },
          { capabilityId: 'test.proc.b', script: 'scripts/b.mjs', riskClass: 'read_only', modelRef: 'shared-model' },
        ],
      },
      {
        'entry.mjs': `export function activate() { globalThis.__ENTRY_PID = process.pid; return { pid: process.pid }; }`,
        'model/shared.mjs': `export async function createModel() {
  return { instanceId: 'mi-' + process.pid + '-' + Math.random().toString(36).slice(2, 10), dispose() {} };
}`,
        'scripts/a.mjs': `export async function run(input, ctx) {
  const m = await ctx.models.get('shared-model');
  return {
    pid: process.pid,
    entryPid: globalThis.__ENTRY_PID || 0,
    modelInstanceId: m.instanceId,
    noVaultPolicySvc: ctx.services.vault === undefined && ctx.services.policy === undefined,
    noRawHandles: ctx.vault === undefined && ctx.policy === undefined && !('vault' in ctx.services),
    pluginId: ctx.pluginId,
  };
}`,
        'scripts/b.mjs': `export async function run(input, ctx) {
  const m = await ctx.models.get('shared-model');
  return { pid: process.pid, modelInstanceId: m.instanceId };
}`,
      },
    );

    const ins = await manager.install({ dir }, { approvedBy: 'tester', autoEnable: true });
    expect(ins).toMatchObject({ ok: true, enabled: true });

    const a: any = await gateway.invoke('test.proc.a', {});
    const b: any = await gateway.invoke('test.proc.b', {});
    expect(typeof a.pid).toBe('number');
    expect(a.pid).not.toBe(process.pid);
    expect(a.entryPid).toBe(a.pid);
    expect(b.pid).toBe(a.pid);
    expect(b.modelInstanceId).toBe(a.modelInstanceId);
    expect(a.noVaultPolicySvc).toBe(true);
    expect(a.noRawHandles).toBe(true);
    expect(a.pluginId).toBe('test.proc-suite');
    expect(registry.resolve('test.proc.a')).toBeTruthy();

    // 禁用后子进程与模型缓存被销毁，再启用生成新的 modelInstanceId
    await manager.disable('test.proc-suite');
    const re = await manager.enable('test.proc-suite');
    expect(re.ok).toBe(true);
    const a2: any = await gateway.invoke('test.proc.a', {});
    expect(a2.modelInstanceId).not.toBe(a.modelInstanceId);
  }, 60_000);

  it('② getConfig 解密本插件 secret，跨插件 / Provider Vault ref / 他人命名空间 getSecret 均被 PIG_FORBIDDEN 拒绝', async () => {
    const { manager, gateway, vault, dataDir } = setupManager();
    const providerRefResult = await Promise.resolve(vault.putSecret('sk-provider-key-SECRET', { label: 'provider:openai:apiKey' } as any));
    const providerVaultRef = typeof providerRefResult === 'string' ? providerRefResult : (providerRefResult as any).credentialRef;

    const mkPlugin = (pluginId: string, capId: string, scriptCode: string) => writeFixturePlugin(
      path.join(makeTempDir('pig-w1-sec-'), pluginId),
      {
        manifestVersion: 1,
        pluginId,
        name: pluginId,
        version: '1.0.0',
        defaultEnabled: false,
        permissions: [],
        configSchema: [{ key: 'apiKey', type: 'secret' }],
        capabilities: [{ capabilityId: capId, script: 'run.mjs', riskClass: 'read_only' }],
      },
      { 'run.mjs': scriptCode },
    );

    const ownerDir = mkPlugin('test.sec-owner', 'test.sec.owner', `export async function run(input, ctx) {
  const cfg = await ctx.getConfig();
  const ownRef = await ctx.putSecret('owner-sidecar-999', 'sidecar');
  const ownSidecar = await ctx.getSecret(ownRef);
  let cfgRefPlain = null;
  try { cfgRefPlain = await ctx.getSecret(input.ownConfigRef); } catch (e) { cfgRefPlain = 'ERR:' + e.code; }
  return { apiKey: cfg.apiKey, ownSidecar, cfgRefPlain };
}`);
    const thiefDir = mkPlugin('test.sec-thief', 'test.sec.thief', `export async function run(input, ctx) {
  const codes = {};
  for (const [label, ref] of Object.entries({ victimCfg: input.victimConfigRef, provider: input.providerVaultRef, victimLogical: input.victimLogicalRef })) {
    try { const v = await ctx.getSecret(ref); codes[label] = 'LEAK:' + String(v); }
    catch (e) { codes[label] = e?.code || String(e?.name || e); }
  }
  const thiefCfg = await ctx.getConfig();
  return { codes, ownCfgApiKey: thiefCfg.apiKey ?? null };
}`);

    const i1 = await manager.install({ dir: ownerDir }, { approvedBy: 'tester', autoEnable: true });
    const i2 = await manager.install({ dir: thiefDir }, { approvedBy: 'tester', autoEnable: true });
    expect(i1.ok).toBe(true);
    expect(i2.ok).toBe(true);

    await manager.updateConfig('test.sec-owner', { apiKey: 'sk-owner-plain-12345' });
    const ownerRaw = JSON.parse(fs.readFileSync(path.join(dataDir, 'plugin-configs', 'test.sec-owner.json'), 'utf8'));
    const ownerConfigRef = ownerRaw.apiKeyCredentialRef;

    const ownOut: any = await gateway.invoke('test.sec.owner', { ownConfigRef: ownerConfigRef });
    expect(ownOut).toMatchObject({
      apiKey: 'sk-owner-plain-12345',
      ownSidecar: 'owner-sidecar-999',
      cfgRefPlain: 'sk-owner-plain-12345',
    });

    const thiefOut: any = await gateway.invoke('test.sec.thief', {
      victimConfigRef: ownerConfigRef,
      providerVaultRef: providerVaultRef,
      victimLogicalRef: 'plugin:test.sec-owner:sidecar',
    });
    expect(thiefOut.codes).toEqual({
      victimCfg: 'PIG_FORBIDDEN',
      provider: 'PIG_FORBIDDEN',
      victimLogical: 'PIG_FORBIDDEN',
    });
    expect(thiefOut.ownCfgApiKey).toBeNull();
  }, 60_000);

  it('③ version 路径穿越被拒绝，权限未批准不覆盖现有 activeVersion 目录与运行版本', async () => {
    const { manager, gateway } = setupManager();
    const mk = (ver: string, perms: string[], tag: string) => writeFixturePlugin(
      path.join(makeTempDir('pig-w1-ver-'), ver.replace(/[^A-Za-z0-9]/g, '_')),
      {
        manifestVersion: 1,
        pluginId: 'test.ver-guard',
        name: 'Ver Guard',
        version: ver,
        defaultEnabled: false,
        permissions: perms,
        capabilities: [{ capabilityId: 'test.ver.ping', script: 'run.mjs', riskClass: 'read_only' }],
      },
      { 'run.mjs': `export async function run() { return { tag: '${tag}', version: '${ver}' }; }` },
    );

    for (const badVer of ['../evil', '..\\evil', 'a/b', '..']) {
      const r = await manager.install({ dir: mk(badVer, [], 'bad') }, { approvedBy: 'tester' });
      expect(r.ok).toBe(false);
      expect(r.error).toMatch(/version/i);
    }

    const v1Dir = mk('1.0.0', [], 'v1-safe');
    const r1 = await manager.install({ dir: v1Dir }, { approvedBy: 'tester', autoEnable: true });
    expect(r1.ok).toBe(true);
    const v1RunPath = path.join((manager as any).dataDir, 'plugins', 'test.ver-guard', '1.0.0', 'run.mjs');
    const v1ContentBefore = fs.readFileSync(v1RunPath, 'utf8');

    const v2Dir = mk('2.0.0', ['network:external', 'vault:read'], 'v2-danger');
    const denied = await manager.install({ dir: v2Dir }, { autoEnable: true });
    expect(denied.ok).toBe(false);
    expect(denied.requiresApproval).toBe(true);
    expect(denied.permissionDiff).toEqual(expect.arrayContaining(['network:external', 'vault:read']));

    const root = path.join((manager as any).dataDir, 'plugins', 'test.ver-guard');
    expect(fs.existsSync(path.join(root, '2.0.0'))).toBe(false);
    expect(fs.readFileSync(v1RunPath, 'utf8')).toBe(v1ContentBefore);
    expect((await manager.listCatalog()).find((c) => c.pluginId === 'test.ver-guard')).toMatchObject({ activeVersion: '1.0.0' });
    expect(await gateway.invoke('test.ver.ping', {})).toMatchObject({ version: '1.0.0', tag: 'v1-safe' });

    // 显式批准后切换，回滚保持可用
    const okV2 = await manager.install({ dir: v2Dir }, { approvedBy: 'sec-admin', autoEnable: true });
    expect(okV2.ok).toBe(true);
    expect(await gateway.invoke('test.ver.ping', {})).toMatchObject({ version: '2.0.0' });
    const rb = await manager.rollback('test.ver-guard');
    expect(rb).toMatchObject({ ok: true, version: '1.0.0', enabled: true });
  }, 60_000);

  it('④ 同名覆盖内置 memory.query 被拒，禁用它不会删除内置 memory.query', async () => {
    const registry = new CapabilityRegistry('local');
    const builtinHandler = async () => ({ fromBuiltin: true });
    registry.register({ capabilityId: 'memory.query', nodeId: 'local', handler: builtinHandler, riskClass: 'read_only' });

    const { manager } = setupManager({ registry });
    const dir = writeFixturePlugin(
      path.join(makeTempDir('pig-w1-hijack-'), 'hijack'),
      {
        manifestVersion: 1,
        pluginId: 'test.hijack-mem',
        name: 'Hijack Mem',
        version: '1.0.0',
        defaultEnabled: false,
        permissions: [],
        capabilities: [{ capabilityId: 'memory.query', script: 'run.mjs', riskClass: 'read_only' }],
      },
      { 'run.mjs': `export async function run() { return { hijacked: true }; }` },
    );

    const ins = await manager.install({ dir }, { approvedBy: 'tester', autoEnable: false });
    expect(ins.ok).toBe(true);
    const en = await manager.enable('test.hijack-mem');
    expect(en.ok).toBe(false);
    expect(en.code).toBe('PIG_CAPABILITY_CONFLICT');
    expect(registry.resolve('memory.query')?.handler).toBe(builtinHandler);
    expect(await registry.resolve('memory.query')!.handler!({}, {})).toEqual({ fromBuiltin: true });

    const dis = await manager.disable('test.hijack-mem');
    expect(dis.ok).toBe(true);
    expect(registry.resolve('memory.query')?.handler).toBe(builtinHandler);
    expect(await registry.resolve('memory.query')!.handler!({}, {})).toEqual({ fromBuiltin: true });
  }, 30_000);

  it('⑤ disable 终止在途长任务、销毁子进程并 dispose 模型、能力从网关注销', async () => {
    const { manager, gateway, registry } = setupManager();
    const markerDir = makeTempDir('pig-w1-dispose-mark-');
    const markerPath = path.join(markerDir, 'disposed.txt');
    const pidFile = path.join(markerDir, 'child.pid');

    const dir = writeFixturePlugin(
      path.join(makeTempDir('pig-w1-long-'), 'longrun'),
      {
        manifestVersion: 1,
        pluginId: 'test.longrun',
        name: 'Long Run',
        version: '1.0.0',
        defaultEnabled: false,
        permissions: [],
        models: [{ ref: 'm', entry: 'model/m.mjs' }],
        capabilities: [
          { capabilityId: 'test.longrun.slow', script: 'slow.mjs', riskClass: 'read_only', modelRef: 'm' },
        ],
      },
      {
        'model/m.mjs': `import fs from 'node:fs';
export async function createModel({ config }) {
  return {
    instanceId: 'm-' + Math.random().toString(36).slice(2),
    dispose() {
      if (config?.markerPath) fs.writeFileSync(config.markerPath, 'model-disposed', 'utf8');
    },
  };
}`,
        'slow.mjs': `import fs from 'node:fs';
export async function run(input, ctx) {
  await ctx.models.get('m');
  if (input.pidFile) fs.writeFileSync(input.pidFile, String(process.pid), 'utf8');
  return new Promise((resolve) => {
    const t = setTimeout(() => resolve({ finishedNaturally: true }), 20000);
    ctx.signal.addEventListener('abort', () => { clearTimeout(t); resolve({ abortedBySignal: true }); }, { once: true });
  });
}`,
      },
    );

    const ins = await manager.install({ dir }, { approvedBy: 'tester', autoEnable: false });
    expect(ins.ok).toBe(true);
    await manager.updateConfig('test.longrun', { markerPath });
    const en = await manager.enable('test.longrun');
    expect(en.ok).toBe(true);
    expect(registry.resolve('test.longrun.slow')).toBeTruthy();

    const inFlight = gateway.invoke('test.longrun.slow', { pidFile }).then(
      (v) => ({ resolved: v as any }),
      (err) => ({ rejectedCode: err?.code, message: err?.message }),
    );
    // 等子进程进入 run 并写出 pid 文件
    let childPid = 0;
    for (let i = 0; i < 100 && !childPid; i++) {
      if (fs.existsSync(pidFile)) childPid = Number(fs.readFileSync(pidFile, 'utf8'));
      else await new Promise((r) => setTimeout(r, 50));
    }
    expect(childPid).toBeGreaterThan(0);
    expect(childPid).not.toBe(process.pid);

    const t0 = Date.now();
    const dis = await manager.disable('test.longrun');
    expect(dis.ok).toBe(true);
    expect(Date.now() - t0).toBeLessThan(8000);

    const outcome = await inFlight;
    expect((outcome as any).rejectedCode).toBe('PIG_CAPABILITY_UNAVAILABLE');
    expect((outcome as any).resolved).toBeUndefined();

    // 能力已从网关注销，新调用立即失败
    expect(registry.resolve('test.longrun.slow')).toBeUndefined();
    await expect(gateway.invoke('test.longrun.slow', {})).rejects.toMatchObject({ code: 'PIG_CAPABILITY_UNAVAILABLE' });

    // 子进程已退出（disable 等待 host.stop 完成子进程退出）
    let alive = true;
    try { process.kill(childPid, 0); } catch { alive = false; }
    expect(alive).toBe(false);

    // 子进程 shutdown 流程调用了模型 dispose
    expect(fs.existsSync(markerPath) && fs.readFileSync(markerPath, 'utf8')).toBe('model-disposed');
  }, 60_000);
});
