package dev.notesapp.core

import kotlin.math.abs
import kotlin.math.floor
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt

data class RankedFeedItem(
    val card: Card,
    val ai: FeedCardAi?,
    val score: Int,
    val reasons: List<FeedRankReason>,
    val vote: Int,
)

/** Posts on one story, the best first, or a single post. */
data class FeedStory(
    val id: String,
    val clusterKey: String,
    val headline: String,
    val primary: RankedFeedItem,
    val related: List<RankedFeedItem>,
    val labels: List<String>,
    val platforms: List<String>,
    val score: Int,
    val latestAt: Long,
    val exploratory: Boolean = false,
) {
    val items: List<RankedFeedItem> get() = listOf(primary) + related

    /** "Story cluster · 3 posts (PTT, Dcard)" */
    val ribbon: String?
        get() = if (related.isEmpty()) null
        else "Story cluster · ${related.size + 1} posts (${platforms.joinToString(", ") { PttFeeds.platformLabel(it) }})"

    fun toggleLabel(open: Boolean): String {
        val n = related.size
        if (open) return "Hide $n related ${if (n == 1) "post" else "posts"}"
        val on = if (headline.isEmpty()) "" else " on “${headline.take(60)}”"
        return "Show $n more ${if (n == 1) "take" else "takes"}$on"
    }
}

/**
 * How the feed's views group and order posts, as the web's `groupAndRankFeedCards` does: the same post has the same ★ and
 * place on every platform. `spec/vectors/feed-stories.json` holds them to it.
 */
object FeedStories {
    private const val STORY_WINDOW_MS = 7L * 86_400_000L
    private val SPACES_RE = Regex("\\s+")
    private val SERIES_PREFIX_RE = Regex("^(?:Re:\\s*|Fw:\\s*|\\[Fw\\]\\s*)", RegexOption.IGNORE_CASE)
    private val CATEGORY_RE = Regex("^\\[[^\\[\\]]{1,16}\\]\\s*")
    private val NOT_KEY_RE = Regex("[^a-z0-9\\u4e00-\\u9fff\\u3040-\\u30ff\\uac00-\\ud7af]+")
    private val EDGE_DASH_RE = Regex("^-+|-+$")

    /**
     * @param label only posts with this topic
     * @param highSignalOnly High Signal: only posts of quality 4 or 5
     * @param explore Explore: posts outside what was boosted come first
     * @param picksFromOutside For You's few picks from outside the reader's taste. One topic's posts have none
     * @param passes posts scrolled past unopened, which go lower. None for the views that don't lower them
     */
    data class Options(
        val label: String? = null,
        val highSignalOnly: Boolean = false,
        val explore: Boolean = false,
        val picksFromOutside: Boolean = true,
        val vectors: Map<String, ByteArray> = emptyMap(),
        val passes: Map<String, FeedPass> = emptyMap(),
    )

    fun of(
        cards: List<Card>,
        ai: Map<String, FeedCardAi>,
        profile: FeedTasteProfile,
        votes: Map<String, Int>,
        now: Long,
        options: Options = Options(),
    ): List<FeedStory> {
        val label = options.label?.let(FeedDigest::feedLabelKey).orEmpty()
        val baselines = FeedDigest.buildSourceVelocityBaselines(cards, now)
        val taste = FeedDigest.TasteVectors(
            liked = if (options.explore) null else PhotoVision.decodeEmbedding(profile.posVec),
            disliked = PhotoVision.decodeEmbedding(profile.negVec),
        )
        val terms = FeedDigest.interestTerms(profile.interestPrompt)
        // In Explore only what was turned down counts, or the topics already boosted would come first here too.
        val scoring = if (!options.explore) profile else FeedTasteProfile(
            labelWeights = profile.labelWeights.filterValues { it < 0 },
            authorWeights = profile.authorWeights.filterValues { it < 0 },
            kindWeights = profile.kindWeights.filterValues { it < 0 },
            sourceWeights = profile.sourceWeights.filterValues { it < 0 },
        )
        val scoringTerms = if (options.explore) terms.copy(positive = emptyList()) else terms

        val scored = ArrayList<RankedFeedItem>(cards.size)
        for (card in cards) {
            if (card.feed == null || card.deleted || card.archived || card.template) continue
            val cardAi = ai[card.id]
            if (label.isNotEmpty() && cardAi?.labels.orEmpty().none { FeedDigest.feedLabelKey(it) == label }) continue
            if (options.highSignalOnly && (cardAi?.quality ?: 0) < 4) continue
            val vote = votes[card.id] ?: 0
            if (options.explore && isLeftOutOfExplore(card, cardAi, vote, profile, terms)) continue
            val item = FeedDigest.scoreFeedCard(
                card, cardAi, scoring, if (options.explore) 0 else vote, now, baselines, scoringTerms, options.vectors[card.id], taste,
            ).let { RankedFeedItem(card, cardAi, it.score, it.reasons, vote) }
            scored += if (options.explore) exploring(item, profile) else item
        }

        val stories = grouped(scored, options.passes).sortedWith(
            compareByDescending<FeedStory> { it.score }.thenByDescending { it.latestAt }.thenBy { it.id },
        )
        if (options.explore) return stories.map { story ->
            val fresh = story.primary.ai != null &&
                story.labels.none { (profile.labelWeights[FeedDigest.feedLabelKey(it)] ?: 0.0) > 0 } &&
                (profile.authorWeights[authorKey(story.primary.card)] ?: 0.0) <= 0
            if (fresh) story.copy(exploratory = true) else story
        }
        return if (label.isEmpty() && options.picksFromOutside) withPicksFromOutside(stories, profile, options.passes) else stories
    }

