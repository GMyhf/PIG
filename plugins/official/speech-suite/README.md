# PIG 官方语音套件（`official.speech-suite`）

**同一语音模型底座 + 3 个注入脚本 → 语音输入 / 语音通话 / 会议文件转写。**
插件目录内所有 `.mjs` 仅 `import` `node:*` 内置模块或本目录相对路径文件，绝不裸导入 `@pig/*`，因此安装到 `<dataDir>/plugins/official.speech-suite/<version>/` 后可直接独立运行。

## 目录与契约 v1

- `pig-plugin.json`：`manifestVersion: 1`，`defaultEnabled: true`
- `model/speech-model.mjs`：共享模型入口
  - 导出 `async function createModel(init)`（推荐签名）：
    - `init.ref`：模型引用名（`'speech-model'`）
    - `init.getConfig()`：返回合并配置对象（同步或 Promise 均可，模型内部已 `await`），含 `ttsEnabled`、`ttsVoiceRegex`
    - `init.services`：运行时服务集合（含 `transcribeWav`、`gateway`、`ttsSynthesize` 等）与 `fetch`
    - 同时兼容 `{ modelRef, config, services }` 形式
    - 返回值：模型实例对象，含 `instanceId`（每次 `createModel` 唯一字符串）、`asr(wavPathOrBuffer)`、`tts(text)`、`segmentWav(buffer, opts)`、`dispose()`；并额外导出 `splitWavBufferBySilence(wavBuffer, opts)` 纯函数与 `modelStats`
  - `PluginEcosystemManager` 按插件实例缓存 `models.get('speech-model')` 的返回 Promise，因此三个脚本并发或先后调用拿到的都是**同一个模型实例**（`instanceId` 完全相同）；`disable` / `uninstall` / 切换版本时会调用 `dispose()` 并清空缓存。
- `adapters/asr-input.mjs` → 能力 `speech.transcribe`（`read_only`）
  - 入参：`{ wavPath?: string, audioBase64?: string, text?: string }`
  - 返回：`{ ok: true, text, source: 'speech.transcribe', fromText: boolean, modelInstanceId, sharedModel: true, isMock: false }`
  - `text` 非空时直接回传并标 `fromText: true`（无麦克风模拟），否则走真实 ASR。
- `adapters/voice-call.mjs` → 能力 `speech.voice_turn`（`read_only`）
  - 入参：`{ wavPath?: string, audioBase64?: string, text?: string, threadId?: string, personaId?: string }`
  - 返回：`{ ok: true, transcript, reply, threadId, audioBase64: string|null, audioFormat: 'wav', ttsUnavailable: boolean, modelInstanceId, sharedModel: true, isMock: false }`（空转写文本时 `emptyTranscript: true`）
  - `text` 优先，否则先 ASR；调 `services.chat.chat({ text, threadId, personaId: personaId || 'companion' })`（回退 `services.chatComplete`）；`ttsEnabled !== false` 时调 `model.tts(reply)`。TTS 默认返回真实 RIFF WAV（base64 以 `UklGR` 开头），手机 PWA / 浏览器可直接播放，不依赖本机外放。
- `adapters/file-transcribe.mjs` → 能力 `speech.transcribe_file`（`read_only`）
  - 入参：`{ wavPath?: string, audioBase64?: string, filename?: string, summarize?: boolean }`
  - 返回：`{ ok: true, transcript, segmentsCount, durationMs, summary: string|null, objectRef: string|null, modelInstanceId, sharedModel: true, isMock: false }`
  - 20ms RMS 能量自适应阈值静音切句（`[mm:ss]` 时间戳）→ 并发 ≤2 ASR → 可选 `services.provider.complete` 生成会议纪要（失败不阻断）→ `services.dataCore.createObject` 写入 `namespace: 'meetings'`。

## ASR / TTS 真实性说明

- `model.asr`：优先 `services.transcribeWav({ wavPath?, audioBase64? })`（NodeRuntime 上即 sherpa 子进程入口，返回 string 或 `{ text }` 均兼容），回退 `services.gateway.invoke('ai.pig.asr.transcribe', { wavPath })`。两者都不可用时抛出 `code = 'PIG_CAPABILITY_UNAVAILABLE'` 错误，绝不伪造文本。
- `model.tts`：优先 `services.ttsSynthesize`；否则 Windows 上用异步 `spawn('powershell.exe', ...)`（非阻塞主线程、30s 超时、单引号转义防注入）调 `SAPI.SpFileStream` + `SAPI.SpVoice`（匹配 `ttsVoiceRegex`），失败自动回退 `System.Speech.Synthesis.SpeechSynthesizer.SetOutputToWaveFile`。失败或非 Windows 返回 `{ audioBase64: null, ttsUnavailable: true, reason }`。

## 挂载到 NodeRuntime（供 lead 参考）

在 `packages/runtime/src/node-runtime.ts` 中（由 lead 集成，本任务未改动该文件）：

```ts
import { PluginEcosystemManager } from './plugin-ecosystem.js';

// NodeRuntime 构造完成 capabilities / gateway / vault / data / chat / provider / asr 后：
this.pluginEcosystem = new PluginEcosystemManager({
  dataDir: this.dataDir,
  nodeId: this.nodeId,                 // 与 capabilities 本地注册 nodeId 保持一致
  vault: this.vault,                   // CredentialVault
  capabilities: this.capabilities,     // CapabilityRegistry
  gateway: this.gateway,               // CapabilityGateway
  bundledDir: path.resolve(process.cwd(), 'plugins/official'),
  runtimeServices: {
    dataCore: this.data,
    memory: this.memory,
    provider: this.provider,
    chat: this.chat,
    gateway: this.gateway,
    workflow: this.workflow,
    routine: this.routine,
    transcribeWav: (input: { wavPath?: string; audioBase64?: string }) => this.transcribeWav(input),
    // asrTranscribe: ..., ttsSynthesize: ...（如有自定义实现）
  },
});

// 在 NodeRuntime.start() 中：
await this.pluginEcosystem.startEnabledOnBoot();
// 或按需：await this.pluginEcosystem.ensureEnabled('official.speech-suite');
```

配置管理：直接复用 `manager.getConfig(pluginId)` / `manager.getConfigSchema(pluginId)` / `manager.updateConfig(pluginId, patch)`（secret 字段自动存 Vault，公开视图只返回 `<key>IsSet` / `<key>Configured`，不返回明文或片段）。
