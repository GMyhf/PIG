import { PigException } from '@pig/contract';
import type { DataFlowClass } from '@pig/contract';
import {
  DEFAULT_CONTEXT_WINDOW_TOKENS,
  DEFAULT_TIMEOUT_MS,
  ProviderConfigSchema,
  collectHeaderSecrets,
  collectSecretStrings,
  isDataFlowAllowed,
  isSensitiveHeader,
  makeModelUnavailableError,
  normalizeProviderConfig,
  redactText,
  resolveDeploymentInfo,
} from './types.js';
import type {
  CompleteRequest,
  CompleteResponse,
  Deployment,
  NormalizedProviderConfig,
  ProviderConfig,
  ProviderProbeResult,
  ProviderTarget,
  StreamChunk,
} from './types.js';

export interface ProviderCoreOptions {
  configs?: ProviderConfig[] | any[];
  vault?: any;
  policy?: any;
  events?: any;
  fetchFn?: typeof fetch;
  circuitCooldownMs?: number;
}

interface HealthEntry {
  ok: boolean;
  reason?: string;
  authWarning?: boolean;
}

interface CircuitEntry {
  until: number;
  reason?: string;
}

interface CandidateInfo {
  target: ProviderTarget;
  cfg: NormalizedProviderConfig;
}

const DEFAULT_CIRCUIT_COOLDOWN_MS = 10_000;
const MODEL_UNAVAILABLE_MESSAGE = '当前无可用模型服务（外部 Provider 不可达或处于离线状态）';

export class ProviderCore {
  private readonly configs = new Map<string, NormalizedProviderConfig>();
  private readonly health = new Map<string, HealthEntry>();
  private readonly circuits = new Map<string, CircuitEntry>();
  private readonly vault: any;
  private readonly policy: any;
  private readonly events: any;
  private readonly fetchFn: typeof fetch;
  private circuitCooldownMs: number;
  defaultTimeoutMs: number = DEFAULT_TIMEOUT_MS;
  preferOwnedDefault = true;

  constructor(opts: ProviderCoreOptions = {}) {
    this.vault = opts.vault;
    this.policy = opts.policy;
    this.events = opts.events;
    this.fetchFn = opts.fetchFn ?? globalThis.fetch.bind(globalThis);
    this.circuitCooldownMs = opts.circuitCooldownMs ?? DEFAULT_CIRCUIT_COOLDOWN_MS;

    for (const cfg of opts.configs ?? []) {
      this.addProvider(cfg);
    }
  }

  /** Incremental runtime defaults; defaults preserve historical behavior. */
  configure(opts: {
    defaultTimeoutMs?: number;
    circuitCooldownMs?: number;
    preferOwnedDefault?: boolean;
  } = {}): void {
    if (typeof opts.defaultTimeoutMs === 'number' && Number.isFinite(opts.defaultTimeoutMs) && opts.defaultTimeoutMs > 0) {
      this.defaultTimeoutMs = opts.defaultTimeoutMs;
    }
    if (typeof opts.circuitCooldownMs === 'number' && Number.isFinite(opts.circuitCooldownMs) && opts.circuitCooldownMs > 0) {
      this.circuitCooldownMs = opts.circuitCooldownMs;
    }
    if (typeof opts.preferOwnedDefault === 'boolean') {
      this.preferOwnedDefault = opts.preferOwnedDefault;
    }
  }

