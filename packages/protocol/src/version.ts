import { randomBytes } from 'node:crypto';
import { PigException, PigEnvelopeSchema, ulid } from '@pig/contract';
import type { PigEnvelope } from '@pig/contract';

export const MAX_INLINE_BYTES = 256 * 1024;

export interface VersionHandshakeLike {
  nodeId?: string;
  supportedContractMajors?: number[];
  contractMajors?: number[];
  contractVersion?: string;
  preferredMinor?: number;
  encodings?: string[];
  supportedEncodings?: string[];
  maxInlineBytes?: number;
  [key: string]: unknown;
}

export interface NegotiatedVersion {
  contractVersion: string;
  encoding: 'json';
  maxInlineBytes: number;
  /** 有损降级告警（ADR-0022）：被丢弃/收窄的非必需字段或扩展必须显式列出，禁止静默伪造默认值。 */
  downgradeWarnings?: string[];
}

export interface NegotiateVersionOptions {
  /** 安全/租约关键扩展：远端不支持时必须拒绝降级执行（抛 PIG_VERSION_INCOMPATIBLE）。 */
  requiredExtensions?: string[];
}

function extractMajors(h: VersionHandshakeLike): number[] {
  if (Array.isArray(h.supportedContractMajors)) return h.supportedContractMajors;
  if (Array.isArray(h.contractMajors)) return h.contractMajors;
  if (typeof h.contractVersion === 'string') {
    const m = Number(h.contractVersion.split('.')[0]);
    if (Number.isFinite(m)) return [m];
  }
  return [1];
}

function extractEncodings(h: VersionHandshakeLike): string[] {
  if (Array.isArray(h.encodings)) return h.encodings;
  if (Array.isArray(h.supportedEncodings)) return h.supportedEncodings;
  return ['json'];
}

/**
 * 版本握手协商：主版本无交集或编码无 json 交集均抛 PIG_VERSION_INCOMPATIBLE；
 * 否则返回共同主版本、最小兼容 minor、json 编码与双方最小 maxInlineBytes。
 */
export function negotiateVersion(
  local: VersionHandshakeLike,
  remote: VersionHandshakeLike,
  opts?: NegotiateVersionOptions,
): NegotiatedVersion {
  const localMajors = extractMajors(local);
  const remoteMajors = extractMajors(remote);
  const commonMajors = localMajors.filter((m) => remoteMajors.includes(m));
  if (commonMajors.length === 0) {
    throw new PigException(
      'PIG_VERSION_INCOMPATIBLE',
      `No compatible contract major version between local [${localMajors.join(',')}] and remote [${remoteMajors.join(',')}]`,
      { retryable: false, details: detailsWithRanges(localMajors, remoteMajors) },
    );
  }
  const localEnc = extractEncodings(local);
  const remoteEnc = extractEncodings(remote);
  if (!localEnc.includes('json') || !remoteEnc.includes('json')) {
    throw new PigException(
      'PIG_VERSION_INCOMPATIBLE',
      `No common encoding 'json' between local [${localEnc.join(',')}] and remote [${remoteEnc.join(',')}]`,
      { retryable: false },
    );
  }
  const major = Math.max(...commonMajors);
  const localMinor = local.preferredMinor ?? 0;
  const remoteMinor = remote.preferredMinor ?? 0;
  const minor = Math.max(0, Math.min(localMinor, remoteMinor));
  const maxInlineBytes = Math.min(
    local.maxInlineBytes ?? MAX_INLINE_BYTES,
    remote.maxInlineBytes ?? MAX_INLINE_BYTES,
  );

  const localExts = Array.isArray(local.supportedExtensions) ? local.supportedExtensions : [];
  const remoteHasExtList = Array.isArray(remote.supportedExtensions);
  const remoteExts = remoteHasExtList ? (remote.supportedExtensions as string[]) : [];
  const required = [
    ...(Array.isArray(opts?.requiredExtensions) ? opts!.requiredExtensions! : []),
    ...(Array.isArray(local.requiredExtensions) ? (local.requiredExtensions as string[]) : []),
  ];
  const missingRequired = required.filter((e) => !remoteExts.includes(e));
  if (missingRequired.length > 0) {
    throw new PigException(
      'PIG_VERSION_INCOMPATIBLE',
      `Peer does not support required security/lease extensions [${missingRequired.join(',')}]; refusing lossy downgrade`,
      { retryable: false, details: { missingExtensions: missingRequired } },
    );
  }
  const downgradeWarnings: string[] = [];
  if (remoteHasExtList) {
    for (const ext of localExts) {
      if (!remoteExts.includes(ext) && !required.includes(ext)) {
        downgradeWarnings.push(`Optional extension '${ext}' is not supported by peer; corresponding optional semantics omitted`);
      }
    }
  }
  if (localMinor > minor) {
    downgradeWarnings.push(`preferredMinor downgraded from ${localMinor} to ${minor}; fields above minor ${minor} must not be assumed present`);
  }

  return {
    contractVersion: `${major}.${minor}.0`,
    encoding: 'json',
    maxInlineBytes,
    ...(downgradeWarnings.length > 0 ? { downgradeWarnings } : {}),
  };
}

