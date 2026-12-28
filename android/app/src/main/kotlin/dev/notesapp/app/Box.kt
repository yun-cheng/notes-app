package dev.notesapp.app

import dev.notesapp.core.isWritableTarget
import androidx.compose.material.icons.outlined.MoreVert

import dev.notesapp.core.label
import dev.notesapp.core.word
import androidx.compose.material.icons.outlined.Repeat
import androidx.compose.material.icons.outlined.Schedule
import androidx.compose.material.icons.outlined.Add
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.material.icons.automirrored.outlined.Forward
import androidx.compose.material.icons.automirrored.outlined.Label
import androidx.compose.material.icons.outlined.Archive
import androidx.compose.material.icons.outlined.CalendarMonth
import androidx.compose.material.icons.outlined.ContentCopy
import androidx.compose.material.icons.outlined.Delete
import androidx.compose.material.icons.outlined.Description
import androidx.compose.material.icons.outlined.HourglassEmpty
import androidx.compose.material.icons.outlined.Layers
import dev.notesapp.core.DateKey
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.content.consume
import androidx.compose.foundation.content.contentReceiver
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.input.TextFieldLineLimits
import androidx.compose.foundation.text.input.TextFieldState
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.filter
import kotlinx.coroutines.withContext
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.ArrowUpward
import androidx.compose.material.icons.outlined.AttachFile
import androidx.compose.material.icons.outlined.CheckBox
import androidx.compose.material.icons.outlined.CheckCircle
import androidx.compose.material.icons.outlined.Close
import androidx.compose.material.icons.outlined.HourglassBottom
import androidx.compose.material.icons.outlined.LocationOn
import androidx.compose.material.icons.outlined.Map
import androidx.compose.material.icons.outlined.Mood
import androidx.compose.material.icons.outlined.MyLocation
import androidx.compose.material.icons.outlined.NotificationsOff
import androidx.compose.material.icons.outlined.Person
import androidx.compose.material.icons.outlined.Photo
import androidx.compose.material.icons.outlined.PushPin
import androidx.compose.material.icons.outlined.RadioButtonUnchecked
import androidx.compose.material.icons.outlined.Visibility
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.material.icons.outlined.CheckBox
import androidx.compose.material.icons.automirrored.outlined.FormatListBulleted
import androidx.compose.material.icons.outlined.FormatListNumbered
import androidx.compose.material.icons.outlined.FormatQuote
import androidx.compose.material.icons.outlined.Mic
import androidx.compose.material.icons.outlined.Title
import androidx.compose.material.icons.outlined.Translate
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.notesapp.core.Card
import dev.notesapp.core.CardLocation
import dev.notesapp.core.CardReply
import dev.notesapp.core.CardType
import dev.notesapp.core.Doc
import dev.notesapp.core.Entry
import dev.notesapp.core.EntryParser
import dev.notesapp.core.MediaEntry
import dev.notesapp.core.TodoLines
import dev.notesapp.core.SaveOptions
import dev.notesapp.core.SaveResult
import dev.notesapp.core.StreamFilter
import dev.notesapp.core.Vault
import dev.notesapp.core.arr
import dev.notesapp.core.get
import dev.notesapp.core.stackPlan
import dev.notesapp.core.str
import dev.notesapp.core.tagsForAll
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonElement

private data class BoxPaste(val clip: PastedClip, val style: PasteStyle, val styles: List<PasteStyle>, val textSnapshot: String)

/**
 * The box at the foot of the journal, as the web app's `JournalBox`: `[]` makes a todo, `#tag` files it, `#diary`
 * sends it to the Diary vault, and `@fri @3pm @weekly` give a todo its date, time and repeat. Return is a new line and
 * the arrow saves. What's typed but not saved is kept as a draft, one for each view of the journal.
 */
