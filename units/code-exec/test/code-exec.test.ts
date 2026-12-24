import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CodeExecUnit, createUnit, operations } from '../src/index.js';

describe('@pig/unit-code-exec', () => {
  const unit = new CodeExecUnit();

  it('exposes ComputeUnitSpec metadata and factory/operations exports', async () => {
    expect(unit.unitId).toBe('@pig/unit-code-exec');
    expect(unit.capabilityId).toBe('compute.code.exec');
    expect(unit.computeProfile).toEqual({ cpuThreadsDefault: 1, estimatedRamMb: 256, loadWattsHint: 15 });
    const viaFactory = createUnit();
    const out = await viaFactory.run({ language: 'node', code: 'console.log(6 * 7)' });
    expect(out.ok).toBe(true);
    expect(out.stdout).toContain('42');

    const viaOps = await operations.exec({ language: 'node', code: 'console.log(40 + 2)' });
    expect(viaOps.stdout).toContain('42');
  });

  it('runs node code with stdout capture and cleans sandbox directory', async () => {
    const res = await unit.run({ language: 'node', code: 'console.log(1+1)' });
    expect(res.ok).toBe(true);
    expect(res.exitCode).toBe(0);
    expect(res.timedOut).toBe(false);
    expect(res.stdout).toContain('2');
    expect(res.sandboxDir).toBe('cleaned');
    expect(res.durationMs).toBeGreaterThanOrEqual(0);
  });

  it('supports scriptPath input', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-code-exec-fixture-'));
    try {
      const script = path.join(dir, 'hello.mjs');
      fs.writeFileSync(script, 'console.log("from-file", 123)', 'utf8');
      const res = await unit.run({ language: 'node', scriptPath: script });
      expect(res.ok).toBe(true);
      expect(res.stdout).toContain('from-file 123');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('kills infinite loop on timeout and returns timedOut: true', async () => {
    const start = Date.now();
    const res = await unit.run({
      language: 'node',
      code: 'while (true) {}',
      timeoutMs: 500,
    });
    expect(res.ok).toBe(false);
    expect(res.timedOut).toBe(true);
    expect(res.exitCode).toBeNull();
    expect(Date.now() - start).toBeLessThan(10_000);
    expect(res.sandboxDir).toBe('cleaned');
  });

  it('returns non-zero exit code and stderr truthfully', async () => {
    const res = await unit.run({
      language: 'node',
      code: 'console.error("boom-stderr"); process.exit(7);',
    });
    expect(res.ok).toBe(false);
    expect(res.exitCode).toBe(7);
    expect(res.timedOut).toBe(false);
    expect(res.stderr).toContain('boom-stderr');
  });

  it('does not inherit host secret env vars, passes explicit input.env only', async () => {
    process.env.PIG_TEST_HOST_SECRET = 'secret123';
    try {
      const res = await unit.run({
        language: 'node',
        code: 'console.log("secret=" + String(process.env.PIG_TEST_HOST_SECRET)); console.log("explicit=" + String(process.env.PIG_EXPLICIT_VAR));',
        env: { PIG_EXPLICIT_VAR: 'explicit-ok' },
      });
      expect(res.ok).toBe(true);
      expect(res.stdout).not.toContain('secret123');
      expect(res.stdout).toContain('secret=undefined');
      expect(res.stdout).toContain('explicit=explicit-ok');
    } finally {
      delete process.env.PIG_TEST_HOST_SECRET;
    }
  });

  it('truncates oversized stdout/stderr and marks truncated', async () => {
    const res = await unit.run({
      language: 'node',
      code: 'process.stdout.write("x".repeat(10000));',
      maxOutputBytes: 100,
    });
    expect(res.ok).toBe(true);
    expect(res.truncated).toBe(true);
    expect(res.stdoutTruncated).toBe(true);
    expect(Buffer.byteLength(res.stdout, 'utf8')).toBeLessThanOrEqual(100);
  });

  it('validates input schema (code xor scriptPath, timeout upper bound)', () => {
    expect(() => unit.validateInput({ language: 'node' })).toThrow();
    expect(() =>
      unit.validateInput({ language: 'node', code: '1', scriptPath: '/tmp/x.mjs' }),
    ).toThrow();
    expect(() => unit.validateInput({ language: 'node', code: '1', timeoutMs: 999_999 })).toThrow();
  });

  it('handles abort signal without hanging', async () => {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 300);
    try {
      const res = await unit.run({ language: 'node', code: 'setTimeout(() => {}, 60000)' }, { signal: ac.signal });
      expect(res.ok).toBe(false);
      expect(res.cancelled).toBe(true);
    } finally {
      clearTimeout(timer);
    }
  });
});
