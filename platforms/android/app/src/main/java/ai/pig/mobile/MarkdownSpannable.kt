package ai.pig.mobile

import android.graphics.Color
import android.graphics.Typeface
import android.text.SpannableStringBuilder
import android.text.Spanned
import android.text.TextPaint
import android.text.method.LinkMovementMethod
import android.text.style.AbsoluteSizeSpan
import android.text.style.BackgroundColorSpan
import android.text.style.ClickableSpan
import android.text.style.ForegroundColorSpan
import android.text.style.QuoteSpan
import android.text.style.RelativeSizeSpan
import android.text.style.StyleSpan
import android.text.style.TypefaceSpan
import android.view.View
import android.widget.TextView
import java.util.regex.Pattern

/**
 * Lightweight native Markdown renderer for FloatingPetService TextViews.
 * TextViews never parse raw HTML, so <script>/HTML tags display literally (no XSS surface).
 */
object MarkdownSpannable {

    fun render(text: String): SpannableStringBuilder {
        val src = text.replace("\r\n", "\n")
        val sb = SpannableStringBuilder()
        val lines = src.split("\n")
        var i = 0
        var inCode = false
        val codeBlock = StringBuilder()
        val codeStartMark = intArrayOf(-1)

        fun appendStyledInline(segment: String, baseSize: Float = 1f, baseBold: Boolean = false) {
            var rest = segment
            while (rest.isNotEmpty()) {
                val mBold = Pattern.compile("\\*\\*([^*]+)\\*\\*|__([^_]+)__").matcher(rest)
                val mCode = Pattern.compile("`([^`]+)`").matcher(rest)
                val mLink = Pattern.compile("\\[([^\\]]+)\\]\\(([^)\\s]+)\\)").matcher(rest)
                val candidates = mutableListOf<Triple<Int, Int, String>>()
                if (mBold.find()) candidates.add(Triple(mBold.start(), mBold.end(), "bold"))
                if (mCode.find()) candidates.add(Triple(mCode.start(), mCode.end(), "code"))
                if (mLink.find()) candidates.add(Triple(mLink.start(), mLink.end(), "link"))
                if (candidates.isEmpty()) {
                    if (baseBold || baseSize != 1f) appendWithSpan(sb, rest, baseSize, baseBold, false, null) else sb.append(rest)
                    break
                }
                val first = candidates.minByOrNull { it.first }!!
                val before = rest.substring(0, first.first)
                if (before.isNotEmpty()) appendWithSpan(sb, before, baseSize, baseBold, false, null)
                val matched = rest.substring(first.first, first.second)
                when (first.third) {
                    "bold" -> {
                        val inner = matched.replace(Regex("^\\*\\*|^__|\\*\\*$|__$"), "")
                        appendWithSpan(sb, inner, baseSize, true, false, null)
                    }
                    "code" -> {
                        val inner = matched.substring(1, matched.length - 1)
                        appendWithSpan(sb, inner, baseSize, baseBold, true, null)
                    }
                    "link" -> {
                        val lm = Regex("\\[([^\\]]+)\\]\\(([^)\\s]+)\\)").find(matched)
                        val label = lm?.groupValues?.get(1) ?: matched
                        val url = lm?.groupValues?.get(2) ?: ""
                        if (url.startsWith("https://") || url.startsWith("http://")) {
                            val start = sb.length
                            appendWithSpan(sb, label, baseSize, baseBold, false, null)
                            sb.setSpan(object : ClickableSpan() {
                                override fun onClick(widget: View) {
                                    try { widget.context.startActivity(android.content.Intent(android.content.Intent.ACTION_VIEW, android.net.Uri.parse(url))) } catch (_: Exception) {}
                                }
                                override fun updateDrawState(ds: TextPaint) { ds.color = Color.parseColor("#6D3FF3"); ds.isUnderlineText = true }
                            }, start, sb.length, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
                        } else {
                            appendWithSpan(sb, label, baseSize, baseBold, false, null)
                        }
                    }
                }
                rest = rest.substring(first.second)
            }
        }

        fun renderCodeBlock() {
            val content = codeBlock.toString().trimEnd('\n')
            if (sb.isNotEmpty() && sb[sb.length - 1] != '\n') sb.append("\n")
            val start = sb.length
            sb.append(content).append("\n")
            sb.setSpan(TypefaceSpan("monospace"), start, sb.length, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
            sb.setSpan(BackgroundColorSpan(Color.parseColor("#1E1B2E")), start, sb.length - 1, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
            sb.setSpan(ForegroundColorSpan(Color.parseColor("#F3EFFF")), start, sb.length, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
            codeBlock.setLength(0)
            codeStartMark[0] = -1
        }

        while (i < lines.size) {
            val line = lines[i]
            if (line.trimStart().startsWith("```")) {
                if (inCode) {
                    inCode = false
                    renderCodeBlock()
                } else {
                    if (sb.isNotEmpty() && sb[sb.length - 1] != '\n') sb.append("\n")
                    inCode = true
                }
                i++
                continue
            }
            if (inCode) {
                codeBlock.append(line).append("\n")
                i++
                continue
            }
            if (line.isBlank()) {
                if (sb.isNotEmpty() && sb[sb.length - 1] != '\n') sb.append("\n")
                i++
                continue
            }
            val h = Regex("^(#{1,6})\\s+(.+)$").find(line)
            if (h != null) {
                if (sb.isNotEmpty() && sb[sb.length - 1] != '\n') sb.append("\n")
                appendStyledInline(h.groupValues[2], if (h.groupValues[1].length <= 2) 1.18f else 1.08f, true)
                sb.append("\n")
            } else if (line.trimStart().startsWith(">")) {
                if (sb.isNotEmpty() && sb[sb.length - 1] != '\n') sb.append("\n")
                val start = sb.length
                appendStyledInline(line.trimStart().removePrefix(">").trim())
                sb.append("\n")
                sb.setSpan(QuoteSpan(Color.parseColor("#7C5CFF")), start, sb.length, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
            } else {
                val ul = Regex("^\\s*[-*+]\\s+(.+)$").find(line)
                val ol = Regex("^\\s*\\d+[.)]\\s+(.+)$").find(line)
                val textToRender = when {
                    ul != null -> "• " + ul.groupValues[1]
                    ol != null -> line.trim()
                    else -> line
                }
                appendStyledInline(textToRender)
                sb.append("\n")
            }
            i++
        }
        if (inCode) renderCodeBlock()
        while (sb.isNotEmpty() && sb[sb.length - 1] == '\n') sb.delete(sb.length - 1, sb.length)
        return sb
    }

    private fun appendWithSpan(sb: SpannableStringBuilder, s: String, relSize: Float, bold: Boolean, code: Boolean, fg: Int?) {
        val start = sb.length
        sb.append(s)
        if (relSize != 1f) sb.setSpan(RelativeSizeSpan(relSize), start, sb.length, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
        if (bold) sb.setSpan(StyleSpan(Typeface.BOLD), start, sb.length, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
        if (code) {
            sb.setSpan(TypefaceSpan("monospace"), start, sb.length, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
            sb.setSpan(BackgroundColorSpan(Color.parseColor("#EDE8FF")), start, sb.length, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
        }
        if (fg != null) sb.setSpan(ForegroundColorSpan(fg), start, sb.length, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
    }

    fun applyTo(tv: TextView, text: String) {
        tv.text = render(text)
        tv.movementMethod = LinkMovementMethod.getInstance()
        tv.highlightColor = Color.TRANSPARENT
    }
}
