package dev.notesapp.app

import android.content.Context
import android.content.SharedPreferences
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.setValue
import dev.notesapp.core.Card
import dev.notesapp.core.ConfiguredFeedSource
import dev.notesapp.core.FeedCardAi
import dev.notesapp.core.FeedTasteProfile
import dev.notesapp.core.ServerApi
import dev.notesapp.core.TranslationCore
import dev.notesapp.core.Vault
import dev.notesapp.core.json
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.Serializable

@Serializable
private data class PersistedFeedScope(
    val fetchedAt: Long = 0L,
    val aiAvailable: Boolean = false,
    val enrichments: List<FeedCardAi> = emptyList(),
    val votes: Map<String, Int> = emptyMap(),
    val saved: Map<String, Long> = emptyMap(),
)

@Serializable
private data class PersistedFeedDigestBlob(
    val profile: FeedTasteProfile? = null,
    val scopes: Map<String, PersistedFeedScope> = emptyMap(),
)

/**
 * Per-account, per-space Stale-While-Revalidate (SWR) Feed cache & reactive interaction store
 * (`votes` / Likes, `saved` bookmarks, taste `profile`, 2-tier `FeedCardAi` summaries, cross-space
 * `configuredSources`, and remembered `#1 For You` post IDs), matching Web's `src/ui/feedInteractions.ts`
 * and `src/ui/feedDigestCache.ts`.
 *
 * - RAM LRU: up to 16 scopes and 600 card AI enrichments per account, with a 30s fresh TTL (`FEED_DIGEST_FRESH_MS`).
 *   Re-entering a space within 30s is a zero-network hit; past 30s (or after cold-launch disk hydration),
 *   cached summaries paint immediately at t=0ms while fresh data revalidates quietly in the background.
 * - Disk persistence (`SharedPreferences`): strictly limited to open, non-encrypted, unlocked, visible,
 *   Cloud-AI-enabled Feed Spaces (`vault.allowsOpenCloudAi`). Populated scopes are prioritized over empty
 *   ones so empty background-warmed spaces never evict active summaries.
 * - All per-card vote/save mutations are strictly FIFO-serialized per card with optimistic UI updates
 *   and confirmed-state rollback on server error or cancellation.
 * - Cleared on sign-out/account switch and fail-closed evicted (RAM + disk) on lock/restriction.
 */
object FeedInteractionsStore {
    const val FEED_DIGEST_FRESH_MS = 30_000L
    private const val MAX_SCOPES_PER_ACCOUNT = 16
    private const val MAX_PERSISTED_SCOPES = 16
    private const val MAX_PERSISTED_ENRICHMENTS_PER_SCOPE = 200
    private const val MAX_CACHED_CARD_AI = 600
    private const val PERSISTED_MAX_AGE_MS = 7L * 86_400_000L
    private const val MAX_WARMUP_SPACES = 6
    private const val MAX_REMEMBERED_TOP = 64

    internal var nowMsProvider: () -> Long = { System.currentTimeMillis() }

    private var prefs: SharedPreferences? = null

    fun init(context: Context) {
        prefs = context.getSharedPreferences("feed_digest_cache", Context.MODE_PRIVATE)
    }

    private fun prefKey(accountId: String): String = "cache:$accountId"

    private class AccountState(val generation: Long) {
        /** LRU map of scopeKey (`vaultId` or `"all"`) -> epoch ms of last fresh server fetch (`0L` = hydrated from disk). */
        val scopeFetchedAt = LinkedHashMap<String, Long>()
        /** Scope vault IDs already hydrated from disk in this session (per-scope so narrow predicates never lock out sibling spaces). */
        val diskHydratedScopes = HashSet<String>()
        var diskProfileHydrated: Boolean = false
        var diskCacheKnownEmpty: Boolean = false
        var warmedUp: Boolean = false
        val inflightScopes = HashMap<String, CompletableDeferred<Boolean>>()
        val inflightForcedScopes = HashSet<String>()
        var profileEpoch: Long = 0L
        var langEpoch: Long = 0L
        var evictionEpoch: Long = 0L
        val vaultEvictionEpoch = HashMap<String, Long>()
        val votes = HashMap<String, Int>()
        val confirmedVotes = HashMap<String, Int>()
        val saved = HashMap<String, Long>()
        val confirmedSaved = HashMap<String, Long>()
        val cardVaults = HashMap<String, String>()
        val cardAiById = LinkedHashMap<String, FeedCardAi>()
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
    /** Serializes all SharedPreferences disk reads/writes; lock order is strictly `diskLock` outer -> `lock` inner. */
    private val diskLock = Any()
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

