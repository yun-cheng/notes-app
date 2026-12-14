package dev.notesapp.core

import kotlinx.serialization.Serializable
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.builtins.MapSerializer
import kotlinx.serialization.builtins.serializer
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import java.util.UUID

/** One saved or recent sticker descriptor, matching Web's `src/domain/stickers.ts`. */
@Serializable
data class FavoriteSticker(
    val id: String,
    val sourceId: String? = null,
    val motionId: String? = null,
    val isVideo: Boolean? = null,
    val poster: String? = null,
    val emoji: String? = null,
    val tgPackId: String? = null,
    val driveBacked: Boolean? = null,
    val addedAt: Long = 0L,
)

/** One user-defined sticker collection tab, synced across devices via Drafts (`kind: 'stickers'`). */
@Serializable
data class StickerCollection(
    val id: String,
    val name: String,
    val createdAt: Long = 0L,
    val stickers: List<FavoriteSticker> = emptyList(),
)

object Stickers {
    const val FAVORITES_KEY = "stickers:favorites"
    const val LABELS_KEY = "stickers:labels"
    const val COLLECTIONS_KEY = "stickers:collections"
    const val TG_EVERYWHERE_KEY = "stickers:tgEverywhere"

    const val MAX_FAVORITES = 120
    const val MAX_COLLECTIONS = 30
    const val MAX_COLLECTION_STICKERS = 120
    const val MAX_LABEL_LENGTH = 80
    const val MAX_COLLECTION_NAME = 40

    val favoritesSer = ListSerializer(FavoriteSticker.serializer())
    val collectionsSer = ListSerializer(StickerCollection.serializer())
    val labelsSer = MapSerializer(String.serializer(), String.serializer())

    /** True when `sticker.id` is a Google Drive attachment ID playable even on devices not linked to Telegram. */
    fun isDriveBacked(sticker: FavoriteSticker): Boolean =
        sticker.driveBacked == true || sticker.tgPackId.isNullOrBlank()

    /** Upgrades any matching unbacked Telegram entries in `list` to point at their Google Drive attachment copy. */
    fun upgradeBackedInFavorites(
        list: List<FavoriteSticker>,
        sourceId: String,
        backed: FavoriteSticker,
    ): Pair<List<FavoriteSticker>, Boolean> {
        var changed = false
        val next = list.map { s ->
            if (s.driveBacked == true || !matchesId(s, sourceId, sourceId)) s
            else {
                changed = true
                s.copy(
                    id = backed.id,
                    sourceId = s.sourceId ?: sourceId,
                    motionId = backed.motionId ?: s.motionId,
                    isVideo = backed.isVideo ?: s.isVideo,
                    poster = backed.poster ?: s.poster,
                    driveBacked = true,
                )
            }
        }
        return next to changed
    }

    /** Upgrades any matching unbacked Telegram entries across all collections to their Google Drive attachment copy. */
    fun upgradeBackedInCollections(
        collections: List<StickerCollection>,
        sourceId: String,
        backed: FavoriteSticker,
    ): Pair<List<StickerCollection>, Boolean> {
        var changed = false
        val next = collections.map { c ->
            val (up, cChanged) = upgradeBackedInFavorites(c.stickers, sourceId, backed)
            if (cChanged) {
                changed = true
                c.copy(stickers = up)
            } else c
        }
        return next to changed
    }

    /** Filters saved stickers so Telegram pack stickers stay in linked Telegram chats unless `allowTelegram` is enabled. */
    fun visibleSavedStickers(list: List<FavoriteSticker>, allowTelegram: Boolean): List<FavoriteSticker> =
        if (allowTelegram) list else list.filter { it.tgPackId.isNullOrBlank() }

    /** Filters custom collections so Telegram-only collections stay hidden when Telegram stickers aren't allowed here. */
    fun visibleStickerCollections(collections: List<StickerCollection>, allowTelegram: Boolean): List<StickerCollection> {
        if (allowTelegram) return collections
        val out = mutableListOf<StickerCollection>()
        for (c in collections) {
            val local = c.stickers.filter { it.tgPackId.isNullOrBlank() }
            if (c.stickers.isEmpty() || local.isNotEmpty()) out.add(c.copy(stickers = local))
        }
        return out
    }

