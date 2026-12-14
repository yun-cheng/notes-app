package dev.notesapp.core

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.TimeoutCancellationException
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.Serializable
import java.io.ByteArrayOutputStream
import java.io.DataInputStream
import java.io.DataOutputStream
import java.math.BigInteger
import java.net.InetSocketAddress
import java.net.Socket
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.security.MessageDigest
import java.security.SecureRandom
import java.util.Base64
import javax.crypto.Cipher
import javax.crypto.Mac
import javax.crypto.spec.SecretKeySpec

// ---------------------------------------------------------------------------
// 1. AES-256-IGE & MTProto 2.0 cryptographic primitives
// ---------------------------------------------------------------------------

object AesIge {
    private fun xor16(a: ByteArray, aOff: Int, b: ByteArray, bOff: Int, out: ByteArray, outOff: Int) {
        for (i in 0 until 16) out[outOff + i] = (a[aOff + i].toInt() xor b[bOff + i].toInt()).toByte()
    }

    fun encrypt(plain: ByteArray, key: ByteArray, iv: ByteArray): ByteArray {
        require(plain.size % 16 == 0) { "AES-IGE plaintext must be 16-byte aligned" }
        require(key.size == 32 && iv.size == 32) { "AES-256-IGE requires 32-byte key and IV" }
        val cipher = Cipher.getInstance("AES/ECB/NoPadding").apply { init(Cipher.ENCRYPT_MODE, SecretKeySpec(key, "AES")) }
        val out = ByteArray(plain.size)
        val xPrev = iv.copyOfRange(16, 32)
        val yPrev = iv.copyOfRange(0, 16)
        val block = ByteArray(16)
        val enc = ByteArray(16)
        var off = 0
        while (off < plain.size) {
            xor16(plain, off, yPrev, 0, block, 0)
            cipher.update(block, 0, 16, enc, 0)
            xor16(enc, 0, xPrev, 0, out, off)
            System.arraycopy(plain, off, xPrev, 0, 16)
            System.arraycopy(out, off, yPrev, 0, 16)
            off += 16
        }
        return out
    }

    fun decrypt(ciphertext: ByteArray, key: ByteArray, iv: ByteArray): ByteArray {
        require(ciphertext.size % 16 == 0) { "AES-IGE ciphertext must be 16-byte aligned" }
        require(key.size == 32 && iv.size == 32) { "AES-256-IGE requires 32-byte key and IV" }
        val cipher = Cipher.getInstance("AES/ECB/NoPadding").apply { init(Cipher.DECRYPT_MODE, SecretKeySpec(key, "AES")) }
        val out = ByteArray(ciphertext.size)
        val xPrev = iv.copyOfRange(16, 32)
        val yPrev = iv.copyOfRange(0, 16)
        val block = ByteArray(16)
        val dec = ByteArray(16)
        var off = 0
        while (off < ciphertext.size) {
            xor16(ciphertext, off, xPrev, 0, block, 0)
            cipher.update(block, 0, 16, dec, 0)
            xor16(dec, 0, yPrev, 0, out, off)
            System.arraycopy(out, off, xPrev, 0, 16)
            System.arraycopy(ciphertext, off, yPrev, 0, 16)
            off += 16
        }
        return out
    }
}

object MtProtoCrypto {
    private val rng = SecureRandom()

    data class RsaPublicKey(val fingerprintHex: String, val modulusHex: String, val exponentHex: String) {
        val fingerprintLong: Long get() = fingerprintHex.toULong(16).toLong()
        val n: BigInteger get() = BigInteger(modulusHex, 16)
        val e: BigInteger get() = BigInteger(exponentHex, 16)
    }

    // Current Telegram production RSA-2048 public keys (from Telegram / @mtcute).
    val PRODUCTION_RSA_KEYS = listOf(
        RsaPublicKey(
            "b25898df208d2603",
            "c8c11d635691fac091dd9489aedced2932aa8a0bcefef05fa800892d9b52ed03200865c9e97211cb2ee6c7ae96d3fb0e15aeffd66019b44a08a240cfdd2868a85e1f54d6fa5deaa041f6941ddf302690d61dc476385c2fa655142353cb4e4b59f6e5b6584db76fe8b1370263246c010c93d011014113ebdf987d093f9d37c2be48352d69a1683f8f6e6c2167983c761e3ab169fde5daaa12123fa1beab621e4da5935e9c198f82f35eae583a99386d8110ea6bd1abb0f568759f62694419ea5f69847c43462abef858b4cb5edc84e7b9226cd7bd7e183aa974a712c079dde85b9dc063b8a5c08e8f859c0ee5dcd824c7807f20153361a7f63cfd2a433a1be7f5",
            "010001",
        ),
        RsaPublicKey(
            "d09d1d85de64fd85",
            "e8bb3305c0b52c6cf2afdf7637313489e63e05268e5badb601af417786472e5f93b85438968e20e6729a301c0afc121bf7151f834436f7fda680847a66bf64accec78ee21c0b316f0edafe2f41908da7bd1f4a5107638eeb67040ace472a14f90d9f7c2b7def99688ba3073adb5750bb02964902a359fe745d8170e36876d4fd8a5d41b2a76cbff9a13267eb9580b2d06d10357448d20d9da2191cb5d8c93982961cdfdeda629e37f1fb09a0722027696032fe61ed663db7a37f6f263d370f69db53a0dc0a1748bdaaff6209d5645485e6e001d1953255757e4b8e42813347b11da6ab500fd0ace7e6dfa3736199ccaf9397ed0745a427dcfa6cd67bcb1acff3",
            "010001",
        ),
    )

    fun sha1(vararg parts: ByteArray): ByteArray {
        val md = MessageDigest.getInstance("SHA-1")
        for (p in parts) md.update(p)
        return md.digest()
    }

    fun sha256(vararg parts: ByteArray): ByteArray {
        val md = MessageDigest.getInstance("SHA-256")
        for (p in parts) md.update(p)
        return md.digest()
    }

    fun randomBytes(n: Int): ByteArray = ByteArray(n).also { rng.nextBytes(it) }

    fun toFixedBytes(v: BigInteger, size: Int): ByteArray {
        val raw = v.toByteArray()
        val out = ByteArray(size)
        val srcOff = if (raw.size > size) raw.size - size else 0
        val dstOff = if (raw.size < size) size - raw.size else 0
        val len = minOf(raw.size, size)
        System.arraycopy(raw, srcOff, out, dstOff, len)
        return out
    }

    fun fromUnsignedBytes(b: ByteArray): BigInteger = BigInteger(1, b)

    /** Factors 64-bit semiprime `pq` into `(p, q)` with `p <= q` using Brent's Pollard-rho. */
    fun factorizePq(pqBytes: ByteArray): Pair<ByteArray, ByteArray> {
        val n = fromUnsignedBytes(pqBytes)
        if (!n.testBit(0)) {
            val p = BigInteger.TWO
            val q = n.divide(p)
            return trimBigInt(p) to trimBigInt(q)
        }
        var g = BigInteger.ONE
        var seed = 1L
        while (g == BigInteger.ONE || g == n) {
            var y = BigInteger.valueOf((seed * 7 + 3) % 1000 + 1)
            val c = BigInteger.valueOf((seed * 13 + 5) % 1000 + 1)
            val m = 128
            var r = 1
            var qAcc = BigInteger.ONE
            var x = y
            var ys = y
            g = BigInteger.ONE
            while (g == BigInteger.ONE) {
                x = y
                repeat(r) { y = y.multiply(y).add(c).mod(n) }
                var k = 0
                while (k < r && g == BigInteger.ONE) {
                    ys = y
                    val bound = minOf(m, r - k)
                    repeat(bound) {
                        y = y.multiply(y).add(c).mod(n)
                        qAcc = qAcc.multiply(x.subtract(y).abs()).mod(n)
                    }
                    g = qAcc.gcd(n)
                    k += m
                }
                r *= 2
            }
            if (g == n) {
                do {
                    ys = ys.multiply(ys).add(c).mod(n)
                    g = x.subtract(ys).abs().gcd(n)
                } while (g == BigInteger.ONE)
            }
            seed++
        }
        val other = n.divide(g)
        val p = minOf(g, other)
        val q = maxOf(g, other)
        return trimBigInt(p) to trimBigInt(q)
    }

    private fun trimBigInt(v: BigInteger): ByteArray {
        val raw = v.toByteArray()
        return if (raw.size > 1 && raw[0].toInt() == 0) raw.copyOfRange(1, raw.size) else raw
    }

    /** MTProto 2.0 `rsa_pad` encryption for `p_q_inner_data_dc`. */
    fun rsaPad(data: ByteArray, key: RsaPublicKey): ByteArray {
        require(data.size <= 144) { "rsaPad payload exceeds 144 bytes" }
        val padded = ByteArray(192)
        System.arraycopy(data, 0, padded, 0, data.size)
        val randTail = randomBytes(192 - data.size)
        System.arraycopy(randTail, 0, padded, data.size, randTail.size)
        val n = key.n
        val e = key.e
        while (true) {
            val aesKey = randomBytes(32)
            val aesIv = ByteArray(32)
            val hash = sha256(aesKey, padded)
            val dataWithHash = ByteArray(224)
            // Reversed 192-byte padded payload + 32-byte hash
            for (i in 0 until 192) dataWithHash[i] = padded[191 - i]
            System.arraycopy(hash, 0, dataWithHash, 192, 32)
            val encrypted = AesIge.encrypt(dataWithHash, aesKey, aesIv)
            val encHash = sha256(encrypted)
            val keyXor = ByteArray(32) { i -> (aesKey[i].toInt() xor encHash[i].toInt()).toByte() }
            val combined = ByteArray(256)
            System.arraycopy(keyXor, 0, combined, 0, 32)
            System.arraycopy(encrypted, 0, combined, 32, 224)
            val big = fromUnsignedBytes(combined)
            if (big < n) {
                return toFixedBytes(big.modPow(e, n), 256)
            }
        }
    }

