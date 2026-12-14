package dev.notesapp.core

import kotlinx.serialization.json.JsonObject
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertTrue

class StickersTest {
    private fun stickerCard(id: String, attId: String, createdAt: Long, emoji: String = "🔥", tgFileId: String? = null): Card {
        val attrs = mutableMapOf<String, kotlinx.serialization.json.JsonElement>(
            "id" to j(attId),
            "look" to j("sticker"),
            "emoji" to j(emoji),
        )
        if (tgFileId != null) attrs["tgFileId"] = j(tgFileId)
        val doc = Doc.of(listOf(jobj("type" to j("photo"), "attrs" to JsonObject(attrs))))
        val payload = jobj(
            "type" to j("note"),
            "title" to j(""),
            "content" to doc,
            "tags" to jarr(emptyList()),
            "media" to j("photo"),
            "createdAt" to j(createdAt),
            "author" to CardAuthor("me", "Me").json,
        )
        return Card(id, "v1", createdAt, false, 1L, payload)
    }

    @Test
    fun `stickerOfCard and recentStickers deduplicate by sourceId`() {
        val c1 = stickerCard("c1", "a1", 100L, tgFileId = "tg1")
        val c2 = stickerCard("c2", "a2", 200L, tgFileId = "tg1")
        val c3 = stickerCard("c3", "a3", 150L, emoji = "🎉")
        val extracted = Stickers.stickerOfCard(c1)
        assertNotNull(extracted)
        assertEquals("tg:tg1", extracted.sourceId)

        val recents = Stickers.recentStickers(listOf(c1, c2, c3), "me", emptySet())
        assertEquals(listOf("a2", "a3"), recents.map { it.id })
    }

    @Test
    fun `favorites, collections, visibility, and labels work end-to-end`() {
        val local = FavoriteSticker("s1", emoji = "🎉")
        val tg = FavoriteSticker("tg-doc-1", emoji = "🔥", tgPackId = "pack1")
        val (favs1, added) = Stickers.toggleFavorite(emptyList(), local, now = 10L)
        assertTrue(added)
        val (favs2, _) = Stickers.toggleFavorite(favs1, tg, now = 20L)
        assertEquals(1, Stickers.visibleSavedStickers(favs2, allowTelegram = false).size)
        assertEquals(2, Stickers.visibleSavedStickers(favs2, allowTelegram = true).size)

        val (cols1, col) = Stickers.createCollection(emptyList(), "Reactions", local, now = 30L) { "col-1" }
        assertNotNull(col)
        val cols2 = Stickers.renameCollection(cols1, "col-1", "Moods")
        assertEquals("Moods", cols2[0].name)
        val (cols3, removedFlag) = Stickers.toggleInCollection(cols2, "col-1", local)
        assertFalse(removedFlag)
        assertTrue(cols3[0].stickers.isEmpty())

        val labels = Stickers.withLabel(emptyMap(), "s1", "party celebrate")
        assertTrue(Stickers.matchesQuery(local, "party", labels["s1"]))
        assertTrue(Stickers.matchesQuery(local, "celebrate party", labels["s1"]))
        assertTrue(Stickers.matchesQuery(local, "🎉", labels["s1"]))
        assertTrue(Stickers.matchesQuery(local, "tada", null, matchingEmojis = listOf("🎉")))
        assertFalse(Stickers.matchesQuery(local, "sad", labels["s1"]))

        // Deduplicates legacy animated .tgs stickers without sourceId by motion.size + dimensions + emoji.
        fun tgsCard(id: String, attId: String, motionId: String, createdAt: Long): Card {
            val doc = Doc.of(listOf(jobj(
                "type" to j("photo"),
                "attrs" to jobj(
                    "id" to j(attId), "look" to j("sticker"), "width" to j(512), "height" to j(512), "emoji" to j("🎉"),
                    "motion" to jobj("id" to j(motionId), "mime" to j(StickerFile.MIME), "size" to j(12345L)),
                ),
            )))
            val payload = jobj(
                "type" to j("note"),
                "title" to j(""),
                "content" to doc,
                "tags" to jarr(emptyList()),
                "media" to j("photo"),
                "createdAt" to j(createdAt),
                "author" to CardAuthor("me", "Me").json,
            )
            return Card(id, "v1", createdAt, false, 1L, payload)
        }
        val tgs1 = tgsCard("t1", "att-tgs-1", "m1", 100L)
        val tgs2 = tgsCard("t2", "att-tgs-2", "m2", 200L)
        val dedupedTgs = Stickers.recentStickers(listOf(tgs1, tgs2), "me", emptySet())
        assertEquals(listOf("att-tgs-2"), dedupedTgs.map { it.id })
    }

