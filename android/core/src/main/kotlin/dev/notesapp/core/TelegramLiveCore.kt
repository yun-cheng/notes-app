package dev.notesapp.core

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.Base64
import java.util.zip.GZIPInputStream

// ---------------------------------------------------------------------------
// 1. Outgoing text & entity formatting (port of src/telegram/toTelegram.ts)
// ---------------------------------------------------------------------------

data class TelegramEntity(
    val type: String, // messageEntityBold, messageEntityItalic, ..., messageEntityTextUrl, messageEntityPre, messageEntityBlockquote
    val offset: Int,
    val length: Int,
    val url: String? = null,
    val language: String? = null,
)

data class TelegramText(
    val text: String,
    val entities: List<TelegramEntity>,
)

object TelegramToText {
    val STAND_IN = Regex("""^📎 .+ \((in Telegram|over 100 MB, in Telegram|not in the export)\)$""")

    private val MARKS = mapOf(
        "bold" to "messageEntityBold",
        "italic" to "messageEntityItalic",
        "underline" to "messageEntityUnderline",
        "strike" to "messageEntityStrike",
        "code" to "messageEntityCode",
        "hidden" to "messageEntitySpoiler",
    )

    private fun textIn(node: JsonObject): String {
        if (node["type"].str == "text") return node["text"].str ?: ""
        return node["content"].arr?.filterIsInstance<JsonObject>()?.joinToString("") { textIn(it) } ?: ""
    }

    /** Converts a note or todo into Telegram plain text + UTF-16 entities (matching web's `telegramText`). */
    fun fromCard(card: Card): TelegramText {
        val sb = StringBuilder()
        val entities = mutableListOf<TelegramEntity>()

        fun inline(nodes: List<JsonObject>, extra: List<String> = emptyList()) {
            for (n in nodes) {
                val type = n["type"].str
                if (type == "hardBreak") {
                    sb.append('\n')
                    continue
                }
                if (type != "text") {
                    val children = n["content"].arr?.filterIsInstance<JsonObject>()
                    if (children != null) inline(children, extra)
                    else n["attrs"]["label"].str?.let { sb.append(it) }
                    continue
                }
                val t = n["text"].str ?: ""
                if (t.isEmpty()) continue
                val offset = sb.length
                sb.append(t)
                for (kind in extra) entities.add(TelegramEntity(kind, offset, t.length))
                for (m in n["marks"].arr?.filterIsInstance<JsonObject>().orEmpty()) {
                    val mType = m["type"].str ?: continue
                    MARKS[mType]?.let { kind -> entities.add(TelegramEntity(kind, offset, t.length)) }
                    if (mType == "link") {
                        val href = m["attrs"]["href"].str ?: ""
                        if (href.isNotEmpty() && href != t && href != "https://$t" && href != "http://$t") {
                            entities.add(TelegramEntity("messageEntityTextUrl", offset, t.length, url = href))
                        }
                    }
                }
            }
        }

        fun newLine() {
            if (sb.isNotEmpty()) sb.append('\n')
        }

        fun block(node: JsonObject, prefix: String = "", extra: List<String> = emptyList()) {
            val type = node["type"].str
            val children = node["content"].arr?.filterIsInstance<JsonObject>().orEmpty()
            when (type) {
                "paragraph" -> {
                    if (STAND_IN.matches(textIn(node))) return
                    newLine()
                    sb.append(prefix)
                    inline(children, extra)
                }
                "heading" -> {
                    newLine()
                    sb.append(prefix)
                    inline(children, extra + "messageEntityBold")
                }
                "codeBlock" -> {
                    newLine()
                    val offset = sb.length
                    val code = textIn(node)
                    sb.append(code)
                    if (code.isNotEmpty()) {
                        entities.add(TelegramEntity("messageEntityPre", offset, code.length, language = node["attrs"]["language"].str ?: ""))
                    }
                }
                "blockquote" -> {
                    newLine()
                    val start = sb.length
                    var first = true
                    for (child in children) {
                        if (first && child["type"].str == "paragraph") {
                            inline(child["content"].arr?.filterIsInstance<JsonObject>().orEmpty(), extra)
                            first = false
                        } else {
                            block(child, "", extra)
                        }
                    }
                    if (sb.length > start) entities.add(TelegramEntity("messageEntityBlockquote", start, sb.length - start))
                }
                "bulletList", "orderedList", "taskList" -> {
                    var n = node["attrs"]["start"].long?.toInt() ?: 1
                    for (item in children) {
                        val mark = when (type) {
                            "bulletList" -> "• "
                            "orderedList" -> "${n++}. "
                            else -> if (item["attrs"]["checked"].bool == true) "☑ " else "☐ "
                        }
                        val itemChildren = item["content"].arr?.filterIsInstance<JsonObject>().orEmpty()
                        itemChildren.forEachIndexed { i, child ->
                            block(child, if (i == 0) prefix + mark else "$prefix   ", extra)
                        }
                    }
                }
                else -> {
                    if (children.any { it["type"].str == "text" || it["content"] != null }) {
                        for (child in children) {
                            val ct = child["type"].str
                            if (ct == "text" || ct == "hardBreak") {
                                newLine()
                                inline(children)
                                return
                            }
                            block(child, prefix, extra)
                        }
                    }
                }
            }
        }

        if (card.type == CardType.todo) {
            sb.append(if (card.isDone) "☑ " else "☐ ").append(card.title)
        }
        val topBlocks = card.content["content"].arr?.filterIsInstance<JsonObject>().orEmpty()
        for (node in topBlocks) block(node)

        val trimmed = sb.toString().trimEnd()
        val origEntities = mergeEntities(
            entities
                .filter { it.offset < trimmed.length }
                .map { it.copy(length = minOf(it.length, trimmed.length - it.offset)) }
                .filter { it.length > 0 },
        )

        // When sent with "Translate on send", external Telegram recipients don't have our app's native bilingual UI,
        // so send the translated text on top with the original quoted neatly underneath (when it still matches & fits).
        val sentTr = card.sentTranslation
        if (sentTr != null && trimmed.isNotEmpty()) {
            val origPieces = TranslationCore.extractCardTranslationPieces(card)
            val valid = if (origPieces != null) TranslationCore.validSentTranslation(sentTr, origPieces) else null
            if (valid != null) {
                val trTitle = valid.pieces.firstOrNull()?.trim().orEmpty()
                val trBody = valid.pieces.drop(1).filter { it.isNotBlank() }
                val trLines = if (card.type == CardType.todo) {
                    listOf("${if (card.isDone) "☑" else "☐"} ${trTitle.ifEmpty { card.title.trim() }}") + trBody
                } else {
                    (if (trTitle.isNotEmpty()) listOf(trTitle) else emptyList()) + trBody
                }
                val trText = trLines.joinToString("\n").trimEnd()
                if (trText.isNotEmpty() && trText != trimmed) {
                    val combined = "$trText\n$trimmed"
                    if (combined.length <= 4096) {
                        val shift = trText.length + 1
                        val shifted = origEntities.map { it.copy(offset = it.offset + shift) }
                        val quote = TelegramEntity("messageEntityBlockquote", shift, trimmed.length)
                        return TelegramText(combined, mergeEntities(shifted + quote))
                    }
                    return TelegramText(trText, emptyList())
                }
            }
        }

        return TelegramText(trimmed, origEntities)
    }

