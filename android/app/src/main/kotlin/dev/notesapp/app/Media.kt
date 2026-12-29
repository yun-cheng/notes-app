package dev.notesapp.app

import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.material.icons.automirrored.outlined.OpenInNew
import androidx.compose.material.icons.outlined.CloudUpload
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.Stable
import androidx.compose.runtime.key
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.graphics.asAndroidBitmap
import androidx.compose.ui.zIndex
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import dev.notesapp.core.DateKey
import androidx.compose.material.icons.automirrored.outlined.KeyboardArrowRight
import androidx.compose.material.icons.automirrored.outlined.KeyboardArrowLeft
import androidx.compose.material.icons.outlined.Close
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.PaddingValues
import android.widget.MediaController
import android.widget.VideoView
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.gestures.detectDragGestures
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.gestures.rememberTransformableState
import androidx.compose.foundation.gestures.transformable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.pager.HorizontalPager
import androidx.compose.foundation.pager.rememberPagerState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.ArrowDownward
import androidx.compose.material.icons.outlined.ArrowUpward
import androidx.compose.material.icons.outlined.CameraAlt
import androidx.compose.material.icons.outlined.Cancel
import androidx.compose.material.icons.outlined.Delete
import androidx.compose.material.icons.outlined.Description
import androidx.compose.material.icons.outlined.Flip
import androidx.compose.material.icons.outlined.GraphicEq
import androidx.compose.material.icons.outlined.Info
import androidx.compose.material.icons.outlined.Layers
import androidx.compose.material.icons.outlined.Lock
import androidx.compose.material.icons.outlined.Map
import androidx.compose.material.icons.outlined.Movie
import androidx.compose.material.icons.outlined.Photo
import androidx.compose.material.icons.outlined.PhotoLibrary
import androidx.compose.material.icons.outlined.PictureAsPdf
import androidx.compose.material.icons.outlined.Place
import androidx.compose.material.icons.outlined.PlayCircle
import androidx.compose.material.icons.automirrored.outlined.RotateLeft
import androidx.compose.material.icons.automirrored.outlined.RotateRight
import androidx.compose.material.icons.outlined.Star
import androidx.compose.material.icons.outlined.StarBorder
import androidx.compose.material.icons.outlined.TableChart
import androidx.compose.material.icons.outlined.Tune
import androidx.compose.material.icons.outlined.FolderZip
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Slider
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.layout.layout
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.material.icons.outlined.Share
import androidx.compose.material.icons.outlined.Download
import androidx.compose.material.icons.outlined.Videocam
import androidx.compose.material.icons.outlined.PlayArrow
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.viewinterop.AndroidView
import dev.notesapp.core.Card
import dev.notesapp.core.CropHandle
import dev.notesapp.core.Doc
import dev.notesapp.core.PhotoCrop
import dev.notesapp.core.PhotoEdit
import dev.notesapp.core.PhotoFacts
import dev.notesapp.core.PhotoInfo
import dev.notesapp.core.PhotoMeta
import dev.notesapp.core.RawPreview
import dev.notesapp.core.ShortMediaLink
import dev.notesapp.core.StoredAttachment
import dev.notesapp.core.get
import dev.notesapp.core.str
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonElement
import java.io.File
import java.text.DateFormat
import kotlin.math.round
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties

/** A photo, or a video's still, as a square thumbnail. */
@Composable
private fun PhotoThumb(media: Doc.Media, vaultId: String, size: Dp, modifier: Modifier = Modifier, proxy: Boolean = false) {
    val model = LocalModel.current
    val id = when (media) { is Doc.Media.Photo -> media.id; is Doc.Media.Video -> media.file.poster ?: Doc.posterId(media.file.id) }
    val px = with(androidx.compose.ui.platform.LocalDensity.current) { size.roundToPx() * 2 }
    val image by produceState<Bitmap?>(null, id) { value = viewerBitmap(id, model, maxOf(256, px), proxy) }
    Box(modifier.size(size).clip(RoundedCornerShape(6.dp)).background(Theme.sunken), contentAlignment = Alignment.Center) {
        val b = image
        if (b != null) Image(b.asImageBitmap(), null, Modifier.fillMaxSize(), contentScale = ContentScale.Crop)
        else Icon(if (model.vault(vaultId)?.isEncrypted == true) Icons.Outlined.Lock else Icons.Outlined.Photo, null, tint = Theme.muted)
        if (media is Doc.Media.Video) {
            val compactThumb = size <= 56.dp
            if (compactThumb) {
                Icon(Icons.Outlined.PlayCircle, "Video", Modifier.align(Alignment.TopStart).padding(3.dp).size(16.dp), tint = Color.White)
                media.file.duration?.let { d ->
                    Text(
                        Doc.clipLength(d),
                        Modifier.align(Alignment.BottomEnd).padding(2.dp).clip(RoundedCornerShape(4.dp)).background(Color.Black.copy(alpha = 0.65f)).padding(horizontal = 3.dp, vertical = 1.dp),
                        color = Color.White, fontSize = 9.sp, lineHeight = 12.sp, fontWeight = FontWeight.SemiBold, maxLines = 1,
                    )
                }
            } else {
                Icon(Icons.Outlined.PlayCircle, "Video", Modifier.size(32.dp), tint = Color.White)
                media.file.duration?.let { d ->
                    Text(Doc.clipLength(d), Modifier.align(Alignment.BottomEnd).padding(4.dp).background(Color.Black.copy(alpha = 0.5f)).padding(3.dp), color = Color.White, fontSize = 10.sp, fontWeight = FontWeight.SemiBold)
                }
            }
        }
    }
}

/**
 * Returns the best-known width/height aspect ratio for a photo or video in a card.
 */
fun mediaAspectRatio(card: Card, media: Doc.Media, facts: dev.notesapp.core.PhotoFacts? = null): Double? {
    PhotoShapes.ratios[media.id]?.let { if (it > 0f) return it.toDouble() }
    val f = facts ?: PhotoMeta.mediaFactsIn(card, media.id)
    val fw = f?.width
    val fh = f?.height
    if (fw != null && fh != null && fw > 0 && fh > 0) return fw.toDouble() / fh.toDouble()
    if (media is Doc.Media.Video) {
        val w = media.file.width
        val h = media.file.height
        if (w != null && h != null && w > 0.0 && h > 0.0) return w / h
    }
    return null
}

/**
 * An entry's photos and videos inside its bubble (edge-to-edge at the top of a note, or under a todo's text),
 * sized whole at their own shapes via `PhotoLayout.aloneShape` / `PhotoLayout.albumLayout`, up to 6 with `+N`.
 */
