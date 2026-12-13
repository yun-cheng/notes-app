package dev.notesapp.app

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.graphics.Typeface
import android.text.Html
import android.text.style.BulletSpan
import android.text.style.StrikethroughSpan
import android.text.style.StyleSpan
import android.text.style.TypefaceSpan
import android.text.style.URLSpan
import android.text.style.UnderlineSpan
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Close
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.notesapp.core.Doc
import dev.notesapp.core.DocText
import dev.notesapp.core.MarkdownImport
import dev.notesapp.core.RichText
import dev.notesapp.core.TextStyle
import dev.notesapp.core.j
import dev.notesapp.core.jarr
import dev.notesapp.core.jobj
import kotlinx.serialization.json.JsonElement

/** Writes plain text to the Android system clipboard. */
internal fun copyToClipboard(context: Context, text: String, label: String = "Copied text") {
    context.getSystemService(ClipboardManager::class.java)
        ?.setPrimaryClip(ClipData.newPlainText(label, text))
}

/**
 * How text pasted into an editor comes in, as the web's Paste as (`clipboardStyle.ts`): with the formatting it was
 * copied with, read as Markdown, or as plain words. Settings picks the default on this device, and after a paste a
 * chip offers the other styles that would come out differently. Code blocks take text as it is.
 */
enum class PasteStyle(val key: String, val label: String, val words: String, val note: String) {
    rich("rich", "Keep formatting", "with formatting", "Pasted text keeps the formatting it was copied with."),
    markdown("markdown", "Markdown", "as Markdown", "Pasted text is read as Markdown, so **bold**, # headings and - lists become formatting."),
    plain("plain", "Plain text", "as plain text", "Pasted text comes in as plain words, without its formatting.");

    companion object {
        fun of(key: String) = entries.firstOrNull { it.key == key } ?: rich
        val chosen get() = of(Settings.pasteStyle)
    }
}

/** A pasted stretch of text, with its parsed HTML formatting if the clipboard carried any. */
class PastedClip(rawText: String, val rich: RichText?) {
    val text: String = rawText.replace("\r\n", "\n").replace('\r', '\n')
    val hasMarkdown: Boolean = text.isNotBlank() && MarkdownImport.doc(text) != plainDoc(text)

    fun styled(style: PasteStyle, titleOf: Doc.TitleOf? = null): RichText = when (style) {
        PasteStyle.plain -> RichText.plain(text)
        PasteStyle.markdown -> trimTrailingNewlines(DocText.from(MarkdownImport.doc(text), titleOf).text)
        PasteStyle.rich -> rich ?: RichText.plain(text)
    }

    /** The styles that produce distinct output, `chosen` first. Plain words with no formatting or Markdown return one. */
    fun distinct(chosen: PasteStyle): List<PasteStyle> {
        fun kind(s: PasteStyle) = when (s) {
            PasteStyle.rich -> if (rich == null) PasteStyle.plain else PasteStyle.rich
            PasteStyle.markdown -> if (hasMarkdown) PasteStyle.markdown else PasteStyle.plain
            PasteStyle.plain -> PasteStyle.plain
        }
        val seen = mutableSetOf<PasteStyle>()
        val out = mutableListOf<PasteStyle>()
        for (s in listOf(chosen) + PasteStyle.entries) {
            if (s != chosen && s in out) continue
            val k = kind(s)
            if (seen.add(k)) out.add(s)
        }
        return out
    }