    private fun mergeEntities(entities: List<TelegramEntity>): List<TelegramEntity> {
        val sorted = entities.sortedWith(compareBy<TelegramEntity> { it.type }.thenBy { it.offset })
        val out = mutableListOf<TelegramEntity>()
        for (e in sorted) {
            val last = out.lastOrNull()
            if (last != null &&
                last.type == e.type &&
                last.offset + last.length == e.offset &&
                last.url == e.url &&
                e.type != "messageEntityPre" &&
                e.type != "messageEntityBlockquote"
            ) {
                out[out.lastIndex] = last.copy(length = last.length + e.length)
            } else {
                out.add(e)
            }
        }
        return out.sortedWith(compareBy<TelegramEntity> { it.offset }.thenByDescending { it.length })
    }

    /** Stable 64-bit hash (two 32-bit mixers as 16 hex digits), matching web's `toTelegram.ts` — do not replace with standard 64-bit FNV-1a. */
    fun hash(s: String): String {
        var a = 0x811c9dc5.toInt()
        var b = 0x01000193 xor 0x5bd1e995
        for (ch in s) {
            val c = ch.code
            a = (a xor c) * 0x01000193
            b = ((b xor c) * 0x5bd1e995) xor (b ushr 15)
        }
        return "%08x%08x".format(a, b)
    }

    fun textKey(t: TelegramText): String {
        val key = buildString {
            append(t.text).append('\u0000')
            for (e in t.entities) {
                append(e.type).append(':').append(e.offset).append(':').append(e.length)
                e.url?.let { append(':').append(it) }
                e.language?.let { append(':').append(it) }
                append(';')
            }
        }
        return hash(key)
    }

    fun myReactions(reactions: Map<String, List<String>>, me: String): List<String> =
        reactions.filterValues { me in it }.keys.sorted()

    /** Deterministic 64-bit random_id from a card's ID so retries never double-send. */
    fun randomIdLong(cardId: String): Long {
        val hex = cardId.filter { it in '0'..'9' || it in 'a'..'f' || it in 'A'..'F' }.lowercase()
        val chosen = if (hex.length >= 16) hex.substring(0, 16) else hash(cardId)
        return chosen.toULong(16).toLong()
    }
}

// ---------------------------------------------------------------------------
// 2. Coming media download ordering (port of src/telegram/fileOrder.ts)
// ---------------------------------------------------------------------------

data class ComingChatQueue(
    val chatId: String,
    val peerType: String, // "user" | "chat" | "channel"
    val peerId: Long,
    val accessHash: Long,
    val name: String,
    val vaultId: String,
    val ids: List<Long>,
)

object TelegramFileOrder {
    const val DOWNLOADS_AT_ONCE = 4
    private const val ASK_AT_ONCE = 8
    private const val WANTED_FOR = 60_000L

    data class Want(val chatId: String, val ids: List<Long>, val at: Long)
    data class Pick(val chatId: String, val ids: List<Long>, val onScreen: Boolean)

    fun fileKey(chatId: String, msgId: Long): String = "$chatId:$msgId"

    fun nextFiles(
        coming: Map<String, ComingChatQueue>,
        want: Want?,
        now: Long,
        busy: Set<String> = emptySet(),
    ): Pick? {
        val fresh = want?.takeIf { now - it.at < WANTED_FOR }
        if (fresh != null) {
            val chatIds = coming[fresh.chatId]?.ids
            if (!chatIds.isNullOrEmpty()) {
                val pendingSet = chatIds.toHashSet()
                val onScreen = ArrayList<Long>(minOf(ASK_AT_ONCE, fresh.ids.size))
                for (id in fresh.ids) {
                    if (id in pendingSet && fileKey(fresh.chatId, id) !in busy) {
                        onScreen.add(id)
                        if (onScreen.size >= ASK_AT_ONCE) break
                    }
                }
                if (onScreen.isNotEmpty()) return Pick(fresh.chatId, onScreen, onScreen = true)
            }
        }
        var bestChat: String? = null
        var bestFirst = Long.MIN_VALUE
        for ((chatId, queue) in coming) {
            val firstFree = queue.ids.firstOrNull { fileKey(chatId, it) !in busy } ?: continue
            if (bestChat == null || firstFree > bestFirst) {
                bestChat = chatId
                bestFirst = firstFree
            }
        }
        val chosen = bestChat ?: return null
        val picked = ArrayList<Long>(ASK_AT_ONCE)
        for (id in coming[chosen]?.ids.orEmpty()) {
            if (fileKey(chosen, id) !in busy) {
                picked.add(id)
                if (picked.size >= ASK_AT_ONCE) break
            }
        }
        return if (picked.isEmpty()) null else Pick(chosen, picked, onScreen = false)
    }
}

// ---------------------------------------------------------------------------
// 3. Schema-driven Layer 236 TL codec (loads /telegram-tl-236.json.gz)
// ---------------------------------------------------------------------------

