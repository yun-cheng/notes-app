package dev.notesapp.app

import dev.notesapp.core.isWritableTarget
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.material3.MaterialTheme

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
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.items as lazyItems
import androidx.compose.foundation.lazy.grid.GridCells
import androidx.compose.foundation.lazy.grid.GridItemSpan
import androidx.compose.foundation.lazy.grid.LazyVerticalGrid
import androidx.compose.foundation.lazy.grid.items
import androidx.compose.foundation.lazy.grid.rememberLazyGridState
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.Label
import androidx.compose.material.icons.outlined.Add
import androidx.compose.material.icons.outlined.Check
import androidx.compose.material.icons.outlined.ChevronLeft
import androidx.compose.material.icons.outlined.ChevronRight
import androidx.compose.material.icons.outlined.Close
import androidx.compose.material.icons.outlined.Delete
import androidx.compose.material.icons.outlined.Edit
import androidx.compose.material.icons.outlined.Folder
import androidx.compose.material.icons.outlined.Schedule
import androidx.compose.material.icons.outlined.Search
import androidx.compose.material.icons.outlined.Gif
import androidx.compose.material.icons.outlined.SentimentSatisfied
import androidx.compose.material.icons.outlined.Star
import androidx.compose.material.icons.outlined.StarBorder
import androidx.compose.material.icons.outlined.Style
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
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.TextStyle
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
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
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

private enum class TrayTab(val title: String) { Emoji("Emoji"), Stickers("Stickers"), Gifs("GIFs") }

/** Which sticker list the tray shows: Favorites (including merged Telegram faves), Recent, a custom collection, or a Telegram pack. */
private sealed interface StickerTab {
    data object Favorites : StickerTab
    data object Recent : StickerTab
    data class Collection(val id: String) : StickerTab
    data class TgPack(val id: Long) : StickerTab
}

private const val RECENT_EMOJI_KEY = "recent"
private const val PICKER_MODE_KEY = "picker_mode"
private const val MAX_RECENT_EMOJI = 24
private val QUICK_MOOD_EMOJIS = listOf("👍", "❤️", "😂", "😍", "🔥", "😢", "😡", "🤔", "🎉", "🙏", "😎", "😴")
private val EMOJI_GROUP_ICONS = mapOf(
    "Smileys" to "😀",
    "Gestures & People" to "👋",
    "Hearts & Love" to "❤️",
    "Animals & Nature" to "🌿",
    "Food & Drink" to "🍕",
    "Activities" to "🎉",
    "Travel & Places" to "✈️",
    "Objects" to "💡",
    "Symbols" to "✨",
)

