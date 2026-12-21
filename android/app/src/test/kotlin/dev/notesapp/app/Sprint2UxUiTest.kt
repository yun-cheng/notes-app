package dev.notesapp.app

import android.app.Application
import android.content.Context
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.ChatBubbleOutline
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.isDialog
import androidx.compose.ui.test.isPopup
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithContentDescription
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.test.performTextInput
import androidx.compose.ui.test.performTextReplacement
import androidx.compose.ui.unit.sp
import androidx.test.core.app.ApplicationProvider
import dev.notesapp.core.CardRecord
import dev.notesapp.core.Doc
import dev.notesapp.core.DocText
import dev.notesapp.core.Entry
import dev.notesapp.core.RichText
import dev.notesapp.core.SaveOptions
import dev.notesapp.core.Vault
import dev.notesapp.core.VaultPeer
import org.junit.After
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], application = Application::class)
class Sprint2UxUiTest {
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

    private fun showEntrySheet(cardId: String, compact: Boolean = false) {
        model.openEntry = cardId
        composeRule.setContent {
            NotesTheme {
                CompositionLocalProvider(LocalModel provides model, LocalCompactLayout provides compact) {
                    model.openEntry?.let { EntrySheet(it) { model.openEntry = null } }
                }
            }
        }
        composeRule.waitForIdle()
    }

    @Test
    fun entrySheetHeaderOverflowMenuDoneAndDiscardResetTitle() {
        model = NotesUiTestEnv.createModel(context, server)
        NotesUiTestEnv.awaitMainIdle {
            model.save(
                listOf(Entry(Entry.Kind.note, title = "Original title", content = Doc.fromText("Body copy"), tags = emptyList())),
                SaveOptions(vaultId = "notes-u-demo"),
            )
            model.refresh()
        }
        val cardId = model.index.live.first { it.title == "Original title" }.id
        showEntrySheet(cardId)

        // Clean entry shows top header chrome and single bottom bar without Discard.
        composeRule.onNodeWithText("Done").assertIsDisplayed()
        composeRule.onNodeWithContentDescription("More options").assertIsDisplayed()
        composeRule.onNodeWithText("Aa").assertIsDisplayed()
        composeRule.onNodeWithContentDescription("Color and previews").assertIsDisplayed()
        composeRule.onAllNodesWithText("Discard").assertCountEquals(0)

        // Overflow menu houses secondary & lifecycle actions.
        composeRule.onNodeWithContentDescription("More options").performSemanticsAction(SemanticsActions.OnClick)
        NotesUiTestEnv.waitUntilUi(composeRule) {
            composeRule.onAllNodesWithText("Make it a todo").fetchSemanticsNodes().isNotEmpty()
        }
        // Wide layout uses an anchored DropdownMenu popup (no extra Dialog beyond EntrySheet itself).
        composeRule.onAllNodes(isDialog()).assertCountEquals(1)
        composeRule.onAllNodes(isPopup()).assertCountEquals(1)
        composeRule.onNodeWithText("Add a page").assertExists()
        composeRule.onNodeWithText("Location").assertExists()
        composeRule.onNodeWithText("View only").assertExists()
        composeRule.onNodeWithText("Save a copy as a template").assertExists()
        composeRule.onNodeWithText("Copy link").assertExists()
        composeRule.onNodeWithText("Version history").assertExists()
        composeRule.onNodeWithText("Archive").assertExists()
        composeRule.onNodeWithText("Move to Trash").assertExists()

        // Triggering a non-destructive overflow action ("Copy") closes the DropdownMenu popup while keeping EntrySheet open.
        composeRule.onNodeWithText("Copy").performSemanticsAction(SemanticsActions.OnClick)
        NotesUiTestEnv.waitUntilUi(composeRule) {
            composeRule.onAllNodes(isPopup()).fetchSemanticsNodes().isEmpty()
        }

        // Edit the title -> Discard appears -> tapping Discard restores the original title and closes the sheet.
        composeRule.onNode(hasSetTextAction() and hasText("Original title")).performTextReplacement("Changed title")
        NotesUiTestEnv.waitUntilUi(composeRule) {
            composeRule.onAllNodesWithText("Discard").fetchSemanticsNodes().isNotEmpty()
        }
        composeRule.onNodeWithText("Discard").performSemanticsAction(SemanticsActions.OnClick)
        NotesUiTestEnv.waitUntilUi(composeRule) { model.openEntry == null }
        assertEquals("Original title", model.card(cardId)?.title)

        // Done closes the sheet as well.
        composeRule.runOnIdle { model.openEntry = cardId }
        NotesUiTestEnv.waitUntilUi(composeRule) {
            composeRule.onAllNodesWithText("Done").fetchSemanticsNodes().isNotEmpty()
        }
        composeRule.onNodeWithText("Done").performSemanticsAction(SemanticsActions.OnClick)
        NotesUiTestEnv.waitUntilUi(composeRule) { model.openEntry == null }
        composeRule.onAllNodesWithText("Done").assertCountEquals(0)
        composeRule.onAllNodes(isDialog()).assertCountEquals(0)
    }

