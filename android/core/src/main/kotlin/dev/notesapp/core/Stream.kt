package dev.notesapp.core

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import java.time.format.DateTimeFormatter
import kotlin.math.roundToInt

/** One bubble in the journal: the day it's grouped under and where it sorts, as the web app's `stream.ts`. */
data class StreamItem(val card: Card, val day: String, val at: Long) {
    val id get() = card.id
}

data class StreamFilter(
    val sort: Sort = Sort.Written,
    val type: EntryType? = null,
    val status: TodoStatus? = null,
    /** A preset (`today`, `yesterday`, `week`, `month`, `this-month`, `last-month`, `this-year`, `last-year`), a day, or `from..to`. */
    val `when`: String? = null,
    val tagId: String? = null,
    val vaultId: String? = null,
    /**
     * The spaces of the folder picked above the list of spaces, when it isn't All and no one space is: a view across
     * spaces (Today, the calendar, Photos) keeps to them. Set as a view is shown, not part of the page.
     */
    val vaultIds: Set<String>? = null,
    val has: Contains? = null,
    val archived: Boolean = false,
    val template: Boolean = false,
    /** Unified Scheduled messages & Reminders view (`entry_reminders` + `scheduled_cards`), shown under Type. */
    val reminder: Boolean = false,
    /** Unified cross-space Feeds hub (`More -> Feeds`). */
    val feeds: Boolean = false,
    /** Shown as a board: a tag group's ID, or `state`. */
    val board: String? = null,
    /** A layout across spaces (from More) that keeps its Space chip when narrowed to a space. */
    val across: Boolean = false,
) {
    enum class EntryType { note, todo, stack }
    enum class TodoStatus { open, done, today, upcoming, undated, waiting }
    enum class Contains { link, photo, video, audio, file, checklist, code, entry, location, hidden }
    sealed class Sort {
        data object Written : Sort()
        data object Newest : Sort()
        data object Edited : Sort()
        data object Due : Sort()
        data class Group(val id: String) : Sort()
    }

    /** Whether it mixes every space: no space, tag, status, day, Archive, templates, reminders, or feeds hub. No stream does, as on the web. */
    val mixesSpaces get() = vaultId == null && tagId == null && status == null && `when` == null && !archived && !template && !reminder && !feeds

    val isFiltered get() = type != null || status != null || `when` != null || tagId != null || vaultId != null || has != null || archived || template || reminder || feeds

    /** Whether a filter that can be taken off narrows it: a space's own page is that space, not a filter on it. */
    val isNarrowed get() = (if (across) this else copy(vaultId = null)).isFiltered
    val effectiveType get() = if (status != null) EntryType.todo else type

    /** The web app's address for this view of the journal, which names its draft. */
    val journalPath: String
        get() {
            val items = mutableListOf<Pair<String, String>>()
            when (sort) {
                Sort.Newest -> items.add("sort" to "newest")
                Sort.Edited -> items.add("sort" to "edited")
                Sort.Due -> items.add("sort" to "due")
                is Sort.Group -> items.add("sort" to "group:${sort.id}")
                Sort.Written -> {}
            }
            type?.let { items.add("type" to it.name) }
            status?.let { items.add("status" to it.name) }
            `when`?.let { items.add("when" to it) }
            tagId?.let { items.add("tag" to it) }
            vaultId?.let { items.add("vault" to it) }
            has?.let { items.add("has" to it.name) }
            if (template) items.add("template" to "1")
            if (reminder) items.add("reminder" to "1")
            if (feeds) items.add("feeds" to "1")
            board?.let { items.add("board" to it) }
            val query = items.joinToString("&") { (k, v) -> k + "=" + java.net.URLEncoder.encode(v, "UTF-8") }
            return (if (archived) "/archive" else "/journal") + if (query.isEmpty()) "" else "?$query"
        }
}

