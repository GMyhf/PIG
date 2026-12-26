/**
 * mesh-api.ts — 组网拓扑、SSH 远端桥节点、本机三节点模拟网格控制器、桌面 Connect 壁纸守护与浮窗历史持久化。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import http from 'node:http';
import { fork, spawn, type ChildProcess, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { PigException, toPigException } from '@pig/contract';
import { SshNodeBridge } from './ssh-bridge.js';

type RuntimeLike = Record<string, any>;

interface MeshState {
  customNodes: Array<Record<string, any>>;
  sshBridges: Map<string, SshNodeBridge>;
  demoActive: boolean;
  demoSkipSsh: boolean;
  emulatorChild: ChildProcess | null;
  emulatorPort: number | null;
  emulatorPid: number | null;
  sshDemoAlias: string;
  lastSnapshot: any;
  wallpaperProc: ChildProcess | null;
  wallpaperHeartbeatTimer: NodeJS.Timeout | null;
  wallpaperStateDir: string | null;
  exitHookBound: boolean;
}

const stateMap = new WeakMap<object, MeshState>();

function getState(rt: RuntimeLike): MeshState {
  let s = stateMap.get(rt);
  if (!s) {
    s = {
      customNodes: loadNodesFromDisk(rt),
      sshBridges: new Map(),
      demoActive: false,
      demoSkipSsh: false,
      emulatorChild: null,
      emulatorPort: null,
      emulatorPid: null,
      sshDemoAlias: 'webserver',
      lastSnapshot: null,
      wallpaperProc: null,
      wallpaperHeartbeatTimer: null,
      wallpaperStateDir: null,
      exitHookBound: false,
    };
    stateMap.set(rt, s);
    // Ensure child emulator node and wallpaper daemon are reaped when main runtime stops cleanly
    const origStop = typeof rt.stop === 'function' ? rt.stop.bind(rt) : null;
    if (origStop && !rt.__meshStopWrapped) {
      rt.__meshStopWrapped = true;
      rt.stop = async () => {
        await stopDemoMesh(rt).catch(() => {});
        await stopWallpaper(rt).catch(() => {});
        for (const b of s!.sshBridges.values()) b.close();
        s!.sshBridges.clear();
        return origStop();
      };
    }
  }
  return s;
}

function loadNodesFromDisk(rt: RuntimeLike): Array<Record<string, any>> {
  try {
    const p = path.join(rt.dataDir, 'mesh-nodes.json');
    if (fs.existsSync(p)) {
      const arr = JSON.parse(fs.readFileSync(p, 'utf8'));
      if (Array.isArray(arr)) return arr;
    }
  } catch { /* ignore */ }
  return [];
}

function saveNodesToDisk(rt: RuntimeLike, nodes: Array<Record<string, any>>): void {
  const p = path.join(rt.dataDir, 'mesh-nodes.json');
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p + '.tmp', JSON.stringify(nodes, null, 2), 'utf8');
  fs.renameSync(p + '.tmp', p);
}

async function readBody(req: http.IncomingMessage): Promise<Record<string, any>> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(Buffer.from(c as Uint8Array));
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  return raw ? JSON.parse(raw) : {};
}

