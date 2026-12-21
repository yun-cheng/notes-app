package dev.notesapp.core

import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

class PttFeedsTest {
    @Test
    fun normalizesBoardsArticleUrlsPushLabelsAndCardFeedMetadata() {
        assertEquals("Gossiping", PttFeeds.normalizeBoardName("Gossiping"))
        assertEquals("Soft_Job", PttFeeds.normalizeBoardName("https://www.ptt.cc/bbs/Soft_Job/index.html"))
        assertEquals("Stock", PttFeeds.normalizeBoardName("www.ptt.cc/bbs/Stock/index.html"))
        assertEquals("Stock", PttFeeds.normalizeBoardName("https://www.ptt.cc/atom/Stock.xml"))
        assertEquals("home-sale", PttFeeds.normalizeBoardName("/bbs/home-sale/index.html"))
        assertEquals("Soft_Job", PttFeeds.normalizeBoardName("https://www.ptt.cc/bbs/Soft_Job/M.1765872000.A.777.html"))
        assertEquals("Stock", PttFeeds.normalizeBoardName("www.ptt.cc/bbs/Stock/G.1765872000.A.ABC.html"))
        assertEquals("Stock", PttFeeds.normalizeBoardName("/bbs/Stock/M.1765872000.A.123.html?from=feed#top"))
        assertNull(PttFeeds.normalizeBoardName("https://www.ptt.cc/bbs/Stock/other.html"))
        assertNull(PttFeeds.normalizeBoardName("https://evil.example.com/bbs/Stock/M.1765872000.A.123.html"))
        assertNull(PttFeeds.normalizeBoardName("https://evil.example.com/bbs/Stock/index.html"))
        assertNull(PttFeeds.normalizeBoardName("evil.example.com/bbs/Stock/index.html"))
        assertNull(PttFeeds.normalizeBoardName("../etc"))
        assertNull(PttFeeds.safeHttpUrl("https://"))
        assertNull(PttFeeds.safeHttpUrl("javascript:alert(1)"))
        assertEquals("https://www.ptt.cc/bbs/Stock/index.html", PttFeeds.safeHttpUrl("https://www.ptt.cc/bbs/Stock/index.html"))

        assertTrue(PttFeeds.isValidArticleUrl("https://www.ptt.cc/bbs/Soft_Job/M.1765872000.A.777.html"))
        assertFalse(PttFeeds.isValidArticleUrl("https://evil.example.com/bbs/Soft_Job/M.1765872000.A.777.html"))
        assertFalse(PttFeeds.isValidArticleUrl("https://www.ptt.cc/bbs/Soft_Job/index.html"))

        assertEquals("opdev", PttFeeds.extractAuthorId("opdev (原PO工程師)"))
        assertEquals("爆", PttFeeds.formatPushLabel(105))
        assertEquals("42", PttFeeds.formatPushLabel(42))
        assertEquals("X3", PttFeeds.formatPushLabel(-35))
        assertEquals(PttPushTone.BOOM, PttFeeds.pushTone("爆", 105))
        assertEquals(PttPushTone.HOT, PttFeeds.pushTone("42", 42))
        assertEquals(PttPushTone.BOO, PttFeeds.pushTone("X2", -25))

        val payload = Json.parseToJsonElement(
            """
            {
              "type": "note",
              "title": "[請益] 面試心得",
              "content": {"type":"doc","content":[]},
              "tags": [],
              "createdAt": 1765872000000,
              "feed": {
                "platform": "ptt",
                "source": "PTT Soft_Job",
                "author": "opdev (原PO)",
                "url": "https://www.ptt.cc/bbs/Soft_Job/M.1765872000.A.777.html",
                "pttBoard": "Soft_Job",
                "pttPushLabel": "爆",
                "pttPushScore": 105,
                "pttCommentCount": 120
              }
            }
            """.trimIndent(),
        ).jsonObject
        val card = Card(id = "c1", vaultId = "v1", updatedAt = 1L, deleted = false, seq = 1L, payload = payload)
        val feed = card.feed!!
        assertEquals("ptt", feed.platform)
        assertEquals("PTT", feed.platformLabel)
        assertEquals("Dcard", PttFeeds.platformLabel("dcard"))
        assertEquals("Dcard", PttFeeds.platformLabel("Dcard"))
        assertEquals("Soft_Job", feed.pttBoard)
        assertEquals("爆", feed.pttPushLabel)
        assertEquals(105, feed.pttPushScore)
        assertEquals(120, feed.pttCommentCount)
        assertTrue(feed.isPttArticle)
    }

