package dev.notesapp.app

import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Paint
import android.graphics.PorterDuff
import android.graphics.PorterDuffXfermode
import android.graphics.RectF
import android.net.Uri
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.PickVisualMediaRequest
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.Image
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
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.grid.GridCells
import androidx.compose.foundation.lazy.grid.LazyVerticalGrid
import androidx.compose.foundation.lazy.grid.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Add
import androidx.compose.material.icons.outlined.ChevronLeft
import androidx.compose.material.icons.outlined.ChevronRight
import androidx.compose.material.icons.outlined.Close
import androidx.compose.material.icons.outlined.Delete
import androidx.compose.material.icons.outlined.Edit
import androidx.compose.material.icons.outlined.Star
import androidx.compose.material.icons.outlined.StarBorder
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Slider
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.notesapp.core.FavoriteSticker
import dev.notesapp.core.StickerCollection
import dev.notesapp.core.Stickers
import dev.notesapp.core.StreamFilter
import dev.notesapp.core.TelegramMtProtoClient
import dev.notesapp.core.get
import dev.notesapp.core.str
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.ByteArrayOutputStream
import kotlin.math.abs

enum class StickerCutoutMode(val label: String) {
    Auto("Auto cutout"),
    Rounded("Rounded"),
    Circle("Circle"),
    Original("Original"),
}

private enum class TrayTab(val title: String) { Emoji("Emoji"), Stickers("Stickers") }

/** Which sticker list the tray shows: Favorites, Recent, a custom collection, Telegram faves, or a Telegram pack. */
private sealed interface StickerTab {
    data object Favorites : StickerTab
    data object Recent : StickerTab
    data class Collection(val id: String) : StickerTab
    data object TgFaved : StickerTab
    data class TgPack(val id: Long) : StickerTab
}

private const val RECENT_EMOJI_KEY = "recent"
private const val MAX_RECENT_EMOJI = 24

/** Bounded in-memory thumbnail cache so switching sticker tabs or scrolling never re-decodes disk blobs. */
private object StickerThumbCache {
    private val cache = object : android.util.LruCache<String, ImageBitmap>(8 * 1024 * 1024) {
        override fun sizeOf(key: String, value: ImageBitmap): Int = value.width * value.height * 4
    }
    init {
        TelegramLiveService.onClearStickerThumbCache = { clear() }
    }
    fun get(id: String): ImageBitmap? = cache.get(id)
    fun put(id: String, bmp: ImageBitmap) { cache.put(id, bmp) }
    fun clear() { cache.evictAll() }
}

/** Where a sticker's caption sits, as the web Sticker Maker's Top / Bottom toggle. */
enum class StickerCaptionPos(val label: String) {
    Bottom("Bottom"),
    Top("Top"),
}

/**
 * Renders a 512×512 transparent sticker PNG on-device from `source`:
 * supports corner flood-fill background cutout, rounded/circle masks, die-cut white border, and top/bottom caption.
 */
internal fun renderStickerBitmap(
    source: Bitmap,
    mode: StickerCutoutMode,
    tolerance: Int = 36,
    whiteBorder: Boolean = true,
    caption: String = "",
    captionPos: StickerCaptionPos = StickerCaptionPos.Bottom,
): Bitmap {
    val size = 512
    val pad = if (whiteBorder) 20 else 8
    val inner = size - pad * 2
    val scale = minOf(inner.toFloat() / source.width, inner.toFloat() / source.height)
    val dw = maxOf(1, (source.width * scale).toInt())
    val dh = maxOf(1, (source.height * scale).toInt())
    val scaled = Bitmap.createScaledBitmap(source, dw, dh, true)
    val work = scaled.copy(Bitmap.Config.ARGB_8888, true)
    if (scaled !== source && !scaled.isRecycled) scaled.recycle()

    when (mode) {
        StickerCutoutMode.Auto -> {
            // Flood-fill from all 4 border edges removing pixels within `tolerance` of corner color.
            val w = work.width
            val h = work.height
            val px = IntArray(w * h)
            work.getPixels(px, 0, w, 0, 0, w, h)
            val corners = listOf(px[0], px[w - 1], px[(h - 1) * w], px[w * h - 1])
            val ref = corners[0]
            val rr = (ref shr 16) and 0xFF
            val rg = (ref shr 8) and 0xFF
            val rb = ref and 0xFF
            val visited = BooleanArray(w * h)
            val queue = IntArray(w * h)
            var head = 0
            var tail = 0
            fun similar(c: Int): Boolean {
                val a = (c ushr 24) and 0xFF
                if (a < 16) return true
                val r = (c shr 16) and 0xFF
                val g = (c shr 8) and 0xFF
                val b = c and 0xFF
                return abs(r - rr) <= tolerance && abs(g - rg) <= tolerance && abs(b - rb) <= tolerance
            }
            fun enqueue(idx: Int) {
                if (!visited[idx] && similar(px[idx])) {
                    visited[idx] = true
                    queue[tail++] = idx
                }
            }
            for (x in 0 until w) { enqueue(x); enqueue((h - 1) * w + x) }
            for (y in 0 until h) { enqueue(y * w); enqueue(y * w + w - 1) }
            while (head < tail) {
                val idx = queue[head++]
                px[idx] = 0
                val x = idx % w
                val y = idx / w
                if (x > 0) enqueue(idx - 1)
                if (x + 1 < w) enqueue(idx + 1)
                if (y > 0) enqueue(idx - w)
                if (y + 1 < h) enqueue(idx + w)
            }
            work.setPixels(px, 0, w, 0, 0, w, h)
        }
        StickerCutoutMode.Rounded -> {
            val mask = Bitmap.createBitmap(work.width, work.height, Bitmap.Config.ARGB_8888)
            val c = Canvas(mask)
            val r = minOf(work.width, work.height) * 0.18f
            val p = Paint(Paint.ANTI_ALIAS_FLAG).apply { color = android.graphics.Color.WHITE }
            c.drawRoundRect(RectF(0f, 0f, work.width.toFloat(), work.height.toFloat()), r, r, p)
            p.xfermode = PorterDuffXfermode(PorterDuff.Mode.SRC_IN)
            c.drawBitmap(work, 0f, 0f, p)
            work.eraseColor(0)
            Canvas(work).drawBitmap(mask, 0f, 0f, null)
            mask.recycle()
        }
        StickerCutoutMode.Circle -> {
            val side = minOf(work.width, work.height)
            val mask = Bitmap.createBitmap(work.width, work.height, Bitmap.Config.ARGB_8888)
            val c = Canvas(mask)
            val p = Paint(Paint.ANTI_ALIAS_FLAG).apply { color = android.graphics.Color.WHITE }
            c.drawCircle(work.width / 2f, work.height / 2f, side / 2f, p)
            p.xfermode = PorterDuffXfermode(PorterDuff.Mode.SRC_IN)
            c.drawBitmap(work, 0f, 0f, p)
            work.eraseColor(0)
            Canvas(work).drawBitmap(mask, 0f, 0f, null)
            mask.recycle()
        }
        StickerCutoutMode.Original -> Unit
    }

    val out = Bitmap.createBitmap(size, size, Bitmap.Config.ARGB_8888)
    val canvas = Canvas(out)
    val ox = (size - work.width) / 2f
    val oy = (size - work.height) / 2f

    if (whiteBorder) {
        val alphaOnly = work.extractAlpha()
        val borderPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply { color = android.graphics.Color.WHITE }
        val r = 10f
        val steps = 16
        for (i in 0 until steps) {
            val angle = (2.0 * Math.PI * i) / steps
            val dx = (Math.cos(angle) * r).toFloat()
            val dy = (Math.sin(angle) * r).toFloat()
            canvas.drawBitmap(alphaOnly, ox + dx, oy + dy, borderPaint)
        }
        alphaOnly.recycle()
    }
    canvas.drawBitmap(work, ox, oy, Paint(Paint.ANTI_ALIAS_FLAG or Paint.FILTER_BITMAP_FLAG))
    work.recycle()

    val cleanCap = caption.trim()
    if (cleanCap.isNotEmpty()) {
        val textPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            textAlign = Paint.Align.CENTER
            textSize = 44f
            isFakeBoldText = true
            color = android.graphics.Color.WHITE
            style = Paint.Style.FILL
        }
        val strokePaint = Paint(textPaint).apply {
            color = android.graphics.Color.BLACK
            style = Paint.Style.STROKE
            strokeWidth = 9f
            strokeJoin = Paint.Join.ROUND
        }
        val y = if (captionPos == StickerCaptionPos.Top) 60f else size - 32f
        canvas.drawText(cleanCap, size / 2f, y, strokePaint)
        canvas.drawText(cleanCap, size / 2f, y, textPaint)
    }
    return out
}

