package dev.notesapp.core

import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

class Clock(var now: Long = 1_000) {
    private var ids = 0
    fun tick(): Long { now += 1; return now }
    fun id(): String { ids += 1; return "id-$ids" }
}

val personal = Vault(id = "v1", name = "Personal", owner_id = "u1", created_at = 1)

suspend fun makeRepo(clock: Clock = Clock(), vaults: List<Vault> = listOf(personal)): Repository {
    val repo = Repository(MemoryStore(), now = clock::tick, newId = clock::id)
    repo.applyAccess(vaults, emptyList())
    return repo
}

/** The Swift app's repository tests, run against the Kotlin port. */
class RepositoryTest {
    @Test fun createsAndUpdatesCards() = runBlocking {
        val repo = makeRepo()
        val note = repo.createNote(title = "First")
        assertEquals("v1", note.vaultId)
        repo.update(note.id) { it.withTitle("Renamed") }
        assertEquals("Renamed", repo.card(note.id)?.title)
        val todo = repo.createTodo(title = "Buy milk", due = "2026-11-12")
        repo.setDone(todo.id, true)
        val done = repo.card(todo.id)!!
        assertTrue(done.isDone && done.completedAt != null && done.due == "2026-11-12")
    }

    @Test fun anEndedSessionKeepsChangesForTheNextSignIn() = runBlocking {
        class Server(var ended: Boolean) : SyncApi {
            val got = mutableListOf<CardRecord>()
            override suspend fun push(records: List<CardRecord>): List<PushResult> {
                if (ended) throw ApiError.SignedOut()
                got += records
                return records.map { PushResult.Ok(it.id, got.size.toLong()) }
            }
            override suspend fun pull(since: Long) = PullResponse(emptyList(), emptyList(), since, false)
            override suspend fun vaults() = if (ended) throw ApiError.SignedOut() else listOf(personal)
            override suspend fun shared() = SharedResponse(emptyList())
        }
        val repo = makeRepo()
        repo.createNote(title = "")
        assertFalse(repo.hasUnsent(), "a blank card never sent is nothing to lose")
        val sync = SyncEngine(repo, Server(ended = true))
        repo.createNote(title = "First")
        sync.sync()
        assertEquals(SyncEngine.State.signedOut to 1, sync.status.value.let { it.state to it.pending })
        // More written meanwhile is counted.
        repo.createNote(title = "Second")
        sync.sync()
        assertEquals(SyncEngine.State.signedOut to 2, sync.status.value.let { it.state to it.pending })
        assertTrue(repo.hasUnsent())
        // Signed in again: a new engine on the same database sends them.
        val server = Server(ended = false)
        SyncEngine(repo, server).sync()
        assertEquals(2, server.got.size)
        assertFalse(repo.hasUnsent())
    }

    @Test fun everyCardReadAgainShowsWhatChanged() = runBlocking {
        val repo = makeRepo()
        val a = repo.createNote(title = "A")
        val b = repo.createNote(title = "B")
        assertEquals(listOf("A", "B"), repo.allCards().map { it.title }.sorted())
        // Read again: one renamed, one marked sent, and one new.
        repo.update(a.id) { it.withTitle("A2") }
        repo.markSynced(b.id, b.updatedAt, 9)
        repo.createNote(title = "C")
        val all = repo.allCards()
        assertEquals(listOf("A2", "B", "C"), all.map { it.title }.sorted())
        assertEquals(9, all.first { it.id == b.id }.seq)
    }

    @Test fun incrementalIndexMatchesFullRebuild() = runBlocking {
        val repo = makeRepo()
        val tagWork = repo.createTag(title = "Work")
        val n1 = repo.createNote(title = "First", tags = listOf(tagWork.id))
        val td1 = repo.createTodo(title = "Buy milk", due = "2026-11-20", tags = listOf(tagWork.id))

        var idx = CardIndex(repo.allCards())
        suspend fun check() {
            val all = repo.allCards()
            val inc = idx.updating(all)
            val fresh = CardIndex(all)
            assertEquals(fresh.live.map { it.id }, inc.live.map { it.id })
            assertEquals(fresh.todos.map { it.id }, inc.todos.map { it.id })
            assertEquals(fresh.trash.map { it.id }, inc.trash.map { it.id })
            assertEquals(fresh.tags.map { it.id }, inc.tags.map { it.id })
            assertEquals(fresh.stackOf, inc.stackOf)
            assertEquals(fresh.backlinks.keys, inc.backlinks.keys)
            for ((k, list) in fresh.backlinks) {
                assertEquals(list.map { "${it.from.id}:${it.kind}" }.toSet(), inc.backlinks[k]?.map { "${it.from.id}:${it.kind}" }?.toSet())
            }
            idx = inc
        }

        repo.setDone(td1.id, true)
        check()
        repo.update(n1.id) { c ->
            c.withArchived(true).withContent(jobj("type" to j("doc"), "content" to jarr(listOf(jobj("type" to j("paragraph"), "content" to jarr(listOf(jobj("type" to j("cardLink"), "attrs" to jobj("id" to j(td1.id), "label" to j("Buy milk"))))))))))
        }
        check()
        repo.setDeleted(td1.id, true)
        check()
        repo.createNote(title = "Deck", stack = listOf(n1.id))
        check()
        repo.dropCards(listOf(td1.id))
        check()
    }

    @Test fun theNewestAndTheTagsAreReadFirst() = runBlocking {
        val clock = Clock()
        val repo = makeRepo(clock)
        val home = repo.createTag(title = "Home")
        val old = repo.createNote(title = "Old")
        repeat(3) { repo.createNote(title = "New $it") }
        // Before every card has been read once, no tag is known to look up: just the newest.
        assertEquals(listOf("New 0", "New 1", "New 2"), repo.recentCards(3).map { it.title }.sorted())
        repo.keepTagIds(repo.allCards().filter { it.type == CardType.tag }.map { it.id })
        val first = repo.recentCards(3)
        assertEquals(listOf("Home", "New 0", "New 1", "New 2"), first.map { it.title }.sorted())
        assertTrue(first.none { it.id == old.id })
        // A link to a card not among them keeps the name it was written with, rather than "Not shared".
        val preview = CardIndex(first, partial = true)
        assertEquals("Old", preview.linkTitle(old.id, "Old"))
        assertEquals("Home", preview.linkTitle(home.id, "x"))
        assertEquals(CardIndex(first).linkTitle(old.id, "Old") == "Old", false)
    }

