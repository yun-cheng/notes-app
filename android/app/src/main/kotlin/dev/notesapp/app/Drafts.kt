package dev.notesapp.app

import android.content.Context
import androidx.compose.runtime.mutableStateMapOf
import dev.notesapp.core.Doc
import dev.notesapp.core.DraftChange
import dev.notesapp.core.isNull
import dev.notesapp.core.json
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull

/**
 * What's written but not yet sent, kept for the account and following it between devices, as the web app's
 * `drafts.ts`: the journal box's, one for each view of the journal, and a comment's, one for each entry. Kept here as
 * it's typed, sent a moment after typing stops, others' taken in after each sync; one emptied or sent goes
 * everywhere. One bound for an encrypted vault stays in memory only, and is never sent.
 */
object Drafts {
    @Serializable data class Entry(val value: JsonElement? = null, val at: Long, val dirty: Boolean? = null, val server: Long? = null)
    @Serializable data class Kept(val entries: Map<String, Entry> = emptyMap(), val fetched: Long = 0)

    private val memory = mutableMapOf<String, JsonElement>()
    private var timer: Job? = null
    private var model: AppModel? = null
    private var accountId = ""
    private var prefs: android.content.SharedPreferences? = null
    /** Bumped when a draft comes from another device, so an empty box can take it in. */
    val arrived = mutableStateMapOf<String, Int>()
    /** Optional listener invoked when a remote draft arrives during sync (e.g. `seen` read watermarks). */
    var onRemoteChange: ((kind: String, key: String, value: JsonElement?) -> Unit)? = null

    fun init(context: Context) { prefs = context.getSharedPreferences("drafts", Context.MODE_PRIVATE) }

    fun start(model: AppModel, accountId: String) {
        timer?.cancel()
        timer = null
        storing?.cancel()
        storing = null
        cached?.let { (key, kept) ->
            prefs?.edit()?.putString(key, json.encodeToString(Kept.serializer(), kept))?.apply()
        }
        cached = null
        arrived.clear()
        this.model = model
        this.accountId = accountId
        memory.clear()
    }

    private val storeKey get() = "drafts:$accountId"

    /**
     * The drafts as last read or written, so a keystroke doesn't decode and encode them all; stored half a second after
     * the last change.
     */
    private var cached: Pair<String, Kept>? = null
    private var storing: Job? = null

    private fun read(): Kept {
        cached?.let { (key, kept) -> if (key == storeKey) return kept }
        val text = prefs?.getString(storeKey, null)
        val stored = text?.let { runCatching { json.decodeFromString(Kept.serializer(), it) }.getOrNull() }
        val now = System.currentTimeMillis()
        val kept = stored?.let { k ->
            k.copy(entries = k.entries.filter { (key, e) ->
                val keepForever = key.startsWith("seen:") || key.startsWith("stickers:") || key.startsWith("translate:")
                e.dirty == true || (!e.value.isNull && (keepForever || now - e.at < 30 * 86_400_000L))
            })
        } ?: Kept()
        cached = storeKey to kept
        return kept
    }

    private fun write(kept: Kept) {
        val key = storeKey
        cached = key to kept
        storing?.cancel()
        val store = { prefs?.edit()?.putString(key, json.encodeToString(Kept.serializer(), kept))?.apply() }
        val m = model ?: run {
            store()
            return
        }
        storing = m.scope.launch { delay(500); store() }
    }

    /** Clears in-memory private/E2EE drafts when spaces lock so nothing lingers in RAM. */
    fun clearMemory() {
        memory.clear()
    }

    fun get(kind: String, key: String): JsonElement? {
        val k = "$kind:$key"
        memory[k]?.let { return it }
        return read().entries[k]?.value?.takeIf { !it.isNull }
    }

    /** Whether this device has completed at least one server fetch of drafts for the active account. */
    fun hasFetched(): Boolean = read().fetched > 0L

    /** All stored entries of `kind` (`key -> value`), for hydrating synced read watermarks on startup. */
    fun list(kind: String): Map<String, JsonElement> {
        val prefix = "$kind:"
        val out = LinkedHashMap<String, JsonElement>()
        for ((k, e) in read().entries) {
            if (!k.startsWith(prefix)) continue
            val v = e.value?.takeIf { !it.isNull } ?: continue
            out[k.removePrefix(prefix)] = v
        }
        return out
    }

