/**
 * AnalysisCore — v1.3 §4.1 Analysis Core：需求拆解产出 TaskComputeProfile（供 Calc 消费），不执行工具。
 */
import { z } from 'zod';

export const TaskComputeProfileSchema = z.object({
  computeClass: z.enum(['light', 'cpu_heavy', 'gpu_req', 'npu_opt']),
  summary: z.string(),
  requiredCapabilities: z.array(z.string()),
  estimatedMemoryMb: z.number().int().positive(),
  estimatedDurationSec: z.object({ min: z.number(), expected: z.number(), max: z.number() }),
  /** Calc computeProfile 兼容别名（与 estimatedMemoryMb 同值）。 */
  memoryMb: z.number().int().positive().optional(),
  /** Calc computeProfile 兼容字段（数值秒，等于 estimatedDurationSec.expected）。 */
  expectedDurationSec: z.number().positive().optional(),
  offlineRequirement: z.enum(['must_offline', 'offline_preferred', 'online_required']),
  sensitivityLevel: z.number().int().min(0).max(3),
  dataFlow: z.union([
    z.literal('owned_nodes_only'),
    z.literal('trusted_lan'),
    z.object({ kind: z.literal('approved_cloud_providers'), providers: z.array(z.string()) }),
  ]),
  needsLlm: z.boolean(),
  riskHints: z.array(z.string()),
  source: z.string().optional(),
});
export type TaskComputeProfile = z.infer<typeof TaskComputeProfileSchema>;

export const ANALYSIS_CORE_META = {
  deliveryClass: 'official_core',
  core: 'AnalysisCore',
  spec: 'PIG-v1.3 §4.1 / §11.1',
} as const;

export const DecomposeStepSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  capabilityId: z.string().min(1).optional(),
  kind: z.enum(['capability', 'llm', 'transform', 'approval']),
  dependsOn: z.array(z.string()),
  sideEffectClass: z.string().default('none'),
});
export type DecomposeStep = z.infer<typeof DecomposeStepSchema> & { computeProfile: TaskComputeProfile };

const LlmDecompositionSchema = z.object({
  goal: z.string().min(1),
  rationale: z.string().optional().default(''),
  steps: z.array(DecomposeStepSchema).min(1),
});

export interface DecomposeTaskInput {
  text: string;
  contextSummary?: string;
  availableCapabilities?: string[];
  allowLlm?: boolean;
  dataFlow?: string;
}

export interface DecomposeTaskResult {
  goal: string;
  steps: DecomposedStepWithProfile[];
  rationale: string;
  computeProfile: TaskComputeProfile;
  source: 'llm' | 'deterministic';
}
export type DecomposedStepWithProfile = z.infer<typeof DecomposeStepSchema> & { computeProfile: TaskComputeProfile };

const APPROVAL_RE = /审批|审核|批准|人工确认|确认后|授权后才|签字|请示/;
const EXTERNAL_SIDE_EFFECT_RE = /写入|保存|修改|删除|发送|发布|提交|上传|推送|下单|支付|转账|部署|安装|清理|覆盖|发邮件|邮件发/;
const PARALLEL_RE = /^(?:同时|并行|另外|另一方面|独立地)|并行执行|同时进行/;
const VISION_LLM_RE = /总结|摘要|撰写|润色|翻译|理解|分析|解读|规划|问答|解释/;

/** Kahn 拓扑排序：校验 dependsOn 引用存在且无环，返回拓扑序索引；失败返回 null。 */
export function topologicalStepOrder(steps: Array<{ id: string; dependsOn: string[] }>): number[] | null {
  const indexById = new Map<string, number>();
  steps.forEach((s, i) => {
    if (indexById.has(s.id)) return;
    indexById.set(s.id, i);
  });
  if (indexById.size !== steps.length) return null;
  const indegree = new Array<number>(steps.length).fill(0);
  const adj: number[][] = steps.map(() => []);
  for (let i = 0; i < steps.length; i++) {
    const seenDeps = new Set<string>();
    for (const dep of steps[i]!.dependsOn) {
      if (dep === steps[i]!.id || !indexById.has(dep)) return null;
      if (seenDeps.has(dep)) return null;
      seenDeps.add(dep);
      const j = indexById.get(dep)!;
      adj[j]!.push(i);
      indegree[i]!++;
    }
  }
  const queue: number[] = [];
  indegree.forEach((d, i) => { if (d === 0) queue.push(i); });
  const order: number[] = [];
  while (queue.length) {
    const cur = queue.shift()!;
    order.push(cur);
    for (const nxt of adj[cur]!) {
      indegree[nxt]!--;
      if (indegree[nxt] === 0) queue.push(nxt);
    }
  }
  return order.length === steps.length ? order : null;
}

