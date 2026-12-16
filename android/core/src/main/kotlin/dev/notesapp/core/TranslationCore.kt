package dev.notesapp.core

import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import java.util.Locale

/** Which translation engine produced an entry's translation. */
@Serializable
enum class TranslationEngine {
    server,
    device,
}

/** Human-readable label for the translation engine shown in entry popovers, menus, and previews. */
fun translationEngineLabel(via: TranslationEngine?, deviceLabel: String = "Android (on-device)"): String? =
    when (via) {
        TranslationEngine.server -> "Gemma 4"
        TranslationEngine.device -> deviceLabel
        null -> null
    }

/** Daily server translation quota snapshot returned by `/api/translate*`. */
@Serializable
data class TranslateUsage(
    val used: Int,
    val limit: Int,
    val day: String,
)

/** A durable translation row stored in D1 and synced across devices (`GET /api/translations`). */
@Serializable
data class SyncedTranslation(
    val cardId: String,
    val source: String,
    val from: String,
    val to: String,
    val pieces: List<String>,
    val updatedAt: Long,
)

/** Local cached entry translation persisted per account in SQLite (matching Web's `SavedTranslation`). */
@Serializable
data class SavedTranslation(
    val cardId: String,
    val source: String,
    val pieces: List<String>,
    val from: String,
    val to: String,
    val shown: Boolean = true,
    val auto: Boolean = false,
    val via: TranslationEngine? = null,
    val same: Boolean = false,
    val skipKey: String = "",
    val savedAt: Long = 0L,
)

/**
 * Translation generated at send time ("Translate on send") while preserving the sender's exact original text on the
 * card. Matches Web's `SentTranslation` JSON schema 1:1.
 */
@Serializable
data class SentTranslation(
    val from: String,
    val to: String,
    val pieces: List<String>,
    val source: String,
    val via: TranslationEngine? = null,
    val sig: String? = null,
) {
    val json: JsonObject
        get() {
            val fields = linkedMapOf<String, JsonElement>(
                "from" to j(from),
                "to" to j(to),
                "pieces" to jstrings(pieces),
                "source" to j(source),
            )
            via?.let { fields["via"] = j(it.name) }
            sig?.takeIf { it.isNotEmpty() }?.let { fields["sig"] = j(it) }
            return JsonObject(fields)
        }

    companion object {
        fun from(e: JsonElement?): SentTranslation? {
            val o = e as? JsonObject ?: return null
            val from = o["from"].str ?: return null
            val to = o["to"].str ?: return null
            val source = o["source"].str ?: return null
            val pieces = o["pieces"].arr?.mapNotNull { it.str } ?: return null
            if (pieces.isEmpty()) return null
            val via = when (o["via"].str) {
                "server" -> TranslationEngine.server
                "device" -> TranslationEngine.device
                else -> null
            }
            val sig = o["sig"].str?.takeIf { it.isNotEmpty() && it.length <= 128 }
            return SentTranslation(from = from, to = to, pieces = pieces, source = source, via = via, sig = sig)
        }
    }
}

data class TranslateLanguageOption(val code: String, val nativeLabel: String)

enum class TranslateDisplayMode { bilingual, replace }

/** Per-space translation preference synced across devices via `drafts` (`kind = "translate"`, `key = vaultId`). */
data class SpaceTranslateConfig(
    val enabled: Boolean = false,
    val to: String = TranslationCore.defaultTargetLanguage(),
    val mode: TranslateDisplayMode = TranslateDisplayMode.bilingual,
    val sendEnabled: Boolean = false,
    val sendTo: String = TranslationCore.SEND_LANG_AUTO,
)

data class InferredSendLanguage(
    val code: String,
    val inferred: Boolean,
    val source: String, // "reply" | "chat" | "fallback"
)

/** Resolved translation view state for a single text bubble or media caption. */
data class ResolvedBubbleTranslation(
    val sentTr: SentTranslation?,
    val matched: SavedTranslation?,
    val kept: SavedTranslation?,
    val done: SavedTranslation?,
    val bilingual: Boolean,
    val skippedByPref: Boolean,
    val skipAutoRequest: Boolean,
)

object TranslationCore {
    const val DRAFT_KIND = "translate"
    const val PREFS_KEY = "_prefs"
    const val SEND_LANG_AUTO = "auto"

