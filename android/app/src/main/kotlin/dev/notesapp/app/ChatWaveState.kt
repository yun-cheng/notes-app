package dev.notesapp.app

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import androidx.compose.animation.core.FastOutSlowInEasing
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.grid.GridCells
import androidx.compose.foundation.lazy.grid.GridItemSpan
import androidx.compose.foundation.lazy.grid.LazyVerticalGrid
import androidx.compose.foundation.lazy.grid.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.InsertDriveFile
import androidx.compose.material.icons.outlined.ChatBubbleOutline
import androidx.compose.material.icons.outlined.Close
import androidx.compose.material.icons.outlined.ContentCopy
import androidx.compose.material.icons.outlined.Description
import androidx.compose.material.icons.outlined.Delete
import androidx.compose.material.icons.outlined.Folder
import androidx.compose.material.icons.outlined.HourglassBottom
import androidx.compose.material.icons.outlined.Link
import androidx.compose.material.icons.outlined.LocationOn
import androidx.compose.material.icons.outlined.Map
import androidx.compose.material.icons.outlined.MyLocation
import androidx.compose.material.icons.outlined.Notifications
import androidx.compose.material.icons.outlined.NotificationsOff
import androidx.compose.material.icons.outlined.Photo
import androidx.compose.material.icons.outlined.Search
import androidx.compose.material.icons.outlined.Settings
import androidx.compose.material.icons.outlined.Visibility
import androidx.compose.material.icons.outlined.VisibilityOff
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import androidx.compose.ui.viewinterop.AndroidView
import dev.notesapp.core.Card
import dev.notesapp.core.CardLocation
import dev.notesapp.core.ChatFolder
import dev.notesapp.core.Doc
import dev.notesapp.core.FolderInviteLink
import dev.notesapp.core.FolderInvitePreview
import dev.notesapp.core.FolderInviteWords
import dev.notesapp.core.GifItem
import dev.notesapp.core.LiveLocation
import dev.notesapp.core.ServerApi
import dev.notesapp.core.SpaceMemberItem
import dev.notesapp.core.SpacePresence
import dev.notesapp.core.SpacePresenceResponse
import dev.notesapp.core.StreamFilter
import dev.notesapp.core.Vault
import dev.notesapp.core.VaultChatSettings
import dev.notesapp.core.ViewOnceRecord
import dev.notesapp.core.j
import dev.notesapp.core.with
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.launch

/**
 * Tracks view-once consumption per account with local SharedPreferences persistence and an offline retry queue
 * so view-once entries are consumed immediately on open and never re-openable even offline.
 */
object ViewOnceState {
    private const val PREFS_NAME = "view_once_state"
    private var appContext: Context? = null
    private var accountId: String = ""

    var revision by mutableIntStateOf(0)
        private set

    private val records = mutableStateMapOf<String, ViewOnceRecord>()
    private val pendingSync = mutableSetOf<String>()

    fun init(context: Context) {
        appContext = context.applicationContext
    }

    fun switchAccount(nextAccountId: String) {
        if (accountId == nextAccountId) return
        accountId = nextAccountId
        records.clear()
        pendingSync.clear()
        loadLocal()
        revision++
    }

    fun clear() {
        accountId = ""
        records.clear()
        pendingSync.clear()
        revision++
    }

    fun forgetAccount(leavingAccountId: String) {
        if (leavingAccountId.isEmpty()) return
        if (accountId == leavingAccountId) clear()
        val ctx = appContext ?: return
        ctx.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE).edit()
            .remove("viewed:$leavingAccountId")
            .remove("pending:$leavingAccountId")
            .apply()
    }

    fun recordOf(cardId: String): ViewOnceRecord? = records[cardId]

    fun isViewedByMe(cardId: String): Boolean = records[cardId]?.viewedAt != null

    fun isViewedByOther(cardId: String): Boolean = records[cardId]?.viewedByOther == true

    /** Marks a view-once card consumed immediately locally and syncs to the server (retrying on reconnect). */
    fun consume(cardId: String, model: AppModel) {
        val now = System.currentTimeMillis()
        val prev = records[cardId]
        if (prev?.viewedAt == null) {
            records[cardId] = ViewOnceRecord(viewedAt = now, viewedByOther = prev?.viewedByOther == true)
            pendingSync.add(cardId)
            saveLocal()
            revision++
        }
        model.scope.launch {
            flushPending(model.api)
        }
    }

    suspend fun refresh(api: ServerApi) {
        val expected = accountId
        if (expected.isEmpty()) return
        flushPending(api)
        if (accountId != expected) return
        runCatching {
            val res = api.viewOnceState()
            if (accountId != expected) return
            var changed = false
            for ((cid, rec) in res.viewed) {
                val cur = records[cid]
                val merged = ViewOnceRecord(
                    viewedAt = rec.viewedAt ?: cur?.viewedAt,
                    viewedByOther = rec.viewedByOther || (cur?.viewedByOther == true),
                )
                if (cur != merged) {
                    records[cid] = merged
                    changed = true
                }
            }
            if (changed) {
                saveLocal()
                revision++
            }
        }
    }

    private suspend fun flushPending(api: ServerApi) {
        val expected = accountId
        if (expected.isEmpty() || pendingSync.isEmpty()) return
        val ids = pendingSync.toList()
        for (cid in ids) {
            try {
                val ok = api.markCardViewedOnce(cid)
                if (accountId != expected) return
                pendingSync.remove(cid)
                val cur = records[cid]
                records[cid] = ViewOnceRecord(viewedAt = ok, viewedByOther = cur?.viewedByOther == true)
            } catch (e: dev.notesapp.core.ApiError.Status) {
                if (accountId != expected) return
                if (e.code in setOf(403, 404, 410)) pendingSync.remove(cid)
            } catch (_: Exception) {
                // Retry on next sync
            }
        }
        if (accountId != expected) return
        saveLocal()
        revision++
    }

    private fun loadLocal() {
        val ctx = appContext ?: return
        if (accountId.isEmpty()) return
        val prefs = ctx.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
        val viewed = prefs.getStringSet("viewed:$accountId", emptySet()).orEmpty()
        for (entry in viewed) {
            val parts = entry.split(":")
            val cid = parts.getOrNull(0)?.takeIf { it.isNotEmpty() } ?: continue
            val at = parts.getOrNull(1)?.toLongOrNull() ?: 1L
            records[cid] = ViewOnceRecord(viewedAt = at, viewedByOther = false)
        }
        val pend = prefs.getStringSet("pending:$accountId", emptySet()).orEmpty()
        pendingSync.addAll(pend)
    }

    private fun saveLocal() {
        val ctx = appContext ?: return
        if (accountId.isEmpty()) return
        val prefs = ctx.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
        val viewedSet = records.entries.mapNotNull { (cid, rec) ->
            rec.viewedAt?.let { "$cid:$it" }
        }.toSet()
        prefs.edit()
            .putStringSet("viewed:$accountId", viewedSet)
            .putStringSet("pending:$accountId", pendingSync.toSet())
            .apply()
    }
}

