/**
 * Offline-first 连接状态监测与 9 项执行前离线自检（OfflinePreflight）。
 */
import os from 'node:os';
import fs from 'node:fs';
import crypto from 'node:crypto';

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

export class ConnectivityMonitor {
  private nodeId: string;
  private probeWan?: () => Promise<boolean>;
  private probePeers?: () => Promise<string[]>;
  private state: ConnectivityState;
  private expectedPeers: string[] = [];
  private listeners = new Set<(s: ConnectivityState) => void>();
  private staleAfterMs = 60_000;

  constructor(opts?: { nodeId?: string; probeWan?: () => Promise<boolean>; probePeers?: () => Promise<string[]> }) {
    this.nodeId = opts?.nodeId ?? 'local-node';
    this.probeWan = opts?.probeWan;
    this.probePeers = opts?.probePeers;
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

  setMode(mode: ConnectivityMode, opts?: { wanReachable?: boolean; reachableNodeIds?: string[] }): void {
    const wan = opts?.wanReachable ?? (mode === 'online' || mode === 'reconciling');
    const peers = opts?.reachableNodeIds ?? this.state.reachableNodeIds;
    this.state = {
      mode,
      wanReachable: wan,
      reachableNodeIds: [...peers],
      partitionViewHash: crypto.createHash('sha256').update(JSON.stringify({ mode, peers: [...peers].sort(), node: this.nodeId })).digest('hex'),
      detectedAt: new Date().toISOString(),
      staleAfterMs: this.staleAfterMs,
    };
    this.emit();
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
    return this.state.mode === 'internet_offline' || this.state.mode === 'grid_partition' || this.state.mode === 'standalone';
  }

  async poll(force = false): Promise<ConnectivityState> {
    void force;
    const wan = this.probeWan ? await this.probeWan() : this.state.wanReachable;
    const reachable = this.probePeers ? await this.probePeers() : this.state.reachableNodeIds;
    const expected = this.expectedPeers;

    let mode: ConnectivityMode;
    if (expected.length > 0) {
      const missing = expected.filter((p) => !reachable.includes(p));
      if (missing.length === 0) {
        mode = wan ? 'online' : 'internet_offline';
      } else if (reachable.filter((r) => expected.includes(r)).length === 0 && !wan) {
        mode = 'standalone';
      } else {
        mode = 'grid_partition';
      }
    } else {
      if (wan) mode = 'online';
      else mode = reachable.length > 0 ? 'internet_offline' : 'standalone';
    }
    this.setMode(mode, { wanReachable: wan, reachableNodeIds: reachable });
    return this.getState();
  }
}

export interface PreflightCheckItem {
  id: string;
  name: string;
  status: 'pass' | 'warn' | 'fail';
  detail: string;
  missingItems: string[];
  suggestedFixes: string[];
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
}

export interface OfflinePreflightSpec {
  goal?: string;
  steps?: Array<{
    stepId?: string;
    kind?: string;
    capabilityId?: string;
    networkDependency?: string;
    requiresModel?: boolean;
    modelKey?: string;
    offlineRequirement?: string;
  }>;
  inputRefs?: string[];
  minComputeCapability?: { memoryMb?: number; cpuThreads?: number };
  checkpointSupport?: 'full' | 'step' | 'restart' | 'none';
  deadline?: string | number;
  acknowledgeRerunRisk?: boolean;
  queueMs?: number;
  expectedDurationSec?: number;
  modelKeys?: string[];
  pluginRequirements?: Array<string | { id?: string; name?: string; version?: string }>;
  installedPlugins?: Array<{ id?: string; name?: string; version?: string; signatureValid?: boolean }>;
}

export class OfflinePreflight {
  private energy?: any;
  private modelStore?: any;
  private dataCore?: any;
  private calc?: any;
  private platformCheck?: () => { ok: boolean; detail?: string };
  private nodeId?: string;

  constructor(opts?: {
    energy?: any;
    modelStore?: any;
    dataCore?: any;
    calc?: any;
    platformCheck?: () => { ok: boolean; detail?: string };
    nodeId?: string;
  }) {
    this.energy = opts?.energy;
    this.modelStore = opts?.modelStore;
    this.dataCore = opts?.dataCore;
    this.calc = opts?.calc;
    this.platformCheck = opts?.platformCheck;
    this.nodeId = opts?.nodeId;
  }

