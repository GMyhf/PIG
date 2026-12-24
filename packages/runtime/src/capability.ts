/**
 * CapabilityRegistry & CapabilityGateway — 统一能力注册表、Policy/Permit 门控、
 * 本地 Handler / SubprocessUnitHost / 远端 HTTP 调用路由与超时取消。
 */
import { PigException, toPigException } from '@pig/contract';
import type { SubprocessUnitHost } from './unit-host.js';
import { H2RpcClient } from '@pig/protocol';

export interface CapabilityRecord {
  capabilityId: string;
  nodeId: string;
  handler?: (input: any, ctx: any) => any | Promise<any>;
  unitHost?: SubprocessUnitHost;
  hostOpId?: string;
  endpointUrl?: string;
  timeoutMs?: number;
  riskClass?: string;
  requiredPermissions?: string[];
  resourceRef?: string;
  cedarContext?: Record<string, unknown>;
  outputSchema?: { safeParse(data: unknown): { success: boolean; data?: unknown; error?: unknown } };
  strictSchema?: boolean;
  networkDependency?: string;
  [key: string]: unknown;
}

export interface CapabilityListFilter {
  nodeId?: string;
  capabilityId?: string;
  prefix?: string;
  tag?: string;
}

export interface InvokeOptions {
  signal?: AbortSignal;
  caller?: any;
  timeoutMs?: number;
  targetNodeId?: string;
  permitTicket?: string | Record<string, unknown>;
  opId?: string;
  strictPolicy?: boolean;
  silent?: boolean;
  [key: string]: unknown;
}

export type DeliveryClass = 'official_core' | 'official_plugin' | 'unit' | 'test_fixture' | 'mock_adapter';

export const GATEWAY_DELIVERY_CLASS = 'official_core' as const;

/** 仅用于测试/演示或本地回放桩的能力 ID（不作为正式产品能力冒充交付）。 */
const TEST_FIXTURE_CAP_IDS = new Set([
  'unit.echo',
  'ai.pig.asr.transcribe.local-mock',
  'model.complete.mock',
]);

export function defaultDeliveryClass(capabilityId: string, rec?: Record<string, any>): DeliveryClass {
  if (rec?.deliveryClass) return rec.deliveryClass as DeliveryClass;
  if (TEST_FIXTURE_CAP_IDS.has(capabilityId) || capabilityId.startsWith('test.') || capabilityId.startsWith('demo.mock')) return 'test_fixture';
  if (capabilityId.startsWith('connector.')) return 'official_plugin';
  if (rec?.unitHost) return 'unit';
  if (capabilityId.startsWith('compute.') || capabilityId.startsWith('ai.pig.')) return 'unit';
  return 'official_core';
}

/** 把能力名归类到所属 Core，供 Pet 动作映射与运行态展示使用。 */
export function classifyCoreForCapability(capabilityId: string): string {
  const c = capabilityId.toLowerCase();
  if (c.startsWith('memory.') || c.includes('embedding') || c.includes('memory_core')) return 'memory';
  if (c.includes('search') || c.startsWith('data.search') || c.includes('lookup')) return 'search';
  if (c.startsWith('policy') || c.includes('approv') || c.includes('permit')) return 'policy';
  if (c.startsWith('energy') || c.includes('power') || c.includes('charge') || c.includes('battery')) return 'energy';
  if (c.startsWith('compute.') || c.includes('code.exec') || c.includes('workflow')) return 'compute';
  if (c.startsWith('connector.')) return 'connector';
  if (c.startsWith('ai.pig.llm') || c.startsWith('model.')) return 'llm';
  return 'other';
}

function normalizeRiskClass(rc: unknown): string {
  const v = String(rc ?? '').toLowerCase();
  if (v === 'readonly' || v === 'read_only' || v === 'pure_local') return 'read_only';
  if (v === 'side_effect' || v === 'local_write') return 'local_write';
  if (v === 'external_side_effect' || v === 'external') return 'external_side_effect';
  if (v === 'irreversible') return 'irreversible';
  return 'read_only';
}

