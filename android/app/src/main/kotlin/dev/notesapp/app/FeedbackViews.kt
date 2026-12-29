package dev.notesapp.app

import android.app.NotificationManager
import android.content.Context
import android.content.res.Configuration
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Paint
import android.net.ConnectivityManager
import android.os.Build
import android.util.Base64
import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.PickVisualMediaRequest
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.gestures.drag
import androidx.compose.foundation.horizontalScroll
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
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.Undo
import androidx.compose.material.icons.outlined.AddPhotoAlternate
import androidx.compose.material.icons.outlined.Close
import androidx.compose.material.icons.outlined.Edit
import androidx.compose.material.icons.outlined.ErrorOutline
import androidx.compose.material.icons.outlined.ExpandLess
import androidx.compose.material.icons.outlined.ExpandMore
import androidx.compose.material.icons.outlined.Screenshot
import androidx.compose.material.icons.outlined.StarOutline
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.Checkbox
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawWithContent
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.luminance
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import androidx.compose.ui.window.DialogWindowProvider
import androidx.core.view.WindowCompat
import dev.notesapp.app.Attachments.jpeg
import dev.notesapp.core.ApiError
import dev.notesapp.core.NewReport
import dev.notesapp.core.NewShot
import dev.notesapp.core.Report
import dev.notesapp.core.ReportDetails
import dev.notesapp.core.ReportKind
import dev.notesapp.core.ReportShot
import dev.notesapp.core.Reports
import dev.notesapp.core.Trail
import dev.notesapp.core.TrailStep
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.json.JsonPrimitive
import java.util.Locale
import java.util.TimeZone
import java.util.UUID

/** A screenshot added to a report, not yet sent: shrunk, as it will go. */
class Shot(val id: String, val jpeg: ByteArray, val image: ImageBitmap, val width: Int, val height: Int) {
    fun toSend() = NewShot("image/jpeg", width, height, Base64.encodeToString(jpeg, Base64.NO_WRAP))

    companion object {
        /** Small enough for the server, still sharp enough to read. */
        suspend fun of(picture: Bitmap, id: String = UUID.randomUUID().toString()): Shot = withContext(Dispatchers.Default) {
            var side = Reports.SHOT_SIDE
            while (side > 100) {
                val scale = minOf(1f, side.toFloat() / maxOf(1, maxOf(picture.width, picture.height)))
                val small = Bitmap.createBitmap(maxOf(1, (picture.width * scale).toInt()), maxOf(1, (picture.height * scale).toInt()), Bitmap.Config.ARGB_8888)
                // A JPEG has no see-through: white, not black.
                Canvas(small).apply {
                    drawColor(android.graphics.Color.WHITE)
                    drawBitmap(picture, null, android.graphics.Rect(0, 0, small.width, small.height), Paint(Paint.FILTER_BITMAP_FLAG))
                }
                for (quality in listOf(90, 75, 60)) {
                    val bytes = small.jpeg(quality)
                    if (bytes.size <= Reports.SHOT_BYTES) return@withContext Shot(id, bytes, small.asImageBitmap(), small.width, small.height)
                }
                small.recycle()
                side = side * 3 / 4
            }
            val scale = minOf(1f, 100f / maxOf(1, maxOf(picture.width, picture.height)))
            val tiny = Bitmap.createBitmap(maxOf(1, (picture.width * scale).toInt()), maxOf(1, (picture.height * scale).toInt()), Bitmap.Config.ARGB_8888)
            Canvas(tiny).apply {
                drawColor(android.graphics.Color.WHITE)
                drawBitmap(picture, null, android.graphics.Rect(0, 0, tiny.width, tiny.height), Paint(Paint.FILTER_BITMAP_FLAG))
            }
            Shot(id, tiny.jpeg(50), tiny.asImageBitmap(), tiny.width, tiny.height)
        }
    }
}

// What goes with it

private fun rows(vararg pairs: Pair<String, Any?>): Map<String, JsonPrimitive> = buildMap {
    for ((k, v) in pairs) when (v) {
        null -> {}
        is Boolean -> put(k, JsonPrimitive(v))
        is Number -> put(k, JsonPrimitive(v))
        else -> put(k, JsonPrimitive(v.toString()))
    }
}

