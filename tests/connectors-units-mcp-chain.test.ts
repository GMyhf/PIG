/**
 * Cross-package real-chain integration tests (no in-process package mocks):
 *  1. Real Units in independent OS subprocesses via SubprocessUnitHost (IPC).
 *  2. ConnectorManager + real PolicyEngine (Cedar + SQLite audit) + CredentialVault (file_key).
 *  3. Tier-P subprocess connector sandbox + CapabilityGateway wiring.
 *  4. McpServerBridge + McpStdioClient bidirectional bridge with real Units/Connectors.
 *  5. EvolutionCore draft test gate + self-heal permission digest boundary.
 */
import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { PigException } from '@pig/contract';
import { SqliteDb } from '@pig/storage';
import { PolicyEngine } from '@pig/policy';
import { CredentialVault } from '@pig/vault';
import {
  ConnectorManager,
  TierPConnectorHost,
  createBuiltinConnectors,
  type ConnectorModule,
} from '@pig/connector-core';
import { EvolutionCore } from '@pig/evolution-core';
import {
  McpServerBridge,
  McpStdioClient,
  encodeCapabilityIdToToolName,
  mcpToolToCapabilityDescriptor,
} from '@pig/adapter-mcp';
import { SubprocessUnitHost } from '../packages/runtime/src/unit-host.js';
import { CapabilityGateway, CapabilityRegistry } from '../packages/runtime/src/capability.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CODE_EXEC_ENTRY = path.join(ROOT, 'units/code-exec/dist/index.js');
const EMBEDDING_ENTRY = path.join(ROOT, 'units/embedding-bge/dist/index.js');
const SECRET_TOKEN = 'secret-token-chain-999';

const tmpDirs: string[] = [];
const unitHosts: SubprocessUnitHost[] = [];
const tierPHosts: TierPConnectorHost[] = [];
const mcpClients: McpStdioClient[] = [];
const closables: Array<() => void | Promise<void>> = [];

function makeTmpDir(prefix: string): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(d);
  return d;
}

function trackUnitHost(opts: ConstructorParameters<typeof SubprocessUnitHost>[0]): SubprocessUnitHost {
  const h = new SubprocessUnitHost(opts);
  unitHosts.push(h);
  return h;
}

function trackTierPHost(opts: ConstructorParameters<typeof TierPConnectorHost>[0]): TierPConnectorHost {
  const h = new TierPConnectorHost(opts);
  tierPHosts.push(h);
  return h;
}

afterEach(async () => {
  for (const h of unitHosts.splice(0)) {
    try { await h.stop(); } catch { /* ignore */ }
  }
  for (const h of tierPHosts.splice(0)) {
    try { await h.close(); } catch { /* ignore */ }
  }
  for (const c of mcpClients.splice(0)) {
    try { await c.close(); } catch { /* ignore */ }
  }
  for (const fn of closables.splice(0).reverse()) {
    try { await fn(); } catch { /* ignore */ }
  }
  for (const d of tmpDirs.splice(0)) {
    try { fs.rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 }); } catch { /* ignore */ }
  }
});

const SAMPLE_ICS = [
  'BEGIN:VCALENDAR',
  'VERSION:2.0',
  'PRODID:-//PIG//Chain Test//CN',
  'BEGIN:VEVENT',
  'UID:course-chain-001@pig.local',
  'SUMMARY:高等数学A',
  'DTSTART:20260907T080000Z',
  'DTEND:20260907T094500Z',
  'RRULE:FREQ=WEEKLY;COUNT=2',
  'LOCATION:理教101',
  'END:VEVENT',
  'END:VCALENDAR',
].join('\r\n');

function evolutionBaseSpec(extraPerms: string[] = [], connectorId = 'chain-evo-conn') {
  return {
    contractVersion: '1.0' as const,
    connectorId,
    kind: 'api' as const,
    sandboxTier: 'N' as const,
    platforms: ['win32', 'linux'],
    capabilities: [],
    auth: { authType: 'none' as const, credentialSlots: [] },
    operations: [
      {
        opId: 'fetch',
        riskClass: 'read_only',
        requiredPermissions: ['net:read', ...extraPerms],
        idempotent: true,
        networkDependency: 'offline_capable',
        timeoutMsDefault: 5000,
      },
    ],
    events: [],
    errorTaxonomy: {},
    riskClass: 'read_only',
    networkDependency: 'offline_capable',
  };
}

