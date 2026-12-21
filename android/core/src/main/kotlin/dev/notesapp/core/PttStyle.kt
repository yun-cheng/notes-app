package dev.notesapp.core

import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject

/**
 * PTT BBS ANSI SGR style attributes (`fg`, `bg`, `hl`), matching Web's `src/domain/pttStyle.ts` and `styles.css`.
 */
data class PttStyleAttrs(
    val fg: String? = null,
    val bg: String? = null,
    val hl: Boolean = false,
) {
    val json: JsonObject
        get() {
            val fields = mutableMapOf<String, JsonElement>()
            fg?.let { fields["fg"] = j(it) }
            bg?.let { fields["bg"] = j(it) }
            if (hl) fields["hl"] = j(true)
            return JsonObject(fields)
        }
}

/** A styled run produced by parsing raw ANSI SGR text. */
data class PttAnsiRun(val text: String, val style: PttStyleAttrs?)

/**
 * Resolved ARGB colors (0xAARRGGBB) for rendering a `PttStyleAttrs` run in light or dark theme,
 * matching `styles.css` L10170-10248.
 * `fgArgb == null` means use the default theme text color; `isDimChip` means pure `f0` (PTT 關燈/低調)
 * which uses theme muted text over theme sunken background.
 */
data class ResolvedPttColors(
    val fgArgb: Long?,
    val bgArgb: Long?,
    val fontWeight: Int,
    val isDimChip: Boolean = false,
    val isBareHighlight: Boolean = false,
)

object PttStyle {
    private val FG_ALLOW = setOf("f0", "f1", "f2", "f3", "f4", "f5", "f6", "f7")
    private val BG_ALLOW = setOf("b0", "b1", "b2", "b3", "b4", "b5", "b6", "b7")
    private val NON_SGR_CSI_RE = Regex("\u001b\\[[0-9;?]*[A-Za-ln-z]")
    private val TRAILING_ESC_RE = Regex("\u001b(?:\\[[0-9;?]*)?$")
    private val SGR_RE = Regex("\u001b\\[([0-9;]*)m")

    /**
     * Validates and normalizes PTT ANSI style attributes.
     * Drops `f7` (PTT default white text) unless paired with a dark background (`b0`..`b6`).
     * Returns `null` when no effective styling remains.
     */
    fun sanitize(fg: String? = null, bg: String? = null, hl: Boolean = false): PttStyleAttrs? {
        val cleanBg = bg?.trim()?.lowercase()?.takeIf { it in BG_ALLOW }
        val rawFg = fg?.trim()?.lowercase()?.takeIf { it in FG_ALLOW }
        val cleanFg = if (rawFg == "f7" && (cleanBg == null || cleanBg == "b7")) null else rawFg
        if (cleanFg == null && cleanBg == null && !hl) return null
        return PttStyleAttrs(fg = cleanFg, bg = cleanBg, hl = hl)
    }

    /** Merges inherited parent and child PTT span styles, then sanitizes. */
    fun merge(parent: PttStyleAttrs?, child: PttStyleAttrs?): PttStyleAttrs? {
        if (parent == null && child == null) return null
        return sanitize(
            fg = child?.fg ?: parent?.fg,
            bg = child?.bg ?: parent?.bg,
            hl = (child?.hl == true) || (parent?.hl == true),
        )
    }

    /** Parses PTT HTML/CSS span classes such as `"f3 b4 hl"` or `"ptt-f3 ptt-b4 ptt-hl"`. */
    fun parseSpanClasses(raw: String?): PttStyleAttrs? {
        if (raw.isNullOrBlank()) return null
        var fg: String? = null
        var bg: String? = null
        var hl = false
        for (tok in raw.trim().split(Regex("\\s+"))) {
            val clean = tok.lowercase().removePrefix("ptt-")
            when {
                clean in FG_ALLOW -> fg = clean
                clean in BG_ALLOW -> bg = clean
                clean == "hl" -> hl = true
            }
        }
        return sanitize(fg, bg, hl)
    }

    /** Reads a TipTap `pttStyle` mark from a mark JSON object. */
    fun fromMark(mark: JsonElement?): PttStyleAttrs? {
        if (mark == null || mark["type"].str != "pttStyle") return null
        val attrs = mark["attrs"]
        return sanitize(
            fg = attrs["fg"].str,
            bg = attrs["bg"].str,
            hl = attrs["hl"].bool == true,
        )
    }

    /** Extracts the `pttStyle` mark from a TipTap text node's `marks` array, if present. */
    fun fromTextNode(node: JsonElement?): PttStyleAttrs? {
        val marks = node["marks"].arr ?: return null
        for (m in marks) {
            if (m["type"].str == "pttStyle") return fromMark(m)
        }
        return null
    }

