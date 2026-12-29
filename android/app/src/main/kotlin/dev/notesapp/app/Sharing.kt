package dev.notesapp.app

import dev.notesapp.core.isWritableTarget
import android.text.format.DateUtils
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.HorizontalDivider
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
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.notesapp.core.ApiError
import dev.notesapp.core.Card
import dev.notesapp.core.CardComment
import dev.notesapp.core.CardShares
import dev.notesapp.core.Doc
import dev.notesapp.core.ServerApi
import dev.notesapp.core.VaultCrypto
import dev.notesapp.core.VaultKeys
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import dev.notesapp.core.VersionInfo
import dev.notesapp.core.j
import dev.notesapp.core.modernPayload
import dev.notesapp.core.restoreFields
import dev.notesapp.core.str
import kotlinx.coroutines.launch

private val roles = listOf("view" to "Can view", "comment" to "Can comment", "edit" to "Can edit")

/**
 * Sharing one entry, as the web app's `ShareDialog`: with people by email, with everyone in one of this account's
 * vaults, and by public links anyone can open, each with how far they may go (view, comment, edit).
 */
@Composable
fun SharePanel(id: String) {
    val model = LocalModel.current
    val context = LocalContext.current
    var shares by remember { mutableStateOf<CardShares?>(null) }
    var email by remember { mutableStateOf("") }
    var role by remember { mutableStateOf("view") }
    var vaultRole by remember { mutableStateOf("view") }
    var target by remember { mutableStateOf("") }
    var failed by remember { mutableStateOf<String?>(null) }
    var expires by remember { mutableStateOf(0) }
    val card = model.card(id)
    val home = card?.let { model.vault(it.vaultId) }
    val isPrivate = home?.isPrivate == true
    var confirmed by remember(id) { mutableStateOf(!isPrivate) }
    fun people(n: Int) = if (n == 1) "1 person" else "$n people"
    fun request(done: String? = null, missing: String? = null, onSuccess: () -> Unit = {}, work: suspend (ServerApi) -> CardShares) {
        val api = model.api
        model.scope.launch {
            try { shares = work(api); failed = null; onSuccess(); done?.let { model.say(it) } }
            catch (_: ApiError.Offline) { failed = "Sharing needs a connection." }
            catch (_: Exception) { failed = missing ?: "That didn't work. Try again." }
        }
    }
    LaunchedEffect(id) { request(missing = "This card can't be shared until it has synced.") { it.shares(id) } }
    fun change(email: String, r: String) = request { it.share(id, email = email, role = r) }
    fun changeVault(vaultId: String, r: String, done: String? = null) { request(done) { it.share(id, vaultId = vaultId, role = r) }; model.sync?.schedule(model.scope, 500) }
    fun remove(type: String, target: String) { request { it.unshare(id, type, target) }; model.sync?.schedule(model.scope, 500) }
    Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(bottom = 24.dp)) {
        if (home != null) FormText("This card is in ${home.name}${if ((home.members ?: 1) > 1) " (${people(home.members ?: 1)})" else ""}. Sharing it doesn't share the cards it links to.")
        if (home?.isEncrypted == true) {
            // The server shares nothing from an encrypted vault; the web says only that it didn't work.
            FormText("This entry is in an encrypted space, so it can be shared only by sharing the space.")
            return@Column
        }
        failed?.let { Text(it, Modifier.padding(horizontal = 20.dp), color = Theme.alert) }
        if (isPrivate && !confirmed) FormSection {
            FormText("This card is in a private space. Whoever you share it with can read it without your PIN.", muted = false)
            FormButton("I understand, continue") { confirmed = true }
        }
        if (shares == null || !confirmed) return@Column
        FormSection("People") {
            FormField(email, { email = it }, "Email address", keyboard = androidx.compose.ui.text.input.KeyboardType.Email)
            ChoiceRow("Access for this person", roles.first { it.first == role }.second) { close -> for ((r, l) in roles) MenuCheck(l, role == r) { role = r; close() } }
            Box(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 8.dp), contentAlignment = Alignment.CenterEnd) {
                androidx.compose.material3.Button(
                    onClick = { val (address, picked) = email.trim() to role; request(onSuccess = { email = "" }) { it.share(id, email = address, role = picked) } },
                    enabled = email.isNotBlank(),
                ) { Text("Share") }
            }
            for (p in shares?.people.orEmpty()) { FormDivider(); ShareRow(p.name.ifEmpty { p.email }, p.email, p.role, { remove("user", p.user_id) }) { change(p.email, it) } }
            for (i in shares?.invites.orEmpty()) { FormDivider(); ShareRow(i.email, "invited, sees it after signing up", i.role, { remove("invite", i.email) }) { change(i.email, it) } }
        }
        val others = model.vaults.filter { it.id != card?.vaultId && !it.isEncrypted && it.isWritableTarget(model.lockedVaults) }
        if (others.isNotEmpty()) FormSection("A space's members") {
            val chosen = others.firstOrNull { it.id == target }
            ChoiceRow("Space", chosen?.name ?: "Choose a space") { close -> for (v in others) MenuCheck(v.name + (v.members?.let { " (${people(it)})" } ?: ""), target == v.id) { target = v.id; close() } }
            ChoiceRow("Access for the space's members", roles.first { it.first == vaultRole }.second) { close -> for ((r, l) in roles) MenuCheck(l, vaultRole == r) { vaultRole = r; close() } }
            if (chosen != null) {
                FormText("This card is in ${home?.name ?: "its space"}${home?.members?.let { " (${people(it)})" } ?: ""}. Share it with ${chosen.name}${chosen.members?.let { " (${people(it)})" } ?: ""}?", muted = false)
                Box(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 8.dp), contentAlignment = Alignment.CenterEnd) {
                    androidx.compose.material3.Button(onClick = { changeVault(chosen.id, vaultRole, "Shared with ${chosen.name}"); target = "" }) {
                        Text("Share with ${chosen.name}")
                    }
                }
            }
            for (v in shares?.vaults.orEmpty()) {
                FormDivider()
                // Only a vault the sharer is in can have its access changed by them.
                if (model.vault(v.vault_id) != null) ShareRow(v.name, people(v.members), v.role, { remove("vault", v.vault_id) }) { changeVault(v.vault_id, it) }
                else FormRow(v.name, people(v.members)) {
                    Text(roles.firstOrNull { it.first == v.role }?.second ?: v.role, color = Theme.muted, fontSize = 14.sp)
                    TextButton(onClick = { remove("vault", v.vault_id) }) { Text("Remove", color = Theme.alert) }
                }
            }
        }
        FormSection("Anyone with the link", "Read only. The link isn't listed anywhere, and you can turn it off.") {
            val labels = mapOf(0 to "Never expires", 1 to "Expires in 1 day", 7 to "Expires in 7 days", 30 to "Expires in 30 days")
            ChoiceRow("Link expiry", labels.getValue(expires)) { close -> for ((d, l) in labels) MenuCheck(l, expires == d) { expires = d; close() } }
            Box(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 8.dp), contentAlignment = Alignment.CenterEnd) {
                androidx.compose.material3.FilledTonalButton(onClick = { request("Link created") { it.createLink(id, if (expires == 0) null else expires) } }) {
                    Text("Create link")
                }
            }
            for (link in shares?.links.orEmpty()) {
                FormDivider()
                val url = model.api.publicLink(link.token)
                Column(Modifier.padding(horizontal = 16.dp, vertical = 8.dp)) {
                    SelectionContainer { Text(url, fontFamily = Theme.mono, fontSize = 13.sp, color = Theme.text, maxLines = 1) }
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Text(link.expires_at?.let { "Until " + formatMillis(it, time = null) } ?: "No expiry", Modifier.weight(1f), fontSize = 12.sp, color = Theme.muted)
                        TextButton(onClick = { copyToClipboard(context, url, "Share link"); model.say("Link copied") }) { Text("Copy") }
                        TextButton(onClick = { request("Link turned off") { it.deleteLink(id, link.token) } }) { Text("Turn off") }
                    }
                }
            }
        }
    }
}

