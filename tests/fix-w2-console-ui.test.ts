import { describe, it, expect, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const appJsPath = path.resolve(__dirname, '../apps/console/src/app.js');
const source = fs.readFileSync(appJsPath, 'utf8');

// 从源码中提取顶层函数（支持 async function），用 new Function 在隔离桩环境中执行以验证真实分支行为
function extractFunction(name: string): string {
  const re = new RegExp(`(?:async\\s+)?function\\s+${name}\\s*\\(`);
  const m = re.exec(source);
  if (!m) throw new Error(`function ${name} not found in app.js`);
  const start = m.index;
  const braceStart = source.indexOf('{', m.index + m[0].length);
  let depth = 0;
  for (let i = braceStart; i < source.length; i++) {
    const ch = source[i];
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return source.slice(start, i + 1);
    }
  }
  throw new Error(`unbalanced braces extracting ${name}`);
}

function buildSaveCoreConfigForm(overrides: Record<string, unknown>) {
  const fnCode = extractFunction('saveCoreConfigForm');
  const factory = new Function(
    'coreState', '$', 'api', 'cfgFieldRawValue', 'esc', 'asArray', 'toast', 'renderCoreConfigForm', 'inlineErrorHtml',
    `return (${fnCode});`,
  );
  return factory(
    overrides.coreState,
    overrides.$,
    overrides.api,
    overrides.cfgFieldRawValue || (() => 'raw'),
    (s: unknown) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'),
    (v: unknown) => (Array.isArray(v) ? v : []),
    overrides.toast,
    overrides.renderCoreConfigForm || (() => {}),
    (m: string) => `<div class="viz-error">${m}</div>`,
  );
}

function buildRenderBridgeResultHtml() {
  const fnCode = extractFunction('renderBridgeResultHtml');
  const labels: Record<string, string> = {
    succeeded: '已完成', partial: '部分完成', paused_input_required: '等待审批', failed: '未完成',
  };
  const factory = new Function(
    'labelOf', 'statusTone', 'esc', 'asArray', 'fmtBytes', 'shortText', 'prettyTree', 'renderTraceStepsHtml', 'rawJsonDetails',
    `return (${fnCode});`,
  );
  return factory(
    (v: string, fb = '其他') => labels[v] || fb,
    (s: string) => (s === 'succeeded' ? 'ok' : s === 'failed' ? 'err' : 'warn'),
    (s: unknown) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'),
    (v: unknown) => (Array.isArray(v) ? v : []),
    (n: number) => `${n} B`,
    (v: unknown) => String(v ?? ''),
    () => '<pre></pre>',
    () => '<div class="trace"></div>',
    () => '<details></details>',
  );
}

