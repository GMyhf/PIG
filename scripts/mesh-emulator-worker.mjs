#!/usr/bin/env node
/**
 * 模拟器节点独立进程 Worker：加载真实 NodeRuntime，暴露模拟器遥测与高危同步能力、HTTP + L2 服务，
 * 并提供一个临时本地管理端口用于测试签发“执行端” Once 票（演示跨机 Once 票在执行端核销）。
 * 父进程退出（IPC disconnect）或收到 shutdown 指令时自动干净退出。
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { NodeRuntime } from '../packages/runtime/dist/node-runtime.js';

const dataDir = process.argv[2];
const portOpt = Number(process.argv[3] || 0);
if (!dataDir) { console.error('missing dataDir'); process.exit(1); }

const rt = new NodeRuntime({ dataDir, nodeId: 'node_emulator_device' });
await rt.start();

rt.capabilities.register({
  capabilityId: 'emu.telemetry', nodeId: 'node_emulator_device', riskClass: 'read_only',
  handler: async () => ({ batteryPercent: 86, device: 'Sim-Android-Emulator', pid: process.pid }),
});
rt.capabilities.register({
  capabilityId: 'emu.l2probe', nodeId: 'node_emulator_device', riskClass: 'read_only',
  handler: async () => ({ l2Ok: true, batteryPercent: 86, pid: process.pid }),
});
rt.capabilities.register({
  capabilityId: 'emu.cloudSync', nodeId: 'node_emulator_device', riskClass: 'irreversible',
  handler: async (input) => {
    const f = path.join(dataDir, 'effects.log');
    fs.appendFileSync(f, JSON.stringify(input) + '\n');
    return { synced: true, pid: process.pid };
  },
});

const l2 = await rt.startL2RpcServer(0, '127.0.0.1');
const h = portOpt ? await rt.startHttpServer(portOpt, '127.0.0.1') : await rt.startHttpServer(0, '127.0.0.1');

// Tiny loopback-only admin helper for issuing permits on THIS executing node (for cross-node Once permit verification)
const adminSrv = http.createServer((req, res) => {
  let b = '';
  req.on('data', d => { b += d; });
  req.on('end', () => {
    try {
      const o = JSON.parse(b || '{}');
      const p = rt.policy.issuePermit(o);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ permitId: p.permitId }));
    } catch (e) {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: String(e?.message || e) }));
    }
  });
});
await new Promise(resolve => adminSrv.listen(0, '127.0.0.1', () => resolve()));

async function cleanExit() {
  try { adminSrv.close(); } catch { /* ignore */ }
  try { await rt.stop(); } catch { /* ignore */ }
  process.exit(0);
}
process.on('message', m => { if (m && m.type === 'shutdown') cleanExit(); });
process.on('disconnect', () => { cleanExit(); });
process.on('SIGTERM', () => { cleanExit(); });

if (process.send) {
  process.send({ type: 'ready', httpPort: h.port, l2Port: l2.port, adminPort: adminSrv.address().port, pid: process.pid });
}
