package dev.notesapp.app

import android.graphics.Bitmap
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.layout.wrapContentWidth
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawWithContent
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.PathEffect
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.drawscope.clipRect
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.layout.layout
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.notesapp.core.Card
import dev.notesapp.core.Doc
import dev.notesapp.core.FeedDigest
import dev.notesapp.core.FeedDisplay
import dev.notesapp.core.FeedPass
import dev.notesapp.core.FeedStories
import dev.notesapp.core.FeedStory
import dev.notesapp.core.FeedTasteProfile
import dev.notesapp.core.FeedTasteProfilePatch
import dev.notesapp.core.PttFeeds
import dev.notesapp.core.RankedFeedItem
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch

/**
 * On its own, at the head of a story, among the story's other posts, on the Visual Wall, or in Latest, which has no face,
 * score or summary but the post's links.
 */
enum class FeedCardPlace { ALONE, STORY, RELATED, WALL, LATEST }

/**
 * The order each feed was first shown in, so opening a post, liking one or a sync never moves the others. Only in
 * memory, and a private space's is forgotten as it locks.
 */
object FeedOrders {
    private class Kept(val view: String, val passes: Map<String, FeedPass>, val ids: List<String>)

    private val kept = HashMap<String, Kept>()

    /** Changes with each forgetting, for the list to rank again. */
    var generation by mutableIntStateOf(0)
        private set

    /** The posts scrolled past that [feed]'s [view] was ranked with, so why a post is where it is stays too, or those of [now]. */
    fun passes(feed: String, view: String, now: () -> Map<String, FeedPass>): Map<String, FeedPass> =
        synchronized(kept) { kept[feed]?.takeIf { it.view == view }?.passes } ?: now()

    /**
     * [stories], ranked with [passes], in the order [feed]'s [view] was first shown in, which is this one if it's [ready]
     * and has none yet.
     */
    fun keep(feed: String, view: String, stories: List<FeedStory>, ready: Boolean, passes: Map<String, FeedPass>): List<FeedStory> = synchronized(kept) {
        val known = kept[feed]?.takeIf { it.view == view }?.ids
        if (known != null) return FeedStories.keepingOrder(stories, known)
        if (ready && stories.isNotEmpty()) kept[feed] = Kept(view, passes, stories.map { it.primary.card.id })
        stories
    }

    /** As [spaces] lock: their feeds, and their posts in the others, whose order someone may be reading. */
    fun forgetSpaces(spaces: Set<String>, spaceOf: (String) -> String?) {
        val stays = { id: String -> spaceOf(id)?.let { it !in spaces } == true }
        synchronized(kept) {
            kept.keys.removeAll { it.substringAfterLast(':') in spaces }
            kept.replaceAll { _, order -> Kept(order.view, order.passes.filterKeys(stays), order.ids.filter(stays)) }
        }
        generation++
    }

    fun forgetAll() {
        synchronized(kept) { kept.clear() }
        generation++
    }
}

/**
 * Several posts on one story in one card, the best first, with a button for the rest; or a pick from outside the
 * reader's taste, marked so.
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun FeedStoryCard(story: FeedStory, open: Boolean, onToggle: () -> Unit, post: @Composable (RankedFeedItem, FeedCardPlace) -> Unit) {
    val mark = Theme.accent.copy(alpha = 0.45f)
    val narrow = feedEdgeToEdge()
    val side = if (narrow) 16.dp else 18.dp
    Column(
        Modifier
            .fillMaxWidth()
            .drawWithContent {
                drawContent()
                if (story.exploratory) drawRect(mark, size = Size(3.dp.toPx(), size.height))
            },
    ) {
        FlowRow(
            Modifier.fillMaxWidth().background(Theme.sunken.copy(alpha = 0.65f)).padding(horizontal = side, vertical = 6.dp),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            story.ribbon?.let { Text(it, fontSize = 11.5.sp, fontWeight = FontWeight.Medium, color = Theme.accent) }
            if (story.exploratory) {
                Text("Explore · serendipity pick", fontSize = 11.5.sp, fontWeight = FontWeight.Medium, color = Theme.muted)
            }
        }
        HorizontalDivider(color = Theme.line)
        post(story.primary, FeedCardPlace.STORY)
        if (story.related.isNotEmpty()) {
            // Under the words of the post above, past its avatar.
            Column(Modifier.fillMaxWidth().padding(start = if (narrow) 58.dp else 66.dp, end = side, bottom = 6.dp)) {
                Text(
                    story.toggleLabel(open),
                    Modifier.fillMaxWidth().clickable(onClick = onToggle).padding(vertical = 8.dp),
                    fontSize = 13.sp,
                    fontWeight = FontWeight.Medium,
                    color = Theme.muted,
                )
                if (open) for (item in story.related) {
                    HorizontalDivider(color = Theme.line)
                    post(item, FeedCardPlace.RELATED)
                }
            }
        }
    }
}

/** Under 640 dp the ranked views' posts run from edge to edge, as the web's. */
@Composable
fun feedEdgeToEdge(): Boolean = LocalConfiguration.current.screenWidthDp < 640

