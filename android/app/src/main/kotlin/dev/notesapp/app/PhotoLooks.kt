package dev.notesapp.app

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import dev.notesapp.core.PhotoSignature
import dev.notesapp.core.Repository
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonPrimitive
import kotlin.coroutines.coroutineContext

/**
 * What photos taken moments apart look like (`PhotoSignature`), so Photos stacks a shot retaken rather than any two
 * taken close together, as the web's `photoHash.ts`. Only those near the screen are looked at, each once: kept with the
 * account on this device, except a locked-away space's, kept in memory only.
 */
class PhotoLooks {
    /** Each photo looked at, by the photo shown; null for one that couldn't be read. */
    var signatures by mutableStateOf<Map<String, PhotoSignature?>>(emptyMap()); private set
    private var readFrom: Repository? = null
    private val sealed = mutableSetOf<String>()

    /** Forgets them, as the account changes. */
    fun forget() {
        signatures = emptyMap()
        readFrom = null
        sealed.clear()
    }

    /** Looks at the photos (by the photo shown, with their space) not looked at yet, saying what it finds as it goes. */
    suspend fun look(wanted: Map<String, String>, model: AppModel) {
        val repo = model.repo
        if (readFrom !== repo) {
            readFrom = repo
            val saved = read(repo)
            if (readFrom !== repo) return
            signatures = saved + signatures
        }
        val missing = wanted.filterKeys { it !in signatures }
        if (missing.isEmpty()) return
        val found = signatures.toMutableMap()
        var kept = false
        try {
            for ((id, vault) in missing) {
                coroutineContext.ensureActive()
                if (readFrom !== repo) return
                val sig = signature(id, model)
                if (readFrom !== repo) return
                found[id] = sig
                if (model.vault(vault)?.isEncrypted == true) sealed.add(id) else kept = true
                if (found.size % 6 == 0) signatures = found.toMap()
            }
        } finally {
            if (readFrom === repo) {
                signatures = found.toMap()
                if (kept) {
                    val out = found.entries.mapNotNull { (id, s) ->
                        if (s != null && id !in sealed) id to JsonPrimitive(s.encode()) else null
                    }.takeLast(MAX_KEPT)
                    withContext(NonCancellable) {
                        runCatching { repo.setMetaString(KEY, JsonObject(out.toMap()).toString()) }
                    }
                }
            }
        }
    }

    private suspend fun read(repo: Repository): Map<String, PhotoSignature?> = runCatching {
        val raw = repo.metaString(KEY) ?: return emptyMap()
        (Json.parseToJsonElement(raw) as JsonObject).mapNotNull { (id, v) -> v.jsonPrimitive.contentOrNull?.let(PhotoSignature::decode)?.let { id to it } }.toMap()
    }.getOrDefault(emptyMap())

    /** The photo's 9×9 cells averaged, from a copy small enough to read quickly and big enough to agree with the web's. */
    private suspend fun signature(id: String, model: AppModel): PhotoSignature? {
        val data = Attachments.data(id, model) ?: return null
        return withContext(Dispatchers.Default) {
            val small = Attachments.decodeScaled(data, 256, software = true) ?: return@withContext null
            val px = IntArray(small.width * small.height).also { small.getPixels(it, 0, small.width, 0, 0, small.width, small.height) }
            PhotoSignature.fromPixels(small.width, small.height, px)
        }
    }

    private companion object {
        const val KEY = "photoSignatures"
        const val MAX_KEPT = 8000
    }
}
