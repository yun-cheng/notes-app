package dev.notesapp.app

import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.LaunchedEffect
import dev.notesapp.core.DateKey
import androidx.compose.material.icons.automirrored.outlined.KeyboardArrowRight
import androidx.compose.material.icons.automirrored.outlined.KeyboardArrowLeft
import androidx.compose.material.icons.outlined.Close
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.PaddingValues
import android.widget.MediaController
import android.widget.VideoView
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.gestures.rememberTransformableState
import androidx.compose.foundation.gestures.transformable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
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
import androidx.compose.material.icons.outlined.RotateLeft
import androidx.compose.material.icons.outlined.RotateRight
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
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.material.icons.outlined.Share
import androidx.compose.material.icons.outlined.Download
import androidx.compose.material.icons.outlined.Videocam
import androidx.compose.material.icons.outlined.PlayArrow
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.viewinterop.AndroidView
import dev.notesapp.core.Card
import dev.notesapp.core.Doc
import dev.notesapp.core.StoredAttachment
import dev.notesapp.core.get
import dev.notesapp.core.str
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonElement
import java.io.File

/** A photo, or a video's still, as a square thumbnail. */
@Composable
fun PhotoThumb(media: Doc.Media, vaultId: String, size: Dp, modifier: Modifier = Modifier) {
    val model = LocalModel.current
    val id = when (media) { is Doc.Media.Photo -> media.id; is Doc.Media.Video -> media.file.poster ?: Doc.posterId(media.file.id) }
    val px = with(androidx.compose.ui.platform.LocalDensity.current) { size.roundToPx() * 2 }
    val image by produceState<android.graphics.Bitmap?>(null, id) { value = Attachments.bitmap(id, model, maxOf(256, px)) }
    Box(modifier.size(size).clip(RoundedCornerShape(6.dp)).background(Theme.sunken), contentAlignment = Alignment.Center) {
        val b = image
        if (b != null) Image(b.asImageBitmap(), null, Modifier.fillMaxSize(), contentScale = ContentScale.Crop)
        else Icon(if (model.vault(vaultId)?.isEncrypted == true) Icons.Outlined.Lock else Icons.Outlined.Photo, null, tint = Theme.muted)
        if (media is Doc.Media.Video) {
            Icon(Icons.Outlined.PlayCircle, "Video", Modifier.size(32.dp), tint = Color.White)
            media.file.duration?.let { d ->
                Text(Doc.clipLength(d), Modifier.align(Alignment.BottomEnd).padding(4.dp).background(Color.Black.copy(alpha = 0.5f)).padding(3.dp), color = Color.White, fontSize = 10.sp, fontWeight = FontWeight.SemiBold)
            }
        }
    }
}

/**
 * Returns the best-known width/height aspect ratio for a photo or video in a card.
 */
fun mediaAspectRatio(card: Card, media: Doc.Media, facts: dev.notesapp.core.PhotoFacts? = null): Double? {
    PhotoShapes.ratios[media.id]?.let { if (it > 0f) return it.toDouble() }
    val f = facts ?: dev.notesapp.core.PhotoMeta.mediaFactsIn(card, media.id)
    val fw = f?.width
    val fh = f?.height
    if (fw != null && fh != null && fw > 0 && fh > 0) return fw.toDouble() / fh.toDouble()
    if (media is Doc.Media.Video && (media.file.width ?: 0.0) > 0.0 && (media.file.height ?: 0.0) > 0.0) {
        return media.file.width!! / media.file.height!!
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
        val facts = remember(card.id, card.updatedAt, m.id) { dev.notesapp.core.PhotoMeta.mediaFactsIn(card, m.id) }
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
                        val facts = remember(card.id, card.updatedAt, m.id) { dev.notesapp.core.PhotoMeta.mediaFactsIn(card, m.id) }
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
            for (url in links.take(3)) LinkCard(url, linkStyle == "compact", preview, inBubble = true)
            if (links.size > 3) Text("and ${links.size - 3} more links", color = Theme.muted, fontSize = 12.sp, modifier = Modifier.padding(start = 4.dp))
        }
    }
}

/**
 * An entry's photos, videos, voice messages, files and web links, kept for legacy standalone callers.
 */
