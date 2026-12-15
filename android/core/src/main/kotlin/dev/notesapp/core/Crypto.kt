package dev.notesapp.core

import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import java.math.BigInteger
import java.security.KeyFactory
import java.security.KeyPairGenerator
import java.security.MessageDigest
import java.security.PrivateKey
import java.security.PublicKey
import java.security.SecureRandom
import java.security.interfaces.ECPublicKey
import java.security.spec.ECGenParameterSpec
import java.security.spec.ECPoint
import java.security.spec.ECPublicKeySpec
import java.security.spec.PKCS8EncodedKeySpec
import java.security.spec.X509EncodedKeySpec
import java.text.Normalizer
import java.util.Base64
import javax.crypto.Cipher
import javax.crypto.KeyAgreement
import javax.crypto.Mac
import javax.crypto.SecretKeyFactory
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.PBEKeySpec
import javax.crypto.spec.SecretKeySpec
import kotlin.math.pow

fun b64(bytes: ByteArray): String = Base64.getEncoder().encodeToString(bytes)
fun unb64(text: String?): ByteArray? = text?.let { runCatching { Base64.getDecoder().decode(it) }.getOrNull() }

/**
 * End-to-end encryption for private vaults, byte for byte as the web app's `crypto/vaultKeys.ts`. A card payload in an
 * encrypted vault is `e1:` + base64(iv + ciphertext + tag), AES-256-GCM, with the card's ID and vault as associated data.
 */
object VaultCrypto {
    const val PREFIX = "e1:"
    val wrapAAD = "notes-app vault key v1".toByteArray(Charsets.UTF_8)
    const val RECOVERY_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"
    private val random = SecureRandom()

    fun random(n: Int) = ByteArray(n).also(random::nextBytes)
    fun isEncrypted(payload: String) = payload.startsWith(PREFIX)
    private fun aad(cardId: String, vaultId: String) = "$cardId|$vaultId".toByteArray(Charsets.UTF_8)

    private const val GCM_IV_BYTES = 12
    private const val GCM_TAG_BYTES = 16
    private const val GCM_TAG_BITS = 128
    private const val GCM_MIN_SEALED_BYTES = GCM_IV_BYTES + GCM_TAG_BYTES

    /** AES-GCM: IV, then ciphertext and tag. */
    fun sealBytes(key: ByteArray, plain: ByteArray, aad: ByteArray?, iv: ByteArray = random(GCM_IV_BYTES)): ByteArray {
        val c = Cipher.getInstance("AES/GCM/NoPadding")
        c.init(Cipher.ENCRYPT_MODE, SecretKeySpec(key, "AES"), GCMParameterSpec(GCM_TAG_BITS, iv))
        if (aad != null) c.updateAAD(aad)
        return iv + c.doFinal(plain)
    }

    fun openBytes(key: ByteArray, sealed: ByteArray, aad: ByteArray?): ByteArray? = runCatching {
        if (sealed.size < GCM_MIN_SEALED_BYTES) return null
        val c = Cipher.getInstance("AES/GCM/NoPadding")
        c.init(Cipher.DECRYPT_MODE, SecretKeySpec(key, "AES"), GCMParameterSpec(GCM_TAG_BITS, sealed, 0, GCM_IV_BYTES))
        if (aad != null) c.updateAAD(aad)
        c.doFinal(sealed, GCM_IV_BYTES, sealed.size - GCM_IV_BYTES)
    }.getOrNull()

    fun seal(key: ByteArray, plain: ByteArray, aad: ByteArray) = b64(sealBytes(key, plain, aad))
    fun open(key: ByteArray, sealed: String, aad: ByteArray) = unb64(sealed)?.takeIf { it.size >= GCM_MIN_SEALED_BYTES }?.let { openBytes(key, it, aad) }

    fun encryptPayload(key: ByteArray, text: String, cardId: String, vaultId: String) = PREFIX + seal(key, text.toByteArray(Charsets.UTF_8), aad(cardId, vaultId))
    fun decryptPayload(key: ByteArray, data: String, cardId: String, vaultId: String): String? {
        if (!isEncrypted(data)) return null
        return open(key, data.removePrefix(PREFIX), aad(cardId, vaultId))?.toString(Charsets.UTF_8)
    }

