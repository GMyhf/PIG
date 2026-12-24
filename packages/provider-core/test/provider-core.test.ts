import { describe, it, expect, afterEach } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PigException } from '@pig/contract';
import { ProviderCore, ProviderConfigSchema, normalizeProviderConfig } from '@pig/provider-core';
import type { ProviderConfig } from '@pig/provider-core';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface MockOpenAIOptions {
  onRequest?: (info: { auth?: string; body: any; url?: string }) => void;
}

type MockMode = 'normal' | '401' | '429' | '500' | '400' | 'hang';

class MockOpenAIServer {
  server: http.Server;
  port = 0;
  baseUrl = '';
  mode: MockMode = 'normal';
  expectedKey?: string;
  requests: Array<{ auth?: string; body: any; url?: string }> = [];

  constructor(private opts: MockOpenAIOptions = {}) {
    this.server = http.createServer((req, res) => {
      void this.handle(req, res);
    });
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse) {
    res.setHeader('Connection', 'close');
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks).toString('utf8');
    const auth = req.headers.authorization;
    const body = raw ? JSON.parse(raw) : undefined;

    if (req.method === 'GET' && (req.url === '/v1/models' || req.url === '/models')) {
      if (this.mode === '401' || (this.expectedKey && auth !== `Bearer ${this.expectedKey}`)) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'unauthorized models' } }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ object: 'list', data: [{ id: 'mock-model', object: 'model' }] }));
      return;
    }

    if (req.method === 'POST' && (req.url === '/v1/chat/completions' || req.url === '/chat/completions')) {
      this.requests.push({ auth, body, url: req.url });
      this.opts.onRequest?.({ auth, body, url: req.url });

      if (this.mode === 'hang') {
        // Keep connection open until client aborts.
        req.on('close', () => {
          try { res.destroy(); } catch { /* ignore */ }
        });
        return;
      }

      if (this.mode === '401' || (this.expectedKey && auth !== `Bearer ${this.expectedKey}`)) {
        // Deliberately echo secret back in upstream error body to test redaction.
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: `Invalid API key for ${auth} (${this.expectedKey ?? ''})` } }));
        return;
      }
      if (this.mode === '429') {
        res.writeHead(429, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'rate limited' } }));
        return;
      }
      if (this.mode === '500') {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'internal server error' } }));
        return;
      }
      if (this.mode === '400') {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'bad request param' } }));
        return;
      }

      if (body?.stream === true) {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
        });
        const parts = ['第一段', '-第二段', '-第三段'];
        // Build SSE strings and deliberately split one event across two TCP chunks.
        const first = `data: ${JSON.stringify({ id: 'c1', model: body.model, choices: [{ index: 0, delta: { role: 'assistant', content: parts[0] } }] })}\n\n`;
        const second = `data: ${JSON.stringify({ id: 'c1', model: body.model, choices: [{ index: 0, delta: { content: parts[1] } }] })}\n\n`;
        const third = `data: ${JSON.stringify({ id: 'c1', model: body.model, choices: [{ index: 0, delta: { content: parts[2] } }] })}\n\n`;

        res.write(first.slice(0, 25));
        await sleep(15);
        res.write(first.slice(25));
        await sleep(5);
        res.write(second + third);
        await sleep(5);
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'chatcmpl-mock',
          object: 'chat.completion',
          model: body?.model ?? 'mock-model',
          choices: [{ index: 0, message: { role: 'assistant', content: '你好，PIG' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 },
        }),
      );
      return;
    }

    res.writeHead(404);
    res.end('not found');
  }

  async start(): Promise<this> {
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', () => resolve()));
    const addr = this.server.address() as AddressInfo;
    this.port = addr.port;
    this.baseUrl = `http://127.0.0.1:${addr.port}/v1`;
    return this;
  }

  async restart(): Promise<this> {
    this.server = http.createServer((req, res) => {
      void this.handle(req, res);
    });
    await new Promise<void>((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(this.port, '127.0.0.1', () => resolve());
    });
    this.baseUrl = `http://127.0.0.1:${this.port}/v1`;
    return this;
  }

  async close(): Promise<void> {
    if (!this.server.listening) return;
    this.server.closeAllConnections?.();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }
}