object StreamLabels {
    val status = mapOf(
        StreamFilter.TodoStatus.open to "Open", StreamFilter.TodoStatus.done to "Done", StreamFilter.TodoStatus.today to "Due today",
        StreamFilter.TodoStatus.upcoming to "Upcoming", StreamFilter.TodoStatus.undated to "No date", StreamFilter.TodoStatus.waiting to "Waiting",
    )
    val statusOrder = listOf(
        StreamFilter.TodoStatus.open, StreamFilter.TodoStatus.today, StreamFilter.TodoStatus.upcoming,
        StreamFilter.TodoStatus.undated, StreamFilter.TodoStatus.waiting, StreamFilter.TodoStatus.done,
    )
    val type = mapOf(StreamFilter.EntryType.note to "Notes", StreamFilter.EntryType.todo to "Todos", StreamFilter.EntryType.stack to "Stacks")
    val contains = mapOf(
        StreamFilter.Contains.link to "With links",
        StreamFilter.Contains.photo to "With photos",
        StreamFilter.Contains.video to "With videos",
        StreamFilter.Contains.audio to "With voice or sound",
        StreamFilter.Contains.file to "With files",
        StreamFilter.Contains.checklist to "With checklists",
        StreamFilter.Contains.code to "With code",
        StreamFilter.Contains.entry to "With links to entries",
        StreamFilter.Contains.location to "With a place",
        StreamFilter.Contains.hidden to "With hidden text",
    )
    val containsChoice = mapOf(
        StreamFilter.Contains.link to "Links",
        StreamFilter.Contains.photo to "Photos",
        StreamFilter.Contains.video to "Videos",
        StreamFilter.Contains.audio to "Voice and sound",
        StreamFilter.Contains.file to "Files",
        StreamFilter.Contains.checklist to "Checklists",
        StreamFilter.Contains.code to "Code",
        StreamFilter.Contains.entry to "Links to entries",
        StreamFilter.Contains.location to "A place",
        StreamFilter.Contains.hidden to "Hidden text",
    )
    val sorts = listOf(StreamFilter.Sort.Written to "Oldest first", StreamFilter.Sort.Newest to "Newest first", StreamFilter.Sort.Edited to "Recently edited", StreamFilter.Sort.Due to "Due date")
    val whenOrder = listOf(
        "today" to "Today",
        "yesterday" to "Yesterday",
        "week" to "Past 7 days",
        "month" to "Past 30 days",
        "this-month" to "This month",
        "last-month" to "Last month",
        "this-year" to "This year",
        "last-year" to "Last year",
    )
    val presets = whenOrder.toMap()

    fun sort(sort: StreamFilter.Sort, groups: List<TagGroup>): String =
        if (sort is StreamFilter.Sort.Group) groups.firstOrNull { it.id == sort.id }?.let { "By ${it.title.lowercase()}" } ?: "Oldest first"
        else sorts.firstOrNull { it.first == sort }?.second ?: "Oldest first"

    fun `when`(w: String, today: String): String {
        presets[w]?.let { return it }
        Stream.dayRange(w)?.let { (a, b) ->
            val fmt = DateTimeFormatter.ofPattern(if (a.take(4) != today.take(4) || b.take(4) != today.take(4)) "MMM d, yyyy" else "MMM d")
            return "${DateKey.parse(a)!!.format(fmt)} – ${DateKey.parse(b)!!.format(fmt)}"
        }
        return DateKey.relativeDay(w, today)
    }
}

enum class DateSpanUnit { day, week, month, year }
enum class DateSpanSide { starting, ending, around }

object Stream {
    fun dayRange(w: String): Pair<String, String>? {
        val m = Regex("""(\d{4}-\d{2}-\d{2})\.\.(\d{4}-\d{2}-\d{2})""").matchEntire(w) ?: return null
        val (a, b) = m.destructured
        return if (DateKey.isKey(a) && DateKey.isKey(b) && a <= b) a to b else null
    }

    fun daysWhen(a: String, b: String) = when {
        a == b -> a
        a < b -> "$a..$b"
        else -> "$b..$a"
    }

    private fun moveBy(day: String, count: Int, unit: DateSpanUnit): String = when (unit) {
        DateSpanUnit.day -> DateKey.adding(count, day)
        DateSpanUnit.week -> DateKey.adding(count * 7, day)
        DateSpanUnit.month -> DateKey.addMonthsClamped(day, count)
        DateSpanUnit.year -> DateKey.addMonthsClamped(day, count * 12)
    }

