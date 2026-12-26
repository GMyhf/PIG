package ai.pig.mobile

import android.app.AlertDialog
import android.app.Service
import android.content.Intent
import android.graphics.Color
import android.graphics.PixelFormat
import android.graphics.drawable.GradientDrawable
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.util.TypedValue
import android.view.Gravity
import android.view.MotionEvent
import android.view.View
import android.view.WindowManager
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.TextView
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL
import kotlin.concurrent.thread
import kotlin.math.abs

/**
 * FloatingPetService — 系统级原生悬浮小猪（与电脑同一只新四足小猪，皮肤自动同步 PC）。
 * 手势约定：
 *   单击        -> 冒一句可爱气泡 / 有审批时打开审批窗（不随意换肤）
 *   双击        -> 直接弹出原生对话窗（弹出键盘，可直接输入对话）
 *   长按 0.56s  -> 切换皮肤并 POST /v1/pet/skin 同步给电脑小猪
 */
class FloatingPetService : Service() {

    companion object {
        private val PREFS = "pig_mobile_prefs"
        const val ACTION_HIDE_FOR_CHAT = "ai.pig.mobile.action.HIDE_FOR_CHAT"
        const val ACTION_SHOW_AFTER_CHAT = "ai.pig.mobile.action.SHOW_AFTER_CHAT"
    }

    private lateinit var wm: WindowManager
    private var petView: LinearLayout? = null
    private lateinit var spriteView: ImageView
    private lateinit var bubbleView: TextView
    private lateinit var layoutParams: WindowManager.LayoutParams
    private val handler = Handler(Looper.getMainLooper())
    private var skinIsMecha = true
    private var latestApproval: JSONObject? = null
    private var bubbleHideRunnable: Runnable? = null

