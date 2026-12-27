/**
 * Offline-first 连接状态监测与 9 项执行前离线自检（OfflinePreflight）。
 */
import os from 'node:os';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { PigException } from '@pig/contract';

export type ConnectivityMode =
  | 'online'
  | 'internet_offline'
  | 'grid_partition'
  | 'standalone'
  | 'reconciling';

export interface ConnectivityState {
  mode: ConnectivityMode;
  wanReachable: boolean;
  reachableNodeIds: string[];
  partitionViewHash?: string;
  detectedAt: string;
  staleAfterMs: number;
}

export interface ConnectivityMonitorOptions {
  nodeId?: string;
  probeWan?: () => Promise<boolean> | boolean;
  probePeers?: () => Promise<string[]> | string[];
  /** 连续失败次数达到该阈值才判不可达（默认 3 次）。 */
  failureThreshold?: number;
  /** 或从首次失败起经过该窗口毫秒数仍失败也判不可达（默认 20_000，处于 15~30s 窗口）。 */
  failureWindowMs?: number;
  /** 恢复进入 reconciling 后执行的对账任务；抛错时保持 reconciling 待下轮重试。 */
  reconcile?: () => Promise<void> | void;
  /** 对账完成后、回到 online 前触发。 */
  onReconciled?: () => void | Promise<void>;
}

async function defaultProbeWan(): Promise<boolean> {
  try {
    const res = await fetch('https://www.gstatic.com/generate_204', {
      method: 'GET',
      signal: AbortSignal.timeout(3000),
    });
    // 任何真实 HTTP 响应（含 204/3xx/4xx）都证明外网 TCP/HTTP 可达；只有网络异常/超时算不可达。
    void res;
    return true;
  } catch {
    return false;
  }
}

export class ConnectivityMonitor {
  private nodeId: string;
  private probeWan: () => Promise<boolean> | boolean;
  private probePeers: () => Promise<string[]> | string[];
  private explicitPeerProbe: boolean;
  private state: ConnectivityState;
  private expectedPeers: string[] = [];
  private listeners = new Set<(s: ConnectivityState) => void>();
  private staleAfterMs = 60_000;
  private failureThreshold: number;
  private failureWindowMs: number;
  private consecutiveFailures = 0;
  private firstFailureAt = 0;
  private timer: NodeJS.Timeout | null = null;
  private polling = false;
  private reconcileTask?: () => Promise<void> | void;
  private onReconciledCb?: () => void | Promise<void>;
  private reconcilePromise: Promise<void> | null = null;
  public lastReconcileError?: string;

  constructor(opts?: ConnectivityMonitorOptions) {
    this.nodeId = opts?.nodeId ?? 'local-node';
    this.probeWan = opts?.probeWan ?? defaultProbeWan;
    this.explicitPeerProbe = Boolean(opts?.probePeers);
    this.probePeers = opts?.probePeers ?? (async () => (
      this.expectedPeers.length > 0 ? this.expectedPeers : this.state.reachableNodeIds
    ));
    this.failureThreshold = Math.max(1, Math.floor(opts?.failureThreshold ?? 3));
    this.failureWindowMs = Math.max(0, Number(opts?.failureWindowMs ?? 20_000));
    this.reconcileTask = opts?.reconcile;
    this.onReconciledCb = opts?.onReconciled;
    this.state = {
      mode: 'online',
      wanReachable: true,
      reachableNodeIds: [],
      detectedAt: new Date().toISOString(),
      staleAfterMs: this.staleAfterMs,
    };
  }

  private emit(): void {
    const snapshot = this.getState();
    for (const fn of this.listeners) {
      try { fn(snapshot); } catch { /* ignore listener errors */ }
    }
  }

  onChange(fn: (state: ConnectivityState) => void): () => void {
    this.listeners.add(fn);
    return () => { this.listeners.delete(fn); };
  }

  setReconcileHandler(fn?: () => Promise<void> | void, onReconciled?: () => void | Promise<void>): void {
    this.reconcileTask = fn;
    if (onReconciled !== undefined) this.onReconciledCb = onReconciled;
  }

  private commitMode(mode: ConnectivityMode, opts?: { wanReachable?: boolean; reachableNodeIds?: string[]; forceEmit?: boolean }): void {
    const prev = this.state;
    const wan = opts?.wanReachable ?? (mode === 'online' || mode === 'reconciling');
    const peers = opts?.reachableNodeIds ?? prev.reachableNodeIds;
    const sortedPeers = [...peers].sort();
    const partitionViewHash = crypto
      .createHash('sha256')
      .update(JSON.stringify({ node: this.nodeId, peers: sortedPeers, wan }))
      .digest('hex');
    const changed = prev.mode !== mode
      || prev.wanReachable !== wan
      || prev.partitionViewHash !== partitionViewHash;
    this.state = {
      mode,
      wanReachable: wan,
      reachableNodeIds: [...peers],
      partitionViewHash,
      detectedAt: new Date().toISOString(),
      staleAfterMs: this.staleAfterMs,
    };
    if (changed || opts?.forceEmit) this.emit();
  }

  setMode(mode: ConnectivityMode, opts?: { wanReachable?: boolean; reachableNodeIds?: string[] }): void {
    const wan = opts?.wanReachable ?? (mode === 'online' || mode === 'reconciling' || mode === 'grid_partition');
    this.consecutiveFailures = 0;
    this.firstFailureAt = 0;
    this.commitMode(mode, { ...opts, wanReachable: wan, forceEmit: true });
  }

  expectPeers(nodeIds: string[]): void {
    this.expectedPeers = [...nodeIds];
  }

  getState(): ConnectivityState {
    return { ...this.state, reachableNodeIds: [...this.state.reachableNodeIds] };
  }

  isStandaloneOffline(): boolean {
    return this.state.mode === 'standalone';
  }

  isInternetOffline(): boolean {
    return this.state.mode === 'internet_offline' || this.state.mode === 'standalone';
  }

  /** 定时轮询运行中状态。 */
  isRunning(): boolean {
    return this.timer !== null;
  }

