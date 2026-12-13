package dev.notesapp.app

import android.content.Intent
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
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import dev.notesapp.core.CalendarImport
import dev.notesapp.core.CardAuthor
import dev.notesapp.core.CardType
import dev.notesapp.core.GoogleCalendarInfo
import dev.notesapp.core.GoogleCalendarStatus
import dev.notesapp.core.j
import dev.notesapp.core.jobj
import dev.notesapp.core.json
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject

private const val CALENDAR_LINKS_KEY = "calendar:links"
private val calendarLinksSer = ListSerializer(CalendarImport.LinkedCalendarSource.serializer())

private suspend fun readLocalCalendarLinks(model: AppModel): List<CalendarImport.LinkedCalendarSource> {
    val raw = model.repo.metaString(CALENDAR_LINKS_KEY) ?: return emptyList()
    return runCatching { json.decodeFromString(calendarLinksSer, raw) }.getOrDefault(emptyList())
}

private suspend fun writeLocalCalendarLinks(model: AppModel, links: List<CalendarImport.LinkedCalendarSource>) {
    model.repo.setMetaString(CALENDAR_LINKS_KEY, if (links.isEmpty()) null else json.encodeToString(calendarLinksSer, links))
}

private suspend fun applyCalendarEventsAndroid(
    model: AppModel,
    vaultId: String,
    sourceId: String,
    calendarName: String,
    events: List<CalendarImport.Event>,
): Triple<Int, Int, Int> {
    val vault = model.vault(vaultId)
    if (vault == null || vault.isWithheld || vault.id in model.lockedVaults || !vault.canPost) {
        throw IllegalStateException("Unlock “${vault?.name ?: "the destination space"}” first.")
    }
    val tagCache = mutableMapOf<String, String>()
    val tagIds = resolveImportTagIds(model, vaultId, listOf(calendarName), tagCache, group = null)
    val meAuthor = model.account?.let { CardAuthor(it.id, it.name, it.picture) }
    var added = 0
    var updated = 0
    var removed = 0

    for (ev in events) {
        val cid = CalendarImport.eventCardId(vaultId, sourceId, ev.uid)
        val kept = model.repo.isKept(cid)
        if (ev.cancelled) {
            if (kept) {
                model.repo.update(cid, auto = true) { it.copy(deleted = true) }
                removed++
            }
            continue
        }
        if (ev.startDate.isEmpty()) continue
        val due = if (ev.endDate.isNotEmpty() && ev.endDate >= ev.startDate) ev.endDate else ev.startDate
        val start = if (ev.endDate.isNotEmpty() && ev.endDate > ev.startDate) ev.startDate else null
        val dueTime = if (ev.allDay) null else ev.startTime
        val doc = CalendarImport.eventToDoc(ev)

        if (kept) {
            model.repo.update(cid, auto = true) { card ->
                if (card.type != CardType.todo) return@update card
                var next = card.withTitle(ev.summary).withContent(doc)
                    .with("due", j(due))
                    .with("dueTime", dueTime?.let(::j) ?: JsonNull)
                    .with("start", start?.let(::j) ?: JsonNull)
                if (tagIds.isNotEmpty()) next = next.withTags((card.tags + tagIds).distinct())
                next
            }
            updated++
        } else {
            val extra = mutableMapOf<String, JsonElement>()
            meAuthor?.let { extra["author"] = it.json }
            model.repo.createTodo(
                id = cid,
                title = ev.summary,
                due = due,
                dueTime = dueTime,
                start = start,
                content = doc,
                tags = tagIds,
                vaultId = vaultId,
                done = false,
                createdAt = ev.createdAt,
                extra = JsonObject(extra),
            )
            added++
        }
    }

    if (added > 0 || updated > 0 || removed > 0) {
        model.refresh()
        model.sync?.schedule(model.scope, 0)
    }
    return Triple(added, updated, removed)
}

