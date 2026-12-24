import { extractWeb } from '../lib/clip.mjs';

export async function run(input = {}, ctx = {}) {
  const extracted = await extractWeb(input, ctx);
  const { url, title, text, sourceMode, charCount, objectRef, mock } = extracted;
  const provider = ctx.services?.provider;
  let llmSummary = false;
  let summaryText = '';
  let llmError;

  if (provider && typeof provider.complete === 'function') {
    try {
      const res = await provider.complete({
        messages: [
          {
            role: 'system',
            content: '你是严谨的网页内容摘要助手。请用中文要点简明总结文章核心内容，不得编造正文没有的信息，并在摘要末尾附上来源链接。',
          },
          {
            role: 'user',
            content: `标题：${title}\n来源 URL：${url}\n\n正文：\n${text.slice(0, 16000)}\n\n请输出 3-5 条要点摘要，并附上来源链接：${url}`,
          },
        ],
        temperature: 0.2,
      });
      const candidate = typeof res === 'string'
        ? res
        : String(res?.content ?? res?.text ?? res?.message?.content ?? '');
      if (candidate.trim()) {
        summaryText = candidate.trim();
        if (url && !summaryText.includes(url)) summaryText += `\n\n来源：${url}`;
        llmSummary = true;
      }
    } catch (err) {
      llmError = String(err?.message || err);
    }
  }

  if (!llmSummary) {
    // LLM 不可用时诚实回退：正文前 600 字，明确标注 llmSummary: false
    summaryText = text.slice(0, 600);
  }

  const out = {
    ok: true,
    sourceMode,
    url,
    title,
    summary: summaryText,
    llmSummary,
    charCount,
  };
  if (objectRef !== undefined) out.objectRef = objectRef;
  if (mock) out.mock = true;
  if (llmError) out.llmError = llmError;
  return out;
}
