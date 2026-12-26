package ai.pig.mobile

import android.app.Activity
import android.app.AlertDialog
import android.content.Intent
import android.graphics.Color
import android.net.Uri
import android.os.Bundle
import android.provider.Settings
import android.view.Gravity
import android.view.ViewGroup
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.TextView
import java.net.HttpURLConnection
import java.net.URL
import kotlin.concurrent.thread

/**
 * MainActivity — PIG 手机原生 App 容器（纯 Android SDK 框架组件）。
 * 默认打开 /mobile/ 手机专属移动端页面，另提供总控制台 / 设置 / 猪球三个原生底栏标签；
 * 自动探测最佳电脑节点连接（优先 USB 反向隧道 127.0.0.1，不可达自动回退 Tailscale 直连地址），
 * 支持点击状态栏修改服务器地址或通过 intent extra `base_url` 配置（传 "auto" 恢复自动选择）。
 */
class MainActivity : Activity() {

    companion object {
        const val PREF_NAME = "pig_mobile_prefs"
        const val KEY_RUNTIME_PORT = "runtime_port"
        const val KEY_BASE_URL = "base_url"
        const val DEFAULT_PORT = 17890
        const val DEFAULT_TAILSCALE_URL = "http://100.64.0.10:17890"
    }

    private lateinit var webView: WebView
    private lateinit var navButtons: List<Button>
    private lateinit var statusText: TextView
    private val routes = listOf("/mobile/", "/console", "/settings", "/pet")
    private val labels = listOf("手机助手", "控制台", "设置", "猪球")
    private var currentTab = 0
    @Volatile private var activeBaseUrl = "http://127.0.0.1:17890"
    private var lastFallbackMs = 0L

    private val runtimePort: Int
        get() = getSharedPreferences(PREF_NAME, MODE_PRIVATE).getInt(KEY_RUNTIME_PORT, DEFAULT_PORT)

    private val customBaseUrl: String
        get() = getSharedPreferences(PREF_NAME, MODE_PRIVATE).getString(KEY_BASE_URL, "")?.trim() ?: ""

    private fun candidateUrls(): List<String> {
        val list = mutableListOf<String>()
        if (customBaseUrl.isNotBlank()) list.add(customBaseUrl.removeSuffix("/"))
        val def = customBaseUrl.removeSuffix("/")
        list.add("http://127.0.0.1:$runtimePort")
        val ts = if (customBaseUrl.startsWith("http")) defaultPcTailscalePortAware() else DEFAULT_TAILSCALE_URL
        if (!list.contains(ts)) list.add(ts)
        list.add("http://127.0.0.1:$runtimePort")
        return list.distinct()
    }

    private fun defaultPcTailscalePortAware(): String {
        val uri = Uri.parse(DEFAULT_TAILSCALE_URL)
        val port = if (runtimePort == DEFAULT_PORT) uri.port else runtimePort
        return "${uri.scheme}://${uri.host}:$port"
    }

    private fun applyBaseUrlExtra(intent: Intent?) {
        val extra = intent?.getStringExtra("base_url") ?: return
        val prefs = getSharedPreferences(PREF_NAME, MODE_PRIVATE).edit()
        if (extra.equals("auto", ignoreCase = true) || extra.isBlank()) prefs.remove(KEY_BASE_URL)
        else prefs.putString(KEY_BASE_URL, extra.trim().removeSuffix("/"))
        prefs.apply()
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        applyBaseUrlExtra(intent)
        activeBaseUrl = candidateUrls().first()

        val root = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setBackgroundColor(Color.parseColor("#F6F9FE"))
        }