/**
 * Manages active live-location sharing sessions on Android: polls the device's location every 20 seconds,
 * updates the card's `location` and `liveLocation.updatedAt`, and auto-stops on expiry, manual Stop,
 * vault lock, or sign-out.
 */
object LiveLocationManager {
    data class Session(val cardId: String, val vaultId: String, val expiresAt: Long, val job: Job)

    private val sessions = mutableStateMapOf<String, Session>()

    fun isActive(cardId: String): Boolean = sessions.containsKey(cardId)

    fun activeForVault(vaultId: String): List<Session> = sessions.values.filter { it.vaultId == vaultId }

    fun start(cardId: String, vaultId: String, expiresAt: Long, context: Context, model: AppModel) {
        sessions.remove(cardId)?.job?.cancel()
        val appCtx = context.applicationContext
        val job = model.scope.launch {
            try {
                while (isActive) {
                    val now = System.currentTimeMillis()
                    if (now >= expiresAt) {
                        markStopped(cardId, model)
                        break
                    }
                    delay(20_000L)
                    val tick = System.currentTimeMillis()
                    if (tick >= expiresAt) {
                        markStopped(cardId, model)
                        break
                    }
                    val card = model.card(cardId)
                    if (card == null || card.deleted || card.vaultId in model.lockedVaults) break
                    val live = card.liveLocation
                    if (live == null || !live.active) break
                    if (!model.isLiveActive || !hasLocationPermission(appCtx)) continue
                    val nextLoc = runCatching { readCurrentLocation(appCtx, named = false) }.getOrNull() ?: continue
                    val prevLoc = card.location
                    val nextLabel = prevLoc?.label
                    val updatedLoc = CardLocation(nextLoc.lat, nextLoc.lng, nextLabel)
                    val updatedLive = live.copy(updatedAt = tick)
                    runCatching {
                        model.repo.update(cardId, auto = true, undoable = false) { c ->
                            c.with("location", updatedLoc.json).with("liveLocation", updatedLive.json)
                        }
                        model.refresh()
                        model.sync?.schedule(model.scope, 500)
                    }
                }
            } catch (_: CancellationException) {
                // Stopped explicitly
            } finally {
                if (sessions[cardId]?.job == coroutineContext[Job]) {
                    sessions.remove(cardId)
                }
            }
        }
        sessions[cardId] = Session(cardId, vaultId, expiresAt, job)
    }

    fun stop(cardId: String, model: AppModel) {
        sessions.remove(cardId)?.job?.cancel()
        model.scope.launch { markStopped(cardId, model) }
    }

    fun stopForVaults(vaultIds: Set<String>, model: AppModel) {
        if (vaultIds.isEmpty()) return
        val matching = sessions.values.filter { it.vaultId in vaultIds }.map { it.cardId }
        for (cid in matching) {
            sessions.remove(cid)?.job?.cancel()
        }
        // Vault is already locked or being locked, so only cancel the active job; avoid writing into locked keyring.
    }

    fun stopAll(model: AppModel? = null, markCardsStopped: Boolean = false) {
        val all = sessions.values.toList()
        sessions.clear()
        for (s in all) {
            s.job.cancel()
            if (markCardsStopped && model != null) {
                model.scope.launch { markStopped(s.cardId, model) }
            }
        }
    }

    private suspend fun markStopped(cardId: String, model: AppModel) {
        val card = model.card(cardId) ?: return
        if (card.deleted || card.vaultId in model.lockedVaults) return
        val live = card.liveLocation ?: return
        if (!live.active) return
        val now = System.currentTimeMillis()
        runCatching {
            model.repo.update(cardId, auto = true, undoable = false) { c ->
                c.with("liveLocation", live.copy(active = false, updatedAt = now).json)
            }
            model.refresh()
            model.sync?.schedule(model.scope, 300)
        }
    }
}

/** Compact ticking hourglass badge shown inside BubbleMeta when an entry has an expiration timer. */
@Composable
fun DisappearingMark(expiresAt: Long) {
    var now by remember(expiresAt) { mutableLongStateOf(System.currentTimeMillis()) }
    LaunchedEffect(expiresAt) {
        while (true) {
            now = System.currentTimeMillis()
            val rem = expiresAt - now
            if (rem <= 0L) break
            delay(if (rem <= 90_000L) 1_000L else 15_000L)
        }
    }
    val rem = (expiresAt - now).coerceAtLeast(0L)
    Row(
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(2.dp),
        modifier = Modifier.padding(start = 2.dp),
    ) {
        Icon(
            Icons.Outlined.HourglassBottom,
            "Disappears in ${VaultChatSettings.formatCountdown(rem)}",
            Modifier.size(12.dp),
            tint = if (rem <= 60_000L) Theme.alert else Theme.muted,
        )
        Text(
            VaultChatSettings.formatCountdown(rem),
            fontSize = 11.sp,
            color = if (rem <= 60_000L) Theme.alert else Theme.muted,
        )
    }
}

/**
 * What a view-once entry shows, fetched before it counts as opened: from then on the server refuses its photos and
 * videos, so opening first would lose them unseen.
 */
internal class ViewOnceMedia(val photos: Map<String, android.graphics.Bitmap>, val videos: Map<String, java.io.File>) {
    companion object {
        /** Null when any of it can't be fetched. */
        suspend fun load(
            media: List<Doc.Media>,
            photo: suspend (String) -> android.graphics.Bitmap?,
            video: suspend (Doc.Media.Video) -> java.io.File?,
        ): ViewOnceMedia? {
            val photos = mutableMapOf<String, android.graphics.Bitmap>()
            val videos = mutableMapOf<String, java.io.File>()
            for (m in media) when (m) {
                is Doc.Media.Photo -> photos[m.id] = photo(m.id) ?: return null
                is Doc.Media.Video -> videos[m.file.id] = video(m) ?: return null
            }
            return ViewOnceMedia(photos, videos)
        }
    }
}

/**
 * View-once message bubble: hides plaintext/media behind a sealed pill until tapped, fetches what it holds, then counts
 * as opened, shows it once, and says "Opened" from then on.
 */
