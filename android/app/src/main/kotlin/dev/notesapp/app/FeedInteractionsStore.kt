package dev.notesapp.app

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.setValue
import dev.notesapp.core.Card
import dev.notesapp.core.ConfiguredFeedSource
import dev.notesapp.core.FeedCardAi
import dev.notesapp.core.FeedTasteProfile
import dev.notesapp.core.ServerApi
import dev.notesapp.core.Vault
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred

/**
 * Per-account reactive store for Feed interactions (`votes` / Likes, `saved` bookmarks),
 * taste profile / AI enrichments (for `For You` scoring), cross-space `configuredSources`,
 * and remembered `#1 For You` post IDs (for Feed Space sidebar preview sync),
 * matching Web's `src/ui/feedInteractions.ts`.
 *
 * All per-card vote/save mutations are strictly FIFO-serialized per card (allocated atomically
 * with their monotonic sequence number) with optimistic UI updates and confirmed-state rollback
 * on server error or cancellation. Hydration is scoped per space (`vaultId`) to avoid multi-space
 * enrichment starvation. Cleared on sign-out/account switch and fail-closed evicted on lock/restriction.
 */
object FeedInteractionsStore {
    private const val MAX_REMEMBERED_TOP = 64

    private class AccountState(val generation: Long) {
        val hydratedScopes = HashSet<String>()
        val inflightScopes = HashMap<String, CompletableDeferred<Boolean>>()
        val inflightForcedScopes = HashSet<String>()
        var profileEpoch: Long = 0L
        var evictionEpoch: Long = 0L
        val vaultEvictionEpoch = HashMap<String, Long>()
        val votes = HashMap<String, Int>()
        val confirmedVotes = HashMap<String, Int>()
        val saved = HashMap<String, Long>()
        val confirmedSaved = HashMap<String, Long>()
        val cardVaults = HashMap<String, String>()
        val cardAiById = HashMap<String, FeedCardAi>()
        var profile: FeedTasteProfile = FeedTasteProfile()
        var configuredSources: List<ConfiguredFeedSource> = emptyList()
        var aiAvailable: Boolean = false
        val voteSeq = HashMap<String, Long>()
        val saveSeq = HashMap<String, Long>()
        val inflightVotes = HashMap<String, Int>()
        val inflightSaves = HashMap<String, Int>()
        val cardTail = HashMap<String, CompletableDeferred<Unit>>()
        val topFeedCardByVault = LinkedHashMap<String, String>()
    }

    private val lock = Any()
    private var nextGeneration: Long = 1L
    private val states = HashMap<String, AccountState>()

    /** Compose-observable revision bumped whenever any account's interaction state changes. */
    var version by mutableIntStateOf(0)
        private set

    /**
     * Compose-observable revision bumped ONLY on hydration or explicit settings profile saves/resets
     * (never on Like/Save taps), so `For You` card order stays frozen while tapping Like mid-scroll.
     */
    var explicitProfileVersion by mutableIntStateOf(0)
        private set

    /** Compose-observable revision bumped only when remembered top Feed Space preview IDs change. */
    var topPreviewVersion by mutableIntStateOf(0)
        private set

    private fun stateOf(accountId: String): AccountState =
        states.getOrPut(accountId) { AccountState(nextGeneration++) }

    /**
     * Eligibility gate for in-app Like / Save bookmark mutations (matches Web's `canInteractWithFeedCard`).
     * Strictly blocks view-only, unsynced (`seq <= 0`), deleted/archived/template, encrypted, PIN-locked,
     * personal-PIN, hidden, `members_need_pin`, withheld, or Cloud-AI-disabled spaces.
     */
    fun canInteractWithFeedCard(card: Card?, vault: Vault?, viewOnly: Boolean): Boolean {
        if (viewOnly || card == null || card.feed == null) return false
        if (card.deleted || card.archived || card.template || card.seq <= 0L) return false
        return vault != null && vault.id == card.vaultId && vault.allowsOpenCloudAi
    }

    fun voteOf(accountId: String?, cardId: String): Int {
        if (accountId.isNullOrBlank() || accountId == "local") return 0
        synchronized(lock) { return states[accountId]?.votes?.get(cardId) ?: 0 }
    }