    /** Extracts a reusable sticker descriptor from a card if it is a pure sticker entry, else null. */
    fun stickerOfCard(card: Card?): FavoriteSticker? {
        if (card == null || card.type != CardType.note || card.deleted) return null
        val kind = MediaEntry.detectPureMediaKind(card.content)
        if (kind != "photo" && kind != "video") return null
        val blocks = card.content["content"].arr.orEmpty()
        val first = blocks.firstOrNull { it["type"].str == "photo" || it["type"].str == "file" }?.obj ?: return null
        val attrs = first["attrs"].obj ?: return null
        if (attrs["look"].str != "sticker") return null
        val id = attrs["id"].str?.takeIf { it.isNotBlank() } ?: return null
        val emoji = attrs["emoji"].str?.takeIf { it.isNotBlank() }
        val tgFileId = attrs["tgFileId"].str?.takeIf { it.isNotBlank() }
        val stickerKey = attrs["stickerKey"].str?.takeIf { it.isNotBlank() }
        val sourceId = tgFileId?.let { "tg:$it" } ?: stickerKey
        val tgPackId = if (tgFileId != null || sourceId?.startsWith("tg:") == true) "tg" else null
        if (first["type"].str == "file") {
            val mime = attrs["mime"].str.orEmpty()
            if (!mime.startsWith("video/")) return null
            return FavoriteSticker(
                id = id,
                sourceId = sourceId,
                isVideo = true,
                poster = attrs["poster"].str?.takeIf { it.isNotBlank() },
                emoji = emoji,
                tgPackId = tgPackId,
                addedAt = card.createdAt,
            )
        }
        val facts = PhotoMeta.photoFacts(attrs)
        val motionId = facts.motion?.takeIf { it.mime == StickerFile.MIME }?.id
        return FavoriteSticker(
            id = facts.edited ?: id,
            sourceId = sourceId,
            motionId = motionId,
            emoji = emoji,
            tgPackId = tgPackId,
            addedAt = card.createdAt,
        )
    }

    /** Computes a deduplication key for a sticker card so resends and imported duplicates never repeat in Recent. */
    private fun recentKey(card: Card, item: FavoriteSticker): String {
        if (!item.sourceId.isNullOrBlank()) return "src:${item.sourceId}"
        val blocks = card.content["content"].arr.orEmpty()
        val first = blocks.firstOrNull { it["type"].str == "photo" || it["type"].str == "file" }?.obj
        val attrs = first?.get("attrs").obj
        val w = attrs?.get("width").long?.toInt() ?: 0
        val h = attrs?.get("height").long?.toInt() ?: 0
        if (item.isVideo == true) {
            val size = attrs?.get("size").long ?: 0L
            if (size > 0L) return "vid:$size:${w}x$h:${item.emoji.orEmpty()}"
        }
        if (attrs != null) {
            val motionSize = PhotoMeta.photoFacts(attrs).motion?.takeIf { it.mime == StickerFile.MIME }?.size ?: 0L
            if (motionSize > 0L) return "tgs:$motionSize:${w}x$h:${item.emoji.orEmpty()}"
        }
        return "id:${item.id}"
    }

    /**
     * Collects unique stickers recently sent by `accountId` across unlocked spaces, newest first.
     * When `allowTelegram` is false, excludes `excludedVaults` (linked Telegram chats) and Telegram-sourced stickers.
     */
    fun recentStickers(
        cards: List<Card>,
        accountId: String,
        lockedVaults: Set<String>,
        excludedVaults: Set<String> = emptySet(),
        allowTelegram: Boolean = true,
        limit: Int = 40,
    ): List<FavoriteSticker> {
        val found = mutableListOf<FavoriteSticker>()
        val seen = HashSet<String>()
        val sorted = cards.sortedByDescending { it.createdAt }
        for (card in sorted) {
            if (card.deleted || card.vaultId in lockedVaults) continue
            if (!allowTelegram && card.vaultId in excludedVaults) continue
            if (card.author != null && card.author?.id != accountId) continue
            val item = stickerOfCard(card) ?: continue
            if (!allowTelegram && (!item.tgPackId.isNullOrBlank() || item.sourceId?.startsWith("tg:") == true)) continue
            val key = recentKey(card, item)
            val idKey = "id:${item.id}"
            if (key in seen || idKey in seen) continue
            seen.add(key)
            seen.add(idKey)
            found.add(item)
            if (found.size >= limit) break
        }
        return found
    }

    fun matchesId(s: FavoriteSticker, id: String, sourceId: String? = null): Boolean =
        s.id == id || (!sourceId.isNullOrBlank() && (s.id == sourceId || s.sourceId == sourceId)) || (!s.sourceId.isNullOrBlank() && s.sourceId == id)

    fun isFavorite(list: List<FavoriteSticker>, id: String, sourceId: String? = null): Boolean =
        list.any { matchesId(it, id, sourceId) }

    fun toggleFavorite(list: List<FavoriteSticker>, item: FavoriteSticker, now: Long = System.currentTimeMillis()): Pair<List<FavoriteSticker>, Boolean> {
        if (list.any { matchesId(it, item.id, item.sourceId) }) {
            return list.filterNot { matchesId(it, item.id, item.sourceId) } to false
        }
        val next = listOf(item.copy(addedAt = now)) + list
        return next.take(MAX_FAVORITES) to true
    }