@OptIn(ExperimentalFoundationApi::class)
@Composable
fun ViewOnceBubbleView(
    card: Card,
    maxWidth: Dp,
    mine: Boolean,
    picked: Boolean,
    picking: Boolean,
    highlighted: Boolean,
    onPick: () -> Unit,
) {
    val model = LocalModel.current
    val rev = ViewOnceState.revision
    val viewedByMe = remember(card.id, rev) { ViewOnceState.isViewedByMe(card.id) }
    val viewedByOther = remember(card.id, rev) { ViewOnceState.isViewedByOther(card.id) }
    var opening by remember(card.id) { mutableStateOf(false) }
    var revealed by remember(card.id) { mutableStateOf<ViewOnceMedia?>(null) }
    // Goes with the bubble, so one scrolled away while it loads hasn't been opened.
    val scope = rememberCoroutineScope()
    var menu by remember { mutableStateOf(false) }

    val media = remember(card.id, card.updatedAt) { Doc.media(card.content) }
    val kindLabel = when {
        media.any { it is Doc.Media.Video } -> "View-once video"
        media.isNotEmpty() -> "View-once photo"
        Doc.files(card.content).any { it.isAudio } -> "View-once voice"
        else -> "View-once message"
    }
    // Alone in a space, it's for oneself to open.
    val shared = (model.vault(card.vaultId)?.members ?: 1) > 1
    val isSender = shared && (card.author == null || SpacePresence.isOwnAuthor(card.author?.id, model.accountId, model.vault(card.vaultId)))
    val consumed = if (isSender) false else viewedByMe
    val subtitle = when {
        isSender && viewedByOther -> "Opened"
        isSender -> "Sent · View once"
        consumed -> "Opened"
        opening -> "Loading…"
        else -> "Tap to view once"
    }
    val canOpen = !isSender && !consumed
    val shape = RoundedCornerShape(16.dp)
    val bg = when {
        picked -> Theme.accentSoft
        mine -> Theme.accent.copy(alpha = 0.10f)
        else -> Theme.surface
    }
    val border = when {
        picked || highlighted -> Theme.accent
        mine -> Theme.accent.copy(alpha = 0.28f)
        else -> Theme.line
    }

    Box(Modifier.widthIn(min = 180.dp, max = maxWidth)) {
        Column(
            Modifier
                .clip(shape)
                .background(bg)
                .border(if (picked || highlighted) 2.dp else 1.dp, border, shape)
                .onRightClick(card.id) { menu = true }
                .combinedClickable(
                    onClick = {
                        when {
                            picking -> onPick()
                            canOpen -> if (!opening) {
                                opening = true
                                scope.launch {
                                    val loaded = ViewOnceMedia.load(
                                        media,
                                        photo = { Attachments.bitmap(it, model, 1600) },
                                        video = { Attachments.fileFor(it.file.id, it.file.name, model) },
                                    )
                                    ensureActive()
                                    opening = false
                                    // Deleted, or its space locked, meanwhile: it hasn't been seen.
                                    val now = model.card(card.id)
                                    if (now == null || now.deleted || now.vaultId in model.lockedVaults) return@launch
                                    if (loaded == null) {
                                        model.say("Couldn’t load media. Check your connection and try again.")
                                        return@launch
                                    }
                                    // Before it's shown, so closing or crashing never allows a second look.
                                    ViewOnceState.consume(card.id, model)
                                    revealed = loaded
                                }
                            }
                            isSender -> model.say("View-once entries can only be opened by recipients.")
                            else -> model.say("This view-once message has already been opened.")
                        }
                    },
                    onLongClick = onPick,
                )
                .padding(horizontal = 12.dp, vertical = 10.dp),
            verticalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                Box(
                    Modifier
                        .size(34.dp)
                        .clip(CircleShape)
                        .background(if (consumed || viewedByOther) Theme.sunken else Theme.accentSoft),
                    contentAlignment = Alignment.Center,
                ) {
                    Icon(
                        if (consumed || viewedByOther) Icons.Outlined.VisibilityOff else Icons.Outlined.Visibility,
                        null,
                        Modifier.size(18.dp),
                        tint = if (consumed || viewedByOther) Theme.muted else Theme.accent,
                    )
                }
                Column(Modifier.weight(1f, fill = false)) {
                    Text(
                        kindLabel,
                        fontSize = 14.5.sp,
                        fontWeight = FontWeight.SemiBold,
                        color = if (consumed) Theme.muted else Theme.text,
                    )
                    Text(
                        subtitle,
                        fontSize = 12.sp,
                        color = if (canOpen) Theme.accent else Theme.muted,
                    )
                }
            }
            Row(
                Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.End,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                val exp = card.effectiveExpiresAt(model.vault(card.vaultId)?.chat)
                if (exp != null) DisappearingMark(exp)
                Text(
                    formatMillis(card.createdAt, date = null),
                    Modifier.padding(start = 6.dp),
                    fontSize = 11.sp,
                    color = Theme.muted,
                )
            }
        }
        // Restrict context menu on view-once entries to Delete only (never Copy, Forward, Share, Schedule, Pin).
        if (menu) {
            androidx.compose.material3.DropdownMenu(expanded = true, onDismissRequest = { menu = false }, containerColor = Theme.raised) {
                if (model.canManage(card) && !card.deleted) {
                    androidx.compose.material3.DropdownMenuItem(
                        text = { Text("Delete", color = Theme.alert) },
                        leadingIcon = { Icon(Icons.Outlined.Delete, null, tint = Theme.alert) },
                        onClick = {
                            menu = false
                            model.scrubAndDeleteCard(card.id)
                        },
                    )
                }
            }
        }
    }

    revealed?.let { ViewOnceRevealDialog(card = card, loaded = it, onClose = { revealed = null }) }
}