    fun spanRange(day: String, count: Int, unit: DateSpanUnit, side: DateSpanSide): Pair<String, String> = when (side) {
        DateSpanSide.starting -> day to DateKey.adding(-1, moveBy(day, count, unit))
        DateSpanSide.ending -> DateKey.adding(1, moveBy(day, -count, unit)) to day
        DateSpanSide.around -> moveBy(day, -count, unit) to moveBy(day, count, unit)
    }

    fun spanSide(day: String, count: Int, unit: DateSpanUnit, today: String): DateSpanSide =
        if (spanRange(day, count, unit, DateSpanSide.starting).second > today) DateSpanSide.ending else DateSpanSide.starting

    fun whenRange(w: String, today: String): Pair<String, String> = when (w) {
        "today" -> today to today
        "yesterday" -> DateKey.adding(-1, today).let { it to it }
        "week" -> DateKey.adding(-6, today) to today
        "month" -> DateKey.adding(-29, today) to today
        "this-month" -> "${DateKey.monthKey(today)}-01" to today
        "last-month" -> {
            val month = DateKey.monthKey(today)
            val last = DateKey.addMonths(month, -1)
            "$last-01" to DateKey.adding(-1, "$month-01")
        }
        "this-year" -> "${today.take(4)}-01-01" to today
        "last-year" -> {
            val year = (today.take(4).toIntOrNull() ?: 2026) - 1
            "$year-01-01" to "$year-12-31"
        }
        else -> dayRange(w) ?: (w to w)
    }

    /** Whether an entry holds what a Contains filter asks for. */
    fun contains(card: Card, has: StreamFilter.Contains): Boolean {
        if (card.viewOnce) return false
        val c = card.content
        return when (has) {
            StreamFilter.Contains.link -> Doc.linkUrls(c).isNotEmpty()
            StreamFilter.Contains.photo -> Doc.hasPhoto(c)
            StreamFilter.Contains.video -> Doc.files(c).any { it.isVideo }
            StreamFilter.Contains.audio -> Doc.files(c).any { it.isAudio }
            StreamFilter.Contains.file -> Doc.fileIds(c).isNotEmpty()
            StreamFilter.Contains.checklist -> Doc.checklistProgress(c) != null
            StreamFilter.Contains.code -> Doc.holds(c, "codeBlock") || Doc.holds(c, "code", mark = true)
            StreamFilter.Contains.entry -> Doc.linkedCardIds(c).isNotEmpty()
            StreamFilter.Contains.location -> card.location != null
            StreamFilter.Contains.hidden -> Doc.holds(c, "hidden", mark = true)
        }
    }

    fun entryDay(card: Card) = DateKey.ofMillis(card.createdAt)

    private fun matchesStatus(c: Card, s: StreamFilter.TodoStatus, today: String): Boolean {
        if (s == StreamFilter.TodoStatus.done) return c.isDone
        if (c.isDone) return false
        return when (s) {
            StreamFilter.TodoStatus.open -> true
            StreamFilter.TodoStatus.waiting -> c.waiting
            else -> if (c.waiting) false else when (s) {
                StreamFilter.TodoStatus.today -> c.due?.let { it <= today } == true
                StreamFilter.TodoStatus.upcoming -> c.due?.let { it > today } == true
                StreamFilter.TodoStatus.undated -> c.due == null
                else -> true
            }
        }
    }

    /** Whether an entry passes a filter. Tags aren't entries, so none does. */
    fun matcher(f: StreamFilter, today: String, sharedInto: SharedInto = emptyMap()): (Card, String?) -> Boolean {
        val type = f.effectiveType
        val range = f.`when`?.let { whenRange(it, today) }
        val within = if (f.vaultId == null) f.vaultIds else null
        return { card, dayIn ->
            var ok = card.isEntry
            if (ok && type != null) ok = if (type == StreamFilter.EntryType.stack) card.isStack else card.type.name == type.name && !card.isStack
            if (ok && f.tagId != null) ok = f.tagId in card.tags
            if (ok && f.vaultId != null) ok = card.vaultId == f.vaultId || f.vaultId in sharedInto[card.id].orEmpty()
            if (ok && within != null) ok = card.vaultId in within || sharedInto[card.id].orEmpty().any { it in within }
            if (ok && f.status != null) ok = card.type == CardType.todo && matchesStatus(card, f.status, today)
            if (ok && f.has != null) ok = contains(card, f.has)
            if (ok && f.archived) ok = card.archived
            if (ok && f.template) ok = card.template
            if (ok && f.feeds) ok = card.feed != null && !card.archived && !card.template
            when {
                !ok -> false
                range == null -> true
                else -> (dayIn ?: entryDay(card)) in range.first..range.second
            }
        }
    }

