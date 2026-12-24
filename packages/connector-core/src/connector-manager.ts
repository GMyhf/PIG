import { ConnectorContractSpecSchema, type ConnectorContractSpec, type ConnectorModule, type ConnectorResult } from './types.js';
import { computePermissionsDigest } from './utils.js';
import type { TierPConnectorHost } from './tier-p-host.js';

const CONNECTOR_MIGRATIONS = [
  {
    version: 7200,
    name: 'connector_core_connectors',
    sql: `CREATE TABLE IF NOT EXISTS connectors (
      connector_id TEXT PRIMARY KEY,
      manifest_json TEXT,
      status TEXT,
      source_tier TEXT,
      version TEXT,
      entry_path TEXT,
      installed_at TEXT
    );`,
  },
];

export interface ConnectorManagerOptions {
  db?: any;
  policy?: any;
  vault?: any;
  gateway?: any;
  events?: any;
  nodeId?: string;
  connectorsDir?: string;
  registerCapability?: (capabilityId: string, handler: (input: any, ctx?: any) => Promise<ConnectorResult>) => void;
}

export class ConnectorManager {
  readonly opts: ConnectorManagerOptions;
  private modules = new Map<string, ConnectorModule>();
  private externalHosts = new Map<string, TierPConnectorHost>();
  private specsOnly = new Map<string, ConnectorContractSpec>();
  private rateBuckets = new Map<string, number[]>();

  constructor(opts: ConnectorManagerOptions = {}) {
    this.opts = opts;
    if (opts.db) {
      try {
        if (typeof opts.db.migrate === 'function') {
          opts.db.migrate(CONNECTOR_MIGRATIONS);
        } else {
          const raw = opts.db.raw ?? opts.db;
          raw.exec(CONNECTOR_MIGRATIONS[0].sql);
        }
      } catch {
        // If a shared schema_migrations version collision occurs, create table idempotently.
        try {
          const raw = opts.db.raw ?? opts.db;
          raw.exec(CONNECTOR_MIGRATIONS[0].sql);
        } catch {
          // ignore if db not sqlite-like
        }
      }
    }
  }

  registerBuiltinConnector(mod: ConnectorModule): void {
    const parsed = ConnectorContractSpecSchema.parse(mod.spec);
    const spec: ConnectorContractSpec = {
      ...parsed,
      permissionsDigest: parsed.permissionsDigest ?? computePermissionsDigest(parsed),
    } as ConnectorContractSpec;
    this.modules.set(spec.connectorId, { ...mod, spec });

    for (const op of spec.operations) {
      const capabilityId = `connector.${spec.connectorId}.${op.opId}`;
      const handler = (input: any, ctx?: any) => this.executeOp(spec.connectorId, op.opId, input, ctx);
      try {
        if (this.opts.registerCapability) {
          this.opts.registerCapability(capabilityId, handler);
        } else if (this.opts.gateway && typeof this.opts.gateway.registerCapability === 'function') {
          this.opts.gateway.registerCapability(capabilityId, handler, {
            connectorId: spec.connectorId,
            opId: op.opId,
            riskClass: op.riskClass,
          });
        }
      } catch {
        // Gateway registration is optional and must not break local module registration.
      }
    }

    if (this.opts.db) {
      try {
        const raw = this.opts.db.raw ?? this.opts.db;
        raw
          .prepare(
            `INSERT INTO connectors (connector_id, manifest_json, status, source_tier, version, entry_path, installed_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(connector_id) DO UPDATE SET manifest_json=excluded.manifest_json, status=excluded.status, installed_at=excluded.installed_at`,
          )
          .run(
            spec.connectorId,
            JSON.stringify(spec),
            'active',
            (spec as any).trustTier ?? 'Official',
            (spec as any).version ?? '1.0.0',
            `builtin:${spec.connectorId}`,
            new Date().toISOString(),
          );
      } catch {
        // Best-effort persistence.
      }
    }

    try {
      if (this.opts.events && typeof this.opts.events.publish === 'function') {
        this.opts.events.publish({
          type: 'pig.connector.registered',
          source: this.opts.nodeId ?? 'local',
          data: { connectorId: spec.connectorId, ops: spec.operations.map((o) => o.opId) },
        });
      }
    } catch {
      // ignore event bus errors
    }
  }

  registerConnectorModule(mod: ConnectorModule): void {
    this.registerBuiltinConnector(mod);
  }