    @Test fun blankNewCardsStayLocal() = runBlocking {
        val repo = makeRepo()
        repo.createNote()
        val named = repo.createNote(title = "Kept")
        assertEquals(listOf(named.id), repo.pushable().map { it.id })
    }

    @Test fun remoteChangesNeverOverwriteUnpushedOnes() = runBlocking {
        val repo = makeRepo()
        val note = repo.createNote(title = "Mine")
        val remote = CardRecord(note.id, "v1", 5, false, 9, """{"type":"note","title":"Theirs","content":{"type":"doc"},"tags":[]}""")
        repo.applyRemote(listOf(remote))
        assertEquals("Mine", repo.card(note.id)?.title)
        val pushed = repo.pushable().first()
        repo.markSynced(note.id, pushed.updated_at, 3)
        assertTrue(repo.pushable().isEmpty())
        repo.applyRemote(listOf(remote))
        assertEquals("Theirs", repo.card(note.id)?.title)
    }

    @Test fun lostAccessRemovesCards() = runBlocking {
        val repo = makeRepo()
        val other = Vault(id = "v2", name = "Team", owner_id = "u2", created_at = 2, role = "editor")
        assertTrue(repo.applyAccess(listOf(personal, other), emptyList()))
        val note = repo.createNote(title = "Team note", vaultId = "v2")
        repo.markSynced(note.id, note.updatedAt, 1)
        assertFalse(repo.applyAccess(listOf(personal), emptyList()))
        assertTrue(repo.allCards().isEmpty())
    }

    @Test fun anOldDiaryCardReadsAsANote() = runBlocking {
        val repo = makeRepo()
        val record = CardRecord("diary:v1:2026-11-11", "v1", 5, false, 2, """{"type":"diary","date":"2026-11-11","title":"","tags":[],"content":{"type":"doc"}}""")
        repo.applyRemote(listOf(record))
        assertEquals(CardType.note, repo.card(record.id)?.type)
    }

    @Test fun cardIndexUpdatesSameMsPayloadAndSortsTodosDescending() {
        val t1 = Card("t1", "v1", 100L, false, 1L, jobj("type" to j("todo"), "title" to j("Older")))
        val t2 = Card("t2", "v1", 300L, false, 1L, jobj("type" to j("todo"), "title" to j("Newest")))
        val t3 = Card("t3", "v1", 200L, false, 1L, jobj("type" to j("todo"), "title" to j("Middle")))
        val built = CardIndex(listOf(t1, t2, t3))
        assertEquals(listOf("t2", "t3", "t1"), built.todos.map { it.id })

        // Same-millisecond payload edit must still refresh byId/live/todos in CardIndex.updating.
        val editedT1 = t1.withTitle("Older edited")
        val updated = built.updating(listOf(editedT1, t2, t3))
        assertEquals("Older edited", updated.byId["t1"]?.title)
        assertEquals("Older edited", updated.todos.first { it.id == "t1" }.title)
    }

    @Test fun applyAccessAndConflictCopyRespectWritableAndEncryptedVaults() = runBlocking {
        val home = Vault("vault-u1", "Personal", "u1", created_at = 1)
        val secondary = Vault("v-other", "Other", "u1", created_at = 2)
        val shared = Vault("v-shared", "Shared", "u2", created_at = 3, role = "editor")
        val newlyEnc = Vault("v-enc", "Secret", "u2", created_at = 4, role = "editor")

        // 1. Plain dirty card rescues to home; encrypted/withheld dirty card never leaks to plain space.
        val repo = Repository(MemoryStore())
        repo.setMainVault(home.id)
        repo.applyAccess(listOf(home, shared, newlyEnc), emptyList())
        repo.createNote(title = "Unsynced shared", vaultId = shared.id)
        repo.createNote(title = "Unsynced secret", vaultId = newlyEnc.id)
        val encWithheld = newlyEnc.copy(lock = "pin", encryption = jobj("version" to j(1)), withheld = true)
        repo.applyAccess(listOf(home, encWithheld), emptyList())
        assertTrue(repo.allCards().any { it.vaultId == home.id && it.title == "Unsynced shared (rescued copy)" })
        assertFalse(repo.allCards().any { it.title.contains("Unsynced secret") })

        // 2. When NO writable fallback vault exists, plain dirty card is preserved rather than deleted.
        val viewerOnly = Vault("v-view", "ReadOnly", "u2", created_at = 1, role = "viewer")
        val repoNoFallback = Repository(MemoryStore())
        repoNoFallback.applyAccess(listOf(viewerOnly, shared), emptyList())
        val dirty = repoNoFallback.createNote(title = "Keep me", vaultId = shared.id)
        repoNoFallback.applyAccess(listOf(viewerOnly), emptyList())
        assertNotNull(repoNoFallback.card(dirty.id))

        // 3. When default vault is withheld, rescues into secondary writable vault.
        val repoSecondary = Repository(MemoryStore())
        repoSecondary.setMainVault(home.id)
        repoSecondary.applyAccess(listOf(home.copy(withheld = true), secondary, shared), emptyList())
        repoSecondary.createNote(title = "Needs rescue", vaultId = shared.id)
        repoSecondary.applyAccess(listOf(home.copy(withheld = true), secondary), emptyList())
        assertTrue(repoSecondary.allCards().any { it.vaultId == secondary.id && it.title == "Needs rescue (rescued copy)" })

        // 4. saveConflictCopy: viewer vault with no writable fallback no-ops; with fallback writes there; encrypted never leaks.
        val loserRec = CardRecord("c1", viewerOnly.id, 10L, false, 1L, jobj("type" to j("note"), "title" to j("Local")).toString())
        val winnerRec = CardRecord("c1", viewerOnly.id, 20L, false, 2L, jobj("type" to j("note"), "title" to j("Remote")).toString())
        val repoConflictNone = Repository(MemoryStore())
        repoConflictNone.applyAccess(listOf(viewerOnly), emptyList())
        repoConflictNone.saveConflictCopy(loserRec, winnerRec)
        assertTrue(repoConflictNone.allCards().isEmpty())

        val repoConflictFallback = Repository(MemoryStore())
        repoConflictFallback.setMainVault(home.id)
        repoConflictFallback.applyAccess(listOf(home, viewerOnly), emptyList())
        repoConflictFallback.saveConflictCopy(loserRec, winnerRec)
        assertTrue(repoConflictFallback.allCards().any { it.vaultId == home.id && it.title == "Local (conflict copy)" })

        val repoConflictEnc = Repository(MemoryStore())
        repoConflictEnc.setMainVault(home.id)
        repoConflictEnc.applyAccess(listOf(home, encWithheld), emptyList())
        repoConflictEnc.saveConflictCopy(loserRec.copy(vault_id = encWithheld.id), winnerRec.copy(vault_id = encWithheld.id))
        assertTrue(repoConflictEnc.allCards().isEmpty())
    }
}

