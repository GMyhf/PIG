import fs from 'node:fs/promises';
import path from 'node:path';
import { parseEml } from '../lib/eml.mjs';
import { fetchImapMessages } from '../lib/imap.mjs';
import { resolveMailConfig, requireCredentials, notConfiguredError } from '../lib/cfg.mjs';

export async function readEmlDirItems(fixtureDir) {
  const entries = await fs.readdir(fixtureDir);
  const files = entries.filter((f) => f.toLowerCase().endsWith('.eml')).sort();
  const items = [];
  let seq = 0;
  for (const f of files) {
    const buf = await fs.readFile(path.join(fixtureDir, f));
    const parsed = parseEml(buf);
    seq += 1;
    items.push({
      uid: seq,
      subject: parsed.subject,
      from: parsed.from,
      to: parsed.to,
      date: parsed.date,
      text: parsed.text,
      textSnippet: parsed.text.replace(/\s+/g, ' ').slice(0, 300),
      attachments: parsed.attachments,
      file: f,
      flags: [],
    });
  }
  return items;
}

export async function run(input = {}, ctx = {}) {
  const cfg = (await ctx.getConfig?.()) || {};
  const mode = input.mode || cfg.mode || 'auto';
  const fixtureDir = input.fixtureDir || (mode === 'local_fixture' ? cfg.fixtureDir : '');
  if (fixtureDir) {
    const items = await readEmlDirItems(fixtureDir);
    return {
      ok: true,
      sourceMode: 'local_fixture',
      mock: true,
      total: items.length,
      unseenCount: items.length,
      items,
    };
  }
  if (mode === 'local_fixture' && !fixtureDir) {
    throw notConfiguredError('local_fixture 模式需要在插件配置中填写 fixtureDir（.eml 目录）', ['fixtureDir']);
  }
  const c = resolveMailConfig(cfg, input);
  requireCredentials(c, ['host', 'user', 'pass']);
  const limit = Number(input.limit || 15);
  const res = await fetchImapMessages({
    host: c.host,
    port: c.imapPort,
    secure: c.secure,
    user: c.user,
    pass: c.pass,
    limit,
    timeoutMs: Number(input.timeoutMs || cfg.timeoutMs || 20000),
  });
  return {
    ok: true,
    sourceMode: 'live_imap',
    total: res.total,
    unseenCount: res.uidsFound,
    items: res.items,
  };
}