export class AnalysisCore {
  private provider?: any;
  private dataFlowDefault?: string;
  private lastTaskComputeProfile: TaskComputeProfile | null = null;
  constructor(opts: { provider?: any; dataFlow?: string } = {}) {
    this.provider = opts.provider;
    this.dataFlowDefault = opts.dataFlow;
  }

  setProvider(provider: any): void { this.provider = provider; }

  /** 最近一次真实 decomposeTask/analyzeRequirement 任务画像（供 Core Inspector 查询，非固定样例）。 */
  getLastTaskComputeProfile(): TaskComputeProfile | null {
    return this.lastTaskComputeProfile ? { ...this.lastTaskComputeProfile } : null;
  }

  private rememberProfile<T extends { computeProfile: TaskComputeProfile } | TaskComputeProfile>(result: T): T {
    const p = (result as { computeProfile?: TaskComputeProfile })?.computeProfile ?? (result as TaskComputeProfile);
    if (p && typeof p === 'object' && p.computeClass) this.lastTaskComputeProfile = { ...p };
    return result;
  }

  async analyzeRequirement(text: string, opts?: { preferLocalOnly?: boolean; allowLlm?: boolean; dataFlow?: string }): Promise<TaskComputeProfile> {
    if (opts?.allowLlm !== false && this.provider?.complete) {
      try {
        const df = opts?.dataFlow ?? this.dataFlowDefault;
        const res = await Promise.race([
          this.provider.complete({
            messages: [
              { role: 'system', content: '你是任务计算画像分析器，只输出 JSON：computeClass(light|cpu_heavy|gpu_req|npu_opt), summary, requiredCapabilities[], estimatedMemoryMb, estimatedDurationSec{min,expected,max}, offlineRequirement, sensitivityLevel(0..3), needsLlm(bool), riskHints[]。不要执行任何工具。' },
              { role: 'user', content: text },
            ],
            maxTokens: 500,
            ...(df !== undefined ? { dataFlow: df } : {}),
          }),
          new Promise<never>((_, rej) => setTimeout(() => rej(new Error('analysis timeout')), 8000)),
        ]);
        const raw = String(res?.content || '');
        const m = raw.match(/\{[\s\S]*\}/);
        if (m) {
          const rawObj = JSON.parse(m[0]);
          const durationObj = rawObj.estimatedDurationSec;
          const expSec = typeof durationObj === 'object' && durationObj !== null
            ? Number(durationObj.expected ?? durationObj.min ?? 30)
            : Number(durationObj ?? rawObj.expectedDurationSec ?? 30);
          const parsed = TaskComputeProfileSchema.safeParse({
            ...rawObj,
            estimatedMemoryMb: Number(rawObj.estimatedMemoryMb ?? rawObj.memoryMb ?? 512),
            estimatedDurationSec: typeof durationObj === 'object' && durationObj !== null
              ? durationObj
              : { min: expSec, expected: expSec, max: Math.max(expSec, expSec * 2) },
            memoryMb: Number(rawObj.memoryMb ?? rawObj.estimatedMemoryMb ?? 512),
            expectedDurationSec: Number.isFinite(expSec) && expSec > 0 ? expSec : 30,
            offlineRequirement: rawObj.offlineRequirement === 'online_required' ? 'offline_preferred' : (rawObj.offlineRequirement ?? 'offline_preferred'),
            dataFlow: rawObj.dataFlow ?? 'owned_nodes_only',
            source: 'llm',
          });
          if (parsed.success) return this.rememberProfile(parsed.data);
        }
      } catch {
        // 静默回退确定性规则
      }
    }
    return this.rememberProfile(this.deterministicProfile(text, opts));
  }