class ChangeLogTest {
    private val me = "u1"
    private val vaults = listOf(
        Vault(id = "vault-u1", name = "Personal", owner_id = "u1", created_at = 1),
        Vault(id = "diary-u1", name = "Diary", owner_id = "u1", lock = "pin", created_at = 2),
    )

    private suspend fun repo(clock: Clock = Clock()) = makeRepo(clock, vaults).also { it.setMainVault("vault-u1") }

    @Test fun undoAndRedoAnEdit() = runBlocking {
        val repo = repo()
        val note = repo.createNote(title = "First")
        repo.update(note.id) { it.withTitle("Second") }
        assertEquals(1, repo.undo())
        assertEquals("First", repo.card(note.id)?.title)
        assertEquals(1, repo.redo())
        assertEquals("Second", repo.card(note.id)?.title)
        // Undoing the making of a card puts it in the Trash.
        repo.undo(); repo.undo()
        assertEquals(true, repo.card(note.id)?.deleted)
    }

    @Test fun typingJoinsOneChangeAndALaterEditBlocksUndo() = runBlocking {
        val repo = repo()
        val note = repo.createNote(content = Doc.fromText("a"))
        for (word in listOf("ab", "abc", "abcd")) repo.update(note.id, typed = true) { it.withContent(Doc.fromText(word)) }
        assertEquals(2, repo.changes().size)
        assertEquals("Edited", Changes.describe(repo.changes().last().first))
        repo.update(note.id, group = "other") { it.withColor(CardColor.entries.first()) }
        repo.undo()
        assertNull(repo.card(note.id)?.color)
        repo.undo()
        assertEquals(Doc.fromText("a"), repo.card(note.id)?.content)
    }

    @Test fun savingTheBoxMakesTagsOnceAndIsOneUndo() = runBlocking {
        val repo = repo()
        val context = SaveContext(me, vaults, emptySet(), CardIndex(repo.allCards()), emptyMap())
        val entries = EntryParser.parseEntries("Idea #diary\n[] milk #shop\n[] eggs #Shop @tomorrow", "2026-11-12")
        val saved = repo.save(entries, context = context) as SaveResult.Saved
        assertEquals(3, saved.ids.size)
        val cards = repo.allCards()
        val tags = cards.filter { it.type == CardType.tag }
        assertEquals(listOf("shop"), tags.map { it.title })
        assertTrue(tags.first().keptToVault && tags.first().vaultId == "vault-u1")
        assertEquals("diary-u1", repo.card(saved.ids[0])?.vaultId)
        assertEquals("2026-11-13", repo.card(saved.ids[2])?.due)
        val locked = context.copy(locked = setOf("diary-u1"), index = CardIndex(cards))
        assertEquals(SaveResult.Unlock("diary-u1"), repo.save(EntryParser.parseEntries("x\n[] y #diary", "2026-11-12"), context = locked))
        assertEquals(4, repo.undo())
        assertTrue(repo.allCards().all { it.deleted })
    }

    @Test fun writtenOutsideASpaceGoesToQuickNotes() = runBlocking {
        val repo = repo()
        val context = SaveContext(me, vaults + Vault(id = "notes-u1", name = "Inbox", owner_id = "u1", created_at = 3), emptySet(), CardIndex(emptyList()), emptyMap())
        val saved = repo.save(EntryParser.parseEntries("x #idea\ny", "2026-11-12"), context = context) as SaveResult.Saved
        assertEquals("notes-u1", repo.card(saved.ids[0])?.vaultId)
        assertEquals("notes-u1", repo.allCards().first { it.type == CardType.tag }.vaultId)
        // Written in a space, it stays there.
        val into = repo.save(EntryParser.parseEntries("z", "2026-11-12"), SaveOptions(vaultId = "vault-u1"), context) as SaveResult.Saved
        assertEquals("vault-u1", repo.card(into.ids[0])?.vaultId)
    }

    @Test fun aViewAcrossSpacesKeepsToTheFolder() {
        fun note(id: String, vault: String) = Card(id, vault, 1, false, 1, jobj("type" to j("note"), "title" to j(""), "tags" to jstrings(emptyList()), "content" to Doc.fromText(id), "createdAt" to j(1L)))
        val index = CardIndex(listOf(note("h", "v2"), note("i", "v3")))
        fun ids(f: StreamFilter, into: SharedInto = emptyMap()) = Stream.items(index, f, "2026-11-12", into).map { it.card.id }
        assertEquals(listOf("h"), ids(StreamFilter(vaultIds = setOf("v2"))))
        assertEquals(listOf("h", "i"), ids(StreamFilter(vaultIds = setOf("v2")), mapOf("i" to listOf("v2"))))
        assertEquals(listOf("i"), ids(StreamFilter(vaultId = "v3", vaultIds = setOf("v2"))))
        assertTrue(StreamFilter(sort = StreamFilter.Sort.Newest).mixesSpaces && !StreamFilter(status = StreamFilter.TodoStatus.today).mixesSpaces)
    }

    @Test fun foldersOfSpaces() {
        fun space(id: String, members: Int) = Vault(id = id, name = id, owner_id = "u1", created_at = 1, members = members)
        val alone = listOf(space("a", 1), space("b", 1))
        val work = ChatFolder("f-work", "Work", listOf("b", "c"))
        assertEquals(listOf("All", "Work"), FolderTab.tabs(alone, listOf(work)).map { it.label })
        val mixed = alone + space("c", 3)
        assertEquals(listOf("all", "shared", "personal"), FolderTab.tabs(mixed, emptyList()).map { it.id })
        assertEquals(listOf("c"), FolderTab.spaces("shared", mixed, emptyList()).map { it.id })
        assertEquals(listOf("a", "b"), FolderTab.spaces("personal", mixed, emptyList()).map { it.id })
        assertEquals(listOf("b", "c"), FolderTab.spaces("f-work", mixed, listOf(work)).map { it.id })
    }

    @Test fun aRepeatingTodoMovesOnWhenTicked() = runBlocking {
        val repo = repo()
        val todo = repo.createTodo(title = "Gym", due = "2026-11-12", repeat = Repeat(Repeat.Unit.week, 1))
        assertEquals("2026-11-19", repo.setDone(todo.id, true, today = "2026-11-12"))
        assertEquals(false, repo.card(todo.id)?.isDone)
    }

