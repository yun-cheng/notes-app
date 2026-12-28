package dev.notesapp.core

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

class FeedWaveATest {

    // --- PttStyle ANSI SGR & palette tests ---

    @Test
    fun pttStyleSanitizeDropsDefaultWhiteWithoutDarkBg() {
        assertNull(PttStyle.sanitize(fg = "f7", bg = null, hl = false))
        assertEquals(PttStyleAttrs(fg = null, bg = "b7", hl = false), PttStyle.sanitize(fg = "f7", bg = "b7", hl = false))
        assertEquals(PttStyleAttrs(fg = "f7", bg = "b4", hl = false), PttStyle.sanitize(fg = "f7", bg = "b4", hl = false))
        assertEquals(PttStyleAttrs(fg = null, bg = null, hl = true), PttStyle.sanitize(fg = "f7", bg = null, hl = true))
        assertEquals(PttStyleAttrs(fg = "f3", bg = "b1", hl = true), PttStyle.parseSpanClasses("ptt-f3 ptt-b1 ptt-hl"))
    }

    @Test
    fun pttStyleParseAnsiTextHandlesSgrExtendedSkipAndCoalesces() {
        val raw = "plain\u001b[1;33;44mYellowOnBlue\u001b[38;5;208mStillYellow\u001b[22;39mPlainBg\u001b[0mEnd\u001b[2K!"
        val runs = PttStyle.parseAnsiText(raw)
        assertEquals(4, runs.size)
        assertEquals("plain", runs[0].text)
        assertNull(runs[0].style)
        assertEquals("YellowOnBlueStillYellow", runs[1].text)
        assertEquals(PttStyleAttrs(fg = "f3", bg = "b4", hl = true), runs[1].style)
        assertEquals("PlainBg", runs[2].text)
        assertEquals(PttStyleAttrs(fg = null, bg = "b4", hl = false), runs[2].style)
        assertEquals("End!", runs[3].text)
        assertNull(runs[3].style)
    }

    @Test
    fun pttStyleResolveColorsMatchesLightAndDarkPalette() {
        val f0Dim = PttStyle.resolveColors(PttStyleAttrs(fg = "f0"), dark = false)
        assertTrue(f0Dim.isDimChip)
        val f0HlDark = PttStyle.resolveColors(PttStyleAttrs(fg = "f0", hl = true), dark = true)
        assertFalse(f0HlDark.isDimChip)
        assertEquals(0xFFA1A7B3L, f0HlDark.fgArgb)
        assertEquals(500, f0HlDark.fontWeight)

        val redDark = PttStyle.resolveColors(PttStyleAttrs(fg = "f1", hl = true), dark = true)
        assertEquals(0xFFFF6B6BL, redDark.fgArgb)
        assertEquals(600, redDark.fontWeight)

        val f3OnB4 = PttStyle.resolveColors(PttStyleAttrs(fg = "f3", bg = "b4"), dark = false)
        assertEquals(0xFF1E40AFL, f3OnB4.bgArgb)
        assertEquals(0xFFFDE047L, f3OnB4.fgArgb)
    }

    // --- PttReflow tests ---

    @Test
    fun pttReflowDisplayWidthAndJoiningRules() {
        assertEquals(4, PttReflow.displayWidth("中文"))
        assertEquals(5, PttReflow.displayWidth("A中文"))
        // 30 CJK chars = 60 cols -> wrapped mid-sentence should join with ""
        val longCjk = "這是一段非常長的批踢踢傳統八十欄斷行測試文字內容需要自動重新接起來閱讀才順"
        assertTrue(PttReflow.displayWidth(longCjk) >= 52)
        assertTrue(PttReflow.shouldJoinLines(longCjk, "接續下一行的內容", paraWrapCol = 74, inQuote = false))
        assertEquals("", PttReflow.joinSeparator(longCjk, "接續下一行的內容"))

        // Preserves URL lines, dividers, lists, labels, and key-value headers
        assertFalse(PttReflow.shouldJoinLines("$longCjk https://example.com", "next line", 74, false))
        assertFalse(PttReflow.shouldJoinLines(longCjk, "1. 第一點事項", 74, false))
        assertFalse(PttReflow.shouldJoinLines(longCjk, "※ 發信站: 批踢踢實業坊", 74, false))
        assertFalse(PttReflow.shouldJoinLines(longCjk, "備註：請勿轉載", 74, false))
        assertFalse(PttReflow.shouldJoinLines(longCjk, "【新聞標題】", 74, false))
        assertFalse(PttReflow.shouldJoinLines("標題：", "後面接內容", 74, false))

        // ASCII word boundary gets a space separator
        assertEquals(" ", PttReflow.joinSeparator("This is a long wrapped ASCII line that reaches column seventy two", "continues here"))
    }

