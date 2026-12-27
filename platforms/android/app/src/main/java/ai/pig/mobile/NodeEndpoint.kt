package ai.pig.mobile

import android.content.Context
import android.os.Handler
import android.os.Looper
import android.widget.Toast
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference
import kotlin.concurrent.thread

/**
 * Zero-config multi-transport node discovery.
 * Probes USB (loopback reverse tunnel), Tailscale and LAN Wi-Fi in parallel and picks the fastest healthy one.
 * Only asks user for a 6-digit code when the backend requires pairing for that transport.
 */
object NodeEndpoint {
    const val KEY_LAST_AUTO_BASE = "last_auto_base_url"
    const val KEY_DEVICE_TOKEN = "native_device_token"

    private fun prefs(context: Context) = context.getSharedPreferences("pig_mobile_prefs", Context.MODE_PRIVATE)

    fun portOf(context: Context): Int = prefs(context).getInt(MainActivity.KEY_RUNTIME_PORT, MainActivity.DEFAULT_PORT)
    fun customBase(context: Context): String = prefs(context).getString(MainActivity.KEY_BASE_URL, "")?.trim()?.removeSuffix("/") ?: ""
    fun deviceToken(context: Context): String = prefs(context).getString(KEY_DEVICE_TOKEN, "") ?: ""

    fun candidates(context: Context): List<String> {
        val port = portOf(context)
        val custom = customBase(context)
        val list = mutableListOf<String>()
        if (custom.isNotBlank()) list.add(custom)
        val last = prefs(context).getString(KEY_LAST_AUTO_BASE, "")?.trim() ?: ""
        if (last.isNotBlank()) list.add(last)
        list.add("http://127.0.0.1:$port")             // USB ADB reverse tunnel
        list.add("http://100.64.0.10:$port")            // Documentation Tailscale placeholder; real address comes from pairing/last-good cache
        list.add("http://192.0.2.10:$port")              // RFC 5737 documentation LAN placeholder
        return list.distinct()
    }

    fun channelLabelFor(base: String): String {
        return when {
            base.contains("127.0.0.1") || base.contains("localhost") -> "USB 数据线"
            base.contains("100.") -> "Tailscale"
            else -> "Wi-Fi"
        }
    }

    private fun isHealthy(base: String, timeoutMs: Int): Boolean {
        return try {
            val conn = URL("$base/health").openConnection() as HttpURLConnection
            conn.connectTimeout = timeoutMs
            conn.readTimeout = timeoutMs
            conn.requestMethod = "GET"
            val code = conn.responseCode
            conn.disconnect()
            code == 200
        } catch (_: Exception) { false }
    }

    /**
     * If customBase explicitly set by user, respect it; else race all candidates concurrently and return first healthy one.
     * Caches last-good URL in SharedPreferences so next launch starts immediately.
     */
    fun resolveBaseUrl(context: Context, forceRefresh: Boolean = false): String {
        val custom = customBase(context)
        if (custom.isNotBlank() && !forceRefresh) return custom
        val prefs = prefs(context)
        if (!forceRefresh) {
            val last = prefs.getString(KEY_LAST_AUTO_BASE, "")?.takeIf { it.isNotBlank() }
            if (last != null && isHealthy(last, 700)) return last
            if (isHealthy("http://127.0.0.1:${portOf(context)}", 400)) {
                val fast = "http://127.0.0.1:${portOf(context)}"
                prefs.edit().putString(KEY_LAST_AUTO_BASE, fast).apply()
                return fast
            }
        }
        val cands = candidates(context).distinct().take(5)
        val result = AtomicReference<String?>()
        val latch = CountDownLatch(1)
        for (cand in cands) {
            thread(isDaemon = true, name = "pig-probe") {
                if (isHealthy(cand, 1500)) {
                    if (result.compareAndSet(null, cand)) {
                        latch.countDown()
                    }
                }
            }
        }
        try { latch.await(2000, TimeUnit.MILLISECONDS) } catch (_: InterruptedException) { }
        val winner = result.get() ?: prefs.getString(KEY_LAST_AUTO_BASE, null) ?: candidates(context).first()
        prefs.edit().putString(KEY_LAST_AUTO_BASE, winner).apply()
        return winner
    }

    fun friendlyTransportLabel(context: Context): String {
        val b = customBase(context).ifBlank { prefs(context).getString(KEY_LAST_AUTO_BASE, "") ?: "" }
        return if (b.isBlank()) "自动连接中" else channelLabelFor(b)
    }

    fun fetchPetSkin(context: Context): String? {
        return try {
            val base = resolveBaseUrl(context)
            val conn = URL("$base/v1/pet/state").openConnection() as HttpURLConnection
            conn.connectTimeout = 2000
            conn.readTimeout = 2500
            conn.setRequestProperty("Accept", "application/json")
            val tk = deviceToken(context)
            if (tk.isNotEmpty()) conn.setRequestProperty("Authorization", "Bearer $tk")
            val code = conn.responseCode
            val txt = if (code == 200) conn.inputStream.bufferedReader().use { it.readText() } else ""
            conn.disconnect()
            if (code == 200) {
                val sk = JSONObject(txt).optString("skin", "")
                if (sk == "mochi" || sk == "mecha") sk else null
            } else null
        } catch (_: Exception) { null }
    }