    fun isSaved(accountId: String?, cardId: String): Boolean {
        if (accountId.isNullOrBlank() || accountId == "local") return false
        synchronized(lock) { return states[accountId]?.saved?.containsKey(cardId) == true }
    }

    fun savedIds(accountId: String?): Set<String> {
        if (accountId.isNullOrBlank() || accountId == "local") return emptySet()
        synchronized(lock) { return states[accountId]?.saved?.keys?.toSet() ?: emptySet() }
    }

    fun votesSnapshot(accountId: String?): Map<String, Int> {
        if (accountId.isNullOrBlank() || accountId == "local") return emptyMap()
        synchronized(lock) { return states[accountId]?.votes?.toMap() ?: emptyMap() }
    }

    fun profileOf(accountId: String?): FeedTasteProfile {
        if (accountId.isNullOrBlank() || accountId == "local") return FeedTasteProfile()
        synchronized(lock) { return states[accountId]?.profile ?: FeedTasteProfile() }
    }

    fun cardAiSnapshot(accountId: String?): Map<String, FeedCardAi> {
        if (accountId.isNullOrBlank() || accountId == "local") return emptyMap()
        synchronized(lock) { return states[accountId]?.cardAiById?.toMap() ?: emptyMap() }
    }

    fun configuredSourcesOf(accountId: String?): List<ConfiguredFeedSource> {
        if (accountId.isNullOrBlank() || accountId == "local") return emptyList()
        synchronized(lock) { return states[accountId]?.configuredSources ?: emptyList() }
    }

    fun rememberedTopFeedCard(accountId: String?, vaultId: String): String? {
        if (accountId.isNullOrBlank() || accountId == "local") return null
        synchronized(lock) { return states[accountId]?.topFeedCardByVault?.get(vaultId) }
    }

    fun rememberTopFeedCard(accountId: String?, vaultId: String, cardId: String?) {
        if (accountId.isNullOrBlank() || accountId == "local" || vaultId.isBlank()) return
        var changed = false
        synchronized(lock) {
            val st = stateOf(accountId)
            val prev = st.topFeedCardByVault[vaultId]
            if (cardId.isNullOrBlank()) {
                if (prev != null) {
                    st.topFeedCardByVault.remove(vaultId)
                    changed = true
                }
            } else if (prev != cardId) {
                st.topFeedCardByVault.remove(vaultId)
                st.topFeedCardByVault[vaultId] = cardId
                while (st.topFeedCardByVault.size > MAX_REMEMBERED_TOP) {
                    val oldest = st.topFeedCardByVault.entries.firstOrNull()?.key ?: break
                    st.topFeedCardByVault.remove(oldest)
                }
                changed = true
            }
        }
        if (changed) topPreviewVersion++
    }

    fun updateProfile(accountId: String?, profile: FeedTasteProfile, explicit: Boolean = true) {
        if (accountId.isNullOrBlank() || accountId == "local") return
        synchronized(lock) {
            val st = stateOf(accountId)
            st.profile = profile
            st.profileEpoch++
        }
        version++
        if (explicit) explicitProfileVersion++
    }

    fun putCardAiBatch(accountId: String?, items: List<FeedCardAi>) {
        if (accountId.isNullOrBlank() || accountId == "local" || items.isEmpty()) return
        var added = false
        synchronized(lock) {
            val st = stateOf(accountId)
            for (ai in items) {
                if (ai.cardId.isBlank()) continue
                st.cardAiById[ai.cardId] = ai
                if (ai.vaultId.isNotBlank()) st.cardVaults[ai.cardId] = ai.vaultId
                added = true
            }
        }
        if (added) version++
    }

    /** Marks all scopes stale so the next `ensureHydrated` re-fetches server state. */
    fun invalidateHydration(accountId: String?) {
        if (accountId.isNullOrBlank() || accountId == "local") return
        synchronized(lock) {
            states[accountId]?.hydratedScopes?.clear()
        }
    }

