import type { SqliteDb, HlcClock } from '@pig/storage';

export const OBJECT_KINDS = [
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
] as const;
export type ObjectKind = (typeof OBJECT_KINDS)[number];

export const ObjectKind = Object.freeze(
  OBJECT_KINDS.reduce(
    (acc, k) => {
      acc[k] = k;
      const pascal = k.charAt(0).toUpperCase() + k.slice(1).replace(/_([a-z])/g, (_, c: string) => c.toUpperCase());
      (acc as Record<string, string>)[pascal] = k;
      return acc;
    },
    {} as Record<string, string>,
  ),
) as Readonly<Record<string, string>> & { [K in ObjectKind]: K };

export const STORAGE_ROLES = ['primary', 'replica', 'cache', 'on_demand', 'external', 'archive'] as const;
export type StorageRole = (typeof STORAGE_ROLES)[number];

export const StorageRole = Object.freeze(
  STORAGE_ROLES.reduce(
    (acc, r) => {
      acc[r] = r;
      const pascal = r.charAt(0).toUpperCase() + r.slice(1);
      (acc as Record<string, string>)[pascal] = r;
      return acc;
    },
    {} as Record<string, string>,
  ),
) as Readonly<Record<string, string>> & { [K in StorageRole]: K };

export type PlacementRole = 'primary' | 'replica' | 'cache';
export type IntegrityState = 'complete' | 'partial' | 'unknown' | 'corrupt';
export type ConflictStatus = 'clean' | 'conflicted';
export const ConflictStatus = { clean: 'clean', conflicted: 'conflicted' } as const;
export type Lifecycle = 'active' | 'archived' | 'deleted_tombstone';

export interface StoragePolicySpec {
  defaultRole?: StorageRole | string;
  replicaCount?: number;
  pinForOfflineTasks?: boolean;
  maxCacheAgeDays?: number;
  preferredReplicaNodes?: string[];
  [key: string]: unknown;
}

export interface ObjectAclSpec {
  allowedPrincipals?: string[];
  readPrincipals?: string[];
  writePrincipals?: string[];
  isPublic?: boolean;
  publicRead?: boolean;
}

export interface NamespaceAclConfig {
  allowedPrincipals: string[];
  publicRead: boolean;
  ownerPrincipalId?: string;
  readPrincipals?: string[];
  writePrincipals?: string[];
  adminPrincipals?: string[];
}

export interface PigObjectMeta {
  objectId: string;
  namespace: string;
  logicalPath: string;
  kind: ObjectKind;
  carrier: 'blob' | 'record_set';
  headVersionId: string;
  mimeType: string;
  sizeBytes: number;
  conflictStatus: ConflictStatus;
  conflictAlternatives?: string[];
  aclOverrideRef?: string;
  tags: string[];
  lifecycle: Lifecycle;
  storagePolicyOverride?: StoragePolicySpec;
  attrs?: Record<string, string | number | boolean>;
  updatedAtHlc: string;
}

export interface RecordPayloadRef {
  recordTable: string;
  recordKey: string;
  rev: number;
  snapshotHash: string;
}

export interface ObjectVersion {
  versionId: string;
  objectId: string;
  parents: string[];
  payloadRef: string | RecordPayloadRef;
  createdBy: { nodeId: string; principalId: string };
  createdAt: string;
  hlc: string;
  message?: string;
  dataBase64?: string;
  namespace?: string;
  sizeBytes?: number;
  mimeType?: string;
  tags?: string[];
  removedTags?: string[];
  deleted?: boolean;
  mergeConflicts?: MergeConflict[];
}

export interface ParsedObjectRef {
  namespace: string;
  objectId: string;
  pinned: boolean;
  versionId?: string;
  versionTag?: string;
  rev?: number;
  memoryId?: string;
}

export interface ManifestRoot {
  namespace: string;
  manifestCommitSeq: number;
  epoch: number;
  prevCommitHash: string;
  rootHash: string;
  bucketHashes: string[];
  aclPolicyHash: string;
  storagePolicyHash: string;
  createdByAuthority: string;
  hlc: string;
  signature: string;
  /** PEM public key that produced `signature` (not part of rootHash formula). */
  signerPublicKeyPem?: string;
}

export interface PlacementSyncInfo {
  versionId: string;
  nodeId: string;
  role: string;
  state: string;
  updatedAt?: string;
}

export interface ManifestChange {
  type?: string;
  action?: string;
  meta?: Partial<PigObjectMeta> & { objectId: string };
  version?: ObjectVersion;
  objectId?: string;
  namespace?: string;
  logicalPath?: string;
  headVersionId?: string;
  lifecycle?: Lifecycle;
  tags?: string[];
  [key: string]: unknown;
}