    @Test
    fun entrySheetDiscardRevertsBodyEditAfterItsDebouncedSaveLanded() {
        model = NotesUiTestEnv.createModel(context, server)
        NotesUiTestEnv.awaitMainIdle {
            model.save(
                listOf(Entry(Entry.Kind.note, title = "Body discard", content = Doc.fromText("Body copy"), tags = emptyList())),
                SaveOptions(vaultId = "notes-u-demo"),
            )
            model.refresh()
        }
        val cardId = model.index.live.first { it.title == "Body discard" }.id
        val original = model.card(cardId)!!.payload
        showEntrySheet(cardId)

        val body = hasSetTextAction() and hasText("Body copy", substring = true)
        val end = "Body copy".length
        composeRule.onNode(body).performSemanticsAction(SemanticsActions.SetSelection) { it(end, end, false) }
        composeRule.onNode(body).performTextInput(" and more")
        // The editor saves on a debounce (virtual time here); Discard has to undo a save that already reached the model,
        // not just text still waiting in the editor.
        composeRule.mainClock.advanceTimeBy(1_000L)
        NotesUiTestEnv.waitUntilUi(composeRule) { model.card(cardId)!!.payload != original }
        NotesUiTestEnv.waitUntilUi(composeRule) {
            composeRule.onAllNodesWithText("Discard").fetchSemanticsNodes().isNotEmpty()
        }

        composeRule.onNodeWithText("Discard").performSemanticsAction(SemanticsActions.OnClick)
        NotesUiTestEnv.waitUntilUi(composeRule) { model.openEntry == null }
        // The revert is written through the repository off the main thread, like every other change.
        NotesUiTestEnv.waitUntilUi(composeRule) { model.card(cardId)!!.payload == original }
        assertEquals("Body copy", DocText.from(model.card(cardId)!!.content).text.text)
    }

    @Test
    fun entrySheetOverflowUsesBottomSheetOnCompactPhone() {
        model = NotesUiTestEnv.createModel(context, server)
        NotesUiTestEnv.awaitMainIdle {
            model.save(
                listOf(Entry(Entry.Kind.note, title = "Compact overflow", content = Doc.fromText("Body"), tags = emptyList())),
                SaveOptions(vaultId = "notes-u-demo"),
            )
            model.refresh()
        }
        val cardId = model.index.live.first { it.title == "Compact overflow" }.id
        showEntrySheet(cardId, compact = true)

        // Before opening overflow, only the EntrySheet Dialog exists.
        composeRule.onAllNodes(isDialog()).assertCountEquals(1)
        composeRule.onNodeWithContentDescription("More options").performSemanticsAction(SemanticsActions.OnClick)
        NotesUiTestEnv.waitUntilUi(composeRule) {
            composeRule.onAllNodesWithText("Move to Trash").fetchSemanticsNodes().isNotEmpty()
        }

        // Compact phone renders EntryOverflowMenu inside a modal bottom Sheet dialog, not a DropdownMenu popup.
        composeRule.onAllNodes(isDialog()).assertCountEquals(2)
        composeRule.onAllNodes(isPopup()).assertCountEquals(0)
        composeRule.onNodeWithText("Make it a todo").assertExists()
        composeRule.onNodeWithText("Copy link").assertExists()
    }

