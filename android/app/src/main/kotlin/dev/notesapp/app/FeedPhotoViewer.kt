package dev.notesapp.app

import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import dev.notesapp.core.Card
import dev.notesapp.core.Doc
import dev.notesapp.core.FeedDisplay
import dev.notesapp.core.FeedPostMedia

/** A photo pressed in a feed post, and those it's paged with: a comment's or a link's own, or null for all of the post's. */
data class FeedPhotoPress(val url: String, val among: List<String>? = null)

/** The photos of a post, its saved ones first, or of one comment, in the app's own viewer, as the web's `FeedPhotoLightbox`. */
@Composable
fun FeedPhotoViewer(card: Card, press: FeedPhotoPress, allowProxy: Boolean, dismiss: () -> Unit) {
    // As they were when opened: saving one to Drive moves it to the post's own.
    val (photos, start) = remember(press) {
        val feed = card.feed
        val urls = press.among ?: feed?.let { FeedPostMedia.photoUrls(card.content, it) }.orEmpty()
        val key = FeedDisplay.feedImageDedupeKey(press.url)
        val pressed = urls.firstOrNull { it == press.url } ?: urls.firstOrNull { key != null && FeedDisplay.feedImageDedupeKey(it) == key }
        if (pressed == null) return@remember listOf(press.url) to press.url
        val saved = if (press.among == null) Doc.photoIds(card.content) else emptyList()
        (saved + urls) to pressed
    }
    MediaViewer(
        photos.map { Doc.Media.Photo(it) }, start, card.vaultId,
        feedPost = card.takeIf { press.among == null }, proxyPhotos = allowProxy, dismiss = dismiss,
    )
}
