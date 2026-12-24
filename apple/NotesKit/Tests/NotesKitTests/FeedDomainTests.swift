#if canImport(Darwin)
import Darwin
#elseif canImport(Glibc)
import Glibc
#endif
import Foundation
import Testing
@testable import NotesKit

@Suite("FeedDomain Wave A")
struct FeedDomainTests {
    @Test("PttStyle parses ANSI SGR sequences, drops default f7 on plain bg, and merges nested spans")
    func pttStyleAnsiAndSanitize() {
        // Default white f7 without dark bg is dropped.
        #expect(PttStyleAttrs.sanitize(fg: "f7", bg: nil, hl: nil) == nil)
        #expect(PttStyleAttrs.sanitize(fg: "f7", bg: "b7", hl: nil) == PttStyleAttrs(fg: nil, bg: "b7", hl: nil))
        #expect(PttStyleAttrs.sanitize(fg: "f7", bg: "b4", hl: true) == PttStyleAttrs(fg: "f7", bg: "b4", hl: true))

        // Nested <span class="f7"> resets parent foreground color.
        let parent = PttStyleAttrs(fg: "f3", bg: "b4", hl: nil)
        let child = PttStyle.parseRawSpanClasses("ptt-f7 hl")
        #expect(PttStyle.merge(parent: parent, child: child) == PttStyleAttrs(fg: "f7", bg: "b4", hl: true))

        // ANSI SGR parsing (bright red, yellow on blue, reset, 256-color skip).
        let raw = "\u{001B}[1;31m爆\u{001B}[0m plain \u{001B}[33;44m公告\u{001B}[38;5;196m ok\u{001B}[0m"
        let lines = PttStyle.parseAnsiText(raw)
        #expect(lines.count == 1)
        #expect(lines[0].count == 3)
        #expect(lines[0][0] == PttStyledRun(text: "爆", style: PttStyleAttrs(fg: "f1", bg: nil, hl: true)))
        #expect(lines[0][1] == PttStyledRun(text: " plain ", style: nil))
        #expect(lines[0][2] == PttStyledRun(text: "公告 ok", style: PttStyleAttrs(fg: "f3", bg: "b4", hl: nil)))

        // TipTap mark round-trip.
        let mark = PttStyleAttrs(fg: "f6", bg: "b0", hl: true).jsonMark
        #expect(PttStyleAttrs(mark: mark) == PttStyleAttrs(fg: "f6", bg: "b0", hl: true))
    }

    @Test("PttReflow unwraps 80-col BBS hard breaks while preserving lists, URLs, ASCII art, and code blocks")
    func pttReflowBehavior() {
        #expect(PttReflow.displayWidth("abc中文") == 7)
        #expect(PttReflow.isShortKeyValuePrefix("時間：2026/12/21"))
        #expect(!PttReflow.isShortKeyValuePrefix("https://example.com"))

        // Structured ASCII art / box drawing is preserved.
        #expect(PttReflow.isStructuredBlock(["┌────┐", "│ HI │", "└────┘"]))
        #expect(PttReflow.isStructuredBlock(["ColA    ColB", "100     200"]))

        // Long wrapped CJK lines join seamlessly without spurious spaces.
        let longLine = String(repeating: "這是一個很長的中文段落測試", count: 3) // 72 cols
        #expect(PttReflow.shouldJoinLines(prevRaw: longLine, nextRaw: "延續上一行的結尾。", paraWrapCol: 72))
        // List item / URL / header / colon do NOT join.
        #expect(!PttReflow.shouldJoinLines(prevRaw: longLine, nextRaw: "1. 第一點清單項目", paraWrapCol: 72))
        #expect(!PttReflow.shouldJoinLines(prevRaw: longLine, nextRaw: "https://i.imgur.com/AbCd123.jpg", paraWrapCol: 72))
        #expect(!PttReflow.shouldJoinLines(prevRaw: "標題：", nextRaw: "後續內容", paraWrapCol: 72))
        // ASCII wrap inserts space; CJK wrap inserts empty string.
        #expect(PttReflow.joinSeparator(prevRaw: "Hello world", nextRaw: "continues here") == " ")
        #expect(PttReflow.joinSeparator(prevRaw: "今天天氣", nextRaw: "非常好") == "")

        // Full doc reflow unwraps paragraph hardBreak while leaving codeBlock untouched.
        let doc: JSONValue = .object([
            "type": .string("doc"),
            "content": .array([
                .object([
                    "type": .string("paragraph"),
                    "content": .array([
                        .object(["type": .string("text"), "text": .string(longLine)]),
                        .object(["type": .string("hardBreak")]),
                        .object(["type": .string("text"), "text": .string("接續文字。")]),
                    ]),
                ]),
                .object([
                    "type": .string("codeBlock"),
                    "content": .array([
                        .object(["type": .string("text"), "text": .string("\(longLine)\nkeep newline")]),
                    ]),
                ]),
            ]),
        ])
        let reflowed = PttReflow.reflowDoc(doc)
        let paraChildren = reflowed.objectValue?["content"]?.arrayValue?[0].objectValue?["content"]?.arrayValue ?? []
        #expect(!paraChildren.contains { $0.objectValue?["type"]?.stringValue == "hardBreak" })
        let codeText = reflowed.objectValue?["content"]?.arrayValue?[1].objectValue?["content"]?.arrayValue?[0].objectValue?["text"]?.stringValue
        #expect(codeText == "\(longLine)\nkeep newline")
    }

    @Test("Dcard CardFeedSource round-trips all dcard* fields, orders OP-pinned -> Popular -> All, and formats 紫爆")
    func dcardFullParity() throws {
        let raw = """
        {
          "platform": "dcard",
          "source": "Dcard 科技業",
          "author": "@tech_guru",
          "url": "https://www.dcard.tw/f/tech_job/p/256789012",
          "images": ["https://megapx-assets.dcard.tw/images/abcdef12-3456-7890-abcd-ef1234567890/full.jpeg"],
          "dcardForum": "tech_job",
          "dcardForumName": "科技業",
          "dcardLikeCount": 1250,
          "dcardCommentCount": 42,
          "dcardCollectionCount": 310,
          "dcardImpressions": 1200000,
          "dcardImpressionLabel": "120萬次曝光",
          "dcardAuthorGender": "M",
          "dcardAuthorAvatar": "https://megapx-assets.dcard.tw/images/avatar1/full.jpeg",
          "dcardTopics": ["面試", "外商"],
          "dcardQuotedPosts": [
            {"postId": "256700001", "url": "https://www.dcard.tw/f/tech_job/p/256700001", "title": "前篇心得", "forum": "tech_job", "likeCount": 88}
          ],
          "dcardComments": [
            {"floor": 1, "author": "國立臺灣大學", "content": "推分享", "likeCount": 2},
            {"floor": 2, "author": "@alice_dev", "authorKey": "persona:alice_dev", "content": "超實用", "likeCount": 25, "isPopular": true, "subCommentCount": 1, "subComments": [{"subFloor": 1, "author": "原PO", "content": "謝謝！", "isHost": true, "authorKey": "op"}]},
            {"floor": 3, "author": "原PO", "content": "補充連結在這裡", "isHost": true, "isPinned": true, "authorKey": "op"}
          ]
        }
        """
        let decoded = try JSONDecoder().decode(JSONValue.self, from: Data(raw.utf8))
        let feed = try #require(CardFeedSource(decoded))
        #expect(feed.isDcardPost)
        #expect(feed.dcardForum == "tech_job")
        #expect(feed.dcardForumName == "科技業")
        #expect(feed.dcardLikeCount == 1250)
        #expect(feed.dcardCollectionCount == 310)
        #expect(feed.dcardAuthorGender == .M)
        #expect(feed.dcardTopics == ["面試", "外商"])
        #expect(feed.dcardQuotedPosts.count == 1)
        #expect(feed.dcardComments.count == 3)
        #expect(feed.dcardComments[1].subComments.count == 1)

        // Round-trip through `.json` preserves every field.
        let roundTripped = try #require(CardFeedSource(feed.json))
        #expect(roundTripped == feed)

        // 紫爆 (>= 1,000,000 impressions)
        let viral = try #require(DcardFeeds.formatImpressionsDisplay(count: feed.dcardImpressions, rawLabel: feed.dcardImpressionLabel))
        #expect(viral.isViral)
        #expect(viral.compact == "120萬")
        #expect(viral.full == "120萬次曝光")
        let nonViral = try #require(DcardFeeds.formatImpressionsDisplay(count: 250_000, rawLabel: "25萬+次曝光"))
        #expect(!nonViral.isViral)
        #expect(nonViral.compact == "25萬+")

        // Comment ordering: OP-pinned (B3) -> Popular (B2) -> All remaining (B1), strictly deduplicated.
        let sections = DcardFeeds.orderComments(feed.dcardComments, sort: .dcard, filter: .all)
        #expect(sections.map(\.kind) == [.pinned, .popular, .all])
        #expect(sections[0].comments.map(\.floor) == [3])
        #expect(sections[1].comments.map(\.floor) == [2])
        #expect(sections[2].comments.map(\.floor) == [1])

        // Unique author guard: school names are NEVER grouped/blockable; OP and @persona are.
        #expect(DcardFeeds.uniqueCommentAuthorKey(isHost: false, authorKey: nil, author: "國立臺灣大學") == nil)
        #expect(DcardFeeds.uniqueCommentAuthorKey(isHost: false, authorKey: nil, author: "匿名") == nil)
        #expect(DcardFeeds.uniqueCommentAuthorKey(isHost: true, authorKey: nil, author: "國立臺灣大學") == "op")
        #expect(DcardFeeds.uniqueCommentAuthorKey(isHost: false, authorKey: "persona:alice_dev", author: "Alice") == "persona:alice_dev")

        // Avatar URL sanitizer rejects SVG, http:, and private hosts.
        #expect(DcardFeeds.sanitizeAvatarURL("https://megapx-assets.dcard.tw/images/a/full.jpeg") != nil)
        #expect(DcardFeeds.sanitizeAvatarURL("https://cdn.example.com/icon.svg") == nil)
        #expect(DcardFeeds.sanitizeAvatarURL("http://megapx-assets.dcard.tw/a.jpg") == nil)
        #expect(DcardFeeds.sanitizeAvatarURL("https://127.0.0.1/a.jpg") == nil)
    }

