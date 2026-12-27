import { z } from 'zod';
import { DataFlowClassSchema } from '@pig/contract';

export const RiskBandSchema = z.enum(['low', 'medium', 'high']);
export type RiskBand = z.infer<typeof RiskBandSchema>;

export const DecisionTypeSchema = z.enum([
  'auto_allow',
  'policy_allow',
  'require_approval',
  'forbid',
]);
export type DecisionType = z.infer<typeof DecisionTypeSchema>;

export const RiskClassSchema = z.enum([
  'read_only',
  'local_write',
  'external_side_effect',
  'irreversible',
]);
export type RiskClass = z.infer<typeof RiskClassSchema>;

const TTL_DURATION_RE = /^\d+(?:s|m|h|d|w)$/i;
export const DurationSchema = z.union([
  z.enum(['Once', 'Task', 'Session', 'Persistent']),
  z.string().regex(TTL_DURATION_RE),
]);
export type Duration = z.infer<typeof DurationSchema>;

export function parseDurationTtlMs(duration: string): { kind: 'Once' | 'Task' | 'Session' | 'Persistent'; ttlMs?: number } {
  if (duration === 'Once' || duration === 'Task' || duration === 'Session' || duration === 'Persistent') {
    return { kind: duration };
  }
  const m = duration.match(/^(\d+)(s|m|h|d|w)$/i);
  if (m) {
    const mult: Record<string, number> = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000, w: 604_800_000 };
    return { kind: 'Session', ttlMs: Number(m[1]) * mult[m[2].toLowerCase()] };
  }
  return { kind: 'Session' };
}

const PrincipalPatternSchema = z.union([
  z.string(),
  z
    .object({
      type: z.string().optional(),
      id: z.string().optional(),
    })
    .loose(),
]);

export const GrantSpecSchema = z
  .object({
    grantId: z.string().min(1),
    principalPattern: PrincipalPatternSchema,
    capability: z.string().min(1),
    resource: z.union([z.string(), z.array(z.string())]),
    operation: z
      .object({
        maxRows: z.number().optional(),
        allowedMethods: z.array(z.string()).optional(),
        allowedCommands: z.array(z.string()).optional(),
      })
      .optional(),
    node: z
      .union([
        z.enum(['local_only', 'lan_only', 'any_in_trusted_grid']),
        z.object({ nodeIds: z.array(z.string()) }),
      ])
      .optional(),
    duration: DurationSchema,
    dataFlow: DataFlowClassSchema.optional(),
    limits: z
      .object({
        maxCalls: z.number().optional(),
        maxTokens: z.number().optional(),
        maxCostUsdMicro: z.number().optional(),
        maxEnergyWhMilli: z.number().optional(),
        maxConcurrent: z.number().optional(),
      })
      .optional(),
    purpose: z.union([z.string(), z.array(z.string())]).optional(),
    taskId: z.string().optional(),
    sessionId: z.string().optional(),
    createdAt: z.union([z.string(), z.number()]),
    expiresAt: z.union([z.number(), z.string()]).optional(),
    revokedAt: z.union([z.number(), z.string()]).optional(),
    signature: z.string().optional(),
  })
  .loose();

export type GrantSpec = z.infer<typeof GrantSpecSchema>;

export const ExecutionPermitSchema = z
  .object({
    permitId: z.string().min(1),
    principal: z.union([
      z.string(),
      z.object({ type: z.string(), id: z.string() }).loose(),
    ]),
    action: z.string().min(1),
    resourceRef: z.string().optional(),
    canonicalParamsHash: z.string().min(1),
    normalizedParams: z.unknown().optional(),
    scopeConstraints: z.unknown().optional(),
    aud: z.union([z.string(), z.array(z.string())]).optional(),
    permitBatchId: z.string().optional(),
    expiresAt: z.number(),
    maxUses: z.number().int().positive(),
    usedCount: z.number().int().nonnegative().optional(),
    issuerPubKey: z.string().optional(),
    signature: z.string().min(1),
  })
  .loose();

export type ExecutionPermit = z.infer<typeof ExecutionPermitSchema>;

