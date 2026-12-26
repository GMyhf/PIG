#!/usr/bin/env node
/**
 * 生成 PIG 绿色单文件发行包（自包含 Cedar WASM 资源、子进程宿主脚本，脱离源码仓库可直接运行）。
 * 输出：
 *   release/pig-green/                  （解压即用的绿色目录）
 *   release/pig-0.1.0-green-win-x64.zip （zip 发行包）
 * 自动验证：把 zip 解压到系统临时目录的全新陌生路径，脱离仓库执行 init / start --once-check / memory add/query / scenario 5。
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';

const root = process.cwd();
const releaseDir = path.join(root, 'release');
const greenDir = path.join(releaseDir, 'pig-green');
const zipPath = path.join(releaseDir, 'pig-0.1.0-green-win-x64.zip');

execFileSync(process.execPath, [path.join(root, 'scripts/bundle-cli.mjs')], { stdio: 'inherit', cwd: root });

fs.rmSync(greenDir, { recursive: true, force: true });
fs.mkdirSync(greenDir, { recursive: true });
fs.copyFileSync(path.join(root, 'dist-bundle/cli.mjs'), path.join(greenDir, 'cli.mjs'));
fs.copyFileSync(path.join(root, 'dist-bundle/unit-host-child.mjs'), path.join(greenDir, 'unit-host-child.mjs'));
fs.mkdirSync(path.join(greenDir, 'scripts/windows'), { recursive: true });
const psSrc = path.join(root, 'scripts/windows/start-pig-desktop.ps1');
if (fs.existsSync(psSrc)) fs.copyFileSync(psSrc, path.join(greenDir, 'scripts/windows/start-pig-desktop.ps1'));
// Bundle native Python 3D desktop pet runtime + published quadruped a_fold frames so desktop pet works out of the zip
for (const pyName of ['desktop-pet-minimal.py', 'pig3d_player.py', 'pigbot_rig.py', 'pigbot_face.py']) {
  const src = path.join(root, 'scripts/windows', pyName);
  if (fs.existsSync(src)) fs.copyFileSync(src, path.join(greenDir, 'scripts/windows', pyName));
}
{
  const setsToBundle = ['a', 'b'].flatMap(sk => [`${sk}_fold`, `${sk}_fold_az50`, `${sk}_fold_az90`, `${sk}_fold_az135`, `${sk}_fold_az175`, `${sk}_fold_turn`]);
  for (const setName of setsToBundle) {
  const srcSet = path.join(root, 'design/assets/pig3d/frames', setName);
  const dstSet = path.join(greenDir, 'design/assets/pig3d/frames', setName);
  fs.mkdirSync(dstSet, { recursive: true });
  for (const entry of fs.readdirSync(srcSet)) {
    const sfp = path.join(srcSet, entry);
    if (fs.statSync(sfp).isDirectory()) {
      fs.cpSync(sfp, path.join(dstSet, entry), { recursive: true });
    } else if (entry === 'frames_meta.json' || entry === 'meta.json' || entry === 'ready.txt') {
      fs.copyFileSync(sfp, path.join(dstSet, entry));
    }
  }
  }
}
const cutSrc = path.join(root, 'design/assets/pigbot-v2/cut');
if (fs.existsSync(cutSrc)) fs.cpSync(cutSrc, path.join(greenDir, 'design/assets/pigbot-v2/cut'), { recursive: true });
fs.writeFileSync(path.join(greenDir, 'start-desktop.cmd'), [
  '@echo off',
  'chcp 65001 >nul',
  'powershell.exe -NoProfile -ExecutionPolicy Bypass -File ' + String.fromCharCode(34) + '%~dp0scripts' + String.fromCharCode(92) + 'windows' + String.fromCharCode(92) + 'start-pig-desktop.ps1' + String.fromCharCode(34) + ' %*',
  '',
].join(String.fromCharCode(13, 10)), 'utf8');

// Copy real cedar-wasm package folder (bundle-externalized WASM engine)
const cedarSrc = fs.realpathSync(path.join(root, 'node_modules/@cedar-policy/cedar-wasm'));
const cedarDst = path.join(greenDir, 'node_modules/@cedar-policy/cedar-wasm');
fs.cpSync(cedarSrc, cedarDst, { recursive: true, dereference: true });

fs.writeFileSync(path.join(greenDir, 'start-pig.cmd'), [
  '@echo off',
  'chcp 65001 >nul',
  'set "DIR=%~dp0"',
  'set "DATA_DIR=%DIR%data"',
  'set /a PORT=17890',
  'if "%~1"=="" goto run',
  'set "PORT=%~1"',
  ':run',
  'echo Starting PIG Node Runtime at http://127.0.0.1:%PORT% (data: %DATA_DIR%)',
  'node "%DIR%cli.mjs" start --dir "%DATA_DIR%" --port %PORT%',
  'pause',
  ''].join('\r\n'), 'utf8');

fs.writeFileSync(path.join(greenDir, 'README-快速开始.md'), `# PIG 绿色便携版（非视觉核心 Runtime）

## 运行前提
- 仅需系统已安装 **Node.js >= 24.0.0**（包含内置 node:sqlite、FTS5、argon2）。无需 pnpm，无需源码仓库。

## 快速启动
双击 \`start-pig.cmd\`，或在终端执行：
\`\`\`bash
node cli.mjs init --dir ./data
node cli.mjs start --dir ./data --port 17890
\`\`\`
启动后健康检查：\`curl http://127.0.0.1:17890/health\`。

## 内置图形界面（本包已内嵌，离线可用）
- **总控制台**：浏览器打开 http://127.0.0.1:17890/console （总览、对话与任务、审批中心、记忆库、自动化日程）
- **系统设置**：http://127.0.0.1:17890/settings （外部模型 Provider 与 Vault 凭据、垂类模型下载、急停与隐私、主题字号与猪球皮肤）
- **悬浮球 Pet 页**：http://127.0.0.1:17890/pet （双皮肤猪球：默认机械猪球、可切白团子小猪；弹窗审批、气泡与快捷指令）
- 也可双击本目录 \`start-desktop.cmd\` 一键拉起后端并同时打开控制台和无边框悬浮球小窗。

## 常用命令
- 添加外部大模型（Key 加密存入 Vault，配置只存 credentialRef）：
  \`node cli.mjs provider add --dir ./data --type openai-compatible --base-url <OpenAI兼容URL> --model <模型名> --api-key <你的Key>\`
- 记忆读写：
  \`node cli.mjs memory add --dir ./data --body "喜欢冷原子物理"\`
  \`node cli.mjs memory query --dir ./data --q "冷原子"\`
- 跑 15 个端到端场景演示：
  \`node cli.mjs demo\`
- 离线 9 项预检：
  \`node cli.mjs preflight --dir ./data\`

## 边界提醒（ADR-0040）
本包不内置任何本地通用 LLM。未配置可用外部模型时，依赖 LLM 的任务会如实挂起（paused_checkpoint）等待恢复；本地检索、纯脚本计算与预检照常离线运行。
`, 'utf8');

// Create zip via PowerShell Compress-Archive (preserves node_modules folder layout)
if (fs.existsSync(zipPath)) fs.rmSync(zipPath);
execFileSync('powershell.exe', [
  '-NoProfile', '-NonInteractive', '-Command',
  `Compress-Archive -LiteralPath '${greenDir.replace(/'/g, "''")}' -DestinationPath '${zipPath.replace(/'/g, "''")}' -Force`,
], { stdio: 'inherit' });

const zipSha256 = crypto.createHash('sha256').update(fs.readFileSync(zipPath)).digest('hex');
const zipSizeBytes = fs.statSync(zipPath).size;

// Verify extracted zip in a brand-new temp folder outside repo
const verifyTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-zip-verify-'));
let smokeResults = [];
let ok = true;
try {
  execFileSync('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-Command',
    `Expand-Archive -LiteralPath '${zipPath.replace(/'/g, "''")}' -DestinationPath '${verifyTmp.replace(/'/g, "''")}' -Force`,
  ], { stdio: 'inherit' });
  const extractedCli = path.join(verifyTmp, 'pig-green', 'cli.mjs');
  const runCwd = path.join(verifyTmp, 'cwd-outside');
  fs.mkdirSync(runCwd);
  const dataDir = path.join(verifyTmp, 'test-data');
  for (const args of [
    ['init', '--dir', dataDir],
    ['start', '--dir', dataDir, '--once-check'],
    ['memory', 'add', '--dir', dataDir, '--body', '绿色发行包离线验证冷原子记忆'],
    ['memory', 'query', '--dir', dataDir, '--q', '冷原子'],
    ['scenario', '5'],
  ]) {
    const r = spawnSync(process.execPath, [extractedCli, ...args], { cwd: runCwd, encoding: 'utf8', timeout: 120_000 });
    smokeResults.push({ cmd: args.join(' '), code: r.status, ok: r.status === 0, preview: (r.stdout || r.stderr).slice(0, 240) });
    if (r.status !== 0) ok = false;
  }
  // Verify embedded /model 3D viewer HTTP endpoint from the extracted green zip in a clean directory
  const net = await import('node:net');
  const port = await new Promise((resolve) => {
    const probe = net.createServer();
    probe.listen(0, '127.0.0.1', () => { const pt = probe.address().port; probe.close(() => resolve(pt)); });
  });
  const srv = (await import('node:child_process')).spawn(process.execPath, [extractedCli, 'start', '--dir', path.join(verifyTmp, 'viewer-data'), '--port', String(port)], { cwd: runCwd, stdio: ['ignore', 'pipe', 'pipe'] });
  try {
    let viewerOk = false;
    for (let i = 0; i < 80; i++) {
      await new Promise(r => setTimeout(r, 250));
      try {
        const r = await fetch(`http://127.0.0.1:${port}/model`);
        if (r.status === 200) {
          const t = await r.text();
          viewerOk = t.toLowerCase().includes('<!doctype html>') && t.length > 1000000 && !t.includes('__PAYLOAD__');
          break;
        }
      } catch { /* retry */ }
    }
    smokeResults.push({ cmd: 'http GET /model (embedded quadruped viewer)', code: viewerOk ? 0 : 1, ok: viewerOk, preview: viewerOk ? '200 OK embedded viewer served from green zip' : 'viewer check failed' });
    if (!viewerOk) ok = false;
  } finally {
    try { srv.kill('SIGKILL'); } catch { /* ignore */ }
  }
} finally {
  try { fs.rmSync(verifyTmp, { recursive: true, force: true }); } catch { /* ignore */ }
}

const summary = {
  generatedAt: new Date().toISOString(),
  greenDir: path.relative(root, greenDir),
  zipPath: path.relative(root, zipPath),
  zipSizeBytes,
  zipSizeMB: Math.round((zipSizeBytes / 1048576) * 100) / 100,
  zipSha256,
  isolatedZipSmokeOk: ok,
  smokeResults: smokeResults.map(s => ({ cmd: s.cmd, code: s.code, ok: s.ok })),
};
fs.writeFileSync(path.join(root, 'docs/impl/release-package-report.json'), JSON.stringify(summary, null, 2) + '\n', 'utf8');
console.log(JSON.stringify(summary, null, 2));
process.exit(ok ? 0 : 1);
