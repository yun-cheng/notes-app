package dev.notesapp.app

import android.app.Application
import android.content.Context
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Paint
import android.graphics.Rect
import android.os.Looper
import androidx.activity.ComponentActivity
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.semantics.SemanticsNode
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.ExperimentalTestApi
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.isDialog
import androidx.compose.ui.test.junit4.AndroidComposeTestRule
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performMouseInput
import androidx.compose.ui.test.performTextInput
import androidx.compose.ui.test.rightClick
import android.view.View
import android.view.WindowManager
import kotlin.math.roundToInt
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.rules.ActivityScenarioRule
import dev.notesapp.core.CardLocation
import dev.notesapp.core.CardRecord
import dev.notesapp.core.CardType
import dev.notesapp.core.DateKey
import dev.notesapp.core.Doc
import dev.notesapp.core.Entry
import dev.notesapp.core.SaveOptions
import dev.notesapp.core.ServerApi
import dev.notesapp.core.StreamFilter
import dev.notesapp.core.SyncEngine
import dev.notesapp.core.Vault
import dev.notesapp.core.VaultPin
import dev.notesapp.core.j
import dev.notesapp.core.jobj
import kotlinx.coroutines.cancel
import org.junit.After
import org.junit.Assume
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import org.robolectric.shadows.ShadowDialog
import java.io.File
import java.io.FileOutputStream

private data class ScreenshotTarget(
    val model: AppModel,
    val fakeServer: FakeNotesHttpServer?,
    val personalVaultId: String,
    val lockedVaultId: String,
    val sampleNoteId: String,
    val liveDemo: Boolean,
)

private object AndroidScreenshotFixtures {
    const val FALLBACK_LOCKED_VAULT_ID = "v-diary-locked"

    fun prepare(context: Context): ScreenshotTarget {
        val demoUrl = (System.getProperty("demoServerUrl") ?: "").trim()
        if (demoUrl.isNotEmpty()) {
            return prepareLiveDemo(context, demoUrl)
        }
        val fake = FakeNotesHttpServer().also { seedOfflineServer(it) }
        val model = NotesUiTestEnv.createModel(context, fake)
        val sampleId = seedOfflineCards(model)
        return ScreenshotTarget(
            model = model,
            fakeServer = fake,
            personalVaultId = "vault-u-demo",
            lockedVaultId = FALLBACK_LOCKED_VAULT_ID,
            sampleNoteId = sampleId,
            liveDemo = false,
        )
    }

    private fun prepareLiveDemo(context: Context, demoUrl: String): ScreenshotTarget {
        TestKeyStoreProvider.ensureInstalled()
        val signedIn = NotesUiTestEnv.awaitMainIdle(20_000L) {
            ServerApi(demoUrl, null).demoSession(sam = false)
        }
        context.getSharedPreferences("settings", Context.MODE_PRIVATE).edit().clear().commit()
        context.getSharedPreferences("session", Context.MODE_PRIVATE).edit().clear().commit()
        context.getSharedPreferences("drafts", Context.MODE_PRIVATE).edit().clear().commit()
        context.deleteDatabase("notes-${signedIn.info.user.id}.sqlite")

        Settings.init(context)
        Drafts.init(context)
        PlaceNames.init(context)
        Attachments.init(context)
        PhotoPeopleStore.init(context)
        TelegramLiveService.init(context)
        LinkPreviews.init(context)

        val model = AppModel(context, demoUrl)
        model.setLiveActive(false)
        NotesUiTestEnv.waitUntil(15_000L) { model.phase != AppModel.Phase.loading }
        model.signedIn(signedIn.info, signedIn.token)
        NotesUiTestEnv.waitUntil(90_000L) {
            model.phase == AppModel.Phase.signedIn &&
                model.account?.id == signedIn.info.user.id &&
                model.sync != null &&
                model.loaded &&
                model.syncStatus.state == SyncEngine.State.idle &&
                model.cards.isNotEmpty()
        }
        NotesUiTestEnv.awaitMainIdle(15_000L) {
            model.refresh()
        }
        model.toast = null

        val personal = model.vaults.firstOrNull { it.name == "Personal" && it.lock != "pin" }
            ?: model.vaults.first { it.lock != "pin" }
        val locked = model.vaults.firstOrNull { it.name == "Diary" && it.lock == "pin" }
            ?: model.vaults.first { it.lock == "pin" }
        val sample = model.cards.firstOrNull { it.id == "demo-note-launch" && !it.deleted }
            ?: model.cards.first { it.vaultId == personal.id && !it.deleted && it.title.isNotBlank() }

        return ScreenshotTarget(
            model = model,
            fakeServer = null,
            personalVaultId = personal.id,
            lockedVaultId = locked.id,
            sampleNoteId = sample.id,
            liveDemo = true,
        )
    }

    fun tearDown(target: ScreenshotTarget?) {
        target ?: return
        val fake = target.fakeServer
        if (fake != null) {
            NotesUiTestEnv.tearDown(target.model, fake)
        } else {
            runCatching { target.model.setLiveActive(false) }
            runCatching { NotesUiTestEnv.awaitMainIdle(2_000L) { target.model.sync?.stop() } }
            target.model.scope.cancel()
            runCatching { Shadows.shadowOf(Looper.getMainLooper()).idle() }
        }
    }