    /** Whether the Visual Wall shows a post: it has a photo or video, or the AI calls it visual. */
    fun isVisual(card: Card, ai: FeedCardAi?): Boolean {
        val feed = card.feed ?: return false
        if (card.deleted || card.archived || card.template) return false
        return feed.images.any { PttFeeds.safeHttpUrl(it) != null && !ShortMediaLink.isHostedUrl(it) } ||
            Doc.photoIds(card.content).isNotEmpty() ||
            ShortMediaLink.extractFromDocs(listOf(card.content), maxLinks = 1).isNotEmpty() ||
            ai?.kind == "visual"
    }

    private fun author(card: Card): String? =
        card.feed?.author?.takeIf { it.isNotEmpty() } ?: card.feed?.source?.takeIf { it.isNotEmpty() }

    private fun authorKey(card: Card): String = FeedDigest.feedAuthorKey(author(card))

    private fun isLeftOutOfExplore(card: Card, ai: FeedCardAi?, vote: Int, profile: FeedTasteProfile, terms: FeedDigest.InterestTerms): Boolean {
        if (vote == -1) return true
        if (ai != null && (ai.quality < 3 || ai.kind == "promo" || (profile.kindWeights[ai.kind] ?: 0.0) < 0)) return true
        val who = authorKey(card)
        if ((profile.authorWeights[who] ?: 0.0) < 0 || (profile.learnedAuthors[who] ?: 0.0) < -0.2) return true
        if ((profile.sourceWeights[FeedDigest.feedSourceKey(card.feed)] ?: 0.0) < 0) return true
        val labels = ai?.labels.orEmpty()
        if (labels.map(FeedDigest::feedLabelKey).any { (profile.labelWeights[it] ?: 0.0) < 0 || (profile.learnedLabels[it] ?: 0.0) < -0.2 }) return true
        if (terms.negative.isEmpty()) return false
        val hay = "${card.title} ${ai?.summary.orEmpty()} ${labels.joinToString(" ")} ${Doc.plainText(card.content).take(300)}".lowercase()
        return terms.negative.any { it.matches(hay) }
    }

    private fun exploring(item: RankedFeedItem, profile: FeedTasteProfile): RankedFeedItem {
        // One not summarized yet stays, but gets no lift over those known to be good.
        val ai = item.ai ?: return item
        val who = authorKey(item.card)
        val keys = ai.labels.map(FeedDigest::feedLabelKey)
        val boosted = keys.any { (profile.labelWeights[it] ?: 0.0) > 0 } || (profile.authorWeights[who] ?: 0.0) > 0
        val learned = keys.any { (profile.learnedLabels[it] ?: 0.0) >= 0.6 } || (profile.learnedAuthors[who] ?: 0.0) >= 0.6
        val reason = when {
            boosted -> FeedRankReason("Already in your usual boosted topics", -18)
            learned -> FeedRankReason("Under-explored angle", 8)
            else -> FeedRankReason("Fresh perspective · outside your usual topics", 22)
        }
        return item.copy(score = item.score + reason.delta, reasons = (listOf(reason) + item.reasons).take(4))
    }