    /** The recovery key as typed: case, spaces and dashes don't matter, and look-alike letters are forgiven. */
    fun normalizeRecoveryKey(text: String): String? {
        val clean = text.uppercase().filter { !it.isWhitespace() && it != '-' }.replace("O", "0").replace("I", "1").replace("L", "1")
        return clean.takeIf { it.length == 32 && it.all { c -> c in RECOVERY_ALPHABET } }
    }

    fun recoveryKek(text: String): ByteArray? = normalizeRecoveryKey(text)?.let { MessageDigest.getInstance("SHA-256").digest("notes-app recovery v1:$it".toByteArray(Charsets.UTF_8)) }

    fun unlock(encryption: JsonElement, recoveryKey: String): ByteArray? {
        val kek = recoveryKek(recoveryKey) ?: return null
        return open(kek, encryption["recovery"].str ?: return null, wrapAAD)
    }
}

/** Opening private vaults with their PIN, as the web app's `domain/pin.ts`. */
object VaultPin {
    const val MIN_LENGTH = 4

    fun pbkdf2(pin: String, salt: ByteArray, iterations: Int): ByteArray =
        SecretKeyFactory.getInstance("PBKDF2WithHmacSHA256").generateSecret(PBEKeySpec(pin.toCharArray(), salt, iterations, 256)).encoded

    fun verify(pin: String, stored: JsonElement?): Boolean {
        val salt = unb64(stored["salt"].str) ?: return false
        val expected = unb64(stored["hash"].str) ?: return false
        val iterations = stored["iterations"].long ?: return false
        if (iterations !in 1..10_000_000) return false
        return MessageDigest.isEqual(pbkdf2(pin, salt, iterations.toInt()), expected)
    }

    /** A verifier for a PIN: PBKDF2-SHA256, 300,000 rounds, a random salt. */
    fun hash(pin: String): JsonObject {
        val salt = VaultCrypto.random(16)
        return jobj("salt" to j(b64(salt)), "hash" to j(b64(pbkdf2(pin, salt, 300_000))), "iterations" to j(300_000L))
    }

    /** How soon someone with a copy of the server's data could try every PIN like this one offline (`pinFoundWithin`). */
    fun foundWithin(pin: String): String? {
        if (pin.isEmpty()) return null
        val kinds = when {
            pin.all { it in '0'..'9' } -> 10.0
            pin.all { it in 'a'..'z' } -> 26.0
            pin.all { it in 'a'..'z' || it in 'A'..'Z' } -> 52.0
            pin.all { it in 'a'..'z' || it in 'A'..'Z' || it in '0'..'9' } -> 62.0
            else -> 95.0
        }
        val seconds = kinds.pow(pin.codePointCount(0, pin.length).toDouble()) / 10_000.0
        val spans = listOf(
            60.0 to "under a minute",
            3_600.0 to "under an hour",
            86_400.0 to "under a day",
            30.0 * 86_400.0 to "under a month",
            365.0 * 86_400.0 to "under a year",
        )
        return spans.firstOrNull { seconds < it.first }?.second
    }
}

/** Making and sharing encrypted vaults' keys, as the web app's `crypto/vaultKeys.ts`, byte for byte. */
object VaultKeys {
    private val memberAAD = "notes-app member key v1".toByteArray()
    private val grantInfo = "notes-app vault grant v1".toByteArray()

    data class Kdf(val memory: Int = 19_456, val iterations: Int = 2, val parallelism: Int = 1)

    fun pinKey(pin: String, kdf: JsonElement?): ByteArray? {
        if (kdf["name"].str != "argon2id") return null
        val salt = unb64(kdf["salt"].str) ?: return null
        val memory = kdf["memory"].long ?: return null
        val iterations = kdf["iterations"].long ?: return null
        val parallelism = kdf["parallelism"].long ?: return null
        if (memory !in 8..262_144 || iterations !in 1..16 || parallelism !in 1..4 || memory * iterations > 524_288L) return null
        return Argon2id.hash(Normalizer.normalize(pin, Normalizer.Form.NFC).toByteArray(), salt, memoryKiB = memory.toInt(), iterations = iterations.toInt(), parallelism = parallelism.toInt(), length = 32)
    }