@Composable
fun CalendarConnectDialog(onClose: () -> Unit) {
    val model = LocalModel.current
    val context = LocalContext.current
    val writableVaults = remember(model.vaults, model.lockedVaults) {
        model.vaults.filter { !it.isWithheld && it.id !in model.lockedVaults && it.canPost }
    }

    var tab by remember { mutableStateOf("gcal") } // gcal | ics
    var status by remember { mutableStateOf<GoogleCalendarStatus?>(null) }
    var calendars by remember { mutableStateOf<List<GoogleCalendarInfo>>(emptyList()) }
    var links by remember { mutableStateOf<List<CalendarImport.LinkedCalendarSource>>(emptyList()) }
    var destVaultId by remember { mutableStateOf(writableVaults.firstOrNull()?.id) }
    var icsUrl by remember { mutableStateOf("") }
    var icsName by remember { mutableStateOf("") }
    var loading by remember { mutableStateOf(true) }
    var reload by remember { mutableIntStateOf(0) }
    var busyId by remember { mutableStateOf<String?>(null) }
    var error by remember { mutableStateOf<String?>(null) }

    LaunchedEffect(reload) {
        loading = true
        error = null
        try {
            val st = model.api.googleCalendarStatus()
            status = st
            val local = readLocalCalendarLinks(model)
            val gcalRemote = model.api.fetchIntegrationSyncedLinks("google_calendar")
            val icsRemote = model.api.fetchIntegrationSyncedLinks("ics")
            val merged = if (gcalRemote != null || icsRemote != null) {
                val res = CalendarImport.reconcileLinks(local, gcalRemote.orEmpty() + icsRemote.orEmpty())
                if (res.changed) writeLocalCalendarLinks(model, res.next)
                for (l in res.pushToServer) {
                    model.api.upsertIntegrationSyncedLink(
                        provider = l.provider,
                        sourceId = l.id,
                        sourceType = if (l.provider == "ics") "feed" else "calendar",
                        title = l.title,
                        vaultId = l.vaultId,
                        lastSyncedAt = l.lastSyncedAt,
                        meta = jobj("sourceKey" to j(l.sourceKey)),
                    )
                }
                res.next
            } else local
            links = merged
            calendars = if (st.connected) runCatching { model.api.listGoogleCalendars() }.getOrDefault(emptyList()) else emptyList()
        } catch (e: Exception) {
            error = e.message ?: "Couldn’t load calendar settings."
        } finally {
            loading = false
        }
    }

    fun syncSource(source: CalendarImport.LinkedCalendarSource) {
        busyId = source.id
        error = null
        model.scope.launch {
            try {
                val events = if (source.provider == "google_calendar") {
                    model.api.pullGoogleCalendarEvents(source.sourceKey)
                } else {
                    CalendarImport.parseIcs(model.api.fetchIcsFeed(source.sourceKey), source.title).events
                }
                val (added, updated, removed) = applyCalendarEventsAndroid(model, source.vaultId, source.id, source.title, events)
                val now = System.currentTimeMillis()
                val nextLink = source.copy(lastSyncedAt = now, updatedAt = now)
                val nextLinks = listOf(nextLink) + links.filterNot { it.id == source.id }
                links = nextLinks
                writeLocalCalendarLinks(model, nextLinks)
                model.api.upsertIntegrationSyncedLink(
                    provider = nextLink.provider,
                    sourceId = nextLink.id,
                    sourceType = if (nextLink.provider == "ics") "feed" else "calendar",
                    title = nextLink.title,
                    vaultId = nextLink.vaultId,
                    lastSyncedAt = now,
                    meta = jobj("sourceKey" to j(nextLink.sourceKey)),
                )
                model.say("${source.title}: $added added, $updated updated" + if (removed > 0) ", $removed cancelled" else "")
            } catch (e: Exception) {
                error = e.message ?: "Calendar sync failed."
            } finally {
                busyId = null
            }
        }
    }

    val pickIcs = rememberLauncherForActivityResult(ActivityResultContracts.OpenDocument()) { uri: Uri? ->
        uri ?: return@rememberLauncherForActivityResult
        val vid = destVaultId ?: writableVaults.firstOrNull()?.id ?: return@rememberLauncherForActivityResult
        busyId = "ics-file"
        error = null
        model.scope.launch {
            try {
                val name = withContext(Dispatchers.IO) { context.contentResolver.queryOpenableMeta(uri).first } ?: "calendar.ics"
                val bytes = withContext(Dispatchers.IO) {
                    context.contentResolver.openInputStream(uri)?.use { it.readBounded(10 * 1024 * 1024) }
                } ?: throw IllegalArgumentException("Couldn’t read that .ics file.")
                val parsed = CalendarImport.parseIcs(bytes.decodeToString(), name)
                if (parsed.events.isEmpty()) throw IllegalArgumentException("No events found in that .ics file.")
                val sid = CalendarImport.sourceId("ics", "file:$name")
                val (added, updated, _) = applyCalendarEventsAndroid(model, vid, sid, parsed.name, parsed.events)
                model.say("Imported $added added, $updated updated from ${parsed.name}")
            } catch (e: Exception) {
                error = e.message ?: "Couldn’t import that .ics file."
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
                Text("Google Calendar & .ics", fontSize = 18.sp, fontWeight = FontWeight.SemiBold, color = Theme.text, modifier = Modifier.weight(1f))
                IconButton(onClick = onClose) { Icon(Icons.Outlined.Close, contentDescription = "Close", tint = Theme.muted) }
            }

            Column(Modifier.weight(1f, fill = false).verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(12.dp)) {
                Text(
                    "Sync Google Calendar or subscribe to any .ics / webcal:// feed straight into Calendar, Timeline, and Today.",
                    fontSize = 13.5.sp,
                    color = Theme.muted,
                )
                error?.let { Text(it, fontSize = 13.sp, color = Theme.alert) }

                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    if (tab == "gcal") Button(onClick = { tab = "gcal" }) { Text("Google Calendar") }
                    else OutlinedButton(onClick = { tab = "gcal" }) { Text("Google Calendar") }
                    if (tab == "ics") Button(onClick = { tab = "ics" }) { Text(".ics Feed / File") }
                    else OutlinedButton(onClick = { tab = "ics" }) { Text(".ics Feed / File") }
                }

                var destMenu by remember { mutableStateOf(false) }
                Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text("Sync into:", fontSize = 13.sp, color = Theme.muted)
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

                if (links.isNotEmpty()) {
                    Text("Synced calendars across your devices", fontSize = 13.sp, fontWeight = FontWeight.SemiBold, color = Theme.muted)
                    for (link in links) {
                        val spaceName = model.vault(link.vaultId)?.name ?: "Space"
                        Row(
                            Modifier.fillMaxWidth().clip(RoundedCornerShape(10.dp)).background(Theme.sunken).padding(horizontal = 12.dp, vertical = 8.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            Column(Modifier.weight(1f)) {
                                Text(link.title, fontSize = 14.sp, color = Theme.text, maxLines = 1, overflow = TextOverflow.Ellipsis)
                                Text("${if (link.provider == "ics") ".ics feed" else "Google Calendar"} · $spaceName", fontSize = 12.sp, color = Theme.muted)
                            }
                            TextButton(enabled = busyId == null, onClick = { syncSource(link) }) {
                                Text(if (busyId == link.id) "Syncing…" else "Sync")
                            }
                            TextButton(enabled = busyId == null, onClick = {
                                model.scope.launch {
                                    val next = links.filterNot { it.id == link.id }
                                    links = next
                                    writeLocalCalendarLinks(model, next)
                                    model.api.deleteIntegrationSyncedLink(link.provider, link.id)
                                }
                            }) { Text("Unlink") }
                        }
                    }
                }

                if (tab == "gcal") {
                    when {
                        loading -> Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                            CircularProgressIndicator()
                            Text("Checking Google Calendar…", fontSize = 14.sp, color = Theme.text)
                        }
                        status?.configured != true -> Text("Google Calendar isn’t configured on this server yet.", fontSize = 13.5.sp, color = Theme.muted)
                        status?.connected != true -> Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            Button(onClick = {
                                model.scope.launch {
                                    runCatching { model.api.startGoogleCalendarConnectUrl() }
                                        .onSuccess { url ->
                                            runCatching { context.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url))) }
                                                .onFailure { error = "No browser available to open Google sign-in." }
                                        }
                                        .onFailure { error = it.message ?: "Couldn’t start Google Calendar sign-in." }
                                }
                            }) { Text("Connect Google Calendar") }
                            OutlinedButton(onClick = { reload++ }) { Text("I finished signing in") }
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
                                        runCatching { model.api.disconnectGoogleCalendar() }.onSuccess { reload++ }
                                    }
                                }) { Text("Disconnect", color = Theme.alert) }
                            }
                            for (cal in calendars) {
                                Row(
                                    Modifier.fillMaxWidth().padding(vertical = 4.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                                ) {
                                    Column(Modifier.weight(1f)) {
                                        Text(cal.summary + if (cal.primary) " (Primary)" else "", fontSize = 14.sp, color = Theme.text, maxLines = 1, overflow = TextOverflow.Ellipsis)
                                        Text(cal.timeZone ?: cal.id, fontSize = 12.sp, color = Theme.muted, maxLines = 1, overflow = TextOverflow.Ellipsis)
                                    }
                                    OutlinedButton(
                                        enabled = busyId == null && destVaultId != null,
                                        onClick = {
                                            val vid = destVaultId ?: return@OutlinedButton
                                            val sid = CalendarImport.sourceId("gcal", cal.id)
                                            syncSource(CalendarImport.LinkedCalendarSource(sid, "google_calendar", cal.id, cal.summary, vid, 0L, System.currentTimeMillis()))
                                        },
                                    ) { Text("Sync") }
                                }
                            }
                        }
                    }
                } else {
                    OutlinedTextField(
                        value = icsUrl,
                        onValueChange = { icsUrl = it },
                        label = { Text("Calendar URL (https:// or webcal://)") },
                        singleLine = true,
                        modifier = Modifier.fillMaxWidth(),
                    )
                    OutlinedTextField(
                        value = icsName,
                        onValueChange = { icsName = it },
                        label = { Text("Calendar name (optional)") },
                        singleLine = true,
                        modifier = Modifier.fillMaxWidth(),
                    )
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        Button(
                            enabled = icsUrl.trim().isNotEmpty() && destVaultId != null && busyId == null,
                            onClick = {
                                val vid = destVaultId ?: return@Button
                                val cleanUrl = icsUrl.trim().replace(Regex("^webcal://", RegexOption.IGNORE_CASE), "https://")
                                val title = icsName.trim().ifEmpty { runCatching { Uri.parse(cleanUrl).host }.getOrNull().orEmpty().ifEmpty { "Calendar feed" } }
                                val sid = CalendarImport.sourceId("ics", cleanUrl)
                                icsUrl = ""
                                icsName = ""
                                syncSource(CalendarImport.LinkedCalendarSource(sid, "ics", cleanUrl, title, vid, 0L, System.currentTimeMillis()))
                            },
                        ) { Text("Subscribe & sync") }
                        OutlinedButton(
                            enabled = destVaultId != null && busyId == null,
                            onClick = { pickIcs.launch(arrayOf("text/calendar", "text/*", "*/*")) },
                        ) { Text("Import .ics file") }
                    }
                }
            }

            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
                TextButton(onClick = onClose) { Text("Close") }
            }
        }
    }
}
