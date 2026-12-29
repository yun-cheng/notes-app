package dev.notesapp.app

import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.width
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton

import androidx.activity.compose.BackHandler
import android.Manifest
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.isImeVisible
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.ChevronRight
import androidx.compose.material.icons.outlined.Add
import androidx.compose.material.icons.outlined.Description
import androidx.compose.material.icons.outlined.Folder
import androidx.compose.material.icons.outlined.KeyboardArrowUp
import androidx.compose.material.icons.outlined.KeyboardArrowDown
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.material.icons.automirrored.outlined.Send
import androidx.compose.material.icons.outlined.Fingerprint
import androidx.compose.material.icons.outlined.Key
import androidx.compose.material.icons.outlined.Link
import androidx.compose.material.icons.outlined.Lock
import androidx.compose.material.icons.outlined.Schedule
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.Checkbox
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.minimumInteractiveComponentSize
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import dev.notesapp.core.AI_ACCESS_LABELS
import dev.notesapp.core.AI_SESSION_DURATIONS
import dev.notesapp.core.AI_SESSION_EXTENSIONS
import dev.notesapp.core.AiSession
import dev.notesapp.core.ENCRYPTED_SHARED_LOSS
import dev.notesapp.core.ApiError
import dev.notesapp.core.DcardParser
import dev.notesapp.core.Doc
import dev.notesapp.core.HIDDEN_SPACE_LOSES
import dev.notesapp.core.PrivacyTier
import dev.notesapp.core.PttFeeds
import dev.notesapp.core.ServerApi
import dev.notesapp.core.StreamFilter
import dev.notesapp.core.Vault
import dev.notesapp.core.VaultChanges
import dev.notesapp.core.VaultChatSettings
import dev.notesapp.core.VaultKeys
import dev.notesapp.core.VaultMember
import dev.notesapp.core.VaultPeople
import dev.notesapp.core.VaultPin
import dev.notesapp.core.aiSession
import dev.notesapp.core.canOpenTempAi
import dev.notesapp.core.formatAiCountdown
import dev.notesapp.core.nextAiSessionTick
import dev.notesapp.core.tempAiChoices
import dev.notesapp.core.get
import dev.notesapp.core.isNull
import dev.notesapp.core.str
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

private enum class UnlockStep { Pin, Key, NewPin }
private data class UnlockSaid(val id: Int, val text: String, val alert: Boolean = false)

/**
 * A vault locked by a PIN, shown as a quiet journal stream + writing box matching the web's `LockedVault`:
 * starts with an empty stream (no padlock or "locked" banner so the space blends in); the PIN goes in the
 * usual composer dock as dots, whose `+` menu offers Fingerprint / Forgot PIN? / Use my PIN while recovering.
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun UnlockView(vault: Vault, modifier: Modifier = Modifier) {
    val model = LocalModel.current
    val context = LocalContext.current
    var step by remember(vault.id) { mutableStateOf(UnlockStep.Pin) }
    var value by remember(vault.id) { mutableStateOf("") }
    var recoveryKey by remember(vault.id) { mutableStateOf("") }
    var working by remember(vault.id) { mutableStateOf(false) }
    var nextId by remember(vault.id) { mutableStateOf(0) }
    var said by remember(vault.id) { mutableStateOf<List<UnlockSaid>>(emptyList()) }
    var menuOpen by remember(vault.id) { mutableStateOf(false) }
    var deviceOn by remember(vault.id) { mutableStateOf(DeviceUnlock.isOn(context, model.accountId, vault.id)) }
    val scroll = rememberScrollState()
    val isMember = vault.isEncrypted && vault.isMemberCopy
    val hasMenuOptions = step != UnlockStep.Pin || deviceOn || vault.isEncrypted
    val weakWarning = if (step == UnlockStep.NewPin && !isMember) VaultPin.foundWithin(value) else null

    fun append(vararg texts: String, alert: Boolean = false) {
        val added = texts.map { t -> UnlockSaid(++nextId, t, alert) }
        said = said + added
    }

    fun ask(next: UnlockStep, vararg texts: String, alert: Boolean = false) {
        step = next
        value = ""
        append(*texts, alert = alert)
    }

    fun useDevice() {
        val activity = context.fragmentActivity() ?: return
        if (working) return
        working = true
        model.scope.launch {
            val outcome = model.unlockWithDeviceDetailed(activity, vault)
            working = false
            if (outcome == DeviceUnlockOutcome.Failed) {
                deviceOn = DeviceUnlock.isOn(context, model.accountId, vault.id)
                append("Fingerprint didn't work. Use your PIN.", alert = true)
            }
        }
    }

    fun startForgot() {
        menuOpen = false
        recoveryKey = ""
        if (isMember) {
            ask(
                UnlockStep.NewPin,
                "Your PIN held your copy of its key. With a new one, you ask its owner again, and see nothing in it until they let you in once more.",
                "Type a new PIN below.",
            )
        } else {
            ask(UnlockStep.Key, "Type your recovery key below: the one shown when this space was encrypted.")
        }
    }

    fun submit() {
        val typed = if (step == UnlockStep.Key) value.trim() else value
        if (typed.isEmpty() || working) return
        if (step == UnlockStep.Key) {
            recoveryKey = typed
            ask(UnlockStep.NewPin, "Now type a new PIN for it below.")
            return
        }
        if (step == UnlockStep.NewPin && typed.length < VaultPin.MIN_LENGTH) {
            ask(UnlockStep.NewPin, "Use at least ${VaultPin.MIN_LENGTH} characters for the new PIN.", alert = true)
            return
        }
        working = true
        val currentStep = step
        val keySnapshot = recoveryKey
        model.scope.launch {
            try {
                when {
                    currentStep == UnlockStep.Pin -> {
                        val result = model.unlockWithPin(vault, typed)
                        value = ""
                        result.problem?.let { append(it, alert = true) }
                    }
                    isMember -> {
                        VaultEncryption(model).askForKey(vault, typed)
                        value = ""
                    }
                    else -> {
                        val ok = VaultEncryption(model).recover(vault, keySnapshot, typed)
                        if (!ok) ask(UnlockStep.Key, "That recovery key isn't right. Type it again below.", alert = true)
                    }
                }
            } catch (_: Exception) {
                ask(currentStep, "Couldn't set a new PIN. Try again.", alert = true)
            } finally {
                working = false
            }
        }
    }

    val typing = WindowInsets.isImeVisible
    LaunchedEffect(vault.id) { if (deviceOn) useDevice() }
    LaunchedEffect(said.size, weakWarning, typing) {
        if (said.isNotEmpty() || weakWarning != null) scroll.animateScrollTo(scroll.maxValue)
    }

    val lockedDisplay = vault.resolveLockedDisplay(true)
    val disguised = vault.hidden || lockedDisplay.style == "disguise"
    Column(modifier.fillMaxWidth().imePadding()) {
        if (!disguised && said.isEmpty() && weakWarning == null) {
            Column(
                Modifier
                    .weight(1f)
                    .fillMaxWidth()
                    .verticalScroll(rememberScrollState())
                    .padding(horizontal = 24.dp, vertical = 12.dp),
                verticalArrangement = Arrangement.Center,
                horizontalAlignment = Alignment.CenterHorizontally,
            ) {
                Column(
                    Modifier.widthIn(max = 360.dp),
                    horizontalAlignment = Alignment.CenterHorizontally,
                    verticalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    Box(
                        Modifier
                            .size(56.dp)
                            .clip(CircleShape)
                            .background(Theme.sunken)
                            .border(1.dp, Theme.line, CircleShape),
                        contentAlignment = Alignment.Center,
                    ) {
                        Icon(Icons.Outlined.Lock, null, Modifier.size(26.dp), tint = Theme.accent)
                    }
                    Text(
                        lockedDisplay.name,
                        fontFamily = Theme.titleFont,
                        fontWeight = FontWeight.SemiBold,
                        fontSize = 20.sp,
                        color = Theme.text,
                        textAlign = TextAlign.Center,
                    )
                    Text(
                        if (vault.isEncrypted) "End-to-end encrypted" else "PIN protected",
                        fontSize = 13.sp,
                        color = Theme.muted,
                        textAlign = TextAlign.Center,
                    )
                    if (deviceOn && step == UnlockStep.Pin) {
                        OutlinedButton(onClick = { useDevice() }, modifier = Modifier.padding(top = 4.dp)) {
                            Icon(Icons.Outlined.Fingerprint, null, Modifier.size(18.dp))
                            Spacer(Modifier.width(8.dp))
                            Text("Use fingerprint")
                        }
                    }
                }
            }
        } else {
            Column(
                Modifier.weight(1f).fillMaxWidth().verticalScroll(scroll).padding(horizontal = 16.dp, vertical = 14.dp),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                for (item in said) {
                    UnlockBubble(item.text, alert = item.alert)
                }
                if (weakWarning != null) {
                    UnlockBubble("Anyone with a copy of the server’s data could find a PIN like this in $weakWarning, by trying them all. A longer one, or a few words, keeps the space safe for years.")
                }
            }
        }

        HorizontalDivider(color = Theme.line)

        Box(
            Modifier
                .fillMaxWidth()
                .background(Theme.bg)
                .padding(horizontal = 12.dp, vertical = 8.dp),
            contentAlignment = Alignment.Center,
        ) {
            Row(
                Modifier
                    .widthIn(max = 560.dp)
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(24.dp))
                    .background(Theme.surface)
                    .border(1.dp, MaterialTheme.colorScheme.outline, RoundedCornerShape(24.dp))
                    .padding(horizontal = 6.dp, vertical = 4.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Box {
                    IconButton(
                        onClick = { if (hasMenuOptions) menuOpen = true },
                        modifier = Modifier.size(36.dp),
                    ) {
                        val leadingIcon = when {
                            disguised -> Icons.Outlined.Add
                            step == UnlockStep.Key -> Icons.Outlined.Key
                            else -> Icons.Outlined.Lock
                        }
                        Icon(leadingIcon, "More options", Modifier.size(20.dp), tint = Theme.muted)
                    }
                    DropdownMenu(expanded = menuOpen, onDismissRequest = { menuOpen = false }) {
                        if (step == UnlockStep.Pin) {
                            if (deviceOn) {
                                DropdownMenuItem(
                                    text = { Text("Use fingerprint") },
                                    leadingIcon = { Icon(Icons.Outlined.Fingerprint, null, Modifier.size(18.dp)) },
                                    onClick = { menuOpen = false; useDevice() },
                                )
                            }
                            if (vault.isEncrypted) {
                                DropdownMenuItem(
                                    text = { Text("Forgot PIN?") },
                                    leadingIcon = { Icon(Icons.Outlined.Key, null, Modifier.size(18.dp)) },
                                    onClick = ::startForgot,
                                )
                            }
                        } else {
                            DropdownMenuItem(
                                text = { Text("Use my PIN") },
                                leadingIcon = { Icon(Icons.Outlined.Lock, null, Modifier.size(18.dp)) },
                                onClick = {
                                    menuOpen = false
                                    recoveryKey = ""
                                    ask(UnlockStep.Pin, "Type its PIN below to open it.")
                                },
                            )
                        }
                    }
                }

                val isKey = step == UnlockStep.Key
                val placeholder = when (step) {
                    UnlockStep.Pin -> "PIN"
                    UnlockStep.Key -> "Recovery key"
                    UnlockStep.NewPin -> "New PIN"
                }
                BasicTextField(
                    value = value,
                    onValueChange = { value = it },
                    singleLine = true,
                    textStyle = androidx.compose.ui.text.TextStyle(color = Theme.text, fontSize = 15.sp),
                    cursorBrush = androidx.compose.ui.graphics.SolidColor(Theme.accent),
                    visualTransformation = if (isKey) VisualTransformation.None else PasswordVisualTransformation(),
                    keyboardOptions = KeyboardOptions(
                        keyboardType = if (isKey) KeyboardType.Ascii else KeyboardType.Password,
                        imeAction = if (isKey) ImeAction.Next else ImeAction.Done,
                        autoCorrectEnabled = false,
                    ),
                    keyboardActions = KeyboardActions(
                        onNext = { submit() },
                        onDone = { submit() },
                    ),
                    modifier = Modifier.weight(1f).padding(horizontal = 6.dp, vertical = 8.dp),
                    decorationBox = { inner ->
                        Box(contentAlignment = Alignment.CenterStart) {
                            if (value.isEmpty()) Text(placeholder, color = Theme.muted, fontSize = 15.sp)
                            inner()
                        }
                    },
                )

                if (value.isNotEmpty() || working) {
                    IconButton(onClick = ::submit, enabled = !working && value.isNotEmpty(), modifier = Modifier.size(36.dp)) {
                        if (working) {
                            CircularProgressIndicator(Modifier.size(18.dp), strokeWidth = 2.dp, color = Theme.accent)
                        } else {
                            Icon(
                                Icons.AutoMirrored.Outlined.Send,
                                if (isKey) "Next" else "Unlock",
                                Modifier.size(20.dp),
                                tint = Theme.accent,
                            )
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun UnlockBubble(text: String, alert: Boolean = false) {
    Box(
        Modifier
            .widthIn(max = 560.dp)
            .clip(RoundedCornerShape(14.dp))
            .background(Theme.surface)
            .padding(horizontal = 14.dp, vertical = 10.dp),
    ) {
        Text(text, color = if (alert) Theme.alert else Theme.text, fontSize = 15.sp)
    }
}

/** The recovery key of a vault just encrypted, shown once. */
@Composable
private fun RecoveryKeySheet(key: String, dismiss: () -> Unit) {
    val context = LocalContext.current
    Dialog(onDismissRequest = {}, properties = DialogProperties(dismissOnBackPress = false, dismissOnClickOutside = false)) {
        Column(Modifier.clip(RoundedCornerShape(20.dp)).background(Theme.bg).padding(24.dp), horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(14.dp)) {
            Icon(Icons.Outlined.Key, null, Modifier.size(36.dp), tint = Theme.accent)
            Text("Save this recovery key", fontSize = 22.sp, fontWeight = FontWeight.Bold, color = Theme.text)
            Text("It's the only way into this space if the PIN is forgotten. It isn't stored anywhere, and won't be shown again.", color = Theme.muted, textAlign = TextAlign.Center)
            androidx.compose.foundation.text.selection.SelectionContainer {
                // Four groups to a line, so a group never breaks.
                val groups = key.split("-")
                val shown = if (groups.size > 4) groups.take(4).joinToString("-") + "-\n" + groups.drop(4).joinToString("-") else key
                Text(shown, Modifier.clip(RoundedCornerShape(10.dp)).background(Theme.sunken).padding(14.dp), fontFamily = Theme.mono, fontSize = 18.sp, color = Theme.text, textAlign = TextAlign.Center)
            }
            Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                TextButton(onClick = { copyToClipboard(context, key, "Recovery key") }) { Text("Copy") }
                Button(onClick = dismiss) { Text("I saved it") }
            }
        }
    }
}

/** What the list says of a vault, as the web's: how many cards, or that it's locked or needs a PIN, whether it's encrypted, and who's waiting to be let in. */
private fun vaultState(model: AppModel, v: Vault, count: Int = model.index.live.count { it.vaultId == v.id }): String {
    val first = when {
        v.isWithheld -> if (v.isEncrypted && v.isMemberCopy) "Waiting to be let in" else "Needs your PIN"
        v.id in model.lockedVaults -> "Locked"
        count == 1 -> "1 card"
        else -> "${formatCount(count)} cards"
    }
    val parts = mutableListOf(first)
    if (v.isEncrypted) parts.add("Encrypted")
    v.waiting?.takeIf { it > 0 }?.let { parts.add("$it waiting to be let in") }
    return parts.joinToString(" · ")
}