    @Test fun autoArchiveDoneTodos() = runBlocking {
        val day = AutoArchive.DAY_MS
        val now = 100 * day
        fun vault(id: String, days: Int? = null, role: String? = null, withheld: Boolean? = null) =
            Vault(id = id, name = id, owner_id = "o", created_at = 1, role = role, withheld = withheld, chat = days?.let { VaultChatSettings(archiveDoneDays = it) })
        fun doneTodo(id: String, daysAgo: Long, vaultId: String = "v", updatedDaysAgo: Long = daysAgo, viewOnly: Boolean = false): Card {
            var p = jobj("type" to j("todo"), "title" to j(id), "content" to Doc.empty, "tags" to jstrings(emptyList()), "status" to j("done"), "completedAt" to j(now - daysAgo * day), "createdAt" to j(1L))
            if (viewOnly) p = p.with("viewOnly", j(true))
            return Card(id, vaultId, now - updatedDaysAgo * day, false, 1, p)
        }
        val open = Card("open", "v", 0, false, 1, jobj("type" to j("todo"), "title" to j("open"), "status" to j("open"), "content" to Doc.empty, "tags" to jstrings(emptyList())))
        val due = AutoArchive.doneTodosToArchive(
            listOf(doneTodo("old", 8), doneTodo("new", 3), open, doneTodo("elsewhere", 40, "w")),
            listOf(vault("v", 7), vault("w")), emptySet(), now,
        )
        assertEquals(listOf("old"), due.map { it.id })

        val changed = doneTodo("changed", 10, updatedDaysAgo = 2)
        assertEquals(emptyList<Card>(), AutoArchive.doneTodosToArchive(listOf(changed), listOf(vault("v", 7)), emptySet(), now))
        assertEquals(listOf("changed"), AutoArchive.doneTodosToArchive(listOf(changed), listOf(vault("v", 7)), emptySet(), now + 5 * day).map { it.id })

        val guarded = AutoArchive.doneTodosToArchive(
            listOf(doneTodo("a", 9), doneTodo("b", 9, "locked"), doneTodo("c", 9, "viewer"), doneTodo("d", 9, viewOnly = true), doneTodo("e", 9, "withheld")),
            listOf(vault("v", 7), vault("locked", 7), vault("viewer", 7, role = "viewer"), vault("withheld", 7, withheld = true)),
            setOf("locked"), now,
        )
        assertEquals(listOf("a"), guarded.map { it.id })

        val repo = repo()
        val todo = repo.createTodo(title = "Done task", done = true)
        repo.update(todo.id, group = repo.action(), auto = true) { it.withArchived(true) }
        assertEquals("Archived automatically", Changes.describe(repo.changes().last().first))
    }

    @Test fun describesSettingsChanges() {
        val rename = SettingsChange("1", 1, "space", "v", "Work", "u", "u", "Ann", "Claude", "name", j("Old"), j("Work"))
        assertEquals(SettingsChanges.Description("Renamed the space", "Old", "Work"), SettingsChanges.describe(rename))
        val archive = SettingsChange("2", 2, "space", "v", "Work", "u", "u", "Ann", null, "archiveDoneDays", null, j(7))
        assertEquals(SettingsChanges.Description("Archive done todos", "Never", "After a week"), SettingsChanges.describe(archive))
        assertTrue("archiveDoneDays" in SettingsChanges.REVERTIBLE)
        assertTrue("encrypted" !in SettingsChanges.REVERTIBLE)
    }
}

class BackupRestoreTest {
    @Test fun aBackupRestores() = runBlocking {
        val repo = makeRepo()
        val note = repo.createNote(title = "Kept", content = Doc.fromText("Hello"))
        val data = Backup.make(listOf(personal), listOf(note))
        val other = makeRepo()
        val cards = Backup.parse(data)
        val (added, _, _) = other.importBackup(cards)
        assertEquals(1, added)
        assertEquals("Kept", other.card(note.id)?.title)
        assertEquals(1, other.importBackup(cards).third)
    }

    @Test fun cardsFromAnotherAccountGoIntoThisAccountsOwnVault() = runBlocking {
        val shared = Vault(id = "vault-team", name = "Team", owner_id = "u2", created_at = 1)
        val own = Vault(id = "vault-u1", name = "Personal", owner_id = "u1", created_at = 5)
        val repo = makeRepo(vaults = listOf(shared, own))
        repo.setMainVault("vault-u1")
        val card = Card("c-from-u3", "vault-u3", 9, false, 0, jobj("type" to j("note"), "title" to j("Mine")))
        repo.importBackup(listOf(card))
        assertEquals("vault-u1", repo.card("c-from-u3")?.vaultId)
    }

    @Test fun backupValidationRejectsMalformedAndZipBombs() {
        val badBackup = """{"format":"notes-app-backup","version":1,"vaults":"nope","cards":[]}"""
        assertFailsWith<Backup.BackupError> { Backup.parse(badBackup) }

        val bigMd = "a".repeat(11 * 1024 * 1024)
        val bomb = Backup.zip(listOf(Backup.File("notes/big.md", bigMd)))
        assertFailsWith<Backup.BackupError> { Backup.filesFromZip(bomb) }
    }
}

/** A server in memory: last write wins by `updated_at`, like the real one. */
class FakeServer : SyncApi {
    val records = mutableMapOf<String, CardRecord>()
    var seq = 0L
    var vaultList = listOf(personal)
    var reachable = true
    var goneIds = listOf<String>()
    /** How many cards a pull gives at most, and how many pulls there have been. */
    var pageSize = Int.MAX_VALUE
    var pulls = 0

    private fun put(r: CardRecord) { seq += 1; records[r.id] = r.copy(seq = seq) }

    override suspend fun push(records: List<CardRecord>): List<PushResult> {
        if (!reachable) throw ApiError.Offline()
        return records.map { local ->
            val current = this.records[local.id]
            if (current != null && current.seq != local.seq) {
                if (local.updated_at > current.updated_at) { put(local); PushResult.ClientWon(local.id, seq, current) }
                else PushResult.ServerWon(local.id, current)
            } else { put(local); PushResult.Ok(local.id, seq) }
        }
    }

    override suspend fun pull(since: Long): PullResponse {
        if (!reachable) throw ApiError.Offline()
        pulls++
        val newer = records.values.filter { it.seq > since }.sortedBy { it.seq }
        val page = newer.take(pageSize)
        return PullResponse(page, goneIds, page.lastOrNull()?.seq ?: since, newer.size > page.size)
    }

