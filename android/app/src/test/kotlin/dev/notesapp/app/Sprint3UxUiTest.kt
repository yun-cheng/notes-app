package dev.notesapp.app

import android.app.Application
import android.content.Context
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.filterToOne
import androidx.compose.ui.test.getUnclippedBoundsInRoot
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithContentDescription
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onChildren
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.test.performTextInput
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.width
import androidx.test.core.app.ApplicationProvider
import dev.notesapp.core.Board
import dev.notesapp.core.CardSearch
import dev.notesapp.core.DateKey
import dev.notesapp.core.Doc
import dev.notesapp.core.Entry
import dev.notesapp.core.SaveOptions
import dev.notesapp.core.StreamFilter
import dev.notesapp.core.Vault
import dev.notesapp.core.j
import dev.notesapp.core.jarr
import dev.notesapp.core.jobj
import org.junit.After
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import kotlin.test.assertEquals
import kotlin.test.assertTrue

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], application = Application::class)
class Sprint3UxUiTest {
    @get:Rule
    val composeRule = createComposeRule()

    private lateinit var context: Context
    private lateinit var server: FakeNotesHttpServer
    private lateinit var model: AppModel

    @Before
    fun setUp() {
        context = ApplicationProvider.getApplicationContext()
        server = FakeNotesHttpServer()
    }

    @After
    fun tearDown() {
        if (::model.isInitialized) NotesUiTestEnv.tearDown(model, server) else server.close()
    }

    @Test
    fun searchPageHighlightsMatchedTermsInTitleAndSnippet() {
        val bg = Color(0x223D6B59)
        val highlighted = highlightSearchMatches("Kyoto Travel Plan", listOf("kyoto", "plan"), bg, highlightWeight = FontWeight.Medium)
        assertEquals(2, highlighted.spanStyles.size)
        assertTrue(highlighted.spanStyles.all { it.item.background == bg && it.item.fontWeight == FontWeight.Medium })
        assertEquals("Kyoto", highlighted.text.substring(highlighted.spanStyles[0].start, highlighted.spanStyles[0].end))
        assertEquals("Plan", highlighted.text.substring(highlighted.spanStyles[1].start, highlighted.spanStyles[1].end))

        // Overlapping ("plan"/"planning") and adjacent ("plan"+"book") matches merge cleanly into single spans.
        val merged = highlightSearchMatches("planbook planning plan", listOf("plan", "book", "planning"), bg, highlightWeight = FontWeight.Medium)
        assertEquals(3, merged.spanStyles.size)
        assertEquals("planbook", merged.text.substring(merged.spanStyles[0].start, merged.spanStyles[0].end))
        assertEquals("planning", merged.text.substring(merged.spanStyles[1].start, merged.spanStyles[1].end))
        assertEquals("plan", merged.text.substring(merged.spanStyles[2].start, merged.spanStyles[2].end))

        model = NotesUiTestEnv.createModel(context, server)
        NotesUiTestEnv.awaitMainIdle {
            model.save(
                listOf(
                    Entry(
                        Entry.Kind.note,
                        title = "Kyoto autumn guide",
                        content = Doc.fromText("Book Kyoto rail passes early before maple season begins."),
                        tags = emptyList(),
                    ),
                ),
                SaveOptions(vaultId = "notes-u-demo"),
            )
            model.refresh()
        }

        composeRule.setContent {
            NotesTheme {
                CompositionLocalProvider(LocalModel provides model) {
                    SearchPage(openDrawer = null)
                }
            }
        }
        composeRule.waitForIdle()

        composeRule.onNode(hasSetTextAction()).performTextInput("kyoto")
        NotesUiTestEnv.waitUntilUi(composeRule) {
            composeRule.onAllNodesWithText("Kyoto autumn guide").fetchSemanticsNodes().isNotEmpty()
        }

        val titleNode = composeRule.onNodeWithText("Kyoto autumn guide", useUnmergedTree = true).fetchSemanticsNode()
        val titleSpans = titleNode.config[SemanticsProperties.Text].first().spanStyles
        assertTrue(titleSpans.any { it.item.fontWeight == FontWeight.SemiBold && it.start == 0 && it.end == 5 })

        val snippetNode = composeRule.onNodeWithText("Book Kyoto rail passes early before maple season begins.", useUnmergedTree = true).fetchSemanticsNode()
        val snippetSpans = snippetNode.config[SemanticsProperties.Text].first().spanStyles
        assertTrue(snippetSpans.any { it.item.fontWeight == FontWeight.Medium && it.start == 5 && it.end == 10 })
    }