/**
 * One post's part of the surface that the ranked views' posts share: rounded where it starts and ends, with a line under
 * each. [edgeToEdge], it reaches past the list's padding and has only the lines.
 */
@Composable
fun Modifier.feedSurface(first: Boolean, last: Boolean, edgeToEdge: Boolean): Modifier {
    val line = Theme.line
    if (edgeToEdge) return this
        .padding(top = if (first) 8.dp else 0.dp)
        .layout { measurable, constraints ->
            val bleed = 16.dp.roundToPx()
            val placed = measurable.measure(constraints.copy(minWidth = constraints.maxWidth + 2 * bleed, maxWidth = constraints.maxWidth + 2 * bleed))
            layout(constraints.maxWidth, placed.height) { placed.place(-bleed, 0) }
        }
        .drawWithContent {
            drawContent()
            val thick = 1.dp.toPx()
            if (first) drawRect(line, size = Size(size.width, thick))
            drawRect(line, Offset(0f, size.height - thick), Size(size.width, thick))
        }
    val shape = RoundedCornerShape(
        topStart = if (first) 20.dp else 0.dp, topEnd = if (first) 20.dp else 0.dp,
        bottomStart = if (last) 20.dp else 0.dp, bottomEnd = if (last) 20.dp else 0.dp,
    )
    return this
        .padding(top = if (first) 8.dp else 0.dp)
        .wrapContentWidth(Alignment.CenterHorizontally)
        .widthIn(max = 640.dp)
        .fillMaxWidth()
        .clip(shape)
        .background(Theme.surface)
        .drawWithContent {
            drawContent()
            // The whole outline, with an open end left outside so that only the sides and the line below show.
            val thick = 1.dp.toPx()
            val round = 20.dp.toPx()
            val above = if (first) 0f else 2 * round
            clipRect {
                drawRoundRect(
                    line, Offset(thick / 2, thick / 2 - above),
                    Size(size.width - thick, size.height - thick + above + if (last) 0f else 2 * round),
                    CornerRadius(round), Stroke(thick),
                )
                if (!last) drawRect(line, Offset(0f, size.height - thick), Size(size.width, thick))
            }
        }
}

/** Two side by side, or from 120 dp each when there are more, each 4 by 3. */
@Composable
fun FeedPhotoGrid(urls: List<String>, photo: @Composable (String, Modifier) -> Unit) = BoxWithConstraints(Modifier.fillMaxWidth()) {
    val columns = if (urls.size == 2) 2 else ((maxWidth + 6.dp) / 126.dp).toInt().coerceAtLeast(2)
    Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
        for (row in urls.chunked(columns)) Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
            for (url in row) photo(url, Modifier.weight(1f).aspectRatio(4f / 3f))
            repeat(columns - row.size) { Spacer(Modifier.weight(1f)) }
        }
    }
}