function sendJson(res: http.ServerResponse, status: number, data: unknown): void {
  if (res.writableEnded || res.destroyed) return;
  res.statusCode = status;
  res.setHeader('content-type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(data));
}

async function getJson(urlStr: string, timeoutMs = 1800): Promise<{ ok: boolean; data?: any; latencyMs: number; status?: number }> {
  const t0 = performance.now();
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  timer.unref?.();
  try {
    const r = await fetch(urlStr, { signal: ac.signal });
    const data = await r.json().catch(() => null);
    return { ok: r.ok, data, latencyMs: Math.round(performance.now() - t0), status: r.status };
  } catch {
    return { ok: false, latencyMs: Math.round(performance.now() - t0) };
  } finally {
    clearTimeout(timer);
  }
}

function getLocalHttpBase(rt: RuntimeLike): string {
  const u = rt.httpUrl || (rt.httpPort ? `http://127.0.0.1:${rt.httpPort}` : '');
  return u ? String(u).replace(/\/+$/, '') : '';
}

export function getSshBridge(rt: RuntimeLike, alias: string): SshNodeBridge {
  const s = getState(rt);
  let b = s.sshBridges.get(alias);
  if (!b) {
    b = new SshNodeBridge(alias);
    s.sshBridges.set(alias, b);
  }
  return b;
}

/** 注册 SSH WebServer 节点为 PIG 网关可调用能力（统一权限与网关入口）。 */
export function ensureSshCapabilities(rt: RuntimeLike, alias: string): void {
  const infoCap = `ssh.${alias}.info`;
  const computeCap = `ssh.${alias}.compute`;
  const has = new Set(rt.capabilities.list().map((c: any) => c.capabilityId));
  const nodeIdTag = `ssh:${alias}`;
  try {
    if (!has.has(infoCap)) {
      rt.capabilities.register({
        capabilityId: infoCap,
        nodeId: nodeIdTag,
        endpointType: 'ssh',
        riskClass: 'read_only',
        description: `${alias} 服务器状态`,
        handler: async () => getSshBridge(rt, alias).call('info'),
      });
    }
    if (!has.has(computeCap)) {
      rt.capabilities.register({
        capabilityId: computeCap,
        nodeId: nodeIdTag,
        endpointType: 'ssh',
        riskClass: 'read_only',
        description: `${alias} 服务器远端计算`,
        handler: async (input: any) => getSshBridge(rt, alias).call('compute', { values: input?.values || [] }),
      });
    }
  } catch { /* ignore duplicate */ }
}

function writeEmulatorWorkerScript(rt: RuntimeLike): string {
  const dir = path.join(rt.dataDir, 'mesh-sim');
  fs.mkdirSync(dir, { recursive: true });
  const p = path.join(dir, 'emulator-node-worker.mjs');
  const siblingJs = fileURLToPath(new URL('./node-runtime.js', import.meta.url));
  const repoDist = path.resolve(process.cwd(), 'packages/runtime/dist/node-runtime.js');
  const runtimeDistUrl = pathToFileURL(fs.existsSync(siblingJs) ? siblingJs : repoDist).href;
  const code = [
    `import { NodeRuntime } from ${JSON.stringify(runtimeDistUrl)};`,
    "import fs from 'node:fs';",
    "import path from 'node:path';",
    'const dataDir = process.argv[2];',
    'const rt = new NodeRuntime({ dataDir, nodeId: "node_emulator_device", config: { labels: { kind: "emulator" } } });',
    'await rt.start();',
    'rt.capabilities.register({',
    '  capabilityId: "emulator.telemetry", nodeId: "node_emulator_device", riskClass: "read_only",',
    '  handler: async () => ({ deviceKind: "android-emulator-profile", modelName: "Simulated-Android-Node", batteryPercent: 86, pid: process.pid, sourceMode: "emulator-process-profile" }),',
    '});',
    'rt.capabilities.register({',
    '  capabilityId: "emulator.cloudSync", nodeId: "node_emulator_device", riskClass: "irreversible",',
    '  handler: async (input) => { const f = path.join(dataDir, "emu-effects.log"); fs.appendFileSync(f, JSON.stringify(input) + "\\n"); return { synced: true, pid: process.pid }; },',
    '});',
    'const srv = await rt.startHttpServer(0, "127.0.0.1");',
    'process.on("message", async (m) => { if (m && m.type === "shutdown") { try { await rt.stop(); } catch {} process.exit(0); } });',
    'process.on("disconnect", async () => { try { await rt.stop(); } catch {} process.exit(0); });',
    'process.on("SIGTERM", async () => { try { await rt.stop(); } catch {} process.exit(0); });',
    'process.send && process.send({ type: "ready", port: srv.port, pid: process.pid });',
  ].join('\n');
  fs.writeFileSync(p, code, 'utf8');
  return p;
}

async function startDemoMesh(rt: RuntimeLike, opts: Record<string, any> = {}): Promise<any> {
  const s = getState(rt);
  const sshAlias = String(opts.sshAlias || 'webserver');
  s.sshDemoAlias = sshAlias;
  s.demoSkipSsh = Boolean(opts.skipSsh);
  if (!s.demoSkipSsh) ensureSshCapabilities(rt, sshAlias);

  if (!s.emulatorChild || s.emulatorChild.exitCode !== null) {
    const scriptPath = writeEmulatorWorkerScript(rt);
    const emuDir = path.join(rt.dataDir, 'mesh-sim', 'emulator-data');
    fs.mkdirSync(emuDir, { recursive: true });
    const child = fork(scriptPath, [emuDir], { stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
    s.emulatorChild = child;
    s.demoActive = true;
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new PigException('PIG_TIMEOUT', '模拟器节点子进程启动超时')), 25_000);
      child.on('message', (m: any) => {
        if (m && m.type === 'ready') {
          clearTimeout(timer);
          s.emulatorPort = Number(m.port);
          s.emulatorPid = Number(m.pid);
          resolve();
        }
      });
      child.on('exit', () => { clearTimeout(timer); reject(new PigException('PIG_CAPABILITY_UNAVAILABLE', '模拟器节点启动即退出')); });
    });
  }
  s.demoActive = true;
  // Pre-connect SSH bridge to verify availability immediately
  let sshOk = false;
  let sshErr = '';
  if (!s.demoSkipSsh) {
    const bridge = getSshBridge(rt, sshAlias);
    try { await bridge.start(10_000); sshOk = true; } catch (e) { sshErr = String((e as Error)?.message || e); }
  }
  runtimeEmit(rt, 'mesh.changed', { action: 'demo_started', sshOk });
  const topo = await buildTopology(rt, true);
  return { ...topo, sshBridgeOk: sshOk, ...(sshOk ? {} : { sshBridgeError: sshErr }) };
}

