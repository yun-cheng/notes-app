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
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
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
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.notesapp.core.FeedDisplay
import dev.notesapp.core.OpmlFeedEntry
import dev.notesapp.core.PttFeeds
import dev.notesapp.core.SpaceFeedItem
import dev.notesapp.core.SpaceFeedSettings
import dev.notesapp.core.Vault
import dev.notesapp.core.VaultChatSettings
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Semaphore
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

    if (vault.isEncrypted) {
        FormSection("Sources & sync") {
            FormText("Feed sources aren’t available in end-to-end encrypted spaces. Use a standard or PIN-locked space to connect feeds.")
        }
        return
    }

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
            var keptPinned = 0
            try {
                for (i in 0 until 20) {
                    val res = model.api.clearSpaceFeeds(targetVaultId, keepPinned = keepPinned)
                    totalCleared += res.cleared
                    keptPinned = maxOf(keptPinned, res.keptPinned)
                    if (!res.hasMore || res.cleared == 0) break
                }
                if (targetVaultId != currentVaultId) return@launch
                showClearBox = false
                model.sync?.sync()
                loadFeeds(targetVaultId)
                model.say(
                    if (keptPinned > 0) "Cleared $totalCleared posts (kept $keptPinned pinned)"
                    else "Cleared $totalCleared posts",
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
            FormRow("No sources connected", "Add RSS, PTT, push bridges, or import OPML.") {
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
                    FlowRow(
                        horizontalArrangement = Arrangement.spacedBy(14.dp),
                        verticalArrangement = Arrangement.spacedBy(4.dp),
                    ) {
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
                Text("Clear imported feed posts from ${vault.name}?", fontSize = 14.sp, fontWeight = FontWeight.SemiBold, color = Theme.text)
                Text("Resets source sync cursors so a refetch can pull fresh posts.", fontSize = 12.5.sp, color = Theme.muted)
                Row(
                    Modifier
                        .fillMaxWidth()
                        .toggleable(keepPinnedOnClear, role = Role.Checkbox) { keepPinnedOnClear = it },
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Checkbox(checked = keepPinnedOnClear, onCheckedChange = null)
                    Text("Keep pinned posts", fontSize = 14.sp, color = Theme.text)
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

/** Reader preferences sub-page (`Default view`, `Auto-prune`, `Calm mode`, `Soft-mute keywords`, `Soft-mute authors`). */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun FeedReaderPrefsSection(
    vault: Vault,
    onSaveChat: (VaultChatSettings, String) -> Unit,
) {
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
        FormText("Hides unread counts and badges for this feed space so you can read on your own schedule.")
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

/** Feed algorithm sub-page matching Web's `Feed algorithm` grouped hub entry. */
@Composable
fun FeedAlgorithmSection(
    vault: Vault,
    onOpenReader: (() -> Unit)? = null,
) {
    val feedCfg = vault.chat?.feed
    val modeLabel = if (feedCfg?.defaultMode == "latest") "Latest (chronological)" else "For You (adaptive)"
    val mutedCount = (feedCfg?.mutedKeywords?.size ?: 0) + (feedCfg?.mutedAuthors?.size ?: 0)
    FormSection("Feed algorithm", "Ranking, AI digest automation, morning briefing, and source weights sync across your account.") {
        FormRow("Active feed mode", modeLabel)
        FormDivider()
        FormRow("Active soft-mutes", if (mutedCount == 0) "None" else "$mutedCount muted keywords & authors") {
            if (onOpenReader != null && vault.isAdmin && !vault.isEncrypted) {
                TextButton(onClick = onOpenReader) { Text("Edit") }
            }
        }
        FormDivider()
        FormText("Your interest prompt, morning briefing schedule, and per-source weights are shared across Web and Android. Use Reader settings to tune soft-mutes and retention on mobile.")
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
