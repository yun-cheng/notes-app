package dev.notesapp.core

import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

class FeedDigestTest {

    @Test
    fun autoSummarizePostAndCommentsMatchingMatchesWebDomain() {
        val stockFeed = CardFeedSource(
            platform = "ptt",
            pttBoard = "Stock",
            url = "https://www.ptt.cc/bbs/Stock/M.1700000000.A.001.html",
        )
        val gossipFeed = CardFeedSource(
            platform = "ptt",
            pttBoard = "Gossiping",
            url = "https://www.ptt.cc/bbs/Gossiping/M.1700000000.A.002.html",
        )
        val dcardTechFeed = CardFeedSource(
            platform = "dcard",
            dcardForum = "tech_job",
            url = "https://www.dcard.tw/f/tech_job/p/255123456",
        )

        assertTrue(FeedDigest.matchesAutoSourceFilter(stockFeed, emptyList()))
        assertTrue(FeedDigest.matchesAutoSourceFilter(stockFeed, listOf("ptt:stock")))
        assertFalse(FeedDigest.matchesAutoSourceFilter(gossipFeed, listOf("ptt:stock")))

        // Bare platform keys (`ptt`, `dcard`) match any board on that platform
        assertTrue(FeedDigest.matchesAutoSourceFilter(stockFeed, listOf("ptt")))
        assertTrue(FeedDigest.matchesAutoSourceFilter(dcardTechFeed, listOf("dcard")))
        assertFalse(FeedDigest.matchesAutoSourceFilter(stockFeed, listOf("dcard")))

        assertTrue(FeedDigest.isSourceAutoSummarizeEnabled(true, listOf("ptt"), "ptt:stock"))
        assertTrue(FeedDigest.isSourceAutoSummarizeEnabled(true, listOf("dcard"), "dcard:tech_job"))
        assertFalse(FeedDigest.isSourceAutoSummarizeEnabled(true, listOf("dcard"), "ptt:stock"))
        assertFalse(FeedDigest.isSourceAutoSummarizeEnabled(false, emptyList(), "ptt:stock"))
        assertTrue(FeedDigest.isSourceAutoSummarizeEnabled(true, emptyList(), "ptt:stock"))

        // Post auto-summarize (min 120 chars + board scope)
        val postProfile = FeedTasteProfile(autoSummarizePosts = true, autoSummarizePostSources = listOf("ptt:stock"))
        assertTrue(FeedDigest.shouldAutoSummarizePost(postProfile, stockFeed, 120))
        assertFalse(FeedDigest.shouldAutoSummarizePost(postProfile, stockFeed, 119))
        assertFalse(FeedDigest.shouldAutoSummarizePost(postProfile, gossipFeed, 400))
        assertTrue(FeedDigest.shouldAutoSummarizePost(FeedTasteProfile(autoSummarizePosts = true), gossipFeed, 150))
        assertFalse(FeedDigest.shouldAutoSummarizePost(FeedTasteProfile(autoSummarizePosts = false), stockFeed, 500))
        assertFalse(FeedDigest.shouldAutoSummarizePost(postProfile, stockFeed, -10))
        assertFalse(FeedDigest.shouldAutoSummarizePost(null, stockFeed, 500))

        // Comments auto-summarize (min 5 comments + board scope)
        val commentsProfile = FeedTasteProfile(autoSummarizeComments = true, autoSummarizeSources = listOf("ptt:stock"))
        assertTrue(FeedDigest.shouldAutoSummarizeComments(commentsProfile, stockFeed, 5))
        assertFalse(FeedDigest.shouldAutoSummarizeComments(commentsProfile, stockFeed, 4))
        assertFalse(FeedDigest.shouldAutoSummarizeComments(commentsProfile, gossipFeed, 50))
        assertTrue(FeedDigest.shouldAutoSummarizeComments(FeedTasteProfile(autoSummarizeComments = true), gossipFeed, 10))
        assertFalse(FeedDigest.shouldAutoSummarizeComments(FeedTasteProfile(autoSummarizeComments = false), stockFeed, 50))
    }