export class CapabilityRegistry {
  readonly localNodeId: string;
  private readonly records = new Map<string, Map<string, CapabilityRecord>>();

  constructor(localNodeId = 'local') {
    this.localNodeId = localNodeId;
  }

  register(descriptor: Record<string, any> & { capabilityId: string }): CapabilityRecord {
    if (!descriptor || typeof descriptor.capabilityId !== 'string' || !descriptor.capabilityId.trim()) {
      throw new PigException('PIG_INVALID_ARGUMENT', 'Capability descriptor requires non-empty capabilityId');
    }
    const nodeId = typeof descriptor.nodeId === 'string' && descriptor.nodeId ? descriptor.nodeId : this.localNodeId;
    const rec: CapabilityRecord = { ...descriptor, capabilityId: descriptor.capabilityId, nodeId };
    let byNode = this.records.get(rec.capabilityId);
    if (!byNode) {
      byNode = new Map<string, CapabilityRecord>();
      this.records.set(rec.capabilityId, byNode);
    }
    byNode.set(nodeId, rec);
    return rec;
  }

  unregister(capabilityId: string, nodeId?: string): boolean {
    const byNode = this.records.get(capabilityId);
    if (!byNode) return false;
    if (nodeId !== undefined) {
      const deleted = byNode.delete(nodeId);
      if (byNode.size === 0) this.records.delete(capabilityId);
      return deleted;
    }
    this.records.delete(capabilityId);
    return true;
  }

  list(filter?: CapabilityListFilter): Array<Record<string, any>> {
    const out: Array<Record<string, any>> = [];
    for (const [capId, byNode] of this.records) {
      if (filter?.capabilityId && filter.capabilityId !== capId) continue;
      if (filter?.prefix && !capId.startsWith(filter.prefix)) continue;
      for (const [nodeId, rec] of byNode) {
        if (filter?.nodeId && filter.nodeId !== nodeId) continue;
        if (filter?.tag && !((rec.tags as unknown[]) ?? []).includes(filter.tag)) continue;
        const { handler: _handler, unitHost: _unitHost, ...rest } = rec;
        const serializable: Record<string, any> = {
          ...rest,
          deliveryClass: defaultDeliveryClass(capId, rec),
          coreTag: classifyCoreForCapability(capId),
        };
        out.push(serializable);
      }
    }
    out.sort((a, b) => a.capabilityId.localeCompare(b.capabilityId) || a.nodeId.localeCompare(b.nodeId));
    return out;
  }

  resolve(capabilityId: string, targetNodeId?: string): CapabilityRecord | undefined {
    const byNode = this.records.get(capabilityId);
    if (!byNode || byNode.size === 0) return undefined;
    if (targetNodeId && byNode.has(targetNodeId)) return byNode.get(targetNodeId);
    if (byNode.has(this.localNodeId)) return byNode.get(this.localNodeId);
    return byNode.values().next().value;
  }

  /** Resolve only an exact node registration (used for remote target checks). */
  resolveExact(capabilityId: string, nodeId: string): CapabilityRecord | undefined {
    return this.records.get(capabilityId)?.get(nodeId);
  }
}

export interface CapabilityGatewayOptions {
  registry: CapabilityRegistry;
  policy?: any;
  calc?: any;
  localNodeId: string;
  events?: any;
  strictMode?: boolean;
  fetchFn?: typeof fetch;
  energy?: any;
  /** 远端请求签名钩子（由 NodeRuntime 注入 RemoteCore 签名器）：返回附加到 HTTP 请求的 header 字典。 */
  signRemoteRequest?: (method: string, url: string, bodyObj: unknown) => Record<string, string>;
}