// ---------------------------------------------------------------------------
// 1. SubprocessUnitHost cross-process execution of real compiled units
// ---------------------------------------------------------------------------
describe('1. SubprocessUnitHost 独立子进程真实 Unit 执行', () => {
  it('在独立子进程加载 code-exec dist 执行 Node 代码并跨 IPC 返回正确 stdout', async () => {
    expect(fs.existsSync(CODE_EXEC_ENTRY)).toBe(true);
    const host = trackUnitHost({
      unitId: 'chain-code-exec',
      entryPath: CODE_EXEC_ENTRY,
      requestTimeoutMs: 20_000,
    });
    await host.start();
    expect(host.isRunning()).toBe(true);
    expect(host.pid).toBeTypeOf('number');
    expect(host.pid).not.toBe(process.pid);

    const out = (await host.executeOp('exec', {
      language: 'node',
      code: `
        const payload = { tag: 'chain-stdout-ok', sum: [1, 2, 3, 4].reduce((a, b) => a + b, 0), nested: { flag: true } };
        process.stdout.write(JSON.stringify(payload) + '\\n');
      `,
      timeoutMs: 10_000,
    })) as Record<string, any>;

    expect(out.ok).toBe(true);
    expect(out.exitCode).toBe(0);
    const parsedStdout = JSON.parse(String(out.stdout).trim());
    expect(parsedStdout).toEqual({ tag: 'chain-stdout-ok', sum: 10, nested: { flag: true } });
    expect(out.sandboxDir).toBe('cleaned');
    // Second call reuses the same live subprocess (real long-lived unit host).
    const pidAfter = host.pid;
    await host.execute({ language: 'node', code: 'console.log("second-call-ok")' });
    expect(host.pid).toBe(pidAfter);
  }, 30_000);

  it('在子进程运行 embedding-bge hash-fallback 包装入口返回 1024 维向量且结构化数据完好', async () => {
    expect(fs.existsSync(EMBEDDING_ENTRY)).toBe(true);
    const tmp = makeTmpDir('pig-chain-emb-');
    const wrapperPath = path.join(tmp, 'embedding-hash-unit.mjs');
    fs.writeFileSync(
      wrapperPath,
      [
        `import { createUnit as createRealEmbeddingUnit } from ${JSON.stringify(pathToFileURL(EMBEDDING_ENTRY).href)};`,
        'export function createUnit() {',
        "  return createRealEmbeddingUnit({ backend: 'hash-fallback' });",
        '}',
        '',
      ].join('\n'),
      'utf8',
    );

    const host = trackUnitHost({
      unitId: 'chain-embedding-hash',
      entryPath: wrapperPath,
      requestTimeoutMs: 20_000,
    });
    const out = (await host.execute({
      texts: ['PIG 跨包链路测试 alpha', 'second embedding sentence beta'],
    })) as { vectors: number[][]; dim: number; modelId: string; backend: string };

    expect(out.backend).toBe('hash-fallback');
    expect(out.dim).toBe(1024);
    expect(out.modelId).toBe('pig-deterministic-hash-1024');
    expect(out.vectors).toHaveLength(2);
    for (const vec of out.vectors) {
      expect(Array.isArray(vec)).toBe(true);
      expect(vec).toHaveLength(1024);
      expect(vec.every((n) => typeof n === 'number' && Number.isFinite(n))).toBe(true);
      const norm = Math.sqrt(vec.reduce((s, v) => s + v * v, 0));
      expect(norm).toBeCloseTo(1, 5);
    }

    // Deterministic output across separate IPC round-trips; non-identical texts differ.
    const again = (await host.execute({ texts: ['PIG 跨包链路测试 alpha'] })) as { vectors: number[][] };
    expect(again.vectors[0]).toEqual(out.vectors[0]);
    expect(out.vectors[0]).not.toEqual(out.vectors[1]);
  }, 30_000);

  it('未安装模型的默认 transformers 后端真实报 PIG_CAPABILITY_UNAVAILABLE 而不伪装 bge-m3', async () => {
    const tmp = makeTmpDir('pig-chain-emb-empty-');
    const host = trackUnitHost({
      unitId: 'chain-embedding-default',
      entryPath: EMBEDDING_ENTRY, // real createUnit() default -> backend 'transformers'
      modelDir: path.join(tmp, 'no-onnx-model-here'),
      requestTimeoutMs: 20_000,
    });
    let caught: unknown;
    try {
      await host.execute({ texts: ['should not produce fake bge-m3 vector'] });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeDefined();
    expect((caught as { code?: string }).code).toBe('PIG_CAPABILITY_UNAVAILABLE');
    expect((caught as PigException).name).toBe('PigException');
    expect((caught as PigException).toPigError()).toMatchObject({
      code: 'PIG_CAPABILITY_UNAVAILABLE',
      retryable: expect.any(Boolean),
    });
  }, 30_000);
});

// ---------------------------------------------------------------------------
// 2. ConnectorManager + PolicyEngine + CredentialVault
// ---------------------------------------------------------------------------
describe('2. Connector + 真实 Policy 权限门控 + Vault 凭据注入', () => {
  function setupPolicyAndVault() {
    const tmp = makeTmpDir('pig-chain-conn-');
    const policyDb = new SqliteDb(path.join(tmp, 'policy.db'));
    closables.push(() => policyDb.close());
    const policy = new PolicyEngine({
      db: policyDb,
      policies: [
        'permit(principal, action, resource);',
        'forbid(principal, action, resource) when { context.connectorId == "file-local" && context.opId == "list_dir" };',
      ],
    });
    closables.push(() => policy.close());

    const vault = new CredentialVault({ dir: path.join(tmp, 'vault'), protection: 'file_key' });
    const allowedRoot = path.join(tmp, 'allowed');
    const outsideDir = path.join(tmp, 'outside');
    fs.mkdirSync(allowedRoot, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.writeFileSync(path.join(allowedRoot, 'note.txt'), 'allowed-content-from-real-disk-8848', 'utf8');
    fs.writeFileSync(path.join(outsideDir, 'secret-outside.txt'), 'OUTSIDE-SECRET-SHOULD-NOT-BE-READ', 'utf8');

    const manager = new ConnectorManager({ policy, vault });
    const connectors = createBuiltinConnectors({ allowedRoots: [allowedRoot] });
    for (const c of connectors) manager.registerBuiltinConnector(c);
    expect(manager.listConnectors().map((s) => s.connectorId)).toEqual(
      expect.arrayContaining(['file-local', 'schedule-ics', 'treehole', 'pkuknow', 'homework-email']),
    );
    return { tmp, policy, policyDb, vault, manager, allowedRoot, outsideDir };
  }

  it('file-local 白名单内读取成功、越界路径与 Policy Cedar forbid 均返回 FORBIDDEN', async () => {
    const { manager, policyDb, allowedRoot, outsideDir } = setupPolicyAndVault();

    const okRead = await manager.executeOp('file-local', 'read_text', {
      path: path.join(allowedRoot, 'note.txt'),
    });
    expect(okRead.ok).toBe(true);
    if (okRead.ok) {
      expect((okRead.output as any).content).toBe('allowed-content-from-real-disk-8848');
    }

    const outOfBounds = await manager.executeOp('file-local', 'read_text', {
      path: path.join(outsideDir, 'secret-outside.txt'),
    });
    expect(outOfBounds.ok).toBe(false);
    if (!outOfBounds.ok) expect(outOfBounds.error.code).toBe('FORBIDDEN');

    // Even though list_dir is inside allowedRoot, real PolicyEngine Cedar forbid blocks it.
    const policyBlocked = await manager.executeOp('file-local', 'list_dir', { path: allowedRoot });
    expect(policyBlocked.ok).toBe(false);
    if (!policyBlocked.ok) expect(policyBlocked.error.code).toBe('FORBIDDEN');

    const auditActions = (policyDb.raw.prepare('SELECT action, decision FROM audit_log ORDER BY seq').all() as Array<{ action: string; decision: string }>)
      .filter((r) => r.action.startsWith('connector.file-local.'));
    expect(auditActions.some((r) => r.action === 'connector.file-local.read_text' && r.decision === 'policy_allow')).toBe(true);
    expect(auditActions.some((r) => r.action === 'connector.file-local.list_dir' && r.decision === 'forbid')).toBe(true);
  });

  it('schedule-ics 解析 RRULE:FREQ=WEEKLY;COUNT=2 展开出间隔 7 天的两周课程日期', async () => {
    const { manager } = setupPolicyAndVault();
    const res = await manager.executeOp('schedule-ics', 'parse_schedule', { icsText: SAMPLE_ICS });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.meta?.externalParam).toBe('U-02');
    expect(res.meta?.sourceMode).toBe('local_parse');
    const events = (res.output as any).events as any[];
    expect(events).toHaveLength(1);
    expect(events[0].title).toBe('高等数学A');
    expect(events[0].occurrences).toHaveLength(2);
    const diffDays = (Date.parse(events[0].occurrences[1]) - Date.parse(events[0].occurrences[0])) / 86_400_000;
    expect(diffDays).toBe(7);
  });

  it('campus 未配 baseUrl 时三个平台均返回 mock_fixture 与各自 externalParam', async () => {
    const { manager } = setupPolicyAndVault();
    const cases: Array<[string, string]> = [
      ['treehole', 'U-01'],
      ['pkuknow', 'U-03'],
      ['homework-email', 'U-04'],
    ];
    for (const [connectorId, externalParam] of cases) {
      const res = await manager.executeOp(connectorId, 'list_items', { limit: 1 });
      expect(res.ok).toBe(true);
      expect(res.meta?.sourceMode).toBe('mock_fixture');
      expect(res.meta?.externalParam).toBe(externalParam);
      if (res.ok) {
        expect((res.output as any).mock).toBe(true);
        expect(Array.isArray((res.output as any).items)).toBe(true);
      }
    }
  });

  it('campus 配置真实 baseUrl + credentialRef 时 Mock HTTP 服务收到 Bearer token 而上层结果不泄露明文', async () => {
    const tmp = makeTmpDir('pig-chain-campus-live-');
    const policy = new PolicyEngine({
      dbDir: path.join(tmp, 'policy-db'),
      policies: ['permit(principal, action, resource);'],
    });
    closables.push(() => policy.close());
    const vault = new CredentialVault({ dir: path.join(tmp, 'vault'), protection: 'file_key' });
    const { credentialRef } = vault.putSecret({ token: SECRET_TOKEN }, { label: 'treehole-api-token' });
    expect(vault.effectiveProtection).toBe('file_key');
    const envelopeRaw = fs.readFileSync(path.join(tmp, 'vault', 'secrets', `${credentialRef}.json`), 'utf8');
    expect(envelopeRaw).not.toContain(SECRET_TOKEN);

    const seenHeaders: Array<Record<string, string | string[] | undefined>> = [];
    const server = http.createServer((req, res) => {
      seenHeaders.push({ ...req.headers });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ items: [{ id: 'live-item-1', title: '来自本地真实 HTTP 的帖子', secret: null }] }));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const address = server.address();
    const port = typeof address === 'object' && address ? address.port : 0;
    const baseUrl = `http://127.0.0.1:${port}/api/posts`;
    closables.push(() => new Promise<void>((resolve) => server.close(() => resolve())));

    const manager = new ConnectorManager({ policy, vault });
    const builtin = createBuiltinConnectors({
      campus: {
        treehole: { baseUrl, credentialRef, timeoutMs: 5000 },
      },
    });
    for (const m of builtin) manager.registerBuiltinConnector(m);

    const res = await manager.executeOp('treehole', 'list_items', {});
    expect(seenHeaders.length).toBe(1);
    expect(seenHeaders[0]?.authorization).toBe(`Bearer ${SECRET_TOKEN}`);
    expect(res.ok).toBe(true);
    expect(res.meta?.sourceMode).toBe('live_api');
    expect(res.meta?.externalParam).toBe('U-01');
    if (res.ok) expect((res.output as any).items[0].id).toBe('live-item-1');
    expect(JSON.stringify(res)).not.toContain(SECRET_TOKEN);

    // Wrong credentialRef proves Policy/Connector error taxonomy surfaces AUTH_EXPIRED, not plaintext.
    const badManager = new ConnectorManager({ policy, vault });
    for (const m of createBuiltinConnectors({ campus: { treehole: { baseUrl, credentialRef: 'cred_missing_000', timeoutMs: 3000 } } })) {
      badManager.registerBuiltinConnector(m);
    }
    const badRes = await badManager.executeOp('treehole', 'list_items', {});
    expect(badRes.ok).toBe(false);
    if (!badRes.ok) expect(badRes.error.code).toBe('AUTH_EXPIRED');
  });
});

