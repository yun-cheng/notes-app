package dev.notesapp.core

import java.math.BigInteger
import kotlin.test.Test
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

class TelegramLiveCoreTest {
    @Test fun convertsCardFormattingListsTodosAndDropsStandIns() {
        val doc = jobj(
            "type" to j("doc"),
            "content" to jarr(
                listOf(
                    jobj(
                        "type" to j("paragraph"),
                        "content" to jarr(
                            listOf(
                                jobj("type" to j("text"), "text" to j("Hello "), "marks" to jarr(listOf(jobj("type" to j("bold"))))),
                                jobj("type" to j("text"), "text" to j("world"), "marks" to jarr(listOf(jobj("type" to j("bold")), jobj("type" to j("italic"))))),
                            ),
                        ),
                    ),
                    jobj(
                        "type" to j("paragraph"),
                        "content" to jarr(listOf(jobj("type" to j("text"), "text" to j("📎 Photo (in Telegram)")))),
                    ),
                    jobj(
                        "type" to j("codeBlock"),
                        "attrs" to jobj("language" to j("kt")),
                        "content" to jarr(listOf(jobj("type" to j("text"), "text" to j("val x = 1")))),
                    ),
                ),
            ),
        )
        val card = Card("c1", "v1", 1000L, false, 1L, jobj("type" to j("note"), "title" to j(""), "content" to doc, "tags" to jarr(emptyList())))
        val out = TelegramToText.fromCard(card)
        assertEquals("Hello world\nval x = 1", out.text)
        // Adjacent bold runs merge into one entity spanning "Hello world" (0..11).
        val bold = out.entities.first { it.type == "messageEntityBold" }
        assertEquals(0, bold.offset)
        assertEquals(11, bold.length)
        val italic = out.entities.first { it.type == "messageEntityItalic" }
        assertEquals(6, italic.offset)
        assertEquals(5, italic.length)
        val pre = out.entities.first { it.type == "messageEntityPre" }
        assertEquals("kt", pre.language)
        assertEquals(12, pre.offset)
        assertEquals(9, pre.length)

        // Todo prefixes checkbox + title.
        val todo = Card("c2", "v1", 1000L, false, 1L, jobj("type" to j("todo"), "title" to j("Buy milk"), "status" to j("done"), "content" to Doc.empty, "tags" to jarr(emptyList())))
        assertEquals("☑ Buy milk", TelegramToText.fromCard(todo).text)
        assertEquals(TelegramToText.randomIdLong("550e8400-e29b-41d4-a716-446655440000"), TelegramToText.randomIdLong("550e8400-e29b-41d4-a716-446655440000"))
    }

    @Test fun prioritizesOnScreenComingFilesThenNewest() {
        val coming = mapOf(
            "c1" to ComingChatQueue("c1", "user", 1L, 0L, "A", "v1", listOf(100L, 90L, 80L)),
            "c2" to ComingChatQueue("c2", "user", 2L, 0L, "B", "v2", listOf(200L, 150L)),
        )
        val want = TelegramFileOrder.Want("c1", listOf(80L, 90L), at = 10_000L)
        val pick1 = TelegramFileOrder.nextFiles(coming, want, now = 15_000L, busy = emptySet())
        assertNotNull(pick1)
        assertEquals("c1", pick1.chatId)
        assertEquals(listOf(80L, 90L), pick1.ids)
        assertTrue(pick1.onScreen)

        // Expired want falls back to chat with highest newest message ID (c2: 200).
        val pick2 = TelegramFileOrder.nextFiles(coming, want, now = 90_000L, busy = setOf("c2:200"))
        assertNotNull(pick2)
        assertEquals("c2", pick2.chatId)
        assertEquals(listOf(150L), pick2.ids)
        assertTrue(!pick2.onScreen)
    }