  /** 启动后台定时轮询（默认 15s），定时器 unref 不阻塞退出。 */
  start(intervalMs = 15_000): void {
    if (this.timer) clearInterval(this.timer);
    const ms = Math.max(200, intervalMs);
    this.timer = setInterval(() => {
      void this.poll(false).catch(() => {});
    }, ms);
    this.timer.unref?.();
    void this.poll(false).catch(() => {});
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /** 等待当前进行中的 reconciling 对账完成（若已失败保持 reconciling 也会 resolve，可检查 mode）。 */
  async whenReconciled(): Promise<ConnectivityState> {
    if (this.reconcilePromise) await this.reconcilePromise;
    return this.getState();
  }

  private deriveMode(wan: boolean, reachable: string[]): ConnectivityMode {
    const expected = this.expectedPeers;
    if (expected.length > 0) {
      const missing = expected.filter((p) => !reachable.includes(p));
      if (missing.length === 0) return wan ? 'online' : 'internet_offline';
      if (reachable.filter((r) => expected.includes(r)).length === 0 && !wan) return 'standalone';
      return 'grid_partition';
    }
    if (wan) return 'online';
    return reachable.length > 0 ? 'internet_offline' : 'standalone';
  }

  private startReconciliation(reachable: string[], wan: boolean): void {
    if (this.reconcilePromise) return;
    this.commitMode('reconciling', { wanReachable: wan, reachableNodeIds: reachable });
    const p = (async () => {
      try {
        if (this.reconcileTask) await this.reconcileTask();
        this.lastReconcileError = undefined;
      } catch (err) {
        // 对账失败保持 reconciling，下轮 poll 会重新尝试，绝不直接跳 online。
        this.lastReconcileError = String((err as Error)?.message ?? err);
        return;
      }
      if (this.onReconciledCb) {
        try { await this.onReconciledCb(); } catch { /* onReconciled 回调异常不阻塞回到 online */ }
      }
      if (this.state.mode === 'reconciling') {
        this.commitMode('online', { wanReachable: true, reachableNodeIds: reachable, forceEmit: true });
      }
    })();
    this.reconcilePromise = p.finally(() => {
      this.reconcilePromise = null;
    });
  }

  async poll(force = false): Promise<ConnectivityState> {
    if (this.polling) return this.getState();
    this.polling = true;
    try {
      let wan = this.state.wanReachable;
      try { wan = Boolean(await this.probeWan()); } catch { wan = false; }
      let reachable = this.state.reachableNodeIds;
      try {
        const r = await this.probePeers();
        if (Array.isArray(r)) reachable = r.map(String);
      } catch { /* 探针异常视为对端不可达 */ reachable = []; }

      const rawMode = this.deriveMode(wan, reachable);
      if (force) {
        this.consecutiveFailures = 0;
        this.firstFailureAt = 0;
        if (rawMode === 'online' && this.state.mode !== 'online' && this.state.mode !== 'reconciling') {
          this.startReconciliation(reachable, wan);
          return this.getState();
        }
        if (rawMode === 'online' && this.state.mode === 'reconciling') {
          // 强制轮询在已恢复可达时立即完成对账切换。
          if (!this.reconcilePromise) this.commitMode('online', { wanReachable: wan, reachableNodeIds: reachable, forceEmit: true });
          return this.getState();
        }
        this.commitMode(rawMode, { wanReachable: wan, reachableNodeIds: reachable });
        return this.getState();
      }

      if (rawMode === 'online') {
        this.consecutiveFailures = 0;
        this.firstFailureAt = 0;
        if (this.state.mode === 'reconciling') {
          // 正在对账中：若对账 promise 尚未建立则补触发。
          if (!this.reconcilePromise) this.startReconciliation(reachable, wan);
          return this.getState();
        }
        if (this.state.mode !== 'online') {
          this.startReconciliation(reachable, wan);
          return this.getState();
        }
        this.commitMode('online', { wanReachable: wan, reachableNodeIds: reachable });
        return this.getState();
      }

      // rawMode 非 online：若已处于相应离线/分区状态，仅刷新探测可达信息，不重复计时。
      if (this.state.mode !== 'online' && this.state.mode !== 'reconciling') {
        this.commitMode(rawMode, { wanReachable: wan, reachableNodeIds: reachable });
        return this.getState();
      }

      // 当前 online/reconciling，新探测到不可达：防抖累计，连续 3 次或 15~30s 窗口后才切换。
      const now = Date.now();
      this.consecutiveFailures += 1;
      if (this.firstFailureAt === 0) this.firstFailureAt = now;
      const elapsed = now - this.firstFailureAt;
      if (this.consecutiveFailures >= this.failureThreshold || (this.failureWindowMs > 0 && elapsed >= this.failureWindowMs)) {
        this.consecutiveFailures = 0;
        this.firstFailureAt = 0;
        this.commitMode(rawMode, { wanReachable: wan, reachableNodeIds: reachable });
      }
      return this.getState();
    } finally {
      this.polling = false;
    }
  }
}

export interface PreflightCheckItem {
  id: string;
  name: string;
  status: 'pass' | 'warn' | 'fail';
  detail: string;
  missingItems: string[];
  suggestedFixes: string[];
  requiresUserAck?: boolean;
}

export interface PreflightReport {
  overall: 'pass' | 'warn' | 'fail';
  checks: PreflightCheckItem[];
  estimate: {
    runtimeSec: { expected: number; conservative: number };
    energyWh: { min: number; expected: number; conservative: number };
  };
  checkedAt: string;
  validUntil: string;
  queueMs?: number;
  reservationId?: string;
  reservation?: { reservationId: string; taskId: string; energyWh: number; validUntil: number };
  requiresUserAck?: boolean;
  ticketInput?: Record<string, unknown>;
  ticket?: unknown;
}

export type CheckpointSupportKind =
  | 'full'
  | 'step'
  | 'periodic'
  | 'on_demand'
  | 'restart'
  | 'none'
  | 'unknown';

export interface OfflinePreflightSpec {
  taskId?: string;
  goal?: string;
  offlineRequirement?: 'must_offline' | 'offline_preferred' | 'online_required' | string;
  computeClass?: string;
  assurance?: boolean;
  steps?: Array<{
    stepId?: string;
    kind?: string;
    capabilityId?: string;
    networkDependency?: string;
    requiresModel?: boolean;
    modelKey?: string;
    modelKeys?: string[];
    offlineRequirement?: string;
    unitId?: string;
    supportedPlatforms?: string[];
    platforms?: string[];
    [key: string]: unknown;
  }>;
  inputRefs?: string[];
  minComputeCapability?: {
    memoryMb?: number;
    cpuThreads?: number;
    diskMb?: number;
    diskBytes?: number;
    gpuRequired?: boolean;
    gpu?: boolean;
  };
  requiredDiskBytes?: number;
  tempDiskBytes?: number;
  requiredGpu?: boolean;
  strictGpu?: boolean;
  checkpointSupport?: CheckpointSupportKind | string;
  checkpointThresholdSec?: number;
  deadline?: string | number;
  acknowledgeRerunRisk?: boolean;
  queueMs?: number;
  queueLength?: number;
  expectedDurationSec?: number;
  modelKeys?: string[];
  pluginRequirements?: Array<string | { id?: string; name?: string; version?: string }>;
  installedPlugins?: Array<{ id?: string; name?: string; version?: string; signatureValid?: boolean }>;
  [key: string]: unknown;
}

export interface OfflinePreflightRunOptions {
  offlineMode?: 'online' | 'internet_offline' | 'grid_partition' | 'standalone';
  wanReachable?: boolean;
  llmEndpointAvailable?: boolean;
  offlineRequirement?: string;
  providerResolver?: unknown;
  reserve?: boolean;
  taskId?: string;
  reservationTtlMs?: number;
}

export interface OfflinePreflightOptions {
  energy?: any;
  modelStore?: any;
  dataCore?: any;
  calc?: any;
  platformCheck?: (spec?: OfflinePreflightSpec) => { ok: boolean; detail?: string };
  nodeId?: string;
  providerResolver?: unknown;
  pluginRegistry?: any;
  packageManager?: any;
  pluginChecker?: (name: string, version?: string) => any;
  capabilityRegistry?: any;
  gateway?: any;
  gpuCheck?: () => boolean | { available: boolean; reason?: string };
  queueEstimator?: (opts?: { nodeId?: string }) => number | Promise<number>;
  unitPlatformCheck?: (unitId: string) => boolean | { ok: boolean; detail?: string };
  onPreflightPassed?: (report: PreflightReport, spec: OfflinePreflightSpec) => unknown | Promise<unknown>;
}

interface ParsedPreflightRef {
  namespace: string;
  objectId: string;
  versionId?: string;
  tag?: string;
  invalid?: boolean;
}

/** Parse pig://namespace/objectId[@version] (and legacy ns/object strings for compatibility). */
export function parsePreflightObjectRef(ref: string): ParsedPreflightRef {
  if (typeof ref === 'string' && ref.startsWith('pig://')) {
    const m = /^pig:\/\/([^/]+)\/([^@]+)(?:@(.+))?$/.exec(ref.trim());
    if (!m) return { namespace: '', objectId: '', invalid: true };
    const out: ParsedPreflightRef = { namespace: m[1]!, objectId: m[2]! };
    if (m[3]) {
      out.tag = m[3];
      out.versionId = m[3];
    }
    return out;
  }
  const raw = String(ref ?? '').trim();
  const atIdx = raw.lastIndexOf('@');
  const withoutTag = atIdx > 0 ? raw.slice(0, atIdx) : raw;
  const sep = withoutTag.lastIndexOf('/');
  const namespace = sep > 0 ? withoutTag.slice(0, sep) : 'default';
  const objectId = sep > 0 ? withoutTag.slice(sep + 1) : withoutTag;
  const out: ParsedPreflightRef = { namespace, objectId };
  if (atIdx > 0) {
    out.tag = raw.slice(atIdx + 1);
    out.versionId = out.tag;
  }
  return out;
}

const VERTICAL_MODEL_BY_CAPABILITY: Record<string, string> = {
  'ai.pig.asr.transcribe': 'asr-paraformer-zh-int8',
  'ai.pig.embedding.embed': 'embedding-bge-m3-q8',
};

function inferVerticalModelKey(capabilityId?: string): string | undefined {
  if (!capabilityId) return undefined;
  if (VERTICAL_MODEL_BY_CAPABILITY[capabilityId]) return VERTICAL_MODEL_BY_CAPABILITY[capabilityId];
  if (capabilityId.startsWith('ai.pig.asr.') || capabilityId === 'asr.transcribe') return 'asr-paraformer-zh-int8';
  if (capabilityId.startsWith('ai.pig.embedding.') || capabilityId === 'embedding.embed') return 'embedding-bge-m3-q8';
  return undefined;
}

function isKnownExternalCapability(capId?: string): boolean {
  if (!capId) return false;
  return ['web.extract', 'web.search', 'web.fetch', 'ics.import_url', 'http.request', 'rss.fetch'].includes(capId);
}

function parsePluginReq(r: string | { id?: string; name?: string; version?: string }): { name: string; version?: string } {
  if (typeof r !== 'string') return { name: r.id || r.name || '', ...(r.version ? { version: r.version } : {}) };
  const at = r.lastIndexOf('@');
  if (at > 0 && at < r.length - 1) return { name: r.slice(0, at), version: r.slice(at + 1) };
  return { name: r };
}

export class OfflinePreflight {
  private energy?: any;
  private modelStore?: any;
  private dataCore?: any;
  private calc?: any;
  private platformCheck?: (spec?: OfflinePreflightSpec) => { ok: boolean; detail?: string };
  private nodeId?: string;
  private providerResolver?: unknown;
  private pluginRegistry?: any;
  private packageManager?: any;
  private pluginChecker?: OfflinePreflightOptions['pluginChecker'];
  private capabilityRegistry?: any;
  private gateway?: any;
  private gpuCheck?: OfflinePreflightOptions['gpuCheck'];
  private queueEstimator?: OfflinePreflightOptions['queueEstimator'];
  private unitPlatformCheck?: OfflinePreflightOptions['unitPlatformCheck'];
  private onPreflightPassed?: OfflinePreflightOptions['onPreflightPassed'];

