import { sha256Hex } from '@pig/storage';
import type { ParsedObjectRef } from './types.js';
import { pigError } from './errors.js';

export function parseObjectRef(input: string | ParsedObjectRef | { namespace?: string; objectId: string; versionId?: string }): ParsedObjectRef {
  if (input && typeof input === 'object') {
    const obj = input as { namespace?: string; objectId: string; versionId?: string; pinned?: boolean };
    if (typeof obj.objectId === 'string' && typeof obj.namespace === 'string') {
      const out: ParsedObjectRef = {
        namespace: obj.namespace,
        objectId: obj.objectId,
        pinned: obj.pinned ?? obj.versionId !== undefined,
      };
      if (obj.versionId !== undefined) out.versionId = obj.versionId;
      return out;
    }
  }
  if (typeof input !== 'string') {
    throw pigError('PIG_INVALID_ARGUMENT', 'ObjectRef must be a string URI');
  }
  const ref = input.trim();
  if (!ref) throw pigError('PIG_INVALID_ARGUMENT', 'ObjectRef is empty');
  if (!ref.startsWith('pig://')) {
    throw pigError('PIG_INVALID_ARGUMENT', `Invalid ObjectRef: expected pig:// URI, got ${ref}`);
  }
  const rest = ref.slice('pig://'.length);
  const slash = rest.indexOf('/');
  if (slash <= 0 || slash === rest.length - 1) {
    throw pigError('PIG_INVALID_ARGUMENT', `Invalid ObjectRef (missing namespace or objectId): ${ref}`);
  }
  const namespace = rest.slice(0, slash);
  let pathPart = rest.slice(slash + 1);
  const atIdx = pathPart.lastIndexOf('@');
  let tag: string | undefined;
  if (atIdx >= 0) {
    tag = pathPart.slice(atIdx + 1);
    pathPart = pathPart.slice(0, atIdx);
  }
  let objectId = pathPart;
  let memoryId: string | undefined;
  if (namespace === 'memories' && pathPart.startsWith('memory/') && pathPart.length > 'memory/'.length) {
    memoryId = pathPart.slice('memory/'.length);
    objectId = memoryId;
  }
  if (!objectId || !tag || tag.length === 0) {
    if (atIdx >= 0 && tag !== undefined && tag.length === 0) {
      throw pigError('PIG_INVALID_ARGUMENT', `Invalid ObjectRef (empty version tag): ${ref}`);
    }
    const out: ParsedObjectRef = { namespace, objectId, pinned: false };
    if (memoryId !== undefined) out.memoryId = memoryId;
    return out;
  }
  const out: ParsedObjectRef = { namespace, objectId, pinned: true };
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
  if (memoryId !== undefined) out.memoryId = memoryId;
  return out;
}

export function makeFloatingRef(namespace: string, objectId: string): string {
  return `pig://${namespace}/${objectId}`;
}

export function makePinnedRef(namespace: string, objectId: string, versionIdOrRev: string | number): string {
  const s = String(versionIdOrRev);
  if (s.startsWith('sha256:')) return `pig://${namespace}/${objectId}@${s}`;
  if (s.startsWith('v') && s.length > 1) return `pig://${namespace}/${objectId}@${s}`;
  return `pig://${namespace}/${objectId}@v${s}`;
}

export function bucketIndex(objectId: string): number {
  const hex = sha256Hex(Buffer.from(String(objectId), 'utf8')).replace(/^sha256:/, '');
  return parseInt(hex.slice(0, 2), 16);
}

export function bucketFileHex(index: number): string {
  return index.toString(16).padStart(2, '0');
}

export function addPathSuffix(logicalPath: string, n: number): string {
  const slash = logicalPath.lastIndexOf('/');
  const dir = slash >= 0 ? logicalPath.slice(0, slash + 1) : '';
  const name = slash >= 0 ? logicalPath.slice(slash + 1) : logicalPath;
  const dot = name.lastIndexOf('.');
  if (dot > 0) {
    return `${dir}${name.slice(0, dot)} (${n})${name.slice(dot)}`;
  }
  return `${dir}${name} (${n})`;
}

export function normalizePrincipal(principal: unknown): string {
  if (typeof principal === 'string') return principal;
  if (principal && typeof principal === 'object') {
    const p = principal as Record<string, unknown>;
    for (const key of ['principalId', 'id', 'userId', 'sub', 'name']) {
      if (typeof p[key] === 'string' && (p[key] as string).length > 0) return p[key] as string;
    }
  }
  return '';
}

export function principalFromActor(actor: unknown, fallback = 'system'): string {
  const id = normalizePrincipal(actor);
  return id || fallback;
}
