import { PigException, toPigException } from '@pig/contract';
import type { PigEnvelope } from '@pig/contract';
import { assertInlineSize, makeEnvelope } from './version.js';
import type { EnvelopeAuthLike, EnvelopeCallerLike, EnvelopeTraceLike } from './version.js';

export type L0Handler = (payload: unknown, envelope: PigEnvelope) => unknown | Promise<unknown>;

export interface L0TransportOptions {
  nodeId?: string;
  onRequest?: (method: string, payload: unknown, envelope: PigEnvelope) => Promise<unknown> | unknown;
}

/**
 * L0 进程内传输：与 L2 相同的 256KB 内联检查、统一 response PigEnvelope 包装与 PigException 透传。
 */
export class L0Transport {
  private readonly handlers = new Map<string, L0Handler>();
  private readonly nodeId: string;
  private readonly onRequest?: L0TransportOptions['onRequest'];

  constructor(opts?: L0TransportOptions) {
    this.nodeId = opts?.nodeId ?? 'pig-local';
    this.onRequest = opts?.onRequest;
  }

  register(method: string, handler: L0Handler): () => void {
    this.handlers.set(method, handler);
    return () => {
      if (this.handlers.get(method) === handler) this.handlers.delete(method);
    };
  }

  async handle(
    envelopeOrMethod: PigEnvelope | string | Record<string, unknown>,
    payload?: unknown,
  ): Promise<PigEnvelope> {
    let req: PigEnvelope;
    let reqPayload: unknown;
    if (typeof envelopeOrMethod === 'string') {
      reqPayload = payload;
      req = makeEnvelope({
        kind: 'request',
        method: envelopeOrMethod,
        payload: reqPayload,
        caller: { nodeId: this.nodeId },
      });
    } else if (envelopeOrMethod && typeof envelopeOrMethod === 'object') {
      const raw = envelopeOrMethod as Record<string, unknown>;
      if (typeof raw.method !== 'string' || raw.method.length === 0) {
        throw new PigException('PIG_INVALID_ARGUMENT', 'L0 request envelope missing method', {
          retryable: false,
        });
      }
      reqPayload = raw.payload;
      const rawCaller = (raw.caller ?? undefined) as EnvelopeCallerLike | undefined;
      req = makeEnvelope({
        kind: 'request',
        method: raw.method,
        payload: reqPayload,
        messageId: typeof raw.messageId === 'string' ? raw.messageId : undefined,
        correlationId: typeof raw.correlationId === 'string' ? raw.correlationId : undefined,
        contractVersion: typeof raw.contractVersion === 'string' ? raw.contractVersion : undefined,
        caller: rawCaller,
        auth: (raw.auth as EnvelopeAuthLike | undefined) ?? undefined,
        trace: (raw.trace as EnvelopeTraceLike | undefined) ?? undefined,
        deadlineMs: typeof raw.deadlineMs === 'number' ? raw.deadlineMs : undefined,
      });
    } else {
      throw new PigException('PIG_INVALID_ARGUMENT', 'Invalid L0 handle arguments', {
        retryable: false,
      });
    }

    const method: string = typeof envelopeOrMethod === 'string' ? envelopeOrMethod : (envelopeOrMethod as Record<string, unknown>).method as string;
    assertInlineSize(reqPayload);

    try {
      const handler = this.handlers.get(method);
      let result: unknown;
      if (handler) {
        result = await handler(reqPayload, req);
      } else if (this.onRequest) {
        result = await this.onRequest(method, reqPayload, req);
      } else {
        throw new PigException('PIG_NOT_FOUND', `L0 method not registered: ${method}`, {
          retryable: false,
        });
      }
      assertInlineSize(result);
      const correlationId = String((req as unknown as { correlationId: string }).correlationId);
      const messageId = String((req as unknown as { messageId: string }).messageId);
      return makeEnvelope({
        kind: 'response',
        method,
        correlationId,
        causationId: messageId,
        caller: { nodeId: this.nodeId },
        payload: result,
      });
    } catch (err) {
      throw toPigException(err);
    }
  }
}
