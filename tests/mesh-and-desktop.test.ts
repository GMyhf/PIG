import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { NodeRuntime } from '@pig/runtime';

let rt: NodeRuntime | undefined;
const dirs: string[] = [];
afterEach(async () => {
  try { await rt?.stop(); } catch { /* ignore */ }
  rt = undefined;
  while (dirs.length) { try { fs.rmSync(dirs.pop()!, { recursive: true, force: true }); } catch { /* ignore */ } }
});

function winRegWallpaper(): string {
  if (process.platform !== 'win32') return 'non-win';
  try {
    const out = execFileSync('python', ['-c', "import winreg;k=winreg.OpenKey(winreg.HKEY_CURRENT_USER,r'Control Panel\\Desktop');print(winreg.QueryValueEx(k,'Wallpaper')[0])"], { encoding: 'utf-8', timeout: 8000 });
    return out.replace(/\r?\n$/, '');
  } catch { return ''; }
}

describe('18号：组网拓扑管理、模拟子进程回收、浮窗历史持久化与安全壁纸 DryRun 预览', () => {
  it('topology CRUD, link test, demo emulator child spawn & auto-reap on runtime.stop()', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-mesh-api-'));
    dirs.push(dir);
    rt = new NodeRuntime({ dataDir: dir, nodeId: 'node_mesh_hub_test' });
    await rt.start();
    const srv = await rt.startHttpServer(0, '127.0.0.1');
    const base = srv.url;
    const post = async (p: string, b: any) => (await fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b) })).json() as Promise<any>;

    const topo0 = await (await fetch(`${base}/v1/mesh/topology`)).json() as any;
    expect(topo0.nodes[0].kind).toBe('local');
    expect(topo0.nodes[0].status).toBe('online');

    // Add local HTTP runtime itself as a peer entry -> link test must succeed over real HTTP
    await post('/v1/mesh/nodes', { nodeId: 'peer_self_http', name: '测试网络节点', host: '127.0.0.1', port: Number(new URL(srv.url).port), transport: 'http' });
    const topo1 = await (await fetch(`${base}/v1/mesh/topology`)).json() as any;
    expect(topo1.nodes.some((n: any) => n.nodeId === 'peer_self_http' && n.status === 'online')).toBe(true);
    const lt = await post('/v1/mesh/test-link', { nodeId: 'peer_self_http' });
    expect(lt.ok).toBe(true);
    await post('/v1/mesh/remove-node', { nodeId: 'peer_self_http' });
    expect(fs.readFileSync(path.join(dir, 'mesh-nodes.json'), 'utf8')).not.toContain('peer_self_http');

    // Start demo mesh with skipSsh:true (hermetic test, real emulator child process spawned)
    const demoStart = await post('/v1/mesh/demo', { action: 'start', skipSsh: true });
    expect(demoStart.demoActive || demoStart.summary?.demoActive).toBeTruthy();
    const topoEmu = await (await fetch(`${base}/v1/mesh/topology`)).json() as any;
    const emuNode = topoEmu.nodes.find((n: any) => n.nodeId === 'node_emulator_device');
    expect(emuNode).toBeTruthy();
    expect(emuNode.status).toBe('online');
    expect(emuNode.pid).not.toBe(process.pid);

    // Test-link to emulator child via gateway/HTTP -> real cross-process result
    const emuLink = await post('/v1/mesh/test-link', { nodeId: 'node_emulator_device' });
    expect(emuLink.ok).toBe(true);
    expect(emuLink.remotePid).toBe(emuNode.pid);

    await post('/v1/mesh/demo', { action: 'stop' });
    await new Promise(r => setTimeout(r, 400));
    const topoAfter = await (await fetch(`${base}/v1/mesh/topology`)).json() as any;
    expect(topoAfter.nodes.some((n: any) => n.nodeId === 'node_emulator_device')).toBe(false);
  }, 90000);

  it('Pet persistent chat history + approval writes history and approval log, surfaced via API', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-pet-hist-'));
    dirs.push(dir);
    rt = new NodeRuntime({ dataDir: dir });
    await rt.start();
    const srv = await rt.startHttpServer(0, '127.0.0.1');
    const base = srv.url;
    const post = async (p: string, b: any) => (await fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b) })).json() as Promise<any>;

    await post('/v1/pet/history', { item: { role: 'user', text: '第一条浮窗聊天历史' } });
    await post('/v1/pet/history', { item: { role: 'pet', text: '收到啦，已帮你记在浮窗历史里' } });

    const t = await post('/v1/ui/demo-approval-task', {});
    expect(t.status).toBe('paused_input_required');
    const resolved = await post('/v1/approvals/resolve', { taskId: t.taskId, decision: 'approve_once' });
    expect(resolved.status).toBe('succeeded');

    const hist = await (await fetch(`${base}/v1/pet/history`)).json() as any;
    expect(hist.items.some((x: any) => x.text === '第一条浮窗聊天历史')).toBe(true);
    expect(hist.items.some((x: any) => x.role === 'approval' && x.status === 'succeeded')).toBe(true);
    expect(hist.approvalHistory.length).toBe(1);
    expect(hist.approvalHistory[0].decision).toBe('approve_once');
    expect(fs.existsSync(path.join(dir, 'pet-chat-history.json'))).toBe(true);
  }, 60000);

  it('Wallpaper preview dry-run generates overlay image without modifying user registry wallpaper; default daemon off', async () => {
    if (process.platform !== 'win32') return;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-wp-test-'));
    dirs.push(dir);
    rt = new NodeRuntime({ dataDir: dir });
    await rt.start();
    const srv = await rt.startHttpServer(0, '127.0.0.1');
    const base = srv.url;

    const beforeReg = winRegWallpaper();
    const st = await (await fetch(`${base}/v1/wallpaper`)).json() as any;
    expect(st.enabled).toBe(false);
    expect(st.autoRestoreOnClose).toBe(true);

    const r = await (await fetch(`${base}/v1/wallpaper/preview`, { method: 'POST' })).json() as any;
    expect(r.ok).toBe(true);
    const imgR = await fetch(`${base}${r.previewUrl}`);
    expect(imgR.status).toBe(200);
    expect(imgR.headers.get('content-type')).toBe('image/png');
    const png = Buffer.from(await imgR.arrayBuffer());
    expect(png.length).toBeGreaterThan(10000);
    // Verify user's real desktop wallpaper registry setting was NOT touched!
    const afterReg = winRegWallpaper();
    expect(afterReg).toBe(beforeReg);
  }, 90000);
});