describe('fix-w2-console-ui: Core 配置保存提示与场景桥接徽标诚实性', () => {
  it('静态源码断言：不再存在无条件“✓ 已实时生效”，成功条件同时检查 ok 与 applied 与 errors', () => {
    expect(source).not.toContain('✓ 已实时生效');
    expect(source).toContain('r?.ok !== false');
    expect(source).toContain('r?.applied !== false');
    expect(source).toContain('errList.length === 0');
    expect(source).toContain('已保存并应用到运行实例');
    expect(source).toContain('配置已写入或校验未通过但未应用到运行实例，请修正后重试');
    expect(source).toContain('viz-warn-box');
    expect(source).toContain('err.data = data');
  });

  it('静态源码断言：场景徽标同时检查 status 与 bridgeMode，纯绿闭环仅限 succeeded + autonomous_full', () => {
    expect(source).toContain("const isFull = mode === 'autonomous_full' && st === 'succeeded';");
    expect(source).toContain("run.bridgeMode === 'autonomous_full' && run.status === 'succeeded' ? 'ok' : 'warn'");
    expect(source).toContain('琥珀色提示');
    expect(source).toContain('以真实执行状态 status 为准');
  });

  it('运行时行为：applied:false 时显示琥珀警告并列出 errors，绝不显示绿色成功', async () => {
    const statusEl = { innerHTML: '' };
    const coreState = {
      configFormCoreId: 'chat',
      selectedId: 'chat',
      configs: [{ coreId: 'chat', values: { a: 1 } }],
      configInitialRaw: { a: '1' },
    };
    const formEl = { querySelectorAll: () => [{ dataset: { cfgKey: 'a', cfgType: 'number' }, value: '2', classList: { remove() {}, add() {} } }] };
    const apiMock = vi.fn(async () => ({ ok: true, applied: false, values: { a: 2 }, errors: ['配置已保存但应用异常: boom'] }));
    const fn = buildSaveCoreConfigForm({
      coreState,
      $: (sel: string) => (sel === '#core-config-status' ? statusEl : sel === '#core-config-form' ? formEl : { textContent: '', disabled: false } as unknown),
      api: apiMock,
      cfgFieldRawValue: (c: { value: string }) => c.value,
      toast: vi.fn(),
    });
    await fn();
    expect(statusEl.innerHTML).toContain('viz-warn-box');
    expect(statusEl.innerHTML).not.toContain('viz-ok-box');
    expect(statusEl.innerHTML).not.toContain('已实时生效');
    expect(statusEl.innerHTML).not.toContain('已保存并应用到运行实例');
    expect(statusEl.innerHTML).toContain('配置已保存但应用异常: boom');
    expect(statusEl.innerHTML).toContain('配置已写入或校验未通过但未应用到运行实例');
  });

  it('运行时行为：ok:true 且 applied:true 且无 errors 时才显示绿色“已保存并应用到运行实例”', async () => {
    const statusEl = { innerHTML: '' };
    const coreState = {
      configFormCoreId: 'chat',
      selectedId: 'chat',
      configs: [{ coreId: 'chat', values: { a: 1 } }],
      configInitialRaw: { a: '1' },
    };
    const formEl = { querySelectorAll: () => [{ dataset: { cfgKey: 'a', cfgType: 'number' }, value: '2', classList: { remove() {}, add() {} } }] };
    const apiMock = vi.fn(async () => ({ ok: true, applied: true, values: { a: 2 } }));
    const fn = buildSaveCoreConfigForm({
      coreState,
      $: (sel: string) => (sel === '#core-config-status' ? statusEl : sel === '#core-config-form' ? formEl : { textContent: '', disabled: false } as unknown),
      api: apiMock,
      cfgFieldRawValue: (c: { value: string }) => c.value,
      toast: vi.fn(),
    });
    await fn();
    expect(statusEl.innerHTML).toContain('viz-ok-box');
    expect(statusEl.innerHTML).toContain('已保存并应用到运行实例');
  });

  it('运行时行为：HTTP 非 2xx / ok:false / fetch 抛错时显示红色错误且透传后端 errors，不伪装成功', async () => {
    for (const thrown of [
      Object.assign(new Error('请求失败 (400)'), { status: 400, data: { ok: false, applied: false, errors: ['未知配置项: a'] } }),
      new Error('网络连接中断'),
    ]) {
      const statusEl = { innerHTML: '' };
      const coreState = {
        configFormCoreId: 'chat',
        selectedId: 'chat',
        configs: [{ coreId: 'chat', values: { a: 1 } }],
        configInitialRaw: { a: '1' },
      };
      const formEl = { querySelectorAll: () => [{ dataset: { cfgKey: 'a', cfgType: 'number' }, value: '2', classList: { remove() {}, add() {} } }] };
      const apiMock = vi.fn(async () => { throw thrown; });
      const fn = buildSaveCoreConfigForm({
        coreState,
        $: (sel: string) => (sel === '#core-config-status' ? statusEl : sel === '#core-config-form' ? formEl : { textContent: '', disabled: false } as unknown),
        api: apiMock,
        cfgFieldRawValue: (c: { value: string }) => c.value,
        toast: vi.fn(),
      });
      await fn();
      expect(statusEl.innerHTML).toContain('viz-error');
      expect(statusEl.innerHTML).not.toContain('viz-ok-box');
      expect(statusEl.innerHTML).not.toContain('已实时生效');
      if (thrown.data) expect(statusEl.innerHTML).toContain('未知配置项: a');
    }
  });

  it('api() 在 HTTP 非 2xx / ok:false 时把 errors 写进 message 并挂载 err.data', async () => {
    const fn = new Function('fetch', `return (${extractFunction('api')});`);
    const fakeFetch = vi.fn(async () => ({
      ok: false,
      status: 400,
      text: async () => JSON.stringify({ ok: false, applied: false, errors: ['字段 x 超出范围'] }),
    }));
    const apiFn = fn(fakeFetch);
    await expect(apiFn('/v1/cores/config/chat', 'POST', { patch: { x: 99 } })).rejects.toMatchObject({
      status: 400,
      data: { ok: false, applied: false, errors: ['字段 x 超出范围'] },
    });
  });

  it('场景徽标行为：只有 succeeded + autonomous_full 为纯绿；partial/paused_input_required/failed 即使 bridgeMode=autonomous_full 也优先显示真实 status 与琥珀提示', () => {
    const render = buildRenderBridgeResultHtml();
    const fullOk = render({ bridgeMode: 'autonomous_full', status: 'succeeded', steps: [] }, null);
    expect(fullOk).toContain('bridge-result-banner ok');
    expect(fullOk).toContain('全链路真实自主桥接完成');

    for (const [status, text] of [['partial', '部分完成'], ['paused_input_required', '等待审批'], ['failed', '执行未完成']] as const) {
      const html = render({ bridgeMode: 'autonomous_full', status, steps: [] }, null);
      expect(html).not.toContain('bridge-result-banner ok');
      expect(html).not.toContain('全链路真实自主桥接完成');
      expect(html).toContain('bridge-result-banner warn');
      expect(html).toContain('琥珀色提示');
      expect(html).toContain(`status=${status}`);
      expect(html).toContain(text);
    }
  });
});
