package dev.notesapp.core

import kotlinx.coroutines.runBlocking
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

class Parity130135CoreTest {

    @Test
    fun parsesDrropAndOktwShortMediaRoutesWithFullDisplayPath() {
        val drropTwoSeg = listOf(
            "https://drrop.cc/v/abc123" to "drrop.cc/v/abc123",
            "https://www.drrop.cc/l/Link99" to "drrop.cc/l/Link99",
            "https://drrop.cc/f/file_1" to "drrop.cc/f/file_1",
            "https://drrop.cc/i/img-2" to "drrop.cc/i/img-2",
            "https://drrop.cc/p/pic3" to "drrop.cc/p/pic3",
            "https://drrop.cc/s/shr4" to "drrop.cc/s/shr4",
            "https://drrop.cc/a/alb5" to "drrop.cc/a/alb5",
        )
        for ((url, expectedDisplay) in drropTwoSeg) {
            val m = ShortMediaLink.parse(url)
            assertNotNull(m, "Expected drrop route to parse: $url")
            assertEquals("drrop.cc", m.host)
            assertEquals("https://$expectedDisplay", m.canonicalUrl)
            assertEquals(expectedDisplay, m.displayPath)
        }

        val drropSingle = ShortMediaLink.parse("https://drrop.cc/abc123")
        assertNotNull(drropSingle)
        assertEquals("drrop.cc/abc123", drropSingle.displayPath)

        val oktw = ShortMediaLink.parse("https://www.oktw.cc/xyz789")
        assertNotNull(oktw)
        assertEquals("oktw.cc", oktw.host)
        assertEquals("https://oktw.cc/xyz789", oktw.canonicalUrl)
        assertEquals("oktw.cc/xyz789", oktw.displayPath)

        val meee = ShortMediaLink.parse("https://meee.com.tw/a/album99")
        assertNotNull(meee)
        assertEquals("meee.com.tw/a/album99", meee.displayPath)
    }

    @Test
    fun blocksDestructiveDeleteUrlsAcrossParseHostedInlineImageAndServerApi() {
        val destructive = listOf(
            "https://drrop.cc/d/secretDeleteToken",
            "https://www.drrop.cc/d/secretDeleteToken",
            "https://drrop.cc/%64/secretDeleteToken",
            "https://drrop.cc/v/abc123?action=delete",
            "https://drrop.cc/v/abc123?delete=1",
            "https://drrop.cc/v/abc123?cmd=revoke",
            "https://oktw.cc/delete/abc123",
            "https://oktw.cc/manage/abc123",
            "https://lurl.cc/remove/abc123",
            "https://sub.drrop.cc/destroy/abc123",
            "https://drrop.cc/d/token.jpg",
            "https://oktw.cc/delete/pic.png",
            "https://drrop.cc/d/token%ZZ",
            "https://drrop.cc/%64/token%ZZ",
            "https://drrop.cc/d/token?note=a b",
            "https://drrop.cc\\d\\token",
            "https://sub_1.drrop.cc/d/token",
        )
        val api = ServerApi("http://127.0.0.1:1", "tok")
        for (url in destructive) {
            assertTrue(ShortMediaLink.isDestructiveUrl(url), "Expected destructive URL flagged: $url")
            assertNull(ShortMediaLink.parse(url), "Expected destructive URL rejected by parse(): $url")
            assertNull(FeedDisplay.resolveInlineImageUrl(url), "Expected destructive URL rejected by resolveInlineImageUrl(): $url")
            assertNull(PttFeeds.normalizeImageUrl(url), "Expected destructive URL rejected by PttFeeds.normalizeImageUrl(): $url")
            val unfurlErr = runCatching { runBlocking { api.unfurl(url) } }.exceptionOrNull()
            assertTrue(unfurlErr is IllegalArgumentException, "Expected unfurl() to fail closed for $url")
            val fetchErr = runCatching { runBlocking { api.fetchPicture(url) } }.exceptionOrNull()
            assertTrue(fetchErr is IllegalArgumentException, "Expected fetchPicture() to fail closed for $url")
            val resolveErr = runCatching { runBlocking { api.resolveShortMedia(url) } }.exceptionOrNull()
            assertTrue(resolveErr is IllegalArgumentException, "Expected resolveShortMedia() to fail closed for $url")
        }

        // Unrelated non-short-media hosts with `/d/` or `/delete` must NOT be misclassified.
        assertFalse(ShortMediaLink.isDestructiveUrl("https://docs.google.com/document/d/abc123/edit"))
        assertFalse(ShortMediaLink.isDestructiveUrl("https://example.com/delete/123"))
    }

