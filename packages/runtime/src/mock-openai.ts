/**
 * 本地 OpenAI 兼容 Mock 服务 — 仅监听 127.0.0.1，支持非流式与 SSE 流式 Chat Completions。
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';

export interface MockOpenAiOptions {
  port?: number;
  host?: string;
  replyText?: string;
  replyFn?: (body: any) => string;
  mode?: 'default' | 'agent-demo';
  onRequest?: (body: any, headers: http.IncomingHttpHeaders) => void;
}

export interface MockOpenAiServerHandle {
  url: string;
  port: number;
  close(): Promise<void>;
  receivedRequests: any[];
}

function defaultAgentDemoReply(body: any, fallback: string): string {
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  const hasToolResult = messages.some(
    (m: any) =>
      m?.role === 'tool' ||
      (typeof m?.content === 'string' &&
        (m.content.includes('<untrusted_tool_result>') || m.content.includes('tool_result'))),
  );
  if (!hasToolResult && Array.isArray(body?.tools) && body.tools.length > 0) {
    const tool = body.tools[0];
    const name = tool?.function?.name || tool?.name || 'compute.code.exec';
    return JSON.stringify({ action: 'tool', toolName: name, toolInput: {} });
  }
  return JSON.stringify({ action: 'final', finalAnswer: fallback, answer: fallback });
}

export async function startMockOpenAiServer(opts: MockOpenAiOptions = {}): Promise<MockOpenAiServerHandle> {
  const host = opts.host ?? '127.0.0.1';
  const receivedRequests: any[] = [];

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    res.setHeader('access-control-allow-origin', '*');
    res.setHeader('access-control-allow-methods', 'GET,POST,OPTIONS');
    res.setHeader('access-control-allow-headers', 'content-type,authorization');

    if (req.method === 'OPTIONS') {
      res.statusCode = 204;
      res.end();
      return;
    }

    if (req.method === 'GET' && (url.pathname === '/v1/models' || url.pathname === '/models')) {
      res.statusCode = 200;
      res.setHeader('content-type', 'application/json; charset=utf-8');
      res.end(JSON.stringify({ object: 'list', data: [{ id: 'mock-external-llm', object: 'model', created: 1700000000, owned_by: 'pig-mock' }] }));
      return;
    }

    if (req.method === 'POST' && (url.pathname === '/v1/chat/completions' || url.pathname === '/chat/completions')) {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const raw = Buffer.concat(chunks).toString('utf8');
      let body: any = {};
      try {
        body = raw ? JSON.parse(raw) : {};
      } catch {
        res.statusCode = 400;
        res.setHeader('content-type', 'application/json; charset=utf-8');
        res.end(JSON.stringify({ error: { message: 'Invalid JSON', type: 'invalid_request_error' } }));
        return;
      }

      receivedRequests.push({ ...body, body, headers: req.headers });
      try {
        opts.onRequest?.(body, req.headers);
      } catch {
        // Observer errors must not fail the mock response.
      }

      const fallback = opts.replyText ?? '这是来自本地 Mock 外部模型服务的回答。';
      let reply: string;
      if (opts.replyFn) {
        reply = String(opts.replyFn(body));
      } else if (opts.mode === 'agent-demo') {
        reply = defaultAgentDemoReply(body, fallback);
      } else {
        reply = fallback;
      }

      if (body.stream === true) {
        res.statusCode = 200;
        res.setHeader('content-type', 'text/event-stream; charset=utf-8');
        res.setHeader('cache-control', 'no-cache');
        res.setHeader('connection', 'keep-alive');
        const model = body.model || 'mock-external-llm';
        const n = 3;
        const step = Math.max(1, Math.ceil(reply.length / n));
        for (let i = 0; i < n; i++) {
          const piece = reply.slice(i * step, (i + 1) * step);
          if (!piece) continue;
          res.write(
            `data: ${JSON.stringify({
              id: 'chatcmpl-mock',
              object: 'chat.completion.chunk',
              created: Math.floor(Date.now() / 1000),
              model,
              choices: [{ index: 0, delta: { content: piece } }],
            })}\n\n`,
          );
        }
        res.write(`data: ${JSON.stringify({ id: 'chatcmpl-mock', object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`);
        res.end('data: [DONE]\n\n');
        return;
      }

      res.statusCode = 200;
      res.setHeader('content-type', 'application/json; charset=utf-8');
      res.end(
        JSON.stringify({
          id: 'chatcmpl-mock',
          object: 'chat.completion',
          created: Math.floor(Date.now() / 1000),
          model: body.model || 'mock-external-llm',
          choices: [{ index: 0, message: { role: 'assistant', content: reply }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 },
        }),
      );
      return;
    }

    res.statusCode = 404;
    res.setHeader('content-type', 'application/json; charset=utf-8');
    res.end(JSON.stringify({ error: { message: 'Not found', type: 'not_found' } }));
  });

  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error): void => reject(err);
    server.once('error', onError);
    server.listen(opts.port ?? 0, host, () => {
      server.off('error', onError);
      resolve();
    });
  });

  const address = server.address() as AddressInfo;
  const port = address.port;
  return {
    url: `http://${host}:${port}`,
    port,
    receivedRequests,
    async close(): Promise<void> {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        (server as any).closeAllConnections?.();
      });
    },
  };
}