export class CapabilityGateway {
  readonly registry: CapabilityRegistry;
  readonly policy?: any;
  calc?: any;
  readonly localNodeId: string;
  readonly events?: any;
  readonly strictMode: boolean;
  private readonly fetchFn: typeof fetch;
  energy?: any;
  signRemoteRequest?: (method: string, url: string, bodyObj: unknown) => Record<string, string>;
  private readonly activeMap = new Map<string, { capabilityId: string; coreTag: string; startedAt: number; count: number; targetNodeId?: string }>();
  private lastActivityFinishedAt = 0;
  private lastActivityCore: string | null = null;

  constructor(opts: CapabilityGatewayOptions) {
    if (!opts?.registry) throw new PigException('PIG_INVALID_ARGUMENT', 'CapabilityGateway requires registry');
    this.registry = opts.registry;
    this.policy = opts.policy;
    this.calc = opts.calc;
    this.localNodeId = opts.localNodeId;
    this.events = opts.events;
    this.strictMode = Boolean(opts.strictMode);
    this.fetchFn = opts.fetchFn ?? globalThis.fetch.bind(globalThis);
    this.energy = opts.energy;
    this.signRemoteRequest = opts.signRemoteRequest;
  }

  /** 当前正在执行的能力及所属 Core（桌面 Pet 据此播放对应 Core 专属动作）。 */
  getActivity(): { busy: boolean; active: Array<{ capabilityId: string; coreTag: string; startedAt: number; elapsedMs: number; targetNodeId?: string }>; recentCore: string | null } {
    const now = Date.now();
    const active = [...this.activeMap.values()].map((a) => ({
      capabilityId: a.capabilityId, coreTag: a.coreTag, startedAt: a.startedAt, elapsedMs: now - a.startedAt, targetNodeId: a.targetNodeId,
    }));
    return { busy: active.length > 0, active, recentCore: active[0]?.coreTag ?? this.lastActivityCore };
  }

  private activityEnter(capabilityId: string, targetNodeId?: string): void {
    const prev = this.activeMap.get(capabilityId);
    if (prev) prev.count += 1;
    else this.activeMap.set(capabilityId, { capabilityId, coreTag: classifyCoreForCapability(capabilityId), startedAt: Date.now(), count: 1, targetNodeId });
  }

  private activityLeave(capabilityId: string): void {
    const cur = this.activeMap.get(capabilityId);
    if (!cur) return;
    cur.count -= 1;
    if (cur.count <= 0) {
      this.activeMap.delete(capabilityId);
      this.lastActivityFinishedAt = Date.now();
      this.lastActivityCore = cur.coreTag;
    }
  }

  private shouldEvaluatePolicy(descriptor: CapabilityRecord, opts: InvokeOptions): boolean {
    if (this.strictMode || opts.strictPolicy) return true;
    if (opts.permitTicket !== undefined && opts.permitTicket !== null) return true;
    if (Array.isArray(descriptor.requiredPermissions) && descriptor.requiredPermissions.length > 0) return true;
    const rc = descriptor.riskClass;
    if (rc && rc !== 'read_only') return true;
    if (opts.riskClass !== undefined && normalizeRiskClass(opts.riskClass) !== 'read_only') return true;
    return false;
  }