    fun createCollection(
        list: List<StickerCollection>,
        name: String,
        initial: FavoriteSticker? = null,
        now: Long = System.currentTimeMillis(),
        newId: () -> String = { UUID.randomUUID().toString().lowercase() },
    ): Pair<List<StickerCollection>, StickerCollection?> {
        val clean = name.trim().take(MAX_COLLECTION_NAME)
        if (clean.isEmpty() || list.size >= MAX_COLLECTIONS) return list to null
        val col = StickerCollection(
            id = newId(),
            name = clean,
            createdAt = now,
            stickers = if (initial != null) listOf(initial.copy(addedAt = now)) else emptyList(),
        )
        return (list + col) to col
    }

    fun renameCollection(list: List<StickerCollection>, id: String, name: String): List<StickerCollection> {
        val clean = name.trim().take(MAX_COLLECTION_NAME)
        if (clean.isEmpty()) return list
        return list.map { if (it.id == id) it.copy(name = clean) else it }
    }

    fun deleteCollection(list: List<StickerCollection>, id: String): List<StickerCollection> =
        list.filterNot { it.id == id }

    fun toggleInCollection(
        list: List<StickerCollection>,
        collectionId: String,
        item: FavoriteSticker,
        now: Long = System.currentTimeMillis(),
    ): Pair<List<StickerCollection>, Boolean> {
        var added = false
        val next = list.map { c ->
            if (c.id != collectionId) c
            else if (c.stickers.any { matchesId(it, item.id, item.sourceId) }) {
                added = false
                c.copy(stickers = c.stickers.filterNot { matchesId(it, item.id, item.sourceId) })
            } else {
                added = true
                c.copy(stickers = (listOf(item.copy(addedAt = now)) + c.stickers).take(MAX_COLLECTION_STICKERS))
            }
        }
        return next to added
    }

    fun <T> moveByDelta(list: List<T>, index: Int, delta: Int): List<T> {
        val to = index + delta
        if (index !in list.indices || to !in list.indices) return list
        val m = list.toMutableList()
        val item = m.removeAt(index)
        m.add(to, item)
        return m
    }

    fun withLabel(labels: Map<String, String>, key: String, label: String): Map<String, String> {
        val next = labels.toMutableMap()
        val clean = label.trim().take(MAX_LABEL_LENGTH)
        if (clean.isNotEmpty()) next[key] = clean else next.remove(key)
        return next
    }

    /** Strips variation selectors so `❤` and `❤️` match identically. */
    fun normalizeEmoji(s: String?): String = s.orEmpty().replace("\uFE0F", "").replace("\uFE0E", "").trim()

    fun matchesQuery(
        sticker: FavoriteSticker,
        query: String,
        label: String?,
        extraKeywords: String = "",
        matchingEmojis: List<String> = emptyList(),
    ): Boolean {
        val q = query.trim().lowercase()
        if (q.isEmpty()) return true
        val terms = q.split(Regex("\\s+")).filter { it.isNotEmpty() }
        val cleanLabel = label?.lowercase().orEmpty()
        if (cleanLabel.isNotEmpty() && terms.all { cleanLabel.contains(it) }) return true
        val cleanExtra = extraKeywords.lowercase()
        if (cleanExtra.isNotEmpty() && terms.all { cleanExtra.contains(it) }) return true
        val normEm = normalizeEmoji(sticker.emoji)
        if (normEm.isEmpty()) return false
        val normQ = normalizeEmoji(q)
        if (normQ.isNotEmpty() && normEm.contains(normQ)) return true
        return matchingEmojis.any { candidate ->
            val nc = normalizeEmoji(candidate)
            nc.isNotEmpty() && normEm.contains(nc)
        }
    }

    fun parseFavorites(raw: JsonElement?): List<FavoriteSticker> {
        if (raw == null || raw.isNull) return emptyList()
        return runCatching { json.decodeFromJsonElement(favoritesSer, raw) }.getOrDefault(emptyList())
            .distinctBy { it.id }
            .take(MAX_FAVORITES)
    }

    fun parseCollections(raw: JsonElement?): List<StickerCollection> {
        if (raw == null || raw.isNull) return emptyList()
        return runCatching { json.decodeFromJsonElement(collectionsSer, raw) }.getOrDefault(emptyList())
            .filter { it.id.isNotBlank() && it.name.isNotBlank() }
            .distinctBy { it.id }
            .take(MAX_COLLECTIONS)
    }

    fun parseLabels(raw: JsonElement?): Map<String, String> {
        val obj = raw as? JsonObject ?: return emptyMap()
        val out = LinkedHashMap<String, String>()
        for ((k, v) in obj) {
            val clean = v.str?.trim()?.take(MAX_LABEL_LENGTH) ?: continue
            if (k.isNotBlank() && clean.isNotEmpty()) out[k] = clean
        }
        return out
    }
}
