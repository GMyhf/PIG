#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { NodeRuntime, startMockOpenAiServer } from '@pig/runtime';

export interface RunCliOptions {
  stdout?: (s: string) => void;
  stderr?: (s: string) => void;
}

export interface ParsedArgs {
  positionals: string[];
  flags: Record<string, string | boolean>;
}

const BOOLEAN_FLAGS = new Set([
  'once-check',
  'onceCheck',
  'local',
  'all',
  'json',
  'sync',
  'help',
  'h',
  'version',
  'allow-unverified-lock',
  'allowUnverifiedLock',
  'pretty',
]);

function camelCase(key: string): string {
  return key.replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase());
}

export function parseArgs(argv: string[]): ParsedArgs {
  const positionals: string[] = [];
  const flags: Record<string, string | boolean> = {};

  const setFlag = (rawKey: string, value: string | boolean) => {
    const key = rawKey.startsWith('no-') && !BOOLEAN_FLAGS.has(rawKey) ? rawKey.slice(3) : rawKey;
    const v = rawKey.startsWith('no-') && !BOOLEAN_FLAGS.has(rawKey) ? false : value;
    flags[key] = v;
    flags[camelCase(key)] = v;
  };

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === '--') {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (token.startsWith('--') && token.length > 2) {
      const body = token.slice(2);
      const eq = body.indexOf('=');
      if (eq >= 0) {
        setFlag(body.slice(0, eq), body.slice(eq + 1));
      } else if (BOOLEAN_FLAGS.has(body)) {
        setFlag(body, true);
      } else {
        const next = argv[i + 1];
        if (next !== undefined && !(next.startsWith('--') && next.length > 2)) {
          setFlag(body, next);
          i++;
        } else {
          setFlag(body, true);
        }
      }
    } else if (token.startsWith('-') && token.length === 2) {
      setFlag(token.slice(1), true);
    } else {
      positionals.push(token);
    }
  }
  return { positionals, flags };
}

function flagStr(flags: Record<string, string | boolean>, ...names: string[]): string | undefined {
  for (const n of names) {
    const v = flags[n];
    if (typeof v === 'string') return v;
    if (v === true) return 'true';
  }
  return undefined;
}

function flagBool(flags: Record<string, string | boolean>, ...names: string[]): boolean {
  for (const n of names) {
    const v = flags[n];
    if (v === true) return true;
    if (typeof v === 'string' && v !== 'false' && v !== '0') return true;
  }
  return false;
}

export function resolveDataDir(flags: Record<string, string | boolean>): string {
  const dir = flagStr(flags, 'dir', 'data-dir', 'dataDir');
  return path.resolve(dir || path.join(process.cwd(), 'pig-data'));
}

export function configPathFor(dataDir: string): string {
  return path.join(dataDir, 'pig.config.json');
}