// ---------------------------------------------------------------------------
// 3. Tier-P subprocess sandbox + CapabilityGateway
// ---------------------------------------------------------------------------
function writeTierPScript(dir: string): string {
  const scriptPath = path.join(dir, 'tier-p-echo-plugin.mjs');
  fs.writeFileSync(
    scriptPath,
    [
      "import readline from 'node:readline';",
      "process.stdout.write('Booting... Tier-P sandbox banner (not JSON)\\n');",
      "const rl = readline.createInterface({ input: process.stdin });",
      'rl.on(\'line\', (line) => {',
      '  let msg;',
      '  try { msg = JSON.parse(line); } catch { return; }',
      '  if (!msg || msg.method !== \'execute\') return;',
      '  const input = (msg.params && msg.params.input) || {};',
      '  if (input.die === true) { process.exit(1); return; }',
      '  if (input.hang === true) { return; } // never reply -> host must time out and kill',
      '  const reply = {',
      '    jsonrpc: \'2.0\',',
      '    id: msg.id,',
      '    result: {',
      '      ok: true,',
      '      output: {',
      '        echo: input,',
      '        opId: msg.params.opId,',
      '        pid: process.pid,',
      '        leakedSecret: process.env.PIG_CHAIN_HOST_SECRET ?? null,',
      '        allowedFlag: process.env.PIG_TIERP_ALLOWED_FLAG ?? null,',
      '      },',
      '    },',
      '  };',
      '  process.stdout.write(JSON.stringify(reply) + \'\\n\');',
      '});',
      '',
    ].join('\n'),
    'utf8',
  );
  return scriptPath;
}

