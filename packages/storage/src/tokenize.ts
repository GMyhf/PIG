// Chinese 2-char sliding window (bigram) + Latin/digit word lowercase. Pure TS.
export function tokenizeForFts(text: string): string {
  const tokens: string[] = [];
  const parts = text.normalize('NFKC').split(/([A-Za-z0-9_+#.-]+)/);
  for (const part of parts) {
    if (!part) continue;
    if (/^[A-Za-z0-9_+#.-]+$/.test(part)) {
      tokens.push(part.toLowerCase());
      continue;
    }
    const han = part.replace(/[^㐀-鿿]/g, '');
    if (han.length === 1) tokens.push(han);
    for (let i = 0; i + 1 < han.length; i++) tokens.push(han.slice(i, i + 2));
  }
  return tokens.join(' ');
}

export function buildFtsQuery(query: string): string {
  const toks = tokenizeForFts(query).split(' ').filter(Boolean).slice(0, 32);
  return toks.map((t) => `"${t.replace(/"/g, '')}"`).join(' OR ');
}

export function cosine(a: Float32Array, b: Float32Array): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  return na && nb ? dot / (Math.sqrt(na) * Math.sqrt(nb)) : 0;
}