@OptIn(ExperimentalFoundationApi::class)
@Composable
fun AttachedPhotos(card: Card, maxWidth: Dp, edgeToEdge: Boolean = true) {
    val media = remember(card.id, card.updatedAt) { Doc.media(card.content) }
    val style = card.payload["preview"]["photos"].str ?: Settings.photoStyle
    var viewing by remember(card.id) { mutableStateOf<String?>(null) }
    var menuFor by remember(card.id) { mutableStateOf<String?>(null) }
    if (media.isEmpty()) return
    val tileCorner = if (edgeToEdge) 0.dp else 10.dp
    if (style == "off") {
        Row(
            Modifier
                .padding(horizontal = if (edgeToEdge) 12.dp else 0.dp, vertical = 4.dp)
                .clip(RoundedCornerShape(50))
                .background(Theme.sunken)
                .border(1.dp, Theme.line, RoundedCornerShape(50))
                .clickable { viewing = media[0].id }
                .padding(horizontal = 10.dp, vertical = 4.dp),
            horizontalArrangement = Arrangement.spacedBy(6.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Icon(if (media.all { it is Doc.Media.Video }) Icons.Outlined.Videocam else Icons.Outlined.Photo, null, Modifier.size(16.dp), tint = Theme.muted)
            Text(mediaCount(media), color = Theme.muted, fontSize = 13.sp)
        }
    } else if (media.size == 1) {
        val m = media[0]
        val facts = remember(card.id, card.updatedAt, m.id) { PhotoMeta.mediaFactsIn(card, m.id) }
        val ratio = mediaAspectRatio(card, m, facts)
        val shape = dev.notesapp.core.PhotoLayout.aloneShape(ratio)
        val capW = if (style == "thumbs") minOf(maxWidth, 240.dp) else minOf(maxWidth, shape.width.dp)
        val effectiveRatio = (shape.ratio ?: 1.25).toFloat()
        val hDp = (capW.value / effectiveRatio).coerceIn(110f, if (style == "thumbs") 220f else dev.notesapp.core.PhotoLayout.MOST_TALL.toFloat()).dp
        Box(Modifier.width(capW)) {
            FillThumb(
                m, card.vaultId,
                Modifier
                    .size(capW, hDp)
                    .combinedClickable(onClick = { viewing = m.id }, onLongClick = { menuFor = m.id }),
                facts = facts,
                cornerRadius = tileCorner,
            )
            DropdownMenu(menuFor == m.id, { menuFor = null }) { PhotoMenu(m.id, card) { menuFor = null } }
        }
    } else {
        val shown = media.take(MAX_PHOTOS)
        val extra = maxOf(0, media.size - MAX_PHOTOS)
        val ratios = shown.map { mediaAspectRatio(card, it) }
        val layout = remember(ratios) { dev.notesapp.core.PhotoLayout.albumLayout(ratios) }
        val albumW = minOf(maxWidth, if (style == "thumbs") minOf(layout.width.dp, 280.dp) else layout.width.dp)
        val gap = 2.dp
        Column(Modifier.width(albumW), verticalArrangement = Arrangement.spacedBy(gap)) {
            layout.rows.forEachIndexed { rIdx, row ->
                val rowRatio = layout.ratios[rIdx].toFloat().coerceAtLeast(0.5f)
                val rowH = (albumW.value / rowRatio).coerceIn(72f, 260f).dp
                Row(Modifier.fillMaxWidth().height(rowH), horizontalArrangement = Arrangement.spacedBy(gap)) {
                    for (idx in row) {
                        val m = shown[idx]
                        val facts = remember(card.id, card.updatedAt, m.id) { PhotoMeta.mediaFactsIn(card, m.id) }
                        val weight = (ratios[idx]?.let { dev.notesapp.core.PhotoLayout.shownRatio(it) } ?: 1.0).toFloat()
                        val more = if (idx == shown.lastIndex) extra else 0
                        Box(Modifier.weight(weight).fillMaxHeight()) {
                            FillThumb(
                                m, card.vaultId,
                                Modifier
                                    .fillMaxSize()
                                    .combinedClickable(onClick = { viewing = m.id }, onLongClick = { menuFor = m.id }),
                                facts = facts,
                                cornerRadius = tileCorner,
                            )
                            if (more > 0) {
                                Box(Modifier.matchParentSize().background(Color.Black.copy(alpha = 0.45f)), contentAlignment = Alignment.Center) {
                                    Text("+$more", color = Color.White, fontSize = 18.sp, fontWeight = FontWeight.Bold)
                                }
                            }
                            DropdownMenu(menuFor == m.id, { menuFor = null }) { PhotoMenu(m.id, card) { menuFor = null } }
                        }
                    }
                }
            }
        }
    }
    viewing?.let { MediaViewer(media, it, card.vaultId, media.associate { m -> m.id to card }) { viewing = null } }
}

/**
 * An entry's voice messages, files and link previews, inside its bubble under its text and above its tags and time.
 */
@Composable
fun AttachedFiles(card: Card) {
    val model = LocalModel.current
    val all = remember(card.id, card.updatedAt) { Doc.files(card.content).filter { !it.isVideo } }
    val voices = all.filter { it.isAudio }
    val files = all.filter { !it.isAudio }
    val links = remember(card.id, card.updatedAt) { Doc.linkUrls(card.content).filter { !Doc.isImageUrl(it) } }
    val linkStyle = card.payload["preview"]["links"].str ?: Settings.linkStyle
    val showLinks = links.isNotEmpty() && linkStyle != "off"
    if (voices.isEmpty() && files.isEmpty() && !showLinks) return
    Column(Modifier.padding(top = 4.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
        for (v in voices) VoicePlayer(v, card.vaultId, card)
        for (f in files) FileChip(f, card.vaultId)
        if (showLinks) {
            val preview = model.vault(card.vaultId)?.isEncrypted == false
            ShortMediaCards(card, links.take(3), autoLoad = false) { LinkCard(it, linkStyle == "compact", preview, inBubble = true) }
            if (links.size > 3) Text("and ${links.size - 3} more links", color = Theme.muted, fontSize = 12.sp, modifier = Modifier.padding(start = 4.dp))
        }
    }
}

/** An entry's links as cards, as inside its bubble, for the open entry, whose photos and files are in its text. */
@Composable
fun EntryLinks(card: Card) {
    val model = LocalModel.current
    val linkStyle = card.payload["preview"]["links"].str ?: Settings.linkStyle
    // Short-media links, on any page, open here by themselves, even with link cards off: they stand for photos.
    val (shortMedia, links) = remember(card.id, card.updatedAt, linkStyle) {
        val all = (listOf(card.content) + card.morePages).flatMap { Doc.linkUrls(it) }
        val short = all.filter { ShortMediaLink.parse(it) != null }.distinctBy { ShortMediaLink.parse(it)?.canonicalUrl }.take(MAX_ENTRY_SHORT_MEDIA)
        val other = if (linkStyle == "off") emptyList() else Doc.linkUrls(card.content).filter { !Doc.isImageUrl(it) && ShortMediaLink.parse(it) == null }
        short to other
    }
    if (shortMedia.isEmpty() && links.isEmpty()) return
    Column(Modifier.widthIn(max = 560.dp).padding(top = 2.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
        val preview = model.vault(card.vaultId)?.isEncrypted == false
        ShortMediaCards(card, shortMedia, autoLoad = true) {}
        for (url in links.take(3)) LinkCard(url, linkStyle == "compact", preview)
        if (links.size > 3) Text("and ${links.size - 3} more links", color = Theme.muted, fontSize = 12.sp, modifier = Modifier.padding(start = 4.dp))
    }
}

private const val MAX_ENTRY_SHORT_MEDIA = 12

/** An entry's links in order: a lurl.cc or ppt.cc one as what it holds, the rest as [other] shows them. One password opens them all. */
@Composable
internal fun ShortMediaCards(card: Card, links: List<String>, autoLoad: Boolean, other: @Composable (String) -> Unit) {
    val model = LocalModel.current
    val group = remember(card.id) { ShortMediaGroupState() }
    var pressed by remember(card.id) { mutableStateOf<FeedPhotoPress?>(null) }
    val allowed = mayLoadShortMedia(model, card.vaultId)
    CompositionLocalProvider(LocalShortMediaGroup provides group) {
        for (url in links) {
            val short = ShortMediaLink.parse(url)
            if (short != null) key(short.canonicalUrl) { ShortMediaLinkCard(short, card.createdAt, allowed, autoLoad) { pressed = it } }
            else other(url)
        }
    }
    pressed?.let { FeedPhotoViewer(card, it, allowed) { pressed = null } }
}

private const val MAX_PHOTOS = 6

/** "3 photos", "1 video", "2 photos and 1 video". */
fun mediaCount(items: List<Doc.Media>): String {
    val videos = items.count { it is Doc.Media.Video }
    val photos = items.size - videos
    fun say(n: Int, one: String) = if (n == 1) "1 $one" else "${formatCount(n)} ${one}s"
    return when {
        photos > 0 && videos > 0 -> "${say(photos, "photo")} and ${say(videos, "video")}"
        videos > 0 -> say(videos, "video")
        else -> say(photos, "photo")
    }
}

/**
 * A photo, or a video's still, whole at its own shape, a row's height tall (a lone one larger), as the web's `.thumb`;
 * a video marked with its length, and the last of a row with how many more there are.
 */
@Composable
fun ShapedThumb(media: Doc.Media, vaultId: String, height: Dp, alone: Boolean = false, more: Int = 0, modifier: Modifier = Modifier) {
    val model = LocalModel.current
    val id = when (media) { is Doc.Media.Photo -> media.id; is Doc.Media.Video -> media.file.poster ?: Doc.posterId(media.file.id) }
    val image by produceState<Bitmap?>(null, id) { value = Attachments.bitmap(id, model, 1200) }
    val b = image
    val videoHeight = (media as? Doc.Media.Video)?.file?.height
    val aspect = when {
        b != null && b.height > 0 -> b.width.toFloat() / b.height
        media is Doc.Media.Video && videoHeight != null && videoHeight > 0 -> (media.file.width ?: 1.0).toFloat() / videoHeight.toFloat()
        else -> 1f
    }
    val tall = if (alone) minOf(360.dp, 320.dp / maxOf(aspect, 0.3f)) else height
    val wide = (tall * aspect).coerceIn(96.dp, if (alone) 340.dp else 300.dp)
    Box(modifier.size(wide, tall).clip(RoundedCornerShape(12.dp)).background(Theme.sunken).border(1.dp, Theme.line, RoundedCornerShape(12.dp)), contentAlignment = Alignment.Center) {
        if (b != null) Image(b.asImageBitmap(), null, Modifier.fillMaxSize(), contentScale = ContentScale.Fit)
        else Icon(if (model.vault(vaultId)?.isEncrypted == true) Icons.Outlined.Lock else Icons.Outlined.Photo, null, tint = Theme.muted)
        if (more > 0) {
            Box(Modifier.fillMaxSize().background(Color.Black.copy(alpha = 0.45f)), contentAlignment = Alignment.Center) { Text("+$more", color = Color.White, fontSize = 18.sp, fontWeight = FontWeight.Bold) }
        } else if (media is Doc.Media.Video) VideoMark(media.file.duration, Modifier.align(Alignment.TopEnd))
    }
}

/** A video's length with a play mark, in a dark pill in a corner of its still, as the web's `VideoMark`. */
@Composable
fun VideoMark(duration: Double?, modifier: Modifier = Modifier) {
    Row(
        modifier.padding(6.dp).clip(RoundedCornerShape(50)).background(Color.Black.copy(alpha = 0.55f)).padding(horizontal = 7.dp, vertical = 2.dp),
        horizontalArrangement = Arrangement.spacedBy(3.dp), verticalAlignment = Alignment.CenterVertically,
    ) {
        duration?.let { Text(Doc.clipLength(it), color = Color.White, fontSize = 11.sp, fontWeight = FontWeight.SemiBold) }
        Icon(Icons.Outlined.PlayArrow, null, Modifier.size(12.dp), tint = Color.White)
    }
}

/** Compact GIF pill shown on looping GIF videos in the stream. */
@Composable
fun GifBadge(modifier: Modifier = Modifier) {
    Box(
        modifier.padding(6.dp).clip(RoundedCornerShape(50)).background(Color.Black.copy(alpha = 0.55f)).padding(horizontal = 7.dp, vertical = 2.dp),
        contentAlignment = Alignment.Center,
    ) {
        Text("GIF", color = Color.White, fontSize = 11.sp, fontWeight = FontWeight.SemiBold)
    }
}

private val stickerJsonCache = android.util.LruCache<String, String>(64)

fun clearStickerCache() {
    stickerJsonCache.evictAll()
}

@Composable
internal fun rememberAppAnimationsActive(): Boolean {
    val lifecycle = androidx.lifecycle.compose.LocalLifecycleOwner.current.lifecycle
    var resumed by remember(lifecycle) {
        mutableStateOf(lifecycle.currentState.isAtLeast(androidx.lifecycle.Lifecycle.State.RESUMED))
    }
    DisposableEffect(lifecycle) {
        val obs = androidx.lifecycle.LifecycleEventObserver { _, _ ->
            resumed = lifecycle.currentState.isAtLeast(androidx.lifecycle.Lifecycle.State.RESUMED)
        }
        lifecycle.addObserver(obs)
        onDispose { lifecycle.removeObserver(obs) }
    }
    val windowFocused = androidx.compose.ui.platform.LocalWindowInfo.current.isWindowFocused
    return resumed && windowFocused
}

/** Extracts frame 0 of a local video/WebM sticker file as PNG bytes for crisp static thumbnails. */
internal fun extractVideoFramePng(file: File): ByteArray? = runCatching {
    val mmr = android.media.MediaMetadataRetriever()
    try {
        mmr.setDataSource(file.absolutePath)
        val bmp = mmr.getFrameAtTime(0, android.media.MediaMetadataRetriever.OPTION_CLOSEST_SYNC)
            ?: mmr.frameAtTime
            ?: return@runCatching null
        val out = java.io.ByteArrayOutputStream()
        bmp.compress(android.graphics.Bitmap.CompressFormat.PNG, 100, out)
        bmp.recycle()
        out.toByteArray()
    } finally {
        runCatching { mmr.release() }
    }
}.getOrNull()

/**
 * Plays a Telegram `.tgs` (gzipped Lottie JSON) animated sticker silently in a loop over its still preview while on
 * screen and the window is focused, respecting Android's reduced-motion setting.
 */
@Composable
fun AnimatedStickerOverlay(motionId: String, modifier: Modifier = Modifier) {
    val model = LocalModel.current
    AnimatedStickerBytesOverlay(
        cacheKey = motionId,
        loadBytes = { Attachments.data(motionId, model) },
        modifier = modifier,
    )
}

/** Shared Lottie `.tgs` player used by both chat bubbles and sticker picker tiles (local + Telegram). */
@Composable
internal fun AnimatedStickerBytesOverlay(
    cacheKey: String,
    loadBytes: suspend () -> ByteArray?,
    modifier: Modifier = Modifier,
    retryKey: Any? = null,
    fallback: @Composable () -> Unit = {},
) {
    val context = LocalContext.current
    val reducedMotion = remember(context) {
        runCatching {
            android.provider.Settings.Global.getFloat(context.contentResolver, android.provider.Settings.Global.ANIMATOR_DURATION_SCALE, 1f) == 0f
        }.getOrDefault(false)
    }
    if (reducedMotion) {
        fallback()
        return
    }
    val active = rememberAppAnimationsActive()
    val lottieJson by produceState<String?>(stickerJsonCache.get(cacheKey), cacheKey, retryKey) {
        if (value != null) return@produceState
        val bytes = loadBytes() ?: return@produceState
        val decoded = withContext(Dispatchers.Default) {
            dev.notesapp.core.StickerFile.readSticker(bytes)
        } ?: return@produceState
        stickerJsonCache.put(cacheKey, decoded)
        value = decoded
    }
    val json = lottieJson
    if (json == null) {
        fallback()
        return
    }
    val comp by com.airbnb.lottie.compose.rememberLottieComposition(
        spec = com.airbnb.lottie.compose.LottieCompositionSpec.JsonString(json),
        cacheKey = cacheKey,
    )
    if (comp != null) {
        com.airbnb.lottie.compose.LottieAnimation(
            composition = comp,
            isPlaying = active,
            iterations = com.airbnb.lottie.compose.LottieConstants.IterateForever,
            modifier = modifier,
        )
    } else {
        fallback()
    }
}

/**
 * Plays a round video message, GIF, or video sticker inline: muted and looped while composed on screen and focused,
 * releasing its `MediaPlayer` immediately when scrolled away.
 */
@Composable
fun InlineLoopVideo(file: Doc.FileInfo, modifier: Modifier = Modifier) {
    val model = LocalModel.current
    val context = LocalContext.current
    val reducedMotion = remember(context) {
        runCatching {
            android.provider.Settings.Global.getFloat(context.contentResolver, android.provider.Settings.Global.ANIMATOR_DURATION_SCALE, 1f) == 0f
        }.getOrDefault(false)
    }
    if (reducedMotion) return
    val active = rememberAppAnimationsActive()
    val videoFile by produceState<File?>(null, file.id) {
        value = Attachments.fileFor(file.id, file.name.ifEmpty { "loop.mp4" }, model)
    }
    val local = videoFile ?: return
    InlineLoopVideoFile(file = local, active = active, modifier = modifier)
}

/**
 * Plays a local video file (`.webm` sticker / GIF / round video) muted & looped on a transparent `TextureView`,
 * pausing when unfocused and releasing immediately on dispose.
 */
@Composable
internal fun InlineLoopVideoFile(
    file: File,
    active: Boolean,
    modifier: Modifier = Modifier,
    onFirstFrame: () -> Unit = {},
    onFailed: () -> Unit = {},
) {
    val path = file.absolutePath
    var player by remember(path) { mutableStateOf<android.media.MediaPlayer?>(null) }
    var surface by remember(path) { mutableStateOf<android.view.Surface?>(null) }
    var prepared by remember(path) { mutableStateOf(false) }
    var readyFrame by remember(path) { mutableStateOf(false) }
    val activeRef = androidx.compose.runtime.rememberUpdatedState(active)
    val onFirstFrameRef = androidx.compose.runtime.rememberUpdatedState(onFirstFrame)
    val onFailedRef = androidx.compose.runtime.rememberUpdatedState(onFailed)

    LaunchedEffect(active, prepared, player) {
        val mp = player ?: return@LaunchedEffect
        if (!prepared) return@LaunchedEffect
        runCatching {
            if (active) {
                if (!mp.isPlaying) mp.start()
            } else {
                if (mp.isPlaying) mp.pause()
            }
        }
    }

    DisposableEffect(path) {
        onDispose {
            prepared = false
            readyFrame = false
            runCatching { player?.stop() }
            runCatching { player?.release() }
            player = null
            runCatching { surface?.release() }
            surface = null
        }
    }
    AndroidView(
        modifier = modifier,
        factory = { ctx ->
            android.view.TextureView(ctx).apply {
                isOpaque = false
                alpha = 0f
                surfaceTextureListener = object : android.view.TextureView.SurfaceTextureListener {
                    override fun onSurfaceTextureAvailable(st: android.graphics.SurfaceTexture, w: Int, h: Int) {
                        runCatching { player?.release() }
                        runCatching { surface?.release() }
                        val s = android.view.Surface(st)
                        val mp = android.media.MediaPlayer()
                        surface = s
                        player = mp
                        prepared = false
                        runCatching {
                            mp.setSurface(s)
                            mp.setDataSource(path)
                            mp.isLooping = true
                            mp.setVolume(0f, 0f)
                            mp.setOnErrorListener { _, _, _ ->
                                onFailedRef.value()
                                true
                            }
                            mp.setOnPreparedListener {
                                prepared = true
                                if (activeRef.value) runCatching { it.start() }
                            }
                            mp.prepareAsync()
                        }.onFailure {
                            runCatching { mp.release() }
                            runCatching { s.release() }
                            if (player === mp) player = null
                            if (surface === s) surface = null
                            onFailedRef.value()
                        }
                    }
                    override fun onSurfaceTextureSizeChanged(st: android.graphics.SurfaceTexture, w: Int, h: Int) {}
                    override fun onSurfaceTextureDestroyed(st: android.graphics.SurfaceTexture): Boolean {
                        prepared = false
                        readyFrame = false
                        runCatching { player?.stop() }
                        runCatching { player?.release() }
                        player = null
                        runCatching { surface?.release() }
                        surface = null
                        return true
                    }
                    override fun onSurfaceTextureUpdated(st: android.graphics.SurfaceTexture) {
                        if (!readyFrame) {
                            readyFrame = true
                            alpha = 1f
                            onFirstFrameRef.value()
                        }
                    }
                }
            }
        },
    )
}

/** Compact LIVE pill shown on Live Photos & Motion Photos across tiles, bubbles, and the viewer. */
@Composable
fun LiveBadge(active: Boolean = false, modifier: Modifier = Modifier) {
    val fg = if (active) Theme.onAccent else Color.White
    Row(
        modifier.padding(6.dp).clip(RoundedCornerShape(50))
            .background(if (active) Theme.accent.copy(alpha = 0.85f) else Color.Black.copy(alpha = 0.55f))
            .padding(horizontal = 7.dp, vertical = 2.dp),
        horizontalArrangement = Arrangement.spacedBy(3.dp), verticalAlignment = Alignment.CenterVertically,
    ) {
        Icon(Icons.Outlined.PlayCircle, null, Modifier.size(12.dp), tint = fg)
        Text("LIVE", color = fg, fontSize = 11.sp, fontWeight = FontWeight.SemiBold)
    }
}

/** A photo's menu: favorite, share, download original/photo, open entry, show in journal, public link, move to Trash. */
@Composable
fun PhotoMenu(id: String, card: Card, close: () -> Unit) {
    val model = LocalModel.current
    val context = LocalContext.current
    val liveCard = model.card(card.id) ?: card
    val facts = PhotoMeta.mediaFactsIn(liveCard, id)
    val isFav = facts?.favorite == true
    if (model.canEdit(liveCard)) {
        DropdownMenuItem(text = { Text(if (isFav) "Remove from favorites" else "Add to favorites") }, onClick = {
            close()
            model.toggleMediaFavorite(liveCard.id, id, !isFav)
        })
    }
    DropdownMenuItem(text = { Text("Copy photo") }, onClick = {
        close()
        model.scope.launch { copyPhotoToClipboard(context, id, facts, model) }
    })
    DropdownMenuItem(text = { Text("Share photo") }, onClick = {
        close()
        val targetId = PhotoMeta.displayPhotoId(id, facts)
        model.scope.launch { Attachments.fileFor(targetId, "photo.jpg", model)?.let { shareFile(context, it, "image/*") } }
    })
    DropdownMenuItem(text = { Text(if (facts?.original != null) "Download original" else "Download photo") }, onClick = {
        close()
        model.scope.launch { saveMediaAttachment(context, id, facts, "Photo-${id.take(8)}.jpg", "image/jpeg", model) }
    })
    DropdownMenuItem(text = { Text("Open entry") }, onClick = { close(); model.openEntry = liveCard.id })
    DropdownMenuItem(text = { Text("Show in journal") }, onClick = { close(); model.page = Page.Journal(dev.notesapp.core.StreamFilter(vaultId = liveCard.vaultId)); model.lastSaved = liveCard.id })
    model.placeOfPhoto(id, facts)?.let { LocationItems(it, liveCard.id, id, showIcons = false, close = close) }
    PublicLinkMenu(id, liveCard.vaultId, close)
    if (dev.notesapp.core.MediaEntry.isPureMedia(liveCard) && model.canManage(liveCard)) {
        HorizontalDivider()
        DropdownMenuItem(text = { Text("Move to Trash", color = Theme.alert) }, onClick = {
            close()
            model.trash(listOf(liveCard.id))
        })
    }
}

/** Copies a photo (edited copy when present) to the Android system clipboard as a FileProvider content URI. */
internal suspend fun copyPhotoToClipboard(
    context: android.content.Context,
    id: String,
    facts: dev.notesapp.core.PhotoFacts?,
    model: AppModel,
) {
    val targetId = PhotoMeta.displayPhotoId(id, facts)
    val file = Attachments.fileFor(targetId, "photo.jpg", model)
    if (file == null) {
        model.say("This photo hasn't been uploaded from its device yet.")
        return
    }
    runCatching {
        val uri = Attachments.uriFor(context, file)
        val clip = android.content.ClipData.newUri(context.contentResolver, "Photo", uri)
        context.getSystemService(android.content.ClipboardManager::class.java)?.setPrimaryClip(clip)
    }.onSuccess {
        model.say("Copied the photo")
    }.onFailure {
        model.say("Couldn't copy the photo here.")
    }
}

/** Saves a photo's original (when present) or display copy / video to Downloads. */
private suspend fun saveMediaAttachment(
    context: android.content.Context,
    id: String,
    facts: dev.notesapp.core.PhotoFacts?,
    fallbackName: String,
    fallbackMime: String,
    model: AppModel,
) {
    val targetId = facts?.original?.id ?: PhotoMeta.displayPhotoId(id, facts)
    val name = facts?.original?.name ?: fallbackName
    val mime = facts?.original?.mime ?: fallbackMime
    val f = Attachments.fileFor(targetId, name, model) ?: run {
        model.say("That file can't be fetched now.")
        return
    }
    model.say(if (Attachments.saveToDownloads(context, f, name, mime)) "Saved to Downloads" else "It couldn't be saved.")
}

private fun shareFile(context: android.content.Context, file: File, mime: String) = shareFiles(context, listOf(file), mime)

/**
 * An attached file as a chip, as the web app's: its kind, name, and size with its extension; pressing it opens it in
 * the app that reads it, the share button shares it by a public link (in a vault that can), and the arrow saves a copy
 * to Downloads. A sound plays where it is instead.
 */
@Composable
fun FileChip(file: Doc.FileInfo, vaultId: String, fullWidth: Boolean = false) {
    val model = LocalModel.current
    val context = LocalContext.current
    var opening by remember { mutableStateOf(false) }
    if (file.isAudio) {
        if (fullWidth) {
            Box(Modifier.fillMaxWidth().testTag("file-chip-full")) {
                VoicePlayer(file, vaultId, fullWidth = true)
            }
        } else {
            VoicePlayer(file, vaultId)
        }
        return
    }
    val shape = RoundedCornerShape(12.dp)
    val outerMod = if (fullWidth) Modifier.fillMaxWidth().testTag("file-chip-full") else Modifier.widthIn(max = 360.dp)
    Row(outerMod.clip(shape).background(Theme.surface).border(1.dp, Theme.line, shape), verticalAlignment = Alignment.CenterVertically) {
        Row(
            Modifier.weight(1f, fill = fullWidth).clickable {
                opening = true
                model.scope.launch {
                    val f = Attachments.fileFor(file.id, file.name, model)
                    opening = false
                    if (f == null) model.say("That file can't be fetched now.") else Attachments.open(context, f, file.mime)
                }
            }.padding(start = if (fullWidth) 12.dp else 8.dp, end = 4.dp, top = if (fullWidth) 9.dp else 6.dp, bottom = if (fullWidth) 9.dp else 6.dp),
            horizontalArrangement = Arrangement.spacedBy(10.dp), verticalAlignment = Alignment.CenterVertically,
        ) {
            Box(Modifier.size(28.dp).clip(RoundedCornerShape(8.dp)).background(Theme.sunken), contentAlignment = Alignment.Center) { Icon(fileIcon(file.mime), null, Modifier.size(16.dp), tint = Theme.muted) }
            Column(Modifier.weight(1f, fill = false)) {
                Text(file.name, maxLines = 1, overflow = TextOverflow.Ellipsis, color = Theme.text, fontSize = 14.sp, fontWeight = FontWeight.SemiBold)
                Text(fileDetail(file.size, file.name), color = Theme.muted, fontSize = 12.sp)
            }
            if (opening) CircularProgressIndicator(Modifier.size(14.dp), strokeWidth = 2.dp)
        }
        if (model.vault(vaultId)?.let { it.role != "viewer" && !it.isEncrypted } == true) {
            Icon(Icons.Outlined.Share, "Share ${file.name} via a public link", Modifier.size(36.dp, 40.dp).clickable {
                model.scope.launch { model.api.shareDriveLink(file.id).fold({ copyToClipboard(context, it, "Public link"); model.say("Public link copied") }, { model.say(it.message ?: "It couldn't be shared. Try again.") }) }
            }.padding(10.dp), tint = Theme.muted)
        }
        Icon(Icons.Outlined.Download, "Download ${file.name}", Modifier.size(36.dp, 40.dp).clickable {
            model.scope.launch {
                val f = Attachments.fileFor(file.id, file.name, model) ?: run { model.say("That file can't be fetched now."); return@launch }
                model.say(if (Attachments.saveToDownloads(context, f, file.name, file.mime)) "Saved to Downloads" else "It couldn't be saved.")
            }
        }.padding(10.dp), tint = Theme.muted)
    }
}

/** "150 B · TXT", as the web's chip. */
private fun fileDetail(size: Long?, name: String): String = listOfNotNull(size?.let(::fileSize), extensionLabel(name)).joinToString(" · ")

/** A file's size as the web app writes it: "150 B", "12 KB", "3.4 MB", "1.2 GB". */
private fun fileSize(bytes: Long): String = when {
    bytes < 1024 -> "$bytes B"
    bytes < 1024 * 1024 -> "${round(bytes / 1024.0).toLong()} KB"
    bytes >= 1024L * 1024 * 1024 -> "${round(bytes / 1073741824.0 * 10).toLong() / 10.0} GB".replace(".0 GB", " GB")
    else -> (bytes / 1048576.0).let { if (it < 10) String.format(java.util.Locale.US, "%.1f MB", it) else "${round(it).toLong()} MB" }
}

/** A file's extension in capitals, "PDF", or "File". */
private fun extensionLabel(name: String): String = Regex("\\.([A-Za-z0-9]{1,5})$").find(name)?.groupValues?.get(1)?.uppercase() ?: "File"

/**
 * Photos and videos over the whole screen, as the web's viewer: paged through with a swipe or ‹ and ›, a photo zoomed
 * with a pinch or a double tap (swapping in full-res original when zoomed); how far along it is and a row of all of
 * them along the foot; star to favorite, trash for pure media entries, Details sheet for caption/date/EXIF/original
 * download, entry link at top, and close. A feed post's photos are still on their site: their addresses are their IDs, and
 * `feedPost` is the post they can be saved to Drive for.
 */
@Composable
fun MediaViewer(
    media: List<Doc.Media>,
    start: String,
    vaultId: String,
    entries: Map<String, Card> = emptyMap(),
    stackKey: String? = null,
    feedPost: Card? = null,
    proxyPhotos: Boolean = false,
    dismiss: () -> Unit,
) {
    val model = LocalModel.current
    val uriHandler = LocalUriHandler.current
    val locked = model.lockedVaults
    var trashed by remember { mutableStateOf(setOf<String>()) }
    var infoOpen by remember { mutableStateOf(false) }
    var editingPhoto by remember { mutableStateOf(false) }
    var liveReplayToken by remember { mutableStateOf(0) }
    var livePlaying by remember { mutableStateOf(false) }
    val active = remember(media, trashed, locked, entries, vaultId) {
        media.filter { m ->
            if (m.id in trashed) return@filter false
            val ownerVault = entries[m.id]?.vaultId ?: vaultId
            ownerVault.isBlank() || ownerVault !in locked
        }
    }
    if ((entries.isEmpty() && vaultId in locked) || active.isEmpty()) {
        LaunchedEffect(locked, active.size) { dismiss() }
        return
    }
    val initialPage = maxOf(0, active.indexOfFirst { it.id == start })
    val pager = rememberPagerState(initialPage) { active.size }
    val scope = rememberCoroutineScope()

    fun cardFor(mediaId: String): Card? {
        if (isWebPhoto(mediaId)) return null
        entries[mediaId]?.let { entry ->
            if (entry.vaultId in locked) return null
            model.card(entry.id)?.takeIf { !it.deleted && !it.sealed && it.vaultId !in locked }?.let { return it }
            if (!entry.deleted && !entry.sealed) return entry
        }
        return model.index.live.firstOrNull { c ->
            c.vaultId !in locked && (listOf(c.content) + c.morePages).any { Doc.media(it).any { m -> m.id == mediaId } }
        }
    }

    Dialog(dismiss, DialogProperties(usePlatformDefaultWidth = false, decorFitsSystemWindows = false)) {
        SyncDialogSystemBars(dark = true)
        val currentIdx = pager.currentPage.coerceIn(0, active.lastIndex)
        val currentMedia = active[currentIdx]
        val currentCard = cardFor(currentMedia.id)
        val currentFacts = currentCard?.let { PhotoMeta.mediaFactsIn(it, currentMedia.id) }
        val currentCaption = currentCard?.let { dev.notesapp.core.MediaEntry.photoCaptionIn(it, currentMedia.id) }.orEmpty()
        val isFav = currentFacts?.favorite == true

        BoxWithConstraints(Modifier.fillMaxSize().background(Color.Black.copy(alpha = 0.96f))) {
            val wideViewer = maxWidth >= 600.dp
            Column(Modifier.fillMaxSize().statusBarsPadding().navigationBarsPadding()) {
                val entryCard = entries[currentMedia.id]
                    ?.takeUnless { it.vaultId in locked }
                    ?.let { model.card(it.id) ?: it }
                    ?.takeUnless { it.sealed || it.vaultId in locked }
                val entryButton: @Composable (Card) -> Unit = { entry ->
                    val label = entry.displayTitle.ifBlank { currentCaption.ifBlank { model.vault(entry.vaultId)?.name ?: "Untitled" } }
                    Row(
                        Modifier.clip(RoundedCornerShape(50)).background(Color.Black.copy(alpha = 0.55f))
                            .clickable { dismiss(); model.openEntry = entry.id }.padding(horizontal = 12.dp, vertical = 6.dp),
                        verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        Text(label, Modifier.weight(1f, fill = false), color = Color.White, fontWeight = FontWeight.SemiBold, fontSize = 14.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                        Text(DateKey.relativeDay(dev.notesapp.core.Stream.entryDay(entry), model.today), color = Color.White.copy(alpha = 0.7f), fontSize = 13.sp, maxLines = 1)
                        Icon(Icons.AutoMirrored.Outlined.KeyboardArrowRight, null, Modifier.size(16.dp), tint = Color.White)
                    }
                }
                Row(
                    Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 8.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    if (wideViewer && entryCard != null) {
                        Box(Modifier.weight(1f), contentAlignment = Alignment.CenterStart) { entryButton(entryCard) }
                    } else {
                        Spacer(Modifier.weight(1f))
                    }
                    if (PhotoMeta.liveMotion(currentFacts) != null && currentMedia is Doc.Media.Photo) {
                        val liveFg = if (livePlaying) Theme.onAccent else Color.White
                        Row(
                            Modifier.clip(RoundedCornerShape(50))
                                .background(if (livePlaying) Theme.accent.copy(alpha = 0.85f) else Color.Black.copy(alpha = 0.55f))
                                .clickable { liveReplayToken++ }
                                .padding(horizontal = 10.dp, vertical = 8.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(4.dp),
                        ) {
                            Icon(Icons.Outlined.PlayCircle, "Play Live Photo", Modifier.size(15.dp), tint = liveFg)
                            Text("LIVE", color = liveFg, fontSize = 12.sp, fontWeight = FontWeight.SemiBold)
                        }
                    }
                    if (currentCard != null) {
                        if (model.canEdit(currentCard)) {
                            if (currentMedia is Doc.Media.Photo) {
                                Icon(
                                    Icons.Outlined.Tune, "Edit photo",
                                    Modifier.size(40.dp).clip(CircleShape).background(Color.Black.copy(alpha = 0.55f))
                                        .clickable { editingPhoto = true }.padding(9.dp),
                                    tint = Color.White,
                                )
                            }
                            Icon(
                                if (isFav) Icons.Outlined.Star else Icons.Outlined.StarBorder,
                                if (isFav) "Remove from favorites" else "Add to favorites",
                                Modifier.size(40.dp).clip(CircleShape).background(Color.Black.copy(alpha = 0.55f))
                                    .clickable { model.toggleMediaFavorite(currentCard.id, currentMedia.id, !isFav) }.padding(9.dp),
                                tint = if (isFav) Color(0xFFFFD54F) else Color.White,
                            )
                        }
                        if (dev.notesapp.core.MediaEntry.isPureMedia(currentCard) && model.canManage(currentCard)) {
                            Icon(
                                Icons.Outlined.Delete, "Move to Trash",
                                Modifier.size(40.dp).clip(CircleShape).background(Color.Black.copy(alpha = 0.55f))
                                    .clickable {
                                        val nextIdx = minOf(currentIdx, maxOf(0, active.size - 2))
                                        trashed = trashed + currentMedia.id
                                        model.trash(listOf(currentCard.id))
                                        if (active.size <= 1) dismiss()
                                        else scope.launch { pager.scrollToPage(nextIdx) }
                                    }.padding(9.dp),
                                tint = Color.White,
                            )
                        }
                        Icon(
                            Icons.Outlined.Info, "Details",
                            Modifier.size(40.dp).clip(CircleShape)
                                .background(if (infoOpen) Color.White.copy(alpha = 0.24f) else Color.Black.copy(alpha = 0.55f))
                                .clickable { infoOpen = !infoOpen }.padding(9.dp),
                            tint = Color.White,
                        )
                    }
                    if (isWebPhoto(currentMedia.id)) {
                        val post = feedPost?.let { model.card(it.id) }
                        val saving = post != null && post.id in FeedPhotoSaving.running
                        if (post != null && (saving || currentMedia.id in FeedPhotoSaving.photosToSave(model, post))) {
                            Icon(
                                Icons.Outlined.CloudUpload, if (saving) "Saving to Drive…" else "Save to Drive",
                                Modifier.size(40.dp).clip(CircleShape).background(Color.Black.copy(alpha = 0.55f))
                                    .clickable(enabled = !saving) { FeedPhotoSaving.save(model, post, only = currentMedia.id) }.padding(9.dp),
                                tint = Color.White.copy(alpha = if (saving) 0.5f else 1f),
                            )
                        }
                        Icon(
                            Icons.AutoMirrored.Outlined.OpenInNew, "Open original",
                            Modifier.size(40.dp).clip(CircleShape).background(Color.Black.copy(alpha = 0.55f))
                                .clickable { runCatching { uriHandler.openUri(currentMedia.id) } }.padding(9.dp),
                            tint = Color.White,
                        )
                    }
                    Icon(Icons.Outlined.Close, "Close", Modifier.size(40.dp).clip(CircleShape).background(Color.Black.copy(alpha = 0.55f)).clickable(onClick = dismiss).padding(9.dp), tint = Color.White)
                }
                // On a phone the buttons leave little room beside them, so it has a line of its own, as on the web.
                if (!wideViewer && entryCard != null) Box(Modifier.padding(start = 12.dp, end = 12.dp, bottom = 8.dp)) { entryButton(entryCard) }

                Box(Modifier.weight(1f).fillMaxWidth()) {
                    HorizontalPager(pager, Modifier.fillMaxSize()) { i ->
                        val m = active[i]
                        val c = cardFor(m.id)
                        val f = c?.let { PhotoMeta.mediaFactsIn(it, m.id) }
                        MediaPage(
                            m, f, vaultId,
                            isCurrent = i == currentIdx,
                            proxy = proxyPhotos,
                            liveReplayToken = liveReplayToken,
                            onLivePlaying = { if (i == currentIdx) livePlaying = it },
                        )
                    }
                    if (active.size > 1 && wideViewer) {
                        Icon(Icons.AutoMirrored.Outlined.KeyboardArrowLeft, "Previous", Modifier.align(Alignment.CenterStart).padding(12.dp).size(40.dp).clip(CircleShape).background(Color.Black.copy(alpha = 0.55f))
                            .clickable { scope.launch { pager.animateScrollToPage((pager.currentPage - 1 + active.size) % active.size) } }.padding(8.dp), tint = Color.White)
                        Icon(Icons.AutoMirrored.Outlined.KeyboardArrowRight, "Next", Modifier.align(Alignment.CenterEnd).padding(12.dp).size(40.dp).clip(CircleShape).background(Color.Black.copy(alpha = 0.55f))
                            .clickable { scope.launch { pager.animateScrollToPage((pager.currentPage + 1) % active.size) } }.padding(8.dp), tint = Color.White)
                    }
                }

                Column(
                    Modifier.fillMaxWidth().padding(top = 8.dp, bottom = 12.dp),
                    horizontalAlignment = Alignment.CenterHorizontally,
                    verticalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    if (currentCaption.isNotEmpty()) {
                        Text(
                            currentCaption,
                            color = Color.White,
                            fontSize = 13.5.sp,
                            maxLines = 3,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier.padding(horizontal = 20.dp)
                                .clip(RoundedCornerShape(10.dp))
                                .background(Color.Black.copy(alpha = 0.62f))
                                .padding(horizontal = 12.dp, vertical = 6.dp),
                        )
                    }
                    if (stackKey != null && active.size > 1) {
                        val isTop = Settings.photoStackTopPicks[stackKey] == currentMedia.id
                        val otherPureIds = active.filter { it.id != currentMedia.id }.mapNotNull { other ->
                            val c = cardFor(other.id)
                            if (c != null && dev.notesapp.core.MediaEntry.isPureMedia(c) && model.canManage(c)) c.id else null
                        }
                        Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                            Text(
                                if (isTop) "Top pick ✓" else "Set as top pick",
                                color = if (isTop) Theme.onAccent else Color.White, fontSize = 12.sp, fontWeight = FontWeight.SemiBold,
                                modifier = Modifier.clip(RoundedCornerShape(50))
                                    .background(if (isTop) Theme.accent.copy(alpha = 0.85f) else Color.Black.copy(alpha = 0.65f))
                                    .clickable { Settings.setPhotoStackTopPick(stackKey, currentMedia.id); model.say("Set as top pick") }
                                    .padding(horizontal = 10.dp, vertical = 5.dp),
                            )
                            if (otherPureIds.isNotEmpty()) {
                                Text(
                                    "Keep only this",
                                    color = Color.White, fontSize = 12.sp, fontWeight = FontWeight.SemiBold,
                                    modifier = Modifier.clip(RoundedCornerShape(50))
                                        .background(Color.Black.copy(alpha = 0.65f))
                                        .clickable {
                                            trashed = trashed + active.filter { it.id != currentMedia.id }.map { it.id }
                                            model.trash(otherPureIds)
                                        }
                                        .padding(horizontal = 10.dp, vertical = 5.dp),
                                )
                            }
                            Text(
                                "Unstack",
                                color = Color.White, fontSize = 12.sp, fontWeight = FontWeight.SemiBold,
                                modifier = Modifier.clip(RoundedCornerShape(50))
                                    .background(Color.Black.copy(alpha = 0.65f))
                                    .clickable { Settings.unstackPhotoStack(stackKey); model.say("Unstacked"); dismiss() }
                                    .padding(horizontal = 10.dp, vertical = 5.dp),
                            )
                        }
                    }
                    if (active.size > 1) {
                        Text("${formatCount(currentIdx + 1)} / ${formatCount(active.size)}", color = Color.White.copy(alpha = 0.8f), fontSize = 12.sp)
                        val strip = androidx.compose.foundation.lazy.rememberLazyListState()
                        LaunchedEffect(currentIdx) { strip.animateScrollToItem(maxOf(0, currentIdx - 3)) }
                        androidx.compose.foundation.lazy.LazyRow(state = strip, horizontalArrangement = Arrangement.spacedBy(6.dp), contentPadding = PaddingValues(horizontal = 12.dp)) {
                            items(active.size) { i ->
                                val on = i == currentIdx
                                PhotoThumb(active[i], vaultId, 48.dp, proxy = proxyPhotos, modifier = Modifier.clip(RoundedCornerShape(6.dp)).border(if (on) 2.dp else 0.dp, Color.White, RoundedCornerShape(6.dp))
                                    .graphicsLayer(alpha = if (on) 1f else 0.6f).semantics { contentDescription = "${mediaName(active[i])} ${i + 1}"; selected = on }.clickable { scope.launch { pager.scrollToPage(i) } })
                            }
                        }
                    }
                }
            }
            if (infoOpen && currentCard != null) {
                PhotoInfoSheet(
                    media = currentMedia,
                    card = currentCard,
                    facts = currentFacts,
                    openEntry = { infoOpen = false; dismiss(); model.openEntry = currentCard.id },
                    showInSpace = {
                        infoOpen = false; dismiss()
                        model.page = Page.Journal(dev.notesapp.core.StreamFilter(vaultId = currentCard.vaultId))
                        model.lastSaved = currentCard.id
                    },
                    onSearchLabel = { label ->
                        infoOpen = false; dismiss()
                        model.pendingPhotosQuery = label
                        model.page = Page.Photos()
                    },
                    closeViewer = dismiss,
                    dismiss = { infoOpen = false },
                )
            }
            if (editingPhoto && currentMedia is Doc.Media.Photo && currentCard != null) {
                PhotoEditorDialog(
                    photoId = currentMedia.id,
                    card = currentCard,
                    facts = currentFacts,
                    dismiss = { editingPhoto = false },
                )
            }
        }
    }
}

/** The photo details sheet takes at most this share of the height left above the keyboard. */
private const val PHOTO_INFO_MAX_HEIGHT_FRACTION = 0.88f

/** Bottom details overlay inside the Android photo viewer: inline caption editor, editable date taken, EXIF/original info, Download original. */
@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun PhotoInfoSheet(
    media: Doc.Media,
    card: Card,
    facts: dev.notesapp.core.PhotoFacts?,
    openEntry: () -> Unit,
    showInSpace: () -> Unit,
    onSearchLabel: (String) -> Unit,
    closeViewer: () -> Unit,
    dismiss: () -> Unit,
) {
    val model = LocalModel.current
    val context = LocalContext.current
    val liveCard = model.card(card.id) ?: card
    val liveFacts = PhotoMeta.mediaFactsIn(liveCard, media.id) ?: facts
    val storedCaption = dev.notesapp.core.MediaEntry.photoCaptionIn(liveCard, media.id)
    val canEdit = model.canEdit(liveCard)
    var captionDraft by remember(media.id, storedCaption) { mutableStateOf(storedCaption) }
    var editingDate by remember(media.id) { mutableStateOf(false) }
    var dateDraft by remember(media.id) { mutableStateOf("") }
    var timeDraft by remember(media.id) { mutableStateOf("") }
    var zoneDraft by remember(media.id) { mutableStateOf("") }
    var scanningVision by remember(media.id) { mutableStateOf(false) }
    val isVideo = media is Doc.Media.Video

    BoxWithConstraints(Modifier.fillMaxSize().background(Color.Black.copy(alpha = 0.45f)).clickable(onClick = dismiss).imePadding()) {
        val wide = maxWidth >= 600.dp
        val sheetMod = if (wide) {
            Modifier
                .align(Alignment.CenterEnd)
                .fillMaxHeight()
                .width(400.dp)
                .clickable(enabled = false) {}
                .statusBarsPadding()
                .navigationBarsPadding()
        } else {
            Modifier
                .align(Alignment.BottomCenter)
                .fillMaxWidth()
                // Cap at 88% of the IME-reduced height while letting shorter sheets wrap their content (unlike fillMaxHeight).
                .layout { measurable, constraints ->
                    val cappedMaxHeight = if (constraints.hasBoundedHeight) {
                        (constraints.maxHeight * PHOTO_INFO_MAX_HEIGHT_FRACTION).toInt().coerceIn(constraints.minHeight, constraints.maxHeight)
                    } else {
                        constraints.maxHeight
                    }
                    val placeable = measurable.measure(constraints.copy(maxHeight = cappedMaxHeight))
                    layout(placeable.width, placeable.height) { placeable.placeRelative(0, 0) }
                }
                .clickable(enabled = false) {}
                .navigationBarsPadding()
        }
        Surface(
            modifier = sheetMod,
            shape = if (wide) RoundedCornerShape(topStart = 20.dp, bottomStart = 20.dp) else RoundedCornerShape(topStart = 20.dp, topEnd = 20.dp),
            color = Theme.bg,
        ) {
            Column(Modifier.fillMaxWidth()) {
                Row(
                    Modifier.fillMaxWidth().padding(start = 20.dp, end = 12.dp, top = 12.dp, bottom = 8.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Text("Details", fontWeight = FontWeight.SemiBold, fontSize = 18.sp, color = Theme.text)
                    Spacer(Modifier.weight(1f))
                    TextButton(onClick = dismiss) { Text("Done") }
                }
                HorizontalDivider(color = Theme.line)

                Column(
                    Modifier.weight(1f, fill = wide).fillMaxWidth().verticalScroll(rememberScrollState()).padding(horizontal = 20.dp, vertical = 14.dp),
                    verticalArrangement = Arrangement.spacedBy(16.dp),
                ) {

                Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    Text("Caption", fontSize = 12.sp, fontWeight = FontWeight.SemiBold, color = Theme.muted)
                    if (canEdit) {
                        OutlinedTextField(
                            value = captionDraft,
                            onValueChange = { captionDraft = it },
                            placeholder = { Text("Add a caption…") },
                            modifier = Modifier.fillMaxWidth(),
                            maxLines = 4,
                        )
                        if (captionDraft.trim() != storedCaption) {
                            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                Button(onClick = { model.saveMediaCaption(liveCard.id, media.id, captionDraft) }) { Text("Save") }
                                OutlinedButton(onClick = { captionDraft = storedCaption }) { Text("Cancel") }
                            }
                        }
                    } else {
                        Text(storedCaption.ifEmpty { "No caption" }, fontSize = 14.sp, color = if (storedCaption.isEmpty()) Theme.muted else Theme.text)
                    }
                }

                Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                        Text("Date taken", fontSize = 12.sp, fontWeight = FontWeight.SemiBold, color = Theme.muted)
                        Spacer(Modifier.weight(1f))
                        if (canEdit && !editingDate) {
                            Text(
                                "Edit", fontSize = 13.sp, fontWeight = FontWeight.SemiBold, color = Theme.accent,
                                modifier = Modifier.clickable {
                                    val f = PhotoInfo.parseTakenFields(liveFacts?.taken, liveCard.createdAt)
                                    dateDraft = f.date; timeDraft = f.time; zoneDraft = f.zone
                                    editingDate = true
                                },
                            )
                        }
                    }
                    if (editingDate) {
                        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            OutlinedTextField(value = dateDraft, onValueChange = { dateDraft = it }, label = { Text("YYYY-MM-DD") }, singleLine = true, modifier = Modifier.weight(1f))
                            OutlinedTextField(value = timeDraft, onValueChange = { timeDraft = it }, label = { Text("HH:MM") }, singleLine = true, modifier = Modifier.width(110.dp))
                        }
                        val parsed = PhotoInfo.formatTakenFields(dateDraft, timeDraft, zoneDraft)
                        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            Button(onClick = { parsed?.let { model.saveMediaTaken(liveCard.id, media.id, it); editingDate = false } }, enabled = parsed != null) { Text("Save") }
                            if (liveFacts?.taken != null) {
                                OutlinedButton(onClick = { model.saveMediaTaken(liveCard.id, media.id, null); editingDate = false }) { Text("Clear") }
                            }
                            OutlinedButton(onClick = { editingDate = false }) { Text("Cancel") }
                        }
                    } else {
                        val lbl = liveFacts?.taken?.let { PhotoInfo.takenLabel(it) }
                        if (lbl != null) {
                            Text(lbl.day, fontSize = 14.sp, fontWeight = FontWeight.Medium, color = Theme.text)
                            Text(listOfNotNull(lbl.time, lbl.zone).joinToString(" · "), fontSize = 12.sp, color = Theme.muted)
                        } else {
                            val fmt = DateFormat.getDateTimeInstance(DateFormat.FULL, DateFormat.SHORT)
                            Text(fmt.format(java.util.Date(liveCard.createdAt)), fontSize = 14.sp, color = Theme.text)
                            Text("From entry creation date", fontSize = 12.sp, color = Theme.muted)
                        }
                    }
                }

                Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    Text(if (isVideo) "Video" else "Photo", fontSize = 12.sp, fontWeight = FontWeight.SemiBold, color = Theme.muted)
                    val orig = liveFacts?.original
                    val fw = liveFacts?.width
                    val fh = liveFacts?.height
                    when {
                        orig != null -> {
                            val parts = mutableListOf<String>()
                            val ow = orig.width
                            val oh = orig.height
                            if (ow != null && oh != null) {
                                val mp = PhotoInfo.megapixels(ow, oh)
                                parts.add(if (mp.isNotEmpty()) "$ow × $oh ($mp)" else "$ow × $oh")
                            }
                            parts.add(PhotoInfo.fileSize(orig.size))
                            val ext = extensionLabel(orig.name)
                            if (ext != "File") parts.add(ext)
                            InfoRow(Icons.Outlined.Description, orig.name, parts.joinToString(" · "))
                        }
                        media is Doc.Media.Video -> {
                            val vw = media.file.width
                            val vh = media.file.height
                            val dims = if (vw != null && vh != null) "${vw.toInt()} × ${vh.toInt()}" else null
                            val dur = media.file.duration?.let { Doc.clipLength(it) }
                            val sz = media.file.size?.let { PhotoInfo.fileSize(it) }
                            InfoRow(Icons.Outlined.Videocam, media.file.name, listOfNotNull(dims, dur, sz).joinToString(" · "))
                        }
                        fw != null && fh != null -> {
                            val mp = PhotoInfo.megapixels(fw, fh)
                            InfoRow(Icons.Outlined.Photo, "$fw × $fh", mp)
                        }
                    }
                    liveFacts?.motion?.let { m ->
                        val dur = m.duration?.let { "%.1fs".format(it) }
                        InfoRow(Icons.Outlined.PlayCircle, "Live Photo", listOfNotNull(dur, PhotoInfo.fileSize(m.size)).joinToString(" · "))
                    }
                }

                liveFacts?.camera?.let { camera ->
                    Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                        Text("Camera", fontSize = 12.sp, fontWeight = FontWeight.SemiBold, color = Theme.muted)
                        val name = PhotoInfo.cameraName(camera)
                        val exp = PhotoInfo.exposureLine(camera)
                        if (name != null) {
                            InfoRow(Icons.Outlined.CameraAlt, name, listOfNotNull(camera.lens, exp.takeIf { it.isNotEmpty() }).joinToString("\n"))
                        } else if (exp.isNotEmpty()) {
                            InfoRow(Icons.Outlined.CameraAlt, exp, camera.lens ?: "")
                        }
                    }
                }

                // Where it was taken: this account's own record, or what its uploader shares.
                val known = model.photoPlaces[media.id]
                val place = model.placeOfPhoto(media.id, liveFacts)
                val canPlace = canEdit && (known?.mine != false)
                var placing by remember { mutableStateOf(false) }
                if (place != null || canPlace) Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    val uriHandler = androidx.compose.ui.platform.LocalUriHandler.current
                    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                        Text("Location", fontSize = 12.sp, fontWeight = FontWeight.SemiBold, color = Theme.muted)
                        Spacer(Modifier.weight(1f))
                        if (canPlace) Text(if (place == null) "Add" else "Edit", Modifier.clickable { placing = true }, fontSize = 13.sp, fontWeight = FontWeight.SemiBold, color = Theme.accent)
                    }
                    if (place == null) InfoRow(Icons.Outlined.Place, "No location", "")
                    else {
                        val town = PlaceNames.name(place)
                        val who = known?.let { if (it.mine) "Only visible to you unless shared in space settings" else "Shared by uploader" }
                        InfoRow(Icons.Outlined.Place, town ?: place.coordsLabel, listOfNotNull(place.coordsLabel.takeIf { town != null }, who).joinToString("\n"))
                        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            OutlinedButton(onClick = { dismiss(); closeViewer(); model.showOnMap(place, liveCard.id, media.id) }, modifier = Modifier.weight(1f)) { Text("Show on map") }
                            OutlinedButton(onClick = { runCatching { uriHandler.openUri(place.googleMapsUrl) } }, modifier = Modifier.weight(1f)) { Text("Google Maps") }
                        }
                    }
                }
                if (placing) PlacePicker(if (isVideo) "shot" else "taken", place, { placing = false }) { model.savePlaceOfPhoto(media.id, liveCard, it) }

                // On-device detected People in this photo
                val photoPeople = dev.notesapp.core.PhotoPeople.peopleInPhoto(PhotoPeopleStore.data, media.id, model.unlockedVaultIds())
                if (photoPeople.isNotEmpty()) {
                    Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                        Text("People", fontSize = 12.sp, fontWeight = FontWeight.SemiBold, color = Theme.muted)
                        FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                            for ((face, person) in photoPeople) {
                                Row(
                                    Modifier
                                        .clip(RoundedCornerShape(50))
                                        .background(Theme.sunken)
                                        .border(1.dp, Theme.line, RoundedCornerShape(50))
                                        .padding(start = 4.dp, end = 6.dp, top = 3.dp, bottom = 3.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                                ) {
                                    Row(
                                        Modifier.clickable {
                                            dismiss()
                                            closeViewer()
                                            model.page = Page.Photos(personId = person.id)
                                        },
                                        verticalAlignment = Alignment.CenterVertically,
                                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                                    ) {
                                        FaceAvatar(face.avatar, 24.dp)
                                        Text(person.name.ifBlank { "Unnamed" }, fontSize = 13.sp, color = Theme.text)
                                    }
                                    Icon(
                                        Icons.Outlined.Close,
                                        "Not this person",
                                        Modifier.size(16.dp).clickable {
                                            PhotoPeopleStore.removeFace(face.id)
                                            model.say("Removed from this person")
                                        },
                                        tint = Theme.muted,
                                    )
                                }
                            }
                        }
                    }
                }

                // Recognized contents & OCR (photo_vision)
                val photoVault = model.vault(liveCard.vaultId)
                val ocrBlocked = photoVault?.allowsPhotoOcr != true
                val recognized = if (ocrBlocked) null else model.photoVision[media.id]
                val scanTargetId = when (media) {
                    is Doc.Media.Photo -> PhotoMeta.displayPhotoId(media.id, liveFacts)
                    is Doc.Media.Video -> media.file.poster ?: ""
                }
                val canScan = canEdit && !ocrBlocked && scanTargetId.isNotEmpty()
                Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                        Text(if (isVideo) "In this video" else "In this photo", fontSize = 12.sp, fontWeight = FontWeight.SemiBold, color = Theme.muted)
                        Spacer(Modifier.weight(1f))
                        if (canScan) {
                            Text(
                                when {
                                    scanningVision -> "Scanning…"
                                    recognized != null -> "Rescan"
                                    else -> "Scan"
                                },
                                fontSize = 13.sp,
                                fontWeight = FontWeight.SemiBold,
                                color = if (scanningVision) Theme.muted else Theme.accent,
                                modifier = Modifier.clickable(enabled = !scanningVision) {
                                    scanningVision = true
                                    val force = recognized != null
                                    model.scope.launch {
                                        try {
                                            val raw = Attachments.data(scanTargetId, model)
                                            if (raw == null) {
                                                model.say("Photo is not loaded on this device yet.")
                                            } else {
                                                model.scanPhotoVision(media.id, liveCard.vaultId, raw, force = force)?.let { model.say(it) }
                                            }
                                        } finally {
                                            scanningVision = false
                                        }
                                    }
                                },
                            )
                        }
                    }
                    when {
                        ocrBlocked -> Text(
                            if (photoVault?.isEncrypted == true) "Photos in encrypted spaces aren’t scanned."
                            else "Photo search & OCR is turned off for this space.",
                            fontSize = 13.sp,
                            color = Theme.muted,
                        )
                        recognized != null -> {
                            val summary = recognized.summary.trim()
                            if (summary.isNotEmpty()) Text(summary, fontSize = 14.sp, color = Theme.text)
                            if (recognized.labels.isNotEmpty()) {
                                FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                                    for (label in recognized.labels) {
                                        Box(
                                            Modifier
                                                .clip(RoundedCornerShape(50))
                                                .background(Theme.sunken)
                                                .clickable { onSearchLabel(label) }
                                                .padding(horizontal = 10.dp, vertical = 4.dp),
                                        ) {
                                            Text(label, fontSize = 12.sp, color = Theme.text)
                                        }
                                    }
                                }
                            }
                            val ocr = recognized.ocr.trim()
                            if (ocr.isNotEmpty()) {
                                Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                                    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                                        Text("Text in photo", fontSize = 12.sp, fontWeight = FontWeight.SemiBold, color = Theme.muted)
                                        Spacer(Modifier.weight(1f))
                                        TextButton(onClick = {
                                            copyToClipboard(context, ocr, "Text in photo")
                                            model.say("Text copied")
                                        }) {
                                            Text("Copy", fontSize = 12.sp)
                                        }
                                    }
                                    Text(
                                        ocr,
                                        fontSize = 12.sp,
                                        color = Theme.text,
                                        modifier = Modifier.fillMaxWidth().clip(RoundedCornerShape(8.dp)).background(Theme.sunken).padding(10.dp),
                                    )
                                }
                            }
                        }
                        else -> Text("Not scanned for search yet.", fontSize = 13.sp, color = Theme.muted)
                    }
                }

                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text("Where", fontSize = 12.sp, fontWeight = FontWeight.SemiBold, color = Theme.muted)
                    model.vault(liveCard.vaultId)?.name?.let { Text(it, fontSize = 14.sp, fontWeight = FontWeight.Medium, color = Theme.text) }
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        OutlinedButton(onClick = openEntry) { Text("Open entry") }
                        OutlinedButton(onClick = showInSpace) { Text("Show in journal") }
                    }
                }
                }

                HorizontalDivider(color = Theme.line)
                Row(
                    Modifier.fillMaxWidth().padding(horizontal = 20.dp, vertical = 12.dp),
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    if (!isVideo) {
                        OutlinedButton(
                            onClick = { model.scope.launch { copyPhotoToClipboard(context, media.id, liveFacts, model) } },
                            modifier = Modifier.weight(1f),
                        ) { Text("Copy photo", maxLines = 1, overflow = TextOverflow.Ellipsis) }
                    }
                    Button(
                        onClick = {
                            model.scope.launch {
                                val fallbackName = if (media is Doc.Media.Video) media.file.name else "Photo-${media.id.take(8)}.jpg"
                                val fallbackMime = if (media is Doc.Media.Video) (media.file.mime ?: "video/mp4") else "image/jpeg"
                                saveMediaAttachment(context, media.id, liveFacts, fallbackName, fallbackMime, model)
                            }
                        },
                        modifier = Modifier.weight(1f),
                    ) {
                        Icon(Icons.Outlined.Download, null, Modifier.size(18.dp))
                        Spacer(Modifier.width(6.dp))
                        Text(
                            when {
                                liveFacts?.original != null -> "Download original"
                                isVideo -> "Download video"
                                else -> "Download photo"
                            },
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun InfoRow(icon: androidx.compose.ui.graphics.vector.ImageVector, title: String, detail: String) {
    Row(horizontalArrangement = Arrangement.spacedBy(10.dp), verticalAlignment = Alignment.Top) {
        Icon(icon, null, Modifier.padding(top = 2.dp).size(18.dp), tint = Theme.muted)
        Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Text(title, fontSize = 14.sp, color = Theme.text)
            if (detail.isNotEmpty()) Text(detail, fontSize = 12.sp, color = Theme.muted)
        }
    }
}

/** Whether a photo in the viewer is a feed post's, still on its site: its ID is its address. */
private fun isWebPhoto(id: String) = id.startsWith("https://") || id.startsWith("http://")

private suspend fun viewerBitmap(id: String, model: AppModel, edge: Int, proxy: Boolean): Bitmap? =
    if (isWebPhoto(id)) FeedRemoteImages.load(id, model.api, proxyOnError = true, allowProxy = proxy, maxDim = edge)?.asAndroidBitmap()
    else Attachments.bitmap(id, model, edge)

/** How far a photo in the viewer is zoomed, and what part shows: its edges never come further in than the screen's. */
@Stable
internal class PhotoZoom {
    var scale by mutableFloatStateOf(1f)
        private set
    var offset by mutableStateOf(Offset.Zero)
        private set
    var size = IntSize.Zero

    fun by(zoom: Float, pan: Offset) {
        val next = (scale * zoom).coerceIn(1f, 5f)
        offset = within(offset * (next / scale) + pan, next)
        scale = next
    }

    /** A double tap: closer, to where it was, or back to the whole photo. */
    fun toggle(at: Offset) {
        if (scale > 1f) return reset()
        offset = within((Offset(size.width / 2f, size.height / 2f) - at) * (DOUBLE_TAP - 1f), DOUBLE_TAP)
        scale = DOUBLE_TAP
    }

    fun reset() {
        scale = 1f
        offset = Offset.Zero
    }

    private fun within(to: Offset, scale: Float): Offset {
        val x = size.width * (scale - 1f) / 2f
        val y = size.height * (scale - 1f) / 2f
        return Offset(to.x.coerceIn(-x, x), to.y.coerceIn(-y, y))
    }

    private companion object {
        const val DOUBLE_TAP = 2.5f
    }
}

@Composable
private fun MediaPage(
    media: Doc.Media,
    facts: dev.notesapp.core.PhotoFacts?,
    vaultId: String,
    isCurrent: Boolean = true,
    proxy: Boolean = false,
    liveReplayToken: Int = 0,
    onLivePlaying: (Boolean) -> Unit = {},
) {
    val model = LocalModel.current
    Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
        when (media) {
            is Doc.Media.Photo -> {
                val displayId = PhotoMeta.displayPhotoId(media.id, facts)
                val zoom = remember(media.id) { PhotoZoom() }
                var loadOriginal by remember(media.id) { mutableStateOf(false) }
                val motion = if (facts?.edited == null) facts?.motion else null
                var playMotion by remember(media.id) { mutableStateOf(motion != null && isCurrent) }
                val motionFile by produceState<File?>(null, motion?.id, playMotion) {
                    if (playMotion && motion != null) value = Attachments.fileFor(motion.id, "live.mp4", model)
                }
                LaunchedEffect(isCurrent, media.id) {
                    if (!isCurrent) zoom.reset()
                    playMotion = isCurrent && motion != null && zoom.scale <= 1f
                }
                LaunchedEffect(liveReplayToken) {
                    if (liveReplayToken > 0 && isCurrent && motion != null) {
                        zoom.reset()
                        playMotion = !playMotion
                    }
                }
                LaunchedEffect(playMotion) { onLivePlaying(playMotion && motionFile != null) }
                var missing by remember(displayId) { mutableStateOf(false) }
                val baseImage by produceState<Bitmap?>(null, displayId) {
                    value = viewerBitmap(displayId, model, 2048, proxy)
                    missing = value == null
                }
                val origId = if (facts?.edited == null) facts?.original?.id else null
                val origImage by produceState<Bitmap?>(null, origId, loadOriginal) {
                    if (loadOriginal && origId != null) value = Attachments.bitmap(origId, model, 4096)
                }
                LaunchedEffect(zoom.scale) {
                    if (zoom.scale > 1f) playMotion = false
                    if (zoom.scale > 1.2f && origId != null) loadOriginal = true
                }
                val state = rememberTransformableState { by, pan, _ -> zoom.by(by, pan) }
                val mf = motionFile
                if (playMotion && mf != null && zoom.scale <= 1f) {
                    AndroidView(
                        { c ->
                            VideoView(c).apply {
                                setVideoPath(mf.path)
                                setOnCompletionListener { playMotion = false }
                                setOnErrorListener { _, _, _ -> playMotion = false; true }
                                setOnClickListener { playMotion = false }
                                start()
                            }
                        },
                        Modifier.fillMaxSize(),
                        onRelease = { it.stopPlayback() },
                    )
                } else {
                    val b = origImage ?: baseImage
                    if (b == null && missing) Text("This photo can’t be loaded now.", color = Color.White.copy(alpha = 0.8f), fontSize = 14.sp)
                    else if (b == null) CircularProgressIndicator(color = Color.White)
                    else Image(
                        b.asImageBitmap(), "Photo",
                        Modifier.fillMaxSize().onSizeChanged { zoom.size = it }.transformable(state, canPan = { zoom.scale > 1f })
                            .pointerInput(zoom) { detectTapGestures(onDoubleTap = zoom::toggle) }
                            .graphicsLayer(scaleX = zoom.scale, scaleY = zoom.scale, translationX = zoom.offset.x, translationY = zoom.offset.y),
                        contentScale = ContentScale.Fit,
                    )
                }
            }
            is Doc.Media.Video -> {
                val file by produceState<File?>(null, media.id) { value = Attachments.fileFor(media.file.id, media.file.name, model) }
                val f = file
                if (f == null) CircularProgressIndicator(color = Color.White)
                else {
                    var wasCurrent by remember(f.path) { mutableStateOf(isCurrent) }
                    AndroidView(
                        factory = { c ->
                            VideoView(c).apply {
                                setMediaController(MediaController(c).also { it.setAnchorView(this) })
                                setVideoPath(f.path)
                                if (isCurrent) start()
                            }
                        },
                        modifier = Modifier.fillMaxSize(),
                        update = { vv ->
                            if (isCurrent != wasCurrent) {
                                wasCurrent = isCurrent
                                if (isCurrent) {
                                    if (!vv.isPlaying) vv.start()
                                } else {
                                    if (vv.isPlaying) vv.pause()
                                }
                            }
                        },
                        onRelease = { it.stopPlayback() },
                    )
                }
            }
        }
    }
}

/** A photo or file added to the box, before it's saved, with an × to take it out. */
@Composable
fun AttachedThumb(node: JsonElement, vaultId: String, remove: () -> Unit) {
    Box {
        val id = node["attrs"]["id"].str
        if (node["type"].str == "photo" && id != null) PhotoThumb(Doc.Media.Photo(id), vaultId, 56.dp)
        else {
            val mime = node["attrs"]["mime"].str ?: ""
            Column(Modifier.size(width = 76.dp, height = 56.dp).clip(RoundedCornerShape(6.dp)).background(Theme.sunken).padding(4.dp), horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.Center) {
                Icon(fileIcon(mime), null, Modifier.size(18.dp), tint = Theme.text)
                Text(node["attrs"]["name"].str ?: "File", fontSize = 10.sp, maxLines = 1, color = Theme.text)
            }
        }
        Icon(Icons.Outlined.Cancel, "Take it out", Modifier.align(Alignment.TopEnd).padding(2.dp).size(18.dp).clip(RoundedCornerShape(50)).background(Color.Black.copy(alpha = 0.5f)).clickable(onClick = remove), tint = Color.White)
    }
}

/**
 * Photos, videos and files taken out of every entry, at the top of the Trash, as the web's: each with the entry it was
 * in and the days left before it's deleted, to Google Drive's trash, to put back or delete for good. A video's still goes
 * where the video goes, so it isn't listed on its own. `vaultId` narrows it to one vault.
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun TrashedAttachments(vaultId: String? = null) {
    val model = LocalModel.current
    val all = AttachmentKeeper.trash.value
    var confirming by remember { mutableStateOf<StoredAttachment?>(null) }
    val items = all.filter { it.vault_id !in model.lockedVaults && (vaultId == null || it.vault_id == vaultId) && !it.id.endsWith("-poster") }
    val shown = items.filter { !it.isFile || it.mime.startsWith("video/") } + items.filter { it.isFile && !it.mime.startsWith("video/") }
    if (shown.isEmpty()) return
    Column(Modifier.padding(bottom = 12.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
        Text("Photos and files", fontWeight = FontWeight.SemiBold, color = Theme.text, fontSize = 17.sp)
        Text("Taken out of their entries. Each is deleted ${StoredAttachment.TRASH_DAYS} days after. Google Drive then keeps it in its own trash for 30 days.", fontSize = 13.sp, color = Theme.muted)
        BoxWithConstraints(Modifier.fillMaxWidth()) {
            val cols = if (maxWidth < 480.dp) 2 else maxOf(2, ((maxWidth.value + 12f) / 172f).toInt())
            Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(14.dp)) {
                for (rowItems in shown.chunked(cols)) {
                    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                        for (a in rowItems) Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
                            Box(Modifier.fillMaxWidth().height(110.dp).clip(RoundedCornerShape(8.dp)).background(Theme.sunken)) {
                                when {
                                    a.mime.startsWith("video/") -> {
                                        val videoMedia = Doc.Media.Video(
                                            Doc.FileInfo(
                                                id = a.id,
                                                name = a.name ?: "video.mp4",
                                                mime = a.mime,
                                                size = a.size,
                                                poster = Doc.posterId(a.id),
                                                duration = a.duration,
                                            ),
                                        )
                                        FillThumb(videoMedia, a.vault_id, Modifier.fillMaxSize())
                                    }
                                    a.isFile -> Column(Modifier.fillMaxSize().padding(horizontal = 12.dp, vertical = 10.dp)) {
                                        Box(Modifier.size(28.dp).clip(RoundedCornerShape(8.dp)).background(Theme.surface), contentAlignment = Alignment.Center) { Icon(fileIcon(a.mime), null, Modifier.size(16.dp), tint = Theme.muted) }
                                        Spacer(Modifier.weight(1f))
                                        Text(a.name ?: "File", maxLines = 2, fontSize = 14.sp, fontWeight = FontWeight.SemiBold, color = Theme.text)
                                        Text(fileDetail(a.size, a.name ?: ""), fontSize = 12.sp, color = Theme.muted)
                                    }
                                    else -> FillThumb(Doc.Media.Photo(a.id), a.vault_id, Modifier.fillMaxSize())
                                }
                            }
                            Text(a.trashed_from?.let { model.card(it) }?.let { "From “${it.displayTitle}”" } ?: "From an entry", fontSize = 13.sp, fontWeight = FontWeight.SemiBold, maxLines = 1, overflow = TextOverflow.Ellipsis, color = Theme.text)
                            val left = a.daysLeft(System.currentTimeMillis())
                            Text(
                                when (left) {
                                    0 -> "Deleted at the next check"
                                    1 -> "1 day left"
                                    else -> "$left days left"
                                },
                                fontSize = 12.sp,
                                color = Theme.muted,
                            )
                            if (model.vault(a.vault_id)?.let { it.role != "viewer" } == true) Row(verticalAlignment = Alignment.CenterVertically) {
                                OutlinedButton(onClick = { AttachmentKeeper.putBack(a, model) }) { Text("Restore", fontSize = 13.sp) }
                                Icon(Icons.Outlined.Delete, "Delete for good", Modifier.padding(start = 4.dp).size(20.dp).clickable { confirming = a }, tint = Theme.muted)
                            }
                        }
                        repeat(cols - rowItems.size) { Spacer(Modifier.weight(1f)) }
                    }
                }
            }
        }
    }
    confirming?.let { a ->
        AlertDialog(
            onDismissRequest = { confirming = null },
            title = { Text("Delete it for good?") },
            text = { Text("It can't be put back here. Google Drive keeps it in its own trash for 30 days.") },
            confirmButton = { TextButton(onClick = { confirming = null; AttachmentKeeper.deleteForGood(a, model) }) { Text("Delete for good", color = Theme.alert) } },
            dismissButton = { TextButton(onClick = { confirming = null }) { Text("Cancel") } },
        )
    }
}

/** The icon a file is shown with, the same everywhere it shows. */
private fun fileIcon(mime: String?): androidx.compose.ui.graphics.vector.ImageVector {
    val m = mime.orEmpty()
    return when {
        m.startsWith("video/") -> Icons.Outlined.Movie
        m.startsWith("audio/") -> Icons.Outlined.GraphicEq
        m.startsWith("image/") -> Icons.Outlined.Photo
        m == "application/pdf" -> Icons.Outlined.PictureAsPdf
        m.contains("zip") -> Icons.Outlined.FolderZip
        m.contains("sheet") || m.contains("excel") || m.contains("csv") -> Icons.Outlined.TableChart
        else -> Icons.Outlined.Description
    }
}

/**
 * One staged photo or video waiting in the Telegram/WhatsApp-style Send Media sheet before upload. Only where it is and a
 * small picture of it are held: it's read as it's added (`addStaged`), as a hundred at once don't fit in memory.
 */
data class StagedMediaDraft(
    val id: String = java.util.UUID.randomUUID().toString(),
    val uri: android.net.Uri,
    val size: Long,
    val name: String,
    val mime: String,
    val isVideo: Boolean,
    val preview: Bitmap? = null,
    val caption: String = "",
    val motionVideo: Pair<android.net.Uri, String>? = null,
)

/** Pairs Apple Live Photo still + `.MOV`/`.MP4` drafts sharing a lowercase basename. */
fun pairStagedDrafts(drafts: List<StagedMediaDraft>): List<StagedMediaDraft> =
    dev.notesapp.core.MotionPhoto.pairLivePhotos(
        drafts,
        nameOf = { it.name },
        isImage = { !it.isVideo },
        isVideo = { it.isVideo },
        sizeOf = { it.size.coerceAtMost(Int.MAX_VALUE.toLong()).toInt() },
    ).map { (item, motion) ->
        if (motion != null) item.copy(motionVideo = motion.uri to motion.mime) else item
    }

private suspend fun decodePreviewBitmap(data: ByteArray): Bitmap? = withContext(Dispatchers.Default) {
    runCatching {
        val opts = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        BitmapFactory.decodeByteArray(data, 0, data.size, opts)
        val longest = maxOf(opts.outWidth, opts.outHeight)
        var sample = 1
        while (longest / sample > 1200) sample *= 2
        BitmapFactory.decodeByteArray(data, 0, data.size, BitmapFactory.Options().apply { inSampleSize = sample })
    }.getOrNull()
}

/** A picture at `uri`, no longer than `edge` on either side, read without holding the file. */
private suspend fun decodeUriBitmap(context: android.content.Context, uri: android.net.Uri, edge: Int): Bitmap? = withContext(Dispatchers.IO) {
    runCatching {
        fun decode(opts: BitmapFactory.Options) = context.contentResolver.openInputStream(uri)?.use { BitmapFactory.decodeStream(it, null, opts) }
        val opts = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        decode(opts)
        if (opts.outWidth > 0 && opts.outHeight > 0) {
            var sample = 1
            while (maxOf(opts.outWidth, opts.outHeight) / sample > edge) sample *= 2
            return@runCatching decode(BitmapFactory.Options().apply { inSampleSize = sample })
        }
        val raw = context.contentResolver.openInputStream(uri)?.use { it.readBounded(Attachments.MAX_IN_MEMORY_IMAGE_BYTES) } ?: return@runCatching null
        val preview = RawPreview.extract(raw) ?: return@runCatching null
        Attachments.decodeScaled(preview.jpeg, edge, software = true)
    }.getOrNull()
}

/** Adds a staged photo or video to a space, reading it now; one too big is refused before it's read. */
suspend fun addStaged(context: android.content.Context, draft: StagedMediaDraft, vaultId: String, model: AppModel, skipVision: Boolean = false): kotlinx.serialization.json.JsonElement {
    val cap = if (draft.isVideo) Attachments.MAX_IN_MEMORY_VIDEO_BYTES else Attachments.MAX_IN_MEMORY_IMAGE_BYTES
    suspend fun read(uri: android.net.Uri, maxBytes: Int) = withContext(Dispatchers.IO) {
        context.contentResolver.openInputStream(uri)?.use { it.readBounded(maxBytes) }
    }
    if (draft.size > cap) {
        val kind = if (draft.isVideo) "Videos" else "Photos"
        error("${draft.name} is ${Attachments.size(draft.size)}. $kind can be up to ${Attachments.size(cap.toLong())}.")
    }
    val data = read(draft.uri, cap) ?: error("${draft.name} is too large or couldn't be read.")
    if (draft.isVideo) return Attachments.addVideo(data, draft.name, draft.mime, vaultId, model, skipVision = skipVision)
    val motion = draft.motionVideo?.let { (uri, mime) -> (read(uri, Attachments.MAX_IN_MEMORY_VIDEO_BYTES) ?: error("${draft.name} couldn't be read.")) to mime }
    return Attachments.addPhoto(data, vaultId, model, fileName = draft.name, skipVision = skipVision, motionVideo = motion)
}

/** Resolves a content URI's MIME type, falling back to the filename/URI extension when ContentResolver returns null or octet-stream. */
internal fun resolveUriMime(context: android.content.Context, uri: android.net.Uri, displayName: String? = null): String {
    val resolver = context.contentResolver
    val direct = resolver.getType(uri)?.takeIf { it.isNotBlank() && it != "application/octet-stream" }
    if (direct != null) return direct
    val candidate = displayName ?: runCatching {
        resolver.query(uri, arrayOf(android.provider.OpenableColumns.DISPLAY_NAME), null, null, null)?.use { c ->
            if (c.moveToFirst() && !c.isNull(0)) c.getString(0) else null
        }
    }.getOrNull() ?: uri.lastPathSegment
    val ext = candidate?.substringAfterLast('.', "")?.lowercase()?.takeIf { it.isNotEmpty() && it.length <= 8 }
    if (ext != null) {
        RawPreview.rawMime(name = candidate)?.let { return it }
        android.webkit.MimeTypeMap.getSingleton().getMimeTypeFromExtension(ext)?.let { return it }
    }
    return resolver.getType(uri) ?: "application/octet-stream"
}

/** Whether a MIME type is a raster photo, camera RAW, or video handled by the visual Send Media sheet. */
internal fun isVisualMediaMime(mime: String): Boolean =
    mime.startsWith("video/") || (mime.startsWith("image/") && mime != "image/svg+xml") || RawPreview.isRawMimeOrName(mime)

/**
 * The photo or video at `uri`, to stage; null for anything else. One picked stays readable while the app runs. With
 * `copy`, for one pasted or from the keyboard, which may not, it's kept in the app's cache, for a day at most.
 */
suspend fun readVisualUri(context: android.content.Context, uri: android.net.Uri, caption: String = "", copy: Boolean = false): StagedMediaDraft? {
    return withContext(Dispatchers.IO) {
        val resolver = context.contentResolver
        val mime = resolveUriMime(context, uri)
        val isVideo = mime.startsWith("video/")
        val isImage = (mime.startsWith("image/") && mime != "image/svg+xml") || RawPreview.isRawMimeOrName(mime)
        if (!isVideo && !isImage) return@withContext null
        fun <T> column(name: String, get: (android.database.Cursor) -> T): T? = runCatching {
            resolver.query(uri, arrayOf(name), null, null, null)?.use { c -> if (c.moveToFirst() && !c.isNull(0)) get(c) else null }
        }.getOrNull()
        val name = column(android.provider.OpenableColumns.DISPLAY_NAME) { it.getString(0) } ?: if (isVideo) "Video.mp4" else "Photo.jpg"
        val kept = if (!copy) null else runCatching {
            val folder = File(context.cacheDir, "staged").apply { mkdirs() }
            folder.listFiles()?.forEach { if (System.currentTimeMillis() - it.lastModified() > 86_400_000) it.delete() }
            File(folder, java.util.UUID.randomUUID().toString()).also { f ->
                val input = resolver.openInputStream(uri) ?: error("Can't open $uri")
                input.use { from -> f.outputStream().use { from.copyTo(it) } }
            }
        }.getOrNull() ?: return@withContext null
        val at = kept?.let { android.net.Uri.fromFile(it) } ?: uri
        val size = kept?.length() ?: column(android.provider.OpenableColumns.SIZE) { it.getLong(0) }
            ?: runCatching { resolver.openFileDescriptor(uri, "r")?.use { it.statSize } }.getOrNull()?.takeIf { it >= 0 } ?: return@withContext null
        StagedMediaDraft(uri = at, size = size, name = name, mime = mime, isVideo = isVideo, preview = if (isVideo) null else decodeUriBitmap(context, at, 320), caption = caption)
    }
}

/**
 * Telegram/WhatsApp-style Send Media dialog on Android: previews picked/pasted photos and videos with swipeable pager,
 * thumbnail filmstrip, add/remove controls, and individual per-photo captions before sending as pure media entries.
 */
data class MediaSendOptions(
    val viewOnce: Boolean = false,
    val silent: Boolean = false,
    val disappearSeconds: Int = 0,
)

@Composable
fun MediaSendSheet(
    items: List<StagedMediaDraft>,
    sending: Boolean,
    progress: Pair<Int, Int>?,
    initialOptions: MediaSendOptions = MediaSendOptions(),
    onUpdate: (List<StagedMediaDraft>) -> Unit,
    onSend: (List<StagedMediaDraft>, MediaSendOptions) -> Unit,
    onCancel: () -> Unit,
) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    var active by remember { mutableStateOf(0) }
    var viewOnce by remember { mutableStateOf(initialOptions.viewOnce) }
    var silent by remember { mutableStateOf(initialOptions.silent) }
    var disappearSeconds by remember { mutableStateOf(initialOptions.disappearSeconds) }
    var timerMenuOpen by remember { mutableStateOf(false) }
    val idx = active.coerceIn(0, maxOf(0, items.size - 1))
    val addMore = androidx.activity.compose.rememberLauncherForActivityResult(
        androidx.activity.result.contract.ActivityResultContracts.PickMultipleVisualMedia(),
    ) { uris ->
        if (uris.isEmpty()) return@rememberLauncherForActivityResult
        scope.launch {
            val added = pairStagedDrafts(uris.mapNotNull { readVisualUri(context, it) })
            if (added.isNotEmpty()) {
                onUpdate(items + added)
                active = items.size
            }
        }
    }

    val videos = items.count { it.isVideo }
    val photos = items.size - videos
    fun plural(n: Int, one: String) = if (n == 1) "1 $one" else "$n ${one}s"
    val title = when {
        items.size == 1 -> if (videos == 1) "Send video" else "Send photo"
        photos > 0 && videos > 0 -> "Send ${plural(photos, "photo")} and ${plural(videos, "video")}"
        videos > 0 -> "Send ${plural(videos, "video")}"
        else -> "Send ${plural(photos, "photo")}"
    }
    val captionedCount = items.count { it.caption.trim().isNotEmpty() }

    Dialog(
        onDismissRequest = { if (!sending) onCancel() },
        properties = DialogProperties(usePlatformDefaultWidth = false),
    ) {
        Surface(
            modifier = Modifier.fillMaxWidth(0.95f).widthIn(max = 520.dp),
            shape = RoundedCornerShape(18.dp),
            color = Theme.bg,
        ) {
            Column(Modifier.fillMaxWidth()) {
                Row(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 12.dp), verticalAlignment = Alignment.CenterVertically) {
                    Column(Modifier.weight(1f)) {
                        Text(title, fontWeight = FontWeight.SemiBold, fontSize = 17.sp, color = Theme.text)
                        if (items.size > 1 && captionedCount > 0) {
                            Text(if (captionedCount == 1) "1 caption" else "$captionedCount captions", fontSize = 12.sp, color = Theme.muted)
                        }
                    }
                    TextButton(onClick = onCancel, enabled = !sending) { Text("Cancel") }
                }
                HorizontalDivider(color = Theme.line)

                val current = items.getOrNull(idx)
                if (current != null) {
                    Box(
                        Modifier.fillMaxWidth().weight(1f, fill = false).heightIn(min = 96.dp, max = 260.dp).fillMaxHeight().background(Color.Black.copy(alpha = 0.08f)),
                        contentAlignment = Alignment.Center,
                    ) {
                        if (current.isVideo) {
                            Column(horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(6.dp)) {
                                Icon(Icons.Outlined.Movie, null, Modifier.size(44.dp), tint = Theme.muted)
                                Text(current.name, fontSize = 14.sp, fontWeight = FontWeight.Medium, color = Theme.text, maxLines = 1)
                                Text(PhotoInfo.fileSize(current.size), fontSize = 12.sp, color = Theme.muted)
                            }
                        } else if (current.preview != null) {
                            // The small one until it's read at the size it shows here.
                            val large by produceState<Bitmap?>(null, current.id) {
                                value = null
                                value = decodeUriBitmap(context, current.uri, 1200)
                            }
                            Image((large ?: current.preview).asImageBitmap(), null, Modifier.fillMaxSize().padding(8.dp), contentScale = ContentScale.Fit)
                        } else {
                            Icon(Icons.Outlined.Photo, null, Modifier.size(40.dp), tint = Theme.muted)
                        }
                        if (items.size > 1) {
                            Icon(
                                Icons.AutoMirrored.Outlined.KeyboardArrowLeft, "Previous",
                                Modifier.align(Alignment.CenterStart).padding(8.dp).size(34.dp).clip(CircleShape)
                                    .background(Color.Black.copy(alpha = 0.55f)).clickable { active = (idx - 1 + items.size) % items.size }.padding(6.dp),
                                tint = Color.White,
                            )
                            Icon(
                                Icons.AutoMirrored.Outlined.KeyboardArrowRight, "Next",
                                Modifier.align(Alignment.CenterEnd).padding(8.dp).size(34.dp).clip(CircleShape)
                                    .background(Color.Black.copy(alpha = 0.55f)).clickable { active = (idx + 1) % items.size }.padding(6.dp),
                                tint = Color.White,
                            )
                        }
                    }

                    Row(
                        Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()).padding(horizontal = 14.dp, vertical = 10.dp),
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        items.forEachIndexed { i, item ->
                            val selected = i == idx
                            val hasCap = item.caption.trim().isNotEmpty()
                            Box {
                                Box(
                                    Modifier.size(54.dp).clip(RoundedCornerShape(8.dp)).background(Theme.sunken)
                                        .border(if (selected) 2.5.dp else 1.dp, if (selected) Theme.accent else Theme.line, RoundedCornerShape(8.dp))
                                        .clickable { active = i },
                                    contentAlignment = Alignment.Center,
                                ) {
                                    if (item.preview != null) Image(item.preview.asImageBitmap(), null, Modifier.fillMaxSize(), contentScale = ContentScale.Crop)
                                    else Icon(if (item.isVideo) Icons.Outlined.Movie else Icons.Outlined.Photo, null, Modifier.size(22.dp), tint = Theme.muted)
                                    if (hasCap) {
                                        Box(Modifier.align(Alignment.BottomStart).padding(4.dp).size(7.dp).clip(CircleShape).background(Theme.accent))
                                    }
                                }
                                if (!sending) {
                                    Icon(
                                        Icons.Outlined.Cancel, "Remove",
                                        Modifier.align(Alignment.TopEnd).size(18.dp).clip(CircleShape).background(Color.Black.copy(alpha = 0.65f))
                                            .clickable {
                                                val next = items.filterIndexed { k, _ -> k != i }
                                                if (next.isEmpty()) onCancel()
                                                else {
                                                    onUpdate(next)
                                                    active = minOf(active, next.size - 1)
                                                }
                                            },
                                        tint = Color.White,
                                    )
                                }
                            }
                        }
                        if (!sending) {
                            Box(
                                Modifier.size(54.dp).clip(RoundedCornerShape(8.dp)).background(Theme.sunken)
                                    .border(1.dp, Theme.line, RoundedCornerShape(8.dp))
                                    .clickable { addMore.launch(androidx.activity.result.PickVisualMediaRequest(androidx.activity.result.contract.ActivityResultContracts.PickVisualMedia.ImageAndVideo)) },
                                contentAlignment = Alignment.Center,
                            ) {
                                Text("+", fontSize = 20.sp, fontWeight = FontWeight.SemiBold, color = Theme.muted)
                            }
                        }
                    }

                    HorizontalDivider(color = Theme.line)

                    Row(
                        Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 6.dp),
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Row(
                            Modifier
                                .clip(RoundedCornerShape(999.dp))
                                .background(if (viewOnce) Theme.accentSoft else Theme.sunken)
                                .border(1.dp, if (viewOnce) Theme.accent else Theme.line, RoundedCornerShape(999.dp))
                                .clickable(enabled = !sending) { viewOnce = !viewOnce }
                                .padding(horizontal = 10.dp, vertical = 5.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(4.dp),
                        ) {
                            Text("1× View once", fontSize = 12.sp, fontWeight = FontWeight.Medium, color = if (viewOnce) Theme.accent else Theme.muted)
                        }
                        Row(
                            Modifier
                                .clip(RoundedCornerShape(999.dp))
                                .background(if (silent) Theme.accentSoft else Theme.sunken)
                                .border(1.dp, if (silent) Theme.accent else Theme.line, RoundedCornerShape(999.dp))
                                .clickable(enabled = !sending) { silent = !silent }
                                .padding(horizontal = 10.dp, vertical = 5.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(4.dp),
                        ) {
                            Text("Silent", fontSize = 12.sp, fontWeight = FontWeight.Medium, color = if (silent) Theme.accent else Theme.muted)
                        }
                        Box {
                            val timerLabel = if (disappearSeconds > 0) "⏱ ${dev.notesapp.core.VaultChatSettings.formatDuration(disappearSeconds)}" else "Timer"
                            Row(
                                Modifier
                                    .clip(RoundedCornerShape(999.dp))
                                    .background(if (disappearSeconds > 0) Theme.accentSoft else Theme.sunken)
                                    .border(1.dp, if (disappearSeconds > 0) Theme.accent else Theme.line, RoundedCornerShape(999.dp))
                                    .clickable(enabled = !sending) { timerMenuOpen = true }
                                    .padding(horizontal = 10.dp, vertical = 5.dp),
                                verticalAlignment = Alignment.CenterVertically,
                            ) {
                                Text(timerLabel, fontSize = 12.sp, fontWeight = FontWeight.Medium, color = if (disappearSeconds > 0) Theme.accent else Theme.muted)
                            }
                            androidx.compose.material3.DropdownMenu(expanded = timerMenuOpen, onDismissRequest = { timerMenuOpen = false }, containerColor = Theme.raised) {
                                for ((sec, label) in dev.notesapp.core.VaultChatSettings.DISAPPEAR_OPTIONS) {
                                    MenuCheck(label, disappearSeconds == sec) {
                                        disappearSeconds = sec
                                        timerMenuOpen = false
                                    }
                                }
                            }
                        }
                    }

                    Row(
                        Modifier.fillMaxWidth().padding(start = 12.dp, end = 12.dp, bottom = 12.dp, top = 4.dp),
                        verticalAlignment = Alignment.Bottom,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        val placeholder = if (items.size == 1) "Add a caption…" else "Caption for ${if (current.isVideo) "video" else "photo"} ${idx + 1} of ${items.size}…"
                        OutlinedTextField(
                            value = current.caption,
                            onValueChange = { cap ->
                                onUpdate(items.mapIndexed { k, it -> if (k == idx) it.copy(caption = cap) else it })
                            },
                            placeholder = { Text(placeholder, maxLines = 1) },
                            enabled = !sending,
                            maxLines = 4,
                            modifier = Modifier.weight(1f),
                        )
                        Button(
                            onClick = {
                                if (!sending && items.isNotEmpty()) {
                                    onSend(items, MediaSendOptions(viewOnce = viewOnce, silent = silent, disappearSeconds = disappearSeconds))
                                }
                            },
                            enabled = !sending && items.isNotEmpty(),
                        ) {
                            Text(progress?.let { "${it.first}/${it.second}" } ?: if (sending) "Sending…" else "Send")
                        }
                    }
                }
            }
        }
    }
}

