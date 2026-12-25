package dev.notesapp.core

import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonObject
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

class CoreAndFeedsWaveCParityTest {

    @Test
    fun spaceFeedSettingsAndVaultChatSettingsPreserveUnknownFutureKeysAndSummaryLang() {
        val raw = """
            {
              "description": "Tech news",
              "futureChatToggle": true,
              "futureNested": { "a": 1, "b": "keep" },
              "feed": {
                "enabled": true,
                "defaultMode": "latest",
                "summaryLang": "zh-TW",
                "calmMode": true,
                "futureFeedOption": "experimental-v2",
                "futureThreshold": 42
              }
            }
        """.trimIndent()

        val decoded = json.decodeFromString(VaultChatSettings.serializer(), raw)
        assertEquals("zh-TW", decoded.feed?.summaryLang)
        assertEquals(JsonPrimitive("experimental-v2"), decoded.feed?.extra?.get("futureFeedOption"))
        assertEquals(JsonPrimitive(42), decoded.feed?.extra?.get("futureThreshold"))
        assertEquals(JsonPrimitive(true), decoded.extra["futureChatToggle"])

        // Normalizing and editing an unrelated field MUST preserve unknown keys on both objects.
        val modified = decoded.copy(
            feed = decoded.feed?.copy(calmMode = false)?.normalized(),
        ).normalized()
        assertNotNull(modified)
        assertEquals("zh-Hant", modified.feed?.summaryLang)
        val encoded = json.encodeToString(VaultChatSettings.serializer(), modified)
        val reObj = json.parseToJsonElement(encoded).jsonObject
        assertEquals(JsonPrimitive(true), reObj["futureChatToggle"])
        assertNotNull(reObj["futureNested"])
        val reFeed = reObj["feed"]!!.jsonObject
        assertEquals(JsonPrimitive("zh-Hant"), reFeed["summaryLang"])
        assertEquals(JsonPrimitive("experimental-v2"), reFeed["futureFeedOption"])
        assertEquals(JsonPrimitive(42), reFeed["futureThreshold"])

        // Object holding ONLY unknown keys is not collapsed to null by normalized().
        val unknownOnly = json.decodeFromString(SpaceFeedSettings.serializer(), """{"webOnlyFlag":true}""")
        assertNotNull(unknownOnly.normalized())
        assertEquals(JsonPrimitive(true), unknownOnly.normalized()?.extra?.get("webOnlyFlag"))
    }

    @Test
    fun canonicalFeedLangAndDeterministicLanguageResolutionMatchWebSpec() {
        assertEquals("", SpaceFeedSettings.canonicalFeedLang(null))
        assertEquals("", SpaceFeedSettings.canonicalFeedLang("   "))
        assertEquals("auto", SpaceFeedSettings.canonicalFeedLang("AUTO"))
        assertEquals("zh-Hant", SpaceFeedSettings.canonicalFeedLang("zh-TW"))
        assertEquals("zh-Hant", SpaceFeedSettings.canonicalFeedLang("zh_Hant_HK"))
        assertEquals("zh-Hans", SpaceFeedSettings.canonicalFeedLang("zh-CN"))
        assertEquals("zh-Hans", SpaceFeedSettings.canonicalFeedLang("zh"))
        assertEquals("en", SpaceFeedSettings.canonicalFeedLang("en-US"))
        assertEquals("ja", SpaceFeedSettings.canonicalFeedLang("ja-JP"))
        assertEquals("", SpaceFeedSettings.canonicalFeedLang("invalid language tag!"))

        // Platform detection
        assertEquals("zh-Hant", FeedDigest.detectFeedPostLang(platform = "ptt", title = "English title"))
        assertEquals("zh-Hant", FeedDigest.detectFeedPostLang(platform = "dcard", title = "Hello"))
        // Script detection
        assertEquals("ja", FeedDigest.detectFeedPostLang(title = "新しいモデルが発表されました"))
        assertEquals("ko", FeedDigest.detectFeedPostLang(title = "새로운 인공지능 모델이 출시되었습니다"))
        assertEquals("zh-Hant", FeedDigest.detectFeedPostLang(title = "這是一個臺灣軟體設計的討論專區"))
        assertEquals("zh-Hans", FeedDigest.detectFeedPostLang(title = "这是一个软件设计的讨论专区"))

        // Resolution precedence: explicit spaceSummaryLang > "auto" (post/device, skips profileLang) > profileLang > post/device
        assertEquals(
            "ja",
            FeedDigest.resolveFeedCardSummaryLang(
                spaceSummaryLang = "ja",
                profileLang = "en",
                deviceLang = "zh-Hant",
                platform = "ptt",
                title = "測試",
            ),
        )
        assertEquals(
            "zh-Hant",
            FeedDigest.resolveFeedCardSummaryLang(
                spaceSummaryLang = "auto",
                profileLang = "en",
                deviceLang = "en",
                platform = "ptt",
                title = "測試",
            ),
        )
        assertEquals(
            "en",
            FeedDigest.resolveFeedCardSummaryLang(
                spaceSummaryLang = "",
                profileLang = "en",
                deviceLang = "zh-Hant",
                platform = "ptt",
                title = "測試",
            ),
        )
        assertEquals(
            "zh-Hant",
            FeedDigest.resolveFeedSpaceDefaultLang(
                spaceSummaryLang = "",
                profileLang = "",
                deviceLang = "en",
                platforms = listOf("ptt", "dcard"),
            ),
        )
    }

