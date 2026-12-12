package dev.notesapp.core

import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.util.Locale

/** Online/last-seen status for a linked Telegram user chat. */
enum class TelegramOnlineStatus {
    online,
    offline,
    recently,
    within_week,
    within_month,
    long_time_ago,
    bot,
}

enum class TelegramTypingAction { typing, recording, uploading }

data class TelegramTypingEntry(
    val id: String,
    val name: String,
    val action: TelegramTypingAction,
    val until: Long,
)

/** Live presence, read receipts (`readOutboxMaxId`), and typing state for a linked Telegram chat. */
data class TelegramChatPresence(
    val peerId: Long = 0L,
    val readOutboxMaxId: Int = 0,
    val status: TelegramOnlineStatus? = null,
    val lastOnlineAt: Long? = null,
    val nextOfflineAt: Long? = null,
    val avatarUrl: String? = null,
    val typing: List<TelegramTypingEntry> = emptyList(),
) {
    fun isOnlineAt(now: Long = System.currentTimeMillis()): Boolean {
        if (status != TelegramOnlineStatus.online) return false
        val expires = nextOfflineAt ?: return true
        return expires > now
    }
}

/**
 * Pure formatting and helper logic for avatars, online/last-seen presence, read receipts, and typing indicators
 * (both native shared spaces and linked Telegram chats), matching the web's `spacePresence.ts` and `telegram/presence.ts`.
 */
object SpacePresence {
    private val LAST_SEEN_FMT = DateTimeFormatter.ofPattern("MMM d", Locale.US)

    /** Whether `src` is an image URL or inline data URL rather than a short emoji/icon string. */
    fun isImageAvatar(src: String?): Boolean =
        !src.isNullOrBlank() && (src.startsWith("http://") || src.startsWith("https://") || src.startsWith("data:image/"))

    /** Whether an entry's author belongs to the current user (supporting both real account ID and space-scoped anonymous alias ID). */
    fun isOwnAuthor(authorId: String?, accountId: String, vault: Vault? = null): Boolean {
        if (authorId.isNullOrBlank()) return false
        if (authorId == accountId) return true
        val aliasId = vault?.my_alias_id
        return !aliasId.isNullOrBlank() && authorId == aliasId
    }

    /** Human-friendly "Last seen …" string for a 1-on-1 chat header. */
    fun formatLastSeen(ts: Long?, now: Long = System.currentTimeMillis(), zone: ZoneId = ZoneId.systemDefault()): String {
        if (ts == null || ts <= 0L) return ""
        val diff = maxOf(0L, now - ts)
        if (diff < 60_000L) return "Last seen just now"
        if (diff < 3_600_000L) return "Last seen ${diff / 60_000L}m ago"
        if (diff < 86_400_000L) return "Last seen ${diff / 3_600_000L}h ago"
        val thenDate = Instant.ofEpochMilli(ts).atZone(zone).toLocalDate()
        val curDate = Instant.ofEpochMilli(now).atZone(zone).toLocalDate()
        if (thenDate == curDate.minusDays(1)) return "Last seen yesterday"
        return "Last seen ${thenDate.format(LAST_SEEN_FMT)}"
    }

    /** Non-self space members who have read up to or past `createdAt`. */
    fun seenByForEntry(createdAt: Long, members: List<SpaceMemberPresence>): List<SpaceMemberPresence> =
        members.filter { it.isYou != true && it.readAt != null && it.readAt >= createdAt }

    /** Formats the "Seen by …" label shown on read-receipt tooltips and message menus. */
    fun formatSeenBy(readers: List<SpaceMemberPresence>): String = when (readers.size) {
        0 -> ""
        1 -> "Seen by ${readers[0].name}"
        2 -> "Seen by ${readers[0].name} and ${readers[1].name}"
        else -> {
            val rest = readers.size - 2
            "Seen by ${readers[0].name}, ${readers[1].name} and $rest ${if (rest == 1) "other" else "others"}"
        }
    }

    /** Formats the live typing indicator bar above the composer. */
    fun formatTyping(typing: List<TypingMember>): String = when (typing.size) {
        0 -> ""
        1 -> "${typing[0].name} is typing…"
        2 -> "${typing[0].name} and ${typing[1].name} are typing…"
        else -> {
            val rest = typing.size - 2
            "${typing[0].name}, ${typing[1].name} and $rest ${if (rest == 1) "other" else "others"} are typing…"
        }
    }