    private fun clusterKey(raw: String?): String =
        raw.orEmpty().trim().lowercase().replace(NOT_KEY_RE, "-").replace(EDGE_DASH_RE, "").take(64)

    /** The AI's name for the story, or for a PTT post its title without "Re:" and its category. */
    private fun storyKey(item: RankedFeedItem): String {
        val named = clusterKey(item.ai?.clusterKey)
        val board = item.card.feed?.pttBoard?.trim().orEmpty()
        if (named.isNotEmpty() || item.card.feed?.platform != "ptt" || board.isEmpty()) return named
        var title = item.card.title.replace(SPACES_RE, " ").trim()
        for (i in 0 until 8) {
            val prefix = SERIES_PREFIX_RE.find(title) ?: break
            title = title.substring(prefix.range.last + 1).trimStart()
        }
        if (title.length < 2) return ""
        val slug = clusterKey(title.replace(CATEGORY_RE, ""))
        return if (slug.length >= 2) "ptt:${clusterKey(board)}:$slug" else ""
    }

    private val newerFirst = compareByDescending<RankedFeedItem> { it.card.createdAt }.thenBy { it.card.id }

    private fun passPenalty(item: RankedFeedItem, passes: Map<String, FeedPass>): FeedRankReason? =
        if (item.vote == 1 || item.card.pinnedAt != null) null else FeedPasses.penalty(passes[item.card.id], item.card.feed)

    private fun grouped(items: List<RankedFeedItem>, passes: Map<String, FeedPass>): List<FeedStory> {
        val groups = ArrayList<Pair<String, MutableList<RankedFeedItem>>>()
        val byKey = HashMap<String, MutableList<MutableList<RankedFeedItem>>>()
        for (item in items.sortedWith(newerFirst)) {
            val key = storyKey(item)
            val near = byKey[key]?.firstOrNull { abs(it[0].card.createdAt - item.card.createdAt) <= STORY_WINDOW_MS }
            if (near != null) {
                near += item
                continue
            }
            val group = mutableListOf(item)
            if (key.isNotEmpty()) byKey.getOrPut(key) { ArrayList() } += group
            groups += key to group
        }
        return groups.map { (key, group) -> story(group, if (group.size > 1) key else "", passes) }
    }

    private fun story(items: List<RankedFeedItem>, key: String, passes: Map<String, FeedPass>): FeedStory {
        val ordered = items.sortedWith(compareByDescending<RankedFeedItem> { it.score }.then(newerFirst))
        // The whole story goes lower, not only the post shown for it: otherwise another post of it would take its place.
        val primary = ordered[0].let { first ->
            val penalty = passPenalty(first, passes) ?: return@let first
            first.copy(
                score = first.score + penalty.delta,
                reasons = (listOf(penalty) + first.reasons.take(3)).sortedByDescending { abs(it.delta) },
            )
        }
        val labels = LinkedHashMap<String, String>()
        val platforms = LinkedHashSet<String>()
        val sources = HashSet<String>()
        for (item in ordered) {
            val platform = item.card.feed?.platform?.takeIf(FeedDigest::isKnownPlatform) ?: "web"
            platforms += platform
            val source = FeedDigest.feedAuthorKey(author(item.card) ?: platform)
            if (source.isNotEmpty()) sources += "$platform:$source"
            for (label in item.ai?.labels.orEmpty()) {
                val labelKey = FeedDigest.feedLabelKey(label)
                if (labelKey.isNotEmpty()) labels.putIfAbsent(labelKey, label)
            }
        }
        return FeedStory(
            id = if (key.isEmpty()) "card:${primary.card.id}" else "cluster:$key:${primary.card.id}",
            clusterKey = key,
            headline = ordered.firstNotNullOfOrNull { it.ai?.clusterTitle?.takeIf(String::isNotEmpty) }
                ?: primary.card.title.ifEmpty { primary.ai?.summary.orEmpty() },
            primary = primary,
            related = ordered.drop(1),
            labels = labels.values.take(5),
            platforms = platforms.toList(),
            // A story told by several is worth more.
            score = primary.score + min(12, max(0, sources.size - 1) * 4),
            latestAt = ordered.maxOf { it.card.createdAt },
        )
    }