  addProvider(cfg: ProviderConfig | Record<string, unknown>): NormalizedProviderConfig {
    const raw = (cfg ?? {}) as Record<string, unknown>;
    let credentialRef = typeof raw.credentialRef === 'string' ? raw.credentialRef : undefined;

    const plaintextSecret = raw.apiKey ?? raw.secret;
    if (plaintextSecret !== undefined && plaintextSecret !== null && plaintextSecret !== '' && !credentialRef) {
      throw new PigException(
        'PIG_INVALID_ARGUMENT',
        'Provider 配置不允许携带明文 apiKey/secret，请使用 addProviderWithSecret(cfg, secret) 经 Vault 转为 credentialRef',
        { retryable: false },
      );
    }

    const cleanInput: Record<string, unknown> = { ...raw };
    delete cleanInput.apiKey;
    delete cleanInput.secret;
    if (credentialRef !== undefined) cleanInput.credentialRef = credentialRef;

    const parsed = ProviderConfigSchema.safeParse(cleanInput);
    if (!parsed.success) {
      throw new PigException('PIG_INVALID_ARGUMENT', `Provider 配置校验失败: ${parsed.error.issues.map((i) => i.path.join('.')).join(', ')}`, {
        retryable: false,
      });
    }
    const normalized = normalizeProviderConfig(parsed.data);
    this.configs.set(normalized.providerId, normalized);
    this.circuits.delete(normalized.providerId);
    this.emitEvent('provider.added', { providerId: normalized.providerId, type: normalized.type });
    return this.cloneConfig(normalized);
  }

  async addProviderWithSecret(
    cfg: ProviderConfig | Record<string, unknown>,
    secret: unknown,
  ): Promise<NormalizedProviderConfig & { hasCredential: boolean }> {
    if (!this.vault || typeof this.vault.putSecret !== 'function') {
      throw new PigException('PIG_CAPABILITY_UNAVAILABLE', 'Vault 未注入，无法安全存储 Provider 凭据', {
        retryable: false,
      });
    }
    const raw = (cfg ?? {}) as Record<string, unknown>;
    const label = typeof raw.providerId === 'string' ? raw.providerId : undefined;
    const requestedRef = typeof raw.credentialRef === 'string' ? raw.credentialRef : undefined;
    const putRes = await this.vault.putSecret(secret, {
      ...(label ? { label } : {}),
      ...(requestedRef ? { credentialRef: requestedRef } : {}),
    });
    const credentialRef =
      typeof putRes === 'string'
        ? putRes
        : putRes && typeof putRes === 'object' && typeof (putRes as Record<string, unknown>).credentialRef === 'string'
          ? ((putRes as Record<string, unknown>).credentialRef as string)
          : undefined;
    if (!credentialRef) {
      throw new PigException('PIG_INTERNAL', 'Vault.putSecret 未返回有效的 credentialRef', { retryable: false });
    }
    const cleanInput: Record<string, unknown> = { ...raw, credentialRef };
    delete cleanInput.apiKey;
    delete cleanInput.secret;
    const added = this.addProvider(cleanInput as ProviderConfig);
    const sanitized = this.listProviders().find((p) => p.providerId === added.providerId);
    return sanitized ?? { ...added, hasCredential: Boolean(credentialRef) };
  }

  removeProvider(providerId: string): boolean {
    this.circuits.delete(providerId);
    this.health.delete(providerId);
    const existed = this.configs.delete(providerId);
    if (existed) this.emitEvent('provider.removed', { providerId });
    return existed;
  }

  listProviders(): Array<NormalizedProviderConfig & { hasCredential: boolean }> {
    const out: Array<NormalizedProviderConfig & { hasCredential: boolean }> = [];
    for (const cfg of this.configs.values()) {
      const copy = this.cloneConfig(cfg);
      if (copy.headers) {
        const redactedHeaders: Record<string, string> = {};
        for (const [k, v] of Object.entries(copy.headers)) {
          redactedHeaders[k] = isSensitiveHeader(k) ? '[REDACTED]' : v;
        }
        copy.headers = redactedHeaders;
      }
      out.push({ ...copy, hasCredential: Boolean(copy.credentialRef) });
    }
    return out;
  }

  updateHealth(providerId: string, ok: boolean, reason?: string): void {
    const entry: HealthEntry = { ok };
    if (reason !== undefined) entry.reason = redactText(reason, collectHeaderSecrets(this.configs.get(providerId)?.headers));
    this.health.set(providerId, entry);
    if (ok) {
      this.circuits.delete(providerId);
    }
    this.emitEvent('provider.health', { providerId, ok });
  }

  resolveDeployment(cfg: { baseUrl: string; deployment?: Deployment; isOwnedEndpoint?: boolean }): {
    deployment: Deployment;
    isOwnedNode: boolean;
    origin: string;
  } {
    return resolveDeploymentInfo(cfg);
  }