    override suspend fun vaults(): List<Vault> { if (!reachable) throw ApiError.Offline(); return vaultList }
    override suspend fun shared() = SharedResponse(emptyList(), emptyList(), listOf(CommentCount("c-talk", 2)))
    override suspend fun syncCreateVault(changes: VaultChanges): Vault {
        if (!reachable) throw ApiError.Offline()
        val id = changes.id ?: java.util.UUID.randomUUID().toString()
        vaultList.firstOrNull { it.id == id }?.let { return it }
        val v = VaultOps.newLocalVault(id, "u1", changes, 100L)
        vaultList = vaultList + v
        return v
    }
    override suspend fun syncUpdateVault(id: String, changes: VaultChanges): Vault {
        if (!reachable) throw ApiError.Offline()
        val idx = vaultList.indexOfFirst { it.id == id }
        if (idx < 0) throw ApiError.Status(404)
        val updated = VaultOps.apply(changes, vaultList[idx])
        vaultList = vaultList.mapIndexed { i, v -> if (i == idx) updated else v }
        return updated
    }
}

class SyncTest {
    @Test fun twoDevicesMeetThroughTheServer() = runBlocking {
        val server = FakeServer()
        val a = makeRepo(); val b = makeRepo()
        val syncA = SyncEngine(a, server); val syncB = SyncEngine(b, server)
        val note = a.createNote(title = "Hello")
        syncA.sync()
        assertEquals(SyncEngine.State.idle, syncA.status.value.state)
        assertEquals(0, syncA.status.value.pending)
        syncB.sync()
        assertEquals("Hello", b.card(note.id)?.title)
    }

    @Test fun aLongPullIsPutAwayAFewPagesAtOnce() = runBlocking {
        val server = FakeServer().apply { pageSize = 2 }
        val a = makeRepo(); val b = makeRepo()
        val syncB = SyncEngine(b, server)
        syncB.sync()
        repeat(5) { a.createNote(title = "n$it") }
        SyncEngine(a, server).sync()
        var changes = 0
        b.onChange = { changes++ }
        val before = server.pulls
        syncB.sync()
        assertTrue(server.pulls - before >= 3)
        assertTrue(changes < 3, "changes: $changes")
        assertEquals(5, b.allCards().count { !it.deleted })
    }

    @Test fun aConflictKeepsBothVersions() = runBlocking {
        val server = FakeServer()
        val a = makeRepo(Clock()); val b = makeRepo(Clock(5_000))
        val syncA = SyncEngine(a, server); val syncB = SyncEngine(b, server)
        val note = a.createNote(title = "Draft")
        syncA.sync(); syncB.sync()
        a.update(note.id) { it.withTitle("From A") }
        b.update(note.id) { it.withTitle("From B") }
        syncB.sync(); syncA.sync()
        assertEquals(listOf("From A (conflict copy)", "From B"), a.allCards().map { it.title }.sorted())
    }

    @Test fun offlineKeepsChangesWaiting() = runBlocking {
        val server = FakeServer().apply { reachable = false }
        val repo = makeRepo()
        val sync = SyncEngine(repo, server)
        repo.createTodo(title = "Call Mum")
        sync.sync()
        assertEquals(SyncEngine.State.offline, sync.status.value.state)
        assertEquals("Offline, 1 change waiting", sync.status.value.summary)
        server.reachable = true
        sync.sync()
        assertEquals(SyncEngine.State.idle, sync.status.value.state)
        assertEquals(0, sync.status.value.pending)
    }

    @Test fun aCardMovedOutOfReachLeavesTheDevice() = runBlocking {
        val server = FakeServer()
        val repo = makeRepo()
        val sync = SyncEngine(repo, server)
        val note = repo.createNote(title = "Moving")
        sync.sync()
        server.goneIds = listOf(note.id)
        sync.sync()
        assertNull(repo.card(note.id))
        assertEquals(mapOf("c-talk" to 2), repo.commentCounts())
    }

    @Test fun aWithheldVaultKeepsNoCards() = runBlocking {
        val server = FakeServer()
        val repo = makeRepo()
        val sync = SyncEngine(repo, server)
        repo.createNote(title = "Before the PIN")
        sync.sync()
        server.vaultList = listOf(personal.copy(withheld = true))
        sync.sync()
        assertTrue(repo.allCards().isEmpty())
        server.vaultList = listOf(personal)
        sync.sync()
        assertEquals(listOf("Before the PIN"), repo.allCards().map { it.title })
    }

    @Test fun offlineVaultCreateAndUpdateSyncsBeforeCards() = runBlocking {
        val server = FakeServer().apply { reachable = false }
        val a = makeRepo()
        val b = makeRepo()
        val syncA = SyncEngine(a, server)
        val syncB = SyncEngine(b, server)
        val v = a.createVaultLocal("u1", VaultChanges(id = "offline-vault-1", name = "Trip"))
        a.updateVaultLocal(v.id, VaultChanges(name = "Kyoto Trip"))
        val note = a.createNote(title = "Book Shinkansen", vaultId = v.id)
        syncA.sync()
        assertEquals(SyncEngine.State.offline, syncA.status.value.state)
        assertEquals(2, syncA.status.value.pending)
        server.reachable = true
        syncA.sync()
        assertEquals(SyncEngine.State.idle, syncA.status.value.state)
        assertEquals(0, syncA.status.value.pending)
        syncB.sync()
        assertEquals("Kyoto Trip", b.vaults().firstOrNull { it.id == v.id }?.name)
        assertEquals(v.id, b.card(note.id)?.vaultId)
    }

    @Test fun anEditDuringAPushThatLostIsKept() = runBlocking {
        val repo = makeRepo()
        val note = repo.createNote(title = "Mine")
        val sent = repo.pushable().first()
        repo.update(note.id) { it.withTitle("Mine, edited") }
        val server = CardRecord(note.id, "v1", 99_999, false, 4, """{"type":"note","title":"Theirs","content":{"type":"doc"},"tags":[]}""")
        assertFalse(repo.forceRemote(server, sent.updated_at))
        assertEquals("Mine, edited", repo.card(note.id)?.title)
    }

