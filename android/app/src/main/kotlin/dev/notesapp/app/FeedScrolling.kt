package dev.notesapp.app

import androidx.compose.foundation.lazy.LazyListState

/**
 * Finds the feed posts that were on screen for a while and then left past the top. One that left at the bottom, or because
 * the list changed, isn't passed.
 */
internal class FeedPassTracker(private val minVisibleMs: Long = FeedSignalCollector.SKIP_VISIBLE_MIN_MS) {
    private var rows: List<String> = emptyList()
    private val since = HashMap<String, Long>()

    /**
     * The posts passed since the last look.
     * @param rows the posts drawn, in order
     * @param onScreen those any part of which shows, and whether enough of it does to be seen
     * @param isAbove whether a post's row is above the first one on screen
     */
    fun look(rows: List<String>, onScreen: Map<String, Boolean>, now: Long, isAbove: (String) -> Boolean): List<String> {
        if (rows !== this.rows) {
            // More drawn at the end moves nothing.
            if (rows.size < this.rows.size || rows.subList(0, this.rows.size) != this.rows) since.clear()
            this.rows = rows
        }
        for ((id, enough) in onScreen) if (enough) since.putIfAbsent(id, now)
        val passed = ArrayList<String>()
        val left = since.entries.iterator()
        while (left.hasNext()) {
            val (id, at) = left.next()
            if (id in onScreen) continue
            left.remove()
            if (now - at >= minVisibleMs && isAbove(id)) passed += id
        }
        return passed
    }
}

/** Whether someone has read on since a feed's refresh was asked for: further down than the highest the list has been since. */
internal class FeedReadingOn(private val slackPx: Float) {
    /** @property left how much of the row at the top still shows */
    private data class Place(val row: Int, val key: Any?, val offset: Int, val left: Int)

    private var list: LazyListState? = null
    private var rowOf: (Any?) -> Int? = { null }
    private var highest: Place? = null

    private fun here(): Place? {
        val list = list ?: return null
        val laidOut = list.layoutInfo.visibleItemsInfo
        val top = laidOut.firstOrNull { it.index == list.firstVisibleItemIndex }
        // Just sent elsewhere: its rows aren't laid out there yet.
        if (top == null && laidOut.isNotEmpty()) return null
        val offset = list.firstVisibleItemScrollOffset
        return Place(list.firstVisibleItemIndex, top?.key, offset, (top?.size ?: 0) - offset)
    }

    /** The rows above it may have changed since, with nothing scrolled. */
    private fun Place.now() = copy(row = rowOf(key) ?: row)

    fun attach(list: LazyListState, rowOf: (Any?) -> Int?) {
        this.list = list
        this.rowOf = rowOf
    }

    fun detach(list: LazyListState) {
        if (this.list === list) this.list = null
    }

    fun start() {
        highest = here()
    }

    fun follow() {
        val now = here() ?: return
        val was = highest?.now() ?: return
        highest = if (now.row < was.row || now.row == was.row && now.offset < was.offset) now else was
    }

    fun isFurtherDown(): Boolean {
        val now = here() ?: return false
        val from = highest?.now() ?: return false
        return when (now.row - from.row) {
            0 -> now.offset - from.offset > slackPx
            1 -> from.left + now.offset > slackPx
            else -> now.row > from.row
        }
    }
}
