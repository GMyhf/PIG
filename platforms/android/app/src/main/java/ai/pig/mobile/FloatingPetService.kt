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
 * FloatingPetService — Android 系统级原生悬浮猪球（WindowManager TYPE_APPLICATION_OVERLAY）。
 * 真正的原画抠图 PNG 悬浮在所有手机 App 上方：可拖动、点按冒泡/换肤，检测到待审批任务时自动弹出原生审批对话框，
 * 「批准一次」真实调用后端 /v1/approvals/resolve 签发并核销 Once 执行票。
 */
class FloatingPetService : Service() {

    companion object {
        private val PREFS = "pig_mobile_prefs"
    }

    private lateinit var wm: WindowManager
    private var petView: LinearLayout? = null
    private lateinit var spriteView: ImageView
    private lateinit var bubbleView: TextView
    private lateinit var layoutParams: WindowManager.LayoutParams
    private val handler = Handler(Looper.getMainLooper())
    private var skinIsMecha = true
    private var lastBubbleText = "点我可以换肤，双击打开控制台～"
    private var latestApproval: JSONObject? = null

    private val pollRunnable = object : Runnable {
        override fun run() {
            pollBackendState()
            handler.postDelayed(this, 6000)
        }
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        wm = getSystemService(WINDOW_SERVICE) as WindowManager
        showFloatingPet()
        handler.postDelayed(pollRunnable, 1500)
    }

