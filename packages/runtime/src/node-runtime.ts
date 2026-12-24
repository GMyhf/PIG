import { H2RpcServer } from '@pig/protocol';
/**
 * NodeRuntime — PIG 节点核心总装配。
 * 将 Policy / Vault / Events / Memory / Data / Context / Provider / Energy / Calc /
 * Workflow / Agent / Routine / Display / Connector / Evolution / 平台模块与内置子进程 Unit Host
 * 统一接入 CapabilityRegistry + CapabilityGateway，并提供 HTTP/SSE API 与优雅停机。
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { PigException } from '@pig/contract';
import { SqliteDb, HlcClock } from '@pig/storage';
import { PolicyEngine } from '@pig/policy';
import { CredentialVault } from '@pig/vault';
import { EventBus } from '@pig/events';
import { DataCore } from '@pig/data-core';
import { MemoryCore } from '@pig/memory-core';
import { ContextManager } from '@pig/context';
import { ProviderCore } from '@pig/provider-core';
import { EnergyCore } from '@pig/energy-core';
import { CalcCore } from '@pig/calc-core';
import { WorkflowEngine } from '@pig/workflow-core';
import { RoutineCore } from '@pig/routine-core';
import { AgentCore } from '@pig/agent-core';
import { DisplayCore } from '@pig/display-core';
import { ConnectorManager, createBuiltinConnectors } from '@pig/connector-core';
import * as EvolutionModule from '@pig/evolution-core';

import { LifecycleManager } from './lifecycle.js';
import { SubprocessUnitHost } from './unit-host.js';
import { ModelStore } from './model-store.js';
import { PackageManager } from './package-manager.js';
import { ConnectivityMonitor, OfflinePreflight } from './offline.js';
import { SetupCore } from './setup-core.js';
import { RemoteCore } from './remote-core.js';
import { SearchCore } from './search-core.js';
import { ChatCore } from './chat-core.js';
import { AnalysisCore } from './analysis-core.js';
import { PetOrchestrator, CameraManager } from './pet-camera-core.js';
import { CapabilityRegistry, CapabilityGateway } from './capability.js';
import { MemoryExtractor } from './memory-extractor.js';
import { createPowerPcSampler } from './power-sampler.js';
import { loadOrCreateVaultIdentity } from './setup-core.js';
import { LanDiscovery } from './lan-discovery.js';
import { signRequestHeaders } from './node-transport-auth.js';
import { spawn } from 'node:child_process';
import { PluginEcosystemManager } from './plugin-ecosystem.js';
import { ScenarioBridgeEngine } from './scenario-bridge.js';
import { CoreConfigService } from './core-config.js';
import { CoreInspector } from './core-inspector.js';
import { MobileAuthService } from './mobile-auth.js';
import { RuntimeHttpServer } from './http-server.js';

export interface NodeRuntimeOptions {
  dataDir?: string;
  nodeId?: string;
  config?: Record<string, any>;
  providerConfigs?: any[];
  startHttp?: boolean;
  port?: number;
  policies?: string[];
  logger?: any;
  [key: string]: unknown;
}

const DEFAULT_HASH_MODEL_ID = 'pig-deterministic-hash-1024';

function makeLocalId(prefix: string): string {
  return `${prefix}_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
}

const CODE_EXEC_RUNNER_MJS = `// Self-contained code execution Unit wrapper (pure ESM, spawned per request).
import { spawn } from 'node:child_process';

function buildSpawn(input, ctx) {
  const opts = typeof input === 'string' ? { code: input } : (input || {});
  const lang = String(opts.language || opts.runtime || opts.lang || 'node').toLowerCase();
  const timeoutMs = Math.min(Math.max(50, Number(opts.timeoutMs ?? 15000)), 120000);
  const maxOutputBytes = Math.max(1024, Number(opts.maxOutputBytes ?? 256 * 1024));
  if (opts.command && opts.code === undefined) {
    return {
      command: String(opts.command),
      args: Array.isArray(opts.args) ? opts.args.map(String) : [],
      timeoutMs, maxOutputBytes,
      cwd: opts.cwd || undefined,
      opts,
    };
  }
  const code = String(opts.code ?? opts.script ?? '');
  if (lang.includes('python') || lang === 'py') {
    const exe = opts.pythonBin || (process.platform === 'win32' ? 'python' : 'python3');
    return { command: exe, args: ['-c', code], timeoutMs, maxOutputBytes, cwd: opts.cwd || undefined, opts };
  }
  if (lang === 'bash' || lang === 'sh') {
    return { command: 'bash', args: ['-c', code], timeoutMs, maxOutputBytes, cwd: opts.cwd || undefined, opts };
  }
  return { command: process.execPath, args: ['-e', code], timeoutMs, maxOutputBytes, cwd: opts.cwd || undefined, opts };
}

async function run(input, ctx = {}) {
  const spec = buildSpawn(input, ctx);
  const startedAt = Date.now();
  if (ctx.signal?.aborted) throw new Error('execution aborted before start');
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(spec.command, spec.args, {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        cwd: spec.cwd || undefined,
        env: {
          PATH: process.env.PATH || '',
          SystemRoot: process.env.SystemRoot || '',
          TEMP: process.env.TEMP || osTmp(),
          TMP: process.env.TMP || osTmp(),
          HOME: process.env.HOME || process.env.USERPROFILE || '',
          USERPROFILE: process.env.USERPROFILE || '',
          PIG_UNIT_CHILD: '1',
          ...(spec.opts.cleanEnv === false ? process.env : {}),
          ...(spec.opts.env && typeof spec.opts.env === 'object' ? spec.opts.env : {}),
        },
      });
    } catch (err) {
      resolve({ ok: false, exitCode: -1, stdout: '', stderr: String(err?.message || err), error: String(err?.message || err), durationMs: Date.now() - startedAt });
      return;
    }
    let stdout = '';
    let stderr = '';
    let outBytes = 0;
    let errBytes = 0;
    let timedOut = false;
    let settled = false;

    const finish = (exitCode, signal, extra = {}) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      ctx.signal?.removeEventListener('abort', onAbort);
      resolve({
        ok: exitCode === 0 && !timedOut,
        exitCode,
        code: exitCode,
        signal: signal || null,
        timedOut,
        stdout,
        stderr,
        durationMs: Date.now() - startedAt,
        pid: child.pid,
        ...extra,
      });
    };

    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
    }, spec.timeoutMs);

    const onAbort = () => {
      timedOut = true;
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
    };
    ctx.signal?.addEventListener('abort', onAbort, { once: true });

    child.stdout.on('data', (chunk) => {
      if (outBytes >= spec.maxOutputBytes) return;
      const s = chunk.toString('utf8');
      const remain = spec.maxOutputBytes - outBytes;
      stdout += s.length > remain ? s.slice(0, remain) : s;
      outBytes += Buffer.byteLength(s);
    });
    child.stderr.on('data', (chunk) => {
      if (errBytes >= spec.maxOutputBytes) return;
      const s = chunk.toString('utf8');
      const remain = spec.maxOutputBytes - errBytes;
      stderr += s.length > remain ? s.slice(0, remain) : s;
      errBytes += Buffer.byteLength(s);
    });
    child.on('error', (err) => {
      finish(-1, null, { error: String(err?.message || err), stderr: stderr + String(err?.message || err) });
    });
    child.on('close', (code, signal) => finish(code, signal));
  });
}

function osTmp() {
  try { return process.env.TEMP || '/tmp'; } catch { return '/tmp'; }
}

export const operations = { run, exec: run };
`;

const EMBEDDING_RUNNER_MJS = `// Deterministic offline hash-fallback embedding Unit (dim=1024), pure JS ESM.
import crypto from 'node:crypto';

const DIM = 1024;
const MODEL_ID = 'pig-deterministic-hash-1024';

function tokenize(text) {
  const s = String(text || '').toLowerCase();
  const tokens = [];
  const latin = s.match(/[a-z0-9_]+/g) || [];
  tokens.push(...latin);
  const cjk = s.match(/[\\u3400-\\u9fff]/g) || [];
  tokens.push(...cjk);
  for (let i = 0; i < cjk.length - 1; i++) {
    // Bigrams over adjacent characters in original order for CJK context.
    tokens.push(cjk[i] + cjk[i + 1]);
  }
  if (tokens.length === 0 && s.trim()) tokens.push(s.trim());
  return tokens;
}

function embedOne(text) {
  const vec = new Float64Array(DIM);
  for (const tok of tokenize(text)) {
    const h = crypto.createHash('sha256').update(tok).digest();
    for (let k = 0; k < 4; k += 2) {
      const idx = h.readUInt16BE(k * 3) % DIM;
      const sign = (h[k * 3 + 2] & 1) === 0 ? 1 : -1;
      vec[idx] += sign * 1.0;
    }
  }
  let norm = 0;
  for (let i = 0; i < DIM; i++) norm += vec[i] * vec[i];
  norm = Math.sqrt(norm) || 1;
  const out = new Array(DIM);
  for (let i = 0; i < DIM; i++) out[i] = vec[i] / norm;
  return out;
}

async function embed(input) {
  const texts = Array.isArray(input)
    ? input
    : Array.isArray(input?.texts)
      ? input.texts
      : [typeof input === 'string' ? input : (input?.text ?? '')];
  const vectors = texts.map((t) => embedOne(String(t ?? '')));
  return { vectors, dim: DIM, modelId: MODEL_ID, backend: 'hash-fallback' };
}

export const operations = { embed, run: embed };
`;

const ECHO_RUNNER_MJS = `// Minimal echo/test Unit for subprocess recovery & IPC verification.
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function run(input) {
  if (input && input.crash === true) {
    const err = new Error('intentional echo crash');
    err.code = 'PIG_UPSTREAM_ERROR';
    throw err;
  }
  if (input && typeof input.sleepMs === 'number') {
    await sleep(Math.min(Math.max(0, input.sleepMs), 60000));
  }
  return { ok: true, echo: input ?? null, pid: process.pid, timestamp: Date.now() };
}

async function sleepOp(input) {
  const ms = Math.min(Math.max(0, Number(input?.ms ?? 100)), 60000);
  await sleep(ms);
  return { ok: true, sleptMs: ms, pid: process.pid };
}

export const operations = { run, echo: run, sleep: sleepOp };
`;

const EvolutionFallback = class EvolutionCoreFallback {
  opts: Record<string, unknown>;
  constructor(opts: Record<string, unknown> = {}) {
    this.opts = opts;
  }
};

function toMemoryCandidate(m: any): Record<string, unknown> {
  return {
    fullText: m.body ?? m.text ?? m.fullText ?? '',
    body: m.body ?? m.fullText ?? '',
    text: m.body ?? m.fullText ?? '',
    summary: m.summary ?? m.body ?? '',
    summaryText: m.summary ?? m.body ?? '',
    kind: m.kind,
    maturity: m.maturity,
    sourceKind: m.sourceKind,
    dataFlow: m.dataFlow ?? m.attrs?.dataFlow,
    confidence: m.confidence,
    ref: m.memoryId ? `memory:${m.memoryId}` : m.ref,
    memoryId: m.memoryId,
    rev: m.rev,
    score: m.score,
    priorityScore: typeof m.score === 'number' ? Math.round(m.score * 100) : 50,
  };
}

function resolveBundledPluginsDir(): string {
  const candidates = [
    path.resolve(process.cwd(), 'plugins', 'official'),
  ];
  try {
    let dir = path.dirname(fileURLToPath(import.meta.url));
    for (let i = 0; i < 6; i++) {
      candidates.push(path.join(dir, 'plugins', 'official'));
      dir = path.dirname(dir);
    }
  } catch { /* ignore */ }
  for (const c of candidates) {
    try { if (fs.existsSync(c)) return c; } catch { /* ignore */ }
  }
  return candidates[0];
}

