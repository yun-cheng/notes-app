package dev.notesapp.core

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.text.BreakIterator
import java.util.zip.GZIPInputStream

/**
 * Messages of 1 to 3 emoji alone, drawn large without a bubble, matching `src/domain/bigEmoji.ts`.
 */
object BigEmoji {
    const val MOST = 3

    data class Match(val text: String, val count: Int)

    private val KEYCAP = Regex("""^[#*0-9]\uFE0F?\u20E3$""")

    private fun isEmojiCodePoint(cp: Int): Boolean =
        cp in 0x1F000..0x1FAFF ||
            cp in 0x2600..0x27BF ||
            cp in 0x2300..0x23FF ||
            cp in 0x2B00..0x2BFF ||
            cp == 0x203C || cp == 0x2049 ||
            cp == 0x2122 || cp == 0x2139 ||
            cp in 0x2194..0x2199 || cp in 0x21A9..0x21AA ||
            cp == 0x00A9 || cp == 0x00AE ||
            cp == 0x3030 || cp == 0x303D || cp == 0x3297 || cp == 0x3299

    private fun isEmojiPresentationByDefault(cp: Int): Boolean =
        cp in 0x1F300..0x1FAFF ||
            cp in 0x231A..0x231B ||
            cp in 0x23E9..0x23EC ||
            cp == 0x23F0 || cp == 0x23F3 ||
            cp in 0x25FD..0x25FE ||
            cp in 0x2614..0x2615 ||
            cp in 0x2648..0x2653 ||
            cp == 0x267F || cp == 0x2693 || cp == 0x26A1 ||
            cp in 0x26AA..0x26AB ||
            cp in 0x26BD..0x26BE ||
            cp in 0x26C4..0x26C5 ||
            cp == 0x26CE || cp == 0x26D4 || cp == 0x26EA ||
            cp in 0x26F2..0x26F3 || cp == 0x26F5 || cp == 0x26FA || cp == 0x26FD ||
            cp == 0x2705 || cp in 0x270A..0x270B || cp == 0x2728 || cp == 0x274C || cp == 0x274E ||
            cp in 0x2753..0x2755 || cp == 0x2757 || cp in 0x2795..0x2797 || cp == 0x27B0 || cp == 0x27BF ||
            cp in 0x2B1B..0x2B1C || cp == 0x2B50 || cp == 0x2B55 ||
            cp == 0x1F004 || cp == 0x1F0CF || cp == 0x1F18E || cp in 0x1F191..0x1F19A

    private fun isModifierOrPart(cp: Int): Boolean =
        cp == 0x200D || // ZWJ
            cp == 0xFE0F || // VS16
            cp == 0x20E3 || // Combining Enclosing Keycap
            cp in 0x1F3FB..0x1F3FF || // Skin tone modifiers
            cp in 0x1F1E6..0x1F1FF || // Regional indicators
            cp in 0xE0020..0xE007F // Tag characters (subdivision flags)

    /** Splits text into emoji-aware grapheme clusters (handling ZWJ, skin tones, flags, keycaps, and tag sequences). */
    fun graphemes(text: String): List<String> {
        if (text.isEmpty()) return emptyList()
        val cps = mutableListOf<Int>()
        var i = 0
        while (i < text.length) {
            val cp = text.codePointAt(i)
            cps.add(cp)
            i += Character.charCount(cp)
        }
        val out = mutableListOf<String>()
        var idx = 0
        while (idx < cps.size) {
            val sb = StringBuilder()
            val first = cps[idx++]
            sb.appendCodePoint(first)
            // Regional indicator pair (flag).
            if (first in 0x1F1E6..0x1F1FF && idx < cps.size && cps[idx] in 0x1F1E6..0x1F1FF) {
                sb.appendCodePoint(cps[idx++])
            } else {
                while (idx < cps.size) {
                    val next = cps[idx]
                    when {
                        next == 0xFE0F || next == 0xFE0E || next == 0x20E3 ||
                            next in 0x1F3FB..0x1F3FF || next in 0xE0020..0xE007F -> {
                            sb.appendCodePoint(cps[idx++])
                        }
                        next == 0x200D && idx + 1 < cps.size -> {
                            sb.appendCodePoint(cps[idx++]) // ZWJ
                            sb.appendCodePoint(cps[idx++]) // Joined emoji
                        }
                        else -> break
                    }
                }
            }
            out.add(sb.toString())
        }
        return out
    }