  private async enforcePolicy(descriptor: CapabilityRecord, input: unknown, opts: InvokeOptions): Promise<void> {
    if (!this.policy || typeof this.policy.authorize !== 'function') return;
    if (!this.shouldEvaluatePolicy(descriptor, opts)) return;

    const caller = opts.caller;
    const principal = {
      type: caller?.principalType || caller?.type || (typeof caller === 'string' ? 'user' : 'core'),
      id: caller?.principalId || caller?.id || (typeof caller === 'string' ? caller : undefined) || 'runtime',
    };

    const authReq: Record<string, unknown> = {
      principal,
      action: descriptor.capabilityId,
      resource: descriptor.resourceRef || descriptor.capabilityId,
      params: input,
      riskClass: descriptor.riskClass ? normalizeRiskClass(descriptor.riskClass) : normalizeRiskClass(opts.riskClass),
      context: { ...(descriptor.cedarContext ?? {}) },
    };
    if (opts.permitTicket !== undefined && opts.permitTicket !== null) {
      authReq.permitTicket = opts.permitTicket;
    }

    const auth = await this.policy.authorize(authReq);
    const decision = String(auth?.decision ?? 'forbid');

    if (decision === 'forbid' || (auth && auth.allowed === false && decision !== 'require_approval')) {
      throw new PigException('PIG_FORBIDDEN', auth?.reason || '操作被权限策略拒绝', {
        retryable: false,
        details: {
          decision: 'forbid',
          reason: auth?.reason,
          capabilityId: descriptor.capabilityId,
        },
      });
    }

    if (decision === 'require_approval') {
      if (opts.permitTicket !== undefined && opts.permitTicket !== null) {
        this.consumeTicket(opts.permitTicket, descriptor.capabilityId, input);
        return;
      }
      throw new PigException('PIG_FORBIDDEN', '该操作需要用户审批授权', {
        retryable: false,
        details: {
          decision: 'require_approval',
          capabilityId: descriptor.capabilityId,
          reason: auth?.reason ?? 'policy_require_approval',
          permissionRequest: {
            capability: descriptor.capabilityId,
            capabilityId: descriptor.capabilityId,
            action: descriptor.capabilityId,
            summary: `${descriptor.capabilityId} 申请执行高风险/外部副作用操作`,
            reason: auth?.reason ?? 'policy_require_approval',
            riskScore: auth?.riskScore,
            riskBand: auth?.riskBand,
            options: ['approve_once', 'deny'],
          },
        },
      });
    }

    // Allowed decision with an explicit permit ticket: consume Once ticket atomically here (only once).
    if (opts.permitTicket !== undefined && opts.permitTicket !== null) {
      this.consumeTicket(opts.permitTicket, descriptor.capabilityId, input);
    }
  }

  private consumeTicket(ticket: string | Record<string, unknown>, capabilityId: string, input: unknown): void {
    if (typeof this.policy.consumePermit !== 'function') {
      throw new PigException('PIG_FORBIDDEN', 'PolicyEngine 不支持核销 Permit', { retryable: false });
    }
    try {
      this.policy.consumePermit(ticket, { action: capabilityId, params: input });
    } catch (err) {
      const pig = toPigException(err);
      if (pig.code === 'PIG_FORBIDDEN') throw pig;
      throw new PigException('PIG_FORBIDDEN', `Permit 核销失败：${pig.message}`, {
        retryable: false,
        cause: err,
        details: { capabilityId },
      });
    }
  }