export class NodeRuntime {
  readonly dataDir: string;
  readonly nodeId: string;
  readonly config: Record<string, any>;
  readonly embeddingModelId: string;
  private transformersEmbeddingHost?: SubprocessUnitHost;
  private asrUnitHost?: SubprocessUnitHost;
  readonly logger: any;

  readonly db: SqliteDb;
  readonly memoryDb: SqliteDb;
  readonly hlc: HlcClock;
  readonly policy: PolicyEngine;
  readonly vault: CredentialVault;
  readonly events: EventBus;
  readonly lifecycle: LifecycleManager;

  readonly capabilities: CapabilityRegistry;
  readonly registry: CapabilityRegistry;
  readonly gateway: CapabilityGateway;

  readonly memory: MemoryCore;
  readonly data: DataCore;
  readonly context: ContextManager;
  readonly provider: ProviderCore;
  readonly energy: EnergyCore;
  readonly calc: CalcCore;
  readonly workflow: WorkflowEngine;
  readonly agent: AgentCore;
  readonly routine: RoutineCore;
  readonly display: DisplayCore;
  readonly connector: ConnectorManager;
  readonly evolution: any;

  readonly modelStore: ModelStore;
  readonly packageManager: PackageManager;
  readonly connectivity: ConnectivityMonitor;
  readonly preflight: OfflinePreflight;

  readonly setup: SetupCore;
  readonly remote: RemoteCore;
  readonly search: SearchCore;
  readonly chat: ChatCore;
  readonly analysis: AnalysisCore;
  readonly memoryExtractor: MemoryExtractor;
  readonly pet: PetOrchestrator;
  readonly camera: CameraManager;
  readonly discoveredLanPeers: Map<string, Record<string, unknown>> = new Map();
  pluginEcosystem!: PluginEcosystemManager;
  scenarioBridge!: ScenarioBridgeEngine;
  coreConfig!: CoreConfigService;
  coreInspector!: CoreInspector;
  mobileAuth!: MobileAuthService;
  lanDiscovery?: LanDiscovery;
  private calcProbeTimer?: NodeJS.Timeout;

  readonly unitWrappersDir: string;
  codeExecHost: SubprocessUnitHost;
  embeddingHost: SubprocessUnitHost;
  echoHost: SubprocessUnitHost;
  readonly unitHosts: SubprocessUnitHost[] = [];
  readonly unitHostMap: Record<string, SubprocessUnitHost> = {};

  httpServer?: RuntimeHttpServer;
  private l2RpcServer?: H2RpcServer;
  l2RpcUrl?: string;
  httpUrl?: string;
  httpPort?: number;

  private readonly providerConfigsOpt?: any[];
  private readonly startHttpOpt: boolean;
  private readonly portOpt?: number;
  private readonly policiesOpt?: string[];
  private started = false;
  private startPromise?: Promise<this>;
  private builtinsRegistered = false;
  private lifecycleRegistered = false;
  private stopPromise?: Promise<void>;

