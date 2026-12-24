import { getTenantAccessToken, feishuApiRequest } from '../lib/feishu-http.mjs';

export async function run(input = {}, ctx = {}) {
  const cfg = (await ctx.getConfig?.()) || {};
  const { token, appSecret } = await getTenantAccessToken(cfg, ctx, input);
  const body = await feishuApiRequest(cfg, ctx, {
    method: 'GET',
    path: '/im/v1/chats',
    query: { page_size: 50 },
    token,
    input: { ...input, appSecret },
  });
  const rawItems = Array.isArray(body.data?.items) ? body.data.items : [];
  const items = rawItems.map((it) => ({
    chat_id: it.chat_id,
    name: it.name,
    description: it.description,
    chat_status: it.chat_status,
  }));
  return { ok: true, sourceMode: 'live_api', items, response: body };
}
