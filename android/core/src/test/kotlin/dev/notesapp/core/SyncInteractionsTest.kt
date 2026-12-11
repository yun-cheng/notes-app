package dev.notesapp.core

import kotlinx.coroutines.runBlocking
import kotlin.random.Random
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

/**
 * Property/fuzz tests inspired by web's `sync/interactions.test.ts`:
 * runs seeded random sequences of two-device edits, offline periods, push conflicts, and vault access changes
 * to verify convergence, conflict-copy preservation, and E2EE secrecy invariants.
 */
class SyncInteractionsTest {
    private class TwoDeviceServer {
        var seq = 0L
        val vaults = linkedMapOf(
            "vault-u1" to Vault(id = "vault-u1", name = "Personal", owner_id = "u1", created_at = 1L),
            "notes-u1" to Vault(id = "notes-u1", name = "Quick notes", owner_id = "u1", created_at = 1L),
        )
        val records = linkedMapOf<String, CardRecord>()
        val gone = mutableListOf<String>()
        val accessGrants = mutableMapOf<String, MutableSet<String>>() // userId -> accessible vaultIds

        fun grant(userId: String, vaultId: String) {
            accessGrants.getOrPut(userId) { mutableSetOf("vault-u1", "notes-u1") }.add(vaultId)
        }

        fun revoke(userId: String, vaultId: String) {
            accessGrants.getOrPut(userId) { mutableSetOf("vault-u1", "notes-u1") }.remove(vaultId)
        }

        fun clientFor(userId: String, online: () -> Boolean): SyncApi = object : SyncApi {
            private val allowed get() = accessGrants[userId] ?: setOf("vault-u1", "notes-u1")

            override suspend fun vaults(): List<Vault> {
                if (!online()) throw ApiError.Offline()
                return vaults.values.filter { it.id in allowed }
            }

            override suspend fun shared() = SharedResponse(emptyList())

            override suspend fun pull(since: Long): PullResponse {
                if (!online()) throw ApiError.Offline()
                val recs = records.values.filter { it.seq > since && it.vault_id in allowed }
                return PullResponse(records = recs, gone = gone.toList(), next = seq, more = false)
            }

            override suspend fun push(records: List<CardRecord>): List<PushResult> {
                if (!online()) throw ApiError.Offline()
                return records.map { rec ->
                    if (rec.vault_id !in allowed || vaults[rec.vault_id]?.withheld == true) {
                        PushResult.Refused(rec.id)
                    } else {
                        val existing = this@TwoDeviceServer.records[rec.id]
                        if (existing != null && existing.updated_at > rec.updated_at) {
                            PushResult.ServerWon(rec.id, existing)
                        } else if (existing != null && rec.updated_at == existing.updated_at && rec.payload != existing.payload) {
                            seq++
                            val stored = rec.copy(seq = seq)
                            this@TwoDeviceServer.records[rec.id] = stored
                            PushResult.ClientWon(rec.id, seq, existing)
                        } else {
                            seq++
                            this@TwoDeviceServer.records[rec.id] = rec.copy(seq = seq)
                            PushResult.Ok(rec.id, seq)
                        }
                    }
                }
            }
        }
    }

