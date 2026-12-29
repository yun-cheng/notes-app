package dev.notesapp.core

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.serialization.KSerializer
import kotlinx.serialization.Serializable
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import java.util.UUID
import kotlin.coroutines.CoroutineContext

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
    private var cursorResetGen = 0L

    @Serializable
    data class PendingConflict(val loser: CardRecord, val winner: CardRecord)

    private val pendingConflictsSer = ListSerializer(PendingConflict.serializer())

    private fun resetCursorLocked() {
        cursorResetGen++
        store.setMeta(CURSOR_KEY, "0")
    }

    fun setMainVault(id: String?) { mainVaultId = id }
    fun action() = UUID.randomUUID().toString()

    fun decode(r: CardRecord): Card {
        keyring.decode(r.payload, r.id, r.vault_id)?.let { return Card(r.id, r.vault_id, r.updated_at, r.deleted, r.seq, modernPayload(it)) }
        val fields = mutableMapOf<String, JsonElement>(
            "type" to j("note"),
            "title" to j(""),
            "tags" to jarr(emptyList()),
            "content" to Doc.empty,
        )
        if (r.silent == true) fields["silent"] = j(true)
        r.expires_at?.let { fields["expiresAt"] = j(it) }
        return Card(r.id, r.vault_id, r.updated_at, r.deleted, r.seq, JsonObject(fields), sealed = true)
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
        val tags = store.getMeta(TAG_IDS)?.split(',')?.filter { it.isNotEmpty() }.orEmpty()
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
            val c = cards[i] ?: continue
            if (!c.sealed && !VaultCrypto.isEncrypted(r.payload)) next[r.id] = r.payload to c.payload
        }
        parsed = next
        cards.requireNoNulls().toList()
    }
    suspend fun card(id: String) = locked { read(id) }
    suspend fun isKept(id: String): Boolean = locked { read(id)?.deleted == false }
    private fun read(id: String) = (recordMirror?.get(id) ?: store.getCard(id))?.let(::decode)
    suspend fun vaults() = locked { store.listVaults() }

    private fun encode(c: Card): CardRecord {
        check(!c.sealed) { "A locked card can't be saved" }
        return CardRecord(
            id = c.id,
            vault_id = c.vaultId,
            updated_at = c.updatedAt,
            deleted = c.deleted,
            seq = c.seq,
            payload = keyring.encode(c.payload, c.id, c.vaultId),
            expires_at = c.expiresAt,
            silent = if (c.silent) true else null,
        )
    }

    // The change log

    private fun write(card: Card, group: String? = null, typed: Boolean = false, auto: Boolean = false, before: Card? = null, notify: Boolean = true): Card {
        val record = encode(card)
        val prior = if (group == null) null else (recordMirror?.get(card.id) ?: store.getCard(card.id))
        store.putCards(listOf(record))
        mirrorPut(listOf(record))
        if (!card.sealed && !VaultCrypto.isEncrypted(record.payload)) parsed[card.id] = record.payload to card.payload
        if (group != null) runCatching { log(group, typed, auto, prior, before ?: prior?.let(::decode), card, record) }
        if (notify) onChange?.invoke()
        return card
    }

    private fun log(group: String, typedIn: Boolean, auto: Boolean, prior: CardRecord?, before: Card?, card: Card, record: CardRecord) {
        val made = prior == null || before == null || before.isBlank
        if (made && card.isBlank) return
        val fields = if (made) emptyList() else Changes.changed(before, card)
        if (!made && fields.isEmpty()) return
        val typed = typedIn && (made || Changes.isTextChange(fields))
        val at = card.updatedAt
        if (typed && !made) {
            val last = store.lastChange()
            if (last != null && last.joins == true && last.undoneAt == null && last.cardId == card.id && last.after.updated_at == prior.updated_at &&
                last.after.vault_id == record.vault_id && at - last.until <= 5 * 60_000 && at - last.at <= 30 * 60_000
            ) {
                store.putChange(last.copy(fields = if (last.before != null) (last.fields + fields).distinct().sorted() else last.fields, after = record, until = at))
                return
            }
        }
        var entry = ChangeEntry(
            at = at, until = at, group = group, cardId = card.id, before = if (made) null else prior, after = record, fields = fields,
            joins = if (typed) true else null, auto = if (auto) true else null,
        )
        if (!made && prior.vault_id != record.vault_id) {
            // Stored the way its new vault stores cards, so a move into an encrypted vault leaves nothing readable.
            entry = entry.copy(beforeVault = prior.vault_id, before = runCatching { encode(before.copy(vaultId = record.vault_id)) }.getOrNull())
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
        return vaults.minByOrNull { it.created_at }?.id ?: error("No space yet. Sync first.")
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
        group: String? = null, undoable: Boolean = true,
    ): Card =
        if (todo) createTodo(id, title, due, dueTime, start, repeat, content, pages, tags, vaultId, done, waiting, createdAt, extra, group, undoable = undoable)
        else createNote(id, title, content, pages, null, tags, vaultId, createdAt, extra, group, undoable = undoable)

    suspend fun createNote(
        id: String? = null, title: String = "", content: JsonElement = Doc.empty, pages: List<JsonElement> = emptyList(), stack: List<String>? = null,
        tags: List<String> = emptyList(), vaultId: String? = null, createdAt: Long? = null, extra: JsonObject = JsonObject(emptyMap()), group: String? = null,
        auto: Boolean = false, undoable: Boolean = true,
    ): Card = locked {
        var f = jobj("type" to j("note"), "title" to j(title), "content" to content, "tags" to jstrings(tags))
        if (pages.isNotEmpty()) f = f.with("pages", jarr(pages))
        stack?.let { f = f.with("stack", jstrings(it)) }
        write(newCard(id, vaultId, createdAt, JsonObject(f + extra)), if (undoable) (group ?: action()) else null, auto = auto)
    }

    suspend fun createTodo(
        id: String? = null, title: String, due: String? = null, dueTime: String? = null, start: String? = null, repeat: Repeat? = null,
        content: JsonElement = Doc.empty, pages: List<JsonElement> = emptyList(), tags: List<String> = emptyList(), vaultId: String? = null,
        done: Boolean = false, waiting: Boolean = false, createdAt: Long? = null, extra: JsonObject = JsonObject(emptyMap()), group: String? = null,
        auto: Boolean = false, undoable: Boolean = true, notify: Boolean = true,
    ): Card = locked {
        var f = jobj(
            "type" to j("todo"), "title" to j(title), "content" to content, "tags" to jstrings(tags),
            "status" to j(if (done) "done" else "open"), "due" to j(due), "completedAt" to JsonNull,
        )
        if (pages.isNotEmpty()) f = f.with("pages", jarr(pages))
        if (due != null && dueTime != null) f = f.with("dueTime", j(dueTime))
        if (start != null) f = f.with("start", j(start))
        if (due != null && repeat != null) f = f.with("repeat", repeat.json)
        if (waiting && !done) f = f.with("waiting", j(true))
        var c = newCard(id, vaultId, createdAt, JsonObject(f + extra))
        if (done) c = c.with("completedAt", j(c.updatedAt))
        write(c, if (undoable) (group ?: action()) else null, auto = auto, notify = notify)
    }

    suspend fun createTag(
        id: String? = null, title: String, vaultId: String? = null, members: List<String>? = null, choosesOne: Boolean = false,
        ordered: Boolean = false, group: String? = null, auto: Boolean = false, undoable: Boolean = true, notify: Boolean = true,
    ): Card = locked {
        var f = jobj("type" to j("tag"), "title" to j(title), "pinned" to j(false))
        if (members != null) f = f.with("members", jstrings(members)).with("choice", j(if (choosesOne) "one" else "many")).with("ordered", j(ordered))
        else if (vaultId != null) f = f.with("scope", j("vault"))
        write(newCard(id, vaultId, null, f), if (undoable) (group ?: action()) else null, auto = auto, notify = notify)
    }

    private fun nextUpdatedAt(prev: Long): Long = maxOf(now(), prev + 1)

    /** Applies `change` to the card and saves it, unless nothing changed. `typed` joins typing into one change. */
    suspend fun update(
        id: String, group: String? = null, typed: Boolean = false, auto: Boolean = false,
        undoable: Boolean = true, notify: Boolean = true, change: (Card) -> Card,
    ): Card? = locked {
        val card = read(id)?.takeIf { !it.sealed } ?: return@locked null
        val next = change(card)
        if (next == card) return@locked card
        write(next.copy(updatedAt = nextUpdatedAt(card.updatedAt)), if (undoable) (group ?: action()) else null, typed && group == null, auto, card, notify)
    }

    suspend fun setDone(id: String, done: Boolean, today: String = DateKey.today(), group: String? = null): String? {
        val at = now()
        val updated = update(id, group) { if (done) it.complete(today, at) else it.reopen() }
        return if (done && updated?.repeat != null) updated.due else null
    }

    suspend fun retype(id: String, to: CardType, group: String? = null) = update(id, group) { it.retype(to) }
    suspend fun setDeleted(id: String, deleted: Boolean, group: String? = null, undoable: Boolean = true) =
        update(id, group = group, undoable = undoable) { it.copy(deleted = deleted) }

    /** Removes all local Undo/History change rows referencing `cardIds` (used when scrubbing view-once or expired entries). */
    suspend fun purgeChanges(cardIds: Set<String>) = locked {
        if (cardIds.isEmpty()) return@locked
        val doomed = store.listChanges().filter { it.cardId in cardIds }.mapNotNull { it.n }
        if (doomed.isNotEmpty()) store.deleteChanges(doomed)
    }
    suspend fun move(id: String, vaultId: String, group: String? = null) = update(id, group) { it.copy(vaultId = vaultId) }

    suspend fun setTagScope(id: String, vaultId: String?, group: String? = null) {
        val home = locked { defaultVaultId() }
        update(id, group) { c ->
            when {
                c.type != CardType.tag -> c
                vaultId != null -> c.copy(vaultId = vaultId).with("scope", j("vault"))
                else -> c.copy(vaultId = home).with("scope", null)
            }
        }
    }

    private fun decodeWithKey(r: CardRecord, key: ByteArray?): Card {
        if (key != null && VaultCrypto.isEncrypted(r.payload)) {
            val plain = VaultCrypto.decryptPayload(key, r.payload, r.id, r.vault_id)?.let { parseJson(it).obj }
                ?: throw Keyring.Locked()
            return Card(r.id, r.vault_id, r.updated_at, r.deleted, r.seq, modernPayload(plain))
        }
        return decode(r)
    }

    /** Decodes every synced card in a vault into plaintext payloads for crash-safe E2EE decryption upload. */
    suspend fun decryptedVaultPayloads(vaultId: String, key: ByteArray? = null): List<DecryptedCardPayload> = locked {
        val t = now()
        val effectiveKey = key ?: keyring.key(vaultId)
        val out = mutableListOf<DecryptedCardPayload>()
        for (r in store.listCards()) {
            if (r.vault_id != vaultId || r.seq <= 0) continue
            val card = decodeWithKey(r, effectiveKey)
            if (card.sealed) {
                if (VaultCrypto.isEncrypted(r.payload)) throw Keyring.Locked()
                continue
            }
            out.add(DecryptedCardPayload(card.id, card.payload.toString(), maxOf(card.updatedAt, t), card.seq))
        }
        out
    }

    /** Stores every readable card in a vault again, after its key was unlocked or its encryption changed. */
    suspend fun recodeVault(vaultId: String, key: ByteArray? = null) = locked {
        val effectiveKey = key ?: keyring.key(vaultId)
        val records = mutableListOf<CardRecord>()
        for (r in store.listCards()) {
            if (r.vault_id != vaultId) continue
            val card = decodeWithKey(r, effectiveKey)
            if (card.sealed) {
                if (VaultCrypto.isEncrypted(r.payload) && !keyring.isEncrypted(vaultId)) throw Keyring.Locked()
                continue
            }
            records.add(encode(card))
        }
        if (records.isNotEmpty()) {
            store.putCards(records)
            mirrorPut(records)
            for (r in records) {
                if (VaultCrypto.isEncrypted(r.payload)) parsed.remove(r.id)
            }
            onChange?.invoke()
        }
        store.deleteChanges(store.listChanges().filter { it.after.vault_id == vaultId || it.beforeVault == vaultId }.mapNotNull { it.n })
    }

    /** Rewrites a card from what it holds now, not logged. */
    suspend fun rewrite(id: String, change: (Card) -> Card) = locked {
        val c = read(id)?.takeIf { !it.sealed } ?: return@locked
        val next = change(c)
        if (next != c) write(next.copy(updatedAt = nextUpdatedAt(c.updatedAt)))
    }

    private fun decodeChange(e: ChangeEntry): Change {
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
            val canApply = if (undo) Changes.canUndo(change, current) else Changes.canRedo(change, current)
            if (!canApply) continue
            val at = nextUpdatedAt(current.updatedAt)
            if (runCatching { write(Changes.revert(current, change, undo).copy(updatedAt = at)) }.isFailure) continue
            stamp = stamp ?: at
            store.putChange(if (undo) entry.copy(undoneAt = stamp) else entry.copy(undoneAt = null, redoneAt = stamp))
            done.add(n)
        }
        done
    }

    suspend fun undo(locked: Set<String> = emptySet()): Int {
        val rows = changes()
        val current = rows.associate { it.first.cardId to it.second }
        return revert(Changes.nextUndo(rows.map { it.first }) {
            val v = current[it.cardId]?.vaultId ?: it.after.vaultId
            v !in locked && it.before?.vaultId !in locked && Changes.canUndo(it, current[it.cardId])
        }.map { it.n }, true).size
    }

    suspend fun redo(locked: Set<String> = emptySet()): Int {
        val rows = changes()
        val current = rows.associate { it.first.cardId to it.second }
        return revert(Changes.nextRedo(rows.map { it.first }) {
            val v = current[it.cardId]?.vaultId ?: it.after.vaultId
            v !in locked && it.before?.vaultId !in locked && Changes.canRedo(it, current[it.cardId])
        }.map { it.n }, false).size
    }

    suspend fun takeBack(change: Change): Boolean = locked {
        val current = read(change.cardId)?.takeIf { !it.sealed } ?: return@locked false
        if (!Changes.canUndo(change, current)) return@locked false
        write(Changes.revert(current, change, true).copy(updatedAt = nextUpdatedAt(current.updatedAt)), action(), before = current)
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
            if (r.seq == 0L && !VaultCrypto.isEncrypted(r.payload) && decode(r).isBlank) continue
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

    private val pendingOpsSer = ListSerializer(PendingVaultOp.serializer())
    private val chatFoldersSer = ListSerializer(ChatFolder.serializer())
    private val sharedCardsSer = ListSerializer(SharedCard.serializer())
    private val vaultSharesSer = ListSerializer(VaultShare.serializer())
    private val commentCountsSer = ListSerializer(CommentCount.serializer())
    private fun readPendingOps(): List<PendingVaultOp> = meta(VaultOps.PENDING_KEY, pendingOpsSer).orEmpty()
    private fun writePendingOps(ops: List<PendingVaultOp>) = setMeta(VaultOps.PENDING_KEY, pendingOpsSer, ops)
    private fun enqueueVaultOp(op: PendingVaultOp) = writePendingOps(VaultOps.enqueue(readPendingOps(), op))

    /** Pending offline vault creates/updates queued for `SyncEngine` to replay before pushing cards. */
    suspend fun pendingVaultOps(): List<PendingVaultOp> = locked { readPendingOps() }

    /** Creates a vault locally right away and queues it for sync. */
    suspend fun createVaultLocal(ownerId: String, asked: VaultChanges): Vault = locked {
        val changes = asked.copy(name = VaultOps.spaceName(asked.name))
        val id = changes.id ?: newId()
        val defaultAi = store.getMeta(VaultOps.DEFAULT_AI_KEY) ?: "write"
        val vault = VaultOps.newLocalVault(id, ownerId, changes, now(), defaultAi)
        store.putVaults(listOf(vault))
        keyring.setVaults(store.listVaults())
        enqueueVaultOp(PendingVaultOp("create", id, changes))
        onChange?.invoke()
        vault
    }

    /** Updates a vault locally right away and queues the patch for sync. */
    suspend fun updateVaultLocal(id: String, changes: VaultChanges): Vault = locked {
        val current = store.listVaults().firstOrNull { it.id == id } ?: throw ApiError.Status(404)
        val defaultAi = store.getMeta(VaultOps.DEFAULT_AI_KEY) ?: "write"
        val updated = VaultOps.apply(changes, current, defaultAi)
        store.putVaults(listOf(updated))
        keyring.setVaults(store.listVaults())
        enqueueVaultOp(PendingVaultOp("update", id, changes))
        onChange?.invoke()
        updated
    }

    /**
     * Copies only a timed AI session (`ai_temp_access`, `ai_access_until`) from the server's answer onto the stored
     * vault, keeping its other fields and any edits still waiting to sync. The vault as stored now, or null if gone.
     */
    suspend fun setAiSessionLocal(server: Vault): Vault? = locked {
        val current = store.listVaults().firstOrNull { it.id == server.id } ?: return@locked null
        val merged = current.copy(ai_temp_access = server.ai_temp_access, ai_access_until = server.ai_access_until)
        store.putVaults(listOf(merged))
        merged
    }

    /** Updates default AI access locally and queues it for sync. */
    suspend fun setAiDefaultLocal(ownerId: String, access: String): List<Vault> = locked {
        val changed = store.listVaults()
            .filter { it.owner_id == ownerId && !it.isPrivate && !it.isEncrypted && it.ai_access_override == null && it.ai_access != access }
            .map { it.copy(ai_access = access) }
        if (changed.isNotEmpty()) store.putVaults(changed)
        store.setMeta(VaultOps.DEFAULT_AI_KEY, access)
        enqueueVaultOp(PendingVaultOp("ai_default", ai_access = access))
        onChange?.invoke()
        store.listVaults()
    }

    suspend fun chatFolders(): List<ChatFolder> = locked {
        meta(VaultOps.CHAT_FOLDERS_KEY, chatFoldersSer).orEmpty()
    }

    suspend fun setChatFoldersLocal(folders: List<ChatFolder>): List<ChatFolder> = locked {
        setMeta(VaultOps.CHAT_FOLDERS_KEY, chatFoldersSer, folders)
        enqueueVaultOp(PendingVaultOp("folders", folders = folders))
        onChange?.invoke()
        folders
    }

    suspend fun putChatFolders(folders: List<ChatFolder>) = locked {
        if (readPendingOps().any { it.op == "folders" }) return@locked
        if (meta(VaultOps.CHAT_FOLDERS_KEY, chatFoldersSer).orEmpty() != folders) {
            setMeta(VaultOps.CHAT_FOLDERS_KEY, chatFoldersSer, folders)
            onChange?.invoke()
        }
    }

    /** Removes a flushed vault op, preserving any newer edits merged while it was in flight and atomically overlaying `saved` or `allVaults`. */
    suspend fun finishVaultOp(sent: PendingVaultOp, saved: Vault? = null, allVaults: List<Vault>? = null) = locked {
        val ops = readPendingOps()
        val next = mutableListOf<PendingVaultOp>()
        for (item in ops) {
            when {
                sent.op == "ai_default" && item.op == "ai_default" -> {
                    if (item.ai_access != sent.ai_access) next.add(item)
                }
                sent.op == "folders" && item.op == "folders" -> {
                    if (item.folders != sent.folders) next.add(item)
                }
                (sent.op == "create" || sent.op == "update") && item.op == sent.op && item.id == sent.id -> {
                    val c = item.changes
                    val s = sent.changes
                    if (c != null && s != null && c != s) {
                        val rem = VaultChanges(
                            name = if (c.name != s.name) c.name else null,
                            pin = if (c.pin != s.pin) c.pin else null,
                            clearPin = c.clearPin && !s.clearPin,
                            hidden = if (c.hidden != s.hidden) c.hidden else null,
                            locked_display = if (c.locked_display != s.locked_display) c.locked_display else null,
                            clearLockedDisplay = c.clearLockedDisplay && !s.clearLockedDisplay,
                            ai_access = if (c.ai_access != s.ai_access) c.ai_access else null,
                            cloud_translate = if (c.cloud_translate != s.cloud_translate) c.cloud_translate else null,
                            photo_ocr = if (c.photo_ocr != s.photo_ocr) c.photo_ocr else null,
                            encryption = if (c.encryption != s.encryption) c.encryption else null,
                            clearEncryption = c.clearEncryption && !s.clearEncryption,
                            members_need_pin = if (c.members_need_pin != s.members_need_pin) c.members_need_pin else null,
                            notify = if (c.notify != s.notify) c.notify else null,
                            clearNotify = c.clearNotify && !s.clearNotify,
                            chat = if (c.chat != s.chat) c.chat else null,
                            clearChat = c.clearChat && !s.clearChat,
                            pinned_at = if (c.pinned_at != s.pinned_at) c.pinned_at else null,
                            clearPinnedAt = c.clearPinnedAt && !s.clearPinnedAt,
                            archived_at = if (c.archived_at != s.archived_at) c.archived_at else null,
                            clearArchivedAt = c.clearArchivedAt && !s.clearArchivedAt,
                        )
                        if (rem != VaultChanges()) next.add(PendingVaultOp("update", item.id, rem))
                    }
                }
                else -> next.add(item)
            }
        }
        writePendingOps(next)
        if (saved != null) {
            val existing = store.listVaults()
            val known = existing.associateBy { it.id }
            val defaultAi = store.getMeta(VaultOps.DEFAULT_AI_KEY) ?: "write"
            val relevantOps = next.filter { it.op == "ai_default" || it.id == saved.id }
            val overlaid = VaultOps.overlay(listOf(saved), existing, relevantOps, defaultAi)
            store.putVaults(overlaid)
            keyring.setVaults(store.listVaults())
            if (overlaid.any { !it.isWithheld && known[it.id]?.isWithheld != false }) resetCursorLocked()
            onChange?.invoke()
        } else if (allVaults != null) {
            // Apply atomically under Repository.lock with remaining pending ops overlaid so concurrent local edits
            // (such as encrypting a vault) are never overwritten by a stale pre-encryption server snapshot.
            val existing = store.listVaults()
            val known = existing.associateBy { it.id }
            val defaultAi = store.getMeta(VaultOps.DEFAULT_AI_KEY) ?: "write"
            val overlaid = VaultOps.overlay(allVaults, existing, next, defaultAi)
            store.putVaults(overlaid)
            keyring.setVaults(store.listVaults())
            if (overlaid.any { !it.isWithheld && known[it.id]?.isWithheld != false }) resetCursorLocked()
            onChange?.invoke()
        }
    }

    /** Drops any queued offline create/update ops for a space that was just deleted on the server. */
    suspend fun dropPendingVaultOps(id: String) = locked {
        val ops = readPendingOps()
        val kept = ops.filterNot { (it.op == "create" || it.op == "update") && it.id == id }
        if (kept.size != ops.size) writePendingOps(kept)
    }

    /** The cards changed here that the server doesn't have yet, which their bubbles mark with a clock. */
    suspend fun unsyncedIds(): Set<String> = locked { store.listDirty().map { it.id }.toSet() }

    /** Account-wide default notification mode for shared spaces. */
    suspend fun notifyDefault(): String = locked { store.getMeta(NOTIFY_DEFAULT_KEY) ?: "all" }

    suspend fun putNotifyDefault(mode: String) = locked {
        if ((store.getMeta(NOTIFY_DEFAULT_KEY) ?: "all") != mode) {
            store.setMeta(NOTIFY_DEFAULT_KEY, mode)
            onChange?.invoke()
        }
    }

    private fun <T> meta(key: String, ser: KSerializer<T>): T? =
        store.getMeta(key)?.let { runCatching { json.decodeFromString(ser, it) }.getOrNull() }
    private fun <T> setMeta(key: String, ser: KSerializer<T>, value: T?) =
        store.setMeta(key, value?.let { json.encodeToString(ser, it) })

    suspend fun applyAccess(vaults: List<Vault>, shared: List<SharedCard>, vaultShares: List<VaultShare> = emptyList()): Boolean = locked {
        if (meta(VAULT_SHARES_KEY, vaultSharesSer).orEmpty() != vaultShares) setMeta(VAULT_SHARES_KEY, vaultSharesSer, vaultShares)
        val known = store.listVaults()
        val knownShared = meta(SHARED_KEY, sharedCardsSer).orEmpty()
        val pendingOps = readPendingOps()
        val defaultAi = store.getMeta(VaultOps.DEFAULT_AI_KEY) ?: "write"
        val effectiveVaults = VaultOps.overlay(vaults, known, pendingOps, defaultAi)
        val vaultIds = effectiveVaults.filterNot { it.isWithheld }.map { it.id }.toSet()
        val sharedIds = shared.map { it.card_id }.toSet()
        val outOfReach = { r: CardRecord -> r.vault_id !in vaultIds && r.id !in sharedIds }
        if (known.toSet() == effectiveVaults.toSet() && knownShared.toSet() == shared.toSet()) {
            val stray = store.listDirty().filter(outOfReach).map { it.id }
            if (stray.isNotEmpty()) {
                store.deleteCards(stray)
                mirrorRemove(stray)
                onChange?.invoke()
            }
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
            prev != null && !prev.isWithheld && !prev.isEncrypted && !prev.isPrivate && !prev.hidden
        }
        val rescued = dirtyLost.map(::decode).filter {
            !it.sealed && !it.deleted && it.type != CardType.tag && !it.isBlank && !it.viewOnce && it.expiresAt == null
        }
        store.replaceVaults(effectiveVaults)
        setMeta(SHARED_KEY, sharedCardsSer, shared)
        keyring.setVaults(effectiveVaults)
        val rescueTarget = if (rescued.isNotEmpty()) writableFallbackVaultId(effectiveVaults) else null
        val rescuedIds = if (rescueTarget != null) emptySet() else rescued.map { it.id }.toSet()
        val toDelete = if (rescuedIds.isEmpty()) gone else gone.filter { it !in rescuedIds }
        if (toDelete.isNotEmpty()) {
            store.deleteCards(toDelete)
            mirrorRemove(toDelete)
        }
        if (rescueTarget != null) {
            for (card in rescued) saveCopy(card, rescueTarget, ConflictCopy.RESCUED)
        }
        val deletedSet = toDelete.toSet()
        val staleChanges = store.listChanges().filter {
            it.cardId in deletedSet || (it.after.vault_id in encrypted && !VaultCrypto.isEncrypted(it.after.payload))
        }
        store.deleteChanges(staleChanges.mapNotNull { it.n })
        onChange?.invoke()
        after.any { it !in before }
    }

    private fun writableFallbackVaultId(vaults: List<Vault>): String? {
        fun canWrite(v: Vault) = !v.isWithheld && !v.isFeedSpace && v.canPost && (!v.isEncrypted || keyring.hasKey(v.id))
        val byId = vaults.associateBy { it.id }
        val def = runCatching { defaultVaultId() }.getOrNull()?.let(byId::get)
        if (def != null && canWrite(def)) return def.id
        return vaults.firstOrNull { !it.isEncrypted && canWrite(it) }?.id ?: vaults.firstOrNull(::canWrite)?.id
    }

    suspend fun putVaults(vaults: List<Vault>) = locked {
        val known = store.listVaults().associateBy { it.id }
        store.putVaults(vaults)
        keyring.setVaults(store.listVaults())
        if (vaults.any { !it.isWithheld && known[it.id]?.isWithheld != false }) resetCursorLocked()
        onChange?.invoke()
    }

    suspend fun sharedCards() = locked { meta(SHARED_KEY, sharedCardsSer).orEmpty() }
    suspend fun vaultShares() = locked { meta(VAULT_SHARES_KEY, vaultSharesSer).orEmpty() }
    suspend fun putCommentCounts(counts: List<CommentCount>) = locked {
        if (meta(COMMENT_COUNTS_KEY, commentCountsSer).orEmpty() != counts) {
            setMeta(COMMENT_COUNTS_KEY, commentCountsSer, counts)
            onChange?.invoke()
        }
    }
    suspend fun commentCounts(): Map<String, Int> = locked {
        meta(COMMENT_COUNTS_KEY, commentCountsSer).orEmpty().associate { it.card_id to it.open }
    }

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
        store.forceRemote(record, ifUpdatedAt).also {
            if (it) {
                mirrorPut(listOf(record))
                onChange?.invoke()
            }
        }
    }
    suspend fun markSynced(id: String, updatedAt: Long, seq: Long) = locked {
        store.markSynced(id, updatedAt, seq)
        recordMirror?.get(id)?.let { recordMirror?.put(id, it.copy(seq = seq)) }
    }
    suspend fun cursor() = locked { store.getMeta(CURSOR_KEY)?.toLongOrNull() ?: 0L }
    suspend fun cursorWithGen(): Pair<Long, Long> = locked { (store.getMeta(CURSOR_KEY)?.toLongOrNull() ?: 0L) to cursorResetGen }
    suspend fun setCursor(seq: Long) = locked {
        if (seq == 0L) cursorResetGen++
        store.setMeta(CURSOR_KEY, seq.toString())
    }
    /** Advances the pull cursor only if nothing reset it to 0 while the pull page was in flight. */
    suspend fun advanceCursor(expectedGen: Long, seq: Long): Boolean = locked {
        if (cursorResetGen != expectedGen) return@locked false
        store.setMeta(CURSOR_KEY, seq.toString())
        true
    }

    suspend fun saveConflictCopy(loserRecord: CardRecord, winnerRecord: CardRecord, home: Boolean = false) = locked {
        // Atomically queue locked encrypted conflicts under Repository.lock so a concurrent vault lock
        // cannot lose the conflict between check and write.
        if (VaultCrypto.isEncrypted(loserRecord.payload) && !keyring.hasKey(loserRecord.vault_id)) {
            queueLockedConflictLocked(loserRecord, winnerRecord)
            return@locked
        }
        saveConflictCopyLocked(loserRecord, winnerRecord, home = home)
    }

    /** Queues a locked encrypted conflict so it can be materialized once the user unlocks its vault. */
    suspend fun queueLockedConflict(loserRecord: CardRecord, winnerRecord: CardRecord) = locked {
        queueLockedConflictLocked(loserRecord, winnerRecord)
    }

    private fun queueLockedConflictLocked(loserRecord: CardRecord, winnerRecord: CardRecord) {
        val existing = meta(PENDING_CONFLICTS_KEY, pendingConflictsSer).orEmpty()
        val deduped = existing.filterNot { it.loser.id == loserRecord.id && it.loser.updated_at == loserRecord.updated_at }
        setMeta(PENDING_CONFLICTS_KEY, pendingConflictsSer, (deduped + PendingConflict(loserRecord, winnerRecord)).takeLast(100))
    }

    /** Materializes any queued encrypted conflicts for `vaultId` after its key has been loaded into the keyring. */
    suspend fun drainPendingConflicts(vaultId: String): Int = locked {
        if (!keyring.hasKey(vaultId)) return@locked 0
        val existing = meta(PENDING_CONFLICTS_KEY, pendingConflictsSer).orEmpty()
        if (existing.isEmpty()) return@locked 0
        val remaining = mutableListOf<PendingConflict>()
        var created = 0
        for (item in existing) {
            if (item.loser.vault_id == vaultId) {
                if (saveConflictCopyLocked(item.loser, item.winner)) created++
            } else {
                remaining.add(item)
            }
        }
        if (remaining.size != existing.size) {
            setMeta(PENDING_CONFLICTS_KEY, pendingConflictsSer, remaining.ifEmpty { null })
        }
        created
    }

    private suspend fun saveConflictCopyLocked(loserRecord: CardRecord, winnerRecord: CardRecord, home: Boolean = false): Boolean {
        val loser = decode(loserRecord)
        val winner = decode(winnerRecord)
        if (loser.sealed || loser.deleted || loser.type == CardType.tag || loser.isBlank || loser.viewOnce || loser.expiresAt != null) return false
        val samePages = ConflictCopy.sameJson(jarr(loser.morePages), jarr(winner.morePages))
        if (loser.title == winner.title && ConflictCopy.sameJson(loser.content, winner.content) && samePages) return false
        val vaultList = store.listVaults()
        val vaults = vaultList.associateBy { it.id }
        val srcVault = vaults[loser.vaultId]
        val canUseSrc = !home && srcVault != null && !srcVault.isWithheld && !srcVault.isFeedSpace && srcVault.canPost && (!srcVault.isEncrypted || keyring.hasKey(srcVault.id))
        val targetVault = if (canUseSrc) {
            srcVault!!.id
        } else if (keyring.isEncrypted(loser.vaultId) || srcVault?.isEncrypted == true || srcVault?.isPrivate == true || srcVault?.hidden == true) {
            return false
        } else {
            writableFallbackVaultId(vaultList) ?: return false
        }
        saveCopy(loser, targetVault, ConflictCopy.CONFLICT)
        return true
    }

    private suspend fun saveCopy(card: Card, targetVault: String, kind: String) {
        val base = LinkedHashMap<String, JsonElement>(card.payload)
        for (drop in EPHEMERAL_COPY_KEYS) base.remove(drop)
        base["title"] = j(ConflictCopy.title(card, kind))
        if (base["type"] == null) base["type"] = j(card.type.name)
        if (base["content"] == null) base["content"] = card.content
        if (base["tags"] == null) base["tags"] = jstrings(card.tags)
        if (base["createdAt"] == null) base["createdAt"] = j(card.createdAt)
        write(newCard(null, targetVault, card.createdAt, JsonObject(base)))
    }

    suspend fun metaString(key: String) = locked { store.getMeta(key) }
    suspend fun setMetaString(key: String, value: String?) = locked { store.setMeta(key, value) }

    suspend fun deviceId(): String = locked { store.getMeta("deviceId") ?: newId().also { store.setMeta("deviceId", it) } }

    suspend fun clear() = locked {
        store.clear()
        recordMirror = null
        parsed.clear()
        keyring.forgetAll()
        keyring.setVaults(emptyList())
        onChange?.invoke()
    }

    suspend fun importBackup(cards: List<Card>, locked: Set<String> = emptySet()): Triple<Int, Int, Int> = locked {
        val vaultList = store.listVaults()
        val writable = vaultList.filter { !it.isWithheld && it.canPost }.map { it.id }.toSet()
        // This account's own writable vault, not merely the oldest here, which may be someone else's shared one.
        val target = writableFallbackVaultId(vaultList)
        var added = 0
        var updated = 0
        var skipped = 0
        val pending = LinkedHashMap<String, Pair<Card, CardRecord>>()
        for (c0 in cards) {
            val destVault = when {
                c0.vaultId in writable -> c0.vaultId
                target != null -> target
                else -> {
                    skipped++
                    continue
                }
            }
            var c = if (destVault != c0.vaultId) c0.copy(vaultId = destVault) else c0
            if (c.vaultId in locked || (keyring.isEncrypted(c.vaultId) && !keyring.hasKey(c.vaultId))) {
                skipped++
                continue
            }
            val current = pending[c.id]?.first ?: read(c.id)
            if (current != null) {
                // Never overwrite a read-only/viewer/withheld, locked, sealed, or unreadable encrypted card via ID collision.
                if (current.vaultId !in writable || current.sealed || current.vaultId in locked ||
                    (keyring.isEncrypted(current.vaultId) && !keyring.hasKey(current.vaultId)) ||
                    current.updatedAt >= c.updatedAt
                ) {
                    skipped++
                    continue
                }
                c = c.copy(seq = current.seq)
                updated++
            } else {
                added++
            }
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
}

/** How many cards to read before `allCards` reads them on every core at once, and on how many. */
private const val PARALLEL_FROM = 500
private val CORES = Runtime.getRuntime().availableProcessors().coerceIn(1, 8)

/** Where `keepTagIds` keeps the tags' IDs. */
private const val TAG_IDS = "tagIds"

/** Meta keys for the sync cursor and account-level state read back from the server. */
private const val CURSOR_KEY = "cursor"
private const val NOTIFY_DEFAULT_KEY = "notifyDefault"
private const val SHARED_KEY = "shared"
private const val VAULT_SHARES_KEY = "vaultShares"
private const val COMMENT_COUNTS_KEY = "commentCounts"
private const val PENDING_CONFLICTS_KEY = "pendingConflicts"
private val EPHEMERAL_COPY_KEYS = setOf("pinnedAt", "reactions", "viewOnce", "expiresAt", "liveLocation", "telegram", "stack", "replyTo", "batch", "position")