    @Test
    fun pttReflowDocUnwrapsProseAndPreservesAnsiArtAndImageLines() {
        val longLine = "這是一段在批踢踢上面因為八十欄限制而被強制換行的正常段落文字內容"
        val doc = jobj(
            "type" to j("doc"),
            "content" to jarr(
                listOf(
                    jobj(
                        "type" to j("paragraph"),
                        "content" to jarr(
                            listOf(
                                jobj("type" to j("text"), "text" to j(longLine)),
                                jobj("type" to j("hardBreak")),
                                jobj("type" to j("text"), "text" to j("接續文字")),
                            ),
                        ),
                    ),
                    // ANSI box-drawing art must NOT be reflowed
                    jobj(
                        "type" to j("paragraph"),
                        "content" to jarr(
                            listOf(
                                jobj("type" to j("text"), "text" to j("┌──────────────────────────────┐")),
                                jobj("type" to j("hardBreak")),
                                jobj("type" to j("text"), "text" to j("│          ASCII BOX           │")),
                            ),
                        ),
                    ),
                    // Image URL line must NOT be joined with surrounding prose
                    jobj(
                        "type" to j("paragraph"),
                        "content" to jarr(
                            listOf(
                                jobj("type" to j("text"), "text" to j(longLine)),
                                jobj("type" to j("hardBreak")),
                                jobj("type" to j("text"), "text" to j("https://i.imgur.com/abc1234.jpg")),
                            ),
                        ),
                    ),
                ),
            ),
        )

        val reflowed = PttReflow.reflowDoc(doc) { raw -> FeedDisplay.resolveInlineImageUrl(raw) != null }
        val blocks = reflowed["content"].arr!!
        assertEquals("${longLine}接續文字", Doc.inlineText(blocks[0]))
        assertTrue(Doc.inlineText(blocks[1]).contains("\n"))
        assertTrue(Doc.inlineText(blocks[2]).contains("\n"))
    }

    // --- DcardParser & CardFeedSource round-trip tests ---