    @Test
    fun `matchesId reconciles cross-platform Telegram favorites and collections via sourceId`() {
        val webSaved = FavoriteSticker(id = "web-unique-abc", emoji = "🐱", tgPackId = "pack-9", sourceId = "tg:12345")
        val androidDoc = FavoriteSticker(id = "tg:12345", emoji = "🐱", tgPackId = "pack-9", sourceId = "tg:12345")

        assertTrue(Stickers.matchesId(webSaved, androidDoc.id, androidDoc.sourceId))
        assertTrue(Stickers.isFavorite(listOf(webSaved), androidDoc.id, androidDoc.sourceId))

        val (afterUnfav, added) = Stickers.toggleFavorite(listOf(webSaved), androidDoc, now = 100L)
        assertFalse(added)
        assertTrue(afterUnfav.isEmpty())

        val (cols1, col) = Stickers.createCollection(emptyList(), "Cats", webSaved, now = 110L) { "col-cats" }
        assertNotNull(col)
        val (cols2, inColAfterToggle) = Stickers.toggleInCollection(cols1, "col-cats", androidDoc)
        assertFalse(inColAfterToggle)
        assertTrue(cols2[0].stickers.isEmpty())
    }

    @Test
    fun `recentStickers respects Telegram privacy scope and StickerSetSummary thumbRef checks version`() {
        val localCard = stickerCard("c-local", "att-local", 100L, emoji = "🎉")
        val tgStickerCard = stickerCard("c-tg-src", "att-tg-src", 200L, emoji = "🔥", tgFileId = "999")
        val tgVaultCard = stickerCard("c-tg-vault", "att-tg-v", 300L, emoji = "😎").copy(vaultId = "v-tg")

        val restricted = Stickers.recentStickers(
            cards = listOf(localCard, tgStickerCard, tgVaultCard),
            accountId = "me",
            lockedVaults = emptySet(),
            excludedVaults = setOf("v-tg"),
            allowTelegram = false,
        )
        assertEquals(listOf("att-local"), restricted.map { it.id })

        val allowed = Stickers.recentStickers(
            cards = listOf(localCard, tgStickerCard, tgVaultCard),
            accountId = "me",
            lockedVaults = emptySet(),
            excludedVaults = emptySet(),
            allowTelegram = true,
        )
        assertEquals(listOf("att-tg-v", "att-tg-src", "att-local"), allowed.map { it.id })

        val validPack = TelegramMtProtoClient.StickerSetSummary(
            id = 42L, accessHash = 99L, shortName = "cats", title = "Cats", count = 10,
            thumbDcId = 2, thumbVersion = 3, hasRasterThumb = true,
        )
        assertNotNull(validPack.thumbRef())

        val zeroVersionPack = validPack.copy(thumbVersion = 0)
        assertEquals(null, zeroVersionPack.thumbRef())

        val noRasterPack = validPack.copy(hasRasterThumb = false)
        assertEquals(null, noRasterPack.thumbRef())

        // Drive-backed upgrade replaces unbacked Telegram favorites & collections in-place while preserving scope.
        val rawFav = FavoriteSticker(id = "tg:888", sourceId = "tg:888", tgPackId = "pack-1", emoji = "🎉", addedAt = 50L)
        assertFalse(Stickers.isDriveBacked(rawFav))
        val backed = FavoriteSticker(id = "att-still-888", motionId = "att-tgs-888", driveBacked = true)
        val (upFavs, favChanged) = Stickers.upgradeBackedInFavorites(listOf(rawFav), "tg:888", backed)
        assertTrue(favChanged)
        assertEquals("att-still-888", upFavs[0].id)
        assertEquals("att-tgs-888", upFavs[0].motionId)
        assertEquals("pack-1", upFavs[0].tgPackId)
        assertTrue(Stickers.isDriveBacked(upFavs[0]))

        val col = StickerCollection(id = "c1", name = "Faves", stickers = listOf(rawFav))
        val (upCols, colChanged) = Stickers.upgradeBackedInCollections(listOf(col), "tg:888", backed)
        assertTrue(colChanged)
        assertEquals("att-still-888", upCols[0].stickers[0].id)
        assertTrue(Stickers.isDriveBacked(upCols[0].stickers[0]))
    }
}
