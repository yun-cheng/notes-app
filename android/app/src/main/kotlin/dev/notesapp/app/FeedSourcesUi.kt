package dev.notesapp.app

import android.content.ClipData
import android.content.ClipboardManager
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Close
import androidx.compose.material.icons.outlined.ContentCopy
import androidx.compose.material.icons.outlined.FileDownload
import androidx.compose.material.icons.outlined.FileUpload
import androidx.compose.material.icons.outlined.Refresh
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.Checkbox
import androidx.compose.material3.Icon
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Slider
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.notesapp.core.ConfiguredFeedSource
import dev.notesapp.core.DcardParser
import dev.notesapp.core.FeedAiUsage
import dev.notesapp.core.FeedDigest
import dev.notesapp.core.FeedDisplay
import dev.notesapp.core.FeedFetchLogEntry
import dev.notesapp.core.FeedTasteProfile
import dev.notesapp.core.FeedTasteProfilePatch
import dev.notesapp.core.OpmlFeedEntry
import dev.notesapp.core.PttFeeds
import dev.notesapp.core.SpaceFeedItem
import dev.notesapp.core.SpaceFeedSettings
import dev.notesapp.core.Vault
import dev.notesapp.core.VaultChanges
import dev.notesapp.core.VaultChatSettings
import java.util.TimeZone
import kotlin.math.abs
import kotlin.math.roundToInt
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.Semaphore
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.sync.withPermit
import kotlinx.coroutines.withContext

private const val MAX_FEEDS_PER_SPACE = 25

private val POLL_INTERVAL_OPTIONS = listOf(
    15 to "Every 15m",
    30 to "Every 30m",
    60 to "Every 1h",
    360 to "Every 6h",
)

private val PUSH_PLATFORMS = listOf(
    "dcard" to "Dcard",
    "ptt" to "PTT 即時 BBS",
    "instagram" to "Instagram",
    "threads" to "Threads",
    "x" to "X (Twitter)",
    "facebook" to "Facebook",
    "web" to "Generic webhook",
)

private enum class FeedAddTab(val label: String) {
    RSS("RSS / Web"),
    PTT("PTT Board"),
    PUSH("Push bridge"),
    OPML("OPML"),
}

private enum class FeedItemBusyAction { SYNC, PAUSE, ROTATE, SAVE_FILTERS, REMOVE }

private data class RevealedBridgeSecret(
    val title: String,
    val token: String,
    val pushUrl: String,
)

private data class PttEditDraft(
    val feedId: String,
    val minPush: Int,
    val skipAnnouncements: Boolean,
    val titleTags: List<String>,
    val keywordsInput: String,
    val authorsInput: String,
    val intervalMinutes: Int,
)