data class TlObject(val name: String, val fields: Map<String, Any?> = emptyMap()) {
    fun int(key: String): Int? = (fields[key] as? Number)?.toInt()
    fun long(key: String): Long? = (fields[key] as? Number)?.toLong()
    fun double(key: String): Double? = (fields[key] as? Number)?.toDouble()
    fun str(key: String): String? = fields[key] as? String
    fun bytes(key: String): ByteArray? = fields[key] as? ByteArray
    fun bool(key: String): Boolean = fields[key] == true
    fun obj(key: String): TlObject? = fields[key] as? TlObject
    @Suppress("UNCHECKED_CAST")
    fun list(key: String): List<Any?> = (fields[key] as? List<Any?>) ?: emptyList()
    fun objList(key: String): List<TlObject> = list(key).filterIsInstance<TlObject>()
    fun longList(key: String): List<Long> = list(key).mapNotNull { (it as? Number)?.toLong() }
    fun intList(key: String): List<Int> = list(key).mapNotNull { (it as? Number)?.toInt() }
}

object TelegramTl {
    const val VECTOR_ID = 0x1cb5c415
    private const val BOOL_TRUE_ID = 0x997275b5.toInt()
    private const val BOOL_FALSE_ID = 0xbc799737.toInt()
    private const val GZIP_PACKED_ID = 0x3072cfa1
    private const val MSG_CONTAINER_ID = 0x73f1f8dc
    private const val RPC_RESULT_ID = 0xf35c6d01.toInt()

    data class ArgDef(
        val name: String,
        val type: String,
        val flagField: String?,
        val flagBit: Int,
        val isVector: Boolean,
        val isBareVector: Boolean,
        val isBareType: Boolean,
        val bareCtorId: Int,
    )

    data class CtorDef(val id: Int, val name: String, val args: List<ArgDef>)

    var layer: Int = 236
        private set

    private val byId: Map<Int, CtorDef>
    private val byName: Map<String, CtorDef>

    init {
        val stream = TelegramTl::class.java.getResourceAsStream("/telegram-tl-236.json.gz")
            ?: error("Missing /telegram-tl-236.json.gz resource")
        val text = GZIPInputStream(stream).use { it.readBytes().toString(Charsets.UTF_8) }
        val root = parseJson(text) as JsonObject
        layer = root["layer"].long?.toInt() ?: 236
        val idMap = HashMap<Int, CtorDef>(1200)
        val nameMap = HashMap<String, CtorDef>(1200)
        for (raw in root["entries"].arr.orEmpty()) {
            val arr = raw as? JsonArray ?: continue
            val id = (arr[0] as JsonPrimitive).content.toLong().toInt()
            val name = arr[1].str ?: continue
            val args = (arr[2] as JsonArray).map { aEl ->
                val a = aEl as JsonArray
                val pred = a[2].str
                val predField = pred?.substringBefore('.')
                val predBit = pred?.substringAfter('.')?.toIntOrNull() ?: -1
                val flags = a[3].long?.toInt() ?: 0
                val bareId = (a[4] as JsonPrimitive).content.toLong().toInt()
                ArgDef(
                    name = a[0].str!!,
                    type = a[1].str!!,
                    flagField = predField,
                    flagBit = predBit,
                    isVector = (flags and 1) != 0,
                    isBareVector = (flags and 2) != 0,
                    isBareType = (flags and 4) != 0,
                    bareCtorId = bareId,
                )
            }
            val def = CtorDef(id, name, args)
            idMap[id] = def
            nameMap[name] = def
        }
        byId = idMap
        byName = nameMap
    }

    private fun ctorByName(name: String): CtorDef = byName[name] ?: error("Unknown TL constructor: $name")

    class Writer {
        private val out = ByteArrayOutputStream(256)

        fun writeInt(v: Int) {
            out.write(v and 0xff)
            out.write((v ushr 8) and 0xff)
            out.write((v ushr 16) and 0xff)
            out.write((v ushr 24) and 0xff)
        }

        fun writeLong(v: Long) {
            for (i in 0 until 8) out.write(((v ushr (i * 8)) and 0xffL).toInt())
        }

        fun writeDouble(v: Double) = writeLong(v.toRawBits())

        fun writeRaw(b: ByteArray) = out.write(b)

        fun writeBytes(b: ByteArray) {
            val len = b.size
            val total: Int
            if (len < 254) {
                out.write(len)
                out.write(b)
                total = 1 + len
            } else {
                out.write(254)
                out.write(len and 0xff)
                out.write((len ushr 8) and 0xff)
                out.write((len ushr 16) and 0xff)
                out.write(b)
                total = 4 + len
            }
            val pad = (4 - (total % 4)) % 4
            repeat(pad) { out.write(0) }
        }

        fun writeString(s: String) = writeBytes(s.toByteArray(Charsets.UTF_8))

        fun writeObject(obj: TlObject) {
            val def = ctorByName(obj.name)
            writeInt(def.id)
            // Compute flag bitmasks automatically from provided fields.
            val flagValues = HashMap<String, Int>()
            for (arg in def.args) {
                if (arg.type == "#") flagValues[arg.name] = 0
            }
            for (arg in def.args) {
                val ff = arg.flagField ?: continue
                val present = if (arg.type == "true") obj.fields[arg.name] == true else obj.fields[arg.name] != null
                if (present && arg.flagBit >= 0) {
                    flagValues[ff] = (flagValues[ff] ?: 0) or (1 shl arg.flagBit)
                }
            }
            for (arg in def.args) {
                if (arg.type == "#") {
                    writeInt(flagValues[arg.name] ?: 0)
                    continue
                }
                if (arg.flagField != null) {
                    val active = ((flagValues[arg.flagField] ?: 0) and (1 shl arg.flagBit)) != 0
                    if (!active) continue
                    if (arg.type == "true") continue
                }
                val v = obj.fields[arg.name]
                if (arg.isVector || arg.isBareVector) {
                    if (!arg.isBareVector) writeInt(VECTOR_ID)
                    val list = (v as? List<*>).orEmpty()
                    writeInt(list.size)
                    for (item in list) writeValue(arg.type, item, arg.isBareType)
                } else {
                    writeValue(arg.type, v, arg.isBareType)
                }
            }
        }