    fun cardAiOf(accountId: String?, cardId: String, expectedLang: String? = null): FeedCardAi? {
        if (accountId.isNullOrBlank() || accountId == "local" || cardId.isBlank()) return null
        val entry = synchronized(lock) { states[accountId]?.cardAiById?.get(cardId) } ?: return null
        if (!expectedLang.isNullOrBlank() && entry.lang.isNotBlank() &&
            !TranslationCore.sameLanguageCode(entry.lang, expectedLang)
        ) {
            return null
        }
        return entry
    }

    private fun touchScopeLruLocked(st: AccountState, scopeKey: String, fetchedAt: Long) {
        st.scopeFetchedAt.remove(scopeKey)
        st.scopeFetchedAt[scopeKey] = fetchedAt
        while (st.scopeFetchedAt.size > MAX_SCOPES_PER_ACCOUNT) {
            val oldest = st.scopeFetchedAt.entries.firstOrNull()?.key ?: break
            st.scopeFetchedAt.remove(oldest)
        }
    }

    private fun putCardAiLocked(st: AccountState, ai: FeedCardAi): Boolean {
        if (ai.cardId.isBlank()) return false
        val changed = st.cardAiById[ai.cardId] != ai
        st.cardAiById.remove(ai.cardId)
        st.cardAiById[ai.cardId] = ai
        if (ai.vaultId.isNotBlank()) st.cardVaults[ai.cardId] = ai.vaultId
        while (st.cardAiById.size > MAX_CACHED_CARD_AI) {
            val oldest = st.cardAiById.entries.firstOrNull()?.key ?: break
            st.cardAiById.remove(oldest)
        }
        return changed
    }

    private fun readPersistedBlobLocked(accountId: String): PersistedFeedDigestBlob? {
        val raw = prefs?.getString(prefKey(accountId), null) ?: return null
        return runCatching { json.decodeFromString(PersistedFeedDigestBlob.serializer(), raw) }.getOrNull()
    }

    private fun writePersistedBlobLocked(accountId: String, blob: PersistedFeedDigestBlob) {
        val sp = prefs ?: return
        // Prioritize scopes that actually hold cached summaries so empty background-warmed spaces
        // never evict active summaries.
        val trimmedScopes = blob.scopes.entries
            .sortedWith(
                compareByDescending<Map.Entry<String, PersistedFeedScope>> { if (it.value.enrichments.isNotEmpty()) 1 else 0 }
                    .thenByDescending { it.value.fetchedAt },
            )
            .take(MAX_PERSISTED_SCOPES)
            .associate { it.key to it.value }
        val payload = PersistedFeedDigestBlob(profile = blob.profile, scopes = trimmedScopes)
        runCatching { sp.edit().putString(prefKey(accountId), json.encodeToString(PersistedFeedDigestBlob.serializer(), payload)).apply() }
    }

    private fun removePersistedScopes(accountId: String, vaultIds: Set<String>) {
        if (prefs == null || vaultIds.isEmpty()) return
        synchronized(diskLock) {
            val existing = readPersistedBlobLocked(accountId) ?: return
            val filtered = existing.scopes.filterKeys { it !in vaultIds }
            if (filtered.size == existing.scopes.size) return
            if (filtered.isEmpty()) {
                runCatching { prefs?.edit()?.remove(prefKey(accountId))?.apply() }
            } else {
                writePersistedBlobLocked(accountId, existing.copy(scopes = filtered))
            }
        }
    }

    /**
     * Prunes any persisted disk scopes not present in [allowedVaultIds] (e.g. a space that was converted
     * to E2EE/PIN/hidden/Cloud-AI-off or deleted on another device while Android was closed).
     */
    fun prunePersistedScopes(accountId: String?, allowedVaultIds: Set<String>) {
        if (prefs == null || accountId.isNullOrBlank() || accountId == "local") return
        synchronized(diskLock) {
            val existing = readPersistedBlobLocked(accountId) ?: return
            val filtered = existing.scopes.filterKeys { it in allowedVaultIds }
            if (filtered.size == existing.scopes.size) return
            if (filtered.isEmpty()) {
                runCatching { prefs?.edit()?.remove(prefKey(accountId))?.apply() }
            } else {
                writePersistedBlobLocked(accountId, existing.copy(scopes = filtered))
            }
        }
    }