fun describe(vault: Vault): String {
    val parts = mutableListOf(if (vault.isOwner) "Yours" else "Shared with you as ${if (vault.role == "viewer") "a viewer" else "an editor"}")
    vault.members?.takeIf { it > 1 }?.let { parts.add("$it people") }
    if (vault.isEncrypted) parts.add("end-to-end encrypted") else if (vault.isPrivate) parts.add("locked by a PIN")
    if (vault.hidden) parts.add("hidden")
    if (vault.isWithheld) parts.add(if (vault.isEncrypted) "waiting to be let in" else "set a PIN to see it")
    vault.waiting?.takeIf { it > 0 }?.let { parts.add("$it waiting to be let in") }
    return parts.joinToString(" · ")
}

/** What a page of Spaces and folders has open over it. */
private sealed class VaultsRoute {
    data class Space(val id: String) : VaultsRoute()
    data object NewSpace : VaultsRoute()
    data object Hidden : VaultsRoute()
    data class Folder(val id: String?) : VaultsRoute()
}

private enum class VaultsTab(val label: String) { Spaces("Spaces"), Folders("Folders") }

/**
 * Spaces and folders, segmented directly into Spaces | Folders so opening it lands straight on the spaces list with
 * one tap to switch to folder tabs.
 */
@Composable
fun VaultsPage(openDrawer: (() -> Unit)?) {
    val model = LocalModel.current
    var tab by remember { mutableStateOf(VaultsTab.Spaces) }
    // Kept here (above the route early-return) so the spaces search survives opening a space and coming back.
    var query by remember { mutableStateOf("") }
    var route by remember { mutableStateOf<VaultsRoute?>(null) }
    route?.let { r ->
        val close = { route = null }
        if (r !is VaultsRoute.NewSpace) BackHandler(onBack = close)
        when (r) {
            is VaultsRoute.Space -> VaultDetail(r.id, back = close)
            VaultsRoute.Hidden -> HiddenSpacePage(close)
            VaultsRoute.NewSpace -> NewSpacePage(
                back = close,
                onCreatedVault = { vaultId ->
                    close()
                    val created = model.vault(vaultId)
                    model.page = if (created != null) {
                        Page.forSpace(created, vaultId in model.lockedVaults)
                    } else {
                        Page.Journal(StreamFilter(vaultId = vaultId))
                    }
                },
            )
            is VaultsRoute.Folder -> FolderPage(r.id, close)
        }
        return
    }
    Column(Modifier.fillMaxSize().background(Theme.bg)) {
        TopBar("Spaces and folders", openDrawer, filters = false, eye = false)
        Box(Modifier.fillMaxWidth(), contentAlignment = Alignment.Center) {
            Row(
                Modifier
                    .widthIn(max = 680.dp)
                    .fillMaxWidth()
                    .padding(horizontal = 16.dp, vertical = 10.dp)
                    .background(Theme.sunken, RoundedCornerShape(10.dp))
                    .border(1.dp, Theme.line, RoundedCornerShape(10.dp))
                    .padding(3.dp)
                    .selectableGroup(),
                horizontalArrangement = Arrangement.spacedBy(2.dp),
            ) {
                for (t in VaultsTab.entries) {
                    val selected = tab == t
                    Box(
                        Modifier
                            .weight(1f)
                            .clip(RoundedCornerShape(8.dp))
                            .background(if (selected) Theme.surface else Color.Transparent)
                            .selectable(selected = selected, role = Role.Tab, onClick = { tab = t })
                            .padding(vertical = 8.dp),
                        contentAlignment = Alignment.Center,
                    ) {
                        Text(
                            t.label,
                            fontSize = 14.sp,
                            fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Normal,
                            color = if (selected) Theme.text else Theme.muted,
                        )
                    }
                }
            }
        }
        FormScrollColumn {
            if (tab == VaultsTab.Spaces) {
                SpacesTabContent(query, onQuery = { query = it }, onOpen = { route = it })
            } else {
                FoldersTabContent(onOpenFolder = { route = VaultsRoute.Folder(it) })
            }
        }
    }
}

@Composable
private fun SpacesTabContent(query: String, onQuery: (String) -> Unit, onOpen: (VaultsRoute) -> Unit) {
    val model = LocalModel.current
    val words = query.trim().lowercase()
    val counts = remember(model.index) { model.index.live.groupingBy { it.vaultId }.eachCount() }
    // Search matches what the row shows: a locked space's discreet display name, never its real one.
    val shown = remember(model.vaults, model.openVaults, model.lockedVaults, words) {
        model.shownVaults.filter { v -> words.isEmpty() || v.resolveLockedDisplay(v.id in model.lockedVaults).name.lowercase().contains(words) }
    }
    ListSearch(query, onQuery)
    FormSection(footer = "A space decides who can see a note. Use tags for topics.") {
        if (words.isEmpty()) {
            OpenRow("New space", Icons.Outlined.Add, accent = true) { onOpen(VaultsRoute.NewSpace) }
            FormDivider()
            OpenRow("Join via invite link", Icons.Outlined.Link) { model.pendingJoinToken = "" }
        }
        shown.forEachIndexed { i, v ->
            if (i > 0 || words.isEmpty()) FormDivider()
            val locked = v.id in model.lockedVaults
            val display = v.resolveLockedDisplay(locked)
            val rowIcon = if (locked && display.showLockIcon) Icons.Outlined.Lock else if (!locked && v.isPrivate) Icons.Outlined.Lock else Icons.Outlined.Description
            val detail = if (locked) display.preview?.takeIf { it.isNotBlank() } else vaultState(model, v, counts[v.id] ?: 0)
            OpenRow(display.name, rowIcon, detail, strong = true) { onOpen(VaultsRoute.Space(v.id)) }
        }
        if (words.isNotEmpty() && shown.isEmpty()) FormText("No space is called that.")
        if (words.isEmpty() && (model.isFeatureEnabled(dev.notesapp.core.FeatureFlags.PRIVATE_SPACES) || model.vaults.any { it.hidden })) {
            FormDivider()
            OpenRow("Open a hidden space", Icons.Outlined.Lock, quiet = true) { onOpen(VaultsRoute.Hidden) }
        }
    }
}

@Composable
private fun FoldersTabContent(onOpenFolder: (String?) -> Unit) {
    val model = LocalModel.current
    val folders = model.chatFolders
    fun moveFolder(from: Int, to: Int) {
        if (from !in folders.indices || to !in folders.indices) return
        val next = folders.toMutableList()
        next.add(to, next.removeAt(from))
        model.saveChatFolders(next)
    }
    FormSection(footer = "Group spaces into folder tabs shown above your spaces list. Synced across devices.") {
        OpenRow("New folder", Icons.Outlined.Add, accent = true) { onOpenFolder(null) }
        folders.forEachIndexed { i, f ->
            FormDivider()
            Row(verticalAlignment = Alignment.CenterVertically) {
                Box(Modifier.weight(1f)) {
                    OpenRow(f.name, Icons.Outlined.Folder, "${f.vaultIds.size} ${if (f.vaultIds.size == 1) "space" else "spaces"}", arrow = false) { onOpenFolder(f.id) }
                }
                IconButton(onClick = { moveFolder(i, i - 1) }, enabled = i > 0) { Icon(Icons.Outlined.KeyboardArrowUp, "Move ${f.name} up", tint = if (i > 0) Theme.accent else Theme.line) }
                IconButton(onClick = { moveFolder(i, i + 1) }, enabled = i < folders.size - 1) { Icon(Icons.Outlined.KeyboardArrowDown, "Move ${f.name} down", tint = if (i < folders.size - 1) Theme.accent else Theme.line) }
            }
        }
    }
}

/** A search field at the top of a long list, as the web's. */
@Composable
private fun ListSearch(query: String, set: (String) -> Unit) {
    FormSection { FormField(query, set, "Search spaces") }
}

/** A row that opens a page: its icon, its name with a line under it, and the arrow on the right. */
@Composable
fun OpenRow(
    title: String, icon: ImageVector, detail: String? = null, accent: Boolean = false, quiet: Boolean = false, danger: Boolean = false,
    /** A name as heavy without a line under it, for a list where only some have one (a locked space says nothing more). */
    strong: Boolean = false,
    arrow: Boolean = true, new: Boolean = false, open: () -> Unit,
) {
    val iconTint = when {
        danger -> Theme.alert
        accent -> Theme.accent
        else -> Theme.muted
    }
    val titleColor = when {
        danger -> Theme.alert
        accent -> Theme.accent
        quiet -> Theme.muted
        else -> Theme.text
    }
    Row(
        Modifier.fillMaxWidth().clickable(onClick = open).padding(horizontal = 16.dp, vertical = 10.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Icon(icon, null, Modifier.size(20.dp), tint = iconTint)
        Column(Modifier.weight(1f)) {
            Text(title, color = titleColor, fontSize = 16.sp, fontWeight = if (detail != null || strong) FontWeight.SemiBold else FontWeight.Normal)
            if (detail != null) Text(detail, color = Theme.muted, fontSize = 13.sp)
        }
        if (new) NewDot()
        if (arrow) Icon(Icons.Outlined.ChevronRight, null, tint = Theme.muted)
    }
}

/**
 * The time now, for countdowns of timed AI sessions ending at `untils`: read again each second while one is active,
 * once more when the last one stops ending, and never after ([nextAiSessionTick]).
 */
@Composable
fun rememberAiSessionNow(untils: List<Long>): Long {
    var now by remember(untils) { mutableLongStateOf(System.currentTimeMillis()) }
    LaunchedEffect(untils) {
        while (true) {
            delay(nextAiSessionTick(untils, System.currentTimeMillis()) ?: break)
            now = System.currentTimeMillis()
        }
    }
    return now
}

/** A titled list of what a choice keeps or loses, one `bullet` line each. */
@Composable
fun LossList(title: String, lines: List<String>, modifier: Modifier = Modifier, bullet: String = "✕", titleColor: Color = Theme.alert) {
    Column(modifier, verticalArrangement = Arrangement.spacedBy(2.dp)) {
        Text(title, fontSize = 12.sp, fontWeight = FontWeight.SemiBold, color = titleColor)
        for (line in lines) Text("$bullet $line", fontSize = 12.sp, color = Theme.muted)
    }
}

/** The privacy levels to pick from, the picked one showing what it keeps and what you'll lose. */
@Composable
fun PrivacyTierPicker(
    selected: PrivacyTier,
    onSelect: (PrivacyTier) -> Unit,
    tiers: List<PrivacyTier> = PrivacyTier.entries,
    modifier: Modifier = Modifier,
) {
    Column(
        modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 10.dp).selectableGroup(),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        for (tier in tiers) {
            val picked = tier == selected
            Column(
                Modifier
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(12.dp))
                    .background(if (picked) Theme.sunken else Theme.surface)
                    .border(
                        width = if (picked) 1.5.dp else 1.dp,
                        color = if (picked) Theme.accent else Theme.line,
                        shape = RoundedCornerShape(12.dp),
                    )
                    .selectable(selected = picked, role = Role.RadioButton, onClick = { onSelect(tier) })
                    .padding(12.dp),
                verticalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                Row(
                    Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Box(
                        Modifier
                            .size(16.dp)
                            .clip(CircleShape)
                            .border(if (picked) 5.dp else 1.5.dp, if (picked) Theme.accent else Theme.muted, CircleShape),
                    )
                    Text(tier.label, fontSize = 15.sp, fontWeight = FontWeight.SemiBold, color = Theme.text)
                }
                Text(tier.tagline, fontSize = 13.sp, color = Theme.muted)
                if (picked && tier.keeps.isNotEmpty()) {
                    LossList("What you keep", tier.keeps, Modifier.padding(top = 2.dp), bullet = "✓", titleColor = Theme.text)
                }
                if (picked && tier.loses.isNotEmpty()) {
                    LossList("What you'll lose", tier.loses, Modifier.padding(top = 2.dp))
                }
            }
        }
    }
}

/** How a timed AI session's time reads: the countdown while active, "Ending…" once its time is up. */
private fun AiSession.timeWords() = if (ending) "Ending…" else "${formatAiCountdown(remainingMs)} left"