export interface ManifestProposal {
  namespace: string;
  baseManifestCommitSeq: number;
  baseEpoch: number;
  changes: ManifestChange[];
}

export interface AuthorityTransferCert {
  namespace: string;
  oldAuthorityNodeId: string;
  newAuthorityNodeId: string;
  newEpoch: number;
  epoch: number;
  baseManifestCommitSeq: number;
  certSignature: string;
  signedByUserGrant?: string;
  timestamp: string;
  /** Ed25519 public key (PEM) of the signer that produced certSignature. */
  signerPublicKeyPem?: string;
  warning?: string;
  warnings?: string[];
  force?: boolean;
}

export interface PinRecord {
  pinId: string;
  versionId: string;
  namespace: string;
  holderTaskId: string;
  nodeId: string;
  expiresAt: number;
  objectId?: string;
}

export interface MergeConflict {
  path: string;
  base: unknown;
  ours: unknown;
  theirs: unknown;
}

export interface ReadObjectResult {
  meta: PigObjectMeta;
  version: ObjectVersion;
  data?: Buffer;
  record?: unknown;
  resolvedVersion: string;
  conflictWarning?: string;
  fromStaleManifest?: boolean;
  mergeConflicts?: MergeConflict[];
}

export interface MergeResult {
  versionId: string;
  headVersionId: string;
  baseVersionId?: string;
  version: ObjectVersion;
  meta: PigObjectMeta;
  conflictStatus: ConflictStatus;
  conflictAlternatives?: string[];
  mergeConflicts: MergeConflict[];
  conflicts: MergeConflict[];
  hasConflicts: boolean;
  data?: Buffer;
}

export interface GcReport {
  deletedVersions: string[];
  keptVersions: string[];
  keptReasons: Record<string, string[]>;
}

export interface SearchHit {
  objectId: string;
  namespace: string;
  versionId: string;
  indexedVersionId: string;
  resolvedVersion: string;
  chunkId: string;
  text: string;
  snippet: string;
  score: number;
  rank?: number;
  stale_index?: boolean;
  logicalPath?: string;
  title?: string;
  meta?: PigObjectMeta;
  conflict?: boolean;
  conflictStatus?: ConflictStatus;
  conflictWarning?: string;
}

export interface PolicyLike {
  checkAccess?: (...args: any[]) => any;
  authorize?: (...args: any[]) => Promise<any> | any;
}

export type AuthorizeSyncFn = (
  caller: string,
  action: string,
  namespace: string,
  objectId?: string,
) => boolean | Promise<boolean>;

export type FetchReplicaBlobFn = (ctx: {
  versionId: string;
  sha256Hex: string;
  namespace?: string;
  holders?: Array<{ nodeId: string; role: string; namespace?: string }>;
}) =>
  | Promise<Buffer | Uint8Array | string | null | undefined>
  | Buffer
  | Uint8Array
  | string
  | null
  | undefined;

export interface DataCoreOptions {
  dir?: string;
  nodeId?: string;
  principalId?: string;
  defaultPrincipal?: string;
  acl?: PolicyLike;
  policy?: PolicyLike;
  hlc?: HlcClock;
  db?: SqliteDb;
  eventBus?: { publish?: (...args: any[]) => any };
  emit?: (type: string, payload: unknown) => void;
  embed?: (texts: string[], modelId?: string) => Promise<number[][]> | number[][];
  embedFn?: (texts: string[], modelId?: string) => Promise<number[][]> | number[][];
  embeddingModelId?: string;
  defaultRetentionDays?: number;
  /** Require explicit caller on readObject unless opts.caller supplied (default false for backward compat). */
  requireCallerForReads?: boolean;
  /** Require explicit actor/caller on write paths in addition to defaultPrincipal write ACL. */
  requireCallerForWrites?: boolean;
  /** Verify ACL on every readObject (default true unless opts.verifyAcl === false). */
  verifyAclByDefault?: boolean;
  /** Keep Pinned backlinks retaining target versions from GC (ADR-0034 default true). */
  pinRetain?: boolean;
  recordResolver?: (p: RecordPayloadRef) => unknown;
  fetchReplicaBlob?: FetchReplicaBlobFn;
  getAuthHeaders?: (method: string, urlPath: string, bodyObj?: unknown) => Record<string, string>;
  authorizeSync?: AuthorizeSyncFn;
  requireSyncAuth?: boolean;
  /** Reject or isolate createObject on nodes that are not the namespace authoritative node (default false). */
  enforceNamespaceAuthority?: boolean;
  /** Behavior for non-authority writes on namespaces with another authoritativeNodeId (default local-first pending queue). */
  nonAuthorityWriteMode?: 'reject' | 'unreplicated_branch' | 'pending_branch';
}
