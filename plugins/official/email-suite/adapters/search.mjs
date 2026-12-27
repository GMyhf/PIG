import { fetchImapMessages } from '../lib/imap.mjs';
import { resolveMailConfig, requireCredentials } from '../lib/cfg.mjs';
import { readEmlDirItems } from './list-unread.mjs';

export async function run(input = {}, ctx = {}) {
  const cfg = (await ctx.getConfig?.()) || {};
  const query = String(input.query ?? input.q ?? '').trim();
  const limit = Number(input.limit || 15);
  const mode = input.mode || cfg.mode || 'auto';
  const fixtureDir = input.fixtureDir || (mode === 'local_fixture' ? cfg.fixtureDir : '');
  if (fixtureDir) {
    let items = await readEmlDirItems(fixtureDir);
    if (query) {
      const ql = query.toLowerCase();
      items = items.filter((it) => `${it.subject}\n${it.from}\n${it.to}\n${it.text}`.toLowerCase().includes(ql));
    }
    return {
      ok: true,
      sourceMode: 'local_fixture',
      mock: true,
      total: items.length,
      items: items.slice(0, limit),
    };
  }
  const c = resolveMailConfig(cfg, input);
  requireCredentials(c, ['host', 'user', 'pass']);
  const res = await fetchImapMessages({
    host: c.host,
    port: c.imapPort,
    secure: c.imapSecure,
    user: c.user,
    pass: c.pass,
    limit: Math.max(limit, Number(input.fetchLimit || 50)),
    query,
    searchAll: Boolean(input.searchAll ?? true),
    since: input.since || '',
    sinceUid: input.sinceUid ?? cfg.sinceUid,
    uidValidity: input.uidValidity ?? cfg.uidValidity,
    allowPlaintextAuth: c.allowPlaintextAuth,
    requireStarttls: c.requireStarttls,
    rejectUnauthorized: c.rejectUnauthorizedImap,
    timeoutMs: Number(input.timeoutMs || cfg.timeoutMs || 20000),
  });
  return {
    ok: true,
    sourceMode: 'live_imap',
    total: res.total,
    uidValidity: res.uidValidity,
    uidNext: res.uidNext,
    maxUid: res.maxUid,
    uidValidityChanged: res.uidValidityChanged,
    items: res.items.slice(0, limit),
  };
}