/** Countdown pill in a space's top bar while its owner's timed AI session runs, with a menu to add time or revoke. */
@Composable
fun AiSessionBadge(vault: Vault) {
    val model = LocalModel.current
    val now = rememberAiSessionNow(listOfNotNull(vault.ai_access_until))
    val session = vault.aiSession(now) ?: return
    var menuOpen by remember(vault.id) { mutableStateOf(false) }
    var busy by remember(vault.id) { mutableStateOf(false) }
    fun change(access: String?, minutes: Int = 5) {
        menuOpen = false
        busy = true
        model.scope.launch { model.setAiSession(vault.id, access, minutes, extend = access != null); busy = false }
    }
    Box {
        Row(
            Modifier
                .clip(RoundedCornerShape(50))
                .background(Theme.accent.copy(alpha = 0.14f))
                .border(1.dp, Theme.accent.copy(alpha = 0.35f), RoundedCornerShape(50))
                .clickable(enabled = !busy) { menuOpen = true }
                .padding(horizontal = 8.dp, vertical = 4.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            Icon(Icons.Outlined.Schedule, "Temporary AI session", Modifier.size(14.dp), tint = Theme.accent)
            Text(
                if (session.ending) "AI ending…" else "AI ${formatAiCountdown(session.remainingMs)}",
                fontSize = 12.sp,
                fontWeight = FontWeight.SemiBold,
                color = Theme.accent,
            )
        }
        DropdownMenu(expanded = menuOpen, onDismissRequest = { menuOpen = false }) {
            DropdownMenuItem(
                text = { Text("Temporary AI access (${AI_ACCESS_LABELS[session.access]}) · ${session.timeWords()}", color = Theme.muted, fontSize = 12.sp) },
                enabled = false,
                onClick = {},
            )
            if (!session.ending) {
                for (mins in AI_SESSION_EXTENSIONS) {
                    DropdownMenuItem(text = { Text("+$mins min") }, onClick = { change(session.access, mins) })
                }
            }
            DropdownMenuItem(text = { Text("Revoke now", color = Theme.alert) }, onClick = { change(null) })
        }
    }
}

@Composable
private fun AiSessionActionPill(
    label: String,
    enabled: Boolean,
    tint: Color = Theme.accent,
    modifier: Modifier = Modifier,
    onClick: () -> Unit,
) {
    Text(
        label,
        modifier
            // The pill is drawn compact, but it still needs a full 48dp tap target and to read as a button to TalkBack.
            .minimumInteractiveComponentSize()
            .clip(RoundedCornerShape(999.dp))
            .background(Theme.sunken)
            .border(1.dp, Theme.line, RoundedCornerShape(999.dp))
            .clickable(enabled = enabled, role = Role.Button, onClick = onClick)
            .padding(horizontal = 11.dp, vertical = 5.dp),
        fontSize = 12.5.sp,
        fontWeight = FontWeight.Medium,
        color = if (enabled) tint else Theme.muted,
    )
}

/**
 * Space settings: start a timed AI session where it adds access, or add time to or revoke the running one (shown
 * whatever the space's own AI access).
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun AiTemporarySessionControls(vault: Vault) {
    val model = LocalModel.current
    val now = rememberAiSessionNow(listOfNotNull(vault.ai_access_until))
    val session = vault.aiSession(now)
    if (session == null && !vault.canOpenTempAi) return
    val choices = vault.tempAiChoices
    var chosen by remember(vault.id) { mutableStateOf("write") }
    val access = if (chosen in choices) chosen else choices.first()
    var busy by remember(vault.id) { mutableStateOf(false) }
    fun change(access: String?, minutes: Int = 5, extend: Boolean = false) {
        busy = true
        model.scope.launch { model.setAiSession(vault.id, access, minutes, extend); busy = false }
    }

    FormDivider()
    Column(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 10.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            Text("Temporary AI access", Modifier.weight(1f), fontSize = 14.sp, fontWeight = FontWeight.SemiBold, color = Theme.text)
            if (session == null && choices.size == 1) {
                Text(AI_ACCESS_LABELS[access] ?: access, fontSize = 12.sp, color = Theme.muted)
            }
        }
        if (session != null) {
            Text(
                "Active: ${AI_ACCESS_LABELS[session.access]} · ${session.timeWords()}. Turns off automatically.",
                fontSize = 12.5.sp,
                color = Theme.accent,
            )
            FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                if (!session.ending) {
                    for (mins in AI_SESSION_EXTENSIONS) {
                        AiSessionActionPill("+$mins min", enabled = !busy) { change(session.access, mins, extend = true) }
                    }
                }
                AiSessionActionPill("Revoke now", enabled = !busy, tint = Theme.alert) { change(null) }
            }
        } else {
            Text(
                "Temporarily open this space to AI without changing its permanent setting.",
                fontSize = 12.5.sp,
                color = Theme.muted,
            )
            if (choices.size > 1) {
                FlowRow(
                    Modifier.selectableGroup(),
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                    verticalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    for (k in choices) {
                        val picked = access == k
                        Box(
                            Modifier
                                .clip(RoundedCornerShape(999.dp))
                                .background(if (picked) Theme.accentSoft else Theme.sunken)
                                .border(1.dp, if (picked) Theme.accent else Theme.line, RoundedCornerShape(999.dp))
                                .selectable(selected = picked, enabled = !busy, role = Role.RadioButton) { chosen = k }
                                .padding(horizontal = 10.dp, vertical = 4.dp),
                        ) {
                            Text(
                                AI_ACCESS_LABELS[k] ?: k,
                                fontSize = 12.5.sp,
                                fontWeight = if (picked) FontWeight.SemiBold else FontWeight.Normal,
                                color = if (picked) Theme.accent else Theme.text,
                            )
                        }
                    }
                }
            }
            FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                AI_SESSION_DURATIONS.forEachIndexed { idx, mins ->
                    AiSessionActionPill(if (idx == 0) "Allow $mins min" else "$mins min", enabled = !busy) { change(access, mins) }
                }
            }
        }
    }
}

/** One time only, in an owned Screen-Locked space's settings: says its cloud features now stay on (`privacyTiersNoteSeen`). */
@Composable
private fun PrivacyTiersNote() {
    if (Settings.privacyTiersNoteSeen) return
    Column(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 8.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
        Text(
            "Cloud translation and Photo search now stay on in Screen-Locked spaces. You can turn them off below.",
            fontSize = 13.sp,
            color = Theme.text,
        )
        TextButton(onClick = { Settings.privacyTiersNoteSeenNow() }) { Text("Got it") }
    }
}

private enum class NewSpaceKind(val label: String) {
    Normal("Normal space"),
    Feed("From a feed source"),
}

private data class CreatedFeedBridge(
    val vaultId: String,
    val spaceName: String,
    val presetId: String,
    val token: String,
    val pushUrl: String,
)

/** A new space: either a normal space (with optional PIN/E2EE) or created directly from a feed source. */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun NewSpacePage(back: () -> Unit, onCreatedVault: ((String) -> Unit)? = null) {
    val model = LocalModel.current
    val context = LocalContext.current
    var kind by remember { mutableStateOf(NewSpaceKind.Normal) }

    // Normal space state
    var name by remember { mutableStateOf("") }
    var tier by remember { mutableStateOf(PrivacyTier.Standard) }
    var pin by remember { mutableStateOf("") }
    var recovery by remember { mutableStateOf<Pair<String, String>?>(null) }

    // Feed space state
    var presetId by remember { mutableStateOf("ptt") }
    var feedSpaceName by remember { mutableStateOf(PttFeeds.suggestFeedSpaceName("ptt")) }
    var feedNameTouched by remember { mutableStateOf(false) }
    var pttBoard by remember { mutableStateOf("") }
    var pttMinPush by remember { mutableStateOf(0) }
    var pttSkipAnn by remember { mutableStateOf(true) }
    var pttTags by remember { mutableStateOf<List<String>>(emptyList()) }
    var pttKeywords by remember { mutableStateOf("") }
    var feedUrl by remember { mutableStateOf("") }
    var subreddit by remember { mutableStateOf("") }
    var createdBridge by remember { mutableStateOf<CreatedFeedBridge?>(null) }

    var working by remember { mutableStateOf(false) }
    var message by remember { mutableStateOf<String?>(null) }
    val needsPin = tier != PrivacyTier.Standard
    val encrypt = tier == PrivacyTier.Encrypted
    val preset = PttFeeds.FEED_SOURCE_CATALOG.firstOrNull { it.id == presetId } ?: PttFeeds.FEED_SOURCE_CATALOG.first()

    fun updateSuggestedName(nextPreset: String, board: String = pttBoard, url: String = feedUrl, sub: String = subreddit, force: Boolean = false) {
        if (feedNameTouched && !force) return
        feedSpaceName = PttFeeds.suggestFeedSpaceName(nextPreset, pttBoard = board, url = url, subreddit = sub)
    }

    fun copyToClipboard(label: String, text: String) {
        val cm = context.getSystemService(android.content.ClipboardManager::class.java)
        cm?.setPrimaryClip(android.content.ClipData.newPlainText(label, text))
        model.say("$label copied")
    }

    fun createNormal() {
        if (working) return
        val trimmedName = name.trim()
        val newPin = if (needsPin) pin else ""
        if (trimmedName.isEmpty() || (needsPin && newPin.length < VaultPin.MIN_LENGTH)) return
        working = true
        message = null
        model.scope.launch {
            try {
                val made = if (encrypt) withContext(Dispatchers.Default) { VaultKeys.create(newPin) } else null
                val hashed = if (!needsPin || made != null) null else hashPin(newPin)
                val changes = VaultChanges(name = trimmedName, pin = hashed, encryption = made?.encryption)
                val vault = model.repo.createVaultLocal(model.accountId, changes)
                model.trackEvent("space_created")
                if (made != null) {
                    model.trackEvent("space_encrypted")
                    model.repo.keyring.set(vault.id, made.key)
                }
                model.refresh()
                if (needsPin) model.openVault(vault.id)
                model.sync?.schedule(model.scope, 0)
                model.say("Made $trimmedName")
                if (made != null) recovery = made.recoveryKey to vault.id
                else if (onCreatedVault != null) onCreatedVault(vault.id)
                else back()
            } catch (_: Exception) {
                message = "That space couldn't be created."
            }
            working = false
        }
    }

    fun createFromFeed() {
        if (working) return
        message = null
        val customName = feedSpaceName.trim().take(80)
        var resolvedBoard: String? = null
        var resolvedUrl: String? = null
        var resolvedSub: String? = null
        when (preset.mode) {
            "ptt" -> {
                resolvedBoard = PttFeeds.normalizeBoardName(pttBoard)
                if (resolvedBoard == null) {
                    message = "Pick a PTT board above or enter a valid board name (e.g. Gossiping, Stock, Soft_Job)."
                    return
                }
            }
            "reddit" -> {
                resolvedSub = PttFeeds.normalizeRedditSubreddit(subreddit)
                if (resolvedSub == null) {
                    message = "Enter a valid subreddit name (e.g. LocalLLaMA or r/programming)."
                    return
                }
                resolvedUrl = "https://www.reddit.com/r/$resolvedSub/.rss"
            }
            "rss" -> {
                val trimmed = feedUrl.trim()
                if (trimmed.isEmpty()) {
                    message = if (preset.id == "youtube") {
                        "Paste a YouTube channel URL, @handle, or channel feed URL."
                    } else {
                        "Paste a website, RSS, Atom, JSON Feed, or RSSHub URL."
                    }
                    return
                }
                val normalized = PttFeeds.normalizeFeedUrl(trimmed, preset.id)
                if (normalized == null) {
                    message = if (preset.id == "youtube") {
                        "Enter a valid YouTube channel URL or @handle (e.g. @3blue1brown)."
                    } else {
                        "Enter a valid public http(s) URL."
                    }
                    return
                }
                resolvedUrl = normalized
            }
        }
        val finalName = customName.ifEmpty {
            PttFeeds.suggestFeedSpaceName(preset.id, pttBoard = resolvedBoard ?: "", url = resolvedUrl ?: "", subreddit = resolvedSub ?: "")
        }
        val chosenTags = pttTags
        val chosenKeywords = pttKeywords.split(',', '，', '\n').map { it.trim() }.filter { it.isNotEmpty() }.take(8)
        val chosenMinPush = pttMinPush
        val chosenSkipAnn = pttSkipAnn
        val chosenPreset = preset

        working = true
        val targetAccountId = model.accountId
        val targetApi = model.api
        model.scope.launch {
            var createdVaultId: String? = null
            try {
                val created = targetApi.createVault(
                    VaultChanges(
                        name = finalName,
                        chat = VaultChatSettings(feed = dev.notesapp.core.SpaceFeedSettings(enabled = true)),
                    ),
                )
                createdVaultId = created.id
                val feedRes = when (chosenPreset.mode) {
                    "ptt" -> targetApi.createPttBoardFeed(
                        vaultId = created.id,
                        pttBoard = resolvedBoard!!,
                        minPush = chosenMinPush,
                        skipAnnouncements = chosenSkipAnn,
                        titleTags = chosenTags,
                        keywords = chosenKeywords,
                    )
                    "reddit" -> targetApi.createRssFeed(
                        vaultId = created.id,
                        url = resolvedUrl!!,
                        platform = "reddit",
                        title = "r/$resolvedSub",
                    )
                    "rss" -> targetApi.createRssFeed(
                        vaultId = created.id,
                        url = resolvedUrl!!,
                        platform = if (chosenPreset.id == "youtube") "youtube" else null,
                    )
                    else -> targetApi.createPushBridge(
                        vaultId = created.id,
                        platform = chosenPreset.platform,
                        title = if (chosenPreset.id == "ptt-live") "PyPtt Real-Time Bridge" else "${chosenPreset.name} Push Bridge",
                    )
                }
                // Feed is attached — never delete the vault if local persist or sync blips transiently.
                createdVaultId = null
                if (model.accountId != targetAccountId) return@launch
                model.trackEvent("space_created")
                runCatching { model.repo.putVaults(listOf(created)) }
                runCatching { model.sync?.sync() }
                if (model.accountId != targetAccountId) return@launch
                model.refresh()

                val bridgeToken = feedRes.token
                val bridgeUrl = feedRes.pushUrl
                if (chosenPreset.mode == "push" && !bridgeToken.isNullOrBlank() && !bridgeUrl.isNullOrBlank()) {
                    createdBridge = CreatedFeedBridge(
                        vaultId = created.id,
                        spaceName = created.name,
                        presetId = chosenPreset.id,
                        token = bridgeToken,
                        pushUrl = bridgeUrl,
                    )
                    model.say("Created ${created.name} — copy your bridge token")
                } else {
                    val count = feedRes.imported ?: 0
                    model.say(
                        feedRes.feed.lastError?.takeIf { it.isNotBlank() }?.let { "Created ${created.name}, first sync failed: $it" }
                            ?: if (count > 0) "Created ${created.name} · imported $count posts" else "Created ${created.name}",
                    )
                    if (onCreatedVault != null) onCreatedVault(created.id) else back()
                }
            } catch (e: kotlinx.coroutines.CancellationException) {
                throw e
            } catch (e: Exception) {
                createdVaultId?.let { vid -> runCatching { targetApi.deleteVault(vid, false) } }
                if (model.accountId == targetAccountId) {
                    message = PttFeeds.friendlyError(e, "That feed space couldn't be created.")
                }
            } finally {
                working = false
            }
        }
    }

    val handleBack: () -> Unit = {
        val bridge = createdBridge
        when {
            working -> Unit
            bridge != null -> if (onCreatedVault != null) onCreatedVault(bridge.vaultId) else back()
            else -> back()
        }
    }
    BackHandler(onBack = handleBack)

    Column(Modifier.fillMaxSize().background(Theme.bg)) {
        TopBar("New space", null, filters = false, eye = false, back = if (working) null else handleBack)
        FormScrollColumn {
            val bridge = createdBridge
            if (bridge != null) {
                FormSection("${bridge.spaceName} is ready") {
                    FormText("Save this bridge token now — it is only shown once.")
                    FormText("Token: ${bridge.token}")
                    FormButton("Copy token") { copyToClipboard("Token", bridge.token) }
                    FormText("Push URL: ${bridge.pushUrl}")
                    FormButton("Copy Push URL") { copyToClipboard("Push URL", bridge.pushUrl) }
                    FormButton("Open ${bridge.spaceName} →") {
                        if (onCreatedVault != null) onCreatedVault(bridge.vaultId) else back()
                    }
                }
            } else {
                Row(
                    Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 16.dp, vertical = 6.dp)
                        .background(Theme.sunken, RoundedCornerShape(10.dp))
                        .border(1.dp, Theme.line, RoundedCornerShape(10.dp))
                        .padding(3.dp)
                        .selectableGroup(),
                    horizontalArrangement = Arrangement.spacedBy(2.dp),
                ) {
                    for (k in NewSpaceKind.entries) {
                        val selected = kind == k
                        Box(
                            Modifier
                                .weight(1f)
                                .clip(RoundedCornerShape(8.dp))
                                .background(if (selected) Theme.surface else Color.Transparent)
                                .selectable(selected = selected, enabled = !working, role = Role.Tab) {
                                    kind = k
                                    message = null
                                }
                                .padding(vertical = 8.dp),
                            contentAlignment = Alignment.Center,
                        ) {
                            Text(
                                k.label,
                                fontSize = 13.5.sp,
                                fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Medium,
                                color = if (selected) Theme.text else Theme.muted,
                            )
                        }
                    }
                }

                if (kind == NewSpaceKind.Normal) {
                    FormSection {
                        FormField(name, { name = it }, "Space name")
                        if (model.isFeatureEnabled(dev.notesapp.core.FeatureFlags.PRIVATE_SPACES)) {
                            PrivacyTierPicker(selected = tier, onSelect = { tier = it; message = null })
                            if (needsPin) {
                                PinField(pin, { pin = it }, if (encrypt) "PIN (encrypts this space)" else "PIN (locks this space)")
                            }
                        }
                        FormButton(
                            if (working) "Making…" else "Create space",
                            enabled = name.isNotBlank() && (!needsPin || pin.length >= VaultPin.MIN_LENGTH) && !working,
                            onClick = ::createNormal,
                        )
                    }
                } else {
                    FormSection("Choose source") {
                        FlowRow(
                            modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 8.dp),
                            horizontalArrangement = Arrangement.spacedBy(6.dp),
                            verticalArrangement = Arrangement.spacedBy(6.dp),
                        ) {
                            for (src in PttFeeds.FEED_SOURCE_CATALOG) {
                                val active = src.id == presetId
                                Text(
                                    text = "${src.name} · ${src.badge}",
                                    fontSize = 12.sp,
                                    fontWeight = if (active) FontWeight.SemiBold else FontWeight.Normal,
                                    color = if (active) Theme.text else Theme.muted,
                                    modifier = Modifier
                                        .clip(RoundedCornerShape(999.dp))
                                        .background(if (active) Theme.accentSoft else Theme.sunken)
                                        .border(1.dp, if (active) Theme.accent else Theme.line, RoundedCornerShape(999.dp))
                                        .clickable(enabled = !working) {
                                            presetId = src.id
                                            message = null
                                            updateSuggestedName(src.id)
                                        }
                                        .padding(horizontal = 10.dp, vertical = 5.dp),
                                )
                            }
                        }
                        FormText(preset.subtitle)
                    }

                    FormSection(preset.name) {
                        when (preset.mode) {
                            "ptt" -> {
                                FlowRow(
                                    modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 6.dp),
                                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                                    verticalArrangement = Arrangement.spacedBy(6.dp),
                                ) {
                                    for (b in PttFeeds.BOARD_PRESETS) {
                                        val active = pttBoard.trim().equals(b.board, ignoreCase = true)
                                        Text(
                                            text = "${b.board} ${b.label}",
                                            fontSize = 12.sp,
                                            fontWeight = if (active) FontWeight.SemiBold else FontWeight.Normal,
                                            color = if (active) Theme.text else Theme.muted,
                                            modifier = Modifier
                                                .clip(RoundedCornerShape(999.dp))
                                                .background(if (active) Theme.accentSoft else Theme.sunken)
                                                .border(1.dp, if (active) Theme.accent else Theme.line, RoundedCornerShape(999.dp))
                                                .clickable(enabled = !working) {
                                                    pttBoard = b.board
                                                    message = null
                                                    updateSuggestedName("ptt", board = b.board)
                                                }
                                                .padding(horizontal = 9.dp, vertical = 4.dp),
                                        )
                                    }
                                }
                                FormField(
                                    value = pttBoard,
                                    set = {
                                        if (!working) {
                                            pttBoard = it.take(120)
                                            updateSuggestedName("ptt", board = pttBoard)
                                        }
                                    },
                                    placeholder = "PTT board name or URL (e.g. Gossiping, Stock)",
                                )
                                val minLabel = PttFeeds.MIN_PUSH_OPTIONS.firstOrNull { it.first == pttMinPush }?.second ?: "All posts"
                                ChoiceRow("Minimum push count", minLabel) { close ->
                                    for ((value, label) in PttFeeds.MIN_PUSH_OPTIONS) {
                                        MenuCheck(label, pttMinPush == value) {
                                            if (!working) pttMinPush = value
                                            close()
                                        }
                                    }
                                }
                                Row(
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .clickable(enabled = !working) { pttSkipAnn = !pttSkipAnn }
                                        .padding(horizontal = 12.dp, vertical = 4.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                ) {
                                    Checkbox(checked = pttSkipAnn, onCheckedChange = null, enabled = !working)
                                    Text("Skip pinned [公告] announcements", fontSize = 14.sp, color = Theme.text)
                                }
                                FlowRow(
                                    modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 4.dp),
                                    horizontalArrangement = Arrangement.spacedBy(5.dp),
                                    verticalArrangement = Arrangement.spacedBy(5.dp),
                                ) {
                                    for (tag in PttFeeds.COMMON_TAGS) {
                                        val active = pttTags.any { it.equals(tag, ignoreCase = true) }
                                        Text(
                                            text = "[$tag]",
                                            fontSize = 11.5.sp,
                                            fontWeight = if (active) FontWeight.SemiBold else FontWeight.Normal,
                                            color = if (active) Theme.text else Theme.muted,
                                            modifier = Modifier
                                                .clip(RoundedCornerShape(999.dp))
                                                .background(if (active) Theme.accentSoft else Theme.sunken)
                                                .border(1.dp, if (active) Theme.accent else Theme.line, RoundedCornerShape(999.dp))
                                                .clickable(enabled = !working) {
                                                    pttTags = if (active) pttTags.filterNot { it.equals(tag, ignoreCase = true) } else pttTags + tag
                                                }
                                                .padding(horizontal = 8.dp, vertical = 3.dp),
                                        )
                                    }
                                }
                                FormField(
                                    value = pttKeywords,
                                    set = { if (!working) pttKeywords = it.take(160) },
                                    placeholder = "Title keywords (optional, e.g. 台積電, 特價)",
                                )
                            }
                            "reddit" -> {
                                FormField(
                                    value = subreddit,
                                    set = {
                                        if (!working) {
                                            subreddit = it.take(120)
                                            updateSuggestedName("reddit", sub = subreddit)
                                        }
                                    },
                                    placeholder = "Subreddit (e.g. LocalLLaMA, r/programming)",
                                )
                            }
                            "rss" -> {
                                FormField(
                                    value = feedUrl,
                                    set = {
                                        if (!working) {
                                            feedUrl = it.take(500)
                                            updateSuggestedName(preset.id, url = feedUrl)
                                        }
                                    },
                                    placeholder = if (preset.id == "youtube") "YouTube channel or feed URL" else "Website, RSS, Atom, or RSSHub URL",
                                )
                            }
                            else -> {
                                FormText(
                                    if (preset.id == "ptt-live") "Creates a space and Push bridge token for bridges/ptt_bbs_bridge.py --watch."
                                    else "Creates a space and scoped Push bridge token for our browser extension or local bridge script.",
                                )
                            }
                        }
                        FormField(
                            value = feedSpaceName,
                            set = {
                                if (!working) {
                                    feedSpaceName = it.take(80)
                                    feedNameTouched = it.isNotBlank()
                                }
                            },
                            placeholder = "Space name",
                        )
                        FormButton(
                            label = when {
                                working && preset.mode == "push" -> "Creating space & token…"
                                working -> "Creating & syncing…"
                                preset.mode == "push" -> "Create space & get token"
                                else -> "Create space & sync"
                            },
                            enabled = !working,
                            onClick = ::createFromFeed,
                        )
                    }
                }
                message?.let { Text(it, Modifier.padding(horizontal = 20.dp), color = Theme.alert) }
            }
        }
    }
    recovery?.let { (key, vaultId) ->
        RecoveryKeySheet(key) {
            recovery = null
            if (onCreatedVault != null) onCreatedVault(vaultId) else back()
        }
    }
}

