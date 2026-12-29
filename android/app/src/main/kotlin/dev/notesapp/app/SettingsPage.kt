package dev.notesapp.app

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.text.format.Formatter
import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.PickVisualMediaRequest
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.ui.draw.clip
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.Label
import androidx.compose.material.icons.outlined.Archive
import androidx.compose.material.icons.outlined.AutoAwesome
import androidx.compose.material.icons.outlined.ChatBubbleOutline
import androidx.compose.material.icons.outlined.Delete
import androidx.compose.material.icons.outlined.Edit
import androidx.compose.material.icons.outlined.Feedback
import androidx.compose.material.icons.outlined.History
import androidx.compose.material.icons.outlined.Image
import androidx.compose.material.icons.outlined.Layers
import androidx.compose.material.icons.outlined.LocationOn
import androidx.compose.material.icons.outlined.Lock
import androidx.compose.material.icons.outlined.Mood
import androidx.compose.material.icons.outlined.Notifications
import androidx.compose.material.icons.outlined.Settings
import androidx.compose.material.icons.outlined.Tune
import androidx.compose.material3.Button
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.core.content.ContextCompat
import dev.notesapp.core.AI_ACCESS_LABELS
import dev.notesapp.core.AccountSummary
import dev.notesapp.core.Backup
import dev.notesapp.core.ConnectedApp
import dev.notesapp.core.DateKey
import dev.notesapp.core.DriveStorage
import dev.notesapp.core.DriveStorageStatus
import dev.notesapp.core.FeatureFlags
import dev.notesapp.core.MarkdownImport
import dev.notesapp.core.SaveOptions
import dev.notesapp.core.SaveResult
import dev.notesapp.core.SyncEngine
import dev.notesapp.core.TimeKey
import dev.notesapp.core.VaultChanges
import dev.notesapp.core.VaultNotify
import dev.notesapp.core.aiSession
import dev.notesapp.core.formatAiCountdown
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlin.math.roundToInt

enum class SettingsRoute { Account, Features, Notifications, Appearance, Writing, Feeds, Stickers, Privacy, Data, Feedback }

/**
 * Settings, grouped as the web app's: the account and the others to switch to, then a row for each group, each to its
 * own page. A phone's Account tab is the same.
 */
@Composable
fun SettingsPage(
    openDrawer: (() -> Unit)?,
    /** As the phone's Account tab: no title bar of its own on the root list. */
    tab: Boolean = false,
    /** Told as one of its pages opens, and as it closes. */
    onInside: (Boolean) -> Unit = {},
) {
    val model = LocalModel.current
    var route by remember { mutableStateOf<SettingsRoute?>(null) }
    androidx.compose.runtime.SideEffect { onInside(route != null) }
    // The phone's Account tab may be there behind it: only the page itself goes on.
    LaunchedEffect(model.openYourData) {
        if (model.openYourData && !tab) { model.openYourData = false; route = SettingsRoute.Data }
    }
    LaunchedEffect(model.settingsRoute) {
        if (!tab && (model.settingsRoute != null || (!model.openYourData && !Feedback.openPage))) {
            route = model.settingsRoute
        }
    }
    LaunchedEffect(Feedback.openPage) {
        if (Feedback.openPage && !tab) { Feedback.openPage = false; route = SettingsRoute.Feedback }
    }

    route?.let { current ->
        val close = { route = null; model.settingsRoute = null }
        BackHandler(onBack = close)
        when (current) {
            SettingsRoute.Account -> SettingsAccountPage(back = close, openData = { route = SettingsRoute.Data })
            SettingsRoute.Features -> SettingsFeaturesPage(back = close)
            SettingsRoute.Notifications -> SettingsNotificationsPage(back = close)
            SettingsRoute.Appearance -> SettingsAppearancePage(back = close)
            SettingsRoute.Writing -> SettingsWritingPage(back = close)
            SettingsRoute.Feeds -> SettingsFeedsPage(back = close)
            SettingsRoute.Stickers -> SettingsStickersPage(back = close)
            SettingsRoute.Privacy -> SettingsPrivacyPage(back = close)
            SettingsRoute.Data -> SettingsDataPage(back = close)
            SettingsRoute.Feedback -> FeedbackPage(back = close)
        }
        return
    }

    Column(Modifier.fillMaxSize().background(Theme.bg)) {
        if (!tab) TopBar("Settings", openDrawer, filters = false, eye = false)
        FormScrollColumn(bottomPadding = 32.dp) {
            model.account?.let { account -> AccountSwitcher(account) }
            FormSection("Workspace") {
                OpenRow("Account and sync", Icons.Outlined.Settings, "Profile photo, sync now, storage, sign out") { route = SettingsRoute.Account }
                FormDivider()
                OpenRow("Features", Icons.Outlined.Tune, "Choose which specialized tools to show — boards, timeline, meeting tools, templates, locks") { route = SettingsRoute.Features }
                FormDivider()
                OpenRow("Spaces and folders", Icons.Outlined.Layers, "Who can see a note, locks, people; the folder tabs and their order") { model.page = Page.Vaults }
                FormDivider()
                OpenRow("Tags", Icons.AutoMirrored.Outlined.Label, "Groups, colors and pinned tags") { model.page = Page.Tags }
            }
            FormSection("Experience") {
                OpenRow("Notifications", Icons.Outlined.Notifications, "Reminders on this device, and each shared space") { route = SettingsRoute.Notifications }
                FormDivider()
                OpenRow("Appearance", Icons.Outlined.Image, "Theme, text size, previews, calendar") { route = SettingsRoute.Appearance }
                FormDivider()
                OpenRow("Writing", Icons.Outlined.Edit, "Copy as, paste as, location") { route = SettingsRoute.Writing }
                FormDivider()
                OpenRow("Feeds", Icons.Outlined.AutoAwesome, "Interest prompt, AI digest automation, morning briefing, source weights") { route = SettingsRoute.Feeds }
                FormDivider()
                OpenRow("Stickers", Icons.Outlined.Mood, "Favorite stickers, sticker maker, Telegram stickers") { route = SettingsRoute.Stickers }
            }
            FormSection("Trust & data") {
                OpenRow("Privacy and security", Icons.Outlined.Lock, "Online & read status, locks, hidden spaces, AI apps") { route = SettingsRoute.Privacy }
                FormDivider()
                OpenRow("Your data", Icons.Outlined.Archive, "Backup, restore, export, import, Google Drive") { route = SettingsRoute.Data }
            }
            FormSection {
                OpenRow("Help and feedback", Icons.Outlined.Feedback, "Report a problem, suggest something, see the answers", new = Feedback.unread > 0) { route = SettingsRoute.Feedback }
            }
            UpdateSection()
        }
    }
}

private val PROFILE_EMOJIS = listOf("🦊", "🐻", "🦉", "🌿", "🚀", "✨", "🎨", "☕", "🌊", "🎵")

/** Center-crops an image stream to a 128×128 JPEG data URL under 64 KB for `/api/account/avatar`. */
private suspend fun resizeAvatarUri(context: android.content.Context, uri: Uri): String = withContext(Dispatchers.IO) {
    val raw = context.contentResolver.openInputStream(uri)?.use { it.readBounded(Attachments.MAX_IN_MEMORY_IMAGE_BYTES) }
        ?: throw IllegalStateException("Could not read that image (or it is too large).")
    val src = Attachments.decodeScaled(raw, 512, software = true)
        ?: throw IllegalStateException("Could not decode that image.")
    val side = minOf(src.width, src.height)
    val sx = (src.width - side) / 2
    val sy = (src.height - side) / 2
    val cropped = android.graphics.Bitmap.createBitmap(src, sx, sy, side, side)
    val scaled = android.graphics.Bitmap.createScaledBitmap(cropped, 128, 128, true)
    try {
        for (q in listOf(82, 68, 52)) {
            val out = java.io.ByteArrayOutputStream()
            scaled.compress(android.graphics.Bitmap.CompressFormat.JPEG, q, out)
            val b64 = android.util.Base64.encodeToString(out.toByteArray(), android.util.Base64.NO_WRAP)
            val url = "data:image/jpeg;base64,$b64"
            if (url.length <= 65_536) return@withContext url
        }
        throw IllegalStateException("Choose a smaller image under 64 KB.")
    } finally {
        if (scaled !== cropped && !scaled.isRecycled) scaled.recycle()
        if (cropped !== src && !cropped.isRecycled) cropped.recycle()
        if (!src.isRecycled) src.recycle()
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun ProfileAvatarSection() {
    val model = LocalModel.current
    val context = LocalContext.current
    val account = model.account ?: return
    var saving by remember { mutableStateOf(false) }

    fun saveAvatar(next: String?) {
        if (saving) return
        saving = true
        model.scope.launch {
            try {
                val res = model.api.updateAccountAvatar(next)
                model.updateProfilePicture(res.avatar ?: res.googlePicture)
                model.say(if (next != null) "Profile icon updated" else "Profile icon reset")
            } catch (_: Exception) {
                model.say("Couldn't update profile icon.")
            } finally {
                saving = false
            }
        }
    }

    val pickPhoto = rememberLauncherForActivityResult(ActivityResultContracts.PickVisualMedia()) { uri ->
        if (uri == null || saving) return@rememberLauncherForActivityResult
        saving = true
        model.scope.launch {
            try {
                val dataUrl = resizeAvatarUri(context, uri)
                val res = model.api.updateAccountAvatar(dataUrl)
                model.updateProfilePicture(res.avatar ?: res.googlePicture)
                model.say("Profile photo updated")
            } catch (e: Exception) {
                model.say(e.message ?: "Couldn't update profile photo.")
            } finally {
                saving = false
            }
        }
    }

    FormSection("Profile photo & icon", "Shown next to your messages and in shared spaces. Spaces you join anonymously always show a random alias instead.") {
        Row(
            Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 8.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(14.dp),
        ) {
            Avatar(account, 52.dp)
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                OutlinedButton(
                    onClick = { pickPhoto.launch(PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageOnly)) },
                    enabled = !saving,
                ) { Text("Upload photo") }
                if (!account.picture.isNullOrBlank()) {
                    TextButton(onClick = { saveAvatar(null) }, enabled = !saving) { Text("Reset") }
                }
            }
        }
        FlowRow(
            Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 4.dp),
            horizontalArrangement = Arrangement.spacedBy(6.dp),
            verticalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            for (em in PROFILE_EMOJIS) {
                val active = account.picture == em
                Box(
                    Modifier
                        .size(36.dp)
                        .clip(CircleShape)
                        .background(if (active) Theme.accentSoft else Theme.sunken)
                        .border(1.dp, if (active) Theme.accent else Theme.line, CircleShape)
                        .clickable(enabled = !saving) { saveAvatar(em) },
                    contentAlignment = Alignment.Center,
                ) {
                    Text(em, fontSize = 18.sp)
                }
            }
        }
    }
}

