package dev.notesapp.core

import kotlinx.serialization.Serializable
import kotlin.math.abs

/** A feed post read, or marked unread again, as a device sends it (`PUT /api/feeds/reads`) and gets others' back. */
@Serializable
data class FeedReadChange(
    val cardId: String,
    /** When it was: the latest wins, whichever device's reaches the server last. */
    val at: Long,
    val read: Boolean,
)

/** Which feed posts an account has read, and when, kept on the device. Mirrors the web's `feedReadState.ts`. */
object FeedReads {
    const val MAX_ENTRIES = 2000
    /** The post read last isn't read again this soon: a screen drawn twice marks it twice. */
    private const val RE_READ_MIN_MS = 1000L
    /** The server's time for what was read here differs a little by the request's time on its way. */
    private const val SAME_TIME_MS = 2000L

    /** A changed copy of the read times, and what to send. */
    data class Marked(val times: Map<String, Long>, val change: FeedReadChange)

    data class Remote(val times: Map<String, Long>, val read: Set<String>, val unread: Set<String>)

    /** Marks a post read, or read again. Null when it was only just read. */
    fun markRead(times: Map<String, Long>, cardId: String, now: Long): Marked? {
        if (cardId.isBlank()) return null
        val latest = times.values.maxOrNull() ?: 0L
        // A time far ahead of this clock came from another device's, and isn't followed.
        val recent = times.values.filter { it <= now + 10_000L }.maxOrNull() ?: 0L
        val at = maxOf(now, recent + 1)
        val before = times[cardId]
        if (before != null && before == latest && abs(at - before) < RE_READ_MIN_MS) return null
        return Marked(trim(times + (cardId to at)), FeedReadChange(cardId, at, read = true))
    }

    /** Marks a post unread. Null when it wasn't read. */
    fun markUnread(times: Map<String, Long>, cardId: String, now: Long): Marked? {
        val readAt = times[cardId] ?: return null
        // After the reading it takes back, even if that was stamped a moment ahead.
        return Marked(times - cardId, FeedReadChange(cardId, maxOf(now, readAt + 1), read = false))
    }

    /**
     * Takes in what the server has, which has already settled on the latest action on each post, unless one done here
     * since is still to be sent (`pending`). Null when nothing changes.
     */
    fun applyRemote(times: Map<String, Long>, reads: List<FeedReadChange>, pending: Set<String>): Remote? {
        val next = HashMap(times)
        val read = HashSet<String>()
        val unread = HashSet<String>()
        for (change in reads) {
            if (change.cardId in pending) continue
            val here = next[change.cardId]
            if (change.read) {
                if (here != null && abs(here - change.at) < SAME_TIME_MS) continue
                next[change.cardId] = change.at
                if (here == null) read.add(change.cardId)
            } else if (here != null) {
                next.remove(change.cardId)
                unread.add(change.cardId)
            }
        }
        return if (next == times) null else Remote(trim(next), read, unread)
    }

    private fun trim(times: Map<String, Long>): Map<String, Long> =
        if (times.size <= MAX_ENTRIES) times
        else times.entries.sortedByDescending { it.value }.take(MAX_ENTRIES).associate { it.key to it.value }
}

/** What was read or marked unread here and is still to be sent, and how far the server's answers have been taken in. */
@Serializable
data class FeedReadOutbox(
    val pending: Map<String, FeedReadChange> = emptyMap(),
    /** The `at` of the server's last answer; null until this device first syncs its read status. */
    val cursor: Long? = null,
) {
    val waiting: List<FeedReadChange> get() = pending.values.sortedWith(compareBy({ it.at }, { it.cardId }))
    val since: Long get() = maxOf(0L, (cursor ?: 0L) - OVERLAP_MS)

    fun queue(change: FeedReadChange) = copy(pending = pending + (change.cardId to change))

    /** Before this device's first sync: what was read here before read status was synced goes up too. */
    fun startIfNeeded(times: Map<String, Long>, now: Long): FeedReadOutbox {
        if (cursor != null) return this
        val earlier = times.filterValues { it > now - FIRST_SEND_MS }.mapValues { (id, at) -> FeedReadChange(id, at, read = true) }
        return copy(pending = earlier + pending)
    }

    /** The server has these. One changed again while it was sending is still to send. */
    fun sent(batch: List<FeedReadChange>): FeedReadOutbox {
        val done = batch.associateBy { it.cardId }
        return copy(pending = pending.filterNot { (id, change) -> done[id] == change })
    }

    fun received(at: Long) = copy(cursor = maxOf(cursor ?: 0L, at))

    companion object {
        /** The most posts one request may hold (`MAX_READS_PER_REQUEST`). */
        const val BATCH_SIZE = 500
        /** How far back a device's first send goes: a feed shows little that's older, and each post sent is a write. */
        private const val FIRST_SEND_MS = 30 * 86_400_000L
        /** Asked for again from a little before the last answer, in case two of the server's clocks disagree. */
        private const val OVERLAP_MS = 60_000L
    }
}