/** A hidden space, out of the app until its PIN (or recovery key) is typed here; back to the list once it's open. */
@Composable
fun HiddenSpacePage(back: () -> Unit) {
    val model = LocalModel.current
    var pin by remember { mutableStateOf("") }
    var recovering by remember { mutableStateOf(false) }
    var recoveryKey by remember { mutableStateOf("") }
    var newPin by remember { mutableStateOf("") }
    var busy by remember { mutableStateOf(false) }
    var message by remember { mutableStateOf<String?>(null) }
    val weakWarning = if (recovering) VaultPin.foundWithin(newPin) else null
    fun open() {
        if (busy || pin.isEmpty()) return
        val entered = pin
        pin = ""
        busy = true
        message = null
        model.scope.launch {
            try {
                message = model.unlockHidden(entered).problem
                if (message == null) back()
            } finally {
                busy = false
            }
        }
    }
    fun recover() {
        if (busy || recoveryKey.isBlank() || newPin.length < VaultPin.MIN_LENGTH) return
        val key = recoveryKey.trim()
        val nextPin = newPin
        busy = true
        message = null
        model.scope.launch {
            try {
                val ok = model.recoverHidden(key, nextPin)
                if (ok) {
                    model.say("Recovered hidden space with your new PIN")
                    back()
                } else {
                    message = "That recovery key didn't match a hidden encrypted space."
                }
            } catch (e: Exception) {
                message = vaultProblem(e)
            } finally {
                busy = false
            }
        }
    }
    Column(Modifier.fillMaxSize().background(Theme.bg)) {
        TopBar("Open a hidden space", null, filters = false, eye = false, back = back)
        FormScrollColumn {
            if (!recovering) {
                FormSection(footer = "A hidden space stays out of the app until its PIN is entered here.") {
                    PinField(pin, { pin = it }, onDone = ::open)
                    FormButton(if (busy) "Unlocking…" else "Unlock", enabled = !busy && pin.isNotEmpty(), onClick = ::open)
                    FormDivider()
                    FormButton("Forgot PIN? Use recovery key", enabled = !busy) {
                        recovering = true
                        message = null
                    }
                }
            } else {
                FormSection(footer = "Enter the recovery key you saved when encrypting the hidden space, and choose a new PIN.") {
                    FormField(recoveryKey, { recoveryKey = it }, "Recovery key")
                    PinField(newPin, { newPin = it }, "New PIN", onDone = ::recover)
                    if (weakWarning != null) Text(weakWarning, Modifier.padding(horizontal = 16.dp, vertical = 4.dp), color = Theme.alert, fontSize = 13.sp)
                    FormButton(
                        if (busy) "Recovering…" else "Recover and unlock",
                        enabled = !busy && recoveryKey.isNotBlank() && newPin.length >= VaultPin.MIN_LENGTH,
                        onClick = ::recover,
                    )
                    FormDivider()
                    FormButton("Use my PIN instead", enabled = !busy) {
                        recovering = false
                        recoveryKey = ""
                        newPin = ""
                        message = null
                    }
                }
            }
            message?.let { Text(it, Modifier.padding(horizontal = 20.dp), color = Theme.alert) }
        }
    }
}

/** A folder: its name and its spaces, and Delete; with no `id`, a new one. Synced across the account's devices. */
@Composable
private fun FolderPage(id: String?, back: () -> Unit) {
    val model = LocalModel.current
    val folder = id?.let { fid -> model.chatFolders.firstOrNull { it.id == fid } }
    var name by remember(id) { mutableStateOf(folder?.name ?: "") }
    var picked by remember(id) { mutableStateOf(folder?.vaultIds?.toSet() ?: emptySet()) }
    var query by remember { mutableStateOf("") }
    // Those in the folder as it was opened, first, so they're found among hundreds; a tick doesn't move a space.
    val inAtOpen = remember(id) { folder?.vaultIds?.toSet() ?: emptySet() }
    fun save() {
        val clean = name.trim().take(40)
        if (clean.isEmpty() || picked.isEmpty()) return
        val ids = picked.toList()
        if (folder != null) {
            model.saveChatFolders(model.chatFolders.map { if (it.id == folder.id) dev.notesapp.core.ChatFolder(it.id, clean, ids) else it })
            model.say("Updated “$clean”")
        } else {
            val fid = "f-${java.util.UUID.randomUUID().toString().take(8)}"
            model.saveChatFolders(model.chatFolders + dev.notesapp.core.ChatFolder(fid, clean, ids))
            model.say("Created folder “$clean”")
        }
        back()
    }
    Column(Modifier.fillMaxSize().background(Theme.bg)) {
        TopBar(folder?.name ?: "New folder", null, filters = false, eye = false, back = back)
        FormScrollColumn {
            FormSection { FormField(name, { name = it.take(40) }, "Folder name (e.g. Work, Family)…") }
            ListSearch(query) { query = it }
            FormSection("Spaces in it (${picked.size})") {
                val words = query.trim().lowercase()
                val locked = model.lockedVaults
                val spaces = model.shownVaults
                    .sortedByDescending { it.id in inAtOpen }
                    .filter { v ->
                        val label = v.resolveLockedDisplay(v.id in locked).name
                        words.isEmpty() || label.lowercase().contains(words)
                    }
                if (spaces.isEmpty()) FormText("No space is called that.")
                spaces.forEachIndexed { i, v ->
                    if (i > 0) FormDivider()
                    val isLocked = v.id in locked
                    val label = v.resolveLockedDisplay(isLocked).name
                    SwitchRow(label + if (!isLocked && (v.members ?: 1) > 1) " (${v.members} members)" else "", v.id in picked) { on -> picked = if (on) picked + v.id else picked - v.id }
                }
            }
            if (folder != null) {
                ShareFolderSection(folder)
            }
            FormSection {
                FormButton(if (folder != null) "Save" else "Add folder", enabled = name.isNotBlank() && picked.isNotEmpty(), onClick = ::save)
                if (folder != null) {
                    FormDivider()
                    FormButton("Delete folder", color = Theme.alert) {
                        model.saveChatFolders(model.chatFolders.filter { it.id != folder.id })
                        model.say("Deleted “${folder.name}”")
                        back()
                    }
                }
            }
        }
    }
}

/** Grouped sub-pages inside a space's Settings hub, matching Web's `vaults.tsx`. */
enum class SpaceSettingsSection(val title: String) {
    Feeds("Sources & sync"),
    Reader("Reader"),
    Algorithm("Feed algorithm"),
    General("General"),
    People("People & sharing"),
    Privacy("Privacy & AI"),
    Preferences("Just for you"),
}

@Composable
private fun SpaceSettingsHubRow(
    title: String,
    subtitle: String,
    onClick: () -> Unit,
) {
    Row(
        Modifier
            .fillMaxWidth()
            .clickable(onClick = onClick)
            .padding(horizontal = 16.dp, vertical = 12.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Text(title, fontSize = 15.5.sp, fontWeight = FontWeight.Medium, color = Theme.text)
            Text(subtitle, fontSize = 12.5.sp, color = Theme.muted, maxLines = 2, overflow = androidx.compose.ui.text.style.TextOverflow.Ellipsis)
        }
        Icon(Icons.Outlined.ChevronRight, null, Modifier.size(18.dp), tint = Theme.muted)
    }
}

/**
 * A vault's grouped Settings hub (matching Web's `vaults.tsx`):
 * - **Feeds** (when Feed Space or has feed cards): Sources & sync, Reader, Feed algorithm
 * - **Space**: General, People & sharing
 * - **Privacy & device**: Privacy & AI, Just for you
 */
