package ai.pig.mobile

import android.content.Context
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL

/** Shared resolver for the PC PIG backend URL: prefers USB reverse tunnel 127.0.0.1, falls back to Tailscale. */
object NodeEndpoint {
    @Volatile private var cachedBase: String? = null
    @Volatile private var cachedAt: Long = 0L

    fun portOf(context: Context): Int =
        context.getSharedPreferences("pig_mobile_prefs", Context.MODE_PRIVATE)
            .getInt(MainActivity.KEY_RUNTIME_PORT, MainActivity.DEFAULT_PORT)

    fun customBase(context: Context): String =
        context.getSharedPreferences("pig_mobile_prefs", Context.MODE_PRIVATE)
            .getString(MainActivity.KEY_BASE_URL, "")?.trim()?.removeSuffix("/") ?: ""

    fun candidates(context: Context): List<String> {
        val port = portOf(context)
        val custom = customBase(context)
        val list = mutableListOf<String>()
        if (custom.isNotBlank()) list.add(custom)
        list.add("http://127.0.0.1:$port")
        val ts = if (port != MainActivity.DEFAULT_PORT) "http://100.64.0.10:$port" else MainActivity.DEFAULT_TAILSCALE_URL
        if (!list.contains(ts)) list.add(ts)
        return list.distinct()
    }

    fun resolveBaseUrl(context: Context, forceRefresh: Boolean = false): String {
        val now = System.currentTimeMillis()
        val cached = cachedBase
        if (!forceRefresh && cached != null && now - cachedAt < 10_000) return cached
        for (cand in candidates(context)) {
            try {
                val conn = URL("$cand/health").openConnection() as HttpURLConnection
                conn.connectTimeout = 1600
                conn.readTimeout = 1800
                conn.requestMethod = "GET"
                val ok = conn.responseCode == 200
                conn.disconnect()
                if (ok) {
                    cachedBase = cand
                    cachedAt = now
                    return cand
                }
            } catch (_: Exception) { }
        }
        return cached ?: candidates(context).first()
    }

    fun fetchPetSkin(context: Context): String? {
        return try {
            val base = resolveBaseUrl(context)
            val conn = URL("$base/v1/pet/state").openConnection() as HttpURLConnection
            conn.connectTimeout = 2000
            conn.readTimeout = 2500
            if (conn.responseCode == 200) {
                val txt = conn.inputStream.bufferedReader().use { it.readText() }
                val sk = JSONObject(txt).optString("skin", "")
                if (sk == "mochi" || sk == "mecha") sk else null
            } else null
        } catch (_: Exception) { null }
    }

    fun postPetChat(context: Context, message: String): String {
        val base = resolveBaseUrl(context)
        val body = JSONObject().put("message", message).put("maxTokens", 1024).toString()
        val conn = URL("$base/v1/pet/chat").openConnection() as HttpURLConnection
        conn.requestMethod = "POST"
        conn.connectTimeout = 4000
        conn.readTimeout = 90_000
        conn.doOutput = true
        conn.setRequestProperty("Content-Type", "application/json; charset=utf-8")
        conn.outputStream.use { it.write(body.toByteArray(Charsets.UTF_8)) }
        val code = conn.responseCode
        val text = (if (code in 200..299) conn.inputStream else conn.errorStream)?.bufferedReader()?.use { it.readText() } ?: ""
        conn.disconnect()
        if (code in 200..299) {
            val j = JSONObject(text)
            val ans = j.optString("answer", "").ifBlank { j.optString("reply", "") }
            return ans.ifBlank { "小猪这次没说出话来，再试一次吧～" }
        }
        val err = runCatching { JSONObject(text).optString("message", "") }.getOrDefault("")
        return if (code == 401 || code == 403) {
            "当前是局域网/Tailscale 非本机直连地址，需要配对令牌才能对话（HTTP $code）。插回 USB 线或在 App 节点地址里换配对后的地址就能聊啦～"
        } else "对话请求失败（HTTP $code）：${err.take(80)}"
    }
}