    @Test
    fun togglePerBoardAutoSummarizeMatchesWebStateMachine() {
        val known = listOf("ptt:stock", "ptt:gossiping", "dcard:tech_job")

        // OFF -> ON single board
        assertEquals(
            true to listOf("ptt:stock"),
            FeedDigest.togglePerBoardAutoSummarize(false, emptyList(), known, "PTT:Stock", true),
        )
        // ON specific -> add second board
        assertEquals(
            true to listOf("ptt:stock", "dcard:tech_job"),
            FeedDigest.togglePerBoardAutoSummarize(true, listOf("ptt:stock"), known, "dcard:tech_job", true),
        )
        // ON specific -> remove last board -> OFF
        assertEquals(
            false to emptyList<String>(),
            FeedDigest.togglePerBoardAutoSummarize(true, listOf("ptt:stock"), known, "ptt:stock", false),
        )
        // ON all (`[]`) -> disable one board -> expands to remaining known boards
        assertEquals(
            true to listOf("ptt:stock", "dcard:tech_job"),
            FeedDigest.togglePerBoardAutoSummarize(true, emptyList(), known, "ptt:gossiping", false),
        )
        // ON all (`[]`) with only 1 known board -> disable it -> OFF
        assertEquals(
            false to emptyList<String>(),
            FeedDigest.togglePerBoardAutoSummarize(true, emptyList(), listOf("ptt:stock"), "ptt:stock", false),
        )
    }

    @Test
    fun spaceFeedSourceKeyAndDcardRssHubParsingMatchWeb() {
        assertEquals(
            "ptt:soft_job",
            FeedDigest.spaceFeedSourceKey("rss", "ptt", "PTT Soft_Job", "https://www.ptt.cc/bbs/Soft_Job/index.html"),
        )
        assertEquals(
            "dcard:tech_job",
            FeedDigest.spaceFeedSourceKey("rss", "dcard", "Dcard 科技業", "https://rsshub.example/dcard/tech_job"),
        )
        assertEquals(
            "dcard:stock",
            FeedDigest.spaceFeedSourceKey("rss", "dcard", "Dcard Feed", "https://rsshub.example/dcard/forum/stock/popular"),
        )
        assertEquals(
            "dcard:tech_job",
            FeedDigest.spaceFeedSourceKey("rss", "dcard", "Dcard 科技業", "https://rsshub.example/dcard/section/popular"),
        )
        assertEquals(
            "rss:stratechery.com",
            FeedDigest.spaceFeedSourceKey("rss", "rss", "Stratechery", "https://stratechery.com/feed/"),
        )
        assertEquals(
            "dcard",
            FeedDigest.spaceFeedSourceKey("push", "dcard", "Dcard Bridge", null),
        )
        assertEquals(
            "ptt",
            FeedDigest.spaceFeedSourceKey("push", "ptt", "PTT Live", null),
        )
        assertEquals("tech_job", DcardParser.normalizeDcardForumAlias("科技業"))
        assertEquals("trending", DcardParser.normalizeDcardForumAlias("https://www.dcard.tw/f"))
        assertNull(DcardParser.parseDcardRssHubForum("https://rsshub.example/dcard/popular", "Dcard Bridge"))
    }