/** One-time modal that renders a view-once message's text, photos, videos, or files, then permanently closes. */
@Composable
private fun ViewOnceRevealDialog(card: Card, loaded: ViewOnceMedia, onClose: () -> Unit) {
    Dialog(
        onDismissRequest = onClose,
        properties = DialogProperties(usePlatformDefaultWidth = false, decorFitsSystemWindows = false),
    ) {
        SyncDialogSystemBars()
        Column(
            Modifier
                .fillMaxSize()
                .background(Theme.bg)
                .padding(top = statusBarTop(), bottom = 20.dp, start = 16.dp, end = 16.dp),
        ) {
            Row(
                Modifier.fillMaxWidth().padding(vertical = 8.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    Icon(Icons.Outlined.Visibility, null, tint = Theme.accent)
                    Column {
                        Text("View once", fontWeight = FontWeight.SemiBold, fontSize = 16.sp, color = Theme.text)
                        Text("This will disappear when closed.", fontSize = 12.sp, color = Theme.muted)
                    }
                }
                IconButton(onClick = onClose) {
                    Icon(Icons.Outlined.Close, "Close", tint = Theme.text)
                }
            }
            HorizontalDivider(color = Theme.line)
            Column(
                Modifier
                    .weight(1f)
                    .fillMaxWidth()
                    .verticalScroll(rememberScrollState())
                    .padding(vertical = 16.dp),
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                if (card.title.isNotBlank()) {
                    Text(card.title, fontSize = 19.sp, fontWeight = FontWeight.SemiBold, color = Theme.text)
                }
                val plain = remember(card.id, card.updatedAt) { Doc.plainText(card.content) }
                if (plain.isNotBlank()) {
                    Text(plain, fontSize = 16.sp, lineHeight = 23.sp, color = Theme.text)
                }
                val media = remember(card.id, card.updatedAt) { Doc.media(card.content) }
                val files = remember(card.id, card.updatedAt) { Doc.files(card.content).filterNot { it.isVideo } }
                for (m in media) {
                    when (m) {
                        is Doc.Media.Photo -> {
                            Box(
                                Modifier
                                    .fillMaxWidth()
                                    .heightIn(min = 180.dp, max = 620.dp)
                                    .clip(RoundedCornerShape(12.dp))
                                    .background(Theme.sunken),
                                contentAlignment = Alignment.Center,
                            ) {
                                loaded.photos[m.id]?.let { b ->
                                    androidx.compose.foundation.Image(
                                        bitmap = b.asImageBitmap(),
                                        contentDescription = "View-once photo",
                                        contentScale = androidx.compose.ui.layout.ContentScale.Fit,
                                        modifier = Modifier.fillMaxWidth(),
                                    )
                                }
                            }
                        }
                        is Doc.Media.Video -> {
                            Box(
                                Modifier
                                    .fillMaxWidth()
                                    .height(260.dp)
                                    .clip(RoundedCornerShape(12.dp))
                                    .background(Color.Black),
                                contentAlignment = Alignment.Center,
                            ) {
                                loaded.videos[m.file.id]?.let { f ->
                                    androidx.compose.ui.viewinterop.AndroidView(
                                        factory = { ctx ->
                                            android.widget.VideoView(ctx).apply {
                                                setVideoPath(f.absolutePath)
                                                setOnPreparedListener { mp ->
                                                    mp.isLooping = true
                                                    start()
                                                }
                                            }
                                        },
                                        modifier = Modifier.fillMaxSize(),
                                    )
                                }
                            }
                        }
                    }
                }
                for (f in files) {
                    Row(
                        Modifier
                            .fillMaxWidth()
                            .clip(RoundedCornerShape(10.dp))
                            .background(Theme.sunken)
                            .padding(horizontal = 12.dp, vertical = 10.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        Icon(Icons.Outlined.Description, null, tint = Theme.muted)
                        Column(Modifier.weight(1f)) {
                            Text(f.name, fontSize = 14.sp, fontWeight = FontWeight.Medium, color = Theme.text, maxLines = 1, overflow = TextOverflow.Ellipsis)
                            Text(Attachments.size(f.size ?: 0L), fontSize = 12.sp, color = Theme.muted)
                        }
                    }
                }
            }
            Button(onClick = onClose, modifier = Modifier.fillMaxWidth()) {
                Text("Close")
            }
        }
    }
}

/** Live location card rendered inside a chat bubble, showing pulsing live status, countdown, coordinates, and Stop button. */
@Composable
fun LiveLocationBubbleView(card: Card, loc: CardLocation, live: LiveLocation) {
    val model = LocalModel.current
    var now by remember(card.id, live.expiresAt, live.active) { mutableLongStateOf(System.currentTimeMillis()) }
    val active = live.active && live.expiresAt > now
    LaunchedEffect(card.id, live.expiresAt, live.active) {
        while (live.active && System.currentTimeMillis() < live.expiresAt) {
            now = System.currentTimeMillis()
            delay(5_000L)
        }
        now = System.currentTimeMillis()
    }
    val pulse = if (active) {
        rememberInfiniteTransition(label = "liveLoc").animateFloat(
            initialValue = 1f,
            targetValue = 0.35f,
            animationSpec = infiniteRepeatable(tween(800, easing = FastOutSlowInEasing), RepeatMode.Reverse),
            label = "liveDot",
        ).value
    } else 0.5f
    val isMine = card.author == null || SpacePresence.isOwnAuthor(card.author?.id, model.accountId, model.vault(card.vaultId))
    val remaining = (live.expiresAt - now).coerceAtLeast(0L)

    Column(
        Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(12.dp))
            .background(if (active) OnlineGreen.copy(alpha = 0.10f) else Theme.sunken)
            .border(1.dp, if (active) OnlineGreen.copy(alpha = 0.45f) else Theme.line, RoundedCornerShape(12.dp))
            .clickable { model.showOnMap(loc.place, card.id) }
            .padding(10.dp),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            Box(
                Modifier
                    .size(10.dp)
                    .graphicsLayer { alpha = if (active) pulse else 0.5f }
                    .clip(CircleShape)
                    .background(if (active) OnlineGreen else Theme.muted),
            )
            Column(Modifier.weight(1f)) {
                Text(
                    if (active) "Live location" else "Live location ended",
                    fontSize = 13.5.sp,
                    fontWeight = FontWeight.SemiBold,
                    color = if (active) OnlineGreen else Theme.muted,
                )
                Text(
                    loc.displayName,
                    fontSize = 12.sp,
                    color = Theme.text,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
            if (active) {
                Text(
                    VaultChatSettings.formatCountdown(remaining),
                    fontSize = 12.sp,
                    fontWeight = FontWeight.SemiBold,
                    color = OnlineGreen,
                )
            }
        }
        Row(
            Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Text(
                "View on map",
                fontSize = 12.sp,
                fontWeight = FontWeight.SemiBold,
                color = Theme.accent,
                modifier = Modifier
                    .clip(RoundedCornerShape(6.dp))
                    .clickable { model.showOnMap(loc.place, card.id) }
                    .padding(horizontal = 6.dp, vertical = 3.dp),
            )
            if (active && isMine && !model.viewOnly) {
                Spacer(Modifier.weight(1f))
                Text(
                    "Stop sharing",
                    fontSize = 12.sp,
                    fontWeight = FontWeight.SemiBold,
                    color = Theme.alert,
                    modifier = Modifier
                        .clip(RoundedCornerShape(6.dp))
                        .background(Theme.alert.copy(alpha = 0.10f))
                        .clickable {
                            LiveLocationManager.stop(card.id, model)
                            model.say("Stopped sharing live location")
                        }
                        .padding(horizontal = 8.dp, vertical = 3.dp),
                )
            }
        }
    }
}

/** Banner displayed under the chat header while one or more members are sharing live location in this space. */
@Composable
fun LiveLocationBanner(vaultId: String, cards: List<Card>) {
    val model = LocalModel.current
    var now by remember(vaultId) { mutableLongStateOf(System.currentTimeMillis()) }
    val activeCards = remember(cards, now) {
        cards.filter { it.isActiveLiveLocation(now) && it.location != null }
    }
    LaunchedEffect(vaultId, activeCards.isNotEmpty()) {
        while (activeCards.isNotEmpty()) {
            now = System.currentTimeMillis()
            delay(5_000L)
        }
    }
    if (activeCards.isEmpty()) return
    val lead = activeCards.first()
    val live = lead.liveLocation ?: return
    val loc = lead.location ?: return
    val vault = model.vault(vaultId)
    val ownActive = activeCards.firstOrNull { c ->
        c.author == null || SpacePresence.isOwnAuthor(c.author?.id, model.accountId, vault)
    }
    val rem = (live.expiresAt - now).coerceAtLeast(0L)
    val who = when {
        activeCards.size > 1 -> "${activeCards.size} people sharing live location"
        ownActive?.id == lead.id -> "Sharing your live location"
        else -> "${lead.author?.name ?: "Someone"} is sharing live location"
    }
    Row(
        Modifier
            .fillMaxWidth()
            .padding(horizontal = 12.dp, vertical = 4.dp)
            .clip(RoundedCornerShape(10.dp))
            .background(OnlineGreen.copy(alpha = 0.12f))
            .border(1.dp, OnlineGreen.copy(alpha = 0.35f), RoundedCornerShape(10.dp))
            .clickable { model.showOnMap(loc.place, lead.id) }
            .padding(horizontal = 10.dp, vertical = 7.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Icon(Icons.Outlined.MyLocation, null, Modifier.size(16.dp), tint = OnlineGreen)
        Column(Modifier.weight(1f)) {
            Text(who, fontSize = 12.5.sp, fontWeight = FontWeight.SemiBold, color = Theme.text, maxLines = 1, overflow = TextOverflow.Ellipsis)
            Text("${VaultChatSettings.formatCountdown(rem)} left · Tap to view on map", fontSize = 11.5.sp, color = Theme.muted)
        }
        if (ownActive != null && !model.viewOnly) {
            Text(
                "Stop",
                fontSize = 12.sp,
                fontWeight = FontWeight.SemiBold,
                color = Theme.alert,
                modifier = Modifier
                    .clip(RoundedCornerShape(8.dp))
                    .background(Theme.alert.copy(alpha = 0.12f))
                    .clickable {
                        LiveLocationManager.stop(ownActive.id, model)
                        model.say("Stopped sharing live location")
                    }
                    .padding(horizontal = 10.dp, vertical = 5.dp),
            )
        }
    }
}

/**
 * Compact Room Info sheet opened directly from the chat header (`N members` / title / info button) without leaving
 * the chat: displays online members, quick notifications toggle, copy invite link, Photos/Files/Map shortcuts, and
 * full Space Settings button.
 */
@Composable
fun RoomInfoSheet(
    vault: Vault,
    presence: SpacePresenceResponse?,
    members: List<SpaceMemberItem>,
    onDismiss: () -> Unit,
    onOpenNotify: () -> Unit,
    onOpenSettings: () -> Unit,
) {
    val model = LocalModel.current
    val context = LocalContext.current
    var inviteUrl by remember(vault.id) { mutableStateOf<String?>(null) }
    var loadingInvite by remember(vault.id) { mutableStateOf(false) }

    LaunchedEffect(vault.id, vault.isAdmin) {
        if (!vault.isAdmin || vault.isWithheld) return@LaunchedEffect
        loadingInvite = true
        runCatching {
            val links = model.api.vaultInviteLinks(vault.id)
            val first = links.firstOrNull { (it.expiresAt ?: Long.MAX_VALUE) > System.currentTimeMillis() }
            if (first != null) inviteUrl = "${model.api.site.trimEnd('/')}/join/${first.token}"
        }
        loadingInvite = false
    }

    val onlineIds = remember(presence) {
        presence?.members.orEmpty().filter { it.online == true }.map { it.id }.toSet()
    }
    val silenced = vault.notify?.isMuted() == true
    val autoDel = vault.chat?.autoDeleteSeconds ?: 0

    Sheet(dismiss = onDismiss) {
        Column(
            Modifier
                .fillMaxWidth()
                .verticalScroll(rememberScrollState())
                .padding(horizontal = 18.dp, vertical = 8.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                SpaceAvatar(vault = vault, fallbackIcon = Icons.Outlined.ChatBubbleOutline, size = 44.dp, online = onlineIds.any { it != model.accountId })
                Column(Modifier.weight(1f)) {
                    Text(vault.name, fontSize = 18.sp, fontWeight = FontWeight.SemiBold, color = Theme.text)
                    val memberCount = maxOf(members.size, vault.members ?: 1)
                    val onlineCount = onlineIds.size
                    val meta = buildList {
                        add(if (memberCount == 1) "1 member" else "$memberCount members")
                        if (onlineCount > 0) add("$onlineCount online")
                        if (autoDel > 0) add("Auto-delete ${VaultChatSettings.formatDuration(autoDel)}")
                    }.joinToString(" · ")
                    Text(meta, fontSize = 12.5.sp, color = Theme.muted)
                }
            }

            vault.chat?.description?.takeIf { it.isNotBlank() }?.let { desc ->
                Text(desc, fontSize = 13.5.sp, color = Theme.text)
            }

            // Quick action pills
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                RoomQuickAction(
                    icon = if (silenced) Icons.Outlined.NotificationsOff else Icons.Outlined.Notifications,
                    label = if (silenced) "Muted" else "Notify",
                    modifier = Modifier.weight(1f),
                    onClick = { onDismiss(); onOpenNotify() },
                )
                RoomQuickAction(
                    icon = Icons.Outlined.Photo,
                    label = "Photos",
                    modifier = Modifier.weight(1f),
                    onClick = {
                        onDismiss()
                        model.page = Page.Photos(StreamFilter(vaultId = vault.id))
                    },
                )
                RoomQuickAction(
                    icon = Icons.AutoMirrored.Outlined.InsertDriveFile,
                    label = "Files",
                    modifier = Modifier.weight(1f),
                    onClick = {
                        onDismiss()
                        model.page = Page.Files(StreamFilter(vaultId = vault.id))
                    },
                )
                RoomQuickAction(
                    icon = Icons.Outlined.Map,
                    label = "Map",
                    modifier = Modifier.weight(1f),
                    onClick = {
                        onDismiss()
                        model.page = Page.Map(StreamFilter(vaultId = vault.id))
                    },
                )
            }

            if (inviteUrl != null) {
                Row(
                    Modifier
                        .fillMaxWidth()
                        .clip(RoundedCornerShape(10.dp))
                        .background(Theme.sunken)
                        .clickable {
                            val cm = context.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
                            cm.setPrimaryClip(ClipData.newPlainText("Invite link", inviteUrl))
                            model.say("Copied invite link")
                        }
                        .padding(horizontal = 12.dp, vertical = 10.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Icon(Icons.Outlined.Link, null, Modifier.size(18.dp), tint = Theme.accent)
                    Text(inviteUrl!!, Modifier.weight(1f), fontSize = 12.5.sp, color = Theme.text, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    Icon(Icons.Outlined.ContentCopy, "Copy invite link", Modifier.size(16.dp), tint = Theme.muted)
                }
            } else if (loadingInvite) {
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    CircularProgressIndicator(Modifier.size(14.dp), strokeWidth = 1.5.dp)
                    Text("Checking invite links…", fontSize = 12.sp, color = Theme.muted)
                }
            }

            if (members.isNotEmpty()) {
                HorizontalDivider(color = Theme.line)
                Text("MEMBERS", fontSize = 11.sp, fontWeight = FontWeight.SemiBold, color = Theme.muted)
                val sorted = remember(members, onlineIds) {
                    members.sortedWith(compareByDescending<SpaceMemberItem> { it.id in onlineIds }.thenBy { it.name.lowercase() })
                }
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    for (m in sorted) {
                        val isOnline = m.id in onlineIds
                        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                            PersonAvatar(m.id, m.name, null, size = 32.dp, online = isOnline)
                            Column(Modifier.weight(1f)) {
                                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                                    Text(
                                        if (m.isYou) "${m.name} (you)" else m.name,
                                        fontSize = 14.sp,
                                        fontWeight = FontWeight.Medium,
                                        color = Theme.text,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                    )
                                    if (m.anonymous) {
                                        Text(
                                            "alias",
                                            Modifier.clip(RoundedCornerShape(6.dp)).background(Theme.sunken).padding(horizontal = 5.dp, vertical = 1.dp),
                                            fontSize = 10.5.sp, lineHeight = 14.sp,
                                            color = Theme.muted,
                                        )
                                    }
                                }
                                Text(
                                    if (isOnline) "online" else m.handle.takeIf { it.isNotBlank() }?.let { "@$it" }.orEmpty(),
                                    fontSize = 11.5.sp,
                                    color = if (isOnline) OnlineGreen else Theme.muted,
                                )
                            }
                        }
                    }
                }
            }

            HorizontalDivider(color = Theme.line)
            OutlinedButton(
                onClick = { onDismiss(); onOpenSettings() },
                modifier = Modifier.fillMaxWidth(),
            ) {
                Icon(Icons.Outlined.Settings, null, Modifier.size(16.dp))
                Spacer(Modifier.width(6.dp))
                Text("Space settings")
            }
            Spacer(Modifier.height(6.dp))
        }
    }
}