/**
 * Full Feed Sources management section (matching Web's `FeedSourcesSection.tsx`):
 * add RSS/Atom/JSON/YouTube/Reddit/PTT/Push bridge, edit PTT filters & interval,
 * pause/resume, rotate bridge token, refetch/clear all posts, and client-side OPML 2.0 import/export.
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun FeedSourcesSection(vault: Vault) {
    if (!vault.isAdmin || vault.isWithheld) return
    val model = LocalModel.current
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val currentVaultId by rememberUpdatedState(vault.id)
    val currentAccountId by rememberUpdatedState(model.accountId)

    if (model.viewOnly) {
        FormSection("Sources & sync") {
            FormText("Feed sources can’t be changed while in view-only mode.")
        }
        return
    }

    if (vault.isEncrypted) {
        FormSection("Sources & sync") {
            FormText("Feed sources aren’t available in end-to-end encrypted spaces. Use a standard or PIN-locked space to connect feeds.")
        }
        return
    }

    val cloudAiEnabled = !model.viewOnly && model.mayUseFeedAi(vault.id)
    var aiProfile by remember(vault.id, model.accountId) { mutableStateOf<FeedTasteProfile?>(null) }
    var confirmedAiProfile by remember(vault.id, model.accountId) { mutableStateOf<FeedTasteProfile?>(null) }
    var configuredSources by remember(vault.id, model.accountId) { mutableStateOf<List<ConfiguredFeedSource>>(emptyList()) }
    var aiAvailable by remember(vault.id, model.accountId) { mutableStateOf(false) }
    var aiSavingKeys by remember(vault.id, model.accountId) { mutableStateOf<Set<String>>(emptySet()) }
    val aiSaveMutex = remember(vault.id, model.accountId) { Mutex() }
    var sensitiveSavingKeys by remember(vault.id, model.accountId) { mutableStateOf<Set<String>>(emptySet()) }
    val sensitiveMutex = remember(vault.id, model.accountId) { Mutex() }

    var feeds by remember(vault.id) { mutableStateOf<List<SpaceFeedItem>>(emptyList()) }
    var loading by remember(vault.id) { mutableStateOf(true) }
    var loadError by remember(vault.id) { mutableStateOf<String?>(null) }

    var addTab by remember(vault.id) { mutableStateOf(FeedAddTab.RSS) }
    var adding by remember(vault.id) { mutableStateOf(false) }
    var submitting by remember(vault.id) { mutableStateOf(false) }
    var formError by remember(vault.id) { mutableStateOf<String?>(null) }

    // RSS form
    var rssUrl by remember(vault.id) { mutableStateOf("") }
    var rssTitle by remember(vault.id) { mutableStateOf("") }
    var rssInterval by remember(vault.id) { mutableIntStateOf(30) }

    // PTT form
    var pttBoardInput by remember(vault.id) { mutableStateOf("") }
    var pttMinPush by remember(vault.id) { mutableIntStateOf(0) }
    var pttSkipAnn by remember(vault.id) { mutableStateOf(true) }
    var pttTags by remember(vault.id) { mutableStateOf<List<String>>(emptyList()) }
    var pttKeywords by remember(vault.id) { mutableStateOf("") }
    var pttAuthors by remember(vault.id) { mutableStateOf("") }
    var pttInterval by remember(vault.id) { mutableIntStateOf(30) }

    // Push bridge form
    var pushPlatform by remember(vault.id) { mutableStateOf("dcard") }
    var pushTitle by remember(vault.id) { mutableStateOf("") }
    var revealedSecret by remember(vault.id) { mutableStateOf<RevealedBridgeSecret?>(null) }

    // OPML import/export state
    var opmlRawXml by remember(vault.id) { mutableStateOf("") }
    var opmlParsed by remember(vault.id) { mutableStateOf<List<OpmlFeedEntry>>(emptyList()) }
    var opmlSelected by remember(vault.id) { mutableStateOf<Set<String>>(emptySet()) }
    var opmlImporting by remember(vault.id) { mutableStateOf(false) }
    var opmlExportDialog by remember(vault.id) { mutableStateOf<String?>(null) }

    // Per-feed actions
    var busyById by remember(vault.id) { mutableStateOf<Map<String, FeedItemBusyAction>>(emptyMap()) }
    var editingFilters by remember(vault.id) { mutableStateOf<PttEditDraft?>(null) }
    var confirmRemove by remember(vault.id) { mutableStateOf<SpaceFeedItem?>(null) }
    var confirmRotate by remember(vault.id) { mutableStateOf<SpaceFeedItem?>(null) }

    // Refetch & clear state
    var refetchingAll by remember(vault.id) { mutableStateOf(false) }
    var showClearBox by remember(vault.id) { mutableStateOf(false) }
    var keepPinnedOnClear by remember(vault.id) { mutableStateOf(true) }
    var clearing by remember(vault.id) { mutableStateOf(false) }

    fun copyText(label: String, text: String) {
        val cm = context.getSystemService(ClipboardManager::class.java)
        cm?.setPrimaryClip(ClipData.newPlainText(label, text))
        model.say("$label copied")
    }

    suspend fun loadFeeds(targetVaultId: String) {
        loading = true
        loadError = null
        try {
            val loaded = model.api.listSpaceFeeds(targetVaultId)
            if (targetVaultId != currentVaultId) return
            feeds = loaded
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            if (targetVaultId != currentVaultId) return
            loadError = PttFeeds.friendlyError(e, "Could not load feeds.")
        } finally {
            if (targetVaultId == currentVaultId) loading = false
        }
    }

    LaunchedEffect(vault.id) { loadFeeds(vault.id) }

    LaunchedEffect(vault.id, model.accountId, cloudAiEnabled) {
        if (!cloudAiEnabled) {
            aiAvailable = false
            aiProfile = null
            confirmedAiProfile = null
            return@LaunchedEffect
        }
        val targetVaultId = vault.id
        val targetAccountId = model.accountId
        try {
            val res = model.api.fetchFeedDigestState(limit = 1, lang = FeedAutoSummarizeCache.canonicalDeviceLang(), privateSpaces = emptyList())
            if (targetVaultId != currentVaultId || targetAccountId != currentAccountId) return@LaunchedEffect
            aiAvailable = res.aiAvailable
            aiProfile = res.profile
            confirmedAiProfile = res.profile
            configuredSources = res.configuredSources
            FeedAutoSummarizeCache.updatePrefs(targetAccountId, res.profile)
            FeedInteractionsStore.updateProfile(targetAccountId, res.profile)
        } catch (e: CancellationException) {
            throw e
        } catch (_: Exception) {
            // Non-blocking: feed sources still work when AI digest state is unavailable.
        }
    }

    fun toggleSensitiveBoard(sourceKey: String, label: String, knownSiblingKeys: List<String> = emptyList()) {
        if (model.viewOnly || vault.isEncrypted || vault.isWithheld) return
        val normKey = FeedDigest.normalizeSourceKey(sourceKey)
        if (normKey.isEmpty() || normKey in sensitiveSavingKeys) return
        val targetVaultId = vault.id
        val targetAccountId = model.accountId
        sensitiveSavingKeys = sensitiveSavingKeys + normKey
        scope.launch {
            try {
                sensitiveMutex.withLock {
                    if (targetVaultId != currentVaultId || targetAccountId != currentAccountId) return@withLock
                    val fresh = model.vault(targetVaultId) ?: return@withLock
                    val curChat = fresh.chat ?: VaultChatSettings()
                    val curFeed = curChat.feed ?: SpaceFeedSettings(enabled = true)
                    val wasSensitive = SpaceFeedSettings.isFeedSourceKeySensitive(normKey, curFeed)
                    val nextSensitive = SpaceFeedSettings.toggleSensitiveSource(curFeed.sensitiveSources, normKey, knownSiblingKeys)
                    val nextChat = curChat.copy(feed = curFeed.copy(enabled = true, sensitiveSources = nextSensitive)).normalized()
                    try {
                        VaultEncryption(model).save(fresh, VaultChanges(chat = nextChat))
                        if (targetVaultId == currentVaultId && targetAccountId == currentAccountId) {
                            model.say(if (wasSensitive) "Unmarked $label as sensitive" else "Marked $label as sensitive")
                        }
                    } catch (e: CancellationException) {
                        throw e
                    } catch (e: Exception) {
                        if (targetVaultId == currentVaultId && targetAccountId == currentAccountId) {
                            model.say(PttFeeds.friendlyError(e, "Could not update sensitive board setting."))
                        }
                    }
                }
            } finally {
                if (targetVaultId == currentVaultId && targetAccountId == currentAccountId) {
                    sensitiveSavingKeys = sensitiveSavingKeys - normKey
                }
            }
        }
    }

    fun toggleBoardAiSummary(sourceKey: String, label: String, target: String, nextOn: Boolean) {
        if (!cloudAiEnabled || model.viewOnly) return
        val normKey = FeedDigest.normalizeSourceKey(sourceKey)
        if (normKey.isEmpty()) return
        val busyKey = "$normKey:$target"
        if (busyKey in aiSavingKeys) return
        val targetVaultId = vault.id
        val targetAccountId = model.accountId
        aiSavingKeys = aiSavingKeys + busyKey

        scope.launch {
            try {
                aiSaveMutex.withLock {
                    if (targetVaultId != currentVaultId || targetAccountId != currentAccountId) return@withLock
                    val base = confirmedAiProfile ?: aiProfile ?: FeedTasteProfile()
                    val freshVault = model.vault(targetVaultId) ?: vault
                    if (!model.mayUseFeedAi(freshVault.id)) return@withLock
                    val knownKeys = collectEligibleBoardSourceKeys(
                        model = model,
                        currentVault = freshVault,
                        spaceFeeds = feeds,
                        profile = base,
                        configuredSources = configuredSources,
                        scopeToCurrentVaultOnly = false,
                        requireOpenCloudAi = true,
                    ).forAiKind(target)
                    val (patch, optimistic, kindLabel) = when (target) {
                        "digest" -> {
                            val (nextEnabled, nextSources) = FeedDigest.togglePerBoardAutoSummarize(
                                enabled = base.autoDigest,
                                selectedSources = base.autoDigestSources,
                                allKnownKeys = knownKeys,
                                rawBoardKey = normKey,
                                nextOn = nextOn,
                            )
                            Triple(
                                FeedTasteProfilePatch(autoDigest = nextEnabled, autoDigestSources = nextSources),
                                base.copy(autoDigest = nextEnabled, autoDigestSources = nextSources),
                                "auto-digest",
                            )
                        }
                        "post" -> {
                            val (nextEnabled, nextSources) = FeedDigest.togglePerBoardAutoSummarize(
                                enabled = base.autoSummarizePosts,
                                selectedSources = base.autoSummarizePostSources,
                                allKnownKeys = knownKeys,
                                rawBoardKey = normKey,
                                nextOn = nextOn,
                            )
                            Triple(
                                FeedTasteProfilePatch(autoSummarizePosts = nextEnabled, autoSummarizePostSources = nextSources),
                                base.copy(autoSummarizePosts = nextEnabled, autoSummarizePostSources = nextSources),
                                "post summary",
                            )
                        }
                        else -> {
                            val (nextEnabled, nextSources) = FeedDigest.togglePerBoardAutoSummarize(
                                enabled = base.autoSummarizeComments,
                                selectedSources = base.autoSummarizeSources,
                                allKnownKeys = knownKeys,
                                rawBoardKey = normKey,
                                nextOn = nextOn,
                            )
                            Triple(
                                FeedTasteProfilePatch(autoSummarizeComments = nextEnabled, autoSummarizeSources = nextSources),
                                base.copy(autoSummarizeComments = nextEnabled, autoSummarizeSources = nextSources),
                                "comments summary",
                            )
                        }
                    }

                    if (nextOn && noRoomForBoards(target, base, optimistic)) {
                        model.say(FeedDigest.NO_MORE_SOURCES)
                        return@withLock
                    }
                    aiProfile = optimistic
                    try {
                        val res = model.api.saveFeedTasteProfile(patch)
                        if (targetVaultId != currentVaultId || targetAccountId != currentAccountId) return@withLock
                        aiProfile = res.profile
                        confirmedAiProfile = res.profile
                        FeedAutoSummarizeCache.updatePrefs(targetAccountId, res.profile)
                        FeedInteractionsStore.updateProfile(targetAccountId, res.profile)
                        model.say(if (nextOn) "Auto $kindLabel on for $label" else "Auto $kindLabel off for $label")
                    } catch (e: CancellationException) {
                        throw e
                    } catch (e: Exception) {
                        if (targetVaultId == currentVaultId && targetAccountId == currentAccountId) {
                            aiProfile = confirmedAiProfile ?: base
                            model.say(PttFeeds.friendlyError(e, "Could not save auto-summarize preference."))
                        }
                    }
                }
            } finally {
                if (targetVaultId == currentVaultId && targetAccountId == currentAccountId) {
                    aiSavingKeys = aiSavingKeys - busyKey
                }
            }
        }
    }

    val openOpmlFile = rememberLauncherForActivityResult(ActivityResultContracts.OpenDocument()) { uri ->
        if (uri == null) return@rememberLauncherForActivityResult
        val targetVaultId = vault.id
        scope.launch {
            val xml = withContext(Dispatchers.IO) {
                runCatching {
                    context.contentResolver.openInputStream(uri)?.bufferedReader()?.use { reader ->
                        val maxChars = 2_000_000
                        val sb = StringBuilder()
                        val buf = CharArray(8192)
                        while (sb.length < maxChars) {
                            val n = reader.read(buf, 0, minOf(buf.size, maxChars - sb.length))
                            if (n <= 0) break
                            sb.append(buf, 0, n)
                        }
                        sb.toString()
                    }
                }.getOrNull()
            }
            if (targetVaultId != currentVaultId) return@launch
            if (xml.isNullOrBlank()) {
                formError = "Could not read OPML file."
                return@launch
            }
            opmlRawXml = xml
            val existingUrls = feeds.mapNotNull { it.url?.lowercase() }.toSet()
            val parsed = withContext(Dispatchers.Default) {
                FeedDisplay.parseOpml(xml).filter { it.url.lowercase() !in existingUrls }
            }
            if (targetVaultId != currentVaultId) return@launch
            opmlParsed = parsed
            val cap = (MAX_FEEDS_PER_SPACE - feeds.size).coerceAtLeast(0)
            opmlSelected = parsed.take(cap).mapTo(LinkedHashSet()) { it.url }
            formError = if (parsed.isEmpty()) "No new public RSS feeds found in that OPML file." else null
        }
    }

    val saveOpmlFile = rememberLauncherForActivityResult(ActivityResultContracts.CreateDocument("text/xml")) { uri ->
        val xml = opmlExportDialog ?: return@rememberLauncherForActivityResult
        if (uri == null) return@rememberLauncherForActivityResult
        scope.launch {
            val ok = withContext(Dispatchers.IO) {
                runCatching {
                    context.contentResolver.openOutputStream(uri)?.bufferedWriter()?.use { it.write(xml) }
                    true
                }.getOrDefault(false)
            }
            if (ok) {
                opmlExportDialog = null
                model.say("OPML exported")
            } else {
                model.say("Could not save OPML file.")
            }
        }
    }

    fun submitRss() {
        if (submitting) return
        val raw = rssUrl.trim()
        val redditSub = PttFeeds.normalizeRedditSubreddit(raw)
        val resolvedUrl = if (redditSub != null && !raw.contains("://") && !raw.contains('.')) {
            "https://www.reddit.com/r/$redditSub/.rss"
        } else {
            PttFeeds.normalizeFeedUrl(raw, "rss")
        }
        if (resolvedUrl == null) {
            formError = "Enter a valid public RSS, Atom, JSON Feed, website, YouTube, or Reddit URL."
            return
        }
        submitting = true
        formError = null
        val targetVaultId = vault.id
        val titleArg = rssTitle.trim().takeIf { it.isNotEmpty() }
        val platformArg = if (redditSub != null) "reddit" else null
        val intervalArg = rssInterval
        scope.launch {
            try {
                val res = model.api.createRssFeed(
                    vaultId = targetVaultId,
                    url = resolvedUrl,
                    platform = platformArg,
                    title = titleArg,
                    intervalMinutes = intervalArg,
                )
                if (targetVaultId != currentVaultId) return@launch
                feeds = listOf(res.feed) + feeds
                rssUrl = ""
                rssTitle = ""
                adding = false
                val count = res.imported ?: 0
                if (count > 0) model.sync?.sync()
                model.say(
                    res.feed.lastError?.takeIf { it.isNotBlank() }?.let { "Feed added, first sync failed: $it" }
                        ?: if (count > 0) "Added ${res.feed.title} · imported $count posts" else "Added ${res.feed.title}",
                )
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                if (targetVaultId != currentVaultId) return@launch
                formError = PttFeeds.friendlyError(e, "Could not add feed.")
            } finally {
                if (targetVaultId == currentVaultId) submitting = false
            }
        }
    }

    fun submitPtt() {
        if (submitting) return
        val board = PttFeeds.normalizeBoardName(pttBoardInput)
        if (board == null) {
            formError = "Enter a valid PTT board name or URL (e.g. Gossiping, Stock, Soft_Job)."
            return
        }
        submitting = true
        formError = null
        val targetVaultId = vault.id
        val chosenKeywords = pttKeywords.split(',', '，', '\n').map { it.trim() }.filter { it.isNotEmpty() }.take(8)
        val chosenAuthors = pttAuthors.split(',', '，', '\n').map { it.trim() }.filter { it.isNotEmpty() }.take(12)
        scope.launch {
            try {
                val res = model.api.createPttBoardFeed(
                    vaultId = targetVaultId,
                    pttBoard = board,
                    minPush = pttMinPush,
                    skipAnnouncements = pttSkipAnn,
                    intervalMinutes = pttInterval,
                    titleTags = pttTags,
                    keywords = chosenKeywords,
                    authors = chosenAuthors,
                )
                if (targetVaultId != currentVaultId) return@launch
                feeds = listOf(res.feed) + feeds
                pttBoardInput = ""
                pttTags = emptyList()
                pttKeywords = ""
                pttAuthors = ""
                adding = false
                val count = res.imported ?: 0
                if (count > 0) model.sync?.sync()
                model.say(if (count > 0) "Added ${res.feed.title} · imported $count posts" else "Added ${res.feed.title}")
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                if (targetVaultId != currentVaultId) return@launch
                formError = PttFeeds.friendlyError(e, "Could not add PTT board.")
            } finally {
                if (targetVaultId == currentVaultId) submitting = false
            }
        }
    }

    fun submitPushBridge() {
        if (submitting) return
        submitting = true
        formError = null
        val targetVaultId = vault.id
        val plat = pushPlatform
        val titleArg = pushTitle.trim().takeIf { it.isNotEmpty() }
            ?: "${PUSH_PLATFORMS.firstOrNull { it.first == plat }?.second ?: plat} Push Bridge"
        scope.launch {
            try {
                val res = model.api.createPushBridge(targetVaultId, plat, titleArg)
                if (targetVaultId != currentVaultId) return@launch
                feeds = listOf(res.feed) + feeds
                pushTitle = ""
                adding = false
                val newTok = res.token
                val newUrl = res.pushUrl
                if (!newTok.isNullOrBlank() && !newUrl.isNullOrBlank()) {
                    revealedSecret = RevealedBridgeSecret(res.feed.title, newTok, newUrl)
                }
                model.say("Push bridge created")
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                if (targetVaultId != currentVaultId) return@launch
                formError = PttFeeds.friendlyError(e, "Could not create push bridge.")
            } finally {
                if (targetVaultId == currentVaultId) submitting = false
            }
        }
    }

    fun submitOpmlImport() {
        if (opmlImporting) return
        val chosen = opmlParsed.filter { it.url in opmlSelected }
        val slots = (MAX_FEEDS_PER_SPACE - feeds.size).coerceAtLeast(0)
        val batch = chosen.take(slots)
        if (batch.isEmpty()) {
            formError = if (slots <= 0) "This space already has the maximum of $MAX_FEEDS_PER_SPACE feeds." else "Select at least one feed to import."
            return
        }
        opmlImporting = true
        formError = null
        val targetVaultId = vault.id
        scope.launch {
            var added = 0
            var failed = 0
            val createdItems = mutableListOf<SpaceFeedItem>()
            try {
                val sem = Semaphore(4)
                coroutineScope {
                    batch.map { entry ->
                        async {
                            sem.withPermit {
                                try {
                                    Result.success(
                                        model.api.createRssFeed(
                                            vaultId = targetVaultId,
                                            url = entry.url,
                                            platform = entry.platform,
                                            title = entry.title,
                                            syncNow = false,
                                        ),
                                    )
                                } catch (e: CancellationException) {
                                    throw e
                                } catch (e: Exception) {
                                    Result.failure(e)
                                }
                            }
                        }
                    }.awaitAll().forEach { r ->
                        r.onSuccess {
                            added++
                            createdItems.add(it.feed)
                        }.onFailure { failed++ }
                    }
                }
                if (targetVaultId != currentVaultId) return@launch
                if (createdItems.isNotEmpty()) feeds = createdItems + feeds
                opmlRawXml = ""
                opmlParsed = emptyList()
                opmlSelected = emptySet()
                adding = false
                model.say(
                    when {
                        added > 0 && failed == 0 -> "Imported $added feeds from OPML"
                        added > 0 -> "Imported $added feeds ($failed failed)"
                        else -> "No feeds could be imported"
                    },
                )
            } finally {
                if (targetVaultId == currentVaultId) opmlImporting = false
            }
        }
    }

    suspend fun refetchAllActive(targetVaultId: String) {
        val active = feeds.filter { it.kind == "rss" && !it.paused }
        if (active.isEmpty()) {
            model.say("No active RSS/PTT feeds to refetch")
            return
        }
        refetchingAll = true
        var importedTotal = 0
        var failedCount = 0
        try {
            for (feed in active) {
                try {
                    val res = model.api.syncSpaceFeedNow(targetVaultId, feed.id)
                    if (targetVaultId != currentVaultId) return
                    feeds = feeds.map { if (it.id == feed.id) res.feed else it }
                    importedTotal += res.imported
                } catch (e: CancellationException) {
                    throw e
                } catch (_: Exception) {
                    failedCount++
                }
            }
            if (targetVaultId != currentVaultId) return
            model.sync?.sync()
            model.say(
                when {
                    failedCount > 0 -> "Refetched ($importedTotal new, $failedCount failed)"
                    importedTotal > 0 -> "Refetched · imported $importedTotal new posts"
                    else -> "All feeds up to date"
                },
            )
        } finally {
            if (targetVaultId == currentVaultId) refetchingAll = false
        }
    }

    fun runClearPosts(refetchAfter: Boolean) {
        if (clearing) return
        clearing = true
        val targetVaultId = vault.id
        val keepPinned = keepPinnedOnClear
        scope.launch {
            var totalCleared = 0
            var kept = 0
            try {
                for (i in 0 until 20) {
                    val res = model.api.clearSpaceFeeds(targetVaultId, keepPinned = keepPinned)
                    totalCleared += res.cleared
                    kept = maxOf(kept, res.keptPinned + res.keptSaved)
                    if (!res.hasMore || res.cleared == 0) break
                }
                if (targetVaultId != currentVaultId) return@launch
                showClearBox = false
                model.sync?.sync()
                loadFeeds(targetVaultId)
                model.say(
                    when {
                        totalCleared == 0 && kept > 0 -> "No feed posts cleared ($kept pinned or saved kept)"
                        totalCleared == 0 -> "No feed posts to clear"
                        else -> "Cleared $totalCleared feed ${if (totalCleared == 1) "post" else "posts"}" +
                            if (kept > 0) " ($kept pinned or saved kept)" else ""
                    },
                )
                if (refetchAfter) refetchAllActive(targetVaultId)
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                if (targetVaultId != currentVaultId) return@launch
                model.say(PttFeeds.friendlyError(e, "Could not clear feed posts."))
            } finally {
                if (targetVaultId == currentVaultId) clearing = false
            }
        }
    }

    // Dialogs
    confirmRemove?.let { target ->
        AlertDialog(
            onDismissRequest = { confirmRemove = null },
            title = { Text("Remove ${target.title}?") },
            text = { Text("New posts will stop syncing. Entries already imported into this space will stay.") },
            confirmButton = {
                TextButton(onClick = {
                    confirmRemove = null
                    if (target.id in busyById) return@TextButton
                    busyById = busyById + (target.id to FeedItemBusyAction.REMOVE)
                    val targetVaultId = vault.id
                    scope.launch {
                        try {
                            model.api.deleteSpaceFeed(targetVaultId, target.id)
                            if (targetVaultId != currentVaultId) return@launch
                            feeds = feeds.filterNot { it.id == target.id }
                            model.say("Feed removed")
                        } catch (e: CancellationException) {
                            throw e
                        } catch (e: Exception) {
                            if (targetVaultId != currentVaultId) return@launch
                            model.say(PttFeeds.friendlyError(e, "Could not remove feed."))
                        } finally {
                            if (targetVaultId == currentVaultId) busyById = busyById - target.id
                        }
                    }
                }) { Text("Remove", color = Theme.alert) }
            },
            dismissButton = { TextButton(onClick = { confirmRemove = null }) { Text("Cancel") } },
        )
    }

    confirmRotate?.let { target ->
        AlertDialog(
            onDismissRequest = { confirmRotate = null },
            title = { Text("Rotate bridge token?") },
            text = { Text("The old token for ${target.title} will stop working immediately. Copy the new token and update your browser extension or bridge script.") },
            confirmButton = {
                TextButton(onClick = {
                    confirmRotate = null
                    if (target.id in busyById) return@TextButton
                    busyById = busyById + (target.id to FeedItemBusyAction.ROTATE)
                    val targetVaultId = vault.id
                    scope.launch {
                        try {
                            val res = model.api.updateSpaceFeed(targetVaultId, target.id, rotateToken = true)
                            if (targetVaultId != currentVaultId) return@launch
                            feeds = feeds.map { if (it.id == target.id) res.feed else it }
                            val rotTok = res.token
                            val rotUrl = res.pushUrl
                            if (!rotTok.isNullOrBlank() && !rotUrl.isNullOrBlank()) {
                                revealedSecret = RevealedBridgeSecret(res.feed.title, rotTok, rotUrl)
                            }
                            model.say("Bridge token rotated")
                        } catch (e: CancellationException) {
                            throw e
                        } catch (e: Exception) {
                            if (targetVaultId != currentVaultId) return@launch
                            model.say(PttFeeds.friendlyError(e, "Could not rotate token."))
                        } finally {
                            if (targetVaultId == currentVaultId) busyById = busyById - target.id
                        }
                    }
                }) { Text("Rotate token", color = Theme.alert) }
            },
            dismissButton = { TextButton(onClick = { confirmRotate = null }) { Text("Cancel") } },
        )
    }

    opmlExportDialog?.let { xml ->
        AlertDialog(
            onDismissRequest = { opmlExportDialog = null },
            title = { Text("Export OPML") },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text("Save or copy your OPML 2.0 subscription file (${feeds.count { it.kind == "rss" && !it.url.isNullOrBlank() }} feeds).", fontSize = 13.sp, color = Theme.muted)
                    Text(
                        xml.take(1200),
                        fontSize = 11.sp,
                        fontFamily = Theme.mono,
                        color = Theme.text,
                        modifier = Modifier
                            .fillMaxWidth()
                            .heightIn(max = 180.dp)
                            .clip(RoundedCornerShape(8.dp))
                            .background(Theme.sunken)
                            .verticalScroll(rememberScrollState())
                            .padding(8.dp),
                    )
                }
            },
            confirmButton = {
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    TextButton(onClick = { copyText("OPML XML", xml) }) { Text("Copy XML") }
                    Button(onClick = { saveOpmlFile.launch("${vault.name.ifBlank { "feeds" }}.opml") }) { Text("Save file") }
                }
            },
            dismissButton = { TextButton(onClick = { opmlExportDialog = null }) { Text("Close") } },
        )
    }

    // One-time revealed bridge secret banner
    revealedSecret?.let { sec ->
        FormSection("Bridge credentials · ${sec.title}", "Shown once. Save this bearer token in your browser extension or Python bridge.") {
            Column(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 8.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Text("Push URL", fontSize = 12.sp, fontWeight = FontWeight.SemiBold, color = Theme.muted)
                Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                    Text(sec.pushUrl, Modifier.weight(1f), fontSize = 12.sp, fontFamily = Theme.mono, color = Theme.text, maxLines = 2, overflow = TextOverflow.Ellipsis)
                    TextButton(onClick = { copyText("Push URL", sec.pushUrl) }) {
                        Icon(Icons.Outlined.ContentCopy, null, Modifier.size(15.dp))
                        Spacer(Modifier.size(4.dp))
                        Text("Copy")
                    }
                }
                Text("Bearer token", fontSize = 12.sp, fontWeight = FontWeight.SemiBold, color = Theme.muted)
                Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                    Text(sec.token, Modifier.weight(1f), fontSize = 12.sp, fontFamily = Theme.mono, color = Theme.text, maxLines = 2, overflow = TextOverflow.Ellipsis)
                    TextButton(onClick = { copyText("Bridge token", sec.token) }) {
                        Icon(Icons.Outlined.ContentCopy, null, Modifier.size(15.dp))
                        Spacer(Modifier.size(4.dp))
                        Text("Copy")
                    }
                }
                TextButton(onClick = { revealedSecret = null }) { Text("Done — hide credentials") }
            }
        }
    }

    // Connected feeds list + add form
    FormSection(
        title = "Connected sources (${feeds.size}/$MAX_FEEDS_PER_SPACE)",
        footer = "Follow RSS, Atom, JSON Feed, YouTube, Reddit, PTT boards, or push bridges (Dcard, Instagram, Threads, X, Facebook).",
    ) {
        if (loading) {
            FormText("Loading feed sources…")
        } else if (loadError != null) {
            Text(loadError!!, Modifier.padding(horizontal = 16.dp, vertical = 6.dp), color = Theme.alert, fontSize = 13.sp)
            FormButton("Retry") {
                val targetVaultId = vault.id
                scope.launch { loadFeeds(targetVaultId) }
            }
        } else if (feeds.isEmpty() && !adding) {
            FormRow("None connected", "Follow RSS feeds, blogs, or boards in this space.") {
                TextButton(onClick = { adding = true; formError = null }) { Text("Add source") }
            }
        } else {
            feeds.forEachIndexed { idx, feed ->
                if (idx > 0) FormDivider()
                val busyAction = busyById[feed.id]
                val isBusy = busyAction != null
                val isPtt = feed.kind == "rss" && feed.platform.equals("ptt", ignoreCase = true)
                Column(
                    Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 8.dp),
                    verticalArrangement = Arrangement.spacedBy(5.dp),
                ) {
                    Row(
                        Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Text(
                            PttFeeds.platformLabel(feed.platform),
                            fontSize = 11.sp,
                            fontWeight = FontWeight.SemiBold,
                            color = if (isPtt) Theme.accent else Theme.text,
                            modifier = Modifier
                                .clip(RoundedCornerShape(999.dp))
                                .background(if (isPtt) Theme.accentSoft else Theme.sunken)
                                .padding(horizontal = 7.dp, vertical = 1.dp),
                        )
                        Text(
                            feed.title.ifBlank { feed.url ?: "Feed" },
                            Modifier.weight(1f),
                            fontSize = 14.sp,
                            fontWeight = FontWeight.SemiBold,
                            color = Theme.text,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                        if (feed.paused) {
                            Text(
                                "Paused",
                                fontSize = 10.5.sp,
                                fontWeight = FontWeight.SemiBold,
                                color = Theme.muted,
                                modifier = Modifier
                                    .clip(RoundedCornerShape(999.dp))
                                    .background(Theme.sunken)
                                    .border(1.dp, Theme.line, RoundedCornerShape(999.dp))
                                    .padding(horizontal = 6.dp, vertical = 1.dp),
                            )
                        }
                    }
                    val meta = buildString {
                        append("${feed.lastItemCount} imported")
                        if (feed.kind == "rss") append(" · every ${feed.intervalMinutes}m")
                        else append(" · push bridge")
                    }
                    Text(meta, fontSize = 12.sp, color = Theme.muted)
                    feed.lastError?.takeIf { it.isNotBlank() }?.let {
                        Text(it, fontSize = 12.sp, color = Theme.alert)
                    }
                    val activeProfile = aiProfile
                    val sourceKey = remember(feed.id, feed.kind, feed.platform, feed.title, feed.url) {
                        FeedDigest.spaceFeedSourceKey(feed)
                    }
                    val liveVault = model.vault(vault.id) ?: vault
                    val hideDcardPushToggle = feed.kind == "push" &&
                        feed.platform.equals("dcard", ignoreCase = true) &&
                        !liveVault.chat?.feed?.dcardBoards.isNullOrEmpty()
                    val isSensitive = sourceKey.isNotEmpty() &&
                        SpaceFeedSettings.isFeedSourceKeySensitive(sourceKey, liveVault.chat?.feed)
                    val boardLabel = feed.title.ifBlank { FeedDigest.formatSourceKeyLabel(sourceKey) }
                    val knownSpaceSourceKeys = remember(feeds, liveVault.chat?.feed?.dcardBoards) {
                        buildList {
                            for (item in feeds) {
                                val k = FeedDigest.spaceFeedSourceKey(item)
                                if (k.isNotEmpty()) add(k)
                            }
                            for (alias in liveVault.chat?.feed?.dcardBoards.orEmpty()) {
                                DcardParser.normalizeDcardForumAlias(alias)?.let { add("dcard:$it") }
                            }
                        }.distinct()
                    }
                    if (isSensitive && (!hideDcardPushToggle || SpaceFeedSettings.isFeedSourceKeyExactSensitive(sourceKey, liveVault.chat?.feed))) {
                        Text(
                            "Sensitive",
                            fontSize = 10.5.sp,
                            fontWeight = FontWeight.SemiBold,
                            color = Theme.alert,
                            modifier = Modifier
                                .clip(RoundedCornerShape(999.dp))
                                .background(Theme.alert.copy(alpha = 0.12f))
                                .padding(horizontal = 6.dp, vertical = 1.dp),
                        )
                    }
                    if (cloudAiEnabled && aiAvailable && activeProfile != null && sourceKey.isNotEmpty() && !hideDcardPushToggle) {
                        val supportsComments = FeedDigest.sourceKeySupportsComments(sourceKey)
                        val digestOn = FeedDigest.isSourceAutoSummarizeEnabled(
                            activeProfile.autoDigest,
                            activeProfile.autoDigestSources,
                            sourceKey,
                        )
                        val postOn = FeedDigest.isSourceAutoSummarizeEnabled(
                            activeProfile.autoSummarizePosts,
                            activeProfile.autoSummarizePostSources,
                            sourceKey,
                        )
                        val commentsOn = FeedDigest.isSourceAutoSummarizeEnabled(
                            activeProfile.autoSummarizeComments,
                            activeProfile.autoSummarizeSources,
                            sourceKey,
                        )
                        PerBoardAiRow(
                            boardLabel = boardLabel,
                            digestOn = digestOn,
                            digestBusy = "$sourceKey:digest" in aiSavingKeys,
                            onToggleDigest = { toggleBoardAiSummary(sourceKey, boardLabel, "digest", !digestOn) },
                            postOn = postOn,
                            postBusy = "$sourceKey:post" in aiSavingKeys,
                            onTogglePost = { toggleBoardAiSummary(sourceKey, boardLabel, "post", !postOn) },
                            supportsComments = supportsComments,
                            commentsOn = commentsOn,
                            commentsBusy = "$sourceKey:comments" in aiSavingKeys,
                            onToggleComments = { toggleBoardAiSummary(sourceKey, boardLabel, "comments", !commentsOn) },
                        )
                    }
                    FlowRow(
                        horizontalArrangement = Arrangement.spacedBy(14.dp),
                        verticalArrangement = Arrangement.spacedBy(4.dp),
                    ) {
                        if (sourceKey.isNotEmpty() && (!hideDcardPushToggle || SpaceFeedSettings.isFeedSourceKeyExactSensitive(sourceKey, liveVault.chat?.feed))) {
                            val sensBusy = sourceKey in sensitiveSavingKeys
                            Text(
                                text = if (isSensitive) "Unmark sensitive" else "Mark sensitive",
                                fontSize = 13.sp,
                                fontWeight = FontWeight.Medium,
                                color = when {
                                    sensBusy -> Theme.muted
                                    isSensitive -> Theme.alert
                                    else -> Theme.text
                                },
                                modifier = Modifier
                                    .semantics { contentDescription = "Toggle sensitive for $boardLabel" }
                                    .clickable(enabled = !isBusy && !sensBusy) {
                                        toggleSensitiveBoard(sourceKey, boardLabel, knownSpaceSourceKeys)
                                    },
                            )
                        }
                        if (feed.kind == "rss" && !feed.paused) {
                            Text(
                                text = if (busyAction == FeedItemBusyAction.SYNC) "Syncing…" else "Sync",
                                fontSize = 13.sp,
                                fontWeight = FontWeight.Medium,
                                color = if (isBusy) Theme.muted else Theme.accent,
                                modifier = Modifier.clickable(enabled = !isBusy) {
                                    busyById = busyById + (feed.id to FeedItemBusyAction.SYNC)
                                    val targetVaultId = vault.id
                                    scope.launch {
                                        try {
                                            val res = model.api.syncSpaceFeedNow(targetVaultId, feed.id)
                                            if (targetVaultId != currentVaultId) return@launch
                                            feeds = feeds.map { if (it.id == feed.id) res.feed else it }
                                            if (res.imported > 0) model.sync?.sync()
                                            model.say(if (res.imported > 0) "Imported ${res.imported} new posts" else "Already up to date")
                                        } catch (e: CancellationException) {
                                            throw e
                                        } catch (e: Exception) {
                                            if (targetVaultId != currentVaultId) return@launch
                                            model.say(PttFeeds.friendlyError(e, "Could not sync feed."))
                                        } finally {
                                            if (targetVaultId == currentVaultId) busyById = busyById - feed.id
                                        }
                                    }
                                },
                            )
                        }
                        if (feed.kind == "rss") {
                            val isEditingThis = editingFilters?.feedId == feed.id
                            Text(
                                text = if (isEditingThis) "Close filters" else "Filters",
                                fontSize = 13.sp,
                                fontWeight = FontWeight.Medium,
                                color = if (isBusy) Theme.muted else Theme.text,
                                modifier = Modifier.clickable(enabled = !isBusy) {
                                    if (isEditingThis) {
                                        editingFilters = null
                                    } else {
                                        val parsed = FeedDisplay.parsePttBoardUrlFilters(feed.url)
                                        editingFilters = PttEditDraft(
                                            feedId = feed.id,
                                            minPush = parsed.minPush,
                                            skipAnnouncements = parsed.skipAnnouncements,
                                            titleTags = parsed.titleTags,
                                            keywordsInput = parsed.keywords.joinToString(", "),
                                            authorsInput = parsed.authors.joinToString(", "),
                                            intervalMinutes = feed.intervalMinutes,
                                        )
                                    }
                                },
                            )
                        }
                        if (feed.kind == "push") {
                            Text(
                                text = if (busyAction == FeedItemBusyAction.ROTATE) "Rotating…" else "Rotate token",
                                fontSize = 13.sp,
                                fontWeight = FontWeight.Medium,
                                color = if (isBusy) Theme.muted else Theme.accent,
                                modifier = Modifier.clickable(enabled = !isBusy) { confirmRotate = feed },
                            )
                        }
                        Text(
                            text = when {
                                busyAction == FeedItemBusyAction.PAUSE -> "Updating…"
                                feed.paused -> "Resume"
                                else -> "Pause"
                            },
                            fontSize = 13.sp,
                            fontWeight = FontWeight.Medium,
                            color = if (isBusy) Theme.muted else Theme.text,
                            modifier = Modifier.clickable(enabled = !isBusy) {
                                busyById = busyById + (feed.id to FeedItemBusyAction.PAUSE)
                                val targetVaultId = vault.id
                                val nextPaused = !feed.paused
                                scope.launch {
                                    try {
                                        val res = model.api.updateSpaceFeed(targetVaultId, feed.id, paused = nextPaused)
                                        if (targetVaultId != currentVaultId) return@launch
                                        feeds = feeds.map { if (it.id == feed.id) res.feed else it }
                                        model.say(if (nextPaused) "Feed paused" else "Feed resumed")
                                    } catch (e: CancellationException) {
                                        throw e
                                    } catch (e: Exception) {
                                        if (targetVaultId != currentVaultId) return@launch
                                        model.say(PttFeeds.friendlyError(e, "Could not update feed."))
                                    } finally {
                                        if (targetVaultId == currentVaultId) busyById = busyById - feed.id
                                    }
                                }
                            },
                        )
                        Text(
                            text = if (busyAction == FeedItemBusyAction.REMOVE) "Removing…" else "Remove",
                            fontSize = 13.sp,
                            fontWeight = FontWeight.Medium,
                            color = if (isBusy) Theme.muted else Theme.alert,
                            modifier = Modifier.clickable(enabled = !isBusy) { confirmRemove = feed },
                        )
                    }

                    // Inline filter & poll interval editor
                    val editDraft = editingFilters?.takeIf { it.feedId == feed.id }
                    if (editDraft != null) {
                        Column(
                            Modifier
                                .fillMaxWidth()
                                .padding(top = 6.dp)
                                .clip(RoundedCornerShape(10.dp))
                                .background(Theme.bg)
                                .border(1.dp, Theme.line, RoundedCornerShape(10.dp))
                                .padding(vertical = 6.dp),
                            verticalArrangement = Arrangement.spacedBy(4.dp),
                        ) {
                            val intervalLabel = POLL_INTERVAL_OPTIONS.firstOrNull { it.first == editDraft.intervalMinutes }?.second
                                ?: "Every ${editDraft.intervalMinutes}m"
                            ChoiceRow("Poll interval", intervalLabel, inset = 12.dp) { close ->
                                for ((mins, lbl) in POLL_INTERVAL_OPTIONS) {
                                    MenuCheck(lbl, editDraft.intervalMinutes == mins) {
                                        editingFilters = editDraft.copy(intervalMinutes = mins)
                                        close()
                                    }
                                }
                            }
                            if (isPtt) {
                                val minPushLbl = PttFeeds.MIN_PUSH_OPTIONS.firstOrNull { it.first == editDraft.minPush }?.second ?: "All posts"
                                ChoiceRow("Minimum push count", minPushLbl, inset = 12.dp) { close ->
                                    for ((v, lbl) in PttFeeds.MIN_PUSH_OPTIONS) {
                                        MenuCheck(lbl, editDraft.minPush == v) {
                                            editingFilters = editDraft.copy(minPush = v)
                                            close()
                                        }
                                    }
                                }
                                Row(
                                    Modifier
                                        .fillMaxWidth()
                                        .toggleable(editDraft.skipAnnouncements, role = Role.Checkbox) {
                                            editingFilters = editDraft.copy(skipAnnouncements = it)
                                        }
                                        .padding(horizontal = 8.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                ) {
                                    Checkbox(checked = editDraft.skipAnnouncements, onCheckedChange = null)
                                    Text("Skip pinned announcements", fontSize = 13.5.sp, color = Theme.text)
                                }
                                FlowRow(
                                    Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 2.dp),
                                    horizontalArrangement = Arrangement.spacedBy(5.dp),
                                    verticalArrangement = Arrangement.spacedBy(5.dp),
                                ) {
                                    for (tag in PttFeeds.COMMON_TAGS) {
                                        val active = tag in editDraft.titleTags
                                        FeedSmallChip("[$tag]", active) {
                                            val nextTags = if (active) editDraft.titleTags - tag else (editDraft.titleTags + tag).take(8)
                                            editingFilters = editDraft.copy(titleTags = nextTags)
                                        }
                                    }
                                }
                                FormField(
                                    value = editDraft.keywordsInput,
                                    set = { editingFilters = editDraft.copy(keywordsInput = it.take(160)) },
                                    placeholder = "Keywords (comma-separated)",
                                )
                                FormField(
                                    value = editDraft.authorsInput,
                                    set = { editingFilters = editDraft.copy(authorsInput = it.take(160)) },
                                    placeholder = "Authors (comma-separated)",
                                )
                            }
                            FormActions(
                                confirm = if (busyAction == FeedItemBusyAction.SAVE_FILTERS) "Saving…" else "Save filters",
                                enabled = !isBusy,
                                onCancel = { editingFilters = null },
                                onConfirm = {
                                    busyById = busyById + (feed.id to FeedItemBusyAction.SAVE_FILTERS)
                                    val targetVaultId = vault.id
                                    val draftSnap = editDraft
                                    scope.launch {
                                        try {
                                            val res = model.api.updateSpaceFeed(
                                                vaultId = targetVaultId,
                                                feedId = feed.id,
                                                intervalMinutes = draftSnap.intervalMinutes,
                                                minPush = if (isPtt) draftSnap.minPush else null,
                                                skipAnnouncements = if (isPtt) draftSnap.skipAnnouncements else null,
                                                titleTags = if (isPtt) draftSnap.titleTags else null,
                                                keywords = if (isPtt) draftSnap.keywordsInput.split(',', '，', '\n').map { it.trim() }.filter { it.isNotEmpty() }.take(8) else null,
                                                authors = if (isPtt) draftSnap.authorsInput.split(',', '，', '\n').map { it.trim() }.filter { it.isNotEmpty() }.take(12) else null,
                                            )
                                            if (targetVaultId != currentVaultId) return@launch
                                            feeds = feeds.map { if (it.id == feed.id) res.feed else it }
                                            editingFilters = null
                                            model.say("Feed filters saved")
                                        } catch (e: CancellationException) {
                                            throw e
                                        } catch (e: Exception) {
                                            if (targetVaultId != currentVaultId) return@launch
                                            model.say(PttFeeds.friendlyError(e, "Could not save filters."))
                                        } finally {
                                            if (targetVaultId == currentVaultId) busyById = busyById - feed.id
                                        }
                                    }
                                },
                            )
                        }
                    }
                }
            }
        }

        if (!loading && !adding && feeds.size < MAX_FEEDS_PER_SPACE && (loadError != null || feeds.isNotEmpty())) {
            FormDivider()
            FormButton("Add feed source") { adding = true; formError = null }
        }

        if (adding) {
            if (feeds.isNotEmpty() || loadError != null) FormDivider()
            // Source mode tabs
            FlowRow(
                Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 8.dp),
                horizontalArrangement = Arrangement.spacedBy(6.dp),
                verticalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                for (tab in FeedAddTab.entries) {
                    FeedSmallChip(tab.label, addTab == tab) {
                        addTab = tab
                        formError = null
                    }
                }
            }
            when (addTab) {
                FeedAddTab.RSS -> {
                    FormField(rssUrl, { rssUrl = it.take(400); formError = null }, "RSS, Atom, JSON Feed, website, YouTube, or r/sub", onDone = ::submitRss)
                    FormField(rssTitle, { rssTitle = it.take(80) }, "Display title (optional)")
                    val ivLbl = POLL_INTERVAL_OPTIONS.firstOrNull { it.first == rssInterval }?.second ?: "Every ${rssInterval}m"
                    ChoiceRow("Poll interval", ivLbl) { close ->
                        for ((m, l) in POLL_INTERVAL_OPTIONS) MenuCheck(l, rssInterval == m) { rssInterval = m; close() }
                    }
                    formError?.let { Text(it, Modifier.padding(horizontal = 16.dp, vertical = 4.dp), color = Theme.alert, fontSize = 13.sp) }
                    FormActions(if (submitting) "Adding…" else "Add & sync", onCancel = { adding = false; formError = null }, onConfirm = ::submitRss, enabled = !submitting)
                }
                FeedAddTab.PTT -> {
                    FlowRow(
                        Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 6.dp),
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                        verticalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        for (preset in PttFeeds.BOARD_PRESETS) {
                            val active = pttBoardInput.trim().equals(preset.board, ignoreCase = true)
                            FeedSmallChip("${preset.board} ${preset.label}", active) {
                                pttBoardInput = preset.board
                                formError = null
                            }
                        }
                    }
                    FormField(pttBoardInput, { pttBoardInput = it.take(120); formError = null }, "PTT board name or URL (e.g. Gossiping, Stock)", onDone = ::submitPtt)
                    val mpLbl = PttFeeds.MIN_PUSH_OPTIONS.firstOrNull { it.first == pttMinPush }?.second ?: "All posts"
                    ChoiceRow("Minimum push count", mpLbl) { close ->
                        for ((v, l) in PttFeeds.MIN_PUSH_OPTIONS) MenuCheck(l, pttMinPush == v) { pttMinPush = v; close() }
                    }
                    val ivLbl = POLL_INTERVAL_OPTIONS.firstOrNull { it.first == pttInterval }?.second ?: "Every ${pttInterval}m"
                    ChoiceRow("Poll interval", ivLbl) { close ->
                        for ((m, l) in POLL_INTERVAL_OPTIONS) MenuCheck(l, pttInterval == m) { pttInterval = m; close() }
                    }
                    Row(
                        Modifier.fillMaxWidth().toggleable(pttSkipAnn, role = Role.Checkbox) { pttSkipAnn = it }.padding(horizontal = 12.dp, vertical = 2.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Checkbox(checked = pttSkipAnn, onCheckedChange = null)
                        Text("Skip pinned announcements", fontSize = 14.sp, color = Theme.text)
                    }
                    FlowRow(
                        Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 4.dp),
                        horizontalArrangement = Arrangement.spacedBy(5.dp),
                        verticalArrangement = Arrangement.spacedBy(5.dp),
                    ) {
                        for (tag in PttFeeds.COMMON_TAGS) {
                            val active = tag in pttTags
                            FeedSmallChip("[$tag]", active) {
                                pttTags = if (active) pttTags - tag else (pttTags + tag).take(8)
                            }
                        }
                    }
                    FormField(pttKeywords, { pttKeywords = it.take(160) }, "Title keywords (optional, comma-separated)")
                    FormField(pttAuthors, { pttAuthors = it.take(160) }, "Authors (optional, comma-separated)")
                    formError?.let { Text(it, Modifier.padding(horizontal = 16.dp, vertical = 4.dp), color = Theme.alert, fontSize = 13.sp) }
                    FormActions(if (submitting) "Adding…" else "Add & sync", onCancel = { adding = false; formError = null }, onConfirm = ::submitPtt, enabled = !submitting)
                }
                FeedAddTab.PUSH -> {
                    val platLbl = PUSH_PLATFORMS.firstOrNull { it.first == pushPlatform }?.second ?: pushPlatform
                    ChoiceRow("Platform", platLbl) { close ->
                        for ((id, lbl) in PUSH_PLATFORMS) MenuCheck(lbl, pushPlatform == id) { pushPlatform = id; close() }
                    }
                    FormField(pushTitle, { pushTitle = it.take(80) }, "Bridge title (optional)")
                    FormText("Creates a secret bearer token + webhook URL for the Chrome extension (Dcard / Instagram / Threads / X) or Python bridges.")
                    formError?.let { Text(it, Modifier.padding(horizontal = 16.dp, vertical = 4.dp), color = Theme.alert, fontSize = 13.sp) }
                    FormActions(if (submitting) "Creating…" else "Create bridge", onCancel = { adding = false; formError = null }, onConfirm = ::submitPushBridge, enabled = !submitting)
                }
                FeedAddTab.OPML -> {
                    Column(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 6.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            OutlinedButton(onClick = { openOpmlFile.launch(arrayOf("text/xml", "application/xml", "text/x-opml", "*/*")) }) {
                                Icon(Icons.Outlined.FileUpload, null, Modifier.size(16.dp))
                                Spacer(Modifier.size(4.dp))
                                Text("Choose .opml file")
                            }
                            if (feeds.any { it.kind == "rss" && !it.url.isNullOrBlank() }) {
                                OutlinedButton(onClick = { opmlExportDialog = FeedDisplay.buildOpml(vault.name, feeds) }) {
                                    Icon(Icons.Outlined.FileDownload, null, Modifier.size(16.dp))
                                    Spacer(Modifier.size(4.dp))
                                    Text("Export OPML")
                                }
                            }
                        }
                        BasicTextField(
                            value = opmlRawXml,
                            onValueChange = { raw ->
                                val capped = if (raw.length > 2_000_000) raw.take(2_000_000) else raw
                                opmlRawXml = capped
                                val targetVaultId = vault.id
                                val existingUrls = feeds.mapNotNull { it.url?.lowercase() }.toSet()
                                formError = null
                                scope.launch {
                                    val parsed = withContext(Dispatchers.Default) {
                                        FeedDisplay.parseOpml(capped).filter { it.url.lowercase() !in existingUrls }
                                    }
                                    if (targetVaultId != currentVaultId || opmlRawXml != capped) return@launch
                                    opmlParsed = parsed
                                    val cap = (MAX_FEEDS_PER_SPACE - feeds.size).coerceAtLeast(0)
                                    opmlSelected = parsed.take(cap).mapTo(LinkedHashSet()) { it.url }
                                }
                            },
                            textStyle = TextStyle(color = Theme.text, fontSize = 12.5.sp, fontFamily = Theme.mono),
                            cursorBrush = SolidColor(Theme.accent),
                            modifier = Modifier
                                .fillMaxWidth()
                                .heightIn(min = 72.dp, max = 140.dp)
                                .clip(RoundedCornerShape(8.dp))
                                .background(Theme.bg)
                                .border(1.dp, Theme.line, RoundedCornerShape(8.dp))
                                .padding(10.dp),
                            decorationBox = { inner ->
                                if (opmlRawXml.isEmpty()) Text("Or paste OPML XML here…", fontSize = 13.sp, color = Theme.muted)
                                inner()
                            },
                        )
                        if (opmlParsed.isNotEmpty()) {
                            Text("Found ${opmlParsed.size} new feeds (${opmlSelected.size} selected):", fontSize = 12.5.sp, fontWeight = FontWeight.SemiBold, color = Theme.text)
                            Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
                                for (entry in opmlParsed.take(30)) {
                                    val checked = entry.url in opmlSelected
                                    Row(
                                        Modifier
                                            .fillMaxWidth()
                                            .toggleable(checked, role = Role.Checkbox) { on ->
                                                val cap = (MAX_FEEDS_PER_SPACE - feeds.size).coerceAtLeast(0)
                                                opmlSelected = if (on) {
                                                    if (opmlSelected.size < cap) opmlSelected + entry.url else opmlSelected
                                                } else opmlSelected - entry.url
                                            }
                                            .padding(vertical = 2.dp),
                                        verticalAlignment = Alignment.CenterVertically,
                                    ) {
                                        Checkbox(checked = checked, onCheckedChange = null)
                                        Column(Modifier.weight(1f)) {
                                            Text(entry.title, fontSize = 13.sp, color = Theme.text, maxLines = 1, overflow = TextOverflow.Ellipsis)
                                            Text(entry.url, fontSize = 11.sp, color = Theme.muted, maxLines = 1, overflow = TextOverflow.Ellipsis)
                                        }
                                    }
                                }
                            }
                        }
                        formError?.let { Text(it, color = Theme.alert, fontSize = 13.sp) }
                    }
                    FormActions(
                        confirm = if (opmlImporting) "Importing…" else "Import selected (${opmlSelected.size})",
                        onCancel = { adding = false; formError = null; opmlRawXml = ""; opmlParsed = emptyList(); opmlSelected = emptySet() },
                        onConfirm = ::submitOpmlImport,
                        enabled = !opmlImporting && opmlSelected.isNotEmpty(),
                    )
                }
            }
        }
        if (!cloudAiEnabled) {
            FormDivider()
            FormText("Enable Cloud AI in Privacy & AI to turn on per-board auto-summaries when opening posts.")
        }
    }

    val liveVaultForDcard = model.vault(vault.id) ?: vault
    val dcardBoardKeys = remember(liveVaultForDcard.chat?.feed, model.cardsVersion, vault.id) {
        val set = LinkedHashSet<String>()
        for (alias in liveVaultForDcard.chat?.feed?.dcardBoards.orEmpty()) {
            val norm = DcardParser.normalizeDcardForumAlias(alias) ?: alias.trim().lowercase()
            if (norm.isNotEmpty()) set.add("dcard:$norm")
        }
        for (c in model.index.live) {
            if (c.vaultId != vault.id || c.deleted || c.archived || c.template) continue
            val f = c.feed ?: continue
            if (!f.platform.equals("dcard", ignoreCase = true)) continue
            val k = FeedDigest.feedSourceKey(f)
            if (k.startsWith("dcard:")) set.add(k)
        }
        for (s in liveVaultForDcard.chat?.feed?.sensitiveSources.orEmpty()) {
            val norm = FeedDigest.normalizeSourceKey(s)
            if (norm.startsWith("dcard:")) set.add(norm)
        }
        set.toList().sorted()
    }
    val dcardProfile = aiProfile
    if (dcardBoardKeys.isNotEmpty()) {
        FormSection("Dcard boards · Sensitive & AI summaries") {
            dcardBoardKeys.forEachIndexed { idx, sourceKey ->
                if (idx > 0) FormDivider()
                val boardLabel = FeedDigest.formatSourceKeyLabel(sourceKey).ifBlank { sourceKey }
                val isSensitive = SpaceFeedSettings.isFeedSourceKeySensitive(sourceKey, liveVaultForDcard.chat?.feed)
                val sensBusy = sourceKey in sensitiveSavingKeys
                Column(
                    Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 8.dp),
                    verticalArrangement = Arrangement.spacedBy(5.dp),
                ) {
                    Row(
                        Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.SpaceBetween,
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Row(
                            horizontalArrangement = Arrangement.spacedBy(6.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            modifier = Modifier.weight(1f),
                        ) {
                            Text(boardLabel, fontSize = 14.sp, fontWeight = FontWeight.Medium, color = Theme.text)
                            if (isSensitive) {
                                Text(
                                    "Sensitive",
                                    fontSize = 10.5.sp,
                                    fontWeight = FontWeight.SemiBold,
                                    color = Theme.alert,
                                    modifier = Modifier
                                        .clip(RoundedCornerShape(999.dp))
                                        .background(Theme.alert.copy(alpha = 0.12f))
                                        .padding(horizontal = 6.dp, vertical = 1.dp),
                                )
                            }
                        }
                        Text(
                            text = if (isSensitive) "Unmark sensitive" else "Mark sensitive",
                            fontSize = 12.5.sp,
                            fontWeight = FontWeight.Medium,
                            color = when {
                                sensBusy -> Theme.muted
                                isSensitive -> Theme.alert
                                else -> Theme.accent
                            },
                            modifier = Modifier
                                .semantics { contentDescription = "Toggle sensitive for $boardLabel" }
                                .clickable(enabled = !sensBusy) { toggleSensitiveBoard(sourceKey, boardLabel, dcardBoardKeys) },
                        )
                    }
                    if (cloudAiEnabled && aiAvailable && dcardProfile != null) {
                        val digestOn = FeedDigest.isSourceAutoSummarizeEnabled(
                            dcardProfile.autoDigest,
                            dcardProfile.autoDigestSources,
                            sourceKey,
                        )
                        val postOn = FeedDigest.isSourceAutoSummarizeEnabled(
                            dcardProfile.autoSummarizePosts,
                            dcardProfile.autoSummarizePostSources,
                            sourceKey,
                        )
                        val commentsOn = FeedDigest.isSourceAutoSummarizeEnabled(
                            dcardProfile.autoSummarizeComments,
                            dcardProfile.autoSummarizeSources,
                            sourceKey,
                        )
                        PerBoardAiRow(
                            boardLabel = boardLabel,
                            digestOn = digestOn,
                            digestBusy = "$sourceKey:digest" in aiSavingKeys,
                            onToggleDigest = { toggleBoardAiSummary(sourceKey, boardLabel, "digest", !digestOn) },
                            postOn = postOn,
                            postBusy = "$sourceKey:post" in aiSavingKeys,
                            onTogglePost = { toggleBoardAiSummary(sourceKey, boardLabel, "post", !postOn) },
                            supportsComments = true,
                            commentsOn = commentsOn,
                            commentsBusy = "$sourceKey:comments" in aiSavingKeys,
                            onToggleComments = { toggleBoardAiSummary(sourceKey, boardLabel, "comments", !commentsOn) },
                        )
                    }
                }
            }
        }
    }

    // Feed Fetch Logs viewer (admin-only on non-encrypted Feed Spaces)
    if (vault.isAdmin && !vault.isEncrypted && !vault.isWithheld && (feeds.isNotEmpty() || vault.isFeedSpace)) {
        FeedFetchLogsSection(vault = vault)
    }

    // OPML export shortcut & Refetch / Clear section
    FormSection("Refetch & maintenance") {
        val rssCount = feeds.count { it.kind == "rss" && !it.url.isNullOrBlank() }
        if (rssCount > 0) {
            FormButton(if (refetchingAll) "Refetching feeds…" else "Refetch & update posts", enabled = !refetchingAll && !clearing) {
                val targetVaultId = vault.id
                scope.launch { refetchAllActive(targetVaultId) }
            }
            FormDivider()
            FormButton("Export OPML ($rssCount feeds)", enabled = !clearing) {
                opmlExportDialog = FeedDisplay.buildOpml(vault.name, feeds)
            }
            FormDivider()
        }
        if (!showClearBox) {
            FormButton("Clear feed posts…", enabled = !clearing && !refetchingAll, color = Theme.alert) {
                showClearBox = true
            }
        } else {
            Column(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 8.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                Text("Clear imported feed posts in this space?", fontSize = 14.sp, fontWeight = FontWeight.SemiBold, color = Theme.text)
                Text("Resets source sync cursors so a refetch can pull fresh posts.", fontSize = 12.5.sp, color = Theme.muted)
                Row(
                    Modifier
                        .fillMaxWidth()
                        .toggleable(keepPinnedOnClear, role = Role.Checkbox) { keepPinnedOnClear = it },
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Checkbox(checked = keepPinnedOnClear, onCheckedChange = null)
                    Text("Keep pinned and saved posts", fontSize = 14.sp, color = Theme.text)
                }
                FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    OutlinedButton(onClick = { runClearPosts(refetchAfter = false) }, enabled = !clearing) {
                        Text(if (clearing) "Clearing…" else "Clear posts", color = Theme.alert)
                    }
                    Button(onClick = { runClearPosts(refetchAfter = true) }, enabled = !clearing) {
                        Text(if (clearing) "Clearing…" else "Clear & refetch now")
                    }
                    TextButton(onClick = { showClearBox = false }, enabled = !clearing) { Text("Cancel") }
                }
            }
        }
    }
}