async function stopDemoMesh(rt: RuntimeLike): Promise<void> {
  const s = getState(rt);
  s.demoActive = false;
  s.demoSkipSsh = false;
  const child = s.emulatorChild;
  s.emulatorChild = null;
  s.emulatorPort = null;
  s.emulatorPid = null;
  if (child && child.exitCode === null) {
    await new Promise<void>((resolve) => {
      const t = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* ignore */ } resolve(); }, 5000);
      child.once('exit', () => { clearTimeout(t); resolve(); });
      try { child.send({ type: 'shutdown' }); } catch { try { child.kill('SIGTERM'); } catch { /* ignore */ } }
    });
  }
  for (const b of s.sshBridges.values()) b.close();
  s.sshBridges.clear();
  runtimeEmit(rt, 'mesh.changed', { action: 'demo_stopped' });
}

async function buildTopology(rt: RuntimeLike, forceProbe = false): Promise<any> {
  const s = getState(rt);
  const nodes: Array<Record<string, any>> = [];
  const links: Array<Record<string, any>> = [];
  const localBase = getLocalHttpBase(rt);

  // 1. Local hub node
  nodes.push({
    nodeId: rt.nodeId,
    name: '本机主节点',
    kind: 'local',
    sourceType: 'real',
    connectionLabel: '本机运行',
    status: 'online',
    latencyMs: 0,
    isOwnedNode: true,
    pid: process.pid,
    endpoint: localBase || '本机内存',
    capabilitiesCount: rt.capabilities.list().length,
    detailText: `已注册 ${rt.capabilities.list().length} 项能力 · 进程号 ${process.pid}`,
  });

  // 2. SSH real webserver node (include when explicitly added or demo mesh active)
  void forceProbe;
  const customSsh = s.customNodes.filter(n => n.transport === 'ssh' || n.alias);
  const sshEntries = customSsh.length ? customSsh : (s.demoActive && !s.demoSkipSsh ? [{ nodeId: `ssh:${s.sshDemoAlias}`, name: `SSH · ${s.sshDemoAlias}`, alias: s.sshDemoAlias, isOwnedNode: true }] : []);
  for (const entry of sshEntries) {
    const alias = String(entry.alias || 'webserver');
    const bridge = getSshBridge(rt, alias);
    ensureSshCapabilities(rt, alias);
    const t0 = performance.now();
    try {
      const info = await bridge.call('info', {}, 10_000);
      const rtt = Math.round(performance.now() - t0);
      nodes.push({
        nodeId: entry.nodeId || `ssh:${alias}`,
        name: entry.name || `SSH · ${alias}`,
        kind: 'ssh-server',
        sourceType: 'real',
        connectionLabel: `真实服务器 · SSH 连接（${alias}）`,
        status: 'online',
        latencyMs: rtt,
        isOwnedNode: entry.isOwnedNode !== false,
        pid: info.pid,
        endpoint: `ssh://${alias}`,
        capabilitiesCount: 2,
        detailText: `远端 ${info.hostname}（${info.cpus} 核 CPU，负载 ${info.loadavg?.[0] ?? '—'}）· 远端进程号 ${info.pid}`,
      });
      links.push({ from: rt.nodeId, to: entry.nodeId || `ssh:${alias}`, status: 'online', latencyMs: rtt, transport: 'ssh' });
    } catch (e) {
      nodes.push({
        nodeId: entry.nodeId || `ssh:${alias}`,
        name: entry.name || `SSH · ${alias}`,
        kind: 'ssh-server',
        sourceType: 'real',
        connectionLabel: `真实服务器 · SSH 连接（${alias}）`,
        status: 'offline',
        latencyMs: null,
        isOwnedNode: entry.isOwnedNode !== false,
        endpoint: `ssh://${alias}`,
        detailText: '暂时连不上（检查网络或免密 SSH 密钥状态）',
      });
      links.push({ from: rt.nodeId, to: entry.nodeId || `ssh:${alias}`, status: 'offline', latencyMs: null, transport: 'ssh' });
    }
  }

  // 3. Emulator process node (demo mesh) — probe real HTTP /health
  if (s.demoActive && s.emulatorPort) {
    const ep = `http://127.0.0.1:${s.emulatorPort}`;
    const h = await getJson(`${ep}/health`, 2000);
    const online = h.ok && s.emulatorChild?.exitCode === null;
    nodes.push({
      nodeId: 'node_emulator_device',
      name: '模拟器节点',
      kind: 'emulator',
      sourceType: 'simulated',
      connectionLabel: '模拟设备节点（独立进程模拟器画像）',
      status: online ? 'online' : 'offline',
      latencyMs: online ? h.latencyMs : null,
      isOwnedNode: true,
      pid: s.emulatorPid,
      endpoint: ep,
      capabilitiesCount: online ? 2 : 0,
      detailText: online ? `独立设备进程 ${s.emulatorPid} · 模拟电量 86%` : '模拟器节点当前离线（可重启模拟网格）',
    });
    links.push({ from: rt.nodeId, to: 'node_emulator_device', status: online ? 'online' : 'offline', latencyMs: online ? h.latencyMs : null, transport: 'http' });
  }

  // 4. Custom persisted nodes (HTTP/L2) not already included
  for (const cn of s.customNodes) {
    if (cn.transport === 'ssh' || cn.alias) continue;
    const ep = String(cn.endpointUrl || `http://${cn.host || '127.0.0.1'}:${cn.port}`).replace(/\/+$/, '');
    let h = await getJson(`${ep}/health`, 5000);
    let usedEp = ep;
    let linkLabel = cn.transportLabel || 'USB / 主链路直连';
    if (!h.ok && cn.fallbackEndpointUrl) {
      const fb = String(cn.fallbackEndpointUrl).replace(/\/+$/, '');
      const h2 = await getJson(`${fb}/health`, 6000);
      if (h2.ok) {
        h = h2;
        usedEp = fb;
        linkLabel = cn.fallbackLabel || '备用网络回退链路';
      }
    }
    nodes.push({
      nodeId: cn.nodeId,
      name: cn.name || cn.nodeId,
      kind: cn.kind || 'peer',
      sourceType: 'real',
      connectionLabel: cn.kind === 'emulator' ? '模拟器端点' : (cn.fallbackEndpointUrl ? '双链路网格节点（USB + Tailscale）' : '网格节点'),
      status: h.ok ? 'online' : 'offline',
      latencyMs: h.ok ? h.latencyMs : null,
      isOwnedNode: Boolean(cn.isOwnedNode),
      endpoint: usedEp,
      detailText: h.ok ? `在线（${linkLabel}）· 延迟 ${h.latencyMs}ms` : '连接超时或节点离线',
    });
    links.push({ from: rt.nodeId, to: cn.nodeId, status: h.ok ? 'online' : 'offline', latencyMs: h.ok ? h.latencyMs : null, transport: 'http' });
  }

  const onlineCount = nodes.filter(n => n.status === 'online').length;
  return {
    ok: true,
    nodes,
    links,
    summary: {
      total: nodes.length,
      online: onlineCount,
      offline: nodes.length - onlineCount,
      demoActive: s.demoActive,
      lastProbeAt: new Date().toISOString(),
    },
  };
}