  async listTargets(): Promise<ProviderTarget[]> {
    const targets: ProviderTarget[] = [];
    for (const cfg of this.configs.values()) {
      if (cfg.enabled === false) continue;
      const info = resolveDeploymentInfo(cfg);
      const models = this.modelsForList(cfg);
      const now = Date.now();
      const circuit = this.circuits.get(cfg.providerId);
      const circuitOpen = Boolean(circuit && circuit.until > now);
      const health = this.health.get(cfg.providerId);
      const available = !circuitOpen && health?.ok !== false;
      let reason: string | undefined;
      if (circuitOpen) reason = circuit?.reason ? `circuit_open: ${circuit.reason}` : 'circuit_open';
      else if (health && !health.ok) reason = health.reason ?? 'unhealthy';

      for (const m of models) {
        const t: ProviderTarget = {
          providerId: cfg.providerId,
          modelId: m.id,
          deployment: info.deployment,
          origin: info.origin,
          contextWindowTokens: m.contextWindowTokens,
          available,
          isOwnedNode: info.isOwnedNode,
        };
        if (reason !== undefined) t.reason = reason;
        targets.push(t);
      }
    }
    return targets;
  }

  async resolveTarget(
    opts: { providerId?: string; modelId?: string; dataFlow?: DataFlowClass; preferOwned?: boolean } = {},
  ): Promise<ProviderTarget> {
    const candidates = this.collectCandidates(opts);
    return candidates[0]!.target;
  }

  async probeProvider(providerId: string, timeoutMs?: number): Promise<ProviderProbeResult> {
    const cfg = this.configs.get(providerId);
    if (!cfg) return { ok: false, reason: 'provider_not_found' };

    const timeout = timeoutMs ?? Math.min(cfg.timeoutMs || 5000, 10_000);
    const headerSecrets = collectHeaderSecrets(cfg.headers);
    const secrets = [...headerSecrets];
    let apiKey: string | undefined;
    try {
      const cred = await this.resolveCredential(cfg);
      apiKey = cred.apiKey;
      secrets.push(...cred.secretStrings);
    } catch {
      // Probe still runs without auth to test reachability.
    }

    const base = cfg.baseUrl.replace(/\/+$/, '');
    const urls: string[] = [];
    if (cfg.type === 'anthropic') {
      urls.push(base.endsWith('/v1') ? `${base}/models` : `${base}/v1/models`);
    } else {
      if (base.endsWith('/models')) urls.push(base);
      else {
        urls.push(`${base}/models`);
        if (!base.endsWith('/v1')) urls.push(`${base}/v1/models`);
      }
    }

    const headers: Record<string, string> = { ...(cfg.headers ?? {}) };
    if (cfg.type === 'anthropic') {
      headers['anthropic-version'] = headers['anthropic-version'] ?? '2023-06-01';
      if (apiKey) headers['x-api-key'] = apiKey;
    } else if (apiKey && !headers.Authorization) {
      headers.Authorization = `Bearer ${apiKey}`;
    }

    for (const url of urls) {
      try {
        const res = await this.fetchFn(url, {
          method: 'GET',
          headers,
          signal: AbortSignal.timeout(timeout),
        });
        if (res.status === 401 || res.status === 403) {
          this.health.set(providerId, { ok: true, authWarning: true });
          return { ok: true, reason: 'endpoint_reachable_auth_issue', authWarning: true };
        }
        if (res.ok) {
          this.health.set(providerId, { ok: true });
          this.circuits.delete(providerId);
          return { ok: true };
        }
        if (res.status === 404 && urls.length > 1 && url === urls[0]) {
          continue;
        }
        const reason = `HTTP ${res.status}`;
        this.health.set(providerId, { ok: false, reason });
        return { ok: false, reason: redactText(reason, secrets) };
      } catch (err) {
        const reason = redactText(this.errorText(err), secrets);
        if (url === urls[urls.length - 1]) {
          this.health.set(providerId, { ok: false, reason });
          return { ok: false, reason };
        }
      }
    }
    return { ok: false, reason: 'unreachable' };
  }

