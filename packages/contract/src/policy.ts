import { z } from 'zod';
import { DataFlowClassSchema, PrincipalTypeSchema } from './common.js';

export const RiskBandSchema = z.enum(['low', 'medium', 'high']);
export type RiskBand = z.infer<typeof RiskBandSchema>;

export const DecisionTypeSchema = z.enum(['auto_allow', 'policy_allow', 'require_approval', 'forbid']);
export type DecisionType = z.infer<typeof DecisionTypeSchema>;

export const RiskClassSchema = z.enum(['read_only', 'local_write', 'external_side_effect', 'irreversible']);
export type RiskClass = z.infer<typeof RiskClassSchema>;

export const DurationSchema = z.enum(['Once', 'Task', 'Session', 'Persistent']);
export type Duration = z.infer<typeof DurationSchema>;

export const ActorSchema = z.object({
  type: PrincipalTypeSchema.or(z.string()),
  id: z.string(),
  nodeId: z.string().optional(),
  displayName: z.string().optional(),
}).passthrough();
export type Actor = z.infer<typeof ActorSchema>;

export type RiskTier = RiskBand | 'critical';
export type RiskDecision = DecisionType;

export const FieldMetaSchema = z.object({
  quality: z.enum(['measured', 'estimated', 'unknown']),
  source: z.string(),
}).passthrough();
export type FieldMeta = z.infer<typeof FieldMetaSchema>;

const nullableMetric = () => z.object({ value: z.number().nullable(), meta: FieldMetaSchema }).passthrough();

export const PowerSnapshotSchema = z.object({
  timestamp: z.string().optional().default(() => new Date().toISOString()),
  socPercent: z.number().min(0).max(100),
  isCharging: z.boolean(),
  temperatureC: z.number().optional(),
  wattDrawEstimate: z.number().optional(),
  source: z.string(),
  metadata: z.record(z.string(), z.unknown()).optional(),
  // Rich fields used by Calc/Energy design docs (optional for backward compatibility)
  nodeId: z.string().optional(),
  collectedAt: z.string().optional(),
  expiresAt: z.string().optional(),
  powerSource: z.enum(['ac', 'battery', 'usb', 'wireless', 'dock', 'unknown']).optional(),
  chargingState: z.enum(['charging', 'discharging', 'full', 'not_charging', 'unknown']).optional(),
  netDischarging: z.boolean().optional(),
  batteryPercent: nullableMetric().optional(),
  availableEnergyWh: nullableMetric().optional(),
  usableFullCapacityWh: nullableMetric().optional(),
  dischargeWatts: nullableMetric().optional(),
  estimatedRuntimeSec: nullableMetric().optional(),
  adapterOrInputQuality: z.enum(['adequate', 'limited', 'unknown']).optional(),
  batterySaverOn: z.boolean().nullable().optional(),
  capacityLevel: z.enum(['critical', 'low', 'normal', 'high', 'full', 'unknown']).optional(),
  thermal: z.object({
    status: z.enum(['nominal', 'fair', 'serious', 'critical', 'unknown']),
    tempC: z.number().nullable(),
    quality: z.enum(['measured', 'estimated', 'unknown']),
  }).passthrough().optional(),
  health: z.object({
    cycleCount: z.number().nullable(),
    fullChargeDesignRatio: z.number().nullable(),
  }).passthrough().optional(),
  systemLoad: z.object({
    cpuUtil: z.number().nullable(),
    gpuUtil: z.number().nullable(),
    memAvailableBytes: z.number().nullable(),
  }).passthrough().optional(),
}).passthrough();
export type PowerSnapshot = z.infer<typeof PowerSnapshotSchema>;

export const EnergyBudgetSchema = z.object({
  nodeId: z.string().optional(),
  reservePercent: z.number().min(0).max(1).default(0.2),
  availableWh: z.number().optional(),
  reserveWh: z.number().optional(),
  committedWh: z.number().optional(),
  allocatableWh: z.number().optional(),
  maxTaskWh: z.number().optional(),
  maxBudgetWattMs: z.number().optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
}).passthrough();
export type EnergyBudget = z.infer<typeof EnergyBudgetSchema>;

export const ComputeProfileSchema = z.object({
  cpuThreadsDefault: z.number().int().default(1),
  estimatedRamMb: z.number().default(256),
  loadWattsHint: z.number().optional(),
}).passthrough();
export type ComputeProfile = z.infer<typeof ComputeProfileSchema>;

export interface ComputeUnitSpec<TIn = any, TOut = any> {
  readonly unitId: string;
  readonly capabilityId: string;
  readonly modelKey?: string;
  computeProfile: ComputeProfile;
  validateInput(input: unknown): TIn;
  run(input: TIn, ctx: { signal: AbortSignal; modelDir?: string; [key: string]: any }): Promise<TOut>;
}

