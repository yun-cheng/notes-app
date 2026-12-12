package dev.notesapp.app

import android.app.Application
import android.content.Context
import android.graphics.Bitmap
import android.graphics.Canvas
import androidx.activity.ComponentActivity
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.test.isDialog
import androidx.compose.ui.test.junit4.AndroidComposeTestRule
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.rules.ActivityScenarioRule
import dev.notesapp.core.CardLocation
import dev.notesapp.core.CardRecord
import dev.notesapp.core.DateKey
import dev.notesapp.core.Doc
import dev.notesapp.core.Entry
import dev.notesapp.core.SaveOptions
import dev.notesapp.core.StreamFilter
import dev.notesapp.core.Vault
import dev.notesapp.core.VaultPin
import dev.notesapp.core.j
import dev.notesapp.core.jobj
import org.junit.After
import org.junit.Assume
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import org.robolectric.shadows.ShadowDialog
import java.io.File
import java.io.FileOutputStream

private object AndroidScreenshotFixtures {
    const val LOCKED_VAULT_ID = "v-diary-locked"

    fun seedServer(server: FakeNotesHttpServer) {
        server.vaults.add(
            Vault(
                id = LOCKED_VAULT_ID,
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
            vault_id = LOCKED_VAULT_ID,
            updated_at = 2_500L,
            deleted = false,
            seq = 1L,
            payload = """{"type":"note","title":"Private reflection","tags":[],"content":{"type":"doc"}}""",
        )
    }

    fun seedCards(model: AppModel): String {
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

    fun captureAll(
        composeRule: AndroidComposeTestRule<ActivityScenarioRule<ComponentActivity>, ComponentActivity>,
        model: AppModel,
        sampleNoteId: String,
        outRoot: File,
        variantPrefix: String,
    ) {
        composeRule.setContent {
            NotesTheme {
                CompositionLocalProvider(LocalModel provides model) {
                    Root()
                }
            }
        }
        composeRule.waitForIdle()

        val mainVault = "vault-u-demo"
        val pages = listOf<Pair<String, () -> Unit>>(
            "journal" to { model.addingAccount = false; model.openEntry = null; model.page = Page.Journal(StreamFilter(vaultId = mainVault)) },
            "board" to { model.addingAccount = false; model.openEntry = null; model.page = Page.Journal(StreamFilter(vaultId = mainVault, board = "state")) },
            "calendar" to { model.addingAccount = false; model.openEntry = null; model.page = Page.Calendar() },
            "timeline" to { model.addingAccount = false; model.openEntry = null; model.page = Page.Timeline() },
            "photos" to { model.addingAccount = false; model.openEntry = null; model.page = Page.Photos() },
            "links" to { model.addingAccount = false; model.openEntry = null; model.page = Page.Links() },
            "files" to { model.addingAccount = false; model.openEntry = null; model.page = Page.Files() },
            "spaces" to { model.addingAccount = false; model.openEntry = null; model.page = Page.Vaults },
            "tags" to { model.addingAccount = false; model.openEntry = null; model.page = Page.Tags },
            "search" to { model.addingAccount = false; model.openEntry = null; model.page = Page.Search },
            "trash" to { model.addingAccount = false; model.openEntry = null; model.page = Page.Trash() },
            "history" to { model.addingAccount = false; model.openEntry = null; model.page = Page.History() },
            "settings" to { model.addingAccount = false; model.openEntry = null; model.page = Page.Settings },
            "locked-space" to { model.addingAccount = false; model.openEntry = null; model.page = Page.Journal(StreamFilter(vaultId = LOCKED_VAULT_ID)) },
            "sign-in" to { model.openEntry = null; model.addingAccount = true },
        )

        for (theme in listOf("light", "dark")) {
            composeRule.runOnIdle { Settings.themeAs(theme) }
            composeRule.waitForIdle()
            val variantDir = File(outRoot, "$variantPrefix-$theme").apply { mkdirs() }
            for ((screenId, navigate) in pages) {
                composeRule.runOnIdle { navigate() }
                composeRule.waitForIdle()
                savePng(renderActivity(composeRule, includeDialog = false), File(variantDir, "$screenId.png"))
            }

            // Capture EntrySheet (rendered in a Dialog over Journal).
            composeRule.runOnIdle {
                model.addingAccount = false
                model.page = Page.Journal(StreamFilter(vaultId = mainVault))
                model.openEntry = sampleNoteId
            }
            NotesUiTestEnv.waitUntilUi(composeRule) {
                runCatching { composeRule.onNode(isDialog()).assertExists(); true }.getOrDefault(false)
            }
            savePng(renderActivity(composeRule, includeDialog = true), File(variantDir, "entry-sheet.png"))
            composeRule.runOnIdle { model.openEntry = null }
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
                val dialog = ShadowDialog.getLatestDialog()
                if (dialog != null && dialog.isShowing) {
                    dialog.window?.decorView?.draw(canvas)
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
    private var server: FakeNotesHttpServer? = null
    private var model: AppModel? = null

    @Before
    fun setUp() {
        val dir = (System.getProperty("captureScreenshotsDir") ?: "").trim()
        Assume.assumeTrue("Skipping screenshot capture unless -DcaptureScreenshotsDir is set", dir.isNotEmpty())
        context = ApplicationProvider.getApplicationContext()
        Updates.resetForTest()
        val s = FakeNotesHttpServer().also { AndroidScreenshotFixtures.seedServer(it) }
        server = s
        model = NotesUiTestEnv.createModel(context, s)
    }

    @After
    fun tearDown() {
        Updates.resetForTest()
        model?.let { m -> server?.let { s -> NotesUiTestEnv.tearDown(m, s) } }
    }

    @Test
    fun capturePhoneLightAndDark() {
        val outRoot = File(System.getProperty("captureScreenshotsDir") ?: return)
        val m = model ?: return
        val sampleId = AndroidScreenshotFixtures.seedCards(m)
        AndroidScreenshotFixtures.captureAll(composeRule, m, sampleId, outRoot, "android-jvm-phone")
    }
}

@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [34], application = Application::class, qualifiers = "w900dp-h1200dp-mdpi")
class TabletScreenshotCaptureTest {
    @get:Rule
    val composeRule = createAndroidComposeRule<ComponentActivity>()

    private lateinit var context: Context
    private var server: FakeNotesHttpServer? = null
    private var model: AppModel? = null

    @Before
    fun setUp() {
        val dir = (System.getProperty("captureScreenshotsDir") ?: "").trim()
        Assume.assumeTrue("Skipping screenshot capture unless -DcaptureScreenshotsDir is set", dir.isNotEmpty())
        context = ApplicationProvider.getApplicationContext()
        Updates.resetForTest()
        val s = FakeNotesHttpServer().also { AndroidScreenshotFixtures.seedServer(it) }
        server = s
        model = NotesUiTestEnv.createModel(context, s)
    }

    @After
    fun tearDown() {
        Updates.resetForTest()
        model?.let { m -> server?.let { s -> NotesUiTestEnv.tearDown(m, s) } }
    }

    @Test
    fun captureTabletLightAndDark() {
        val outRoot = File(System.getProperty("captureScreenshotsDir") ?: return)
        val m = model ?: return
        val sampleId = AndroidScreenshotFixtures.seedCards(m)
        AndroidScreenshotFixtures.captureAll(composeRule, m, sampleId, outRoot, "android-jvm-tablet")
    }
}