    @Test
    fun boardHidesWaitingBadgeTimestampAndChatActionIcons() {
        val sharedVault = Vault(id = "v-team", name = "Team", owner_id = "u-demo", created_at = 2_000L, members = 3)
        server.vaults.add(sharedVault)
        val tomorrow = DateKey.adding(1, DateKey.today())
        server.putRecord(
            id = "todo-waiting-dated",
            vaultId = sharedVault.id,
            payload = jobj(
                "type" to j("todo"),
                "title" to j("Waiting on dated design review"),
                "content" to Doc.empty,
                "tags" to jarr(emptyList()),
                "waiting" to j(true),
                "due" to j(tomorrow),
                "createdAt" to j(10_000L),
            ).toString(),
            updatedAt = 10_000L,
        )
        server.putRecord(
            id = "todo-waiting-undated",
            vaultId = sharedVault.id,
            payload = jobj(
                "type" to j("todo"),
                "title" to j("Waiting on undated vendor reply"),
                "content" to Doc.empty,
                "tags" to jarr(emptyList()),
                "waiting" to j(true),
                "createdAt" to j(20_000L),
            ).toString(),
            updatedAt = 20_000L,
        )
        model = NotesUiTestEnv.createModel(context, server)
        NotesUiTestEnv.awaitMainIdle {
            model.sync?.sync()
            model.refresh()
        }
        val datedCard = model.index.live.first { it.id == "todo-waiting-dated" }
        val undatedCard = model.index.live.first { it.id == "todo-waiting-undated" }
        // Ensure both cards are synced in a shared space so Comment would render if not suppressed by compact mode.
        assertTrue(datedCard.seq > 0 && model.canComment(datedCard))
        assertTrue(undatedCard.seq > 0 && model.canComment(undatedCard))
        assertTrue(datedCard.due != null && undatedCard.due == null)
        val datedTime = formatMillis(datedCard.createdAt, date = null)
        val undatedTime = formatMillis(undatedCard.createdAt, date = null)

        composeRule.setContent {
            NotesTheme {
                CompositionLocalProvider(LocalModel provides model) {
                    BoardView(StreamFilter(vaultId = sharedVault.id), Board.STATE)
                }
            }
        }
        composeRule.waitForIdle()

        composeRule.onNodeWithText("Waiting on dated design review").assertExists()
        composeRule.onNodeWithText("Waiting on undated vendor reply").assertExists()
        // Only the Waiting column header itself reads "Waiting"; neither BubbleTags (dated) nor BubbleMeta (undated) repeats a Waiting badge.
        composeRule.onAllNodesWithText("Waiting").assertCountEquals(1)
        // Compact board cards hide creation timestamps and chat reaction/comment/reply buttons.
        composeRule.onAllNodesWithText(datedTime).assertCountEquals(0)
        composeRule.onAllNodesWithText(undatedTime).assertCountEquals(0)
        composeRule.onAllNodesWithTag("reaction-add").assertCountEquals(0)
        composeRule.onAllNodesWithContentDescription("Comment").assertCountEquals(0)
        composeRule.onAllNodesWithContentDescription("Reply").assertCountEquals(0)
    }

    @Test
    fun templatesGalleryShowsCardsUseButtonAndTopBarNewTemplateWithoutComposer() {
        model = NotesUiTestEnv.createModel(context, server)
        NotesUiTestEnv.awaitMainIdle {
            model.repo.createEntry(
                todo = false,
                title = "Weekly standup",
                content = Doc.fromText("Highlights\nBlockers\nNext steps"),
                vaultId = "notes-u-demo",
                extra = jobj("template" to j(true)),
            )
            model.refresh()
        }

        val filter = StreamFilter(vaultId = "notes-u-demo", template = true)
        model.page = Page.Journal(filter)
        composeRule.setContent {
            NotesTheme {
                CompositionLocalProvider(LocalModel provides model, LocalCompactLayout provides false) {
                    JournalView(filter, openDrawer = null)
                }
            }
        }
        composeRule.waitForIdle()

        composeRule.onNodeWithTag("template-card").assertIsDisplayed()
        composeRule.onNodeWithText("Weekly standup").assertIsDisplayed()
        composeRule.onNodeWithText("Use").assertIsDisplayed()
        composeRule.onNodeWithText("New template").assertIsDisplayed()

        // No chat composer or chat bubble action icons appear in the Templates gallery.
        composeRule.onAllNodesWithText("Write a note…").assertCountEquals(0)
        composeRule.onAllNodesWithContentDescription("Emoji & stickers").assertCountEquals(0)
        composeRule.onAllNodesWithTag("reaction-add").assertCountEquals(0)
        composeRule.onAllNodesWithContentDescription("Reply").assertCountEquals(0)

        // Tapping Use creates a new non-template entry and opens EntrySheet on it.
        composeRule.onNodeWithText("Use").performSemanticsAction(SemanticsActions.OnClick)
        NotesUiTestEnv.waitUntilUi(composeRule) {
            model.openEntry != null && model.index.live.any { !it.template && it.title == "Weekly standup" }
        }
        assertTrue(model.index.live.any { !it.template && it.title == "Weekly standup" })

        // Tapping "New template" creates a new template card and opens it in EntrySheet.
        val existingIds = model.index.byId.keys.toSet()
        composeRule.runOnIdle { model.openEntry = null }
        composeRule.onNodeWithText("New template").performClick()
        NotesUiTestEnv.waitUntilUi(composeRule) {
            val id = model.openEntry
            id != null && id !in existingIds && model.card(id)?.template == true
        }
        val createdTemplate = model.card(model.openEntry!!)
        assertTrue(createdTemplate != null && createdTemplate.template)
        assertEquals(createdTemplate.id, model.openEntry)
    }