        private fun writeValue(type: String, v: Any?, bare: Boolean) {
            when (type) {
                "int" -> writeInt((v as? Number)?.toInt() ?: 0)
                "long", "int53" -> writeLong((v as? Number)?.toLong() ?: 0L)
                "double" -> writeDouble((v as? Number)?.toDouble() ?: 0.0)
                "int128" -> {
                    val b = (v as? ByteArray) ?: ByteArray(16)
                    require(b.size == 16) { "int128 must be 16 bytes" }
                    writeRaw(b)
                }
                "int256" -> {
                    val b = (v as? ByteArray) ?: ByteArray(32)
                    require(b.size == 32) { "int256 must be 32 bytes" }
                    writeRaw(b)
                }
                "bytes" -> writeBytes((v as? ByteArray) ?: ByteArray(0))
                "string" -> writeString((v as? String) ?: "")
                "Bool" -> writeInt(if (v == true) BOOL_TRUE_ID else BOOL_FALSE_ID)
                "true" -> Unit
                "X", "!X", "Object" -> when (v) {
                    is ByteArray -> writeRaw(v)
                    is TlObject -> writeObject(v)
                    else -> error("Expected TlObject or ByteArray for generic type $type")
                }
                else -> {
                    val o = v as? TlObject ?: error("Expected TlObject for $type, got $v")
                    if (bare) {
                        val def = ctorByName(o.name)
                        // Write fields only without constructor ID
                        for (arg in def.args) writeValue(arg.type, o.fields[arg.name], arg.isBareType)
                    } else {
                        writeObject(o)
                    }
                }
            }
        }

        fun toByteArray(): ByteArray = out.toByteArray()
    }

    private const val MAX_GZIP_BYTES = 32 * 1024 * 1024
    private const val MAX_DECODE_DEPTH = 12

    class Reader(private val data: ByteArray, offset: Int = 0, private val depth: Int = 0) {
        private val buf = ByteBuffer.wrap(data, offset, data.size - offset).order(ByteOrder.LITTLE_ENDIAN)

        val position: Int get() = buf.position()

        fun readInt(): Int = buf.int
        fun readLong(): Long = buf.long
        fun readDouble(): Double = buf.double

        fun readRaw(n: Int): ByteArray {
            check(n in 0..buf.remaining()) { "TL readRaw length out of bounds: $n (remaining ${buf.remaining()})" }
            return ByteArray(n).also { buf.get(it) }
        }

        fun readBytes(): ByteArray {
            val first = buf.get().toInt() and 0xff
            val len: Int
            val header: Int
            if (first < 254) {
                len = first
                header = 1
            } else {
                val b1 = buf.get().toInt() and 0xff
                val b2 = buf.get().toInt() and 0xff
                val b3 = buf.get().toInt() and 0xff
                len = b1 or (b2 shl 8) or (b3 shl 16)
                header = 4
            }
            val pad = (4 - ((header + len) % 4)) % 4
            check(len >= 0 && len + pad <= buf.remaining()) { "TL bytes length out of bounds: $len (remaining ${buf.remaining()})" }
            val out = ByteArray(len)
            buf.get(out)
            if (pad > 0) buf.position(buf.position() + pad)
            return out
        }

        fun readString(): String = readBytes().toString(Charsets.UTF_8)

        private fun readGzipBounded(packed: ByteArray): ByteArray {
            val out = ByteArrayOutputStream()
            GZIPInputStream(ByteArrayInputStream(packed)).use { gz ->
                val chunk = ByteArray(16 * 1024)
                var total = 0
                while (true) {
                    val n = gz.read(chunk)
                    if (n < 0) break
                    total += n
                    check(total <= MAX_GZIP_BYTES) { "TL gzip payload exceeds $MAX_GZIP_BYTES bytes" }
                    out.write(chunk, 0, n)
                }
            }
            return out.toByteArray()
        }

        fun readObject(expectedCtorId: Int? = null): Any? {
            check(depth <= MAX_DECODE_DEPTH) { "TL nesting depth exceeded" }
            val id = expectedCtorId ?: readInt()
            when (id) {
                BOOL_TRUE_ID -> return true
                BOOL_FALSE_ID -> return false
                GZIP_PACKED_ID -> {
                    val packed = readBytes()
                    val plain = readGzipBounded(packed)
                    return Reader(plain, 0, depth + 1).readObject()
                }
                MSG_CONTAINER_ID -> {
                    val count = readInt()
                    check(count in 0..buf.remaining() / 16) { "TL container count out of bounds: $count" }
                    val msgs = ArrayList<TlObject>(count)
                    repeat(count) {
                        val msgId = readLong()
                        val seqno = readInt()
                        val bytesLen = readInt()
                        val bodyBytes = readRaw(bytesLen)
                        val body = runCatching { Reader(bodyBytes, 0, depth + 1).readObject() }.getOrNull()
                        msgs.add(TlObject("mt_message", mapOf("msg_id" to msgId, "seqno" to seqno, "body" to body)))
                    }
                    return TlObject("mt_msg_container", mapOf("messages" to msgs))
                }
                RPC_RESULT_ID -> {
                    val reqMsgId = readLong()
                    val result = readObject()
                    return TlObject("mt_rpc_result", mapOf("req_msg_id" to reqMsgId, "result" to result))
                }
                VECTOR_ID -> {
                    val count = readInt()
                    check(count in 0..buf.remaining() / 4) { "TL vector count out of bounds: $count" }
                    val items = ArrayList<Any?>(count)
                    repeat(count) { items.add(readObject()) }
                    return items
                }
            }
            val def = byId[id] ?: error("Unknown TL constructor 0x%08x".format(id))
            val fields = LinkedHashMap<String, Any?>(def.args.size)
            val flags = HashMap<String, Int>()
            for (arg in def.args) {
                if (arg.type == "#") {
                    val f = readInt()
                    flags[arg.name] = f
                    fields[arg.name] = f
                    continue
                }
                if (arg.flagField != null) {
                    val active = ((flags[arg.flagField] ?: 0) and (1 shl arg.flagBit)) != 0
                    if (!active) {
                        if (arg.type == "true") fields[arg.name] = false
                        continue
                    }
                    if (arg.type == "true") {
                        fields[arg.name] = true
                        continue
                    }
                }
                val value: Any? = if (arg.isVector || arg.isBareVector) {
                    if (!arg.isBareVector) {
                        val vid = readInt()
                        check(vid == VECTOR_ID) { "Expected vector 0x1cb5c415, got 0x%08x in ${def.name}.${arg.name}".format(vid) }
                    }
                    val count = readInt()
                    check(count in 0..buf.remaining()) { "TL vector arg count out of bounds: $count in ${def.name}.${arg.name}" }
                    val list = ArrayList<Any?>(minOf(count, 1024))
                    repeat(count) { list.add(readValue(arg.type, arg.isBareType, arg.bareCtorId)) }
                    list
                } else {
                    readValue(arg.type, arg.isBareType, arg.bareCtorId)
                }
                fields[arg.name] = value
            }
            return TlObject(def.name, fields)
        }