  registerTierPConnector(spec: ConnectorContractSpec, host: TierPConnectorHost): void {
    this.externalHosts.set(spec.connectorId, host);
    this.registerBuiltinConnector({
      spec: { ...spec, sandboxTier: 'P' },
      execute: (ctx, opId, input) => host.execute(opId, input, ctx),
    });
  }

  listConnectors(): ConnectorContractSpec[] {
    const out: ConnectorContractSpec[] = [];
    const seen = new Set<string>();
    for (const m of this.modules.values()) {
      seen.add(m.spec.connectorId);
      out.push(m.spec);
    }
    for (const s of this.specsOnly.values()) {
      if (!seen.has(s.connectorId)) out.push(s);
    }
    if (this.opts.db) {
      try {
        const raw = this.opts.db.raw ?? this.opts.db;
        const rows = raw.prepare('SELECT manifest_json FROM connectors').all() as Array<{ manifest_json: string }>;
        for (const r of rows) {
          try {
            const s = JSON.parse(r.manifest_json);
            if (s?.connectorId && !seen.has(s.connectorId)) {
              seen.add(s.connectorId);
              out.push(s);
            }
          } catch {
            // ignore malformed row
          }
        }
      } catch {
        // ignore
      }
    }
    return out;
  }

  getSpec(connectorId: string): ConnectorContractSpec | undefined {
    const m = this.modules.get(connectorId);
    if (m) return m.spec;
    if (this.specsOnly.has(connectorId)) return this.specsOnly.get(connectorId);
    if (this.opts.db) {
      try {
        const raw = this.opts.db.raw ?? this.opts.db;
        const row = raw.prepare('SELECT manifest_json FROM connectors WHERE connector_id = ?').get(connectorId) as
          | { manifest_json: string }
          | undefined;
        if (row?.manifest_json) return JSON.parse(row.manifest_json);
      } catch {
        // ignore
      }
    }
    return undefined;
  }

  getModule(connectorId: string): ConnectorModule | undefined {
    return this.modules.get(connectorId);
  }

  private checkRateLimit(connectorId: string, op: { opId: string; rateLimit?: any }): { limited: boolean; retryAfterMs?: number } {
    const rl = op.rateLimit;
    if (!rl || typeof rl !== 'object') return { limited: false };
    const limit = Number(rl.limit ?? rl.maxRequests ?? rl.requests ?? rl.maxPerWindow ?? 0);
    const windowMs = Number(rl.windowMs ?? rl.window ?? 0);
    if (!Number.isFinite(limit) || limit <= 0 || !Number.isFinite(windowMs) || windowMs <= 0) {
      return { limited: false };
    }
    const key = `${connectorId}:${op.opId}`;
    const now = Date.now();
    const arr = (this.rateBuckets.get(key) ?? []).filter((ts) => now - ts < windowMs);
    if (arr.length >= limit) {
      const oldest = arr[0] ?? now;
      return { limited: true, retryAfterMs: Math.max(1, windowMs - (now - oldest)) };
    }
    arr.push(now);
    this.rateBuckets.set(key, arr);
    return { limited: false };
  }

