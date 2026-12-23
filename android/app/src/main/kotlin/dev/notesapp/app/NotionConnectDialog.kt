package dev.notesapp.app

import android.content.Intent
import android.net.Uri
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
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
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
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
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import dev.notesapp.core.CardAuthor
import dev.notesapp.core.ExternalImporters
import dev.notesapp.core.NotionSearchItem
import dev.notesapp.core.NotionStatus
import dev.notesapp.core.WhatsAppImport
import dev.notesapp.core.j
import dev.notesapp.core.jarr
import dev.notesapp.core.jobj
import dev.notesapp.core.json
import dev.notesapp.core.obj
import kotlinx.coroutines.launch
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject

private const val NOTION_LINKS_KEY = "notion:links"
private val notionLinksSer = ListSerializer(ExternalImporters.LinkedNotionSource.serializer())

private suspend fun readLocalNotionLinks(model: AppModel): List<ExternalImporters.LinkedNotionSource> {
    val raw = model.repo.metaString(NOTION_LINKS_KEY) ?: return emptyList()
    return runCatching { json.decodeFromString(notionLinksSer, raw) }.getOrDefault(emptyList())
}

private suspend fun writeLocalNotionLinks(model: AppModel, links: List<ExternalImporters.LinkedNotionSource>) {
    model.repo.setMetaString(NOTION_LINKS_KEY, if (links.isEmpty()) null else json.encodeToString(notionLinksSer, links))
}