    @Test
    fun entrySheetTrashedCardIsReadOnlyAndShowsRestoreUnlessViewOnly() {
        model = NotesUiTestEnv.createModel(context, server)
        NotesUiTestEnv.awaitMainIdle {
            model.save(
                listOf(Entry(Entry.Kind.note, title = "Trashed note", content = Doc.fromText("Old text"), tags = emptyList())),
                SaveOptions(vaultId = "notes-u-demo"),
            )
            model.refresh()
        }
        val cardId = model.index.live.first { it.title == "Trashed note" }.id
        NotesUiTestEnv.awaitMainIdle {
            model.trash(listOf(cardId))
            model.refresh()
        }
        assertTrue(model.card(cardId)?.deleted == true)
        showEntrySheet(cardId)

        // Trashed entries are read-only with an In Trash banner and no editing tools.
        composeRule.onNodeWithText("In Trash. Restore it from the menu to make changes.").assertIsDisplayed()
        composeRule.onAllNodesWithText("Aa").assertCountEquals(0)
        composeRule.onAllNodesWithContentDescription("Undo").assertCountEquals(0)
        composeRule.onAllNodesWithContentDescription("Redo").assertCountEquals(0)
        composeRule.onAllNodesWithContentDescription("Color and previews").assertCountEquals(0)
        composeRule.onAllNodesWithText("Discard").assertCountEquals(0)

        // Overflow exposes Restore (and hides Move to Trash / Copy link) while writable.
        composeRule.onNodeWithContentDescription("More options").performSemanticsAction(SemanticsActions.OnClick)
        NotesUiTestEnv.waitUntilUi(composeRule) {
            composeRule.onAllNodesWithText("Restore").fetchSemanticsNodes().isNotEmpty()
        }
        composeRule.onAllNodesWithText("Move to Trash").assertCountEquals(0)
        composeRule.onAllNodesWithText("Copy link").assertCountEquals(0)

        // Enabling view-only mode hides Restore in overflow and updates the banner to plain "In Trash.".
        composeRule.runOnIdle { model.viewOnly = true }
        NotesUiTestEnv.waitUntilUi(composeRule) {
            composeRule.onAllNodesWithText("Restore").fetchSemanticsNodes().isEmpty()
        }
        composeRule.onNodeWithText("In Trash.").assertExists()
        composeRule.onNodeWithText("Version history").assertExists()

        // Leaving view-only restores the Restore action; tapping it un-trashes the card and dismisses the menu.
        composeRule.runOnIdle { model.viewOnly = false }
        NotesUiTestEnv.waitUntilUi(composeRule) {
            composeRule.onAllNodesWithText("Restore").fetchSemanticsNodes().isNotEmpty()
        }
        composeRule.onNodeWithText("Restore").performSemanticsAction(SemanticsActions.OnClick)
        NotesUiTestEnv.waitUntilUi(composeRule) { model.card(cardId)?.deleted == false }
        assertFalse(model.card(cardId)?.deleted ?: true)
        composeRule.onAllNodes(isPopup()).assertCountEquals(0)
    }

    @Test
    fun entrySheetHidesEditingToolsAndUndoRedoOnReadOnlyCard() {
        val viewerVault = Vault(id = "v-readonly", name = "Read Only", owner_id = "u-other", created_at = 2_000L, role = "viewer", members = 2)
        server.vaults.add(viewerVault)
        model = NotesUiTestEnv.createModel(context, server)
        server.seq = 1L
        server.records["ro-1"] = CardRecord(
            id = "ro-1",
            vault_id = viewerVault.id,
            updated_at = 2_500L,
            deleted = false,
            seq = 1L,
            payload = """{"type":"note","title":"Shared guide","tags":[],"content":{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"Read only text"}]}]}}""",
        )
        NotesUiTestEnv.awaitMainIdle {
            model.sync?.sync()
            model.refresh()
        }
        showEntrySheet("ro-1")

        composeRule.onNodeWithText("Done").assertIsDisplayed()
        composeRule.onNodeWithContentDescription("More options").assertIsDisplayed()
        composeRule.onAllNodesWithText("Aa").assertCountEquals(0)
        composeRule.onAllNodesWithContentDescription("Undo").assertCountEquals(0)
        composeRule.onAllNodesWithContentDescription("Redo").assertCountEquals(0)
        composeRule.onAllNodesWithContentDescription("Color and previews").assertCountEquals(0)
        composeRule.onAllNodesWithText("Discard").assertCountEquals(0)
    }