/** Non-destructive Photo Editor dialog on Android: rotate 90°, flip, interactive free-form & aspect-locked crop, brightness/contrast/saturation/warmth, compare original, Reset, Revert, Save. */
@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun PhotoEditorDialog(
    photoId: String,
    card: Card,
    facts: PhotoFacts?,
    dismiss: () -> Unit,
) {
    val model = LocalModel.current
    val scope = rememberCoroutineScope()
    var edit by remember(photoId) { mutableStateOf(facts?.edit ?: PhotoEdit()) }
    var aspectId by remember(photoId) { mutableStateOf("free") }
    var sourceData by remember(photoId) { mutableStateOf<ByteArray?>(null) }
    var sourceBitmap by remember(photoId) { mutableStateOf<Bitmap?>(null) }
    var previewBitmap by remember(photoId) { mutableStateOf<Bitmap?>(null) }
    var sourceAspect by remember(photoId) { mutableStateOf(1.0) }
    var comparingOriginal by remember { mutableStateOf(false) }
    var saving by remember { mutableStateOf(false) }

    val orientedAspect = if (edit.rotate == 90 || edit.rotate == 270) 1.0 / maxOf(0.01, sourceAspect) else sourceAspect
    val aspectPresets = listOf(
        Triple("free", "Free", null),
        Triple("original", "Original", orientedAspect),
        Triple("1:1", "1:1", 1.0),
        Triple("4:3", "4:3", 4.0 / 3.0),
        Triple("3:2", "3:2", 3.0 / 2.0),
        Triple("16:9", "16:9", 16.0 / 9.0),
        Triple("3:4", "3:4", 3.0 / 4.0),
    )
    val lockedAspect = aspectPresets.firstOrNull { it.first == aspectId }?.third

    LaunchedEffect(photoId) {
        val raw = facts?.original
            ?.takeUnless { RawPreview.isRawMimeOrName(it.mime, it.name) }
            ?.let { Attachments.data(it.id, model) }
            ?: Attachments.data(photoId, model)
        sourceData = raw
        if (raw != null) {
            val bmp = decodePreviewBitmap(raw)
            sourceBitmap = bmp
            if (bmp != null && bmp.height > 0) sourceAspect = bmp.width.toDouble() / bmp.height.toDouble()
        }
    }

    // Preview renders without crop so the interactive crop frame overlays the full oriented image at 60fps.
    val uncroppedEdit = remember(edit.rotate, edit.flipH, edit.brightness, edit.contrast, edit.saturation, edit.warmth) {
        edit.copy(crop = null)
    }
    LaunchedEffect(sourceData, uncroppedEdit) {
        val raw = sourceData ?: return@LaunchedEffect
        if (uncroppedEdit.isEmpty) {
            previewBitmap = sourceBitmap
            return@LaunchedEffect
        }
        kotlinx.coroutines.delay(80)
        val rendered = withContext(Dispatchers.Default) {
            Attachments.renderEditedPhoto(raw, uncroppedEdit, maxEdge = 900)?.first
        }
        if (rendered != null) {
            previewBitmap = withContext(Dispatchers.Default) {
                BitmapFactory.decodeByteArray(rendered, 0, rendered.size)
            }
        }
    }

    Dialog(
        onDismissRequest = { if (!saving) dismiss() },
        properties = DialogProperties(usePlatformDefaultWidth = false, decorFitsSystemWindows = false),
    ) {
        NotesTheme(dark = true, syncActivityBars = false) {
            Column(Modifier.fillMaxSize().background(Theme.bg).navigationBarsPadding().padding(top = statusBarTop())) {
                Row(Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 8.dp), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                    TextButton(onClick = dismiss, enabled = !saving) { Text("Cancel") }
                    Text("Edit photo", fontWeight = FontWeight.SemiBold, fontSize = 16.sp, color = Theme.text, modifier = Modifier.weight(1f))
                    if (facts?.edit != null) {
                        TextButton(onClick = { model.revertPhotoEdit(card.id, photoId); dismiss() }, enabled = !saving) { Text("Revert") }
                    }
                    TextButton(onClick = { edit = PhotoEdit(); aspectId = "free" }, enabled = !edit.isEmpty && !saving) { Text("Reset") }
                    Button(
                        onClick = {
                            val raw = sourceData ?: return@Button
                            if (saving) return@Button
                            if (edit.isEmpty) {
                                model.revertPhotoEdit(card.id, photoId)
                                dismiss()
                                return@Button
                            }
                            saving = true
                            scope.launch {
                                val rendered = withContext(Dispatchers.Default) {
                                    Attachments.renderEditedPhoto(raw, edit, maxEdge = 2048)
                                }
                                if (rendered != null) {
                                    model.savePhotoEdit(card.id, photoId, edit, rendered.first, rendered.second.first, rendered.second.second)
                                    dismiss()
                                } else {
                                    model.say("Couldn't render the edited photo.")
                                }
                                saving = false
                            }
                        },
                        enabled = !saving && sourceData != null,
                    ) { Text(if (saving) "Saving…" else "Save") }
                }
                HorizontalDivider(color = Theme.line)

                val previewPane: @Composable (Modifier) -> Unit = { paneMod ->
                    BoxWithConstraints(paneMod.background(Color.Black.copy(alpha = 0.92f)), contentAlignment = Alignment.Center) {
                        val bmp = if (comparingOriginal) sourceBitmap else (previewBitmap ?: sourceBitmap)
                        if (bmp != null && bmp.width > 0 && bmp.height > 0) {
                            val density = LocalDensity.current
                            val padPx = with(density) { 16.dp.toPx() }
                            val boxW = with(density) { maxWidth.toPx() }
                            val boxH = with(density) { maxHeight.toPx() }
                            val availW = (boxW - padPx * 2f).coerceAtLeast(1f)
                            val availH = (boxH - padPx * 2f).coerceAtLeast(1f)
                            val imgAspect = bmp.width.toFloat() / bmp.height.toFloat()
                            val fitW = if (availW / availH > imgAspect) availH * imgAspect else availW
                            val fitH = fitW / imgAspect
                            val imgLeft = (boxW - fitW) / 2f
                            val imgTop = (boxH - fitH) / 2f

                            Image(bmp.asImageBitmap(), null, Modifier.fillMaxSize().padding(16.dp), contentScale = ContentScale.Fit)

                            if (!comparingOriginal) {
                                val activeCrop = edit.crop ?: PhotoCrop.FULL
                                val latestCrop by rememberUpdatedState(activeCrop)
                                val latestOriented by rememberUpdatedState(orientedAspect)
                                val latestLocked by rememberUpdatedState(lockedAspect)
                                val touchSlopPx = with(density) { 30.dp.toPx() }
                                val handleLenPx = with(density) { 18.dp.toPx() }
                                val handleStrokePx = with(density) { 3.5.dp.toPx() }
                                val borderStrokePx = with(density) { 1.5.dp.toPx() }
                                val gridStrokePx = with(density) { 0.8.dp.toPx() }

                                Canvas(
                                    Modifier
                                        .fillMaxSize()
                                        .pointerInput(imgLeft, imgTop, fitW, fitH) {
                                            var activeHandle: CropHandle? = null
                                            var startCrop = PhotoCrop.FULL
                                            var accumX = 0f
                                            var accumY = 0f
                                            detectDragGestures(
                                                onDragStart = { pos ->
                                                    val c = latestCrop
                                                    val l = imgLeft + (c.x * fitW).toFloat()
                                                    val t = imgTop + (c.y * fitH).toFloat()
                                                    val r = imgLeft + ((c.x + c.w) * fitW).toFloat()
                                                    val b = imgTop + ((c.y + c.h) * fitH).toFloat()
                                                    val corners = listOf(
                                                        CropHandle.nw to Offset(l, t),
                                                        CropHandle.ne to Offset(r, t),
                                                        CropHandle.sw to Offset(l, b),
                                                        CropHandle.se to Offset(r, b),
                                                    )
                                                    val nearCorner = corners
                                                        .map { (h, pt) -> h to (pos - pt).getDistance() }
                                                        .filter { it.second <= touchSlopPx }
                                                        .minByOrNull { it.second }
                                                        ?.first
                                                    activeHandle = nearCorner ?: if (pos.x in l..r && pos.y in t..b) CropHandle.move else null
                                                    startCrop = c
                                                    accumX = 0f
                                                    accumY = 0f
                                                },
                                                onDragEnd = { activeHandle = null },
                                                onDragCancel = { activeHandle = null },
                                                onDrag = { change, dragAmount ->
                                                    val h = activeHandle ?: return@detectDragGestures
                                                    change.consume()
                                                    accumX += dragAmount.x
                                                    accumY += dragAmount.y
                                                    val next = startCrop.drag(
                                                        handle = h,
                                                        dx = (accumX / fitW).toDouble(),
                                                        dy = (accumY / fitH).toDouble(),
                                                        orientedAspect = latestOriented,
                                                        lockedAspect = latestLocked,
                                                    ).normalized()
                                                    edit = edit.copy(crop = next)
                                                },
                                            )
                                        },
                                ) {
                                    val l = imgLeft + (activeCrop.x * fitW).toFloat()
                                    val t = imgTop + (activeCrop.y * fitH).toFloat()
                                    val w = (activeCrop.w * fitW).toFloat()
                                    val h = (activeCrop.h * fitH).toFloat()
                                    val r = l + w
                                    val b = t + h
                                    val scrim = Color.Black.copy(alpha = 0.56f)
                                    // Four scrim strips around the crop rectangle (clamped to the image bounds).
                                    if (t > imgTop) drawRect(scrim, Offset(imgLeft, imgTop), Size(fitW, t - imgTop))
                                    if (b < imgTop + fitH) drawRect(scrim, Offset(imgLeft, b), Size(fitW, imgTop + fitH - b))
                                    if (l > imgLeft) drawRect(scrim, Offset(imgLeft, t), Size(l - imgLeft, h))
                                    if (r < imgLeft + fitW) drawRect(scrim, Offset(r, t), Size(imgLeft + fitW - r, h))

                                    // Rule-of-thirds gridlines inside the crop rectangle.
                                    val gridColor = Color.White.copy(alpha = 0.35f)
                                    for (k in 1..2) {
                                        val gx = l + w * k / 3f
                                        val gy = t + h * k / 3f
                                        drawLine(gridColor, Offset(gx, t), Offset(gx, b), strokeWidth = gridStrokePx)
                                        drawLine(gridColor, Offset(l, gy), Offset(r, gy), strokeWidth = gridStrokePx)
                                    }
                                    // Crisp outer border.
                                    drawRect(Color.White, Offset(l, t), Size(w, h), style = Stroke(width = borderStrokePx))
                                    // Bold L-shaped corner handles: each corner draws one horizontal and one vertical arm inward.
                                    val arm = minOf(handleLenPx, w / 3f, h / 3f)
                                    for ((cx, sx) in listOf(l to 1f, r to -1f)) {
                                        for ((cy, sy) in listOf(t to 1f, b to -1f)) {
                                            drawLine(Color.White, Offset(cx, cy), Offset(cx + sx * arm, cy), strokeWidth = handleStrokePx)
                                            drawLine(Color.White, Offset(cx, cy), Offset(cx, cy + sy * arm), strokeWidth = handleStrokePx)
                                        }
                                    }
                                }
                            }
                        } else {
                            CircularProgressIndicator(color = Color.White)
                        }
                        if (comparingOriginal) {
                            Text(
                                "Original", color = Color.White, fontSize = 12.sp, fontWeight = FontWeight.SemiBold,
                                modifier = Modifier.align(Alignment.TopCenter).padding(top = 10.dp)
                                    .clip(RoundedCornerShape(50)).background(Color.Black.copy(alpha = 0.65f)).padding(horizontal = 10.dp, vertical = 4.dp),
                            )
                        }
                    }
                }

                val controlsPane: @Composable (Modifier) -> Unit = { ctrlMod ->
                    Column(
                        ctrlMod.verticalScroll(rememberScrollState()).padding(vertical = 12.dp),
                        verticalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        Row(Modifier.fillMaxWidth().padding(horizontal = 16.dp), horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                            OutlinedButton(onClick = { edit = edit.copy(rotate = PhotoEdit.rotateBy(edit.rotate, -90), crop = null); aspectId = "free" }) {
                                Icon(Icons.AutoMirrored.Outlined.RotateLeft, "Rotate left", Modifier.size(18.dp))
                            }
                            OutlinedButton(onClick = { edit = edit.copy(rotate = PhotoEdit.rotateBy(edit.rotate, 90), crop = null); aspectId = "free" }) {
                                Icon(Icons.AutoMirrored.Outlined.RotateRight, "Rotate right", Modifier.size(18.dp))
                            }
                            OutlinedButton(onClick = { edit = edit.copy(flipH = !edit.flipH) }) {
                                Icon(Icons.Outlined.Flip, "Flip", Modifier.size(18.dp))
                            }
                            Spacer(Modifier.weight(1f))
                            Text(
                                if (comparingOriginal) "Original" else "Compare",
                                fontSize = 12.sp, fontWeight = FontWeight.SemiBold,
                                color = if (comparingOriginal) Theme.accent else Theme.muted,
                                modifier = Modifier.clip(RoundedCornerShape(50))
                                    .background(if (comparingOriginal) Theme.accentSoft else Theme.sunken)
                                    .clickable { comparingOriginal = !comparingOriginal }
                                    .padding(horizontal = 10.dp, vertical = 6.dp),
                            )
                        }

                        FlowRow(
                            Modifier.fillMaxWidth().padding(horizontal = 16.dp),
                            horizontalArrangement = Arrangement.spacedBy(6.dp),
                            verticalArrangement = Arrangement.spacedBy(6.dp),
                            itemVerticalAlignment = Alignment.CenterVertically,
                        ) {
                            Text("Crop", fontSize = 12.sp, fontWeight = FontWeight.SemiBold, color = Theme.muted)
                            if (edit.crop != null) {
                                Text(
                                    "Full",
                                    fontSize = 12.sp,
                                    fontWeight = FontWeight.Medium,
                                    color = Theme.text,
                                    modifier = Modifier
                                        .clip(RoundedCornerShape(50))
                                        .background(Theme.sunken)
                                        .clickable { edit = edit.copy(crop = null); aspectId = "free" }
                                        .padding(horizontal = 10.dp, vertical = 6.dp),
                                )
                            }
                            for ((id, label, ratio) in aspectPresets) {
                                val active = aspectId == id
                                Text(
                                    label,
                                    fontSize = 12.sp,
                                    fontWeight = if (active) FontWeight.SemiBold else FontWeight.Medium,
                                    color = if (active) Theme.accent else Theme.text,
                                    modifier = Modifier
                                        .clip(RoundedCornerShape(50))
                                        .background(if (active) Theme.accentSoft else Theme.sunken)
                                        .border(1.dp, if (active) Theme.accent else Theme.line, RoundedCornerShape(50))
                                        .clickable {
                                            aspectId = id
                                            if (ratio != null) {
                                                edit = edit.copy(crop = PhotoCrop.forAspect(orientedAspect, ratio).normalized())
                                            }
                                        }
                                        .padding(horizontal = 10.dp, vertical = 6.dp),
                                )
                            }
                        }

                        Column(Modifier.fillMaxWidth().padding(horizontal = 16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                            EditSliderRow("Brightness", edit.brightness) { edit = edit.copy(brightness = it) }
                            EditSliderRow("Contrast", edit.contrast) { edit = edit.copy(contrast = it) }
                            EditSliderRow("Saturation", edit.saturation) { edit = edit.copy(saturation = it) }
                            EditSliderRow("Warmth", edit.warmth) { edit = edit.copy(warmth = it) }
                        }
                    }
                }

                BoxWithConstraints(Modifier.fillMaxWidth().weight(1f)) {
                    if (maxWidth >= 700.dp) {
                        Row(Modifier.fillMaxSize()) {
                            previewPane(Modifier.weight(1f).fillMaxHeight())
                            androidx.compose.material3.VerticalDivider(color = Theme.line)
                            controlsPane(Modifier.width(340.dp).fillMaxHeight())
                        }
                    } else {
                        Column(Modifier.fillMaxSize()) {
                            previewPane(Modifier.fillMaxWidth().weight(1f))
                            controlsPane(Modifier.fillMaxWidth())
                        }
                    }
                }
            }
        }
    }
}

