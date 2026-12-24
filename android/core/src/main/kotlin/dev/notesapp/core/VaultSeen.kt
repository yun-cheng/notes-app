package dev.notesapp.core

import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

/**
 * Per-space read watermark (`at` ms) plus optional manual `unread` flag, synced privately across the user's own
 * devices via Drafts (`kind = "seen"`), matching the web app's `vaultSeen.ts`.
 */
data class SeenEntry(val at: Long = 0L, val unread: Boolean = false) {
    val json: JsonObject
        get() = if (unread) jobj("at" to j(at), "unread" to j(true)) else jobj("at" to j(at))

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
            return SeenEntry(at = at, unread = unread)
        }
    }
}

/** First unread message in a stream and total unread count above which the "N unread messages" divider sits. */
data class UnreadDivider(val beforeId: String, val count: Int) {
    val label: String get() = if (count == 1) "1 unread message" else "$count unread messages"
}

object VaultSeen {
    /**
     * Merges a remote `seen` watermark from another device (newer timestamp or explicit manual unread toggle wins).
     * Returns the merged entry when local state should change, or null when no update is needed.
     */
    fun mergeRemote(local: SeenEntry?, remote: SeenEntry): SeenEntry? {
        if (local != null && local.at == remote.at && local.unread == remote.unread) return null
        if (local != null && remote.at < local.at && !remote.unread) return null
        val mergedAt = maxOf(local?.at ?: 0L, remote.at)
        val merged = SeenEntry(at = mergedAt, unread = remote.unread)
        return if (merged == local) null else merged
    }

    /**
     * Counts entries other members wrote in each shared or visited Telegram chat space after its last-seen timestamp,
     * plus any visible (non-withheld, non-locked-hidden) space manually marked as unread (showing at least 1). Spaces with 0 are omitted.
     */
    fun unreadBySpace(
        index: CardIndex,
        sharedInto: SharedInto,
        vaults: List<Vault>,
        locked: Set<String>,
        accountId: String,
        seen: Map<String, SeenEntry>,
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
        fun count(vaultId: String, createdAt: Long, authorId: String, card: Card) {
            val isFeed = card.feed != null
            val tracked = vaultId in sharedIds || vaultId in telegramIds || (isFeed && vaultId in feedEligibleIds)
            if (!tracked) return
            if (isFeed) {
                val targetFeedSettings = vaultById[vaultId]?.chat?.feed
                val homeFeedSettings = vaultById[card.vaultId]?.chat?.feed
                if (
                    SpaceFeedSettings.isFeedCardSensitive(card.feed, targetFeedSettings) ||
                    (homeFeedSettings !== targetFeedSettings && SpaceFeedSettings.isFeedCardSensitive(card.feed, homeFeedSettings))
                ) {
                    return
                }
            }
            if (!isFeed && ownAliasByVault[vaultId] == authorId) return
            if (createdAt > (seen[vaultId]?.at ?: 0L)) counts[vaultId] = (counts[vaultId] ?: 0) + 1
        }
        if (sharedIds.isNotEmpty() || telegramIds.isNotEmpty() || feedEligibleIds.isNotEmpty()) {
            for (card in index.live) {
                if (!card.isEntry || card.archived || card.template) continue
                val isFeed = card.feed != null
                if (!isFeed) {
                    val author = card.author ?: continue
                    if (author.id == accountId) continue
                }
                val authorId = card.author?.id ?: ""
                count(card.vaultId, card.createdAt, authorId, card)
                for (vid in sharedInto[card.id].orEmpty()) {
                    if (vid != card.vaultId) {
                        count(vid, card.createdAt, authorId, card)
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
        prevSeen: Long,
        isShared: Boolean,
        accountId: String,
        vault: Vault? = null,
        vaultById: Map<String, Vault>? = null,
    ): UnreadDivider? {
        if (!isShared && prevSeen <= 0L) return null
        var beforeId: String? = null
        var count = 0
        for (item in items) {
            val card = item.card
            if (SpaceEvents.isEventLine(card.id) || card.isService) continue
            val isFeed = card.feed != null
            if (isFeed) {
                val targetSettings = vault?.chat?.feed
                val homeSettings = vaultById?.get(card.vaultId)?.chat?.feed
                if (
                    SpaceFeedSettings.isFeedCardSensitive(card.feed, targetSettings) ||
                    (homeSettings !== targetSettings && SpaceFeedSettings.isFeedCardSensitive(card.feed, homeSettings))
                ) continue
            }
            if (!isFeed) {
                val author = card.author ?: continue
                if (SpacePresence.isOwnAuthor(author.id, accountId, vault)) continue
            }
            if (card.createdAt > prevSeen) {
                if (beforeId == null) beforeId = card.id
                count++
            }
        }
        return if (beforeId != null && count > 0) UnreadDivider(beforeId, count) else null
    }
}