function runtimeEmit(rt: RuntimeLike, type: string, data: any): void {
  try { rt.display?.emitUiEvent?.(type, data); } catch { /* ignore */ }
}

// ---------------- Desktop Connect Wallpaper Controller ----------------

function findWallpaperScript(): string {
  const candidates = [
    path.resolve(process.cwd(), 'scripts/windows/wallpaper-overlay.py'),
    path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '../../../scripts/windows/wallpaper-overlay.py'),
  ];
  for (const c of candidates) if (fs.existsSync(c)) return c;
  return candidates[0];
}

async function startWallpaper(rt: RuntimeLike): Promise<Record<string, any>> {
  const s = getState(rt);
  if (s.wallpaperProc && s.wallpaperProc.exitCode === null) {
    return { enabled: true, message: '桌面接入动画已在运行中' };
  }
  const stateDir = path.join(rt.dataDir, 'wallpaper-overlay');
  fs.mkdirSync(stateDir, { recursive: true });
  const hb = path.join(stateDir, 'heartbeat');
  const rf = path.join(stateDir, 'restore.flag');
  try { if (fs.existsSync(rf)) fs.unlinkSync(rf); } catch { /* ignore */ }
  fs.writeFileSync(hb, String(Date.now() / 1000));

  const script = findWallpaperScript();
  const pyBin = fs.existsSync('D:/Code/anaconda/python.exe') ? 'D:/Code/anaconda/python.exe' : 'python';
  const child = spawn(pyBin, [script, '--apply', '--state-dir', stateDir, '--node-id', String(rt.nodeId)], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  s.wallpaperProc = child;
  s.wallpaperStateDir = stateDir;

  s.wallpaperHeartbeatTimer = setInterval(() => {
    try { fs.writeFileSync(hb, String(Date.now() / 1000)); } catch { /* ignore */ }
  }, 4000);
  s.wallpaperHeartbeatTimer.unref?.();

  // Sync restore.flag write on abrupt parent exit; daemon also self-restores on heartbeat timeout (>22s)
  if (!s.exitHookBound) {
    s.exitHookBound = true;
    process.once('exit', () => {
      const dir = s.wallpaperStateDir || path.join(rt.dataDir, 'wallpaper-overlay');
      try { fs.writeFileSync(path.join(dir, 'restore.flag'), String(Date.now())); } catch { /* ignore */ }
    });
  }

  child.on('exit', () => {
    if (s.wallpaperProc === child) {
      s.wallpaperProc = null;
      if (s.wallpaperHeartbeatTimer) { clearInterval(s.wallpaperHeartbeatTimer); s.wallpaperHeartbeatTimer = null; }
    }
  });

  return { enabled: true, message: '桌面 Connect 接入动画已开启：右下角已出现网格接入面板；关闭此程序后会自动恢复原壁纸。', autoRestoreOnExit: true };
}

async function stopWallpaper(rt: RuntimeLike): Promise<Record<string, any>> {
  const s = getState(rt);
  const dir = s.wallpaperStateDir || path.join(rt.dataDir, 'wallpaper-overlay');
  fs.mkdirSync(dir, { recursive: true });
  try { fs.writeFileSync(path.join(dir, 'restore.flag'), String(Date.now())); } catch { /* ignore */ }
  if (s.wallpaperHeartbeatTimer) { clearInterval(s.wallpaperHeartbeatTimer); s.wallpaperHeartbeatTimer = null; }
  const child = s.wallpaperProc;
  if (child && child.exitCode === null) {
    await new Promise<void>((resolve) => {
      const t = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* ignore */ } resolve(); }, 5000);
      child.once('exit', () => { clearTimeout(t); resolve(); });
    });
  }
  s.wallpaperProc = null;
  return { enabled: false, message: '桌面壁纸已恢复原样。' };
}