@Composable
fun VaultDetail(
    id: String,
    fromSpace: Boolean = false,
    initialSection: SpaceSettingsSection? = null,
    back: () -> Unit,
) {
    val model = LocalModel.current
    val vault = model.vault(id)
    var section by remember(id, initialSection) { mutableStateOf(initialSection) }
    var name by remember(id) { mutableStateOf(vault?.name ?: "") }
    var roomDesc by remember(id, vault?.chat?.description) { mutableStateOf(vault?.chat?.description ?: "") }
    var pin by remember(id) { mutableStateOf("") }
    var currentPin by remember(id) { mutableStateOf("") }
    var newLockTier by remember(id) { mutableStateOf(PrivacyTier.Locked) }
    var editingName by remember(id) { mutableStateOf(false) }
    var editingDesc by remember(id) { mutableStateOf(false) }
    var editingPin by remember(id) { mutableStateOf(false) }
    var encryptingNow by remember(id) { mutableStateOf(false) }
    var busy by remember { mutableStateOf<String?>(null) }
    var recoveryKey by remember { mutableStateOf<String?>(null) }
    var confirmStop by remember { mutableStateOf(false) }
    var stopPin by remember(id) { mutableStateOf("") }
    var confirmRemove by remember { mutableStateOf(false) }
    var disguiseName by remember(id, vault?.locked_display) { mutableStateOf(vault?.locked_display?.name ?: "") }
    var disguiseIcon by remember(id, vault?.locked_display) { mutableStateOf(vault?.locked_display?.icon ?: "") }
    var disguisePreview by remember(id, vault?.locked_display) { mutableStateOf(vault?.locked_display?.preview ?: "") }
    val context = LocalContext.current
    var deviceOn by remember(id) { mutableStateOf(DeviceUnlock.isOn(context, model.accountId, id)) }
    val isLocked = vault != null && !vault.isWithheld && vault.id in model.lockedVaults
    LaunchedEffect(isLocked, vault?.hidden) {
        if (isLocked && vault?.hidden == true) back()
    }
    BackHandler(section != null) { section = null }
    val handleBack: () -> Unit = {
        if (section != null) section = null else back()
    }
    Column(Modifier.fillMaxSize().background(Theme.bg)) {
        val activeSection = section
        val barTitle = when {
            vault == null -> "Not found"
            isLocked -> vault.resolveLockedDisplay(true).name
            activeSection != null -> "${vault.name} · ${activeSection.title}"
            fromSpace -> "${vault.name} · Settings"
            else -> vault.name
        }
        TopBar(barTitle, null, filters = false, eye = false, back = handleBack) {
            if (fromSpace && !isLocked && activeSection == null) SpaceMenuButton(id, here = SpacePlace.Settings)
        }
        vault ?: return@Column
        if (isLocked) {
            if (!vault.hidden) UnlockView(vault, Modifier.weight(1f).navigationBarsPadding().imePadding())
            return@Column
        }
        val owner = vault.isOwner
        val admin = vault.isAdmin
        val isDefault = owner && (vault.isDefault(model.accountId) || vault.isReports(model.accountId))
        val hasLegacyFeedCards = remember(vault.id, model.cardsVersion) {
            model.index.live.any { it.vaultId == vault.id && it.feed != null }
        }
        val showFeedGroup = !vault.isWithheld && (vault.isFeedSpace || hasLegacyFeedCards)
        fun step(label: String, onSuccess: () -> Unit = {}, work: suspend () -> Unit) {
            busy = label
            model.scope.launch {
                try {
                    work()
                    onSuccess()
                } catch (e: Exception) {
                    model.say(vaultProblem(e))
                }
                busy = null
            }
        }
        fun change(changes: VaultChanges, done: String, onSuccess: () -> Unit = {}) =
            step("Saving…", onSuccess = onSuccess) { VaultEncryption(model).save(vault, changes); model.say(done) }
        fun setPin(onSuccess: () -> Unit = {}) {
            if (isDefault) return
            val next = pin
            pin = ""
            val crypt = VaultEncryption(model)
            when {
                vault.isEncrypted -> step("Changing the PIN…", onSuccess = onSuccess) { crypt.rewrap(vault, next); model.say("PIN changed") }
                !vault.isPrivate && owner && newLockTier == PrivacyTier.Encrypted && !vault.isFeedSpace -> step("Encrypting…", onSuccess = onSuccess) { recoveryKey = crypt.encrypt(vault, next) }
                else -> step("Saving…", onSuccess = onSuccess) {
                    crypt.save(vault, VaultChanges(pin = hashPin(next)))
                    model.openVault(vault.id)
                    model.say(if (vault.isPrivate) "PIN changed" else if (owner) "Space is private" else "Locked with your PIN")
                }
            }
        }
        val askLocation = androidx.activity.compose.rememberLauncherForActivityResult(
            androidx.activity.result.contract.ActivityResultContracts.RequestMultiplePermissions(),
        ) { granted ->
            if (granted[Manifest.permission.ACCESS_FINE_LOCATION] == true || granted[Manifest.permission.ACCESS_COARSE_LOCATION] == true) {
                Settings.setPlaceChoice(vault.id, "on")
            } else {
                model.say("Location access is turned off. Allow it in Android's settings.")
            }
        }
        val chat = vault.chat ?: VaultChatSettings()
        fun saveChat(next: VaultChatSettings, done: String, onSuccess: () -> Unit = {}) {
            // Preserve `feed.enabled = true` on Feed Spaces so editing unrelated chat settings (icon, retention, etc.)
            // never normalizes a default `SpaceFeedSettings` down to null and demotes the Feed Space.
            val preserved = if (vault.isFeedSpace && next.feed?.enabled != false) {
                next.copy(feed = (next.feed ?: dev.notesapp.core.SpaceFeedSettings()).copy(enabled = true))
            } else {
                next
            }
            val norm = preserved.normalized()
            change(VaultChanges(chat = norm, clearChat = norm == null), done, onSuccess)
        }

        if (activeSection == null) {
            // Grouped Space Settings Hub
            FormScrollColumn {
                if (showFeedGroup) {
                    val feedCfg = chat.feed
                    val dcardBoards = feedCfg?.dcardBoards.orEmpty()
                    val sourcesSubtitle = if (dcardBoards.isNotEmpty()) {
                        val shownBoards = dcardBoards.take(3).joinToString(", ") { DcardParser.forumDisplayName(it, null) ?: it }
                        val extra = if (dcardBoards.size > 3) " +${dcardBoards.size - 3}" else ""
                        "Dcard: $shownBoards$extra · sources, refetch & clear"
                    } else {
                        "Connected RSS, PTT, Dcard & push bridges, refetch & clear"
                    }
                    val readerParts = buildList {
                        add(if (feedCfg?.defaultMode == "latest") "Latest view" else "For You view")
                        feedCfg?.retentionDays?.takeIf { it > 0 }?.let { add("Auto-prune ${it}d") }
                        if (feedCfg?.calmMode == true) add("Calm mode")
                        val mutedCount = (feedCfg?.mutedKeywords?.size ?: 0) + (feedCfg?.mutedAuthors?.size ?: 0)
                        if (mutedCount > 0) add("$mutedCount muted")
                    }
                    FormSection("Feeds") {
                        var first = true
                        if (admin) {
                            SpaceSettingsHubRow("Sources & sync", sourcesSubtitle) { section = SpaceSettingsSection.Feeds }
                            first = false
                        }
                        if (admin && !vault.isEncrypted) {
                            if (!first) FormDivider()
                            SpaceSettingsHubRow("Reader", readerParts.joinToString(" · ")) { section = SpaceSettingsSection.Reader }
                            first = false
                        }
                        if (!first) FormDivider()
                        SpaceSettingsHubRow(
                            "Feed algorithm",
                            "Interest prompt, AI digest automation, morning briefing, source weights",
                        ) { section = SpaceSettingsSection.Algorithm }
                    }
                }

                FormSection("Space") {
                    if (!vault.isWithheld) {
                        val generalSubtitle = when {
                            vault.isFeedSpace -> "Name, icon, delete space"
                            chat.telegram != null -> "Name, icon, layout, Telegram link, delete space"
                            else -> "Name, icon, layout, room rules, auto-archive, delete space"
                        }
                        SpaceSettingsHubRow("General", generalSubtitle) { section = SpaceSettingsSection.General }
                        FormDivider()
                    }
                    val memberCount = vault.members ?: 1
                    val waitingCount = vault.waiting ?: 0
                    val peopleSubtitle = buildString {
                        append(if (memberCount <= 1) "Just you" else "$memberCount members")
                        if (waitingCount > 0) append(" · $waitingCount waiting")
                    }
                    SpaceSettingsHubRow("People & sharing", peopleSubtitle) { section = SpaceSettingsSection.People }
                }

                if (!vault.isWithheld) {
                    val privacyParts = buildList {
                        add(
                            when {
                                vault.isEncrypted -> "Encrypted"
                                vault.isPrivate -> "Locked with PIN"
                                else -> "Open"
                            },
                        )
                        if (vault.hidden) add("Hidden")
                        if (owner && !vault.isEncrypted && vault.ai_access != "off") {
                            add("AI: ${vault.ai_access}")
                        }
                    }
                    FormSection("Privacy & device") {
                        SpaceSettingsHubRow("Privacy & AI", privacyParts.joinToString(" · ")) { section = SpaceSettingsSection.Privacy }
                        FormDivider()
                        SpaceSettingsHubRow(
                            "Just for you",
                            "Notifications for this space, location on this device",
                        ) { section = SpaceSettingsSection.Preferences }
                    }
                }
            }
        } else {
            FormScrollColumn {
                when (activeSection) {
                    SpaceSettingsSection.Feeds -> {
                        FeedSourcesSection(vault)
                    }
                    SpaceSettingsSection.Reader -> {
                        if (admin && !vault.isEncrypted) {
                            FeedReaderPrefsSection(vault) { nextChat, done -> saveChat(nextChat, done) }
                        } else {
                            FormSection("Reader") {
                                FormText("Reader settings can be configured by space admins in non-encrypted spaces.")
                            }
                        }
                    }
                    SpaceSettingsSection.Algorithm -> {
                        FeedAlgorithmSection(vault)
                    }
                    SpaceSettingsSection.General -> {
                        if (!vault.isWithheld) {
                            val isRoom = (vault.members ?: 1) > 1 || chat.hasRoomSettings
                            val archiveDays = chat.archiveDoneDays ?: 0
                            val nonAdminRules = listOfNotNull(
                                if (chat.onlyAdminsPost == true) "Only admins can post" else null,
                                if (chat.onlyAdminsPin == true) "Only admins can pin" else null,
                                chat.slowModeSeconds?.takeIf { it > 0 }?.let { "Slow mode: ${it}s" },
                                chat.autoDeleteSeconds?.takeIf { it > 0 }?.let { "Auto-delete: ${VaultChatSettings.formatDuration(it)}" },
                            )
                            if (admin || (isRoom && (chat.description != null || nonAdminRules.isNotEmpty())) || archiveDays > 0 || chat.defaultLayout != null) {
                                FormSection("This space") {
                                    if (admin) {
                                        if (editingName) {
                                            fun submitRename() {
                                                val t = name.trim()
                                                if (t.isNotEmpty() && t != vault.name && busy == null) {
                                                    change(VaultChanges(name = t), "Renamed") { editingName = false }
                                                }
                                            }
                                            FormField(name, { name = it }, "Space name", onDone = ::submitRename)
                                            FormActions("Save", enabled = name.isNotBlank() && name.trim() != vault.name && busy == null, onCancel = { name = vault.name; editingName = false }, onConfirm = ::submitRename)
                                        } else {
                                            FormRow("Name", vault.name) {
                                                TextButton(onClick = { name = vault.name; editingName = true }) { Text("Rename") }
                                            }
                                        }
                                        SpaceIconPicker(chat.icon) { nextIcon ->
                                            saveChat(chat.copy(icon = nextIcon), if (nextIcon != null) "Space icon updated" else "Space icon cleared")
                                        }
                                        if (!vault.isFeedSpace) {
                                            val layoutId = chat.defaultLayout ?: "list"
                                            val allowedLayouts = VaultChatSettings.DEFAULT_LAYOUT_OPTIONS.filter { (lid, _) ->
                                                lid == layoutId || when (lid) {
                                                    "board" -> model.isFeatureEnabled(dev.notesapp.core.FeatureFlags.BOARDS)
                                                    "calendar", "timeline" -> model.isFeatureEnabled(dev.notesapp.core.FeatureFlags.PLANNING)
                                                    else -> true
                                                }
                                            }
                                            if (allowedLayouts.size > 1) {
                                                val layoutLabel = allowedLayouts.firstOrNull { it.first == layoutId }?.second ?: "List"
                                                ChoiceRow("Default layout", layoutLabel) { close ->
                                                    for ((lid, label) in allowedLayouts) {
                                                        MenuCheck(label, layoutId == lid) {
                                                            close()
                                                            saveChat(chat.copy(defaultLayout = lid.takeIf { it != "list" }), "Default layout: $label")
                                                        }
                                                    }
                                                }
                                            }
                                        }
                                    } else {
                                        val defaultLayout = chat.defaultLayout
                                        if (defaultLayout != null) {
                                            val layoutLabel = VaultChatSettings.DEFAULT_LAYOUT_OPTIONS.firstOrNull { it.first == defaultLayout }?.second ?: defaultLayout
                                            FormText("Default layout: $layoutLabel", muted = false)
                                        }
                                    }
                                    if (isRoom) {
                                        if (admin) {
                                            FormDivider()
                                            if (editingDesc) {
                                                fun submitDesc() {
                                                    if (roomDesc.trim() != (chat.description ?: "") && busy == null) {
                                                        saveChat(chat.copy(description = roomDesc.trim().ifEmpty { null }), "Room description updated") { editingDesc = false }
                                                    }
                                                }
                                                FormField(roomDesc, { roomDesc = it.take(280) }, "Room description or topic…", onDone = ::submitDesc)
                                                FormActions("Save", enabled = roomDesc.trim() != (chat.description ?: "") && busy == null, onCancel = { roomDesc = chat.description ?: ""; editingDesc = false }, onConfirm = ::submitDesc)
                                            } else {
                                                FormRow("Description", chat.description ?: "Not set") {
                                                    TextButton(onClick = { roomDesc = chat.description ?: ""; editingDesc = true }) { Text(if (chat.description != null) "Edit" else "Add") }
                                                }
                                            }
                                            SwitchRow("Only admins can post (broadcast mode)", chat.onlyAdminsPost == true) { on ->
                                                saveChat(chat.copy(onlyAdminsPost = if (on) true else null), if (on) "Only admins can post" else "Editors can post again")
                                            }
                                            SwitchRow("Only admins can pin messages", chat.onlyAdminsPin == true) { on ->
                                                saveChat(chat.copy(onlyAdminsPin = if (on) true else null), if (on) "Only admins can pin" else "Editors can pin")
                                            }
                                            SwitchRow("Share photo locations", chat.sharePlaces == true) { on ->
                                                saveChat(chat.copy(sharePlaces = if (on) true else null), if (on) "Photo locations shared with members" else "Photo locations private to uploader")
                                            }
                                            val slowSec = chat.slowModeSeconds ?: 0
                                            val slowLabel = VaultChatSettings.SLOW_MODE_OPTIONS.firstOrNull { it.first == slowSec }?.second ?: "Off"
                                            ChoiceRow("Slow mode (non-admins)", slowLabel) { close ->
                                                for ((sec, label) in VaultChatSettings.SLOW_MODE_OPTIONS) {
                                                    MenuCheck(label, slowSec == sec) {
                                                        close()
                                                        saveChat(chat.copy(slowModeSeconds = sec.takeIf { it > 0 }), if (sec > 0) "Slow mode: $label" else "Slow mode off")
                                                    }
                                                }
                                            }
                                        } else {
                                            chat.description?.let { FormText(it, muted = false) }
                                            if (nonAdminRules.isNotEmpty()) FormText(nonAdminRules.joinToString(" · "))
                                        }
                                    }
                                    if (!vault.isFeedSpace) {
                                        if (admin) {
                                            FormDivider()
                                            val archiveLabel = VaultChatSettings.archiveDoneLabel(archiveDays)
                                            ChoiceRow("Archive done todos", archiveLabel) { close ->
                                                for ((days, label) in VaultChatSettings.ARCHIVE_DONE_OPTIONS) {
                                                    MenuCheck(label, archiveDays == days) {
                                                        close()
                                                        saveChat(
                                                            chat.copy(archiveDoneDays = days.takeIf { it > 0 }),
                                                            if (days > 0) "Done todos archived ${label.lowercase()}" else "Done todos stay where they are",
                                                        )
                                                    }
                                                }
                                            }
                                            FormText("A todo left done and unchanged that long moves to the Archive, for everyone in this space: still found by search, and brought back from its menu.")
                                            val autoDelSec = chat.autoDeleteSeconds ?: 0
                                            val autoDelLabel = VaultChatSettings.AUTO_DELETE_OPTIONS.firstOrNull { it.first == autoDelSec }?.second
                                                ?: if (autoDelSec > 0) VaultChatSettings.formatDuration(autoDelSec) else "Off"
                                            ChoiceRow("Auto-delete messages", autoDelLabel) { close ->
                                                for ((sec, label) in VaultChatSettings.AUTO_DELETE_OPTIONS) {
                                                    MenuCheck(label, autoDelSec == sec) {
                                                        close()
                                                        saveChat(
                                                            chat.copy(autoDeleteSeconds = sec.takeIf { it > 0 }),
                                                            if (sec > 0) "Auto-delete messages after $label" else "Auto-delete turned off",
                                                        )
                                                    }
                                                }
                                            }
                                            FormText("Automatically deletes unpinned entries after this time for everyone in this space.")
                                        } else if (archiveDays > 0) {
                                            FormText("Done todos left unchanged move to the Archive ${VaultChatSettings.archiveDoneLabel(archiveDays).lowercase()}.")
                                        }
                                    }
                                }
                            }
                            TelegramSpaceSection(vault)
                            DeleteSpaceSection(vault) {
                                if (fromSpace) {
                                    model.page = Page.Vaults
                                } else {
                                    back()
                                    val current = model.page
                                    if ((current is Page.Journal && current.filter.vaultId == id) || (current is Page.SpaceSettings && current.vaultId == id)) {
                                        model.page = Page.Vaults
                                    }
                                }
                            }
                        }
                    }
                    SpaceSettingsSection.People -> {
                        VaultPeopleSection(vault)
                    }
                    SpaceSettingsSection.Privacy -> {
                        val showLockControls = vault.isPrivate || vault.isEncrypted ||
                            (!isDefault && (vault.isWithheld || model.isFeatureEnabled(dev.notesapp.core.FeatureFlags.PRIVATE_SPACES)))
                        val showCloudToggles = owner && !vault.isEncrypted
                        val showAiAccess = owner && !vault.isEncrypted && model.isFeatureEnabled(dev.notesapp.core.FeatureFlags.AI_MCP)
                        if (showLockControls || showCloudToggles || showAiAccess) FormSection("Privacy & AI") {
                            if (showLockControls) {
                                if (vault.isEncrypted) FormText(
                                    if (vault.isMemberCopy) "End-to-end encrypted. Your PIN holds your copy of its key."
                                    else "End-to-end encrypted. Only devices where the PIN is entered${if ((vault.members ?: 1) > 1) ", yours or that of someone you let in," else ""} can read this space.",
                                )
                                if (vault.isMemberCopy && vault.encryption["member"].isNull) {
                                    PinField(pin, { pin = it }, "Your PIN")
                                    FormButton("Set PIN and ask for its key", enabled = pin.length >= VaultPin.MIN_LENGTH) {
                                        val p = pin; pin = ""
                                        step("Asking…") { VaultEncryption(model).askForKey(vault, p); model.say("Asked for its key") }
                                    }
                                } else if (!isDefault) {
                                    val pub = vault.encryption["member"]["public"].str
                                    if (pub != null && vault.isWithheld) FormText("Asked for its key. Compare this code with the owner's: ${VaultKeys.keyCode(pub)}", muted = false)
                                    if (editingPin) {
                                        fun submitPinForm() {
                                            if (pin.length >= VaultPin.MIN_LENGTH && busy == null) setPin { editingPin = false }
                                        }
                                        if (!vault.isPrivate && owner) {
                                            val tiers = if (vault.isFeedSpace) listOf(PrivacyTier.Locked) else listOf(PrivacyTier.Locked, PrivacyTier.Encrypted)
                                            if (vault.isFeedSpace && newLockTier == PrivacyTier.Encrypted) newLockTier = PrivacyTier.Locked
                                            PrivacyTierPicker(
                                                selected = newLockTier,
                                                onSelect = { newLockTier = it },
                                                tiers = tiers,
                                            )
                                        }
                                        PinField(pin, { pin = it }, if (vault.isPrivate) "New PIN" else "PIN", onDone = ::submitPinForm)
                                        FormActions(
                                            confirm = when {
                                                vault.isPrivate -> "Save PIN"
                                                owner && newLockTier == PrivacyTier.Encrypted && !vault.isFeedSpace -> "Encrypt space"
                                                owner -> "Lock space"
                                                else -> "Lock with my PIN"
                                            },
                                            enabled = pin.length >= VaultPin.MIN_LENGTH && busy == null,
                                            onCancel = { pin = ""; editingPin = false },
                                            onConfirm = ::submitPinForm,
                                        )
                                    } else {
                                        FormRow("Privacy level", vault.privacyTier.label) {
                                            TextButton(enabled = busy == null, onClick = { editingPin = true }) {
                                                Text(
                                                    when {
                                                        vault.isPrivate -> "Change PIN"
                                                        owner -> "Make private"
                                                        else -> "Lock with PIN"
                                                    },
                                                )
                                            }
                                        }
                                    }
                                }
                                if (owner && !isDefault && vault.isPrivate && !vault.isEncrypted && !vault.isFeedSpace) {
                                    FormDivider()
                                    if (encryptingNow) {
                                        fun submitEncrypt() {
                                            if (currentPin.isEmpty() || busy != null) return
                                            val entered = currentPin; currentPin = ""
                                            step("Encrypting…") {
                                                if (!pinMatches(entered, vault.pin)) {
                                                    model.say("That PIN isn't right.")
                                                } else {
                                                    recoveryKey = VaultEncryption(model).encrypt(vault, entered)
                                                    encryptingNow = false
                                                }
                                            }
                                        }
                                        val shared = (vault.members ?: 1) > 1
                                        LossList(
                                            "What you'll lose by encrypting",
                                            PrivacyTier.Encrypted.loses.filter { shared || it != ENCRYPTED_SHARED_LOSS },
                                            Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 8.dp),
                                        )
                                        PinField(currentPin, { currentPin = it }, "Current PIN, to encrypt with", onDone = ::submitEncrypt)
                                        FormActions("Encrypt", enabled = currentPin.isNotEmpty() && busy == null, onCancel = { currentPin = ""; encryptingNow = false }, onConfirm = ::submitEncrypt)
                                    } else {
                                        FormButton("Upgrade to End-to-End Encrypted…", enabled = busy == null) { encryptingNow = true }
                                    }
                                }
                                if (owner && vault.isEncrypted) FormButton("Stop encrypting…", enabled = busy == null) { confirmStop = true }
                                if (owner && vault.isPrivate && !vault.isEncrypted) SwitchRow("Everyone in it needs a PIN of their own to see it", vault.needsMemberPins) { on ->
                                    change(VaultChanges(members_need_pin = on), if (on) "Members need a PIN" else "Members need no PIN")
                                }
                                if (vault.isPrivate) {
                                    SwitchRow("Hide this space until it is unlocked", vault.hidden) { on -> change(VaultChanges(hidden = on), if (on) "Hidden" else "No longer hidden") }
                                    LossList(
                                        "What you'll lose by hiding",
                                        HIDDEN_SPACE_LOSES,
                                        Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 4.dp),
                                        bullet = "•",
                                        titleColor = Theme.muted,
                                    )
                                    if (!vault.hidden) {
                                        val style = vault.locked_display?.style ?: "discreet"
                                        val styleOptions = listOf(
                                            "discreet" to "Discreet (normal look)",
                                            "disguise" to "Disguised (custom cover)",
                                            "locked" to "Show as locked (padlock)",
                                        )
                                        fun disguiseChanges() = VaultChanges(
                                            locked_display = dev.notesapp.core.LockedDisplay(
                                                style = "disguise",
                                                name = disguiseName.trim().ifEmpty { null },
                                                icon = disguiseIcon.trim().ifEmpty { null },
                                                preview = disguisePreview.trim().ifEmpty { null },
                                            ),
                                        )
                                        ChoiceRow("When locked", styleOptions.firstOrNull { it.first == style }?.second ?: "Discreet (normal look)") { close ->
                                            for ((k, l) in styleOptions) MenuCheck(l, style == k) {
                                                close()
                                                when (k) {
                                                    "discreet" -> change(VaultChanges(clearLockedDisplay = true), "Locked appearance set to discreet")
                                                    "locked" -> change(VaultChanges(locked_display = dev.notesapp.core.LockedDisplay(style = "locked")), "Locked appearance set to show as locked")
                                                    "disguise" -> change(disguiseChanges(), "Locked appearance set to disguised")
                                                }
                                            }
                                        }
                                        if (style == "disguise") {
                                            FormField(disguiseName, { disguiseName = it.take(60) }, "Disguised name (e.g. Groceries)")
                                            FormField(disguiseIcon, { disguiseIcon = it.take(16) }, "Disguised icon / emoji (e.g. 🛒)")
                                            FormField(disguisePreview, { disguisePreview = it.take(80) }, "Disguised preview (optional)")
                                            FormButton("Save disguise", enabled = busy == null) {
                                                change(disguiseChanges(), "Disguise saved")
                                            }
                                        }
                                    }
                                    if (DeviceUnlock.available(context)) {
                                        SwitchRow("Unlock with fingerprint on this device", deviceOn) { on ->
                                            if (!on) { DeviceUnlock.turnOff(context, model.accountId, vault.id); deviceOn = false; return@SwitchRow }
                                            val activity = context.fragmentActivity() ?: return@SwitchRow
                                            model.scope.launch {
                                                deviceOn = try { DeviceUnlock.turnOn(activity, vault, model.accountId, model.repo.keyring.key(vault.id)) } catch (e: Exception) { model.say(e.message ?: "Fingerprint couldn't be set up on this device."); false }
                                            }
                                        }
                                        FormText("Anyone with a fingerprint enrolled on it can then open this space, and family members often have theirs enrolled.")
                                    }
                                    if (vault.id !in model.lockedVaults) FormButton("Lock now") { model.lockNow(vault.id) }
                                    when {
                                        vault.isMemberCopy -> FormText("Your PIN holds your copy of its key, so it can be changed but not removed. To give the space up, leave it.")
                                        !owner && vault.needsMemberPins -> FormText("Its owner asks everyone in it to keep a PIN on it, so yours can be changed but not removed.")
                                        else -> FormButton("Remove PIN…", enabled = busy == null, color = Theme.alert) { confirmRemove = true }
                                    }
                                }
                            }
                            if (showCloudToggles) {
                                if (showLockControls) FormDivider()
                                if (vault.isPrivate) PrivacyTiersNote()
                                SwitchRow("Cloud translation", vault.allowsCloudTranslate) { on ->
                                    change(
                                        VaultChanges(cloud_translate = on),
                                        if (on) "Cloud translation turned on" else "Cloud translation turned off",
                                    )
                                }
                                FormText("Uses the server's translator for higher quality; when off, only on-device translation is used and cached server translations for this space are deleted.")
                                SwitchRow("Photo search & OCR", vault.allowsPhotoOcr) { on ->
                                    change(
                                        VaultChanges(photo_ocr = on),
                                        if (on) "Photo search & OCR turned on" else "Photo search & OCR turned off",
                                    )
                                }
                                FormText("Recognizes text and scenes in photos for search; turning off deletes existing scan results for this space.")
                            }
                            if (showAiAccess) {
                                if (showLockControls || showCloudToggles) FormDivider()
                                if (vault.isPrivate) {
                                    val shown = if (vault.ai_access == "off") "Off (default)" else (AI_ACCESS_LABELS[vault.ai_access] ?: "Off (default)")
                                    ChoiceRow("AI access", shown) { close ->
                                        MenuCheck("Off (default)", vault.ai_access == "off") { close(); change(VaultChanges(ai_access = "default"), "AI access changed") }
                                        for ((access, accessLabel) in AI_ACCESS_LABELS) if (access != "off") MenuCheck(accessLabel, vault.ai_access == access) { close(); change(VaultChanges(ai_access = access), "AI access changed") }
                                    }
                                    FormText("Screen-Locked spaces default to off and don't follow your account default.")
                                } else {
                                    val current = vault.aiAccessSetting
                                    val defaultLabel = if (vault.ai_access_override == null) "Default (${AI_ACCESS_LABELS[vault.ai_access] ?: "Off"})" else "Default"
                                    val shown = if (current == "default") defaultLabel else (AI_ACCESS_LABELS[current] ?: "Off")
                                    ChoiceRow("AI access", shown) { close ->
                                        MenuCheck(defaultLabel, current == "default") { close(); change(VaultChanges(ai_access = "default"), "AI access changed") }
                                        for ((access, accessLabel) in AI_ACCESS_LABELS) MenuCheck(accessLabel, current == access) { close(); change(VaultChanges(ai_access = access), "AI access changed") }
                                    }
                                }
                                AiTemporarySessionControls(vault)
                            }
                        }
                    }
                    SpaceSettingsSection.Preferences -> {
                        if (!vault.isWithheld) FormSection("Just for you") {
                            if ((vault.members ?: 1) > 1) {
                                VaultNotifyControls(vault)
                                FormDivider()
                            }
                            val defaultWord = if (Settings.addPlace == "on") "On" else "Off"
                            val own = Settings.placeChoices[vault.id]
                            val selected = own ?: "default"
                            val placeOptions = listOf("default" to "Default ($defaultWord)", "on" to "On", "off" to "Off")
                            ChoiceRow("Add location to new entries", placeOptions.first { it.first == selected }.second) { close ->
                                for ((k, l) in placeOptions) MenuCheck(l, selected == k) {
                                    close()
                                    if (k == "on" && !hasLocationPermission(context)) {
                                        askLocation.launch(arrayOf(Manifest.permission.ACCESS_FINE_LOCATION, Manifest.permission.ACCESS_COARSE_LOCATION))
                                    } else {
                                        Settings.setPlaceChoice(vault.id, if (k == "default") null else k)
                                    }
                                }
                            }
                            FormText("Whether entries you write in this space on this device get where they were written.")
                        }
                    }
                }
                busy?.let { b ->
                    Row(Modifier.padding(20.dp), horizontalArrangement = Arrangement.spacedBy(10.dp), verticalAlignment = Alignment.CenterVertically) {
                        CircularProgressIndicator(Modifier.size(18.dp), strokeWidth = 2.dp)
                        Text(b, color = Theme.text)
                    }
                }
            }
        }
        recoveryKey?.let { RecoveryKeySheet(it) { recoveryKey = null } }
        if (confirmStop) {
            val needsStopPin = vault.pin.isNull
            AlertDialog(
                onDismissRequest = { confirmStop = false; stopPin = "" },
                title = { Text("Stop encrypting ${vault.name}?") },
                text = {
                    Column(Modifier.verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                        Text("Its cards, photos and files will be stored readable again, still locked by a PIN.")
                        if (needsStopPin) {
                            PinField(stopPin, { stopPin = it }, "PIN to keep locking it")
                        }
                    }
                },
                confirmButton = {
                    TextButton(
                        enabled = !needsStopPin || stopPin.length >= VaultPin.MIN_LENGTH,
                        onClick = {
                            val chosen = stopPin
                            confirmStop = false
                            stopPin = ""
                            step("Decrypting…") {
                                VaultEncryption(model).decrypt(vault, keepPin = true, newPin = chosen.takeIf { needsStopPin })
                                deviceOn = false
                                model.say("Space is no longer encrypted")
                            }
                        },
                    ) { Text("Stop encrypting") }
                },
                dismissButton = {
                    TextButton(onClick = { confirmStop = false; stopPin = "" }) { Text("Cancel") }
                },
            )
        }
        if (confirmRemove) Confirm(
            "Remove the PIN from ${vault.name}?", if (vault.isEncrypted) "Its cards, photos and files will be decrypted and stored readable again." else "It won't be private any more.", "Remove PIN", { confirmRemove = false }, destructive = true,
        ) {
            DeviceUnlock.turnOff(context, model.accountId, vault.id)
            deviceOn = false
            if (vault.isEncrypted) step("Decrypting…") { VaultEncryption(model).decrypt(vault); model.say("Space is no longer private") }
            else change(VaultChanges(clearPin = true), if (owner) "Space is no longer private" else "Your PIN is removed")
        }
    }
}