/** What a page is, never what's in it or whether a hidden space is open. */
private fun plainPage(page: Page, hiddenVaultIds: Set<String> = emptySet()): String {
    val filter = when (page) {
        is Page.Journal -> page.filter
        is Page.Trash -> page.filter
        is Page.History -> page.filter
        is Page.Calendar -> page.filter
        is Page.Timeline -> page.filter
        is Page.Map -> page.filter
        is Page.Photos -> page.filter
        is Page.Links -> page.filter
        is Page.Files -> page.filter
        else -> null
    }
    val safeFilter = filter?.let { f -> if (f.vaultId != null && f.vaultId in hiddenVaultIds) f.copy(vaultId = null) else f }
    val name = when (page) {
        is Page.Journal -> if (page.isList) "Spaces" else "Journal"
        is Page.Trash -> "Trash"
        is Page.History -> "History"
        is Page.Calendar -> "Calendar"
        is Page.Timeline -> "Timeline"
        is Page.Map -> "Map"
        is Page.Photos -> "Photos"
        is Page.Links -> "Links"
        is Page.Files -> "Files"
        is Page.SpaceSettings -> if (page.vaultId in hiddenVaultIds) "Spaces and folders" else "Space settings"
        is Page.FeedPost -> if (page.vaultId != null && page.vaultId in hiddenVaultIds) "Spaces" else "Feed post"
        Page.Tags -> "Tags"
        Page.Reminders -> "Reminders"
        Page.Vaults -> "Spaces and folders"
        Page.Settings -> "Settings"
        Page.Search -> "Search"
    }
    return listOfNotNull(name, safeFilter?.let(Trail::plainFilter)?.takeIf { it.isNotEmpty() }).joinToString(": ")
}

private val appPlatform get() = "Android app on ${Build.MANUFACTURER.replaceFirstChar { it.uppercase() }} ${Build.MODEL}"

private fun sanitizeTrailSteps(steps: List<TrailStep>, hiddenTokens: Set<String>): List<TrailStep> =
    steps.mapNotNull { step ->
        if (step.what.contains("/vaults/hidden", ignoreCase = true)) return@mapNotNull null
        if (hiddenTokens.any { token -> token.isNotEmpty() && step.what.contains(token) }) return@mapNotNull null
        val cleaned = Feedback.scrubReportText(step.what).take(900)
        if (cleaned.isEmpty()) null else step.copy(what = cleaned)
    }

/** About the app, device, account and sync, as they are now; never what's in the notes. */
private fun reportDetails(context: Context, model: AppModel, crash: dev.notesapp.core.Crash?): ReportDetails {
    val config = context.resources.configuration
    val metrics = context.resources.displayMetrics
    val now = System.currentTimeMillis()
    val hiddenVaultIds = model.vaults.filter { it.hidden }.mapTo(HashSet()) { it.id }
    val hiddenTokens = buildSet {
        for (id in hiddenVaultIds) {
            add(id)
            add(Trail.short(id))
        }
    }
    val visibleVaults = model.vaults.filterNot { it.hidden && it.id in model.lockedVaults }
    val visibleLockedCount = visibleVaults.count { it.id in model.lockedVaults }
    val here = model.page.scopedVaultId?.let(model::vault)
    val sync = model.syncStatus
    val spaceDescription = here?.takeUnless { it.hidden }?.let { v ->
        val isLocked = v.id in model.lockedVaults
        val isDisguised = isLocked && v.locked_display?.style == "disguise"
        if (isDisguised) {
            listOf(
                v.role ?: "owner",
                if ((v.members ?: 1) > 1) "shared" else "not shared",
                "not encrypted",
                "no PIN",
            ).joinToString(", ")
        } else {
            listOf(
                v.role ?: "owner",
                if ((v.members ?: 1) > 1) "shared" else "not shared",
                if (v.isEncrypted) "encrypted" else "not encrypted",
                if (!v.isPrivate) "no PIN" else if (isLocked) "locked" else "unlocked",
            ).joinToString(", ")
        }
    }
    val facts = linkedMapOf(
        "App" to rows(
            "version" to "${BuildConfig.VERSION_NAME} (${BuildConfig.VERSION_CODE})", "build" to BuildConfig.BUILD_TYPE, "open for" to "${(now - Feedback.opened) / 60_000} min",
            "newer version waiting" to (Updates.found != null),
        ),
        "Device" to rows(
            "model" to "${Build.MANUFACTURER} ${Build.MODEL}", "Android" to "${Build.VERSION.RELEASE} (API ${Build.VERSION.SDK_INT})",
            "window" to "${config.screenWidthDp} × ${config.screenHeightDp} dp", "density" to metrics.density, "font scale" to config.fontScale,
            "dark" to (config.uiMode and Configuration.UI_MODE_NIGHT_MASK == Configuration.UI_MODE_NIGHT_YES),
            "language" to Locale.getDefault().toLanguageTag(), "time zone" to TimeZone.getDefault().id,
            "online" to (context.getSystemService(ConnectivityManager::class.java).activeNetwork != null),
            "notifications" to context.getSystemService(NotificationManager::class.java).areNotificationsEnabled(),
            "free space" to "${context.filesDir.usableSpace / 1_000_000} MB",
        ),
        "Settings" to rows(
            "theme" to Settings.theme, "textSize" to Settings.textSize, "photoStyle" to Settings.photoStyle, "linkStyle" to Settings.linkStyle, "weekStart" to Settings.weekStart,
            "lockAfter" to Settings.lockAfter, "copyStyle" to Settings.copyStyle, "pasteStyle" to Settings.pasteStyle, "addPlace" to Settings.addPlace, "mapLook" to Settings.mapLook,
            "mapPins" to Settings.mapPins, "photoStacks" to Settings.photoStacks, "photoSearch" to Settings.photoSearch,
        ),
        "Page" to rows(
            "page" to plainPage(model.page, hiddenVaultIds), "entry open" to (model.openEntry != null), "view only" to model.viewOnly, "sidebar hidden" to Settings.sidebarHidden,
            "space" to spaceDescription,
        ),
        "Account" to rows(
            "spaces" to visibleVaults.size, "shared spaces" to visibleVaults.count { (it.members ?: 1) > 1 }, "encrypted spaces" to visibleVaults.count { it.isEncrypted },
            "locked now" to visibleLockedCount, "entries and tags" to model.index.live.size,
        ),
        "Sync" to rows(
            "state" to sync.state, "last synced" to (sync.lastSyncedAt?.let { "${(now - it) / 1000}s before" } ?: "not since opening"), "changes not sent" to model.unsynced.size,
            "photos waiting" to model.uploads.waiting, "photo problem" to model.uploads.problem,
        ),
    )
    if (crash == null) return ReportDetails(facts, sanitizeTrailSteps(Trail.steps(now), hiddenTokens))
    // What led to the crash, not what's been opened since.
    val since = (now - crash.at) / 1000
    val safeCrashTrail = sanitizeTrailSteps(crash.trail.map { it.copy(ago = it.ago + since) }, hiddenTokens)
    val safeCrashError = Feedback.scrubReportText(crash.error).take(6000)
    return ReportDetails(linkedMapOf("Crash" to rows("version" to crash.version)) + facts, safeCrashTrail + TrailStep(since, "error", "The app closed by itself: $safeCrashError"))
}