    @Test
    @Config(qualifiers = "w900dp-h1200dp")
    fun linksPageRendersFullWidthRowsWithRightAlignedActions() {
        model = NotesUiTestEnv.createModel(context, server)
        NotesUiTestEnv.awaitMainIdle {
            model.save(
                listOf(
                    Entry(
                        Entry.Kind.note,
                        title = "Reading list",
                        content = Doc.fromText("Check https://example.com/guide"),
                        tags = emptyList(),
                    ),
                ),
                SaveOptions(vaultId = "notes-u-demo"),
            )
            model.refresh()
        }

        composeRule.setContent {
            NotesTheme {
                CompositionLocalProvider(LocalModel provides model) {
                    LinksPage(openDrawer = null)
                }
            }
        }
        composeRule.waitForIdle()

        val cardBounds = composeRule.onNodeWithTag("link-card-full").assertIsDisplayed().getUnclippedBoundsInRoot()
        assertTrue(cardBounds.width > 600.dp, "Expected full-width link card (>600dp on 900dp root), got ${cardBounds.width}")
        composeRule.onAllNodesWithContentDescription("Copy link address").assertCountEquals(1)
        val openBounds = composeRule.onNodeWithContentDescription("Open link").assertIsDisplayed().getUnclippedBoundsInRoot()
        assertTrue(openBounds.left > cardBounds.left + 500.dp, "Expected right-aligned Open link action: card=$cardBounds, open=$openBounds")
    }

    @Test
    @Config(qualifiers = "w900dp-h1200dp")
    fun filesPageRendersFullWidthRowsWithRightAlignedActions() {
        model = NotesUiTestEnv.createModel(context, server)
        val fileDoc = jobj(
            "type" to j("doc"),
            "content" to jarr(
                listOf(
                    jobj(
                        "type" to j("file"),
                        "attrs" to jobj(
                            "id" to j("f-report"),
                            "name" to j("Q4-Report.pdf"),
                            "mime" to j("application/pdf"),
                            "size" to j(204800),
                        ),
                    ),
                    jobj(
                        "type" to j("file"),
                        "attrs" to jobj(
                            "id" to j("f-voice"),
                            "name" to j("standup.m4a"),
                            "mime" to j("audio/mp4"),
                            "size" to j(64000),
                            "duration" to j(12.0),
                        ),
                    ),
                ),
            ),
        )
        NotesUiTestEnv.awaitMainIdle {
            model.repo.createEntry(todo = false, title = "Quarterly docs", content = fileDoc, vaultId = "notes-u-demo")
            model.refresh()
        }

        composeRule.setContent {
            NotesTheme {
                CompositionLocalProvider(LocalModel provides model) {
                    FilesPage(openDrawer = null)
                }
            }
        }
        composeRule.waitForIdle()

        val fullChips = composeRule.onAllNodesWithTag("file-chip-full")
        fullChips.assertCountEquals(2)
        val pdfBounds = fullChips[0].assertIsDisplayed().getUnclippedBoundsInRoot()
        assertTrue(pdfBounds.width > 600.dp, "Expected full-width file chip (>600dp on 900dp root), got ${pdfBounds.width}")
        composeRule.onNodeWithText("Q4-Report.pdf").assertIsDisplayed()
        val downloadBounds = composeRule.onNodeWithContentDescription("Download Q4-Report.pdf").assertIsDisplayed().getUnclippedBoundsInRoot()
        assertTrue(downloadBounds.left > pdfBounds.left + 500.dp, "Expected right-aligned Download action: chip=$pdfBounds, download=$downloadBounds")

        val voiceBounds = composeRule.onNodeWithTag("voice-player-full").assertIsDisplayed().getUnclippedBoundsInRoot()
        assertTrue(voiceBounds.width > 600.dp, "Expected VoicePlayer(fullWidth = true) to stretch (>600dp), got ${voiceBounds.width}")
        composeRule.onNodeWithContentDescription("Play standup.m4a").assertIsDisplayed()
    }

