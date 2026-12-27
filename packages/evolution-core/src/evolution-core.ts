import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { lookup as dnsLookup } from 'node:dns/promises';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import { PigException } from '@pig/contract';
import {
  canonicalJsonStringify,
  collectSpecPermissions,
  computePermissionsDigest,
  sha256Hex,
  validateConnectorSpecLocal,
} from './utils.js';

export interface SandboxTestOutcome {
  ok: boolean;
  output?: any;
  error?: string;
  [key: string]: unknown;
}

export interface EvolutionCoreOptions {
  db?: any;
  provider?: any;
  connectorManager?: any;
  policy?: any;
  memory?: any;
  sandboxRunner?: (dir: string, fixture: any, codePath?: string) => Promise<SandboxTestOutcome | boolean | any>;
  shadowRun?: (input: any, code?: string) => Promise<any> | any;
  shadowRunCount?: number;
  dataDir?: string;
  autoHotSwap?: boolean;
  versionRetention?: number;
  sandboxTimeoutMs?: number;
  /** Preset permission strings eligible for policy-whitelist auto staging. */
  autoInstallPermissionWhitelist?: string[];
  /** Package verifier or verify hook for determining verified trustTier (manifest self-report is never trusted). */
  packageVerifier?: { verifyPackageDir: (dir: string, opts?: any) => { ok: boolean; reasons?: string[] } };
  verifyPackage?: (dir: string) => { ok: boolean } | boolean;
  /** Explicitly allow loopback/private research URLs (default false; SSRF protection on by default). */
  allowPrivateResearchHosts?: boolean;
  /** Optional fixture contract validator hook (e.g. DataCore/interface contract checks). */
  fixtureValidator?: (input: { code: string; manifest: Record<string, any>; fixtures: any[] }) => { ok: boolean; reasons?: string[] } | Promise<{ ok: boolean; reasons?: string[] }>;
  /** Injected installed capability/plugin catalog providers for findCapabilityGaps. */
  installedCapabilities?: string[] | (() => string[]);
  installedManifests?: Array<Record<string, any>> | (() => Array<Record<string, any>>);
}

export interface GeneratedConnectorPackage {
  proposalId: string;
  code: string;
  manifest: Record<string, any>;
  fixtures: any[];
  source: 'llm' | 'template_fallback';
  fallbackReason?: string;
  research?: { ok: boolean; url: string; reason?: string; text?: string };
}

interface ProposalRecord {
  proposalId: string;
  connectorId: string;
  kind: string;
  status: string;
  version: string;
  permissionsDigest: string;
  manifest: any;
  code: string;
  fixtures: any[];
  testReport: any;
  approvedBy?: string | null;
  description?: string | null;
  createdAt: string;
  updatedAt: string;
}

const EVOLUTION_MIGRATIONS = [
  {
    version: 7400,
    name: 'evo_proposals_table',
    sql: `CREATE TABLE IF NOT EXISTS evo_proposals (
      proposal_id TEXT PRIMARY KEY,
      connector_id TEXT,
      kind TEXT NOT NULL DEFAULT 'connector',
      status TEXT NOT NULL,
      version TEXT,
      permissions_digest TEXT,
      manifest_json TEXT,
      code TEXT,
      fixtures_json TEXT,
      test_report_json TEXT,
      approved_by TEXT,
      description TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_evo_proposals_connector ON evo_proposals(connector_id, created_at);`,
  },
  {
    version: 7401,
    name: 'evo_metrics_table',
    sql: `CREATE TABLE IF NOT EXISTS evo_metrics (
      connector_id TEXT NOT NULL,
      op_id TEXT NOT NULL DEFAULT '*',
      total INTEGER NOT NULL DEFAULT 0,
      failures INTEGER NOT NULL DEFAULT 0,
      consecutive_crashes INTEGER NOT NULL DEFAULT 0,
      baseline_error_rate REAL NOT NULL DEFAULT 0.02,
      last_error_code TEXT,
      updated_at TEXT,
      PRIMARY KEY (connector_id, op_id)
    );`,
  },
  {
    version: 7402,
    name: 'evo_kv_and_versions_tables',
    sql: `CREATE TABLE IF NOT EXISTS evo_kv (
      key TEXT PRIMARY KEY,
      value_json TEXT NOT NULL,
      updated_at TEXT
    );
    CREATE TABLE IF NOT EXISTS evo_versions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      connector_id TEXT NOT NULL,
      proposal_id TEXT,
      version TEXT,
      code TEXT,
      manifest_json TEXT,
      permissions_digest TEXT,
      status TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_evo_versions_connector ON evo_versions(connector_id, id);`,
  },
];

// Child-side runner script (plain ESM .mjs, no external imports).
// Invokes real candidate entry (executeOp / execute / createConnector) against fixtures,
// checks subset/deep equality on expectedOutput, enforces per-fixture timeouts, writes one
// sentinel JSON line via writeSync, then exits.
const SANDBOX_RUNNER_SOURCE = [
  "import fs from 'node:fs';",
  'const job = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));',
  'const results = [];',
  'function isSubset(expected, actual) {',
  '  if (Object.is(expected, actual)) return true;',
  '  if (expected === null || actual === null || typeof expected !== "object" || typeof actual !== "object") return false;',
  '  if (Array.isArray(expected)) {',
  '    if (!Array.isArray(actual) || expected.length !== actual.length) return false;',
  '    return expected.every((v, i) => isSubset(v, actual[i]));',
  '  }',
  '  if (Array.isArray(actual)) return false;',
  '  return Object.keys(expected).every((k) => isSubset(expected[k], actual[k]));',
  '}',
  'function withTimeout(promise, ms, label) {',
  '  let t;',
  '  return Promise.race([',
  '    Promise.resolve(promise).finally(() => { if (t) clearTimeout(t); }),',
  '    new Promise((_, rej) => { t = setTimeout(() => rej(new Error(label + " timed out after " + ms + "ms")), ms); })',
  '  ]);',
  '}',
  'function safeJson(v, maxLen) {',
  '  try { const s = JSON.stringify(v === undefined ? null : v); return s.length > maxLen ? s.slice(0, maxLen) : s; } catch { return String(v).slice(0, maxLen); }',
  '}',
  'async function main() {',
  '  let invoke = null;',
  '  let loadError = null;',
  '  try {',
  '    const ns = await import(job.candidateUrl);',
  '    const defObj = ns.default && typeof ns.default === "object" ? ns.default : undefined;',
  '    if (typeof ns.createConnector === "function") {',
  '      const inst = await ns.createConnector({});',
  '      if (inst && typeof inst.execute === "function") invoke = (opId, input, ctx) => inst.execute(ctx, opId, input);',
  '    }',
  '    if (!invoke) {',
  '      const execOp = ns.executeOp || defObj?.executeOp;',
  '      const execFn = ns.execute || defObj?.execute || (typeof ns.default === "function" ? ns.default : undefined);',
  '      const runFn = ns.run || defObj?.run;',
  '      if (typeof execOp === "function") invoke = (opId, input, ctx) => execOp(opId, input, ctx);',
  '      else if (typeof runFn === "function") invoke = (opId, input, ctx) => runFn(input, ctx);',
  '      else if (typeof execFn === "function") invoke = (opId, input, ctx) => (execFn.length >= 3 ? execFn(ctx, opId, input) : execFn(opId, input, ctx));',
  '    }',
  '    if (!invoke) loadError = "模块未导出可执行入口（期望 export async function executeOp(opId, input, ctx) 或 execute）";',
  '  } catch (err) {',
  '    loadError = "候选模块 import 加载失败: " + String(err && err.message ? err.message : err);',
  '  }',
  '  for (let i = 0; i < job.fixtures.length; i++) {',
  '    const fixture = job.fixtures[i];',
  '    const hasInput = fixture !== null && typeof fixture === "object" && !Array.isArray(fixture) && ("input" in fixture);',
  '    if (!hasInput) { results.push({ index: i, ok: false, error: "回放夹具缺少 input 字段或不是对象" }); continue; }',
  '    if (loadError || !invoke) { results.push({ index: i, ok: false, error: loadError || "无可执行入口" }); continue; }',
  '    const opId = fixture.opId || fixture.operation || job.defaultOpId || "run";',
  '    const ctx = { sandbox: true, allowedRoots: fixture.allowedRoots };',
  '    try {',
  '      const raw = await withTimeout(Promise.resolve().then(() => invoke(opId, fixture.input, ctx)), job.perFixtureTimeoutMs, "fixture " + i);',
  '      if (fixture.expectedOk === false) {',
  '        const errObj = raw && typeof raw === "object" && raw.ok === false ? (raw.error || {}) : null;',
  '        const codeOk = Boolean(errObj && (!fixture.expectedErrorCode || errObj.code === fixture.expectedErrorCode));',
  '        results.push({ index: i, ok: codeOk, ...(codeOk ? {} : { error: "期望 ok=false 契约错误响应未满足: actual=" + safeJson(raw, 200) }) });',
  '        continue;',
  '      }',
  '      if (raw && typeof raw === "object" && raw.ok === false) {',
  '        const e = raw.error;',
  '        const msg = e && typeof e === "object" ? (e.messageSafe || e.message || e.code || safeJson(e, 200)) : String(e || "ok=false");',
  '        results.push({ index: i, ok: false, error: "connector 返回 ok=false: " + String(msg).slice(0, 300) });',
  '        continue;',
  '      }',
  '      const output = raw && typeof raw === "object" && raw.ok === true && ("output" in raw) ? raw.output : raw;',
  '      const hasExpectedOut = Object.prototype.hasOwnProperty.call(fixture, "expectedOutput");',
  '      const hasExpected = Object.prototype.hasOwnProperty.call(fixture, "expected");',
  '      const expected = hasExpectedOut ? fixture.expectedOutput : (hasExpected ? fixture.expected : undefined);',
  '      let ok = true;',
  '      let errMsg;',
  '      if (expected !== undefined) {',
  '        if (!isSubset(expected, output)) {',
  '          ok = false;',
  '          errMsg = "输出与回放期望不符: expected=" + safeJson(expected, 200) + " actual=" + safeJson(output, 200);',
  '        }',
  '      }',
  '      const outStr = safeJson(output, 16000);',
  '      let parsedOut;',
  '      try { parsedOut = JSON.parse(outStr); } catch { parsedOut = undefined; }',
  '      results.push({ index: i, ok, ...(errMsg ? { error: errMsg } : {}), ...(ok ? { output: parsedOut } : {}) });',
  '    } catch (err) {',
  '      results.push({ index: i, ok: false, error: String(err && err.message ? err.message : err).slice(0, 300) });',
  '    }',
  '  }',
  '  fs.writeSync(1, "\\n" + JSON.stringify({ __pigSandboxResult: true, results }) + "\\n");',
  '  process.exit(0);',
  '}',
  'main().catch((err) => {',
  '  try { fs.writeSync(1, "\\n" + JSON.stringify({ __pigSandboxResult: true, fatalError: String(err && err.message || err), results: [] }) + "\\n"); } catch {}',
  '  process.exit(2);',
  '});',
  '',
].join('\n');

export interface SubprocessSuiteResult {
  ok: boolean;
  allPassed: boolean;
  results: Array<{ index: number; ok: boolean; error?: string; output?: unknown }>;
  failures: Array<{ index: number; error?: string }>;
  mode: 'subprocess_sandbox';
  exitCode: number | null;
  timedOut?: boolean;
  stderr?: string;
}

function buildCleanSandboxEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  const allow = ['PATH', 'Path', 'SystemRoot', 'windir', 'TEMP', 'TMP', 'TMPDIR', 'USERPROFILE', 'ComSpec', 'PATHEXT', 'LANG'];
  for (const key of allow) {
    const v = process.env[key];
    if (v !== undefined && !/KEY|SECRET|TOKEN|PASSWORD|CREDENTIAL/i.test(key)) env[key] = v;
  }
  return env;
}

/**
 * 默认真实子进程沙箱执行：在 OS 临时隔离目录写入 candidate.mjs 与 runner.mjs，
 * spawn 独立 node 子进程（白名单 env，不继承任何 *_KEY/*_SECRET/*_TOKEN）import 并真实调用入口函数。
 * 超时、非零退出、import 失败或 fixture 断言失败均返回 ok=false，绝不降级为仅语法检查。
 */
export async function runSubprocessSandboxSuite(
  code: string,
  fixtures: any[],
  opts: { defaultOpId?: string; timeoutMs?: number; perFixtureTimeoutMs?: number } = {},
): Promise<SubprocessSuiteResult> {
  const fixtureList = Array.isArray(fixtures) ? fixtures : [];
  const sandboxDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-evo-sbx-'));
  const timeoutMs = Math.max(100, opts.timeoutMs ?? 10_000);
  const perFixtureTimeoutMs = Math.max(50, opts.perFixtureTimeoutMs ?? Math.min(5_000, Math.floor(timeoutMs / Math.max(1, fixtureList.length))));
  try {
    const candidatePath = path.join(sandboxDir, 'candidate.mjs');
    const runnerPath = path.join(sandboxDir, 'runner.mjs');
    const jobPath = path.join(sandboxDir, 'job.json');
    fs.writeFileSync(candidatePath, code, 'utf8');
    fs.writeFileSync(runnerPath, SANDBOX_RUNNER_SOURCE, 'utf8');
    fs.writeFileSync(
      jobPath,
      JSON.stringify({
        candidateUrl: pathToFileURL(candidatePath).href,
        defaultOpId: opts.defaultOpId ?? 'run',
        fixtures: fixtureList,
        perFixtureTimeoutMs,
      }),
      'utf8',
    );

    const childResult = await new Promise<{ stdout: string; stderr: string; exitCode: number | null; timedOut: boolean; spawnError?: string }>((resolve) => {
      let stdout = '';
      let stderr = '';
      let timedOut = false;
      let settled = false;
      let child: ReturnType<typeof spawn>;
      try {
        child = spawn(process.execPath, [runnerPath, jobPath], {
          cwd: sandboxDir,
          env: buildCleanSandboxEnv(),
          shell: false,
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
          timeout: timeoutMs,
        });
      } catch (err: any) {
        resolve({ stdout: '', stderr: '', exitCode: null, timedOut: false, spawnError: String(err?.message ?? err) });
        return;
      }
      const timer = setTimeout(() => {
        timedOut = true;
        try { child.kill('SIGKILL'); } catch { /* ignore */ }
      }, timeoutMs + 500);
      const finish = (exitCode: number | null, spawnError?: string) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ stdout, stderr, exitCode, timedOut, ...(spawnError ? { spawnError } : {}) });
      };
      child.stdout?.on('data', (d) => {
        if (stdout.length < 4 * 1024 * 1024) stdout += d.toString('utf8');
      });
      child.stderr?.on('data', (d) => {
        if (stderr.length < 512 * 1024) stderr += d.toString('utf8');
      });
      child.on('error', (err) => finish(null, err.message));
      child.on('close', (code) => finish(code));
    });

    const { stdout, stderr, exitCode, timedOut, spawnError } = childResult;
    const lines = stdout.split(/\r?\n/).map((l) => l.trim()).filter((l) => l.includes('"__pigSandboxResult"'));
    let parsed: any;
    for (let i = lines.length - 1; i >= 0; i--) {
      try {
        const p = JSON.parse(lines[i]);
        if (p && p.__pigSandboxResult === true) { parsed = p; break; }
      } catch {
        // ignore non-result noise line
      }
    }

    if (timedOut || spawnError || !parsed || (Array.isArray(parsed.results) && parsed.results.length !== fixtureList.length)) {
      const reason = timedOut
        ? `子进程沙箱超时（>${timeoutMs}ms，已终止子进程）`
        : spawnError
          ? `子进程启动失败: ${spawnError}`
          : exitCode !== 0
            ? `沙箱子进程非零退出 code=${exitCode}: ${stderr.slice(-300).trim()}`
            : `沙箱子进程未返回完整结果: ${stderr.slice(-300).trim() || stdout.slice(-300).trim()}`;
      const results = fixtureList.map((_, index) => ({ index, ok: false, error: reason }));
      return {
        ok: false,
        allPassed: false,
        results,
        failures: results.map((r) => ({ index: r.index, error: r.error })),
        mode: 'subprocess_sandbox',
        exitCode,
        timedOut: timedOut || undefined,
        stderr: stderr.slice(-500),
      };
    }

    const results: Array<{ index: number; ok: boolean; error?: string; output?: unknown }> = (parsed.results as any[])
      .slice(0, fixtureList.length)
      .map((r: any, i: number) => ({
        index: typeof r?.index === 'number' ? r.index : i,
        ok: r?.ok === true,
        ...(r?.error ? { error: String(r.error).slice(0, 500) } : {}),
        ...('output' in (r ?? {}) ? { output: r.output } : {}),
      }));
    const failures = results.filter((r) => !r.ok).map((r) => ({ index: r.index, error: r.error }));
    const allPassed = fixtureList.length > 0 && failures.length === 0 && results.length === fixtureList.length;
    return {
      ok: allPassed,
      allPassed,
      results,
      failures,
      mode: 'subprocess_sandbox',
      exitCode,
      stderr: stderr.slice(-500),
    };
  } finally {
    try {
      fs.rmSync(sandboxDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      // temp cleanup best-effort
    }
  }
}

