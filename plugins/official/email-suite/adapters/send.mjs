import { sendSmtp } from '../lib/smtp.mjs';
import { resolveMailConfig, requireCredentials } from '../lib/cfg.mjs';

export async function run(input = {}, ctx = {}) {
  const cfg = (await ctx.getConfig?.()) || {};
  const c = resolveMailConfig(cfg, input);
  requireCredentials({ ...c, smtpHost: c.smtpHost }, ['smtpHost', 'user', 'pass']);
  if (!input.to || (Array.isArray(input.to) && !input.to.length)) {
    throw new Error('mail.send 需要提供收件人 input.to');
  }
  const res = await sendSmtp({
    host: c.smtpHost,
    port: c.smtpPort,
    secure: c.smtpSecure,
    user: c.user,
    pass: c.pass,
    from: c.from || c.user,
    to: input.to,
    cc: input.cc,
    subject: input.subject || '',
    text: input.text ?? '',
    html: input.html,
    allowPlaintextAuth: c.allowPlaintextAuth,
    requireStarttls: c.requireStarttls,
    rejectUnauthorized: c.rejectUnauthorizedSmtp,
    timeoutMs: Number(input.timeoutMs || cfg.timeoutMs || 20000),
  });
  return {
    ok: true,
    sourceMode: 'live_smtp',
    messageId: res.messageId,
    response: res.response,
  };
}
