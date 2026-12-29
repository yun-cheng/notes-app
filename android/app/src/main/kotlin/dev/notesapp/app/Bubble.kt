package dev.notesapp.app

import androidx.compose.material.icons.outlined.MoreVert
import androidx.compose.material.icons.outlined.NotificationsOff
import androidx.compose.material.icons.outlined.Schedule
import androidx.compose.material.icons.outlined.WarningAmber
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.Comment
import androidx.compose.material.icons.automirrored.outlined.Reply
import androidx.compose.material.icons.outlined.AddReaction
import androidx.compose.material.icons.outlined.Checklist
import androidx.compose.material.icons.outlined.ChevronLeft
import androidx.compose.material.icons.outlined.ChevronRight
import androidx.compose.material.icons.outlined.ContentCopy
import androidx.compose.material.icons.outlined.Check
import androidx.compose.material.icons.outlined.CheckBox
import androidx.compose.material.icons.outlined.CheckBoxOutlineBlank
import androidx.compose.material.icons.outlined.DoneAll
import androidx.compose.material.icons.outlined.Description
import androidx.compose.material.icons.outlined.DragIndicator
import androidx.compose.material.icons.outlined.FileCopy
import androidx.compose.material.icons.outlined.HourglassEmpty
import androidx.compose.material.icons.outlined.Layers
import androidx.compose.material.icons.outlined.LocationOn
import androidx.compose.material.icons.outlined.Lock
import androidx.compose.material.icons.outlined.Repeat
import androidx.compose.material.icons.outlined.ChatBubbleOutline
import androidx.compose.material.icons.outlined.Edit
import androidx.compose.material.icons.outlined.Info
import androidx.compose.material.icons.outlined.PersonAdd
import androidx.compose.material.icons.outlined.PersonRemove
import androidx.compose.material.icons.outlined.PushPin
import androidx.compose.material.icons.outlined.Visibility
import androidx.compose.foundation.selection.toggleable
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.PathEffect
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.drawOutline
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.material.icons.outlined.KeyboardArrowUp
import androidx.compose.material.icons.outlined.KeyboardArrowDown
import androidx.compose.material.icons.outlined.Add
import dev.notesapp.core.label
import kotlinx.coroutines.launch
import androidx.compose.material3.Icon
import androidx.compose.material3.LocalContentColor
import androidx.compose.material3.LocalTextStyle
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.animation.core.LinearEasing
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.draw.drawWithCache
import androidx.compose.ui.draw.drawWithContent
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.foundation.gestures.detectDragGestures
import androidx.compose.foundation.layout.offset
import androidx.compose.ui.layout.boundsInRoot
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.layout.positionInRoot
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.geometry.RoundRect
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.graphics.drawscope.DrawScope
import androidx.compose.ui.graphics.drawscope.clipPath
import androidx.compose.ui.input.pointer.PointerEventPass
import androidx.compose.ui.input.pointer.PointerEventType
import androidx.compose.ui.input.pointer.isSecondaryPressed
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.LinkAnnotation
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextLayoutResult
import androidx.compose.ui.text.TextLinkStyles
import androidx.compose.ui.text.TextStyle
import kotlin.math.floor
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.withLink
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.Popup
import dev.notesapp.core.Aliases
import dev.notesapp.core.Card
import dev.notesapp.core.CardAuthor
import dev.notesapp.core.CardReply
import dev.notesapp.core.CardType
import dev.notesapp.core.CodeHighlight
import dev.notesapp.core.DateKey
import dev.notesapp.core.Doc
import dev.notesapp.core.isWritableTarget
import dev.notesapp.core.SaveResult
import dev.notesapp.core.SpaceMemberItem
import dev.notesapp.core.SpacePresence
import dev.notesapp.core.SpacePresenceResponse
import dev.notesapp.core.StreamFilter
import dev.notesapp.core.TelegramChatPresence
import dev.notesapp.core.TimeKey
import dev.notesapp.core.commonReactions
import dev.notesapp.core.isOverdue
import kotlinx.serialization.json.JsonElement
import java.text.DateFormat
import java.util.Date
import androidx.compose.foundation.layout.widthIn

/** Set in a 1-on-1 chat (DM / 2-person space) where sender names are omitted over entries. */
val LocalOneOnOne = androidx.compose.runtime.compositionLocalOf { false }
/** Live presence, typing, and read-receipt state for the currently open shared space. */
val LocalSpacePresence = androidx.compose.runtime.compositionLocalOf<SpacePresenceResponse?> { null }
/** Live presence and read-receipt state for the currently open linked Telegram chat. */
val LocalTelegramPresence = androidx.compose.runtime.compositionLocalOf<TelegramChatPresence?> { null }
/** Map of lowercased `@handle` -> space member for inline `@mention` highlighting in bubbles. */
val LocalSpaceMembers = androidx.compose.runtime.compositionLocalOf<Map<String, SpaceMemberItem>> { emptyMap() }

private fun bubbleCornerShape(mine: Boolean, grouped: Boolean, groupedNext: Boolean) = RoundedCornerShape(
    topStart = if (!mine && grouped) 6.dp else 16.dp,
    topEnd = if (mine && grouped) 6.dp else 16.dp,
    bottomEnd = if (mine) (if (groupedNext) 6.dp else 4.dp) else 16.dp,
    bottomStart = if (!mine) (if (groupedNext) 6.dp else 4.dp) else 16.dp,
)

/** A bubble's shape, with its tail on its sender's side (tight corners inside a 5-min run), and its colors. */
@Composable
private fun Modifier.bubbleLook(
    card: Card,
    mine: Boolean,
    picked: Boolean,
    highlighted: Boolean,
    grouped: Boolean = false,
    groupedNext: Boolean = false,
): Modifier {
    val sched = LocalScheduledBubble.current
    val tint = card.color?.let { Theme.tint(it) }
    val shape = bubbleCornerShape(mine, grouped, groupedNext)
    val background = when {
        picked -> Theme.accentSoft
        tint != null -> tint.copy(alpha = 0.16f)
        mine -> Theme.accent.copy(alpha = 0.10f)
        else -> Theme.surface
    }
    val border = when {
        picked || highlighted -> Theme.accent
        sched != null -> Theme.accent.copy(alpha = 0.48f)
        tint != null -> tint.copy(alpha = 0.5f)
        mine -> Theme.accent.copy(alpha = 0.28f)
        else -> Theme.line
    }
    if (sched != null) {
        val dash = PathEffect.dashPathEffect(floatArrayOf(12f, 8f), 0f)
        return clip(shape).background(background).drawWithContent {
            drawContent()
            drawOutline(
                outline = shape.createOutline(size, layoutDirection, this),
                color = border,
                style = Stroke(width = 1.2.dp.toPx(), pathEffect = dash),
            )
        }
    }
    return clip(shape).background(background).border(if (picked || highlighted) 2.dp else 1.dp, border, shape)
}

/** A mouse's right button, as on the web on a computer. */
@Composable
internal fun Modifier.onRightClick(key: Any, run: () -> Unit): Modifier {
    val latestRun by androidx.compose.runtime.rememberUpdatedState(run)
    return pointerInput(key) {
        awaitPointerEventScope {
            while (true) {
                val e = awaitPointerEvent(PointerEventPass.Initial)
                if (e.type == PointerEventType.Press && e.buttons.isSecondaryPressed) {
                    e.changes.forEach { it.consume() }
                    latestRun()
                    while (true) {
                        val next = awaitPointerEvent(PointerEventPass.Initial)
                        next.changes.forEach { it.consume() }
                        if (next.type == PointerEventType.Release || next.changes.none { it.pressed }) break
                    }
                }
            }
        }
    }
}

/**
 * One entry in the journal, as the web app's bubble: a note's title and text or a todo's checkbox and title, its tags
 * with a todo's dates on their right, and a bottom row of its reactions on the left and its badges, page, More or
 * Less, vault and time on the right. Its pages turn with the arrows along its sides. A tap opens it, a long press
 * picks it, and a right-click opens its menu. Its photos, files and links show inside it (`AttachedPhotos`, `AttachedFiles`).
 */
