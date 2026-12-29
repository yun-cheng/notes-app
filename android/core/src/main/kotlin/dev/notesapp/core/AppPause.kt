package dev.notesapp.core

import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import java.net.URLDecoder

/**
 * Whether the owner has paused this version of the app for a fault in it, as the web's `src/state/appPaused.ts`. Each
 * request says which version this is and each answer says whether it's paused, so it's as fresh as the last one. The
 * server decides, and turns this version's changes away: they wait here until the app is updated.
 */
object AppPause {
    const val HEADER = "X-App-Version"
    const val PAUSED = "X-App-Paused"

    /** "android 2026.12.29.15", set as the app starts. */
    @Volatile var app: String? = null

    private val heard = MutableStateFlow<String?>(null)
    /** What to tell the person, or null when this version isn't paused. */
    val words: StateFlow<String?> = heard.asStateFlow()

    fun heard(header: String?) {
        heard.value = header?.let {
            val why = if (it == "1") "" else runCatching { URLDecoder.decode(it.replace("+", "%2B"), "UTF-8") }.getOrDefault("")
            say(why)
        }
    }

    private fun say(why: String) =
        "This version of Notes is paused because of a problem${if (why.isEmpty()) "." else ": $why"} What you write is safe on this device and syncs once you update."
}
