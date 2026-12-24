import { canonicalJsonStringify } from '@pig/storage';
import type { MergeConflict } from './types.js';

function escapeSeg(seg: string): string {
  return seg.replace(/~/g, '~0').replace(/\//g, '~1');
}
function unescapeSeg(seg: string): string {
  return seg.replace(/~1/g, '/').replace(/~0/g, '~');
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function deepEq(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === undefined || b === undefined) return false;
  try {
    return canonicalJsonStringify(a) === canonicalJsonStringify(b);
  } catch {
    return false;
  }
}

function flatten(value: unknown, ptr: string, out: Map<string, unknown>): void {
  if (isPlainObject(value)) {
    const keys = Object.keys(value);
    if (keys.length === 0) out.set(ptr, {});
    for (const k of keys) flatten(value[k], `${ptr}/${escapeSeg(k)}`, out);
    return;
  }
  if (Array.isArray(value)) {
    if (value.length === 0) out.set(ptr, []);
    for (let i = 0; i < value.length; i++) flatten(value[i], `${ptr}/${i}`, out);
    return;
  }
  out.set(ptr, value === undefined ? null : value);
}

export interface JsonMergeResult {
  value: unknown;
  mergeConflicts: MergeConflict[];
}

export function mergeJson3(base: unknown, ours: unknown, theirs: unknown): JsonMergeResult {
  const bm = new Map<string, unknown>();
  const om = new Map<string, unknown>();
  const tm = new Map<string, unknown>();
  flatten(base, '', bm);
  flatten(ours, '', om);
  flatten(theirs, '', tm);

  const allPaths = new Set<string>([...bm.keys(), ...om.keys(), ...tm.keys()]);
  const merged = new Map<string, unknown>();
  const conflicts: MergeConflict[] = [];

  for (const p of allPaths) {
    const hasB = bm.has(p);
    const hasO = om.has(p);
    const hasT = tm.has(p);
    const b = bm.get(p);
    const o = om.get(p);
    const t = tm.get(p);
    const sameOT = hasO === hasT && (!hasO || deepEq(o, t));
    const sameOB = hasO === hasB && (!hasO || deepEq(o, b));
    const sameTB = hasT === hasB && (!hasT || deepEq(t, b));

    if (sameOT) {
      if (hasO) merged.set(p, o);
    } else if (sameOB) {
      if (hasT) merged.set(p, t);
    } else if (sameTB) {
      if (hasO) merged.set(p, o);
    } else {
      conflicts.push({
        path: p || '/',
        base: hasB ? b : null,
        ours: hasO ? o : null,
        theirs: hasT ? t : null,
      });
      // Keep slot present so arrays do not collapse holes on conflicting indices.
      const slot = hasO ? o : hasT ? t : b;
      merged.set(p, isPlainObject(slot) || Array.isArray(slot) ? slot : { __conflict__: { base: hasB ? b : null, ours: hasO ? o : null, theirs: hasT ? t : null } });
    }
  }

  // Build child pointer index
  const childrenMap = new Map<string, Set<string>>();
  for (const p of merged.keys()) {
    if (p === '') continue;
    const lastSlash = p.lastIndexOf('/');
    const parent = lastSlash <= 0 ? '' : p.slice(0, lastSlash);
    const seg = lastSlash <= 0 ? p.slice(1) : p.slice(lastSlash + 1);
    if (!childrenMap.has(parent)) childrenMap.set(parent, new Set());
    childrenMap.get(parent)!.add(seg);
  }

  function build(ptr: string): unknown {
    if (merged.has(ptr)) {
      const v = merged.get(ptr)!;
      if (isPlainObject(v) && '__conflict__' in v) return v;
      // Still check children in case leaf override replaced container
      if (!childrenMap.has(ptr)) return v;
    }
    const kids = childrenMap.get(ptr);
    if (!kids) return merged.has(ptr) ? merged.get(ptr) : {};
    const segs = [...kids];
    const isArr = segs.every((s) => /^\d+$/.test(s));
    if (isArr) {
      segs.sort((a, b) => Number(a) - Number(b));
      return segs.map((s) => build(`${ptr}/${s}`));
    }
    segs.sort();
    const obj: Record<string, unknown> = {};
    for (const s of segs) obj[unescapeSeg(s)] = build(`${ptr}/${escapeSeg(s)}`);
    return obj;
  }

  let value = build('');
  if (conflicts.length > 0) {
    if (isPlainObject(value)) {
      value = { ...value, __conflict__: conflicts.map((c) => ({ ...c })) };
    } else {
      value = { __conflict__: conflicts.map((c) => ({ ...c })), value };
    }
  }
  return { value, mergeConflicts: conflicts };
}