    fun isWholeEmoji(g: String): Boolean {
        if (g.isEmpty()) return false
        if (KEYCAP.matches(g)) return true
        val cps = mutableListOf<Int>()
        var i = 0
        while (i < g.length) {
            val cp = g.codePointAt(i)
            cps.add(cp)
            i += Character.charCount(cp)
        }
        // Regional indicator pair (flag).
        if (cps.size == 2 && cps.all { it in 0x1F1E6..0x1F1FF }) return true
        var drawn = false
        var hasEmoji = false
        for (cp in cps) {
            if (isEmojiCodePoint(cp)) hasEmoji = true
            if (isEmojiPresentationByDefault(cp) || cp == 0xFE0F || cp in 0x1F3FB..0x1F3FF || cp == 0x20E3) drawn = true
            if (!isEmojiCodePoint(cp) && !isModifierOrPart(cp)) return false
        }
        return drawn && hasEmoji
    }

    fun emojiOnlyCount(text: String): Int {
        val trimmed = text.trim()
        if (trimmed.isEmpty()) return 0
        var count = 0
        for (g in graphemes(trimmed)) {
            if (g.all { it.isWhitespace() }) continue
            if (!isWholeEmoji(g) || ++count > MOST) return 0
        }
        return count
    }

    fun bigEmojiOf(card: Card): Match? {
        if (card.type != CardType.note || card.isService || card.forwardedFrom != null || card.title.isNotBlank() || card.morePages.isNotEmpty()) return null
        val blocks = (card.content["content"].arr ?: return null).filterNot { b ->
            Doc.type(b) == "paragraph" && b["content"].arr.isNullOrEmpty()
        }
        if (blocks.size != 1 || Doc.type(blocks[0]) != "paragraph") return null
        val text = StringBuilder()
        for (node in blocks[0]["content"].arr ?: return null) {
            if (Doc.type(node) != "text" || !node["marks"].arr.isNullOrEmpty()) return null
            text.append(node["text"].str ?: "")
        }
        val count = emojiOnlyCount(text.toString())
        return if (count > 0) Match(text.toString().trim(), count) else null
    }
}

/**
 * Telegram `.tgs` animated sticker reader (gzipped Lottie JSON), with an uncompressed size cap to defend against
 * decompression bombs, matching `src/domain/stickerFile.ts`.
 */
object StickerFile {
    const val MIME = "application/x-tgsticker"
    const val MOST_BYTES = 4 * 1024 * 1024

    fun isGzip(bytes: ByteArray): Boolean = bytes.size >= 2 && bytes[0] == 0x1f.toByte() && bytes[1] == 0x8b.toByte()

    private fun unzipCapped(bytes: ByteArray, most: Int): ByteArray? {
        return runCatching {
            GZIPInputStream(ByteArrayInputStream(bytes)).use { gz ->
                val out = ByteArrayOutputStream()
                val buf = ByteArray(8192)
                var total = 0
                while (true) {
                    val n = gz.read(buf)
                    if (n < 0) break
                    total += n
                    if (total > most) return@runCatching null
                    out.write(buf, 0, n)
                }
                out.toByteArray()
            }
        }.getOrNull()
    }

    /** Returns validated Lottie JSON text, or null if invalid or larger than `most` bytes once decompressed. */
    fun readSticker(bytes: ByteArray, most: Int = MOST_BYTES): String? {
        val plain = if (isGzip(bytes)) unzipCapped(bytes, most) else if (bytes.size <= most) bytes else null
        plain ?: return null
        val text = plain.toString(Charsets.UTF_8)
        val obj = parseJson(text) as? JsonObject ?: return null
        val w = obj["w"].double?.takeIf { it.isFinite() && it > 0.0 } ?: return null
        val h = obj["h"].double?.takeIf { it.isFinite() && it > 0.0 } ?: return null
        val fr = obj["fr"].double?.takeIf { it.isFinite() } ?: return null
        val ip = obj["ip"].double?.takeIf { it.isFinite() } ?: return null
        val op = obj["op"].double?.takeIf { it.isFinite() && it > ip } ?: return null
        if (obj["layers"] !is JsonArray) return null
        // Touch validated fields so compiler knows they were verified.
        if (w <= 0 || h <= 0 || fr.isNaN() || op <= ip) return null
        return text
    }
}
