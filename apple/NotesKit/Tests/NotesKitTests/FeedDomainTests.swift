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
}
