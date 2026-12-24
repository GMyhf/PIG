import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { describe, it, expect, afterEach } from 'vitest';
import { runCli } from '../src/index.js';
import { NodeRuntime } from '@pig/runtime';

const rootDir = path.resolve(__dirname, '../../..');
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(d);
  return d;
}

function makeIO() {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out,
    err,
    opts: {
      stdout: (s: string) => out.push(s),
      stderr: (s: string) => err.push(s),
    },
    allOut: () => out.join('\n'),
    allErr: () => err.join('\n'),
  };
}

afterEach(() => {
  for (const d of tempDirs.splice(0)) {
    try {
      fs.rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 });
    } catch {
      // ignore cleanup issues on locked handles
    }
  }
});

describe('PIG CLI (@pig/cli)', () => {
  it('init 生成 dataDir 与 pig.config.json（不含私钥明文）', async () => {
    const dataDir = path.join(makeTempDir('pig-cli-init-'), 'data');
    const io = makeIO();
    const code = await runCli(['init', '--dir', dataDir], io.opts);
    expect(code, io.allErr()).toBe(0);

    const res = JSON.parse(io.allOut());
    expect(res.ok).toBe(true);
    expect(path.resolve(res.dataDir)).toBe(path.resolve(dataDir));
    expect(typeof res.nodeId).toBe('string');
    expect(Array.isArray(res.checks) || typeof res.checks === 'object').toBe(true);

    const configPath = path.join(dataDir, 'pig.config.json');
    expect(fs.existsSync(configPath)).toBe(true);
    const raw = fs.readFileSync(configPath, 'utf8');
    expect(raw).not.toContain('PRIVATE KEY');
    expect(raw).not.toContain('privateKeyPem');
    const cfg = JSON.parse(raw);
    expect(cfg.nodeId).toBeTruthy();
  });

  it('start --once-check --port 0 健康自检通过并干净退出', async () => {
    const dataDir = makeTempDir('pig-cli-start-');
    const io = makeIO();
    const code = await runCli(['start', '--dir', dataDir, '--once-check', '--port', '0'], io.opts);
    expect(code, io.allErr()).toBe(0);

    // start 在 stdout 输出一行 JSON { ok, url, nodeId }
    const lines = io.allOut().trim().split(/\r?\n/);
    expect(lines.length).toBe(1);
    const line = JSON.parse(lines[0]);
    expect(line.ok).toBe(true);
    expect(line.nodeId).toBeTruthy();
    expect(line.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
  });

  it('provider add 将秘密存 Vault、配置与 list 不含明文', async () => {
    const dataDir = makeTempDir('pig-cli-prov-');
    const secret = 'sk-test-supersecret-12345';

    const ioAdd = makeIO();
    const code = await runCli(
      [
        'provider', 'add',
        '--dir', dataDir,
        '--type', 'openai-compatible',
        '--base-url', 'http://127.0.0.1:19999/v1',
        '--model', 'mock-external-llm',
        '--provider-id', 'test-openai',
        '--api-key', secret,
      ],
      ioAdd.opts,
    );
    expect(code, ioAdd.allErr()).toBe(0);

    const cfgRaw = fs.readFileSync(path.join(dataDir, 'pig.config.json'), 'utf8');
    expect(cfgRaw).not.toContain(secret);
    expect(ioAdd.allOut()).not.toContain(secret);
    const addRes = JSON.parse(ioAdd.allOut());
    expect(addRes.ok).toBe(true);
    expect(addRes.provider.credentialRef).toBeTruthy();

    const cfg = JSON.parse(cfgRaw);
    expect(cfg.providers).toHaveLength(1);
    expect(cfg.providers[0].credentialRef).toBe(addRes.provider.credentialRef);
    expect(cfg.providers[0].apiKey).toBeUndefined();

    const ioList = makeIO();
    const listCode = await runCli(['provider', 'list', '--dir', dataDir], ioList.opts);
    expect(listCode, ioList.allErr()).toBe(0);
    expect(ioList.allOut()).not.toContain(secret);
    const listRes = JSON.parse(ioList.allOut());
    expect(listRes.providers.length).toBeGreaterThanOrEqual(1);
    expect(listRes.providers[0].credentialRef).toBeTruthy();

    // 通过 Vault 凭据引用能读回秘密
    const rt: any = new (NodeRuntime as any)({ dataDir });
    await rt.start();
    try {
      const stored: any = await rt.vault.getSecret(addRes.provider.credentialRef);
      const recovered = typeof stored === 'string' ? stored : stored?.apiKey ?? stored?.token;
      expect(recovered).toBe(secret);
    } finally {
      await rt.stop();
    }
  });

  it('memory add 与 memory query 中文检索可召回刚写入的条目', async () => {
    const dataDir = makeTempDir('pig-cli-mem-');
    const body = '冷原子物理实验室的激光冷却系统位于物理楼B102室';

    const ioAdd = makeIO();
    const addCode = await runCli(
      ['memory', 'add', '--dir', dataDir, '--body', body, '--kind', 'fact'],
      ioAdd.opts,
    );
    expect(addCode, ioAdd.allErr()).toBe(0);

    const ioQ = makeIO();
    const qCode = await runCli(['memory', 'query', '--dir', dataDir, '--q', '激光冷却'], ioQ.opts);
    expect(qCode, ioQ.allErr()).toBe(0);
    const qRes = JSON.parse(ioQ.allOut());
    expect(qRes.ok).toBe(true);
    expect(Array.isArray(qRes.result)).toBe(true);
    expect(qRes.result.length).toBeGreaterThan(0);
    const bodies = qRes.result.map((item: any) => item.body ?? item.text ?? item.memory?.body ?? '');
    expect(bodies.some((b: string) => String(b).includes('激光冷却'))).toBe(true);
  });

  it('model pull --file 离线导入本地模型文件并校验 SHA-256', async () => {
    const dataDir = makeTempDir('pig-cli-model-');
    const srcDir = makeTempDir('pig-cli-model-src-');
    const filePath = path.join(srcDir, 'demo-model.bin');
    const bytes = crypto.randomBytes(8192);
    fs.writeFileSync(filePath, bytes);
    const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');

    const io = makeIO();
    const code = await runCli(
      ['model', 'pull', 'demo-model-v1', '--dir', dataDir, '--file', filePath, '--sha256', sha256],
      io.opts,
    );
    expect(code, io.allErr()).toBe(0);
    const res = JSON.parse(io.allOut());
    expect(res.ok).toBe(true);
    expect(res.result.sha256.toLowerCase()).toBe(sha256.toLowerCase());
    expect(res.integrity?.ok ?? true).toBe(true);

    // 错误 sha256 必须拒绝
    const badIo = makeIO();
    const badCode = await runCli(
      ['model', 'pull', 'demo-model-v2', '--dir', dataDir, '--file', filePath, '--sha256', '0'.repeat(64)],
      badIo.opts,
    );
    expect(badCode).toBe(1);
  });

  it('dist 可执行文件模式：tsc 编译后 node apps/cli/dist/cli.js init 与 start --once-check 正常', () => {
    execFileSync(process.execPath, ['node_modules/typescript/bin/tsc', '-p', 'apps/cli/tsconfig.json'], {
      cwd: rootDir,
      stdio: 'pipe',
    });

    const dataDir = makeTempDir('pig-cli-dist-');
    const cliPath = path.join(rootDir, 'apps/cli/dist/cli.js');
    const initRes = execFileSync(process.execPath, [cliPath, 'init', '--dir', dataDir], {
      cwd: rootDir,
      encoding: 'utf8',
      timeout: 60_000,
    });
    const initJson = JSON.parse(initRes.trim());
    expect(initJson.ok).toBe(true);
    expect(fs.existsSync(path.join(dataDir, 'pig.config.json'))).toBe(true);

    const startRes = execFileSync(
      process.execPath,
      [cliPath, 'start', '--dir', dataDir, '--once-check', '--port', '0'],
      { cwd: rootDir, encoding: 'utf8', timeout: 60_000 },
    );
    const startJson = JSON.parse(startRes.trim());
    expect(startJson.ok).toBe(true);
  }, 180_000);
});