        val header = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            setPadding(24, 20, 20, 16)
            gravity = Gravity.CENTER_VERTICAL
            setBackgroundColor(Color.parseColor("#EFE9FF"))
        }
        val title = TextView(this).apply {
            text = "PIG 猪伙伴"
            textSize = 17f
            setTextColor(Color.parseColor("#3D317A"))
            layoutParams = LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f)
        }
        val urlBtn = Button(this).apply {
            text = "节点地址"
            textSize = 11f
            setOnClickListener { showServerDialog() }
        }
        val overlayBtn = Button(this).apply {
            text = "悬浮球"
            textSize = 11f
            setOnClickListener { requestOverlayPermission() }
        }
        header.addView(title)
        header.addView(urlBtn)
        header.addView(overlayBtn)
        root.addView(header)

        statusText = TextView(this).apply {
            textSize = 11.5f
            setTextColor(Color.parseColor("#5A5080"))
            setPadding(24, 8, 24, 8)
            text = "正在寻找电脑 PIG 节点…（点我手动改地址）"
            setOnClickListener { showServerDialog() }
        }
        root.addView(statusText)

        webView = WebView(this).apply {
            settings.javaScriptEnabled = true
            settings.domStorageEnabled = true
            settings.mediaPlaybackRequiresUserGesture = false
            settings.builtInZoomControls = false
            settings.displayZoomControls = false
            settings.useWideViewPort = false
            settings.loadWithOverviewMode = false
            webViewClient = object : WebViewClient() {
                override fun onPageFinished(view: WebView?, url: String?) {
                    super.onPageFinished(view, url)
                    if (url != null && url.startsWith("http") && !url.startsWith("data:")) {
                        statusText.text = "已连接 · $url（点此改节点）"
                    }
                }
                @Deprecated("Deprecated in Java")
                override fun onReceivedError(view: WebView?, errorCode: Int, description: String?, failingUrl: String?) {
                    super.onReceivedError(view, errorCode, description, failingUrl)
                    val now = System.currentTimeMillis()
                    if (failingUrl == null || !failingUrl.startsWith("http")) return
                    if (now - lastFallbackMs < 5000) return
                    val cands = candidateUrls()
                    val next = cands.firstOrNull { !failingUrl.startsWith(it) } ?: return
                    lastFallbackMs = now
                    activeBaseUrl = next
                    runOnUiThread {
                        statusText.text = "主地址未通，自动切换备用连接 $next …"
                        view?.loadUrl("$next${routes[currentTab]}")
                    }
                }
            }
        }
        root.addView(webView, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f))

        val bottomBar = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER
            setPadding(8, 10, 8, 14)
            setBackgroundColor(Color.WHITE)
        }
        navButtons = labels.mapIndexed { idx, label ->
            Button(this).apply {
                text = label
                textSize = 13f
                layoutParams = LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f).apply {
                    setMargins(5, 0, 5, 0)
                }
                setOnClickListener { selectTab(idx) }
            }.also { bottomBar.addView(it) }
        }
        root.addView(bottomBar)

        setContentView(root)
        connectBestAndLoad(savedInstanceState?.getInt("tab") ?: 0)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        applyBaseUrlExtra(intent)
        connectBestAndLoad(currentTab)
    }

    private fun connectBestAndLoad(initialTab: Int) {
        currentTab = initialTab.coerceIn(0, routes.size - 1)
        val cands = candidateUrls()
        statusText.text = "正在探测电脑节点连接…"
        thread {
            var chosen: String? = null
            for (cand in cands) {
                try {
                    val conn = URL("$cand/health").openConnection() as HttpURLConnection
                    conn.connectTimeout = 1600
                    conn.readTimeout = 1600
                    conn.requestMethod = "GET"
                    if (conn.responseCode == 200) chosen = cand
                    conn.disconnect()
                } catch (_: Exception) { }
                if (chosen != null) break
            }
            val finalBase = chosen ?: cands.first()
            runOnUiThread {
                activeBaseUrl = finalBase
                statusText.text = "节点：$finalBase（点此改地址）"
                selectTab(currentTab)
            }
        }
    }

    private fun selectTab(index: Int) {
        currentTab = index.coerceIn(0, routes.size - 1)
        webView.loadUrl(activeBaseUrl + routes[currentTab])
    }

    private fun showServerDialog() {
        val input = EditText(this).apply {
            setText(customBaseUrl.ifBlank { activeBaseUrl })
            setSelection(text.length)
        }
        AlertDialog.Builder(this)
            .setTitle("设置电脑 PIG 节点地址")
            .setMessage("例如 Tailscale 地址 http://100.64.0.10:17890；选“自动选择”则优先 USB 隧道、断开后自动用 Tailscale。")
            .setView(input)
            .setPositiveButton("保存连接") { _, _ ->
                val v = input.text.toString().trim().removeSuffix("/")
                val ed = getSharedPreferences(PREF_NAME, MODE_PRIVATE).edit()
                if (v.isBlank() || v.equals("auto", ignoreCase = true)) ed.remove(KEY_BASE_URL) else ed.putString(KEY_BASE_URL, v)
                ed.apply()
                connectBestAndLoad(currentTab)
            }
            .setNeutralButton("自动选择") { _, _ ->
                getSharedPreferences(PREF_NAME, MODE_PRIVATE).edit().remove(KEY_BASE_URL).apply()
                connectBestAndLoad(currentTab)
            }
            .setNegativeButton("取消", null)
            .show()
    }

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        outState.putInt("tab", currentTab)
    }

    @Deprecated("Deprecated in Java")
    override fun onBackPressed() {
        when {
            currentTab != 0 -> selectTab(0)
            webView.canGoBack() -> webView.goBack()
            else -> super.onBackPressed()
        }
    }

    private fun requestOverlayPermission() {
        if (!Settings.canDrawOverlays(this)) {
            val intent = Intent(Settings.ACTION_MANAGE_OVERLAY_PERMISSION, Uri.parse("package:$packageName"))
            startActivity(intent)
            statusText.text = "授予“显示在其他应用上层”后返回再点「悬浮球」"
        } else {
            startService(Intent(this, FloatingPetService::class.java))
            statusText.text = "系统级悬浮猪球已开启（浮在其他 App 上方）"
        }
    }

    override fun onDestroy() {
        try { webView.destroy() } catch (_: Exception) {}
        super.onDestroy()
    }
}
