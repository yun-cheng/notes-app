package dev.notesapp.app

import android.app.Application
import android.content.Context
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.test.core.app.ApplicationProvider
import dev.notesapp.core.Card
import dev.notesapp.core.Doc
import dev.notesapp.core.SavedTranslation
import dev.notesapp.core.SentTranslation
import dev.notesapp.core.StreamFilter
import dev.notesapp.core.SyncedTranslation
import dev.notesapp.core.TelegramToText
import dev.notesapp.core.TranslateDisplayMode
import dev.notesapp.core.TranslationCore
import dev.notesapp.core.TranslationEngine
import dev.notesapp.core.Vault
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import org.junit.After
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import kotlin.test.assertEquals
import kotlin.test.assertTrue

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], application = Application::class)
class SpaceTranslateUiTest {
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
    fun spaceTranslateBarShowsSkipListWithTraditionalChineseAndDailyUsage() {
        val vaultId = "notes-u-demo"
        val vault = model.vault(vaultId)!!
        Translations.updateSpaceConfig(vaultId) { it.copy(enabled = true, to = "zh-Hant", mode = TranslateDisplayMode.bilingual) }

        composeRule.setContent {
            NotesTheme {
                CompositionLocalProvider(LocalModel provides model) {
                    SpaceTranslateBar(vault = vault, cards = emptyList())
                }
            }
        }

        composeRule.onNodeWithText("Bilingual").assertIsDisplayed()
        composeRule.onNodeWithText("Translated").assertIsDisplayed()

        // Open More dialog and expand "Do not auto-translate".
        composeRule.onNodeWithContentDescription("More translation options").performClick()
        composeRule.waitForIdle()
        composeRule.onNodeWithText("Translate all messages").assertIsDisplayed()
        composeRule.onNodeWithText("Translate on send").assertIsDisplayed()
        composeRule.onNodeWithText("Do not auto-translate").performClick()
        composeRule.waitForIdle()

        // Traditional Chinese (繁體中文) is always present in "Do not auto-translate" even when it is the space target
        // (so it appears both in the top bar target picker and in the skip list, marked with a "Target" badge).
        composeRule.onAllNodesWithText(TranslationCore.languageOptionLabel("zh-Hant")).assertCountEquals(2)
        composeRule.onNodeWithText("Target").performScrollTo().assertIsDisplayed()
        NotesUiTestEnv.waitUntilUi(composeRule) { Translations.usage != null }
        composeRule.onNodeWithText("Daily server limit").performScrollTo().assertIsDisplayed()
        composeRule.onNodeWithText("12 / 200").performScrollTo().assertIsDisplayed()
    }

    @Test
    fun cloudTranslateOffSpaceShowsOnDeviceOnlyNoticeInsteadOfServerLimit() {
        val vault = Vault(id = "v-local", name = "Local only", owner_id = server.account.id, cloud_translate = false)
        Translations.updateSpaceConfig(vault.id) { it.copy(enabled = true, to = "en", mode = TranslateDisplayMode.bilingual) }

        composeRule.setContent {
            NotesTheme {
                CompositionLocalProvider(LocalModel provides model) {
                    SpaceTranslateBar(vault = vault, cards = emptyList())
                }
            }
        }

        composeRule.onNodeWithContentDescription("More translation options").performClick()
        composeRule.waitForIdle()
        composeRule.onNodeWithText("Android (on-device) only").assertIsDisplayed()
    }