    /**
     * Lazily hydrates votes, saved bookmarks, profile, enrichments, and `configuredSources`
     * via `GET /api/feeds/digest` scoped to [vaultId] (or `"all"` when null).
     */
    suspend fun ensureHydrated(
        accountId: String?,
        api: ServerApi,
        vaultId: String? = null,
        force: Boolean = false,
        vaultIdOfCard: ((String) -> String?)? = null,
        isVaultAllowed: ((String) -> Boolean)? = null,
    ) {
        if (accountId.isNullOrBlank() || accountId == "local") return
        val scopeKey = vaultId?.takeIf { it.isNotBlank() } ?: "all"
        var needForcedRefetch = force
        var evictionRetries = 0
        while (true) {
            val existingDeferred: CompletableDeferred<Boolean>?
            val existingWasForced: Boolean
            val ownedDeferred: CompletableDeferred<Boolean>?
            val startState: AccountState
            val startVoteSeq: Map<String, Long>
            val startSaveSeq: Map<String, Long>
            val startInflightVotes: Set<String>
            val startInflightSaves: Set<String>
            val startProfileEpoch: Long
            val startEvictionEpoch: Long
            synchronized(lock) {
                val st = stateOf(accountId)
                if (scopeKey in st.hydratedScopes && !needForcedRefetch) return
                val inflight = st.inflightScopes[scopeKey]
                if (inflight != null) {
                    existingDeferred = inflight
                    existingWasForced = scopeKey in st.inflightForcedScopes
                    ownedDeferred = null
                    startState = st
                    startVoteSeq = emptyMap()
                    startSaveSeq = emptyMap()
                    startInflightVotes = emptySet()
                    startInflightSaves = emptySet()
                    startProfileEpoch = st.profileEpoch
                    startEvictionEpoch = st.evictionEpoch
                } else {
                    val created = CompletableDeferred<Boolean>()
                    st.inflightScopes[scopeKey] = created
                    if (needForcedRefetch) st.inflightForcedScopes.add(scopeKey) else st.inflightForcedScopes.remove(scopeKey)
                    existingDeferred = null
                    existingWasForced = false
                    ownedDeferred = created
                    startState = st
                    startVoteSeq = st.voteSeq.toMap()
                    startSaveSeq = st.saveSeq.toMap()
                    startInflightVotes = st.inflightVotes.filterValues { it > 0 }.keys.toSet()
                    startInflightSaves = st.inflightSaves.filterValues { it > 0 }.keys.toSet()
                    startProfileEpoch = st.profileEpoch
                    startEvictionEpoch = st.evictionEpoch
                }
            }
            if (existingDeferred != null) {
                val finishedNormally = existingDeferred.await()
                if (finishedNormally && (!needForcedRefetch || existingWasForced)) return
                // Owner coroutine was cancelled/orphaned/evicted mid-flight, OR we need a forced refetch.
                continue
            }
            var completedNormally = false
            var retryAfterEviction = false
            try {
                val res = api.fetchFeedDigestState(vaultId = vaultId?.takeIf { it.isNotBlank() }, limit = 250)
                val filteredEnrichments = if (isVaultAllowed != null) {
                    res.enrichments.filter { it.vaultId.isBlank() || isVaultAllowed(it.vaultId) }
                } else res.enrichments
                val filteredConfigured = if (isVaultAllowed != null) {
                    res.configuredSources.filter { it.vaultId.isBlank() || isVaultAllowed(it.vaultId) }
                } else res.configuredSources
                val enrichmentVaultByCard = HashMap<String, String>(filteredEnrichments.size)
                for (ai in filteredEnrichments) {
                    if (ai.cardId.isNotBlank() && ai.vaultId.isNotBlank()) enrichmentVaultByCard[ai.cardId] = ai.vaultId
                }

                fun resolveCardVault(cid: String, existing: String?): String? =
                    enrichmentVaultByCard[cid] ?: vaultIdOfCard?.invoke(cid) ?: existing

                fun cardAllowed(vid: String?): Boolean =
                    isVaultAllowed == null || vid.isNullOrBlank() || isVaultAllowed(vid)

                var updated = false
                var stillOwnedSession = false
                var profileUpdated = false
                var wasScopeHydrated = false
                var enrichmentsAdded = false
                var evictedMidFlight = false
                synchronized(lock) {
                    val st = states[accountId]
                    if (st === startState && st.generation == startState.generation) {
                        stillOwnedSession = true
                        if (st.evictionEpoch != startEvictionEpoch) {
                            evictedMidFlight = true
                        } else {
                            wasScopeHydrated = scopeKey in st.hydratedScopes
                            // Preserve any card with an in-flight (at start or end) OR completed mutation since hydration began.
                            val touchedVotes = HashSet<String>(startInflightVotes)
                            for ((cid, seq) in st.voteSeq) {
                                if ((startVoteSeq[cid] ?: 0L) != seq) touchedVotes.add(cid)
                            }
                            for ((cid, count) in st.inflightVotes) {
                                if (count > 0) touchedVotes.add(cid)
                            }
                            val serverVotes = HashMap<String, Int>()
                            for ((cid, v) in res.votes) {
                                if (v != 1 && v != -1) continue
                                val resolvedVid = resolveCardVault(cid, st.cardVaults[cid])
                                if (!cardAllowed(resolvedVid)) continue
                                if (!resolvedVid.isNullOrBlank()) st.cardVaults[cid] = resolvedVid
                                serverVotes[cid] = v
                            }
                            fun shouldPruneVote(cid: String): Boolean {
                                if (cid in touchedVotes || cid in serverVotes) return false
                                if (vaultId.isNullOrBlank()) return true
                                return st.cardVaults[cid] == vaultId
                            }
                            st.confirmedVotes.keys.removeAll(::shouldPruneVote)
                            for ((cid, v) in serverVotes) {
                                if (cid !in touchedVotes) st.confirmedVotes[cid] = v
                            }
                            st.votes.keys.removeAll(::shouldPruneVote)
                            for ((cid, v) in serverVotes) {
                                if (cid !in touchedVotes) st.votes[cid] = v
                            }

                            val touchedSaves = HashSet<String>(startInflightSaves)
                            for ((cid, seq) in st.saveSeq) {
                                if ((startSaveSeq[cid] ?: 0L) != seq) touchedSaves.add(cid)
                            }
                            for ((cid, count) in st.inflightSaves) {
                                if (count > 0) touchedSaves.add(cid)
                            }
                            val serverSaved = HashMap<String, Long>()
                            for ((cid, ts) in res.saved) {
                                val resolvedVid = resolveCardVault(cid, st.cardVaults[cid])
                                if (!cardAllowed(resolvedVid)) continue
                                if (!resolvedVid.isNullOrBlank()) st.cardVaults[cid] = resolvedVid
                                serverSaved[cid] = ts
                            }
                            fun shouldPruneSave(cid: String): Boolean {
                                if (cid in touchedSaves || cid in serverSaved) return false
                                if (vaultId.isNullOrBlank()) return true
                                return st.cardVaults[cid] == vaultId
                            }
                            st.confirmedSaved.keys.removeAll(::shouldPruneSave)
                            for ((cid, ts) in serverSaved) {
                                if (cid !in touchedSaves) st.confirmedSaved[cid] = ts
                            }
                            st.saved.keys.removeAll(::shouldPruneSave)
                            for ((cid, ts) in serverSaved) {
                                if (cid !in touchedSaves) st.saved[cid] = ts
                            }

                            if (st.profileEpoch == startProfileEpoch) {
                                st.profile = res.profile
                                profileUpdated = true
                            }
                            st.configuredSources = filteredConfigured
                            st.aiAvailable = res.aiAvailable
                            for (ai in filteredEnrichments) {
                                if (ai.cardId.isNotBlank()) {
                                    if (st.cardAiById[ai.cardId] != ai) enrichmentsAdded = true
                                    st.cardAiById[ai.cardId] = ai
                                    if (ai.vaultId.isNotBlank()) st.cardVaults[ai.cardId] = ai.vaultId
                                }
                            }
                            st.hydratedScopes.add(scopeKey)
                            updated = true
                        }
                    }
                }
                if (evictedMidFlight) {
                    if (evictionRetries < 2) {
                        evictionRetries++
                        retryAfterEviction = true
                    } else {
                        return
                    }
                } else {
                    if (updated) {
                        if (profileUpdated) FeedAutoSummarizeCache.updatePrefs(accountId, res.profile)
                        FeedAutoSummarizeCache.putCachedCardAiBatch(accountId, filteredEnrichments)
                        version++
                        if (profileUpdated || !wasScopeHydrated || enrichmentsAdded) explicitProfileVersion++
                    }
                    // Only mark completedNormally when this session was NOT orphaned by `clear()`.
                    completedNormally = stillOwnedSession
                    needForcedRefetch = false
                    return
                }
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                // Non-blocking: interaction UI remains usable and retries on next open or tap.
                completedNormally = synchronized(lock) {
                    val st = states[accountId]
                    st === startState && st.generation == startState.generation
                }
                return
            } finally {
                synchronized(lock) {
                    val st = states[accountId]
                    if (st === startState && st.inflightScopes[scopeKey] === ownedDeferred) {
                        st.inflightScopes.remove(scopeKey)
                        st.inflightForcedScopes.remove(scopeKey)
                    }
                }
                ownedDeferred?.complete(completedNormally)
            }
            if (!retryAfterEviction) return
        }
    }

