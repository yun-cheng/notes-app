package dev.notesapp.core

import kotlinx.serialization.json.JsonElement
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.launch
import kotlinx.coroutines.cancel

class CardSearchSnippetTest {
    private fun makeCard(
        id: String,
        title: String,
        body: String,
        type: CardType = CardType.note,
    ): Card = makeCardWithContent(id, title, Doc.fromText(body), type)

    private fun makeCardWithContent(
        id: String,
        title: String,
        content: JsonElement,
        type: CardType = CardType.note,
    ): Card = Card(
        id = id,
        vaultId = "v1",
        updatedAt = 1_000L,
        deleted = false,
        seq = 1L,
        payload = jobj(
            "type" to j(type.name),
            "title" to j(title),
            "content" to content,
            "tags" to jstrings(emptyList()),
            "createdAt" to j(1_000L),
        ),
    )

    private fun taskListDoc(items: List<Pair<Boolean, String>>): JsonElement = jobj(
        "type" to j("doc"),
        "content" to jarr(
            listOf(
                jobj(
                    "type" to j("taskList"),
                    "content" to jarr(
                        items.map { (checked, text) ->
                            jobj(
                                "type" to j("taskItem"),
                                "attrs" to jobj("checked" to j(checked)),
                                "content" to jarr(
                                    listOf(
                                        jobj(
                                            "type" to j("paragraph"),
                                            "content" to jarr(listOf(jobj("type" to j("text"), "text" to j(text)))),
                                        ),
                                    ),
                                ),
                            )
                        },
                    ),
                ),
            ),
        ),
    )

    @Test
    fun snippetSnapsStartAndEndToWordBoundaries() {
        val text = "The extraordinary expedition crossed mountains and valleys before discovering crystalline waterfalls hidden beneath ancient cedar forests near sunset today."
        val hit = CardSearch.snippet(text, listOf("crystalline"), width = 70)

        assertTrue(hit.startsWith("…"), "Expected leading ellipsis: $hit")
        assertTrue(hit.endsWith("…"), "Expected trailing ellipsis: $hit")
        assertTrue(hit.contains("crystalline"), "Expected matched term in snippet: $hit")

        val inner = hit.removePrefix("…").removeSuffix("…")
        // Snapped start must begin at a full word from the original text, not mid-word.
        val startIdx = text.indexOf(inner)
        assertTrue(startIdx > 0, "Expected snippet body to be a verbatim substring of text: $inner")
        assertTrue(text[startIdx - 1].isWhitespace(), "Snippet started mid-word: '$inner'")
        val endIdx = startIdx + inner.length
        assertTrue(endIdx < text.length && text[endIdx].isWhitespace(), "Snippet ended mid-word: '$inner'")
    }

    @Test
    fun snippetHandlesSpacelessCjkWithoutSkippingMatch() {
        val prefix = "这是一段用于测试搜索摘要窗口边界处理的非常长的连续中文段落前面包含大量无关背景描述文字用来把关键词推到后面去"
        val keyword = "樱花公园"
        val suffix = "后面也有非常长的一段没有任何空格的中文描述内容用来确认截断逻辑在无空格文本下依然稳定并且不会丢弃匹配关键词"
        val text = prefix + keyword + suffix

        val hit = CardSearch.snippet(text, CardSearch.tokenize(keyword).map { it.lowercase() }, width = 60)

        assertTrue(hit.contains(keyword), "Expected CJK keyword preserved in snippet: $hit")
        assertTrue(hit.startsWith("…"), "Expected leading ellipsis for deep CJK match: $hit")
        assertTrue(hit.endsWith("…"), "Expected trailing ellipsis for long CJK suffix: $hit")
    }