/** Feed algorithm for every Feed Space, also from the gear in all feeds. */
@Composable
private fun SettingsFeedsPage(back: () -> Unit) {
    Column(Modifier.fillMaxSize().background(Theme.bg)) {
        TopBar("Feeds", null, filters = false, eye = false, back = back)
        FormScrollColumn(bottomPadding = 32.dp) { FeedAlgorithmSection() }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun SettingsFeaturesPage(back: () -> Unit) {
    val model = LocalModel.current
    val state = model.features
    val activeGoals = FeatureFlags.activeGoalsFromResolved(state.resolved)
    val userFeatures = FeatureFlags.META.filter { it.userToggleable }

    fun toggleGoal(goalId: String) {
        val nextGoals = if (goalId == "simple") {
            listOf("simple")
        } else {
            val current = activeGoals.filter { it != "simple" }
            val toggled = if (goalId in current) current - goalId else current + goalId
            toggled.ifEmpty { listOf("simple") }
        }
        model.updateFeatures(
            overrides = FeatureFlags.overridesFromGoals(nextGoals),
            goals = nextGoals,
        )
    }

    fun toggleFeature(key: String, enabled: Boolean) {
        val nextResolved = state.resolved.toMutableMap().apply { put(key, enabled) }
        model.updateFeatures(
            overrides = mapOf(key to enabled),
            goals = FeatureFlags.activeGoalsFromResolved(nextResolved),
        )
    }

    Column(Modifier.fillMaxSize().background(Theme.bg)) {
        TopBar("Features", null, filters = false, eye = false, back = back)
        FormScrollColumn(bottomPadding = 32.dp) {
            FormSection(
                "What do you mainly use Notes for?",
                "Core basics — Journal, Notes, Todos, Photos, Links, Files, Map, Stickers, and simple Voice/Video Calls — always stay on. Pick your main uses above to turn specialized tools on or off in one tap.",
            ) {
                FlowRow(
                    Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 10.dp),
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    for (goal in FeatureFlags.USAGE_GOALS) {
                        val active = goal.id in activeGoals
                        Box(
                            Modifier
                                .clip(RoundedCornerShape(18.dp))
                                .background(if (active) Theme.accent else Theme.sunken)
                                .border(1.dp, if (active) Theme.accent else Theme.line, RoundedCornerShape(18.dp))
                                .toggleable(
                                    value = active,
                                    role = androidx.compose.ui.semantics.Role.Checkbox,
                                    onValueChange = { toggleGoal(goal.id) },
                                )
                                .padding(horizontal = 14.dp, vertical = 8.dp),
                        ) {
                            Text(
                                goal.label,
                                fontSize = 13.5.sp,
                                fontWeight = if (active) FontWeight.SemiBold else FontWeight.Medium,
                                color = if (active) Theme.onAccent else Theme.text,
                            )
                        }
                    }
                }
            }

            FormSection(
                "Specialized features",
                "Turning a feature off only hides it from menus and sidebars — your existing notes, todos, and spaces stay completely safe and reappear if you turn it back on.",
            ) {
                userFeatures.forEachIndexed { i, meta ->
                    if (i > 0) FormDivider()
                    val adminDisabled = !state.isServerAllowed(meta.key)
                    val on = state.isEnabled(meta.key)
                    SwitchRow(meta.title, on, enabled = !adminDisabled) { next ->
                        if (!adminDisabled) toggleFeature(meta.key, next)
                    }
                    FormText(
                        meta.description + if (adminDisabled) " (Currently turned off by the app administrator.)" else "",
                    )
                }
            }
        }
    }
}

@Composable
private fun ChatPrivacySection() {
    val model = LocalModel.current
    var privacy by remember { mutableStateOf<dev.notesapp.core.ChatPrivacy?>(null) }
    var saving by remember { mutableStateOf(false) }

    LaunchedEffect(model.accountId) {
        runCatching { model.api.chatPrivacy() }.onSuccess { privacy = it }
    }

    fun toggle(shareOnline: Boolean? = null, shareRead: Boolean? = null) {
        val prev = privacy ?: return
        if (saving) return
        privacy = prev.copy(
            shareOnline = shareOnline ?: prev.shareOnline,
            shareRead = shareRead ?: prev.shareRead,
        )
        saving = true
        model.scope.launch {
            try {
                privacy = model.api.updateChatPrivacy(shareOnline = shareOnline, shareRead = shareRead)
            } catch (_: Exception) {
                privacy = prev
                model.say("Connect to the internet to change chat privacy.")
            } finally {
                saving = false
            }
        }
    }

    FormSection("Shared spaces activity") {
        SwitchRow("Share online status", privacy?.shareOnline ?: true) { on -> toggle(shareOnline = on) }
        FormText("Show when you’re online or last seen in shared spaces. Turning this off also hides others’ online status from you.")
        FormDivider()
        SwitchRow("Share read status", privacy?.shareRead ?: true) { on -> toggle(shareRead = on) }
        FormText("Show double checks (✓✓) when you’ve read messages in shared spaces. Turning this off also hides whether others have read your messages.")
    }
}

@Composable
private fun DriveStorageMeter(storage: DriveStorage, appBytes: Long) {
    val context = LocalContext.current
    val pct = storage.limit?.takeIf { it > 0 }?.let { (storage.used.toFloat() / it.toFloat()).coerceIn(0f, 1f) }
    val tint = when {
        pct != null && pct >= 0.95f -> Theme.alert
        pct != null && pct >= 0.85f -> Color(0xFFDE8A3A)
        else -> Theme.accent
    }
    Column(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 6.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
            Text(
                storage.limit?.let { "${Formatter.formatFileSize(context, storage.used)} of ${Formatter.formatFileSize(context, it)} used" }
                    ?: "${Formatter.formatFileSize(context, storage.used)} used",
                Modifier.weight(1f),
                fontSize = 14.sp,
                fontWeight = FontWeight.Medium,
                color = Theme.text,
            )
            if (pct != null) {
                Text(
                    "${(pct * 100f).roundToInt()}%",
                    fontSize = 14.sp,
                    fontWeight = FontWeight.SemiBold,
                    color = if (pct >= 0.85f) tint else Theme.muted,
                )
            }
        }
        if (pct != null) {
            LinearProgressIndicator(
                progress = { pct },
                modifier = Modifier.fillMaxWidth(),
                color = tint,
                trackColor = Theme.sunken,
            )
        }
        if (appBytes > 0) {
            Text(
                "About ${Formatter.formatFileSize(context, appBytes)} is from photos, videos and files in this app.",
                fontSize = 13.sp,
                color = Theme.muted,
            )
        }
    }
}

private typealias DocumentExporter = (filename: String, error: String, build: () -> ByteArray) -> Unit

@Composable
private fun rememberMarkdownExporter(exportDoc: DocumentExporter = rememberDocumentExporter()): () -> Unit {
    val model = LocalModel.current
    return remember(model, exportDoc) {
        {
            exportDoc("notes-markdown-${DateKey.today()}.zip", "Couldn't prepare the export.") {
                // Read model.index after SAF returns so spaces locked remotely while the picker was open are excluded.
                val locked = model.lockedVaults
                val index = model.index
                if (index.live.any { it.vaultId in locked }) {
                    throw kotlinx.coroutines.CancellationException("Space locked during export")
                }
                Backup.zip(Backup.markdownFiles(index))
            }
        }
    }
}