/** A space's Telegram link settings: linked status, Everything vs As I scroll, Unlink, Link again, and Connect Telegram. */
@Composable
private fun TelegramSpaceSection(vault: Vault) {
    val model = LocalModel.current
    val chat = vault.chat?.telegram?.chat ?: return
    val rev = TelegramLocalLinks.revision
    var link by remember(vault.id, chat) { mutableStateOf<dev.notesapp.core.TelegramLocalLink?>(null) }
    var loaded by remember(vault.id, chat) { mutableStateOf(false) }
    var mode by remember(vault.id, chat) { mutableStateOf("all") }
    var busy by remember(vault.id, chat) { mutableStateOf(false) }
    var error by remember(vault.id, chat) { mutableStateOf<String?>(null) }
    var connecting by remember(vault.id, chat) { mutableStateOf(false) }

    LaunchedEffect(vault.id, chat, rev) {
        link = TelegramLocalLinks.get(model.repo, chat)
        loaded = true
    }
    if (!loaded) return

    val liveConnected = TelegramLiveBridge.isConnected
    val liveProblem = TelegramLiveBridge.problem
    val saved = vault.isSavedMessages
    val currentLink = link
    val shownMode = currentLink?.mode ?: mode

    FormSection("Telegram") {
        val statusText = buildString {
            append(if (saved) "Your Saved Messages, from Telegram. " else "A chat from Telegram. ")
            when {
                currentLink != null && liveConnected ->
                    append("Linked on this device: new messages, edits and reactions come in while the app is open, and what you write here goes to Telegram.")
                currentLink != null -> {
                    append("Linked on this device. ")
                    append(liveProblem ?: "Telegram isn’t connected here, so nothing comes in or goes out until it is.")
                }
                liveConnected ->
                    append("Not linked on this device: nothing new comes in, and what you write here stays here. Linking again brings in what was missed.")
                else ->
                    append("Not linked on this device. Connect Telegram here to link it again.")
            }
        }
        FormText(statusText)

        if (currentLink != null || liveConnected) {
            val modeOptions = listOf("all" to "Everything", "scroll" to "As I scroll")
            val shownLabel = modeOptions.firstOrNull { it.first == shownMode }?.second ?: "Everything"
            ChoiceRow("Bring in", shownLabel) { close ->
                for ((k, label) in modeOptions) {
                    MenuCheck(label, shownMode == k) {
                        close()
                        if (busy || (currentLink != null && !liveConnected)) return@MenuCheck
                        if (currentLink != null) {
                            busy = true
                            error = null
                            model.scope.launch {
                                val res = TelegramLiveBridge.changeMode(model, chat, k)
                                busy = false
                                res.onFailure { error = it.message ?: "Couldn’t update how this chat is brought in." }
                            }
                        } else {
                            mode = k
                        }
                    }
                }
            }
            FormText(
                when {
                    shownMode == "all" -> "Its whole history: search, Photos and the Map find all of it."
                    currentLink?.complete == true -> "Earlier messages come as you scroll up to them. All of it is in now."
                    else -> "The latest ${dev.notesapp.core.TelegramImport.SCROLL_PAGE} messages, then earlier ones as you scroll up to them, kept once in. Search finds only what’s in."
                },
            )
        }
        if (busy) FormText("Bringing it in from Telegram…", muted = false)
        error?.let { Text(it, Modifier.padding(horizontal = 16.dp, vertical = 4.dp), color = Theme.alert, fontSize = 13.sp) }

        if (currentLink != null) {
            FormButton("Unlink", enabled = !busy) {
                model.scope.launch {
                    TelegramLocalLinks.unlink(model, chat)
                    model.say("Unlinked. What’s here stays.")
                }
            }
        } else if (liveConnected) {
            FormButton("Link again", enabled = !busy) {
                busy = true
                error = null
                model.scope.launch {
                    val res = TelegramLiveBridge.linkAgain(model, chat, mode)
                    busy = false
                    res.onSuccess { count ->
                        model.say(if (count > 0) "Brought in $count ${if (count == 1) "message" else "messages"} from Telegram" else "Linked to Telegram")
                    }.onFailure {
                        error = it.message ?: "Couldn’t link this chat."
                    }
                }
            }
        }
        if (!liveConnected) {
            FormButton("Connect Telegram", enabled = !busy) { connecting = true }
        }
    }
    if (connecting) {
        TelegramLiveBridge.ConnectDialog(onClose = { connecting = false })
    }
}

