import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { computeMatrixAcceptance } from '../packages/runtime/src/matrix-acceptance.js';
import { NodeRuntime } from '../packages/runtime/src/node-runtime.js';

describe('Matrix 12-item acceptance coverage (honest separation from bridgeMode)', () => {
  const baseInput = {
    scenarioId: 5,
    status: 'succeeded',
    bridgeMode: 'autonomous_full',
    runId: 'sbr_test1',
    stepsTrace: [{ status: 'succeeded', capabilityId: 'compute.code.exec', outputSummary: 'verified=true' }],
    resultObjectRef: 'pig://scenario-runs/obj1@1',
    missingParams: [],
    mockUsed: [],
    nonFullReasons: [],
    policyAuditCount: 3,
  };

  it('never marks matrixReady=true on single-env autonomous_full without offline/recovery fault-injection evidence', () => {
    const r = computeMatrixAcceptance(baseInput);
    expect(r.totalItems).toBe(12);
    expect(r.items.length).toBe(12);
    expect(r.matrixReady).toBe(false);
    expect(r.items.find(i => i.key === 'executionChain')?.status).toBe('verified');
    expect(r.items.find(i => i.key === 'offlineDegradation')?.status).toBe('unverified');
    expect(r.items.find(i => i.key === 'recovery')?.status).toBe('unverified');
  });

  it('marks connector missing_external when external params missing and reports missing 4-tuple evidence', () => {
    const r = computeMatrixAcceptance({ ...baseInput, missingParams: ['treehole_token'], resultObjectRef: undefined, policyAuditCount: 0 });
    expect(r.items.find(i => i.key === 'connector')?.status).toBe('missing_external');
    expect(r.evidenceComplete).toBe(false);
    expect(r.missingEvidence.length).toBeGreaterThanOrEqual(2);
    expect(r.items.find(i => i.key === 'verifiableCriteria')?.status).not.toBe('verified');
  });

  it('end-to-end scenario 5 returns matrixAcceptance and still runs code under networkPolicy=deny', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-matrix-acc-'));
    const rt = new NodeRuntime({ dataDir: dir });
    try {
      await rt.start();
      const sb = (rt as any).scenarioBridge;
      expect(sb).toBeTruthy();
      const r = await sb.executeBridge(5, {}, { autoEnsurePlugins: false });
      expect(r.matrixAcceptance).toBeTruthy();
      expect(r.matrixAcceptance.totalItems).toBe(12);
      expect(typeof r.matrixAcceptance.matrixReady).toBe('boolean');
      expect(r.status).toBe('succeeded');
    } finally {
      await rt.stop();
      try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }); } catch { /* ignore */ }
    }
  }, 60_000);
});
