import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawnSync } from 'node:child_process';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { NodeRuntime } from '../packages/runtime/src/node-runtime.js';
import { ScenarioBridgeEngine, detectMockOrFixtureIndicators } from '../packages/runtime/src/scenario-bridge.js';
import { runScenario, SCENARIO_TITLES, TECHNICAL_CHECK_TITLES } from '../packages/runtime/src/scenarios.js';
import { runCli } from '../apps/cli/src/cli.js';

const rootDir = process.cwd();
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-w2s2-test-'));
let rt: NodeRuntime;
let sb: ScenarioBridgeEngine;

function wfDbStatus(taskId?: string): string | undefined {
  if (!taskId) return undefined;
  const row: any = (rt.workflow as any).db.raw.prepare('SELECT status FROM wf_tasks WHERE task_id = ?').get(taskId);
  return row?.status;
}

beforeAll(async () => {
  rt = new NodeRuntime({ dataDir: path.join(tmpRoot, 'rt-data'), startHttp: false });
  await rt.start();
  sb = new ScenarioBridgeEngine({ runtime: rt, pluginEcosystem: (rt as any).pluginEcosystem, bundledPluginsDir: path.join(rootDir, 'plugins/official') });
}, 90_000);

afterAll(async () => {
  try { sb?.close(); } catch { /* ignore */ }
  try { await rt?.stop(); } catch { /* ignore */ }
  try { fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 }); } catch { /* ignore */ }
});

describe('W2-S2 场景编号一致性（P1-SCN-1）', () => {
  it('技术套件导出 SCENARIO_TITLES / TECHNICAL_CHECK_TITLES 且报告带 suite/technicalId', async () => {
    expect(Object.keys(SCENARIO_TITLES)).toHaveLength(15);
    expect(TECHNICAL_CHECK_TITLES[5]).toContain('权限');
    const t2 = await runScenario(rt, 2);
    expect(t2.suite).toBe('technical_verification');
    expect(t2.technicalId).toBe('T02');
  }, 60_000);

  it('CLI start 未传 --port 时读取 pig.config.json listen.port，CLI scenario 5 默认跑矩阵 S05', async () => {
    const port = await new Promise<number>((resolve) => {
      const s = net.createServer();
      s.listen(0, '127.0.0.1', () => { const p = (s.address() as any).port; s.close(() => resolve(p)); });
    });
    const dataDir = path.join(tmpRoot, 'cli-port-data');
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(path.join(dataDir, 'pig.config.json'), JSON.stringify({ version: 1, providers: [], listen: { port } }), 'utf8');
    const out: string[] = [];
    const err: string[] = [];
    const code = await runCli(['start', '--dir', dataDir, '--once-check'], { stdout: (s) => out.push(s), stderr: (s) => err.push(s) });
    expect(code, err.join('\n')).toBe(0);
    expect(new URL(JSON.parse(out.join('\n')).url).port).toBe(String(port));

    const out2: string[] = [];
    const err2: string[] = [];
    const scCode = await runCli(['scenario', '5', '--dir', path.join(tmpRoot, 'cli-s5-data')], { stdout: (s) => out2.push(s), stderr: (s) => err2.push(s) });
    expect(scCode, err2.join('\n')).toBe(0);
    const r = JSON.parse(out2.join('\n'));
    expect(r.suite).toBe('matrix_scenarios');
    expect(r.scenarioId).toBe(5);
    expect(String(r.title || r.scenarioTitle)).toContain('计算');
    expect(['autonomous_full', 'bridged_with_sandbox_fixture']).toContain(r.bridgeMode);
  }, 120_000);
});

