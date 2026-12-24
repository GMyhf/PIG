import { getTenantAccessToken, feishuApiRequest, notConfiguredError } from '../lib/feishu-http.mjs';

export async function run(input = {}, ctx = {}) {
  const cfg = (await ctx.getConfig?.()) || {};
  const chatId = String(input.chatId || cfg.defaultChatId || '').trim();
  if (!chatId) {
    throw notConfiguredError(
      '飞书群会话 ID 未指定：请传入 input.chatId 或在插件市场配置 defaultChatId',
      ['defaultChatId'],
    );
  }
  const limitRaw = Number(input.limit ?? 20);
  const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(50, Math.floor(limitRaw)) : 20;
  const { token, appSecret } = await getTenantAccessToken(cfg, ctx, input);
  const body = await feishuApiRequest(cfg, ctx, {
    method: 'GET',
    path: '/im/v1/messages',
    query: { container_id_type: 'chat', container_id: chatId, page_size: limit },
    token,
    input: { ...input, appSecret },
  });
  const rawItems = Array.isArray(body.data?.items) ? body.data.items : [];
  const items = rawItems.map((m) => {
    const rawContent = m.body?.content ?? m.content ?? '';
    let summary = '';
    try {
      const parsed = typeof rawContent === 'string' ? JSON.parse(rawContent) : rawContent;
      if (m.msg_type === 'text' && typeof parsed?.text === 'string') {
        summary = parsed.text;
      } else {
        summary = JSON.stringify(parsed).slice(0, 200);
      }
    } catch {
      summary = String(rawContent || '').slice(0, 200);
    }
    return {
      message_id: m.message_id,
      sender: m.sender,
      msg_type: m.msg_type,
      text: summary,
      summary,
      create_time: m.create_time,
    };
  });
  return { ok: true, sourceMode: 'live_api', items, response: body };
}