describe('3. Tier-P 子进程插件沙箱与 CapabilityGateway 衔接', () => {
  it('忽略非 JSON 启动横幅、隔离宿主敏感环境变量，并经 CapabilityGateway 连续 echo 3 次成功', async () => {
    const tmp = makeTmpDir('pig-chain-tierp-');
    const script = writeTierPScript(tmp);
    process.env.PIG_CHAIN_HOST_SECRET = 'host-secret-must-not-cross-sandbox-777';
    try {
      const host = trackTierPHost({
        command: process.execPath,
        args: [script],
        cwd: tmp,
        timeoutMs: 5000,
        allowedEnv: { PIG_TIERP_ALLOWED_FLAG: 'allowlisted-value-1' },
      });

      // Wire Tier-P into real CapabilityRegistry + CapabilityGateway.
      const registry = new CapabilityRegistry('local');
      registry.register({
        capabilityId: 'connector.tierp-echo.echo',
        riskClass: 'read_only',
        handler: (input: any) => host.execute('echo', input),
      });
      const gateway = new CapabilityGateway({ registry, localNodeId: 'local' });

      let pid = 0;
      for (let i = 1; i <= 3; i++) {
        const res = (await gateway.invoke('connector.tierp-echo.echo', { seq: i, label: `ping-${i}` })) as any;
        expect(res.ok).toBe(true);
        expect(res.output.echo).toEqual({ seq: i, label: `ping-${i}` });
        expect(res.output.leakedSecret).toBeNull();
        expect(res.output.allowedFlag).toBe('allowlisted-value-1');
        if (pid === 0) pid = res.output.pid;
        expect(res.output.pid).toBe(pid);
      }
      expect(pid).not.toBe(process.pid);
      expect(host.nonJsonLineCount).toBeGreaterThanOrEqual(1);
    } finally {
      delete process.env.PIG_CHAIN_HOST_SECRET;
    }
  });

  it('子进程 process.exit(1) 自杀后下一次调用自动重启成功，超时调用返回错误', async () => {
    const tmp = makeTmpDir('pig-chain-tierp-crash-');
    const script = writeTierPScript(tmp);
    const host = trackTierPHost({
      command: process.execPath,
      args: [script],
      cwd: tmp,
      timeoutMs: 5000,
    });

    const first = await host.execute('echo', { round: 'before-crash' });
    expect(first.ok).toBe(true);
    const firstPid = (first as any).output.pid;

    // Child exits(1) without replying -> in-flight call rejects.
    await expect(host.execute('echo', { die: true })).rejects.toThrow(/exited/i);
    await new Promise((r) => setTimeout(r, 150));

    const recovered = await host.execute('echo', { round: 'after-crash' });
    expect(recovered.ok).toBe(true);
    const newPid = (recovered as any).output.pid;
    expect(newPid).not.toBe(firstPid);

    // Hang -> host timeout kills subprocess and rejects with timeout error.
    await expect(host.execute('echo', { hang: true }, { timeoutMs: 300 })).rejects.toThrow(/timed out/i);

    // Host remains usable after timeout kill (fresh subprocess).
    const afterTimeout = await host.execute('echo', { round: 'after-timeout' });
    expect(afterTimeout.ok).toBe(true);
    await host.close();
  }, 30_000);
});

