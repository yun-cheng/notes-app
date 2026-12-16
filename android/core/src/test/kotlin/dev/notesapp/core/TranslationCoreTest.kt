package dev.notesapp.core

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue
import java.util.Locale

class TranslationCoreTest {
    private fun noteCard(
        id: String,
        title: String = "",
        body: String = "",
        vaultId: String = "v1",
        createdAt: Long = 1000L,
        authorId: String? = null,
        sentTranslation: SentTranslation? = null,
    ): Card {
        var payload = jobj(
            "type" to j("note"),
            "title" to j(title),
            "content" to Doc.fromText(body),
            "createdAt" to j(createdAt),
        )
        if (authorId != null) {
            payload = payload.with("author", CardAuthor(authorId, authorId).json)
        }
        var card = Card(id, vaultId, createdAt, false, 1L, payload)
        if (sentTranslation != null) card = card.withSentTranslation(sentTranslation)
        return card
    }

    @Test
    fun `language normalization keeps Simplified and Traditional Chinese distinct`() {
        assertEquals("zh-hans", TranslationCore.canonicalLang("zh"))
        assertEquals("zh-hans", TranslationCore.canonicalLang("zh-CN"))
        assertEquals("zh-hant", TranslationCore.canonicalLang("zh-TW"))
        assertEquals("zh-hant", TranslationCore.canonicalLang("zh-Hant"))
        assertFalse(TranslationCore.sameLanguageCode("zh-Hans", "zh-Hant"))
        assertTrue(TranslationCore.sameLanguageCode("zh-TW", "zh-Hant"))
        assertTrue(TranslationCore.sameLanguageCode("en-US", "en"))
        assertEquals("zh-Hant", TranslationCore.defaultTargetLanguage(Locale.TAIWAN))
        assertEquals("zh-Hans", TranslationCore.defaultTargetLanguage(Locale.CHINA))
        assertEquals("zh-Hans", TranslationCore.defaultSendLanguage("en"))
        assertEquals("en", TranslationCore.defaultSendLanguage("zh-Hant"))
    }

    @Test
    fun `languageOptionLabel leads with UI locale name and appends native script`() {
        val jaLabel = TranslationCore.languageOptionLabel("ja", Locale.US)
        assertTrue(jaLabel.startsWith("Japanese"))
        assertTrue(jaLabel.contains("日本語"))
        val enLabel = TranslationCore.languageOptionLabel("en", Locale.US)
        assertEquals("English", enLabel)
    }

    @Test
    fun `space translate config and skipLangs draft roundtrip matches Web schema`() {
        val cfg = SpaceTranslateConfig(
            enabled = true,
            to = "zh-Hant",
            mode = TranslateDisplayMode.replace,
            sendEnabled = true,
            sendTo = "ja",
        )
        val encoded = TranslationCore.encodeSpaceTranslate(cfg)
        assertEquals(cfg, TranslationCore.parseSpaceTranslate(encoded, Locale.US))

        val skipJson = TranslationCore.encodeSkipLangsDraft(listOf("en", "zh-Hant", "zh-TW", "ja"))
        assertNotNull(skipJson)
        val parsed = TranslationCore.parseSkipLangsDraft(skipJson)
        assertEquals(listOf("en", "zh-Hant", "ja"), parsed)
        assertTrue(TranslationCore.matchesSkipLang("zh-TW", parsed))
        assertFalse(TranslationCore.matchesSkipLang("zh-Hans", parsed))
        assertNull(TranslationCore.encodeSkipLangsDraft(emptyList()))
    }

    @Test
    fun `extractCardTranslationPieces matches Web shape and skips non-translatable cards`() {
        val card = noteCard("c1", title = "Title", body = "Hello world")
        assertEquals(listOf("Title", "Hello world"), TranslationCore.extractCardTranslationPieces(card))

        val urlOnly = noteCard("c2", title = "", body = "https://example.com 12345")
        assertNull(TranslationCore.extractCardTranslationPieces(urlOnly))

        val emojiOnly = noteCard("c3", title = "", body = "🎉🔥")
        assertNull(TranslationCore.extractCardTranslationPieces(emojiOnly))
    }