    @Test fun reconstructsStrippedJpgAndSplitsOverlappingEntities() {
        val stripped = byteArrayOf(1, 24, 32, 10, 20, 30)
        val jpg = TelegramLiveMapper.strippedPhotoToJpg(stripped)
        assertNotNull(jpg)
        assertEquals(0xff.toByte(), jpg[0])
        assertEquals(0xd8.toByte(), jpg[1])
        assertEquals(24.toByte(), jpg[164])
        assertEquals(32.toByte(), jpg[166])
        assertEquals(0xff.toByte(), jpg[jpg.size - 2])
        assertEquals(0xd9.toByte(), jpg[jpg.size - 1])
        assertNull(TelegramLiveMapper.strippedPhotoToJpg(byteArrayOf(0, 10, 10)))

        val entities = listOf(
            TlObject("messageEntityBold", mapOf("offset" to 0, "length" to 6)),
            TlObject("messageEntityItalic", mapOf("offset" to 3, "length" to 6)),
        )
        val out = TelegramLiveMapper.exportEntities("abcdefghi", entities)
        assertEquals(3, out.size)
        assertEquals("bold", out[0]["type"].str)
        assertEquals("abc", out[0]["text"].str)
        assertEquals("def", out[1]["text"].str)
        assertEquals(listOf("bold", "italic"), out[1]["types"].arr?.mapNotNull { it.str })
        assertEquals("italic", out[2]["type"].str)
        assertEquals("ghi", out[2]["text"].str)
    }

    @Test fun roundTripsTlObjectsAesIgeAndPqFactorization() {
        assertEquals(236, TelegramTl.layer)
        val req = TlObject(
            "messages.sendMessage",
            mapOf(
                "peer" to TlObject("inputPeerUser", mapOf("user_id" to 42L, "access_hash" to 999L)),
                "message" to "Hi!",
                "random_id" to 123456789L,
                "entities" to listOf(TlObject("messageEntityBold", mapOf("offset" to 0, "length" to 2))),
            ),
        )
        val encoded = TelegramTl.encode(req)
        val decoded = TelegramTl.decode(encoded) as TlObject
        assertEquals("messages.sendMessage", decoded.name)
        assertEquals("Hi!", decoded.str("message"))
        assertEquals(123456789L, decoded.long("random_id"))
        assertEquals(42L, decoded.obj("peer")?.long("user_id"))
        assertEquals(1, decoded.objList("entities").size)

        // AES-256-IGE round-trip
        val key = ByteArray(32) { (it * 7 + 1).toByte() }
        val iv = ByteArray(32) { (it * 11 + 3).toByte() }
        val plain = ByteArray(48) { (it + 5).toByte() }
        val enc = AesIge.encrypt(plain, key, iv)
        assertContentEquals(plain, AesIge.decrypt(enc, key, iv))

        // PQ factorization of two real primes
        val pExpected = BigInteger.valueOf(1000000007L)
        val qExpected = BigInteger.valueOf(1000000009L)
        val pqBytes = MtProtoCrypto.toFixedBytes(pExpected.multiply(qExpected), 8)
        val (p, q) = MtProtoCrypto.factorizePq(pqBytes)
        assertEquals(pExpected, MtProtoCrypto.fromUnsignedBytes(p))
        assertEquals(qExpected, MtProtoCrypto.fromUnsignedBytes(q))
    }