/** On-device Photo-to-Sticker Maker dialog (accessible from Settings → Stickers and the composer Stickers tray). */
@Composable
fun StickerMakerDialog(
    submitLabel: String = "Save sticker",
    onDismiss: () -> Unit,
    onCreated: suspend (pngBytes: ByteArray, emoji: String?, label: String?) -> Unit,
) {
    val context = LocalContext.current
    val model = LocalModel.current
    var sourceBmp by remember { mutableStateOf<Bitmap?>(null) }
    var mode by remember { mutableStateOf(StickerCutoutMode.Auto) }
    var tolerance by remember { mutableFloatStateOf(36f) }
    var whiteBorder by remember { mutableStateOf(true) }
    var caption by remember { mutableStateOf("") }
    var captionPos by remember { mutableStateOf(StickerCaptionPos.Bottom) }
    var emoji by remember { mutableStateOf("") }
    var label by remember { mutableStateOf("") }
    var saving by remember { mutableStateOf(false) }

    val pickPhoto = rememberLauncherForActivityResult(ActivityResultContracts.PickVisualMedia()) { uri: Uri? ->
        if (uri == null) return@rememberLauncherForActivityResult
        model.scope.launch {
            val bmp = withContext(Dispatchers.IO) {
                val bytes = context.contentResolver.openInputStream(uri)?.use { it.readBytes() } ?: return@withContext null
                Attachments.decodeScaled(bytes, 768, software = true)
            }
            if (bmp != null) {
                val prev = sourceBmp
                sourceBmp = bmp
                if (prev != null && prev !== bmp && !prev.isRecycled) prev.recycle()
            } else {
                model.say("Couldn’t read that photo.")
            }
        }
    }
    DisposableEffect(Unit) {
        onDispose {
            val s = sourceBmp
            sourceBmp = null
            if (s != null && !s.isRecycled) s.recycle()
        }
    }

    val previewBmp by produceState<Bitmap?>(null, sourceBmp, mode, tolerance, whiteBorder, caption, captionPos) {
        val src = sourceBmp ?: run { value = null; return@produceState }
        if (value != null) delay(60L)
        val rendered = withContext(Dispatchers.Default) {
            if (src.isRecycled) null else renderStickerBitmap(src, mode, tolerance.toInt(), whiteBorder, caption, captionPos)
        }
        value = rendered
    }

    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text("Make a sticker", fontSize = 18.sp, fontWeight = FontWeight.SemiBold) },
        text = {
            Column(Modifier.heightIn(max = 460.dp).verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                Box(
                    Modifier
                        .fillMaxWidth()
                        .height(170.dp)
                        .clip(RoundedCornerShape(12.dp))
                        .background(Theme.sunken)
                        .border(1.dp, Theme.line, RoundedCornerShape(12.dp))
                        .clickable { pickPhoto.launch(PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageOnly)) },
                    contentAlignment = Alignment.Center,
                ) {
                    val bmp = previewBmp
                    if (bmp != null) {
                        Image(bmp.asImageBitmap(), "Sticker preview", Modifier.size(156.dp), contentScale = ContentScale.Fit)
                    } else {
                        Text("Tap to pick a photo", color = Theme.muted, fontSize = 14.sp)
                    }
                }
                OutlinedButton(
                    onClick = { pickPhoto.launch(PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageOnly)) },
                    modifier = Modifier.fillMaxWidth(),
                ) { Text(if (sourceBmp == null) "Choose photo" else "Change photo") }
                Row(Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                    for (m in StickerCutoutMode.entries) {
                        val active = mode == m
                        Text(
                            m.label,
                            Modifier
                                .clip(RoundedCornerShape(999.dp))
                                .background(if (active) Theme.accent else Theme.sunken)
                                .clickable { mode = m }
                                .padding(horizontal = 10.dp, vertical = 5.dp),
                            fontSize = 12.sp,
                            color = if (active) Theme.onAccent else Theme.text,
                        )
                    }
                }
                if (mode == StickerCutoutMode.Auto && sourceBmp != null) {
                    Column {
                        Text("Cutout tolerance: ${tolerance.toInt()}", fontSize = 12.sp, color = Theme.muted)
                        Slider(value = tolerance, onValueChange = { tolerance = it }, valueRange = 10f..90f)
                    }
                }
                Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                    Text("White die-cut outline", Modifier.weight(1f), fontSize = 14.sp, color = Theme.text)
                    Switch(checked = whiteBorder, onCheckedChange = { whiteBorder = it })
                }
                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                    OutlinedTextField(
                        value = caption,
                        onValueChange = { caption = it.take(32) },
                        label = { Text("Caption (optional)") },
                        singleLine = true,
                        modifier = Modifier.weight(1f),
                    )
                    OutlinedButton(
                        onClick = { captionPos = if (captionPos == StickerCaptionPos.Bottom) StickerCaptionPos.Top else StickerCaptionPos.Bottom },
                    ) { Text(captionPos.label) }
                }
                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    OutlinedTextField(
                        value = emoji,
                        onValueChange = { emoji = it.take(8) },
                        label = { Text("Emoji") },
                        singleLine = true,
                        modifier = Modifier.weight(0.38f),
                    )
                    OutlinedTextField(
                        value = label,
                        onValueChange = { label = it.take(Stickers.MAX_LABEL_LENGTH) },
                        label = { Text("Search label") },
                        singleLine = true,
                        modifier = Modifier.weight(0.62f),
                    )
                }
            }
        },
        confirmButton = {
            Button(
                enabled = previewBmp != null && !saving,
                onClick = {
                    val bmp = previewBmp ?: return@Button
                    saving = true
                    model.scope.launch {
                        try {
                            val bytes = withContext(Dispatchers.Default) {
                                ByteArrayOutputStream().also { bmp.compress(Bitmap.CompressFormat.PNG, 100, it) }.toByteArray()
                            }
                            onCreated(bytes, emoji.trim().ifEmpty { null }, label.trim().ifEmpty { null })
                        } finally {
                            saving = false
                        }
                    }
                },
            ) { Text(if (saving) "Saving…" else submitLabel) }
        },
        dismissButton = { TextButton(onClick = onDismiss) { Text("Cancel") } },
    )
}