    @Test
    fun snippetAvoidsRepeatingFirstLineOfUntitledMultilineNote() {
        val untitled = makeCard(
            id = "u1",
            title = "",
            body = "Weekly grocery list\nApples, oat milk, and roasted coffee beans",
        )
        val singleLine = makeCard(
            id = "u2",
            title = "",
            body = "Single line grocery reminder",
        )
        val titled = makeCard(
            id = "t1",
            title = "Shopping",
            body = "Weekly grocery list\nApples and coffee",
        )

        val index = CardIndex(listOf(untitled, singleLine, titled))
        val search = CardSearch(index)

        // Searching a word in line 1 of an untitled multi-line note shows line 2 in the snippet instead of repeating line 1.
        val matchLine1 = search.search("grocery").first { it.card.id == "u1" }
        assertEquals("Weekly grocery list", matchLine1.card.displayTitle)
        assertFalse(matchLine1.snippet.startsWith("Weekly grocery list"), "Snippet repeated line 1: ${matchLine1.snippet}")
        assertTrue(matchLine1.snippet.contains("Apples, oat milk"), "Expected line 2 body in snippet: ${matchLine1.snippet}")

        // Searching a word in line 2 also avoids repeating line 1.
        val matchLine2 = search.search("coffee").first { it.card.id == "u1" }
        assertFalse(matchLine2.snippet.contains("Weekly grocery list"), "Snippet should omit untitled line 1: ${matchLine2.snippet}")
        assertTrue(matchLine2.snippet.contains("roasted coffee beans"))

        // Single-line untitled note retains its text (no extra lines exist to fall back to).
        val singleHit = search.search("reminder").first { it.card.id == "u2" }
        assertTrue(singleHit.snippet.contains("reminder"))

        // Titled note keeps line 1 of its body intact because the title is separate.
        val titledHit = search.search("grocery").first { it.card.id == "t1" }
        assertTrue(titledHit.snippet.contains("Weekly grocery list"))
    }

    @Test
    fun snippetHandlesTurkishCaseExpansionWithoutIndexOutOfBounds() {
        val text = "İ".repeat(30) + "a".repeat(25) + "needle"
        val hit = CardSearch.snippet(text, listOf("needle"))

        assertTrue(hit.startsWith("…"), "Expected leading ellipsis: $hit")
        assertTrue(hit.endsWith("needle"), "Expected snippet to end with needle: $hit")
        assertTrue(hit.contains("needle"), "Expected matched term in snippet: $hit")
        assertEquals("…" + text.substring(15), hit)
    }

    @Test
    fun snippetKeepsLongUntitledFirstLineWhenMatchSitsInTruncatedTail() {
        val line1 = "Planning the spring itinerary for all regional train stops and a telescope"
        assertTrue(line1.indexOf("telescope") >= 60 && line1.length <= 80)
        val line2 = "Bring a raincoat and comfortable walking shoes."
        val card = makeCard(id = "u-long", title = "", body = "$line1\n$line2")
        val index = CardIndex(listOf(card))
        val text = index.text(card)
        val search = CardSearch(index)

        // Match at offset >= 60 in line 1 falls back to full text so the deep hit is not dropped.
        assertEquals(text, CardSearch.snippetText(card, text, listOf("telescope")))
        val deepHit = search.search("telescope").first { it.card.id == "u-long" }
        assertTrue(deepHit.snippet.contains("telescope"), "Expected deep line-1 hit in snippet: ${deepHit.snippet}")

        // Match early in the same long line 1 still skips line 1 to avoid repeating the visible title start.
        assertEquals(line2, CardSearch.snippetText(card, text, listOf("planning")))
        val earlyHit = search.search("planning").first { it.card.id == "u-long" }
        assertEquals(line2, earlyHit.snippet)
    }

    @Test
    fun snippetStripsListMarkersWhenDeduplicatingUntitledFirstLine() {
        val bullet = makeCard(id = "l-bullet", title = "", body = "• Pack passport\n• Charge camera")
        val unchecked = makeCardWithContent(
            id = "l-unchecked",
            title = "",
            content = taskListDoc(listOf(false to "Review checklist", false to "Send summary")),
        )
        val checked = makeCardWithContent(
            id = "l-checked",
            title = "",
            content = taskListDoc(listOf(true to "Book flights", false to "Reserve hotel")),
        )
        val ordered = makeCard(id = "l-ordered", title = "", body = "1. Gather receipts\n2. Submit expense report")

        // Verify Doc.firstLine retains task checkboxes (☐ / ☑) that LIST_MARKER_PREFIX strips before deduping.
        assertTrue(Doc.firstLine(unchecked.content).startsWith("☐ "))
        assertTrue(Doc.firstLine(checked.content).startsWith("☑ "))

        val index = CardIndex(listOf(bullet, unchecked, checked, ordered))
        val search = CardSearch(index)

        val bulletHit = search.search("passport").first { it.card.id == "l-bullet" }
        assertFalse(bulletHit.snippet.contains("Pack passport"), "Bullet line 1 repeated: ${bulletHit.snippet}")
        assertEquals("Charge camera", bulletHit.snippet)

        val uncheckedHit = search.search("checklist").first { it.card.id == "l-unchecked" }
        assertFalse(uncheckedHit.snippet.contains("Review checklist"), "Unchecked task line 1 repeated: ${uncheckedHit.snippet}")
        assertEquals("Send summary", uncheckedHit.snippet)

        val checkedHit = search.search("flights").first { it.card.id == "l-checked" }
        assertFalse(checkedHit.snippet.contains("Book flights"), "Checked task line 1 repeated: ${checkedHit.snippet}")
        assertEquals("Reserve hotel", checkedHit.snippet)

        val orderedHit = search.search("receipts").first { it.card.id == "l-ordered" }
        assertFalse(orderedHit.snippet.contains("Gather receipts"), "Ordered line 1 repeated: ${orderedHit.snippet}")
        assertEquals("Submit expense report", orderedHit.snippet)
    }

