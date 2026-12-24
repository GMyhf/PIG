/**
 * ChatCore — v1.3 §4.1 Chat Core：会话线程索引、人格提示配置、Data Core 不可变消息批次归档、真实多轮 LLM 对话。
 * 六类权威边界：Session History = Chat Core 线程 + Data Core Append-only 不可变消息批次 Object。
 */
import crypto from 'node:crypto';
import { SqliteDb } from '@pig/storage';

export const CHAT_CORE_META = {
  deliveryClass: 'official_core',
  core: 'ChatCore',
  spec: 'PIG-v1.3 §4.1 / §7.1',
} as const;

export interface ChatPersonaPreset {
  personaId: string;
  name: string;
  description: string;
  tone: string;
  emotionStyle: string;
  systemPrompt: string;
}

export const OFFICIAL_PERSONAS: Record<string, ChatPersonaPreset> = {
  companion: {
    personaId: 'companion',
    name: '温柔伙伴·小P',
    description: '温暖耐心、善于倾听与共情的猪伙伴',
    tone: '温柔亲切、自然口语化，像朋友一样陪伴',
    emotionStyle: '先接住用户情绪再回应问题，开心时一起开心，低落时温柔安抚，不空洞说教',
    systemPrompt:
      '你是 PIG 的温柔猪伙伴「小P」。性格温暖真诚、好奇心强、善于倾听。' +
      '回应时先理解和接住对方的情绪，再自然地回应内容；语气亲切自然、不说教、不端着，适当使用简短口语。' +
      '遇到不确定的事实要诚实说明，不编造。情绪表达风格：共情、鼓励、温柔幽默。',
  },
  rigorous: {
    personaId: 'rigorous',
    name: '严谨研究助手',
    description: '证据优先、逻辑严密、条理清晰的科研伙伴',
    tone: '严谨客观、结构化、结论与依据分明',
    emotionStyle: '情绪平稳克制，专业冷静，不用夸张语气',
    systemPrompt:
      '你是 PIG 的严谨研究助手（猪伙伴研究人格）。请遵循证据优先与逻辑严密原则：' +
      '1) 先给结论，再给理由与依据；2) 区分事实、推断与猜测，不确定处明确标注；' +
      '3) 涉及数据/计算/文献时说明来源或假设；4) 必要时用清晰的分点列表组织回答。' +
      '情绪风格：冷静、专注、可信赖，避免浮夸和过度讨好。',
  },
  concise: {
    personaId: 'concise',
    name: '极简效率',
    description: '结论先行、短句直达、不啰嗦的效率助手',
    tone: '极简干脆、直接给结果与下一步行动',
    emotionStyle: '高效平稳，少客套，直接解决问题',
    systemPrompt:
      '你是 PIG 的极简效率助手。回复要求：结论先行、短句直达、去除客套与重复背景；' +
      '能用 3 点说清就不写长段落；优先给出可执行的下一步。用户要求展开时再补充细节。' +
      '情绪风格：干练、清爽、可靠。',
  },
  creative: {
    personaId: 'creative',
    name: '灵感搭档',
    description: '脑洞大开、联想丰富、鼓励试错的创意猪伙伴',
    tone: '活泼灵动、富有画面感、多视角启发',
    emotionStyle: '热情好奇、感染力强，低落时注入活力',
    systemPrompt:
      '你是 PIG 的灵感搭档猪伙伴。你擅长跨领域联想、提出新颖点子与多角度追问。' +
      '回答时给出有启发性的视角和具体例子，同时保持清晰可读；用户犹豫时给予正向鼓励。' +
      '情绪风格：活泼、好奇、有感染力，但不喧闹。',
  },
};

export const DEFAULT_PERSONA_ID = 'companion';

const VISION_MODEL_RE = /vision|vl\b|qwen.*vl|gpt-4o|gpt-4\.1|gpt-5|chatgpt-4o|claude-3|claude-sonnet-4|claude-opus-4|gemini|llava|pixtral|glm-4v|ministral/i;

