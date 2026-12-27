import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { runCli } from '../apps/cli/src/cli.js';

describe('CLI agents command', () => {
  it('lists external agents via local runtime and validates missing prompt', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-cli-agents-'));
    const out: string[] = [];
    const err: string[] = [];
    const code = await runCli(['agents', 'list', '--dir', dir], {
      stdout: (s) => out.push(s),
      stderr: (s) => err.push(s),
    });
    expect(code).toBe(0);
    const parsed = JSON.parse(out.join(''));
    expect(parsed.ok).toBe(true);
    expect(Array.isArray(parsed.result.agents)).toBe(true);
    expect(parsed.result.agents.some((a: any) => a.id === 'dsh')).toBe(true);

    const code2 = await runCli(['agents', 'run', '--dir', dir], { stdout: () => {}, stderr: (s) => err.push(s) });
    expect(code2).toBe(1);

    await new Promise(r => setTimeout(r, 300));
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }); } catch { /* ignore */ }
  }, 60_000);
});
