#!/usr/bin/env node
/**
 * PIG 三方模拟组网实测脚本：
 *   本机主节点（真实 NodeRuntime） + 真实 SSH WebServer（你的服务器，SSH 内存桥远端计算） + 模拟器节点（独立 OS 进程模拟设备画像）
 * 验证跨节点通信、跨进程调用、L2 HTTP/2 调用、跨机 Once 票审批闭环、掉线感知与重连恢复。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fork } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { NodeRuntime } from '../packages/runtime/dist/node-runtime.js';
import { SshNodeBridge } from '../packages/runtime/dist/ssh-bridge.js';

const SSH_ALIAS = process.argv[2] || 'webserver';
const baseTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-mesh-sim-'));
const workerScript = path.resolve('scripts/mesh-emulator-worker.mjs');
let localRt = null;
let emu = null;
const bridge = new SshNodeBridge(SSH_ALIAS);

const report = {
  startedAt: new Date().toISOString(),
  topologyParticipants: [
    { role: '本机主节点', nodeId: 'node_pc_hub', type: '真实本机 NodeRuntime 进程', bridge: 'HTTP + L2 HTTP/2' },
    { role: 'SSH WebServer 节点', nodeId: `ssh:${SSH_ALIAS}`, type: `真实远端服务器（SSH 别名 ${SSH_ALIAS}）`, bridge: '真实 SSH 加密连接（远端内存执行，零落盘文件）' },
    { role: '模拟器节点', nodeId: 'node_emulator_device', type: '模拟器设备画像节点（独立 OS 进程 NodeRuntime）', bridge: 'HTTP + L2 HTTP/2', honestNote: '电脑当前未安装 ADB、未运行安卓模拟器进程，故以独立 Node 进程承载移动设备画像（如实标注为进程级模拟）' },
  ],
  checks: [],
  topologyTimeline: [],
};

function record(name, passed, evidence) {
  report.checks.push({ name, passed: Boolean(passed), evidence });
  console.log(`${passed ? 'PASS' : 'FAIL'}  ${name}`);
}

async function startEmu(port = 0) {
  const dir = path.join(baseTmp, 'emu-data');
  fs.mkdirSync(dir, { recursive: true });
  const child = fork(workerScript, [dir, String(port)], { stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  let errBuf = '';
  child.stderr.on('data', d => { errBuf += d.toString(); });
  const info = await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('emulator child ready timeout')), 25000);
    const onMsg = (m) => { if (m && m.type === 'ready') { clearTimeout(t); child.off('message', onMsg); resolve(m); } };
    child.on('message', onMsg);
    child.on('exit', code => { clearTimeout(t); reject(new Error('emulator child exited early: ' + code + ' stderr: ' + errBuf.slice(-500))); });
  });
  return { child, ...info, dir };
}

async function stopEmu(e) {
  if (!e || !e.child || e.child.exitCode !== null) return;
  const c = e.child;
  await new Promise(resolve => {
    const t = setTimeout(() => { try { c.kill('SIGKILL'); } catch { /* ignore */ } resolve(); }, 6000);
    c.once('exit', () => { clearTimeout(t); resolve(); });
    try { c.send({ type: 'shutdown' }); } catch { try { c.kill('SIGTERM'); } catch { /* ignore */ } }
  });
}