    /**
     * Hydrates cached open-space summaries from disk into RAM per scope (with `fetchedAt = 0L`
     * so cached summaries render immediately at t=0ms and quietly revalidate once in the background).
     * Tracked per scope ID so a narrow `isVaultAllowed` predicate never permanently locks out sibling spaces.
     */
    private suspend fun ensureDiskHydrated(
        accountId: String,
        targetScopeKey: String,
        isVaultAllowed: ((String) -> Boolean)?,
    ) {
        if (prefs == null || isVaultAllowed == null) return
        val startState: AccountState
        val startEvictionEpoch: Long
        synchronized(lock) {
            val st = stateOf(accountId)
            if (st.diskCacheKnownEmpty) return
            if (targetScopeKey != "all" && targetScopeKey in st.diskHydratedScopes) return
            startState = st
            startEvictionEpoch = st.evictionEpoch
        }
        val blob = withContext(Dispatchers.IO) {
            synchronized(diskLock) { readPersistedBlobLocked(accountId) }
        }
        val now = nowMsProvider()
        var populated = false
        val hydratedAi = ArrayList<FeedCardAi>()
        synchronized(lock) {
            val st = states[accountId]
            if (st !== startState || st.generation != startState.generation || st.evictionEpoch != startEvictionEpoch) {
                return
            }
            if (blob == null) {
                st.diskCacheKnownEmpty = true
                return
            }
            if (!st.diskProfileHydrated && st.profileEpoch == 0L && blob.profile != null) {
                st.profile = blob.profile
                st.diskProfileHydrated = true
                populated = true
            }
            val effectiveLang = st.profile.lang.trim().ifBlank { FeedAutoSummarizeCache.canonicalDeviceLang() }
            for ((vid, scope) in blob.scopes) {
                if (vid.isBlank() || vid == "all") continue
                if (vid in st.diskHydratedScopes) continue
                if (!isVaultAllowed(vid)) continue
                st.diskHydratedScopes.add(vid)
                // Never overwrite a scope that already completed a fresh server fetch while disk IO was in flight.
                if ((st.scopeFetchedAt[vid] ?: 0L) > 0L) continue
                if (now - scope.fetchedAt > PERSISTED_MAX_AGE_MS) continue
                if (vid !in st.scopeFetchedAt) {
                    touchScopeLruLocked(st, vid, 0L)
                }
                if (scope.aiAvailable) st.aiAvailable = true
                for (ai in scope.enrichments) {
                    val langMatches = ai.lang.isBlank() || TranslationCore.sameLanguageCode(ai.lang, effectiveLang)
                    if (langMatches && ai.cardId.isNotBlank() && ai.summary.isNotBlank() && (ai.vaultId.isBlank() || isVaultAllowed(ai.vaultId))) {
                        if (ai.cardId !in st.cardAiById) {
                            val normalizedAi = if (ai.vaultId.isBlank()) ai.copy(vaultId = vid) else ai
                            putCardAiLocked(st, normalizedAi)
                            hydratedAi.add(normalizedAi)
                            populated = true
                        }
                    }
                }
                for ((cid, v) in scope.votes) {
                    if ((v == 1 || v == -1) && cid !in st.votes && cid !in st.voteSeq && (st.inflightVotes[cid] ?: 0) == 0) {
                        st.votes[cid] = v
                        st.confirmedVotes[cid] = v
                        st.cardVaults[cid] = vid
                        populated = true
                    }
                }
                for ((cid, ts) in scope.saved) {
                    if (cid !in st.saved && cid !in st.saveSeq && (st.inflightSaves[cid] ?: 0) == 0) {
                        st.saved[cid] = ts
                        st.confirmedSaved[cid] = ts
                        st.cardVaults[cid] = vid
                        populated = true
                    }
                }
            }
            if (targetScopeKey != "all" && isVaultAllowed(targetScopeKey)) {
                st.diskHydratedScopes.add(targetScopeKey)
            }
        }
        if (populated) {
            val stillValid = synchronized(lock) {
                val st = states[accountId]
                st === startState && st.generation == startState.generation && st.evictionEpoch == startEvictionEpoch
            }
            if (stillValid) {
                if (hydratedAi.isNotEmpty()) FeedAutoSummarizeCache.putCachedCardAiBatch(accountId, hydratedAi)
                version++
                explicitProfileVersion++
            }
        }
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
        var langChanged = false
        var effectiveLang = ""
        synchronized(lock) {
            val st = stateOf(accountId)
            val prevLang = st.profile.lang.trim()
            val nextLang = profile.lang.trim()
            langChanged = prevLang != nextLang && !(
                prevLang.isNotBlank() && nextLang.isNotBlank() && TranslationCore.sameLanguageCode(prevLang, nextLang)
                )
            st.profile = profile
            st.profileEpoch++
            if (langChanged) {
                // Force immediate re-hydration for the new AI language and drop stale-language summaries.
                st.langEpoch++
                st.scopeFetchedAt.clear()
                effectiveLang = nextLang.ifBlank { FeedAutoSummarizeCache.canonicalDeviceLang() }
                st.cardAiById.entries.removeAll { (_, ai) ->
                    ai.lang.isNotBlank() && !TranslationCore.sameLanguageCode(ai.lang, effectiveLang)
                }
            }
        }
        if (langChanged && prefs != null) {
            // Update persisted profile & strip stale-language summaries outside `lock` (diskLock outer).
            synchronized(diskLock) {
                val existing = readPersistedBlobLocked(accountId)
                if (existing != null) {
                    val cleanedScopes = existing.scopes.mapValues { (_, scope) ->
                        scope.copy(
                            enrichments = scope.enrichments.filter { ai ->
                                ai.lang.isBlank() || TranslationCore.sameLanguageCode(ai.lang, effectiveLang)
                            },
                        )
                    }
                    writePersistedBlobLocked(accountId, existing.copy(profile = profile, scopes = cleanedScopes))
                }
            }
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
                if (putCardAiLocked(st, ai)) added = true
            }
        }
        if (added) version++
    }

