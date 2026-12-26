package ai.pig.mobile

import android.app.Activity
import android.content.Intent
import android.graphics.Color
import android.graphics.drawable.GradientDrawable
import android.os.Bundle
import android.text.InputType
import android.view.Gravity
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
import kotlin.concurrent.thread

/** Dialog-style native chat window launched by double-tapping the floating pig (or pet). */
class PetChatActivity : Activity() {

    private lateinit var msgBox: LinearLayout
    private lateinit var scrollView: ScrollView
    private lateinit var input: EditText
    private lateinit var sendBtn: Button
    private lateinit var subTitle: TextView
    private lateinit var pigIcon: ImageView
    private var thinkingBubble: View? = null

    private fun dp(v: Int): Int = (v * resources.displayMetrics.density).toInt()

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.setBackgroundDrawable(
            GradientDrawable().apply {
                cornerRadius = dp(22).toFloat()
                setColor(Color.parseColor("#F7F9FF"))
                setStroke(dp(1), Color.parseColor("#CFC3FF"))
            }
        )
        window.setSoftInputMode(WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE or WindowManager.LayoutParams.SOFT_INPUT_STATE_ALWAYS_VISIBLE)

        val root = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dp(18), dp(16), dp(18), dp(16))
        }

        val head = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
        }
        pigIcon = ImageView(this).apply {
            setImageResource(R.drawable.pig_quad_mecha)
            layoutParams = LinearLayout.LayoutParams(dp(52), dp(52))
        }
        val titles = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dp(12), 0, 0, 0)
            layoutParams = LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f)
        }
        val title = TextView(this).apply { text = "和小猪说说话"; textSize = 17f; setTextColor(Color.parseColor("#2B2355")) }
        subTitle = TextView(this).apply { text = "正在连接电脑节点…"; textSize = 11.5f; setTextColor(Color.parseColor("#6B5FA0")) }
        titles.addView(title); titles.addView(subTitle)
        val closeBtn = Button(this).apply {
            text = "×"; textSize = 18f
            setTextColor(Color.parseColor("#4A3480"))
            background = GradientDrawable().apply {
                cornerRadius = dp(21).toFloat()
                setColor(Color.parseColor("#F1ECFF"))
            }
            layoutParams = LinearLayout.LayoutParams(dp(42), dp(42))
            setOnClickListener { hideKeyboard(); finish() }
        }
        head.addView(pigIcon); head.addView(titles); head.addView(closeBtn)
        root.addView(head)

        msgBox = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL; setPadding(0, dp(8), 0, dp(8)) }
        scrollView = ScrollView(this).apply {
            addView(msgBox)
            layoutParams = LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, dp(250))
            isVerticalScrollBarEnabled = true
        }
        root.addView(scrollView, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, dp(260)))

        val inputRow = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
        }
        input = EditText(this).apply {
            hint = "和小猪聊聊…"
            textSize = 15f
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_FLAG_CAP_SENTENCES
            imeOptions = EditorInfo.IME_ACTION_SEND
            background = GradientDrawable().apply {
                cornerRadius = dp(10).toFloat()
                setColor(Color.WHITE)
                setStroke(dp(1), Color.parseColor("#C9BDF7"))
            }
            setPadding(dp(12), 0, dp(12), 0)
            layoutParams = LinearLayout.LayoutParams(0, dp(46), 1f)
            setOnEditorActionListener { _, actionId, _ ->
                if (actionId == EditorInfo.IME_ACTION_SEND) { sendCurrent(); true } else false
            }
        }
        sendBtn = Button(this).apply {
            text = "发送"
            textSize = 14f
            setOnClickListener { sendCurrent() }
        }
        inputRow.addView(input)
        inputRow.addView(sendBtn)
        root.addView(inputRow, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply { topMargin = dp(10) })

        setContentView(root)
        window.setLayout((resources.displayMetrics.widthPixels * 0.92).toInt(), WindowManager.LayoutParams.WRAP_CONTENT)
        // Hide system floating pig while chat dialog is open so it never covers chat content
        try { startService(Intent(this, FloatingPetService::class.java).setAction(FloatingPetService.ACTION_HIDE_FOR_CHAT)) } catch (_: Exception) {}

        addBubble("assistant", "我在呢～想聊什么直接告诉我！")
        thread {
            val skin = NodeEndpoint.fetchPetSkin(this)
            val base = NodeEndpoint.resolveBaseUrl(this)
            runOnUiThread {
                if (skin == "mochi") pigIcon.setImageResource(R.drawable.pig_quad_mocha) else pigIcon.setImageResource(R.drawable.pig_quad_mecha)
                subTitle.text = "已连接电脑节点 · $base"
            }
        }
        input.postDelayed({ showKeyboard() }, 250)
    }

    override fun onNewIntent(intent: android.content.Intent) {
        super.onNewIntent(intent)
        input.postDelayed({ showKeyboard() }, 200)
    }

    private fun showKeyboard() {
        try {
            input.requestFocus()
            val imm = getSystemService(INPUT_METHOD_SERVICE) as InputMethodManager
            imm.showSoftInput(input, InputMethodManager.SHOW_IMPLICIT)
        } catch (_: Exception) { }
    }

    private fun hideKeyboard() {
        try {
            val imm = getSystemService(INPUT_METHOD_SERVICE) as InputMethodManager
            imm.hideSoftInputFromWindow(input.windowToken, 0)
        } catch (_: Exception) { }
    }

    private fun addBubble(role: String, text: String): View {
        val isUser = role == "user"
        val tv = TextView(this).apply {
            this.text = text
            textSize = 14.5f
            setLineSpacing(0f, 1.2f)
            setTextColor(if (isUser) Color.WHITE else Color.parseColor("#241D44"))
            setPadding(dp(13), dp(9), dp(13), dp(9))
            background = GradientDrawable().apply {
                cornerRadius = dp(14).toFloat()
                setColor(if (isUser) Color.parseColor("#633BF4") else Color.WHITE)
                if (!isUser) setStroke(dp(1), Color.parseColor("#DCD3FF"))
            }
            val lp = LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT,
                ViewGroup.LayoutParams.WRAP_CONTENT
            ).apply {
                topMargin = dp(4); bottomMargin = dp(4)
                marginStart = if (isUser) dp(50) else 0
                marginEnd = if (isUser) 0 else dp(50)
            }
            layoutParams = lp
        }
        val row = LinearLayout(this).apply {
            gravity = if (isUser) Gravity.END else Gravity.START
            addView(tv)
        }
        msgBox.addView(row)
        scrollView.post { scrollView.fullScroll(View.FOCUS_DOWN) }
        return row
    }

    private fun sendCurrent() {
        val text = input.text.toString().trim()
        if (text.isEmpty() || !sendBtn.isEnabled) return
        input.setText("")
        addBubble("user", text)
        sendBtn.isEnabled = false
        val think = addBubble("assistant", "小猪正在想…")
        thinkingBubble = think
        thread {
            val reply = try { NodeEndpoint.postPetChat(this, text) } catch (e: Exception) { "连不上电脑节点：${(e.message ?: "").take(60)}" }
            runOnUiThread {
                if (think.parent === msgBox) msgBox.removeView(think)
                thinkingBubble = null
                addBubble("assistant", reply)
                sendBtn.isEnabled = true
            }
        }
    }

    override fun onDestroy() {
        try { startService(Intent(this, FloatingPetService::class.java).setAction(FloatingPetService.ACTION_SHOW_AFTER_CHAT)) } catch (_: Exception) {}
        super.onDestroy()
    }
}