    @Test
    fun cardFeedSourceParsesAndRoundTripsAllDcardFields() {
        val rawFeed = jobj(
            "platform" to j("dcard"),
            "source" to j("Dcard 科技業"),
            "author" to j("工程師 @dev_tw"),
            "url" to j("https://www.dcard.tw/f/tech_job/p/255123456"),
            "images" to jstrings(listOf("https://megapx-assets.dcard.tw/images/abcdef1234/full.jpeg", "http://example.com/pic.jpg")),
            "archivedImages" to jstrings(listOf("https://example.com/old.jpg")),
            "externalId" to j("dcard:255123456"),
            "dcardForum" to j("tech_job"),
            "dcardForumName" to j("科技業"),
            "dcardLikeCount" to j(642),
            "dcardCommentCount" to j(128),
            "dcardCollectionCount" to j(89),
            "dcardImpressions" to j(1_250_000L),
            "dcardImpressionLabel" to j("125萬次曝光"),
            "dcardAuthorGender" to j("M"),
            "dcardAuthorAvatar" to j("https://megapx-assets.dcard.tw/images/avatar001/full.jpeg"),
            "dcardTopics" to jstrings(listOf("面試", "轉職", "AI")),
            "dcardQuotedPosts" to jarr(
                listOf(
                    jobj(
                        "postId" to j("255000111"),
                        "url" to j("https://www.dcard.tw/f/tech_job/p/255000111"),
                        "title" to j("前一篇面試心得"),
                        "forum" to j("tech_job"),
                        "likeCount" to j(88),
                    ),
                ),
            ),
            "dcardComments" to jarr(
                listOf(
                    jobj(
                        "floor" to j(1),
                        "author" to j("原PO"),
                        "content" to j("補充一下面試流程"),
                        "isHost" to j(true),
                        "isPinned" to j(true),
                        "likeCount" to j(30),
                        "subCommentCount" to j(1),
                        "subComments" to jarr(
                            listOf(
                                jobj(
                                    "subFloor" to j(1),
                                    "author" to j("小美 @mei_dev"),
                                    "content" to j("感謝分享！"),
                                    "gender" to j("F"),
                                    "authorKey" to j("persona:mei_dev"),
                                ),
                            ),
                        ),
                    ),
                ),
            ),
        )

        val parsed = assertNotNull(CardFeedSource.from(rawFeed))
        assertTrue(parsed.isDcardArticle)
        assertEquals("tech_job", parsed.dcardForum)
        assertEquals("科技業", parsed.dcardForumName)
        assertEquals(642, parsed.dcardLikeCount)
        assertEquals(128, parsed.dcardCommentCount)
        assertEquals(89, parsed.dcardCollectionCount)
        assertEquals(1_250_000L, parsed.dcardImpressions)
        assertEquals("M", parsed.dcardAuthorGender)
        assertEquals(listOf("面試", "轉職", "AI"), parsed.dcardTopics)
        assertEquals(1, parsed.dcardQuotedPosts.size)
        assertEquals(1, parsed.dcardComments.size)
        assertEquals(1, parsed.dcardComments[0].subComments.size)

        // Round-trip through .json
        val roundTrip = assertNotNull(CardFeedSource.from(parsed.json))
        assertEquals(parsed, roundTrip)
    }

    @Test
    fun dcardParserViralImpressionsAvatarGuardAndCommentOrdering() {
        val viral = assertNotNull(DcardParser.formatImpressionsDisplay(1_200_000L, "120萬次曝光"))
        assertTrue(viral.isViral)
        assertEquals("120萬", viral.compact)

        val nonViral = assertNotNull(DcardParser.formatImpressionsDisplay(200_000L, "20萬+次曝光"))
        assertFalse(nonViral.isViral)
        assertEquals("20萬+", nonViral.compact)

        assertNull(DcardParser.sanitizeAvatarUrl("http://cdn.dcard.tw/a.jpg"))
        assertNull(DcardParser.sanitizeAvatarUrl("https://127.0.0.1/a.jpg"))
        assertNull(DcardParser.sanitizeAvatarUrl("https://127.1/a.jpg"))
        assertNull(DcardParser.sanitizeAvatarUrl("https://0177.0.0.1/a.jpg"))
        assertNull(DcardParser.sanitizeAvatarUrl("https://0x7f.0.0.1/a.jpg"))
        assertNull(DcardParser.sanitizeAvatarUrl("https://012.0.0.1/a.jpg"))
        assertNull(DcardParser.sanitizeAvatarUrl("https://metadata.goog/a.jpg"))
        assertNull(DcardParser.sanitizeAvatarUrl("https://intranet.corp/a.jpg"))
        assertNull(DcardParser.sanitizeAvatarUrl("https://198.18.0.1/a.jpg"))
        assertNull(DcardParser.sanitizeAvatarUrl("https://cdn.dcard.tw/icon.svg"))
        assertNotNull(DcardParser.sanitizeAvatarUrl("https://megapx-assets.dcard.tw/images/abc/full.jpeg"))

        // Unique author key: OP & @persona only; school/anon return null
        assertEquals("op", DcardParser.uniqueCommentAuthorKey("國立臺灣大學", isHost = true, authorKey = null))
        assertEquals("persona:alice_tw", DcardParser.uniqueCommentAuthorKey("@Alice_TW", isHost = false, authorKey = null))
        assertNull(DcardParser.uniqueCommentAuthorKey("Alice @Alice_TW", isHost = false, authorKey = null))
        assertNull(DcardParser.uniqueCommentAuthorKey("國立臺灣大學 資訊工程學系", isHost = false, authorKey = null))

        // Ordering: Pinned -> Popular -> All B1..BN strictly deduped
        val comments = listOf(
            DcardComment(floor = 1, author = "A", content = "first", likeCount = 2),
            DcardComment(floor = 2, author = "OP", content = "pinned", isHost = true, isPinned = true, likeCount = 50),
            DcardComment(floor = 3, author = "B", content = "hot", likeCount = 120),
            DcardComment(floor = 4, author = "C", content = "warm", likeCount = 15),
            DcardComment(floor = 5, author = "D", content = "plain", likeCount = 1),
            DcardComment(floor = 3, author = "B", content = "duplicate floor 3", likeCount = 120),
        )
        val sections = DcardParser.orderComments(comments, "dcard")
        assertEquals(listOf("pinned", "popular", "all"), sections.map { it.kind })
        assertEquals(listOf(2), sections[0].comments.map { it.floor })
        assertEquals(listOf(3, 4), sections[1].comments.map { it.floor })
        assertEquals(listOf(1, 5), sections[2].comments.map { it.floor })
    }