class MockAnthropicServer {
  server: http.Server;
  baseUrl = '';
  requests: Array<{ headers: http.IncomingHttpHeaders; body: any }> = [];

  constructor() {
    this.server = http.createServer(async (req, res) => {
      res.setHeader('Connection', 'close');
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      this.requests.push({ headers: req.headers, body });

      if (req.method === 'GET' && req.url === '/v1/models') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: [{ id: 'claude-mock' }] }));
        return;
      }

      if (req.method === 'POST' && req.url === '/v1/messages') {
        if (req.headers['x-api-key'] !== 'sk-ant-secret') {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'bad x-api-key' } }));
          return;
        }
        if (body.stream === true) {
          res.writeHead(200, { 'Content-Type': 'text/event-stream' });
          const deltas = ['你', '好', 'Claude'];
          for (const d of deltas) {
            res.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: d } })}\n\n`);
          }
          res.write(`event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', usage: { output_tokens: 9 } })}\n\n`);
          res.write(`event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`);
          res.end();
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 'msg_1',
            type: 'message',
            model: body.model,
            content: [
              { type: 'text', text: 'Hello ' },
              { type: 'text', text: 'Anthropic' },
            ],
            stop_reason: 'end_turn',
            usage: { input_tokens: 12, output_tokens: 4 },
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
  }

  async start(): Promise<this> {
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', () => resolve()));
    this.baseUrl = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
    return this;
  }

  async close(): Promise<void> {
    if (!this.server.listening) return;
    this.server.closeAllConnections?.();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }
}

class MemoryVault {
  secrets = new Map<string, unknown>();
  counter = 0;

  async putSecret(secret: unknown): Promise<{ credentialRef: string }> {
    this.counter += 1;
    const credentialRef = `cred_mem_${this.counter}`;
    this.secrets.set(credentialRef, structuredClone(secret));
    return { credentialRef };
  }

  async getSecret(ref: string): Promise<unknown> {
    if (!this.secrets.has(ref)) throw new PigException('PIG_NOT_FOUND', `secret not found`);
    return this.secrets.get(ref);
  }
}

describe('ProviderCore config & deployment', () => {
  it('ProviderConfigSchema & normalizeProviderConfig defaults', () => {
    const cfg = normalizeProviderConfig({
      providerId: 'p1',
      type: 'openai-compatible',
      baseUrl: 'http://127.0.0.1:1234/v1/',
      models: ['m1', { id: 'm2', contextWindowTokens: 8192 }],
    });
    expect(ProviderConfigSchema.parse({ providerId: 'p', type: 'anthropic', baseUrl: 'https://api.anthropic.com', models: ['c'] }).providerId).toBe('p');
    expect(cfg.models).toEqual([
      { id: 'm1', contextWindowTokens: 32768 },
      { id: 'm2', contextWindowTokens: 8192 },
    ]);
    expect(cfg.enabled).toBe(true);
    expect(cfg.timeoutMs).toBe(60000);
  });

  it('resolveDeployment classifies local/lan/cloud and isOwnedNode correctly', () => {
    const core = new ProviderCore();
    expect(core.resolveDeployment({ baseUrl: 'http://127.0.0.1:8000/v1' })).toMatchObject({ deployment: 'local', isOwnedNode: true });
    expect(core.resolveDeployment({ baseUrl: 'http://localhost:8000' })).toMatchObject({ deployment: 'local', isOwnedNode: true });
    expect(core.resolveDeployment({ baseUrl: 'http://[::1]:8000' })).toMatchObject({ deployment: 'local', isOwnedNode: true });
    expect(core.resolveDeployment({ baseUrl: 'http://192.168.1.20:8000/v1' })).toMatchObject({ deployment: 'lan', isOwnedNode: false });
    expect(core.resolveDeployment({ baseUrl: 'http://10.1.2.3:8000' })).toMatchObject({ deployment: 'lan', isOwnedNode: false });
    expect(core.resolveDeployment({ baseUrl: 'http://172.20.0.4:8000' })).toMatchObject({ deployment: 'lan', isOwnedNode: false });
    expect(core.resolveDeployment({ baseUrl: 'http://nas.local:8000' })).toMatchObject({ deployment: 'lan', isOwnedNode: false });
    expect(core.resolveDeployment({ baseUrl: 'https://api.openai.com/v1' })).toMatchObject({ deployment: 'cloud', isOwnedNode: false });
    expect(core.resolveDeployment({ baseUrl: 'http://127.0.0.1:8000/v1', deployment: 'cloud' })).toMatchObject({ deployment: 'cloud', isOwnedNode: false });
    expect(core.resolveDeployment({ baseUrl: 'http://192.168.1.20/v1', isOwnedEndpoint: true })).toMatchObject({ deployment: 'lan', isOwnedNode: true });
  });

  it('listTargets reports enabled providers and circuit breaker availability', async () => {
    const core = new ProviderCore({
      configs: [
        { providerId: 'a', type: 'openai-compatible', baseUrl: 'http://127.0.0.1:9/v1', models: ['m1', 'm2'], defaultModel: 'm1' },
        { providerId: 'b', type: 'openai-compatible', baseUrl: 'https://api.example.com/v1', models: ['m1'], enabled: false },
      ],
    });
    const targets = await core.listTargets();
    expect(targets).toHaveLength(2);
    expect(targets.every((t) => t.available && t.providerId === 'a')).toBe(true);
    core.updateHealth('a', false, 'manual_offline');
    const after = await core.listTargets();
    expect(after.every((t) => !t.available && t.reason === 'manual_offline')).toBe(true);
  });
});