@OptIn(ExperimentalFoundationApi::class)
@Composable
fun BubbleView(
    card: Card,
    maxWidth: Dp,
    picked: Boolean = false,
    picking: Boolean = false,
    mine: Boolean = false,
    grouped: Boolean = false,
    groupedNext: Boolean = false,
    highlighted: Boolean = false,
    compact: Boolean = false,
    hideWaiting: Boolean = false,
    onPick: () -> Unit = {},
) {
    if (card.call != null) {
        CallBubble(card = card, maxWidth = maxWidth, picked = picked, picking = picking, mine = mine, onPick = onPick)
        return
    }
    if (card.viewOnce) {
        ViewOnceBubbleView(
            card = card,
            maxWidth = maxWidth,
            mine = mine,
            picked = picked,
            picking = picking,
            highlighted = highlighted,
            onPick = onPick,
        )
        return
    }
    val model = LocalModel.current
    val sched = LocalScheduledBubble.current
    var page by remember(card.id) { mutableIntStateOf(0) }
    var unfolded by remember(card.id) { mutableStateOf(false) }
    var revealed by remember(card.id) { mutableStateOf(false) }
    var menu by remember { mutableStateOf(false) }
    // What the bubble works out from its document is kept per version of the card, so a redraw that changes nothing
    // about it (a pick, focus, scrolling back) doesn't walk the document again.
    val pages = remember(card.id, card.updatedAt) { listOf(card.content) + card.turnPages }
    val shown = minOf(page, pages.size - 1)
    val doc = pages[shown]
    val blank = remember(card.id, card.updatedAt, shown) { Doc.isBlank(doc) }
    val foldLines = if (compact) COMPACT_FOLD_LINES else DEFAULT_FOLD_LINES
    val long = remember(card.id, card.updatedAt, shown, foldLines) { Doc.previewLines(doc).size > foldLines }
    val paged = pages.size > 1
    val bigEmoji = remember(card.id, card.updatedAt) { dev.notesapp.core.BigEmoji.bigEmojiOf(card) }
    val trPieces = remember(card.id, card.updatedAt, model.index) {
        dev.notesapp.core.TranslationCore.extractCardTranslationPieces(card, model.index.titleOf)
    }
    // Read per-space config directly from `spaceConfigs` snapshot map so unrelated card translations don't recompose this bubble.
    val spaceTrCfg = Translations.configFor(card.vaultId)
    val skipLangs = Translations.skipLangs
    val savedTr = Translations.savedOf(card.id)
    val workingTr = Translations.isWorking(card.id)
    val resolvedTr = remember(card.id, card.updatedAt, page, savedTr, card.sentTranslation, trPieces, spaceTrCfg, skipLangs, mine, sched != null) {
        if (sched == null && page == 0 && trPieces != null) {
            dev.notesapp.core.TranslationCore.resolveBubbleTranslation(
                sentTranslation = card.sentTranslation,
                pieces = trPieces,
                translation = savedTr,
                autoOn = spaceTrCfg.enabled,
                targetTo = if (spaceTrCfg.enabled) spaceTrCfg.to else null,
                mode = if (spaceTrCfg.enabled) spaceTrCfg.mode else null,
                skipLangs = skipLangs,
                mine = mine,
            )
        } else {
            dev.notesapp.core.ResolvedBubbleTranslation(null, null, null, null, false, false, true)
        }
    }
    LaunchedEffect(card.id, card.updatedAt, page, spaceTrCfg.enabled, spaceTrCfg.to, skipLangs, trPieces, resolvedTr.skipAutoRequest, sched != null) {
        if (sched == null && page == 0 && spaceTrCfg.enabled && trPieces != null && !resolvedTr.skipAutoRequest) {
            Translations.requestAutoTranslate(card, trPieces, model)
        }
    }
    val translated = resolvedTr.done
    val bilingualMode = resolvedTr.bilingual
    val oneOnOne = LocalOneOnOne.current
    val showSender = !mine && !grouped && !oneOnOne && card.author != null &&
        !dev.notesapp.core.SpacePresence.isOwnAuthor(card.author?.id, model.accountId, model.vault(card.vaultId))
    val showTop = showSender || card.replyTo != null || card.forwardedFrom != null || card.feed != null
    if (bigEmoji != null && shown == 0 && translated == null && card.feed == null) {
        val emojiSize = when (bigEmoji.count) {
            1 -> Theme.entrySp(54f)
            2 -> Theme.entrySp(44f)
            else -> Theme.entrySp(36f)
        }
        Box(Modifier.widthIn(max = maxWidth)) {
            Column(
                Modifier
                    .then(if (picked || highlighted || sched != null) Modifier.bubbleLook(card, mine, picked, highlighted, grouped, groupedNext) else Modifier)
                    .onRightClick(card.id) { if (sched != null) sched.onOpenMenu() else menu = true }
                    .combinedClickable(
                        onClick = {
                            if (sched != null) sched.onEdit()
                            else if (picking) onPick()
                            else model.openEntry = card.id
                        },
                        onLongClick = { if (sched != null) sched.onOpenMenu() else onPick() },
                    )
                    .padding(horizontal = 4.dp, vertical = 2.dp),
                horizontalAlignment = if (mine) Alignment.End else Alignment.Start,
                verticalArrangement = Arrangement.spacedBy(2.dp),
            ) {
                if (showTop) {
                    if (showSender) card.author?.let { SenderHeader(it) }
                    card.replyTo?.let { ReplyQuote(it) }
                }
                Text(bigEmoji.text, fontSize = emojiSize, lineHeight = emojiSize * 1.15f)
                BubbleTags(card, hideWaiting = hideWaiting)
                BubbleMeta(card, 0, 1, false, false, timePill = true, compact = compact, hideWaiting = hideWaiting) {}
            }
            if (sched == null) EntryMenu(card, menu, onDismiss = { menu = false }, onRevealHidden = { revealed = !revealed }, onPick = onPick)
        }
        return
    }
    val hasTopPhotos = card.type != CardType.todo && shown == 0 && remember(card.id, card.updatedAt) { Doc.media(card.content).isNotEmpty() }
    val coming = if (shown == 0 && !hasTopPhotos) card.telegram?.coming else null
    val startPad = if (paged) (if (card.type == CardType.todo) 22.dp else 24.dp) else 12.dp
    val endPad = if (paged) 24.dp else 12.dp
    Box(Modifier.widthIn(max = maxWidth)) {
        Column(
            Modifier
                .testTag("journal-bubble")
                .bubbleLook(card, mine, picked, highlighted, grouped, groupedNext)
                .onRightClick(card.id) { if (sched != null) sched.onOpenMenu() else menu = true }
                // A long press picks, as on the web on a phone; for scheduled bubbles it opens the context menu.
                .combinedClickable(
                    onClick = {
                        if (sched != null) sched.onEdit()
                        else if (picking) onPick()
                        else model.openEntry = card.id
                    },
                    onLongClick = { if (sched != null) sched.onOpenMenu() else onPick() },
                ),
        ) {
            if (showTop) {
                Column(
                    Modifier.padding(start = startPad, end = endPad, top = 7.dp, bottom = if (hasTopPhotos) 4.dp else 0.dp),
                    verticalArrangement = Arrangement.spacedBy(2.dp),
                ) {
                    if (showSender) card.author?.let { SenderHeader(it) }
                    card.feed?.let { FeedSourceHeader(it) }
                    card.forwardedFrom?.let { ForwardedStrip(it) }
                    card.replyTo?.let { ReplyQuote(it) }
                }
            }
            if (hasTopPhotos) {
                AttachedPhotos(card, maxWidth, edgeToEdge = true)
            } else if (coming != null) {
                ComingMediaPreview(coming, maxWidth)
            }
            Column(
                Modifier.padding(
                    start = startPad,
                    end = endPad,
                    top = if (hasTopPhotos) 6.dp else if (showTop) 2.dp else 7.dp,
                    bottom = 5.dp,
                ),
                verticalArrangement = Arrangement.spacedBy(2.dp),
            ) {
                // In Translated (replace) mode, translated words replace the original; in Bilingual mode, original stays above a subtle bilingual block.
                if (translated != null && !bilingualMode) {
                    Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                        if (card.type == CardType.todo) TodoCheck(card)
                        Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
                            translated.pieces.firstOrNull()?.takeIf { it.isNotBlank() }?.let { Text(it, fontWeight = FontWeight.SemiBold, color = Theme.text, fontSize = Theme.entrySp(16f)) }
                            val body = translated.pieces.drop(1).joinToString("\n")
                            if (body.isNotBlank()) {
                                Text(
                                    body,
                                    color = Theme.text,
                                    fontSize = Theme.entrySp(16f),
                                    lineHeight = Theme.entrySp(22f),
                                    maxLines = if (compact && !unfolded) foldLines else Int.MAX_VALUE,
                                    overflow = if (compact && !unfolded) TextOverflow.Ellipsis else TextOverflow.Clip,
                                )
                            }
                        }
                    }
                } else {
                    if (card.type == CardType.todo) {
                        Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                            TodoCheck(card)
                            Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
                                Text(
                                    card.title, color = if (card.isDone) Theme.muted else Theme.text, fontSize = Theme.entrySp(16f),
                                    textDecoration = if (card.isDone) TextDecoration.LineThrough else null,
                                )
                                if (!blank || page > 0) BubbleText(doc, folded = !unfolded, foldLines = foldLines, revealed = revealed, memo = "${card.id}:${card.updatedAt}:$shown", clampVisual = compact)
                            }
                        }
                        if (shown == 0) AttachedPhotos(card, (maxWidth - startPad - endPad).coerceAtLeast(160.dp), edgeToEdge = false)
                    } else {
                        if (card.isStack && page == 0) {
                            val heading = card.title.trim()
                            if (heading.isNotEmpty() || blank) {
                                Row(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically) {
                                    Icon(Icons.Outlined.Layers, null, Modifier.size(15.dp), tint = Theme.accent)
                                    Text(heading.ifEmpty { "Stack" }, fontWeight = FontWeight.SemiBold, color = Theme.text, fontSize = Theme.entrySp(16f))
                                }
                            }
                        } else if (card.title.isNotBlank() && page == 0) {
                            Text(card.title, fontWeight = FontWeight.SemiBold, color = Theme.text, fontSize = Theme.entrySp(16f))
                        }
                        BubbleText(doc, folded = !unfolded, foldLines = foldLines, revealed = revealed, memo = "${card.id}:${card.updatedAt}:$shown", clampVisual = compact)
                        if (card.isStack && card.id !in model.openStacks) StackPreview(card)
                    }
                    if (bilingualMode && translated != null) {
                        BilingualBlock(
                            pieces = translated.pieces,
                            maxLines = if (compact && !unfolded) foldLines else Int.MAX_VALUE,
                        )
                    }
                }
                if (shown == 0) AttachedFiles(card)
                if (shown == 0 && card.feed?.isPttArticle == true) PttBubbleCommentsToggle(card)
                if (shown == 0 && card.liveLocation != null && card.location != null) {
                    LiveLocationBubbleView(card = card, loc = card.location!!, live = card.liveLocation!!)
                }
                BubbleTags(card, hideWaiting = hideWaiting)
                BubbleMeta(
                    card = card,
                    page = shown,
                    pages = pages.size,
                    long = long,
                    unfolded = unfolded,
                    compact = compact,
                    hideWaiting = hideWaiting,
                    translateMark = if (page == 0 && (workingTr || resolvedTr.done != null || resolvedTr.kept != null)) {
                        { BubbleTranslateMark(card, trPieces, resolvedTr, workingTr, spaceTrCfg) }
                    } else null,
                ) { unfolded = !unfolded }
            }
        }
        if (paged) {
            // The previous and next page, each the full height of a side, going round past the last or the first.
            Box(Modifier.matchParentSize()) {
                Icon(
                    Icons.Outlined.ChevronLeft, "Previous page",
                    Modifier
                        .align(Alignment.CenterStart)
                        .fillMaxHeight()
                        .width(22.dp)
                        .clickable { page = (shown - 1 + pages.size) % pages.size }
                        .padding(horizontal = 2.dp),
                    tint = Theme.accent.copy(alpha = 0.6f),
                )
                Icon(
                    Icons.Outlined.ChevronRight, "Next page",
                    Modifier
                        .align(Alignment.CenterEnd)
                        .fillMaxHeight()
                        .width(22.dp)
                        .clickable { page = (shown + 1) % pages.size }
                        .padding(horizontal = 2.dp),
                    tint = Theme.accent.copy(alpha = 0.6f),
                )
            }
        }
        if (sched == null) EntryMenu(card, menu, onDismiss = { menu = false }, onRevealHidden = { revealed = !revealed }, onPick = onPick)
    }
}

/** A pure photo, video, voice or file entry rendered as a clean frameless media bubble in the stream. */
@OptIn(ExperimentalFoundationApi::class)
@Composable
fun MediaBubbleView(
    card: Card,
    maxWidth: Dp,
    picked: Boolean = false,
    picking: Boolean = false,
    mine: Boolean = false,
    grouped: Boolean = false,
    groupedNext: Boolean = false,
    highlighted: Boolean = false,
    onPick: () -> Unit = {},
) {
    val model = LocalModel.current
    val sched = LocalScheduledBubble.current
    var menu by remember { mutableStateOf(false) }
    var viewing by remember { mutableStateOf<String?>(null) }
    val kind = remember(card.id, card.updatedAt) { dev.notesapp.core.MediaEntry.mediaKind(card) ?: "file" }
    val caption = remember(card.id, card.updatedAt) { dev.notesapp.core.MediaEntry.mediaCaption(card) }
    val media = remember(card.id, card.updatedAt) { Doc.media(card.content) }
    val files = remember(card.id, card.updatedAt) { Doc.files(card.content) }
    val visualLimit = minOf(maxWidth, dev.notesapp.core.PhotoLayout.MOST_WIDE.dp)
    val look = media.firstOrNull()?.look
    val isFramelessLook = look == "sticker" || look == "round"
    val boxLimit = when {
        look == "sticker" -> minOf(maxWidth, 180.dp)
        look == "round" -> minOf(maxWidth, 240.dp)
        (kind == "photo" || kind == "video") && media.isNotEmpty() -> {
            val m = media.first()
            val shape = dev.notesapp.core.PhotoLayout.aloneShape(mediaAspectRatio(card, m))
            minOf(visualLimit, shape.width.dp)
        }
        else -> visualLimit
    }
    Box(Modifier.widthIn(max = boxLimit)) {
        Column(
            Modifier
                .then(if (!isFramelessLook || picked || highlighted || sched != null) Modifier.bubbleLook(card, mine, picked, highlighted, grouped, groupedNext) else Modifier)
                .onRightClick(card.id) { if (sched != null) sched.onOpenMenu() else menu = true },
        ) {
            val oneOnOne = LocalOneOnOne.current
            val showSender = !mine && !grouped && !oneOnOne && card.author != null &&
        !dev.notesapp.core.SpacePresence.isOwnAuthor(card.author?.id, model.accountId, model.vault(card.vaultId))
            if (showSender || card.replyTo != null || card.forwardedFrom != null) {
                Column(Modifier.padding(start = if (isFramelessLook) 4.dp else 12.dp, end = if (isFramelessLook) 4.dp else 12.dp, top = 7.dp, bottom = 4.dp), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                    if (showSender) card.author?.let { SenderHeader(it) }
                    card.forwardedFrom?.let { ForwardedStrip(it) }
                    card.replyTo?.let { ReplyQuote(it) }
                }
            }

            if ((kind == "photo" || kind == "video") && media.isNotEmpty()) {
                val m = media.first()
                val facts = dev.notesapp.core.PhotoMeta.mediaFactsIn(card, m.id)
                when (look) {
                    "sticker" -> {
                        val side = minOf(maxWidth, 180.dp)
                        Box(
                            Modifier.size(side).combinedClickable(
                                onClick = { if (sched != null) sched.onEdit() else if (picking) onPick() else viewing = m.id },
                                onLongClick = { if (sched != null) sched.onOpenMenu() else onPick() },
                            ),
                            contentAlignment = Alignment.Center,
                        ) {
                            val stillThumb: @Composable () -> Unit = {
                                FillThumb(m, card.vaultId, Modifier.fillMaxSize(), facts = facts, cornerRadius = 0.dp)
                            }
                            if (m is Doc.Media.Video) {
                                TransparentWebmStickerOverlay(
                                    cacheKey = "att:${m.file.id}",
                                    loadWebmFile = { Attachments.fileFor(m.file.id, m.file.name.ifEmpty { "sticker.webm" }, model) },
                                    maxSide = 256,
                                    modifier = Modifier.fillMaxSize(),
                                    fallback = stillThumb,
                                )
                            } else {
                                val motion = facts?.motion?.takeIf(dev.notesapp.core.PhotoMeta::isStickerAnimation)
                                if (motion != null) {
                                    AnimatedStickerBytesOverlay(
                                        cacheKey = motion.id,
                                        loadBytes = { Attachments.data(motion.id, model) },
                                        modifier = Modifier.fillMaxSize(),
                                        fallback = stillThumb,
                                    )
                                } else {
                                    stillThumb()
                                }
                            }
                        }
                    }
                    "round" -> {
                        val diameter = minOf(maxWidth, 240.dp)
                        Box(
                            Modifier.size(diameter).clip(CircleShape).combinedClickable(
                                onClick = { if (sched != null) sched.onEdit() else if (picking) onPick() else viewing = m.id },
                                onLongClick = { if (sched != null) sched.onOpenMenu() else onPick() },
                            ),
                            contentAlignment = Alignment.Center,
                        ) {
                            FillThumb(m, card.vaultId, Modifier.fillMaxSize(), facts = facts, cornerRadius = 0.dp)
                            if (m is Doc.Media.Video) {
                                InlineLoopVideo(m.file, Modifier.fillMaxSize())
                                VideoMark(m.file.duration, Modifier.align(Alignment.BottomCenter).padding(bottom = 8.dp))
                            }
                        }
                    }
                    else -> {
                        val shape = dev.notesapp.core.PhotoLayout.aloneShape(mediaAspectRatio(card, m, facts))
                        val wDp = minOf(visualLimit, shape.width.dp)
                        val effectiveRatio = (shape.ratio ?: 1.25).toFloat()
                        val hDp = (wDp.value / effectiveRatio).coerceIn(110f, dev.notesapp.core.PhotoLayout.MOST_TALL.toFloat()).dp
                        Box(
                            Modifier.size(wDp, hDp).combinedClickable(
                                onClick = { if (sched != null) sched.onEdit() else if (picking) onPick() else viewing = m.id },
                                onLongClick = { if (sched != null) sched.onOpenMenu() else onPick() },
                            ),
                        ) {
                            FillThumb(m, card.vaultId, Modifier.fillMaxSize(), facts = facts, cornerRadius = 0.dp)
                            if (m is Doc.Media.Video && look == "gif") {
                                InlineLoopVideo(m.file, Modifier.fillMaxSize())
                                GifBadge(Modifier.align(Alignment.TopEnd))
                            }
                        }
                    }
                }
            } else if (kind == "audio" && files.isNotEmpty()) {
                Box(Modifier.padding(start = 8.dp, end = 8.dp, top = 6.dp).combinedClickable(onClick = { if (sched != null) sched.onEdit() else if (picking) onPick() }, onLongClick = { if (sched != null) sched.onOpenMenu() else onPick() })) {
                    VoicePlayer(files.first(), card.vaultId, card)
                }
            } else if (files.isNotEmpty()) {
                Box(Modifier.padding(start = 8.dp, end = 8.dp, top = 6.dp).combinedClickable(onClick = { if (sched != null) sched.onEdit() else if (picking) onPick() }, onLongClick = { if (sched != null) sched.onOpenMenu() else onPick() })) {
                    FileChip(files.first(), card.vaultId)
                }
            }

            val trRev = Translations.revision
            val trPieces = remember(card.id, card.updatedAt, caption, model.index) {
                if (caption.isNotEmpty()) dev.notesapp.core.TranslationCore.extractCardTranslationPieces(card, model.index.titleOf) else null
            }
            val spaceTrCfg = remember(card.vaultId, trRev) { Translations.configFor(card.vaultId) }
            val skipLangs = Translations.skipLangs
            val savedTr = Translations.savedOf(card.id)
            val workingTr = Translations.isWorking(card.id)
            val resolvedTr = remember(card.id, card.updatedAt, savedTr, card.sentTranslation, trPieces, spaceTrCfg, skipLangs, mine) {
                if (trPieces != null) {
                    dev.notesapp.core.TranslationCore.resolveBubbleTranslation(
                        sentTranslation = card.sentTranslation,
                        pieces = trPieces,
                        translation = savedTr,
                        autoOn = spaceTrCfg.enabled,
                        targetTo = if (spaceTrCfg.enabled) spaceTrCfg.to else null,
                        mode = if (spaceTrCfg.enabled) spaceTrCfg.mode else null,
                        skipLangs = skipLangs,
                        mine = mine,
                    )
                } else {
                    dev.notesapp.core.ResolvedBubbleTranslation(null, null, null, null, false, false, true)
                }
            }
            LaunchedEffect(card.id, card.updatedAt, sched != null, spaceTrCfg.enabled, spaceTrCfg.to, skipLangs, trPieces, resolvedTr.skipAutoRequest) {
                if (sched == null && spaceTrCfg.enabled && trPieces != null && !resolvedTr.skipAutoRequest) {
                    Translations.requestAutoTranslate(card, trPieces, model)
                }
            }
            val translatedCap = resolvedTr.done
            val capBilingual = resolvedTr.bilingual

            Column(
                Modifier.padding(
                    start = if (isFramelessLook) 4.dp else 12.dp,
                    end = if (isFramelessLook) 4.dp else 12.dp,
                    top = if (caption.isEmpty()) 4.dp else 6.dp,
                    bottom = 6.dp,
                ),
                verticalArrangement = Arrangement.spacedBy(2.dp),
            ) {
                if (caption.isNotEmpty()) {
                    if (translatedCap != null && !capBilingual) {
                        val trCapText = translatedCap.pieces.filter { it.isNotBlank() }.joinToString("\n")
                        Text(trCapText.ifEmpty { caption }, color = Theme.text, fontSize = Theme.entrySp(15f), lineHeight = Theme.entrySp(21f))
                    } else {
                        Text(caption, color = Theme.text, fontSize = Theme.entrySp(15f), lineHeight = Theme.entrySp(21f))
                        if (capBilingual && translatedCap != null) {
                            BilingualBlock(translatedCap.pieces)
                        }
                    }
                }
                BubbleTags(card)
                BubbleMeta(
                    card = card,
                    page = 0,
                    pages = 1,
                    long = false,
                    unfolded = false,
                    timePill = isFramelessLook,
                    translateMark = if (caption.isNotEmpty() && (workingTr || resolvedTr.done != null || resolvedTr.kept != null)) {
                        { BubbleTranslateMark(card, trPieces, resolvedTr, workingTr, spaceTrCfg) }
                    } else null,
                ) {}
            }
        }
        if (sched == null) EntryMenu(card, menu, onDismiss = { menu = false }, onRevealHidden = {}, onPick = onPick)
    }
    viewing?.let { start ->
        MediaViewer(media, start, card.vaultId, mapOf(start to card)) { viewing = null }
    }
}

