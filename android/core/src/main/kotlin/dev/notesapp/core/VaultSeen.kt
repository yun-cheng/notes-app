package dev.notesapp.core

import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

/**
 * Per-space read watermarks (`at` and `feedAt`, ms) plus optional manual `unread` flag, synced privately across the user's own
 * devices via Drafts (`kind = "seen"`), matching the web app's `vaultSeen.ts`.
 */
data class SeenEntry(
    /** When the newest entry seen was written. */
    val at: Long = 0L,
    val unread: Boolean = false,
    /**
     * When the newest feed post seen reached the space (`importedAt`), 0 for none. Apart from `at`, as posts don't arrive
     * in the order they were published: one from this morning fetched after a visit at noon is new, though older than what
     * was seen then.
     */
    val feedAt: Long = 0L,
) {
    val json: JsonObject
        get() = JsonObject(
            buildMap {
                put("at", j(at))
                if (feedAt > 0L) put("feedAt", j(feedAt))
                if (unread) put("unread", j(true))
            },
        )

    companion object {
        fun parse(raw: JsonElement?): SeenEntry? {
            if (raw == null || raw.isNull) return null
            if (raw is JsonPrimitive) {
                val n = raw.long ?: return null
                return if (n >= 0L) SeenEntry(at = n) else null
            }
            val obj = raw as? JsonObject ?: return null
            val at = obj["at"].long?.takeIf { it >= 0L } ?: 0L
            val unread = obj["unread"].bool == true
            return SeenEntry(at = at, unread = unread, feedAt = obj["feedAt"].long?.takeIf { it > 0L } ?: 0L)
        }
    }
}

/** The newest a space holds. */
data class Newest(
    /** When its newest entry was written or, a feed post, published. */
    val at: Long = 0L,
    /** When its newest feed post reached the space. */
    val feedAt: Long = 0L,
    /** When its newest entry that isn't a feed post was written. */
    val writtenAt: Long = 0L,
)

/**
 * Works out what the open space marks as seen. Messages are read as they come in while it's open, as in a chat. Feed
 * posts aren't: a feed left open on one screen would keep marking hundreds as seen on every device. They count from the
 * last visit, which is opening the space, clicking it again or refreshing it, and what the sync that comes with it brings
 * in. Mirrors the web's journal.
 */
data class SpaceVisit(
    val vaultId: String = "",
    private val writtenAt: Long = 0L,
    private val refreshes: Int = 0,
    private val visitedAt: Long = 0L,
) {
    /** The visit as it now is, and what to mark as seen, or null for nothing. */
    data class Step(val visit: SpaceVisit, val seen: Newest?)

    /** `counts` is whether the space has an unread badge at all. */
    fun update(vaultId: String, newest: Newest, counts: Boolean, markedUnread: Boolean, refreshes: Int, revisitedAt: Long, now: Long): Step {
        val visited = this.vaultId != vaultId || this.refreshes != refreshes
        val next = SpaceVisit(vaultId, newest.writtenAt, refreshes, if (visited) now else maxOf(visitedAt, revisitedAt))
        val seen = when {
            visited -> if ((counts && newest.at > 0L) || markedUnread) (if (newest.at > 0L) newest else Newest(at = now)) else null
            // Marked unread by hand while it's open, it stays so until it's opened again.
            !counts || markedUnread -> null
            now - next.visitedAt < SETTLES_MS -> newest
            newest.writtenAt > writtenAt -> Newest(at = newest.writtenAt)
            else -> null
        }
        return Step(next, seen)
    }

    companion object {
        /**
         * How long after a visit what arrives still belongs to it: opening the app shows this device's copy first, and the
         * sync brings the rest a moment later.
         */
        const val SETTLES_MS = 15_000L
    }
}

/** First unread message in a stream and total unread count above which the "N unread messages" divider sits. */
data class UnreadDivider(val beforeId: String, val count: Int) {
    val label: String get() = if (count == 1) "1 unread message" else "$count unread messages"
}

object VaultSeen {
    /**
     * Advances a space's watermarks to at least `at` and `feedAt` and clears any manual unread flag. Null when nothing
     * changes.
     */
    fun markSeen(local: SeenEntry?, at: Long, feedAt: Long = 0L): SeenEntry? =
        SeenEntry(at = maxOf(local?.at ?: 0L, at), feedAt = maxOf(local?.feedAt ?: 0L, feedAt)).takeIf { it != local }

