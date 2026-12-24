import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  CapabilityDescriptorSchema,
  ContextSnapshotSchema,
  DataFlowClassSchema,
  DeploymentTargetSchema,
  HandshakeRequestSchema,
  HandshakeResponseSchema,
  MemoryItemSchema,
  MaturitySchema,
  ObjectKindSchema,
  ObjectRefSchema,
  PIG_ERROR_CODES,
  PigEnvelopeSchema,
  PigErrorSchema,
  PigException,
  PigObjectMetaSchema,
  PowerSnapshotSchema,
  PrincipalTypeSchema,
  ProviderConfigSchema,
  RiskBandSchema,
  RiskClassSchema,
  StorageRoleSchema,
  StreamChunkSchema,
  TASK_STATES,
  TaskStatusSchema,
  evaluateDataFlow,
  makeFloatingRef,
  makePinnedRef,
  newId,
  parseObjectRef,
  toPigException,
  ulid,
} from '@pig/contract';
import type {
  CapabilityGatewayLike,
  ComputeUnitSpec,
  MemoryPort,
  PigEnvelope,
} from '@pig/contract';

describe('contract errors', () => {
  it('defines 19 unique PIG error codes and PigErrorSchema', () => {
    expect(PIG_ERROR_CODES).toHaveLength(19);
    expect(new Set(PIG_ERROR_CODES).size).toBe(19);
    const ex = new PigException('PIG_FORBIDDEN', 'no access', {
      retryable: false,
      fieldViolations: [{ path: 'a.b', reason: 'bad' }],
      details: { currentEpoch: 3 },
    });
    expect(ex.code).toBe('PIG_FORBIDDEN');
    expect(ex.retryable).toBe(false);
    expect(ex.fieldViolations).toHaveLength(1);
    expect(ex.details?.currentEpoch).toBe(3);
    const serialized = PigErrorSchema.parse(ex.toPigError());
    expect(serialized.code).toBe('PIG_FORBIDDEN');
    expect(serialized.retryable).toBe(false);
  });

  it('maps ZodError to PIG_INVALID_ARGUMENT with fieldViolations', () => {
    const r = z.object({ name: z.string(), age: z.number() }).safeParse({ name: 123 });
    expect(r.success).toBe(false);
    if (!r.success) {
      const ex = toPigException(r.error);
      expect(ex).toBeInstanceOf(PigException);
      expect(ex.code).toBe('PIG_INVALID_ARGUMENT');
      expect(ex.retryable).toBe(false);
      expect(ex.fieldViolations?.some((v) => v.path === 'name')).toBe(true);
    }
    const unknownEx = toPigException('boom');
    expect(unknownEx.code).toBe('PIG_INTERNAL');
    expect(unknownEx.retryable).toBe(false);
  });
});

describe('common ids and DataFlow', () => {
  it('generates 26-char ULIDs and prefixed ids', () => {
    const a = ulid();
    const b = ulid();
    expect(a).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
    expect(a).not.toBe(b);
    expect(a < b).toBe(true);
    expect(newId('task')).toMatch(/^task_[0-9A-HJKMNP-TV-Z]{26}$/);
    expect(PrincipalTypeSchema.parse('agent')).toBe('agent');
  });

  it('enforces owned_nodes_only strictly on isOwnedNode', () => {
    expect(DataFlowClassSchema.parse('owned_nodes_only')).toBe('owned_nodes_only');
    expect(DeploymentTargetSchema.options).toEqual(['local', 'lan', 'cloud', 'external_web']);
    expect(evaluateDataFlow('owned_nodes_only', { deployment: 'local', origin: '', isOwnedNode: true })).toBe('allow');
    expect(evaluateDataFlow('owned_nodes_only', { deployment: 'lan', origin: '', isOwnedNode: true })).toBe('allow');
    expect(evaluateDataFlow('owned_nodes_only', { deployment: 'lan', origin: '', isOwnedNode: false })).toBe('deny');
    expect(evaluateDataFlow('owned_nodes_only', { deployment: 'cloud', origin: '', isOwnedNode: false })).toBe('deny');
    expect(evaluateDataFlow('owned_nodes_only', { deployment: 'external_web', origin: 'https://x', isOwnedNode: false })).toBe('deny');
  });

  it('evaluates structured DataFlow rules', () => {
    expect(evaluateDataFlow(
      { kind: 'approved_cloud_providers', providers: ['p1'] },
      { deployment: 'cloud', origin: '', isOwnedNode: false, providerId: 'p1' },
    )).toBe('allow');
    expect(evaluateDataFlow(
      { kind: 'approved_cloud_providers', providers: ['p1'] },
      { deployment: 'cloud', origin: '', isOwnedNode: false, providerId: 'p2' },
    )).toBe('deny');
    expect(evaluateDataFlow(
      { kind: 'explicit_urls', urls: ['https://allowed.example/'] },
      { deployment: 'external_web', origin: 'https://allowed.example/page', isOwnedNode: false },
    )).toBe('allow');
    expect(evaluateDataFlow(
      { kind: 'explicit_urls', urls: ['https://allowed.example/'] },
      { deployment: 'external_web', origin: 'https://evil.example/', isOwnedNode: false },
    )).toBe('deny');
  });
});