    private fun newKdf(k: Kdf) = jobj("name" to j("argon2id"), "salt" to j(b64(VaultCrypto.random(16))), "memory" to j(k.memory.toLong()), "iterations" to j(k.iterations.toLong()), "parallelism" to j(k.parallelism.toLong()))

    /** Recovery keys: 160 random bits in Crockford base32, grouped in fours. */
    fun base32(bytes: ByteArray): String {
        var bits = 0
        var value = 0
        val out = StringBuilder()
        for (b in bytes) {
            value = (value shl 8) or (b.toInt() and 0xFF)
            bits += 8
            while (bits >= 5) { out.append(VaultCrypto.RECOVERY_ALPHABET[(value ushr (bits - 5)) and 31]); bits -= 5 }
            value = value and ((1 shl bits) - 1)
        }
        return out.chunked(4).joinToString("-")
    }

    data class NewKey(val key: ByteArray, val encryption: JsonObject, val recoveryKey: String)

    fun create(pin: String, kdf: Kdf = Kdf()): NewKey {
        val raw = VaultCrypto.random(32)
        val recoveryKey = base32(VaultCrypto.random(20))
        val params = newKdf(kdf)
        return NewKey(
            raw,
            jobj("version" to j(1), "kdf" to params, "wrapped" to j(VaultCrypto.seal(pinKey(pin, params)!!, raw, VaultCrypto.wrapAAD)), "recovery" to j(VaultCrypto.seal(VaultCrypto.recoveryKek(recoveryKey)!!, raw, VaultCrypto.wrapAAD))),
            recoveryKey,
        )
    }

    fun changePin(encryption: JsonElement, key: ByteArray, newPin: String, kdf: Kdf = Kdf()): JsonObject {
        val params = newKdf(kdf)
        return (encryption as JsonObject).with("kdf", params).with("wrapped", j(VaultCrypto.seal(pinKey(newPin, params)!!, key, VaultCrypto.wrapAAD)))
    }

    fun isMemberCopy(encryption: JsonElement?) = encryption.obj?.containsKey("member") == true

    fun unlock(encryption: JsonElement, pin: String, vaultId: String): ByteArray? {
        if (isMemberCopy(encryption)) {
            val member = encryption["member"]?.takeUnless { it is JsonNull } ?: return null
            return openMemberKey(member, pin, vaultId)
        }
        val kek = pinKey(pin, encryption["kdf"]) ?: return null
        return VaultCrypto.open(kek, encryption["wrapped"].str ?: return null, VaultCrypto.wrapAAD)
    }

    // A member's copy: P-256 key agreement.

    private val ecSpec = ECGenParameterSpec("secp256r1")
    private fun ecParams() = (KeyPairGenerator.getInstance("EC").apply { initialize(ecSpec) }.generateKeyPair().public as ECPublicKey).params

    private const val P256_COORD_BYTES = 32
    private const val P256_UNCOMPRESSED_PREFIX = 0x04.toByte()
    private const val P256_RAW_KEY_BYTES = 1 + P256_COORD_BYTES * 2

    /** An uncompressed point, as WebCrypto's `raw` export of a P-256 public key: 0x04, X, Y. */
    private fun raw(pub: ECPublicKey): ByteArray {
        fun fixed(n: BigInteger) = n.toByteArray().let { b ->
            if (b.size > P256_COORD_BYTES) b.copyOfRange(b.size - P256_COORD_BYTES, b.size)
            else ByteArray(P256_COORD_BYTES - b.size) + b
        }
        return byteArrayOf(P256_UNCOMPRESSED_PREFIX) + fixed(pub.w.affineX) + fixed(pub.w.affineY)
    }

