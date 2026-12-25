package dev.notesapp.app

import android.content.Intent
import android.net.Uri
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
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import dev.notesapp.core.CardAuthor
import dev.notesapp.core.ExternalImporters
import dev.notesapp.core.isWritableTarget
import dev.notesapp.core.GooglePhotosStatus
import dev.notesapp.core.GooglePickedMediaItem
import dev.notesapp.core.StreamFilter
import dev.notesapp.core.j
import dev.notesapp.core.jarr
import dev.notesapp.core.jobj
import dev.notesapp.core.obj
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import java.time.Instant

@Composable
fun GooglePhotosPickerDialog(onClose: () -> Unit) {
    val model = LocalModel.current
    val context = LocalContext.current
    val writableVaults = remember(model.vaults, model.lockedVaults) {
        model.vaults.filter { it.isWritableTarget(model.lockedVaults) }
    }

    var status by remember { mutableStateOf<GooglePhotosStatus?>(null) }
    var loading by remember { mutableStateOf(true) }
    var reload by remember { mutableIntStateOf(0) }
    var destVaultId by remember { mutableStateOf(writableVaults.firstOrNull()?.id) }
    var activeSessionId by remember { mutableStateOf<String?>(null) }
    var phase by remember { mutableStateOf("idle") } // idle | waiting | importing | done
    var doneCount by remember { mutableIntStateOf(0) }
    var totalCount by remember { mutableIntStateOf(0) }
    var resultText by remember { mutableStateOf<String?>(null) }
    var error by remember { mutableStateOf<String?>(null) }
    var pollJob by remember { mutableStateOf<Job?>(null) }

    fun cancelActive() {
        pollJob?.cancel()
        pollJob = null
        val sid = activeSessionId
        activeSessionId = null
        if (sid != null) model.scope.launch { model.api.closeGooglePhotosSession(sid) }
    }

    DisposableEffect(Unit) { onDispose { cancelActive() } }

    LaunchedEffect(reload) {
        loading = true
        error = null
        try {
            val wasConnected = status?.connected
            val next = model.api.googlePhotosStatus()
            if (wasConnected == false && next.connected) model.trackEvent("google_photos_connected")
            status = next
        } catch (e: Exception) {
            error = e.message ?: "Couldn’t check Google Photos status."
        } finally {
            loading = false
        }
    }

    fun startPicking() {
        if (model.viewOnly) {
            error = "This device is in view-only mode."
            return
        }
        val vaultId = destVaultId ?: writableVaults.firstOrNull()?.id ?: run {
            error = "Unlock a space first."
            return
        }
        cancelActive()
        error = null
        resultText = null
        phase = "waiting"
        val expectedAccount = model.accountId
        val expectedRepo = model.repo
        val apiClient = model.api
        pollJob = model.scope.launch {
            var sessionId: String? = null
            try {
                val session = apiClient.createGooglePhotosSession()
                if (model.accountId != expectedAccount || model.repo !== expectedRepo) return@launch
                sessionId = session.id
                activeSessionId = session.id
                runCatching { context.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(session.pickerUri))) }
                    .onFailure { throw IllegalStateException("No browser available to open Google Photos Picker.") }

                val allItems = mutableListOf<GooglePickedMediaItem>()
                val interval = session.pollingIntervalMs.coerceIn(2000L, 10000L)
                var attempts = 0
                while (attempts < 200) {
                    attempts++
                    delay(interval)
                    if (model.accountId != expectedAccount || model.repo !== expectedRepo) return@launch
                    val poll = apiClient.pollGooglePhotosSession(session.id)
                    if (!poll.ready) continue
                    allItems.addAll(poll.items)
                    var token = poll.nextPageToken
                    while (!token.isNullOrBlank()) {
                        if (model.accountId != expectedAccount || model.repo !== expectedRepo) return@launch
                        val page = apiClient.pollGooglePhotosSession(session.id, token)
                        allItems.addAll(page.items)
                        token = page.nextPageToken
                    }
                    break
                }

                if (model.accountId != expectedAccount || model.repo !== expectedRepo) return@launch
                if (allItems.isEmpty()) {
                    phase = "idle"
                    resultText = "No photos or videos were picked."
                    return@launch
                }
                if (model.viewOnly || model.vault(vaultId)?.isWritableTarget(model.lockedVaults) != true) {
                    error = "Unlock the destination space first, then try importing again."
                    phase = "idle"
                    return@launch
                }

                phase = "importing"
                totalCount = allItems.size
                doneCount = 0
                val meAuthor = model.account?.let { CardAuthor(it.id, it.name, it.picture) }
                var added = 0
                var skipped = 0
                for (item in allItems) {
                    if (model.accountId != expectedAccount || model.repo !== expectedRepo) return@launch
                    if (model.viewOnly || model.vault(vaultId)?.isWritableTarget(model.lockedVaults) != true) {
                        error = "Import paused because the space was locked."
                        break
                    }
                    val cid = ExternalImporters.googlePhotoCardId(vaultId, item.id)
                    if (expectedRepo.card(cid) != null) {
                        skipped++
                        doneCount++
                        continue
                    }
                    val raw = apiClient.downloadGooglePickedMedia(item.baseUrl, item.type)
                    if (model.accountId != expectedAccount || model.repo !== expectedRepo || vaultId in model.lockedVaults) {
                        if (vaultId in model.lockedVaults) error = "Import paused because the space was locked."
                        break
                    }
                    if (raw == null || raw.isEmpty()) {
                        doneCount++
                        continue
                    }
                    val attId = ExternalImporters.googlePhotoAttachmentId(vaultId, item.id)
                    val isVideo = item.type.equals("VIDEO", ignoreCase = true) || item.mimeType.startsWith("video/", ignoreCase = true)
                    val filename = item.filename.ifBlank { if (isVideo) "video.mp4" else "photo.jpg" }
                    val node = if (isVideo) {
                        runCatching { Attachments.addVideo(raw, filename, item.mimeType.ifBlank { "video/mp4" }, vaultId, model, given = attId).obj }.getOrNull()
                    } else {
                        runCatching { Attachments.addPhoto(raw, vaultId, model, given = attId, fileName = filename).obj }.getOrNull()
                    }
                    if (node != null && model.accountId == expectedAccount && model.repo === expectedRepo && vaultId !in model.lockedVaults) {
                        val doc = jobj("type" to j("doc"), "content" to jarr(listOf(node)))
                        val createdAt = item.createTime?.let { runCatching { Instant.parse(it).toEpochMilli() }.getOrNull() }
                        val extra = mutableMapOf<String, JsonElement>("media" to j(if (isVideo) "video" else "photo"))
                        meAuthor?.let { extra["author"] = it.json }
                        expectedRepo.createNote(id = cid, title = "", content = doc, tags = emptyList(), vaultId = vaultId, createdAt = createdAt, extra = JsonObject(extra), auto = true)
                        added++
                    }
                    doneCount++
                    if (added > 0 && added % 10 == 0) Attachments.upload(model)
                }

                if (model.accountId != expectedAccount || model.repo !== expectedRepo) return@launch
                model.refresh()
                model.scope.launch { Attachments.upload(model) }
                model.sync?.schedule(model.scope, 0)
                val msg = buildString {
                    append("Imported $added ${if (added == 1) "item" else "items"} from Google Photos")
                    if (skipped > 0) append(" · $skipped already here")
                }
                resultText = msg
                phase = "done"
                model.say(msg)
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                if (model.accountId == expectedAccount) {
                    error = e.message ?: "Google Photos import failed."
                    phase = "idle"
                }
            } finally {
                sessionId?.let { apiClient.closeGooglePhotosSession(it) }
                if (model.accountId == expectedAccount) activeSessionId = null
            }
        }
    }

    Dialog(onDismissRequest = { cancelActive(); onClose() }, properties = DialogProperties(usePlatformDefaultWidth = false)) {
        Column(
            Modifier
                .widthIn(max = 520.dp)
                .fillMaxWidth(0.94f)
                .heightIn(max = 640.dp)
                .clip(RoundedCornerShape(16.dp))
                .background(Theme.raised)
                .border(1.dp, Theme.line, RoundedCornerShape(16.dp))
                .padding(20.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                Text("Google Photos", fontSize = 18.sp, fontWeight = FontWeight.SemiBold, color = Theme.text, modifier = Modifier.weight(1f))
                IconButton(onClick = { cancelActive(); onClose() }) { Icon(Icons.Outlined.Close, contentDescription = "Close", tint = Theme.muted) }
            }

            Column(Modifier.weight(1f, fill = false).verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(12.dp)) {
                error?.let { Text(it, fontSize = 13.sp, color = Theme.alert) }
                resultText?.let { Text(it, fontSize = 14.sp, fontWeight = FontWeight.Medium, color = Theme.text) }

                when {
                    loading -> Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                        CircularProgressIndicator()
                        Text("Checking Google Photos…", fontSize = 14.sp, color = Theme.text)
                    }
                    status?.configured != true -> {
                        Text("Google Photos isn’t set up on this server yet.", fontSize = 13.5.sp, color = Theme.muted)
                    }
                    status?.connected != true -> {
                        Text(
                            "Connect Google Photos to pick photos and videos directly from your library using Google’s private Picker — this app only sees the items you select.",
                            fontSize = 13.5.sp,
                            color = Theme.muted,
                        )
                        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            Button(onClick = {
                                model.scope.launch {
                                    runCatching { model.api.startGooglePhotosConnectUrl() }
                                        .onSuccess { url ->
                                            runCatching { context.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url))) }
                                                .onFailure { error = "No browser available to open Google sign-in." }
                                        }
                                        .onFailure { error = it.message ?: "Couldn’t start Google Photos sign-in." }
                                }
                            }) { Text("Connect Google Photos") }
                            OutlinedButton(onClick = { reload++ }) { Text("I finished signing in") }
                        }
                    }
                    phase == "waiting" -> {
                        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                            CircularProgressIndicator()
                            Text("Waiting for you to finish picking photos in Google Photos…", fontSize = 14.sp, color = Theme.text)
                        }
                        OutlinedButton(onClick = { cancelActive(); phase = "idle" }) { Text("Cancel") }
                    }
                    phase == "importing" -> {
                        Text("Importing $doneCount of $totalCount from Google Photos…", fontSize = 14.sp, color = Theme.text)
                        LinearProgressIndicator(
                            progress = { if (totalCount > 0) doneCount.toFloat() / totalCount else 0f },
                            modifier = Modifier.fillMaxWidth(),
                        )
                    }
                    else -> {
                        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                            Text(
                                "Connected${status?.email?.let { " as $it" } ?: ""}",
                                fontSize = 14.sp,
                                fontWeight = FontWeight.Medium,
                                color = Theme.text,
                                modifier = Modifier.weight(1f),
                            )
                            TextButton(onClick = {
                                model.scope.launch {
                                    runCatching { model.api.disconnectGooglePhotos() }
                                        .onSuccess { reload++ }
                                        .onFailure { error = it.message ?: "Couldn’t disconnect Google Photos." }
                                }
                            }) { Text("Disconnect", color = Theme.alert) }
                        }

                        var destMenu by remember { mutableStateOf(false) }
                        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            Text("Import into:", fontSize = 13.sp, color = Theme.muted)
                            Box {
                                OutlinedButton(onClick = { destMenu = true }) {
                                    Text(writableVaults.firstOrNull { it.id == destVaultId }?.name ?: "Choose space")
                                }
                                DropdownMenu(expanded = destMenu, onDismissRequest = { destMenu = false }) {
                                    for (v in writableVaults) {
                                        MenuCheck(v.name, destVaultId == v.id) {
                                            destVaultId = v.id
                                            destMenu = false
                                        }
                                    }
                                }
                            }
                        }

                        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            Button(enabled = destVaultId != null, onClick = ::startPicking) { Text("Pick from Google Photos") }
                            if (phase == "done" && destVaultId != null) {
                                OutlinedButton(onClick = {
                                    val vid = destVaultId!!
                                    onClose()
                                    model.page = Page.Journal(StreamFilter(vaultId = vid))
                                }) { Text("Open space") }
                            }
                        }
                    }
                }
            }

            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
                TextButton(onClick = { cancelActive(); onClose() }) { Text("Close") }
            }
        }
    }
}