  deterministicProfile(text: string, opts?: { preferLocalOnly?: boolean }): TaskComputeProfile {
    const t = text.toLowerCase();
    let computeClass: TaskComputeProfile['computeClass'] = 'light';
    const requiredCapabilities: string[] = [];
    const riskHints: string[] = [];

    if (/训练|train|渲染|render|3d|blender/.test(t)) {
      computeClass = 'gpu_req';
    } else if (/语音|转写|asr|录音|会议记录|embedding|向量|嵌入/.test(t)) {
      computeClass = 'npu_opt';
      if (/语音|转写|asr|录音/.test(t)) requiredCapabilities.push('ai.pig.asr.transcribe');
      if (/向量|嵌入|embedding/.test(t)) requiredCapabilities.push('ai.pig.embedding.embed');
    } else if (/代码|编译|批处理|跑批|python|脚本|数据分析|计算/.test(t)) {
      computeClass = 'cpu_heavy';
      requiredCapabilities.push('compute.code.exec');
    }
    if (/网页|搜索|抓取|树洞|pkuknow|邮箱|邮件|下载/.test(t)) {
      riskHints.push('may_require_network_or_external_connector');
    }
    const sensitive = /录音|会议|微信|隐私|身份证|病历|健康|内部资料|敏感|电子书|聊天/.test(text) || Boolean(opts?.preferLocalOnly);
    const sensitivityLevel = sensitive ? 2 : 1;
    const durationMap = {
      light: { min: 5, expected: 20, max: 60 },
      cpu_heavy: { min: 30, expected: 180, max: 600 },
      gpu_req: { min: 30, expected: 120, max: 300 },
      npu_opt: { min: 5, expected: 30, max: 120 },
    }[computeClass];
    const memMap = { light: 512, cpu_heavy: 4096, gpu_req: 8192, npu_opt: 2048 };

    return TaskComputeProfileSchema.parse({
      computeClass,
      summary: text.slice(0, 120),
      requiredCapabilities: Array.from(new Set(requiredCapabilities)),
      estimatedMemoryMb: memMap[computeClass],
      estimatedDurationSec: durationMap,
      memoryMb: memMap[computeClass],
      expectedDurationSec: durationMap.expected,
      offlineRequirement: 'offline_preferred',
      sensitivityLevel,
      dataFlow: 'owned_nodes_only',
      needsLlm: !requiredCapabilities.length || !/纯本地/.test(text),
      riskHints,
      source: 'deterministic_fallback',
    });
  }

  /**
   * 任务与资源拆解（v1.3 §11.1：前置一次 LLM 拆解并填每步 TaskComputeProfile，不在每步调 LLM）。
   * LLM 输出经正则抽取 + Zod 校验 + dependsOn 引用与拓扑无环校验；任一失败回退确定性拆解。
   */
  async decomposeTask(input: DecomposeTaskInput): Promise<DecomposeTaskResult> {
    const text = String(input?.text ?? '').trim();
    if (!text) {
      const err = new Error('decomposeTask requires non-empty text');
      (err as any).code = 'PIG_INVALID_ARGUMENT';
      throw err;
    }
    const fallback = () => this.deterministicDecompose(text, input);

    if (input.allowLlm !== false && this.provider && typeof this.provider.complete === 'function') {
      try {
        const capHint = input.availableCapabilities?.length
          ? `可调用能力 capabilityId 列表：${input.availableCapabilities.join(', ')}。优先使用列表中的能力，不匹配时可省略 capabilityId。`
          : '未提供可用能力清单，可按常识给出可能的 capabilityId 或留空。';
        const df = input.dataFlow ?? this.dataFlowDefault;
        const res = await Promise.race([
          this.provider.complete({
            messages: [
              {
                role: 'system',
                content:
                  '你是 PIG 任务拆解器（Analysis Core）。把用户目标拆解为有序、无环的执行步骤。' +
                  '严格只输出一个 JSON 对象（不要 Markdown 代码块、不要多余解释）：' +
                  '{"goal":"总体目标","rationale":"拆解理由","steps":[{"id":"s1","title":"步骤简述","capabilityId":"可选能力ID","kind":"capability|llm|transform|approval","dependsOn":["前置步骤id"],"sideEffectClass":"none|read_only|side_effect"}]}。' +
                  '规则：kind 只能是 capability（调用具体工具）、llm（模型推理生成）、transform（确定性转换/处理）、approval（人工审批门控）；' +
                  'dependsOn 只能引用前面已存在的步骤 id 或并行无前置；涉及写入/发送/删除或审批的步骤标 sideEffectClass 为 "side_effect"，纯审批步骤 kind 为 "approval"。',
              },
              {
                role: 'user',
                content: `${text}${input.contextSummary ? `\n\n上下文摘要：${input.contextSummary}` : ''}\n\n${capHint}`,
              },
            ],
            maxTokens: 1200,
            temperature: 0.1,
            ...(df !== undefined ? { dataFlow: df } : {}),
          }),
          new Promise<never>((_, rej) => setTimeout(() => rej(new Error('decompose timeout')), 20000)),
        ]);
        const raw = typeof res === 'string' ? res : String(res?.content ?? res?.text ?? '');
        const m = raw.match(/\{[\s\S]*\}/);
        if (m) {
          const parsedJson = JSON.parse(m[0]);
          const parsed = LlmDecompositionSchema.safeParse(parsedJson);
          if (parsed.success) {
            const p = parsed.data;
            const order = topologicalStepOrder(p.steps);
            if (order) {
              // 归一化 dependsOn 去重，按 LLM 声明顺序保留语义并保证 id 引用完整
              const normalized: DecomposedStepWithProfile[] = p.steps.map((s, idx) => {
                const unsupportedCap = Boolean(
                  s.capabilityId && s.kind === 'capability' && input.availableCapabilities?.length && !input.availableCapabilities.includes(s.capabilityId),
                );
                const capabilityId = unsupportedCap ? undefined : s.capabilityId;
                const kind: DecomposedStepWithProfile['kind'] = unsupportedCap ? 'llm' : s.kind;
                const profile = this.deterministicProfile(`${s.title} ${text.slice(0, 60)}`);
                if (capabilityId && !profile.requiredCapabilities.includes(capabilityId)) {
                  profile.requiredCapabilities = Array.from(new Set([...profile.requiredCapabilities, capabilityId]));
                }
                if (s.sideEffectClass === 'side_effect' && !profile.riskHints.includes('side_effect')) {
                  profile.riskHints = [...profile.riskHints, 'side_effect'];
                }
                return {
                  id: s.id || `s${idx + 1}`,
                  title: s.title,
                  ...(capabilityId ? { capabilityId } : {}),
                  kind,
                  dependsOn: Array.from(new Set(s.dependsOn)),
                  sideEffectClass: s.sideEffectClass || 'none',
                  computeProfile: profile,
                };
              });
              const llmResult: DecomposeTaskResult = {
                goal: p.goal,
                steps: normalized,
                rationale: p.rationale || '由 LLM 前置拆解并通过 Schema 与 DAG 拓扑校验',
                computeProfile: this.deterministicProfile(text),
                source: 'llm',
              };
              return this.rememberProfile(llmResult);
            }
          }
        }
      } catch {
        // 静默回退确定性拆解
      }
    }
    return this.rememberProfile(fallback());
  }

