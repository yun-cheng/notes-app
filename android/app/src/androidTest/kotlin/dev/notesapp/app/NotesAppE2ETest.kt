package dev.notesapp.app

import android.content.Context
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performTextInput
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import dev.notesapp.core.Account
import dev.notesapp.core.CardRecord
import dev.notesapp.core.PullResponse
import dev.notesapp.core.SessionInfo
import dev.notesapp.core.StreamFilter
import dev.notesapp.core.SyncEngine
import dev.notesapp.core.Vault
import dev.notesapp.core.VaultPin
import dev.notesapp.core.arr
import dev.notesapp.core.j
import dev.notesapp.core.jobj
import dev.notesapp.core.json
import dev.notesapp.core.obj
import dev.notesapp.core.parseJson
import kotlinx.coroutines.cancel
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import org.junit.After
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import java.io.BufferedInputStream
import java.io.ByteArrayOutputStream
import java.io.InputStream
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.util.concurrent.Executors
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue

/**
 * Instrumented Android E2E smoke tests running on a real Android Runtime with real SQLite + AndroidKeyStore
 * against a loopback HTTP/1.1 test server (`http://127.0.0.1:<port>` permitted by `network_security_config.xml`).
 */
@RunWith(AndroidJUnit4::class)
class NotesAppE2ETest {
    @get:Rule
    val composeRule = createComposeRule()

    private lateinit var context: Context
    private lateinit var server: LoopbackNotesServer
    private val models = mutableListOf<AppModel>()

    @Before
    fun setUp() {
        context = ApplicationProvider.getApplicationContext()
        server = LoopbackNotesServer()
        clearAppState(context, server.account.id)
    }

    @After
    fun tearDown() {
        for (m in models) {
            runCatching { m.setLiveActive(false) }
            runCatching { runBlocking { m.sync?.stop() } }
            m.scope.cancel()
        }
        server.close()
    }

    @Test
    fun composeTodoSyncsViaLoopbackServerAndPersistsAcrossModelRestart() {
        val model1 = startSignedInModel()
        model1.page = Page.Journal(StreamFilter(vaultId = "notes-${server.account.id}"))

        var clearIme: (() -> Unit)? = null
        composeRule.setContent {
            val focus = LocalFocusManager.current
            val kb = LocalSoftwareKeyboardController.current
            clearIme = {
                focus.clearFocus(force = true)
                kb?.hide()
            }
            NotesTheme {
                CompositionLocalProvider(LocalModel provides model1) {
                    Root()
                }
            }
        }

        composeRule.onNode(hasSetTextAction()).performTextInput("[] E2E smoke todo #smoke")
        composeRule.onNodeWithContentDescription("Save").performClick()
        composeRule.runOnUiThread { clearIme?.invoke() }

        composeRule.waitUntil(timeoutMillis = 10_000L) {
            model1.index.todos.any { it.title == "E2E smoke todo" } &&
                runCatching {
                    composeRule.onNodeWithText("E2E smoke todo").performScrollTo().assertIsDisplayed()
                }.isSuccess
        }
        composeRule.onNodeWithText("E2E smoke todo").assertIsDisplayed()

        runBlocking { model1.sync?.sync() }
        assertTrue(server.records.values.any { "E2E smoke todo" in it.payload })

        // Dispose first model (closing sync + scope) without wiping disk, then recreate against same SQLite DB.
        runBlocking { model1.sync?.stop() }
        model1.scope.cancel()
        val model2 = startSignedInModel(preserveDisk = true)
        assertTrue(model2.index.todos.any { it.title == "E2E smoke todo" })
    }