@Composable
private fun RoomQuickAction(
    icon: androidx.compose.ui.graphics.vector.ImageVector,
    label: String,
    modifier: Modifier = Modifier,
    onClick: () -> Unit,
) {
    Column(
        modifier
            .clip(RoundedCornerShape(10.dp))
            .background(Theme.sunken)
            .clickable(onClick = onClick)
            .padding(vertical = 8.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(3.dp),
    ) {
        Icon(icon, label, Modifier.size(18.dp), tint = Theme.text)
        Text(label, fontSize = 11.5.sp, color = Theme.text, maxLines = 1)
    }
}

/**
 * GIF picker tab inside `EmojiStickerTray`: trending + debounced search via `/api/gifs/trending` & `/api/gifs/search`,
 * plus a direct GIF URL fallback when the server has no GIF provider key configured.
 */
@Composable
fun GifPickerPane(
    onPickGif: (GifItem) -> Unit,
    modifier: Modifier = Modifier,
) {
    val model = LocalModel.current
    var query by remember { mutableStateOf("") }
    var items by remember { mutableStateOf<List<GifItem>>(emptyList()) }
    var configured by remember { mutableStateOf(true) }
    var provider by remember { mutableStateOf<String?>(null) }
    var loading by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    var directUrl by remember { mutableStateOf("") }
    // Where the next page starts, for the words it was given for.
    var next by remember(query) { mutableStateOf<String?>(null) }
    var loadingMore by remember(query) { mutableStateOf(false) }
    val scope = rememberCoroutineScope()

    fun loadMore() {
        val pos = next ?: return
        if (loadingMore) return
        val asked = query
        loadingMore = true
        scope.launch {
            // What's already here stays when the next page can't be had.
            val res = runCatching { asked.trim().let { if (it.isEmpty()) model.api.trendingGifs(pos, 24) else model.api.searchGifs(it, pos, 24) } }.getOrNull()
            if (query != asked) return@launch
            if (res != null) {
                items = (items + res.items).distinctBy { it.id }
                next = res.next
            }
            loadingMore = false
        }
    }

    LaunchedEffect(query) {
        val q = query.trim()
        if (q.isNotEmpty()) delay(280)
        loading = true
        error = null
        try {
            val res = if (q.isEmpty()) model.api.trendingGifs(limit = 24) else model.api.searchGifs(q, limit = 24)
            configured = res.configured
            provider = res.provider
            items = res.items.distinctBy { it.id }
            next = res.next
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            // Not the GIFs of the words before.
            items = emptyList()
            error = e.message ?: "Could not load GIFs."
        } finally {
            loading = false
        }
    }

    Column(modifier.fillMaxSize().padding(horizontal = 8.dp, vertical = 6.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
        if (configured) {
            Row(
                Modifier
                    .fillMaxWidth()
                    .height(34.dp)
                    .clip(RoundedCornerShape(999.dp))
                    .background(Theme.sunken)
                    .padding(horizontal = 10.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                Icon(Icons.Outlined.Search, null, Modifier.size(15.dp), tint = Theme.muted)
                BasicTextField(
                    value = query,
                    onValueChange = { query = it },
                    singleLine = true,
                    textStyle = TextStyle(color = Theme.text, fontSize = 13.5.sp),
                    cursorBrush = SolidColor(Theme.accent),
                    modifier = Modifier.weight(1f),
                    decorationBox = { inner ->
                        if (query.isEmpty()) Text("Search GIFs…", fontSize = 13.5.sp, color = Theme.muted)
                        inner()
                    },
                )
                if (query.isNotEmpty()) {
                    Icon(Icons.Outlined.Close, "Clear search", Modifier.size(15.dp).clickable { query = "" }, tint = Theme.muted)
                }
            }
        }

        when {
            !configured -> {
                Column(
                    Modifier.weight(1f).fillMaxWidth().padding(12.dp),
                    verticalArrangement = Arrangement.Center,
                    horizontalAlignment = Alignment.CenterHorizontally,
                ) {
                    Text("GIF search is not configured on this server.", fontSize = 13.sp, color = Theme.muted, textAlign = TextAlign.Center)
                    Spacer(Modifier.height(8.dp))
                    OutlinedTextField(
                        value = directUrl,
                        onValueChange = { directUrl = it },
                        placeholder = { Text("Paste a GIF URL (Tenor / Giphy / Klipy)") },
                        singleLine = true,
                        modifier = Modifier.fillMaxWidth(),
                    )
                    Spacer(Modifier.height(6.dp))
                    Button(
                        onClick = {
                            val u = directUrl.trim()
                            if (u.startsWith("https://")) {
                                onPickGif(GifItem(id = u, title = "GIF", previewUrl = u, url = u))
                                directUrl = ""
                            }
                        },
                        enabled = directUrl.trim().startsWith("https://"),
                    ) {
                        Text("Send GIF")
                    }
                }
            }
            loading && items.isEmpty() -> {
                Box(Modifier.weight(1f).fillMaxWidth(), contentAlignment = Alignment.Center) {
                    CircularProgressIndicator(Modifier.size(22.dp), strokeWidth = 2.dp)
                }
            }
            error != null && items.isEmpty() -> {
                Box(Modifier.weight(1f).fillMaxWidth(), contentAlignment = Alignment.Center) {
                    Text(error!!, fontSize = 12.5.sp, color = Theme.muted, textAlign = TextAlign.Center)
                }
            }
            items.isEmpty() -> {
                Box(Modifier.weight(1f).fillMaxWidth(), contentAlignment = Alignment.Center) {
                    Text(if (query.isBlank()) "No trending GIFs right now." else "No GIFs match “${query.trim()}”.", fontSize = 12.5.sp, color = Theme.muted)
                }
            }
            else -> {
                LazyVerticalGrid(
                    columns = GridCells.Fixed(2),
                    modifier = Modifier.weight(1f),
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                    verticalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    items(items, key = { it.id }) { gif ->
                        GifGridTile(gif = gif, onClick = { onPickGif(gif) })
                    }
                    if (next != null) item(span = { GridItemSpan(maxLineSpan) }) {
                        TextButton(onClick = ::loadMore, enabled = !loadingMore) { Text(if (loadingMore) "Loading…" else "Load more") }
                    }
                }
                provider?.let { p ->
                    Text(
                        "Powered by ${p.replaceFirstChar { it.uppercase() }}",
                        fontSize = 10.5.sp,
                        color = Theme.muted,
                        modifier = Modifier.align(Alignment.End),
                    )
                }
            }
        }
    }
}

@Composable
private fun GifGridTile(gif: GifItem, onClick: () -> Unit) {
    val picture by produceState<android.graphics.drawable.Drawable?>(null, gif.previewUrl) {
        value = WebImages.drawable(gif.previewUrl)
    }
    val context = LocalContext.current
    val still = remember(context) {
        runCatching { android.provider.Settings.Global.getFloat(context.contentResolver, android.provider.Settings.Global.ANIMATOR_DURATION_SCALE, 1f) == 0f }.getOrDefault(false)
    }
    val active = rememberAppAnimationsActive() && !still
    (picture as? android.graphics.drawable.AnimatedImageDrawable)?.let { moving ->
        LaunchedEffect(moving, active) { if (active) moving.start() else moving.stop() }
        DisposableEffect(moving) { onDispose { moving.stop() } }
    }
    val ratio = (gif.width.toFloat() / maxOf(1, gif.height).toFloat()).coerceIn(0.75f, 2.0f)
    Box(
        Modifier
            .fillMaxWidth()
            .aspectRatio(ratio)
            .clip(RoundedCornerShape(10.dp))
            .background(Theme.sunken)
            .clickable(onClickLabel = "Send GIF", onClick = onClick)
            .semantics { contentDescription = gif.title },
        contentAlignment = Alignment.Center,
    ) {
        val shown = picture
        if (shown != null) {
            AndroidView(
                factory = { android.widget.ImageView(it).apply { scaleType = android.widget.ImageView.ScaleType.CENTER_CROP } },
                modifier = Modifier.fillMaxSize(),
                update = { if (it.drawable !== shown) it.setImageDrawable(shown) },
            )
        } else {
            Text("GIF", fontSize = 11.sp, color = Theme.muted)
        }
        Box(
            Modifier
                .align(Alignment.BottomStart)
                .padding(5.dp)
                .clip(RoundedCornerShape(4.dp))
                .background(Color.Black.copy(alpha = 0.55f))
                .padding(horizontal = 4.dp, vertical = 1.dp),
        ) {
            Text("GIF", fontSize = 9.5.sp, fontWeight = FontWeight.Bold, color = Color.White)
        }
    }
}

/**
 * Shareable folder invite links section embedded in `FolderPage` (`Vaults.kt`): lets the user create, copy, and
 * revoke `/join-folder/:token` invite links for eligible spaces in the folder.
 */
@Composable
fun ShareFolderSection(folder: ChatFolder) {
    val model = LocalModel.current
    val context = LocalContext.current
    var links by remember(folder.id) { mutableStateOf<List<FolderInviteLink>>(emptyList()) }
    var loading by remember(folder.id) { mutableStateOf(false) }
    var busy by remember(folder.id) { mutableStateOf(false) }
    var role by remember(folder.id) { mutableStateOf("editor") }

    val eligibleIds = remember(folder.vaultIds, model.vaults, model.accountId) {
        folder.vaultIds.filter { vid ->
            val v = model.vault(vid) ?: return@filter false
            v.isAdmin && !v.isPrivate && !v.isEncrypted && !v.isWithheld && !v.hidden &&
                v.members_need_pin != true &&
                !v.id.startsWith("vault-") && !v.id.startsWith("diary-") &&
                !v.id.startsWith("notes-") && !v.id.startsWith("reports-") &&
                !v.isDefault(model.accountId) && !v.isQuickNotes(model.accountId) &&
                !v.isDiary(model.accountId) && !v.isReports(model.accountId)
        }
    }

    LaunchedEffect(folder.id) {
        loading = true
        runCatching {
            val all = model.api.folderInviteLinks()
            links = all.filter { it.name == folder.name || it.vaultIds.any { id -> id in folder.vaultIds } }
        }
        loading = false
    }

    FormSection("Share folder") {
        val skipped = folder.vaultIds.size - eligibleIds.size
        FormText(
            if (eligibleIds.isEmpty()) "Only unlocked, non-private spaces you admin can be shared in a folder link."
            else buildString {
                append("Create a link that invites people to ${eligibleIds.size} ${if (eligibleIds.size == 1) "space" else "spaces"} and creates this folder for them.")
                if (skipped > 0) append(" ($skipped built-in, private, or non-admin ${if (skipped == 1) "space" else "spaces"} excluded.)")
            },
        )
        FormDivider()
        ChoiceRow("People joining", FolderInviteWords.role(role)) { close ->
            for (choice in listOf("editor", "viewer")) {
                MenuCheck(FolderInviteWords.role(choice), role == choice) { close(); role = choice }
            }
        }
        FormDivider()
        FormButton(
            if (busy) "Creating link…" else "Create invite link",
            enabled = eligibleIds.isNotEmpty() && !busy,
        ) {
            busy = true
            model.scope.launch {
                try {
                    val res = model.api.createFolderInviteLink(folder.name, eligibleIds, role)
                    links = res.links.filter { it.name == folder.name || it.vaultIds.any { id -> id in folder.vaultIds } }
                    val url = "${model.api.site.trimEnd('/')}/join-folder/${res.link.token}"
                    val cm = context.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
                    cm.setPrimaryClip(ClipData.newPlainText("Folder invite link", url))
                    model.say("Folder invite link copied")
                } catch (e: Exception) {
                    model.say(e.message ?: "Could not create folder link.")
                } finally {
                    busy = false
                }
            }
        }
        if (loading) {
            FormText("Loading existing links…")
        } else {
            for (link in links) {
                FormDivider()
                val url = "${model.api.site.trimEnd('/')}/join-folder/${link.token}"
                Row(
                    Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 10.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Column(Modifier.weight(1f)) {
                        Text(link.name, fontSize = 14.sp, fontWeight = FontWeight.Medium, color = Theme.text, maxLines = 1, overflow = TextOverflow.Ellipsis)
                        Text("${link.vaultIds.size} ${if (link.vaultIds.size == 1) "space" else "spaces"} · ${FolderInviteWords.role(link.role)} · ${FolderInviteWords.used(link)}", fontSize = 12.sp, color = Theme.muted)
                    }
                    IconButton(onClick = {
                        val cm = context.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
                        cm.setPrimaryClip(ClipData.newPlainText("Folder invite link", url))
                        model.say("Copied folder invite link")
                    }) {
                        Icon(Icons.Outlined.ContentCopy, "Copy link", Modifier.size(18.dp), tint = Theme.accent)
                    }
                    IconButton(onClick = {
                        model.scope.launch {
                            runCatching {
                                val next = model.api.revokeFolderInviteLink(link.token)
                                links = next.filter { it.name == folder.name || it.vaultIds.any { id -> id in folder.vaultIds } }
                                model.say("Revoked folder link")
                            }.onFailure { model.say(it.message ?: "Could not revoke link.") }
                        }
                    }) {
                        Icon(Icons.Outlined.Delete, "Revoke link", Modifier.size(18.dp), tint = Theme.alert)
                    }
                }
            }
        }
    }
}

/** Deep-link dialog for `/join-folder/:token` that previews the spaces and lets the user join the bundle in one tap. */
@Composable
fun JoinFolderDialog(token: String, onDismiss: () -> Unit) {
    val model = LocalModel.current
    var preview by remember(token) { mutableStateOf<FolderInvitePreview?>(null) }
    var error by remember(token) { mutableStateOf<String?>(null) }
    var joining by remember(token) { mutableStateOf(false) }

    LaunchedEffect(token) {
        error = null
        preview = null
        runCatching { model.api.previewFolderInvite(token) }
            .onSuccess { preview = it }
            .onFailure { error = it.message ?: "This folder invite link is invalid or expired." }
    }

    AlertDialog(
        onDismissRequest = { if (!joining) onDismiss() },
        containerColor = Theme.raised,
        icon = { Icon(Icons.Outlined.Folder, null, tint = Theme.accent) },
        title = { Text(preview?.name ?: "Join folder") },
        text = {
            when {
                error != null -> Text(error!!, color = Theme.alert)
                preview == null -> Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                    CircularProgressIndicator(Modifier.size(18.dp), strokeWidth = 2.dp)
                    Text("Loading folder invite…", color = Theme.muted)
                }
                else -> {
                    val p = preview!!
                    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                        Text("${p.inviterName} invited you to join ${p.spaces.size} ${if (p.spaces.size == 1) "space" else "spaces"} · ${FolderInviteWords.role(p.role)}", color = Theme.text, fontSize = 13.5.sp)
                        Column(Modifier.heightIn(max = 220.dp).verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                            for (s in p.spaces) {
                                Row(
                                    Modifier.fillMaxWidth().clip(RoundedCornerShape(8.dp)).background(Theme.sunken).padding(horizontal = 10.dp, vertical = 7.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                ) {
                                    Text(s.name, Modifier.weight(1f), fontSize = 13.5.sp, fontWeight = FontWeight.Medium, color = Theme.text)
                                    Text("${s.membersCount} ${if (s.membersCount == 1) "member" else "members"}", fontSize = 11.5.sp, color = Theme.muted)
                                }
                            }
                        }
                        FolderInviteWords.limits(p)?.let { Text(it, fontSize = 12.sp, color = Theme.muted) }
                    }
                }
            }
        },
        confirmButton = {
            if (preview != null) {
                Button(
                    enabled = !joining,
                    onClick = {
                        joining = true
                        model.scope.launch {
                            try {
                                val res = model.api.acceptFolderInvite(token)
                                model.sync?.sync()
                                if (res.folder.id != dev.notesapp.core.FolderTab.ALL &&
                                    model.chatFolders.none { it.id == res.folder.id || it.name.equals(res.folder.name, ignoreCase = true) }
                                ) {
                                    model.saveChatFolders(model.chatFolders + res.folder)
                                }
                                val count = res.joinedVaultIds.size + res.alreadyMemberVaultIds.size
                                model.say("Joined folder “${res.folder.name}” ($count ${if (count == 1) "space" else "spaces"})")
                                onDismiss()
                            } catch (e: Exception) {
                                error = e.message ?: "Could not join folder."
                                joining = false
                            }
                        }
                    },
                ) {
                    Text(if (joining) "Joining…" else "Join folder")
                }
            }
        },
        dismissButton = {
            TextButton(enabled = !joining, onClick = onDismiss) { Text("Close") }
        },
    )
}
