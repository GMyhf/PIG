export function notConfiguredError(message, missing = []) {
  const err = new Error(message);
  err.code = 'PIG_PLUGIN_NOT_CONFIGURED';
  err.details = { configured: false, missing: Array.isArray(missing) ? missing : [missing] };
  return err;
}

export function isLoopbackHost(host) {
  const h = String(host || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  return h === 'localhost' || h.endsWith('.localhost') || h === '::1' || h.startsWith('127.');
}

function forbiddenEndpointError(field) {
  const err = new Error(`拒绝通过 input.${field} 覆盖非回环邮箱服务器地址（防止 Vault 中的邮箱密码被发往攻击者主机）`);
  err.code = 'PIG_FORBIDDEN';
  return err;
}

function assertHostAllowed(cfg, field, value) {
  if (cfg.allowEndpointOverride === true || isLoopbackHost(value)) return;
  throw forbiddenEndpointError(field);
}

function boolOr(val, fallback) {
  return val !== undefined && val !== null && val !== '' ? Boolean(val) : fallback;
}

export function resolveMailConfig(cfg = {}, input = {}) {
  const cfgHost = String(cfg.host || '').trim();
  const cfgSmtpHost = String(cfg.smtpHost || cfgHost).trim();

  const host = String(input.host !== undefined && input.host !== '' ? input.host : cfgHost).trim();
  if (host !== cfgHost) assertHostAllowed(cfg, 'host', host);

  const imapPort = Number(input.imapPort || cfg.imapPort || 993);
  if (input.imapPort !== undefined && cfg.imapPort !== undefined && Number(input.imapPort) !== Number(cfg.imapPort)) {
    if (!isLoopbackHost(host) && cfg.allowEndpointOverride !== true) throw forbiddenEndpointError('imapPort');
  }

  const smtpHost = String(input.smtpHost !== undefined && input.smtpHost !== '' ? input.smtpHost : (cfg.smtpHost || host)).trim();
  if (smtpHost !== cfgSmtpHost) assertHostAllowed(cfg, 'smtpHost', smtpHost);

  const smtpPort = Number(input.smtpPort || cfg.smtpPort || 465);
  if (input.smtpPort !== undefined && cfg.smtpPort !== undefined && Number(input.smtpPort) !== Number(cfg.smtpPort)) {
    if (!isLoopbackHost(smtpHost) && cfg.allowEndpointOverride !== true) throw forbiddenEndpointError('smtpPort');
  }

  const baseSecure = boolOr(input.secure, boolOr(cfg.secure, true));
  const imapSecure = boolOr(input.imapSecure, boolOr(cfg.imapSecure, baseSecure));
  const smtpSecure = boolOr(input.smtpSecure, boolOr(cfg.smtpSecure, baseSecure));

  const user = String(input.user || cfg.user || '').trim();
  // 优先使用 Vault/插件配置中的密码，避免调用方输入覆盖；密码只发往上面已校验固定的目标主机。
  const pass = cfg.pass !== undefined && cfg.pass !== '' ? String(cfg.pass) : String(input.pass ?? '');
  const from = String(input.from || cfg.from || user).trim();

  return {
    host,
    user,
    pass,
    smtpHost,
    smtpPort,
    imapPort,
    secure: baseSecure,
    imapSecure,
    smtpSecure,
    from,
    allowPlaintextAuth: input.allowPlaintextAuth === true || cfg.allowPlaintextAuth === true,
    requireStarttls: input.requireStarttls !== undefined ? Boolean(input.requireStarttls) : cfg.requireStarttls !== undefined ? Boolean(cfg.requireStarttls) : undefined,
    rejectUnauthorizedImap: input.imapRejectUnauthorized !== undefined
      ? !(input.imapRejectUnauthorized === false && isLoopbackHost(host))
      : !(input.rejectUnauthorized === false && isLoopbackHost(host)),
    rejectUnauthorizedSmtp: input.smtpRejectUnauthorized !== undefined
      ? !(input.smtpRejectUnauthorized === false && isLoopbackHost(smtpHost))
      : !(input.rejectUnauthorized === false && isLoopbackHost(smtpHost)),
  };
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