    @Test
    fun lockedSpaceEnforcesPinOnRealDeviceRuntimeBeforeShowingSecretNote() {
        val lockedVault = Vault(
            id = "v-e2e-locked",
            name = "Field Safe",
            owner_id = server.account.id,
            lock = "pin",
            pin = VaultPin.hash("1357"),
            created_at = 2_000L,
        )
        server.vaults.add(lockedVault)
        server.seq = 1L
        server.records["e2e-secret-1"] = CardRecord(
            id = "e2e-secret-1",
            vault_id = lockedVault.id,
            updated_at = 2_500L,
            deleted = false,
            seq = 1L,
            payload = """{"type":"note","title":"Hardware keystore secret","tags":[],"content":{"type":"doc"}}""",
        )

        val model = startSignedInModel()
        model.page = Page.Journal(StreamFilter(vaultId = lockedVault.id))

        var clearIme: (() -> Unit)? = null
        composeRule.setContent {
            val focus = LocalFocusManager.current
            val kb = LocalSoftwareKeyboardController.current
            clearIme = {
                focus.clearFocus(force = true)
                kb?.hide()
            }
            NotesTheme {
                CompositionLocalProvider(LocalModel provides model) {
                    Root()
                }
            }
        }

        // The quiet unlock composer hides both the secret note and any "locked" banner until the PIN is entered.
        composeRule.onNodeWithText("Field Safe is locked. Type its PIN below to open it.").assertDoesNotExist()
        composeRule.onNodeWithText("PIN").assertIsDisplayed()
        composeRule.onNodeWithContentDescription("Unlock").assertDoesNotExist()
        composeRule.onNodeWithText("Hardware keystore secret").assertDoesNotExist()

        composeRule.onNode(hasSetTextAction()).performTextInput("0000")
        composeRule.onNodeWithContentDescription("Unlock").performClick()
        composeRule.waitUntil(timeoutMillis = 10_000L) { model.pinFailures == 1 }
        assertTrue(lockedVault.id in model.lockedVaults)
        composeRule.onNodeWithText("Hardware keystore secret").assertDoesNotExist()

        composeRule.onNode(hasSetTextAction()).performTextInput("1357")
        composeRule.onNodeWithContentDescription("Unlock").performClick()
        composeRule.waitUntil(timeoutMillis = 10_000L) {
            lockedVault.id !in model.lockedVaults &&
                model.pinFailures == 0 &&
                model.index.live.any { it.title == "Hardware keystore secret" } &&
                composeRule.onAllNodesWithText("Hardware keystore secret").fetchSemanticsNodes().isNotEmpty()
        }
        composeRule.runOnIdle { clearIme?.invoke() }
        composeRule.waitForIdle()
        assertEquals(0, model.pinFailures)
        composeRule.onNodeWithText("Hardware keystore secret").performScrollTo().assertIsDisplayed()
    }

    private fun startSignedInModel(preserveDisk: Boolean = false): AppModel {
        if (!preserveDisk) clearAppState(context, server.account.id)
        Settings.init(context)
        Drafts.init(context)
        PlaceNames.init(context)
        Attachments.init(context)
        PhotoPeopleStore.init(context)
        TelegramLiveService.init(context)
        LinkPreviews.init(context)

        val model = AppModel(context, server.baseUrl)
        models.add(model)
        model.setLiveActive(false)
        composeRule.waitUntil(timeoutMillis = 10_000L) { model.phase != AppModel.Phase.loading }
        if (!preserveDisk) {
            model.signedIn(SessionInfo(user = server.account, vaults = server.vaults.toList()), token = "e2e-token")
        }
        composeRule.waitUntil(timeoutMillis = 10_000L) {
            model.loaded && model.syncStatus.state != SyncEngine.State.syncing
        }
        return model
    }

    private fun clearAppState(context: Context, accountId: String) {
        context.getSharedPreferences("settings", Context.MODE_PRIVATE).edit().clear().commit()
        context.getSharedPreferences("session", Context.MODE_PRIVATE).edit().clear().commit()
        context.getSharedPreferences("drafts", Context.MODE_PRIVATE).edit().clear().commit()
        context.deleteDatabase("notes-$accountId.sqlite")
    }

    private class LoopbackNotesServer : AutoCloseable {
        private val serverSocket = ServerSocket(0, 50, InetAddress.getByName("127.0.0.1"))
        private val pool = Executors.newCachedThreadPool()
        @Volatile private var closed = false
        val baseUrl: String get() = "http://127.0.0.1:${serverSocket.localPort}"

        val account = Account(id = "u-e2e", email = "e2e@example.com", name = "E2E User")
        val vaults = mutableListOf(
            Vault(id = "notes-u-e2e", name = "Quick notes", owner_id = "u-e2e", created_at = 1_000L),
            Vault(id = "vault-u-e2e", name = "Personal", owner_id = "u-e2e", created_at = 1_000L),
        )
        val records = linkedMapOf<String, CardRecord>()
        var seq = 0L