export function readConfigFile(dataDir: string): Record<string, any> {
  const p = configPathFor(dataDir);
  if (!fs.existsSync(p)) return {};
  try {
    const parsed = JSON.parse(fs.readFileSync(p, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

export function writeConfigFile(dataDir: string, config: Record<string, any>): string {
  fs.mkdirSync(dataDir, { recursive: true });
  const clean = stripPlaintextSecrets(config);
  const p = configPathFor(dataDir);
  const tmp = `${p}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(clean, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, p);
  return p;
}

function stripPlaintextSecrets(value: any): any {
  if (Array.isArray(value)) return value.map(stripPlaintextSecrets);
  if (value && typeof value === 'object') {
    const out: Record<string, any> = {};
    for (const [k, v] of Object.entries(value)) {
      const kn = k.toLowerCase();
      if (k === 'apiKey' || k === 'api_key' || kn === 'apikey' || kn === 'secret' || kn === 'password' || kn === 'token' || kn === 'privatekeypem' || kn === 'privatekey' || kn === 'authorization') continue;
      out[k] = stripPlaintextSecrets(v);
    }
    return out;
  }
  return value;
}

function sanitizeProviderForOutput(p: Record<string, any>): Record<string, any> {
  const out: Record<string, any> = { ...p };
  delete out.apiKey;
  delete out.api_key;
  delete out.secret;
  delete out.password;
  if (Array.isArray(out.models)) {
    out.models = out.models.map((m) => (typeof m === 'string' ? m : m?.id)).filter(Boolean);
  }
  return out;
}

async function createStartedRuntime(dataDir: string): Promise<any> {
  const cfg = readConfigFile(dataDir);
  const opts: Record<string, any> = { dataDir };
  if (Object.keys(cfg).length > 0) opts.config = cfg;
  const runtime: any = new (NodeRuntime as any)(opts);
  await runtime.start();
  return runtime;
}

async function httpPostJson(baseUrl: string, route: string, body: unknown): Promise<{ status: number; data: any }> {
  const url = baseUrl.replace(/\/+$/, '') + route;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body ?? {}),
  });
  const text = await res.text();
  let data: any;
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = { raw: text };
  }
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} ${url}: ${JSON.stringify(data)}`);
  }
  return { status: res.status, data };
}

async function loadScenariosModule(): Promise<{ runScenario?: any; runAllScenarios?: any }> {
  const errors: string[] = [];
  try {
    const pkg: any = await import('@pig/runtime');
    if (typeof pkg.runScenario === 'function' || typeof pkg.runAllScenarios === 'function') {
      return pkg;
    }
  } catch (err) {
    errors.push(`@pig/runtime: ${(err as Error)?.message || String(err)}`);
  }

  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(here, '../../../packages/runtime/dist/scenarios.js'),
    path.resolve(here, '../../packages/runtime/dist/scenarios.js'),
    path.resolve(here, '../../../packages/runtime/src/scenarios.ts'),
    path.resolve(here, '../../packages/runtime/src/scenarios.ts'),
    path.resolve(process.cwd(), 'packages/runtime/dist/scenarios.js'),
    path.resolve(process.cwd(), 'packages/runtime/src/scenarios.ts'),
  ];
  for (const file of candidates) {
    if (!fs.existsSync(file)) continue;
    try {
      const mod: any = await import(/* @vite-ignore */ pathToFileURL(file).href);
      if (typeof mod?.runScenario === 'function' || typeof mod?.runAllScenarios === 'function') return mod;
      if (mod?.default && (typeof mod.default.runScenario === 'function' || typeof mod.default.runAllScenarios === 'function')) {
        return mod.default;
      }
    } catch (err) {
      errors.push(`${file}: ${(err as Error)?.message || String(err)}`);
    }
  }
  throw new Error('无法加载场景模块 scenarios（runScenario / runAllScenarios）：' + errors.join(' | '));
}

function defaultTaskDag(goal: string): Record<string, unknown> {
  return {
    name: 'cli-default-demo',
    steps: [
      {
        stepId: 'prepare',
        kind: 'transform',
        transform: 'identity',
        input: { goal, source: 'pig-cli', ok: true },
      },
      {
        stepId: 'summarize',
        kind: 'transform',
        transform: 'identity',
        dependsOn: [0],
      },
    ],
  };
}

export const CLI_HELP = `PIG 命令行 (pig)

用法:
  pig init --dir <dataDir>
  pig start --dir <dataDir> [--port <port>] [--once-check]
  pig model pull <modelKey> --dir <dataDir> [--file <localPath>] [--sha256 <hex>]
  pig provider add --dir <dataDir> --type openai-compatible --base-url <url> [--model <id>] [--provider-id <id>] [--api-key <key> | --api-key-env <ENV>]
  pig provider list --dir <dataDir>
  pig memory add --dir <dataDir> --body "..." [--kind fact] [--url <httpUrl>]
  pig memory query --dir <dataDir> --q "..." [--url <httpUrl>]
  pig task run --dir <dataDir> --goal "..." [--dag <file.json>] [--sync] [--url <httpUrl>]
  pig preflight --dir <dataDir> [--offline <mode>]
  pig health [--dir <dataDir>] [--url <httpUrl>]
  pig scenario <1..15> [--dir <dataDir>] [--json]
  pig demo [--dir <dataDir>] [--all] [--json]
`;

export async function runCli(argv: string[], opts: RunCliOptions = {}): Promise<number> {
  const out = opts.stdout ?? ((s: string) => process.stdout.write(s + '\n'));
  const err = opts.stderr ?? ((s: string) => process.stderr.write(s + '\n'));
  const emitJson = (value: unknown) => out(JSON.stringify(value, null, 2));

  const { positionals, flags } = parseArgs(argv);
  const cmd = positionals[0];

  try {
    if (!cmd || flagBool(flags, 'help', 'h')) {
      out(CLI_HELP);
      return cmd ? 0 : 1;
    }
    if (cmd === '--version' || flagBool(flags, 'version') || cmd === 'version') {
      emitJson({ name: '@pig/cli', version: '0.1.0' });
      return 0;
    }

    if (cmd === 'init') {
      const dataDir = resolveDataDir(flags);
      fs.mkdirSync(dataDir, { recursive: true });
      const runtime = await createStartedRuntime(dataDir);
      try {
        if (runtime.setup?.runInit) {
          await runtime.setup.runInit({ dataDir });
        }
        const existing = readConfigFile(dataDir);
        if (!existing.nodeId) existing.nodeId = runtime.nodeId;
        if (!Array.isArray(existing.providers)) existing.providers = [];
        existing.version = existing.version ?? 1;
        const configPath = writeConfigFile(dataDir, existing);
        const envReport = runtime.setup?.checkEnvironment?.() ?? { ok: true, checks: [] };
        const nodeId = runtime.nodeId ?? existing.nodeId;
        emitJson({
          ok: true,
          dataDir,
          nodeId,
          configPath,
          checks: Array.isArray(envReport?.checks) ? envReport.checks : envReport,
        });
        return 0;
      } finally {
        await runtime.stop();
      }
    }

    if (cmd === 'start') {
      const dataDir = resolveDataDir(flags);
      fs.mkdirSync(dataDir, { recursive: true });
      const cfg = readConfigFile(dataDir);
      const runtime: any = new (NodeRuntime as any)({ dataDir, config: cfg });
      await runtime.start();
      let stopped = false;
      const stopOnce = async () => {
        if (stopped) return;
        stopped = true;
        await runtime.stop();
      };
      try {
        const port = flags.port !== undefined ? Number(flags.port) : 0;
        const host = flagStr(flags, 'host') || '127.0.0.1';
        const serverInfo = await runtime.startHttpServer(port, host);
        const url = serverInfo?.url || `http://${serverInfo?.host || host}:${serverInfo?.port}`;

        if (flagBool(flags, 'once-check', 'onceCheck')) {
          const res = await fetch(`${url.replace(/\/+$/, '')}/health`);
          const body: any = await res.json().catch(() => ({}));
          if (res.status !== 200 || body?.ok !== true) {
            throw new Error(`健康自检失败: status=${res.status}, body=${JSON.stringify(body)}`);
          }
          await stopOnce();
          const netMod = await import('node:os');
        const nets = netMod.networkInterfaces();
        const lanIps: string[] = [];
        for (const list of Object.values(nets)) {
          for (const ni of list || []) {
            if (ni.family === 'IPv4' && !ni.internal && !String(ni.address).startsWith('169.254.')) lanIps.push(ni.address);
          }
        }
        const outHost = (host === '0.0.0.0' || host === '::') ? (lanIps[0] || '127.0.0.1') : host;
        const baseForLinks = `http://${outHost}:${serverInfo.port}`;
        const lanUrls = (host === '0.0.0.0' || host === '::') ? lanIps.map(ip => `http://${ip}:${serverInfo.port}/console`) : [];
        out(JSON.stringify({ ok: true, url, nodeId: runtime.nodeId, consoleUrl: `${baseForLinks}/console`, settingsUrl: `${baseForLinks}/settings`, petUrl: `${baseForLinks}/pet`, lanUrls }));
          return 0;
        }

        const netMod = await import('node:os');
        const nets = netMod.networkInterfaces();
        const lanIps: string[] = [];
        for (const list of Object.values(nets)) {
          for (const ni of list || []) {
            if (ni.family === 'IPv4' && !ni.internal && !String(ni.address).startsWith('169.254.')) lanIps.push(ni.address);
          }
        }
        const outHost = (host === '0.0.0.0' || host === '::') ? (lanIps[0] || '127.0.0.1') : host;
        const baseForLinks = `http://${outHost}:${serverInfo.port}`;
        const lanUrls = (host === '0.0.0.0' || host === '::') ? lanIps.map(ip => `http://${ip}:${serverInfo.port}/console`) : [];
        out(JSON.stringify({ ok: true, url, nodeId: runtime.nodeId, consoleUrl: `${baseForLinks}/console`, settingsUrl: `${baseForLinks}/settings`, petUrl: `${baseForLinks}/pet`, lanUrls }));

        return await new Promise<number>((resolve) => {
          const onSignal = () => {
            stopOnce()
              .then(() => {
                process.exitCode = 0;
                resolve(0);
              })
              .catch((e) => {
                err(`停机异常: ${(e as Error)?.message || String(e)}`);
                process.exitCode = 1;
                resolve(1);
              });
          };
          process.once('SIGINT', onSignal);
          process.once('SIGTERM', onSignal);
        });
      } catch (e) {
        await stopOnce().catch(() => undefined);
        throw e;
      }
    }

    if (cmd === 'model' && (positionals[1] === 'pull' || flagBool(flags, 'pull'))) {
      const modelKey = positionals[2] || flagStr(flags, 'model', 'model-key', 'modelKey');
      if (!modelKey) {
        err('缺少 modelKey：pig model pull <modelKey> --dir <dataDir>');
        return 1;
      }
      const dataDir = resolveDataDir(flags);
      const runtime = await createStartedRuntime(dataDir);
      try {
        const file = flagStr(flags, 'file');
        const sha256 = flagStr(flags, 'sha256');
        let result: any;
        if (file) {
          result = runtime.modelStore.importFromFile(modelKey, path.resolve(file), {
            ...(sha256 ? { sha256 } : {}),
          });
          const integrity = runtime.modelStore.verifyIntegrity?.(modelKey);
          emitJson({ ok: true, modelKey, source: 'file', result, integrity });
        } else {
          result = await runtime.modelStore.pull(modelKey, {
            ...(sha256 ? { expectedSha256: sha256 } : {}),
            allowUnverifiedLock: flagBool(flags, 'allow-unverified-lock', 'allowUnverifiedLock'),
          });
          emitJson({ ok: true, modelKey, source: 'pull', result });
        }
        return 0;
      } finally {
        await runtime.stop();
      }
    }

    if (cmd === 'provider') {
      const sub = positionals[1] || 'list';
      const dataDir = resolveDataDir(flags);
      if (sub === 'list') {
        let providers: any[] = [];
        const cfg = readConfigFile(dataDir);
        if (Array.isArray(cfg.providers)) {
          providers = cfg.providers;
        } else {
          const runtime = await createStartedRuntime(dataDir);
          try {
            providers = runtime.provider?.listProviders?.() ?? [];
          } finally {
            await runtime.stop();
          }
        }
        const sanitized = providers.map((p: any) => sanitizeProviderForOutput(p));
        emitJson({ ok: true, providers: sanitized });
        return 0;
      }

      if (sub === 'add') {
        const baseUrl = flagStr(flags, 'base-url', 'baseUrl');
        if (!baseUrl) {
          err('provider add 缺少 --base-url <url>');
          return 1;
        }
        const type = flagStr(flags, 'type') || 'openai-compatible';
        const model = flagStr(flags, 'model') || 'mock-external-llm';
        const providerId =
          flagStr(flags, 'provider-id', 'providerId', 'id') ||
          `prov_${type.replace(/[^a-z0-9]/gi, '_')}_${Date.now().toString(36)}`;

        let secret: string | undefined;
        const directKey = flagStr(flags, 'api-key', 'apiKey');
        const envName = flagStr(flags, 'api-key-env', 'apiKeyEnv');
        if (directKey !== undefined) {
          secret = directKey;
        } else if (envName) {
          secret = process.env[envName];
          if (!secret) {
            err(`环境变量 ${envName} 未设置或为空`);
            return 1;
          }
        }

        fs.mkdirSync(dataDir, { recursive: true });
        const runtime = await createStartedRuntime(dataDir);
        try {
          const cfg: Record<string, any> = {
            providerId,
            type,
            baseUrl,
            models: [model],
            defaultModel: model,
          };
          const deployment = flagStr(flags, 'deployment');
          if (deployment) cfg.deployment = deployment;

          let added: any;
          if (secret !== undefined) {
            added = await runtime.provider.addProviderWithSecret(cfg, secret);
          } else {
            added = runtime.provider.addProvider(cfg);
          }
          const credentialRef: string | undefined =
            added?.credentialRef ||
            runtime.provider.listProviders?.().find((p: any) => p.providerId === providerId)?.credentialRef;

          const entry: Record<string, any> = sanitizeProviderForOutput({
            providerId,
            type: added?.type || type,
            baseUrl: added?.baseUrl || baseUrl,
            models: Array.isArray(added?.models) ? added.models.map((m: any) => (typeof m === 'string' ? m : m.id)) : [model],
            defaultModel: added?.defaultModel || model,
            ...(credentialRef ? { credentialRef } : {}),
            ...(added?.deployment ? { deployment: added.deployment } : {}),
            ...(added?.enabled !== undefined ? { enabled: added.enabled } : {}),
          });

          const fileCfg = readConfigFile(dataDir);
          const prevList: any[] = Array.isArray(fileCfg.providers) ? fileCfg.providers : [];
          const merged = prevList.filter((p) => p?.providerId !== providerId);
          merged.push(entry);
          writeConfigFile(dataDir, { ...fileCfg, providers: merged });

          emitJson({ ok: true, provider: entry });
          return 0;
        } finally {
          await runtime.stop();
        }
      }
      err(`未知 provider 子命令: ${sub}`);
      return 1;
    }

    if (cmd === 'memory') {
      const sub = positionals[1];
      const dataDir = resolveDataDir(flags);
      const url = flagStr(flags, 'url', 'runtime-url', 'runtimeUrl');

      if (sub === 'add') {
        const body = flagStr(flags, 'body') ?? positionals.slice(2).join(' ');
        if (!body) {
          err('memory add 缺少 --body "..."');
          return 1;
        }
        const kind = flagStr(flags, 'kind') || 'fact';
        const sourceKind = flagStr(flags, 'source', 'source-kind', 'sourceKind') || 'user_stated';
        const candidate = {
          body,
          kind,
          sourceKind,
          subject: {
            type: flagStr(flags, 'subject-type', 'subjectType') || 'user',
            id: flagStr(flags, 'subject-id', 'subjectId') || 'local-user',
          },
        };
        if (url) {
          const { data } = await httpPostJson(url, '/v1/memory/propose', candidate);
          emitJson({ ok: true, via: 'http', result: data });
          return 0;
        }
        const runtime = await createStartedRuntime(dataDir);
        try {
          const result = await runtime.memory.propose(candidate);
          emitJson({ ok: true, via: 'local', result });
          return 0;
        } finally {
          await runtime.stop();
        }
      }

      if (sub === 'query') {
        const q = flagStr(flags, 'q', 'query', 'text') ?? positionals.slice(2).join(' ');
        const limit = Number(flags.limit ?? 10);
        const queryInput = { text: q ?? '', q: q ?? '', limit };
        if (url) {
          const { data } = await httpPostJson(url, '/v1/memory/query', queryInput);
          emitJson({ ok: true, via: 'http', result: data });
          return 0;
        }
        const runtime = await createStartedRuntime(dataDir);
        try {
          const result = await runtime.memory.query({ text: q ?? '', limit });
          emitJson({ ok: true, via: 'local', result });
          return 0;
        } finally {
          await runtime.stop();
        }
      }

      err(`未知 memory 子命令: ${sub}`);
      return 1;
    }

    if (cmd === 'task' && (positionals[1] === 'run' || flagBool(flags, 'run'))) {
      const goal = flagStr(flags, 'goal') || 'PIG CLI 默认演示任务';
      const dagFile = flagStr(flags, 'dag');
      let dag: any;
      if (dagFile) {
        const abs = path.resolve(dagFile);
        dag = JSON.parse(fs.readFileSync(abs, 'utf8'));
      } else {
        dag = defaultTaskDag(goal);
      }
      const sync = flagBool(flags, 'sync');
      const url = flagStr(flags, 'url', 'runtime-url', 'runtimeUrl');
      if (url) {
        const { data } = await httpPostJson(url, '/v1/tasks', {
          goal,
          dag,
          run: sync ? 'sync' : true,
        });
        emitJson({ ok: true, via: 'http', result: data });
        return 0;
      }
      const dataDir = resolveDataDir(flags);
      const runtime = await createStartedRuntime(dataDir);
      try {
        const inputRaw = flagStr(flags, 'input');
        const input = inputRaw ? JSON.parse(inputRaw) : undefined;
        const taskId = await runtime.workflow.createTask({
          goal,
          dag: Array.isArray(dag) ? dag : dag?.steps ? dag : dag?.dag ?? dag,
          ...(input !== undefined ? { input } : {}),
        });
        const runResult = await runtime.workflow.executeTask(taskId);
        const task = runtime.workflow.getTask(taskId);
        emitJson({ ok: true, via: 'local', taskId, result: runResult, task });
        return 0;
      } finally {
        await runtime.stop();
      }
    }

    if (cmd === 'preflight') {
      const dataDir = resolveDataDir(flags);
      const offlineRaw = flagStr(flags, 'offline', 'offline-mode', 'offlineMode');
      const allowedModes = new Set(['online', 'internet_offline', 'grid_partition', 'standalone']);
      const offlineMode = offlineRaw && allowedModes.has(offlineRaw) ? offlineRaw : offlineRaw ? 'standalone' : 'online';
      const specFile = flagStr(flags, 'spec');
      const spec = specFile
        ? JSON.parse(fs.readFileSync(path.resolve(specFile), 'utf8'))
        : {
            goal: flagStr(flags, 'goal') || 'CLI 离线 9 项预检',
            expectedDurationSec: 30,
            steps: [
              { stepId: 'local-1', kind: 'transform', capabilityId: 'transform.identity', networkDependency: 'offline' },
            ],
          };
      const runtime = await createStartedRuntime(dataDir);
      try {
        const report = await runtime.preflight.run(spec, { offlineMode: offlineMode as any });
        emitJson(report);
        return 0;
      } finally {
        await runtime.stop();
      }
    }

    if (cmd === 'health') {
      const url = flagStr(flags, 'url', 'runtime-url', 'runtimeUrl');
      if (url) {
        const res = await fetch(`${url.replace(/\/+$/, '')}/health`);
        const body: any = await res.json().catch(() => ({}));
        emitJson({ ok: res.status === 200 && body?.ok === true, status: res.status, health: body });
        return res.status === 200 && body?.ok === true ? 0 : 1;
      }
      const dataDir = resolveDataDir(flags);
      const runtime = await createStartedRuntime(dataDir);
      try {
        const port = flags.port !== undefined ? Number(flags.port) : 0;
        const srv = await runtime.startHttpServer(port, '127.0.0.1');
        const res = await fetch(`${srv.url}/health`);
        const body: any = await res.json();
        emitJson({ ok: res.status === 200 && body?.ok === true, url: srv.url, health: body });
        return res.status === 200 && body?.ok === true ? 0 : 1;
      } finally {
        await runtime.stop();
      }
    }

    if (cmd === 'scenario') {
      const nRaw = positionals[1] ?? flagStr(flags, 'n', 'id');
      const n = Number(nRaw);
      if (!Number.isInteger(n) || n < 1 || n > 15) {
        err(`scenario 需要 1..15 的整数编号，收到: ${String(nRaw)}`);
        return 1;
      }
      const mod = await loadScenariosModule();
      if (typeof mod.runScenario !== 'function') {
        throw new Error('scenarios 模块未导出 runScenario');
      }
      const explicitDir = flagStr(flags, 'dir', 'data-dir', 'dataDir');
      const dataDir = explicitDir
        ? path.resolve(explicitDir)
        : fs.mkdtempSync(path.join(os.tmpdir(), 'pig-scenario-'));
      const runtime = await createStartedRuntime(dataDir);
      let report: any;
      try {
        const mockUrl = flagStr(flags, 'mock-url', 'mockProviderUrl');
        report = await mod.runScenario(runtime, n, mockUrl ? { mockProviderUrl: mockUrl } : undefined);
      } finally {
        await runtime.stop();
        if (!explicitDir) {
          try {
            fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
          } catch {
            /* ignore temp cleanup errors */
          }
        }
      }
      emitJson(report);
      return report?.status === 'failed' ? 1 : 0;
    }

    if (cmd === 'demo') {
      const mod = await loadScenariosModule();
      const dirFlag = flagStr(flags, 'dir', 'data-dir', 'dataDir');
      const summary = typeof mod.runAllScenarios === 'function'
        ? await mod.runAllScenarios(dirFlag ? { dataDir: path.resolve(dirFlag), dir: path.resolve(dirFlag) } : {})
        : await (async () => {
            if (typeof mod.runScenario !== 'function') throw new Error('未导出 runAllScenarios / runScenario');
            const reports: any[] = [];
            for (let i = 1; i <= 15; i++) {
              const dataDir = dirFlag
                ? path.join(path.resolve(dirFlag), `scenario-${i}`)
                : fs.mkdtempSync(path.join(os.tmpdir(), `pig-scenario-${i}-`));
              const rt = await createStartedRuntime(dataDir);
              try {
                reports.push(await mod.runScenario(rt, i));
              } finally {
                await rt.stop();
                if (!dirFlag) {
                  try { fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5 }); } catch { /* ignore */ }
                }
              }
            }
            const passed = reports.filter((r) => r.status === 'passed').length;
            const failed = reports.filter((r) => r.status === 'failed').length;
            const partial = reports.length - passed - failed;
            return { total: reports.length, passed, partial, failed, reports };
          })();

      const reports: any[] = Array.isArray(summary?.reports) ? summary.reports : [];
      if (!flagBool(flags, 'json')) {
        for (const r of reports) {
          const ext = Array.isArray(r.externalParams) && r.externalParams.length > 0 ? r.externalParams.join(', ') : '无外部参数依赖';
          out(`[${r.scenarioId}] ${r.title} -> ${r.status} (${ext})`);
        }
      }
      emitJson(summary);
      const code = Number(summary?.failed ?? 0) > 0 ? 1 : 0;
      process.exitCode = code;
      return code;
    }

    err(`未知命令: ${argv.join(' ')}\n${CLI_HELP}`);
    return 1;
  } catch (error) {
    const e: any = error;
    err(
      JSON.stringify(
        {
          ok: false,
          error: e?.code
            ? { code: e.code, message: e.message, details: e.details }
            : { message: e?.message || String(error) },
        },
        null,
        2,
      ),
    );
    return 1;
  }
}

export async function startMockProvider(opts?: Record<string, unknown>): Promise<any> {
  return (startMockOpenAiServer as any)(opts);
}

export function isMainModule(metaUrl: string = import.meta.url, argv1: string | undefined = process.argv[1]): boolean {
  if (!argv1) return false;
  try {
    return metaUrl === pathToFileURL(path.resolve(argv1)).href;
  } catch {
    return false;
  }
}

if (isMainModule()) {
  runCli(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err) => {
      process.stderr.write(`${(err as Error)?.stack || String(err)}\n`);
      process.exitCode = 1;
    });
}
