import Foundation
import Testing
@testable import NotesKit

@Suite("PttFeeds")
struct PttFeedsTests {
    @Test("Normalizes PTT board names and validates article URLs")
    func boardAndArticleValidation() {
        #expect(PttFeeds.normalizeBoardName("Gossiping") == "Gossiping")
        #expect(PttFeeds.normalizeBoardName("https://www.ptt.cc/bbs/Soft_Job/index.html") == "Soft_Job")
        #expect(PttFeeds.normalizeBoardName("www.ptt.cc/bbs/Stock/index.html") == "Stock")
        #expect(PttFeeds.normalizeBoardName("https://www.ptt.cc/atom/Stock.xml") == "Stock")
        #expect(PttFeeds.normalizeBoardName("/bbs/home-sale/index.html") == "home-sale")
        #expect(PttFeeds.normalizeBoardName("https://www.ptt.cc/bbs/Soft_Job/M.1765872000.A.777.html") == "Soft_Job")
        #expect(PttFeeds.normalizeBoardName("www.ptt.cc/bbs/Stock/G.1765872000.A.ABC.html") == "Stock")
        #expect(PttFeeds.normalizeBoardName("/bbs/Stock/M.1765872000.A.123.html?from=feed#top") == "Stock")
        #expect(PttFeeds.normalizeBoardName("https://www.ptt.cc/bbs/Stock/other.html") == nil)
        #expect(PttFeeds.normalizeBoardName("https://evil.example.com/bbs/Stock/M.1765872000.A.123.html") == nil)
        #expect(PttFeeds.normalizeBoardName("https://evil.example.com/bbs/Stock/index.html") == nil)
        #expect(PttFeeds.normalizeBoardName("evil.example.com/bbs/Stock/index.html") == nil)
        #expect(PttFeeds.normalizeBoardName("股板") == nil)
        #expect(PttFeeds.normalizeBoardName("../etc") == nil)
        #expect(PttFeeds.safeHttpURL("https://") == nil)
        #expect(PttFeeds.safeHttpURL("javascript:alert(1)") == nil)
        #expect(PttFeeds.safeHttpURL("https://www.ptt.cc/bbs/Stock/index.html") != nil)

        #expect(PttFeeds.isValidArticleURL("https://www.ptt.cc/bbs/Soft_Job/M.1765872000.A.777.html"))
        #expect(!PttFeeds.isValidArticleURL("https://evil.example.com/bbs/Soft_Job/M.1765872000.A.777.html"))
        #expect(!PttFeeds.isValidArticleURL("https://www.ptt.cc/bbs/Soft_Job/index.html"))
    }

    @Test("Formats push labels, tones, author IDs, and decodes Card.feed")
    func cardFeedAndFormatting() throws {
        #expect(PttFeeds.extractAuthorId("opdev (原PO工程師)") == "opdev")
        #expect(PttFeeds.formatPushLabel(105) == "爆")
        #expect(PttFeeds.formatPushLabel(42) == "42")
        #expect(PttFeeds.formatPushLabel(-35) == "X3")
        #expect(PttFeeds.pushTone(label: "爆", score: 105) == .boom)
        #expect(PttFeeds.pushTone(label: "42", score: 42) == .hot)
        #expect(PttFeeds.pushTone(label: "X2", score: -25) == .boo)

        let raw = """
        {
          "type": "note",
          "title": "[請益] 面試心得",
          "content": {"type": "doc", "content": []},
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
        """
        let decoded = try JSONDecoder().decode([String: JSONValue].self, from: Data(raw.utf8))
        let card = Card(id: "c1", vaultId: "v1", updatedAt: 1, deleted: false, seq: 1, payload: decoded)
        let feed = try #require(card.feed)
        #expect(feed.platform == "ptt")
        #expect(feed.platformLabel == "PTT")
        #expect(PttFeeds.platformLabel("dcard") == "Dcard")
        #expect(PttFeeds.platformLabel("Dcard") == "Dcard")
        #expect(feed.pttBoard == "Soft_Job")
        #expect(feed.pttPushLabel == "爆")
        #expect(feed.pttPushScore == 105)
        #expect(feed.pttCommentCount == 120)
        #expect(feed.isPttArticle)
    }