    /** Marks all scopes stale so the next `ensureHydrated` re-fetches server state (keeping cached summaries visible while revalidating). */
    fun invalidateHydration(accountId: String?) {
        if (accountId.isNullOrBlank() || accountId == "local") return
        synchronized(lock) {
            states[accountId]?.scopeFetchedAt?.clear()
        }
    }

    /**
     * Background boot-time warmup across open Cloud-AI Feed Spaces (strictly excluding encrypted,
     * PIN-locked, hidden, withheld, `members_need_pin`, or Cloud-AI-off spaces). Runs once per account session.
     */
    suspend fun warmOpenFeedSpaces(
        accountId: String?,
        api: ServerApi,
        vaults: List<Vault>,
        viewOnly: Boolean,
        vaultIdOfCard: ((String) -> String?)? = null,
        isVaultAllowed: ((String) -> Boolean)? = null,
    ) {
        if (viewOnly || accountId.isNullOrBlank() || accountId == "local") return
        val allEligibleIds = vaults
            .filter { it.isFeedSpace && !it.isArchived && it.allowsOpenCloudAi }
            .mapTo(HashSet()) { it.id }
        val eligibleVaults = vaults
            .filter { it.isFeedSpace && !it.isArchived && it.allowsOpenCloudAi }
            .take(MAX_WARMUP_SPACES)
        if (eligibleVaults.isEmpty()) return
        val liveAllowed: (String) -> Boolean = { vid ->
            isVaultAllowed?.invoke(vid) ?: (vid in allEligibleIds)
        }
        val startState: AccountState
        synchronized(lock) {
            val st = stateOf(accountId)
            if (st.warmedUp) return
            st.warmedUp = true
            startState = st
        }
        for (v in eligibleVaults) {
            val stillCurrent = synchronized(lock) {
                val st = states[accountId]
                st === startState && st.generation == startState.generation
            }
            if (!stillCurrent) return
            if (!liveAllowed(v.id)) continue
            try {
                ensureHydrated(
                    accountId = accountId,
                    api = api,
                    vaultId = v.id,
                    force = false,
                    vaultIdOfCard = vaultIdOfCard,
                    isVaultAllowed = liveAllowed,
                )
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                // Non-blocking warmup: move on cleanly.
            }
        }
    }