describe('ProviderCore HTTP complete & stream & security', () => {
  const cleanups: Array<() => Promise<unknown>> = [];
  afterEach(async () => {
    while (cleanups.length) {
      const fn = cleanups.pop()!;
      await fn().catch(() => {});
    }
  });

  async function startOpenAI() {
    const s = await new MockOpenAIServer().start();
    cleanups.push(() => s.close());
    return s;
  }

  it('complete injects Authorization from credentialRef via vault, never leaks in listProviders', async () => {
    const server = await startOpenAI();
    const vault = new MemoryVault();
    const core = new ProviderCore({ vault });

    const secret = 'sk-live-super-secret-123456';
    const saved = await core.addProviderWithSecret(
      {
        providerId: 'oa1',
        type: 'openai-compatible',
        baseUrl: `${server.baseUrl}/`, // trailing slash stripped -> /v1/chat/completions
        models: [{ id: 'mock-model', contextWindowTokens: 16384 }],
        headers: { 'X-Custom-Header': 'kept', 'X-Api-Key': secret },
      },
      secret,
    );
    expect(saved.hasCredential).toBe(true);
    expect(JSON.stringify(saved)).not.toContain(secret);

    const listed = core.listProviders();
    expect(listed).toHaveLength(1);
    expect(listed[0]!.hasCredential).toBe(true);
    expect(JSON.stringify(listed)).not.toContain(secret);
    expect(listed[0]!.headers?.['X-Custom-Header']).toBe('kept');
    expect(listed[0]!.headers?.['X-Api-Key']).toBe('[REDACTED]');
    expect(JSON.stringify((core as any).configs ?? [])).not.toContain(secret);

    const res = await core.complete({
      providerId: 'oa1',
      messages: [
        { role: 'system', content: 'sys' },
        { role: 'user', content: 'hi' },
      ],
      maxTokens: 64,
      temperature: 0.2,
    });
    expect(res.content).toBe('你好，PIG');
    expect(res.providerId).toBe('oa1');
    expect(res.modelId).toBe('mock-model');
    expect(res.deployment).toBe('local');
    expect(res.usage?.total_tokens).toBe(8);
    expect(server.requests[0]!.auth).toBe(`Bearer ${secret}`);
    expect(server.requests[0]!.body.max_tokens).toBe(64);
    expect(server.requests[0]!.body.stream).toBe(false);
  });

  it('addProvider rejects inline plaintext apiKey without credentialRef', () => {
    const core = new ProviderCore();
    expect(() =>
      core.addProvider({
        providerId: 'bad',
        type: 'openai-compatible',
        baseUrl: 'http://127.0.0.1:1234/v1',
        models: ['m'],
        apiKey: 'sk-plain-should-not-stay',
      } as any),
    ).toThrowError(PigException);
    expect(core.listProviders()).toHaveLength(0);
  });

  it('URL normalization handles bare origin, /v1, and full /chat/completions', async () => {
    const server = await startOpenAI();
    const origin = `http://127.0.0.1:${server.port}`;
    const core = new ProviderCore({
      configs: [
        { providerId: 'bare', type: 'openai-compatible', baseUrl: origin, models: ['mock-model'] },
        { providerId: 'full', type: 'openai-compatible', baseUrl: `${origin}/v1/chat/completions`, models: ['mock-model'] },
      ],
    });
    await core.complete({ providerId: 'bare', messages: [{ role: 'user', content: 'x' }] });
    await core.complete({ providerId: 'full', messages: [{ role: 'user', content: 'x' }] });
    expect(server.requests).toHaveLength(2);
    expect(server.requests[0]!.url).toBe('/v1/chat/completions');
    expect(server.requests[1]!.url).toBe('/v1/chat/completions');
  });

  it('stream concatenates SSE chunks across TCP chunk boundaries', async () => {
    const server = await startOpenAI();
    const vault = new MemoryVault();
    const secret = 'sk-stream-secret';
    const core = new ProviderCore({ vault });
    await core.addProviderWithSecret(
      { providerId: 's1', type: 'openai-compatible', baseUrl: server.baseUrl, models: ['mock-model'] },
      secret,
    );

    let full = '';
    const chunks: Array<{ delta: string; done?: boolean }> = [];
    for await (const c of core.stream({ providerId: 's1', messages: [{ role: 'user', content: 'stream please' }] })) {
      chunks.push(c);
      full += c.delta;
    }
    expect(full).toBe('第一段-第二段-第三段');
    expect(chunks.length).toBeGreaterThanOrEqual(4);
    expect(chunks.at(-1)!.done).toBe(true);
    expect(chunks.at(-1)!.delta).toBe('');
    expect(server.requests.at(-1)!.auth).toBe(`Bearer ${secret}`);
    expect(server.requests.at(-1)!.body.stream).toBe(true);
  });

  it('secrets never appear in 401 error message/serialization and probe treats 401 as reachable authWarning', async () => {
    const server = await startOpenAI();
    server.expectedKey = 'sk-correct-key-xyz';
    server.mode = '401';
    const vault = new MemoryVault();
    const wrongSecret = 'sk-wrong-super-private-99999';
    const core = new ProviderCore({ vault });
    await core.addProviderWithSecret(
      { providerId: 'auth1', type: 'openai-compatible', baseUrl: server.baseUrl, models: ['mock-model'] },
      wrongSecret,
    );

    const probe = await core.probeProvider('auth1');
    expect(probe.ok).toBe(true);
    expect(probe.authWarning).toBe(true);

    try {
      await core.complete({ providerId: 'auth1', messages: [{ role: 'user', content: 'hi' }] });
      throw new Error('expected complete to reject');
    } catch (err) {
      const serialized = JSON.stringify(err) + String((err as Error).message) + String((err as PigException).stack);
      expect(err).toBeInstanceOf(PigException);
      expect(serialized).not.toContain(wrongSecret);
      expect(serialized).not.toContain('sk-correct-key-xyz');
    }
    expect(JSON.stringify(core.listProviders())).not.toContain(wrongSecret);
  });

  it('Anthropic adapter converts system prompt, x-api-key, anthropic-version, and parses JSON + SSE', async () => {
    const server = await new MockAnthropicServer().start();
    cleanups.push(() => server.close());
    const vault = new MemoryVault();
    const core = new ProviderCore({ vault });
    await core.addProviderWithSecret(
      { providerId: 'ant1', type: 'anthropic', baseUrl: server.baseUrl, models: ['claude-mock'] },
      'sk-ant-secret',
    );

    const res = await core.complete({
      providerId: 'ant1',
      messages: [
        { role: 'system', content: '你是系统设定A' },
        { role: 'system', content: '你是系统设定B' },
        { role: 'user', content: '你好' },
        { role: 'assistant', content: '上一句' },
        { role: 'user', content: '继续' },
      ],
    });
    expect(res.content).toBe('Hello Anthropic');
    expect(res.deployment).toBe('local');

    const first = server.requests[0]!;
    expect(first.headers['x-api-key']).toBe('sk-ant-secret');
    expect(first.headers['anthropic-version']).toBe('2023-06-01');
    expect(first.body.system).toBe('你是系统设定A\n\n你是系统设定B');
    expect(first.body.messages.every((m: any) => m.role === 'user' || m.role === 'assistant')).toBe(true);
    expect(first.body.messages).toHaveLength(3);
    expect(first.body.max_tokens).toBe(1024);

    let text = '';
    for await (const chunk of core.stream({ providerId: 'ant1', messages: [{ role: 'user', content: 'hi' }] })) {
      text += chunk.delta;
    }
    expect(text).toBe('你好Claude');
  });

  it('resolveTarget and complete enforce owned_nodes_only DataFlow (PIG_FORBIDDEN)', async () => {
    const local = await startOpenAI();
    const core = new ProviderCore({
      configs: [
        {
          providerId: 'cloudMock',
          type: 'openai-compatible',
          baseUrl: local.baseUrl,
          models: ['mock-model'],
          deployment: 'cloud', // explicit cloud even on loopback baseUrl
        },
        {
          providerId: 'domainCloud',
          type: 'openai-compatible',
          baseUrl: 'https://api.openai.com/v1',
          models: ['mock-model'],
        },
        {
          providerId: 'lanUnknown',
          type: 'openai-compatible',
          baseUrl: 'http://192.168.31.50:8000/v1',
          models: ['mock-model'],
        },
        {
          providerId: 'localOwned',
          type: 'openai-compatible',
          baseUrl: local.baseUrl,
          models: ['mock-model'],
        },
      ],
    });

    // Only non-owned providers enabled for selection -> PIG_FORBIDDEN.
    const coreNonOwned = new ProviderCore({
      configs: [
        { providerId: 'c1', type: 'openai-compatible', baseUrl: local.baseUrl, models: ['mock-model'], deployment: 'cloud' },
        { providerId: 'c2', type: 'openai-compatible', baseUrl: 'https://api.example.com/v1', models: ['mock-model'] },
        { providerId: 'l1', type: 'openai-compatible', baseUrl: 'http://192.168.31.50:8000/v1', models: ['mock-model'] },
      ],
    });
    await expect(coreNonOwned.resolveTarget({ dataFlow: 'owned_nodes_only' })).rejects.toMatchObject({
      code: 'PIG_FORBIDDEN',
    });
    await expect(
      coreNonOwned.complete({ dataFlow: 'owned_nodes_only', messages: [{ role: 'user', content: 'secret data' }] }),
    ).rejects.toMatchObject({ code: 'PIG_FORBIDDEN' });

    // Specific cloud provider also rejected.
    await expect(core.resolveTarget({ providerId: 'cloudMock', dataFlow: 'owned_nodes_only' })).rejects.toMatchObject({
      code: 'PIG_FORBIDDEN',
    });
    // Mixed: local owned succeeds and receives traffic; non-owned did not.
    const target = await core.resolveTarget({ dataFlow: 'owned_nodes_only' });
    expect(target.providerId).toBe('localOwned');
    expect(target.isOwnedNode).toBe(true);
    const res = await core.complete({ dataFlow: 'owned_nodes_only', messages: [{ role: 'user', content: 'ok' }] });
    expect(res.providerId).toBe('localOwned');
    expect(res.content).toBe('你好，PIG');
  });
});