// ---------------------------------------------------------------------------
// 4. MCP adapter bidirectional bridge with real Unit / Connector capabilities
// ---------------------------------------------------------------------------
describe('4. MCP 适配器与真实 Unit / Connector 互操作', () => {
  it('McpServerBridge 经真实 CapabilityGateway 暴露并调用 code-exec/embedding/schedule，错误序列化为 PigError', async () => {
    const codeHost = trackUnitHost({ unitId: 'mcp-chain-code', entryPath: CODE_EXEC_ENTRY, requestTimeoutMs: 20_000 });
    const embTmp = makeTmpDir('pig-chain-mcp-emb-');
    const embWrapper = path.join(embTmp, 'emb-hash.mjs');
    fs.writeFileSync(
      embWrapper,
      `import { createUnit as c } from ${JSON.stringify(pathToFileURL(EMBEDDING_ENTRY).href)};\nexport function createUnit() { return c({ backend: 'hash-fallback' }); }\n`,
      'utf8',
    );
    const embHost = trackUnitHost({ unitId: 'mcp-chain-emb', entryPath: embWrapper, requestTimeoutMs: 20_000 });

    const { manager } = (() => {
      const tmp = makeTmpDir('pig-chain-mcp-conn-');
      const policy = new PolicyEngine({ dbDir: tmp, policies: ['permit(principal, action, resource);'] });
      closables.push(() => policy.close());
      const m = new ConnectorManager({ policy });
      for (const c of createBuiltinConnectors()) m.registerBuiltinConnector(c);
      return { manager: m };
    })();

    const registry = new CapabilityRegistry('local');
    // Real unitHost-backed capability routed by CapabilityGateway to SubprocessUnitHost.
    registry.register({
      capabilityId: 'compute.code.exec',
      riskClass: 'read_only',
      unitHost: codeHost,
      hostOpId: 'exec',
    });
    registry.register({
      capabilityId: 'ai.pig.embedding.embed',
      riskClass: 'read_only',
      unitHost: embHost,
    });
    registry.register({
      capabilityId: 'connector.schedule-ics.parse_schedule',
      riskClass: 'read_only',
      handler: async (input: any) => {
        const r = await manager.executeOp('schedule-ics', 'parse_schedule', input);
        if (!r.ok) throw new PigException('PIG_UPSTREAM_ERROR', r.error.messageSafe);
        return r.output;
      },
    });
    registry.register({
      capabilityId: 'chain.intentionalFailure',
      riskClass: 'read_only',
      handler: async () => {
        throw new PigException('PIG_INVALID_ARGUMENT', '故意失败的链路测试错误', { retryable: false });
      },
    });

    const gateway = new CapabilityGateway({ registry, localNodeId: 'local' });
    const capabilities = [
      { capabilityId: 'compute.code.exec', description: 'real node exec in unit subprocess', inputSchema: { type: 'object' } },
      { capabilityId: 'ai.pig.embedding.embed', description: 'real embedding in unit subprocess', inputSchema: { type: 'object' } },
      { capabilityId: 'connector.schedule-ics.parse_schedule', description: 'real ICS schedule parser', inputSchema: { type: 'object' } },
      { capabilityId: 'chain.intentionalFailure', description: 'always throws PigException', inputSchema: { type: 'object' } },
    ];
    const bridge = new McpServerBridge({
      capabilities,
      gateway,
      serverInfo: { name: 'pig-chain-bridge', version: '1.0.0' },
    });

    const init = await bridge.handleJsonRpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
    expect(init.result.serverInfo.name).toBe('pig-chain-bridge');
    const list = await bridge.handleJsonRpc({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    const tools = list.result.tools as Array<{ name: string }>;
    expect(tools).toHaveLength(4);
    const toolNames = tools.map((t) => t.name);
    const codeToolName = encodeCapabilityIdToToolName('compute.code.exec');
    const embToolName = encodeCapabilityIdToToolName('ai.pig.embedding.embed');
    const schedToolName = encodeCapabilityIdToToolName('connector.schedule-ics.parse_schedule');
    const failToolName = encodeCapabilityIdToToolName('chain.intentionalFailure');
    expect(toolNames).toContain(codeToolName);
    expect(toolNames).toContain(schedToolName);

    // tools/call -> real Node code execution in separate OS unit process.
    const execResp = await bridge.handleJsonRpc({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: codeToolName, arguments: { language: 'node', code: 'process.stdout.write("mcp-bridge-stdout:" + (6*7))' } },
    });
    expect(execResp.result.isError).toBeFalsy();
    const execBody = JSON.parse(execResp.result.content[0].text);
    expect(execBody.ok).toBe(true);
    expect(execBody.stdout).toBe('mcp-bridge-stdout:42');

    // tools/call -> real embedding across subprocess IPC.
    const embResp = await bridge.handleJsonRpc({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: embToolName, arguments: { texts: ['mcp vector bridge'] } },
    });
    expect(embResp.result.isError).toBeFalsy();
    const embBody = JSON.parse(embResp.result.content[0].text);
    expect(embBody.dim).toBe(1024);
    expect(embBody.vectors[0]).toHaveLength(1024);
    expect(embBody.modelId).toBe('pig-deterministic-hash-1024');

    // tools/call -> real ICS connector via ConnectorManager.
    const schedResp = await bridge.handleJsonRpc({
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: { name: schedToolName, arguments: { icsText: SAMPLE_ICS } },
    });
    expect(schedResp.result.isError).toBeFalsy();
    const schedBody = JSON.parse(schedResp.result.content[0].text);
    expect(schedBody.events[0].occurrences).toHaveLength(2);

    // Failing handler -> isError: true with serialized PigError structure.
    const failResp = await bridge.handleJsonRpc({
      jsonrpc: '2.0',
      id: 6,
      method: 'tools/call',
      params: { name: failToolName, arguments: {} },
    });
    expect(failResp.result.isError).toBe(true);
    const pigErr = JSON.parse(failResp.result.content[0].text);
    expect(pigErr).toEqual({
      code: 'PIG_INVALID_ARGUMENT',
      message: '故意失败的链路测试错误',
      retryable: false,
    });

    const unknownResp = await bridge.handleJsonRpc({
      jsonrpc: '2.0',
      id: 7,
      method: 'tools/call',
      params: { name: 'nonexistent_tool_xyz', arguments: {} },
    });
    expect(unknownResp.result.isError).toBe(true);
    expect(JSON.parse(unknownResp.result.content[0].text).code).toBe('PIG_NOT_FOUND');
  }, 30_000);

  it('McpStdioClient 连接真实临时 MCP stdio 服务并用 mcpToolToCapabilityDescriptor 转换工具描述', async () => {
    const tmp = makeTmpDir('pig-chain-mcp-stdio-');
    const serverScript = path.join(tmp, 'external-mcp-server.mjs');
    fs.writeFileSync(
      serverScript,
      [
        "import readline from 'node:readline';",
        "process.stderr.write('external mcp server booting on stderr\\n');",
        "const tools = [",
        "  { name: 'echo_text', description: 'Echo supplied text', inputSchema: { type: 'object', properties: { text: { type: 'string' } } }, annotations: { readOnlyHint: true } },",
        "  { name: 'write_note', description: 'Simulated external side-effect tool', inputSchema: { type: 'object', properties: { note: { type: 'string' } } }, annotations: { destructiveHint: true } },",
        '];',
        "const rl = readline.createInterface({ input: process.stdin });",
        "rl.on('line', (line) => {",
        '  let m; try { m = JSON.parse(line); } catch { return; }',
        '  if (!m.method || m.id === undefined) return;',
        "  if (m.method === 'initialize') {",
        "    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'external-chain-mcp', version: '2.3.4' } } }) + '\\n');",
        "  } else if (m.method === 'tools/list') {",
        "    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { tools } }) + '\\n');",
        "  } else if (m.method === 'tools/call') {",
        "    const text = 'external-mcp-echo:' + String((m.params && m.params.arguments && m.params.arguments.text) || '');",
        "    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text }] } }) + '\\n');",
        '  }',
        '});',
        '',
      ].join('\n'),
      'utf8',
    );

    const client = new McpStdioClient({
      command: process.execPath,
      args: [serverScript],
      cwd: tmp,
      serverId: 'external-campus',
      timeoutMs: 10_000,
    });
    mcpClients.push(client);
    await client.start();
    expect(client.serverInfo?.name).toBe('external-chain-mcp');

    const tools = await client.listTools();
    expect(tools.map((t) => t.name)).toEqual(['echo_text', 'write_note']);
    const descriptors = tools.map((t) => mcpToolToCapabilityDescriptor(t, { serverId: client.serverId }));
    expect(descriptors[0]).toMatchObject({
      capabilityId: 'mcp.external-campus.echo_text',
      untrustedContent: true,
      riskClass: 'read_only',
      networkDependency: 'online_optional',
    });
    expect(descriptors[1]).toMatchObject({
      capabilityId: 'mcp.external-campus.write_note',
      riskClass: 'external_side_effect',
    });
    expect(descriptors[0]?.resourceHints).toMatchObject({ policyTaint: 'untrusted_external_content' });
    const clientDescriptors = await client.listCapabilityDescriptors();
    expect(clientDescriptors).toHaveLength(2);

    const called = await client.callTool('echo_text', { text: 'hello-from-real-mcp-stdio' });
    expect(called.isError).toBeFalsy();
    expect(called.content[0]?.text).toBe('external-mcp-echo:hello-from-real-mcp-stdio');

    const handlers = await client.toComputeHandlers();
    const viaHandler = await handlers[0]?.handler({ text: 'via-capability-handler' });
    expect(viaHandler?.content[0]?.text).toBe('external-mcp-echo:via-capability-handler');
  }, 30_000);
});