    @Test
    fun randomizedOfflineEditsAndConflictsConvergeAcrossTwoDevices() = runBlocking {
        for (seed in 1..15) {
            val rng = Random(seed)
            var now = 10_000L
            var idGen = 0
            val server = TwoDeviceServer()
            val storeA = MemoryStore()
            val storeB = MemoryStore()
            var onlineA = true
            var onlineB = true

            val repoA = Repository(storeA, now = { ++now; now }, newId = { "a-${++idGen}" })
            val repoB = Repository(storeB, now = { ++now; now }, newId = { "b-${++idGen}" })
            val engineA = SyncEngine(repoA, server.clientFor("u1") { onlineA })
            val engineB = SyncEngine(repoB, server.clientFor("u1") { onlineB })

            engineA.sync()
            engineB.sync()

            val trackedTitles = mutableSetOf<String>()
            repeat(24) { step ->
                val targetRepo = if (rng.nextBoolean()) repoA else repoB
                val live = targetRepo.allCards().filter { !it.deleted && it.type != CardType.tag }
                when (rng.nextInt(5)) {
                    0 -> {
                        val title = "Seed$seed-Step$step"
                        trackedTitles.add(title)
                        targetRepo.createNote(title = title, vaultId = if (rng.nextBoolean()) "notes-u1" else "vault-u1")
                    }
                    1 -> if (live.isNotEmpty()) {
                        val pick = live[rng.nextInt(live.size)]
                        val newTitle = "${pick.title}-e$step"
                        trackedTitles.add(newTitle)
                        targetRepo.update(pick.id) { it.withTitle(newTitle) }
                    }
                    2 -> if (live.isNotEmpty()) {
                        val pick = live[rng.nextInt(live.size)]
                        targetRepo.setDeleted(pick.id, true)
                    }
                    3 -> {
                        onlineA = rng.nextBoolean()
                        onlineB = rng.nextBoolean()
                        if (onlineA) engineA.sync()
                        if (onlineB) engineB.sync()
                    }
                    4 -> {
                        // Force simultaneous edit on both sides for a random existing card.
                        val liveA = repoA.allCards().filter { !it.deleted }
                        val liveB = repoB.allCards().filter { !it.deleted }
                        val sharedIds = liveA.map { it.id }.intersect(liveB.map { it.id }.toSet())
                        if (sharedIds.isNotEmpty()) {
                            val id = sharedIds.first()
                            repoA.update(id) { it.withTitle("RaceA-$step") }
                            repoB.update(id) { it.withTitle("RaceB-$step") }
                        }
                    }
                }
            }

            // Bring both devices online and sync twice so any newly created conflict copies also propagate both ways.
            onlineA = true
            onlineB = true
            engineA.sync()
            engineB.sync()
            engineA.sync()
            engineB.sync()

            assertFalse(repoA.hasUnsent(), "seed=$seed repoA still had unsent changes")
            assertFalse(repoB.hasUnsent(), "seed=$seed repoB still had unsent changes")

            val finalA = repoA.allCards().associate { it.id to (it.title to it.deleted) }
            val finalB = repoB.allCards().associate { it.id to (it.title to it.deleted) }
            assertEquals(finalA, finalB, "seed=$seed devices failed to converge")
        }
    }

    @Test
    fun accessRevocationNeverLeaksSealedCardsAcrossRetries() = runBlocking {
        var now = 5_000L
        var ids = 0
        val server = TwoDeviceServer()
        val encKeys = VaultKeys.create("1234", VaultKeys.Kdf(memory = 64, iterations = 1, parallelism = 1))
        val plainVault = Vault(id = "v-shared-plain", name = "Team", owner_id = "u2", created_at = 2L, role = "editor")
        val encVault = Vault(id = "v-shared-enc", name = "Secret", owner_id = "u2", created_at = 3L, role = "editor", lock = "pin", encryption = encKeys.encryption)
        server.vaults[plainVault.id] = plainVault
        server.vaults[encVault.id] = encVault
        server.grant("u1", plainVault.id)
        server.grant("u1", encVault.id)

        val repo = Repository(MemoryStore(), now = { ++now; now }, newId = { "c-${++ids}" })
        var online = true
        val engine = SyncEngine(repo, server.clientFor("u1") { online })
        engine.sync()
        repo.keyring.set(encVault.id, encKeys.key)

        // Create offline dirty cards in both vaults.
        online = false
        repo.createNote(title = "Plain unsaved", vaultId = plainVault.id)
        repo.createNote(title = "Sealed secret", vaultId = encVault.id)

        // Server revokes plainVault and marks encVault withheld before device comes back online.
        server.revoke("u1", plainVault.id)
        server.vaults[encVault.id] = encVault.copy(withheld = true)
        online = true
        engine.sync()
        engine.sync()

        val cards = repo.allCards()
        assertTrue(cards.any { it.vaultId == "vault-u1" && it.title == "Plain unsaved (rescued copy)" })
        assertFalse(cards.any { "Sealed secret" in it.title && !it.sealed })
        assertFalse(server.records.values.any { "Sealed secret" in it.payload })
    }
}