    /** Keeps what's in a box so far, to send in a moment; null drops it, everywhere. `onlyHere` keeps it in memory. */
    fun set(kind: String, key: String, value: JsonElement?, onlyHere: Boolean = false) {
        val k = "$kind:$key"
        if (value != null && onlyHere) memory[k] = value else memory.remove(k)
        val kept = read()
        val had = kept.entries[k]
        val entries = kept.entries.toMutableMap()
        val now = System.currentTimeMillis()
        when {
            value != null && !onlyHere -> {
                if (had != null && had.dirty != true && had.value == value) return
                entries[k] = Entry(value, now, true)
            }
            had != null && !had.value.isNull -> entries[k] = Entry(null, now, true)
            had != null && had.dirty != true -> entries.remove(k)
            else -> return
        }
        write(kept.copy(entries = entries))
        val m = model ?: return
        timer?.cancel()
        timer = m.scope.launch { delay(1000); send() }
    }

    suspend fun send() {
        val forAccount = accountId
        if (forAccount.isEmpty()) return
        val api = model?.api ?: return
        if (api.token == null) return
        val dirty = read().entries.filter { it.value.dirty == true }
        if (dirty.isEmpty()) return
        val changes = dirty.map { (k, e) -> DraftChange(k.substringBefore(":"), k.substringAfter(":"), e.value ?: JsonNull) }
        if (runCatching { api.sendDrafts(changes) }.isFailure) return
        if (accountId != forAccount) return
        val kept = read()
        val entries = kept.entries.toMutableMap()
        for ((k, e) in dirty) {
            val now = entries[k] ?: continue
            if (now.at != e.at || now.dirty != true) continue
            if (now.value.isNull) entries.remove(k) else entries[k] = now.copy(dirty = null)
        }
        write(kept.copy(entries = entries))
    }

    /** Sends what's waiting, then takes in what other devices changed since the last time. */
    suspend fun sync() {
        val forAccount = accountId
        if (forAccount.isEmpty()) return
        send()
        if (accountId != forAccount) return
        val api = model?.api ?: return
        if (api.token == null) return
        val since = read().fetched
        val (drafts, at) = runCatching { api.drafts(if (since > 0) maxOf(0, since - 60_000) else 0) }.getOrNull() ?: return
        if (accountId != forAccount) return
        val kept = read()
        val entries = kept.entries.toMutableMap()
        val changed = mutableListOf<Triple<String, String, JsonElement?>>()
        for (d in drafts) {
            val k = "${d.kind}:${d.key}"
            val here = entries[k]
            if (here?.dirty == true || (here?.server?.let { it >= d.at } == true) || memory.containsKey(k)) continue
            if (d.value.isNull) {
                if (here == null) continue
                entries.remove(k)
                changed.add(Triple(d.kind, d.key, null))
            } else {
                if (here != null && here.value == d.value) { entries[k] = here.copy(server = d.at); continue }
                entries[k] = Entry(d.value, System.currentTimeMillis(), server = d.at)
                changed.add(Triple(d.kind, d.key, d.value))
            }
            arrived[k] = (arrived[k] ?: 0) + 1
        }
        write(kept.copy(entries = entries, fetched = maxOf(kept.fetched, at)))
        for ((kind, key, value) in changed) onRemoteChange?.invoke(kind, key, value)
    }

    /** Detaches from the active session (flushing any debounced disk write and clearing in-memory private drafts). */
    fun detach() {
        timer?.cancel()
        timer = null
        storing?.cancel()
        storing = null
        cached?.let { (key, kept) ->
            prefs?.edit()?.putString(key, json.encodeToString(Kept.serializer(), kept))?.apply()
        }
        memory.clear()
        arrived.clear()
        cached = null
        model = null
        accountId = ""
    }

    fun forget() {
        timer?.cancel()
        timer = null
        storing?.cancel()
        storing = null
        memory.clear()
        arrived.clear()
        cached = null
        if (accountId.isNotEmpty()) prefs?.edit()?.remove(storeKey)?.apply()
        model = null
        accountId = ""
    }

    fun forgetAccount(id: String) {
        if (id.isEmpty()) return
        if (accountId == id) detach()
        prefs?.edit()?.remove("drafts:$id")?.apply()
    }

    /** A journal draft as the web keeps it, a document, from what's typed in the box. */
    fun doc(text: String): JsonElement? = if (dev.notesapp.core.TodoLines.isBlank(text)) null else dev.notesapp.core.TodoLines.doc(text)

    /** A journal draft's words, as the box shows them. */
    fun text(doc: JsonElement) = Doc.previewLines(doc).joinToString("\n")
}
