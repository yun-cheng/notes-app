package dev.notesapp.core

import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import java.time.Instant
import java.time.LocalDate
import java.time.LocalDateTime
import java.time.LocalTime
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.util.Locale

@Serializable
data class EntryReminderItem(
    val id: String,
    val cardId: String,
    val vaultId: String,
    val userId: String,
    val remindAt: Long,
    val scope: String = "me",
    val title: String = "",
    val createdAt: Long = 0L,
    val updatedAt: Long = 0L,
)

@Serializable
data class ScheduledCardItem(
    val id: String,
    val vaultId: String,
    val userId: String,
    val sendAt: Long,
    val payload: String,
    val remind: Boolean = false,
    val remindScope: String = "me",
    val createdAt: Long = 0L,
    val updatedAt: Long = 0L,
)

@Serializable
data class EntryRemindersResponse(
    val reminders: List<EntryReminderItem> = emptyList(),
    val scheduled: List<ScheduledCardItem> = emptyList(),
    val serverNow: Long = 0L,
)

@Serializable
data class EntryReminderEnvelope(val reminder: EntryReminderItem)

@Serializable
data class ScheduledCardEnvelope(val scheduled: ScheduledCardItem)

@Serializable
data class SendScheduledNowResponse(val cardId: String)

@Serializable
data class DeliverDueResponse(val published: Int = 0, val reminded: Int = 0)

data class ReminderPreset(
    val id: String,
    val label: String,
    val hint: String,
    val at: Long,
)

data class VaultScheduleCounts(
    val reminders: Int = 0,
    val scheduled: Int = 0,
) {
    val total: Int get() = reminders + scheduled
}

/**
 * Pure domain helpers for Telegram-style Entry Reminders & Scheduled Messages, mirroring web `src/domain/entryReminders.ts`.
 */
object EntryReminders {
    private const val MINUTE = 60_000L
    private const val HOUR = 60 * MINUTE

    private val SENT_ONLY_KEYS = setOf(
        "archived",
        "template",
        "pinnedAt",
        "telegram",
        "reactions",
        "viewOnly",
        "feed",
        "sentTranslation",
        "editedAt",
        "position",
        "service",
        "stack",
        "call",
        "batch",
        "expiresAt",
        "viewOnce",
        "liveLocation",
    )

    private fun clockFormatter(locale: Locale) = DateTimeFormatter.ofPattern("h:mm a", locale)
    private fun shortDayFormatter(locale: Locale) = DateTimeFormatter.ofPattern("MMM d", locale)
    private fun yearDayFormatter(locale: Locale) = DateTimeFormatter.ofPattern("MMM d, yyyy", locale)
    private fun weekdayDayFormatter(locale: Locale) = DateTimeFormatter.ofPattern("EEE, MMM d", locale)

    private fun formatClock(at: Long, zone: ZoneId, locale: Locale): String =
        Instant.ofEpochMilli(at).atZone(zone).toLocalTime().format(clockFormatter(locale))

    /**
     * Quick reminder/schedule presets relative to `now`:
     * In 20 min, In 1 hour, In 3 hours, Tonight 8:00 PM (when >= 30m away), Tomorrow morning 9:00 AM, Next Monday 9:00 AM.
     */
    fun buildPresets(
        now: Long = System.currentTimeMillis(),
        zone: ZoneId = ZoneId.systemDefault(),
        locale: Locale = Locale.getDefault(),
    ): List<ReminderPreset> {
        val base = Instant.ofEpochMilli(now).atZone(zone)
        val presets = mutableListOf<ReminderPreset>()

        val in20 = ((now + 20 * MINUTE + MINUTE - 1) / MINUTE) * MINUTE
        presets.add(ReminderPreset("20m", "In 20 minutes", formatClock(in20, zone, locale), in20))

        val in1h = ((now + HOUR + MINUTE - 1) / MINUTE) * MINUTE
        presets.add(ReminderPreset("1h", "In 1 hour", formatClock(in1h, zone, locale), in1h))

        val in3h = ((now + 3 * HOUR + MINUTE - 1) / MINUTE) * MINUTE
        presets.add(ReminderPreset("3h", "In 3 hours", formatClock(in3h, zone, locale), in3h))

        val tonight = base.toLocalDate().atTime(20, 0).atZone(zone).toInstant().toEpochMilli()
        if (tonight - now >= 30 * MINUTE) {
            presets.add(ReminderPreset("tonight", "Tonight", formatClock(tonight, zone, locale), tonight))
        }

        val tomorrow = base.toLocalDate().plusDays(1).atTime(9, 0).atZone(zone).toInstant().toEpochMilli()
        presets.add(ReminderPreset("tomorrow", "Tomorrow morning", formatClock(tomorrow, zone, locale), tomorrow))

        // Java DayOfWeek: MONDAY=1 .. SUNDAY=7 -> days until next Monday (1..7)
        val daysToMon = ((8 - base.dayOfWeek.value) % 7).let { if (it == 0) 7 else it }
        if (daysToMon > 1) {
            val nextMonZoned = base.toLocalDate().plusDays(daysToMon.toLong()).atTime(9, 0).atZone(zone)
            val nextMon = nextMonZoned.toInstant().toEpochMilli()
            val dayLabel = nextMonZoned.format(weekdayDayFormatter(locale))
            presets.add(ReminderPreset("next-mon", "Next Monday", "$dayLabel, ${formatClock(nextMon, zone, locale)}", nextMon))
        }

        return presets
    }