@Composable
private fun SettingsAccountPage(back: () -> Unit, openData: () -> Unit) {
    val model = LocalModel.current
    val context = LocalContext.current
    var drive by remember { mutableStateOf<DriveStorageStatus?>(null) }
    var offline by remember { mutableStateOf(false) }
    var reload by remember { mutableIntStateOf(0) }
    var deleting by remember { mutableStateOf(false) }
    val exportMarkdown = rememberMarkdownExporter()
    LaunchedEffect(reload, model.driveReturned) {
        offline = false
        try { drive = model.api.driveStorage() } catch (_: Exception) { offline = true }
    }
    Column(Modifier.fillMaxSize().background(Theme.bg)) {
        TopBar("Account and sync", null, filters = false, eye = false, back = back)
        FormScrollColumn(bottomPadding = 32.dp) {
            FormSection("Account") {
                model.account?.let { account ->
                    val synced = model.sync?.let { val s = model.syncStatus; " " + s.summary + (s.lastSyncedAt?.let { ", last synced at " + formatMillis(it, date = null) } ?: "") + "." } ?: ""
                    FormText("Signed in as ${account.name} (${account.email}).$synced", muted = false)
                    if (account.email.lowercase().endsWith(".test")) Text(
                        "This is the demo account on your local server, for trying the app. Running npm run demo puts its sample notes back as they were and keeps anything you added, but keep notes that matter in your own account: sign out, then sign in with Google.",
                        Modifier.padding(horizontal = 16.dp, vertical = 4.dp).background(Theme.accentSoft, RoundedCornerShape(10.dp)).padding(10.dp),
                        fontSize = 14.sp, color = Theme.text,
                    )
                }
                model.sync?.let { sync -> FormButton("Sync now", enabled = model.syncStatus.state != SyncEngine.State.syncing && model.syncStatus.state != SyncEngine.State.signedOut) { model.scope.launch { sync.sync() } } }
                FormButton("Sign out", color = Theme.alert) { model.signOut() }
            }
            ProfileAvatarSection()
            FormSection("Google Drive storage") {
                val status = drive
                val storage = status?.storage
                when {
                    offline -> FormText("Connect to the internet to check Google Drive storage.")
                    status == null -> FormText("Checking Google Drive storage…")
                    !status.configured -> FormText("Photo and file storage isn't set up on this server yet.")
                    !status.connected -> {
                        FormText("Google Drive isn't connected yet. Connect it in Your data to sync photos, originals and files.")
                        FormButton("Manage Drive", onClick = openData)
                    }
                    storage != null -> {
                        DriveStorageMeter(storage, status.appBytes)
                        FormText("Connected${status.email?.let { " to $it" } ?: ""}. Originals and videos count toward your Google storage.")
                        FormButton("Manage Drive", onClick = openData)
                        val pct = storage.limit?.takeIf { it > 0 }?.let { storage.used.toDouble() / it.toDouble() } ?: 0.0
                        if (pct >= 0.85) {
                            FormButton("Manage Google storage") {
                                runCatching { context.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse("https://one.google.com/storage"))) }
                                    .onFailure { model.say("No browser available to open that link.") }
                            }
                        }
                    }
                    else -> {
                        FormText("Connected${status.email?.let { " to $it" } ?: ""}. Couldn't check Google Drive storage right now.")
                        FormButton("Try again") { reload++ }
                    }
                }
            }
            FormSection("Danger zone") {
                OpenRow("Delete account", Icons.Outlined.Delete, "Permanently erase your account and all synced notes", danger = true) { deleting = true }
            }
        }
    }
    if (deleting) DeleteAccountSheet({ deleting = false }, exportMarkdown)
}

@Composable
private fun SettingsNotificationsPage(back: () -> Unit) {
    val model = LocalModel.current
    val context = LocalContext.current
    var remindersOn by remember { mutableStateOf(Reminders.on(context)) }
    var remindAt by remember { mutableStateOf(Reminders.at(context)) }
    var lead by remember { mutableIntStateOf(Reminders.lead(context)) }
    var openVaultId by remember { mutableStateOf<String?>(null) }
    val askNotifications = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        if (granted) {
            Reminders.set(context, on = true); remindersOn = true; BackgroundSync.plan(context)
            Reminders.reschedule(context, model.index, model.vaults, model.lockedVaults)
            model.entryReminders.rescheduleOsAlarms()
        } else model.say("Notifications are off for this app. Turn them on in Android's settings.")
    }

    openVaultId?.let { vid ->
        val close = { openVaultId = null }
        BackHandler(onBack = close)
        VaultDetail(vid, back = close)
        return
    }

    val shared = model.vaults.filter { (it.members ?: 1) > 1 && !(it.hidden && it.id in model.lockedVaults) }
    Column(Modifier.fillMaxSize().background(Theme.bg)) {
        TopBar("Notifications", null, filters = false, eye = false, back = back)
        FormScrollColumn(bottomPadding = 32.dp) {
            FormSection("Reminders on this device") {
                FormText("Notifications on this device for due todos and new messages or replies in shared spaces. Waiting todos don't remind. This is set for each device.")
                FormRow("This device") {
                    if (remindersOn) {
                        TextButton(onClick = { Reminders.test(context); model.say("Sent a test reminder") }) { Text("Send a test") }
                        OutlinedButton(onClick = {
                            Reminders.set(context, on = false); remindersOn = false; BackgroundSync.plan(context)
                            Reminders.reschedule(context, model.index, model.vaults, model.lockedVaults)
                            model.entryReminders.rescheduleOsAlarms()
                            model.say("Reminders are off on this device")
                        }) { Text("Turn off") }
                    } else Button(onClick = {
                        if (Build.VERSION.SDK_INT >= 33 && ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
                            askNotifications.launch(Manifest.permission.POST_NOTIFICATIONS)
                        } else {
                            Reminders.set(context, on = true); remindersOn = true; BackgroundSync.plan(context)
                            Reminders.reschedule(context, model.index, model.vaults, model.lockedVaults)
                            model.entryReminders.rescheduleOsAlarms()
                            model.say("Reminders are on on this device")
                        }
                    }) { Text("Turn on reminders") }
                }
                val leads = listOf(0 to "At the due time", 5 to "5 minutes before", 10 to "10 minutes before", 15 to "15 minutes before", 30 to "30 minutes before", 60 to "1 hour before", 120 to "2 hours before")
                ChoiceRow("Todos with a time", leads.firstOrNull { it.first == lead }?.second ?: leads.first().second) { close ->
                    for ((m, l) in leads) MenuCheck(l, lead == m) { lead = m; Reminders.set(context, lead = m); Reminders.reschedule(context, model.index, model.vaults, model.lockedVaults); close() }
                }
                FormRow("Todos with only a date", null, Modifier.clickable {
                    showTimeKeyPicker(context, remindAt) { hhmm ->
                        remindAt = hhmm
                        Reminders.set(context, at = remindAt)
                        Reminders.reschedule(context, model.index, model.vaults, model.lockedVaults)
                    }
                }) {
                    Text(TimeKey.format(remindAt), color = Theme.accent, fontWeight = FontWeight.Medium, fontSize = 15.sp)
                }
            }
            FormSection("Shared spaces", "The default for every shared space. A space can have its own instead, from its settings.") {
                val notifyModes = listOf("all" to "All messages", "replies" to "Replies to me", "off" to "Off")
                ChoiceRow("Notify me of", notifyModes.firstOrNull { it.first == model.notifyDefault }?.second ?: "All messages") { close ->
                    for ((k, l) in notifyModes) MenuCheck(l, model.notifyDefault == k) {
                        close()
                        model.saveNotifyDefault(k)
                    }
                }
                FormDivider()
                if (shared.isEmpty()) {
                    FormText("No shared spaces yet. Their messages and replies notify you here once you have some.")
                } else {
                    shared.forEachIndexed { idx, v ->
                        if (idx > 0) FormDivider()
                        val isLocked = v.id in model.lockedVaults
                        val label = v.resolveLockedDisplay(isLocked).name
                        val prefix = if (v.notify?.mode != null) "Its own: " else "Default: "
                        val desc = prefix + (v.notify ?: VaultNotify()).describe(defaultMode = model.notifyDefault)
                        OpenRow(label, Icons.Outlined.ChatBubbleOutline, desc) { openVaultId = v.id }
                    }
                }
            }
        }
    }
}