    // --- ShortMediaLink tests ---

    @Test
    fun shortMediaLinkParsingAndTaipeiDateCandidates() {
        val m1 = assertNotNull(ShortMediaLink.parse("http://www.lurl.cc/AbC12。"))
        assertEquals("lurl.cc", m1.host)
        assertEquals("AbC12", m1.code)
        assertEquals("https://lurl.cc/AbC12", m1.canonicalUrl)

        val m2 = assertNotNull(ShortMediaLink.parse("https://myppt.cc/xYz_99"))
        assertEquals("https://myppt.cc/xYz_99", m2.canonicalUrl)

        assertNull(ShortMediaLink.parse("https://lurl.cc/login"))
        assertNull(ShortMediaLink.parse("https://lurl.cc/photo.jpg"))
        assertNull(ShortMediaLink.parse("https://lurl.cc/a/b"))
        assertNull(ShortMediaLink.parse("https://example.com/AbC12"))

        // 2026-12-21T18:00:00Z = 2026-12-22 02:00 UTC+8 -> "1222"
        val dec21Utc18 = 1797876000000L
        assertEquals("1222", ShortMediaLink.formatTaipeiMmdd(dec21Utc18))
        val cands = ShortMediaLink.buildDatePasswordCandidates(postCreatedAt = dec21Utc18 - 2 * 86_400_000L, nowMs = dec21Utc18)
        assertEquals(listOf("1220", "1222", "1221"), cands)
    }

    // --- FolderTab Feeds tab separation tests ---

    @Test
    fun folderTabSeparatesFeedsFromPersonalWhileAllShowsEverything() {
        val personal = Vault(id = "v-personal", name = "Personal", owner_id = "u1")
        val shared = Vault(id = "v-shared", name = "Family", owner_id = "u1", members = 3)
        val pttFeed = Vault(
            id = "v-ptt",
            name = "PTT Stock",
            owner_id = "u1",
            chat = VaultChatSettings(feed = SpaceFeedSettings(enabled = true)),
        )
        val tgChat = Vault(
            id = "v-tg",
            name = "Telegram",
            owner_id = "u1",
            chat = VaultChatSettings(telegram = TelegramSpaceLink(chat = "12345"), feed = SpaceFeedSettings(enabled = true)),
        )
        assertTrue(pttFeed.isFeedSpace)
        assertFalse(tgChat.isFeedSpace) // Telegram spaces are never Feed Spaces

        val shown = listOf(personal, shared, pttFeed, tgChat)
        val customFolders = listOf(ChatFolder(id = "feeds", name = "My Feeds", vaultIds = listOf("v-personal")))
        val tabs = FolderTab.tabs(shown, customFolders)
        assertEquals(listOf("all", "feeds", "shared", "personal", "feeds-custom"), tabs.map { it.id })

        assertEquals(listOf("v-personal", "v-shared", "v-ptt", "v-tg"), FolderTab.spaces(FolderTab.ALL, shown, customFolders).map { it.id })
        assertEquals(listOf("v-ptt"), FolderTab.spaces(FolderTab.FEEDS, shown, customFolders).map { it.id })
        assertEquals(listOf("v-shared"), FolderTab.spaces(FolderTab.SHARED, shown, customFolders).map { it.id })
        assertEquals(listOf("v-personal", "v-tg"), FolderTab.spaces(FolderTab.PERSONAL, shown, customFolders).map { it.id })
        assertEquals(listOf("v-personal"), FolderTab.spaces("feeds-custom", shown, customFolders).map { it.id })
    }

