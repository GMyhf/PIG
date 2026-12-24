import { randomBytes } from 'node:crypto';
import { z } from 'zod';

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
let lastUlidTime = -1;
let lastRandom: number[] = [];

function encodeTime(time: number): string {
  let out = '';
  for (let i = 0; i < 10; i++) {
    out = CROCKFORD[time % 32] + out;
    time = Math.floor(time / 32);
  }
  return out;
}

export function ulid(): string {
  const now = Date.now();
  if (now === lastUlidTime) {
    for (let i = lastRandom.length - 1; i >= 0; i--) {
      lastRandom[i] = (lastRandom[i] + 1) & 0xff;
      if (lastRandom[i] !== 0) break;
    }
  } else {
    lastUlidTime = now;
    lastRandom = Array.from(randomBytes(10)); // 80 random bits -> 16 base32 chars
  }
  let bits = '';
  for (const b of lastRandom) bits += b.toString(2).padStart(8, '0');
  let randStr = '';
  for (let i = 0; i < 16; i++) {
    const slice = bits.slice(i * 5, i * 5 + 5);
    randStr += CROCKFORD[parseInt(slice, 2)];
  }
  return encodeTime(now) + randStr;
}

export function newId(prefix: string): string {
  return `${prefix}_${ulid()}`;
}

export const PrincipalTypeSchema = z.enum(['user', 'agent', 'plugin', 'core', 'connector', 'system']);
export type PrincipalType = z.infer<typeof PrincipalTypeSchema>;

export const CallerInfoSchema = z.object({
  nodeId: z.string(),
  principalType: PrincipalTypeSchema,
  principalId: z.string(),
  taskId: z.string().optional(),
  sessionId: z.string().optional(),
  allowedPurposes: z.array(z.string()).optional(),
}).passthrough();
export type CallerInfo = z.infer<typeof CallerInfoSchema>;

export const DataFlowClassSchema = z.union([
  z.literal('owned_nodes_only'),
  z.literal('trusted_lan'),
  z.object({ kind: z.literal('approved_cloud_providers'), providers: z.array(z.string()) }).passthrough(),
  z.object({ kind: z.literal('explicit_urls'), urls: z.array(z.string()) }).passthrough(),
]);
export type DataFlowClass = z.infer<typeof DataFlowClassSchema>;
export type DataFlowRule = DataFlowClass;

export const DeploymentTargetSchema = z.enum(['local', 'lan', 'cloud', 'external_web']);
export type DeploymentTarget = z.infer<typeof DeploymentTargetSchema>;

export interface DataFlowTarget {
  deployment: DeploymentTarget | string;
  origin?: string;
  isOwnedNode: boolean;
  providerId?: string;
  trustedLan?: boolean;
  inTrustedLan?: boolean;
}

export function evaluateDataFlow(rule: DataFlowClass | string | undefined, target: DataFlowTarget): 'allow' | 'deny' {
  const owned = target.isOwnedNode === true;
  if (!rule) return owned ? 'allow' : 'deny';
  if (rule === 'owned_nodes_only') {
    return owned ? 'allow' : 'deny';
  }
  if (rule === 'trusted_lan') {
    if (owned) return 'allow';
    if (target.deployment === 'lan' && target.trustedLan !== false && target.inTrustedLan !== false) return 'allow';
    return 'deny';
  }
  if (typeof rule === 'object' && rule !== null) {
    if (rule.kind === 'approved_cloud_providers') {
      if (owned) return 'allow';
      return target.deployment === 'cloud' && typeof target.providerId === 'string' && rule.providers.includes(target.providerId)
        ? 'allow'
        : 'deny';
    }
    if (rule.kind === 'explicit_urls') {
      if (owned) return 'allow';
      const origin = target.origin ?? '';
      if (!origin) return 'deny';
      return rule.urls.some((u) => origin === u || origin.startsWith(u)) ? 'allow' : 'deny';
    }
  }
  return 'deny';
}