@Composable
private fun SettingsAppearancePage(back: () -> Unit) {
    val model = LocalModel.current
    val eligible = remember(model.index, model.vaults, model.lockedVaults) { model.eligibleVisionMedia() }
    val indexedCount = eligible.count { it.id in model.photoVision }
    val missingCount = eligible.size - indexedCount
    val vp = model.visionProgress
    Column(Modifier.fillMaxSize().background(Theme.bg)) {
        TopBar("Appearance", null, filters = false, eye = false, back = back)
        FormScrollColumn(bottomPadding = 32.dp) {
            FormSection("Look", "On this device. Text size changes entries' text in the journal and an open entry.") {
                val themes = listOf("system" to "As the device", "light" to "Light", "dark" to "Dark")
                ChoiceRow("Theme", themes.firstOrNull { it.first == Settings.theme }?.second ?: "As the device") { close ->
                    for ((k, l) in themes) MenuCheck(l, Settings.theme == k) { Settings.themeAs(k); close() }
                }
                val sizes = listOf("small" to "Smaller", "default" to "Default", "large" to "Larger")
                ChoiceRow("Text size", sizes.firstOrNull { it.first == Settings.textSize }?.second ?: "Default") { close ->
                    for ((k, l) in sizes) MenuCheck(l, Settings.textSize == k) { Settings.textSizeAs(k); close() }
                }
                FormDivider()
                SwitchRow("View only", model.viewOnly) { model.viewOnly = it }
            }
            FormSection("Journal display", "How web links and photos show under entries on this device. Links in the text can always be opened. The rail beside a long page gives each year room for its entries, or, nearer years larger, more room to the years nearest the one you're reading, less the further off. It changes once the rail is let go.") {
                val links = mapOf("card" to "Cards", "compact" to "One line", "off" to "Off")
                ChoiceRow("Link previews", links[Settings.linkStyle] ?: "Cards") { close -> for ((k, l) in links) MenuCheck(l, Settings.linkStyle == k) { Settings.linksAs(k); close() } }
                val photos = mapOf("large" to "Large", "thumbs" to "Thumbnails", "off" to "Off")
                ChoiceRow("Photos", photos[Settings.photoStyle] ?: "Thumbnails") { close -> for ((k, l) in photos) MenuCheck(l, Settings.photoStyle == k) { Settings.photosAs(k); close() } }
                val years = mapOf("entries" to "By entries", "near" to "Nearer years larger")
                ChoiceRow("Rail years", years[Settings.railYears] ?: "By entries") { close -> for ((k, l) in years) MenuCheck(l, Settings.railYears == k) { Settings.railYearsAs(k); close() } }
            }
            FormSection("Photos", "Stack similar photos groups rapid shots within 20 seconds into one Top-pick tile. Search inside photos is off unless you turn it on. Photos you add are then read by AI on the app's server (Cloudflare), for the things, scenes and text in them, so search finds them, and what you search photos for goes there too. Never for spaces that are encrypted or locked by a PIN, nor what you search for while one is open and searched too.") {
                SwitchRow("Stack similar photos", Settings.photoStacks) { Settings.photoStacksAs(it) }
                if (model.isFeatureEnabled(FeatureFlags.PHOTO_AI)) {
                    FormDivider()
                    SwitchRow("Search inside photos", Settings.photoSearch) { Settings.photoSearchAs(it) }
                    if (Settings.photoSearch && eligible.isNotEmpty()) {
                        FormDivider()
                        Row(
                            Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 10.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Text(
                                if (vp.running) "Scanning ${vp.done} of ${vp.total} photos…"
                                else "$indexedCount of ${eligible.size} photos indexed",
                                fontSize = 13.sp,
                                color = Theme.muted,
                                modifier = Modifier.weight(1f),
                            )
                            if (vp.running) {
                                OutlinedButton(onClick = { model.stopVisionScan() }) { Text("Stop") }
                            } else if (missingCount > 0) {
                                OutlinedButton(onClick = { model.backfillPhotoVision() }) { Text("Scan older photos") }
                            }
                        }
                        if (vp.limited) {
                            FormText("Daily photo scan limit reached. Try again tomorrow.")
                        } else if (vp.unavailable) {
                            FormText("Photo scanning isn't enabled on this server.")
                        }
                    }
                }
                FormDivider()
                val scannablePeople = remember(model.index, model.vaults, model.lockedVaults) { model.scannablePeoplePhotos() }
                val peopleData = PhotoPeopleStore.data
                val scannedPeopleCount = remember(scannablePeople, peopleData) {
                    val s = peopleData.scanned.toSet()
                    scannablePeople.count { it.photoId in s }
                }
                val remainingPeople = scannablePeople.size - scannedPeopleCount
                Column(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 10.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text("People (on-device)", fontSize = 15.sp, fontWeight = FontWeight.Medium, color = Theme.text)
                    Text(
                        if (PhotoPeopleStore.running) "Scanning ${PhotoPeopleStore.done} of ${PhotoPeopleStore.total} photos…"
                        else "$scannedPeopleCount of ${scannablePeople.size} photos scanned · ${peopleData.people.size} ${if (peopleData.people.size == 1) "person" else "people"}",
                        fontSize = 13.sp,
                        color = Theme.muted,
                    )
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        if (PhotoPeopleStore.running) {
                            OutlinedButton(onClick = { PhotoPeopleStore.stopScan() }) { Text("Stop") }
                        } else {
                            if (remainingPeople > 0) {
                                OutlinedButton(onClick = { PhotoPeopleStore.scanPhotos(model, scannablePeople) }) {
                                    Text("Scan photos for people ($remainingPeople)")
                                }
                            }
                            if (peopleData.people.isNotEmpty() || peopleData.scanned.isNotEmpty()) {
                                OutlinedButton(onClick = {
                                    PhotoPeopleStore.clearAll()
                                    model.say("People data cleared")
                                }) { Text("Reset people") }
                            }
                        }
                    }
                    PhotoPeopleStore.error?.let { Text(it, fontSize = 12.sp, color = Theme.alert) }
                }
            }
            FormSection("Map", "How maps look on this device: the Map, and where you pick a place. Auto is Bright while the app is light and Night blue while it’s dark. You can also change it on the Map. Places are named on this device, from GeoNames.") {
                ChoiceRow("Map style", MapLook.of(Settings.mapLook).label) { close ->
                    for (l in MapLook.entries) MenuCheck(l.label, Settings.mapLook == l.key) { Settings.mapLookAs(l.key); close() }
                }
            }
            FormSection("Calendar") {
                val starts = listOf("auto" to "As the language", "sunday" to "Sunday", "monday" to "Monday")
                ChoiceRow("Weeks start on", starts.firstOrNull { it.first == Settings.weekStart }?.second ?: "As the language") { close ->
                    for ((k, l) in starts) MenuCheck(l, Settings.weekStart == k) { Settings.weekStartAs(k); close() }
                }
            }
        }
    }
}

@Composable
private fun SettingsWritingPage(back: () -> Unit) {
    val model = LocalModel.current
    val context = LocalContext.current
    var openVaultId by remember { mutableStateOf<String?>(null) }
    val askLocation = rememberLauncherForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) { granted ->
        if (granted[Manifest.permission.ACCESS_FINE_LOCATION] == true || granted[Manifest.permission.ACCESS_COARSE_LOCATION] == true) {
            Settings.addPlaceAs("on")
        } else {
            model.say("Location access is turned off. Allow it in Android's settings.")
        }
    }

    openVaultId?.let { vid ->
        val close = { openVaultId = null }
        BackHandler(onBack = close)
        VaultDetail(vid, back = close)
        return
    }

    val own = model.shownVaults.filter { Settings.placeChoices[it.id] != null }
    Column(Modifier.fillMaxSize().background(Theme.bg)) {
        TopBar("Writing", null, filters = false, eye = false, back = back)
        FormScrollColumn(bottomPadding = 32.dp) {
            val copyNote = when (Settings.copyStyle) {
                "markdown" -> "Copied text is Markdown, with **bold**, - lists and [links](…), and copied todos read [ ] Title @date #tag."
                "plain" -> "Copied text is just the words: lists keep their markers, links show their addresses."
                else -> "Copied text keeps its bold, lists and links in apps like Gmail, Keep and Docs, and is plain words where only text goes."
            }
            val pasteChoice = PasteStyle.of(Settings.pasteStyle)
            FormSection("Copy & paste", "$copyNote Entries pasted back into the journal come back whole either way. ${pasteChoice.note} Code blocks always take text as it is.") {
                val styles = mapOf("rich" to "Rich text", "markdown" to "Markdown", "plain" to "Plain text")
                ChoiceRow("Copy as", styles[Settings.copyStyle] ?: "Rich text") { close -> for ((k, l) in styles) MenuCheck(l, Settings.copyStyle == k) { Settings.copyAs(k); close() } }
                ChoiceRow("Paste as", pasteChoice.label) { close -> for (p in PasteStyle.entries) MenuCheck(p.label, Settings.pasteStyle == p.key) { Settings.pasteAs(p.key); close() } }
            }
            val locNote = if (Settings.addPlace == "on") {
                "Each entry written on this device gets where it was written, shown under it and in the open entry, where it can be taken off. Everyone in a shared space sees it; an encrypted space keeps it encrypted."
            } else {
                "Entries get a place only when you add one from + in the writing box. On, each entry written on this device gets where it was written."
            }
            FormSection("Location", locNote) {
                val opts = listOf("off" to "Off", "on" to "On")
                ChoiceRow("Add location to new entries", if (Settings.addPlace == "on") "On" else "Off") { close ->
                    for ((k, l) in opts) MenuCheck(l, Settings.addPlace == k) {
                        close()
                        if (k == "on" && !hasLocationPermission(context)) {
                            askLocation.launch(arrayOf(Manifest.permission.ACCESS_FINE_LOCATION, Manifest.permission.ACCESS_COARSE_LOCATION))
                        } else {
                            Settings.addPlaceAs(k)
                        }
                    }
                }
                for (v in own) {
                    FormDivider()
                    val label = v.resolveLockedDisplay(v.id in model.lockedVaults).name
                    OpenRow(label, Icons.Outlined.LocationOn, if (Settings.placeChoices[v.id] == "on") "On (this space's own)" else "Off (this space's own)") {
                        openVaultId = v.id
                    }
                }
            }
        }
    }
}

@Composable
private fun SettingsHistoryPage(back: () -> Unit) {
    Column(Modifier.fillMaxSize().background(Theme.bg)) {
        TopBar("Settings history", null, filters = false, eye = false, back = back)
        SettingsHistoryView(null, Modifier.weight(1f))
    }
}