@OptIn(androidx.compose.material3.ExperimentalMaterial3Api::class)
@Composable
private fun EditSliderRow(label: String, value: Int, onChange: (Int) -> Unit) {
    val activeTrack = Theme.accent
    val inactiveTrack = Theme.line
    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        Text(label, fontSize = 12.sp, fontWeight = FontWeight.Medium, color = Theme.text, modifier = Modifier.width(74.dp))
        Slider(
            value = value.toFloat(),
            onValueChange = { onChange(it.toInt()) },
            valueRange = -100f..100f,
            modifier = Modifier.weight(1f),
            track = { state ->
                val fraction = ((state.value - state.valueRange.start) / (state.valueRange.endInclusive - state.valueRange.start)).coerceIn(0f, 1f)
                Canvas(Modifier.fillMaxWidth().height(16.dp)) {
                    val cy = size.height / 2f
                    val trackH = 4.dp.toPx()
                    drawLine(inactiveTrack, Offset(0f, cy), Offset(size.width, cy), strokeWidth = trackH, cap = androidx.compose.ui.graphics.StrokeCap.Round)
                    val midX = size.width * 0.5f
                    val valX = size.width * fraction
                    if (kotlin.math.abs(valX - midX) > 1f) {
                        drawLine(activeTrack, Offset(midX, cy), Offset(valX, cy), strokeWidth = trackH, cap = androidx.compose.ui.graphics.StrokeCap.Round)
                    }
                    // Subtle center tick mark at neutral 0.
                    drawLine(inactiveTrack, Offset(midX, cy - 4.dp.toPx()), Offset(midX, cy + 4.dp.toPx()), strokeWidth = 1.5.dp.toPx())
                }
            },
        )
        Text("${if (value > 0) "+" else ""}$value", fontSize = 12.sp, color = Theme.muted, modifier = Modifier.width(34.dp))
    }
}

/** Floating bottom-right Scroll to top / Scroll to bottom buttons for long library pages, offset clear of the scroll rail. */
@Composable
fun ScrollTopBottomButtons(onTop: () -> Unit, onBottom: () -> Unit, modifier: Modifier = Modifier) {
    Column(
        modifier.zIndex(11f).padding(end = 44.dp, bottom = 16.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Box(
            Modifier.size(36.dp).clip(CircleShape).background(Theme.surface).border(1.dp, Theme.line, CircleShape).clickable(onClick = onTop),
            contentAlignment = Alignment.Center,
        ) {
            Icon(Icons.Outlined.ArrowUpward, "Scroll to top", Modifier.size(18.dp), tint = Theme.text)
        }
        Box(
            Modifier.size(36.dp).clip(CircleShape).background(Theme.surface).border(1.dp, Theme.line, CircleShape).clickable(onClick = onBottom),
            contentAlignment = Alignment.Center,
        ) {
            Icon(Icons.Outlined.ArrowDownward, "Scroll to bottom", Modifier.size(18.dp), tint = Theme.text)
        }
    }
}