export const CapabilityDescriptorSchema = z.object({
  capabilityId: z.string(),
  version: z.string(),
  unitId: z.string().optional(),
  nodeId: z.string().optional(),
  computeProfile: ComputeProfileSchema.optional(),
  tags: z.array(z.string()).optional(),
  supportsOffline: z.boolean().optional(),
  localOnly: z.boolean().optional(),
  estimatedRamMb: z.number().optional(),
  owner: z.object({ kind: z.string(), id: z.string() }).passthrough().optional(),
  providedBy: z.array(z.object({ nodeId: z.string(), instanceId: z.string() }).passthrough()).optional(),
  inputSchema: z.record(z.string(), z.unknown()).optional(),
  outputSchema: z.record(z.string(), z.unknown()).optional(),
  streaming: z.string().optional(),
  networkDependency: z.string().optional(),
  requiredPermissions: z.array(z.string()).optional(),
  resourceHints: z.record(z.string(), z.unknown()).optional(),
  partitionPolicy: z.string().optional(),
  riskClass: RiskClassSchema.optional(),
}).passthrough();
export type CapabilityDescriptor = z.infer<typeof CapabilityDescriptorSchema>;

export const ProviderConfigSchema = z.object({
  providerId: z.string(),
  type: z.enum(['openai-compatible', 'anthropic']),
  baseUrl: z.string(),
  models: z.array(z.string()),
  credentialRef: z.string().optional(),
  dataFlow: DataFlowClassSchema.optional(),
  isOwnedEndpoint: z.boolean().optional(),
  timeoutMs: z.number().optional(),
  enabled: z.boolean().optional(),
}).passthrough();
export type ProviderConfig = z.infer<typeof ProviderConfigSchema>;

export interface ProviderTarget {
  providerId: string;
  modelId: string;
  deployment: 'local' | 'lan' | 'cloud' | 'external_web';
  contextWindow: number;
  available: boolean;
  reason?: string;
  origin?: string;
  [key: string]: any;
}

export const GrantSpecSchema = z.object({
  grantId: z.string(),
  principalPattern: z.union([z.string(), z.object({ type: z.string().optional(), id: z.string().optional() }).passthrough()]),
  capability: z.string(),
  resource: z.union([z.string(), z.array(z.string())]),
  operation: z.object({
    maxRows: z.number().optional(),
    allowedMethods: z.array(z.string()).optional(),
    allowedCommands: z.array(z.string()).optional(),
  }).passthrough().optional(),
  node: z.union([z.enum(['local_only', 'lan_only', 'any_in_trusted_grid']), z.object({ nodeIds: z.array(z.string()) }).passthrough()]).optional(),
  duration: DurationSchema,
  dataFlow: DataFlowClassSchema.optional(),
  limits: z.object({
    maxCalls: z.number().optional(),
    maxTokens: z.number().optional(),
    maxCostUsdMicro: z.number().optional(),
    maxEnergyWhMilli: z.number().optional(),
    maxConcurrent: z.number().optional(),
  }).passthrough().optional(),
  purpose: z.string().optional(),
  createdAt: z.string(),
  expiresAt: z.string().optional(),
  revokedAt: z.string().optional(),
  signature: z.string().optional(),
}).passthrough();
export type GrantSpec = z.infer<typeof GrantSpecSchema>;
export type Grant = GrantSpec;

export const ExecutionPermitSchema = z.object({
  permitId: z.string(),
  principal: z.union([z.string(), ActorSchema]).optional(),
  action: z.string(),
  resourceRef: z.string().optional(),
  canonicalParamsHash: z.string(),
  normalizedParams: z.unknown().optional(),
  scopeConstraints: z.record(z.string(), z.unknown()).optional(),
  aud: z.string().optional(),
  permitBatchId: z.string().optional(),
  expiresAt: z.number(),
  maxUses: z.number().int(),
  usedCount: z.number().int().optional(),
  signature: z.string(),
}).passthrough();
export type ExecutionPermit = z.infer<typeof ExecutionPermitSchema>;

export interface CapabilityToken {
  issuerPubKey: string;
  issuerPubKeyPem?: string;
  subjectPubKey: string;
  capabilities: string[];
  resourcePrefixes?: string[];
  constraints: { notBefore?: number; expiresAt: number; aud: string | string[] };
  budgets?: Record<string, number>;
  nonce: string;
  proofChain: CapabilityToken[];
  signature: string;
  [key: string]: unknown;
}

export interface AuthzRequest {
  principal: { type: string; id: string; [key: string]: any };
  action: string;
  resource: string;
  context?: Record<string, unknown>;
  params?: unknown;
  riskClass?: RiskClass;
  permitTicket?: string | ExecutionPermit;
  expectedAud?: string;
  [key: string]: any;
}

export interface AuthzDecision {
  decision: DecisionType;
  allowed: boolean;
  riskBand?: RiskBand;
  riskScore?: number;
  reason: string;
  grantId?: string;
  auditSeq?: number;
  [key: string]: any;
}

export const InvokeOptionsSchema = z.object({
  signal: z.custom<AbortSignal>().optional(),
  caller: z.unknown().optional(),
  timeoutMs: z.number().optional(),
  targetNodeId: z.string().optional(),
  permitTicket: z.string().optional(),
}).passthrough();

export interface InvokeOptions {
  signal?: AbortSignal;
  caller?: unknown;
  timeoutMs?: number;
  targetNodeId?: string;
  permitTicket?: string;
  [key: string]: any;
}

export interface CloudEventInput {
  type: string;
  source: string;
  subject?: string;
  data?: unknown;
  id?: string;
  time?: string;
  [key: string]: any;
}

export interface CloudEvent {
  specversion: string;
  id: string;
  source: string;
  type: string;
  subject?: string;
  time: string;
  datacontenttype?: string;
  data?: unknown;
  [key: string]: any;
}