    private fun fromRaw(bytes: ByteArray): ECPublicKey {
        val x = BigInteger(1, bytes.copyOfRange(1, 1 + P256_COORD_BYTES))
        val y = BigInteger(1, bytes.copyOfRange(1 + P256_COORD_BYTES, P256_RAW_KEY_BYTES))
        return KeyFactory.getInstance("EC").generatePublic(ECPublicKeySpec(ECPoint(x, y), ecParams())) as ECPublicKey
    }

    private fun hkdf(secret: ByteArray, salt: ByteArray, info: ByteArray): ByteArray {
        val mac = Mac.getInstance("HmacSHA256")
        mac.init(SecretKeySpec(salt, "HmacSHA256"))
        val prk = mac.doFinal(secret)
        mac.init(SecretKeySpec(prk, "HmacSHA256"))
        return mac.doFinal(info + byteArrayOf(1)).copyOf(32)
    }

    private fun agree(private: PrivateKey, public: PublicKey): ByteArray =
        KeyAgreement.getInstance("ECDH").apply { init(private); doPhase(public, true) }.generateSecret()

    private fun grantAAD(vaultId: String) = "grant|$vaultId".toByteArray()

    /** A new key pair for asking a vault's owner for its key, the private half wrapped under the member's PIN. */
    fun request(pin: String, kdf: Kdf = Kdf()): JsonObject {
        val pair = KeyPairGenerator.getInstance("EC").apply { initialize(ecSpec) }.generateKeyPair()
        val params = newKdf(kdf)
        return jobj("kdf" to params, "wrapped" to j(VaultCrypto.seal(pinKey(pin, params)!!, pair.private.encoded, memberAAD)), "public" to j(b64(pair.public.encoded)), "grant" to JsonNull)
    }

    /** Seals a vault key for a member's public key: an ephemeral public half, then the key sealed under ECDH and HKDF. */
    fun grant(vaultKey: ByteArray, memberPublic: String, vaultId: String): String {
        val member = unb64(memberPublic)!!
        val theirs = KeyFactory.getInstance("EC").generatePublic(X509EncodedKeySpec(member))
        val pair = KeyPairGenerator.getInstance("EC").apply { initialize(ecSpec) }.generateKeyPair()
        val ephemeral = raw(pair.public as ECPublicKey)
        val key = hkdf(agree(pair.private, theirs), ephemeral, grantInfo + member)
        return b64(ephemeral + VaultCrypto.sealBytes(key, vaultKey, grantAAD(vaultId)))
    }

    private fun openMemberKey(member: JsonElement, pin: String, vaultId: String): ByteArray? = runCatching {
        val grant = unb64(member["grant"].str) ?: return null
        val publicBytes = unb64(member["public"].str) ?: return null
        val kek = pinKey(pin, member["kdf"]) ?: return null
        val privateBytes = VaultCrypto.open(kek, member["wrapped"].str ?: return null, memberAAD) ?: return null
        val private = KeyFactory.getInstance("EC").generatePrivate(PKCS8EncodedKeySpec(privateBytes))
        val ephemeral = grant.copyOfRange(0, P256_RAW_KEY_BYTES)
        val key = hkdf(agree(private, fromRaw(ephemeral)), ephemeral, grantInfo + publicBytes)
        VaultCrypto.openBytes(key, grant.copyOfRange(P256_RAW_KEY_BYTES, grant.size), grantAAD(vaultId))
    }.getOrNull()

    fun changeMemberPin(vaultKey: ByteArray, newPin: String, vaultId: String, kdf: Kdf = Kdf()): JsonObject {
        val next = request(newPin, kdf)
        return next.with("grant", j(grant(vaultKey, next["public"].str!!, vaultId)))
    }

    private fun code(bytes: ByteArray) = (0 until 8 step 2).joinToString(" ") { i -> String.format(java.util.Locale.US, "%04d", (((bytes[i].toInt() and 0xFF) shl 8) or (bytes[i + 1].toInt() and 0xFF)) % 10_000) }

    fun keyCode(publicKey: String) = code(MessageDigest.getInstance("SHA-256").digest(unb64(publicKey) ?: ByteArray(0)))