@Composable
fun FeedExploreBanner() {
    val line = Theme.accent.copy(alpha = 0.35f)
    Text(
        buildAnnotatedString {
            withStyle(SpanStyle(fontWeight = FontWeight.SemiBold)) { append("Explore mode:") }
            append(" surfacing fresh, high-signal perspectives outside your usual boosted topics (muted topics stay hidden).")
        },
        Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(12.dp))
            .background(Theme.sunken)
            .drawWithContent {
                drawContent()
                val dash = PathEffect.dashPathEffect(floatArrayOf(4.dp.toPx(), 3.dp.toPx()))
                drawRoundRect(line, cornerRadius = CornerRadius(12.dp.toPx()), style = Stroke(2.dp.toPx(), pathEffect = dash))
            }
            .padding(horizontal = 14.dp, vertical = 10.dp),
        fontSize = 13.sp,
        lineHeight = 18.sp,
        color = Theme.text,
    )
}

/** How many tiles fit side by side in the list, each at least 260 dp wide. */
@Composable
fun wallColumns(): Int {
    val screen = LocalConfiguration.current.screenWidthDp
    // From 840 dp the sidebar takes part of it.
    val list = minOf(if (screen >= 840) screen - 320 else screen, 720) - 32
    return ((list + 12) / 272).coerceAtLeast(1)
}

@Composable
fun FeedWallRow(items: List<dev.notesapp.core.StreamItem>, columns: Int, tile: @Composable (Card) -> Unit) {
    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(12.dp), verticalAlignment = Alignment.Top) {
        for (item in items) Box(Modifier.weight(1f)) { tile(item.card) }
        repeat(columns - items.size) { Spacer(Modifier.weight(1f)) }
    }
}

/** The first picture of a Visual Wall tile, whole, with how many more there are. */
@Composable
fun FeedWallMedia(card: Card, images: List<String>, allowProxy: Boolean, onOpenPhoto: (String) -> Unit) {
    val photos = remember(card.id, card.updatedAt) { Doc.photoIds(card.content) }
    val total = if (images.isNotEmpty()) images.size else photos.size
    if (total == 0) return
    Box(Modifier.fillMaxWidth().background(Theme.sunken), contentAlignment = Alignment.Center) {
        val shape = Modifier.fillMaxWidth().heightIn(min = 120.dp, max = 280.dp)
        val first = images.firstOrNull()
        if (first != null) {
            FeedRemoteImage(
                url = first,
                contentDescription = "Post image",
                modifier = shape,
                contentScale = ContentScale.Fit,
                allowProxy = allowProxy,
                maxDim = 960,
                showBrokenLink = false,
                isSticker = FeedDisplay.isDcardStickerUrl(first),
                onClick = { onOpenPhoto(first) },
            )
        } else {
            val model = LocalModel.current
            val picture by produceState<Bitmap?>(null, photos[0]) { value = Attachments.bitmap(photos[0], model, 1200) }
            picture?.let { Image(it.asImageBitmap(), "Post image", shape, contentScale = ContentScale.Fit) } ?: Spacer(shape)
        }
        if (total > 1) {
            Text(
                "+${total - 1}",
                Modifier
                    .align(Alignment.BottomEnd)
                    .padding(8.dp)
                    .clip(RoundedCornerShape(50))
                    .background(Color.Black.copy(alpha = 0.6f))
                    .padding(horizontal = 7.dp, vertical = 3.dp),
                fontSize = 11.sp, lineHeight = 15.sp,
                fontWeight = FontWeight.SemiBold,
                color = Color.White,
            )
        }
    }
}