export const AiRiskAssessmentSchema = z.object({
  intentAlignmentMilli: z.number().int().min(0).max(1000),
  suggestedRiskDelta: z.preprocess(
    (v) =>
      typeof v === 'number' && Number.isFinite(v)
        ? Math.min(300, Math.max(-100, Math.round(v)))
        : v,
    z.number().int().min(-100).max(300),
  ),
  concernTags: z.array(z.string()),
  reasonSummary: z.string(),
});

export type AiRiskAssessment = z.infer<typeof AiRiskAssessmentSchema>;

export const CapabilityTokenConstraintsSchema = z.object({
  notBefore: z.number().optional(),
  expiresAt: z.number(),
  aud: z.union([z.string(), z.array(z.string())]),
});

export interface CapabilityToken {
  issuerPubKey: string;
  subjectPubKey: string;
  capabilities: string[];
  resourcePrefixes?: string[];
  constraints: z.infer<typeof CapabilityTokenConstraintsSchema>;
  budgets?: Record<string, number>;
  nonce: string;
  proofChain: CapabilityToken[];
  signature: string;
  keyId?: string;
}

export interface CedarEvaluationInput {
  principal: string | { type: string; id: string };
  action: string;
  resource: string | { type: string; id: string };
  context?: Record<string, unknown>;
  resourceParents?: string[];
}

export interface CedarEvaluationResult {
  decision: 'allow' | 'deny';
  allowed: boolean;
  failClosed: boolean;
  cedarDecision: 'allow' | 'deny';
  errors: string[];
  matchedPolicyIds: string[];
  reason: string[];
}

export interface RiskAssessmentInput {
  riskClass: RiskClass;
  action: string;
  params?: unknown;
  targetDeployment?: string;
  sensitivityLevel?: number;
  paramsContainUntrusted?: boolean;
  reversible?: boolean;
  blastRadiusCount?: number;
  budgetRemaining?: number;
  thresholds?: { lowMax?: number; highMax?: number };
  aiAssessment?:
    | unknown
    | {
        aiAvailable: false;
      };
}

export interface RiskAssessmentResult {
  riskScore: number;
  riskBand: RiskBand;
  decision: DecisionType;
  reasons: string[];
}

export const AuthorizeRequestSchema = z
  .object({
    principal: z.union([
      z.string(),
      z.object({ type: z.string(), id: z.string() }).loose(),
    ]),
    action: z.string().min(1),
    resource: z.string(),
    context: z.record(z.string(), z.unknown()).optional(),
    params: z.unknown().optional(),
    riskClass: RiskClassSchema.optional(),
    permitTicket: z.union([z.string(), ExecutionPermitSchema]).optional(),
    expectedAud: z.string().optional(),
    targetDeployment: z.string().optional(),
    sensitivityLevel: z.number().optional(),
    paramsContainUntrusted: z.boolean().optional(),
    aiAssessment: z.unknown().optional(),
    reversible: z.boolean().optional(),
    taskId: z.string().optional(),
    attemptId: z.string().optional(),
    sessionId: z.string().optional(),
  })
  .loose();

export interface AuthorizeRequest {
  principal: { type: string; id: string } | string;
  action: string;
  resource: string;
  context?: Record<string, unknown>;
  params?: unknown;
  riskClass?: RiskClass;
  permitTicket?: string | ExecutionPermit;
  expectedAud?: string;
  targetDeployment?: string;
  sensitivityLevel?: number;
  paramsContainUntrusted?: boolean;
  aiAssessment?: unknown;
  reversible?: boolean;
  taskId?: string;
  attemptId?: string;
  sessionId?: string;
  skipPermitPrecheck?: boolean;
  /** 仅由 CapabilityGateway 设置：允许本地低风险只读与中风险 local_write 基线放行（仍审计、查急停与 Cedar forbid）。 */
  allowLocalBaseline?: boolean;
}

export interface AuthorizeResult {
  decision: DecisionType;
  allowed: boolean;
  riskBand: RiskBand;
  riskScore: number;
  reason: string;
  grantId?: string;
  auditSeq: number;
}