@Composable
private fun ShareRow(name: String, detail: String, role: String, remove: () -> Unit, change: (String) -> Unit) {
    var open by remember { mutableStateOf(false) }
    FormRow(name, detail) {
        Box {
            Text(roles.firstOrNull { it.first == role }?.second ?: role, Modifier.clickable { open = true }.padding(6.dp), color = Theme.accent, fontWeight = FontWeight.SemiBold, fontSize = 14.sp)
            DropdownMenu(open, { open = false }) { for ((r, l) in roles) MenuCheck(l, role == r) { open = false; change(r) } }
        }
        TextButton(onClick = remove) { Text("Remove", color = Theme.alert) }
    }
}

/** An entry's comments, as the web app's: written, resolved and deleted, sealed with its vault's key in an encrypted vault. */
@Composable
fun CommentsSection(card: Card) {
    val model = LocalModel.current
    var comments by remember(card.id) { mutableStateOf<List<CardComment>>(emptyList()) }
    var draft by remember(card.id) { mutableStateOf(Drafts.get("comment", card.id)?.str ?: "") }
    var sending by remember(card.id) { mutableStateOf(false) }
    var problem by remember(card.id) { mutableStateOf<String?>(null) }
    var showResolved by remember { mutableStateOf(false) }
    val vault = model.vault(card.vaultId)
    val encrypted = vault?.isEncrypted == true
    val isPrivate = encrypted || vault?.isPrivate == true
    val key = if (encrypted) model.repo.keyring.key(card.vaultId) else null
    val canWrite = model.canComment(card) && !model.viewOnly && !card.deleted
    val canEdit = model.canEdit(card) && !card.deleted
    fun said(e: Exception, otherwise: String = "That comment couldn't be saved.") = if (e is ApiError.Offline) "Comments need a connection." else otherwise
    fun requestComments(failing: String = "That comment couldn't be saved.", work: suspend (ServerApi) -> List<CardComment>) {
        val api = model.api
        model.scope.launch {
            try { comments = work(api); problem = null; model.sync?.schedule(model.scope, 500) } catch (e: Exception) { problem = said(e, failing) }
        }
    }
    LaunchedEffect(card.id) { requestComments("Comments couldn't be loaded.") { it.comments(card.id) } }
    fun text(c: CardComment): String {
        if (!VaultCrypto.isEncrypted(c.body)) return c.body
        key ?: return "Locked comment"
        return VaultKeys.decryptComment(key, c.body, card.id, card.vaultId) ?: "A comment this key can't open"
    }
    fun send() {
        if (sending) return
        val raw = draft
        val body = raw.trim()
        if (body.isEmpty()) return
        val sealed = if (encrypted) { if (key == null) { problem = "Unlock the space to comment in it."; return }; VaultKeys.encryptComment(key, body, card.id, card.vaultId) } else body
        sending = true
        val api = model.api
        model.scope.launch {
            try {
                comments = api.addComment(card.id, sealed)
                problem = null
                if (draft == raw) {
                    draft = ""
                    Drafts.set("comment", card.id, null)
                }
                model.sync?.schedule(model.scope, 500)
            } catch (e: Exception) {
                problem = said(e)
            } finally {
                sending = false
            }
        }
    }
    val open = comments.filter { it.resolved_at == null }
    val resolved = comments.filter { it.resolved_at != null }
    // As on the web: only where someone else can read them, or where some were written before.
    if (card.seq <= 0 || !(model.canComment(card) || comments.isNotEmpty())) return
    Column(Modifier.padding(top = 12.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Text("Comments", Modifier.weight(1f), fontWeight = FontWeight.SemiBold, color = Theme.text)
            if (resolved.isNotEmpty()) Text(if (showResolved) "Hide resolved" else "${resolved.size} resolved", Modifier.clickable { showResolved = !showResolved }, fontSize = 13.sp, color = Theme.accent)
        }
        for (c in open + if (showResolved) resolved else emptyList()) {
            Column(Modifier.fillMaxWidth().clip(RoundedCornerShape(10.dp)).background(Theme.surface).padding(10.dp), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text(c.author, fontSize = 12.sp, fontWeight = FontWeight.SemiBold, color = Theme.text)
                    Text(DateUtils.getRelativeTimeSpanString(c.created_at).toString(), Modifier.weight(1f), fontSize = 12.sp, color = Theme.muted)
                    val own = dev.notesapp.core.SpacePresence.isOwnAuthor(c.author_id, model.accountId, vault)
                    if (canEdit || (canWrite && own)) Text(if (c.resolved_at == null) "Resolve" else "Reopen", Modifier.clickable { requestComments { it.resolveComment(card.id, c.id, c.resolved_at == null) } }, fontSize = 12.sp, color = Theme.accent)
                    if (canEdit || (canWrite && own)) Text("Delete", Modifier.clickable { requestComments { it.deleteComment(card.id, c.id) } }, fontSize = 12.sp, color = Theme.alert)
                }
                SelectionContainer { Text(text(c), color = if (c.resolved_at == null) Theme.text else Theme.muted) }
            }
        }
        if (canWrite) Row(verticalAlignment = Alignment.Bottom, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            BasicTextField(
                draft, { t -> draft = t; Drafts.set("comment", card.id, if (t.isBlank()) null else j(t), onlyHere = isPrivate) },
                Modifier.weight(1f).clip(RoundedCornerShape(10.dp)).background(Theme.surface).padding(10.dp), maxLines = 5,
                textStyle = TextStyle(color = Theme.text, fontSize = 15.sp), cursorBrush = SolidColor(Theme.accent),
                decorationBox = { inner -> Box { if (draft.isEmpty()) Text("Add a comment", color = Theme.muted, fontSize = 15.sp); inner() } },
            )
            Button(onClick = ::send, enabled = !sending && draft.isNotBlank()) { Text(if (sending) "Sending…" else "Comment") }
        }
        problem?.let { Text(it, fontSize = 12.sp, color = Theme.alert) }
    }
}