/**
 * Multiple pure photo/video entries sent together in one batch, rendered as a Telegram/WhatsApp-style album bubble
 * where each tile stays whole at its own shape (`PhotoLayout.albumLayout`).
 */
@OptIn(ExperimentalFoundationApi::class)
@Composable
fun MediaBatchBubbleView(
    items: List<dev.notesapp.core.StreamItem>,
    maxWidth: Dp,
    picked: Set<String> = emptySet(),
    picking: Boolean = false,
    mine: Boolean = false,
    grouped: Boolean = false,
    groupedNext: Boolean = false,
    highlightedId: String? = null,
    onPick: (String) -> Unit = {},
) {
    val model = LocalModel.current
    var menuCard by remember { mutableStateOf<Card?>(null) }
    var viewing by remember { mutableStateOf<String?>(null) }
    data class Tile(val card: Card, val media: Doc.Media, val facts: dev.notesapp.core.PhotoFacts?)
    val entries = remember(items) {
        items.mapNotNull { item ->
            val m = Doc.media(item.card.content).firstOrNull() ?: return@mapNotNull null
            Tile(item.card, m, dev.notesapp.core.PhotoMeta.mediaFactsIn(item.card, m.id))
        }
    }
    val lead = entries.firstOrNull()?.card ?: return
    val allMedia = entries.map { it.media }
    val entryMap = entries.associate { it.media.id to it.card }
    val allPicked = entries.all { it.card.id in picked }
    val highlighted = entries.any { it.card.id == highlightedId }
    val captions = entries.mapIndexedNotNull { idx, e ->
        val c = dev.notesapp.core.MediaEntry.mediaCaption(e.card)
        if (c.isEmpty()) null else idx to c
    }
    val firstCaption = captions.firstOrNull()?.second ?: ""
    val extraCaptions = maxOf(0, captions.size - 1)
    val visible = entries.take(6)
    val extra = maxOf(0, entries.size - 6)
    val ratios = visible.map { mediaAspectRatio(it.card, it.media, it.facts) }
    val layout = remember(ratios) { dev.notesapp.core.PhotoLayout.albumLayout(ratios) }
    val width = minOf(maxWidth, layout.width.dp)

    @Composable
    fun CollageTile(tile: Tile, more: Int, modifier: Modifier) {
        val isSel = tile.card.id in picked
        Box(modifier.fillMaxHeight()) {
            FillThumb(
                tile.media, tile.card.vaultId,
                Modifier.fillMaxSize().combinedClickable(
                    onClick = { if (picking) onPick(tile.card.id) else viewing = tile.media.id },
                    onLongClick = { onPick(tile.card.id) },
                ),
                facts = tile.facts,
                cornerRadius = 0.dp,
            )
            if (more > 0) {
                Box(Modifier.matchParentSize().background(Color.Black.copy(alpha = 0.45f)), contentAlignment = Alignment.Center) {
                    Text("+$more", color = Color.White, fontSize = 18.sp, fontWeight = FontWeight.Bold)
                }
            }
            if (isSel) {
                Box(Modifier.matchParentSize().border(3.dp, Theme.accent))
            }
        }
    }

    Box(Modifier.width(width)) {
        Column(
            Modifier
                .bubbleLook(lead, mine, allPicked, highlighted, grouped, groupedNext)
                .onRightClick(lead.id) { menuCard = lead },
        ) {
            val oneOnOne = LocalOneOnOne.current
            val showSender = !mine && !grouped && !oneOnOne && lead.author != null && lead.author?.id != model.accountId
            if (showSender || lead.replyTo != null || lead.forwardedFrom != null) {
                Column(Modifier.padding(start = 12.dp, end = 12.dp, top = 7.dp, bottom = 4.dp), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                    if (showSender) lead.author?.let { SenderHeader(it) }
                    lead.forwardedFrom?.let { ForwardedStrip(it) }
                    lead.replyTo?.let { ReplyQuote(it) }
                }
            }

            val gap = 2.dp
            Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(gap)) {
                layout.rows.forEachIndexed { rIdx, row ->
                    val rowRatio = layout.ratios[rIdx].toFloat().coerceAtLeast(0.5f)
                    val rowH = (width.value / rowRatio).coerceIn(72f, 260f).dp
                    Row(Modifier.fillMaxWidth().height(rowH), horizontalArrangement = Arrangement.spacedBy(gap)) {
                        for (idx in row) {
                            val weight = (ratios[idx]?.let { dev.notesapp.core.PhotoLayout.shownRatio(it) } ?: 1.0).toFloat()
                            CollageTile(visible[idx], if (idx == visible.lastIndex) extra else 0, Modifier.weight(weight))
                        }
                    }
                }
            }

            Column(
                Modifier.padding(start = 12.dp, end = 12.dp, top = if (firstCaption.isEmpty()) 4.dp else 6.dp, bottom = 6.dp),
                verticalArrangement = Arrangement.spacedBy(3.dp),
            ) {
                if (firstCaption.isNotEmpty()) {
                    Row(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically) {
                        Text(firstCaption, color = Theme.text, fontSize = Theme.entrySp(15f), modifier = Modifier.weight(1f, fill = false))
                        if (extraCaptions > 0) {
                            Text(
                                "+$extraCaptions more ${if (extraCaptions == 1) "caption" else "captions"}",
                                color = Theme.accent,
                                fontSize = 12.sp,
                                fontWeight = FontWeight.SemiBold,
                                modifier = Modifier.clickable {
                                    val targetIdx = captions.getOrNull(1)?.first ?: 0
                                    viewing = entries[targetIdx].media.id
                                },
                            )
                        }
                    }
                }
                BubbleTags(lead)
                BubbleMeta(lead, 0, 1, false, false) {}
            }
        }
        menuCard?.let { c -> EntryMenu(c, true, onDismiss = { menuCard = null }, onRevealHidden = {}, onPick = { onPick(c.id) }) }
    }
    viewing?.let { start ->
        MediaViewer(allMedia, start, lead.vaultId, entryMap) { viewing = null }
    }
}