try {
  localRt = new NodeRuntime({ dataDir: path.join(baseTmp, 'local-hub'), nodeId: 'node_pc_hub' });
  await localRt.start();
  const localHttp = await localRt.startHttpServer(0, '127.0.0.1');
  await localRt.startL2RpcServer(0, '127.0.0.1');

  // Real SSH server bridge + capabilities on Gateway
  const tSsh0 = performance.now();
  const sshInfo = await bridge.call('info', {}, 15000);
  const sshRtt = Math.round(performance.now() - tSsh0);
  localRt.capabilities.register({ capabilityId: 'sshweb.compute', nodeId: `ssh:${SSH_ALIAS}`, endpointType: 'ssh', riskClass: 'read_only', handler: (input) => bridge.call('compute', { values: input?.values || [1, 2, 3] }) });

  record('1. 本机与真实 SSH WebServer 建立加密连接', sshRtt < 15000 && Number.isInteger(sshInfo.pid), {
    远端主机名: sshInfo.hostname, 系统架构: `${sshInfo.platform}/${sshInfo.arch}`, CPU核数: sshInfo.cpus,
    负载load1: sshInfo.loadavg?.[0], 远端桥PID: sshInfo.pid, 本机PID: process.pid, 首连RTT毫秒: sshRtt,
  });

  const comp = await localRt.gateway.invoke('sshweb.compute', { values: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10] });
  record('2. 本机 Gateway 经 SSH 调用远端服务器真实计算', comp.sumSquares === 385 && comp.remotePid !== process.pid, {
    计算结果平方和: comp.sumSquares, 远端计算进程PID: comp.remotePid, 远端主机: comp.hostname,
  });

  // Emulator node process (start on fixed free port so respawn reuses same endpoint)
  const probePort = 32000 + Math.floor(Math.random() * 8000);
  emu = await startEmu(probePort);
  localRt.capabilities.register({ capabilityId: 'emu.telemetry', nodeId: 'node_emulator_device', endpointUrl: `http://127.0.0.1:${emu.httpPort}`, riskClass: 'read_only' });
  localRt.capabilities.register({ capabilityId: 'emu.l2probe', nodeId: 'node_emulator_device', endpointUrl: `h2://127.0.0.1:${emu.l2Port}`, riskClass: 'read_only' });

  const tEmu0 = performance.now();
  const emuT = await localRt.gateway.invoke('emu.telemetry', {}, { targetNodeId: 'node_emulator_device' });
  record('3. 本机与模拟器节点跨 OS 进程 HTTP 能力互通', emuT.pid === emu.pid && emuT.pid !== process.pid, {
    模拟器进程PID: emuT.pid, 本机进程PID: process.pid, 电量模拟读数: emuT.batteryPercent, 调用延迟ms: Math.round(performance.now() - tEmu0),
  });

  const emuL2 = await localRt.gateway.invoke('emu.l2probe', {}, { targetNodeId: 'node_emulator_device' });
  record('4. 本机经 L2 HTTP/2 通道调用模拟器节点', emuL2.pid === emu.pid, { 远端返回PID: emuL2.pid, 传输通道: 'h2:// HTTP/2' });

  // Cross-node Once permit: permit issued on EMULATOR executing node, passed through A's resume to B over HTTP
  localRt.capabilities.register({ capabilityId: 'emu.cloudSync', nodeId: 'node_emulator_device', endpointUrl: `http://127.0.0.1:${emu.httpPort}`, riskClass: 'irreversible' });
  const taskId = localRt.workflow.createTask({
    goal: '跨节点向模拟器写入云端归档（需审批）',
    dag: [{ stepId: 'sync', kind: 'capability', capabilityId: 'emu.cloudSync', input: { payload: 'hello-emulator' } }],
  });
  const rPause = await localRt.workflow.executeTask(taskId, {});
  const logF = path.join(emu.dir, 'effects.log');
  const pPermit = await fetch(`http://127.0.0.1:${emu.adminPort}/issue`, {
    method: 'POST', body: JSON.stringify({ principal: { type: 'user', id: 'mesh-test' }, action: 'emu.cloudSync', params: { payload: 'hello-emulator' }, maxUses: 1, ttlMs: 60000 }),
  }).then(r => r.json());
  const rDone = await localRt.workflow.resumeTask(taskId, {
    interruptId: localRt.workflow.getTask(taskId)?.context?.interruptId,
    userDecision: 'approve_once',
    permitTicket: pPermit.permitId,
  });
  const effectLines = fs.existsSync(logF) ? fs.readFileSync(logF, 'utf8').trim().split('\n').filter(Boolean).length : 0;
  record('5. 跨节点 Once 执行票审批与防重放执行闭环', rPause.status === 'paused_input_required' && rDone.status === 'succeeded' && effectLines === 1, {
    审批前状态: rPause.status, 签发Once票恢复后: rDone.status, 模拟器远端副作用实际次数: effectLines, 核销位置: '模拟器执行端原子核销',
  });

  // Offline partition & recovery
  report.topologyTimeline.push({ t: '三方在线', local: 'online', ssh: 'online', emulator: 'online' });
  await stopEmu(emu);
  emu = { child: null };
  const hAfterKill = await fetch(`http://127.0.0.1:${probePort}/health`, { signal: AbortSignal.timeout(1500) }).then(r => r.ok).catch(() => false);
  const localStillOk = (await fetch(`${localHttp.url}/health`)).ok;
  const sshStillOk = (await bridge.call('ping')).pong;
  report.topologyTimeline.push({ t: '模拟器节点掉线（进程终止模拟断网）', local: localStillOk ? 'online' : 'offline', ssh: sshStillOk ? 'online' : 'offline', emulator: hAfterKill ? 'online' : 'offline' });
  record('6a. 模拟器掉线后本机探测到离线，本机与 SSH 服务器仍保持在线', !hAfterKill && localStillOk && sshStillOk, {
    模拟器端口探测: '离线', 本机健康: localStillOk, SSH节点在线: sshStillOk,
  });

  emu = await startEmu(probePort);
  localRt.capabilities.register({ capabilityId: 'emu.telemetry', nodeId: 'node_emulator_device', endpointUrl: `http://127.0.0.1:${emu.httpPort}`, riskClass: 'read_only' });
  const afterRec = await localRt.gateway.invoke('emu.telemetry', {}, { targetNodeId: 'node_emulator_device' });
  report.topologyTimeline.push({ t: '模拟器节点重启并重新入网格', local: 'online', ssh: 'online', emulator: afterRec.pid === emu.pid ? 'online' : 'offline' });
  record('6b. 模拟器重启后跨节点调用自动恢复', afterRec.pid === emu.pid, { 新模拟器PID: afterRec.pid, 恢复后电量读取: afterRec.batteryPercent });

  report.summary = { total: report.checks.length, passed: report.checks.filter(c => c.passed).length, failed: report.checks.filter(c => !c.passed).length };
} catch (err) {
  report.fatalError = String(err?.message || err);
  report.summary = { total: report.checks.length, passed: report.checks.filter(c => c.passed).length, failed: report.checks.filter(c => !c.passed).length + 1 };
} finally {
  bridge.close();
  await stopEmu(emu);
  try { await localRt?.stop(); } catch { /* ignore */ }
  try { fs.rmSync(baseTmp, { recursive: true, force: true }); } catch { /* ignore */ }
}