    private val VALID_LANG = Regex("^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$")
    private val URL_RX = Regex("https?://\\S+|www\\.\\S+", RegexOption.IGNORE_CASE)
    private val HANDLE_RX = Regex("(^|\\s)[@#][\\p{L}\\p{N}_-]+")
    private val LETTER_RX = Regex("\\p{L}")
    private val WHITESPACE_RX = Regex("\\s+")

    private val KANA = Regex("[\\u3040-\\u309f\\u30a0-\\u30ff]")
    private val HANGUL = Regex("[\\uac00-\\ud7af\\u1100-\\u11ff\\u3130-\\u318f]")
    private val THAI = Regex("[\\u0e00-\\u0e7f]")
    private val ARABIC = Regex("[\\u0600-\\u06ff\\u0750-\\u077f]")
    private val DEVANAGARI = Regex("[\\u0900-\\u097f]")
    private val CYRILLIC = Regex("[\\u0400-\\u04ff]")
    private val UKRAINIAN = Regex("[іїєґІЇЄҐ]")
    private val HAN = Regex("[\\u4e00-\\u9fff]")
    private val VIETNAMESE = Regex("[ăâđêôơưĂÂĐÊÔƠƯắằẳẵặấầẩẫậếềểễệốồổỗộớờởỡợứừửữựẮẰẲẴẶẤẦẨẪẬẾỀỂỄỆỐỒỔỖỘỚỜỞỠỢỨỪỬỮỰ]")
    private val TRAD_HAN = Regex("[這為說會來時國點開關對樣問話過發經動體學機書見現實應當進還麼產邊無頭義與萬裡長東風車門間聽請謝歡愛樂]")
    private val SIMP_HAN = Regex("[这为说会来时国点开关对样问话过发经动体学机书见现实应当进还么产边无头义与万里长东风车门间听请谢欢爱乐]")

    /** Exact same 20 languages offered on Web (`src/ui/translate.ts`). */
    val LANGUAGES: List<TranslateLanguageOption> = listOf(
        TranslateLanguageOption("en", "English"),
        TranslateLanguageOption("zh-Hans", "简体中文"),
        TranslateLanguageOption("zh-Hant", "繁體中文"),
        TranslateLanguageOption("ja", "日本語"),
        TranslateLanguageOption("ko", "한국어"),
        TranslateLanguageOption("es", "Español"),
        TranslateLanguageOption("fr", "Français"),
        TranslateLanguageOption("de", "Deutsch"),
        TranslateLanguageOption("pt", "Português"),
        TranslateLanguageOption("ru", "Русский"),
        TranslateLanguageOption("it", "Italiano"),
        TranslateLanguageOption("ar", "العربية"),
        TranslateLanguageOption("hi", "हिन्दी"),
        TranslateLanguageOption("vi", "Tiếng Việt"),
        TranslateLanguageOption("th", "ไทย"),
        TranslateLanguageOption("id", "Bahasa Indonesia"),
        TranslateLanguageOption("tr", "Türkçe"),
        TranslateLanguageOption("nl", "Nederlands"),
        TranslateLanguageOption("pl", "Polski"),
        TranslateLanguageOption("uk", "Українська"),
    )

    fun deviceLanguage(locale: Locale = Locale.getDefault()): String {
        val lang = locale.language.lowercase(Locale.ROOT)
        if (lang == "zh") {
            val script = locale.script.lowercase(Locale.ROOT)
            val country = locale.country.uppercase(Locale.ROOT)
            if (script == "hant" || country in setOf("TW", "HK", "MO")) return "zh-Hant"
            return "zh"
        }
        return lang.ifEmpty { "en" }
    }

    fun defaultTargetLanguage(locale: Locale = Locale.getDefault()): String {
        val code = deviceLanguage(locale)
        return if (code == "zh") "zh-Hans" else code
    }

    fun defaultSendLanguage(incomingTo: String): String =
        if (sameLanguageCode(incomingTo, "en")) "zh-Hans" else "en"

    fun canonicalLang(code: String): String {
        val parts = code.trim().lowercase(Locale.ROOT).split('-')
        if (parts.firstOrNull() == "zh") {
            if (parts.any { it == "hant" || it == "tw" || it == "hk" || it == "mo" }) return "zh-hant"
            return "zh-hans"
        }
        return parts.firstOrNull().orEmpty()
    }

