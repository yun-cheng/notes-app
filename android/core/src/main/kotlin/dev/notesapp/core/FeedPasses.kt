package dev.notesapp.core

import kotlinx.serialization.Serializable
import kotlin.math.max
import kotlin.math.min

/**
 * How often someone scrolled past a feed post without opening it.
 * @property comments how many the post had the last time, or null if its source doesn't say
 */
@Serializable
data class FeedPass(val times: Int, val comments: Int? = null)

/** What scrolling past a post takes off its score in For You, as the web's `feedPasses.ts`. `spec/vectors/feed-passes.json` holds them to it. */
object FeedPasses {
    /** More than this changes nothing. */
    const val MAX = 3

    /** By times passed. Scores mostly run from 20 to 130. */
    private val penalties = listOf(
        null,
        FeedRankReason("Scrolled past once", -12),
        FeedRankReason("Scrolled past twice", -35),
        FeedRankReason("Scrolled past 3 times or more", -120),
    )

    fun commentCount(feed: CardFeedSource?): Int? = (feed?.dcardCommentCount ?: feed?.pttCommentCount)?.takeIf { it >= 0 }

    /** Whether a post has gained so many comments since it was passed that it's worth another look: half as many again, and 20 or more. */
    fun isRevived(pass: FeedPass, commentsNow: Int?): Boolean {
        val then = pass.comments ?: return false
        return commentsNow != null && commentsNow - then >= max(20.0, then * 0.5)
    }

    /** Null for nothing taken off. One revived by comments counts one pass fewer. */
    fun penalty(pass: FeedPass?, feed: CardFeedSource?): FeedRankReason? {
        if (pass == null) return null
        val times = min(MAX, pass.times) - if (isRevived(pass, commentCount(feed))) 1 else 0
        return penalties[max(0, times)]
    }
}
