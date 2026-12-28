package dev.notesapp.app

import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.setValue
import dev.notesapp.core.FeedCardAi
import dev.notesapp.core.FeedDigest
import dev.notesapp.core.FeedTasteProfile
import dev.notesapp.core.ServerApi
import dev.notesapp.core.TranslationCore
import java.util.Locale
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred

/**
 * Per-account in-memory cache of the user's on-open Auto-Summarize preferences (post + comments + language)
 * and recently loaded/generated [FeedCardAi] summaries, mirroring Web's `src/ui/feedAutoSummarizePrefs.ts`.
 *
 * Cleared on sign-out/account switch (`AppModel.resetSessionState`) and evicted for locked vaults
 * (`AppModel.clearPrivateUiState`) so private data never lingers across accounts or lock boundaries.
 */
data class FeedAutoSummarizePrefs(
    val autoSummarizePosts: Boolean = false,
    val autoSummarizePostSources: List<String> = emptyList(),
    val autoSummarizeComments: Boolean = false,
    val autoSummarizeSources: List<String> = emptyList(),
    val lang: String = "",
)

object FeedAutoSummarizeCache {
    private const val PREFS_TTL_MS = 5 * 60_000L
    private const val MAX_CACHED_CARD_AI = 500

    private data class PrefsEntry(
        val prefs: FeedAutoSummarizePrefs,
        val fetchedAt: Long,
    )

    private val lock = Any()
    private val prefsByAccount = HashMap<String, PrefsEntry>()
    private val inflightByAccount = HashMap<String, CompletableDeferred<FeedAutoSummarizePrefs?>>()
    private val cardAiByAccount = HashMap<String, LinkedHashMap<String, FeedCardAi>>()
    private var mutationVersion = 0L

    /** Compose-observable revision bumped on every cache mutation so open screens react immediately. */
    var version by mutableIntStateOf(0)
        private set

    fun canonicalDeviceLang(): String =
        TranslationCore.defaultTargetLanguage(Locale.getDefault())

    fun resolvedLang(prefs: FeedAutoSummarizePrefs?): String? =
        prefs?.let { it.lang.ifBlank { canonicalDeviceLang() } }

    fun peekPrefs(accountId: String?): FeedAutoSummarizePrefs? {
        if (accountId.isNullOrBlank() || accountId == "local") return null
        synchronized(lock) {
            return prefsByAccount[accountId]?.prefs
        }
    }

    fun updatePrefs(accountId: String?, profile: FeedTasteProfile) {
        if (accountId.isNullOrBlank() || accountId == "local") return
        val next = FeedAutoSummarizePrefs(
            autoSummarizePosts = profile.autoSummarizePosts,
            autoSummarizePostSources = FeedDigest.sanitizeSourceKeyList(profile.autoSummarizePostSources),
            autoSummarizeComments = profile.autoSummarizeComments,
            autoSummarizeSources = FeedDigest.sanitizeSourceKeyList(profile.autoSummarizeSources),
            lang = profile.lang.trim(),
        )
        synchronized(lock) {
            mutationVersion++
            inflightByAccount.remove(accountId)
            val prev = prefsByAccount[accountId]?.prefs
            // Invalidate cached per-card summaries when the user switches AI digest language.
            if (prev != null && prev.lang != next.lang) {
                cardAiByAccount.remove(accountId)
            }
            prefsByAccount[accountId] = PrefsEntry(next, System.currentTimeMillis())
        }
        version++
    }

    fun getCachedCardAi(accountId: String?, cardId: String, expectedLang: String? = null): FeedCardAi? {
        if (accountId.isNullOrBlank() || accountId == "local" || cardId.isBlank()) return null
        val entry = synchronized(lock) {
            cardAiByAccount[accountId]?.get(cardId)
        } ?: return null
        if (!expectedLang.isNullOrBlank() && entry.lang.isNotBlank() &&
            !TranslationCore.sameLanguageCode(entry.lang, expectedLang)
        ) {
            return null
        }
        return entry
    }

    fun putCachedCardAiBatch(accountId: String?, items: List<FeedCardAi>) {
        if (accountId.isNullOrBlank() || accountId == "local" || items.isEmpty()) return
        var added = false
        synchronized(lock) {
            val map = cardAiByAccount.getOrPut(accountId) { LinkedHashMap() }
            for (item in items) {
                if (item.cardId.isBlank() || item.summary.isBlank()) continue
                map.remove(item.cardId)
                map[item.cardId] = item
                added = true
            }
            while (map.size > MAX_CACHED_CARD_AI) {
                val oldestKey = map.entries.firstOrNull()?.key ?: break
                map.remove(oldestKey)
            }
        }
        if (added) version++
    }