    private fun seedOfflineServer(server: FakeNotesHttpServer) {
        server.vaults.add(
            Vault(
                id = FALLBACK_LOCKED_VAULT_ID,
                name = "Diary",
                owner_id = server.account.id,
                lock = "pin",
                pin = VaultPin.hash("2468"),
                created_at = 2_000L,
            ),
        )
        server.seq = 1L
        server.records["locked-entry-1"] = CardRecord(
            id = "locked-entry-1",
            vault_id = FALLBACK_LOCKED_VAULT_ID,
            updated_at = 2_500L,
            deleted = false,
            seq = 1L,
            payload = """{"type":"note","title":"Private reflection","tags":[],"content":{"type":"doc"}}""",
        )
    }

    private fun seedOfflineCards(model: AppModel): String {
        val today = DateKey.today()
        val tomorrow = DateKey.adding(1, today)
        val nextWeek = DateKey.adding(4, today)
        val mainVault = "vault-u-demo"

        NotesUiTestEnv.awaitMainIdle {
            model.save(
                listOf(
                    Entry(
                        Entry.Kind.note,
                        title = "Welcome to Notes",
                        content = Doc.fromText("A calm place for daily notes, checklists, links, and plans.\n\nReference guide: https://notes.example.org/roadmap"),
                        tags = listOf("work", "ideas"),
                    ),
                ),
                SaveOptions(vaultId = mainVault, location = CardLocation(35.6812, 139.7671, label = "Tokyo Station")),
            )
            model.save(
                listOf(
                    Entry(
                        Entry.Kind.todo,
                        title = "Review quarterly launch checklist",
                        content = Doc.fromText("Confirm Android split APKs and cross-platform screenshot gallery."),
                        tags = listOf("work"),
                        due = today,
                        dueTime = "14:00",
                    ),
                ),
                SaveOptions(vaultId = mainVault),
            )
            model.save(
                listOf(
                    Entry(
                        Entry.Kind.todo,
                        title = "Book Kyoto train tickets",
                        content = Doc.fromText("Morning Shinkansen window seat."),
                        tags = listOf("travel"),
                        due = tomorrow,
                    ),
                ),
                SaveOptions(vaultId = mainVault),
            )
            model.save(
                listOf(
                    Entry(
                        Entry.Kind.todo,
                        title = "Pack camera lenses",
                        content = Doc.fromText("35mm + spare batteries"),
                        tags = listOf("travel"),
                        due = nextWeek,
                    ),
                ),
                SaveOptions(vaultId = mainVault),
            )
            val filesDoc = Doc.of(
                listOf(
                    jobj(
                        "type" to j("file"),
                        "attrs" to jobj("id" to j("demo-pdf-1"), "name" to j("launch-plan.pdf"), "mime" to j("application/pdf"), "size" to j(482_100L)),
                    ),
                    jobj(
                        "type" to j("file"),
                        "attrs" to jobj("id" to j("demo-zip-1"), "name" to j("design-assets.zip"), "mime" to j("application/zip"), "size" to j(1_240_000L)),
                    ),
                ),
            )
            model.save(
                listOf(Entry(Entry.Kind.note, title = "Release attachments", content = filesDoc, tags = listOf("work"))),
                SaveOptions(vaultId = mainVault),
            )
            val photoDoc = Doc.of(
                listOf(
                    jobj(
                        "type" to j("photo"),
                        "attrs" to jobj("id" to j("demo-photo-1"), "width" to j(1200.0), "height" to j(900.0)),
                    ),
                ),
            )
            model.save(
                listOf(Entry(Entry.Kind.note, title = "Golden hour walk", content = photoDoc, tags = listOf("travel"))),
                SaveOptions(vaultId = mainVault),
            )
            model.save(
                listOf(Entry(Entry.Kind.note, title = "Old scratch draft", content = Doc.fromText("Moved to trash for preview"), tags = emptyList())),
                SaveOptions(vaultId = mainVault),
            )
            model.refresh()
        }

        val trashed = model.cards.first { it.title == "Old scratch draft" }
        NotesUiTestEnv.awaitMainIdle {
            model.trash(listOf(trashed.id))
            model.toast = null
            model.refresh()
        }
        return model.cards.first { it.title == "Welcome to Notes" }.id
    }

    private data class CaptureStep(
        val id: String,
        val settleTicks: Int,
        val fullPage: Boolean = false,
        val navigate: () -> Unit,
    )