    /**
     * Parses raw text containing ANSI SGR escape sequences (`\x1b[...m`) into coalesced styled runs,
     * matching Web's `parsePttAnsiText`.
     */
    fun parseAnsiText(raw: String): List<PttAnsiRun> {
        if (raw.isEmpty()) return emptyList()
        val normalized = raw
            .replace("\r\n", "\n")
            .replace("\r", "\n")
            .replace(NON_SGR_CSI_RE, "")
            .replace(TRAILING_ESC_RE, "")

        val runs = mutableListOf<PttAnsiRun>()
        var fg: String? = null
        var bg: String? = null
        var hl = false

        fun pushText(segment: String) {
            if (segment.isEmpty()) return
            val style = sanitize(fg, bg, hl)
            val prev = runs.lastOrNull()
            if (prev != null && prev.style == style) {
                runs[runs.lastIndex] = prev.copy(text = prev.text + segment)
            } else {
                runs.add(PttAnsiRun(segment, style))
            }
        }

        var cursor = 0
        for (m in SGR_RE.findAll(normalized)) {
            if (m.range.first > cursor) {
                pushText(normalized.substring(cursor, m.range.first))
            }
            val paramStr = m.groupValues[1]
            val codes = if (paramStr.isEmpty()) listOf(0) else paramStr.split(';').map { it.toIntOrNull() ?: 0 }
            var idx = 0
            while (idx < codes.size) {
                val code = codes[idx]
                when {
                    code == 0 -> {
                        fg = null
                        bg = null
                        hl = false
                    }
                    code == 38 || code == 48 -> {
                        val mode = codes.getOrNull(idx + 1)
                        idx += when (mode) {
                            5 -> 2
                            2 -> 4
                            else -> 0
                        }
                    }
                    code == 1 -> hl = true
                    code == 22 -> hl = false
                    code in 30..37 -> fg = "f${code - 30}"
                    code == 39 -> fg = null
                    code in 40..47 -> bg = "b${code - 40}"
                    code == 49 -> bg = null
                    code in 90..97 -> {
                        fg = "f${code - 90}"
                        hl = true
                    }
                    code in 100..107 -> bg = "b${code - 100}"
                }
                idx++
            }
            cursor = m.range.last + 1
        }
        if (cursor < normalized.length) {
            pushText(normalized.substring(cursor))
        }
        return runs
    }

    /**
     * Resolves exact foreground/background ARGB colors and font weight for light or dark theme,
     * matching Web `styles.css` L10170-10248.
     */
    fun resolveColors(attrs: PttStyleAttrs, dark: Boolean): ResolvedPttColors {
        val fg = attrs.fg
        val bg = attrs.bg
        val hl = attrs.hl

        // Background present
        if (bg != null) {
            val bgArgb = when (bg) {
                "b0" -> 0xFF18181BL
                "b1" -> 0xFF991B1BL
                "b2" -> 0xFF166534L
                "b3" -> 0xFF854D0EL
                "b4" -> 0xFF1E40AFL
                "b5" -> 0xFF7E22CEL
                "b6" -> 0xFF155E75L
                "b7" -> if (dark) 0xFFE4E4E7L else 0xFFE5E2D9L
                else -> null
            }
            val fgArgb = if (bg == "b7") {
                when (fg) {
                    "f0" -> 0xFF111827L
                    "f1" -> 0xFFB91C1CL
                    "f2" -> 0xFF15803DL
                    "f3" -> 0xFF9A5B08L
                    "f4" -> 0xFF1D4ED8L
                    "f5" -> 0xFF86198FL
                    "f6" -> 0xFF0E7490L
                    else -> 0xFF18181BL
                }
            } else {
                when (fg) {
                    "f0" -> 0xFFE4E4E7L
                    "f1" -> 0xFFFCA5A5L
                    "f2" -> 0xFF86EFACL
                    "f3" -> 0xFFFDE047L
                    "f4" -> 0xFF93C5FDL
                    "f5" -> 0xFFF0ABFCL
                    "f6" -> 0xFF67E8F9L
                    "f7" -> 0xFFFFFFFFL
                    else -> when (bg) {
                        "b0" -> 0xFFF4F4F5L
                        "b1" -> 0xFFFEF2F2L
                        "b2" -> 0xFFF0FDF4L
                        "b3" -> 0xFFFEFCE8L
                        "b4" -> 0xFFEFF6FFL
                        "b5" -> 0xFFFAF5FFL
                        "b6" -> 0xFFECFEFFL
                        else -> 0xFFF4F4F5L
                    }
                }
            }
            return ResolvedPttColors(
                fgArgb = fgArgb,
                bgArgb = bgArgb,
                fontWeight = if (hl) 600 else 400,
            )
        }

        // No background
        if (fg == null && hl) {
            return ResolvedPttColors(fgArgb = null, bgArgb = null, fontWeight = 700, isBareHighlight = true)
        }
        if (fg == "f0") {
            return if (hl) {
                ResolvedPttColors(
                    fgArgb = if (dark) 0xFFA1A7B3L else 0xFF525866L,
                    bgArgb = null,
                    fontWeight = 500,
                )
            } else {
                ResolvedPttColors(fgArgb = null, bgArgb = null, fontWeight = 400, isDimChip = true)
            }
        }
        val fgArgb = when (fg) {
            "f1" -> if (hl) (if (dark) 0xFFFF6B6BL else 0xFFDC2626L) else (if (dark) 0xFFF87171L else 0xFFB91C1CL)
            "f2" -> if (hl) (if (dark) 0xFF6EE7B7L else 0xFF14532DL) else (if (dark) 0xFF4ADE80L else 0xFF15803DL)
            "f3" -> if (hl) (if (dark) 0xFFFDE047L else 0xFFB45309L) else (if (dark) 0xFFEAB308L else 0xFF9A5B08L)
            "f4" -> if (hl) (if (dark) 0xFF93C5FDL else 0xFF2563EBL) else (if (dark) 0xFF60A5FAL else 0xFF1D4ED8L)
            "f5" -> if (hl) (if (dark) 0xFFF0ABFCL else 0xFFA21CAFL) else (if (dark) 0xFFE879F9L else 0xFF86198FL)
            "f6" -> if (hl) (if (dark) 0xFF67E8F9L else 0xFF155E75L) else (if (dark) 0xFF22D3EEL else 0xFF0E7490L)
            "f7" -> if (hl) 0xFFFFFFFFL else 0xFFF8FAFCL
            else -> null
        }
        return ResolvedPttColors(
            fgArgb = fgArgb,
            bgArgb = null,
            fontWeight = if (hl) 600 else 400,
        )
    }
}