@OptIn(ExperimentalFoundationApi::class)
@Composable
fun JournalBox(
    filter: StreamFilter,
    onSent: () -> Unit = {},
    typingVaultId: String? = null,
    telegramTypingVaultId: String? = null,
    members: List<dev.notesapp.core.SpaceMemberItem> = emptyList(),
    vaultAlias: String? = null,
) {
    val model = LocalModel.current
    // The web's name for this view's draft, so the box's draft follows the account to its other devices.
    val draftKey = filter.copy(sort = StreamFilter.Sort.Written).journalPath
    // Scope replyingTo to this space when inside a space; in cross-space views, require an unlocked writable target space.
    val activeReply = model.replyingTo?.takeIf { target ->
        val tv = target.card.vaultId
        tv !in model.lockedVaults && if (filter.vaultId != null) {
            tv == filter.vaultId || filter.vaultId in model.sharedInto[target.card.id].orEmpty()
        } else {
            model.vault(tv)?.isWritableTarget(model.lockedVaults) == true
        }
    }
    // Single resolved destination vault for drafts, encryption, cloud translation, auto-delete, attachments, live location, and send.
    val effectiveVaultId = filter.vaultId ?: activeReply?.card?.vaultId
    val targetVault = effectiveVaultId ?: model.quickNotesVault?.id ?: ""
    val currentTargetVault by androidx.compose.runtime.rememberUpdatedState(targetVault)
    val targetVaultObj = model.vault(targetVault)
    // A draft bound for a private, encrypted, or unresolved vault stays on this device (fail-closed).
    val encrypted = targetVaultObj == null || targetVaultObj.isEncrypted || targetVaultObj.isPrivate
    val allowCloudTranslate = targetVaultObj?.allowsCloudTranslate == true && targetVault !in model.lockedVaults
    val trRev = Translations.revision
    val spaceTrCfg = remember(targetVault, trRev) { Translations.configFor(targetVault) }
    var sendPreview by remember(targetVault) { mutableStateOf<Pair<String, dev.notesapp.core.TranslationEngine?>?>(null) }
    var previewingSend by remember(targetVault) { mutableStateOf(false) }
    val effectiveSendTarget = remember(targetVault, spaceTrCfg.sendEnabled, spaceTrCfg.to, spaceTrCfg.sendTo, model.index, activeReply?.card?.id, trRev) {
        if (spaceTrCfg.sendTo != dev.notesapp.core.TranslationCore.SEND_LANG_AUTO) {
            dev.notesapp.core.InferredSendLanguage(spaceTrCfg.sendTo, inferred = false, source = "manual")
        } else if (!spaceTrCfg.sendEnabled) {
            dev.notesapp.core.InferredSendLanguage(dev.notesapp.core.TranslationCore.defaultSendLanguage(spaceTrCfg.to), inferred = false, source = "fallback")
        } else {
            val spaceCards = model.index.live.filter { it.vaultId == targetVault && it.isEntry && !it.archived && !it.template }
            dev.notesapp.core.TranslationCore.inferSendLanguage(
                cards = spaceCards,
                replyToId = activeReply?.card?.id,
                accountId = model.accountId,
                myAliasId = targetVaultObj?.my_alias_id,
                readingTo = spaceTrCfg.to,
                detectedFrom = { Translations.detectedFromOf(it) },
                fallback = dev.notesapp.core.TranslationCore.defaultSendLanguage(spaceTrCfg.to),
                titleOf = model.index.titleOf,
            )
        }
    }
    // What the box starts with: a checkbox where the journal shows todos, as the web's.
    val start = if (filter.effectiveType == StreamFilter.EntryType.todo) TodoLines.BOX else ""
    val textState = remember(draftKey) { TextFieldState(Drafts.get("journal", draftKey)?.let(Drafts::text) ?: start) }
    val text = textState.text.toString()
    fun setText(next: String) {
        textState.edit { replace(0, length, next) }
    }
    val todos = TodoLines.isTodo(text, textState.selection.end.coerceIn(0, text.length))
    var previousText by remember(draftKey) { mutableStateOf(text) }
    var ignoringImageUrl by remember(draftKey) { mutableStateOf<String?>(null) }
    var pastedBox by remember(draftKey) { mutableStateOf<BoxPaste?>(null) }
    var unlock by remember { mutableStateOf<Vault?>(null) }
    var focused by remember { mutableStateOf(false) }
    val attached = remember(targetVault, draftKey) { mutableStateListOf<JsonElement>() }
    val linkedEntries = remember(draftKey) { mutableStateMapOf<String, Pair<String, String>>() }
    val focus = remember { FocusRequester() }
    val context = LocalContext.current
    var stagedMedia by remember(targetVault, draftKey) { mutableStateOf<List<StagedMediaDraft>>(emptyList()) }
    var sending by remember(targetVault, draftKey) { mutableStateOf(false) }
    var sendMenuOpen by remember(targetVault, draftKey) { mutableStateOf(false) }
    var sendDialogMode by remember(targetVault, draftKey) { mutableStateOf<String?>(null) } // "schedule" | "send-remind"
    var pendingReminderAfterUnlock by remember(draftKey) { mutableStateOf<ReminderPickResult?>(null) }
    var pendingSilentAfterUnlock by remember(draftKey) { mutableStateOf(false) }
    var disappearSeconds by remember(draftKey) { mutableStateOf(0) }
    var viewOnce by remember(draftKey) { mutableStateOf(false) }
    var disappearDialogOpen by remember(draftKey) { mutableStateOf(false) }
    var liveLocDialogOpen by remember(draftKey) { mutableStateOf(false) }
    var pendingLiveMinutes by remember(draftKey) { mutableStateOf<Int?>(null) }
    var pickerOpen by remember(draftKey) { mutableStateOf(false) }
    var sendingStaged by remember { mutableStateOf(false) }
    var sendProgress by remember { mutableStateOf<Pair<Int, Int>?>(null) }
    var recordNow by remember { mutableStateOf(0) }
    val recording = remember { VoiceRecording() }
    var location by remember(draftKey) { mutableStateOf<CardLocation?>(null) }
    val locator = rememberLocationRequester { location = it }
    val liveLocator = rememberLocationRequester(named = true) { loc ->
        val mins = pendingLiveMinutes
        pendingLiveMinutes = null
        if (mins == null || mins <= 0) return@rememberLocationRequester
        val vid = targetVault.trim()
        if (vid.isEmpty()) return@rememberLocationRequester
        if (vid in model.lockedVaults) {
            model.say("Unlock the space first.")
            return@rememberLocationRequester
        }
        val now = System.currentTimeMillis()
        val expiresAt = now + mins * 60_000L
        val live = dev.notesapp.core.LiveLocation(expiresAt = expiresAt, active = true, updatedAt = now)
        val reply = activeReply?.let { CardReply.of(it.card, it.quote) }
        val vaultAutoDel = model.vault(vid)?.chat?.autoDeleteSeconds?.takeIf { it > 0 }?.let { now + it * 1000L }
        val perEntryExp = disappearSeconds.takeIf { it > 0 }?.let { now + it * 1000L }
        val finalExp = listOfNotNull(vaultAutoDel, perEntryExp).minOrNull()
        val opts = SaveOptions.journal(filter, model.today, location = loc, replyTo = reply)
            .let { o -> if (effectiveVaultId != null) o.copy(vaultId = effectiveVaultId) else o }
            .copy(
                expiresAt = finalExp,
                liveLocation = live,
            )
        val liveEntry = Entry(Entry.Kind.note, title = "", content = Doc.empty, tags = emptyList())
        model.scope.launch {
            when (val r = model.save(listOf(liveEntry), opts)) {
                is SaveResult.Saved -> {
                    val cardId = r.ids.lastOrNull()
                    if (cardId != null) {
                        LiveLocationManager.start(cardId, vid, expiresAt, context, model)
                        model.lastSaved = cardId
                    }
                    model.caughtUp()
                    model.say("Sharing live location for ${dev.notesapp.core.VaultChatSettings.formatDuration(mins * 60)}")
                    onSent()
                }
                is SaveResult.Unlock -> unlock = model.vault(r.vaultId)
                SaveResult.Nothing -> {}
            }
        }
    }
    // Picking where it's written on a map, instead of where the device is.
    var placing by remember { mutableStateOf(false) }
    if (placing) PlacePicker("written", location?.place, { placing = false }) { p -> location = p?.let { CardLocation(it.lat, it.lng) } }
    val pickers = rememberAttachmentPickers(targetVault) { attached.add(it) }

    fun shortCaptionForSheet(): String? {
        if (attached.isNotEmpty()) return null
        val trimmed = text.trim()
        if (trimmed.isEmpty()) return ""
        if ("#" in trimmed || "@" in trimmed || TodoLines.startsTodo(trimmed)) return null
        return Drafts.doc(trimmed)?.let { MediaEntry.extractShortCaption(it) }
    }

    var stagedConsumedDraft by remember(draftKey) { mutableStateOf<String?>(null) }
    LaunchedEffect(stagedMedia.isEmpty()) {
        if (stagedMedia.isEmpty()) stagedConsumedDraft = null
    }

    val stageVisuals = androidx.activity.compose.rememberLauncherForActivityResult(
        androidx.activity.result.contract.ActivityResultContracts.PickMultipleVisualMedia(),
    ) { uris ->
        if (uris.isEmpty()) return@rememberLauncherForActivityResult
        val cap = shortCaptionForSheet()
        if (cap == null && stagedMedia.isEmpty()) {
            pickers.addUris(uris)
            return@rememberLauncherForActivityResult
        }
        val boxTextAtStage = text
        val expectedAccount = model.accountId
        val expectedVault = targetVault
        val hadStaged = stagedMedia.isNotEmpty()
        model.scope.launch {
            val raw = uris.mapIndexedNotNull { i, uri ->
                readVisualUri(context, uri, if (!hadStaged && i == 0) (cap ?: "") else "")
            }
            if (model.accountId != expectedAccount || currentTargetVault != expectedVault) return@launch
            val added = pairStagedDrafts(raw)
            if (added.isNotEmpty()) {
                if (stagedMedia.isEmpty() && !cap.isNullOrEmpty()) stagedConsumedDraft = boxTextAtStage
                stagedMedia = stagedMedia + added
            }
        }
    }

    fun pickPhotos() {
        if (stagedMedia.isNotEmpty() || shortCaptionForSheet() != null) {
            stageVisuals.launch(androidx.activity.result.PickVisualMediaRequest(androidx.activity.result.contract.ActivityResultContracts.PickVisualMedia.ImageAndVideo))
        } else {
            pickers.photos()
        }
    }

    fun currentReply(): Pair<ReplyTarget?, CardReply?> {
        val target = activeReply
        return target to target?.let { CardReply.of(it.card, it.quote) }
    }

    var typingActive by remember(typingVaultId, telegramTypingVaultId) { mutableStateOf(false) }
    var lastTypingSentAt by remember(typingVaultId, telegramTypingVaultId) { mutableStateOf(0L) }
    var typingClearJob by remember(typingVaultId, telegramTypingVaultId) { mutableStateOf<kotlinx.coroutines.Job?>(null) }

    fun stopTyping() {
        typingClearJob?.cancel()
        typingClearJob = null
        if (!typingActive) return
        typingActive = false
        typingVaultId?.let { model.sendVaultTyping(it, false) }
        telegramTypingVaultId?.let { TelegramLiveService.setTyping(model, it, false) }
    }

    fun noteTyping(hasText: Boolean) {
        if ((typingVaultId == null && telegramTypingVaultId == null) || !hasText) {
            stopTyping()
            return
        }
        typingClearJob?.cancel()
        typingClearJob = model.scope.launch {
            kotlinx.coroutines.delay(6_500L)
            stopTyping()
        }
        val now = System.currentTimeMillis()
        if (!typingActive || now - lastTypingSentAt >= 5_000L) {
            typingActive = true
            lastTypingSentAt = now
            typingVaultId?.let { model.sendVaultTyping(it, true) }
            telegramTypingVaultId?.let { TelegramLiveService.setTyping(model, it, true) }
        }
    }

    DisposableEffect(typingVaultId, telegramTypingVaultId) {
        onDispose { stopTyping() }
    }

    fun clearDraftAfterSend(
        expectedText: String?,
        sentLocation: CardLocation?,
        replyTarget: ReplyTarget?,
        sentAttachmentIds: Set<String> = emptySet(),
        clearText: Boolean = true,
        sentDisappearSeconds: Int? = null,
        sentViewOnce: Boolean? = null,
    ) {
        if (clearText && (expectedText == null || textState.text.toString() == expectedText)) {
            previousText = start
            pastedBox = null
            linkedEntries.clear()
            setText(start)
            Drafts.set("journal", draftKey, null)
        }
        if (location == sentLocation) location = null
        if (model.replyingTo?.card?.id == replyTarget?.card?.id) model.replyingTo = null
        if (sentAttachmentIds.isNotEmpty()) {
            attached.removeAll { it["attrs"]["id"].str in sentAttachmentIds }
        }
        if (sentDisappearSeconds == null || disappearSeconds == sentDisappearSeconds) disappearSeconds = 0
        if (sentViewOnce == null || viewOnce == sentViewOnce) viewOnce = false
        stopTyping()
        onSent()
    }

    fun sendStagedMedia(drafts: List<StagedMediaDraft>, mediaOpts: MediaSendOptions = MediaSendOptions()) {
        if (drafts.isEmpty() || sendingStaged) return
        sendingStaged = true
        sendProgress = 0 to drafts.size
        val (target, reply) = currentReply()
        val loc = location
        val sentDisappear = disappearSeconds
        val sentVo = viewOnce
        val consumedDraft = stagedConsumedDraft
        val destVaultId = effectiveVaultId
        val mediaTargetVault = destVaultId ?: targetVault
        val exp = mediaOpts.disappearSeconds.takeIf { it > 0 }?.let { System.currentTimeMillis() + it * 1000L }
        model.scope.launch {
            try {
                val ready = mutableListOf<Triple<String, JsonElement, String>>()
                drafts.forEachIndexed { i, d ->
                    runCatching {
                        ready.add(Triple(if (d.isVideo) "video" else "photo", addStaged(context, d, mediaTargetVault, model, skipVision = mediaOpts.viewOnce), d.caption))
                    }.onFailure { model.say(it.message ?: "That couldn't be added.") }
                    sendProgress = (i + 1) to drafts.size
                }
                if (ready.isNotEmpty()) {
                    val ids = model.savePureMedia(
                        items = ready,
                        vaultId = destVaultId,
                        tags = listOfNotNull(filter.tagId),
                        replyTo = reply,
                        location = loc,
                        toastPrefix = "Sent",
                        silent = mediaOpts.silent,
                        expiresAt = exp,
                        viewOnce = mediaOpts.viewOnce,
                    )
                    if (ids.isNotEmpty()) {
                        clearDraftAfterSend(
                            expectedText = consumedDraft,
                            sentLocation = loc,
                            replyTarget = target,
                            clearText = consumedDraft != null,
                            sentDisappearSeconds = sentDisappear,
                            sentViewOnce = sentVo,
                        )
                        stagedConsumedDraft = null
                        stagedMedia = emptyList()
                        // Not waited for: the box is free again meanwhile.
                        model.scope.launch { Attachments.tellKept(ready.map { it.second }, mediaTargetVault, model, sent = true) }
                    }
                }
            } finally {
                sendingStaged = false
                sendProgress = null
            }
        }
    }
    // Gone from the page while recording: thrown away, as on the web.
    DisposableEffect(Unit) { onDispose { recording.finish(false) } }

    fun restoreImageUrl(url: String, fallback: String?, expectedAfterStrip: String?) {
        ignoringImageUrl = url
        val current = textState.text.toString()
        val next = when {
            expectedAfterStrip != null && fallback != null && current == expectedAfterStrip -> fallback
            TodoLines.isBlank(current) -> url
            current.endsWith('\n') -> current + url
            else -> "$current\n$url"
        }
        setText(next)
    }

    fun addImageUrl(url: String, fallback: String? = null, expectedAfterStrip: String? = null) {
        val expectedAccount = model.accountId
        val expectedVault = targetVault
        val apiClient = model.api
        model.scope.launch {
            try {
                val inline = Doc.decodeDataImage(url)
                if (inline == null && (encrypted || dev.notesapp.core.ShortMediaLink.isDestructiveUrl(url))) {
                    if (fallback != null || expectedAfterStrip != null) restoreImageUrl(url, fallback, expectedAfterStrip)
                    return@launch
                }
                val data = inline ?: withContext(Dispatchers.IO) { apiClient.fetchPicture(url) }
                if (model.accountId != expectedAccount || currentTargetVault != expectedVault) return@launch
                val node = Attachments.addPhoto(data, expectedVault, model)
                if (model.accountId != expectedAccount || currentTargetVault != expectedVault) return@launch
                attached.add(node)
                Attachments.tellKept(listOf(node), expectedVault, model)
            } catch (e: kotlinx.coroutines.CancellationException) {
                throw e
            } catch (e: Exception) {
                if (model.accountId != expectedAccount || currentTargetVault != expectedVault) return@launch
                model.say(e.message ?: "That picture couldn't be brought in.")
                if (fallback != null || expectedAfterStrip != null) restoreImageUrl(url, fallback, expectedAfterStrip)
            }
        }
    }

    // Consume focus requests once so returning to this screen does not re-open the keyboard.
    LaunchedEffect(model) {
        snapshotFlow { model.focusBox }.filter { it > 0 }.collect {
            model.focusBox = 0
            runCatching { focus.requestFocus() }
        }
    }
    LaunchedEffect(model.replyingTo?.card?.id, model.replyingTo?.quote) { if (model.replyingTo != null) runCatching { focus.requestFocus() } }
    LaunchedEffect(model.sharedText, model.sharedUris) {
        val uris = model.sharedUris
        if (uris.isNotEmpty()) {
            model.sharedUris = emptyList()
            val (visuals, files) = withContext(Dispatchers.IO) {
                uris.partition { isVisualMediaMime(resolveUriMime(context, it)) }
            }
            val sharedCaption = model.sharedText?.trim()?.takeIf { it.isNotEmpty() }
            val sheetCap = when {
                files.isNotEmpty() -> null
                sharedCaption != null -> {
                    if ("#" in sharedCaption || "@" in sharedCaption || TodoLines.startsTodo(sharedCaption)) null
                    else Drafts.doc(sharedCaption)?.let { MediaEntry.extractShortCaption(it) }
                }
                else -> shortCaptionForSheet()
            }
            if (visuals.isNotEmpty() && files.isEmpty() && (stagedMedia.isNotEmpty() || sheetCap != null)) {
                val raw = visuals.mapIndexedNotNull { i, uri ->
                    readVisualUri(context, uri, if (stagedMedia.isEmpty() && i == 0) (sheetCap ?: "") else "", copy = true)
                }
                val added = pairStagedDrafts(raw)
                if (added.isNotEmpty()) {
                    if (sharedCaption != null && sheetCap != null) model.sharedText = null
                    else if (sharedCaption == null && stagedMedia.isEmpty() && !sheetCap.isNullOrEmpty()) stagedConsumedDraft = text
                    stagedMedia = stagedMedia + added
                } else {
                    model.say("That couldn't be added.")
                }
            } else {
                pickers.addUris(uris)
            }
        }
        model.sharedText?.let { shared ->
            model.sharedText = null
            val url = Doc.standaloneImageUrl(shared)
            if (url != null && (!encrypted || url.startsWith("data:", ignoreCase = true))) {
                addImageUrl(url, fallback = if (TodoLines.isBlank(text)) text + shared else "$text\n$shared")
            } else {
                setText(if (TodoLines.isBlank(text)) text + shared else "$text\n$shared")
            }
        }
    }
    LaunchedEffect(Drafts.arrived["journal:$draftKey"]) {
        // From another device: taken in while the box here is empty.
        if (TodoLines.isBlank(text)) Drafts.get("journal", draftKey)?.let { setText(Drafts.text(it)) }
    }
    LaunchedEffect(text) {
        if (text != previousText) {
            val found = Doc.extractInsertedImageUrl(previousText, text)
            if (found != null && (!encrypted || found.first.startsWith("data:", ignoreCase = true))) {
                if (ignoringImageUrl == found.first) {
                    ignoringImageUrl = null
                } else {
                    val originalNew = text
                    previousText = found.second
                    setText(found.second)
                    Drafts.set("journal", draftKey, Drafts.doc(found.second), onlyHere = encrypted)
                    addImageUrl(found.first, fallback = originalNew, expectedAfterStrip = found.second)
                    return@LaunchedEffect
                }
            }
            if (pastedBox != null && pastedBox?.textSnapshot != text) pastedBox = null
            if (pastedBox == null && TodoLines.isBlank(previousText) && text.length - previousText.length >= 2) {
                val clip = PastedClip(text, null)
                val style = PasteStyle.chosen
                val styles = clip.distinct(style)
                if (styles.size > 1) pastedBox = BoxPaste(clip, style, styles, text)
            }
            previousText = text
            Drafts.set("journal", draftKey, Drafts.doc(text), onlyHere = encrypted)
            noteTyping(!TodoLines.isBlank(text))
        }
    }

    LaunchedEffect(text, spaceTrCfg.sendTo, spaceTrCfg.sendEnabled) {
        sendPreview = null
    }

    fun parseComposerEntries(
        typed: String,
        pasteChoice: BoxPaste?,
        added: List<JsonElement>,
        loc: CardLocation?,
        boxAlone: Boolean,
    ): List<Entry> {
        var entries = if (pasteChoice != null) {
            val doc = when (pasteChoice.style) {
                PasteStyle.plain -> PastedClip.plainDoc(typed)
                PasteStyle.markdown -> dev.notesapp.core.MarkdownImport.doc(typed)
                PasteStyle.rich -> pasteChoice.clip.rich?.let { dev.notesapp.core.DocText(it).doc() } ?: PastedClip.plainDoc(typed)
            }
            EntryParser.entries(doc, model.today)
        } else {
            EntryParser.parseEntries(if (boxAlone && added.isNotEmpty()) "[] Photo" else TodoLines.marks(typed), model.today)
        }
        if (added.isNotEmpty()) {
            entries = if (entries.isEmpty()) EntryParser.entries(Doc.of(added), model.today)
            else {
                val last = entries.last()
                val words = last.content["content"].arr.orEmpty().filterNot { it["type"].str == "paragraph" && it["content"] == null }
                entries.dropLast(1) + last.copy(content = Doc.of(words + added))
            }
        }
        if (entries.isNotEmpty() && typed.contains("[[")) {
            val byTitle = model.index.live
                .filter { it.isEntry && !it.archived && !it.template }
                .sortedBy { it.updatedAt }
                .associate { it.displayTitle.lowercase() to (it.id to it.displayTitle) }
            entries = entries.map { e ->
                e.copy(content = Doc.resolveCardLinks(e.content) { name ->
                    val key = name.lowercase()
                    linkedEntries[key] ?: byTitle[key]
                })
            }
        }
        if (entries.isEmpty() && loc != null) {
            entries = listOf(
                if (boxAlone) Entry(Entry.Kind.todo, title = loc.displayName, content = Doc.empty, tags = emptyList())
                else Entry(Entry.Kind.note, title = "", content = Doc.empty, tags = emptyList()),
            )
        }
        return entries
    }

    suspend fun attachReminderAfterSave(cardId: String, pick: ReminderPickResult) {
        val savedCard = model.card(cardId)
        val vid = savedCard?.vaultId ?: targetVault
        val v = model.vault(vid)
        val title = if (v?.isEncrypted == true) "" else savedCard?.displayTitle.orEmpty()
        runCatching {
            model.entryReminders.setReminder(
                cardId = cardId,
                vaultId = vid,
                remindAt = pick.at,
                scope = pick.scope,
                title = title,
            )
            Reminders.saySet("Sent · Reminder ${dev.notesapp.core.EntryReminders.formatReminderTime(pick.at)}", model)
        }.onFailure { model.say(it.message ?: "Sent, but couldn’t set reminder.") }
    }

    fun send(skipTranslate: Boolean = false, afterSavedReminder: ReminderPickResult? = null, silent: Boolean = false) {
        if (sending) return
        val typed = text
        val pasteChoice = pastedBox?.takeIf { it.textSnapshot == typed }
        val added = Transcriber.fill(attached.toList())
        val loc = location
        if (TodoLines.isBlank(typed) && added.isEmpty() && loc == null) return
        val nowMs = System.currentTimeMillis()
        val vaultAutoDel = targetVaultObj?.chat?.autoDeleteSeconds?.takeIf { it > 0 }?.let { nowMs + it * 1000L }
        val sentDisappear = disappearSeconds
        val perEntryExp = sentDisappear.takeIf { it > 0 }?.let { nowMs + it * 1000L }
        val effectiveExp = listOfNotNull(vaultAutoDel, perEntryExp).minOrNull()
        val isViewOnce = viewOnce
        val wordsTrim = typed.trim()
        // An empty checkbox: what's added with it is a todo.
        val boxAlone = TodoLines.isBlank(typed) && TodoLines.startsTodo(wordsTrim)
        // Pure media fast path for a single voice message / file / photo / video with empty or short caption.
        if (added.size == 1 && "#" !in wordsTrim && "@" !in wordsTrim && !TodoLines.startsTodo(wordsTrim) && (!spaceTrCfg.sendEnabled || skipTranslate || wordsTrim.isEmpty())) {
            val kind = MediaEntry.detectPureMediaKind(Doc.of(added))
            val cap = if (wordsTrim.isEmpty()) "" else Drafts.doc(wordsTrim)?.let { MediaEntry.extractShortCaption(it) }
            if (kind != null && cap != null) {
                val (target, reply) = currentReply()
                sending = true
                model.scope.launch {
                    try {
                        val ids = model.savePureMedia(
                            items = listOf(Triple(kind, added[0], cap)),
                            vaultId = effectiveVaultId,
                            tags = listOfNotNull(filter.tagId),
                            replyTo = reply,
                            location = loc,
                            toastPrefix = "Sent",
                            silent = silent,
                            expiresAt = effectiveExp,
                            viewOnce = isViewOnce,
                        )
                        if (ids.isNotEmpty()) {
                            clearDraftAfterSend(
                                typed,
                                loc,
                                target,
                                added.mapNotNull { it["attrs"]["id"].str }.toSet(),
                                sentDisappearSeconds = sentDisappear,
                                sentViewOnce = isViewOnce,
                            )
                            if (afterSavedReminder != null) {
                                model.caughtUp()
                                attachReminderAfterSave(ids.last(), afterSavedReminder)
                            }
                        }
                    } finally {
                        sending = false
                    }
                }
                return
            }
        }
        // Photos and files go with the last entry written, as in the web's box, where they sit after the words; alone
        // they're a note of their own, or a todo named Photo.
        val entries = parseComposerEntries(typed, pasteChoice, added, loc, boxAlone)
        val (target, reply) = currentReply()
        val opts = SaveOptions.journal(filter, model.today, location = loc, replyTo = reply)
            .let { o -> if (effectiveVaultId != null) o.copy(vaultId = effectiveVaultId) else o }
            .copy(
                silent = silent,
                expiresAt = effectiveExp,
                viewOnce = isViewOnce,
            )
        val shouldTranslateSend = spaceTrCfg.sendEnabled && !skipTranslate && targetVault.isNotEmpty() && !isViewOnce
        val sendToLang = effectiveSendTarget.code
        sending = true
        model.scope.launch {
            try {
                var finalEntries = entries
                if (shouldTranslateSend) {
                    val out = ArrayList<Entry>(entries.size)
                    for (entry in entries) {
                        val pieces = dev.notesapp.core.TranslationCore.extractEntryTranslationPieces(entry, model.index.titleOf)
                        if (pieces == null) {
                            out.add(entry)
                            continue
                        }
                        val tr = Translations.translateDraftText(pieces, sendToLang, allowCloudTranslate, model)
                        when (tr.kind) {
                            "done" -> {
                                out.add(
                                    entry.copy(
                                        sentTranslation = dev.notesapp.core.SentTranslation(
                                            from = tr.from,
                                            to = tr.to,
                                            pieces = tr.pieces,
                                            source = pieces.joinToString("\n"),
                                            via = tr.via,
                                            sig = tr.sig,
                                        ),
                                    ),
                                )
                            }
                            "same" -> out.add(entry)
                            else -> {
                                val msg = if (tr.kind == "limit") {
                                    "Daily translation limit reached. Draft kept."
                                } else {
                                    "Couldn’t translate before sending. Draft kept."
                                }
                                model.toast = Toast(
                                    message = msg,
                                    undo = false,
                                    action = "Send as written" to { send(skipTranslate = true, afterSavedReminder = afterSavedReminder, silent = silent) },
                                )
                                return@launch
                            }
                        }
                    }
                    finalEntries = out
                }
                when (val r = model.save(finalEntries, opts)) {
                    is SaveResult.Saved -> {
                        sendPreview = null
                        clearDraftAfterSend(
                            typed,
                            loc,
                            target,
                            added.mapNotNull { it["attrs"]["id"].str }.toSet(),
                            sentDisappearSeconds = sentDisappear,
                            sentViewOnce = isViewOnce,
                        )
                        model.caughtUp()
                        val lastId = r.ids.lastOrNull()
                        model.lastSaved = lastId
                        if (afterSavedReminder != null && lastId != null) {
                            attachReminderAfterSave(lastId, afterSavedReminder)
                        }
                    }
                    is SaveResult.Unlock -> {
                        pendingReminderAfterUnlock = afterSavedReminder
                        pendingSilentAfterUnlock = silent
                        unlock = model.vault(r.vaultId)
                    }
                    SaveResult.Nothing -> {}
                }
            } finally {
                sending = false
            }
        }
    }

    LaunchedEffect(model.lockedVaults) {
        val v = unlock
        if (v != null && v.id !in model.lockedVaults) {
            unlock = null
            val rem = pendingReminderAfterUnlock
            val sil = pendingSilentAfterUnlock
            pendingReminderAfterUnlock = null
            pendingSilentAfterUnlock = false
            send(afterSavedReminder = rem, silent = sil)
        }
    }

    Box(Modifier.fillMaxWidth().background(Theme.bg).navigationBarsPadding().imePadding(), contentAlignment = Alignment.Center) {
        Column(Modifier.widthIn(max = 720.dp).fillMaxWidth().padding(horizontal = 16.dp, vertical = 8.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
            unlock?.let { UnlockView(it, Modifier.heightIn(max = 300.dp)) }
            // What's typed after a / that starts the last line, while the menu of things to add is open.
            val slash = text.substringAfterLast('\n').removePrefix(TodoLines.BOX).takeIf { it.startsWith("/") && ' ' !in it }?.drop(1)
            // `[[query` being typed at the cursor (or end of text) to link another entry.
            val wiki = if (slash == null) activeWikiLinkQuery(text, textState.selection.end.coerceIn(0, text.length)) else null
            val wikiOptions = remember(wiki?.query, model.index) {
                wiki?.let { cardLinkSuggestions(model, it.query) }.orEmpty()
            }
            if (wiki != null && wikiOptions.isNotEmpty()) {
                val items = wikiOptions.mapIndexed { i, opt -> TypeaheadItem("link:$i", opt.label, opt.hint, opt.icon, insert = "") }
                TypeaheadMenu("Link to entry", items) { pickedItem ->
                    val opt = wikiOptions.getOrNull(items.indexOf(pickedItem)) ?: return@TypeaheadMenu
                    val (targetId, targetTitle) = resolveCardLinkOption(model, opt, targetVault)
                    linkedEntries[targetTitle.lowercase()] = targetId to targetTitle
                    val inserted = "[[$targetTitle]] "
                    textState.edit {
                        replace(wiki.start, wiki.end, inserted)
                        selection = androidx.compose.ui.text.TextRange(wiki.start + inserted.length)
                    }
                    Drafts.set("journal", draftKey, Drafts.doc(textState.text.toString()), onlyHere = encrypted)
                }
            }
            // The `#`, `@`, or `:shortcode` word being typed at the end, for tags, mentions/dates, or emoji.
            val word = text.substringAfterLast(' ').substringAfterLast('\n').takeIf {
                slash == null && wiki == null && (it.startsWith("#") || it.startsWith("@") || (it.startsWith(":") && it.length >= 3 && !it.endsWith(":")))
            }
            val suggestions = word?.let { typeahead(model, it.first(), it.drop(1), targetVault, members) }.orEmpty()
            if (word != null && suggestions.isNotEmpty()) {
                val menuTitle = when {
                    word.startsWith("#") -> "Tags"
                    word.startsWith(":") -> "Emoji"
                    members.isNotEmpty() -> "Mention or due date"
                    else -> "Due date"
                }
                TypeaheadMenu(menuTitle, suggestions) { item ->
                    val next = text.dropLast(word.length) + item.insert
                    setText(next)
                    Drafts.set("journal", draftKey, Drafts.doc(next), onlyHere = encrypted)
                }
            }
            if (slash != null) SlashMenu(slash) { item ->
                val last = text.substringAfterLast('\n')
                val boxed = last.startsWith(TodoLines.BOX) && item.id != "todo"
                val next = text.substringBeforeLast('\n', "").let { if (text.contains('\n')) "$it\n" else "" } + (if (boxed) TodoLines.BOX else "") + (item.marker ?: "")
                setText(next)
                Drafts.set("journal", draftKey, Drafts.doc(next), onlyHere = encrypted)
                when (item.id) {
                    "photo" -> pickPhotos()
                    "file" -> pickers.files()
                    "voice" -> recordNow++
                    "location" -> locator.request()
                }
            }
            if (attached.isNotEmpty()) {
                Row(Modifier.horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                    attached.toList().forEach { node -> AttachedThumb(node, targetVault) { attached.remove(node) } }
                }
            }
            if (recording.isRecording) VoiceRecordingBar(recording)
            if (!vaultAlias.isNullOrBlank()) {
                Text(
                    "Posting as $vaultAlias",
                    Modifier.padding(horizontal = 4.dp),
                    fontSize = 11.5.sp,
                    color = Theme.muted,
                )
            }
            activeReply?.let { target ->
                val accent = Theme.accent
                Row(
                    Modifier
                        .fillMaxWidth()
                        .clip(RoundedCornerShape(10.dp))
                        .background(Theme.surface)
                        .border(1.dp, Theme.line, RoundedCornerShape(10.dp))
                        .drawBehind { drawLine(accent, Offset(0f, 0f), Offset(0f, size.height), strokeWidth = 3.dp.toPx()) }
                        .padding(start = 10.dp, end = 6.dp, top = 6.dp, bottom = 6.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(1.dp)) {
                        Text(
                            "Replying to ${target.card.author?.name ?: "entry"}",
                            fontSize = 11.sp, fontWeight = FontWeight.SemiBold, color = Theme.accent, maxLines = 1, overflow = TextOverflow.Ellipsis,
                        )
                        Text(
                            Translations.translatedSnippetForReply(CardReply(target.card.id, quote = target.quote), target.card, model),
                            fontSize = 12.sp, color = Theme.muted, maxLines = 1, overflow = TextOverflow.Ellipsis,
                        )
                    }
                    Icon(
                        Icons.Outlined.Close, "Cancel reply",
                        Modifier.size(24.dp).clip(CircleShape).clickable { model.replyingTo = null }.padding(4.dp),
                        tint = Theme.muted,
                    )
                }
            }
            val shownLocation = location
            if (locator.locating || shownLocation != null) {
                Row(
                    Modifier.clip(RoundedCornerShape(50)).background(Theme.sunken).padding(horizontal = 10.dp, vertical = 4.dp),
                    verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(5.dp),
                ) {
                    Icon(Icons.Outlined.LocationOn, null, Modifier.size(14.dp), tint = Theme.muted)
                    Text(
                        if (locator.locating || shownLocation == null) "Getting location…" else PlaceNames.name(shownLocation),
                        Modifier.clickable(enabled = !locator.locating) { placing = true }, fontSize = 12.sp, color = Theme.text, maxLines = 1,
                    )
                    if (shownLocation != null && !locator.locating) {
                        Icon(Icons.Outlined.Close, "Remove location", Modifier.size(14.dp).clickable { location = null }, tint = Theme.muted)
                    }
                }
            }
            pastedBox?.takeIf { it.styles.size > 1 }?.let { offer ->
                PasteChoiceChip(offer.style, offer.styles, { pastedBox = offer.copy(style = it) }) { pastedBox = null }
            }
            if (disappearSeconds > 0 || viewOnce) {
                Row(
                    Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    if (viewOnce) {
                        Row(
                            Modifier.clip(RoundedCornerShape(50)).background(Theme.accentSoft).padding(horizontal = 10.dp, vertical = 4.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(4.dp),
                        ) {
                            Icon(Icons.Outlined.Visibility, null, Modifier.size(13.dp), tint = Theme.accent)
                            Text("View once", fontSize = 12.sp, fontWeight = FontWeight.Medium, color = Theme.accent)
                            Icon(Icons.Outlined.Close, "Turn off view once", Modifier.size(14.dp).clickable { viewOnce = false }, tint = Theme.accent)
                        }
                    }
                    if (disappearSeconds > 0) {
                        Row(
                            Modifier.clip(RoundedCornerShape(50)).background(Theme.accentSoft).padding(horizontal = 10.dp, vertical = 4.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(4.dp),
                        ) {
                            Icon(Icons.Outlined.HourglassBottom, null, Modifier.size(13.dp), tint = Theme.accent)
                            Text("Disappears in ${dev.notesapp.core.VaultChatSettings.formatDuration(disappearSeconds)}", fontSize = 12.sp, fontWeight = FontWeight.Medium, color = Theme.accent)
                            Icon(Icons.Outlined.Close, "Clear disappearing timer", Modifier.size(14.dp).clickable { disappearSeconds = 0 }, tint = Theme.accent)
                        }
                    }
                }
            }
            if (pickerOpen) {
                EmojiStickerTray(
                    filter = filter,
                    onPickEmoji = { em ->
                        textState.edit { replace(selection.min, selection.max, em) }
                    },
                    onPickSticker = { st ->
                        val (target, reply) = currentReply()
                        pickerOpen = false
                        model.sendSticker(st, filter, replyTo = reply) {
                            if (model.replyingTo?.card?.id == target?.card?.id) model.replyingTo = null
                            stopTyping()
                            onSent()
                        }
                    },
                    onPickTelegramSticker = { doc ->
                        val (target, reply) = currentReply()
                        pickerOpen = false
                        model.sendTelegramSticker(doc, filter, replyTo = reply) {
                            if (model.replyingTo?.card?.id == target?.card?.id) model.replyingTo = null
                            stopTyping()
                            onSent()
                        }
                    },
                    onPickGif = { gif ->
                        val (target, reply) = currentReply()
                        val exp = disappearSeconds.takeIf { it > 0 }?.let { System.currentTimeMillis() + it * 1000L }
                        val vo = viewOnce
                        pickerOpen = false
                        model.sendGif(gif, filter, replyTo = reply, expiresAt = exp, viewOnce = vo) {
                            if (model.replyingTo?.card?.id == target?.card?.id) model.replyingTo = null
                            disappearSeconds = 0
                            viewOnce = false
                            stopTyping()
                            onSent()
                        }
                    },
                    onClose = { pickerOpen = false },
                )
            }
            if (spaceTrCfg.sendEnabled && targetVault.isNotEmpty()) {
                val canPreview = !TodoLines.isBlank(text) && !sending
                ComposerTranslateBar(
                    vaultId = targetVault,
                    sendTo = spaceTrCfg.sendTo,
                    effectiveTarget = effectiveSendTarget,
                    previewText = sendPreview?.first,
                    previewEngine = sendPreview?.second,
                    previewing = previewingSend,
                    canPreview = canPreview,
                    onPickTarget = { next -> Translations.updateSpaceConfig(targetVault) { it.copy(sendTo = next) } },
                    onPreview = {
                        val trimmed = text.trim()
                        val expectedAccount = model.accountId
                        val expectedVault = targetVault
                        if (trimmed.isNotEmpty() && !previewingSend) {
                            previewingSend = true
                            val toLang = effectiveSendTarget.code
                            model.scope.launch {
                                try {
                                    val tr = Translations.translateDraftText(listOf("", trimmed), toLang, allowCloudTranslate, model)
                                    if (model.accountId != expectedAccount || currentTargetVault != expectedVault || textState.text.toString().trim() != trimmed) {
                                        return@launch
                                    }
                                    when (tr.kind) {
                                        "done" -> sendPreview = tr.pieces.filter { it.isNotBlank() }.joinToString("\n") to tr.via
                                        "same" -> model.say("Already in ${dev.notesapp.core.TranslationCore.languageName(toLang)}.")
                                        "limit" -> model.say("Daily translation limit reached. More tomorrow.")
                                        else -> model.say("Couldn’t preview translation just now.")
                                    }
                                } finally {
                                    previewingSend = false
                                }
                            }
                        }
                    },
                    onDismissPreview = { sendPreview = null },
                    onTurnOff = { Translations.updateSpaceConfig(targetVault) { it.copy(sendEnabled = false) } },
                )
            }
            val empty = TodoLines.isBlank(text) && attached.isEmpty() && location == null
            var plusOpen by remember { mutableStateOf(false) }
            Row(
                Modifier.fillMaxWidth().clip(RoundedCornerShape(22.dp)).background(Theme.surface).border(1.dp, if (focused) Theme.accent else Theme.line, RoundedCornerShape(22.dp))
                    .padding(horizontal = 6.dp, vertical = 4.dp),
                verticalAlignment = Alignment.Bottom, horizontalArrangement = Arrangement.spacedBy(4.dp),
            ) {
                Box {
                    Box(
                        Modifier.size(34.dp).clip(CircleShape)
                            .background(if (todos) Theme.accentSoft else Color.Transparent)
                            .clickable { plusOpen = true },
                        contentAlignment = Alignment.Center,
                    ) {
                        Icon(Icons.Outlined.Add, if (todos) "Add · writing todos" else "Add", Modifier.size(22.dp), tint = if (todos) Theme.accent else Theme.muted)
                    }
                    DropdownMenu(plusOpen, { plusOpen = false }, containerColor = Theme.raised) {
                        DropdownMenuItem(
                            text = { Text("Todo", color = if (todos) Theme.accent else Theme.text) },
                            leadingIcon = {
                                Icon(
                                    if (todos) Icons.Outlined.CheckCircle else Icons.Outlined.RadioButtonUnchecked, null,
                                    tint = if (todos) Theme.accent else Theme.muted,
                                )
                            },
                            onClick = {
                                plusOpen = false
                                val tail = text.length - textState.selection.end
                                val next = TodoLines.toggled(text, textState.selection.end.coerceIn(0, text.length))
                                textState.edit { replace(0, length, next); placeCursorBeforeCharAt((next.length - tail).coerceIn(0, next.length)) }
                                runCatching { focus.requestFocus() }
                            },
                        )
                        DropdownMenuItem(
                            text = { Text("Photo or video") },
                            leadingIcon = { Icon(Icons.Outlined.Photo, null, tint = Theme.muted) },
                            onClick = { plusOpen = false; pickPhotos() },
                        )
                        DropdownMenuItem(
                            text = { Text("Attach a file") },
                            leadingIcon = { Icon(Icons.Outlined.AttachFile, null, tint = Theme.muted) },
                            onClick = { plusOpen = false; pickers.files() },
                        )
                        DropdownMenuItem(
                            text = { Text(if (location == null) "Current location" else "Update location") },
                            leadingIcon = { Icon(Icons.Outlined.LocationOn, null, tint = if (location != null) Theme.accent else Theme.muted) },
                            onClick = { plusOpen = false; locator.request() },
                        )
                        DropdownMenuItem(
                            text = { Text("Choose on map") },
                            leadingIcon = { Icon(Icons.Outlined.Map, null, tint = Theme.muted) },
                            onClick = { plusOpen = false; placing = true },
                        )
                        val isSharedChat = targetVaultObj != null && ((targetVaultObj.members ?: 1) > 1 || (targetVaultObj.isChatSpace && !targetVaultObj.isSavedMessages))
                        if (isSharedChat) {
                            DropdownMenuItem(
                                text = { Text("Share live location…") },
                                leadingIcon = { Icon(Icons.Outlined.MyLocation, null, tint = OnlineGreen) },
                                onClick = { plusOpen = false; liveLocDialogOpen = true },
                            )
                        }
                        if (isSharedChat || viewOnce) {
                            DropdownMenuItem(
                                text = { Text("View once", color = if (viewOnce) Theme.accent else Theme.text) },
                                leadingIcon = { Icon(Icons.Outlined.Visibility, null, tint = if (viewOnce) Theme.accent else Theme.muted) },
                                onClick = { plusOpen = false; viewOnce = !viewOnce },
                            )
                        }
                        if (isSharedChat || disappearSeconds > 0) {
                            DropdownMenuItem(
                                text = {
                                    Text(
                                        if (disappearSeconds > 0) "Disappearing (${dev.notesapp.core.VaultChatSettings.formatDuration(disappearSeconds)})…" else "Disappearing timer…",
                                        color = if (disappearSeconds > 0) Theme.accent else Theme.text,
                                    )
                                },
                                leadingIcon = { Icon(Icons.Outlined.HourglassBottom, null, tint = if (disappearSeconds > 0) Theme.accent else Theme.muted) },
                                onClick = { plusOpen = false; disappearDialogOpen = true },
                            )
                        }
                        if (targetVault.isNotEmpty()) {
                            DropdownMenuItem(
                                text = { Text("Translate on send", color = if (spaceTrCfg.sendEnabled) Theme.accent else Theme.text) },
                                leadingIcon = { Icon(Icons.Outlined.Translate, null, tint = if (spaceTrCfg.sendEnabled) Theme.accent else Theme.muted) },
                                onClick = {
                                    plusOpen = false
                                    Translations.updateSpaceConfig(targetVault) { it.copy(sendEnabled = !it.sendEnabled) }
                                },
                            )
                        }
                    }
                }
                BasicTextField(
                    state = textState,
                    modifier = Modifier
                        .weight(1f)
                        .padding(vertical = 7.dp)
                        .focusRequester(focus)
                        .onFocusChanged { focused = it.isFocused }
                        .contentReceiver { transferable ->
                            transferable.consume { item ->
                                val uri = item.uri
                                if (uri != null) {
                                    val cap = shortCaptionForSheet()
                                    if (cap != null || stagedMedia.isNotEmpty()) {
                                        model.scope.launch {
                                            val draft = readVisualUri(context, uri, if (stagedMedia.isEmpty()) (cap ?: "") else "", copy = true)
                                            if (draft != null) stagedMedia = stagedMedia + draft
                                            else pickers.addUris(listOf(uri))
                                        }
                                    } else {
                                        pickers.addUris(listOf(uri))
                                    }
                                    return@consume true
                                }
                                val html = item.htmlText
                                if (html != null) {
                                    val found = Doc.picturesInHtml(html)
                                    if (found.sources.isNotEmpty() && found.alone) {
                                        found.sources.forEach { addImageUrl(it) }
                                        return@consume true
                                    }
                                }
                                val raw = item.text?.toString()
                                if (raw != null) {
                                    val imgUrl = Doc.standaloneImageUrl(raw)
                                    if (imgUrl != null) {
                                        val fallback = if (text.isEmpty()) raw else "$text$raw"
                                        addImageUrl(imgUrl, fallback = fallback)
                                        return@consume true
                                    }
                                    if (TodoLines.isBlank(text)) {
                                        val rich = html?.let(PastedClip::htmlToRichText)
                                        val clip = PastedClip(raw, rich)
                                        val style = PasteStyle.chosen
                                        val styles = clip.distinct(style)
                                        if (styles.size > 1) pastedBox = BoxPaste(clip, style, styles, raw)
                                    }
                                }
                                false
                            }
                        },
                    // Checkboxes are made as each key lands, before the next comes: `[] ` makes one, Return the next.
                    inputTransformation = {
                        TodoLines.typed(originalText.toString(), toString())?.let { carried ->
                            val tail = length - selection.end
                            replace(0, length, carried)
                            placeCursorBeforeCharAt((carried.length - tail).coerceIn(0, carried.length))
                        }
                    },
                    textStyle = TextStyle(color = Theme.text, fontSize = 16.sp),
                    cursorBrush = SolidColor(Theme.accent),
                    lineLimits = TextFieldLineLimits.MultiLine(minHeightInLines = 1, maxHeightInLines = 8),
                    decorator = { inner ->
                        val todoHint = when (filter.status) {
                            StreamFilter.TodoStatus.today -> "Add a todo due today…"
                            StreamFilter.TodoStatus.upcoming -> "Add an upcoming todo…"
                            else -> if (filter.effectiveType == StreamFilter.EntryType.todo) "Add a todo…" else null
                        }
                        val placeholder = todoHint ?: targetVaultObj?.let { v ->
                            if (v.isChatSpace && !v.isSavedMessages) "Message ${v.resolveLockedDisplay(v.id in model.lockedVaults).name}…" else null
                        } ?: "Write a note…"
                        val isBareTodoBox = todoHint != null && text == TodoLines.BOX
                        Box(contentAlignment = Alignment.CenterStart) {
                            if (text.isEmpty()) {
                                Text(
                                    placeholder,
                                    color = Theme.muted.copy(alpha = 0.65f),
                                    fontSize = 16.sp,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                )
                            } else if (isBareTodoBox) {
                                Row(verticalAlignment = Alignment.CenterVertically) {
                                    Text(TodoLines.BOX, color = Color.Transparent, fontSize = 16.sp, maxLines = 1)
                                    Text(
                                        todoHint!!,
                                        color = Theme.muted.copy(alpha = 0.65f),
                                        fontSize = 16.sp,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                    )
                                }
                            }
                            inner()
                        }
                    },
                )
                Box(
                    Modifier.size(34.dp).clip(CircleShape)
                        .background(if (pickerOpen) Theme.accentSoft else Color.Transparent)
                        .clickable { pickerOpen = !pickerOpen },
                    contentAlignment = Alignment.Center,
                ) {
                    Icon(Icons.Outlined.Mood, "Emoji & stickers", Modifier.size(21.dp), tint = if (pickerOpen) Theme.accent else Theme.muted)
                }
                VoiceRecordButton(targetVault, recording, recordNow) { attached.add(it) }
                if (!empty) {
                    Box {
                        Box(
                            Modifier
                                .size(34.dp)
                                .clip(CircleShape)
                                .background(Theme.accent)
                                .onRightClick("send") { sendMenuOpen = true }
                                .combinedClickable(
                                    onClick = { send() },
                                    onLongClick = { sendMenuOpen = true },
                                ),
                            contentAlignment = Alignment.Center,
                        ) { Icon(Icons.Outlined.ArrowUpward, "Save", tint = Theme.onAccent) }
                        DropdownMenu(expanded = sendMenuOpen, onDismissRequest = { sendMenuOpen = false }, containerColor = Theme.raised) {
                            DropdownMenuItem(
                                text = { Text("Send without sound") },
                                leadingIcon = { Icon(Icons.Outlined.NotificationsOff, null, tint = Theme.muted) },
                                onClick = {
                                    sendMenuOpen = false
                                    send(silent = true)
                                },
                            )
                            if (!viewOnce && disappearSeconds <= 0) {
                                DropdownMenuItem(
                                    text = { Text("Schedule message…") },
                                    leadingIcon = { Icon(Icons.Outlined.Schedule, null, tint = Theme.muted) },
                                    onClick = {
                                        sendMenuOpen = false
                                        sendDialogMode = "schedule"
                                    },
                                )
                            }
                            if (!viewOnce) {
                                DropdownMenuItem(
                                    text = { Text("Send & set reminder…") },
                                    onClick = {
                                        sendMenuOpen = false
                                        sendDialogMode = "send-remind"
                                    },
                                )
                            }
                            HorizontalDivider(color = Theme.line)
                            DropdownMenuItem(
                                text = {
                                    Text(
                                        if (disappearSeconds > 0) "Disappearing (${dev.notesapp.core.VaultChatSettings.formatDuration(disappearSeconds)})…" else "Disappearing timer…",
                                        color = if (disappearSeconds > 0) Theme.accent else Theme.text,
                                    )
                                },
                                leadingIcon = { Icon(Icons.Outlined.HourglassBottom, null, tint = if (disappearSeconds > 0) Theme.accent else Theme.muted) },
                                onClick = {
                                    sendMenuOpen = false
                                    disappearDialogOpen = true
                                },
                            )
                            DropdownMenuItem(
                                text = { Text(if (viewOnce) "Turn off view once" else "Send as view once", color = if (viewOnce) Theme.accent else Theme.text) },
                                leadingIcon = { Icon(Icons.Outlined.Visibility, null, tint = if (viewOnce) Theme.accent else Theme.muted) },
                                onClick = {
                                    sendMenuOpen = false
                                    viewOnce = !viewOnce
                                },
                            )
                        }
                    }
                }
            }
            sendDialogMode?.let { mode ->
                val v = model.vault(targetVault)
                val canRemindEveryone = dev.notesapp.core.EntryReminders.canRemindEveryone(v)
                ReminderDialog(
                    title = if (mode == "schedule") "Schedule message" else "Send & set reminder",
                    mode = if (mode == "schedule") "schedule" else "remind",
                    canRemindEveryone = canRemindEveryone,
                    submitLabel = if (mode == "schedule") "Schedule" else "Send",
                    onDismiss = { sendDialogMode = null },
                    onPick = { pick ->
                        if (mode == "send-remind") {
                            sendDialogMode = null
                            send(afterSavedReminder = pick)
                        } else {
                            val vid = (filter.vaultId ?: targetVault).trim()
                            if (vid.isEmpty()) throw IllegalStateException("Pick a space first")
                            if (vid in model.lockedVaults) {
                                unlock = model.vault(vid)
                                sendDialogMode = null
                                return@ReminderDialog
                            }
                            val typed = text
                            val pasteChoice = pastedBox?.takeIf { it.textSnapshot == typed }
                            val added = Transcriber.fill(attached.toList())
                            val loc = location
                            val wordsTrim = typed.trim()
                            val boxAlone = TodoLines.isBlank(typed) && TodoLines.startsTodo(wordsTrim)
                            val (target, reply) = currentReply()
                            val spaceTags = dev.notesapp.core.tagsFor(model.index.tags, vid, model.sharedInto)
                            val author = model.authorFor(vid)

                            // Preserve pure-media presentation when scheduling a single attachment with empty/short caption.
                            val pureMediaKind = if (added.size == 1 && "#" !in wordsTrim && "@" !in wordsTrim && !TodoLines.startsTodo(wordsTrim)) {
                                MediaEntry.detectPureMediaKind(Doc.of(added))
                            } else null
                            val pureMediaCap = if (pureMediaKind != null) {
                                if (wordsTrim.isEmpty()) "" else Drafts.doc(wordsTrim)?.let { MediaEntry.extractShortCaption(it) }
                            } else null

                            if (pureMediaKind != null && pureMediaCap != null) {
                                val blocks = mutableListOf(added[0])
                                MediaEntry.captionParagraph(pureMediaCap)?.let(blocks::add)
                                val payloadFields = LinkedHashMap<String, kotlinx.serialization.json.JsonElement>()
                                payloadFields["type"] = dev.notesapp.core.j("note")
                                payloadFields["title"] = dev.notesapp.core.j("")
                                payloadFields["content"] = Doc.of(blocks)
                                payloadFields["media"] = dev.notesapp.core.j(pureMediaKind)
                                val tagIds = listOfNotNull(filter.tagId).distinct()
                                payloadFields["tags"] = kotlinx.serialization.json.JsonArray(tagIds.map { dev.notesapp.core.j(it) })
                                payloadFields["createdAt"] = dev.notesapp.core.j(pick.at)
                                loc?.let { payloadFields["location"] = it.json }
                                reply?.let { payloadFields["replyTo"] = it.json }
                                author?.let { payloadFields["author"] = it.json }
                                model.entryReminders.addScheduled(
                                    vaultId = vid,
                                    sendAt = pick.at,
                                    payload = kotlinx.serialization.json.JsonObject(payloadFields),
                                    remind = pick.remind,
                                    remindScope = pick.scope,
                                )
                            } else {
                                val parsedEntries = parseComposerEntries(typed, pasteChoice, added, loc, boxAlone)
                                if (parsedEntries.isEmpty()) return@ReminderDialog
                                parsedEntries.forEachIndexed { idx, entry ->
                                    val resolvedTagIds = buildList {
                                        filter.tagId?.let(::add)
                                        for (tagName in entry.tags) {
                                            spaceTags.firstOrNull { it.title.equals(tagName, ignoreCase = true) }?.id?.let(::add)
                                        }
                                    }.distinct()
                                    val payloadFields = LinkedHashMap<String, kotlinx.serialization.json.JsonElement>()
                                    payloadFields["type"] = dev.notesapp.core.j(if (entry.kind == Entry.Kind.todo) "todo" else "note")
                                    payloadFields["title"] = dev.notesapp.core.j(entry.title)
                                    payloadFields["content"] = entry.content
                                    payloadFields["tags"] = kotlinx.serialization.json.JsonArray(resolvedTagIds.map { dev.notesapp.core.j(it) })
                                    payloadFields["createdAt"] = dev.notesapp.core.j(pick.at)
                                    if (entry.kind == Entry.Kind.todo) {
                                        payloadFields["status"] = dev.notesapp.core.j(if (entry.done) "done" else "open")
                                        if (entry.done) payloadFields["completedAt"] = dev.notesapp.core.j(pick.at)
                                        entry.due?.let { payloadFields["due"] = dev.notesapp.core.j(it) }
                                        entry.dueTime?.let { payloadFields["dueTime"] = dev.notesapp.core.j(it) }
                                        entry.start?.let { payloadFields["start"] = dev.notesapp.core.j(it) }
                                        entry.repeat?.let { rep ->
                                            if (entry.due != null) payloadFields["repeat"] = rep.json
                                        }
                                    }
                                    loc?.let { payloadFields["location"] = it.json }
                                    if (idx == 0) reply?.let { payloadFields["replyTo"] = it.json }
                                    author?.let { payloadFields["author"] = it.json }
                                    model.entryReminders.addScheduled(
                                        vaultId = vid,
                                        sendAt = pick.at,
                                        payload = kotlinx.serialization.json.JsonObject(payloadFields),
                                        remind = pick.remind && idx == 0,
                                        remindScope = pick.scope,
                                    )
                                }
                            }
                            clearDraftAfterSend(
                                typed,
                                loc,
                                target,
                                added.mapNotNull { it["attrs"]["id"].str }.toSet(),
                                sentDisappearSeconds = disappearSeconds,
                                sentViewOnce = viewOnce,
                            )
                            sendDialogMode = null
                            model.say("Scheduled · ${dev.notesapp.core.EntryReminders.formatReminderTime(pick.at)}")
                        }
                    },
                )
            }
            if (disappearDialogOpen) {
                androidx.compose.material3.AlertDialog(
                    onDismissRequest = { disappearDialogOpen = false },
                    containerColor = Theme.raised,
                    title = { Text("Disappearing message") },
                    text = {
                        Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
                            for ((sec, label) in dev.notesapp.core.VaultChatSettings.DISAPPEAR_OPTIONS) {
                                Row(
                                    Modifier
                                        .fillMaxWidth()
                                        .clip(RoundedCornerShape(8.dp))
                                        .clickable {
                                            disappearSeconds = sec
                                            disappearDialogOpen = false
                                        }
                                        .padding(horizontal = 10.dp, vertical = 10.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                ) {
                                    Text(label, Modifier.weight(1f), color = if (disappearSeconds == sec) Theme.accent else Theme.text, fontWeight = if (disappearSeconds == sec) FontWeight.SemiBold else FontWeight.Normal)
                                    if (disappearSeconds == sec) Icon(Icons.Outlined.CheckCircle, null, Modifier.size(18.dp), tint = Theme.accent)
                                }
                            }
                        }
                    },
                    confirmButton = { TextButton(onClick = { disappearDialogOpen = false }) { Text("Close") } },
                )
            }
            if (liveLocDialogOpen) {
                androidx.compose.material3.AlertDialog(
                    onDismissRequest = { liveLocDialogOpen = false },
                    containerColor = Theme.raised,
                    title = { Text("Share live location") },
                    text = {
                        Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                            Text("Your coordinates update periodically while the app is open. You can stop sharing anytime.", fontSize = 13.sp, color = Theme.muted)
                            androidx.compose.foundation.layout.Spacer(Modifier.heightIn(min = 6.dp))
                            for ((mins, label) in dev.notesapp.core.VaultChatSettings.LIVE_LOCATION_OPTIONS) {
                                Row(
                                    Modifier
                                        .fillMaxWidth()
                                        .clip(RoundedCornerShape(8.dp))
                                        .background(Theme.sunken)
                                        .clickable {
                                            liveLocDialogOpen = false
                                            pendingLiveMinutes = mins
                                            liveLocator.request()
                                        }
                                        .padding(horizontal = 12.dp, vertical = 11.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                                ) {
                                    Icon(Icons.Outlined.MyLocation, null, Modifier.size(16.dp), tint = OnlineGreen)
                                    Text("For $label", fontSize = 14.sp, fontWeight = FontWeight.Medium, color = Theme.text)
                                }
                            }
                        }
                    },
                    confirmButton = { TextButton(onClick = { liveLocDialogOpen = false }) { Text("Cancel") } },
                )
            }
            if (stagedMedia.isNotEmpty()) {
                MediaSendSheet(
                    items = stagedMedia,
                    sending = sendingStaged,
                    progress = sendProgress,
                    initialOptions = MediaSendOptions(viewOnce = viewOnce, disappearSeconds = disappearSeconds),
                    onUpdate = { stagedMedia = it },
                    onSend = { drafts, mediaOpts -> sendStagedMedia(drafts, mediaOpts) },
                    onCancel = { if (!sendingStaged) stagedMedia = emptyList() },
                )
            }
        }
    }
}

/**
 * What can be done to entries picked together, as the web app's `BatchBar`: how many are picked, then icons to tag them
 * (a panel of their tags, each × to take it off all, and a field to add one to all), mark todos done or not, waiting or
 * dated (a panel of Today, Tomorrow, In a week and No date), make them todos or notes, move them to a vault, stack,
 * copy, archive or trash them, and × to stop.
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun BatchBar(picked: Set<String>, all: List<String>, set: (Set<String>) -> Unit) {
    val model = LocalModel.current
    val context = LocalContext.current
    val cards = picked.mapNotNull { model.card(it) }.sortedBy { it.createdAt }
    val editable = cards.filter { !it.viewOnce && model.canEdit(it) }
    val manageable = cards.filter { model.canManage(it) }
    val movable = manageable.filter { !it.viewOnce }
    val copyable = cards.filter { !it.viewOnce }
    val pinnable = cards.filter { !it.archived && !it.template && !it.viewOnce && model.canPin(it) }
    val allPinned = pinnable.isNotEmpty() && pinnable.all { it.pinnedAt != null }
    val todos = editable.filter { it.type == CardType.todo }
    val open = todos.filter { !it.isDone }
    val waiting = open.isNotEmpty() && open.all { it.waiting }
    val archiving = movable.any { !it.archived }
    val targets = model.vaults.filter { it.isWritableTarget(model.lockedVaults) }
    val forwardTargets = remember(model.vaults, model.lockedVaults) { dev.notesapp.core.ForwardEntry.destinations(model.vaults, model.lockedVaults) }
    val forwardable = cards.filter { !it.deleted && !it.isService && !it.viewOnce }
    var panel by remember { mutableStateOf<String?>(null) }
    var moving by remember { mutableStateOf(false) }
    var forwarding by remember { mutableStateOf(false) }
    fun count(n: Int, one: String, many: String) = if (n == 1) "1 $one" else "$n $many"
    @Composable
    fun tool(icon: ImageVector, label: String, active: Boolean = false, enabled: Boolean = true, onClick: () -> Unit) {
        Box(
            Modifier.size(40.dp).clip(RoundedCornerShape(8.dp)).background(if (active) Theme.accentSoft else Color.Transparent)
                .clickable(enabled = enabled, onClick = onClick),
            contentAlignment = Alignment.Center,
        ) { Icon(icon, label, Modifier.size(22.dp), tint = if (!enabled) Theme.muted.copy(alpha = 0.4f) else if (active) Theme.accent else Theme.text) }
    }
    Column(Modifier.fillMaxWidth().background(Theme.surface).navigationBarsPadding().imePadding()) {
        HorizontalDivider(color = Theme.line)
        if (panel == "tags" && cards.isNotEmpty()) BatchTags(editable)
        if (panel == "due" && todos.isNotEmpty()) Row(Modifier.horizontalScroll(rememberScrollState()).padding(horizontal = 12.dp, vertical = 8.dp), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            fun due(d: String?) {
                model.performEach(todos.map { it.id }, "Changed the due date of ${count(todos.size, "todo", "todos")}") { repo, id, group -> repo.update(id, group) { it.withDue(d) } }
                panel = null
            }
            val today = model.today
            OutlinedButton(onClick = { due(today) }) { Text("Today") }
            OutlinedButton(onClick = { due(DateKey.adding(1, today)) }) { Text("Tomorrow") }
            OutlinedButton(onClick = { due(DateKey.adding(7, today)) }) { Text("In a week") }
            TextButton(onClick = { due(null) }) { Text("No date") }
        }
        androidx.compose.foundation.layout.BoxWithConstraints(Modifier.fillMaxWidth()) {
            val compactBar = maxWidth < 600.dp
            var moreOpen by remember { mutableStateOf(false) }
            val notes = editable.filter { it.type == CardType.note }
            Row(
                Modifier.fillMaxWidth().padding(horizontal = 8.dp, vertical = 4.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(4.dp),
            ) {
                Row(
                    Modifier.weight(1f).horizontalScroll(rememberScrollState()),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    tool(Icons.AutoMirrored.Outlined.Label, "Tags", panel == "tags", cards.isNotEmpty()) { panel = if (panel == "tags") null else "tags" }
                    if (todos.isNotEmpty()) {
                        OutlinedButton(onClick = {
                            val ids = todos.filter { !it.isDone }.map { it.id }
                            val today = model.today
                            model.performEach(ids, "Marked ${ids.size} done") { repo, id, group -> repo.setDone(id, true, today, group) }
                        }, contentPadding = PaddingValues(horizontal = 12.dp)) { Text("Done") }
                        if (!compactBar) {
                            TextButton(onClick = {
                                val ids = todos.filter { it.isDone }.map { it.id }
                                val today = model.today
                                model.performEach(ids, "Reopened ${ids.size}") { repo, id, group -> repo.setDone(id, false, today, group) }
                            }) { Text("Not done") }
                            if (open.isNotEmpty()) tool(Icons.Outlined.HourglassEmpty, "Waiting", waiting) {
                                val on = !waiting
                                model.performEach(open.map { it.id }, if (on) "Marked ${open.size} waiting" else "${open.size} no longer waiting") { repo, id, group -> repo.update(id, group) { it.withWaiting(on) } }
                            }
                        }
                        tool(Icons.Outlined.CalendarMonth, "Due date", panel == "due") { panel = if (panel == "due") null else "due" }
                    }
                    if (targets.size > 1 && movable.isNotEmpty()) Box {
                        TextButton(onClick = { moving = true }) { Text("Move to…", maxLines = 1) }
                        DropdownMenu(moving, { moving = false }, containerColor = Theme.raised) {
                            for (v in targets) DropdownMenuItem(text = { Text(v.name) }, onClick = {
                                moving = false
                                val ids = movable.map { it.id }
                                val needsReseal = movable.any { model.vault(it.vaultId)?.isEncrypted != v.isEncrypted }
                                model.perform { repo ->
                                    val group = "batch-${java.util.UUID.randomUUID()}"
                                    for (id in ids) repo.move(id, v.id, group)
                                    model.say("Moved ${ids.size} to ${v.name}")
                                    if (needsReseal) {
                                        model.refresh()
                                        runCatching { VaultEncryption(model).reseal(v.id, seal = v.isEncrypted) }
                                    }
                                }
                            })
                        }
                    }
                    if (!compactBar) {
                        if (notes.isNotEmpty()) tool(Icons.Outlined.CheckCircle, "Make them todos") {
                            model.performEach(notes.map { it.id }, "Made ${notes.size} into ${if (notes.size == 1) "a todo" else "todos"}") { repo, id, group -> repo.retype(id, CardType.todo, group) }
                        }
                        if (todos.isNotEmpty()) tool(Icons.Outlined.Description, "Make them notes") {
                            model.performEach(todos.map { it.id }, "Made ${todos.size} into ${if (todos.size == 1) "a note" else "notes"}") { repo, id, group -> repo.retype(id, CardType.note, group) }
                        }
                        if (editable.size > 1) tool(Icons.Outlined.Layers, "Stack") { stack(model, editable); set(emptySet()) }
                        if (pinnable.isNotEmpty()) tool(Icons.Outlined.PushPin, if (allPinned) "Unpin" else "Pin", active = allPinned) {
                            val pinning = !allPinned
                            val toChange = pinnable.filter { (it.pinnedAt != null) != pinning }
                            val now = if (pinning) System.currentTimeMillis() else null
                            model.performEach(toChange.map { it.id }, if (pinning) "Pinned ${toChange.size}" else "Unpinned ${toChange.size}") { repo, id, group ->
                                repo.update(id, group) { it.withPinnedAt(now) }
                            }
                        }
                        tool(Icons.Outlined.ContentCopy, "Copy", enabled = copyable.isNotEmpty()) { copyEntries(context, model, copyable) }
                        if (!model.viewOnly && forwardable.isNotEmpty() && forwardTargets.isNotEmpty()) {
                            tool(Icons.AutoMirrored.Outlined.Forward, "Forward to…") { forwarding = true }
                        }
                    }
                }
                val hasCompactOverflow = todos.isNotEmpty() || notes.isNotEmpty() || editable.size > 1 || pinnable.isNotEmpty() || copyable.isNotEmpty() || (!model.viewOnly && forwardable.isNotEmpty() && forwardTargets.isNotEmpty())
                if (compactBar && hasCompactOverflow) {
                    Box {
                        tool(Icons.Outlined.MoreVert, "More actions") { moreOpen = true }
                        DropdownMenu(moreOpen, { moreOpen = false }, containerColor = Theme.raised) {
                            if (todos.isNotEmpty()) {
                                DropdownMenuItem(text = { Text("Mark not done") }, onClick = {
                                    moreOpen = false
                                    val ids = todos.filter { it.isDone }.map { it.id }
                                    val today = model.today
                                    model.performEach(ids, "Reopened ${ids.size}") { repo, id, group -> repo.setDone(id, false, today, group) }
                                })
                                if (open.isNotEmpty()) DropdownMenuItem(text = { Text(if (waiting) "Clear waiting" else "Mark waiting") }, onClick = {
                                    moreOpen = false
                                    val on = !waiting
                                    model.performEach(open.map { it.id }, if (on) "Marked ${open.size} waiting" else "${open.size} no longer waiting") { repo, id, group -> repo.update(id, group) { it.withWaiting(on) } }
                                })
                            }
                            if (notes.isNotEmpty()) DropdownMenuItem(text = { Text("Make them todos") }, onClick = {
                                moreOpen = false
                                model.performEach(notes.map { it.id }, "Made ${notes.size} into ${if (notes.size == 1) "a todo" else "todos"}") { repo, id, group -> repo.retype(id, CardType.todo, group) }
                            })
                            if (todos.isNotEmpty()) DropdownMenuItem(text = { Text("Make them notes") }, onClick = {
                                moreOpen = false
                                model.performEach(todos.map { it.id }, "Made ${todos.size} into ${if (todos.size == 1) "a note" else "notes"}") { repo, id, group -> repo.retype(id, CardType.note, group) }
                            })
                            if (editable.size > 1) DropdownMenuItem(text = { Text("Stack") }, onClick = { moreOpen = false; stack(model, editable); set(emptySet()) })
                            if (pinnable.isNotEmpty()) DropdownMenuItem(text = { Text(if (allPinned) "Unpin" else "Pin") }, onClick = {
                                moreOpen = false
                                val pinning = !allPinned
                                val toChange = pinnable.filter { (it.pinnedAt != null) != pinning }
                                val now = if (pinning) System.currentTimeMillis() else null
                                model.performEach(toChange.map { it.id }, if (pinning) "Pinned ${toChange.size}" else "Unpinned ${toChange.size}") { repo, id, group ->
                                    repo.update(id, group) { it.withPinnedAt(now) }
                                }
                            })
                            if (copyable.isNotEmpty()) DropdownMenuItem(text = { Text("Copy") }, onClick = { moreOpen = false; copyEntries(context, model, copyable) })
                            if (!model.viewOnly && forwardable.isNotEmpty() && forwardTargets.isNotEmpty()) {
                                DropdownMenuItem(text = { Text("Forward to…") }, onClick = { moreOpen = false; forwarding = true })
                            }
                        }
                    }
                }
                tool(Icons.Outlined.Archive, if (archiving) "Archive" else "Unarchive", enabled = movable.isNotEmpty()) { model.archive(movable.map { it.id }, archiving); set(emptySet()) }
                tool(Icons.Outlined.Delete, "Move to Trash", enabled = manageable.isNotEmpty()) { model.trash(manageable.map { it.id }); set(emptySet()) }
            }
        }
    }
    if (forwarding) {
        ForwardSpaceDialog(
            cards = forwardable,
            destinations = forwardTargets,
            onDismiss = { forwarding = false },
            onSelect = { dest ->
                forwarding = false
                set(emptySet())
                model.forwardEntries(forwardable, dest)
            },
        )
    }
}

/** The picked entries' tags, each × to take it off all of them, and a field to add one to all, making it if it's new. */
@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun BatchTags(cards: List<Card>) {
    val model = LocalModel.current
    var query by remember { mutableStateOf("") }
    val counts = cards.flatMap { it.tags }.groupingBy { it }.eachCount()
    val present = model.index.resolveTags(model.index.tagGroups.order(counts.keys.toList()))
    val vaultIds = cards.map { it.vaultId }.distinct()
    val offered = tagsForAll(model.index.tags, vaultIds, model.sharedInto)
    val q = query.trim().lowercase()
    val options = if (q.isEmpty()) emptyList() else offered.filter { it.title.lowercase().contains(q) }.take(6)
    val exact = offered.firstOrNull { it.title.lowercase() == q }
    fun entries(n: Int) = if (n == 1) "1 entry" else "$n entries"
    fun add(id: String, name: String) {
        query = ""
        val groups = model.index.tagGroups
        model.performEach(cards.map { it.id }, "Tagged ${entries(cards.size)} #$name") { repo, cid, group -> repo.update(cid, group) { it.withTags(groups.with(it.tags, id)) } }
    }
    fun create() {
        val name = query.trim().removePrefix("#")
        if (name.isEmpty()) return
        if (exact != null) return add(exact.id, exact.displayTitle)
        val id = java.util.UUID.randomUUID().toString()
        val vault = vaultIds.singleOrNull()
        model.perform { it.createTag(id = id, title = name, vaultId = vault) }
        add(id, name)
    }
    Column(Modifier.fillMaxWidth().padding(12.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        if (present.isNotEmpty()) FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
            for (tag in present) Row(
                Modifier.clip(RoundedCornerShape(50)).background(tag.color?.let { Theme.tint(it).copy(alpha = 0.24f) } ?: Theme.sunken).padding(start = 10.dp, end = 6.dp, top = 4.dp, bottom = 4.dp),
                verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(4.dp),
            ) {
                Text("#" + tag.displayTitle, fontSize = 13.sp, color = Theme.text)
                counts[tag.id]?.takeIf { it < cards.size }?.let { Text("$it", fontSize = 13.sp, color = Theme.muted) }
                Icon(Icons.Outlined.Close, "Remove #${tag.displayTitle} from the selected entries", Modifier.size(16.dp).clickable {
                    val ids = cards.filter { tag.id in it.tags }.map { it.id }
                    model.performEach(ids, "Removed #${tag.displayTitle} from ${entries(ids.size)}") { repo, cid, group -> repo.update(cid, group) { it.withTags(it.tags - tag.id) } }
                }, tint = Theme.muted)
            }
        }
        FormField(query, { query = it }, "Add a tag to all", onDone = ::create)
        if (q.isNotEmpty()) FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
            for (t in options) OutlinedButton(onClick = { add(t.id, t.displayTitle) }) { Text(t.displayTitle) }
            if (exact == null) OutlinedButton(onClick = ::create) { Text("Create “${query.trim().removePrefix("#")}”") }
        }
    }
}

/** A new stack of the picked entries, or, with a stack among them, into that one. */
fun stack(model: AppModel, cards: List<Card>) {
    val ordered = cards.sortedBy { it.createdAt }
    val stacks = model.index.live.filter { it.isStack }
    val into = ordered.firstOrNull { it.isStack }
    val ids = ordered.map { it.id }
    val vault = ordered.firstOrNull()?.vaultId
    val group = model.repo.action()
    model.perform { repo ->
        val target = into ?: repo.createNote(stack = emptyList(), vaultId = vault, group = group)
        for ((stackId, list) in stackPlan(ids, target, stacks + target)) repo.update(stackId, group) { it.withStack(list) }
        model.openStacks = model.openStacks + target.id
    }
    model.say("Stacked ${ids.size}", undoable = true)
}

/** An active `[[query` span at the cursor on the current line, not closed by `]]` and not inside a code fence. */
internal data class WikiLinkQuery(val start: Int, val end: Int, val query: String)

internal fun activeWikiLinkQuery(text: String, cursor: Int): WikiLinkQuery? {
    val at = cursor.coerceIn(0, text.length)
    val before = text.substring(0, at)
    val fences = before.split('\n').count { it.startsWith("```") }
    if (fences % 2 == 1) return null
    val lineStart = before.lastIndexOf('\n') + 1
    val open = before.lastIndexOf("[[")
    if (open < lineStart) return null
    val inside = before.substring(open + 2)
    if ("]]" in inside || '[' in inside || ']' in inside) return null
    return WikiLinkQuery(start = open, end = at, query = inside)
}

/** A `[[` suggestion: an existing note or todo to link, or a new note to create under the typed title. */
internal sealed class CardLinkOption {
    abstract val title: String

    data class Existing(val id: String, override val title: String, val isTodo: Boolean) : CardLinkOption()
    data class Create(override val title: String) : CardLinkOption()

    /** What the suggestion row says, its hint, and its icon, shared by the writing box and the open entry. */
    val label: String get() = if (this is Create) "Create “$title”" else title
    val hint: String get() = when (this) {
        is Existing -> if (isTodo) "Todo" else "Note"
        is Create -> "new note"
    }
    val icon: ImageVector get() = when (this) {
        is Existing -> if (isTodo) Icons.Outlined.CheckBox else Icons.Outlined.Description
        is Create -> Icons.Outlined.Add
    }
}

/** Resolves a picked `[[` suggestion to `(cardId, title)`, creating a new note when `Create` is chosen. */
internal fun resolveCardLinkOption(model: AppModel, opt: CardLinkOption, vaultId: String?): Pair<String, String> =
    when (opt) {
        is CardLinkOption.Existing -> opt.id to opt.title
        is CardLinkOption.Create -> {
            val newId = java.util.UUID.randomUUID().toString()
            model.perform { it.createNote(id = newId, title = opt.title, vaultId = vaultId) }
            newId to opt.title
        }
    }

internal fun cardLinkSuggestions(model: AppModel, query: String, excludeId: String? = null): List<CardLinkOption> {
    val q = query.trim().lowercase()
    val candidates = model.index.live
        .filter { it.isEntry && !it.archived && !it.template && it.id != excludeId }
        .map { it to it.displayTitle }
        .filter { (_, title) -> title.isNotBlank() && (q.isEmpty() || title.lowercase().contains(q)) }
        .sortedWith(compareBy<Pair<Card, String>>({ !it.second.lowercase().startsWith(q) }, { -it.first.updatedAt }))
        .take(6)
    val out = mutableListOf<CardLinkOption>()
    for ((card, title) in candidates) {
        out.add(CardLinkOption.Existing(card.id, title, card.type == CardType.todo))
    }
    val trimmed = query.trim()
    val exact = trimmed.isNotEmpty() && candidates.any { it.second.equals(trimmed, ignoreCase = true) }
    if (trimmed.isNotEmpty() && !exact) {
        out.add(CardLinkOption.Create(trimmed))
    }
    return out
}

/** One choice in a menu that opens while a `#` or `@` word is typed: what it says, a hint, and what it puts in place of the word. */
private data class TypeaheadItem(val id: String, val label: String, val hint: String?, val icon: ImageVector, val insert: String)

/** What's offered for a `#` or `@` word, as the web's `tagItems` and `dateItems`: tags, or dates, times and repeats. */
private fun typeahead(
    model: AppModel,
    mark: Char,
    query: String,
    vaultId: String,
    members: List<dev.notesapp.core.SpaceMemberItem> = emptyList(),
): List<TypeaheadItem> {
    val q = query.trim().lowercase()
    if (mark == ':') {
        if (q.length < 2) return emptyList()
        val seen = LinkedHashSet<String>()
        val out = mutableListOf<TypeaheadItem>()
        for (g in EmojiData.groups) {
            for (e in g.emoji) {
                if (e.char in seen) continue
                val matchedWord = e.words.firstOrNull { it.startsWith(q) } ?: continue
                seen.add(e.char)
                out.add(TypeaheadItem("em:${e.char}", "${e.char}  :$matchedWord:", null, Icons.Outlined.Mood, e.char))
                if (out.size >= 8) return out
            }
        }
        return out
    }
    if (mark == '#') {
        val tags = dev.notesapp.core.tagsFor(model.index.tags, vaultId, model.sharedInto)
        val found = tags.filter { q.isEmpty() || it.title.lowercase().contains(q) }
            .sortedWith(compareBy({ !it.title.lowercase().startsWith(q) }, { !it.pinned }))
            .take(6)
            .map { TypeaheadItem(it.id, "#" + it.title, model.index.tagGroups.groupOf[it.id]?.title, Icons.AutoMirrored.Outlined.Label, "#${it.title} ") }
            .toMutableList()
        val exact = tags.any { it.title.lowercase() == q } || q in listOf("todo", "diary") || model.index.tagGroups.isGroupName(q)
        if (q.isNotEmpty() && !exact && q.all { it.isLetterOrDigit() || it == '_' || it == '-' }) found.add(TypeaheadItem("new", "#" + query.trim(), "new tag", Icons.Outlined.Add, "#${query.trim()} "))
        return found
    }
    val items = mutableListOf<TypeaheadItem>()
    if (members.isNotEmpty()) {
        val matched = members
            .filter { q.isEmpty() || it.handle.lowercase().contains(q) || it.name.lowercase().contains(q) }
            .sortedWith(compareBy({ it.isYou }, { !it.handle.lowercase().startsWith(q) }, { it.name.lowercase() }))
            .take(6)
        for (m in matched) {
            val hint = when {
                m.isYou && m.anonymous -> "you · alias"
                m.isYou -> "you"
                m.anonymous -> "alias"
                else -> m.name
            }
            items.add(TypeaheadItem("m:${m.id}", "@${m.handle}", hint, Icons.Outlined.Person, "@${m.handle} "))
        }
    }
    val today = model.today
    val weekday = { d: String -> java.time.LocalDate.parse(d).dayOfWeek.getDisplayName(java.time.format.TextStyle.FULL, java.util.Locale.getDefault()).lowercase() }
    val words = listOf("today", "tomorrow") + (2..7).map { weekday(DateKey.adding(it, today)) }
    val typed = if (Regex("""\d{4}-\d{2}-\d{2}""").matches(q) && EntryParser.parseDue(q, today) != null) listOf(q) else emptyList()
    for (w in (words + typed).filter { it.startsWith(q) }) {
        EntryParser.parseDue(w, today)?.let { items.add(TypeaheadItem(w, "@$w", DateKey.relativeDay(it, today), Icons.Outlined.CalendarMonth, "@$w ")) }
    }
    dev.notesapp.core.TimeKey.parse(q)?.let { items.add(TypeaheadItem("time", "@$q", dev.notesapp.core.TimeKey.format(it), Icons.Outlined.Schedule, "@$q ")) }
    if (q.isNotEmpty()) for (r in dev.notesapp.core.repeatChoices) {
        val w = r.word
        if (w.startsWith(q)) items.add(TypeaheadItem(w, "@$w", r.label, Icons.Outlined.Repeat, "@$w "))
    }
    return items
}

@Composable
private fun TypeaheadMenu(title: String, items: List<TypeaheadItem>, pick: (TypeaheadItem) -> Unit) {
    Column(Modifier.widthIn(max = 320.dp).fillMaxWidth().clip(RoundedCornerShape(12.dp)).background(Theme.surface).border(1.dp, Theme.line, RoundedCornerShape(12.dp)).padding(bottom = 4.dp)) {
        Text(title, Modifier.padding(start = 10.dp, top = 6.dp), fontSize = 12.sp, fontWeight = FontWeight.SemiBold, color = Theme.muted)
        for (item in items) Row(Modifier.fillMaxWidth().clickable { pick(item) }.padding(horizontal = 10.dp, vertical = 8.dp), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
            Icon(item.icon, null, Modifier.size(18.dp), tint = Theme.muted)
            Text(item.label, Modifier.weight(1f), color = Theme.text)
            item.hint?.let { Text(it, fontSize = 12.sp, color = Theme.muted) }
        }
    }
}

/** The box's menu of things to add, as the web's / menu: a todo, lists, a quote, a heading, a photo, a file or a voice message, narrowed by what's typed after the /. */
private data class SlashItem(val id: String, val label: String, val icon: ImageVector, val hint: String?, val words: String, val marker: String?)

private val slashItems = listOf(
    SlashItem("todo", "Todo", Icons.Outlined.CheckBox, "[]", "todo task checkbox", TodoLines.BOX),
    SlashItem("bullets", "Bullet list", Icons.AutoMirrored.Outlined.FormatListBulleted, "-", "bullet list", "- "),
    SlashItem("numbers", "Numbered list", Icons.Outlined.FormatListNumbered, "1.", "numbered ordered list", "1. "),
    SlashItem("quote", "Quote", Icons.Outlined.FormatQuote, ">", "quote blockquote", "> "),
    SlashItem("photo", "Photo", Icons.Outlined.Photo, null, "photo image picture", null),
    SlashItem("file", "File", Icons.Outlined.AttachFile, null, "file attach attachment document pdf upload", null),
    SlashItem("voice", "Voice message", Icons.Outlined.Mic, null, "voice message record audio sound microphone dictate transcript", null),
    SlashItem("location", "Location", Icons.Outlined.LocationOn, null, "location place gps map coordinates here", null),
    SlashItem("heading", "Heading", Icons.Outlined.Title, "#", "heading title", "# "),
)

@Composable
private fun SlashMenu(query: String, pick: (SlashItem) -> Unit) {
    val q = query.lowercase()
    val shown = slashItems.filter { q.isEmpty() || it.label.lowercase().startsWith(q) || it.words.split(" ").any { w -> w.startsWith(q) } }
    if (shown.isEmpty()) return
    Column(Modifier.widthIn(max = 320.dp).fillMaxWidth().clip(RoundedCornerShape(12.dp)).background(Theme.surface).border(1.dp, Theme.line, RoundedCornerShape(12.dp)).padding(bottom = 4.dp)) {
        Text("Add", Modifier.padding(start = 10.dp, top = 6.dp), fontSize = 12.sp, fontWeight = FontWeight.SemiBold, color = Theme.muted)
        for (item in shown) Row(Modifier.fillMaxWidth().clickable { pick(item) }.padding(horizontal = 10.dp, vertical = 8.dp), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
            Icon(item.icon, null, Modifier.size(20.dp), tint = Theme.muted)
            Text(item.label, Modifier.weight(1f), color = Theme.text)
            item.hint?.let { Text(it, fontSize = 12.sp, color = Theme.muted, fontFamily = Theme.mono) }
        }
    }
}