// The form

private val asks = mapOf(
    ReportKind.bug to "What went wrong, and what did you expect? What you did just before helps most.",
    ReportKind.idea to "What would you like the app to do, and what would it help you with?",
)

/** The button, the form wherever it's asked for, and what's kept of the pages opened, over everything. */
@Composable
fun FeedbackHost() {
    val model = LocalModel.current
    val context = LocalContext.current
    val asked = Feedback.asked
    LaunchedEffect(model.page) {
        val hiddenVaultIds = model.vaults.filter { it.hidden }.mapTo(HashSet()) { it.id }
        Trail.note("page", plainPage(model.page, hiddenVaultIds))
        model.trackPage(model.page)
    }
    LaunchedEffect(model.openEntry) {
        val entryId = model.openEntry ?: return@LaunchedEffect
        val vid = model.index.byId[entryId]?.vaultId ?: model.index.lockedCards[entryId]
        if (vid != null && model.vault(vid)?.hidden == true) return@LaunchedEffect
        Trail.note("page", "Open entry ${Trail.short(entryId)}")
    }
    LaunchedEffect(model.panel) { model.panel?.let { Trail.note("page", "Entry’s ${it.javaClass.simpleName} panel") } }
    // Each sync that worked means there's a connection for what waits.
    LaunchedEffect(model.accountId, model.syncStatus.lastSyncedAt) { Feedback.look(context.applicationContext, model) }
    val button = asked == null && !Settings.feedbackOff
    LaunchedEffect(button) { if (button) FeedbackButton.show(model) else FeedbackButton.hide() }
    androidx.compose.runtime.DisposableEffect(Unit) { onDispose { FeedbackButton.hide() } }
    if (asked != null) androidx.compose.runtime.key(model.accountId, asked) { ReportForm(asked) }
    else Feedback.crash?.let { crash ->
        AlertDialog(
            onDismissRequest = { Feedback.doneWithCrash() },
            title = { Text("Notes closed by itself") },
            text = { Text("Something went wrong last time. Your notes are safe. A report of it helps get it fixed.") },
            confirmButton = { TextButton(onClick = { Feedback.doneWithCrash(); Feedback.ask(Feedback.Asked(ReportKind.bug, crash = crash)) }) { Text("Report it", color = Theme.accent) } },
            dismissButton = { TextButton(onClick = { Feedback.doneWithCrash() }) { Text("Not now", color = Theme.muted) } },
            containerColor = Theme.raised,
        )
    }
}

