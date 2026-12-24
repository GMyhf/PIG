import { getTenantAccessToken, feishuApiRequest, notConfiguredError } from '../lib/feishu-http.mjs';

export async function run(input = {}, ctx = {}) {
  const cfg = (await ctx.getConfig?.()) || {};
  const receiveId = String(input.receiveId || input.chatId || cfg.defaultChatId || '').trim();
  if (!receiveId) {
    throw notConfiguredError(
      '飞书消息接收方未指定：请传入 input.receiveId（或 chatId），或在插件市场配置 defaultChatId',
      ['defaultChatId'],
    );
  }
  const receiveIdType = input.receiveIdType || 'chat_id';
  const msgType = input.msgType || (input.card || input.title ? 'interactive' : 'text');
  let contentObj;
  if (msgType === 'interactive') {
    contentObj =
      input.card && typeof input.card === 'object'
        ? input.card
        : {
            header: { title: { tag: 'plain_text', content: input.title || 'PIG 通知' } },
            elements: [{ tag: 'div', text: { tag: 'lark_md', content: String(input.text ?? '') } }],
          };
  } else {
    contentObj = { text: String(input.text ?? '') };
  }

  const { token, appSecret } = await getTenantAccessToken(cfg, ctx, input);
  const body = await feishuApiRequest(cfg, ctx, {
    method: 'POST',
    path: '/im/v1/messages',
    query: { receive_id_type: receiveIdType },
    body: {
      receive_id: receiveId,
      msg_type: msgType,
      content: JSON.stringify(contentObj),
    },
    token,
    input: { ...input, appSecret },
  });
  return {
    ok: true,
    sourceMode: 'live_api',
    messageId: body.data?.message_id,
    response: body,
  };
}