@Composable
fun EntryAttachments(card: Card) {
    Column(Modifier.widthIn(max = 420.dp).padding(top = 2.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
        AttachedPhotos(card, 420.dp, edgeToEdge = false)
        AttachedFiles(card)
    }
}

/** An entry's links as cards, as under its bubble, for the open entry, whose photos and files are in its text. */
@Composable
fun EntryLinks(card: Card) {
    val model = LocalModel.current
    val links = remember(card.id, card.updatedAt) { Doc.linkUrls(card.content).filter { !Doc.isImageUrl(it) } }
    val linkStyle = card.payload["preview"]["links"].str ?: Settings.linkStyle
    if (links.isEmpty() || linkStyle == "off") return
    Column(Modifier.widthIn(max = 560.dp).padding(top = 2.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
        val preview = model.vault(card.vaultId)?.isEncrypted == false
        for (url in links.take(3)) LinkCard(url, linkStyle == "compact", preview)
        if (links.size > 3) Text("and ${links.size - 3} more links", color = Theme.muted, fontSize = 12.sp, modifier = Modifier.padding(start = 4.dp))
    }
}

const val MAX_PHOTOS = 6

/** "3 photos", "1 video", "2 photos and 1 video". */
fun mediaCount(items: List<Doc.Media>): String {
    val videos = items.count { it is Doc.Media.Video }
    val photos = items.size - videos
    fun say(n: Int, one: String) = if (n == 1) "1 $one" else "$n ${one}s"
    return if (photos > 0 && videos > 0) "${say(photos, "photo")} and ${say(videos, "video")}" else if (videos > 0) say(videos, "video") else say(photos, "photo")
}

/**
 * A photo, or a video's still, whole at its own shape, a row's height tall (a lone one larger), as the web's `.thumb`;
 * a video marked with its length, and the last of a row with how many more there are.
 */
@Composable
fun ShapedThumb(media: Doc.Media, vaultId: String, height: Dp, alone: Boolean = false, more: Int = 0, modifier: Modifier = Modifier) {
    val model = LocalModel.current
    val id = when (media) { is Doc.Media.Photo -> media.id; is Doc.Media.Video -> media.file.poster ?: Doc.posterId(media.file.id) }
    val image by produceState<android.graphics.Bitmap?>(null, id) { value = Attachments.bitmap(id, model, 1200) }
    val b = image
    val aspect = when {
        b != null && b.height > 0 -> b.width.toFloat() / b.height
        media is Doc.Media.Video && (media.file.height ?: 0.0) > 0 -> (media.file.width ?: 1.0).toFloat() / media.file.height!!.toFloat()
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

/**
 * Plays a Telegram `.tgs` (gzipped Lottie JSON) animated sticker silently in a loop over its still preview while on
 * screen, respecting Android's reduced-motion setting.
 */
@Composable
fun AnimatedStickerOverlay(motionId: String, modifier: Modifier = Modifier) {
    val model = LocalModel.current
    val context = LocalContext.current
    val reducedMotion = remember(context) {
        runCatching {
            android.provider.Settings.Global.getFloat(context.contentResolver, android.provider.Settings.Global.ANIMATOR_DURATION_SCALE, 1f) == 0f
        }.getOrDefault(false)
    }
    if (reducedMotion) return
    val lottieJson by produceState<String?>(stickerJsonCache.get(motionId), motionId) {
        if (value != null) return@produceState
        val bytes = Attachments.data(motionId, model) ?: return@produceState
        val decoded = kotlinx.coroutines.withContext(kotlinx.coroutines.Dispatchers.Default) {
            dev.notesapp.core.StickerFile.readSticker(bytes)
        } ?: return@produceState
        stickerJsonCache.put(motionId, decoded)
        value = decoded
    }
    val json = lottieJson ?: return
    val comp by com.airbnb.lottie.compose.rememberLottieComposition(com.airbnb.lottie.compose.LottieCompositionSpec.JsonString(json))
    if (comp != null) {
        com.airbnb.lottie.compose.LottieAnimation(
            composition = comp,
            iterations = com.airbnb.lottie.compose.LottieConstants.IterateForever,
            modifier = modifier,
        )
    }
}

/**
 * Plays a round video message, GIF, or video sticker inline: muted and looped while composed on screen, releasing its
 * `MediaPlayer` immediately when scrolled away.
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
    val videoFile by produceState<File?>(null, file.id) {
        value = Attachments.fileFor(file.id, file.name.ifEmpty { "loop.mp4" }, model)
    }
    val path = videoFile?.absolutePath ?: return
    var player by remember(path) { mutableStateOf<android.media.MediaPlayer?>(null) }
    var surface by remember(path) { mutableStateOf<android.view.Surface?>(null) }
    androidx.compose.runtime.DisposableEffect(path) {
        onDispose {
            runCatching { player?.stop() }
            runCatching { player?.release() }
            player = null
            runCatching { surface?.release() }
            surface = null
        }
    }
    androidx.compose.ui.viewinterop.AndroidView(
        modifier = modifier,
        factory = { ctx ->
            android.view.TextureView(ctx).apply {
                isOpaque = false
                surfaceTextureListener = object : android.view.TextureView.SurfaceTextureListener {
                    override fun onSurfaceTextureAvailable(st: android.graphics.SurfaceTexture, w: Int, h: Int) {
                        runCatching { player?.release() }
                        runCatching { surface?.release() }
                        val s = android.view.Surface(st)
                        val mp = android.media.MediaPlayer()
                        surface = s
                        player = mp
                        runCatching {
                            mp.setSurface(s)
                            mp.setDataSource(path)
                            mp.isLooping = true
                            mp.setVolume(0f, 0f)
                            mp.setOnPreparedListener { it.start() }
                            mp.prepareAsync()
                        }.onFailure {
                            runCatching { mp.release() }
                            runCatching { s.release() }
                            if (player === mp) player = null
                            if (surface === s) surface = null
                        }
                    }
                    override fun onSurfaceTextureSizeChanged(st: android.graphics.SurfaceTexture, w: Int, h: Int) {}
                    override fun onSurfaceTextureDestroyed(st: android.graphics.SurfaceTexture): Boolean {
                        runCatching { player?.stop() }
                        runCatching { player?.release() }
                        player = null
                        runCatching { surface?.release() }
                        surface = null
                        return true
                    }
                    override fun onSurfaceTextureUpdated(st: android.graphics.SurfaceTexture) {}
                }
            }
        },
    )
}

/** Compact LIVE pill shown on Live Photos & Motion Photos across tiles, bubbles, and the viewer. */
@Composable
fun LiveBadge(active: Boolean = false, modifier: Modifier = Modifier) {
    Row(
        modifier.padding(6.dp).clip(RoundedCornerShape(50))
            .background(if (active) Theme.accent.copy(alpha = 0.85f) else Color.Black.copy(alpha = 0.55f))
            .padding(horizontal = 7.dp, vertical = 2.dp),
        horizontalArrangement = Arrangement.spacedBy(3.dp), verticalAlignment = Alignment.CenterVertically,
    ) {
        Icon(Icons.Outlined.PlayCircle, null, Modifier.size(12.dp), tint = Color.White)
        Text("LIVE", color = Color.White, fontSize = 11.sp, fontWeight = FontWeight.SemiBold)
    }
}

/** A photo's menu: favorite, share, download original/photo, open entry, show in journal, public link, move to Trash. */
@Composable
fun PhotoMenu(id: String, card: Card, close: () -> Unit) {
    val model = LocalModel.current
    val context = LocalContext.current
    val liveCard = model.card(card.id) ?: card
    val facts = dev.notesapp.core.PhotoMeta.mediaFactsIn(liveCard, id)
    val isFav = facts?.favorite == true
    if (model.canEdit(liveCard)) {
        DropdownMenuItem(text = { Text(if (isFav) "Remove from favorites" else "Add to favorites") }, onClick = {
            close()
            model.toggleMediaFavorite(liveCard.id, id, !isFav)
        })
    }
    DropdownMenuItem(text = { Text("Share photo") }, onClick = {
        close()
        val targetId = dev.notesapp.core.PhotoMeta.displayPhotoId(id, facts)
        model.scope.launch { Attachments.fileFor(targetId, "photo.jpg", model)?.let { shareFile(context, it, "image/*") } }
    })
    DropdownMenuItem(text = { Text(if (facts?.original != null) "Download original" else "Download photo") }, onClick = {
        close()
        model.scope.launch { saveMediaAttachment(context, id, facts, "Photo-${id.take(8)}.jpg", "image/jpeg", model) }
    })
    DropdownMenuItem(text = { Text("Open entry") }, onClick = { close(); model.openEntry = liveCard.id })
    DropdownMenuItem(text = { Text("Show in journal") }, onClick = { close(); model.page = Page.Journal(dev.notesapp.core.StreamFilter(vaultId = liveCard.vaultId)); model.lastSaved = liveCard.id })
    model.placeOfPhoto(id, facts)?.let { LocationItems(it, liveCard.id, id, close) }
    PublicLinkMenu(id, liveCard.vaultId, close)
    if (dev.notesapp.core.MediaEntry.isPureMedia(liveCard) && model.canManage(liveCard)) {
        HorizontalDivider()
        DropdownMenuItem(text = { Text("Move to Trash", color = Theme.alert) }, onClick = {
            close()
            model.trash(listOf(liveCard.id))
        })
    }
}

/** Saves a photo's original (when present) or display copy / video to Downloads. */
suspend fun saveMediaAttachment(
    context: android.content.Context,
    id: String,
    facts: dev.notesapp.core.PhotoFacts?,
    fallbackName: String,
    fallbackMime: String,
    model: AppModel,
) {
    val targetId = facts?.original?.id ?: dev.notesapp.core.PhotoMeta.displayPhotoId(id, facts)
    val name = facts?.original?.name ?: fallbackName
    val mime = facts?.original?.mime ?: fallbackMime
    val f = Attachments.fileFor(targetId, name, model) ?: run {
        model.say("That file can't be fetched now.")
        return
    }
    model.say(if (Attachments.saveToDownloads(context, f, name, mime)) "Saved to Downloads" else "It couldn't be saved.")
}

fun shareFile(context: android.content.Context, file: File, mime: String) = shareFiles(context, listOf(file), mime)

/**
 * An attached file as a chip, as the web app's: its kind, name, and size with its extension; pressing it opens it in
 * the app that reads it, the share button shares it by a public link (in a vault that can), and the arrow saves a copy
 * to Downloads. A sound plays where it is instead.
 */
@Composable
fun FileChip(file: Doc.FileInfo, vaultId: String) {
    val model = LocalModel.current
    val context = LocalContext.current
    val clipboard = androidx.compose.ui.platform.LocalClipboardManager.current
    var opening by remember { mutableStateOf(false) }
    if (file.isAudio) { VoicePlayer(file, vaultId); return }
    val shape = RoundedCornerShape(12.dp)
    Row(Modifier.widthIn(max = 360.dp).clip(shape).background(Theme.surface).border(1.dp, Theme.line, shape), verticalAlignment = Alignment.CenterVertically) {
        Row(
            Modifier.weight(1f, fill = false).clickable {
                opening = true
                model.scope.launch {
                    val f = Attachments.fileFor(file.id, file.name, model)
                    opening = false
                    if (f == null) model.say("That file can't be fetched now.") else Attachments.open(context, f, file.mime)
                }
            }.padding(start = 8.dp, end = 4.dp, top = 6.dp, bottom = 6.dp),
            horizontalArrangement = Arrangement.spacedBy(10.dp), verticalAlignment = Alignment.CenterVertically,
        ) {
            Box(Modifier.size(28.dp).clip(RoundedCornerShape(8.dp)).background(Theme.sunken), contentAlignment = Alignment.Center) { Icon(fileIcon(file.mime), null, Modifier.size(16.dp), tint = Theme.muted) }
            Column {
                Text(file.name, maxLines = 1, overflow = androidx.compose.ui.text.style.TextOverflow.Ellipsis, color = Theme.text, fontSize = 14.sp, fontWeight = FontWeight.SemiBold)
                Text(fileDetail(file.size, file.name), color = Theme.muted, fontSize = 12.sp)
            }
            if (opening) CircularProgressIndicator(Modifier.size(14.dp), strokeWidth = 2.dp)
        }
        if (model.vault(vaultId)?.let { it.role != "viewer" && !it.isEncrypted } == true) {
            Icon(Icons.Outlined.Share, "Share ${file.name} via a public link", Modifier.size(36.dp, 40.dp).clickable {
                model.scope.launch { model.api.shareDriveLink(file.id).fold({ clipboard.setText(androidx.compose.ui.text.AnnotatedString(it)); model.say("Public link copied") }, { model.say(it.message ?: "It couldn't be shared. Try again.") }) }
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
fun fileDetail(size: Long?, name: String): String = listOfNotNull(size?.let(::fileSize), extensionLabel(name)).joinToString(" · ")

/** A file's size as the web app writes it: "150 B", "12 KB", "3.4 MB", "1.2 GB". */
fun fileSize(bytes: Long): String = when {
    bytes < 1024 -> "$bytes B"
    bytes < 1024 * 1024 -> "${Math.round(bytes / 1024.0)} KB"
    bytes >= 1024L * 1024 * 1024 -> "${Math.round(bytes / 1073741824.0 * 10) / 10.0} GB".replace(".0 GB", " GB")
    else -> (bytes / 1048576.0).let { if (it < 10) String.format(java.util.Locale.US, "%.1f MB", it) else "${Math.round(it)} MB" }
}

/** A file's extension in capitals, "PDF", or "File". */
fun extensionLabel(name: String): String = Regex("\\.([A-Za-z0-9]{1,5})$").find(name)?.groupValues?.get(1)?.uppercase() ?: "File"

/**
 * Photos and videos over the whole screen, as the web's viewer: paged through with a swipe or ‹ and ›, a photo zoomed
 * with a pinch or a double tap (swapping in full-res original when zoomed); how far along it is and a row of all of
 * them along the foot; star to favorite, trash for pure media entries, Details sheet for caption/date/EXIF/original
 * download, entry link at top, and close.
 */
@Composable
fun MediaViewer(
    media: List<Doc.Media>,
    start: String,
    vaultId: String,
    entries: Map<String, Card> = emptyMap(),
    stackKey: String? = null,
    dismiss: () -> Unit,
) {
    val model = LocalModel.current
    var trashed by remember { mutableStateOf(setOf<String>()) }
    var infoOpen by remember { mutableStateOf(false) }
    var editingPhoto by remember { mutableStateOf(false) }
    var liveReplayToken by remember { mutableStateOf(0) }
    var livePlaying by remember { mutableStateOf(false) }
    val active = remember(media, trashed) { media.filter { it.id !in trashed } }
    if (active.isEmpty()) {
        LaunchedEffect(Unit) { dismiss() }
        return
    }
    val initialPage = maxOf(0, active.indexOfFirst { it.id == start })
    val pager = rememberPagerState(initialPage) { active.size }
    val scope = rememberCoroutineScope()

    fun cardFor(mediaId: String): Card? {
        entries[mediaId]?.let { c -> model.card(c.id)?.takeIf { !it.deleted }?.let { return it }; if (!c.deleted) return c }
        return model.index.live.firstOrNull { c ->
            (listOf(c.content) + c.morePages).any { Doc.media(it).any { m -> m.id == mediaId } }
        }
    }

    androidx.compose.ui.window.Dialog(dismiss, androidx.compose.ui.window.DialogProperties(usePlatformDefaultWidth = false, decorFitsSystemWindows = false)) {
        val currentIdx = pager.currentPage.coerceIn(0, maxOf(0, active.size - 1))
        val currentMedia = active.getOrNull(currentIdx)
        val currentCard = currentMedia?.let { cardFor(it.id) }
        val currentFacts = if (currentMedia != null && currentCard != null) dev.notesapp.core.PhotoMeta.mediaFactsIn(currentCard, currentMedia.id) else null
        val currentCaption = if (currentMedia != null && currentCard != null) dev.notesapp.core.MediaEntry.photoCaptionIn(currentCard, currentMedia.id) else ""
        val isFav = currentFacts?.favorite == true
        val canEdit = currentCard != null && model.canEdit(currentCard)
        val canTrash = currentCard != null && dev.notesapp.core.MediaEntry.isPureMedia(currentCard) && model.canManage(currentCard)

        Box(Modifier.fillMaxSize().background(Color.Black.copy(alpha = 0.92f))) {
            HorizontalPager(
                pager,
                Modifier.fillMaxSize().padding(
                    top = statusBarTop() + 56.dp,
                    bottom = if (active.size > 1) (if (currentCaption.isEmpty()) 112.dp else 148.dp) else (if (currentCaption.isEmpty()) 24.dp else 64.dp),
                ),
            ) { i ->
                val m = active[i]
                val c = cardFor(m.id)
                val f = c?.let { dev.notesapp.core.PhotoMeta.mediaFactsIn(it, m.id) }
                MediaPage(
                    m, f, vaultId,
                    isCurrent = i == currentIdx,
                    liveReplayToken = liveReplayToken,
                    onLivePlaying = { if (i == currentIdx) livePlaying = it },
                )
            }
            Row(
                Modifier.fillMaxWidth().padding(top = statusBarTop() + 8.dp, start = 12.dp, end = 12.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                val entryCard = currentMedia?.let { entries[it.id] }?.let { model.card(it.id) ?: it }
                if (entryCard != null) {
                    val label = entryCard.displayTitle.ifBlank { currentCaption.ifBlank { model.vault(entryCard.vaultId)?.name ?: "Untitled" } }
                    Row(
                        Modifier.weight(1f, fill = false).clip(RoundedCornerShape(50)).background(Color.Black.copy(alpha = 0.55f))
                            .clickable { dismiss(); model.openEntry = entryCard.id }.padding(horizontal = 12.dp, vertical = 6.dp),
                        verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        Text(label, color = Color.White, fontWeight = FontWeight.SemiBold, fontSize = 14.sp, maxLines = 1, overflow = androidx.compose.ui.text.style.TextOverflow.Ellipsis)
                        Text(DateKey.relativeDay(dev.notesapp.core.Stream.entryDay(entryCard), model.today), color = Color.White.copy(alpha = 0.7f), fontSize = 13.sp, maxLines = 1)
                        Icon(Icons.AutoMirrored.Outlined.KeyboardArrowRight, null, Modifier.size(16.dp), tint = Color.White)
                    }
                }
                Spacer(Modifier.weight(1f))
                if (dev.notesapp.core.PhotoMeta.liveMotion(currentFacts) != null && currentMedia is Doc.Media.Photo) {
                    Row(
                        Modifier.clip(RoundedCornerShape(50))
                            .background(if (livePlaying) Theme.accent.copy(alpha = 0.85f) else Color.Black.copy(alpha = 0.55f))
                            .clickable { liveReplayToken++ }
                            .padding(horizontal = 10.dp, vertical = 8.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(4.dp),
                    ) {
                        Icon(Icons.Outlined.PlayCircle, "Play Live Photo", Modifier.size(15.dp), tint = Color.White)
                        Text("LIVE", color = Color.White, fontSize = 12.sp, fontWeight = FontWeight.SemiBold)
                    }
                }
                if (canEdit && currentMedia != null && currentCard != null) {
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
                if (canTrash && currentMedia != null && currentCard != null) {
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
                if (currentMedia != null && currentCard != null) {
                    Icon(
                        Icons.Outlined.Info, "Details",
                        Modifier.size(40.dp).clip(CircleShape)
                            .background(if (infoOpen) Color.White.copy(alpha = 0.24f) else Color.Black.copy(alpha = 0.55f))
                            .clickable { infoOpen = !infoOpen }.padding(9.dp),
                        tint = Color.White,
                    )
                }
                Icon(Icons.Outlined.Close, "Close", Modifier.size(40.dp).clip(CircleShape).background(Color.Black.copy(alpha = 0.55f)).clickable(onClick = dismiss).padding(9.dp), tint = Color.White)
            }
            if (active.size > 1) {
                Icon(Icons.AutoMirrored.Outlined.KeyboardArrowLeft, "Previous", Modifier.align(Alignment.CenterStart).padding(8.dp).size(40.dp).clip(CircleShape).background(Color.Black.copy(alpha = 0.55f))
                    .clickable { scope.launch { pager.animateScrollToPage((pager.currentPage - 1 + active.size) % active.size) } }.padding(8.dp), tint = Color.White)
                Icon(Icons.AutoMirrored.Outlined.KeyboardArrowRight, "Next", Modifier.align(Alignment.CenterEnd).padding(8.dp).size(40.dp).clip(CircleShape).background(Color.Black.copy(alpha = 0.55f))
                    .clickable { scope.launch { pager.animateScrollToPage((pager.currentPage + 1) % active.size) } }.padding(8.dp), tint = Color.White)
            }
            Column(
                Modifier.align(Alignment.BottomCenter).fillMaxWidth().navigationBarsPadding().padding(bottom = 12.dp),
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                if (currentCaption.isNotEmpty()) {
                    Text(
                        currentCaption,
                        color = Color.White,
                        fontSize = 13.5.sp,
                        maxLines = 3,
                        overflow = androidx.compose.ui.text.style.TextOverflow.Ellipsis,
                        modifier = Modifier.padding(horizontal = 20.dp)
                            .clip(RoundedCornerShape(10.dp))
                            .background(Color.Black.copy(alpha = 0.62f))
                            .padding(horizontal = 12.dp, vertical = 6.dp),
                    )
                }
                if (stackKey != null && active.size > 1 && currentMedia != null) {
                    val isTop = Settings.photoStackTopPicks[stackKey] == currentMedia.id
                    val otherPureIds = active.filter { it.id != currentMedia.id }.mapNotNull { other ->
                        val c = cardFor(other.id)
                        if (c != null && dev.notesapp.core.MediaEntry.isPureMedia(c) && model.canManage(c)) c.id else null
                    }
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                        Text(
                            if (isTop) "Top pick ✓" else "Set as top pick",
                            color = Color.White, fontSize = 12.sp, fontWeight = FontWeight.SemiBold,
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
                    Text("${currentIdx + 1} / ${active.size}", color = Color.White.copy(alpha = 0.8f), fontSize = 12.sp)
                    val strip = androidx.compose.foundation.lazy.rememberLazyListState()
                    LaunchedEffect(currentIdx) { strip.animateScrollToItem(maxOf(0, currentIdx - 3)) }
                    androidx.compose.foundation.lazy.LazyRow(state = strip, horizontalArrangement = Arrangement.spacedBy(6.dp), contentPadding = PaddingValues(horizontal = 12.dp)) {
                        items(active.size) { i ->
                            val on = i == currentIdx
                            PhotoThumb(active[i], vaultId, 48.dp, Modifier.clip(RoundedCornerShape(6.dp)).border(if (on) 2.dp else 0.dp, Color.White, RoundedCornerShape(6.dp))
                                .graphicsLayer(alpha = if (on) 1f else 0.6f).clickable { scope.launch { pager.scrollToPage(i) } })
                        }
                    }
                }
            }
            if (infoOpen && currentMedia != null && currentCard != null) {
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
    val liveFacts = dev.notesapp.core.PhotoMeta.mediaFactsIn(liveCard, media.id) ?: facts
    val storedCaption = dev.notesapp.core.MediaEntry.photoCaptionIn(liveCard, media.id)
    val canEdit = model.canEdit(liveCard)
    var captionDraft by remember(media.id, storedCaption) { mutableStateOf(storedCaption) }
    var editingDate by remember(media.id) { mutableStateOf(false) }
    var dateDraft by remember(media.id) { mutableStateOf("") }
    var timeDraft by remember(media.id) { mutableStateOf("") }
    var zoneDraft by remember(media.id) { mutableStateOf("") }
    var scanningVision by remember(media.id) { mutableStateOf(false) }
    val isVideo = media is Doc.Media.Video

    Box(Modifier.fillMaxSize().background(Color.Black.copy(alpha = 0.45f)).clickable(onClick = dismiss), contentAlignment = Alignment.BottomCenter) {
        Surface(
            modifier = Modifier.fillMaxWidth().clickable(enabled = false) {}.navigationBarsPadding(),
            shape = RoundedCornerShape(topStart = 20.dp, topEnd = 20.dp),
            color = Theme.bg,
        ) {
            Column(
                Modifier.fillMaxWidth().verticalScroll(rememberScrollState()).padding(horizontal = 20.dp, vertical = 16.dp),
                verticalArrangement = Arrangement.spacedBy(16.dp),
            ) {
                Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                    Text("Details", fontWeight = FontWeight.SemiBold, fontSize = 18.sp, color = Theme.text)
                    Spacer(Modifier.weight(1f))
                    TextButton(onClick = dismiss) { Text("Done") }
                }

                // Caption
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

                // Date taken
                Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                        Text("Date taken", fontSize = 12.sp, fontWeight = FontWeight.SemiBold, color = Theme.muted)
                        Spacer(Modifier.weight(1f))
                        if (canEdit && !editingDate) {
                            Text(
                                "Edit", fontSize = 13.sp, fontWeight = FontWeight.SemiBold, color = Theme.accent,
                                modifier = Modifier.clickable {
                                    val f = dev.notesapp.core.PhotoInfo.parseTakenFields(liveFacts?.taken, liveCard.createdAt)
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
                        val parsed = dev.notesapp.core.PhotoInfo.formatTakenFields(dateDraft, timeDraft, zoneDraft)
                        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            Button(onClick = { parsed?.let { model.saveMediaTaken(liveCard.id, media.id, it); editingDate = false } }, enabled = parsed != null) { Text("Save") }
                            if (liveFacts?.taken != null) {
                                OutlinedButton(onClick = { model.saveMediaTaken(liveCard.id, media.id, null); editingDate = false }) { Text("Clear") }
                            }
                            OutlinedButton(onClick = { editingDate = false }) { Text("Cancel") }
                        }
                    } else {
                        val lbl = liveFacts?.taken?.let { dev.notesapp.core.PhotoInfo.takenLabel(it) }
                        if (lbl != null) {
                            Text(lbl.day, fontSize = 14.sp, fontWeight = FontWeight.Medium, color = Theme.text)
                            Text(listOfNotNull(lbl.time, lbl.zone).joinToString(" · "), fontSize = 12.sp, color = Theme.muted)
                        } else {
                            val fmt = java.text.DateFormat.getDateTimeInstance(java.text.DateFormat.FULL, java.text.DateFormat.SHORT)
                            Text(fmt.format(java.util.Date(liveCard.createdAt)), fontSize = 14.sp, color = Theme.text)
                            Text("From entry creation date", fontSize = 12.sp, color = Theme.muted)
                        }
                    }
                }

                // File & Resolution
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
                                val mp = dev.notesapp.core.PhotoInfo.megapixels(ow, oh)
                                parts.add(if (mp.isNotEmpty()) "$ow × $oh ($mp)" else "$ow × $oh")
                            }
                            parts.add(dev.notesapp.core.PhotoInfo.fileSize(orig.size))
                            val ext = extensionLabel(orig.name)
                            if (ext != "File") parts.add(ext)
                            InfoRow(Icons.Outlined.Description, orig.name, parts.joinToString(" · "))
                        }
                        media is Doc.Media.Video -> {
                            val dims = if (media.file.width != null && media.file.height != null) "${media.file.width!!.toInt()} × ${media.file.height!!.toInt()}" else null
                            val dur = media.file.duration?.let { Doc.clipLength(it) }
                            val sz = media.file.size?.let { dev.notesapp.core.PhotoInfo.fileSize(it) }
                            InfoRow(Icons.Outlined.Videocam, media.file.name, listOfNotNull(dims, dur, sz).joinToString(" · "))
                        }
                        fw != null && fh != null -> {
                            val mp = dev.notesapp.core.PhotoInfo.megapixels(fw, fh)
                            InfoRow(Icons.Outlined.Photo, "$fw × $fh", mp)
                        }
                    }
                    liveFacts?.motion?.let { m ->
                        val dur = m.duration?.let { "%.1fs".format(it) }
                        InfoRow(Icons.Outlined.PlayCircle, "Live Photo", listOfNotNull(dur, dev.notesapp.core.PhotoInfo.fileSize(m.size)).joinToString(" · "))
                    }
                }

                // Camera & EXIF
                liveFacts?.camera?.let { camera ->
                    Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                        Text("Camera", fontSize = 12.sp, fontWeight = FontWeight.SemiBold, color = Theme.muted)
                        val name = dev.notesapp.core.PhotoInfo.cameraName(camera)
                        val exp = dev.notesapp.core.PhotoInfo.exposureLine(camera)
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
                val encryptedSpace = model.vault(liveCard.vaultId)?.let { it.isEncrypted || it.isPrivate } == true
                val recognized = if (encryptedSpace) null else model.photoVision[media.id]
                val scanTargetId = when (media) {
                    is Doc.Media.Photo -> dev.notesapp.core.PhotoMeta.displayPhotoId(media.id, liveFacts)
                    is Doc.Media.Video -> media.file.poster ?: ""
                }
                val canScan = canEdit && !encryptedSpace && scanTargetId.isNotEmpty()
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                        Text(if (isVideo) "In this video" else "In this photo", fontSize = 12.sp, fontWeight = FontWeight.SemiBold, color = Theme.muted)
                        Spacer(Modifier.weight(1f))
                        if (canScan) {
                            TextButton(
                                enabled = !scanningVision,
                                onClick = {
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
                            ) {
                                Text(if (scanningVision) "Scanning…" else if (recognized != null) "Rescan" else "Scan", fontSize = 12.sp)
                            }
                        }
                    }
                    when {
                        encryptedSpace -> Text("Photos in encrypted spaces, or ones locked by a PIN, aren’t scanned.", fontSize = 13.sp, color = Theme.muted)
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
                                            val cm = context.getSystemService(android.content.ClipboardManager::class.java)
                                            cm?.setPrimaryClip(android.content.ClipData.newPlainText("Text in photo", ocr))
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

                // Space & entry links
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text("Where", fontSize = 12.sp, fontWeight = FontWeight.SemiBold, color = Theme.muted)
                    model.vault(liveCard.vaultId)?.name?.let { Text(it, fontSize = 14.sp, fontWeight = FontWeight.Medium, color = Theme.text) }
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        OutlinedButton(onClick = openEntry) { Text("Open entry") }
                        OutlinedButton(onClick = showInSpace) { Text("Show in journal") }
                    }
                }

                // Download original / file
                Button(
                    onClick = {
                        model.scope.launch {
                            val fallbackName = if (media is Doc.Media.Video) media.file.name else "Photo-${media.id.take(8)}.jpg"
                            val fallbackMime = if (media is Doc.Media.Video) (media.file.mime ?: "video/mp4") else "image/jpeg"
                            saveMediaAttachment(context, media.id, liveFacts, fallbackName, fallbackMime, model)
                        }
                    },
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Icon(Icons.Outlined.Download, null, Modifier.size(18.dp))
                    Spacer(Modifier.width(8.dp))
                    Text(if (liveFacts?.original != null) "Download original" else if (isVideo) "Download video" else "Download photo")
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

@Composable
private fun MediaPage(
    media: Doc.Media,
    facts: dev.notesapp.core.PhotoFacts?,
    vaultId: String,
    isCurrent: Boolean = true,
    liveReplayToken: Int = 0,
    onLivePlaying: (Boolean) -> Unit = {},
) {
    val model = LocalModel.current
    Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
        when (media) {
            is Doc.Media.Photo -> {
                val displayId = dev.notesapp.core.PhotoMeta.displayPhotoId(media.id, facts)
                var scale by remember(media.id) { mutableFloatStateOf(1f) }
                var offset by remember(media.id) { mutableStateOf(androidx.compose.ui.geometry.Offset.Zero) }
                var loadOriginal by remember(media.id) { mutableStateOf(false) }
                val motion = if (facts?.edited == null) facts?.motion else null
                var playMotion by remember(media.id) { mutableStateOf(motion != null && isCurrent) }
                val motionFile by produceState<File?>(null, motion?.id, playMotion) {
                    if (playMotion && motion != null) value = Attachments.fileFor(motion.id, "live.mp4", model)
                }
                LaunchedEffect(isCurrent, media.id) {
                    playMotion = isCurrent && motion != null && scale <= 1f
                }
                LaunchedEffect(liveReplayToken) {
                    if (liveReplayToken > 0 && isCurrent && motion != null) {
                        scale = 1f; offset = androidx.compose.ui.geometry.Offset.Zero
                        playMotion = !playMotion
                    }
                }
                LaunchedEffect(playMotion) { onLivePlaying(playMotion && motionFile != null) }
                val baseImage by produceState<android.graphics.Bitmap?>(null, displayId) { value = Attachments.bitmap(displayId, model, 2048) }
                val origId = if (facts?.edited == null) facts?.original?.id else null
                val origImage by produceState<android.graphics.Bitmap?>(null, origId, loadOriginal) {
                    if (loadOriginal && origId != null) value = Attachments.bitmap(origId, model, 4096)
                }
                LaunchedEffect(scale) {
                    if (scale > 1f) playMotion = false
                    if (scale > 1.2f && origId != null) loadOriginal = true
                }
                val state = rememberTransformableState { zoom, pan, _ -> scale = (scale * zoom).coerceIn(1f, 5f); offset = if (scale > 1f) offset + pan else androidx.compose.ui.geometry.Offset.Zero }
                val mf = motionFile
                if (playMotion && mf != null && scale <= 1f) {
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
                    if (b == null) CircularProgressIndicator(color = Color.White)
                    else Image(
                        b.asImageBitmap(), null,
                        Modifier.fillMaxSize().transformable(state, canPan = { scale > 1f })
                            .pointerInput(Unit) { detectTapGestures(onDoubleTap = { scale = if (scale > 1f) 1f else 2.5f; offset = androidx.compose.ui.geometry.Offset.Zero }) }
                            .graphicsLayer(scaleX = scale, scaleY = scale, translationX = offset.x, translationY = offset.y),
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
 * in and the days left before it's deleted, from Google Drive too, to put back or delete for good. A video's still goes
 * where the video goes, so it isn't listed on its own. `vaultId` narrows it to one vault.
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun TrashedAttachments(vaultId: String? = null) {
    val model = LocalModel.current
    val all = AttachmentKeeper.trash.value
    var confirming by remember { mutableStateOf<StoredAttachment?>(null) }
    val items = all.filter { (vaultId == null || it.vault_id == vaultId) && !it.id.endsWith("-poster") }
    val shown = items.filter { !it.isFile || it.mime.startsWith("video/") } + items.filter { it.isFile && !it.mime.startsWith("video/") }
    if (shown.isEmpty()) return
    Column(Modifier.padding(bottom = 12.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
        Text("Photos and files", fontWeight = FontWeight.SemiBold, color = Theme.text, fontSize = 17.sp)
        Text("Taken out of their entries. Each is deleted for good ${StoredAttachment.TRASH_DAYS} days after, from Google Drive too.", fontSize = 13.sp, color = Theme.muted)
        FlowRow(horizontalArrangement = Arrangement.spacedBy(12.dp), verticalArrangement = Arrangement.spacedBy(14.dp)) {
            for (a in shown) Column(Modifier.width(150.dp), verticalArrangement = Arrangement.spacedBy(3.dp)) {
                Box(Modifier.fillMaxWidth().height(110.dp).clip(RoundedCornerShape(8.dp)).background(Theme.sunken)) {
                    when {
                        a.mime.startsWith("video/") -> {
                            val still = Doc.posterId(a.id).takeIf { id -> all.any { it.id == id } } ?: a.id
                            FillThumb(Doc.Media.Photo(still), a.vault_id, Modifier.fillMaxSize())
                            VideoMark(a.duration, Modifier.align(Alignment.TopEnd))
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
                Text(a.trashed_from?.let { model.card(it) }?.let { "From “${it.displayTitle}”" } ?: "From an entry", fontSize = 13.sp, fontWeight = FontWeight.SemiBold, maxLines = 1, color = Theme.text)
                val left = a.daysLeft(System.currentTimeMillis())
                Text(if (left == 0) "Deleted at the next check" else if (left == 1) "1 day left" else "$left days left", fontSize = 12.sp, color = Theme.muted)
                if (model.vault(a.vault_id)?.let { it.role != "viewer" } == true) Row(verticalAlignment = Alignment.CenterVertically) {
                    androidx.compose.material3.OutlinedButton(onClick = { AttachmentKeeper.putBack(a, model) }) { Text("Restore", fontSize = 13.sp) }
                    Icon(Icons.Outlined.Delete, "Delete for good", Modifier.padding(start = 4.dp).size(20.dp).clickable { confirming = a }, tint = Theme.muted)
                }
            }
        }
    }
    confirming?.let { a ->
        AlertDialog(
            onDismissRequest = { confirming = null },
            title = { Text("Delete it for good?") },
            text = { Text("It's deleted from Google Drive too, and can't be undone.") },
            confirmButton = { TextButton(onClick = { confirming = null; AttachmentKeeper.deleteForGood(a, model) }) { Text("Delete for good", color = Theme.alert) } },
            dismissButton = { TextButton(onClick = { confirming = null }) { Text("Cancel") } },
        )
    }
}

/** The icon a file is shown with, the same everywhere it shows. */
fun fileIcon(mime: String?): androidx.compose.ui.graphics.vector.ImageVector {
    val m = mime ?: ""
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
    val preview: android.graphics.Bitmap? = null,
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

suspend fun decodePreviewBitmap(data: ByteArray): android.graphics.Bitmap? = kotlinx.coroutines.withContext(kotlinx.coroutines.Dispatchers.Default) {
    runCatching {
        val opts = android.graphics.BitmapFactory.Options().apply { inJustDecodeBounds = true }
        android.graphics.BitmapFactory.decodeByteArray(data, 0, data.size, opts)
        val longest = maxOf(opts.outWidth, opts.outHeight)
        var sample = 1
        while (longest / sample > 1200) sample *= 2
        android.graphics.BitmapFactory.decodeByteArray(data, 0, data.size, android.graphics.BitmapFactory.Options().apply { inSampleSize = sample })
    }.getOrNull()
}

/** A picture at `uri`, no longer than `edge` on either side, read without holding the file. */
suspend fun decodeUriBitmap(context: android.content.Context, uri: android.net.Uri, edge: Int): android.graphics.Bitmap? = kotlinx.coroutines.withContext(kotlinx.coroutines.Dispatchers.IO) {
    runCatching {
        fun decode(opts: android.graphics.BitmapFactory.Options) = context.contentResolver.openInputStream(uri)?.use { android.graphics.BitmapFactory.decodeStream(it, null, opts) }
        val opts = android.graphics.BitmapFactory.Options().apply { inJustDecodeBounds = true }
        decode(opts)
        var sample = 1
        while (maxOf(opts.outWidth, opts.outHeight) / sample > edge) sample *= 2
        decode(android.graphics.BitmapFactory.Options().apply { inSampleSize = sample })
    }.getOrNull()
}

/** Adds a staged photo or video to a space, reading it now; one too big is refused before it's read. */
suspend fun addStaged(context: android.content.Context, draft: StagedMediaDraft, vaultId: String, model: AppModel): kotlinx.serialization.json.JsonElement {
    suspend fun read(uri: android.net.Uri) = kotlinx.coroutines.withContext(kotlinx.coroutines.Dispatchers.IO) { context.contentResolver.openInputStream(uri)?.use { it.readBytes() } }
    if (draft.isVideo && draft.size > Attachments.MAX_VIDEO_BYTES) {
        error("${draft.name} is ${Attachments.size(draft.size)}. Videos can be up to ${Attachments.size(Attachments.MAX_VIDEO_BYTES.toLong())}.")
    }
    val data = read(draft.uri) ?: error("${draft.name} couldn't be read.")
    if (draft.isVideo) return Attachments.addVideo(data, draft.name, draft.mime, vaultId, model)
    val motion = draft.motionVideo?.let { (uri, mime) -> (read(uri) ?: error("${draft.name} couldn't be read.")) to mime }
    return Attachments.addPhoto(data, vaultId, model, fileName = draft.name, motionVideo = motion)
}

/**
 * The photo or video at `uri`, to stage; null for anything else. One picked stays readable while the app runs. With
 * `copy`, for one pasted or from the keyboard, which may not, it's kept in the app's cache, for a day at most.
 */
suspend fun readVisualUri(context: android.content.Context, uri: android.net.Uri, caption: String = "", copy: Boolean = false): StagedMediaDraft? {
    val resolver = context.contentResolver
    val mime = resolver.getType(uri) ?: return null
    val isVideo = mime.startsWith("video/")
    val isImage = mime.startsWith("image/") && mime != "image/svg+xml"
    if (!isVideo && !isImage) return null
    return kotlinx.coroutines.withContext(kotlinx.coroutines.Dispatchers.IO) {
        fun <T> column(name: String, get: (android.database.Cursor) -> T): T? = runCatching {
            resolver.query(uri, arrayOf(name), null, null, null)?.use { c -> if (c.moveToFirst() && !c.isNull(0)) get(c) else null }
        }.getOrNull()
        val name = column(android.provider.OpenableColumns.DISPLAY_NAME) { it.getString(0) } ?: if (isVideo) "Video.mp4" else "Photo.jpg"
        val kept = if (!copy) null else runCatching {
            val folder = java.io.File(context.cacheDir, "staged").apply { mkdirs() }
            folder.listFiles()?.forEach { if (System.currentTimeMillis() - it.lastModified() > 86_400_000) it.delete() }
            java.io.File(folder, java.util.UUID.randomUUID().toString()).also { f -> resolver.openInputStream(uri)!!.use { from -> f.outputStream().use { from.copyTo(it) } } }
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
@Composable
fun MediaSendSheet(
    items: List<StagedMediaDraft>,
    sending: Boolean,
    progress: Pair<Int, Int>?,
    onUpdate: (List<StagedMediaDraft>) -> Unit,
    onSend: (List<StagedMediaDraft>) -> Unit,
    onCancel: () -> Unit,
) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    var active by remember { mutableStateOf(0) }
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

    androidx.compose.ui.window.Dialog(
        onDismissRequest = { if (!sending) onCancel() },
        properties = androidx.compose.ui.window.DialogProperties(usePlatformDefaultWidth = false),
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
                    // Preview stage
                    Box(
                        Modifier.fillMaxWidth().height(260.dp).background(Color.Black.copy(alpha = 0.08f)),
                        contentAlignment = Alignment.Center,
                    ) {
                        if (current.isVideo) {
                            Column(horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(6.dp)) {
                                Icon(Icons.Outlined.Movie, null, Modifier.size(44.dp), tint = Theme.muted)
                                Text(current.name, fontSize = 14.sp, fontWeight = FontWeight.Medium, color = Theme.text, maxLines = 1)
                                Text(dev.notesapp.core.PhotoInfo.fileSize(current.size), fontSize = 12.sp, color = Theme.muted)
                            }
                        } else if (current.preview != null) {
                            // The small one until it's read at the size it shows here.
                            val large by androidx.compose.runtime.produceState<android.graphics.Bitmap?>(null, current.id) {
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

                    // Filmstrip + Add more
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

                    // Caption + Send
                    Row(
                        Modifier.fillMaxWidth().padding(12.dp),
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
                            onClick = { if (!sending && items.isNotEmpty()) onSend(items) },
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

/** Non-destructive Photo Editor dialog on Android: rotate 90°, flip, crop presets, brightness/contrast/saturation/warmth, compare original, Reset, Revert, Save. */
@Composable
fun PhotoEditorDialog(
    photoId: String,
    card: Card,
    facts: dev.notesapp.core.PhotoFacts?,
    dismiss: () -> Unit,
) {
    val model = LocalModel.current
    val scope = rememberCoroutineScope()
    var edit by remember(photoId) { mutableStateOf(facts?.edit ?: dev.notesapp.core.PhotoEdit()) }
    var sourceData by remember(photoId) { mutableStateOf<ByteArray?>(null) }
    var sourceBitmap by remember(photoId) { mutableStateOf<android.graphics.Bitmap?>(null) }
    var previewBitmap by remember(photoId) { mutableStateOf<android.graphics.Bitmap?>(null) }
    var sourceAspect by remember(photoId) { mutableStateOf(1.0) }
    var comparingOriginal by remember { mutableStateOf(false) }
    var saving by remember { mutableStateOf(false) }

    LaunchedEffect(photoId) {
        val raw = (facts?.original?.id?.let { Attachments.data(it, model) }) ?: Attachments.data(photoId, model)
        sourceData = raw
        if (raw != null) {
            val bmp = decodePreviewBitmap(raw)
            sourceBitmap = bmp
            if (bmp != null && bmp.height > 0) sourceAspect = bmp.width.toDouble() / bmp.height.toDouble()
        }
    }

    LaunchedEffect(sourceData, edit) {
        val raw = sourceData ?: return@LaunchedEffect
        if (edit.isEmpty) {
            previewBitmap = sourceBitmap
            return@LaunchedEffect
        }
        kotlinx.coroutines.delay(80)
        val rendered = kotlinx.coroutines.withContext(kotlinx.coroutines.Dispatchers.Default) {
            Attachments.renderEditedPhoto(raw, edit, maxEdge = 900)?.first
        }
        if (rendered != null) {
            previewBitmap = kotlinx.coroutines.withContext(kotlinx.coroutines.Dispatchers.Default) {
                android.graphics.BitmapFactory.decodeByteArray(rendered, 0, rendered.size)
            }
        }
    }

    val aspectPresets = listOf("Full" to null, "1:1" to 1.0, "4:3" to (4.0 / 3.0), "3:2" to (3.0 / 2.0), "16:9" to (16.0 / 9.0), "3:4" to (3.0 / 4.0))

    androidx.compose.ui.window.Dialog(
        onDismissRequest = { if (!saving) dismiss() },
        properties = androidx.compose.ui.window.DialogProperties(usePlatformDefaultWidth = false, decorFitsSystemWindows = false),
    ) {
        Column(Modifier.fillMaxSize().background(Theme.bg).navigationBarsPadding().padding(top = statusBarTop())) {
            Row(Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 8.dp), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                TextButton(onClick = dismiss, enabled = !saving) { Text("Cancel") }
                Text("Edit photo", fontWeight = FontWeight.SemiBold, fontSize = 16.sp, color = Theme.text, modifier = Modifier.weight(1f))
                if (facts?.edit != null) {
                    TextButton(onClick = { model.revertPhotoEdit(card.id, photoId); dismiss() }, enabled = !saving) { Text("Revert") }
                }
                TextButton(onClick = { edit = dev.notesapp.core.PhotoEdit() }, enabled = !edit.isEmpty && !saving) { Text("Reset") }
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
                            val rendered = kotlinx.coroutines.withContext(kotlinx.coroutines.Dispatchers.Default) {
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

            Box(Modifier.fillMaxWidth().weight(1f).background(Color.Black.copy(alpha = 0.92f)), contentAlignment = Alignment.Center) {
                val bmp = if (comparingOriginal) sourceBitmap else (previewBitmap ?: sourceBitmap)
                if (bmp != null) Image(bmp.asImageBitmap(), null, Modifier.fillMaxSize().padding(12.dp), contentScale = ContentScale.Fit)
                else CircularProgressIndicator(color = Color.White)
                if (comparingOriginal) {
                    Text(
                        "Original", color = Color.White, fontSize = 12.sp, fontWeight = FontWeight.SemiBold,
                        modifier = Modifier.align(Alignment.TopCenter).padding(top = 10.dp)
                            .clip(RoundedCornerShape(50)).background(Color.Black.copy(alpha = 0.65f)).padding(horizontal = 10.dp, vertical = 4.dp),
                    )
                }
            }

            Column(
                Modifier.fillMaxWidth().verticalScroll(rememberScrollState()).padding(horizontal = 16.dp, vertical = 12.dp),
                verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                    OutlinedButton(onClick = { edit = edit.copy(rotate = dev.notesapp.core.PhotoEdit.rotateBy(edit.rotate, -90)) }) {
                        Icon(Icons.Outlined.RotateLeft, "Rotate left", Modifier.size(18.dp))
                    }
                    OutlinedButton(onClick = { edit = edit.copy(rotate = dev.notesapp.core.PhotoEdit.rotateBy(edit.rotate, 90)) }) {
                        Icon(Icons.Outlined.RotateRight, "Rotate right", Modifier.size(18.dp))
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

                Row(Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically) {
                    Text("Crop", fontSize = 12.sp, fontWeight = FontWeight.SemiBold, color = Theme.muted)
                    for ((label, ratio) in aspectPresets) {
                        OutlinedButton(onClick = {
                            if (ratio == null) edit = edit.copy(crop = null)
                            else {
                                val oriented = if (edit.rotate == 90 || edit.rotate == 270) 1.0 / maxOf(0.01, sourceAspect) else sourceAspect
                                edit = edit.copy(crop = dev.notesapp.core.PhotoCrop.forAspect(oriented, ratio).normalized())
                            }
                        }) { Text(label, fontSize = 12.sp) }
                    }
                }

                EditSliderRow("Brightness", edit.brightness) { edit = edit.copy(brightness = it) }
                EditSliderRow("Contrast", edit.contrast) { edit = edit.copy(contrast = it) }
                EditSliderRow("Saturation", edit.saturation) { edit = edit.copy(saturation = it) }
                EditSliderRow("Warmth", edit.warmth) { edit = edit.copy(warmth = it) }
            }
        }
    }
}

@Composable
private fun EditSliderRow(label: String, value: Int, onChange: (Int) -> Unit) {
    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        Text(label, fontSize = 12.sp, fontWeight = FontWeight.Medium, color = Theme.text, modifier = Modifier.width(74.dp))
        Slider(value = value.toFloat(), onValueChange = { onChange(it.toInt()) }, valueRange = -100f..100f, modifier = Modifier.weight(1f))
        Text("${if (value > 0) "+" else ""}$value", fontSize = 12.sp, color = Theme.muted, modifier = Modifier.width(34.dp))
    }
}

/** Floating bottom-right Scroll to top / Scroll to bottom buttons for long library pages, offset clear of the scroll rail. */
@Composable
fun ScrollTopBottomButtons(onTop: () -> Unit, onBottom: () -> Unit, modifier: Modifier = Modifier) {
    Column(
        modifier.padding(end = 34.dp, bottom = 16.dp),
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