    @Test
    fun `detectScriptLanguage and inferSendLanguage prioritize reply then other participants`() {
        assertEquals("ja", TranslationCore.detectScriptLanguage("おはようございます"))
        assertEquals("ko", TranslationCore.detectScriptLanguage("안녕하세요"))
        assertEquals("zh-Hant", TranslationCore.detectScriptLanguage("這是一個繁體中文測試"))
        assertEquals("zh-Hans", TranslationCore.detectScriptLanguage("这是一个简体中文测试"))
        assertNull(TranslationCore.detectScriptLanguage("Plain English text"))

        val replyCard = noteCard("r1", body = "안녕하세요", createdAt = 100L, authorId = "u2")
        val chatCard = noteCard("c2", body = "おはよう", createdAt = 200L, authorId = "u2")
        val myCard = noteCard("m1", body = "Hello", createdAt = 300L, authorId = "u1")

        val fromReply = TranslationCore.inferSendLanguage(
            cards = listOf(replyCard, chatCard, myCard),
            replyToId = "r1",
            accountId = "u1",
            myAliasId = null,
            readingTo = "en",
            detectedFrom = { null },
            fallback = "zh-Hans",
        )
        assertEquals(InferredSendLanguage("ko", inferred = true, source = "reply"), fromReply)

        val fromChat = TranslationCore.inferSendLanguage(
            cards = listOf(chatCard, myCard),
            replyToId = null,
            accountId = "u1",
            myAliasId = null,
            readingTo = "en",
            detectedFrom = { null },
            fallback = "zh-Hans",
        )
        assertEquals(InferredSendLanguage("ja", inferred = true, source = "chat"), fromChat)
    }

    @Test
    fun `sentTranslation roundtrips on Card and resolves natively in bubble`() {
        val sent = SentTranslation(
            from = "en",
            to = "ja",
            pieces = listOf("", "こんにちは"),
            source = "\nHello",
            via = TranslationEngine.server,
            sig = "hmac-sig-123",
        )
        val card = noteCard("c1", body = "Hello", sentTranslation = sent)
        assertEquals(sent, card.sentTranslation)

        val resolved = TranslationCore.resolveBubbleTranslation(
            sentTranslation = card.sentTranslation,
            pieces = listOf("", "Hello"),
            translation = null,
            autoOn = false,
            targetTo = null,
            mode = null,
            skipLangs = emptyList(),
            mine = true,
        )
        assertEquals(sent, resolved.sentTr)
        assertEquals(listOf("", "こんにちは"), resolved.done?.pieces)
        assertEquals(TranslationEngine.server, resolved.done?.via)
        assertTrue(resolved.bilingual)
    }

    @Test
    fun `MemoryStore persists and deletes SavedTranslation rows`() {
        val store = MemoryStore()
        val tr = SavedTranslation(
            cardId = "c1",
            source = "\nおはよう",
            pieces = listOf("", "Good morning"),
            from = "ja",
            to = "en",
            shown = true,
            auto = true,
            via = TranslationEngine.server,
            savedAt = 1234L,
        )
        store.putTranslation(tr)
        assertEquals(listOf(tr), store.listTranslations())
        store.deleteTranslations(listOf("c1"))
        assertTrue(store.listTranslations().isEmpty())
    }

    @Test
    fun `extractEntryTranslationPieces matches Card for multiline notes and code blocks`() {
        val doc = Doc.of(
            listOf(
                jobj("type" to j("paragraph"), "content" to jarr(listOf(jobj("type" to j("text"), "text" to j("First line"))))),
                jobj("type" to j("paragraph"), "content" to jarr(listOf(jobj("type" to j("text"), "text" to j("Second line"))))),
                jobj("type" to j("codeBlock"), "content" to jarr(listOf(jobj("type" to j("text"), "text" to j("val x = 1"))))),
                jobj("type" to j("paragraph"), "content" to jarr(listOf(jobj("type" to j("text"), "text" to j("After code"))))),
            ),
        )
        val entry = Entry(Entry.Kind.note, title = "", content = doc, tags = emptyList())
        val entryPieces = TranslationCore.extractEntryTranslationPieces(entry)!!
        assertEquals(listOf("", "First line\nSecond line", "After code"), entryPieces)

        val sent = SentTranslation(
            from = "en",
            to = "ja",
            pieces = listOf("", "一行目\n二行目", "コードの後"),
            source = entryPieces.joinToString("\n"),
            via = TranslationEngine.server,
        )
        val card = Card(
            id = "c-multi",
            vaultId = "v1",
            updatedAt = 1000L,
            deleted = false,
            seq = 1L,
            payload = jobj("type" to j("note"), "title" to j(""), "content" to doc, "createdAt" to j(1000L)),
        ).withSentTranslation(sent)
        val cardPieces = TranslationCore.extractCardTranslationPieces(card)!!
        assertEquals(entryPieces, cardPieces)
        assertEquals(sent, TranslationCore.validSentTranslation(card.sentTranslation, cardPieces))
    }
}