    /** The tag of nothing sealed under a nonce of zeros, bound to the vault. */
    fun vaultKeyCode(key: ByteArray, vaultId: String): String {
        val sealed = VaultCrypto.sealBytes(key, ByteArray(0), "key check|$vaultId".toByteArray(), ByteArray(12))
        return code(sealed.copyOfRange(12, sealed.size))
    }

    private fun commentAAD(cardId: String, vaultId: String) = "comment|$cardId|$vaultId".toByteArray()
    fun encryptComment(key: ByteArray, body: String, cardId: String, vaultId: String) = VaultCrypto.PREFIX + VaultCrypto.seal(key, body.toByteArray(), commentAAD(cardId, vaultId))
    fun decryptComment(key: ByteArray, body: String, cardId: String, vaultId: String): String? =
        if (!VaultCrypto.isEncrypted(body)) null else VaultCrypto.open(key, body.removePrefix(VaultCrypto.PREFIX), commentAAD(cardId, vaultId))?.decodeToString()
}

/** Photos and files of encrypted vaults, sealed as the web app's `crypto/attachmentSeal.ts`. */
object AttachmentSeal {
    private val magic = byteArrayOf(0x6E, 0x61, 0x65, 0x31)
    const val PIECE = 1024 * 1024
    private const val TAG = 16

    @Serializable
    data class Facts(val mime: String, val size: Int, val name: String? = null, val width: Double? = null, val height: Double? = null, val duration: Double? = null)

    /** PADMÉ length padding (matching `attachmentSeal.ts`) to hide exact attachment sizes; `open()` validates against this exact bucket. */
    fun padded(size: Int): Int {
        if (size < 2) return size
        val msbBit = 31 - size.countLeadingZeroBits()
        val bucketBits = (31 - msbBit.countLeadingZeroBits()) + 1
        val step = 1 shl (msbBit - bucketBits)
        return (size + step - 1) / step * step
    }

    private fun u32(d: ByteArray, at: Int) = ((d[at].toInt() and 0xFF) shl 24) or ((d[at + 1].toInt() and 0xFF) shl 16) or ((d[at + 2].toInt() and 0xFF) shl 8) or (d[at + 3].toInt() and 0xFF)
    private fun u16(d: ByteArray, at: Int) = ((d[at].toInt() and 0xFF) shl 8) or (d[at + 1].toInt() and 0xFF)

    private data class Header(val vaultId: String, val pieceBytes: Int, val bodyAt: Int, val facts: ByteArray)

    private const val MAX_PIECE = 16 * 1024 * 1024

    private fun readHeader(d: ByteArray): Header? {
        if (d.size < 14 || !d.copyOfRange(0, 4).contentEquals(magic)) return null
        val pieceBytes = u32(d, 4)
        val idLength = u16(d, 8)
        val factsAt = 10 + idLength
        if (pieceBytes !in 1..MAX_PIECE || d.size < factsAt + 4) return null
        val factsLength = u32(d, factsAt)
        val bodyAt = factsAt + 4 + factsLength
        if (factsLength < 12 + TAG || factsLength > 64 * 1024 || bodyAt < factsAt + 4 || d.size < bodyAt) return null
        return Header(d.copyOfRange(10, factsAt).toString(Charsets.UTF_8), pieceBytes, bodyAt, d.copyOfRange(factsAt + 4, bodyAt))
    }

    fun sealedVault(d: ByteArray) = readHeader(d)?.vaultId
    private fun factsAAD(id: String, vaultId: String) = "notes-app attachment v1|$id|$vaultId".toByteArray(Charsets.UTF_8)
    // STREAM chunk nonce: last-chunk flag in byte 11 prevents ciphertext truncation attacks.
    private fun nonce(index: Int, last: Boolean) = ByteArray(12).also { n -> n[0] = (index ushr 24).toByte(); n[1] = (index ushr 16).toByte(); n[2] = (index ushr 8).toByte(); n[3] = index.toByte(); n[11] = if (last) 1 else 0 }