  constructor(opts?: OfflinePreflightOptions) {
    this.energy = opts?.energy;
    this.modelStore = opts?.modelStore;
    this.dataCore = opts?.dataCore;
    this.calc = opts?.calc;
    this.platformCheck = opts?.platformCheck;
    this.nodeId = opts?.nodeId;
    this.providerResolver = opts?.providerResolver;
    this.pluginRegistry = opts?.pluginRegistry;
    this.packageManager = opts?.packageManager;
    this.pluginChecker = opts?.pluginChecker;
    this.capabilityRegistry = opts?.capabilityRegistry;
    this.gateway = opts?.gateway;
    this.gpuCheck = opts?.gpuCheck;
    this.queueEstimator = opts?.queueEstimator;
    this.unitPlatformCheck = opts?.unitPlatformCheck;
    this.onPreflightPassed = opts?.onPreflightPassed;
  }

  private isVerticalStep(s: NonNullable<OfflinePreflightSpec['steps']>[number]): boolean {
    if (s.kind === 'llm') return false;
    if (s.modelKey && (s.modelKey.startsWith('asr-') || s.modelKey.startsWith('embedding-'))) return true;
    return Boolean(inferVerticalModelKey(s.capabilityId));
  }

  private isLlmStep(s: NonNullable<OfflinePreflightSpec['steps']>[number]): boolean {
    if (this.isVerticalStep(s)) return false;
    if (s.kind === 'llm' || s.kind === 'agent_llm') return true;
    if (typeof s.capabilityId === 'string' && (s.capabilityId.startsWith('ai.pig.llm') || s.capabilityId.startsWith('llm.'))) return true;
    return s.requiresModel === true && !s.modelKey?.startsWith('asr-') && !s.modelKey?.startsWith('embedding-');
  }