    /** Temporary AES-IGE key & IV from `server_nonce` and `new_nonce` during DH handshake. */
    fun dhKeyIv(serverNonce: ByteArray, newNonce: ByteArray): Pair<ByteArray, ByteArray> {
        val h1 = sha1(newNonce, serverNonce)
        val h2 = sha1(serverNonce, newNonce)
        val h3 = sha1(newNonce, newNonce)
        val key = ByteArray(32)
        System.arraycopy(h1, 0, key, 0, 20)
        System.arraycopy(h2, 0, key, 20, 12)
        val iv = ByteArray(32)
        System.arraycopy(h2, 12, iv, 0, 8)
        System.arraycopy(h3, 0, iv, 8, 20)
        System.arraycopy(newNonce, 0, iv, 28, 4)
        return key to iv
    }

    /** MTProto 2.0 `auth_key_id` (last 8 bytes of SHA-1(authKey), little-endian Long). */
    fun authKeyId(authKey: ByteArray): Long {
        val h = sha1(authKey)
        return ByteBuffer.wrap(h, 12, 8).order(ByteOrder.LITTLE_ENDIAN).long
    }

    /** MTProto 2.0 AES key and IV from `authKey`, `msgKey`, and direction (`fromClient = true` -> x=0, else x=8). */
    fun mtp2KeyIv(authKey: ByteArray, msgKey: ByteArray, fromClient: Boolean): Pair<ByteArray, ByteArray> {
        val x = if (fromClient) 0 else 8
        val a = sha256(msgKey, authKey.copyOfRange(x, x + 36))
        val b = sha256(authKey.copyOfRange(40 + x, 40 + x + 36), msgKey)
        val key = ByteArray(32)
        System.arraycopy(a, 0, key, 0, 8)
        System.arraycopy(b, 8, key, 8, 16)
        System.arraycopy(a, 24, key, 24, 8)
        val iv = ByteArray(32)
        System.arraycopy(b, 0, iv, 0, 8)
        System.arraycopy(a, 8, iv, 8, 16)
        System.arraycopy(b, 24, iv, 24, 8)
        return key to iv
    }

    fun mtp2MsgKey(authKey: ByteArray, paddedPlain: ByteArray, fromClient: Boolean): ByteArray {
        val x = if (fromClient) 0 else 8
        val large = sha256(authKey.copyOfRange(88 + x, 88 + x + 32), paddedPlain)
        return large.copyOfRange(8, 24)
    }

    /** MTProto 2.0 `new_nonce_hash{1,2,3}` (last 16 bytes of SHA-1(new_nonce || num || auth_key_aux_hash)). */
    fun newNonceHash(newNonce: ByteArray, num: Byte, authKey: ByteArray): ByteArray {
        val auxHash = sha1(authKey).copyOfRange(0, 8)
        return sha1(newNonce, byteArrayOf(num), auxHash).copyOfRange(4, 20)
    }

    private val DH_MIN_BOUND = BigInteger.ONE.shiftLeft(2048 - 64)

    /** Verifies MTProto 2.0 DH parameters: 2048-bit prime, safe generator `g`, and `g_a`/`g_b` safety range. */
    fun verifyDhParams(g: BigInteger, p: BigInteger, gVal: BigInteger) {
        require(g in BigInteger.valueOf(2)..BigInteger.valueOf(7)) { "Unsafe DH generator: $g" }
        require(p.bitLength() == 2048) { "DH prime must be 2048 bits (got ${p.bitLength()})" }
        require(p.isProbablePrime(30)) { "DH prime failed primality check" }
        require(gVal > BigInteger.ONE && gVal < p.subtract(BigInteger.ONE)) { "DH public value out of range (1, p-1)" }
        require(gVal >= DH_MIN_BOUND && gVal <= p.subtract(DH_MIN_BOUND)) { "DH public value outside safe 2^(2048-64) margin" }
    }

    data class DecryptedIncomingFrame(
        val salt: Long,
        val sessionId: Long,
        val msgId: Long,
        val seqNo: Int,
        val body: ByteArray,
    )

    /** Decrypts and authenticates an incoming MTProto 2.0 server frame (verifying auth_key_id, msg_key, session_id, msg_id parity, and padding). */
    fun decryptIncomingFrame(
        frame: ByteArray,
        authKey: ByteArray,
        expectedAuthKeyId: Long,
        expectedSessionId: Long,
    ): DecryptedIncomingFrame? {
        if (frame.size < 40) return null
        val encLen = frame.size - 24
        if (encLen % 16 != 0) return null
        val frameKeyId = ByteBuffer.wrap(frame, 0, 8).order(ByteOrder.LITTLE_ENDIAN).long
        if (frameKeyId != expectedAuthKeyId) return null
        val msgKey = frame.copyOfRange(8, 24)
        val enc = frame.copyOfRange(24, frame.size)
        val (aesKey, aesIv) = mtp2KeyIv(authKey, msgKey, fromClient = false)
        val plain = AesIge.decrypt(enc, aesKey, aesIv)
        val expectedMsgKey = mtp2MsgKey(authKey, plain, fromClient = false)
        if (!MessageDigest.isEqual(expectedMsgKey, msgKey)) return null
        val buf = ByteBuffer.wrap(plain).order(ByteOrder.LITTLE_ENDIAN)
        val salt = buf.long
        val sessId = buf.long
        if (sessId != expectedSessionId) return null
        val msgId = buf.long
        if ((msgId and 1L) != 1L) return null
        val seq = buf.int
        val len = buf.int
        if (len <= 0 || 32 + len > plain.size) return null
        val pad = plain.size - (32 + len)
        if (pad !in 12..1024) return null
        return DecryptedIncomingFrame(salt, sessId, msgId, seq, plain.copyOfRange(32, 32 + len))
    }

    /** Telegram 2FA SRP-6a parameters (`inputCheckPasswordSRP`), matching `@mtcute/core/utils/crypto/password.js`. */
    fun computeSrp(password: String, srpId: Long, srpB: ByteArray, gInt: Int, pBytes: ByteArray, salt1: ByteArray, salt2: ByteArray): TlObject {
        fun sh(data: ByteArray, salt: ByteArray) = sha256(salt, data, salt)
        val pwdBytes = password.toByteArray(Charsets.UTF_8)
        val ph1 = sh(sh(pwdBytes, salt1), salt2)
        val ph2 = pbkdf2HmacSha512(ph1, salt1, 100_000, 64)
        val xBytes = sh(ph2, salt2)

        val g = BigInteger.valueOf(gInt.toLong())
        val gBytes = toFixedBytes(g, 256)
        val p = fromUnsignedBytes(pBytes)
        val gB = fromUnsignedBytes(srpB)
        require(p.bitLength() == 2048 && gB > BigInteger.ONE && gB < p && gB.mod(p) != BigInteger.ZERO) { "Invalid SRP parameters" }
        val a = fromUnsignedBytes(randomBytes(256))
        val gA = g.modPow(a, p)
        val gABytes = toFixedBytes(gA, 256)

        val k = fromUnsignedBytes(sha256(pBytes, gBytes))
        val u = fromUnsignedBytes(sha256(gABytes, srpB))
        val x = fromUnsignedBytes(xBytes)
        val v = g.modPow(x, p)
        val kV = k.multiply(v).mod(p)
        var t = gB.subtract(kV)
        if (t.signum() < 0) t = t.add(p)
        val sA = t.modPow(a.add(u.multiply(x)), p)
        val kA = sha256(toFixedBytes(sA, 256))

        val hp = sha256(pBytes)
        val hg = sha256(gBytes)
        val hpXorHg = ByteArray(32) { i -> (hp[i].toInt() xor hg[i].toInt()).toByte() }
        val m1 = sha256(hpXorHg, sha256(salt1), sha256(salt2), gABytes, srpB, kA)

        return TlObject(
            "inputCheckPasswordSRP",
            mapOf("srp_id" to srpId, "A" to gABytes, "M1" to m1),
        )
    }

    /** RFC 2898 PBKDF2-HMAC-SHA512 using raw binary password bytes (Java's PBEKeySpec takes chars, so implement directly via HmacSHA512). */
    private fun pbkdf2HmacSha512(password: ByteArray, salt: ByteArray, iterations: Int, dkLen: Int): ByteArray {
        val mac = Mac.getInstance("HmacSHA512")
        mac.init(SecretKeySpec(password, "HmacSHA512"))
        val hLen = 64
        val blocks = (dkLen + hLen - 1) / hLen
        val out = ByteArray(blocks * hLen)
        val intBuf = ByteArray(4)
        for (block in 1..blocks) {
            intBuf[0] = (block ushr 24).toByte()
            intBuf[1] = (block ushr 16).toByte()
            intBuf[2] = (block ushr 8).toByte()
            intBuf[3] = block.toByte()
            mac.update(salt)
            mac.update(intBuf)
            var u = mac.doFinal()
            val t = u.copyOf()
            repeat(iterations - 1) {
                u = mac.doFinal(u)
                for (j in 0 until hLen) t[j] = (t[j].toInt() xor u[j].toInt()).toByte()
            }
            System.arraycopy(t, 0, out, (block - 1) * hLen, hLen)
        }
        return out.copyOf(dkLen)
    }
}

// ---------------------------------------------------------------------------
// 2. Persisted Telegram session & errors
// ---------------------------------------------------------------------------

@Serializable
data class TelegramSessionState(
    val dcId: Int = 2,
    val authKeyBase64: String? = null,
    val serverSalt: Long = 0L,
    val timeOffset: Long = 0L,
    val userId: Long? = null,
    val displayName: String? = null,
    val phone: String? = null,
)

class TelegramRpcException(val code: Int, val rpcMessage: String) : Exception("Telegram RPC $code: $rpcMessage")

/** Non-cancellation timeout exception so coroutine `catch (e: CancellationException)` blocks never confuse an RPC timeout with job cancellation. */
class TelegramTimeoutException(message: String = "Telegram request timed out") : Exception(message)

data class TelegramLiveUser(
    val id: Long,
    val displayName: String,
    val phone: String? = null,
    val username: String? = null,
)

data class TelegramLiveChat(
    val chat: TelegramChat,
    val peerType: String, // "user" | "chat" | "channel"
    val peerId: Long,
    val accessHash: Long,
    val lastAt: Long?,
    val preview: String,
    val unread: Int,
    val readOutboxMaxId: Int = 0,
    val status: TelegramOnlineStatus? = null,
    val lastOnlineAt: Long? = null,
    val nextOfflineAt: Long? = null,
)