    /** Marks a space unread by hand, keeping how far it was seen. Null when it already is. */
    fun markUnread(local: SeenEntry?): SeenEntry? =
        if (local?.unread == true) null else (local ?: SeenEntry()).copy(unread = true)

    /** Whether an entry came after what `seen` covers: a feed post by when it reached the space, the rest by when they were written. */
    fun isNewSince(card: Card, feed: CardFeedSource?, seen: SeenEntry?): Boolean {
        val importedAt = feed?.importedAt ?: return card.createdAt > (seen?.at ?: 0L)
        return importedAt > (seen?.feedAt ?: 0L)
    }

    /** What seeing everything `vaultId` holds now marks as seen. While locked, an encrypted space knows only when its entries changed. */
    fun newestIn(index: CardIndex, sharedInto: SharedInto, vaultId: String, encrypted: Boolean = false): Newest =
        newestOf(index.live.asSequence().filter { it.isEntry && (it.vaultId == vaultId || vaultId in sharedInto[it.id].orEmpty()) }, encrypted)

    fun newestOf(cards: Sequence<Card>, encrypted: Boolean = false): Newest {
        var at = 0L
        var feedAt = 0L
        var writtenAt = 0L
        for (card in cards) {
            val cardAt = if (encrypted) maxOf(card.createdAt, card.updatedAt) else card.createdAt
            at = maxOf(at, cardAt)
            if (card.payload["feed"] == null) writtenAt = maxOf(writtenAt, cardAt)
            feedAt = maxOf(feedAt, card.feedImportedAt ?: 0L)
        }
        return Newest(at, feedAt, writtenAt)
    }

    /**
     * Merges a remote `seen` watermark from another device (newer timestamp or explicit manual unread toggle wins).
     * Returns the merged entry when local state should change, or null when no update is needed.
     */
    fun mergeRemote(local: SeenEntry?, remote: SeenEntry): SeenEntry? {
        val localFeedAt = local?.feedAt ?: 0L
        val feedAt = maxOf(localFeedAt, remote.feedAt)
        if (local != null && remote.at < local.at && feedAt == localFeedAt && !remote.unread) return null
        val merged = SeenEntry(at = maxOf(local?.at ?: 0L, remote.at), unread = remote.unread, feedAt = feedAt)
        return if (merged == local) null else merged
    }