/** Why a post ranks where it does, with Boost and Less for its topic and author. */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun FeedWhyRanked(ranked: RankedFeedItem) {
    val model = LocalModel.current
    val revision = FeedInteractionsStore.version
    val profile = remember(revision, model.accountId) { FeedInteractionsStore.serverProfileOf(model.accountId) }
    val canChange = profile != null &&
        FeedInteractionsStore.canInteractWithFeedCard(ranked.card, model.vault(ranked.card.vaultId), model.viewOnly)
    val topic = ranked.ai?.labels?.firstOrNull { FeedDigest.feedLabelKey(it).isNotEmpty() }
    val author = ranked.card.feed?.author?.takeIf {
        FeedDigest.feedAuthorKey(it).isNotEmpty() && !FeedDisplay.isGenericAnonymousAuthor(it)
    }
    var saving by remember { mutableStateOf(false) }

    fun save(patch: (FeedTasteProfile) -> FeedTasteProfilePatch, toast: String) {
        val account = model.accountId
        val current = FeedInteractionsStore.serverProfileOf(account) ?: return
        val lockedBefore = model.lockedVaults
        saving = true
        model.scope.launch {
            try {
                val saved = model.api.saveFeedTasteProfile(patch(current)).profile
                if (model.accountId != account) return@launch
                FeedAutoSummarizeCache.updatePrefs(account, saved)
                FeedInteractionsStore.updateProfile(account, saved)
                // It names a topic or author, which may be of a space locked meanwhile.
                if (lockedBefore.containsAll(model.lockedVaults)) model.say(toast)
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                if (model.accountId == account) model.say(PttFeeds.friendlyError(e, "Could not update your feed algorithm."))
            } finally {
                saving = false
            }
        }
    }

    Column(
        Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(8.dp))
            .background(Theme.sunken)
            .border(1.dp, Theme.line, RoundedCornerShape(8.dp))
            .padding(horizontal = 9.dp, vertical = 7.dp),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        Text("Why ranked #${ranked.score}:", fontSize = 11.5.sp, fontWeight = FontWeight.SemiBold, color = Theme.text)
        if (ranked.reasons.isEmpty()) {
            Text("Baseline chronological & quality score", fontSize = 11.5.sp, color = Theme.muted)
        } else {
            FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                for (reason in ranked.reasons) {
                    val up = reason.delta >= 0
                    Text(
                        "${reason.text} (${if (up) "+" else ""}${reason.delta})",
                        Modifier
                            .clip(RoundedCornerShape(999.dp))
                            .background(if (up) Theme.accentSoft else Theme.alert.copy(alpha = 0.12f))
                            .padding(horizontal = 7.dp, vertical = 2.dp),
                        fontSize = 11.sp, lineHeight = 15.sp,
                        color = if (up) Theme.accent else Theme.alert,
                    )
                }
            }
        }
        if (canChange && (topic != null || author != null)) {
            FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                fun weigh(label: String, weight: Double): (FeedTasteProfile) -> FeedTasteProfilePatch =
                    { FeedTasteProfilePatch(labelWeights = it.labelWeights + (FeedDigest.feedLabelKey(label) to weight)) }
                if (topic != null) {
                    WeightButton("Boost #$topic", !saving) { save(weigh(topic, 2.0), "Boosted #$topic") }
                    WeightButton("Less #$topic", !saving) { save(weigh(topic, -2.0), "Dialed down #$topic") }
                }
                if (author != null) {
                    WeightButton("Boost $author", !saving) {
                        save({ FeedTasteProfilePatch(authorWeights = it.authorWeights + (FeedDigest.feedAuthorKey(author) to 2.0)) }, "Boosted $author")
                    }
                }
            }
        }
    }
}

@Composable
private fun WeightButton(label: String, enabled: Boolean, onClick: () -> Unit) {
    Text(
        label,
        Modifier
            .clip(RoundedCornerShape(8.dp))
            .background(Theme.surface)
            .border(1.dp, Theme.line, RoundedCornerShape(8.dp))
            .clickable(enabled = enabled, onClick = onClick)
            .padding(horizontal = 10.dp, vertical = 6.dp),
        fontSize = 12.sp,
        fontWeight = FontWeight.Medium,
        color = if (enabled) Theme.text else Theme.muted,
    )
}

/** A post while picking: it keeps its look, and anywhere on it picks it. */
@Composable
fun FeedPickableCard(picked: Boolean, onSurface: Boolean, onPick: () -> Unit, content: @Composable () -> Unit) {
    val shape = RoundedCornerShape(if (onSurface) 0.dp else 14.dp)
    Box {
        content()
        Box(
            Modifier
                .matchParentSize()
                .clip(shape)
                .then(if (picked) Modifier.background(Theme.accent.copy(alpha = 0.12f)).border(2.dp, Theme.accent, shape) else Modifier)
                .toggleable(picked, role = Role.Checkbox, onValueChange = { onPick() })
                .semantics { contentDescription = "Select post" },
        )
    }
}