    /** Optimistically sets a card's vote (`1`, `-1`, or `0`) with strict per-card FIFO serialization and rollback. */
    suspend fun setVote(
        accountId: String?,
        card: Card,
        vault: Vault?,
        viewOnly: Boolean,
        nextVote: Int,
        api: ServerApi,
    ): Result<Int> {
        if (accountId.isNullOrBlank() || accountId == "local") return Result.failure(IllegalStateException("Signed out"))
        if (!canInteractWithFeedCard(card, vault, viewOnly)) return Result.failure(IllegalStateException("Not eligible"))
        val clamped = when {
            nextVote > 0 -> 1
            nextVote < 0 -> -1
            else -> 0
        }
        val signal = when (clamped) {
            1 -> "vote_up"
            -1 -> "vote_down"
            else -> "vote_clear"
        }
        val cardId = card.id
        val vaultId = card.vaultId
        val startState: AccountState
        val startVaultEpoch: Long
        val mySeq: Long
        val prevTail: CompletableDeferred<Unit>?
        val myDone = CompletableDeferred<Unit>()
        synchronized(lock) {
            val st = stateOf(accountId)
            startState = st
            startVaultEpoch = st.vaultEvictionEpoch[vaultId] ?: 0L
            mySeq = (st.voteSeq[cardId] ?: 0L) + 1L
            st.voteSeq[cardId] = mySeq
            st.inflightVotes[cardId] = (st.inflightVotes[cardId] ?: 0) + 1
            st.cardVaults[cardId] = vaultId
            if (clamped == 0) st.votes.remove(cardId) else st.votes[cardId] = clamped
            prevTail = st.cardTail[cardId]
            st.cardTail[cardId] = myDone
        }
        version++

        fun rollbackIfLatest(): Boolean {
            synchronized(lock) {
                val st = states[accountId]
                if (
                    st === startState &&
                    st.generation == startState.generation &&
                    (st.vaultEvictionEpoch[vaultId] ?: 0L) == startVaultEpoch &&
                    st.voteSeq[cardId] == mySeq
                ) {
                    val prev = st.confirmedVotes[cardId]
                    if (prev == null || prev == 0) st.votes.remove(cardId) else st.votes[cardId] = prev
                    return true
                }
                return false
            }
        }

        return try {
            prevTail?.await()
            val stillCurrent = synchronized(lock) {
                val st = states[accountId]
                st === startState &&
                    st.generation == startState.generation &&
                    (st.vaultEvictionEpoch[vaultId] ?: 0L) == startVaultEpoch
            }
            if (!stillCurrent) return Result.failure(IllegalStateException("Account or vault state changed"))
            val res = api.sendFeedFeedback(cardId, signal)
            val confirmed = when {
                res.vote > 0 -> 1
                res.vote < 0 -> -1
                else -> 0
            }
            var changed = false
            synchronized(lock) {
                val st = states[accountId]
                if (
                    st === startState &&
                    st.generation == startState.generation &&
                    (st.vaultEvictionEpoch[vaultId] ?: 0L) == startVaultEpoch
                ) {
                    if (confirmed == 0) st.confirmedVotes.remove(cardId) else st.confirmedVotes[cardId] = confirmed
                    st.profile = res.profile
                    st.profileEpoch++
                    if (st.voteSeq[cardId] == mySeq) {
                        if (confirmed == 0) st.votes.remove(cardId) else st.votes[cardId] = confirmed
                    }
                    changed = true
                }
            }
            if (changed) version++
            Result.success(confirmed)
        } catch (e: CancellationException) {
            if (rollbackIfLatest()) version++
            throw e
        } catch (e: Exception) {
            if (rollbackIfLatest()) version++
            Result.failure(e)
        } finally {
            var reconciled = false
            synchronized(lock) {
                val st = states[accountId]
                if (st === startState) {
                    if (st.cardTail[cardId] === myDone) st.cardTail.remove(cardId)
                    val rem = (st.inflightVotes[cardId] ?: 1) - 1
                    if (rem <= 0) {
                        st.inflightVotes.remove(cardId)
                        if (st.generation == startState.generation && (st.vaultEvictionEpoch[vaultId] ?: 0L) == startVaultEpoch) {
                            val confirmedVal = st.confirmedVotes[cardId]
                            if (confirmedVal == null || confirmedVal == 0) {
                                if (st.votes.remove(cardId) != null) reconciled = true
                            } else if (st.votes[cardId] != confirmedVal) {
                                st.votes[cardId] = confirmedVal
                                reconciled = true
                            }
                        }
                    } else {
                        st.inflightVotes[cardId] = rem
                    }
                }
            }
            myDone.complete(Unit)
            if (reconciled) version++
        }
    }