    @Test
    fun styledMarksHeadingsTasksAndFencesWithoutParagraphStyles() {
        val raw = "# Intro\nFirst paragraph.\n## Section Two\n☑ Done task\n☐ Open task\n```kotlin\nval x = 1\n```\n### Details"
        val colors = EditorColors(
            accent = Color(0xFF2563EB),
            sunken = Color(0xFFF3F4F6),
            hidden = Color(0xFF9CA3AF),
            muted = Color(0xFF6B7280),
        )
        val scale = 1.15f
        val annotated = styled(RichText.plain(raw), colors, scale = scale)

        // No ParagraphStyle spans: avoids phantom-line / cursor-offset breaks in BasicTextField.
        assertTrue(annotated.paragraphStyles.isEmpty())

        fun lineRange(line: String): Pair<Int, Int> {
            val start = raw.indexOf(line)
            assertTrue(start >= 0, "Expected line '$line' in sample text")
            return start to (start + line.length)
        }

        val (h1Start, h1End) = lineRange("# Intro")
        val (h2Start, h2End) = lineRange("## Section Two")
        val (h3Start, h3End) = lineRange("### Details")
        val (checkedStart, _) = lineRange("☑ Done task")
        val (uncheckedStart, _) = lineRange("☐ Open task")
        val (fenceStart, fenceEnd) = lineRange("```kotlin")
        val closingFenceStart = raw.lastIndexOf("```")

        assertTrue(annotated.spanStyles.any { it.start == h1Start && it.end == h1End && it.item.fontWeight == FontWeight.Bold && it.item.fontSize == (24f * scale).sp })
        assertTrue(annotated.spanStyles.any { it.start == h1Start && it.end == h1Start + 1 && it.item.fontSize == 1.sp && it.item.color == Color.Transparent })

        assertTrue(annotated.spanStyles.any { it.start == h2Start && it.end == h2End && it.item.fontWeight == FontWeight.Bold && it.item.fontSize == (21f * scale).sp })
        assertTrue(annotated.spanStyles.any { it.start == h2Start && it.end == h2Start + 2 && it.item.fontSize == 1.sp && it.item.color == Color.Transparent })

        assertTrue(annotated.spanStyles.any { it.start == h3Start && it.end == h3End && it.item.fontWeight == FontWeight.Bold && it.item.fontSize == (18f * scale).sp })
        assertTrue(annotated.spanStyles.any { it.start == h3Start && it.end == h3Start + 3 && it.item.fontSize == 1.sp && it.item.color == Color.Transparent })

        assertTrue(annotated.spanStyles.any { it.start == checkedStart && it.end == checkedStart + 1 && it.item.color == colors.accent })
        assertFalse(annotated.spanStyles.any { it.start == uncheckedStart && it.end == uncheckedStart + 1 && it.item.color == colors.accent })

        assertTrue(annotated.spanStyles.any { it.start == fenceStart && it.end == fenceEnd && it.item.fontFamily == Theme.mono && it.item.color == colors.muted })
        assertTrue(annotated.spanStyles.any { it.start == closingFenceStart && it.end == closingFenceStart + 3 && it.item.fontFamily == Theme.mono })

        // Heading visual transformation strips `# ` / `## ` / `### ` so headings sit flush-left with monotonic OffsetMapping.
        val transformed = transformedHeadingText(RichText.plain(raw), colors, scale = scale)
        assertFalse(transformed.text.text.contains("## Section Two"))
        assertTrue(transformed.text.text.contains("\nSection Two\n"))
        assertTrue(transformed.text.text.startsWith("Intro\n"))
        var prevT = 0
        for (o in 0..raw.length) {
            val t = transformed.offsetMapping.originalToTransformed(o)
            assertTrue(t >= prevT && t <= transformed.text.length, "Non-monotonic originalToTransformed at $o: $t < $prevT")
            prevT = t
        }
        var prevO = 0
        for (t in 0..transformed.text.length) {
            val o = transformed.offsetMapping.transformedToOriginal(t)
            assertTrue(o >= prevO && o <= raw.length, "Non-monotonic transformedToOriginal at $t: $o < $prevO")
            prevO = o
        }
        // Visual offset at start of "Section Two" maps right after "## " in original text so typing keeps the heading.
        val visualH2 = transformed.text.text.indexOf("Section Two")
        assertEquals(h2Start + 3, transformed.offsetMapping.transformedToOriginal(visualH2))

        // An empty heading line ("## ") keeps its single heading-sized space so the cursor stays tall until text is typed.
        val emptyHeading = transformedHeadingText(RichText.plain("## "), colors, scale = scale)
        assertEquals(" ", emptyHeading.text.text)
        assertTrue(emptyHeading.text.spanStyles.any { it.start == 0 && it.end == 1 && it.item.fontWeight == FontWeight.Bold && it.item.fontSize == (21f * scale).sp })
    }

