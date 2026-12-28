package dev.notesapp.core

import kotlinx.serialization.json.JsonElement
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotEquals
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

/** The cases of the web's `linkAddress.test.ts` and `FeedReaderBody.test.ts`. */
class FeedLinksTest {
    private val a = "https://www.threads.com/@someone/post/DExample123"
    private val b = "https://news.example.com/story/42"

    @Test
    fun oneLinkHoweverItsAddressWasShared() {
        val key = FeedLinks.sameLinkKey(a)
        assertEquals("threads.com/@someone/post/DExample123", key)
        assertEquals(key, FeedLinks.sameLinkKey("https://www.threads.net/@someone/post/DExample123?xmt=AQF0abc&slof=1"))
        assertEquals(key, FeedLinks.sameLinkKey("http://threads.com/@someone/post/DExample123/?igshid=x&utm_source=share"))
        assertEquals("example.com/a", FeedLinks.sameLinkKey("https://www.Example.com:443/a/"))
        assertEquals(FeedLinks.sameLinkKey("https://example.com/s?q=a%20b&flag"), FeedLinks.sameLinkKey("https://example.com/s?q=a%20b&flag&utm_medium=x"))
        assertEquals(FeedLinks.sameLinkKey("https://example.com/%E4%B8%AD"), FeedLinks.sameLinkKey("https://example.com/中"))
        assertNull(FeedLinks.sameLinkKey("javascript:alert(1)"))
        for ((x, y) in listOf(
            "https://example.com/watch?v=1" to "https://example.com/watch?v=2",
            "https://app.example/#/post/1" to "https://app.example/#/post/2",
            "https://example.org/wiki/X#History" to "https://example.org/wiki/X#Reception",
            "https://example.com/A" to "https://example.com/a",
            "https://www.com/" to "https://m.com/",
        )) assertNotEquals(FeedLinks.sameLinkKey(x), FeedLinks.sameLinkKey(y))
    }

    @Test
    fun aSignInPageGivenInsteadIsKnownByWhereTheLinkLed() {
        for ((asked, got) in listOf(
            "https://www.threads.net/@someone/post/DExample123" to "https://www.threads.com/?error=invalid_post",
            "https://www.instagram.com/p/Example/" to "https://www.instagram.com/accounts/login/?next=%2Fp%2FExample%2F",
            "https://www.linkedin.com/posts/x" to "https://www.linkedin.com/authwall?trk=x",
            "https://x.com/a/status/1" to "https://x.com/i/flow/login?redirect_after_login=%2Fa",
            "https://git.example/team/repo" to "https://git.example/users/sign_in",
        )) assertTrue(FeedLinks.isLoginWall(asked, got), "$asked -> $got")
        for ((asked, got) in listOf(
            a.replace(".com", ".net") to a,
            "https://short.example/a/b" to "https://shop.example/",
            "https://short.example/x" to "https://developers.example.com/identity/sign-in/web",
            "https://example.com/index.html" to "https://example.com/",
            "https://example.com/2024/05/post" to "https://example.com/?p=123",
            "https://example.com/login" to "https://example.com/signin",
            "https://example.com/blog/login-tips" to "https://example.com/blog/login-tips/",
            "https://git.example/org/login-old" to "https://git.example/org/login",
            "https://example.com/?p=55" to "https://example.com/blog/checkpoint",
            "not a link" to "https://example.com/",
        )) assertFalse(FeedLinks.isLoginWall(asked, got), "$asked -> $got")
    }

    @Test
    fun aSignInPageIsKnownByItsTitleOnSitesThatDoIt() {
        for (title in listOf(
            "Threads • Log in", "Login • Instagram", "Log in | Facebook", "Log in", "Log into Facebook",
            "Facebook – log in or sign up", "Log in to X / X", "登入 Facebook", "Instagram | 登入",
        )) assertTrue(FeedLinks.isLoginWall(a, a, title), title)
        for (title in listOf(
            null, "", "Someone (@someone) on Threads", "How to log in to your router", "Post-Login on Threads",
            "Log into Facebook without a phone number, says a new guide",
        )) assertFalse(FeedLinks.isLoginWall(a, a, title), title)
        val guide = "https://docs.example.com/auth/start"
        for (title in listOf("Login – Django documentation", "Sign In - Song by Foo", "Log in")) assertFalse(FeedLinks.isLoginWall(guide, guide, title), title)
    }

    @Test
    fun onlyAPublicPageThatIsntThePostItselfIsACard() {
        for (url in listOf(
            "https://example.com:8080/x", "http://localhost/x", "https://user:pass@example.com/x", "https://lurl.cc/abc",
            "https://[2001:2::1]/x", "https://zh.wikipedia.org/wiki/" + "中".repeat(300), "http://192.168.1.2/x",
        )) assertFalse(FeedLinks.isPreviewable(url), url)
        assertEquals("news.example.com/story/42", FeedLinks.cardKey(b, "https://www.dcard.tw/f/tech/p/250000999"))
        assertNull(FeedLinks.cardKey("$b?utm_source=x", b))
        assertNull(FeedLinks.cardKey("https://www.dcard.tw/p/250000999", "https://www.dcard.tw/f/tech/p/250000999"))
        assertNotNull(FeedLinks.cardKey("https://www.dcard.tw/f/tech/p/250000998", "https://www.dcard.tw/f/tech/p/250000999"))
    }

    // takeLineEnd

