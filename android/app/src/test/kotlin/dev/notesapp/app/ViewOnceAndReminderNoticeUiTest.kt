package dev.notesapp.app

import android.content.Context
import android.graphics.Bitmap
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.unit.dp
import androidx.test.core.app.ApplicationProvider
import dev.notesapp.core.Doc
import dev.notesapp.core.Vault
import dev.notesapp.core.j
import dev.notesapp.core.jarr
import dev.notesapp.core.jobj
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows
import org.robolectric.annotation.Config
import java.io.ByteArrayOutputStream

/** What a person could lose without being told: a view-once photo that didn't load, and a reminder nothing would show. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], application = android.app.Application::class, qualifiers = "w412dp-h915dp-xhdpi")
class ViewOnceAndReminderNoticeUiTest {
    @get:Rule
    val composeRule = createComposeRule()

    private lateinit var server: FakeNotesHttpServer
    private lateinit var model: AppModel
    private val context: Context get() = ApplicationProvider.getApplicationContext()

    @Before
    fun setUp() {
        server = FakeNotesHttpServer()
    }

    @After
    fun tearDown() {
        Reminders.set(context, on = false)
        NotesUiTestEnv.tearDown(model, server)
    }

    private fun shown(text: String) = composeRule.onAllNodesWithText(text).fetchSemanticsNodes().isNotEmpty()

    /** A view-once photo in a space with [members], from [author]. */
    private fun open(members: Int, author: String) {
        server.vaults.add(Vault(id = "v-once", name = "Trip", owner_id = "u-demo", created_at = 2_000L, members = members))
        server.putRecord(
            "c-once", "v-once",
            jobj(
                "type" to j("note"), "title" to j(""), "createdAt" to j(System.currentTimeMillis()), "tags" to jarr(emptyList()),
                "viewOnce" to j(true), "author" to jobj("id" to j(author), "name" to j("Sam")),
                "content" to jobj("type" to j("doc"), "content" to jarr(listOf(Doc.photoNode("once-photo", 40.0, 30.0)))),
            ).toString(),
        )
        model = NotesUiTestEnv.createModel(context, server)
        NotesUiTestEnv.waitUntil { model.card("c-once") != null }
        composeRule.setContent {
            NotesTheme {
                CompositionLocalProvider(LocalModel provides model) {
                    ViewOnceBubbleView(model.card("c-once")!!, 320.dp, mine = false, picked = false, picking = false, highlighted = false, onPick = {})
                }
            }
        }
    }

    @Test
    fun aPhotoThatDoesNotLoadIsStillThereToOpen() {
        open(members = 2, author = "u-sam")
        composeRule.onNodeWithText("Tap to view once").performClick()
        NotesUiTestEnv.waitUntilUi(composeRule) { model.toast?.message == "Couldn’t load media. Check your connection and try again." }
        assertFalse(ViewOnceState.isViewedByMe("c-once"))
        assertTrue(shown("Tap to view once"))

        val png = ByteArrayOutputStream().also { Bitmap.createBitmap(40, 30, Bitmap.Config.ARGB_8888).compress(Bitmap.CompressFormat.PNG, 100, it) }
        server.attachments["once-photo"] = png.toByteArray()
        composeRule.onNodeWithText("Tap to view once").performClick()
        NotesUiTestEnv.waitUntilUi(composeRule) { ViewOnceState.isViewedByMe("c-once") }
        NotesUiTestEnv.waitUntilUi(composeRule) { shown("Opened") }
    }

    @Test
    fun onesOwnCanBeOpenedOnlyWithNoOneElseInTheSpace() {
        open(members = 1, author = "u-demo")
        assertTrue(shown("Tap to view once"))
    }

    @Test
    fun onesOwnToOthersIsOnlySent() {
        open(members = 2, author = "u-demo")
        assertTrue(shown("Sent · View once"))
    }

    @Test
    fun settingAReminderSaysWhenThisDeviceWouldNotShowIt() {
        model = NotesUiTestEnv.createModel(context, server)
        Reminders.set(context, on = false)
        Reminders.saySet("Reminder set · 9:00", model)
        assertEquals("Reminder set · 9:00. Notifications are off on this device.", model.toast?.message)
        model.toast?.action?.second?.invoke()
        assertEquals(Page.Settings, model.page)
        assertEquals(SettingsRoute.Notifications, model.settingsRoute)

        // On in the app but refused by the system still wouldn't show.
        Reminders.set(context, on = true)
        val notifications = Shadows.shadowOf(context.getSystemService(android.app.NotificationManager::class.java))
        notifications.setNotificationsEnabled(false)
        Reminders.saySet("Reminder set · 9:00", model)
        assertEquals("Turn on", model.toast?.action?.first)

        notifications.setNotificationsEnabled(true)
        Reminders.saySet("Reminder set · 9:00", model)
        assertEquals("Reminder set · 9:00", model.toast?.message)
        assertNull(model.toast?.action)
    }
}