        private val acceptThread = Thread {
            while (!closed) {
                val sock = runCatching { serverSocket.accept() }.getOrNull() ?: break
                if (closed) {
                    runCatching { sock.close() }
                    break
                }
                runCatching { pool.submit { handleSocket(sock) } }.onFailure { runCatching { sock.close() } }
            }
        }.apply { isDaemon = true; start() }

        private fun handleSocket(sock: Socket) {
            sock.use { s ->
                val inp = BufferedInputStream(s.getInputStream())
                val out = s.getOutputStream()
                val reqLine = readLineAscii(inp) ?: return
                val parts = reqLine.split(' ')
                if (parts.size < 2) return
                val method = parts[0]
                val target = parts[1]
                var contentLength = 0
                while (true) {
                    val h = readLineAscii(inp) ?: break
                    if (h.isEmpty()) break
                    if (h.startsWith("Content-Length:", ignoreCase = true)) {
                        contentLength = h.substringAfter(':').trim().toIntOrNull() ?: 0
                    }
                }
                val bodyBytes = ByteArray(contentLength)
                var off = 0
                while (off < contentLength) {
                    val n = inp.read(bodyBytes, off, contentLength - off)
                    if (n <= 0) break
                    off += n
                }
                val (status, type, resp) = route(method, target, bodyBytes.decodeToString())
                val payload = resp.toByteArray(Charsets.UTF_8)
                val header = "HTTP/1.1 $status OK\r\nContent-Type: $type\r\nContent-Length: ${payload.size}\r\nConnection: close\r\n\r\n"
                out.write(header.toByteArray(Charsets.US_ASCII))
                out.write(payload)
                out.flush()
            }
        }

        private fun readLineAscii(inp: InputStream): String? {
            val buf = ByteArrayOutputStream()
            while (true) {
                val b = inp.read()
                if (b == -1) return if (buf.size() == 0) null else buf.toString("US-ASCII")
                if (b == '\n'.code) {
                    val bytes = buf.toByteArray()
                    val len = if (bytes.isNotEmpty() && bytes[bytes.size - 1] == '\r'.code.toByte()) bytes.size - 1 else bytes.size
                    return String(bytes, 0, len, Charsets.US_ASCII)
                }
                buf.write(b)
            }
        }

        private fun route(method: String, target: String, body: String): Triple<Int, String, String> = synchronized(this) {
            val purePath = target.substringBefore('?')
            val query = target.substringAfter('?', "")
            return when {
                purePath == "/api/me" -> Triple(200, "application/json", json.encodeToString(SessionInfo.serializer(), SessionInfo(account, vaults.toList())))
                purePath == "/api/shared" -> Triple(200, "application/json", """{"cards":[],"vault_shares":[]}""")
                purePath == "/api/sync/pull" -> {
                    val since = query.substringAfter("since=", "").substringBefore('&').toLongOrNull() ?: 0L
                    val pulled = records.values.filter { it.seq > since }
                    Triple(200, "application/json", json.encodeToString(PullResponse.serializer(), PullResponse(pulled, emptyList(), seq, false)))
                }
                purePath == "/api/sync/push" && method == "POST" -> {
                    val pushed = parseJson(body).obj?.get("records")?.arr.orEmpty()
                    val results = mutableListOf<JsonElement>()
                    for (el in pushed) {
                        val rec = runCatching { json.decodeFromJsonElement(CardRecord.serializer(), el) }.getOrNull() ?: continue
                        seq++
                        records[rec.id] = rec.copy(seq = seq)
                        results.add(jobj("id" to j(rec.id), "status" to j("ok"), "seq" to j(seq)))
                    }
                    Triple(200, "application/json", jobj("results" to JsonArray(results)).toString())
                }
                purePath == "/api/sync/events" -> Triple(200, "text/event-stream", ": ok\n\n")
                purePath == "/api/drafts" -> Triple(200, "application/json", """{"drafts":[],"at":1}""")
                purePath == "/api/versions" -> Triple(200, "application/json", """{"versions":[],"total":0}""")
                purePath == "/api/ai/apps" -> Triple(200, "application/json", """{"apps":[],"default_access":"off","settings":false}""")
                purePath == "/api/config" -> Triple(200, "application/json", """{"googleClientId":""}""")
                else -> Triple(200, "application/json", "{}")
            }
        }

        override fun close() {
            closed = true
            runCatching { serverSocket.close() }
            acceptThread.interrupt()
            pool.shutdownNow()
        }
    }
}
