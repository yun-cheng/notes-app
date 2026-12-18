package dev.notesapp.app

import android.content.ContentValues
import android.content.Context
import android.database.sqlite.SQLiteDatabase
import android.database.sqlite.SQLiteOpenHelper
import dev.notesapp.core.CardRecord
import dev.notesapp.core.CardStore
import dev.notesapp.core.ChangeEntry
import dev.notesapp.core.SavedTranslation
import dev.notesapp.core.Vault
import dev.notesapp.core.json
import java.util.concurrent.locks.ReentrantReadWriteLock

/**
 * Cards, vaults and sync state in SQLite, one database for each account, as the Swift app's `CardStore`: a local
 * write marks the card dirty until the server has it, and a remote change never overwrites a dirty card.
 */
class SqliteStore(context: Context, name: String) : CardStore {
    private val helper = object : SQLiteOpenHelper(context, name, null, 1) {
        override fun onCreate(db: SQLiteDatabase) {
            db.execSQL("CREATE TABLE cards (id TEXT PRIMARY KEY, vault_id TEXT NOT NULL, updated_at INTEGER NOT NULL, deleted INTEGER NOT NULL, seq INTEGER NOT NULL, payload TEXT NOT NULL, expires_at INTEGER, silent INTEGER)")
            db.execSQL("CREATE TABLE dirty (id TEXT PRIMARY KEY)")
            db.execSQL("CREATE TABLE vaults (id TEXT PRIMARY KEY, json TEXT NOT NULL)")
            db.execSQL("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)")
            db.execSQL("CREATE TABLE changes (n INTEGER PRIMARY KEY AUTOINCREMENT, json TEXT NOT NULL)")
            db.execSQL("CREATE TABLE translations (card_id TEXT PRIMARY KEY, json TEXT NOT NULL)")
        }

        override fun onUpgrade(db: SQLiteDatabase, oldVersion: Int, newVersion: Int) {}

        override fun onConfigure(db: SQLiteDatabase) { db.enableWriteAheadLogging() }

        // The newest cards found without reading them all (`recentCards`); made the first time a database opens.
        override fun onOpen(db: SQLiteDatabase) {
            db.execSQL("CREATE INDEX IF NOT EXISTS cards_by_change ON cards (updated_at)")
            db.execSQL("CREATE TABLE IF NOT EXISTS translations (card_id TEXT PRIMARY KEY, json TEXT NOT NULL)")
            runCatching { db.execSQL("ALTER TABLE cards ADD COLUMN expires_at INTEGER") }
            runCatching { db.execSQL("ALTER TABLE cards ADD COLUMN silent INTEGER") }
        }
    }
    private val lifecycleLock = ReentrantReadWriteLock()
    @Volatile private var closed = false

    private inline fun <T> withDb(fallback: T, block: (SQLiteDatabase) -> T): T {
        val readLock = lifecycleLock.readLock()
        readLock.lock()
        try {
            if (closed) return fallback
            return block(helper.writableDatabase)
        } finally {
            readLock.unlock()
        }
    }

    private inline fun <T> tx(fallback: T, block: SQLiteDatabase.() -> T): T = withDb(fallback) { d ->
        d.beginTransaction()
        try {
            val r = d.block()
            d.setTransactionSuccessful()
            r
        } finally {
            d.endTransaction()
        }
    }

    private fun query(sql: String, vararg args: String): List<List<Any?>> = withDb(emptyList()) { d ->
        d.rawQuery(sql, args).use { c ->
            val rows = mutableListOf<List<Any?>>()
            while (c.moveToNext()) rows.add((0 until c.columnCount).map { i ->
                when (c.getType(i)) {
                    android.database.Cursor.FIELD_TYPE_INTEGER -> c.getLong(i)
                    android.database.Cursor.FIELD_TYPE_NULL -> null
                    else -> c.getString(i)
                }
            })
            rows
        }
    }

    private val columns = "id, vault_id, updated_at, deleted, seq, payload, expires_at, silent"