    @Test
    fun docEditorEditorialHeadingsAndParagraphsEditCleanly() {
        model = NotesUiTestEnv.createModel(context, server)
        val multiHeadingText = "# Intro\nFirst paragraph.\n## Section Two\nSecond paragraph.\n\n### Details"
        val multiHeadingDoc = Doc.fromText(multiHeadingText)
        var saved = multiHeadingDoc

        composeRule.setContent {
            NotesTheme {
                CompositionLocalProvider(LocalModel provides model) {
                    DocEditor(
                        content = multiHeadingDoc,
                        editable = true,
                        onSave = { saved = it },
                        saveDelayMs = 0L,
                    )
                }
            }
        }
        composeRule.waitForIdle()

        val initialLen = DocText.from(multiHeadingDoc).text.text.length
        composeRule.onNode(hasSetTextAction()).performSemanticsAction(SemanticsActions.SetSelection) {
            it(initialLen, initialLen, false)
        }
        composeRule.onNode(hasSetTextAction()).performTextInput(" updated")
        NotesUiTestEnv.waitUntilUi(composeRule) {
            DocText.from(saved).text.text.contains("updated")
        }
        val lines = DocText.from(saved).text.text.lines()
        assertTrue(lines.contains("# Intro"), "Expected H1 heading retained, got: $lines")
        assertTrue(lines.contains("## Section Two"), "Expected H2 heading retained, got: $lines")
        assertTrue(lines.any { it.startsWith("### Details") && it.contains("updated") }, "Expected edited H3 heading retained, got: $lines")
    }

    @Test
    fun settingsGroupsIntoThreeCardsAndNavigatesToAiAppsSubPage() {
        model = NotesUiTestEnv.createModel(context, server)
        model.page = Page.Settings

        composeRule.setContent {
            NotesTheme {
                CompositionLocalProvider(LocalModel provides model) {
                    SettingsPage(openDrawer = {})
                }
            }
        }
        composeRule.waitForIdle()

        composeRule.onNodeWithText("Workspace").performScrollTo().assertIsDisplayed()
        composeRule.onNodeWithText("Experience").performScrollTo().assertIsDisplayed()
        composeRule.onNodeWithText("Trust & data").performScrollTo().assertIsDisplayed()

        composeRule.onNodeWithText("Privacy and security").performScrollTo().performClick()
        // AI apps lives in its own sub-page rather than inline on Privacy & security.
        composeRule.onAllNodesWithText("Copy address").assertCountEquals(0)
        composeRule.onNodeWithText("AI apps").performScrollTo().assertIsDisplayed().performClick()
        composeRule.onNodeWithText("Connector address").performScrollTo().assertIsDisplayed()
        composeRule.onNodeWithText("Copy address").performScrollTo().assertIsDisplayed()
    }

