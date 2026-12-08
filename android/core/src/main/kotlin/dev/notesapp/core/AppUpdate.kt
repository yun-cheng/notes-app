package dev.notesapp.core

import kotlinx.serialization.Serializable

/** The newest release of an app, as its GitHub workflow publishes it (`android.json` in the `app-updates` release). */
@Serializable
data class AppUpdate(val version: String, val code: Long, val url: String, val size: Long, val sha256: String) {
    companion object {
        const val DAY = 24 * 3_600_000L

        /** The release in `text`, or null when it isn't one that can be checked once downloaded. Not over plain HTTP, but from `local`. */
        fun parse(text: String, local: Boolean = false): AppUpdate? = runCatching { json.decodeFromString(serializer(), text) }.getOrNull()
            ?.takeIf { it.code > 0 && it.size > 0 && Regex("[0-9a-f]{64}").matches(it.sha256) && (it.url.startsWith("https://") || local) }

        /** Whether a day has gone by since `then`. A clock set back doesn't put it off. */
        fun dayPast(then: Long, now: Long) = now - then >= DAY || then > now
    }
}
