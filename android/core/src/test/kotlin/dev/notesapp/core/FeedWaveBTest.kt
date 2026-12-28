package dev.notesapp.core

import kotlinx.serialization.json.JsonElement
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

class FeedWaveBTest {

    private fun makeFeedCard(
        id: String,
        vaultId: String = "v1",
        title: String,
        content: JsonElement = Doc.empty,
        createdAt: Long = 1_700_000_000_000L,
        feed: CardFeedSource,
    ): Card = Card(
        id = id,
        vaultId = vaultId,
        updatedAt = createdAt,
        deleted = false,
        seq = 1L,
        payload = jobj(
            "type" to j("note"),
            "title" to j(title),
            "createdAt" to j(createdAt),
            "content" to content,
            "feed" to feed.json,
        ),
    )

    @Test
    fun sensitiveSourcesNormalizationToggleAndExactOrBareMatching() {
        val raw = listOf("  Dcard:Sex ", "PTT:Beauty", "dcard:sex", "", "  ", "ptt")
        val norm = SpaceFeedSettings.normalizeSensitiveSources(raw)
        assertEquals(listOf("dcard:sex", "ptt:beauty", "ptt"), norm)

        // Cap at MAX_SENSITIVE_SOURCES (50)
        val overCap = (1..65).map { "ptt:board_$it" }
        assertEquals(SpaceFeedSettings.MAX_SENSITIVE_SOURCES, SpaceFeedSettings.normalizeSensitiveSources(overCap)?.size)

        // Toggle add / remove
        val added = SpaceFeedSettings.toggleSensitiveSource(null, "Dcard:Sex")
        assertEquals(listOf("dcard:sex"), added)
        assertNull(SpaceFeedSettings.toggleSensitiveSource(added, "dcard:sex"))

        val settings = SpaceFeedSettings(enabled = true, sensitiveSources = listOf("dcard:sex", "ptt"))
        // Exact match
        assertTrue(SpaceFeedSettings.isFeedSourceKeySensitive("dcard:sex", settings))
        assertFalse(SpaceFeedSettings.isFeedSourceKeySensitive("dcard:tech_job", settings))
        // Bare platform match (`ptt` matches `ptt:gossiping`)
        assertTrue(SpaceFeedSettings.isFeedSourceKeySensitive("ptt:gossiping", settings))
        assertFalse(SpaceFeedSettings.isFeedSourceKeySensitive("rss:example.com", settings))

        // Card-level check
        val dcardSex = CardFeedSource(platform = "dcard", dcardForum = "sex", url = "https://www.dcard.tw/f/sex/p/123456")
        val dcardTech = CardFeedSource(platform = "dcard", dcardForum = "tech_job", url = "https://www.dcard.tw/f/tech_job/p/123457")
        val pttPost = CardFeedSource(platform = "ptt", pttBoard = "Stock", url = "https://www.ptt.cc/bbs/Stock/M.1.A.1.html")
        assertTrue(SpaceFeedSettings.isFeedCardSensitive(dcardSex, settings))
        assertFalse(SpaceFeedSettings.isFeedCardSensitive(dcardTech, settings))
        assertTrue(SpaceFeedSettings.isFeedCardSensitive(pttPost, settings))

        // Preserved through normalized()
        val normalized = SpaceFeedSettings(enabled = true, sensitiveSources = listOf("DCARD:SEX")).normalized()
        assertEquals(listOf("dcard:sex"), normalized?.sensitiveSources)
    }

