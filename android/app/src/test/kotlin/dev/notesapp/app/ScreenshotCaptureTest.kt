package dev.notesapp.app

import android.app.Application
import android.content.Context
import android.graphics.Bitmap
import android.graphics.Canvas
import android.os.Looper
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

        val pages = listOf<Triple<String, Int, () -> Unit>>(
            Triple("journal", if (target.liveDemo) 8 else 1) { model.addingAccount = false; model.openEntry = null; model.page = Page.Journal(StreamFilter(vaultId = mainVault)) },
            Triple("board", 2) { model.addingAccount = false; model.openEntry = null; model.page = Page.Journal(StreamFilter(vaultId = mainVault, board = "state")) },
            Triple("calendar", 2) { model.addingAccount = false; model.openEntry = null; model.page = Page.Calendar() },
            Triple("timeline", 2) { model.addingAccount = false; model.openEntry = null; model.page = Page.Timeline() },
            Triple("photos", if (target.liveDemo) 10 else 1) { model.addingAccount = false; model.openEntry = null; model.page = Page.Photos() },
            Triple("links", 2) { model.addingAccount = false; model.openEntry = null; model.page = Page.Links() },
            Triple("files", 2) { model.addingAccount = false; model.openEntry = null; model.page = Page.Files() },
            Triple("spaces", 2) { model.addingAccount = false; model.openEntry = null; model.page = Page.Vaults },
            Triple("tags", 2) { model.addingAccount = false; model.openEntry = null; model.page = Page.Tags },
            Triple("search", 2) { model.addingAccount = false; model.openEntry = null; model.page = Page.Search },
            Triple("trash", 2) { model.addingAccount = false; model.openEntry = null; model.page = Page.Trash() },
            Triple("history", 2) { model.addingAccount = false; model.openEntry = null; model.page = Page.History() },
            Triple("settings", 2) { model.addingAccount = false; model.openEntry = null; model.page = Page.Settings },
            Triple("locked-space", 2) { model.addingAccount = false; model.openEntry = null; model.page = Page.Journal(StreamFilter(vaultId = lockedVault)) },
            Triple("sign-in", 2) { model.openEntry = null; model.addingAccount = true },
        )

        for (theme in listOf("light", "dark")) {
            composeRule.runOnIdle { Settings.themeAs(theme) }
            composeRule.waitForIdle()
            val variantDir = File(outRoot, "$variantPrefix-$theme").apply { mkdirs() }
            for ((screenId, settleTicks, navigate) in pages) {
                composeRule.runOnIdle {
                    model.toast = null
                    navigate()
                }
                pumpAndSettle(composeRule, settleTicks)
                composeRule.runOnIdle { model.toast = null }
                composeRule.waitForIdle()
                savePng(renderActivity(composeRule, includeDialog = false), File(variantDir, "$screenId.png"))
            }

            // Capture EntrySheet (rendered in a Dialog over Personal Journal).
            composeRule.runOnIdle {
                model.toast = null
                model.addingAccount = false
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
