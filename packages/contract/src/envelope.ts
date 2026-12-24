import { z } from 'zod';
import { PrincipalTypeSchema, ulid } from './common.js';

export const PigEnvelopeSchema = z.object({
  contractVersion: z.string().default('1.0.0'),
  kind: z.enum(['request', 'response', 'event', 'stream_chunk', 'cancel']),
  messageId: z.string().default(() => ulid()),
  method: z.string().optional(),
  correlationId: z.string().default(''),
  causationId: z.string().optional(),
  caller: z.object({
    nodeId: z.string(),
    principalType: PrincipalTypeSchema,
    principalId: z.string(),
  }).passthrough(),
  auth: z.object({
    principalToken: z.string().default(''),
    permitTicket: z.string().optional(),
  }).passthrough().optional().default({ principalToken: '' }),
  trace: z.object({
    traceId: z.string().min(1),
    spanId: z.string().min(1),
    parentSpanId: z.string().optional(),
  }).passthrough(),
  deadlineMs: z.number().optional(),
  payload: z.unknown(),
}).passthrough();

export type PigEnvelope<T = unknown> = z.infer<typeof PigEnvelopeSchema> & { payload: T };
export type PigMessageKind = z.infer<typeof PigEnvelopeSchema>['kind'];

export const STREAM_CHUNK_TYPES = [
  'text_delta',
  'tool_call_delta',
  'artifact_ref',
  'progress',
  'checkpoint_notice',
  'usage',
  'end',
  'error',
  'interrupt',
] as const;

export const StreamChunkSchema = z.object({
  streamId: z.string(),
  chunkSeq: z.number().int(),
  type: z.string(),
  payload: z.unknown(),
  taskId: z.string().optional(),
}).passthrough();
export type StreamChunk = z.infer<typeof StreamChunkSchema>;

const handshakeBase = z.object({
  nodeId: z.string(),
  supportedContractMajors: z.array(z.number().int()).default([1]),
  preferredMinor: z.number().int().default(0),
  maxInlineBytes: z.number().int().default(256 * 1024),
  encodings: z.array(z.string()).optional(),
  supportedEncodings: z.array(z.string()).optional(),
  supportedExtensions: z.array(z.string()).optional(),
  publicKeyFingerprint: z.string().optional(),
  timestamp: z.string().default(() => new Date().toISOString()),
  signature: z.string().optional(),
  peerNonce: z.string().optional(),
}).passthrough();

function normalizeHandshake<T extends { encodings?: string[]; supportedEncodings?: string[] }>(val: T) {
  return { ...val, encodings: val.encodings ?? val.supportedEncodings ?? ['json'] };
}

export const HandshakeRequestSchema = handshakeBase.transform(normalizeHandshake);
export const HandshakeResponseSchema = handshakeBase.extend({
  negotiatedContractVersion: z.string().optional(),
  serverTime: z.string().optional(),
}).transform(normalizeHandshake);

export type HandshakeRequest = z.infer<typeof HandshakeRequestSchema>;
export type HandshakeResponse = z.infer<typeof HandshakeResponseSchema>;

export const TaskResumeStreamRequestSchema = z.object({
  taskId: z.string(),
  streamId: z.string().optional(),
  lastReceivedChunkSeq: z.number().int().optional(),
  lastSeq: z.number().int().optional(),
}).passthrough();
export type TaskResumeStreamRequest = z.infer<typeof TaskResumeStreamRequestSchema>;