private sealed interface EntryVersionList {
    data object Loading : EntryVersionList
    data object Failed : EntryVersionList
    data class Loaded(val items: List<VersionInfo>) : EntryVersionList
}

private sealed interface EntryVersionPreview {
    data object Loading : EntryVersionPreview
    data object Failed : EntryVersionPreview
    data class Loaded(
        val versionId: Long,
        val shown: Card,
        val previous: Card?,
        val hasPrevious: Boolean,
    ) : EntryVersionPreview {
        val canShowDiff: Boolean get() = !hasPrevious || previous != null
    }
}

private enum class HistoryTab(val label: String) {
    Changes("Changes"),
    FullText("Full text"),
}

/**
 * An entry's versions from the server's history, as the web app's history page: each with when it was saved and by
 * whom, shown when picked, and restored with one press. Needs a connection.
 */
@Composable
fun EntryHistory(id: String, dismiss: () -> Unit) {
    val model = LocalModel.current
    var versionList by remember(id) { mutableStateOf<EntryVersionList>(EntryVersionList.Loading) }
    var picked by remember(id) { mutableStateOf<Long?>(null) }
    var preview by remember(id) { mutableStateOf<EntryVersionPreview>(EntryVersionPreview.Loading) }
    var selectedTab by remember(id) { mutableStateOf(HistoryTab.Changes) }
    val versionCache = remember(id) { mutableMapOf<Long, Card>() }
    LaunchedEffect(id) {
        versionList = try {
            val loaded = model.api.versions(id).sortedByDescending { it.saved_at }
            if (picked == null) picked = loaded.firstOrNull()?.id
            EntryVersionList.Loaded(loaded)
        } catch (e: CancellationException) {
            throw e
        } catch (_: Exception) {
            EntryVersionList.Failed
        }
    }
    val versions = (versionList as? EntryVersionList.Loaded)?.items.orEmpty()
    LaunchedEffect(id, picked, versions) {
        val pickedId = picked ?: return@LaunchedEffect
        val card = model.card(id) ?: run {
            preview = EntryVersionPreview.Failed
            return@LaunchedEffect
        }
        val idx = versions.indexOfFirst { it.id == pickedId }
        val prevId = if (idx >= 0) versions.getOrNull(idx + 1)?.id else null
        preview = loadVersionPreview(model, card, pickedId, prevId, versionCache)
    }
    Column(Modifier.fillMaxSize()) {
        when (val list = versionList) {
            EntryVersionList.Loading -> return@Column
            EntryVersionList.Failed -> {
                FormText("History needs a connection.")
                return@Column
            }
            is EntryVersionList.Loaded -> if (list.items.isEmpty()) {
                FormText("No versions yet.")
                return@Column
            }
        }
        EntryVersionStrip(versions, picked) { picked = it }
        HorizontalDivider(color = Theme.line)
        // Until the newly picked version arrives, show nothing rather than the previous one with a live Restore.
        val state = preview.takeUnless { it is EntryVersionPreview.Loaded && it.versionId != picked }
            ?: EntryVersionPreview.Loading
        when (state) {
            EntryVersionPreview.Loading -> Unit
            EntryVersionPreview.Failed -> FormText("Couldn't load this version.")
            is EntryVersionPreview.Loaded -> {
                val shownVersion = state.shown
                val activeTab = if (state.canShowDiff) selectedTab else HistoryTab.FullText
                val tabs = if (state.canShowDiff) HistoryTab.entries else listOf(HistoryTab.FullText)
                Column(Modifier.weight(1f).verticalScroll(rememberScrollState()).padding(20.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    Row(Modifier.selectableGroup(), horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically) {
                        for (tab in tabs) {
                            val active = tab == activeTab
                            Text(
                                tab.label,
                                fontSize = 13.sp,
                                fontWeight = if (active) FontWeight.SemiBold else FontWeight.Normal,
                                color = if (active) Theme.accent else Theme.muted,
                                modifier = Modifier
                                    .clip(RoundedCornerShape(50))
                                    .background(if (active) Theme.accentSoft else Theme.sunken)
                                    .selectable(selected = active, role = Role.Tab, onClick = { selectedTab = tab })
                                    .padding(horizontal = 12.dp, vertical = 6.dp),
                            )
                        }
                        if (!state.hasPrevious) {
                            Text("First version", fontSize = 12.sp, color = Theme.muted, modifier = Modifier.padding(start = 6.dp))
                        }
                    }
                    if (activeTab == HistoryTab.Changes) {
                        DiffLinesBox(state.previous, shownVersion)
                    } else {
                        val fullLines = remember(shownVersion, model.index.titleOf) { Doc.previewLines(shownVersion.content, model.index.titleOf, full = true) }
                        if (shownVersion.title.isNotEmpty()) Text(shownVersion.title, fontSize = 20.sp, fontWeight = FontWeight.SemiBold, color = Theme.text)
                        for (line in fullLines) Text(line, color = Theme.text)
                    }
                    val card = model.card(id)
                    if (card != null && model.canEdit(card)) Button(onClick = {
                        val fields = shownVersion.restoreFields()
                        val api = model.api
                        model.perform { repo ->
                            // The newest version is closed first, so the restore shows up as its own entry.
                            try {
                                api.sealVersions(id)
                            } catch (e: CancellationException) {
                                throw e
                            } catch (_: Exception) {
                            }
                            repo.update(id) { c -> fields.entries.fold(c) { acc, (k, v) -> acc.with(k, v) } }
                        }
                        model.say("Restored", undoable = true)
                        dismiss()
                    }, Modifier.padding(top = 8.dp)) { Text("Restore this version") }
                }
            }
        }
    }
}

private suspend fun loadVersionPreview(
    model: AppModel,
    card: Card,
    pickedId: Long,
    prevId: Long?,
    cache: MutableMap<Long, Card>,
): EntryVersionPreview {
    val cachedShown = cache[pickedId]
    val cachedPrev = prevId?.let { cache[it] }
    suspend fun fetch(versionId: Long): Card? = try {
        val res = model.api.version(card.id, versionId)
        val payload = model.repo.keyring.decode(res.payload, card.id, card.vaultId)
        payload?.let { Card(card.id, card.vaultId, res.saved_at, false, 0, modernPayload(it)) }
    } catch (e: CancellationException) {
        throw e
    } catch (_: Exception) {
        null
    }
    val (nextShown, nextPrev) = coroutineScope {
        val shownDeferred = if (cachedShown == null) async { fetch(pickedId) } else null
        val prevDeferred = if (prevId != null && cachedPrev == null) async { fetch(prevId) } else null
        (cachedShown ?: shownDeferred?.await()) to (cachedPrev ?: prevDeferred?.await())
    }
    if (nextShown != null) cache[pickedId] = nextShown
    if (prevId != null && nextPrev != null) cache[prevId] = nextPrev
    return if (nextShown == null) {
        EntryVersionPreview.Failed
    } else {
        EntryVersionPreview.Loaded(versionId = pickedId, shown = nextShown, previous = nextPrev, hasPrevious = prevId != null)
    }
}

@Composable
private fun EntryVersionStrip(versions: List<VersionInfo>, picked: Long?, onPick: (Long) -> Unit) {
    Row(
        Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()).selectableGroup().padding(horizontal = 16.dp, vertical = 10.dp),
        horizontalArrangement = Arrangement.spacedBy(8.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        for (version in versions) {
            val active = version.id == picked
            Column(
                Modifier
                    .clip(RoundedCornerShape(10.dp))
                    .background(if (active) Theme.accentSoft else Theme.surface)
                    .border(1.dp, if (active) Theme.accent else Theme.line, RoundedCornerShape(10.dp))
                    .selectable(selected = active, role = Role.RadioButton, onClick = { onPick(version.id) })
                    .padding(horizontal = 12.dp, vertical = 8.dp),
            ) {
                Text(formatMillis(version.saved_at), fontSize = 13.sp, fontWeight = if (active) FontWeight.SemiBold else FontWeight.Normal, color = Theme.text)
                val by = listOfNotNull(version.author, version.via?.let { "with $it" }).joinToString(" ")
                if (by.isNotEmpty()) Text(by, fontSize = 11.sp, color = Theme.muted)
            }
        }
    }
}
