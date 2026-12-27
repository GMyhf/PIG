package ai.pig.mobile

import android.app.AlertDialog
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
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
import android.view.KeyEvent
import android.view.MotionEvent
import android.view.View
import android.view.ViewGroup
import android.view.WindowManager
import android.view.inputmethod.EditorInfo
import android.view.inputmethod.InputMethodManager
import android.widget.Button
import android.widget.EditText
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL
import kotlin.concurrent.thread
import kotlin.math.abs

/**
 * FloatingPetService — 系统级原生悬浮小猪（与电脑同一只四足小猪，皮肤自动同步 PC）。
 * 手势：
 *   单击        -> 冒一句气泡（或处理审批）
 *   双击        -> 直接在屏幕原地展开【悬浮对话窗】（不跳转 App！在当前 App 上层直接打字聊天）
 *   长按 0.56s  -> 换肤并同步给电脑
 */
class FloatingPetService : Service() {

    companion object {
        const val PREFS = "pig_mobile_prefs"
        const val ACTION_OPEN_CHAT = "ai.pig.mobile.OPEN_FLOATING_CHAT"
        const val CHANNEL_ID = "pig_floating_pet_channel"
        const val NOTIF_ID = 4201
        @Volatile var isRunning: Boolean = false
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

    // Floating chat overlay state (pure WindowManager view, no Activity)
    private var chatView: LinearLayout? = null
    private var chatMsgBox: LinearLayout? = null
    private var chatScroll: ScrollView? = null
    private var chatInput: EditText? = null
    private var chatSendBtn: Button? = null
    private var awaitingPairCode = false

    private val pollRunnable = object : Runnable {
        override fun run() {
            pollBackendState()
            handler.postDelayed(this, 8000)
        }
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        isRunning = true
        startForegroundPetNotification()
        wm = getSystemService(WINDOW_SERVICE) as WindowManager
        if (petView == null) showFloatingPet()
        handler.postDelayed(pollRunnable, 1200)
    }

    private fun startForegroundPetNotification() {
        try {
            val nm = getSystemService(NOTIFICATION_SERVICE) as NotificationManager
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                nm.createNotificationChannel(NotificationChannel(CHANNEL_ID, "悬浮小猪", NotificationManager.IMPORTANCE_LOW).apply {
                    setShowBadge(false)
                })
            }
            val pi = PendingIntent.getService(
                this, 1,
                Intent(this, FloatingPetService::class.java).apply { action = ACTION_OPEN_CHAT },
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
            )
            val builder = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) Notification.Builder(this, CHANNEL_ID) else @Suppress("DEPRECATION") Notification.Builder(this)
            val notif = builder
                .setContentTitle("PIG 悬浮小猪运行中")
                .setContentText("小猪悬浮在屏幕上层，点此直接展开对话")
                .setSmallIcon(R.drawable.ic_launcher)
                .setOngoing(true)
                .setContentIntent(pi)
                .build()
            startForeground(NOTIF_ID, notif)
        } catch (_: Exception) {}
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        startForegroundPetNotification()
        if (petView == null) showFloatingPet()
        petView?.visibility = View.VISIBLE
        petView?.let { try { wm.updateViewLayout(it, layoutParams) } catch (_: Exception) {} }
        if (intent?.action == ACTION_OPEN_CHAT) {
            handler.postDelayed({ openOrToggleFloatingChat() }, 150)
        }
        return START_STICKY
    }

    private fun dp(v: Int): Int = TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, v.toFloat(), resources.displayMetrics).toInt()

    private fun roundedBg(fill: String, stroke: String? = null, radiusDp: Int = 16): GradientDrawable {
        return GradientDrawable().apply {
            cornerRadius = dp(radiusDp).toFloat()
            setColor(Color.parseColor(fill))
            if (stroke != null) setStroke(dp(1), Color.parseColor(stroke))
        }
    }

    private fun showFloatingPet() {
        val container = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER_HORIZONTAL
        }

        bubbleView = TextView(this).apply {
            text = "双击我，跟我聊天～"
            textSize = 12.5f
            setTextColor(Color.parseColor("#2D2160"))
            setPadding(dp(12), dp(8), dp(12), dp(8))
            background = roundedBg("#F2FFFFFF", "#B7A6FF", 14)
            visibility = View.GONE
            maxWidth = dp(230)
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
        try { wm.addView(container, layoutParams) } catch (_: Exception) {}
    }

    private fun applySkinDrawable(isMecha: Boolean) {
        skinIsMecha = isMecha
        if (::spriteView.isInitialized) spriteView.setImageResource(if (isMecha) R.drawable.pig_quad_mecha else R.drawable.pig_quad_mocha)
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
            setBubbleText(if (nextSkin == "mochi") "我是白团子小猪啦～" else "我是机械小猪啦～", 2600)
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
                    if (abs(dx) > 12 || abs(dy) > 12) { moved = true; handler.removeCallbacks(longRun) }
                    if (moved) {
                        layoutParams.x = startX + dx.toInt()
                        layoutParams.y = startY + dy.toInt()
                        try { wm.updateViewLayout(view, layoutParams) } catch (_: Exception) {}
                    }
                    true
                }
                MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> {
                    handler.removeCallbacks(longRun)
                    if (!moved && !longPressed && ev.actionMasked == MotionEvent.ACTION_UP) {
                        val now = System.currentTimeMillis()
                        if (now - lastTapAt < 360) {
                            lastTapAt = 0L
                            openOrToggleFloatingChat()
                        } else {
                            lastTapAt = now
                            handler.postDelayed({
                                if (lastTapAt != 0L) {
                                    if (chatView != null) { closeFloatingChat(); lastTapAt = 0L }
                                    else if (latestApproval != null) { showApprovalDialog(); lastTapAt = 0L }
                                    else { setBubbleText("想聊天就双击我两下～", 2800); lastTapAt = 0L }
                                }
                            }, 365)
                        }
                    } else { lastTapAt = 0L }
                    true
                }
                else -> false
            }
        }
    }

    // ---------------- In-place overlay floating chat window (never launches an Activity) ----------------

    private fun openOrToggleFloatingChat() {
        if (chatView != null) { closeFloatingChat(); return }
        openFloatingChatWindow()
    }

    private fun openFloatingChatWindow() {
        if (chatView != null) return
        awaitingPairCode = false

        val card = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dp(16), dp(12), dp(16), dp(14))
            background = roundedBg("#FAFBFF", "#C9B8FF", 22)
            setOnKeyListener { _, keyCode, event ->
                if (keyCode == KeyEvent.KEYCODE_BACK && event.action == KeyEvent.ACTION_UP) {
                    closeFloatingChat()
                    true
                } else false
            }
        }

        // Header with pig avatar + title + close button
        val head = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
        }
        val icon = ImageView(this).apply {
            setImageResource(if (skinIsMecha) R.drawable.pig_quad_mecha else R.drawable.pig_quad_mocha)
            layoutParams = LinearLayout.LayoutParams(dp(40), dp(40))
        }
        val titleBox = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dp(10), 0, 0, 0)
            layoutParams = LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f)
        }
        titleBox.addView(TextView(this).apply { text = "和小猪聊聊"; textSize = 16f; setTextColor(Color.parseColor("#2B2355")) })
        val subTv = TextView(this).apply { text = "正在连接…"; textSize = 11f; setTextColor(Color.parseColor("#6E6396")) }
        titleBox.addView(subTv)
        val closeBtn = TextView(this).apply {
            text = "×"; textSize = 20f; gravity = Gravity.CENTER
            setTextColor(Color.parseColor("#4A3480"))
            background = roundedBg("#F1ECFF", null, 20)
            layoutParams = LinearLayout.LayoutParams(dp(36), dp(36))
            setOnClickListener { closeFloatingChat() }
        }
        head.addView(icon); head.addView(titleBox); head.addView(closeBtn)
        card.addView(head)

        // Messages scroll area (bounded height so card stays above keyboard)
        chatMsgBox = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL; setPadding(0, dp(6), 0, dp(6)) }
        chatScroll = ScrollView(this).apply {
            addView(chatMsgBox)
            layoutParams = LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, dp(175))
        }
        card.addView(chatScroll)

        // Input row
        val inputRow = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
        }
        chatInput = EditText(this).apply {
            hint = "和小猪聊聊…"
            textSize = 14.5f
            imeOptions = EditorInfo.IME_ACTION_SEND
            background = roundedBg("#FFFFFF", "#C9B8FF", 10)
            setPadding(dp(12), 0, dp(12), 0)
            layoutParams = LinearLayout.LayoutParams(0, dp(44), 1f)
            setOnEditorActionListener { _, actionId, _ ->
                if (actionId == EditorInfo.IME_ACTION_SEND) { sendFloatingChatMessage(); true } else false
            }
        }
        chatSendBtn = Button(this).apply {
            text = "发送"
            textSize = 13f
            setOnClickListener { sendFloatingChatMessage() }
        }
        inputRow.addView(chatInput)
        inputRow.addView(chatSendBtn)
        card.addView(inputRow, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply { topMargin = dp(8) })

        val type = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY
                   else @Suppress("DEPRECATION") WindowManager.LayoutParams.TYPE_PHONE
        val sw = resources.displayMetrics.widthPixels
        val chatParams = WindowManager.LayoutParams(
            (sw * 0.93).toInt(),
            WindowManager.LayoutParams.WRAP_CONTENT,
            type,
            // Focusable so IME keyboard can attach, but touches outside pass through to underlying app!
            WindowManager.LayoutParams.FLAG_NOT_TOUCH_MODAL,
            PixelFormat.TRANSLUCENT
        ).apply {
            gravity = Gravity.TOP or Gravity.START
            x = (sw * 0.035).toInt()
            y = dp(115)
            softInputMode = WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE or WindowManager.LayoutParams.SOFT_INPUT_STATE_ALWAYS_VISIBLE
        }

        try {
            wm.addView(card, chatParams)
            chatView = card
            addChatBubble("assistant", "我在呢～想聊什么直接告诉我！")
            // Keep floating pig out of the way while its floating chat card is open (avatar is shown inside header)
            petView?.visibility = View.GONE
            thread {
                val base = NodeEndpoint.resolveBaseUrl(this)
                handler.post {
                    try { subTv.text = "已连接 · " + NodeEndpoint.channelLabelFor(base) } catch (_: Exception) {}
                }
            }
            chatInput?.postDelayed({ showChatKeyboard() }, 200)
        } catch (e: Exception) {
            chatView = null
            setBubbleText("打不开对话浮窗，请先允许悬浮窗权限", 3500)
        }
    }

    private fun closeFloatingChat() {
        val cv = chatView ?: return
        try {
            chatInput?.let {
                val imm = getSystemService(INPUT_METHOD_SERVICE) as InputMethodManager
                imm.hideSoftInputFromWindow(it.windowToken, 0)
            }
        } catch (_: Exception) {}
        try { wm.removeView(cv) } catch (_: Exception) {}
        chatView = null
        chatMsgBox = null
        chatScroll = null
        chatInput = null
        chatSendBtn = null
        if (petView != null) {
            petView?.visibility = View.VISIBLE
            petView?.let { try { wm.updateViewLayout(it, layoutParams) } catch (_: Exception) {} }
        }
        setBubbleText("想聊再双击我～", 2200)
    }

    private fun showChatKeyboard() {
        try {
            val et = chatInput ?: return
            et.requestFocus()
            val imm = getSystemService(INPUT_METHOD_SERVICE) as InputMethodManager
            imm.showSoftInput(et, InputMethodManager.SHOW_IMPLICIT)
        } catch (_: Exception) {}
    }

    private fun addChatBubble(role: String, text: String): View? {
        val box = chatMsgBox ?: return null
        val isUser = role == "user"
        val tv = TextView(this).apply {
            MarkdownSpannable.applyTo(this, text)
            textSize = 14f
            setLineSpacing(0f, 1.2f)
            setTextColor(if (isUser) Color.WHITE else Color.parseColor("#241D44"))
            setPadding(dp(12), dp(8), dp(12), dp(8))
            background = roundedBg(if (isUser) "#633BF4" else "#FFFFFF", if (isUser) null else "#DCD3FF", 13)
            layoutParams = LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply {
                topMargin = dp(3); bottomMargin = dp(3)
            }
        }
        val row = LinearLayout(this).apply { gravity = if (isUser) Gravity.END else Gravity.START; addView(tv) }
        box.addView(row)
        chatScroll?.post { chatScroll?.fullScroll(View.FOCUS_DOWN) }
        return row
    }

    private fun sendFloatingChatMessage() {
        val text = chatInput?.text?.toString()?.trim() ?: ""
        if (text.isEmpty() || chatSendBtn?.isEnabled == false) return
        chatInput?.setText("")
        if (awaitingPairCode && text.matches(Regex("\\d{6}"))) {
            awaitingPairCode = false
            addChatBubble("user", "已输入配对码")
            val thinking = addChatBubble("assistant", "正在连接…")
            thread {
                val r = NodeEndpoint.pairWithCode(this, text)
                handler.post {
                    if (thinking != null && thinking.parent === chatMsgBox) chatMsgBox?.removeView(thinking)
                    addChatBubble("assistant", r.text)
                }
            }
            return
        }

        addChatBubble("user", text)
        chatSendBtn?.isEnabled = false
        val thinking = addChatBubble("assistant", "小猪正在想…")
        thread {
            val res = NodeEndpoint.postPetChat(this, text)
            handler.post {
                if (thinking != null && thinking.parent === chatMsgBox) chatMsgBox?.removeView(thinking)
                addChatBubble("assistant", res.text)
                if (res.needsPair) {
                    awaitingPairCode = true
                    chatInput?.hint = "输入 6 位配对码"
                } else {
                    chatInput?.hint = "和小猪聊聊…"
                }
                chatSendBtn?.isEnabled = true
            }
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
                val tk = NodeEndpoint.deviceToken(this)
                if (tk.isNotEmpty()) conn.setRequestProperty("Authorization", "Bearer $tk")
                if (conn.responseCode == 200) {
                    val body = conn.inputStream.bufferedReader().use { it.readText() }
                    arr = JSONObject(body).optJSONArray("items")
                }
                conn.disconnect()
            } catch (_: Exception) {}
            val finalArr = arr
            handler.post {
                if (skin != null && ((skin == "mecha") != skinIsMecha)) applySkinDrawable(skin == "mecha")
                if (finalArr != null && finalArr.length() > 0) {
                    val first = finalArr.getJSONObject(0)
                    latestApproval = first
                    if (chatView == null) setBubbleText("有件事想请你批准：${first.optString("goal").take(20)}（点我处理）")
                } else {
                    latestApproval = null
                    if (::bubbleView.isInitialized && bubbleView.text.toString().startsWith("有件事想请")) bubbleView.visibility = View.GONE
                }
            }
        }
    }

    private fun showSafeDialog(builder: AlertDialog.Builder): AlertDialog? {
        return try {
            val dlg = builder.create()
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) dlg.window?.setType(WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY)
            dlg.show()
            dlg
        } catch (_: Exception) {
            openOrToggleFloatingChat()
            null
        }
    }

    private fun showApprovalDialog() {
        val item = latestApproval ?: return
        val taskId = item.optString("taskId")
        val goal = item.optString("goal", "需要权限的操作")
        showSafeDialog(
            AlertDialog.Builder(this)
                .setTitle("小猪想请你确认一件事")
                .setMessage(goal)
                .setPositiveButton("同意这一次") { _, _ -> resolveApprovalRemote(taskId, "approve_once") }
                .setNegativeButton("不同意") { _, _ -> resolveApprovalRemote(taskId, "deny") }
                .setNeutralButton("稍后") { d, _ -> d.dismiss() }
        )
    }

    private fun resolveApprovalRemote(taskId: String, decision: String) {
        thread(name = "pig-approval-resolve", isDaemon = true) {
            var resultText = "请求没发出去，请稍后再试"
            try {
                val base = NodeEndpoint.resolveBaseUrl(this)
                val body = JSONObject().put("taskId", taskId).put("decision", decision).toString()
                val conn = URL("$base/v1/approvals/resolve").openConnection() as HttpURLConnection
                conn.requestMethod = "POST"
                conn.connectTimeout = 6000
                conn.readTimeout = 20_000
                conn.doOutput = true
                conn.setRequestProperty("Content-Type", "application/json; charset=utf-8")
                val tk = NodeEndpoint.deviceToken(this)
                if (tk.isNotEmpty()) conn.setRequestProperty("Authorization", "Bearer $tk")
                conn.outputStream.use { it.write(body.toByteArray(Charsets.UTF_8)) }
                if (conn.responseCode in 200..299) {
                    resultText = if (decision == "deny") "已拒绝" else "已批准并执行啦"
                    latestApproval = null
                } else resultText = "操作未成功，稍后再试吧"
                conn.disconnect()
            } catch (_: Exception) { resultText = "网络开小差，稍后再试" }
            setBubbleText(resultText, 4000)
        }
    }

    override fun onDestroy() {
        isRunning = false
        try { stopForeground(true) } catch (_: Exception) {}
        handler.removeCallbacks(pollRunnable)
        chatView?.let { try { wm.removeView(it) } catch (_: Exception) {} }
        chatView = null
        petView?.let { try { wm.removeView(it) } catch (_: Exception) {} }
        petView = null
        super.onDestroy()
    }
}
