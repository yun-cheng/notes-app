package dev.notesapp.core

import kotlinx.serialization.Serializable
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.util.Locale

/** Recurring quiet hours in local time (HH:MM, 24-hour). `start > end` wraps across midnight (e.g. 22:00–08:00). */
@Serializable
data class QuietSchedule(
    val start: String,
    val end: String,
    /** Days of week (0 = Sunday .. 6 = Saturday). Null or empty means every day. */
    val days: List<Int>? = null,
) {
    fun isQuiet(nowMs: Long = System.currentTimeMillis(), zone: ZoneId = ZoneId.systemDefault()): Boolean {
        val s = minutesOf(start) ?: return false
        val e = minutesOf(end) ?: return false
        if (s == e) return false
        val zdt = Instant.ofEpochMilli(nowMs).atZone(zone)
        // DayOfWeek.value is 1 (Mon) .. 7 (Sun); convert to 0 (Sun) .. 6 (Sat).
        val weekday = zdt.dayOfWeek.value % 7
        val minutes = zdt.hour * 60 + zdt.minute
        val activeDays = days?.takeIf { it.isNotEmpty() }
        if (s < e) {
            if (activeDays != null && weekday !in activeDays) return false
            return minutes in s until e
        }
        if (minutes >= s) return activeDays == null || weekday in activeDays
        if (minutes < e) {
            val yesterday = (weekday + 6) % 7
            return activeDays == null || yesterday in activeDays
        }
        return false
    }

    companion object {
        private fun minutesOf(hhmm: String): Int? {
            val parts = hhmm.split(":").mapNotNull { it.toIntOrNull() }
            if (parts.size != 2 || parts[0] !in 0..23 || parts[1] !in 0..59) return null
            return parts[0] * 60 + parts[1]
        }
    }
}

/** One member's notification settings for a single vault. */
@Serializable
data class VaultNotify(
    /** 'all' (default), 'replies', or 'off'. */
    val mode: String? = null,
    /** Minimum seconds between notifications for this vault (0 = every message). */
    val throttleSeconds: Int? = null,
    /** Temporary silence until this UTC epoch millisecond timestamp. */
    val mutedUntil: Long? = null,
    /** Recurring quiet hours schedule. */
    val quiet: QuietSchedule? = null,
    /** Preferred IANA time zone for evaluating `quiet`. */
    val timeZone: String? = null,
) {
    val effectiveMode: String get() = mode ?: "all"
    fun effectiveMode(defaultMode: String = "all"): String = mode ?: defaultMode

    val isDefault: Boolean
        get() = mode == null && (throttleSeconds ?: 0) == 0 && (mutedUntil ?: 0L) == 0L && quiet == null

    fun normalized(defaultZone: ZoneId = ZoneId.systemDefault()): VaultNotify? {
        val cleanDays = quiet?.days?.filter { it in 0..6 }?.distinct()?.sorted()?.takeIf { it.isNotEmpty() && it.size < 7 }
        val cleanQuiet = quiet?.copy(days = cleanDays)
        val cleaned = VaultNotify(
            // Keep explicit "all" too: null means follow the account's `notify_default`.
            mode = mode?.takeIf { it == "all" || it == "replies" || it == "off" },
            throttleSeconds = throttleSeconds?.takeIf { it > 0 },
            mutedUntil = mutedUntil?.takeIf { it > 0L },
            quiet = cleanQuiet,
            timeZone = if (cleanQuiet != null) (timeZone ?: defaultZone.id) else null,
        )
        return if (cleaned.isDefault) null else cleaned
    }

    private fun resolvedZone(fallback: ZoneId): ZoneId =
        timeZone?.let { runCatching { ZoneId.of(it) }.getOrNull() } ?: fallback

    fun isMuted(nowMs: Long = System.currentTimeMillis(), fallbackZone: ZoneId = ZoneId.systemDefault(), defaultMode: String = "all"): Boolean {
        if (effectiveMode(defaultMode) == "off") return true
        if (mutedUntil != null && mutedUntil > nowMs) return true
        if (quiet != null && quiet.isQuiet(nowMs, resolvedZone(fallbackZone))) return true
        return false
    }

    fun shouldNotify(isReplyToMe: Boolean, lastNotifiedAt: Long?, nowMs: Long = System.currentTimeMillis(), fallbackZone: ZoneId = ZoneId.systemDefault(), defaultMode: String = "all"): Boolean {
        if (effectiveMode(defaultMode) == "replies" && !isReplyToMe) return false
        if (isMuted(nowMs, fallbackZone, defaultMode)) return false
        val throttle = throttleSeconds ?: 0
        if (throttle > 0 && lastNotifiedAt != null && nowMs - lastNotifiedAt < throttle * 1000L) return false
        return true
    }

    fun describe(nowMs: Long = System.currentTimeMillis(), fallbackZone: ZoneId = ZoneId.systemDefault(), defaultMode: String = "all"): String {
        val resolved = effectiveMode(defaultMode)
        if (resolved == "off") return "Off"
        if (mutedUntil != null && mutedUntil > nowMs) {
            val zdt = Instant.ofEpochMilli(mutedUntil).atZone(fallbackZone)
            val nowZdt = Instant.ofEpochMilli(nowMs).atZone(fallbackZone)
            val fmt = if (zdt.toLocalDate() == nowZdt.toLocalDate()) DateTimeFormatter.ofPattern("h:mm a", Locale.getDefault())
            else DateTimeFormatter.ofPattern("MMM d, h:mm a", Locale.getDefault())
            return "Muted until ${zdt.format(fmt)}"
        }
        val parts = mutableListOf(if (resolved == "replies") "Replies to me" else "All messages")
        val sec = throttleSeconds ?: 0
        if (sec > 0) {
            val span = when {
                sec >= 3600 -> "${sec / 3600}h"
                sec >= 60 -> "${sec / 60}m"
                else -> "${sec}s"
            }
            parts.add("every $span")
        }
        if (quiet != null) {
            val tz = resolvedZone(fallbackZone)
            parts.add(if (quiet.isQuiet(nowMs, tz)) "Quiet until ${quiet.end}" else "Quiet ${quiet.start}–${quiet.end}")
        }
        return parts.joinToString(" · ")
    }

    companion object {
        val THROTTLE_OPTIONS = listOf(
            0 to "Every message",
            30 to "At most every 30s",
            60 to "At most every 1 min",
            300 to "At most every 5 min",
            900 to "At most every 15 min",
            3600 to "At most every 1 hour",
        )
        val MUTE_DURATIONS = listOf(
            "15 min" to 15 * 60_000L,
            "1 hour" to 60 * 60_000L,
            "8 hours" to 8 * 60 * 60_000L,
            "24 hours" to 24 * 60 * 60_000L,
            "1 week" to 7 * 24 * 60 * 60_000L,
        )
    }
}