    companion object {
        fun plainDoc(text: String): JsonElement {
            val lines = text.replace("\r\n", "\n").replace('\r', '\n').split('\n')
            return jobj("type" to j("doc"), "content" to jarr(lines.map { line ->
                if (line.isEmpty()) jobj("type" to j("paragraph"))
                else jobj("type" to j("paragraph"), "content" to jarr(listOf(jobj("type" to j("text"), "text" to j(line)))))
            }))
        }

        private fun trimTrailingNewlines(rt: RichText): RichText {
            var end = rt.text.length
            while (end > 0 && rt.text[end - 1] == '\n') end--
            return if (end == rt.text.length) rt else RichText(rt.text.substring(0, end), rt.styles.subList(0, end))
        }

        private fun bare(s: String) = s.filterNot { it.isWhitespace() || it in "•◦▪" }

        /** Checks whether the clipboard carries HTML matching `inserted`, returning a `PastedClip` with its rich text. */
        fun fromClipboardMatch(context: Context, inserted: String): PastedClip {
            val item = runCatching { context.getSystemService(ClipboardManager::class.java)?.primaryClip?.getItemAt(0) }.getOrNull()
            val clipText = item?.text?.toString()
            val html = item?.htmlText
            val rich = if (html != null && clipText != null && bare(clipText).let { it.isNotEmpty() && it == bare(inserted) }) {
                htmlToRichText(html)
            } else null
            return PastedClip(inserted, rich)
        }

        /** Converts clipboard HTML into `RichText` (bold, italic, underline, strike, code, links, bullets). */
        fun htmlToRichText(html: String): RichText? {
            val spanned = runCatching { Html.fromHtml(html, Html.FROM_HTML_MODE_COMPACT) }.getOrNull() ?: return null
            val raw = spanned.toString().replace("\r\n", "\n").replace('\r', '\n')
            if (raw.isEmpty()) return null
            val styles = MutableList<TextStyle?>(raw.length) { null }
            var formatted = false
            fun styleRange(start: Int, end: Int, change: (TextStyle) -> TextStyle) {
                val a = start.coerceIn(0, raw.length)
                val b = end.coerceIn(a, raw.length)
                for (i in a until b) {
                    if (raw[i] == '\n') continue
                    val next = change(styles[i] ?: TextStyle.PLAIN).takeIf { it != TextStyle.PLAIN }
                    if (next != null) {
                        styles[i] = next
                        formatted = true
                    }
                }
            }
            for (span in spanned.getSpans(0, spanned.length, Any::class.java)) {
                val s = spanned.getSpanStart(span)
                val e = spanned.getSpanEnd(span)
                when (span) {
                    is StyleSpan -> when (span.style) {
                        Typeface.BOLD -> styleRange(s, e) { it.copy(bold = true) }
                        Typeface.ITALIC -> styleRange(s, e) { it.copy(italic = true) }
                        Typeface.BOLD_ITALIC -> styleRange(s, e) { it.copy(bold = true, italic = true) }
                    }
                    is UnderlineSpan -> styleRange(s, e) { it.copy(underline = true) }
                    is StrikethroughSpan -> styleRange(s, e) { it.copy(strike = true) }
                    is TypefaceSpan -> if (span.family == "monospace") styleRange(s, e) { it.copy(code = true) }
                    is URLSpan -> span.url?.trim()?.takeIf { u ->
                        val lower = u.lowercase()
                        lower.startsWith("https://") || lower.startsWith("http://") || lower.startsWith("mailto:")
                    }?.let { url -> styleRange(s, e) { it.copy(link = url) } }
                }
            }
            // Convert BulletSpans into `• ` prefixes as our editor represents bulleted lists.
            val bullets = spanned.getSpans(0, spanned.length, BulletSpan::class.java)
                .map { spanned.getSpanStart(it) }
                .distinct()
                .sortedDescending()
            var out = RichText(raw, styles)
            for (pos in bullets) {
                val at = pos.coerceIn(0, out.text.length)
                if (!out.text.substring(at).startsWith("• ")) {
                    out = out.replace(at, at, "• ")
                    formatted = true
                }
            }
            val trimmed = trimTrailingNewlines(out)
            return if (formatted && trimmed.text.isNotEmpty()) trimmed else null
        }
    }
}