@Composable
private fun ReportForm(asked: Feedback.Asked) {
    val model = LocalModel.current
    val context = LocalContext.current
    var kind by remember { mutableStateOf(asked.kind) }
    var body by remember { mutableStateOf(Feedback.draft) }
    var shots by remember { mutableStateOf(Feedback.draftShots) }
    var screen by remember { mutableStateOf<Shot?>(null) }
    var include by remember { mutableStateOf(true) }
    var busy by remember { mutableStateOf(false) }
    var problem by remember { mutableStateOf<String?>(null) }
    // One report however often Send is pressed: the server keeps one of each.
    val clientId = remember { UUID.randomUUID().toString() }
    // As things were when the form was opened, not once it's written.
    val details = remember { reportDetails(context, model, asked.crash) }
    val ready = !busy && (body.isNotBlank() || asked.crash != null)

    LaunchedEffect(asked) {
        // With a private, encrypted, or hidden space open, what's on screen may be from it: the picture is offered, not added.
        val openPrivate = model.vaults.any { (it.isPrivate || it.isEncrypted || it.hidden) && it.id !in model.lockedVaults }
        val shot = runCatching { asked.screen?.await() }.getOrNull() ?: return@LaunchedEffect
        screen = shot
        if (!openPrivate && shots.size < Reports.SHOTS && shots.none { it.id == shot.id }) shots = listOf(shot) + shots
    }
    // The page's own picture is of this time only: another report has its own.
    LaunchedEffect(body, shots, screen) { Feedback.draft = body; Feedback.draftShots = shots.filter { it.id != screen?.id } }

    fun send() {
        if (!ready) return
        busy = true
        problem = null
        val accountAtSend = model.accountId
        model.scope.launch {
            try {
                val sending = withContext(Dispatchers.Default) { shots.map { it.toSend() } }
                if (model.accountId != accountAtSend) {
                    busy = false
                    return@launch
                }
                val went = Feedback.send(context.applicationContext, model, NewReport(clientId, kind, body.trim().ifEmpty { "The app closed by itself." }, details.takeIf { include }, appPlatform, BuildConfig.VERSION_NAME, sending))
                if (Feedback.asked === asked && model.accountId == accountAtSend) {
                    Feedback.draft = ""
                    Feedback.draftShots = emptyList()
                    Feedback.close()
                }
                val said = if (went) "Sent. Thank you!" else "Saved on this device. It's sent once you're connected."
                // Back on a sheet or a panel, the app's own toast would be under it: Android's shows over everything.
                val clear = withTimeoutOrNull(900) { while (FeedbackButton.activity?.hasWindowFocus() != true) delay(40); true } ?: false
                when {
                    !clear -> android.widget.Toast.makeText(context.applicationContext, said, android.widget.Toast.LENGTH_SHORT).show()
                    went -> model.toast = Toast(said, undo = false, action = "See it" to { Feedback.openPage = true; model.page = Page.Settings })
                    else -> model.say(said)
                }
            } catch (e: CancellationException) {
                busy = false
                throw e
            } catch (e: Exception) {
                problem = (e as? ApiError.Status)?.error ?: "That didn't go through. Try again."
                busy = false
            }
        }
    }

    Dialog({ if (!busy) Feedback.close() }, DialogProperties(usePlatformDefaultWidth = false, decorFitsSystemWindows = false, dismissOnClickOutside = false)) {
        BarIcons(dark = Theme.bg.luminance() > 0.5f)
        Column(Modifier.fillMaxSize().background(Theme.bg).padding(top = statusBarTop()).navigationBarsPadding().imePadding(), horizontalAlignment = Alignment.CenterHorizontally) {
            Row(Modifier.fillMaxWidth().padding(start = 4.dp, end = 12.dp).height(56.dp), verticalAlignment = Alignment.CenterVertically) {
                IconButton(onClick = { if (!busy) Feedback.close() }, enabled = !busy) { Icon(Icons.Outlined.Close, "Cancel", tint = Theme.text) }
                PageTitle("Send feedback", Modifier.weight(1f))
                Button(onClick = ::send, enabled = ready) { Text(if (busy) "Sending…" else "Send") }
            }
            Column(Modifier.weight(1f).widthIn(max = 640.dp).verticalScroll(rememberScrollState()).padding(horizontal = 16.dp, vertical = 8.dp), verticalArrangement = Arrangement.spacedBy(14.dp)) {
                Segmented(ReportKind.entries.map { it.label to it }, kind) { kind = it }
                WordsField(body, { body = it }, if (asked.crash != null) "What were you doing? (optional)" else asks.getValue(kind), focus = true)
                ShotsField(shots, { shots = it(shots) }, screen)
                Column {
                    Row(Modifier.fillMaxWidth().clip(RoundedCornerShape(8.dp)).toggleable(include, role = Role.Checkbox) { include = it }.padding(vertical = 6.dp), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                        Checkbox(include, null)
                        Text("Include details about the app and this device", color = Theme.text)
                    }
                    if (include) DetailsView(details, "See what's included", "Your device and settings, the pages opened just before, and errors. Not what's in your notes.")
                }
                problem?.let { Text(it, color = Theme.alert) }
                Text("Goes to the person who runs this app, with your name and email, and may be read by their AI coding assistant.", fontSize = 13.sp, color = Theme.muted)
            }
        }
    }
}

/** The status bar's icons over a full-screen dialog, which is a window of its own. */
@Composable
private fun BarIcons(dark: Boolean) {
    SyncDialogSystemBars(dark = !dark)
}

@Composable
private fun WordsField(value: String, set: (String) -> Unit, placeholder: String, focus: Boolean = false, lines: Int = 5) {
    val at = remember { FocusRequester() }
    if (focus) LaunchedEffect(Unit) { at.requestFocus() }
    BasicTextField(
        value, { set(it.take(Reports.WORDS)) },
        Modifier.fillMaxWidth().focusRequester(at).clip(RoundedCornerShape(12.dp)).background(Theme.surface).border(1.dp, Theme.line, RoundedCornerShape(12.dp)).padding(14.dp),
        minLines = lines, textStyle = TextStyle(color = Theme.text, fontSize = 16.sp, lineHeight = 22.sp), cursorBrush = SolidColor(Theme.accent),
        keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.Sentences),
        decorationBox = { inner -> Box { if (value.isEmpty()) Text(placeholder, color = Theme.muted, fontSize = 16.sp, lineHeight = 22.sp); inner() } },
    )
}

