package dev.notesapp.app

import dev.notesapp.core.Card
import dev.notesapp.core.CardSearch
import dev.notesapp.core.CardType
import dev.notesapp.core.j
import dev.notesapp.core.jarr
import dev.notesapp.core.jobj
import kotlinx.serialization.json.JsonElement
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class SearchKindTest {
    private fun arr(vararg items: JsonElement) = jarr(items.toList())

    private fun card(
        id: String,
        type: CardType = CardType.note,
        content: JsonElement = jobj("type" to j("doc")),
        pages: List<JsonElement> = emptyList(),
    ): Card = Card(
        id = id,
        vaultId = "v1",
        updatedAt = 1L,
        deleted = false,
        seq = 0L,
        payload = jobj(
            "type" to j(type.name),
            "title" to j(id),
            "content" to content,
            "pages" to if (pages.isEmpty()) null else jarr(pages),
        ),
    )

    @Test
    fun classifiesMediaVideoFilesLinksBackPagesAndTags() {
        val photo = card("p", content = jobj("type" to j("doc"), "content" to arr(jobj("type" to j("photo"), "attrs" to jobj("id" to j("img-1"))))))
        assertEquals(SEARCH_KIND_PHOTO, searchKindMask(photo))
        assertTrue(matchesSearchKind(photo, searchKindMask(photo), SearchKind.Photo))
        assertFalse(matchesSearchKind(photo, searchKindMask(photo), SearchKind.File))

        val video = card("v", content = jobj("type" to j("doc"), "content" to arr(jobj("type" to j("file"), "attrs" to jobj("id" to j("vid-1"), "mime" to j("video/mp4"))))))
        assertEquals(SEARCH_KIND_PHOTO or SEARCH_KIND_FILE, searchKindMask(video))

        val pdf = card("f", content = jobj("type" to j("doc"), "content" to arr(jobj("type" to j("file"), "attrs" to jobj("id" to j("pdf-1"), "mime" to j("application/pdf"))))))
        assertEquals(SEARCH_KIND_FILE, searchKindMask(pdf))

        val linkMark = card(
            "lm",
            content = jobj(
                "type" to j("doc"),
                "content" to arr(
                    jobj(
                        "type" to j("paragraph"),
                        "content" to arr(
                            jobj(
                                "type" to j("text"),
                                "text" to j("docs"),
                                "marks" to arr(jobj("type" to j("link"), "attrs" to jobj("href" to j("https://example.com")))),
                            ),
                        ),
                    ),
                ),
            ),
        )
        assertEquals(SEARCH_KIND_LINK, searchKindMask(linkMark))

        val mailto = card(
            "m",
            content = jobj(
                "type" to j("doc"),
                "content" to arr(
                    jobj(
                        "type" to j("paragraph"),
                        "content" to arr(
                            jobj(
                                "type" to j("text"),
                                "text" to j("mail"),
                                "marks" to arr(jobj("type" to j("link"), "attrs" to jobj("href" to j("mailto:a@b.com")))),
                            ),
                        ),
                    ),
                ),
            ),
        )
        assertEquals(0, searchKindMask(mailto))

        val backPage = card(
            "b",
            type = CardType.todo,
            pages = listOf(
                jobj(
                    "type" to j("doc"),
                    "content" to arr(
                        jobj("type" to j("photo"), "attrs" to jobj("id" to j("img-2"))),
                        jobj("type" to j("paragraph"), "content" to arr(jobj("type" to j("text"), "text" to j("see https://notes.dev")))),
                    ),
                ),
            ),
        )
        assertEquals(SEARCH_KIND_PHOTO or SEARCH_KIND_LINK, searchKindMask(backPage))

        val tag = card("t", type = CardType.tag, content = photo.content)
        assertEquals(0, searchKindMask(tag))

        val (_, counts) = summarizeSearchKinds(listOf(photo, video, pdf, linkMark, backPage, tag).map { CardSearch.Hit(it, "") })
        assertEquals(6, counts[SearchKind.All])
        assertEquals(4, counts[SearchKind.Note])
        assertEquals(1, counts[SearchKind.Todo])
        assertEquals(1, counts[SearchKind.Tag])
        assertEquals(3, counts[SearchKind.Photo])
        assertEquals(2, counts[SearchKind.Link])
        assertEquals(2, counts[SearchKind.File])
    }
}