    @Test
    fun shortMediaLinkSupportsAllWaveBHostsAndPreservesMeeeAndDukDirectImages() {
        // All 6 hosts supported
        assertEquals(ShortMediaMatch("lurl.cc", "Abc123", "https://lurl.cc/Abc123"), ShortMediaLink.parse("https://lurl.cc/Abc123"))
        assertEquals(ShortMediaMatch("myppt.cc", "Xyz789", "https://myppt.cc/Xyz789"), ShortMediaLink.parse("http://www.myppt.cc/Xyz789"))
        assertEquals(ShortMediaMatch("ppt.cc", "f1234x", "https://ppt.cc/f1234x"), ShortMediaLink.parse("https://ppt.cc/f1234x"))
        assertEquals(ShortMediaMatch("duk.tw", "d9876", "https://duk.tw/d9876"), ShortMediaLink.parse("https://www.duk.tw/d9876"))
        assertEquals(ShortMediaMatch("risu.io", "r54321", "https://risu.io/r54321"), ShortMediaLink.parse("https://risu.io/r54321。"))

        // meee.com.tw 2-segment allowlisted prefixes only
        assertEquals(
            ShortMediaMatch("meee.com.tw", "abc123", "https://meee.com.tw/a/abc123"),
            ShortMediaLink.parse("https://meee.com.tw/a/abc123"),
        )
        assertEquals(
            ShortMediaMatch("meee.com.tw", "vid999", "https://meee.com.tw/v/vid999"),
            ShortMediaLink.parse("https://www.meee.com.tw/v/vid999"),
        )
        assertEquals(
            ShortMediaMatch("meee.com.tw", "alb777", "https://meee.com.tw/album/alb777"),
            ShortMediaLink.parse("https://meee.com.tw/album/alb777"),
        )
        assertNull(ShortMediaLink.parse("https://meee.com.tw/other/abc123"))

        // CRITICAL: single-segment meee.com.tw/<id> stays a direct inline image link, NOT short-media!
        assertNull(ShortMediaLink.parse("https://meee.com.tw/Abc1234"))
        assertFalse(ShortMediaLink.isHostedUrl("https://meee.com.tw/Abc1234"))
        assertFalse(ShortMediaLink.isHostedUrl("https://i.meee.com.tw/Abc1234.jpg"))
        assertEquals("https://i.meee.com.tw/Abc1234.jpg", FeedDisplay.resolveInlineImageUrl("https://meee.com.tw/Abc1234"))
        assertTrue(ShortMediaLink.isHostedUrl("https://meee.com.tw/a/abc123"))
        assertTrue(ShortMediaLink.isHostedUrl("https://meee.com.tw/og/share.png"))

        // Direct raster image on duk.tw stays inline; share page or OG asset is hosted
        assertNull(ShortMediaLink.parse("https://duk.tw/photo1.jpg"))
        assertFalse(ShortMediaLink.isHostedUrl("https://duk.tw/photo1.jpg"))
        assertEquals("https://duk.tw/photo1.jpg", FeedDisplay.resolveInlineImageUrl("https://duk.tw/photo1.jpg"))
        assertTrue(ShortMediaLink.isHostedUrl("https://duk.tw/d9876"))
        assertTrue(ShortMediaLink.isHostedUrl("https://duk.tw/images/og.png"))
        assertNull(FeedDisplay.resolveInlineImageUrl("https://ppt.cc/f1234x"))
        assertNull(FeedDisplay.resolveInlineImageUrl("https://risu.io/r54321"))

        // extractFromDocs finds links in text & title
        val doc = Doc.fromText("Check https://ppt.cc/f1234x and https://meee.com.tw/a/abc123")
        val extracted = ShortMediaLink.extractFromDocs(listOf(doc), extraTexts = listOf("See https://risu.io/r54321"))
        assertEquals(
            listOf("https://risu.io/r54321", "https://ppt.cc/f1234x", "https://meee.com.tw/a/abc123"),
            extracted.map { it.canonicalUrl },
        )
    }