// ---------------- Pet History Persistence ----------------

function historyFile(rt: RuntimeLike): string {
  return path.join(rt.dataDir, 'pet-chat-history.json');
}
function readPetHistory(rt: RuntimeLike): Array<Record<string, any>> {
  try {
    const p = historyFile(rt);
    if (fs.existsSync(p)) { const a = JSON.parse(fs.readFileSync(p, 'utf8')); return Array.isArray(a) ? a : []; }
  } catch { /* ignore */ }
  return [];
}
export function appendPetHistory(rt: RuntimeLike, item: Record<string, any>): Record<string, any> {
  const arr = readPetHistory(rt);
  const entry = { id: `h_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`, ts: new Date().toISOString(), ...item };
  arr.push(entry);
  const trimmed = arr.slice(-200);
  fs.writeFileSync(historyFile(rt) + '.tmp', JSON.stringify(trimmed, null, 2), 'utf8');
  fs.renameSync(historyFile(rt) + '.tmp', historyFile(rt));
  return entry;
}

export function readApprovalHistory(rt: RuntimeLike): Array<Record<string, any>> {
  try {
    const p = path.join(rt.dataDir, 'pet-approval-log.json');
    if (fs.existsSync(p)) { const a = JSON.parse(fs.readFileSync(p, 'utf8')); return Array.isArray(a) ? a : []; }
  } catch { /* ignore */ }
  return [];
}

