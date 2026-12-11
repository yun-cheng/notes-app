package dev.notesapp.core

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.withContext
import kotlin.coroutines.CoroutineContext
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.builtins.MapSerializer
import kotlinx.serialization.builtins.serializer
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import java.util.UUID

/** All card reads and writes go through here, one at a time, as the web app's `CardRepository`. */
class Repository(
    private val store: CardStore,
    val keyring: Keyring = Keyring(),
    private val now: () -> Long = { System.currentTimeMillis() },
    private val newId: () -> String = { UUID.randomUUID().toString() },
    private val context: CoroutineContext = Dispatchers.IO,
) {
    private val lock = Mutex()

    private var vaultsLoaded = false

    /** Every read and write runs one at a time, off the caller's thread, as the Swift app's repository actor. */
    private suspend fun <T> locked(block: suspend () -> T): T = withContext(context) {
        lock.withLock {
            if (!vaultsLoaded) {
                vaultsLoaded = true
                keyring.setVaults(store.listVaults())
            }
            block()
        }
    }
    private var mainVaultId: String? = null
    var onChange: (() -> Unit)? = null
    private var logged = 0
    private var lastCreated = 0L

    fun setMainVault(id: String?) { mainVaultId = id }
    fun action() = UUID.randomUUID().toString()

    fun decode(r: CardRecord): Card {
        keyring.decode(r.payload, r.id, r.vault_id)?.let { return Card(r.id, r.vault_id, r.updated_at, r.deleted, r.seq, modernPayload(it)) }
        return Card(r.id, r.vault_id, r.updated_at, r.deleted, r.seq, jobj("type" to j("note"), "title" to j(""), "tags" to jarr(emptyList()), "content" to Doc.empty), sealed = true)
    }

    /**
     * In-memory mirror of every card record in SQLite, loaded once on first `allCards` and kept up to date on every
     * local write so editing one card never re-reads thousands of rows from disk.
     */
    private var recordMirror: HashMap<String, CardRecord>? = null
    /**
     * Each non-encrypted card's parsed payload by ID, so unchanged cards are never JSON-decoded again.
     */
    private var parsed = HashMap<String, Pair<String, JsonObject>>()

    private fun mirrorPut(records: List<CardRecord>) {
        val m = recordMirror ?: return
        for (r in records) m[r.id] = r
    }

    private fun mirrorRemove(ids: List<String>) {
        val m = recordMirror ?: return
        for (id in ids) {
            m.remove(id)
            parsed.remove(id)
        }
    }

    /** `CardStore.recentCards`, read: the newest entries and the tags, to show while every card is read (`allCards`). */
    suspend fun recentCards(n: Int) = locked {
        // The tags as last read in full (`keepTagIds`): looked up by ID, as finding them among thousands reads them all.
        val tags = store.getMeta(TAG_IDS)?.split(',')?.filter { it.isNotEmpty() } ?: emptyList()
        store.recentCards(n, tags).map { r ->
            val hit = parsed[r.id]
            if (hit != null && hit.first == r.payload) Card(r.id, r.vault_id, r.updated_at, r.deleted, r.seq, hit.second)
            else decode(r).also { c -> if (!c.sealed && !VaultCrypto.isEncrypted(r.payload)) parsed[r.id] = r.payload to c.payload }
        }
    }

    /** Keeps which cards are tags, for `recentCards` to read with the newest at the next launch. */
    suspend fun keepTagIds(ids: List<String>) = locked {
        val text = ids.sorted().joinToString(",")
        if (store.getMeta(TAG_IDS) != text) store.setMeta(TAG_IDS, text)
    }

    suspend fun allCards() = locked {
        val records = recordMirror?.values?.toList() ?: store.listCards().also { loaded ->
            val m = HashMap<String, CardRecord>(loaded.size)
            for (r in loaded) m[r.id] = r
            recordMirror = m
        }
        val next = HashMap<String, Pair<String, JsonObject>>(records.size)
        val cards = arrayOfNulls<Card>(records.size)
        val misses = ArrayList<Int>()
        records.forEachIndexed { i, r ->
            val hit = parsed[r.id]
            if (hit != null && hit.first == r.payload) {
                next[r.id] = hit
                cards[i] = Card(r.id, r.vault_id, r.updated_at, r.deleted, r.seq, hit.second)
            } else {
                misses.add(i)
            }
        }
        // Thousands to read (at launch, or after a first sync) are read on every core at once: one by one they took
        // seconds before the journal showed.
        if (misses.size < PARALLEL_FROM) {
            for (i in misses) cards[i] = decode(records[i])
        } else {
            coroutineScope {
                misses.chunked((misses.size + CORES - 1) / CORES).map { part ->
                    async(Dispatchers.Default) { for (i in part) cards[i] = decode(records[i]) }
                }.awaitAll()
            }
        }
        for (i in misses) {
            val r = records[i]
            val c = cards[i]!!
            if (!c.sealed && !VaultCrypto.isEncrypted(r.payload)) next[r.id] = r.payload to c.payload
        }
        parsed = next
        cards.map { it!! }
    }
    suspend fun card(id: String) = locked { read(id) }
    suspend fun isKept(id: String): Boolean = locked { read(id)?.let { !it.deleted } == true }
    private fun read(id: String) = (recordMirror?.get(id) ?: store.getCard(id))?.let(::decode)
    suspend fun vaults() = locked { store.listVaults() }

    private fun encode(c: Card): CardRecord {
        check(!c.sealed) { "A locked card can't be saved" }
        return CardRecord(c.id, c.vaultId, c.updatedAt, c.deleted, c.seq, keyring.encode(c.payload, c.id, c.vaultId))
    }

    // The change log

    private fun write(card: Card, group: String? = null, typed: Boolean = false, auto: Boolean = false, before: Card? = null): Card {
        val record = encode(card)
        val prior = if (group == null) null else (recordMirror?.get(card.id) ?: store.getCard(card.id))
        store.putCards(listOf(record))
        mirrorPut(listOf(record))
        if (!card.sealed && !VaultCrypto.isEncrypted(record.payload)) parsed[card.id] = record.payload to card.payload
        if (group != null) runCatching { log(group, typed, auto, prior, before ?: prior?.let(::decode), card, record) }
        onChange?.invoke()
        return card
    }

    private fun log(group: String, typedIn: Boolean, auto: Boolean = false, prior: CardRecord?, before: Card?, card: Card, record: CardRecord) {
        val made = prior == null || before == null || before.isBlank
        if (made && card.isBlank) return
        val fields = if (made) emptyList() else Changes.changed(before!!, card)
        if (!made && fields.isEmpty()) return
        val typed = typedIn && (made || Changes.isTextChange(fields))
        val at = card.updatedAt
        if (typed && !made) {
            val last = store.lastChange()
            if (last != null && last.joins == true && last.undoneAt == null && last.cardId == card.id && last.after.updated_at == prior!!.updated_at &&
                last.after.vault_id == record.vault_id && at - last.until <= 5 * 60_000 && at - last.at <= 30 * 60_000
            ) {
                store.putChange(last.copy(fields = if (last.before != null) (last.fields + fields).distinct().sorted() else last.fields, after = record, until = at))
                return
            }
        }
        var entry = ChangeEntry(at = at, until = at, group = group, cardId = card.id, before = if (made) null else prior, after = record, fields = fields, joins = if (typed) true else null, auto = if (auto) true else null)
        if (prior != null && !made && prior.vault_id != record.vault_id) {
            // Stored the way its new vault stores cards, so a move into an encrypted vault leaves nothing readable.
            entry = entry.copy(beforeVault = prior.vault_id, before = runCatching { encode(before!!.copy(vaultId = record.vault_id)) }.getOrNull())
        }
        store.putChange(entry)
        if (entry.beforeVault != null && keyring.isEncrypted(record.vault_id)) {
            store.deleteChanges(store.listChanges().filter { it.cardId == card.id && !VaultCrypto.isEncrypted(it.after.payload) }.mapNotNull { it.n })
        }
        if (++logged % 50 == 0) store.trimChanges(500)
    }

    private fun defaultVaultId(): String {
        val vaults = store.listVaults()
        mainVaultId?.let { id -> if (vaults.any { it.id == id }) return id }
        return vaults.minByOrNull { it.created_at }?.id ?: throw IllegalStateException("No space yet. Sync first.")
    }

    private fun newCard(id: String?, vaultId: String?, createdAt: Long?, fields: JsonObject): Card {
        val at = maxOf(now(), lastCreated + 1)
        lastCreated = at
        val payload = JsonObject(mapOf("createdAt" to j(createdAt ?: at), "title" to j(""), "content" to Doc.empty, "tags" to jarr(emptyList())) + fields)
        return Card(id ?: newId(), vaultId ?: defaultVaultId(), at, false, 0, payload)
    }

    /** A new note or todo: a todo takes its dates, its repeat and whether it's done; a note leaves them. */
    suspend fun createEntry(
        todo: Boolean, id: String? = null, title: String, content: JsonElement = Doc.empty, pages: List<JsonElement> = emptyList(),
        tags: List<String> = emptyList(), vaultId: String? = null, due: String? = null, dueTime: String? = null, start: String? = null,
        repeat: Repeat? = null, done: Boolean = false, waiting: Boolean = false, createdAt: Long? = null, extra: JsonObject = JsonObject(emptyMap()),
        group: String? = null,
    ): Card =
        if (todo) createTodo(id, title, due, dueTime, start, repeat, content, pages, tags, vaultId, done, waiting, createdAt, extra, group)
        else createNote(id, title, content, pages, null, tags, vaultId, createdAt, extra, group)

    suspend fun createNote(
        id: String? = null, title: String = "", content: JsonElement = Doc.empty, pages: List<JsonElement> = emptyList(), stack: List<String>? = null,
        tags: List<String> = emptyList(), vaultId: String? = null, createdAt: Long? = null, extra: JsonObject = JsonObject(emptyMap()), group: String? = null,
        auto: Boolean = false,
    ): Card = locked {
        var f = jobj("type" to j("note"), "title" to j(title), "content" to content, "tags" to jstrings(tags))
        if (pages.isNotEmpty()) f = f.with("pages", jarr(pages))
        stack?.let { f = f.with("stack", jstrings(it)) }
        write(newCard(id, vaultId, createdAt, JsonObject(f + extra)), group ?: action(), auto = auto)
    }

    suspend fun createTodo(
        id: String? = null, title: String, due: String? = null, dueTime: String? = null, start: String? = null, repeat: Repeat? = null,
        content: JsonElement = Doc.empty, pages: List<JsonElement> = emptyList(), tags: List<String> = emptyList(), vaultId: String? = null,
        done: Boolean = false, waiting: Boolean = false, createdAt: Long? = null, extra: JsonObject = JsonObject(emptyMap()), group: String? = null,
    ): Card = locked {
        var f = jobj("type" to j("todo"), "title" to j(title), "content" to content, "tags" to jstrings(tags), "status" to j(if (done) "done" else "open"), "due" to j(due), "completedAt" to JsonNull)
        if (pages.isNotEmpty()) f = f.with("pages", jarr(pages))
        if (due != null && dueTime != null) f = f.with("dueTime", j(dueTime))
        if (start != null) f = f.with("start", j(start))
        if (due != null && repeat != null) f = f.with("repeat", repeat.json)
        if (waiting && !done) f = f.with("waiting", j(true))
        var c = newCard(id, vaultId, createdAt, JsonObject(f + extra))
        if (done) c = c.with("completedAt", j(c.updatedAt))
        write(c, group ?: action())
    }

    suspend fun createTag(id: String? = null, title: String, vaultId: String? = null, members: List<String>? = null, choosesOne: Boolean = false, ordered: Boolean = false, group: String? = null): Card = locked {
        var f = jobj("type" to j("tag"), "title" to j(title), "pinned" to j(false))
        if (members != null) f = f.with("members", jstrings(members)).with("choice", j(if (choosesOne) "one" else "many")).with("ordered", j(ordered))
        else if (vaultId != null) f = f.with("scope", j("vault"))
        write(newCard(id, vaultId, null, f), group ?: action())
    }

    /** Applies `change` to the card and saves it, unless nothing changed. `typed` joins typing into one change. */
    suspend fun update(id: String, group: String? = null, typed: Boolean = false, auto: Boolean = false, change: (Card) -> Card): Card? = locked {
        val card = read(id)?.takeIf { !it.sealed } ?: return@locked null
        val next = change(card)
        if (next == card) return@locked card
        write(next.copy(updatedAt = now()), group ?: action(), typed && group == null, auto, card)
    }

    suspend fun setDone(id: String, done: Boolean, today: String = DateKey.today(), group: String? = null): String? {
        val at = now()
        val updated = update(id, group) { if (done) it.complete(today, at) else it.reopen() }
        return if (done && updated?.repeat != null) updated.due else null
    }

    suspend fun retype(id: String, to: CardType, group: String? = null) = update(id, group) { it.retype(to) }
    suspend fun setDeleted(id: String, deleted: Boolean, group: String? = null) = update(id, group) { it.copy(deleted = deleted) }
    suspend fun move(id: String, vaultId: String, group: String? = null) = update(id, group) { it.copy(vaultId = vaultId) }

    suspend fun setTagScope(id: String, vaultId: String?, group: String? = null) {
        val home = locked { defaultVaultId() }
        update(id, group) { c -> if (c.type != CardType.tag) c else if (vaultId != null) c.copy(vaultId = vaultId).with("scope", j("vault")) else c.copy(vaultId = home).with("scope", null) }
    }

    /** Stores every readable card in a vault again, after its key was unlocked or its encryption changed. */
    suspend fun recodeVault(vaultId: String) = locked {
        val records = store.listCards().filter { it.vault_id == vaultId }.map(::decode).filter { !it.sealed }.map(::encode)
        if (records.isNotEmpty()) { store.putCards(records); mirrorPut(records); onChange?.invoke() }
        store.deleteChanges(store.listChanges().filter { it.after.vault_id == vaultId || it.beforeVault == vaultId }.mapNotNull { it.n })
    }

    /** Rewrites a card from what it holds now, not logged. */
    suspend fun rewrite(id: String, change: (Card) -> Card) = locked {
        val c = read(id)?.takeIf { !it.sealed } ?: return@locked
        val next = change(c)
        if (next != c) write(next.copy(updatedAt = now()))
    }

    fun decodeChange(e: ChangeEntry): Change {
        val after = decode(e.after)
        var before = e.before?.let(::decode)
        if (e.beforeVault != null) before = before?.copy(vaultId = e.beforeVault)
        return Change(e.n ?: 0, e.at, e.until, e.group, e.cardId, before, after, e.fields, e.undoneAt, e.redoneAt, after.sealed || before?.sealed == true, auto = e.auto == true)
    }

    suspend fun changes(): List<Pair<Change, Card?>> = locked {
        val current = mutableMapOf<String, Card?>()
        store.listChanges().map { e -> decodeChange(e) to current.getOrPut(e.cardId) { read(e.cardId) } }
    }

    suspend fun revert(ns: List<Long>, undo: Boolean): List<Long> = locked {
        val done = mutableListOf<Long>()
        var stamp: Long? = null
        for (n in ns.distinct().let { if (undo) it.sortedDescending() else it.sorted() }) {
            val entry = store.getChange(n) ?: continue
            val current = read(entry.cardId)?.takeIf { !it.sealed } ?: continue
            val change = decodeChange(entry)
            if (!(if (undo) Changes.canUndo(change, current) else Changes.canRedo(change, current))) continue
            val at = now()
            if (runCatching { write(Changes.revert(current, change, undo).copy(updatedAt = at)) }.isFailure) continue
            stamp = stamp ?: at
            store.putChange(if (undo) entry.copy(undoneAt = stamp) else entry.copy(undoneAt = null, redoneAt = stamp))
            done.add(n)
        }
        done
    }

    suspend fun undo(): Int {
        val rows = changes()
        val current = rows.associate { it.first.cardId to it.second }
        return revert(Changes.nextUndo(rows.map { it.first }) { Changes.canUndo(it, current[it.cardId]) }.map { it.n }, true).size
    }

    suspend fun redo(): Int {
        val rows = changes()
        val current = rows.associate { it.first.cardId to it.second }
        return revert(Changes.nextRedo(rows.map { it.first }) { Changes.canRedo(it, current[it.cardId]) }.map { it.n }, false).size
    }

    suspend fun takeBack(change: Change): Boolean = locked {
        val current = read(change.cardId)?.takeIf { !it.sealed } ?: return@locked false
        if (!Changes.canUndo(change, current)) return@locked false
        write(Changes.revert(current, change, true).copy(updatedAt = now()), action(), before = current)
        true
    }

    /** A version from the server read as a change: what it changed and who made it. */
    fun syncedChange(v: RecentVersion): Change? {
        fun rec(p: String, d: Boolean, at: Long) = CardRecord(v.card_id, v.vault_id, at, d, 0, p)
        val after = decode(rec(v.payload, v.deleted, v.saved_at))
        val before = v.before?.let { decode(rec(it.payload, it.deleted, v.started_at)) }
        val c = Change(-v.id, v.started_at, v.saved_at, "v:${v.id}", v.card_id, before, after, emptyList(), null, null, after.sealed || before?.sealed == true, v.madeBy)
        if (c.sealed) return c
        if (before == null || before.isBlank) return if (after.isBlank) null else c.copy(before = null)
        val fields = Changes.changed(before, after)
        return if (fields.isEmpty()) null else c.copy(fields = fields)
    }

    // Sync

    suspend fun pushable(limit: Int = Int.MAX_VALUE, excluding: Set<String> = emptySet()): List<CardRecord> = locked {
        val out = mutableListOf<CardRecord>()
        for (r0 in store.listDirty()) {
            if (out.size >= limit) break
            if (r0.id in excluding) continue
            var r = r0
            if (keyring.isEncrypted(r.vault_id) && !VaultCrypto.isEncrypted(r.payload)) {
                if (!keyring.hasKey(r.vault_id)) continue
                r = encode(decode(r))
                store.putCards(listOf(r))
                mirrorPut(listOf(r))
            }
            if (r.seq == 0L && decode(r).isBlank) continue
            out.add(r)
        }
        out
    }

    suspend fun pendingCount() = pushable().size + pendingVaultOps().size

    /**
     * Whether anything here isn't on the server yet, what can't be sent now (a locked vault's) too. A blank card that
     * never reached the server is nothing to lose.
     */
    suspend fun hasUnsent(): Boolean = pendingVaultOps().isNotEmpty() ||
        locked { store.listDirty().any { it.seq != 0L || VaultCrypto.isEncrypted(it.payload) || !decode(it).isBlank } }

    /** Pending offline vault creates/updates queued for `SyncEngine` to replay before pushing cards. */
    suspend fun pendingVaultOps(): List<PendingVaultOp> = locked {
        meta(VaultOps.PENDING_KEY, ListSerializer(PendingVaultOp.serializer())) ?: emptyList()
    }

    /** Creates a vault locally right away and queues it for sync. */
    suspend fun createVaultLocal(ownerId: String, asked: VaultChanges): Vault = locked {
        val changes = asked.copy(name = VaultOps.spaceName(asked.name))
        val id = changes.id ?: newId()
        val defaultAi = store.getMeta(VaultOps.DEFAULT_AI_KEY) ?: "off"
        val vault = VaultOps.newLocalVault(id, ownerId, changes, now(), defaultAi)
        store.putVaults(listOf(vault))
        keyring.setVaults(store.listVaults())
        val ops = meta(VaultOps.PENDING_KEY, ListSerializer(PendingVaultOp.serializer())) ?: emptyList()
        setMeta(VaultOps.PENDING_KEY, ListSerializer(PendingVaultOp.serializer()), VaultOps.enqueue(ops, PendingVaultOp("create", id, changes)))
        onChange?.invoke()
        vault
    }

    /** Updates a vault locally right away and queues the patch for sync. */
    suspend fun updateVaultLocal(id: String, changes: VaultChanges): Vault = locked {
        val current = store.listVaults().firstOrNull { it.id == id } ?: throw ApiError.Status(404)
        val defaultAi = store.getMeta(VaultOps.DEFAULT_AI_KEY) ?: "off"
        val updated = VaultOps.apply(changes, current, defaultAi)
        store.putVaults(listOf(updated))
        keyring.setVaults(store.listVaults())
        val ops = meta(VaultOps.PENDING_KEY, ListSerializer(PendingVaultOp.serializer())) ?: emptyList()
        setMeta(VaultOps.PENDING_KEY, ListSerializer(PendingVaultOp.serializer()), VaultOps.enqueue(ops, PendingVaultOp("update", id, changes)))
        onChange?.invoke()
        updated
    }

    /** Updates default AI access locally and queues it for sync. */
    suspend fun setAiDefaultLocal(ownerId: String, access: String): List<Vault> = locked {
        val changed = store.listVaults().mapNotNull { v ->
            if (v.owner_id == ownerId && !v.isPrivate && !v.isEncrypted && v.ai_access_override == null && v.ai_access != access) v.copy(ai_access = access) else null
        }
        if (changed.isNotEmpty()) store.putVaults(changed)
        store.setMeta(VaultOps.DEFAULT_AI_KEY, access)
        val ops = meta(VaultOps.PENDING_KEY, ListSerializer(PendingVaultOp.serializer())) ?: emptyList()
        setMeta(VaultOps.PENDING_KEY, ListSerializer(PendingVaultOp.serializer()), VaultOps.enqueue(ops, PendingVaultOp("ai_default", ai_access = access)))
        onChange?.invoke()
        store.listVaults()
    }

    suspend fun chatFolders(): List<ChatFolder> = locked {
        meta(VaultOps.CHAT_FOLDERS_KEY, ListSerializer(ChatFolder.serializer())) ?: emptyList()
    }

    suspend fun setChatFoldersLocal(folders: List<ChatFolder>): List<ChatFolder> = locked {
        setMeta(VaultOps.CHAT_FOLDERS_KEY, ListSerializer(ChatFolder.serializer()), folders)
        val ops = meta(VaultOps.PENDING_KEY, ListSerializer(PendingVaultOp.serializer())) ?: emptyList()
        setMeta(VaultOps.PENDING_KEY, ListSerializer(PendingVaultOp.serializer()), VaultOps.enqueue(ops, PendingVaultOp("folders", folders = folders)))
        onChange?.invoke()
        folders
    }

    suspend fun putChatFolders(folders: List<ChatFolder>) = locked {
        val ops = meta(VaultOps.PENDING_KEY, ListSerializer(PendingVaultOp.serializer())) ?: emptyList()
        if (ops.any { it.op == "folders" }) return@locked
        if ((meta(VaultOps.CHAT_FOLDERS_KEY, ListSerializer(ChatFolder.serializer())) ?: emptyList()) != folders) {
            setMeta(VaultOps.CHAT_FOLDERS_KEY, ListSerializer(ChatFolder.serializer()), folders)
            onChange?.invoke()
        }
    }

    /** Removes a flushed vault op, preserving any newer edits merged while it was in flight. */
    suspend fun finishVaultOp(sent: PendingVaultOp) = locked {
        val ops = meta(VaultOps.PENDING_KEY, ListSerializer(PendingVaultOp.serializer())) ?: emptyList()
        val next = mutableListOf<PendingVaultOp>()
        for (item in ops) {
            if (sent.op == "ai_default" && item.op == "ai_default") {
                if (item.ai_access != sent.ai_access) next.add(item)
            } else if (sent.op == "folders" && item.op == "folders") {
                if (item.folders != sent.folders) next.add(item)
            } else if ((sent.op == "create" || sent.op == "update") && item.op == sent.op && item.id == sent.id) {
                val c = item.changes
                val s = sent.changes
                if (c != null && s != null && c != s) {
                    val rem = VaultChanges(
                        name = if (c.name != s.name) c.name else null,
                        pin = if (c.pin != s.pin) c.pin else null,
                        clearPin = c.clearPin && !s.clearPin,
                        hidden = if (c.hidden != s.hidden) c.hidden else null,
                        ai_access = if (c.ai_access != s.ai_access) c.ai_access else null,
                        encryption = if (c.encryption != s.encryption) c.encryption else null,
                        clearEncryption = c.clearEncryption && !s.clearEncryption,
                        members_need_pin = if (c.members_need_pin != s.members_need_pin) c.members_need_pin else null,
                        notify = if (c.notify != s.notify) c.notify else null,
                        clearNotify = c.clearNotify && !s.clearNotify,
                        chat = if (c.chat != s.chat) c.chat else null,
                        clearChat = c.clearChat && !s.clearChat,
                        pinned_at = if (c.pinned_at != s.pinned_at) c.pinned_at else null,
                        clearPinnedAt = c.clearPinnedAt && !s.clearPinnedAt,
                    )
                    if (rem != VaultChanges()) next.add(PendingVaultOp("update", item.id, rem))
                }
            } else {
                next.add(item)
            }
        }
        setMeta(VaultOps.PENDING_KEY, ListSerializer(PendingVaultOp.serializer()), next)
    }

    /** Drops any queued offline create/update ops for a space that was just deleted on the server. */
    suspend fun dropPendingVaultOps(id: String) = locked {
        val ops = meta(VaultOps.PENDING_KEY, ListSerializer(PendingVaultOp.serializer())) ?: return@locked
        val kept = ops.filterNot { (it.op == "create" || it.op == "update") && it.id == id }
        if (kept.size != ops.size) setMeta(VaultOps.PENDING_KEY, ListSerializer(PendingVaultOp.serializer()), kept)
    }

    /** The cards changed here that the server doesn't have yet, which their bubbles mark with a clock. */
    suspend fun unsyncedIds(): Set<String> = locked { store.listDirty().map { it.id }.toSet() }

    /** Account-wide default notification mode for shared spaces. */
    suspend fun notifyDefault(): String = locked { store.getMeta("notifyDefault") ?: "all" }

    suspend fun putNotifyDefault(mode: String) = locked {
        if ((store.getMeta("notifyDefault") ?: "all") != mode) {
            store.setMeta("notifyDefault", mode)
            onChange?.invoke()
        }
    }

    private fun <T> meta(key: String, ser: kotlinx.serialization.KSerializer<T>): T? = store.getMeta(key)?.let { runCatching { json.decodeFromString(ser, it) }.getOrNull() }
    private fun <T> setMeta(key: String, ser: kotlinx.serialization.KSerializer<T>, value: T?) = store.setMeta(key, value?.let { json.encodeToString(ser, it) })

    suspend fun applyAccess(vaults: List<Vault>, shared: List<SharedCard>, vaultShares: List<VaultShare> = emptyList()): Boolean = locked {
        if ((meta("vaultShares", ListSerializer(VaultShare.serializer())) ?: emptyList()) != vaultShares) setMeta("vaultShares", ListSerializer(VaultShare.serializer()), vaultShares)
        val known = store.listVaults()
        val knownShared = meta("shared", ListSerializer(SharedCard.serializer())) ?: emptyList()
        val pendingOps = meta(VaultOps.PENDING_KEY, ListSerializer(PendingVaultOp.serializer())) ?: emptyList()
        val defaultAi = store.getMeta(VaultOps.DEFAULT_AI_KEY) ?: "off"
        val effectiveVaults = VaultOps.overlay(vaults, known, pendingOps, defaultAi)
        val vaultIds = effectiveVaults.filterNot { it.isWithheld }.map { it.id }.toSet()
        val sharedIds = shared.map { it.card_id }.toSet()
        val outOfReach = { r: CardRecord -> r.vault_id !in vaultIds && r.id !in sharedIds }
        if (known.toSet() == effectiveVaults.toSet() && knownShared.toSet() == shared.toSet()) {
            val stray = store.listDirty().filter(outOfReach).map { it.id }
            if (stray.isNotEmpty()) { store.deleteCards(stray); mirrorRemove(stray); onChange?.invoke() }
            keyring.setVaults(effectiveVaults)
            return@locked false
        }
        val reached = { list: List<Vault> -> list.filterNot { it.isWithheld }.map { "v:${it.id}" } }
        val before = (reached(known) + knownShared.map { "c:${it.card_id}" }).toSet()
        val after = reached(effectiveVaults) + shared.map { "c:${it.card_id}" }
        val gone = store.listCards().filter(outOfReach).map { it.id }
        val knownById = known.associateBy { it.id }
        val knownSharedIds = knownShared.map { it.card_id }.toSet()
        val encrypted = effectiveVaults.filter { it.isEncrypted }.map { it.id }.toSet()
        val goneSet = gone.toSet()
        val dirtyLost = if (gone.isEmpty()) emptyList() else store.listDirty().filter { r ->
            if (r.id !in goneSet || VaultCrypto.isEncrypted(r.payload) || r.vault_id in encrypted || keyring.isEncrypted(r.vault_id)) return@filter false
            if (r.id in knownSharedIds) return@filter true
            val prev = knownById[r.vault_id]
            prev != null && !prev.isWithheld && !prev.isEncrypted
        }
        val rescued = mutableListOf<Card>()
        for (lostRec in dirtyLost) {
            val card = decode(lostRec)
            if (!card.sealed && !card.deleted && card.type != CardType.tag && !card.isBlank) rescued.add(card)
        }
        store.replaceVaults(effectiveVaults)
        setMeta("shared", ListSerializer(SharedCard.serializer()), shared)
        keyring.setVaults(effectiveVaults)
        val rescueTarget = if (rescued.isNotEmpty()) writableFallbackVaultId(effectiveVaults) else null
        val rescuedIds = if (rescueTarget != null) emptySet() else rescued.map { it.id }.toSet()
        val toDelete = if (rescuedIds.isEmpty()) gone else gone.filter { it !in rescuedIds }
        if (toDelete.isNotEmpty()) { store.deleteCards(toDelete); mirrorRemove(toDelete) }
        if (rescueTarget != null) {
            for (card in rescued) {
                var f = jobj("type" to j("note"), "title" to j("${card.displayTitle} (rescued copy)"), "content" to card.content, "tags" to jstrings(card.tags), "createdAt" to j(card.createdAt))
                if (card.type == CardType.todo) f = f.with("type", j("todo")).with("status", card.payload["status"] ?: j("open")).with("due", card.payload["due"] ?: JsonNull).with("completedAt", card.payload["completedAt"] ?: JsonNull)
                write(newCard(null, rescueTarget, card.createdAt, f))
            }
        }
        val deletedSet = toDelete.toSet()
        store.deleteChanges(store.listChanges().filter { it.cardId in deletedSet || (it.after.vault_id in encrypted && !VaultCrypto.isEncrypted(it.after.payload)) }.mapNotNull { it.n })
        onChange?.invoke()
        after.any { it !in before }
    }

    private fun writableFallbackVaultId(vaults: List<Vault>): String? {
        fun canWrite(v: Vault) = !v.isWithheld && v.role != "viewer" && (!v.isEncrypted || keyring.hasKey(v.id))
        val byId = vaults.associateBy { it.id }
        val def = runCatching { defaultVaultId() }.getOrNull()?.let(byId::get)
        if (def != null && canWrite(def)) return def.id
        return vaults.firstOrNull { !it.isEncrypted && canWrite(it) }?.id ?: vaults.firstOrNull(::canWrite)?.id
    }

    suspend fun putVaults(vaults: List<Vault>) = locked {
        val known = store.listVaults().associateBy { it.id }
        store.putVaults(vaults)
        keyring.setVaults(store.listVaults())
        if (vaults.any { !it.isWithheld && known[it.id]?.isWithheld == true }) store.setMeta("cursor", "0")
        onChange?.invoke()
    }

    suspend fun sharedCards() = locked { meta("shared", ListSerializer(SharedCard.serializer())) ?: emptyList() }
    suspend fun vaultShares() = locked { meta("vaultShares", ListSerializer(VaultShare.serializer())) ?: emptyList() }
    suspend fun putCommentCounts(counts: List<CommentCount>) = locked {
        if ((meta("commentCounts", ListSerializer(CommentCount.serializer())) ?: emptyList()) != counts) {
            setMeta("commentCounts", ListSerializer(CommentCount.serializer()), counts)
            onChange?.invoke()
        }
    }
    suspend fun commentCounts(): Map<String, Int> = locked { (meta("commentCounts", ListSerializer(CommentCount.serializer())) ?: emptyList()).associate { it.card_id to it.open } }

    suspend fun dropCards(ids: List<String>) = locked {
        store.deleteCards(ids)
        mirrorRemove(ids)
        val lost = ids.toSet()
        store.deleteChanges(store.listChanges().filter { it.cardId in lost }.mapNotNull { it.n })
        onChange?.invoke()
    }

    /** A pull that only echoes this device's own pushes changes nothing to show, so it says nothing. */
    suspend fun applyRemote(records: List<CardRecord>) = locked {
        if (store.applyRemote(records) > 0) {
            recordMirror = null
            onChange?.invoke()
        }
    }
    suspend fun forceRemote(record: CardRecord, ifUpdatedAt: Long? = null): Boolean = locked {
        store.forceRemote(record, ifUpdatedAt).also { if (it) { mirrorPut(listOf(record)); onChange?.invoke() } }
    }
    suspend fun markSynced(id: String, updatedAt: Long, seq: Long) = locked {
        store.markSynced(id, updatedAt, seq)
        recordMirror?.get(id)?.let { recordMirror?.put(id, it.copy(seq = seq)) }
    }
    suspend fun cursor() = locked { store.getMeta("cursor")?.toLongOrNull() ?: 0L }
    suspend fun setCursor(seq: Long) = locked { store.setMeta("cursor", seq.toString()) }

    suspend fun saveConflictCopy(loserRecord: CardRecord, winnerRecord: CardRecord) = locked {
        val loser = decode(loserRecord)
        val winner = decode(winnerRecord)
        if (loser.sealed || loser.deleted || loser.type == CardType.tag || loser.isBlank) return@locked
        if (loser.title == winner.title && loser.content == winner.content) return@locked
        val vaultList = store.listVaults()
        val vaults = vaultList.associateBy { it.id }
        val targetVault = vaults[loser.vaultId]?.takeIf { !it.isWithheld && it.role != "viewer" && (!it.isEncrypted || keyring.hasKey(it.id)) }?.id
            ?: if (keyring.isEncrypted(loser.vaultId)) return@locked else writableFallbackVaultId(vaultList) ?: return@locked
        var f = jobj("type" to j("note"), "title" to j("${loser.displayTitle} (conflict copy)"), "content" to loser.content, "tags" to jstrings(loser.tags), "createdAt" to j(loser.createdAt))
        if (loser.type == CardType.todo) f = f.with("type", j("todo")).with("status", loser.payload["status"] ?: j("open")).with("due", loser.payload["due"] ?: JsonNull).with("completedAt", loser.payload["completedAt"] ?: JsonNull)
        write(newCard(null, targetVault, loser.createdAt, f))
    }

    suspend fun metaString(key: String) = locked { store.getMeta(key) }
    suspend fun setMetaString(key: String, value: String?) = locked { store.setMeta(key, value) }

    suspend fun deviceId(): String = locked { store.getMeta("deviceId") ?: newId().also { store.setMeta("deviceId", it) } }

    suspend fun clear() = locked { store.clear(); recordMirror = null; parsed.clear(); keyring.forgetAll(); keyring.setVaults(emptyList()); onChange?.invoke() }

    suspend fun importBackup(cards: List<Card>): Triple<Int, Int, Int> = locked {
        val known = store.listVaults().map { it.id }.toSet()
        // This account's own vault, not merely the oldest here, which may be someone else's shared one.
        val target = runCatching { defaultVaultId() }.getOrNull()
        var added = 0; var updated = 0; var skipped = 0
        val pending = LinkedHashMap<String, Pair<Card, CardRecord>>()
        for (c0 in cards) {
            var c = if (c0.vaultId !in known && target != null) c0.copy(vaultId = target) else c0
            if (keyring.isEncrypted(c.vaultId) && !keyring.hasKey(c.vaultId)) { skipped++; continue }
            val current = pending[c.id]?.first ?: read(c.id)
            if (current != null) {
                if (current.updatedAt >= c.updatedAt) { skipped++; continue }
                c = c.copy(seq = current.seq); updated++
            } else added++
            val rec = encode(c)
            pending[c.id] = c to rec
            parsed.remove(c.id)
        }
        if (pending.isNotEmpty()) {
            val batch = pending.values.map { it.second }
            store.putCards(batch)
            mirrorPut(batch)
        }
        onChange?.invoke()
        Triple(added, updated, skipped)
    }

    @Suppress("unused") private val keepSerializers = MapSerializer(String.serializer(), String.serializer())
}

/** How many cards to read before `allCards` reads them on every core at once, and on how many. */
private const val PARALLEL_FROM = 500
private val CORES = Runtime.getRuntime().availableProcessors().coerceIn(1, 8)

/** Where `keepTagIds` keeps the tags' IDs. */
private const val TAG_IDS = "tagIds"