    /**
     * Collapses accidental cross-device / write-back duplicates that share the exact same Telegram message
     * `(vaultId, telegram.chat, telegram.id)` in a space, keeping the richer (non-coming / media / earlier) entry.
     */
    private fun dedupeTelegramItems(items: List<StreamItem>): List<StreamItem> {
        var seen: HashMap<String, Int>? = null
        var hasDup = false
        val keep = BooleanArray(items.size) { true }

        fun score(c: Card): Int =
            (if (c.type == CardType.note && c.telegram?.coming != null) 0 else 4) +
                (if (c.type == CardType.note && c.media != null) 2 else 0) +
                (if (c.reactions.isNotEmpty()) 1 else 0)

        for (i in items.indices) {
            val c = items[i].card
            val tg = c.telegram ?: continue
            if (c.isService) continue
            val key = "${c.vaultId}\u0000${tg.chat}\u0000${tg.id}"
            val map = seen ?: HashMap<String, Int>().also { seen = it }
            val prevIdx = map[key]
            if (prevIdx == null) {
                map[key] = i
                continue
            }
            hasDup = true
            val prev = items[prevIdx].card
            val cScore = score(c)
            val pScore = score(prev)
            if (cScore > pScore || (cScore == pScore && c.createdAt < prev.createdAt)) {
                keep[prevIdx] = false
                map[key] = i
            } else {
                keep[i] = false
            }
        }
        return if (hasDup) items.filterIndexed { idx, _ -> keep[idx] } else items
    }

    fun items(index: CardIndex, f: StreamFilter = StreamFilter(), today: String = DateKey.today(), sharedInto: SharedInto = emptyMap()): List<StreamItem> {
        val keep = matcher(f, today, sharedInto)
        val rawItems = ArrayList<StreamItem>()
        for (c in index.live) {
            if (!c.isEntry || c.archived != f.archived || c.template != f.template) continue
            if (!keep(c, null)) continue
            rawItems.add(StreamItem(c, entryDay(c), c.createdAt))
        }
        val items = dedupeTelegramItems(rawItems)
        val sort = f.sort
        if (sort is StreamFilter.Sort.Group) {
            val group = index.tagGroups.groups.firstOrNull { it.id == sort.id }
            if (group != null) return items.map { i ->
                val r = group.rank(i.card.tags)
                i.copy(day = if (r < group.members.size) group.members[r].id else "") to r
            }.sortedWith(compareBy({ it.second }, { it.first.at })).map { it.first }
        }
        return when (sort) {
            StreamFilter.Sort.Newest -> items.sortedByDescending { it.at }
            StreamFilter.Sort.Edited -> items.map { it.copy(at = it.card.updatedAt, day = DateKey.ofMillis(it.card.updatedAt)) }.sortedBy { it.at }
            StreamFilter.Sort.Due -> {
                fun time(i: StreamItem) = if (i.card.type == CardType.todo) i.card.dueTime ?: "24:00" else "24:00"
                items.map { it.copy(day = if (it.card.type == CardType.todo) it.card.due ?: "" else "") }.sortedWith { a, b ->
                    when {
                        a.day == b.day -> compareValuesBy(a, b, { time(it) }, { it.at })
                        a.day.isEmpty() -> 1
                        b.day.isEmpty() -> -1
                        else -> a.day.compareTo(b.day)
                    }
                }
            }
            else -> items.sortedBy { it.at }
        }
    }

    fun foldStacks(items: List<StreamItem>, stackOf: Map<String, String>): List<StreamItem> {
        if (stackOf.isEmpty()) return items
        val shown = items.map { it.card.id }.toSet()
        return items.filter { i -> stackOf[i.card.id]?.let { it !in shown } ?: true }
    }
}