    @Test
    fun zeroAiEngagementKindLabelsAndScoringMatchWebSpec() {
        // Smooth log-scale Dcard views boost starting at 5,000
        val below5k = CardFeedSource(platform = "dcard", dcardForum = "talk", dcardImpressions = 4_999L)
        assertNull(FeedDigest.computeRawEngagement(below5k))

        val at5k = CardFeedSource(platform = "dcard", dcardForum = "talk", dcardImpressions = 5_000L)
        assertEquals(0.0, FeedDigest.computeRawEngagement(at5k)!!, 0.01)

        val at100k = CardFeedSource(platform = "dcard", dcardForum = "talk", dcardImpressions = 100_000L)
        // log10(100000 / 5000) * 32 = log10(20) * 32 ≈ 41.63
        assertEquals(41.63, FeedDigest.computeRawEngagement(at100k)!!, 0.2)

        val viral = CardFeedSource(
            platform = "dcard",
            dcardForum = "talk",
            dcardLikeCount = 100,
            dcardCommentCount = 50,
            dcardCollectionCount = 20,
            dcardImpressions = 1_000_000L,
        )
        // 100*0.6 + 50*0.9 + 20*1.1 + log10(200)*32 ≈ 60 + 45 + 22 + 73.63 = 200.63
        assertEquals(200.63, FeedDigest.computeRawEngagement(viral)!!, 0.3)

        // Deterministic kind inference: visual > deep-dive > opinion
        val now = 1_700_000_000_000L
        val visualCard = makeFeedCard(
            id = "c-vis",
            title = "Short media share",
            content = Doc.fromText("Video here https://duk.tw/d9876"),
            createdAt = now,
            feed = CardFeedSource(platform = "ptt", pttBoard = "Gossiping"),
        )
        assertEquals("visual", FeedDigest.inferDeterministicFeedKind(visualCard))

        val deepDiveCard = makeFeedCard(
            id = "c-deep",
            title = "Long technical analysis",
            content = Doc.fromText("word ".repeat(180)),
            createdAt = now,
            feed = CardFeedSource(platform = "rss", url = "https://blog.example.com/post"),
        )
        assertEquals("deep-dive", FeedDigest.inferDeterministicFeedKind(deepDiveCard))

        val opinionCard = makeFeedCard(
            id = "c-op",
            title = "[問卦] 怎麼選筆電？",
            content = Doc.fromText("預算三萬"),
            createdAt = now,
            feed = CardFeedSource(platform = "ptt", pttBoard = "Gossiping"),
        )
        assertEquals("opinion", FeedDigest.inferDeterministicFeedKind(opinionCard))

        // Native Dcard #topics fallback labels & taste scoring without AI enrichment
        val topicCard = makeFeedCard(
            id = "c-topic",
            title = "Offer comparison",
            content = Doc.fromText("Body"),
            createdAt = now,
            feed = CardFeedSource(
                platform = "dcard",
                dcardForum = "tech_job",
                dcardTopics = listOf("#AI", "ai", "面試", "薪資"),
            ),
        )
        val signals = FeedDigest.effectiveFeedCardSignals(topicCard, ai = null)
        assertEquals(listOf("AI", "面試", "薪資"), signals.labels)

        val boostedProfile = FeedTasteProfile(labelWeights = mapOf("ai" to 2.0))
        val neutralScore = FeedDigest.scoreFeedCard(topicCard, null, FeedTasteProfile(), vote = 0, now = now).score
        val boostedScore = FeedDigest.scoreFeedCard(topicCard, null, boostedProfile, vote = 0, now = now).score
        assertTrue(boostedScore > neutralScore + 20, "Boosted native #topic should raise zero-AI score")

        // Keyword affinity must use tokenized extraction (never match "ai" inside "said"/"main")
        val falseMatch = FeedDigest.scoreKeywordAffinity(
            title = "He said main road is open",
            entities = emptyList(),
            labels = emptyList(),
            learnedKeywords = mapOf("ai" to 2.0),
        )
        assertEquals(0, falseMatch.first)
        val trueMatch = FeedDigest.scoreKeywordAffinity(
            title = "New AI compiler benchmark",
            entities = emptyList(),
            labels = emptyList(),
            learnedKeywords = mapOf("ai" to 2.0),
        )
        assertEquals(18, trueMatch.first)

        // Exact vs bare-platform sensitive matching + wildcard expansion on unmark
        val barePtt = SpaceFeedSettings(enabled = true, sensitiveSources = listOf("ptt"))
        assertTrue(SpaceFeedSettings.isFeedSourceKeySensitive("ptt:stock", barePtt))
        assertFalse(SpaceFeedSettings.isFeedSourceKeyExactSensitive("ptt:stock", barePtt))
        assertTrue(SpaceFeedSettings.isFeedSourceKeyExactSensitive("ptt", barePtt))
        val expanded = SpaceFeedSettings.toggleSensitiveSource(
            current = listOf("dcard"),
            sourceKey = "dcard:tech_job",
            allKnownKeys = listOf("dcard:tech_job", "dcard:sex", "dcard:money"),
        )
        assertEquals(listOf("dcard:sex", "dcard:money"), expanded)
        val expandedWithBoth = SpaceFeedSettings.toggleSensitiveSource(
            current = listOf("dcard:sex", "dcard"),
            sourceKey = "dcard:sex",
            allKnownKeys = listOf("dcard:tech_job", "dcard:sex", "dcard:money"),
        )
        assertEquals(listOf("dcard:tech_job", "dcard:money"), expandedWithBoth)
    }

