/**
 * 本机 JSON + SSE HTTP/1.1 API 服务（node:http），CORS 开放本机调试，统一 PigError 映射。
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { PigException, toPigException } from '@pig/contract';
import { makeFloatingRef, createSyncHttpHandler } from '@pig/data-core';
import { verifySignedHeaders } from './node-transport-auth.js';
import type { NodeRuntime } from './node-runtime.js';
import { McpServerBridge } from '@pig/adapter-mcp';
import { A2AJsonRpcAdapter } from '@pig/adapter-a2a';
import { AgUiStreamMapper } from '@pig/adapter-ag-ui';
import { handleUiHttpRequest } from './ui-api.js';
import { handleEcosystemHttpRequest, isLoopbackRequest, requiredScopeForRequest, requiredScopeForCapability } from './ecosystem-api.js';

const STATUS_BY_CODE: Record<string, number> = {
  PIG_INVALID_ARGUMENT: 400,
  PIG_SCHEMA_MISMATCH: 400,
  PIG_UNAUTHENTICATED: 401,
  PIG_FORBIDDEN: 403,
  PIG_NOT_FOUND: 404,
  PIG_LEASE_LOST: 409,
  PIG_CONFLICT: 409,
  PIG_PRECONDITION_FAILED: 409,
  PIG_RATE_LIMITED: 429,
  PIG_TIMEOUT: 504,
  PIG_CAPABILITY_UNAVAILABLE: 503,
  PIG_ENERGY_CONSTRAINT: 503,
  PIG_PLATFORM_UNSUPPORTED: 501,
};

function statusForCode(code: string): number {
  return STATUS_BY_CODE[code] ?? 500;
}

function sendJson(res: http.ServerResponse, status: number, payload: unknown): void {
  if (res.writableEnded) return;
  res.statusCode = status;
  res.setHeader('content-type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(payload));
}

async function readRawBody(req: http.IncomingMessage): Promise<string> {
  if ((req as any)._prefetchedRawBody !== undefined) return String((req as any)._prefetchedRawBody);
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.from(chunk as Uint8Array);
    total += buf.length;
    if (total > 64 * 1024 * 1024) {
      throw new PigException('PIG_INVALID_ARGUMENT', 'Request body exceeds 64 MiB limit');
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function readJsonBody(req: http.IncomingMessage): Promise<Record<string, any>> {
  const raw = (await readRawBody(req)).trim();
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    if (parsed === null || typeof parsed !== 'object') return { value: parsed };
    return parsed as Record<string, any>;
  } catch {
    throw new PigException('PIG_INVALID_ARGUMENT', 'Request body is not valid JSON');
  }
}

function writeSseChunk(res: http.ServerResponse, chunk: any): void {
  if (res.writableEnded || res.destroyed) return;
  const seq = chunk?.chunkSeq ?? chunk?.seq;
  const lines: string[] = [];
  if (seq !== undefined && seq !== null) lines.push(`id: ${String(seq)}`);
  lines.push('event: pig.chunk');
  lines.push(`data: ${JSON.stringify(chunk)}`);
  res.write(lines.join('\n') + '\n\n');
}

export function createHttpApiServer(runtime: NodeRuntime): http.Server & { sseClients: Set<http.ServerResponse> } {
  const sseClients = new Set<http.ServerResponse>();

  const server = http.createServer(async (req, res) => {
    res.setHeader('access-control-allow-origin', '*');
    res.setHeader('access-control-allow-methods', 'GET,POST,OPTIONS');
    res.setHeader('access-control-allow-headers', 'content-type,authorization,last-event-id,x-pig-node,x-pig-ts,x-pig-nonce,x-pig-sig');

    if (req.method === 'OPTIONS') {
      res.statusCode = 204;
      res.end();
      return;
    }

    const method = req.method || 'GET';
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const pathname = url.pathname.replace(/\/+$/, '') || '/';

    try {
      // ---- 局域网移动设备权限门：非回环请求除健康检查/移动静态壳/配对确认外，必须持有有效 Bearer 设备令牌 ----
      const loopbackClient = isLoopbackRequest(req);
      if (!loopbackClient && pathname.startsWith('/v1/')) {
        const publicAllowed = pathname === '/v1/mobile/pair/confirm' || pathname === '/v1/mobile/pair/start';
        if (!publicAllowed) {
          const authHeader = String(req.headers.authorization || '');
          const token = authHeader.toLowerCase().startsWith('bearer ') ? authHeader.slice(7).trim() : '';
          const ma: any = (runtime as any).mobileAuth;
          const authInfo = ma ? ma.verifyToken(token) : { ok: false, reason: 'mobile_auth_unavailable' };
          if (!authInfo || !authInfo.ok) {
            sendJson(res, 401, {
              ok: false,
              error: { code: 'PIG_UNAUTHENTICATED', message: '局域网访问需要有效设备令牌：请在电脑控制台「设备/配对」获取 6 位 SAS 码完成配对' },
            });
            return;
          }
          let requiredScope = requiredScopeForRequest(method, pathname);
          if (pathname === '/v1/capabilities/invoke') {
            const rawCap = await readRawBody(req);
            (req as any)._prefetchedRawBody = rawCap;
            let capId = '';
            try { capId = String(JSON.parse(rawCap)?.capabilityId || ''); } catch { /* invalid json handled downstream */ }
            requiredScope = requiredScopeForCapability(capId);
          }
          if (!ma.hasScope(authInfo, requiredScope)) {
            sendJson(res, 403, {
              ok: false,
              error: { code: 'PIG_FORBIDDEN', message: `当前设备权限不足：需要权限作用域 ${requiredScope}`, details: { requiredScope, scopes: authInfo.scopes } },
            });
            return;
          }
          (req as any)._pigDeviceAuth = authInfo;
        }
      }

      // 新生态接口（插件市场、场景桥接、Core 可视化与配置、移动配对/设备管理、/mobile PWA 静态资源）
      if (await handleEcosystemHttpRequest(runtime, req, res, method, pathname, url)) return;

      const remoteAddr = String(req.socket?.remoteAddress || '');
      const isLoopback = remoteAddr === '127.0.0.1' || remoteAddr === '::1' || remoteAddr === '::ffff:127.0.0.1' || remoteAddr === '';
      const requirePeerSig = !isLoopback || Boolean((runtime.config as any).requireSignedRemote);

      // DataCore cross-device HTTP sync routes (Merkle manifest / version DAG / CAS blob / proposal push)
      if (pathname.startsWith('/v1/data/sync/')) {
        const rawSync = method === 'GET' ? '' : await readRawBody(req);
        const v = verifySignedHeaders((runtime as any).remote, req.headers, method, pathname, rawSync, { required: requirePeerSig });
        if (!v.ok) {
          throw new PigException('PIG_FORBIDDEN', `同步请求验签失败：${v.reason}`, { details: { reason: v.reason } });
        }
        let parsedBody: any = undefined;
        if (rawSync.trim()) {
          try { parsedBody = JSON.parse(rawSync); } catch { throw new PigException('PIG_INVALID_ARGUMENT', '同步请求 body 不是合法 JSON'); }
        }
        const syncHandler = createSyncHttpHandler(runtime.data);
        const out = await syncHandler({ method, url: req.url || pathname, body: parsedBody });
        sendJson(res, out.status, out.body);
        return;
      }

      // UI pages, embedded assets and UI bridge API (console, settings, floating pet)
      if (await handleUiHttpRequest(runtime, req, res, method, pathname, url, sseClients)) return;

      // Health heartbeat — deliberately zero-IO and non-blocking so child crashes never delay it.
      if (method === 'GET' && pathname === '/health') {
        sendJson(res, 200, {
          ok: true,
          nodeId: runtime.nodeId,
          status: 'ok',
          timestamp: new Date().toISOString(),
        });
        return;
      }

      // Capabilities
      if (method === 'GET' && pathname === '/v1/capabilities') {
        const nodeId = url.searchParams.get('nodeId') || undefined;
        sendJson(res, 200, { capabilities: runtime.capabilities.list(nodeId ? { nodeId } : undefined) });
        return;
      }
      if (method === 'POST' && pathname === '/v1/capabilities/invoke') {
        const rawInvoke = await readRawBody(req);
        const vSig = verifySignedHeaders((runtime as any).remote, req.headers, method, pathname, rawInvoke, { required: requirePeerSig });
        if (!vSig.ok) {
          throw new PigException('PIG_FORBIDDEN', `远程调用验签失败：${vSig.reason}`, { details: { reason: vSig.reason } });
        }
        const body = rawInvoke.trim() ? JSON.parse(rawInvoke) : {};
        if (!body.capabilityId || typeof body.capabilityId !== 'string') {
          throw new PigException('PIG_INVALID_ARGUMENT', 'capabilityId is required');
        }
        // 若请求经过可信节点私钥验签，强制使用认证出的节点身份作为 caller，防止远端伪造 caller 主体提权
        const devAuth = (req as any)._pigDeviceAuth;
        const authedCaller = vSig.nodeId
          ? { type: 'node', id: vSig.nodeId, principalType: 'node', principalId: vSig.nodeId, authenticatedNode: vSig.nodeId }
          : (devAuth
            ? { type: 'device', id: devAuth.deviceId, principalType: 'device', principalId: devAuth.deviceId, scopes: devAuth.scopes, deviceName: devAuth.name }
            : body.caller);
        const result = await runtime.gateway.invoke(body.capabilityId, body.input ?? {}, {
          targetNodeId: body.targetNodeId,
          caller: authedCaller,
          timeoutMs: body.timeoutMs,
          permitTicket: body.permitTicket,
          signal: undefined,
        });
        sendJson(res, 200, { ok: true, result: result ?? null });
        return;
      }

      // Memory
      if (method === 'POST' && pathname === '/v1/memory/propose') {
        const body = await readJsonBody(req);
        const candidate = {
          sourceKind: 'user_stated',
          subject: { type: 'user', id: 'user_local' },
          ...body,
        };
        const out = await runtime.memory.propose(candidate as any);
        sendJson(res, 200, out);
        return;
      }
      if (method === 'POST' && pathname === '/v1/memory/query') {
        const body = await readJsonBody(req);
        const out = await runtime.memory.query(body);
        sendJson(res, 200, out);
        return;
      }
      if (method === 'POST' && pathname === '/v1/memory/feedback') {
        const body = await readJsonBody(req);
        sendJson(res, 200, await runtime.memory.feedback(body as any));
        return;
      }
      if (method === 'POST' && pathname === '/v1/memory/graph') {
        const body = await readJsonBody(req);
        sendJson(res, 200, await Promise.resolve(runtime.memory.graphQuery(body as any)));
        return;
      }

      // Context
      if (method === 'POST' && pathname === '/v1/context/snapshot') {
        const body = await readJsonBody(req);
        const input = {
          targetModel: { modelId: 'default-local', providerId: 'local', deployment: 'local', contextWindowTokens: 32768 },
          ...body,
        };
        const snap = await runtime.context.assembleSnapshot(input as any, body.callerContext);
        sendJson(res, 200, snap);
        return;
      }
      if (method === 'POST' && pathname === '/v1/context/environment') {
        const body = await readJsonBody(req);
        const items = runtime.context.reportEnvironment(body);
        sendJson(res, 200, { ok: true, items });
        return;
      }

      // Data
      if (method === 'POST' && pathname === '/v1/data/objects') {
        const body = await readJsonBody(req);
        const { dataBase64, actor, ...rest } = body;
        const input: Record<string, unknown> = {
          kind: 'document',
          ...rest,
        };
        if (dataBase64 !== undefined && input.data === undefined) {
          input.data = Buffer.from(String(dataBase64), 'base64');
        }
        if (input.data === undefined && input.payload === undefined && input.carrier !== 'record_set') {
          input.data = '';
        }
        const meta = runtime.data.createObject(input as any, actor);
        sendJson(res, 200, { ...meta, ref: makeFloatingRef(meta.namespace, meta.objectId) });
        return;
      }
      if (method === 'GET' && pathname === '/v1/data/object') {
        const ref = url.searchParams.get('ref');
        if (!ref) throw new PigException('PIG_INVALID_ARGUMENT', 'query parameter ref is required');
        const result = runtime.data.readObject(ref, {
          ...(url.searchParams.get('caller') ? { caller: url.searchParams.get('caller') } : {}),
        });
        const { data, ...rest } = result;
        sendJson(res, 200, {
          ...rest,
          ...(data ? { dataBase64: data.toString('base64'), text: data.toString('utf8') } : {}),
        });
        return;
      }
      if (method === 'POST' && pathname === '/v1/data/search') {
        const body = await readJsonBody(req);
        const out = await Promise.resolve(runtime.data.search(body as any));
        const results = Array.isArray(out) ? out : ((out as any)?.results ?? (out as any)?.items ?? []);
        sendJson(res, 200, { ok: true, results, items: results });
        return;
      }

      // Tasks / Workflow
      if (method === 'POST' && pathname === '/v1/tasks') {
        const body = await readJsonBody(req);
        const taskId: string = runtime.workflow.createTask({
          goal: String(body.goal ?? ''),
          dag: body.dag ?? body.steps ?? [],
          ...(body.input !== undefined ? { input: body.input } : {}),
          ...(body.taskId ? { taskId: body.taskId } : {}),
        });
        let runResult: any;
        if (body.run === 'sync') {
          runResult = await runtime.workflow.executeTask(taskId, body.executeOpts ?? {});
        } else if (body.run !== false) {
          setImmediate(() => {
            runtime.workflow.executeTask(taskId).catch((err: unknown) => {
              runtime.logger?.warn?.({ err, taskId }, 'background workflow executeTask failed');
            });
          });
        }
        const task = runtime.workflow.getTask(taskId);
        sendJson(res, 200, { taskId, task, ...(runResult ? { run: runResult } : {}) });
        return;
      }
      if (method === 'GET' && pathname === '/v1/tasks') {
        sendJson(res, 200, { ok: true, tasks: runtime.workflow.listTasks() });
        return;
      }

      // Mobile / external power telemetry report (feeds EnergyCore snapshot)
      if (method === 'POST' && pathname === '/v1/energy/report') {
        const body = await readJsonBody(req);
        const snap = await Promise.resolve(runtime.energy.setSnapshot(body));
        sendJson(res, 200, { ok: true, snapshot: snap });
        return;
      }

      // Standard protocol adapters over HTTP: MCP JSON-RPC, A2A JSON-RPC, AG-UI SSE
      if (method === 'POST' && (pathname === '/mcp' || pathname === '/v1/mcp')) {
        const body = await readJsonBody(req);
        const caps = runtime.capabilities.list()
          .filter((c: any) => c && typeof c.capabilityId === 'string')
          .map((c: any) => ({ capabilityId: c.capabilityId, description: c.description || c.capabilityId, inputSchema: c.inputSchema }));
        const bridge = new McpServerBridge({
          capabilities: caps,
          gateway: { invoke: (id: string, input?: any, opts?: any) => runtime.gateway.invoke(id, input, opts) },
          serverInfo: { name: 'pig-mcp-bridge', version: '0.1.0' },
        });
        const resp = await Promise.resolve(bridge.handleJsonRpc(body as any));
        if (resp === null || resp === undefined) {
          res.statusCode = 202;
          res.end();
          return;
        }
        sendJson(res, 200, resp);
        return;
      }
      if (method === 'POST' && (pathname === '/a2a' || pathname === '/v1/a2a')) {
        const body = await readJsonBody(req);
        const adapter = new A2AJsonRpcAdapter({ workflow: runtime.workflow, gateway: runtime.gateway });
        const resp = await Promise.resolve(adapter.handleRequest(body as any));
        sendJson(res, 200, resp);
        return;
      }

      const aguiMatch = pathname.match(/^\/v1\/ag-ui\/stream\/([^/]+)$/);
      if (method === 'GET' && aguiMatch) {
        const taskId = decodeURIComponent(aguiMatch[1]);
        runtime.workflow.getTask(taskId);
        const lastSeq = Number(url.searchParams.get('lastSeq') || 0) || 0;
        res.statusCode = 200;
        res.setHeader('content-type', 'text/event-stream; charset=utf-8');
        res.setHeader('cache-control', 'no-cache');
        res.setHeader('connection', 'keep-alive');
        res.flushHeaders?.();
        res.write(': connected\n\n');
        sseClients.add(res);
        const task: any = runtime.workflow.getTask(taskId);
        const mapper = new AgUiStreamMapper({ threadId: task.sessionId || taskId, runId: task.attemptId || taskId });
        const sendEvent = (ev: any): void => {
          if (!res.writableEnded && !res.destroyed) res.write(`event: ag-ui\ndata: ${JSON.stringify(ev)}\n\n`);
        };
        if (typeof (mapper as any).start === 'function') {
          for (const ev of (mapper as any).start() || []) sendEvent(ev);
        }
        let closed = false;
        let sub: any;
        const cleanup = (): void => {
          if (closed) return;
          closed = true;
          clearInterval(pingTimer);
          sseClients.delete(res);
          try {
            if (typeof sub === 'function') sub();
            else if (sub && typeof sub.unsubscribe === 'function') sub.unsubscribe();
          } catch { /* ignore */ }
        };
        const pingTimer = setInterval(() => {
          if (!res.writableEnded && !res.destroyed) res.write(': ping\n\n');
        }, 15_000);
        pingTimer.unref?.();
        try {
          sub = runtime.workflow.subscribeStream(taskId, lastSeq, (chunk: any) => {
            try {
              for (const ev of mapper.mapChunk(chunk)) sendEvent(ev);
            } catch { /* malformed chunk ignored */ }
          });
        } catch (err) {
          cleanup();
          throw err;
        }
        req.on('close', cleanup);
        return;
      }

      const streamMatch =
        pathname.match(/^\/v1\/stream\/([^/]+)$/) || pathname.match(/^\/v1\/tasks\/([^/]+)\/stream$/);
      if (method === 'GET' && streamMatch) {
        const taskId = decodeURIComponent(streamMatch[1]);
        // Validate task exists before committing SSE headers (allows clean 404 JSON on missing task).
        runtime.workflow.getTask(taskId);
        const lastSeq = Number(url.searchParams.get('lastSeq') || 0) || 0;
        res.statusCode = 200;
        res.setHeader('content-type', 'text/event-stream; charset=utf-8');
        res.setHeader('cache-control', 'no-cache');
        res.setHeader('connection', 'keep-alive');
        res.flushHeaders?.();
        res.write(': connected\n\n');

        sseClients.add(res);
        let closed = false;
        let sub: any;
        const cleanup = (): void => {
          if (closed) return;
          closed = true;
          clearInterval(pingTimer);
          sseClients.delete(res);
          try {
            if (typeof sub === 'function') sub();
            else if (sub && typeof sub.unsubscribe === 'function') sub.unsubscribe();
          } catch {
            // ignore unsubscribe errors
          }
        };
        const pingTimer = setInterval(() => {
          if (!res.writableEnded && !res.destroyed) res.write(': ping\n\n');
        }, 15_000);
        pingTimer.unref?.();

        try {
          sub = runtime.workflow.subscribeStream(taskId, lastSeq, (chunk: unknown) => writeSseChunk(res, chunk));
        } catch (err) {
          cleanup();
          throw err;
        }
        req.on('close', cleanup);
        res.on('close', cleanup);
        return;
      }

      const taskMatch = pathname.match(/^\/v1\/tasks\/([^/]+)(?:\/(execute|resume|cancel))?$/);
      if (taskMatch) {
        const taskId = decodeURIComponent(taskMatch[1]);
        const action = taskMatch[2];
        if (method === 'GET' && !action) {
          sendJson(res, 200, runtime.workflow.getTask(taskId));
          return;
        }
        if (method === 'POST' && action === 'execute') {
          const body = await readJsonBody(req);
          sendJson(res, 200, await runtime.workflow.executeTask(taskId, body));
          return;
        }
        if (method === 'POST' && action === 'resume') {
          const body = await readJsonBody(req);
          sendJson(res, 200, await runtime.workflow.resumeTask(taskId, body));
          return;
        }
        if (method === 'POST' && action === 'cancel') {
          const body = await readJsonBody(req);
          await Promise.resolve(runtime.workflow.cancel(taskId, body));
          sendJson(res, 200, { ok: true, task: runtime.workflow.getTask(taskId) });
          return;
        }
      }

      // Providers
      if (method === 'GET' && pathname === '/v1/providers') {
        sendJson(res, 200, { ok: true, providers: runtime.provider.listProviders() });
        return;
      }
      if (method === 'POST' && pathname === '/v1/providers') {
        const body = await readJsonBody(req);
        if (body.apiKey !== undefined || body.secret !== undefined) {
          const { apiKey, secret, ...cfg } = body;
          const added = await runtime.provider.addProviderWithSecret(cfg, apiKey ?? secret);
          sendJson(res, 200, { ok: true, provider: added });
        } else {
          const added = runtime.provider.addProvider(body);
          sendJson(res, 200, { ok: true, provider: added });
        }
        return;
      }
      if (method === 'POST' && pathname === '/v1/providers/probe') {
        const body = await readJsonBody(req);
        if (!body.providerId) throw new PigException('PIG_INVALID_ARGUMENT', 'providerId is required');
        sendJson(res, 200, { ok: true, result: await runtime.provider.probeProvider(String(body.providerId), body.timeoutMs) });
        return;
      }

      // Preflight, energy, policy, events
      if (method === 'POST' && pathname === '/v1/preflight') {
        const body = await readJsonBody(req);
        const { opts: preflightOpts, ...spec } = body;
        sendJson(res, 200, await runtime.preflight.run(spec as any, preflightOpts));
        return;
      }
      if (method === 'GET' && pathname === '/v1/energy') {
        sendJson(res, 200, {
          snapshot: await Promise.resolve(runtime.energy.getPowerSnapshot()),
          budget: await Promise.resolve(runtime.energy.getBudgetState()),
        });
        return;
      }
      if (method === 'GET' && pathname === '/v1/policy/audit') {
        const rows = runtime.db.raw
          .prepare('SELECT * FROM audit_log ORDER BY seq ASC LIMIT 2000')
          .all() as unknown as Array<Record<string, unknown>>;
        const verification = runtime.policy.verifyAuditChain();
        sendJson(res, 200, { ok: true, entries: rows, audit: rows, verification });
        return;
      }
      if (method === 'POST' && pathname === '/v1/policy/panic') {
        const body = await readJsonBody(req);
        if (body.active) runtime.policy.triggerPanic();
        else runtime.policy.clearPanic();
        sendJson(res, 200, { ok: true, active: runtime.policy.isPanicActive() });
        return;
      }
      if (method === 'POST' && pathname === '/v1/events:ingest') {
        const body = await readJsonBody(req);
        const out = await Promise.resolve(runtime.events.ingestRemote(body.events ?? [], body.consumerId));
        sendJson(res, 200, { ok: true, deliveredEventIds: out.deliveredEventIds, result: out });
        return;
      }

      throw new PigException('PIG_NOT_FOUND', `Route not found: ${method} ${pathname}`);
    } catch (err) {
      const pig = toPigException(err);
      const status = statusForCode(pig.code);
      if (!res.headersSent) {
        sendJson(res, status, { ok: false, error: pig.toPigError() });
      } else if (!res.writableEnded) {
        res.end();
      }
    }
  }) as http.Server & { sseClients: Set<http.ServerResponse> };

  server.sseClients = sseClients;
  return server;
}