    @Test("FeedDisplay breadcrumbs, PTT comment merging, YouTube embeds, ShortMedia, and OPML")
    func displayMergingShortMediaAndOpml() {
        let pttFeed = CardFeedSource(platform: "ptt", source: "PTT Stock (≥30推)", author: "opdev (工程師)", pttBoard: "Stock", pttPushLabel: "爆", pttPushScore: 105)
        let headerAll = FeedDisplay.formatFeedHeader(pttFeed, currentSpaceName: "All News", title: "Re: [標的] 2330 台積電")
        #expect(headerAll.primary == "opdev")
        #expect(headerAll.destination == "PTT Stock")
        #expect(headerAll.category == "標的")
        let headerPtt = FeedDisplay.formatFeedHeader(pttFeed, currentSpaceName: "PTT", title: "[標的] 2330 台積電")
        #expect(headerPtt.destination == "Stock")
        let headerSame = FeedDisplay.formatFeedHeader(pttFeed, currentSpaceName: "PTT Stock", title: "[標的] 2330 台積電")
        #expect(headerSame.destination == nil)

        // PTT split comment merging: same-author `→` within 60s merges, separate `推` does NOT merge.
        let merged = FeedDisplay.mergePttComments([
            PttComment(tag: "推", userId: "alice", content: "這段話非常長一直寫滿整行快要到達PTT每行字數限制然後接著下一行", time: "12/20 14:25"),
            PttComment(tag: "→", userId: "alice", content: "繼續補充說明", time: "12/20 14:25"),
            PttComment(tag: "推", userId: "alice", content: "二推分開算", time: "12/20 14:25"),
        ], postCreatedAt: 1_797_700_000_000)
        #expect(merged.count == 2)
        #expect(merged[0].floor == 1 && merged[0].endFloor == 2 && merged[0].lineCount == 2)
        #expect(merged[0].content.contains("繼續補充說明"))
        #expect(merged[1].floor == 3 && merged[1].endFloor == 3)

        // YouTube Shorts & start timestamp parsing.
        let yt = FeedDisplay.parseYouTubeEmbed("https://youtu.be/dQw4w9WgXcQ?t=1m30s")
        #expect(yt?.videoId == "dQw4w9WgXcQ")
        #expect(yt?.startSeconds == 90)
        let ytShort = FeedDisplay.parseYouTubeEmbed("https://www.youtube.com/shorts/dQw4w9WgXcQ")
        #expect(ytShort?.isShort == true)

        // ShortMedia link parsing & Taiwan UTC+8 MMDD password candidates.
        #expect(ShortMediaLink.parse("https://lurl.cc/AbCd123")?.canonicalUrl == "https://lurl.cc/AbCd123")
        #expect(ShortMediaLink.parse("https://www.myppt.cc/XyZ987。")?.canonicalUrl == "https://myppt.cc/XyZ987")
        #expect(ShortMediaLink.parse("https://lurl.cc/login") == nil)
        #expect(ShortMediaLink.parse("https://myppt.cc/photo.png") == nil)
        // 2026-12-21T18:00:00Z = 2026-12-22 02:00 UTC+8 -> "1222"
        let msUtc: Int64 = 1_797_876_000_000
        let cands = ShortMediaLink.buildDatePasswordCandidates(postCreatedAt: msUtc, nowMs: msUtc)
        #expect(cands.first == "1222")
        #expect(cands.contains("1221"))

        // OPML parse + export round-trip with quoted `>`, XML entities, and SSRF filtering.
        let opmlXml = """
        <?xml version="1.0" encoding="UTF-8"?>
        <opml version="2.0">
          <body>
            <outline text="Tech &gt; AI">
              <outline type="rss" text="Acme &amp; Co" xmlUrl="https://blog.acme.example/rss.xml" />
              <outline type="rss" text="Local SSRF" xmlUrl="http://127.0.0.1/secret.xml" />
            </outline>
          </body>
        </opml>
        """
        let entries = FeedOpml.parse(opmlXml)
        #expect(entries.count == 1)
        #expect(entries[0].title == "Acme & Co")
        #expect(entries[0].folder == "Tech > AI")
        #expect(entries[0].url == "https://blog.acme.example/rss.xml")

        let exported = FeedOpml.build(title: "My Feeds", feeds: [
            SpaceFeedItem(id: "f1", vaultId: "v1", kind: "rss", platform: "rss", url: "https://blog.acme.example/rss.xml", title: "Acme & Co"),
        ])
        let reparsed = FeedOpml.parse(exported)
        #expect(reparsed.count == 1)
        #expect(reparsed[0].title == "Acme & Co")
    }

    @Test("FolderTab built-in Feeds tab separates Feed Spaces from Personal while All shows everything")
    func folderTabFeedsSeparation() {
        let personal = Vault(id: "v-personal", name: "Notes", owner_id: "u1", lock: .none, ai_access: .off, created_at: 1, pin: nil, hidden: false, role: .owner, members: 1)
        let shared = Vault(id: "v-shared", name: "Team", owner_id: "u1", lock: .none, ai_access: .off, created_at: 1, pin: nil, hidden: false, role: .owner, members: 3)
        let feedSpace = Vault(
            id: "v-feed",
            name: "PTT Stock",
            owner_id: "u1",
            lock: .none,
            ai_access: .off,
            created_at: 1,
            pin: nil,
            hidden: false,
            role: .owner,
            members: 1,
            chat: Vault.ChatSettings(feed: Vault.FeedSettings(enabled: true))
        )
        let all = [personal, shared, feedSpace]

        #expect(feedSpace.isFeedSpace)
        #expect(!personal.isFeedSpace)

        let tabs = FolderTab.tabs(all, [])
        #expect(tabs.map(\.id) == ["all", "feeds", "shared", "personal"])
        #expect(FolderTab.spaces(in: FolderTab.all, all, []).map(\.id) == ["v-personal", "v-shared", "v-feed"])
        #expect(FolderTab.spaces(in: FolderTab.feeds, all, []).map(\.id) == ["v-feed"])
        #expect(FolderTab.spaces(in: FolderTab.personal, all, []).map(\.id) == ["v-personal"])
        #expect(FolderTab.spaces(in: FolderTab.shared, all, []).map(\.id) == ["v-shared"])

        // FeedSettings validation clamps bounds matching server parseVaultChatSettings.
        let normalized = Vault.FeedSettings(
            enabled: true,
            defaultMode: "latest",
            retentionDays: 999, // invalid > 365 -> nil
            mutedKeywords: ["  Spoilers ", "spoilers"],
            mutedAuthors: ["@Alice", "alice"],
            calmMode: true,
            dcardBoards: ["tech_job", "科技業", "stock"],
            dcardPostsPerBoard: 20, // default omitted -> nil
            dcardAutoSyncMinutes: 45, // not in [0,30,60,180] -> nil
            dcardHotPrefetchLimit: 30
        ).normalized
        #expect(normalized?.enabled == true)
        #expect(normalized?.defaultMode == "latest")
        #expect(normalized?.retentionDays == nil)
        #expect(normalized?.mutedKeywords == ["Spoilers"])
        #expect(normalized?.mutedAuthors == ["Alice"])
        #expect(normalized?.dcardBoards == ["tech_job", "stock"])
        #expect(normalized?.dcardPostsPerBoard == nil)
        #expect(normalized?.dcardAutoSyncMinutes == nil)
        #expect(normalized?.dcardHotPrefetchLimit == 30)
    }