    /** Human-readable scheduled time label ("Due now", "in 18m", "Today 5:30 PM", "Tomorrow 9:00 AM", "Dec 21, 9:00 AM"). */
    fun formatReminderTime(
        at: Long,
        now: Long = System.currentTimeMillis(),
        zone: ZoneId = ZoneId.systemDefault(),
        locale: Locale = Locale.getDefault(),
    ): String {
        val diff = at - now
        if (diff <= 0L) return "Due now"
        if (diff < HOUR) {
            val mins = maxOf(1L, Math.round(diff.toDouble() / MINUTE))
            if (mins < 60L) return "in ${mins}m"
        }
        val d = Instant.ofEpochMilli(at).atZone(zone).toLocalDate()
        val today = Instant.ofEpochMilli(now).atZone(zone).toLocalDate()
        val clock = formatClock(at, zone, locale)
        if (d == today) return "Today $clock"
        if (d == today.plusDays(1)) return "Tomorrow $clock"
        val day = if (d.year != today.year) d.format(yearDayFormatter(locale)) else d.format(shortDayFormatter(locale))
        return "$day, $clock"
    }

    /** Compact bubble meta badge ("Now", "20m", "5:30 PM", "Tomorrow 9:00 AM", "Dec 21"). */
    fun formatReminderBadge(
        at: Long,
        now: Long = System.currentTimeMillis(),
        zone: ZoneId = ZoneId.systemDefault(),
        locale: Locale = Locale.getDefault(),
    ): String {
        val diff = at - now
        if (diff <= 0L) return "Now"
        if (diff < HOUR) {
            val mins = maxOf(1L, Math.round(diff.toDouble() / MINUTE))
            if (mins < 60L) return "${mins}m"
        }
        val d = Instant.ofEpochMilli(at).atZone(zone).toLocalDate()
        val today = Instant.ofEpochMilli(now).atZone(zone).toLocalDate()
        val clock = formatClock(at, zone, locale)
        if (d == today) return clock
        if (d == today.plusDays(1)) return "Tomorrow $clock"
        return d.format(shortDayFormatter(locale))
    }

    /** Parses local `YYYY-MM-DD` and `HH:MM` strings into epoch ms, or null if invalid. */
    fun parseLocalDateTime(dateStr: String, timeStr: String, zone: ZoneId = ZoneId.systemDefault()): Long? {
        val dm = Regex("^(\\d{4})-(\\d{2})-(\\d{2})$").matchEntire(dateStr.trim()) ?: return null
        val tm = Regex("^(\\d{2}):(\\d{2})$").matchEntire(timeStr.trim()) ?: return null
        return try {
            val date = LocalDate.of(dm.groupValues[1].toInt(), dm.groupValues[2].toInt(), dm.groupValues[3].toInt())
            val time = LocalTime.of(tm.groupValues[1].toInt(), tm.groupValues[2].toInt())
            LocalDateTime.of(date, time).atZone(zone).toInstant().toEpochMilli()
        } catch (_: Exception) {
            null
        }
    }

    /** Whether this user can set a reminder for everyone in `vault`. */
    fun canRemindEveryone(vault: Vault?): Boolean =
        vault != null && (vault.members ?: 1) > 1 && !vault.isWithheld && vault.canPost

    /** Whether the current user can reschedule or delete `item`. */
    fun canEditReminder(item: EntryReminderItem, accountId: String, vault: Vault?, viewOnly: Boolean): Boolean =
        !viewOnly && (item.userId == accountId || (item.scope == "everyone" && canRemindEveryone(vault)))