    @Test fun authenticatesIncomingMtProto2FramesAndRejectsTampering() {
        val authKey = ByteArray(256) { (it * 31 + 17).toByte() }
        val authKeyId = MtProtoCrypto.authKeyId(authKey)
        val sessionId = 0x1122334455667788L
        val body = TelegramTl.encode(TlObject("mt_pong", mapOf("msg_id" to 1L, "ping_id" to 99L)))
        fun buildFrame(
            keyId: Long = authKeyId,
            sess: Long = sessionId,
            msgId: Long = 1001L,
            bodyBytes: ByteArray = body,
            minPad: Int = 12,
            tamperByte: Int? = null,
        ): ByteArray {
            val rawLen = 32 + bodyBytes.size
            var padSize = (16 - (rawLen % 16)) % 16
            while (padSize < minPad) padSize += 16
            val plain = ByteArray(rawLen + padSize)
            java.nio.ByteBuffer.wrap(plain).order(java.nio.ByteOrder.LITTLE_ENDIAN)
                .putLong(77L)
                .putLong(sess)
                .putLong(msgId)
                .putInt(1)
                .putInt(bodyBytes.size)
                .put(bodyBytes)
            val msgKey = MtProtoCrypto.mtp2MsgKey(authKey, plain, fromClient = false)
            val (aesKey, aesIv) = MtProtoCrypto.mtp2KeyIv(authKey, msgKey, fromClient = false)
            val enc = AesIge.encrypt(plain, aesKey, aesIv)
            val frame = ByteArray(24 + enc.size)
            java.nio.ByteBuffer.wrap(frame).order(java.nio.ByteOrder.LITTLE_ENDIAN).putLong(keyId)
            System.arraycopy(msgKey, 0, frame, 8, 16)
            System.arraycopy(enc, 0, frame, 24, enc.size)
            if (tamperByte != null) frame[tamperByte] = (frame[tamperByte].toInt() xor 0x01).toByte()
            return frame
        }

        // Valid server frame succeeds
        val ok = MtProtoCrypto.decryptIncomingFrame(buildFrame(), authKey, authKeyId, sessionId)
        assertNotNull(ok)
        assertEquals(1001L, ok.msgId)
        assertContentEquals(body, ok.body)

        // Tampered ciphertext rejected via msg_key verification
        assertNull(MtProtoCrypto.decryptIncomingFrame(buildFrame(tamperByte = 30), authKey, authKeyId, sessionId))
        // Wrong auth_key_id rejected
        assertNull(MtProtoCrypto.decryptIncomingFrame(buildFrame(keyId = authKeyId xor 1L), authKey, authKeyId, sessionId))
        // Wrong session_id rejected
        assertNull(MtProtoCrypto.decryptIncomingFrame(buildFrame(sess = sessionId xor 1L), authKey, authKeyId, sessionId))
        // Even (client-parity) msg_id rejected
        assertNull(MtProtoCrypto.decryptIncomingFrame(buildFrame(msgId = 1000L), authKey, authKeyId, sessionId))
        // Too-short padding (<12 bytes) rejected (16-byte body -> 0-byte pad)
        assertNull(MtProtoCrypto.decryptIncomingFrame(buildFrame(bodyBytes = ByteArray(16) { 1 }, minPad = 0), authKey, authKeyId, sessionId))
    }

    @Test fun rejectsMalformedTlBoundsAndUnsafeDhParams() {
        // Negative / huge vector count rejected before allocating
        val badVec = java.nio.ByteBuffer.allocate(8).order(java.nio.ByteOrder.LITTLE_ENDIAN)
            .putInt(TelegramTl.VECTOR_ID)
            .putInt(0x7fffffff)
            .array()
        assertFailsWith<IllegalStateException> { TelegramTl.decode(badVec) }

        // Unsafe DH prime (too small) rejected
        assertFailsWith<IllegalArgumentException> {
            MtProtoCrypto.verifyDhParams(BigInteger.valueOf(2), BigInteger.valueOf(101), BigInteger.valueOf(50))
        }
        // new_nonce_hash length is 16 bytes
        val h1 = MtProtoCrypto.newNonceHash(ByteArray(32) { 1 }, 1, ByteArray(256) { 2 })
        assertEquals(16, h1.size)
    }

    @Test fun timeoutExceptionIsNotCancellationAndResetTransportPreservesAuthKey() {
        val timeout: Throwable = TelegramTimeoutException()
        assertTrue(timeout !is kotlinx.coroutines.CancellationException)

        val keyBytes = ByteArray(256) { (it * 7 + 3).toByte() }
        val keyB64 = java.util.Base64.getEncoder().encodeToString(keyBytes)
        val client = TelegramMtProtoClient(apiId = 1, apiHash = "hash")
        client.loadSession(TelegramSessionState(dcId = 5, authKeyBase64 = keyB64, serverSalt = 42L, timeOffset = -3L, userId = 99L))
        client.resetTransport()
        val snap = client.snapshotSession()
        assertEquals(5, snap.dcId)
        assertEquals(keyB64, snap.authKeyBase64)
        assertEquals(42L, snap.serverSalt)
        assertEquals(-3L, snap.timeOffset)
        assertEquals(99L, snap.userId)
        assertTrue(!client.isTransportConnected)

        // Invalid DC clamps back to DC 2 while preserving saved display metadata.
        client.loadSession(TelegramSessionState(dcId = 99, authKeyBase64 = keyB64, userId = 77L, displayName = "Bob", phone = "15550199"))
        val clamped = client.snapshotSession()
        assertEquals(2, clamped.dcId)
        assertEquals(77L, clamped.userId)
        assertEquals("Bob", clamped.displayName)
        assertEquals("15550199", clamped.phone)
    }

