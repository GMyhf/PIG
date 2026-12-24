import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect } from 'vitest';
import { NodeRuntime } from '../packages/runtime/src/node-runtime.js';
import { runScenario, runAllScenarios } from '../packages/runtime/src/scenarios.js';

describe('PIG 端到端演示场景矩阵（1..15 连续编号）', () => {
  it('runAllScenarios({ keepOpen: true }) 跑完全部 15 个场景：0 failed，passed>=10，partial 均如实声明 externalParams', async () => {
    const summary = await runAllScenarios({ keepOpen: true });
    try {
      const lines = summary.reports.map((r) => {
        const evKeys = Object.keys(r.evidence ?? {}).slice(0, 6).join(', ');
        return `  #${String(r.scenarioId).padStart(2, '0')} [${r.status}] ${r.title} (${r.durationMs}ms) externalParams=[${r.externalParams.join(',')}] mocks=[${r.mockOrStubUsed.join(',')}] evidence{${evKeys}}${r.error ? ' ERROR=' + r.error : ''}`;
      });
      console.log(`\n================ PIG 15 场景执行汇总 ================\n${lines.join('\n')}\n总计: total=${summary.total} passed=${summary.passed} partial=${summary.partial} failed=${summary.failed}\n=====================================================\n`);

      if (summary.failed > 0) {
        console.error('失败场景详情：', JSON.stringify(summary.reports.filter((r) => r.status === 'failed'), null, 2));
      }

      expect(summary.total).toBe(15);
      expect(summary.reports.length).toBe(15);
      expect(summary.reports.map((r) => r.scenarioId)).toEqual(Array.from({ length: 15 }, (_, i) => i + 1));
      expect(summary.failed).toBe(0);
      expect(summary.passed + summary.partial).toBe(15);
      expect(summary.passed).toBeGreaterThanOrEqual(10);

      for (const r of summary.reports) {
        expect(typeof r.title).toBe('string');
        expect(r.title.length).toBeGreaterThan(0);
        expect(Array.isArray(r.externalParams)).toBe(true);
        expect(Array.isArray(r.mockOrStubUsed)).toBe(true);
        expect(typeof r.durationMs).toBe('number');
        expect(r.evidence && typeof r.evidence === 'object').toBe(true);
        expect(Object.keys(r.evidence).length).toBeGreaterThan(3);
        if (r.status === 'partial_external_param') {
          expect(r.externalParams.length).toBeGreaterThan(0);
          expect(r.mockOrStubUsed.length).toBeGreaterThan(0);
        } else {
          expect(r.externalParams).toEqual([]);
        }
      }

      // 关键证据字段抽查（确保不是空壳返回常量）
      const byId = new Map(summary.reports.map((r) => [r.scenarioId, r]));
      expect(byId.get(2)!.evidence.peLocationVerified).toBe('五四体育馆羽毛球馆');
      expect(byId.get(5)!.evidence.beforeStatus).toBe('paused_input_required');
      expect(byId.get(5)!.evidence.afterStatus).toBe('succeeded');
      expect(byId.get(5)!.evidence.replayRejected).toBe(true);
      expect(byId.get(5)!.evidence.interruptChunkReceived).toBe(true);
      expect(byId.get(6)!.evidence.cloudProviderRejected).toBe(true);
      expect(byId.get(6)!.evidence.cloudSnapshotLeakedRawTranscript).toBe(false);
      expect(byId.get(11)!.evidence.lanFailoverSucceeded).toBe(true);
      expect(byId.get(12)!.evidence.beforeStatus).toBe('paused_checkpoint');
      expect(byId.get(12)!.evidence.afterStatus).toBe('succeeded');
      expect(byId.get(12)!.evidence.deferredReason).toBe('no_available_model_provider');
      expect(byId.get(14)!.evidence.l2HotSwapped).toBe(true);
      expect(byId.get(14)!.evidence.permissionDigestChangedRequiresHuman).toBe(true);
      expect(byId.get(14)!.evidence.autoUpdateHold).toBe(true);
      expect(byId.get(15)!.evidence.chainValid).toBe(true);
      expect(byId.get(15)!.evidence.secretLeakFound).toBe(false);
      expect(byId.get(15)!.evidence.revokeBlockedWrite).toBe(true);
      expect(byId.get(15)!.evidence.panicBlockedWrite).toBe(true);
      expect(byId.get(15)!.evidence.recoveredAfterPanic).toBe(true);
    } finally {
      await summary._cleanup?.();
    }
  }, 120_000);

  it('外部 runtime 生命周期由调用方控制：runScenario 单跑场景不关闭 runtime，runAllScenarios 默认模式返回纯 JSON 并自清理', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-ext-runtime-sc-'));
    const rt = new NodeRuntime({ dataDir });
    await rt.start();
    try {
      const r2 = await runScenario(rt, 2);
      expect(r2.scenarioId).toBe(2);
      expect(r2.status).toBe('passed');
      expect(r2.error).toBeUndefined();
      // runtime 未被 runScenario 关闭，仍可继续服务
      const q = await rt.memory.query({ text: '羽毛球', limit: 3 });
      expect(Array.isArray(q)).toBe(true);
      // 越界编号如实返回 failed，不抛出中断
      const outOfRange = await runScenario(rt, 99);
      expect(outOfRange.status).toBe('failed');
      expect(outOfRange.error).toBeTruthy();
    } finally {
      await rt.stop();
    }
    try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch { /* ignore */ }

    // 默认模式（不传 runtime / keepOpen）：返回严格纯 JSON 汇总且已完成自建清理
    const defaultSummary = await runAllScenarios({ dir: fs.mkdtempSync(path.join(os.tmpdir(), 'pig-all-default-')) });
    const pureJson = JSON.parse(JSON.stringify(defaultSummary));
    expect(pureJson.total).toBe(15);
    expect(pureJson.reports.length).toBe(15);
    expect(pureJson.failed).toBe(0);
    expect(Object.prototype.propertyIsEnumerable.call(defaultSummary, '_cleanup')).toBe(false);
    expect(defaultSummary._cleanup).toBeUndefined();
  }, 120_000);
});