/** Thumbnail cell for one saved/recent sticker inside the tray or Settings. */
@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun StickerThumbTile(
    sticker: FavoriteSticker,
    label: String?,
    allowTelegramFallback: Boolean = false,
    onClick: () -> Unit,
    onLongClick: (() -> Unit)? = null,
) {
    val model = LocalModel.current
    val poster = sticker.poster
    val thumbId = if (sticker.isVideo == true && !poster.isNullOrBlank()) poster else sticker.id
    val cached = remember(thumbId) { StickerThumbCache.get(thumbId) }
    val bmp by produceState<ImageBitmap?>(cached, thumbId, allowTelegramFallback, TelegramLiveService.favedStickers, TelegramLiveService.stickerPackDocsVersion) {
        if (value != null) return@produceState
        val bytes = Attachments.data(thumbId, model)
            ?: (if (allowTelegramFallback) TelegramLiveService.findStickerDoc(sticker)?.let { TelegramLiveService.downloadStickerThumb(model, it) } else null)
            ?: return@produceState
        val img = withContext(Dispatchers.Default) { Attachments.decodeScaled(bytes, 180)?.asImageBitmap() }
        if (img != null) {
            StickerThumbCache.put(thumbId, img)
            value = img
        }
    }
    Column(
        Modifier
            .clip(RoundedCornerShape(10.dp))
            .background(Theme.sunken.copy(alpha = 0.55f))
            .combinedClickable(onClick = onClick, onLongClick = onLongClick)
            .padding(4.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(2.dp),
    ) {
        Box(Modifier.fillMaxWidth().aspectRatio(1f), contentAlignment = Alignment.Center) {
            val img = bmp
            if (img != null) {
                Image(img, label ?: sticker.emoji ?: "Sticker", Modifier.fillMaxSize(), contentScale = ContentScale.Fit)
            } else {
                Text(sticker.emoji ?: "✨", fontSize = 26.sp)
            }
        }
        if (!label.isNullOrBlank()) {
            Text(label, fontSize = 10.sp, color = Theme.muted, maxLines = 1, overflow = TextOverflow.Ellipsis)
        }
    }
}

/** Thumbnail cell for one Telegram sticker from a connected pack or Telegram favorites. */
@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun TelegramStickerThumbTile(
    doc: TelegramMtProtoClient.TelegramStickerDoc,
    label: String?,
    onClick: () -> Unit,
    onLongClick: (() -> Unit)? = null,
) {
    val model = LocalModel.current
    val cacheKey = "tg-thumb:${doc.id}"
    val cached = remember(cacheKey) { StickerThumbCache.get(cacheKey) }
    val bmp by produceState<ImageBitmap?>(cached, doc.id) {
        if (value != null) return@produceState
        val bytes = TelegramLiveService.downloadStickerThumb(model, doc) ?: return@produceState
        val img = withContext(Dispatchers.Default) { Attachments.decodeScaled(bytes, 180)?.asImageBitmap() }
        if (img != null) {
            StickerThumbCache.put(cacheKey, img)
            value = img
        }
    }
    Column(
        Modifier
            .clip(RoundedCornerShape(10.dp))
            .background(Theme.sunken.copy(alpha = 0.55f))
            .combinedClickable(onClick = onClick, onLongClick = onLongClick)
            .padding(4.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(2.dp),
    ) {
        Box(Modifier.fillMaxWidth().aspectRatio(1f), contentAlignment = Alignment.Center) {
            val img = bmp
            if (img != null) {
                Image(img, label ?: doc.emoji.ifEmpty { "Sticker" }, Modifier.fillMaxSize(), contentScale = ContentScale.Fit)
            } else {
                Text(doc.emoji.ifEmpty { "✨" }, fontSize = 26.sp)
            }
        }
        if (!label.isNullOrBlank()) {
            Text(label, fontSize = 10.sp, color = Theme.muted, maxLines = 1, overflow = TextOverflow.Ellipsis)
        }
    }
}

private fun tgFavoriteOf(doc: TelegramMtProtoClient.TelegramStickerDoc): FavoriteSticker = FavoriteSticker(
    id = "tg:${doc.id}",
    emoji = doc.emoji.ifEmpty { null },
    isVideo = doc.isVideo.takeIf { it },
    tgPackId = doc.packId ?: "faved",
    sourceId = "tg:${doc.id}",
    addedAt = System.currentTimeMillis(),
)

/** A wrapping grid of tappable emoji. */
@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun EmojiGrid(emoji: List<String>, onPick: (String) -> Unit) {
    FlowRow {
        for (em in emoji) {
            Box(
                Modifier.size(38.dp).clip(RoundedCornerShape(8.dp)).clickable { onPick(em) },
                contentAlignment = Alignment.Center,
            ) { Text(em, fontSize = 22.sp) }
        }
    }
}

/**
 * Floating unified Emoji | Stickers composer tray shown directly above `JournalBox`, matching Web's `StickerPicker.tsx`.
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun EmojiStickerTray(
    filter: StreamFilter,
    onPickEmoji: (String) -> Unit,
    onPickSticker: (FavoriteSticker) -> Unit,
    onPickTelegramSticker: (TelegramMtProtoClient.TelegramStickerDoc) -> Unit = {},
    onClose: () -> Unit,
) {
    val model = LocalModel.current
    val context = LocalContext.current
    val prefs = remember { context.getSharedPreferences("reactions", android.content.Context.MODE_PRIVATE) }
    var trayTab by remember { mutableStateOf(TrayTab.Emoji) }
    var emojiQuery by remember { mutableStateOf("") }
    var stickerQuery by remember { mutableStateOf("") }
    var stickerTab by remember { mutableStateOf<StickerTab>(StickerTab.Favorites) }
    var making by remember { mutableStateOf(false) }
    var organizing by remember { mutableStateOf<FavoriteSticker?>(null) }
    var renamingCol by remember { mutableStateOf<StickerCollection?>(null) }

    val vault = (filter.vaultId ?: model.quickNotesVault?.id)?.let { model.vault(it) }
    val isTelegramSpace = vault?.chat?.telegram != null
    val allowTelegramScope = isTelegramSpace || model.tgStickersEverywhere
    val tgConnected = TelegramLiveService.currentUser != null
    val canLoadLiveTelegram = allowTelegramScope && tgConnected
    val tgPacks = TelegramLiveService.stickerPacks
    val tgFaved = TelegramLiveService.favedStickers
    val tgLoading = TelegramLiveService.loadingStickerPacks
    val tgError = TelegramLiveService.stickerPacksError

    val favs = remember(model.favoriteStickers, allowTelegramScope) {
        Stickers.visibleSavedStickers(model.favoriteStickers, allowTelegramScope)
    }
    val collections = remember(model.stickerCollections, allowTelegramScope) {
        Stickers.visibleStickerCollections(model.stickerCollections, allowTelegramScope)
    }
    val recents = remember(model.cardsVersion, model.lockedVaults, model.accountId) {
        Stickers.recentStickers(model.index.live, model.accountId, model.lockedVaults)
    }
    val labels = model.stickerLabels

    LaunchedEffect(trayTab, canLoadLiveTelegram) {
        if (trayTab == TrayTab.Stickers && canLoadLiveTelegram) {
            TelegramLiveService.loadStickerPacks(model)
        }
    }
    LaunchedEffect(stickerTab, canLoadLiveTelegram, tgPacks, tgLoading) {
        if (!canLoadLiveTelegram) {
            if (stickerTab is StickerTab.TgFaved || stickerTab is StickerTab.TgPack) {
                stickerTab = StickerTab.Favorites
            }
            return@LaunchedEffect
        }
        val packId = (stickerTab as? StickerTab.TgPack)?.id ?: return@LaunchedEffect
        val pack = tgPacks.firstOrNull { it.id == packId }
        if (pack == null) {
            if (!tgLoading && TelegramLiveService.stickerPacksLoaded) {
                stickerTab = StickerTab.Favorites
            }
            return@LaunchedEffect
        }
        TelegramLiveService.loadStickerPack(model, pack)
    }
    // Lazily load packs referenced by saved Telegram favorites/collections so thumbnails & sending work right after restart.
    LaunchedEffect(trayTab, canLoadLiveTelegram, tgPacks, favs, collections) {
        if (trayTab != TrayTab.Stickers || !canLoadLiveTelegram || tgPacks.isEmpty()) return@LaunchedEffect
        val neededIds = buildSet {
            for (s in favs) s.tgPackId?.toLongOrNull()?.let { add(it) }
            for (c in collections) for (s in c.stickers) s.tgPackId?.toLongOrNull()?.let { add(it) }
        }
        for (pid in neededIds) {
            if (TelegramLiveService.stickerPackDocs.containsKey(pid)) continue
            val pack = tgPacks.firstOrNull { it.id == pid } ?: continue
            TelegramLiveService.loadStickerPack(model, pack)
        }
    }

    Column(
        Modifier
            .fillMaxWidth()
            .height(280.dp)
            .clip(RoundedCornerShape(14.dp))
            .background(Theme.raised)
            .border(1.dp, Theme.line, RoundedCornerShape(14.dp))
            .padding(8.dp),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        // Top switcher: Emoji | Stickers + Make sticker + Close
        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
            for (tab in TrayTab.entries) {
                val active = trayTab == tab
                Text(
                    tab.title,
                    Modifier
                        .clip(RoundedCornerShape(999.dp))
                        .background(if (active) Theme.accent else Theme.sunken)
                        .clickable { trayTab = tab }
                        .padding(horizontal = 12.dp, vertical = 5.dp),
                    fontSize = 13.sp,
                    fontWeight = FontWeight.SemiBold,
                    color = if (active) Theme.onAccent else Theme.text,
                )
            }
            Spacer(Modifier.weight(1f))
            if (trayTab == TrayTab.Stickers) {
                IconButton(onClick = { making = true }, Modifier.size(30.dp)) {
                    Icon(Icons.Outlined.Add, "Make a sticker", Modifier.size(18.dp), tint = Theme.accent)
                }
            }
            IconButton(onClick = onClose, Modifier.size(30.dp)) {
                Icon(Icons.Outlined.Close, "Close picker", Modifier.size(18.dp), tint = Theme.muted)
            }
        }

        if (trayTab == TrayTab.Emoji) {
            val recentEmoji = remember { prefs.getString(RECENT_EMOJI_KEY, "").orEmpty().split(" ").filter { it.isNotEmpty() } }
            fun pickEmoji(em: String) {
                val next = (listOf(em) + recentEmoji.filter { it != em }).take(MAX_RECENT_EMOJI)
                prefs.edit().putString(RECENT_EMOJI_KEY, next.joinToString(" ")).apply()
                onPickEmoji(em)
            }
            OutlinedTextField(
                value = emojiQuery,
                onValueChange = { emojiQuery = it },
                placeholder = { Text("Search emoji…", fontSize = 13.sp) },
                singleLine = true,
                modifier = Modifier.fillMaxWidth(),
            )
            val q = emojiQuery.trim()
            LazyColumn(Modifier.weight(1f)) {
                if (q.isNotEmpty()) {
                    val found = EmojiData.search(q)
                    if (found.isEmpty()) {
                        item { Text("No matching emoji.", color = Theme.muted, fontSize = 13.sp, modifier = Modifier.padding(8.dp)) }
                    } else {
                        item { EmojiGrid(found, ::pickEmoji) }
                    }
                } else {
                    val groups = (if (recentEmoji.isNotEmpty()) listOf("Recent" to recentEmoji) else emptyList()) +
                        EmojiData.groups.map { g -> g.name to g.emoji.map { it.char }.distinct() }
                    for ((name, list) in groups) {
                        item { Text(name, color = Theme.muted, fontSize = 11.5.sp, fontWeight = FontWeight.SemiBold, modifier = Modifier.padding(top = 4.dp, bottom = 2.dp)) }
                        item { EmojiGrid(list, ::pickEmoji) }
                    }
                }
            }
        } else {
            OutlinedTextField(
                value = stickerQuery,
                onValueChange = { stickerQuery = it },
                placeholder = { Text("Search stickers by mood, label, or emoji…", fontSize = 13.sp) },
                singleLine = true,
                modifier = Modifier.fillMaxWidth(),
            )
            // Sub-tab bar: Favorites, Recent, custom collections
            Row(Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically) {
                @Composable
                fun subChip(tab: StickerTab, title: String) {
                    val active = stickerTab == tab && stickerQuery.isBlank()
                    Text(
                        title,
                        Modifier
                            .clip(RoundedCornerShape(999.dp))
                            .background(if (active) Theme.accentSoft else Theme.sunken)
                            .border(1.dp, if (active) Theme.accent else Theme.line, RoundedCornerShape(999.dp))
                            .clickable {
                                stickerQuery = ""
                                if (tab is StickerTab.TgPack) TelegramLiveService.stickerPackErrors.remove(tab.id)
                                stickerTab = tab
                            }
                            .padding(horizontal = 10.dp, vertical = 3.dp),
                        fontSize = 12.sp,
                        fontWeight = if (active) FontWeight.SemiBold else FontWeight.Normal,
                        color = if (active) Theme.accent else Theme.text,
                    )
                }
                subChip(StickerTab.Favorites, "★ Favorites")
                subChip(StickerTab.Recent, "Recent")
                for (col in collections) {
                    subChip(StickerTab.Collection(col.id), col.name)
                }
                if (canLoadLiveTelegram) {
                    if (tgFaved.isNotEmpty()) {
                        subChip(StickerTab.TgFaved, "✈ TG Faves")
                    }
                    if (tgLoading && tgPacks.isEmpty()) {
                        CircularProgressIndicator(Modifier.size(16.dp).padding(horizontal = 2.dp), strokeWidth = 2.dp)
                    }
                    for (pack in tgPacks) {
                        subChip(StickerTab.TgPack(pack.id), pack.title)
                    }
                }
            }

            val activeCol = (stickerTab as? StickerTab.Collection)
                ?.takeIf { stickerQuery.isBlank() }
                ?.let { tab -> collections.firstOrNull { it.id == tab.id } }

            if (activeCol != null) {
                val colIdx = model.stickerCollections.indexOfFirst { it.id == activeCol.id }
                Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                    Text(activeCol.name, Modifier.weight(1f), fontSize = 12.sp, fontWeight = FontWeight.SemiBold, color = Theme.muted)
                    if (colIdx > 0) {
                        IconButton(onClick = { model.saveStickerCollections(Stickers.moveByDelta(model.stickerCollections, colIdx, -1)) }, Modifier.size(26.dp)) {
                            Icon(Icons.Outlined.ChevronLeft, "Move collection left", Modifier.size(16.dp), tint = Theme.muted)
                        }
                    }
                    if (colIdx in 0 until model.stickerCollections.lastIndex) {
                        IconButton(onClick = { model.saveStickerCollections(Stickers.moveByDelta(model.stickerCollections, colIdx, 1)) }, Modifier.size(26.dp)) {
                            Icon(Icons.Outlined.ChevronRight, "Move collection right", Modifier.size(16.dp), tint = Theme.muted)
                        }
                    }
                    IconButton(onClick = { renamingCol = activeCol }, Modifier.size(26.dp)) {
                        Icon(Icons.Outlined.Edit, "Rename collection", Modifier.size(15.dp), tint = Theme.muted)
                    }
                    IconButton(onClick = {
                        model.saveStickerCollections(Stickers.deleteCollection(model.stickerCollections, activeCol.id))
                        stickerTab = StickerTab.Favorites
                    }, Modifier.size(26.dp)) {
                        Icon(Icons.Outlined.Delete, "Delete collection", Modifier.size(15.dp), tint = Theme.alert)
                    }
                }
            }

            val q = stickerQuery.trim()
            val shownList: List<FavoriteSticker> = remember(q, stickerTab, favs, recents, collections, labels) {
                if (q.isNotEmpty()) {
                    val all = LinkedHashMap<String, Pair<FavoriteSticker, String>>()
                    for (s in favs) all.putIfAbsent(s.id, s to "")
                    for (c in collections) {
                        for (s in c.stickers) {
                            val prev = all[s.id]
                            all[s.id] = s to ((prev?.second ?: "") + " " + c.name)
                        }
                    }
                    for (s in recents) all.putIfAbsent(s.id, s to "")
                    all.values.filter { (s, extra) ->
                        Stickers.matchesQuery(s, q, labels[s.id] ?: s.sourceId?.let { labels[it] }, extra)
                    }.map { it.first }
                } else when (stickerTab) {
                    StickerTab.Recent -> recents
                    is StickerTab.Collection -> activeCol?.stickers.orEmpty()
                    StickerTab.Favorites -> favs
                    StickerTab.TgFaved, is StickerTab.TgPack -> emptyList()
                }
            }
            val tgSearchHits: List<TelegramMtProtoClient.TelegramStickerDoc> = remember(
                q, canLoadLiveTelegram, tgFaved, tgPacks, TelegramLiveService.stickerPackDocsVersion, labels, shownList,
            ) {
                if (q.isEmpty() || !canLoadLiveTelegram) return@remember emptyList()
                val seen = HashSet<Long>()
                for (s in shownList) {
                    s.id.takeIf { it.startsWith("tg:") }?.removePrefix("tg:")?.toLongOrNull()?.let { seen.add(it) }
                    s.sourceId?.takeIf { it.startsWith("tg:") }?.removePrefix("tg:")?.toLongOrNull()?.let { seen.add(it) }
                }
                val out = mutableListOf<TelegramMtProtoClient.TelegramStickerDoc>()
                for (doc in tgFaved) {
                    if (doc.id !in seen && Stickers.matchesQuery(tgFavoriteOf(doc), q, labels["tg:${doc.id}"], "Telegram")) {
                        seen.add(doc.id)
                        out.add(doc)
                    }
                }
                for (pack in tgPacks) {
                    for (doc in TelegramLiveService.stickerPackDocs[pack.id].orEmpty()) {
                        if (doc.id !in seen && Stickers.matchesQuery(tgFavoriteOf(doc), q, labels["tg:${doc.id}"], pack.title)) {
                            seen.add(doc.id)
                            out.add(doc)
                        }
                    }
                }
                out
            }

            if (q.isEmpty() && stickerTab is StickerTab.TgFaved) {
                if (tgFaved.isEmpty()) {
                    Box(Modifier.weight(1f).fillMaxWidth(), contentAlignment = Alignment.Center) {
                        Text("No favorited Telegram stickers.", fontSize = 12.5.sp, color = Theme.muted, textAlign = TextAlign.Center)
                    }
                } else {
                    LazyVerticalGrid(
                        columns = GridCells.Fixed(4),
                        modifier = Modifier.weight(1f),
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                        verticalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        items(tgFaved, key = { "tgf:${it.id}" }) { doc ->
                            TelegramStickerThumbTile(
                                doc = doc,
                                label = labels["tg:${doc.id}"],
                                onClick = { onPickTelegramSticker(doc) },
                                onLongClick = { organizing = tgFavoriteOf(doc) },
                            )
                        }
                    }
                }
            } else if (q.isEmpty() && stickerTab is StickerTab.TgPack) {
                val packId = (stickerTab as StickerTab.TgPack).id
                val docs = TelegramLiveService.stickerPackDocs[packId]
                val packLoading = TelegramLiveService.loadingStickerPackIds[packId] == true
                val packErr = TelegramLiveService.stickerPackErrors[packId]
                when {
                    packErr != null && docs == null && !packLoading -> Box(Modifier.weight(1f).fillMaxWidth(), contentAlignment = Alignment.Center) {
                        Column(horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(6.dp)) {
                            Text("Couldn’t load this Telegram sticker pack.", fontSize = 12.5.sp, color = Theme.muted, textAlign = TextAlign.Center)
                            tgPacks.firstOrNull { it.id == packId }?.let { pack ->
                                OutlinedButton(onClick = { model.scope.launch { TelegramLiveService.loadStickerPack(model, pack, force = true) } }) {
                                    Text("Try again")
                                }
                            }
                        }
                    }
                    docs == null -> Box(Modifier.weight(1f).fillMaxWidth(), contentAlignment = Alignment.Center) {
                        CircularProgressIndicator(Modifier.size(22.dp), strokeWidth = 2.dp)
                    }
                    docs.isEmpty() -> Box(Modifier.weight(1f).fillMaxWidth(), contentAlignment = Alignment.Center) {
                        Text("This pack has no stickers.", fontSize = 12.5.sp, color = Theme.muted, textAlign = TextAlign.Center)
                    }
                    else -> LazyVerticalGrid(
                        columns = GridCells.Fixed(4),
                        modifier = Modifier.weight(1f),
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                        verticalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        items(docs, key = { "tgp:$packId:${it.id}" }) { doc ->
                            TelegramStickerThumbTile(
                                doc = doc,
                                label = labels["tg:${doc.id}"],
                                onClick = { onPickTelegramSticker(doc) },
                                onLongClick = { organizing = tgFavoriteOf(doc) },
                            )
                        }
                    }
                }
            } else if (shownList.isEmpty() && tgSearchHits.isEmpty()) {
                Box(Modifier.weight(1f).fillMaxWidth(), contentAlignment = Alignment.Center) {
                    Column(horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(6.dp)) {
                        Text(
                            when {
                                q.isNotEmpty() -> "No stickers match “$q”."
                                stickerTab == StickerTab.Recent -> "Stickers you send will appear here."
                                activeCol != null -> "No stickers in ${activeCol.name} yet. Long-press any sticker to add it."
                                canLoadLiveTelegram && tgLoading -> "Loading Telegram sticker packs…"
                                else -> "No favorite stickers yet. Make one from a photo or star any sticker."
                            },
                            fontSize = 12.5.sp,
                            color = Theme.muted,
                            textAlign = TextAlign.Center,
                        )
                        if (q.isEmpty() && stickerTab == StickerTab.Favorites) {
                            OutlinedButton(onClick = { making = true }) { Text("Make a sticker") }
                        }
                    }
                }
            } else {
                LazyVerticalGrid(
                    columns = GridCells.Fixed(4),
                    modifier = Modifier.weight(1f),
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                    verticalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    items(shownList, key = { it.id }) { st ->
                        StickerThumbTile(
                            sticker = st,
                            label = labels[st.id] ?: st.sourceId?.let { labels[it] },
                            allowTelegramFallback = canLoadLiveTelegram,
                            onClick = { onPickSticker(st) },
                            onLongClick = { organizing = st },
                        )
                    }
                    items(tgSearchHits, key = { "tgs:${it.id}" }) { doc ->
                        TelegramStickerThumbTile(
                            doc = doc,
                            label = labels["tg:${doc.id}"],
                            onClick = { onPickTelegramSticker(doc) },
                            onLongClick = { organizing = tgFavoriteOf(doc) },
                        )
                    }
                }
            }

            val svcProblem = TelegramLiveService.problem
            if (canLoadLiveTelegram && tgError != null && stickerTab !is StickerTab.TgPack) {
                Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.SpaceBetween) {
                    Text(tgError, Modifier.weight(1f), fontSize = 11.5.sp, color = Theme.alert, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    TextButton(onClick = { model.scope.launch { TelegramLiveService.loadStickerPacks(model, force = true) } }) {
                        Text("Retry", fontSize = 11.5.sp)
                    }
                }
            } else if (allowTelegramScope && !tgConnected) {
                Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.SpaceBetween) {
                    Text(
                        when {
                            TelegramLiveService.connecting -> "Reconnecting to Telegram to load your sticker packs…"
                            !svcProblem.isNullOrBlank() -> svcProblem
                            TelegramLiveService.hasSavedSession -> "Reconnecting to Telegram to load your sticker packs…"
                            else -> "Connect Telegram in Settings → Your data to load your sticker packs."
                        },
                        Modifier.weight(1f),
                        fontSize = 11.5.sp,
                        color = if (!svcProblem.isNullOrBlank() && !TelegramLiveService.connecting) Theme.alert else Theme.muted,
                        maxLines = 2,
                        overflow = TextOverflow.Ellipsis,
                    )
                    if (TelegramLiveService.hasSavedSession && !TelegramLiveService.connecting) {
                        TextButton(onClick = { TelegramLiveService.retryNow(model) }) {
                            Text("Reconnect", fontSize = 11.5.sp)
                        }
                    }
                }
            } else if (!isTelegramSpace && tgConnected && !model.tgStickersEverywhere) {
                Text(
                    "Telegram stickers are set to Linked chats only (Settings → Stickers).",
                    fontSize = 11.5.sp,
                    color = Theme.muted,
                )
            }
        }
    }

    if (making) {
        StickerMakerDialog(
            submitLabel = "Save & send",
            onDismiss = { making = false },
            onCreated = { pngBytes, em, lbl ->
                val st = saveMadeSticker(model, pngBytes, em, lbl) ?: return@StickerMakerDialog
                making = false
                onPickSticker(st)
            },
        )
    }

    organizing?.let { st ->
        OrganizeStickerDialog(
            sticker = st,
            onDismiss = { organizing = null },
        )
    }

    renamingCol?.let { col ->
        var nextName by remember(col.id) { mutableStateOf(col.name) }
        AlertDialog(
            onDismissRequest = { renamingCol = null },
            title = { Text("Rename collection") },
            text = {
                OutlinedTextField(
                    value = nextName,
                    onValueChange = { nextName = it.take(Stickers.MAX_COLLECTION_NAME) },
                    singleLine = true,
                    modifier = Modifier.fillMaxWidth(),
                )
            },
            confirmButton = {
                TextButton(
                    enabled = nextName.trim().isNotEmpty(),
                    onClick = {
                        model.saveStickerCollections(Stickers.renameCollection(model.stickerCollections, col.id, nextName))
                        renamingCol = null
                    },
                ) { Text("Save") }
            },
            dismissButton = { TextButton(onClick = { renamingCol = null }) { Text("Cancel") } },
        )
    }
}

/** Unified organize dialog for a sticker: Favorite star, search label, custom collections, and reorder controls. */
@Composable
fun OrganizeStickerDialog(sticker: FavoriteSticker, onDismiss: () -> Unit) {
    val model = LocalModel.current
    val isFav = Stickers.isFavorite(model.favoriteStickers, sticker.id, sticker.sourceId)
    var label by remember(sticker.id) { mutableStateOf(model.stickerLabels[sticker.id].orEmpty()) }
    var newColName by remember { mutableStateOf("") }

    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text("Organize sticker", fontSize = 18.sp, fontWeight = FontWeight.SemiBold) },
        text = {
            Column(Modifier.verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    OutlinedButton(
                        onClick = {
                            val (next, added) = Stickers.toggleFavorite(model.favoriteStickers, sticker)
                            model.saveFavoriteStickers(next)
                            model.say(if (added) "Added to favorite stickers" else "Removed from favorite stickers")
                        },
                        modifier = Modifier.weight(1f),
                    ) {
                        Icon(if (isFav) Icons.Outlined.Star else Icons.Outlined.StarBorder, null, Modifier.size(16.dp))
                        Spacer(Modifier.size(6.dp))
                        Text(if (isFav) "Favorited" else "Favorite")
                    }
                    val favIdx = model.favoriteStickers.indexOfFirst { Stickers.matchesId(it, sticker.id, sticker.sourceId) }
                    if (favIdx > 0) {
                        IconButton(onClick = { model.saveFavoriteStickers(Stickers.moveByDelta(model.favoriteStickers, favIdx, -1)) }) {
                            Icon(Icons.Outlined.ChevronLeft, "Move earlier")
                        }
                    }
                    if (favIdx in 0 until model.favoriteStickers.lastIndex) {
                        IconButton(onClick = { model.saveFavoriteStickers(Stickers.moveByDelta(model.favoriteStickers, favIdx, 1)) }) {
                            Icon(Icons.Outlined.ChevronRight, "Move later")
                        }
                    }
                }
                Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                    OutlinedTextField(
                        value = label,
                        onValueChange = { label = it.take(Stickers.MAX_LABEL_LENGTH) },
                        label = { Text("Search label / mood") },
                        singleLine = true,
                        modifier = Modifier.weight(1f),
                    )
                    TextButton(onClick = {
                        model.saveStickerLabels(Stickers.withLabel(model.stickerLabels, sticker.id, label))
                        model.say("Label saved")
                    }) { Text("Save") }
                }
                HorizontalDivider(color = Theme.line)
                Text("Collections", fontSize = 13.sp, fontWeight = FontWeight.SemiBold, color = Theme.muted)
                for (col in model.stickerCollections) {
                    val inside = col.stickers.any { Stickers.matchesId(it, sticker.id, sticker.sourceId) }
                    Row(
                        Modifier
                            .fillMaxWidth()
                            .clip(RoundedCornerShape(8.dp))
                            .clickable {
                                val (next, added) = Stickers.toggleInCollection(model.stickerCollections, col.id, sticker)
                                model.saveStickerCollections(next)
                                model.say(if (added) "Added to ${col.name}" else "Removed from ${col.name}")
                            }
                            .padding(horizontal = 8.dp, vertical = 8.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Text(col.name, Modifier.weight(1f), color = Theme.text)
                        Text(if (inside) "Added" else "Add", fontSize = 12.5.sp, fontWeight = FontWeight.SemiBold, color = if (inside) Theme.accent else Theme.muted)
                    }
                }
                Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                    OutlinedTextField(
                        value = newColName,
                        onValueChange = { newColName = it.take(Stickers.MAX_COLLECTION_NAME) },
                        placeholder = { Text("New collection name") },
                        singleLine = true,
                        modifier = Modifier.weight(1f),
                    )
                    TextButton(
                        enabled = newColName.trim().isNotEmpty(),
                        onClick = {
                            val (next, created) = Stickers.createCollection(model.stickerCollections, newColName, sticker)
                            if (created != null) {
                                model.saveStickerCollections(next)
                                newColName = ""
                                model.say("Created “${created.name}”")
                            }
                        },
                    ) { Text("Create") }
                }
            }
        },
        confirmButton = { TextButton(onClick = onDismiss) { Text("Done") } },
    )
}

