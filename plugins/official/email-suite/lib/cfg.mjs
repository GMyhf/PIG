export function notConfiguredError(message, missing = []) {
  const err = new Error(message);
  err.code = 'PIG_PLUGIN_NOT_CONFIGURED';
  err.details = { configured: false, missing: Array.isArray(missing) ? missing : [missing] };
  return err;
}

export function resolveMailConfig(cfg = {}, input = {}) {
  const host = String(input.host || cfg.host || '').trim();
  const user = String(input.user || cfg.user || '').trim();
  const pass = String(input.pass ?? cfg.pass ?? '');
  const smtpHost = String(input.smtpHost || cfg.smtpHost || host).trim();
  const smtpPort = Number(input.smtpPort || cfg.smtpPort || 465);
  const imapPort = Number(input.imapPort || cfg.imapPort || 993);
  const secure = input.secure !== undefined ? Boolean(input.secure) : cfg.secure !== undefined ? Boolean(cfg.secure) : true;
  const from = String(input.from || cfg.from || user).trim();
  return { host, user, pass, smtpHost, smtpPort, imapPort, secure, from };
}

export function requireCredentials(c, fields) {
  const missing = [];
  for (const f of fields) {
    if (!c[f] || (typeof c[f] === 'string' && !c[f].trim())) missing.push(f === 'smtpHost' ? 'smtpHost' : f === 'host' ? 'host' : f);
  }
  if (missing.length) {
    const labels = missing.map((k) => (k === 'pass' ? 'pass（邮箱授权码）' : k));
    throw notConfiguredError(
      `邮箱连接未配置：请在插件市场配置 ${labels.join('、')}`,
      missing,
    );
  }
}