/** The boards a kind of AI summary can be on for: only PTT's and Dcard's have comments. */
private fun List<String>.forAiKind(kind: String): List<String> =
    if (kind == "digest" || kind == "post") this else filter(FeedDigest::sourceKeySupportsComments)

/** Whether turning boards on changed nothing as 40 are chosen already ([FeedDigest.NO_MORE_SOURCES]). */
private fun noRoomForBoards(kind: String, before: FeedTasteProfile, after: FeedTasteProfile): Boolean = when (kind) {
    "digest" -> FeedDigest.noRoomForSources(before.autoDigest, before.autoDigestSources, after.autoDigest to after.autoDigestSources)
    "post" -> FeedDigest.noRoomForSources(before.autoSummarizePosts, before.autoSummarizePostSources, after.autoSummarizePosts to after.autoSummarizePostSources)
    else -> FeedDigest.noRoomForSources(before.autoSummarizeComments, before.autoSummarizeSources, after.autoSummarizeComments to after.autoSummarizeSources)
}

/** Reader preferences sub-page (`Default view`, `Auto-prune`, `Calm mode`, `Soft-mute keywords`, `Soft-mute authors`). */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun FeedReaderPrefsSection(
    vault: Vault,
    onSaveChat: (VaultChatSettings, String) -> Unit,
) {
    val model = LocalModel.current
    if (model.viewOnly || !vault.isAdmin || vault.isEncrypted || vault.isWithheld || !vault.isFeedSpace) {
        FormSection("Reader") {
            FormText(
                if (model.viewOnly) "Reader settings can’t be changed while in view-only mode."
                else "Reader settings are available to admins in non-encrypted feed spaces.",
            )
        }
        return
    }
    val chat = vault.chat ?: VaultChatSettings()
    val feedCfg = chat.feed ?: SpaceFeedSettings(enabled = true)
    var keywordInput by remember(vault.id) { mutableStateOf("") }
    var authorInput by remember(vault.id) { mutableStateOf("") }

    fun saveFeed(nextFeed: SpaceFeedSettings, done: String) {
        onSaveChat(chat.copy(feed = nextFeed.copy(enabled = true)), done)
    }

    FormSection("View", "How this feed space opens by default.") {
        val currentMode = if (feedCfg.defaultMode == "latest") "latest" else "for-you"
        val modeLabel = if (currentMode == "latest") "Latest" else "For You (Adaptive)"
        ChoiceRow("Default feed view", modeLabel) { close ->
            MenuCheck("For You (Adaptive)", currentMode == "for-you") {
                close()
                saveFeed(feedCfg.copy(defaultMode = null), "Default view: For You")
            }
            MenuCheck("Latest", currentMode == "latest") {
                close()
                saveFeed(feedCfg.copy(defaultMode = "latest"), "Default view: Latest")
            }
        }
    }

    FormSection("Retention & calm mode") {
        val retDays = feedCfg.retentionDays ?: 0
        val retLabel = SpaceFeedSettings.RETENTION_OPTIONS.firstOrNull { it.first == retDays }?.second ?: "$retDays days"
        ChoiceRow("Auto-prune old feed posts", retLabel) { close ->
            for ((days, lbl) in SpaceFeedSettings.RETENTION_OPTIONS) {
                MenuCheck(lbl, retDays == days) {
                    close()
                    saveFeed(
                        feedCfg.copy(retentionDays = days.takeIf { it > 0 }),
                        if (days > 0) "Auto-prune after $lbl" else "Auto-prune turned off",
                    )
                }
            }
        }
        FormDivider()
        SwitchRow("Calm mode", feedCfg.calmMode == true) { on ->
            saveFeed(feedCfg.copy(calmMode = if (on) true else null), if (on) "Calm mode on" else "Calm mode off")
        }
        FormText("Hide unread counts and unread dividers on this space")
    }

    FormSection("Soft-mute keywords", "Posts containing these keywords collapse to a quiet 1-line bar you can still peek open.") {
        val keywords = feedCfg.mutedKeywords.orEmpty()
        if (keywords.isNotEmpty()) {
            FlowRow(
                Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 6.dp),
                horizontalArrangement = Arrangement.spacedBy(6.dp),
                verticalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                for (kw in keywords) {
                    RemovableMuteChip(kw) {
                        saveFeed(feedCfg.copy(mutedKeywords = (keywords - kw).ifEmpty { null }), "Unmuted “$kw”")
                    }
                }
            }
        }
        Row(Modifier.fillMaxWidth().padding(end = 8.dp), verticalAlignment = Alignment.CenterVertically) {
            FormField(keywordInput, { keywordInput = it.take(SpaceFeedSettings.MAX_MUTE_LEN) }, "Add keyword to mute…", Modifier.weight(1f)) {
                val clean = keywordInput.trim()
                if (clean.isNotEmpty()) {
                    val next = SpaceFeedSettings.normalizeMuteList(keywords + clean, stripLeadingAt = false)
                    keywordInput = ""
                    saveFeed(feedCfg.copy(mutedKeywords = next), "Muted “$clean”")
                }
            }
            TextButton(
                enabled = keywordInput.isNotBlank(),
                onClick = {
                    val clean = keywordInput.trim()
                    if (clean.isNotEmpty()) {
                        val next = SpaceFeedSettings.normalizeMuteList(keywords + clean, stripLeadingAt = false)
                        keywordInput = ""
                        saveFeed(feedCfg.copy(mutedKeywords = next), "Muted “$clean”")
                    }
                },
            ) { Text("Add") }
        }
    }

    FormSection("Soft-mute authors", "Posts and comments by these authors collapse to a quiet blocked bar.") {
        val authors = feedCfg.mutedAuthors.orEmpty()
        if (authors.isNotEmpty()) {
            FlowRow(
                Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 6.dp),
                horizontalArrangement = Arrangement.spacedBy(6.dp),
                verticalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                for (au in authors) {
                    RemovableMuteChip(au) {
                        saveFeed(feedCfg.copy(mutedAuthors = (authors - au).ifEmpty { null }), "Unmuted $au")
                    }
                }
            }
        }
        Row(Modifier.fillMaxWidth().padding(end = 8.dp), verticalAlignment = Alignment.CenterVertically) {
            FormField(authorInput, { authorInput = it.take(SpaceFeedSettings.MAX_MUTE_LEN) }, "Add author / ID to mute…", Modifier.weight(1f)) {
                val clean = authorInput.trim().trimStart('@')
                if (clean.isNotEmpty()) {
                    val next = SpaceFeedSettings.normalizeMuteList(authors + clean, stripLeadingAt = true)
                    authorInput = ""
                    saveFeed(feedCfg.copy(mutedAuthors = next), "Muted $clean")
                }
            }
            TextButton(
                enabled = authorInput.isNotBlank(),
                onClick = {
                    val clean = authorInput.trim().trimStart('@')
                    if (clean.isNotEmpty()) {
                        val next = SpaceFeedSettings.normalizeMuteList(authors + clean, stripLeadingAt = true)
                        authorInput = ""
                        saveFeed(feedCfg.copy(mutedAuthors = next), "Muted $clean")
                    }
                },
            ) { Text("Add") }
        }
    }
}