// ---------------------------------------------------------------------------
// 5. EvolutionCore self-healing & permission boundaries
// ---------------------------------------------------------------------------
describe('5. Evolution 自修复闭环与真实 Policy/Vault/权限边界', () => {
  const GOOD_CODE = 'export async function execute(opId, input) { return { ok: true, output: input }; }\n';

  function makeEvo() {
    const tmp = makeTmpDir('pig-chain-evo-');
    const dataDir = path.join(tmp, 'evo-data');
    const db = new SqliteDb(path.join(tmp, 'evo-runtime.db'));
    closables.push(() => db.close());
    const evo = new EvolutionCore({ dataDir, db });
    return { tmp, dataDir, db, evo };
  }

  it('无 fixtures 草稿拒批；坏夹具/坏语法 runDraftTests 失败；合法草稿通过并需人工审批才能 stage', async () => {
    const { dataDir, db, evo } = makeEvo();
    const spec = evolutionBaseSpec();

    expect(evo.proposeConnectorDraft({ connectorId: spec.connectorId, spec, code: GOOD_CODE, fixtures: [] })).toEqual({
      status: 'rejected',
      reason: 'missing_replay_fixtures',
    });
    const noFixtures = evo.proposeConnectorDraft({
      connectorId: spec.connectorId,
      spec,
      code: GOOD_CODE,
      fixtures: undefined as any,
    });
    expect(noFixtures.status).toBe('rejected');

    const badSyntax = evo.proposeConnectorDraft({
      connectorId: spec.connectorId,
      spec,
      code: 'export function broken( {',
      fixtures: [{ input: { a: 1 } }],
    });
    if (badSyntax.status !== 'draft') throw new Error('expected draft for badSyntax');
    const badSyntaxRes = await evo.runDraftTests(badSyntax.proposalId);
    expect(badSyntaxRes.status).toBe('test_failed');
    expect(badSyntaxRes.ok).toBe(false);

    const noInputFixture = evo.proposeConnectorDraft({
      connectorId: spec.connectorId,
      spec,
      code: GOOD_CODE,
      fixtures: [{ expectedOutput: { a: 1 } }] as any,
    });
    if (noInputFixture.status !== 'draft') throw new Error('expected draft for noInputFixture');
    expect((await evo.runDraftTests(noInputFixture.proposalId)).status).toBe('test_failed');

    const good = evo.proposeConnectorDraft({
      connectorId: spec.connectorId,
      spec,
      code: GOOD_CODE,
      fixtures: [{ name: 'case1', input: { a: 1 }, expectedOutput: { a: 1 } }, { input: { a: 2 } }],
    });
    if (good.status !== 'draft') throw new Error('expected good draft');
    const goodRes = await evo.runDraftTests(good.proposalId);
    expect(goodRes.status).toBe('ready_for_approval');
    expect(goodRes.ok).toBe(true);
    expect(goodRes.report.mode).toBe('node_check_and_fixture_structure');

    // Real filesystem isolation: production dir untouched; proposal files written only under proposals/<id>.
    expect(fs.existsSync(path.join(dataDir, 'proposals', good.proposalId, 'connector.mjs'))).toBe(true);
    expect(fs.existsSync(path.join(dataDir, 'production'))).toBe(false);

    const unauthStage = evo.approveAndStage(good.proposalId, { approvedBy: '' });
    expect(unauthStage.ok).toBe(false);
    expect(unauthStage.requires_human_approval).toBe(true);

    const staged = evo.approveAndStage(good.proposalId, { approvedBy: 'human:chain-approver' });
    expect(staged.ok).toBe(true);
    expect(staged.status).toBe('staged');
    const row = db.raw.prepare('SELECT status, approved_by FROM evo_proposals WHERE proposal_id = ?').get(good.proposalId) as any;
    expect(row).toMatchObject({ status: 'staged', approved_by: 'human:chain-approver' });
  }, 30_000);

  it('proposeSelfHeal 权限 Digest 不变 + 故障率 0.35(样本 20) 走通流程；权限 Digest 改变强制 requires_human_approval', async () => {
    const { evo } = makeEvo();
    const spec = evolutionBaseSpec();
    const connectorId = spec.connectorId;

    const baseline = evo.proposeConnectorDraft({
      connectorId,
      spec,
      code: GOOD_CODE,
      fixtures: [{ input: { q: 1 } }, { input: { q: 2 } }],
    });
    if (baseline.status !== 'draft') throw new Error('expected baseline draft');
    await evo.runDraftTests(baseline.proposalId);
    const stage = evo.approveAndStage(baseline.proposalId, { approvedBy: 'human:chain-admin' });
    expect(stage.ok).toBe(true);

    let shadowCalls = 0;
    const healed = await evo.proposeSelfHeal({
      connectorId,
      failureRate: 0.35,
      sampleCount: 20,
      newCode: GOOD_CODE + '// self-heal parser patch v2\n',
      fixtures: [{ input: { q: 1 } }, { input: { q: 2 } }],
      newSpec: evolutionBaseSpec(), // identical requiredPermissions & operations -> identical permissionsDigest
      shadowRun: async () => {
        shadowCalls++;
        return { ok: true };
      },
    });
    expect(healed.requires_human_approval).toBe(false);
    expect(healed.status).toBe('hot_swapped');
    expect(healed.permissionsDigest).toBe(baseline.permissionsDigest);
    expect(shadowCalls).toBe(3);

    // Permission digest change -> forced human approval even at failureRate 0.35 / sampleCount 20.
    const permChanged = await evo.proposeSelfHeal({
      connectorId,
      failureRate: 0.35,
      sampleCount: 20,
      newCode: GOOD_CODE + '// attempt privilege expansion\n',
      fixtures: [{ input: { q: 1 } }],
      newSpec: evolutionBaseSpec(['net:write', 'fs:admin']),
    });
    expect(permChanged.status).toBe('requires_human_approval');
    expect(permChanged.requires_human_approval).toBe(true);
    expect(Array.isArray(permChanged.reasons) && permChanged.reasons.length).toBeGreaterThan(0);

    // Low failure rate (0.05 < 0.30) also requires human approval (self-heal threshold gate).
    const lowRate = await evo.proposeSelfHeal({
      connectorId,
      failureRate: 0.05,
      sampleCount: 20,
      newCode: GOOD_CODE + '// low rate\n',
      fixtures: [{ input: { q: 1 } }],
    });
    expect(lowRate.status).toBe('requires_human_approval');
    expect(lowRate.requires_human_approval).toBe(true);
  }, 30_000);
});