function detailsWithRanges(localMajors: number[], remoteMajors: number[]): Record<string, unknown> {
  return { localSupportedMajors: localMajors, remoteSupportedMajors: remoteMajors };
}

/** 校验内联载荷大小，超过 256KB 抛 PIG_RESOURCE_EXHAUSTED。 */
export function assertInlineSize(payload: unknown, maxInlineBytes = MAX_INLINE_BYTES): number {
  let serialized: string;
  try {
    serialized = JSON.stringify(payload === undefined ? null : payload);
  } catch (err) {
    throw new PigException('PIG_INVALID_ARGUMENT', 'Payload is not JSON serializable', {
      retryable: false,
      cause: err,
    });
  }
  const size = Buffer.byteLength(serialized, 'utf8');
  if (size > maxInlineBytes) {
    throw new PigException(
      'PIG_RESOURCE_EXHAUSTED',
      `Inline payload ${size} bytes exceeds limit ${maxInlineBytes} bytes; store large data via Data Core ObjectRef instead`,
      { retryable: false, details: { sizeBytes: size, maxInlineBytes } },
    );
  }
  return size;
}

export type PigMessageKind = 'request' | 'response' | 'event' | 'stream_chunk' | 'cancel';

export interface EnvelopeCallerLike {
  nodeId?: string;
  principalType?: 'user' | 'agent' | 'plugin' | 'core' | 'connector' | 'system';
  principalId?: string;
}

export interface EnvelopeAuthLike {
  principalToken?: string;
  permitTicket?: string;
}

export interface EnvelopeTraceLike {
  traceId?: string;
  spanId?: string;
  parentSpanId?: string;
}

export interface MakeEnvelopeOptions {
  kind?: PigMessageKind;
  contractVersion?: string;
  messageId?: string;
  method?: string;
  correlationId?: string;
  causationId?: string;
  caller?: EnvelopeCallerLike;
  auth?: EnvelopeAuthLike;
  trace?: EnvelopeTraceLike;
  deadlineMs?: number;
  payload?: unknown;
  nodeId?: string;
  principalType?: EnvelopeCallerLike['principalType'];
  principalId?: string;
  principalToken?: string;
  extra?: Record<string, unknown>;
}

/** 构造符合 PigEnvelopeSchema 的标准信封（自动补齐 id、trace、caller、auth）。 */
export function makeEnvelope(opts: MakeEnvelopeOptions = {}): PigEnvelope {
  const messageId: string = opts.messageId ?? ulid();
  const callerObj = {
    nodeId: opts.nodeId ?? opts.caller?.nodeId ?? 'pig-local',
    principalType: opts.principalType ?? opts.caller?.principalType ?? 'core',
    principalId: opts.principalId ?? opts.caller?.principalId ?? 'pig',
  };
  const authObj: { principalToken: string; permitTicket?: string } = {
    principalToken: opts.principalToken ?? opts.auth?.principalToken ?? 'local-token',
  };
  if (opts.auth?.permitTicket !== undefined) authObj.permitTicket = opts.auth.permitTicket;

  const traceObj: { traceId: string; spanId: string; parentSpanId?: string } = {
    traceId: opts.trace?.traceId ?? randomBytes(16).toString('hex'),
    spanId: opts.trace?.spanId ?? randomBytes(8).toString('hex'),
  };
  if (opts.trace?.parentSpanId !== undefined) traceObj.parentSpanId = opts.trace.parentSpanId;

  const candidate: Record<string, unknown> = {
    ...(opts.extra ?? {}),
    contractVersion: opts.contractVersion ?? '1.0.0',
    kind: opts.kind ?? 'request',
    messageId,
    correlationId: opts.correlationId ?? messageId,
    caller: callerObj,
    auth: authObj,
    trace: traceObj,
    payload: opts.payload,
  };
  if (opts.method !== undefined) candidate.method = opts.method;
  if (opts.causationId !== undefined) candidate.causationId = opts.causationId;
  if (opts.deadlineMs !== undefined) candidate.deadlineMs = opts.deadlineMs;
  return PigEnvelopeSchema.parse(candidate);
}

/**
 * 超 256KB 内联上限时自动调用 Data Core putBlob 转存，返回 ObjectRef。
 * store 接口：{ putBlob(data: Uint8Array | Buffer | string): Promise<{ objectId?: string } | string> } 或 put/putObject。
 */
export async function resolveLargePayload(
  payload: unknown,
  store: {
    putBlob?: (data: Uint8Array) => Promise<unknown> | unknown;
    put?: (data: Uint8Array) => Promise<unknown> | unknown;
  },
): Promise<unknown> {
  const bytes = Buffer.byteLength(JSON.stringify(payload), 'utf8');
  if (bytes <= MAX_INLINE_BYTES) return payload;
  const fn = store.putBlob ?? store.put;
  if (!fn) {
    throw new PigException(
      'PIG_RESOURCE_EXHAUSTED',
      'Payload exceeds MAX_INLINE_BYTES and no Data Core blob store is available',
      { retryable: false },
    );
  }
  const ref = await fn.call(store, Buffer.from(JSON.stringify(payload), 'utf8'));
  return ref && typeof ref === 'object' ? ref : { objectRef: ref, sizeBytes: bytes };
}