private suspend fun syncOneNotionSource(
    model: AppModel,
    source: ExternalImporters.LinkedNotionSource,
): Pair<Int, Int> {
    if (model.viewOnly) throw IllegalStateException("This device is in view-only mode.")
    val expectedAccount = model.accountId
    val expectedRepo = model.repo
    val apiClient = model.api
    val vault = model.vault(source.vaultId)
    if (vault == null || vault.isWithheld || vault.id in model.lockedVaults || !vault.canPost) {
        throw IllegalStateException("Unlock “${vault?.name ?: "the destination space"}” first.")
    }
    fun stillWritable(): Boolean {
        val cur = model.vault(vault.id) ?: return false
        return model.accountId == expectedAccount &&
            model.repo === expectedRepo &&
            !model.viewOnly &&
            vault.id !in model.lockedVaults &&
            !cur.isWithheld &&
            cur.canPost
    }

    val tagCache = mutableMapOf<String, String>()
    val meAuthor = model.account?.let { CardAuthor(it.id, it.name, it.picture) }
    var cursor: String? = null
    var pagesLoop = 0
    var created = 0
    var updated = 0
    var aborted = false

    while (pagesLoop < 50) {
        if (!stillWritable()) { aborted = true; break }
        pagesLoop++
        val res = apiClient.pullNotionTarget(
            targetId = source.id,
            targetType = source.type,
            since = source.lastSyncedAt.takeIf { it > 0L },
            startCursor = cursor,
        )
        if (!stillWritable()) { aborted = true; break }
        for (page in res.pages) {
            if (!stillWritable()) { aborted = true; break }
            val cid = ExternalImporters.notionCardId(vault.id, page.id)
            val existing = expectedRepo.card(cid)
            // Never resurrect a trashed card or overwrite a sealed card.
            if (existing?.deleted == true || existing?.sealed == true) continue
            val converted = ExternalImporters.notionBlocksToDoc(page.blocks)
            val mediaNodes = mutableListOf<JsonObject>()
            var firstKind: String? = null
            converted.media.forEachIndexed { idx, ref ->
                if (!stillWritable()) return@forEachIndexed
                val attId = ExternalImporters.notionAttachmentId(vault.id, page.id, idx, ref.name)
                val raw = apiClient.downloadNotionMedia(ref.url) ?: return@forEachIndexed
                if (!stillWritable()) return@forEachIndexed
                val mime = WhatsAppImport.mimeOf(ref.name).ifEmpty {
                    when (ref.kind) {
                        "photo" -> "image/jpeg"
                        "video" -> "video/mp4"
                        "audio" -> "audio/mpeg"
                        else -> "application/octet-stream"
                    }
                }
                val saved: Pair<JsonObject, String>? = when (ref.kind) {
                    "photo" -> runCatching { Attachments.addPhoto(raw, vault.id, model, given = attId, fileName = ref.name).obj }.getOrNull()?.let { it to "photo" }
                    "video" -> runCatching { Attachments.addVideo(raw, ref.name, mime, vault.id, model, given = attId).obj }.getOrNull()?.let { it to "video" }
                    "audio" -> {
                        val ext = ref.name.substringAfterLast('.', "m4a").lowercase()
                        val dur = runCatching { Attachments.probeDuration(raw, ext) }.getOrNull()
                        runCatching { Attachments.addFile(raw, ref.name, mime, vault.id, model, duration = dur, given = attId).obj }.getOrNull()?.let { it to "audio" }
                    }
                    else -> runCatching { Attachments.addFile(raw, ref.name, mime, vault.id, model, given = attId).obj }.getOrNull()?.let { it to "file" }
                }
                if (saved != null) {
                    mediaNodes.add(saved.first)
                    if (firstKind == null) firstKind = saved.second
                }
            }
            if (!stillWritable()) { aborted = true; break }
            val bodyBlocks = (converted.content.obj?.get("content") as? JsonArray)?.mapNotNull { it as? JsonObject }.orEmpty()
            val doc = jobj("type" to j("doc"), "content" to jarr((mediaNodes + bodyBlocks).ifEmpty { listOf(jobj("type" to j("paragraph"))) }))
            val tagIds = resolveImportTagIds(model, expectedRepo, vault.id, page.tags, tagCache, group = null, canStillWrite = ::stillWritable)
            if (!stillWritable()) { aborted = true; break }

            if (existing != null) {
                expectedRepo.update(cid, auto = true) { card ->
                    var next = card.withTitle(page.title).withContent(doc)
                    if (tagIds.isNotEmpty()) next = next.withTags((card.tags + tagIds).distinct())
                    if (page.editedAt > 0L) next = next.with("editedAt", j(page.editedAt))
                    if (firstKind != null) next = next.with("media", j(firstKind))
                    next
                }
                updated++
            } else {
                val extra = mutableMapOf<String, JsonElement>()
                meAuthor?.let { extra["author"] = it.json }
                if (page.editedAt > 0L) extra["editedAt"] = j(page.editedAt)
                firstKind?.let { extra["media"] = j(it) }
                expectedRepo.createNote(
                    id = cid,
                    title = page.title,
                    content = doc,
                    tags = tagIds,
                    vaultId = vault.id,
                    createdAt = page.createdAt.takeIf { it > 0L },
                    extra = JsonObject(extra),
                    auto = true,
                )
                created++
            }
        }
        if (aborted || !res.hasMore || res.nextCursor.isNullOrBlank()) break
        cursor = res.nextCursor
    }
    if ((created > 0 || updated > 0) && model.accountId == expectedAccount && model.repo === expectedRepo) {
        model.refresh()
        model.scope.launch { Attachments.upload(model) }
        model.sync?.schedule(model.scope, 0)
    }
    if (aborted) {
        throw IllegalStateException("Notion sync stopped because the space was locked or changed.")
    }
    return created to updated
}