    fun evictVaults(accountId: String?, vaultIds: Set<String>) {
        if (accountId.isNullOrBlank() || vaultIds.isEmpty()) return
        var removed = false
        synchronized(lock) {
            val map = cardAiByAccount[accountId] ?: return
            val it = map.entries.iterator()
            while (it.hasNext()) {
                if (it.next().value.vaultId in vaultIds) {
                    it.remove()
                    removed = true
                }
            }
        }
        if (removed) version++
    }

    fun clear(accountId: String? = null) {
        synchronized(lock) {
            mutationVersion++
            if (accountId != null) {
                prefsByAccount.remove(accountId)
                inflightByAccount.remove(accountId)?.complete(null)
                cardAiByAccount.remove(accountId)
            } else {
                prefsByAccount.clear()
                inflightByAccount.values.forEach { it.complete(null) }
                inflightByAccount.clear()
                cardAiByAccount.clear()
            }
        }
        version++
    }

    suspend fun ensureLoaded(accountId: String?, api: ServerApi): FeedAutoSummarizePrefs? {
        if (accountId.isNullOrBlank() || accountId == "local") return null
        val now = System.currentTimeMillis()
        var existingDeferred: CompletableDeferred<FeedAutoSummarizePrefs?>? = null
        var myDeferred: CompletableDeferred<FeedAutoSummarizePrefs?>? = null
        var startVersion = 0L

        synchronized(lock) {
            val cached = prefsByAccount[accountId]
            if (cached != null && now - cached.fetchedAt <= PREFS_TTL_MS) {
                return cached.prefs
            }
            val inflight = inflightByAccount[accountId]
            if (inflight != null) {
                existingDeferred = inflight
            } else {
                startVersion = mutationVersion
                myDeferred = CompletableDeferred()
                inflightByAccount[accountId] = myDeferred!!
            }
        }

        existingDeferred?.let { return it.await() }
        val deferred = myDeferred!!
        var resolved: FeedAutoSummarizePrefs? = null
        try {
            val res = api.fetchFeedDigestState(limit = 1, lang = canonicalDeviceLang(), privateSpaces = emptyList())
            val next = FeedAutoSummarizePrefs(
                autoSummarizePosts = res.profile.autoSummarizePosts,
                autoSummarizePostSources = FeedDigest.sanitizeSourceKeyList(res.profile.autoSummarizePostSources),
                autoSummarizeComments = res.profile.autoSummarizeComments,
                autoSummarizeSources = FeedDigest.sanitizeSourceKeyList(res.profile.autoSummarizeSources),
                lang = res.profile.lang.trim(),
            )
            var changed = false
            synchronized(lock) {
                if (mutationVersion != startVersion) {
                    resolved = prefsByAccount[accountId]?.prefs
                } else {
                    val prev = prefsByAccount[accountId]?.prefs
                    if (prev != null && prev.lang != next.lang) {
                        cardAiByAccount.remove(accountId)
                    }
                    prefsByAccount[accountId] = PrefsEntry(next, System.currentTimeMillis())
                    resolved = next
                    changed = true
                }
            }
            if (res.enrichments.isNotEmpty() && changed) {
                putCachedCardAiBatch(accountId, res.enrichments)
            }
            if (changed) version++
            return resolved
        } catch (e: CancellationException) {
            throw e
        } catch (_: Exception) {
            return null
        } finally {
            synchronized(lock) {
                if (inflightByAccount[accountId] === deferred) {
                    inflightByAccount.remove(accountId)
                }
            }
            deferred.complete(resolved)
        }
    }
}

@Composable
fun rememberFeedAutoSummarizePrefs(enabled: Boolean): FeedAutoSummarizePrefs? {
    val model = LocalModel.current
    val accountId = model.accountId
    // Subscribe to cache updates so Settings changes propagate immediately to open post screens.
    @Suppress("UNUSED_VARIABLE")
    val tick = FeedAutoSummarizeCache.version

    LaunchedEffect(enabled, accountId) {
        if (!enabled || accountId.isBlank() || accountId == "local") return@LaunchedEffect
        FeedAutoSummarizeCache.ensureLoaded(accountId, model.api)
    }

    if (!enabled || accountId.isBlank() || accountId == "local") return null
    return FeedAutoSummarizeCache.peekPrefs(accountId)
}