/** Compact sender avatar + name shown on another member's entry, tinted in the sender's deterministic chat color. */
@Composable
private fun SenderHeader(author: CardAuthor) {
    val pic = author.picture
    val isImg = SpacePresence.isImageAvatar(pic)
    val image by androidx.compose.runtime.produceState<androidx.compose.ui.graphics.ImageBitmap?>(null, pic) {
        value = if (pic != null && isImg) WebImages.load(pic) else null
    }
    val tint = Theme.sender(author.id)
    Row(
        Modifier.padding(bottom = 2.dp),
        horizontalArrangement = Arrangement.spacedBy(5.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        val bmp = image
        when {
            bmp != null -> androidx.compose.foundation.Image(
                bmp, null,
                Modifier.size(18.dp).clip(CircleShape),
                contentScale = androidx.compose.ui.layout.ContentScale.Crop,
            )
            pic != null && !isImg -> Box(Modifier.size(18.dp).clip(CircleShape).background(Theme.sunken), contentAlignment = Alignment.Center) {
                Text(pic, fontSize = 11.sp)
            }
            else -> {
                val letter = author.name.trim().firstOrNull()?.uppercase() ?: "?"
                Box(Modifier.size(18.dp).clip(CircleShape).background(tint.copy(alpha = 0.22f)), contentAlignment = Alignment.Center) {
                    Text(letter, fontSize = 10.sp, fontWeight = FontWeight.Bold, color = tint)
                }
            }
        }
        Text(author.name, fontSize = 12.sp, fontWeight = FontWeight.SemiBold, color = tint, maxLines = 1, overflow = TextOverflow.Ellipsis)
    }
}

@Composable
private fun ForwardedStrip(from: String) {
    Text(
        buildAnnotatedString {
            append("Forwarded from ")
            withStyle(SpanStyle(color = Theme.accent, fontWeight = FontWeight.SemiBold)) { append(from) }
        },
        fontSize = 12.sp,
        color = Theme.muted,
        maxLines = 1,
        overflow = TextOverflow.Ellipsis,
    )
}

/**
 * A centered system event line in a shared or imported chat ("Ann added Sam", "You pinned “…”"), matching web's
 * `ServiceLine` / `EventLine`: small, centered, no pill, an icon + plain words + time.
 */
@OptIn(ExperimentalFoundationApi::class)
@Composable
fun ServiceLineView(
    card: Card,
    at: Long,
    picked: Boolean = false,
    picking: Boolean = false,
    onPick: () -> Unit = {},
) {
    val model = LocalModel.current
    val isServerEvent = dev.notesapp.core.SpaceEvents.isEventLine(card.id)
    var menu by remember { mutableStateOf(false) }
    val pinned = if (card.service == "pinned") card.replyTo else null
    val target = pinned?.let { model.card(it.id)?.takeIf { c -> c.isEntry && !c.deleted } }
    val quote = target?.displayTitle ?: pinned?.preview
    val words = if (pinned != null) {
        dev.notesapp.core.SpaceEvents.eventLine(
            dev.notesapp.core.SpaceEvent(
                id = card.id,
                at = at,
                actor = dev.notesapp.core.EventPerson(card.author?.id, card.author?.name ?: "Someone"),
                kind = "pinned",
            ),
            model.accountId,
            quote,
        )
    } else {
        card.displayTitle
    }
    val icon = when (card.service) {
        "pinned" -> Icons.Outlined.PushPin
        "created" -> Icons.Outlined.ChatBubbleOutline
        "added", "joined" -> Icons.Outlined.PersonAdd
        "left", "removed" -> Icons.Outlined.PersonRemove
        "renamed" -> Icons.Outlined.Edit
        else -> Icons.Outlined.Info
    }
    Box(Modifier.fillMaxWidth().padding(vertical = 2.dp), contentAlignment = Alignment.Center) {
        val clickMod = when {
            isServerEvent -> Modifier
            picking -> Modifier.clickable(onClick = onPick)
            pinned != null -> Modifier.combinedClickable(onClick = { model.jump(pinned.id) }, onLongClick = onPick)
            else -> Modifier.combinedClickable(onClick = {}, onLongClick = onPick)
        }
        Row(
            Modifier
                .widthIn(max = 520.dp)
                .clip(RoundedCornerShape(8.dp))
                .background(if (picked) Theme.accentSoft else Color.Transparent)
                .then(if (!isServerEvent) Modifier.onRightClick(card.id) { menu = true } else Modifier)
                .then(clickMod)
                .padding(horizontal = 8.dp, vertical = 2.dp),
            horizontalArrangement = Arrangement.spacedBy(6.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Icon(icon, null, Modifier.size(14.dp), tint = Theme.muted.copy(alpha = 0.8f))
            Text(
                words,
                Modifier.weight(1f, fill = false),
                fontSize = 12.sp,
                lineHeight = 16.sp,
                color = Theme.muted,
                textAlign = TextAlign.Center,
            )
            Text(formatMillis(at, date = null), fontSize = 11.sp, color = Theme.muted.copy(alpha = 0.75f))
        }
        if (!isServerEvent) EntryMenu(card, menu, onDismiss = { menu = false }, onRevealHidden = {}, onPick = onPick)
    }
}

/** Quoted message header on a reply bubble, tinted in the quoted sender's color; tapping scrolls to the original entry. */
@Composable
private fun ReplyQuote(reply: CardReply) {
    val model = LocalModel.current
    val live = model.card(reply.id)?.takeIf { it.isEntry && !it.deleted }
    val who = live?.author?.name ?: reply.authorName
    val by = live?.author?.id
    val trRev = Translations.revision
    val snippet = remember(reply, live?.id, live?.updatedAt, trRev) {
        Translations.translatedSnippetForReply(reply, live, model)
    }
    val stripe = if (by != null && by != model.accountId) Theme.sender(by) else Theme.accent
    val bg = if (by != null && by != model.accountId) stripe.copy(alpha = 0.10f) else Theme.sunken.copy(alpha = 0.65f)
    Row(
        Modifier
            .fillMaxWidth()
            .padding(bottom = 2.dp)
            .clip(RoundedCornerShape(6.dp))
            .background(bg)
            .drawBehind { drawLine(stripe, Offset(0f, 0f), Offset(0f, size.height), strokeWidth = 2.5.dp.toPx()) }
            .clickable { model.jump(reply.id) }
            .padding(start = 8.dp, end = 6.dp, top = 4.dp, bottom = 4.dp),
    ) {
        Column(verticalArrangement = Arrangement.spacedBy(1.dp)) {
            if (!who.isNullOrBlank()) {
                Text(who, fontSize = 11.sp, fontWeight = FontWeight.SemiBold, color = stripe, maxLines = 1, overflow = TextOverflow.Ellipsis)
            }
            Text(snippet, fontSize = 12.sp, color = Theme.muted, maxLines = 1, overflow = TextOverflow.Ellipsis)
        }
    }
}

/** A todo's checkbox: ticking it finishes it, or moves a repeating one on. */
@Composable
fun TodoCheck(card: Card) {
    val model = LocalModel.current
    val sched = LocalScheduledBubble.current
    val accent = Theme.accent
    val onAccent = Theme.onAccent
    val muted = Theme.muted
    val isDone = card.isDone
    val isWaiting = card.waiting
    val desc = if (isDone) "Done" else "Not done"
    val enabled = if (sched != null) (!sched.locked && !sched.readOnly && !sched.busy && sched.onToggleTodo != null) else model.canEdit(card)
    Box(
        Modifier
            .size(22.dp)
            .clip(RoundedCornerShape(5.dp))
            .semantics { contentDescription = desc }
            .toggleable(value = isDone, enabled = enabled, role = Role.Checkbox) {
                if (sched != null) sched.onToggleTodo?.invoke() else model.setDone(card, it)
            },
        contentAlignment = Alignment.Center,
    ) {
        Spacer(
            Modifier
                .size(18.dp)
                .drawWithCache {
                    val r = 4.dp.toPx()
                    val corner = CornerRadius(r, r)
                    val strokeW = 1.6.dp.toPx()
                    val half = strokeW / 2f
                    val inset = Offset(half, half)
                    val insetSize = Size(size.width - strokeW, size.height - strokeW)
                    val openStroke = Stroke(width = strokeW)
                    val dashStroke = Stroke(
                        width = strokeW,
                        pathEffect = PathEffect.dashPathEffect(floatArrayOf(3.5.dp.toPx(), 2.5.dp.toPx())),
                    )
                    val checkPath = Path().apply {
                        moveTo(size.width * 0.24f, size.height * 0.52f)
                        lineTo(size.width * 0.43f, size.height * 0.71f)
                        lineTo(size.width * 0.77f, size.height * 0.31f)
                    }
                    val checkStroke = Stroke(
                        width = 2.dp.toPx(),
                        cap = StrokeCap.Round,
                        join = StrokeJoin.Round,
                    )
                    onDrawBehind {
                        when {
                            isDone -> {
                                drawRoundRect(accent, cornerRadius = corner)
                                drawPath(checkPath, color = onAccent, style = checkStroke)
                            }
                            isWaiting -> drawRoundRect(muted, topLeft = inset, size = insetSize, cornerRadius = corner, style = dashStroke)
                            else -> drawRoundRect(muted, topLeft = inset, size = insetSize, cornerRadius = corner, style = openStroke)
                        }
                    }
                },
        )
    }
}

private const val DEFAULT_FOLD_LINES = 6
private const val COMPACT_FOLD_LINES = 2

/**
 * A document's text as a bubble shows it: lines with list markers, code blocks apart, links pressable, hidden words
 * under dots until shown, folded to `foldLines` paragraph lines when `folded`.
 */
@Composable
private fun BubbleText(doc: JsonElement, folded: Boolean = true, foldLines: Int = DEFAULT_FOLD_LINES, revealed: Boolean = false, memo: String? = null, clampVisual: Boolean = false) {
    val model = LocalModel.current
    // `memo` names the card version and page shown, a cheaper key than the document; links show under the index's titles.
    val parts = remember(memo ?: doc, model.shown) { Doc.previewParts(doc, model.shown.titleOf, markCode = true, hidden = Doc.Hidden.mark, markCards = true) }
    val limited = remember(parts, folded, foldLines) { if (folded) fold(parts, foldLines) else parts }
    val sunken = Theme.sunken
    val muted = Theme.muted
    val accent = Theme.accent
    val accentSoft = Theme.accentSoft
    val mentions = LocalSpaceMembers.current
    val mentionColors = mentions.mapValues { (_, m) -> Theme.sender(m.id) }
    // Hidden stretches pressed to show, by their place in the text, as the web's: each shown or hidden on its own.
    var shown by remember(memo ?: doc) { mutableStateOf(setOf<Int>()) }
    var start = 0
    Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
        for (part in limited) {
            when (part) {
                is Doc.PreviewPart.Text -> {
                    val text = remember(part) { part.lines.joinToString("\n") }
                    val from = start
                    start += remember(text) { text.count { it.toString() == Doc.HIDE_OPEN } }
                    val styled = remember(text, revealed, sunken, muted, accent, accentSoft, shown, from, mentions, model.shown) {
                        attributed(
                            text, revealed, sunken, muted, accent, shown, from, mentions, mentionColors, accentSoft,
                            onCardLink = { id ->
                                val target = model.shown.byId[id]
                                if (target != null && !target.deleted && id !in model.shown.lockedCards) model.openEntry = id
                            },
                            isDeadCard = { id ->
                                val target = model.shown.byId[id]
                                target == null || target.deleted || id in model.shown.lockedCards
                            },
                        ) { n -> shown = if (n in shown) shown - n else shown + n }
                    }
                    val covered = styled.getStringAnnotations("hidden-cover", 0, styled.length)
                    val isScheduled = LocalScheduledBubble.current != null
                    val renderText: @Composable () -> Unit = {
                        if (covered.isEmpty()) {
                            Text(
                                styled,
                                color = Theme.text,
                                fontSize = Theme.entrySp(16f),
                                lineHeight = Theme.entrySp(22f),
                                // Board cards (`clampVisual`) also cap wrapped lines so one long paragraph stays compact.
                                maxLines = if (folded && clampVisual) foldLines else Int.MAX_VALUE,
                                overflow = if (folded && clampVisual) TextOverflow.Ellipsis else TextOverflow.Clip,
                            )
                        } else {
                            DriftingHiddenText(styled, covered)
                        }
                    }
                    if (isScheduled) renderText() else SelectionContainer { renderText() }
                }
                is Doc.PreviewPart.Code -> CodeSnippet(part.text, part.language)
            }
        }
    }
}

/** The first `lines` lines of a preview. */
private fun fold(parts: List<Doc.PreviewPart>, lines: Int): List<Doc.PreviewPart> {
    var left = lines
    val out = mutableListOf<Doc.PreviewPart>()
    for (part in parts) {
        if (left <= 0) break
        when (part) {
            is Doc.PreviewPart.Text -> { out.add(Doc.PreviewPart.Text(part.lines.take(left))); left -= minOf(left, part.lines.size) }
            is Doc.PreviewPart.Code -> {
                val codeLines = part.text.split("\n")
                out.add(part.copy(text = codeLines.take(left).joinToString("\n")))
                left -= minOf(left, codeLines.size)
            }
        }
    }
    return out
}

/**
 * Text with inline code in a code font, hidden words as dots (each pressed to show it, and again to hide it, by
 * `toggle`), and web addresses as links. `from` numbers its first hidden stretch.
 */
private fun attributed(
    text: String, revealed: Boolean, sunken: Color, muted: Color, accent: Color,
    shown: Set<Int> = emptySet(), from: Int = 0,
    mentions: Map<String, SpaceMemberItem> = emptyMap(),
    mentionColors: Map<String, Color> = emptyMap(),
    accentSoft: Color = Color.Transparent,
    onCardLink: ((String) -> Unit)? = null,
    isDeadCard: ((String) -> Boolean)? = null,
    toggle: ((Int) -> Unit)? = null,
): AnnotatedString = buildAnnotatedString {
    var inCode = false
    var inHidden = false
    var hiddenAt = from - 1
    val run = StringBuilder()
    fun appendWithMentions(piece: String, base: SpanStyle) {
        if (mentions.isEmpty() || '@' !in piece) {
            withStyle(base) { append(piece) }
            return
        }
        var cursor = 0
        for (m in Aliases.MENTION_TOKEN.findAll(piece)) {
            val handle = m.groupValues[2].lowercase()
            val member = mentions[handle] ?: continue
            val atStart = m.range.first + m.groupValues[1].length
            val atEnd = m.range.last + 1
            if (atStart > cursor) withStyle(base) { append(piece.substring(cursor, atStart)) }
            val tint = mentionColors[handle] ?: accent
            val pillStyle = SpanStyle(
                color = if (member.isYou) accent else tint,
                fontWeight = FontWeight.SemiBold,
                background = if (member.isYou) accentSoft else tint.copy(alpha = 0.14f),
            )
            withStyle(base.merge(pillStyle)) { append(piece.substring(atStart, atEnd)) }
            cursor = atEnd
        }
        if (cursor < piece.length) withStyle(base) { append(piece.substring(cursor)) }
    }
    fun flush() {
        if (run.isEmpty()) return
        val s = run.toString()
        val open = revealed || hiddenAt in shown
        if (inHidden && toggle != null) {
            val n = hiddenAt
            withLink(LinkAnnotation.Clickable("hidden$n", linkInteractionListener = { toggle(n) })) {
                if (open) {
                    withStyle(SpanStyle(background = sunken)) { append(s) }
                } else {
                    pushStringAnnotation("hidden-cover", "$n")
                    withStyle(SpanStyle(color = Color.Transparent)) { append(s) }
                    pop()
                }
            }
        } else if (inHidden && !open) {
            pushStringAnnotation("hidden-cover", "$hiddenAt")
            withStyle(SpanStyle(color = Color.Transparent)) { append(s) }
            pop()
        } else if (inCode) {
            withStyle(SpanStyle(fontFamily = Theme.mono, background = sunken, fontSize = 14.sp)) { append(s) }
        } else {
            for ((piece, href) in Doc.splitLinks(s)) {
                val bg = if (inHidden) SpanStyle(background = sunken) else SpanStyle()
                if (href != null) {
                    withLink(LinkAnnotation.Url(href, TextLinkStyles(SpanStyle(color = accent, textDecoration = TextDecoration.Underline)))) { withStyle(bg) { append(piece) } }
                } else appendWithMentions(piece, bg)
            }
        }
        run.clear()
    }
    var i = 0
    while (i < text.length) {
        when (text[i].toString()) {
            Doc.CODE_OPEN -> { flush(); inCode = true; i++ }
            Doc.CODE_CLOSE -> { flush(); inCode = false; i++ }
            Doc.HIDE_OPEN -> { flush(); inHidden = true; hiddenAt++; i++ }
            Doc.HIDE_CLOSE -> { flush(); inHidden = false; i++ }
            Doc.CARD_OPEN -> {
                val sep = text.indexOf(Doc.CARD_SEP, i + 1)
                val close = if (sep > 0) text.indexOf(Doc.CARD_CLOSE, sep + 1) else -1
                if (sep > 0 && close > sep) {
                    val cardId = text.substring(i + 1, sep)
                    val label = text.substring(sep + 1, close)
                    val hiddenCovered = inHidden && !(revealed || hiddenAt in shown)
                    if (hiddenCovered) {
                        run.append(label)
                    } else {
                        flush()
                        val dead = isDeadCard?.invoke(cardId) == true
                        val bg = if (inHidden) sunken else accentSoft
                        if (dead || onCardLink == null) {
                            withStyle(SpanStyle(color = muted, background = sunken)) { append(label) }
                        } else {
                            withLink(
                                LinkAnnotation.Clickable(
                                    "card:$cardId",
                                    TextLinkStyles(SpanStyle(color = accent, fontWeight = FontWeight.Medium, background = bg)),
                                    linkInteractionListener = { onCardLink(cardId) },
                                ),
                            ) { append(label) }
                        }
                    }
                    i = close + 1
                } else {
                    run.append(text[i])
                    i++
                }
            }
            else -> { run.append(text[i]); i++ }
        }
    }
    flush()
}

private data class DustDot(val x: Float, val y: Float, val r: Float, val a: Float)

private val dustLayer1 = listOf(
    DustDot(1.2f, 3.1f, 0.8f, 0.7f), DustDot(7.8f, 2.4f, 0.65f, 0.9f), DustDot(12.4f, 2.4f, 0.8f, 0.8f),
    DustDot(17.2f, 1.1f, 0.7f, 0.8f), DustDot(21.1f, 0.8f, 0.8f, 0.7f), DustDot(26.7f, 3.6f, 0.65f, 0.7f),
    DustDot(4.1f, 8.6f, 0.7f, 0.6f), DustDot(10.9f, 5.8f, 0.9f, 0.7f), DustDot(16.8f, 8.5f, 0.55f, 0.6f),
    DustDot(22.2f, 10.8f, 0.8f, 0.6f), DustDot(28.5f, 8.7f, 0.7f, 0.55f), DustDot(1.8f, 13.5f, 0.7f, 0.7f),
    DustDot(9.0f, 14.5f, 0.8f, 0.55f), DustDot(13.1f, 11.1f, 0.9f, 0.8f), DustDot(17.5f, 17.5f, 0.9f, 0.9f),
    DustDot(25.1f, 14.2f, 0.65f, 0.6f), DustDot(4.0f, 19.1f, 0.7f, 0.9f), DustDot(11.9f, 22.1f, 0.6f, 0.9f),
    DustDot(19.2f, 19.0f, 0.65f, 0.7f), DustDot(22.7f, 21.5f, 0.8f, 0.8f), DustDot(28.2f, 19.8f, 0.6f, 0.95f),
)

private val dustLayer2 = listOf(
    DustDot(3.8f, 5.2f, 0.9f, 0.5f), DustDot(9.9f, 0.8f, 0.7f, 0.7f), DustDot(16.6f, 5.7f, 0.7f, 0.5f),
    DustDot(20.1f, 1.4f, 0.8f, 0.7f), DustDot(3.4f, 9.0f, 0.8f, 0.6f), DustDot(10.5f, 6.2f, 0.65f, 0.7f),
    DustDot(13.2f, 10.3f, 0.65f, 0.5f), DustDot(1.2f, 13.2f, 0.6f, 0.85f), DustDot(6.9f, 16.2f, 0.85f, 0.8f),
    DustDot(11.8f, 12.2f, 0.8f, 0.8f), DustDot(16.3f, 16.8f, 0.6f, 0.55f), DustDot(18.5f, 12.6f, 0.55f, 0.45f),
)

/** Text with covered hidden stretches drawn under two opposing layers of drifting dust dots, matching the web app. */
@Composable
private fun DriftingHiddenText(styled: AnnotatedString, covered: List<AnnotatedString.Range<String>>) {
    var layout by remember { mutableStateOf<TextLayoutResult?>(null) }
    val textColor = Theme.text
    val transition = rememberInfiniteTransition(label = "hiddenDust")
    val phase by transition.animateFloat(
        initialValue = 0f,
        targetValue = 1f,
        animationSpec = infiniteRepeatable(tween(7000, easing = LinearEasing), RepeatMode.Restart),
        label = "hiddenDustPhase",
    )
    Text(
        styled,
        Modifier.drawWithContent {
            drawContent()
            layout?.let { drawHiddenDust(it, covered, textColor, phase) }
        },
        color = textColor,
        fontSize = Theme.entrySp(16f),
        lineHeight = Theme.entrySp(22f),
        onTextLayout = { layout = it },
    )
}

private fun DrawScope.drawHiddenDust(layout: TextLayoutResult, ranges: List<AnnotatedString.Range<String>>, color: Color, phase: Float) {
    val textLen = layout.layoutInput.text.length
    val padX = 1.dp.toPx()
    val corner = CornerRadius(3.dp.toPx())
    val t1W = 30.dp.toPx()
    val t1H = 24.dp.toPx()
    val t2W = 21.dp.toPx()
    val t2H = 18.dp.toPx()
    for (range in ranges) {
        if (range.start >= range.end || range.end > textLen) continue
        val firstLine = layout.getLineForOffset(range.start)
        val lastLine = layout.getLineForOffset(range.end - 1)
        for (line in firstLine..lastLine) {
            val lineStart = if (line == firstLine) range.start else layout.getLineStart(line)
            val lineEnd = if (line == lastLine) range.end else layout.getLineEnd(line, visibleEnd = true)
            if (lineEnd <= lineStart) continue
            val startBox = layout.getBoundingBox(lineStart)
            val endBox = layout.getBoundingBox(lineEnd - 1)
            val left = minOf(startBox.left, endBox.left) - padX
            val right = maxOf(startBox.right, endBox.right) + padX
            val top = layout.getLineTop(line)
            val bottom = layout.getLineBottom(line)
            if (right <= left || bottom <= top) continue
            val rect = Rect(left, top, right, bottom)
            val clip = Path().apply { addRoundRect(RoundRect(rect, corner)) }
            clipPath(clip) {
                drawDustLayer(rect, t1W, t1H, dustLayer1, phase * t1W, -phase * t1H, color)
                drawDustLayer(rect, t2W, t2H, dustLayer2, -phase * t2W, phase * t2H, color)
            }
        }
    }
}

private fun DrawScope.drawDustLayer(rect: Rect, tileW: Float, tileH: Float, dots: List<DustDot>, dx: Float, dy: Float, color: Color) {
    val ox = dx % tileW
    val oy = dy % tileH
    val startX = floor((rect.left - ox) / tileW) * tileW + ox - tileW
    val startY = floor((rect.top - oy) / tileH) * tileH + oy - tileH
    val dpPx = 1.dp.toPx()
    var ty = startY
    while (ty < rect.bottom + tileH) {
        var tx = startX
        while (tx < rect.right + tileW) {
            for (d in dots) {
                val cx = tx + d.x * dpPx
                val cy = ty + d.y * dpPx
                val r = d.r * dpPx
                if (cx + r < rect.left || cx - r > rect.right || cy + r < rect.top || cy - r > rect.bottom) continue
                drawCircle(color.copy(alpha = d.a), radius = r, center = Offset(cx, cy))
            }
            tx += tileW
        }
        ty += tileH
    }
}

internal fun highlightCode(text: String, language: String?, palette: Palette): AnnotatedString =
    buildAnnotatedString {
        for (token in CodeHighlight.tokenize(text, language)) {
            val style = when (token.role) {
                CodeHighlight.Role.KEYWORD -> SpanStyle(color = palette.codeKeyword)
                CodeHighlight.Role.STRING -> SpanStyle(color = palette.codeString)
                CodeHighlight.Role.NUMBER -> SpanStyle(color = palette.codeNumber)
                CodeHighlight.Role.COMMENT -> SpanStyle(color = palette.codeComment, fontStyle = androidx.compose.ui.text.font.FontStyle.Italic)
                CodeHighlight.Role.TITLE -> SpanStyle(color = palette.codeTitle)
                CodeHighlight.Role.TYPE -> SpanStyle(color = palette.codeType)
                CodeHighlight.Role.META -> SpanStyle(color = palette.codeMeta)
                CodeHighlight.Role.PLAIN -> SpanStyle(color = palette.text)
            }
            withStyle(style) { append(token.text) }
        }
    }

/** A code block in a bubble: in a code font, kept as typed, colored by its language, its language named over it, with a copy button. */
@Composable
internal fun CodeSnippet(text: String, language: String?) {
    val context = LocalContext.current
    val palette = Theme.p
    val label = remember(language) { CodeHighlight.languageLabel(language) }
    val styled = remember(text, language, palette) { highlightCode(text, language, palette) }
    Box(Modifier.fillMaxWidth().clip(RoundedCornerShape(8.dp)).background(Theme.sunken)) {
        Column(Modifier.padding(horizontal = 10.dp, vertical = 8.dp)) {
            if (label != null) Text(label, fontSize = 11.sp, color = Theme.muted)
            SelectionContainer {
                Text(styled, Modifier.horizontalScroll(rememberScrollState()), fontFamily = Theme.mono, fontSize = 13.sp, softWrap = false)
            }
        }
        Icon(
            Icons.Outlined.ContentCopy, "Copy code", Modifier.align(Alignment.TopEnd).padding(6.dp).size(16.dp).clickable { copyToClipboard(context, text, "Code") }, tint = Theme.muted,
        )
    }
}

/** The first few entries in a closed stack, named under its own words, as the web's `.stack__peek`. */
@Composable
private fun StackPreview(stack: Card) {
    val model = LocalModel.current
    val entries = model.shown.stackEntries(stack)
    if (entries.isEmpty()) return
    val line = Theme.line
    Column(
        Modifier.fillMaxWidth().padding(top = 4.dp).drawBehind {
            drawLine(line.copy(alpha = 0.6f), Offset(0f, 0f), Offset(size.width, 0f), strokeWidth = 1.dp.toPx())
        }.padding(top = 4.dp),
        verticalArrangement = Arrangement.spacedBy(3.dp),
    ) {
        for (entry in entries.take(3)) {
            Row(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically) {
                Icon(entryIcon(entry), null, Modifier.size(14.dp), tint = Theme.muted)
                Text(entry.displayTitle, maxLines = 1, overflow = TextOverflow.Ellipsis, color = Theme.muted, fontSize = 14.sp)
            }
        }
        if (entries.size > 3) Text("and ${entries.size - 3} more", fontSize = 12.sp, color = Theme.muted)
    }
}

/**
 * An open stack's entries in the journal stream, in its order, each shown as a full bubble with its attachments.
 * When editable, dragging a card by its grip reorders the stack, saving with undo.
 */
@Composable
fun StackCards(stack: Card, bubbleWidth: Dp) {
    val model = LocalModel.current
    val members = model.shown.stackEntries(stack)
    val canReorder = model.canEdit(stack) && !model.viewOnly && members.size > 1
    var draggingId by remember(stack.id) { mutableStateOf<String?>(null) }
    var dragPoint by remember(stack.id) { mutableStateOf(Offset.Zero) }
    var grabOffset by remember(stack.id) { mutableStateOf(Offset.Zero) }
    var containerOrigin by remember(stack.id) { mutableStateOf(Offset.Zero) }
    val itemBounds = remember(stack.id) { mutableMapOf<String, Rect>() }
    val gripOrigins = remember(stack.id) { mutableMapOf<String, Offset>() }

    val targetIndex = draggingId?.let { moving ->
        members.count { it.id != moving && (itemBounds[it.id]?.center?.y ?: Float.MAX_VALUE) < dragPoint.y }
    }
    val lineColor = Theme.line
    val accent = Theme.accent
    val childWidth = (bubbleWidth - if (canReorder) 44.dp else 18.dp).coerceAtLeast(180.dp)

    Box(
        Modifier
            .fillMaxWidth()
            .onGloballyPositioned { containerOrigin = it.positionInRoot() }
            .padding(start = 10.dp, bottom = 4.dp)
            .drawBehind { drawLine(lineColor, Offset(0f, 0f), Offset(0f, size.height), strokeWidth = 2.dp.toPx()) }
            .padding(start = 12.dp, top = 2.dp, bottom = 2.dp),
    ) {
        Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
            if (members.isEmpty()) {
                Text("Nothing in this stack yet. Pick it with entries, then Stack, to put them in.", fontSize = 14.sp, color = Theme.muted, modifier = Modifier.padding(vertical = 4.dp))
            } else {
                val others = draggingId?.let { moving -> members.filter { it.id != moving } } ?: members
                members.forEach { entry ->
                    val held = draggingId == entry.id
                    val otherIdx = if (held) -1 else others.indexOfFirst { it.id == entry.id }
                    Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                        if (targetIndex != null && otherIdx == targetIndex) {
                            Box(Modifier.fillMaxWidth().height(2.dp).clip(RoundedCornerShape(1.dp)).background(accent))
                        }
                        Row(
                            Modifier
                                .onGloballyPositioned { itemBounds[entry.id] = it.boundsInRoot() }
                                .graphicsLayer(alpha = if (held) 0.35f else 1f),
                            horizontalArrangement = Arrangement.spacedBy(4.dp),
                            verticalAlignment = Alignment.Top,
                        ) {
                            if (canReorder) {
                                Icon(
                                    Icons.Outlined.DragIndicator, "Drag to reorder",
                                    Modifier
                                        .size(28.dp)
                                        .padding(top = 4.dp)
                                        .onGloballyPositioned { gripOrigins[entry.id] = it.positionInRoot() }
                                        .pointerInput(stack.id, entry.id, members.map { it.id }) {
                                            detectDragGestures(
                                                onDragStart = { o ->
                                                    val inRoot = (gripOrigins[entry.id] ?: Offset.Zero) + o
                                                    grabOffset = inRoot - (itemBounds[entry.id]?.topLeft ?: inRoot)
                                                    dragPoint = inRoot
                                                    draggingId = entry.id
                                                },
                                                onDrag = { change, amount ->
                                                    change.consume()
                                                    dragPoint += amount
                                                },
                                                onDragEnd = {
                                                    val moving = draggingId
                                                    if (moving != null) {
                                                        val to = members.count { it.id != moving && (itemBounds[it.id]?.center?.y ?: Float.MAX_VALUE) < dragPoint.y }
                                                        model.reorderStack(stack, moving, to)
                                                    }
                                                    draggingId = null
                                                },
                                                onDragCancel = { draggingId = null },
                                            )
                                        },
                                    tint = Theme.muted,
                                )
                            }
                            Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                                BubbleView(entry, childWidth)
                            }
                        }
                    }
                }
                if (targetIndex != null && targetIndex >= others.size) {
                    Box(Modifier.fillMaxWidth().height(2.dp).clip(RoundedCornerShape(1.dp)).background(accent))
                }
            }
            if (model.canEdit(stack) && !model.viewOnly && !stack.deleted && !stack.archived) {
                AddToStackRow(stack)
            }
        }
        val heldCard = draggingId?.let { id -> members.firstOrNull { it.id == id } }
        if (heldCard != null) {
            val at = dragPoint - containerOrigin - grabOffset
            Box(
                Modifier
                    .offset { IntOffset(0, at.y.toInt()) }
                    .graphicsLayer(alpha = 0.92f, shadowElevation = 12f),
            ) {
                BubbleView(heldCard, childWidth)
            }
        }
    }
}

