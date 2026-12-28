package dev.notesapp.app

import android.app.AlarmManager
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
import androidx.compose.ui.unit.dp
import androidx.test.core.app.ApplicationProvider
import dev.notesapp.core.DateKey
import dev.notesapp.core.Doc
import dev.notesapp.core.Entry
import dev.notesapp.core.SaveOptions
import dev.notesapp.core.j
import dev.notesapp.core.jarr
import dev.notesapp.core.jobj
import org.junit.After
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows
import org.robolectric.annotation.Config
import java.time.LocalDate
import java.time.LocalTime
import java.time.ZoneId
import kotlin.test.assertEquals
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], application = Application::class)
class StacksBacklinksAndDraftsUiTest {
    @get:Rule
    val composeRule = createComposeRule()

    private lateinit var context: Context
    private lateinit var server: FakeNotesHttpServer
    private lateinit var model: AppModel

    @Before
    fun setUp() {
        context = ApplicationProvider.getApplicationContext()
        context.getSharedPreferences("reminders", Context.MODE_PRIVATE).edit().clear().commit()
        server = FakeNotesHttpServer()
        model = NotesUiTestEnv.createModel(context, server)
    }

    @After
    fun tearDown() {
        context.getSharedPreferences("reminders", Context.MODE_PRIVATE).edit().clear().commit()
        NotesUiTestEnv.tearDown(model, server)
    }

    @Test
    fun stacksReorderPreviewAndBacklinksRenderInBubbleAndEntrySheet() {
        NotesUiTestEnv.awaitMainIdle {
            model.save(listOf(Entry(Entry.Kind.note, title = "First chapter", content = Doc.fromText("intro"), tags = emptyList())), SaveOptions(vaultId = "vault-u-demo"))
            model.save(listOf(Entry(Entry.Kind.note, title = "Second chapter", content = Doc.fromText("middle"), tags = emptyList())), SaveOptions(vaultId = "vault-u-demo"))
            model.refresh()
        }

        val first = model.cards.first { it.title == "First chapter" }
        val second = model.cards.first { it.title == "Second chapter" }

        val hubDoc = Doc.of(
            listOf(
                jobj(
                    "type" to j("paragraph"),
                    "content" to jarr(
                        listOf(
                            jobj("type" to j("text"), "text" to j("See ")),
                            jobj("type" to j("cardLink"), "attrs" to jobj("id" to j(first.id), "label" to j("First chapter"))),
                        ),
                    ),
                ),
            ),
        )

        NotesUiTestEnv.awaitMainIdle {
            model.save(listOf(Entry(Entry.Kind.note, title = "Hub note", content = hubDoc, tags = emptyList())), SaveOptions(vaultId = "vault-u-demo"))
            stack(model, listOf(first, second))
        }
        // Stacking goes on in the background, and makes the stack empty before it fills it.
        NotesUiTestEnv.waitUntil {
            NotesUiTestEnv.awaitMainIdle { model.refresh() }
            model.cards.any { it.stack?.size == 2 }
        }

        val createdStack = model.cards.first { it.isStack }
        assertEquals(listOf(first.id, second.id), createdStack.stack)

        NotesUiTestEnv.awaitMainIdle {
            model.reorderStack(createdStack, second.id, 0)
        }
        NotesUiTestEnv.waitUntil {
            NotesUiTestEnv.awaitMainIdle { model.refresh() }
            model.card(createdStack.id)?.stack?.first() == second.id
        }
        val reorderedStack = model.card(createdStack.id)!!
        assertEquals(listOf(second.id, first.id), reorderedStack.stack)
        if (reorderedStack.id in model.openStacks) model.toggleStack(reorderedStack.id)

        var openSheet by mutableStateOf<String?>(null)
        composeRule.setContent {
            NotesTheme {
                CompositionLocalProvider(LocalModel provides model) {
                    val sheetId = openSheet
                    if (sheetId != null) {
                        EntrySheet(sheetId, dismiss = { openSheet = null })
                    } else {
                        BubbleView(reorderedStack, maxWidth = 360.dp)
                    }
                }
            }
        }

        composeRule.onNodeWithText("Second chapter").assertIsDisplayed()
        composeRule.onNodeWithText("First chapter").assertIsDisplayed()

        val hub = model.cards.first { it.title == "Hub note" }
        openSheet = first.id
        composeRule.waitForIdle()
        composeRule.onNodeWithText("Linked from (1)").assertExists()
        composeRule.onNodeWithText("Hub note").assertExists().performSemanticsAction(SemanticsActions.OnClick)
        NotesUiTestEnv.waitUntilUi(composeRule) { model.openEntry == hub.id }
        assertEquals(hub.id, model.openEntry)
    }

    @Test
    fun draftsIsolateSecretsAndRemindersScheduleAndCancelFutureTodos() {
        val plainDraft = Doc.fromText("Keep me across reload")
        val secretDraft = Doc.fromText("Memory only secret draft")
        Drafts.set("journal", "all", plainDraft, onlyHere = false)
        Drafts.set("journal", "locked", secretDraft, onlyHere = true)
        assertEquals(plainDraft, Drafts.get("journal", "all"))
        assertEquals(secretDraft, Drafts.get("journal", "locked"))

        // Flushing into a fresh Drafts session keeps only non-secret drafts persisted in SharedPreferences.
        Drafts.start(model, model.accountId)
        assertEquals(plainDraft, Drafts.get("journal", "all"))
        assertNull(Drafts.get("journal", "locked"))

        val tomorrow = DateKey.adding(1, DateKey.today())
        Reminders.set(context, on = true, at = "09:00", lead = 15)
        NotesUiTestEnv.awaitMainIdle {
            model.save(
                listOf(Entry(Entry.Kind.todo, title = "Submit forms", content = Doc.empty, tags = emptyList(), due = tomorrow, dueTime = "10:30")),
                SaveOptions(vaultId = "vault-u-demo"),
            )
            model.refresh()
        }

        val todo = model.cards.first { it.title == "Submit forms" }
        val expectedMs = LocalDate.parse(tomorrow).atTime(LocalTime.of(10, 15)).atZone(ZoneId.systemDefault()).toInstant().toEpochMilli()
        assertEquals(expectedMs, Reminders.fireAt(context, todo))

        Reminders.reschedule(context, model.index)
        val alarmShadow = Shadows.shadowOf(context.getSystemService(AlarmManager::class.java))
        val scheduled = alarmShadow.peekNextScheduledAlarm()
        assertNotNull(scheduled)
        assertEquals(expectedMs, scheduled.triggerAtMs)

        NotesUiTestEnv.awaitMainIdle {
            model.signOut()
        }
        NotesUiTestEnv.waitUntil { model.phase == AppModel.Phase.signedOut }
        assertTrue(alarmShadow.scheduledAlarms.isEmpty())
    }
}