/** Search across cards, as the web app's MiniSearch: titles count most, words found by their start or a small typo. */
class CardSearch private constructor(
    private val docs: List<SearchDoc>,
    private val postings: HashMap<String, IntArray>,
    private val uniqueTerms: Array<String>,
    private val termsByLength: HashMap<Int, Array<String>>,
) {
    constructor(index: CardIndex) : this(buildDocs(index))

    private constructor(docs: List<SearchDoc>) : this(docs, buildPostings(docs))
    private constructor(docs: List<SearchDoc>, built: BuiltPostings) : this(docs, built.postings, built.uniqueTerms, built.termsByLength)

    data class Hit(val card: Card, val snippet: String, val kindMask: Int = -1)
    private class SearchDoc(
        val card: Card,
        val text: String,
        val firstLine: String,
        val title: Set<String>,
        val body: Set<String>,
        val tags: Set<String>,
        val kindMask: Int,
    )
    private class BuiltPostings(
        val postings: HashMap<String, IntArray>,
        val uniqueTerms: Array<String>,
        val termsByLength: HashMap<Int, Array<String>>,
    )

    fun search(query: String): List<Hit> {
        val words = tokenize(query, lowercase = true)
        if (words.isEmpty() || docs.isEmpty()) return emptyList()
        var candidates: HashSet<Int>? = null
        val matchedPerWord = ArrayList<Map<String, Double>>(words.size)
        for (w in words) {
            val matched = matchingTerms(w)
            if (matched.isEmpty()) return emptyList()
            matchedPerWord.add(matched)
            if (candidates == null) {
                val first = HashSet<Int>()
                for (t in matched.keys) postings[t]?.forEach { first.add(it) }
                if (first.isEmpty()) return emptyList()
                candidates = first
            } else {
                val next = HashSet<Int>()
                for (t in matched.keys) postings[t]?.forEach { id -> if (id in candidates) next.add(id) }
                if (next.isEmpty()) return emptyList()
                candidates = next
            }
        }
        val scored = ArrayList<Pair<Hit, Double>>(candidates!!.size)
        for (docIdx in candidates) {
            val d = docs[docIdx]
            var score = 0.0
            var all = true
            for (matched in matchedPerWord) {
                val s = scoreField(matched, d.title) * 3.0 + scoreField(matched, d.body) + scoreField(matched, d.tags) * 2.0
                if (s == 0.0) { all = false; break }
                score += s
            }
            if (all) scored.add(Hit(d.card, snippet(snippetText(d.card, d.text, words, d.firstLine), words), d.kindMask) to score)
        }
        scored.sortByDescending { it.second }
        return scored.map { it.first }
    }

    private fun matchingTerms(w: String): Map<String, Double> {
        val scores = HashMap<String, Double>()
        if (postings.containsKey(w)) scores[w] = 1.0
        var idx = uniqueTerms.binarySearch(w)
        if (idx < 0) idx = -idx - 1
        while (idx < uniqueTerms.size && uniqueTerms[idx].startsWith(w)) {
            val t = uniqueTerms[idx]
            val s = if (t == w) 1.0 else 0.375 * w.length / t.length + 0.25
            val prev = scores[t]
            if (prev == null || s > prev) scores[t] = s
            idx++
        }
        val fuzz = (w.length * 0.15).roundToInt()
        if (fuzz > 0) {
            val minLen = w.length - fuzz
            val maxLen = w.length + fuzz
            for (len in minLen..maxLen) {
                val bucket = termsByLength[len] ?: continue
                for (t in bucket) {
                    if (t in scores) continue
                    if (distance(w, t, fuzz) <= fuzz) scores[t] = 0.2
                }
            }
        }
        return scores
    }

    companion object {
        const val KIND_PHOTO = 1
        const val KIND_LINK = 2
        const val KIND_FILE = 4
        private const val KIND_ALL = KIND_PHOTO or KIND_LINK or KIND_FILE
        private val URL_REGEX = Regex("""\bhttps?://[^\s<>"']*[^\s<>"'.,;:!?)\]}]""")
        private val CORES = Runtime.getRuntime().availableProcessors().coerceIn(2, 6)

        /** Bitmask of photo/link/file content inside a card, precomputed off the main thread during search indexing. */
        fun contentKindMask(card: Card): Int {
            if (card.type == CardType.tag) return 0
            var mask = 0
            for (page in listOf(card.content) + card.morePages) {
                Doc.walk(page) { n ->
                    if (mask == KIND_ALL) return@walk
                    when (n["type"].str) {
                        "photo" -> if (n["attrs"]["id"].str != null) mask = mask or KIND_PHOTO
                        "file" -> if (n["attrs"]["id"].str != null) {
                            mask = mask or KIND_FILE
                            if (n["attrs"]["mime"].str?.startsWith("video/") == true) mask = mask or KIND_PHOTO
                        }
                        "text" -> if ((mask and KIND_LINK) == 0) {
                            val hasLink = n["marks"].arr?.any { m ->
                                val href = m["attrs"]["href"].str
                                m["type"].str == "link" && href != null && (href.startsWith("http://", ignoreCase = true) || href.startsWith("https://", ignoreCase = true))
                            } == true
                            val text = n["text"].str
                            if (hasLink || (text != null && URL_REGEX.containsMatchIn(text))) mask = mask or KIND_LINK
                        }
                    }
                }
                if (mask == KIND_ALL) break
            }
            return mask
        }

        /** Builds `CardSearch` across cores when there are many cards, avoiding long stalls on large accounts. */
        suspend fun build(index: CardIndex): CardSearch {
            val now = System.currentTimeMillis()
            val live = index.live.filterNot { it.viewOnce || it.isExpired(null, now) }
            val docs = if (live.size < 500) buildDocs(index, live) else coroutineScope {
                val step = (live.size + CORES - 1) / CORES
                val parts = (0 until live.size step step).map { start ->
                    val end = minOf(start + step, live.size)
                    async(Dispatchers.Default) {
                        (start until end).map { docOf(index, live[it]) }
                    }
                }.awaitAll()
                parts.flatten()
            }
            return CardSearch(docs)
        }

        private fun buildDocs(
            index: CardIndex,
            cards: List<Card> = index.live.filterNot { it.viewOnce || it.isExpired(null, System.currentTimeMillis()) },
        ): List<SearchDoc> = cards.map { docOf(index, it) }

        private fun docOf(index: CardIndex, card: Card): SearchDoc {
            val body0 = index.text(card)
            val pages = if (card.turnPages.isEmpty()) "" else index.pagesText(card)
            val text = when {
                body0.isEmpty() -> pages
                pages.isEmpty() -> body0
                else -> "$body0 $pages"
            }
            val titleSet = termsOf(card.title)
            val bodySet = termsOf(text)
            val tagSet = if (card.tags.isEmpty()) emptySet() else {
                val set = HashSet<String>()
                for (tag in index.resolveTags(card.tags)) addTerms(tag.title, set)
                set
            }
            val firstLine = if (card.title.isBlank()) Doc.firstLineRaw(card.content, index.titleOf) else ""
            return SearchDoc(card, text, firstLine, titleSet, bodySet, tagSet, contentKindMask(card))
        }

        private fun buildPostings(docs: List<SearchDoc>): BuiltPostings {
            val lists = HashMap<String, IntList>(docs.size.coerceAtLeast(16))
            fun add(term: String, docIdx: Int) {
                val list = lists.getOrPut(term) { IntList() }
                if (list.lastOrNeg() != docIdx) list.add(docIdx)
            }
            docs.forEachIndexed { idx, d ->
                for (t in d.title) add(t, idx)
                for (t in d.body) add(t, idx)
                for (t in d.tags) add(t, idx)
            }
            val postings = HashMap<String, IntArray>(lists.size * 2)
            val unique = arrayOfNulls<String>(lists.size)
            val byLenLists = HashMap<Int, ArrayList<String>>()
            var i = 0
            for ((k, v) in lists) {
                postings[k] = v.toArray()
                unique[i++] = k
                byLenLists.getOrPut(k.length) { ArrayList() }.add(k)
            }
            @Suppress("UNCHECKED_CAST")
            val sorted = unique as Array<String>
            sorted.sort()
            val termsByLength = HashMap<Int, Array<String>>(byLenLists.size * 2)
            for ((len, terms) in byLenLists) termsByLength[len] = terms.toTypedArray()
            return BuiltPostings(postings, sorted, termsByLength)
        }

        private class IntList {
            private var data = IntArray(4)
            private var size = 0
            fun lastOrNeg() = if (size == 0) -1 else data[size - 1]
            fun add(v: Int) {
                if (size == data.size) data = data.copyOf(data.size * 2)
                data[size++] = v
            }
            fun toArray(): IntArray = if (size == data.size) data else data.copyOf(size)
        }

        private fun isCJK(cp: Int) = cp in 0x3040..0x30FF || cp in 0x3400..0x4DBF || cp in 0x4E00..0x9FFF || cp in 0xF900..0xFAFF ||
            cp in 0xAC00..0xD7AF || cp in 0x1100..0x11FF || cp in 0x3130..0x318F || cp in 0x20000..0x2FA1F

        private fun isWordCodePoint(cp: Int): Boolean {
            if (cp == '_'.code) return true
            if (cp in 'a'.code..'z'.code || cp in 'A'.code..'Z'.code || cp in '0'.code..'9'.code) return true
            if (cp < 128) return false
            val type = Character.getType(cp)
            return Character.isLetterOrDigit(cp) ||
                type == Character.NON_SPACING_MARK.toInt() ||
                type == Character.COMBINING_SPACING_MARK.toInt() ||
                type == Character.ENCLOSING_MARK.toInt()
        }

        private fun addTokens(text: String, lowercase: Boolean, out: MutableCollection<String>) {
            val run = StringBuilder()
            var i = 0
            val len = text.length
            while (i < len) {
                val cp = text.codePointAt(i)
                val step = Character.charCount(cp)
                if (isWordCodePoint(cp)) {
                    if (isCJK(cp)) {
                        if (run.isNotEmpty()) { out.add(run.toString()); run.setLength(0) }
                        out.add(text.substring(i, i + step))
                    } else {
                        run.appendCodePoint(if (lowercase) Character.toLowerCase(cp) else cp)
                    }
                } else if (run.isNotEmpty()) {
                    out.add(run.toString())
                    run.setLength(0)
                }
                i += step
            }
            if (run.isNotEmpty()) out.add(run.toString())
        }

        /** Splits on punctuation without regex overhead, treating each CJK character as its own term. */
        fun tokenize(text: String, lowercase: Boolean = false): List<String> = ArrayList<String>().also { addTokens(text, lowercase = lowercase, it) }

        private fun termsOf(text: String): Set<String> {
            if (text.isEmpty()) return emptySet()
            return HashSet<String>().also { addTokens(text, lowercase = true, it) }
        }

        private fun addTerms(text: String, out: HashSet<String>) = addTokens(text, lowercase = true, out)

        private fun distance(a: String, b: String, limit: Int): Int {
            if (kotlin.math.abs(a.length - b.length) > limit) return limit + 1
            var prev = IntArray(b.length + 1) { it }
            var curr = IntArray(b.length + 1)
            for (i in 1..a.length) {
                curr[0] = i
                var best = i
                for (k in 1..b.length) {
                    val v = minOf(prev[k] + 1, curr[k - 1] + 1, prev[k - 1] + if (a[i - 1] == b[k - 1]) 0 else 1)
                    curr[k] = v
                    if (v < best) best = v
                }
                if (best > limit) return limit + 1
                val tmp = prev; prev = curr; curr = tmp
            }
            return prev[b.length]
        }

        private fun scoreField(matched: Map<String, Double>, terms: Set<String>): Double {
            if (terms.isEmpty() || matched.isEmpty()) return 0.0
            var best = 0.0
            if (terms.size <= matched.size) {
                for (t in terms) {
                    val s = matched[t] ?: continue
                    if (s > best) {
                        best = s
                        if (best >= 1.0) return 1.0
                    }
                }
            } else {
                for ((t, s) in matched) {
                    if (s > best && t in terms) {
                        best = s
                        if (best >= 1.0) return 1.0
                    }
                }
            }
            return best
        }

        private val LIST_MARKER_PREFIX = Regex("""^(?:[•☐☑]\s+|\d+\.\s+)""")
        private val WHITESPACE_RUN = Regex("""\s+""")
        private const val SNIPPET_LEAD_IN = 40
        private const val SNIPPET_SNAP_WINDOW = 20
        // Single-line titles ellipsize near ~60 chars on narrow phones, so matches deeper in line 1 keep line 1 in the snippet.
        private const val LONG_FIRST_LINE_OFFSET = 60

        /**
         * For an untitled note whose first line is already rendered as `displayTitle`, skip that leading line when the
         * body has more text so search results don't repeat the title verbatim (unless the only match sits deep inside
         * a very long first line that the single-line title would truncate).
         */
        internal fun snippetText(
            card: Card,
            text: String,
            terms: List<String>,
            firstLine: String = Doc.firstLineRaw(card.content),
        ): String {
            if (card.title.isNotBlank() || text.isEmpty()) return text
            val rawLead = firstLine.replace(LIST_MARKER_PREFIX, "").trim()
            val lead = rawLead.replace(WHITESPACE_RUN, " ")
            if (lead.isEmpty() || !text.startsWith(lead) || (text.length > lead.length && !text[lead.length].isWhitespace())) return text
            val rest = text.substring(lead.length).trimStart()
            if (rest.isEmpty()) return text
            if (terms.any { t -> t.isNotEmpty() && rest.contains(t, ignoreCase = true) }) return rest
            val at = terms.mapNotNull { t -> t.takeIf { it.isNotEmpty() }?.let { text.indexOf(it, ignoreCase = true) }?.takeIf { it >= 0 } }.minOrNull() ?: 0
            return if (at >= LONG_FIRST_LINE_OFFSET) text else rest
        }

        internal fun snippet(text: String, terms: List<String>, width: Int = 140): String {
            if (text.isEmpty()) return ""
            var foundAt = -1
            var matchedLen = 0
            for (t in terms) {
                if (t.isEmpty()) continue
                val idx = text.indexOf(t, ignoreCase = true)
                if (idx >= 0 && (foundAt < 0 || idx < foundAt || (idx == foundAt && t.length > matchedLen))) {
                    foundAt = idx
                    matchedLen = t.length
                }
            }
            val at = if (foundAt >= 0) foundAt else 0
            var start = maxOf(0, at - SNIPPET_LEAD_IN)
            if (start > 0 && start < text.length && Character.isLowSurrogate(text[start])) start++
            if (start > 0 && start < text.length) {
                // Snap start forward to the next word boundary within SNIPPET_SNAP_WINDOW chars without ever crossing
                // the match, so spaceless CJK text or long tokens stay anchored on the hit.
                val limit = minOf(at, start + SNIPPET_SNAP_WINDOW, text.length)
                if (!text[start - 1].isWhitespace()) {
                    var ws = start
                    while (ws < limit && !text[ws].isWhitespace()) ws++
                    if (ws < limit) {
                        while (ws < limit && text[ws].isWhitespace()) ws++
                        if (ws <= at) start = ws
                    }
                } else {
                    val bound = minOf(at, text.length)
                    while (start < bound && text[start].isWhitespace()) start++
                }
            }
            var end = minOf(text.length, start + width)
            if (end > start && end < text.length && Character.isLowSurrogate(text[end])) end--
            if (end < text.length) {
                // Snap end backward to a word boundary within SNIPPET_SNAP_WINDOW chars without retreating into the match itself.
                val matchEnd = if (foundAt >= 0) minOf(text.length, foundAt + matchedLen) else start
                val floor = maxOf(start + 1, minOf(end, matchEnd), end - SNIPPET_SNAP_WINDOW)
                if (!text[end].isWhitespace()) {
                    var ws = end
                    while (ws > floor && !text[ws - 1].isWhitespace()) ws--
                    if (ws > floor) {
                        while (ws > floor && text[ws - 1].isWhitespace()) ws--
                        if (ws >= floor) end = ws
                    }
                } else {
                    while (end > floor && text[end - 1].isWhitespace()) end--
                }
            }
            val safeStart = minOf(start, text.length)
            val safeEnd = maxOf(safeStart, minOf(end, text.length))
            val body = text.substring(safeStart, safeEnd).trim()
            if (body.isEmpty()) return ""
            return (if (safeStart > 0) "…" else "") + body + if (safeEnd < text.length) "…" else ""
        }
    }
}