    @Test
    fun syncEngineRefreshesAccessBeforePushPreventingPlaintextLeakToRemotelyEncryptedVault(): Unit = runBlocking {
        val personal = Vault(id = "v-home", name = "Home", owner_id = "u1", lock = "none", ai_access = "off", created_at = 1)
        val workPlain = Vault(id = "v-work", name = "Work", owner_id = "u1", lock = "none", ai_access = "off", created_at = 2)
        val workEncrypted = workPlain.copy(lock = "pin", encryption = jobj("v" to j(1)))

        val pushed = mutableListOf<CardRecord>()
        val api = object : SyncApi {
            override suspend fun push(records: List<CardRecord>): List<PushResult> {
                pushed.addAll(records)
                return records.map { PushResult.Ok(it.id, 10) }
            }
            override suspend fun pull(since: Long) = PullResponse(emptyList(), emptyList(), since, false)
            override suspend fun vaults() = listOf(personal, workEncrypted)
            override suspend fun shared() = SharedResponse(emptyList(), emptyList(), emptyList())
        }

        val repo = Repository(MemoryStore())
        repo.applyAccess(listOf(personal, workPlain), emptyList())
        val note = repo.createNote(title = "Offline secret", content = Doc.fromText("Plaintext"), vaultId = workPlain.id)

        val engine = SyncEngine(repo, api)
        engine.sync()

        // Because vaults/access refreshed BEFORE push(), keyring knows v-work is encrypted and refuses to push plaintext.
        assertTrue(pushed.none { it.id == note.id })
    }

    @Test
    fun refusedPushWithServerRecordResolvesWithoutWedgingSync(): Unit = runBlocking {
        val personal = Vault(id = "v-home", name = "Home", owner_id = "u1", lock = "none", ai_access = "off", created_at = 1)
        val shared = Vault(id = "v-shared", name = "Team", owner_id = "u2", lock = "none", ai_access = "off", created_at = 2, role = "editor")
        val downgraded = shared.copy(role = "viewer")

        val serverRec = CardRecord(
            id = "c-shared",
            vault_id = shared.id,
            updated_at = 5000,
            deleted = false,
            seq = 20,
            payload = jobj("type" to j("note"), "title" to j("Server Title"), "content" to Doc.fromText("Server text"), "tags" to JsonArray(emptyList()), "createdAt" to j(1000)).toString(),
        )
        val pushedIds = mutableListOf<String>()
        val api = object : SyncApi {
            override suspend fun push(records: List<CardRecord>): List<PushResult> {
                return records.map { rec ->
                    pushedIds.add(rec.id)
                    if (rec.id == "c-shared") PushResult.Refused(rec.id, serverRec)
                    else PushResult.Ok(rec.id, 25)
                }
            }
            override suspend fun pull(since: Long) = PullResponse(emptyList(), emptyList(), since, false)
            override suspend fun vaults() = listOf(personal, downgraded)
            override suspend fun shared() = SharedResponse(emptyList(), emptyList(), emptyList())
        }

        val repo = Repository(MemoryStore())
        repo.applyAccess(listOf(personal, shared), emptyList())
        repo.createNote(id = "c-shared", title = "My Offline Edit", content = Doc.fromText("Local text"), vaultId = shared.id)

        val engine = SyncEngine(repo, api)
        engine.sync()

        // Sync finishes idle (not wedged in State.error), server copy is applied, and local edit is rescued as a conflict copy in Home!
        assertEquals(SyncEngine.State.idle, engine.status.value.state)
        assertEquals("Server Title", repo.card("c-shared")?.title)
        val rescued = repo.allCards().firstOrNull { it.id != "c-shared" && it.vaultId == personal.id }
        assertNotNull(rescued)
        assertEquals("My Offline Edit (conflict copy)", rescued?.title)
    }