/** In a stack's entry sheet: all of its entries in order, each opening in its own sheet, as the web's `StackList`. */
@Composable
fun StackList(stack: Card) {
    val model = LocalModel.current
    val entries = model.shown.stackEntries(stack)
    Column(Modifier.padding(vertical = 4.dp), verticalArrangement = Arrangement.spacedBy(5.dp)) {
        Text("IN THIS STACK", fontSize = 11.sp, fontWeight = FontWeight.SemiBold, color = Theme.muted)
        if (entries.isEmpty()) {
            Text("Nothing yet.", fontSize = 14.sp, color = Theme.muted)
        } else {
            entries.forEachIndexed { index, entry ->
                Row(
                    Modifier.fillMaxWidth().clip(RoundedCornerShape(8.dp)).background(Theme.sunken).clickable { model.openEntry = entry.id }.padding(horizontal = 8.dp, vertical = 5.dp),
                    horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically,
                ) {
                    Text("${index + 1}.", fontSize = 12.sp, color = Theme.muted)
                    Icon(entryIcon(entry), null, Modifier.size(14.dp), tint = Theme.muted)
                    Text(entry.displayTitle, maxLines = 1, overflow = TextOverflow.Ellipsis, color = Theme.text, fontSize = 15.sp)
                }
            }
        }
        if (model.canEdit(stack) && !model.viewOnly && !stack.deleted && !stack.archived) {
            AddToStackRow(stack)
        }
    }
}

