import { z } from 'zod';
import { PigException } from './errors.js';

export const ObjectKindSchema = z.enum([
  'document',
  'note',
  'image',
  'audio',
  'video',
  'web_snapshot',
  'dataset',
  'checkpoint',
  'package',
  'external_link',
  'structured_record',
]);
export type ObjectKind = z.infer<typeof ObjectKindSchema>;

export const StorageRoleSchema = z.enum(['primary', 'replica', 'cache', 'on_demand', 'external', 'archive']);
export type StorageRole = z.infer<typeof StorageRoleSchema>;

export const ConflictStatusSchema = z.enum(['clean', 'conflicted']);
export type ConflictStatus = z.infer<typeof ConflictStatusSchema>;

export const ObjectLifecycleSchema = z.enum(['active', 'archived', 'deleted_tombstone']);
export type ObjectLifecycle = z.infer<typeof ObjectLifecycleSchema>;

export const ObjectRefSchema = z.string().min(1);
export type ObjectRef = string;

export interface ParsedObjectRef {
  namespace: string;
  objectId: string;
  pinned: boolean;
  versionId?: string;
  versionTag?: string;
  rev?: number;
  memoryId?: string;
}

export function parseObjectRef(ref: string): ParsedObjectRef {
  if (typeof ref !== 'string' || !ref.startsWith('pig://')) {
    throw new PigException('PIG_INVALID_ARGUMENT', `Invalid ObjectRef: expected pig:// URI`);
  }
  const rest = ref.slice('pig://'.length);
  const firstSlash = rest.indexOf('/');
  if (firstSlash <= 0) {
    throw new PigException('PIG_INVALID_ARGUMENT', `Invalid ObjectRef: missing namespace or objectId`);
  }
  let namespace = rest.slice(0, firstSlash);
  let pathAndTag = rest.slice(firstSlash + 1);
  const atIdx = pathAndTag.indexOf('@');
  let tag: string | undefined;
  if (atIdx >= 0) {
    tag = pathAndTag.slice(atIdx + 1);
    pathAndTag = pathAndTag.slice(0, atIdx);
  }
  let objectId = pathAndTag;
  let memoryId: string | undefined;
  if (namespace === 'memories' && pathAndTag.startsWith('memory/') && pathAndTag.length > 'memory/'.length) {
    memoryId = pathAndTag.slice('memory/'.length);
    objectId = memoryId;
  }
  if (!namespace || !objectId) {
    throw new PigException('PIG_INVALID_ARGUMENT', `Invalid ObjectRef: empty namespace or objectId`);
  }
  const out: ParsedObjectRef = { namespace, objectId, pinned: tag !== undefined && tag.length > 0 };
  if (out.pinned && tag !== undefined) {
    if (tag.startsWith('sha256:')) {
      out.versionId = tag;
      out.versionTag = tag;
    } else if (tag.startsWith('v') && tag.length > 1) {
      const inner = tag.slice(1);
      out.versionTag = inner;
      if (/^\d+$/.test(inner)) out.rev = Number(inner);
      else out.versionId = inner;
    } else {
      out.versionTag = tag;
      out.versionId = tag;
      if (/^\d+$/.test(tag)) out.rev = Number(tag);
    }
  }
  if (memoryId !== undefined) out.memoryId = memoryId;
  return out;
}

export function makeFloatingRef(ns: string, id: string): ObjectRef {
  return `pig://${ns}/${id}`;
}

export function makePinnedRef(ns: string, id: string, versionIdOrRev: string | number): ObjectRef {
  const s = String(versionIdOrRev);
  if (s.startsWith('sha256:')) return `pig://${ns}/${id}@${s}`;
  if (s.startsWith('v')) return `pig://${ns}/${id}@${s}`;
  return `pig://${ns}/${id}@v${s}`;
}

export const StoragePolicySpecSchema = z.object({
  preferredRoles: z.array(StorageRoleSchema).optional(),
  minReplicas: z.number().int().optional(),
  pinByDefault: z.boolean().optional(),
  retentionDays: z.number().optional(),
  preferredNodes: z.array(z.string()).optional(),
  archiveAfterDays: z.number().optional(),
}).passthrough();
export type StoragePolicySpec = z.infer<typeof StoragePolicySpecSchema>;

export const PigObjectMetaSchema = z.object({
  objectId: z.string(),
  namespace: z.string(),
  logicalPath: z.string(),
  kind: ObjectKindSchema,
  carrier: z.enum(['blob', 'record_set']).default('blob'),
  headVersionId: z.string().optional().default(''),
  mimeType: z.string().default('application/octet-stream'),
  sizeBytes: z.number().int().nonnegative().default(0),
  conflictStatus: ConflictStatusSchema.default('clean'),
  conflictAlternatives: z.array(z.string()).optional(),
  aclOverrideRef: z.string().optional(),
  tags: z.array(z.string()).default([]),
  lifecycle: ObjectLifecycleSchema.default('active'),
  storagePolicyOverride: StoragePolicySpecSchema.optional(),
  attrs: z.record(z.string(), z.unknown()).optional(),
  updatedAtHlc: z.string().optional().default(''),
  acl: z.unknown().optional(),
}).passthrough();
export type PigObjectMeta = z.infer<typeof PigObjectMetaSchema>;

export const ObjectVersionSchema = z.object({
  versionId: z.string(),
  objectId: z.string(),
  namespace: z.string().optional(),
  parents: z.array(z.string()).default([]),
  payloadRef: z.union([
    z.string(),
    z.object({
      recordTable: z.string(),
      recordKey: z.string(),
      rev: z.number(),
      snapshotHash: z.string().optional(),
    }).passthrough(),
  ]).optional(),
  createdBy: z.object({ nodeId: z.string(), principalId: z.string() }).passthrough().optional(),
  createdAt: z.string().optional(),
  hlc: z.string().optional(),
  message: z.string().optional(),
  dataBase64: z.string().optional(),
}).passthrough();
export type ObjectVersion = z.infer<typeof ObjectVersionSchema> & {
  payloadRef: string | { recordTable: string; recordKey: string; rev: number; snapshotHash?: string };
};

export const ManifestRootSchema = z.object({
  namespace: z.string(),
  manifestCommitSeq: z.number().int(),
  epoch: z.number().int(),
  prevCommitHash: z.string(),
  rootHash: z.string(),
  bucketHashes: z.array(z.string()),
  aclPolicyHash: z.string(),
  storagePolicyHash: z.string(),
  createdByAuthority: z.string(),
  hlc: z.string(),
  signature: z.string(),
}).passthrough();
export type ManifestRoot = z.infer<typeof ManifestRootSchema>;

export const PlacementSchema = z.object({
  namespace: z.string(),
  versionId: z.string(),
  nodeId: z.string(),
  role: z.enum(['primary', 'replica', 'cache']),
  state: z.enum(['complete', 'partial', 'unknown', 'corrupt']),
  updatedAt: z.string(),
}).passthrough();
export type Placement = z.infer<typeof PlacementSchema>;