@Composable
fun NotionConnectDialog(onClose: () -> Unit) {
    val model = LocalModel.current
    val context = LocalContext.current
    val writableVaults = remember(model.vaults, model.lockedVaults) {
        model.vaults.filter { !it.isWithheld && it.id !in model.lockedVaults && it.canPost }
    }

    var status by remember { mutableStateOf<NotionStatus?>(null) }
    var loading by remember { mutableStateOf(true) }
    var reload by remember { mutableIntStateOf(0) }
    var tokenInput by remember { mutableStateOf("") }
    var query by remember { mutableStateOf("") }
    var searchResults by remember { mutableStateOf<List<NotionSearchItem>>(emptyList()) }
    var searching by remember { mutableStateOf(false) }
    var links by remember { mutableStateOf<List<ExternalImporters.LinkedNotionSource>>(emptyList()) }
    var destVaultId by remember { mutableStateOf(writableVaults.firstOrNull()?.id) }
    var busyId by remember { mutableStateOf<String?>(null) }
    var error by remember { mutableStateOf<String?>(null) }

    LaunchedEffect(reload) {
        loading = true
        error = null
        try {
            val wasConnected = status?.connected
            val st = model.api.notionStatus()
            if (wasConnected == false && st.connected) model.trackEvent("notion_connected")
            status = st
            val local = readLocalNotionLinks(model)
            val remote = model.api.fetchIntegrationSyncedLinks("notion")
            val merged = if (remote != null) {
                val res = ExternalImporters.reconcileNotionLinks(local, remote)
                if (res.changed) writeLocalNotionLinks(model, res.next)
                for (l in res.pushToServer) {
                    model.api.upsertIntegrationSyncedLink("notion", l.id, l.type, l.title, l.vaultId, l.lastSyncedAt)
                }
                res.next
            } else local
            links = merged
            if (st.connected) {
                runCatching { model.api.searchNotion(query) }.onSuccess { searchResults = it }
            }
        } catch (e: Exception) {
            error = e.message ?: "Couldn’t reach Notion right now."
        } finally {
            loading = false
        }
    }

    fun syncSource(source: ExternalImporters.LinkedNotionSource) {
        val expectedAccount = model.accountId
        val expectedRepo = model.repo
        val apiClient = model.api
        busyId = source.id
        error = null
        model.scope.launch {
            try {
                val (added, updated) = syncOneNotionSource(model, source)
                if (model.accountId != expectedAccount || model.repo !== expectedRepo) return@launch
                val now = System.currentTimeMillis()
                val updatedLink = source.copy(lastSyncedAt = now, updatedAt = now)
                val nextLinks = (listOf(updatedLink) + links.filterNot { it.id == source.id })
                links = nextLinks
                writeLocalNotionLinks(model, nextLinks)
                apiClient.upsertIntegrationSyncedLink("notion", updatedLink.id, updatedLink.type, updatedLink.title, updatedLink.vaultId, now)
                if (model.accountId == expectedAccount) {
                    model.say("Notion synced: $added added, $updated updated")
                }
            } catch (e: Exception) {
                if (model.accountId == expectedAccount) {
                    error = e.message ?: "Notion sync failed."
                }
            } finally {
                busyId = null
            }
        }
    }

    Dialog(onDismissRequest = onClose, properties = DialogProperties(usePlatformDefaultWidth = false)) {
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
                Text("Notion sync", fontSize = 18.sp, fontWeight = FontWeight.SemiBold, color = Theme.text, modifier = Modifier.weight(1f))
                IconButton(onClick = onClose) { Icon(Icons.Outlined.Close, contentDescription = "Close", tint = Theme.muted) }
            }

            Column(Modifier.weight(1f, fill = false).verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(12.dp)) {
                error?.let { Text(it, fontSize = 13.sp, color = Theme.alert) }

                when {
                    loading -> Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                        CircularProgressIndicator()
                        Text("Checking Notion connection…", fontSize = 14.sp, color = Theme.text)
                    }
                    status?.connected != true -> {
                        Text(
                            "Connect your Notion workspace to pull pages and databases directly into any space and keep them synced across your devices.",
                            fontSize = 13.5.sp,
                            color = Theme.muted,
                        )
                        if (status?.oauthEnabled == true) {
                            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                Button(onClick = {
                                    model.scope.launch {
                                        runCatching { model.api.startNotionOAuthUrl() }
                                            .onSuccess { url ->
                                                runCatching { context.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url))) }
                                                    .onFailure { error = "No browser available to open Notion." }
                                            }
                                            .onFailure { error = it.message ?: "Couldn’t start Notion sign-in." }
                                    }
                                }) { Text("Connect with Notion") }
                                OutlinedButton(onClick = { reload++ }) { Text("I finished signing in") }
                            }
                        }
                        OutlinedTextField(
                            value = tokenInput,
                            onValueChange = { tokenInput = it },
                            label = { Text("Internal integration token (ntn_… or secret_…)") },
                            visualTransformation = PasswordVisualTransformation(),
                            singleLine = true,
                            modifier = Modifier.fillMaxWidth(),
                        )
                        Button(
                            enabled = tokenInput.trim().isNotEmpty() && busyId == null,
                            onClick = {
                                busyId = "connect"
                                error = null
                                model.scope.launch {
                                    try {
                                        model.api.connectNotionToken(tokenInput.trim())
                                        tokenInput = ""
                                        reload++
                                    } catch (e: Exception) {
                                        error = e.message ?: "Invalid Notion token."
                                    } finally {
                                        busyId = null
                                    }
                                }
                            },
                        ) { Text("Connect with token") }
                    }
                    else -> {
                        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                            Text(
                                "Connected to ${status?.workspaceName ?: "Notion"}",
                                fontSize = 14.sp,
                                fontWeight = FontWeight.Medium,
                                color = Theme.text,
                                modifier = Modifier.weight(1f),
                            )
                            TextButton(onClick = {
                                model.scope.launch {
                                    runCatching { model.api.disconnectNotion() }
                                        .onSuccess { reload++ }
                                        .onFailure { error = it.message ?: "Couldn’t disconnect Notion." }
                                }
                            }) { Text("Disconnect", color = Theme.alert) }
                        }

                        val visibleLinks = links.filter { link ->
                            val v = model.vault(link.vaultId)
                            v == null || !(v.hidden && v.id in model.lockedVaults)
                        }
                        if (visibleLinks.isNotEmpty()) {
                            Text("Synced across your devices", fontSize = 13.sp, fontWeight = FontWeight.SemiBold, color = Theme.muted)
                            for (link in visibleLinks) {
                                val v = model.vault(link.vaultId)
                                val spaceName = v?.resolveLockedDisplay(v.id in model.lockedVaults)?.name ?: "Space"
                                Row(
                                    Modifier.fillMaxWidth().clip(RoundedCornerShape(10.dp)).background(Theme.sunken).padding(horizontal = 12.dp, vertical = 8.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                                ) {
                                    Column(Modifier.weight(1f)) {
                                        Text(link.title, fontSize = 14.sp, color = Theme.text, maxLines = 1, overflow = TextOverflow.Ellipsis)
                                        Text("${if (link.type == "database") "Database" else "Page"} · $spaceName", fontSize = 12.sp, color = Theme.muted)
                                    }
                                    TextButton(enabled = busyId == null, onClick = { syncSource(link) }) {
                                        Text(if (busyId == link.id) "Syncing…" else "Sync")
                                    }
                                    TextButton(enabled = busyId == null, onClick = {
                                        model.scope.launch {
                                            val next = links.filterNot { it.id == link.id }
                                            links = next
                                            writeLocalNotionLinks(model, next)
                                            model.api.deleteIntegrationSyncedLink("notion", link.id)
                                        }
                                    }) { Text("Unlink") }
                                }
                            }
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

                        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            OutlinedTextField(
                                value = query,
                                onValueChange = { query = it },
                                label = { Text("Search Notion pages & databases") },
                                singleLine = true,
                                modifier = Modifier.weight(1f),
                            )
                            OutlinedButton(
                                enabled = !searching,
                                onClick = {
                                    searching = true
                                    error = null
                                    model.scope.launch {
                                        runCatching { model.api.searchNotion(query.trim()) }
                                            .onSuccess { searchResults = it }
                                            .onFailure { error = it.message ?: "Notion search failed." }
                                        searching = false
                                    }
                                },
                            ) { Text(if (searching) "…" else "Search") }
                        }

                        if (searchResults.isEmpty()) {
                            Text("Share a page or database with your Notion integration, then search to pull it in.", fontSize = 13.sp, color = Theme.muted)
                        } else {
                            for (item in searchResults.take(25)) {
                                Row(
                                    Modifier.fillMaxWidth().padding(vertical = 4.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                                ) {
                                    Column(Modifier.weight(1f)) {
                                        Text("${item.icon?.let { "$it " } ?: ""}${item.title}", fontSize = 14.sp, color = Theme.text, maxLines = 1, overflow = TextOverflow.Ellipsis)
                                        Text(if (item.type == "database") "Database" else "Page", fontSize = 12.sp, color = Theme.muted)
                                    }
                                    OutlinedButton(
                                        enabled = busyId == null && destVaultId != null,
                                        onClick = {
                                            val vid = destVaultId ?: return@OutlinedButton
                                            val existing = links.firstOrNull { it.id == item.id }
                                            syncSource(
                                                ExternalImporters.LinkedNotionSource(
                                                    id = item.id,
                                                    type = if (item.type == "database") "database" else "page",
                                                    title = item.title,
                                                    vaultId = existing?.vaultId ?: vid,
                                                    lastSyncedAt = existing?.lastSyncedAt ?: 0L,
                                                    updatedAt = System.currentTimeMillis(),
                                                ),
                                            )
                                        },
                                    ) { Text(if (busyId == item.id) "Syncing…" else "Pull") }
                                }
                            }
                        }
                    }
                }
            }

            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
                TextButton(onClick = onClose) { Text("Close") }
            }
        }
    }
}