@Composable
private fun SettingsPrivacyPage(back: () -> Unit) {
    val model = LocalModel.current
    var openHidden by remember { mutableStateOf(false) }
    var openAiApps by remember { mutableStateOf(false) }
    var openSettingsHistory by remember { mutableStateOf(false) }

    if (openHidden) {
        val close = { openHidden = false }
        BackHandler(onBack = close)
        HiddenSpacePage(close)
        return
    }

    if (openAiApps) {
        val close = { openAiApps = false }
        BackHandler(onBack = close)
        SettingsAiAppsPage(back = close)
        return
    }

    if (openSettingsHistory) {
        val close = { openSettingsHistory = false }
        BackHandler(onBack = close)
        SettingsHistoryPage(back = close)
        return
    }

    Column(Modifier.fillMaxSize().background(Theme.bg)) {
        TopBar("Privacy and security", null, filters = false, eye = false, back = back)
        FormScrollColumn(bottomPadding = 32.dp) {
            ChatPrivacySection()
            val privateSpacesOn = model.isFeatureEnabled(FeatureFlags.PRIVATE_SPACES)
            val hasPrivate = model.vaults.any { it.isPrivate || it.isEncrypted }
            val hasHidden = model.vaults.any { it.hidden }
            if (privateSpacesOn || hasPrivate) {
                FormSection("Screen-Locked spaces", "How long a Screen-Locked space stays open on this device with nothing done. Leaving the space locks it as soon as you switch away; it always locks when you leave the app or the screen turns off.") {
                    val options = listOf("space" to "Leaving the space", "1" to "1 minute", "5" to "5 minutes", "15" to "15 minutes", "leave" to "Leaving the app")
                    ChoiceRow("Lock after", options.firstOrNull { it.first == Settings.lockAfter }?.second ?: "5 minutes") { close ->
                        for ((k, l) in options) MenuCheck(l, Settings.lockAfter == k) {
                            Settings.lockAfterAs(k)
                            model.onLockAfterChanged()
                            close()
                        }
                    }
                }
            }
            FormSection(
                "Anonymous usage & crash reports",
                "Counts screens visited, features used, and scrubbed crash errors on this device so we can fix bugs and improve the app. Never includes your notes, titles, search words, space names, or personal data.",
            ) {
                SwitchRow("Share anonymous diagnostics", Settings.telemetryEnabled) { on ->
                    Settings.telemetryEnabledAs(on)
                    if (!on) model.telemetry.clearPending()
                }
            }
            if (privateSpacesOn || hasHidden) {
                FormSection("Hidden spaces", "A hidden space stays out of the app until its PIN is entered.") {
                    OpenRow("Open a hidden space", Icons.Outlined.Lock) { openHidden = true }
                }
            }
            if (model.isFeatureEnabled(FeatureFlags.AI_MCP)) {
                // Separate heading so "AI apps" uniquely names the clickable row without repeating it above.
                FormSection("AI connections", "Claude and other AI apps can read and edit spaces you open to them.") {
                    OpenRow("AI apps", Icons.Outlined.AutoAwesome, "Connector address, space access, active sessions") { openAiApps = true }
                }
            }
            FormSection("Settings history", "What was changed in settings, by you, by others in shared spaces and by AI apps, with a way to change most of it back.") {
                OpenRow("See settings history", Icons.Outlined.History) { openSettingsHistory = true }
            }
        }
    }
}

/** Dedicated AI apps sub-page: connector address, default & per-space AI access, temporary sessions, and connected app activity. */
@Composable
private fun SettingsAiAppsPage(back: () -> Unit) {
    val model = LocalModel.current
    val context = LocalContext.current
    var apps by remember { mutableStateOf<List<ConnectedApp>?>(null) }
    var counts7d by remember { mutableStateOf<Map<String, Int>>(emptyMap()) }
    var expandedAppId by remember { mutableStateOf<String?>(null) }
    var defaultAiAccess by remember { mutableStateOf<String?>(null) }
    var settingsAllowed by remember { mutableStateOf<Boolean?>(null) }
    var savingAiDefault by remember { mutableStateOf(false) }
    var aiVaultFilter by remember { mutableStateOf("") }
    var filteringAiVaults by remember { mutableStateOf(false) }
    var reload by remember { mutableIntStateOf(0) }
    var openHistory by remember { mutableStateOf(false) }

    LaunchedEffect(reload) {
        if (!model.isFeatureEnabled(FeatureFlags.AI_MCP)) return@LaunchedEffect
        model.repo.metaString(dev.notesapp.core.VaultOps.DEFAULT_AI_KEY)?.let { stored ->
            if (defaultAiAccess == null) defaultAiAccess = stored
        }
        runCatching {
            val info = model.api.aiAppsInfo()
            apps = info.apps
            defaultAiAccess = info.default_access ?: "write"
            settingsAllowed = info.settings == true
            model.repo.setMetaString(dev.notesapp.core.VaultOps.DEFAULT_AI_KEY, defaultAiAccess)
            if (info.apps.isNotEmpty()) {
                runCatching { model.api.aiActivity(limit = 0) }.onSuccess { counts7d = it.counts_7d }
            }
        }
    }

    if (openHistory) {
        val close = { openHistory = false }
        BackHandler(onBack = close)
        SettingsHistoryPage(back = close)
        return
    }

    Column(Modifier.fillMaxSize().background(Theme.bg)) {
        TopBar("AI apps", null, filters = false, eye = false, back = back)
        FormScrollColumn(bottomPadding = 32.dp) {
            FormSection("Connector", "Claude and other AI apps can read and edit spaces you open to them. In the app, add a custom connector with this address.") {
                FormRow("Connector address")
                SelectionContainer { Text(model.api.mcpUrl, Modifier.padding(horizontal = 16.dp), fontFamily = Theme.mono, fontSize = 13.sp, color = Theme.text) }
                FormButton("Copy address") { copyToClipboard(context, model.api.mcpUrl, "Connector address"); model.say("Copied") }
            }
            FormSection("Space access") {
                val aiLabels = mapOf("off" to "Off", "read" to "Read", "write" to "Read and write")
                val ownedOpen = model.vaults.filter { it.isOwner && !it.isPrivate }
                val ownedConfigurable = model.vaults.filter { it.isOwner && !it.isEncrypted && (!it.isPrivate || it.id !in model.lockedVaults) }
                val shownDefault = defaultAiAccess ?: ownedOpen.firstOrNull { it.ai_access_override == null }?.ai_access ?: "write"
                ChoiceRow("Default for open spaces", aiLabels[shownDefault] ?: "Read and write") { close ->
                    for ((k, l) in aiLabels) MenuCheck(l, shownDefault == k) {
                        close()
                        if (savingAiDefault) return@MenuCheck
                        model.scope.launch {
                            savingAiDefault = true
                            try {
                                model.repo.setAiDefaultLocal(model.accountId, k)
                                defaultAiAccess = k
                                model.refresh()
                                model.sync?.schedule(model.scope, 0)
                                model.say("Default AI access updated")
                            } catch (_: Exception) {
                                model.say("That change couldn't be saved.")
                            } finally { savingAiDefault = false }
                        }
                    }
                }
                FormText("Applies to every unlocked space you own, including new ones, unless you choose otherwise below. Screen-Locked spaces default to off; end-to-end encrypted spaces are always off.")
                ActiveAiSessions()
                FormDivider()
                SwitchRow("Let AI apps change settings", settingsAllowed == true) { on ->
                    if (settingsAllowed == null) return@SwitchRow
                    settingsAllowed = on
                    model.scope.launch {
                        try {
                            model.api.setAiSettingsAllowed(on)
                            model.say(if (on) "AI apps may change settings" else "AI apps may no longer change settings")
                        } catch (_: Exception) {
                            settingsAllowed = !on
                            model.say("Connect to the internet to change this.")
                        }
                    }
                }
                FormText("In spaces they may read and write: a space's name, description, rules and archiving (where you're its owner or an admin), your notifications for it, and pinning it; and your default for shared spaces' notifications. Never AI access, PINs, encryption, hidden spaces or people.")
                if (ownedConfigurable.size > 6) {
                    if (filteringAiVaults) {
                        FormField(aiVaultFilter, { aiVaultFilter = it }, "Filter spaces…")
                        FormButton("Done filtering") { aiVaultFilter = ""; filteringAiVaults = false }
                    } else {
                        FormRow("Per-space access (${ownedConfigurable.size})") {
                            TextButton(onClick = { filteringAiVaults = true }) { Text("Filter") }
                        }
                    }
                }
                val q = if (ownedConfigurable.size > 6 && filteringAiVaults) aiVaultFilter.trim().lowercase() else ""
                val shownVaults = if (q.isEmpty()) ownedConfigurable else ownedConfigurable.filter { it.name.lowercase().contains(q) }
                val defaultLabel = "Default (${aiLabels[shownDefault] ?: "Off"})"
                for (v in shownVaults) {
                    if (v.isPrivate) {
                        val currentLabel = if (v.ai_access == "off") "Off (default)" else (aiLabels[v.ai_access] ?: "Off (default)")
                        ChoiceRow("${v.name} (Screen-Locked)", currentLabel) { close ->
                            MenuCheck("Off (default)", v.ai_access == "off") {
                                close()
                                model.scope.launch {
                                    runCatching { VaultEncryption(model).save(v, VaultChanges(ai_access = "default")) }
                                        .onSuccess { model.say("AI access changed") }
                                        .onFailure { model.say("That change couldn't be saved.") }
                                }
                            }
                            for ((k, l) in aiLabels) if (k != "off") MenuCheck(l, v.ai_access == k) {
                                close()
                                model.scope.launch {
                                    runCatching { VaultEncryption(model).save(v, VaultChanges(ai_access = k)) }
                                        .onSuccess { model.say("AI access changed") }
                                        .onFailure { model.say("That change couldn't be saved.") }
                                }
                            }
                        }
                    } else {
                        val current = v.aiAccessSetting
                        val currentLabel = if (current == "default") defaultLabel else (aiLabels[current] ?: "Off")
                        ChoiceRow(v.name, currentLabel) { close ->
                            MenuCheck(defaultLabel, current == "default") {
                                close()
                                model.scope.launch {
                                    runCatching { VaultEncryption(model).save(v, VaultChanges(ai_access = "default")) }
                                        .onSuccess { model.say("AI access changed") }
                                        .onFailure { model.say("That change couldn't be saved.") }
                                }
                            }
                            for ((k, l) in aiLabels) MenuCheck(l, current == k) {
                                close()
                                model.scope.launch {
                                    runCatching { VaultEncryption(model).save(v, VaultChanges(ai_access = k)) }
                                        .onSuccess { model.say("AI access changed") }
                                        .onFailure { model.say("That change couldn't be saved.") }
                                }
                            }
                        }
                    }
                }
                if (q.isNotEmpty() && shownVaults.isEmpty()) FormText("No space matches \"$aiVaultFilter\".")
                val lockedPrivateCount = model.vaults.count { it.isOwner && it.isPrivate && !it.isEncrypted && it.id in model.lockedVaults && !it.hidden }
                if (lockedPrivateCount > 0) FormText("$lockedPrivateCount Screen-Locked ${if (lockedPrivateCount == 1) "space is locked" else "spaces are locked"} — unlock ${if (lockedPrivateCount == 1) "it" else "them"} first to change AI access (off by default).")
                val encryptedCount = model.vaults.count { it.isEncrypted && !(it.hidden && it.id in model.lockedVaults) }
                if (encryptedCount > 0) FormText("$encryptedCount ${if (encryptedCount == 1) "encrypted space is" else "encrypted spaces are"} always off.")
                val sharedOpen = model.vaults.filter { !it.isOwner && !it.isPrivate && !it.isWithheld && it.ai_access != "off" }
                if (sharedOpen.isNotEmpty()) FormText("Shared spaces open to AI (read only): " + sharedOpen.joinToString(", ") { it.name } + ".")
            }
            FormSection("Connected apps") {
                for (app in apps.orEmpty()) {
                    val count7d = counts7d[app.name] ?: 0
                    val lastUsed = app.last_used_at?.let { "Last used " + formatMillis(it) } ?: "Not used yet"
                    val sub = if (count7d > 0) "$lastUsed · $count7d ${if (count7d == 1) "change" else "changes"} in 7d" else lastUsed
                    val open = expandedAppId == app.id
                    FormRow(app.name, sub) {
                        TextButton(onClick = { expandedAppId = if (open) null else app.id }) {
                            Text(if (open) "Hide" else "Activity")
                        }
                        TextButton(onClick = { model.scope.launch { runCatching { model.api.disconnectAiApp(app.id) }; reload++ } }) {
                            Text("Disconnect", color = Theme.alert)
                        }
                    }
                    if (open) {
                        AiActivityFeed(
                            appName = app.name,
                            onCounts = { counts7d = it },
                            onOpenSettingsHistory = { openHistory = true },
                        )
                    }
                }
                if (apps?.isEmpty() == true) FormText("No AI app is connected.")
            }
        }
    }
}