    /** Result sealed-ish holder for simple caller handling without extra files. */
    data class ChatResult(val ok: Boolean, val text: String, val needsPair: Boolean)

    private fun httpJson(context: Context, base: String, path: String, body: JSONObject?, timeoutRead: Int = 60_000): Pair<Int, JSONObject?> {
        val conn = URL("$base$path").openConnection() as HttpURLConnection
        conn.requestMethod = if (body != null) "POST" else "GET"
        conn.connectTimeout = 4000
        conn.readTimeout = timeoutRead
        val tk = deviceToken(context)
        if (tk.isNotEmpty()) conn.setRequestProperty("Authorization", "Bearer $tk")
        conn.setRequestProperty("Accept", "application/json")
        if (body != null) {
            conn.doOutput = true
            conn.setRequestProperty("Content-Type", "application/json; charset=utf-8")
            conn.outputStream.use { it.write(body.toString().toByteArray(Charsets.UTF_8)) }
        }
        val code = conn.responseCode
        val text = (if (code in 200..299) conn.inputStream else conn.errorStream)?.bufferedReader()?.use { it.readText() } ?: ""
        conn.disconnect()
        return code to runCatching { JSONObject(text) }.getOrNull()
    }

    fun pairWithCode(context: Context, sasCode: String, baseHint: String? = null): ChatResult {
        val bases = mutableListOf<String>()
        if (!baseHint.isNullOrBlank()) bases.add(baseHint.removeSuffix("/"))
        bases.addAll(candidates(context).distinct())
        for (base in bases) {
            try {
                val body = JSONObject()
                    .put("sasCode", sasCode)
                    .put("deviceName", "手机 " + (android.os.Build.MODEL ?: ""))
                    .put("platform", "android")
                val (code, j) = httpJson(context, base, "/v1/mobile/pair/confirm", body, 20_000)
                val token = j?.optString("deviceToken", "") ?: ""
                if (code in 200..299 && token.isNotBlank() && (j?.optBoolean("ok", true) != false)) {
                    prefs(context).edit()
                        .putString(KEY_DEVICE_TOKEN, token)
                        .putString(KEY_LAST_AUTO_BASE, base)
                        .apply()
                    return ChatResult(true, "连接好啦，现在可以跟我说话了～", false)
                }
            } catch (_: Exception) { }
        }
        return ChatResult(false, "配对码没通过，请核对电脑上的 6 位数字再试一次", true)
    }

    fun postPetChat(context: Context, message: String): ChatResult {
        val base = resolveBaseUrl(context, forceRefresh = false)
        return try {
            val body = JSONObject().put("message", message).put("maxTokens", 1024)
            val (code, j) = httpJson(context, base, "/v1/pet/chat", body, 90_000)
            if (code == 401 || code == 403) {
                return ChatResult(false, "第一次在这台设备上跟我聊天需要先输一下配对码。请输入电脑上显示的 6 位数字后发给我：", true)
            }
            if (code !in 200..299 || j == null) {
                // Try rediscovering on another transport once
                val alt = resolveBaseUrl(context, forceRefresh = true)
                if (alt != base) {
                    val (c2, j2) = httpJson(context, alt, "/v1/pet/chat", body, 90_000)
                    val ans2 = j2?.optString("answer", "").orEmpty().ifBlank { j2?.optString("reply", "").orEmpty() }
                    if (c2 in 200..299 && ans2.isNotBlank()) return ChatResult(true, ans2, false)
                }
                return ChatResult(false, j?.optString("message", "这次没回上来，再跟我说一次吧～") ?: "连接开小差了，再发一次试试吧～", false)
            }
            val ans = j.optString("answer", "").ifBlank { j.optString("reply", "") }
            ChatResult(ans.isNotBlank(), if (ans.isBlank()) "我缓了一下，你再说一遍试试～" else ans, false)
        } catch (e: Exception) {
            val alt = resolveBaseUrl(context, forceRefresh = true)
            if (alt != base) {
                return try {
                    val body = JSONObject().put("message", message).put("maxTokens", 1024)
                    val (c2, j2) = httpJson(context, alt, "/v1/pet/chat", body, 90_000)
                    val ans2 = j2?.optString("answer", "").orEmpty().ifBlank { j2?.optString("reply", "").orEmpty() }
                    if (c2 in 200..299 && ans2.isNotBlank()) ChatResult(true, ans2, false)
                    else ChatResult(false, "暂时连不上电脑小猪，等电脑开着我再来找你～", false)
                } catch (_: Exception) {
                    ChatResult(false, "暂时连不上电脑小猪，等电脑开着我再来找你～", false)
                }
            }
            ChatResult(false, "暂时连不上电脑小猪，等电脑开着我再来找你～", false)
        }
    }
}