  private async resolveLlmEndpoint(
    providerResolver: unknown,
    opts: OfflinePreflightRunOptions,
    isOffline: boolean,
  ): Promise<{ available: boolean; detail?: string }> {
    if (typeof opts.llmEndpointAvailable === 'boolean') {
      return { available: opts.llmEndpointAvailable, detail: 'explicit llmEndpointAvailable option' };
    }
    if (providerResolver) {
      try {
        if (typeof providerResolver === 'function') {
          const r = await (providerResolver as (q: Record<string, unknown>) => unknown)({
            offlineMode: opts.offlineMode ?? 'online',
            internetOffline: isOffline,
            standalone: opts.offlineMode === 'standalone',
            wanReachable: opts.wanReachable,
          });
          if (typeof r === 'boolean') return { available: r, detail: 'providerResolver callback' };
          if (r && typeof r === 'object') {
            const obj = r as Record<string, unknown>;
            const dep = typeof obj.deployment === 'string' ? obj.deployment : undefined;
            if (dep && !this.isDeploymentAllowedOffline(dep, opts, isOffline)) {
              return { available: false, detail: `providerResolver endpoint deployment ${dep} not reachable in ${opts.offlineMode}` };
            }
            return { available: Boolean(obj.available ?? obj.ok), detail: 'providerResolver callback result' };
          }
          return { available: Boolean(r) };
        }
        const pr = providerResolver as Record<string, any>;
        if (typeof pr.listTargets === 'function') {
          const targets = (await pr.listTargets()) as Array<{ available?: boolean; deployment?: string }>;
          const okTargets = (targets ?? []).filter(
            (t) => t.available !== false && this.isDeploymentAllowedOffline(t.deployment ?? 'cloud', opts, isOffline),
          );
          return {
            available: okTargets.length > 0,
            detail: okTargets.length > 0
              ? `reachable ${okTargets[0]!.deployment} model endpoint(s): ${okTargets.length}`
              : `no reachable local/LAN model endpoint in ${opts.offlineMode}`,
          };
        }
        if (typeof pr.resolveTarget === 'function') {
          const t = (await pr.resolveTarget({})) as { deployment?: string; available?: boolean };
          const dep = t?.deployment ?? 'cloud';
          const ok = t?.available !== false && this.isDeploymentAllowedOffline(dep, opts, isOffline);
          return { available: ok, detail: `resolveTarget deployment=${dep}` };
        }
      } catch (err) {
        return { available: false, detail: `providerResolver error: ${(err as Error)?.message ?? String(err)}` };
      }
      return { available: false, detail: 'providerResolver unsupported interface' };
    }
    // Without injected resolver never blindly assume external endpoints survive offline.
    if (opts.offlineMode === 'standalone' || isOffline) {
      return { available: false, detail: `no verified model endpoint in ${opts.offlineMode} (inject providerResolver to probe LAN/local providers)` };
    }
    return { available: true, detail: 'online mode and WAN reachable (default Provider routing)' };
  }

  private isDeploymentAllowedOffline(
    deployment: string,
    opts: OfflinePreflightRunOptions,
    isOffline: boolean,
  ): boolean {
    const offlineMode = opts.offlineMode ?? 'online';
    if (offlineMode === 'standalone') return deployment === 'local';
    if (isOffline || offlineMode === 'internet_offline' || offlineMode === 'grid_partition') {
      return deployment === 'local' || deployment === 'lan';
    }
    return true;
  }

  private lookupRegistryNetworkDependency(capabilityId?: string): string | undefined {
    if (!capabilityId) return undefined;
    const registry = this.capabilityRegistry ?? this.gateway?.registry;
    try {
      const fromResolve = registry?.resolve?.(capabilityId);
      if (fromResolve?.networkDependency) return fromResolve.networkDependency;
      const list = registry?.list?.({ capabilityId });
      if (Array.isArray(list) && list[0]?.networkDependency) return list[0].networkDependency;
      const calcList = this.calc?.listCapabilities?.(capabilityId);
      if (Array.isArray(calcList) && calcList[0]?.networkDependency) return calcList[0].networkDependency;
    } catch { /* best-effort registry lookup */ }
    return undefined;
  }

