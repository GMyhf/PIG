import { z } from 'zod';

export const RiskClassSchema = z.enum([
  'read_only',
  'local_write',
  'external_side_effect',
  'irreversible',
]);

export const NetworkDependencySchema = z.enum([
  'offline_capable',
  'online_optional',
  'online_only',
]);

export const ConnectorKindSchema = z.enum([
  'api',
  'browser',
  'cli',
  'os',
  'file',
  'notification',
  'device',
]);

export const SandboxTierSchema = z.enum(['W', 'P', 'N']);

export const CredentialSlotSchema = z
  .object({
    slot: z.string(),
    purpose: z.string().optional(),
    injectMode: z.enum(['header', 'cookie', 'env', 'browser_profile']),
  })
  .passthrough();

export const AuthSpecSchema = z
  .object({
    authType: z
      .enum(['none', 'api_key', 'oauth2', 'password_form', 'browser_session', 'cookie_ref'])
      .default('none'),
    credentialSlots: z.array(CredentialSlotSchema).default([]),
    oauthConfigRef: z.string().optional(),
    loginUrlHint: z.string().optional(),
  })
  .passthrough();

export const RateLimitSchema = z
  .object({
    maxCalls: z.number().int().nonnegative().optional(),
    limit: z.number().nonnegative().optional(),
    maxRequests: z.number().nonnegative().optional(),
    requests: z.number().nonnegative().optional(),
    windowMs: z.number().positive(),
    burst: z.number().int().positive().optional(),
  })
  .passthrough();

export const OperationSpecSchema = z
  .object({
    opId: z.string().min(1),
    description: z.string().optional(),
    inputSchema: z.any().optional(),
    outputSchema: z.any().optional(),
    riskClass: RiskClassSchema,
    requiredPermissions: z.array(z.string()).default([]),
    idempotent: z.boolean().default(true),
    networkDependency: NetworkDependencySchema.default('offline_capable'),
    timeoutMsDefault: z.number().positive().default(30_000),
    rateLimit: RateLimitSchema.optional(),
    supportsStreaming: z.boolean().optional(),
  })
  .passthrough();

export const PollIntervalSchema = z.union([
  z.number().positive(),
  z
    .object({
      min: z.number().positive(),
      max: z.number().positive(),
      default: z.number().positive(),
    })
    .superRefine((val, ctx) => {
      if (val.min > val.max) {
        ctx.addIssue({ code: 'custom', message: 'pollIntervalMs.min 不能大于 max', path: ['min'] });
      }
      if (val.default < val.min || val.default > val.max) {
        ctx.addIssue({
          code: 'custom',
          message: 'pollIntervalMs.default 必须满足 min <= default <= max',
          path: ['default'],
        });
      }
    }),
]);

export const EventSpecSchema = z
  .object({
    eventSourceId: z.string(),
    eventType: z.string(),
    payloadSchema: z.any().optional(),
    delivery: z.enum(['poll', 'push_callback', 'subscription']),
    pollIntervalMs: PollIntervalSchema.optional(),
    resumeSupport: z.enum(['cursor', 'since_time', 'none']).default('none'),
    requiredPermissions: z.array(z.string()).default([]),
    networkDependency: NetworkDependencySchema.default('online_optional'),
  })
  .passthrough()
  .superRefine((val, ctx) => {
    const p = val.pollIntervalMs;
    if (p && typeof p === 'object' && (p.min > p.max || p.default < p.min || p.default > p.max)) {
      ctx.addIssue({ code: 'custom', message: 'pollIntervalMs 必须满足 min <= default <= max', path: ['pollIntervalMs'] });
    }
  });

export const ErrorTaxonomyEntrySchema = z
  .object({
    retryable: z.boolean(),
    userActionHint: z.string().optional(),
  })
  .passthrough();

export const ConnectorContractSpecSchema = z
  .object({
    contractVersion: z.literal('1.0'),
    connectorId: z.string().min(1),
    kind: ConnectorKindSchema,
    sandboxTier: SandboxTierSchema,
    platforms: z.array(z.string()).default([]),
    unitDependencies: z.array(z.any()).optional(),
    capabilities: z.array(z.string()).default([]),
    auth: AuthSpecSchema.default({ authType: 'none', credentialSlots: [] }),
    operations: z.array(OperationSpecSchema).default([]),
    events: z.array(EventSpecSchema).default([]),
    errorTaxonomy: z.record(z.string(), ErrorTaxonomyEntrySchema).default({}),
    riskClass: RiskClassSchema.default('read_only'),
    networkDependency: NetworkDependencySchema.default('offline_capable'),
    permissionsDigest: z.string().optional(),
  })
  .passthrough();

export type ConnectorContractSpec = z.infer<typeof ConnectorContractSpecSchema> & {
  permissions?: string[];
  requiredPermissionsSummary?: unknown;
};
export type OperationSpec = z.infer<typeof OperationSpecSchema>;
export type RiskClass = z.infer<typeof RiskClassSchema>;
export type NetworkDependency = z.infer<typeof NetworkDependencySchema>;

export type ConnectorResult =
  | {
      ok: true;
      output: unknown;
      meta?: {
        fetchedAt?: string;
        sourceUrl?: string;
        cacheTtlMs?: number;
        cursor?: string;
        untrustedContent?: boolean;
        [key: string]: unknown;
      };
    }
  | {
      ok: false;
      error: {
        code: string;
        retryable: boolean;
        retryAfterMs?: number;
        messageSafe: string;
        detailRef?: string;
        crashed?: boolean;
        uncertainOutcome?: boolean;
      };
    };

export interface ConnectorExecuteContext {
  signal?: AbortSignal;
  caller?: unknown;
  principalToken?: string;
  permitTicket?: string;
  taskId?: string;
  vault?: any;
  allowedRoots?: string[];
  [key: string]: unknown;
}

export interface ConnectorCapabilityDescriptor {
  capabilityId: string;
  connectorId: string;
  opId: string;
  riskClass: RiskClass;
  sideEffectClass: string;
  requiredPermissions: string[];
  description?: string;
  deliveryClass?: string;
}

export interface ConnectorModule {
  spec: ConnectorContractSpec;
  execute(
    ctx: ConnectorExecuteContext,
    opId: string,
    input: any,
  ): Promise<ConnectorResult>;
  subscribe?: (...args: any[]) => unknown;
  listCapabilityDescriptors?: () => ConnectorCapabilityDescriptor[];
}

export interface CourseEvent {
  courseId: string;
  title: string;
  startAt: string;
  endAt: string;
  location?: string;
  description?: string;
  weekday?: number;
  weekRange?: string;
  teacher?: string;
  rrule?: string;
  timezone?: string;
  uid?: string;
  occurrences?: string[];
}