  async complete(req: CompleteRequest): Promise<CompleteResponse> {
    if (req?.signal?.aborted) throw this.cancelledError();
    const candidates = this.collectCandidates({
      ...(req.providerId !== undefined ? { providerId: req.providerId } : {}),
      ...(req.modelId !== undefined ? { modelId: req.modelId } : {}),
      ...(req.dataFlow !== undefined ? { dataFlow: req.dataFlow } : {}),
      ...(req.preferOwned !== undefined ? { preferOwned: req.preferOwned } : {}),
    });

    let lastCause: unknown;
    for (const { cfg, target } of candidates) {
      if (req.signal?.aborted) throw this.cancelledError();
      const secrets = collectHeaderSecrets(cfg.headers);
      let apiKey: string | undefined;
      try {
        const cred = await this.resolveCredential(cfg);
        apiKey = cred.apiKey;
        secrets.push(...cred.secretStrings);
      } catch (err) {
        this.markCircuitFailure(cfg.providerId, 'credential_resolve_failed');
        lastCause = err;
        continue;
      }

      const url = this.buildCompletionUrl(cfg);
      const headers = this.buildHeaders(cfg, apiKey, false);
      const body = this.buildRequestBody(cfg, target.modelId, req, false);
      const signal = this.combineSignal(req.timeoutMs ?? (this.defaultTimeoutMs !== DEFAULT_TIMEOUT_MS ? this.defaultTimeoutMs : cfg.timeoutMs), req.signal);

      let res: Response;
      try {
        res = await this.fetchFn(url, {
          method: 'POST',
          headers,
          body: JSON.stringify(body),
          signal,
        });
      } catch (err) {
        if (req.signal?.aborted) throw this.cancelledError();
        this.markCircuitFailure(cfg.providerId, redactText(this.errorText(err), secrets));
        lastCause = err;
        continue;
      }

      if (res.status === 429 || res.status >= 500) {
        const rawText = await this.safeBodyText(res);
        this.markCircuitFailure(cfg.providerId, `HTTP ${res.status}`);
        lastCause = new Error(`HTTP ${res.status}: ${redactText(rawText, secrets).slice(0, 120)}`);
        continue;
      }

      if (!res.ok) {
        const rawText = await this.safeBodyText(res);
        throw this.httpErrorException(res.status, rawText, secrets, cfg.providerId, target.modelId);
      }

      let data: any;
      try {
        data = await res.json();
      } catch (err) {
        this.markCircuitFailure(cfg.providerId, 'invalid_json_response');
        lastCause = err;
        continue;
      }

      this.recordSuccess(cfg.providerId);
      const content = this.extractOpenAIOrAnthropicText(cfg, data);
      const usage = this.extractUsage(data?.usage);
      const modelId = typeof data?.model === 'string' && data.model ? data.model : target.modelId;
      this.emitEvent('provider.completed', {
        providerId: cfg.providerId,
        modelId,
        deployment: target.deployment,
      });
      return {
        content,
        modelId,
        providerId: cfg.providerId,
        ...(usage ? { usage } : {}),
        deployment: target.deployment,
      };
    }

    throw makeModelUnavailableError(lastCause);
  }