    @Test fun parsesTelegramStickerDocsAndComparesFileReferenceByContent() {
        val client = TelegramMtProtoClient(apiId = 1, apiHash = "hash")

        val refBytes1 = byteArrayOf(1, 2, 3, 4)
        val refBytes2 = byteArrayOf(1, 2, 3, 4)
        val refBytesDiff = byteArrayOf(1, 2, 3, 9)
        val d1 = TelegramMtProtoClient.TelegramStickerDoc(
            id = 100L, accessHash = 200L, fileReference = refBytes1, dcId = 2,
            mimeType = "image/webp", emoji = "🔥", isAnimated = false, isVideo = false,
            width = 512, height = 512, packId = "42", thumbSizeType = "s",
        )
        val d2 = d1.copy(fileReference = refBytes2)
        val d3 = d1.copy(fileReference = refBytesDiff)
        assertEquals(d1, d2)
        assertEquals(d1.hashCode(), d2.hashCode())
        assertTrue(d1 != d3)
        assertEquals("", d1.fileRef().location.str("thumb_size"))
        assertEquals("s", d1.thumbRef()?.location?.str("thumb_size"))
        assertNull(d1.copy(thumbSizeType = null).thumbRef())
        assertNull(d1.copy(thumbSizeType = "").thumbRef())

        // Video sticker prefers documentAttributeVideo dimensions, clamps < 64, and accepts photoSizeProgressive thumbs.
        val videoTl = TlObject(
            "document",
            mapOf(
                "id" to 9001L,
                "access_hash" to 777L,
                "file_reference" to byteArrayOf(9, 8),
                "dc_id" to 4,
                "mime_type" to "video/webm",
                "attributes" to listOf(
                    TlObject("documentAttributeSticker", mapOf("alt" to "😂", "stickerset" to TlObject("inputStickerSetID", mapOf("id" to 555L)))),
                    TlObject("documentAttributeImageSize", mapOf("w" to 256, "h" to 256)),
                    TlObject("documentAttributeVideo", mapOf("w" to 32, "h" to 512)),
                ),
                "thumbs" to listOf(
                    TlObject("photoStrippedSize", mapOf("type" to "i")),
                    TlObject("photoSizeProgressive", mapOf("type" to "m")),
                ),
            ),
        )
        val parsedVideo = client.parseStickerDoc(videoTl)
        assertNotNull(parsedVideo)
        assertTrue(parsedVideo.isVideo)
        assertTrue(!parsedVideo.isAnimated)
        assertEquals("😂", parsedVideo.emoji)
        assertEquals(64, parsedVideo.width)
        assertEquals(512, parsedVideo.height)
        assertEquals("555", parsedVideo.packId)
        assertEquals("m", parsedVideo.thumbSizeType)

        // Animated .tgs sticker with only vector/stripped thumbs yields null thumbSizeType, defaults size to 512, and honors packIdHint.
        val tgsTl = TlObject(
            "document",
            mapOf(
                "id" to 9002L,
                "access_hash" to 888L,
                "file_reference" to byteArrayOf(5),
                "dc_id" to 2,
                "mime_type" to "application/x-tgsticker",
                "attributes" to listOf(TlObject("documentAttributeSticker", mapOf("alt" to "🎉"))),
                "thumbs" to listOf(TlObject("photoPathSize", mapOf("type" to "j"))),
            ),
        )
        val parsedTgs = client.parseStickerDoc(tgsTl, packIdHint = "override-pack")
        assertNotNull(parsedTgs)
        assertTrue(parsedTgs.isAnimated)
        assertTrue(!parsedTgs.isVideo)
        assertEquals(512, parsedTgs.width)
        assertEquals(512, parsedTgs.height)
        assertEquals("override-pack", parsedTgs.packId)
        assertNull(parsedTgs.thumbSizeType)
        assertNull(parsedTgs.thumbRef())

        // Non-document or missing required fields returns null.
        assertNull(client.parseStickerDoc(TlObject("documentEmpty", mapOf("id" to 1L))))
        assertNull(client.parseStickerDoc(TlObject("document", mapOf("id" to 1L))))
    }
}