    @Test fun lockedCardsAreSealedUntilTheKeyArrives() = runBlocking {
        val secret = Vault(id = "vault-1", name = "Private", owner_id = "u1", lock = "pin", created_at = 1, encryption = CryptoTest.ENCRYPTION)
        val repo = makeRepo(Clock(), listOf(personal, secret))
        repo.applyRemote(listOf(CardRecord("card-1", "vault-1", 1, false, 1, CryptoTest.PAYLOAD)))
        val sealed = repo.card("card-1")!!
        assertTrue(sealed.sealed && sealed.title.isEmpty())
        assertNull(repo.update("card-1") { it.withTitle("x") })
        repo.keyring.set("vault-1", assertNotNull(VaultCrypto.unlock(CryptoTest.ENCRYPTION, CryptoTest.RECOVERY)))
        repo.update("card-1") { it.withTitle("Still secret") }
        val stored = repo.pushable().first()
        assertTrue(stored.payload.startsWith("e1:") && !stored.payload.contains("Still secret"))
        assertEquals("Still secret", repo.card("card-1")?.title)
    }
}

class AttachmentSweepTest {
    private fun vault(id: String, encrypted: Boolean = false) =
        Vault(id = id, name = id, owner_id = "u1", encryption = if (encrypted) jobj("version" to j(1)) else null)

    @Test fun aVaultItCantReadAllOfIsLeftAlone() {
        val vaults = listOf(vault("plain"), vault("sealedCards"), vault("noKey", true), vault("keyed", true))
        val cards = listOf(
            Card("a", "plain", 1, false, 0, jobj()),
            Card("b", "sealedCards", 1, false, 0, jobj(), sealed = true),
        )
        val unread = AttachmentSweep.unreadVaults(setOf("locked"), vaults, cards) { it == "keyed" }
        kotlin.test.assertEquals(setOf("locked", "noKey", "sealedCards"), unread)
    }

    @Test fun aPhotosOriginalIsHeldWithIt() {
        val photo = jobj("type" to j("photo"), "attrs" to jobj("id" to j("p1"), "original" to jobj("id" to j("p1-original"), "name" to j("IMG.HEIC"), "size" to j(40))))
        val card = Card("c", "v1", 1, false, 0, jobj("type" to j("note"), "content" to jobj("type" to j("doc"), "content" to jarr(listOf(photo)))))
        kotlin.test.assertEquals(listOf("p1", "p1-original"), AttachmentSweep.held(card).map { it.first })
    }

    @Test fun streamContainsAndWhenPresets() {
        fun card(content: kotlinx.serialization.json.JsonElement, loc: Boolean = false): Card {
            var p = jobj("type" to j("note"), "title" to j(""), "content" to content, "tags" to jarr(emptyList()))
            if (loc) p = p.with("location", jobj("lat" to j(25.0), "lng" to j(121.5)))
            return Card("c", "v1", 1, false, 1, p)
        }
        val videoDoc = Doc.of(listOf(Doc.fileNode("f1", "a.mp4", "video/mp4", 10)))
        val audioDoc = Doc.of(listOf(Doc.fileNode("f2", "a.m4a", "audio/mp4", 10)))
        val codeDoc = Doc.of(listOf(jobj("type" to j("paragraph"), "content" to jarr(listOf(jobj("type" to j("text"), "text" to j("x"), "marks" to jarr(listOf(jobj("type" to j("code"))))))))))
        val hiddenDoc = Doc.of(listOf(jobj("type" to j("paragraph"), "content" to jarr(listOf(jobj("type" to j("text"), "text" to j("s"), "marks" to jarr(listOf(jobj("type" to j("hidden"))))))))))
        val checkDoc = Doc.of(listOf(jobj("type" to j("taskList"), "content" to jarr(listOf(jobj("type" to j("taskItem"), "attrs" to jobj("checked" to j(false))))))))
        val entryDoc = Doc.of(listOf(jobj("type" to j("paragraph"), "content" to jarr(listOf(jobj("type" to j("cardLink"), "attrs" to jobj("id" to j("other"), "label" to j("Other"))))))))

        assertTrue(Stream.contains(card(videoDoc), StreamFilter.Contains.video))
        assertFalse(Stream.contains(card(videoDoc), StreamFilter.Contains.audio))
        assertTrue(Stream.contains(card(audioDoc), StreamFilter.Contains.audio))
        assertTrue(Stream.contains(card(codeDoc), StreamFilter.Contains.code))
        assertTrue(Stream.contains(card(hiddenDoc), StreamFilter.Contains.hidden))
        assertTrue(Stream.contains(card(checkDoc), StreamFilter.Contains.checklist))
        assertTrue(Stream.contains(card(entryDoc), StreamFilter.Contains.entry))
        assertTrue(Stream.contains(card(Doc.empty, loc = true), StreamFilter.Contains.location))
        assertFalse(Stream.contains(card(Doc.empty), StreamFilter.Contains.location))

        assertEquals("2026-02-28" to "2026-02-28", Stream.whenRange("yesterday", "2026-03-01"))
        assertEquals("2026-03-01" to "2026-03-15", Stream.whenRange("this-month", "2026-03-15"))
        assertEquals("2026-02-01" to "2026-02-28", Stream.whenRange("last-month", "2026-03-15"))
        assertEquals("2026-01-01" to "2026-03-15", Stream.whenRange("this-year", "2026-03-15"))
        assertEquals("2025-01-01" to "2025-12-31", Stream.whenRange("last-year", "2026-03-15"))

        assertEquals("2026-11-03" to "2026-11-09", Stream.spanRange("2026-11-03", 1, DateSpanUnit.week, DateSpanSide.starting))
        assertEquals("2026-11-03" to "2026-11-09", Stream.spanRange("2026-11-09", 1, DateSpanUnit.week, DateSpanSide.ending))
        assertEquals("2026-11-02" to "2026-11-16", Stream.spanRange("2026-11-09", 1, DateSpanUnit.week, DateSpanSide.around))
        assertEquals(DateSpanSide.ending, Stream.spanSide("2026-11-09", 1, DateSpanUnit.week, "2026-11-09"))
        assertEquals(DateSpanSide.starting, Stream.spanSide("2026-11-01", 1, DateSpanUnit.week, "2026-11-09"))
    }