/** Deleting the space, for everyone in it, by its owner; never one the account comes with. */
@Composable
private fun DeleteSpaceSection(vault: Vault, onDeleted: () -> Unit) {
    val model = LocalModel.current
    val context = LocalContext.current
    if (vault.owner_id != model.accountId || vault.isBuiltIn(model.accountId)) return
    var asking by remember(vault.id) { mutableStateOf<Pair<Int, Int>?>(null) }
    var fromDrive by remember(vault.id) { mutableStateOf(true) }
    var busy by remember(vault.id) { mutableStateOf(false) }
    val others = (vault.members ?: 1) - 1
    val telegram = vault.chat?.telegram?.chat

    fun ask() {
        var entries = 0
        var files = 0
        for (card in model.index.byId.values) {
            if (card.vaultId != vault.id || card.deleted) continue
            entries++
            for (page in listOf(card.content) + card.turnPages) {
                files += Doc.photoIds(page).size + Doc.fileIds(page).size
            }
        }
        fromDrive = true
        asking = entries to files
    }

    fun remove() {
        val current = asking ?: return
        val deleteFiles = current.second > 0 && fromDrive
        busy = true
        model.scope.launch {
            try {
                model.api.deleteVault(vault.id, deleteFiles)
            } catch (e: Exception) {
                busy = false
                model.say(
                    if (e is ApiError.Offline) "Connect to the internet to delete a space."
                    else "The space couldn’t be deleted. Try again in a moment.",
                )
                return@launch
            }
            LiveLocationManager.stopForVaults(setOf(vault.id), model)
            PhotoPeopleStore.forgetVault(vault.id)
            model.repo.dropPendingVaultOps(vault.id)
            if (telegram != null) TelegramLocalLinks.unlink(model, telegram)
            DeviceUnlock.turnOff(context, model.accountId, vault.id)
            onDeleted()
            model.say(
                if (deleteFiles) "${vault.name} deleted. Its photos and files are being deleted from Google Drive."
                else "${vault.name} deleted",
            )
            model.sync?.sync()
        }
    }

    FormSection("Delete space") {
        val state = asking
        if (state == null) {
            val base = if (others > 0) "Deletes it for everyone in it, with all its entries, on every device." else "Deletes it with all its entries, on every device."
            FormText(base + " This can’t be undone." + if (telegram != null) " The chat stays in Telegram." else "")
            FormButton("Delete ${vault.name}…", enabled = !busy, color = Theme.alert, onClick = ::ask)
        } else {
            val (entries, files) = state
            val titleText = buildString {
                append("Delete ${vault.name}")
                if (others > 0) append(" for you and the $others ${if (others == 1) "other person" else "other people"} in it")
                append("?")
            }
            Text(titleText, Modifier.padding(horizontal = 16.dp, vertical = 10.dp), color = Theme.text, fontWeight = FontWeight.SemiBold, fontSize = 15.sp)
            val noteText = buildString {
                append(if (entries > 0) "Its $entries ${if (entries == 1) "entry" else "entries"} go from every device" else "It goes from every device")
                append(", and this can’t be undone.")
                if (telegram != null) append(" The chat stays in Telegram.")
                if (files > 0) append(" Photos and files of entries moved to other spaces stay with them.")
            }
            FormText(noteText)
            if (files > 0) {
                Row(
                    Modifier
                        .fillMaxWidth()
                        .clickable(enabled = !busy) { fromDrive = !fromDrive }
                        .padding(horizontal = 12.dp, vertical = 4.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Checkbox(checked = fromDrive, onCheckedChange = { if (!busy) fromDrive = it })
                    Text(
                        "Also delete its $files ${if (files == 1) "photo or file" else "photos and files"} from your Google Drive",
                        color = Theme.text,
                        fontSize = 14.sp,
                        modifier = Modifier.weight(1f),
                    )
                }
                if (!fromDrive) {
                    FormText("They stay in the app’s folder in your Google Drive, where you can delete them yourself.")
                }
            }
            Row(
                Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 8.dp),
                horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.End),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                TextButton(onClick = { asking = null }, enabled = !busy) { Text("Cancel") }
                TextButton(onClick = ::remove, enabled = !busy) {
                    Text(if (busy) "Deleting…" else "Delete for good", color = if (busy) Theme.muted else Theme.alert, fontWeight = FontWeight.SemiBold)
                }
            }
        }
    }
}

/** A question before something that can't easily be taken back. */
@Composable
fun Confirm(title: String, text: String, action: String, dismiss: () -> Unit, destructive: Boolean = false, confirm: () -> Unit) {
    AlertDialog(
        onDismissRequest = dismiss, title = { Text(title) }, text = { Text(text) }, containerColor = Theme.raised,
        confirmButton = { TextButton(onClick = { dismiss(); confirm() }) { Text(action, color = if (destructive) Theme.alert else Theme.accent) } },
        dismissButton = { TextButton(onClick = dismiss) { Text("Cancel") } },
    )
}

/** Who can see a vault: its members and invites, adding and removing them, and letting members into an encrypted vault after comparing a code. */
@Composable
private fun VaultPeopleSection(vault: Vault) {
    val model = LocalModel.current
    var people by remember(vault.id) { mutableStateOf<VaultPeople?>(null) }
    var offline by remember(vault.id) { mutableStateOf(false) }
    var email by remember(vault.id) { mutableStateOf("") }
    var role by remember(vault.id) { mutableStateOf("editor") }
    var addingPerson by remember(vault.id) { mutableStateOf(false) }
    var confirmFirst by remember(vault.id) { mutableStateOf(false) }
    var confirmLeave by remember(vault.id) { mutableStateOf(false) }
    var letting by remember(vault.id) { mutableStateOf<VaultMember?>(null) }
    fun changePeople(done: String? = null, onSuccess: () -> Unit = {}, work: suspend (ServerApi) -> VaultPeople) {
        val api = model.api
        model.scope.launch {
            try {
                people = work(api)
                offline = false
                onSuccess()
                done?.let { model.say(it) }
                model.sync?.sync()
            } catch (_: ApiError.Offline) {
                offline = true
            } catch (_: Exception) {
                model.say("That didn't work. Check the address and try again.")
            }
        }
    }
    LaunchedEffect("${vault.id}|${vault.isWithheld}|${vault.lock}") { changePeople { it.vaultPeople(vault.id) } }
    fun add() {
        val address = email.trim()
        val r = role
        changePeople(onSuccess = { email = ""; addingPerson = false }) { it.addMember(vault.id, address, r) }
    }
    fun roleLabel(r: String) = when (r) {
        "owner" -> "Owner"
        "admin" -> "Admin"
        "editor" -> "Can edit"
        else -> "Can view and comment"
    }
    fun detail(m: VaultMember): String {
        val isSelf = m.isYou == true || m.user_id == model.accountId
        val rolePart = if (m.anonymous == true) "Anonymous · ${roleLabel(m.role)}" else roleLabel(m.role)
        var s = if (m.email.isNotBlank() && m.anonymous != true) "${m.email} · $rolePart" else rolePart
        if (isSelf && m.anonymous == true) s = "Your alias here · $rolePart"
        if (vault.needsMemberPins && !vault.isEncrypted && m.role != "owner" && !m.locked) s += " · No PIN yet, so sees nothing in it"
        if (vault.isEncrypted && m.role != "owner" && m.key == null) s += " · Hasn't set a PIN to ask for its key"
        if (vault.isEncrypted && m.key?.given == false) s += " · Asked for its key"
        return s
    }
    val footer = if (!vault.isAdmin) null else if (vault.isEncrypted) "Everyone here sees every card in this space once you let them in: each sets a PIN of their own, which asks you for its key, sealed for them alone."
    else "Everyone here sees every card in this space${if (vault.needsMemberPins) ", once they've locked it with a PIN of their own" else ""}. To share just one card, use Share on that card."
    FormSection("People", footer) {
        if (offline) FormText("Connect to the internet to see who can see this space.")
        for (m in people?.members.orEmpty()) {
            val isSelf = m.isYou == true || m.user_id == model.accountId
            val canManage = !isSelf && m.role != "owner" && (vault.isOwner || (vault.isAdmin && m.role != "admin"))
            Row(
                Modifier.fillMaxWidth().padding(start = 16.dp, end = 8.dp, top = 6.dp, bottom = 6.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                PersonAvatar(
                    id = m.user_id,
                    name = m.name,
                    picture = if (m.anonymous == true) null else m.picture,
                    size = 32.dp,
                )
                Column(Modifier.weight(1f)) {
                    Text(
                        m.name + if (isSelf) " (you)" else "",
                        color = Theme.text,
                        fontSize = 15.sp,
                        fontWeight = FontWeight.Medium,
                    )
                    Text(detail(m), color = Theme.muted, fontSize = 13.sp)
                }
                if (vault.isOwner && m.key?.given == false) TextButton(onClick = { letting = m }) { Text("Let in…") }
                if (canManage) {
                    var menuOpen by remember(m.user_id) { mutableStateOf(false) }
                    Box {
                        TextButton(onClick = { menuOpen = true }) { Text(roleLabel(m.role)) }
                        DropdownMenu(menuOpen, { menuOpen = false }, containerColor = Theme.raised) {
                            if (vault.isOwner) MenuCheck("Admin", m.role == "admin") { menuOpen = false; changePeople("${m.name}: Admin") { it.updateMemberRole(vault.id, m.user_id, "admin") } }
                            MenuCheck("Can edit", m.role == "editor") { menuOpen = false; changePeople("${m.name}: Can edit") { it.updateMemberRole(vault.id, m.user_id, "editor") } }
                            MenuCheck("Can view and comment", m.role == "viewer") { menuOpen = false; changePeople("${m.name}: Can view and comment") { it.updateMemberRole(vault.id, m.user_id, "viewer") } }
                            FormDivider()
                            DropdownMenuItem(text = { Text("Remove", color = Theme.alert) }, onClick = {
                                menuOpen = false
                                changePeople("Removed ${m.name}") { it.removeMember(vault.id, m.user_id); it.vaultPeople(vault.id) }
                            })
                        }
                    }
                }
            }
        }
        for (invite in people?.invites.orEmpty()) {
            FormRow(invite.email, "Invited · ${roleLabel(invite.role)} · joins when they first sign in") {
                if (vault.isOwner || (vault.isAdmin && invite.role != "admin")) TextButton(onClick = { changePeople { it.cancelInvite(vault.id, invite.email) } }) { Text("Cancel") }
            }
        }
        if (vault.isAdmin && people != null) {
            if (people?.members.orEmpty().isNotEmpty() || people?.invites.orEmpty().isNotEmpty()) FormDivider()
            if (addingPerson) {
                fun submitShare() {
                    if (!email.contains("@")) return
                    if ((people?.members?.size ?: 1) + (people?.invites?.size ?: 0) == 1) confirmFirst = true
                    else add()
                }
                FormField(email, { email = it }, "Email address", keyboard = KeyboardType.Email, onDone = ::submitShare)
                ChoiceRow("Role", roleLabel(role)) { close ->
                    if (vault.isOwner) MenuCheck("Admin", role == "admin") { role = "admin"; close() }
                    MenuCheck("Can edit", role == "editor") { role = "editor"; close() }
                    MenuCheck("Can view and comment", role == "viewer") { role = "viewer"; close() }
                }
                FormActions("Share", enabled = email.contains("@"), onCancel = { email = ""; addingPerson = false }, onConfirm = ::submitShare)
            } else {
                FormButton("Share with someone") { addingPerson = true }
            }
        }
        val key = model.repo.keyring.key(vault.id)
        if (vault.isEncrypted && key != null && (people?.members?.size ?: 0) > 1) {
            FormText("Its key's code here is ${VaultKeys.vaultKeyCode(key, vault.id)}. Everyone let in sees the same code. Compare it once with ${if (vault.isOwner) "each of them" else "its owner"}.")
        }
        if (!vault.isOwner) FormButton("Leave this space", color = Theme.alert) { confirmLeave = true }
    }
    if (vault.isAdmin && !vault.isWithheld) VaultInviteLinksSection(vault)
    if (confirmFirst) Confirm("Share ${vault.name}?", "Everything in ${vault.name} will be visible to $email${if (vault.isEncrypted) " once you let them in" else ""}.", "Share", { confirmFirst = false }, confirm = ::add)
    if (confirmLeave) Confirm("Leave ${vault.name}?", "Its cards will be removed from your devices.", "Leave", { confirmLeave = false }, destructive = true) {
        changePeople("You left ${vault.name}") { it.removeMember(vault.id, model.accountId); VaultPeople(emptyList(), emptyList()) }
    }
    letting?.let { m -> LetInSheet(vault, m, { letting = null }) { people = it } }
}

/** Letting someone into an encrypted vault, after comparing the code made from the key they asked with. */
@Composable
private fun LetInSheet(vault: Vault, person: VaultMember, dismiss: () -> Unit, done: (VaultPeople) -> Unit) {
    val model = LocalModel.current
    var pin by remember { mutableStateOf("") }
    var wrong by remember { mutableStateOf(false) }
    Dialog(onDismissRequest = dismiss) {
        Column(Modifier.clip(RoundedCornerShape(20.dp)).background(Theme.bg).verticalScroll(rememberScrollState()).padding(24.dp), horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(12.dp)) {
            Text("Let ${person.name} in?", fontSize = 20.sp, fontWeight = FontWeight.Bold, color = Theme.text)
            person.key?.let { key ->
                Text("Ask them to read you the code they see. It should be:", color = Theme.muted, textAlign = TextAlign.Center)
                Text(VaultKeys.keyCode(key.public), fontFamily = Theme.mono, fontSize = 22.sp, color = Theme.text)
                Text("If it isn't the same, someone may have put their key in place of theirs: don't let them in.", fontSize = 12.sp, color = Theme.muted, textAlign = TextAlign.Center)
            }
            if (model.repo.keyring.key(vault.id) == null) PinField(pin, { pin = it }, "Your PIN")
            if (wrong) Text("That PIN isn't right.", color = Theme.alert)
            Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                TextButton(onClick = dismiss) { Text("Cancel") }
                Button(onClick = {
                    val key = person.key ?: return@Button
                    model.scope.launch {
                        try {
                            val people = VaultEncryption(model).letIn(vault, person.user_id, key.public, pin.ifEmpty { null })
                            if (people != null) { done(people); model.say("${person.name} can open ${vault.name} now"); dismiss() } else wrong = true
                        } catch (_: Exception) {
                            model.say("That didn't work. Try again.")
                        }
                    }
                }) { Text("Let in") }
            }
        }
    }
}