    @Test
    fun translateIconMarkPopoverDisplaysEngineAndActions() {
        val card = Card(
            id = "c-tr-1",
            vaultId = "notes-u-demo",
            updatedAt = 1000L,
            deleted = false,
            seq = 1L,
            payload = buildJsonObject {
                put("type", JsonPrimitive("note"))
                put("title", JsonPrimitive(""))
                put("content", Doc.fromText("おはようございます"))
                put("createdAt", JsonPrimitive(1000L))
            },
        )
        val saved = SavedTranslation(
            cardId = card.id,
            source = "\nおはようございます",
            pieces = listOf("", "Good morning"),
            from = "ja",
            to = "en",
            shown = true,
            auto = true,
            via = TranslationEngine.server,
        )
        val resolved = TranslationCore.resolveBubbleTranslation(
            sentTranslation = null,
            pieces = listOf("", "おはようございます"),
            translation = saved,
            autoOn = true,
            targetTo = "en",
            mode = TranslateDisplayMode.bilingual,
            skipLangs = emptyList(),
            mine = false,
        )

        composeRule.setContent {
            NotesTheme {
                CompositionLocalProvider(LocalModel provides model) {
                    TranslateIconMark(
                        card = card,
                        resolved = resolved,
                        working = false,
                        autoOn = true,
                        onToggle = {},
                        onSavePage = {},
                        onTranslateSpace = null,
                    )
                }
            }
        }

        composeRule.onNodeWithContentDescription("Translated from Japanese · Gemma 4").performClick()
        composeRule.waitForIdle()
        composeRule.onNodeWithText("From Japanese → English").assertIsDisplayed()
        composeRule.onNodeWithText("Translated by Gemma 4").assertIsDisplayed()
        composeRule.onNodeWithText("Show original").assertIsDisplayed()
    }

    @Test
    fun telegramToTextEmitsBilingualQuoteForSentTranslation() {
        val sent = SentTranslation(
            from = "en",
            to = "ja",
            pieces = listOf("", "おはようございます"),
            source = "\nGood morning",
            via = TranslationEngine.server,
        )
        val card = Card(
            id = "c-tg-1",
            vaultId = "notes-u-demo",
            updatedAt = 1000L,
            deleted = false,
            seq = 1L,
            payload = buildJsonObject {
                put("type", JsonPrimitive("note"))
                put("title", JsonPrimitive(""))
                put("content", Doc.fromText("Good morning"))
                put("createdAt", JsonPrimitive(1000L))
            },
        ).withSentTranslation(sent)

        val tg = TelegramToText.fromCard(card)
        assertEquals("おはようございます\nGood morning", tg.text)
        assertTrue(tg.entities.any { it.type == "messageEntityBlockquote" && it.offset == "おはようございます\n".length && it.length == "Good morning".length })
    }

    @Test
    fun hydrateSyncedKeepsActiveSpaceTargetAndPurgeDropsCloudOffServerRows() {
        val vaultId = "notes-u-demo"
        Translations.updateSpaceConfig(vaultId) { it.copy(enabled = true, to = "zh-Hant") }

        // First hydrate our space's target language (zh-Hant).
        Translations.hydrateSynced(
            listOf(SyncedTranslation("c-shared", "\nHello", "en", "zh-Hant", listOf("", "你好"), 100L)),
            vaultOf = { vaultId },
        )
        assertEquals("zh-Hant", Translations.savedOf("c-shared")?.to)

        // Another shared-space member's Japanese D1 row must NOT overwrite our active zh-Hant translation.
        Translations.hydrateSynced(
            listOf(SyncedTranslation("c-shared", "\nHello", "en", "ja", listOf("", "こんにちは"), 200L)),
            vaultOf = { vaultId },
        )
        assertEquals("zh-Hant", Translations.savedOf("c-shared")?.to)

        // Seed an on-device translation in the same space, then turn cloud_translate off.
        Translations.seedLocal("c-dev", "\nHi", listOf("", "嗨"), "en", "zh-Hant", via = TranslationEngine.device, keep = true)
        val cloudOffVault = Vault(id = vaultId, name = "Demo", owner_id = server.account.id, cloud_translate = false)
        Translations.purgeDisallowedVaults(listOf(cloudOffVault)) { vaultId }

        assertEquals(null, Translations.savedOf("c-shared"))
        assertEquals(TranslationEngine.device, Translations.savedOf("c-dev")?.via)
    }
}