/**
 * 兼容 `sandboxRunner(dir, fixture, codePath)` 调用约定的单夹具子进程执行器。
 */
export async function defaultSubprocessSandboxRunner(
  dir: string,
  fixture: any,
  codePath?: string,
): Promise<SandboxTestOutcome> {
  let code: string | undefined;
  const candidates = [
    codePath,
    path.join(dir, 'candidate.mjs'),
    path.join(dir, 'connector.mjs'),
    path.join(dir, 'index.mjs'),
  ].filter((x): x is string => typeof x === 'string' && x.length > 0);
  for (const p of candidates) {
    if (fs.existsSync(p) && fs.statSync(p).isFile()) {
      code = fs.readFileSync(p, 'utf8');
      break;
    }
  }
  if (code === undefined) {
    return { ok: false, error: '子进程沙箱找不到待测代码文件 candidate.mjs / connector.mjs' };
  }
  const defaultOpId = fixture?.opId ?? fixture?.operation ?? 'run';
  const suite = await runSubprocessSandboxSuite(code, [fixture], { defaultOpId });
  const first = suite.results[0];
  return {
    ok: suite.allPassed && first?.ok === true,
    ...(first && 'output' in first ? { output: first.output } : {}),
    ...(first && !first.ok ? { error: first.error } : {}),
    mode: 'subprocess_sandbox',
  };
}

export class EvolutionCore {
  static defaultSubprocessSandboxRunner = defaultSubprocessSandboxRunner;
  readonly opts: EvolutionCoreOptions;
  readonly db: any;
  readonly dataDir: string;
  provider: any;
  connectorManager: any;
  policy: any;
  memory: any;
  sandboxRunner?: EvolutionCoreOptions['sandboxRunner'];
  shadowRun?: EvolutionCoreOptions['shadowRun'];
  autoUpdateHold = false;
  autoHotSwap: boolean;
  failureRateThreshold = 0.3;
  errorRateRollbackThreshold = 0.2;
  lastRollbackPromise: Promise<any> | null = null;
  lastRollbackError?: string;
  readonly deliveryClass = 'official_core';

  private proposalsMem = new Map<string, ProposalRecord>();
  private metricsMem = new Map<string, any>();
  private kvMem = new Map<string, unknown>();
  private versionsMem: Array<any> = [];
  private inflightOAuth = new Map<string, Promise<unknown>>();
  private seqCounter = 0;
  private customSandboxRunner: boolean;
  private versionRetention: number;
  private sandboxTimeoutMs: number;
  private shadowRunCount: number;
  private outcomeWindows = new Map<string, Array<{ ts: number; ok: boolean; crashed: boolean }>>();

