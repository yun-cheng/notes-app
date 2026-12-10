package dev.notesapp.core

import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import java.math.BigInteger

/**
 * Shared chat display rules ported directly from the web app:
 * - 7 deterministic sender colors (`senderColor.ts`)
 * - Reaction attribution ("You, Sam and 2 others", `reactions.ts`)
 * - Space event lines ("Ann added Sam", "You pinned “…”", `spaceEvents.ts`)
 */
object SenderColors {
    const val COUNT = 7
    private val TELEGRAM_ID = Regex("""^telegram:(?:user|chat|channel)(\d+)$""")
    private val SEVEN = BigInteger.valueOf(COUNT.toLong())

    fun index(authorId: String): Int {
        TELEGRAM_ID.matchEntire(authorId)?.let { m ->
            return BigInteger(m.groupValues[1]).mod(SEVEN).toInt()
        }
        var hash = 0u
        for (ch in authorId) {
            hash = hash * 31u + ch.code.toUInt()
        }
        return (hash % COUNT.toUInt()).toInt()
    }
}

object ReactionAttribution {
    private const val NAMED = 3

    /** Map of author ID -> display name across live cards in an index. */
    fun authorNames(index: CardIndex): Map<String, String> {
        val names = HashMap<String, String>()
        for (c in index.live) {
            val a = c.author ?: continue
            if (a.name.isNotBlank()) names[a.id] = a.name
        }
        return names
    }

    /**
     * Who reacted, in a few words: "You", "You and Sam", "Sam, Leo and 2 others", "3 people".
     */
    fun reactedBy(by: List<String>, me: String, nameOf: (String) -> String?): String {
        val count = by.size
        val mine = me.isNotEmpty() && me in by
        val limit = if (mine) NAMED - 1 else NAMED
        val named = LinkedHashSet<String>()
        for (id in by) {
            if (id == me) continue
            val n = nameOf(id)?.takeIf { it.isNotBlank() } ?: continue
            named.add(n)
            if (named.size >= limit) break
        }
        val shown = buildList {
            if (mine) add("You")
            addAll(named)
        }
        val others = count - shown.size
        if (named.isEmpty() && !mine) return if (count == 1) "1 person" else "$count people"
        if (others <= 0) {
            return when (shown.size) {
                0 -> ""
                1 -> shown[0]
                else -> "${shown.dropLast(1).joinToString(", ")} and ${shown.last()}"
            }
        }
        return "${shown.joinToString(", ")} and $others ${if (others == 1) "other" else "others"}"
    }
}

@Serializable
data class EventPerson(val id: String? = null, val name: String = "Someone")

@Serializable
data class SpaceEvent(
    val id: String,
    val at: Long,
    val actor: EventPerson,
    val kind: String,
    val who: EventPerson? = null,
    val name: String? = null,
)

@Serializable
data class SpaceEventsResponse(val events: List<SpaceEvent> = emptyList())

object SpaceEvents {
    const val EVENT_ID = "space-event:"

    fun isEventLine(id: String): Boolean = id.startsWith(EVENT_ID)

    fun pinLine(who: String, quote: String?): String {
        val words = quote?.trim()?.replace(Regex("""\s+"""), " ")?.takeIf { it.isNotEmpty() }
        return if (words != null) {
            val clipped = if (words.length > 40) words.substring(0, 39) + "…" else words
            "$who pinned “$clipped”"
        } else {
            "$who pinned a message"
        }
    }

    fun eventLine(event: SpaceEvent, me: String, quote: String? = null): String {
        fun label(p: EventPerson?) = if (p?.id != null && p.id == me) "You" else (p?.name?.ifBlank { "Someone" } ?: "Someone")
        val actor = label(event.actor)
        return when (event.kind) {
            "created" -> "$actor created the space"
            "added" -> {
                val target = label(event.who)
                "$actor added ${if (target == "You") "you" else target}"
            }
            "joined" -> "$actor joined"
            "left" -> "$actor left"
            "removed" -> {
                val target = label(event.who)
                "$actor removed ${if (target == "You") "you" else target}"
            }
            "renamed" -> "$actor renamed the space to “${event.name.orEmpty()}”"
            "pinned" -> pinLine(actor, quote)
            else -> "$actor updated the space"
        }
    }

    /**
     * Merges a space's server events into a chronological (oldest-first) stream as non-editable service lines.
     */
    fun withEvents(items: List<StreamItem>, events: List<SpaceEvent>, me: String): List<StreamItem> {
        val firstAt = items.firstOrNull()?.at
        val shown = events.filter { it.kind != "created" || firstAt == null || firstAt >= it.at }
        if (shown.isEmpty()) return items
        val lines = shown.sortedBy { it.at }.map { e ->
            val card = Card(
                id = EVENT_ID + e.id,
                vaultId = "",
                updatedAt = e.at,
                deleted = false,
                seq = 0,
                payload = jobj(
                    "type" to j("note"),
                    "title" to j(eventLine(e, me)),
                    "content" to Doc.empty,
                    "tags" to jarr(emptyList()),
                    "createdAt" to j(e.at),
                    "service" to j(e.kind),
                ),
            )
            StreamItem(card, DateKey.ofMillis(e.at), e.at)
        }
        val out = ArrayList<StreamItem>(items.size + lines.size)
        var j = 0
        for (item in items) {
            while (j < lines.size && lines[j].at <= item.at) out.add(lines[j++])
            out.add(item)
        }
        while (j < lines.size) out.add(lines[j++])
        return out
    }
}