    fun normalizeTargetLanguage(code: String): String =
        when (val c = canonicalLang(code)) {
            "zh-hans" -> "zh-Hans"
            "zh-hant" -> "zh-Hant"
            else -> c
        }

    fun sameLanguageCode(a: String, b: String): Boolean {
        val al = a.trim().lowercase(Locale.ROOT)
        val bl = b.trim().lowercase(Locale.ROOT)
        val aBase = al.substringBefore('-')
        val bBase = bl.substringBefore('-')
        if (aBase == "zh" && bBase == "zh") {
            val aHant = al.startsWith("zh-tw") || al.startsWith("zh-hk") || al.startsWith("zh-mo") || al.startsWith("zh-hant")
            val aHans = al.startsWith("zh-cn") || al.startsWith("zh-sg") || al.startsWith("zh-hans")
            val bHant = bl.startsWith("zh-tw") || bl.startsWith("zh-hk") || bl.startsWith("zh-mo") || bl.startsWith("zh-hant")
            val bHans = bl.startsWith("zh-cn") || bl.startsWith("zh-sg") || bl.startsWith("zh-hans")
            if ((aHant && bHans) || (aHans && bHant)) return false
            return true
        }
        return aBase.isNotEmpty() && aBase == bBase
    }

    fun sameLanguageTag(a: String, b: String): Boolean {
        val ca = canonicalLang(a)
        return ca.isNotEmpty() && ca == canonicalLang(b)
    }

    fun matchesSkipLang(from: String?, skipLangs: Collection<String>): Boolean {
        if (from.isNullOrBlank() || from == "und" || skipLangs.isEmpty()) return false
        return skipLangs.any { sameLanguageTag(from, it) }
    }

    fun hasTranslatableText(pieces: Collection<String>): Boolean {
        val stripped = URL_RX.replace(pieces.joinToString(" "), " ").replace("•", " ").trim()
        return LETTER_RX.containsMatchIn(stripped)
    }

    fun languageName(code: String, inLocale: Locale = Locale.getDefault()): String {
        val loc = Locale.forLanguageTag(code)
        val display = loc.getDisplayName(inLocale).trim()
        return display.ifEmpty { code }
    }

    /**
     * Human-readable picker label: always leads with the language's name in the user's UI locale, appending the
     * native name when different (e.g. `Japanese · 日本語`, `Traditional Chinese · 繁體中文`, `English`).
     */
    fun languageOptionLabel(code: String, inLocale: Locale = Locale.getDefault()): String {
        val localized = languageName(code, inLocale)
        val native = LANGUAGES.firstOrNull { sameLanguageCode(it.code, code) }?.nativeLabel
            ?: Locale.forLanguageTag(code).getDisplayName(Locale.forLanguageTag(code)).trim()
        if (native.isEmpty() || native.equals(localized, ignoreCase = true)) return localized
        return "$localized · $native"
    }

    fun parseSpaceTranslate(raw: JsonElement?, locale: Locale = Locale.getDefault()): SpaceTranslateConfig {
        val def = SpaceTranslateConfig(to = defaultTargetLanguage(locale))
        val o = raw as? JsonObject ?: return def
        val enabled = o["enabled"].bool == true
        val to = o["to"].str?.takeIf { VALID_LANG.matches(it) } ?: def.to
        val mode = if (o["mode"].str == "replace") TranslateDisplayMode.replace else TranslateDisplayMode.bilingual
        val sendEnabled = o["sendEnabled"].bool == true
        val sendTo = o["sendTo"].str?.takeIf { it == SEND_LANG_AUTO || VALID_LANG.matches(it) } ?: SEND_LANG_AUTO
        return SpaceTranslateConfig(enabled = enabled, to = to, mode = mode, sendEnabled = sendEnabled, sendTo = sendTo)
    }

    fun encodeSpaceTranslate(config: SpaceTranslateConfig): JsonObject =
        jobj(
            "enabled" to j(config.enabled),
            "to" to j(config.to),
            "mode" to j(config.mode.name),
            "sendEnabled" to j(config.sendEnabled),
            "sendTo" to j(config.sendTo),
        )