    @Test
    fun pickTopFeedCardPrefersUnreadNonSensitiveRespectsRememberedAndLatestMode() {
        val now = 1_700_000_000_000L
        val feedVault = Vault(
            id = "v-feed",
            name = "Feeds",
            owner_id = "u1",
            chat = VaultChatSettings(feed = SpaceFeedSettings(enabled = true, sensitiveSources = listOf("dcard:sex"))),
        )
        val sensitiveCard = makeFeedCard(
            id = "c-sens",
            vaultId = "v-feed",
            title = "Sensitive post",
            createdAt = now - 1_000L,
            feed = CardFeedSource(platform = "dcard", dcardForum = "sex", dcardLikeCount = 9999),
        )
        val readViralCard = makeFeedCard(
            id = "c-read-viral",
            vaultId = "v-feed",
            title = "Read viral post",
            createdAt = now - 60_000L,
            feed = CardFeedSource(platform = "dcard", dcardForum = "tech_job", dcardLikeCount = 5000),
        )
        val unreadHotCard = makeFeedCard(
            id = "c-unread-hot",
            vaultId = "v-feed",
            title = "Unread hot post",
            createdAt = now - 300_000L,
            feed = CardFeedSource(platform = "dcard", dcardForum = "tech_job", dcardLikeCount = 800),
        )
        val unreadQuietCard = makeFeedCard(
            id = "c-unread-quiet",
            vaultId = "v-feed",
            title = "Unread quiet post",
            createdAt = now - 120_000L,
            feed = CardFeedSource(platform = "dcard", dcardForum = "tech_job", dcardLikeCount = 1),
        )

        // All sensitive -> allSensitiveHidden = true, newestLiveAt preserved
        val onlySens = FeedDigest.pickTopFeedCard(listOf(sensitiveCard), feedVault, emptySet(), now = now)
        assertNull(onlySens.card)
        assertTrue(onlySens.allSensitiveHidden)
        assertEquals(sensitiveCard.createdAt, onlySens.newestLiveAt)

        // For You mode: skips sensitive & read, picks highest-scored unread (`c-unread-hot`)
        val forYouPick = FeedDigest.pickTopFeedCard(
            cards = listOf(sensitiveCard, readViralCard, unreadHotCard, unreadQuietCard),
            vault = feedVault,
            readFeedIds = setOf("c-read-viral"),
            now = now,
        )
        assertEquals("c-unread-hot", forYouPick.card?.id)
        assertFalse(forYouPick.allSensitiveHidden)

        // Remembered #1 For You post wins when present in candidate pool
        val rememberedPick = FeedDigest.pickTopFeedCard(
            cards = listOf(sensitiveCard, readViralCard, unreadHotCard, unreadQuietCard),
            vault = feedVault,
            readFeedIds = setOf("c-read-viral"),
            rememberedTopCardId = "c-unread-quiet",
            now = now,
        )
        assertEquals("c-unread-quiet", rememberedPick.card?.id)

        // Latest mode picks newest non-sensitive unread regardless of score/remembered
        val latestVault = feedVault.copy(chat = VaultChatSettings(feed = feedVault.chat!!.feed!!.copy(defaultMode = "latest")))
        val latestPick = FeedDigest.pickTopFeedCard(
            cards = listOf(sensitiveCard, readViralCard, unreadHotCard, unreadQuietCard),
            vault = latestVault,
            readFeedIds = setOf("c-read-viral"),
            rememberedTopCardId = "c-unread-hot",
            now = now,
        )
        assertEquals("c-unread-quiet", latestPick.card?.id)
    }

