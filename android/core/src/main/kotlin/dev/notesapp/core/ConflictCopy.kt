package dev.notesapp.core

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

/** The losing side of two edits, kept as an entry of its own (port of web's `src/domain/conflictCopy.ts`). */
object ConflictCopy {
    const val CONFLICT = "conflict copy"
    /** One written in a space this account has since left, kept in its own. */
    const val RESCUED = "rescued copy"

    /** The title a copy gets, which is also what it's known by. */
    fun title(of: Card, kind: String): String = "${of.displayTitle} ($kind)"

    /** Whether an entry is such a copy. It's kept for the person to look at, so it's never sent on as something new. */
    fun isOne(card: Card): Boolean = card.title.endsWith(" ($CONFLICT)") || card.title.endsWith(" ($RESCUED)")

    /**
     * Whether two stored values say the same thing. The order of an object's fields doesn't count, nor whether a whole
     * number is written 960 or 960.0: each app writes them in its own way, so the same message brought in on two
     * devices would otherwise look like two edits.
     */
    fun sameJson(a: JsonElement?, b: JsonElement?): Boolean = when {
        a is JsonObject && b is JsonObject -> a.size == b.size && a.all { (k, v) -> k in b && sameJson(v, b[k]) }
        a is JsonArray && b is JsonArray -> a.size == b.size && a.indices.all { sameJson(a[it], b[it]) }
        a is JsonPrimitive && b is JsonPrimitive && a !is JsonNull && b !is JsonNull && !a.isString && !b.isString ->
            a == b || (a.double != null && a.double == b.double)
        else -> a == b
    }
}
