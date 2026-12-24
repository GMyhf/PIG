package ai.pig.mobile

import java.io.File

/**
 * SherpaAsrBridge — Paraformer 本地垂类 ASR JNI 桥（ADR-0041 / ADR-0042）。
 * 跨平台统一能力名：ai.pig.asr.transcribe。模型文件由用户显式导入，APK 不捆绑模型权重。
 */
class SherpaAsrBridge private constructor(private val nativeHandle: Long) : AutoCloseable {

    companion object {
        const val CAPABILITY_ID = "ai.pig.asr.transcribe"
        const val MODEL_KEY = "asr-paraformer-zh-int8"

        @Volatile
        private var nativeLibLoaded = false
        private var loadError: Throwable? = null

        fun isNativeRuntimeAvailable(): Boolean {
            if (nativeLibLoaded) return true
            return try {
                System.loadLibrary("sherpa-onnx-jni")
                nativeLibLoaded = true
                true
            } catch (t: Throwable) {
                loadError = t
                false
            }
        }

        fun modelFilesPresent(modelDir: String): Boolean {
            val dir = File(modelDir)
            return File(dir, "model.int8.onnx").isFile && File(dir, "tokens.txt").isFile
        }

        @Throws(IllegalStateException::class)
        fun create(modelDir: String, numThreads: Int = 2): SherpaAsrBridge {
            require(modelFilesPresent(modelDir)) { "Paraformer model files (model.int8.onnx / tokens.txt) missing in $modelDir" }
            if (!isNativeRuntimeAvailable()) {
                throw IllegalStateException("sherpa-onnx-jni native library not available: ${loadError?.message ?: "unloaded"}")
            }
            val handle = nativeCreateRecognizer(modelDir, File(modelDir, "model.int8.onnx").absolutePath, numThreads)
            require(handle != 0L) { "sherpa-onnx recognizer initialization failed" }
            return SherpaAsrBridge(handle)
        }

        @JvmStatic private external fun nativeCreateRecognizer(modelDir: String, modelFile: String, numThreads: Int): Long
        @JvmStatic private external fun nativeTranscribe(handle: Long, samples: FloatArray, sampleRate: Int): String
        @JvmStatic private external fun nativeRelease(handle: Long)
    }

    @Volatile
    private var closed = false

    fun transcribe(samples: FloatArray, sampleRate: Int = 16000): String {
        check(!closed) { "ASR bridge already closed" }
        require(sampleRate == 16000) { "Paraformer requires 16kHz PCM samples (got $sampleRate)" }
        return nativeTranscribe(nativeHandle, samples, sampleRate).trim()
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
        nativeRelease(nativeHandle)
    }
}