describe('ProviderCore failover, circuit breaker, offline & cancellation', () => {
  const cleanups: Array<() => Promise<unknown>> = [];
  afterEach(async () => {
    while (cleanups.length) {
      const fn = cleanups.pop()!;
      await fn().catch(() => {});
    }
  });

  it('network failure & 500 fail over to next healthy provider, circuit opens, and recovers after cooldown', async () => {
    const a = await new MockOpenAIServer().start();
    const b = await new MockOpenAIServer().start();
    cleanups.push(() => a.close(), () => b.close());

    const core = new ProviderCore({
      circuitCooldownMs: 350,
      configs: [
        { providerId: 'A', type: 'openai-compatible', baseUrl: a.baseUrl, models: ['mock-model'] },
        { providerId: 'B', type: 'openai-compatible', baseUrl: b.baseUrl, models: ['mock-model'] },
      ],
    });

    // Both alive: prefers A (insertion order).
    const r1 = await core.complete({ messages: [{ role: 'user', content: '1' }] });
    expect(r1.providerId).toBe('A');

    // A returns 500 -> fails over to B, A enters circuit cooldown.
    a.mode = '500';
    const r2 = await core.complete({ messages: [{ role: 'user', content: '2' }] });
    expect(r2.providerId).toBe('B');
    expect(b.requests.length).toBe(1);
    const targets = await core.listTargets();
    expect(targets.find((t) => t.providerId === 'A')!.available).toBe(false);
    expect(targets.find((t) => t.providerId === 'B')!.available).toBe(true);

    // Explicitly requesting circuit-open A -> PIG_CAPABILITY_UNAVAILABLE with exact details.
    await expect(core.complete({ providerId: 'A', messages: [{ role: 'user', content: '3' }] })).rejects.toMatchObject({
      code: 'PIG_CAPABILITY_UNAVAILABLE',
      retryable: true,
      details: { reason: 'no_available_model_provider' },
    });

    // Shut down A server, expire circuit, call again -> A fails network, falls back to B (and re-marks A).
    await a.close();
    await sleep(400);
    const r3 = await core.complete({ messages: [{ role: 'user', content: '4' }] });
    expect(r3.providerId).toBe('B');

    // Shut down B too -> all circuit/unavailable -> PIG_CAPABILITY_UNAVAILABLE.
    await b.close();
    await sleep(400);
    let caught: PigException | undefined;
    try {
      await core.complete({ messages: [{ role: 'user', content: 'offline' }] });
    } catch (err) {
      caught = err as PigException;
    }
    expect(caught).toBeInstanceOf(PigException);
    expect(caught!.code).toBe('PIG_CAPABILITY_UNAVAILABLE');
    expect(caught!.retryable).toBe(true);
    expect(caught!.details?.reason).toBe('no_available_model_provider');

    // Restart A on same port; immediately (circuit still open) it may fail until cooldown expires;
    // after cooldown expiry it recovers and serves requests.
    await a.restart();
    a.mode = 'normal';
    await sleep(400);
    const r4 = await core.complete({ messages: [{ role: 'user', content: 'back' }] });
    expect(r4.providerId).toBe('A');
    expect(r4.content).toBe('你好，PIG');
  });

  it('probeProvider detects reachable vs unreachable and updateHealth affects routing', async () => {
    const s = await new MockOpenAIServer().start();
    cleanups.push(() => s.close());
    const core = new ProviderCore({
      configs: [{ providerId: 'p', type: 'openai-compatible', baseUrl: s.baseUrl, models: ['mock-model'] }],
    });
    expect(await core.probeProvider('p')).toMatchObject({ ok: true });
    await s.close();
    expect(await core.probeProvider('p')).toMatchObject({ ok: false });
    const targets = await core.listTargets();
    expect(targets[0]!.available).toBe(false);
  });

  it('HTTP 400 is non-retryable PIG_UPSTREAM_ERROR and does not trip circuit breaker', async () => {
    const s = await new MockOpenAIServer().start();
    cleanups.push(() => s.close());
    s.mode = '400';
    const core = new ProviderCore({
      configs: [{ providerId: 'p', type: 'openai-compatible', baseUrl: s.baseUrl, models: ['mock-model'] }],
    });
    await expect(core.complete({ messages: [{ role: 'user', content: 'bad' }] })).rejects.toMatchObject({
      code: 'PIG_UPSTREAM_ERROR',
      retryable: false,
    });
    expect((await core.listTargets())[0]!.available).toBe(true);
  });

  it('external AbortSignal throws PIG_CANCELLED for complete and stream', async () => {
    const s = await new MockOpenAIServer().start();
    cleanups.push(() => s.close());
    s.mode = 'hang';
    const core = new ProviderCore({
      configs: [{ providerId: 'p', type: 'openai-compatible', baseUrl: s.baseUrl, models: ['mock-model'], timeoutMs: 10000 }],
    });

    const ac1 = new AbortController();
    const p1 = core.complete({ messages: [{ role: 'user', content: 'x' }], signal: ac1.signal });
    setTimeout(() => ac1.abort(), 50);
    await expect(p1).rejects.toMatchObject({ code: 'PIG_CANCELLED' });

    const ac2 = new AbortController();
    const gen = core.stream({ messages: [{ role: 'user', content: 'x' }], signal: ac2.signal });
    setTimeout(() => ac2.abort(), 50);
    await expect(gen.next()).rejects.toMatchObject({ code: 'PIG_CANCELLED' });

    // Timeout (non-external) is NOT PIG_CANCELLED; marks circuit and throws PIG_CAPABILITY_UNAVAILABLE.
    await expect(
      core.complete({ messages: [{ role: 'user', content: 'x' }], timeoutMs: 60 }),
    ).rejects.toMatchObject({ code: 'PIG_CAPABILITY_UNAVAILABLE', retryable: true });
  });
});

