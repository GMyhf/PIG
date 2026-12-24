#!/usr/bin/env node
/**
 * PIG 全量验证脚本：编译全部 workspace 包 -> 运行 Vitest 全量测试 -> 汇总报告到 docs/impl/verification-report.json
 */
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const root = process.cwd();
const startedAt = new Date().toISOString();
const t0 = Date.now();

function run(cmd, args, opts = {}) {
  const isPnpm = cmd === 'pnpm' || cmd === 'pnpm.cmd';
  const r = spawnSync(isPnpm ? 'pnpm' : cmd, args, { cwd: root, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, shell: isPnpm ? true : false, ...opts });
  return { code: r.status ?? -1, stdout: r.stdout ?? '', stderr: r.stderr ?? '', error: r.error?.message };
}

const report = { startedAt, node: process.version };

// 1. Build all workspace packages in dependency order
console.log('=== [1/3] pnpm -r --sort build ===');
const pnpmCmd = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm';
const build = run('pnpm', ['-r', '--sort', 'build']);
const typecheck = run('pnpm', ['-r', '--sort', 'typecheck']);
report.typecheck = { code: typecheck.code, tail: (typecheck.stdout + typecheck.stderr).split('\n').slice(-25).join('\n') };
console.log('typecheck exit:', typecheck.code);
report.build = { code: build.code, tail: (build.stdout + build.stderr).split('\n').slice(-40).join('\n') };
console.log(report.build.code === 0 ? 'BUILD OK' : `BUILD FAILED (${build.code})\n${report.build.tail}`);

// 2. Run vitest full suite
console.log('=== [2/3] vitest run ===');
const vitestBin = path.join(root, 'node_modules', 'vitest', 'vitest.mjs');
const test = run(process.execPath, [vitestBin, 'run', '--reporter=verbose']);
const testOut = test.stdout + test.stderr;
fs.writeFileSync(path.join(root, 'docs/impl/last-vitest-output.txt'), testOut, 'utf8');
const passMatch = testOut.match(/Tests\s+(\d+)\s+passed/);
const failMatch = testOut.match(/Tests\s+(?:(\d+)\s+failed\s*\|\s*)?(\d+)\s+passed|Tests\s+(\d+)\s+failed/);
const filesFail = (testOut.match(/FAIL\s+/g) || []).length;
report.tests = {
  code: test.code,
  passed: passMatch ? Number(passMatch[1]) : null,
  failedFiles: filesFail,
  failedLines: testOut.split('\n').filter(l => l.includes('FAIL ') || l.includes('✗') || l.includes('×')).slice(0, 80),
};
console.log(`TESTS exit=${test.code}, passed=${report.tests.passed}, failedFileMarkers=${filesFail}`);

// 3. Optional built CLI smoke check
const cliDist = path.join(root, 'apps/cli/dist/cli.js');
if (fs.existsSync(cliDist)) {
  console.log('=== [3/3] CLI smoke check ===');
  const tmpDir = fs.mkdtempSync(path.join(process.env.TEMP || root, 'pig-verify-cli-'));
  const init = run(process.execPath, [cliDist, 'init', '--dir', tmpDir]);
  report.cli = { initCode: init.code, initTail: init.stdout.split('\n').slice(-8).join('\n') };
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
}

report.finishedAt = new Date().toISOString();
report.durationSec = Math.round((Date.now() - t0) / 1000);
report.ok = report.build.code === 0 && report.tests.code === 0;
fs.writeFileSync(path.join(root, 'docs/impl/verification-report.json'), JSON.stringify(report, null, 2), 'utf8');
console.log(`Verification finished in ${report.durationSec}s, ok=${report.ok}. Report: docs/impl/verification-report.json`);
process.exit(report.ok ? 0 : 1);