// ---------------------------------------------------------------------------
// 3. MTProto 2.0 TCP Intermediate Client
// ---------------------------------------------------------------------------

class TelegramMtProtoClient(
    private val apiId: Int,
    private val apiHash: String,
    private val deviceModel: String = "Android",
    private val systemVersion: String = "Android",
    private val appVersion: String = "1.0",
    var onSessionChanged: suspend (TelegramSessionState) -> Unit = {},
) {
    companion object {
        private const val AUTH_KEY_BYTES = 256
        private const val OUTER_HEADER_BYTES = 24
        private const val INNER_HEADER_BYTES = 32
        private const val MIN_PAD_BYTES = 12
        private const val AES_BLOCK_BYTES = 16
        private const val BAD_MSG_TIME_TOO_LOW = 16
        private const val BAD_MSG_TIME_TOO_HIGH = 17
        private const val BAD_MSG_SEQ_TOO_LOW = 32
        private const val BAD_MSG_SEQ_TOO_HIGH = 33
        private const val BAD_SERVER_SALT_CODE = 48
        private const val PING_INTERVAL_MS = 45_000L
        private const val PING_DISCONNECT_DELAY_SEC = 75
        private const val RPC_TIMEOUT_MS = 30_000L
        private const val DOWNLOAD_CHUNK_BYTES = 512 * 1024

        private val PRODUCTION_DCS = mapOf(
            1 to ("149.154.175.50" to 443),
            2 to ("149.154.167.50" to 443),
            3 to ("149.154.175.100" to 443),
            4 to ("149.154.167.91" to 443),
            5 to ("149.154.171.5" to 443),
        )
    }

    private var dcId: Int = 2
    private var authKey: ByteArray? = null
    private var authKeyId: Long = 0L
    private var serverSalt: Long = 0L
    private var timeOffset: Long = 0L
    private var sessionId: Long = ByteBuffer.wrap(MtProtoCrypto.randomBytes(8)).long
    private var lastMsgId: Long = 0L
    private var seqNo: Int = 0
    private var layerInitialized: Boolean = false

    private var socket: Socket? = null
    private var input: DataInputStream? = null
    private var output: DataOutputStream? = null
    private val transportLock = Any()
    private val sendLock = Mutex()
    private val connectLock = Mutex()
    private val pending = LinkedHashMap<Long, CompletableDeferred<Any?>>()
    private val ackQueue = mutableListOf<Long>()
    private val ackLock = Mutex()
    private val dcWorkers = LinkedHashMap<Int, TelegramMtProtoClient>()
    private var savedUserId: Long? = null
    private var savedDisplayName: String? = null
    private var savedPhone: String? = null
    @Volatile private var triedReconnectOn404: Boolean = false
    private val dcWorkerLock = Mutex()
    private var readerJob: Job? = null
    private var pingJob: Job? = null

    val isTransportConnected: Boolean
        get() = synchronized(transportLock) { socket?.isConnected == true && socket?.isClosed == false }

    var onUpdate: ((TlObject) -> Unit)? = null
    var onDisconnect: ((Throwable) -> Unit)? = null

    fun loadSession(state: TelegramSessionState) {
        val nextDc = state.dcId.takeIf { it in 1..5 } ?: 2
        val nextKey = state.authKeyBase64?.let { runCatching { Base64.getDecoder().decode(it) }.getOrNull() }?.takeIf { it.size == AUTH_KEY_BYTES }
        val keyChanged = nextDc != dcId || !(nextKey contentEquals authKey)
        dcId = nextDc
        authKey = nextKey
        authKeyId = authKey?.let { MtProtoCrypto.authKeyId(it) } ?: 0L
        serverSalt = state.serverSalt
        timeOffset = state.timeOffset
        savedUserId = state.userId
        savedDisplayName = state.displayName
        savedPhone = state.phone
        // Only reset the transient -404 budget when switching to a different DC or auth key.
        if (keyChanged) triedReconnectOn404 = false
    }

    fun snapshotSession(user: TelegramLiveUser? = null): TelegramSessionState {
        if (user != null) {
            savedUserId = user.id
            savedDisplayName = user.displayName
            savedPhone = user.phone
        }
        return TelegramSessionState(
            dcId = dcId,
            authKeyBase64 = authKey?.let { Base64.getEncoder().encodeToString(it) },
            serverSalt = serverSalt,
            timeOffset = timeOffset,
            userId = user?.id ?: savedUserId,
            displayName = user?.displayName ?: savedDisplayName,
            phone = user?.phone ?: savedPhone,
        )
    }

    /** Closes the active socket and stops reader/ping jobs while preserving the persisted auth key and DC state. */
    fun resetTransport() {
        closeInternal()
    }

    /** Generates a fresh MTProto session_id, clears old acks, and fails in-flight RPCs on the old session so they retry cleanly. */
    private suspend fun startFreshSessionLocked() {
        sessionId = ByteBuffer.wrap(MtProtoCrypto.randomBytes(8)).long
        seqNo = 0
        lastMsgId = 0L
        layerInitialized = false
        ackLock.withLock { ackQueue.clear() }
        failAllPending(TelegramRpcException(BAD_MSG_SEQ_TOO_LOW, "BAD_MSG_SESSION_RESET"))
    }

    // MTProto 2.0 requires client msg_id to be strictly monotonic and congruent to 0 (mod 4).
    private fun nextMsgId(): Long {
        val nowSec = System.currentTimeMillis() / 1000L + timeOffset
        val ms = System.currentTimeMillis() % 1000L
        var id = (nowSec shl 32) or ((ms shl 22) and 0xfffffffcL)
        if (id <= lastMsgId) id = lastMsgId + 4L
        if ((id and 3L) != 0L) id = (id and 3L.inv()) + 4L
        lastMsgId = id
        return id
    }

    // Content-related messages use an odd seqno (and advance the counter); service messages like acks use even.
    private fun nextSeqNo(contentRelated: Boolean): Int {
        val s = seqNo * 2 + if (contentRelated) 1 else 0
        if (contentRelated) seqNo++
        return s
    }

    suspend fun connect(scope: CoroutineScope, targetDc: Int = dcId) = connectLock.withLock {
        if (isTransportConnected && dcId == targetDc && authKey != null) return@withLock
        closeInternal()
        if (targetDc != dcId) {
            dcId = targetDc
            authKey = null
            authKeyId = 0L
            serverSalt = 0L
            triedReconnectOn404 = false
        }
        val (host, port) = PRODUCTION_DCS[dcId] ?: PRODUCTION_DCS.getValue(2)
        withContext(Dispatchers.IO) {
            val s = Socket()
            try {
                s.soTimeout = 60_000
                s.tcpNoDelay = true
                s.connect(InetSocketAddress(host, port), 15_000)
                val dos = DataOutputStream(s.getOutputStream())
                // Intermediate transport header: 0xeeeeeeee
                dos.write(byteArrayOf(0xee.toByte(), 0xee.toByte(), 0xee.toByte(), 0xee.toByte()))
                dos.flush()
                val dis = DataInputStream(s.getInputStream())
                synchronized(transportLock) {
                    socket = s
                    output = dos
                    input = dis
                }
            } catch (e: Throwable) {
                runCatching { s.close() }
                throw e
            }
        }
        sendLock.withLock {
            sessionId = ByteBuffer.wrap(MtProtoCrypto.randomBytes(8)).long
            seqNo = 0
            lastMsgId = 0L
            layerInitialized = false
        }
        ackLock.withLock { ackQueue.clear() }
        if (authKey == null) {
            createAuthKey()
            onSessionChanged(snapshotSession())
        }
        startReader(scope)
    }

    private fun writeFrameRaw(payload: ByteArray) {
        val dos = output ?: error("Not connected")
        val lenBuf = ByteBuffer.allocate(4).order(ByteOrder.LITTLE_ENDIAN).putInt(payload.size).array()
        dos.write(lenBuf)
        dos.write(payload)
        dos.flush()
    }

    private fun readFrameRaw(stream: DataInputStream? = input): ByteArray {
        val dis = stream ?: error("Not connected")
        val lenBytes = ByteArray(4)
        dis.readFully(lenBytes)
        val len = ByteBuffer.wrap(lenBytes).order(ByteOrder.LITTLE_ENDIAN).int
        // In MTProto Intermediate transport, a 4-byte frame always signals a signed transport error code (e.g. -404).
        if (len == 4) {
            val errBytes = ByteArray(4)
            dis.readFully(errBytes)
            val code = ByteBuffer.wrap(errBytes).order(ByteOrder.LITTLE_ENDIAN).int
            throw TelegramRpcException(code, "TRANSPORT_ERROR_$code")
        }
        check(len in 0..32 * 1024 * 1024) { "Invalid MTProto frame length: $len" }
        val buf = ByteArray(len)
        dis.readFully(buf)
        return buf
    }

    private fun sendUnencrypted(obj: TlObject): TlObject {
        val body = TelegramTl.encode(obj)
        val msgId = nextMsgId()
        val packet = ByteBuffer.allocate(20 + body.size).order(ByteOrder.LITTLE_ENDIAN)
            .putLong(0L)
            .putLong(msgId)
            .putInt(body.size)
            .put(body)
            .array()
        writeFrameRaw(packet)
        val resp = readFrameRaw()
        check(resp.size >= 20) { "Unencrypted MTProto frame too short: ${resp.size}" }
        val buf = ByteBuffer.wrap(resp).order(ByteOrder.LITTLE_ENDIAN)
        val keyId = buf.long
        check(keyId == 0L) { "Expected unencrypted auth_key_id 0, got $keyId" }
        buf.long // msg_id
        val rLen = buf.int
        check(rLen > 0 && rLen <= resp.size - 20) { "Invalid unencrypted payload length: $rLen" }
        val rBody = ByteArray(rLen)
        buf.get(rBody)
        return TelegramTl.decode(rBody) as TlObject
    }

    /** Full MTProto 2.0 Diffie-Hellman authorization key generation. */
    private suspend fun createAuthKey() = withContext(Dispatchers.IO) {
        val nonce = MtProtoCrypto.randomBytes(16)
        val resPq = sendUnencrypted(TlObject("mt_req_pq_multi", mapOf("nonce" to nonce)))
        check(resPq.name == "mt_resPQ") { "Unexpected PQ response: ${resPq.name}" }
        require(MessageDigest.isEqual(resPq.bytes("nonce"), nonce)) { "PQ response nonce mismatch" }
        val serverNonce = resPq.bytes("server_nonce")!!
        val pq = resPq.bytes("pq")!!
        val fps = resPq.longList("server_public_key_fingerprints")
        val rsaKey = MtProtoCrypto.PRODUCTION_RSA_KEYS.firstOrNull { k -> fps.any { it == k.fingerprintLong } }
            ?: error("No matching Telegram RSA public key")

        val (p, q) = MtProtoCrypto.factorizePq(pq)
        val newNonce = MtProtoCrypto.randomBytes(32)
        val innerData = TelegramTl.encode(
            TlObject(
                "mt_p_q_inner_data_dc",
                mapOf(
                    "pq" to pq,
                    "p" to p,
                    "q" to q,
                    "nonce" to nonce,
                    "server_nonce" to serverNonce,
                    "new_nonce" to newNonce,
                    "dc" to dcId,
                ),
            ),
        )
        val encData = MtProtoCrypto.rsaPad(innerData, rsaKey)
        val dhParams = sendUnencrypted(
            TlObject(
                "mt_req_DH_params",
                mapOf(
                    "nonce" to nonce,
                    "server_nonce" to serverNonce,
                    "p" to p,
                    "q" to q,
                    "public_key_fingerprint" to rsaKey.fingerprintLong,
                    "encrypted_data" to encData,
                ),
            ),
        )
        check(dhParams.name == "mt_server_DH_params_ok") { "DH failed: ${dhParams.name}" }
        require(MessageDigest.isEqual(dhParams.bytes("nonce"), nonce)) { "DH params nonce mismatch" }
        require(MessageDigest.isEqual(dhParams.bytes("server_nonce"), serverNonce)) { "DH params server_nonce mismatch" }
        val (tmpKey, tmpIv) = MtProtoCrypto.dhKeyIv(serverNonce, newNonce)
        val encAnswer = dhParams.bytes("encrypted_answer")!!
        require(encAnswer.size >= 32 && encAnswer.size % 16 == 0) { "Invalid DH encrypted_answer size" }
        val answerWithHash = AesIge.decrypt(encAnswer, tmpKey, tmpIv)
        val reader = TelegramTl.Reader(answerWithHash, 20)
        val innerDh = reader.readObject() as TlObject
        val innerEnd = reader.position
        val padBytes = answerWithHash.size - innerEnd
        require(padBytes in 0..15) { "Invalid DH inner padding: $padBytes" }
        val expectedSha1 = MtProtoCrypto.sha1(answerWithHash.copyOfRange(20, innerEnd))
        require(MessageDigest.isEqual(answerWithHash.copyOfRange(0, 20), expectedSha1)) { "DH answer SHA-1 mismatch" }
        require(MessageDigest.isEqual(innerDh.bytes("nonce"), nonce)) { "DH inner nonce mismatch" }
        require(MessageDigest.isEqual(innerDh.bytes("server_nonce"), serverNonce)) { "DH inner server_nonce mismatch" }
        val g = BigInteger.valueOf(innerDh.int("g")!!.toLong())
        val dhPrime = MtProtoCrypto.fromUnsignedBytes(innerDh.bytes("dh_prime")!!)
        val gA = MtProtoCrypto.fromUnsignedBytes(innerDh.bytes("g_a")!!)
        MtProtoCrypto.verifyDhParams(g, dhPrime, gA)
        val serverTime = innerDh.int("server_time")!!.toLong()
        timeOffset = serverTime - System.currentTimeMillis() / 1000L

        val b = MtProtoCrypto.fromUnsignedBytes(MtProtoCrypto.randomBytes(256))
        val gB = g.modPow(b, dhPrime)
        MtProtoCrypto.verifyDhParams(g, dhPrime, gB)
        val keyBytes = MtProtoCrypto.toFixedBytes(gA.modPow(b, dhPrime), 256)

        val clientDh = TelegramTl.encode(
            TlObject(
                "mt_client_DH_inner_data",
                mapOf(
                    "nonce" to nonce,
                    "server_nonce" to serverNonce,
                    "retry_id" to 0L,
                    "g_b" to MtProtoCrypto.toFixedBytes(gB, 256),
                ),
            ),
        )
        val clientDhHash = MtProtoCrypto.sha1(clientDh)
        val unpaddedLen = clientDhHash.size + clientDh.size
        val padLen = (16 - (unpaddedLen % 16)) % 16
        val clientDhPadded = ByteArray(unpaddedLen + padLen)
        System.arraycopy(clientDhHash, 0, clientDhPadded, 0, 20)
        System.arraycopy(clientDh, 0, clientDhPadded, 20, clientDh.size)
        if (padLen > 0) System.arraycopy(MtProtoCrypto.randomBytes(padLen), 0, clientDhPadded, unpaddedLen, padLen)
        val clientEnc = AesIge.encrypt(clientDhPadded, tmpKey, tmpIv)

        val genAns = sendUnencrypted(
            TlObject(
                "mt_set_client_DH_params",
                mapOf("nonce" to nonce, "server_nonce" to serverNonce, "encrypted_data" to clientEnc),
            ),
        )
        check(genAns.name == "mt_dh_gen_ok") { "DH gen failed: ${genAns.name}" }
        require(MessageDigest.isEqual(genAns.bytes("nonce"), nonce)) { "DH gen nonce mismatch" }
        require(MessageDigest.isEqual(genAns.bytes("server_nonce"), serverNonce)) { "DH gen server_nonce mismatch" }
        val expectedHash1 = MtProtoCrypto.newNonceHash(newNonce, 1, keyBytes)
        require(MessageDigest.isEqual(genAns.bytes("new_nonce_hash1"), expectedHash1)) { "DH new_nonce_hash1 mismatch" }

        authKey = keyBytes
        authKeyId = MtProtoCrypto.authKeyId(keyBytes)
        val n0 = ByteBuffer.wrap(newNonce, 0, 8).order(ByteOrder.LITTLE_ENDIAN).long
        val s0 = ByteBuffer.wrap(serverNonce, 0, 8).order(ByteOrder.LITTLE_ENDIAN).long
        serverSalt = n0 xor s0
    }

    private fun startReader(scope: CoroutineScope) {
        val (mySocket, myInput) = synchronized(transportLock) {
            readerJob?.cancel()
            pingJob?.cancel()
            socket to input
        }
        if (mySocket == null || myInput == null) return
        val newReader = scope.launch(Dispatchers.IO) {
            while (isActive) {
                val frame = try {
                    readFrameRaw(myInput)
                } catch (e: TelegramRpcException) {
                    val is404 = e.code == -404 || e.code == 404
                    val isCurrent = synchronized(transportLock) { socket === mySocket }
                    if (!isCurrent) break
                    val err: Throwable = if (is404 && !triedReconnectOn404) {
                        // Match @mtcute: retry once on a fresh session before classifying -404 as revoked auth key.
                        triedReconnectOn404 = true
                        IllegalStateException("Telegram transport -404 (retrying)", e)
                    } else if (is404) {
                        TelegramRpcException(401, "AUTH_KEY_UNREGISTERED")
                    } else {
                        IllegalStateException("Disconnected from Telegram", e)
                    }
                    closeTransportOnly(err, onlyIfSocket = mySocket, notifyDisconnect = isActive)
                    break
                } catch (e: Exception) {
                    val err = IllegalStateException("Disconnected from Telegram", e)
                    closeTransportOnly(err, onlyIfSocket = mySocket, notifyDisconnect = isActive)
                    break
                }
                try {
                    if (handleEncryptedFrame(frame, scope)) {
                        triedReconnectOn404 = false
                    }
                } catch (_: Exception) {
                    // Keep reader alive for subsequent messages
                }
            }
        }
        val newPing = scope.launch(Dispatchers.IO) {
            while (isActive) {
                delay(PING_INTERVAL_MS)
                runCatching {
                    val pingId = ByteBuffer.wrap(MtProtoCrypto.randomBytes(8)).long
                    sendEncrypted(TlObject("mt_ping_delay_disconnect", mapOf("ping_id" to pingId, "disconnect_delay" to PING_DISCONNECT_DELAY_SEC)), contentRelated = false)
                }
            }
        }
        synchronized(transportLock) {
            if (socket === mySocket) {
                readerJob = newReader
                pingJob = newPing
            } else {
                newReader.cancel()
                newPing.cancel()
            }
        }
    }

    private fun failAllPending(err: Throwable) {
        synchronized(pending) {
            for (d in pending.values) d.completeExceptionally(err)
            pending.clear()
        }
    }

    private suspend fun queueAck(msgId: Long) {
        ackLock.withLock { ackQueue.add(msgId) }
    }

    private suspend fun flushAcks(scope: CoroutineScope) {
        val toAck = ackLock.withLock {
            if (ackQueue.isEmpty()) return
            ackQueue.toList().also { ackQueue.clear() }
        }
        scope.launch(Dispatchers.IO) {
            runCatching { sendEncrypted(TlObject("mt_msgs_ack", mapOf("msg_ids" to toAck)), contentRelated = false) }
        }
    }

    private suspend fun handleEncryptedFrame(frame: ByteArray, scope: CoroutineScope): Boolean {
        val key = authKey ?: return false
        val decoded = MtProtoCrypto.decryptIncomingFrame(frame, key, authKeyId, sessionId) ?: return false
        if ((decoded.seqNo and 1) != 0) queueAck(decoded.msgId)
        val obj = TelegramTl.Reader(decoded.body).readObject()
        dispatchIncoming(obj, scope, decoded.msgId)
        flushAcks(scope)
        return true
    }

    private suspend fun dispatchIncoming(obj: Any?, scope: CoroutineScope, frameMsgId: Long) {
        val tl = obj as? TlObject ?: return
        when (tl.name) {
            "mt_msg_container" -> {
                for (m in tl.objList("messages")) {
                    val seq = m.int("seqno") ?: 0
                    val mid = m.long("msg_id") ?: 0L
                    if ((seq and 1) != 0 && mid != 0L) queueAck(mid)
                    dispatchIncoming(m.fields["body"], scope, if (mid != 0L) mid else frameMsgId)
                }
            }
            "mt_rpc_result" -> {
                val reqId = tl.long("req_msg_id") ?: return
                val res = tl.fields["result"]
                val d = synchronized(pending) { pending.remove(reqId) } ?: return
                if (res is TlObject && res.name == "mt_rpc_error") {
                    d.completeExceptionally(TelegramRpcException(res.int("error_code") ?: 0, res.str("error_message") ?: "RPC_ERROR"))
                } else {
                    d.complete(res)
                }
            }
            "mt_bad_server_salt" -> {
                val badId = tl.long("bad_msg_id") ?: return
                val snap = sendLock.withLock {
                    serverSalt = tl.long("new_server_salt") ?: serverSalt
                    if (!layerInitialized) startFreshSessionLocked()
                    snapshotSession()
                }
                onSessionChanged(snap)
                synchronized(pending) { pending.remove(badId) }?.completeExceptionally(TelegramRpcException(BAD_SERVER_SALT_CODE, "BAD_SERVER_SALT"))
            }
            "mt_bad_msg_notification" -> {
                val badId = tl.long("bad_msg_id") ?: return
                val code = tl.int("error_code") ?: 0
                val snap = sendLock.withLock {
                    if ((code == BAD_MSG_TIME_TOO_LOW || code == BAD_MSG_TIME_TOO_HIGH) && frameMsgId != 0L) {
                        val serverSec = frameMsgId ushr 32
                        timeOffset = serverSec - (System.currentTimeMillis() / 1000L)
                        lastMsgId = 0L
                        if (code == BAD_MSG_TIME_TOO_HIGH || !layerInitialized) startFreshSessionLocked()
                        snapshotSession()
                    } else if (code == BAD_MSG_SEQ_TOO_LOW || code == BAD_MSG_SEQ_TOO_HIGH) {
                        startFreshSessionLocked()
                        null
                    } else null
                }
                if (snap != null) onSessionChanged(snap)
                synchronized(pending) { pending.remove(badId) }?.completeExceptionally(TelegramRpcException(code, "BAD_MSG_$code"))
            }
            "mt_new_session_created" -> {
                val snap = sendLock.withLock {
                    serverSalt = tl.long("server_salt") ?: serverSalt
                    snapshotSession()
                }
                onSessionChanged(snap)
            }
            "updates", "updatesCombined", "updateShort", "updateShortMessage", "updateShortChatMessage", "updatesTooLong" -> {
                onUpdate?.invoke(tl)
            }
        }
    }

    private suspend fun sendEncrypted(
        obj: TlObject,
        contentRelated: Boolean = true,
        beforeWrite: ((Long, Socket?) -> Unit)? = null,
    ): Long = sendLock.withLock {
        val key = authKey ?: error("Not authorized")
        val body = TelegramTl.encode(obj)
        val msgId = nextMsgId()
        val seq = nextSeqNo(contentRelated)
        val rawLen = INNER_HEADER_BYTES + body.size
        var pad = (AES_BLOCK_BYTES - (rawLen % AES_BLOCK_BYTES)) % AES_BLOCK_BYTES
        if (pad < MIN_PAD_BYTES) pad += AES_BLOCK_BYTES
        val plain = ByteArray(rawLen + pad)
        ByteBuffer.wrap(plain).order(ByteOrder.LITTLE_ENDIAN)
            .putLong(serverSalt)
            .putLong(sessionId)
            .putLong(msgId)
            .putInt(seq)
            .putInt(body.size)
            .put(body)
        System.arraycopy(MtProtoCrypto.randomBytes(pad), 0, plain, rawLen, pad)
        val msgKey = MtProtoCrypto.mtp2MsgKey(key, plain, fromClient = true)
        val (aesKey, aesIv) = MtProtoCrypto.mtp2KeyIv(key, msgKey, fromClient = true)
        val enc = AesIge.encrypt(plain, aesKey, aesIv)
        val packet = ByteArray(OUTER_HEADER_BYTES + enc.size)
        ByteBuffer.wrap(packet).order(ByteOrder.LITTLE_ENDIAN).putLong(authKeyId)
        System.arraycopy(msgKey, 0, packet, 8, 16)
        System.arraycopy(enc, 0, packet, OUTER_HEADER_BYTES, enc.size)
        val mySocket = synchronized(transportLock) { socket }
        beforeWrite?.invoke(msgId, mySocket)
        try {
            withContext(Dispatchers.IO) { writeFrameRaw(packet) }
        } catch (e: Exception) {
            closeTransportOnly(IllegalStateException("Disconnected from Telegram", e), onlyIfSocket = mySocket, notifyDisconnect = true)
            throw e
        }
        msgId
    }

    /** Calls a Telegram API method, automatically wrapping the first call in `invokeWithLayer` + `initConnection` and retrying on salt/DC migration. */
    suspend fun invoke(scope: CoroutineScope, method: TlObject, allowDcMigrate: Boolean = true): Any? {
        var attempts = 0
        while (true) {
            attempts++
            connect(scope, dcId)
            val payload = if (!layerInitialized) {
                TlObject(
                    "invokeWithLayer",
                    mapOf(
                        "layer" to TelegramTl.layer,
                        "query" to TlObject(
                            "initConnection",
                            mapOf(
                                "api_id" to apiId,
                                "device_model" to deviceModel,
                                "system_version" to systemVersion,
                                "app_version" to appVersion,
                                "system_lang_code" to "en",
                                "lang_pack" to "",
                                "lang_code" to "en",
                                "query" to method,
                            ),
                        ),
                    ),
                )
            } else method

            val deferred = CompletableDeferred<Any?>()
            var registeredId = 0L
            var mySocket: Socket? = null
            try {
                sendEncrypted(payload, contentRelated = true) { mid, sock ->
                    registeredId = mid
                    mySocket = sock
                    synchronized(pending) { pending[mid] = deferred }
                }
                val res = try {
                    withTimeout(RPC_TIMEOUT_MS) { deferred.await() }
                } catch (e: TimeoutCancellationException) {
                    closeTransportOnly(TelegramTimeoutException(), onlyIfSocket = mySocket, notifyDisconnect = true)
                    throw TelegramTimeoutException()
                }
                layerInitialized = true
                return res
            } catch (e: TelegramRpcException) {
                val migrate = Regex("""^(PHONE|USER|NETWORK)_MIGRATE_(\d+)$""").find(e.rpcMessage)
                if (allowDcMigrate && migrate != null && attempts < 4) {
                    val nextDc = migrate.groupValues[2].toInt()
                    connect(scope, nextDc)
                    continue
                }
                if ((e.rpcMessage == "BAD_SERVER_SALT" || e.rpcMessage.startsWith("BAD_MSG_")) && attempts < 5) {
                    continue
                }
                throw e
            } finally {
                if (registeredId != 0L) synchronized(pending) { pending.remove(registeredId) }
            }
        }
    }

    fun close() {
        closeInternal()
        synchronized(dcWorkers) {
            for (w in dcWorkers.values) runCatching { w.close() }
            dcWorkers.clear()
        }
    }

    private fun closeTransportOnly(err: Throwable, onlyIfSocket: Socket? = null, notifyDisconnect: Boolean = false) {
        val closedSocket = synchronized(transportLock) {
            if (onlyIfSocket != null && socket !== onlyIfSocket) return
            val current = socket
            if (current == null && onlyIfSocket != null) return
            pingJob?.cancel()
            pingJob = null
            socket = null
            input = null
            output = null
            layerInitialized = false
            current
        }
        runCatching { closedSocket?.close() }
        failAllPending(err)
        if (notifyDisconnect && closedSocket != null) {
            onDisconnect?.invoke(err)
        }
    }

    private fun closeInternal() {
        val oldReader = synchronized(transportLock) {
            val r = readerJob
            readerJob = null
            r
        }
        oldReader?.cancel()
        closeTransportOnly(IllegalStateException("Telegram client closed"), notifyDisconnect = false)
    }

    // --- High-level Telegram API calls ---

    suspend fun getSelf(scope: CoroutineScope): TelegramLiveUser? {
        val list = invoke(scope, TlObject("users.getUsers", mapOf("id" to listOf(TlObject("inputUserSelf"))))) as? List<*> ?: return null
        val u = list.firstOrNull() as? TlObject ?: return null
        if (u.name != "user") return null
        val name = listOfNotNull(u.str("first_name"), u.str("last_name")).filter { it.isNotBlank() }.joinToString(" ").ifEmpty { "Telegram User" }
        return TelegramLiveUser(u.long("id") ?: return null, name, u.str("phone"), u.str("username"))
    }

    suspend fun exportLoginToken(scope: CoroutineScope): TlObject =
        invoke(
            scope,
            TlObject("auth.exportLoginToken", mapOf("api_id" to apiId, "api_hash" to apiHash, "except_ids" to emptyList<Long>())),
        ) as TlObject

    suspend fun importLoginToken(scope: CoroutineScope, dc: Int, token: ByteArray): TlObject {
        connect(scope, dc)
        return invoke(scope, TlObject("auth.importLoginToken", mapOf("token" to token)), allowDcMigrate = false) as TlObject
    }

    suspend fun sendCode(scope: CoroutineScope, phone: String): TlObject =
        invoke(
            scope,
            TlObject(
                "auth.sendCode",
                mapOf(
                    "phone_number" to phone,
                    "api_id" to apiId,
                    "api_hash" to apiHash,
                    "settings" to TlObject("codeSettings"),
                ),
            ),
        ) as TlObject

    suspend fun signIn(scope: CoroutineScope, phone: String, phoneCodeHash: String, code: String): TlObject =
        invoke(
            scope,
            TlObject(
                "auth.signIn",
                mapOf("phone_number" to phone, "phone_code_hash" to phoneCodeHash, "phone_code" to code),
            ),
        ) as TlObject

    suspend fun getPassword(scope: CoroutineScope): TlObject =
        invoke(scope, TlObject("account.getPassword")) as TlObject

    suspend fun checkPassword(scope: CoroutineScope, password: String): TlObject {
        val info = getPassword(scope)
        val algo = info.obj("current_algo") ?: error("No 2FA algorithm")
        val srp = MtProtoCrypto.computeSrp(
            password = password,
            srpId = info.long("srp_id") ?: error("Missing srp_id"),
            srpB = info.bytes("srp_B") ?: error("Missing srp_B"),
            gInt = algo.int("g") ?: 2,
            pBytes = algo.bytes("p")!!,
            salt1 = algo.bytes("salt1")!!,
            salt2 = algo.bytes("salt2")!!,
        )
        return invoke(scope, TlObject("auth.checkPassword", mapOf("password" to srp))) as TlObject
    }

    suspend fun logOut(scope: CoroutineScope) {
        runCatching { invoke(scope, TlObject("auth.logOut")) }
        close()
    }

    private fun inputPeer(peerType: String, peerId: Long, accessHash: Long): TlObject = when (peerType) {
        "user" -> TlObject("inputPeerUser", mapOf("user_id" to peerId, "access_hash" to accessHash))
        "chat" -> TlObject("inputPeerChat", mapOf("chat_id" to peerId))
        "channel" -> TlObject("inputPeerChannel", mapOf("channel_id" to peerId, "access_hash" to accessHash))
        else -> TlObject("inputPeerEmpty")
    }

    suspend fun getDialogs(scope: CoroutineScope, selfId: Long, limit: Int = 100): List<TelegramLiveChat> {
        val out = mutableListOf<TelegramLiveChat>()
        var offsetDate = 0
        var offsetId = 0
        var offsetPeer = TlObject("inputPeerEmpty")
        val seen = HashSet<String>()
        for (page in 0 until 5) {
            val res = invoke(
                scope,
                TlObject(
                    "messages.getDialogs",
                    mapOf(
                        "offset_date" to offsetDate,
                        "offset_id" to offsetId,
                        "offset_peer" to offsetPeer,
                        "limit" to limit,
                        "hash" to 0L,
                    ),
                ),
            ) as? TlObject ?: break
            val dialogs = res.objList("dialogs")
            fun msgKey(peer: TlObject?, id: Int): String {
                val pKey = when (peer?.name) {
                    "peerUser" -> "u:${peer.long("user_id")}"
                    "peerChat" -> "c:${peer.long("chat_id")}"
                    "peerChannel" -> "ch:${peer.long("channel_id")}"
                    else -> ""
                }
                return "$pKey:$id"
            }
            val messages = res.objList("messages").associateBy { msgKey(it.obj("peer_id"), it.int("id") ?: 0) }
            val users = res.objList("users").associateBy { it.long("id") ?: 0L }
            val chats = res.objList("chats").associateBy { it.long("id") ?: 0L }
            if (dialogs.isEmpty()) break
            for (d in dialogs) {
                if (d.name != "dialog") continue
                val peer = d.obj("peer") ?: continue
                val topId = d.int("top_message") ?: 0
                val last = messages[msgKey(peer, topId)]
                val lastAt = last?.int("date")?.toLong()?.times(1000L)
                val preview = last?.str("message")?.take(80)?.takeIf { it.isNotBlank() }
                    ?: if (last?.obj("media") != null) "Media" else ""
                val unread = d.int("unread_count") ?: 0
                val readOutboxMaxId = d.int("read_outbox_max_id") ?: 0
                var userStatus: TelegramOnlineStatus? = null
                var lastOnlineAt: Long? = null
                var nextOfflineAt: Long? = null
                val (pType, pId, hash, title, chatType) = when (peer.name) {
                    "peerUser" -> {
                        val uid = peer.long("user_id") ?: continue
                        val u = users[uid] ?: continue
                        val t = TelegramLiveMapper.exportChatType("user", uid, selfId, isBot = u.bool("bot"))
                        val (st, lastOn, nextOff) = SpacePresence.parseTelegramUserStatus(u.obj("status"), isBot = u.bool("bot"))
                        userStatus = st
                        lastOnlineAt = lastOn
                        nextOfflineAt = nextOff
                        val n = if (t == "saved_messages") "Saved Messages"
                        else listOfNotNull(u.str("first_name"), u.str("last_name")).filter { it.isNotBlank() }.joinToString(" ").ifEmpty { "Deleted Account" }
                        DialogPeer("user", uid, u.long("access_hash") ?: 0L, n, t)
                    }
                    "peerChat" -> {
                        val cid = peer.long("chat_id") ?: continue
                        val c = chats[cid] ?: continue
                        DialogPeer("chat", cid, 0L, c.str("title") ?: "Group", "private_group")
                    }
                    "peerChannel" -> {
                        val cid = peer.long("channel_id") ?: continue
                        val c = chats[cid] ?: continue
                        val t = TelegramLiveMapper.exportChatType(
                            "channel", cid, selfId,
                            isMegagroup = c.bool("megagroup"),
                            isBroadcast = c.bool("broadcast"),
                            hasUsername = !c.str("username").isNullOrEmpty(),
                        )
                        DialogPeer("channel", cid, c.long("access_hash") ?: 0L, c.str("title") ?: "Channel", t)
                    }
                    else -> continue
                }
                val expId = pId.toString()
                if (!seen.add(expId)) continue
                out.add(TelegramLiveChat(TelegramChat(expId, title, chatType, emptyList()), pType, pId, hash, lastAt, preview, unread, readOutboxMaxId, userStatus, lastOnlineAt, nextOfflineAt))
            }
            val lastDlg = dialogs.lastOrNull() ?: break
            val lastTop = lastDlg.int("top_message") ?: 0
            val lp = lastDlg.obj("peer") ?: break
            val lastMsg = messages[msgKey(lp, lastTop)]
            offsetDate = lastMsg?.int("date") ?: 0
            offsetId = lastTop
            offsetPeer = when (lp.name) {
                "peerUser" -> {
                    val id = lp.long("user_id") ?: 0L
                    inputPeer("user", id, users[id]?.long("access_hash") ?: 0L)
                }
                "peerChat" -> inputPeer("chat", lp.long("chat_id") ?: 0L, 0L)
                "peerChannel" -> {
                    val id = lp.long("channel_id") ?: 0L
                    inputPeer("channel", id, chats[id]?.long("access_hash") ?: 0L)
                }
                else -> break
            }
            if (dialogs.size < limit) break
        }
        return out
    }

    private data class DialogPeer(val peerType: String, val peerId: Long, val accessHash: Long, val title: String, val chatType: String)

    data class HistoryPage(val messages: List<TlObject>, val peers: TelegramLiveMapper.PeerNames)

    private fun extractPeers(res: TlObject): TelegramLiveMapper.PeerNames {
        val users = res.objList("users").associate { u ->
            val id = u.long("id") ?: 0L
            val name = listOfNotNull(u.str("first_name"), u.str("last_name")).filter { it.isNotBlank() }.joinToString(" ").ifEmpty { "Deleted Account" }
            id to name
        }
        val chats = res.objList("chats").associate { c ->
            (c.long("id") ?: 0L) to (c.str("title") ?: "Group")
        }
        return TelegramLiveMapper.PeerNames(users, chats)
    }

    suspend fun getHistory(scope: CoroutineScope, peerType: String, peerId: Long, accessHash: Long, limit: Int = 50, offsetId: Int = 0, minId: Int = 0): HistoryPage {
        val res = invoke(
            scope,
            TlObject(
                "messages.getHistory",
                mapOf(
                    "peer" to inputPeer(peerType, peerId, accessHash),
                    "offset_id" to offsetId,
                    "offset_date" to 0,
                    "add_offset" to 0,
                    "limit" to limit,
                    "max_id" to 0,
                    "min_id" to minId,
                    "hash" to 0L,
                ),
            ),
        ) as TlObject
        return HistoryPage(res.objList("messages"), extractPeers(res))
    }

    suspend fun getMessages(scope: CoroutineScope, peerType: String, peerId: Long, accessHash: Long, ids: List<Int>): HistoryPage {
        val inputIds = ids.map { TlObject("inputMessageID", mapOf("id" to it)) }
        val call = if (peerType == "channel") {
            TlObject("channels.getMessages", mapOf("channel" to TlObject("inputChannel", mapOf("channel_id" to peerId, "access_hash" to accessHash)), "id" to inputIds))
        } else {
            TlObject("messages.getMessages", mapOf("id" to inputIds))
        }
        val res = invoke(scope, call) as TlObject
        return HistoryPage(res.objList("messages"), extractPeers(res))
    }

    private suspend fun getAuthorizedDcWorker(scope: CoroutineScope, targetDc: Int, forceNew: Boolean = false): TelegramMtProtoClient = dcWorkerLock.withLock {
        if (forceNew) {
            synchronized(dcWorkers) { dcWorkers.remove(targetDc) }?.close()
        } else {
            val existing = synchronized(dcWorkers) { dcWorkers[targetDc] }
            if (existing != null) {
                if (existing.isTransportConnected) return@withLock existing
                synchronized(dcWorkers) { dcWorkers.remove(targetDc) }?.close()
            }
        }
        val exported = invoke(scope, TlObject("auth.exportAuthorization", mapOf("dc_id" to targetDc)), allowDcMigrate = false) as TlObject
        val uid = exported.long("id") ?: error("Missing exported auth id")
        val bytes = exported.bytes("bytes") ?: error("Missing exported auth bytes")
        val worker = TelegramMtProtoClient(apiId, apiHash, deviceModel, systemVersion, appVersion)
        try {
            worker.connect(scope, targetDc)
            worker.invoke(scope, TlObject("auth.importAuthorization", mapOf("id" to uid, "bytes" to bytes)), allowDcMigrate = false)
            synchronized(dcWorkers) { dcWorkers[targetDc] = worker }
            worker
        } catch (e: Exception) {
            worker.close()
            throw e
        }
    }

    suspend fun downloadFile(scope: CoroutineScope, ref: LiveMediaRef, maxBytes: Long = TelegramLiveMapper.MOST_LIVE_FILE_BYTES): ByteArray? {
        val chunk = DOWNLOAD_CHUNK_BYTES
        var targetDc = ref.dcId
        var forceNew = false
        for (attempt in 0..2) {
            val out = ByteArrayOutputStream()
            var offset = 0L
            val active = if (targetDc != dcId) {
                getAuthorizedDcWorker(scope, targetDc, forceNew = forceNew)
            } else this
            forceNew = false
            try {
                while (true) {
                    val res = active.invoke(
                        scope,
                        TlObject("upload.getFile", mapOf("location" to ref.location, "offset" to offset, "limit" to chunk)),
                        allowDcMigrate = false,
                    ) as? TlObject ?: break
                    val bytes = res.bytes("bytes") ?: break
                    if (bytes.isEmpty()) break
                    if (out.size().toLong() + bytes.size > maxBytes) return null
                    out.write(bytes)
                    offset += bytes.size
                    if (bytes.size < chunk) break
                }
                return out.toByteArray()
            } catch (e: TelegramRpcException) {
                val fileMigrate = Regex("""^FILE_MIGRATE_(\d+)$""").find(e.rpcMessage)?.groupValues?.get(1)?.toIntOrNull()
                if (fileMigrate != null && fileMigrate != targetDc && attempt < 2) {
                    targetDc = fileMigrate
                    continue
                }
                if (targetDc != dcId && attempt < 2 && e.rpcMessage == "AUTH_KEY_UNREGISTERED") {
                    forceNew = true
                    continue
                }
                val floodSecs = Regex("""^FLOOD_WAIT_(\d+)$""").find(e.rpcMessage)?.groupValues?.get(1)?.toLongOrNull()
                if (floodSecs != null && floodSecs in 1L..5L && attempt < 2) {
                    delay(floodSecs * 1000L)
                    continue
                }
                throw e
            } catch (e: Exception) {
                if (e is kotlinx.coroutines.CancellationException) throw e
                if (attempt < 2 && (e is java.io.IOException || e is TelegramTimeoutException)) {
                    if (targetDc != dcId) forceNew = true
                    continue
                }
                throw e
            }
        }
        return null
    }

    private fun toTlEntities(entities: List<TelegramEntity>): List<TlObject> = entities.map { e ->
        val f = mutableMapOf<String, Any?>("offset" to e.offset, "length" to e.length)
        e.url?.let { f["url"] = it }
        e.language?.let { f["language"] = it }
        TlObject(e.type, f)
    }

    /** Sends a text message (with formatting and optional reply) and returns the Telegram message ID. */
    suspend fun sendMessage(scope: CoroutineScope, peerType: String, peerId: Long, accessHash: Long, text: TelegramText, replyToId: Int?, randomId: Long): Long? {
        val fields = mutableMapOf<String, Any?>(
            "peer" to inputPeer(peerType, peerId, accessHash),
            "message" to text.text,
            "random_id" to randomId,
        )
        if (replyToId != null) fields["reply_to"] = TlObject("inputReplyToMessage", mapOf("reply_to_msg_id" to replyToId))
        if (text.entities.isNotEmpty()) fields["entities"] = toTlEntities(text.entities)
        val res = invoke(scope, TlObject("messages.sendMessage", fields)) as? TlObject ?: return null
        if (res.name == "updateShortSentMessage") return res.int("id")?.toLong()
        for (u in res.objList("updates")) {
            if (u.name == "updateMessageID") return u.int("id")?.toLong()
            if (u.name == "updateNewMessage" || u.name == "updateNewChannelMessage") return u.obj("message")?.int("id")?.toLong()
        }
        return null
    }

    suspend fun editMessage(scope: CoroutineScope, peerType: String, peerId: Long, accessHash: Long, msgId: Int, text: TelegramText) {
        val fields = mutableMapOf<String, Any?>(
            "peer" to inputPeer(peerType, peerId, accessHash),
            "id" to msgId,
            "message" to text.text,
        )
        if (text.entities.isNotEmpty()) fields["entities"] = toTlEntities(text.entities)
        invoke(scope, TlObject("messages.editMessage", fields))
    }

    suspend fun sendReaction(scope: CoroutineScope, peerType: String, peerId: Long, accessHash: Long, msgId: Int, emojis: List<String>) {
        val rx = if (emojis.isEmpty()) listOf(TlObject("reactionEmpty"))
        else emojis.map { TlObject("reactionEmoji", mapOf("emoticon" to it)) }
        invoke(
            scope,
            TlObject(
                "messages.sendReaction",
                mapOf(
                    "peer" to inputPeer(peerType, peerId, accessHash),
                    "msg_id" to msgId,
                    "reaction" to rx,
                ),
            ),
        )
    }

    suspend fun deleteMessages(scope: CoroutineScope, peerType: String, peerId: Long, accessHash: Long, ids: List<Int>, revoke: Boolean = true) {
        if (peerType == "channel") {
            val channel = TlObject("inputChannel", mapOf("channel_id" to peerId, "access_hash" to accessHash))
            invoke(scope, TlObject("channels.deleteMessages", mapOf("channel" to channel, "id" to ids)))
        } else {
            invoke(scope, TlObject("messages.deleteMessages", mapOf("revoke" to revoke, "id" to ids)))
        }
    }

    /** Marks incoming messages in a Telegram dialog as read up to `maxId`. */
    suspend fun readHistory(scope: CoroutineScope, peerType: String, peerId: Long, accessHash: Long, maxId: Int) {
        if (maxId <= 0) return
        if (peerType == "channel") {
            val channel = TlObject("inputChannel", mapOf("channel_id" to peerId, "access_hash" to accessHash))
            invoke(scope, TlObject("channels.readHistory", mapOf("channel" to channel, "max_id" to maxId)))
        } else {
            invoke(scope, TlObject("messages.readHistory", mapOf("peer" to inputPeer(peerType, peerId, accessHash), "max_id" to maxId)))
        }
    }

    /** Sends or cancels a typing action in a Telegram chat. */
    suspend fun setTyping(scope: CoroutineScope, peerType: String, peerId: Long, accessHash: Long, typing: Boolean) {
        val action = TlObject(if (typing) "sendMessageTypingAction" else "sendMessageCancelAction")
        invoke(scope, TlObject("messages.setTyping", mapOf("peer" to inputPeer(peerType, peerId, accessHash), "action" to action)))
    }

    /** Uploads raw bytes to Telegram in 512 KB chunks, returning an `inputFile` (<= 10 MB) or `inputFileBig` (> 10 MB). */
    suspend fun uploadFile(scope: CoroutineScope, bytes: ByteArray, fileName: String): TlObject {
        val fileId = java.security.SecureRandom().nextLong()
        val chunkSize = 512 * 1024
        val totalParts = maxOf(1, (bytes.size + chunkSize - 1) / chunkSize)
        val isBig = bytes.size > 10 * 1024 * 1024
        for (part in 0 until totalParts) {
            val start = part * chunkSize
            val end = minOf(bytes.size, start + chunkSize)
            val slice = bytes.copyOfRange(start, end)
            if (isBig) {
                invoke(
                    scope,
                    TlObject(
                        "upload.saveBigFilePart",
                        mapOf("file_id" to fileId, "file_part" to part, "file_total_parts" to totalParts, "bytes" to slice),
                    ),
                )
            } else {
                invoke(
                    scope,
                    TlObject(
                        "upload.saveFilePart",
                        mapOf("file_id" to fileId, "file_part" to part, "bytes" to slice),
                    ),
                )
            }
        }
        return if (isBig) {
            TlObject("inputFileBig", mapOf("id" to fileId, "parts" to totalParts, "name" to fileName))
        } else {
            TlObject("inputFile", mapOf("id" to fileId, "parts" to totalParts, "name" to fileName, "md5_checksum" to ""))
        }
    }

    /** Sends a single media message (`inputMediaUploadedPhoto`, `inputMediaUploadedDocument`, `inputMediaGeoPoint`, etc.). */
    suspend fun sendMedia(
        scope: CoroutineScope,
        peerType: String,
        peerId: Long,
        accessHash: Long,
        media: TlObject,
        caption: TelegramText,
        replyToId: Int?,
        randomId: Long,
    ): Long? {
        val fields = mutableMapOf<String, Any?>(
            "peer" to inputPeer(peerType, peerId, accessHash),
            "media" to media,
            "message" to caption.text,
            "random_id" to randomId,
        )
        if (replyToId != null) fields["reply_to"] = TlObject("inputReplyToMessage", mapOf("reply_to_msg_id" to replyToId))
        if (caption.entities.isNotEmpty()) fields["entities"] = toTlEntities(caption.entities)
        val res = invoke(scope, TlObject("messages.sendMedia", fields)) as? TlObject ?: return null
        if (res.name == "updateShortSentMessage") return res.int("id")?.toLong()
        for (u in res.objList("updates")) {
            if (u.name == "updateMessageID") return u.int("id")?.toLong()
            if (u.name == "updateNewMessage" || u.name == "updateNewChannelMessage") return u.obj("message")?.int("id")?.toLong()
        }
        return null
    }

    /** Uploads an `inputMediaUploaded*` to Telegram without sending, returning a server-referenced `inputMediaPhoto`/`inputMediaDocument` for `sendMultiMedia`. */
    suspend fun uploadMediaForAlbum(scope: CoroutineScope, peerType: String, peerId: Long, accessHash: Long, media: TlObject): TlObject? {
        val res = invoke(
            scope,
            TlObject("messages.uploadMedia", mapOf("peer" to inputPeer(peerType, peerId, accessHash), "media" to media)),
        ) as? TlObject ?: return null
        return when (res.name) {
            "messageMediaPhoto" -> {
                val p = res.obj("photo") ?: return null
                val inputPhoto = TlObject(
                    "inputPhoto",
                    mapOf(
                        "id" to (p.long("id") ?: return null),
                        "access_hash" to (p.long("access_hash") ?: 0L),
                        "file_reference" to (p.bytes("file_reference") ?: ByteArray(0)),
                    ),
                )
                TlObject("inputMediaPhoto", mapOf("id" to inputPhoto))
            }
            "messageMediaDocument" -> {
                val doc = res.obj("document") ?: return null
                val inputDoc = TlObject(
                    "inputDocument",
                    mapOf(
                        "id" to (doc.long("id") ?: return null),
                        "access_hash" to (doc.long("access_hash") ?: 0L),
                        "file_reference" to (doc.bytes("file_reference") ?: ByteArray(0)),
                    ),
                )
                TlObject("inputMediaDocument", mapOf("id" to inputDoc))
            }
            else -> null
        }
    }

    /** Sends an album (`messages.sendMultiMedia`) and returns a map of `randomId -> sentMessageId`. */
    suspend fun sendMultiMedia(
        scope: CoroutineScope,
        peerType: String,
        peerId: Long,
        accessHash: Long,
        items: List<Triple<TlObject, TelegramText, Long>>,
        replyToId: Int?,
    ): Map<Long, Long> {
        val singles = items.map { (media, caption, randId) ->
            val f = mutableMapOf<String, Any?>(
                "media" to media,
                "random_id" to randId,
                "message" to caption.text,
            )
            if (caption.entities.isNotEmpty()) f["entities"] = toTlEntities(caption.entities)
            TlObject("inputSingleMedia", f)
        }
        val fields = mutableMapOf<String, Any?>(
            "peer" to inputPeer(peerType, peerId, accessHash),
            "multi_media" to singles,
        )
        if (replyToId != null) fields["reply_to"] = TlObject("inputReplyToMessage", mapOf("reply_to_msg_id" to replyToId))
        val res = invoke(scope, TlObject("messages.sendMultiMedia", fields)) as? TlObject ?: return emptyMap()
        val idsByRandom = mutableMapOf<Long, Long>()
        for (u in res.objList("updates")) {
            if (u.name == "updateMessageID") {
                val rid = u.long("random_id")
                val mid = u.int("id")?.toLong()
                if (rid != null && mid != null) idsByRandom[rid] = mid
            }
        }
        return idsByRandom
    }

    /** Sends a location pin (`inputMediaGeoPoint`) to a Telegram chat. */
    suspend fun sendLocation(
        scope: CoroutineScope,
        peerType: String,
        peerId: Long,
        accessHash: Long,
        lat: Double,
        lng: Double,
        replyToId: Int?,
        randomId: Long,
    ): Long? {
        val geo = TlObject("inputMediaGeoPoint", mapOf("geo_point" to TlObject("inputGeoPoint", mapOf("lat" to lat, "long" to lng))))
        return sendMedia(scope, peerType, peerId, accessHash, geo, TelegramText("", emptyList()), replyToId, randomId)
    }

    data class StickerSetSummary(
        val id: Long,
        val accessHash: Long,
        val shortName: String,
        val title: String,
        val count: Int,
        val thumbDcId: Int? = null,
        val thumbVersion: Int? = null,
        val hasRasterThumb: Boolean = false,
    ) {
        fun thumbRef(): LiveMediaRef? {
            if (!hasRasterThumb || thumbDcId == null || thumbVersion == null || thumbVersion <= 0) return null
            return LiveMediaRef(
                path = "tg-pack-$id",
                dcId = thumbDcId,
                location = TlObject(
                    "inputStickerSetThumb",
                    mapOf(
                        "stickerset" to TlObject("inputStickerSetID", mapOf("id" to id, "access_hash" to accessHash)),
                        "thumb_version" to thumbVersion,
                    ),
                ),
            )
        }
    }

    data class TelegramStickerDoc(
        val id: Long,
        val accessHash: Long,
        val fileReference: ByteArray,
        val dcId: Int,
        val mimeType: String,
        val emoji: String,
        val isAnimated: Boolean,
        val isVideo: Boolean,
        val width: Int,
        val height: Int,
        val packId: String?,
        val thumbSizeType: String?,
    ) {
        fun fileRef(): LiveMediaRef = LiveMediaRef(
            path = "tg-sticker-$id",
            dcId = dcId,
            location = TlObject(
                "inputDocumentFileLocation",
                mapOf(
                    "id" to id,
                    "access_hash" to accessHash,
                    "file_reference" to fileReference,
                    "thumb_size" to "",
                ),
            ),
        )

        fun thumbRef(): LiveMediaRef? {
            val t = thumbSizeType?.takeIf { it.isNotEmpty() } ?: return null
            return LiveMediaRef(
                path = "tg-sticker-thumb-$id",
                dcId = dcId,
                location = TlObject(
                    "inputDocumentFileLocation",
                    mapOf(
                        "id" to id,
                        "access_hash" to accessHash,
                        "file_reference" to fileReference,
                        "thumb_size" to t,
                    ),
                ),
            )
        }

        override fun equals(other: Any?): Boolean {
            if (this === other) return true
            if (other !is TelegramStickerDoc) return false
            return id == other.id &&
                accessHash == other.accessHash &&
                fileReference.contentEquals(other.fileReference) &&
                dcId == other.dcId &&
                mimeType == other.mimeType &&
                emoji == other.emoji &&
                isAnimated == other.isAnimated &&
                isVideo == other.isVideo &&
                width == other.width &&
                height == other.height &&
                packId == other.packId &&
                thumbSizeType == other.thumbSizeType
        }

        override fun hashCode(): Int {
            var res = id.hashCode()
            res = 31 * res + accessHash.hashCode()
            res = 31 * res + fileReference.contentHashCode()
            res = 31 * res + dcId
            res = 31 * res + mimeType.hashCode()
            res = 31 * res + emoji.hashCode()
            res = 31 * res + isAnimated.hashCode()
            res = 31 * res + isVideo.hashCode()
            res = 31 * res + width
            res = 31 * res + height
            res = 31 * res + (packId?.hashCode() ?: 0)
            res = 31 * res + (thumbSizeType?.hashCode() ?: 0)
            return res
        }
    }

    internal fun parseStickerDoc(doc: TlObject, packIdHint: String? = null): TelegramStickerDoc? {
        if (doc.name != "document") return null
        val did = doc.long("id") ?: return null
        val hash = doc.long("access_hash") ?: return null
        val ref = doc.bytes("file_reference") ?: return null
        val dc = doc.int("dc_id") ?: return null
        val mime = doc.str("mime_type") ?: "image/webp"
        val attrs = doc.objList("attributes")
        val stickerAttr = attrs.firstOrNull { it.name == "documentAttributeSticker" }
        val emoji = stickerAttr?.str("alt").orEmpty()
        val imgSize = attrs.firstOrNull { it.name == "documentAttributeImageSize" }
        val vidAttr = attrs.firstOrNull { it.name == "documentAttributeVideo" }
        val w = vidAttr?.int("w") ?: imgSize?.int("w") ?: 512
        val h = vidAttr?.int("h") ?: imgSize?.int("h") ?: 512
        val isAnimated = mime == "application/x-tgsticker"
        val isVideo = mime.startsWith("video/")
        val packId = packIdHint ?: stickerAttr?.obj("stickerset")
            ?.takeIf { it.name == "inputStickerSetID" }
            ?.long("id")
            ?.toString()
        val thumbs = doc.objList("thumbs")
        val rasterThumb = thumbs.firstOrNull { t ->
            (t.name == "photoSize" || t.name == "photoSizeProgressive") &&
                (t.str("type") == "s" || t.str("type") == "m")
        } ?: thumbs.firstOrNull { it.name == "photoSize" || it.name == "photoSizeProgressive" }
        return TelegramStickerDoc(
            id = did,
            accessHash = hash,
            fileReference = ref,
            dcId = dc,
            mimeType = mime,
            emoji = emoji,
            isAnimated = isAnimated,
            isVideo = isVideo,
            width = maxOf(64, w),
            height = maxOf(64, h),
            packId = packId,
            thumbSizeType = rasterThumb?.str("type"),
        )
    }

    /** Lists the user's installed regular (non-archived, non-mask, non-emoji) Telegram sticker sets. */
    suspend fun getAllStickers(scope: CoroutineScope): List<StickerSetSummary> {
        val res = invoke(scope, TlObject("messages.getAllStickers", mapOf("hash" to 0L))) as? TlObject ?: return emptyList()
        if (res.name != "messages.allStickers") return emptyList()
        return res.objList("sets").mapNotNull { s ->
            val id = s.long("id") ?: return@mapNotNull null
            if (s.bool("archived") || s.bool("masks") || s.bool("emojis")) return@mapNotNull null
            val thumbs = s.objList("thumbs")
            val hasRasterThumb = thumbs.any { t ->
                (t.name == "photoSize" || t.name == "photoSizeProgressive") && (t.str("type") == "s" || t.str("type") == "m")
            }
            StickerSetSummary(
                id = id,
                accessHash = s.long("access_hash") ?: 0L,
                shortName = s.str("short_name").orEmpty(),
                title = s.str("title").orEmpty().ifEmpty { "Stickers" },
                count = s.int("count") ?: 0,
                thumbDcId = s.int("thumb_dc_id"),
                thumbVersion = s.int("thumb_version"),
                hasRasterThumb = hasRasterThumb,
            )
        }
    }

    /** Fetches sticker documents inside one installed Telegram sticker set. */
    suspend fun getStickerSet(scope: CoroutineScope, setId: Long, accessHash: Long): List<TelegramStickerDoc> {
        val input = TlObject("inputStickerSetID", mapOf("id" to setId, "access_hash" to accessHash))
        val res = invoke(scope, TlObject("messages.getStickerSet", mapOf("stickerset" to input, "hash" to 0))) as? TlObject ?: return emptyList()
        if (res.name != "messages.stickerSet") return emptyList()
        val packId = setId.toString()
        return res.objList("documents").mapNotNull { parseStickerDoc(it, packIdHint = packId) }
    }

    /** Fetches the user's favorited Telegram sticker documents. */
    suspend fun getFavedStickers(scope: CoroutineScope): List<TelegramStickerDoc> {
        val res = invoke(scope, TlObject("messages.getFavedStickers", mapOf("hash" to 0L))) as? TlObject ?: return emptyList()
        if (res.name != "messages.favedStickers") return emptyList()
        return res.objList("stickers").mapNotNull { parseStickerDoc(it) }
    }
}
