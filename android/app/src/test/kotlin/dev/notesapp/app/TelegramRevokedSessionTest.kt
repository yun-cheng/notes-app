package dev.notesapp.app

import android.content.Context
import androidx.test.core.app.ApplicationProvider
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch
import org.junit.Assert.assertFalse
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], application = android.app.Application::class)
class TelegramRevokedSessionTest {
    private fun showConnecting(on: Boolean) {
        TelegramLiveService::class.java.getDeclaredMethod("setConnecting", Boolean::class.java).apply { isAccessible = true }.invoke(TelegramLiveService, on)
        TelegramLiveService::class.java.getDeclaredMethod("setProblem", String::class.java).apply { isAccessible = true }.invoke(TelegramLiveService, null)
    }

    @Test
    fun aSignInEndedWhileConnectingAsksToConnectAgain() {
        val server = FakeNotesHttpServer()
        val model = NotesUiTestEnv.createModel(ApplicationProvider.getApplicationContext<Context>(), server)
        try {
            showConnecting(true)
            val connecting = TelegramLiveService::class.java.getDeclaredField("connectJob").apply { isAccessible = true }
            // Telegram's answer comes in the job that connects, which forgetting the sign-in stops too.
            lateinit var job: Job
            job = model.scope.launch(start = kotlinx.coroutines.CoroutineStart.LAZY) {
                connecting.set(TelegramLiveService, job)
                TelegramLiveService.handleRevokedSession(model, null)
            }
            job.start()

            NotesUiTestEnv.waitUntil { TelegramLiveService.problem == "Telegram sign-in ended elsewhere. Connect Telegram again." }
            assertFalse(TelegramLiveService.connecting)
        } finally {
            showConnecting(false)
            NotesUiTestEnv.tearDown(model, server)
        }
    }
}
