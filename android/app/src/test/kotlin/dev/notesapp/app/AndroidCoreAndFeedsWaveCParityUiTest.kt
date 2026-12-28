package dev.notesapp.app

import android.app.AlarmManager
import android.app.NotificationManager
import android.content.Context
import android.content.Intent
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performTextInput
import androidx.test.core.app.ApplicationProvider
import dev.notesapp.core.Card
import dev.notesapp.core.CardFeedSource
import dev.notesapp.core.Doc
import dev.notesapp.core.EntryReminderItem
import dev.notesapp.core.FaceBox
import dev.notesapp.core.FeedCardAi
import dev.notesapp.core.FeedFetchLogEntry
import dev.notesapp.core.FeedTasteProfile
import dev.notesapp.core.NewDetectedFace
import dev.notesapp.core.PeopleData
import dev.notesapp.core.PhotoPeople
import dev.notesapp.core.SpaceFeedSettings
import dev.notesapp.core.Vault
import dev.notesapp.core.VaultChatSettings
import dev.notesapp.core.VaultCrypto
import dev.notesapp.core.arr
import dev.notesapp.core.get
import dev.notesapp.core.j
import dev.notesapp.core.jarr
import dev.notesapp.core.jobj
import dev.notesapp.core.json
import dev.notesapp.core.str
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.JsonElement
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows
import org.robolectric.annotation.Config
import java.security.SecureRandom

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class AndroidCoreAndFeedsWaveCParityUiTest {
    @get:Rule
    val composeRule = createComposeRule()

    private lateinit var context: Context
    private lateinit var server: FakeNotesHttpServer
    private var model: AppModel? = null

    @Before
    fun setUp() {
        TestKeyStoreProvider.ensureInstalled()
        context = ApplicationProvider.getApplicationContext()
        FeedInteractionsStore.init(context)
        PhotoPeopleStore.init(context)
        server = FakeNotesHttpServer()
    }

    @After
    fun tearDown() {
        PhotoPeopleStore.detach()
        FeedInteractionsStore.clear(forgetDisk = true)
        FeedSignalCollector.reset()
        Reminders.cancelAll(context)
        val m = model
        if (m != null) NotesUiTestEnv.tearDown(m, server) else server.close()
    }

    @Test
    fun swrBackgroundHydrationFreezesForYouRankingSnapshotAndSpaceSummaryLangInvalidatesIsolatedSpace() {
        val vEn = Vault(
            id = "v-en",
            name = "English Feeds",
            owner_id = "u-demo",
            created_at = 2_000L,
            chat = VaultChatSettings(feed = SpaceFeedSettings(enabled = true, summaryLang = "en")),
        )
        val vJa = Vault(
            id = "v-ja",
            name = "Japanese Feeds",
            owner_id = "u-demo",
            created_at = 2_001L,
            chat = VaultChatSettings(feed = SpaceFeedSettings(enabled = true, summaryLang = "ja")),
        )
        server.vaults.addAll(listOf(vEn, vJa))
        server.feedCardAiByCard["c-en"] = FeedCardAi(cardId = "c-en", vaultId = vEn.id, lang = "en", summary = "English TL;DR")
        server.feedCardAiByCard["c-ja"] = FeedCardAi(cardId = "c-ja", vaultId = vJa.id, lang = "ja", summary = "日本語の要約")
        server.feedTasteProfile = FeedTasteProfile(lang = "en", interestPrompt = "initial")

        val m = NotesUiTestEnv.createModel(context, server)
        model = m
        var clock = 1_000_000L
        FeedInteractionsStore.nowMsProvider = { clock }
        try {
            runBlocking {
                FeedInteractionsStore.ensureHydrated(
                    accountId = m.accountId,
                    api = m.api,
                    vaultId = vEn.id,
                    spaceSummaryLang = "en",
                    isVaultAllowed = { true },
                )
                FeedInteractionsStore.ensureHydrated(
                    accountId = m.accountId,
                    api = m.api,
                    vaultId = vJa.id,
                    spaceSummaryLang = "ja",
                    isVaultAllowed = { true },
                )
            }
            val initialSnap = FeedInteractionsStore.rankingSnapshotOf(m.accountId, vEn.id)
            val revBeforeSwr = FeedInteractionsStore.explicitProfileVersion
            assertEquals("initial", initialSnap.profile.interestPrompt)

            // Past 30s TTL: background SWR revalidation updates live profile & AI enrichments WITHOUT shifting the frozen rankingSnapshot!
            clock += FeedInteractionsStore.FEED_DIGEST_FRESH_MS + 5_000L
            server.feedTasteProfile = FeedTasteProfile(lang = "en", interestPrompt = "updated-remotely")
            runBlocking {
                FeedInteractionsStore.ensureHydrated(
                    accountId = m.accountId,
                    api = m.api,
                    vaultId = vEn.id,
                    spaceSummaryLang = "en",
                    force = false,
                    isVaultAllowed = { true },
                )
            }
            assertEquals("updated-remotely", FeedInteractionsStore.profileOf(m.accountId).interestPrompt)
            assertEquals("initial", FeedInteractionsStore.rankingSnapshotOf(m.accountId, vEn.id).profile.interestPrompt)
            assertEquals(revBeforeSwr, FeedInteractionsStore.explicitProfileVersion)

            // Invalidating vEn's spaceSummaryLang drops ONLY vEn's summary, keeping vJa's intact!
            FeedInteractionsStore.invalidateSpaceSummaryLang(m.accountId, vEn.id, "zh-Hant")
            assertNull(FeedInteractionsStore.cardAiOf(m.accountId, "c-en"))
            assertNotNull(FeedInteractionsStore.cardAiOf(m.accountId, "c-ja"))
        } finally {
            FeedInteractionsStore.nowMsProvider = { System.currentTimeMillis() }
        }
    }

    @Test
    fun feedSignalCollectorDeduplicatesSuppressesSkipOnEngageAndBatchesToServer() {
        val feedVault = Vault(
            id = "v-sig",
            name = "Signal Feeds",
            owner_id = "u-demo",
            created_at = 2_000L,
            chat = VaultChatSettings(feed = SpaceFeedSettings(enabled = true)),
        )
        server.vaults.add(feedVault)
        val payload = jobj(
            "type" to j("note"),
            "title" to j("Post 1"),
            "createdAt" to j(System.currentTimeMillis()),
            "tags" to jarr(emptyList()),
            "content" to Doc.fromText("Hello"),
            "feed" to CardFeedSource(platform = "rss", url = "https://example.com/1").json,
        ).toString()
        server.putRecord("c-sig-1", feedVault.id, payload)
        val m = NotesUiTestEnv.createModel(context, server)
        model = m
        NotesUiTestEnv.waitUntil { m.card("c-sig-1") != null }
        val card = m.card("c-sig-1")!!

        // Queue skip, then expand_summary -> skip must be stripped and only expand_summary flushed!
        FeedSignalCollector.track(m.accountId, card, feedVault, false, "skip", m.api, m.scope)
        assertEquals(1, FeedSignalCollector.pendingCount(m.accountId))
        FeedSignalCollector.track(m.accountId, card, feedVault, false, "expand_summary", m.api, m.scope)
        assertEquals(1, FeedSignalCollector.pendingCount(m.accountId))
        assertTrue(FeedSignalCollector.isEngaged(m.accountId, card.id))

        runBlocking { FeedSignalCollector.flushNow(m.accountId, m.api) }
        assertEquals(1, server.feedbackBatchRequests.size)
        val events = server.feedbackBatchRequests.first()["events"]?.arr.orEmpty()
        assertEquals(1, events.size)
        assertEquals("expand_summary", events[0].let { it as? kotlinx.serialization.json.JsonObject }?.get("signal")?.str)
    }

    @Test
    fun feedPostDetailStickyHeaderExposesSummarizeRefetchAndOriginal() {
        val feedVault = Vault(
            id = "v-ptt",
            name = "PTT Tech",
            owner_id = "u-demo",
            created_at = 2_000L,
            role = "owner",
            chat = VaultChatSettings(feed = SpaceFeedSettings(enabled = true)),
        )
        server.vaults.add(feedVault)
        val payload = jobj(
            "type" to j("note"),
            "title" to j("[情報] 新版架構發布"),
            "createdAt" to j(System.currentTimeMillis() - 60_000L),
            "tags" to jarr(emptyList()),
            "content" to Doc.fromText("內文超過一百二十字的測試文章內容。"),
            "feed" to CardFeedSource(
                platform = "ptt",
                source = "Soft_Job",
                author = "tester",
                url = "https://www.ptt.cc/bbs/Soft_Job/M.1735000000.A.001.html",
            ).json,
        ).toString()
        server.putRecord("c-ptt-1", feedVault.id, payload)
        val m = NotesUiTestEnv.createModel(context, server)
        model = m
        NotesUiTestEnv.waitUntil { m.card("c-ptt-1") != null }

        composeRule.setContent {
            NotesTheme(syncActivityBars = false) {
                CompositionLocalProvider(LocalModel provides m) {
                    FeedPostDetailPage(cardId = "c-ptt-1", back = {})
                }
            }
        }
        composeRule.waitForIdle()

        composeRule.onNodeWithContentDescription("Summarize").assertIsDisplayed()
        composeRule.onNodeWithContentDescription("Refetch").assertIsDisplayed()
        composeRule.onNodeWithContentDescription("Open original").assertIsDisplayed()

        composeRule.onNodeWithContentDescription("Refetch").performClick()
        NotesUiTestEnv.waitUntil { server.refetchCardRequests.isNotEmpty() }
        assertEquals("v-ptt", server.refetchCardRequests.first().first)
        assertEquals("c-ptt-1", server.refetchCardRequests.first().second["cardId"].str)
    }

    @Test
    fun newsroomSheetLoadsBriefingAndAnswersAskMyFeed() {
        val feedVault = Vault(
            id = "v-news",
            name = "AI News",
            owner_id = "u-demo",
            created_at = 2_000L,
            chat = VaultChatSettings(feed = SpaceFeedSettings(enabled = true)),
        )
        server.vaults.add(feedVault)
        val payload = jobj(
            "type" to j("note"),
            "title" to j("Quantization breakthroughs"),
            "createdAt" to j(System.currentTimeMillis() - 30_000L),
            "tags" to jarr(emptyList()),
            "content" to Doc.fromText("Detailed benchmark analysis."),
            "feed" to CardFeedSource(platform = "rss", author = "Bob", url = "https://example.com/q").json,
        ).toString()
        server.putRecord("c-news-1", feedVault.id, payload)
        val m = NotesUiTestEnv.createModel(context, server)
        model = m
        NotesUiTestEnv.waitUntil { m.card("c-news-1") != null }
        val card = m.card("c-news-1")!!

        composeRule.setContent {
            NotesTheme(syncActivityBars = false) {
                CompositionLocalProvider(LocalModel provides m) {
                    FeedNewsroomSheet(
                        vault = feedVault,
                        cards = listOf(card),
                        onDismiss = {},
                        onOpenCard = {},
                        onFilterLabel = {},
                    )
                }
            }
        }
        fun waitForText(text: String) = composeRule.waitUntil(10_000) {
            composeRule.onAllNodesWithText(text, substring = true).fetchSemanticsNodes().isNotEmpty()
        }
        waitForText("Weekly AI Engineering Roundup")
        assertEquals(1, server.briefingRequests.size)
        composeRule.onNodeWithText("Weekly AI Engineering Roundup").performScrollTo().assertIsDisplayed()
        composeRule.onNodeWithText("Fast on-device inference").performScrollTo().assertIsDisplayed()

        // Submit Ask My Feed question
        composeRule.onNodeWithContentDescription("Ask My Feed question").performScrollTo().performTextInput("What happened with quantization?")
        composeRule.onNodeWithText("Ask").performScrollTo().performClick()
        waitForText("Answer for: What happened with quantization?")
        assertEquals(1, server.askFeedRequests.size)
        composeRule.onNodeWithText("Answer for: What happened with quantization?", substring = true).performScrollTo().assertIsDisplayed()
    }

    @Test
    fun feedFetchLogsSectionLoadsAndClearsLogs() {
        val feedVault = Vault(
            id = "v-logs",
            name = "Tech Feeds",
            owner_id = "u-demo",
            created_at = 2_000L,
            role = "owner",
            chat = VaultChatSettings(feed = SpaceFeedSettings(enabled = true)),
        )
        server.vaults.add(feedVault)
        server.feedLogsByVault[feedVault.id] = mutableListOf(
            FeedFetchLogEntry(
                id = "log-1",
                at = System.currentTimeMillis() - 10_000L,
                kind = "board",
                platform = "ptt",
                target = "Soft_Job",
                source = "server",
                status = "ok",
                imported = 5,
            ),
            FeedFetchLogEntry(
                id = "log-2",
                at = System.currentTimeMillis() - 5_000L,
                kind = "post",
                platform = "rss",
                target = "Eng Blog",
                source = "refetch",
                status = "rate_limited",
                message = "HTTP 429 from upstream",
            ),
        )
        val m = NotesUiTestEnv.createModel(context, server)
        model = m

        composeRule.setContent {
            NotesTheme(syncActivityBars = false) {
                CompositionLocalProvider(LocalModel provides m) {
                    FeedFetchLogsSection(vault = feedVault)
                }
            }
        }
        NotesUiTestEnv.waitUntil { server.requests.any { it.second.contains("/feeds/logs") } }
        composeRule.waitForIdle()
        composeRule.onNodeWithText("Soft_Job").assertIsDisplayed()
        composeRule.onNodeWithText("Eng Blog").assertIsDisplayed()
        composeRule.onNodeWithText("Rate limited").assertIsDisplayed()

        composeRule.onNodeWithText("Clear").performClick()
        NotesUiTestEnv.waitUntil { server.requests.any { it.first == "DELETE" && it.second.contains("/feeds/logs") } }
        composeRule.waitForIdle()
        composeRule.onNodeWithText("No fetch activity recorded yet", substring = true).assertIsDisplayed()
    }

    @Test
    fun photoPeopleSealsEncryptedVaultFacesSeparatelyEvictsOnLockAndPreservesUnreadableBin() {
        val openVault = Vault(id = "v-open", name = "Open", owner_id = "u-demo", created_at = 1_000L)
        val encVault = Vault(
            id = "v-secret",
            name = "Secret",
            owner_id = "u-demo",
            created_at = 2_000L,
            encryption = jobj("version" to j(1)),
        )
        server.vaults.addAll(listOf(openVault, encVault))
        val m = NotesUiTestEnv.createModel(context, server)
        model = m
        NotesUiTestEnv.waitUntil { m.vault("v-secret") != null }

        val key = ByteArray(32).also { SecureRandom().nextBytes(it) }
        m.repo.keyring.set(encVault.id, key)
        PhotoPeopleStore.switchAccount(m.accountId, m)
        PhotoPeopleStore.onVaultUnlocked(encVault.id, m)
        assertTrue(PhotoPeopleStore.isEncryptedVaultLoaded(encVault.id))

        val vec = FloatArray(128) { if (it == 0) 1f else 0f }
        val desc = PhotoPeople.encodeDescriptor(vec)
        val seededVaultData = PhotoPeople.assignFacesToPeople(
            PhotoPeople.EMPTY,
            listOf(NewDetectedFace("f-sec", "p-sec", encVault.id, FaceBox(0f, 0f, 0.3f, 0.3f), desc, "data:image/jpeg;base64,AAAA")),
            listOf("p-sec", "p-sec-noface"),
            vaultScopeOf = { vid -> if (vid == encVault.id) vid else null },
        )
        // Seal directly as an on-disk vault bundle, lock, then unlock to verify round-trip + plaintext isolation.
        val binFile = PhotoPeopleStore.vaultStoreFile(m.accountId, encVault.id)!!
        val plainBytes = json.encodeToString(PeopleData.serializer(), seededVaultData).toByteArray(Charsets.UTF_8)
        binFile.writeBytes(VaultCrypto.sealBytes(key, plainBytes, aad = "people|${encVault.id}".toByteArray(Charsets.UTF_8)))

        PhotoPeopleStore.onVaultLocked(encVault.id)
        assertFalse(PhotoPeopleStore.isEncryptedVaultLoaded(encVault.id))
        assertTrue(PhotoPeopleStore.data.faces.isEmpty())

        PhotoPeopleStore.onVaultUnlocked(encVault.id, m)
        assertTrue(PhotoPeopleStore.isEncryptedVaultLoaded(encVault.id))
        assertEquals(listOf("f-sec"), PhotoPeopleStore.data.faces.map { it.id })
        assertTrue("p-sec-noface" in PhotoPeopleStore.data.scanned)

        // Rename the secret person -> must persist ONLY to sealed .bin, NEVER to plaintext people_<acc>.json!
        val secretPersonId = PhotoPeopleStore.data.people.first().id
        PhotoPeopleStore.rename(secretPersonId, "Confidential Name")
        val openFile = PhotoPeopleStore.openStoreFile(m.accountId)!!
        val openJsonText = if (openFile.exists()) openFile.readText() else ""
        assertFalse("Encrypted person name leaked into plaintext JSON!", openJsonText.contains("Confidential Name"))
        assertFalse("Encrypted face ID leaked into plaintext JSON!", openJsonText.contains("f-sec"))
        assertFalse("Encrypted scanned photo ID leaked into plaintext JSON!", openJsonText.contains("p-sec-noface"))

        // Lock evicts from memory immediately.
        PhotoPeopleStore.onVaultLocked(encVault.id)
        assertTrue(PhotoPeopleStore.data.faces.isEmpty())
        assertTrue(PhotoPeopleStore.data.people.isEmpty())

        // Corrupt .bin (H4 invariant): unlock keeps vault unloaded so rename/persist never overwrites the corrupt file.
        val corruptBytes = byteArrayOf(1, 2, 3, 4, 5, 6, 7)
        binFile.writeBytes(corruptBytes)
        PhotoPeopleStore.onVaultUnlocked(encVault.id, m)
        assertFalse(PhotoPeopleStore.isEncryptedVaultLoaded(encVault.id))
        PhotoPeopleStore.rename("nonexistent", "Open Edit")
        assertEquals(corruptBytes.toList(), binFile.readBytes().toList())

        // clearAll deletes both open JSON and all per-vault .bin files.
        PhotoPeopleStore.clearAll()
        assertFalse(binFile.exists())
    }

    @Test
    fun entryRemindersScheduleMaskedPrivateAlarmsAndSuppressViewOnceExpiredAndHiddenLocked() {
        Reminders.set(context, on = true)
        val now = System.currentTimeMillis()
        val future = now + 120_000L

        val openVault = Vault(id = "v-open", name = "Open", owner_id = "u-demo", created_at = 1_000L)
        val privateVault = Vault(id = "v-priv", name = "Private", owner_id = "u-demo", created_at = 2_000L, lock = "pin")
        val hiddenVault = Vault(id = "v-hid", name = "Hidden", owner_id = "u-demo", created_at = 3_000L, lock = "pin", hidden = true)

        fun makeCard(id: String, vaultId: String, title: String, viewOnce: Boolean = false, expiresAt: Long? = null): Card = Card(
            id = id,
            vaultId = vaultId,
            updatedAt = now,
            deleted = false,
            seq = 1L,
            payload = jobj(
                *buildList {
                    add("type" to j("note"))
                    add("title" to j(title))
                    add("content" to Doc.fromText(title))
                    add("createdAt" to j(now))
                    add("viewOnce" to j(viewOnce))
                    if (expiresAt != null) add("expiresAt" to j(expiresAt))
                }.toTypedArray(),
            ),
        )
        val openCard = makeCard("c-open", openVault.id, "Dentist")
        val privCard = makeCard("c-priv", privateVault.id, "Secret Meds")
        val viewOnceCard = makeCard("c-vo", openVault.id, "One-time code", viewOnce = true)
        val expiredCard = makeCard("c-exp", openVault.id, "Expired", expiresAt = now - 1_000L)

        val items = listOf(
            EntryReminderItem(id = "r-open", cardId = openCard.id, vaultId = openVault.id, userId = "u-demo", remindAt = future, title = "Dentist"),
            EntryReminderItem(id = "r-priv", cardId = privCard.id, vaultId = privateVault.id, userId = "u-demo", remindAt = future + 1_000L, title = "Secret Meds"),
            EntryReminderItem(id = "r-hid", cardId = "c-hid", vaultId = hiddenVault.id, userId = "u-demo", remindAt = future + 2_000L, title = "Hidden Note"),
            EntryReminderItem(id = "r-vo", cardId = viewOnceCard.id, vaultId = openVault.id, userId = "u-demo", remindAt = future + 3_000L, title = "One-time code"),
            EntryReminderItem(id = "r-exp", cardId = expiredCard.id, vaultId = openVault.id, userId = "u-demo", remindAt = future + 4_000L, title = "Expired"),
        )
        Reminders.rescheduleEntryReminders(
            c = context,
            reminders = items,
            cardsById = listOf(openCard, privCard, viewOnceCard, expiredCard).associateBy { it.id },
            vaults = listOf(openVault, privateVault, hiddenVault),
            locked = setOf(hiddenVault.id),
            clockOffsetMs = 0L,
            nowMs = now,
        )

        val shadowAlarms = Shadows.shadowOf(context.getSystemService(AlarmManager::class.java))
        val scheduled = shadowAlarms.scheduledAlarms
        assertEquals("Only open + non-hidden private reminders should be armed", 2, scheduled.size)

        val sp = context.getSharedPreferences("reminders", Context.MODE_PRIVATE)
        val persisted = sp.getStringSet("erem_ids", emptySet()).orEmpty()
        assertEquals(2, persisted.size)
        assertTrue("Private title must NEVER be stored in SharedPreferences", persisted.none { it.contains("Secret") })
        assertTrue("Hidden locked vault must NOT be persisted", persisted.none { it.startsWith("r-hid|") })

        // Firing private reminder through ReminderReceiver masks notification and omits cardId extra!
        val receiver = Reminders.ReminderReceiver()
        receiver.onReceive(
            context,
            Intent(context, Reminders.ReminderReceiver::class.java)
                .setAction("erem:r-priv")
                .putExtra("reminderId", "r-priv")
                .putExtra("vaultId", privateVault.id)
                .putExtra("private", true)
                .putExtra("title", "Private reminder")
                .putExtra("body", "Entry reminder"),
        )
        val nm = Shadows.shadowOf(context.getSystemService(NotificationManager::class.java))
        val posted = nm.allNotifications.lastOrNull()
        assertNotNull(posted)
        assertEquals("Private reminder", posted!!.extras.getString(android.app.Notification.EXTRA_TITLE))
        val clickIntent = Shadows.shadowOf(posted.contentIntent).savedIntent
        assertNull("Private reminder click intent must NOT carry cardId", clickIntent.getStringExtra("cardId"))

        // cancelAll removes all entry reminder alarms and persisted entries.
        Reminders.cancelAll(context)
        assertTrue(sp.getStringSet("erem_ids", emptySet()).isNullOrEmpty())
    }

    @Test
    fun structuredCodeBlockEditorPicksLanguageAndEmitsTipTapJson() {
        val m = NotesUiTestEnv.createModel(context, server)
        model = m
        val initialDoc = jobj(
            "type" to j("doc"),
            "content" to jarr(
                listOf(
                    codeBlockNode(language = "python", code = "print('hi')"),
                ),
            ),
        )
        var latestDoc: JsonElement? = null
        composeRule.setContent {
            NotesTheme(syncActivityBars = false) {
                CompositionLocalProvider(LocalModel provides m) {
                    DocEditor(
                        content = initialDoc,
                        editable = true,
                        onSave = { latestDoc = it },
                        saveDelayMs = 0L,
                    )
                }
            }
        }
        composeRule.waitForIdle()

        // Shows language label "Python" and code content
        composeRule.onNodeWithText("Python").assertIsDisplayed()
        composeRule.onNodeWithText("print('hi')").assertIsDisplayed()

        // Open language picker and switch to "Plain text"
        composeRule.onNodeWithText("Python").performClick()
        composeRule.waitForIdle()
        composeRule.onNodeWithText("Plain text").performScrollTo().performClick()
        composeRule.waitForIdle()

        val saved = latestDoc
        assertNotNull(saved)
        val firstBlock = saved!!["content"].arr?.firstOrNull()
        assertEquals("codeBlock", firstBlock?.get("type").str)
        assertEquals("plaintext", firstBlock?.get("attrs")?.get("language").str)

        // Unwrap to plain text converts codeBlock into a regular paragraph
        composeRule.onNodeWithContentDescription("Convert to plain text").performClick()
        composeRule.waitForIdle()
        val unwrapped = latestDoc
        assertNotNull(unwrapped)
        assertEquals("paragraph", unwrapped!!["content"].arr?.firstOrNull()?.get("type").str)
        assertTrue(Doc.plainText(unwrapped).contains("print('hi')"))
    }

    @Test
    fun upgradingVaultToE2eeNeverLeaksOtherUnlockedEncryptedVaultAndForksSharedPerson() {
        val openVault = Vault(id = "v-open", name = "Open", owner_id = "u-demo", created_at = 1_000L)
        val upgradingVault = Vault(id = "v-upgrade", name = "Upgrading", owner_id = "u-demo", created_at = 2_000L)
        val otherEncVault = Vault(
            id = "v-other-enc",
            name = "Other Secret",
            owner_id = "u-demo",
            created_at = 3_000L,
            encryption = jobj("version" to j(1)),
        )
        server.vaults.addAll(listOf(openVault, upgradingVault, otherEncVault))
        val m = NotesUiTestEnv.createModel(context, server)
        model = m
        NotesUiTestEnv.waitUntil { m.vault("v-other-enc") != null }

        val otherKey = ByteArray(32).also { SecureRandom().nextBytes(it) }
        val upgradeKey = ByteArray(32).also { SecureRandom().nextBytes(it) }
        m.repo.keyring.set(otherEncVault.id, otherKey)

        // Seed open JSON with a person spanning BOTH openVault and upgradingVault.
        val vec = FloatArray(128) { if (it == 0) 1f else 0f }
        val desc = PhotoPeople.encodeDescriptor(vec)
        val sharedOpenData = PhotoPeople.assignFacesToPeople(
            PhotoPeople.EMPTY,
            listOf(
                NewDetectedFace("f-open", "p-open", openVault.id, FaceBox(0f, 0f, 0.2f, 0.2f), desc, "data:a"),
                NewDetectedFace("f-upg", "p-upg", upgradingVault.id, FaceBox(0f, 0f, 0.2f, 0.2f), desc, "data:b"),
            ),
            listOf("p-open", "p-upg"),
        ).let { PhotoPeople.renamePerson(it, it.people.first().id, "Shared Alice") }
        val openFile = PhotoPeopleStore.openStoreFile(m.accountId)!!
        openFile.writeText(json.encodeToString(PeopleData.serializer(), sharedOpenData))

        // Seed otherEncVault's sealed .bin with a confidential person.
        val otherSecretData = PhotoPeople.assignFacesToPeople(
            PhotoPeople.EMPTY,
            listOf(NewDetectedFace("f-other-sec", "p-other-sec", otherEncVault.id, FaceBox(0f, 0f, 0.2f, 0.2f), desc, "data:c")),
            listOf("p-other-sec"),
            vaultScopeOf = { otherEncVault.id },
        ).let { PhotoPeople.renamePerson(it, it.people.first().id, "Top Secret Bob") }
        val otherBin = PhotoPeopleStore.vaultStoreFile(m.accountId, otherEncVault.id)!!
        otherBin.writeBytes(
            VaultCrypto.sealBytes(
                otherKey,
                json.encodeToString(PeopleData.serializer(), otherSecretData).toByteArray(Charsets.UTF_8),
                aad = "people|${otherEncVault.id}".toByteArray(Charsets.UTF_8),
            ),
        )

        PhotoPeopleStore.detach()
        PhotoPeopleStore.switchAccount(m.accountId, m)
        PhotoPeopleStore.onVaultUnlocked(otherEncVault.id, m)
        assertTrue(PhotoPeopleStore.data.people.any { it.name == "Top Secret Bob" })

        // Upgrade upgradingVault to E2EE while otherEncVault is unlocked!
        val preSnap = PhotoPeopleStore.snapshotVaultForEncryption(upgradingVault.id)
        m.repo.keyring.set(upgradingVault.id, upgradeKey)
        PhotoPeopleStore.onVaultEncrypted(upgradingVault.id, m, preSnapshot = preSnap)

        // Plaintext open JSON must NEVER contain Top Secret Bob or f-upg!
        val openText = openFile.readText()
        assertFalse("Other unlocked E2EE vault leaked to plaintext JSON!", openText.contains("Top Secret Bob"))
        assertFalse("Other unlocked E2EE face leaked to plaintext JSON!", openText.contains("f-other-sec"))
        assertFalse("Upgraded E2EE face leaked to plaintext JSON!", openText.contains("f-upg"))
        assertTrue("Open vault face should remain in plaintext JSON", openText.contains("f-open"))

        // Upgraded vault's face was forked to a distinct personId (not mixed with openVault's personId) and sealed to .bin.
        val openPersonId = PhotoPeopleStore.data.faces.first { it.id == "f-open" }.personId
        val upgPersonId = PhotoPeopleStore.data.faces.first { it.id == "f-upg" }.personId
        assertTrue("Upgraded vault personId must be forked from open vault personId", openPersonId != upgPersonId)
        assertTrue(PhotoPeopleStore.vaultStoreFile(m.accountId, upgradingVault.id)!!.exists())
    }

    @Test
    fun offlineColdStartPreservesPersistedOpenEntryReminderAlarmsAndEvictsFeedSignalsOnLock() {
        Reminders.set(context, on = true)
        val now = System.currentTimeMillis()
        val future = now + 300_000L
        val openVault = Vault(id = "v-open-rem", name = "Open", owner_id = "u-demo", created_at = 1_000L)
        server.vaults.add(openVault)
        Reminders.rescheduleEntryReminders(
            c = context,
            reminders = listOf(EntryReminderItem("r-persist", "c-1", openVault.id, "u-demo", future, title = "Pay rent")),
            cardsById = emptyMap(),
            vaults = listOf(openVault),
            nowMs = now,
        )
        val sp = context.getSharedPreferences("reminders", Context.MODE_PRIVATE)
        assertEquals(1, sp.getStringSet("erem_ids", emptySet())?.size)

        // Before entryReminders.loaded == true (offline cold start), pruneDeletedCards/rescheduleOsAlarms MUST NOT wipe open alarms!
        val m = NotesUiTestEnv.createModel(context, server)
        model = m
        assertFalse(m.entryReminders.loaded)
        m.entryReminders.rescheduleOsAlarms()
        assertEquals(
            "Cold start before server load must preserve persisted open-space entry reminders",
            1,
            sp.getStringSet("erem_ids", emptySet())?.size,
        )

        // FeedSignalCollector.evictVaults drops queued signals for locked vaults before flush.
        val feedVault = Vault(
            id = "v-lock-sig",
            name = "Feed",
            owner_id = "u-demo",
            created_at = 2_000L,
            chat = VaultChatSettings(feed = SpaceFeedSettings(enabled = true)),
        )
        server.vaults.add(feedVault)
        val payload = jobj(
            "type" to j("note"),
            "title" to j("Post"),
            "createdAt" to j(now),
            "tags" to jarr(emptyList()),
            "content" to Doc.fromText("Body"),
            "feed" to CardFeedSource(platform = "rss", url = "https://example.com/lock").json,
        ).toString()
        server.putRecord("c-lock-sig", feedVault.id, payload)
        NotesUiTestEnv.waitUntil { m.card("c-lock-sig") != null }
        val card = m.card("c-lock-sig")!!
        FeedSignalCollector.track(m.accountId, card, feedVault, false, "open", m.api, m.scope)
        assertEquals(1, FeedSignalCollector.pendingCount(m.accountId))
        FeedInteractionsStore.evictVaults(m.accountId, setOf(feedVault.id))
        assertEquals(0, FeedSignalCollector.pendingCount(m.accountId))
    }
}