        private fun readValue(type: String, bare: Boolean, bareCtorId: Int): Any? = when (type) {
            "int" -> readInt()
            "long", "int53" -> readLong()
            "double" -> readDouble()
            "int128" -> readRaw(16)
            "int256" -> readRaw(32)
            "bytes" -> readBytes()
            "string" -> readString()
            "Bool" -> readInt() == BOOL_TRUE_ID
            "true" -> true
            else -> if (bare && bareCtorId != 0) readObject(bareCtorId) else readObject()
        }
    }

    fun encode(obj: TlObject): ByteArray = Writer().apply { writeObject(obj) }.toByteArray()
    fun decode(bytes: ByteArray): Any? = Reader(bytes).readObject()
}

// ---------------------------------------------------------------------------
// 4. Live TL message -> export JSON mapper (port of src/telegram/fromLive.ts)
// ---------------------------------------------------------------------------

data class LiveMediaRef(
    val path: String,
    val dcId: Int,
    val location: TlObject, // inputPhotoFileLocation or inputDocumentFileLocation
)

object TelegramLiveMapper {
    const val MOST_LIVE_FILE_BYTES = 100L * 1024L * 1024L
    private const val TOO_BIG = "(File over 100 MB, in Telegram.)"

    private val JPEG_HEADER: ByteArray by lazy {
        val hex =
            "ffd8ffe000104a46494600010100000100010000ffdb004300281c1e231e19282321232d2b28303c64413c37373c7b585d4964918099968f808c8aa0b4e6c3a0aadaad8a8cc8ffcbdaeef5ffffff9bc1fffffffaffe6fdfff8ffdb0043012b2d2d3c353c76414176f8a58ca5f8f8f8f8f8f8f8f8f8f8f8f8f8f8f8f8f8f8f8f8f8f8f8f8f8f8f8f8f8f8f8f8f8f8f8f8f8f8f8f8f8f8f8f8f8f8f8f8f8ffc00011080000000003012200021101031101ffc4001f0000010501010101010100000000000000000102030405060708090a0bffc400b5100002010303020403050504040000017d01020300041105122131410613516107227114328191a1082342b1c11552d1f02433627282090a161718191a25262728292a3435363738393a434445464748494a535455565758595a636465666768696a737475767778797a838485868788898a92939495969798999aa2a3a4a5a6a7a8a9aab2b3b4b5b6b7b8b9bac2c3c4c5c6c7c8c9cad2d3d4d5d6d7d8d9dae1e2e3e4e5e6e7e8e9eaf1f2f3f4f5f6f7f8f9faffc4001f0100030101010101010101010000000000000102030405060708090a0bffc400b51100020102040403040705040400010277000102031104052131061241510761711322328108144291a1b1c109233352f0156272d10a162434e125f11718191a262728292a35363738393a434445464748494a535455565758595a636465666768696a737475767778797a82838485868788898a92939495969798999aa2a3a4a5a6a7a8a9aab2b3b4b5b6b7b8b9bac2c3c4c5c6c7c8c9cad2d3d4d5d6d7d8d9dae2e3e4e5e6e7e8e9eaf2f3f4f5f6f7f8f9faffda000c03010002110311003f00"
        ByteArray(hex.length / 2) { i -> hex.substring(i * 2, i * 2 + 2).toInt(16).toByte() }
    }

    private const val STRIPPED_PHOTO_TYPE = 1
    private const val STRIPPED_HEADER_BYTES = 3
    private const val JPEG_SOF0_HEIGHT_OFFSET = 164
    private const val JPEG_SOF0_WIDTH_OFFSET = 166
    private const val JPEG_EOI_HI = 0xff.toByte()
    private const val JPEG_EOI_LO = 0xd9.toByte()

    /** Reconstructs a full JPEG from Telegram's stripped photo thumbnail bytes (`photoStrippedSize`). */
    fun strippedPhotoToJpg(stripped: ByteArray): ByteArray? {
        if (stripped.size < STRIPPED_HEADER_BYTES || stripped[0].toInt() != STRIPPED_PHOTO_TYPE) return null
        val payloadLen = stripped.size - STRIPPED_HEADER_BYTES
        val out = ByteArray(JPEG_HEADER.size + payloadLen + 2)
        System.arraycopy(JPEG_HEADER, 0, out, 0, JPEG_HEADER.size)
        System.arraycopy(stripped, STRIPPED_HEADER_BYTES, out, JPEG_HEADER.size, payloadLen)
        out[JPEG_SOF0_HEIGHT_OFFSET] = stripped[1]
        out[JPEG_SOF0_WIDTH_OFFSET] = stripped[2]
        out[out.size - 2] = JPEG_EOI_HI
        out[out.size - 1] = JPEG_EOI_LO
        return out
    }

    private fun strippedThumbDataUri(thumbs: List<TlObject>): String? {
        val stripped = thumbs.firstOrNull { it.name == "photoStrippedSize" }?.bytes("bytes") ?: return null
        val jpg = strippedPhotoToJpg(stripped) ?: return null
        return "data:image/jpeg;base64," + Base64.getEncoder().encodeToString(jpg)
    }