    fun parseSkipLangsDraft(raw: JsonElement?): List<String> {
        val o = raw as? JsonObject ?: return emptyList()
        val arr = o["skipLangs"].arr ?: return emptyList()
        val out = mutableListOf<String>()
        val seen = HashSet<String>()
        for (item in arr) {
            val code = item.str ?: continue
            if (!VALID_LANG.matches(code)) continue
            val key = canonicalLang(code)
            if (key.isEmpty() || !seen.add(key)) continue
            out.add(code)
            if (out.size >= 30) break
        }
        return out
    }

    fun encodeSkipLangsDraft(skipLangs: Collection<String>): JsonObject? {
        val clean = parseSkipLangsDraft(jobj("skipLangs" to jstrings(skipLangs.toList())))
        return if (clean.isEmpty()) null else jobj("skipLangs" to jstrings(clean))
    }

    fun skipKeyOf(skipLangs: Collection<String>): String =
        skipLangs.map { canonicalLang(it) }.filter { it.isNotEmpty() }.distinct().sorted().joinToString(",")

    /**
     * Computes the exact `pieces` list Web & Server use for `card` so D1 `card_translations.source_text` hits
     * identically across Web, Android, and Apple.
     */
    fun extractCardTranslationPieces(card: Card, titleOf: Doc.TitleOf? = null): List<String>? {
        if (card.type == CardType.tag || card.deleted || card.archived || card.template || card.isService || card.sealed) return null
        if (card.type == CardType.note) {
            if (card.call != null) return null
            if (card.telegram?.coming != null) {
                val cap = MediaEntry.mediaCaption(card).trim()
                return if (cap.isNotEmpty() && hasTranslatableText(listOf(cap))) listOf("", cap) else null
            }
            if (card.isStack) {
                val masked = Doc.previewParts(card.content, titleOf, hidden = Doc.Hidden.mask)
                val own = card.title.trim()
                val lead = if (own.isEmpty()) leadLineOf(masked) else ""
                val title = own.ifEmpty { lead.ifEmpty { "Stack" } }
                val plain = if (lead.isNotEmpty()) withoutLeadLine(masked) else masked
                val pieces = buildList {
                    add(title)
                    for (p in plain) if (p is Doc.PreviewPart.Text) add(p.lines.joinToString("\n"))
                }
                return if (hasTranslatableText(pieces)) pieces else null
            }
            if (MediaEntry.isPureMedia(card)) {
                val caption = MediaEntry.mediaCaption(card)
                return if (caption.trim().isNotEmpty() && hasTranslatableText(listOf(caption))) listOf("", caption) else null
            }
            if (BigEmoji.bigEmojiOf(card) != null) return null
            val masked = Doc.previewParts(card.content, titleOf, hidden = Doc.Hidden.mask)
            val pieces = buildList {
                add(card.title.trim())
                for (p in masked) if (p is Doc.PreviewPart.Text) add(p.lines.joinToString("\n"))
            }
            return if (hasTranslatableText(pieces)) pieces else null
        }
        val masked = Doc.previewParts(card.content, titleOf, hidden = Doc.Hidden.mask)
        val pieces = buildList {
            add(card.displayTitle)
            for (p in masked) if (p is Doc.PreviewPart.Text) add(p.lines.joinToString("\n"))
        }
        return if (hasTranslatableText(pieces)) pieces else null
    }

    private fun leadLineOf(parts: List<Doc.PreviewPart>): String =
        (parts.firstOrNull() as? Doc.PreviewPart.Text)?.lines?.firstOrNull { it.isNotBlank() }?.trim().orEmpty()

    private fun withoutLeadLine(parts: List<Doc.PreviewPart>): List<Doc.PreviewPart> {
        val first = parts.firstOrNull() as? Doc.PreviewPart.Text ?: return parts
        val idx = first.lines.indexOfFirst { it.isNotBlank() }
        if (idx < 0) return parts
        val rest = first.lines.drop(idx + 1).dropWhile { it.isBlank() }
        return if (rest.isEmpty()) parts.drop(1) else listOf(Doc.PreviewPart.Text(rest)) + parts.drop(1)
    }

    fun translatedSnippet(pieces: Collection<String>, maxLen: Int = 140): String {
        val parts = pieces.map { WHITESPACE_RX.replace(it, " ").trim() }.filter { it.isNotEmpty() }
        if (parts.isEmpty()) return ""
        return parts.joinToString(" — ").take(maxLen)
    }

