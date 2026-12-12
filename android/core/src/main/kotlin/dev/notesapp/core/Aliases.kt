package dev.notesapp.core

/** A member of a shared space formatted for `@mention` autocomplete and bubble highlighting. */
data class SpaceMemberItem(
    val id: String,
    val name: String,
    val handle: String,
    val anonymous: Boolean,
    val isYou: Boolean,
)

/**
 * Per-space aliases for anonymous members and clean `@Handle` mention tokens that never collide with
 * todo due dates (`@today`, `@tomorrow`, `@fri`, `@3pm`, `@daily`, etc.), matching the web's `aliases.ts`.
 */
object Aliases {
    const val MIN_ALIAS_LENGTH = 2
    const val MAX_ALIAS_LENGTH = 32

    private val RESERVED_HANDLES = setOf(
        "today", "tomorrow", "sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday",
        "sun", "mon", "tue", "wed", "thu", "fri", "sat",
        "daily", "weekdays", "weekly", "monthly", "yearly", "everyone", "all",
    )

    private val HANDLE_STRIP = Regex("[^\\p{L}\\p{N}_-]")
    private val WHITESPACE = Regex("\\s+")
    private val JOIN_PATH_RX = Regex("""/join/([A-Za-z0-9_-]{8,128})""")
    private val JOIN_RAW_RX = Regex("""^[A-Za-z0-9_-]{8,128}$""")

    /** Matches `@Handle` tokens preceded by start-of-string or whitespace/punctuation (never email addresses like a@b.com). */
    val MENTION_TOKEN = Regex("""(^|[\s(\[{"'“])@([\p{L}\p{N}_-]{2,32})""")

    /** Converts a display name or space alias into a compact single-word `@mention` handle (e.g. "Blue Otter" -> "BlueOtter"). */
    fun mentionHandle(name: String): String {
        val parts = name.trim()
            .split(WHITESPACE)
            .map { it.replace(HANDLE_STRIP, "") }
            .filter { it.isNotEmpty() }
        if (parts.isEmpty()) return ""
        return parts.joinToString("").take(MAX_ALIAS_LENGTH)
    }

    /** Whether `word` is a todo due/time/repeat keyword (`@today`, `@3pm`, `@weekly`, etc.). */
    fun isDueWord(word: String, today: String = "2026-01-01"): Boolean {
        val low = word.lowercase()
        if (low in RESERVED_HANDLES) return true
        if (EntryParser.parseDue(low, today) != null) return true
        if (TimeKey.parse(low) != null) return true
        if (repeatChoices.any { it.word == low }) return true
        return false
    }

    /** Validates and normalizes a user-chosen space alias; returns null if empty, too short, or a reserved due word. */
    fun normalizeAlias(raw: String): String? {
        val clean = raw.replace(WHITESPACE, " ").trim()
        if (clean.length < MIN_ALIAS_LENGTH || clean.length > MAX_ALIAS_LENGTH) return null
        val handle = mentionHandle(clean)
        if (handle.length < MIN_ALIAS_LENGTH) return null
        if (isDueWord(handle)) return null
        return clean
    }

    /** Extracts unique lowercased `@mention` handles from plain text, excluding todo due words. */
    fun extractMentionHandles(text: String, today: String = "2026-01-01"): List<String> {
        val found = LinkedHashSet<String>()
        for (m in MENTION_TOKEN.findAll(text)) {
            val word = m.groupValues[2]
            if (word.isEmpty() || isDueWord(word, today)) continue
            found.add(word.lowercase())
        }
        return found.toList()
    }

    /** Author stamped on entries written into `vault`: uses the space's pseudonymous alias when joined anonymously. */
    fun authorForVault(author: CardAuthor?, vault: Vault?): CardAuthor? {
        val alias = vault?.my_alias?.takeIf { it.isNotBlank() }
        val aliasId = vault?.my_alias_id?.takeIf { it.isNotBlank() }
        if (alias != null && aliasId != null) return CardAuthor(aliasId, alias, picture = null)
        return author
    }

    /** Extracts an invite token from either a full `/join/<token>` URL or a pasted raw token. */
    fun parseJoinToken(raw: String): String? {
        val trimmed = raw.trim()
        if (trimmed.isEmpty()) return null
        val fromPath = JOIN_PATH_RX.find(trimmed)?.groupValues?.get(1)
        if (fromPath != null) return fromPath
        return if (JOIN_RAW_RX.matches(trimmed)) trimmed else null
    }
}