    fun exportChatType(
        peerType: String, peerId: Long, selfId: Long, isBot: Boolean = false, isMegagroup: Boolean = false, isBroadcast: Boolean = false,
        hasUsername: Boolean = false,
    ): String = when (peerType) {
        "user" -> when {
            peerId == selfId -> "saved_messages"
            isBot -> "bot_chat"
            else -> "personal_chat"
        }
        "chat" -> "private_group"
        "channel" -> when {
            isBroadcast -> if (hasUsername) "public_channel" else "private_channel"
            isMegagroup -> if (hasUsername) "public_supergroup" else "private_supergroup"
            else -> if (hasUsername) "public_channel" else "private_channel"
        }
        else -> "other"
    }

    private val URL_SCHEME = Regex("""^[a-z][a-z0-9+.-]*:""", RegexOption.IGNORE_CASE)

    /** Converts Telegram TL MessageEntity list + text into export `text_entities` JSON array (supporting overlapping marks). */
    fun exportEntities(text: String, entities: List<TlObject>): JsonArray {
        val sorted = entities.sortedBy { it.int("offset") ?: 0 }
        val blocks = mutableListOf<TlObject>()
        for (e in sorted) {
            if (e.name == "messageEntityPre" || e.name == "messageEntityBlockquote") {
                val off = e.int("offset") ?: 0
                val last = blocks.lastOrNull()
                if (last == null || off >= (last.int("offset") ?: 0) + (last.int("length") ?: 0)) {
                    blocks.add(e)
                }
            }
        }

        fun inlineSpec(e: TlObject): Pair<String, Map<String, JsonElement>>? {
            val off = (e.int("offset") ?: 0).coerceIn(0, text.length)
            val end = (off + (e.int("length") ?: 0)).coerceIn(off, text.length)
            val whole = text.substring(off, end)
            return when (e.name) {
                "messageEntityBold" -> "bold" to emptyMap()
                "messageEntityItalic" -> "italic" to emptyMap()
                "messageEntityUnderline" -> "underline" to emptyMap()
                "messageEntityStrike" -> "strikethrough" to emptyMap()
                "messageEntityCode" -> "code" to emptyMap()
                "messageEntitySpoiler" -> "spoiler" to emptyMap()
                "messageEntityUrl" -> "text_link" to mapOf("href" to j(if (URL_SCHEME.containsMatchIn(whole)) whole else "https://$whole"))
                "messageEntityTextUrl" -> "text_link" to mapOf("href" to j(e.str("url") ?: ""))
                "messageEntityEmail" -> "text_link" to mapOf("href" to j("mailto:$whole"))
                else -> null
            }
        }

        val inline = sorted.mapNotNull { e -> inlineSpec(e)?.let { Triple(e.int("offset") ?: 0, (e.int("offset") ?: 0) + (e.int("length") ?: 0), it) } }
        val parts = mutableListOf<JsonObject>()

        fun emitWords(from: Int, to: Int) {
            if (to <= from) return
            val cuts = sortedSetOf(from, to)
            for ((a, b, _) in inline) {
                if (a in (from + 1) until to) cuts.add(a)
                if (b in (from + 1) until to) cuts.add(b)
            }
            val pts = cuts.toList()
            for (i in 0 until pts.size - 1) {
                val a = pts[i]
                val b = pts[i + 1]
                val piece = text.substring(a, b)
                val kinds = inline.filter { it.first <= a && it.second >= b }.map { it.third }
                if (kinds.isEmpty()) {
                    parts.add(jobj("type" to j("plain"), "text" to j(piece)))
                } else {
                    val m = LinkedHashMap<String, JsonElement>()
                    for ((_, extra) in kinds) m.putAll(extra)
                    m["type"] = j(kinds[0].first)
                    if (kinds.size > 1) m["types"] = jstrings(kinds.map { it.first })
                    m["text"] = j(piece)
                    parts.add(JsonObject(m))
                }
            }
        }

        var cursor = 0
        for (b in blocks) {
            val off = (b.int("offset") ?: 0).coerceIn(cursor, text.length)
            val end = (off + (b.int("length") ?: 0)).coerceIn(off, text.length)
            emitWords(cursor, off)
            val inside = text.substring(off, end)
            if (b.name == "messageEntityPre") {
                val lang = b.str("language")?.takeIf { it.isNotEmpty() }
                parts.add(
                    if (lang != null) jobj("type" to j("pre"), "text" to j(inside), "language" to j(lang))
                    else jobj("type" to j("pre"), "text" to j(inside)),
                )
            } else {
                parts.add(jobj("type" to j("blockquote"), "text" to j(inside)))
            }
            cursor = end
        }
        emitWords(cursor, text.length)
        return jarr(parts)
    }

    private fun extForMime(mime: String, fallback: String): String = when (mime) {
        "image/jpeg" -> "jpg"
        "image/png" -> "png"
        "image/webp" -> "webp"
        "video/mp4" -> "mp4"
        "video/webm" -> "webm"
        "audio/ogg" -> "ogg"
        "audio/mpeg" -> "mp3"
        "application/x-tgsticker" -> "tgs"
        else -> fallback
    }

    data class PeerNames(
        val users: Map<Long, String>,
        val chats: Map<Long, String>,
    ) {
        fun peerName(peer: TlObject?): String = when (peer?.name) {
            "peerUser" -> users[peer.long("user_id")] ?: "Deleted Account"
            "peerChat" -> chats[peer.long("chat_id")] ?: "Group"
            "peerChannel" -> chats[peer.long("channel_id")] ?: "Channel"
            else -> "Deleted Account"
        }

        fun peerExportId(peer: TlObject?): String = when (peer?.name) {
            "peerUser" -> "user${peer.long("user_id") ?: 0L}"
            "peerChat" -> "channel${peer.long("chat_id") ?: 0L}"
            "peerChannel" -> "channel${peer.long("channel_id") ?: 0L}"
            else -> "unknown"
        }
    }