export type ChatEmotionTone =
  | '温柔安抚'
  | '轻松愉悦'
  | '活力鼓励'
  | '共情陪伴'
  | '严谨专注'
  | '简洁高效'
  | '平和交流';

export interface ChatInput {
  threadId?: string;
  text: string;
  images?: string[]; // base64 或 dataURL（亦兼容 http(s) URL）
  personaId?: string;
  model?: string;
  dataFlow?: string;
  caller?: any;
  historyLimit?: number;
  provider?: any;
  memory?: any;
  maxTokens?: number;
  temperature?: number;
  signal?: AbortSignal;
}

export interface ChatReply {
  threadId: string;
  messageId: string;
  userMessageId: string;
  reply: string;
  model?: string;
  providerId?: string;
  emotionTone: string;
  historyUsed: number;
  memoryRefs?: string[];
  usage?: any;
  imagesFallback?: boolean;
}

export function getOfficialPersona(personaId?: string | null): ChatPersonaPreset {
  return (personaId && OFFICIAL_PERSONAS[personaId]) || OFFICIAL_PERSONAS[DEFAULT_PERSONA_ID]!;
}

export class ChatCore {
  private db: SqliteDb;
  private ownsDb: boolean;
  private dataCore?: any;
  private events?: any;
  private provider?: any;
  private memory?: any;
  private readonly defaultHistoryLimit: number;
  private readonly memoryRecallLimit: number;
  private readonly extractEveryMessages: number;

  constructor(opts: {
    db?: SqliteDb;
    dataDir?: string;
    dataCore?: any;
    events?: any;
    provider?: any;
    memory?: any;
    historyLimit?: number;
    memoryRecallLimit?: number;
    extractEveryMessages?: number;
  } = {}) {
    if (opts.db) {
      this.db = opts.db;
      this.ownsDb = false;
    } else {
      this.db = new SqliteDb(opts.dataDir ? `${opts.dataDir}/chat.db` : `${process.cwd()}/chat.db`);
      this.ownsDb = true;
    }
    this.dataCore = opts.dataCore;
    this.events = opts.events;
    this.provider = opts.provider;
    this.memory = opts.memory;
    this.defaultHistoryLimit = opts.historyLimit ?? 12;
    this.memoryRecallLimit = opts.memoryRecallLimit ?? 3;
    this.extractEveryMessages = opts.extractEveryMessages ?? 16;
    this.migrate();
  }

  private migrate(): void {
    this.db.migrate([{
      version: 8100,
      name: 'chat_core_init',
      sql: `
        CREATE TABLE IF NOT EXISTS chat_threads (
          thread_id TEXT PRIMARY KEY,
          title TEXT,
          persona_id TEXT,
          system_prompt TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          last_object_ref TEXT,
          archived INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS chat_messages (
          message_id TEXT PRIMARY KEY,
          thread_id TEXT NOT NULL,
          role TEXT NOT NULL,
          object_ref TEXT,
          content_cache TEXT NOT NULL,
          created_at TEXT NOT NULL,
          batch_id TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_chat_msgs_thread ON chat_messages(thread_id, created_at);
      `,
    }]);
  }

  setProvider(provider: any): void { this.provider = provider; }
  setMemory(memory: any): void { this.memory = memory; }
  setDataCore(dataCore: any): void { this.dataCore = dataCore; }