  async run(spec: OfflinePreflightSpec, opts: OfflinePreflightRunOptions = {}): Promise<PreflightReport> {
    const specObj = spec ?? {};
    const steps = specObj.steps ?? [];
    const checks: PreflightCheckItem[] = [];
    const offlineMode = opts.offlineMode ?? 'online';
    const isOffline = offlineMode !== 'online' || opts.wanReachable === false;
    const effectiveOfflineRequirement =
      specObj.offlineRequirement ?? opts.offlineRequirement ?? steps.find((s) => s.offlineRequirement)?.offlineRequirement;
    const mustOffline = effectiveOfflineRequirement === 'must_offline';
    const requireOfflineCompatible = isOffline || mustOffline;

    // Shared estimate: pass expectedDurationSec consistently so tCons matches runtimeSec.used by checks 8/9.
    const defaultDuration = specObj.expectedDurationSec ?? Math.max(5, steps.length * 20);
    let estimate = {
      runtimeSec: { expected: defaultDuration, conservative: defaultDuration * 1.4 },
      energyWh: { min: 0, expected: 0, conservative: 0 },
    };
    const hasLlmStep = steps.some((s) => this.isLlmStep(s));
    const templateWatts = hasLlmStep ? 45 : 20;
    const expectedWh = (templateWatts * defaultDuration) / 3600;
    estimate.energyWh = { min: expectedWh * 0.8, expected: expectedWh, conservative: expectedWh * 1.4 };

    const computeClass = specObj.computeClass ?? (hasLlmStep ? 'cpu_heavy' : 'light');
    if (this.energy && typeof this.energy.estimateTaskEnergy === 'function') {
      try {
        const est = this.energy.estimateTaskEnergy({ expectedDurationSec: defaultDuration, computeClass });
        if (est?.runtimeSec?.conservative !== undefined) {
          estimate = {
            runtimeSec: { expected: Number(est.runtimeSec.expected ?? defaultDuration), conservative: Number(est.runtimeSec.conservative) },
            energyWh: {
              min: Number(est.energyWh?.min ?? est.energyWh?.expected ?? 0),
              expected: Number(est.energyWh?.expected ?? 0),
              conservative: Number(est.energyWh?.conservative ?? 0),
            },
          };
        }
      } catch { /* fallback to template estimate */ }
    }

    // check_1: LLM endpoint availability in target offline mode + local vertical model completeness/integrity.
    const modelKeys = new Set<string>(specObj.modelKeys ?? []);
    {
      const missing: string[] = [];
      const fixes: string[] = [];
      let status: 'pass' | 'warn' | 'fail' = 'pass';
      if (hasLlmStep) {
        const ep = await this.resolveLlmEndpoint(opts.providerResolver ?? this.providerResolver, { ...opts, offlineMode }, isOffline);
        if (!ep.available) {
          status = 'fail';
          missing.push('no_reachable_llm_endpoint');
          fixes.push(
            '配置局域网（LAN）可达的模型服务或本机已配置的模型服务端点（非通用本地开源 LLM 替代）',
            '将通用 LLM 步骤剥离出离线计划，或挂起任务待网络恢复后重试',
          );
        }
      }
      for (const s of steps) {
        if (s.modelKey) modelKeys.add(s.modelKey);
        for (const mk of s.modelKeys ?? []) modelKeys.add(mk);
        const autoKey = inferVerticalModelKey(s.capabilityId);
        if (autoKey) modelKeys.add(autoKey);
      }
      const verticalKeys = new Set<string>();
      for (const s of steps) {
        const autoKey = inferVerticalModelKey(s.capabilityId);
        if (autoKey) verticalKeys.add(autoKey);
        if (s.modelKey) verticalKeys.add(s.modelKey);
      }
      let catalogSizeHint: Map<string, number | undefined> = new Map();
      try {
        const cats = this.modelStore?.listCatalog?.() ?? [];
        for (const c of cats) {
          const sum = (c.files ?? []).reduce((acc: number, f: { sizeHintBytes?: number }) => acc + (f.sizeHintBytes ?? 0), 0);
          catalogSizeHint.set(c.modelKey, sum > 0 ? sum : undefined);
        }
      } catch { /* optional catalog listing */ }

      for (const mk of modelKeys) {
        if (this.modelStore) {
          let installed = false;
          try { installed = Boolean(this.modelStore.isInstalled?.(mk)); } catch { installed = false; }
          let complete: { ok: boolean; missingFiles?: string[] } = { ok: true, missingFiles: [] };
          try {
            if (typeof this.modelStore.checkModelComplete === 'function') {
              complete = this.modelStore.checkModelComplete(mk);
            }
          } catch { complete = { ok: false, missingFiles: [] }; }
          let ver: { ok: boolean } = { ok: false };
          try {
            if (installed && complete.ok !== false && typeof this.modelStore.verifyIntegrity === 'function') {
              ver = this.modelStore.verifyIntegrity(mk);
            }
          } catch { ver = { ok: false }; }
          if (!installed || complete.ok === false || !ver.ok) {
            status = 'fail';
            missing.push(`model_integrity:${mk}`);
            const missingFiles = complete.missingFiles ?? [];
            for (const mf of missingFiles) missing.push(`model_file_missing:${mk}:${mf}`);
            const sizeBytes = catalogSizeHint.get(mk);
            const sizeText = sizeBytes ? `（约 ${(sizeBytes / (1024 * 1024)).toFixed(0)}MB）` : '';
            fixes.push(
              missingFiles.length
                ? `趁在线通过 ModelStore.pull('${mk}') 或 importFromFile 补齐缺失文件：${missingFiles.join(', ')}`
                : `趁在线通过 ModelStore.pull('${mk}') 或 importFromFile 安装并校验 ${mk}${sizeText}`,
            );
          }
        } else if (verticalKeys.has(mk)) {
          status = 'fail';
          missing.push(`model_store_unavailable:${mk}`);
          fixes.push(`注入 ModelStore 并趁在线预下载本地垂类模型 ${mk} 后重试`);
        } else if (status !== 'fail') {
          status = 'warn';
          fixes.push('未注入 ModelStore，无法预检本地模型哈希完整性');
        }
      }
      checks.push({
        id: 'check_1',
        name: 'Model & LLM endpoint readiness',
        status,
        detail:
          status === 'pass'
            ? 'model and LLM endpoint requirements satisfied'
            : status === 'fail'
              ? missing.join('; ') || 'LLM 步骤依赖外部模型服务，当前离线不可用'
              : '部分模型哈希完整性未完全核实',
        missingItems: missing,
        suggestedFixes: fixes,
      });
    }

    // check_2: inputRefs localization (namespace/objectId/versionId parsed properly from pig:// URI).
    {
      const refs = specObj.inputRefs ?? [];
      const missing: string[] = [];
      if (refs.length > 0 && !this.dataCore) {
        missing.push(...refs, 'data_core_unavailable');
      } else if (refs.length > 0) {
        for (const ref of refs) {
          const parsed = parsePreflightObjectRef(ref);
          if (parsed.invalid || !parsed.objectId) {
            missing.push(ref);
            continue;
          }
          const ns = parsed.namespace || 'default';
          const id = parsed.objectId;
          let ok = false;
          try {
            if (typeof this.dataCore.localStorageStatusDetail === 'function') {
              const d = this.dataCore.localStorageStatusDetail(ns, id);
              if (d && (d.localizedReady === true || d.status === 'localized_ready')) ok = true;
            }
            if (!ok && typeof this.dataCore.localStorageStatus === 'function') {
              const st = this.dataCore.localStorageStatus(ns, id);
              if (st === 'localized_ready' || (st && typeof st === 'object' && (st.status === 'localized_ready' || st.localizedReady === true))) {
                ok = true;
              }
            }
            if (!ok && typeof this.dataCore.isPinned === 'function') {
              const pinCandidates = [
                parsed.versionId,
                parsed.tag,
                parsed.tag?.startsWith('v') && parsed.tag.length > 1 ? parsed.tag.slice(1) : undefined,
                id,
                ref,
              ].filter((v, idx, arr): v is string => Boolean(v) && arr.indexOf(v) === idx);
              for (const cand of pinCandidates) {
                if (this.dataCore.isPinned(cand)) { ok = true; break; }
              }
            }
          } catch { ok = false; }
          if (!ok) missing.push(ref);
        }
      }
      checks.push({
        id: 'check_2',
        name: 'Input references localized',
        status: missing.length ? 'fail' : 'pass',
        detail: missing.length ? `inputs not localized/unverifiable: ${missing.join(', ')}` : 'all input references localized (or none declared)',
        missingItems: missing,
        suggestedFixes: missing.length ? ['通过 DataCore 同步并 Pin/持久化所需输入对象（Primary/Replica 本地原件）后再启动'] : [],
      });
    }

    // check_3: Skill/Plugin version & signature via real Registry/PackageManager/callback when injected.
    {
      const reqs = specObj.pluginRequirements ?? [];
      const missing: string[] = [];
      const fallbackInstalled = specObj.installedPlugins ?? [];
      const hasRealSource = Boolean(this.pluginChecker || this.pluginRegistry || this.packageManager);
      let warn = false;
      const findFallback = (name: string, ver?: string) =>
        fallbackInstalled.find((p) => (p.id || p.name) === name && (ver ? p.version === ver : true));

      for (const r of reqs) {
        const { name, version: ver } = parsePluginReq(r);
        if (!name) { warn = true; continue; }
        let verifiedByReal = false;
        if (hasRealSource) {
          try {
            let realFound = false;
            let realVersion: string | undefined;
            let realSigValid: boolean | undefined;
            if (this.pluginChecker) {
              const res = await this.pluginChecker(name, ver);
              if (typeof res === 'boolean') { realFound = res; realSigValid = res ? undefined : false; }
              else if (res && typeof res === 'object') {
                realFound = res.found ?? res.installed ?? res.ok ?? true;
                realVersion = res.version;
                realSigValid = res.signatureValid ?? res.signatureVerified ?? res.verified;
              }
            } else {
              const pr = this.pluginRegistry;
              const foundObj =
                pr?.get?.(name) ??
                pr?.getPlugin?.(name) ??
                (Array.isArray(pr?.list?.()) ? pr.list().find((p: any) => (p.id || p.pluginId || p.name) === name) : undefined) ??
                (Array.isArray(pr?.listPlugins?.()) ? pr.listPlugins().find((p: any) => (p.id || p.pluginId || p.name) === name) : undefined);
              const pmVersion = this.packageManager?.getCurrentVersion?.(name);
              if (foundObj) {
                realFound = foundObj.enabled !== false;
                realVersion = foundObj.version;
                realSigValid = foundObj.signatureValid ?? foundObj.signatureVerified ?? foundObj.verified;
              } else if (typeof pmVersion === 'string' && pmVersion) {
                realFound = true;
                realVersion = pmVersion;
                const lock = this.packageManager?.getLock?.(name);
                realSigValid = lock?.signatureValid ?? lock?.verified;
              }
            }
            verifiedByReal = true;
            const label = `plugin:${name}${ver ? '@' + ver : ''}`;
            if (!realFound || (ver && realVersion && realVersion !== ver)) missing.push(label);
            else if (realSigValid === false) missing.push(`plugin_signature_invalid:${name}`);
          } catch {
            warn = true;
          }
        }
        if (!verifiedByReal) {
          const found = findFallback(name, ver);
          if (!found) missing.push(`plugin:${name}${ver ? '@' + ver : ''}`);
          else if (found.signatureValid === false) missing.push(`plugin_signature_invalid:${name}`);
          else if (found.signatureValid === undefined) warn = true;
        }
      }
      checks.push({
        id: 'check_3',
        name: 'Skill/Plugin version and signature',
        status: missing.length ? 'fail' : warn ? 'warn' : 'pass',
        detail: missing.length
          ? `plugin mismatch: ${missing.join(', ')}`
          : hasRealSource
            ? 'plugin version and signature verified against Registry/PackageManager (or none declared)'
            : 'plugin version checked against supplied installedPlugins (no Registry injected)',
        missingItems: missing,
        suggestedFixes: missing.length ? ['趁在线安装匹配版本的已签名插件包，或移除对应依赖步骤'] : [],
      });
    }

    // check_4: Platform profile, unit deps, disk headroom (requiredDiskBytes + tmp/data).
    {
      let pf: { ok: boolean; detail?: string } = { ok: true };
      if (this.platformCheck) {
        try { pf = this.platformCheck(specObj); } catch (e) { pf = { ok: false, detail: (e as Error).message }; }
      }
      const platformMismatch: string[] = [];
      for (const s of steps) {
        const supported = s.supportedPlatforms ?? s.platforms;
        if (Array.isArray(supported) && supported.length > 0 && !supported.includes(process.platform)) {
          platformMismatch.push(`unit_platform_mismatch:${s.stepId || s.unitId || s.capabilityId || '?'}:${process.platform}`);
        }
        if (s.unitId && this.unitPlatformCheck) {
          try {
            const r = this.unitPlatformCheck(s.unitId);
            const ok = typeof r === 'boolean' ? r : r.ok;
            if (!ok) platformMismatch.push(`unit_platform_mismatch:${s.unitId}`);
          } catch { platformMismatch.push(`unit_platform_mismatch:${s.unitId}`); }
        }
      }

      const requiredDiskBytes =
        specObj.requiredDiskBytes ??
        specObj.tempDiskBytes ??
        specObj.minComputeCapability?.diskBytes ??
        (specObj.minComputeCapability?.diskMb !== undefined ? specObj.minComputeCapability.diskMb * 1024 * 1024 : undefined);
      let diskOk = true;
      let diskDetail = '';
      try {
        const dirsToCheck = [os.tmpdir()];
        const firstModel = modelKeys.values().next().value as string | undefined;
        if (firstModel && typeof this.modelStore?.getModelDir === 'function') {
          const mdir = this.modelStore.getModelDir(firstModel) as string;
          if (mdir && !dirsToCheck.includes(mdir)) dirsToCheck.push(mdir);
        }
        const threshold = requiredDiskBytes ?? 100 * 1024 * 1024;
        for (const dir of dirsToCheck) {
          try {
            const st = fs.statfsSync(dir);
            const freeBytes = Number(st.bavail) * Number(st.bsize);
            if (freeBytes < threshold) {
              diskOk = false;
              diskDetail += ` ${dir} free=${(freeBytes / (1024 * 1024)).toFixed(0)}MB < required=${(threshold / (1024 * 1024)).toFixed(0)}MB;`;
            }
          } catch { /* directory not created yet or statfs unsupported */ }
        }
      } catch { /* statfs unsupported */ }

      const ok = pf.ok !== false && diskOk && platformMismatch.length === 0;
      checks.push({
        id: 'check_4',
        name: 'Platform profile and dependencies',
        status: ok ? 'pass' : 'fail',
        detail: ok
          ? `platform check passed and disk headroom sufficient${requiredDiskBytes ? ` (>=${requiredDiskBytes}B)` : ' (>=100MB)'}`
          : [
              pf.ok === false ? `platformCheck failed: ${pf.detail || ''}` : '',
              platformMismatch.join(', '),
              !diskOk ? `insufficient free disk: ${diskDetail.trim()}` : '',
            ].filter(Boolean).join('; '),
        missingItems: ok
          ? []
          : [
              ...(pf.ok === false ? ['platform_profile'] : []),
              ...platformMismatch,
              ...(!diskOk ? ['disk_space'] : []),
            ],
        suggestedFixes: ok ? [] : ['释放磁盘空间、预装所需 Unit 依赖或更换 Platform Profile 兼容的节点'],
      });
    }

    // check_5: Static DAG online-only network dependencies (even while online when must_offline).
    {
      const netDepOf = (s: NonNullable<OfflinePreflightSpec['steps']>[number]): string => {
        const regDep = this.lookupRegistryNetworkDependency(s.capabilityId);
        const candidates = [s.networkDependency, regDep].filter(Boolean);
        if (candidates.includes('online_only')) return 'online_only';
        if (candidates.includes('online_required')) return 'online_required';
        return candidates[0] ?? 'unknown';
      };
      const onlineOnly = steps.filter((s) => netDepOf(s) === 'online_only' || netDepOf(s) === 'online_required');
      const unlabeledExternal = steps.filter(
        (s) => netDepOf(s) === 'unknown' && (JSON.stringify(s).includes('https://') || isKnownExternalCapability(s.capabilityId)),
      );
      let status: 'pass' | 'warn' | 'fail' = 'pass';
      if (requireOfflineCompatible && onlineOnly.length > 0) status = 'fail';
      else if (unlabeledExternal.length > 0) status = 'warn';
      checks.push({
        id: 'check_5',
        name: 'Static DAG offline network compatibility',
        status,
        detail: status === 'fail'
          ? `must_offline/offline 模式包含必须联网步骤: ${onlineOnly.map((s) => s.stepId || s.capabilityId || '?').join(', ')}`
          : status === 'warn'
            ? 'some steps reference external URLs/unannotated external tools without networkDependency'
            : 'no online_only steps in offline DAG',
        missingItems: status === 'fail'
          ? onlineOnly.map((s) => `online_only_step:${s.stepId || s.capabilityId || '?'}`)
          : status === 'warn'
            ? unlabeledExternal.map((s) => `unknown_network_step:${s.stepId || s.capabilityId || '?'}`)
            : [],
        suggestedFixes: status === 'fail'
          ? ['移除或替换 online_only 步骤（改用纯本地脚本/规则计算），或将 offlineRequirement 改为 online_required 待联网执行']
          : status === 'warn'
            ? ['为外部工具步骤补充 networkDependency 声明或改用纯本地能力']
            : [],
      });
    }

    // check_6: Minimum compute resources (memory below minMem is fail, plus GPU check).
    {
      const minMem = specObj.minComputeCapability?.memoryMb;
      const minCpu = specObj.minComputeCapability?.cpuThreads;
      const totalMb = os.totalmem() / (1024 * 1024);
      const freeMb = os.freemem() / (1024 * 1024);
      const cpuCount = os.cpus().length;
      const missing: string[] = [];
      let status: 'pass' | 'warn' | 'fail' = 'pass';
      if (minCpu !== undefined && minCpu > cpuCount) {
        status = 'fail';
        missing.push(`cpu_threads:${minCpu}>${cpuCount}`);
      }
      if (minMem !== undefined && (minMem > totalMb || minMem > freeMb)) {
        status = 'fail';
        missing.push(`memory_mb:required=${Math.round(minMem)}>free=${Math.round(freeMb)}`);
      }
      const requireGpu = specObj.requiredGpu === true || specObj.minComputeCapability?.gpuRequired === true || specObj.minComputeCapability?.gpu === true;
      if (requireGpu) {
        if (this.gpuCheck) {
          try {
            const g = this.gpuCheck();
            const gpuOk = typeof g === 'boolean' ? g : g.available;
            if (!gpuOk) { status = 'fail'; missing.push('gpu_unavailable'); }
          } catch { status = 'fail'; missing.push('gpu_check_failed'); }
        } else if (specObj.strictGpu === true || mustOffline) {
          status = 'fail';
          missing.push('gpu_capability_unverified');
        } else {
          status = 'warn';
        }
      }
      checks.push({
        id: 'check_6',
        name: 'Minimum compute resources',
        status,
        detail: `required mem=${minMem ?? '-'}MB cpu=${minCpu ?? '-'} gpu=${requireGpu}; host totalMem=${Math.round(totalMb)}MB freeMem=${Math.round(freeMb)}MB cpus=${cpuCount}`,
        missingItems: missing,
        suggestedFixes: missing.length ? ['释放内存/显存资源，或在算力更充足的节点执行并降低并发/模型规格'] : [],
      });
    }

    // check_7: Energy budget, supply duration, thermal, optional reservation.
    {
      const missing: string[] = [];
      let status: 'pass' | 'warn' | 'fail' = 'pass';
      let detail = `estimated conservative energy=${estimate.energyWh.conservative.toFixed(4)}Wh, t_cons=${estimate.runtimeSec.conservative.toFixed(1)}s`;
      if (this.energy) {
        let budgetFailed = false;
        let b: any;
        try {
          if (typeof this.energy.getBudgetState === 'function') {
            b = await Promise.resolve(this.energy.getBudgetState());
          }
        } catch (err) {
          budgetFailed = true;
          status = 'fail';
          missing.push('energy_budget_query_failed');
          detail += `; 能源预算查询异常: ${(err as Error)?.message ?? String(err)}`;
        }
        let ps: any;
        if (typeof this.energy.getPowerSnapshot === 'function') {
          try {
            ps = await Promise.resolve(this.energy.getPowerSnapshot());
          } catch { ps = undefined; }
        }
        if (b && (b.stale === true || b.snapshot?.stale === true || ps?.stale === true) && typeof this.energy.getBudgetState === 'function') {
          try { b = this.energy.getBudgetState(ps); } catch { /* keep prior budget */ }
        }
        if (b && !budgetFailed) {
          const thermalStatus: unknown =
            b?.snapshot?.thermal?.status ?? ps?.thermal?.status ?? b?.thermal?.status ?? b?.thermalStatus;
          if (thermalStatus === 'critical' || b?.thermal === 'critical' || b?.thermalState === 'critical') {
            status = 'fail';
            if (!missing.includes('thermal_critical')) missing.push('thermal_critical');
          }
          if (b.acPower !== true) {
            if (b.stale === true || b.snapshot?.stale === true || ps?.stale === true) {
              status = 'fail';
              if (!missing.includes('stale_power_snapshot')) missing.push('stale_power_snapshot');
            }
            if (typeof b.E_allocatable === 'number' && estimate.energyWh.conservative > b.E_allocatable) {
              status = 'fail';
              if (!missing.includes('energy_budget_exceeded')) missing.push('energy_budget_exceeded');
            }
            if (b.battery_unknown === true && estimate.energyWh.conservative > 0) {
              status = 'fail';
              if (!missing.includes('battery_unknown')) missing.push('battery_unknown');
            }
            const runtimeSupplySec =
              ps?.estimatedRuntimeSec?.value ??
              b?.snapshot?.estimatedRuntimeSec?.value ??
              b?.estimatedRuntimeSec ??
              null;
            if (typeof runtimeSupplySec === 'number' && estimate.runtimeSec.conservative > runtimeSupplySec) {
              status = 'fail';
              if (!missing.includes('energy_supply_duration_exceeded')) missing.push('energy_supply_duration_exceeded');
            }
          }
        }
        // Also run EnergyCore constraint gate (refreshes stale snapshot in async variant) for computeClass/budget checks.
        if (typeof this.energy.getEnergyConstraintAsync === 'function' || typeof this.energy.getEnergyConstraint === 'function') {
          try {
            const fn = this.energy.getEnergyConstraintAsync ?? this.energy.getEnergyConstraint;
            const ec = await Promise.resolve(fn.call(this.energy, {
              taskEnergyWh: estimate.energyWh.conservative,
              computeClass,
              taskDurationSec: estimate.runtimeSec.conservative,
              assurance: true,
            }));
            if (ec && ec.allowed === false) {
              status = 'fail';
              const reasons: string[] = Array.isArray(ec.reasons) && ec.reasons.length ? ec.reasons : [ec.reason ?? 'energy_constraint'];
              for (const r of reasons) if (!missing.includes(r)) missing.push(r);
            }
          } catch {
            status = 'fail';
            if (!missing.includes('energy_constraint_query_failed')) missing.push('energy_constraint_query_failed');
          }
        }
      }
      if (status === 'fail') detail = `battery/thermal budget insufficient: ${missing.join(', ')} (${detail})`;
      checks.push({
        id: 'check_7',
        name: 'Energy and thermal budget',
        status,
        detail,
        missingItems: missing,
        suggestedFixes: missing.length ? ['接通 AC 电源、降低任务能耗档位或稍后重试', '若电量不足请缩短单次任务或拆分步骤'] : [],
      });
    }

    // check_8: Long task checkpoint support (unknown -> explicit requires_user_ack or fail, never silent pass).
    {
      const isLong = estimate.runtimeSec.conservative > (specObj.checkpointThresholdSec ?? 15 * 60);
      const noCheckpoint = specObj.checkpointSupport === 'none';
      const unknownCheckpoint = specObj.checkpointSupport === undefined || specObj.checkpointSupport === 'unknown';
      let status: 'pass' | 'warn' | 'fail' = 'pass';
      let requiresUserAck = false;
      let detail = `runtimeSec.conservative=${estimate.runtimeSec.conservative.toFixed(1)}s checkpointSupport=${specObj.checkpointSupport ?? 'unset'}`;
      const missingItems: string[] = [];
      if (isLong && noCheckpoint) {
        status = specObj.acknowledgeRerunRisk === true ? 'warn' : 'fail';
        requiresUserAck = specObj.acknowledgeRerunRisk !== true;
        missingItems.push('checkpoint_support_required_for_long_task');
      } else if (isLong && unknownCheckpoint) {
        status = specObj.acknowledgeRerunRisk === true ? 'warn' : 'fail';
        requiresUserAck = true;
        missingItems.push('checkpoint_support_unknown');
        detail += '; requires_user_ack=true (checkpoint support unverified for long task)';
      } else if (noCheckpoint) {
        detail += '; 短任务豁免检查点强制要求，但中断需重跑';
      }
      checks.push({
        id: 'check_8',
        name: 'Long task checkpoint support',
        status,
        detail,
        missingItems: status === 'fail' || status === 'warn' ? missingItems : [],
        suggestedFixes:
          status !== 'pass'
            ? ['声明/启用 periodic/on_demand/step 检查点，或显式设置 acknowledgeRerunRisk: true 接受重跑风险']
            : [],
        ...(requiresUserAck ? { requiresUserAck } : {}),
      });
    }

    // check_9: Deadline feasibility with real queue estimate and unified tCons.
    let queueMs = 0;
    {
      if (typeof specObj.queueMs === 'number' && Number.isFinite(specObj.queueMs)) queueMs = specObj.queueMs;
      else if (this.queueEstimator) {
        try { queueMs = Math.max(0, Number(await this.queueEstimator({ nodeId: this.nodeId })) || 0); } catch { queueMs = 0; }
      } else if (typeof this.calc?.estimateQueueMs === 'function') {
        try { queueMs = Math.max(0, Number(await this.calc.estimateQueueMs({ nodeId: this.nodeId })) || 0); } catch { queueMs = 0; }
      } else if (typeof specObj.queueLength === 'number' && specObj.queueLength > 0) {
        queueMs = specObj.queueLength * estimate.runtimeSec.conservative * 1000;
      }
      let status: 'pass' | 'warn' | 'fail' = 'pass';
      const detailParts: string[] = [`queueMs=${Math.round(queueMs)}, tCons=${estimate.runtimeSec.conservative.toFixed(2)}s`];
      if (specObj.deadline !== undefined) {
        const deadlineMs = typeof specObj.deadline === 'number' ? specObj.deadline : Date.parse(specObj.deadline);
        const finishMs = Date.now() + queueMs + estimate.runtimeSec.conservative * 1000;
        if (!Number.isFinite(deadlineMs)) {
          status = 'fail';
          detailParts.push('deadline unparseable');
        } else if (finishMs > deadlineMs) {
          status = 'fail';
          detailParts.push(`estimated finish exceeds deadline by ${Math.round(finishMs - deadlineMs)}ms`);
        } else {
          detailParts.push(`fits before deadline with ${Math.round(deadlineMs - finishMs)}ms margin`);
        }
      } else {
        detailParts.push('no deadline constraint');
      }
      checks.push({
        id: 'check_9',
        name: 'Deadline feasibility',
        status,
        detail: detailParts.join('; '),
        missingItems: status === 'fail' ? ['deadline_miss'] : [],
        suggestedFixes: status === 'fail' ? ['放宽 deadline、减少队列/并发等待或换更快节点/缩小任务规模'] : [],
      });
    }

    let reservation: PreflightReport['reservation'];
    let overall: 'pass' | 'warn' | 'fail' = checks.some((c) => c.status === 'fail')
      ? 'fail'
      : checks.some((c) => c.status === 'warn')
        ? 'warn'
        : 'pass';

    const wantReserve = opts.reserve === true || specObj.reserve === true;
    if (wantReserve && overall !== 'fail' && this.energy) {
      const taskId = opts.taskId ?? specObj.taskId ?? `preflight_${crypto.randomUUID()}`;
      const ttlMs =
        opts.reservationTtlMs ??
        Math.max(5 * 60 * 1000, Math.ceil(estimate.runtimeSec.conservative * 2) * 1000);
      try {
        const reserveFn = typeof this.energy.reserveEnergyAsync === 'function'
          ? this.energy.reserveEnergyAsync.bind(this.energy)
          : typeof this.energy.reserveEnergy === 'function'
            ? this.energy.reserveEnergy.bind(this.energy)
            : undefined;
        if (reserveFn) {
          const r = await reserveFn({ taskId, energyWh: estimate.energyWh.conservative, ttlMs });
          reservation = {
            reservationId: r.reservationId,
            taskId: r.taskId ?? taskId,
            energyWh: Number(r.energyWh ?? estimate.energyWh.conservative),
            validUntil: Number(r.validUntil ?? r.validUntilTaskStart),
          };
        }
      } catch (err) {
        const c7 = checks.find((c) => c.id === 'check_7')!;
        c7.status = 'fail';
        if (!c7.missingItems.includes('energy_reservation_failed')) c7.missingItems.push('energy_reservation_failed');
        c7.detail += `; reserveEnergy failed: ${(err as Error)?.message ?? String(err)}`;
        overall = 'fail';
      }
    }

    const checkedAtMs = Date.now();
    const checkedAt = new Date(checkedAtMs).toISOString();
    const validUntil = new Date(checkedAtMs + 5 * 60 * 1000).toISOString();
    const report: PreflightReport = {
      overall,
      checks,
      estimate,
      checkedAt,
      validUntil,
      queueMs,
      requiresUserAck: checks.some((c) => c.requiresUserAck === true),
      ...(reservation ? { reservation, reservationId: reservation.reservationId } : {}),
    };
    report.ticketInput = {
      taskId: opts.taskId ?? specObj.taskId ?? null,
      nodeId: this.nodeId ?? null,
      offlineRequirement: effectiveOfflineRequirement ?? null,
      offlineMode,
      wanReachable: opts.wanReachable ?? offlineMode === 'online',
      overall: report.overall,
      checkedAt,
      validUntil,
      inputRefs: specObj.inputRefs ?? [],
      capabilityIds: steps.map((s) => s.capabilityId).filter((v): v is string => Boolean(v)),
      modelKeys: [...modelKeys],
      tConservativeSec: estimate.runtimeSec.conservative,
      eConservativeWh: estimate.energyWh.conservative,
      queueMs,
      failedCheckIds: checks.filter((c) => c.status === 'fail').map((c) => c.id),
    };

    if (report.overall !== 'fail' && this.onPreflightPassed) {
      try {
        const ticket = await this.onPreflightPassed(report, specObj);
        if (ticket !== undefined) report.ticket = ticket;
      } catch { /* caller-supplied ticket hook errors do not corrupt preflight computation */ }
    }
    return report;
  }