    @Test
    fun rejectsCrossSchemePortsAndReservedCodesAndPreservesCdnRasterImages() {
        // Cross-scheme and non-default ports are rejected; default scheme ports remain accepted.
        assertNull(ShortMediaLink.parse("https://lurl.cc:80/abc123"))
        assertNull(ShortMediaLink.parse("http://lurl.cc:443/abc123"))
        assertNull(ShortMediaLink.parse("https://drrop.cc:8080/v/abc123"))
        assertNotNull(ShortMediaLink.parse("https://drrop.cc:443/v/abc123"))
        assertNotNull(ShortMediaLink.parse("http://oktw.cc:80/abc123"))

        // Reserved codes are rejected on both 1-segment and 2-segment routes.
        assertNull(ShortMediaLink.parse("https://drrop.cc/v/delete"))
        assertNull(ShortMediaLink.parse("https://meee.com.tw/a/admin"))
        assertNull(ShortMediaLink.parse("https://oktw.cc/dashboard"))

        // PR #140 default-suppress: drrop/oktw subdomains are hosted-suppressed; narrow direct-raster exemptions kept for ppt/meee/duk.
        assertTrue(ShortMediaLink.isHostedUrl("https://cdn.drrop.cc/images/a.jpg"))
        assertTrue(ShortMediaLink.isHostedUrl("https://i.oktw.cc/a.webp"))
        assertFalse(ShortMediaLink.isHostedUrl("https://ppt.cc/fAbCd@.jpg"))
        assertFalse(ShortMediaLink.isHostedUrl("https://i.meee.com.tw/abc123.jpg"))
        assertFalse(ShortMediaLink.isHostedUrl("https://duk.tw/Abc123.jpg"))
        assertTrue(ShortMediaLink.isHostedUrl("https://drrop.cc/images/og.png"))
        assertTrue(ShortMediaLink.isHostedUrl("https://drrop.cc/v/abc123"))
        assertTrue(ShortMediaLink.isHostedUrl("https://oktw.cc/abc123"))
        assertTrue(ShortMediaLink.isHostedUrl("https://ppt.cc/static/logo.png"))
    }

    @Test
    fun feedCardAiDeserializesDetailSummaryWithBackwardCompatibleDefault() {
        val raw = """
            {
              "enrichments": [
                {
                  "cardId": "c1",
                  "vaultId": "v1",
                  "lang": "en",
                  "labels": ["Tech"],
                  "summary": "1-line TL;DR",
                  "detailSummary": "Point 1\nPoint 2",
                  "kind": "deep-dive",
                  "quality": 4
                },
                {
                  "cardId": "c2",
                  "vaultId": "v1",
                  "summary": "Legacy summary only"
                }
              ]
            }
        """.trimIndent()
        val parsed = json.decodeFromString(FeedDigestStateResponse.serializer(), raw)
        assertEquals(2, parsed.enrichments.size)
        assertEquals("1-line TL;DR", parsed.enrichments[0].summary)
        assertEquals("Point 1\nPoint 2", parsed.enrichments[0].detailSummary)
        assertEquals("Legacy summary only", parsed.enrichments[1].summary)
        assertEquals("", parsed.enrichments[1].detailSummary)
    }
}