@Composable
private fun DetailsView(details: ReportDetails, title: String, note: String? = null) {
    var open by remember { mutableStateOf(false) }
    Row(Modifier.clip(RoundedCornerShape(8.dp)).clickable { open = !open }.padding(vertical = 8.dp), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(4.dp)) {
        Text(title, color = Theme.muted, fontSize = 14.sp)
        Icon(if (open) Icons.Outlined.ExpandLess else Icons.Outlined.ExpandMore, null, Modifier.size(18.dp), tint = Theme.muted)
    }
    if (!open) return
    if (note != null) Text(note, Modifier.padding(bottom = 8.dp), fontSize = 13.sp, color = Theme.muted)
    SelectionContainer {
        Text(
            details.text, Modifier.fillMaxWidth().heightIn(max = 280.dp).clip(RoundedCornerShape(10.dp)).background(Theme.sunken).verticalScroll(rememberScrollState()).padding(12.dp),
            fontFamily = Theme.mono, fontSize = 12.sp, lineHeight = 17.sp, color = Theme.text,
        )
    }
}

// Screenshots

/** Screenshots going with a report: each can be marked up (hide a part, point at one) or taken off. `screen` is the one of the page, offered while it isn't among them. */
@Composable
private fun ShotsField(shots: List<Shot>, change: ((List<Shot>) -> List<Shot>) -> Unit, screen: Shot? = null) {
    val model = LocalModel.current
    val context = LocalContext.current
    var marking by remember { mutableStateOf<Shot?>(null) }
    val room = Reports.SHOTS - shots.size
    val pick = rememberLauncherForActivityResult(ActivityResultContracts.PickMultipleVisualMedia(Reports.SHOTS)) { uris ->
        model.scope.launch {
            if (uris.size > room) model.say("Up to ${Reports.SHOTS} screenshots")
            for (uri in uris.take(maxOf(0, room))) {
                val picture = withContext(Dispatchers.IO) {
                    runCatching { context.contentResolver.openInputStream(uri)?.use { it.readBytes() } }.getOrNull()?.let { Attachments.decodeScaled(it, Reports.SHOT_SIDE, software = true) }
                }
                if (picture == null) model.say("That picture couldn't be read.")
                else try {
                    Shot.of(picture).let { shot -> change { (it + shot).take(Reports.SHOTS) } }
                } finally {
                    if (!picture.isRecycled) picture.recycle()
                }
            }
        }
    }
    Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
        if (shots.isNotEmpty()) {
            Row(Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                shots.forEachIndexed { i, s ->
                    Box(Modifier.padding(top = 8.dp, end = 8.dp)) {
                        Image(
                            s.image, "Mark up screenshot ${i + 1}",
                            Modifier.height(150.dp).widthIn(max = 220.dp).aspectRatio(s.width.toFloat() / s.height, matchHeightConstraintsFirst = true).clip(RoundedCornerShape(8.dp)).border(1.dp, Theme.line, RoundedCornerShape(8.dp)).clickable { marking = s },
                            contentScale = ContentScale.Crop, alignment = Alignment.TopCenter,
                        )
                        Icon(Icons.Outlined.Edit, null, Modifier.align(Alignment.BottomStart).padding(5.dp).size(24.dp).clip(CircleShape).background(Color.Black.copy(alpha = 0.6f)).padding(5.dp), tint = Color.White)
                        Box(Modifier.align(Alignment.TopEnd).padding(2.dp)) {
                            Icon(
                                Icons.Outlined.Close, "Remove screenshot ${i + 1}",
                                Modifier.size(30.dp).clip(CircleShape).background(Theme.raised).border(1.dp, Theme.line, CircleShape).clickable { change { now -> now.filter { it.id != s.id } } }.padding(7.dp), tint = Theme.text,
                            )
                        }
                    }
                }
            }
        }
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            if (screen != null && shots.none { it.id == screen.id }) ShotButton("Add this screen", Icons.Outlined.Screenshot, room > 0) { change { listOf(screen) + it } }
            ShotButton("Add screenshot", Icons.Outlined.AddPhotoAlternate, room > 0) { pick.launch(PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageOnly)) }
        }
        if (shots.isNotEmpty()) Text("Tap a screenshot to hide anything private in it, or to point something out.", fontSize = 13.sp, color = Theme.muted)
    }
    marking?.let { shot ->
        ShotMarker(shot, close = { marking = null }) { marked -> change { now -> now.map { if (it.id == shot.id) marked else it } }; marking = null }
    }
}

@Composable
private fun ShotButton(label: String, icon: androidx.compose.ui.graphics.vector.ImageVector, enabled: Boolean, onClick: () -> Unit) {
    OutlinedButton(onClick, enabled = enabled, contentPadding = PaddingValues(horizontal = 14.dp)) {
        Icon(icon, null, Modifier.size(18.dp))
        Spacer(Modifier.width(6.dp))
        Text(label, maxLines = 1)
    }
}