    @Test
    fun calendarNarrowMobileShowsTintedCountPill() {
        model = NotesUiTestEnv.createModel(context, server)
        val today = model.today
        NotesUiTestEnv.awaitMainIdle {
            model.save(
                listOf(
                    Entry(Entry.Kind.todo, title = "Morning standup", content = Doc.empty, tags = emptyList(), due = today, start = today),
                    Entry(Entry.Kind.todo, title = "Ship release", content = Doc.empty, tags = emptyList(), due = today, start = today),
                ),
                SaveOptions(vaultId = "notes-u-demo"),
            )
            model.refresh()
        }

        composeRule.setContent {
            NotesTheme {
                CompositionLocalProvider(LocalModel provides model, LocalCompactLayout provides true) {
                    CalendarPage(openDrawer = {})
                }
            }
        }
        composeRule.waitForIdle()

        composeRule.onNodeWithTag("calendar-day-pill-$today", useUnmergedTree = true)
            .assertIsDisplayed()
            .onChildren()
            .filterToOne(hasText("2"))
            .assertIsDisplayed()
    }

    @Test
    fun composerShowsContextualPlaceholderForPersonalAndSharedSpaces() {
        val sharedVault = Vault(id = "v-team", name = "Team", owner_id = "u-demo", created_at = 2_000L, members = 3)
        server.vaults.add(sharedVault)
        model = NotesUiTestEnv.createModel(context, server)
        val filterState = androidx.compose.runtime.mutableStateOf(StreamFilter(vaultId = sharedVault.id))

        composeRule.setContent {
            NotesTheme {
                CompositionLocalProvider(LocalModel provides model) {
                    JournalBox(filterState.value)
                }
            }
        }
        composeRule.waitForIdle()
        composeRule.onNodeWithText("Message Team…").assertIsDisplayed()

        composeRule.runOnIdle { filterState.value = StreamFilter(vaultId = "notes-u-demo") }
        composeRule.waitForIdle()
        composeRule.onNodeWithText("Write a note…").assertIsDisplayed()
    }

    @Test
    fun viewerRoleSpaceHidesUseOnTemplateCardAndRefusesStartFrom() {
        val viewerVault = Vault(
            id = "v-readonly",
            name = "Read Only",
            owner_id = "u-owner",
            created_at = 2_000L,
            members = 2,
            role = "viewer",
        )
        server.vaults.add(viewerVault)
        server.putRecord(
            id = "tmpl-readonly",
            vaultId = viewerVault.id,
            payload = jobj(
                "type" to j("note"),
                "title" to j("Viewer template"),
                "content" to Doc.fromText("Section 1\nSection 2"),
                "tags" to jarr(emptyList()),
                "template" to j(true),
                "createdAt" to j(10_000L),
            ).toString(),
            updatedAt = 10_000L,
        )
        model = NotesUiTestEnv.createModel(context, server)
        NotesUiTestEnv.awaitMainIdle {
            model.sync?.sync()
            model.refresh()
        }
        val tmpl = model.index.live.first { it.id == "tmpl-readonly" }
        assertEquals(false, model.vault(viewerVault.id)?.canPost)

        val filter = StreamFilter(vaultId = viewerVault.id, template = true)
        composeRule.setContent {
            NotesTheme {
                CompositionLocalProvider(LocalModel provides model, LocalCompactLayout provides false) {
                    JournalView(filter, openDrawer = null)
                }
            }
        }
        composeRule.waitForIdle()

        composeRule.onNodeWithTag("template-card").assertIsDisplayed()
        composeRule.onNodeWithText("Viewer template").assertIsDisplayed()
        composeRule.onAllNodesWithText("Use").assertCountEquals(0)
        composeRule.onAllNodesWithText("New template").assertCountEquals(0)

        val beforeCount = model.index.live.size
        NotesUiTestEnv.awaitMainIdle {
            model.startFrom(tmpl)
            model.refresh()
        }
        assertEquals(beforeCount, model.index.live.size)
        assertEquals(null, model.openEntry)
    }