    fun open(d: ByteArray, id: String, vaultKey: ByteArray): Pair<ByteArray, Facts>? {
        val header = readHeader(d) ?: return null
        val plain = VaultCrypto.openBytes(vaultKey, header.facts, factsAAD(id, header.vaultId)) ?: return null
        val told = parseJson(plain.toString(Charsets.UTF_8)) ?: return null
        val facts = runCatching { json.decodeFromJsonElement(Facts.serializer(), told) }.getOrNull() ?: return null
        if (facts.size < 0) return null
        val key = unb64(told["k"].str) ?: return null
        if (key.size != 32) return null
        val sealedPiece = header.pieceBytes + TAG
        val body = d.size - header.bodyAt
        if (body < TAG) return null
        val count = maxOf(1, (body + sealedPiece - 1) / sealedPiece)
        val totalPlain = body.toLong() - count.toLong() * TAG
        if (totalPlain < facts.size.toLong() || (totalPlain != padded(facts.size).toLong() && totalPlain != facts.size.toLong())) return null
        val result = ByteArray(facts.size)
        val keySpec = SecretKeySpec(key, "AES")
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        var plainOff = 0
        for (i in 0 until count) {
            val at = header.bodyAt + i * sealedPiece
            val pieceLen = minOf(d.size, at + sealedPiece) - at
            if (pieceLen < TAG) return null
            val plainPieceLen = pieceLen - TAG
            try {
                cipher.init(Cipher.DECRYPT_MODE, keySpec, GCMParameterSpec(128, nonce(i, i == count - 1)))
                if (plainOff + plainPieceLen <= facts.size) {
                    cipher.doFinal(d, at, pieceLen, result, plainOff)
                } else {
                    val tmp = cipher.doFinal(d, at, pieceLen)
                    val take = maxOf(0, minOf(tmp.size, facts.size - plainOff))
                    if (take > 0) tmp.copyInto(result, plainOff, 0, take)
                }
            } catch (_: Exception) {
                return null
            }
            plainOff += plainPieceLen
        }
        return result to facts
    }

    fun seal(data: ByteArray, id: String, vaultId: String, vaultKey: ByteArray, facts: Facts): ByteArray {
        val raw = VaultCrypto.random(32)
        var text = json.encodeToJsonElement(Facts.serializer(), facts.copy(size = data.size)).let { (it as JsonObject).with("k", j(b64(raw))) }.sortedText().toByteArray()
        text += ByteArray((text.size + 127) / 128 * 128 - text.size) { 0x20 }
        val sealedFacts = VaultCrypto.sealBytes(vaultKey, text, factsAAD(id, vaultId))
        val vault = vaultId.toByteArray()
        val paddedLen = padded(data.size)
        val count = maxOf(1, (paddedLen + PIECE - 1) / PIECE)
        val headerSize = magic.size + 4 + 2 + vault.size + 4 + sealedFacts.size
        val out = ByteArray(headerSize + paddedLen + count * TAG)
        var pos = 0
        fun putBytes(b: ByteArray) { b.copyInto(out, pos); pos += b.size }
        fun putBe(v: Int, n: Int) { for (k in 0 until n) out[pos++] = (v ushr (8 * (n - 1 - k))).toByte() }
        putBytes(magic); putBe(PIECE, 4); putBe(vault.size, 2); putBytes(vault); putBe(sealedFacts.size, 4); putBytes(sealedFacts)
        val keySpec = SecretKeySpec(raw, "AES")
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        val empty = ByteArray(0)
        for (i in 0 until count) {
            val start = i * PIECE
            val pieceLen = minOf(PIECE, paddedLen - start)
            cipher.init(Cipher.ENCRYPT_MODE, keySpec, GCMParameterSpec(128, nonce(i, i == count - 1)))
            pos += when {
                pieceLen == 0 -> cipher.doFinal(empty, 0, 0, out, pos)
                start + pieceLen <= data.size -> cipher.doFinal(data, start, pieceLen, out, pos)
                else -> {
                    val padPiece = ByteArray(pieceLen)
                    val avail = maxOf(0, data.size - start)
                    if (avail > 0) data.copyInto(padPiece, 0, start, start + avail)
                    cipher.doFinal(padPiece, 0, pieceLen, out, pos)
                }
            }
        }
        return out
    }
}