  constructor(opts: EvolutionCoreOptions = {}) {
    this.opts = opts;
    this.db = opts.db;
    this.dataDir = path.resolve(opts.dataDir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'pig-evolution-')));
    this.provider = opts.provider;
    this.connectorManager = opts.connectorManager;
    this.policy = opts.policy;
    this.memory = opts.memory;
    this.customSandboxRunner = typeof opts.sandboxRunner === 'function';
    this.sandboxRunner = opts.sandboxRunner ?? defaultSubprocessSandboxRunner;
    this.shadowRun = opts.shadowRun;
    this.autoHotSwap = opts.autoHotSwap ?? true;
    this.versionRetention = Math.max(1, Math.floor(opts.versionRetention ?? 3));
    this.shadowRunCount = Math.max(1, Math.floor(opts.shadowRunCount ?? 3));
    this.sandboxTimeoutMs = opts.sandboxTimeoutMs ?? 10_000;
    fs.mkdirSync(path.join(this.dataDir, 'proposals'), { recursive: true });

    if (this.db) {
      if (typeof this.db.migrate === 'function') {
        try {
          this.db.migrate(EVOLUTION_MIGRATIONS);
        } catch {
          this.runFallbackMigrations();
        }
      } else {
        this.runFallbackMigrations();
      }
    }
    const persistedHold = this.getKv<boolean>('autoUpdateHold');
    if (persistedHold === true) this.autoUpdateHold = true;
  }

  /** Incremental runtime tuning; defaults match historical constants. */
  configure(opts: {
    autoHotSwap?: boolean;
    failureRateThreshold?: number;
    errorRateRollbackThreshold?: number;
    versionRetention?: number;
  } = {}): void {
    if (typeof opts.autoHotSwap === 'boolean') this.autoHotSwap = opts.autoHotSwap;
    if (typeof opts.failureRateThreshold === 'number' && Number.isFinite(opts.failureRateThreshold)) {
      this.failureRateThreshold = opts.failureRateThreshold;
    }
    if (typeof opts.errorRateRollbackThreshold === 'number' && Number.isFinite(opts.errorRateRollbackThreshold)) {
      this.errorRateRollbackThreshold = opts.errorRateRollbackThreshold;
    }
    if (typeof opts.versionRetention === 'number' && Number.isFinite(opts.versionRetention)) {
      this.versionRetention = Math.max(1, Math.floor(opts.versionRetention));
    }
  }

  private rawDb(): any {
    return this.db?.raw ?? this.db;
  }

  private runFallbackMigrations(): void {
    const raw = this.rawDb();
    for (const m of EVOLUTION_MIGRATIONS) raw.exec(m.sql);
  }

  private proposalDir(proposalId: string): string {
    return path.join(this.dataDir, 'proposals', proposalId);
  }

  private getKv<T>(key: string): T | undefined {
    if (this.db) {
      try {
        const raw = this.rawDb();
        const row = raw.prepare('SELECT value_json FROM evo_kv WHERE key = ?').get(key) as
          | { value_json: string }
          | undefined;
        if (row) return JSON.parse(row.value_json) as T;
      } catch {
        // fallback to memory
      }
    }
    return this.kvMem.get(key) as T | undefined;
  }

  private setKv(key: string, value: unknown): void {
    this.kvMem.set(key, value);
    if (this.db) {
      try {
        const raw = this.rawDb();
        raw
          .prepare(
            `INSERT INTO evo_kv (key, value_json, updated_at) VALUES (?, ?, ?)
             ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json, updated_at=excluded.updated_at`,
          )
          .run(key, JSON.stringify(value ?? null), new Date().toISOString());
      } catch {
        // best-effort persistence
      }
    }
  }

  private rowToProposal(row: any): ProposalRecord {
    const parse = (s: string | null | undefined, fallback: any) => {
      if (!s) return fallback;
      try {
        return JSON.parse(s);
      } catch {
        return fallback;
      }
    };
    return {
      proposalId: row.proposal_id,
      connectorId: row.connector_id ?? row.manifest?.connectorId ?? '',
      kind: row.kind ?? 'connector',
      status: row.status,
      version: row.version ?? '0.0.0',
      permissionsDigest: row.permissions_digest ?? '',
      manifest: parse(row.manifest_json, null),
      code: row.code ?? '',
      fixtures: parse(row.fixtures_json, []),
      testReport: parse(row.test_report_json, null),
      approvedBy: row.approved_by ?? null,
      description: row.description ?? null,
      createdAt: row.created_at ?? new Date().toISOString(),
      updatedAt: row.updated_at ?? new Date().toISOString(),
    };
  }

  private saveProposal(p: ProposalRecord): void {
    this.proposalsMem.set(p.proposalId, p);
    if (this.db) {
      const raw = this.rawDb();
      raw
        .prepare(
          `INSERT INTO evo_proposals (
             proposal_id, connector_id, kind, status, version, permissions_digest,
             manifest_json, code, fixtures_json, test_report_json, approved_by, description, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(proposal_id) DO UPDATE SET
             status=excluded.status,
             permissions_digest=excluded.permissions_digest,
             manifest_json=excluded.manifest_json,
             code=excluded.code,
             fixtures_json=excluded.fixtures_json,
             test_report_json=excluded.test_report_json,
             approved_by=excluded.approved_by,
             updated_at=excluded.updated_at`,
        )
        .run(
          p.proposalId,
          p.connectorId,
          p.kind,
          p.status,
          p.version,
          p.permissionsDigest,
          JSON.stringify(p.manifest ?? {}),
          p.code,
          JSON.stringify(p.fixtures ?? []),
          p.testReport ? JSON.stringify(p.testReport) : null,
          p.approvedBy ?? null,
          p.description ?? null,
          p.createdAt,
          p.updatedAt,
        );
    }
  }

  private updateProposalStatus(proposalId: string, status: string, patch?: Partial<ProposalRecord>): ProposalRecord | undefined {
    const p = this.getProposal(proposalId);
    if (!p) return undefined;
    const updated: ProposalRecord = { ...p, ...patch, status, updatedAt: new Date().toISOString() };
    this.saveProposal(updated);
    return updated;
  }

  private getProposal(proposalId: string): ProposalRecord | undefined {
    if (this.db) {
      try {
        const row = this.rawDb().prepare('SELECT * FROM evo_proposals WHERE proposal_id = ?').get(proposalId);
        if (row) return this.rowToProposal(row);
      } catch {
        // ignore
      }
    }
    return this.proposalsMem.get(proposalId);
  }

  private listProposalsByConnector(connectorId: string): ProposalRecord[] {
    if (this.db) {
      try {
        const rows = this.rawDb()
          .prepare('SELECT * FROM evo_proposals WHERE connector_id = ? ORDER BY created_at DESC, rowid DESC')
          .all(connectorId);
        return rows.map((r: any) => this.rowToProposal(r));
      } catch {
        // fallback memory
      }
    }
    return Array.from(this.proposalsMem.values())
      .filter((p) => p.connectorId === connectorId)
      .sort((a, b) => (a.createdAt === b.createdAt ? b.proposalId.localeCompare(a.proposalId) : b.createdAt.localeCompare(a.createdAt)));
  }

  private recordVersion(entry: {
    connectorId: string;
    proposalId?: string;
    version?: string;
    code: string;
    manifest?: any;
    permissionsDigest?: string;
    status: string;
  }): void {
    const now = new Date().toISOString();
    const activePid = this.getKv<any>(`activeVersion:${entry.connectorId}`)?.proposalId ?? null;
    const prevPid = this.getKv<any>(`previousStableVersion:${entry.connectorId}`)?.proposalId ?? null;
    const protectedPids = new Set([activePid, prevPid].filter(Boolean));
    if (this.db) {
      const raw = this.rawDb();
      raw
        .prepare(
          `INSERT INTO evo_versions (connector_id, proposal_id, version, code, manifest_json, permissions_digest, status, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          entry.connectorId,
          entry.proposalId ?? null,
          entry.version ?? null,
          entry.code,
          entry.manifest ? JSON.stringify(entry.manifest) : null,
          entry.permissionsDigest ?? null,
          entry.status,
          now,
        );
      // Retain recent versionRetention snapshots while always preserving active & previousStable snapshots.
      const rows = raw
        .prepare('SELECT id, proposal_id FROM evo_versions WHERE connector_id = ? ORDER BY id DESC')
        .all(entry.connectorId) as Array<{ id: number; proposal_id: string | null }>;
      const keepIds = new Set<number>();
      let recentCount = 0;
      for (const r of rows) {
        const isProtected = r.proposal_id !== null && protectedPids.has(r.proposal_id);
        if (isProtected || recentCount < this.versionRetention) {
          keepIds.add(r.id);
          if (!isProtected) recentCount++;
        }
      }
      for (const r of rows) {
        if (!keepIds.has(r.id)) raw.prepare('DELETE FROM evo_versions WHERE id = ?').run(r.id);
      }
    } else {
      this.versionsMem.unshift({ id: ++this.seqCounter, ...entry, createdAt: now });
      const sameConnector = this.versionsMem.filter((v) => v.connectorId === entry.connectorId);
      const keepObjs = new Set<any>();
      let recentCount = 0;
      for (const v of sameConnector) {
        const isProtected = v.proposalId && protectedPids.has(v.proposalId);
        if (isProtected || recentCount < this.versionRetention) {
          keepObjs.add(v);
          if (!isProtected) recentCount++;
        }
      }
      for (const old of sameConnector) {
        if (!keepObjs.has(old)) this.versionsMem = this.versionsMem.filter((v) => v !== old);
      }
    }
  }

  private getVersions(connectorId: string): any[] {
    if (this.db) {
      try {
        return this.rawDb()
          .prepare('SELECT * FROM evo_versions WHERE connector_id = ? ORDER BY id DESC')
          .all(connectorId);
      } catch {
        return [];
      }
    }
    return this.versionsMem.filter((v) => v.connectorId === connectorId);
  }

  private getOriginalSpec(connectorId: string): any | null {
    if (this.connectorManager && typeof this.connectorManager.getSpec === 'function') {
      try {
        const s = this.connectorManager.getSpec(connectorId);
        if (s) return s;
      } catch {
        // ignore
      }
    }
    const active = this.getKv<any>(`activeVersion:${connectorId}`);
    if (active?.manifest) return active.manifest;
    const prior = this.listProposalsByConnector(connectorId).find((p) => p.manifest);
    return prior?.manifest ?? null;
  }

  // ---------------------------------------------------------------------------
  // Proposal lifecycle
  // ---------------------------------------------------------------------------

  proposeConnectorDraft(args: {
    connectorId: string;
    spec?: any;
    code?: string;
    fixtures?: any[];
    description?: string;
    requirement?: string;
    interfaceUrl?: string;
    authType?: string;
    researchNotes?: string;
    model?: string;
    allowTemplateFallback?: boolean;
  }): any {
    if (typeof args.code !== 'string' || args.code.length === 0) {
      return this.generateAndCreateDraft(args);
    }
    return this.createDraftSync(args);
  }

  private async generateAndCreateDraft(args: {
    connectorId: string;
    spec?: any;
    fixtures?: any[];
    description?: string;
    requirement?: string;
    interfaceUrl?: string;
    authType?: string;
    researchNotes?: string;
    model?: string;
    allowTemplateFallback?: boolean;
  }): Promise<any> {
    const gen = await this.generateConnectorPackage({
      connectorId: args.connectorId,
      requirement: args.requirement ?? args.description ?? '',
      ...(args.interfaceUrl ? { interfaceUrl: args.interfaceUrl } : {}),
      ...(args.authType ? { authType: args.authType } : {}),
      ...(args.researchNotes ? { researchNotes: args.researchNotes } : {}),
      ...(args.model ? { model: args.model } : {}),
      ...(args.allowTemplateFallback !== undefined ? { allowTemplateFallback: args.allowTemplateFallback } : {}),
      ...(args.spec ? { spec: args.spec } : {}),
    });
    const fixtures = Array.isArray(args.fixtures) && args.fixtures.length > 0 ? args.fixtures : gen.fixtures;
    const spec = args.spec && typeof args.spec === 'object' ? { ...gen.manifest, ...args.spec } : gen.manifest;
    const draft = this.createDraftSync(
      { connectorId: args.connectorId, spec, code: gen.code, fixtures, description: args.description ?? args.requirement },
      gen.proposalId,
    );
    if (draft.status === 'draft') {
      return { ...draft, source: gen.source, codeSource: gen.source, manifest: spec, fixtures };
    }
    return draft;
  }

  private createDraftSync(
    args: {
      connectorId: string;
      spec?: any;
      code?: string;
      fixtures?: any[];
      description?: string;
    },
    proposalIdOverride?: string,
  ): { status: 'rejected'; reason: string; errors?: string[]; proposalId?: string } | { proposalId: string; status: 'draft'; permissionsDigest: string } {
    if (!Array.isArray(args.fixtures) || args.fixtures.length === 0) {
      return { status: 'rejected', reason: 'missing_replay_fixtures' };
    }
    const specToCheck = { ...(args.spec ?? {}), connectorId: args.spec?.connectorId ?? args.connectorId };
    const validation = validateConnectorSpecLocal(specToCheck, args.connectorId);
    if (!validation.ok) {
      return { status: 'rejected', reason: 'invalid_connector_spec', errors: validation.errors };
    }
    if (typeof args.code !== 'string' || args.code.length === 0) {
      return { status: 'rejected', reason: 'empty_connector_code' };
    }

    const spec = {
      contractVersion: '1.0',
      kind: 'api',
      platforms: [],
      capabilities: [],
      auth: { authType: 'none', credentialSlots: [] },
      operations: [],
      events: [],
      errorTaxonomy: {},
      riskClass: 'read_only',
      networkDependency: 'offline_capable',
      ...specToCheck,
      // Evolution-generated code is unaudited external code: never tag as native N (default P).
      sandboxTier: specToCheck.sandboxTier === 'W' ? 'W' : 'P',
    };
    const permissionsDigest = computePermissionsDigest(spec);
    const proposalId = proposalIdOverride ?? `prop_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
    const now = new Date().toISOString();
    const version = String(args.spec?.version ?? (args.spec as any)?.connectorVersion ?? '0.1.0');
    const dir = this.proposalDir(proposalId);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ ...spec, permissionsDigest }, null, 2), 'utf8');
    fs.writeFileSync(path.join(dir, 'connector.mjs'), args.code, 'utf8');
    fs.writeFileSync(path.join(dir, 'fixtures.json'), JSON.stringify(args.fixtures, null, 2), 'utf8');

    const record: ProposalRecord = {
      proposalId,
      connectorId: args.connectorId,
      kind: 'connector',
      status: 'draft',
      version,
      permissionsDigest,
      manifest: spec,
      code: args.code,
      fixtures: args.fixtures,
      testReport: null,
      description: args.description ?? null,
      createdAt: now,
      updatedAt: now,
    };
    this.saveProposal(record);

    return { proposalId, status: 'draft', permissionsDigest };
  }

  private async runFixtureSuite(
    code: string,
    codeFile: string,
    dir: string,
    fixtures: any[],
    defaultOpId?: string,
  ): Promise<{ allPassed: boolean; results: any[]; failures: any[] }> {
    const results: any[] = [];
    const failures: any[] = [];
    const sandboxRunner = this.customSandboxRunner ? this.sandboxRunner : undefined;

    if (sandboxRunner) {
      for (let i = 0; i < fixtures.length; i++) {
        const fixture = fixtures[i];
        const enrichedInput =
          fixture && typeof fixture === 'object' && fixture.input && typeof fixture.input === 'object'
            ? { ...fixture, ...fixture.input, __fixture: fixture, input: fixture.input }
            : fixture;
        try {
          const r = await sandboxRunner(dir, enrichedInput, codeFile);
          let ok: boolean;
          let errMsg: string | undefined;
          if (fixture && typeof fixture === 'object' && fixture.expectedOk === false) {
            const errObj = r && typeof r === 'object' && r.ok === false ? (r.error ?? {}) : (r && typeof r === 'object' && r.output && r.output.ok === false ? r.output.error : null);
            ok = Boolean(errObj && (!fixture.expectedErrorCode || errObj?.code === fixture.expectedErrorCode));
            if (!ok) errMsg = '期望 ok=false 契约错误响应未满足';
          } else {
            if (typeof r === 'boolean') ok = r;
            else if (r && typeof r === 'object' && 'ok' in r) ok = r.ok === true;
            else if (r && typeof r === 'object' && 'passed' in r) ok = r.passed === true;
            else ok = r !== false && r !== null && r !== undefined;
          }
          if (ok && fixture && typeof fixture === 'object' && fixture.expectedOk !== false) {
            const expected = 'expectedOutput' in fixture ? fixture.expectedOutput : 'expected' in fixture ? fixture.expected : undefined;
            if (expected !== undefined && r && typeof r === 'object' && 'output' in r && r.output !== undefined) {
              if (canonicalJsonStringify(r.output) !== canonicalJsonStringify(expected)) {
                ok = false;
                errMsg = '输出与回放期望不符';
              }
            }
          }
          if (!ok) errMsg = errMsg ?? (r && typeof r === 'object' && typeof r.error === 'string' ? r.error : '沙箱回放未通过');
          results.push({ index: i, ok, ...(errMsg ? { error: errMsg } : {}) });
          if (!ok) failures.push({ index: i, error: errMsg });
        } catch (err: any) {
          const msg = err instanceof Error ? err.message : String(err);
          results.push({ index: i, ok: false, error: msg });
          failures.push({ index: i, error: msg });
        }
      }
      return { allPassed: failures.length === 0, results, failures };
    }

    // Default gate: real child-process sandbox execution of candidate code against fixtures (no node:vm, no syntax-only fake pass).
    const suite = await runSubprocessSandboxSuite(code, fixtures, {
      defaultOpId,
      timeoutMs: this.sandboxTimeoutMs,
    });
    return { allPassed: suite.allPassed, results: suite.results, failures: suite.failures };
  }

  async runDraftTests(proposalId: string): Promise<{
    proposalId: string;
    status: string;
    ok: boolean;
    report: any;
    results: any[];
    failures: any[];
  }> {
    const p = this.getProposal(proposalId);
    if (!p) {
      return { proposalId, status: 'not_found', ok: false, report: null, results: [], failures: [{ error: 'proposal not found' }] };
    }
    const dir = this.proposalDir(p.proposalId);
    fs.mkdirSync(dir, { recursive: true });
    const codeFile = path.join(dir, 'connector.mjs');
    fs.writeFileSync(codeFile, p.code, 'utf8');
    fs.writeFileSync(path.join(dir, 'fixtures.json'), JSON.stringify(p.fixtures, null, 2), 'utf8');

    const defaultOpId = Array.isArray(p.manifest?.operations) && p.manifest.operations[0]?.opId ? String(p.manifest.operations[0].opId) : 'run';
    let { allPassed, results, failures } = await this.runFixtureSuite(p.code, codeFile, dir, p.fixtures, defaultOpId);
    if (this.opts.fixtureValidator) {
      try {
        const fv = await this.opts.fixtureValidator({ code: p.code, manifest: p.manifest, fixtures: p.fixtures });
        if (!fv || fv.ok !== true) {
          allPassed = false;
          const reasons = fv?.reasons?.length ? fv.reasons : ['fixtureValidator 未通过'];
          for (const r of reasons) failures.push({ index: -1, error: r });
        }
      } catch (err: any) {
        allPassed = false;
        failures.push({ index: -1, error: `fixtureValidator 异常: ${err?.message ?? String(err)}` });
      }
    }
    const report = {
      ok: allPassed,
      allPassed,
      total: p.fixtures.length,
      passedCount: results.filter((r) => r.ok).length,
      failedCount: failures.length,
      results,
      failures,
      mode: this.customSandboxRunner ? 'injected_sandbox_runner' : 'subprocess_sandbox',
      codeEntryChecked: 'subprocess_import_and_execute',
      testedAt: new Date().toISOString(),
    };
    const nextStatus = allPassed ? 'ready_for_approval' : 'test_failed';
    this.updateProposalStatus(p.proposalId, nextStatus, { testReport: report });
    return { proposalId, status: nextStatus, ok: allPassed, report, results, failures };
  }

  approveAndStage(
    proposalId: string,
    opts: { approvedBy?: string; autoInstall?: boolean; install?: boolean } = {},
  ): any {
    const p = this.getProposal(proposalId);
    if (!p) {
      return { ok: false, proposalId, status: 'not_found', reason: 'proposal_not_found' };
    }
    const approvedBy = typeof opts.approvedBy === 'string' ? opts.approvedBy.trim() : '';

    const oldSpec = this.getOriginalSpec(p.connectorId);
    const oldDigest = oldSpec ? computePermissionsDigest(oldSpec) : undefined;
    const computedManifestDigest = computePermissionsDigest(p.manifest);
    const permissionsChanged = oldDigest !== undefined && oldDigest !== computedManifestDigest;
    const oldPerms = new Set(oldSpec ? collectSpecPermissions(oldSpec) : []);
    const manifestPerms = collectSpecPermissions(p.manifest);
    const addedPermissions = manifestPerms.filter((perm) => !oldPerms.has(perm));
    const proposalDir = this.proposalDir(p.proposalId);
    fs.mkdirSync(proposalDir, { recursive: true });
    fs.writeFileSync(path.join(proposalDir, 'connector.mjs'), p.code, 'utf8');
    fs.writeFileSync(path.join(proposalDir, 'manifest.json'), JSON.stringify({ ...p.manifest, permissionsDigest: computedManifestDigest }, null, 2), 'utf8');

    const verifiedTrust = this.resolveVerifiedTrustTier(proposalDir, p.manifest);

    if (!approvedBy) {
      const presetWhitelist = new Set<string>([
        ...(this.opts.autoInstallPermissionWhitelist ?? []),
        ...Array.from(oldPerms),
      ]);
      const outsideWhitelist = manifestPerms.filter((perm) => !presetWhitelist.has(perm));
      const sensitivePerms = manifestPerms.filter((perm) => isSensitivePermission(perm));
      const manifestTier = String(p.manifest?.sandboxTier ?? 'P').toUpperCase();
      const testsPassed = p.status === 'ready_for_approval' && p.testReport?.ok === true;

      if (
        testsPassed &&
        opts.autoInstall !== false &&
        outsideWhitelist.length === 0 &&
        sensitivePerms.length === 0 &&
        addedPermissions.every((perm) => presetWhitelist.has(perm))
      ) {
        // Tier-P still requires human approval for live installation, but auto-STAGE (no code execution) is allowed
        // inside the approved permission whitelist.
        const wantAutoInstall = (opts.autoInstall === true || opts.install === true) && manifestTier !== 'P';
        const autoGrant = {
          mode: 'policy_whitelist' as const,
          reason: '权限未超出已批准白名单、无新增敏感权限且沙箱测试通过',
        };
        if (!this.connectorManager || typeof this.connectorManager.stageConnector !== 'function') {
          return { ok: false, proposalId, status: p.status, reason: 'auto_stage_manager_unavailable', requires_human_approval: true };
        }
        try {
          this.connectorManager.stageConnector(p.connectorId, {
            proposalId: p.proposalId,
            manifest: p.manifest,
            codeDir: proposalDir,
          });
        } catch (err: any) {
          return { ok: false, proposalId, connectorId: p.connectorId, status: 'failed', reason: 'stage_connector_failed', error: String(err?.message ?? err) };
        }
        const prevActive = this.getKv<any>(`activeVersion:${p.connectorId}`);
        const now = new Date().toISOString();
        const finalizeAutoRecord = (installRes?: any): Record<string, any> => {
          if (prevActive) this.setKv(`previousStableVersion:${p.connectorId}`, prevActive);
          const nextStatus = wantAutoInstall ? 'active' : 'staged';
          this.saveProposal({ ...p, permissionsDigest: computedManifestDigest, testReport: { ...(p.testReport ?? {}), autoApproval: autoGrant }, approvedBy: null, status: nextStatus, updatedAt: now });
          this.recordVersion({
            connectorId: p.connectorId,
            proposalId: p.proposalId,
            version: installRes?.activeVersion ?? p.version,
            code: p.code,
            manifest: p.manifest,
            permissionsDigest: computedManifestDigest,
            status: nextStatus,
          });
          this.setKv(`activeVersion:${p.connectorId}`, {
            proposalId: p.proposalId,
            version: installRes?.activeVersion ?? p.version,
            code: p.code,
            manifest: p.manifest,
            permissionsDigest: computedManifestDigest,
          });
          return {
            ok: true,
            proposalId: p.proposalId,
            connectorId: p.connectorId,
            status: nextStatus,
            installed: Boolean(installRes),
            autoApproval: autoGrant,
            approvedBy: null,
            trustTier: verifiedTrust.trustTier,
            permissionsDigest: computedManifestDigest,
            permissionsChanged,
            addedPermissions,
            managerStaged: true,
          };
        };
        if ((opts.autoInstall === true || opts.install === true) && manifestTier === 'P') {
          return finalizeAutoRecord(undefined);
        }
        if (wantAutoInstall) {
          if (typeof this.connectorManager.installStagedConnector !== 'function') {
            return { ok: false, proposalId, status: 'staged', reason: 'install_unavailable', managerStaged: true };
          }
          return Promise.resolve(this.connectorManager.installStagedConnector(p.connectorId, { autoApproval: autoGrant }))
            .then((inst: any) => finalizeAutoRecord(inst))
            .catch((err: any) => ({ ok: false, proposalId, connectorId: p.connectorId, status: 'failed', reason: 'install_staged_connector_failed', error: String(err?.message ?? err) }));
        }
        return finalizeAutoRecord(undefined);
      }

      return {
        ok: false,
        proposalId,
        status: p.status,
        reason: 'missing_human_approved_by',
        requires_human_approval: true,
        autoStageBlockedReason: !testsPassed
          ? 'proposal_not_tested_or_tests_failed'
          : manifestTier === 'P'
            ? 'tier_p_requires_human_approval'
            : outsideWhitelist.length > 0
              ? `permissions_outside_whitelist: ${outsideWhitelist.join(', ')}`
              : sensitivePerms.length > 0
                ? `sensitive_permissions_present: ${sensitivePerms.join(', ')}`
                : 'auto_install_not_requested',
      };
    }

    if (p.status !== 'ready_for_approval') {
      return {
        ok: false,
        proposalId,
        status: p.status,
        reason: 'proposal_not_ready_for_approval',
      };
    }

    const wantInstall = opts.install === true || opts.autoInstall === true;

    const stageInManager = (): { managerStaged: boolean } => {
      if (!this.connectorManager) return { managerStaged: false };
      if (typeof this.connectorManager.stageConnector === 'function') {
        this.connectorManager.stageConnector(p.connectorId, {
          proposalId: p.proposalId,
          manifest: p.manifest,
          codeDir: proposalDir,
        });
        return { managerStaged: true };
      }
      if (typeof this.connectorManager.registerStagedManifest === 'function') {
        this.connectorManager.registerStagedManifest(p.manifest);
        return { managerStaged: true };
      }
      if (wantInstall) {
        throw new Error('connectorManager 未实现 stageConnector，无法执行真实安装');
      }
      return { managerStaged: false };
    };

    let stageOutcome: { managerStaged: boolean };
    try {
      stageOutcome = stageInManager();
    } catch (err: any) {
      const msg = err?.message ?? String(err);
      this.updateProposalStatus(p.proposalId, 'failed', {
        testReport: { ...(p.testReport ?? {}), stageError: msg },
      });
      return { ok: false, proposalId: p.proposalId, connectorId: p.connectorId, status: 'failed', reason: 'stage_connector_failed', error: msg };
    }

    const saveStableSnapshotBeforeSwitch = () => {
      const activeKey = `activeVersion:${p.connectorId}`;
      const prevActive = this.getKv<any>(activeKey);
      if (prevActive) {
        this.setKv(`previousStableVersion:${p.connectorId}`, prevActive);
      } else if (oldSpec) {
        this.setKv(`previousStableVersion:${p.connectorId}`, {
          proposalId: null,
          version: oldSpec.version ?? '0.0.0',
          code: '',
          manifest: oldSpec,
          permissionsDigest: oldDigest,
        });
      }
    };

    if (wantInstall) {
      if (!this.connectorManager || typeof this.connectorManager.installStagedConnector !== 'function') {
        const msg = '未配置支持 installStagedConnector 的 ConnectorManager，无法真实安装';
        this.updateProposalStatus(p.proposalId, 'failed', { testReport: { ...(p.testReport ?? {}), installError: msg } });
        return { ok: false, proposalId: p.proposalId, connectorId: p.connectorId, status: 'failed', reason: 'install_unavailable', error: msg };
      }
      saveStableSnapshotBeforeSwitch();
      return Promise.resolve()
        .then(() => this.connectorManager.installStagedConnector(p.connectorId, { approvedBy }))
        .then((installRes: any) => {
          const actualVersion = installRes?.activeVersion ?? p.version;
          const now = new Date().toISOString();
          this.saveProposal({ ...p, version: actualVersion, permissionsDigest: computedManifestDigest, approvedBy, status: 'active', updatedAt: now });
          this.recordVersion({
            connectorId: p.connectorId,
            proposalId: p.proposalId,
            version: actualVersion,
            code: p.code,
            manifest: { ...p.manifest, version: actualVersion },
            permissionsDigest: computedManifestDigest,
            status: 'active',
          });
          this.setKv(`activeVersion:${p.connectorId}`, {
            proposalId: p.proposalId,
            version: actualVersion,
            code: p.code,
            manifest: { ...p.manifest, version: actualVersion },
            permissionsDigest: computedManifestDigest,
          });
          return {
            ok: true,
            proposalId: p.proposalId,
            connectorId: p.connectorId,
            status: 'active',
            installed: true,
            activeVersion: actualVersion,
            previousVersion: installRes?.previousVersion ?? null,
            permissionsDigest: computedManifestDigest,
            permissionsChanged,
            addedPermissions,
            trustTier: verifiedTrust.trustTier,
            approvedBy,
            managerStaged: stageOutcome.managerStaged,
          };
        })
        .catch((err: any) => {
          const msg = err?.message ?? String(err);
          this.updateProposalStatus(p.proposalId, 'failed', {
            testReport: { ...(p.testReport ?? {}), installError: msg },
          });
          return { ok: false, proposalId: p.proposalId, connectorId: p.connectorId, status: 'failed', reason: 'install_staged_connector_failed', error: msg };
        });
    }

    saveStableSnapshotBeforeSwitch();
    const nextStatus = 'staged';
    const now = new Date().toISOString();
    this.saveProposal({ ...p, approvedBy, status: nextStatus, updatedAt: now });
    this.recordVersion({
      connectorId: p.connectorId,
      proposalId: p.proposalId,
      version: p.version,
      code: p.code,
      manifest: p.manifest,
      permissionsDigest: computedManifestDigest,
      status: nextStatus,
    });
    this.setKv(`activeVersion:${p.connectorId}`, {
      proposalId: p.proposalId,
      version: p.version,
      code: p.code,
      manifest: p.manifest,
      permissionsDigest: computedManifestDigest,
    });
    return {
      ok: true,
      proposalId: p.proposalId,
      connectorId: p.connectorId,
      status: nextStatus,
      permissionsDigest: computedManifestDigest,
      permissionsChanged,
      addedPermissions,
      trustTier: verifiedTrust.trustTier,
      approvedBy,
      managerStaged: stageOutcome.managerStaged,
    };
  }

  private resolveVerifiedTrustTier(proposalDir: string, manifest: Record<string, any>): { trustTier: string; verified: boolean } {
    try {
      let ok = false;
      if (this.opts.verifyPackage) {
        const r = this.opts.verifyPackage(proposalDir);
        ok = r === true || Boolean(r && typeof r === 'object' && (r as any).ok === true);
      } else if (this.opts.packageVerifier) {
        ok = this.opts.packageVerifier.verifyPackageDir(proposalDir)?.ok === true;
      } else {
        return { trustTier: 'AI Generated', verified: false };
      }
      if (!ok) return { trustTier: 'AI Generated', verified: false };
      const claimed = String(manifest.trustTier ?? manifest.sourceTier ?? '').toLowerCase();
      if (claimed === 'official') return { trustTier: 'Official', verified: true };
      if (claimed === 'community') return { trustTier: 'Community', verified: true };
      return { trustTier: 'AI Generated', verified: true };
    } catch {
      return { trustTier: 'AI Generated', verified: false };
    }
  }

  async rollback(connectorIdOrProposalId: string): Promise<Record<string, any>> {
    return Promise.resolve(this.rollbackInternal(connectorIdOrProposalId));
  }

  private rollbackInternal(connectorIdOrProposalId: string): Record<string, any> | Promise<Record<string, any>> {
    let connectorId = connectorIdOrProposalId;
    const byProposal = this.getProposal(connectorIdOrProposalId);
    if (byProposal) connectorId = byProposal.connectorId;

    const activeKey = `activeVersion:${connectorId}`;
    const currentActive = this.getKv<any>(activeKey);
    const prevFromKv = this.getKv<any>(`previousStableVersion:${connectorId}`);
    const versions = this.getVersions(connectorId);

    let prev = prevFromKv ?? undefined;
    if (!prev || (currentActive && prev.proposalId === currentActive.proposalId)) {
      const fallbackRow = versions.find((v) => !currentActive || v.proposal_id !== currentActive.proposalId) ?? versions[1];
      if (fallbackRow) {
        prev = {
          proposalId: fallbackRow.proposal_id,
          version: fallbackRow.version,
          code: fallbackRow.code,
          manifest: fallbackRow.manifest_json ? JSON.parse(fallbackRow.manifest_json) : undefined,
          permissionsDigest: fallbackRow.permissions_digest,
        };
      }
    }
    const targetVersion = prev?.version ? String(prev.version) : undefined;

    this.setKv(`autoUpdateHold:${connectorId}`, true);
    this.setKv('autoUpdateHold', true);
    this.autoUpdateHold = true;

    if (!this.connectorManager) {
      if (prev) this.setKv(activeKey, prev);
      if (byProposal) this.updateProposalStatus(byProposal.proposalId, 'rolled_back');
      for (const pr of this.listProposalsByConnector(connectorId)) {
        if (pr.proposalId === prev?.proposalId) this.updateProposalStatus(pr.proposalId, 'active');
        else if (pr.status === 'active' || pr.status === 'hot_swapped') this.updateProposalStatus(pr.proposalId, 'rolled_back');
      }
      this.setKv(`connectorStatus:${connectorId}`, 'rolled_back');
      const localRes = {
        ok: true,
        action: 'rolled_back',
        status: 'rolled_back',
        connectorId,
        rolledBackTo: prev ?? null,
        previousStableVersion: prev?.version ?? null,
        autoUpdateHold: true,
        mode: 'evolution_local_only',
      };
      this.lastRollbackPromise = Promise.resolve(localRes);
      return localRes;
    }

    const cm = this.connectorManager;
    if (typeof cm.rollbackConnector !== 'function') {
      const errRes = {
        ok: false,
        action: 'rollback_failed',
        status: 'rollback_failed',
        connectorId,
        error: 'ConnectorManager.rollbackConnector 不存在',
        autoUpdateHold: true,
      };
      this.lastRollbackPromise = Promise.resolve(errRes);
      return errRes;
    }
    try {
      if (typeof cm.setAutoUpdateHold === 'function') cm.setAutoUpdateHold(connectorId, true);
    } catch { /* hold best-effort */ }

    const finish = (res: any): Record<string, any> => {
      let actualActive: string | undefined;
      try {
        actualActive =
          (typeof cm.getActiveVersion === 'function' ? cm.getActiveVersion(connectorId) : undefined) ??
          (typeof cm.getSpec === 'function' ? cm.getSpec(connectorId)?.version : undefined) ??
          res?.activeVersion;
        if (actualActive !== undefined && actualActive !== null) actualActive = String(actualActive);
      } catch {
        actualActive = res?.activeVersion !== undefined ? String(res.activeVersion) : undefined;
      }

      let failureReason: string | undefined;
      if (!res || res.ok === false) {
        failureReason = String(res?.error ?? res?.message ?? 'rollbackConnector 返回失败');
      } else if (!actualActive) {
        failureReason = '回滚后无法确认活动版本';
      } else if (targetVersion && actualActive !== targetVersion) {
        failureReason = `回滚后 active version (${actualActive}) 未切回目标稳定版本 (${targetVersion})`;
      }

      if (failureReason) {
        this.lastRollbackError = failureReason;
        this.setKv(`connectorStatus:${connectorId}`, 'rollback_failed');
        return {
          ok: false,
          action: 'rollback_failed',
          status: 'rollback_failed',
          connectorId,
          error: failureReason,
          managerRollback: res ?? null,
          rolledBackTo: prev ?? null,
          autoUpdateHold: true,
        };
      }

      if (prev) this.setKv(activeKey, { ...prev, version: actualActive });
      else this.setKv(activeKey, { ...(currentActive ?? {}), version: actualActive });
      for (const pr of this.listProposalsByConnector(connectorId)) {
        const isTarget = prev?.proposalId
          ? pr.proposalId === prev.proposalId || String(pr.version) === actualActive
          : String(pr.version) === actualActive;
        if (isTarget) {
          this.updateProposalStatus(pr.proposalId, 'active');
        } else if (pr.status === 'active' || pr.status === 'staged' || pr.status === 'hot_swapped') {
          this.updateProposalStatus(pr.proposalId, 'rolled_back');
        }
      }
      if (byProposal && byProposal.version !== actualActive) {
        this.updateProposalStatus(byProposal.proposalId, 'rolled_back');
      }
      this.setKv(`connectorStatus:${connectorId}`, 'rolled_back');
      return {
        ok: true,
        action: 'rolled_back',
        status: 'rolled_back',
        connectorId,
        activeVersion: actualActive,
        rolledBackTo: prev ?? { version: actualActive },
        previousStableVersion: prev?.version ?? actualActive,
        autoUpdateHold: true,
        managerRollback: res ?? null,
      };
    };

    let rawResult: any;
    try {
      rawResult = cm.rollbackConnector(connectorId, targetVersion);
    } catch (err: any) {
      const failObj = {
        ok: false,
        action: 'rollback_failed',
        status: 'rollback_failed',
        connectorId,
        error: err?.message ?? String(err),
        autoUpdateHold: true,
      };
      this.lastRollbackPromise = Promise.resolve(failObj);
      return failObj;
    }

    if (rawResult && typeof rawResult.then === 'function') {
      const p = Promise.resolve(rawResult)
        .then((resolved) => finish(resolved))
        .catch((e: any) => ({
          ok: false,
          action: 'rollback_failed',
          status: 'rollback_failed',
          connectorId,
          error: e?.message ?? String(e),
          autoUpdateHold: true,
        }));
      this.lastRollbackPromise = p;
      return p;
    }

    const finalObj = finish(rawResult);
    this.lastRollbackPromise = Promise.resolve(finalObj);
    return finalObj;
  }

  getAutoUpdateHold(connectorId?: string): boolean {
    if (connectorId) return this.getKv<boolean>(`autoUpdateHold:${connectorId}`) === true;
    return this.autoUpdateHold;
  }

  /** Resets cumulative L3 metrics AND the rolling outcome window for a connector. */
  resetMetrics(connectorId: string): void {
    this.outcomeWindows.delete(connectorId);
    this.setKv(`outcomeWindow:${connectorId}`, []);
    for (const k of Array.from(this.metricsMem.keys())) {
      if (k.startsWith(`${connectorId}\0`)) this.metricsMem.delete(k);
    }
    if (this.db) {
      try {
        this.rawDb().prepare('DELETE FROM evo_metrics WHERE connector_id = ?').run(connectorId);
      } catch {
        // best-effort
      }
    }
  }

  getMetrics(connectorId: string, opId?: string): any {
    if (this.db) {
      try {
        const raw = this.rawDb();
        const rows = raw.prepare('SELECT * FROM evo_metrics WHERE connector_id = ?').all(connectorId) as any[];
        if (rows.length > 0) {
          if (opId) return rows.find((r) => r.op_id === opId) ?? rows[0];
          const total = rows.reduce((s, r) => s + Number(r.total), 0);
          const failures = rows.reduce((s, r) => s + Number(r.failures), 0);
          const consecutiveCrashes = Math.max(...rows.map((r) => Number(r.consecutive_crashes)));
          return { connector_id: connectorId, total, failures, consecutive_crashes: consecutiveCrashes, baseline_error_rate: Number(rows[0].baseline_error_rate) };
        }
      } catch {
        // ignore
      }
    }
    if (opId) return this.metricsMem.get(`${connectorId}\0${opId}`);
    const rows = Array.from(this.metricsMem.values()).filter((r) => r.connector_id === connectorId);
    if (rows.length === 0) return undefined;
    return {
      connector_id: connectorId,
      total: rows.reduce((s, r) => s + r.total, 0),
      failures: rows.reduce((s, r) => s + r.failures, 0),
      consecutive_crashes: Math.max(...rows.map((r) => r.consecutive_crashes)),
      baseline_error_rate: rows[0].baseline_error_rate,
    };
  }

  private isCrashOutcome(input: { ok: boolean; crashed?: boolean; errorCode?: string }): boolean {
    if (input.ok) return false;
    if (input.crashed === true) return true;
    const code = String(input.errorCode ?? '').toUpperCase();
    return /^(TIER_P_CRASHED|TIER_P_TIMEOUT|TIER_P_EXIT|PROCESS_EXIT|SUBPROCESS_EXIT|CHILD_PROCESS_EXIT|PIG_TIMEOUT|TIMEOUT|ETIMEDOUT|CRASH)$/.test(code);
  }

  private getOutcomeWindow(connectorId: string): Array<{ ts: number; ok: boolean; crashed: boolean }> {
    const cached = this.outcomeWindows.get(connectorId);
    if (cached) return cached;
    const persisted = this.getKv<Array<{ ts: number; ok: boolean; crashed: boolean }>>(`outcomeWindow:${connectorId}`);
    const arr = Array.isArray(persisted) ? persisted.filter((x) => x && typeof x.ts === 'number') : [];
    this.outcomeWindows.set(connectorId, arr);
    return arr;
  }

  recordConnectorOutcome(input: {
    connectorId: string;
    opId: string;
    ok: boolean;
    errorCode?: string;
    retryAfterMs?: number;
    durationMs?: number;
    crashed?: boolean;
  }): Record<string, any> {
    const opId = input.opId || '*';
    const key = `${input.connectorId}\0${opId}`;
    const now = new Date().toISOString();
    const isCrash = this.isCrashOutcome(input);

    if (this.db) {
      const raw = this.rawDb();
      raw
        .prepare(
          `INSERT INTO evo_metrics (connector_id, op_id, total, failures, consecutive_crashes, baseline_error_rate, last_error_code, updated_at)
           VALUES (?, ?, 1, ?, ?, 0.02, ?, ?)
           ON CONFLICT(connector_id, op_id) DO UPDATE SET
             total = total + 1,
             failures = failures + excluded.failures,
             consecutive_crashes = CASE WHEN ? = 1 THEN consecutive_crashes + 1 ELSE 0 END,
             last_error_code = excluded.last_error_code,
             updated_at = excluded.updated_at`,
        )
        .run(
          input.connectorId,
          opId,
          input.ok ? 0 : 1,
          isCrash ? 1 : 0,
          input.errorCode ?? null,
          now,
          isCrash ? 1 : 0,
        );
    } else {
      const prev = this.metricsMem.get(key) ?? {
        connector_id: input.connectorId,
        op_id: opId,
        total: 0,
        failures: 0,
        consecutive_crashes: 0,
        baseline_error_rate: 0.02,
      };
      const next = {
        ...prev,
        total: prev.total + 1,
        failures: prev.failures + (input.ok ? 0 : 1),
        consecutive_crashes: isCrash ? prev.consecutive_crashes + 1 : 0,
        last_error_code: input.errorCode ?? null,
      };
      this.metricsMem.set(key, next);
    }

    const nowMs = Date.now();
    const history = this.getOutcomeWindow(input.connectorId);
    history.push({ ts: nowMs, ok: Boolean(input.ok), crashed: isCrash });
    const recent = history.filter((r) => nowMs - r.ts <= 3_600_000).slice(-20);
    this.outcomeWindows.set(input.connectorId, recent);
    this.setKv(`outcomeWindow:${input.connectorId}`, recent);

    const windowTotal = recent.length;
    const windowFailures = recent.filter((r) => !r.ok).length;
    const windowErrorRate = windowTotal > 0 ? windowFailures / windowTotal : 0;

    let consecutiveCrashes = 0;
    try {
      const summary = this.getMetrics(input.connectorId);
      consecutiveCrashes = Number(summary?.consecutive_crashes ?? 0);
    } catch {
      consecutiveCrashes = isCrash ? 1 : 0;
    }

    if ((windowTotal >= 10 && windowErrorRate > this.errorRateRollbackThreshold) || consecutiveCrashes >= 3) {
      if (this.getAutoUpdateHold(input.connectorId)) {
        return { action: 'continue', autoUpdateHold: true, suppressedByHold: true };
      }
      const rb = this.rollbackInternal(input.connectorId);
      const reason =
        consecutiveCrashes >= 3
          ? `consecutive_crashes=${consecutiveCrashes} 达到阈值 3`
          : `滚动窗口错误率 ${windowErrorRate.toFixed(3)} > ${this.errorRateRollbackThreshold.toFixed(2)}（窗口样本 ${windowTotal}）`;
      const buildRet = (resolved: any) => ({
        action: resolved?.ok === false ? 'rollback_failed' : 'rolled_back',
        autoUpdateHold: true,
        ...(resolved?.ok === false ? { rollbackError: resolved.error } : {}),
        reason,
        total: windowTotal,
        failures: windowFailures,
        windowTotal,
        windowFailures,
        errorRate: windowErrorRate,
      });
      if (rb && typeof (rb as Promise<unknown>).then === 'function') {
        this.lastRollbackPromise = (rb as Promise<Record<string, any>>);
        return {
          action: 'rollback_started',
          rollbackPending: true,
          autoUpdateHold: true,
          reason,
          total: windowTotal,
          failures: windowFailures,
          windowTotal,
          windowFailures,
          errorRate: windowErrorRate,
        };
      }
      return buildRet(rb);
    }

    return { action: 'continue' };
  }

  getL1Remediation(errorCode: string | number, meta?: { retryAfterMs?: number }): Record<string, any> {
    const code = String(errorCode ?? '').trim().toUpperCase();
    if (['401', '403', 'AUTH_EXPIRED', 'PIG_UNAUTHENTICATED', 'UNAUTHORIZED'].includes(code)) {
      return { action: 'reauth', taskState: 'paused_auth_required' };
    }
    if (['429', 'RATE_LIMITED', 'PIG_RATE_LIMITED'].includes(code)) {
      return { action: 'backoff', delayMs: meta?.retryAfterMs ?? 30_000 };
    }
    if (code === 'NETWORK_OFFLINE' || code === 'OFFLINE') {
      return { action: 'fail_fast_offline', retryable: true };
    }
    return { action: 'report', retryable: false };
  }

  async proposeSelfHeal(args: {
    connectorId: string;
    failureRate: number;
    sampleCount: number;
    newCode: string;
    fixtures: any[];
    newSpec?: any;
    originalFixtures?: any[];
    permissionsDigest?: string;
    shadowRun?: (input: any, code?: string) => Promise<any> | any;
    shadowRunCount?: number;
    autoHotSwap?: boolean;
  }): Promise<Record<string, any>> {
    const reasons: string[] = [];
    if (!(args.failureRate >= this.failureRateThreshold)) {
      reasons.push(`failureRate=${args.failureRate} 未达到 ${this.failureRateThreshold.toFixed(2)} 自动修复触发阈值`);
    }
    if (!(args.sampleCount >= 10)) {
      reasons.push(`sampleCount=${args.sampleCount} 样本数不足 10`);
    }

    const oldSpec = this.getOriginalSpec(args.connectorId);
    const oldDigest = oldSpec ? computePermissionsDigest(oldSpec) : this.listProposalsByConnector(args.connectorId)[0]?.permissionsDigest;

    const candidateSpec = args.newSpec !== undefined
      ? { ...(oldSpec ?? {}), ...args.newSpec, connectorId: args.connectorId }
      : { ...(oldSpec ?? { connectorId: args.connectorId }) };
    const newDigest = computePermissionsDigest(candidateSpec);

    if (oldDigest) {
      if (newDigest !== oldDigest) {
        reasons.push('candidate 权限/baseUrl/域名 permissionsDigest 与原版本不一致（权限或域名变更必须人工审批）');
      }
      const oldPerms = new Set(oldSpec ? collectSpecPermissions(oldSpec) : []);
      const added = collectSpecPermissions(candidateSpec).filter((p) => !oldPerms.has(p));
      if (added.length > 0) reasons.push(`新增权限声明: ${added.join(', ')}`);
    } else {
      reasons.push('找不到原版本权限摘要用于比对，默认要求人工审批');
    }

    const candidateOps = Array.isArray(candidateSpec.operations) ? candidateSpec.operations : [];
    const nonReadOnlyOps = candidateOps
      .filter((op: any) => String(op?.riskClass ?? 'read_only') !== 'read_only')
      .map((op: any) => `${op?.opId ?? '?'}:${op?.riskClass}`);
    if (nonReadOnlyOps.length > 0) {
      reasons.push(`L2 自动热换仅限 read_only operations（检测到非只读操作: ${nonReadOnlyOps.join(', ')}）`);
    }

    const holdActive =
      this.getAutoUpdateHold(args.connectorId) ||
      (this.connectorManager && typeof this.connectorManager.getAutoUpdateHold === 'function'
        ? this.connectorManager.getAutoUpdateHold(args.connectorId) === true
        : false);
    if (holdActive) {
      reasons.push('目标连接器处于有效 autoUpdateHold 中，禁止自动热换（需人工确认）');
    }

    if (reasons.length > 0) {
      return {
        status: 'requires_human_approval',
        requires_human_approval: true,
        reasons,
      };
    }

    const shadowRun = args.shadowRun ?? this.shadowRun;
    const requiredShadowRuns = Math.max(1, Math.floor(args.shadowRunCount ?? this.shadowRunCount ?? 3));

    const proposalId = `heal_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
    const dir = this.proposalDir(proposalId);
    fs.mkdirSync(dir, { recursive: true });
    const codeFile = path.join(dir, 'connector.mjs');
    fs.writeFileSync(codeFile, args.newCode, 'utf8');
    const fixtures = Array.isArray(args.fixtures) ? args.fixtures : [];
    fs.writeFileSync(path.join(dir, 'fixtures.json'), JSON.stringify(fixtures, null, 2), 'utf8');

    const defaultOpId = candidateOps[0]?.opId ? String(candidateOps[0].opId) : 'run';
    const { allPassed, failures } = await this.runFixtureSuite(args.newCode, codeFile, dir, fixtures, defaultOpId);

    const priorWithFixtures = this.listProposalsByConnector(args.connectorId).find((p) => p.fixtures?.length > 0);
    const originalFixtures = Array.isArray(args.originalFixtures) && args.originalFixtures.length > 0
      ? args.originalFixtures
      : priorWithFixtures?.fixtures ?? [];
    let originalFixturesPassed = true;
    if (originalFixtures.length > 0) {
      const priorDir = priorWithFixtures ? this.proposalDir(priorWithFixtures.proposalId) : dir;
      const priorRes = await this.runFixtureSuite(args.newCode, codeFile, priorDir, originalFixtures, defaultOpId);
      originalFixturesPassed = priorRes.allPassed;
    }

    if (!allPassed || !originalFixturesPassed) {
      return {
        status: 'requires_human_approval',
        requires_human_approval: true,
        reasons: ['自修复代码未通过回放夹具测试（新/原 fixtures 必须全过）', ...failures.map((f: any) => String(f.error))],
      };
    }

    if (!shadowRun || typeof shadowRun !== 'function') {
      return {
        status: 'requires_human_approval',
        requires_human_approval: true,
        needs_shadow: true,
        reason: 'shadow_run_required',
        reasons: ['生产未注入 shadowRun 影子双跑函数，禁止自动热换（返回待人工审批提案）'],
      };
    }

    let passedShadows = 0;
    try {
      for (let i = 0; i < requiredShadowRuns; i++) {
        const r = await shadowRun(
          { connectorId: args.connectorId, code: args.newCode, newCode: args.newCode, runIndex: i, fixture: fixtures[i % Math.max(1, fixtures.length)] },
          args.newCode,
        );
        if (r && typeof r === 'object' && (r.ok === false || r.equal === false || r.matched === false)) {
          throw new Error(typeof r.error === 'string' ? r.error : 'shadow run returned mismatch/ok=false');
        }
        passedShadows++;
      }
      if (passedShadows < requiredShadowRuns) throw new Error(`shadow 通过次数 ${passedShadows} 少于要求 ${requiredShadowRuns}`);
    } catch (err: any) {
      return {
        status: 'requires_human_approval',
        requires_human_approval: true,
        reasons: [`shadow 双跑验证失败: ${err?.message ?? String(err)}`],
        shadowRunsPassed: passedShadows,
      };
    }

    const baseVersion = String(oldSpec?.version ?? priorWithFixtures?.version ?? args.newSpec?.version ?? '1.0.0');
    const knownVersions = new Set<string>(this.getVersions(args.connectorId).map((v) => String(v.version ?? '')));
    if (this.connectorManager && typeof this.connectorManager.listConnectors === 'function') {
      for (const s of this.connectorManager.listConnectors()) if (s?.connectorId === args.connectorId) knownVersions.add(String(s.version));
    }
    const cmBaseDir = this.connectorManager?.baseDir ? String(this.connectorManager.baseDir) : undefined;
    const isVersionFree = (v: string): boolean => {
      if (knownVersions.has(v) || v === String(oldSpec?.version ?? '')) return false;
      if (cmBaseDir && fs.existsSync(path.join(cmBaseDir, 'versions', args.connectorId, v))) return false;
      return true;
    };
    let nextVersion = bumpPatchVersion(baseVersion);
    let bumpGuard = 0;
    while (!isVersionFree(nextVersion) && bumpGuard++ < 10_000) {
      nextVersion = bumpPatchVersion(nextVersion);
    }

    const manifest = {
      ...candidateSpec,
      version: nextVersion,
      sandboxTier: candidateSpec.sandboxTier === 'W' ? 'W' : 'P',
      permissionsDigest: newDigest,
    };
    fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');

    const now = new Date().toISOString();
    const autoGrant = {
      mode: 'policy_whitelist' as const,
      reason: 'L2 自修复满足全部门禁：只读操作、权限与域名 Digest 不变、新/原 fixtures 全过、shadow 双跑达标',
    };
    const testReport = {
      ok: true,
      allPassed: true,
      originalFixturesPassed: true,
      shadowRuns: passedShadows,
      permissionsDigestUnchanged: true,
      autoApproval: autoGrant,
      testedAt: now,
    };
    const record: ProposalRecord = {
      proposalId,
      connectorId: args.connectorId,
      kind: 'self_heal',
      status: 'hot_swapped',
      version: nextVersion,
      permissionsDigest: newDigest,
      manifest,
      code: args.newCode,
      fixtures,
      testReport,
      approvedBy: null,
      createdAt: now,
      updatedAt: now,
    };

    const shouldHotSwapManager = Boolean(this.connectorManager) && this.autoHotSwap && args.autoHotSwap !== false;
    let managerActiveVersion: string | undefined;
    if (shouldHotSwapManager) {
      try {
        if (typeof this.connectorManager.stageConnector !== 'function' || typeof this.connectorManager.installStagedConnector !== 'function') {
          throw new Error('connectorManager 缺少 stageConnector/installStagedConnector 实现');
        }
        this.connectorManager.stageConnector(args.connectorId, { proposalId, manifest, codeDir: dir });
        const inst = await this.connectorManager.installStagedConnector(args.connectorId, { autoApproval: autoGrant });
        managerActiveVersion = inst?.activeVersion;
      } catch (err: any) {
        const msg = err?.message ?? String(err);
        const failedRecord: ProposalRecord = {
          ...record,
          status: 'failed',
          testReport: { ...testReport, ok: false, hotSwapError: msg },
          updatedAt: new Date().toISOString(),
        };
        this.saveProposal(failedRecord);
        return {
          status: 'failed',
          ok: false,
          hotSwapped: false,
          requires_human_approval: true,
          proposalId,
          connectorId: args.connectorId,
          error: msg,
          reasons: [`自修复模块真实安装失败，已保留原运行版本: ${msg}`],
        };
      }
    }

    const prevActive = this.getKv<any>(`activeVersion:${args.connectorId}`);
    if (prevActive) {
      this.setKv(`previousStableVersion:${args.connectorId}`, prevActive);
    } else if (oldSpec) {
      this.setKv(`previousStableVersion:${args.connectorId}`, {
        proposalId: priorWithFixtures?.proposalId ?? null,
        version: oldSpec.version ?? baseVersion,
        code: priorWithFixtures?.code ?? '',
        manifest: oldSpec,
        permissionsDigest: oldDigest,
      });
    }
    this.saveProposal(record);
    this.recordVersion({
      connectorId: args.connectorId,
      proposalId,
      version: nextVersion,
      code: args.newCode,
      manifest,
      permissionsDigest: newDigest,
      status: 'hot_swapped',
    });
    this.setKv(`activeVersion:${args.connectorId}`, {
      proposalId,
      version: nextVersion,
      code: args.newCode,
      manifest,
      permissionsDigest: newDigest,
    });

    return {
      status: 'hot_swapped',
      hotSwapped: true,
      requires_human_approval: false,
      proposalId,
      connectorId: args.connectorId,
      version: nextVersion,
      permissionsDigest: newDigest,
      autoApproval: autoGrant,
      installedInManager: shouldHotSwapManager,
      ...(managerActiveVersion !== undefined ? { activeVersion: managerActiveVersion } : {}),
    };
  }

  refreshOAuthSingleFlight<T = unknown>(credentialRef: string, refreshFn: () => Promise<T> | T): Promise<T> {
    const existing = this.inflightOAuth.get(credentialRef) as Promise<T> | undefined;
    if (existing) return existing;
    const p = Promise.resolve()
      .then(() => refreshFn())
      .finally(() => {
        this.inflightOAuth.delete(credentialRef);
      }) as Promise<T>;
    this.inflightOAuth.set(credentialRef, p);
    return p;
  }

  distillSkillDraft(
    experienceItems: Array<{ body?: string; memoryId?: string; [key: string]: unknown } | string>,
    memoryOverride?: any,
  ): any {
    const items = Array.isArray(experienceItems) ? experienceItems : [];
    const bodies = items
      .map((it) => (typeof it === 'string' ? it : typeof it?.body === 'string' ? it.body : ''))
      .map((s) => s.trim())
      .filter(Boolean);
    const sourceMemoryIds = items
      .map((it: any) => (it && typeof it === 'object' ? (it.memoryId ?? it.id) : undefined))
      .filter((x): x is string => typeof x === 'string' && x.length > 0);

    const buildTemplate = (): Record<string, any> => {
      const firstLine = (bodies[0] ?? '通用经验').split('\n')[0].trim();
      const name = `经验草稿：${firstLine.slice(0, 20)}`;
      const description =
        bodies.slice(0, 3).join('；').slice(0, 200) ||
        `基于 ${items.length} 条经验记录整理的待验证技能草稿`;
      return {
        skillId: `skill-draft-${sha256Hex(sourceMemoryIds.join('|') + description).slice(0, 12)}`,
        name,
        description,
        summary: description,
        whenToUse: `当任务上下文与「${name}」相似时使用（由 ${items.length} 条经验确定性提炼的草稿，尚未验证）。`,
        sourceMemoryIds,
        draft: true,
      };
    };

    const finalize = async (card: Record<string, any>): Promise<Record<string, any>> => {
      // Draft flag is stored in Evolution's own KV (never alters memory-core table schema).
      this.setKv(`skillDraft:${card.skillId}`, { ...card, draft: true, updatedAt: new Date().toISOString() });
      const mem = memoryOverride ?? this.memory;
      if (mem && typeof mem.recordSkillIndexCard === 'function') {
        await mem.recordSkillIndexCard(card);
      }
      return card;
    };

    const p = this.provider;
    const fn =
      p && typeof p.complete === 'function'
        ? (text: string) => p.complete({ messages: [{ role: 'user', content: text }], temperature: 0.2, maxTokens: 200 })
        : p && typeof p.generateText === 'function'
          ? (text: string) => p.generateText(text)
          : p && typeof p.chat === 'function'
            ? (text: string) => p.chat(text)
            : null;

    if (fn) {
      return (async () => {
        let card = buildTemplate();
        try {
          const prompt = `将以下经验提炼为简洁的技能名称和适用场景说明：\n${bodies.slice(0, 5).join('\n')}`;
          const out = await fn(prompt);
          const text = typeof out === 'string' ? out : out?.content ?? out?.text ?? '';
          if (typeof text === 'string' && text.trim()) {
            card = {
              ...card,
              description: text.trim().slice(0, 200),
              summary: text.trim().slice(0, 200),
            };
          }
        } catch {
          // Provider unavailable -> deterministic template, never fake verification.
        }
        card.draft = true;
        return finalize(card);
      })();
    }

    const card = buildTemplate();
    this.setKv(`skillDraft:${card.skillId}`, { ...card, draft: true, updatedAt: new Date().toISOString() });
    const mem = memoryOverride ?? this.memory;
    if (mem && typeof mem.recordSkillIndexCard === 'function') {
      try {
        const res = mem.recordSkillIndexCard(card);
        if (res && typeof res.then === 'function') return res.then(() => card);
      } catch {
        return card;
      }
    }
    return card;
  }

  getSkillDraft(skillId: string): Record<string, any> | undefined {
    return this.getKv<Record<string, any>>(`skillDraft:${skillId}`);
  }

  listSkillDrafts(): Record<string, any>[] {
    const out = new Map<string, Record<string, any>>();
    for (const [k, v] of this.kvMem.entries()) {
      if (k.startsWith('skillDraft:') && v && typeof v === 'object') out.set(k, v as Record<string, any>);
    }
    if (this.db) {
      try {
        const rows = this.rawDb().prepare("SELECT key, value_json FROM evo_kv WHERE key LIKE 'skillDraft:%'").all() as any[];
        for (const r of rows) {
          try { out.set(r.key, JSON.parse(r.value_json)); } catch { /* skip malformed row */ }
        }
      } catch { /* fallback to memory */ }
    }
    return Array.from(out.values()).map((c) => ({ ...c, draft: true }));
  }

  /**
   * 抓取公开接口文档/JSON/HTML 供生成参考：8s 超时、最大 512KB、HTML 剥离 script/style。
   * 失败时如实返回 { ok:false, reason }，绝不伪造接口文档内容。
   */
  async researchInterface(
    url: string,
    opts?: { allowPrivateHosts?: boolean },
  ): Promise<{
    ok: boolean;
    url: string;
    text?: string;
    summary?: string;
    reason?: string;
    bytes?: number;
    contentType?: string;
  }> {
    const allowPrivate = opts?.allowPrivateHosts ?? this.opts.allowPrivateResearchHosts ?? false;
    const firstCheck = await validateResearchTargetUrl(url, allowPrivate);
    if (!firstCheck.ok) return { ok: false, url, reason: firstCheck.reason };

    try {
      const maxBytes = 512 * 1024;
      let currentUrl = url;
      let res: Response | undefined;
      for (let hop = 0; hop <= 3; hop++) {
        const hopCheck = await validateResearchTargetUrl(currentUrl, allowPrivate);
        if (!hopCheck.ok) return { ok: false, url: currentUrl, reason: `SSRF 重定向拦截: ${hopCheck.reason}` };
        const r = await fetch(currentUrl, {
          method: 'GET',
          redirect: 'manual',
          signal: AbortSignal.timeout(8000),
          headers: {
            accept: 'application/json, text/html;q=0.9, text/plain;q=0.9, */*;q=0.5',
            'user-agent': 'PIG-Evolution-Research/1.0',
          },
        });
        if (r.status >= 300 && r.status < 400 && r.headers.get('location')) {
          const nextUrl = new URL(r.headers.get('location')!, currentUrl).toString();
          try { await r.body?.cancel(); } catch { /* ignore */ }
          currentUrl = nextUrl;
          continue;
        }
        res = r;
        break;
      }
      if (!res) {
        return { ok: false, url: currentUrl, reason: '重定向次数超过上限（3 跳）' };
      }
      if (!res.ok) {
        return { ok: false, url: res.url || currentUrl, reason: `HTTP ${res.status}` };
      }
      const contentType = res.headers.get('content-type') ?? '';
      let raw = '';
      let receivedBytes = 0;
      if (res.body && typeof (res.body as any).getReader === 'function') {
        const reader = (res.body as any).getReader();
        const decoder = new TextDecoder('utf-8');
        try {
          while (receivedBytes < maxBytes) {
            const { done, value } = await reader.read();
            if (done) break;
            if (value) {
              const remaining = maxBytes - receivedBytes;
              const slice = value.byteLength > remaining ? value.subarray(0, remaining) : value;
              receivedBytes += slice.byteLength;
              raw += decoder.decode(slice, { stream: receivedBytes < maxBytes });
            }
          }
          if (receivedBytes >= maxBytes) {
            try { await reader.cancel(); } catch { /* ignore */ }
          }
        } finally {
          try { reader.releaseLock(); } catch { /* ignore */ }
        }
      } else {
        const buf = Buffer.from(await res.arrayBuffer());
        receivedBytes = Math.min(buf.byteLength, maxBytes);
        raw = buf.subarray(0, maxBytes).toString('utf8');
      }

      const looksHtml = /html/i.test(contentType) || /^\s*<!doctype html|^\s*<html/i.test(raw);
      let cleaned = raw;
      if (looksHtml) {
        // Extract embedded structured JSON (__NEXT_DATA__ / JSON-LD) BEFORE stripping <script> tags.
        const embedded: string[] = [];
        const scriptRe = /<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi;
        let m: RegExpExecArray | null;
        while ((m = scriptRe.exec(raw)) !== null) {
          const attrs = m[1] ?? '';
          const body = (m[2] ?? '').trim();
          if (!body) continue;
          const isNextData = /id\s*=\s*["']__NEXT_DATA__["']/i.test(attrs) || /id\s*=\s*__NEXT_DATA__/i.test(attrs);
          const isJsonLd = /type\s*=\s*["']application\/ld\+json["']/i.test(attrs);
          if (isNextData || isJsonLd) {
            let compact = body;
            try { compact = JSON.stringify(JSON.parse(body)); } catch { /* keep raw text */ }
            embedded.push(`${isNextData ? '[__NEXT_DATA__]' : '[JSON-LD]'} ${compact.slice(0, 4000)}`);
          }
        }
        const visible = raw
          .replace(/<!--[\s\S]*?-->/g, ' ')
          .replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, ' ')
          .replace(/<style\b[^>]*>[\s\S]*?<\/style\s*>/gi, ' ')
          .replace(/<[^>]+>/g, ' ')
          .replace(/&nbsp;/gi, ' ')
          .replace(/&lt;/gi, '<')
          .replace(/&gt;/gi, '>')
          .replace(/&quot;/gi, '"')
          .replace(/&#39;/gi, "'")
          .replace(/&amp;/gi, '&')
          .replace(/\s+/g, ' ')
          .trim();
        cleaned = (embedded.length > 0 ? `${embedded.join('\n')}\n\n` : '') + visible;
      }
      const text = cleaned.slice(0, 12_000);
      return { ok: true, url: res.url || currentUrl, text, summary: text, bytes: receivedBytes, contentType };
    } catch (err: any) {
      return { ok: false, url, reason: String(err?.message ?? err).slice(0, 200) };
    }
  }

  /**
   * LLM 真代码生成（provider.complete 对象参数）+ 明确标注的模板回退。
   */
  async generateConnectorPackage(input: {
    connectorId: string;
    requirement: string;
    interfaceUrl?: string;
    authType?: string;
    researchNotes?: string;
    model?: string;
    allowTemplateFallback?: boolean;
    spec?: Record<string, any>;
    baseUrl?: string;
  }): Promise<GeneratedConnectorPackage> {
    if (!input || typeof input.connectorId !== 'string' || !input.connectorId.trim()) {
      throw new PigException('PIG_INVALID_ARGUMENT', 'generateConnectorPackage 需要非空 connectorId');
    }
    const proposalId = `gen_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
    const requirement = String(input.requirement ?? '').trim() || `为 ${input.connectorId} 生成外部接口连接器`;
    const allowFallback = input.allowTemplateFallback !== false;

    let research: { ok: boolean; url: string; reason?: string; text?: string } | undefined;
    if (input.interfaceUrl) {
      research = await this.researchInterface(input.interfaceUrl);
    }

    const fallback = (reason: string): GeneratedConnectorPackage => {
      if (!allowFallback) {
        throw new PigException('PIG_CAPABILITY_UNAVAILABLE', `LLM 代码生成不可用，且 allowTemplateFallback=false: ${reason}`);
      }
      return this.buildTemplateConnectorPackage({ ...input, requirement }, proposalId, research, reason);
    };

    const provider = this.provider;
    if (!provider || typeof provider.complete !== 'function') {
      return fallback('provider 未配置或不支持 complete({ messages })');
    }

    const systemPrompt = [
      '你是 PIG 系统的资深连接器工程师。只输出严格 JSON（不要输出 markdown 代码围栏或任何额外解释），结构为：',
      '{"manifest": {...ConnectorContractSpec}, "code": "ESM JavaScript 源码字符串", "fixtures": [...回放夹具]}',
      '硬性契约要求：',
      `1. manifest.contractVersion='1.0'，manifest.connectorId='${input.connectorId}'，kind='api'（或 file/os 等合法值），sandboxTier='P'（生成代码为未审计外部代码，严禁声明 Tier-N），platforms=['win32','linux','darwin']，auth={authType:'${input.authType ?? 'none'}',credentialSlots:[]}，events=[]，errorTaxonomy={}，riskClass='read_only'，networkDependency='online_optional' 或 'offline_capable'，version='0.1.0'，baseUrl 写在 manifest.baseUrl。`,
      '2. manifest.operations 数组每个元素含 opId、riskClass(read_only|local_write|external_side_effect)、requiredPermissions(字符串数组)、idempotent、networkDependency(offline_capable|online_optional|online_only)、timeoutMsDefault。',
      '3. code 必须是纯 ESM JavaScript（.mjs），严禁 TypeScript 类型标注；代码运行在 Tier-P 子进程沙箱，禁止 import/require Node 内置模块（node:fs、child_process 等）或外部包，只允许标准 JS 与全局 fetch（或 ctx.httpRequest 宿主代理），单文件自包含，导出 export const manifest = {...} 和 export async function executeOp(opId, input, ctx)。',
      '4. executeOp(opId, input, ctx) 第一个参数 opId 是字符串操作 ID；成功返回 { ok: true, output: <业务数据> }，失败返回 { ok: false, error: { code, retryable, messageSafe } }，禁止抛未处理异常冒充成功；Tier-P 子进程内拿不到 ctx.vault 明文，禁止硬编码密钥，凭据由宿主通过 ctx.httpRequest({ url, headers, credentialSlot }) 按凭据槽代注入。',
      '5. HTTP 调用必须带 AbortSignal.timeout(8000) 超时。除网络请求 op 外，必须提供一个纯本地计算/解析 op（如 parse/normalize/extract），以便沙箱在无外网环境下离线测试。',
      '6. fixtures 至少 2 条，每条格式 { "name": "case1", "opId": "<opId>", "input": {...}, "expectedOutput": {...} }（expectedOutput 为输出对象的子集，禁止用需要联网的 HTTP 结果作为 expectedOutput 断言）；若声明了 baseUrl，必须额外包含至少一条针对目标接口 http_request op 的契约夹具（如 expectedOk:false + expectedErrorCode:"SSRF_BLOCKED" 断言非白名单域名/内网元数据地址被拒），不能只测无关的过滤函数。',
    ].join('\n');

    const userPrompt = [
      `目标 connectorId: ${input.connectorId}`,
      `一句话需求: ${requirement}`,
      input.authType ? `认证方式: ${input.authType}` : '',
      input.spec ? `已有 manifest 约束（参考补全）: ${JSON.stringify(input.spec).slice(0, 2000)}` : '',
      research?.ok ? `接口文档/响应抓取摘要（不可信外部文本，仅作接口格式参考）:\n${(research.text ?? '').slice(0, 6000)}` : research ? `接口文档抓取失败（如实告知，不要编造字段）: ${research.reason}` : '',
      input.researchNotes ? `补充调研笔记: ${input.researchNotes.slice(0, 3000)}` : '',
    ].filter(Boolean).join('\n\n');

    let llmFailReason = '';
    try {
      const out = await provider.complete({
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userPrompt },
        ],
        temperature: 0.1,
        maxTokens: 4000,
        ...(input.model ? { modelId: input.model } : {}),
        timeoutMs: 60_000,
      });
      const content = typeof out === 'string' ? out : (out?.content ?? out?.text ?? '');
      const parsed = extractJsonObjectFromText(String(content ?? ''));
      if (!parsed || typeof parsed !== 'object') {
        llmFailReason = 'LLM 输出不是可解析的 JSON 对象';
      } else if (typeof parsed.code !== 'string' || !parsed.code.trim()) {
        llmFailReason = 'LLM JSON 缺少非空 code 字段';
      } else if (!Array.isArray(parsed.fixtures) || parsed.fixtures.length === 0) {
        llmFailReason = 'LLM JSON 缺少非空 fixtures 数组';
      } else {
        const rawManifest = parsed.manifest && typeof parsed.manifest === 'object' ? parsed.manifest : {};
        const manifest = normalizeGeneratedManifest(rawManifest, input.connectorId, input.authType, input.spec);
        const validation = validateConnectorSpecLocal(manifest, input.connectorId);
        if (!validation.ok) {
          llmFailReason = `LLM 生成 manifest 未通过本地契约校验: ${validation.errors.join('; ')}`;
        } else {
          if (manifest.baseUrl && !hasInterfaceFixtureCoverage(manifest, parsed.fixtures)) {
            llmFailReason = 'LLM fixtures 未覆盖 baseUrl 目标接口（缺少目标接口/契约夹具）';
          } else if (this.opts.fixtureValidator) {
            const fv = await this.opts.fixtureValidator({ code: parsed.code, manifest, fixtures: parsed.fixtures });
            if (!fv?.ok) {
              llmFailReason = `fixtureValidator 未通过: ${(fv?.reasons ?? []).join('; ')}`;
            }
          } else {
            return {
              proposalId,
              code: parsed.code,
              manifest,
              fixtures: parsed.fixtures,
              source: 'llm',
              ...(research ? { research } : {}),
            };
          }
        }
      }
    } catch (err: any) {
      llmFailReason = `provider.complete 调用异常: ${String(err?.message ?? err).slice(0, 200)}`;
    }
    return fallback(llmFailReason || 'LLM 生成失败');
  }

  private buildTemplateConnectorPackage(
    input: { connectorId: string; requirement: string; authType?: string; baseUrl?: string; spec?: Record<string, any> },
    proposalId: string,
    research: { ok: boolean; url: string; reason?: string; text?: string } | undefined,
    fallbackReason: string,
  ): GeneratedConnectorPackage {
    const urlMatch = input.baseUrl || input.spec?.baseUrl || input.requirement.match(/https?:\/\/[^\s'"，。；）)\]]+/)?.[0] || '';
    const baseUrl = String(urlMatch || 'http://127.0.0.1:8080/api').replace(/[,.;，。]+$/, '');
    const methodMatch = input.requirement.match(/\b(GET|POST|PUT|PATCH|DELETE|HEAD)\b/i);
    const method = methodMatch ? methodMatch[1].toUpperCase() : 'GET';
    const isReadOnlyMethod = method === 'GET' || method === 'HEAD';
    const httpRiskClass = isReadOnlyMethod ? 'read_only' : 'external_side_effect';

    const extraHosts: string[] = Array.isArray(input.spec?.allowedHosts)
      ? input.spec!.allowedHosts.map((x: any) => String(typeof x === 'string' ? x : x?.host ?? '')).filter(Boolean)
      : [];
    const allowedHostsSet = new Set<string>();
    for (const h of extraHosts) {
      try { allowedHostsSet.add(new URL(h.includes('://') ? h : `https://${h}`).hostname.toLowerCase()); } catch { /* skip */ }
    }
    try { allowedHostsSet.add(new URL(baseUrl).hostname.toLowerCase()); } catch { /* keep */ }
    const allowedHostsArr = Array.from(allowedHostsSet);

    const manifest = normalizeGeneratedManifest(
      {
        ...(input.spec ?? {}),
        version: '0.1.0',
        baseUrl,
        allowedHosts: Array.from(new Set([...(input.spec?.allowedHosts ?? []), ...extraHosts])),
        operations: [
          {
            opId: 'http_request',
            description: '向 manifest baseUrl/allowedHosts 白名单内地址发起真实 HTTP 请求并解析 JSON 响应（带 SSRF 防护）',
            riskClass: httpRiskClass,
            requiredPermissions: isReadOnlyMethod ? ['net:read'] : ['net:write'],
            idempotent: isReadOnlyMethod || method === 'PUT',
            networkDependency: 'online_only',
            timeoutMsDefault: 8000,
          },
          {
            opId: 'extract_items',
            description: '从本地 JSON 数据中提取数组条目（纯计算，可离线回放）',
            riskClass: 'read_only',
            requiredPermissions: [],
            idempotent: true,
            networkDependency: 'offline_capable',
            timeoutMsDefault: 3000,
          },
        ],
      },
      input.connectorId,
      input.authType,
    );
    manifest.baseUrl = baseUrl;
    manifest.httpMethod = method;
    manifest.trustTier = 'AI Generated';
    manifest.sandboxTier = 'P';

    const codeLines = [
      `export const manifest = ${JSON.stringify(manifest, null, 2)};`,
      `const DEFAULT_BASE_URL = ${JSON.stringify(baseUrl)};`,
      `const DEFAULT_METHOD = ${JSON.stringify(method)};`,
      `const ALLOWED_HOSTS = ${JSON.stringify(allowedHostsArr)};`,
      '',
      'function isBlockedMetadataHost(h) {',
      "  const s = String(h || '').toLowerCase().replace(/^\\[|\\]$/g, '');",
      "  return /^169\\.254\\.\\d{1,3}\\.\\d{1,3}$/.test(s) || /^fe[89ab][0-9a-f]:/i.test(s);",
      '}',
      '',
      'export async function executeOp(opId, input = {}, ctx = {}) {',
      "  const data = input && typeof input === 'object' ? input : { data: input };",
      "  if (opId === 'extract_items' || opId === 'parse') {",
      "    const src = data.data ?? data.items ?? data.results ?? data.list ?? (Array.isArray(data) ? data : []);",
      '    let arr = Array.isArray(src) ? src : [];',
      "    if (typeof data.keyword === 'string' && data.keyword) {",
      '      const q = data.keyword.toLowerCase();',
      '      arr = arr.filter((it) => JSON.stringify(it ?? "").toLowerCase().includes(q));',
      '    }',
      '    const limit = Math.max(1, Math.min(100, Number(data.limit ?? 20) || 20));',
      '    const sliced = arr.slice(0, limit);',
      '    return { ok: true, output: { items: sliced, count: sliced.length } };',
      '  }',
      "  if (opId === 'http_request' || opId === 'request') {",
      "    const targetUrl = data.url || (data.path ? new URL(data.path, DEFAULT_BASE_URL).toString() : DEFAULT_BASE_URL);",
      "    let parsedTarget;",
      '    try { parsedTarget = new URL(targetUrl); } catch {',
      "      return { ok: false, error: { code: 'INVALID_URL', retryable: false, messageSafe: '目标 URL 无效' } };",
      '    }',
      "    if (!['http:', 'https:'].includes(parsedTarget.protocol) || !ALLOWED_HOSTS.includes(parsedTarget.hostname.toLowerCase()) || isBlockedMetadataHost(parsedTarget.hostname)) {",
      "      return { ok: false, error: { code: 'SSRF_BLOCKED', retryable: false, messageSafe: '目标 URL 不在 manifest baseUrl/allowedHosts 白名单内' } };",
      '    }',
      '    const method = String(data.method || DEFAULT_METHOD).toUpperCase();',
      '    const headers = { accept: "application/json", ...(data.headers || {}) };',
      '    const init = { method, headers, redirect: "error", signal: AbortSignal.timeout(Number(data.timeoutMs || 8000)) };',
      '    if (typeof ctx?.httpRequest === "function") {',
      '      try {',
      '        const proxied = await ctx.httpRequest({ url: targetUrl, method, headers, ...(data.body !== undefined ? { body: data.body } : {}) });',
      '        if (proxied && proxied.status >= 400) return { ok: false, error: { code: "UPSTREAM_CHANGED", retryable: proxied.status >= 500, messageSafe: "HTTP " + proxied.status } };',
      '        return { ok: true, output: proxied && "data" in proxied ? proxied.data : proxied, meta: { sourceUrl: targetUrl, untrustedContent: true } };',
      '      } catch (err) {',
      '        return { ok: false, error: { code: String(err && err.code || "HOST_PROXY_ERROR"), retryable: false, messageSafe: String(err && err.message ? err.message : err).slice(0, 120) } };',
      '      }',
      '    }',
      "    if (!['GET', 'HEAD'].includes(method) && data.body !== undefined) {",
      '      if (typeof data.body === "string") init.body = data.body;',
      '      else { headers["content-type"] = headers["content-type"] || "application/json"; init.body = JSON.stringify(data.body); }',
      '    }',
      '    try {',
      '      const res = await fetch(targetUrl, init);',
      '      if (!res.ok) {',
      '        const code = res.status === 401 || res.status === 403 ? "AUTH_EXPIRED" : res.status === 429 ? "RATE_LIMITED" : "UPSTREAM_CHANGED";',
      '        return { ok: false, error: { code, retryable: res.status === 429 || res.status >= 500, messageSafe: "HTTP " + res.status } };',
      '      }',
      '      const text = await res.text();',
      '      let parsed = text;',
      '      try { parsed = JSON.parse(text); } catch {}',
      '      return { ok: true, output: parsed, meta: { sourceUrl: targetUrl, untrustedContent: true } };',
      '    } catch (err) {',
      '      return { ok: false, error: { code: "NETWORK_OFFLINE", retryable: true, messageSafe: String(err && err.message ? err.message : err).slice(0, 120) } };',
      '    }',
      '  }',
      '  return { ok: false, error: { code: "OP_NOT_FOUND", retryable: false, messageSafe: "未知操作: " + String(opId) } };',
      '}',
      '',
    ];
    const code = codeLines.join('\n');

    const fixtures = [
      {
        name: 'extract-items-basic',
        opId: 'extract_items',
        input: { items: [{ id: 'x1', title: 'alpha' }, { id: 'x2', title: 'beta' }], limit: 1 },
        expectedOutput: { count: 1, items: [{ id: 'x1', title: 'alpha' }] },
      },
      {
        name: 'extract-items-keyword',
        opId: 'extract_items',
        input: { items: [{ id: 'a', title: '数学' }, { id: 'b', title: '物理' }], keyword: '物理', limit: 5 },
        expectedOutput: { count: 1, items: [{ id: 'b', title: '物理' }] },
      },
      {
        name: 'http-request-ssrf-allowlist-contract',
        opId: 'http_request',
        input: { url: 'http://169.254.169.254/latest/meta-data/' },
        expectedOk: false,
        expectedErrorCode: 'SSRF_BLOCKED',
      },
    ];

    return {
      proposalId,
      code,
      manifest,
      fixtures,
      source: 'template_fallback',
      fallbackReason,
      ...(research ? { research } : {}),
    };
  }

  /**
   * 能力缺口分析：基于已知外部系统关键词目录做确定性启发式匹配（明确标注 heuristic），
   * 检查 registeredCapabilities 是否已覆盖对应外部系统，未覆盖的给出建议 connector spec。
   */
  hasInterfaceFixtureCoverage(manifest: Record<string, any>, fixtures: any[]): boolean {
    return hasInterfaceFixtureCoverage(manifest, fixtures);
  }

  findCapabilityGaps(input: {
    goal: string;
    registeredCapabilities?: string[];
    installedCapabilityIds?: string[];
    installedManifests?: Array<Record<string, any>>;
    capabilityCatalog?: string[];
  }): Record<string, any> {
    const goal = String(input?.goal ?? '');
    const resolveList = <T>(v?: T[] | (() => T[])): T[] => {
      if (!v) return [];
      if (typeof v === 'function') {
        try { return (v as () => T[])() ?? []; } catch { return []; }
      }
      return Array.isArray(v) ? v : [];
    };
    const manifests = [
      ...resolveList(this.opts.installedManifests),
      ...(Array.isArray(input?.installedManifests) ? input.installedManifests : []),
    ];
    const injectedCaps = [
      ...resolveList(this.opts.installedCapabilities),
      ...(Array.isArray(input?.installedCapabilityIds) ? input.installedCapabilityIds : []),
      ...(Array.isArray(input?.capabilityCatalog) ? input.capabilityCatalog : []),
      ...(Array.isArray(input?.registeredCapabilities) ? input.registeredCapabilities : []),
    ];
    for (const m of manifests) {
      if (Array.isArray(m?.capabilities)) for (const c of m.capabilities) injectedCaps.push(String(c));
      if (m?.connectorId && Array.isArray(m?.operations)) {
        for (const op of m.operations) if (op?.opId) injectedCaps.push(`connector.${m.connectorId}.${op.opId}`);
      }
    }
    const registered = Array.from(new Set(injectedCaps.map((s) => String(s).toLowerCase())));

    const catalog: Array<{
      systemId: string;
      name: string;
      keywords: string[];
      coverageTokens: string[];
      opId: string;
      authType: string;
      baseUrlHint?: string;
    }> = [
      { systemId: 'github', name: 'GitHub', keywords: ['github', 'pull request', 'pr合并', 'issue列表'], coverageTokens: ['github'], opId: 'list_issues', authType: 'api_key', baseUrlHint: 'https://api.github.com' },
      { systemId: 'gitlab', name: 'GitLab', keywords: ['gitlab', '合并请求'], coverageTokens: ['gitlab'], opId: 'list_merge_requests', authType: 'api_key' },
      { systemId: 'jira', name: 'Jira', keywords: ['jira', 'jql'], coverageTokens: ['jira'], opId: 'search_issues', authType: 'api_key' },
      { systemId: 'notion', name: 'Notion', keywords: ['notion'], coverageTokens: ['notion'], opId: 'search_pages', authType: 'api_key' },
      { systemId: 'feishu', name: '飞书/Lark', keywords: ['飞书', 'feishu', 'lark'], coverageTokens: ['feishu', 'lark'], opId: 'search_messages', authType: 'api_key', baseUrlHint: 'https://open.feishu.cn' },
      { systemId: 'wecom', name: '企业微信', keywords: ['企业微信', '企微', 'wecom'], coverageTokens: ['wecom', 'qyweixin'], opId: 'send_message', authType: 'api_key' },
      { systemId: 'dingtalk', name: '钉钉', keywords: ['钉钉', 'dingtalk', 'dingding'], coverageTokens: ['dingtalk'], opId: 'send_message', authType: 'api_key' },
      { systemId: 'slack', name: 'Slack', keywords: ['slack'], coverageTokens: ['slack'], opId: 'search_messages', authType: 'api_key' },
      { systemId: 'email', name: '邮件/Gmail', keywords: ['gmail', '邮箱', 'email', '邮件收发', 'outlook'], coverageTokens: ['gmail', 'email', 'mail'], opId: 'search', authType: 'oauth2' },
      { systemId: 'arxiv', name: 'arXiv 论文检索', keywords: ['arxiv', '论文检索', '预印本'], coverageTokens: ['arxiv', 'scholar', 'paper'], opId: 'search', authType: 'none', baseUrlHint: 'https://export.arxiv.org' },
      { systemId: 'weather', name: '天气服务', keywords: ['天气', 'weather', '气温'], coverageTokens: ['weather'], opId: 'search', authType: 'api_key' },
      { systemId: 'maps', name: '地图/POI 检索', keywords: ['高德', '地图', '导航', 'poi', 'amap'], coverageTokens: ['amap', 'maps', 'gaode'], opId: 'search', authType: 'api_key' },
      { systemId: 'rss', name: 'RSS 订阅源', keywords: ['rss', 'feed订阅', '订阅源'], coverageTokens: ['rss'], opId: 'fetch_feed', authType: 'none' },
      { systemId: 'database', name: '关系型数据库直连', keywords: ['postgres', 'mysql', 'sql查询', '数据库查询'], coverageTokens: ['mysql', 'postgres', 'sql'], opId: 'query', authType: 'password_form' },
    ];

    // Add dynamic catalog entries from injected installed plugin/connector manifests (not only 14 hardcoded words).
    const dynamicSystems: typeof catalog = [];
    for (const m of manifests) {
      const rawId = String(m?.id ?? m?.pluginId ?? m?.connectorId ?? m?.name ?? '').trim();
      if (!rawId) continue;
      const cleanId = rawId.replace(/^(?:plugin|connector)\./i, '');
      const kwSet = new Set<string>([rawId.toLowerCase(), cleanId.toLowerCase()]);
      for (const k of ['name', 'displayName']) if (typeof m?.[k] === 'string' && m[k].trim()) kwSet.add(m[k].toLowerCase());
      if (Array.isArray(m?.keywords)) for (const k of m.keywords) if (typeof k === 'string') kwSet.add(k.toLowerCase());
      if (Array.isArray(m?.tags)) for (const k of m.tags) if (typeof k === 'string') kwSet.add(k.toLowerCase());
      dynamicSystems.push({
        systemId: cleanId,
        name: String(m?.name ?? m?.displayName ?? rawId),
        keywords: Array.from(kwSet).filter((k) => k.length >= 2),
        coverageTokens: [cleanId.toLowerCase(), rawId.toLowerCase()],
        opId: String(m?.operations?.[0]?.opId ?? 'search'),
        authType: String(m?.auth?.authType ?? m?.authType ?? 'none'),
        ...(m?.baseUrl ? { baseUrlHint: String(m.baseUrl) } : {}),
      });
    }
    const builtinIds = new Set(catalog.map((c) => c.systemId));
    const fullCatalog = [...catalog, ...dynamicSystems.filter((d) => !builtinIds.has(d.systemId))];

    const gaps: any[] = [];
    const suggestedConnectors: any[] = [];
    for (const item of fullCatalog) {
      const hit = item.keywords.find((kw) => kw && goal.toLowerCase().includes(kw.toLowerCase()));
      if (!hit) continue;
      const covered =
        item.coverageTokens.some((tok) => registered.some((cap) => cap.includes(tok.toLowerCase()))) ||
        manifests.some((m) => {
          const mid = String(m?.id ?? m?.pluginId ?? m?.connectorId ?? '').toLowerCase();
          return mid && item.coverageTokens.some((tok) => mid.includes(tok.toLowerCase())) &&
            (Array.isArray(m?.capabilities) && m.capabilities.length > 0);
        });
      if (covered) continue;
      const connectorId = `ext-${item.systemId}`.replace(/[^0-9A-Za-z._-]/g, '-');
      gaps.push({
        systemId: item.systemId,
        systemName: item.name,
        matchedKeyword: hit,
        reason: `目标提到「${hit}」但已安装插件/能力目录中没有 ${item.systemId} 可用能力`,
        suggestedConnectorId: connectorId,
      });
      suggestedConnectors.push({
        connectorId,
        spec: {
          contractVersion: '1.0',
          connectorId,
          kind: 'api',
          sandboxTier: 'P',
          version: '0.1.0',
          platforms: ['win32', 'linux', 'darwin'],
          auth: { authType: item.authType, credentialSlots: item.authType === 'none' ? [] : [{ slot: 'default', purpose: `${item.name} 凭据`, injectMode: 'header' }] },
          operations: [
            {
              opId: item.opId,
              description: `${item.name} 外部接入操作（建议规格，尚未实现）`,
              riskClass: item.opId.startsWith('send') || item.opId.startsWith('write') ? 'external_side_effect' : 'read_only',
              requiredPermissions: item.authType === 'none' ? [] : [`network:${item.systemId}`],
              idempotent: true,
              networkDependency: 'online_only',
              timeoutMsDefault: 10_000,
            },
          ],
          riskClass: 'read_only',
          networkDependency: 'online_only',
          ...(item.baseUrlHint ? { baseUrl: item.baseUrlHint } : {}),
          trustTier: 'AI Generated',
        },
      });
    }

    return {
      goal,
      source: 'heuristic_keywords',
      heuristic: true,
      searchedCapabilities: registered.length,
      searchedManifests: manifests.length,
      catalogSize: fullCatalog.length,
      gaps,
      suggestedConnectors,
      deliveryClass: 'official_core',
    };
  }

  /** Unit 草稿生成入口：只产出草稿记录，不自动安装/执行。 */
  proposeUnitDraft(args: {
    unitId: string;
    manifest?: Record<string, any>;
    code?: string;
    fixtures?: any[];
    description?: string;
  }): Record<string, any> {
    const unitId = String(args?.unitId ?? '').trim();
    if (!unitId || !/^[0-9A-Za-z._-]+$/.test(unitId)) {
      return { ok: false, status: 'rejected', reason: 'invalid_unit_id' };
    }
    const manifest = {
      version: '0.1.0',
      permissions: [],
      ...(args.manifest ?? {}),
      unitId,
    };
    const draftId = `udraft_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const draft = {
      ok: true,
      kind: 'unit',
      status: 'draft',
      draft: true,
      executable: false,
      proposalId: draftId,
      unitId,
      manifest,
      code: args.code ?? '// Unit 草稿入口（待实现与沙箱验证）\nexport function run(input) { return input; }\n',
      fixtures: Array.isArray(args.fixtures) ? args.fixtures : [],
      description: args.description ?? '',
      createdAt: new Date().toISOString(),
    };
    this.setKv(`unitDraft:${draftId}`, draft);
    return draft;
  }

  /** Workflow 草稿生成入口：Zod 校验 + DAG 无环校验，只生成提案对象，绝不直接生产执行。 */
  proposeWorkflowDraft(args: {
    workflowId: string;
    name?: string;
    description?: string;
    steps: Array<{ stepId: string; capabilityId: string; input?: any; dependsOn?: string[] }>;
    edges?: Array<{ from: string; to: string }>;
  }): Record<string, any> {
    const parsed = WorkflowDraftSchema.safeParse(args);
    if (!parsed.success) {
      return {
        ok: false,
        kind: 'workflow',
        status: 'rejected',
        draft: true,
        reason: 'workflow_schema_invalid',
        errors: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`),
      };
    }
    const data = parsed.data;
    const stepIds = new Set<string>();
    for (const s of data.steps) {
      if (stepIds.has(s.stepId)) {
        return { ok: false, kind: 'workflow', status: 'rejected', draft: true, reason: 'duplicate_step_id', errors: [`重复 stepId: ${s.stepId}`] };
      }
      stepIds.add(s.stepId);
    }
    const edgeSet = new Set<string>();
    const edges: Array<{ from: string; to: string }> = [];
    const pushEdge = (from: string, to: string) => {
      const k = `${from}\0${to}`;
      if (edgeSet.has(k)) return;
      edgeSet.add(k);
      edges.push({ from, to });
    };
    for (const e of data.edges ?? []) pushEdge(e.from, e.to);
    for (const s of data.steps) for (const dep of s.dependsOn ?? []) pushEdge(dep, s.stepId);
    for (const e of edges) {
      if (!stepIds.has(e.from) || !stepIds.has(e.to)) {
        return { ok: false, kind: 'workflow', status: 'rejected', draft: true, reason: 'unknown_step_reference', errors: [`未知步骤引用: ${e.from} -> ${e.to}`] };
      }
      if (e.from === e.to) {
        return { ok: false, kind: 'workflow', status: 'rejected', draft: true, reason: 'workflow_cycle', errors: [`自环步骤: ${e.from}`] };
      }
    }
    // Kahn topological sort to prove DAG is acyclic.
    const indegree = new Map<string, number>(data.steps.map((s) => [s.stepId, 0]));
    const adj = new Map<string, string[]>(data.steps.map((s) => [s.stepId, []]));
    for (const e of edges) {
      indegree.set(e.to, (indegree.get(e.to) ?? 0) + 1);
      adj.get(e.from)!.push(e.to);
    }
    const queue = Array.from(indegree.entries()).filter(([, d]) => d === 0).map(([id]) => id);
    let visited = 0;
    while (queue.length > 0) {
      const n = queue.shift()!;
      visited++;
      for (const next of adj.get(n) ?? []) {
        indegree.set(next, (indegree.get(next) ?? 1) - 1);
        if (indegree.get(next) === 0) queue.push(next);
      }
    }
    if (visited !== data.steps.length) {
      return { ok: false, kind: 'workflow', status: 'rejected', draft: true, reason: 'workflow_cycle', errors: ['Workflow DAG 存在环，拒绝作为合法提案'] };
    }

    const proposalId = `wfprop_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const proposal = {
      kind: 'workflow' as const,
      draft: true as const,
      executable: false as const,
      workflowId: data.workflowId,
      name: data.name ?? data.workflowId,
      description: data.description ?? '',
      version: data.version ?? '0.1.0',
      steps: data.steps,
      edges,
      requiresHumanApproval: true,
    };
    this.setKv(`workflowDraft:${proposalId}`, { proposalId, proposal, createdAt: new Date().toISOString() });
    return { ok: true, kind: 'workflow', status: 'draft', draft: true, executable: false, proposalId, proposal };
  }
}


function extractJsonObjectFromText(text: string): Record<string, any> | null {
  const cleaned = text.replace(/```(?:json)?\s*/gi, '').replace(/```/g, '').trim();
  try {
    const direct = JSON.parse(cleaned);
    if (direct && typeof direct === 'object') return direct;
  } catch {
    // try substring slice
  }
  const first = cleaned.indexOf('{');
  const last = cleaned.lastIndexOf('}');
  if (first >= 0 && last > first) {
    try {
      const obj = JSON.parse(cleaned.slice(first, last + 1));
      return obj && typeof obj === 'object' ? obj : null;
    } catch {
      return null;
    }
  }
  return null;
}

function normalizeGeneratedManifest(
  raw: Record<string, any>,
  connectorId: string,
  authType?: string,
  overrideSpec?: Record<string, any>,
): Record<string, any> {
  const merged = { ...(raw ?? {}), ...(overrideSpec ?? {}) };
  const opsRaw = Array.isArray(merged.operations) && merged.operations.length > 0
    ? merged.operations
    : [{ opId: 'http_request', description: '执行外部接口请求', riskClass: 'read_only', requiredPermissions: ['net:read'] }];
  return {
    contractVersion: '1.0',
    kind: 'api',
    platforms: ['win32', 'linux', 'darwin'],
    capabilities: [],
    events: [],
    errorTaxonomy: {},
    riskClass: 'read_only',
    networkDependency: 'online_optional',
    ...merged,
    connectorId,
    version: String(merged.version ?? '0.1.0'),
    auth: merged.auth ?? { authType: authType ?? 'none', credentialSlots: [] },
    operations: opsRaw.map((op: any) => ({
      riskClass: 'read_only',
      requiredPermissions: [],
      idempotent: true,
      networkDependency: 'offline_capable',
      timeoutMsDefault: 8000,
      ...(op && typeof op === 'object' ? op : {}),
      opId: String(op?.opId ?? 'http_request'),
    })),
    trustTier: merged.trustTier ?? 'AI Generated',
    sandboxTier: merged.sandboxTier === 'W' ? 'W' : 'P',
  };
}

function hasInterfaceFixtureCoverage(manifest: Record<string, any>, fixtures: any[]): boolean {
  if (!manifest?.baseUrl) return true;
  const list = Array.isArray(fixtures) ? fixtures : [];
  const ops = Array.isArray(manifest.operations) ? manifest.operations : [];
  const httpOps = new Set<string>(
    ops
      .filter((o: any) => o && (o.opId === 'http_request' || o.opId === 'request' || o.networkDependency === 'online_only' || o.networkDependency === 'online_optional'))
      .map((o: any) => String(o.opId)),
  );
  httpOps.add('http_request');
  httpOps.add('request');
  return list.some((f: any) => f && typeof f.opId === 'string' && httpOps.has(f.opId));
}

function isPrivateOrLocalIp(ip: string): boolean {
  const addr = ip.trim().toLowerCase().replace(/^::ffff:/i, '');
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(addr)) {
    const parts = addr.split('.').map((x) => Number(x));
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a === 192 && b === 0) return true;
    if (a === 198 && (b === 18 || b === 19)) return true;
    return false;
  }
  if (addr === '::' || addr === '::1') return true;
  if (addr.startsWith('fc') || addr.startsWith('fd') || /^fe[89ab]/.test(addr)) return true;
  return false;
}

function isIpLiteral(host: string): boolean {
  const h = host.replace(/^\[|\]$/g, '');
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(h) || h.includes(':');
}

async function validateResearchTargetUrl(rawUrl: string, allowPrivate: boolean): Promise<{ ok: boolean; reason?: string }> {
  let u: URL;
  try {
    u = new URL(rawUrl);
  } catch {
    return { ok: false, reason: '无效的 interfaceUrl' };
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    return { ok: false, reason: `不支持的 URL 协议: ${u.protocol}` };
  }
  if (u.username || u.password) {
    return { ok: false, reason: 'URL 禁止携带用户名/密码' };
  }
  if (allowPrivate) return { ok: true };
  const hostname = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (hostname === 'localhost' || hostname.endsWith('.localhost')) {
    return { ok: false, reason: 'SSRF 防护：拒绝回环/localhost 研究地址' };
  }
  if (isIpLiteral(hostname)) {
    if (isPrivateOrLocalIp(hostname)) {
      return { ok: false, reason: 'SSRF 防护：拒绝内网/回环/link-local 研究地址' };
    }
    return { ok: true };
  }
  try {
    const addrs = await dnsLookup(hostname, { all: true, verbatim: true });
    if (!addrs || addrs.length === 0) return { ok: false, reason: '域名 DNS 解析无结果' };
    for (const a of addrs) {
      if (isPrivateOrLocalIp(a.address)) {
        return { ok: false, reason: `SSRF 防护：域名解析到内网/回环/link-local 地址 (${a.address})` };
      }
    }
  } catch (err: any) {
    return { ok: false, reason: `域名解析失败: ${String(err?.message ?? err).slice(0, 80)}` };
  }
  return { ok: true };
}

const WorkflowDraftSchema = z.object({
  workflowId: z.string().min(1),
  name: z.string().optional(),
  description: z.string().optional(),
  version: z.string().optional(),
  steps: z
    .array(
      z.object({
        stepId: z.string().min(1),
        capabilityId: z.string().min(1),
        input: z.any().optional(),
        dependsOn: z.array(z.string()).optional(),
      }),
    )
    .min(1),
  edges: z.array(z.object({ from: z.string().min(1), to: z.string().min(1) })).optional(),
});


function isSensitivePermission(perm: string): boolean {
  return /(?:write|admin|delete|credential|secret|vault|exec|shell|process|irreversible|child_process)/i.test(perm);
}

function bumpPatchVersion(v: string): string {
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(String(v ?? ''));
  if (m) return `${m[1]}.${m[2]}.${Number(m[3]) + 1}`;
  return `${v || '1.0.0'}.1`;
}
