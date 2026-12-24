import { randomBytes } from 'node:crypto';

const ENCODING = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

let lastMs = -1;
let lastRandBytes: Uint8Array | null = null;

function encodeUlid(ms: number, randBytes: Uint8Array): string {
  const b = Buffer.alloc(16);
  b.writeUIntBE(Math.floor(ms), 0, 6);
  b.set(randBytes.subarray(0, 10), 6);
  const total = (b.readBigUInt64BE(0) << 64n) | b.readBigUInt64BE(8);
  const chars = new Array<string>(26);
  for (let i = 25; i >= 0; i--) {
    const idx = Number((total >> BigInt((25 - i) * 5)) & 31n);
    chars[i] = ENCODING[idx]!;
  }
  return chars.join('');
}

function incrementRandom(bytes: Uint8Array): Uint8Array {
  const out = new Uint8Array(bytes);
  for (let i = out.length - 1; i >= 0; i--) {
    const v = (out[i]! + 1) & 0xff;
    out[i] = v;
    if (v !== 0) break;
  }
  return out;
}

export function ulid(nowMs: number = Date.now()): string {
  let ms = Math.max(0, Math.floor(nowMs));
  if (ms === lastMs && lastRandBytes) {
    lastRandBytes = incrementRandom(lastRandBytes);
    return encodeUlid(ms, lastRandBytes);
  }
  if (ms < lastMs) ms = lastMs;
  lastMs = ms;
  lastRandBytes = new Uint8Array(randomBytes(10));
  return encodeUlid(ms, lastRandBytes);
}

export function genId(prefix = ''): string {
  const id = ulid();
  return prefix ? `${prefix}_${id}` : id;
}
