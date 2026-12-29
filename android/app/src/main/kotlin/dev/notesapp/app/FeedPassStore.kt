package dev.notesapp.app

import android.content.Context
import android.content.SharedPreferences
import dev.notesapp.core.FeedPass
import dev.notesapp.core.FeedPasses
import dev.notesapp.core.json
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch
import kotlinx.serialization.Serializable
import kotlinx.serialization.builtins.ListSerializer

/**
 * The feed posts scrolled past on this device or, as the server last said, on any other, by account. Kept here too so that
 * a feed opened again ranks with them at once. Only posts of spaces with no PIN that aren't hidden are written to the
 * device, where they'd stay while a space is locked.
 *
 * Lock order: [FeedInteractionsStore]'s lock may be held when calling in here, never the other way round.
 */
object FeedPassStore {
    private const val MAX_KEPT = 600
    /** One this new may still be on its way to the server, as when the app was closed right after. */
    private const val UNSENT_MS = 60_000L

    /** @property at when it was passed on this device, or 0 if only the server said so */
    private data class Kept(val pass: FeedPass, val at: Long, val vaultId: String?, val stored: Boolean)

    @Serializable
    private data class StoredPass(val id: String, val times: Int, val comments: Int? = null, val at: Long = 0L, val space: String)

    /** The latest last. */
    private class Account(val passes: LinkedHashMap<String, Kept>) {
        var changes = 0L
        var written = 0L
    }

    private val lock = Any()
    private val accounts = HashMap<String, Account>()
    private var prefs: SharedPreferences? = null
    private val writer = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val storedList = ListSerializer(StoredPass.serializer())

    fun init(context: Context) {
        prefs = context.getSharedPreferences("feed_passes", Context.MODE_PRIVATE)
    }

    private fun usable(accountId: String?) = !accountId.isNullOrBlank() && accountId != "local"

    private fun accountLocked(accountId: String): Account = accounts.getOrPut(accountId) {
        val stored = prefs?.getString(accountId, null)?.let { runCatching { json.decodeFromString(storedList, it) }.getOrNull() }.orEmpty()
        val passes = LinkedHashMap<String, Kept>()
        for (p in stored) if (p.times > 0) passes[p.id] = Kept(FeedPass(p.times, p.comments), p.at, p.space, stored = true)
        Account(passes)
    }

    /** Runs [change] on an account's passes, and has them written if it says they changed. */
    private fun change(accountId: String?, change: (LinkedHashMap<String, Kept>) -> Boolean) {
        if (accountId == null || !usable(accountId)) return
        synchronized(lock) {
            val account = accountLocked(accountId)
            if (!change(account.passes)) return
            val oldest = account.passes.entries.iterator()
            while (account.passes.size > MAX_KEPT) {
                oldest.next()
                oldest.remove()
            }
            account.changes++
        }
        if (prefs != null) writer.launch { write(accountId) }
    }

    /** Writes what changed, unless the account was cleared or something newer was written meanwhile. */
    internal fun write(accountId: String) {
        val account: Account
        val change: Long
        val passes: List<Map.Entry<String, Kept>>
        synchronized(lock) {
            account = accounts[accountId] ?: return
            if (account.changes == account.written) return
            change = account.changes
            passes = account.passes.entries.map { java.util.AbstractMap.SimpleImmutableEntry(it) }
        }
        val text = encode(passes)
        synchronized(lock) {
            if (accounts[accountId] !== account || change <= account.written) return
            put(accountId, text)
            account.written = change
        }
    }

    private fun encode(passes: Collection<Map.Entry<String, Kept>>): String? {
        val stored = passes.mapNotNull { (id, kept) ->
            kept.vaultId?.takeIf { kept.stored }?.let { StoredPass(id, kept.pass.times, kept.pass.comments, kept.at, it) }
        }
        return if (stored.isEmpty()) null else json.encodeToString(storedList, stored)
    }

    private fun put(accountId: String, text: String?) {
        prefs?.edit()?.putString(accountId, text)?.apply()
    }

    /** Counts a post scrolled past now. [mayStore]: whether its space's posts may be written to the device. */
    fun note(accountId: String?, cardId: String, comments: Int?, vaultId: String, mayStore: Boolean) = change(accountId) { passes ->
        val times = minOf(FeedPasses.MAX, (passes.remove(cardId)?.pass?.times ?: 0) + 1)
        passes[cardId] = Kept(FeedPass(times, comments), FeedInteractionsStore.nowMsProvider(), vaultId, mayStore)
        true
    }

    fun forget(accountId: String?, cardId: String) = change(accountId) { it.remove(cardId) != null }

    /** What a new order is made with: a copy, so it doesn't change while someone reads, without the posts that aren't lowered. */
    fun toRank(accountId: String?, read: Set<String>, saved: Set<String>, votes: Map<String, Int>): Map<String, FeedPass> {
        if (accountId == null || !usable(accountId)) return emptyMap()
        synchronized(lock) {
            return accountLocked(accountId).passes.entries
                .filter { (id) -> id !in read && id !in saved && votes[id] != 1 }
                .associate { (id, kept) -> id to kept.pass }
        }
    }

    /** What [takeServer] is given back with the answer, so that one asked for before the account was cleared isn't taken. */
    fun session(accountId: String): Any = synchronized(lock) { accountLocked(accountId) }

    /**
     * Takes the server's counts, the latest first. A post it was asked about and doesn't have is dropped here too.
     * [asked] says so of a space, null for one not known.
     */
    fun takeServer(
        accountId: String,
        session: Any,
        fromServer: Map<String, FeedPass>,
        asked: (String?) -> Boolean,
        spaceOf: (String) -> String?,
        mayStore: (String) -> Boolean,
    ) = change(accountId) { passes ->
        if (accounts[accountId] !== session) return@change false
        val now = FeedInteractionsStore.nowMsProvider()
        passes.entries.removeAll { (id, kept) -> now - kept.at > UNSENT_MS && id !in fromServer && asked(spaceOf(id) ?: kept.vaultId) }
        // The last ones here are the last to be dropped.
        for ((id, pass) in fromServer.entries.reversed()) {
            val here = passes[id]
            if (pass.times < 1 || here != null && here.pass.times > pass.times) continue
            passes.remove(id)
            val space = spaceOf(id) ?: here?.vaultId
            passes[id] = Kept(pass, here?.at ?: 0L, space, space != null && mayStore(space))
        }
        true
    }

    /** Drops the posts of spaces that were locked or closed to feed AI, and those whose space isn't known. */
    fun evictVaults(accountId: String?, vaultIds: Set<String>) = change(accountId) { passes ->
        passes.values.removeAll { it.vaultId == null || it.vaultId in vaultIds }
    }

    /** Drops what was written for a space that isn't among these, as one given a PIN since. Writes at once: not for the main thread. */
    fun prune(accountId: String, storable: Set<String>) {
        change(accountId) { passes -> passes.values.removeAll { it.stored && it.vaultId !in storable } }
        write(accountId)
    }

    /** Forgets one account's passes or everyone's, on the device too with [forgetDisk]. */
    fun clear(accountId: String? = null, forgetDisk: Boolean = false) = synchronized(lock) {
        val leaving = if (accountId == null) accounts.keys.toList() else listOf(accountId)
        for (id in leaving) {
            val account = accounts.remove(id)
            // Not written yet, and there's nothing left to write it from.
            if (!forgetDisk && account != null && account.changes != account.written) put(id, encode(account.passes.entries))
        }
        if (forgetDisk) {
            if (accountId == null) prefs?.edit()?.clear()?.apply() else put(accountId, null)
        }
    }
}