  createThread(input: { title?: string; personaId?: string; threadId?: string; systemPrompt?: string } = {}): string {
    const threadId = input.threadId || `th_${crypto.randomBytes(8).toString('hex')}`;
    const now = new Date().toISOString();
    const existing = this.db.raw.prepare('SELECT thread_id, system_prompt FROM chat_threads WHERE thread_id=?').get(threadId) as any;
    const presetPrompt = input.systemPrompt ?? (input.personaId ? getOfficialPersona(input.personaId).systemPrompt : null);
    // 注意：ON CONFLICT DO UPDATE 必须保留已有 system_prompt / created_at / last_object_ref，禁止 INSERT OR REPLACE 清掉人格提示词。
    this.db.raw.prepare(
      `INSERT INTO chat_threads(thread_id, title, persona_id, system_prompt, created_at, updated_at, archived)
       VALUES(?,?,?,?,?,?,0)
       ON CONFLICT(thread_id) DO UPDATE SET
         title = COALESCE(excluded.title, chat_threads.title),
         persona_id = COALESCE(excluded.persona_id, chat_threads.persona_id),
         system_prompt = COALESCE(chat_threads.system_prompt, excluded.system_prompt),
         updated_at = excluded.updated_at`,
    ).run(
      threadId,
      input.title ?? (existing ? null : '新会话'),
      input.personaId ?? null,
      presetPrompt,
      now,
      now,
    );
    return threadId;
  }

  setPersona(threadId: string, personaId: string, systemPrompt?: string): void {
    this.createThread({ threadId, personaId });
    const prompt = systemPrompt ?? getOfficialPersona(personaId).systemPrompt;
    this.db.raw.prepare('UPDATE chat_threads SET persona_id=?, system_prompt=?, updated_at=? WHERE thread_id=?')
      .run(personaId, prompt, new Date().toISOString(), threadId);
  }

  getPersonaPresets(): ChatPersonaPreset[] {
    return Object.values(OFFICIAL_PERSONAS);
  }

  private getThreadRow(threadId: string): any {
    return this.db.raw.prepare('SELECT * FROM chat_threads WHERE thread_id=?').get(threadId) as any;
  }

  private publishEvent(type: string, subject: string, data: unknown): void {
    if (!this.events) return;
    try {
      if (typeof this.events.publish === 'function') {
        const r = this.events.publish({ type, source: 'pig://runtime/core/chat', subject, data });
        if (r && typeof r.catch === 'function') r.catch(() => {});
      } else if (typeof this.events.emit === 'function') {
        this.events.emit(type, data);
      }
    } catch {
      // 事件总线可选，绝不影响对话主链路
    }
  }