    fun validSentTranslation(raw: SentTranslation?, pieces: List<String>?, maxChars: Int = 8000): SentTranslation? {
        if (raw == null || pieces.isNullOrEmpty()) return null
        if (!VALID_LANG.matches(raw.to)) return null
        if (raw.from != "und" && !VALID_LANG.matches(raw.from)) return null
        if (raw.from != "und" && sameLanguageTag(raw.from, raw.to)) return null
        if (raw.pieces.size != pieces.size) return null
        val source = pieces.joinToString("\n")
        if (raw.source != source) return null
        if (raw.pieces.sumOf { it.length } > maxChars) return null
        if (!raw.pieces.indices.any { raw.pieces[it].trim() != pieces[it].trim() }) return null
        return raw
    }

    fun detectScriptLanguage(text: String): String? {
        val clean = HANDLE_RX.replace(URL_RX.replace(text, " "), " ").trim()
        if (clean.isEmpty()) return null
        if (KANA.containsMatchIn(clean)) return "ja"
        if (HANGUL.containsMatchIn(clean)) return "ko"
        if (THAI.findAll(clean).count() >= 2) return "th"
        if (ARABIC.findAll(clean).count() >= 2) return "ar"
        if (DEVANAGARI.findAll(clean).count() >= 2) return "hi"
        if (CYRILLIC.findAll(clean).count() >= 2) {
            return if (UKRAINIAN.containsMatchIn(clean)) "uk" else "ru"
        }
        if (HAN.containsMatchIn(clean)) {
            val trad = TRAD_HAN.findAll(clean).count()
            val simp = SIMP_HAN.findAll(clean).count()
            return if (trad > simp) "zh-Hant" else "zh-Hans"
        }
        if (VIETNAMESE.findAll(clean).count() >= 2) return "vi"
        return null
    }

    fun inferSendLanguage(
        cards: List<Card>,
        replyToId: String?,
        accountId: String,
        myAliasId: String?,
        readingTo: String,
        detectedFrom: (String) -> String?,
        fallback: String,
        titleOf: Doc.TitleOf? = null,
    ): InferredSendLanguage {
        fun cardLang(card: Card): String? {
            val cached = detectedFrom(card.id)
            if (!cached.isNullOrBlank() && cached != "und" && VALID_LANG.matches(cached)) return normalizeTargetLanguage(cached)
            val sentFrom = card.sentTranslation?.from
            if (!sentFrom.isNullOrBlank() && sentFrom != "und" && VALID_LANG.matches(sentFrom)) return normalizeTargetLanguage(sentFrom)
            val pieces = extractCardTranslationPieces(card, titleOf) ?: return null
            return detectScriptLanguage(pieces.joinToString(" "))
        }

        if (!replyToId.isNullOrBlank()) {
            val target = cards.firstOrNull { it.id == replyToId && !it.deleted && !it.isService }
            if (target != null) {
                val lang = cardLang(target)
                if (lang != null && !sameLanguageTag(lang, readingTo)) {
                    return InferredSendLanguage(lang, inferred = true, source = "reply")
                }
            }
        }

        val recent = cards
            .filter { it.type != CardType.tag && !it.deleted && !it.archived && !it.template && !it.isService }
            .sortedByDescending { it.createdAt }
            .take(25)

        fun scorePass(list: List<Card>): String? {
            val scores = LinkedHashMap<String, Double>()
            list.forEachIndexed { idx, c ->
                val lang = cardLang(c) ?: return@forEachIndexed
                if (sameLanguageTag(lang, readingTo)) return@forEachIndexed
                val weight = 1.0 + (list.size - idx) * 0.05
                scores[lang] = (scores[lang] ?: 0.0) + weight
            }
            return scores.maxByOrNull { it.value }?.key
        }

        fun isMine(authorId: String): Boolean = authorId == accountId || (!myAliasId.isNullOrBlank() && authorId == myAliasId)
        val others = recent.filter { it.author?.id?.let { id -> !isMine(id) } == true }
        scorePass(others)?.let { return InferredSendLanguage(it, inferred = true, source = "chat") }
        scorePass(recent)?.let { return InferredSendLanguage(it, inferred = true, source = "chat") }
        return InferredSendLanguage(fallback, inferred = false, source = "fallback")
    }