/** Expandable per-app AI activity list with inline one-click Undo for card edits and settings changes. */
@Composable
private fun AiActivityFeed(
    appName: String,
    onCounts: (Map<String, Int>) -> Unit,
    onOpenSettingsHistory: () -> Unit,
) {
    val model = LocalModel.current
    var items by remember(appName) { mutableStateOf<List<dev.notesapp.core.AiActivityItem>?>(null) }
    var failed by remember(appName) { mutableStateOf(false) }
    var round by remember(appName) { mutableIntStateOf(0) }
    var busyId by remember(appName) { mutableStateOf<String?>(null) }
    var undoneIds by remember(appName) { mutableStateOf<Set<String>>(emptySet()) }

    LaunchedEffect(appName) {
        runCatching { model.sync?.sync() }
    }
    LaunchedEffect(appName, round) {
        try {
            val res = model.api.aiActivity(via = appName, limit = 20)
            items = res.items
            failed = false
            onCounts(res.counts_7d)
        } catch (_: Exception) {
            failed = true
        }
    }

    val decodedChanges = remember(items, model.cardsVersion, model.lockedVaults) {
        val map = HashMap<String, dev.notesapp.core.Change>()
        for (item in items.orEmpty()) {
            if (item.kind != "card" || item.locked || item.undo == null) continue
            val recent = item.toRecentVersion() ?: continue
            runCatching { model.repo.syncedChange(recent) }.getOrNull()?.let { map[item.id] = it }
        }
        map
    }

    Column(
        Modifier
            .fillMaxWidth()
            .padding(horizontal = 16.dp, vertical = 6.dp)
            .clip(RoundedCornerShape(10.dp))
            .background(Theme.sunken)
            .padding(horizontal = 12.dp, vertical = 8.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        when {
            failed -> Text("Connect to the internet to see recent activity for $appName.", fontSize = 13.sp, color = Theme.muted)
            items == null -> Text("Loading recent activity…", fontSize = 13.sp, color = Theme.muted)
            else -> {
                val visible = items.orEmpty().filter { item ->
                    val vid = if (item.kind == "card") item.vault_id else item.change?.vault_id
                    if (vid == null) true
                    else {
                        val v = model.vault(vid)
                        !(v != null && v.hidden && vid in model.lockedVaults)
                    }
                }
                if (visible.isEmpty()) {
                    Text("No recent edits or settings changes from $appName yet.", fontSize = 13.sp, color = Theme.muted)
                } else {
                    for (item in visible.take(15)) {
                        val isUndone = item.id in undoneIds
                        val settingChange = item.change
                        if (item.kind == "setting" && settingChange != null) {
                            val c = settingChange
                            val desc = dev.notesapp.core.SettingsChanges.describe(c)
                            val targetVault = c.vault_id?.let { model.vault(it) }
                            val isLocked = c.vault_id != null && c.vault_id in model.lockedVaults
                            val space = when {
                                targetVault != null -> targetVault.resolveLockedDisplay(isLocked).name
                                isLocked -> "Locked space"
                                else -> c.vault_name
                            }
                            val hideDetail = isLocked && c.field in setOf("name", "description", "locked_display")
                            val settingText = if (hideDetail) desc.what else desc.what + (desc.to?.let { ": $it" } ?: "")
                            val canUndoSetting = !isUndone && !isLocked && item.is_latest != false && c.field in dev.notesapp.core.SettingsChanges.REVERTIBLE
                            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                Text(
                                    "Setting",
                                    Modifier.clip(RoundedCornerShape(6.dp)).background(Theme.surface).padding(horizontal = 6.dp, vertical = 2.dp),
                                    fontSize = 11.sp, lineHeight = 15.sp, fontWeight = FontWeight.SemiBold, color = Theme.muted,
                                )
                                Column(Modifier.weight(1f).clickable { onOpenSettingsHistory() }) {
                                    Text(
                                        settingText,
                                        fontSize = 13.5.sp,
                                        color = if (isUndone) Theme.muted else Theme.text,
                                        maxLines = 2,
                                    )
                                    Text(
                                        (space?.let { "$it · " } ?: "") + formatMillis(item.at),
                                        fontSize = 11.5.sp,
                                        color = Theme.muted,
                                    )
                                }
                                when {
                                    isUndone -> Text("Undone", fontSize = 12.sp, color = Theme.muted)
                                    canUndoSetting -> TextButton(
                                        enabled = busyId != item.id,
                                        onClick = {
                                            busyId = item.id
                                            model.scope.launch {
                                                try {
                                                    revertSettingsChange(model, c)
                                                    undoneIds = undoneIds + item.id
                                                    model.say("Changed back")
                                                    round++
                                                } catch (_: Exception) {
                                                    model.say("That couldn't be changed back here.")
                                                } finally {
                                                    busyId = null
                                                }
                                            }
                                        },
                                    ) { Text("Undo") }
                                }
                            }
                        } else if (item.kind == "card") {
                            val vid = item.vault_id
                            val targetVault = vid?.let { model.vault(it) }
                            val isLocked = item.locked || (vid != null && vid in model.lockedVaults)
                            val space = when {
                                targetVault != null -> targetVault.resolveLockedDisplay(isLocked).name
                                isLocked -> "Locked space"
                                else -> item.vault_name
                            }
                            val label = if (isLocked) "Locked entry" else item.title?.takeIf { it.isNotBlank() } ?: "Untitled"
                            val actionLabel = when (item.action) {
                                "created" -> "Created"
                                "trashed" -> "Trashed"
                                "restored" -> "Restored"
                                else -> "Edited"
                            }
                            val change = if (!isLocked) decodedChanges[item.id] else null
                            val current = item.card_id?.let { model.card(it) }
                            val canUndoCard = !isUndone && change != null && current != null &&
                                dev.notesapp.core.Changes.canUndo(change, current) && model.canEdit(current)
                            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                Text(
                                    actionLabel,
                                    Modifier.clip(RoundedCornerShape(6.dp)).background(Theme.surface).padding(horizontal = 6.dp, vertical = 2.dp),
                                    fontSize = 11.sp, lineHeight = 15.sp, fontWeight = FontWeight.SemiBold, color = Theme.accent,
                                )
                                Column(
                                    Modifier.weight(1f).clickable(enabled = !isLocked && item.card_id != null) {
                                        if (item.deleted) model.page = Page.Trash()
                                        else item.card_id?.let { model.openEntry = it }
                                    },
                                ) {
                                    Text(
                                        label,
                                        fontSize = 13.5.sp,
                                        color = if (isUndone) Theme.muted else Theme.text,
                                        maxLines = 1,
                                    )
                                    Text(
                                        (space?.let { "$it · " } ?: "") + formatMillis(item.at),
                                        fontSize = 11.5.sp,
                                        color = Theme.muted,
                                    )
                                }
                                when {
                                    isUndone -> Text("Undone", fontSize = 12.sp, color = Theme.muted)
                                    canUndoCard -> TextButton(
                                        enabled = busyId != item.id,
                                        onClick = {
                                            busyId = item.id
                                            model.scope.launch {
                                                try {
                                                    val ok = model.repo.takeBack(change)
                                                    if (!ok) {
                                                        model.say("That change can't be undone any more: the entry was changed again.")
                                                        round++
                                                    } else {
                                                        undoneIds = undoneIds + item.id
                                                        model.refresh()
                                                        model.say("Undid: ${dev.notesapp.core.Changes.describe(change)}", undoable = true)
                                                        runCatching { model.sync?.sync() }
                                                        round++
                                                    }
                                                } finally {
                                                    busyId = null
                                                }
                                            }
                                        },
                                    ) { Text("Undo") }
                                }
                            }
                        }
                    }
                    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
                        TextButton(onClick = { model.page = Page.History() }) { Text("View full history") }
                    }
                }
            }
        }
    }
}