export class RuntimeHttpServer {
  readonly runtime: NodeRuntime;
  readonly server: http.Server & { sseClients: Set<http.ServerResponse> };
  url = '';
  host = '';
  port = 0;

  constructor(runtime: NodeRuntime) {
    this.runtime = runtime;
    this.server = createHttpApiServer(runtime);
  }

  async start(port = 0, host = '127.0.0.1'): Promise<{ host: string; port: number; url: string }> {
    if (this.server.listening) {
      return { host: this.host || host, port: this.port, url: this.url };
    }
    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error): void => reject(err);
      this.server.once('error', onError);
      this.server.listen(port, host, () => {
        this.server.off('error', onError);
        resolve();
      });
    });
    const addr = this.server.address() as AddressInfo;
    this.host = host;
    this.port = addr.port;
    this.url = `http://${host}:${addr.port}`;
    return { host, port: addr.port, url: this.url };
  }

  async stop(): Promise<void> {
    for (const res of [...this.server.sseClients]) {
      try {
        res.end();
      } catch {
        // ignore already closed sockets
      }
    }
    this.server.sseClients.clear();
    (this.server as any).closeAllConnections?.();
    if (!this.server.listening) return;
    await new Promise<void>((resolve) => {
      this.server.close(() => resolve());
      (this.server as any).closeAllConnections?.();
    });
    this.url = '';
  }
}