/** In the picture's own pixels. */
private class Mark(val hide: Boolean, val from: Offset, val to: Offset) {
    val topLeft get() = Offset(minOf(from.x, to.x), minOf(from.y, to.y))
    val size get() = Size(kotlin.math.abs(from.x - to.x), kotlin.math.abs(from.y - to.y))
}

private const val MARK_RED = 0xFFE5352B

/** Boxes drawn over a screenshot: black ones that hide what's under them for good, or red outlines that point at it. */
@Composable
private fun ShotMarker(shot: Shot, close: () -> Unit, done: (Shot) -> Unit) {
    val model = LocalModel.current
    var hide by remember { mutableStateOf(true) }
    var marks by remember { mutableStateOf(emptyList<Mark>()) }
    var drawing by remember { mutableStateOf<Mark?>(null) }
    var saving by remember { mutableStateOf(false) }
    val line = maxOf(3, maxOf(shot.width, shot.height) / 300).toFloat()

    fun finish() {
        if (saving) return
        if (marks.isEmpty()) return close()
        saving = true
        model.scope.launch {
            var picture: Bitmap? = null
            try {
                picture = withContext(Dispatchers.Default) {
                    val b = android.graphics.BitmapFactory.decodeByteArray(shot.jpeg, 0, shot.jpeg.size, android.graphics.BitmapFactory.Options().apply { inMutable = true })
                        ?: return@withContext null
                    val canvas = Canvas(b)
                    for (m in marks) {
                        val paint = Paint().apply { if (m.hide) color = android.graphics.Color.BLACK else { color = MARK_RED.toInt(); style = Paint.Style.STROKE; strokeWidth = line } }
                        canvas.drawRect(m.topLeft.x, m.topLeft.y, m.topLeft.x + m.size.width, m.topLeft.y + m.size.height, paint)
                    }
                    b
                }
                val bmp = picture
                if (bmp == null) {
                    model.say("That picture couldn't be updated.")
                    return@launch
                }
                // Still the same one, marked: its ID says which is the page's.
                done(Shot.of(bmp, shot.id))
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                model.say("That picture couldn't be updated.")
            } finally {
                picture?.let { if (!it.isRecycled) it.recycle() }
                saving = false
            }
        }
    }

    Dialog({ if (!saving) close() }, DialogProperties(usePlatformDefaultWidth = false, decorFitsSystemWindows = false, dismissOnClickOutside = false)) {
        BarIcons(dark = false)
        Column(Modifier.fillMaxSize().background(Color(0xFF111312)).padding(top = statusBarTop()).navigationBarsPadding(), horizontalAlignment = Alignment.CenterHorizontally) {
            Row(Modifier.fillMaxWidth().padding(horizontal = 4.dp).height(56.dp), verticalAlignment = Alignment.CenterVertically) {
                IconButton(onClick = { if (!saving) close() }, enabled = !saving) { Icon(Icons.Outlined.Close, "Cancel", tint = Color.White) }
                Box(Modifier.weight(1f), contentAlignment = Alignment.Center) { Segmented(listOf("Hide" to true, "Highlight" to false), hide) { hide = it } }
                IconButton(onClick = { marks = marks.dropLast(1) }, enabled = marks.isNotEmpty() && !saving) { Icon(Icons.AutoMirrored.Outlined.Undo, "Undo the last box", tint = Color.White.copy(alpha = if (marks.isEmpty()) 0.35f else 1f)) }
                Button(onClick = ::finish, enabled = !saving, modifier = Modifier.padding(end = 8.dp)) { Text(if (saving) "Saving…" else "Done") }
            }
            Text(if (hide) "Drag over anything private to black it out." else "Drag a box around what you mean.", Modifier.padding(bottom = 10.dp), fontSize = 14.sp, color = Color.White.copy(alpha = 0.75f))
            Box(Modifier.weight(1f).fillMaxWidth().padding(16.dp), contentAlignment = Alignment.Center) {
                Image(
                    shot.image, "Screenshot",
                    Modifier.aspectRatio(shot.width.toFloat() / shot.height)
                        .pointerInput(shot) {
                            fun at(o: Offset) = Offset((o.x / size.width).coerceIn(0f, 1f) * shot.width, (o.y / size.height).coerceIn(0f, 1f) * shot.height)
                            awaitEachGesture {
                                val down = awaitFirstDown()
                                down.consume()
                                val from = at(down.position)
                                val lifted = drag(down.id) { change -> change.consume(); drawing = Mark(hide, from, at(change.position)) }
                                // A press without a drag draws nothing.
                                drawing?.takeIf { lifted && it.size.width > line * 2 && it.size.height > line * 2 }?.let { marks = marks + it }
                                drawing = null
                            }
                        }
                        .drawWithContent {
                            drawContent()
                            val k = size.width / shot.width
                            for (m in marks + listOfNotNull(drawing)) {
                                if (m.hide) drawRect(Color.Black, m.topLeft * k, m.size * k) else drawRect(Color(MARK_RED), m.topLeft * k, m.size * k, style = Stroke(line * k))
                            }
                        },
                    contentScale = ContentScale.FillBounds,
                )
            }
        }
    }
}