    // --- PTT split comment merging, FeedDisplay headers, YouTube & OPML tests ---

    @Test
    fun mergePttCommentsMergesArrowContinuationsAndPreservesFloorRange() {
        val raw = listOf(
            PttComment(tag = "推", userId = "alice", content = "第一段很長很長很長很長很長很長很長很長很長", time = "12/21 10:00"),
            PttComment(tag = "→", userId = "alice", content = "接著說完第二段", time = "12/21 10:00"),
            PttComment(tag = "推", userId = "alice", content = "單獨另一次推文不該合併", time = "12/21 10:00"),
            PttComment(tag = "→", userId = "alice", content = "超過一分鐘不合併", time = "12/21 10:05"),
        )
        val merged = FeedDisplay.mergePttComments(raw)
        assertEquals(3, merged.size)
        assertEquals(1, merged[0].floor)
        assertEquals(2, merged[0].endFloor)
        assertEquals(2, merged[0].lineCount)
        assertTrue(merged[0].content.contains("接著說完第二段"))
        assertEquals(3, merged[1].floor)
        assertEquals(3, merged[1].endFloor)
        assertEquals(4, merged[2].floor)
    }

    @Test
    fun feedDisplayHeadersYouTubeAndOpmlRoundTrip() {
        val pttFeed = CardFeedSource(platform = "ptt", pttBoard = "Gossiping", author = "bob123 (Bob)")
        val h1 = FeedDisplay.formatFeedHeader(pttFeed, currentSpaceName = "PTT", title = "[問卦] 這是測試標題")
        assertEquals("bob123", h1.primary)
        assertEquals("Gossiping", h1.destination)
        assertEquals("問卦", h1.category)
        assertEquals("這是測試標題", FeedDisplay.parseFeedTitle(pttFeed, "[問卦] 這是測試標題").second)

        val dcardFeed = CardFeedSource(platform = "dcard", dcardForum = "tech_job", author = "匿名")
        // Dcard titles stay verbatim even with brackets
        assertEquals(null to "[心得] 科技業分享", FeedDisplay.parseFeedTitle(dcardFeed, "[心得] 科技業分享"))

        val yt = assertNotNull(FeedDisplay.parseYouTubeEmbed("https://youtu.be/dQw4w9WgXcQ?t=1m30s"))
        assertEquals("dQw4w9WgXcQ", yt.videoId)
        assertEquals(90, yt.startSeconds)

        val opmlXml = """
            <?xml version="1.0" encoding="UTF-8"?>
            <opml version="2.0">
              <body>
                <outline text="Tech > AI">
                  <outline type="rss" text="HN" title="Hacker News" xmlUrl="https://news.ycombinator.com/rss" />
                  <outline type="rss" text="Local" xmlUrl="http://127.0.0.1:8080/feed.xml" />
                </outline>
              </body>
            </opml>
        """.trimIndent()
        val parsed = FeedDisplay.parseOpml(opmlXml)
        assertEquals(1, parsed.size)
        assertEquals("https://news.ycombinator.com/rss", parsed[0].url)
        assertEquals("Tech > AI", parsed[0].folder)

        val built = FeedDisplay.buildOpml(
            "News",
            listOf(SpaceFeedItem(id = "f1", vaultId = "v1", kind = "rss", platform = "rss", url = "https://news.ycombinator.com/rss", title = "Hacker News")),
        )
        assertTrue(built.contains("xmlUrl=\"https://news.ycombinator.com/rss\""))
        assertEquals(1, FeedDisplay.parseOpml(built).size)
    }
}
