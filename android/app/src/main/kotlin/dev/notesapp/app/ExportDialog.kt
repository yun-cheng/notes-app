package dev.notesapp.app

import android.net.Uri
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Close
import androidx.compose.material3.Button
import androidx.compose.material3.Checkbox
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import dev.notesapp.core.Backup
import dev.notesapp.core.CalendarFeedStatus
import dev.notesapp.core.DateKey
import dev.notesapp.core.DriveBackupStatus
import dev.notesapp.core.RichExport
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.text.DateFormat
import java.util.Date

@OptIn(ExperimentalLayoutApi::class)
@Composable
fun ExportDialog(onClose: () -> Unit, initialVaultId: String? = null) {
    val model = LocalModel.current
    val context = LocalContext.current
    val unlockedVaults = remember(model.vaults, model.lockedVaults) {
        model.vaults.filter { !it.isWithheld && it.id !in model.lockedVaults }
    }
    val unencryptedVaults = remember(model.vaults) {
        model.vaults.filter { !it.isWithheld && !it.isPrivate && !it.isEncrypted }
    }

    var scope by remember { mutableStateOf(initialVaultId ?: "all") }
    var scopeMenu by remember { mutableStateOf(false) }
    var includeDoneIcs by remember { mutableStateOf(false) }
    var busy by remember { mutableStateOf<String?>(null) }
    var error by remember { mutableStateOf<String?>(null) }
    var pendingBytes by remember { mutableStateOf<ByteArray?>(null) }
    var pendingToast by remember { mutableStateOf<String?>(null) }

    var feed by remember { mutableStateOf<CalendarFeedStatus?>(null) }
    var feedError by remember { mutableStateOf(false) }
    var feedVaultId by remember { mutableStateOf("") }
    var feedMenu by remember { mutableStateOf(false) }
    var driveStatus by remember { mutableStateOf<DriveBackupStatus?>(null) }
    var driveError by remember { mutableStateOf(false) }

    LaunchedEffect(Unit) {
        coroutineScope {
            val feedJob = async { runCatching { model.api.calendarFeedStatus() } }
            val driveJob = async { runCatching { model.api.driveBackupStatus() } }
            feedJob.await().onSuccess { status ->
                feed = status
                val saved = status.vaultId.orEmpty()
                feedVaultId = if (saved.isNotEmpty() && unencryptedVaults.any { it.id == saved }) saved else ""
                feedError = false
            }.onFailure {
                feedError = true
            }
            driveJob.await().onSuccess {
                driveStatus = it
                driveError = false
            }.onFailure {
                driveError = true
            }
        }
    }

    val scopedCards = remember(model.index, scope) {
        if (scope == "all") model.index.live else model.index.live.filter { it.vaultId == scope }
    }
    val scopeLabel = if (scope == "all") "All unlocked spaces" else (model.vault(scope)?.name ?: "Space")
    val slug = scopeLabel.lowercase().replace(Regex("[^a-z0-9]+"), "-").trim('-').ifEmpty { "notes" }
    val closeSafe: () -> Unit = { if (busy == null) onClose() }

    var pendingZipAccount by remember { mutableStateOf<String?>(null) }
    var pendingZipVaultIds by remember { mutableStateOf<Set<String>>(emptySet()) }

    val saveZip = rememberLauncherForActivityResult(ActivityResultContracts.CreateDocument("application/zip")) { uri: Uri? ->
        val expectedAccount = pendingZipAccount
        val targetVaultIds = pendingZipVaultIds
        pendingZipAccount = null
        pendingZipVaultIds = emptySet()
        if (uri == null) return@rememberLauncherForActivityResult
        val indexSnap = model.index
        val cardsSnap = scopedCards
        if (expectedAccount == null || model.accountId != expectedAccount ||
            targetVaultIds.isEmpty() || targetVaultIds.any { it in model.lockedVaults } ||
            cardsSnap.map { it.vaultId }.any { it in model.lockedVaults }
        ) {
            error = "Space locked — unlock before exporting."
            runCatching { android.provider.DocumentsContract.deleteDocument(context.contentResolver, uri) }
            return@rememberLauncherForActivityResult
        }
        busy = "md-zip"
        error = null
        model.scope.launch {
            try {
                val stats = withContext(Dispatchers.IO) {
                    val stream = context.contentResolver.openOutputStream(uri)
                        ?: error("Couldn’t open file for writing.")
                    stream.use { out ->
                        RichExport.writeMarkdownMediaZip(out, indexSnap, cardsSnap) { ref ->
                            if (model.accountId != expectedAccount || targetVaultIds.any { it in model.lockedVaults }) {
                                throw kotlinx.coroutines.CancellationException("Space locked during export")
                            }
                            val bytes = Attachments.data(ref.fetchId, model)
                            if (model.accountId != expectedAccount || targetVaultIds.any { it in model.lockedVaults }) {
                                throw kotlinx.coroutines.CancellationException("Space locked during export")
                            }
                            if (bytes != null && bytes.isNotEmpty()) {
                                RichExport.AssetBytes(bytes, mime = ref.mime ?: "application/octet-stream", name = ref.name)
                            } else null
                        }
                    }
                }
                if (model.accountId != expectedAccount || targetVaultIds.any { it in model.lockedVaults }) {
                    withContext(kotlinx.coroutines.NonCancellable + Dispatchers.IO) {
                        runCatching { android.provider.DocumentsContract.deleteDocument(context.contentResolver, uri) }
                    }
                    error = "Export cancelled because the space was locked."
                    return@launch
                }
                model.say("Exported ${stats.cardCount} entries and ${stats.assetCount} media files")
            } catch (_: kotlinx.coroutines.CancellationException) {
                withContext(kotlinx.coroutines.NonCancellable + Dispatchers.IO) {
                    runCatching { android.provider.DocumentsContract.deleteDocument(context.contentResolver, uri) }
                }
                error = "Export cancelled because the space was locked."
            } catch (e: Exception) {
                withContext(kotlinx.coroutines.NonCancellable + Dispatchers.IO) {
                    runCatching { android.provider.DocumentsContract.deleteDocument(context.contentResolver, uri) }
                }
                error = e.message ?: "Export failed."
            } finally {
                busy = null
            }
        }
    }

    var pendingFileKind by remember { mutableStateOf<String?>(null) }
    var pendingFileAccount by remember { mutableStateOf<String?>(null) }
    var pendingFileVaultIds by remember { mutableStateOf<Set<String>>(emptySet()) }
    var pendingFileTitle by remember { mutableStateOf("") }
    var pendingFileIncludeDone by remember { mutableStateOf(false) }

    val saveFile = rememberLauncherForActivityResult(ActivityResultContracts.CreateDocument("*/*")) { uri: Uri? ->
        val kind = pendingFileKind
        val expectedAccount = pendingFileAccount
        val targetVaultIds = pendingFileVaultIds
        val titleSnap = pendingFileTitle
        val doneSnap = pendingFileIncludeDone
        val msg = pendingToast
        pendingFileKind = null
        pendingFileAccount = null
        pendingFileVaultIds = emptySet()
        pendingBytes = null
        pendingToast = null
        if (uri == null || kind == null) return@rememberLauncherForActivityResult
        val indexSnap = model.index
        val cardsSnap = if (scope == "all") indexSnap.live else indexSnap.live.filter { it.vaultId == scope }
        if (expectedAccount == null || model.accountId != expectedAccount ||
            targetVaultIds.isEmpty() || targetVaultIds.any { it in model.lockedVaults } ||
            cardsSnap.map { it.vaultId }.any { it in model.lockedVaults }
        ) {
            runCatching { android.provider.DocumentsContract.deleteDocument(context.contentResolver, uri) }
            error = "Export cancelled because the space was locked."
            return@rememberLauncherForActivityResult
        }
        busy = kind
        error = null
        model.scope.launch {
            try {
                val data = withContext(Dispatchers.Default) {
                    if (kind == "html") {
                        RichExport.cardsToPrintableHtml(indexSnap, cardsSnap, title = titleSnap).toByteArray(Charsets.UTF_8)
                    } else {
                        RichExport.todosToIcs(cardsSnap, calendarName = titleSnap, includeDone = doneSnap, titleOf = indexSnap.titleOf).toByteArray(Charsets.UTF_8)
                    }
                }
                if (model.accountId != expectedAccount || targetVaultIds.any { it in model.lockedVaults }) {
                    withContext(kotlinx.coroutines.NonCancellable + Dispatchers.IO) {
                        runCatching { android.provider.DocumentsContract.deleteDocument(context.contentResolver, uri) }
                    }
                    if (model.accountId == expectedAccount) error = "Export cancelled because the space was locked."
                    return@launch
                }
                withContext(Dispatchers.IO) {
                    val stream = context.contentResolver.openOutputStream(uri)
                        ?: error("Couldn’t open file for writing.")
                    stream.use { it.write(data) }
                }
                if (model.accountId != expectedAccount || targetVaultIds.any { it in model.lockedVaults }) {
                    withContext(kotlinx.coroutines.NonCancellable + Dispatchers.IO) {
                        runCatching { android.provider.DocumentsContract.deleteDocument(context.contentResolver, uri) }
                    }
                    if (model.accountId == expectedAccount) error = "Export cancelled because the space was locked."
                    return@launch
                }
                if (msg != null) model.say(msg)
            } catch (_: kotlinx.coroutines.CancellationException) {
                withContext(kotlinx.coroutines.NonCancellable + Dispatchers.IO) {
                    runCatching { android.provider.DocumentsContract.deleteDocument(context.contentResolver, uri) }
                }
                if (model.accountId == expectedAccount) error = "Export cancelled because the space was locked."
            } catch (e: Exception) {
                withContext(kotlinx.coroutines.NonCancellable + Dispatchers.IO) {
                    runCatching { android.provider.DocumentsContract.deleteDocument(context.contentResolver, uri) }
                }
                if (model.accountId == expectedAccount) error = e.message ?: "Couldn’t write export file."
            } finally {
                busy = null
            }
        }
    }

    Dialog(onDismissRequest = closeSafe, properties = DialogProperties(usePlatformDefaultWidth = false)) {
        Column(
            Modifier
                .widthIn(max = 540.dp)
                .fillMaxWidth(0.94f)
                .heightIn(max = 720.dp)
                .clip(RoundedCornerShape(16.dp))
                .background(Theme.raised)
                .border(1.dp, Theme.line, RoundedCornerShape(16.dp))
                .padding(20.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                Text("Rich export & backup", fontSize = 18.sp, fontWeight = FontWeight.SemiBold, color = Theme.text, modifier = Modifier.weight(1f))
                IconButton(enabled = busy == null, onClick = closeSafe) { Icon(Icons.Outlined.Close, contentDescription = "Close", tint = Theme.muted) }
            }

            Column(Modifier.weight(1f, fill = false).verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(12.dp)) {
                error?.let { Text(it, fontSize = 13.sp, color = Theme.alert) }

                Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text("Export:", fontSize = 13.sp, color = Theme.muted)
                    Box {
                        OutlinedButton(enabled = busy == null, onClick = { scopeMenu = true }) {
                            Text(scopeLabel, maxLines = 1, overflow = TextOverflow.Ellipsis)
                        }
                        DropdownMenu(expanded = scopeMenu, onDismissRequest = { scopeMenu = false }) {
                            MenuCheck("All unlocked spaces", scope == "all") { scope = "all"; scopeMenu = false }
                            for (v in unlockedVaults) {
                                MenuCheck(v.name, scope == v.id) { scope = v.id; scopeMenu = false }
                            }
                        }
                    }
                }

                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    Button(
                        enabled = busy == null && scopedCards.isNotEmpty(),
                        onClick = {
                            error = null
                            pendingZipAccount = model.accountId
                            pendingZipVaultIds = scopedCards.map { it.vaultId }.toSet()
                            saveZip.launch("$slug-markdown-${DateKey.today()}.zip")
                        },
                    ) { Text(if (busy == "md-zip") "Bundling…" else "Markdown + Media") }

                    OutlinedButton(
                        enabled = busy == null && scopedCards.isNotEmpty(),
                        onClick = {
                            error = null
                            pendingFileKind = "html"
                            pendingFileAccount = model.accountId
                            pendingFileVaultIds = scopedCards.map { it.vaultId }.toSet()
                            pendingFileTitle = scopeLabel
                            pendingToast = "Exported $scopeLabel as HTML"
                            saveFile.launch("$slug-${DateKey.today()}.html")
                        },
                    ) { Text(if (busy == "html") "Exporting…" else "HTML / Print") }
                }

                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    OutlinedButton(
                        enabled = busy == null && scopedCards.isNotEmpty(),
                        onClick = {
                            error = null
                            pendingFileKind = "ics"
                            pendingFileAccount = model.accountId
                            pendingFileVaultIds = scopedCards.map { it.vaultId }.toSet()
                            pendingFileTitle = scopeLabel
                            pendingFileIncludeDone = includeDoneIcs
                            pendingToast = "Exported todos calendar (.ics)"
                            saveFile.launch("$slug-todos-${DateKey.today()}.ics")
                        },
                    ) { Text(if (busy == "ics") "Exporting…" else "Todos (.ics)") }
                    Checkbox(checked = includeDoneIcs, onCheckedChange = { includeDoneIcs = it })
                    Text("Include done", fontSize = 13.sp, color = Theme.muted)
                }

                HorizontalDivider(color = Theme.line)

                Text("Live calendar subscription", fontSize = 14.sp, fontWeight = FontWeight.SemiBold, color = Theme.text)
                Text(
                    "Subscribe to your open dated todos from Google Calendar or Apple Calendar via a private .ics URL. Encrypted spaces are never included.",
                    fontSize = 12.5.sp,
                    color = Theme.muted,
                )
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text("Feed space:", fontSize = 13.sp, color = Theme.muted)
                    Box {
                        val selectedFeedVault = unencryptedVaults.firstOrNull { it.id == feedVaultId }
                        OutlinedButton(enabled = busy == null, onClick = { feedMenu = true }) {
                            Text(selectedFeedVault?.name ?: "All non-encrypted", maxLines = 1, overflow = TextOverflow.Ellipsis)
                        }
                        DropdownMenu(expanded = feedMenu, onDismissRequest = { feedMenu = false }) {
                            MenuCheck("All non-encrypted", feedVaultId.isEmpty()) { feedVaultId = ""; feedMenu = false }
                            for (v in unencryptedVaults) {
                                MenuCheck(v.name, feedVaultId == v.id) { feedVaultId = v.id; feedMenu = false }
                            }
                        }
                    }
                }
                val runFeedAction: (String, suspend () -> CalendarFeedStatus, String) -> Unit = { fallbackErr, block, toastMsg ->
                    busy = "feed"
                    error = null
                    model.scope.launch {
                        runCatching { block() }
                            .onSuccess { feed = it; feedError = false; model.say(toastMsg) }
                            .onFailure { error = it.message ?: fallbackErr }
                        busy = null
                    }
                }
                val currentFeed = feed
                val feedUrl = currentFeed?.url
                if (currentFeed?.enabled == true && !feedUrl.isNullOrBlank()) {
                    FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                        Button(enabled = busy == null, onClick = {
                            copyToClipboard(context, feedUrl, "Calendar feed URL")
                            model.say("Calendar feed URL copied")
                        }) { Text("Copy") }
                        OutlinedButton(enabled = busy == null, onClick = {
                            runFeedAction("Couldn’t update feed scope.", { model.api.enableCalendarFeed(feedVaultId.ifEmpty { null }, rotate = false) }, "Feed scope updated")
                        }) { Text("Save scope") }
                        OutlinedButton(enabled = busy == null, onClick = {
                            runFeedAction("Couldn’t rotate calendar link.", { model.api.enableCalendarFeed(feedVaultId.ifEmpty { null }, rotate = true) }, "Calendar link rotated")
                        }) { Text("Rotate") }
                        TextButton(enabled = busy == null, onClick = {
                            runFeedAction("Couldn’t disable calendar feed.", { model.api.disableCalendarFeed(); CalendarFeedStatus(enabled = false) }, "Calendar feed disabled")
                        }) { Text("Disable", color = Theme.alert) }
                    }
                } else if (feedError) {
                    Text("Couldn’t load live calendar feed status while offline.", fontSize = 12.5.sp, color = Theme.muted)
                } else if (currentFeed == null) {
                    Text("Checking live calendar feed…", fontSize = 12.5.sp, color = Theme.muted)
                } else {
                    OutlinedButton(enabled = busy == null, onClick = {
                        runFeedAction("Couldn’t enable calendar feed.", { model.api.enableCalendarFeed(feedVaultId.ifEmpty { null }, rotate = false) }, "Live calendar feed enabled")
                    }) { Text(if (busy == "feed") "Enabling…" else "Enable live .ics feed") }
                }

                HorizontalDivider(color = Theme.line)

                Text("Google Drive backup snapshot", fontSize = 14.sp, fontWeight = FontWeight.SemiBold, color = Theme.text)
                val ds = driveStatus
                val lastBackup = ds?.lastBackupAt
                val statusText = when {
                    driveError -> "Couldn’t check Google Drive status while offline."
                    ds == null -> "Checking Google Drive…"
                    !ds.driveConnected -> "Connect Google Drive in Settings → Your data to enable cloud backups."
                    lastBackup != null -> "Last backed up ${DateFormat.getDateTimeInstance(DateFormat.MEDIUM, DateFormat.SHORT).format(Date(lastBackup))}. Private/encrypted spaces stay local-only."
                    else -> "Google Drive is connected. No backup snapshot uploaded yet. Private/encrypted spaces stay local-only."
                }
                Text(statusText, fontSize = 12.5.sp, color = Theme.muted)
                OutlinedButton(
                    enabled = busy == null && ds?.driveConnected == true,
                    onClick = {
                        busy = "drive"
                        error = null
                        // Never upload E2E-encrypted or PIN-locked spaces in plaintext to Google Drive.
                        val excluded = model.lockedVaults + model.vaults.filter { it.isPrivate || it.isEncrypted }.map { it.id }
                        val vaults = model.vaults.filter { it.id !in excluded }
                        val cards = model.cards.filter { it.vaultId !in excluded && !it.sealed }
                        model.scope.launch {
                            try {
                                val jsonText = withContext(Dispatchers.Default) { Backup.make(vaults, cards) }
                                val res = model.api.uploadDriveBackup(jsonText, "notes-backup-${DateKey.today()}.json")
                                driveStatus = DriveBackupStatus(true, res.lastBackupAt, res.filename, res.bytes, res.fileId)
                                model.say("Backed up ${cards.size} cards to Google Drive")
                            } catch (e: Exception) {
                                error = e.message ?: "Couldn’t back up to Google Drive."
                            } finally {
                                busy = null
                            }
                        }
                    },
                ) { Text(if (busy == "drive") "Uploading…" else "Back up to Google Drive now") }
            }

            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
                TextButton(enabled = busy == null, onClick = closeSafe) { Text("Close") }
            }
        }
    }
}