  /** 确定性多步拆解：按分号/然后/接着/并且/步骤编号/换行切分，识别串行依赖与并行独立项、审批与副作用。 */
  deterministicDecompose(text: string, input: DecomposeTaskInput = { text }): DecomposeTaskResult {
    const trimmed = text.trim();
    // 记录每个片段前的完整分隔符序列，用于识别“同时/并行”等并行独立项（兼容“；同时”连续分隔符）
    const tokenRe = /(;|；|\n+|然后|接着|随后|之后|并且|同时|最后|步骤\s*\d+\s*[:：]?|\d+\s*[、.）)]\s*)/g;
    const rawParts: Array<{ text: string; sep: string }> = [];
    let lastIndex = 0;
    let pendingSep = '';
    let match: RegExpExecArray | null;
    while ((match = tokenRe.exec(trimmed)) !== null) {
      const seg = trimmed.slice(lastIndex, match.index).trim();
      if (seg) {
        rawParts.push({ text: seg, sep: pendingSep });
        pendingSep = match[0];
      } else {
        pendingSep += match[0];
      }
      lastIndex = tokenRe.lastIndex;
    }
    const tail = trimmed.slice(lastIndex).trim();
    if (tail) rawParts.push({ text: tail, sep: pendingSep });

    // 若无显式分隔但含编号列表（如 "1. xxx 2. xxx" 已被上面匹配），rawParts 已覆盖；过滤过短碎词
    const cleanedParts = rawParts
      .map(p => ({
        sep: p.sep,
        raw: p.text,
        text: p.text
          .replace(/^(?:第?[一二三四五六七八九十\d]+\s*步?\s*[:：、.]\s*)/, '')
          .replace(/^(?:首先|先要|先|再|然后再|然后|接着|随后|最后|并且|同时)\s*/, '')
          .trim(),
      }))
      .filter(p => p.text.length > 0);

    const parts = cleanedParts.length > 0 ? cleanedParts : [{ sep: '', raw: trimmed, text: trimmed }];
    const steps: DecomposedStepWithProfile[] = [];

