package dev.notesapp.app

import android.net.Uri
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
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
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.text.DateFormat
import java.util.Date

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
    var feedVaultId by remember { mutableStateOf("") }
    var feedMenu by remember { mutableStateOf(false) }
    var driveStatus by remember { mutableStateOf<DriveBackupStatus?>(null) }

    LaunchedEffect(Unit) {
        feed = runCatching { model.api.calendarFeedStatus() }.getOrNull()?.also {
            feedVaultId = it.vaultId.orEmpty()
        }
        driveStatus = runCatching { model.api.driveBackupStatus() }.getOrNull()
    }

    val saveFile = rememberLauncherForActivityResult(ActivityResultContracts.CreateDocument("*/*")) { uri: Uri? ->
        val data = pendingBytes
        val msg = pendingToast
        pendingBytes = null
        pendingToast = null
        if (uri != null && data != null) {
            model.scope.launch {
                runCatching {
                    withContext(Dispatchers.IO) {
                        val stream = context.contentResolver.openOutputStream(uri)
                            ?: error("Couldn’t open file for writing.")
                        stream.use { it.write(data) }
                    }
                }.onSuccess {
                    if (msg != null) model.say(msg)
                }.onFailure {
                    error = "Couldn’t write export file."
                }
            }
        }
    }

    val scopedCards = remember(model.index, scope) {
        if (scope == "all") model.index.live else model.index.live.filter { it.vaultId == scope }
    }
    val scopeLabel = if (scope == "all") "All unlocked spaces" else (model.vault(scope)?.name ?: "Space")
    val slug = scopeLabel.lowercase().replace(Regex("[^a-z0-9]+"), "-").trim('-').ifEmpty { "notes" }
    val closeSafe: () -> Unit = { if (busy == null) onClose() }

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
                            busy = "md-zip"
                            error = null
                            val indexSnap = model.index
                            val cardsSnap = scopedCards
                            model.scope.launch {
                                try {
                                    // Pre-load decrypted media in memory via suspending Attachments.data (no runBlocking, no plaintext temp files).
                                    val preloaded = HashMap<String, RichExport.AssetBytes>()
                                    val wanted = LinkedHashMap<String, String?>()
                                    for (card in cardsSnap) {
                                        for ((id, name) in RichExport.heldAttachments(card)) wanted.putIfAbsent(id, name)
                                    }
                                    for ((id, name) in wanted) {
                                        val bytes = Attachments.data(id, model)
                                        if (bytes != null && bytes.isNotEmpty()) {
                                            preloaded[id] = RichExport.AssetBytes(bytes, name = name)
                                        }
                                    }
                                    val res = withContext(Dispatchers.Default) {
                                        RichExport.markdownMediaZip(indexSnap, cardsSnap) { id, _ -> preloaded[id] }
                                    }
                                    pendingBytes = res.zipBytes
                                    pendingToast = "Exported ${res.cardCount} entries and ${res.assetCount} media files"
                                    saveFile.launch("$slug-markdown-${DateKey.today()}.zip")
                                } catch (e: Exception) {
                                    error = e.message ?: "Export failed."
                                } finally {
                                    busy = null
                                }
                            }
                        },
                    ) { Text(if (busy == "md-zip") "Bundling…" else "Markdown + Media") }

                    OutlinedButton(
                        enabled = busy == null && scopedCards.isNotEmpty(),
                        onClick = {
                            busy = "html"
                            error = null
                            val indexSnap = model.index
                            val cardsSnap = scopedCards
                            val titleSnap = scopeLabel
                            model.scope.launch {
                                try {
                                    val html = withContext(Dispatchers.Default) {
                                        RichExport.cardsToPrintableHtml(indexSnap, cardsSnap, title = titleSnap)
                                    }
                                    pendingBytes = html.toByteArray(Charsets.UTF_8)
                                    pendingToast = "Exported $titleSnap as HTML"
                                    saveFile.launch("$slug-${DateKey.today()}.html")
                                } catch (e: Exception) {
                                    error = e.message ?: "HTML export failed."
                                } finally {
                                    busy = null
                                }
                            }
                        },
                    ) { Text(if (busy == "html") "Exporting…" else "HTML / Print") }
                }

                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    OutlinedButton(
                        enabled = busy == null && scopedCards.isNotEmpty(),
                        onClick = {
                            busy = "ics"
                            error = null
                            val cardsSnap = scopedCards
                            val titleSnap = scopeLabel
                            val doneSnap = includeDoneIcs
                            model.scope.launch {
                                try {
                                    val ics = withContext(Dispatchers.Default) {
                                        RichExport.todosToIcs(cardsSnap, calendarName = titleSnap, includeDone = doneSnap)
                                    }
                                    pendingBytes = ics.toByteArray(Charsets.UTF_8)
                                    pendingToast = "Exported todos calendar (.ics)"
                                    saveFile.launch("$slug-todos-${DateKey.today()}.ics")
                                } catch (e: Exception) {
                                    error = e.message ?: "Calendar export failed."
                                } finally {
                                    busy = null
                                }
                            }
                        },
                    ) { Text("Todos (.ics)") }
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
                        OutlinedButton(enabled = busy == null, onClick = { feedMenu = true }) {
                            Text(if (feedVaultId.isEmpty()) "All non-encrypted" else (model.vault(feedVaultId)?.name ?: "Space"))
                        }
                        DropdownMenu(expanded = feedMenu, onDismissRequest = { feedMenu = false }) {
                            MenuCheck("All non-encrypted", feedVaultId.isEmpty()) { feedVaultId = ""; feedMenu = false }
                            for (v in unencryptedVaults) {
                                MenuCheck(v.name, feedVaultId == v.id) { feedVaultId = v.id; feedMenu = false }
                            }
                        }
                    }
                }
                val currentFeed = feed
                val feedUrl = currentFeed?.url
                if (currentFeed?.enabled == true && !feedUrl.isNullOrBlank()) {
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        Button(enabled = busy == null, onClick = {
                            copyToClipboard(context, feedUrl, "Calendar feed URL")
                            model.say("Calendar feed URL copied")
                        }) { Text("Copy") }
                        OutlinedButton(enabled = busy == null, onClick = {
                            busy = "feed"
                            error = null
                            model.scope.launch {
                                runCatching { model.api.enableCalendarFeed(feedVaultId.ifEmpty { null }, rotate = false) }
                                    .onSuccess { feed = it; model.say("Feed scope updated") }
                                    .onFailure { error = it.message ?: "Couldn’t update feed scope." }
                                busy = null
                            }
                        }) { Text("Save scope") }
                        OutlinedButton(enabled = busy == null, onClick = {
                            busy = "feed"
                            error = null
                            model.scope.launch {
                                runCatching { model.api.enableCalendarFeed(feedVaultId.ifEmpty { null }, rotate = true) }
                                    .onSuccess { feed = it; model.say("Calendar link rotated") }
                                    .onFailure { error = it.message ?: "Couldn’t rotate calendar link." }
                                busy = null
                            }
                        }) { Text("Rotate") }
                        TextButton(enabled = busy == null, onClick = {
                            busy = "feed"
                            error = null
                            model.scope.launch {
                                runCatching { model.api.disableCalendarFeed() }
                                    .onSuccess { feed = CalendarFeedStatus(enabled = false); model.say("Calendar feed disabled") }
                                    .onFailure { error = it.message ?: "Couldn’t disable calendar feed." }
                                busy = null
                            }
                        }) { Text("Disable", color = Theme.alert) }
                    }
                } else {
                    OutlinedButton(enabled = busy == null, onClick = {
                        busy = "feed"
                        error = null
                        model.scope.launch {
                            runCatching { model.api.enableCalendarFeed(feedVaultId.ifEmpty { null }, rotate = false) }
                                .onSuccess { feed = it; model.say("Live calendar feed enabled") }
                                .onFailure { error = it.message ?: "Couldn’t enable calendar feed." }
                            busy = null
                        }
                    }) { Text(if (busy == "feed") "Enabling…" else "Enable live .ics feed") }
                }

                HorizontalDivider(color = Theme.line)

                Text("Google Drive backup snapshot", fontSize = 14.sp, fontWeight = FontWeight.SemiBold, color = Theme.text)
                val ds = driveStatus
                val lastBackup = ds?.lastBackupAt
                val statusText = when {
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