    @Test fun photoFactsMediaEntryAndPatch() {
        val photoNode = jobj(
            "type" to j("photo"),
            "attrs" to jobj(
                "id" to j("p1"),
                "width" to j(1200),
                "height" to j(800),
                "taken" to j("2024-05-03T14:22:10+09:00"),
                "favorite" to j(true),
                "camera" to jobj("make" to j("Apple"), "model" to j("iPhone 15 Pro"), "f" to j(1.8), "exposure" to j(0.0083333), "iso" to j(50), "focal" to j(6.9), "focal35" to j(24)),
                "original" to jobj("id" to j("p1-original"), "name" to j("IMG_0001.HEIC"), "mime" to j("image/heic"), "size" to j(3_400_000L), "width" to j(4032), "height" to j(3024)),
                "motion" to jobj("id" to j("p1-motion"), "mime" to j("video/mp4"), "size" to j(900_000L)),
                "edited" to j("p1-edited"),
            ),
        )
        var card = Card("c1", "v1", 1, false, 1, jobj(
            "type" to j("note"),
            "title" to j(""),
            "media" to j("photo"),
            "batch" to j("b1"),
            "content" to jobj("type" to j("doc"), "content" to jarr(listOf(photoNode, jobj("type" to j("paragraph"), "content" to jarr(listOf(jobj("type" to j("text"), "text" to j("Tokyo sunset")))))))),
            "tags" to jarr(emptyList()),
        ))
        val facts = PhotoMeta.mediaFactsIn(card, "p1")!!
        assertEquals("2024-05-03T14:22:10+09:00", facts.taken)
        assertTrue(facts.favorite)
        assertEquals("p1-original", facts.original?.id)
        assertEquals("p1-motion", facts.motion?.id)
        assertEquals("p1-edited", facts.edited)
        assertEquals(listOf("p1-original", "p1-motion", "p1-edited"), Doc.photoOriginalIds(card.content))
        assertEquals("ƒ/1.8 · 1/120 s · ISO 50 · 6.9 mm (24 mm)", PhotoInfo.exposureLine(facts.camera!!))
        assertEquals("12.2 MP", PhotoInfo.megapixels(4032, 3024))
        assertEquals("2024-05-03", PhotoInfo.shotAt(facts, card).first)
        assertEquals("2024-05-03T14:22:00+09:00", PhotoInfo.formatTakenFields("2024-05-03", "14:22", "+09:00"))

        assertTrue(MediaEntry.isPureMedia(card))
        // One from before entries said what they were is one too when it's an attachment alone, without a word.
        val older = { words: Boolean -> Card("c2", "v1", 1, false, 1, jobj(
            "type" to j("note"), "title" to j(""), "tags" to jarr(listOf(j("home"))),
            "content" to jobj("type" to j("doc"), "content" to jarr(listOf(photoNode) + if (words) listOf(jobj("type" to j("paragraph"), "content" to jarr(listOf(jobj("type" to j("text"), "text" to j("The view")))))) else listOf(jobj("type" to j("paragraph"))))),
        )) }
        assertEquals("photo", MediaEntry.mediaKind(older(false)))
        assertEquals(null, MediaEntry.mediaKind(older(true)))
        assertEquals("Tokyo sunset", MediaEntry.photoCaptionIn(card, "p1"))
        card = card.withContent(MediaEntry.withMediaCaption(card, "Shibuya dusk")!!)
        assertEquals("Shibuya dusk", MediaEntry.photoCaptionIn(card, "p1"))

        card = MediaPatch.apply(card, "p1", mapOf("favorite" to j(false), "taken" to j("2024-05-04T09:00:00+09:00")))!!
        val after = PhotoMeta.mediaFactsIn(card, "p1")!!
        assertFalse(after.favorite)
        assertEquals("2024-05-04T09:00:00+09:00", after.taken)
        assertEquals("p1-original", after.original?.id)
    }

    @Test fun deleteSpaceBuiltInsAndSettingsHistory() = runBlocking {
        for (prefix in listOf("vault-", "notes-", "diary-", "reports-")) {
            assertTrue(Vault("${prefix}u1", "Built-in", "u1").isBuiltIn("u1"))
            assertFalse(Vault("${prefix}u2", "Other", "u2").isBuiltIn("u1"))
        }
        assertFalse(Vault("custom-1", "Trip", "u1").isBuiltIn("u1"))

        val desc = SettingsChanges.describe(
            SettingsChange("s1", 100L, "account", null, null, "u1", "u1", "Me", null, "space_deleted", j("Bake club"), null),
        )
        assertEquals("Deleted a space", desc.what)
        assertEquals("Bake club", desc.from)
        assertNull(desc.to)

        // VaultChatSettings preserves telegram metadata through normalized().
        val tg = VaultChatSettings(telegram = TelegramSpaceLink(chat = "123", me = "u1", personal = true))
        assertEquals(tg, tg.normalized())

        // ServerApi.deleteVault calls DELETE /api/vaults/{id} with optional ?files=1.
        val seen = mutableListOf<Pair<String, String>>()
        val api = ServerApi("https://example.test", "tok", transport = Transport { req ->
            seen += req.method to req.url
            HttpResponse(200, """{"deleted":true,"files":2}""".toByteArray())
        })
        val res1 = api.deleteVault("v-99", fromDrive = false)
        assertTrue(res1.deleted)
        val res2 = api.deleteVault("v-99", fromDrive = true)
        assertEquals(2, res2.files)
        assertEquals(
            listOf("DELETE" to "https://example.test/api/vaults/v-99", "DELETE" to "https://example.test/api/vaults/v-99?files=1"),
            seen,
        )

        // Dropping pending ops clears queued creates/updates for a deleted vault.
        val repo = makeRepo()
        val offline = repo.createVaultLocal("u1", VaultChanges(name = "Temp"))
        assertTrue(repo.pendingVaultOps().any { it.id == offline.id })
        repo.dropPendingVaultOps(offline.id)
        assertFalse(repo.pendingVaultOps().any { it.id == offline.id })
    }

