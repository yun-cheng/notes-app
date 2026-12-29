package dev.notesapp.app

import android.content.Context
import android.content.SharedPreferences
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import dev.notesapp.core.PttFeeds
import dev.notesapp.core.Card
import dev.notesapp.core.ConfiguredFeedSource
import dev.notesapp.core.FeedBriefing
import dev.notesapp.core.FeedCardAi
import dev.notesapp.core.FeedPasses
import dev.notesapp.core.FeedSignalEvent
import dev.notesapp.core.FeedTasteProfile
import dev.notesapp.core.ServerApi
import dev.notesapp.core.SpaceFeedSettings
import dev.notesapp.core.TranslationCore
import dev.notesapp.core.Vault
import dev.notesapp.core.json
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.joinAll
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.Serializable

@Serializable
private data class PersistedFeedScope(
    val fetchedAt: Long = 0L,
    val aiAvailable: Boolean = false,
    val spaceSummaryLang: String = "",
    val enrichments: List<FeedCardAi> = emptyList(),
    val votes: Map<String, Int> = emptyMap(),
    val saved: Map<String, Long> = emptyMap(),
)

/** Frozen `For You` ranking inputs for a scope so background SWR revalidation never shifts cards mid-scroll. */
data class FeedRankingSnapshot(
    val profile: FeedTasteProfile,
    val votes: Map<String, Int>,
    val nowMs: Long,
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
 * - Memory holds any unlocked space with feed AI, a PIN or hidden one too (`isVaultAllowed`); locking clears it.
 * - Disk persistence (`SharedPreferences`), which outlasts a lock, is only for spaces with no PIN that aren't hidden
 *   (`mayPersist`, `vault.isOpenToFeedAi`). Populated scopes are prioritized over empty ones so empty background-warmed
 *   spaces never evict active summaries.
 * - All per-card vote/save mutations are strictly FIFO-serialized per card with optimistic UI updates
 *   and confirmed-state rollback on server error or cancellation.
 * - Cleared on sign-out/account switch and fail-closed evicted (RAM + disk) on lock/restriction.
 */
object FeedInteractionsStore {
    const val FEED_DIGEST_FRESH_MS = 300_000L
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
        FeedPassStore.init(context)
    }

    private fun prefKey(accountId: String): String = "cache:$accountId"

    private class AccountState(val generation: Long) {
        /** LRU map of scopeKey (`vaultId` or `"all"`) -> epoch ms of last fresh server fetch (`0L` = hydrated from disk). */
        val scopeFetchedAt = LinkedHashMap<String, Long>()
        /** Canonical per-space `summaryLang` associated with each cached scope (`""` = inherit account/auto). */
        val scopeSummaryLangs = HashMap<String, String>()
        /** Frozen `For You` ranking snapshot per scope (`vaultId` or `"all"`) so background SWR revalidation never jumps cards. */
        val rankingSnapshots = HashMap<String, FeedRankingSnapshot>()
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
        /** What each post is about, for matching taste by meaning. Only in memory, never written to the device. */
        val embeddings = HashMap<String, String>()
        /** Whether [profile] is the server's, so a change to a part of it can be saved without losing the rest. */
        var profileFromServer = false
        /** Scopes ranked before anything of theirs was fetched: the first fetch may still reorder them. */
        val provisionalSnapshots = HashSet<String>()
        var profile: FeedTasteProfile = FeedTasteProfile()
        var configuredSources: List<ConfiguredFeedSource> = emptyList()
        var aiAvailable: Boolean = false
        var latestMorningBriefing: FeedBriefing? = null
        /** Boards suggested with each scope. Only in memory. */
        val discoveries = HashMap<String, List<dev.notesapp.core.FeedBoardDiscovery>>()
        val voteSeq = HashMap<String, Long>()
        val saveSeq = HashMap<String, Long>()
        val inflightVotes = HashMap<String, Int>()
        val inflightSaves = HashMap<String, Int>()
        val voteTail = HashMap<String, CompletableDeferred<Unit>>()
        val saveTail = HashMap<String, CompletableDeferred<Unit>>()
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

    /** Why a feed's summaries couldn't be loaded, by account and feed, when none were kept or the reader asked. */
    private var loadFailures by mutableStateOf(emptyMap<Pair<String, String>, String>())

    fun loadFailureOf(accountId: String?, vaultId: String?): String? = loadFailures[accountId.orEmpty() to (vaultId ?: "all")]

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
     * Strictly blocks view-only, unsynced (`seq <= 0`), deleted/archived/template, encrypted, withheld, or
     * Cloud-AI-disabled spaces.
     */
    fun canInteractWithFeedCard(card: Card?, vault: Vault?, viewOnly: Boolean): Boolean {
        if (viewOnly || card == null || card.feed == null) return false
        if (card.deleted || card.archived || card.template || card.seq <= 0L) return false
        return vault != null && vault.id == card.vaultId && vault.allowsFeedAi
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

    /** When each saved post was saved. */
    fun savedTimes(accountId: String?): Map<String, Long> {
        if (accountId.isNullOrBlank() || accountId == "local") return emptyMap()
        synchronized(lock) { return states[accountId]?.saved?.toMap() ?: emptyMap() }
    }

    fun votesSnapshot(accountId: String?): Map<String, Int> {
        if (accountId.isNullOrBlank() || accountId == "local") return emptyMap()
        synchronized(lock) { return states[accountId]?.votes?.toMap() ?: emptyMap() }
    }

    fun profileOf(accountId: String?): FeedTasteProfile {
        if (accountId.isNullOrBlank() || accountId == "local") return FeedTasteProfile()
        synchronized(lock) { return states[accountId]?.profile ?: FeedTasteProfile() }
    }

    fun aiAvailableOf(accountId: String?): Boolean {
        if (accountId.isNullOrBlank() || accountId == "local") return false
        synchronized(lock) { return states[accountId]?.aiAvailable == true }
    }

    fun latestMorningBriefingOf(accountId: String?): FeedBriefing? {
        if (accountId.isNullOrBlank() || accountId == "local") return null
        synchronized(lock) { return states[accountId]?.latestMorningBriefing }
    }

    fun discoveriesOf(accountId: String?, vaultId: String?): List<dev.notesapp.core.FeedBoardDiscovery> {
        if (accountId.isNullOrBlank() || accountId == "local") return emptyList()
        synchronized(lock) { return states[accountId]?.discoveries?.get(vaultId ?: "all").orEmpty() }
    }

    /** Once a suggested board is followed, it's no longer suggested anywhere. */
    fun forgetDiscovery(accountId: String, board: String) {
        synchronized(lock) { states[accountId]?.discoveries?.replaceAll { _, boards -> boards.filter { it.board != board } } }
        version++
    }

    /**
     * Returns the frozen `For You` ranking snapshot for [vaultId] (or `"all"`), initializing it from current
     * live state if none has been captured yet. Background SWR revalidations update live `profile`/`votes`
     * without mutating this snapshot so cards never jump mid-scroll.
     */
    fun rankingSnapshotOf(accountId: String?, vaultId: String?): FeedRankingSnapshot {
        val fallbackNow = nowMsProvider()
        if (accountId.isNullOrBlank() || accountId == "local") {
            return FeedRankingSnapshot(FeedTasteProfile(), emptyMap(), fallbackNow)
        }
        val scopeKey = vaultId?.takeIf { it.isNotBlank() } ?: "all"
        synchronized(lock) {
            val st = stateOf(accountId)
            return st.rankingSnapshots.getOrPut(scopeKey) {
                if (st.scopeFetchedAt[scopeKey] == null) st.provisionalSnapshots += scopeKey
                FeedRankingSnapshot(st.profile, st.votes.toMap(), fallbackNow)
            }
        }
    }

    /** Captures a fresh `For You` ranking snapshot for [vaultId] (or `"all"`) on explicit Refresh / Sync feeds. */
    fun refreshRankingSnapshot(accountId: String?, vaultId: String?): FeedRankingSnapshot {
        val now = nowMsProvider()
        if (accountId.isNullOrBlank() || accountId == "local") {
            return FeedRankingSnapshot(FeedTasteProfile(), emptyMap(), now)
        }
        val scopeKey = vaultId?.takeIf { it.isNotBlank() } ?: "all"
        synchronized(lock) {
            val st = stateOf(accountId)
            val fresh = FeedRankingSnapshot(st.profile, st.votes.toMap(), now)
            st.rankingSnapshots[scopeKey] = fresh
            return fresh
        }
    }

    /** Whether a scope's likes and AI are here, from the device or the server, so its order can be kept. */
    fun isHydrated(accountId: String?, vaultId: String?): Boolean {
        if (accountId.isNullOrBlank() || accountId == "local") return false
        synchronized(lock) { return states[accountId]?.scopeFetchedAt?.containsKey(vaultId?.takeIf { it.isNotBlank() } ?: "all") == true }
    }

    /** The taste profile as the server has it, or null while it isn't known. */
    fun serverProfileOf(accountId: String?): FeedTasteProfile? {
        if (accountId.isNullOrBlank() || accountId == "local") return null
        synchronized(lock) { return states[accountId]?.takeIf { it.profileFromServer }?.profile }
    }

    fun vectorsSnapshot(accountId: String?): Map<String, ByteArray> {
        if (accountId.isNullOrBlank() || accountId == "local") return emptyMap()
        val kept = synchronized(lock) { states[accountId]?.embeddings?.toMap() } ?: return emptyMap()
        return kept.mapNotNull { (id, raw) -> dev.notesapp.core.PhotoVision.decodeEmbedding(raw)?.let { id to it } }.toMap()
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
     * to E2EE/Cloud-AI-off, given a PIN, hidden or deleted on another device while Android was closed).
     */
    fun prunePersistedScopes(accountId: String?, allowedVaultIds: Set<String>) {
        if (prefs == null || accountId.isNullOrBlank() || accountId == "local") return
        FeedPassStore.prune(accountId, allowedVaultIds)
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
        expectedSpaceSummaryLang: String,
        mayPersist: ((String) -> Boolean)?,
    ) {
        if (prefs == null || mayPersist == null) return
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
            val explicitProfileLang = SpaceFeedSettings.canonicalFeedLang(st.profile.lang)
                .takeIf { it.isNotEmpty() && it != SpaceFeedSettings.FEED_SUMMARY_LANG_AUTO }
            for ((vid, scope) in blob.scopes) {
                if (vid.isBlank() || vid == "all") continue
                if (vid in st.diskHydratedScopes) continue
                if (!mayPersist(vid)) continue
                st.diskHydratedScopes.add(vid)
                // Never overwrite a scope that already completed a fresh server fetch while disk IO was in flight.
                if ((st.scopeFetchedAt[vid] ?: 0L) > 0L) continue
                if (now - scope.fetchedAt > PERSISTED_MAX_AGE_MS) continue
                val cachedSpaceLang = SpaceFeedSettings.canonicalFeedLang(scope.spaceSummaryLang)
                if (vid == targetScopeKey && cachedSpaceLang != expectedSpaceSummaryLang) continue
                if (vid !in st.scopeFetchedAt) {
                    touchScopeLruLocked(st, vid, 0L)
                    st.scopeSummaryLangs[vid] = cachedSpaceLang
                }
                if (scope.aiAvailable) st.aiAvailable = true
                for (ai in scope.enrichments) {
                    val langMatches = cachedSpaceLang.isNotEmpty() ||
                        explicitProfileLang == null ||
                        ai.lang.isBlank() ||
                        TranslationCore.sameLanguageCode(ai.lang, explicitProfileLang)
                    if (langMatches && ai.cardId.isNotBlank() && ai.summary.isNotBlank() && (ai.vaultId.isBlank() || mayPersist(ai.vaultId))) {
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
                st.rankingSnapshots.putIfAbsent(vid, FeedRankingSnapshot(st.profile, st.votes.toMap(), now))
            }
            if (targetScopeKey != "all" && mayPersist(targetScopeKey)) {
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
        var nextExplicitLang: String? = null
        val now = nowMsProvider()
        synchronized(lock) {
            val st = stateOf(accountId)
            val prevExplicitLang = SpaceFeedSettings.canonicalFeedLang(st.profile.lang)
                .takeIf { it.isNotEmpty() && it != SpaceFeedSettings.FEED_SUMMARY_LANG_AUTO }
            nextExplicitLang = SpaceFeedSettings.canonicalFeedLang(profile.lang)
                .takeIf { it.isNotEmpty() && it != SpaceFeedSettings.FEED_SUMMARY_LANG_AUTO }
            langChanged = prevExplicitLang != nextExplicitLang
            st.profile = profile
            st.profileFromServer = true
            st.profileEpoch++
            if (explicit) {
                val liveVotes = st.votes.toMap()
                for (scopeKey in st.rankingSnapshots.keys.toList()) {
                    st.rankingSnapshots[scopeKey] = FeedRankingSnapshot(profile, liveVotes, now)
                }
            }
            if (langChanged) {
                // Invalidate only scopes inheriting account `profile.lang` (`spaceSummaryLang.isEmpty()`),
                // preserving spaces that have an explicit per-space override.
                st.langEpoch++
                st.latestMorningBriefing = null
                val inheritedScopes = st.scopeFetchedAt.keys.filter { k ->
                    k == "all" || st.scopeSummaryLangs[k].isNullOrEmpty()
                }
                for (k in inheritedScopes) st.scopeFetchedAt.remove(k)
                val targetExplicit = nextExplicitLang
                st.cardAiById.entries.removeAll { (_, ai) ->
                    val overrideLang = ai.vaultId.takeIf { it.isNotBlank() }?.let { st.scopeSummaryLangs[it] }.orEmpty()
                    if (overrideLang.isNotEmpty()) false
                    else if (targetExplicit == null) true // explicit -> Auto: drop all inherited summaries so per-post auto re-hydrates cleanly.
                    else ai.lang.isNotBlank() && !TranslationCore.sameLanguageCode(ai.lang, targetExplicit)
                }
            }
        }
        if (langChanged && prefs != null) {
            // Update persisted profile & strip stale-language summaries only on scopes inheriting global `profile.lang`.
            val targetExplicit = nextExplicitLang
            synchronized(diskLock) {
                val existing = readPersistedBlobLocked(accountId)
                if (existing != null) {
                    val cleanedScopes = existing.scopes.mapValues { (_, scope) ->
                        if (SpaceFeedSettings.canonicalFeedLang(scope.spaceSummaryLang).isNotEmpty()) {
                            scope
                        } else if (targetExplicit == null) {
                            scope.copy(enrichments = emptyList())
                        } else {
                            scope.copy(
                                enrichments = scope.enrichments.filter { ai ->
                                    ai.lang.isBlank() || TranslationCore.sameLanguageCode(ai.lang, targetExplicit)
                                },
                            )
                        }
                    }
                    writePersistedBlobLocked(accountId, existing.copy(profile = profile, scopes = cleanedScopes))
                }
            }
        }
        version++
        if (explicit) explicitProfileVersion++
    }

    /**
     * Immediately invalidates cached digest & AI summaries for a single Feed Space when its per-space
     * `vault.chat.feed.summaryLang` changes (clearing RAM + persisted disk scope + `"all"` scope TTL).
     */
    fun invalidateSpaceSummaryLang(accountId: String?, vaultId: String, nextSummaryLang: String? = null) {
        if (accountId.isNullOrBlank() || accountId == "local" || vaultId.isBlank()) return
        val nextNorm = SpaceFeedSettings.canonicalFeedLang(nextSummaryLang)
        synchronized(lock) {
            val st = states[accountId]
            if (st != null) {
                st.langEpoch++
                st.latestMorningBriefing = null
                st.scopeFetchedAt.remove(vaultId)
                st.scopeFetchedAt.remove("all")
                st.scopeSummaryLangs[vaultId] = nextNorm
                st.diskHydratedScopes.remove(vaultId)
                st.cardAiById.entries.removeAll { (cid, ai) ->
                    ai.vaultId == vaultId || st.cardVaults[cid] == vaultId
                }
            }
        }
        removePersistedScopes(accountId, setOf(vaultId))
        FeedAutoSummarizeCache.evictVaults(accountId, setOf(vaultId))
        version++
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

    /**
     * The morning briefing goes when a space it may be about is given a PIN or hidden, and one on its way isn't kept.
     */
    fun forgetMorningBriefing(accountId: String?) {
        if (accountId.isNullOrBlank()) return
        val had = synchronized(lock) {
            val st = states[accountId] ?: return
            (st.latestMorningBriefing != null).also { st.latestMorningBriefing = null }
        }
        askAgain(accountId)
        if (had) version++
    }

    /** As a private space is unlocked: every scope is fetched again, and one on its way, asked for without it, is too. */
    fun askAgain(accountId: String?) {
        if (accountId.isNullOrBlank() || accountId == "local") return
        synchronized(lock) {
            val st = states[accountId] ?: return
            st.evictionEpoch++
            st.scopeFetchedAt.clear()
        }
    }

    /** Marks all scopes stale so the next `ensureHydrated` re-fetches server state (keeping cached summaries visible while revalidating). */
    fun invalidateHydration(accountId: String?) {
        if (accountId.isNullOrBlank() || accountId == "local") return
        synchronized(lock) {
            states[accountId]?.scopeFetchedAt?.clear()
        }
    }

    /**
     * Background boot-time warmup across Feed Spaces with AI, no PIN and not hidden (`isOpenToFeedAi`). Runs once per account session.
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
            .filter { it.isFeedSpace && !it.isArchived && it.isOpenToFeedAi }
            .mapTo(HashSet()) { it.id }
        val eligibleVaults = vaults
            .filter { it.isFeedSpace && !it.isArchived && it.isOpenToFeedAi }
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
                    spaceSummaryLang = v.chat?.feed?.summaryLang,
                    force = false,
                    vaultIdOfCard = vaultIdOfCard,
                    isVaultAllowed = liveAllowed,
                    mayPersist = liveAllowed,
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
     *
     * Background SWR revalidations (`!force` when cached data already exists for the scope) update live
     * enrichments, votes, and profile in place WITHOUT shifting the frozen `For You` `rankingSnapshots`
     * or bumping `explicitProfileVersion`, so cards never jump mid-scroll.
     */
    suspend fun ensureHydrated(
        accountId: String?,
        api: ServerApi,
        vaultId: String? = null,
        spaceSummaryLang: String? = null,
        force: Boolean = false,
        vaultIdOfCard: ((String) -> String?)? = null,
        isVaultAllowed: ((String) -> Boolean)? = null,
        /** Which spaces' summaries may be written to the device. None when left out. */
        mayPersist: ((String) -> Boolean)? = null,
        /** The PIN, hidden and other people's Feed Spaces unlocked now, read again for each request. */
        privateSpaces: () -> List<String> = { emptyList() },
        /** Asked as a forced answer comes: true leaves the order on screen as it is, for someone already reading on. */
        keepsOrder: () -> Boolean = { false },
    ) {
        if (accountId.isNullOrBlank() || accountId == "local") return
        val trimmedVaultId = vaultId?.takeIf { it.isNotBlank() }
        // Fail-closed: if a caller passes a vaultId that is explicitly disallowed, do not fetch or touch cache.
        if (trimmedVaultId != null && isVaultAllowed != null && !isVaultAllowed(trimmedVaultId)) return
        val scopeKey = trimmedVaultId ?: "all"
        val normalizedSpaceLang = SpaceFeedSettings.canonicalFeedLang(spaceSummaryLang)
        ensureDiskHydrated(accountId, scopeKey, normalizedSpaceLang, mayPersist)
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
            val startPasses: Any
            val hadPriorCacheAtStart: Boolean
            synchronized(lock) {
                val st = stateOf(accountId)
                startPasses = FeedPassStore.session(accountId)
                val cachedSpaceLang = st.scopeSummaryLangs[scopeKey]
                val spaceLangMismatch = trimmedVaultId != null && cachedSpaceLang != null && cachedSpaceLang != normalizedSpaceLang
                if (spaceLangMismatch) {
                    st.scopeFetchedAt.remove(scopeKey)
                    st.scopeSummaryLangs[scopeKey] = normalizedSpaceLang
                    st.cardAiById.entries.removeAll { (cid, ai) ->
                        ai.vaultId == trimmedVaultId || st.cardVaults[cid] == trimmedVaultId
                    }
                    needForcedRefetch = true
                }
                val lastFetched = st.scopeFetchedAt[scopeKey]
                if (!needForcedRefetch && lastFetched != null && lastFetched > 0L && (now - lastFetched) < FEED_DIGEST_FRESH_MS) {
                    touchScopeLruLocked(st, scopeKey, lastFetched)
                    return
                }
                hadPriorCacheAtStart = lastFetched != null || (scopeKey in st.rankingSnapshots && scopeKey !in st.provisionalSnapshots)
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
            val failureKey = accountId to scopeKey
            synchronized(lock) { loadFailures -= failureKey }
            try {
                val askedPrivate = privateSpaces()
                val res = api.fetchFeedDigestState(
                    vaultId = trimmedVaultId,
                    limit = 250,
                    lang = FeedAutoSummarizeCache.canonicalDeviceLang(),
                    privateSpaces = askedPrivate,
                )
                val staysInOrder = needForcedRefetch && keepsOrder()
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
                var ranksAnew = false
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

                            res.passes?.let { passes ->
                                val spaceOf = { cid: String -> resolveCardVault(cid, st.cardVaults[cid]) }
                                FeedPassStore.takeServer(
                                    accountId, startPasses,
                                    // One opened or liked here since may not have reached the server yet.
                                    passes.filterKeys { cardAllowed(spaceOf(it)) && !FeedSignalCollector.isEngaged(accountId, it) },
                                    asked = { vid ->
                                        if (trimmedVaultId != null) vid == trimmedVaultId
                                        else vid == null || vid in askedPrivate || mayPersist == null || mayPersist(vid)
                                    },
                                    spaceOf = { spaceOf(it) ?: trimmedVaultId?.takeIf { _ -> it in passes } },
                                    mayStore = { mayPersist?.invoke(it) == true },
                                )
                            }

                            if (st.profileEpoch == startProfileEpoch) {
                                val prevExplicitLang = SpaceFeedSettings.canonicalFeedLang(st.profile.lang)
                                    .takeIf { it.isNotEmpty() && it != SpaceFeedSettings.FEED_SUMMARY_LANG_AUTO }
                                val nextExplicitLang = SpaceFeedSettings.canonicalFeedLang(res.profile.lang)
                                    .takeIf { it.isNotEmpty() && it != SpaceFeedSettings.FEED_SUMMARY_LANG_AUTO }
                                val remoteLangChanged = (st.scopeFetchedAt.isNotEmpty() || st.cardAiById.isNotEmpty()) &&
                                    prevExplicitLang != nextExplicitLang
                                st.profile = res.profile
                                st.profileFromServer = true
                                profileUpdated = true
                                if (remoteLangChanged) {
                                    // Remote language change detected: invalidate only scopes inheriting global
                                    // `profile.lang`, preserving spaces with explicit per-space `summaryLang`.
                                    val inheritedScopes = st.scopeFetchedAt.keys.filter { k ->
                                        k == "all" || st.scopeSummaryLangs[k].isNullOrEmpty()
                                    }
                                    for (k in inheritedScopes) st.scopeFetchedAt.remove(k)
                                    st.cardAiById.entries.removeAll { (_, ai) ->
                                        val overrideLang = ai.vaultId.takeIf { it.isNotBlank() }?.let { st.scopeSummaryLangs[it] }.orEmpty()
                                        if (overrideLang.isNotEmpty()) false
                                        else if (nextExplicitLang == null) true
                                        else ai.lang.isNotBlank() && !TranslationCore.sameLanguageCode(ai.lang, nextExplicitLang)
                                    }
                                }
                            }
                            st.configuredSources = filteredConfigured
                            st.aiAvailable = res.aiAvailable
                            st.discoveries[scopeKey] = res.discoveries
                            if (res.latestMorningBriefing != null) {
                                st.latestMorningBriefing = res.latestMorningBriefing
                            } else if (trimmedVaultId == null || st.latestMorningBriefing?.scopeKey == "vault:$trimmedVaultId") {
                                st.latestMorningBriefing = null
                            }
                            for (ai in filteredEnrichments) {
                                if (putCardAiLocked(st, ai)) enrichmentsAdded = true
                            }
                            st.embeddings.putAll(res.embeddings)
                            st.embeddings.keys.retainAll(st.cardAiById.keys)
                            touchScopeLruLocked(st, scopeKey, fetchedAtNow)
                            if (trimmedVaultId != null) {
                                st.scopeSummaryLangs[trimmedVaultId] = normalizedSpaceLang
                            }
                            // Freeze `For You` order across background SWR hydration (`hadPriorCacheAtStart && !needForcedRefetch`):
                            // update ranking snapshot ONLY on cold load or explicit forced refresh.
                            ranksAnew = !hadPriorCacheAtStart || needForcedRefetch && !staysInOrder
                            if (ranksAnew || scopeKey !in st.rankingSnapshots) {
                                st.provisionalSnapshots.remove(scopeKey)
                                st.rankingSnapshots[scopeKey] = FeedRankingSnapshot(st.profile, st.votes.toMap(), fetchedAtNow)
                            }
                            if (prefs != null && trimmedVaultId != null && mayPersist?.invoke(trimmedVaultId) == true) {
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
                                    spaceSummaryLang = normalizedSpaceLang,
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
                                            mayPersist?.invoke(trimmedVaultId) == true
                                        if (ok) {
                                            st.diskCacheKnownEmpty = false
                                            useFetchedProfile = st.profileEpoch == startProfileEpoch
                                        }
                                        ok
                                    }
                                    if (stillSafe) {
                                        val prev = readPersistedBlobLocked(accountId) ?: PersistedFeedDigestBlob()
                                        val finalProfile = if (useFetchedProfile) (persistProfileSnapshot ?: prev.profile) else prev.profile
                                        val prevExplicitLang = SpaceFeedSettings.canonicalFeedLang(prev.profile?.lang)
                                            .takeIf { it.isNotEmpty() && it != SpaceFeedSettings.FEED_SUMMARY_LANG_AUTO }
                                        val finalExplicitLang = SpaceFeedSettings.canonicalFeedLang(finalProfile?.lang)
                                            .takeIf { it.isNotEmpty() && it != SpaceFeedSettings.FEED_SUMMARY_LANG_AUTO }
                                        val transitionedExplicitToAuto = prevExplicitLang != null && finalExplicitLang == null
                                        val mergedScopes = prev.scopes
                                            .filterKeys { k -> mayPersist?.invoke(k) == true }
                                            .mapValues { (_, scope) ->
                                                if (SpaceFeedSettings.canonicalFeedLang(scope.spaceSummaryLang).isNotEmpty()) {
                                                    scope
                                                } else if (finalExplicitLang != null) {
                                                    scope.copy(
                                                        enrichments = scope.enrichments.filter { ai ->
                                                            ai.lang.isBlank() || TranslationCore.sameLanguageCode(ai.lang, finalExplicitLang)
                                                        },
                                                    )
                                                } else if (transitionedExplicitToAuto) {
                                                    // Global profile.lang switched from explicit -> Auto: clear inherited enrichments so per-post auto re-hydrates cleanly.
                                                    scope.copy(enrichments = emptyList())
                                                } else {
                                                    // Default Auto mode: preserve multi-language enrichments across sibling spaces (e.g. zh-Hant PTT + en RSS).
                                                    scope
                                                }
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
                        // Keep `For You` order frozen across silent background SWR revalidations (`hadPriorCacheAtStart && !needForcedRefetch`).
                        if (ranksAnew) explicitProfileVersion++
                    }
                    // Only mark completedNormally when this session was NOT orphaned by `clear()`.
                    completedNormally = stillOwnedSession
                    needForcedRefetch = false
                    return
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                // Non-blocking: interaction UI remains usable and retries on next open or tap.
                completedNormally = synchronized(lock) {
                    val st = states[accountId]
                    st === startState && st.generation == startState.generation
                }
                if (completedNormally && (needForcedRefetch || !hadPriorCacheAtStart)) {
                    val reason = PttFeeds.friendlyError(e, "Could not load AI feed digest.")
                    synchronized(lock) { loadFailures += failureKey to reason }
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
            prevTail = st.voteTail[cardId]
            st.voteTail[cardId] = myDone
        }
        if (clamped != 0) FeedSignalCollector.markEngaged(accountId, cardId)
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
                    if (st.voteTail[cardId] === myDone) st.voteTail.remove(cardId)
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
            prevTail = st.saveTail[cardId]
            st.saveTail[cardId] = myDone
        }
        if (nextSaved) FeedSignalCollector.markEngaged(accountId, cardId)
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
                    if (st.saveTail[cardId] === myDone) st.saveTail.remove(cardId)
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
                // Its time stays, or All feeds would be put in another order under someone reading it.
                st.rankingSnapshots.computeIfPresent("all") { _, snapshot ->
                    snapshot.copy(votes = snapshot.votes.filterKeys { cid -> (st.cardVaults[cid] ?: vaultIdOfCard(cid))?.let { it !in vaultIds } == true })
                }
                st.latestMorningBriefing = null
                for (vid in vaultIds) {
                    st.vaultEvictionEpoch[vid] = st.evictionEpoch
                    st.scopeSummaryLangs.remove(vid)
                    st.rankingSnapshots.remove(vid)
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
                st.embeddings.keys.retainAll(st.cardAiById.keys)
            }
        }
        FeedOrders.forgetSpaces(vaultIds, vaultIdOfCard)
        removePersistedScopes(accountId, vaultIds)
        FeedSignalCollector.evictVaults(accountId, vaultIds)
        FeedPassStore.evictVaults(accountId, vaultIds)
        if (changed) version++
        if (previewChanged) topPreviewVersion++
    }

    /** Clears interaction & SWR cache state for one account or all accounts (optionally wiping persisted disk cache on sign-out). */
    fun clear(accountId: String? = null, forgetDisk: Boolean = false) {
        FeedOrders.forgetAll()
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
        FeedSignalCollector.reset(accountId)
        FeedPassStore.clear(accountId, forgetDisk)
        version++
        explicitProfileVersion++
        topPreviewVersion++
    }
}

/**
 * Batched implicit Feed ranking signal collector (`open`, `dwell`, `expand_summary`, `skip`, etc.)
 * posting to `POST /api/feeds/feedback/batch`, matching Web's `src/ui/useFeedSignals.ts`:
 * - Debounces `3.5s` (`FLUSH_DELAY_MS`) or flushes immediately at `8` queued events (max `20` per HTTP POST).
 * - Deduplicates `(cardId, signal)` up to `2_000` entries, a `skip` until the feed is refreshed ([startPassRound]),
 *   and tracks engaged cards up to `2_000` entries.
 * - Any positive signal marks the card engaged and strips any pending `skip` for that card.
 * - Fail-closed: strictly gated by [FeedInteractionsStore.canInteractWithFeedCard], and reset on account switch/sign-out/resetLearned.
 */
object FeedSignalCollector {
    const val FLUSH_DELAY_MS = 3_500L
    const val FLUSH_BATCH_SIZE = 8
    const val MAX_BATCH_PER_REQUEST = 20
    const val DWELL_THRESHOLD_MS = 6_000L
    const val SKIP_VISIBLE_MIN_MS = 1_500L
    private const val MAX_DEDUPE = 2_000

    private data class QueuedSignal(
        val cardId: String,
        val vaultId: String,
        val signal: String,
    )

    private class AccountQueue(val generation: Long) {
        val pending = ArrayList<QueuedSignal>()
        val sentSignals = LinkedHashSet<String>()
        val engagedCards = LinkedHashSet<String>()
        var flushJob: Job? = null
        /** Batches on their way to the server. */
        val sending = LinkedHashSet<CompletableDeferred<Unit>>()
    }

    private val lock = Any()
    private var nextGen = 1L
    private val queues = HashMap<String, AccountQueue>()

    private fun queueOfLocked(accountId: String): AccountQueue =
        queues.getOrPut(accountId) { AccountQueue(nextGen++) }

    private fun trimLru(set: LinkedHashSet<String>) {
        while (set.size > MAX_DEDUPE) {
            val oldest = set.iterator().next()
            set.remove(oldest)
        }
    }

    fun isEngaged(accountId: String?, cardId: String): Boolean {
        if (accountId.isNullOrBlank() || accountId == "local" || cardId.isBlank()) return false
        synchronized(lock) { return queues[accountId]?.engagedCards?.contains(cardId) == true }
    }

    /** Marks [cardId] as engaged, preventing future `skip` signals and removing any unsent queued `skip`. */
    fun markEngaged(accountId: String?, cardId: String) {
        if (accountId.isNullOrBlank() || accountId == "local" || cardId.isBlank()) return
        synchronized(lock) {
            val q = queueOfLocked(accountId)
            q.engagedCards.remove(cardId)
            q.engagedCards.add(cardId)
            trimLru(q.engagedCards)
            q.pending.removeAll { it.cardId == cardId && it.signal == "skip" }
            if (q.pending.isEmpty()) {
                q.flushJob?.cancel()
                q.flushJob = null
            }
        }
        FeedPassStore.forget(accountId, cardId)
    }

    /**
     * Counts a post scrolled off the top unopened, once until the feed is refreshed, and tells the server. Not one that was
     * opened, liked, saved or pinned, which For You doesn't lower.
     */
    fun trackPassed(
        accountId: String?,
        card: Card,
        vault: Vault?,
        viewOnly: Boolean,
        read: Boolean,
        mayStore: Boolean,
        api: ServerApi,
        scope: CoroutineScope,
    ): Boolean {
        if (read || card.pinnedAt != null) return false
        if (FeedInteractionsStore.voteOf(accountId, card.id) == 1 || FeedInteractionsStore.isSaved(accountId, card.id)) return false
        if (!track(accountId, card, vault, viewOnly, "skip", api, scope)) return false
        FeedPassStore.note(accountId, card.id, FeedPasses.commentCount(card.feed), card.vaultId, mayStore)
        return true
    }

    /** A feed was ranked anew, so scrolling past a post of it counts once more. [inFeed] says which are. */
    fun startPassRound(accountId: String?, inFeed: (String) -> Boolean) {
        if (accountId.isNullOrBlank()) return
        synchronized(lock) {
            queues[accountId]?.sentSignals?.removeAll { it.endsWith(":skip") && inFeed(it.removeSuffix(":skip")) }
        }
    }

    /** Sends what's waiting, for the ranking asked for next to count it. Gives up after [maxWaitMs]. */
    suspend fun settle(accountId: String?, api: ServerApi, scope: CoroutineScope, maxWaitMs: Long = 2_000L) {
        if (accountId.isNullOrBlank() || accountId == "local") return
        withTimeoutOrNull(maxWaitMs) {
            // On its own, so that giving up doesn't call off what's being sent.
            scope.launch(Dispatchers.IO) { flushNow(accountId, api) }.join()
            synchronized(lock) { queues[accountId]?.sending?.toList() }?.joinAll()
        }
    }

    /**
     * Enqueues an implicit ranking signal (`open`, `dwell`, `expand_summary`, `skip`, `pin`, `save_photo`, `todo`, `remind`, `dismiss`)
     * when the card & space pass [FeedInteractionsStore.canInteractWithFeedCard]. Says whether it was queued.
     */
    fun track(
        accountId: String?,
        card: Card?,
        vault: Vault?,
        viewOnly: Boolean,
        signal: String,
        api: ServerApi,
        scope: CoroutineScope,
    ): Boolean {
        if (accountId.isNullOrBlank() || accountId == "local") return false
        if (!FeedInteractionsStore.canInteractWithFeedCard(card, vault, viewOnly)) return false
        val cardId = card?.id?.takeIf { it.isNotBlank() } ?: return false
        val cleanSig = signal.trim().lowercase()
        if (cleanSig.isEmpty()) return false
        val isPositive = cleanSig != "skip" && cleanSig != "dismiss" && cleanSig != "vote_down"
        if (isPositive) FeedPassStore.forget(accountId, cardId)

        var shouldFlushNow = false
        var startGen = 0L
        synchronized(lock) {
            val q = queueOfLocked(accountId)
            startGen = q.generation
            if (cleanSig == "skip" && cardId in q.engagedCards) return false
            if (isPositive) {
                q.engagedCards.remove(cardId)
                q.engagedCards.add(cardId)
                trimLru(q.engagedCards)
                q.pending.removeAll { it.cardId == cardId && it.signal == "skip" }
            }
            val key = "$cardId:$cleanSig"
            if (!q.sentSignals.add(key)) return false
            trimLru(q.sentSignals)
            q.pending.add(QueuedSignal(cardId = cardId, vaultId = card.vaultId, signal = cleanSig))
            if (q.pending.size >= FLUSH_BATCH_SIZE) {
                q.flushJob?.cancel()
                q.flushJob = null
                shouldFlushNow = true
            } else if (q.flushJob == null || q.flushJob?.isActive != true) {
                q.flushJob = scope.launch(Dispatchers.IO) {
                    delay(FLUSH_DELAY_MS)
                    flushNow(accountId, api, expectedGen = startGen)
                }
            }
        }
        if (shouldFlushNow) {
            scope.launch(Dispatchers.IO) {
                flushNow(accountId, api, expectedGen = startGen)
            }
        }
        return true
    }

    /** Immediately flushes up to [MAX_BATCH_PER_REQUEST] queued events to `POST /api/feeds/feedback/batch`. */
    suspend fun flushNow(accountId: String?, api: ServerApi, expectedGen: Long? = null) {
        if (accountId.isNullOrBlank() || accountId == "local") return
        while (true) {
            val batch: List<FeedSignalEvent>
            val gen: Long
            val from: AccountQueue
            val sent = CompletableDeferred<Unit>()
            synchronized(lock) {
                val q = queues[accountId] ?: return
                if (expectedGen != null && q.generation != expectedGen) return
                if (q.pending.isEmpty()) {
                    q.flushJob = null
                    return
                }
                val take = minOf(MAX_BATCH_PER_REQUEST, q.pending.size)
                batch = q.pending.subList(0, take).map {
                    // Said only of posts that left past the top: `trackPassed` sends no other.
                    FeedSignalEvent(cardId = it.cardId, signal = it.signal, passed = it.signal == "skip")
                }
                q.pending.subList(0, take).clear()
                if (q.pending.isEmpty()) q.flushJob = null
                gen = q.generation
                from = q
                q.sending += sent
            }
            try {
                val res = api.sendFeedFeedbackBatch(batch)
                val stillCurrent = synchronized(lock) { queues[accountId]?.generation == gen }
                if (stillCurrent && res.processed > 0) {
                    // Silent live profile update — does NOT reshuffle `For You` mid-scroll (`explicit = false`).
                    FeedInteractionsStore.updateProfile(accountId, res.profile, explicit = false)
                }
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                // Best-effort implicit signals: silently drop on network error.
                return
            } finally {
                synchronized(lock) { from.sending -= sent }
                sent.complete(Unit)
            }
        }
    }

    /** Drops any unsent signals belonging to locked, encrypted, or restricted vaults before flush. */
    fun evictVaults(accountId: String?, vaultIds: Set<String>) {
        if (accountId.isNullOrBlank() || accountId == "local" || vaultIds.isEmpty()) return
        synchronized(lock) {
            val q = queues[accountId] ?: return
            q.pending.removeAll { it.vaultId in vaultIds }
            if (q.pending.isEmpty()) {
                q.flushJob?.cancel()
                q.flushJob = null
            }
        }
    }

    fun pendingCount(accountId: String?): Int {
        if (accountId.isNullOrBlank() || accountId == "local") return 0
        synchronized(lock) { return queues[accountId]?.pending?.size ?: 0 }
    }

    fun reset(accountId: String? = null) {
        synchronized(lock) {
            if (accountId == null) {
                for (q in queues.values) q.flushJob?.cancel()
                queues.clear()
            } else {
                queues.remove(accountId)?.flushJob?.cancel()
            }
        }
    }
}
