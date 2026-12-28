package dev.notesapp.app

import androidx.compose.foundation.layout.size
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Image
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import dev.notesapp.core.ApiError
import dev.notesapp.core.Card
import dev.notesapp.core.FeedPostMedia
import dev.notesapp.core.get
import dev.notesapp.core.obj
import dev.notesapp.core.with
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonElement

/** Saves feed posts' photos to Drive, as the entry's own, as the web's `useSaveFeedImagesToDrive`. */
object FeedPhotoSaving {
    /** Posts being saved, and how far each has got, so none is saved twice at once. */
    val running = mutableStateMapOf<String, Pair<Int, Int>>()

    /** A post's photos that can be saved: those only on their site so far. */
    fun photosToSave(model: AppModel, card: Card): List<String> {
        val feed = card.feed ?: return emptyList()
        if (card.deleted || card.sealed || !model.canEdit(card)) return emptyList()
        return FeedPostMedia.photoUrls(card.content, feed)
    }

    /** Fetches a post's photos, or `only` one, and keeps them at its top. Some may have expired; the rest are still saved. */
    fun save(model: AppModel, card: Card, only: String? = null) {
        val urls = photosToSave(model, card).filter { only == null || it == only }
        if (urls.isEmpty() || card.id in running) return
        running[card.id] = 0 to urls.size
        model.scope.launch {
            try {
                save(model, card, urls)
            } finally {
                running.remove(card.id)
            }
        }
    }

    private suspend fun save(model: AppModel, card: Card, urls: List<String>) {
        val account = model.accountId
        val vaultId = card.vaultId
        val api = model.api
        val nodes = mutableListOf<JsonElement>()
        val saved = mutableListOf<String>()
        var failed = 0
        var stopped: String? = null
        var kept = false
        try {
            for ((i, url) in urls.withIndex()) {
                try {
                    val data = api.fetchPicture(url)
                    if (model.accountId != account) return
                    if (model.vault(vaultId)?.isEncrypted == true && model.repo.keyring.key(vaultId) == null) {
                        stopped = "Open the space first to save photos."
                        break
                    }
                    nodes += Attachments.addPhoto(data, vaultId, model)
                    saved += url
                } catch (e: CancellationException) {
                    throw e
                } catch (_: ApiError.Offline) {
                    stopped = "You’re offline. Connect to the internet to save the photos."
                    break
                } catch (_: Exception) {
                    failed++
                }
                if (model.accountId != account) return
                running[card.id] = i + 1 to urls.size
            }
            if (nodes.isEmpty()) return model.say(stopped ?: "Couldn’t download the photos. Their links may have expired.")

            val after = model.repo.update(card.id) { latest ->
                val feed = latest.payload["feed"].obj
                if (latest.vaultId != vaultId || latest.deleted || feed == null) return@update latest
                val (content, source) = FeedPostMedia.withSavedPhotos(latest.content, feed, nodes, saved)
                kept = true
                latest.with("content", content).with("feed", source)
            }
            kept = kept && after != null
        } finally {
            if (!kept) Attachments.discard(nodes)
        }
        if (model.accountId != account) return
        if (!kept) return model.say("The post was moved or deleted before its photos could be saved.")
        if (Attachments.tellKept(nodes, vaultId, model) || model.accountId != account) return
        val done = "Saved ${nodes.size} ${if (nodes.size == 1) "photo" else "photos"}"
        model.say(
            if (stopped != null) "$done before stopping. $stopped"
            else "$done to Drive" + if (failed > 0) " ($failed expired or unavailable)" else "",
        )
    }
}

/** "Save 3 photos to Drive", in a post's menu. */
@Composable
fun SaveFeedPhotosItem(card: Card, onDone: () -> Unit) {
    val model = LocalModel.current
    val count = remember(card, model.viewOnly) { FeedPhotoSaving.photosToSave(model, card).size }
    val saving = FeedPhotoSaving.running[card.id]
    if (saving == null && count == 0) return
    DropdownMenuItem(
        text = {
            Text(
                when {
                    saving != null -> "Saving ${saving.first}/${saving.second}…"
                    count == 1 -> "Save photo to Drive"
                    else -> "Save $count photos to Drive"
                },
            )
        },
        leadingIcon = { Icon(Icons.Outlined.Image, null, Modifier.size(18.dp)) },
        enabled = saving == null,
        onClick = { onDone(); FeedPhotoSaving.save(model, card) },
    )
}