    @Test fun scheduledSyncCompletesWithoutSelfCancelling() = runBlocking {
        val repo = makeRepo()
        val server = FakeServer()
        val engine = SyncEngine(repo, server)
        val note = repo.createNote(title = "Debounced note")

        engine.schedule(this, afterMs = 20L)
        val deadline = System.currentTimeMillis() + 3_000L
        while (System.currentTimeMillis() < deadline &&
            (engine.status.value.lastSyncedAt == null || engine.status.value.state != SyncEngine.State.idle)
        ) {
            kotlinx.coroutines.delay(15L)
        }
        assertEquals(SyncEngine.State.idle, engine.status.value.state)
        assertNotNull(engine.status.value.lastSyncedAt)
        assertTrue(note.id in server.records)
        assertEquals(0, repo.pendingCount())

        // In-flight debounced sync must NOT be cancelled by a concurrent schedule() or explicit sync().
        val enteredPush = kotlinx.coroutines.CompletableDeferred<Unit>()
        val releasePush = kotlinx.coroutines.CompletableDeferred<Unit>()
        var cancelledPush = false
        val slowApi = object : SyncApi by server {
            override suspend fun push(records: List<CardRecord>): List<PushResult> {
                if (!enteredPush.isCompleted) {
                    enteredPush.complete(Unit)
                    try {
                        releasePush.await()
                    } catch (e: kotlinx.coroutines.CancellationException) {
                        cancelledPush = true
                        throw e
                    }
                }
                return server.push(records)
            }
        }
        val slowEngine = SyncEngine(repo, slowApi)
        val note2 = repo.createNote(title = "Concurrent edit")
        slowEngine.schedule(this, afterMs = 10L)
        enteredPush.await()
        // Concurrent schedule() + manual sync() while the debounced sync is mid-push:
        slowEngine.schedule(this, afterMs = 500L)
        val manualSync = launch { slowEngine.sync() }
        kotlinx.coroutines.delay(25L)
        releasePush.complete(Unit)
        manualSync.join()
        assertFalse(cancelledPush, "In-flight debounced sync must not be cancelled by concurrent schedule()/sync()")
        assertEquals(SyncEngine.State.idle, slowEngine.status.value.state)
        assertTrue(note2.id in server.records)
    }

    @Test fun lockedNewEncryptedCardRemainsPushableAndDecryptionRequiresKey() = runBlocking {
        val enc = VaultKeys.create("1234", VaultKeys.Kdf(memory = 64, iterations = 1, parallelism = 1))
        val secretVault = Vault(id = "v-e2ee", name = "Secret", owner_id = "u1", lock = "pin", encryption = enc.encryption, created_at = 2L)
        val repo = makeRepo(vaults = listOf(personal, secretVault))
        repo.keyring.set(secretVault.id, enc.key)
        val created = repo.createNote(title = "Top secret", vaultId = secretVault.id)

        // Lock vault before first push (seq == 0): ciphertext must stay pushable, never treated as blank.
        repo.keyring.forget(secretVault.id)
        val pushable = repo.pushable()
        assertTrue(pushable.any { it.id == created.id && VaultCrypto.isEncrypted(it.payload) })
        assertEquals(1, repo.pendingCount())

        // Mark synced (seq = 5): decryptedVaultPayloads without key must throw Locked, never return empty.
        repo.markSynced(created.id, created.updatedAt, seq = 5L)
        assertFailsWith<Keyring.Locked> { repo.decryptedVaultPayloads(secretVault.id) }

        // With explicit captured key, decryption succeeds even while keyring is locked.
        val payloads = repo.decryptedVaultPayloads(secretVault.id, enc.key)
        assertEquals(1, payloads.size)
        assertTrue("Top secret" in payloads.first().payload)
    }

    @Test fun monotonicUpdatedAtAndRestoreFieldsAndVaultOpOverlay() = runBlocking {
        // Frozen clock: same-ms update, rewrite, revert, takeBack must still strictly increase updatedAt.
        var fixedTime = 10_000L
        val store = MemoryStore()
        store.putVaults(listOf(personal))
        val repo = Repository(store, now = { fixedTime })
        val created = repo.createNote(title = "v1")
        val u1 = repo.update(created.id) { it.withTitle("v2") }!!
        assertTrue(u1.updatedAt > created.updatedAt)
        fixedTime = 5_000L // clock step backwards
        repo.rewrite(created.id) { it.withTitle("v3") }
        val u2 = repo.card(created.id)!!
        assertTrue(u2.updatedAt > u1.updatedAt)
        repo.undo()
        val u3 = repo.card(created.id)!!
        assertTrue(u3.updatedAt > u2.updatedAt)

        // putVaults resets cursor for newly discovered non-withheld vaults.
        repo.setCursor(99L)
        repo.putVaults(listOf(Vault("v-brand-new", "Brand New", "u1", created_at = 3L)))
        assertEquals(0L, repo.cursor())

        // finishVaultOp preserves concurrent archived_at and encryption edits when applying saved server vault.
        val enc = VaultKeys.create("4321", VaultKeys.Kdf(memory = 64, iterations = 1, parallelism = 1))
        repo.updateVaultLocal(personal.id, VaultChanges(name = "Renamed"))
        val inFlight = repo.pendingVaultOps().single()
        repo.updateVaultLocal(personal.id, VaultChanges(encryption = enc.encryption, archived_at = 555_000L))
        val serverSaved = personal.copy(name = "Renamed")
        repo.finishVaultOp(inFlight, saved = serverSaved)
        val merged = repo.vaults().first { it.id == personal.id }
        assertTrue(merged.isEncrypted)
        assertTrue(repo.keyring.isEncrypted(personal.id))
        assertEquals(555_000L, merged.archived_at)
        val remaining = repo.pendingVaultOps().single()
        assertEquals(555_000L, remaining.changes?.archived_at)
        assertNotNull(remaining.changes?.encryption)

        // Card.restoreFields keeps waiting/completedAt/media/batch and clears cross-type stale fields.
        val todo = Card(
            id = "t1", vaultId = personal.id, updatedAt = 1L, deleted = false, seq = 1L,
            payload = jobj(
                "type" to j("todo"), "title" to j("Ship"), "content" to Doc.empty, "tags" to jstrings(emptyList()),
                "status" to j("done"), "waiting" to j(true), "completedAt" to j(777L),
                "media" to j("photo"), "batch" to j("b1"),
            ),
        )
        val todoPatch = todo.restoreFields()
        assertEquals(true, todoPatch["waiting"].bool)
        assertEquals(777L, todoPatch["completedAt"].long)
        assertEquals("photo", todoPatch["media"].str)
        assertEquals("b1", todoPatch["batch"].str)
        assertEquals(kotlinx.serialization.json.JsonNull, todoPatch["stack"])

        val plainNote = Card(
            id = "t1", vaultId = personal.id, updatedAt = 2L, deleted = false, seq = 2L,
            payload = jobj("type" to j("note"), "title" to j("Note"), "content" to Doc.empty, "tags" to jstrings(emptyList())),
        )
        val notePatch = plainNote.restoreFields()
        assertEquals(kotlinx.serialization.json.JsonNull, notePatch["status"])
        assertEquals(kotlinx.serialization.json.JsonNull, notePatch["waiting"])
        assertEquals(kotlinx.serialization.json.JsonNull, notePatch["completedAt"])
        assertEquals(kotlinx.serialization.json.JsonNull, notePatch["stack"])
    }
}
