package dev.notesapp.core

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class BoardAndArchiveDomainTest {
    private fun makeCard(
        id: String,
        type: CardType = CardType.todo,
        title: String = id,
        tags: List<String> = emptyList(),
        done: Boolean = false,
        waiting: Boolean = false,
        repeat: Repeat? = null,
        due: String? = null,
        updatedAt: Long = 1_000L,
        archived: Boolean = false,
        vaultId: String = "v1",
        position: Double? = null,
    ): Card {
        var f = jobj(
            "type" to j(type.name),
            "title" to j(title),
            "content" to Doc.empty,
            "tags" to jstrings(tags),
            "createdAt" to j(1_000L),
        )
        if (type == CardType.todo) {
            f = f.with("status", j(if (done) "done" else "open"))
            if (waiting) f = f.with("waiting", j(true))
            repeat?.let { f = f.with("repeat", it.json) }
            due?.let { f = f.with("due", j(it)) }
        }
        if (archived) f = f.with("archived", j(true))
        position?.let { f = f.with("position", j(it)) }
        return Card(id = id, vaultId = vaultId, updatedAt = updatedAt, deleted = false, seq = 1L, payload = f)
    }

    private fun makeTag(id: String, title: String, extra: Map<String, kotlinx.serialization.json.JsonElement> = emptyMap()): Card {
        var f = jobj("type" to j("tag"), "title" to j(title), "pinned" to j(false), "createdAt" to j(100L))
        for ((k, v) in extra) f = f.with(k, v)
        return Card(id = id, vaultId = "v1", updatedAt = 100L, deleted = false, seq = 1L, payload = f)
    }

    @Test
    fun stateColumnsAndRepeatingTodoMoveWorkCorrectly() {
        val tOpen = makeCard("t1", title = "Open task")
        val tWait = makeCard("t2", title = "Waiting task", waiting = true)
        val tRepeat = makeCard("t3", title = "Weekly review", due = "2026-12-10", repeat = Repeat(Repeat.Unit.week, 1))

        val cols = Board.stateColumns(listOf(tOpen, tWait, tRepeat).map { StreamItem(it, "2026-12-10", it.createdAt) })
        assertEquals(listOf("t1", "t3"), cols[0].items.map { it.card.id })
        assertEquals(listOf("t2"), cols[1].items.map { it.card.id })
        assertTrue(cols[2].items.isEmpty())

        // Moving a repeating todo to Done advances its due date instead of staying marked done.
        val movedRepeat = Board.stateMove(tRepeat, Board.TodoState.done, today = "2026-12-10", at = 9_000L, groups = emptyList())
        assertFalse(movedRepeat.isDone)
        assertEquals("2026-12-17", movedRepeat.due)

        // Moving open todo to Waiting toggles waiting cleanly; moving to Done marks completedAt.
        val waited = Board.stateMove(tOpen, Board.TodoState.waiting, today = "2026-12-10", at = 9_000L, groups = emptyList())
        assertTrue(waited.waiting)
        val finished = Board.stateMove(waited, Board.TodoState.done, today = "2026-12-10", at = 9_500L, groups = emptyList())
        assertTrue(finished.isDone)
        assertFalse(finished.waiting)
    }

    @Test
    fun groupMoveIntoDoneTagCompletesTodoAndReordersPositionsCleanly() {
        val groupTag = makeTag("g1", "Status", mapOf("choice" to j("one"), "members" to jstrings(listOf("m1", "m2"))))
        val mOpen = makeTag("m1", "Doing")
        val mDone = makeTag("m2", "Done")
        val groups = TagGroups(listOf(groupTag, mOpen, mDone))
        val group = groups.groups.single()

        val c1 = makeCard("c1", tags = listOf("m1"), position = 100.0)
        val c2 = makeCard("c2", tags = listOf("m1"), position = 200.0)
        val cols = Board.columns(listOf(c1, c2).map { StreamItem(it, "2026-12-10", it.createdAt) }, group)
        assertEquals(listOf("m1", "m2"), cols.drop(1).map { it.key })

        val movedDone = Board.groupMove(c1, group, from = "m1", to = "m2", today = "2026-12-10", at = 5_000L)
        assertTrue(movedDone.isDone)
        assertTrue("m2" in movedDone.tags && "m1" !in movedDone.tags)

        val placed = Board.place(c2, index = 0, others = listOf(c1))
        assertTrue(placed["c2"]!! < c1.position!!)
    }

    @Test
    fun autoArchiveOnlySelectsOldDoneUnlockedTodos() {
        val dayMs = AutoArchive.DAY_MS
        val now = 20L * dayMs
        val autoVault = Vault(id = "v-auto", name = "Projects", owner_id = "u1", created_at = 1L, chat = VaultChatSettings(archiveDoneDays = 7))
        val lockedVault = Vault(id = "v-locked", name = "Secret", owner_id = "u1", created_at = 1L, lock = "pin", chat = VaultChatSettings(archiveDoneDays = 1))

        val dueDone = makeCard("due", done = true, updatedAt = now - 8 * dayMs, vaultId = "v-auto")
        val freshDone = makeCard("fresh", done = true, updatedAt = now - 2 * dayMs, vaultId = "v-auto")
        val openOld = makeCard("open", done = false, updatedAt = now - 20 * dayMs, vaultId = "v-auto")
        val inLocked = makeCard("locked", done = true, updatedAt = now - 20 * dayMs, vaultId = "v-locked")

        val result = AutoArchive.doneTodosToArchive(listOf(dueDone, freshDone, openOld, inLocked), listOf(autoVault, lockedVault), locked = setOf("v-locked"), now = now)
        assertEquals(listOf("due"), result.map { it.id })
    }
}