  async invoke<T = unknown>(capabilityId: string, input: unknown = {}, opts: InvokeOptions = {}): Promise<T> {
    if (typeof capabilityId !== 'string' || !capabilityId) {
      throw new PigException('PIG_INVALID_ARGUMENT', 'invoke requires a non-empty capabilityId');
    }
    if (opts.signal?.aborted) {
      throw new PigException('PIG_CANCELLED', `Capability ${capabilityId} call aborted before start`, { retryable: false });
    }

    // Resolve local / matching node record; prefer targetNodeId exact match, else localNodeId.
    let record: CapabilityRecord | undefined;
    if (opts.targetNodeId) {
      record = this.registry.resolveExact(capabilityId, opts.targetNodeId);
    }
    record ??= this.registry.resolve(capabilityId);

    // Remote endpoint routing: explicit remote endpoint or placement-selected remote node.
    const isRemoteTarget =
      opts.targetNodeId !== undefined && opts.targetNodeId !== this.localNodeId &&
      record && record.nodeId !== this.localNodeId;

    if (record && (isRemoteTarget || (!this.hasLocalExecutor(record) && record.endpointUrl))) {
      if (record.endpointUrl) {
        this.activityEnter(capabilityId, opts.targetNodeId);
        try {
          return await this.invokeRemote(record.endpointUrl, capabilityId, input, opts);
        } finally {
          this.activityLeave(capabilityId);
        }
      }
    }

    // 显式请求 Grid 调度（opts.preferRemote / input.preferRemote）：让 Calc 在参与调度的节点里选址
    if (this.hasLocalExecutor(record || ({} as any)) && (opts.preferRemote || (input as any)?.preferRemote) && this.calc?.scorePlacement) {
      try {
        const placement = await this.calc.scorePlacement({ capabilityId, ...(input as any) });
        const cands: any[] = Array.isArray(placement?.candidates) ? placement.candidates : [];
        for (const cand of cands) {
          const nid = cand?.nodeId ?? cand?.node?.nodeId;
          const url = cand?.endpointUrl ?? cand?.httpUrl ?? (nid ? this.registry.resolveExact(capabilityId, nid)?.endpointUrl : undefined);
          if (url && nid && nid !== this.localNodeId) {
            this.activityEnter(capabilityId, nid);
            try { return await this.invokeRemote(url, capabilityId, input, { ...opts, targetNodeId: nid }); }
            finally { this.activityLeave(capabilityId); }
          }
        }
      } catch { /* Calc 无可用远端候选时回落本机执行 */ }
    }

    if (!record || !this.hasLocalExecutor(record)) {
      // Try CalcCore placement to find another node hosting this capability.
      if (this.calc && typeof this.calc.scorePlacement === 'function') {
        try {
          const placement = await this.calc.scorePlacement({ capabilityId });
          const candidates: any[] = Array.isArray(placement?.candidates)
            ? placement.candidates
            : placement?.nodeId
              ? [placement]
              : Array.isArray(placement)
                ? placement
                : [];
          for (const cand of candidates) {
            const nodeId = cand?.nodeId ?? cand?.node?.nodeId;
            if (!nodeId || nodeId === this.localNodeId) continue;
            const remoteRec =
              this.registry.resolveExact(capabilityId, nodeId) ?? this.registry.resolve(capabilityId, nodeId);
            const url = cand?.endpointUrl ?? cand?.httpUrl ?? remoteRec?.endpointUrl;
            if (url) {
              return this.invokeRemote(url, capabilityId, input, { ...opts, targetNodeId: nodeId });
            }
          }
        } catch (err) {
          if ((err as { code?: string })?.code === 'PIG_CAPABILITY_UNAVAILABLE') throw err;
        }
      }
      throw new PigException('PIG_CAPABILITY_UNAVAILABLE', `能力未在本机或可达远端注册：${capabilityId}`, {
        details: { capabilityId, targetNodeId: opts.targetNodeId },
      });
    }

    // Local execution path: policy & permit gate (uniform regardless of handler vs unitHost).
    await this.enforcePolicy(record, input, opts);

    // 子进程 Unit / 显式声明需要能源检查的能力执行前查询 Energy 硬约束（不通过抛 PIG_ENERGY_CONSTRAINT，由 Workflow 接住转 paused_checkpoint）
    if (this.energy && (record.unitHost || (record as any).checkEnergy === true) && opts.skipEnergyCheck !== true) {
      if (typeof this.energy.assertEnergyAllowed === 'function') {
        await this.energy.assertEnergyAllowed({
          energyWh: (input as any)?.energyWhEstimate ?? (input as any)?.energyWh,
          computeClass: (input as any)?.computeClass,
          durationS: (input as any)?.durationS,
        });
      } else if (typeof this.energy.getEnergyConstraint === 'function' && ((input as any)?.energyWhEstimate || (input as any)?.energyWh)) {
        const ec = await this.energy.getEnergyConstraint({ energyWh: (input as any)?.energyWhEstimate ?? (input as any)?.energyWh });
        if (ec && ec.allowed === false) {
          throw new PigException('PIG_ENERGY_CONSTRAINT', '当前能源状态不允许执行该计算任务', { details: ec as any });
        }
      }
    }

    const startedAt = Date.now();
    this.activityEnter(capabilityId, opts.targetNodeId);
    try {
      const out = await this.executeLocal(record, input, opts);
      if (record.outputSchema && typeof record.outputSchema.safeParse === 'function') {
        const parsed = record.outputSchema.safeParse(out);
        if (parsed.success) {
          this.emitInvoked(record, startedAt, true, undefined, opts);
          return parsed.data as T;
        }
        if (record.strictSchema) {
          throw new PigException('PIG_SCHEMA_MISMATCH', `Capability ${record.capabilityId} output schema mismatch`);
        }
      }
      this.emitInvoked(record, startedAt, true, undefined, opts);
      return out as T;
    } catch (err) {
      this.emitInvoked(record, startedAt, false, toPigException(err).code, opts);
      throw err;
    } finally {
      this.activityLeave(capabilityId);
    }
  }