    /** Optimistically toggles a card's Saved bookmark with strict per-card FIFO serialization and rollback. */
    suspend fun setSaved(
        accountId: String?,
        card: Card,
        vault: Vault?,
        viewOnly: Boolean,
        nextSaved: Boolean,
        api: ServerApi,
    ): Result<Boolean> {
        if (accountId.isNullOrBlank() || accountId == "local") return Result.failure(IllegalStateException("Signed out"))
        if (!canInteractWithFeedCard(card, vault, viewOnly)) return Result.failure(IllegalStateException("Not eligible"))
        val signal = if (nextSaved) "save" else "unsave"
        val cardId = card.id
        val vaultId = card.vaultId
        val startState: AccountState
        val startVaultEpoch: Long
        val mySeq: Long
        val prevTail: CompletableDeferred<Unit>?
        val myDone = CompletableDeferred<Unit>()
        synchronized(lock) {
            val st = stateOf(accountId)
            startState = st
            startVaultEpoch = st.vaultEvictionEpoch[vaultId] ?: 0L
            mySeq = (st.saveSeq[cardId] ?: 0L) + 1L
            st.saveSeq[cardId] = mySeq
            st.inflightSaves[cardId] = (st.inflightSaves[cardId] ?: 0) + 1
            st.cardVaults[cardId] = vaultId
            if (nextSaved) st.saved[cardId] = System.currentTimeMillis() else st.saved.remove(cardId)
            prevTail = st.cardTail[cardId]
            st.cardTail[cardId] = myDone
        }
        version++

        fun rollbackIfLatest(): Boolean {
            synchronized(lock) {
                val st = states[accountId]
                if (
                    st === startState &&
                    st.generation == startState.generation &&
                    (st.vaultEvictionEpoch[vaultId] ?: 0L) == startVaultEpoch &&
                    st.saveSeq[cardId] == mySeq
                ) {
                    val prev = st.confirmedSaved[cardId]
                    if (prev == null) st.saved.remove(cardId) else st.saved[cardId] = prev
                    return true
                }
                return false
            }
        }

        return try {
            prevTail?.await()
            val stillCurrent = synchronized(lock) {
                val st = states[accountId]
                st === startState &&
                    st.generation == startState.generation &&
                    (st.vaultEvictionEpoch[vaultId] ?: 0L) == startVaultEpoch
            }
            if (!stillCurrent) return Result.failure(IllegalStateException("Account or vault state changed"))
            val res = api.sendFeedFeedback(cardId, signal)
            var changed = false
            synchronized(lock) {
                val st = states[accountId]
                if (
                    st === startState &&
                    st.generation == startState.generation &&
                    (st.vaultEvictionEpoch[vaultId] ?: 0L) == startVaultEpoch
                ) {
                    val now = System.currentTimeMillis()
                    if (res.saved) {
                        val existingTs = st.confirmedSaved[cardId] ?: now
                        st.confirmedSaved[cardId] = existingTs
                    } else {
                        st.confirmedSaved.remove(cardId)
                    }
                    st.profile = res.profile
                    st.profileEpoch++
                    if (st.saveSeq[cardId] == mySeq) {
                        if (res.saved) st.saved[cardId] = st.confirmedSaved[cardId] ?: now
                        else st.saved.remove(cardId)
                    }
                    changed = true
                }
            }
            if (changed) version++
            Result.success(res.saved)
        } catch (e: CancellationException) {
            if (rollbackIfLatest()) version++
            throw e
        } catch (e: Exception) {
            if (rollbackIfLatest()) version++
            Result.failure(e)
        } finally {
            var reconciled = false
            synchronized(lock) {
                val st = states[accountId]
                if (st === startState) {
                    if (st.cardTail[cardId] === myDone) st.cardTail.remove(cardId)
                    val rem = (st.inflightSaves[cardId] ?: 1) - 1
                    if (rem <= 0) {
                        st.inflightSaves.remove(cardId)
                        if (st.generation == startState.generation && (st.vaultEvictionEpoch[vaultId] ?: 0L) == startVaultEpoch) {
                            val confirmedTs = st.confirmedSaved[cardId]
                            if (confirmedTs == null) {
                                if (st.saved.remove(cardId) != null) reconciled = true
                            } else if (st.saved[cardId] != confirmedTs) {
                                st.saved[cardId] = confirmedTs
                                reconciled = true
                            }
                        }
                    } else {
                        st.inflightSaves[cardId] = rem
                    }
                }
            }
            myDone.complete(Unit)
            if (reconciled) version++
        }
    }