    /**
     * Date range for filtering future scheduled entries: extends `this-month` and `this-year` past `today`
     * through the end of the current month/year so upcoming scheduled items in that period still match.
     */
    fun whenRangeForScheduled(whenVal: String, today: String): Pair<String, String> = when (whenVal) {
        "this-month" -> {
            val month = DateKey.monthKey(today)
            val nextMonth = DateKey.addMonths(month, 1)
            "$month-01" to DateKey.adding(-1, "$nextMonth-01")
        }
        "this-year" -> {
            val year = today.take(4)
            "$year-01-01" to "$year-12-31"
        }
        else -> Stream.whenRange(whenVal, today)
    }

    /** Converts a decoded `JsonObject` payload + scheduled metadata into a real `Card` for `BubbleView` & `Stream.matcher`. */
    fun scheduledToCard(item: ScheduledCardItem, payload: JsonObject?): Card? {
        if (payload == null) return null
        val type = payload["type"].str
        if (type == "tag") return null
        val stamped = JsonObject(payload + ("createdAt" to j(item.sendAt)))
        return Card(
            id = item.id,
            vaultId = item.vaultId,
            updatedAt = item.updatedAt,
            deleted = false,
            seq = 0L,
            payload = stamped,
            sealed = false,
        )
    }

    /**
     * Converts an already-sent `Card` into a clean `JsonObject` payload ready for `scheduled_cards`:
     * keeps content, title, pages, tags, color, location, replyTo, preview, media, and todo metadata,
     * while stripping sent-only fields (`archived`, `template`, `pinnedAt`, `telegram`, `reactions`,
     * `viewOnly`, `feed`, `sentTranslation`, `editedAt`, `position`, `service`, `stack`, `call`, `batch`).
     */
    fun cardToScheduledPayload(card: Card, sendAt: Long, author: CardAuthor? = null): JsonObject {
        val next = LinkedHashMap<String, JsonElement>()
        for ((k, v) in card.payload) {
            if (k !in SENT_ONLY_KEYS) next[k] = v
        }
        next["createdAt"] = j(sendAt)
        if (author != null) next["author"] = author.json
        return JsonObject(next)
    }

    /** Whether an existing sent entry can be turned into a future scheduled entry in its space. */
    fun canScheduleExistingCard(
        card: Card,
        vault: Vault?,
        lockedVaults: Set<String>,
        canManage: Boolean,
        viewOnly: Boolean,
    ): Boolean {
        if (viewOnly || !canManage || !card.isEntry || card.deleted || card.archived || card.template || card.viewOnce) return false
        if (card.isService || card.call != null || card.telegram?.coming != null) return false
        if (card.isStack) return false
        if (vault == null || vault.id in lockedVaults || vault.isWithheld) return false
        return vault.canPost
    }

    /** Extracts a 1-line preview for a scheduled payload (redacted when `e1:` ciphertext). */
    fun scheduledPayloadPreview(payload: String): String {
        if (VaultCrypto.isEncrypted(payload)) return "Encrypted scheduled message"
        return try {
            val obj = parseJson(payload).obj ?: return "Scheduled entry"
            val synth = Card("", "", 0L, false, 0L, obj)
            synth.displayTitle.ifBlank { "Scheduled entry" }
        } catch (_: Exception) {
            "Scheduled entry"
        }
    }

    /** Decodes a scheduled item into a real `Card`, returning null when locked or undecryptable. */
    fun decodeScheduledCard(keyring: Keyring, item: ScheduledCardItem, locked: Boolean): Card? {
        if (locked) return null
        val obj = try {
            keyring.decode(item.payload, item.id, item.vaultId)
        } catch (_: Exception) {
            null
        }
        return scheduledToCard(item, obj)
    }

    /** Seals a scheduled payload (stamping `createdAt = sendAt`) via `Keyring`. */
    fun encodeScheduledPayload(keyring: Keyring, payload: JsonObject, id: String, vaultId: String, sendAt: Long): String {
        val stamped = JsonObject(payload + ("createdAt" to j(sendAt)))
        return keyring.encode(stamped, id, vaultId)
    }

    /** Plain searchable text (title + body) for filtering a decoded scheduled card. */
    fun searchableText(card: Card): String {
        val body = Doc.plainText(card.content)
        return "${card.displayTitle} $body".lowercase(Locale.ROOT)
    }
}