    /** Converts a decoded TL `message` or `messageService` into the export JSON shape + optional `LiveMediaRef`. */
    fun exportMessage(msg: TlObject, chatPeer: TlObject, selfId: Long, peers: PeerNames): Pair<JsonObject, LiveMediaRef?>? {
        val id = msg.int("id")?.toLong() ?: return null
        val date = msg.int("date")?.toLong() ?: return null
        val fromPeer = msg.obj("from_id") ?: if (msg.bool("out")) TlObject("peerUser", mapOf("user_id" to selfId)) else chatPeer
        val fromId = peers.peerExportId(fromPeer)
        val fromName = peers.peerName(fromPeer)

        if (msg.name == "messageService") {
            val act = msg.obj("action") ?: return null
            val fields = LinkedHashMap<String, JsonElement>()
            fields["id"] = j(id)
            fields["type"] = j("service")
            fields["date_unixtime"] = j(date.toString())
            fields["actor_id"] = j(fromId)
            fields["actor"] = j(fromName)
            when (act.name) {
                "messageActionChatCreate" -> {
                    fields["action"] = j("create_group")
                    act.str("title")?.let { fields["title"] = j(it) }
                }
                "messageActionChannelCreate" -> {
                    fields["action"] = j("create_channel")
                    act.str("title")?.let { fields["title"] = j(it) }
                }
                "messageActionChatEditTitle" -> {
                    fields["action"] = j("edit_group_title")
                    act.str("title")?.let { fields["title"] = j(it) }
                }
                "messageActionChatEditPhoto" -> fields["action"] = j("edit_group_photo")
                "messageActionChatDeletePhoto" -> fields["action"] = j("delete_group_photo")
                "messageActionChatAddUser" -> {
                    fields["action"] = j("invite_members")
                    fields["members"] = jstrings(act.longList("users").map { peers.users[it] ?: "Deleted Account" })
                }
                "messageActionChatDeleteUser" -> {
                    fields["action"] = j("remove_members")
                    val uid = act.long("user_id")
                    fields["members"] = jstrings(listOf(peers.users[uid] ?: fromName))
                }
                "messageActionChatJoinedByLink" -> fields["action"] = j("join_group_by_link")
                "messageActionChatJoinedByRequest" -> fields["action"] = j("join_group_by_request")
                "messageActionPinMessage" -> {
                    val replyId = msg.obj("reply_to")?.int("reply_to_msg_id") ?: return null
                    fields["action"] = j("pin_message")
                    fields["message_id"] = j(replyId.toLong())
                }
                "messageActionContactSignUp" -> fields["action"] = j("joined_telegram")
                "messageActionScreenshotTaken" -> fields["action"] = j("take_screenshot")
                "messageActionGroupCall" -> fields["action"] = j("group_call")
                "messageActionSetMessagesTTL" -> {
                    fields["action"] = j("set_messages_ttl")
                    fields["period"] = j((act.int("period") ?: 0).toLong())
                }
                "messageActionPhoneCall" -> {
                    fields["action"] = j("phone_call")
                    fields["duration_seconds"] = j((act.int("duration") ?: 0).toLong())
                    if (act.bool("video")) fields["video"] = j(true)
                    val reason = when (act.obj("reason")?.name) {
                        "phoneCallDiscardReasonMissed" -> "missed"
                        "phoneCallDiscardReasonBusy" -> "busy"
                        else -> "hangup"
                    }
                    fields["discard_reason"] = j(reason)
                }
                else -> return null
            }
            return JsonObject(fields) to null
        }

        if (msg.name != "message") return null

        val fields = LinkedHashMap<String, JsonElement>()
        fields["id"] = j(id)
        fields["type"] = j("message")
        fields["date_unixtime"] = j(date.toString())
        fields["from_id"] = j(fromId)
        fields["from"] = j(fromName)

        val text = msg.str("message") ?: ""
        val entities = msg.objList("entities")
        if (text.isNotEmpty()) {
            fields["text"] = j(text)
            if (entities.isNotEmpty()) fields["text_entities"] = exportEntities(text, entities)
        } else {
            fields["text"] = j("")
        }

        msg.int("edit_date")?.takeIf { it > 0 }?.let { fields["edited_unixtime"] = j(it.toString()) }
        msg.obj("reply_to")?.takeIf { it.name == "messageReplyHeader" }?.let { rh ->
            rh.int("reply_to_msg_id")?.let { rid ->
                if (rh.obj("reply_to_peer_id") == null) fields["reply_to_message_id"] = j(rid.toLong())
            }
        }
        msg.obj("fwd_from")?.let { fwd ->
            val fname = fwd.str("from_name") ?: fwd.obj("from_id")?.let { peers.peerName(it) }
            if (!fname.isNullOrBlank()) fields["forwarded_from"] = j(fname)
        }
        msg.long("grouped_id")?.let { fields["grouped_id"] = j(it.toString()) }

        msg.obj("reactions")?.let { rx ->
            val results = rx.objList("results")
            val recent = rx.objList("recent_reactions")
            val list = mutableListOf<JsonObject>()
            for (rc in results) {
                val rObj = rc.obj("reaction") ?: continue
                val count = rc.int("count") ?: 0
                val emoji = when (rObj.name) {
                    "reactionEmoji" -> rObj.str("emoticon")
                    "reactionPaid" -> "⭐"
                    else -> null
                } ?: continue
                val rList = mutableListOf<JsonObject>()
                for (pr in recent) {
                    val prObj = pr.obj("reaction")
                    val matches = (prObj?.name == "reactionEmoji" && prObj.str("emoticon") == emoji) ||
                        (prObj?.name == "reactionPaid" && emoji == "⭐")
                    if (!matches) continue
                    val p = pr.obj("peer_id") ?: continue
                    rList.add(jobj("from_id" to j(peers.peerExportId(p)), "from" to j(peers.peerName(p))))
                }
                if (rc.bool("chosen_order") || rc.int("chosen_order") != null) {
                    val meId = "user$selfId"
                    if (rList.none { it["from_id"].str == meId }) {
                        rList.add(0, jobj("from_id" to j(meId), "from" to j(peers.users[selfId] ?: "You")))
                    }
                }
                list.add(jobj("emoji" to j(emoji), "count" to j(count.toLong()), "recent" to jarr(rList)))
            }
            if (list.isNotEmpty()) fields["reactions"] = jarr(list)
        }

        var ref: LiveMediaRef? = null
        val media = msg.obj("media")
        val at = "tg/$id"
        when (media?.name) {
            "messageMediaPhoto" -> {
                val photo = media.obj("photo")?.takeIf { it.name == "photo" }
                if (photo != null) {
                    val sizes = photo.objList("sizes")
                    val best = sizes
                        .filter { it.name == "photoSize" || it.name == "photoSizeProgressive" }
                        .maxByOrNull { (it.int("w") ?: 0) * (it.int("h") ?: 0) }
                    val sizeType = best?.str("type") ?: "y"
                    val path = "$at/photo.jpg"
                    fields["photo"] = j(path)
                    best?.int("w")?.let { fields["width"] = j(it.toLong()) }
                    best?.int("h")?.let { fields["height"] = j(it.toLong()) }
                    strippedThumbDataUri(sizes)?.let { fields["thumb_data"] = j(it) }
                    val loc = TlObject(
                        "inputPhotoFileLocation",
                        mapOf(
                            "id" to (photo.long("id") ?: 0L),
                            "access_hash" to (photo.long("access_hash") ?: 0L),
                            "file_reference" to (photo.bytes("file_reference") ?: ByteArray(0)),
                            "thumb_size" to sizeType,
                        ),
                    )
                    ref = LiveMediaRef(path, photo.int("dc_id") ?: 2, loc)
                }
            }
            "messageMediaDocument" -> {
                val doc = media.obj("document")?.takeIf { it.name == "document" }
                if (doc != null) {
                    val mime = doc.str("mime_type") ?: "application/octet-stream"
                    val size = doc.long("size") ?: 0L
                    val attrs = doc.objList("attributes")
                    val fileNameAttr = attrs.firstOrNull { it.name == "documentAttributeFilename" }?.str("file_name")
                    val videoAttr = attrs.firstOrNull { it.name == "documentAttributeVideo" }
                    val audioAttr = attrs.firstOrNull { it.name == "documentAttributeAudio" }
                    val stickerAttr = attrs.firstOrNull { it.name == "documentAttributeSticker" }
                    val isAnimated = attrs.any { it.name == "documentAttributeAnimated" }
                    val mediaType = when {
                        stickerAttr != null -> "sticker"
                        audioAttr != null -> if (audioAttr.bool("voice")) "voice_message" else "audio_file"
                        videoAttr != null -> when {
                            videoAttr.bool("round_message") -> "video_message"
                            isAnimated -> "animation"
                            else -> "video_file"
                        }
                        isAnimated -> "animation"
                        else -> null
                    }
                    val name = fileNameAttr ?: "${mediaType ?: "file"}.${extForMime(mime, "bin")}"
                    fields["file_name"] = j(name)
                    fields["mime_type"] = j(mime)
                    mediaType?.let { fields["media_type"] = j(it) }
                    stickerAttr?.str("alt")?.takeIf { it.isNotEmpty() }?.let { fields["sticker_emoji"] = j(it) }
                    videoAttr?.let { v ->
                        v.double("duration")?.let { fields["duration_seconds"] = j(it.toLong()) }
                        v.int("w")?.let { fields["width"] = j(it.toLong()) }
                        v.int("h")?.let { fields["height"] = j(it.toLong()) }
                        strippedThumbDataUri(doc.objList("thumbs"))?.let { fields["thumb_data"] = j(it) }
                    }
                    audioAttr?.let { a ->
                        a.int("duration")?.let { fields["duration_seconds"] = j(it.toLong()) }
                    }
                    if (size > MOST_LIVE_FILE_BYTES) {
                        fields["file"] = j(TOO_BIG)
                    } else {
                        val safeName = name.replace('/', '_').replace('\\', '_')
                        val path = "$at/$safeName"
                        fields["file"] = j(path)
                        val loc = TlObject(
                            "inputDocumentFileLocation",
                            mapOf(
                                "id" to (doc.long("id") ?: 0L),
                                "access_hash" to (doc.long("access_hash") ?: 0L),
                                "file_reference" to (doc.bytes("file_reference") ?: ByteArray(0)),
                                "thumb_size" to "",
                            ),
                        )
                        ref = LiveMediaRef(path, doc.int("dc_id") ?: 2, loc)
                    }
                }
            }
            "messageMediaGeo", "messageMediaGeoLive" -> {
                val geo = media.obj("geo")?.takeIf { it.name == "geoPoint" }
                if (geo != null) {
                    fields["location_information"] = jobj("latitude" to j(geo.double("lat") ?: 0.0), "longitude" to j(geo.double("long") ?: 0.0))
                    media.int("period")?.let { fields["live_location_period_seconds"] = j(it.toLong()) }
                }
            }
            "messageMediaVenue" -> {
                val geo = media.obj("geo")?.takeIf { it.name == "geoPoint" }
                if (geo != null) {
                    fields["location_information"] = jobj("latitude" to j(geo.double("lat") ?: 0.0), "longitude" to j(geo.double("long") ?: 0.0))
                    media.str("title")?.let { fields["place_name"] = j(it) }
                    media.str("address")?.let { fields["address"] = j(it) }
                }
            }
            "messageMediaContact" -> {
                fields["contact_information"] = jobj(
                    "first_name" to j(media.str("first_name") ?: ""),
                    "last_name" to j(media.str("last_name") ?: ""),
                    "phone_number" to j(media.str("phone_number") ?: ""),
                )
            }
            "messageMediaPoll" -> {
                val poll = media.obj("poll")
                if (poll != null) {
                    val q = poll.obj("question")?.str("text") ?: poll.str("question") ?: ""
                    val results = media.obj("results")?.objList("results").orEmpty()
                    val answers = poll.objList("answers").map { ans ->
                        val opt = ans.bytes("option")
                        val voters = results.firstOrNull { it.bytes("option")?.contentEquals(opt ?: ByteArray(0)) == true }?.int("voters") ?: 0
                        val aText = ans.obj("text")?.str("text") ?: ans.str("text") ?: ""
                        jobj("text" to j(aText), "voters" to j(voters.toLong()))
                    }
                    fields["poll"] = jobj("question" to j(q), "closed" to j(poll.bool("closed")), "answers" to jarr(answers))
                }
            }
            "messageMediaGame" -> media.obj("game")?.str("title")?.let { fields["game_title"] = j(it) }
            "messageMediaInvoice" -> media.str("title")?.let { fields["invoice_information"] = jobj("title" to j(it)) }
        }

        return JsonObject(fields) to ref
    }
}
