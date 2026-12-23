package dev.notesapp.app

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Close
import androidx.compose.material.icons.outlined.MoreHoriz
import androidx.compose.material.icons.outlined.Translate
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Checkbox
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.google.mlkit.nl.languageid.LanguageIdentification
import com.google.mlkit.nl.translate.TranslateLanguage
import com.google.mlkit.nl.translate.Translation
import com.google.mlkit.nl.translate.TranslatorOptions
import dev.notesapp.core.Card
import dev.notesapp.core.CardReply
import dev.notesapp.core.CardStore
import dev.notesapp.core.Doc
import dev.notesapp.core.InferredSendLanguage
import dev.notesapp.core.ResolvedBubbleTranslation
import dev.notesapp.core.SavedTranslation
import dev.notesapp.core.SentTranslation
import dev.notesapp.core.ServerApi
import dev.notesapp.core.SpaceTranslateConfig
import dev.notesapp.core.SyncedTranslation
import dev.notesapp.core.TranslateDisplayMode
import dev.notesapp.core.TranslateUsage
import dev.notesapp.core.TranslationCore
import dev.notesapp.core.TranslationEngine
import dev.notesapp.core.Vault
import dev.notesapp.core.translationEngineLabel
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancelChildren
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonElement
import kotlin.coroutines.resume

/**
 * Whole-space & per-entry translation engine on Android, matching Web (`src/ui/translate.ts` + `spaceTranslate.tsx`)
 * and sharing the exact same server endpoints, D1 `card_translations` cache, and synced `drafts` (`kind = "translate"`).
 */
object Translations {
    sealed class State {
        data object Working : State()
        data class Done(val kept: SavedTranslation) : State() {
            val to: String get() = kept.to
            val from: String get() = kept.from
            val shown: Boolean get() = kept.shown
            val via: TranslationEngine? get() = kept.via
        }
    }

    enum class SpaceStatus { Idle, Working, Limit, Unavailable, Failed }

    data class DraftTranslateResult(
        val kind: String, // "done" | "same" | "limit" | "failed"
        val from: String = "und",
        val to: String = "",
        val pieces: List<String> = emptyList(),
        val via: TranslationEngine? = null,
        val sig: String? = null,
    )

    private const val CURSOR_KEY = "translations:since"
    private const val MAX_ENTRY_PIECES = 60
    private const val MAX_ENTRY_CHARS = 8000
    private const val BATCH_SIZE = 8
    private const val BATCH_MAX_CHARS = 10_000

    /** Reactive per-card translation states observed by Compose bubbles, reply quotes, and pinned banners. */
    val states = mutableStateMapOf<String, State>()
    /** Per-space configs synced via `Drafts` (`kind = "translate"`, `key = vaultId`). */
    val spaceConfigs = mutableStateMapOf<String, SpaceTranslateConfig>()
    /** Account-wide "Do not auto-translate" language list synced via `Drafts` (`key = "_prefs"`). */
    var skipLangs by mutableStateOf<List<String>>(emptyList()); private set
    /** Daily server Gemma 4 quota (`used / limit`). */
    var usage by mutableStateOf<TranslateUsage?>(null); private set
    /** Bumped on any translation or config mutation so sidebar previews and selectors recompute. */
    var revision by mutableIntStateOf(0); private set

    /** Live status for the currently open space's auto-translation drain loop. */
    val spaceStatus = mutableStateMapOf<String, SpaceStatus>()
    val spaceWorkingCount = mutableStateMapOf<String, Int>()
    val spaceTranslatingAll = mutableStateMapOf<String, Boolean>()

    private data class SameMemo(val source: String, val to: String, val from: String, val skipKey: String)
    private data class PendingItem(
        val cardId: String,
        val vaultId: String,
        val pieces: List<String>,
        val createdAt: Long,
        val upgradeDevice: Boolean = false,
    )

    private val sameCache = LinkedHashMap<String, SameMemo>()
    private val pendingByVault = LinkedHashMap<String, LinkedHashMap<String, PendingItem>>()
    private val failedByVault = LinkedHashMap<String, MutableSet<String>>()
    private val drainJobs = LinkedHashMap<String, Job>()
    private val haltedVaults = HashSet<String>()
    private val prefetchedSpace = HashSet<String>()