    /**
     * Counts entries other members wrote in each shared or visited Telegram chat space after its last-seen timestamp,
     * and feed posts that reached a visited feed since (without those already read, muted or sensitive), plus any visible (non-withheld, non-locked-hidden) space manually marked as unread (showing at least 1). Spaces with 0 are omitted.
     */
    fun unreadBySpace(
        index: CardIndex,
        sharedInto: SharedInto,
        vaults: List<Vault>,
        locked: Set<String>,
        accountId: String,
        seen: Map<String, SeenEntry>,
        readFeedIds: Set<String> = emptySet(),
    ): Map<String, Int> {
        val sharedIds = HashSet<String>()
        val telegramIds = HashSet<String>()
        val feedEligibleIds = HashSet<String>()
        val eligibleIds = HashSet<String>()
        val lockedEligibleIds = HashSet<String>()
        val ownAliasByVault = HashMap<String, String>()
        for (v in vaults) {
            if (v.isWithheld || v.isArchived) continue
            // Hidden spaces that are locked must never inflate app-wide unread totals or badges.
            if (v.hidden && v.id in locked) continue
            // Always keep the space eligible for explicit manual "Mark as unread", even in Calm Mode.
            eligibleIds.add(v.id)
            if (v.chat?.feed?.calmMode == true) continue
            v.my_alias_id?.takeIf { it.isNotEmpty() }?.let { ownAliasByVault[v.id] = it }
            if (v.id in locked) {
                if ((v.members ?: 1) > 1 || (v.isChatSpace && !v.isSavedMessages && (seen[v.id]?.at ?: 0L) > 0L)) {
                    lockedEligibleIds.add(v.id)
                }
                continue
            }
            if ((v.members ?: 1) > 1) {
                sharedIds.add(v.id)
            } else if (v.isChatSpace && !v.isSavedMessages && (seen[v.id]?.at ?: 0L) > 0L) {
                // Telegram chats count unread messages arriving after the space was last visited (keeps fresh archive imports calm).
                telegramIds.add(v.id)
            } else if ((seen[v.id]?.at ?: 0L) > 0L) {
                feedEligibleIds.add(v.id)
            }
        }
        val counts = HashMap<String, Int>()
        val vaultById = vaults.associateBy { it.id }
        fun count(vaultId: String, authorId: String, card: Card, feed: CardFeedSource?) {
            val isFeed = feed != null
            val tracked = vaultId in sharedIds || vaultId in telegramIds || (isFeed && vaultId in feedEligibleIds)
            if (!tracked) return
            if (isFeed) {
                val targetFeedSettings = vaultById[vaultId]?.chat?.feed
                val homeFeedSettings = vaultById[card.vaultId]?.chat?.feed
                if (
                    SpaceFeedSettings.isFeedCardSensitive(feed, targetFeedSettings) ||
                    (homeFeedSettings !== targetFeedSettings && SpaceFeedSettings.isFeedCardSensitive(feed, homeFeedSettings))
                ) {
                    return
                }
            }
            if (!isFeed && ownAliasByVault[vaultId] == authorId) return
            if (!isNewSince(card, feed, seen[vaultId])) return
            // A muted post isn't shown in the feed, so a count holding it could never be reached.
            if (isFeed && FeedDisplay.feedMuteReason(card, vaultById[vaultId]?.chat?.feed) != null) return
            counts[vaultId] = (counts[vaultId] ?: 0) + 1
        }
        if (sharedIds.isNotEmpty() || telegramIds.isNotEmpty() || feedEligibleIds.isNotEmpty()) {
            for (card in index.live) {
                if (!card.isEntry || card.archived || card.template) continue
                val feed = card.feed
                if (feed == null) {
                    val author = card.author ?: continue
                    if (author.id == accountId) continue
                } else if (card.id in readFeedIds) {
                    continue
                }
                val authorId = card.author?.id ?: ""
                count(card.vaultId, authorId, card, feed)
                for (vid in sharedInto[card.id].orEmpty()) {
                    if (vid != card.vaultId) {
                        count(vid, authorId, card, feed)
                    }
                }
            }
        }
        // Keep unread badges working for locked spaces using only non-content timestamps/authors.
        for (vid in lockedEligibleIds) {
            val seenAt = seen[vid]?.at ?: 0L
            val vault = vaultById[vid]
            for (item in index.lockedActivity[vid].orEmpty()) {
                if (item.authorId != null && SpacePresence.isOwnAuthor(item.authorId, accountId, vault)) continue
                if (item.at > seenAt) counts[vid] = (counts[vid] ?: 0) + 1
            }
        }
        for (vid in eligibleIds) {
            if (seen[vid]?.unread == true && vid !in counts) counts[vid] = 1
        }
        return counts
    }

    /**
     * Computes the "N unread messages" divider position for an unfiltered written-order stream, snapshotted before
     * opening the space advances its seen watermark.
     */
    fun unreadDivider(
        items: List<StreamItem>,
        prevSeen: SeenEntry?,
        isShared: Boolean,
        accountId: String,
        vault: Vault? = null,
        vaultById: Map<String, Vault>? = null,
    ): UnreadDivider? {
        if (!isShared && (prevSeen?.at ?: 0L) <= 0L) return null
        var beforeId: String? = null
        var count = 0
        for (item in items) {
            val card = item.card
            if (SpaceEvents.isEventLine(card.id) || card.isService) continue
            val feed = card.feed
            val isFeed = feed != null
            if (isFeed) {
                val targetSettings = vault?.chat?.feed
                val homeSettings = vaultById?.get(card.vaultId)?.chat?.feed
                if (
                    SpaceFeedSettings.isFeedCardSensitive(feed, targetSettings) ||
                    (homeSettings !== targetSettings && SpaceFeedSettings.isFeedCardSensitive(feed, homeSettings))
                ) continue
            }
            if (!isFeed) {
                val author = card.author ?: continue
                if (SpacePresence.isOwnAuthor(author.id, accountId, vault)) continue
            }
            if (isNewSince(card, feed, prevSeen)) {
                if (beforeId == null) beforeId = card.id
                count++
            }
        }
        return if (beforeId != null && count > 0) UnreadDivider(beforeId, count) else null
    }
}