    /** For You's few picks from outside the reader's taste, spread among the rest. */
    private fun withPicksFromOutside(stories: List<FeedStory>, profile: FeedTasteProfile, passes: Map<String, FeedPass>): List<FeedStory> {
        val paced = if (profile.serendipity == 0.15) profile.readingBudget?.let(::pacedSerendipity) else null
        val share = ((paced ?: profile.serendipity).coerceIn(0.0, 0.5) * 100).roundToInt() / 100.0
        // Those passed are mostly at the end, where they'd leave nothing else to pick from, and a pick spaced out over them
        // would end up below what's been seen.
        val unpassed = if (passes.isEmpty()) stories else stories.filter { passPenalty(it.primary, passes) == null }
        if (share <= 0 || unpassed.size < 6) return stories
        val wanted = floor(unpassed.size * share).toInt().coerceIn(1, 4)
        val main = min(unpassed.size, max(4, floor(unpassed.size * (1 - share)).toInt()))
        val picked = unpassed.drop(main).filter { story ->
            val (card, ai) = story.primary
            val keys = story.labels.map(FeedDigest::feedLabelKey)
            story.primary.vote != -1 &&
                (ai == null || ai.quality >= 3 && ai.kind != "promo" && (profile.kindWeights[ai.kind] ?: 0.0) >= 0) &&
                (profile.authorWeights[authorKey(card)] ?: 0.0) >= 0 &&
                (profile.sourceWeights[FeedDigest.feedSourceKey(card.feed)] ?: 0.0) >= 0 &&
                keys.none { (profile.labelWeights[it] ?: 0.0) != 0.0 || (profile.learnedLabels[it] ?: 0.0) < -0.2 }
        }.take(wanted)
        if (picked.isEmpty()) return stories
        val ids = picked.mapTo(HashSet()) { it.id }
        val base = stories.filter { it.id !in ids }
        val step = min(max(2, floor(1 / max(0.1, share)).toInt()), max(2, (unpassed.size - picked.size) / (picked.size + 1)))
        val lastUnpassed = unpassed.last { it.id !in ids }
        val rest = ArrayDeque(picked.map { it.copy(exploratory = true) })
        return buildList {
            base.forEachIndexed { i, story ->
                add(story)
                if ((i + 1) % step == 0) rest.removeFirstOrNull()?.let(::add)
                if (story === lastUnpassed) while (rest.isNotEmpty()) add(rest.removeFirst())
            }
        }
    }

    /** More from outside for someone who reads a lot. Null when nothing has been read yet. */
    private fun pacedSerendipity(budget: FeedReadingBudget): Double? =
        if (budget.dailyReads > 0) budget.pace.serendipity else null

    /** The stories in the order they were first shown in, whatever they'd score now, with new ones after them. */
    fun keepingOrder(stories: List<FeedStory>, shown: List<String>): List<FeedStory> {
        val places = HashMap<String, Int>(shown.size)
        shown.forEachIndexed { at, id -> places.putIfAbsent(id, at) }
        return stories.sortedBy { story ->
            places[story.primary.card.id] ?: story.related.mapNotNull { places[it.card.id] }.minOrNull() ?: Int.MAX_VALUE
        }
    }

    /** Latest first by when any post of the story was read or saved. */
    fun byTime(stories: List<FeedStory>, times: Map<String, Long>): List<FeedStory> = stories.sortedWith(
        compareByDescending<FeedStory> { story -> story.items.maxOf { times[it.card.id] ?: 0L } }
            .thenByDescending { it.score }
            .thenByDescending { it.primary.card.createdAt },
    )

    /** Hot, in Latest: the most likes and comments for its age, then the most pushes or likes, then the newer. */
    fun byHeat(cards: List<Card>, now: Long): List<Card> {
        fun heat(card: Card) = FeedDigest.computeRawEngagement(card.feed)?.let { FeedDigest.computePostVelocity(it, maxOf(0, now - card.createdAt)) } ?: 0.0
        return cards.map { it to heat(it) }.sortedWith(
            compareByDescending<Pair<Card, Double>> { it.second }
                .thenByDescending { (card) -> card.feed?.let { it.pttPushScore ?: it.dcardLikeCount } ?: 0 }
                .thenByDescending { it.first.createdAt }.thenByDescending { it.first.id },
        ).map { it.first }
    }
}
