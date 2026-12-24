interface Hunk {
  start: number;
  end: number;
  lines: string[];
}

interface TaggedHunk extends Hunk {
  side: 'ours' | 'theirs';
}

/**
 * LCS-based line diff producing replacement hunks over `base` line indices.
 */
export function diffHunks(base: string[], variant: string[]): Hunk[] {
  let prefix = 0;
  while (prefix < base.length && prefix < variant.length && base[prefix] === variant[prefix]) prefix++;
  let suffix = 0;
  while (
    suffix < base.length - prefix &&
    suffix < variant.length - prefix &&
    base[base.length - 1 - suffix] === variant[variant.length - 1 - suffix]
  ) {
    suffix++;
  }
  const a = base.slice(prefix, base.length - suffix);
  const b = variant.slice(prefix, variant.length - suffix);
  if (a.length === 0 && b.length === 0) return [];
  const m = a.length;
  const n = b.length;
  if (m * n > 4_000_000) {
    return [{ start: prefix, end: prefix + m, lines: b }];
  }
  // DP LCS lengths table (Uint32Array rows)
  const width = n + 1;
  const dp = new Uint32Array((m + 1) * width);
  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      dp[i * width + j] = a[i] === b[j] ? dp[(i + 1) * width + j + 1] + 1 : Math.max(dp[(i + 1) * width + j], dp[i * width + j + 1]);
    }
  }
  const hunks: Hunk[] = [];
  let i = 0;
  let j = 0;
  let cur: Hunk | null = null;
  const flush = () => {
    if (cur && (cur.end > cur.start || cur.lines.length > 0)) hunks.push(cur);
    cur = null;
  };
  while (i < m || j < n) {
    if (i < m && j < n && a[i] === b[j]) {
      flush();
      i++;
      j++;
    } else {
      if (!cur) cur = { start: prefix + i, end: prefix + i, lines: [] };
      if (i < m && (j === n || dp[(i + 1) * width + j] >= dp[i * width + j + 1])) {
        cur.end++;
        i++;
      } else {
        cur.lines.push(b[j]);
        j++;
      }
    }
  }
  flush();
  return hunks;
}

function hunksOverlap(a: Hunk, b: Hunk): boolean {
  // Pure insertion vs pure insertion at identical position conflicts.
  if (a.start === a.end && b.start === b.end) return a.start === b.start;
  // Pure insertion at boundary of a replacement is non-overlapping.
  if (a.start === a.end) return a.start > b.start && a.start < b.end;
  if (b.start === b.end) return b.start > a.start && b.start < a.end;
  return a.start < b.end && b.start < a.end;
}

function applyHunks(base: string[], s: number, e: number, hs: Hunk[]): string[] {
  const sorted = [...hs].sort((x, y) => x.start - y.start || x.end - y.end);
  const out: string[] = [];
  let c = s;
  for (const h of sorted) {
    if (h.start > c) out.push(...base.slice(c, h.start));
    out.push(...h.lines);
    c = Math.max(c, h.end);
  }
  if (c < e) out.push(...base.slice(c, e));
  return out;
}

export interface Diff3Result {
  text: string;
  hasConflicts: boolean;
  conflictCount: number;
}

export function mergeText3(baseText: string, oursText: string, theirsText: string): Diff3Result {
  const base = baseText.split('\n');
  const oursH = diffHunks(base, oursText.split('\n')).map((h) => ({ ...h, side: 'ours' as const }));
  const theirsH = diffHunks(base, theirsText.split('\n')).map((h) => ({ ...h, side: 'theirs' as const }));
  const all: TaggedHunk[] = [...oursH, ...theirsH].sort((a, b) => a.start - b.start || a.end - b.end);

  const used = new Array<boolean>(all.length).fill(false);
  const out: string[] = [];
  let pos = 0;
  let conflictCount = 0;

  for (let i = 0; i < all.length; i++) {
    if (used[i]) continue;
    used[i] = true;
    const cluster: TaggedHunk[] = [all[i]];
    let changed = true;
    while (changed) {
      changed = false;
      for (let j = 0; j < all.length; j++) {
        if (used[j]) continue;
        const candidate = all[j];
        // Never group two disjoint hunks from the same side via only themselves;
        // pairwise overlap against any cluster member handles transitivity.
        for (const member of cluster) {
          if (hunksOverlap(candidate, member)) {
            used[j] = true;
            cluster.push(candidate);
            changed = true;
            break;
          }
        }
      }
    }
    const s = Math.min(...cluster.map((h) => h.start));
    const e = Math.max(...cluster.map((h) => h.end));
    const realS = Math.max(pos, s);
    if (realS > pos) out.push(...base.slice(pos, realS));

    const oH = cluster.filter((h) => h.side === 'ours');
    const tH = cluster.filter((h) => h.side === 'theirs');
    if (oH.length === 0) {
      out.push(...applyHunks(base, s, e, tH));
    } else if (tH.length === 0) {
      out.push(...applyHunks(base, s, e, oH));
    } else {
      const oLines = applyHunks(base, s, e, oH);
      const tLines = applyHunks(base, s, e, tH);
      if (oLines.join('\n') === tLines.join('\n')) {
        out.push(...oLines);
      } else {
        conflictCount++;
        out.push('<<<<<<< ours', ...oLines, '=======', ...tLines, '>>>>>>> theirs');
      }
    }
    pos = Math.max(pos, e);
  }
  if (pos < base.length) out.push(...base.slice(pos));
  return {
    text: out.join('\n'),
    hasConflicts: conflictCount > 0,
    conflictCount,
  };
}