private val SPACE_ICON_PICKS = listOf("🏡", "💼", "✈️", "📚", "🎉", "💡", "🍳", "🏃", "🎵", "🌱")

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun SpaceIconPicker(current: String?, onPick: (String?) -> Unit) {
    var custom by remember(current) { mutableStateOf(current.orEmpty()) }
    var editingCustom by remember(current) { mutableStateOf(false) }
    val hasCustom = !current.isNullOrBlank() && current !in SPACE_ICON_PICKS
    Column(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 6.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        Text("Space icon", fontSize = 13.sp, fontWeight = FontWeight.Medium, color = Theme.muted)
        FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
            for (emoji in SPACE_ICON_PICKS) {
                val active = current == emoji
                Box(
                    Modifier
                        .size(34.dp)
                        .clip(CircleShape)
                        .background(if (active) Theme.accentSoft else Theme.sunken)
                        .border(1.dp, if (active) Theme.accent else Theme.line, CircleShape)
                        .clickable { onPick(if (active) null else emoji) },
                    contentAlignment = Alignment.Center,
                ) { Text(emoji, fontSize = 17.sp) }
            }
            if (hasCustom) {
                Box(
                    Modifier
                        .size(34.dp)
                        .clip(CircleShape)
                        .background(Theme.accentSoft)
                        .border(1.dp, Theme.accent, CircleShape)
                        .clickable { onPick(null) },
                    contentAlignment = Alignment.Center,
                ) { Text(current!!, fontSize = 17.sp) }
            }
            Box(
                Modifier
                    .heightIn(min = 34.dp)
                    .clip(RoundedCornerShape(17.dp))
                    .background(if (editingCustom) Theme.accentSoft else Theme.sunken)
                    .border(1.dp, if (editingCustom) Theme.accent else Theme.line, RoundedCornerShape(17.dp))
                    .clickable { editingCustom = !editingCustom }
                    .padding(horizontal = 12.dp),
                contentAlignment = Alignment.Center,
            ) { Text("+ Custom", fontSize = 13.sp, color = if (editingCustom) Theme.accent else Theme.text) }
        }
        if (editingCustom) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Box(Modifier.weight(1f)) { FormField(custom, { custom = it.take(12) }, "Custom emoji") }
                TextButton(
                    onClick = {
                        onPick(custom.trim().ifEmpty { null })
                        editingCustom = false
                    },
                    enabled = custom.trim() != current.orEmpty(),
                ) { Text("Set") }
                TextButton(onClick = { custom = current.orEmpty(); editingCustom = false }) { Text("Cancel") }
            }
        }
    }
}

/** Revocable invite links management under Space settings → People (for owners & admins). */
@Composable
private fun VaultInviteLinksSection(vault: Vault) {
    val model = LocalModel.current
    val context = LocalContext.current
    var links by remember(vault.id) { mutableStateOf<List<dev.notesapp.core.VaultInviteLink>>(emptyList()) }
    var creating by remember(vault.id) { mutableStateOf(false) }
    var role by remember(vault.id) { mutableStateOf("editor") }
    var expiresDays by remember(vault.id) { mutableStateOf<Int?>(7) }
    var maxUses by remember(vault.id) { mutableStateOf<Int?>(null) }
    var allowAnonymous by remember(vault.id) { mutableStateOf(false) }
    var busy by remember(vault.id) { mutableStateOf(false) }

    LaunchedEffect(vault.id) {
        runCatching { model.api.vaultInviteLinks(vault.id) }.onSuccess { links = it }
    }

    val expiryOptions = listOf(null to "Never", 1 to "1 day", 7 to "7 days", 30 to "30 days")
    val useOptions = listOf(null to "Unlimited", 1 to "1 use", 5 to "5 uses", 25 to "25 uses")

    FormSection("Invite links", "Anyone with an active link can join this space${if (vault.isEncrypted) " (encrypted spaces still require a PIN and your approval)" else ""}.") {
        if (creating) {
            ChoiceRow("Link role", if (role == "editor") "Can edit" else "Can view") { close ->
                MenuCheck("Can edit", role == "editor") { role = "editor"; close() }
                MenuCheck("Can view", role == "viewer") { role = "viewer"; close() }
            }
            ChoiceRow("Expires", expiryOptions.firstOrNull { it.first == expiresDays }?.second ?: "Never") { close ->
                for ((days, label) in expiryOptions) MenuCheck(label, expiresDays == days) { expiresDays = days; close() }
            }
            ChoiceRow("Max uses", useOptions.firstOrNull { it.first == maxUses }?.second ?: "Unlimited") { close ->
                for ((uses, label) in useOptions) MenuCheck(label, maxUses == uses) { maxUses = uses; close() }
            }
            if (!vault.isEncrypted) {
                SwitchRow("Allow joining anonymously", allowAnonymous) { allowAnonymous = it }
                FormText("Anonymous members pick a per-space alias (e.g. Blue Otter) so their real name, email, and avatar stay hidden.")
            }
            FormActions(
                confirm = if (busy) "Creating…" else "Create link",
                enabled = !busy,
                onCancel = { creating = false },
                onConfirm = {
                    busy = true
                    model.scope.launch {
                        try {
                            val res = model.api.createVaultInviteLink(vault.id, role, expiresDays, maxUses, allowAnonymous && !vault.isEncrypted)
                            links = res.links
                            creating = false
                            val url = model.api.joinLink(res.link.token)
                            copyToClipboard(context, url, "Invite link")
                            model.say("Invite link created and copied")
                        } catch (_: Exception) {
                            model.say("Couldn't create invite link.")
                        } finally {
                            busy = false
                        }
                    }
                },
            )
        } else {
            FormButton("Create invite link") { creating = true }
        }
        for (link in links) {
            FormDivider()
            val roleLabel = if (link.role == "editor") "Can edit" else "Can view"
            val anonLabel = if (link.allowAnonymous) " · Anonymous allowed" else ""
            val usesLabel = link.maxUses?.let { "${link.useCount}/$it uses" } ?: "${link.useCount} ${if (link.useCount == 1) "use" else "uses"}"
            val expLabel = link.expiresAt?.let { " · Expires ${formatMillis(it)}" } ?: ""
            FormRow("$roleLabel$anonLabel", "$usesLabel$expLabel") {
                TextButton(onClick = {
                    copyToClipboard(context, model.api.joinLink(link.token), "Invite link")
                    model.say("Invite link copied")
                }) { Text("Copy") }
                TextButton(onClick = {
                    model.scope.launch {
                        runCatching { model.api.revokeVaultInviteLink(vault.id, link.token) }
                            .onSuccess { links = it; model.say("Invite link revoked") }
                            .onFailure { model.say("Couldn't revoke link.") }
                    }
                }) { Text("Revoke", color = Theme.alert) }
            }
        }
    }
}

/** Preview + accept dialog for joining a shared space via `/join/<token>` link (including anonymous alias mode). */
@Composable
fun JoinInviteDialog(initialToken: String, onDismiss: () -> Unit) {
    val model = LocalModel.current
    var input by remember(initialToken) { mutableStateOf(initialToken) }
    var preview by remember(initialToken) { mutableStateOf<dev.notesapp.core.InviteLinkPreview?>(null) }
    var loading by remember(initialToken) { mutableStateOf(false) }
    var joining by remember(initialToken) { mutableStateOf(false) }
    var error by remember(initialToken) { mutableStateOf<String?>(null) }
    var anonymous by remember(initialToken) { mutableStateOf(false) }
    var alias by remember(initialToken) { mutableStateOf("") }

    fun loadPreview(raw: String) {
        val tok = dev.notesapp.core.Aliases.parseJoinToken(raw)
        if (tok == null) {
            error = "Paste a valid space invite link or token."
            return
        }
        loading = true
        error = null
        model.scope.launch {
            try {
                val p = model.api.previewInviteLink(tok)
                preview = p
                alias = p.suggestedAlias.orEmpty()
                anonymous = false
            } catch (e: Exception) {
                error = e.message ?: "This invite link could not be opened."
                preview = null
            } finally {
                loading = false
            }
        }
    }

    LaunchedEffect(initialToken) {
        if (initialToken.isNotBlank()) loadPreview(initialToken)
    }

    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text(preview?.vaultName ?: "Join shared space", fontSize = 18.sp, fontWeight = FontWeight.SemiBold) },
        text = {
            Column(Modifier.verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                val p = preview
                if (p == null) {
                    Text("Paste an invite link from a space admin to preview and join.", fontSize = 13.sp, color = Theme.muted)
                    FormField(input, { input = it; error = null }, "https://…/join/…")
                    if (loading) {
                        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            CircularProgressIndicator(Modifier.size(16.dp), strokeWidth = 2.dp)
                            Text("Checking invite link…", fontSize = 13.sp, color = Theme.muted)
                        }
                    }
                    error?.let { Text(it, fontSize = 13.sp, color = Theme.alert) }
                } else {
                    val roleDesc = if (p.role == "editor") "editor (can write)" else "viewer (read and comment)"
                    Text("Invited by ${p.inviterName} as $roleDesc · ${p.membersCount} ${if (p.membersCount == 1) "member" else "members"}.", fontSize = 14.sp, color = Theme.text)
                    if (p.encrypted) {
                        Text("This space is end-to-end encrypted. After joining, set a PIN and wait for the owner to approve your key.", fontSize = 12.5.sp, color = Theme.muted)
                    } else if (p.membersNeedPin) {
                        Text("Members of this space set a PIN before viewing it.", fontSize = 12.5.sp, color = Theme.muted)
                    }
                    if (p.allowAnonymous && !p.encrypted) {
                        SwitchRow("Join anonymously", anonymous) { anonymous = it }
                        if (anonymous) {
                            FormField(alias, { alias = it.take(dev.notesapp.core.Aliases.MAX_ALIAS_LENGTH) }, "Alias (e.g. Blue Otter)")
                            Text("Other members will only see this alias and never your real name, email, or photo.", fontSize = 12.sp, color = Theme.muted)
                        }
                    }
                    error?.let { Text(it, fontSize = 13.sp, color = Theme.alert) }
                }
            }
        },
        confirmButton = {
            val p = preview
            if (p == null) {
                Button(onClick = { loadPreview(input) }, enabled = !loading && input.isNotBlank()) { Text("Continue") }
            } else {
                val aliasOk = !anonymous || alias.isBlank() || dev.notesapp.core.Aliases.normalizeAlias(alias) != null
                Button(
                    enabled = !joining && aliasOk,
                    onClick = {
                        val tok = dev.notesapp.core.Aliases.parseJoinToken(input) ?: return@Button
                        joining = true
                        error = null
                        model.scope.launch {
                            try {
                                val res = model.api.acceptInviteLink(tok, anonymous = anonymous, alias = if (anonymous) alias.trim().ifEmpty { null } else null)
                                model.sync?.sync()
                                model.refresh()
                                val joinedVault = model.vault(res.vaultId)
                                val msg = when {
                                    res.alreadyMember -> "You’re already in “${res.vaultName}”"
                                    res.anonymous == true && !res.alias.isNullOrBlank() -> "Joined “${res.vaultName}” as ${res.alias}"
                                    else -> "Joined “${res.vaultName}”"
                                }
                                model.say(msg)
                                if (joinedVault != null) {
                                    model.page = Page.forSpace(joinedVault, joinedVault.id in model.lockedVaults)
                                }
                                onDismiss()
                            } catch (e: Exception) {
                                error = e.message ?: "Could not join this space."
                            } finally {
                                joining = false
                            }
                        }
                    },
                ) { Text(if (joining) "Joining…" else "Join space") }
            }
        },
        dismissButton = { TextButton(onClick = onDismiss) { Text("Cancel") } },
    )
}