    /**
     * Fail-closed eviction of cached interaction metadata, configured sources, and remembered top previews
     * belonging to locked/restricted/removed vaults (also evicts unattributed entries when any vault is evicted,
     * since open spaces cleanly re-hydrate on next open).
     */
    fun evictVaults(
        accountId: String?,
        vaultIds: Set<String>,
        vaultIdOfCard: (String) -> String? = { null },
    ) {
        if (accountId.isNullOrBlank() || vaultIds.isEmpty()) return
        var changed = false
        var previewChanged = false
        synchronized(lock) {
            val st = states[accountId] ?: return
            // Bump eviction epochs & clear hydrated scopes so in-flight responses can't re-poison caches.
            st.evictionEpoch++
            st.hydratedScopes.clear()
            for (vid in vaultIds) {
                st.vaultEvictionEpoch[vid] = st.evictionEpoch
                if (st.topFeedCardByVault.remove(vid) != null) previewChanged = true
            }
            val filteredCfg = st.configuredSources.filterNot { it.vaultId in vaultIds }
            if (filteredCfg.size != st.configuredSources.size) {
                st.configuredSources = filteredCfg
                changed = true
            }
            val allKnownCardIds = LinkedHashSet<String>().apply {
                addAll(st.cardVaults.keys)
                addAll(st.votes.keys)
                addAll(st.confirmedVotes.keys)
                addAll(st.saved.keys)
                addAll(st.confirmedSaved.keys)
                addAll(st.cardAiById.keys)
            }
            for (cid in allKnownCardIds) {
                val vid = st.cardVaults[cid] ?: vaultIdOfCard(cid)
                val activeInKnownOpenVault = vid != null && vid !in vaultIds &&
                    ((st.inflightVotes[cid] ?: 0) > 0 || (st.inflightSaves[cid] ?: 0) > 0)
                if (!activeInKnownOpenVault && (vid == null || vid in vaultIds)) {
                    st.cardVaults.remove(cid)
                    st.votes.remove(cid)
                    st.confirmedVotes.remove(cid)
                    st.saved.remove(cid)
                    st.confirmedSaved.remove(cid)
                    st.cardAiById.remove(cid)
                    changed = true
                }
            }
        }
        if (changed) version++
        if (previewChanged) topPreviewVersion++
    }

    /** Clears interaction state for one account or all accounts (called on sign-out / account switch). */
    fun clear(accountId: String? = null) {
        val orphanedHydrations = ArrayList<CompletableDeferred<Boolean>>()
        synchronized(lock) {
            if (accountId == null) {
                for (st in states.values) {
                    orphanedHydrations.addAll(st.inflightScopes.values)
                    st.inflightScopes.clear()
                    st.inflightForcedScopes.clear()
                }
                states.clear()
            } else {
                states.remove(accountId)?.let { st ->
                    orphanedHydrations.addAll(st.inflightScopes.values)
                    st.inflightScopes.clear()
                    st.inflightForcedScopes.clear()
                }
            }
        }
        for (deferred in orphanedHydrations) deferred.complete(false)
        version++
        explicitProfileVersion++
        topPreviewVersion++
    }
}
