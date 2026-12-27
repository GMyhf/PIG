package ai.pig.mobile

import android.content.res.AssetManager
import android.util.Log
import java.io.File
import java.lang.reflect.Method

/**
 * SherpaAsrBridge — Paraformer 本地垂类 ASR 桥（ADR-0041 / ADR-0042）。
 * 跨平台统一能力名：ai.pig.asr.transcribe。模型文件由用户显式导入，APK 不捆绑模型权重。
 *
 * P1-AND-2 修复说明：
 * 官方 libsherpa-onnx-jni.so 只为 `com.k2fsa.sherpa.onnx.*` 提供 JNI 导出符号，
 * 不会为 `ai.pig.mobile.SherpaAsrBridge` 的自定义 JNI 方法提供符号。
 * 因此本类不声明任何 JNI native 方法，而是在运行时通过**反射**调用官方 AAR 的 Java/Kotlin API：
 *   OfflineParaformerModelConfig -> OfflineModelConfig -> FeatureConfig -> OfflineRecognizerConfig
 *   -> OfflineRecognizer(assetManager=null, config) -> createStream / acceptWaveform / decode / getResult / release。
 * 这样未把官方 AAR 加入编译 classpath 时工程仍可编译通过；缺少 AAR/.so/模型时返回诚实错误而不崩溃。
 * 已用官方 sherpa-onnx 1.13.4 AAR javap 核对上述类名、无参构造与 setter/createStream/getResult 签名。
 */