    @Test
    fun pr140And141HardenedDestructiveAndHostedShortMediaRules() {
        val destructiveUrls = listOf(
            "https://drrop.cc/d/SecretDeleteToken",
            "https://drrop.cc./d/SecretDeleteToken",
            "https://drrop.cc/d%2fSecretDeleteToken",
            "https://drrop.cc/%64/SecretToken%ZZ",
            "https://drrop.cc/d%2fSecretToken%ZZ",
            "https://drrop.cc/%2564/SecretToken",
            "https://drrop.cc/d%252fSecretToken",
            "https://drrop.cc/d%5cSecretToken",
            "https://drrop.cc/delete.php?id=abc",
            "https://oktw.cc/del.php?t=abc",
            "https://drrop.cc/d.php?t=1",
            "https://drrop.cc/delete_file/abc",
            "https://drrop.cc/delete-item/abc",
            "https://drrop.cc/del_token/abc",
            "https://drrop.cc/d;v=1/SecretToken",
            "https://drrop.cc/v/AbCd123?action=%64elete",
            "https://drrop.cc/v/AbCd123?%64elete=1",
            "https://drrop.cc/v/AbCd123?delete",
            "https://drrop.cc/v/AbCd123?delete_token=xyz",
            "https://drrop.cc/v/AbCd123?del_key=xyz",
            "https://drrop.cc/v/AbCd123?do=delete",
            "https://drrop.cc/v/AbCd123?act=delete",
            "https://drrop.cc/v/AbCd123?method=delete",
            "https://drrop.cc/#/d/SecretToken",
            "https://drrop.cc/v/AbCd123#/delete/SecretToken",
            "https://drrop.cc/v/AbCd123#action=delete",
            "https://drrop.cc/delete。",
            "https://oktw.cc/delete)",
            "https://drrop.cc/d/SecretToken.jpg",
            "https://oktw.cc/delete/abc.png",
            "https://drrop.cc/v/abc.jpg?delete=1",
            "https://cdn.drrop.cc/d/SecretToken.jpg",
            "https://meee.com.tw/delete",
            "https://m.drrop.cc/d/SecretToken",
            "https://m.oktw.cc/delete/abc",
        )
        for (url in destructiveUrls) {
            assertTrue(ShortMediaLink.isDestructiveUrl(url), "Expected destructive: $url")
            assertTrue(ShortMediaLink.isHostedUrl(url), "Expected hosted-suppressed: $url")
            assertNull(ShortMediaLink.parse(url), "Expected parse null: $url")
            assertNull(FeedDisplay.resolveInlineImageUrl(url), "Expected inline image null: $url")
        }

        val safeNonDestructive = listOf(
            "https://drrop.cc/v/AbCd123",
            "https://oktw.cc/OkDemo1",
            "https://drrop.cc/d_Ab12",
            "https://drrop.cc/del_9x",
            "https://oktw.cc/edition1",
        )
        for (url in safeNonDestructive) {
            assertFalse(ShortMediaLink.isDestructiveUrl(url), "Expected non-destructive: $url")
        }

        // PR #140 hosted-suppressed URLs (default suppress across drrop/oktw/lurl/myppt/risu & site assets)
        val hostedSuppressed = listOf(
            "https://oktw.cc/img/og.png",
            "https://oktw.cc/oktw-preview.jpg",
            "https://cdn.oktw.cc/share.jpg",
            "https://i.oktw.cc/uploads/photo2.webp",
            "https://drrop.cc/images/og.png",
            "https://cdn.drrop.cc/images/photo1.jpg",
            "https://m.drrop.cc/v/AbCd123",
            "https://m.oktw.cc/OkDemo1",
            "https://ppt.cc/images/og.png",
            "https://i.meee.com.tw/assets/logo.png",
            "https://assets.meee.com.tw/card.png",
            "https://duk.tw/assets/og-card.png",
        )
        for (url in hostedSuppressed) {
            assertTrue(ShortMediaLink.isHostedUrl(url), "Expected hosted-suppressed: $url")
        }

        // Narrow direct-raster exemptions still allowed inline
        for (url in listOf(
            "https://ppt.cc/fAbC12x@.jpg",
            "https://meee.com.tw/XyZ987",
            "https://i.meee.com.tw/XyZ987.jpg",
            "https://duk.tw/Abc123.jpg",
        )) {
            assertFalse(ShortMediaLink.isHostedUrl(url), "Expected inline-allowed: $url")
        }

        // Trailing punctuation strips cleanly
        assertEquals("https://drrop.cc/v/AbCd123", ShortMediaLink.parse("https://drrop.cc/v/AbCd123》")?.canonicalUrl)
        assertEquals("https://oktw.cc/OkDemo1", ShortMediaLink.parse("https://oktw.cc/OkDemo1”")?.canonicalUrl)
        assertEquals("https://drrop.cc/v/AbCd123", ShortMediaLink.parse("https://drrop.cc/v/AbCd123}…")?.canonicalUrl)
    }