    @Test
    fun batchAutoSummarizeAndWildcardExpansionAndCommentCapabilityMatchWaveB128() {
        assertTrue(FeedDigest.sourceKeySupportsComments("ptt:stock"))
        assertTrue(FeedDigest.sourceKeySupportsComments("ptt"))
        assertTrue(FeedDigest.sourceKeySupportsComments("dcard:tech_job"))
        assertTrue(FeedDigest.sourceKeySupportsComments("dcard"))
        assertFalse(FeedDigest.sourceKeySupportsComments("rss:stratechery.com"))
        assertFalse(FeedDigest.sourceKeySupportsComments("reddit:rust"))

        // Turning off one PTT board when bare "ptt" wildcard is selected expands to sibling PTT boards only
        val known = listOf("ptt:stock", "ptt:soft_job", "ptt:gossiping", "dcard:tech_job")
        assertEquals(
            true to listOf("ptt:soft_job", "ptt:gossiping"),
            FeedDigest.togglePerBoardAutoSummarize(true, listOf("ptt"), known, "ptt:stock", false),
        )

        // Batch toggling OFF all boards in Space A from "All boards" (`[]`) preserves sibling Space B's empty boards!
        val allKnown = listOf("ptt:stock", "ptt:soft_job", "dcard:tech_job", "dcard:money")
        val afterBatchOff = FeedDigest.toggleBatchAutoSummarize(
            enabled = true,
            selectedSources = emptyList(),
            allKnownKeys = allKnown,
            rawTargetKeys = listOf("ptt:stock", "ptt:soft_job"),
            nextOn = false,
        )
        assertEquals(true to listOf("dcard:tech_job", "dcard:money"), afterBatchOff)

        // Batch toggling ON all boards in Space A adds them cleanly without duplicating or dropping Space B
        val afterBatchOn = FeedDigest.toggleBatchAutoSummarize(
            enabled = true,
            selectedSources = listOf("dcard:money"),
            allKnownKeys = allKnown,
            rawTargetKeys = listOf("ptt:stock", "ptt:soft_job"),
            nextOn = true,
        )
        assertEquals(true to listOf("dcard:money", "ptt:stock", "ptt:soft_job"), afterBatchOn)
    }

    @Test
    fun vaultSeenExcludesSensitiveFeedCardsFromUnreadCountsAndDivider() {
        val vault = Vault(
            id = "v-feed",
            name = "Feeds",
            owner_id = "u1",
            chat = VaultChatSettings(feed = SpaceFeedSettings(enabled = true, sensitiveSources = listOf("dcard:sex"))),
        )
        val normal = makeFeedCard(
            id = "c-ok",
            vaultId = "v-feed",
            title = "Normal post",
            createdAt = 2_000L,
            feed = CardFeedSource(platform = "dcard", dcardForum = "tech_job"),
        )
        val sensitive = makeFeedCard(
            id = "c-sens",
            vaultId = "v-feed",
            title = "Sensitive post",
            createdAt = 3_000L,
            feed = CardFeedSource(platform = "dcard", dcardForum = "sex"),
        )
        val index = CardIndex(listOf(normal, sensitive))
        val counts = VaultSeen.unreadBySpace(
            index = index,
            sharedInto = emptyMap(),
            vaults = listOf(vault),
            locked = emptySet(),
            accountId = "u1",
            seen = mapOf("v-feed" to SeenEntry(at = 1_000L)),
        )
        assertEquals(1, counts["v-feed"])

        // When only sensitive card is newer than watermark, unread count is 0 and divider is null
        val countsAfterNormal = VaultSeen.unreadBySpace(
            index = index,
            sharedInto = emptyMap(),
            vaults = listOf(vault),
            locked = emptySet(),
            accountId = "u1",
            seen = mapOf("v-feed" to SeenEntry(at = 2_500L)),
        )
        assertNull(countsAfterNormal["v-feed"])

        val divider = VaultSeen.unreadDivider(
            items = listOf(StreamItem(normal, "2026-01-01", 2_000L), StreamItem(sensitive, "2026-01-01", 3_000L)),
            prevSeen = SeenEntry(2_500L),
            isShared = false,
            accountId = "u1",
            vault = vault,
        )
        assertNull(divider)
    }
}