  async *stream(req: CompleteRequest): AsyncGenerator<StreamChunk> {
    if (req?.signal?.aborted) throw this.cancelledError();
    const candidates = this.collectCandidates({
      ...(req.providerId !== undefined ? { providerId: req.providerId } : {}),
      ...(req.modelId !== undefined ? { modelId: req.modelId } : {}),
      ...(req.dataFlow !== undefined ? { dataFlow: req.dataFlow } : {}),
      ...(req.preferOwned !== undefined ? { preferOwned: req.preferOwned } : {}),
    });

    let lastCause: unknown;
    for (const { cfg, target } of candidates) {
      if (req.signal?.aborted) throw this.cancelledError();
      const secrets = collectHeaderSecrets(cfg.headers);
      let apiKey: string | undefined;
      try {
        const cred = await this.resolveCredential(cfg);
        apiKey = cred.apiKey;
        secrets.push(...cred.secretStrings);
      } catch (err) {
        this.markCircuitFailure(cfg.providerId, 'credential_resolve_failed');
        lastCause = err;
        continue;
      }

      const url = this.buildCompletionUrl(cfg);
      const headers = this.buildHeaders(cfg, apiKey, true);
      const body = this.buildRequestBody(cfg, target.modelId, req, true);
      const signal = this.combineSignal(req.timeoutMs ?? (this.defaultTimeoutMs !== DEFAULT_TIMEOUT_MS ? this.defaultTimeoutMs : cfg.timeoutMs), req.signal);

      let res: Response;
      try {
        res = await this.fetchFn(url, {
          method: 'POST',
          headers,
          body: JSON.stringify(body),
          signal,
        });
      } catch (err) {
        if (req.signal?.aborted) throw this.cancelledError();
        this.markCircuitFailure(cfg.providerId, redactText(this.errorText(err), secrets));
        lastCause = err;
        continue;
      }

      if (res.status === 429 || res.status >= 500) {
        const rawText = await this.safeBodyText(res);
        this.markCircuitFailure(cfg.providerId, `HTTP ${res.status}`);
        lastCause = new Error(`HTTP ${res.status}: ${redactText(rawText, secrets).slice(0, 120)}`);
        continue;
      }

      if (!res.ok || !res.body) {
        const rawText = res.body ? await this.safeBodyText(res) : '';
        if (res.ok && !res.body) {
          this.markCircuitFailure(cfg.providerId, 'empty_stream_body');
          continue;
        }
        throw this.httpErrorException(res.status, rawText, secrets, cfg.providerId, target.modelId);
      }

      this.recordSuccess(cfg.providerId);
      let doneEmitted = false;
      let modelId = target.modelId;
      let lastUsage: Record<string, number> | undefined;
      const emitDone = (): StreamChunk => {
        doneEmitted = true;
        return {
          delta: '',
          done: true,
          modelId,
          ...(lastUsage ? { usage: lastUsage } : {}),
        };
      };

      const handleDataPayload = (payload: string): StreamChunk[] => {
        const trimmed = payload.trim();
        if (!trimmed) return [];
        if (trimmed === '[DONE]') {
          return doneEmitted ? [] : [emitDone()];
        }
        let json: any;
        try {
          json = JSON.parse(trimmed);
        } catch {
          return [];
        }
        if (json?.model && typeof json.model === 'string') modelId = json.model;
        const usage = this.extractUsage(json?.usage);
        if (usage) lastUsage = usage;

        if (cfg.type === 'anthropic') {
          if (json?.type === 'content_block_delta' && typeof json?.delta?.text === 'string' && json.delta.text) {
            return [{ delta: json.delta.text }];
          }
          if (json?.type === 'message_stop' && !doneEmitted) {
            return [emitDone()];
          }
          return [];
        }

        const deltaContent = json?.choices?.[0]?.delta?.content;
        const out: StreamChunk[] = [];
        if (typeof deltaContent === 'string' && deltaContent.length > 0) {
          out.push({ delta: deltaContent });
        }
        return out;
      };

      const decoder = new TextDecoder();
      let buffer = '';
      const reader = res.body.getReader();

      try {
        while (true) {
          if (req.signal?.aborted) throw this.cancelledError();
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });

          const blocks = buffer.split(/\r?\n\r?\n/);
          buffer = blocks.pop() ?? '';
          for (const block of blocks) {
            const dataPayload = this.extractSseData(block);
            if (dataPayload === null) continue;
            const chunks = handleDataPayload(dataPayload);
            for (const chunk of chunks) {
              yield chunk;
              if (chunk.done) {
                try { await reader.cancel(); } catch { /* ignore */ }
                return;
              }
            }
          }
        }

        buffer += decoder.decode();
        if (buffer.trim()) {
          for (const block of buffer.split(/\r?\n\r?\n/)) {
            const dataPayload = this.extractSseData(block);
            if (dataPayload === null) continue;
            const chunks = handleDataPayload(dataPayload);
            for (const chunk of chunks) {
              yield chunk;
              if (chunk.done) return;
            }
          }
        }
      } catch (err) {
        if (req.signal?.aborted || (err instanceof PigException && err.code === 'PIG_CANCELLED')) {
          throw this.cancelledError();
        }
        throw new PigException('PIG_UPSTREAM_ERROR', `模型流式响应中断: ${redactText(this.errorText(err), secrets)}`, {
          retryable: true,
        });
      } finally {
        try { reader.releaseLock(); } catch { /* ignore */ }
      }