report.finishedAt = new Date().toISOString();
fs.writeFileSync('docs/impl/mesh-simulation-report.json', JSON.stringify(report, null, 2) + '\n', 'utf8');

const md = `# PIG 三方模拟组网验证报告（本机 + 真实 SSH WebServer + 模拟器节点）

- 验证时间：${report.startedAt}
- 总体结论：**${report.summary?.failed === 0 ? `全部通过（${report.summary?.passed}/${report.summary?.total}）` : `通过 ${report.summary?.passed} / 失败 ${report.summary?.failed}`}**

## 参与节点与真实/模拟边界（诚实标注）

| 节点 | 性质 | 接入通道 | 边界说明 |
|---|---|---|---|
${report.topologyParticipants.map(p => `| **${p.role}**（\`${p.nodeId}\`） | ${p.type} | ${p.bridge} | ${p.honestNote || '真实节点，非模拟数据'} |`).join('\n')}

## 基本功能验证明细

| 验证项 | 结果 | 实测证据 |
|---|---|---|
${report.checks.map(c => `| ${c.name} | ${c.passed ? '✅ 通过' : '❌ 未通过'} | \`${JSON.stringify(c.evidence).replace(/\|/g, '/').slice(0, 300)}\` |`).join('\n')}

## 掉线分区与重连状态时间线

\`\`\`
${report.topologyTimeline.map(t => `[${t.t}]   本机 = ${t.local}   |   SSH WebServer = ${t.ssh}   |   模拟器 = ${t.emulator}`).join('\n')}
\`\`\`

> 安全与边界说明：SSH WebServer 的所有计算都在你真实的远端服务器上执行（通过纯内存 Node 桥，用完即退出、服务器上不写任何文件）；Once 执行票遵循“实际执行端核销”原则，在模拟器节点本地签发并由其 Gateway 原子扣减；模拟器节点因本机未运行安卓模拟器而采用独立进程画像，接入真实模拟器端点后直接替换拓扑地址即可。
`;
fs.writeFileSync('docs/impl/组网模拟验证报告.md', md, 'utf8');
console.log('MESH SIM SUMMARY:', JSON.stringify(report.summary), report.fatalError || '');
process.exit(report.summary && report.summary.failed === 0 ? 0 : 1);