    @Test
    fun snippetDeduplicatesOver80CharUntitledFirstLineAndRenamedCardLinks() {
        val line1 = "Planning the autumn itinerary across regional rail stations in Kyoto, Nara, Kanazawa, and a mountain telescope"
        assertTrue(line1.length > 80, "Expected line 1 longer than 80 chars, got ${line1.length}")
        val line2 = "Pack an umbrella and comfortable walking shoes."
        val longCard = makeCard(id = "u-over80", title = "", body = "$line1\n$line2")

        val linkedTarget = makeCard(id = "c-target", title = "Renamed Project Spec", body = "Spec details")
        val cardLinkDoc = jobj(
            "type" to j("doc"),
            "content" to jarr(
                listOf(
                    jobj(
                        "type" to j("paragraph"),
                        "content" to jarr(
                            listOf(
                                jobj("type" to j("text"), "text" to j("Review ")),
                                jobj(
                                    "type" to j("cardLink"),
                                    "attrs" to jobj("id" to j("c-target"), "label" to j("Old Draft Label")),
                                ),
                                jobj("type" to j("text"), "text" to j(" before launch")),
                            ),
                        ),
                    ),
                    jobj(
                        "type" to j("paragraph"),
                        "content" to jarr(listOf(jobj("type" to j("text"), "text" to j("Confirm checklist items with design.")))),
                    ),
                ),
            ),
        )
        val linkCard = makeCardWithContent(id = "u-link", title = "", content = cardLinkDoc)

        val index = CardIndex(listOf(longCard, linkedTarget, linkCard))
        val search = CardSearch(index)

        // Match early in >80-char line 1 skips line 1 and shows line 2 instead of repeating the title.
        val earlyHit = search.search("planning").first { it.card.id == "u-over80" }
        assertFalse(earlyHit.snippet.contains("Planning the autumn"), "Expected >80-char line 1 deduplicated: ${earlyHit.snippet}")
        assertEquals(line2, earlyHit.snippet)

        // Match in line 2 also skips >80-char line 1 cleanly.
        val line2Hit = search.search("umbrella").first { it.card.id == "u-over80" }
        assertFalse(line2Hit.snippet.contains("Planning the autumn"), "Expected >80-char line 1 omitted for line-2 hit: ${line2Hit.snippet}")
        assertEquals(line2, line2Hit.snippet)

        // Match deep in >80-char line 1 (past offset 60) still keeps the deep match visible in the snippet.
        val deepHit = search.search("telescope").first { it.card.id == "u-over80" }
        assertTrue(deepHit.snippet.contains("telescope"), "Expected deep >80-char hit retained: ${deepHit.snippet}")

        // Untitled card whose line 1 contains a renamed cardLink still deduplicates line 1 via index.titleOf.
        val linkHit = search.search("checklist").first { it.card.id == "u-link" }
        assertFalse(linkHit.snippet.contains("Renamed Project Spec"), "Expected renamed cardLink line 1 omitted: ${linkHit.snippet}")
        assertEquals("Confirm checklist items with design.", linkHit.snippet)
    }

