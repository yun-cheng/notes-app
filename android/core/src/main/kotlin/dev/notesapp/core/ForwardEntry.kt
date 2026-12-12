package dev.notesapp.core

import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject

/** Pure helpers for forwarding entries into another space, matching the web app's `forwardEntry.ts`. */
object ForwardEntry {
    /** Writable, unlocked spaces that can receive forwarded entries (pinned first, then by created_at). */
    fun destinations(vaults: List<Vault>, locked: Set<String>): List<Vault> =
        vaults
            .filter { it.id !in locked && !it.isWithheld && it.canPost }
            .sortedWith(
                compareByDescending<Vault> { (it.pinned_at ?: 0L) > 0L }
                    .thenByDescending { it.pinned_at ?: 0L }
                    .thenBy { it.created_at },
            )

    /** Attribution label for a forwarded copy: preserves existing `forwardedFrom`, else author or source space name. */
    fun attribution(card: Card, sourceVaultName: String?): String? {
        card.forwardedFrom?.trim()?.takeIf { it.isNotEmpty() }?.let { return it }
        card.author?.name?.trim()?.takeIf { it.isNotEmpty() }?.let { return it }
        sourceVaultName?.trim()?.takeIf { it.isNotEmpty() }?.let { return it }
        return null
    }

    /** A document with each photo and file in `renamed` holding its copy instead; a still/part mapped to null is removed. */
    fun withCopies(node: JsonElement, renamed: Map<String, String?>): JsonElement {
        var obj = node as? JsonObject ?: return node
        val type = obj["type"].str
        val attrs0 = obj["attrs"].obj
        if ((type == "photo" || type == "file") && attrs0 != null) {
            var attrs: JsonObject = attrs0
            attrs["id"].str?.let { id ->
                renamed[id]?.let { attrs = attrs.with("id", j(it)) }
            }
            if (type == "photo") {
                attrs["original"].obj?.let { orig ->
                    orig["id"].str?.let { oid ->
                        if (renamed.containsKey(oid)) {
                            val newOid = renamed[oid]
                            attrs = if (newOid != null) attrs.with("original", orig.with("id", j(newOid))) else JsonObject(attrs - "original")
                        }
                    }
                }
                attrs["motion"].obj?.let { mot ->
                    mot["id"].str?.let { mid ->
                        if (renamed.containsKey(mid)) {
                            val newMid = renamed[mid]
                            attrs = if (newMid != null) attrs.with("motion", mot.with("id", j(newMid))) else JsonObject(attrs - "motion")
                        }
                    }
                }
                attrs["edited"].str?.let { edId ->
                    if (renamed.containsKey(edId)) {
                        val newEd = renamed[edId]
                        attrs = if (newEd != null) attrs.with("edited", j(newEd)) else JsonObject(attrs - "edited")
                    }
                }
            }
            if (type == "file") {
                attrs["poster"].str?.let { p ->
                    if (renamed.containsKey(p)) attrs = attrs.with("poster", renamed[p]?.let(::j) ?: JsonNull)
                }
            }
            obj = obj.with("attrs", attrs)
        }
        obj["content"].arr?.let { obj = obj.with("content", jarr(it.map { c -> withCopies(c, renamed) })) }
        return obj
    }

    /** Strips `tgFileId` attributes from photo/file nodes when forwarding outside a Telegram chat. */
    fun stripTelegramFileIds(node: JsonElement): JsonElement {
        var obj = node as? JsonObject ?: return node
        val type = obj["type"].str
        val attrs0 = obj["attrs"].obj
        if ((type == "photo" || type == "file") && attrs0 != null && "tgFileId" in attrs0) {
            obj = obj.with("attrs", JsonObject(attrs0 - "tgFileId"))
        }
        obj["content"].arr?.let { obj = obj.with("content", jarr(it.map(::stripTelegramFileIds))) }
        return obj
    }

    /** Clones a document for forwarding, remapping copied attachments and optionally stripping Telegram file IDs. */
    fun prepareDoc(doc: JsonElement, renamed: Map<String, String?>, stripTelegramIds: Boolean): JsonElement {
        val remapped = if (renamed.isEmpty()) doc else withCopies(doc, renamed)
        return if (stripTelegramIds) stripTelegramFileIds(remapped) else remapped
    }
}