  private emitInvoked(
    record: CapabilityRecord,
    startedAt: number,
    ok: boolean,
    errorCode: string | undefined,
    opts: InvokeOptions,
  ): void {
    if (opts.silent || !this.events || typeof this.events.publish !== 'function') return;
    try {
      this.events.publish({
        type: 'ai.pig.capability.invoked',
        source: 'runtime.capability-gateway',
        subject: record.capabilityId,
        data: {
          capabilityId: record.capabilityId,
          nodeId: record.nodeId,
          ok,
          durationMs: Date.now() - startedAt,
          ...(errorCode ? { errorCode } : {}),
        },
      });
    } catch {
      // Audit/event bus must never break capability execution.
    }
  }

  private hasLocalExecutor(record: CapabilityRecord): boolean {
    return typeof record.handler === 'function' || Boolean(record.unitHost);
  }

  private async executeLocal(record: CapabilityRecord, input: unknown, opts: InvokeOptions): Promise<unknown> {
    const timeoutMs = Math.max(1, Number(opts.timeoutMs ?? record.timeoutMs ?? 60_000));
    const controller = new AbortController();
    let timedOut = false;
    let timer: NodeJS.Timeout | undefined;

    const abortFromCaller = (): void => {
      try { controller.abort(opts.signal?.reason); } catch { controller.abort(); }
    };
    if (opts.signal) opts.signal.addEventListener('abort', abortFromCaller, { once: true });

    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        try { controller.abort(); } catch { /* ignore */ }
        reject(
          new PigException('PIG_TIMEOUT', `Capability ${record.capabilityId} timed out after ${timeoutMs}ms`, {
            details: { capabilityId: record.capabilityId, timeoutMs },
          }),
        );
      }, timeoutMs);
      timer.unref?.();
    });

    const execWork = async (): Promise<unknown> => {
      if (record.unitHost) {
        const unitOpts = { timeoutMs, signal: controller.signal };
        const opId = opts.opId ?? record.hostOpId;
        if (typeof opId === 'string' && opId && opId !== 'run') {
          return record.unitHost.executeOp(opId, input, unitOpts);
        }
        return record.unitHost.execute(input, unitOpts);
      }
      if (typeof record.handler === 'function') {
        return record.handler(input, {
          signal: controller.signal,
          timeoutMs,
          caller: opts.caller,
          permitTicket: opts.permitTicket,
          localNodeId: this.localNodeId,
          nodeId: record.nodeId,
        });
      }
      throw new PigException('PIG_CAPABILITY_UNAVAILABLE', `No executor for ${record.capabilityId}`);
    };

    const abortPromise = new Promise<never>((_, reject) => {
      if (controller.signal.aborted) {
        reject(new PigException('PIG_TIMEOUT', `Capability ${record.capabilityId} call cancelled`));
        return;
      }
      controller.signal.addEventListener(
        'abort',
        () => {
          reject(
            new PigException(
              timedOut ? 'PIG_TIMEOUT' : 'PIG_TIMEOUT',
              timedOut
                ? `Capability ${record.capabilityId} timed out after ${timeoutMs}ms`
                : `Capability ${record.capabilityId} call aborted by caller`,
            ),
          );
        },
        { once: true },
      );
    });

    try {
      return await Promise.race([execWork(), timeoutPromise, abortPromise]);
    } finally {
      if (timer) clearTimeout(timer);
      if (opts.signal) opts.signal.removeEventListener('abort', abortFromCaller);
    }
  }

  private readonly h2Clients = new Map<string, H2RpcClient>();

  closeRemoteClients(): void {
    for (const c of this.h2Clients.values()) {
      try { c.close(); } catch { /* ignore */ }
    }
    this.h2Clients.clear();
  }

  private async invokeRemote(endpointUrl: string, capabilityId: string, input: unknown, opts: InvokeOptions): Promise<any> {
    const base = endpointUrl.replace(/\/+$/, '');
    // L2 HTTP/2 transport branch: h2://host:port or http2://host:port or h2c://host:port
    if (/^(?:h2|h2c|http2):\/\//i.test(base)) {
      const httpOrigin = base.replace(/^(?:h2|h2c|http2):\/\//i, 'http://');
      const timeoutMs = Math.max(1, Number(opts.timeoutMs ?? 60_000));
      let client = this.h2Clients.get(httpOrigin);
      if (!client) {
        client = new H2RpcClient(httpOrigin, { nodeId: this.localNodeId, timeoutMs });
        this.h2Clients.set(httpOrigin, client);
      }
      try {
        return await client.rpc('capability.invoke', {
          capabilityId,
          input,
          targetNodeId: opts.targetNodeId,
          caller: opts.caller,
          permitTicket: opts.permitTicket,
        }, { timeoutMs, signal: opts.signal });
      } catch (err) {
        if (err instanceof PigException) throw err;
        throw new PigException('PIG_CAPABILITY_UNAVAILABLE', `L2 HTTP/2 remote call failed: ${(err as Error)?.message || String(err)}`, { cause: err });
      }
    }
    const controller = new AbortController();
    const timeoutMs = Math.max(1, Number(opts.timeoutMs ?? 60_000));
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    timer.unref?.();
    const onAbort = (): void => controller.abort();
    opts.signal?.addEventListener('abort', onAbort, { once: true });
    try {
      const bodyObj = {
          capabilityId,
          input,
          targetNodeId: opts.targetNodeId,
          caller: opts.caller,
          permitTicket: opts.permitTicket,
          timeoutMs,
        };
        const extraHeaders = this.signRemoteRequest ? this.signRemoteRequest('POST', `${base}/v1/capabilities/invoke`, bodyObj) : {};
      const res = await this.fetchFn(`${base}/v1/capabilities/invoke`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...extraHeaders },
        body: JSON.stringify(bodyObj),
        signal: controller.signal,
      });
      const body = (await res.json().catch(() => ({}))) as Record<string, any>;
      if (!res.ok || body.ok === false) {
        const errCode = body.error?.code || (res.status === 403 ? 'PIG_FORBIDDEN' : 'PIG_UPSTREAM_ERROR');
        throw new PigException(errCode, body.error?.message || `Remote capability ${capabilityId} failed (${res.status})`, {
          details: body.error?.details ?? body.error,
        });
      }
      return body.result;
    } catch (err) {
      if (err instanceof PigException) throw err;
      throw new PigException('PIG_CAPABILITY_UNAVAILABLE', `Remote capability call failed: ${(err as Error)?.message || String(err)}`, {
        cause: err,
      });
    } finally {
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onAbort);
    }
  }
}