/** Inline quick-entry input to write a new note or todo directly inside a stack, as one undoable action. */
@Composable
private fun AddToStackRow(stack: Card) {
    val model = LocalModel.current
    var open by remember(stack.id) { mutableStateOf(false) }
    var text by remember(stack.id) { mutableStateOf("") }
    fun add() {
        val typed = text.trim()
        if (typed.isEmpty()) return
        val entries = dev.notesapp.core.EntryParser.parseEntries(typed, model.today)
        if (entries.isEmpty()) return
        val opts = dev.notesapp.core.SaveOptions(vaultId = stack.vaultId, template = stack.template, stackId = stack.id)
        model.scope.launch {
            when (model.save(entries, opts)) {
                is SaveResult.Saved -> text = ""
                is SaveResult.Unlock -> model.say("Unlock the space first.")
                SaveResult.Nothing -> {}
            }
        }
    }
    if (open) {
        Column(
            Modifier.fillMaxWidth().clip(RoundedCornerShape(10.dp)).background(Theme.surface).border(1.dp, Theme.accent, RoundedCornerShape(10.dp)).padding(8.dp),
            verticalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            androidx.compose.foundation.text.BasicTextField(
                value = text,
                onValueChange = { text = it },
                modifier = Modifier.fillMaxWidth(),
                textStyle = TextStyle(color = Theme.text, fontSize = 15.sp),
                cursorBrush = androidx.compose.ui.graphics.SolidColor(Theme.accent),
                decorationBox = { inner ->
                    if (text.isEmpty()) Text("Write an entry, or [] for a todo", color = Theme.muted, fontSize = 15.sp)
                    inner()
                },
            )
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                androidx.compose.material3.Button(onClick = { add() }, enabled = text.isNotBlank(), contentPadding = androidx.compose.foundation.layout.PaddingValues(horizontal = 12.dp, vertical = 4.dp)) {
                    Text("Add", fontSize = 13.sp)
                }
                androidx.compose.material3.TextButton(onClick = { text = ""; open = false }) { Text("Cancel", fontSize = 13.sp) }
            }
        }
    } else {
        Row(
            Modifier.clip(RoundedCornerShape(50)).clickable { open = true }.padding(horizontal = 8.dp, vertical = 4.dp),
            verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            Icon(Icons.Outlined.Add, null, Modifier.size(16.dp), tint = Theme.muted)
            Text("Add entry", fontSize = 13.sp, color = Theme.muted)
        }
    }
}

/** An entry's tags, grouped ones first, in their tags' colors, with a todo's dates kept to the right on the same row, as the web's `bubble__tags`. */
@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun BubbleTags(card: Card, dates: Boolean = true, hideWaiting: Boolean = false) {
    val model = LocalModel.current
    val tags = model.shown.resolveTags(model.shown.tagGroups.order(card.tags))
    val dated = dates && card.type == CardType.todo && (card.due != null || card.start != null)
    if (tags.isEmpty() && !dated) return
    FlowRow(Modifier.fillMaxWidth().padding(top = 4.dp, bottom = 2.dp), horizontalArrangement = Arrangement.spacedBy(6.dp), verticalArrangement = Arrangement.spacedBy(4.dp), itemVerticalAlignment = Alignment.CenterVertically) {
        // As on the web, a tag on a bubble is only a label: pressing it does what pressing the bubble does.
        for (tag in tags) TagChip(tag)
        if (dated) {
            Spacer(Modifier.weight(1f))
            Row(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically) {
                if (!hideWaiting && card.waiting && !card.isDone) WaitingMark()
                DueLabel(card)
            }
        }
    }
}

/** A tag as a small chip: in its color, if it has one; a grouped one bolder, as the web's `chip--small`. */
@Composable
fun TagChip(tag: Card, modifier: Modifier = Modifier, large: Boolean = false) {
    val model = LocalModel.current
    val grouped = model.shown.tagGroups.groupOf[tag.id] != null
    val tint = tag.color?.let { Theme.tint(it) }
    Text(
        tag.displayTitle,
        modifier.clip(RoundedCornerShape(50)).background(tint?.copy(alpha = 0.24f) ?: Theme.sunken)
            .then(if (grouped) Modifier.border(1.dp, Theme.accent.copy(alpha = 0.45f), RoundedCornerShape(50)) else Modifier)
            .padding(horizontal = if (large) 10.dp else 8.dp, vertical = if (large) 4.dp else 1.dp),
        fontSize = if (large) 13.sp else 12.sp, fontWeight = if (grouped) FontWeight.SemiBold else FontWeight.Normal, color = if (tint == null) Theme.muted else Theme.text, maxLines = 1,
    )
}

/** Waiting on someone else, as the web's mark beside a todo's dates. */
@Composable
private fun WaitingMark() = IconText(Icons.Outlined.HourglassEmpty, "Waiting")