    @Test
    @Config(qualifiers = "w412dp-h915dp")
    fun boardTypeTemplatesClearsBoardAndShowsTemplateGalleryWithCompactNewLabel() {
        model = NotesUiTestEnv.createModel(context, server)
        NotesUiTestEnv.awaitMainIdle {
            model.repo.createEntry(
                todo = false,
                title = "Sprint retro",
                content = Doc.fromText("Went well\nImprove"),
                vaultId = "notes-u-demo",
                extra = jobj("template" to j(true)),
            )
            model.refresh()
        }

        val initial = StreamFilter(vaultId = "notes-u-demo", board = Board.STATE)
        model.page = Page.Journal(initial)
        composeRule.setContent {
            NotesTheme {
                CompositionLocalProvider(LocalModel provides model, LocalCompactLayout provides true) {
                    JournalView(initial, openDrawer = {})
                }
            }
        }
        composeRule.waitForIdle()

        composeRule.onNodeWithText("Type").performSemanticsAction(SemanticsActions.OnClick)
        NotesUiTestEnv.waitUntilUi(composeRule) {
            composeRule.onAllNodesWithText("Templates").fetchSemanticsNodes().isNotEmpty()
        }
        composeRule.onNodeWithText("Templates").performSemanticsAction(SemanticsActions.OnClick)
        NotesUiTestEnv.waitUntilUi(composeRule) {
            composeRule.onAllNodesWithTag("template-card").fetchSemanticsNodes().isNotEmpty()
        }

        val current = (model.page as Page.Journal).filter
        assertTrue(current.template, "Expected template filter active")
        assertEquals(null, current.board, "Expected board cleared when switching to Templates")
        composeRule.onNodeWithTag("template-card").assertIsDisplayed()
        composeRule.onNodeWithText("Sprint retro").assertIsDisplayed()
        // Compact 412dp TopBar uses concise "New" text while preserving "New template" contentDescription.
        composeRule.onNodeWithText("New").assertIsDisplayed()
        composeRule.onNodeWithContentDescription("New template").assertIsDisplayed()
    }

    @Test
    fun searchPageHighlightsTurkishDottedCapitalI() {
        val bg = Color(0x223D6B59)
        val queryTerms = CardSearch.tokenize("İstanbul", lowercase = true)
        val highlighted = highlightSearchMatches("Visit İstanbul mosques", queryTerms, bg, highlightWeight = FontWeight.Medium)
        assertEquals(1, highlighted.spanStyles.size)
        assertEquals("İstanbul", highlighted.text.substring(highlighted.spanStyles[0].start, highlighted.spanStyles[0].end))

        model = NotesUiTestEnv.createModel(context, server)
        NotesUiTestEnv.awaitMainIdle {
            model.save(
                listOf(
                    Entry(
                        Entry.Kind.note,
                        title = "İstanbul itinerary",
                        content = Doc.fromText("Visit İstanbul mosques before sunset."),
                        tags = emptyList(),
                    ),
                ),
                SaveOptions(vaultId = "notes-u-demo"),
            )
            model.refresh()
        }

        composeRule.setContent {
            NotesTheme {
                CompositionLocalProvider(LocalModel provides model) {
                    SearchPage(openDrawer = null)
                }
            }
        }
        composeRule.waitForIdle()

        composeRule.onNode(hasSetTextAction()).performTextInput("İstanbul")
        NotesUiTestEnv.waitUntilUi(composeRule) {
            composeRule.onAllNodesWithText("İstanbul itinerary").fetchSemanticsNodes().isNotEmpty()
        }

        val titleNode = composeRule.onNodeWithText("İstanbul itinerary", useUnmergedTree = true).fetchSemanticsNode()
        val titleSpans = titleNode.config[SemanticsProperties.Text].first().spanStyles
        assertTrue(titleSpans.any { it.item.fontWeight == FontWeight.SemiBold && it.start == 0 && it.end == 8 })

        val snippetNode = composeRule.onNodeWithText("Visit İstanbul mosques before sunset.", useUnmergedTree = true).fetchSemanticsNode()
        val snippetSpans = snippetNode.config[SemanticsProperties.Text].first().spanStyles
        assertTrue(snippetSpans.any { it.item.fontWeight == FontWeight.Medium && it.start == 6 && it.end == 14 })
    }
}
