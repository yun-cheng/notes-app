package dev.notesapp.core

import kotlin.math.abs
import kotlin.math.floor
import kotlinx.serialization.Serializable

/** Something learned about what someone reads, strong enough to offer as a setting of their own. */
data class FeedTasteSuggestion(
    val bucket: Bucket,
    val key: String,
    val display: String,
    val learned: Double,
    val weight: Double,
    val reason: String,
) {
    enum class Bucket { authorWeights, kindWeights, labelWeights, sourceWeights }

    val isBoost: Boolean get() = weight > 0
}

/** A PTT board that isn't followed yet, which someone might like. */
@Serializable
data class FeedBoardDiscovery(
    val board: String,
    val label: String = "",
    val reason: String = "",
    val samplePosts: List<Sample> = emptyList(),
) {
    @Serializable
    data class Sample(val title: String, val url: String = "", val pushLabel: String = "")
}

/** What For You offers above its posts, as the web's `computeTasteCheckInSuggestions` and its suggested board. */
object FeedCheckIn {
    private const val THRESHOLD = 0.75
    private const val COOLDOWN_MS = 7 * 86_400_000L

    /** Said of a suggested board while a private feed is locked: the server's reason may name a topic read there. */
    const val REASON_WITHOUT_TOPICS = "Posts similar to what you read"

    /** Up to 4, the strongest first. [allow] says which may be named, and is asked before the strongest are picked. */
    fun suggestions(
        profile: FeedTasteProfile,
        labels: Map<String, String>,
        now: Long,
        allow: (FeedTasteSuggestion) -> Boolean = { true },
    ): List<FeedTasteSuggestion> {
        if (profile.checkinDismissedAt > 0L && now - profile.checkinDismissedAt < COOLDOWN_MS) return emptyList()
        val out = ArrayList<FeedTasteSuggestion>()

        fun add(bucket: FeedTasteSuggestion.Bucket, key: String, display: String, learned: Double, reason: String) {
            out += FeedTasteSuggestion(bucket, key, display, learned, if (learned > 0) 2.0 else -2.0, reason)
        }

        fun collect(bucket: FeedTasteSuggestion.Bucket, learned: Map<String, Double>, set: Map<String, Double>, name: (String) -> String?) {
            for ((key, value) in learned) {
                if (key.isEmpty() || abs(value) < THRESHOLD || (set[key] ?: 0.0) != 0.0) continue
                val display = name(key) ?: continue
                add(bucket, key, display, value, if (value > 0) "You've consistently engaged with $display" else "You've been dialing down $display")
            }
        }
        collect(FeedTasteSuggestion.Bucket.labelWeights, profile.learnedLabels, profile.labelWeights) { "#${labels[it] ?: it}" }
        collect(FeedTasteSuggestion.Bucket.authorWeights, profile.learnedAuthors, profile.authorWeights) {
            if (it.startsWith("@") || it.any(Char::isWhitespace)) it else "@$it"
        }
        collect(FeedTasteSuggestion.Bucket.kindWeights, profile.learnedKinds, profile.kindWeights) { FeedDigest.FEED_KIND_LABELS[it] }
        for ((key, stat) in profile.sourceStats) {
            if (key.isEmpty() || (profile.sourceWeights[key] ?: 0.0) != 0.0) continue
            val (a, b) = FeedDigest.decayed(stat, now)
            if (a + b < 7) continue
            val mean = a / (a + b)
            if (mean < 0.72 && mean > 0.28) continue
            val display = FeedDigest.formatSourceKeyLabel(key)
            val learned = floor((mean - 0.5) * 400 + 0.5) / 100
            add(FeedTasteSuggestion.Bucket.sourceWeights, key, display, learned, if (mean >= 0.72) "You frequently read $display" else "You usually skip $display")
        }
        return out.filter(allow)
            .sortedWith(compareByDescending<FeedTasteSuggestion> { abs(it.learned) }.thenBy { it.bucket.name }.thenBy { it.key })
            .take(4)
    }

    /** What saving [suggestions] changes, keeping what's set already. */
    fun patch(profile: FeedTasteProfile, suggestions: List<FeedTasteSuggestion>, done: Boolean): FeedTasteProfilePatch {
        fun with(bucket: FeedTasteSuggestion.Bucket, set: Map<String, Double>): Map<String, Double>? =
            suggestions.filter { it.bucket == bucket }.takeIf { it.isNotEmpty() }?.let { new -> set + new.associate { it.key to it.weight } }
        return FeedTasteProfilePatch(
            labelWeights = with(FeedTasteSuggestion.Bucket.labelWeights, profile.labelWeights),
            authorWeights = with(FeedTasteSuggestion.Bucket.authorWeights, profile.authorWeights),
            kindWeights = with(FeedTasteSuggestion.Bucket.kindWeights, profile.kindWeights),
            sourceWeights = with(FeedTasteSuggestion.Bucket.sourceWeights, profile.sourceWeights),
            dismissCheckIn = if (done) true else null,
        )
    }

    /**
     * The space a suggested PTT board is followed in: this one if it has PTT, else one named PTT, else the first with a
     * PTT post. Never one that's locked, which a message about it would name.
     */
    fun followIn(vaults: List<Vault>, current: String?, locked: Set<String>, withPtt: List<String>): Vault? {
        val open = vaults.filter { !it.isEncrypted && !it.isWithheld && it.id !in locked && it.isAdmin }
        val named = open.filter { PTT_NAME.containsMatchIn(it.name.trim()) }
        return open.firstOrNull { it.id == current && (it in named || it.id in withPtt) }
            ?: named.firstOrNull()
            ?: withPtt.firstNotNullOfOrNull { id -> open.firstOrNull { it.id == id } }
    }

    private val PTT_NAME = Regex("^ptt\\b", RegexOption.IGNORE_CASE)
}