    fun captureAll(
        composeRule: AndroidComposeTestRule<ActivityScenarioRule<ComponentActivity>, ComponentActivity>,
        target: ScreenshotTarget,
        outRoot: File,
        variantPrefix: String,
    ) {
        val model = target.model
        val mainVault = target.personalVaultId
        val lockedVault = target.lockedVaultId
        val sampleNoteId = target.sampleNoteId

        composeRule.setContent {
            NotesTheme {
                CompositionLocalProvider(LocalModel provides model) {
                    Root()
                }
            }
        }
        composeRule.waitForIdle()

        fun go(page: Page, settingsRoute: SettingsRoute? = null) {
            model.addingAccount = false
            model.openEntry = null
            model.settingsRoute = settingsRoute
            model.page = page
        }

        val pages = listOf(
            CaptureStep("journal", if (target.liveDemo) 8 else 1) { go(Page.Journal(StreamFilter(vaultId = mainVault))) },
            CaptureStep("board", 2) { go(Page.Journal(StreamFilter(vaultId = mainVault, board = "state"))) },
            CaptureStep("today", 2) { go(Page.Journal(StreamFilter(status = StreamFilter.TodoStatus.today, across = true))) },
            CaptureStep("upcoming", 2) { go(Page.Journal(StreamFilter(status = StreamFilter.TodoStatus.upcoming, across = true))) },
            CaptureStep("calendar", 2) { go(Page.Calendar()) },
            CaptureStep("timeline", 2) { go(Page.Timeline()) },
            CaptureStep("photos", if (target.liveDemo) 10 else 1) { go(Page.Photos()) },
            CaptureStep("links", 2) { go(Page.Links()) },
            CaptureStep("files", 2) { go(Page.Files()) },
            CaptureStep("spaces", 2, fullPage = true) { go(Page.Vaults) },
            CaptureStep("space-settings", 2, fullPage = true) { go(Page.SpaceSettings(mainVault)) },
            CaptureStep("tags", 2, fullPage = true) { go(Page.Tags) },
            CaptureStep("search", 2) { go(Page.Search) },
            CaptureStep("archive", 2) { go(Page.Journal(StreamFilter(archived = true, across = true))) },
            CaptureStep("templates", 2) { go(Page.Journal(StreamFilter(template = true, across = true))) },
            CaptureStep("trash", 2) { go(Page.Trash()) },
            CaptureStep("history", 2) { go(Page.History()) },
            CaptureStep("settings", 2, fullPage = true) { go(Page.Settings, null) },
            CaptureStep("settings-account", 2, fullPage = true) { go(Page.Settings, SettingsRoute.Account) },
            CaptureStep("settings-notifications", 2, fullPage = true) { go(Page.Settings, SettingsRoute.Notifications) },
            CaptureStep("settings-appearance", 2, fullPage = true) { go(Page.Settings, SettingsRoute.Appearance) },
            CaptureStep("settings-writing", 2, fullPage = true) { go(Page.Settings, SettingsRoute.Writing) },
            CaptureStep("settings-stickers", 2, fullPage = true) { go(Page.Settings, SettingsRoute.Stickers) },
            CaptureStep("settings-privacy", 2, fullPage = true) { go(Page.Settings, SettingsRoute.Privacy) },
            CaptureStep("settings-data", 2, fullPage = true) { go(Page.Settings, SettingsRoute.Data) },
            CaptureStep("settings-feedback", 2, fullPage = true) { go(Page.Settings, SettingsRoute.Feedback) },
            CaptureStep("locked-space", 2) { go(Page.Journal(StreamFilter(vaultId = lockedVault))) },
            CaptureStep("sign-in", 2) { model.openEntry = null; model.settingsRoute = null; model.addingAccount = true },
        )

        val rawFilter = (System.getProperty("captureScreens") ?: "").trim()
        val wantedScreens: Set<String>? = rawFilter
            .split(',', ' ', '\n', '\t')
            .map { it.trim().lowercase() }
            .filter { it.isNotEmpty() }
            .takeIf { it.isNotEmpty() }
            ?.toSet()
        fun want(id: String) = wantedScreens == null || id.lowercase() in wantedScreens

        for (theme in listOf("light", "dark")) {
            composeRule.runOnIdle { Settings.themeAs(theme) }
            composeRule.waitForIdle()
            val variantDir = File(outRoot, "$variantPrefix-$theme").apply { mkdirs() }
            for (step in pages) {
                if (!want(step.id)) continue
                composeRule.runOnIdle {
                    model.toast = null
                    step.navigate()
                }
                pumpAndSettle(composeRule, step.settleTicks)
                composeRule.runOnIdle { model.toast = null }
                composeRule.waitForIdle()
                val bmp = if (step.fullPage) {
                    captureFullPage(composeRule)
                } else {
                    renderActivity(composeRule, includeDialog = false)
                }
                savePng(bmp, File(variantDir, "${step.id}.png"))
            }

            // Capture EntrySheet (rendered in a Dialog over Personal Journal).
            if (want("entry-sheet")) {
                composeRule.runOnIdle {
                    model.toast = null
                    model.addingAccount = false
                    model.settingsRoute = null
                    model.page = Page.Journal(StreamFilter(vaultId = mainVault))
                    model.openEntry = sampleNoteId
                }
                NotesUiTestEnv.waitUntilUi(composeRule) {
                    runCatching { composeRule.onNode(isDialog()).assertExists(); true }.getOrDefault(false)
                }
                pumpAndSettle(composeRule, if (target.liveDemo) 8 else 2)
                savePng(renderActivity(composeRule, includeDialog = true), File(variantDir, "entry-sheet.png"))
                composeRule.runOnIdle { model.openEntry = null }
                composeRule.waitForIdle()
            }

            // Feature / interaction captures (menus, pickers, active search results).
            captureFeatures(composeRule, model, mainVault, sampleNoteId, variantDir, if (target.liveDemo) 4 else 2, ::want)
        }
    }