describe('envelope, stream and handshake', () => {
  it('parses PigEnvelope with passthrough unknown fields', () => {
    const env = PigEnvelopeSchema.parse({
      kind: 'request',
      correlationId: 'c1',
      caller: { nodeId: 'n1', principalType: 'core', principalId: 'p1' },
      trace: { traceId: 'test-trace', spanId: '0123456789abcdef' },
      payload: { hello: 'world' },
      extraFutureField: { nested: 1 },
    });
    expect(env.contractVersion).toBe('1.0.0');
    expect((env as Record<string, unknown>).extraFutureField).toEqual({ nested: 1 });
    const typed: PigEnvelope<{ ok: boolean }> = { ...env, payload: { ok: true } };
    expect(typed.payload.ok).toBe(true);
  });

  it('supports open StreamChunk type and handshake encodings alias', () => {
    const chunk = StreamChunkSchema.parse({ streamId: 's1', chunkSeq: 0, type: 'future_chunk_type', payload: {} });
    expect(chunk.type).toBe('future_chunk_type');
    const hs = HandshakeRequestSchema.parse({ nodeId: 'n1', supportedEncodings: ['json', 'cbor'] });
    expect(hs.encodings).toEqual(['json', 'cbor']);
    expect(hs.maxInlineBytes).toBe(256 * 1024);
    const resp = HandshakeResponseSchema.parse({ nodeId: 'n2', encodings: ['json'] });
    expect(resp.encodings).toEqual(['json']);
  });
});

describe('data, memory, tasks, policy schemas', () => {
  it('parses floating, sha256 pinned, v-tag and memory refs', () => {
    expect(ObjectRefSchema.parse('pig://ns/1')).toBe('pig://ns/1');
    const f = parseObjectRef(makeFloatingRef('ns', 'obj1'));
    expect(f).toMatchObject({ namespace: 'ns', objectId: 'obj1', pinned: false });

    const hex = 'a'.repeat(64);
    const p1 = parseObjectRef(makePinnedRef('ns', 'obj1', `sha256:${hex}`));
    expect(p1.pinned).toBe(true);
    expect(p1.versionId).toBe(`sha256:${hex}`);
    expect(p1.objectId).toBe('obj1');

    const p2 = parseObjectRef(`pig://memories/memory/m_123@v4`);
    expect(p2.pinned).toBe(true);
    expect(p2.objectId).toBe('m_123');
    expect(p2.rev).toBe(4);

    const p3 = parseObjectRef('pig://docs/d1@vabc123def');
    expect(p3.pinned).toBe(true);
    expect(p3.versionTag).toBe('abc123def');
    expect(() => parseObjectRef('https://not-pig')).toThrow();
  });

  it('validates enums and permissive core schemas', () => {
    expect(ObjectKindSchema.options).toHaveLength(11);
    expect(StorageRoleSchema.parse('on_demand')).toBe('on_demand');
    expect(TASK_STATES).toHaveLength(9);
    expect(TaskStatusSchema.parse('paused_auth_required')).toBe('paused_auth_required');
    expect(MaturitySchema.parse('provisional')).toBe('provisional');
    expect(RiskBandSchema.parse('medium')).toBe('medium');
    expect(RiskClassSchema.parse('external_side_effect')).toBe('external_side_effect');

    const meta = PigObjectMetaSchema.parse({ objectId: 'o1', namespace: 'n', logicalPath: '/a', kind: 'note' });
    expect(meta.carrier).toBe('blob');

    const item = MemoryItemSchema.parse({
      memoryId: 'm1', namespace: 'memories', scopeNamespace: 'user:1', kind: 'fact',
      subjectType: 'user', subjectId: 'u1', body: 'likes tea', maturity: 'provisional',
      status: 'active', sourceKind: 'inferred', confidence: 0.7,
      validFrom: new Date().toISOString(), recordedAt: new Date().toISOString(),
      lastReinforcedAt: new Date().toISOString(), supersedes: [], sensitivity: 'normal', rev: 1, hlc: 'h1',
    });
    expect(item.body).toBe('likes tea');

    const power = PowerSnapshotSchema.parse({ socPercent: 85, isCharging: false, source: 'battery', timestamp: new Date().toISOString() });
    expect(power.socPercent).toBe(85);
    expect(() => PowerSnapshotSchema.parse({ socPercent: 101, isCharging: false, source: 'x' })).toThrow();

    const cap = CapabilityDescriptorSchema.parse({ capabilityId: 'ai.pig.asr.transcribe', version: '1.0.0', unitId: 'u', nodeId: 'n1', custom: 42 });
    expect((cap as Record<string, unknown>).custom).toBe(42);
    expect(ProviderConfigSchema.parse({ providerId: 'p', type: 'openai-compatible', baseUrl: 'http://127.0.0.1:1/v1', models: ['m'] }).models).toEqual(['m']);

    const snap = ContextSnapshotSchema.parse({
      snapshotId: 's1', createdAt: new Date().toISOString(),
      target: { modelId: 'm', providerId: 'p', deployment: 'cloud', contextWindowTokens: 32768 },
      budgetPlan: { totalBudget: 100, slots: {} }, anchorIds: [], items: [], unavailableSources: [],
    });
    expect(snap.budgetPlan.totalBudget).toBe(100);
  });

  it('supports loose Port interfaces for implements', () => {
    class FakeGateway implements CapabilityGatewayLike {
      async invoke<T = any>(capabilityId: string, input?: any): Promise<T> {
        return { capabilityId, input } as T;
      }
    }
    class FakeMemory implements MemoryPort {
      [key: string]: any;
      async propose(...a: any[]) { return a; }
      async query(...a: any[]) { return a; }
    }
    const gw: CapabilityGatewayLike = new FakeGateway();
    const mem: MemoryPort = new FakeMemory();
    expect(gw.invoke).toBeTypeOf('function');
    expect(mem.propose).toBeTypeOf('function');
    const spec: ComputeUnitSpec<number, number> = {
      unitId: 'u1', capabilityId: 'c1', computeProfile: { cpuThreadsDefault: 1, estimatedRamMb: 10 },
      validateInput: (x) => Number(x), run: async (x) => x * 2,
    };
    expect(spec.validateInput('2')).toBe(2);
  });
});
