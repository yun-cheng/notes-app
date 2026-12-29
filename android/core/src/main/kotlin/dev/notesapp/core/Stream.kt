package dev.notesapp.core

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import java.time.format.DateTimeFormatter
import java.util.concurrent.ConcurrentHashMap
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

/**
 * Search across cards, as the web app's MiniSearch: titles count most, words found by their start or a small typo. Each
 * word is kept once, in `terms` (sorted), and an entry has its words as their places in it: with a set of words for each
 * entry, an account of 8,500 entries ran a phone out of memory.
 */
class CardSearch private constructor(
    private val docs: List<SearchDoc>,
    private val terms: Array<String>,
    /** The entries with word `t`, in order: `postings[starts[t]]` up to `postings[starts[t + 1]]`. */
    private val starts: IntArray,
    private val postings: IntArray,
    private val termsByLength: Map<Int, IntArray>,
) {
    data class Hit(val card: Card, val snippet: String, val kindMask: Int = -1)

    /** An entry, its words in each field as places in `terms`. */
    private class SearchDoc(
        val card: Card,
        val text: String,
        val firstLine: String,
        val title: IntArray,
        val body: IntArray,
        val tags: IntArray,
        val kindMask: Int,
    )

    fun search(query: String): List<Hit> {
        val words = tokenize(query, lowercase = true)
        if (words.isEmpty() || docs.isEmpty()) return emptyList()
        // How many of the words each entry has, so far.
        val has = IntArray(docs.size)
        val matchedPerWord = words.mapIndexed { n, w ->
            val matched = matchingTerms(w)
            var any = false
            for (t in terms.indices) {
                if (matched[t] == 0.0) continue
                for (p in starts[t] until starts[t + 1]) if (has[postings[p]] == n) { has[postings[p]] = n + 1; any = true }
            }
            if (!any) return emptyList()
            matched
        }
        val scored = ArrayList<Pair<Hit, Double>>()
        for ((docIdx, d) in docs.withIndex()) {
            if (has[docIdx] < words.size) continue
            var score = 0.0
            for (matched in matchedPerWord) score += best(matched, d.title) * 3.0 + best(matched, d.body) + best(matched, d.tags) * 2.0
            scored.add(Hit(d.card, snippet(snippetText(d.card, d.text, words, d.firstLine), words), d.kindMask) to score)
        }
        scored.sortByDescending { it.second }
        return scored.map { it.first }
    }

    /** How well each of `terms` matches a word: 0 for not at all. */
    private fun matchingTerms(w: String): DoubleArray {
        val scores = DoubleArray(terms.size)
        var at = terms.binarySearch(w)
        if (at < 0) at = -at - 1
        while (at < terms.size && terms[at].startsWith(w)) {
            scores[at] = if (terms[at] == w) 1.0 else 0.375 * w.length / terms[at].length + 0.25
            at++
        }
        val fuzz = (w.length * 0.15).roundToInt()
        if (fuzz > 0) {
            for (len in w.length - fuzz..w.length + fuzz) {
                for (t in termsByLength[len] ?: continue) if (scores[t] == 0.0 && distance(w, terms[t], fuzz) <= fuzz) scores[t] = 0.2
            }
        }
        return scores
    }

    private fun best(matched: DoubleArray, field: IntArray): Double {
        var best = 0.0
        for (t in field) if (matched[t] > best) best = matched[t]
        return best
    }

    companion object {
        const val KIND_PHOTO = 1
        const val KIND_LINK = 2
        const val KIND_FILE = 4
        private val NONE = IntArray(0)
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

        /** Builds `CardSearch` across cores when there are many cards, avoiding long stalls on large accounts. Stops soon after it's cancelled. */
        suspend fun build(index: CardIndex): CardSearch {
            val live = searchable(index)
            val found = ConcurrentHashMap<String, Int>()
            val docs = if (live.size < 500) live.map { docOf(index, it, found) } else coroutineScope {
                val step = (live.size + CORES - 1) / CORES
                live.chunked(step).map { part ->
                    async(Dispatchers.Default) { part.map { ensureActive(); docOf(index, it, found) } }
                }.awaitAll().flatten()
            }
            currentCoroutineContext().ensureActive()
            return of(docs, found)
        }

        operator fun invoke(index: CardIndex): CardSearch {
            val found = ConcurrentHashMap<String, Int>()
            return of(searchable(index).map { docOf(index, it, found) }, found)
        }

        private fun searchable(index: CardIndex): List<Card> {
            val now = System.currentTimeMillis()
            return index.live.filterNot { it.viewOnce || it.isExpired(null, now) }
        }

        /** An entry's words, as the numbers `found` gave them in the order they came up; `of` changes them to places in `terms`. */
        private fun docOf(index: CardIndex, card: Card, found: ConcurrentHashMap<String, Int>): SearchDoc {
            val body0 = index.text(card)
            val pages = if (card.turnPages.isEmpty()) "" else index.pagesText(card)
            val text = when {
                body0.isEmpty() -> pages
                pages.isEmpty() -> body0
                else -> "$body0 $pages"
            }
            val firstLine = if (card.title.isBlank()) Doc.firstLineRaw(card.content, index.titleOf) else ""
            val tags = if (card.tags.isEmpty()) emptyList() else index.resolveTags(card.tags).map { it.title }
            return SearchDoc(card, text, firstLine, termsOf(listOf(card.title), found), termsOf(listOf(text), found), termsOf(tags, found), contentKindMask(card))
        }

        private fun termsOf(texts: List<String>, found: ConcurrentHashMap<String, Int>): IntArray {
            val words = HashSet<String>()
            for (text in texts) addTokens(text, lowercase = true, words)
            if (words.isEmpty()) return NONE
            val out = IntArray(words.size)
            var n = 0
            // Locked to add a word, so no two get the same number.
            for (word in words) out[n++] = found[word] ?: synchronized(found) { found.getOrPut(word) { found.size } }
            return out
        }

        private fun of(docs: List<SearchDoc>, found: Map<String, Int>): CardSearch {
            val terms = found.keys.toTypedArray().also { it.sort() }
            val placeOf = IntArray(terms.size)
            for ((place, term) in terms.withIndex()) placeOf[found.getValue(term)] = place
            for (d in docs) for (field in arrayOf(d.title, d.body, d.tags)) {
                for (i in field.indices) field[i] = placeOf[field[i]]
            }
            // Once to count each word's entries, once to fill them in; `last` keeps one in two fields from counting twice.
            val starts = IntArray(terms.size + 1)
            val last = IntArray(terms.size)
            fun each(use: (term: Int, doc: Int) -> Unit) {
                last.fill(-1)
                for ((n, d) in docs.withIndex()) for (field in arrayOf(d.title, d.body, d.tags)) for (t in field) if (last[t] != n) { last[t] = n; use(t, n) }
            }
            each { t, _ -> starts[t + 1]++ }
            for (t in terms.indices) starts[t + 1] += starts[t]
            val postings = IntArray(starts[terms.size])
            val next = starts.copyOf()
            each { t, n -> postings[next[t]++] = n }
            val byLength = terms.indices.groupBy { terms[it].length }.mapValues { it.value.toIntArray() }
            return CardSearch(docs, terms, starts, postings, byLength)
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