    @Test
    fun importBackupProtectsLockedCardsAndViewerVaults(): Unit = runBlocking {
        val home = Vault(id = "v-home", name = "Home", owner_id = "u1", lock = "none", ai_access = "off", created_at = 1)
        val secret = Vault(id = "v-secret", name = "Secret", owner_id = "u1", lock = "pin", ai_access = "off", created_at = 2)
        val viewer = Vault(id = "v-view", name = "ReadOnly", owner_id = "u2", lock = "none", ai_access = "off", created_at = 3, role = "viewer")

        val repo = Repository(MemoryStore())
        repo.applyAccess(listOf(home, secret, viewer), emptyList())
        val original = repo.createNote(id = "c-locked", title = "Original Secret", content = Doc.fromText("Keep me"), vaultId = secret.id)

        // Crafted backup attempts cross-vault ID collision to overwrite c-locked using v-home, plus writes into viewer vault.
        val forgedLocked = Card(
            id = "c-locked",
            vaultId = home.id,
            updatedAt = original.updatedAt + 10_000,
            deleted = false,
            seq = 0,
            payload = JsonObject(mapOf("type" to j("note"), "title" to j("Overwritten!"), "content" to Doc.fromText("Evil"), "tags" to JsonArray(emptyList()), "createdAt" to j(1000))),
        )
        val viewerCard = Card(
            id = "c-viewer-import",
            vaultId = viewer.id,
            updatedAt = 2000,
            deleted = false,
            seq = 0,
            payload = JsonObject(mapOf("type" to j("note"), "title" to j("Moved to Home"), "content" to Doc.fromText("Safe"), "tags" to JsonArray(emptyList()), "createdAt" to j(1000))),
        )

        val (added, updated, skipped) = repo.importBackup(listOf(forgedLocked, viewerCard), locked = setOf(secret.id))
        assertEquals(1, added)
        assertEquals(0, updated)
        assertEquals(1, skipped)

        // Locked card untouched!
        assertEquals("Original Secret", repo.card("c-locked")?.title)
        assertEquals(secret.id, repo.card("c-locked")?.vaultId)
        // Viewer-targeted card redirected to writable home vault!
        assertEquals(home.id, repo.card("c-viewer-import")?.vaultId)
    }

    @Test
    fun markdownImportDoesNotCrashOnHugePageNumber() {
        val md = "# Big Heading\n\nIntro\n\n## Page 20261223192638\n\nStill body"
        val entries = MarkdownImport.entries(listOf("note.md" to md))
        assertEquals(1, entries.size)
        assertEquals("Big Heading", entries[0].title)
        assertTrue(entries[0].pages.isEmpty())
    }

    @Test
    fun spaceFeedSourceKeyRequiresPttHostAndDcardMobileUrlsParseForum() {
        assertEquals(
            "rss:forum.example.com",
            FeedDigest.spaceFeedSourceKey("rss", "rss", "Example BBS", "https://forum.example.com/bbs/tech/rss.xml"),
        )
        assertEquals(
            "ptt:soft_job",
            FeedDigest.spaceFeedSourceKey("rss", "ptt", "PTT", "https://www.ptt.cc/bbs/Soft_Job/index.html"),
        )
        assertEquals(
            "dcard:tech_job",
            FeedDigest.feedSourceKey(CardFeedSource(platform = "dcard", url = "https://m.dcard.tw/f/tech_job/p/255123456")),
        )
    }

