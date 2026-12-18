package dev.notesapp.core

import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject

/** One change this device made to a card, as the change log stores it, as the web app's `changes.ts`. */
@Serializable
data class ChangeEntry(
    val n: Long? = null,
    val at: Long,
    val until: Long,
    /** Changes made by one action are undone together. */
    val group: String,
    val cardId: String,
    /** Null when the change made the card. */
    val before: CardRecord? = null,
    /** Set when the change moved the card to another vault: the vault it came from. */
    val beforeVault: String? = null,
    val after: CardRecord,
    val fields: List<String>,
    val joins: Boolean? = null,
    val auto: Boolean? = null,
    val undoneAt: Long? = null,
    val redoneAt: Long? = null,
)

/** A change with its cards readable. */
data class Change(
    val n: Long,
    val at: Long,
    val until: Long,
    val group: String,
    val cardId: String,
    val before: Card?,
    val after: Card,
    val fields: List<String>,
    val undoneAt: Long?,
    val redoneAt: Long?,
    val sealed: Boolean,
    val by: String? = null,
    val auto: Boolean = false,
)

object Changes {
    private val text = setOf("title", "content", "pages", "back")

    /** A card's fields as the web names them: the payload's, its vault and whether it's in the Trash. */
    fun fields(c: Card): Map<String, JsonElement> = c.payload + mapOf("vaultId" to j(c.vaultId), "deleted" to j(c.deleted))

    fun changed(before: Card, after: Card): List<String> {
        val a = fields(before)
        val b = fields(after)
        return (a.keys + b.keys).filter { a[it] != b[it] }.sorted()
    }

    fun isTextChange(fields: List<String>) = fields.isNotEmpty() && fields.all { it in text }

    fun describe(c: Change): String {
        if (c.before == null) return "Created"
        val a = c.after
        val has = { k: String -> k in c.fields }
        return when {
            has("deleted") -> if (a.deleted) "Moved to Trash" else "Restored from Trash"
            has("archived") -> if (a.archived) (if (c.auto) "Archived automatically" else "Archived") else "Unarchived"
            has("template") -> if (a.template) "Made a template" else "No longer a template"
            has("type") -> if (a.type == CardType.todo) "Turned into a todo" else "Turned into a note"
            has("vaultId") -> "Moved to another space"
            has("status") && a.type == CardType.todo -> if (a.isDone) "Marked done" else "Reopened"
            has("waiting") && a.type == CardType.todo -> if (a.waiting) "Marked waiting" else "No longer waiting"
            has("content") -> "Edited"
            has("pages") || has("back") -> "Edited a page"
            has("title") -> if (a.type == CardType.todo) "Edited" else "Renamed"
            has("tags") -> if (has("position")) "Moved on the board" else "Changed tags"
            has("due") || has("dueTime") -> "Changed due date"
            has("start") -> "Changed start date"
            has("repeat") -> "Changed repeat"
            has("pinned") && a.type == CardType.tag -> if (a.pinned) "Pinned" else "Unpinned"
            has("pinnedAt") && a.type != CardType.tag -> if (a.pinnedAt != null) "Pinned" else "Unpinned"
            has("color") -> "Changed color"
            has("preview") -> "Changed style"
            has("reactions") -> "Changed reactions"
            has("viewOnly") -> if (a.viewOnly) "Made view only" else "Made editable"
            has("members") || has("choice") || has("ordered") -> "Changed tag group"
            has("stack") -> "Changed the stack"
            has("position") -> "Moved on the board"
            else -> "Changed"
        }
    }

    fun canUndo(c: Change, current: Card?): Boolean {
        if (c.undoneAt != null || c.sealed || current == null) return false
        if (c.before == null) return !current.deleted
        val now = fields(current)
        val left = fields(c.after)
        return c.fields.all { now[it] == left[it] }
    }

    fun canRedo(c: Change, current: Card?): Boolean {
        if (c.undoneAt == null || c.sealed || current == null) return false
        val before = c.before ?: return current.deleted
        val now = fields(current)
        val was = fields(before)
        return c.fields.all { now[it] == was[it] }
    }

    fun revert(current: Card, c: Change, undo: Boolean): Card {
        val before = c.before ?: return current.copy(deleted = undo)
        val source = fields(if (undo) before else c.after)
        var next = current
        for (k in c.fields) next = when (k) {
            "vaultId" -> next.copy(vaultId = source[k].str ?: next.vaultId)
            "deleted" -> next.copy(deleted = source[k].bool ?: false)
            else -> next.with(k, source[k])
        }
        return next
    }

    fun matches(c: Change, f: StreamFilter, today: String): Boolean {
        val inVault = { card: Card -> if (f.vaultId != null) card.vaultId == f.vaultId else f.vaultIds?.contains(card.vaultId) ?: true }
        val narrowed = f.effectiveType != null || f.has != null || f.`when` != null || f.archived
        if (c.sealed) return !narrowed && f.tagId == null && inVault(c.after)
        val match = Stream.matcher(f, today)
        val fits = { card: Card? ->
            when {
                card == null -> false
                card.type == CardType.tag -> !narrowed && inVault(card) && (f.tagId == null || f.tagId == card.id)
                else -> match(card, null)
            }
        }
        return fits(c.before) || fits(c.after)
    }