    private fun t(text: String, href: String? = null, mark: String? = null): JsonElement {
        val marks = listOfNotNull(href?.let { jobj("type" to j("link"), "attrs" to jobj("href" to j(it))) }, mark?.let { jobj("type" to j(it)) })
        return if (marks.isEmpty()) jobj("type" to j("text"), "text" to j(text)) else jobj("type" to j("text"), "text" to j(text), "marks" to jarr(marks))
    }

    private val cardLink = jobj("type" to j("cardLink"), "attrs" to jobj("id" to j("x")))
    private fun words(line: List<JsonElement>) = line.joinToString("") { it["text"].str ?: Doc.type(it).orEmpty() }

    private fun run(
        vararg line: JsonElement,
        decide: (String, Boolean) -> FeedLinks.LineEnd = { _, _ -> FeedLinks.LineEnd.TAKE },
    ): Pair<String, List<String>> {
        val urls = mutableListOf<String>()
        val left = FeedLinks.takeLineEnd(line.toList()) { url, withWords ->
            decide(url, withWords).also { if (it == FeedLinks.LineEnd.TAKE) urls.add(0, url) }
        }
        return words(left) to urls
    }

    @Test
    fun takesAnAddressThatEndsALine() {
        for (line in listOf(t(a), t("  $a  "), t(a, a), t("threads.com/@someone/po…", a), t("www.threads.com/@someone/po...", a))) {
            assertEquals("" to listOf(a), run(line))
        }
        assertEquals("來源：" to listOf(a), run(t("來源：$a")))
        assertEquals("看這篇 " to listOf(a), run(t("看這篇 "), t(a, a), t("。")))
        assertEquals("兩篇 " to listOf(a, b), run(t("兩篇 $a $b")))
        assertEquals("" to listOf(a), run(t(": $a")))
        assertEquals("" to listOf(a), run(t("→ "), t(a, a)))
        assertEquals("cardLink " to listOf(a), run(cardLink, t(" $a")))
        assertEquals("" to listOf("https://people.example.edu/~"), run(t("https://people.example.edu/~")))
        assertEquals("" to listOf("https://example.com/中"), run(t("EXAMPLE.com/%E4%B8%AD", "https://example.com/中")))
    }

    @Test
    fun leavesOneThatsPartOfASentenceOrCutShort() {
        for (line in listOf(
            listOf(t("看 $a 這篇")), listOf(t("（來源 $a）")), listOf(t("$a ?")), listOf(t("全文", a)), listOf(t("threads.com", b)),
            listOf(t(a, mark = "code")), listOf(t(a), cardLink), listOf(t("No link here.")), listOf(t("。")), emptyList(),
            listOf(t("$a…")), listOf(t("$a...")), listOf(t("今天天氣很好"), t("…", a)),
        )) assertEquals(words(line) to emptyList(), run(*line.toTypedArray()))
        assertEquals("▶ " to listOf(a), run(t("▶", b), t(" $a")))
        assertEquals("★★★★☆ " to listOf(a), run(t("★★★★☆ $a")))
    }

    @Test
    fun stopsWhereItsToldAndPassesOverAPhoto() {
        val photo = "https://i.imgur.com/AbCd123.jpg"
        fun only(url: String, other: FeedLinks.LineEnd) = { u: String, _: Boolean -> if (u == url) FeedLinks.LineEnd.TAKE else other }
        assertEquals("$a " to listOf(b), run(t("$a $b"), decide = only(b, FeedLinks.LineEnd.LEAVE)))
        assertEquals("$a $b" to emptyList(), run(t("$a $b"), decide = only(a, FeedLinks.LineEnd.LEAVE)))
        assertEquals("看 $b。" to emptyList(), run(t("看 $b。"), decide = { _, _ -> FeedLinks.LineEnd.PASS }))
        assertEquals(photo to listOf(a), run(t("$a $photo"), decide = only(a, FeedLinks.LineEnd.PASS)))
        assertEquals("看 $photo" to listOf(a), run(t("看 "), t(a, a), t(" "), t(photo, photo), decide = only(a, FeedLinks.LineEnd.PASS)))
    }

    @Test
    fun saysWhetherThereAreWordsBeforeTheAddress() {
        val said = mutableListOf<Boolean>()
        val note = { _: String, withWords: Boolean -> said.add(withWords); FeedLinks.LineEnd.TAKE }
        run(t("原文：$a"), decide = note)
        run(t(": $a"), decide = note)
        run(t("來源 ", mark = "bold"), t(a, a), decide = note)
        run(t("$a $b"), decide = note)
        run(t("▶", a), t(" $b"), decide = note)
        assertEquals(listOf(true, false, true, false, false, true), said)
    }

    @Test
    fun knowsAnAddressTheBbsCutAtItsMargin() {
        val full = listOf(t("字".repeat(19) + "https://news.example.com/2024/12/27/b"))
        assertTrue(FeedLinks.isCutAtMargin(full, listOf(t("usiness/story-123.html 這篇很棒"))))
        assertTrue(FeedLinks.isCutAtMargin(full, listOf(t("-123.html"))))
        assertFalse(FeedLinks.isCutAtMargin(full, null))
        for (next in listOf("", "這篇很棒", "--", "======", "https://b.example/x")) assertFalse(FeedLinks.isCutAtMargin(full, listOf(t(next))), next)
        assertFalse(FeedLinks.isCutAtMargin(listOf(t(a)), listOf(t("Read.me"))))
    }
}