    @Test("FeedDigest per-board auto-summarize post & comments, source keys, Dcard RSSHub, and toggle state machine")
    func feedDigestAutoSummarizeParity() throws {
        #expect(FeedDigest.sanitizeSourceKeyList(["PTT:Stock", "ptt:stock", "  Dcard:Tech_Job  ", ""]) == [
            "ptt:stock",
            "dcard:tech_job",
        ])

        let stockFeed = CardFeedSource(
            platform: "ptt",
            source: "PTT Stock",
            url: "https://www.ptt.cc/bbs/Stock/M.1766000000.A.001.html",
            pttBoard: "Stock"
        )
        let gossipFeed = CardFeedSource(
            platform: "ptt",
            source: "PTT Gossiping",
            url: "https://www.ptt.cc/bbs/Gossiping/M.1766000000.A.002.html",
            pttBoard: "Gossiping"
        )
        let dcardFeed = CardFeedSource(
            platform: "dcard",
            source: "Dcard 科技業",
            url: "https://www.dcard.tw/f/tech_job/p/256789012",
            dcardForum: "tech_job"
        )

        #expect(FeedDigest.feedSourceKey(stockFeed) == "ptt:stock")
        #expect(FeedDigest.feedSourceKey(dcardFeed) == "dcard:tech_job")
        #expect(FeedDigest.feedSourceKey(CardFeedSource(platform: "reddit", source: "r/Swift")) == "reddit:swift")
        #expect(FeedDigest.feedSourceKey(CardFeedSource(platform: "rss", url: "https://www.stratechery.com/feed/")) == "rss:stratechery.com")
        #expect(FeedDigest.feedSourceKey(CardFeedSource(platform: "instagram", source: "IG")) == "instagram")

        #expect(FeedDigest.matchesAutoSourceFilter(stockFeed, selectedSources: []))
        #expect(FeedDigest.matchesAutoSourceFilter(stockFeed, selectedSources: ["ptt:stock"]))
        #expect(!FeedDigest.matchesAutoSourceFilter(gossipFeed, selectedSources: ["ptt:stock"]))
        // Bare platform keys (`ptt`, `dcard`) match any board on that platform.
        #expect(FeedDigest.matchesAutoSourceFilter(stockFeed, selectedSources: ["ptt"]))
        #expect(FeedDigest.matchesAutoSourceFilter(dcardFeed, selectedSources: ["dcard"]))
        #expect(!FeedDigest.matchesAutoSourceFilter(stockFeed, selectedSources: ["dcard"]))

        // Comments auto-summarize (min 5 comments).
        let commentProfile = FeedTasteProfile(autoSummarizeComments: true, autoSummarizeSources: ["ptt:stock"])
        #expect(FeedDigest.shouldAutoSummarizeComments(profile: commentProfile, feed: stockFeed, commentCount: 5))
        #expect(!FeedDigest.shouldAutoSummarizeComments(profile: commentProfile, feed: stockFeed, commentCount: 4))
        #expect(!FeedDigest.shouldAutoSummarizeComments(profile: commentProfile, feed: gossipFeed, commentCount: 50))
        #expect(FeedDigest.shouldAutoSummarizeComments(profile: FeedTasteProfile(autoSummarizeComments: true, autoSummarizeSources: []), feed: gossipFeed, commentCount: 10))
        #expect(!FeedDigest.shouldAutoSummarizeComments(profile: FeedTasteProfile(autoSummarizeComments: false, autoSummarizeSources: []), feed: stockFeed, commentCount: 50))

        // Post auto-summarize (min 120 chars).
        let postProfile = FeedTasteProfile(autoSummarizePosts: true, autoSummarizePostSources: ["ptt:stock"])
        #expect(FeedDigest.shouldAutoSummarizePost(profile: postProfile, feed: stockFeed, textLength: 120))
        #expect(!FeedDigest.shouldAutoSummarizePost(profile: postProfile, feed: stockFeed, textLength: 119))
        #expect(!FeedDigest.shouldAutoSummarizePost(profile: postProfile, feed: gossipFeed, textLength: 400))
        #expect(FeedDigest.shouldAutoSummarizePost(profile: FeedTasteProfile(autoSummarizePosts: true, autoSummarizePostSources: []), feed: gossipFeed, textLength: 150))
        #expect(!FeedDigest.shouldAutoSummarizePost(profile: FeedTasteProfile(autoSummarizePosts: false, autoSummarizePostSources: []), feed: stockFeed, textLength: 500))
        #expect(!FeedDigest.shouldAutoSummarizePost(profile: postProfile, feed: stockFeed, textLength: -10))
        #expect(!FeedDigest.shouldAutoSummarizePost(profile: nil, feed: stockFeed, textLength: 500))

        // isSourceAutoSummarizeEnabled + bare platform matching.
        #expect(!FeedDigest.isSourceAutoSummarizeEnabled(enabled: false, selectedSources: [], sourceKey: "ptt:stock"))
        #expect(FeedDigest.isSourceAutoSummarizeEnabled(enabled: true, selectedSources: [], sourceKey: "ptt:stock"))
        #expect(FeedDigest.isSourceAutoSummarizeEnabled(enabled: true, selectedSources: ["ptt:stock"], sourceKey: "ptt:stock"))
        #expect(!FeedDigest.isSourceAutoSummarizeEnabled(enabled: true, selectedSources: ["ptt:stock"], sourceKey: "ptt:gossiping"))
        #expect(FeedDigest.isSourceAutoSummarizeEnabled(enabled: true, selectedSources: ["ptt"], sourceKey: "ptt:stock"))
        #expect(FeedDigest.isSourceAutoSummarizeEnabled(enabled: true, selectedSources: ["dcard"], sourceKey: "dcard:tech_job"))
        #expect(!FeedDigest.isSourceAutoSummarizeEnabled(enabled: true, selectedSources: ["dcard"], sourceKey: "ptt:stock"))

        // togglePerBoardAutoSummarize state transitions.
        let known = ["ptt:stock", "ptt:gossiping", "dcard:tech_job"]
        let r1 = FeedDigest.togglePerBoardAutoSummarize(enabled: false, selectedSources: [], allKnownKeys: known, rawBoardKey: "PTT:Stock", nextOn: true)
        #expect(r1.enabled == true && r1.sources == ["ptt:stock"])
        let r2 = FeedDigest.togglePerBoardAutoSummarize(enabled: true, selectedSources: ["ptt:stock"], allKnownKeys: known, rawBoardKey: "dcard:tech_job", nextOn: true)
        #expect(r2.enabled == true && r2.sources == ["ptt:stock", "dcard:tech_job"])
        let r3 = FeedDigest.togglePerBoardAutoSummarize(enabled: true, selectedSources: ["ptt:stock"], allKnownKeys: known, rawBoardKey: "ptt:stock", nextOn: false)
        #expect(r3.enabled == false && r3.sources.isEmpty)
        let r4 = FeedDigest.togglePerBoardAutoSummarize(enabled: true, selectedSources: [], allKnownKeys: known, rawBoardKey: "ptt:gossiping", nextOn: false)
        #expect(r4.enabled == true && r4.sources == ["ptt:stock", "dcard:tech_job"])
        let r5 = FeedDigest.togglePerBoardAutoSummarize(enabled: true, selectedSources: [], allKnownKeys: ["ptt:stock"], rawBoardKey: "ptt:stock", nextOn: false)
        #expect(r5.enabled == false && r5.sources.isEmpty)

        // PttFeeds.parseBoardURL + DcardFeeds.parseRssHubForum + spaceFeedSourceKey.
        #expect(PttFeeds.parseBoardURL("https://www.ptt.cc/bbs/Soft_Job/index.html#minPush=30") == "Soft_Job")
        #expect(PttFeeds.parseBoardURL("Soft_Job") == nil)
        #expect(PttFeeds.parseBoardURL("https://example.com/bbs/Soft_Job/index.html") == nil)

        #expect(DcardFeeds.parseRssHubForum(url: "https://rsshub.example/dcard/forum/tech_job/popular", title: nil) == "tech_job")
        #expect(DcardFeeds.parseRssHubForum(url: "https://rsshub.example/dcard/popular", title: "Dcard 科技業") == "tech_job")
        #expect(DcardFeeds.parseRssHubForum(url: nil, title: "Dcard Push Bridge") == nil)

        #expect(FeedDigest.spaceFeedSourceKey(kind: "rss", platform: "ptt", title: "PTT Soft_Job", url: "https://www.ptt.cc/bbs/Soft_Job/index.html") == "ptt:soft_job")
        #expect(FeedDigest.spaceFeedSourceKey(kind: "rss", platform: "dcard", title: "Dcard 科技業", url: "https://rsshub.example/dcard/tech_job") == "dcard:tech_job")
        #expect(FeedDigest.spaceFeedSourceKey(kind: "rss", platform: "rss", title: "Stratechery", url: "https://stratechery.com/feed/") == "rss:stratechery.com")
        #expect(FeedDigest.spaceFeedSourceKey(kind: "push", platform: "dcard", title: "Dcard Bridge", url: nil) == "dcard")
        #expect(FeedDigest.spaceFeedSourceKey(kind: "push", platform: "ptt", title: "PTT Live", url: nil) == "ptt")

        // Labels.
        #expect(FeedDigest.formatSourceKeyLabel("ptt:soft_job") == "PTT Soft_Job")
        #expect(FeedDigest.formatSourceKeyLabel("dcard:tech_job") == "Dcard 科技業")
        #expect(FeedDigest.formatSourceKeyLabel("reddit:swift") == "r/swift")
        #expect(FeedDigest.formatSourceKeyLabel("rss:stratechery.com") == "stratechery.com")

        // FeedTasteProfilePatch encoding includes autoSummarizePosts / autoSummarizePostSources.
        let patch = FeedTasteProfilePatch(
            autoSummarizePosts: true,
            autoSummarizePostSources: ["ptt:stock"]
        )
        let encoded = try JSONEncoder().encode(patch)
        let json = try JSONDecoder().decode(JSONValue.self, from: encoded)
        #expect(json.objectValue?["autoSummarizePosts"]?.boolValue == true)
        #expect(json.objectValue?["autoSummarizePostSources"]?.arrayValue?.compactMap(\.stringValue) == ["ptt:stock"])
        #expect(json.objectValue?["autoSummarizeComments"] == nil)
    }

    // MARK: - Wave B Tests (#117, #127, #128)

    private func makeFeedCard(
        id: String,
        vaultId: String = "v-feed",
        title: String,
        text: String,
        createdAt: Int64,
        seq: Int64 = 1,
        feed: CardFeedSource
    ) -> Card {
        Card(
            id: id,
            vaultId: vaultId,
            updatedAt: createdAt,
            deleted: false,
            seq: seq,
            payload: [
                "type": .string("note"),
                "title": .string(title),
                "content": Doc.fromText(text),
                "tags": .array([]),
                "createdAt": .int(createdAt),
                "feed": feed.json,
            ]
        )
    }

    @Test func sensitiveSourcesNormalizationMatchingAndUnknownFieldPreservation() throws {
        // Normalization, deduplication, cap at 50, omission when empty.
        let normalized = FeedDigest.normalizeSensitiveSources(["  PTT:Beauty ", "ptt:beauty", "dcard", ""])
        #expect(normalized == ["ptt:beauty", "dcard"])
        let overCap = (0..<70).map { "ptt:board\($0)" }
        #expect(FeedDigest.normalizeSensitiveSources(overCap).count == Vault.FeedSettings.maxSensitiveSources)

        let toggledOn = FeedDigest.toggleSensitiveSource([], sourceKey: "PTT:Beauty")
        #expect(toggledOn == ["ptt:beauty"])
        let toggledOff = FeedDigest.toggleSensitiveSource(toggledOn, sourceKey: "ptt:beauty")
        #expect(toggledOff.isEmpty)

        // Exact + bare-platform matching.
        let settings = Vault.FeedSettings(enabled: true, sensitiveSources: ["ptt:beauty", "dcard"])
        #expect(FeedDigest.isFeedSourceKeySensitive("ptt:beauty", settings: settings) == true)
        #expect(FeedDigest.isFeedSourceKeySensitive("PTT:Beauty", settings: settings) == true)
        #expect(FeedDigest.isFeedSourceKeySensitive("ptt:stock", settings: settings) == false)
        #expect(FeedDigest.isFeedSourceKeySensitive("dcard:sex", settings: settings) == true)
        #expect(FeedDigest.isFeedSourceKeySensitive("dcard", settings: settings) == true)

        let sensitivePtt = CardFeedSource(platform: "ptt", source: "PTT Beauty", pttBoard: "Beauty")
        let normalPtt = CardFeedSource(platform: "ptt", source: "PTT Stock", pttBoard: "Stock")
        let sensitiveDcard = CardFeedSource(platform: "dcard", source: "Dcard 西斯", dcardForum: "sex")
        #expect(FeedDigest.isFeedCardSensitive(sensitivePtt, settings: settings) == true)
        #expect(FeedDigest.isFeedCardSensitive(normalPtt, settings: settings) == false)
        #expect(FeedDigest.isFeedCardSensitive(sensitiveDcard, settings: settings) == true)

        // Unknown JSON keys on ChatSettings and FeedSettings survive Codable round-trips.
        let rawJson = Data(#"""
        {
          "description": "Taiwan Feeds",
          "futureChatFlag": true,
          "feed": {
            "enabled": true,
            "sensitiveSources": ["ptt:beauty", "DCARD:sex"],
            "futureFeedOption": {"nested": 42}
          }
        }
        """#.utf8)
        let decoded = try JSONDecoder().decode(Vault.ChatSettings.self, from: rawJson)
        #expect(decoded.feed?.sensitiveSources == ["ptt:beauty", "dcard:sex"])
        #expect(decoded.extra["futureChatFlag"]?.boolValue == true)
        #expect(decoded.feed?.extra["futureFeedOption"]?["nested"]?.intValue == 42)

        let reencoded = try JSONEncoder().encode(decoded.normalized!)
        let roundTripped = try JSONDecoder().decode(JSONValue.self, from: reencoded)
        #expect(roundTripped["futureChatFlag"]?.boolValue == true)
        #expect(roundTripped["feed"]?["futureFeedOption"]?["nested"]?.intValue == 42)
        #expect(roundTripped["feed"]?["sensitiveSources"]?.arrayValue?.compactMap(\.stringValue) == ["ptt:beauty", "dcard:sex"])
    }

    @Test func sensitivePostsHiddenFromUnreadCountsSearchAndSidebarPreviews() {
        let nowMs: Int64 = 1_760_000_000_000
        let feedSettings = Vault.FeedSettings(enabled: true, sensitiveSources: ["ptt:beauty"])
        let feedVault = Vault(
            id: "v-feed",
            name: "Taiwan Feeds",
            owner_id: "u1",
            lock: .none,
            ai_access: .write,
            created_at: 1000,
            pin: nil,
            hidden: false,
            role: .owner,
            members: 1,
            chat: Vault.ChatSettings(feed: feedSettings)
        )
        let sensCard = makeFeedCard(
            id: "c-sens",
            title: "[正妹] Sensitive Secret Post",
            text: "exclusive keyword alpha",
            createdAt: nowMs - 10_000,
            feed: CardFeedSource(platform: "ptt", source: "PTT Beauty", pttBoard: "Beauty", pttPushScore: 99)
        )
        let normalHot = makeFeedCard(
            id: "c-hot",
            title: "[新聞] Hot Stock News",
            text: "market alpha rally",
            createdAt: nowMs - 60_000,
            feed: CardFeedSource(platform: "ptt", source: "PTT Stock", pttBoard: "Stock", pttPushScore: 80, pttCommentCount: 120)
        )
        let normalLow = makeFeedCard(
            id: "c-low",
            title: "[閒聊] Quiet Post",
            text: "just chatting",
            createdAt: nowMs - 5_000,
            feed: CardFeedSource(platform: "ptt", source: "PTT Stock", pttBoard: "Stock", pttPushScore: 1, pttCommentCount: 1)
        )
        let index = CardIndex([sensCard, normalHot, normalLow], locked: [])

        // Unread counts exclude sensitive feed posts.
        let seen: [String: SeenEntry] = ["v-feed": SeenEntry(at: nowMs - 120_000)]
        let unread = VaultSeen.unreadCounts(index: index, sharedInto: [:], vaults: [feedVault], locked: [], accountId: "u1", seen: seen)
        #expect(unread["v-feed"] == 2)

        // CardSearch excludes sensitive posts by default, reveals when includeSensitive is true.
        let search = CardSearch(index)
        let chats = ["v-feed": feedVault.chat!]
        let defaultHits = search.search("alpha", vaultChats: chats)
        #expect(defaultHits.map(\.card.id) == ["c-hot"])
        let revealedHits = search.search("alpha", vaultChats: chats, includeSensitive: true)
        #expect(Set(revealedHits.map(\.card.id)) == Set(["c-sens", "c-hot"]))

        // Sidebar top-post preview picks highest-scoring non-sensitive unread post (not the sensitive post and not the low-engagement newer post).
        let vaultById = ["v-feed": feedVault]
        let picked = FeedDigest.pickTopFeedPreviewCard(
            cards: [sensCard, normalHot, normalLow],
            vault: feedVault,
            vaultById: vaultById,
            nowMs: nowMs,
            readFeedIds: []
        )
        #expect(picked.card?.id == "c-hot")
        #expect(picked.onlySensitiveHidden == false)

        // When top post is marked read, preview moves to remaining unread non-sensitive post.
        let pickedAfterRead = FeedDigest.pickTopFeedPreviewCard(
            cards: [sensCard, normalHot, normalLow],
            vault: feedVault,
            vaultById: vaultById,
            nowMs: nowMs,
            readFeedIds: ["c-hot"]
        )
        #expect(pickedAfterRead.card?.id == "c-low")

        // When only sensitive posts exist, returns nil with onlySensitiveHidden == true.
        let onlySens = FeedDigest.pickTopFeedPreviewCard(
            cards: [sensCard],
            vault: feedVault,
            vaultById: vaultById,
            nowMs: nowMs
        )
        #expect(onlySens.card == nil)
        #expect(onlySens.onlySensitiveHidden == true)

        // When defaultMode == "latest", picks newest non-sensitive post instead of highest-ranked.
        let latestVault = Vault(
            id: "v-feed",
            name: "Taiwan Feeds",
            owner_id: "u1",
            lock: .none,
            ai_access: .write,
            created_at: 1000,
            pin: nil,
            hidden: false,
            role: .owner,
            members: 1,
            chat: Vault.ChatSettings(feed: Vault.FeedSettings(enabled: true, defaultMode: "latest", sensitiveSources: ["ptt:beauty"]))
        )
        let pickedLatest = FeedDigest.pickTopFeedPreviewCard(
            cards: [sensCard, normalHot, normalLow],
            vault: latestVault,
            vaultById: ["v-feed": latestVault],
            nowMs: nowMs
        )
        #expect(pickedLatest.card?.id == "c-low")
    }

    @Test func shortMediaWaveBHostsAndHostingRules() {
        // New hosts: ppt.cc, duk.tw, risu.io, and 2-segment meee.com.tw album/video routes.
        let ppt = ShortMediaLink.parse("https://ppt.cc/fAb12x.")
        #expect(ppt?.host == "ppt.cc")
        #expect(ppt?.code == "fAb12x")
        #expect(ppt?.canonicalUrl == "https://ppt.cc/fAb12x")

        let duk = ShortMediaLink.parse("https://www.duk.tw/Abc987")
        #expect(duk?.host == "duk.tw")
        #expect(duk?.canonicalUrl == "https://duk.tw/Abc987")
        #expect(ShortMediaLink.parse("https://duk.tw/Abc987.jpg") == nil)
        #expect(ShortMediaLink.isHostedURL("https://duk.tw/Abc987.jpg") == false)
        #expect(ShortMediaLink.isHostedURL("https://duk.tw/Abc987") == true)
        #expect(ShortMediaLink.isHostedURL("https://duk.tw/images/logo.png") == true)

        let risu = ShortMediaLink.parse("https://risu.io/XyZ123")
        #expect(risu?.host == "risu.io")
        #expect(risu?.canonicalUrl == "https://risu.io/XyZ123")
        #expect(ShortMediaLink.isHostedURL("https://cdn.risu.io/thumb.jpg") == true)

        let meeeAlbum = ShortMediaLink.parse("https://meee.com.tw/A/AbC123")
        #expect(meeeAlbum?.host == "meee.com.tw")
        #expect(meeeAlbum?.code == "AbC123")
        #expect(meeeAlbum?.canonicalUrl == "https://meee.com.tw/a/AbC123")
        #expect(ShortMediaLink.parse("https://meee.com.tw/v/Vid999")?.canonicalUrl == "https://meee.com.tw/v/Vid999")
        #expect(ShortMediaLink.parse("https://meee.com.tw/album/Alb999")?.canonicalUrl == "https://meee.com.tw/album/Alb999")
        #expect(ShortMediaLink.parse("https://meee.com.tw/s/Shr999")?.canonicalUrl == "https://meee.com.tw/s/Shr999")
        #expect(ShortMediaLink.parse("https://meee.com.tw/p/Pst999")?.canonicalUrl == "https://meee.com.tw/p/Pst999")
        // Single-segment meee.com.tw/<id> stays an inline image link, NOT short-media.
        #expect(ShortMediaLink.parse("https://meee.com.tw/AbCdEf12") == nil)
        #expect(ShortMediaLink.isHostedURL("https://meee.com.tw/AbCdEf12") == false)
        #expect(ShortMediaLink.isHostedURL("https://i.meee.com.tw/AbCdEf12.jpg") == false)
        #expect(ShortMediaLink.isHostedURL("https://meee.com.tw/a/AbC123") == true)
        #expect(ShortMediaLink.isHostedURL("https://meee.com.tw/images/og.png") == true)
    }

    @Test func zeroAiEngagementDeterministicKindTopicsAndRanking() {
        // Dcard smooth log-scale impressions bonus: 0 at 5k, ~41.6 at 100k, ~73.6 at 1M, capped at 95.
        let belowThreshold = CardFeedSource(platform: "dcard", dcardImpressions: 4_999)
        #expect(FeedDigest.computeRawEngagement(belowThreshold) == nil)
        let at5k = CardFeedSource(platform: "dcard", dcardImpressions: 5_000)
        #expect(FeedDigest.computeRawEngagement(at5k) == 0.0)
        let at100k = FeedDigest.computeRawEngagement(CardFeedSource(platform: "dcard", dcardImpressions: 100_000)) ?? 0
        #expect(abs(at100k - (log10(20.0) * 32.0)) < 0.01)
        let huge = FeedDigest.computeRawEngagement(CardFeedSource(platform: "dcard", dcardImpressions: 100_000_000)) ?? 0
        #expect(huge == 95.0)
        let blended = FeedDigest.computeRawEngagement(CardFeedSource(platform: "dcard", dcardLikeCount: 100, dcardCommentCount: 20, dcardCollectionCount: 10, dcardImpressions: 100_000)) ?? 0
        #expect(abs(blended - (100 * 0.6 + 20 * 0.9 + 10 * 1.1 + log10(20.0) * 32.0)) < 0.01)

        // Deterministic kind inference.
        let visualShortMediaCard = makeFeedCard(
            id: "c-vis",
            vaultId: "v1",
            title: "Check clip",
            text: "See https://risu.io/XyZ123",
            createdAt: 1000,
            feed: CardFeedSource(platform: "ptt", pttBoard: "Gossiping")
        )
        #expect(FeedDigest.inferDeterministicFeedKind(visualShortMediaCard) == "visual")
        #expect(FeedDigest.hasVisualFeedMedia(card: visualShortMediaCard) == true)

        let deepDiveCard = makeFeedCard(
            id: "c-deep",
            vaultId: "v1",
            title: "Long essay",
            text: String(repeating: "a", count: 750),
            createdAt: 1000,
            feed: CardFeedSource(platform: "rss")
        )
        #expect(FeedDigest.inferDeterministicFeedKind(deepDiveCard) == "deep-dive")

        let opinionCard = makeFeedCard(
            id: "c-op",
            vaultId: "v1",
            title: "[問卦] 有沒有八卦",
            text: "短文",
            createdAt: 1000,
            feed: CardFeedSource(platform: "ptt", pttBoard: "Gossiping")
        )
        #expect(FeedDigest.inferDeterministicFeedKind(opinionCard) == "opinion")

        // Dcard #topics fallback labels (deduped, stripped #, capped at 6) and scoring.
        let topicsCard = makeFeedCard(
            id: "c-topics",
            vaultId: "v1",
            title: "面試心得",
            text: "內容",
            createdAt: 1_760_000_000_000,
            feed: CardFeedSource(
                platform: "dcard",
                dcardForum: "tech_job",
                dcardTopics: ["#軟體工程師", "軟體工程師", "台積電", "面試", "薪資", "轉職", "工作", "Extra7"]
            )
        )
        let fallbackLabels = FeedDigest.inferDeterministicFeedLabels(topicsCard)
        #expect(fallbackLabels == ["軟體工程師", "台積電", "面試", "薪資", "轉職", "工作"])
        let signals = FeedDigest.effectiveFeedCardSignals(card: topicsCard, ai: nil)
        #expect(signals.labels == fallbackLabels)

        let boostedProfile = FeedTasteProfile(
            lang: "",
            interestPrompt: "",
            labelWeights: ["台積電": 2],
            authorWeights: [:],
            kindWeights: [:],
            sourceWeights: [:],
            learnedLabels: [:],
            learnedAuthors: [:],
            learnedKinds: [:],
            learnedKeywords: [:],
            sourceStats: [:],
            posVec: nil,
            negVec: nil,
            readingBudget: nil,
            serendipity: 0.15,
            autoDigest: false,
            autoDigestSources: nil,
            autoSummarizePosts: false,
            autoSummarizePostSources: nil,
            autoSummarizeComments: false,
            autoSummarizeSources: nil,
            morningBriefingHour: nil,
            tzOffsetMinutes: 480,
            timeZone: "Asia/Taipei",
            morningBriefingPush: false,
            lastMorningBriefingDay: "",
            checkinDismissedAt: 0,
            updatedAt: 1
        )
        let sBase = FeedDigest.scoreForYouCard(card: topicsCard, ai: nil, profile: nil, vote: 0, nowMs: 1_760_000_000_000)
        let sBoosted = FeedDigest.scoreForYouCard(card: topicsCard, ai: nil, profile: boostedProfile, vote: 1, nowMs: 1_760_000_000_000)
        let sDemoted = FeedDigest.scoreForYouCard(card: topicsCard, ai: nil, profile: boostedProfile, vote: -1, nowMs: 1_760_000_000_000)
        #expect(sBoosted > sBase)
        #expect(sBase > sDemoted)
    }

    @Test func batchAutoSummarizeAndWaveBWirePayloads() throws {
        // sourceKeySupportsComments
        #expect(FeedDigest.sourceKeySupportsComments("ptt") == true)
        #expect(FeedDigest.sourceKeySupportsComments("ptt:stock") == true)
        #expect(FeedDigest.sourceKeySupportsComments("dcard") == true)
        #expect(FeedDigest.sourceKeySupportsComments("dcard:tech_job") == true)
        #expect(FeedDigest.sourceKeySupportsComments("rss:stratechery.com") == false)
        #expect(FeedDigest.sourceKeySupportsComments("reddit:swift") == false)

        // toggleBatchAutoSummarize preserves other Spaces' empty boards from allKnownKeys when expanding wildcards.
        let allKnown = ["ptt:stock", "ptt:soft_job", "dcard:tech_job"]
        let spaceATargets = ["ptt:stock", "ptt:soft_job"]
        let offSpaceA = FeedDigest.toggleBatchAutoSummarize(
            enabled: true,
            selectedSources: [],
            allKnownKeys: allKnown,
            rawTargetKeys: spaceATargets,
            nextOn: false
        )
        #expect(offSpaceA.enabled == true)
        #expect(offSpaceA.sources == ["dcard:tech_job"])

        // Turning off the last remaining board collapses to (false, []).
        let offAll = FeedDigest.toggleBatchAutoSummarize(
            enabled: offSpaceA.enabled,
            selectedSources: offSpaceA.sources,
            allKnownKeys: allKnown,
            rawTargetKeys: ["dcard:tech_job"],
            nextOn: false
        )
        #expect(offAll.enabled == false)
        #expect(offAll.sources.isEmpty)

        // Turning on a batch from disabled enables only those targets.
        let onSpaceA = FeedDigest.toggleBatchAutoSummarize(
            enabled: false,
            selectedSources: [],
            allKnownKeys: allKnown,
            rawTargetKeys: spaceATargets,
            nextOn: true
        )
        #expect(onSpaceA.enabled == true)
        #expect(onSpaceA.sources == ["ptt:stock", "ptt:soft_job"])

        // Bare-platform wildcard expansion: turning OFF `dcard:sex` when `["dcard"]` is selected expands to remaining Dcard boards.
        let bareKnown = ["dcard", "dcard:tech_job", "dcard:sex", "ptt:stock"]
        let offFromBare = FeedDigest.togglePerBoardAutoSummarize(
            enabled: true,
            selectedSources: ["dcard"],
            allKnownKeys: bareKnown,
            rawBoardKey: "dcard:sex",
            nextOn: false
        )
        #expect(offFromBare.enabled == true)
        #expect(offFromBare.sources == ["dcard:tech_job"])

        // Turning OFF `dcard:sex` from wildcard `[]` excludes both `dcard:sex` and bare `dcard`.
        let offFromAll = FeedDigest.togglePerBoardAutoSummarize(
            enabled: true,
            selectedSources: [],
            allKnownKeys: bareKnown,
            rawBoardKey: "dcard:sex",
            nextOn: false
        )
        #expect(offFromAll.enabled == true)
        #expect(offFromAll.sources == ["dcard:tech_job", "ptt:stock"])

        // FeedDigestStateResponse decoding with `saved` and `configuredSources`, plus FeedFeedbackResponse with `saved`.
        let digestJson = Data(#"""
        {
          "enrichments": [],
          "profile": {
            "lang": "zh-Hant",
            "interestPrompt": "",
            "labelWeights": {},
            "authorWeights": {},
            "kindWeights": {},
            "learnedLabels": {},
            "learnedAuthors": {},
            "learnedKinds": {},
            "learnedKeywords": {},
            "serendipity": 0.15,
            "autoDigest": true,
            "autoDigestSources": ["ptt:stock"],
            "tzOffsetMinutes": 480,
            "timeZone": "Asia/Taipei",
            "morningBriefingPush": false,
            "lastMorningBriefingDay": "",
            "checkinDismissedAt": 0,
            "updatedAt": 10
          },
          "votes": {"c1": 1},
          "saved": {"c1": 1760000001000, "c2": 1},
          "unenrichedCount": 0,
          "usage": {"used": 1, "limit": 100, "remaining": 99, "resetsAt": "2026-12-25T00:00:00Z"},
          "aiAvailable": true,
          "configuredSources": [
            {"vaultId": "v-ptt", "key": "ptt:stock"},
            {"vaultId": "v-dcard", "key": "dcard:tech_job"}
          ]
        }
        """#.utf8)
        let decodedDigest = try JSONDecoder().decode(FeedDigestStateResponse.self, from: digestJson)
        #expect(decodedDigest.votes == ["c1": 1])
        #expect(decodedDigest.saved == ["c1": 1_760_000_001_000, "c2": 1])
        #expect(decodedDigest.configuredSources == [
            FeedConfiguredSource(vaultId: "v-ptt", key: "ptt:stock"),
            FeedConfiguredSource(vaultId: "v-dcard", key: "dcard:tech_job"),
        ])

        let feedbackJson = Data(#"""
        {
          "profile": {
            "lang": "",
            "interestPrompt": "",
            "labelWeights": {},
            "authorWeights": {},
            "kindWeights": {},
            "learnedLabels": {},
            "learnedAuthors": {},
            "learnedKinds": {},
            "learnedKeywords": {},
            "serendipity": 0.15,
            "autoDigest": false,
            "tzOffsetMinutes": 480,
            "timeZone": "Asia/Taipei",
            "morningBriefingPush": false,
            "lastMorningBriefingDay": "",
            "checkinDismissedAt": 0,
            "updatedAt": 11
          },
          "vote": 1,
          "saved": true
        }
        """#.utf8)
        let decodedFeedback = try JSONDecoder().decode(FeedFeedbackResponse.self, from: feedbackJson)
        #expect(decodedFeedback.vote == 1)
        #expect(decodedFeedback.saved == true)
    }

    @Test("PR #135: drrop.cc and oktw.cc short-media parsing + strict delete-URL safety")
    func pr135ShortMediaAndDeleteUrlSafety() {
        // Valid drrop.cc 1-segment & 2-segment routes
        let drropSingle = ShortMediaLink.parse("https://drrop.cc/AbCd123")
        #expect(drropSingle?.host == "drrop.cc")
        #expect(drropSingle?.code == "AbCd123")
        #expect(drropSingle?.canonicalUrl == "https://drrop.cc/AbCd123")
        #expect(drropSingle?.displayPath == "drrop.cc/AbCd123")

        let drropVideo = ShortMediaLink.parse("https://www.drrop.cc/V/Clip9876.")
        #expect(drropVideo?.host == "drrop.cc")
        #expect(drropVideo?.code == "Clip9876")
        #expect(drropVideo?.canonicalUrl == "https://drrop.cc/v/Clip9876")
        #expect(drropVideo?.displayPath == "drrop.cc/v/Clip9876")

        for prefix in ["v", "l", "f", "i", "p", "s", "a"] {
            let parsed = ShortMediaLink.parse("https://drrop.cc/\(prefix)/Code123")
            #expect(parsed?.canonicalUrl == "https://drrop.cc/\(prefix)/Code123")
        }

        // Valid oktw.cc route
        let oktw = ShortMediaLink.parse("https://www.oktw.cc/XyZ9876!")
        #expect(oktw?.host == "oktw.cc")
        #expect(oktw?.code == "XyZ9876")
        #expect(oktw?.canonicalUrl == "https://oktw.cc/XyZ9876")
        #expect(oktw?.displayPath == "oktw.cc/XyZ9876")

        // meee.com.tw displayPath keeps subpath and rejects reserved codes
        let meee = ShortMediaLink.parse("https://meee.com.tw/album/DemoAlb1")
        #expect(meee?.displayPath == "meee.com.tw/album/DemoAlb1")
        #expect(ShortMediaLink.parse("https://meee.com.tw/a/delete") == nil)

        // Cross-scheme ports & trailing-dot FQDNs rejected in parse
        #expect(ShortMediaLink.parse("https://drrop.cc:80/AbCd123") == nil)
        #expect(ShortMediaLink.parse("http://oktw.cc:443/AbCd123") == nil)
        #expect(ShortMediaLink.parse("https://drrop.cc:443/AbCd123")?.canonicalUrl == "https://drrop.cc/AbCd123")
        #expect(ShortMediaLink.parse("http://oktw.cc:80/AbCd123")?.canonicalUrl == "https://oktw.cc/AbCd123")
        #expect(ShortMediaLink.parse("https://drrop.cc./AbCd123") == nil)

        // Destructive / management delete URLs strictly blocked everywhere
        let destructiveUrls = [
            "https://drrop.cc/d/SecretDeleteToken",
            "https://drrop.cc/D/SecretDeleteToken",
            "https://drrop.cc//d/SecretDeleteToken",
            "https://drrop.cc/d%2fSecretDeleteToken",
            "https://drrop.cc./d/SecretDeleteToken",
            "https://sub.drrop.cc/d/SecretDeleteToken",
            "https://oktw.cc/delete/AbCd123",
            "https://oktw.cc/manage/AbCd123",
            "https://lurl.cc/remove/AbCd123",
            "https://myppt.cc/destroy/AbCd123",
            "https://risu.io/revoke/AbCd123",
            "https://drrop.cc/AbCd123?action=delete",
            "https://oktw.cc/AbCd123?delete=1",
            "https://drrop.cc/AbCd123?mode=remove",
            "https://oktw.cc/AbCd123?manage=true",
            "https://drrop.cc/d/SecretDeleteToken?pad=" + String(repeating: "a", count: 2200),
        ]
        for u in destructiveUrls {
            #expect(ShortMediaLink.isDestructiveURL(u), "Expected destructive URL to be flagged: \(u)")
            #expect(ShortMediaLink.parse(u) == nil, "Expected parse to reject destructive URL: \(u)")
            #expect(FeedDisplay.resolveInlineImageUrl(u) == nil, "Expected inline image resolver to reject: \(u)")
        }

        // Benign URLs are not flagged as destructive
        #expect(!ShortMediaLink.isDestructiveURL("https://drrop.cc/v/AbCd123"))
        #expect(!ShortMediaLink.isDestructiveURL("https://oktw.cc/AbCd123"))
        #expect(!ShortMediaLink.isDestructiveURL("https://example.com/d/delete"))

        // Hosted URL suppression preserves CDN subdomains & ppt.cc direct raster images
        #expect(ShortMediaLink.isHostedURL("https://drrop.cc/v/AbCd123"))
        #expect(ShortMediaLink.isHostedURL("https://www.oktw.cc/AbCd123"))
        #expect(ShortMediaLink.isHostedURL("https://drrop.cc/images/og.jpg"))
        #expect(!ShortMediaLink.isHostedURL("https://cdn.drrop.cc/images/photo1.jpg"))
        #expect(!ShortMediaLink.isHostedURL("https://i.oktw.cc/uploads/photo2.png"))
        #expect(!ShortMediaLink.isHostedURL("https://ppt.cc/fAbC12x@.jpg"))
        #expect(ShortMediaLink.isHostedURL("https://ppt.cc/images/og.jpg"))
        #expect(ShortMediaLink.isHostedURL("https://ppt.cc/fAbC12x"))
    }

    @Test("PR #130: 2-tier detailSummary decoding and per-space SWR FeedDigestCacheEngine invariants")
    func pr130DetailSummaryAndSwrFeedCache() throws {
        // 1. FeedCardAi decodes both with and without `detailSummary`.
        let withDetailJson = Data(#"""
        {
          "cardId": "c-1",
          "vaultId": "v-feed",
          "lang": "zh-Hant",
          "labels": ["Tech"],
          "summary": "One-line TL;DR",
          "detailSummary": "• Point A\n• Point B",
          "clusterKey": "k1",
          "clusterTitle": "Cluster",
          "kind": "news",
          "quality": 5,
          "entities": [],
          "updatedAt": 1000
        }
        """#.utf8)
        let aiWithDetail = try JSONDecoder().decode(FeedCardAi.self, from: withDetailJson)
        #expect(aiWithDetail.summary == "One-line TL;DR")
        #expect(aiWithDetail.detailSummary == "• Point A\n• Point B")

        let legacyJson = Data(#"""
        {
          "cardId": "c-legacy",
          "vaultId": "v-feed",
          "lang": "zh-Hant",
          "labels": [],
          "summary": "Legacy summary",
          "clusterKey": "k2",
          "clusterTitle": "Cluster",
          "kind": "news",
          "quality": 3,
          "entities": [],
          "updatedAt": 900
        }
        """#.utf8)
        let aiLegacy = try JSONDecoder().decode(FeedCardAi.self, from: legacyJson)
        #expect(aiLegacy.detailSummary == nil)

        // 2. Privacy eligibility gate
        let openFeed = Vault(id: "v-open", name: "Feeds", owner_id: "u1", lock: .none, ai_access: .write, created_at: 1, pin: nil, hidden: false, role: .owner, members: 1, encryption: nil, waiting: nil, members_need_pin: nil, withheld: nil, cloud_translate: true)
        let encFeed = Vault(id: "v-enc", name: "Secret", owner_id: "u1", lock: .pin, ai_access: .off, created_at: 1, pin: nil, hidden: false, role: .owner, members: 1, encryption: .object(["v": .int(1)]), waiting: nil, members_need_pin: nil, withheld: nil)
        let pinFeed = Vault(id: "v-pin", name: "PIN", owner_id: "u1", lock: .pin, ai_access: .write, created_at: 1, pin: nil, hidden: false, role: .owner, members: 1, encryption: nil, waiting: nil, members_need_pin: nil, withheld: nil)
        let hiddenFeed = Vault(id: "v-hid", name: "Hidden", owner_id: "u1", lock: .none, ai_access: .write, created_at: 1, pin: nil, hidden: true, role: .owner, members: 1, encryption: nil, waiting: nil, members_need_pin: nil, withheld: nil)
        let noAiFeed = Vault(id: "v-noai", name: "NoAI", owner_id: "u1", lock: .none, ai_access: .write, created_at: 1, pin: nil, hidden: false, role: .owner, members: 1, encryption: nil, waiting: nil, members_need_pin: nil, withheld: nil, cloud_translate: false)
        #expect(FeedDigestCacheEngine.isVaultEligible(openFeed, lockedVaults: []))
        #expect(!FeedDigestCacheEngine.isVaultEligible(openFeed, lockedVaults: ["v-open"]))
        #expect(!FeedDigestCacheEngine.isVaultEligible(encFeed, lockedVaults: []))
        #expect(!FeedDigestCacheEngine.isVaultEligible(pinFeed, lockedVaults: []))
        #expect(!FeedDigestCacheEngine.isVaultEligible(hiddenFeed, lockedVaults: []))
        #expect(!FeedDigestCacheEngine.isVaultEligible(noAiFeed, lockedVaults: []))

        // 3. SWR 30s TTL, frozen rankingSnapshot, language invalidation, and disk hydration
        func makeProfile(lang: String = "zh-Hant", prompt: String = "") -> FeedTasteProfile {
            FeedTasteProfile(
                lang: lang, interestPrompt: prompt, labelWeights: [:], authorWeights: [:], kindWeights: [:],
                learnedLabels: [:], learnedAuthors: [:], learnedKinds: [:], learnedKeywords: [:],
                serendipity: 0.15, autoDigest: false, tzOffsetMinutes: 480, timeZone: "Asia/Taipei",
                morningBriefingPush: false, lastMorningBriefingDay: "", checkinDismissedAt: 0, updatedAt: 1
            )
        }
        let usage = FeedAiUsage(used: 1, limit: 100, remaining: 99, resetsAt: "2026-12-25T00:00:00Z")
        let t0: Int64 = 1_760_000_000_000
        var engine = FeedDigestCacheEngine()

        let resp1 = FeedDigestStateResponse(
            enrichments: [aiWithDetail],
            profile: makeProfile(lang: "zh-Hant", prompt: "initial"),
            votes: ["c-1": 1],
            saved: ["c-1": t0],
            unenrichedCount: 0,
            usage: usage,
            aiAvailable: true
        )
        engine.put(accountId: "u1", vaultId: "v-feed", response: resp1, lang: "zh-Hant", persistable: true, preserveRankingSnapshot: false, nowMs: t0)
        let hit1 = engine.entry(accountId: "u1", vaultId: "v-feed", expectedLang: "zh-Hant")
        #expect(hit1 != nil)
        #expect(FeedDigestCacheEngine.isFresh(hit1, nowMs: t0 + 15_000))
        #expect(!FeedDigestCacheEngine.isFresh(hit1, nowMs: t0 + 30_000))
        // Language mismatch returns nil
        #expect(engine.entry(accountId: "u1", vaultId: "v-feed", expectedLang: "en") == nil)

        // Background revalidation with preserveRankingSnapshot=true keeps original frozen snapshot
        let resp2 = FeedDigestStateResponse(
            enrichments: [aiWithDetail, aiLegacy],
            profile: makeProfile(lang: "zh-Hant", prompt: "updated"),
            votes: ["c-1": 1, "c-legacy": -1],
            saved: ["c-1": t0],
            unenrichedCount: 0,
            usage: usage,
            aiAvailable: true
        )
        engine.put(accountId: "u1", vaultId: "v-feed", response: resp2, lang: "zh-Hant", persistable: true, preserveRankingSnapshot: true, nowMs: t0 + 40_000)
        let hit2 = engine.entry(accountId: "u1", vaultId: "v-feed", expectedLang: "zh-Hant")
        #expect(hit2?.enrichments.count == 2)
        #expect(hit2?.rankingSnapshot.nowMs == t0)
        #expect(hit2?.rankingSnapshot.profile.interestPrompt == "initial")
        #expect(hit2?.profile.interestPrompt == "updated")

        // Disk encode + hydrate restores summaries with fetchedAt=0 (triggers 1 background revalidation)
        let encoded = try #require(engine.encodePersisted(accountId: "u1", nowMs: t0 + 40_000))
        var restored = FeedDigestCacheEngine()
        restored.hydrate(accountId: "u1", persistedData: encoded, nowMs: t0 + 50_000)
        let diskHit = restored.entry(accountId: "u1", vaultId: "v-feed", expectedLang: "zh-Hant")
        #expect(diskHit?.enrichments["c-1"]?.detailSummary == "• Point A\n• Point B")
        #expect(diskHit?.fetchedAt == 0)
        #expect(!FeedDigestCacheEngine.isFresh(diskHit, nowMs: t0 + 50_000))
        // seedFromGlobal on disk-hydrated entry drops votes/saves omitted by fresh response (no resurrection)
        let clearedGlobalResp = FeedDigestStateResponse(
            enrichments: [aiWithDetail],
            profile: makeProfile(lang: "zh-Hant"),
            votes: [:],
            saved: [:],
            unenrichedCount: 0,
            usage: usage,
            aiAvailable: true
        )
        restored.seedFromGlobal(accountId: "u1", response: clearedGlobalResp, eligibleFeedVaultIds: ["v-feed"], lang: "zh-Hant", nowMs: t0 + 55_000)
        #expect(restored.entry(accountId: "u1", vaultId: "v-feed")?.votes["c-1"] == nil)
        #expect(restored.entry(accountId: "u1", vaultId: "v-feed")?.saved["c-1"] == nil)

        // 4. seedFromGlobal filters out ineligible vaults, never downgrades fresher direct scope, and never lets empty spaces evict active ones
        let secretAi = FeedCardAi(cardId: "c-sec", vaultId: "v-secret", lang: "zh-Hant", labels: [], summary: "Private", detailSummary: "Secret detail", clusterKey: "ks", clusterTitle: "S", kind: "news", quality: 4, entities: [], updatedAt: t0)
        let globalResp = FeedDigestStateResponse(
            enrichments: [aiWithDetail, secretAi],
            profile: makeProfile(lang: "zh-Hant"),
            votes: ["c-1": 1, "c-sec": 1],
            saved: ["c-1": t0, "c-sec": t0],
            unenrichedCount: 0,
            usage: usage,
            aiAvailable: true
        )
        var manyEligible = Set(["v-feed"])
        for i in 0..<20 { manyEligible.insert("v-empty-\(i)") }
        engine.seedFromGlobal(accountId: "u1", response: globalResp, eligibleFeedVaultIds: manyEligible, lang: "zh-Hant", nowMs: t0 + 45_000)
        // Fresher direct v-feed was NOT downgraded to seededFromGlobal
        #expect(engine.entry(accountId: "u1", vaultId: "v-feed")?.seededFromGlobal == false)
        // Secret vault enrichments, votes, and saved bookmarks were filtered out of __all__
        #expect(engine.entry(accountId: "u1", vaultId: nil)?.enrichments["c-sec"] == nil)
        #expect(engine.entry(accountId: "u1", vaultId: nil)?.votes["c-sec"] == nil)
        #expect(engine.entry(accountId: "u1", vaultId: nil)?.saved["c-sec"] == nil)
        #expect(engine.entry(accountId: "u1", vaultId: nil)?.votes["c-1"] == 1)
        #expect(engine.entry(accountId: "u1", vaultId: nil)?.saved["c-1"] == t0)
        // Disk persistence prioritizes active space v-feed over 20 empty spaces
        let encodedWithEmpties = try #require(engine.encodePersisted(accountId: "u1", nowMs: t0 + 45_000))
        let decodedAccount = try JSONDecoder().decode(PersistedFeedDigestAccount.self, from: encodedWithEmpties)
        #expect(decodedAccount.scopes.contains { $0.scopeKey == "v-feed" })
        #expect(!decodedAccount.scopes.contains { $0.scopeKey.hasPrefix("v-empty-") })

        // 5. pruneIneligible & patchProfile language invalidation
        let pruned = engine.pruneIneligible(accountId: "u1", eligibleVaultIds: [])
        #expect(pruned)
        #expect(engine.entry(accountId: "u1", vaultId: "v-feed") == nil)
        #expect(engine.entry(accountId: "u1", vaultId: nil)?.enrichments.isEmpty == true)

        engine.put(accountId: "u1", vaultId: "v-feed", response: resp1, lang: "zh-Hant", persistable: true, preserveRankingSnapshot: false, nowMs: t0)
        engine.put(accountId: "u1", vaultId: "v-other", response: resp1, lang: "zh-Hant", persistable: true, preserveRankingSnapshot: false, nowMs: t0)
        // patchVote/patchSaved scoped to v-feed must not cross-pollute v-other
        engine.patchVote(accountId: "u1", cardId: "c-only-feed", vote: 1, vaultId: "v-feed")
        engine.patchSaved(accountId: "u1", cardId: "c-only-feed", savedAt: t0 + 5, vaultId: "v-feed")
        #expect(engine.entry(accountId: "u1", vaultId: "v-feed")?.votes["c-only-feed"] == 1)
        #expect(engine.entry(accountId: "u1", vaultId: "v-other")?.votes["c-only-feed"] == nil)
        #expect(engine.entry(accountId: "u1", vaultId: "v-other")?.saved["c-only-feed"] == nil)
        // patchEnrichments with non-persistable vault evicts instead of persisting
        engine.patchEnrichments(accountId: "u1", items: [aiWithDetail], persistableVaultIds: [])
        #expect(engine.entry(accountId: "u1", vaultId: "v-feed") == nil)

        engine.put(accountId: "u1", vaultId: "v-feed", response: resp1, lang: "zh-Hant", persistable: true, preserveRankingSnapshot: false, nowMs: t0)
        engine.patchProfile(accountId: "u1", profile: makeProfile(lang: "en"), rerankAll: true, nowMs: t0 + 1_000)
        #expect(engine.entry(accountId: "u1", vaultId: "v-feed") == nil)
    }
}