    @OptIn(ExperimentalTestApi::class)
    private fun captureFeatures(
        composeRule: AndroidComposeTestRule<ActivityScenarioRule<ComponentActivity>, ComponentActivity>,
        model: AppModel,
        mainVault: String,
        sampleNoteId: String,
        variantDir: File,
        settleTicks: Int,
        want: (String) -> Boolean,
    ) {
        fun resetToJournal() {
            // Bounce through an empty page first so JournalView's local remember states (open menus/sheets/pickers) reset cleanly.
            composeRule.runOnIdle {
                model.toast = null
                model.addingAccount = false
                model.openEntry = null
                model.panel = null
                model.replyingTo = null
                model.settingsRoute = null
                model.page = Page.Vaults
            }
            pumpAndSettle(composeRule, 1)
            composeRule.runOnIdle {
                model.page = Page.Journal(StreamFilter(vaultId = mainVault))
            }
            pumpAndSettle(composeRule, settleTicks)
        }

        // 1. Entry context menu (right-click a text/todo bubble near its top-left so photos aren't opened).
        if (want("feature-context-menu")) {
            resetToJournal()
            val bubbles = composeRule.onAllNodesWithTag("journal-bubble", useUnmergedTree = true).fetchSemanticsNodes()
            if (bubbles.isNotEmpty()) {
                val pickIdx = (bubbles.size / 2).coerceIn(0, bubbles.lastIndex)
                composeRule.onAllNodesWithTag("journal-bubble", useUnmergedTree = true)[pickIdx]
                    .performMouseInput { rightClick(androidx.compose.ui.geometry.Offset(16f, 16f)) }
                pumpAndSettle(composeRule, 2)
            }
            savePng(renderActivity(composeRule, includeDialog = true), File(variantDir, "feature-context-menu.png"))
        }

        // 1b. Entry context menu → More… submenu.
        if (want("feature-context-menu-more")) {
            resetToJournal()
            val bubbles = composeRule.onAllNodesWithTag("journal-bubble", useUnmergedTree = true).fetchSemanticsNodes()
            if (bubbles.isNotEmpty()) {
                val pickIdx = (bubbles.size / 2).coerceIn(0, bubbles.lastIndex)
                composeRule.onAllNodesWithTag("journal-bubble", useUnmergedTree = true)[pickIdx]
                    .performMouseInput { rightClick(androidx.compose.ui.geometry.Offset(16f, 16f)) }
                pumpAndSettle(composeRule, 2)
                runCatching {
                    composeRule.onNodeWithText("More…", useUnmergedTree = true).performClick()
                    pumpAndSettle(composeRule, 2)
                }
            }
            savePng(renderActivity(composeRule, includeDialog = true), File(variantDir, "feature-context-menu-more.png"))
        }

        // 2. Space menu (⋯) sheet.
        if (want("feature-space-menu")) {
            resetToJournal()
            val personalName = model.vault(mainVault)?.name ?: "Personal"
            runCatching {
                composeRule.onNodeWithContentDescription("More in $personalName", useUnmergedTree = true).performClick()
                pumpAndSettle(composeRule, 2)
            }
            savePng(renderActivity(composeRule, includeDialog = true), File(variantDir, "feature-space-menu.png"))
        }

        // 2b. Multi-select batch action bar (select 2 bubbles).
        if (want("feature-multi-select")) {
            resetToJournal()
            val bubbles = composeRule.onAllNodesWithTag("journal-bubble", useUnmergedTree = true).fetchSemanticsNodes()
            if (bubbles.isNotEmpty()) {
                val idx1 = (bubbles.size / 2).coerceIn(0, bubbles.lastIndex)
                composeRule.onAllNodesWithTag("journal-bubble", useUnmergedTree = true)[idx1]
                    .performMouseInput { rightClick(androidx.compose.ui.geometry.Offset(16f, 16f)) }
                pumpAndSettle(composeRule, 2)
                runCatching {
                    composeRule.onNodeWithText("Select", useUnmergedTree = true).performClick()
                    pumpAndSettle(composeRule, 2)
                }
                if (bubbles.size > 1) {
                    val idx2 = if (idx1 > 0) idx1 - 1 else 1
                    runCatching {
                        composeRule.onAllNodesWithTag("journal-bubble", useUnmergedTree = true)[idx2].performClick()
                        pumpAndSettle(composeRule, 2)
                    }
                }
            }
            savePng(renderActivity(composeRule, includeDialog = false), File(variantDir, "feature-multi-select.png"))
        }

        // 2c. Reply composer strip above the composer.
        if (want("feature-reply-composer")) {
            resetToJournal()
            val sampleCard = model.cards.firstOrNull { it.vaultId == mainVault && !it.deleted && !it.archived && it.isEntry && it.title.isNotBlank() }
                ?: model.cards.firstOrNull { it.vaultId == mainVault && !it.deleted && it.isEntry }
            if (sampleCard != null) {
                composeRule.runOnIdle { model.startReply(sampleCard) }
                pumpAndSettle(composeRule, 2)
            }
            savePng(renderActivity(composeRule, includeDialog = false), File(variantDir, "feature-reply-composer.png"))
            composeRule.runOnIdle { model.replyingTo = null }
        }

        // 2d. Date filter picker sheet.
        if (want("feature-date-picker")) {
            resetToJournal()
            runCatching {
                composeRule.onNodeWithText("Date", useUnmergedTree = true).performClick()
                pumpAndSettle(composeRule, 2)
            }
            savePng(renderActivity(composeRule, includeDialog = true), File(variantDir, "feature-date-picker.png"))
        }

        // 2e. Todo Due Date & repeat picker sheet.
        if (want("feature-due-date-picker")) {
            resetToJournal()
            val todo = model.cards.firstOrNull { it.type == CardType.todo && !it.deleted && !it.archived }
                ?: model.cards.firstOrNull { it.vaultId == mainVault && !it.deleted && it.isEntry }
            if (todo != null) {
                composeRule.runOnIdle { model.panel = EntryPanel.Due(todo.id) }
                pumpAndSettle(composeRule, 2)
            }
            savePng(renderActivity(composeRule, includeDialog = true), File(variantDir, "feature-due-date-picker.png"))
            composeRule.runOnIdle { model.panel = null }
        }

        // 2f. Fullscreen Photo / Media viewer, Photo Info/EXIF drawer, and Photo Editor.
        val wantPhotoFeature = want("feature-media-viewer") || want("feature-photo-info") || want("feature-photo-editor")
        if (wantPhotoFeature) {
            composeRule.runOnIdle {
                model.toast = null
                model.addingAccount = false
                model.openEntry = null
                model.panel = null
                model.replyingTo = null
                model.settingsRoute = null
                model.page = Page.Photos()
            }
            pumpAndSettle(composeRule, settleTicks)
            runCatching {
                composeRule.onAllNodesWithTag("photo-tile", useUnmergedTree = true)[0].performClick()
                pumpAndSettle(composeRule, if (settleTicks > 2) 6 else 2)
            }
            if (want("feature-media-viewer")) {
                savePng(renderActivity(composeRule, includeDialog = true), File(variantDir, "feature-media-viewer.png"))
            }
            if (want("feature-photo-info")) {
                runCatching {
                    composeRule.onNodeWithContentDescription("Details", useUnmergedTree = true).performClick()
                    pumpAndSettle(composeRule, 2)
                }
                savePng(renderActivity(composeRule, includeDialog = true), File(variantDir, "feature-photo-info.png"))
                runCatching {
                    composeRule.onNodeWithContentDescription("Details", useUnmergedTree = true).performClick()
                    pumpAndSettle(composeRule, 1)
                }
            }
            if (want("feature-photo-editor")) {
                runCatching {
                    composeRule.onNodeWithContentDescription("Edit photo", useUnmergedTree = true).performClick()
                    pumpAndSettle(composeRule, 2)
                }
                savePng(renderActivity(composeRule, includeDialog = true), File(variantDir, "feature-photo-editor.png"))
            }
        }

        // 2g. Shared Space & Chat (Family).
        if (want("feature-shared-space")) {
            val sharedVault = model.vaults.firstOrNull { it.name == "Family" && it.lock != "pin" }
                ?: model.vaults.firstOrNull { (it.members ?: 1) > 1 && it.lock != "pin" }
                ?: model.vault(mainVault)
            composeRule.runOnIdle {
                model.toast = null
                model.addingAccount = false
                model.openEntry = null
                model.panel = null
                model.replyingTo = null
                model.settingsRoute = null
                model.page = Page.Journal(StreamFilter(vaultId = sharedVault?.id ?: mainVault))
            }
            pumpAndSettle(composeRule, settleTicks)
            savePng(renderActivity(composeRule, includeDialog = false), File(variantDir, "feature-shared-space.png"))
        }

        // 2h. Rich Editor & Formatting toolbar (Aa).
        if (want("feature-editor-formatting")) {
            resetToJournal()
            composeRule.runOnIdle { model.openEntry = sampleNoteId }
            pumpAndSettle(composeRule, 2)
            runCatching {
                composeRule.onNodeWithText("Aa", useUnmergedTree = true).performClick()
                pumpAndSettle(composeRule, 2)
            }
            savePng(renderActivity(composeRule, includeDialog = true), File(variantDir, "feature-editor-formatting.png"))
            composeRule.runOnIdle { model.openEntry = null }
        }

        // 2i. Emoji Reactions Picker.
        if (want("feature-reactions")) {
            resetToJournal()
            runCatching {
                val buttons = composeRule.onAllNodesWithTag("reaction-add", useUnmergedTree = true).fetchSemanticsNodes()
                if (buttons.isNotEmpty()) {
                    composeRule.onAllNodesWithTag("reaction-add", useUnmergedTree = true)[buttons.lastIndex].performClick()
                    pumpAndSettle(composeRule, 2)
                }
            }
            savePng(renderActivity(composeRule, includeDialog = true), File(variantDir, "feature-reactions.png"))
        }

        // 2j. Tag Picker panel.
        if (want("feature-tag-picker")) {
            resetToJournal()
            composeRule.runOnIdle { model.panel = EntryPanel.Tags(sampleNoteId) }
            pumpAndSettle(composeRule, 2)
            savePng(renderActivity(composeRule, includeDialog = true), File(variantDir, "feature-tag-picker.png"))
            composeRule.runOnIdle { model.panel = null }
        }

        // 2k. Forward-to-Space Picker.
        if (want("feature-forward-picker")) {
            resetToJournal()
            val bubbles = composeRule.onAllNodesWithTag("journal-bubble", useUnmergedTree = true).fetchSemanticsNodes()
            if (bubbles.isNotEmpty()) {
                val idx = (bubbles.size / 2).coerceIn(0, bubbles.lastIndex)
                composeRule.onAllNodesWithTag("journal-bubble", useUnmergedTree = true)[idx]
                    .performMouseInput { rightClick(androidx.compose.ui.geometry.Offset(16f, 16f)) }
                pumpAndSettle(composeRule, 2)
                runCatching {
                    composeRule.onNodeWithText("Forward to…", useUnmergedTree = true).performClick()
                    pumpAndSettle(composeRule, 2)
                }
            }
            savePng(renderActivity(composeRule, includeDialog = true), File(variantDir, "feature-forward-picker.png"))
        }

        // 2l. Share & Public Link dialog.
        if (want("feature-share-dialog")) {
            resetToJournal()
            composeRule.runOnIdle { model.panel = EntryPanel.Share(sampleNoteId) }
            pumpAndSettle(composeRule, 2)
            savePng(renderActivity(composeRule, includeDialog = true), File(variantDir, "feature-share-dialog.png"))
            composeRule.runOnIdle { model.panel = null }
        }

        // 2m. Place Picker uses native MapLibre (same as `map`), so it's captured on the real Android Emulator instead of Robolectric JVM.

        // 2n. Entry Version History.
        if (want("feature-entry-history")) {
            resetToJournal()
            composeRule.runOnIdle { model.panel = EntryPanel.History(sampleNoteId) }
            pumpAndSettle(composeRule, 2)
            savePng(renderActivity(composeRule, includeDialog = true), File(variantDir, "feature-entry-history.png"))
            composeRule.runOnIdle { model.panel = null }
        }

        // 2o. Sticker Maker (Cutout).
        if (want("feature-sticker-maker")) {
            composeRule.runOnIdle {
                model.toast = null
                model.addingAccount = false
                model.openEntry = null
                model.panel = null
                model.replyingTo = null
                model.settingsRoute = SettingsRoute.Stickers
                model.page = Page.Settings
            }
            pumpAndSettle(composeRule, 2)
            runCatching {
                val nodes = composeRule.onAllNodesWithText("Make a sticker", useUnmergedTree = true).fetchSemanticsNodes()
                if (nodes.isNotEmpty()) {
                    composeRule.onAllNodesWithText("Make a sticker", useUnmergedTree = true)[nodes.lastIndex].performClick()
                    pumpAndSettle(composeRule, 2)
                }
            }
            savePng(renderActivity(composeRule, includeDialog = true), File(variantDir, "feature-sticker-maker.png"))
        }

        // 2p. Settings & AI Activity History.
        if (want("feature-settings-history")) {
            composeRule.runOnIdle {
                model.toast = null
                model.addingAccount = false
                model.openEntry = null
                model.panel = null
                model.replyingTo = null
                model.settingsRoute = null
                model.page = Page.History()
            }
            pumpAndSettle(composeRule, 2)
            runCatching {
                composeRule.onNodeWithText("Settings", useUnmergedTree = true).performClick()
                pumpAndSettle(composeRule, 2)
            }
            savePng(renderActivity(composeRule, includeDialog = false), File(variantDir, "feature-settings-history.png"))
        }

        // 3. Emoji & Stickers picker tray above the composer.
        if (want("feature-sticker-picker")) {
            resetToJournal()
            runCatching {
                composeRule.onNodeWithContentDescription("Emoji & stickers", useUnmergedTree = true).performClick()
                pumpAndSettle(composeRule, 2)
            }
            savePng(renderActivity(composeRule, includeDialog = true), File(variantDir, "feature-sticker-picker.png"))
        }

        // 4. Composer Add (+) menu.
        if (want("feature-composer-add")) {
            resetToJournal()
            runCatching {
                composeRule.onNodeWithContentDescription("Add", useUnmergedTree = true).performClick()
                pumpAndSettle(composeRule, 2)
            }
            savePng(renderActivity(composeRule, includeDialog = true), File(variantDir, "feature-composer-add.png"))
        }

        // 5. Search results with category filter chips & Archived toggle.
        if (want("feature-search-results")) {
            composeRule.runOnIdle {
                model.toast = null
                model.addingAccount = false
                model.openEntry = null
                model.panel = null
                model.replyingTo = null
                model.settingsRoute = null
                model.page = Page.Search
            }
            pumpAndSettle(composeRule, 2)
            runCatching {
                composeRule.onAllNodes(hasSetTextAction(), useUnmergedTree = true)[0].performTextInput("plan")
                pumpAndSettle(composeRule, 2)
            }
            savePng(renderActivity(composeRule, includeDialog = false), File(variantDir, "feature-search-results.png"))
        }
    }

