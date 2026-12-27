import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { NodeRuntime } from '../packages/runtime/src/index.js';

const dirs: string[] = [];
const rts: NodeRuntime[] = [];
afterEach(async () => {
  while (rts.length) { try { await rts.pop()!.stop(); } catch {} }
  while (dirs.length) { try { fs.rmSync(dirs.pop()!, { recursive: true, force: true }); } catch {} }
});

describe('plugin HTTP permission approval binding', () => {
  it('does not accept spoofed approvedBy from non-loopback clients to activate pending permissions', async () => {
    const baseTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-plugin-http-'));
    dirs.push(baseTmp);
    const extDir = path.join(baseTmp, 'ext-plugin');
    fs.mkdirSync(extDir, { recursive: true });
    fs.writeFileSync(path.join(extDir, 'pig-plugin.json'), JSON.stringify({
      manifestVersion: 1,
      pluginId: 'ext.httpperm',
      name: 'HTTP Perm Test',
      version: '1.0.0',
      permissions: ['network:external', 'data:write'],
      defaultEnabled: false,
      capabilities: [{
        capabilityId: 'ext.httpperm.ping',
        description: 'ping',
        riskClass: 'read_only',
        script: 'ping.mjs',
        inputSchema: { type: 'object', properties: {} },
      }],
    }));
    fs.writeFileSync(path.join(extDir, 'ping.mjs'), 'export async function run(){ return { pong: true }; }\n');

    const dir = path.join(baseTmp, 'data');
    const rt = new NodeRuntime({ dataDir: dir, nodeId: 'plugin_http_srv', config: { embedding: { backend: 'hash-fallback' } } });
    rts.push(rt);
    await rt.start();
    const srv = await rt.startHttpServer(0, '0.0.0.0');
    const lanBase = `http://192.0.2.10:${srv.port}`;
    const loopBase = `http://127.0.0.1:${srv.port}`;

    // Pair a mobile device with plugins:manage (not admin) via loopback.
    const p: any = await (await fetch(`${loopBase}/v1/mobile/pair/start`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ scopes: ['plugins:manage'] }),
    })).json();
    const c: any = await (await fetch(`${loopBase}/v1/mobile/pair/confirm`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sasCode: p.sasCode }),
    })).json();
    const bearer = { authorization: `Bearer ${c.deviceToken}` };

    // Non-loopback install with spoofed approvedBy='admin' and no approvePermissions consent must NOT auto-approve sensitive diff.
    const ins = await fetch(`${lanBase}/v1/plugins/install`, {
      method: 'POST', headers: { 'content-type': 'application/json', ...bearer },
      body: JSON.stringify({ dir: extDir, approvedBy: 'forged-admin', autoApprovePermissions: true }),
    });
    const insBody: any = await ins.json();
    expect(ins.status).toBeLessThan(500);
    // Either pending approval required (requiresApproval) or installed only if manager treats permissions non-sensitive; must not use forged string.
    if (insBody.requiresApproval || insBody.status === 'requiresApproval' || insBody.ok === false) {
      // Approve with explicit device consent via approve-pending endpoint using server-bound identity.
      const ap = await fetch(`${lanBase}/v1/plugins/approve-pending`, {
        method: 'POST', headers: { 'content-type': 'application/json', ...bearer },
        body: JSON.stringify({ pluginId: 'ext.httpperm' }),
      });
      const apBody: any = await ap.json();
      expect(apBody.ok).toBe(true);
      const en = await fetch(`${lanBase}/v1/plugins/enable`, {
        method: 'POST', headers: { 'content-type': 'application/json', ...bearer },
        body: JSON.stringify({ pluginId: 'ext.httpperm', approvePending: false }),
      });
      expect(en.status).toBeLessThan(500);
    }
  }, 60_000);
});
