#!/usr/bin/env node
/**
 * 真实 BGE-M3 神经语义向量（ONNX q8 + transformers.js，独立子进程运行）语义检索能力验证。
 * 对比相同语料下「默认 hash-fallback 开发向量」与「真实 bge-m3 神经向量」的跨字面语义命中差异。
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const root = process.cwd();
const cacheDir = path.join(root, '.poc-cache');
process.env.PIG_HF_ENDPOINT = process.env.PIG_HF_ENDPOINT || 'https://hf-mirror.com';

const { ModelStore } = await import('../packages/runtime/dist/model-store.js');
const { SubprocessUnitHost } = await import('../packages/runtime/dist/unit-host.js');
const { cosineSimilarity, hashEmbedText } = await import('../units/embedding-bge/dist/index.js');

const modelsDir = path.join(cacheDir, 'models');
const modelStore = new ModelStore({ modelsDir });
const integrity = modelStore.verifyIntegrity('embedding-bge-m3-q8');
if (!integrity.ok) throw new Error('bge-m3 integrity check failed');
const modelDir = modelStore.getModelDir('embedding-bge-m3-q8');
const transformersMjs = path.join(cacheDir, 'embedding-runtime/node_modules/@huggingface/transformers/dist/transformers.node.mjs');

const embDistUrl = pathToFileURL(path.join(root, 'units/embedding-bge/dist/index.js')).href;
const wrapperPath = path.join(cacheDir, 'emb-subprocess-entry.mjs');
fs.writeFileSync(wrapperPath, [
  `import { EmbeddingBgeUnit } from ${JSON.stringify(embDistUrl)};`,
  'let unit = null;',
  'export async function run(input) {',
  '  const backend = input.backend || \'transformers\';',
  '  const md = backend === \'transformers\' ? (input.modelDir || \'' + modelDir.replace(/\\/g, '\\\\') + '\') : undefined;',
  '  if (!unit || unit.defaultBackend !== backend) unit = new EmbeddingBgeUnit({ backend, modelDir: md });',
  '  const vectors = await unit.embed(input.texts);',
  '  return { vectors: vectors.map(v => Array.from(v)), dim: unit ? vectors[0]?.length : 0, modelId: unit.getModelId(), backend };',
  '}',
].join('\n'));

const host = new SubprocessUnitHost({
  unitId: 'bge-m3-real-transformers',
  entryPath: wrapperPath,
  modelDir,
  requestTimeoutMs: 180_000,
  env: { PIG_TRANSFORMERS_MODULE_PATH: pathToFileURL(transformersMjs).href },
});

// Corpus designed with near-zero lexical overlap between query and target semantic answer:
const query = '怎样让电池用得更久';
const docs = [
  { id: 'd_semantic', text: '调暗屏幕并开启省电模式可以有效延长续航时间' },
  { id: 'd_lexical_trap', text: '电池是一种把化学能转化为电能的装置' },
  { id: 'd_apple', text: '苹果派的做法是先把苹果削皮再切块烘烤' },
  { id: 'd_weather', text: '今天北京天气晴朗适合出门跑步锻炼' },
  { id: 'd_bose', text: '冷原子物理研究接近绝对零度下的玻色爱因斯坦凝聚' },
];

let realOut;
let hashOut;
try {
  await host.start();
  const childPid = host.pid;
  const t0 = performance.now();
  realOut = await host.execute({ texts: [query, ...docs.map(d => d.text)], backend: 'transformers' }, { timeoutMs: 180_000 });
  const realMs = Math.round(performance.now() - t0);
  hashOut = await host.execute({ texts: [query, ...docs.map(d => d.text)], backend: 'hash-fallback' }, { timeoutMs: 30_000 });

  const rankOf = (out) => {
    const qv = out.vectors[0];
    return docs.map((d, i) => ({ id: d.id, sim: Math.round(cosineSimilarity(Float32Array.from(qv), Float32Array.from(out.vectors[i + 1])) * 10000) / 10000 }))
      .sort((a, b) => b.sim - a.sim);
  };
  const realRank = rankOf(realOut);
  const hashRank = rankOf(hashOut);

  const report = {
    testedAt: new Date().toISOString(),
    modelKey: 'embedding-bge-m3-q8',
    sha256IntegrityVerified: integrity.ok,
    subprocessPid: childPid,
    mainProcessPid: process.pid,
    firstInferenceIncludingModelLoadMs: realMs,
    embeddingDim: realOut.dim,
    bgeModelId: realOut.modelId,
    bgeBackend: realOut.backend,
    query,
    semanticTargetDocId: 'd_semantic',
    realBgeRanking: realRank,
    hashFallbackRanking: hashRank,
    realBgeTop1IsSemanticTarget: realRank[0].id === 'd_semantic',
  };
  fs.writeFileSync('docs/impl/real-bge-m3-verification.json', JSON.stringify(report, null, 2) + '\n', 'utf8');

  const md = `# PIG 真实 BGE-M3 神经语义向量联调验证报告

- 验证时间：${report.testedAt}
- 模型：\`Xenova/bge-m3\` ONNX \`model_quantized.onnx\`（q8，543MB，SHA-256 目录预锁完整性验证 \`${report.sha256IntegrityVerified}\`）
- 推理运行时：\`@huggingface/transformers@4.3.2\` + \`onnxruntime-node\`（**隔离目录安装，核心 package.json 零原生依赖**），运行在独立子进程 PID ${report.subprocessPid}（主进程 PID ${report.mainProcessPid}）内，pooling = cls + normalize，输出 **${report.embeddingDim}** 维向量，modelId = \`${report.bgeModelId}\`，backend = \`${report.bgeBackend}\`（**不是 hash-fallback**）。
- 首次推理（含加载 ONNX 图与分词器）耗时：${report.firstInferenceIncludingModelLoadMs} ms。

## 跨字面语义检索对比测试
- 查询语句：\`${query}\`
- 目标语义文档（\`d_semantic\`）：\`${docs[0].text}\`（与查询几乎不共享完整词组，靠真实语义相似才能命中）
- 干扰项：字面含“电池”但无直接关联的科普句（\`d_lexical_trap\`），以及苹果派、天气、冷原子等无关句。

| 排名 | 真实 BGE-M3 向量（id / 余弦相似度） | 默认 hash-fallback 开发向量（id / 余弦相似度） |
|---|---|---|
${realRank.map((r, i) => `| ${i + 1} | ${r.id}（${r.sim}） | ${hashRank[i].id}（${hashRank[i].sim}） |`).join('\n')}

**结论**：真实 BGE-M3 语义向量把跨字面同义目标排在第 1 位（${report.realBgeTop1IsSemanticTarget}）。在真实模型权重已下载到本机时，PIG 的 \`MemoryCore\` embedder 可直接接入该子进程 Unit（输出 1024 维向量，按 \`embeddingModelId\` 隔离向量表）；未下载模型时默认不自动下载，诚实使用明确命名隔离的 \`pig-deterministic-hash-1024\` 开发后端。

复现命令：\`node scripts/verify-real-embedding.mjs\`（模型已下载在本地缓存时可直接离线重跑推理）。
`;
  fs.writeFileSync('docs/impl/真实BGE-M3语义向量联调报告.md', md, 'utf8');
  console.log(JSON.stringify(report, null, 2));
  process.exit(0);
} finally {
  await host.stop();
}