/** Compact chip shown right after a paste offering the other styles that would come out differently. */
@Composable
fun PasteChoiceChip(style: PasteStyle, styles: List<PasteStyle>, pick: (PasteStyle) -> Unit, dismiss: () -> Unit) {
    Row(
        Modifier.horizontalScroll(rememberScrollState()).padding(vertical = 4.dp),
        horizontalArrangement = Arrangement.spacedBy(6.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text("Pasted ${style.words}", fontSize = 12.sp, color = Theme.muted)
        for (other in styles) {
            if (other == style) continue
            Text(
                other.label,
                Modifier
                    .clip(RoundedCornerShape(8.dp))
                    .background(Theme.surface)
                    .border(1.dp, Theme.line, RoundedCornerShape(8.dp))
                    .clickable { pick(other) }
                    .padding(horizontal = 8.dp, vertical = 4.dp),
                fontSize = 12.sp,
                fontWeight = FontWeight.Medium,
                color = Theme.text,
            )
        }
        Icon(Icons.Outlined.Close, "Dismiss", Modifier.size(16.dp).clickable(onClick = dismiss), tint = Theme.muted)
    }
}

/** How copied entries go on the clipboard, matching Settings -> Writing -> Copy as and web's `clipboardChoice.ts`. */
enum class CopyStyle(val key: String, val label: String, val words: String) {
    rich("rich", "Rich text", "as rich text"),
    markdown("markdown", "Markdown", "as Markdown"),
    plain("plain", "Plain text", "as plain text");

    companion object {
        fun of(key: String) = entries.firstOrNull { it.key == key } ?: rich
        val chosen get() = of(Settings.copyStyle)
    }
}

/** Post-copy offer allowing the user to re-copy the same entry/entries in another format. */
data class CopyOffer(
    val id: Long = System.nanoTime(),
    val label: String,
    val count: Int,
    val style: CopyStyle,
    val markdown: String,
    val plain: String,
    val html: String,
)

/** Whether copying in rich/Markdown vs plain text produces distinct output (plain words alone need no switcher chip). */
internal fun hasCopyFormatChoice(markdown: String, plain: String): Boolean =
    markdown.trim() != plain.trim()

/** Writes formatted, Markdown, or plain text to the Android clipboard. */
internal fun writeEntryClip(context: Context, label: String, style: CopyStyle, markdown: String, plain: String, html: String) {
    val clip = when (style) {
        CopyStyle.plain -> ClipData.newPlainText(label, plain)
        CopyStyle.markdown -> ClipData.newPlainText(label, markdown)
        CopyStyle.rich -> ClipData.newHtmlText(label, markdown, html)
    }
    context.getSystemService(ClipboardManager::class.java)?.setPrimaryClip(clip)
}

/** Compact chip shown right after copying formatted entries offering the other two copy styles. */
@Composable
fun CopyChoiceChip(offer: CopyOffer, pick: (CopyStyle) -> Unit, dismiss: () -> Unit) {
    val prefix = if (offer.count > 1) "Copied ${offer.count}" else "Copied"
    Row(
        Modifier.horizontalScroll(rememberScrollState()).padding(horizontal = 14.dp, vertical = 9.dp),
        horizontalArrangement = Arrangement.spacedBy(6.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text("$prefix ${offer.style.words}", fontSize = 13.sp, color = Theme.muted)
        for (other in CopyStyle.entries) {
            if (other == offer.style) continue
            Text(
                other.label,
                Modifier
                    .clip(RoundedCornerShape(8.dp))
                    .background(Theme.surface)
                    .border(1.dp, Theme.line, RoundedCornerShape(8.dp))
                    .clickable { pick(other) }
                    .padding(horizontal = 8.dp, vertical = 4.dp),
                fontSize = 12.sp,
                fontWeight = FontWeight.Medium,
                color = Theme.text,
            )
        }
        Icon(Icons.Outlined.Close, "Dismiss", Modifier.size(16.dp).clickable(onClick = dismiss), tint = Theme.muted)
    }
}