@Composable
private fun SettingsDataPage(back: () -> Unit) {
    val model = LocalModel.current
    val context = LocalContext.current
    var drive by remember { mutableStateOf<DriveStorageStatus?>(null) }
    var offline by remember { mutableStateOf(false) }
    var reload by remember { mutableIntStateOf(0) }
    LaunchedEffect(reload, model.driveReturned) {
        offline = false
        try { drive = model.api.driveStorage() } catch (_: Exception) { offline = true }
    }
    val exportDoc = rememberDocumentExporter()
    val exportMarkdown = rememberMarkdownExporter(exportDoc)
    fun readUriBounded(uri: Uri, maxBytes: Int): ByteArray? = context.contentResolver.openInputStream(uri)?.use { stream ->
        stream.readBounded(maxBytes) ?: throw IllegalArgumentException("That file is too large to import (limit ${maxBytes / (1024 * 1024)} MB).")
    }
    fun exportBackup() {
        exportDoc("notes-backup-${DateKey.today()}.json", "Couldn't prepare the backup.") {
            val locked = model.lockedVaults
            val vaults = model.vaults.filter { it.id !in locked }
            val cards = model.cards.filter { it.vaultId !in locked && !it.sealed }
            model.trackEvent("backup_exported")
            Backup.make(vaults, cards).toByteArray()
        }
    }
    val restore = rememberLauncherForActivityResult(ActivityResultContracts.OpenDocument()) { uri: Uri? ->
        uri ?: return@rememberLauncherForActivityResult
        if (model.viewOnly) {
            model.say("This device is in view-only mode.")
            return@rememberLauncherForActivityResult
        }
        val expectedAccount = model.accountId
        val expectedRepo = model.repo
        model.scope.launch {
            try {
                val bytes = withContext(Dispatchers.IO) { readUriBounded(uri, 100 * 1024 * 1024) }
                    ?: throw IllegalArgumentException("Couldn't open that file.")
                if (model.accountId != expectedAccount || model.repo !== expectedRepo || model.viewOnly) return@launch
                val text = bytes.decodeToString()
                val (added, updated, skipped) = expectedRepo.importBackup(Backup.parse(text), model.lockedVaults)
                if (model.accountId == expectedAccount) {
                    model.say("Restored: $added added, $updated updated, $skipped already newer")
                }
            } catch (e: Exception) {
                if (model.accountId == expectedAccount) {
                    model.say(e.message ?: "That isn't a backup this app can read.")
                }
            }
        }
    }
    val import = rememberLauncherForActivityResult(ActivityResultContracts.OpenMultipleDocuments()) { uris: List<Uri> ->
        if (uris.isEmpty()) return@rememberLauncherForActivityResult
        val expectedAccount = model.accountId
        val expectedRepo = model.repo
        model.scope.launch {
            try {
                val files = withContext(Dispatchers.IO) {
                    uris.flatMap { uri ->
                        val name = context.contentResolver.queryOpenableMeta(uri).first ?: "Untitled.md"
                        val bytes = readUriBounded(uri, 50 * 1024 * 1024) ?: return@flatMap emptyList()
                        if (name.endsWith(".zip", ignoreCase = true)) Backup.filesFromZip(bytes) else listOf(name to bytes.decodeToString())
                    }
                }
                if (model.accountId != expectedAccount || model.repo !== expectedRepo) return@launch
                val r = model.save(MarkdownImport.entries(files), SaveOptions())
                if (r is SaveResult.Saved) model.say("Imported ${r.ids.size} ${if (r.ids.size == 1) "file" else "files"}", undoable = true)
            } catch (e: Exception) {
                if (model.accountId == expectedAccount) {
                    model.say(e.message ?: "Those files couldn't be imported.")
                }
            }
        }
    }

    var importingPhotos by remember { mutableStateOf(false) }
    var importingTelegram by remember { mutableStateOf(false) }
    var connectingTelegram by remember { mutableStateOf(false) }
    var importingWhatsApp by remember { mutableStateOf(false) }
    var importingNotes by remember { mutableStateOf(false) }
    var connectingNotion by remember { mutableStateOf(false) }
    var connectingCalendar by remember { mutableStateOf(false) }
    var pickingGooglePhotos by remember { mutableStateOf(false) }
    var exportingRich by remember { mutableStateOf(false) }

    Column(Modifier.fillMaxSize().background(Theme.bg)) {
        TopBar("Your data", null, filters = false, eye = false, back = back)
        FormScrollColumn(bottomPadding = 32.dp) {
            FormSection("Backup & export", "Your notes sync to your account. A backup is an extra copy you control. Unlock a Screen-Locked space first to include it.") {
                FormButton("Rich export, calendar feed & Drive backup…") { exportingRich = true }
                FormDivider()
                FormButton("Download backup", onClick = ::exportBackup)
                FormDivider()
                FormButton("Restore from backup", enabled = !model.viewOnly) {
                    if (!model.viewOnly) restore.launch(arrayOf("application/json", "*/*"))
                }
                FormDivider()
                FormButton("Quick Markdown export", onClick = exportMarkdown)
            }
            val showTelegram = model.isFeatureEnabled(FeatureFlags.TELEGRAM_SYNC)
            val showIntegrations = model.isFeatureEnabled(FeatureFlags.INTEGRATIONS)
            if (showTelegram || showIntegrations) FormSection("Connect & sync", "Keep chats, pages, and photos synced directly from your other accounts. Linked chats and Notion sources stay in sync across all your devices.") {
                if (showTelegram) {
                    val tgUser = TelegramLiveService.currentUser
                    val tgProblem = TelegramLiveService.problem
                    val tgConnecting = TelegramLiveService.connecting
                    val tgHasSession = TelegramLiveService.hasSavedSession
                    when {
                        tgUser != null -> {
                            FormRow("Telegram", "Connected as ${tgUser.displayName}" + (tgUser.phone?.let { " (+$it)" } ?: ""))
                            if (tgProblem != null) {
                                FormText(tgProblem)
                                FormDivider()
                                FormButton("Retry Telegram connection") { TelegramLiveService.retryNow(model) }
                            }
                            FormDivider()
                            FormButton("Manage Telegram chats…") { connectingTelegram = true }
                        }
                        tgConnecting || (tgHasSession && tgProblem == null) -> {
                            FormRow("Telegram", "Connecting…")
                            FormDivider()
                            FormButton("Manage Telegram…") { connectingTelegram = true }
                        }
                        tgHasSession && tgProblem != null -> {
                            FormText(tgProblem)
                            FormDivider()
                            FormButton("Retry Telegram connection") { TelegramLiveService.retryNow(model) }
                            FormDivider()
                            FormButton("Sign in to Telegram again…") { connectingTelegram = true }
                        }
                        else -> {
                            if (tgProblem != null) FormText(tgProblem)
                            FormButton("Connect Telegram…") { connectingTelegram = true }
                        }
                    }
                }
                if (showIntegrations) {
                    if (showTelegram) FormDivider()
                    FormButton("Connect Notion…") { connectingNotion = true }
                    FormDivider()
                    FormButton("Connect Calendar & .ics…") { connectingCalendar = true }
                    FormDivider()
                    FormButton("Pick from Google Photos…") { pickingGooglePhotos = true }
                }
            }
            FormSection("Import from another app", "Bring in chats from WhatsApp or Telegram Desktop, notes from Google Keep, Day One, Notion, or Obsidian/Markdown, or a photo library.") {
                FormButton("Import WhatsApp chat…") { importingWhatsApp = true }
                FormDivider()
                FormButton("Import notes & journals (Keep, Day One, Notion, Markdown)…") { importingNotes = true }
                FormDivider()
                FormButton("Import Markdown files") { import.launch(arrayOf("text/*", "application/zip", "application/octet-stream")) }
                FormDivider()
                FormButton("Import photo library…") { importingPhotos = true }
                FormDivider()
                FormButton("Import Telegram export…") { importingTelegram = true }
            }
            FormSection("Photos and files", "Photos and attached files (up to 25 MB each) are saved on this device first, then uploaded to a folder called “Notes app photos” in the Google Drive of the space's owner.") {
                if (offline) FormText("Connect to the internet to see whether Google Drive is connected.")
                drive?.let { d ->
                    when {
                        !d.configured -> FormText("Photo and file storage isn't set up on the server yet, so they stay on the device that added them for now.")
                        d.connected -> {
                            d.storage?.let { DriveStorageMeter(it, d.appBytes) }
                            FormRow("Google Drive", "Connected" + (d.email?.let { " to $it" } ?: ""))
                            FormButton("Disconnect Google Drive") {
                                model.scope.launch {
                                    if (runCatching { model.api.disconnectDrive() }.isSuccess) model.say("Google Drive disconnected. Photos already there stay in your Drive.")
                                    else model.say("Couldn't disconnect. Check your connection and try again.")
                                    reload++
                                }
                            }
                        }
                        else -> FormButton("Connect Google Drive") {
                            model.scope.launch {
                                val url = runCatching { model.api.driveConnectUrl(BuildConfig.DEBUG) }.getOrNull()
                                if (url == null) {
                                    model.say("Couldn't start connecting. Check your connection and try again.")
                                } else {
                                    runCatching { context.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url))) }
                                        .onFailure { model.say("No browser available to open that link.") }
                                }
                            }
                        }
                    }
                }
                val waiting = model.uploads.waiting
                // How the sentence ends, as the web's `WHY`.
                val why = when (model.uploads.problem) {
                    // Waiting only in spaces others own, their Google Drive isn't this account's to connect.
                    UploadState.Problem.needsDrive -> if (model.uploads.noDrive.any { model.vault(it)?.isOwner ?: true }) " until Google Drive is connected." else " until the space's owner connects Google Drive."
                    UploadState.Problem.notConfigured -> " until storage is set up on the server."
                    UploadState.Problem.offline -> " until you are back online."
                    UploadState.Problem.signedOut -> " until you sign in again."
                    UploadState.Problem.failed -> ". Some uploads failed and will be retried."
                    null -> "."
                }
                if (waiting > 0) FormText("$waiting ${if (waiting == 1) "photo or file is" else "photos and files are"} waiting to upload$why")
            }
        }
    }
    if (importingPhotos) PhotoLibraryImportDialog { importingPhotos = false }
    if (importingTelegram) TelegramImportDialog { importingTelegram = false }
    if (connectingTelegram) TelegramConnectDialog { connectingTelegram = false }
    if (importingWhatsApp) WhatsAppImportDialog { importingWhatsApp = false }
    if (importingNotes) NotesImportDialog { importingNotes = false }
    if (connectingNotion) NotionConnectDialog { connectingNotion = false }
    if (connectingCalendar) CalendarConnectDialog { connectingCalendar = false }
    if (pickingGooglePhotos) GooglePhotosPickerDialog { pickingGooglePhotos = false }
    if (exportingRich) ExportDialog(onClose = { exportingRich = false })
}