private val FEED_AI_LANGUAGES: List<Pair<String, String>> =
    listOf("" to "Auto (follow post / browser language)") + SpaceFeedSettings.FEED_AI_SUMMARY_LANGUAGES

@OptIn(ExperimentalLayoutApi::class)
@Composable
fun FeedFetchLogsSection(vault: Vault) {
    val model = LocalModel.current
    val scope = rememberCoroutineScope()
    var kindFilter by remember(vault.id) { mutableStateOf("all") }
    var logs by remember(vault.id) { mutableStateOf<List<FeedFetchLogEntry>>(emptyList()) }
    var loading by remember(vault.id) { mutableStateOf(false) }
    var clearing by remember(vault.id) { mutableStateOf(false) }
    var error by remember(vault.id) { mutableStateOf<String?>(null) }
    var reqSeq by remember(vault.id) { mutableIntStateOf(0) }
    val currentVaultId by rememberUpdatedState(vault.id)
    val currentAccountId by rememberUpdatedState(model.accountId)

    suspend fun loadLogs(targetVaultId: String, targetAccountId: String, kind: String) {
        val seq = ++reqSeq
        loading = true
        error = null
        try {
            val res = model.api.listFeedLogs(targetVaultId, kind = kind.takeIf { it != "all" }, limit = 80)
            if (seq == reqSeq && targetVaultId == currentVaultId && targetAccountId == currentAccountId) {
                logs = res.logs
            }
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            if (seq == reqSeq && targetVaultId == currentVaultId && targetAccountId == currentAccountId) {
                error = PttFeeds.friendlyError(e, "Could not load fetch log.")
            }
        } finally {
            if (seq == reqSeq && targetVaultId == currentVaultId && targetAccountId == currentAccountId) {
                loading = false
            }
        }
    }

    LaunchedEffect(vault.id, model.accountId, kindFilter) {
        loadLogs(vault.id, model.accountId, kindFilter)
    }

    val kindTabs = listOf("all" to "All", "board" to "Boards", "post" to "Posts", "comments" to "Comments")

    fun kindLabel(kind: String): String = when (kind.lowercase()) {
        "board" -> "Board"
        "post" -> "Post"
        "comments" -> "Comments"
        "topic" -> "Topic"
        else -> kind.ifBlank { "Fetch" }
    }

    fun statusLabel(status: String): String = when (status.lowercase()) {
        "ok" -> "OK"
        "rate_limited" -> "Rate limited"
        "verify" -> "Verify"
        "error" -> "Error"
        else -> status.ifBlank { "OK" }
    }

    fun sourceLabel(source: String): String = when (source.lowercase()) {
        "passive" -> "Passive"
        "spa-passive", "spa-click" -> "SPA click"
        "board-sync" -> "Board sync"
        "auto" -> "Auto"
        "api" -> "Extension"
        "dom" -> "DOM"
        "push" -> "Bridge"
        "refetch" -> "Refetch"
        "server", "" -> "Server"
        else -> source
    }

    fun formatCounts(entry: FeedFetchLogEntry): String {
        val parts = mutableListOf<String>()
        if (entry.imported > 0) parts.add("+${entry.imported} new")
        if (entry.updated > 0) parts.add("${entry.updated} updated")
        if (parts.isEmpty() && entry.count > 0) {
            parts.add(if (entry.kind == "comments") "${entry.count} comments" else "${entry.count} items")
        }
        return parts.joinToString(", ")
    }

    fun formatLogTime(at: Long): String {
        if (at <= 0L) return ""
        val fmt = java.text.SimpleDateFormat("MMM d, HH:mm:ss", java.util.Locale.getDefault())
        return fmt.format(java.util.Date(at))
    }

    FormSection("Fetch log", "Recent board syncs, post refetches, and comment fetches for this space.") {
        Row(
            Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 6.dp),
            horizontalArrangement = Arrangement.SpaceBetween,
            verticalAlignment = Alignment.CenterVertically,
        ) {
            FlowRow(
                modifier = Modifier.weight(1f),
                horizontalArrangement = Arrangement.spacedBy(6.dp),
                verticalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                for ((k, label) in kindTabs) {
                    val active = kindFilter == k
                    Text(
                        text = label,
                        fontSize = 12.sp,
                        fontWeight = if (active) FontWeight.SemiBold else FontWeight.Medium,
                        color = if (active) Theme.accent else Theme.muted,
                        modifier = Modifier
                            .clip(RoundedCornerShape(999.dp))
                            .background(if (active) Theme.accentSoft else Theme.sunken)
                            .border(1.dp, if (active) Theme.accent else Theme.line, RoundedCornerShape(999.dp))
                            .clickable { kindFilter = k }
                            .padding(horizontal = 9.dp, vertical = 4.dp),
                    )
                }
            }
            Row(horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                TextButton(
                    enabled = !loading && !clearing,
                    onClick = {
                        val vid = vault.id
                        val aid = model.accountId
                        val k = kindFilter
                        scope.launch { loadLogs(vid, aid, k) }
                    },
                ) { Text(if (loading) "Loading…" else "Refresh", fontSize = 12.5.sp) }
                if (logs.isNotEmpty()) {
                    TextButton(
                        enabled = !clearing && !loading,
                        onClick = {
                            val vid = vault.id
                            val aid = model.accountId
                            clearing = true
                            scope.launch {
                                try {
                                    model.api.clearFeedLogs(vid)
                                    if (vid == currentVaultId && aid == currentAccountId) {
                                        logs = emptyList()
                                        model.say("Fetch log cleared")
                                    }
                                } catch (e: CancellationException) {
                                    throw e
                                } catch (e: Exception) {
                                    if (vid == currentVaultId && aid == currentAccountId) {
                                        model.say(PttFeeds.friendlyError(e, "Could not clear fetch log."))
                                    }
                                } finally {
                                    if (vid == currentVaultId && aid == currentAccountId) clearing = false
                                }
                            }
                        },
                    ) { Text(if (clearing) "Clearing…" else "Clear", fontSize = 12.5.sp, color = Theme.alert) }
                }
            }
        }
        error?.let {
            Text(it, Modifier.padding(horizontal = 16.dp, vertical = 6.dp), fontSize = 12.5.sp, color = Theme.alert)
        }
        if (!loading && logs.isEmpty() && error == null) {
            val kindHint = if (kindFilter == "all") "" else "${kindFilter} "
            FormText("No ${kindHint}fetch activity recorded yet. Sync a board, refetch a post, or browse Dcard to see recent fetches here.")
        } else {
            for ((idx, entry) in logs.take(40).withIndex()) {
                if (idx > 0) FormDivider()
                Column(
                    Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 8.dp),
                    verticalArrangement = Arrangement.spacedBy(3.dp),
                ) {
                    Row(
                        Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Text(
                            text = kindLabel(entry.kind),
                            fontSize = 11.sp,
                            fontWeight = FontWeight.SemiBold,
                            color = Theme.accent,
                            modifier = Modifier
                                .clip(RoundedCornerShape(6.dp))
                                .background(Theme.accentSoft)
                                .padding(horizontal = 6.dp, vertical = 2.dp),
                        )
                        Text(
                            text = entry.target.ifBlank { entry.platform.ifBlank { "Feed" } },
                            fontSize = 13.sp,
                            fontWeight = FontWeight.Medium,
                            color = Theme.text,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier.weight(1f),
                        )
                        val isErrorStatus = entry.status == "error" || entry.status == "rate_limited" || entry.status == "verify"
                        Text(
                            text = statusLabel(entry.status),
                            fontSize = 11.sp,
                            fontWeight = FontWeight.SemiBold,
                            color = if (isErrorStatus) Theme.alert else Theme.accent,
                            modifier = Modifier
                                .clip(RoundedCornerShape(6.dp))
                                .background(if (isErrorStatus) Theme.alert.copy(alpha = 0.14f) else Theme.accentSoft)
                                .padding(horizontal = 6.dp, vertical = 2.dp),
                        )
                    }
                    val metaParts = buildList {
                        add(sourceLabel(entry.source))
                        val counts = formatCounts(entry)
                        if (counts.isNotEmpty()) add(counts)
                        entry.message?.trim()?.takeIf { it.isNotEmpty() }?.let { add(it) }
                        val ts = formatLogTime(entry.at)
                        if (ts.isNotEmpty()) add(ts)
                    }
                    Text(
                        text = metaParts.joinToString(" · "),
                        fontSize = 12.sp,
                        color = Theme.muted,
                        maxLines = 2,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
            }
        }
    }
}