    /** Header presence subtitle + whether to tint green (online), for a shared space. */
    fun headerPresence(vault: Vault?, presence: SpacePresenceResponse?, now: Long = System.currentTimeMillis()): Pair<String, Boolean> {
        val total = vault?.members ?: 1
        if (vault == null || total <= 1) return "" to false
        val others = presence?.members?.filter { it.isYou != true }.orEmpty()
        if (total == 2 && others.size == 1) {
            val peer = others[0]
            if (peer.online == true) return "Online" to true
            val last = formatLastSeen(peer.lastSeenAt, now)
            if (last.isNotEmpty()) return last to false
        }
        val onlineCount = others.count { it.online == true }
        if (onlineCount > 0) return "$onlineCount online · $total members" to true
        return "$total members" to false
    }

    /** Header presence subtitle + online boolean for a linked Telegram 1-on-1 chat. */
    fun telegramPresenceLabel(presence: TelegramChatPresence?, now: Long = System.currentTimeMillis()): Pair<String, Boolean> {
        if (presence == null) return "" to false
        if (presence.isOnlineAt(now)) return "Online" to true
        val status = presence.status ?: return "" to false
        return when (status) {
            TelegramOnlineStatus.online -> {
                // Expired online status falls back to last seen if known.
                val last = formatLastSeen(presence.lastOnlineAt ?: presence.nextOfflineAt, now)
                (last.ifEmpty { "Last seen recently" }) to false
            }
            TelegramOnlineStatus.offline -> formatLastSeen(presence.lastOnlineAt, now) to false
            TelegramOnlineStatus.recently -> "Last seen recently" to false
            TelegramOnlineStatus.within_week -> "Last seen within a week" to false
            TelegramOnlineStatus.within_month -> "Last seen within a month" to false
            TelegramOnlineStatus.long_time_ago -> "Last seen a long time ago" to false
            TelegramOnlineStatus.bot -> "bot" to false
        }
    }

    /** Formats active Telegram typing/recording/uploading entries for the bar above the composer. */
    fun formatTelegramTyping(typing: List<TelegramTypingEntry>, now: Long = System.currentTimeMillis()): String {
        val active = typing.filter { it.until > now }
        if (active.isEmpty()) return ""
        if (active.size == 1) {
            val verb = when (active[0].action) {
                TelegramTypingAction.recording -> "is recording…"
                TelegramTypingAction.uploading -> "is sending media…"
                TelegramTypingAction.typing -> "is typing…"
            }
            return "${active[0].name} $verb"
        }
        if (active.size == 2) return "${active[0].name} and ${active[1].name} are typing…"
        val rest = active.size - 2
        return "${active[0].name}, ${active[1].name} and $rest ${if (rest == 1) "other" else "others"} are typing…"
    }

    /** Parses a TL `UserStatus` object into `(status, lastOnlineAtMs, nextOfflineAtMs)`. */
    fun parseTelegramUserStatus(statusObj: TlObject?, isBot: Boolean = false): Triple<TelegramOnlineStatus?, Long?, Long?> {
        if (isBot) return Triple(TelegramOnlineStatus.bot, null, null)
        return when (statusObj?.name) {
            "userStatusOnline" -> {
                val expiresMs = statusObj.int("expires")?.toLong()?.times(1000L)
                Triple(TelegramOnlineStatus.online, null, expiresMs)
            }
            "userStatusOffline" -> {
                val wasMs = statusObj.int("was_online")?.toLong()?.times(1000L)
                Triple(TelegramOnlineStatus.offline, wasMs, null)
            }
            "userStatusRecently" -> Triple(TelegramOnlineStatus.recently, null, null)
            "userStatusLastWeek" -> Triple(TelegramOnlineStatus.within_week, null, null)
            "userStatusLastMonth" -> Triple(TelegramOnlineStatus.within_month, null, null)
            "userStatusEmpty" -> Triple(TelegramOnlineStatus.long_time_ago, null, null)
            else -> Triple(null, null, null)
        }
    }
}