    @Test
    fun serverApiCallsPttBoardCommentsAndSummarizeEndpoints() = runBlocking {
        val seen = mutableListOf<HttpRequest>()
        val api = ServerApi(
            site = "https://notes.example",
            token = "tok",
            transport = Transport { req ->
                seen.add(req)
                val body = when {
                    req.url.endsWith("/api/vaults/v1/feeds") && req.method == "POST" ->
                        """{"feed":{"id":"f1","vaultId":"v1","kind":"rss","platform":"ptt","url":"https://www.ptt.cc/bbs/Stock/index.html#minPush=30","title":"PTT Stock (≥30推)","intervalMinutes":30,"lastItemCount":4},"imported":4,"skipped":0}"""
                    req.url.contains("/api/feeds/ptt/comments?cardId=c1&refresh=1") ->
                        """{"board":"Stock","articleId":"M.1765872000.A.123","url":"https://www.ptt.cc/bbs/Stock/M.1765872000.A.123.html","author":"op (原PO)","authorId":"op","title":"[情報] 盤中快訊","pushCount":10,"booCount":2,"arrowCount":3,"netScore":8,"pushLabel":"8","comments":[{"tag":"推","userId":"alice","content":"太神了","time":"12/16 11:00"}],"fetchedAt":1765872100000,"cached":false}"""
                    req.url.endsWith("/api/feeds/ptt/comments/summarize") ->
                        """{"summary":"整體看多","highlights":["alice 稱讚"],"contrarian":"部分人觀望","commentCount":15,"usage":{"used":2,"limit":100,"remaining":98,"resetsAt":"2026-12-17T00:00:00Z"}}"""
                    else -> """{}"""
                }
                HttpResponse(200, body.toByteArray())
            },
        )

        val created = api.createPttBoardFeed("v1", "Stock", minPush = 30, skipAnnouncements = true)
        assertEquals("ptt", created.feed.platform)
        assertEquals(4, created.imported)

        val comments = api.pttComments("c1", refresh = true)
        assertEquals("Stock", comments.board)
        assertEquals(1, comments.comments.size)
        assertEquals("alice", comments.comments[0].userId)

        val summary = api.summarizePttComments("c1", lang = "zh-Hant")
        assertEquals("整體看多", summary.summary)
        assertEquals(15, summary.commentCount)
        assertEquals(3, seen.size)
    }

    @Test
    fun extractsTitleTagsSeriesKeysAndCommentMedia() {
        assertEquals("標的", PttFeeds.extractTitleTag("Re: [標的] 2330 台積電多"))
        assertEquals("情報", PttFeeds.extractTitleTag("Fw: [情報] 限時折扣"))
        assertNull(PttFeeds.extractTitleTag("Plain title"))

        val k1 = PttFeeds.normalizeSeriesKey("Stock", "[標的] 2330 台積電多")
        val k2 = PttFeeds.normalizeSeriesKey("stock", "Re: [標的] 2330   台積電多")
        assertEquals(k1, k2)
        assertEquals("stock::[標的] 2330 台積電多", k1)

        val media = PttFeeds.extractCommentMedia(
            "看圖 https://imgur.com/AbCd123 和 https://meee.com.tw/XyZ98765 影片 https://youtu.be/dQw4w9WgXcQ",
        )
        assertEquals(
            listOf("https://i.imgur.com/AbCd123.jpg", "https://i.meee.com.tw/XyZ98765.jpg"),
            media.images,
        )
        assertEquals(listOf("https://www.youtube.com/watch?v=dQw4w9WgXcQ"), media.youtubeUrls)
        assertNull(PttFeeds.normalizeImageUrl("https://imgur.com/a/album123"))

        assertEquals("LocalLLaMA", PttFeeds.normalizeRedditSubreddit("r/LocalLLaMA"))
        assertEquals("programming", PttFeeds.normalizeRedditSubreddit("/r/programming/"))
        assertEquals("programming", PttFeeds.normalizeRedditSubreddit("https://www.reddit.com/r/programming/hot/"))
        assertEquals("rust", PttFeeds.normalizeRedditSubreddit("https://old.reddit.com/r/rust"))
        assertEquals("kotlin", PttFeeds.normalizeRedditSubreddit("https://m.reddit.com/r/kotlin/"))
        assertNull(PttFeeds.normalizeRedditSubreddit("https://evil.test/r/foo"))
        assertNull(PttFeeds.normalizeRedditSubreddit("evil/r/foo"))
        assertNull(PttFeeds.normalizeRedditSubreddit("foo/bar"))

        assertEquals("https://www.youtube.com/@3blue1brown", PttFeeds.normalizeFeedUrl("@3blue1brown", "youtube"))
        assertNull(PttFeeds.normalizeFeedUrl("javascript:123", "rss"))
        assertNull(PttFeeds.normalizeFeedUrl("https://user:pass@example.com/feed", "rss"))
        assertNull(PttFeeds.normalizeFeedUrl("http://localhost/feed", "rss"))
        assertNull(PttFeeds.normalizeFeedUrl("https://example.com/@notyt", "youtube"))

        assertEquals("PTT Stock", PttFeeds.suggestFeedSpaceName("ptt", pttBoard = "Stock"))
        assertEquals("r/rust", PttFeeds.suggestFeedSpaceName("reddit", subreddit = "r/rust"))
        assertEquals("YouTube @3blue1brown", PttFeeds.suggestFeedSpaceName("youtube", url = "https://www.youtube.com/@3blue1brown"))
        assertEquals("YouTube @3blue1brown", PttFeeds.suggestFeedSpaceName("youtube", url = "@3blue1brown"))
    }
}