private fun formatBriefingHour(hour: Int?): String {
    if (hour == null || hour !in 0..23) return "Off"
    val h12 = if (hour % 12 == 0) 12 else hour % 12
    val suffix = if (hour < 12) "AM" else "PM"
    return "$h12:00 $suffix"
}

/**
 * Full Feed Algorithm settings sub-page matching Web Wave B (`#128`):
 * interest prompt, AI language, serendipity, unified Per-board AI summaries
 * (`Auto-digest`, `Post on open`, `Comments on open` + `"All in this space"` batch row,
 * strictly scoped per Space while preserving sibling Spaces' empty boards via `configuredSources`),
 * Morning briefing, Reset learned signals, and space-scoped board/topic/author weights.
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun FeedAlgorithmSection(
    vault: Vault,
    onOpenReader: (() -> Unit)? = null,
) {
    val model = LocalModel.current
    val scope = rememberCoroutineScope()
    val currentVaultId by rememberUpdatedState(vault.id)
    val currentAccountId by rememberUpdatedState(model.accountId)

    if (vault.isWithheld || model.viewOnly) {
        FormSection("Feed algorithm") {
            FormText(
                if (model.viewOnly) "Feed algorithm settings aren’t editable in view-only mode."
                else "This space is waiting for access.",
            )
        }
        return
    }

    var loading by remember(vault.id, model.accountId) { mutableStateOf(true) }
    var loadError by remember(vault.id, model.accountId) { mutableStateOf<String?>(null) }
    var profile by remember(vault.id, model.accountId) { mutableStateOf<FeedTasteProfile?>(null) }
    var confirmedProfile by remember(vault.id, model.accountId) { mutableStateOf<FeedTasteProfile?>(null) }
    var configuredSources by remember(vault.id, model.accountId) { mutableStateOf<List<ConfiguredFeedSource>>(emptyList()) }
    var enrichments by remember(vault.id, model.accountId) { mutableStateOf<List<dev.notesapp.core.FeedCardAi>>(emptyList()) }
    var usage by remember(vault.id, model.accountId) { mutableStateOf<FeedAiUsage?>(null) }
    var aiAvailable by remember(vault.id, model.accountId) { mutableStateOf(false) }
    var spaceFeeds by remember(vault.id, model.accountId) { mutableStateOf<List<SpaceFeedItem>>(emptyList()) }
    var saving by remember(vault.id, model.accountId) { mutableStateOf(false) }
    var resetting by remember(vault.id, model.accountId) { mutableStateOf(false) }
    var aiSavingKeys by remember(vault.id, model.accountId) { mutableStateOf<Set<String>>(emptySet()) }
    val weightMutex = remember(vault.id, model.accountId) { Mutex() }

    // Draft form fields owned by "Save algorithm preferences"
    var interestPrompt by remember(vault.id, model.accountId) { mutableStateOf("") }
    var aiLang by remember(vault.id, model.accountId) { mutableStateOf("") }
    var serendipity by remember(vault.id, model.accountId) { mutableFloatStateOf(0.15f) }
    var morningHour by remember(vault.id, model.accountId) { mutableStateOf<Int?>(null) }
    var morningPush by remember(vault.id, model.accountId) { mutableStateOf(false) }

    fun syncDrafts(p: FeedTasteProfile) {
        interestPrompt = p.interestPrompt
        aiLang = p.lang
        serendipity = p.serendipity.toFloat().coerceIn(0f, 0.5f)
        morningHour = p.morningBriefingHour
        morningPush = p.morningBriefingPush
    }

    suspend fun loadState(targetVaultId: String, targetAccountId: String) {
        loading = true
        loadError = null
        try {
            val res = model.api.fetchFeedDigestState(
                vaultId = targetVaultId,
                limit = 200,
                lang = FeedAutoSummarizeCache.canonicalDeviceLang(),
                privateSpaces = model.unlockedPrivateFeeds,
            )
            if (targetVaultId != currentVaultId || targetAccountId != currentAccountId) return
            val openEnrichments = res.enrichments.filter { it.vaultId.isBlank() || model.mayUseFeedAi(it.vaultId) }
            profile = res.profile
            confirmedProfile = res.profile
            configuredSources = res.configuredSources
            enrichments = openEnrichments
            usage = res.usage
            aiAvailable = res.aiAvailable
            syncDrafts(res.profile)
            FeedAutoSummarizeCache.updatePrefs(targetAccountId, res.profile)
            FeedAutoSummarizeCache.putCachedCardAiBatch(targetAccountId, openEnrichments)
            FeedInteractionsStore.updateProfile(targetAccountId, res.profile)
            FeedInteractionsStore.putCardAiBatch(targetAccountId, openEnrichments)
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            if (targetVaultId != currentVaultId || targetAccountId != currentAccountId) return
            loadError = PttFeeds.friendlyError(e, "Could not load algorithm preferences.")
        } finally {
            if (targetVaultId == currentVaultId && targetAccountId == currentAccountId) loading = false
        }
    }

    LaunchedEffect(vault.id, model.accountId) {
        loadState(vault.id, model.accountId)
    }

    // Load configured RSS/PTT feeds for this space so newly subscribed empty boards appear immediately.
    LaunchedEffect(vault.id, model.accountId, vault.isAdmin, vault.isEncrypted) {
        if (!vault.isAdmin || vault.isEncrypted) {
            spaceFeeds = emptyList()
            return@LaunchedEffect
        }
        val targetVaultId = vault.id
        val targetAccountId = model.accountId
        try {
            val loaded = model.api.listSpaceFeeds(targetVaultId)
            if (targetVaultId == currentVaultId && targetAccountId == currentAccountId) {
                spaceFeeds = loaded
            }
        } catch (e: CancellationException) {
            throw e
        } catch (_: Exception) {
            if (targetVaultId == currentVaultId && targetAccountId == currentAccountId) {
                spaceFeeds = emptyList()
            }
        }
    }

    // Strictly scoped to THIS Space for display (never leaks sibling spaces' boards).
    val spaceBoardKeys = remember(spaceFeeds, model.cardsVersion, configuredSources, vault) {
        collectEligibleBoardSourceKeys(
            model = model,
            currentVault = vault,
            spaceFeeds = spaceFeeds,
            profile = null,
            configuredSources = configuredSources,
            scopeToCurrentVaultOnly = true,
            requireOpenCloudAi = false,
        )
    }
    val spaceCommentBoardKeys = remember(spaceBoardKeys) {
        spaceBoardKeys.filter { FeedDigest.sourceKeySupportsComments(it) }
    }
    // Cross-space open Cloud-AI-eligible board keys (including empty boards from `configuredSources`) for safe wildcard expansion.
    val allUserBoardKeys = remember(spaceFeeds, model.vaults, model.cardsVersion, profile, configuredSources, vault) {
        collectEligibleBoardSourceKeys(
            model = model,
            currentVault = vault,
            spaceFeeds = spaceFeeds,
            profile = profile,
            configuredSources = configuredSources,
            scopeToCurrentVaultOnly = false,
            requireOpenCloudAi = true,
        )
    }
    val showAutomation = aiAvailable && model.mayUseFeedAi(vault.id)
    val batchBusy = "batch:digest" in aiSavingKeys || "batch:post" in aiSavingKeys || "batch:comments" in aiSavingKeys
    val anyAiToggleBusy = aiSavingKeys.isNotEmpty()

    fun toggleAutoSummary(target: String, targetKeys: List<String>, nextOn: Boolean, busyKey: String, toastLabel: String) {
        if (!showAutomation || model.viewOnly || saving || resetting || batchBusy || targetKeys.isEmpty() || busyKey in aiSavingKeys) return
        if (targetKeys.size > 1 && anyAiToggleBusy) return
        val targetVaultId = vault.id
        val targetAccountId = model.accountId
        aiSavingKeys = aiSavingKeys + busyKey
        scope.launch {
            try {
                weightMutex.withLock {
                    if (targetVaultId != currentVaultId || targetAccountId != currentAccountId || model.viewOnly) return@withLock
                    val freshVault = model.vault(targetVaultId) ?: vault
                    if (!model.mayUseFeedAi(freshVault.id)) return@withLock
                    val base = confirmedProfile ?: profile ?: FeedTasteProfile()
                    val freshKnown = collectEligibleBoardSourceKeys(
                        model = model,
                        currentVault = freshVault,
                        spaceFeeds = spaceFeeds,
                        profile = base,
                        configuredSources = configuredSources,
                        scopeToCurrentVaultOnly = false,
                        requireOpenCloudAi = true,
                    )
                    val knownKeys = (freshKnown + targetKeys).distinct().forAiKind(target)
                    val (patch, optimistic) = when (target) {
                        "digest" -> {
                            val (en, srcs) = if (targetKeys.size == 1) {
                                FeedDigest.togglePerBoardAutoSummarize(base.autoDigest, base.autoDigestSources, knownKeys, targetKeys[0], nextOn)
                            } else {
                                FeedDigest.toggleBatchAutoSummarize(base.autoDigest, base.autoDigestSources, knownKeys, targetKeys, nextOn)
                            }
                            FeedTasteProfilePatch(autoDigest = en, autoDigestSources = srcs) to
                                base.copy(autoDigest = en, autoDigestSources = srcs)
                        }
                        "post" -> {
                            val (en, srcs) = if (targetKeys.size == 1) {
                                FeedDigest.togglePerBoardAutoSummarize(base.autoSummarizePosts, base.autoSummarizePostSources, knownKeys, targetKeys[0], nextOn)
                            } else {
                                FeedDigest.toggleBatchAutoSummarize(base.autoSummarizePosts, base.autoSummarizePostSources, knownKeys, targetKeys, nextOn)
                            }
                            FeedTasteProfilePatch(autoSummarizePosts = en, autoSummarizePostSources = srcs) to
                                base.copy(autoSummarizePosts = en, autoSummarizePostSources = srcs)
                        }
                        else -> {
                            val (en, srcs) = if (targetKeys.size == 1) {
                                FeedDigest.togglePerBoardAutoSummarize(base.autoSummarizeComments, base.autoSummarizeSources, knownKeys, targetKeys[0], nextOn)
                            } else {
                                FeedDigest.toggleBatchAutoSummarize(base.autoSummarizeComments, base.autoSummarizeSources, knownKeys, targetKeys, nextOn)
                            }
                            FeedTasteProfilePatch(autoSummarizeComments = en, autoSummarizeSources = srcs) to
                                base.copy(autoSummarizeComments = en, autoSummarizeSources = srcs)
                        }
                    }
                    if (nextOn && noRoomForBoards(target, base, optimistic)) {
                        model.say(FeedDigest.NO_MORE_SOURCES)
                        return@withLock
                    }
                    profile = optimistic
                    try {
                        val res = model.api.saveFeedTasteProfile(patch)
                        if (targetVaultId != currentVaultId || targetAccountId != currentAccountId) return@withLock
                        profile = res.profile
                        confirmedProfile = res.profile
                        FeedAutoSummarizeCache.updatePrefs(targetAccountId, res.profile)
                        FeedInteractionsStore.updateProfile(targetAccountId, res.profile)
                        model.say(toastLabel)
                    } catch (e: CancellationException) {
                        throw e
                    } catch (e: Exception) {
                        if (targetVaultId == currentVaultId && targetAccountId == currentAccountId) {
                            profile = confirmedProfile ?: base
                            model.say(PttFeeds.friendlyError(e, "Could not save AI summary setting."))
                        }
                    }
                }
            } finally {
                if (targetVaultId == currentVaultId && targetAccountId == currentAccountId) {
                    aiSavingKeys = aiSavingKeys - busyKey
                }
            }
        }
    }

    fun savePreferences() {
        if (saving || resetting) return
        val targetVaultId = vault.id
        val targetAccountId = model.accountId
        saving = true
        val tz = TimeZone.getDefault()
        val patch = FeedTasteProfilePatch(
            lang = aiLang,
            interestPrompt = interestPrompt.trim(),
            serendipity = ((serendipity * 20f).roundToInt() / 20.0).coerceIn(0.0, 0.5),
            morningBriefingHourSet = showAutomation,
            morningBriefingHour = if (showAutomation) morningHour else null,
            tzOffsetMinutes = if (showAutomation) tz.getOffset(System.currentTimeMillis()) / 60_000 else null,
            timeZone = if (showAutomation) tz.id else null,
            morningBriefingPush = if (showAutomation) (morningHour != null && morningPush) else null,
        )
        scope.launch {
            try {
                weightMutex.withLock {
                    if (targetVaultId != currentVaultId || targetAccountId != currentAccountId) return@withLock
                    val res = model.api.saveFeedTasteProfile(patch)
                    if (targetVaultId != currentVaultId || targetAccountId != currentAccountId) return@withLock
                    profile = res.profile
                    confirmedProfile = res.profile
                    syncDrafts(res.profile)
                    FeedAutoSummarizeCache.updatePrefs(targetAccountId, res.profile)
                    FeedInteractionsStore.updateProfile(targetAccountId, res.profile)
                    model.say("Algorithm preferences saved")
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                if (targetVaultId == currentVaultId && targetAccountId == currentAccountId) {
                    model.say(PttFeeds.friendlyError(e, "Could not save preferences."))
                }
            } finally {
                if (targetVaultId == currentVaultId && targetAccountId == currentAccountId) saving = false
            }
        }
    }

    fun resetLearnedSignals() {
        if (saving || resetting) return
        val targetVaultId = vault.id
        val targetAccountId = model.accountId
        resetting = true
        scope.launch {
            try {
                weightMutex.withLock {
                    if (targetVaultId != currentVaultId || targetAccountId != currentAccountId) return@withLock
                    val res = model.api.saveFeedTasteProfile(FeedTasteProfilePatch(resetLearned = true))
                    if (targetVaultId != currentVaultId || targetAccountId != currentAccountId) return@withLock
                    profile = res.profile
                    confirmedProfile = res.profile
                    syncDrafts(res.profile)
                    FeedAutoSummarizeCache.updatePrefs(targetAccountId, res.profile)
                    FeedInteractionsStore.updateProfile(targetAccountId, res.profile)
                    FeedSignalCollector.reset(targetAccountId)
                    model.say("Learned signals reset")
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                if (targetVaultId == currentVaultId && targetAccountId == currentAccountId) {
                    model.say(PttFeeds.friendlyError(e, "Could not reset learned signals."))
                }
            } finally {
                if (targetVaultId == currentVaultId && targetAccountId == currentAccountId) resetting = false
            }
        }
    }

    fun cycleWeight(bucket: String, key: String) {
        if (saving || resetting) return
        val targetVaultId = vault.id
        val targetAccountId = model.accountId
        scope.launch {
            weightMutex.withLock {
                if (targetVaultId != currentVaultId || targetAccountId != currentAccountId) return@withLock
                val base = confirmedProfile ?: profile ?: return@withLock
                val currentMap = when (bucket) {
                    "sources" -> base.sourceWeights
                    "labels" -> base.labelWeights
                    else -> base.authorWeights
                }
                val curVal = currentMap[key] ?: 0.0
                val nextVal = when {
                    curVal == 0.0 -> 2.0
                    curVal > 0.0 -> -2.0
                    else -> 0.0
                }
                val nextMap = currentMap.toMutableMap()
                if (nextVal == 0.0) nextMap.remove(key) else nextMap[key] = nextVal

                val (patch, optimistic) = when (bucket) {
                    "sources" -> FeedTasteProfilePatch(sourceWeights = nextMap) to base.copy(sourceWeights = nextMap)
                    "labels" -> FeedTasteProfilePatch(labelWeights = nextMap) to base.copy(labelWeights = nextMap)
                    else -> FeedTasteProfilePatch(authorWeights = nextMap) to base.copy(authorWeights = nextMap)
                }
                profile = optimistic
                try {
                    val res = model.api.saveFeedTasteProfile(patch)
                    if (targetVaultId != currentVaultId || targetAccountId != currentAccountId) return@withLock
                    profile = res.profile
                    confirmedProfile = res.profile
                    FeedAutoSummarizeCache.updatePrefs(targetAccountId, res.profile)
                    FeedInteractionsStore.updateProfile(targetAccountId, res.profile)
                } catch (e: CancellationException) {
                    throw e
                } catch (e: Exception) {
                    if (targetVaultId == currentVaultId && targetAccountId == currentAccountId) {
                        profile = confirmedProfile ?: base
                        model.say(PttFeeds.friendlyError(e, "Could not update weight."))
                    }
                }
            }
        }
    }

    val feedCfg = vault.chat?.feed
    val modeLabel = if (feedCfg?.defaultMode == "latest") "Latest (chronological)" else "For You (adaptive)"
    val mutedCount = (feedCfg?.mutedKeywords?.size ?: 0) + (feedCfg?.mutedAuthors?.size ?: 0)

    FormSection("Space overview") {
        FormRow("Active feed mode", modeLabel)
        FormDivider()
        FormRow("Active soft-mutes", if (mutedCount == 0) "None" else "$mutedCount muted keywords & authors") {
            if (onOpenReader != null && vault.isAdmin && !vault.isEncrypted && vault.isFeedSpace) {
                TextButton(onClick = onOpenReader) { Text("Edit") }
            }
        }
        usage?.let { u ->
            FormDivider()
            FormRow("AI daily quota", "AI today: ${u.used}/${u.limit}")
        }
        profile?.readingBudget?.takeIf { it.emaDailyReads > 0.0 }?.let { b ->
            val pace = when {
                b.emaDailyReads < 8.0 -> "Light"
                b.emaDailyReads < 25.0 -> "Steady"
                else -> "Avid"
            }
            FormDivider()
            FormRow("Adaptive pace", "$pace reader · ~${b.emaDailyReads.roundToInt()} posts/day")
        }
    }

    if (loading) {
        FormSection("Feed algorithm") {
            FormText("Loading feed algorithm preferences…")
        }
        return
    }
    if (loadError != null) {
        FormSection("Feed algorithm") {
            Text(loadError!!, Modifier.padding(horizontal = 16.dp, vertical = 6.dp), color = Theme.alert, fontSize = 13.sp)
            FormButton("Retry") {
                val vid = vault.id
                val aid = model.accountId
                scope.launch { loadState(vid, aid) }
            }
        }
        return
    }

    val activeProfile = profile ?: return
    val spaceCloudAiAllowed = model.mayUseFeedAi(vault.id)
    val currentSpaceSummaryLang = SpaceFeedSettings.canonicalFeedLang(vault.chat?.feed?.summaryLang)
    var savingSpaceLang by remember(vault.id) { mutableStateOf(false) }
    val spacePlatforms = remember(vault.id, model.shown.live) {
        model.shown.live.asSequence()
            .filter { it.vaultId == vault.id }
            .mapNotNull { it.feed?.platform?.trim()?.lowercase()?.takeIf(String::isNotEmpty) }
            .distinct()
            .toList()
    }

    fun saveSpaceSummaryLang(nextLang: String) {
        if (!vault.isAdmin || savingSpaceLang) return
        val targetVaultId = vault.id
        val targetAccountId = model.accountId
        val normNext = SpaceFeedSettings.canonicalFeedLang(nextLang).takeIf { it.isNotEmpty() }
        savingSpaceLang = true
        scope.launch {
            try {
                val fresh = model.vault(targetVaultId) ?: vault
                val curChat = fresh.chat ?: VaultChatSettings()
                val curFeed = curChat.feed ?: SpaceFeedSettings(enabled = true)
                val nextChat = curChat.copy(feed = curFeed.copy(enabled = true, summaryLang = normNext)).normalized()
                VaultEncryption(model).save(fresh, VaultChanges(chat = nextChat))
                FeedInteractionsStore.invalidateSpaceSummaryLang(targetAccountId, targetVaultId, normNext)
                if (targetVaultId == currentVaultId && targetAccountId == currentAccountId) {
                    model.say("Space AI summary language updated")
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                if (targetVaultId == currentVaultId && targetAccountId == currentAccountId) {
                    model.say(PttFeeds.friendlyError(e, "Could not update space summary language."))
                }
            } finally {
                if (targetVaultId == currentVaultId && targetAccountId == currentAccountId) savingSpaceLang = false
            }
        }
    }

    FormSection("Personalization") {
        FormText("What do you want to read? (plain-English interest prompt)")
        FormField(
            value = interestPrompt,
            set = { interestPrompt = it.take(800) },
            placeholder = "Describe topics or styles you want prioritized (e.g. More engineering; less gossip)…",
        )
        if (aiAvailable && spaceCloudAiAllowed) {
            FormDivider()
            val inheritedResolved = FeedDigest.resolveFeedSpaceDefaultLang(
                spaceSummaryLang = "",
                profileLang = activeProfile.lang,
                deviceLang = FeedAutoSummarizeCache.canonicalDeviceLang(),
                platforms = spacePlatforms,
            )
            val inheritedResolvedLabel = SpaceFeedSettings.feedLanguageLabel(inheritedResolved).ifBlank { inheritedResolved }
            val inheritOptionLabel = if (activeProfile.lang.isNotBlank()) {
                "Account default ($inheritedResolvedLabel)"
            } else {
                "Auto ($inheritedResolvedLabel)"
            }
            val currentSpaceLangLabel = when {
                currentSpaceSummaryLang.isEmpty() -> inheritOptionLabel
                currentSpaceSummaryLang == SpaceFeedSettings.FEED_SUMMARY_LANG_AUTO -> "Match each post's language"
                else -> SpaceFeedSettings.feedLanguageLabel(currentSpaceSummaryLang).ifBlank { currentSpaceSummaryLang }
            }
            if (vault.isAdmin) {
                val customSpaceCode = currentSpaceSummaryLang.takeIf { code ->
                    code.isNotEmpty() &&
                        code != SpaceFeedSettings.FEED_SUMMARY_LANG_AUTO &&
                        SpaceFeedSettings.FEED_AI_SUMMARY_LANGUAGES.none { it.first.equals(code, ignoreCase = true) }
                }
                ChoiceRow(
                    label = "AI summary language (this space)",
                    value = if (savingSpaceLang) "Saving…" else currentSpaceLangLabel,
                ) { close ->
                    MenuCheck(inheritOptionLabel, currentSpaceSummaryLang.isEmpty()) {
                        close()
                        saveSpaceSummaryLang("")
                    }
                    MenuCheck("Match each post's language", currentSpaceSummaryLang == SpaceFeedSettings.FEED_SUMMARY_LANG_AUTO) {
                        close()
                        saveSpaceSummaryLang(SpaceFeedSettings.FEED_SUMMARY_LANG_AUTO)
                    }
                    if (customSpaceCode != null) {
                        MenuCheck(customSpaceCode, true) { close() }
                    }
                    for ((code, lbl) in SpaceFeedSettings.FEED_AI_SUMMARY_LANGUAGES) {
                        MenuCheck(lbl, currentSpaceSummaryLang.equals(code, ignoreCase = true)) {
                            close()
                            saveSpaceSummaryLang(code)
                        }
                    }
                }
            } else {
                FormRow("AI summary language (this space)", currentSpaceLangLabel)
                FormText("Only space admins can change this space's AI summary language.")
            }
        }
        FormDivider()
        val langLabel = if (aiLang.isBlank()) "Auto"
        else FEED_AI_LANGUAGES.firstOrNull { it.first.equals(aiLang, ignoreCase = true) }?.second ?: aiLang
        ChoiceRow("Default AI summary language (all Feed Spaces)", langLabel) { close ->
            for ((code, lbl) in FEED_AI_LANGUAGES) {
                MenuCheck(lbl, aiLang.equals(code, ignoreCase = true)) {
                    aiLang = code
                    close()
                }
            }
        }
        FormDivider()
        Column(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 8.dp)) {
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                Text("Serendipity / Exploration", fontSize = 14.sp, color = Theme.text)
                Text("${(serendipity * 100f).roundToInt()}%", fontSize = 13.sp, color = Theme.muted)
            }
            Slider(
                value = serendipity,
                onValueChange = { serendipity = it },
                valueRange = 0f..0.5f,
                steps = 9,
            )
        }
    }

    if (showAutomation) {
        FormSection(
            "Per-board AI summaries",
            "On-open post and comment summaries reuse shared cache at 0 AI quota whenever available.",
        ) {
            if (spaceBoardKeys.isEmpty()) {
                FormText("Connect a feed or sync posts in this space to configure per-board AI summaries.")
            } else {
                if (spaceBoardKeys.size >= 2) {
                    val allDigestOn = spaceBoardKeys.all {
                        FeedDigest.isSourceAutoSummarizeEnabled(activeProfile.autoDigest, activeProfile.autoDigestSources, it)
                    }
                    val allPostOn = spaceBoardKeys.all {
                        FeedDigest.isSourceAutoSummarizeEnabled(activeProfile.autoSummarizePosts, activeProfile.autoSummarizePostSources, it)
                    }
                    val allCommentsOn = spaceCommentBoardKeys.isNotEmpty() && spaceCommentBoardKeys.all {
                        FeedDigest.isSourceAutoSummarizeEnabled(activeProfile.autoSummarizeComments, activeProfile.autoSummarizeSources, it)
                    }
                    val batchLabel = "All in this space (${spaceBoardKeys.size})"
                    Column(
                        Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 8.dp),
                        verticalArrangement = Arrangement.spacedBy(5.dp),
                    ) {
                        Text(batchLabel, fontSize = 13.5.sp, fontWeight = FontWeight.SemiBold, color = Theme.text)
                        PerBoardAiRow(
                            boardLabel = batchLabel,
                            digestOn = allDigestOn,
                            digestBusy = saving || resetting || anyAiToggleBusy,
                            onToggleDigest = {
                                toggleAutoSummary(
                                    target = "digest",
                                    targetKeys = spaceBoardKeys,
                                    nextOn = !allDigestOn,
                                    busyKey = "batch:digest",
                                    toastLabel = if (!allDigestOn) "Auto-digest on for all boards in this space" else "Auto-digest off for this space",
                                )
                            },
                            postOn = allPostOn,
                            postBusy = saving || resetting || anyAiToggleBusy,
                            onTogglePost = {
                                toggleAutoSummary(
                                    target = "post",
                                    targetKeys = spaceBoardKeys,
                                    nextOn = !allPostOn,
                                    busyKey = "batch:post",
                                    toastLabel = if (!allPostOn) "Auto post summary on for all boards in this space" else "Auto post summary off for this space",
                                )
                            },
                            supportsComments = spaceCommentBoardKeys.isNotEmpty(),
                            commentsOn = allCommentsOn,
                            commentsBusy = saving || resetting || anyAiToggleBusy,
                            onToggleComments = {
                                toggleAutoSummary(
                                    target = "comments",
                                    targetKeys = spaceCommentBoardKeys,
                                    nextOn = !allCommentsOn,
                                    busyKey = "batch:comments",
                                    toastLabel = if (!allCommentsOn) "Auto comments summary on for this space" else "Auto comments summary off for this space",
                                )
                            },
                        )
                    }
                    FormDivider()
                }
                spaceBoardKeys.forEachIndexed { idx, key ->
                    if (idx > 0) FormDivider()
                    val boardLabel = FeedDigest.formatSourceKeyLabel(key).ifBlank { key }
                    val digestOn = FeedDigest.isSourceAutoSummarizeEnabled(activeProfile.autoDigest, activeProfile.autoDigestSources, key)
                    val postOn = FeedDigest.isSourceAutoSummarizeEnabled(activeProfile.autoSummarizePosts, activeProfile.autoSummarizePostSources, key)
                    val supportsComments = FeedDigest.sourceKeySupportsComments(key)
                    val commentsOn = supportsComments && FeedDigest.isSourceAutoSummarizeEnabled(activeProfile.autoSummarizeComments, activeProfile.autoSummarizeSources, key)
                    Column(
                        Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 8.dp),
                        verticalArrangement = Arrangement.spacedBy(5.dp),
                    ) {
                        Text(boardLabel, fontSize = 14.sp, fontWeight = FontWeight.Medium, color = Theme.text)
                        PerBoardAiRow(
                            boardLabel = boardLabel,
                            digestOn = digestOn,
                            digestBusy = saving || resetting || batchBusy || "$key:digest" in aiSavingKeys,
                            onToggleDigest = {
                                toggleAutoSummary(
                                    target = "digest",
                                    targetKeys = listOf(key),
                                    nextOn = !digestOn,
                                    busyKey = "$key:digest",
                                    toastLabel = if (!digestOn) "Auto-digest on for $boardLabel" else "Auto-digest off for $boardLabel",
                                )
                            },
                            postOn = postOn,
                            postBusy = saving || resetting || batchBusy || "$key:post" in aiSavingKeys,
                            onTogglePost = {
                                toggleAutoSummary(
                                    target = "post",
                                    targetKeys = listOf(key),
                                    nextOn = !postOn,
                                    busyKey = "$key:post",
                                    toastLabel = if (!postOn) "Auto post summary on for $boardLabel" else "Auto post summary off for $boardLabel",
                                )
                            },
                            supportsComments = supportsComments,
                            commentsOn = commentsOn,
                            commentsBusy = saving || resetting || batchBusy || "$key:comments" in aiSavingKeys,
                            onToggleComments = {
                                toggleAutoSummary(
                                    target = "comments",
                                    targetKeys = listOf(key),
                                    nextOn = !commentsOn,
                                    busyKey = "$key:comments",
                                    toastLabel = if (!commentsOn) "Auto comments summary on for $boardLabel" else "Auto comments summary off for $boardLabel",
                                )
                            },
                        )
                    }
                }
            }
        }
        FormSection("Scheduled Morning Briefing (local time)") {
            ChoiceRow("Morning Briefing time", formatBriefingHour(morningHour)) { close ->
                MenuCheck("Off", morningHour == null) { morningHour = null; close() }
                for (h in 0..23) {
                    MenuCheck(formatBriefingHour(h), morningHour == h) { morningHour = h; close() }
                }
            }
            if (morningHour != null) {
                FormDivider()
                SwitchRow("Send push notification when ready", morningPush) { morningPush = it }
            }
        }
    } else if (vault.isEncrypted) {
        FormSection("Per-board AI summaries") {
            FormText("AI summaries aren’t available in encrypted spaces.")
        }
    } else if (!vault.allowsCloudTranslate) {
        FormSection("Per-board AI summaries") {
            FormText("Enable Cloud AI in Privacy & AI to turn on automatic post & comment summaries.")
        }
    } else {
        FormSection("Per-board AI summaries") {
            FormText("Cloud AI summaries are currently unavailable on this server.")
        }
    }

    FormSection("Save") {
        FormButton(if (saving) "Saving…" else "Save algorithm preferences", enabled = !saving && !resetting) {
            savePreferences()
        }
        FormDivider()
        FormButton(
            if (resetting) "Resetting…" else "Reset learned signals",
            enabled = !saving && !resetting,
            color = Theme.alert,
        ) {
            resetLearnedSignals()
        }
    }

    // Strictly scope displayed Boards, Topic labels, and Authors weights to THIS Space (never scanning E2EE/withheld spaces).
    val interactRev = FeedInteractionsStore.version
    val (spaceBoardSet, spaceLabelSet, spaceAuthorSet) = remember(
        vault.id,
        vault.isEncrypted,
        vault.isWithheld,
        model.accountId,
        spaceBoardKeys,
        model.cardsVersion,
        enrichments,
        interactRev,
    ) {
        if (vault.isEncrypted || vault.isWithheld) return@remember Triple(emptySet<String>(), emptySet<String>(), emptySet<String>())
        val boards = spaceBoardKeys.toHashSet()
        val labels = HashSet<String>()
        val authors = HashSet<String>()
        val aiMap = HashMap(FeedInteractionsStore.cardAiSnapshot(model.accountId))
        for (e in enrichments) {
            if (e.cardId.isNotBlank()) aiMap[e.cardId] = e
        }
        for (c in model.index.live) {
            if (c.vaultId != vault.id || c.deleted || c.archived || c.template) continue
            val f = c.feed ?: continue
            val sk = FeedDigest.feedSourceKey(f)
            if (sk.isNotEmpty()) boards.add(sk)
            val ak = FeedDigest.feedAuthorKey(f.author ?: f.source)
            if (ak.isNotEmpty()) authors.add(ak)
            val sigs = FeedDigest.effectiveFeedCardSignals(c, aiMap[c.id])
            for (lbl in sigs.labels) {
                val lk = FeedDigest.feedLabelKey(lbl)
                if (lk.isNotEmpty()) labels.add(lk)
            }
        }
        Triple(boards, labels, authors)
    }

    val sourceLearned = remember(activeProfile.sourceStats, spaceBoardSet) {
        buildMap<String, Double> {
            for ((k, st) in activeProfile.sourceStats) {
                if (k !in spaceBoardSet) continue
                val total = st.a + st.b
                if (total > 0.0) put(k, (st.a / total - 0.5) * 4.0)
            }
        }
    }
    AlgorithmWeightSection(
        title = "Boards & sources",
        prefix = "",
        explicit = activeProfile.sourceWeights.filterKeys { it in spaceBoardSet },
        learned = sourceLearned,
        enabled = !saving && !resetting,
        onCycle = { cycleWeight("sources", it) },
    )
    AlgorithmWeightSection(
        title = "Topic labels",
        prefix = "#",
        explicit = activeProfile.labelWeights.filterKeys { it in spaceLabelSet },
        learned = activeProfile.learnedLabels.filterKeys { it in spaceLabelSet },
        enabled = !saving && !resetting,
        onCycle = { cycleWeight("labels", it) },
    )
    AlgorithmWeightSection(
        title = "Authors & sources",
        prefix = "@",
        explicit = activeProfile.authorWeights.filterKeys { it in spaceAuthorSet },
        learned = activeProfile.learnedAuthors.filterKeys { it in spaceAuthorSet },
        enabled = !saving && !resetting,
        onCycle = { cycleWeight("authors", it) },
    )
}

/**
 * Collects canonical board/source keys across privacy- and Cloud-AI-eligible spaces, matching Web's
 * Wave B (`#128`) board-scope logic:
 * - Excludes encrypted, withheld, and Cloud-AI-disabled spaces
 * - Includes PIN and hidden ones, locked too: turning a board off from "all" has to keep theirs on. Only
 *   [scopeToCurrentVaultOnly] lists are ever shown
 * - Uses server `configuredSources` (`GET /api/feeds/digest`) so empty boards in sibling Spaces are preserved
 *   when expanding `"All boards"` (`[]`) on toggle OFF, without leaking them into THIS Space's display list
 * - Skips the generic Dcard push-bridge placeholder (`kind == "push" && platform == "dcard"`) so
 *   bare `"dcard"` doesn't override per-board `dcard:<forum>` toggles
 */