describe('W2-S2 ScenarioBridge 诚实与 Workflow/Gateway 真实阻断（P1-SCN-2/3/4）', () => {
  it('hash-fallback / pig-deterministic-hash-1024 / explicit-local-mock / simulated 识别为 mock，且 partial 不标 autonomous_full', async () => {
    expect(detectMockOrFixtureIndicators({ modelId: 'pig-deterministic-hash-1024' }).isMock).toBe(true);
    expect(detectMockOrFixtureIndicators({ model: 'hash-fallback' }).isMock).toBe(true);
    expect(detectMockOrFixtureIndicators({ source: 'explicit-local-mock-asr' }).isMock).toBe(true);
    expect(detectMockOrFixtureIndicators({ flag: 'simulated:true' }).isMock).toBe(true);
    expect(detectMockOrFixtureIndicators({ simulated: true }).isMock).toBe(true);
    expect(detectMockOrFixtureIndicators({ sourceMode: 'local_ics', mock: false }).isMock).toBe(false);

    const r = await sb.executeBridge(12, {}, { autoEnsurePlugins: false });
    expect(r.status).toBe('partial');
    expect(r.bridgeMode).not.toBe('autonomous_full');
    expect(r.bridgeMode).toBe('bridged_with_sandbox_fixture');
    expect(r.bridgeModeNote).toBeTruthy();
    expect(r.missingExternalParams).toContain('camera_frame_dataUri');
    expect(r.resultObjectRef).toMatch(/^pig:\/\//);
    expect(r.steps[0]?.capabilityId).toBe('internal:visionInputCheck');
  }, 60_000);

  it('权限审批挂起返回 W1-8 暂停信封：下游不执行、wfStatus=paused_input_required、bridgeMode 非 full', async () => {
    const connectorMgr: any = rt.connector;
    const origExec = connectorMgr.executeOp.bind(connectorMgr);
    connectorMgr.executeOp = async (connectorId: string, ...rest: any[]) => {
      if (connectorId === 'treehole') {
        const err: any = new Error('测试 W2-S2：树洞访问需要用户审批授权');
        err.code = 'PIG_FORBIDDEN';
        err.details = { decision: 'require_approval', reason: 'w2_s2_approval_gate', permissionRequest: { capabilityId: 'connector.treehole.list_items', options: ['approve_once', 'deny'] } };
        throw err;
      }
      return origExec(connectorId, ...rest);
    };
    try {
      const r = await sb.executeBridge(1, {}, { autoEnsurePlugins: false });
      expect(r.status).toBe('paused_input_required');
      expect(r.bridgeMode).toBe('bridged_with_sandbox_fixture');
      expect(r.workflowStatus).toBe('paused_input_required');
      expect(wfDbStatus(r.workflowTaskId)).toBe('paused_input_required');
      expect(r.steps.find((s) => s.stepId === 'fetch_posts')?.status).toBe('paused_input_required');
      expect(r.steps.find((s) => s.stepId === 'archive_summary')?.status).toBe('skipped');
    } finally {
      connectorMgr.executeOp = origExec;
    }
  }, 60_000);

  it('步骤返回 failed 状态也触发 Workflow 失败信封：下游不执行、wfStatus=failed（不假报 succeeded）', async () => {
    const r = await sb.executeBridge(5, { code: 'console.error("forced failure"); process.exit(3);' }, { autoEnsurePlugins: false });
    expect(r.status).toBe('failed');
    expect(r.bridgeMode).not.toBe('autonomous_full');
    expect(r.workflowStatus).toBe('failed');
    expect(wfDbStatus(r.workflowTaskId)).toBe('failed');
    expect(r.steps.find((s) => s.stepId === 'compute_verify')?.status).toBe('failed');
    expect(r.steps.find((s) => s.stepId === 'solution_summary')?.status).toBe('skipped');
  }, 60_000);

  it('S10 配置真实 IMAP host/user 时不生成或传 fixtureDir，并如实列出作业平台接口边界', async () => {
    const calls: Array<{ capId: string; payload: any }> = [];
    const fakePe = {
      getConfig: (pluginId: string) => (pluginId === 'official.email' ? { host: 'imap.example.edu', user: 'student@example.edu', mode: 'auto' } : {}),
    };
    const sbMail = new ScenarioBridgeEngine({ runtime: rt, pluginEcosystem: fakePe, bundledPluginsDir: path.join(rootDir, 'plugins/official') });
    const origIsCap = (sbMail as any).isCapAvailable.bind(sbMail);
    (sbMail as any).isCapAvailable = (capId: string) => (capId.startsWith('mail.') ? true : origIsCap(capId));
    const origInvoke = (sbMail as any).invokeCap.bind(sbMail);
    (sbMail as any).invokeCap = async (capId: string, payload: any, ctx: any, timeoutMs?: number, extra?: any) => {
      if (capId.startsWith('mail.')) {
        calls.push({ capId, payload });
        return { ok: true, sourceMode: 'live_imap', items: [{ uid: 7, subject: '真实物理作业通知', text: '请于 2099-08-09 23:59 前完成物理实验报告' }] };
      }
      return origInvoke(capId, payload, ctx, timeoutMs, extra);
    };
    try {
      const fixtureDirOnDisk = path.join((rt as any).dataDir, 'mail-sandbox-fixtures');
      fs.rmSync(fixtureDirOnDisk, { recursive: true, force: true });
      const r = await sbMail.executeBridge(10, {}, { autoEnsurePlugins: false });
      const listUnreadCalls = calls.filter((c) => c.capId === 'mail.list_unread');
      expect(listUnreadCalls.length).toBeGreaterThanOrEqual(1);
      for (const c of listUnreadCalls) {
        expect(Object.prototype.hasOwnProperty.call(c.payload, 'fixtureDir')).toBe(false);
        expect(c.payload.fixtureDir).toBeUndefined();
      }
      expect(fs.existsSync(path.join(fixtureDirOnDisk, 'hw-demo.eml'))).toBe(false);
      expect(r.missingExternalParams).not.toContain('live_imap_account_credentials_or_oauth');
      expect(r.missingExternalParams).toContain('homework_site_api_or_session');
      expect(r.steps.find((s) => s.stepId === 'deadline_reminders')?.capabilityId).toBe('internal:routine.addRoutine');
    } finally {
      sbMail.close();
    }
  }, 60_000);

  it('Trace capabilityId 不虚标未调用的能力；DataCore 归档失败标 archiveFailed 且降级 partial', async () => {
    const okRun = await sb.executeBridge(14, {}, { autoEnsurePlugins: false });
    const preflightTrace = okRun.steps.find((s) => s.stepId === 'offline_preflight');
    expect(preflightTrace?.capabilityId).toBe('internal:preflight.run');
    for (const s of okRun.steps) {
      if (s.providerType === 'core_internal' && s.capabilityId) expect(s.capabilityId.startsWith('internal:')).toBe(true);
    }

    const dataObj: any = rt.data;
    const origCreate = dataObj.createObject.bind(dataObj);
    dataObj.createObject = (payload: any, ...rest: any[]) => {
      if (payload?.namespace === 'scenario-runs') throw new Error('模拟 DataCore scenario-runs 写入磁盘失败');
      return origCreate(payload, ...rest);
    };
    try {
      const failedArchive = await sb.executeBridge(14, {}, { autoEnsurePlugins: false });
      expect(failedArchive.archiveFailed).toBe(true);
      expect(failedArchive.resultObjectRef).toBeUndefined();
      expect(failedArchive.status).toBe('partial');
      expect(failedArchive.bridgeMode).toBe('bridged_with_sandbox_fixture');
      expect(failedArchive.summary).toContain('归档失败');
    } finally {
      dataObj.createObject = origCreate;
    }
  }, 90_000);
});

describe('W2-S2 验证脚本与 ADR 审计校准（V-2/V-3）', () => {
  it('audit-adr.mjs --json 输出合法 JSON、不写 audit-adr-result.json、无 SetupCore 假文案', () => {
    const outFile = path.join(rootDir, 'docs/impl/audit-adr-result.json');
    const beforeContent = fs.readFileSync(outFile, 'utf8');
    const beforeMtime = fs.statSync(outFile).mtimeMs;
    const res = spawnSync(process.execPath, [path.join(rootDir, 'scripts/audit-adr.mjs'), '--json'], { cwd: rootDir, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, timeout: 120_000 });
    expect(res.status).toBe(0);
    const parsed = JSON.parse(res.stdout);
    expect(Array.isArray(parsed.rules)).toBe(true);
    expect(parsed.scanned.sourceFiles).toBeGreaterThan(200);
    const secrets = parsed.rules.find((r: any) => r.id === 'SECRETS-ZERO-PLAINTEXT');
    expect(secrets.summary).toContain('stripPlaintextSecrets=已实现');
    expect(secrets.summary).not.toContain('伪防御');
    expect(secrets.summary).not.toContain('却无实际 strip 调用');
    const baseline = parsed.rules.find((r: any) => r.id === 'BASELINE-TOOLING');
    expect(baseline.status).toBe('PASS');
    expect(fs.readFileSync(outFile, 'utf8')).toBe(beforeContent);
    expect(fs.statSync(outFile).mtimeMs).toBe(beforeMtime);
  }, 130_000);

  it('verify-all.mjs 失败门禁覆盖 typecheck/cli/UI 且 JSON reporter 解析准确', async () => {
    process.env.PIG_VERIFY_ALL_IMPORT_ONLY = '1';
    let mod: any;
    try {
      mod = await import('../scripts/verify-all.mjs');
    } finally {
      delete process.env.PIG_VERIFY_ALL_IMPORT_ONLY;
    }
    const base = { uiSync: { uiCode: 0, mobileUiCode: 0 }, build: { code: 0 }, typecheck: { code: 0 }, tests: { code: 0 }, cli: { initCode: 0 } };
    expect(mod.computeVerifyAllOk(base)).toBe(true);
    expect(mod.computeVerifyAllOk({ ...base, typecheck: { code: 2 } })).toBe(false);
    expect(mod.computeVerifyAllOk({ ...base, cli: { initCode: 1 } })).toBe(false);
    expect(mod.computeVerifyAllOk({ ...base, tests: { code: 1 } })).toBe(false);
    expect(mod.computeVerifyAllOk({ ...base, build: { code: 1 } })).toBe(false);
    expect(mod.computeVerifyAllOk({ ...base, uiSync: { uiCode: 1, mobileUiCode: 0 } })).toBe(false);

    const parsed = mod.parseVitestJsonReport(JSON.stringify({
      numTotalTests: 5, numPassedTests: 3, numFailedTests: 1, numPendingTests: 1, numFailedTestSuites: 1,
      testResults: [
        { name: path.join(rootDir, 'tests/a.test.ts'), status: 'passed', assertionResults: [] },
        { name: path.join(rootDir, 'tests/b.test.ts'), status: 'failed', assertionResults: [{ status: 'failed', title: '坏用例', ancestorTitles: ['组'] }] },
      ],
    }));
    expect(parsed).toMatchObject({ passed: 3, failed: 1, skipped: 1, total: 5, failedFiles: 1 });

    const src = fs.readFileSync(path.join(rootDir, 'scripts/verify-all.mjs'), 'utf8');
    expect(src.indexOf('build-mobile-ui.mjs')).toBeLessThan(src.indexOf("run('pnpm'"));
    expect(src).toContain('computeVerifyAllOk(report)');
  });
});