    private fun dp(v: Int): Int = TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, v.toFloat(), resources.displayMetrics).toInt()

    private fun showFloatingPet() {
        val container = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER_HORIZONTAL
        }

        bubbleView = TextView(this).apply {
            text = lastBubbleText
            textSize = 12f
            setTextColor(Color.parseColor("#241D44"))
            setPadding(dp(10), dp(7), dp(10), dp(7))
            background = GradientDrawable().apply {
                cornerRadius = dp(14).toFloat()
                setColor(Color.parseColor("#EEFFFFFF"))
                setStroke(dp(1), Color.parseColor("#C7B8FF"))
            }
            visibility = View.VISIBLE
            maxWidth = dp(250)
        }
        container.addView(bubbleView)

        spriteView = ImageView(this).apply {
            setImageResource(R.drawable.mecha_front)
            scaleType = ImageView.ScaleType.FIT_CENTER
        }
        container.addView(spriteView, LinearLayout.LayoutParams(dp(118), dp(122)))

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
            x = dp(20)
            y = dp(200)
        }

        attachTouchBehavior(container)
        petView = container
        wm.addView(container, layoutParams)
    }

    private fun attachTouchBehavior(view: View) {
        var downRawX = 0f
        var downRawY = 0f
        var startX = 0
        var startY = 0
        var moved = false
        var lastTapAt = 0L

        view.setOnTouchListener { _, ev ->
            when (ev.actionMasked) {
                MotionEvent.ACTION_DOWN -> {
                    downRawX = ev.rawX; downRawY = ev.rawY
                    startX = layoutParams.x; startY = layoutParams.y
                    moved = false
                    true
                }
                MotionEvent.ACTION_MOVE -> {
                    val dx = ev.rawX - downRawX
                    val dy = ev.rawY - downRawY
                    if (abs(dx) > 10 || abs(dy) > 10) moved = true
                    if (moved) {
                        layoutParams.x = startX + dx.toInt()
                        layoutParams.y = startY + dy.toInt()
                        wm.updateViewLayout(view, layoutParams)
                    }
                    true
                }
                MotionEvent.ACTION_UP -> {
                    if (!moved) {
                        val now = System.currentTimeMillis()
                        when {
                            latestApproval != null -> showApprovalDialog()
                            now - lastTapAt < 380 -> openConsoleActivity()
                            else -> {
                                skinIsMecha = !skinIsMecha
                                spriteView.setImageResource(if (skinIsMecha) R.drawable.mecha_front else R.drawable.mochi1)
                                setBubbleText(if (skinIsMecha) "我是机械猪球，随时待命！" else "我是白团子小猪，软乎乎～")
                                try { petView?.performClick() } catch (_: Exception) {}
                            }
                        }
                        lastTapAt = now
                    }
                    true
                }
                else -> false
            }
        }
    }

    private fun setBubbleText(text: String) {
        lastBubbleText = text
        handler.post {
            if (text.isBlank()) bubbleView.visibility = View.GONE
            else { bubbleView.text = text; bubbleView.visibility = View.VISIBLE }
        }
    }

    private fun openConsoleActivity() {
        val i = Intent(this, MainActivity::class.java).apply { addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP) }
        startActivity(i)
    }

    private fun pollBackendState() {
        thread(name = "pig-pet-poll", isDaemon = true) {
            val port = getSharedPreferences(PREFS, MODE_PRIVATE).getInt(MainActivity.KEY_RUNTIME_PORT, MainActivity.DEFAULT_PORT)
            try {
                val conn = URL("http://127.0.0.1:$port/v1/approvals").openConnection() as HttpURLConnection
                conn.connectTimeout = 2500
                conn.readTimeout = 2500
                if (conn.responseCode == 200) {
                    val body = conn.inputStream.bufferedReader().use { it.readText() }
                    val arr = JSONObject(body).optJSONArray("items")
                    handler.post {
                        if (arr != null && arr.length() > 0) {
                            val first = arr.getJSONObject(0)
                            latestApproval = first
                            setBubbleText("有件事想请你批准：${first.optString("goal").take(28)}（长按或点我处理）")
                        } else {
                            latestApproval = null
                            bubbleView.visibility = View.GONE
                        }
                    }
                }
            } catch (_: Exception) {
                // Runtime offline -> keep quiet, never crash overlay
            }
        }
    }

    private fun showApprovalDialog() {
        val item = latestApproval ?: return
        val taskId = item.optString("taskId")
        val goal = item.optString("goal", "需要权限的操作")
        val params = item.optJSONObject("params")?.toString(2) ?: "{}"
        AlertDialog.Builder(this)
            .setTitle("PIG 猪伙伴 · 权限审批")
            .setMessage("$goal\n\n参数：\n$params")
            .setPositiveButton("批准一次") { _, _ -> resolveApprovalRemote(taskId, "approve_once") }
            .setNegativeButton("拒绝") { _, _ -> resolveApprovalRemote(taskId, "deny") }
            .setNeutralButton("稍后") { d, _ -> d.dismiss() }
            .show()
    }

    private fun resolveApprovalRemote(taskId: String, decision: String) {
        thread(name = "pig-approval-resolve", isDaemon = true) {
            val port = getSharedPreferences(PREFS, MODE_PRIVATE).getInt(MainActivity.KEY_RUNTIME_PORT, MainActivity.DEFAULT_PORT)
            var resultText = "审批请求发送失败，请确认本地节点在线"
            try {
                val body = JSONObject().put("taskId", taskId).put("decision", decision).toString()
                val conn = URL("http://127.0.0.1:$port/v1/approvals/resolve").openConnection() as HttpURLConnection
                conn.requestMethod = "POST"
                conn.connectTimeout = 8000
                conn.readTimeout = 20_000
                conn.doOutput = true
                conn.setRequestProperty("Content-Type", "application/json; charset=utf-8")
                conn.outputStream.use { it.write(body.toByteArray(Charsets.UTF_8)) }
                if (conn.responseCode in 200..299) {
                    val resp = JSONObject(conn.inputStream.bufferedReader().use { it.readText() })
                    resultText = if (decision == "deny") "已拒绝该请求" else "已执行！状态：${resp.optString("status")}"
                    latestApproval = null
                } else {
                    resultText = "审批被拒绝（HTTP ${conn.responseCode}）"
                }
            } catch (e: Exception) {
                resultText = "审批异常：${e.message?.take(40)}"
            }
            setBubbleText(resultText)
        }
    }

    override fun onDestroy() {
        handler.removeCallbacks(pollRunnable)
        petView?.let { try { wm.removeView(it) } catch (_: Exception) {} }
        petView = null
        super.onDestroy()
    }
}