@Composable
private fun rememberDocumentExporter(): DocumentExporter {
    val model = LocalModel.current
    val context = LocalContext.current
    var pendingBuild by remember { mutableStateOf<(() -> ByteArray)?>(null) }
    var pendingError by remember { mutableStateOf("It couldn't be saved there.") }
    var pendingAccount by remember { mutableStateOf("") }
    var pendingUnlockedVaults by remember { mutableStateOf<Set<String>>(emptySet()) }
    var exporting by remember { mutableStateOf(false) }
    val save = rememberLauncherForActivityResult(ActivityResultContracts.CreateDocument("*/*")) { uri: Uri? ->
        val build = pendingBuild
        val errMsg = pendingError
        val expectedAccount = pendingAccount
        val expectedUnlocked = pendingUnlockedVaults
        pendingBuild = null
        pendingAccount = ""
        pendingUnlockedVaults = emptySet()
        if (uri == null || build == null) return@rememberLauncherForActivityResult
        if (model.accountId != expectedAccount || expectedUnlocked.any { it in model.lockedVaults }) {
            runCatching { android.provider.DocumentsContract.deleteDocument(context.contentResolver, uri) }
            model.say("Export cancelled because a space was locked.")
            return@rememberLauncherForActivityResult
        }
        exporting = true
        model.scope.launch {
            try {
                val data = withContext(Dispatchers.Default) { build() }
                if (model.accountId != expectedAccount || expectedUnlocked.any { it in model.lockedVaults }) {
                    withContext(kotlinx.coroutines.NonCancellable + Dispatchers.IO) {
                        runCatching { android.provider.DocumentsContract.deleteDocument(context.contentResolver, uri) }
                    }
                    if (model.accountId == expectedAccount) model.say("Export cancelled because a space was locked.")
                    return@launch
                }
                withContext(Dispatchers.IO) {
                    context.contentResolver.openOutputStream(uri)?.use { it.write(data) }
                        ?: error("Couldn't open file")
                }
                if (model.accountId != expectedAccount || expectedUnlocked.any { it in model.lockedVaults }) {
                    withContext(kotlinx.coroutines.NonCancellable + Dispatchers.IO) {
                        runCatching { android.provider.DocumentsContract.deleteDocument(context.contentResolver, uri) }
                    }
                    if (model.accountId == expectedAccount) model.say("Export cancelled because a space was locked.")
                    return@launch
                }
                model.say("Saved")
            } catch (_: kotlinx.coroutines.CancellationException) {
                withContext(kotlinx.coroutines.NonCancellable + Dispatchers.IO) {
                    runCatching { android.provider.DocumentsContract.deleteDocument(context.contentResolver, uri) }
                }
                if (model.accountId == expectedAccount) model.say("Export cancelled because a space was locked.")
            } catch (_: Exception) {
                withContext(kotlinx.coroutines.NonCancellable + Dispatchers.IO) {
                    runCatching { android.provider.DocumentsContract.deleteDocument(context.contentResolver, uri) }
                }
                if (model.accountId == expectedAccount) model.say(errMsg)
            } finally {
                exporting = false
            }
        }
    }
    return { filename, error, build ->
        if (!exporting) {
            pendingBuild = build
            pendingError = error
            pendingAccount = model.accountId
            pendingUnlockedVaults = model.openVaults
            save.launch(filename)
        }
    }
}

/** The top of Settings and the phone's Account tab: who's signed in, the other accounts to switch to, and Add another account. */
@Composable
private fun AccountSwitcher(account: dev.notesapp.core.Account) {
    val model = LocalModel.current
    FormSection {
        Row(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 10.dp), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
            Box(Modifier.besideItsName()) { Avatar(account, 48.dp) }
            Column {
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                    Text(account.name, fontWeight = FontWeight.SemiBold, fontSize = 17.sp, color = Theme.text, maxLines = 1)
                    if (account.email.lowercase().endsWith(".test")) Text("DEMO", Modifier.background(Theme.alert.copy(alpha = 0.18f), RoundedCornerShape(50)).padding(horizontal = 6.dp, vertical = 1.dp), fontSize = 10.sp, lineHeight = 14.sp, fontWeight = FontWeight.Bold, color = Theme.alert)
                }
                Text(account.email, fontSize = 14.sp, color = Theme.muted, maxLines = 1)
            }
        }
        val others = model.accounts.filter { it.id != account.id }
        if (others.isNotEmpty()) Text("Switch to", Modifier.padding(start = 16.dp, top = 8.dp), fontSize = 13.sp, color = Theme.muted)
        for (other in others) {
            Row(Modifier.fillMaxWidth().clickable { model.switchTo(other) }.padding(horizontal = 16.dp, vertical = 8.dp), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                Box(Modifier.besideItsName()) { Avatar(other, 28.dp) }
                Column {
                    Text(other.name, fontSize = 16.sp, color = Theme.text, maxLines = 1)
                    Text(other.email, fontSize = 13.sp, color = Theme.muted, maxLines = 1)
                }
            }
        }
        FormButton("Add another account") { model.addingAccount = true }
    }
}

/** Deleting this account, after it says what goes with it and the account's email is typed to confirm. */
@Composable
private fun DeleteAccountSheet(dismiss: () -> Unit, onExport: () -> Unit) {
    val model = LocalModel.current
    var summary by remember { mutableStateOf<AccountSummary?>(null) }
    var email by remember { mutableStateOf("") }
    var failed by remember { mutableStateOf<String?>(null) }
    LaunchedEffect(Unit) { summary = runCatching { model.api.accountSummary() }.getOrNull() }
    FullScreen("Delete account", dismiss) {
        Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState())) {
            FormSection {
                FormText("This deletes your account and everything in the spaces you own, on the server and on your devices. It can't be undone.", muted = false)
                summary?.let { s ->
                    val locked = model.lockedVaults
                    for (v in s.vaults) {
                        val local = model.vault(v.id)
                        val isLocked = v.id in locked
                        if (local != null && local.hidden && isLocked) continue
                        if (local != null && isLocked) {
                            FormText("${local.resolveLockedDisplay(true).name}: Locked space")
                        } else {
                            val label = local?.name ?: v.name
                            FormText("$label: ${v.cards} ${if (v.cards == 1) "entry" else "entries"}${if (v.others > 0) ", shared with ${v.others} ${if (v.others == 1) "person" else "people"} who'll lose it" else ""}")
                        }
                    }
                    if (s.joined > 0) FormText("You'll also leave ${s.joined} ${if (s.joined == 1) "space" else "spaces"} of other people.")
                }
                FormButton("Export as Markdown first", onClick = onExport)
            }
            FormSection("Type your email to confirm") {
                FormField(email, { email = it }, "Email", keyboard = androidx.compose.ui.text.input.KeyboardType.Email)
                failed?.let { Text(it, Modifier.padding(horizontal = 16.dp), color = Theme.alert) }
                FormButton("Delete my account", enabled = email.trim().equals(model.account?.email ?: "-", ignoreCase = true), color = Theme.alert) {
                    model.scope.launch {
                        try { model.api.deleteAccount(email.trim()); dismiss(); model.forgetAccount() } catch (e: Exception) { failed = e.message }
                    }
                }
            }
        }
    }
}

/** What Google Drive's answer means, in the web's words. */
fun driveResult(result: String?): String = when (result) {
    "connected" -> "Google Drive is connected. Waiting photos and files will upload now."
    "denied" -> "Google Drive was not connected."
    "expired" -> "That took too long. Try connecting Google Drive again."
    else -> "Google Drive couldn't be connected. Try again."
}

/**
 * Settings → AI apps: the timed AI sessions on spaces this account owns, by their real names, each with Revoke.
 * Locked spaces stay out, hidden or not, as in the list of spaces below.
 */
@Composable
private fun ActiveAiSessions() {
    val model = LocalModel.current
    val locked = model.lockedVaults
    val candidates = model.vaults.filter { it.ai_access_until != null && it.id !in locked }
    val now = rememberAiSessionNow(candidates.mapNotNull { it.ai_access_until })
    val sessions = candidates.mapNotNull { v -> v.aiSession(now)?.let { v to it } }
    if (sessions.isEmpty()) return
    FormDivider()
    FormText("Active temporary AI sessions")
    for ((v, session) in sessions) {
        val time = if (session.ending) "Ending…" else "${formatAiCountdown(session.remainingMs)} left"
        FormRow(v.name, "${AI_ACCESS_LABELS[session.access]} · $time") {
            TextButton(onClick = { model.scope.launch { model.setAiSession(v.id, null) } }) {
                Text("Revoke", color = Theme.alert)
            }
        }
    }
}