  constructor(opts: NodeRuntimeOptions = {}) {
    this.dataDir = path.resolve(opts.dataDir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'pig-runtime-')));
    fs.mkdirSync(this.dataDir, { recursive: true });
    this.nodeId = opts.nodeId ?? (typeof opts.config?.nodeId === 'string' ? opts.config.nodeId : makeLocalId('node'));
    this.config = {
      quietHours: { start: '23:00', end: '08:00' },
      providers: [],
      ...(opts.config ?? {}),
    };
    this.logger = opts.logger ?? { info() {}, warn() {}, error() {}, debug() {} };
    this.providerConfigsOpt = opts.providerConfigs;
    this.startHttpOpt = opts.startHttp ?? Boolean(this.config.startHttp);
    this.portOpt = opts.port ?? (typeof this.config.port === 'number' ? this.config.port : undefined);
    this.policiesOpt = opts.policies ?? (Array.isArray(this.config.policies) ? this.config.policies : undefined);

    this.db = new SqliteDb(path.join(this.dataDir, 'runtime.db'));
    this.memoryDb = new SqliteDb(path.join(this.dataDir, 'memory.db'));
    this.hlc = new HlcClock(this.nodeId);

    // Persistent node identity keypair (Ed25519) for RemoteCore and PolicyEngine permit signing.
    const identityFile = path.join(this.dataDir, 'node-identity.json');
    let publicKeyPem: string;
    let privateKeyPem: string;
    try {
      if (fs.existsSync(identityFile)) {
        const saved = JSON.parse(fs.readFileSync(identityFile, 'utf8'));
        publicKeyPem = saved.publicKeyPem;
        privateKeyPem = saved.privateKeyPem;
      } else {
        throw new Error('missing');
      }
      crypto.createPrivateKey(privateKeyPem);
    } catch {
      const pair = crypto.generateKeyPairSync('ed25519');
      publicKeyPem = pair.publicKey.export({ type: 'spki', format: 'pem' }).toString();
      privateKeyPem = pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
      fs.writeFileSync(identityFile, JSON.stringify({ publicKeyPem, privateKeyPem }, null, 2), { mode: 0o600 });
    }

    this.vault = new CredentialVault({ dir: path.join(this.dataDir, 'vault'), protection: 'file_key' });
    try {
      // 真实 Windows DPAPI 保护迁移（自检失败或非 Windows 自动安全保留 file_key；已在副本实测原秘密保留）
      if ((this.vault as any).getProtectionMeta?.().effectiveProtection !== 'dpapi') (this.vault as any).upgradeProtection?.('dpapi');
    } catch { /* non-fatal: keep file_key */ }
    try {
      // SetupCore 与 NodeRuntime 共用同一身份密钥（存入 Vault，保持既有公钥不变）
      loadOrCreateVaultIdentity(this.vault, this.dataDir);
    } catch { /* non-fatal */ }
    this.policy = new PolicyEngine({
      db: this.db,
      keyPair: { publicKeyPem, privateKeyPem },
      ...(this.policiesOpt !== undefined ? { policies: this.policiesOpt } : {}),
    });
    this.events = new EventBus({ db: this.db, nodeId: this.nodeId });
    this.lifecycle = new LifecycleManager();

    this.capabilities = new CapabilityRegistry(this.nodeId);
    this.registry = this.capabilities;
    this.gateway = new CapabilityGateway({
      registry: this.capabilities,
      policy: this.policy,
      localNodeId: this.nodeId,
      events: this.events,
    });

    // 本地已下载模型自动发现：优先 data/models/<key>，其次工作区缓存 .poc-cache/models/<key>，并建立 junction 让 ModelStore 可识别
    const repoRoot = path.resolve(this.dataDir, '..');
    const cacheModels = path.join(repoRoot, '.poc-cache', 'models');
    const modelsDir = path.join(this.dataDir, 'models');
    fs.mkdirSync(modelsDir, { recursive: true });
    const linkCachedModel = (key: string, marker: string): string => {
      const localDir = path.join(modelsDir, key);
      if (fs.existsSync(path.join(localDir, marker))) return localDir;
      const cachedDir = path.join(cacheModels, key);
      if (fs.existsSync(path.join(cachedDir, marker))) {
        try {
          if (!fs.existsSync(localDir)) fs.symlinkSync(cachedDir, localDir, 'junction');
          return localDir;
        } catch { return cachedDir; }
      }
      return localDir;
    };
    const bgeResolvedDir = linkCachedModel('embedding-bge-m3-q8', 'config.json');
    const asrResolvedDir = linkCachedModel('asr-paraformer-zh-int8', 'model.int8.onnx');
    const asrCfg = (this.config as Record<string, any>).asr ?? {};
    const embCfg = (this.config as Record<string, any>).embedding ?? {};

    // transformers.js 运行库路径（隔离目录安装，核心包零原生依赖）
    let tfMjsPath = String(embCfg.modulePath || '');
    if (!tfMjsPath || !fs.existsSync(tfMjsPath)) {
      const cand = path.join(repoRoot, '.poc-cache', 'embedding-runtime', 'node_modules', '@huggingface', 'transformers', 'dist', 'transformers.node.mjs');
      if (fs.existsSync(cand)) tfMjsPath = cand;
    }
    const bgeModelReady = fs.existsSync(path.join(bgeResolvedDir, 'config.json')) || fs.existsSync(path.join(bgeResolvedDir, 'onnx'));
    const useTransformersEmbed = embCfg.backend !== 'hash-fallback'
      && (embCfg.backend === 'transformers' || (bgeModelReady && Boolean(tfMjsPath)));
    this.embeddingModelId = useTransformersEmbed ? String(embCfg.modelId || 'Xenova/bge-m3') : DEFAULT_HASH_MODEL_ID;
    if (useTransformersEmbed) {
      const bgeModelDir = bgeResolvedDir;
      let unitEntryPath = '';
      try {
        unitEntryPath = pathToFileURL(createRequire(import.meta.url).resolve('@pig/unit-embedding-bge')).href;
      } catch {
        unitEntryPath = pathToFileURL(path.resolve(process.cwd(), 'units/embedding-bge/dist/index.js')).href;
      }
      const tfWrapperPath = path.join(this.dataDir, 'unit-wrappers', 'embedding-transformers-runner.mjs');
      fs.mkdirSync(path.dirname(tfWrapperPath), { recursive: true });
      fs.writeFileSync(tfWrapperPath, [
        `import { EmbeddingBgeUnit } from ${JSON.stringify(unitEntryPath)};`,
        'let unit = null;',
        'export async function run(input) {',
        '  if (!unit) unit = new EmbeddingBgeUnit({ backend: "transformers", modelDir: ' + JSON.stringify(bgeModelDir) + ' });',
        '  const vecs = await unit.embed(input.texts);',
        '  return { vectors: vecs.map(v => Array.from(v)), dim: vecs[0]?.length ?? 0, modelId: unit.getModelId(), backend: "transformers" };',
        '}',
      ].join('\n'), 'utf8');
      this.transformersEmbeddingHost = new SubprocessUnitHost({
        unitId: 'embedding-bge-transformers',
        entryPath: tfWrapperPath,
        modelDir: bgeModelDir,
        requestTimeoutMs: 120_000,
        env: tfMjsPath ? { PIG_TRANSFORMERS_MODULE_PATH: pathToFileURL(tfMjsPath).href } : {},
      });
      this.unitHosts.push(this.transformersEmbeddingHost);
    }

    // MemoryCore on its dedicated memory.db; embedder calls Gateway -> subprocess embedding unit,
    // and degrades cleanly to BM25 ([] returned) if embedding is unavailable.
    this.memory = new MemoryCore({
      db: this.memoryDb,
      nodeId: this.nodeId,
      hlc: this.hlc,
      embeddingModelId: this.embeddingModelId,
      embedder: async (texts: string[]): Promise<Float32Array[]> => {
        if (this.transformersEmbeddingHost) {
          try {
            const r: any = await this.transformersEmbeddingHost.execute({ texts }, { timeoutMs: 30000, idempotent: true });
            const vectors = r?.vectors;
            if (!Array.isArray(vectors) || vectors.length === 0) return [];
            return vectors.map((v: any) => new Float32Array(v));
          } catch (err) {
            try { this.logger?.warn?.({ err: String((err as Error)?.message ?? err) }, 'transformers embedding backend unavailable; falling back to BM25 channel'); } catch { /* ignore */ }
            return []; // BM25 fallback remains available when neural model missing/unavailable
          }
        }
        try {
          const res: any = await this.gateway.invoke(
            'ai.pig.embedding.embed',
            { texts },
            { timeoutMs: 8000, silent: true },
          );
          const vectors = Array.isArray(res) ? res : res?.vectors;
          if (!Array.isArray(vectors) || vectors.length === 0) return [];
          return vectors.map((v: any) =>
            v instanceof Float32Array ? v : new Float32Array(Array.isArray(v) ? v : Array.from((v ?? []) as ArrayLike<number>)),
          );
        } catch {
          return [];
        }
      },
    });

    this.data = new DataCore({
      dir: path.join(this.dataDir, 'data-core'), nodeId: this.nodeId, hlc: this.hlc,
      policy: this.policy,
      embed: async (texts: string[]) => {
        try {
          const r: any = await this.gateway.invoke('ai.pig.embedding.embed', { texts }, { timeoutMs: 30000, silent: true });
          const vecs = r?.vectors ?? r;
          return Array.isArray(vecs) ? vecs.map((v: any) => Array.from(v as ArrayLike<number>)) : [];
        } catch { return []; }
      },
    } as any);

    this.context = new ContextManager({
      nodeId: this.nodeId,
      sourceTimeoutMs: Number(this.config.sourceTimeoutMs ?? 2500),
      snapshotsDir: path.join(this.dataDir, 'context-snapshots'),
      memoryCoreSource: async () => {
        const items = this.memory.queryCoreSlot({ limit: 50 });
        return items.map(toMemoryCandidate);
      },
      memoryRecallSource: async (input: any) => {
        const queryText = String(input?.query ?? input?.text ?? '');
        const results = await this.memory.query({ text: queryText, limit: input?.limit ?? 12 });
        return results.map(toMemoryCandidate);
      },
      knowledgeSource: async (input: any) => {
        try {
          const hits: any = this.data.search({ query: String(input?.query ?? ''), limit: input?.limit ?? 12 });
          const arr: any[] = Array.isArray(hits) ? hits : (hits?.results ?? hits?.items ?? []);
          return arr
            .map((h) => {
              const fullText = String(h.text || h.snippet || h.body || '');
              return {
                fullText,
                body: fullText,
                text: fullText,
                summary: h.title || h.logicalPath || h.snippet || '',
                ref: h.namespace && h.objectId ? `pig://${h.namespace}/${h.objectId}` : String(h.objectId || ''),
                kind: 'document',
                score: h.score,
                priorityScore: Math.round((Number(h.score) || 0) * 20),
              };
            })
            .filter((c) => c.fullText);
        } catch {
          return [];
        }
      },
      skillSource: async (input: any) => {
        try {
          const cards: any = this.memory.skillListCandidates({
            contextSummary: String(input?.query ?? ''),
            limit: 8,
          });
          const arr: any[] = Array.isArray(cards) ? cards : (cards?.items ?? cards?.results ?? []);
          return arr.map((c) => ({
            ...c,
            fullText: String(c.fullText || c.description || c.name || ''),
            summary: c.description || c.summary || '',
          }));
        } catch {
          return [];
        }
      },
      taskSource: async () => {
        try {
          const tasks = this.workflow.listTasks().slice(-5);
          return tasks.map((t: any) => ({
            fullText: `任务 ${t.taskId}（${t.status}）：${t.goal}`,
            summary: `任务状态 ${t.status}：${t.goal}`,
            ref: `task:${t.taskId}`,
            kind: 'task',
            maturity: 'provisional',
          }));
        } catch {
          return [];
        }
      },
    });

    this.provider = new ProviderCore({
      configs: this.providerConfigsOpt ?? this.config.providers ?? [],
      vault: this.vault,
      policy: this.policy,
      events: this.events,
    });
    this.energy = new EnergyCore({ nodeId: this.nodeId, db: this.db });
    try {
      (this.energy as any).setPowerSampler(createPowerPcSampler({ nodeId: this.nodeId }) as any);
    } catch { /* keep snapshot/report fallback */ }
    this.calc = new CalcCore({ nodeId: this.nodeId, energy: this.energy, gateway: this.gateway, db: this.db });
    (this.gateway as any).calc = this.calc;
    (this.gateway as any).energy = this.energy;
    try { void (this.calc as any).probeLocalResources?.()?.catch?.(() => {}); } catch { /* non-fatal */ }

    // Policy enforcement is centralized in CapabilityGateway (single place that checks descriptor
    // riskClass/permissions and atomically consumes Once permits). Not passing policy here avoids
    // double policy evaluation and prevents Workflow's pre-check (read_only under implicit-deny Cedar)
    // from suspending ordinary non-risky capability DAG steps.
    this.workflow = new WorkflowEngine({
      db: this.db,
      gateway: this.gateway,
      policy: undefined,
      events: this.events,
      provider: this.provider,
      nodeId: this.nodeId,
      dataCore: this.data,
    });
    this.agent = new AgentCore({
      nodeId: this.nodeId,
      gateway: this.gateway,
      provider: this.provider,
      policy: this.policy,
      memory: this.memory,
      context: this.context,
      workflow: this.workflow,
      events: this.events,
      db: this.db,
      dataDir: path.join(this.dataDir, 'agent'),
    });
    this.routine = new RoutineCore({
      db: this.db,
      events: this.events,
      workflow: this.workflow,
      gateway: this.gateway,
      quietHours: this.config.quietHours,
      onReminder: async (info: any) => {
        // 纯提醒规则到点经 DisplayCore（内部再走 Life 免打扰/冷却抑制链）真实投递
        await this.display.sendNotification({
          title: info.title || 'PIG 日程提醒', body: info.body, category: 'schedule', urgency: info.urgency || 'normal',
        });
      },
    } as any);
    this.display = new DisplayCore({
      db: this.db,
      events: this.events,
      routine: this.routine,
      policy: this.policy,
    });
    this.connector = new ConnectorManager({
      nodeId: this.nodeId,
      policy: this.policy,
      vault: this.vault,
      gateway: this.gateway,
      events: this.events,
      db: this.db,
      connectorsDir: path.join(this.dataDir, 'connectors'),
      registerCapability: (capId: string, handler: any) => {
        this.registerConnectorGatewayCapability(capId, handler);
      },
    } as any);
    try {
      if (typeof createBuiltinConnectors === 'function') {
        const builtins = createBuiltinConnectors({ fileAllowedRoots: [this.dataDir, process.cwd()] }) || [];
        for (const mod of builtins) {
          try {
            this.connector.registerBuiltinConnector(mod);
          } catch (err) {
            this.logger.warn?.({ err }, 'builtin connector registration skipped');
          }
        }
      }
    } catch (err) {
      this.logger.warn?.({ err }, 'createBuiltinConnectors unavailable');
    }

    // 兜底确保所有已注册 connector 的 op（含 search）都进了能力网关（official_plugin）
    try {
      for (const d of (this.connector.listCapabilityDescriptors?.() || []) as any[]) {
        if (!this.capabilities.resolve(d.capabilityId, this.nodeId)) {
          const capId = d.capabilityId;
          this.registerConnectorGatewayCapability(capId, (input: any, ctx: any) => this.connector.executeOp(d.connectorId, d.opId, input, { ...ctx, policyEnforcedByGateway: true }));
        }
      }
    } catch { /* non-fatal */ }

    const EvolutionCtor: any = (EvolutionModule as any).EvolutionCore ?? EvolutionFallback;
    this.evolution = new EvolutionCtor({
      db: this.db,
      provider: this.provider,
      connectorManager: this.connector,
      policy: this.policy,
      dataDir: path.join(this.dataDir, 'evolution'),
    });
    try {
      (this.connector as any).setOutcomeListener?.((info: any) => {
        if (info?.errorCode === 'CONNECTOR_NOT_FOUND') return;
        void Promise.resolve((this.evolution as any)?.recordConnectorOutcome?.(info)).catch(() => {});
      });
    } catch { /* non-fatal */ }

    this.modelStore = new ModelStore({ modelsDir: path.join(this.dataDir, 'models') });
    this.packageManager = new PackageManager({ unitsDir: path.join(this.dataDir, 'units') });
    this.connectivity = new ConnectivityMonitor({ nodeId: this.nodeId });
    this.connectivity.setMode('online');
    this.preflight = new OfflinePreflight({
      energy: this.energy,
      modelStore: this.modelStore,
      dataCore: this.data,
      calc: this.calc,
      platformCheck: () => ({ ok: this.setup.checkEnvironment().ok }),
      nodeId: this.nodeId,
    });

    this.setup = new SetupCore({ nodeId: this.nodeId, vault: this.vault });
    this.remote = new RemoteCore({
      nodeId: this.nodeId,
      publicKeyPem,
      privateKeyPem,
      dataDir: path.join(this.dataDir, 'remote'),
      db: this.db,
    });
    this.search = new SearchCore({ dataCore: this.data, memory: this.memory, connectorManager: this.connector });
    this.chat = new ChatCore({
      db: this.db,
      dataDir: path.join(this.dataDir, 'chat'),
      dataCore: this.data,
      events: this.events,
      provider: this.provider,
      memory: this.memory,
    } as any);
    this.analysis = new AnalysisCore({ provider: this.provider });
    this.memoryExtractor = new MemoryExtractor({ provider: this.provider, memory: this.memory, dataCore: this.data } as any);
    this.pet = new PetOrchestrator({ policy: this.policy });
    try {
      (this.pet as any).setVoiceHandlers?.({
        asr: async (audioBase64: string) => ({ text: await this.transcribeWav({ audioBase64 }) }),
        chat: async (text: string) => (await this.chat.chat({ text })).reply,
      });
    } catch { /* non-fatal */ }
    this.camera = new CameraManager({ idleTimeoutMs: 120_000, dataCore: this.data, policy: this.policy } as any);
    try {
      (this.gateway as any).signRemoteRequest = (method: string, url: string, bodyObj: unknown) => {
        const u = new URL(url);
        // 仅对已 SAS 互信的对端附带签名头（未互信对端保持兼容，非 loopback 服务端仍强制要求签名）
        const bodyTarget = String((bodyObj as any)?.targetNodeId || '');
        const peers = (this.remote as any).getPeers?.() || [];
        const trusted = peers.find((p: any) => p.sasVerified && (
          (bodyTarget && p.nodeId === bodyTarget) ||
          (Array.isArray(p.endpoints) && p.endpoints.some((ep: any) => String(ep?.url || ep).includes(u.host)))
        ));
        if (!trusted && !(this.config as any).requireSignedRemote) return {};
        const pathname = u.pathname;
        return signRequestHeaders(this.remote, pathname, bodyObj, { method }) as unknown as Record<string, string>;
      };
    } catch { /* non-fatal */ }

    // Subprocess Unit Hosts (lazy fork on first execute; pre-started in start()).
    this.unitWrappersDir = path.join(this.dataDir, 'unit-wrappers');
    this.codeExecHost = new SubprocessUnitHost({
      unitId: 'code-exec',
      entryPath: path.join(this.unitWrappersDir, 'code-exec-runner.mjs'),
      capabilities: ['compute.code.exec'],
      requestTimeoutMs: 30_000,
      maxRestartsPerWindow: 5,
    });
    this.embeddingHost = new SubprocessUnitHost({
      unitId: 'embedding-bge',
      entryPath: path.join(this.unitWrappersDir, 'embedding-runner.mjs'),
      capabilities: ['ai.pig.embedding.embed'],
      requestTimeoutMs: 15_000,
      maxRestartsPerWindow: 5,
    });
    this.echoHost = new SubprocessUnitHost({
      unitId: 'echo-unit',
      entryPath: path.join(this.unitWrappersDir, 'echo-runner.mjs'),
      capabilities: ['unit.echo'],
      requestTimeoutMs: 15_000,
      maxRestartsPerWindow: 5,
    });
    this.unitHosts.push(this.codeExecHost, this.embeddingHost, this.echoHost);
    this.unitHostMap['code-exec'] = this.codeExecHost;
    this.unitHostMap['embedding-bge'] = this.embeddingHost;
    this.unitHostMap['echo-unit'] = this.echoHost;

    // 真实本地 Paraformer ASR（sherpa-onnx 原生 ONNX，隔离子进程；仅当模型与原生库都在本机时才挂载）
    const asrModelDir = asrResolvedDir;
    const sherpaPkgDir = String(asrCfg.sherpaDir || path.join(repoRoot, '.poc-cache', 'sherpa-runtime', 'node_modules', 'sherpa-onnx-node'));
    let sherpaMain = '';
    try {
      if (fs.existsSync(path.join(sherpaPkgDir, 'package.json'))) {
        sherpaMain = createRequire(path.join(sherpaPkgDir, 'package.json')).resolve('sherpa-onnx-node');
      }
    } catch { sherpaMain = ''; }
    if (fs.existsSync(path.join(asrModelDir, 'model.int8.onnx')) && sherpaMain) {
      const asrEntryUrl = pathToFileURL(path.resolve(process.cwd(), 'units/asr-paraformer/dist/index.js')).href;
      const wrapperPath = path.join(this.unitWrappersDir, 'asr-sherpa-runner.mjs');
      fs.writeFileSync(wrapperPath, [
        `import { AsrParaformerUnit } from ${JSON.stringify(asrEntryUrl)};`,
        'let unit = null;',
        'export async function run(input, ctx) {',
        '  if (!unit) unit = new AsrParaformerUnit({ backend: "sherpa", numThreads: 2 });',
        '  return unit.run({ ...input, backend: "sherpa" }, { modelDir: ctx?.modelDir || input?.modelDir, signal: ctx?.signal });',
        '}',
      ].join('\n'), 'utf8');
      this.asrUnitHost = new SubprocessUnitHost({
        unitId: 'asr-paraformer-real-onnx',
        entryPath: wrapperPath,
        modelDir: asrModelDir,
        capabilities: ['ai.pig.asr.transcribe'],
        requestTimeoutMs: 120_000,
        env: { PIG_SHERPA_MODULE_PATH: pathToFileURL(sherpaMain).href },
      });
      this.unitHosts.push(this.asrUnitHost);
    }
    this.initializeEcosystemServices();
  }

  private writeUnitWrappers(): void {
    fs.mkdirSync(this.unitWrappersDir, { recursive: true });
    fs.writeFileSync(path.join(this.unitWrappersDir, 'code-exec-runner.mjs'), CODE_EXEC_RUNNER_MJS, 'utf8');
    fs.writeFileSync(path.join(this.unitWrappersDir, 'embedding-runner.mjs'), EMBEDDING_RUNNER_MJS, 'utf8');
    fs.writeFileSync(path.join(this.unitWrappersDir, 'echo-runner.mjs'), ECHO_RUNNER_MJS, 'utf8');
  }

  private initializeEcosystemServices(): void {
    // ---- 生态、Core 可视化/配置与移动鉴权服务（Lead 集成） ----
    this.mobileAuth = new MobileAuthService({ db: this.db, nodeId: this.nodeId, dataDir: this.dataDir });
    this.coreConfig = new CoreConfigService({ dataDir: this.dataDir, runtime: this });
    this.coreInspector = new CoreInspector({ runtime: this });
    const transcribeBridge = async (wavOrObj: any): Promise<string> => {
      let inp: any = {};
      if (typeof wavOrObj === 'string') {
        if (wavOrObj.startsWith('data:audio')) inp.audioBase64 = wavOrObj.replace(/^data:audio\/[^;]+;base64,/, '');
        else if (!wavOrObj.includes('\\') && !wavOrObj.includes('/') && !fs.existsSync(wavOrObj) && wavOrObj.length > 64) inp.audioBase64 = wavOrObj;
        else inp.wavPath = wavOrObj;
      } else if (Buffer.isBuffer(wavOrObj)) inp.audioBase64 = wavOrObj.toString('base64');
      else inp = wavOrObj || {};
      return this.transcribeWav(inp);
    };
    this.pluginEcosystem = new PluginEcosystemManager({
      dataDir: this.dataDir,
      nodeId: this.nodeId,
      vault: this.vault,
      capabilities: this.capabilities,
      gateway: this.gateway,
      bundledDir: resolveBundledPluginsDir(),
      runtimeServices: {
        dataCore: this.data,
        memory: this.memory,
        provider: this.provider,
        chat: this.chat,
        gateway: this.gateway,
        workflow: this.workflow,
        routine: this.routine,
        vault: this.vault,
        policy: this.policy,
        transcribeWav: transcribeBridge,
        asrTranscribe: transcribeBridge,
        ttsSynthesize: (text: string) => this.synthesizeTtsWav(text),
      },
    });
    this.scenarioBridge = new ScenarioBridgeEngine({ runtime: this, pluginEcosystem: this.pluginEcosystem, bundledPluginsDir: resolveBundledPluginsDir() });
  }



  /** Windows 本地 SAPI 语音合成输出 WAV 字节（供统一语音插件 TTS 服务与多平台客户端返回音频使用）。 */
  synthesizeTtsWav(text: string, voiceRegex = 'Chinese|Huihui|Yaoyao|zh-CN'): Promise<{ audioBase64: string | null; format: 'wav'; engine?: string; ttsUnavailable?: boolean; reason?: string }> {
    const clean = String(text || '').replace(/[*#`~>\[\]]/g, '').trim().slice(0, 600);
    if (!clean || process.platform !== 'win32') return Promise.resolve({ audioBase64: null, format: 'wav', ttsUnavailable: true, reason: 'non_windows_or_empty' });
    const dir = path.join(this.dataDir, 'voice', 'tts');
    fs.mkdirSync(dir, { recursive: true });
    const outFile = path.join(dir, `tts_${Date.now()}_${crypto.randomBytes(3).toString('hex')}.wav`);
    const esc = clean.replace(/'/g, "''");
    const rxEsc = String(voiceRegex || 'Chinese|Huihui').replace(/'/g, '');
    const ps = [
      '$ErrorActionPreference = "Stop"',
      '$v = New-Object -ComObject SAPI.SpVoice',
      `$rx = '${rxEsc}'`,
      '$vs = $v.GetVoices()',
      'foreach ($vo in $vs) { if ($vo.GetDescription() -match $rx) { $v.Voice = $vo; break } }',
      `$s = New-Object -ComObject SAPI.SpFileStream`,
      `$s.Open('${outFile}', 3, $false)`,
      '$v.AudioOutputStream = $s',
      `$null = $v.Speak('${esc}')`,
      '$s.Close()',
    ].join('; ');
    return new Promise((resolve) => {
      const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      let stderr = '';
      child.stderr?.on('data', (d) => { stderr += String(d); });
      const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* ignore */ } }, 30_000);
      const finish = (code: number | null) => {
        clearTimeout(timer);
        try {
          if (code === 0 && fs.existsSync(outFile) && fs.statSync(outFile).size > 44) {
            const b64 = fs.readFileSync(outFile).toString('base64');
            fs.rmSync(outFile, { force: true });
            resolve({ audioBase64: b64, format: 'wav', engine: 'sapi' });
            return;
          }
        } catch { /* ignore */ }
        try { fs.rmSync(outFile, { force: true }); } catch { /* ignore */ }
        resolve({ audioBase64: null, format: 'wav', ttsUnavailable: true, reason: (stderr || `sapi_exit_${code}`).slice(0, 160) });
      };
      child.once('error', () => finish(null));
      child.once('exit', (code) => finish(code));
    });
  }

  registerCapability(
    descriptor: Record<string, any> & { capabilityId: string },
    calcOpts?: { networkDependency?: string; modelReady?: boolean },
  ): void {
    this.capabilities.register(descriptor);
    try {
      this.calc.registerCapability(this.nodeId, {
        capabilityId: descriptor.capabilityId,
        networkDependency: (calcOpts?.networkDependency ?? descriptor.networkDependency ?? 'offline_capable') as string,
        modelReady: calcOpts?.modelReady ?? true,
      } as any);
    } catch (err) {
      this.logger.warn?.({ err, capabilityId: descriptor.capabilityId }, 'calc.registerCapability skipped');
    }
  }

  private registerConnectorGatewayCapability(capId: string, handler: (input: any, ctx?: any) => any): void {
    let desc: any;
    try { desc = (this.connector?.listCapabilityDescriptors?.() || []).find((x: any) => x.capabilityId === capId); } catch { /* ignore */ }
    const rcRaw = String(desc?.riskClass || 'local_write');
    const riskClass = rcRaw === 'read_only' ? 'read_only' : (rcRaw === 'irreversible' ? 'irreversible' : 'local_write');
    this.registerCapability({
      capabilityId: capId,
      riskClass,
      deliveryClass: 'official_plugin',
      timeoutMs: 30_000,
      handler: async (input: any, ctx: any) => {
        const r: any = await handler(input, { ...ctx, policyEnforcedByGateway: true });
        if (r && typeof r === 'object' && r.ok === false) {
          throw new PigException(String(r.error?.code || r.code || 'PIG_UPSTREAM_ERROR'), String(r.error?.message || r.message || `Connector ${capId} 执行失败`), { details: r.error ?? r });
        }
        return r && typeof r === 'object' && 'output' in r ? r.output : r;
      },
    }, { networkDependency: 'online_optional' });
  }

  /** 语音转写公共入口：支持 wavPath 或 audioBase64（自动落盘 wav 交给真实 sherpa 子进程）。 */
  async transcribeWav(input: { wavPath?: string; audioBase64?: string }): Promise<string> {
    let wavPath = input.wavPath;
    if (!wavPath && input.audioBase64) {
      const cleanB64 = input.audioBase64.replace(/^data:audio\/[^;]+;base64,/, '');
      const dir = path.join(this.dataDir, 'voice');
      fs.mkdirSync(dir, { recursive: true });
      wavPath = path.join(dir, `asr_${Date.now()}_${crypto.randomBytes(3).toString('hex')}.wav`);
      fs.writeFileSync(wavPath, Buffer.from(cleanB64, 'base64'));
    }
    if (!wavPath) throw new PigException('PIG_INVALID_ARGUMENT', '语音转写需要 wavPath 或 audioBase64');
    const out: any = await this.gateway.invoke('ai.pig.asr.transcribe', { wavPath }, { timeoutMs: 120_000 });
    return String(out?.text ?? out?.transcript ?? '').trim();
  }

  private registerBuiltinCapabilities(): void {
    if (this.builtinsRegistered) return;
    this.builtinsRegistered = true;

    // Memory / Data / Context local core capabilities (smooth default local calls).
    this.registerCapability({ capabilityId: 'memory.propose', riskClass: 'read_only', handler: (input: any) => this.memory.propose({ subject: { type: 'user', id: 'user_local' }, ...(input || {}), sourceKind: (input as any)?.sourceKind || 'tool_derived' }) });
    this.registerCapability({ capabilityId: 'memory.query', riskClass: 'read_only', handler: (input: any) => this.memory.query(input || {}) });
    this.registerCapability({ capabilityId: 'memory.graph', riskClass: 'read_only', handler: (input: any) => Promise.resolve(this.memory.graphQuery(input || {})) });
    this.registerCapability({ capabilityId: 'memory.feedback', riskClass: 'read_only', handler: (input: any) => this.memory.feedback(input || {}) });
    this.registerCapability({
      capabilityId: 'data.put_object',
      riskClass: 'read_only',
      handler: (input: any) => {
        const { actor, dataBase64, ...rest } = input || {};
        const data = dataBase64 !== undefined ? Buffer.from(String(dataBase64), 'base64') : rest.data;
        return this.data.createObject({ kind: 'document', ...rest, ...(data !== undefined ? { data } : {}) } as any, actor);
      },
    });
    this.registerCapability({
      capabilityId: 'data.read_object',
      riskClass: 'read_only',
      handler: (input: any) => {
        const ref = typeof input === 'string' ? input : (input?.ref ?? input?.objectRef);
        const res = this.data.readObject(ref, typeof input === 'object' && input?.opts ? input.opts : undefined);
        const { data, ...rest } = res;
        return { ...rest, ...(data ? { dataBase64: data.toString('base64'), text: data.toString('utf8') } : {}) };
      },
    });
    this.registerCapability({ capabilityId: 'data.search', riskClass: 'read_only', handler: (input: any) => this.data.search(input || {}) });
    this.registerCapability({ capabilityId: 'context.assemble', riskClass: 'read_only', timeoutMs: 15_000, handler: (input: any) => this.context.assembleSnapshot(input as any) });

    // LLM capabilities routed through ProviderCore — unavailable provider surfaces PIG_CAPABILITY_UNAVAILABLE.
    for (const capId of ['ai.pig.llm.complete', 'model.complete']) {
      this.registerCapability(
        { capabilityId: capId, riskClass: 'read_only', timeoutMs: 120_000, handler: (input: any) => this.provider.complete(input || {}) },
        { networkDependency: 'online_optional', modelReady: true },
      );
    }

    // Federated search / task decomposition / agent delegation capabilities (official_core)
    this.registerCapability({ capabilityId: 'search.query', riskClass: 'read_only', deliveryClass: 'official_core', timeoutMs: 15_000, handler: (input: any) => this.search.search(input || {}) });
    this.registerCapability({ capabilityId: 'analysis.decompose', riskClass: 'read_only', deliveryClass: 'official_core', timeoutMs: 30_000, handler: (input: any) => this.analysis.decomposeTask(input || { text: '' }) });
    this.registerCapability({ capabilityId: 'agent.delegate', riskClass: 'read_only', deliveryClass: 'official_core', timeoutMs: 120_000, handler: (input: any) => (this.agent as any).delegate(input || {}) });
    // Calc 跨机迁移前确认停止旧节点执行（内部控制接口，避免触发二次交互审批导致迁移死锁）
    this.registerCapability({
      capabilityId: 'task.stop', riskClass: 'read_only', deliveryClass: 'official_core',
      handler: async (input: any) => {
        const tid = String(input?.taskId || '');
        if (!tid) return { stopped: false, reason: 'taskId_required' };
        try { await Promise.resolve((this.workflow as any).cancel(tid, { reason: 'calc_migrate_stop' })); } catch { /* already terminal */ }
        return { stopped: true, taskId: tid, attemptId: input?.attemptId, fencingToken: input?.fencingToken };
      },
    });

    // Subprocess Unit capabilities.
    this.registerCapability(
      { capabilityId: 'compute.code.exec', riskClass: 'read_only', timeoutMs: 35_000, unitHost: this.codeExecHost, networkDependency: 'offline_capable' },
      { networkDependency: 'offline_capable', modelReady: true },
    );
    this.registerCapability(
      { capabilityId: 'ai.pig.embedding.embed', riskClass: 'read_only', hostOpId: 'embed', timeoutMs: 120_000, unitHost: this.transformersEmbeddingHost ?? this.embeddingHost, networkDependency: 'offline_capable' },
      { networkDependency: 'offline_capable', modelReady: true },
    );
    this.registerCapability(
      { capabilityId: 'unit.echo', riskClass: 'read_only', timeoutMs: 20_000, unitHost: this.echoHost },
      { networkDependency: 'offline_capable', modelReady: true },
    );

    // Honest ASR capabilities (ADR-0042): explicit mock for demos, sherpa reports unavailable if model missing.
    this.registerCapability({
      capabilityId: 'ai.pig.asr.transcribe.local-mock',
      riskClass: 'read_only',
      handler: (input: any) => ({
        ok: true,
        mock: true,
        backend: 'mock',
        text: input?.mockText ?? input?.text ?? '',
        transcript: input?.mockText ?? input?.text ?? '',
        note: 'explicit local-mock ASR stub for pipeline demonstration (not real speech recognition)',
      }),
    });
    this.registerCapability({
      capabilityId: 'ai.pig.asr.transcribe',
      riskClass: 'read_only',
      timeoutMs: 120_000,
      handler: async (input: any) => {
        if (input?.backend === 'mock') {
          return {
            ok: true,
            mock: true,
            backend: 'mock',
            text: input?.mockText ?? '',
            transcript: input?.mockText ?? '',
          };
        }
        if (this.asrUnitHost) {
          const out: any = await this.asrUnitHost.execute({ ...input, backend: 'sherpa' }, { timeoutMs: 120_000 });
          return { ...out, ok: true, backend: 'sherpa', isMock: false };
        }
        throw new PigException('PIG_CAPABILITY_UNAVAILABLE', 'ASR sherpa 模型/后端未安装或模型文件缺失（演示请显式使用 ai.pig.asr.transcribe.local-mock）', {
          details: { reason: 'asr_model_unavailable', backend: input?.backend ?? 'sherpa' },
        });
      },
    });
  }

  private registerLifecycleModules(): void {
    if (this.lifecycleRegistered) return;
    this.lifecycleRegistered = true;
    this.lifecycle.register({
      id: 'routine-and-events-core',
      dependsOn: [],
      start: async () => {
        // 启动日程定时触发器（旧版从不启动导致日程永远不到点）与 EventBus 后台投递定时器
        try { (this.routine as any).startTimer(5_000); } catch { /* ignore */ }
        try { (this.events as any).startAutoFlush?.({ intervalMs: 3000 }); } catch { /* ignore */ }
        try { void Promise.resolve((this.energy as any).getPowerSnapshot?.()).catch(() => {}); } catch { /* ignore */ }
      },
      stop: async () => {
        try { (this.routine as any).stopTimer(); } catch { /* ignore */ }
        try { (this.events as any).stopAutoFlush?.(); } catch { /* ignore */ }
      },
    });
    this.lifecycle.register({
      id: 'subprocess-units',
      dependsOn: [],
      start: async () => {
        await Promise.allSettled([
          this.codeExecHost.start(),
          this.embeddingHost.start(),
          ...(this.transformersEmbeddingHost ? [this.transformersEmbeddingHost.start()] : []),
          ...(this.asrUnitHost ? [this.asrUnitHost.start()] : []),
        ]);
      },
      stop: async () => {
        await Promise.allSettled(this.unitHosts.map((h) => h.stop()));
      },
    });
  }

  getUnitHost(unitId: string): SubprocessUnitHost | undefined {
    return this.unitHostMap[unitId];
  }

  async addProvider(cfg: Record<string, any>, secret?: unknown): Promise<unknown> {
    if (secret !== undefined) return this.provider.addProviderWithSecret(cfg, secret);
    if (cfg.apiKey !== undefined || cfg.secret !== undefined) {
      const { apiKey, secret: s, ...rest } = cfg;
      return this.provider.addProviderWithSecret(rest, apiKey ?? s);
    }
    return this.provider.addProvider(cfg);
  }

  /** Clear Provider circuit-breaker state via official health API (e.g. after a local mock endpoint recovers). */
  resetProviderCircuits(providerId?: string): void {
    try {
      if (providerId) {
        this.provider.updateHealth(providerId, true, 'manual_circuit_reset');
      } else {
        for (const p of this.provider.listProviders()) {
          this.provider.updateHealth(p.providerId, true, 'manual_circuit_reset');
        }
      }
    } catch (err) {
      this.logger.warn?.({ err }, 'resetProviderCircuits failed');
    }
  }

  start(opts?: { port?: number }): Promise<this> {
    if (this.startPromise) return this.startPromise;
    this.startPromise = this.doStart(opts).catch((err) => {
      this.startPromise = undefined;
      throw err;
    });
    return this.startPromise;
  }

  private async doStart(opts?: { port?: number }): Promise<this> {
    if (this.stoppedFlag) {
      throw new PigException('PIG_PRECONDITION_FAILED', 'NodeRuntime has been stopped and cannot be restarted');
    }
    this.writeUnitWrappers();
    await this.lifecycle.init({ config: this.config });
    this.registerBuiltinCapabilities();
    this.registerLifecycleModules();
    await this.lifecycle.start();
    this.started = true;
    try {
      await (this.pluginEcosystem as any).startEnabledOnBoot();
    } catch (err) {
      try { this.logger.warn?.({ err: String((err as Error)?.message ?? err) }, 'official plugin auto-enable skipped on boot'); } catch { /* ignore */ }
    }

    const httpPort = opts?.port ?? (this.startHttpOpt || this.portOpt !== undefined ? (this.portOpt ?? 0) : undefined);
    if (httpPort !== undefined) {
      await this.startHttpServer(httpPort, '127.0.0.1');
    }
    try {
      // UDP 局域网节点自动发现（广播 endpoint/公钥指纹；只记录候选，不自动互信，配对仍需 SAS）
      this.lanDiscovery = new LanDiscovery({
        nodeId: this.nodeId,
        endpointUrl: this.httpUrl || '',
        pubKeyPem: this.remote.publicKeyPem,
        intervalMs: 5000,
        onPeer: (peer: any) => {
          this.discoveredLanPeers.set(String(peer.nodeId), { ...peer, discoveredAt: new Date().toISOString() });
        },
      } as any);
      await Promise.resolve(this.lanDiscovery.start());
    } catch { this.lanDiscovery = undefined; }
    this.calcProbeTimer = setInterval(() => {
      try { void (this.calc as any).probeLocalResources?.()?.catch?.(() => {}); } catch { /* ignore */ }
    }, 60_000);
    this.calcProbeTimer.unref?.();
    return this;
  }

  private stoppedFlag = false;

  async startHttpServer(port = 0, host = '127.0.0.1'): Promise<{ host: string; port: number; url: string }> {
    if (!this.httpServer) this.httpServer = new RuntimeHttpServer(this);
    const info = await this.httpServer.start(port, host);
    this.httpUrl = info.url;
    this.httpPort = info.port;
    return info;
  }

  async startL2RpcServer(port = 0, host = '127.0.0.1'): Promise<{ host: string; port: number; url: string }> {
    if (!this.l2RpcServer) {
      this.l2RpcServer = new H2RpcServer({
        nodeId: this.nodeId,
        host,
        port,
        handshakeInfo: { pigVersion: '0.1.0', l2Transport: 'http2-h2c' },
        handler: async (method: string, payload: any) => {
          if (method === 'health') return { ok: true, nodeId: this.nodeId, l2: 'http2-h2c' };
          if (method === 'capability.invoke') {
            const capId = String(payload?.capabilityId || '');
            return this.gateway.invoke(capId, payload?.input ?? {}, {
              targetNodeId: payload?.targetNodeId,
              permitTicket: payload?.permitTicket,
              caller: payload?.caller,
            });
          }
          // Direct capability method shorthand: rpc('<capabilityId>', input)
          return this.gateway.invoke(method, payload ?? {}, {});
        },
        onIngestEvents: (events: unknown[]) => this.events.ingestRemote(events as any[], `l2:${this.nodeId}`),
      });
    }
    const info = await this.l2RpcServer.start();
    this.l2RpcUrl = info.url;
    return info;
  }

  stop(): Promise<void> {
    if (this.stopPromise) return this.stopPromise;
    this.stopPromise = this.performStop().catch((err) => {
      this.logger.error?.(err, 'NodeRuntime.stop encountered an error');
    });
    return this.stopPromise;
  }

  private async performStop(): Promise<void> {
    this.stoppedFlag = true;
    this.started = false;
    try { this.routine.stopTimer(); } catch { /* ignore */ }
    try { this.lanDiscovery?.stop(); } catch { /* ignore */ }
    if (this.calcProbeTimer) { clearInterval(this.calcProbeTimer); this.calcProbeTimer = undefined; }

    if (this.l2RpcServer) {
      try { await this.l2RpcServer.stop(); } catch { /* ignore */ }
      this.l2RpcServer = undefined;
      this.l2RpcUrl = undefined;
    }
    if (this.httpServer) {
      try { await this.httpServer.stop(); } catch { /* ignore */ }
      this.httpServer = undefined;
      this.httpUrl = undefined;
      this.httpPort = undefined;
    }

    // Stop all subprocess Unit Hosts (children reaped).
    await Promise.allSettled(this.unitHosts.map((h) => h.stop()));
    try { await this.lifecycle.stop(3000); } catch { /* ignore */ }

    // Close component handles that own timers or auxiliary DBs.
    const callOn = (obj: any, method: string): void => {
      try { if (obj && typeof obj[method] === 'function') obj[method](); } catch { /* ignore */ }
    };

    callOn(this.gateway, 'closeRemoteClients');
    callOn(this.workflow, 'close');
    callOn(this.remote, 'close');
    callOn(this.chat, 'close');
    try { (this.pluginEcosystem as any).disposeModels?.(); } catch { /* ignore */ }
    callOn(this.evolution, 'close');
    callOn(this.events, 'stopAutoFlush');
    callOn(this.events, 'close');
    callOn(this.policy, 'close');
    // DataCore owns manifest.db and search index DB handles — must close before directory removal.
    callOn(this.scenarioBridge, 'close');
    callOn(this.data, 'close');

    // Finally close shared SQLite handles (Windows file lock release).
    try { this.memoryDb.close(); } catch { /* ignore */ }
    try { this.db.close(); } catch { /* ignore */ }
  }
}