    /** Shared translation resolution for text bubbles and media captions, integrating `card.sentTranslation`. */
    fun resolveBubbleTranslation(
        sentTranslation: SentTranslation?,
        pieces: List<String>,
        translation: SavedTranslation?,
        autoOn: Boolean,
        targetTo: String?,
        mode: TranslateDisplayMode?,
        skipLangs: Collection<String>,
        mine: Boolean,
        allowSent: Boolean = true,
    ): ResolvedBubbleTranslation {
        val sourceKey = pieces.joinToString("\n")
        val sentTr = if (allowSent) validSentTranslation(sentTranslation, pieces) else null
        val sentMatchesTo = autoOn && sentTr != null && targetTo != null && sameLanguageCode(sentTr.to, targetTo)
        val sentMatchesFrom = autoOn && sentTr != null && targetTo != null && sentTr.from != "und" && sameLanguageCode(sentTr.from, targetTo)
        val sentManualToggle = if (sentTr != null && translation != null && !translation.auto && translation.source == sourceKey && sameLanguageCode(translation.to, sentTr.to)) {
            translation
        } else null
        val storeMatched = if (translation != null && !translation.same && translation.pieces.isNotEmpty() && translation.source == sourceKey && (targetTo == null || sameLanguageCode(translation.to, targetTo))) {
            translation
        } else null
        val sentFallback: SavedTranslation? = if (sentTr != null && storeMatched == null) {
            when {
                sentMatchesTo -> SavedTranslation(
                    cardId = "",
                    source = sentTr.source,
                    pieces = sentTr.pieces,
                    from = sentTr.from,
                    to = sentTr.to,
                    shown = sentManualToggle?.shown ?: true,
                    auto = true,
                    via = sentTr.via,
                )
                sentMatchesFrom && mine -> SavedTranslation(
                    cardId = "",
                    source = sentTr.source,
                    pieces = sentTr.pieces,
                    from = sentTr.from,
                    to = sentTr.to,
                    shown = sentManualToggle?.shown ?: (mode == TranslateDisplayMode.bilingual),
                    auto = false,
                    via = sentTr.via,
                )
                !autoOn -> SavedTranslation(
                    cardId = "",
                    source = sentTr.source,
                    pieces = sentTr.pieces,
                    from = sentTr.from,
                    to = sentTr.to,
                    shown = sentManualToggle?.shown ?: true,
                    auto = false,
                    via = sentTr.via,
                )
                else -> null
            }
        } else null
        val matched = storeMatched ?: sentFallback
        val usingSentTr = sentTr != null && (sentFallback != null || (storeMatched != null && sameLanguageCode(storeMatched.to, sentTr.to)))
        val skippedByPref = autoOn && matched?.auto == true && !sentMatchesTo && matchesSkipLang(matched.from, skipLangs)
        val kept = if (matched != null && !skippedByPref && (autoOn || !matched.auto || usingSentTr)) matched else null
        val done = if (kept?.shown == true) kept else null
        val bilingual = done != null && ((autoOn && (mode == TranslateDisplayMode.bilingual || (sentMatchesFrom && mine))) || (!autoOn && usingSentTr))
        val skipAutoRequest = matched != null || sentMatchesTo || sentMatchesFrom
        return ResolvedBubbleTranslation(sentTr, matched, kept, done, bilingual, skippedByPref, skipAutoRequest)
    }

    /** Replaces `PreviewPart.Text` runs with translated pieces (`pieces[0]` is title, `pieces[1..]` are text runs). */
    fun translatedParts(parts: List<Doc.PreviewPart>, pieces: List<String>): List<Doc.PreviewPart> {
        var next = 1
        return parts.map { p ->
            when (p) {
                is Doc.PreviewPart.Text -> {
                    val replaced = pieces.getOrNull(next++) ?: p.lines.joinToString("\n")
                    Doc.PreviewPart.Text(replaced.split("\n"))
                }
                is Doc.PreviewPart.Code -> p
            }
        }
    }

    /** Formats a card with `sentTranslation` for outgoing Telegram bridges (translated text + original quote). */
    fun telegramBilingualText(original: String, translated: String): String {
        val tr = translated.trim()
        val orig = original.trim()
        if (tr.isEmpty() || tr == orig) return orig
        return "$tr\n\n$orig"
    }
}