private fun collectEligibleBoardSourceKeys(
    model: AppModel,
    currentVault: Vault,
    spaceFeeds: List<SpaceFeedItem>,
    profile: FeedTasteProfile?,
    configuredSources: List<ConfiguredFeedSource> = emptyList(),
    scopeToCurrentVaultOnly: Boolean,
    requireOpenCloudAi: Boolean = true,
): List<String> {
    val set = LinkedHashSet<String>()
    val allowedVaultIds = HashSet<String>()
    val vaultById = model.vaults.associateBy { it.id }
    val relevantVaults = if (scopeToCurrentVaultOnly) listOf(currentVault) else model.vaults
    for (v in relevantVaults) {
        if (requireOpenCloudAi) {
            if (!v.allowsFeedAi) continue
        } else {
            if (v.isEncrypted || v.isWithheld) continue
            if (v.id != currentVault.id && !v.allowsFeedAi) continue
        }
        allowedVaultIds.add(v.id)
        for (alias in v.chat?.feed?.dcardBoards.orEmpty()) {
            DcardParser.normalizeDcardForumAlias(alias)?.let { set.add("dcard:$it") }
        }
    }
    if (currentVault.id in allowedVaultIds) {
        val hasCurrentDcardBoards = !currentVault.chat?.feed?.dcardBoards.isNullOrEmpty()
        for (f in spaceFeeds) {
            if (hasCurrentDcardBoards && f.kind == "push" && f.platform.equals("dcard", ignoreCase = true)) continue
            val k = FeedDigest.spaceFeedSourceKey(f)
            if (k.isNotEmpty()) set.add(k)
        }
    }
    for (cfg in configuredSources) {
        if (cfg.vaultId !in allowedVaultIds) continue
        val norm = FeedDigest.normalizeSourceKey(cfg.key)
        if (norm.isEmpty()) continue
        if (norm == "dcard" && !vaultById[cfg.vaultId]?.chat?.feed?.dcardBoards.isNullOrEmpty()) continue
        set.add(norm)
    }
    for (c in model.index.live) {
        if (c.type == dev.notesapp.core.CardType.tag || c.deleted || c.archived || c.template) continue
        if (c.vaultId !in allowedVaultIds) continue
        val f = c.feed ?: continue
        val k = FeedDigest.feedSourceKey(f)
        if (k.isNotEmpty()) set.add(k)
    }
    if (!scopeToCurrentVaultOnly) {
        profile?.let { p ->
            set.addAll(p.sourceWeights.keys)
            set.addAll(p.sourceStats.keys)
            set.addAll(p.autoDigestSources)
            set.addAll(p.autoSummarizePostSources)
            set.addAll(p.autoSummarizeSources)
        }
    }
    return set.toList().sorted()
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun PerBoardAiRow(
    boardLabel: String,
    digestOn: Boolean,
    digestBusy: Boolean,
    onToggleDigest: () -> Unit,
    postOn: Boolean,
    postBusy: Boolean,
    onTogglePost: () -> Unit,
    supportsComments: Boolean,
    commentsOn: Boolean,
    commentsBusy: Boolean,
    onToggleComments: () -> Unit,
) {
    FlowRow(
        horizontalArrangement = Arrangement.spacedBy(6.dp),
        verticalArrangement = Arrangement.spacedBy(5.dp),
        itemVerticalAlignment = Alignment.CenterVertically,
    ) {
        FeedAiTogglePill(
            label = "Auto-digest",
            active = digestOn,
            busy = digestBusy,
            contentDesc = "Auto-digest for $boardLabel",
            onClick = onToggleDigest,
        )
        FeedAiTogglePill(
            label = "Post on open",
            active = postOn,
            busy = postBusy,
            contentDesc = "Auto-summarize post on open for $boardLabel",
            onClick = onTogglePost,
        )
        if (supportsComments) {
            FeedAiTogglePill(
                label = "Comments on open",
                active = commentsOn,
                busy = commentsBusy,
                contentDesc = "Auto-summarize comments on open for $boardLabel",
                onClick = onToggleComments,
            )
        }
    }
}

@Composable
private fun FeedAiTogglePill(
    label: String,
    active: Boolean,
    busy: Boolean,
    contentDesc: String,
    onClick: () -> Unit,
) {
    Text(
        text = label,
        fontSize = 11.5.sp,
        fontWeight = if (active) FontWeight.SemiBold else FontWeight.Medium,
        color = when {
            busy -> Theme.muted
            active -> Theme.accent
            else -> Theme.text
        },
        modifier = Modifier
            .semantics { contentDescription = contentDesc }
            .clip(RoundedCornerShape(999.dp))
            .background(if (active) Theme.accentSoft else Theme.sunken)
            .border(1.dp, if (active) Theme.accent else Theme.line, RoundedCornerShape(999.dp))
            .clickable(enabled = !busy, onClick = onClick)
            .padding(horizontal = 9.dp, vertical = 4.dp),
    )
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun AlgorithmWeightSection(
    title: String,
    prefix: String,
    explicit: Map<String, Double>,
    learned: Map<String, Double>,
    enabled: Boolean = true,
    onCycle: (String) -> Unit,
) {
    val keys = remember(explicit, learned) {
        (explicit.keys + learned.keys).sortedWith(
            compareByDescending<String> { abs(explicit[it] ?: 0.0) + abs(learned[it] ?: 0.0) }.thenBy { it },
        )
    }
    if (keys.isEmpty()) return
    FormSection(title, "Tap a chip to cycle Normal → Boost (+2) → Less (-2) → Normal.") {
        FlowRow(
            Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 8.dp),
            horizontalArrangement = Arrangement.spacedBy(6.dp),
            verticalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            for (key in keys.take(24)) {
                val exp = explicit[key] ?: 0.0
                val lrn = learned[key] ?: 0.0
                val badge = when {
                    exp > 0.0 -> "+${exp.roundToInt()}"
                    exp < 0.0 -> "${exp.roundToInt()}"
                    abs(lrn) >= 0.05 -> String.format(java.util.Locale.US, "auto %+.1f", lrn)
                    else -> "0"
                }
                val display = if (prefix.isEmpty()) FeedDigest.formatSourceKeyLabel(key).ifBlank { key } else "$prefix$key"
                val fg = when {
                    exp > 0.0 -> Theme.accent
                    exp < 0.0 -> Theme.alert
                    else -> Theme.text
                }
                val bg = when {
                    exp > 0.0 -> Theme.accentSoft
                    exp < 0.0 -> Theme.alert.copy(alpha = 0.12f)
                    else -> Theme.sunken
                }
                Row(
                    Modifier
                        .clip(RoundedCornerShape(999.dp))
                        .background(bg)
                        .border(1.dp, if (exp != 0.0) fg.copy(alpha = 0.4f) else Theme.line, RoundedCornerShape(999.dp))
                        .clickable(enabled = enabled) { onCycle(key) }
                        .padding(horizontal = 9.dp, vertical = 4.dp),
                    horizontalArrangement = Arrangement.spacedBy(4.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Text(display, fontSize = 12.sp, fontWeight = if (exp != 0.0) FontWeight.SemiBold else FontWeight.Normal, color = Theme.text)
                    Text(badge, fontSize = 11.sp, color = fg)
                }
            }
        }
    }
}

@Composable
private fun RemovableMuteChip(label: String, onRemove: () -> Unit) {
    Row(
        Modifier
            .clip(RoundedCornerShape(999.dp))
            .background(Theme.sunken)
            .border(1.dp, Theme.line, RoundedCornerShape(999.dp))
            .clickable(onClick = onRemove)
            .padding(horizontal = 9.dp, vertical = 4.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        Text(label, fontSize = 12.5.sp, color = Theme.text)
        Icon(Icons.Outlined.Close, "Remove $label", Modifier.size(13.dp), tint = Theme.muted)
    }
}

@Composable
internal fun FeedSmallChip(label: String, active: Boolean, onClick: () -> Unit) {
    Text(
        text = label,
        fontSize = 12.sp,
        fontWeight = if (active) FontWeight.SemiBold else FontWeight.Normal,
        color = if (active) Theme.text else Theme.muted,
        modifier = Modifier
            .clip(RoundedCornerShape(999.dp))
            .background(if (active) Theme.accentSoft else Theme.sunken)
            .border(1.dp, if (active) Theme.accent else Theme.line, RoundedCornerShape(999.dp))
            .clickable(onClick = onClick)
            .padding(horizontal = 9.dp, vertical = 4.dp),
    )
}
