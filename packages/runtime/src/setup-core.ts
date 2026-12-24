/**
 * SetupCore — v1.3 §4.1 Setup Core（安装初始化、密钥引导、环境自检、自启动预览/安装）。
 * 非视觉模块，归属 Runtime 装配。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';

export interface EnvCheckItem { name: string; ok: boolean; detail: string }
export interface EnvCheckReport { ok: boolean; nodeVersion: string; platform: string; arch: string; checks: EnvCheckItem[] }

export function stripPlaintextSecrets(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(v => stripPlaintextSecrets(v));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const kn = k.replace(/[-_\s]/g, '').toLowerCase();
      if (['apikey', 'secret', 'password', 'token', 'privatekeypem', 'privatekey', 'authorization', 'accesstoken'].includes(kn) || kn.includes('password')) continue;
      out[k] = stripPlaintextSecrets(v);
    }
    return out;
  }
  return value;
}

export class SetupCore {
  private nodeId?: string;
  private vault?: any;

  constructor(opts: { nodeId?: string; vault?: any } = {}) {
    this.nodeId = opts.nodeId;
    this.vault = opts.vault;
  }

  async runInit(opts: { dataDir: string; applyAutostart?: boolean }): Promise<Record<string, unknown>> {
    const dir = path.resolve(opts.dataDir);
    for (const sub of ['', 'models', 'units', 'blobs', 'vault', 'backups', 'manifest']) {
      fs.mkdirSync(path.join(dir, sub), { recursive: true });
    }
    let identityRef = 'node-identity';
    if (this.vault) {
      let has = false;
      try { this.vault.getSecret(identityRef); has = true; } catch { has = false; }
      if (!has) {
        const pair = crypto.generateKeyPairSync('ed25519');
        this.vault.putSecret({
          privateKeyPem: pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
          publicKeyPem: pair.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
          kind: 'ed25519-node-identity',
        }, { credentialRef: 'node-identity', label: 'PIG Node Ed25519 Identity' });
      }
    } else {
      // 无 Vault 时不把私钥写进配置文件，仅生成引用占位
      identityRef = 'node-identity';
    }

    const cfgPath = path.join(dir, 'pig.config.json');
    let cfg: Record<string, unknown> = {};
    if (fs.existsSync(cfgPath)) {
      try { cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8')); } catch { cfg = {}; }
    }
    const merged = {
      nodeId: (cfg.nodeId as string) || this.nodeId || `node_${crypto.randomBytes(6).toString('hex')}`,
      version: 1,
      listen: { host: '127.0.0.1', port: 17890, ...((cfg.listen as object) || {}) },
      nodeIdentityCredentialRef: identityRef,
      deployment: { reservePercent: 0.2, energyMode: 'Balanced', ...((cfg.deployment as object) || {}) },
      life: { quietHours: { start: '23:00', end: '08:00' }, maxProactivePerHour: 4, ...((cfg.life as object) || {}) },
      providers: Array.isArray(cfg.providers) ? cfg.providers : [],
      peers: Array.isArray(cfg.peers) ? cfg.peers : [],
    };
    // 防御：递归剔除明文秘密字段 + .tmp 原子写 + 0o600 权限
    const clean = stripPlaintextSecrets(merged) as Record<string, unknown>;
    const tmpCfg = cfgPath + '.tmp';
    fs.writeFileSync(tmpCfg, JSON.stringify(clean, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
    try { fs.chmodSync(tmpCfg, 0o600); } catch { /* best effort */ }
    fs.renameSync(tmpCfg, cfgPath);

    let autostart: Record<string, unknown> | undefined;
    if (opts.applyAutostart) {
      autostart = this.installAutostart({ dataDir: dir, apply: true });
    }
    return { ok: true, dataDir: dir, configPath: cfgPath, nodeId: merged.nodeId, identityCredentialRef: identityRef, autostart };
  }

  installAutostart(opts: { dataDir: string; nodeExe?: string; cliPath?: string; apply?: boolean }): Record<string, unknown> {
    const nodeExe = opts.nodeExe || process.execPath;
    const cliPath = opts.cliPath || path.resolve(process.cwd(), 'apps/cli/dist/cli.js');
    const startCmd = `"${nodeExe}" "${cliPath}" start --dir "${path.resolve(opts.dataDir)}"`;
    if (process.platform === 'win32') {
      const regArgs = ['add', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run', '/v', 'PIGGrid', '/t', 'REG_SZ', '/d', startCmd, '/f'];
      if (opts.apply) {
        const r = spawnSync('reg', regArgs, { encoding: 'utf8', shell: false });
        return { applied: r.status === 0, platform: 'win32', method: 'HKCU_Run', detail: (r.stdout || r.stderr || '').trim() };
      }
      return { applied: false, dryRun: true, platform: 'win32', method: 'HKCU_Run', command: `reg ${regArgs.join(' ')}` };
    }
    if (process.platform === 'linux') {
      const unit = `[Unit]\nDescription=PIG Personal Intelligence Grid Node\n\n[Service]\nExecStart=${startCmd}\nRestart=on-failure\n\n[Install]\nWantedBy=default.target\n`;
      const unitDir = path.join(os.homedir(), '.config', 'systemd', 'user');
      const unitPath = path.join(unitDir, 'pig-grid.service');
      if (opts.apply) {
        fs.mkdirSync(unitDir, { recursive: true });
        fs.writeFileSync(unitPath, unit, 'utf8');
        return { applied: true, platform: 'linux', method: 'systemd_user', unitPath };
      }
      return { applied: false, dryRun: true, platform: 'linux', method: 'systemd_user', unitPath, content: unit };
    }
    return { applied: false, dryRun: true, platform: process.platform, note: 'autostart not auto-applied on this platform' };
  }

  checkEnvironment(): EnvCheckReport {
    const checks: EnvCheckItem[] = [];
    const major = Number(process.versions.node.split('.')[0]);
    checks.push({ name: 'node_version>=24', ok: major >= 24, detail: process.version });

    try {
      const db = new DatabaseSync(':memory:');
      db.exec('CREATE VIRTUAL TABLE t_fts USING fts5(content)');
      db.prepare('INSERT INTO t_fts(content) VALUES (?)').run('hello');
      const row = db.prepare('SELECT count(*) AS c FROM t_fts WHERE t_fts MATCH ?').get('hello') as { c: number };
      db.close();
      checks.push({ name: 'node_sqlite_fts5', ok: Number(row.c) === 1, detail: 'DatabaseSync FTS5 query ok' });
    } catch (e) {
      checks.push({ name: 'node_sqlite_fts5', ok: false, detail: String((e as Error)?.message || e) });
    }

    checks.push({
      name: 'crypto_argon2_or_fallback',
      ok: typeof (crypto as any).argon2Sync === 'function',
      detail: typeof (crypto as any).argon2Sync === 'function' ? 'built-in argon2Sync available' : 'will use hash-wasm fallback',
    });

    return {
      ok: checks.every(c => c.ok || c.name === 'crypto_argon2_or_fallback'),
      nodeVersion: process.version,
      platform: process.platform,
      arch: process.arch,
      checks,
    };
  }
}