private fun firstSymbol(text: String): String {
    val trimmed = text.trim()
    if (trimmed.isEmpty()) return "•"
    val cp = trimmed.codePointAt(0)
    return String(Character.toChars(cp)).uppercase()
}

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
@OptIn(ExperimentalLayoutApi::class)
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
            Column(
                Modifier
                    .fillMaxWidth()
                    .heightIn(max = 460.dp)
                    .verticalScroll(rememberScrollState())
                    .padding(bottom = 16.dp),
                verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                Box(
                    Modifier
                        .fillMaxWidth()
                        .height(124.dp)
                        .clip(RoundedCornerShape(12.dp))
                        .background(Theme.sunken)
                        .border(1.dp, MaterialTheme.colorScheme.outline, RoundedCornerShape(12.dp))
                        .clickable { pickPhoto.launch(PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageOnly)) },
                    contentAlignment = Alignment.Center,
                ) {
                    val bmp = previewBmp
                    if (bmp != null) {
                        Image(bmp.asImageBitmap(), "Sticker preview", Modifier.size(112.dp), contentScale = ContentScale.Fit)
                        Text(
                            "Change photo",
                            Modifier
                                .align(Alignment.BottomEnd)
                                .padding(6.dp)
                                .clip(RoundedCornerShape(999.dp))
                                .background(Theme.surface.copy(alpha = 0.9f))
                                .padding(horizontal = 8.dp, vertical = 3.dp),
                            color = Theme.accent,
                            fontSize = 11.sp, lineHeight = 15.sp,
                            fontWeight = FontWeight.Medium,
                        )
                    } else {
                        Column(horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(6.dp)) {
                            Text("Tap to pick a photo", color = Theme.muted, fontSize = 13.sp)
                            OutlinedButton(
                                onClick = { pickPhoto.launch(PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageOnly)) },
                                contentPadding = PaddingValues(horizontal = 14.dp, vertical = 4.dp),
                            ) { Text("Choose photo", fontSize = 13.sp) }
                        }
                    }
                }
                FlowRow(
                    Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                    verticalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    for (m in StickerCutoutMode.entries) {
                        val active = mode == m
                        Text(
                            m.label,
                            Modifier
                                .clip(RoundedCornerShape(999.dp))
                                .background(if (active) Theme.accent else Theme.sunken)
                                .border(1.dp, if (active) Theme.accent else MaterialTheme.colorScheme.outline, RoundedCornerShape(999.dp))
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

/** Thumbnail cell for one saved/recent sticker inside the tray or Settings — animates `.tgs` while visible & focused. */
@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun StickerThumbTile(
    sticker: FavoriteSticker,
    label: String?,
    allowTelegramFallback: Boolean = false,
    animate: Boolean = true,
    onClick: () -> Unit,
    onLongClick: (() -> Unit)? = null,
) {
    val model = LocalModel.current
    val poster = sticker.poster
    val thumbId = if (sticker.isVideo == true && !poster.isNullOrBlank()) poster else sticker.id
    val tgUserId = TelegramLiveService.currentUser?.id
    val tgDoc = remember(sticker, allowTelegramFallback, TelegramLiveService.favedStickers, TelegramLiveService.stickerPackDocsVersion) {
        if (allowTelegramFallback) TelegramLiveService.findStickerDoc(sticker) else null
    }
    val cached = remember(thumbId) { StickerThumbCache.get(thumbId) }
    val bmp by produceState<ImageBitmap?>(cached, thumbId, tgDoc?.id, tgUserId) {
        if (value != null) return@produceState
        val bytes = when {
            !thumbId.startsWith("tg:") && sticker.isVideo == true && poster.isNullOrBlank() -> {
                val vidFile = Attachments.fileFor(sticker.id, "sticker.webm", model)
                vidFile?.let { WebmStickerRenderer.extractTransparentFirstFramePng(it) ?: withContext(Dispatchers.IO) { extractVideoFramePng(it) } }
                    ?: tgDoc?.let { TelegramLiveService.downloadStickerThumb(model, it) }
            }
            !thumbId.startsWith("tg:") -> {
                Attachments.data(thumbId, model)
                    ?: tgDoc?.let { TelegramLiveService.downloadStickerThumb(model, it) }
            }
            else -> tgDoc?.let { TelegramLiveService.downloadStickerThumb(model, it) }
        } ?: return@produceState
        val img = withContext(Dispatchers.Default) { Attachments.decodeScaled(bytes, 180)?.asImageBitmap() }
        if (img != null) {
            StickerThumbCache.put(thumbId, img)
            value = img
        }
    }
    val isVideoSticker = animate && (sticker.isVideo == true || tgDoc?.isVideo == true)

    Column(
        Modifier
            .clip(RoundedCornerShape(10.dp))
            .background(Theme.sunken.copy(alpha = 0.45f))
            .combinedClickable(onClick = onClick, onLongClick = onLongClick)
            .padding(4.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(2.dp),
    ) {
        Box(Modifier.fillMaxWidth().aspectRatio(1f), contentAlignment = Alignment.Center) {
            val stillContent: @Composable () -> Unit = {
                val img = bmp
                if (img != null) {
                    Image(img, label ?: sticker.emoji ?: "Sticker", Modifier.fillMaxSize(), contentScale = ContentScale.Fit)
                } else {
                    Text(sticker.emoji ?: "✨", fontSize = 26.sp)
                }
            }
            val mid = sticker.motionId
            when {
                animate && !mid.isNullOrBlank() -> {
                    AnimatedStickerBytesOverlay(
                        cacheKey = mid,
                        loadBytes = { Attachments.data(mid, model) },
                        modifier = Modifier.fillMaxSize(),
                        fallback = stillContent,
                    )
                }
                animate && tgDoc != null && tgDoc.isAnimated -> {
                    AnimatedStickerBytesOverlay(
                        cacheKey = "tg:${tgDoc.id}",
                        loadBytes = { TelegramLiveService.downloadStickerFull(model, tgDoc, throttled = true) },
                        retryKey = tgUserId,
                        modifier = Modifier.fillMaxSize(),
                        fallback = stillContent,
                    )
                }
                isVideoSticker -> {
                    val webmKey = tgDoc?.let { "tg:${it.id}" } ?: "att:${sticker.id}"
                    TransparentWebmStickerOverlay(
                        cacheKey = webmKey,
                        loadWebmFile = {
                            if (!sticker.id.startsWith("tg:") && sticker.isVideo == true) {
                                Attachments.fileFor(sticker.id, "sticker.webm", model)
                                    ?: tgDoc?.let { TelegramLiveService.downloadStickerFullFile(model, it, throttled = true) }
                            } else {
                                tgDoc?.let { TelegramLiveService.downloadStickerFullFile(model, it, throttled = true) }
                            }
                        },
                        maxSide = 180,
                        retryKey = tgUserId,
                        modifier = Modifier.fillMaxSize(),
                        fallback = stillContent,
                    )
                }
                else -> stillContent()
            }
        }
        if (!label.isNullOrBlank()) {
            Text(label, fontSize = 10.sp, color = Theme.muted, maxLines = 1, overflow = TextOverflow.Ellipsis)
        }
    }
}

/** Thumbnail cell for one Telegram sticker from a connected pack or Telegram favorites — animates `.tgs` and `.webm` while visible & focused. */
@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun TelegramStickerThumbTile(
    doc: TelegramMtProtoClient.TelegramStickerDoc,
    label: String?,
    onClick: () -> Unit,
    onLongClick: (() -> Unit)? = null,
) {
    val model = LocalModel.current
    val tgUserId = TelegramLiveService.currentUser?.id
    val cacheKey = "tg-thumb:${doc.id}"
    val cached = remember(cacheKey) { StickerThumbCache.get(cacheKey) }
    val bmp by produceState<ImageBitmap?>(cached, doc.id, tgUserId) {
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
            .background(Theme.sunken.copy(alpha = 0.45f))
            .combinedClickable(onClick = onClick, onLongClick = onLongClick)
            .padding(4.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(2.dp),
    ) {
        Box(Modifier.fillMaxWidth().aspectRatio(1f), contentAlignment = Alignment.Center) {
            val stillContent: @Composable () -> Unit = {
                val img = bmp
                if (img != null) {
                    Image(img, label ?: doc.emoji.ifEmpty { "Sticker" }, Modifier.fillMaxSize(), contentScale = ContentScale.Fit)
                } else {
                    Text(doc.emoji.ifEmpty { "✨" }, fontSize = 26.sp)
                }
            }
            when {
                doc.isAnimated -> {
                    AnimatedStickerBytesOverlay(
                        cacheKey = "tg:${doc.id}",
                        loadBytes = { TelegramLiveService.downloadStickerFull(model, doc, throttled = true) },
                        retryKey = tgUserId,
                        modifier = Modifier.fillMaxSize(),
                        fallback = stillContent,
                    )
                }
                doc.isVideo -> {
                    TransparentWebmStickerOverlay(
                        cacheKey = "tg:${doc.id}",
                        loadWebmFile = { TelegramLiveService.downloadStickerFullFile(model, doc, throttled = true) },
                        maxSide = 180,
                        retryKey = tgUserId,
                        modifier = Modifier.fillMaxSize(),
                        fallback = stillContent,
                    )
                }
                else -> stillContent()
            }
        }
        if (!label.isNullOrBlank()) {
            Text(label, fontSize = 10.sp, color = Theme.muted, maxLines = 1, overflow = TextOverflow.Ellipsis)
        }
    }
}

/** Icon-only tab button for a user-created sticker collection, showing its first sticker as the cover icon. */
@Composable
private fun CollectionIconTab(
    collection: StickerCollection,
    active: Boolean,
    allowTelegramFallback: Boolean,
    onClick: () -> Unit,
) {
    val model = LocalModel.current
    val tgUserId = TelegramLiveService.currentUser?.id
    val first = collection.stickers.firstOrNull()
    val thumbId = first?.let { if (it.isVideo == true && !it.poster.isNullOrBlank()) it.poster else it.id }
    val tgDoc = remember(first, allowTelegramFallback, TelegramLiveService.favedStickers, TelegramLiveService.stickerPackDocsVersion) {
        if (first != null && allowTelegramFallback) TelegramLiveService.findStickerDoc(first) else null
    }
    val cached = remember(thumbId) { thumbId?.let { StickerThumbCache.get(it) } }
    val bmp by produceState<ImageBitmap?>(cached, thumbId, tgDoc?.id, tgUserId) {
        if (value != null || thumbId == null) return@produceState
        val bytes = when {
            !thumbId.startsWith("tg:") && first?.isVideo == true && first.poster.isNullOrBlank() -> {
                Attachments.fileFor(first.id, "sticker.webm", model)?.let {
                    WebmStickerRenderer.extractTransparentFirstFramePng(it) ?: withContext(Dispatchers.IO) { extractVideoFramePng(it) }
                } ?: tgDoc?.let { TelegramLiveService.downloadStickerThumb(model, it) }
            }
            !thumbId.startsWith("tg:") -> {
                Attachments.data(thumbId, model)
                    ?: tgDoc?.let { TelegramLiveService.downloadStickerThumb(model, it) }
            }
            else -> tgDoc?.let { TelegramLiveService.downloadStickerThumb(model, it) }
        } ?: return@produceState
        val img = withContext(Dispatchers.Default) { Attachments.decodeScaled(bytes, 96)?.asImageBitmap() }
        if (img != null) {
            StickerThumbCache.put(thumbId, img)
            value = img
        }
    }
    Box(
        Modifier
            .size(34.dp)
            .clip(RoundedCornerShape(10.dp))
            .background(if (active) Theme.accentSoft else Color.Transparent)
            .clickable(onClick = onClick)
            .padding(4.dp),
        contentAlignment = Alignment.Center,
    ) {
        val img = bmp
        if (img != null) {
            Image(img, collection.name, Modifier.size(26.dp), contentScale = ContentScale.Fit)
        } else {
            Text(
                first?.emoji?.takeIf { it.isNotBlank() } ?: firstSymbol(collection.name),
                fontSize = 14.sp,
                fontWeight = FontWeight.SemiBold,
                color = if (active) Theme.accent else Theme.muted,
            )
        }
    }
}

/** Icon-only tab button for an installed Telegram sticker pack, showing the pack thumbnail or first sticker. */
@Composable
private fun TelegramPackIconTab(
    pack: TelegramMtProtoClient.StickerSetSummary,
    active: Boolean,
    onClick: () -> Unit,
) {
    val model = LocalModel.current
    val tgUserId = TelegramLiveService.currentUser?.id
    val cacheKey = "tg-pack-icon:${pack.id}"
    val cached = remember(cacheKey) { StickerThumbCache.get(cacheKey) }
    val bmp by produceState<ImageBitmap?>(cached, pack.id, tgUserId) {
        if (value != null) return@produceState
        val bytes = TelegramLiveService.downloadStickerPackIcon(model, pack) ?: return@produceState
        val img = withContext(Dispatchers.Default) { Attachments.decodeScaled(bytes, 96)?.asImageBitmap() }
        if (img != null) {
            StickerThumbCache.put(cacheKey, img)
            value = img
        }
    }
    Box(
        Modifier
            .size(34.dp)
            .clip(RoundedCornerShape(10.dp))
            .background(if (active) Theme.accentSoft else Color.Transparent)
            .clickable(onClick = onClick)
            .padding(4.dp),
        contentAlignment = Alignment.Center,
    ) {
        val img = bmp
        if (img != null) {
            Image(img, pack.title, Modifier.size(26.dp), contentScale = ContentScale.Fit)
        } else {
            Text(
                firstSymbol(pack.title),
                fontSize = 13.sp,
                fontWeight = FontWeight.SemiBold,
                color = if (active) Theme.accent else Theme.muted,
            )
        }
    }
}

/** Compact pill search input used on demand in both Emoji and Stickers tabs when the magnifying glass is tapped. */
@Composable
private fun PickerSearchPill(
    value: String,
    placeholder: String,
    onValueChange: (String) -> Unit,
    onClose: () -> Unit,
) {
    val focusRequester = remember { FocusRequester() }
    LaunchedEffect(Unit) { runCatching { focusRequester.requestFocus() } }
    Row(
        Modifier
            .fillMaxWidth()
            .height(34.dp)
            .clip(RoundedCornerShape(999.dp))
            .background(Theme.sunken)
            .border(1.dp, Theme.accent.copy(alpha = 0.6f), RoundedCornerShape(999.dp))
            .padding(start = 10.dp, end = 4.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        Icon(Icons.Outlined.Search, null, Modifier.size(16.dp), tint = Theme.muted)
        Box(Modifier.weight(1f), contentAlignment = Alignment.CenterStart) {
            if (value.isEmpty()) {
                Text(placeholder, fontSize = 13.sp, color = Theme.muted, maxLines = 1, overflow = TextOverflow.Ellipsis)
            }
            BasicTextField(
                value = value,
                onValueChange = onValueChange,
                singleLine = true,
                textStyle = TextStyle(fontSize = 13.sp, color = Theme.text),
                cursorBrush = SolidColor(Theme.accent),
                modifier = Modifier.fillMaxWidth().focusRequester(focusRequester),
            )
        }
        IconButton(onClick = onClose, Modifier.size(26.dp)) {
            Icon(Icons.Outlined.Close, "Close search", Modifier.size(15.dp), tint = Theme.muted)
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
 * Unified Emoji | Stickers composer tray matching Web's `StickerPicker.tsx`:
 * - Clean icon-only tab strip at top + on-demand Search magnifying glass (zero exposed inputs at rest).
 * - Merged Favorites tab (local + Telegram faved stickers), deduplicated Recent, icon-only collections & packs.
 * - Bottom segmented Emoji | Stickers switcher remembering last mode.
 * - Viewport-only + window-focus-aware `.tgs` Lottie sticker animations inside the grid.
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun EmojiStickerTray(
    filter: StreamFilter,
    onPickEmoji: (String) -> Unit,
    onPickSticker: (FavoriteSticker) -> Unit,
    onPickTelegramSticker: (TelegramMtProtoClient.TelegramStickerDoc) -> Unit = {},
    onPickGif: (dev.notesapp.core.GifItem) -> Unit = {},
    onClose: () -> Unit,
) {
    val model = LocalModel.current
    val context = LocalContext.current
    val uiScope = rememberCoroutineScope()
    val prefs = remember { context.getSharedPreferences("reactions", android.content.Context.MODE_PRIVATE) }
    var trayTab by remember {
        mutableStateOf(
            when (prefs.getString(PICKER_MODE_KEY, "stickers")) {
                "emoji" -> TrayTab.Emoji
                "gifs" -> TrayTab.Gifs
                else -> TrayTab.Stickers
            },
        )
    }
    var emojiSearchOpen by remember { mutableStateOf(false) }
    var emojiQuery by remember { mutableStateOf("") }
    var activeEmojiGroup by remember { mutableIntStateOf(0) }
    var stickerSearchOpen by remember { mutableStateOf(false) }
    var stickerQuery by remember { mutableStateOf("") }
    var stickerTab by remember { mutableStateOf<StickerTab>(StickerTab.Favorites) }
    var pickedTabManually by remember { mutableStateOf(false) }
    var tgSearchLoading by remember { mutableStateOf(false) }
    var organizing by remember { mutableStateOf<FavoriteSticker?>(null) }
    var renamingCol by remember { mutableStateOf<StickerCollection?>(null) }
    var recentEmoji by remember {
        mutableStateOf(prefs.getString(RECENT_EMOJI_KEY, "").orEmpty().split(" ").filter { it.isNotEmpty() })
    }

    val emojiListState = rememberLazyListState()
    val stickerGridState = rememberLazyGridState()

    val vault = (filter.vaultId ?: model.quickNotesVault?.id)?.let { model.vault(it) }
    val isTelegramSpace = vault?.chat?.telegram != null
    val allowTelegramScope = isTelegramSpace || model.tgStickersEverywhere
    val tgConnected = TelegramLiveService.currentUser != null
    val canLoadLiveTelegram = allowTelegramScope && tgConnected
    val tgPacks = TelegramLiveService.stickerPacks
    val tgFaved = TelegramLiveService.favedStickers
    val tgLoading = TelegramLiveService.loadingStickerPacks
    val tgError = TelegramLiveService.stickerPacksError
    // Show disk-cached Telegram packs & faves immediately even before MTProto finishes reconnecting.
    val showTelegramStickers = allowTelegramScope && (tgConnected || tgPacks.isNotEmpty() || tgFaved.isNotEmpty())

    val telegramVaultIds = remember(model.vaults) {
        model.vaults.filter { it.chat?.telegram != null }.map { it.id }.toSet()
    }
    val favs = remember(model.favoriteStickers, allowTelegramScope) {
        Stickers.visibleSavedStickers(model.favoriteStickers, allowTelegramScope)
    }
    val collections = remember(model.stickerCollections, allowTelegramScope) {
        Stickers.visibleStickerCollections(model.stickerCollections, allowTelegramScope)
    }
    val recents = remember(model.cardsVersion, model.lockedVaults, model.accountId, allowTelegramScope, telegramVaultIds) {
        Stickers.recentStickers(
            cards = model.index.live,
            accountId = model.accountId,
            lockedVaults = model.lockedVaults,
            excludedVaults = if (allowTelegramScope) emptySet() else telegramVaultIds,
            allowTelegram = allowTelegramScope,
        )
    }
    val labels = model.stickerLabels

    // Telegram faved stickers merged into the Favorites tab, deduplicated against app-starred favorites.
    val extraTgFaved = remember(showTelegramStickers, tgFaved, favs) {
        if (!showTelegramStickers) emptyList()
        else tgFaved.filter { doc ->
            val key = "tg:${doc.id}"
            favs.none { Stickers.matchesId(it, key, key) }
        }
    }

    fun selectTrayTab(next: TrayTab) {
        trayTab = next
        val key = when (next) {
            TrayTab.Emoji -> "emoji"
            TrayTab.Gifs -> "gifs"
            TrayTab.Stickers -> "stickers"
        }
        prefs.edit().putString(PICKER_MODE_KEY, key).apply()
    }

    fun selectStickerTab(next: StickerTab) {
        pickedTabManually = true
        stickerQuery = ""
        stickerSearchOpen = false
        if (next is StickerTab.TgPack) TelegramLiveService.stickerPackErrors.remove(next.id)
        stickerTab = next
    }

    LaunchedEffect(model.accountId, allowTelegramScope) {
        if (allowTelegramScope) TelegramLiveService.hydrateStickerCatalog(model)
    }
    LaunchedEffect(trayTab, canLoadLiveTelegram) {
        if (trayTab == TrayTab.Stickers && canLoadLiveTelegram) {
            TelegramLiveService.loadStickerPacks(model)
        }
    }
    // Always reset sticker scroll position to top when switching tabs or changing search/mood query.
    LaunchedEffect(stickerTab, stickerQuery, trayTab) {
        if (trayTab == TrayTab.Stickers) stickerGridState.scrollToItem(0)
    }
    // Jump to first Telegram pack automatically if Favorites & Recent are empty (just like Web).
    LaunchedEffect(pickedTabManually, favs.size, extraTgFaved.size, recents.size, showTelegramStickers, tgLoading, tgPacks) {
        if (pickedTabManually || favs.isNotEmpty() || extraTgFaved.isNotEmpty() || recents.isNotEmpty()) return@LaunchedEffect
        if (showTelegramStickers && !tgLoading && tgPacks.isNotEmpty() && stickerTab == StickerTab.Favorites) {
            stickerTab = StickerTab.TgPack(tgPacks.first().id)
        }
    }
    LaunchedEffect(stickerTab, showTelegramStickers, canLoadLiveTelegram, tgPacks, tgLoading) {
        if (!showTelegramStickers) {
            if (stickerTab is StickerTab.TgPack) stickerTab = StickerTab.Favorites
            return@LaunchedEffect
        }
        val packId = (stickerTab as? StickerTab.TgPack)?.id ?: return@LaunchedEffect
        val pack = tgPacks.firstOrNull { it.id == packId }
        if (pack == null) {
            if (!tgLoading && TelegramLiveService.stickerPacksLoaded) stickerTab = StickerTab.Favorites
            return@LaunchedEffect
        }
        if (canLoadLiveTelegram) TelegramLiveService.loadStickerPack(model, pack)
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
    // Quietly back up any legacy unbacked Telegram favorites/collections to Google Drive once per session when connected.
    val attemptedBackups = remember(model.accountId) { HashSet<String>() }
    LaunchedEffect(trayTab, canLoadLiveTelegram, favs, collections, tgFaved, TelegramLiveService.stickerPackDocsVersion) {
        if (trayTab != TrayTab.Stickers || !canLoadLiveTelegram) return@LaunchedEffect
        fun queueIfUnbacked(s: FavoriteSticker) {
            if (Stickers.isDriveBacked(s)) return
            val key = s.sourceId ?: s.id
            val doc = TelegramLiveService.findStickerDoc(s) ?: return
            if (!attemptedBackups.add(key)) return
            model.backupTelegramStickerToDrive(doc)
        }
        for (s in favs) queueIfUnbacked(s)
        for (c in collections) for (s in c.stickers) queueIfUnbacked(s)
    }

    // When searching with Telegram packs available, lazily load unloaded packs in small batches so search covers EVERY pack.
    val trimmedStickerQuery = stickerQuery.trim()
    LaunchedEffect(trimmedStickerQuery, canLoadLiveTelegram, tgPacks) {
        if (trimmedStickerQuery.isEmpty() || !canLoadLiveTelegram || tgPacks.isEmpty()) {
            tgSearchLoading = false
            return@LaunchedEffect
        }
        val missing = tgPacks.filter { !TelegramLiveService.stickerPackDocs.containsKey(it.id) }
        if (missing.isEmpty()) {
            tgSearchLoading = false
            return@LaunchedEffect
        }
        tgSearchLoading = true
        try {
            for (batch in missing.chunked(3)) {
                coroutineScope {
                    batch.map { pack -> async { TelegramLiveService.loadStickerPack(model, pack) } }.awaitAll()
                }
            }
        } finally {
            tgSearchLoading = false
        }
    }

    Column(
        Modifier
            .fillMaxWidth()
            .height(340.dp)
            .clip(RoundedCornerShape(16.dp))
            .background(Theme.raised)
            .border(1.dp, Theme.line, RoundedCornerShape(16.dp)),
    ) {
        if (trayTab == TrayTab.Gifs) {
            GifPickerPane(
                onPickGif = onPickGif,
                modifier = Modifier.weight(1f).fillMaxWidth(),
            )
        } else if (trayTab == TrayTab.Emoji) {
            val groups = remember(recentEmoji) {
                (if (recentEmoji.isNotEmpty()) listOf("Recent" to recentEmoji) else emptyList()) +
                    EmojiData.groups.map { g -> g.name to g.emoji.map { it.char }.distinct() }
            }
            fun pickEmoji(em: String) {
                val next = (listOf(em) + recentEmoji.filter { it != em }).take(MAX_RECENT_EMOJI)
                recentEmoji = next
                prefs.edit().putString(RECENT_EMOJI_KEY, next.joinToString(" ")).apply()
                onPickEmoji(em)
            }
            // Top bar: icon-only emoji categories + Search magnifying glass (or Search pill when open).
            Row(
                Modifier
                    .fillMaxWidth()
                    .height(46.dp)
                    .padding(horizontal = 8.dp, vertical = 6.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(4.dp),
            ) {
                if (emojiSearchOpen) {
                    PickerSearchPill(
                        value = emojiQuery,
                        placeholder = "Search emoji…",
                        onValueChange = { emojiQuery = it },
                        onClose = {
                            emojiQuery = ""
                            emojiSearchOpen = false
                        },
                    )
                } else {
                    Row(
                        Modifier.weight(1f).horizontalScroll(rememberScrollState()),
                        horizontalArrangement = Arrangement.spacedBy(2.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        groups.forEachIndexed { idx, (name, list) ->
                            val active = activeEmojiGroup == idx
                            Box(
                                Modifier
                                    .size(34.dp)
                                    .clip(RoundedCornerShape(10.dp))
                                    .background(if (active) Theme.accentSoft else Color.Transparent)
                                    .clickable {
                                        activeEmojiGroup = idx
                                        uiScope.launch { emojiListState.animateScrollToItem(idx * 2) }
                                    },
                                contentAlignment = Alignment.Center,
                            ) {
                                if (name == "Recent") {
                                    Icon(Icons.Outlined.Schedule, "Recent emoji", Modifier.size(18.dp), tint = if (active) Theme.accent else Theme.muted)
                                } else {
                                    Text(EMOJI_GROUP_ICONS[name] ?: list.firstOrNull() ?: "😀", fontSize = 17.sp)
                                }
                            }
                        }
                    }
                    IconButton(onClick = { emojiSearchOpen = true }, Modifier.size(34.dp)) {
                        Icon(Icons.Outlined.Search, "Search emoji", Modifier.size(18.dp), tint = Theme.muted)
                    }
                    IconButton(onClick = onClose, Modifier.size(30.dp)) {
                        Icon(Icons.Outlined.Close, "Close picker", Modifier.size(16.dp), tint = Theme.muted)
                    }
                }
            }
            HorizontalDivider(color = Theme.line)

            val q = emojiQuery.trim()
            LazyColumn(
                state = emojiListState,
                modifier = Modifier.weight(1f).padding(horizontal = 8.dp, vertical = 4.dp),
            ) {
                if (q.isNotEmpty()) {
                    val found = EmojiData.search(q)
                    if (found.isEmpty()) {
                        item {
                            Box(Modifier.fillMaxWidth().padding(vertical = 36.dp), contentAlignment = Alignment.Center) {
                                Text("No emoji match “$q”.", color = Theme.muted, fontSize = 13.sp)
                            }
                        }
                    } else {
                        item { EmojiGrid(found, ::pickEmoji) }
                    }
                } else {
                    for ((name, list) in groups) {
                        item(key = "hdr:$name") {
                            Text(
                                name,
                                color = Theme.muted,
                                fontSize = 11.5.sp,
                                fontWeight = FontWeight.SemiBold,
                                modifier = Modifier.padding(top = 6.dp, bottom = 3.dp, start = 4.dp),
                            )
                        }
                        item(key = "grid:$name") { EmojiGrid(list, ::pickEmoji) }
                    }
                }
            }
        } else {
            // Top bar: icon-only sticker tabs (Favorites, Recent, Collections, Telegram packs) + Search icon (or Search pill).
            Row(
                Modifier
                    .fillMaxWidth()
                    .height(46.dp)
                    .padding(horizontal = 8.dp, vertical = 6.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(4.dp),
            ) {
                if (stickerSearchOpen) {
                    PickerSearchPill(
                        value = stickerQuery,
                        placeholder = "Search stickers…",
                        onValueChange = { stickerQuery = it },
                        onClose = {
                            stickerQuery = ""
                            stickerSearchOpen = false
                        },
                    )
                } else {
                    LazyRow(
                        Modifier.weight(1f),
                        horizontalArrangement = Arrangement.spacedBy(3.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        item(key = "tab:fav") {
                            val favActive = stickerTab == StickerTab.Favorites && trimmedStickerQuery.isEmpty()
                            Box(
                                Modifier
                                    .size(34.dp)
                                    .clip(RoundedCornerShape(10.dp))
                                    .background(if (favActive) Theme.accentSoft else Color.Transparent)
                                    .clickable { selectStickerTab(StickerTab.Favorites) },
                                contentAlignment = Alignment.Center,
                            ) {
                                Icon(Icons.Outlined.Star, "Favorites", Modifier.size(18.dp), tint = if (favActive) Theme.accent else Theme.muted)
                            }
                        }
                        item(key = "tab:recent") {
                            val recentActive = stickerTab == StickerTab.Recent && trimmedStickerQuery.isEmpty()
                            Box(
                                Modifier
                                    .size(34.dp)
                                    .clip(RoundedCornerShape(10.dp))
                                    .background(if (recentActive) Theme.accentSoft else Color.Transparent)
                                    .clickable { selectStickerTab(StickerTab.Recent) },
                                contentAlignment = Alignment.Center,
                            ) {
                                Icon(Icons.Outlined.Schedule, "Recent", Modifier.size(18.dp), tint = if (recentActive) Theme.accent else Theme.muted)
                            }
                        }
                        lazyItems(collections, key = { "tab:col:${it.id}" }) { col ->
                            CollectionIconTab(
                                collection = col,
                                active = stickerTab == StickerTab.Collection(col.id) && trimmedStickerQuery.isEmpty(),
                                allowTelegramFallback = showTelegramStickers,
                                onClick = { selectStickerTab(StickerTab.Collection(col.id)) },
                            )
                        }
                        if (showTelegramStickers) {
                            if (tgLoading && tgPacks.isEmpty()) {
                                item(key = "tab:tg-loading") {
                                    Box(Modifier.size(30.dp), contentAlignment = Alignment.Center) {
                                        CircularProgressIndicator(Modifier.size(15.dp), strokeWidth = 2.dp)
                                    }
                                }
                            }
                            lazyItems(tgPacks, key = { "tab:tgp:${it.id}" }) { pack ->
                                TelegramPackIconTab(
                                    pack = pack,
                                    active = stickerTab == StickerTab.TgPack(pack.id) && trimmedStickerQuery.isEmpty(),
                                    onClick = { selectStickerTab(StickerTab.TgPack(pack.id)) },
                                )
                            }
                        }
                    }
                    IconButton(onClick = { stickerSearchOpen = true }, Modifier.size(34.dp)) {
                        Icon(Icons.Outlined.Search, "Search stickers", Modifier.size(18.dp), tint = Theme.muted)
                    }
                    IconButton(onClick = onClose, Modifier.size(30.dp)) {
                        Icon(Icons.Outlined.Close, "Close picker", Modifier.size(16.dp), tint = Theme.muted)
                    }
                }
            }
            HorizontalDivider(color = Theme.line)

            // Quick mood emoji chips row (shown only while Search is open, matching Web).
            if (stickerSearchOpen) {
                Row(
                    Modifier
                        .fillMaxWidth()
                        .background(Theme.sunken.copy(alpha = 0.45f))
                        .horizontalScroll(rememberScrollState())
                        .padding(horizontal = 8.dp, vertical = 4.dp),
                    horizontalArrangement = Arrangement.spacedBy(2.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    for (em in QUICK_MOOD_EMOJIS) {
                        val active = trimmedStickerQuery == em
                        Box(
                            Modifier
                                .size(30.dp)
                                .clip(RoundedCornerShape(8.dp))
                                .background(if (active) Theme.accentSoft else Color.Transparent)
                                .border(1.dp, if (active) Theme.accent else Color.Transparent, RoundedCornerShape(8.dp))
                                .clickable { stickerQuery = if (active) "" else em },
                            contentAlignment = Alignment.Center,
                        ) { Text(em, fontSize = 16.sp) }
                    }
                }
                HorizontalDivider(color = Theme.line)
            }

            val activeCol = (stickerTab as? StickerTab.Collection)
                ?.takeIf { trimmedStickerQuery.isEmpty() }
                ?.let { tab -> collections.firstOrNull { it.id == tab.id } }

            val matchingEmojis = remember(trimmedStickerQuery) {
                if (trimmedStickerQuery.isEmpty()) emptyList() else EmojiData.search(trimmedStickerQuery)
            }
            val shownList: List<FavoriteSticker> = remember(trimmedStickerQuery, matchingEmojis, stickerTab, favs, recents, collections, labels) {
                if (trimmedStickerQuery.isNotEmpty()) {
                    val all = LinkedHashMap<String, Pair<FavoriteSticker, String>>()
                    for (s in favs) all.putIfAbsent(s.id, s to "")
                    for (c in collections) {
                        for (s in c.stickers) {
                            val prev = all[s.id]
                            all[s.id] = s to ((prev?.second ?: "") + " " + c.name)
                        }
                    }
                    for (s in recents) {
                        if (all.values.none { (existing, _) -> Stickers.matchesId(existing, s.id, s.sourceId) }) {
                            all[s.id] = s to ""
                        }
                    }
                    all.values.filter { (s, extra) ->
                        Stickers.matchesQuery(s, trimmedStickerQuery, s.sourceId?.let { labels[it] } ?: labels[s.id], extra, matchingEmojis)
                    }.map { it.first }
                } else when (stickerTab) {
                    StickerTab.Recent -> recents
                    is StickerTab.Collection -> activeCol?.stickers.orEmpty()
                    StickerTab.Favorites -> favs
                    is StickerTab.TgPack -> emptyList()
                }
            }
            val tgSearchHits: List<TelegramMtProtoClient.TelegramStickerDoc> = remember(
                trimmedStickerQuery, matchingEmojis, showTelegramStickers, tgFaved, tgPacks, TelegramLiveService.stickerPackDocsVersion, labels, shownList,
            ) {
                if (trimmedStickerQuery.isEmpty() || !showTelegramStickers) return@remember emptyList()
                val seen = HashSet<Long>()
                for (s in shownList) {
                    s.id.takeIf { it.startsWith("tg:") }?.removePrefix("tg:")?.toLongOrNull()?.let { seen.add(it) }
                    s.sourceId?.takeIf { it.startsWith("tg:") }?.removePrefix("tg:")?.toLongOrNull()?.let { seen.add(it) }
                }
                val out = mutableListOf<TelegramMtProtoClient.TelegramStickerDoc>()
                for (doc in tgFaved) {
                    if (doc.id !in seen && Stickers.matchesQuery(tgFavoriteOf(doc), trimmedStickerQuery, labels["tg:${doc.id}"], "Favorites Telegram", matchingEmojis)) {
                        seen.add(doc.id)
                        out.add(doc)
                    }
                }
                for (pack in tgPacks) {
                    for (doc in TelegramLiveService.stickerPackDocs[pack.id].orEmpty()) {
                        if (doc.id !in seen && Stickers.matchesQuery(tgFavoriteOf(doc), trimmedStickerQuery, labels["tg:${doc.id}"], pack.title, matchingEmojis)) {
                            seen.add(doc.id)
                            out.add(doc)
                        }
                    }
                }
                out
            }

            // Body area
            Column(Modifier.weight(1f).fillMaxWidth().padding(horizontal = 8.dp, vertical = 6.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                if (activeCol != null) {
                    val colIdx = model.stickerCollections.indexOfFirst { it.id == activeCol.id }
                    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                        Text(activeCol.name, Modifier.weight(1f), fontSize = 12.sp, fontWeight = FontWeight.SemiBold, color = Theme.muted, maxLines = 1, overflow = TextOverflow.Ellipsis)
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

                if (trimmedStickerQuery.isEmpty() && stickerTab is StickerTab.TgPack) {
                    val packId = (stickerTab as StickerTab.TgPack).id
                    val pack = tgPacks.firstOrNull { it.id == packId }
                    val docs = TelegramLiveService.stickerPackDocs[packId]
                    val packLoading = TelegramLiveService.loadingStickerPackIds[packId] == true
                    val packErr = TelegramLiveService.stickerPackErrors[packId]
                    when {
                        packErr != null && docs == null && !packLoading -> Box(Modifier.weight(1f).fillMaxWidth(), contentAlignment = Alignment.Center) {
                            Column(horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(6.dp)) {
                                Text("Couldn’t load this Telegram sticker pack.", fontSize = 12.5.sp, color = Theme.muted, textAlign = TextAlign.Center)
                                pack?.let { p ->
                                    OutlinedButton(onClick = { model.scope.launch { TelegramLiveService.loadStickerPack(model, p, force = true) } }) {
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
                            state = stickerGridState,
                            columns = GridCells.Fixed(4),
                            modifier = Modifier.weight(1f),
                            horizontalArrangement = Arrangement.spacedBy(6.dp),
                            verticalArrangement = Arrangement.spacedBy(6.dp),
                        ) {
                            if (pack != null) {
                                item(span = { GridItemSpan(4) }, key = "tgp-hdr:$packId") {
                                    Text(pack.title, fontSize = 12.sp, fontWeight = FontWeight.SemiBold, color = Theme.muted, modifier = Modifier.padding(bottom = 2.dp))
                                }
                            }
                            items(docs, key = { "tgp:$packId:${it.id}" }) { doc ->
                                TelegramStickerThumbTile(
                                    doc = doc,
                                    label = labels["tg:${doc.id}"],
                                    onClick = { onPickTelegramSticker(doc) },
                                    onLongClick = { organizing = tgFavoriteOf(doc) },
                                )
                            }
                            if (!model.tgStickersEverywhere) {
                                item(span = { GridItemSpan(4) }, key = "tgp-note:$packId") {
                                    Text(
                                        "Telegram packs stay in linked Telegram chats.",
                                        fontSize = 11.sp,
                                        color = Theme.muted,
                                        textAlign = TextAlign.Center,
                                        modifier = Modifier.fillMaxWidth().padding(top = 4.dp),
                                    )
                                }
                            }
                        }
                    }
                } else {
                    val isFavTab = trimmedStickerQuery.isEmpty() && stickerTab == StickerTab.Favorites
                    val mergedTgFaved = if (isFavTab) extraTgFaved else emptyList()
                    if (shownList.isEmpty() && mergedTgFaved.isEmpty() && tgSearchHits.isEmpty()) {
                        Box(Modifier.weight(1f).fillMaxWidth(), contentAlignment = Alignment.Center) {
                            Text(
                                when {
                                    trimmedStickerQuery.isNotEmpty() -> if (tgSearchLoading) "Searching Telegram packs…" else "No stickers match “$trimmedStickerQuery”."
                                    stickerTab == StickerTab.Recent -> "Stickers you send appear here."
                                    activeCol != null -> "No stickers in “${activeCol.name}” yet. Long-press any sticker to add it."
                                    canLoadLiveTelegram && tgLoading -> "Loading favorite stickers…"
                                    else -> "No favorite stickers yet. Star any sticker to pin it here, or create one in Settings → Stickers."
                                },
                                fontSize = 12.5.sp,
                                color = Theme.muted,
                                textAlign = TextAlign.Center,
                                modifier = Modifier.padding(horizontal = 16.dp),
                            )
                        }
                    } else {
                        LazyVerticalGrid(
                            state = stickerGridState,
                            columns = GridCells.Fixed(4),
                            modifier = Modifier.weight(1f),
                            horizontalArrangement = Arrangement.spacedBy(6.dp),
                            verticalArrangement = Arrangement.spacedBy(6.dp),
                        ) {
                            items(shownList, key = { it.id }) { st ->
                                StickerThumbTile(
                                    sticker = st,
                                    label = st.sourceId?.let { labels[it] } ?: labels[st.id],
                                    allowTelegramFallback = showTelegramStickers,
                                    onClick = { onPickSticker(st) },
                                    onLongClick = { organizing = st },
                                )
                            }
                            items(mergedTgFaved, key = { "tgfav:${it.id}" }) { doc ->
                                TelegramStickerThumbTile(
                                    doc = doc,
                                    label = labels["tg:${doc.id}"],
                                    onClick = { onPickTelegramSticker(doc) },
                                    onLongClick = { organizing = tgFavoriteOf(doc) },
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
                            if (trimmedStickerQuery.isNotEmpty() && tgSearchLoading) {
                                item(span = { GridItemSpan(4) }, key = "tg-searching") {
                                    Text(
                                        "Searching remaining Telegram packs…",
                                        fontSize = 11.5.sp,
                                        color = Theme.muted,
                                        textAlign = TextAlign.Center,
                                        modifier = Modifier.fillMaxWidth().padding(vertical = 4.dp),
                                    )
                                }
                            }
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
                }
            }
        }

        // Bottom segmented Emoji | Stickers switcher (matching Web's bottom mode bar).
        HorizontalDivider(color = Theme.line)
        Row(
            Modifier
                .fillMaxWidth()
                .background(Theme.sunken.copy(alpha = 0.7f))
                .padding(horizontal = 8.dp, vertical = 5.dp),
            horizontalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            for (tab in TrayTab.entries) {
                val active = trayTab == tab
                Row(
                    Modifier
                        .weight(1f)
                        .clip(RoundedCornerShape(8.dp))
                        .background(if (active) Theme.raised else Color.Transparent)
                        .clickable { selectTrayTab(tab) }
                        .padding(vertical = 5.dp),
                    horizontalArrangement = Arrangement.Center,
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Icon(
                        when (tab) {
                            TrayTab.Emoji -> Icons.Outlined.SentimentSatisfied
                            TrayTab.Gifs -> Icons.Outlined.Gif
                            TrayTab.Stickers -> Icons.Outlined.Style
                        },
                        null,
                        Modifier.size(15.dp),
                        tint = if (active) Theme.accent else Theme.muted,
                    )
                    Spacer(Modifier.size(6.dp))
                    Text(
                        tab.title,
                        fontSize = 13.sp,
                        fontWeight = FontWeight.Medium,
                        color = if (active) Theme.accent else Theme.muted,
                    )
                }
            }
        }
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

/**
 * Clean Organize sticker sheet/dialog matching Web's zero-exposed-input design:
 * menu rows for Favorites, Label (reveals input on tap), Collections, and New collection… (reveals input on tap).
 */
@Composable
fun OrganizeStickerDialog(sticker: FavoriteSticker, onDismiss: () -> Unit) {
    val model = LocalModel.current
    val isFav = Stickers.isFavorite(model.favoriteStickers, sticker.id, sticker.sourceId)
    val labelKey = sticker.sourceId?.takeIf { it.isNotBlank() } ?: sticker.id
    val currentLabel = model.stickerLabels[labelKey] ?: model.stickerLabels[sticker.id] ?: ""
    var labelEditing by remember(labelKey) { mutableStateOf(false) }
    var labelDraft by remember(labelKey) { mutableStateOf(currentLabel) }
    var newColOpen by remember(labelKey) { mutableStateOf(false) }
    var newColName by remember(labelKey) { mutableStateOf("") }

    fun persistLabel(raw: String) {
        var next = Stickers.withLabel(model.stickerLabels, labelKey, raw)
        if (sticker.id != labelKey && next.containsKey(sticker.id)) {
            next = Stickers.withLabel(next, sticker.id, "")
        }
        model.saveStickerLabels(next)
    }

    AlertDialog(
        onDismissRequest = onDismiss,
        title = {
            Text(
                listOfNotNull(sticker.emoji?.takeIf { it.isNotBlank() }, "Organize sticker").joinToString(" "),
                fontSize = 17.sp,
                fontWeight = FontWeight.SemiBold,
            )
        },
        text = {
            Column(Modifier.verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                // Favorites toggle row
                Row(
                    Modifier
                        .fillMaxWidth()
                        .clip(RoundedCornerShape(9.dp))
                        .clickable {
                            val (next, added) = Stickers.toggleFavorite(model.favoriteStickers, sticker)
                            model.saveFavoriteStickers(next)
                            if (added && !Stickers.isDriveBacked(sticker)) {
                                TelegramLiveService.findStickerDoc(sticker)?.let { model.backupTelegramStickerToDrive(it) }
                            }
                            model.say(if (added) "Added to favorite stickers" else "Removed from favorite stickers")
                        }
                        .padding(horizontal = 10.dp, vertical = 10.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    Icon(if (isFav) Icons.Outlined.Star else Icons.Outlined.StarBorder, null, Modifier.size(18.dp), tint = if (isFav) Theme.accent else Theme.muted)
                    Text("Favorites", Modifier.weight(1f), fontSize = 14.sp, fontWeight = if (isFav) FontWeight.Medium else FontWeight.Normal, color = if (isFav) Theme.accent else Theme.text)
                    if (isFav) Icon(Icons.Outlined.Check, null, Modifier.size(16.dp), tint = Theme.accent)
                }

                // Custom search label row (input revealed only when tapped)
                if (labelEditing) {
                    Column(Modifier.fillMaxWidth().padding(horizontal = 4.dp, vertical = 4.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                        OutlinedTextField(
                            value = labelDraft,
                            onValueChange = { labelDraft = it.take(Stickers.MAX_LABEL_LENGTH) },
                            placeholder = { Text("Custom search label…") },
                            singleLine = true,
                            modifier = Modifier.fillMaxWidth(),
                        )
                        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End, verticalAlignment = Alignment.CenterVertically) {
                            if (currentLabel.isNotEmpty()) {
                                TextButton(onClick = {
                                    persistLabel("")
                                    labelDraft = ""
                                    labelEditing = false
                                }) { Text("Clear") }
                            }
                            TextButton(onClick = { labelEditing = false }) { Text("Cancel") }
                            TextButton(onClick = {
                                persistLabel(labelDraft)
                                labelEditing = false
                                model.say("Label saved")
                            }) { Text("Save") }
                        }
                    }
                } else {
                    Row(
                        Modifier
                            .fillMaxWidth()
                            .clip(RoundedCornerShape(9.dp))
                            .clickable {
                                labelDraft = currentLabel
                                labelEditing = true
                            }
                            .padding(horizontal = 10.dp, vertical = 10.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        Icon(Icons.AutoMirrored.Outlined.Label, null, Modifier.size(18.dp), tint = Theme.muted)
                        Text(if (currentLabel.isNotEmpty()) "Label" else "Add label…", Modifier.weight(1f), fontSize = 14.sp, color = Theme.text)
                        if (currentLabel.isNotEmpty()) {
                            Text(currentLabel, fontSize = 12.5.sp, color = Theme.muted, maxLines = 1, overflow = TextOverflow.Ellipsis)
                        }
                    }
                }

                HorizontalDivider(color = Theme.line, modifier = Modifier.padding(vertical = 4.dp))

                for (col in model.stickerCollections) {
                    val inside = col.stickers.any { Stickers.matchesId(it, sticker.id, sticker.sourceId) }
                    Row(
                        Modifier
                            .fillMaxWidth()
                            .clip(RoundedCornerShape(9.dp))
                            .clickable {
                                val (next, added) = Stickers.toggleInCollection(model.stickerCollections, col.id, sticker)
                                model.saveStickerCollections(next)
                                if (added && !Stickers.isDriveBacked(sticker)) {
                                    TelegramLiveService.findStickerDoc(sticker)?.let { model.backupTelegramStickerToDrive(it) }
                                }
                                model.say(if (added) "Added to ${col.name}" else "Removed from ${col.name}")
                            }
                            .padding(horizontal = 10.dp, vertical = 10.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        Icon(Icons.Outlined.Folder, null, Modifier.size(18.dp), tint = if (inside) Theme.accent else Theme.muted)
                        Text(col.name, Modifier.weight(1f), fontSize = 14.sp, fontWeight = if (inside) FontWeight.Medium else FontWeight.Normal, color = if (inside) Theme.accent else Theme.text)
                        if (inside) Icon(Icons.Outlined.Check, null, Modifier.size(16.dp), tint = Theme.accent)
                    }
                }

                // New collection row (input revealed only when tapped)
                if (newColOpen) {
                    Column(Modifier.fillMaxWidth().padding(horizontal = 4.dp, vertical = 4.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                        OutlinedTextField(
                            value = newColName,
                            onValueChange = { newColName = it.take(Stickers.MAX_COLLECTION_NAME) },
                            placeholder = { Text("Collection name…") },
                            singleLine = true,
                            modifier = Modifier.fillMaxWidth(),
                        )
                        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
                            TextButton(onClick = { newColOpen = false; newColName = "" }) { Text("Cancel") }
                            TextButton(
                                enabled = newColName.trim().isNotEmpty(),
                                onClick = {
                                    val (next, created) = Stickers.createCollection(model.stickerCollections, newColName, sticker)
                                    if (created != null) {
                                        model.saveStickerCollections(next)
                                        if (!Stickers.isDriveBacked(sticker)) {
                                            TelegramLiveService.findStickerDoc(sticker)?.let { model.backupTelegramStickerToDrive(it) }
                                        }
                                        newColName = ""
                                        newColOpen = false
                                        model.say("Created “${created.name}”")
                                    }
                                },
                            ) { Text("Add") }
                        }
                    }
                } else {
                    Row(
                        Modifier
                            .fillMaxWidth()
                            .clip(RoundedCornerShape(9.dp))
                            .clickable {
                                newColName = ""
                                newColOpen = true
                            }
                            .padding(horizontal = 10.dp, vertical = 10.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        Icon(Icons.Outlined.Add, null, Modifier.size(18.dp), tint = Theme.accent)
                        Text("New collection…", Modifier.weight(1f), fontSize = 14.sp, color = Theme.accent)
                    }
                }

                // Reorder position row when in Favorites with 2+ stickers
                val favIdx = model.favoriteStickers.indexOfFirst { Stickers.matchesId(it, sticker.id, sticker.sourceId) }
                if (favIdx >= 0 && model.favoriteStickers.size >= 2) {
                    HorizontalDivider(color = Theme.line, modifier = Modifier.padding(vertical = 4.dp))
                    Row(
                        Modifier.fillMaxWidth().padding(horizontal = 10.dp, vertical = 2.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Text("Position", Modifier.weight(1f), fontSize = 12.5.sp, color = Theme.muted)
                        IconButton(
                            enabled = favIdx > 0,
                            onClick = { model.saveFavoriteStickers(Stickers.moveByDelta(model.favoriteStickers, favIdx, -1)) },
                            modifier = Modifier.size(30.dp),
                        ) { Icon(Icons.Outlined.ChevronLeft, "Move earlier", Modifier.size(16.dp)) }
                        IconButton(
                            enabled = favIdx < model.favoriteStickers.lastIndex,
                            onClick = { model.saveFavoriteStickers(Stickers.moveByDelta(model.favoriteStickers, favIdx, 1)) },
                            modifier = Modifier.size(30.dp),
                        ) { Icon(Icons.Outlined.ChevronRight, "Move later", Modifier.size(16.dp)) }
                    }
                }
            }
        },
        confirmButton = {
            TextButton(onClick = {
                if (labelEditing) persistLabel(labelDraft)
                onDismiss()
            }) { Text("Done") }
        },
    )
}

/** Settings → Stickers screen: Telegram stickers scope toggle, Photo-to-Sticker maker, and favorite stickers grid. */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun SettingsStickersPage(back: () -> Unit) {
    val model = LocalModel.current
    var making by remember { mutableStateOf(false) }
    val localFavorites = remember(model.favoriteStickers) { model.favoriteStickers.filter { Stickers.isDriveBacked(it) } }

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
                                StickerThumbTile(s, s.sourceId?.let { model.stickerLabels[it] } ?: model.stickerLabels[s.id], onClick = {})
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
    val targetVault = model.quickNotesVault?.takeIf { it.isWritableTarget(model.lockedVaults) }?.id
        ?: model.vaults.firstOrNull { it.isWritableTarget(model.lockedVaults) }?.id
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