    data class Group(val group: String, val changes: List<Change>, val at: Long)

    fun grouped(changes: List<Change>): List<Group> {
        val order = mutableListOf<String>()
        val groups = mutableMapOf<String, MutableList<Change>>()
        for (c in changes.sortedByDescending { it.n }) {
            if (c.group !in groups) order.add(c.group)
            groups.getOrPut(c.group) { mutableListOf() }.add(c)
        }
        return order.map { g -> Group(g, groups.getValue(g), groups.getValue(g).first().until) }
    }

    /** Whether this device's log already shows a change that came by sync, because this device made it. */
    fun inLog(change: Change, v: RecentVersion, log: List<Change>): Boolean {
        if (!v.mine || v.via != null || v.device?.here == false) return false
        return log.any { it.cardId == change.cardId && it.at <= change.until && maxOf(it.until, it.undoneAt ?: 0, it.redoneAt ?: 0) >= change.at }
    }

    fun nextUndo(changes: List<Change>, usable: (Change) -> Boolean): List<Change> {
        for (g in grouped(changes)) {
            val ready = g.changes.filter { it.undoneAt == null && usable(it) }
            if (ready.isNotEmpty()) return ready
        }
        return emptyList()
    }

    fun nextRedo(changes: List<Change>, usable: (Change) -> Boolean): List<Change> {
        val last = changes.mapNotNull { it.undoneAt }.maxOrNull() ?: return emptyList()
        if (changes.any { it.undoneAt == null && it.until > last }) return emptyList()
        return changes.filter { it.undoneAt == last && usable(it) }
    }
}

/** A version from the server's history, with the version it replaced, as `GET /api/versions` gives. */
@Serializable
data class RecentVersion(
    val id: Long,
    val card_id: String,
    val vault_id: String,
    val started_at: Long,
    val saved_at: Long,
    val author: String? = null,
    val via: String? = null,
    val payload: String,
    val deleted: Boolean,
    val before: Before? = null,
    val mine: Boolean,
    val device: Device? = null,
) {
    @Serializable data class Before(val payload: String, val deleted: Boolean)
    @Serializable data class Device(val here: Boolean, val name: String? = null)

    val madeBy: String
        get() {
            val who = author ?: "Someone"
            via?.let { return if (mine) "$it (AI)" else "$who via $it (AI)" }
            if (!mine) return who
            if (device?.here == true) return "This device"
            return device?.let { it.name ?: "Another device" } ?: "One of your devices"
        }
}

@Serializable
data class RecentVersions(val versions: List<RecentVersion>, val next: String? = null)

/** The fields restoring a version puts back, as the web app's `restorePatch`. */
fun Card.restoreFields(): JsonObject {
    var out = jobj("title" to j(title), "content" to content)
    if (type == CardType.tag) return out.with("pinned", j(pinned))
    out = out.with("type", j(type.name))
        .with("back", payload["back"] ?: JsonNull)
        .with("pages", payload["pages"] ?: JsonNull)
        .with("tags", jstrings(tags))
        .with("media", payload["media"] ?: JsonNull)
        .with("batch", payload["batch"] ?: JsonNull)
        .with("stack", if (type == CardType.note) (payload["stack"] ?: JsonNull) else JsonNull)
    val todoKeys = listOf("status", "due", "dueTime", "start", "repeat", "waiting", "completedAt")
    for (k in todoKeys) out = out.with(k, if (type == CardType.todo) (payload[k] ?: JsonNull) else JsonNull)
    return out
}

/** One change to a setting, as the server keeps it (`settings_changes`), matching `settingsChanges.ts`. */
@Serializable
data class SettingsChange(
    val id: String,
    val at: Long,
    val scope: String,
    val vault_id: String? = null,
    val vault_name: String? = null,
    val user_id: String,
    val actor_id: String,
    val actor_name: String? = null,
    val via: String? = null,
    val field: String,
    val before: JsonElement? = null,
    val after: JsonElement? = null,
)

@Serializable
data class SettingsHistoryResponse(val changes: List<SettingsChange>)

object SettingsChanges {
    val REVERTIBLE = setOf(
        "name", "description", "defaultLayout", "onlyAdminsPost", "onlyAdminsPin",
        "slowModeSeconds", "archiveDoneDays", "sharePlaces", "ai_access",
        "cloud_translate", "photo_ocr", "notify",
        "pinned", "notify_default", "ai_default", "folders",
    )

    data class Description(val what: String, val from: String? = null, val to: String? = null)

    private val aiLabels = mapOf("default" to "Default", "off" to "Off", "read" to "Read", "write" to "Read and write")
    private val layoutLabels = VaultChatSettings.DEFAULT_LAYOUT_OPTIONS.toMap()