    private val verticalScrollMatcher = SemanticsMatcher("verticalScrollable") { node ->
        node.config.contains(SemanticsProperties.VerticalScrollAxisRange) &&
            node.config.contains(SemanticsActions.ScrollBy)
    }

    private fun findDetailScrollNode(
        composeRule: AndroidComposeTestRule<ActivityScenarioRule<ComponentActivity>, ComponentActivity>,
    ): SemanticsNode? {
        val nodes = runCatching {
            composeRule.onAllNodes(verticalScrollMatcher, useUnmergedTree = true).fetchSemanticsNodes()
        }.getOrDefault(emptyList())
        return nodes
            .filter { node ->
                val range = node.config[SemanticsProperties.VerticalScrollAxisRange]
                range.maxValue() > 12f && node.boundsInWindow.height > 80f
            }
            .maxWithOrNull(
                compareBy<SemanticsNode> { it.boundsInWindow.right }
                    .thenBy { it.boundsInWindow.width * it.boundsInWindow.height },
            )
    }

    private fun captureFullPage(
        composeRule: AndroidComposeTestRule<ActivityScenarioRule<ComponentActivity>, ComponentActivity>,
    ): Bitmap {
        val first = renderActivity(composeRule, includeDialog = false)
        val initialNode = findDetailScrollNode(composeRule) ?: return first
        val w = first.width
        val h = first.height
        val bounds = initialNode.boundsInWindow
        val scrollTop = bounds.top.roundToInt().coerceIn(0, h - 1)
        val scrollBottom = bounds.bottom.roundToInt().coerceIn(scrollTop + 1, h)
        val scrollLeft = bounds.left.roundToInt().coerceIn(0, w - 1)
        val viewportH = scrollBottom - scrollTop
        if (viewportH < 80) return first

        val maxExtraPx = (viewportH * 4).coerceAtMost(4_800)
        val strips = mutableListOf<Bitmap>()
        var cur = initialNode.config[SemanticsProperties.VerticalScrollAxisRange].value()
        var totalExtraPx = 0
        val sidebarFillColor = if (scrollLeft > 8) {
            first.getPixel((scrollLeft / 2).coerceIn(0, w - 1), (scrollBottom - 4).coerceIn(0, h - 1))
        } else {
            0
        }

        for (stepIdx in 0 until 8) {
            val node = findDetailScrollNode(composeRule) ?: break
            val range = node.config[SemanticsProperties.VerticalScrollAxisRange]
            val max = range.maxValue()
            val remaining = (max - cur).coerceAtMost((maxExtraPx - totalExtraPx).toFloat())
            if (remaining <= 4f) break
            val stepPx = minOf(viewportH * 0.85f, remaining)
            var scrolled = false
            composeRule.runOnIdle {
                scrolled = node.config[SemanticsActions.ScrollBy].action?.invoke(0f, stepPx) == true
            }
            if (!scrolled) break
            pumpAndSettle(composeRule, 1)
            val afterNode = findDetailScrollNode(composeRule) ?: break
            val newCur = afterNode.config[SemanticsProperties.VerticalScrollAxisRange].value()
            val delta = (newCur - cur).roundToInt()
            if (delta <= 2) break

            val next = renderActivity(composeRule, includeDialog = false)
            val stripTop = (scrollBottom - delta).coerceAtLeast(scrollTop)
            val stripH = (scrollBottom - stripTop).coerceAtLeast(1)
            val strip = Bitmap.createBitmap(w, stripH, Bitmap.Config.ARGB_8888)
            val c = Canvas(strip)
            if (scrollLeft > 0) {
                val p = Paint().apply { color = sidebarFillColor }
                c.drawRect(0f, 0f, scrollLeft.toFloat(), stripH.toFloat(), p)
                c.drawBitmap(next, Rect(scrollLeft, stripTop, w, scrollBottom), Rect(scrollLeft, 0, w, stripH), null)
            } else {
                c.drawBitmap(next, Rect(0, stripTop, w, scrollBottom), Rect(0, 0, w, stripH), null)
            }
            next.recycle()
            strips.add(strip)
            cur = newCur
            totalExtraPx += stripH
            if (totalExtraPx >= maxExtraPx) break
        }

        if (strips.isEmpty()) return first
        val bottomFooterH = (h - scrollBottom).coerceAtLeast(0)
        val stitched = Bitmap.createBitmap(w, scrollBottom + totalExtraPx + bottomFooterH, Bitmap.Config.ARGB_8888)
        val out = Canvas(stitched)
        out.drawBitmap(first, Rect(0, 0, w, scrollBottom), Rect(0, 0, w, scrollBottom), null)
        var y = scrollBottom
        for (strip in strips) {
            out.drawBitmap(strip, 0f, y.toFloat(), null)
            y += strip.height
            strip.recycle()
        }
        if (bottomFooterH > 0) {
            out.drawBitmap(first, Rect(0, scrollBottom, w, h), Rect(0, y, w, y + bottomFooterH), null)
        }
        first.recycle()
        return stitched
    }

