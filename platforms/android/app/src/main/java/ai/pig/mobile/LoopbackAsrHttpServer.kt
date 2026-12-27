package ai.pig.mobile

import java.io.BufferedOutputStream
import java.io.ByteArrayOutputStream
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.security.MessageDigest
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.concurrent.thread

/**
 * LoopbackAsrHttpServer — 本机回环 127.0.0.1 上的手机本地 ASR 能力 HTTP 服务。
 * 安全：只绑定回环地址、要求 Authorization: Bearer <token>、token 用常量时间比较；
 *       外部请求 JSON 体中的秘密字段绝不写日志；仅承载 ai.pig.asr.transcribe 垂类能力。
 */
class LoopbackAsrHttpServer(
    private val bridge: SherpaAsrBridge,
    private val authToken: String,
    private val port: Int = 17895
) {
    private val running = AtomicBoolean(false)
    private var serverSocket: ServerSocket? = null
    private var acceptThread: Thread? = null

    fun start() {
        require(!running.getAndSet(true)) { "LoopbackAsrHttpServer already running" }
        val ss = ServerSocket(port, 32, InetAddress.getByName("127.0.0.1"))
        serverSocket = ss
        acceptThread = thread(name = "pig-loopback-asr-accept", isDaemon = true) {
            while (running.get()) {
                try {
                    val socket = ss.accept()
                    thread(name = "pig-asr-req", isDaemon = true) { handleClient(socket) }
                } catch (_: Exception) {
                    if (!running.get()) break
                }
            }
        }
    }

    fun stop() {
        running.set(false)
        try { serverSocket?.close() } catch (_: Exception) {}
        serverSocket = null
    }

    fun getCapabilityRegistrationPayload(): Map<String, Any> = mapOf(
        "capabilityId" to SherpaAsrBridge.CAPABILITY_ID,
        "nodeId" to "android-local",
        "networkDependency" to "offline_capable",
        "modelReady" to bridge.isReady,
        "descriptor" to bridge.capabilityDescriptor()
    )

    private fun handleClient(socket: Socket) {
        socket.use { s ->
            try {
                s.soTimeout = 30_000
                val input = s.getInputStream()
                val output = BufferedOutputStream(s.getOutputStream())
                val headerBytes = readHeaders(input)
                val headerText = headerBytes.toString(Charsets.ISO_8859_1)
                val lines = headerText.split("\r\n")
                val reqLine = lines.firstOrNull()?.split(" ") ?: emptyList()
                val method = reqLine.getOrNull(0) ?: ""
                val path = reqLine.getOrNull(1) ?: ""

                var contentLength = 0
                var authHeader = ""
                for (line in lines.drop(1)) {
                    val idx = line.indexOf(':')
                    if (idx <= 0) continue
                    val k = line.substring(0, idx).trim().lowercase()
                    val v = line.substring(idx + 1).trim()
                    if (k == "content-length") contentLength = v.toIntOrNull() ?: 0
                    if (k == "authorization") authHeader = v
                }

                val expectedToken = "Bearer $authToken"
                if (!constantTimeEquals(authHeader.toByteArray(), expectedToken.toByteArray())) {
                    writeJsonResponse(output, 401, "{\"error\":\"unauthorized\"}")
                    return
                }

                if (method == "GET" && path == "/health") {
                    val status = if (bridge.isReady) 200 else 503
                    writeJsonResponse(output, status, "{\"ok\":${bridge.isReady},\"modelReady\":${bridge.isReady},\"capabilityId\":\"${SherpaAsrBridge.CAPABILITY_ID}\"}")
                    return
                }

                val body = readExact(input, contentLength.coerceAtMost(32 * 1024 * 1024))
                if (method == "POST" && path == "/v1/asr/transcribe") {
                    if (!bridge.isReady) {
                        writeJsonResponse(output, 503, "{\"error\":\"asr_model_not_ready\"}")
                        return
                    }
                    val samples = parseSamplesField(body)
                    if (samples.isEmpty()) {
                        writeJsonResponse(output, 400, "{\"error\":\"pcmFloat32Base64_required\"}")
                        return
                    }
                    try {
                        val text = bridge.transcribe(samples, 16000)
                        val escaped = text.replace("\\", "\\\\").replace("\"", "\\\"")
                        writeJsonResponse(output, 200, "{\"text\":\"$escaped\",\"modelId\":\"paraformer-zh-int8\"}")
                    } catch (_: Exception) {
                        writeJsonResponse(output, 503, "{\"error\":\"asr_transcribe_failed\"}")
                    }
                    return
                }
                writeJsonResponse(output, 404, "{\"error\":\"not_found\"}")
            } catch (_: Exception) {
                try { writeJsonResponse(s.getOutputStream(), 400, "{\"error\":\"bad_request\"}") } catch (_: Exception) {}
            }
        }
    }

    private fun readHeaders(input: java.io.InputStream): ByteArray {
        val buf = ByteArrayOutputStream()
        var state = 0
        while (buf.size() < 65536) {
            val b = input.read()
            if (b < 0) break
            buf.write(b)
            state = when {
                state == 0 && b == '\r'.code -> 1
                state == 1 && b == '\n'.code -> 2
                state == 2 && b == '\r'.code -> 3
                state == 3 && b == '\n'.code -> 4
                b == '\r'.code -> 1
                else -> 0
            }
            if (state == 4) break
        }
        return buf.toByteArray()
    }

    private fun readExact(input: java.io.InputStream, n: Int): ByteArray {
        val out = ByteArray(n)
        var off = 0
        while (off < n) {
            val r = input.read(out, off, n - off)
            if (r < 0) break
            off += r
        }
        return out
    }

    /** Decodes {"pcmFloat32Base64": "...", "sampleRate": 16000} without pulling external JSON deps. */
    private fun parseSamplesField(body: ByteArray): FloatArray {
        val text = body.toString(Charsets.UTF_8)
        val m = Regex("\"pcmFloat32Base64\"\\s*:\\s*\"([^\"]+)\"").find(text)
        val b64 = m?.groupValues?.get(1) ?: return FloatArray(0)
        val raw = android.util.Base64.decode(b64, android.util.Base64.DEFAULT)
        val bb = ByteBuffer.wrap(raw).order(ByteOrder.LITTLE_ENDIAN)
        val floats = FloatArray(raw.size / 4)
        for (i in floats.indices) floats[i] = bb.float
        return floats
    }

    private fun writeJsonResponse(out: java.io.OutputStream, status: Int, json: String) {
        val body = json.toByteArray(Charsets.UTF_8)
        val reason = when (status) { 200 -> "OK"; 401 -> "Unauthorized"; 400 -> "Bad Request"; 503 -> "Service Unavailable"; else -> "Error" }
        val headers = "HTTP/1.1 $status $reason\r\nContent-Type: application/json; charset=utf-8\r\nContent-Length: ${body.size}\r\nConnection: close\r\n\r\n"
        out.write(headers.toByteArray(Charsets.US_ASCII))
        out.write(body)
        out.flush()
    }

    private fun constantTimeEquals(a: ByteArray, b: ByteArray): Boolean {
        return MessageDigest.isEqual(a, b)
    }
}