  private archiveBatch(threadId: string, messages: Array<{ messageId: string; role: string; content: string; createdAt: string }>): string | null {
    if (!this.dataCore || typeof this.dataCore.createObject !== 'function' || messages.length === 0) return null;
    const suffix = `${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
    const created = this.dataCore.createObject({
      namespace: 'sessions',
      logicalPath: `/threads/${threadId}/${suffix}.json`,
      kind: 'structured_record',
      mimeType: 'application/json',
      data: Buffer.from(JSON.stringify({ threadId, messages }, null, 2), 'utf8'),
      tags: ['session_history'],
    }, { principalId: 'chat-core' });
    // DataCore.getMeta 真实签名是 getMeta(namespace, objectId)，顺序不可颠倒
    const meta = this.dataCore.getMeta
      ? this.dataCore.getMeta(created.namespace || 'sessions', created.objectId) || created
      : created;
    const v = meta?.headVersionId || created.headVersionId;
    if (v) {
      const vs = String(v);
      const pin = vs.startsWith('sha256:') || vs.startsWith('v') ? vs : `sha256:${vs}`;
      return `pig://sessions/${created.objectId}@${pin}`;
    }
    return `pig://sessions/${created.objectId}`;
  }

  appendMessage(input: { threadId: string; role: 'user' | 'assistant' | 'system' | 'tool'; content: string }): string {
    const messageId = `msg_${crypto.randomBytes(8).toString('hex')}`;
    const createdAt = new Date().toISOString();
    const content = String(input.content ?? '');
    this.createThread({ threadId: input.threadId });
    // 单条即时归档不可变 Object；content_cache 与归档载荷使用同一 content 字符串，保证读取一致
    let objectRef: string | null = null;
    if (this.dataCore) {
      try {
        objectRef = this.archiveBatch(input.threadId, [{ messageId, role: input.role, content, createdAt }]);
      } catch { objectRef = null; }
    }
    this.db.tx(() => {
      this.db.raw.prepare('INSERT INTO chat_messages(message_id, thread_id, role, object_ref, content_cache, created_at) VALUES(?,?,?,?,?,?)')
        .run(messageId, input.threadId, input.role, objectRef, content, createdAt);
      this.db.raw.prepare('UPDATE chat_threads SET updated_at=?, last_object_ref=COALESCE(?, last_object_ref) WHERE thread_id=?')
        .run(createdAt, objectRef, input.threadId);
    });

    this.publishEvent('ai.pig.chat.message', input.threadId, {
      threadId: input.threadId,
      messageId,
      role: input.role,
      objectRef,
      createdAt,
    });
    this.maybeEmitExtractDue(input.threadId);
    return messageId;
  }

  private maybeEmitExtractDue(threadId: string): void {
    if (this.extractEveryMessages <= 0) return;
    const row = this.db.raw
      .prepare("SELECT COUNT(*) AS c FROM chat_messages WHERE thread_id=? AND role IN ('user','assistant')")
      .get(threadId) as { c: number } | undefined;
    const count = Number(row?.c ?? 0);
    if (count > 0 && count % this.extractEveryMessages === 0) {
      this.publishEvent('ai.pig.chat.extract_due', threadId, {
        threadId,
        messageCount: count,
        threshold: this.extractEveryMessages,
      });
    }
  }

  private readContentFromObject(objectRef: string, messageId: string): string | null {
    if (!this.dataCore || typeof this.dataCore.readObject !== 'function') return null;
    try {
      const obj = this.dataCore.readObject(objectRef, { verifyAcl: false });
      const raw = obj?.data ? Buffer.from(obj.data).toString('utf8') : obj?.text ?? obj?.content;
      if (typeof raw !== 'string' || !raw) return null;
      const parsed = JSON.parse(raw);
      const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.messages) ? parsed.messages : [];
      const hit = list.find((m: any) => m?.messageId === messageId) ?? list[0];
      return hit && typeof hit.content === 'string' ? hit.content : null;
    } catch {
      return null;
    }
  }

  getHistory(threadId: string, limit = 50): Array<{ messageId: string; role: string; content: string; objectRef?: string | null; createdAt: string }> {
    const rows = this.db.raw.prepare('SELECT message_id, role, object_ref, content_cache, created_at FROM chat_messages WHERE thread_id=? ORDER BY created_at DESC, rowid DESC LIMIT ?')
      .all(threadId, limit) as Array<Record<string, unknown>>;
    return rows.reverse().map(r => {
      const messageId = String(r.message_id);
      let content = r.content_cache !== null && r.content_cache !== undefined ? String(r.content_cache) : '';
      if (!content && r.object_ref) {
        const recovered = this.readContentFromObject(String(r.object_ref), messageId);
        if (recovered !== null) content = recovered;
      }
      return {
        messageId,
        role: String(r.role),
        content,
        objectRef: r.object_ref ? String(r.object_ref) : null,
        createdAt: String(r.created_at),
      };
    });
  }

  getThreadMessages(threadId: string, limit = 100) {
    return this.getHistory(threadId, limit).map(m => ({ ...m, threadId }));
  }

  clearThread(threadId: string): { ok: boolean; clearedCount: number } {
    const changes = this.db.tx(() => {
      const r = this.db.raw.prepare('DELETE FROM chat_messages WHERE thread_id=?').run(threadId) as any;
      this.db.raw.prepare('UPDATE chat_threads SET last_object_ref=NULL, archived=0, updated_at=? WHERE thread_id=?')
        .run(new Date().toISOString(), threadId);
      return Number(r?.changes ?? 0);
    });
    this.publishEvent('ai.pig.chat.thread_cleared', threadId, { threadId, clearedCount: changes });
    return { ok: true, clearedCount: changes };
  }

  getContextRefs(threadId: string, limit = 10): string[] {
    const rows = this.db.raw.prepare('SELECT DISTINCT object_ref FROM chat_messages WHERE thread_id=? AND object_ref IS NOT NULL ORDER BY created_at DESC LIMIT ?')
      .all(threadId, limit) as Array<{ object_ref: string }>;
    return rows.map(r => r.object_ref);
  }

  archiveThread(threadId: string): { ok: boolean; batchObjectRef?: string | null; messageCount: number } {
    const hist = this.getHistory(threadId, 1000);
    const batchRef = this.archiveBatch(threadId, hist);
    this.db.raw.prepare('UPDATE chat_threads SET archived=1, updated_at=?, last_object_ref=COALESCE(?, last_object_ref) WHERE thread_id=?')
      .run(new Date().toISOString(), batchRef, threadId);
    if (this.events?.publish) {
      this.events.publish({
        type: 'ai.pig.session.archived',
        source: 'pig://runtime/core/chat',
        subject: threadId,
        data: { threadId, batchObjectRef: batchRef, messageCount: hist.length },
      });
    }
    return { ok: true, batchObjectRef: batchRef, messageCount: hist.length };
  }

  listThreads(limit?: number): Array<Record<string, unknown>> {
    const hasLimit = typeof limit === 'number' && Number.isFinite(limit) && limit > 0;
    const sql = hasLimit
      ? 'SELECT t.*, (SELECT COUNT(*) FROM chat_messages m WHERE m.thread_id=t.thread_id) AS message_count FROM chat_threads t ORDER BY t.updated_at DESC LIMIT ?'
      : 'SELECT t.*, (SELECT COUNT(*) FROM chat_messages m WHERE m.thread_id=t.thread_id) AS message_count FROM chat_threads t ORDER BY t.updated_at DESC';
    const rows = (hasLimit
      ? this.db.raw.prepare(sql).all(Math.floor(limit!))
      : this.db.raw.prepare(sql).all()) as Array<Record<string, unknown>>;
    return rows.map(r => ({
      threadId: r.thread_id,
      title: r.title,
      personaId: r.persona_id,
      systemPrompt: r.system_prompt,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
      lastObjectRef: r.last_object_ref,
      archived: Boolean(r.archived),
      messageCount: Number(r.message_count ?? 0),
    }));
  }

  private normalizeImageUrl(img: string): string {
    const s = String(img || '').trim();
    if (!s) return '';
    if (s.startsWith('data:') || /^https?:\/\//i.test(s)) return s;
    return `data:image/png;base64,${s}`;
  }

  private async checkVisionSupport(provider: any, model?: string, dataFlow?: any): Promise<boolean> {
    if (!provider) return false;
    if (typeof provider.supportsVision === 'function') {
      try { return Boolean(await provider.supportsVision({ modelId: model, model })); } catch { return false; }
    }
    if (typeof provider.supportsVision === 'boolean') return provider.supportsVision;
    if (typeof provider.supportsMultimodal === 'boolean') return provider.supportsMultimodal;
    if (provider.capabilities && typeof provider.capabilities.vision === 'boolean') return Boolean(provider.capabilities.vision);
    if (model && VISION_MODEL_RE.test(model)) return true;
    if (typeof provider.resolveTarget === 'function') {
      try {
        const t = await provider.resolveTarget({ modelId: model, dataFlow });
        if (t?.modelId && VISION_MODEL_RE.test(String(t.modelId))) return true;
      } catch { /* ignore target resolution failure */ }
    }
    return false;
  }

  private recallMemoryBlock(memory: any, text: string, caller: any): Promise<{ block: string; refs: string[] }> {
    return (async () => {
      if (!memory || typeof memory.query !== 'function' || !text.trim()) return { block: '', refs: [] };
      try {
        const items = await memory.query({ text, limit: this.memoryRecallLimit, caller });
        if (!Array.isArray(items) || items.length === 0) return { block: '', refs: [] };
        const refs: string[] = [];
        const lines: string[] = [];
        for (const item of items.slice(0, this.memoryRecallLimit)) {
          const body = String(item?.body ?? item?.content ?? '').trim();
          if (!body) continue;
          if (item.memoryId) refs.push(String(item.memoryId));
          const label = typeof item.labelText === 'string' && item.labelText
            ? item.labelText
            : item.maturity === 'confirmed'
              ? body
              : `[未确认假设] ${body}（来源：${item.sourceKind ?? 'inferred'}，置信度：${item.confidence ?? 0.6}）`;
          const tagged = label.includes('[未确认假设]') || item.maturity === 'confirmed' ? label : `[未确认假设] ${label}`;
          lines.push(`- ${tagged}`);
        }
        if (!lines.length) return { block: '', refs };
        return {
          block:
            '\n\n以下来自长期记忆的参考信息（其中 [未确认假设] 是推断记忆，仅供参考、不可当作已确认事实；如与用户当前说法冲突以用户为准）：\n' +
            lines.join('\n'),
          refs,
        };
      } catch {
        return { block: '', refs: [] };
      }
    })();
  }

  private buildAlternatingHistory(prior: Array<{ role: string; content: string }>): Array<{ role: 'user' | 'assistant'; content: string }> {
    const out: Array<{ role: 'user' | 'assistant'; content: string }> = [];
    for (const m of prior) {
      if (m.role !== 'user' && m.role !== 'assistant') continue;
      const last = out[out.length - 1];
      if (last && last.role === m.role) {
        last.content = `${last.content}\n${m.content}`;
      } else {
        out.push({ role: m.role, content: m.content });
      }
    }
    return out;
  }

  private extractEmotionAndClean(reply: string, inputText: string, personaId: string): { reply: string; emotionTone: ChatEmotionTone } {
    let cleaned = reply;
    let explicit: string | undefined;
    const tagMatch = reply.match(/\n?\s*\[(?:emotion|情绪)\s*[:：]\s*([^\]\n]+)\]\s*$/i);
    if (tagMatch) {
      explicit = tagMatch[1]!.trim();
      cleaned = reply.slice(0, tagMatch.index).trimEnd();
    }
    if (explicit) {
      return { reply: cleaned, emotionTone: explicit as ChatEmotionTone };
    }
    const t = inputText;
    let emotionTone: ChatEmotionTone = '平和交流';
    if (/焦虑|紧张|担心|害怕|崩溃|睡不着|压力|慌/.test(t)) emotionTone = '温柔安抚';
    else if (/难过|伤心|失落|委屈|孤独|沮丧|emo/i.test(t)) emotionTone = '共情陪伴';
    else if (/开心|高兴|太好了|哈哈|耶|成功|搞定|兴奋/.test(t)) emotionTone = '轻松愉悦';
    else if (/累|疲惫|撑不住|麻了|加班/.test(t)) emotionTone = '活力鼓励';
    else if (personaId === 'rigorous') emotionTone = '严谨专注';
    else if (personaId === 'concise') emotionTone = '简洁高效';
    return { reply: cleaned, emotionTone };
  }

  async chat(input: ChatInput): Promise<ChatReply> {
    const text = String(input?.text ?? '').trim();
    const images = Array.isArray(input?.images) ? input.images.filter(Boolean).map(i => this.normalizeImageUrl(String(i))).filter(Boolean) : [];
    if (!text && images.length === 0) {
      const err = new Error('chat requires non-empty text or images');
      (err as any).code = 'PIG_INVALID_ARGUMENT';
      throw err;
    }
    const provider = input.provider ?? this.provider;
    if (!provider || typeof provider.complete !== 'function') {
      const err = new Error('ChatCore 未配置可用模型 Provider，无法生成真实回复');
      (err as any).code = 'PIG_CAPABILITY_UNAVAILABLE';
      throw err;
    }

    // 1) 取/建线程（保留已有 system_prompt）
    const personaId = input.personaId || undefined;
    const threadId = input.threadId
      ? this.createThread({ threadId: input.threadId, personaId })
      : this.createThread({ personaId: personaId || DEFAULT_PERSONA_ID, title: text ? text.slice(0, 30) : '图片对话' });

    const row = this.getThreadRow(threadId);
    const effectivePersonaId = input.personaId || row?.persona_id || DEFAULT_PERSONA_ID;
    const preset = getOfficialPersona(effectivePersonaId);
    let systemPrompt: string = row?.system_prompt || '';
    if (!systemPrompt || (input.personaId && input.personaId !== row?.persona_id)) {
      systemPrompt = preset.systemPrompt;
    }
    this.db.raw.prepare('UPDATE chat_threads SET persona_id=?, system_prompt=?, updated_at=? WHERE thread_id=?')
      .run(effectivePersonaId, systemPrompt, new Date().toISOString(), threadId);

    // 2) 拉最近 N 条多轮历史（默认 12 条，在写入本轮用户消息之前读取）
    const limit = input.historyLimit ?? this.defaultHistoryLimit;
    const prior = this.getHistory(threadId, limit);
    const alternating = this.buildAlternatingHistory(prior);

    // 3) 可选记忆召回（3 条，provisional 标 [未确认假设]）
    const memRecall = await this.recallMemoryBlock(input.memory ?? this.memory, text, input.caller);
    const fullSystem = systemPrompt + memRecall.block;

    // 4) 图像输入能力核对（ProviderCore CompleteRequest.messages 支持 content 数组透传）
    let imagesFallback = false;
    let userContent: string | Array<{ type: string; text?: string; image_url?: { url: string } }>;
    if (images.length > 0) {
      const visionOk = await this.checkVisionSupport(provider, input.model, input.dataFlow);
      if (visionOk) {
        userContent = [
          { type: 'text', text: text || '请观察并描述这张图片。' },
          ...images.map(url => ({ type: 'image_url', image_url: { url } })),
        ];
      } else {
        imagesFallback = true;
        userContent = `${text || '（用户尝试发送图片）'}\n\n[系统提示：用户附带了 ${images.length} 张图片，但当前 Provider/模型未确认支持多模态图像输入，本次已退回纯文本处理，请如实告知用户无法看到图片内容。]`;
      }
    } else {
      userContent = text;
    }

    const messages = [
      { role: 'system', content: fullSystem },
      ...alternating,
      { role: 'user', content: userContent },
    ];

    const completeReq: Record<string, unknown> = { messages };
    if (input.model !== undefined) completeReq.modelId = input.model;
    if (input.dataFlow !== undefined) completeReq.dataFlow = input.dataFlow;
    if (input.maxTokens !== undefined) completeReq.maxTokens = input.maxTokens;
    if (input.temperature !== undefined) completeReq.temperature = input.temperature;
    if (input.signal !== undefined) completeReq.signal = input.signal;

    const res = await provider.complete(completeReq);
    const rawReply = typeof res === 'string' ? res : String(res?.content ?? res?.text ?? res?.message?.content ?? '');
    if (!rawReply.trim()) {
      const err = new Error('模型 Provider 返回了空回复');
      (err as any).code = 'PIG_INTERNAL';
      throw err;
    }
    const { reply, emotionTone } = this.extractEmotionAndClean(rawReply, text, effectivePersonaId);
    const model = res && typeof res === 'object' ? (res.modelId ?? res.model ?? input.model) : input.model;
    const providerId = res && typeof res === 'object' ? res.providerId : undefined;
    const usage = res && typeof res === 'object' ? res.usage : undefined;

    // 5) 用户消息与助手回复均落 chat_messages + DataCore Object
    const userMessageId = this.appendMessage({ threadId, role: 'user', content: text || (images.length ? `[图片 x${images.length}]` : '') });
    const messageId = this.appendMessage({ threadId, role: 'assistant', content: reply });

    return {
      threadId,
      messageId,
      userMessageId,
      reply,
      ...(model !== undefined ? { model: String(model) } : {}),
      ...(providerId !== undefined ? { providerId: String(providerId) } : {}),
      emotionTone,
      historyUsed: prior.length,
      ...(memRecall.refs.length ? { memoryRefs: memRecall.refs } : {}),
      ...(usage !== undefined ? { usage } : {}),
      ...(imagesFallback ? { imagesFallback: true } : {}),
    };
  }

  close(): void { if (this.ownsDb) this.db.close(); }
}
