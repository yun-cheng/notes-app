package dev.notesapp.app

import dev.notesapp.core.FeedNewsroomMode
import dev.notesapp.core.FeedReadFilter
import dev.notesapp.core.FeedTimeRange

/** What a feed is narrowed to and sorted by. Null is the feed's own default. */
data class FeedFilters(
    val mode: FeedNewsroomMode? = null,
    val read: FeedReadFilter? = null,
    val source: String? = null,
    val quick: FeedQuickFilter? = null,
    val time: FeedTimeRange = FeedTimeRange.ALL,
    val gender: FeedGenderFilter = FeedGenderFilter.ALL,
    val pinnedOnly: Boolean = false,
    val savedOnly: Boolean = false,
    val readSort: FeedReadSort = FeedReadSort.TIME,
    val latestSort: FeedLatestSort = FeedLatestSort.NEWEST,
)

/**
 * Each feed's filters and sort while the app is open, for coming back to it from a post, a page or another space.
 * Sensitive, a topic and the search aren't kept, so they never show again unasked.
 */
class KeptFeedFilters {
    private val kept = HashMap<String, FeedFilters>()

    fun of(feed: String): FeedFilters = kept[feed] ?: NONE

    fun keep(feed: String, filters: FeedFilters) {
        val lasting = if (filters.quick?.kind == FeedQuickFilter.Kind.TOPIC) filters.copy(quick = null) else filters
        if (lasting == NONE) kept.remove(feed) else kept[feed] = lasting
    }

    fun clear() = kept.clear()

    private companion object {
        val NONE = FeedFilters()
    }
}