/** Settings → Stickers screen: Telegram stickers scope toggle, Photo-to-Sticker maker, and favorite stickers grid. */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun SettingsStickersPage(back: () -> Unit) {
    val model = LocalModel.current
    var making by remember { mutableStateOf(false) }
    val localFavorites = remember(model.favoriteStickers) { model.favoriteStickers.filter { it.tgPackId.isNullOrBlank() } }

    Column(Modifier.fillMaxSize().background(Theme.bg)) {
        TopBar("Stickers", null, filters = false, eye = false, back = back)
        Column(Modifier.weight(1f).verticalScroll(rememberScrollState()).padding(bottom = 32.dp)) {
            val tgUser = TelegramLiveService.currentUser
            val tgProblem = TelegramLiveService.problem
            FormSection(
                "Telegram stickers",
                when {
                    !model.tgStickersEverywhere ->
                        "Your Telegram sticker packs appear only in linked Telegram chats. Turn on All spaces to also send them from your connected Telegram account in your own notes and shared spaces."
                    tgUser != null ->
                        "Your Telegram stickers are available in every space on this device. Others see sent stickers normally without needing Telegram."
                    TelegramLiveService.connecting ->
                        "Enabled — reconnecting to Telegram on this device…"
                    TelegramLiveService.hasSavedSession && !tgProblem.isNullOrBlank() ->
                        "Enabled — $tgProblem Check Settings → Your data to reconnect."
                    TelegramLiveService.hasSavedSession ->
                        "Enabled — reconnecting to Telegram on this device…"
                    else ->
                        "Enabled — connect your Telegram account in Settings → Your data to load your sticker packs on this device."
                },
            ) {
                ChoiceRow(
                    "Use Telegram stickers in all spaces",
                    if (model.tgStickersEverywhere) "All spaces" else "Linked chats only",
                ) { close ->
                    MenuCheck("Linked chats only", !model.tgStickersEverywhere) { model.saveTgStickersEverywhere(false); close() }
                    MenuCheck("All spaces", model.tgStickersEverywhere) { model.saveTgStickersEverywhere(true); close() }
                }
            }
            FormSection("Make a sticker", "Turn any photo into a transparent sticker on this device — with edge cutout, die-cut outline, caption text, and a search label.") {
                FormButton("Make a sticker") { making = true }
            }
            FormSection("Favorite stickers") {
                if (localFavorites.isEmpty()) {
                    FormText("No saved stickers yet. Make one from a photo above, or star any sticker from the composer picker.")
                } else {
                    FlowRow(
                        Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 8.dp),
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                        verticalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        for (s in localFavorites) {
                            Box(Modifier.size(76.dp)) {
                                StickerThumbTile(s, model.stickerLabels[s.id], onClick = {})
                                Box(
                                    Modifier
                                        .align(Alignment.TopEnd)
                                        .size(20.dp)
                                        .clip(CircleShape)
                                        .background(Theme.raised)
                                        .border(1.dp, Theme.line, CircleShape)
                                        .clickable {
                                            val (next, _) = Stickers.toggleFavorite(model.favoriteStickers, s)
                                            model.saveFavoriteStickers(next)
                                        },
                                    contentAlignment = Alignment.Center,
                                ) { Icon(Icons.Outlined.Close, "Remove", Modifier.size(12.dp), tint = Theme.muted) }
                            }
                        }
                    }
                }
            }
        }
    }

    if (making) {
        StickerMakerDialog(
            submitLabel = "Save sticker",
            onDismiss = { making = false },
            onCreated = { pngBytes, em, lbl ->
                if (saveMadeSticker(model, pngBytes, em, lbl) != null) {
                    making = false
                    model.say("Saved sticker to Favorites")
                }
            },
        )
    }
}

private suspend fun saveMadeSticker(
    model: AppModel,
    pngBytes: ByteArray,
    emoji: String?,
    label: String?,
): FavoriteSticker? {
    val targetVault = model.quickNotesVault?.id ?: model.vaults.firstOrNull { it.id !in model.lockedVaults }?.id
    if (targetVault == null) {
        model.say("Unlock a space before saving a sticker.")
        return null
    }
    return runCatching {
        val node = Attachments.addPhoto(pngBytes, targetVault, model, keepOriginal = false)
        val attId = node["attrs"]["id"].str ?: return null
        val st = FavoriteSticker(id = attId, emoji = emoji, addedAt = System.currentTimeMillis())
        val (nextFavs, _) = Stickers.toggleFavorite(model.favoriteStickers, st)
        model.saveFavoriteStickers(nextFavs)
        if (!label.isNullOrBlank()) model.saveStickerLabels(Stickers.withLabel(model.stickerLabels, attId, label))
        st
    }.onFailure {
        model.say("Couldn’t save that sticker.")
    }.getOrNull()
}