    private fun pumpAndSettle(
        composeRule: AndroidComposeTestRule<ActivityScenarioRule<ComponentActivity>, ComponentActivity>,
        ticks: Int,
    ) {
        composeRule.waitForIdle()
        repeat(ticks) {
            Thread.sleep(150L)
            runCatching { Shadows.shadowOf(Looper.getMainLooper()).idle() }
            composeRule.waitForIdle()
        }
    }

    private fun renderActivity(
        composeRule: AndroidComposeTestRule<ActivityScenarioRule<ComponentActivity>, ComponentActivity>,
        includeDialog: Boolean,
    ): Bitmap {
        lateinit var bitmap: Bitmap
        composeRule.runOnIdle {
            val root = composeRule.activity.window.decorView
            val w = root.width.coerceAtLeast(1)
            val h = root.height.coerceAtLeast(1)
            bitmap = Bitmap.createBitmap(w, h, Bitmap.Config.ARGB_8888)
            val canvas = Canvas(bitmap)
            root.draw(canvas)
            if (includeDialog) {
                val drawn = mutableSetOf<View>(root)
                // Draw any Popup / DropdownMenu / Dialog root views registered with WindowManagerGlobal.
                runCatching {
                    val wmgClass = Class.forName("android.view.WindowManagerGlobal")
                    val instance = wmgClass.getMethod("getInstance").invoke(null)
                    val viewsField = wmgClass.getDeclaredField("mViews").apply { isAccessible = true }
                    @Suppress("UNCHECKED_CAST")
                    val views = (viewsField.get(instance) as? List<View>).orEmpty()
                    val rootLoc = IntArray(2).also { root.getLocationOnScreen(it) }
                    for (v in views) {
                        if (v in drawn || v.visibility != View.VISIBLE || v.width <= 0 || v.height <= 0) continue
                        drawn.add(v)
                        val loc = IntArray(2).also { v.getLocationOnScreen(it) }
                        val lp = v.layoutParams as? WindowManager.LayoutParams
                        val dx = (loc[0] - rootLoc[0]).takeIf { it != 0 || lp == null } ?: (lp?.x ?: 0)
                        val dy = (loc[1] - rootLoc[1]).takeIf { it != 0 || lp == null } ?: (lp?.y ?: 0)
                        canvas.save()
                        canvas.translate(dx.toFloat(), dy.toFloat())
                        v.draw(canvas)
                        canvas.restore()
                    }
                }
                val dialog = ShadowDialog.getLatestDialog()
                val dialogView = dialog?.window?.decorView
                if (dialog != null && dialog.isShowing && dialogView != null && dialogView !in drawn) {
                    dialogView.draw(canvas)
                }
            }
        }
        return bitmap
    }

