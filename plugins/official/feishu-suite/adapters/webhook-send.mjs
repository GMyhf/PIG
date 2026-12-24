import { computeFeishuSign } from '../lib/sign.mjs';
import { getFetch, notConfiguredError, assertFeishuCodeOk } from '../lib/feishu-http.mjs';

export async function run(input = {}, ctx = {}) {
  const cfg = (await ctx.getConfig?.()) || {};
  const webhookUrl = input.webhookUrl || cfg.webhookUrl || '';
  const text = String(input.text ?? '');

  if (!webhookUrl) {
    if (input.fixture === true) {
      return {
        ok: true,
        sourceMode: 'mock_fixture',
        mock: true,
        receipt: {
          channel: 'feishu-webhook',
          msgType: input.card || input.title ? 'interactive' : 'text',
          textPreview: text.slice(0, 120),
          fixture: true,
        },
      };
    }
    throw notConfiguredError(
      '飞书群机器人 Webhook 未配置：请在插件市场填写 webhookUrl（或显式传入 input.webhookUrl）',
      ['webhookUrl'],
    );
  }

  let payload;
  if (input.card && typeof input.card === 'object' && (input.card.header || input.card.elements || input.card.config)) {
    payload = { msg_type: 'interactive', card: input.card };
  } else if (input.card || input.title) {
    payload = {
      msg_type: 'interactive',
      card: {
        header: { title: { tag: 'plain_text', content: input.title || 'PIG 通知' } },
        elements: [{ tag: 'div', text: { tag: 'lark_md', content: text } }],
      },
    };
  } else {
    payload = { msg_type: 'text', content: { text } };
  }

  const secret = String(input.webhookSecret ?? cfg.webhookSecret ?? '');
  if (secret) {
    const ts = Math.floor((input.timestampMs || Date.now()) / 1000);
    payload.timestamp = String(ts);
    payload.sign = computeFeishuSign(secret, ts);
  }

  const f = getFetch(ctx);
  const timeoutMs = Number(input.timeoutMs || cfg.timeoutMs || 15000);
  const res = await f(webhookUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(timeoutMs),
  });
  let body;
  try {
    body = JSON.parse(await res.text());
  } catch {
    const err = new Error(`飞书 Webhook 返回非 JSON（HTTP ${res.status}）`);
    err.code = 'PIG_FEISHU_BAD_RESPONSE';
    throw err;
  }
  if (!res.ok) {
    const err = new Error(`飞书 Webhook HTTP 失败（HTTP ${res.status}）：code=${body?.code} msg=${body?.msg || ''}`);
    err.code = 'PIG_FEISHU_HTTP_ERROR';
    throw err;
  }
  assertFeishuCodeOk(body, [secret, webhookUrl], '飞书群机器人 Webhook');
  return {
    ok: true,
    sourceMode: 'live_api',
    msg: body.msg || body.StatusMessage || 'success',
    response: body,
  };
}