    @Test("Decodes PttCommentsResponse and PttCommentsSummaryResponse payloads")
    func responseDecoding() throws {
        let commentsJSON = """
        {
          "board": "Stock",
          "articleId": "M.1765872000.A.123",
          "url": "https://www.ptt.cc/bbs/Stock/M.1765872000.A.123.html",
          "author": "op (原PO)",
          "authorId": "op",
          "title": "[情報] 盤中快訊",
          "publishedAt": 1765872000000,
          "pushCount": 10,
          "booCount": 2,
          "arrowCount": 3,
          "netScore": 8,
          "pushLabel": "8",
          "comments": [{"tag": "推", "userId": "alice", "content": "太神了", "time": "12/16 11:00"}],
          "fetchedAt": 1765872100000,
          "cached": false,
          "source": "bbs"
        }
        """
        let comments = try JSONDecoder().decode(PttCommentsResponse.self, from: Data(commentsJSON.utf8))
        #expect(comments.board == "Stock")
        #expect(comments.source == "bbs")
        #expect(comments.comments.count == 1)
        #expect(comments.comments[0].userId == "alice")

        let summaryJSON = """
        {
          "summary": "整體看多",
          "highlights": ["alice 稱讚"],
          "contrarian": "部分人觀望",
          "commentCount": 15,
          "usage": {"used": 2, "limit": 100, "remaining": 98, "resetsAt": "2026-12-17T00:00:00Z"}
        }
        """
        let summary = try JSONDecoder().decode(PttCommentsSummaryResponse.self, from: Data(summaryJSON.utf8))
        #expect(summary.summary == "整體看多")
        #expect(summary.commentCount == 15)
        #expect(summary.usage.used == 2)
    }

    @Test("Extracts PTT title tags, Re:/Fw: series keys, and inline comment media")
    func titleTagsSeriesAndMedia() {
        #expect(PttFeeds.extractTitleTag("Re: [標的] 2330 台積電多") == "標的")
        #expect(PttFeeds.extractTitleTag("Fw: [情報] 特價") == "情報")
        #expect(PttFeeds.extractTitleTag("No bracket") == nil)

        let k1 = PttFeeds.normalizeSeriesKey(board: "Stock", title: "[標的] 2330 台積電多")
        let k2 = PttFeeds.normalizeSeriesKey(board: "stock", title: "Re: [標的] 2330   台積電多")
        #expect(k1 == k2)
        #expect(k1 == "stock::[標的] 2330 台積電多")

        let media = PttFeeds.extractCommentMedia(
            "圖https://imgur.com/AbCd123，超猛！看https://meee.com.tw/XyZ98765。影https://youtu.be/dQw4w9WgXcQ，笑死"
        )
        #expect(media.images.map(\.absoluteString) == [
            "https://i.imgur.com/AbCd123.jpg",
            "https://i.meee.com.tw/XyZ98765.jpg",
        ])
        #expect(media.youtubeURLs.map(\.absoluteString) == ["https://www.youtube.com/watch?v=dQw4w9WgXcQ"])
        #expect(PttFeeds.normalizeImageURL("https://imgur.com/a/album123") == nil)

        #expect(PttFeeds.normalizeRedditSubreddit("r/LocalLLaMA") == "LocalLLaMA")
        #expect(PttFeeds.normalizeRedditSubreddit("/r/programming/") == "programming")
        #expect(PttFeeds.normalizeRedditSubreddit("https://www.reddit.com/r/programming/hot/") == "programming")
        #expect(PttFeeds.normalizeRedditSubreddit("https://old.reddit.com/r/rust") == "rust")
        #expect(PttFeeds.normalizeRedditSubreddit("https://m.reddit.com/r/swift/") == "swift")
        #expect(PttFeeds.normalizeRedditSubreddit("https://evil.test/r/foo") == nil)
        #expect(PttFeeds.normalizeRedditSubreddit("evil/r/foo") == nil)
        #expect(PttFeeds.normalizeRedditSubreddit("foo/bar") == nil)

        #expect(PttFeeds.normalizeFeedURL("@3blue1brown", presetId: "youtube")?.absoluteString == "https://www.youtube.com/@3blue1brown")
        #expect(PttFeeds.normalizeFeedURL("javascript:123", presetId: "rss") == nil)
        #expect(PttFeeds.normalizeFeedURL("https://user:pass@example.com/feed", presetId: "rss") == nil)
        #expect(PttFeeds.normalizeFeedURL("http://localhost/feed", presetId: "rss") == nil)
        #expect(PttFeeds.normalizeFeedURL("https://example.com/@notyt", presetId: "youtube") == nil)

        #expect(PttFeeds.suggestFeedSpaceName(presetId: "ptt", pttBoard: "Stock") == "PTT Stock")
        #expect(PttFeeds.suggestFeedSpaceName(presetId: "reddit", subreddit: "r/rust") == "r/rust")
        #expect(PttFeeds.suggestFeedSpaceName(presetId: "youtube", url: "https://www.youtube.com/@3blue1brown") == "YouTube @3blue1brown")
        #expect(PttFeeds.suggestFeedSpaceName(presetId: "youtube", url: "@3blue1brown") == "YouTube @3blue1brown")
    }
}