    /** Reads cards straight from the cursor into `CardRecord` without intermediate row lists or type boxing. */
    private fun readCards(sql: String, vararg args: String): List<CardRecord> = withDb(emptyList()) { d ->
        d.rawQuery(sql, args).use { c ->
            val out = ArrayList<CardRecord>(c.count.coerceAtLeast(0))
            while (c.moveToNext()) {
                val expiresAt = if (c.columnCount > 6 && !c.isNull(6)) c.getLong(6) else null
                val silent = if (c.columnCount > 7 && !c.isNull(7)) c.getInt(7) != 0 else null
                out.add(CardRecord(c.getString(0), c.getString(1), c.getLong(2), c.getInt(3) != 0, c.getLong(4), c.getString(5), expiresAt, silent))
            }
            out
        }
    }

    private fun SQLiteDatabase.put(r: CardRecord) {
        insertWithOnConflict("cards", null, ContentValues().apply {
            put("id", r.id)
            put("vault_id", r.vault_id)
            put("updated_at", r.updated_at)
            put("deleted", if (r.deleted) 1 else 0)
            put("seq", r.seq)
            put("payload", r.payload)
            if (r.expires_at != null) put("expires_at", r.expires_at) else putNull("expires_at")
            if (r.silent != null) put("silent", if (r.silent == true) 1 else 0) else putNull("silent")
        }, SQLiteDatabase.CONFLICT_REPLACE)
    }

    override fun listCards() = readCards("SELECT $columns FROM cards")
    // The newest found by their rows first, so only theirs of thousands of payloads are read and sorted; the rest by ID
    // in <=500 chunks to stay well under SQLite's 999 bind-parameter limit on Android 10-11.
    override fun recentCards(n: Int, also: Collection<String>): List<CardRecord> {
        val out = LinkedHashMap<String, CardRecord>()
        for (r in readCards("SELECT $columns FROM cards WHERE rowid IN (SELECT rowid FROM cards WHERE deleted = 0 ORDER BY updated_at DESC LIMIT $n)")) {
            out[r.id] = r
        }
        val missing = also.filter { it !in out }
        for (chunk in missing.chunked(500)) {
            val placeholders = chunk.joinToString(",") { "?" }
            for (r in readCards("SELECT $columns FROM cards WHERE deleted = 0 AND id IN ($placeholders)", *chunk.toTypedArray())) {
                out[r.id] = r
            }
        }
        return out.values.toList()
    }
    override fun getCard(id: String) = readCards("SELECT $columns FROM cards WHERE id = ?", id).firstOrNull()

    override fun putCards(records: List<CardRecord>) = tx(Unit) {
        for (r in records) {
            put(r)
            execSQL("INSERT OR IGNORE INTO dirty (id) VALUES (?)", arrayOf(r.id))
        }
    }

    override fun listDirty() = readCards("SELECT c.id, c.vault_id, c.updated_at, c.deleted, c.seq, c.payload, c.expires_at, c.silent FROM cards c JOIN dirty d ON d.id = c.id")

    override fun applyRemote(records: List<CardRecord>): Int = tx(0) {
        if (records.isEmpty()) return@tx 0
        val dirty = HashSet<String>()
        rawQuery("SELECT id FROM dirty", emptyArray()).use { c -> while (c.moveToNext()) dirty.add(c.getString(0)) }
        val candidates = records.filter { it.id !in dirty }
        if (candidates.isEmpty()) return@tx 0
        val existingSeq = HashMap<String, Long>(candidates.size)
        for (chunk in candidates.map { it.id }.distinct().chunked(500)) {
            val placeholders = chunk.joinToString(",") { "?" }
            rawQuery("SELECT id, seq FROM cards WHERE id IN ($placeholders)", chunk.toTypedArray()).use { c ->
                while (c.moveToNext()) existingSeq[c.getString(0)] = c.getLong(1)
            }
        }
        var stored = 0
        for (r in candidates) {
            if (existingSeq[r.id] == r.seq) continue
            put(r)
            existingSeq[r.id] = r.seq
            stored++
        }
        stored
    }

    override fun forceRemote(record: CardRecord, ifUpdatedAt: Long?): Boolean = tx(false) {
        if (ifUpdatedAt != null && getCard(record.id)?.updated_at != ifUpdatedAt) return@tx false
        put(record)
        delete("dirty", "id = ?", arrayOf(record.id))
        true
    }

    override fun markSynced(id: String, updatedAt: Long, seq: Long) = tx(Unit) {
        val card = getCard(id) ?: return@tx
        execSQL("UPDATE cards SET seq = ? WHERE id = ?", arrayOf<Any>(seq, id))
        if (card.updated_at == updatedAt) delete("dirty", "id = ?", arrayOf(id))
    }

