const HLC_RE = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z)-(\d+)-(.+)$/;

export function formatHlc(ms: number, count: number, nodeId: string): string {
  const iso = new Date(ms).toISOString();
  const c = String(count).padStart(4, '0');
  return `${iso}-${c}-${nodeId}`;
}

export function parseHlc(hlc: string): { ms: number; count: number; nodeId: string } | null {
  if (typeof hlc !== 'string') return null;
  const m = HLC_RE.exec(hlc);
  if (!m) return null;
  const ms = Date.parse(m[1]);
  const count = Number(m[2]);
  if (!Number.isFinite(ms) || !Number.isFinite(count)) return null;
  return { ms, count, nodeId: m[3] };
}

export class HlcClock {
  readonly nodeId: string;
  private lastPhysicalMs = 0;
  private lastCount = 0;

  constructor(nodeId: string) {
    this.nodeId = nodeId;
  }

  now(): string {
    const nowMs = Date.now();
    if (nowMs <= this.lastPhysicalMs) {
      this.lastCount += 1;
      if (this.lastCount > 9999) {
        this.lastPhysicalMs += 1;
        this.lastCount = 0;
      }
    } else {
      this.lastPhysicalMs = nowMs;
      this.lastCount = 0;
    }
    return formatHlc(this.lastPhysicalMs, this.lastCount, this.nodeId);
  }

  observe(remoteHlc: string): string {
    const parsed = parseHlc(remoteHlc);
    const nowMs = Date.now();
    if (!parsed) {
      return this.now();
    }
    const maxPhys = Math.max(nowMs, this.lastPhysicalMs, parsed.ms);
    let nextCount: number;
    if (maxPhys === this.lastPhysicalMs && maxPhys === parsed.ms) {
      nextCount = Math.max(this.lastCount, parsed.count) + 1;
    } else if (maxPhys === this.lastPhysicalMs) {
      nextCount = this.lastCount + 1;
    } else if (maxPhys === parsed.ms) {
      nextCount = parsed.count + 1;
    } else {
      nextCount = 0;
    }
    if (nextCount > 9999) {
      this.lastPhysicalMs = maxPhys + 1;
      this.lastCount = 0;
    } else {
      this.lastPhysicalMs = maxPhys;
      this.lastCount = nextCount;
    }
    return formatHlc(this.lastPhysicalMs, this.lastCount, this.nodeId);
  }
}

export function compareHlc(a: string, b: string): number {
  const pa = parseHlc(a);
  const pb = parseHlc(b);
  if (!pa || !pb) {
    return a < b ? -1 : a > b ? 1 : 0;
  }
  if (pa.ms !== pb.ms) return pa.ms < pb.ms ? -1 : 1;
  if (pa.count !== pb.count) return pa.count < pb.count ? -1 : 1;
  return pa.nodeId < pb.nodeId ? -1 : pa.nodeId > pb.nodeId ? 1 : 0;
}