class SherpaAsrBridge private constructor(
    private val recognizer: Any,
    private val ops: RecognizerOps
) : AutoCloseable {

    private class RecognizerOps(
        val createStream: Method,
        val acceptWaveform: Method,
        val decode: Method,
        val getResult: Method,
        val getResultText: Method,
        val releaseStream: Method,
        val releaseRecognizer: Method
    )

    companion object {
        private const val TAG = "SherpaAsrBridge"
        const val CAPABILITY_ID = "ai.pig.asr.transcribe"
        const val MODEL_KEY = "asr-paraformer-zh-int8"

        private const val SHERPA_PKG = "com.k2fsa.sherpa.onnx."
        private val REQUIRED_CLASSES = listOf(
            "OfflineRecognizer",
            "OfflineRecognizerConfig",
            "OfflineModelConfig",
            "OfflineParaformerModelConfig",
            "FeatureConfig"
        )

        @Volatile
        private var nativeLibLoaded = false

        @Volatile
        private var loadError: Throwable? = null

        /** 最近一次初始化/加载失败的真实原因；成功时为 null。 */
        @JvmStatic
        @Volatile
        var lastInitError: String? = null
            private set

        @Volatile
        private var cachedOfficialClassesAvailable: Boolean? = null

        private fun loadNativeLibrary(): Boolean {
            if (nativeLibLoaded) return true
            return try {
                System.loadLibrary("sherpa-onnx-jni")
                nativeLibLoaded = true
                true
            } catch (t: Throwable) {
                loadError = t
                lastInitError = "sherpa-onnx-jni native library unavailable: ${t.message ?: t.javaClass.simpleName}"
                false
            }
        }

        private fun officialClassesPresent(): Boolean {
            cachedOfficialClassesAvailable?.let { return it }
            val loader = SherpaAsrBridge::class.java.classLoader
            val ok = REQUIRED_CLASSES.all { name ->
                try {
                    Class.forName(SHERPA_PKG + name, false, loader)
                    true
                } catch (_: Throwable) {
                    false
                }
            }
            cachedOfficialClassesAvailable = ok
            return ok
        }

        /** 原生 .so 与官方 sherpa-onnx AAR 类是否均可用（不含模型文件检查）。 */
        @JvmStatic
        fun isBackendAvailable(): Boolean {
            if (!loadNativeLibrary()) return false
            if (!officialClassesPresent()) {
                lastInitError = "Official sherpa-onnx Java classes ($SHERPA_PKG*) not found; add sherpa-onnx AAR dependency"
                return false
            }
            return true
        }

        fun isNativeRuntimeAvailable(): Boolean = isBackendAvailable()

        /** 返回匹配的模型文件（优先 model.int8.onnx，其次目录下任一 *.int8.onnx）。 */
        fun resolveModelFile(dir: File): File? {
            val preferred = File(dir, "model.int8.onnx")
            if (preferred.isFile) return preferred
            val candidates = dir.listFiles { f -> f.isFile && f.name.endsWith(".int8.onnx") } ?: return null
            return candidates.sortedBy { it.name }.firstOrNull()
        }

        fun modelFilesPresent(modelDir: String): Boolean {
            val dir = File(modelDir)
            if (!dir.isDirectory) return false
            return resolveModelFile(dir) != null && File(dir, "tokens.txt").isFile
        }

        @Throws(IllegalStateException::class)
        fun create(modelDir: String, numThreads: Int = 2): SherpaAsrBridge {
            try {
                val dir = File(modelDir)
                val modelFile = resolveModelFile(dir)
                val tokensFile = File(dir, "tokens.txt")
                if (modelFile == null || !tokensFile.isFile) {
                    val msg = "Paraformer model files missing in $modelDir (need *.int8.onnx and tokens.txt)"
                    lastInitError = msg
                    throw IllegalStateException(msg)
                }
                if (!loadNativeLibrary()) {
                    throw IllegalStateException(lastInitError ?: "sherpa-onnx-jni native library unavailable")
                }
                if (!officialClassesPresent()) {
                    lastInitError = "Official sherpa-onnx classes missing from runtime classpath ($SHERPA_PKG*)"
                    throw IllegalStateException(lastInitError)
                }

                // 1. OfflineParaformerModelConfig()
                val paraCls = Class.forName(SHERPA_PKG + "OfflineParaformerModelConfig")
                val paraConfig = paraCls.getDeclaredConstructor().newInstance()
                paraCls.getMethod("setModel", String::class.java).invoke(paraConfig, modelFile.absolutePath)

                // 2. OfflineModelConfig()
                val modelCfgCls = Class.forName(SHERPA_PKG + "OfflineModelConfig")
                val modelConfig = modelCfgCls.getDeclaredConstructor().newInstance()
                modelCfgCls.getMethod("setParaformer", paraCls).invoke(modelConfig, paraConfig)
                modelCfgCls.getMethod("setTokens", String::class.java).invoke(modelConfig, tokensFile.absolutePath)
                modelCfgCls.getMethod("setNumThreads", Int::class.javaPrimitiveType).invoke(modelConfig, numThreads)
                runCatching { modelCfgCls.getMethod("setDebug", Boolean::class.javaPrimitiveType).invoke(modelConfig, false) }

                // 3. FeatureConfig()
                val featCls = Class.forName(SHERPA_PKG + "FeatureConfig")
                val featConfig = featCls.getDeclaredConstructor().newInstance()
                featCls.getMethod("setSampleRate", Int::class.javaPrimitiveType).invoke(featConfig, 16000)
                runCatching { featCls.getMethod("setFeatureDim", Int::class.javaPrimitiveType).invoke(featConfig, 80) }

                // 4. OfflineRecognizerConfig()
                val recCfgCls = Class.forName(SHERPA_PKG + "OfflineRecognizerConfig")
                val recConfig = recCfgCls.getDeclaredConstructor().newInstance()
                recCfgCls.getMethod("setFeatConfig", featCls).invoke(recConfig, featConfig)
                recCfgCls.getMethod("setModelConfig", modelCfgCls).invoke(recConfig, modelConfig)
                runCatching { recCfgCls.getMethod("setDecodingMethod", String::class.java).invoke(recConfig, "greedy_search") }

                // 5. OfflineRecognizer(assetManager = null, config)
                val recCls = Class.forName(SHERPA_PKG + "OfflineRecognizer")
                val recognizer = recCls.getConstructor(AssetManager::class.java, recCfgCls).newInstance(null, recConfig)
                    ?: throw IllegalStateException("OfflineRecognizer constructor returned null")

                val streamCls = Class.forName(SHERPA_PKG + "OfflineStream")
                val ops = RecognizerOps(
                    createStream = recCls.getMethod("createStream"),
                    acceptWaveform = streamCls.getMethod("acceptWaveform", FloatArray::class.java, Int::class.javaPrimitiveType),
                    decode = recCls.getMethod("decode", streamCls),
                    getResult = recCls.getMethod("getResult", streamCls),
                    getResultText = Class.forName(SHERPA_PKG + "OfflineRecognizerResult").getMethod("getText"),
                    releaseStream = streamCls.getMethod("release"),
                    releaseRecognizer = recCls.getMethod("release")
                )

                lastInitError = null
                Log.i(TAG, "sherpa-onnx OfflineRecognizer created via official API: ${modelFile.name}")
                return SherpaAsrBridge(recognizer, ops)
            } catch (t: Throwable) {
                val msg = t.message ?: t.javaClass.simpleName
                lastInitError = msg
                Log.w(TAG, "sherpa-onnx ASR init failed: $msg", t)
                if (t is IllegalStateException) throw t
                throw IllegalStateException("sherpa-onnx ASR init failed: $msg", t)
            }
        }
    }

    @Volatile
    private var closed = false

    val isReady: Boolean
        get() = !closed

    fun transcribe(samples: FloatArray, sampleRate: Int = 16000): String {
        check(!closed) { "ASR bridge already closed" }
        require(sampleRate == 16000) { "Paraformer requires 16kHz PCM samples (got $sampleRate)" }
        if (samples.isEmpty()) return ""
        val stream = ops.createStream.invoke(recognizer) ?: throw IllegalStateException("createStream returned null")
        try {
            ops.acceptWaveform.invoke(stream, samples, sampleRate)
            ops.decode.invoke(recognizer, stream)
            val result = ops.getResult.invoke(recognizer, stream)
                ?: throw IllegalStateException("getResult returned null")
            return ((ops.getResultText.invoke(result) as? String) ?: "").trim()
        } catch (t: Throwable) {
            throw IllegalStateException("sherpa-onnx transcribe failed: ${t.message ?: t.javaClass.simpleName}", t)
        } finally {
            try { ops.releaseStream.invoke(stream) } catch (_: Throwable) {}
        }
    }

    fun capabilityDescriptor(): Map<String, Any> = mapOf(
        "capabilityId" to CAPABILITY_ID,
        "modelKey" to MODEL_KEY,
        "modelId" to "paraformer-zh-int8",
        "networkDependency" to "offline_capable",
        "computeProfile" to mapOf("cpuThreadsDefault" to 2, "estimatedRamMb" to 512)
    )

    override fun close() {
        if (closed) return
        closed = true
        try { ops.releaseRecognizer.invoke(recognizer) } catch (_: Throwable) {}
    }
}