    private fun truthy(v: JsonElement?): Boolean {
        if (v == null || v.isNull) return false
        v.bool?.let { return it }
        v.long?.let { return it != 0L }
        v.double?.let { return it != 0.0 }
        v.str?.let { return it.isNotEmpty() }
        v.arr?.let { return it.isNotEmpty() }
        v.obj?.let { return it.isNotEmpty() }
        return false
    }

    private fun onOff(v: JsonElement?) = if (truthy(v)) "On" else "Off"

    private fun aiWords(v: JsonElement?) = v.str.orEmpty().let { aiLabels[it] ?: it }

    private fun notifyModeLabel(raw: String?) = when (raw) {
        "replies" -> "Replies to me"
        "off" -> "Off"
        else -> "All messages"
    }

    private fun notifyWords(v: JsonElement?): String =
        v.obj?.get("mode")?.str?.let(::notifyModeLabel) ?: "Default"

    private fun durationWords(v: JsonElement?): String {
        val sec = (v.long ?: 0L).toInt()
        if (sec <= 0) return "Off"
        VaultChatSettings.SLOW_MODE_OPTIONS.firstOrNull { it.first == sec }?.second?.let { return it }
        if (sec >= 3600) return "${sec / 3600} hour"
        if (sec >= 60) return "${sec / 60} min"
        return "${sec}s"
    }

    private fun archiveWords(v: JsonElement?): String {
        val days = (v.long ?: 0L).toInt()
        return if (days > 0) VaultChatSettings.archiveDoneLabel(days) else "Never"
    }

    private fun roleWords(v: JsonElement?): String? {
        val o = v.obj ?: return null
        val who = o["who"].str ?: return null
        val role = o["role"].str ?: return null
        return "$who ($role)"
    }

    fun describe(c: SettingsChange): Description {
        val b = c.before
        val a = c.after
        return when (c.field) {
            "name" -> Description("Renamed the space", b.str ?: "", a.str ?: "")
            "description" -> {
                val t = a.str?.takeIf { it.isNotEmpty() }
                Description(if (t != null) "Changed the description" else "Took the description off", to = t)
            }
            "defaultLayout" -> Description("Default layout", layoutLabels[b.str] ?: "List", layoutLabels[a.str] ?: "List")
            "onlyAdminsPost" -> Description("Only admins can post", onOff(b), onOff(a))
            "onlyAdminsPin" -> Description("Only admins can pin", onOff(b), onOff(a))
            "slowModeSeconds" -> Description("Slow mode", durationWords(b), durationWords(a))
            "archiveDoneDays" -> Description("Archive done todos", archiveWords(b), archiveWords(a))
            "sharePlaces" -> Description("Share photo locations", onOff(b), onOff(a))
            "ai_access" -> Description("AI access", aiWords(b), aiWords(a))
            "cloud_translate" -> Description("Cloud translation", onOff(b), onOff(a))
            "photo_ocr" -> Description("Photo search & OCR", onOff(b), onOff(a))
            "ai_session" -> {
                val access = a.obj?.get("access")?.str
                if (access != null) {
                    val mins = a.obj?.get("minutes")?.long ?: 5L
                    Description("Opened temporary AI access (${aiLabels[access] ?: access}, $mins min)")
                } else {
                    Description("Revoked temporary AI access")
                }
            }
            "private" -> Description(if (truthy(a)) "Made the space private" else "Took the space's PIN off")
            "encrypted" -> Description(if (truthy(a)) "Encrypted the space end to end" else "Stopped encrypting the space")
            "members_need_pin" -> Description(if (truthy(a)) "Asked everyone for a PIN of their own" else "No longer asks everyone for a PIN")
            "own_pin" -> Description(if (truthy(a)) "Locked it with their own PIN" else "Took their own PIN off")
            "hidden" -> Description(if (truthy(a)) "Hid the space" else "Stopped hiding the space")
            "notify" -> Description("Notifications", notifyWords(b), notifyWords(a))
            "pinned" -> Description(if (truthy(a)) "Pinned the space to the top" else "Unpinned the space")
            "member" -> {
                val bf = roleWords(b)
                val af = roleWords(a)
                when {
                    bf == null -> Description("Added someone", to = af)
                    af == null -> Description("Removed someone", from = bf)
                    else -> Description("Changed someone's role", from = bf, to = af)
                }
            }
            "notify_default" -> Description("Default notifications for shared spaces", notifyModeLabel(b.str), notifyModeLabel(a.str))
            "ai_default" -> Description("Default AI access for open spaces", aiWords(b), aiWords(a))
            "ai_settings" -> Description(if (truthy(a)) "Let AI apps change settings" else "Stopped AI apps changing settings")
            "folders" -> Description("Changed the folders")
            "space_deleted" -> Description("Deleted a space", from = b.str)
            else -> Description("Changed ${c.field}")
        }
    }
}