/**
 * The bubble's bottom row, as the web's: on the left, whether it's view only, its reactions; on the right, Use template,
 * its checklist and comment counts, the page shown, More or Less, its vaults and the time it was written.
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun BubbleMeta(
    card: Card,
    page: Int,
    pages: Int,
    long: Boolean,
    unfolded: Boolean,
    timePill: Boolean = false,
    compact: Boolean = false,
    hideWaiting: Boolean = false,
    translateMark: (@Composable () -> Unit)? = null,
    fold: () -> Unit,
) {
    val model = LocalModel.current
    val sched = LocalScheduledBubble.current
    val muted = Theme.muted
    if (sched != null) {
        CompositionLocalProvider(LocalContentColor provides muted, LocalTextStyle provides TextStyle(fontSize = 11.sp, color = muted)) {
            FlowRow(
                Modifier.fillMaxWidth().padding(top = 4.dp),
                horizontalArrangement = Arrangement.spacedBy(6.dp, Alignment.End),
                verticalArrangement = Arrangement.spacedBy(4.dp),
                itemVerticalAlignment = Alignment.CenterVertically,
            ) {
                if (long) {
                    Row(Modifier.clip(RoundedCornerShape(6.dp)).clickable(onClick = fold).padding(end = 4.dp), verticalAlignment = Alignment.CenterVertically) {
                        Icon(if (unfolded) Icons.Outlined.KeyboardArrowUp else Icons.Outlined.KeyboardArrowDown, null, Modifier.size(14.dp), tint = Theme.accent)
                        Text(if (unfolded) "Less" else "More", color = Theme.accent, fontWeight = FontWeight.SemiBold, fontSize = 12.sp)
                    }
                }
                sched.spaceName?.let {
                    Text(
                        it,
                        Modifier.clip(RoundedCornerShape(50)).background(Theme.sunken).padding(horizontal = 6.dp, vertical = 1.dp),
                        fontSize = 11.sp, lineHeight = 15.sp,
                        color = Theme.muted,
                    )
                }
                if (sched.item.remind) {
                    Text(
                        if (sched.item.remindScope == "everyone") "Notify everyone" else "Notify me",
                        Modifier.clip(RoundedCornerShape(50)).background(Theme.sunken).padding(horizontal = 6.dp, vertical = 1.dp),
                        fontSize = 11.sp, lineHeight = 15.sp,
                        color = Theme.muted,
                    )
                }
                if (pages > 1) Text("${page + 1}/$pages", color = Theme.accent, fontWeight = FontWeight.SemiBold, fontSize = 12.sp)
                card.location?.let { loc ->
                    Icon(
                        Icons.Outlined.LocationOn, "Location: ${loc.displayName}",
                        Modifier.size(16.dp), tint = Theme.muted,
                    )
                }
                val tick = rememberReminderTick()
                Row(
                    Modifier
                        .clip(RoundedCornerShape(50))
                        .background(Theme.accentSoft.copy(alpha = 0.72f))
                        .then(if (!sched.locked && !sched.readOnly) Modifier.clickable { sched.onReschedule() } else Modifier)
                        .padding(horizontal = 6.dp, vertical = 2.dp),
                    horizontalArrangement = Arrangement.spacedBy(3.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Icon(Icons.Outlined.Schedule, "Reschedule", Modifier.size(11.dp), tint = Theme.accent)
                    Text(
                        dev.notesapp.core.EntryReminders.formatReminderBadge(sched.item.sendAt, now = tick),
                        fontSize = 11.sp,
                        fontWeight = FontWeight.SemiBold,
                        color = Theme.accent,
                    )
                }
                if (!sched.locked && !sched.readOnly) {
                    Text(
                        "Send now",
                        Modifier
                            .clip(RoundedCornerShape(6.dp))
                            .background(Theme.sunken)
                            .clickable(enabled = !sched.busy) { sched.onSendNow() }
                            .padding(horizontal = 7.dp, vertical = 2.dp),
                        fontSize = 11.sp,
                        fontWeight = FontWeight.SemiBold,
                        color = Theme.text,
                    )
                }
                if (!sched.locked) {
                    Icon(
                        Icons.Outlined.MoreVert,
                        "Scheduled entry options",
                        Modifier
                            .size(20.dp)
                            .clip(CircleShape)
                            .clickable { sched.onOpenMenu() }
                            .padding(2.dp),
                        tint = Theme.muted,
                    )
                }
            }
        }
        return
    }
    CompositionLocalProvider(LocalContentColor provides muted, LocalTextStyle provides TextStyle(fontSize = 11.sp, color = muted)) {
        FlowRow(Modifier.fillMaxWidth().padding(top = 1.dp), horizontalArrangement = Arrangement.spacedBy(6.dp), verticalArrangement = Arrangement.Center, itemVerticalAlignment = Alignment.CenterVertically) {
            if (card.isStack) {
                val count = model.shown.stackEntries(card).size
                val expanded = card.id in model.openStacks
                Row(Modifier.clip(RoundedCornerShape(6.dp)).clickable { model.toggleStack(card.id) }.padding(end = 4.dp), verticalAlignment = Alignment.CenterVertically) {
                    Icon(if (expanded) Icons.Outlined.KeyboardArrowUp else Icons.Outlined.KeyboardArrowDown, if (expanded) "Close the stack" else "Open the stack", Modifier.size(14.dp), tint = Theme.accent)
                    Text("$count ${if (count == 1) "card" else "cards"}", color = Theme.accent, fontWeight = FontWeight.SemiBold, fontSize = 12.sp)
                }
            }
            if (card.viewOnly) Icon(Icons.Outlined.Visibility, "View only", Modifier.size(13.dp), tint = Theme.accent)
            // Board cards stay visually quiet: keep any existing reaction chips, but omit chat reaction/comment/reply triggers.
            Reactions(card, showAdd = !compact)
            if (!compact) {
                // Beside the smiley, as the web's: on an entry others can comment on that has no open comments yet.
                if (!card.deleted && model.canComment(card) && (model.commentCounts[card.id] ?: 0) == 0) Icon(
                    Icons.AutoMirrored.Outlined.Comment, "Comment",
                    Modifier.size(22.dp).clip(CircleShape).clickable { model.openEntry = card.id }.padding(4.dp), tint = Theme.muted,
                )
                if (!card.deleted && !card.archived && !model.viewOnly) Icon(
                    Icons.AutoMirrored.Outlined.Reply, "Reply",
                    Modifier.size(22.dp).clip(CircleShape).clickable {
                        model.startReply(card)
                    }.padding(4.dp), tint = Theme.muted.copy(alpha = 0.7f),
                )
            }
            Spacer(Modifier.weight(1f))
            if (card.template) {
                if (model.viewOnly || card.deleted) IconText(Icons.Outlined.FileCopy, "Template", Theme.accent)
                else Box(Modifier.clickable { model.startFrom(card) }) { IconText(Icons.Outlined.FileCopy, "Use", Theme.accent) }
            }
            remember(card.id, card.updatedAt) { Doc.checklistProgress(card.content) }?.let { (done, total) ->
                val all = done == total
                Box(Modifier.clip(RoundedCornerShape(6.dp)).background(if (all) Theme.tint(dev.notesapp.core.CardColor.green).copy(alpha = 0.22f) else Color.Transparent).padding(horizontal = if (all) 5.dp else 0.dp)) {
                    IconText(Icons.Outlined.Checklist, "$done/$total", if (all) Theme.text else Theme.muted)
                }
            }
            model.commentCounts[card.id]?.takeIf { it > 0 }?.let { Box(Modifier.clickable { model.openEntry = card.id }) { IconText(Icons.AutoMirrored.Outlined.Comment, "$it") } }
            if (pages > 1) Text("${page + 1}/$pages", color = Theme.accent, fontWeight = FontWeight.SemiBold, fontSize = 12.sp)
            if (long) {
                Row(Modifier.clip(RoundedCornerShape(6.dp)).clickable(onClick = fold).padding(end = 4.dp), verticalAlignment = Alignment.CenterVertically) {
                    Icon(if (unfolded) Icons.Outlined.KeyboardArrowUp else Icons.Outlined.KeyboardArrowDown, null, Modifier.size(14.dp), tint = Theme.accent)
                    Text(if (unfolded) "Less" else "More", color = Theme.accent, fontWeight = FontWeight.SemiBold, fontSize = 12.sp)
                }
            }
            if (!hideWaiting && (card.type != CardType.todo || (card.due == null && card.start == null)) && card.waiting && !card.isDone) WaitingMark()
            VaultLabel(card)
            if (card.id in model.unsynced) {
                // Saved here but not on the server yet, as the web's: a clock, or a warning once syncing has failed.
                val stuck = model.syncStatus.state == dev.notesapp.core.SyncEngine.State.error || model.syncStatus.state == dev.notesapp.core.SyncEngine.State.signedOut
                Icon(
                    if (stuck) Icons.Outlined.WarningAmber else Icons.Outlined.Schedule,
                    if (stuck) "Couldn't sync yet. Saved on this device." else "Saved on this device, not synced yet",
                    Modifier.size(12.dp), tint = if (stuck) Theme.alert else Theme.muted,
                )
            }
            // Where it was written, shown on the Map when pressed, as the web's.
            card.location?.takeIf { card.liveLocation == null }?.let { loc ->
                Icon(
                    Icons.Outlined.LocationOn, "Written at ${loc.displayName}: show on map",
                    Modifier.size(22.dp).clip(CircleShape).clickable { model.showOnMap(loc.place, card.id) }.padding(4.dp), tint = Theme.muted,
                )
            }
            translateMark?.invoke()
            BubbleReminderBadge(card)
            val expAt = card.effectiveExpiresAt(model.vault(card.vaultId)?.chat)
            if (expAt != null) DisappearingMark(expAt)
            if (card.silent) {
                Icon(
                    Icons.Outlined.NotificationsOff,
                    "Sent silently",
                    Modifier.padding(start = 2.dp).size(12.dp),
                    tint = Theme.muted,
                )
            }
            if (!compact) {
                card.editedAt?.let { Text("edited", Modifier.padding(start = 4.dp), fontSize = 11.sp, color = Theme.muted) }
                val timeMod = if (timePill) {
                    Modifier.padding(start = 4.dp).clip(RoundedCornerShape(999.dp)).background(Theme.text.copy(alpha = 0.08f)).padding(horizontal = 6.dp)
                } else Modifier.padding(start = 4.dp)
                val time = formatMillis(card.createdAt, date = null)
                // With one other person nobody's name is shown, as the side says who wrote it: a screen reader is told here.
                val unnamedSender = when {
                    !LocalOneOnOne.current -> null
                    dev.notesapp.core.SpacePresence.isOwnAuthor(card.author?.id, model.accountId, model.vault(card.vaultId)) -> "You"
                    else -> card.author?.name
                }
                Text(time, if (unnamedSender != null) timeMod.semantics { contentDescription = "$unnamedSender, $time" } else timeMod)
                ReadReceiptMark(card)
            }
        }
    }
}

/** Sent (`✓`) or read (`✓✓`) mark on one's own messages in a shared space or linked Telegram chat. */
@Composable
private fun ReadReceiptMark(card: Card) {
    if (card.isService || card.seq == 0L) return
    val model = LocalModel.current
    val vault = model.vault(card.vaultId)
    val spacePresence = LocalSpacePresence.current
    if (spacePresence != null && spacePresence.shareRead) {
        if (!dev.notesapp.core.SpacePresence.isOwnAuthor(card.author?.id, model.accountId, vault)) return
        val readers = dev.notesapp.core.SpacePresence.seenByForEntry(card.createdAt, spacePresence.members)
        if (readers.isNotEmpty()) {
            val label = dev.notesapp.core.SpacePresence.formatSeenBy(readers)
            Icon(
                Icons.Outlined.DoneAll,
                contentDescription = label,
                modifier = Modifier
                    .padding(start = 2.dp)
                    .size(14.dp)
                    .clickable { model.say(label) },
                tint = Theme.accent,
            )
        } else {
            Icon(
                Icons.Outlined.Check,
                contentDescription = "Sent",
                modifier = Modifier.padding(start = 2.dp).size(12.dp),
                tint = Theme.muted,
            )
        }
        return
    }
    val tgPresence = LocalTelegramPresence.current
    val tg = card.telegram
    if (tgPresence != null && tg != null && vault?.isSavedMessages != true) {
        if (card.author != null && card.author?.id != model.accountId) return
        val seen = tg.id > 0L && tgPresence.readOutboxMaxId > 0 && tg.id <= tgPresence.readOutboxMaxId.toLong()
        Icon(
            if (seen) Icons.Outlined.DoneAll else Icons.Outlined.Check,
            contentDescription = if (seen) "Read" else "Sent",
            modifier = Modifier.padding(start = 2.dp).size(if (seen) 14.dp else 12.dp),
            tint = if (seen) Theme.accent else Theme.muted,
        )
    }
}

/**
 * The vaults an entry is in, as the web's: its own, then any it's also in; left out with only one vault, or when the
 * journal already shows its one vault. An entry shared with this account alone says so.
 */
@Composable
private fun VaultLabel(card: Card) {
    val model = LocalModel.current
    val locked = model.lockedVaults
    val vaults = (listOf(card.vaultId) + model.sharedInto[card.id].orEmpty())
        .mapNotNull { model.vault(it) }
        .filterNot { it.hidden && it.id in locked }
    if (vaults.isEmpty()) {
        if (model.vault(card.vaultId) == null) Text("Shared with you")
        return
    }
    val narrowed = (model.page as? Page.Journal)?.filter?.vaultId != null
    if (model.vaults.size < 2 || (narrowed && vaults.size < 2)) return
    Row(horizontalArrangement = Arrangement.spacedBy(3.dp), verticalAlignment = Alignment.CenterVertically) {
        vaults.forEachIndexed { i, v ->
            val isLocked = v.id in locked
            val display = v.resolveLockedDisplay(isLocked)
            if (v.isPrivate && !(isLocked && display.style == "disguise")) Icon(Icons.Outlined.Lock, null, Modifier.size(11.dp))
            Text(display.name + if (i < vaults.size - 1) "," else "")
        }
    }
}

@Composable
fun IconText(icon: ImageVector, text: String, color: Color = Theme.muted) {
    Row(horizontalArrangement = Arrangement.spacedBy(3.dp), verticalAlignment = Alignment.CenterVertically) {
        Icon(icon, null, Modifier.size(13.dp), tint = color)
        Text(text, color = color, fontSize = 12.sp)
    }
}

/**
 * A todo's dates as a sentence, red once overdue, and how it repeats, named, as the web's `DueLabel`: "Due tomorrow at
 * 6:00 PM", "Starts Mon, Nov 30, due Fri, Dec 4", "↻ Every 3 days".
 */
@Composable
private fun DueLabel(card: Card, short: Boolean = false) {
    val model = LocalModel.current
    val text = dueText(card, model.today, short)
    if (text.isEmpty()) return
    val color = if (card.isOverdue(model.today)) Theme.alert else Theme.muted
    Row(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically) {
        Text(text, color = color, fontWeight = FontWeight.SemiBold, fontSize = 12.sp)
        card.repeat?.let { r ->
            Row(horizontalArrangement = Arrangement.spacedBy(2.dp), verticalAlignment = Alignment.CenterVertically) {
                Icon(Icons.Outlined.Repeat, "Repeats: ${r.label.lowercase()}", Modifier.size(12.dp), tint = Theme.muted)
                if (!short) Text(r.label, color = Theme.muted, fontSize = 12.sp)
            }
        }
    }
}

/** The web's `dueText`. */
fun dueText(card: Card, today: String, short: Boolean = false): String {
    val starts = if (!card.isDone) card.start?.takeIf { it > today } else null
    val due = card.due ?: return starts?.let { if (short) "From ${DateKey.relativeDay(it, today)}" else "Starts ${DateKey.relativeDayInSentence(it, today)}" } ?: ""
    val time = card.dueTime?.let { TimeKey.format(it) } ?: ""
    if (short) return (starts?.let { DateKey.relativeDay(it, today) + " – " } ?: "") + DateKey.relativeDay(due, today) + if (time.isEmpty()) "" else ", $time"
    val whenDue = DateKey.relativeDayInSentence(due, today) + if (time.isEmpty()) "" else " at $time"
    return starts?.let { "Starts ${DateKey.relativeDayInSentence(it, today)}, due $whenDue" } ?: "Due $whenDue"
}

/**
 * A reusable template card shown in the Templates gallery: clean title, multi-line body preview, tags, checklist
 * summary, space label, and a pine-tinted `Use` action — without chat timestamps or reaction/reply chrome.
 */
