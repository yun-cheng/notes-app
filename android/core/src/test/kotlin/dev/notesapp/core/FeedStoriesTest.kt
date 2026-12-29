package dev.notesapp.core

import java.time.Instant
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/** `spec/vectors/feed-stories.json`, which the web and NotesKit run too. */
class FeedStoriesTest {
    @Serializable
    private data class AiSpec(
        val quality: Int, val kind: String, val labels: List<String>, val summary: String,
        val clusterKey: String, val clusterTitle: String, val entities: List<String>,
    )

    @Serializable
    private data class PostSpec(
        val id: String, val title: String, val body: String, val ageHours: Double, val feed: JsonElement,
        val pinned: Boolean = false, val ai: AiSpec? = null, val vote: Int = 0, val vector: String? = null,
    )

    @Serializable
    private data class StatSpec(val a: Double, val b: Double, val elapsedDays: Double)

    @Serializable
    private data class ItemSpec(val id: String, val score: Int, val reasons: List<String>)

    @Serializable
    private data class StorySpec(
        val id: String, val headline: String, val score: Int, val posts: List<ItemSpec>,
        val labels: List<String>, val platforms: List<String>, val exploratory: Boolean,
    )

    @Serializable
    private data class CaseSpec(
        val name: String, val profile: String, val label: String? = null, val highSignalOnly: Boolean = false,
        val explore: Boolean = false, val passes: Map<String, FeedPass> = emptyMap(), val expected: List<StorySpec>,
    )

    @Serializable
    private data class KeptSpec(val profile: String, val shown: List<String>, val expected: List<String>)

    @Serializable
    private data class TimedSpec(val profile: String, val times: Map<String, Long>, val expected: List<String>)

    @Serializable
    private data class Vectors(
        val nowIso: String, val cards: List<PostSpec>, val profiles: Map<String, JsonObject>, val cases: List<CaseSpec>,
        val keepingOrder: KeptSpec, val byTime: TimedSpec,
    )

    private val json = Json { ignoreUnknownKeys = true }
    private val spec = json.decodeFromString<Vectors>(SpecVectorsTest.vectorText("feed-stories.json"))
    private val now = Instant.parse(spec.nowIso).toEpochMilli()

    private val cards = spec.cards.map { c ->
        val at = now - (c.ageHours * 3_600_000).toLong()
        Card(
            id = c.id, vaultId = "v-feeds", updatedAt = at, deleted = false, seq = 1,
            payload = buildJsonObject {
                put("type", "note")
                put("title", c.title)
                put("createdAt", at)
                if (c.pinned) put("pinnedAt", at)
                put("feed", c.feed)
                put("content", buildJsonObject {
                    put("type", "doc")
                    put("content", buildJsonArray {
                        add(buildJsonObject {
                            put("type", "paragraph")
                            put("content", buildJsonArray {
                                add(buildJsonObject {
                                    put("type", "text")
                                    put("text", c.body)
                                })
                            })
                        })
                    })
                })
            },
        )
    }

    private fun stories(name: String, options: FeedStories.Options = FeedStories.Options()): List<FeedStory> {
        val raw = spec.profiles.getValue(name)
        val stats = raw["sourceStats"]?.let { json.decodeFromJsonElement(kotlinx.serialization.serializer<Map<String, StatSpec>>(), it) }.orEmpty()
        val profile = json.decodeFromJsonElement(FeedTasteProfile.serializer(), JsonObject(raw - "sourceStats"))
            .copy(sourceStats = stats.mapValues { (_, s) -> FeedSourceStat(s.a, s.b, now - (s.elapsedDays * 86_400_000).toLong()) })
        val ai = spec.cards.mapNotNull { c ->
            c.ai?.let {
                c.id to FeedCardAi(
                    cardId = c.id, labels = it.labels, summary = it.summary, clusterKey = it.clusterKey, clusterTitle = it.clusterTitle,
                    kind = it.kind, quality = it.quality, entities = it.entities,
                )
            }
        }.toMap()
        val vectors = spec.cards.mapNotNull { c -> PhotoVision.decodeEmbedding(c.vector)?.let { c.id to it } }.toMap()
        return FeedStories.of(cards, ai, profile, spec.cards.associate { it.id to it.vote }, now, options.copy(vectors = vectors))
    }

    private fun ids(stories: List<FeedStory>) = stories.map { it.primary.card.id }

    @Test
    fun ranksAndGroupsAsTheWebDoes() {
        assertTrue(spec.cases.any { it.passes.isNotEmpty() })
        for (c in spec.cases) {
            val got = stories(c.profile, FeedStories.Options(c.label, c.highSignalOnly, c.explore, passes = c.passes)).map { s ->
                StorySpec(
                    s.id, s.headline, s.score, s.items.map { i -> ItemSpec(i.card.id, i.score, i.reasons.map { it.text }) },
                    s.labels, s.platforms, s.exploratory,
                )
            }
            assertEquals(c.expected.map { it.id }, got.map { it.id }, c.name)
            c.expected.zip(got).forEach { (want, have) -> assertEquals(want, have, c.name) }
        }
    }

    @Test
    fun keepsTheOrderFirstShownWithNewStoriesAfterIt() {
        val (profile, shown, expected) = spec.keepingOrder
        assertEquals(expected, ids(FeedStories.keepingOrder(stories(profile), shown)))
    }

    @Test
    fun goesByTheLatestTimeOfAnyPostInAStory() {
        val (profile, times, expected) = spec.byTime
        assertEquals(expected, ids(FeedStories.byTime(stories(profile), times)))
    }

    @Test
    fun namesAStoryAsTheWebDoes() {
        val story = stories("taste").first { it.related.size == 2 }
        assertEquals("Story cluster · 3 posts (PTT, RSS, Dcard)", story.ribbon)
        assertEquals("Show 2 more takes on “Apple M5 launch”", story.toggleLabel(open = false))
        assertEquals("Hide 2 related posts", story.toggleLabel(open = true))
    }

    @Test
    fun findsLatinWordsBesideChineseOnesOnly() {
        assertTrue(FeedDigest.InterestTerm("ai").matches("台積電ai晶片"))
        assertFalse(FeedDigest.InterestTerm("ai").matches("main street"))
    }

    /** As NotesKit's `hotWeighsLikesAgainstAge`. */
    @Test
    fun hotWeighsLikesAgainstAge() {
        val hour = 3_600_000L
        val now = 1000 * hour
        fun post(id: String, at: Long, likes: Int?) = Card(
            id, "feed", 1, false, at,
            jobj("type" to j("note"), "createdAt" to j(at), "feed" to buildJsonObject { put("platform", "dcard"); likes?.let { put("dcardLikeCount", it) } }),
        )
        val posts = listOf(post("old", now - 200 * hour, 500), post("fresh", now - hour, 60), post("none", now, null))
        assertEquals(listOf("fresh", "old", "none"), FeedStories.byHeat(posts, now).map { it.id })
    }
}