    private fun savePng(bitmap: Bitmap, file: File) {
        FileOutputStream(file).use { out ->
            bitmap.compress(Bitmap.CompressFormat.PNG, 100, out)
        }
        bitmap.recycle()
    }
}

@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [34], application = Application::class, qualifiers = "w412dp-h915dp-xhdpi")
class PhoneScreenshotCaptureTest {
    @get:Rule
    val composeRule = createAndroidComposeRule<ComponentActivity>()

    private lateinit var context: Context
    private var target: ScreenshotTarget? = null

    @Before
    fun setUp() {
        val dir = (System.getProperty("captureScreenshotsDir") ?: "").trim()
        Assume.assumeTrue("Skipping screenshot capture unless -DcaptureScreenshotsDir is set", dir.isNotEmpty())
        context = ApplicationProvider.getApplicationContext()
        Updates.resetForTest()
        target = AndroidScreenshotFixtures.prepare(context)
    }

    @After
    fun tearDown() {
        Updates.resetForTest()
        AndroidScreenshotFixtures.tearDown(target)
        target = null
    }

    @Test
    fun capturePhoneLightAndDark() {
        val outRoot = File(System.getProperty("captureScreenshotsDir") ?: return)
        val t = target ?: return
        AndroidScreenshotFixtures.captureAll(composeRule, t, outRoot, "android-jvm-phone")
    }
}

@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [34], application = Application::class, qualifiers = "w900dp-h1200dp-mdpi")
class TabletScreenshotCaptureTest {
    @get:Rule
    val composeRule = createAndroidComposeRule<ComponentActivity>()

    private lateinit var context: Context
    private var target: ScreenshotTarget? = null

    @Before
    fun setUp() {
        val dir = (System.getProperty("captureScreenshotsDir") ?: "").trim()
        Assume.assumeTrue("Skipping screenshot capture unless -DcaptureScreenshotsDir is set", dir.isNotEmpty())
        context = ApplicationProvider.getApplicationContext()
        Updates.resetForTest()
        target = AndroidScreenshotFixtures.prepare(context)
    }

    @After
    fun tearDown() {
        Updates.resetForTest()
        AndroidScreenshotFixtures.tearDown(target)
        target = null
    }

    @Test
    fun captureTabletLightAndDark() {
        val outRoot = File(System.getProperty("captureScreenshotsDir") ?: return)
        val t = target ?: return
        AndroidScreenshotFixtures.captureAll(composeRule, t, outRoot, "android-jvm-tablet")
    }
}