  /**
   * Wave 2 Workflow hook: returns an async task-start guard that runs OfflinePreflight,
   * throws PIG_PRECONDITION_FAILED on fail/stale report, and returns the fresh report on pass/warn.
   */
  attachToTaskStart(defaultOpts?: OfflinePreflightRunOptions) {
    return async (spec: OfflinePreflightSpec, opts?: OfflinePreflightRunOptions): Promise<PreflightReport> => {
      return this.assertTaskStart(spec, { ...defaultOpts, ...opts });
    };
  }

  async assertTaskStart(spec: OfflinePreflightSpec, opts?: OfflinePreflightRunOptions): Promise<PreflightReport> {
    const report = await this.run(spec, opts);
    if (report.overall === 'fail' || !this.verifyFresh(report)) {
      throw new PigException('PIG_PRECONDITION_FAILED', `OfflinePreflight 未通过: ${report.checks.filter((c) => c.status === 'fail').map((c) => c.id).join(', ')}`, {
        retryable: true,
        details: {
          report,
          failedChecks: report.checks.filter((c) => c.status === 'fail'),
          missingItems: report.checks.flatMap((c) => c.missingItems),
        },
      });
    }
    return report;
  }

  verifyFresh(report: PreflightReport): boolean {
    if (!report || typeof report.validUntil !== 'string') return false;
    const until = Date.parse(report.validUntil);
    return Number.isFinite(until) && Date.now() < until;
  }
}