    @Test
    fun feedSourcesSectionCollapsesWhenEmptyAndExpandsOnDemand() {
        model = NotesUiTestEnv.createModel(context, server)
        val vault = model.vault("notes-u-demo")!!

        composeRule.setContent {
            NotesTheme {
                CompositionLocalProvider(LocalModel provides model) {
                    Column(Modifier.verticalScroll(rememberScrollState())) {
                        PttFeedSourcesSection(vault)
                    }
                }
            }
        }

        NotesUiTestEnv.waitUntilUi(composeRule) {
            composeRule.onAllNodesWithText("No sources connected").fetchSemanticsNodes().isNotEmpty()
        }
        composeRule.onNodeWithText("Connected sources (0/25)").assertIsDisplayed()
        composeRule.onNodeWithText("Add source").assertIsDisplayed()
        composeRule.onAllNodesWithText("Add & sync").assertCountEquals(0)

        composeRule.onNodeWithText("Add source").performClick()
        composeRule.onNodeWithText("Add & sync").performScrollTo().assertIsDisplayed()
        composeRule.onNodeWithText("Cancel").performScrollTo().performClick()
        composeRule.onNodeWithText("No sources connected").performScrollTo().assertIsDisplayed()
    }

    @Test
    fun spaceAvatarUsesPeerAvatarOnlyForPeerNamedDmAndMonogramForNamedSharedSpaces() {
        model = NotesUiTestEnv.createModel(context, server)
        val peer = VaultPeer(id = "u-alex", name = "Alex", picture = "🦊")
        val dmSpace = Vault(id = "v-dm", name = "Alex", owner_id = "u-demo", created_at = 1_000L, members = 2, peer = peer)
        val familySpace = Vault(id = "v-family", name = "Family", owner_id = "u-demo", created_at = 1_000L, members = 2, peer = peer)
        val healthSpace = Vault(id = "v-health", name = "Health", owner_id = "u-demo", created_at = 1_000L, members = 3)

        composeRule.setContent {
            NotesTheme {
                CompositionLocalProvider(LocalModel provides model) {
                    Row {
                        SpaceAvatar(dmSpace, Icons.Outlined.ChatBubbleOutline)
                        SpaceAvatar(familySpace, Icons.Outlined.ChatBubbleOutline)
                        SpaceAvatar(healthSpace, Icons.Outlined.ChatBubbleOutline)
                    }
                }
            }
        }
        composeRule.waitForIdle()

        // Only the peer-named DM renders the peer's emoji; named shared spaces render distinct space initials.
        composeRule.onAllNodesWithText("🦊").assertCountEquals(1)
        composeRule.onNodeWithText("F").assertIsDisplayed()
        composeRule.onNodeWithText("H").assertIsDisplayed()
    }

    @Test
    fun spaceAvatarPreservesEmojiGraphemeMonogramAndHidesLockedHiddenSharedSpace() {
        model = NotesUiTestEnv.createModel(context, server)
        val emojiSpace = Vault(id = "v-emoji", name = "🏡 Family", owner_id = "u-demo", created_at = 1_000L, members = 2)
        val lockedHiddenShared = Vault(
            id = "v-secret",
            name = "Secret Project",
            owner_id = "u-demo",
            lock = "pin",
            hidden = true,
            created_at = 1_000L,
            members = 3,
        )

        composeRule.setContent {
            NotesTheme {
                CompositionLocalProvider(LocalModel provides model) {
                    Row {
                        SpaceAvatar(emojiSpace, Icons.Outlined.ChatBubbleOutline)
                        SpaceAvatar(lockedHiddenShared, Icons.Outlined.ChatBubbleOutline, locked = true)
                    }
                }
            }
        }
        composeRule.waitForIdle()

        // Full emoji grapheme cluster renders intact (not a broken UTF-16 lead surrogate).
        composeRule.onNodeWithText("🏡").assertIsDisplayed()
        // Locked hidden shared space must never leak its real initial.
        composeRule.onAllNodesWithText("S").assertCountEquals(0)
    }

    @Test
    fun firstGraphemeMonogramKeepsWholeClusters() {
        assertEquals("🏡", firstGraphemeMonogram("🏡 Family"))
        assertEquals("🇺🇸", firstGraphemeMonogram("🇺🇸 USA"))
        assertEquals("A", firstGraphemeMonogram("  alice"))
        assertEquals("?", firstGraphemeMonogram("   "))
    }
}