    @Test
    fun dcardStickerDetectionAndPttPreviewLineBreakPreservation() {
        assertTrue(FeedDisplay.isDcardStickerUrl("https://sticker-assets.dcard.tw/images/abc-123/orig.png"))
        assertTrue(FeedDisplay.isDcardStickerUrl("https://STICKER-ASSETS.DCARD.TW./images/xyz/full.webp"))
        assertTrue(FeedDisplay.isDcardStickerUrl("https://megapx-assets.dcard.tw/stickers/pack1/01.png"))
        assertFalse(FeedDisplay.isDcardStickerUrl("https://megapx-assets.dcard.tw/images/f59a4724-e40d-4ee9-b4fd-87062dbfa076/full.jpeg"))
        assertFalse(FeedDisplay.isDcardStickerUrl("https://evil-sticker-assets.dcard.tw.example/a.png"))
        assertFalse(FeedDisplay.isDcardStickerUrl("javascript:alert(1)"))

        // PR #137: feedPreviewExcerpt preserves original PTT line breaks by default (`reflowPtt = false`).
        val pttDoc = Doc.fromText("第一行沒有句點，\n第二行應該保留換行\n第三行內容")
        val preserved = FeedDisplay.feedPreviewExcerpt(pttDoc, platform = "ptt")
        assertTrue(preserved.contains("\n"), "Expected PTT preview to preserve original line breaks: $preserved")
        assertEquals("第一行沒有句點，\n第二行應該保留換行\n第三行內容", preserved)
    }