    @Test
    fun searchMatchesTurkishDottedCapitalIInQueryAndSnippet() {
        val card = makeCard(
            id = "tr-1",
            title = "Travel notes",
            body = "Visit İstanbul mosques and İş bank museum",
        )
        val index = CardIndex(listOf(card))
        val search = CardSearch(index)

        val istanbulHits = search.search("İstanbul")
        assertEquals(1, istanbulHits.size, "Expected Turkish 'İstanbul' query to match")
        assertEquals("tr-1", istanbulHits.first().card.id)
        assertTrue(istanbulHits.first().snippet.contains("İstanbul"), "Expected snippet to include İstanbul: ${istanbulHits.first().snippet}")

        // Short 2-char Turkish word with fuzz = 0 verifies exact term normalization (not fuzzy fallback).
        val shortHits = search.search("İş")
        assertEquals(1, shortHits.size, "Expected short Turkish 'İş' query to match exactly")
        assertEquals("tr-1", shortHits.first().card.id)
    }

    @Test
    fun lengthBucketedFuzzySearchAndPrecomputedKindMaskScaleCleanly() {
        val cards = ArrayList<Card>(2_504)
        for (i in 0 until 2_500) {
            cards.add(makeCard("bulk-$i", "Journal entry $i", "Routine log item number $i with standard text."))
        }
        cards.add(
            makeCardWithContent(
                id = "photo-hit",
                title = "Architecture blueprints",
                content = jobj(
                    "type" to j("doc"),
                    "content" to jarr(
                        listOf(
                            jobj("type" to j("photo"), "attrs" to jobj("id" to j("p-1"))),
                            jobj("type" to j("paragraph"), "content" to jarr(listOf(jobj("type" to j("text"), "text" to j("See https://example.com/spec"))))),
                        ),
                    ),
                ),
            ),
        )
        cards.add(
            makeCardWithContent(
                id = "file-hit",
                title = "Architecture report",
                content = jobj(
                    "type" to j("doc"),
                    "content" to jarr(
                        listOf(
                            jobj("type" to j("file"), "attrs" to jobj("id" to j("f-1"), "mime" to j("application/pdf"))),
                        ),
                    ),
                ),
            ),
        )

        val search = CardSearch(CardIndex(cards))

        // 1-typo fuzzy search across 2,500+ docs must match via length buckets and carry precomputed kindMasks.
        val hits = search.search("architcture")
        assertEquals(2, hits.size)
        val byId = hits.associateBy { it.card.id }
        val photoHit = byId.getValue("photo-hit")
        assertEquals(CardSearch.KIND_PHOTO or CardSearch.KIND_LINK, photoHit.kindMask)
        assertEquals(CardSearch.contentKindMask(photoHit.card), photoHit.kindMask)

        val fileHit = byId.getValue("file-hit")
        assertEquals(CardSearch.KIND_FILE, fileHit.kindMask)
        assertEquals(CardSearch.contentKindMask(fileHit.card), fileHit.kindMask)
    }

    @Test
    fun `finds the same words made across threads as made at once, and stops once cancelled`() {
        val cards = (0 until 900).map { i ->
            makeCardWithContent(
                id = "c$i",
                title = if (i % 3 == 0) "Trip $i" else "",
                content = jobj("type" to j("doc"), "content" to jarr(listOf(jobj("type" to j("paragraph"), "content" to jarr(listOf(jobj("type" to j("text"), "text" to j("trip word$i 京都 shared${i % 7}")))))))),
            )
        }
        val index = CardIndex(cards)
        val built = runBlocking { CardSearch.build(index) }
        val atOnce = CardSearch(index)
        for (query in listOf("trip", "shared3", "word41", "京", "都 shared", "shered3 tri", "nowhere")) {
            assertEquals(atOnce.search(query).map { it.card.id }, built.search(query).map { it.card.id }, query)
        }
        assertEquals(900, built.search("trip").size)
        // A word in both the title and the text counts for more than one in the text alone.
        assertTrue(built.search("trip").take(300).all { it.card.title.startsWith("Trip") })

        // A sync makes a new one for each page of cards; an old one going on after it's cancelled would pile up.
        for (some in listOf(index, CardIndex(cards.take(20)))) {
            var made = false
            runBlocking { launch { coroutineContext.cancel(); CardSearch.build(some); made = true }.join() }
            assertFalse(made)
        }
    }
}
