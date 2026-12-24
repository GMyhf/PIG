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

export class AnalysisCore {
  private provider?: any;
  constructor(opts: { provider?: any } = {}) {
    this.provider = opts.provider;
  }

  async analyzeRequirement(text: string, opts?: { preferLocalOnly?: boolean; allowLlm?: boolean }): Promise<TaskComputeProfile> {
    if (opts?.allowLlm !== false && this.provider?.complete) {
      try {
        const res = await Promise.race([
          this.provider.complete({
            messages: [
              { role: 'system', content: '你是任务计算画像分析器，只输出 JSON：computeClass(light|cpu_heavy|gpu_req|npu_opt), summary, requiredCapabilities[], estimatedMemoryMb, estimatedDurationSec{min,expected,max}, offlineRequirement, sensitivityLevel(0..3), needsLlm(bool), riskHints[]。不要执行任何工具。' },
              { role: 'user', content: text },
            ],
            maxTokens: 500,
          }),
          new Promise<never>((_, rej) => setTimeout(() => rej(new Error('analysis timeout')), 8000)),
        ]);
        const raw = String(res?.content || '');
        const m = raw.match(/\{[\s\S]*\}/);
        if (m) {
          const parsed = TaskComputeProfileSchema.safeParse({ ...JSON.parse(m[0]), dataFlow: 'owned_nodes_only', source: 'llm' });
          if (parsed.success) return parsed.data;
        }
      } catch {
        // 静默回退确定性规则
      }
    }
    return this.deterministicProfile(text, opts);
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
      offlineRequirement: sensitive ? 'offline_preferred' : 'online_required',
      sensitivityLevel,
      dataFlow: 'owned_nodes_only',
      needsLlm: !requiredCapabilities.length || !/纯本地/.test(text),
      riskHints,
      source: 'deterministic_fallback',
    });
  }
}