    /**
     * Lazily hydrates votes, saved bookmarks, profile, 2-tier AI enrichments, and `configuredSources`
     * via `GET /api/feeds/digest` scoped to [vaultId] (or `"all"` when null), using Stale-While-Revalidate
     * with a 30s fresh TTL (`FEED_DIGEST_FRESH_MS`).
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
        val trimmedVaultId = vaultId?.takeIf { it.isNotBlank() }
        // Fail-closed: if a caller passes a vaultId that is explicitly disallowed, do not fetch or touch cache.
        if (trimmedVaultId != null && isVaultAllowed != null && !isVaultAllowed(trimmedVaultId)) return
        val scopeKey = trimmedVaultId ?: "all"
        ensureDiskHydrated(accountId, scopeKey, isVaultAllowed)
        var needForcedRefetch = force
        var evictionRetries = 0
        while (true) {
            // Re-check vault eligibility on every loop iteration (after disk IO, coalesced awaits, or eviction retries).
            if (trimmedVaultId != null && isVaultAllowed != null && !isVaultAllowed(trimmedVaultId)) return
            val now = nowMsProvider()
            val existingDeferred: CompletableDeferred<Boolean>?
            val existingWasForced: Boolean
            val ownedDeferred: CompletableDeferred<Boolean>?
            val startState: AccountState
            val startVoteSeq: Map<String, Long>
            val startSaveSeq: Map<String, Long>
            val startInflightVotes: Set<String>
            val startInflightSaves: Set<String>
            val startProfileEpoch: Long
            val startLangEpoch: Long
            val startEvictionEpoch: Long
            synchronized(lock) {
                val st = stateOf(accountId)
                val lastFetched = st.scopeFetchedAt[scopeKey]
                if (!needForcedRefetch && lastFetched != null && lastFetched > 0L && (now - lastFetched) < FEED_DIGEST_FRESH_MS) {
                    touchScopeLruLocked(st, scopeKey, lastFetched)
                    return
                }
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
                    startLangEpoch = st.langEpoch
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
                    startLangEpoch = st.langEpoch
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
                val res = api.fetchFeedDigestState(
                    vaultId = trimmedVaultId,
                    limit = 250,
                    lang = FeedAutoSummarizeCache.canonicalDeviceLang(),
                )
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
                var scopeDisallowedNow = false
                var persistScopeSnapshot: PersistedFeedScope? = null
                var persistProfileSnapshot: FeedTasteProfile? = null
                val fetchedAtNow = nowMsProvider()
                synchronized(lock) {
                    val st = states[accountId]
                    if (st === startState && st.generation == startState.generation) {
                        stillOwnedSession = true
                        if (trimmedVaultId != null && isVaultAllowed != null && !isVaultAllowed(trimmedVaultId)) {
                            scopeDisallowedNow = true
                        } else if (st.evictionEpoch != startEvictionEpoch || st.langEpoch != startLangEpoch) {
                            evictedMidFlight = true
                        } else {
                            wasScopeHydrated = (st.scopeFetchedAt[scopeKey] ?: 0L) > 0L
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
                                if (trimmedVaultId == null) return true
                                return st.cardVaults[cid] == trimmedVaultId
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
                                if (trimmedVaultId == null) return true
                                return st.cardVaults[cid] == trimmedVaultId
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
                                val prevLang = st.profile.lang.trim()
                                val nextLang = res.profile.lang.trim()
                                val remoteLangChanged = (st.scopeFetchedAt.isNotEmpty() || st.cardAiById.isNotEmpty()) &&
                                    prevLang != nextLang && !(
                                        prevLang.isNotBlank() && nextLang.isNotBlank() &&
                                            TranslationCore.sameLanguageCode(prevLang, nextLang)
                                        )
                                st.profile = res.profile
                                profileUpdated = true
                                if (remoteLangChanged) {
                                    // Remote language change detected: invalidate sibling scopes' 30s TTL and
                                    // drop stale-language summaries so sibling spaces re-fetch in the new language.
                                    st.scopeFetchedAt.clear()
                                    val effectiveLang = nextLang.ifBlank { FeedAutoSummarizeCache.canonicalDeviceLang() }
                                    st.cardAiById.entries.removeAll { (_, ai) ->
                                        ai.lang.isNotBlank() && !TranslationCore.sameLanguageCode(ai.lang, effectiveLang)
                                    }
                                }
                            }
                            st.configuredSources = filteredConfigured
                            st.aiAvailable = res.aiAvailable
                            for (ai in filteredEnrichments) {
                                if (putCardAiLocked(st, ai)) enrichmentsAdded = true
                            }
                            touchScopeLruLocked(st, scopeKey, fetchedAtNow)
                            if (prefs != null && trimmedVaultId != null && isVaultAllowed?.invoke(trimmedVaultId) == true) {
                                val scopeEnrichments = filteredEnrichments
                                    .filter { it.summary.isNotBlank() && (it.vaultId.isBlank() || it.vaultId == trimmedVaultId) }
                                    .take(MAX_PERSISTED_ENRICHMENTS_PER_SCOPE)
                                val scopeVotes = serverVotes.filterKeys { cid ->
                                    val vid = st.cardVaults[cid]
                                    vid == null || vid == trimmedVaultId
                                }
                                val scopeSaved = serverSaved.filterKeys { cid ->
                                    val vid = st.cardVaults[cid]
                                    vid == null || vid == trimmedVaultId
                                }
                                persistScopeSnapshot = PersistedFeedScope(
                                    fetchedAt = fetchedAtNow,
                                    aiAvailable = res.aiAvailable,
                                    enrichments = scopeEnrichments,
                                    votes = scopeVotes,
                                    saved = scopeSaved,
                                )
                                persistProfileSnapshot = st.profile
                            }
                            updated = true
                        }
                    }
                }
                if (scopeDisallowedNow) {
                    completedNormally = stillOwnedSession
                    return
                } else if (evictedMidFlight) {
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
                        val snap = persistScopeSnapshot
                        if (snap != null && trimmedVaultId != null) {
                            withContext(Dispatchers.IO) {
                                // Lock order: diskLock outer -> lock inner. Re-check safety atomically with the
                                // disk read-modify-write so concurrent evictVaults()/clear(forgetDisk=true) can
                                // never be overwritten or race with sibling spaces.
                                synchronized(diskLock) {
                                    var useFetchedProfile = false
                                    val stillSafe = synchronized(lock) {
                                        val st = states[accountId]
                                        val ok = st === startState &&
                                            st.generation == startState.generation &&
                                            st.evictionEpoch == startEvictionEpoch &&
                                            st.langEpoch == startLangEpoch &&
                                            isVaultAllowed?.invoke(trimmedVaultId) == true
                                        if (ok) {
                                            st.diskCacheKnownEmpty = false
                                            useFetchedProfile = st.profileEpoch == startProfileEpoch
                                        }
                                        ok
                                    }
                                    if (stillSafe) {
                                        val prev = readPersistedBlobLocked(accountId) ?: PersistedFeedDigestBlob()
                                        val finalProfile = if (useFetchedProfile) (persistProfileSnapshot ?: prev.profile) else prev.profile
                                        val effectiveLang = finalProfile?.lang?.trim()?.ifBlank { FeedAutoSummarizeCache.canonicalDeviceLang() }
                                            ?: FeedAutoSummarizeCache.canonicalDeviceLang()
                                        val mergedScopes = prev.scopes
                                            .filterKeys { k -> isVaultAllowed?.invoke(k) == true }
                                            .mapValues { (_, scope) ->
                                                scope.copy(
                                                    enrichments = scope.enrichments.filter { ai ->
                                                        ai.lang.isBlank() || TranslationCore.sameLanguageCode(ai.lang, effectiveLang)
                                                    },
                                                )
                                            }
                                            .toMutableMap()
                                        mergedScopes[trimmedVaultId] = snap
                                        writePersistedBlobLocked(
                                            accountId,
                                            PersistedFeedDigestBlob(
                                                profile = finalProfile,
                                                scopes = mergedScopes,
                                            ),
                                        )
                                    }
                                }
                            }
                        }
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
            val st = states[accountId]
            if (st != null) {
                // Bump eviction epochs & clear scope timestamps so in-flight responses can't re-poison caches.
                st.evictionEpoch++
                st.scopeFetchedAt.clear()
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
        }
        removePersistedScopes(accountId, vaultIds)
        if (changed) version++
        if (previewChanged) topPreviewVersion++
    }

    /** Clears interaction & SWR cache state for one account or all accounts (optionally wiping persisted disk cache on sign-out). */
    fun clear(accountId: String? = null, forgetDisk: Boolean = false) {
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
        if (forgetDisk) {
            synchronized(diskLock) {
                if (accountId == null) prefs?.edit()?.clear()?.apply()
                else prefs?.edit()?.remove(prefKey(accountId))?.apply()
            }
        }
        for (deferred in orphanedHydrations) deferred.complete(false)
        version++
        explicitProfileVersion++
        topPreviewVersion++
    }
}