describe('@pig/vault real integration (skips when vault not ready)', () => {
  it('uses real CredentialVault via credentialRef without leaking plaintext', async (ctx) => {
    let vault: any;
    let tempDir = '';
    try {
      const mod: any = await import('@pig/vault');
      const VaultCls = mod.CredentialVault;
      if (typeof VaultCls !== 'function') {
        ctx.skip();
        return;
      }
      tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-provider-vault-'));
      vault = new VaultCls({ dir: tempDir, protection: 'file_key' });
      if (typeof vault.putSecret !== 'function' || typeof vault.getSecret !== 'function') {
        ctx.skip();
        return;
      }
      const probeSecret = 'sk-vault-selfcheck-1';
      const testRef = await vault.putSecret({ apiKey: probeSecret }, { label: 'selfcheck' });
      const resolved = await vault.getSecret(testRef.credentialRef);
      if (!resolved || !(typeof resolved === 'string' || typeof resolved.apiKey === 'string')) {
        ctx.skip();
        return;
      }
      fs.rmSync(tempDir, { recursive: true, force: true });
      tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-provider-vault-'));
      vault = new VaultCls({ dir: tempDir, protection: 'file_key' });
    } catch {
      ctx.skip();
      return;
    } finally {
      if (tempDir && fs.existsSync(tempDir)) {
        try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch { /* ignore */ }
      }
    }

    const server = await new MockOpenAIServer().start();
    const realVaultMod: any = await import('@pig/vault');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-provider-vault-'));
    const realVault = new realVaultMod.CredentialVault({ dir, protection: 'file_key' });
    try {
      const core = new ProviderCore({ vault: realVault });
      const key = 'sk-real-vault-secret-abcdef';
      await core.addProviderWithSecret(
        { providerId: 'realv', type: 'openai-compatible', baseUrl: server.baseUrl, models: ['mock-model'] },
        { apiKey: key },
      );
      expect(JSON.stringify(core.listProviders())).not.toContain(key);
      const res = await core.complete({ messages: [{ role: 'user', content: 'hi' }] });
      expect(res.content).toBe('你好，PIG');
      expect(server.requests[0]!.auth).toBe(`Bearer ${key}`);
    } finally {
      await server.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