    override fun deleteCards(ids: List<String>) = tx(Unit) {
        for (id in ids) {
            delete("cards", "id = ?", arrayOf(id))
            delete("dirty", "id = ?", arrayOf(id))
        }
    }

    override fun listVaults() = query("SELECT json FROM vaults").mapNotNull { runCatching { json.decodeFromString(Vault.serializer(), it[0] as String) }.getOrNull() }

    override fun putVaults(vaults: List<Vault>) = tx(Unit) {
        for (v in vaults) insertWithOnConflict("vaults", null, ContentValues().apply { put("id", v.id); put("json", json.encodeToString(Vault.serializer(), v)) }, SQLiteDatabase.CONFLICT_REPLACE)
    }

    override fun replaceVaults(vaults: List<Vault>) = tx(Unit) {
        delete("vaults", null, null)
        for (v in vaults) insert("vaults", null, ContentValues().apply { put("id", v.id); put("json", json.encodeToString(Vault.serializer(), v)) })
    }

    override fun getMeta(key: String) = query("SELECT value FROM meta WHERE key = ?", key).firstOrNull()?.get(0) as String?

    override fun setMeta(key: String, value: String?) = withDb(Unit) { d ->
        if (value == null) d.delete("meta", "key = ?", arrayOf(key))
        else d.insertWithOnConflict("meta", null, ContentValues().apply { put("key", key); put("value", value) }, SQLiteDatabase.CONFLICT_REPLACE)
        Unit
    }

    private fun change(r: List<Any?>) = runCatching { json.decodeFromString(ChangeEntry.serializer(), r[1] as String).copy(n = r[0] as Long) }.getOrNull()

    override fun putChange(entry: ChangeEntry) = withDb(Unit) { d ->
        val text = json.encodeToString(ChangeEntry.serializer(), entry.copy(n = null))
        val n = entry.n
        if (n != null) d.execSQL("UPDATE changes SET json = ? WHERE n = ?", arrayOf<Any>(text, n))
        else d.execSQL("INSERT INTO changes (json) VALUES (?)", arrayOf(text))
    }

    override fun listChanges() = query("SELECT n, json FROM changes ORDER BY n").mapNotNull(::change)
    override fun getChange(n: Long) = query("SELECT n, json FROM changes WHERE n = ?", n.toString()).firstOrNull()?.let(::change)
    override fun lastChange() = query("SELECT n, json FROM changes ORDER BY n DESC LIMIT 1").firstOrNull()?.let(::change)

    override fun deleteChanges(ns: List<Long>) {
        if (ns.isEmpty()) return
        tx(Unit) { for (n in ns) delete("changes", "n = ?", arrayOf(n.toString())) }
    }

    override fun trimChanges(limit: Int) = withDb(Unit) { d ->
        d.execSQL("DELETE FROM changes WHERE n NOT IN (SELECT n FROM changes ORDER BY n DESC LIMIT ?)", arrayOf<Any>(limit))
    }

    override fun listTranslations() =
        query("SELECT json FROM translations").mapNotNull { runCatching { json.decodeFromString(SavedTranslation.serializer(), it[0] as String) }.getOrNull() }

    override fun putTranslation(translation: SavedTranslation) {
        putTranslations(listOf(translation))
    }

    override fun putTranslations(translations: List<SavedTranslation>) {
        if (translations.isEmpty()) return
        tx(Unit) {
            for (translation in translations) {
                insertWithOnConflict(
                    "translations",
                    null,
                    ContentValues().apply {
                        put("card_id", translation.cardId)
                        put("json", json.encodeToString(SavedTranslation.serializer(), translation))
                    },
                    SQLiteDatabase.CONFLICT_REPLACE,
                )
            }
        }
    }

    override fun deleteTranslations(cardIds: List<String>) {
        if (cardIds.isEmpty()) return
        tx(Unit) { for (id in cardIds) delete("translations", "card_id = ?", arrayOf(id)) }
    }

    override fun clear() = tx(Unit) {
        for (t in listOf("cards", "dirty", "vaults", "meta", "changes", "translations")) delete(t, null, null)
    }

    fun close() {
        val writeLock = lifecycleLock.writeLock()
        writeLock.lock()
        try {
            if (closed) return
            closed = true
            helper.close()
        } finally {
            writeLock.unlock()
        }
    }
}