/** Screenshots a report came with, each opening large. */
@Composable
private fun SentShots(shots: List<ReportShot>) {
    if (shots.isEmpty()) return
    val model = LocalModel.current
    var open by remember { mutableStateOf<ImageBitmap?>(null) }
    Row(Modifier.horizontalScroll(rememberScrollState()).padding(vertical = 8.dp), horizontalArrangement = Arrangement.spacedBy(10.dp)) {
        shots.forEachIndexed { i, s ->
            val image by produceState<ImageBitmap?>(null, s.id) {
                value = runCatching { model.api.reportShot(s.id) }.getOrNull()?.let { withContext(Dispatchers.Default) { Attachments.decodeScaled(it, Reports.SHOT_SIDE)?.asImageBitmap() } }
            }
            Box(Modifier.height(160.dp).aspectRatio((s.width.toFloat() / s.height).coerceIn(0.4f, 1.8f), matchHeightConstraintsFirst = true).clip(RoundedCornerShape(8.dp)).background(Theme.sunken).border(1.dp, Theme.line, RoundedCornerShape(8.dp))) {
                image?.let { Image(it, "Open screenshot ${i + 1}", Modifier.fillMaxSize().clickable { open = it }, contentScale = ContentScale.Crop, alignment = Alignment.TopCenter) }
            }
        }
    }
    open?.let { image ->
        Dialog({ open = null }, DialogProperties(usePlatformDefaultWidth = false, decorFitsSystemWindows = false)) {
            Box(Modifier.fillMaxSize().background(Color.Black.copy(alpha = 0.92f)).clickable { open = null }) {
                Image(image, "Screenshot", Modifier.fillMaxSize().padding(top = statusBarTop() + 48.dp).navigationBarsPadding().padding(12.dp))
                IconButton(onClick = { open = null }, Modifier.padding(top = statusBarTop())) { Icon(Icons.Outlined.Close, "Close", tint = Color.White) }
            }
        }
    }
}

// The page

/** Sending a problem or suggestion, and the ones this account sent, with the answers. */
@Composable
fun FeedbackPage(back: () -> Unit) {
    val model = LocalModel.current
    val context = LocalContext.current.applicationContext
    var reports by remember(model.accountId) { mutableStateOf<List<Report>?>(null) }
    // Why what was sent isn't listed.
    var problem by remember(model.accountId) { mutableStateOf<String?>(null) }
    var open by remember(model.accountId) { mutableStateOf<Long?>(null) }
    // Again as one is sent, or closed after reading it.
    LaunchedEffect(model.accountId, Feedback.changed, open) {
        if (open != null) return@LaunchedEffect
        val api = model.api
        runCatching { api.reports() }.onSuccess { reports = it; problem = null }
            .onFailure { problem = if (it is ApiError.Offline) "Connect to the internet to see them." else "They couldn't be loaded. Try again in a moment." }
        Feedback.look(context, model, now = true)
    }
    open?.let { id ->
        BackHandler { open = null }
        return ReportPage(id) { open = null }
    }
    Column(Modifier.fillMaxSize().background(Theme.bg)) {
        TopBar("Help and feedback", null, filters = false, eye = false, back = back)
        FormScrollColumn(bottomPadding = 32.dp) {
            FormSection("Send feedback", "To report something you see, tap the button at the edge of that screen. It adds a picture of it for you. Drag the button if it's in the way.") {
                SwitchRow("Show the feedback button on every screen", !Settings.feedbackOff) { Settings.feedbackOffAs(!it) }
                FormDivider()
                FormButton("Report without a picture") { Feedback.ask(Feedback.Asked(ReportKind.bug)) }
                FormDivider()
                FormButton("Suggest something") { Feedback.ask(Feedback.Asked(ReportKind.idea)) }
            }
            FormSection("What you sent") {
                val list = reports
                when {
                    list == null -> FormText(problem ?: "Loading…")
                    list.isEmpty() -> FormText("Nothing sent yet.")
                    else -> list.forEachIndexed { i, r ->
                        if (i > 0) FormDivider()
                        Row(Modifier.fillMaxWidth().clickable { open = r.id }.padding(horizontal = 16.dp, vertical = 10.dp), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                            Icon(if (r.kind == ReportKind.bug) Icons.Outlined.ErrorOutline else Icons.Outlined.StarOutline, r.kind.label, Modifier.size(20.dp), tint = Theme.muted)
                            Column(Modifier.weight(1f)) {
                                Text(r.body, color = Theme.text, fontSize = 16.sp, maxLines = 2, overflow = TextOverflow.Ellipsis)
                                Text("${r.statusLabel} · ${formatMillis(r.created_at)}", color = Theme.muted, fontSize = 13.sp)
                            }
                            if (r.unread) NewDot()
                        }
                    }
                }
            }
        }
    }
}