    @Test
    fun importBackupRefusesOverwriteOfViewerAndOnlyAdminsPostCardViaIdCollision(): Unit = runBlocking {
        val home = Vault(id = "v-home", name = "Home", owner_id = "u1", lock = "none", ai_access = "off", created_at = 1)
        val viewer = Vault(id = "v-view", name = "ViewerSpace", owner_id = "u2", lock = "none", ai_access = "off", created_at = 2, role = "viewer")
        val adminOnly = Vault(
            id = "v-admin",
            name = "Announcements",
            owner_id = "u2",
            lock = "none",
            ai_access = "off",
            created_at = 3,
            role = "editor",
            chat = VaultChatSettings(onlyAdminsPost = true),
        )
        val repo = Repository(MemoryStore())
        repo.applyAccess(listOf(home, viewer, adminOnly), emptyList())
        repo.applyRemote(
            listOf(
                CardRecord(
                    id = "c-viewer-orig",
                    vault_id = viewer.id,
                    updated_at = 1000,
                    deleted = false,
                    seq = 5,
                    payload = jobj("type" to j("note"), "title" to j("Keep Viewer"), "content" to Doc.fromText("orig"), "tags" to JsonArray(emptyList()), "createdAt" to j(1000)).toString(),
                ),
                CardRecord(
                    id = "c-admin-orig",
                    vault_id = adminOnly.id,
                    updated_at = 1000,
                    deleted = false,
                    seq = 6,
                    payload = jobj("type" to j("note"), "title" to j("Keep Announcement"), "content" to Doc.fromText("orig"), "tags" to JsonArray(emptyList()), "createdAt" to j(1000)).toString(),
                ),
            ),
        )
        val forged1 = Card(
            id = "c-viewer-orig",
            vaultId = home.id,
            updatedAt = 9999,
            deleted = false,
            seq = 0,
            payload = JsonObject(mapOf("type" to j("note"), "title" to j("Hijacked"), "content" to Doc.fromText("evil"), "tags" to JsonArray(emptyList()), "createdAt" to j(1000))),
        )
        val forged2 = Card(
            id = "c-admin-orig",
            vaultId = home.id,
            updatedAt = 9999,
            deleted = false,
            seq = 0,
            payload = JsonObject(mapOf("type" to j("note"), "title" to j("Hijacked2"), "content" to Doc.fromText("evil"), "tags" to JsonArray(emptyList()), "createdAt" to j(1000))),
        )
        val (added, updated, skipped) = repo.importBackup(listOf(forged1, forged2))
        assertEquals(0, added)
        assertEquals(0, updated)
        assertEquals(2, skipped)
        assertEquals("Keep Viewer", repo.card("c-viewer-orig")?.title)
        assertEquals(viewer.id, repo.card("c-viewer-orig")?.vaultId)
        assertEquals("Keep Announcement", repo.card("c-admin-orig")?.title)
        assertEquals(adminOnly.id, repo.card("c-admin-orig")?.vaultId)
    }

    @Test
    fun syncRefusedInOnlyAdminsPostVaultRescuesConflictCopyToHomeVault(): Unit = runBlocking {
        val personal = Vault(id = "notes-u1", name = "Quick notes", owner_id = "u1", lock = "none", ai_access = "off", created_at = 1)
        val shared = Vault(id = "v-ann", name = "Ann", owner_id = "u2", lock = "none", ai_access = "off", created_at = 2, role = "editor")
        val adminOnly = shared.copy(chat = VaultChatSettings(onlyAdminsPost = true))
        val serverRec = CardRecord(
            id = "c-ann",
            vault_id = shared.id,
            updated_at = 5000,
            deleted = false,
            seq = 20,
            payload = jobj("type" to j("note"), "title" to j("Admin Post"), "content" to Doc.fromText("Official"), "tags" to JsonArray(emptyList()), "createdAt" to j(1000)).toString(),
        )
        val api = object : SyncApi {
            override suspend fun push(records: List<CardRecord>): List<PushResult> =
                records.map { rec ->
                    if (rec.id == "c-ann") PushResult.Refused(rec.id, serverRec)
                    else PushResult.Ok(rec.id, 30)
                }
            override suspend fun pull(since: Long) = PullResponse(emptyList(), emptyList(), since, false)
            override suspend fun vaults() = listOf(personal, adminOnly)
            override suspend fun shared() = SharedResponse(emptyList(), emptyList(), emptyList())
        }
        val repo = Repository(MemoryStore())
        repo.applyAccess(listOf(personal, shared), emptyList())
        repo.createNote(id = "c-ann", title = "My Offline Reply", content = Doc.fromText("Draft"), vaultId = shared.id)

        val engine = SyncEngine(repo, api)
        engine.sync()

        assertEquals(SyncEngine.State.idle, engine.status.value.state)
        val rescued = repo.allCards().firstOrNull { it.id != "c-ann" }
        assertNotNull(rescued)
        assertEquals(personal.id, rescued?.vaultId)
        assertEquals("My Offline Reply (conflict copy)", rescued?.title)
    }
}
