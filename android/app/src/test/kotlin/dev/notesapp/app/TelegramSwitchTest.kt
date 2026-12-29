package dev.notesapp.app

import android.content.Context
import androidx.test.core.app.ApplicationProvider
import dev.notesapp.core.FeatureFlags
import java.util.concurrent.atomic.AtomicReference
import kotlinx.coroutines.launch
import org.junit.Assert.assertEquals
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], application = android.app.Application::class)
class TelegramSwitchTest {
    @Test
    fun switchingTelegramOffReachesAnAppAlreadyOpen() {
        val server = FakeNotesHttpServer()
        val model = NotesUiTestEnv.createModel(ApplicationProvider.getApplicationContext<Context>(), server)
        fun switch(on: Boolean) {
            server.features = server.features.copy(resolved = server.features.resolved + (FeatureFlags.TELEGRAM_SYNC to on))
        }
        fun allowed(): Boolean? {
            val answer = AtomicReference<Boolean?>()
            model.scope.launch { answer.set(model.stillAllowed(FeatureFlags.TELEGRAM_SYNC)) }
            NotesUiTestEnv.waitUntil { answer.get() != null }
            return answer.get()
        }
        try {
            switch(false)
            assertEquals(false, allowed())
            // Its answer is kept for a few minutes rather than asked for before each message.
            switch(true)
            assertEquals(false, allowed())
        } finally {
            NotesUiTestEnv.tearDown(model, server)
        }
    }
}
