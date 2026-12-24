package ai.pig.mobile

import android.app.Activity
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
import android.widget.LinearLayout
import android.widget.TextView

/**
 * MainActivity — PIG 手机原生 App 容器（纯 Android SDK 框架组件，无第三方 UI 库依赖）。
 * 三个底部原生标签：总控制台 / 设置 / 悬浮球预览，分别加载本地 Termux Runtime 的对应页面；
 * 另有原生按钮一键拉起后台 Termux 服务、开启系统级原生悬浮猪球（FloatingPetService）。
 */
class MainActivity : Activity() {

    companion object {
        const val PREF_NAME = "pig_mobile_prefs"
        const val KEY_RUNTIME_PORT = "runtime_port"
        const val DEFAULT_PORT = 17890
    }

    private lateinit var webView: WebView
    private lateinit var navButtons: List<Button>
    private lateinit var statusText: TextView
    private val routes = listOf("/console", "/settings", "/pet")
    private var currentTab = 0

    private val runtimePort: Int
        get() = getSharedPreferences(PREF_NAME, MODE_PRIVATE).getInt(KEY_RUNTIME_PORT, DEFAULT_PORT)
    private val baseUrl: String get() = "http://127.0.0.1:$runtimePort"

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        val root = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setBackgroundColor(Color.parseColor("#F5F4FC"))
        }

        // Top native header
        val header = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            setPadding(28, 24, 28, 16)
            gravity = Gravity.CENTER_VERTICAL
            setBackgroundColor(Color.parseColor("#EDE9FE"))
        }
        val title = TextView(this).apply {
            text = "PIG 猪伙伴"
            textSize = 17f
            setTextColor(Color.parseColor("#3D317A"))
            layoutParams = LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f)
        }
        val startTermuxBtn = Button(this).apply {
            text = "启动 Termux 后端"
            textSize = 12f
            setOnClickListener { launchTermuxBackend() }
        }
        val overlayBtn = Button(this).apply {
            text = "开启悬浮球"
            textSize = 12f
            setOnClickListener { requestOverlayPermission() }
        }
        header.addView(title)
        header.addView(startTermuxBtn)
        header.addView(overlayBtn)
        root.addView(header)

        statusText = TextView(this).apply {
            textSize = 11.5f
            setTextColor(Color.parseColor("#6B5FA0"))
            setPadding(28, 8, 28, 8)
            text = "正在连接本地节点 $baseUrl ..."
        }
        root.addView(statusText)

        webView = WebView(this).apply {
            settings.javaScriptEnabled = true
            settings.domStorageEnabled = true
            settings.mediaPlaybackRequiresUserGesture = false
            settings.builtInZoomControls = false
            webViewClient = object : WebViewClient() {
                override fun onPageFinished(view: WebView?, url: String?) {
                    super.onPageFinished(view, url)
                    statusText.text = "节点在线 · $url"
                }
            }
        }
        root.addView(webView, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f))

        // Bottom native tab bar
        val bottomBar = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER
            setPadding(8, 10, 8, 14)
            setBackgroundColor(Color.WHITE)
        }
        val labels = listOf("总控制台", "设置", "猪球预览")
        navButtons = labels.mapIndexed { idx, label ->
            Button(this).apply {
                text = label
                textSize = 12.5f
                layoutParams = LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f).apply { setMargins(6, 0, 6, 0) }
                setOnClickListener { selectTab(idx) }
            }.also { bottomBar.addView(it) }
        }
        root.addView(bottomBar)

        setContentView(root)
        selectTab(savedInstanceState?.getInt("tab") ?: 0)
    }

    private fun selectTab(index: Int) {
        currentTab = index.coerceIn(0, routes.size - 1)
        webView.loadUrl(baseUrl + routes[currentTab])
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

    private fun launchTermuxBackend() {
        val dataDir = "/data/data/com.termux/files/home/pig-data"
        val ok = TermuxCommandBridge.launch(
            this,
            TermuxCommandBridge.buildStartPigIntent("/data/data/com.termux/files/home", dataDir, arrayOf("--port", runtimePort.toString()))
        )
        statusText.text = if (ok) "已向 Termux 发送启动命令，请确保 Termux 已开启 allow-external-apps…" else "启动 Termux 失败：请检查 Termux 权限设置"
        webView.postDelayed({ selectTab(currentTab) }, 3000)
    }

    private fun requestOverlayPermission() {
        if (!Settings.canDrawOverlays(this)) {
            val intent = Intent(Settings.ACTION_MANAGE_OVERLAY_PERMISSION, Uri.parse("package:$packageName"))
            startActivity(intent)
            statusText.text = "请授予“显示在其他应用上层”权限后再次点击「开启悬浮球」"
        } else {
            startService(Intent(this, FloatingPetService::class.java))
            statusText.text = "系统级悬浮猪球已开启（浮在其他 App 上方），返回桌面即可看到"
            moveTaskToBack(true)
        }
    }

    override fun onDestroy() {
        try { webView.destroy() } catch (_: Exception) {}
        super.onDestroy()
    }
}
