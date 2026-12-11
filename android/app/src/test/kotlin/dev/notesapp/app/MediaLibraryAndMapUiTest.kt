package dev.notesapp.app

import android.app.Application
import android.content.Context
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performSemanticsAction
import androidx.test.core.app.ApplicationProvider
import dev.notesapp.core.CardLocation
import dev.notesapp.core.Doc
import dev.notesapp.core.Entry
import dev.notesapp.core.MapShown
import dev.notesapp.core.PhotoPlace
import dev.notesapp.core.SaveOptions
import dev.notesapp.core.StreamFilter
import dev.notesapp.core.Vault
import dev.notesapp.core.VaultPin
import dev.notesapp.core.j
import dev.notesapp.core.jobj
import org.junit.After
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import kotlin.test.assertEquals
import kotlin.test.assertNotNull
import kotlin.test.assertTrue

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], application = Application::class)
class MediaLibraryAndMapUiTest {
    @get:Rule
    val composeRule = createComposeRule()

    private lateinit var context: Context
    private lateinit var server: FakeNotesHttpServer
    private lateinit var model: AppModel

    @Before
    fun setUp() {
        context = ApplicationProvider.getApplicationContext()
        server = FakeNotesHttpServer()
        model = NotesUiTestEnv.createModel(context, server)
    }

    @After
    fun tearDown() {
        NotesUiTestEnv.tearDown(model, server)
    }

    @Test
    fun linksFilesAndPhotosPagesGroupAndFilterItems() {
        val linkCardContent = Doc.fromText("Roadmap doc https://notes.example.org/roadmap")
        val filesCardContent = Doc.of(
            listOf(
                jobj(
                    "type" to j("file"),
                    "attrs" to jobj("id" to j("file-pdf-1"), "name" to j("budget.pdf"), "mime" to j("application/pdf"), "size" to j(2048L)),
                ),
                jobj(
                    "type" to j("file"),
                    "attrs" to jobj("id" to j("file-zip-1"), "name" to j("backup.zip"), "mime" to j("application/zip"), "size" to j(4096L)),
                ),
            ),
        )
        val photoCardContent = Doc.of(
            listOf(
                jobj(
                    "type" to j("photo"),
                    "attrs" to jobj("id" to j("photo-1"), "width" to j(800.0), "height" to j(600.0)),
                ),
            ),
        )

        NotesUiTestEnv.awaitMainIdle {
            model.save(listOf(Entry(Entry.Kind.note, title = "Links entry", content = linkCardContent, tags = emptyList())), SaveOptions(vaultId = "vault-u-demo"))
            model.save(listOf(Entry(Entry.Kind.note, title = "Files entry", content = filesCardContent, tags = emptyList())), SaveOptions(vaultId = "vault-u-demo"))
            model.save(listOf(Entry(Entry.Kind.note, title = "Photo entry", content = photoCardContent, tags = emptyList())), SaveOptions(vaultId = "vault-u-demo"))
            model.refresh()
        }

        var page by mutableStateOf("links")
        composeRule.setContent {
            NotesTheme {
                CompositionLocalProvider(LocalModel provides model) {
                    when (page) {
                        "links" -> LinksPage(openDrawer = null)
                        "files" -> FilesPage(openDrawer = null)
                        else -> PhotosPage(openDrawer = null)
                    }
                }
            }
        }

        composeRule.onNodeWithText("1 link, in 1 entry").assertIsDisplayed()
        composeRule.onNodeWithText("https://notes.example.org/roadmap").assertIsDisplayed()

        page = "files"
        composeRule.waitForIdle()
        composeRule.onNodeWithText("2 files, in 1 entry").assertIsDisplayed()
        composeRule.onNodeWithText("budget.pdf").assertIsDisplayed()
        composeRule.onNodeWithText("backup.zip").assertIsDisplayed()
        composeRule.onNodeWithText("Type").assertIsDisplayed().performSemanticsAction(SemanticsActions.OnClick)
        NotesUiTestEnv.waitUntilUi(composeRule) {
            runCatching { composeRule.onNodeWithText("PDFs").assertExists(); true }.getOrDefault(false)
        }
        composeRule.onNodeWithText("PDFs").performSemanticsAction(SemanticsActions.OnClick)
        NotesUiTestEnv.waitUntilUi(composeRule) {
            runCatching { composeRule.onNodeWithText("backup.zip").assertDoesNotExist(); true }.getOrDefault(false)
        }
        composeRule.onNodeWithText("budget.pdf").assertIsDisplayed()
        composeRule.onNodeWithText("1 file, in 1 entry").assertIsDisplayed()

        page = "photos"
        composeRule.waitForIdle()
        composeRule.onNodeWithText("1 photo, in 1 entry").assertIsDisplayed()
    }

    @Test
    fun mapPointsPlaceOfAndShowOnMapExcludeLockedSpace() {
        val secretVaultId = "v-secret-map"
        val lockedServer = FakeNotesHttpServer().apply {
            vaults.add(
                Vault(
                    id = secretVaultId,
                    name = "Locked Places",
                    owner_id = account.id,
                    lock = "pin",
                    pin = VaultPin.hash("9012"),
                    created_at = 2_000L,
                ),
            )
        }
        val lockedModel = NotesUiTestEnv.createModel(context, lockedServer)
        try {
            NotesUiTestEnv.awaitMainIdle {
                lockedModel.openVault(secretVaultId)
            }

            val tokyo = PhotoPlace(35.68, 139.76)
            val plainLocation = CardLocation(35.68, 139.76, label = "Tokyo Station")
            val secretLocation = CardLocation(35.01, 135.76, label = "Kyoto Station")

            NotesUiTestEnv.awaitMainIdle {
                lockedModel.save(listOf(Entry(Entry.Kind.note, title = "Shinkansen note", content = Doc.fromText("tokyo"), tags = emptyList())), SaveOptions(vaultId = "vault-u-demo", location = plainLocation))
                lockedModel.save(listOf(Entry(Entry.Kind.note, title = "Locked shrine note", content = Doc.fromText("kyoto"), tags = emptyList())), SaveOptions(vaultId = secretVaultId, location = secretLocation))
                lockedModel.refresh()
            }

            val unlockedCard = lockedModel.cards.first { it.title == "Shinkansen note" }
            val resolved = lockedModel.placeOf(unlockedCard)
            assertNotNull(resolved)
            assertEquals(35.68, resolved.first.lat)
            assertEquals(139.76, resolved.first.lng)

            assertEquals(2, mapPoints(lockedModel, lockedModel.scoped(StreamFilter(across = true)), MapShown.All).size)

            lockedModel.lockAll()
            NotesUiTestEnv.waitUntil { lockedModel.index.live.none { it.title == "Locked shrine note" } }
            val afterLock = mapPoints(lockedModel, lockedModel.scoped(StreamFilter(across = true)), MapShown.All)
            assertEquals(listOf(unlockedCard.id), afterLock.map { it.cardId })

            lockedModel.showOnMap(tokyo, cardId = unlockedCard.id)
            assertTrue(lockedModel.page is Page.Map)
            assertEquals(tokyo, lockedModel.mapFocus?.place)
            assertEquals(unlockedCard.id, lockedModel.mapFocus?.cardId)
        } finally {
            NotesUiTestEnv.tearDown(lockedModel, lockedServer)
        }
    }
}