@OptIn(ExperimentalFoundationApi::class, ExperimentalLayoutApi::class)
@Composable
fun TemplateCard(
    card: Card,
    picked: Boolean = false,
    picking: Boolean = false,
    onPick: () -> Unit = {},
) {
    val model = LocalModel.current
    var menu by remember { mutableStateOf(false) }
    var revealed by remember(card.id) { mutableStateOf(false) }
    val tint = card.color?.let { Theme.tint(it) }
    val shape = RoundedCornerShape(14.dp)
    val bg = when {
        picked -> Theme.accentSoft
        tint != null -> tint.copy(alpha = 0.14f)
        else -> Theme.surface
    }
    val borderColor = when {
        picked -> Theme.accent
        tint != null -> tint.copy(alpha = 0.45f)
        else -> Theme.line
    }
    val preview = remember(card.id, card.updatedAt, model.shown, revealed) {
        val lines = Doc.previewLines(
            card.content,
            model.shown.titleOf,
            hidden = if (revealed) Doc.Hidden.show else Doc.Hidden.mask,
        ).filter { it.isNotBlank() }
        val bodyLines = if (card.title.isBlank()) lines.drop(1) else lines
        bodyLines.take(5).joinToString("\n").trim()
    }
    val tags = model.shown.resolveTags(model.shown.tagGroups.order(card.tags))
    val checklist = remember(card.id, card.updatedAt) { Doc.checklistProgress(card.content) }

    Box(Modifier.fillMaxWidth()) {
        Column(
            Modifier
                .fillMaxWidth()
                .testTag("template-card")
                .clip(shape)
                .background(bg)
                .border(if (picked) 2.dp else 1.dp, borderColor, shape)
                .onRightClick(card.id) { menu = true }
                .combinedClickable(
                    onClick = { if (picking) onPick() else model.openEntry = card.id },
                    onLongClick = onPick,
                )
                .padding(14.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Row(
                Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(10.dp),
                verticalAlignment = Alignment.Top,
            ) {
                Text(
                    card.displayTitle,
                    Modifier.weight(1f),
                    fontWeight = FontWeight.SemiBold,
                    fontSize = Theme.entrySp(16f),
                    lineHeight = Theme.entrySp(21f),
                    color = Theme.text,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                )
                val targetVault = model.vault(card.vaultId)
                val canUse = !model.viewOnly && !card.deleted && targetVault != null && targetVault.isWritableTarget(model.lockedVaults)
                if (canUse) {
                    Row(
                        Modifier
                            .clip(RoundedCornerShape(999.dp))
                            .background(Theme.accentSoft)
                            .border(1.dp, Theme.accent.copy(alpha = 0.28f), RoundedCornerShape(999.dp))
                            .clickable(role = Role.Button) {
                                if (picking) onPick() else model.startFrom(card)
                            }
                            .padding(horizontal = 12.dp, vertical = 5.dp),
                        horizontalArrangement = Arrangement.spacedBy(4.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Icon(Icons.Outlined.FileCopy, null, Modifier.size(13.dp), tint = Theme.accent)
                        Text("Use", fontSize = 12.5.sp, fontWeight = FontWeight.SemiBold, color = Theme.accent)
                    }
                }
            }
            if (preview.isNotEmpty()) {
                Text(
                    preview,
                    color = Theme.muted,
                    fontSize = Theme.entrySp(14f),
                    lineHeight = Theme.entrySp(20f),
                    maxLines = 5,
                    overflow = TextOverflow.Ellipsis,
                )
            }
            CompositionLocalProvider(
                LocalContentColor provides Theme.muted,
                LocalTextStyle provides TextStyle(fontSize = 12.sp, color = Theme.muted),
            ) {
                FlowRow(
                    Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                    verticalArrangement = Arrangement.spacedBy(4.dp),
                    itemVerticalAlignment = Alignment.CenterVertically,
                ) {
                    for (tag in tags) TagChip(tag)
                    checklist?.let { (done, total) ->
                        IconText(Icons.Outlined.Checklist, "$done/$total", Theme.muted)
                    }
                    VaultLabel(card)
                }
            }
        }
        EntryMenu(card, menu, onDismiss = { menu = false }, onRevealHidden = { revealed = !revealed }, onPick = onPick)
    }
}

/** An entry's reactions as the web's chips, with who-reacted attribution on long-press (and accessibility label). */
@OptIn(ExperimentalFoundationApi::class)
@Composable
fun Reactions(card: Card, large: Boolean = false, showAdd: Boolean = true) {
    val model = LocalModel.current
    var picking by remember { mutableStateOf(false) }
    var inspectEmoji by remember { mutableStateOf<String?>(null) }
    val canReact = !card.deleted && model.canWrite(card)
    val names = model.reactionAuthors
    fun toggle(emoji: String) {
        val me = model.accountId
        model.update(card.id) { c -> c.toggleReaction(emoji, me) }
    }
    for ((emoji, by) in card.reactions.filterValues { it.isNotEmpty() }.toSortedMap()) {
        val mine = model.accountId in by
        val who = dev.notesapp.core.ReactionAttribution.reactedBy(by, model.accountId) { names[it] }
        val shape = RoundedCornerShape(50)
        Box {
            Row(
                Modifier
                    .clip(shape)
                    .background(if (mine) Theme.accentSoft else Theme.surface)
                    .border(1.dp, if (mine) Theme.accent.copy(alpha = 0.55f) else Theme.line, shape)
                    .semantics { contentDescription = "$emoji ${by.size}: $who" }
                    .combinedClickable(
                        onClick = { if (canReact) toggle(emoji) else inspectEmoji = emoji },
                        onLongClick = { inspectEmoji = emoji },
                    )
                    .padding(start = if (large) 8.dp else 5.dp, end = if (large) 10.dp else 7.dp, top = 1.dp, bottom = 1.dp),
                horizontalArrangement = Arrangement.spacedBy(3.dp), verticalAlignment = Alignment.CenterVertically,
            ) {
                Text(emoji, fontSize = if (large) 16.sp else 13.sp)
                Text("${by.size}", fontSize = if (large) 13.sp else 11.sp, fontWeight = FontWeight.Medium, color = if (mine) Theme.text else Theme.muted)
            }
            if (inspectEmoji == emoji) {
                Popup(alignment = Alignment.TopCenter, onDismissRequest = { inspectEmoji = null }) {
                    Box(
                        Modifier
                            .clip(RoundedCornerShape(8.dp))
                            .background(Theme.raised)
                            .border(1.dp, Theme.line, RoundedCornerShape(8.dp))
                            .padding(horizontal = 10.dp, vertical = 6.dp),
                    ) {
                        Text("$emoji $who", fontSize = 12.sp, color = Theme.text)
                    }
                }
            }
        }
    }
    if (canReact && showAdd) {
        Box {
            Smiley(
                Modifier.testTag("reaction-add")
                    .size(if (large) 30.dp else 26.dp)
                    .clip(CircleShape)
                    .clickable(role = Role.Button) { picking = true }
                    .semantics { contentDescription = "Add a reaction" }
                    .padding(if (large) 6.dp else 4.dp),
                Theme.muted.copy(alpha = if (picking) 1f else 0.6f),
            )
            if (picking) ReactionPicker(mine = { e -> model.accountId in card.reactions[e].orEmpty() }, onDismiss = { picking = false }) { toggle(it); picking = false }
        }
    }
}

/** An outline smiley, as the web's icon. */
@Composable
private fun Smiley(modifier: Modifier, color: Color) {
    androidx.compose.foundation.Canvas(modifier) {
        val r = size.minDimension / 2 - 1f
        val c = center
        val line = maxOf(1.5f, size.minDimension / 11)
        drawCircle(color, r, c, style = androidx.compose.ui.graphics.drawscope.Stroke(line))
        val eye = r * 0.13f
        drawCircle(color, eye, Offset(c.x - r * 0.33f, c.y - r * 0.28f))
        drawCircle(color, eye, Offset(c.x + r * 0.33f, c.y - r * 0.28f))
        drawArc(color, 25f, 130f, false, Offset(c.x - r * 0.5f, c.y + r * 0.05f - r * 0.5f), androidx.compose.ui.geometry.Size(r, r), style = androidx.compose.ui.graphics.drawscope.Stroke(line, cap = androidx.compose.ui.graphics.StrokeCap.Round))
    }
}

/**
 * The emoji picker, as the web's: the common reactions in a row, then + for any emoji, by group with the ones used
 * lately first, or found by name, or typed or pasted in from the keyboard's emoji.
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun ReactionPicker(mine: (String) -> Boolean, onDismiss: () -> Unit, pick: (String) -> Unit) {
    val context = LocalContext.current
    val prefs = remember { context.getSharedPreferences("reactions", android.content.Context.MODE_PRIVATE) }
    var more by remember { mutableStateOf(false) }
    var query by remember { mutableStateOf("") }
    val recent = remember { prefs.getString("recent", "").orEmpty().split(" ").filter { it.isNotEmpty() } }
    fun choose(e: String) {
        prefs.edit().putString("recent", (listOf(e) + recent.filter { it != e }).take(16).joinToString(" ")).apply()
        pick(e)
    }
    @Composable
    fun Cell(e: String, big: Boolean) {
        Box(
            Modifier.size(if (big) 36.dp else 34.dp).clip(RoundedCornerShape(8.dp)).background(if (mine(e)) Theme.accentSoft else Color.Transparent).clickable { choose(e) },
            contentAlignment = Alignment.Center,
        ) { Text(e, fontSize = if (big) 22.sp else 20.sp) }
    }
    if (more) {
        // Expanded emoji search uses an IME-aware Sheet so the keyboard never covers the search field or emoji grid.
        Sheet(onDismiss, full = true) {
            Column(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 8.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween, verticalAlignment = Alignment.CenterVertically) {
                    for (e in commonReactions) Cell(e, true)
                }
                OutlinedTextField(query, { query = it }, placeholder = { Text("Search, or type any emoji") }, singleLine = true, modifier = Modifier.fillMaxWidth())
                val q = query.trim()
                val found = if (q.isEmpty()) emptyList() else (emojisIn(q) + EmojiData.search(q)).distinct()
                androidx.compose.foundation.lazy.LazyColumn(Modifier.weight(1f, fill = false).heightIn(max = 260.dp)) {
                    if (q.isNotEmpty()) {
                        if (found.isEmpty()) item { Text("No emoji called that. Type or paste one, from the keyboard's emoji.", color = Theme.muted, fontSize = 13.sp, modifier = Modifier.padding(4.dp)) }
                        else item { FlowRow { for (e in found) Cell(e, false) } }
                    } else {
                        val groups = (if (recent.isNotEmpty()) listOf("Recent" to recent) else emptyList()) + EmojiData.groups.map { g -> g.name to g.emoji.map { it.char }.distinct() }
                        for ((name, list) in groups) {
                            item { Text(name, color = Theme.muted, fontSize = 12.sp, fontWeight = FontWeight.SemiBold, modifier = Modifier.padding(start = 4.dp, top = 6.dp, bottom = 2.dp)) }
                            item { FlowRow { for (e in list) Cell(e, false) } }
                        }
                    }
                }
            }
        }
    } else {
        val liftPx = with(androidx.compose.ui.platform.LocalDensity.current) { (-48).dp.roundToPx() }
        Popup(
            alignment = Alignment.TopStart,
            offset = androidx.compose.ui.unit.IntOffset(0, liftPx),
            onDismissRequest = onDismiss,
            properties = androidx.compose.ui.window.PopupProperties(focusable = true),
        ) {
            Row(
                Modifier.width(296.dp).clip(RoundedCornerShape(14.dp)).background(Theme.raised).border(1.dp, Theme.line, RoundedCornerShape(14.dp)).padding(6.dp),
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                for (e in commonReactions) Cell(e, true)
                Box(Modifier.size(36.dp).clip(RoundedCornerShape(8.dp)).clickable { more = true }, contentAlignment = Alignment.Center) {
                    Icon(Icons.Outlined.Add, "More emoji", tint = Theme.muted)
                }
            }
        }
    }
}

/** Stand-in for a photo or video still being fetched from Telegram: keeps its aspect ratio with Telegram's blurred preview and a spinner. */
@Composable
private fun ComingMediaPreview(coming: dev.notesapp.core.TelegramComing, maxWidth: Dp) {
    val isRound = coming.look == "round"
    val cw = coming.width
    val ch = coming.height
    val ratio = if (cw != null && ch != null && ch > 0) cw.toDouble() / ch.toDouble() else null
    val shape = dev.notesapp.core.PhotoLayout.aloneShape(ratio)
    val w = if (isRound) minOf(220.dp, maxWidth) else minOf(shape.width.dp, maxWidth)
    val aspect = (shape.ratio ?: (4.0 / 3.0)).toFloat().coerceAtLeast(0.25f)
    val h = if (isRound) w else (w / aspect).coerceIn(96.dp, 440.dp)
    val bmp by androidx.compose.runtime.produceState<androidx.compose.ui.graphics.ImageBitmap?>(null, coming.thumb) {
        val raw = coming.thumb?.substringAfter("base64,", "")?.takeIf { it.isNotEmpty() }
        value = if (raw == null) null else kotlinx.coroutines.withContext(kotlinx.coroutines.Dispatchers.Default) {
            runCatching {
                val bytes = android.util.Base64.decode(raw, android.util.Base64.DEFAULT)
                android.graphics.BitmapFactory.decodeByteArray(bytes, 0, bytes.size)?.asImageBitmap()
            }.getOrNull()
        }
    }
    Box(
        Modifier
            .width(w)
            .height(h)
            .clip(if (isRound) CircleShape else RoundedCornerShape(topStart = 12.dp, topEnd = 12.dp))
            .background(Theme.sunken),
        contentAlignment = Alignment.Center,
    ) {
        val loadedBmp = bmp
        if (loadedBmp != null) {
            androidx.compose.foundation.Image(
                bitmap = loadedBmp,
                contentDescription = if (coming.kind == "video") "Loading video from Telegram" else "Loading photo from Telegram",
                modifier = Modifier.fillMaxSize(),
                contentScale = androidx.compose.ui.layout.ContentScale.Crop,
                alpha = 0.85f,
            )
        }
        Box(
            Modifier
                .size(36.dp)
                .clip(CircleShape)
                .background(Color.Black.copy(alpha = 0.45f)),
            contentAlignment = Alignment.Center,
        ) {
            androidx.compose.material3.CircularProgressIndicator(
                Modifier.size(20.dp),
                color = Color.White,
                strokeWidth = 2.dp,
            )
        }
    }
}

/** The emoji in what was typed or pasted, one per character as seen, in order and without repeats. */
private fun emojisIn(text: String): List<String> {
    val boundaries = java.text.BreakIterator.getCharacterInstance()
    boundaries.setText(text)
    val out = LinkedHashSet<String>()
    var start = boundaries.first()
    var end = boundaries.next()
    while (end != java.text.BreakIterator.DONE) {
        val grapheme = text.substring(start, end)
        val cp = grapheme.codePointAt(0)
        if (Character.getType(cp) == Character.OTHER_SYMBOL.toInt() || (grapheme.codePointCount(0, grapheme.length) > 1 && cp > 0x2000)) out.add(grapheme)
        start = end
        end = boundaries.next()
    }
    return out.toList()
}

/** The icon an entry is shown with in a stack: a checkbox for a to-do, a page otherwise. */
private fun entryIcon(entry: Card): ImageVector = when {
    entry.type != CardType.todo -> Icons.Outlined.Description
    entry.isDone -> Icons.Outlined.CheckBox
    else -> Icons.Outlined.CheckBoxOutlineBlank
}
