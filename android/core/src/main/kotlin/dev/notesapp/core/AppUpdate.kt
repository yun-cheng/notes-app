package dev.notesapp.core

import kotlinx.serialization.Serializable

/** The newest release of an app, as its GitHub workflow publishes it (`android.json` in the `app-updates` release). */
@Serializable
data class AppUpdate(
    val version: String,
    val code: Long,
    val url: String,
    val size: Long,
    val sha256: String,
    val abis: Map<String, Artifact> = emptyMap(),
) {
    @Serializable
    data class Artifact(val url: String, val size: Long, val sha256: String)

    /** Picks the first ABI-specific artifact matching [supportedAbis], falling back to the universal APK. */
    fun resolve(supportedAbis: List<String>, local: Boolean = false): AppUpdate {
        for (abi in supportedAbis) {
            val art = abis[abi] ?: continue
            if (isValidArtifact(art.url, art.size, art.sha256, local)) {
                return copy(url = art.url, size = art.size, sha256 = art.sha256)
            }
        }
        return this
    }

    companion object {
        const val DAY = 24 * 3_600_000L
        private val SHA_REGEX = Regex("[0-9a-f]{64}")

        private fun isValidArtifact(url: String, size: Long, sha256: String, local: Boolean) =
            size > 0 && SHA_REGEX.matches(sha256) && (url.startsWith("https://") || (local && url.startsWith("http://")))

        /** The release in `text`, or null when it isn't one that can be checked once downloaded. Not over plain HTTP, but from `local`. */
        fun parse(text: String, local: Boolean = false): AppUpdate? = runCatching { json.decodeFromString(serializer(), text) }.getOrNull()
            ?.takeIf { it.code > 0 && isValidArtifact(it.url, it.size, it.sha256, local) }
            ?.let { u -> u.copy(abis = u.abis.filterValues { art -> isValidArtifact(art.url, art.size, art.sha256, local) }) }

        /** Whether a day has gone by since `then`. A clock set back doesn't put it off. */
        fun dayPast(then: Long, now: Long) = now - then >= DAY || then > now
    }
}
