package dev.notesapp.app

import android.content.Context
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import dev.notesapp.core.CardLocation
import dev.notesapp.core.Gazetteer
import dev.notesapp.core.PhotoFacts
import dev.notesapp.core.PhotoPlace
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.MainScope
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/**
 * The world's towns, to name places on the device (`Gazetteer`): the web's own list, in the app, read the first time a
 * place is named.
 */
object PlaceNames {
    private var context: Context? = null
    private val scope: CoroutineScope = MainScope()
    private var loading = false
    private var towns by mutableStateOf<Gazetteer?>(null)
    /** Names already found, as a page of bubbles asks for the same few again and again. */
    private val named = HashMap<PhotoPlace, String>()

    fun init(context: Context) { this.context = context.applicationContext }

    /** The towns once they're read; asking has them read. */
    val ready: Gazetteer?
        get() {
            val from = context
            if (towns == null && !loading && from != null) {
                loading = true
                scope.launch {
                    towns = withContext(Dispatchers.Default) {
                        Gazetteer(runCatching { from.assets.open("cities.tsv").bufferedReader().use { it.readText() } }.getOrDefault(""))
                    }
                }
            }
            return towns
        }

    /** "Kyoto, Japan" for where something was written or taken; null until the towns are read, or far from any. */
    fun name(place: PhotoPlace): String? {
        val list = ready ?: return null
        if (named.size > 5000) named.clear()
        return named.getOrPut(place) { list.nearest(place)?.label() ?: "" }.ifEmpty { null }
    }

    /** What a place is called: its own name, else its town's, else its coordinates. */
    fun name(location: CardLocation): String = location.label?.trim()?.ifEmpty { null } ?: name(location.place) ?: location.displayName
}

val CardLocation.place get() = PhotoPlace(lat, lng)

/** Where a photo was taken: as this account knows it, else as an old block says. */
fun AppModel.placeOfPhoto(id: String, facts: PhotoFacts?): PhotoPlace? = photoPlaces[id]?.place ?: facts?.place