    @Test
    fun photoPeoplePartitioningAndEncryptionScopeIsolation() {
        val vec = FloatArray(128) { if (it == 0) 1f else 0f }
        val desc = PhotoPeople.encodeDescriptor(vec)
        val encVaults = setOf("v-enc-1", "v-enc-2")
        val scopeFn: (String) -> String? = { vid -> if (vid in encVaults) vid else null }

        // Assign identical face vector across open vault, enc-1, and enc-2 -> must stay 3 separate people!
        val d1 = PhotoPeople.assignFacesToPeople(
            existing = PhotoPeople.EMPTY,
            newFaces = listOf(
                NewDetectedFace("f-open", "p-open", "v-open", FaceBox(0f, 0f, 0.2f, 0.2f), desc, "data:a"),
                NewDetectedFace("f-enc1", "p-enc1", "v-enc-1", FaceBox(0f, 0f, 0.2f, 0.2f), desc, "data:b"),
                NewDetectedFace("f-enc2", "p-enc2", "v-enc-2", FaceBox(0f, 0f, 0.2f, 0.2f), desc, "data:c"),
            ),
            scannedPhotoIds = listOf("p-open", "p-enc1", "p-enc2", "p-enc1-empty"),
            vaultScopeOf = scopeFn,
        )
        assertEquals(3, d1.people.size, "Encrypted vaults must never cluster into open-space or sibling encrypted-vault people")

        val openPersonId = d1.faces.first { it.id == "f-open" }.personId
        val enc1PersonId = d1.faces.first { it.id == "f-enc1" }.personId
        val enc2PersonId = d1.faces.first { it.id == "f-enc2" }.personId

        // Cross-scope merges are rejected.
        assertFalse(PhotoPeople.canMergePeople(d1, openPersonId, enc1PersonId, scopeFn))
        assertFalse(PhotoPeople.canMergePeople(d1, enc1PersonId, enc2PersonId, scopeFn))
        assertEquals(d1, PhotoPeople.mergePeople(d1, openPersonId, enc1PersonId, vaultScopeOf = scopeFn))

        // Subset & excluding cleanly partition encrypted vault faces AND scanned IDs (even 0-face photos!).
        val enc1Subset = PhotoPeople.subset(d1, setOf("v-enc-1"), scannedInVaults = setOf("p-enc1", "p-enc1-empty"))
        assertEquals(listOf("f-enc1"), enc1Subset.faces.map { it.id })
        assertTrue("p-enc1-empty" in enc1Subset.scanned)
        assertFalse("p-open" in enc1Subset.scanned)

        val openOnly = PhotoPeople.excluding(d1, encVaults, photoIdsToDrop = setOf("p-enc1", "p-enc1-empty", "p-enc2"))
        assertEquals(listOf("f-open"), openOnly.faces.map { it.id })
        assertEquals(listOf("p-open"), openOnly.scanned)

        // Merging restores the unlocked encrypted vault cleanly.
        val restored = PhotoPeople.merging(openOnly, enc1Subset)
        assertEquals(setOf("f-open", "f-enc1"), restored.faces.map { it.id }.toSet())
        assertTrue("p-enc1-empty" in restored.scanned)
    }

    @Test
    fun codeHighlightExposesAll26WebLanguagesAndCanonicalResolution() {
        assertEquals(26, CodeHighlight.allLanguages.size)
        assertTrue(CodeHighlight.allLanguages.any { it.id == "plaintext" && it.label == "Plain text" })
        assertTrue(CodeHighlight.allLanguages.any { it.id == "kotlin" && it.label == "Kotlin" })
        assertEquals("javascript", CodeHighlight.canonicalLanguage("js"))
        assertEquals("typescript", CodeHighlight.canonicalLanguage("tsx"))
        assertEquals("plaintext", CodeHighlight.canonicalLanguage("txt"))
        assertEquals("bash", CodeHighlight.canonicalLanguage("zsh"))
        assertNull(CodeHighlight.canonicalLanguage("zig"))
        assertEquals("zig", CodeHighlight.languageLabel("zig"))
        assertNull(CodeHighlight.languageLabel(null))
    }
}