    for (let i = 0; i < parts.length; i++) {
      const part = parts[i]!;
      const seg = part.text;
      const id = `s${i + 1}`;
      const isApproval = APPROVAL_RE.test(seg);
      const hasSideEffect = EXTERNAL_SIDE_EFFECT_RE.test(seg);
      const isParallel = PARALLEL_RE.test(part.raw) || /同时|并行/.test(part.sep);

      // 显式步骤引用（如“步骤2的结果”“第1步”）优先加入 dependsOn
      const explicitDeps: string[] = [];
      const refRe = /(?:步骤|第)\s*(\d{1,2})\s*步?/g;
      let rm: RegExpExecArray | null;
      while ((rm = refRe.exec(seg)) !== null) {
        const n = Number(rm[1]);
        if (n >= 1 && n <= steps.length) explicitDeps.push(`s${n}`);
      }

      let dependsOn: string[];
      if (isParallel) {
        // 并行独立项：不依赖上一步，若有显式引用则保留
        dependsOn = Array.from(new Set(explicitDeps));
      } else if (i === 0) {
        dependsOn = Array.from(new Set(explicitDeps));
      } else if (explicitDeps.length > 0) {
        // 有明确前置引用时以显式引用为准（避免与“先/前一步”混合出错）
        dependsOn = Array.from(new Set(explicitDeps));
      } else {
        // 默认串行链
        dependsOn = [`s${i}`];
      }

      // 匹配 capabilityId：优先 availableCapabilities 关键词匹配，再内置映射
      const capabilityId = this.matchCapability(seg, input.availableCapabilities);
      let kind: DecomposedStepWithProfile['kind'];
      if (isApproval) {
        kind = 'approval';
      } else if (capabilityId) {
        kind = 'capability';
      } else if (VISION_LLM_RE.test(seg)) {
        kind = 'llm';
      } else {
        kind = 'transform';
      }

      const sideEffectClass = hasSideEffect || isApproval ? 'side_effect' : 'none';
      const profile = this.deterministicProfile(seg);
      if (capabilityId) {
        profile.requiredCapabilities = Array.from(new Set([capabilityId, ...profile.requiredCapabilities]));
      }
      if (sideEffectClass === 'side_effect') {
        profile.riskHints = Array.from(new Set([...profile.riskHints, 'side_effect']));
        profile.sensitivityLevel = Math.max(profile.sensitivityLevel, 2);
      }
      if (kind === 'approval') {
        profile.riskHints = Array.from(new Set([...profile.riskHints, 'requires_approval']));
      }

      steps.push({
        id,
        title: seg.length > 60 ? `${seg.slice(0, 60)}…` : seg,
        ...(capabilityId ? { capabilityId } : {}),
        kind,
        dependsOn,
        sideEffectClass,
        computeProfile: profile,
      });
    }

    // 声明顺序本身即拓扑序（所有 dependsOn 只指向更早的步骤 id）；仅做无环断言，不打乱用户步骤顺序
    const order = topologicalStepOrder(steps);
    const finalSteps = order ? steps : steps.map((s, i) => ({ ...s, id: `s${i + 1}`, dependsOn: i === 0 ? [] : [`s${i}`] }));
    const remapped = this.reassignSequentialIds(finalSteps);

    const goal = trimmed.length > 60 ? `${trimmed.slice(0, 60)}…` : trimmed;
    return {
      goal,
      steps: remapped,
      rationale: `按分隔符/步骤编号拆解为 ${remapped.length} 步，串行依赖与并行独立项按连接词识别，写入/审批步骤标注 side_effect 与 approval。`,
      computeProfile: this.deterministicProfile(trimmed),
      source: 'deterministic',
    };
  }

  private reassignSequentialIds(steps: DecomposedStepWithProfile[]): DecomposedStepWithProfile[] {
    const map = new Map<string, string>();
    steps.forEach((s, i) => map.set(s.id, `s${i + 1}`));
    return steps.map((s, i) => ({
      ...s,
      id: `s${i + 1}`,
      dependsOn: s.dependsOn.map(d => map.get(d) ?? d).filter(d => d !== `s${i + 1}`),
    }));
  }

  private matchCapability(seg: string, available?: string[]): string | undefined {
    const lower = seg.toLowerCase();
    const builtins: Array<{ re: RegExp; cap: string }> = [
      { re: /网页搜索|联网搜索|搜一下|搜索|检索|查资料/, cap: 'web.search' },
      { re: /代码|脚本|python|计算|跑批|编译/, cap: 'compute.code.exec' },
      { re: /语音|转写|录音/, cap: 'ai.pig.asr.transcribe' },
      { re: /向量|嵌入|embedding/i, cap: 'ai.pig.embedding.embed' },
    ];
    if (available && available.length) {
      // 先尝试内置能力若在 available 中
      for (const b of builtins) {
        if (b.re.test(seg) && available.includes(b.cap)) return b.cap;
      }
      // 按 available 能力 id 关键词片段匹配
      for (const cap of available) {
        const tokens = cap.split(/[._-]/).filter(t => t.length >= 2);
        if (tokens.some(t => seg.includes(t))) return cap;
      }
      return undefined;
    }
    for (const b of builtins) {
      if (b.re.test(seg) || b.re.test(lower)) return b.cap;
    }
    return undefined;
  }
}