    private val pollRunnable = object : Runnable {
        override fun run() {
            pollBackendState()
            handler.postDelayed(this, 6000)
        }
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_HIDE_FOR_CHAT -> {
                petView?.visibility = View.GONE
            }
            ACTION_SHOW_AFTER_CHAT -> {
                // Only restore if this service already has a floating view added (never summon a new one unsolicited)
                if (petView != null) {
                    petView?.visibility = View.VISIBLE
                    petView?.let { try { wm.updateViewLayout(it, layoutParams) } catch (_: Exception) {} }
                }
            }
            else -> {
                if (petView == null) showFloatingPet() else {
                    petView?.visibility = View.VISIBLE
                    petView?.let { try { wm.updateViewLayout(it, layoutParams) } catch (_: Exception) {} }
                }
            }
        }
        return START_NOT_STICKY
    }

    override fun onCreate() {
        super.onCreate()
        wm = getSystemService(WINDOW_SERVICE) as WindowManager
        showFloatingPet()
        handler.postDelayed(pollRunnable, 1200)
    }

    private fun dp(v: Int): Int = TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, v.toFloat(), resources.displayMetrics).toInt()

    private fun showFloatingPet() {
        val container = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER_HORIZONTAL
        }

        bubbleView = TextView(this).apply {
            text = "双击我，和我聊天～"
            textSize = 12.5f
            setTextColor(Color.parseColor("#2D2160"))
            setPadding(dp(12), dp(8), dp(12), dp(8))
            background = GradientDrawable().apply {
                cornerRadius = dp(14).toFloat()
                setColor(Color.parseColor("#F2FFFFFF"))
                setStroke(dp(1), Color.parseColor("#B7A6FF"))
            }
            visibility = View.VISIBLE
            maxWidth = dp(260)
        }
        container.addView(bubbleView)

        spriteView = ImageView(this).apply {
            setImageResource(R.drawable.pig_quad_mecha)
            scaleType = ImageView.ScaleType.FIT_CENTER
        }
        container.addView(spriteView, LinearLayout.LayoutParams(dp(124), dp(124)))

        val type = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY
                   else @Suppress("DEPRECATION") WindowManager.LayoutParams.TYPE_PHONE

        layoutParams = WindowManager.LayoutParams(
            WindowManager.LayoutParams.WRAP_CONTENT,
            WindowManager.LayoutParams.WRAP_CONTENT,
            type,
            WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE,
            PixelFormat.TRANSLUCENT
        ).apply {
            gravity = Gravity.TOP or Gravity.START
            x = dp(24)
            y = dp(190)
        }

        attachTouchBehavior(container)
        petView = container
        wm.addView(container, layoutParams)
    }

    private fun applySkinDrawable(isMecha: Boolean) {
        skinIsMecha = isMecha
        spriteView.setImageResource(if (isMecha) R.drawable.pig_quad_mecha else R.drawable.pig_quad_mocha)
    }

    private fun attachTouchBehavior(view: View) {
        var downRawX = 0f
        var downRawY = 0f
        var startX = 0
        var startY = 0
        var moved = false
        var longPressed = false
        var lastTapAt = 0L
        val longRun = Runnable {
            longPressed = true
            val nextSkin = if (skinIsMecha) "mochi" else "mecha"
            applySkinDrawable(!skinIsMecha)
            setBubbleText(if (nextSkin == "mochi") "换成白团子小猪啦，电脑端也一起换～" else "换回机械小猪啦，电脑端也一起换～", 3200)
            thread {
                try {
                    val base = NodeEndpoint.resolveBaseUrl(this)
                    val conn = URL("$base/v1/pet/skin").openConnection() as HttpURLConnection
                    conn.requestMethod = "POST"
                    conn.connectTimeout = 3000
                    conn.readTimeout = 4000
                    conn.doOutput = true
                    conn.setRequestProperty("Content-Type", "application/json; charset=utf-8")
                    conn.outputStream.use { it.write(JSONObject().put("skin", nextSkin).toString().toByteArray(Charsets.UTF_8)) }
                    conn.disconnect()
                } catch (_: Exception) { }
            }
        }

        view.setOnTouchListener { _, ev ->
            when (ev.actionMasked) {
                MotionEvent.ACTION_DOWN -> {
                    downRawX = ev.rawX; downRawY = ev.rawY
                    startX = layoutParams.x; startY = layoutParams.y
                    moved = false; longPressed = false
                    handler.postDelayed(longRun, 560)
                    true
                }
                MotionEvent.ACTION_MOVE -> {
                    val dx = ev.rawX - downRawX
                    val dy = ev.rawY - downRawY
                    if (abs(dx) > 12 || abs(dy) > 12) {
                        moved = true
                        handler.removeCallbacks(longRun)
                    }
                    if (moved) {
                        layoutParams.x = startX + dx.toInt()
                        layoutParams.y = startY + dy.toInt()
                        try { wm.updateViewLayout(view, layoutParams) } catch (_: Exception) { }
                    }
                    true
                }
                MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> {
                    handler.removeCallbacks(longRun)
                    if (!moved && !longPressed && ev.actionMasked == MotionEvent.ACTION_UP) {
                        val now = System.currentTimeMillis()
                        if (now - lastTapAt < 340) {
                            // Double tap -> open native chat dialog immediately, never toggle twice
                            lastTapAt = 0L
                            openPetChatDialog()
                        } else {
                            lastTapAt = now
                            handler.postDelayed({
                                if (lastTapAt != 0L) {
                                    if (latestApproval != null) showApprovalDialog()
                                    else setBubbleText("想聊天就双击我两下～或者单点我跟我打招呼", 3000)
                                    lastTapAt = 0L
                                }
                            }, 345)
                        }
                    } else {
                        lastTapAt = 0L
                    }
                    true
                }
                else -> false
            }
        }
    }

    private fun openPetChatDialog() {
        try {
            setBubbleText("说吧，我听着呢～", 4000)
            val i = Intent(this, PetChatActivity::class.java).apply {
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP)
            }
            startActivity(i)
        } catch (e: Exception) {
            setBubbleText("打开对话窗失败：${(e.message ?: "").take(30)}", 3500)
        }
    }

    private fun setBubbleText(text: String, autoHideMs: Long = 0L) {
        bubbleHideRunnable?.let { handler.removeCallbacks(it) }
        handler.post {
            if (!::bubbleView.isInitialized) return@post
            if (text.isBlank()) bubbleView.visibility = View.GONE
            else {
                bubbleView.text = text
                bubbleView.visibility = View.VISIBLE
                if (autoHideMs > 0 && latestApproval == null) {
                    val r = Runnable { if (latestApproval == null) bubbleView.visibility = View.GONE }
                    bubbleHideRunnable = r
                    handler.postDelayed(r, autoHideMs)
                }
            }
        }
    }

    private fun pollBackendState() {
        thread(name = "pig-pet-poll", isDaemon = true) {
            val skin = NodeEndpoint.fetchPetSkin(this)
            val base = NodeEndpoint.resolveBaseUrl(this)
            var arr: org.json.JSONArray? = null
            try {
                val conn = URL("$base/v1/approvals").openConnection() as HttpURLConnection
                conn.connectTimeout = 2500
                conn.readTimeout = 2500
                if (conn.responseCode == 200) {
                    val body = conn.inputStream.bufferedReader().use { it.readText() }
                    arr = JSONObject(body).optJSONArray("items")
                }
                conn.disconnect()
            } catch (_: Exception) { }
            val finalArr = arr
            handler.post {
                if (skin != null && ((skin == "mecha") != skinIsMecha)) applySkinDrawable(skin == "mecha")
                if (finalArr != null && finalArr.length() > 0) {
                    val first = finalArr.getJSONObject(0)
                    latestApproval = first
                    setBubbleText("有件事想请你批准：${first.optString("goal").take(24)}（点我处理）")
                } else {
                    latestApproval = null
                    if (bubbleView.text.toString().startsWith("有件事想请")) bubbleView.visibility = View.GONE
                }
            }
        }
    }

    private fun showSafeDialog(builder: AlertDialog.Builder): AlertDialog? {
        return try {
            val dlg = builder.create()
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                dlg.window?.setType(WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY)
            }
            dlg.show()
            dlg
        } catch (e: Exception) {
            setBubbleText("弹窗受限，正在打开 App…", 3000)
            openPetChatDialog()
            null
        }
    }

    private fun showApprovalDialog() {
        val item = latestApproval ?: return
        val taskId = item.optString("taskId")
        val goal = item.optString("goal", "需要权限的操作")
        showSafeDialog(
            AlertDialog.Builder(this)
                .setTitle("PIG 猪伙伴 · 权限审批")
                .setMessage("$goal")
                .setPositiveButton("批准一次") { _, _ -> resolveApprovalRemote(taskId, "approve_once") }
                .setNegativeButton("拒绝") { _, _ -> resolveApprovalRemote(taskId, "deny") }
                .setNeutralButton("稍后") { d, _ -> d.dismiss() }
        )
    }

    private fun resolveApprovalRemote(taskId: String, decision: String) {
        thread(name = "pig-approval-resolve", isDaemon = true) {
            var resultText = "审批请求发送失败，请确认节点在线"
            try {
                val base = NodeEndpoint.resolveBaseUrl(this)
                val body = JSONObject().put("taskId", taskId).put("decision", decision).toString()
                val conn = URL("$base/v1/approvals/resolve").openConnection() as HttpURLConnection
                conn.requestMethod = "POST"
                conn.connectTimeout = 6000
                conn.readTimeout = 20_000
                conn.doOutput = true
                conn.setRequestProperty("Content-Type", "application/json; charset=utf-8")
                conn.outputStream.use { it.write(body.toByteArray(Charsets.UTF_8)) }
                if (conn.responseCode in 200..299) {
                    val resp = JSONObject(conn.inputStream.bufferedReader().use { it.readText() })
                    resultText = if (decision == "deny") "已拒绝该请求" else "已批准并执行！"
                    latestApproval = null
                    conn.disconnect()
                } else {
                    resultText = "审批被拒绝（HTTP ${conn.responseCode}）"
                }
            } catch (e: Exception) {
                resultText = "审批异常：${(e.message ?: "").take(30)}"
            }
            setBubbleText(resultText, 4500)
        }
    }

    override fun onDestroy() {
        handler.removeCallbacks(pollRunnable)
        petView?.let { try { wm.removeView(it) } catch (_: Exception) {} }
        petView = null
        super.onDestroy()
    }
}