      if (!doneEmitted) {
        yield {
          delta: '',
          done: true,
          modelId,
          ...(lastUsage ? { usage: lastUsage } : {}),
        };
      }
      this.emitEvent('provider.streamCompleted', { providerId: cfg.providerId, modelId, deployment: target.deployment });
      return;
    }

    throw makeModelUnavailableError(lastCause);
  }

  // ---------------------------------------------------------------------------
  // Internal helpers
  // ---------------------------------------------------------------------------

  private cloneConfig(cfg: NormalizedProviderConfig): NormalizedProviderConfig {
    return {
      ...cfg,
      models: cfg.models.map((m) => ({ ...m })),
      ...(cfg.headers ? { headers: { ...cfg.headers } } : {}),
    };
  }

  private modelsForList(cfg: NormalizedProviderConfig): Array<{ id: string; contextWindowTokens: number }> {
    if (cfg.models.length > 0) {
      const sorted = [...cfg.models];
      if (cfg.defaultModel) {
        sorted.sort((a, b) => (a.id === cfg.defaultModel ? -1 : b.id === cfg.defaultModel ? 1 : 0));
      }
      return sorted;
    }
    if (cfg.defaultModel) {
      return [{ id: cfg.defaultModel, contextWindowTokens: DEFAULT_CONTEXT_WINDOW_TOKENS }];
    }
    return [];
  }

  private collectCandidates(opts: {
    providerId?: string;
    modelId?: string;
    dataFlow?: DataFlowClass;
    preferOwned?: boolean;
  }): CandidateInfo[] {
    const base: CandidateInfo[] = [];
    const now = Date.now();

    for (const cfg of this.configs.values()) {
      if (cfg.enabled === false) continue;
      if (opts.providerId !== undefined && cfg.providerId !== opts.providerId) continue;

      let modelId: string | undefined;
      let contextWindowTokens = DEFAULT_CONTEXT_WINDOW_TOKENS;
      if (opts.modelId !== undefined) {
        const found = cfg.models.find((m) => m.id === opts.modelId);
        if (found) {
          modelId = found.id;
          contextWindowTokens = found.contextWindowTokens;
        } else if (cfg.defaultModel === opts.modelId || cfg.models.length === 0 || opts.providerId !== undefined) {
          modelId = opts.modelId;
          contextWindowTokens = cfg.defaultModel === opts.modelId ? (cfg.models[0]?.contextWindowTokens ?? DEFAULT_CONTEXT_WINDOW_TOKENS) : DEFAULT_CONTEXT_WINDOW_TOKENS;
        } else {
          continue;
        }
      } else {
        const first = cfg.defaultModel
          ? cfg.models.find((m) => m.id === cfg.defaultModel) ?? cfg.models[0]
          : cfg.models[0];
        modelId = cfg.defaultModel ?? first?.id;
        contextWindowTokens = first?.contextWindowTokens ?? DEFAULT_CONTEXT_WINDOW_TOKENS;
      }

      if (!modelId) continue;
      const info = resolveDeploymentInfo(cfg);
      const circuit = this.circuits.get(cfg.providerId);
      const circuitOpen = Boolean(circuit && circuit.until > now);
      const health = this.health.get(cfg.providerId);
      const available = !circuitOpen && health?.ok !== false;
      const reason = circuitOpen
        ? 'circuit_open'
        : health && !health.ok
          ? health.reason ?? 'unhealthy'
          : undefined;

      const target: ProviderTarget = {
        providerId: cfg.providerId,
        modelId,
        deployment: info.deployment,
        origin: info.origin,
        contextWindowTokens,
        available,
        isOwnedNode: info.isOwnedNode,
      };
      if (reason !== undefined) target.reason = reason;
      base.push({ target, cfg });
    }

    if (base.length === 0) {
      throw makeModelUnavailableError();
    }

    const dataFlowAllowed = base.filter(({ target, cfg }) =>
      isDataFlowAllowed(opts.dataFlow, {
        deployment: target.deployment,
        isOwnedNode: target.isOwnedNode,
        origin: target.origin,
        baseUrl: cfg.baseUrl,
        providerId: target.providerId,
      }),
    );

    if (dataFlowAllowed.length === 0) {
      throw new PigException(
        'PIG_FORBIDDEN',
        'DataFlow 策略不允许将数据发往外部云端或非自有受信节点（owned_nodes_only / dataFlow gate）',
        { retryable: false },
      );
    }

    const healthy = dataFlowAllowed.filter(({ target }) => target.available);
    if (healthy.length === 0) {
      throw new PigException('PIG_CAPABILITY_UNAVAILABLE', MODEL_UNAVAILABLE_MESSAGE, {
        retryable: true,
        details: { reason: 'no_available_model_provider' },
      });
    }

    if (opts.preferOwned ?? this.preferOwnedDefault) {
      healthy.sort((a, b) => Number(b.target.isOwnedNode) - Number(a.target.isOwnedNode));
    }
    return healthy;
  }

  private markCircuitFailure(providerId: string, reason?: string): void {
    const safeReason = reason ? redactText(reason, collectHeaderSecrets(this.configs.get(providerId)?.headers)).slice(0, 200) : 'upstream_failure';
    this.circuits.set(providerId, {
      until: Date.now() + this.circuitCooldownMs,
      reason: safeReason,
    });
  }

  private recordSuccess(providerId: string): void {
    this.circuits.delete(providerId);
    this.health.set(providerId, { ok: true });
  }

  private async resolveCredential(cfg: NormalizedProviderConfig): Promise<{ apiKey?: string; secretStrings: string[] }> {
    if (!cfg.credentialRef || !this.vault) return { secretStrings: [] };
    const getter = this.vault.getSecret ?? this.vault.resolveSecret;
    if (typeof getter !== 'function') return { secretStrings: [] };
    const secret = await getter.call(this.vault, cfg.credentialRef);
    const secretStrings = collectSecretStrings(secret);
    if (typeof secret === 'string') {
      return secret ? { apiKey: secret, secretStrings } : { secretStrings };
    }
    if (secret && typeof secret === 'object') {
      const rec = secret as Record<string, unknown>;
      const candidate = rec.apiKey ?? rec.token ?? rec.password;
      if (typeof candidate === 'string' && candidate) {
        return { apiKey: candidate, secretStrings };
      }
    }
    return { secretStrings };
  }

  private buildCompletionUrl(cfg: NormalizedProviderConfig): string {
    const base = cfg.baseUrl.replace(/\/+$/, '');
    if (cfg.type === 'anthropic') {
      if (base.endsWith('/messages')) return base;
      if (base.endsWith('/v1')) return `${base}/messages`;
      return `${base}/v1/messages`;
    }
    if (base.endsWith('/chat/completions')) return base;
    if (base.endsWith('/v1')) return `${base}/chat/completions`;
    return `${base}/v1/chat/completions`;
  }

  private buildHeaders(cfg: NormalizedProviderConfig, apiKey: string | undefined, _isStream: boolean): Record<string, string> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      ...(cfg.headers ?? {}),
    };
    if (cfg.type === 'anthropic') {
      headers['anthropic-version'] = headers['anthropic-version'] ?? '2023-06-01';
      if (apiKey) headers['x-api-key'] = apiKey;
    } else if (apiKey) {
      headers.Authorization = `Bearer ${apiKey}`;
    }
    return headers;
  }

  private buildRequestBody(
    cfg: NormalizedProviderConfig,
    modelId: string,
    req: CompleteRequest,
    isStream: boolean,
  ): Record<string, unknown> {
    if (cfg.type === 'anthropic') {
      const systemParts = req.messages.filter((m) => m.role === 'system').map((m) => m.content);
      const messages = req.messages
        .filter((m) => m.role !== 'system')
        .map((m) => ({ role: m.role === 'assistant' ? 'assistant' : 'user', content: m.content }));
      const body: Record<string, unknown> = {
        model: modelId,
        messages,
        max_tokens: req.maxTokens ?? 1024,
        stream: isStream,
      };
      if (systemParts.length > 0) body.system = systemParts.join('\n\n');
      if (req.temperature !== undefined) body.temperature = req.temperature;
      return body;
    }

    const body: Record<string, unknown> = {
      model: modelId,
      messages: req.messages,
      stream: isStream,
    };
    if (req.temperature !== undefined) body.temperature = req.temperature;
    if (req.maxTokens !== undefined) body.max_tokens = req.maxTokens;
    if (req.responseFormat !== undefined) body.response_format = req.responseFormat;
    return body;
  }

  private extractOpenAIOrAnthropicText(cfg: NormalizedProviderConfig, data: any): string {
    if (cfg.type === 'anthropic') {
      if (Array.isArray(data?.content)) {
        return data.content
          .filter((b: any) => b && typeof b.text === 'string')
          .map((b: any) => b.text)
          .join('');
      }
      return typeof data?.completion === 'string' ? data.completion : '';
    }
    const content = data?.choices?.[0]?.message?.content;
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) {
      return content
        .map((part: any) => (typeof part === 'string' ? part : typeof part?.text === 'string' ? part.text : ''))
        .join('');
    }
    if (typeof data?.choices?.[0]?.text === 'string') return data.choices[0].text;
    return '';
  }

  private extractUsage(usage: unknown): Record<string, number> | undefined {
    if (!usage || typeof usage !== 'object') return undefined;
    const out: Record<string, number> = {};
    for (const [k, v] of Object.entries(usage as Record<string, unknown>)) {
      if (typeof v === 'number' && Number.isFinite(v)) out[k] = v;
    }
    return Object.keys(out).length > 0 ? out : undefined;
  }

  private extractSseData(block: string): string | null {
    const lines = block.split(/\r?\n/);
    const dataLines: string[] = [];
    for (const line of lines) {
      if (line.startsWith('data:')) {
        dataLines.push(line.slice(5).replace(/^ /, ''));
      }
    }
    if (dataLines.length === 0) return null;
    return dataLines.join('\n');
  }

  private combineSignal(timeoutMs: number, external?: AbortSignal): AbortSignal {
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    if (!external) return timeoutSignal;
    return AbortSignal.any([timeoutSignal, external]);
  }

  private cancelledError(): PigException {
    return new PigException('PIG_CANCELLED', '模型请求已被外部信号取消', { retryable: false });
  }

  private httpErrorException(
    status: number,
    rawBody: string,
    secrets: string[],
    providerId: string,
    modelId: string,
  ): PigException {
    const cleanBody = redactText(rawBody, secrets).replace(/\s+/g, ' ').trim().slice(0, 200);
    const prefix =
      status === 401 || status === 403
        ? `上游模型服务认证失败（HTTP ${status}）`
        : status === 400
          ? `上游模型服务参数错误（HTTP ${status}）`
          : `上游模型服务返回错误（HTTP ${status}）`;
    const message = cleanBody ? `${prefix}: ${cleanBody}` : prefix;
    return new PigException('PIG_UPSTREAM_ERROR', message, {
      retryable: false,
      details: { providerId, modelId, status },
    });
  }

  private async safeBodyText(res: Response): Promise<string> {
    try {
      return await res.text();
    } catch {
      return '';
    }
  }

  private errorText(err: unknown): string {
    if (err instanceof Error) return err.message || err.name;
    if (typeof err === 'string') return err;
    return 'request_failed';
  }

  private emitEvent(type: string, payload: Record<string, unknown>): void {
    try {
      if (this.events && typeof this.events.publish === 'function') {
        void Promise.resolve(this.events.publish(type, payload)).catch(() => {});
      } else if (this.events && typeof this.events.emit === 'function') {
        this.events.emit(type, payload);
      }
    } catch {
      // Event reporting is best-effort and never blocks requests.
    }
  }
}