    private var boundStore: CardStore? = null
    private var boundAccountId: String = ""
    private var forgetGen: Int = 0
    private val ioScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)

    private fun bump() {
        revision++
    }

    /** Synchronously clears in-memory translation state on sign-out or account switch. */
    fun detachAccount() {
        boundStore = null
        boundAccountId = ""
        forgetGen++
        ioScope.coroutineContext.cancelChildren()
        drainJobs.values.forEach { it.cancel() }
        drainJobs.clear()
        pendingByVault.clear()
        failedByVault.clear()
        haltedVaults.clear()
        prefetchedSpace.clear()
        spaceStatus.clear()
        spaceWorkingCount.clear()
        spaceTranslatingAll.clear()
        states.clear()
        sameCache.clear()
        usage = null
        spaceConfigs.clear()
        skipLangs = emptyList()
        closeCaptionTranslators()
        bump()
    }

    /** Binds to the active account's SQLite store, hydrating persisted translations off the main thread. */
    suspend fun bindAccount(
        store: CardStore?,
        accountId: String,
        disallowedCard: (String) -> Boolean = { false },
    ) {
        detachAccount()
        boundStore = store
        boundAccountId = accountId
        loadDraftConfigs()
        if (store != null) {
            val saved = withContext(Dispatchers.IO) { runCatching { store.listTranslations() }.getOrDefault(emptyList()) }
            if (boundStore !== store || boundAccountId != accountId) return
            for (t in saved) {
                if (disallowedCard(t.cardId)) continue
                if (t.same || t.pieces.isEmpty()) {
                    sameCache[t.cardId] = SameMemo(t.source, t.to, t.from, t.skipKey)
                } else {
                    states[t.cardId] = State.Done(t)
                }
            }
            bump()
        }
    }

    /** Loads per-space translation configs and `skipLangs` from `Drafts`. */
    fun loadDraftConfigs() {
        spaceConfigs.clear()
        skipLangs = emptyList()
        for ((key, raw) in Drafts.list(TranslationCore.DRAFT_KIND)) {
            if (key == TranslationCore.PREFS_KEY) {
                skipLangs = TranslationCore.parseSkipLangsDraft(raw)
            } else {
                spaceConfigs[key] = TranslationCore.parseSpaceTranslate(raw)
            }
        }
        bump()
    }

    /** Applies a remote `translate` draft update arriving from Web, Apple, or another Android device. */
    fun applyRemoteDraft(key: String, value: JsonElement?) {
        if (key == TranslationCore.PREFS_KEY) {
            skipLangs = TranslationCore.parseSkipLangsDraft(value)
        } else if (value == null) {
            spaceConfigs.remove(key)
        } else {
            spaceConfigs[key] = TranslationCore.parseSpaceTranslate(value)
        }
        bump()
    }

    fun configFor(vaultId: String?): SpaceTranslateConfig {
        if (vaultId.isNullOrBlank()) return SpaceTranslateConfig()
        return spaceConfigs[vaultId] ?: TranslationCore.parseSpaceTranslate(Drafts.get(TranslationCore.DRAFT_KIND, vaultId))
    }

    fun updateSpaceConfig(vaultId: String, transform: (SpaceTranslateConfig) -> SpaceTranslateConfig) {
        val current = configFor(vaultId)
        val next = transform(current)
        if (next == current) return
        spaceConfigs[vaultId] = next
        Drafts.set(TranslationCore.DRAFT_KIND, vaultId, TranslationCore.encodeSpaceTranslate(next))
        if (!next.enabled) {
            stopTranslateAll(vaultId)
            spaceStatus[vaultId] = SpaceStatus.Idle
        } else if (next.to != current.to) {
            haltedVaults.remove(vaultId)
            failedByVault.remove(vaultId)
            prefetchedSpace.remove("$boundAccountId:$vaultId:${next.to}")
        }
        bump()
    }

    fun toggleSkipLang(code: String) {
        val next = if (TranslationCore.matchesSkipLang(code, skipLangs)) {
            skipLangs.filterNot { TranslationCore.sameLanguageCode(it, code) }
        } else {
            skipLangs + code
        }
        skipLangs = TranslationCore.parseSkipLangsDraft(TranslationCore.encodeSkipLangsDraft(next))
        Drafts.set(TranslationCore.DRAFT_KIND, TranslationCore.PREFS_KEY, TranslationCore.encodeSkipLangsDraft(skipLangs))
        bump()
    }

    fun savedOf(cardId: String): SavedTranslation? = (states[cardId] as? State.Done)?.kept

    fun isWorking(cardId: String): Boolean = states[cardId] is State.Working

    fun detectedFromOf(cardId: String): String? {
        savedOf(cardId)?.from?.takeIf { it.isNotBlank() && it != "und" }?.let { return it }
        return sameCache[cardId]?.from?.takeIf { it.isNotBlank() && it != "und" }
    }

    private fun isKnownSame(cardId: String, source: String, to: String, skip: List<String>): Boolean {
        val hit = sameCache[cardId] ?: return false
        if (hit.source != source) return false
        if (hit.from != "und") {
            if (TranslationCore.sameLanguageCode(hit.from, to)) return true
            if (TranslationCore.matchesSkipLang(hit.from, skip)) return true
        }
        return TranslationCore.sameLanguageCode(hit.to, to) && hit.skipKey == TranslationCore.skipKeyOf(skip)
    }

    private fun persist(t: SavedTranslation, keep: Boolean) {
        if (!keep) return
        val store = boundStore ?: return
        ioScope.launch { runCatching { store.putTranslation(t) } }
    }

    private fun persistBatch(items: List<SavedTranslation>) {
        if (items.isEmpty()) return
        val store = boundStore ?: return
        ioScope.launch { runCatching { store.putTranslations(items) } }
    }

    private fun saveSame(cardId: String, memo: SameMemo, keep: Boolean) {
        sameCache[cardId] = memo
        if (!keep) return
        val row = SavedTranslation(
            cardId = cardId,
            source = memo.source,
            pieces = emptyList(),
            from = memo.from,
            to = memo.to,
            shown = false,
            auto = true,
            same = true,
            skipKey = memo.skipKey,
            savedAt = System.currentTimeMillis(),
        )
        persist(row, keep = true)
    }

    fun show(cardId: String, shown: Boolean, manual: Boolean = false) {
        val cur = savedOf(cardId) ?: return
        val next = cur.copy(shown = shown, auto = if (manual) false else cur.auto)
        states[cardId] = State.Done(next)
        if (next.savedAt > 0L) persist(next, keep = true)
        bump()
    }

    fun seedLocal(
        cardId: String,
        source: String,
        pieces: List<String>,
        from: String,
        to: String,
        shown: Boolean = true,
        auto: Boolean = false,
        via: TranslationEngine? = null,
        keep: Boolean = false,
    ) {
        val made = SavedTranslation(
            cardId = cardId,
            source = source,
            pieces = pieces,
            from = from,
            to = to,
            shown = shown,
            auto = auto,
            via = via,
            savedAt = if (keep) System.currentTimeMillis() else 0L,
        )
        states[cardId] = State.Done(made)
        persist(made, keep)
        bump()
    }

    /** Clears translations matching `drop` (e.g., locked, encrypted, or Cloud-translation-off spaces). */
    fun forget(includeMemory: Boolean = true, drop: (String) -> Boolean) {
        val gone = mutableListOf<String>()
        val diskGone = mutableListOf<String>()
        for ((id, st) in states.entries.toList()) {
            if (!drop(id)) continue
            val saved = (st as? State.Done)?.kept
            val onDisk = (saved?.savedAt ?: 0L) > 0L
            if (includeMemory || onDisk) {
                gone.add(id)
                if (onDisk) diskGone.add(id)
            }
        }
        sameCache.keys.toList().filter(drop).forEach {
            sameCache.remove(it)
            diskGone.add(it)
        }
        if (gone.isNotEmpty() || diskGone.isNotEmpty()) {
            forgetGen++
            gone.forEach { states.remove(it) }
            val store = boundStore
            if (diskGone.isNotEmpty() && store != null) {
                val unique = diskGone.distinct()
                ioScope.launch { runCatching { store.deleteTranslations(unique) } }
            }
            bump()
        }
    }

    /**
     * Purges disallowed persisted translations when space privacy settings change:
     * encrypted spaces never keep disk rows; cloud-translate-off spaces drop cached server rows while keeping on-device ones.
     */
    fun purgeDisallowedVaults(vaults: List<Vault>, vaultOf: (String) -> String?) {
        val encryptedIds = vaults.filter { it.isEncrypted }.map { it.id }.toSet()
        val cloudOffIds = vaults.filter { !it.isEncrypted && !it.allowsCloudTranslate }.map { it.id }.toSet()
        if (encryptedIds.isEmpty() && cloudOffIds.isEmpty()) return
        val memGone = mutableListOf<String>()
        val diskGone = mutableListOf<String>()
        for ((id, st) in states.entries.toList()) {
            val vid = vaultOf(id) ?: continue
            val saved = (st as? State.Done)?.kept ?: continue
            if (vid in encryptedIds && saved.savedAt > 0L) {
                diskGone.add(id)
                states[id] = State.Done(saved.copy(savedAt = 0L))
            } else if (vid in cloudOffIds && saved.via == TranslationEngine.server) {
                memGone.add(id)
                if (saved.savedAt > 0L) diskGone.add(id)
            }
        }
        for (id in sameCache.keys.toList()) {
            val vid = vaultOf(id) ?: continue
            if (vid in encryptedIds) diskGone.add(id)
        }
        if (memGone.isNotEmpty() || diskGone.isNotEmpty()) {
            memGone.forEach { states.remove(it) }
            val store = boundStore
            if (diskGone.isNotEmpty() && store != null) {
                val unique = diskGone.distinct()
                ioScope.launch { runCatching { store.deleteTranslations(unique) } }
            }
            bump()
        }
    }

    /** Merges durable Gemma 4 translations pulled from D1 into memory and SQLite (batched in one transaction). */
    fun hydrateSynced(items: List<SyncedTranslation>, auto: Boolean = true, vaultOf: (String) -> String? = { null }): Int {
        if (items.isEmpty()) return 0
        var updated = 0
        val toPersist = mutableListOf<SavedTranslation>()
        val nowMs = System.currentTimeMillis()
        for (item in items) {
            if (item.pieces.isEmpty()) {
                val prev = sameCache[item.cardId]
                if (prev == null || prev.source != item.source || prev.to != item.to || prev.from != item.from) {
                    val memo = SameMemo(item.source, item.to, item.from, "")
                    sameCache[item.cardId] = memo
                    toPersist.add(
                        SavedTranslation(
                            cardId = item.cardId,
                            source = memo.source,
                            pieces = emptyList(),
                            from = memo.from,
                            to = memo.to,
                            shown = false,
                            auto = true,
                            same = true,
                            skipKey = "",
                            savedAt = nowMs,
                        ),
                    )
                    updated++
                }
                continue
            }
            if (states[item.cardId] is State.Working) continue
            val existing = savedOf(item.cardId)
            // In shared spaces where another member translates into a different language, keep our space's active target.
            if (existing != null && existing.source == item.source) {
                val activeTarget = vaultOf(item.cardId)?.let { spaceConfigs[it] }?.takeIf { it.enabled }?.to
                if (activeTarget != null && TranslationCore.sameLanguageCode(existing.to, activeTarget) && !TranslationCore.sameLanguageCode(item.to, activeTarget)) {
                    continue
                }
            }
            val sameTarget = existing != null && existing.source == item.source && TranslationCore.sameLanguageCode(existing.to, item.to)
            val next = SavedTranslation(
                cardId = item.cardId,
                source = item.source,
                pieces = item.pieces,
                from = item.from,
                to = item.to,
                shown = if (sameTarget) existing!!.shown else true,
                auto = if (sameTarget) existing!!.auto else auto,
                via = TranslationEngine.server,
                savedAt = nowMs,
            )
            if (existing != null &&
                existing.source == next.source &&
                existing.to == next.to &&
                existing.from == next.from &&
                existing.shown == next.shown &&
                existing.auto == next.auto &&
                existing.via == next.via &&
                existing.pieces == next.pieces
            ) continue
            states[item.cardId] = State.Done(next)
            toPersist.add(next)
            updated++
        }
        persistBatch(toPersist)
        if (updated > 0) bump()
        return updated
    }

    /** Incrementally pulls durable Gemma 4 translations from D1 across devices & shared-space members. */
    suspend fun syncFromServer(model: AppModel) {
            val acc = boundAccountId
            val store = boundStore ?: return
            if (acc.isEmpty() || model.api.token == null) return
            var since = withContext(Dispatchers.IO) { runCatching { store.getMeta(CURSOR_KEY)?.toLongOrNull() }.getOrNull() } ?: 0L
            for (page in 0 until 5) {
                val res = withContext(Dispatchers.IO) { model.api.fetchTranslations(since = since) } ?: break
                if (boundAccountId != acc || boundStore !== store) return
                val allowed = res.translations.filter { item ->
                    val vid = model.card(item.cardId)?.vaultId ?: model.index.lockedCards[item.cardId]
                    val v = vid?.let { model.vault(it) }
                    v != null && v.allowsCloudTranslate && v.id !in model.lockedVaults
                }
                hydrateSynced(allowed, auto = true, vaultOf = { model.card(it)?.vaultId })
                if (res.next > since) {
                    since = res.next
                    withContext(Dispatchers.IO) { runCatching { store.setMeta(CURSOR_KEY, since.toString()) } }
                }
                if (!res.more) break
            }
        }

        /** Pre-fetches durable D1 translations for a single space & target language before lazy batching runs. */
        suspend fun loadSpaceFromServer(model: AppModel, vaultId: String, to: String) {
            val acc = boundAccountId
            if (acc.isEmpty() || model.api.token == null) return
            val vault = model.vault(vaultId) ?: return
            if (!vault.allowsCloudTranslate || vaultId in model.lockedVaults) return
            val res = withContext(Dispatchers.IO) { model.api.fetchTranslations(vaultId = vaultId, to = to) } ?: return
            if (boundAccountId != acc) return
            val liveVault = model.vault(vaultId) ?: return
            if (!liveVault.allowsCloudTranslate || vaultId in model.lockedVaults) return
            hydrateSynced(res.translations, auto = true, vaultOf = { model.card(it)?.vaultId })
        }

        suspend fun refreshUsage(model: AppModel) {
            val acc = boundAccountId
            if (acc.isEmpty() || model.api.token == null) return
            val got = withContext(Dispatchers.IO) { model.api.fetchTranslateUsage() } ?: return
            if (boundAccountId != acc) return
            usage = got
        }

        /** Single-entry manual translation: server Gemma 4 when allowed, else Android ML Kit on-device fallback. */
        fun translate(card: Card, model: AppModel, explicitTo: String? = null) {
            val pieces = TranslationCore.extractCardTranslationPieces(card, model.index.titleOf) ?: return
            val source = pieces.joinToString("\n")
            val vault = model.vault(card.vaultId)
            val allowCloud = vault?.allowsCloudTranslate == true && card.vaultId !in model.lockedVaults
        val target = explicitTo ?: TranslationCore.deviceLanguage()
        val otherwise = if (explicitTo != null) null else if (TranslationCore.sameLanguageCode(target, "en")) null else "en"
        val startGen = forgetGen
        val acc = boundAccountId
        states[card.id] = State.Working
        bump()

        model.scope.launch {
            var done: SavedTranslation? = null
            var hitLimit = false
            if (allowCloud && model.api.token != null) {
                when (val r = withContext(Dispatchers.IO) { model.api.translate(card.id, pieces, target, otherwise, card.vaultId) }) {
                    is ServerApi.Translated.Done -> {
                        r.usage?.let { usage = it }
                        done = SavedTranslation(
                            cardId = card.id,
                            source = source,
                            pieces = r.pieces,
                            from = r.from,
                            to = r.to,
                            shown = true,
                            auto = false,
                            via = TranslationEngine.server,
                            savedAt = System.currentTimeMillis(),
                        )
                    }
                    is ServerApi.Translated.Same -> {
                        r.usage?.let { usage = it }
                        if (boundAccountId == acc && forgetGen == startGen) {
                            states.remove(card.id)
                            bump()
                            model.say("It's in ${TranslationCore.languageName(r.from.ifEmpty { target })} already.")
                        }
                        return@launch
                    }
                    is ServerApi.Translated.Limit -> {
                        r.usage?.let { usage = it }
                        hitLimit = true
                    }
                    ServerApi.Translated.Failed -> {}
                }
            }
            if (done == null) {
                val dev = onDevice(pieces, target, skip = emptyList(), explicitTo = explicitTo)
                if (dev != null) {
                    if (dev.same) {
                        if (boundAccountId == acc && forgetGen == startGen) {
                            states.remove(card.id)
                            bump()
                            model.say("It's in ${TranslationCore.languageName(dev.from)} already.")
                        }
                        return@launch
                    }
                    // Keep transient fallbacks in memory only for cloud-enabled spaces so reconnect upgrades them.
                    val persistDevice = !allowCloud && vault?.isEncrypted != true
                    done = SavedTranslation(
                        cardId = card.id,
                        source = source,
                        pieces = dev.pieces,
                        from = dev.from,
                        to = dev.to,
                        shown = true,
                        auto = false,
                        via = TranslationEngine.device,
                        savedAt = if (persistDevice) System.currentTimeMillis() else 0L,
                    )
                }
            }
            if (boundAccountId != acc || forgetGen != startGen) {
                if (states[card.id] is State.Working) {
                    states.remove(card.id)
                    bump()
                }
                return@launch
            }
            if (done != null) {
                sameCache.remove(card.id)
                states[card.id] = State.Done(done)
                if (done.savedAt > 0L) persist(done, keep = true)
                bump()
            } else {
                states.remove(card.id)
                bump()
                model.say(if (hitLimit) "Daily translation limit reached. More tomorrow." else "Couldn't translate just now.")
            }
        }
    }

    /** Translates unsaved composer text ("Translate on send"), returning server Gemma 4 proof `sig` when from server. */
    suspend fun translateDraftText(pieces: List<String>, to: String, allowCloud: Boolean, model: AppModel): DraftTranslateResult {
        if (!TranslationCore.hasTranslatableText(pieces)) return DraftTranslateResult("same", from = to, to = to)
        var hitLimit = false
        if (allowCloud && model.api.token != null) {
            when (val r = withContext(Dispatchers.IO) { model.api.translateText(pieces, to) }) {
                is ServerApi.Translated.Done -> {
                    r.usage?.let { usage = it }
                    return DraftTranslateResult("done", from = r.from, to = r.to, pieces = r.pieces, via = TranslationEngine.server, sig = r.sig)
                }
                is ServerApi.Translated.Same -> {
                    r.usage?.let { usage = it }
                    return DraftTranslateResult("same", from = r.from, to = to, via = TranslationEngine.server)
                }
                is ServerApi.Translated.Limit -> {
                    r.usage?.let { usage = it }
                    hitLimit = true
                }
                ServerApi.Translated.Failed -> {}
            }
        }
        val dev = onDevice(pieces, to, skip = emptyList(), explicitTo = to)
        if (dev != null) {
            return if (dev.same) DraftTranslateResult("same", from = dev.from, to = to, via = TranslationEngine.device)
            else DraftTranslateResult("done", from = dev.from, to = dev.to, pieces = dev.pieces, via = TranslationEngine.device)
        }
        return DraftTranslateResult(if (hitLimit) "limit" else "failed")
    }

    /** Enqueues a visible/incoming entry for whole-space auto-translation. */
    fun requestAutoTranslate(card: Card, pieces: List<String>, model: AppModel, upgradeDevice: Boolean = false) {
        if (card.viewOnce) return
        val vaultId = card.vaultId
        val cfg = configFor(vaultId)
        if (!cfg.enabled || vaultId in haltedVaults) return
        if (!upgradeDevice && failedByVault[vaultId]?.contains(card.id) == true) return
        if (pieces.isEmpty() || pieces.size > MAX_ENTRY_PIECES || pieces.sumOf { it.length } > MAX_ENTRY_CHARS) return
        if (!TranslationCore.hasTranslatableText(pieces)) return
        val source = pieces.joinToString("\n")
        if (isKnownSame(card.id, source, cfg.to, skipLangs)) return
        if (states[card.id] is State.Working) return
        val existing = savedOf(card.id)
        if (existing != null && existing.source == source && TranslationCore.sameLanguageCode(existing.to, cfg.to)) {
            val allowCloud = model.vault(vaultId)?.allowsCloudTranslate == true && vaultId !in model.lockedVaults
            if (!(upgradeDevice && allowCloud && existing.via == TranslationEngine.device)) return
        }
        val map = pendingByVault.getOrPut(vaultId) { LinkedHashMap() }
        map[card.id] = PendingItem(card.id, vaultId, pieces, card.createdAt, upgradeDevice)
        scheduleDrain(vaultId, model)
    }

    fun translateAll(vaultId: String, cards: List<Card>, model: AppModel) {
        val cfg = configFor(vaultId)
        if (!cfg.enabled) return
        haltedVaults.remove(vaultId)
        failedByVault.remove(vaultId)
        var added = 0
        for (card in cards) {
            if (card.viewOnce) continue
            val pieces = TranslationCore.extractCardTranslationPieces(card, model.index.titleOf) ?: continue
            requestAutoTranslate(card, pieces, model)
            added++
        }
        if (added > 0 || !pendingByVault[vaultId].isNullOrEmpty()) {
            spaceTranslatingAll[vaultId] = true
            scheduleDrain(vaultId, model, immediate = true)
        }
    }

    fun stopTranslateAll(vaultId: String) {
        pendingByVault.remove(vaultId)
        drainJobs.remove(vaultId)?.cancel()
        spaceTranslatingAll[vaultId] = false
        spaceWorkingCount[vaultId] = 0
        if (spaceStatus[vaultId] == SpaceStatus.Working) spaceStatus[vaultId] = SpaceStatus.Idle
    }

    fun retrySpace(vaultId: String, cards: List<Card>, model: AppModel) {
        haltedVaults.remove(vaultId)
        failedByVault.remove(vaultId)
        spaceStatus[vaultId] = SpaceStatus.Idle
        for (card in cards.takeLast(40)) {
            if (card.viewOnce) continue
            val pieces = TranslationCore.extractCardTranslationPieces(card, model.index.titleOf) ?: continue
            requestAutoTranslate(card, pieces, model)
        }
        scheduleDrain(vaultId, model, immediate = true)
    }

    /** Upgrades any in-memory on-device fallback entries to server Gemma 4 after reconnecting / syncing. */
    fun upgradeDeviceFallbacksIfNeeded(model: AppModel) {
        if (model.api.token == null) return
        val u = usage
        if (u != null && u.used >= u.limit) return
        for ((vaultId, cfg) in spaceConfigs.entries.toList()) {
            if (!cfg.enabled || vaultId in haltedVaults) continue
            val vault = model.vault(vaultId) ?: continue
            if (!vault.allowsCloudTranslate) continue
            failedByVault.remove(vaultId)
            var foundAny = false
            for (card in model.index.live) {
                if (card.vaultId != vaultId) continue
                val existing = savedOf(card.id) ?: continue
                if (existing.via != TranslationEngine.device || !TranslationCore.sameLanguageCode(existing.to, cfg.to)) continue
                val pieces = TranslationCore.extractCardTranslationPieces(card, model.index.titleOf) ?: continue
                if (pieces.joinToString("\n") != existing.source) continue
                requestAutoTranslate(card, pieces, model, upgradeDevice = true)
                foundAny = true
            }
            if (foundAny) {
                model.scope.launch {
                    loadSpaceFromServer(model, vaultId, cfg.to)
                    scheduleDrain(vaultId, model, immediate = true)
                }
            }
        }
    }

    private fun scheduleDrain(vaultId: String, model: AppModel, immediate: Boolean = false) {
        if (drainJobs[vaultId]?.isActive == true) {
            spaceWorkingCount[vaultId] = pendingByVault[vaultId]?.size ?: 0
            return
        }
        val acc = boundAccountId
        drainJobs[vaultId] = model.scope.launch {
            if (!immediate) delay(220L)
            val cfg = configFor(vaultId)
            val initialAllowCloud = model.vault(vaultId)?.allowsCloudTranslate == true && vaultId !in model.lockedVaults
            val spaceKey = "$acc:$vaultId:${cfg.to}"
            if (initialAllowCloud && spaceKey !in prefetchedSpace) {
                prefetchedSpace.add(spaceKey)
                loadSpaceFromServer(model, vaultId, cfg.to)
            }
            while (boundAccountId == acc && vaultId !in haltedVaults) {
                val queue = pendingByVault[vaultId]
                if (queue.isNullOrEmpty()) break
                if (vaultId in model.lockedVaults) {
                    queue.clear()
                    break
                }
                val liveCfg = configFor(vaultId)
                if (!liveCfg.enabled) {
                    queue.clear()
                    break
                }
                // Re-evaluate cloud permission every batch so encrypting or disabling cloud translate mid-drain fails closed.
                val allowCloud = model.vault(vaultId)?.allowsCloudTranslate == true && vaultId !in model.lockedVaults
                val batch = mutableListOf<PendingItem>()
                var chars = 0
                val ordered = queue.values.sortedByDescending { it.createdAt }
                for (item in ordered) {
                    queue.remove(item.cardId)
                    val source = item.pieces.joinToString("\n")
                    if (isKnownSame(item.cardId, source, liveCfg.to, skipLangs)) continue
                    val cur = savedOf(item.cardId)
                    if (cur != null && cur.source == source && TranslationCore.sameLanguageCode(cur.to, liveCfg.to)) {
                        if (!(item.upgradeDevice && allowCloud && cur.via == TranslationEngine.device)) continue
                    }
                    val len = item.pieces.sumOf { it.length }
                    if (batch.isNotEmpty() && (batch.size >= BATCH_SIZE || chars + len > BATCH_MAX_CHARS)) {
                        queue[item.cardId] = item
                        break
                    }
                    batch.add(item)
                    chars += len
                }
                if (batch.isEmpty()) continue
                batch.sortBy { it.createdAt }

                spaceStatus[vaultId] = SpaceStatus.Working
                spaceWorkingCount[vaultId] = batch.size + queue.size
                val outcome = runBatch(batch, liveCfg.to, allowCloud, vaultId, model)
                if (boundAccountId != acc) return@launch
                when (outcome) {
                    SpaceStatus.Limit -> {
                        haltedVaults.add(vaultId)
                        queue.clear()
                        spaceWorkingCount[vaultId] = 0
                        spaceTranslatingAll[vaultId] = false
                        spaceStatus[vaultId] = SpaceStatus.Limit
                        return@launch
                    }
                    SpaceStatus.Failed -> {
                        val failedSet = failedByVault.getOrPut(vaultId) { HashSet() }
                        batch.forEach { failedSet.add(it.cardId) }
                        spaceStatus[vaultId] = SpaceStatus.Failed
                        spaceWorkingCount[vaultId] = queue.size
                        if (queue.isEmpty()) {
                            spaceTranslatingAll[vaultId] = false
                            return@launch
                        }
                    }
                    else -> {}
                }
            }
            if (boundAccountId == acc && vaultId !in haltedVaults) {
                spaceWorkingCount[vaultId] = 0
                spaceTranslatingAll[vaultId] = false
                spaceStatus[vaultId] = SpaceStatus.Idle
            }
        }
    }

    private suspend fun runBatch(
        batch: List<PendingItem>,
        to: String,
        allowCloud: Boolean,
        vaultId: String,
        model: AppModel,
    ): SpaceStatus {
        val startGen = forgetGen
        val acc = boundAccountId
        val prev = HashMap<String, State?>()
        var markedWorking = false
        for (item in batch) {
            val cur = states[item.cardId]
            prev[item.cardId] = cur
            // Keep existing on-device fallback text visible while upgrading to Gemma 4 (no flicker).
            val curSaved = (cur as? State.Done)?.kept
            if (!(item.upgradeDevice && curSaved?.via == TranslationEngine.device)) {
                states[item.cardId] = State.Working
                markedWorking = true
            }
        }
        if (markedWorking) bump()

        fun restore(cardId: String) {
            val old = prev[cardId]
            if (old is State.Done) states[cardId] = old else states.remove(cardId)
        }

        var fallback = !allowCloud
        var hitLimit = false
        val currentSkip = skipLangs

        if (allowCloud && model.api.token != null) {
            val apiItems = batch.map { ServerApi.BatchTranslateInput(it.cardId, it.pieces) }
            when (val res = withContext(Dispatchers.IO) { model.api.translateBatch(apiItems, to, vaultId, currentSkip) }) {
                is ServerApi.BatchTranslateResult.Ok -> {
                    res.usage?.let { usage = it }
                    if (boundAccountId != acc || forgetGen != startGen) {
                        batch.forEach { restore(it.cardId) }
                        bump()
                        return SpaceStatus.Failed
                    }
                    val byId = res.results.associateBy { it.cardId }
                    for (item in batch) {
                        val source = item.pieces.joinToString("\n")
                        when (val r = byId[item.cardId]) {
                            is ServerApi.BatchTranslateItem.Done -> {
                                sameCache.remove(item.cardId)
                                val made = SavedTranslation(
                                    cardId = item.cardId,
                                    source = source,
                                    pieces = r.pieces,
                                    from = r.from,
                                    to = r.to,
                                    shown = true,
                                    auto = true,
                                    via = TranslationEngine.server,
                                    savedAt = System.currentTimeMillis(),
                                )
                                states[item.cardId] = State.Done(made)
                                persist(made, keep = true)
                            }
                            is ServerApi.BatchTranslateItem.Same -> {
                                saveSame(item.cardId, SameMemo(source, to, r.from, TranslationCore.skipKeyOf(currentSkip)), keep = true)
                                restore(item.cardId)
                            }
                            else -> restore(item.cardId)
                        }
                    }
                    bump()
                    return SpaceStatus.Idle
                }
                is ServerApi.BatchTranslateResult.Limit -> {
                    res.usage?.let { usage = it }
                    hitLimit = true
                    fallback = true
                }
                ServerApi.BatchTranslateResult.Failed -> {
                    fallback = true
                }
            }
        }

        if (fallback) {
            var anyWorked = false
            val vault = model.vault(vaultId)
            // Keep transient cloud fallbacks in memory only so reconnect upgrades them to Gemma 4.
            val persistFallback = !allowCloud && vault?.isEncrypted != true
            for (item in batch) {
                if (boundAccountId != acc || forgetGen != startGen) {
                    batch.forEach { restore(it.cardId) }
                    bump()
                    return SpaceStatus.Failed
                }
                val oldDone = (prev[item.cardId] as? State.Done)?.kept
                if (item.upgradeDevice && oldDone?.via == TranslationEngine.device) {
                    restore(item.cardId)
                    continue
                }
                val source = item.pieces.joinToString("\n")
                val dev = onDevice(item.pieces, to, currentSkip, explicitTo = to)
                if (boundAccountId != acc || forgetGen != startGen) {
                    batch.forEach { restore(it.cardId) }
                    bump()
                    return SpaceStatus.Failed
                }
                if (dev != null) {
                    if (dev.same) {
                        saveSame(item.cardId, SameMemo(source, to, dev.from, TranslationCore.skipKeyOf(currentSkip)), keep = persistFallback)
                        restore(item.cardId)
                    } else {
                        sameCache.remove(item.cardId)
                        val made = SavedTranslation(
                            cardId = item.cardId,
                            source = source,
                            pieces = dev.pieces,
                            from = dev.from,
                            to = dev.to,
                            shown = true,
                            auto = true,
                            via = TranslationEngine.device,
                            savedAt = if (persistFallback) System.currentTimeMillis() else 0L,
                        )
                        states[item.cardId] = State.Done(made)
                        persist(made, keep = persistFallback)
                    }
                    anyWorked = true
                } else {
                    restore(item.cardId)
                }
            }
            bump()
            if (anyWorked) return SpaceStatus.Idle
            return if (hitLimit) SpaceStatus.Limit else SpaceStatus.Failed
        }

        batch.forEach { restore(it.cardId) }
        bump()
        return if (hitLimit) SpaceStatus.Limit else SpaceStatus.Failed
    }

    /** Returns a translated 1-line snippet for `card` (used by sidebar previews, reply quotes, and pinned banner). */
    fun translatedSnippetForCard(card: Card, model: AppModel, maxLen: Int = 140): String? {
        if (card.viewOnce) return null
        val cfg = configFor(card.vaultId)
        if (!cfg.enabled) return null
        val pieces = TranslationCore.extractCardTranslationPieces(card, model.index.titleOf) ?: return null
        val source = pieces.joinToString("\n")
        val saved = savedOf(card.id)
        if (saved != null && saved.source == source && TranslationCore.sameLanguageCode(saved.to, cfg.to)) {
            if (TranslationCore.matchesSkipLang(saved.from, skipLangs)) return null
            return TranslationCore.translatedSnippet(saved.pieces, maxLen).takeIf { it.isNotEmpty() }
        }
        val sent = TranslationCore.validSentTranslation(card.sentTranslation, pieces)
        if (sent != null && TranslationCore.sameLanguageCode(sent.to, cfg.to)) {
            return TranslationCore.translatedSnippet(sent.pieces, maxLen).takeIf { it.isNotEmpty() }
        }
        return null
    }

    /** Returns a translated snippet for a reply quote header or composer reply bar when space translation is enabled. */
    fun translatedSnippetForReply(reply: CardReply, live: Card?, model: AppModel): String {
        if (live?.viewOnce == true) return live.displayTitle
        val raw = reply.quote?.let { "“$it”" } ?: live?.displayTitle ?: reply.preview ?: "Original message"
        if (reply.quote != null) return raw
        if (live != null) {
            translatedSnippetForCard(live, model)?.let { return it }
        }
        return raw
    }

    private data class DeviceOut(val from: String, val to: String, val pieces: List<String>, val same: Boolean)

    private const val MAX_CAPTION_TRANSLATORS = 4
    private val captionTranslatorsLock = Any()
    private val captionTranslators = object : LinkedHashMap<String, com.google.mlkit.nl.translate.Translator>(MAX_CAPTION_TRANSLATORS + 1, 0.75f, true) {
        override fun removeEldestEntry(eldest: MutableMap.MutableEntry<String, com.google.mlkit.nl.translate.Translator>): Boolean {
            if (size <= MAX_CAPTION_TRANSLATORS) return false
            runCatching { eldest.value.close() }
            return true
        }
    }
    private val captionLangId by lazy { LanguageIdentification.getClient() }

    internal fun getOrPutCaptionTranslator(
        key: String,
        factory: () -> com.google.mlkit.nl.translate.Translator,
    ): com.google.mlkit.nl.translate.Translator = synchronized(captionTranslatorsLock) {
        captionTranslators[key] ?: factory().also { captionTranslators[key] = it }
    }

    /** Closes and releases all cached on-device NMT translators (e.g. on sign-out or account switch). */
    fun closeCaptionTranslators() {
        val toClose = synchronized(captionTranslatorsLock) {
            captionTranslators.values.toList().also { captionTranslators.clear() }
        }
        toClose.forEach { runCatching { it.close() } }
    }

    /**
     * Low-latency (~20-50 ms) on-device ML Kit caption translator that caches active `(source -> target)` clients
     * across live call utterances. Returns `(translatedText, detectedSourceLang)`, `(text, from)` when source and
     * target match, or `null` when ML Kit cannot handle the pair (e.g. Traditional Chinese `zh-Hant` when cloud
     * translation is allowed).
     */
    suspend fun translateCaptionOnDevice(
        text: String,
        fromHint: String?,
        toLang: String,
        allowSimplifiedForHant: Boolean = false,
    ): Pair<String, String>? {
        val clean = text.trim()
        if (clean.isEmpty() || toLang.isBlank()) return null
        val lowerTo = toLang.trim().lowercase()
        val wantsHant = lowerTo.startsWith("zh-tw") || lowerTo.startsWith("zh-hk") ||
            lowerTo.startsWith("zh-mo") || lowerTo.startsWith("zh-hant")
        // ML Kit only ships Simplified Chinese; defer Traditional Chinese to server Gemma 4 unless in an E2EE space.
        if (wantsHant && !allowSimplifiedForHant) return null
        val from = fromHint?.trim()?.takeIf { it.isNotEmpty() && !it.equals("multi", ignoreCase = true) }
            ?: runCatching {
                suspendCancellableCoroutine<String?> { c ->
                    captionLangId.identifyLanguage(clean)
                        .addOnSuccessListener { c.resume(it.takeIf { l -> l != "und" }) }
                        .addOnFailureListener { c.resume(null) }
                }
            }.getOrNull()
            ?: return null
        if (TranslationCore.sameLanguageCode(from, toLang)) return clean to from
        val source = TranslateLanguage.fromLanguageTag(from.substringBefore("-")) ?: return null
        val target = TranslateLanguage.fromLanguageTag(toLang.substringBefore("-")) ?: return null
        if (source == target) return clean to from
        val key = "$source->$target"
        val translator = getOrPutCaptionTranslator(key) {
            Translation.getClient(TranslatorOptions.Builder().setSourceLanguage(source).setTargetLanguage(target).build())
        }
        return runCatching {
            val ready = suspendCancellableCoroutine<Boolean> { c ->
                translator.downloadModelIfNeeded()
                    .addOnSuccessListener { c.resume(true) }
                    .addOnFailureListener { c.resume(false) }
            }
            if (!ready) return@runCatching null
            val out = suspendCancellableCoroutine<String?> { c ->
                translator.translate(clean)
                    .addOnSuccessListener { c.resume(it) }
                    .addOnFailureListener { c.resume(null) }
            } ?: return@runCatching null
            out to from
        }.getOrNull()
    }

    private suspend fun onDevice(pieces: List<String>, to: String, skip: List<String>, explicitTo: String?): DeviceOut? {
        val joined = pieces.joinToString("\n")
        val from = runCatching {
            suspendCancellableCoroutine<String?> { c ->
                captionLangId.identifyLanguage(joined)
                    .addOnSuccessListener { c.resume(it.takeIf { l -> l != "und" }) }
                    .addOnFailureListener { c.resume(null) }
            }
        }.getOrNull() ?: return null
        if (explicitTo != null && TranslationCore.matchesSkipLang(from, skip)) {
            return DeviceOut(from, to, emptyList(), same = true)
        }
        val same = TranslationCore.sameLanguageCode(from, to)
        val actualTo = when {
            explicitTo != null -> if (same) return DeviceOut(from, to, emptyList(), same = true) else explicitTo
            same -> if (TranslationCore.sameLanguageCode(to, "en")) return DeviceOut(from, to, emptyList(), same = true) else "en"
            else -> to
        }
        val source = TranslateLanguage.fromLanguageTag(from.substringBefore("-")) ?: return null
        val target = TranslateLanguage.fromLanguageTag(actualTo.substringBefore("-")) ?: return null
        if (source == target) return DeviceOut(from, to, emptyList(), same = true)
        val translator = Translation.getClient(TranslatorOptions.Builder().setSourceLanguage(source).setTargetLanguage(target).build())
        return try {
            val ready = suspendCancellableCoroutine<Boolean> { c ->
                translator.downloadModelIfNeeded()
                    .addOnSuccessListener { c.resume(true) }
                    .addOnFailureListener { c.resume(false) }
            }
            if (!ready) return null
            val out = pieces.map { piece ->
                if (piece.isBlank()) piece
                else suspendCancellableCoroutine<String?> { c ->
                    translator.translate(piece)
                        .addOnSuccessListener { c.resume(it) }
                        .addOnFailureListener { c.resume(null) }
                } ?: return null
            }
            DeviceOut(from, actualTo, out, same = false)
        } catch (_: Exception) {
            null
        } finally {
            runCatching { translator.close() }
        }
    }
}