export async function handleMeshApi(runtime: RuntimeLike, req: http.IncomingMessage, res: http.ServerResponse, method: string, pathname: string, url: URL): Promise<boolean> {
  const isMesh = pathname.startsWith('/v1/mesh') || pathname.startsWith('/v1/wallpaper') || pathname === '/v1/pet/history';
  if (!isMesh) return false;

  try {
    const s = getState(runtime);
    if (method === 'GET' && pathname === '/v1/mesh/ssh-aliases') {
      const aliases: string[] = [];
      try {
        const cfg = fs.readFileSync(path.join(os.homedir(), '.ssh', 'config'), 'utf8');
        for (const line of cfg.split('\n')) {
          const t = line.trim();
          if (/^Host\s+/i.test(t) && !t.startsWith('#')) {
            for (const n of t.split(/\s+/).slice(1)) if (!/[*?!]/.test(n) && !aliases.includes(n)) aliases.push(n);
          }
        }
      } catch { /* ignore */ }
      sendJson(res, 200, { ok: true, aliases });
      return true;
    }

    if ((method === 'GET' || method === 'POST') && (pathname === '/v1/mesh/topology' || pathname === '/v1/mesh/probe')) {
      if (method === 'POST') runtimeEmit(runtime, 'mesh.changed', { action: 'probe' });
      const topo = await buildTopology(runtime, method === 'POST');
      s.lastSnapshot = topo;
      sendJson(res, 200, topo);
      return true;
    }

    if (method === 'POST' && pathname === '/v1/mesh/nodes') {
      const b = await readBody(req);
      const nodeId = b.nodeId || `peer_${Date.now().toString(36)}`;
      const entry = {
        nodeId,
        name: String(b.name || '新网格节点'),
        kind: b.kind || 'peer',
        host: b.host || '127.0.0.1',
        port: b.port ? Number(b.port) : undefined,
        endpointUrl: b.endpointUrl || (b.host ? `http://${b.host}:${b.port || 17890}` : undefined),
        fallbackEndpointUrl: b.fallbackEndpointUrl ? String(b.fallbackEndpointUrl) : undefined,
        transportLabel: b.transportLabel ? String(b.transportLabel) : undefined,
        fallbackLabel: b.fallbackLabel ? String(b.fallbackLabel) : undefined,
        alias: b.alias,
        transport: b.transport || (b.alias ? 'ssh' : 'http'),
        isOwnedNode: b.isOwnedNode !== undefined ? Boolean(b.isOwnedNode) : true,
      };
      s.customNodes = s.customNodes.filter(n => n.nodeId !== nodeId);
      s.customNodes.push(entry);
      saveNodesToDisk(runtime, s.customNodes);
      if (entry.alias) ensureSshCapabilities(runtime, entry.alias);
      sendJson(res, 200, { ok: true, node: entry });
      return true;
    }

    if (method === 'POST' && pathname === '/v1/mesh/remove-node') {
      const b = await readBody(req);
      s.customNodes = s.customNodes.filter(n => n.nodeId !== b.nodeId);
      saveNodesToDisk(runtime, s.customNodes);
      sendJson(res, 200, { ok: true });
      return true;
    }

    if (method === 'POST' && pathname === '/v1/mesh/test-link') {
      const b = await readBody(req);
      const targetId = String(b.nodeId || '');
      const t0 = performance.now();
      if (targetId === runtime.nodeId) {
        const out = await runtime.gateway.invoke('memory.query', { text: '测试', limit: 1 }, { timeoutMs: 8000 });
        sendJson(res, 200, { ok: true, target: '本机', latencyMs: Math.round(performance.now() - t0), summaryText: `本机本地能力调用成功，返回 ${Array.isArray(out) ? out.length : 0} 条数据。` });
        return true;
      }
      if (targetId.startsWith('ssh:')) {
        const alias = targetId.slice(4);
        const bridge = getSshBridge(runtime, alias);
        const info = await bridge.call('info', {}, 12_000);
        sendJson(res, 200, { ok: true, target: alias, latencyMs: Math.round(performance.now() - t0), remotePid: info.pid, summaryText: `已通过 SSH 连上远端 ${info.hostname}（远端进程 ${info.pid}，${info.cpus} 核，负载 ${info.loadavg?.[0]}）。` });
        return true;
      }
      if (targetId === 'node_emulator_device' && s.emulatorPort && s.emulatorChild?.exitCode === null) {
        const ep = `http://127.0.0.1:${s.emulatorPort}`;
        const t1 = performance.now();
        const r = await fetch(`${ep}/v1/capabilities/invoke`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ capabilityId: 'emulator.telemetry', input: {} }),
          signal: AbortSignal.timeout(8000),
        });
        const j = await r.json() as any;
        if (!r.ok) throw new PigException('PIG_UPSTREAM_ERROR', j.error?.message || '模拟器调用失败');
        const resObj = j.result || j;
        sendJson(res, 200, { ok: true, target: '模拟器', latencyMs: Math.round(performance.now() - t1), remotePid: resObj.pid, summaryText: `已跨进程调用模拟器能力：返回电量 ${resObj.batteryPercent}%，来自独立进程 ${resObj.pid}。` });
        return true;
      }
      // Generic custom HTTP node
      const cn = s.customNodes.find(n => n.nodeId === targetId);
      const ep = cn ? String(cn.endpointUrl || `http://${cn.host}:${cn.port}`) : targetId.startsWith('http') ? targetId : '';
      if (ep) {
        let h = await getJson(ep.replace(/\/+$/, '') + '/health', 5000);
        let used = ep;
        if (!h.ok && cn?.fallbackEndpointUrl) {
          const fb = String(cn.fallbackEndpointUrl).replace(/\/+$/, '');
          const h2 = await getJson(fb + '/health', 5000);
          if (h2.ok) { h = h2; used = fb; }
        }
        if (!h.ok) throw new PigException('PIG_CAPABILITY_UNAVAILABLE', '目标节点未响应健康检查');
        const via = cn ? (used === ep ? (cn.transportLabel || '主链路') : (cn.fallbackLabel || '备用链路')) : 'HTTP';
        sendJson(res, 200, { ok: true, target: cn?.name || used, latencyMs: h.latencyMs, summaryText: `节点健康检查通过（${via}），往返延迟 ${h.latencyMs}ms。` });
        return true;
      }
      throw new PigException('PIG_NOT_FOUND', '未找到该节点或节点尚未启动');
    }

    if (method === 'GET' && pathname === '/v1/mesh/demo') {
      sendJson(res, 200, { ok: true, demoActive: s.demoActive, emulatorPid: s.emulatorPid, sshAlias: s.sshDemoAlias });
      return true;
    }
    if (method === 'POST' && pathname === '/v1/mesh/demo') {
      const b = await readBody(req);
      if (b.action === 'stop') {
        await stopDemoMesh(runtime);
        sendJson(res, 200, { ok: true, demoActive: false, message: '模拟网格已关闭，所有子节点已清理。' });
        return true;
      }
      const result = await startDemoMesh(runtime, { sshAlias: b.sshAlias, skipSsh: b.skipSsh });
      sendJson(res, 200, result);
      return true;
    }

    if (method === 'GET' && pathname === '/v1/wallpaper') {
      sendJson(res, 200, { ok: true, enabled: Boolean(s.wallpaperProc && s.wallpaperProc.exitCode === null), autoRestoreOnClose: true, restoreTimeoutSec: 22 });
      return true;
    }
    if (method === 'POST' && pathname === '/v1/wallpaper') {
      const b = await readBody(req);
      const r = b.enabled ? await startWallpaper(runtime) : await stopWallpaper(runtime);
      sendJson(res, 200, { ok: true, ...r });
      return true;
    }
    if (method === 'POST' && pathname === '/v1/wallpaper/preview') {
      const outPath = path.join(runtime.dataDir, 'wallpaper-preview.png');
      const script = findWallpaperScript();
      const pyBin = fs.existsSync('D:/Code/anaconda/python.exe') ? 'D:/Code/anaconda/python.exe' : 'python';
      await new Promise<void>((resolve, reject) => {
        const p = spawn(pyBin, [script, '--dry-run', '--state-dir', path.join(runtime.dataDir, 'wallpaper-overlay'), '--out', outPath, '--node-id', String(runtime.nodeId)], { windowsHide: true });
        p.on('exit', c => c === 0 ? resolve() : reject(new PigException('PIG_UPSTREAM_ERROR', '壁纸预览生成失败')));
        p.on('error', reject);
      });
      sendJson(res, 200, { ok: true, previewUrl: '/v1/wallpaper/preview-image?t=' + Date.now() });
      return true;
    }
    if (method === 'GET' && pathname === '/v1/wallpaper/preview-image') {
      const p = path.join(runtime.dataDir, 'wallpaper-preview.png');
      if (!fs.existsSync(p)) { sendJson(res, 404, { ok: false, error: { code: 'PIG_NOT_FOUND', message: '预览尚未生成' } }); return true; }
      res.statusCode = 200;
      res.setHeader('content-type', 'image/png');
      res.setHeader('cache-control', 'no-cache');
      res.end(fs.readFileSync(p));
      return true;
    }

    if (pathname === '/v1/pet/history') {
      if (method === 'GET') {
        sendJson(res, 200, { ok: true, items: readPetHistory(runtime), approvalHistory: readApprovalHistory(runtime) });
        return true;
      }
      if (method === 'POST') {
        const b = await readBody(req);
        if (b.clear) {
          fs.writeFileSync(historyFile(runtime), '[]', 'utf8');
          sendJson(res, 200, { ok: true, items: [] });
          return true;
        }
        const entry = appendPetHistory(runtime, b.item || {});
        sendJson(res, 200, { ok: true, entry });
        return true;
      }
    }

    sendJson(res, 404, { ok: false, error: { code: 'PIG_NOT_FOUND', message: '未找到该组网接口' } });
    return true;
  } catch (err) {
    const pe = toPigException(err);
    const code = pe.code === 'PIG_INVALID_ARGUMENT' ? 400 : pe.code === 'PIG_NOT_FOUND' ? 404 : pe.code === 'PIG_CONFLICT' ? 409 : 503;
    sendJson(res, code, { ok: false, error: pe.toPigError() });
    return true;
  }
}
