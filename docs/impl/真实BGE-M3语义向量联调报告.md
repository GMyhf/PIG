# PIG 真实 BGE-M3 神经语义向量联调验证报告

- 验证时间：2026-12-23T19:18:58.931Z
- 模型：`Xenova/bge-m3` ONNX `model_quantized.onnx`（q8，543MB，SHA-256 目录预锁完整性验证 `true`）
- 推理运行时：`@huggingface/transformers@4.3.2` + `onnxruntime-node`（**隔离目录安装，核心 package.json 零原生依赖**），运行在独立子进程 PID 28900（主进程 PID 18280）内，pooling = cls + normalize，输出 **1024** 维向量，modelId = `Xenova/bge-m3`，backend = `transformers`（**不是 hash-fallback**）。
- 首次推理（含加载 ONNX 图与分词器）耗时：3076 ms。

## 跨字面语义检索对比测试
- 查询语句：`怎样让电池用得更久`
- 目标语义文档（`d_semantic`）：`调暗屏幕并开启省电模式可以有效延长续航时间`（与查询几乎不共享完整词组，靠真实语义相似才能命中）
- 干扰项：字面含“电池”但无直接关联的科普句（`d_lexical_trap`），以及苹果派、天气、冷原子等无关句。

| 排名 | 真实 BGE-M3 向量（id / 余弦相似度） | 默认 hash-fallback 开发向量（id / 余弦相似度） |
|---|---|---|
| 1 | d_semantic（0.707） | d_lexical_trap（0.1847） |
| 2 | d_lexical_trap（0.6731） | d_semantic（0.0857） |
| 3 | d_apple（0.3839） | d_bose（0.0567） |
| 4 | d_weather（0.3739） | d_weather（0.0435） |
| 5 | d_bose（0.285） | d_apple（0.0295） |

**结论**：真实 BGE-M3 语义向量把跨字面同义目标排在第 1 位（true）。在真实模型权重已下载到本机时，PIG 的 `MemoryCore` embedder 可直接接入该子进程 Unit（输出 1024 维向量，按 `embeddingModelId` 隔离向量表）；未下载模型时默认不自动下载，诚实使用明确命名隔离的 `pig-deterministic-hash-1024` 开发后端。

复现命令：`node scripts/verify-real-embedding.mjs`（模型已下载在本地缓存时可直接离线重跑推理）。