/**
 * Compact sticky whole-space translation bar matching Web's `SpaceTranslateBar`:
 * target language picker, Bilingual/Translated toggle, live status, More (⋯) dialog, and Close.
 */
@Composable
fun SpaceTranslateBar(vault: Vault, cards: List<Card>) {
    val model = LocalModel.current
    // Observe revision so remote draft changes immediately recompose.
    val rev = Translations.revision
    val cfg = remember(vault.id, rev) { Translations.configFor(vault.id) }
    if (!cfg.enabled) return

    val allowCloud = vault.allowsCloudTranslate
    val status = Translations.spaceStatus[vault.id] ?: Translations.SpaceStatus.Idle
    val workingCount = Translations.spaceWorkingCount[vault.id] ?: 0
    val translatingAll = Translations.spaceTranslatingAll[vault.id] == true
    val skipLangs = Translations.skipLangs
    val usage = Translations.usage

    var langMenuOpen by remember { mutableStateOf(false) }
    var moreOpen by remember { mutableStateOf(false) }

    LaunchedEffect(moreOpen, allowCloud) {
        if (moreOpen && allowCloud) Translations.refreshUsage(model)
    }

    val sendTarget = remember(vault.id, cfg.to, cfg.sendTo, cards.size, rev) {
        if (cfg.sendTo != TranslationCore.SEND_LANG_AUTO) {
            InferredSendLanguage(cfg.sendTo, inferred = false, source = "manual")
        } else {
            TranslationCore.inferSendLanguage(
                cards = cards,
                replyToId = model.replyingTo?.card?.id,
                accountId = model.accountId,
                myAliasId = vault.my_alias_id,
                readingTo = cfg.to,
                detectedFrom = { Translations.detectedFromOf(it) },
                fallback = TranslationCore.defaultSendLanguage(cfg.to),
                titleOf = model.index.titleOf,
            )
        }
    }

    Row(
        Modifier
            .fillMaxWidth()
            .padding(horizontal = 12.dp, vertical = 4.dp)
            .clip(RoundedCornerShape(10.dp))
            .background(Theme.surface)
            .border(1.dp, Theme.line, RoundedCornerShape(10.dp))
            .padding(horizontal = 8.dp, vertical = 5.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        Icon(Icons.Outlined.Translate, null, Modifier.size(15.dp), tint = Theme.accent)
        Box {
            Text(
                TranslationCore.languageOptionLabel(cfg.to),
                Modifier
                    .clip(RoundedCornerShape(6.dp))
                    .background(Theme.sunken)
                    .clickable { langMenuOpen = true }
                    .padding(horizontal = 8.dp, vertical = 4.dp),
                fontSize = 12.sp,
                fontWeight = FontWeight.Medium,
                color = Theme.text,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            DropdownMenu(langMenuOpen, { langMenuOpen = false }, containerColor = Theme.raised) {
                for (opt in TranslationCore.LANGUAGES) {
                    val selected = TranslationCore.sameLanguageCode(opt.code, cfg.to)
                    DropdownMenuItem(
                        text = {
                            Text(
                                TranslationCore.languageOptionLabel(opt.code),
                                fontSize = 13.sp,
                                fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Normal,
                                color = if (selected) Theme.accent else Theme.text,
                            )
                        },
                        onClick = {
                            langMenuOpen = false
                            Translations.updateSpaceConfig(vault.id) { it.copy(to = opt.code, enabled = true) }
                        },
                    )
                }
            }
        }
        Row(
            Modifier
                .clip(RoundedCornerShape(7.dp))
                .background(Theme.sunken)
                .padding(2.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            listOf(TranslateDisplayMode.bilingual to "Bilingual", TranslateDisplayMode.replace to "Translated").forEach { (m, label) ->
                val active = cfg.mode == m
                Text(
                    label,
                    Modifier
                        .clip(RoundedCornerShape(5.dp))
                        .background(if (active) Theme.surface else Color.Transparent)
                        .clickable { Translations.updateSpaceConfig(vault.id) { it.copy(mode = m) } }
                        .padding(horizontal = 7.dp, vertical = 3.dp),
                    fontSize = 11.5.sp,
                    fontWeight = if (active) FontWeight.SemiBold else FontWeight.Normal,
                    color = if (active) Theme.text else Theme.muted,
                )
            }
        }
        when (status) {
            Translations.SpaceStatus.Working -> Text(
                if (workingCount > 1) "Translating $workingCount…" else "Translating…",
                fontSize = 11.sp,
                color = Theme.muted,
                maxLines = 1,
            )
            Translations.SpaceStatus.Limit -> Text(
                "Limit${usage?.let { " (${it.used}/${it.limit})" } ?: ""}",
                fontSize = 11.sp,
                color = Theme.alert,
                maxLines = 1,
            )
            Translations.SpaceStatus.Failed -> Text(
                "Retry",
                Modifier.clickable { Translations.retrySpace(vault.id, cards, model) },
                fontSize = 11.5.sp,
                fontWeight = FontWeight.SemiBold,
                color = Theme.alert,
            )
            else -> {}
        }
        Spacer(Modifier.weight(1f))
        Box(
            Modifier
                .size(28.dp)
                .clip(CircleShape)
                .clickable { moreOpen = true },
            contentAlignment = Alignment.Center,
        ) {
            Icon(
                Icons.Outlined.MoreHoriz,
                "More translation options",
                Modifier.size(16.dp),
                tint = if (cfg.sendEnabled || skipLangs.isNotEmpty() || translatingAll) Theme.accent else Theme.muted,
            )
        }
        Box(
            Modifier
                .size(28.dp)
                .clip(CircleShape)
                .clickable { Translations.updateSpaceConfig(vault.id) { it.copy(enabled = false) } },
            contentAlignment = Alignment.Center,
        ) {
            Icon(Icons.Outlined.Close, "Turn off space translation", Modifier.size(15.dp), tint = Theme.muted)
        }
    }

    if (moreOpen) {
        var skipExpanded by remember { mutableStateOf(false) }
        AlertDialog(
            onDismissRequest = { moreOpen = false },
            containerColor = Theme.surface,
            title = { Text("Translation options", fontSize = 17.sp, fontWeight = FontWeight.SemiBold, color = Theme.text) },
            text = {
                Column(
                    Modifier
                        .fillMaxWidth()
                        .verticalScroll(rememberScrollState()),
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Row(
                        Modifier
                            .fillMaxWidth()
                            .clip(RoundedCornerShape(8.dp))
                            .clickable {
                                if (translatingAll) Translations.stopTranslateAll(vault.id)
                                else Translations.translateAll(vault.id, cards, model)
                                moreOpen = false
                            }
                            .padding(horizontal = 8.dp, vertical = 10.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Text(
                            if (translatingAll) "Stop translating all" else "Translate all messages",
                            Modifier.weight(1f),
                            fontSize = 14.sp,
                            color = Theme.text,
                        )
                        if (translatingAll) Text("Running", fontSize = 12.sp, color = Theme.accent)
                    }
                    Row(
                        Modifier
                            .fillMaxWidth()
                            .clip(RoundedCornerShape(8.dp))
                            .clickable { Translations.updateSpaceConfig(vault.id) { it.copy(sendEnabled = !it.sendEnabled) } }
                            .padding(horizontal = 4.dp, vertical = 4.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Checkbox(
                            checked = cfg.sendEnabled,
                            onCheckedChange = { on -> Translations.updateSpaceConfig(vault.id) { it.copy(sendEnabled = on) } },
                        )
                        Column(Modifier.weight(1f)) {
                            Text("Translate on send", fontSize = 14.sp, color = Theme.text)
                            if (cfg.sendEnabled) {
                                Text(
                                    if (cfg.sendTo == TranslationCore.SEND_LANG_AUTO) "→ Auto (${TranslationCore.languageName(sendTarget.code)})"
                                    else "→ ${TranslationCore.languageName(sendTarget.code)}",
                                    fontSize = 12.sp,
                                    color = Theme.muted,
                                )
                            }
                        }
                    }
                    HorizontalDivider(color = Theme.line)
                    Row(
                        Modifier
                            .fillMaxWidth()
                            .clip(RoundedCornerShape(8.dp))
                            .clickable { skipExpanded = !skipExpanded }
                            .padding(horizontal = 8.dp, vertical = 8.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Text("Do not auto-translate", Modifier.weight(1f), fontSize = 14.sp, color = Theme.text)
                        Text(
                            "${if (skipLangs.isNotEmpty()) "${skipLangs.size}" else "None"} ${if (skipExpanded) "▾" else "▸"}",
                            fontSize = 12.sp,
                            color = Theme.muted,
                        )
                    }
                    if (skipExpanded) {
                        Column(
                            Modifier.fillMaxWidth(),
                            verticalArrangement = Arrangement.spacedBy(2.dp),
                        ) {
                            for (opt in TranslationCore.LANGUAGES) {
                                val checked = TranslationCore.matchesSkipLang(opt.code, skipLangs)
                                val isTarget = TranslationCore.sameLanguageCode(opt.code, cfg.to)
                                Row(
                                    Modifier
                                        .fillMaxWidth()
                                        .clip(RoundedCornerShape(6.dp))
                                        .clickable { Translations.toggleSkipLang(opt.code) }
                                        .padding(horizontal = 4.dp, vertical = 2.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                ) {
                                    Checkbox(checked = checked, onCheckedChange = { Translations.toggleSkipLang(opt.code) })
                                    Text(TranslationCore.languageOptionLabel(opt.code), Modifier.weight(1f), fontSize = 13.sp, color = Theme.text)
                                    if (isTarget) Text("Target", fontSize = 11.sp, color = Theme.muted, modifier = Modifier.padding(end = 6.dp))
                                }
                            }
                        }
                    }
                    Text(
                        "Shared across all spaces. Long-press any message to translate it manually.",
                        fontSize = 11.5.sp,
                        color = Theme.muted,
                        modifier = Modifier.padding(horizontal = 8.dp),
                    )
                    HorizontalDivider(color = Theme.line)
                    if (allowCloud) {
                        if (usage != null) {
                            Column(Modifier.fillMaxWidth().padding(horizontal = 8.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                                    Text("Daily server limit", fontSize = 12.5.sp, color = Theme.text)
                                    Text(
                                        "${usage.used} / ${usage.limit}",
                                        fontSize = 12.5.sp,
                                        fontWeight = FontWeight.SemiBold,
                                        color = if (usage.used >= usage.limit) Theme.alert else Theme.text,
                                    )
                                }
                                LinearProgressIndicator(
                                    progress = { (usage.used.toFloat() / maxOf(1, usage.limit).toFloat()).coerceIn(0f, 1f) },
                                    modifier = Modifier.fillMaxWidth().height(5.dp).clip(RoundedCornerShape(99.dp)),
                                    color = if (usage.used >= usage.limit) Theme.alert else Theme.accent,
                                    trackColor = Theme.sunken,
                                )
                                Text("Resets daily (UTC) · saved translations don’t count", fontSize = 11.sp, color = Theme.muted)
                            }
                        }
                    } else {
                        Column(Modifier.fillMaxWidth().padding(horizontal = 8.dp), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                            Text("Android (on-device) only", fontSize = 12.5.sp, fontWeight = FontWeight.SemiBold, color = Theme.text)
                            Text(
                                if (vault.isEncrypted) "Encrypted space · text never leaves this device and doesn’t use your daily server limit."
                                else "Cloud translation is off for this space · turn it on in Space settings to use Gemma 4.",
                                fontSize = 11.sp,
                                color = Theme.muted,
                            )
                        }
                    }
                }
            },
            confirmButton = {
                TextButton(onClick = { moreOpen = false }) { Text("Done", color = Theme.accent) }
            },
        )
    }
}

/** Styled bilingual translation block shown under the original text inside a bubble. */
@Composable
fun BilingualBlock(pieces: List<String>, maxLines: Int = Int.MAX_VALUE) {
    val title = pieces.firstOrNull()?.trim().orEmpty()
    val body = pieces.drop(1).filter { it.isNotBlank() }.joinToString("\n")
    if (title.isEmpty() && body.isEmpty()) return
    val accent = Theme.accent
    val line = Theme.line
    Column(
        Modifier
            .fillMaxWidth()
            .padding(top = 5.dp)
            .drawBehind {
                drawLine(line.copy(alpha = 0.75f), Offset(0f, 0f), Offset(size.width, 0f), strokeWidth = 1.dp.toPx())
                drawLine(accent.copy(alpha = 0.55f), Offset(0f, 3.dp.toPx()), Offset(0f, size.height), strokeWidth = 2.dp.toPx())
            }
            .padding(start = 9.dp, top = 5.dp, bottom = 1.dp),
        verticalArrangement = Arrangement.spacedBy(2.dp),
    ) {
        if (title.isNotEmpty()) {
            Text(title, fontWeight = FontWeight.SemiBold, fontSize = Theme.entrySp(14.5f), color = Theme.text.copy(alpha = 0.9f))
        }
        if (body.isNotEmpty()) {
            Text(
                body,
                fontSize = Theme.entrySp(14.5f),
                lineHeight = Theme.entrySp(20f),
                color = Theme.text.copy(alpha = 0.88f),
                maxLines = maxLines,
                overflow = if (maxLines < Int.MAX_VALUE) TextOverflow.Ellipsis else TextOverflow.Clip,
            )
        }
    }
}

/** Compact translate icon placed in `BubbleMeta` beside the timestamp; tapping opens engine info & actions. */
@Composable
fun TranslateIconMark(
    card: Card,
    resolved: ResolvedBubbleTranslation,
    working: Boolean,
    autoOn: Boolean,
    onToggle: () -> Unit,
    onSavePage: (() -> Unit)?,
    onTranslateSpace: (() -> Unit)?,
) {
    if (working) {
        CircularProgressIndicator(Modifier.size(12.dp), strokeWidth = 1.5.dp, color = Theme.muted)
        return
    }
    val active = resolved.done ?: resolved.kept ?: return
    val shown = resolved.done != null
    val from = active.from.takeIf { it.isNotBlank() && it != "und" }?.let { TranslationCore.languageName(it) }
    val to = TranslationCore.languageName(active.to)
    val engine = translationEngineLabel(active.via, deviceLabel = "Android (on-device)")
    var open by remember { mutableStateOf(false) }

    Box {
        Box(
            Modifier
                .size(20.dp)
                .clip(RoundedCornerShape(5.dp))
                .clickable { open = true },
            contentAlignment = Alignment.Center,
        ) {
            Icon(
                Icons.Outlined.Translate,
                contentDescription = buildString {
                    append(if (shown) (if (from != null) "Translated from $from" else "Translated to $to") else "Translation hidden ($to)")
                    if (engine != null) append(" · $engine")
                },
                modifier = Modifier.size(13.dp),
                tint = if (shown) Theme.accent else Theme.muted,
            )
        }
        DropdownMenu(open, { open = false }, containerColor = Theme.raised) {
            Column(Modifier.padding(horizontal = 12.dp, vertical = 6.dp), verticalArrangement = Arrangement.spacedBy(1.dp)) {
                Text(
                    if (from != null) "From $from → $to" else "In $to",
                    fontSize = 11.5.sp,
                    fontWeight = FontWeight.SemiBold,
                    color = Theme.muted,
                )
                if (engine != null) {
                    Text("Translated by $engine", fontSize = 11.sp, color = Theme.muted.copy(alpha = 0.85f))
                }
            }
            HorizontalDivider(color = Theme.line)
            DropdownMenuItem(
                text = { Text(if (shown) "Show original" else "Show in $to", fontSize = 13.sp) },
                onClick = { open = false; onToggle() },
            )
            if (shown && onSavePage != null) {
                DropdownMenuItem(
                    text = { Text("Save as a page", fontSize = 13.sp) },
                    onClick = { open = false; onSavePage() },
                )
            }
            if (shown && !autoOn && onTranslateSpace != null) {
                DropdownMenuItem(
                    text = { Text("Translate space", fontSize = 13.sp) },
                    onClick = { open = false; onTranslateSpace() },
                )
            }
        }
    }
}

/** Shared wiring wrapper around `TranslateIconMark` used by both text bubbles and media caption bubbles. */
@Composable
fun BubbleTranslateMark(
    card: Card,
    trPieces: List<String>?,
    resolved: ResolvedBubbleTranslation,
    working: Boolean,
    spaceConfig: SpaceTranslateConfig,
) {
    val model = LocalModel.current
    TranslateIconMark(
        card = card,
        resolved = resolved,
        working = working,
        autoOn = spaceConfig.enabled,
        onToggle = {
            val p = trPieces
            if (p != null) {
                val source = p.joinToString("\n")
                val nextShown = resolved.done == null
                val saved = Translations.savedOf(card.id)
                if (saved != null && saved.source == source) {
                    Translations.show(card.id, nextShown, manual = true)
                } else {
                    val active = resolved.done ?: resolved.kept
                    if (active != null) {
                        Translations.seedLocal(card.id, source, active.pieces, active.from, active.to, shown = nextShown, auto = false, via = active.via, keep = false)
                    }
                }
            }
        },
        onSavePage = if (model.canEdit(card) && resolved.done != null) {
            {
                val done = resolved.done!!
                val doc = Doc.fromText(done.pieces.filter { it.isNotBlank() }.joinToString("\n"))
                model.update(card.id) { c -> c.withMorePages(c.morePages.filter { p -> !Doc.isBlank(p) } + doc) }
                model.say("Saved as page ${card.turnPages.size + 2}", undoable = true)
            }
        } else null,
        onTranslateSpace = if (!spaceConfig.enabled && trPieces != null) {
            { Translations.updateSpaceConfig(card.vaultId) { it.copy(enabled = true) } }
        } else null,
    )
}

/** Compact "Translate on send" bar above the composer, with Auto detection, localized picker, and non-destructive Preview. */
@Composable
fun ComposerTranslateBar(
    vaultId: String,
    sendTo: String,
    effectiveTarget: InferredSendLanguage,
    previewText: String?,
    previewEngine: TranslationEngine?,
    previewing: Boolean,
    canPreview: Boolean,
    onPickTarget: (String) -> Unit,
    onPreview: () -> Unit,
    onDismissPreview: () -> Unit,
    onTurnOff: () -> Unit,
) {
    var langOpen by remember { mutableStateOf(false) }
    Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(4.dp)) {
        Row(
            Modifier
                .fillMaxWidth()
                .clip(RoundedCornerShape(10.dp))
                .background(Theme.accentSoft.copy(alpha = 0.45f))
                .border(1.dp, Theme.accent.copy(alpha = 0.28f), RoundedCornerShape(10.dp))
                .padding(horizontal = 8.dp, vertical = 4.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            Icon(Icons.Outlined.Translate, null, Modifier.size(14.dp), tint = Theme.accent)
            Text("Translate on send", fontSize = 12.sp, fontWeight = FontWeight.Medium, color = Theme.text)
            Box {
                val label = if (sendTo == TranslationCore.SEND_LANG_AUTO) {
                    "Auto (${TranslationCore.languageName(effectiveTarget.code)})"
                } else {
                    TranslationCore.languageOptionLabel(sendTo)
                }
                Text(
                    label,
                    Modifier
                        .clip(RoundedCornerShape(6.dp))
                        .background(Theme.surface)
                        .clickable { langOpen = true }
                        .padding(horizontal = 7.dp, vertical = 3.dp),
                    fontSize = 11.5.sp,
                    color = Theme.text,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                DropdownMenu(langOpen, { langOpen = false }, containerColor = Theme.raised) {
                    DropdownMenuItem(
                        text = {
                            Text(
                                "Auto (${TranslationCore.languageName(effectiveTarget.code)})",
                                fontSize = 13.sp,
                                fontWeight = if (sendTo == TranslationCore.SEND_LANG_AUTO) FontWeight.SemiBold else FontWeight.Normal,
                                color = if (sendTo == TranslationCore.SEND_LANG_AUTO) Theme.accent else Theme.text,
                            )
                        },
                        onClick = { langOpen = false; onPickTarget(TranslationCore.SEND_LANG_AUTO) },
                    )
                    HorizontalDivider(color = Theme.line)
                    for (opt in TranslationCore.LANGUAGES) {
                        val selected = sendTo != TranslationCore.SEND_LANG_AUTO && TranslationCore.sameLanguageCode(opt.code, sendTo)
                        DropdownMenuItem(
                            text = {
                                Text(
                                    TranslationCore.languageOptionLabel(opt.code),
                                    fontSize = 13.sp,
                                    fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Normal,
                                    color = if (selected) Theme.accent else Theme.text,
                                )
                            },
                            onClick = { langOpen = false; onPickTarget(opt.code) },
                        )
                    }
                }
            }
            Spacer(Modifier.weight(1f))
            if (canPreview) {
                Text(
                    if (previewing) "…" else "Preview",
                    Modifier
                        .clip(RoundedCornerShape(6.dp))
                        .clickable(enabled = !previewing) { onPreview() }
                        .padding(horizontal = 6.dp, vertical = 3.dp),
                    fontSize = 12.sp,
                    fontWeight = FontWeight.SemiBold,
                    color = Theme.accent,
                )
            }
            Icon(
                Icons.Outlined.Close,
                "Turn off translate on send",
                Modifier.size(20.dp).clip(CircleShape).clickable { onTurnOff() }.padding(3.dp),
                tint = Theme.muted,
            )
        }
        if (!previewText.isNullOrBlank()) {
            val engineLabel = translationEngineLabel(previewEngine, deviceLabel = "Android (on-device)")
            Row(
                Modifier
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(8.dp))
                    .background(Theme.surface)
                    .border(1.dp, Theme.line, RoundedCornerShape(8.dp))
                    .padding(horizontal = 10.dp, vertical = 6.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(1.dp)) {
                    Text(
                        buildString {
                            append("→ ${TranslationCore.languageName(effectiveTarget.code)}")
                            if (engineLabel != null) append(" · $engineLabel")
                        },
                        fontSize = 11.sp,
                        fontWeight = FontWeight.SemiBold,
                        color = Theme.accent,
                    )
                    Text(previewText, fontSize = 13.sp, color = Theme.text)
                }
                Icon(
                    Icons.Outlined.Close,
                    "Dismiss preview",
                    Modifier.size(20.dp).clip(CircleShape).clickable { onDismissPreview() }.padding(3.dp),
                    tint = Theme.muted,
                )
            }
        }
    }
}