/** Something new about feedback. */
@Composable
fun NewDot() = Icon(androidx.compose.ui.graphics.painter.ColorPainter(Theme.accent), "New", Modifier.size(8.dp).clip(CircleShape), tint = Color.Unspecified)

/** One report: what was sent and said since, with where it stands. */
@Composable
private fun ReportPage(id: Long, back: () -> Unit) {
    val model = LocalModel.current
    var report by remember(model.accountId, id) { mutableStateOf<Report?>(null) }
    var problem by remember(model.accountId, id) { mutableStateOf<String?>(null) }
    var deleting by remember(model.accountId, id) { mutableStateOf(false) }
    LaunchedEffect(model.accountId, id) {
        val api = model.api
        runCatching { api.report(id) }.onSuccess { report = it }
            .onFailure {
                problem = when {
                    (it as? ApiError.Status)?.code == 404 -> "This report isn't here. It may have been deleted, or sent from another account."
                    it is ApiError.Offline -> "Connect to the internet to see this."
                    else -> "This couldn't be loaded. Try again in a moment."
                }
            }
    }
    val r = report
    Column(Modifier.fillMaxSize().background(Theme.bg).imePadding()) {
        TopBar(if (r == null) "Feedback" else "${r.kind.label} #${r.id}", null, filters = false, eye = false, back = back)
        if (r == null) return@Column Text(problem ?: "Loading…", Modifier.padding(20.dp), color = Theme.muted)
        Column(Modifier.weight(1f).verticalScroll(rememberScrollState()).padding(horizontal = 16.dp).padding(bottom = 32.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                Text(r.statusLabel, Modifier.clip(RoundedCornerShape(50)).background(Theme.accentSoft).padding(horizontal = 10.dp, vertical = 3.dp), fontSize = 13.sp, fontWeight = FontWeight.Medium, color = Theme.text)
                Text("${formatMillis(r.created_at)} · ${r.platform}", Modifier.weight(1f), fontSize = 13.sp, color = Theme.muted)
            }
            SelectionContainer { Text(r.body, color = Theme.text, fontSize = 16.sp, lineHeight = 22.sp) }
            SentShots(r.shots)
            r.details?.let { Column { DetailsView(it, "About the app and device") } }
            for (m in r.messages) Column(Modifier.fillMaxWidth().clip(RoundedCornerShape(12.dp)).background(Theme.surface).border(1.dp, Theme.line, RoundedCornerShape(12.dp)).padding(14.dp)) {
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                    Text(if (m.author == "reporter") "You" else "Answer", fontWeight = FontWeight.SemiBold, fontSize = 14.sp, color = Theme.text)
                    Text(formatMillis(m.created_at), fontSize = 13.sp, color = Theme.muted)
                }
                SelectionContainer { Text(m.body, Modifier.padding(top = 4.dp), color = Theme.text, fontSize = 16.sp, lineHeight = 22.sp) }
                SentShots(m.shots)
            }
            AnswerBox(r) { report = it }
            TextButton(onClick = { deleting = true }, contentPadding = PaddingValues(0.dp)) { Text("Delete report", color = Theme.alert) }
        }
    }
    if (deleting && r != null) AlertDialog(
        onDismissRequest = { deleting = false },
        title = { Text("Delete this report?") },
        text = { Text("It's deleted for good, with its screenshots.") },
        confirmButton = {
            TextButton(onClick = {
                deleting = false
                model.scope.launch { runCatching { model.api.deleteReport(r.id) }.onSuccess { model.say("Deleted"); back() }.onFailure { model.say("That couldn't be deleted. Try again.") } }
            }) { Text("Delete", color = Theme.alert) }
        },
        dismissButton = { TextButton(onClick = { deleting = false }) { Text("Keep", color = Theme.text) } },
        containerColor = Theme.raised,
    )
}

/** More about it, with screenshots. */
@Composable
private fun AnswerBox(report: Report, sent: (Report) -> Unit) {
    val model = LocalModel.current
    var body by remember { mutableStateOf("") }
    var shots by remember { mutableStateOf(emptyList<Shot>()) }
    var busy by remember { mutableStateOf(false) }
    WordsField(body, { body = it }, if (report.resolved) "Still not right? Say more to open it again" else "Add something", lines = 3)
    ShotsField(shots, { shots = it(shots) })
    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
        Button(
            onClick = {
                if (busy || body.isBlank()) return@Button
                busy = true
                val api = model.api
                val text = body.trim()
                val currentShots = shots
                model.scope.launch {
                    try {
                        val updated = api.answerReport(report.id, text, withContext(Dispatchers.Default) { currentShots.map { it.toSend() } })
                        body = ""
                        shots = emptyList()
                        sent(updated)
                    } catch (e: CancellationException) {
                        throw e
                    } catch (e: Exception) {
                        model.say((e as? ApiError.Status)?.let { s -> s.error ?: "That didn't go through. Try again." } ?: "Connect to the internet to send this.")
                    } finally {
                        busy = false
                    }
                }
            },
            enabled = body.isNotBlank() && !busy,
        ) { Text(if (busy) "Sending…" else "Send") }
    }
}
