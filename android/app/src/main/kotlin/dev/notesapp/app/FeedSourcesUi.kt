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
import androidx.compose.foundation.selection.selectable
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
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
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
    15 to "Every 15 min",
    30 to "Every 30 min",
    60 to "Every hour",
    360 to "Every 6 hours",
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
    DCARD("Dcard"),
    ADVANCED("Advanced / Import"),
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
)

/**
 * Sources & sync (`spec/ui/feed-settings.md`): where a Feed Space's posts come from, Dcard's boards, fetching or clearing
 * its posts, and the fetch log.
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

    /** Says what names a board or a feed, unless the space was locked since: this outlives the sheet. */
    fun sayUnlessLocked(words: String) {
        if (vault.id !in model.lockedVaults) model.say(words)
    }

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

    // Dcard form
    val savedDcardBoards = (model.vault(vault.id) ?: vault).chat?.feed?.dcardBoards.orEmpty()
    var dcardPicked by remember(vault.id) { mutableStateOf(savedDcardBoards) }
    var dcardTyped by remember(vault.id) { mutableStateOf("") }
    var dcardRsshub by remember(vault.id) { mutableStateOf("") }
    var dcardTitle by remember(vault.id) { mutableStateOf("") }
    var dcardInterval by remember(vault.id) { mutableIntStateOf(30) }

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
        model.accountScope.launch {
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
                            sayUnlessLocked(if (wasSensitive) "Unmarked $label as sensitive" else "Marked $label as sensitive")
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

        model.accountScope.launch {
            try {
                aiSaveMutex.withLock {
                    if (targetVaultId != currentVaultId || targetAccountId != currentAccountId) return@withLock
                    val base = confirmedAiProfile ?: aiProfile ?: FeedTasteProfile()
                    val freshVault = model.vault(targetVaultId) ?: vault
                    if (!model.mayUseFeedAi(freshVault.id)) return@withLock
                    val knownKeys = allBoardSourceKeys(model, freshVault, feeds, configuredSources, base).forAiKind(target)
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
                        sayUnlessLocked(if (nextOn) "Auto $kindLabel on for $label" else "Auto $kindLabel off for $label")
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
        if (DcardParser.isDirectDcardHost(raw)) {
            formError = "Dcard doesn’t let the server read its pages. Use the Dcard tab instead."
            return
        }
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
        model.accountScope.launch {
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
                sayUnlessLocked(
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
        model.accountScope.launch {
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
                sayUnlessLocked(if (count > 0) "Added ${res.feed.title} · imported $count posts" else "Added ${res.feed.title}")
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

    fun submitDcard() {
        if (submitting) return
        val (boards, invalid) = DcardParser.boardChoice(dcardPicked, dcardTyped)
        val rsshub = dcardRsshub.trim()
        val rsshubUrl = if (rsshub.isEmpty()) null else PttFeeds.normalizeFeedUrl(rsshub, "rss")
        formError = when {
            invalid != null -> notADcardBoard(invalid)
            boards.size > DcardParser.MAX_BOARDS -> TOO_MANY_DCARD_BOARDS
            DcardParser.isDirectDcardHost(rsshub) -> "Dcard doesn’t let the server read its pages. Leave this empty for a bridge, or enter your own RSSHub’s address."
            rsshub.isNotEmpty() && rsshubUrl == null -> "Enter a valid public http(s) RSSHub URL."
            else -> null
        }
        if (formError != null) return
        val targetVaultId = vault.id
        val follow = boards.ifEmpty { savedDcardBoards }.ifEmpty { listOf("trending", "tech_job", "stock") }
        val rsshubBoard = rsshubUrl?.let { DcardParser.parseDcardRssHubForum(it, null) }
        val title = dcardTitle.trim().ifEmpty {
            val only = rsshubBoard ?: boards.singleOrNull()
            when {
                only != null -> "Dcard ${DcardParser.forumDisplayName(only, null)}"
                rsshubUrl == null -> "Dcard Browser Bridge"
                else -> "Dcard RSSHub"
            }
        }
        submitting = true
        scope.launch {
            try {
                val res = if (rsshubUrl == null) model.api.createPushBridge(targetVaultId, "dcard", title)
                else model.api.createRssFeed(targetVaultId, url = rsshubUrl, platform = "dcard", title = title, intervalMinutes = dcardInterval)
                if (rsshubUrl == null) saveDcard(model, targetVaultId) { it.copy(dcardBoards = follow) }
                if (targetVaultId != currentVaultId) return@launch
                feeds = listOf(res.feed) + feeds
                dcardTyped = ""
                dcardRsshub = ""
                dcardTitle = ""
                adding = false
                val token = res.token
                val pushUrl = res.pushUrl
                val count = res.imported ?: 0
                if (count > 0) model.sync?.sync()
                if (!token.isNullOrBlank() && !pushUrl.isNullOrBlank()) {
                    revealedSecret = RevealedBridgeSecret(res.feed.title, token, pushUrl)
                    model.say("Push bridge created — copy your token now")
                } else {
                    model.say(if (count > 0) "Added ${res.feed.title} · imported $count posts" else "Added ${res.feed.title}")
                }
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
                model.say("Push bridge created — copy your token now")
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
        model.accountScope.launch {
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
        model.accountScope.launch {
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
                    model.accountScope.launch {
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
                }) { Text("Confirm remove", color = Theme.alert) }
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
                }) { Text("Replace old token", color = Theme.alert) }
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

    // A new bridge's token, shown once
    revealedSecret?.let { sec ->
        FormSection("${sec.title} — save this token now (shown once)", "Put both in your browser extension or bridge script.") {
            Text(sec.token, Modifier.padding(horizontal = 16.dp, vertical = 10.dp), fontSize = 12.sp, fontFamily = Theme.mono, color = Theme.text)
            FormDivider()
            Text(sec.pushUrl, Modifier.padding(horizontal = 16.dp, vertical = 10.dp), fontSize = 12.sp, fontFamily = Theme.mono, color = Theme.muted)
            FlowRow(Modifier.padding(horizontal = 8.dp), horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                TextButton(onClick = { copyText("Token", sec.token) }) { Text("Copy token") }
                TextButton(onClick = { copyText("Push URL", sec.pushUrl) }) { Text("Copy URL") }
                TextButton(onClick = { revealedSecret = null }) { Text("Done") }
            }
        }
    }

    // A board's pills: Mark sensitive, then what AI does there
    @Composable
    fun BoardPills(sourceKey: String, boardLabel: String, siblings: List<String>, enabled: Boolean = true) {
        val sensitive = SpaceFeedSettings.isFeedSourceKeySensitive(sourceKey, (model.vault(vault.id) ?: vault).chat?.feed)
        FlowRow(
            horizontalArrangement = Arrangement.spacedBy(6.dp),
            verticalArrangement = Arrangement.spacedBy(5.dp),
            itemVerticalAlignment = Alignment.CenterVertically,
        ) {
            FeedAiTogglePill(
                label = if (sensitive) "Sensitive" else "Mark sensitive",
                active = sensitive,
                busy = !enabled || sourceKey in sensitiveSavingKeys,
                contentDesc = "Toggle sensitive for $boardLabel",
                tint = Theme.alert,
                onClick = { toggleSensitiveBoard(sourceKey, boardLabel, siblings) },
            )
            val profile = aiProfile?.takeIf { cloudAiEnabled && aiAvailable } ?: return@FlowRow
            val digestOn = FeedDigest.isSourceAutoSummarizeEnabled(profile.autoDigest, profile.autoDigestSources, sourceKey)
            val postOn = FeedDigest.isSourceAutoSummarizeEnabled(profile.autoSummarizePosts, profile.autoSummarizePostSources, sourceKey)
            val commentsOn = FeedDigest.isSourceAutoSummarizeEnabled(profile.autoSummarizeComments, profile.autoSummarizeSources, sourceKey)
            PerBoardAiPills(
                boardLabel = boardLabel,
                digestOn = digestOn,
                digestBusy = "$sourceKey:digest" in aiSavingKeys,
                onToggleDigest = { toggleBoardAiSummary(sourceKey, boardLabel, "digest", !digestOn) },
                postOn = postOn,
                postBusy = "$sourceKey:post" in aiSavingKeys,
                onTogglePost = { toggleBoardAiSummary(sourceKey, boardLabel, "post", !postOn) },
                supportsComments = FeedDigest.sourceKeySupportsComments(sourceKey),
                commentsOn = commentsOn,
                commentsBusy = "$sourceKey:comments" in aiSavingKeys,
                onToggleComments = { toggleBoardAiSummary(sourceKey, boardLabel, "comments", !commentsOn) },
            )
        }
    }

    // Connected feeds list + add form
    FormSection(
        title = "Feed sources (${feeds.size}/$MAX_FEEDS_PER_SPACE)",
        footer = when {
            !cloudAiEnabled -> "Enable Cloud AI in Privacy & AI to turn on per-board auto-digest and on-open summaries."
            aiAvailable && aiProfile != null && feeds.isNotEmpty() ->
                "Auto-digest runs in the background (pauses at 20 calls left) · Post on open (120+ chars) · Comments on open (5+ comments) · Shared cache uses 0 quota."
            else -> null
        },
    ) {
        if (loading) {
            FormText("Loading feeds…")
        } else if (loadError != null) {
            Text(loadError!!, Modifier.padding(horizontal = 16.dp, vertical = 6.dp), color = Theme.alert, fontSize = 13.sp)
            FormButton("Retry") {
                val targetVaultId = vault.id
                scope.launch { loadFeeds(targetVaultId) }
            }
        } else if (feeds.isEmpty() && !adding) {
            FormRow("None connected", "Follow RSS feeds, blogs, or boards in this space.") {
                TextButton(onClick = { adding = true; formError = null }) { Text("+ Add feed source") }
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
                            fontSize = 11.sp, lineHeight = 15.sp,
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
                                fontSize = 10.5.sp, lineHeight = 14.sp,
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
                    val dcardBoards = if (feed.kind == "push" && feed.platform.equals("dcard", ignoreCase = true)) savedDcardBoards else emptyList()
                    val follows = if (isPtt) FeedDisplay.pttFilterSummary(feed.url)
                    else dcardBoards.takeIf { it.isNotEmpty() }?.joinToString(", ", prefix = "Boards: ") { DcardParser.forumDisplayName(it, null) ?: it }.orEmpty()
                    if (follows.isNotEmpty()) Text(follows, fontSize = 12.sp, color = Theme.accent)
                    feed.url?.takeIf { it.isNotBlank() }?.let {
                        Text(it, fontSize = 11.sp, color = Theme.muted, maxLines = 1, overflow = TextOverflow.MiddleEllipsis)
                    }
                    val kind = if (feed.kind == "push") "Push bridge" else "Every ${feed.intervalMinutes}m"
                    Text("$kind · ${FeedDisplay.syncedAgo(feed.lastPolledAt)} · ${feed.lastItemCount} imported", fontSize = 12.sp, color = Theme.muted)
                    feed.lastError?.takeIf { it.isNotBlank() }?.let {
                        Text(it, fontSize = 12.sp, color = Theme.alert)
                    }
                    val sourceKey = remember(feed.id, feed.kind, feed.platform, feed.title, feed.url) {
                        FeedDigest.spaceFeedSourceKey(feed)
                    }
                    val liveVault = model.vault(vault.id) ?: vault
                    // Once Dcard's boards are chosen, each has its own pills below.
                    val hasPills = sourceKey.isNotEmpty() && dcardBoards.isEmpty()
                    val isSensitive = hasPills && SpaceFeedSettings.isFeedSourceKeySensitive(sourceKey, liveVault.chat?.feed)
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
                    if (isSensitive) {
                        Text(
                            "Sensitive",
                            fontSize = 10.5.sp, lineHeight = 14.sp,
                            fontWeight = FontWeight.SemiBold,
                            color = Theme.alert,
                            modifier = Modifier
                                .clip(RoundedCornerShape(999.dp))
                                .background(Theme.alert.copy(alpha = 0.12f))
                                .padding(horizontal = 6.dp, vertical = 1.dp),
                        )
                    }
                    if (hasPills) BoardPills(sourceKey, boardLabel, knownSpaceSourceKeys, enabled = !isBusy)
                    FlowRow(
                        horizontalArrangement = Arrangement.spacedBy(14.dp),
                        verticalArrangement = Arrangement.spacedBy(4.dp),
                    ) {
                        if (feed.kind == "rss") {
                            Text(
                                text = if (busyAction == FeedItemBusyAction.SYNC) "Syncing…" else "Sync",
                                fontSize = 13.sp,
                                fontWeight = FontWeight.Medium,
                                color = if (isBusy || feed.paused) Theme.muted else Theme.accent,
                                modifier = Modifier.clickable(enabled = !isBusy && !feed.paused) {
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
                        if (isPtt) {
                            val isEditingThis = editingFilters?.feedId == feed.id
                            Text(
                                text = "Filters",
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
                                model.accountScope.launch {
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

                    // A PTT board's filters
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
                                Text("Skip pinned [公告]", fontSize = 13.5.sp, color = Theme.text)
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
                            FormActions(
                                confirm = if (busyAction == FeedItemBusyAction.SAVE_FILTERS) "Saving…" else "Save filters",
                                enabled = !isBusy,
                                onCancel = { editingFilters = null },
                                onConfirm = {
                                    busyById = busyById + (feed.id to FeedItemBusyAction.SAVE_FILTERS)
                                    val targetVaultId = vault.id
                                    val draftSnap = editDraft
                                    model.accountScope.launch {
                                        try {
                                            val res = model.api.updateSpaceFeed(
                                                vaultId = targetVaultId,
                                                feedId = feed.id,
                                                minPush = draftSnap.minPush,
                                                skipAnnouncements = draftSnap.skipAnnouncements,
                                                titleTags = draftSnap.titleTags,
                                                keywords = draftSnap.keywordsInput.split(',', '，', '\n').map { it.trim() }.filter { it.isNotEmpty() }.take(8),
                                                authors = draftSnap.authorsInput.split(',', '，', '\n').map { it.trim() }.filter { it.isNotEmpty() }.take(12),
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
            FormButton("+ Add feed source") { adding = true; formError = null }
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
                    ChoiceRow("Check frequency", ivLbl) { close ->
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
                            FeedSmallChip(preset.shown, active) {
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
                    ChoiceRow("Check frequency", ivLbl) { close ->
                        for ((m, l) in POLL_INTERVAL_OPTIONS) MenuCheck(l, pttInterval == m) { pttInterval = m; close() }
                    }
                    Row(
                        Modifier.fillMaxWidth().toggleable(pttSkipAnn, role = Role.Checkbox) { pttSkipAnn = it }.padding(horizontal = 12.dp, vertical = 2.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Checkbox(checked = pttSkipAnn, onCheckedChange = null)
                        Text("Skip pinned [公告]", fontSize = 14.sp, color = Theme.text)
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
                FeedAddTab.DCARD -> {
                    DcardBoardPicker(dcardPicked, dcardTyped, { dcardPicked = it; formError = null }, { dcardTyped = it; formError = null })
                    FormField(dcardRsshub, { dcardRsshub = it.take(400); formError = null }, "Your own RSSHub address (optional)")
                    if (dcardRsshub.isNotBlank()) {
                        ChoiceRow("Check frequency", POLL_INTERVAL_OPTIONS.first { it.first == dcardInterval }.second) { close ->
                            for ((m, l) in POLL_INTERVAL_OPTIONS) MenuCheck(l, dcardInterval == m) { dcardInterval = m; close() }
                        }
                    }
                    FormField(dcardTitle, { dcardTitle = it.take(80) }, "Label (optional)")
                    FormText(DCARD_NEEDS_EXTENSION)
                    formError?.let { Text(it, Modifier.padding(horizontal = 16.dp, vertical = 4.dp), color = Theme.alert, fontSize = 13.sp) }
                    val confirm = if (submitting) "Adding…" else if (dcardRsshub.isBlank()) "Create bridge" else "Add & sync"
                    FormActions(confirm, onCancel = { adding = false; formError = null }, onConfirm = ::submitDcard, enabled = !submitting)
                }
                FeedAddTab.ADVANCED -> {
                    val platLbl = PUSH_PLATFORMS.firstOrNull { it.first == pushPlatform }?.second ?: pushPlatform
                    ChoiceRow("Platform", platLbl) { close ->
                        for ((id, lbl) in PUSH_PLATFORMS) MenuCheck(lbl, pushPlatform == id) { pushPlatform = id; close() }
                    }
                    FormField(pushTitle, { pushTitle = it.take(80) }, "Bridge name (optional)")
                    FormText("Creates a secret bearer token + webhook URL for the Chrome extension (Dcard / Instagram / Threads / X) or Python bridges.")
                    formError?.let { Text(it, Modifier.padding(horizontal = 16.dp, vertical = 4.dp), color = Theme.alert, fontSize = 13.sp) }
                    FormActions(if (submitting) "Creating…" else "Create bridge", onCancel = { adding = false; formError = null }, onConfirm = ::submitPushBridge, enabled = !submitting)
                    FormDivider()
                    Column(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 6.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            OutlinedButton(onClick = { openOpmlFile.launch(arrayOf("text/xml", "application/xml", "text/x-opml", "*/*")) }) {
                                Icon(Icons.Outlined.FileUpload, null, Modifier.size(16.dp))
                                Spacer(Modifier.size(4.dp))
                                Text("Import OPML…")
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
                    }
                    if (opmlParsed.isNotEmpty()) FormActions(
                        confirm = if (opmlImporting) "Importing…" else "Import selected (${opmlSelected.size})",
                        onCancel = { formError = null; opmlRawXml = ""; opmlParsed = emptyList(); opmlSelected = emptySet() },
                        onConfirm = ::submitOpmlImport,
                        enabled = !opmlImporting && opmlSelected.isNotEmpty(),
                    )
                }
            }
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
    val dcardSetUp = savedDcardBoards.isNotEmpty() || feeds.any { it.kind == "push" && it.platform.equals("dcard", ignoreCase = true) }
    if (dcardSetUp || dcardBoardKeys.isNotEmpty()) {
        FormSection("Dcard boards & extension", if (dcardSetUp) DCARD_NEEDS_EXTENSION else null) {
            if (dcardSetUp) {
                DcardSettings(liveVaultForDcard)
                if (dcardBoardKeys.isNotEmpty()) FormDivider()
            }
            dcardBoardKeys.forEachIndexed { idx, sourceKey ->
                if (idx > 0) FormDivider()
                val boardLabel = FeedDigest.formatSourceKeyLabel(sourceKey).ifBlank { sourceKey }
                val isSensitive = SpaceFeedSettings.isFeedSourceKeySensitive(sourceKey, liveVaultForDcard.chat?.feed)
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
                                    fontSize = 10.5.sp, lineHeight = 14.sp,
                                    fontWeight = FontWeight.SemiBold,
                                    color = Theme.alert,
                                    modifier = Modifier
                                        .clip(RoundedCornerShape(999.dp))
                                        .background(Theme.alert.copy(alpha = 0.12f))
                                        .padding(horizontal = 6.dp, vertical = 1.dp),
                                )
                            }
                        }
                    }
                    BoardPills(sourceKey, boardLabel, dcardBoardKeys)
                }
            }
        }
    }

    FormSection("Refetch & clear") {
        val rssCount = feeds.count { it.kind == "rss" && !it.url.isNullOrBlank() }
        if (rssCount > 0) {
            FormButton(if (refetchingAll) "Refetching feeds…" else "Refetch & update posts", enabled = !refetchingAll && !clearing) {
                val targetVaultId = vault.id
                scope.launch { refetchAllActive(targetVaultId) }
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

    if (vault.isAdmin && !vault.isEncrypted && !vault.isWithheld && (feeds.isNotEmpty() || vault.isFeedSpace)) {
        FeedFetchLogsSection(vault = vault)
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

private const val TOO_MANY_DCARD_BOARDS = "Choose up to ${DcardParser.MAX_BOARDS} Dcard boards per space."
private const val DCARD_NEEDS_EXTENSION = "Getting posts needs the Notes Social Feed Bridge extension in Chrome on a computer."
private fun notADcardBoard(typed: String) = "“$typed” isn’t a valid Dcard board name or URL (e.g. tech_job, stock, 科技業)."

/** Changes [vaultId]'s Dcard settings and nothing else, from the space as it is now: its settings are saved whole. */
private suspend fun saveDcard(model: AppModel, vaultId: String, change: (SpaceFeedSettings) -> SpaceFeedSettings) {
    val vault = model.vault(vaultId) ?: return
    val chat = vault.chat ?: VaultChatSettings()
    val feed = change(chat.feed ?: SpaceFeedSettings()).copy(enabled = true)
    VaultEncryption(model).save(vault, VaultChanges(chat = chat.copy(feed = feed).normalized()))
}

/** PTT's popular boards to pick any of, and a field for others. */
@OptIn(ExperimentalLayoutApi::class)
@Composable
internal fun PttBoardPicker(picked: List<String>, typed: String, onPick: (List<String>) -> Unit, onType: (String) -> Unit) {
    FlowRow(
        Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 8.dp),
        horizontalArrangement = Arrangement.spacedBy(6.dp),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        for (preset in PttFeeds.BOARD_PRESETS) {
            val on = preset.board in picked
            FeedSmallChip(preset.shown, on) { onPick(if (on) picked - preset.board else picked + preset.board) }
        }
    }
    FormField(typed, { onType(it.take(120)) }, "Other board name or URL (optional)")
}

/** Dcard's boards to pick, and a field for any other. */
@OptIn(ExperimentalLayoutApi::class)
@Composable
internal fun DcardBoardPicker(picked: List<String>, typed: String, onPick: (List<String>) -> Unit, onType: (String) -> Unit) {
    val model = LocalModel.current
    FlowRow(
        Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 8.dp),
        horizontalArrangement = Arrangement.spacedBy(6.dp),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        for (alias in (DcardParser.FORUM_PRESETS + picked).distinct()) {
            val on = alias in picked
            FeedSmallChip(DcardParser.forumDisplayName(alias, null) ?: alias, on) {
                if (!on && picked.size >= DcardParser.MAX_BOARDS) model.say(TOO_MANY_DCARD_BOARDS)
                else onPick(if (on) picked - alias else picked + alias)
            }
        }
    }
    FormField(typed, { onType(it.take(120)) }, "Another board’s name or URL (e.g. photography)")
}

/** Which Dcard boards the space follows and how the extension fetches them. Its own button saves them. */
@Composable
private fun DcardSettings(vault: Vault) {
    val model = LocalModel.current
    val saved = vault.chat?.feed ?: SpaceFeedSettings()
    val savedBoards = saved.dcardBoards.orEmpty()
    var picked by remember(vault.id, savedBoards) { mutableStateOf(savedBoards) }
    var typed by remember(vault.id) { mutableStateOf("") }
    var perBoard by remember(vault.id, saved.dcardPostsPerBoard) { mutableIntStateOf(saved.dcardPostsPerBoard ?: 20) }
    var autoSync by remember(vault.id, saved.dcardAutoSyncMinutes) { mutableIntStateOf(saved.dcardAutoSyncMinutes ?: 0) }
    var ahead by remember(vault.id, saved.dcardHotPrefetchLimit) { mutableIntStateOf(saved.dcardHotPrefetchLimit ?: 0) }
    var error by remember(vault.id) { mutableStateOf<String?>(null) }
    var saving by remember(vault.id) { mutableStateOf(false) }

    @Composable
    fun Choice(label: String, value: Int, options: List<Pair<Int, String>>, below: Boolean = false, set: (Int) -> Unit) {
        ChoiceRow(label, options.firstOrNull { it.first == value }?.second ?: "$value", below = below) { close ->
            for ((option, name) in options) MenuCheck(name, option == value) { set(option); close() }
        }
    }

    DcardBoardPicker(picked, typed, { picked = it; error = null }, { typed = it; error = null })
    FormDivider()
    Choice("Posts per board", perBoard, listOf(10 to "10 posts", 20 to "20 posts", 30 to "30 posts")) { perBoard = it }
    FormDivider()
    Choice("Background auto-sync", autoSync, listOf(0 to "Off (manual)", 30 to "Every 30 min", 60 to "Every hour", 180 to "Every 3 hours")) { autoSync = it }
    FormDivider()
    val aheadOptions = listOf(0 to "Off · Passive capture only (Recommended)", 10 to "Slow click · Top 10 visible", 30 to "Slow click · Top 30 visible")
    Choice("Hot-post prefetch", ahead, aheadOptions, below = true) { ahead = it }
    FormDivider()
    error?.let { Text(it, Modifier.padding(horizontal = 16.dp, vertical = 6.dp), color = Theme.alert, fontSize = 13.sp) }
    FormButton(if (saving) "Saving…" else "Save Dcard settings", enabled = !saving) {
        val (boards, invalid) = DcardParser.boardChoice(picked, typed)
        error = when {
            invalid != null -> notADcardBoard(invalid)
            boards.isEmpty() -> "Pick at least one Dcard board to sync."
            boards.size > DcardParser.MAX_BOARDS -> TOO_MANY_DCARD_BOARDS
            else -> null
        }
        if (error == null) {
            saving = true
            model.accountScope.launch {
                try {
                    saveDcard(model, vault.id) {
                        it.copy(dcardBoards = boards, dcardPostsPerBoard = perBoard, dcardAutoSyncMinutes = autoSync, dcardHotPrefetchLimit = ahead)
                    }
                    picked = boards
                    typed = ""
                    model.say("Dcard settings saved")
                } catch (e: CancellationException) {
                    throw e
                } catch (e: Exception) {
                    error = PttFeeds.friendlyError(e, "Could not save Dcard settings.")
                } finally {
                    saving = false
                }
            }
        }
    }
}

/** Reader (`spec/ui/feed-settings.md`): how a Feed Space opens, what it keeps, and what it folds away, for everyone in it. */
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
    val feed = chat.feed ?: SpaceFeedSettings(enabled = true)
    val savedWords = feed.mutedKeywords.orEmpty().joinToString(", ")
    val savedAuthors = feed.mutedAuthors.orEmpty().joinToString(", ")
    var words by remember(vault.id, savedWords) { mutableStateOf(savedWords) }
    var authors by remember(vault.id, savedAuthors) { mutableStateOf(savedAuthors) }

    fun save(next: SpaceFeedSettings, done: String) = onSaveChat(chat.copy(feed = next.copy(enabled = true)), done)

    FormSection(footer = "Which tab opens first in this Feed Space.") {
        val latest = feed.defaultMode == "latest"
        ChoiceRow("Default view", if (latest) "Latest" else "For You (Adaptive)") { close ->
            MenuCheck("For You (Adaptive)", !latest) { close(); save(feed.copy(defaultMode = null), "Default view: For You") }
            MenuCheck("Latest", latest) { close(); save(feed.copy(defaultMode = "latest"), "Default view: Latest") }
        }
    }

    FormSection(
        "Reader preferences",
        "Auto-prune always keeps saved, pinned, commented, reacted, reminded, tagged, archived, shared, todo and Drive-saved posts.",
    ) {
        val days = feed.retentionDays ?: 0
        val current = SpaceFeedSettings.RETENTION_OPTIONS.firstOrNull { it.first == days }?.second ?: "After $days days"
        ChoiceRow("Auto-prune old feed posts", current) { close ->
            for ((option, label) in SpaceFeedSettings.RETENTION_OPTIONS) MenuCheck(label, days == option) {
                close()
                save(
                    feed.copy(retentionDays = option.takeIf { it > 0 }),
                    if (option > 0) "Feed posts auto-prune after $option days" else "Feed posts kept forever",
                )
            }
        }
        FormDivider()
        SwitchRow("Calm mode", feed.calmMode == true) { on ->
            save(feed.copy(calmMode = on.takeIf { it }), if (on) "Calm mode on (unread badges hidden)" else "Calm mode off")
        }
        Text(
            "Hide unread counts and unread dividers on this space",
            Modifier.padding(start = 20.dp, end = 20.dp, bottom = 10.dp), color = Theme.muted, fontSize = 13.sp,
        )
    }

    FormSection(footer = "Matching posts collapse into a 1-line stub you can still peek at.") {
        val label = Modifier.padding(start = 16.dp, end = 16.dp, top = 10.dp)
        Text("Soft-mute keywords (comma-separated)", label, color = Theme.muted, fontSize = 13.sp)
        FormField(words, { words = it }, "spoilers, giveaway, promo", lines = 2)
        Text("Soft-mute authors (comma-separated)", label, color = Theme.muted, fontSize = 13.sp)
        FormField(authors, { authors = it }, "@noisyaccount, BrandName", lines = 2)
        FormDivider()
        FormButton("Save mufflers") {
            fun list(text: String, authors: Boolean) =
                SpaceFeedSettings.normalizeMuteList(text.split(',', '，', '\n'), stripLeadingAt = authors).ifEmpty { null }
            save(feed.copy(mutedKeywords = list(words, false), mutedAuthors = list(authors, true)), "Soft-mute mufflers updated")
        }
    }
}

private val FEED_AI_LANGUAGES: List<Pair<String, String>> =
    listOf("" to "Auto (follow post / device language)") + SpaceFeedSettings.FEED_AI_SUMMARY_LANGUAGES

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
        "skipped" -> "Skipped"
        else -> status.ifBlank { "OK" }
    }

    fun sourceLabel(source: String): String = when (source.lowercase()) {
        "passive" -> "Passive"
        "passive-only" -> "Passive only"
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
                            model.accountScope.launch {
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
        if (loading && logs.isEmpty()) {
            FormText("Loading fetch history…")
        } else if (logs.isEmpty() && error == null) {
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
                            fontSize = 11.sp, lineHeight = 15.sp,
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
                            fontSize = 11.sp, lineHeight = 15.sp,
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

/** How many boards Feed algorithm lists one by one. What's done to all of them goes for the rest too. */
private const val SOURCES_SHOWN = 32

/**
 * Feed algorithm (`spec/ui/feed-settings.md`): what [vault], a Feed Space, shows first and what AI does there, or with no
 * [vault] the same for all of them (Settings → Feeds). The pills and chips save at once, the rest with its button.
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun FeedAlgorithmSection(vault: Vault? = null) {
    val model = LocalModel.current
    val scope = rememberCoroutineScope()
    val vaultId = vault?.id
    val currentVaultId by rememberUpdatedState(vaultId)
    val currentAccountId by rememberUpdatedState(model.accountId)

    if (model.viewOnly || vault?.isWithheld == true) {
        FormSection("Feed algorithm") {
            FormText(
                if (model.viewOnly) "Turn off view-only mode to change feed algorithm preferences."
                else "This space is waiting for access.",
            )
        }
        return
    }

    var loading by remember(vaultId, model.accountId) { mutableStateOf(true) }
    var loadError by remember(vaultId, model.accountId) { mutableStateOf<String?>(null) }
    var profile by remember(vaultId, model.accountId) { mutableStateOf<FeedTasteProfile?>(null) }
    var confirmedProfile by remember(vaultId, model.accountId) { mutableStateOf<FeedTasteProfile?>(null) }
    var configuredSources by remember(vaultId, model.accountId) { mutableStateOf<List<ConfiguredFeedSource>>(emptyList()) }
    var enrichments by remember(vaultId, model.accountId) { mutableStateOf<List<dev.notesapp.core.FeedCardAi>>(emptyList()) }
    var usage by remember(vaultId, model.accountId) { mutableStateOf<FeedAiUsage?>(null) }
    var aiAvailable by remember(vaultId, model.accountId) { mutableStateOf(false) }
    var spaceFeeds by remember(vaultId, model.accountId) { mutableStateOf<List<SpaceFeedItem>>(emptyList()) }
    var saving by remember(vaultId, model.accountId) { mutableStateOf(false) }
    var resetting by remember(vaultId, model.accountId) { mutableStateOf(false) }
    var aiSavingKeys by remember(vaultId, model.accountId) { mutableStateOf<Set<String>>(emptySet()) }
    val saveMutex = remember(vaultId, model.accountId) { Mutex() }

    // Saved together by the button.
    var interestPrompt by remember(vaultId, model.accountId) { mutableStateOf("") }
    var aiLang by remember(vaultId, model.accountId) { mutableStateOf("") }
    var serendipity by remember(vaultId, model.accountId) { mutableFloatStateOf(0.15f) }
    var morningHour by remember(vaultId, model.accountId) { mutableStateOf<Int?>(null) }
    var morningPush by remember(vaultId, model.accountId) { mutableStateOf(false) }

    fun syncDrafts(p: FeedTasteProfile) {
        interestPrompt = p.interestPrompt
        aiLang = p.lang
        serendipity = p.serendipity.toFloat().coerceIn(0f, 0.5f)
        morningHour = p.morningBriefingHour
        morningPush = p.morningBriefingPush
    }

    /** Whether this page is still about the space and account something was started for. */
    fun stillAt(targetVaultId: String?, targetAccountId: String) = targetVaultId == currentVaultId && targetAccountId == currentAccountId

    fun aiAllowed(): Boolean = vaultId == null || model.mayUseFeedAi(vaultId)

    fun keep(targetAccountId: String, saved: FeedTasteProfile) {
        profile = saved
        confirmedProfile = saved
        FeedAutoSummarizeCache.updatePrefs(targetAccountId, saved)
        FeedInteractionsStore.updateProfile(targetAccountId, saved)
    }

    /** Says what was done to a board, topic or author, unless a space was locked since: it may be one of that space's. */
    fun sayUnlessLockedSince(before: Set<String>, words: String) {
        if (before.containsAll(model.lockedVaults)) model.say(words)
    }

    suspend fun loadState(targetVaultId: String?, targetAccountId: String) {
        // Loaded again as a space is unlocked or locked: what's typed and not saved yet stays.
        val first = confirmedProfile == null
        loading = first
        loadError = null
        try {
            val res = model.api.fetchFeedDigestState(
                vaultId = targetVaultId,
                limit = 200,
                lang = FeedAutoSummarizeCache.canonicalDeviceLang(),
                privateSpaces = model.unlockedPrivateFeeds,
            )
            if (!stillAt(targetVaultId, targetAccountId)) return
            val openEnrichments = res.enrichments.filter { it.vaultId.isBlank() || model.mayUseFeedAi(it.vaultId) }
            keep(targetAccountId, res.profile)
            configuredSources = res.configuredSources
            enrichments = openEnrichments
            usage = res.usage
            aiAvailable = res.aiAvailable
            if (first) syncDrafts(res.profile)
            FeedAutoSummarizeCache.putCachedCardAiBatch(targetAccountId, openEnrichments)
            FeedInteractionsStore.putCardAiBatch(targetAccountId, openEnrichments)
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            if (first && stillAt(targetVaultId, targetAccountId)) {
                loadError = PttFeeds.friendlyError(e, "Could not load algorithm preferences.")
            }
        } finally {
            if (stillAt(targetVaultId, targetAccountId)) loading = false
        }
    }

    LaunchedEffect(vaultId, model.accountId, if (vaultId == null) model.unlockedPrivateFeeds else null) {
        loadState(vaultId, model.accountId)
    }

    // This space's sources, so that a new one with no posts yet is listed at once.
    LaunchedEffect(vaultId, model.accountId, vault?.isAdmin, vault?.isEncrypted) {
        if (vaultId == null || !vault.isAdmin || vault.isEncrypted) {
            spaceFeeds = emptyList()
            return@LaunchedEffect
        }
        val targetAccountId = model.accountId
        val loaded = try {
            model.api.listSpaceFeeds(vaultId)
        } catch (e: CancellationException) {
            throw e
        } catch (_: Exception) {
            emptyList()
        }
        if (stillAt(vaultId, targetAccountId)) spaceFeeds = loaded
    }

    if (loading) {
        FormSection("Feed algorithm") { FormText("Loading feed algorithm preferences…") }
        return
    }
    loadError?.let { message ->
        FormSection("Feed algorithm") {
            Text(message, Modifier.padding(horizontal = 16.dp, vertical = 6.dp), color = Theme.alert, fontSize = 13.sp)
            FormButton("Retry") { scope.launch { loadState(vaultId, model.accountId) } }
        }
        return
    }
    val activeProfile = profile ?: return

    // What's listed: only this space's, or that of every one with feed AI that isn't locked.
    val shownVaultIds = remember(vault, model.vaults, model.lockedVaults) {
        when {
            vault == null -> model.vaults.filter { model.mayUseFeedAi(it.id) }.map { it.id }.toSet()
            vault.isEncrypted -> emptySet()
            else -> setOf(vault.id)
        }
    }
    val someLocked = model.vaults.any { it.isFeedSpace && it.id in model.lockedVaults }
    val shownBoards = remember(shownVaultIds, spaceFeeds, configuredSources, model.cardsVersion) {
        boardSourceKeys(model, shownVaultIds, vault, spaceFeeds, configuredSources)
    }
    val listedBoards = shownBoards.take(SOURCES_SHOWN)
    val commentBoards = shownBoards.filter(FeedDigest::sourceKeySupportsComments)
    val showAutomation = aiAvailable && aiAllowed()
    val busy = saving || resetting
    val batchBusy = aiSavingKeys.any { it.startsWith("batch:") }

    fun toggleAutoSummary(kind: String, targetKeys: List<String>, nextOn: Boolean, busyKey: String, whose: String) {
        if (!showAutomation || busy || batchBusy || targetKeys.isEmpty() || busyKey in aiSavingKeys) return
        if (targetKeys.size > 1 && aiSavingKeys.isNotEmpty()) return
        val targetAccountId = model.accountId
        val lockedBefore = model.lockedVaults.toSet()
        aiSavingKeys = aiSavingKeys + busyKey
        model.accountScope.launch {
            try {
                saveMutex.withLock {
                    if (!stillAt(vaultId, targetAccountId) || model.viewOnly || !aiAllowed()) return@withLock
                    val base = confirmedProfile ?: return@withLock
                    // Every board there is, those of locked spaces too: one left out here would be turned off with this one.
                    val known = (allBoardSourceKeys(model, vault, spaceFeeds, configuredSources, base) + targetKeys).distinct().forAiKind(kind)
                    fun toggled(enabled: Boolean, sources: List<String>) =
                        FeedDigest.toggleBatchAutoSummarize(enabled, sources, known, targetKeys, nextOn)
                    val (patch, optimistic) = when (kind) {
                        "digest" -> toggled(base.autoDigest, base.autoDigestSources).let { (on, sources) ->
                            FeedTasteProfilePatch(autoDigest = on, autoDigestSources = sources) to
                                base.copy(autoDigest = on, autoDigestSources = sources)
                        }
                        "post" -> toggled(base.autoSummarizePosts, base.autoSummarizePostSources).let { (on, sources) ->
                            FeedTasteProfilePatch(autoSummarizePosts = on, autoSummarizePostSources = sources) to
                                base.copy(autoSummarizePosts = on, autoSummarizePostSources = sources)
                        }
                        else -> toggled(base.autoSummarizeComments, base.autoSummarizeSources).let { (on, sources) ->
                            FeedTasteProfilePatch(autoSummarizeComments = on, autoSummarizeSources = sources) to
                                base.copy(autoSummarizeComments = on, autoSummarizeSources = sources)
                        }
                    }
                    if (nextOn && noRoomForBoards(kind, base, optimistic)) {
                        model.say(FeedDigest.NO_MORE_SOURCES)
                        return@withLock
                    }
                    profile = optimistic
                    try {
                        val res = model.api.saveFeedTasteProfile(patch)
                        if (!stillAt(vaultId, targetAccountId)) return@withLock
                        keep(targetAccountId, res.profile)
                        val what = when (kind) {
                            "digest" -> "background auto-digest"
                            "post" -> "post summary on open"
                            else -> "comments summary on open"
                        }
                        sayUnlessLockedSince(lockedBefore, "${if (nextOn) "Enabled" else "Disabled"} $what for $whose")
                    } catch (e: CancellationException) {
                        throw e
                    } catch (e: Exception) {
                        if (stillAt(vaultId, targetAccountId)) {
                            profile = confirmedProfile
                            model.say(PttFeeds.friendlyError(e, "Could not update AI board setting."))
                        }
                    }
                }
            } finally {
                if (stillAt(vaultId, targetAccountId)) aiSavingKeys = aiSavingKeys - busyKey
            }
        }
    }

    /** Saves [patch] after what's being saved already, then puts what the server kept in the form. */
    fun saveForm(patch: FeedTasteProfilePatch, done: String, failed: String, setBusy: (Boolean) -> Unit, after: () -> Unit = {}) {
        if (busy) return
        val targetAccountId = model.accountId
        setBusy(true)
        model.accountScope.launch {
            try {
                saveMutex.withLock {
                    if (!stillAt(vaultId, targetAccountId)) return@withLock
                    val res = model.api.saveFeedTasteProfile(patch)
                    if (!stillAt(vaultId, targetAccountId)) return@withLock
                    keep(targetAccountId, res.profile)
                    syncDrafts(res.profile)
                    after()
                    model.say(done)
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                if (stillAt(vaultId, targetAccountId)) model.say(PttFeeds.friendlyError(e, failed))
            } finally {
                if (stillAt(vaultId, targetAccountId)) setBusy(false)
            }
        }
    }

    fun savePreferences() {
        val tz = TimeZone.getDefault()
        saveForm(
            FeedTasteProfilePatch(
                lang = aiLang.takeIf { vaultId == null },
                interestPrompt = interestPrompt.trim(),
                serendipity = ((serendipity * 20f).roundToInt() / 20.0).coerceIn(0.0, 0.5),
                morningBriefingHourSet = showAutomation,
                morningBriefingHour = morningHour.takeIf { showAutomation },
                tzOffsetMinutes = if (showAutomation) tz.getOffset(System.currentTimeMillis()) / 60_000 else null,
                timeZone = tz.id.takeIf { showAutomation },
                morningBriefingPush = if (showAutomation) morningHour != null && morningPush else null,
            ),
            "Algorithm preferences saved", "Could not save preferences.", { saving = it },
        )
    }

    fun resetLearnedSignals() {
        val targetAccountId = model.accountId
        saveForm(
            FeedTasteProfilePatch(resetLearned = true), "Cleared learned reading signals", "Could not reset signals.", { resetting = it },
        ) {
            FeedSignalCollector.reset(targetAccountId)
            FeedPassStore.clear(targetAccountId, forgetDisk = true)
        }
    }

    fun setWeight(bucket: String, key: String, label: String, next: Double) {
        if (busy) return
        val targetAccountId = model.accountId
        val lockedBefore = model.lockedVaults.toSet()
        model.accountScope.launch {
            saveMutex.withLock {
                if (!stillAt(vaultId, targetAccountId)) return@withLock
                val base = confirmedProfile ?: return@withLock
                fun changed(weights: Map<String, Double>) = if (next == 0.0) weights - key else weights + (key to next)
                val (patch, optimistic) = when (bucket) {
                    "sources" -> changed(base.sourceWeights).let { FeedTasteProfilePatch(sourceWeights = it) to base.copy(sourceWeights = it) }
                    "kinds" -> changed(base.kindWeights).let { FeedTasteProfilePatch(kindWeights = it) to base.copy(kindWeights = it) }
                    "labels" -> changed(base.labelWeights).let { FeedTasteProfilePatch(labelWeights = it) to base.copy(labelWeights = it) }
                    else -> changed(base.authorWeights).let { FeedTasteProfilePatch(authorWeights = it) to base.copy(authorWeights = it) }
                }
                profile = optimistic
                try {
                    val res = model.api.saveFeedTasteProfile(patch)
                    if (!stillAt(vaultId, targetAccountId)) return@withLock
                    keep(targetAccountId, res.profile)
                    sayUnlessLockedSince(lockedBefore, "${if (next > 0) "Boosted" else if (next < 0) "Dialed down" else "Reset"} $label")
                } catch (e: CancellationException) {
                    throw e
                } catch (e: Exception) {
                    if (stillAt(vaultId, targetAccountId)) {
                        profile = confirmedProfile
                        model.say(PttFeeds.friendlyError(e, "Could not update weight."))
                    }
                }
            }
        }
    }

    FormSection("Feed algorithm") {
        FormText(
            if (vault != null) "Summary language and boards below apply to this space only. Interest prompt and ranking weights apply across your Feed Spaces."
            else "Applies across all your Feed Spaces. Individual Feed Spaces can override the AI summary language in Space settings.",
        )
        usage?.let {
            FormDivider()
            FormText("AI today: ${it.used}/${it.limit}")
        }
    }

    if (showAutomation) {
        if (vault != null && vault.isFeedSpace) FormSection { SpaceSummaryLangRow(vault, activeProfile.lang) }
        val everyBoard = if (vault != null) "all boards in this space" else "all boards"
        FormSection(
            if (vault != null) "Per-board AI summaries (this space)" else "Per-board AI summaries",
            "Auto-digest runs in the background (pauses at 20 calls left) · Post on open (120+ chars) · Comments on open (5+ comments) · Shared cache uses 0 quota.",
        ) {
            if (shownBoards.isEmpty()) {
                FormText(
                    if (vault != null) "Add boards in Sources & sync to configure per-board AI summaries for this space."
                    else "Add boards in a Feed Space’s Sources & sync settings to configure per-board AI summaries.",
                )
            }
            @Composable
            fun boardRow(label: String, whose: String, keys: List<String>, commentKeys: List<String>, busyKey: String, rowBusy: (String) -> Boolean, bold: Boolean) {
                val digestOn = FeedDigest.allSourcesOn(activeProfile.autoDigest, activeProfile.autoDigestSources, keys.take(SOURCES_SHOWN))
                val postOn = FeedDigest.allSourcesOn(activeProfile.autoSummarizePosts, activeProfile.autoSummarizePostSources, keys.take(SOURCES_SHOWN))
                val commentsOn = FeedDigest.allSourcesOn(activeProfile.autoSummarizeComments, activeProfile.autoSummarizeSources, commentKeys.take(SOURCES_SHOWN))
                Column(
                    Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 8.dp),
                    verticalArrangement = Arrangement.spacedBy(5.dp),
                ) {
                    Text(label, fontSize = 14.sp, fontWeight = if (bold) FontWeight.SemiBold else FontWeight.Medium, color = Theme.text)
                    FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalArrangement = Arrangement.spacedBy(5.dp)) {
                        PerBoardAiPills(
                            boardLabel = whose,
                            digestOn = digestOn,
                            digestBusy = busy || rowBusy("digest"),
                            onToggleDigest = { toggleAutoSummary("digest", keys, !digestOn, "$busyKey:digest", whose) },
                            postOn = postOn,
                            postBusy = busy || rowBusy("post"),
                            onTogglePost = { toggleAutoSummary("post", keys, !postOn, "$busyKey:post", whose) },
                            supportsComments = commentKeys.isNotEmpty(),
                            commentsOn = commentsOn,
                            commentsBusy = busy || rowBusy("comments"),
                            onToggleComments = { toggleAutoSummary("comments", commentKeys, !commentsOn, "$busyKey:comments", whose) },
                        )
                    }
                }
            }
            if (shownBoards.size >= 2) {
                boardRow(
                    if (vault != null) "All in this space (${shownBoards.size})" else "All boards (${shownBoards.size})",
                    everyBoard, shownBoards, commentBoards, "batch", { aiSavingKeys.isNotEmpty() }, bold = true,
                )
                FormDivider()
            }
            listedBoards.forEachIndexed { at, key ->
                if (at > 0) FormDivider()
                val label = FeedDigest.formatSourceKeyLabel(key).ifBlank { key }
                val comments = if (FeedDigest.sourceKeySupportsComments(key)) listOf(key) else emptyList()
                boardRow(label, label, listOf(key), comments, key, { batchBusy || "$key:$it" in aiSavingKeys }, bold = false)
            }
        }
    } else if (aiAvailable && vault != null) {
        FormSection("Per-board AI summaries (this space)") {
            FormText(
                if (vault.isEncrypted) "End-to-end encrypted spaces do not use Cloud AI summaries."
                else "Enable Cloud AI in Privacy & AI to turn on per-board auto-digest and on-open summaries for this space.",
            )
        }
    }

    FormSection("What do you want to read? (plain-English interest prompt)") {
        FormField(
            value = interestPrompt,
            set = { interestPrompt = it.take(800) },
            placeholder = "e.g. More deep engineering breakdowns, camera/ISP tech, and close friends' updates; less crypto hype and promos",
            modifier = Modifier.semantics { contentDescription = "Interest prompt" },
            lines = 3,
        )
    }
    FormSection {
        if (vault == null) {
            val langLabel = FEED_AI_LANGUAGES.firstOrNull { it.first.equals(aiLang, ignoreCase = true) }?.second ?: aiLang
            ChoiceRow("Default AI summary language (all Feed Spaces)", langLabel, below = true) { close ->
                for ((code, label) in FEED_AI_LANGUAGES) {
                    MenuCheck(label, aiLang.equals(code, ignoreCase = true)) { aiLang = code; close() }
                }
            }
            FormDivider()
        }
        Column(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 8.dp)) {
            Text("Serendipity / Exploration (${(serendipity * 100f).roundToInt()}%)", fontSize = 16.sp, color = Theme.text)
            Slider(
                value = serendipity,
                onValueChange = { serendipity = it },
                modifier = Modifier.semantics { contentDescription = "Serendipity" },
                valueRange = 0f..0.5f,
                steps = 9,
            )
        }
    }
    if (showAutomation) {
        FormSection("Scheduled Morning Briefing (local time)") {
            ChoiceRow("Time", briefingHourLabel(morningHour)) { close ->
                MenuCheck("Off", morningHour == null) { morningHour = null; morningPush = false; close() }
                for (h in 0..23) MenuCheck(briefingHourLabel(h), morningHour == h) { morningHour = h; close() }
            }
            FormDivider()
            SwitchRow("Send push notification when ready", morningHour != null && morningPush, enabled = morningHour != null) { morningPush = it }
        }
    }
    FormSection {
        FormButton(if (saving) "Saving…" else "Save algorithm preferences", enabled = !busy) { savePreferences() }
        FormDivider()
        FormButton("Reset learned signals", enabled = !busy, color = Theme.alert) { resetLearnedSignals() }
    }

    activeProfile.readingBudget?.takeIf { it.dailyReads > 0 }?.let { budget ->
        val posts = if (budget.dailyReads == 1) "post" else "posts"
        FormSection {
            FormText("Adaptive pace: ${budget.pace.label} reader (~${budget.dailyReads} $posts/day) · auto-tuning board priority, keywords & poll freshness")
        }
    }

    AlgorithmWeightSection(
        title = "${if (vault != null) "Boards in this space" else "Boards & sources"} (tap to cycle Boost / Normal / Less)",
        items = listedBoards.map { it to FeedDigest.formatSourceKeyLabel(it).ifBlank { it } },
        explicit = activeProfile.sourceWeights,
        learned = remember(activeProfile.sourceStats) { FeedDigest.learnedSourceScores(activeProfile.sourceStats, System.currentTimeMillis()) },
        enabled = !busy,
    ) { key, label, next -> setWeight("sources", key, label, next) }
    AlgorithmWeightSection(
        title = "Content kinds (tap to cycle Boost / Normal / Less)",
        items = FeedDigest.FEED_KIND_LABELS.toList(),
        explicit = activeProfile.kindWeights,
        learned = activeProfile.learnedKinds,
        enabled = !busy,
    ) { key, label, next -> setWeight("kinds", key, label, next) }

    // With a space locked, what's boosted or learned may be from it: only what an open one also has is shown.
    val onlyFromCards = vault != null || someLocked
    val labels = remember(enrichments, shownVaultIds, onlyFromCards, activeProfile) {
        val known = LinkedHashMap<String, String>()
        for (e in enrichments) {
            if (e.vaultId !in shownVaultIds) continue
            for (label in e.labels) FeedDigest.feedLabelKey(label).takeIf(String::isNotEmpty)?.let { known.putIfAbsent(it, label) }
        }
        if (!onlyFromCards) for (key in activeProfile.labelWeights.keys + activeProfile.learnedLabels.keys) known.putIfAbsent(key, key)
        known.toList().take(24)
    }
    AlgorithmWeightSection(
        title = "Topic labels (tap to cycle Boost / Normal / Less)",
        items = labels.map { (key, label) -> key to "#$label" },
        explicit = activeProfile.labelWeights,
        learned = activeProfile.learnedLabels,
        enabled = !busy,
    ) { key, label, next -> setWeight("labels", key, label, next) }
    val authors = remember(shownVaultIds, onlyFromCards, model.cardsVersion, activeProfile) {
        val weighed = activeProfile.authorWeights.keys + activeProfile.learnedAuthors.keys
        val shown = if (!onlyFromCards) weighed else feedCards(model, shownVaultIds)
            .map { FeedDigest.feedAuthorKey(it.feed?.author) }.filter { it in weighed }.toSet()
        shown.take(16)
    }
    AlgorithmWeightSection(
        title = "Authors & sources (explicit + learned)",
        items = authors.map { it to "@$it" },
        explicit = activeProfile.authorWeights,
        learned = activeProfile.learnedAuthors,
        enabled = !busy,
    ) { key, label, next -> setWeight("authors", key, label, next) }
}

private fun briefingHourLabel(hour: Int?): String =
    if (hour == null) "Off" else "Daily at ${if (hour % 12 == 0) 12 else hour % 12}:00 ${if (hour < 12) "AM" else "PM"}"

/** The language a Feed Space's summaries are in, for everyone in it: its admins choose, and it's saved at once. */
@Composable
private fun SpaceSummaryLangRow(vault: Vault, accountLang: String) {
    val model = LocalModel.current
    val current = SpaceFeedSettings.canonicalFeedLang(vault.chat?.feed?.summaryLang)
    var saving by remember(vault.id) { mutableStateOf(false) }
    val platforms = remember(vault.id, model.shown.live) {
        model.shown.live.asSequence()
            .filter { it.vaultId == vault.id }
            .mapNotNull { it.feed?.platform?.trim()?.lowercase()?.takeIf(String::isNotEmpty) }
            .distinct()
            .toList()
    }
    val inherited = FeedDigest.resolveFeedSpaceDefaultLang(
        spaceSummaryLang = "",
        profileLang = accountLang,
        deviceLang = FeedAutoSummarizeCache.canonicalDeviceLang(),
        platforms = platforms,
    ).let { code -> SpaceFeedSettings.feedLanguageLabel(code).ifBlank { code } }
    val options = buildList {
        add("" to if (accountLang.isNotBlank()) "Account default ($inherited)" else "Auto ($inherited)")
        add(SpaceFeedSettings.FEED_SUMMARY_LANG_AUTO to "Match each post's language")
        addAll(SpaceFeedSettings.FEED_AI_SUMMARY_LANGUAGES)
        if (none { it.first.equals(current, ignoreCase = true) }) add(current to current)
    }
    fun labelOf(code: String) = options.firstOrNull { it.first.equals(code, ignoreCase = true) }?.second ?: code

    fun save(next: String) {
        if (saving || next.equals(current, ignoreCase = true)) return
        val accountId = model.accountId
        saving = true
        model.accountScope.launch {
            try {
                val fresh = model.vault(vault.id) ?: vault
                val chat = fresh.chat ?: VaultChatSettings()
                val feed = (chat.feed ?: SpaceFeedSettings()).copy(enabled = true, summaryLang = next.takeIf(String::isNotEmpty))
                VaultEncryption(model).save(fresh, VaultChanges(chat = chat.copy(feed = feed).normalized()))
                FeedInteractionsStore.invalidateSpaceSummaryLang(accountId, vault.id, next.takeIf(String::isNotEmpty))
                if (accountId == model.accountId) model.say("Summary language set to ${labelOf(next)}")
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                if (accountId == model.accountId) model.say(PttFeeds.friendlyError(e, "Could not save summary language."))
            } finally {
                saving = false
            }
        }
    }

    if (!vault.isAdmin) {
        FormRow("AI summary language (this space)", labelOf(current))
        FormText("Only space admins can change this space’s AI summary language.")
        return
    }
    ChoiceRow("AI summary language (this space)", if (saving) "Saving…" else labelOf(current), below = true) { close ->
        for ((code, label) in options) MenuCheck(label, code.equals(current, ignoreCase = true)) { close(); save(code) }
    }
}

private fun feedCards(model: AppModel, vaultIds: Set<String>) = model.index.live.asSequence().filter {
    it.type != dev.notesapp.core.CardType.tag && !it.deleted && !it.archived && !it.template && it.feed != null && it.vaultId in vaultIds
}

/**
 * The boards of the spaces [vaultIds]: those set up, also ones with no posts yet, then those their posts are from.
 * [spaceFeeds] are [space]'s own sources.
 */
private fun boardSourceKeys(
    model: AppModel,
    vaultIds: Set<String>,
    space: Vault?,
    spaceFeeds: List<SpaceFeedItem>,
    configuredSources: List<ConfiguredFeedSource>,
): List<String> {
    val keys = LinkedHashSet<String>()
    fun hasDcardBoards(vaultId: String) = !model.vault(vaultId)?.chat?.feed?.dcardBoards.isNullOrEmpty()
    if (space != null && space.id in vaultIds) {
        for (feed in spaceFeeds) {
            // The Dcard bridge stands for the boards chosen for it, which are listed themselves.
            if (feed.kind == "push" && feed.platform.equals("dcard", ignoreCase = true) && hasDcardBoards(space.id)) continue
            keys.add(FeedDigest.spaceFeedSourceKey(feed))
        }
    }
    for (source in configuredSources) {
        if (source.vaultId !in vaultIds) continue
        val key = FeedDigest.normalizeSourceKey(source.key)
        if (key != "dcard" || !hasDcardBoards(source.vaultId)) keys.add(key)
    }
    for (vault in listOfNotNull(space) + model.vaults) {
        if (vault.id !in vaultIds) continue
        for (alias in vault.chat?.feed?.dcardBoards.orEmpty()) DcardParser.normalizeDcardForumAlias(alias)?.let { keys.add("dcard:$it") }
    }
    for (card in feedCards(model, vaultIds)) keys.add(FeedDigest.feedSourceKey(card.feed))
    return keys.filter(String::isNotEmpty)
}

/**
 * Every board there is, never shown: turning one off from "all" chooses each of the others by name, so those of locked,
 * PIN and hidden spaces have to be in it, and those the profile already knows.
 */
private fun allBoardSourceKeys(
    model: AppModel,
    space: Vault?,
    spaceFeeds: List<SpaceFeedItem>,
    configuredSources: List<ConfiguredFeedSource>,
    profile: FeedTasteProfile,
): List<String> {
    val withAi = (listOfNotNull(space) + model.vaults).filter { it.allowsFeedAi }.map { it.id }.toSet()
    return (
        boardSourceKeys(model, withAi, space, spaceFeeds, configuredSources) + profile.autoDigestSources + profile.autoSummarizePostSources +
            profile.autoSummarizeSources + profile.sourceWeights.keys + profile.sourceStats.keys
        ).distinct()
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun PerBoardAiPills(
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

@Composable
private fun FeedAiTogglePill(
    label: String,
    active: Boolean,
    busy: Boolean,
    contentDesc: String,
    tint: Color? = null,
    onClick: () -> Unit,
) {
    Text(
        text = label,
        fontSize = 11.5.sp,
        fontWeight = if (active) FontWeight.SemiBold else FontWeight.Medium,
        color = when {
            busy -> Theme.muted
            active -> tint ?: Theme.accent
            else -> Theme.text
        },
        modifier = Modifier
            .semantics { contentDescription = contentDesc; selected = active }
            .clip(RoundedCornerShape(999.dp))
            .background(if (active) tint?.copy(alpha = 0.12f) ?: Theme.accentSoft else Theme.sunken)
            .border(1.dp, if (active) tint ?: Theme.accent else Theme.line, RoundedCornerShape(999.dp))
            .clickable(enabled = !busy, onClick = onClick)
            .padding(horizontal = 9.dp, vertical = 4.dp),
    )
}

/** Chips for what to see more or less of. Each press goes Normal, +2, −2, Normal; without one, what was learned shows. */
@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun AlgorithmWeightSection(
    title: String,
    items: List<Pair<String, String>>,
    explicit: Map<String, Double>,
    learned: Map<String, Double>,
    enabled: Boolean,
    onSet: (key: String, label: String, next: Double) -> Unit,
) {
    if (items.isEmpty()) return
    FormSection(title) {
        FlowRow(
            Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 8.dp),
            horizontalArrangement = Arrangement.spacedBy(6.dp),
            verticalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            for ((key, label) in items) {
                val chosen = explicit[key] ?: 0.0
                val auto = learned[key] ?: 0.0
                val next = if (chosen > 0) -2.0 else if (chosen < 0) 0.0 else 2.0
                val state = if (chosen > 0) "boosted" else if (chosen < 0) "dialed down" else "normal"
                val badge = when {
                    chosen != 0.0 -> (if (chosen > 0) "+" else "") + chosen.toString().removeSuffix(".0")
                    auto != 0.0 -> String.format(java.util.Locale.US, if (auto > 0) "auto +%.1f" else "auto %.1f", auto)
                    else -> null
                }
                val tint = if (chosen > 0) Theme.accent else if (chosen < 0) Theme.alert else Theme.muted
                val fill = if (chosen > 0) Theme.accentSoft else if (chosen < 0) Theme.alert.copy(alpha = 0.12f) else Theme.sunken
                Row(
                    Modifier
                        .clip(RoundedCornerShape(999.dp))
                        .background(fill)
                        .border(1.dp, if (chosen != 0.0) tint.copy(alpha = 0.4f) else Theme.line, RoundedCornerShape(999.dp))
                        .semantics { stateDescription = state }
                        .clickable(
                            enabled = enabled,
                            onClickLabel = if (next > 0) "boost" else if (next < 0) "dial down" else "reset",
                            role = Role.Button,
                        ) { onSet(key, label, next) }
                        .padding(horizontal = 10.dp, vertical = 6.dp),
                    horizontalArrangement = Arrangement.spacedBy(4.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Text(label, fontSize = 12.sp, fontWeight = if (chosen != 0.0) FontWeight.SemiBold else FontWeight.Normal, color = Theme.text)
                    if (badge != null) Text(badge, fontSize = 11.sp, color = tint)
                }
            }
        }
    }
}

@Composable
internal fun FeedSmallChip(label: String, active: Boolean, onClick: () -> Unit) {
    Text(
        text = label,
        fontSize = 13.sp,
        fontWeight = if (active) FontWeight.SemiBold else FontWeight.Normal,
        color = if (active) Theme.text else Theme.muted,
        modifier = Modifier
            .clip(RoundedCornerShape(999.dp))
            .background(if (active) Theme.accentSoft else Theme.sunken)
            .border(1.dp, if (active) Theme.accent else Theme.line, RoundedCornerShape(999.dp))
            .selectable(active, onClick = onClick)
            .padding(horizontal = 12.dp, vertical = 7.dp),
    )
}