  async executeOp(
    connectorId: string,
    opId: string,
    input: any,
    ctx?: {
      signal?: AbortSignal;
      caller?: unknown;
      principalToken?: string;
      permitTicket?: string;
      taskId?: string;
      [key: string]: unknown;
    },
  ): Promise<ConnectorResult> {
    const mod = this.modules.get(connectorId);
    if (!mod) {
      return {
        ok: false,
        error: { code: 'CONNECTOR_NOT_FOUND', retryable: false, messageSafe: `连接器未注册: ${connectorId}` },
      };
    }
    const op = mod.spec.operations.find((o) => o.opId === opId);
    if (!op) {
      return {
        ok: false,
        error: { code: 'OP_NOT_FOUND', retryable: false, messageSafe: `连接器操作不存在: ${connectorId}.${opId}` },
      };
    }

    if (this.opts.policy && typeof this.opts.policy.authorize === 'function') {
      const action = `connector.${connectorId}.${opId}`;
      try {
        const res = await this.opts.policy.authorize({
          principal: {
            type: 'principal',
            id: ctx?.principalToken ?? (typeof ctx?.caller === 'string' ? ctx.caller : undefined) ?? 'local',
          },
          action,
          resource: `connector:${connectorId}/${opId}`,
          riskClass: op.riskClass,
          params: input,
          permitTicket: ctx?.permitTicket,
          requiredPermissions: op.requiredPermissions,
          context: {
            taskId: ctx?.taskId,
            connectorId,
            opId,
            sandboxTier: mod.spec.sandboxTier,
          },
        });
        const decision: string | undefined =
          res === false
            ? 'forbid'
            : res === true
              ? 'policy_allow'
              : typeof res === 'string'
                ? res
                : typeof res?.decision === 'string'
                  ? res.decision
                  : res?.effect === 'deny' || res?.allowed === false
                    ? 'forbid'
                    : res?.allowed === true
                      ? 'policy_allow'
                      : undefined;

        if (decision === 'forbid' || decision === 'deny' || decision === 'reject') {
          return {
            ok: false,
            error: { code: 'FORBIDDEN', retryable: false, messageSafe: '权限策略拒绝' },
          };
        }
        if (decision === 'require_approval' || decision === 'approval_required') {
          if (!ctx?.permitTicket) {
            return {
              ok: false,
              error: { code: 'AUTH_REQUIRED', retryable: false, messageSafe: '操作需要用户授权' },
            };
          }
          if (typeof this.opts.policy.consumePermit === 'function') {
            try {
              const consumed = await this.opts.policy.consumePermit(ctx.permitTicket, {
                action,
                params: input,
              });
              if (consumed && consumed.ok === false) {
                return {
                  ok: false,
                  error: { code: 'AUTH_REQUIRED', retryable: false, messageSafe: '授权执行票无效或已核销' },
                };
              }
            } catch {
              return {
                ok: false,
                error: { code: 'AUTH_REQUIRED', retryable: false, messageSafe: '授权执行票核销失败' },
              };
            }
          }
        }
      } catch (err) {
        return {
          ok: false,
          error: { code: 'FORBIDDEN', retryable: false, messageSafe: '权限策略检查异常，已默认拒绝' },
        };
      }
    }

    const rl = this.checkRateLimit(connectorId, op);
    if (rl.limited) {
      return {
        ok: false,
        error: {
          code: 'RATE_LIMITED',
          retryable: true,
          retryAfterMs: rl.retryAfterMs,
          messageSafe: '触发操作速率限制，请稍后重试',
        },
      };
    }

    try {
      const execCtx = { ...(ctx ?? {}), vault: (ctx as any)?.vault ?? this.opts.vault };
      const result = await mod.execute(execCtx, opId, input);
      if (result && typeof result === 'object' && typeof (result as any).ok === 'boolean') {
        if ((result as any).ok === true) {
          const r = result as Extract<ConnectorResult, { ok: true }>;
          return {
            ...r,
            meta: { untrustedContent: true, ...(r.meta ?? {}) },
          };
        }
        return result as ConnectorResult;
      }
      return {
        ok: true,
        output: result,
        meta: { untrustedContent: true, fetchedAt: new Date().toISOString() },
      };
    } catch (err: any) {
      const codeCandidate = typeof err?.code === 'string' ? err.code : undefined;
      const taxonomy = codeCandidate ? mod.spec.errorTaxonomy?.[codeCandidate] : undefined;
      const isSchemaLike =
        codeCandidate === 'UPSTREAM_CHANGED' ||
        codeCandidate === 'PIG_SCHEMA_MISMATCH' ||
        err?.name === 'ZodError' ||
        err?.name === 'SyntaxError';
      const code = codeCandidate
        ? codeCandidate
        : isSchemaLike
          ? 'UPSTREAM_CHANGED'
          : 'UPSTREAM_ERROR';
      const retryable = taxonomy
        ? taxonomy.retryable
        : typeof err?.retryable === 'boolean'
          ? err.retryable
          : !isSchemaLike;
      const retryAfterMs = typeof err?.retryAfterMs === 'number' ? err.retryAfterMs : undefined;
      return {
        ok: false,
        error: {
          code: code === 'PIG_SCHEMA_MISMATCH' ? 'UPSTREAM_CHANGED' : code,
          retryable,
          ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
          messageSafe:
            typeof err?.messageSafe === 'string' && err.messageSafe
              ? err.messageSafe
              : isSchemaLike
                ? '上游返回格式与契约不符'
                : '上游连接器执行失败',
        },
      };
    }
  }

  async close(): Promise<void> {
    for (const host of this.externalHosts.values()) {
      try {
        await host.close();
      } catch {
        // ignore
      }
    }
    this.externalHosts.clear();
  }
}