  async run(
    spec: OfflinePreflightSpec,
    opts?: {
      offlineMode?: 'online' | 'internet_offline' | 'grid_partition' | 'standalone';
      wanReachable?: boolean;
      llmEndpointAvailable?: boolean;
    },
  ): Promise<PreflightReport> {
    const steps = spec.steps ?? [];
    const checks: PreflightCheckItem[] = [];
    const offlineMode = opts?.offlineMode ?? 'online';
    const isOffline = offlineMode !== 'online' || opts?.wanReachable === false;

    // Estimate runtime + energy once (shared with report and check_7/8/9).
    const defaultDuration = spec.expectedDurationSec ?? Math.max(5, steps.length * 20);
    let estimate = {
      runtimeSec: { expected: defaultDuration, conservative: defaultDuration * 1.4 },
      energyWh: { min: 0, expected: 0, conservative: 0 },
    };
    const hasLlmStep = steps.some((s) => s.kind === 'llm' || s.requiresModel);
    const templateWatts = hasLlmStep ? 45 : 20;
    const expectedWh = (templateWatts * defaultDuration) / 3600;
    estimate.energyWh = { min: expectedWh * 0.8, expected: expectedWh, conservative: expectedWh * 1.4 };

    if (this.energy && typeof this.energy.estimateTaskEnergy === 'function') {
      try {
        const est = this.energy.estimateTaskEnergy({
          expectedDurationSec: spec.expectedDurationSec,
          computeClass: hasLlmStep ? 'cpu_heavy' : 'light',
        });
        if (est?.runtimeSec?.conservative !== undefined) {
          estimate = {
            runtimeSec: { expected: Number(est.runtimeSec.expected), conservative: Number(est.runtimeSec.conservative) },
            energyWh: {
              min: Number(est.energyWh?.min ?? est.energyWh?.expected ?? 0),
              expected: Number(est.energyWh?.expected ?? 0),
              conservative: Number(est.energyWh?.conservative ?? 0),
            },
          };
        }
      } catch { /* fallback to template estimate */ }
    }

    // check_1: LLM endpoint availability in offline mode + local vertical model integrity.
    {
      const missing: string[] = [];
      const fixes: string[] = [];
      let status: 'pass' | 'warn' | 'fail' = 'pass';
      if (hasLlmStep) {
        let endpointAvailable: boolean;
        if (typeof opts?.llmEndpointAvailable === 'boolean') endpointAvailable = opts.llmEndpointAvailable;
        else if (offlineMode === 'standalone') endpointAvailable = false;
        else endpointAvailable = true;
        if (!endpointAvailable) {
          status = 'fail';
          missing.push('no_reachable_llm_endpoint');
          fixes.push('配置可用的 LAN 推理节点或在本地安装离线 LLM，或将 LLM 步骤移出离线计划');
        }
      }
      const modelKeys = new Set<string>([...(spec.modelKeys ?? []), ...steps.map((s) => s.modelKey).filter((v): v is string => Boolean(v))]);
      for (const mk of modelKeys) {
        if (this.modelStore) {
          const installed = typeof this.modelStore.isInstalled === 'function' ? this.modelStore.isInstalled(mk) : true;
          const ver = installed && typeof this.modelStore.verifyIntegrity === 'function'
            ? this.modelStore.verifyIntegrity(mk)
            : { ok: false };
          if (!installed || !ver.ok) {
            status = 'fail';
            missing.push(`model_integrity:${mk}`);
            fixes.push(`通过 ModelStore.pull 或 importFromFile 安装并锁定 ${mk}`);
          }
        } else if (status !== 'fail') {
          status = 'warn';
          fixes.push('未注入 ModelStore，无法预检本地模型哈希完整性');
        }
      }
      checks.push({
        id: 'check_1',
        name: 'Model & LLM endpoint readiness',
        status,
        detail: status === 'pass' ? 'model and LLM endpoint requirements satisfied' : missing.join('; ') || 'model integrity cannot be verified',
        missingItems: missing,
        suggestedFixes: fixes,
      });
    }

    // check_2: inputRefs localization.
    {
      const refs = spec.inputRefs ?? [];
      const missing: string[] = [];
      if (refs.length > 0 && this.dataCore) {
        for (const ref of refs) {
          const sep = ref.includes('/') ? ref.lastIndexOf('/') : ref.includes(':') ? ref.indexOf(':') : -1;
          const ns = sep > 0 ? ref.slice(0, sep) : 'default';
          const id = sep > 0 ? ref.slice(sep + 1) : ref;
          let ok = false;
          try {
            if (typeof this.dataCore.localStorageStatus === 'function') {
              ok = this.dataCore.localStorageStatus(ns, id) === 'localized_ready';
            }
            if (!ok && typeof this.dataCore.isPinned === 'function') ok = Boolean(this.dataCore.isPinned(id));
          } catch { ok = false; }
          if (!ok) missing.push(ref);
        }
      }
      checks.push({
        id: 'check_2',
        name: 'Input references localized',
        status: missing.length ? 'fail' : 'pass',
        detail: missing.length ? `inputs not localized: ${missing.join(', ')}` : 'all input references localized (or none declared)',
        missingItems: missing,
        suggestedFixes: missing.length ? ['先联网拉取并 pin 所需输入对象到本地'] : [],
      });
    }

    // check_3: Skill/Plugin version & signature match.
    {
      const reqs = spec.pluginRequirements ?? [];
      const missing: string[] = [];
      const installed = spec.installedPlugins ?? [];
      let warn = false;
      for (const r of reqs) {
        const name = typeof r === 'string' ? r : r.id || r.name || '';
        const ver = typeof r === 'string' ? undefined : r.version;
        const found = installed.find((p) => (p.id || p.name) === name && (ver ? p.version === ver : true));
        if (!found) missing.push(`plugin:${name}${ver ? '@' + ver : ''}`);
        else if (found.signatureValid === false) missing.push(`plugin_signature_invalid:${name}`);
        else if (found.signatureValid === undefined) warn = true;
      }
      checks.push({
        id: 'check_3',
        name: 'Skill/Plugin version and signature',
        status: missing.length ? 'fail' : warn ? 'warn' : 'pass',
        detail: missing.length ? `plugin mismatch: ${missing.join(', ')}` : 'plugin version and signature constraints satisfied (or none declared)',
        missingItems: missing,
        suggestedFixes: missing.length ? ['安装匹配版本的已签名插件包'] : [],
      });
    }

    // check_4: Platform profile, unit deps, disk headroom.
    {
      let pf: { ok: boolean; detail?: string } = { ok: true };
      if (this.platformCheck) {
        try { pf = this.platformCheck(); } catch (e) { pf = { ok: false, detail: (e as Error).message }; }
      }
      let diskOk = true;
      try {
        const st = fs.statfsSync(os.tmpdir());
        const freeBytes = Number(st.bavail) * Number(st.bsize);
        if (freeBytes <= 100 * 1024 * 1024) diskOk = false;
      } catch { /* fallback when statfs unsupported */ }
      const ok = pf.ok && diskOk;
      checks.push({
        id: 'check_4',
        name: 'Platform profile and dependencies',
        status: ok ? 'pass' : 'fail',
        detail: ok ? 'platform check passed and disk headroom >= 100MB' : (!pf.ok ? `platformCheck failed: ${pf.detail || ''}` : 'insufficient free disk (<100MB)'),
        missingItems: ok ? [] : (!diskOk ? ['disk_space'] : ['platform_profile']),
        suggestedFixes: ok ? [] : ['释放磁盘空间并校验 Platform Profile 依赖'],
      });
    }

    // check_5: Static DAG online-only network dependencies.
    {
      const onlineOnly = steps.filter((s) => s.networkDependency === 'online_only');
      const unlabeledExternal = steps.filter((s) => s.networkDependency == null && JSON.stringify(s).includes('https://'));
      let status: 'pass' | 'warn' | 'fail' = 'pass';
      if (isOffline && onlineOnly.length > 0) status = 'fail';
      else if (unlabeledExternal.length > 0) status = 'warn';
      checks.push({
        id: 'check_5',
        name: 'Static DAG offline network compatibility',
        status,
        detail: status === 'fail'
          ? `steps marked online_only: ${onlineOnly.map((s) => s.stepId || s.capabilityId || '?').join(', ')}`
          : status === 'warn'
            ? 'some steps reference external URLs without networkDependency annotation'
            : 'no online_only steps in offline DAG',
        missingItems: status === 'fail' ? onlineOnly.map((s) => `online_only_step:${s.stepId || s.capabilityId || '?'}`) : [],
        suggestedFixes: status === 'fail' ? ['移除 online_only 步骤或切换到在线模式执行'] : [],
      });
    }

    // check_6: Minimum compute resources.
    {
      const minMem = spec.minComputeCapability?.memoryMb;
      const minCpu = spec.minComputeCapability?.cpuThreads;
      const totalMb = os.totalmem() / (1024 * 1024);
      const freeMb = os.freemem() / (1024 * 1024);
      const cpuCount = os.cpus().length;
      const missing: string[] = [];
      let status: 'pass' | 'warn' | 'fail' = 'pass';
      if (minCpu !== undefined && minCpu > cpuCount) {
        status = 'fail';
        missing.push(`cpu_threads:${minCpu}>${cpuCount}`);
      }
      if (minMem !== undefined) {
        if (minMem > totalMb) {
          status = 'fail';
          missing.push(`memory_mb:${minMem}>${Math.round(totalMb)}`);
        } else if (minMem > freeMb && status !== 'fail') {
          status = 'warn';
        }
      }
      checks.push({
        id: 'check_6',
        name: 'Minimum compute resources',
        status,
        detail: `required mem=${minMem ?? '-'}MB cpu=${minCpu ?? '-'}; host totalMem=${Math.round(totalMb)}MB freeMem=${Math.round(freeMb)}MB cpus=${cpuCount}`,
        missingItems: missing,
        suggestedFixes: missing.length ? ['在算力更充足的节点执行或降低并发/模型规格'] : [],
      });
    }

    // check_7: Energy budget and thermal.
    {
      const missing: string[] = [];
      let status: 'pass' | 'warn' | 'fail' = 'pass';
      let detail = `estimated conservative energy=${estimate.energyWh.conservative.toFixed(4)}Wh`;
      if (this.energy && typeof this.energy.getBudgetState === 'function') {
        try {
          const b = await Promise.resolve(this.energy.getBudgetState());
          // Thermal critical is a hard red line regardless of AC/battery power.
          let thermalStatus: unknown =
            b?.snapshot?.thermal?.status ?? b?.thermal?.status ?? b?.thermalStatus;
          if (!thermalStatus && typeof this.energy.getPowerSnapshot === 'function') {
            try {
              const ps = await Promise.resolve(this.energy.getPowerSnapshot());
              thermalStatus = ps?.thermal?.status;
            } catch { /* ignore snapshot probe failure */ }
          }
          if (thermalStatus === 'critical' || b?.thermal === 'critical' || b?.thermalState === 'critical') {
            status = 'fail';
            missing.push('thermal_critical');
          }
          if (b && b.acPower !== true) {
            if (typeof b.E_allocatable === 'number' && estimate.energyWh.conservative > b.E_allocatable) {
              status = 'fail';
              if (!missing.includes('energy_budget_exceeded')) missing.push('energy_budget_exceeded');
            }
          }
        } catch { /* ignore budget probe failure */ }
      }
      if (status === 'fail') detail = `battery/thermal budget insufficient: ${missing.join(', ')}`;
      checks.push({
        id: 'check_7',
        name: 'Energy and thermal budget',
        status,
        detail,
        missingItems: missing,
        suggestedFixes: missing.length ? ['接通 AC 电源或降低任务能耗档位'] : [],
      });
    }

    // check_8: Long task checkpoint support.
    {
      const isLong = estimate.runtimeSec.conservative > 15 * 60;
      const noCheckpoint = spec.checkpointSupport === 'none';
      let status: 'pass' | 'warn' | 'fail' = 'pass';
      if (isLong && noCheckpoint) {
        status = spec.acknowledgeRerunRisk === true ? 'warn' : 'fail';
      }
      checks.push({
        id: 'check_8',
        name: 'Long task checkpoint support',
        status,
        detail: `runtimeSec.conservative=${estimate.runtimeSec.conservative.toFixed(1)}s checkpointSupport=${spec.checkpointSupport ?? 'unset'}`,
        missingItems: status === 'fail' ? ['checkpoint_support_required_for_long_task'] : [],
        suggestedFixes: status !== 'pass' ? ['启用 step/full 检查点或显式设置 acknowledgeRerunRisk: true 豁免重跑风险'] : [],
      });
    }

    // check_9: Deadline feasibility.
    {
      let status: 'pass' | 'warn' | 'fail' = 'pass';
      const detailParts: string[] = [];
      if (spec.deadline !== undefined) {
        const deadlineMs = typeof spec.deadline === 'number' ? spec.deadline : Date.parse(spec.deadline);
        const finishMs = Date.now() + (spec.queueMs ?? 10_000) + estimate.runtimeSec.conservative * 1000;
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
        suggestedFixes: status === 'fail' ? ['放宽 deadline 或减少预估排队/执行时间'] : [],
      });
    }

    const overall: 'pass' | 'warn' | 'fail' = checks.some((c) => c.status === 'fail')
      ? 'fail'
      : checks.some((c) => c.status === 'warn')
        ? 'warn'
        : 'pass';
    const checkedAtMs = Date.now();
    return {
      overall,
      checks,
      estimate,
      checkedAt: new Date(checkedAtMs).toISOString(),
      validUntil: new Date(checkedAtMs + 5 * 60 * 1000).toISOString(),
    };
  }

  verifyFresh(report: PreflightReport): boolean {
    if (!report || typeof report.validUntil !== 'string') return false;
    const until = Date.parse(report.validUntil);
    return Number.isFinite(until) && Date.now() < until;
  }
}
