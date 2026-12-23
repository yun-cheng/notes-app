import CommonCrypto
import CryptoKit
import Foundation
import Network
import Synchronization

// MARK: - 1. Pure-Swift Arbitrary-Precision Unsigned Integer (for RSA / DH / SRP / PQ)

public struct BigNat: Sendable, Equatable, Comparable, Hashable {
    /// Little-endian base-2^32 limbs, normalized so the most significant limb is non-zero (empty = 0).
    public private(set) var limbs: [UInt32]

    public static let zero = BigNat(limbs: [])
    public static let one = BigNat(limbs: [1])
    public static let two = BigNat(limbs: [2])

    public init(limbs: [UInt32]) {
        var copy = limbs
        while copy.last == 0 { copy.removeLast() }
        self.limbs = copy
    }

    public init(_ value: UInt64) {
        if value == 0 {
            self.limbs = []
        } else if value <= UInt64(UInt32.max) {
            self.limbs = [UInt32(value)]
        } else {
            self.limbs = [UInt32(truncatingIfNeeded: value), UInt32(value >> 32)]
        }
    }

    public init(bigEndianData data: Data) {
        let bytes = Array(data)
        var start = 0
        while start < bytes.count && bytes[start] == 0 { start += 1 }
        guard start < bytes.count else {
            self.init(limbs: [])
            return
        }
        let slice = bytes[start...]
        let count = slice.count
        var out: [UInt32] = []
        out.reserveCapacity((count + 3) / 4)
        var i = bytes.count
        while i > start {
            let lo = max(start, i - 4)
            var word: UInt32 = 0
            for j in lo..<i {
                word = (word << 8) | UInt32(bytes[j])
            }
            out.append(word)
            i = lo
        }
        self.init(limbs: out)
    }

    public init?(hex: String) {
        let cleaned = hex.trimmingCharacters(in: .whitespacesAndNewlines)
        let padded = cleaned.count % 2 == 0 ? cleaned : "0" + cleaned
        var data = Data(capacity: padded.count / 2)
        var idx = padded.startIndex
        while idx < padded.endIndex {
            let next = padded.index(idx, offsetBy: 2)
            guard let byte = UInt8(padded[idx..<next], radix: 16) else { return nil }
            data.append(byte)
            idx = next
        }
        self.init(bigEndianData: data)
    }

    public var isZero: Bool { limbs.isEmpty }
    public var isEven: Bool { limbs.isEmpty || (limbs[0] & 1) == 0 }

    public var bitLength: Int {
        guard let top = limbs.last else { return 0 }
        return (limbs.count - 1) * 32 + (32 - top.leadingZeroBitCount)
    }

    public func bit(at index: Int) -> Bool {
        let word = index / 32
        guard word >= 0 && word < limbs.count else { return false }
        return ((limbs[word] >> (index % 32)) & 1) != 0
    }

    public func toBigEndianData(fixedLength: Int? = nil) -> Data {
        var bytes: [UInt8] = []
        bytes.reserveCapacity(limbs.count * 4)
        for limb in limbs.reversed() {
            bytes.append(UInt8((limb >> 24) & 0xFF))
            bytes.append(UInt8((limb >> 16) & 0xFF))
            bytes.append(UInt8((limb >> 8) & 0xFF))
            bytes.append(UInt8(limb & 0xFF))
        }
        var firstNonZero = 0
        while firstNonZero < bytes.count && bytes[firstNonZero] == 0 { firstNonZero += 1 }
        let minimal: [UInt8] = firstNonZero < bytes.count ? Array(bytes[firstNonZero...]) : [0]
        guard let fixed = fixedLength else {
            return Data(minimal)
        }
        if minimal.count >= fixed {
            return Data(minimal.suffix(fixed))
        }
        var padded = Data(count: fixed - minimal.count)
        padded.append(contentsOf: minimal)
        return padded
    }

    public static func < (lhs: BigNat, rhs: BigNat) -> Bool {
        if lhs.limbs.count != rhs.limbs.count { return lhs.limbs.count < rhs.limbs.count }
        for i in stride(from: lhs.limbs.count - 1, through: 0, by: -1) {
            if lhs.limbs[i] != rhs.limbs[i] { return lhs.limbs[i] < rhs.limbs[i] }
        }
        return false
    }

    public static func + (lhs: BigNat, rhs: BigNat) -> BigNat {
        let n = max(lhs.limbs.count, rhs.limbs.count)
        var out: [UInt32] = []
        out.reserveCapacity(n + 1)
        var carry: UInt64 = 0
        for i in 0..<n {
            let a = i < lhs.limbs.count ? UInt64(lhs.limbs[i]) : 0
            let b = i < rhs.limbs.count ? UInt64(rhs.limbs[i]) : 0
            let sum = a + b + carry
            out.append(UInt32(truncatingIfNeeded: sum))
            carry = sum >> 32
        }
        if carry != 0 { out.append(UInt32(carry)) }
        return BigNat(limbs: out)
    }

    public static func - (lhs: BigNat, rhs: BigNat) -> BigNat {
        precondition(lhs >= rhs, "BigNat subtraction underflow")
        var out = lhs.limbs
        var borrow: Int64 = 0
        for i in 0..<out.count {
            let a = Int64(out[i])
            let b = i < rhs.limbs.count ? Int64(rhs.limbs[i]) : 0
            var diff = a - b - borrow
            if diff < 0 {
                diff += 1 << 32
                borrow = 1
            } else {
                borrow = 0
            }
            out[i] = UInt32(diff)
        }
        return BigNat(limbs: out)
    }

    public static func absDiff(_ a: BigNat, _ b: BigNat) -> BigNat {
        a >= b ? (a - b) : (b - a)
    }

    public static func * (lhs: BigNat, rhs: BigNat) -> BigNat {
        if lhs.isZero || rhs.isZero { return .zero }
        var out = [UInt32](repeating: 0, count: lhs.limbs.count + rhs.limbs.count)
        for i in 0..<lhs.limbs.count {
            let a = UInt64(lhs.limbs[i])
            var carry: UInt64 = 0
            for j in 0..<rhs.limbs.count {
                let prod = a * UInt64(rhs.limbs[j]) + UInt64(out[i + j]) + carry
                out[i + j] = UInt32(truncatingIfNeeded: prod)
                carry = prod >> 32
            }
            var k = i + rhs.limbs.count
            while carry != 0 {
                let sum = UInt64(out[k]) + carry
                out[k] = UInt32(truncatingIfNeeded: sum)
                carry = sum >> 32
                k += 1
            }
        }
        return BigNat(limbs: out)
    }

    func shiftedLeft(bits: Int) -> BigNat {
        if isZero || bits == 0 { return self }
        let wordShift = bits / 32
        let bitShift = bits % 32
        var out = [UInt32](repeating: 0, count: limbs.count + wordShift + (bitShift > 0 ? 1 : 0))
        if bitShift == 0 {
            for i in 0..<limbs.count { out[i + wordShift] = limbs[i] }
        } else {
            var carry: UInt32 = 0
            for i in 0..<limbs.count {
                let v = limbs[i]
                out[i + wordShift] = (v << bitShift) | carry
                carry = v >> (32 - bitShift)
            }
            if carry != 0 { out[limbs.count + wordShift] = carry }
        }
        return BigNat(limbs: out)
    }

    func shiftedRight(bits: Int) -> BigNat {
        if isZero || bits == 0 { return self }
        let wordShift = bits / 32
        let bitShift = bits % 32
        if wordShift >= limbs.count { return .zero }
        var out = [UInt32](repeating: 0, count: limbs.count - wordShift)
        if bitShift == 0 {
            for i in 0..<out.count { out[i] = limbs[i + wordShift] }
        } else {
            var carry: UInt32 = 0
            for i in stride(from: out.count - 1, through: 0, by: -1) {
                let v = limbs[i + wordShift]
                out[i] = (v >> bitShift) | carry
                carry = v << (32 - bitShift)
            }
        }
        return BigNat(limbs: out)
    }

    /// Knuth Algorithm D division for multi-limb BigNat.
    public func divMod(_ divisor: BigNat) -> (quotient: BigNat, remainder: BigNat) {
        precondition(!divisor.isZero, "Division by zero")
        if self < divisor { return (.zero, self) }
        if divisor.limbs.count == 1 {
            let d = UInt64(divisor.limbs[0])
            var q = [UInt32](repeating: 0, count: limbs.count)
            var rem: UInt64 = 0
            for i in stride(from: limbs.count - 1, through: 0, by: -1) {
                let cur = (rem << 32) | UInt64(limbs[i])
                q[i] = UInt32(cur / d)
                rem = cur % d
            }
            return (BigNat(limbs: q), BigNat(rem))
        }

        let n = divisor.limbs.count
        let m = limbs.count - n
        let shift = divisor.limbs[n - 1].leadingZeroBitCount
        let v = divisor.shiftedLeft(bits: shift)
        var uLimbs = shiftedLeft(bits: shift).limbs
        while uLimbs.count <= m + n { uLimbs.append(0) }

        var qLimbs = [UInt32](repeating: 0, count: m + 1)
        let vn1 = UInt64(v.limbs[n - 1])
        let vn2 = UInt64(v.limbs[n - 2])
        let base: UInt64 = 1 << 32

        for j in stride(from: m, through: 0, by: -1) {
            let hi = (UInt64(uLimbs[j + n]) << 32) | UInt64(uLimbs[j + n - 1])
            var qhat = hi / vn1
            var rhat = hi % vn1
            while qhat >= base || qhat * vn2 > (rhat << 32) + UInt64(uLimbs[j + n - 2]) {
                qhat -= 1
                rhat += vn1
                if rhat >= base { break }
            }

            var borrow: Int64 = 0
            var mulCarry: UInt64 = 0
            for i in 0..<n {
                let p = qhat * UInt64(v.limbs[i]) + mulCarry
                mulCarry = p >> 32
                let pLo = Int64(p & 0xFFFF_FFFF)
                let diff = Int64(uLimbs[j + i]) - pLo - borrow
                if diff < 0 {
                    uLimbs[j + i] = UInt32(bitPattern: Int32(truncatingIfNeeded: diff))
                    borrow = ((-diff) + 0xFFFF_FFFF) >> 32
                } else {
                    uLimbs[j + i] = UInt32(diff)
                    borrow = 0
                }
            }
            let topDiff = Int64(uLimbs[j + n]) - Int64(mulCarry) - borrow
            if topDiff < 0 {
                // qhat was 1 too large — add v back
                qhat -= 1
                var addCarry: UInt64 = 0
                for i in 0..<n {
                    let s = UInt64(uLimbs[j + i]) + UInt64(v.limbs[i]) + addCarry
                    uLimbs[j + i] = UInt32(truncatingIfNeeded: s)
                    addCarry = s >> 32
                }
                uLimbs[j + n] = UInt32(truncatingIfNeeded: UInt64(bitPattern: topDiff) &+ addCarry)
            } else {
                uLimbs[j + n] = UInt32(topDiff)
            }
            qLimbs[j] = UInt32(qhat)
        }
        let rem = BigNat(limbs: Array(uLimbs.prefix(n))).shiftedRight(bits: shift)
        return (BigNat(limbs: qLimbs), rem)
    }

    public static func / (lhs: BigNat, rhs: BigNat) -> BigNat { lhs.divMod(rhs).quotient }
    public static func % (lhs: BigNat, rhs: BigNat) -> BigNat { lhs.divMod(rhs).remainder }

    public static func gcd(_ a: BigNat, _ b: BigNat) -> BigNat {
        var x = a
        var y = b
        while !y.isZero {
            let r = x % y
            x = y
            y = r
        }
        return x
    }

    public func modPow(exponent: BigNat, modulus: BigNat) -> BigNat {
        precondition(!modulus.isZero, "Modulus must be non-zero")
        if modulus == .one { return .zero }
        var result = BigNat.one
        var base = self % modulus
        let bits = exponent.bitLength
        for i in 0..<bits {
            if exponent.bit(at: i) {
                result = (result * base) % modulus
            }
            base = (base * base) % modulus
        }
        return result
    }
}

// MARK: - 2. AES-256-IGE & MTProto 2.0 Cryptographic Primitives

public enum AesIgeError: LocalizedError, Sendable {
    case invalidInputSizes
    case invalidBuffer
    case cryptorInitFailed(Int32)
    case cryptorUpdateFailed(Int32)

    public var errorDescription: String? {
        switch self {
        case .invalidInputSizes: "Invalid AES-256-IGE input sizes"
        case .invalidBuffer: "Invalid AES-256-IGE buffer"
        case .cryptorInitFailed(let status): "AES-ECB init failed (\(status))"
        case .cryptorUpdateFailed(let status): "AES-ECB failed (\(status))"
        }
    }
}

public enum AesIge {
    private static func run(_ input: Data, key: Data, iv: Data, encrypt: Bool) throws -> Data {
        guard input.count % 16 == 0, key.count == 32, iv.count == 32 else {
            throw AesIgeError.invalidInputSizes
        }
        let count = input.count
        if count == 0 { return Data() }

        var cryptorRef: CCCryptorRef?
        let createStatus = key.withUnsafeBytes { keyBuf in
            CCCryptorCreate(
                CCOperation(encrypt ? kCCEncrypt : kCCDecrypt),
                CCAlgorithm(kCCAlgorithmAES),
                CCOptions(kCCOptionECBMode),
                keyBuf.baseAddress,
                32,
                nil,
                &cryptorRef
            )
        }
        guard createStatus == kCCSuccess, let cryptor = cryptorRef else {
            throw AesIgeError.cryptorInitFailed(createStatus)
        }
        defer { _ = CCCryptorRelease(cryptor) }

        var out = Data(count: count)
        try input.withUnsafeBytes { inRaw in
            try iv.withUnsafeBytes { ivRaw in
                try out.withUnsafeMutableBytes { outRaw in
                    guard let inPtr = inRaw.bindMemory(to: UInt8.self).baseAddress,
                          let ivPtr = ivRaw.bindMemory(to: UInt8.self).baseAddress,
                          let outPtr = outRaw.bindMemory(to: UInt8.self).baseAddress else {
                        throw AesIgeError.invalidBuffer
                    }
                    // AES-IGE IV layout is y_0 (0..<16) || x_0 (16..<32).
                    var xPrev: UnsafePointer<UInt8> = ivPtr.advanced(by: 16)
                    var yPrev: UnsafePointer<UInt8> = ivPtr
                    var block: (UInt8, UInt8, UInt8, UInt8, UInt8, UInt8, UInt8, UInt8,
                                UInt8, UInt8, UInt8, UInt8, UInt8, UInt8, UInt8, UInt8) =
                        (0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0)
                    try withUnsafeMutableBytes(of: &block) { blockRaw in
                        let blockPtr = blockRaw.bindMemory(to: UInt8.self).baseAddress!
                        var outLen = 0
                        var off = 0
                        if encrypt {
                            while off < count {
                                let pBlock = inPtr.advanced(by: off)
                                let oBlock = outPtr.advanced(by: off)
                                for i in 0..<16 { blockPtr[i] = pBlock[i] ^ yPrev[i] }
                                let status = CCCryptorUpdate(cryptor, blockPtr, 16, oBlock, 16, &outLen)
                                guard status == kCCSuccess, outLen == 16 else {
                                    throw AesIgeError.cryptorUpdateFailed(status)
                                }
                                for i in 0..<16 { oBlock[i] ^= xPrev[i] }
                                xPrev = pBlock
                                yPrev = UnsafePointer(oBlock)
                                off += 16
                            }
                        } else {
                            while off < count {
                                let cBlock = inPtr.advanced(by: off)
                                let oBlock = outPtr.advanced(by: off)
                                for i in 0..<16 { blockPtr[i] = cBlock[i] ^ xPrev[i] }
                                let status = CCCryptorUpdate(cryptor, blockPtr, 16, oBlock, 16, &outLen)
                                guard status == kCCSuccess, outLen == 16 else {
                                    throw AesIgeError.cryptorUpdateFailed(status)
                                }
                                for i in 0..<16 { oBlock[i] ^= yPrev[i] }
                                xPrev = UnsafePointer(oBlock)
                                yPrev = cBlock
                                off += 16
                            }
                        }
                    }
                }
            }
        }
        return out
    }

    public static func encrypt(_ plain: Data, key: Data, iv: Data) throws -> Data {
        try run(plain, key: key, iv: iv, encrypt: true)
    }

    public static func decrypt(_ ciphertext: Data, key: Data, iv: Data) throws -> Data {
        try run(ciphertext, key: key, iv: iv, encrypt: false)
    }
}

public enum MtProtoCrypto {
    public struct RsaPublicKey: Sendable {
        public let fingerprint: Int64
        public let modulus: BigNat
        public let exponent: BigNat

        public init(fingerprintHex: String, modulusHex: String, exponentHex: String) {
            self.fingerprint = Int64(bitPattern: UInt64(fingerprintHex, radix: 16) ?? 0)
            self.modulus = BigNat(hex: modulusHex) ?? .zero
            self.exponent = BigNat(hex: exponentHex) ?? .zero
        }
    }

    /// Current Telegram production RSA-2048 public keys (from Telegram / @mtcute).
    public static let productionRsaKeys: [RsaPublicKey] = [
        RsaPublicKey(
            fingerprintHex: "b25898df208d2603",
            modulusHex: "c8c11d635691fac091dd9489aedced2932aa8a0bcefef05fa800892d9b52ed03200865c9e97211cb2ee6c7ae96d3fb0e15aeffd66019b44a08a240cfdd2868a85e1f54d6fa5deaa041f6941ddf302690d61dc476385c2fa655142353cb4e4b59f6e5b6584db76fe8b1370263246c010c93d011014113ebdf987d093f9d37c2be48352d69a1683f8f6e6c2167983c761e3ab169fde5daaa12123fa1beab621e4da5935e9c198f82f35eae583a99386d8110ea6bd1abb0f568759f62694419ea5f69847c43462abef858b4cb5edc84e7b9226cd7bd7e183aa974a712c079dde85b9dc063b8a5c08e8f859c0ee5dcd824c7807f20153361a7f63cfd2a433a1be7f5",
            exponentHex: "010001"
        ),
        RsaPublicKey(
            fingerprintHex: "d09d1d85de64fd85",
            modulusHex: "e8bb3305c0b52c6cf2afdf7637313489e63e05268e5badb601af417786472e5f93b85438968e20e6729a301c0afc121bf7151f834436f7fda680847a66bf64accec78ee21c0b316f0edafe2f41908da7bd1f4a5107638eeb67040ace472a14f90d9f7c2b7def99688ba3073adb5750bb02964902a359fe745d8170e36876d4fd8a5d41b2a76cbff9a13267eb9580b2d06d10357448d20d9da2191cb5d8c93982961cdfdeda629e37f1fb09a0722027696032fe61ed663db7a37f6f263d370f69db53a0dc0a1748bdaaff6209d5645485e6e001d1953255757e4b8e42813347b11da6ab500fd0ace7e6dfa3736199ccaf9397ed0745a427dcfa6cd67bcb1acff3",
            exponentHex: "010001"
        ),
    ]

    public static func sha1(_ parts: Data...) -> Data {
        var h = Insecure.SHA1()
        for p in parts { h.update(data: p) }
        return Data(h.finalize())
    }

    public static func sha256(_ parts: Data...) -> Data {
        var h = SHA256()
        for p in parts { h.update(data: p) }
        return Data(h.finalize())
    }

    public static func randomBytes(_ count: Int) -> Data {
        var rng = SystemRandomNumberGenerator()
        var out = Data(count: count)
        out.withUnsafeMutableBytes { buf in
            for i in 0..<buf.count { buf[i] = UInt8.random(in: 0...255, using: &rng) }
        }
        return out
    }

    public static func constantTimeEquals(_ a: Data, _ b: Data) -> Bool {
        guard a.count == b.count else { return false }
        var diff: UInt8 = 0
        for i in 0..<a.count {
            diff |= a[a.startIndex + i] ^ b[b.startIndex + i]
        }
        return diff == 0
    }

    /// Miller-Rabin primality test using fixed small-prime witnesses.
    public static func isProbablePrime(_ n: BigNat, rounds: Int = 8) -> Bool {
        if n < BigNat(2) { return false }
        let smallPrimes: [UInt64] = [2, 3, 5, 7, 11, 13, 17, 19, 23, 29, 31, 37, 41, 43, 47, 53]
        for sp in smallPrimes {
            let p = BigNat(sp)
            if n == p { return true }
            if (n % p).isZero { return false }
        }
        let nMinus1 = n - .one
        var d = nMinus1
        var s = 0
        while d.isEven {
            d = d.shiftedRight(bits: 1)
            s += 1
        }
        let witnesses: [UInt64] = [2, 3, 5, 7, 11, 13, 17, 19, 23, 29, 31, 37]
        for idx in 0..<min(rounds, witnesses.count) {
            let a = BigNat(witnesses[idx])
            if a >= n { break }
            var x = a.modPow(exponent: d, modulus: n)
            if x == .one || x == nMinus1 { continue }
            var composite = true
            if s > 1 {
                for _ in 1..<s {
                    x = (x * x) % n
                    if x == nMinus1 { composite = false; break }
                }
            }
            if composite { return false }
        }
        return true
    }

    private static let validatedSafePrimes = Mutex<Set<Data>>([])

    /// Validates MTProto 2.0 / SRP-6a 2048-bit safe prime `p` and generator `g` (2...7 with Telegram quadratic-residue checks).
    public static func validateDhParameters(p: BigNat, g: Int32) -> Bool {
        guard p.bitLength == 2048, g >= 2, g <= 7 else { return false }
        switch g {
        case 2:
            if (p % BigNat(8)) != BigNat(7) { return false }
        case 3:
            if (p % BigNat(3)) != BigNat(2) { return false }
        case 4:
            break
        case 5:
            let r = p % BigNat(5)
            if r != BigNat(1) && r != BigNat(4) { return false }
        case 6:
            let r = p % BigNat(24)
            if r != BigNat(19) && r != BigNat(23) { return false }
        case 7:
            let r = p % BigNat(7)
            if r != BigNat(3) && r != BigNat(5) && r != BigNat(6) { return false }
        default:
            return false
        }
        let primeHash = sha256(p.toBigEndianData(fixedLength: 256))
        if validatedSafePrimes.withLock({ $0.contains(primeHash) }) { return true }
        guard isProbablePrime(p, rounds: 8) else { return false }
        let q = (p - .one).shiftedRight(bits: 1)
        guard isProbablePrime(q, rounds: 8) else { return false }
        validatedSafePrimes.withLock { primes in
            if primes.count < 32 {
                primes.insert(primeHash)
            }
        }
        return true
    }

    /// Enforces MTProto 2.0's safety range on DH public values (`g_a` / `g_b`).
    public static func validateDhValue(_ v: BigNat, p: BigNat) -> Bool {
        guard p.bitLength == 2048 else { return false }
        let bound = BigNat.one.shiftedLeft(bits: 2048 - 64)
        return v >= bound && v + bound <= p
    }

    /// Factors 64-bit semiprime `pq` into `(p, q)` with `p <= q` using Brent's Pollard-rho.
    public static func factorizePq(_ pqBytes: Data) throws -> (p: Data, q: Data) {
        guard !pqBytes.isEmpty, pqBytes.count <= 8 else {
            throw MtProtoError.invalidPqLength
        }
        let n = BigNat(bigEndianData: pqBytes)
        guard n >= BigNat(4) else {
            throw MtProtoError.pqTooSmall
        }
        if n.isEven {
            let p = BigNat.two
            let q = n / p
            return (p.toBigEndianData(), q.toBigEndianData())
        }
        var g = BigNat.one
        var seed: UInt64 = 1
        while (g == .one || g == n) && seed < 1000 {
            var y = BigNat(seed + 1) % n
            let c = BigNat(seed) % n
            let m = 128
            g = .one
            var r = 1
            var qAcc = BigNat.one
            var x = y
            var ys = y
            while g == .one && r < (1 << 20) {
                x = y
                for _ in 0..<r { y = (y * y + c) % n }
                var k = 0
                while k < r && g == .one {
                    ys = y
                    let bound = min(m, r - k)
                    for _ in 0..<bound {
                        y = (y * y + c) % n
                        qAcc = (qAcc * BigNat.absDiff(x, y)) % n
                    }
                    g = BigNat.gcd(qAcc, n)
                    k += m
                }
                r *= 2
            }
            if g == n {
                var backSteps = 0
                repeat {
                    ys = (ys * ys + c) % n
                    g = BigNat.gcd(BigNat.absDiff(x, ys), n)
                    backSteps += 1
                } while g == .one && backSteps < 100_000
            }
            seed += 1
        }
        guard g > .one, g < n else {
            throw MtProtoError.pqFactorizationFailed
        }
        let other = n / g
        guard g * other == n, other > .one else {
            throw MtProtoError.invalidPqFactorization
        }
        let p = min(g, other)
        let q = max(g, other)
        return (p.toBigEndianData(), q.toBigEndianData())
    }

    /// MTProto 2.0 `rsa_pad` encryption for `mt_p_q_inner_data_dc`.
    public static func rsaPad(data: Data, key: RsaPublicKey) throws -> Data {
        guard data.count <= 144 else {
            throw MtProtoError.rsaPayloadTooLarge
        }
        var padded = Data(capacity: 192)
        padded.append(data)
        padded.append(randomBytes(192 - data.count))
        while true {
            let aesKey = randomBytes(32)
            let aesIv = Data(count: 32)
            let hash = sha256(aesKey, padded)
            var dataWithHash = Data(capacity: 224)
            dataWithHash.append(contentsOf: padded.reversed())
            dataWithHash.append(hash)
            let encrypted = try AesIge.encrypt(dataWithHash, key: aesKey, iv: aesIv)
            let encHash = sha256(encrypted)
            var combined = Data(capacity: 256)
            for i in 0..<32 {
                combined.append(aesKey[aesKey.startIndex + i] ^ encHash[encHash.startIndex + i])
            }
            combined.append(encrypted)
            let big = BigNat(bigEndianData: combined)
            if big < key.modulus {
                return big.modPow(exponent: key.exponent, modulus: key.modulus).toBigEndianData(fixedLength: 256)
            }
        }
    }

    /// Temporary AES-IGE key & IV from `server_nonce` and `new_nonce` during DH handshake.
    public static func dhKeyIv(serverNonce: Data, newNonce: Data) -> (key: Data, iv: Data) {
        let h1 = sha1(newNonce, serverNonce)
        let h2 = sha1(serverNonce, newNonce)
        let h3 = sha1(newNonce, newNonce)
        var key = Data(capacity: 32)
        key.append(h1.prefix(20))
        key.append(h2.prefix(12))
        var iv = Data(capacity: 32)
        iv.append(h2.subdata(in: 12..<20))
        iv.append(h3.prefix(20))
        iv.append(newNonce.prefix(4))
        return (key, iv)
    }

    public static func authKeyId(_ authKey: Data) -> Int64 {
        let h = sha1(authKey)
        let v = h.withUnsafeBytes { $0.loadUnaligned(fromByteOffset: 12, as: Int64.self) }
        return Int64(littleEndian: v)
    }

    public static func mtp2KeyIv(authKey: Data, msgKey: Data, fromClient: Bool) -> (key: Data, iv: Data) {
        let x = fromClient ? 0 : 8
        let ab = authKey.startIndex
        let a = sha256(msgKey, authKey[(ab + x)..<(ab + x + 36)])
        let b = sha256(authKey[(ab + 40 + x)..<(ab + 76 + x)], msgKey)
        var key = Data(capacity: 32)
        key.append(a[0..<8])
        key.append(b[8..<24])
        key.append(a[24..<32])
        var iv = Data(capacity: 32)
        iv.append(b[0..<8])
        iv.append(a[8..<24])
        iv.append(b[24..<32])
        return (key, iv)
    }

    public static func mtp2MsgKey(authKey: Data, paddedPlain: Data, fromClient: Bool) -> Data {
        let x = fromClient ? 0 : 8
        let ab = authKey.startIndex
        let large = sha256(authKey[(ab + 88 + x)..<(ab + 120 + x)], paddedPlain)
        return large.subdata(in: 8..<24)
    }

    public static func pbkdf2HmacSha512(password: Data, salt: Data, iterations: UInt32, dkLen: Int) throws -> Data {
        var out = Data(count: dkLen)
        let status = password.withUnsafeBytes { pwdPtr in
            salt.withUnsafeBytes { saltPtr in
                out.withUnsafeMutableBytes { outPtr in
                    CCKeyDerivationPBKDF(
                        CCPBKDFAlgorithm(kCCPBKDF2),
                        pwdPtr.bindMemory(to: Int8.self).baseAddress,
                        password.count,
                        saltPtr.bindMemory(to: UInt8.self).baseAddress,
                        salt.count,
                        CCPseudoRandomAlgorithm(kCCPRFHmacAlgSHA512),
                        iterations,
                        outPtr.bindMemory(to: UInt8.self).baseAddress,
                        dkLen
                    )
                }
            }
        }
        guard status == kCCSuccess else {
            throw MtProtoError.pbkdf2Failed(status)
        }
        return out
    }

    /// Telegram 2FA SRP-6a parameters (`inputCheckPasswordSRP`), matching `@mtcute/core`.
    public static func computeSrp(
        password: String,
        srpId: Int64,
        srpB: Data,
        g gInt: Int32,
        p pBytes: Data,
        salt1: Data,
        salt2: Data
    ) throws -> TlObject {
        guard gInt >= 2, gInt <= 7, pBytes.count <= 256, srpB.count <= 256 else {
            throw MtProtoError.invalidSrpParameters
        }
        let p = BigNat(bigEndianData: pBytes)
        guard validateDhParameters(p: p, g: gInt) else {
            throw MtProtoError.unsafeSrpParameters
        }
        let gB = BigNat(bigEndianData: srpB)
        guard gB > .zero && gB < p else {
            throw MtProtoError.invalidSrpValue("B")
        }

        func sh(_ data: Data, _ salt: Data) -> Data { sha256(salt, data, salt) }
        let pwdBytes = Data(password.utf8)
        let ph1 = sh(sh(pwdBytes, salt1), salt2)
        let ph2 = try pbkdf2HmacSha512(password: ph1, salt: salt1, iterations: 100_000, dkLen: 64)
        let xBytes = sh(ph2, salt2)

        let g = BigNat(UInt64(gInt))
        let gBytes = g.toBigEndianData(fixedLength: 256)
        let pPadded = p.toBigEndianData(fixedLength: 256)
        let srpBPadded = gB.toBigEndianData(fixedLength: 256)
        let a = BigNat(bigEndianData: randomBytes(256))
        let gA = g.modPow(exponent: a, modulus: p)
        guard gA > .zero && gA < p else {
            throw MtProtoError.invalidSrpValue("A")
        }
        let gABytes = gA.toBigEndianData(fixedLength: 256)

        let k = BigNat(bigEndianData: sha256(pPadded, gBytes))
        let u = BigNat(bigEndianData: sha256(gABytes, srpBPadded))
        guard !u.isZero else {
            throw MtProtoError.invalidSrpValue("u")
        }
        let x = BigNat(bigEndianData: xBytes)
        let v = g.modPow(exponent: x, modulus: p)
        let kV = (k * v) % p
        let t = gB >= kV ? (gB - kV) : ((gB + p) - kV)
        let sA = t.modPow(exponent: a + u * x, modulus: p)
        let kA = sha256(sA.toBigEndianData(fixedLength: 256))

        let hp = sha256(pPadded)
        let hg = sha256(gBytes)
        var hpXorHg = Data(capacity: 32)
        for i in 0..<32 {
            hpXorHg.append(hp[hp.startIndex + i] ^ hg[hg.startIndex + i])
        }
        let m1 = sha256(hpXorHg, sha256(salt1), sha256(salt2), gABytes, srpBPadded, kA)

        return TlObject("inputCheckPasswordSRP", [
            "srp_id": .long(srpId),
            "A": .bytes(gABytes),
            "M1": .bytes(m1),
        ])
    }
}

// MARK: - 3. Session State, Errors & Live Types

public struct TelegramSessionState: Codable, Sendable, Equatable {
    public var dcId: Int
    public var authKeyBase64: String?
    public var serverSalt: Int64
    public var timeOffset: Int64
    public var userId: Int64?
    public var displayName: String?
    public var phone: String?

    public init(
        dcId: Int = 2,
        authKeyBase64: String? = nil,
        serverSalt: Int64 = 0,
        timeOffset: Int64 = 0,
        userId: Int64? = nil,
        displayName: String? = nil,
        phone: String? = nil
    ) {
        self.dcId = dcId
        self.authKeyBase64 = authKeyBase64
        self.serverSalt = serverSalt
        self.timeOffset = timeOffset
        self.userId = userId
        self.displayName = displayName
        self.phone = phone
    }
}

public enum MtProtoError: LocalizedError, Sendable {
    case invalidPqLength
    case pqTooSmall
    case pqFactorizationFailed
    case invalidPqFactorization
    case rsaPayloadTooLarge
    case pbkdf2Failed(Int32)
    case invalidSrpParameters
    case unsafeSrpParameters
    case invalidSrpValue(String)
    case invalidPort(UInt16)
    case connectionTimedOut
    case connectionCancelled
    case connectionClosed
    case unexpectedEOF
    case unknownDC(Int)
    case disconnected
    case notConnected
    case invalidFrameLength(Int32)
    case shortUnencryptedFrame
    case handshakeFailed(String)
    case missingAuthKey
    case sessionReset
    case requestTimedOut
    case unexpectedResponse(String)
    case missing2FAParameters
    case tooManyFileRedirects
    case authExportFailed
    case cdnRedirectUnsupported
    case fileTooLarge(maxBytes: Int)

    public var errorDescription: String? {
        switch self {
        case .invalidPqLength: "Invalid pq length"
        case .pqTooSmall: "pq must be >= 4"
        case .pqFactorizationFailed: "Could not factorize pq"
        case .invalidPqFactorization: "Invalid pq factorization"
        case .rsaPayloadTooLarge: "rsaPad payload exceeds 144 bytes"
        case .pbkdf2Failed(let status): "PBKDF2 failed (\(status))"
        case .invalidSrpParameters: "Invalid SRP parameters"
        case .unsafeSrpParameters: "Unsafe SRP prime or generator"
        case .invalidSrpValue(let name): "Invalid SRP \(name) parameter"
        case .invalidPort(let port): "Invalid TCP port \(port)"
        case .connectionTimedOut: "Connection timed out"
        case .connectionCancelled: "Connection cancelled"
        case .connectionClosed: "Connection closed"
        case .unexpectedEOF: "EOF"
        case .unknownDC(let dc): "Unknown DC \(dc)"
        case .disconnected: "Disconnected from Telegram"
        case .notConnected: "Not connected"
        case .invalidFrameLength(let length): "Invalid MTProto frame length \(length)"
        case .shortUnencryptedFrame: "Short unencrypted frame"
        case .handshakeFailed(let reason): reason
        case .missingAuthKey: "Missing auth key"
        case .sessionReset: "Telegram session was reset"
        case .requestTimedOut: "Telegram request timed out"
        case .unexpectedResponse(let action): "Unexpected \(action) response"
        case .missing2FAParameters: "Missing 2FA SRP parameters"
        case .tooManyFileRedirects: "Too many FILE_MIGRATE redirects"
        case .authExportFailed: "Failed to export DC auth"
        case .cdnRedirectUnsupported: "CDN redirect not supported"
        case .fileTooLarge(let maxBytes): "Telegram file exceeds \(maxBytes) byte limit"
        }
    }
}

public struct TelegramRpcError: LocalizedError, Sendable {
    public let code: Int32
    public let rpcMessage: String

    public init(code: Int32, rpcMessage: String) {
        self.code = code
        self.rpcMessage = rpcMessage
    }

    public var errorDescription: String? { "Telegram RPC \(code): \(rpcMessage)" }
}

public struct TelegramLiveUser: Sendable, Hashable {
    public let id: Int64
    public let displayName: String
    public let phone: String?
    public let username: String?

    public init(id: Int64, displayName: String, phone: String? = nil, username: String? = nil) {
        self.id = id
        self.displayName = displayName
        self.phone = phone
        self.username = username
    }
}

/// Kind of Telegram peer. Raw values are what the stored JSON and chat keys use.
public enum TelegramPeerType: String, Codable, Sendable, Hashable {
    case user
    case chat
    case channel
}

public struct TelegramLiveChat: Sendable, Hashable, Identifiable {
    public var id: String { "\(peerType.rawValue):\(peerId)" }
    public let chatId: String
    public let name: String
    public let type: String
    public let importable: Bool
    public let peerType: TelegramPeerType
    public let peerId: Int64
    public let accessHash: Int64
    public let lastAt: Int64?
    public let preview: String
    public let unread: Int

    public init(
        chatId: String,
        name: String,
        type: String,
        importable: Bool,
        peerType: TelegramPeerType,
        peerId: Int64,
        accessHash: Int64,
        lastAt: Int64?,
        preview: String,
        unread: Int
    ) {
        self.chatId = chatId
        self.name = name
        self.type = type
        self.importable = importable
        self.peerType = peerType
        self.peerId = peerId
        self.accessHash = accessHash
        self.lastAt = lastAt
        self.preview = preview
        self.unread = unread
    }
}

// MARK: - 4. Async TCP Frame Transport over Network.framework

private final class TcpFrameSocket: @unchecked Sendable {
    private let connection: NWConnection
    private let queue = DispatchQueue(label: "dev.notesapp.telegram.tcp")

    init(host: String, port: UInt16) throws {
        guard let endpointPort = NWEndpoint.Port(rawValue: port) else {
            throw MtProtoError.invalidPort(port)
        }
        self.connection = NWConnection(
            host: NWEndpoint.Host(host),
            port: endpointPort,
            using: .tcp
        )
    }

    private final class ConnectGate: Sendable {
        private struct State {
            var done = false
            var cancelled = false
        }

        private let state = Mutex(State())

        func markCancelled() {
            state.withLock { $0.cancelled = true }
        }

        var isCancelled: Bool {
            state.withLock { $0.cancelled }
        }

        func claim() -> (claimed: Bool, wasCancelled: Bool) {
            state.withLock { s in
                if s.done { return (false, s.cancelled) }
                s.done = true
                return (true, s.cancelled)
            }
        }
    }

    private final class CancelFlag: Sendable {
        private let cancelled = Mutex(false)

        func cancel() {
            cancelled.withLock { $0 = true }
        }

        var isCancelled: Bool {
            cancelled.withLock { $0 }
        }
    }

    func connect(timeoutSeconds: Int = 20) async throws {
        try Task.checkCancellation()
        let gate = ConnectGate()
        try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { (cont: CheckedContinuation<Void, Error>) in
                // Settles the connect exactly once. A cancelled task always
                // gets CancellationError and a cancelled connection.
                @Sendable func finish(_ failure: Error?, cancelConnection: Bool = false) {
                    self.connection.stateUpdateHandler = nil
                    let (claimed, wasCancelled) = gate.claim()
                    guard claimed else { return }
                    if wasCancelled || cancelConnection {
                        self.connection.cancel()
                    }
                    if wasCancelled {
                        cont.resume(throwing: CancellationError())
                    } else if let failure {
                        cont.resume(throwing: failure)
                    } else {
                        cont.resume()
                    }
                }
                let timeoutTask = Task {
                    try? await Task.sleep(for: .seconds(timeoutSeconds))
                    guard !Task.isCancelled else { return }
                    finish(MtProtoError.connectionTimedOut, cancelConnection: true)
                }
                connection.stateUpdateHandler = { state in
                    let failure: Error?
                    switch state {
                    case .ready: failure = nil
                    case .failed(let err): failure = err
                    case .cancelled: failure = MtProtoError.connectionCancelled
                    default: return
                    }
                    timeoutTask.cancel()
                    finish(failure)
                }
                // markCancelled is sticky, so one check before start covers
                // a cancel that landed any time before this point.
                if gate.isCancelled {
                    timeoutTask.cancel()
                    finish(CancellationError(), cancelConnection: true)
                    return
                }
                connection.start(queue: queue)
            }
        } onCancel: {
            gate.markCancelled()
            connection.cancel()
        }
    }

    func send(_ data: Data) async throws {
        try Task.checkCancellation()
        let flag = CancelFlag()
        try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { (cont: CheckedContinuation<Void, Error>) in
                if flag.isCancelled {
                    cont.resume(throwing: CancellationError())
                    return
                }
                connection.send(content: data, completion: .contentProcessed { err in
                    if flag.isCancelled {
                        cont.resume(throwing: CancellationError())
                    } else if let err {
                        cont.resume(throwing: err)
                    } else {
                        cont.resume()
                    }
                })
            }
        } onCancel: {
            flag.cancel()
            connection.cancel()
        }
    }

    func readExact(_ length: Int) async throws -> Data {
        guard length > 0 else { return Data() }
        var acc = Data(capacity: length)
        while acc.count < length {
            try Task.checkCancellation()
            let need = length - acc.count
            let flag = CancelFlag()
            let chunk: Data = try await withTaskCancellationHandler {
                try await withCheckedThrowingContinuation { cont in
                    if flag.isCancelled {
                        cont.resume(throwing: CancellationError())
                        return
                    }
                    connection.receive(minimumIncompleteLength: 1, maximumLength: need) { data, _, isComplete, err in
                        if flag.isCancelled {
                            cont.resume(throwing: CancellationError())
                        } else if let err {
                            cont.resume(throwing: err)
                        } else if let data, !data.isEmpty {
                            cont.resume(returning: data)
                        } else if isComplete {
                            cont.resume(throwing: MtProtoError.connectionClosed)
                        } else {
                            cont.resume(returning: Data())
                        }
                    }
                }
            } onCancel: {
                flag.cancel()
                connection.cancel()
            }
            if chunk.isEmpty {
                throw MtProtoError.unexpectedEOF
            }
            acc.append(chunk)
        }
        return acc
    }

    func close() {
        connection.stateUpdateHandler = nil
        connection.cancel()
    }
}

// MARK: - 5. MTProto 2.0 TCP Intermediate Client Actor

public actor TelegramMtProtoClient {
    public static let productionDCs: [Int: (host: String, port: UInt16)] = [
        1: ("149.154.175.50", 443),
        2: ("149.154.167.50", 443),
        3: ("149.154.175.100", 443),
        4: ("149.154.167.91", 443),
        5: ("149.154.171.5", 443),
    ]

    /// MTProto 2.0 `bad_msg_notification` error codes.
    private enum BadMsgErrorCode {
        static let msgIdTooLow: Int32 = 16
        static let msgIdTooHigh: Int32 = 17
        static let seqNoTooLow: Int32 = 32
        static let seqNoTooHigh: Int32 = 33
        static let incorrectServerSalt: Int32 = 48

        static func isTimeSkew(_ code: Int32) -> Bool {
            code == msgIdTooLow || code == msgIdTooHigh
        }

        static func isSeqMismatch(_ code: Int32) -> Bool {
            code == seqNoTooLow || code == seqNoTooHigh
        }
    }

    /// MTProto Intermediate transport error code indicating a revoked or unknown auth key.
    private static let transportAuthKeyNotFound: Int32 = 404

    /// Internal retry signal passed from `dispatchIncoming` to `invoke` without overloading `TelegramRpcError`.
    private enum MtProtoRetry: Error {
        case badServerSalt
        case badMsg(code: Int32)
        case badSeq(code: Int32)

        var asRpcError: TelegramRpcError {
            switch self {
            case .badServerSalt:
                return TelegramRpcError(code: BadMsgErrorCode.incorrectServerSalt, rpcMessage: "BAD_SERVER_SALT")
            case .badMsg(let code):
                return TelegramRpcError(code: code, rpcMessage: "BAD_MSG")
            case .badSeq(let code):
                return TelegramRpcError(code: code, rpcMessage: "BAD_SEQ")
            }
        }
    }

    private let apiId: Int32
    private let apiHash: String
    private let deviceModel: String
    private let systemVersion: String
    private let appVersion: String
    private let schema: TlSchema

    private var dcId: Int = 2
    private var authKey: Data?
    private var authKeyId: Int64 = 0
    private var serverSalt: Int64 = 0
    private var timeOffset: Int64 = 0
    private var sessionId: Int64 = 0
    private var seqNo: Int32 = 0
    private var lastMsgId: Int64 = 0
    private var layerInitialized = false
    /// Tracks whether we already retried once after an MTProto `-404` transport error; reset on any valid encrypted frame.
    private var triedReconnectOn404 = false
    /// Permanently set by `close()` so an in-flight `performConnect` never attaches a socket to a closed client.
    private var closed = false

    private var socket: TcpFrameSocket?
    private var connectTask: Task<Void, Error>?
    private var readerTask: Task<Void, Never>?
    private var pingTask: Task<Void, Never>?
    private var ackFlushTask: Task<Void, Never>?
    private var writeChain: Task<Void, Never>?
    private var pending: [Int64: CheckedContinuation<TlValue, Error>] = [:]
    private var ackQueue: [Int64] = []
    private var seenServerMsgIds: [Int64] = []
    private var seenServerMsgSet: Set<Int64> = []
    private var mediaClients: [Int: TelegramMtProtoClient] = [:]
    /// Media clients still being set up, so concurrent downloads from one DC share a single client.
    private var mediaClientTasks: [Int: Task<TelegramMtProtoClient, Error>] = [:]

    private var onSessionChanged: (@Sendable (TelegramSessionState) async -> Void)?
    private var onUpdate: (@Sendable (TlObject) async -> Void)?
    private var onDisconnect: (@Sendable (Bool) async -> Void)?

    public init(
        apiId: Int32,
        apiHash: String,
        deviceModel: String = "Apple",
        systemVersion: String = "Apple",
        appVersion: String = "1.0",
        schema: TlSchema = .shared
    ) {
        self.apiId = apiId
        self.apiHash = apiHash
        self.deviceModel = deviceModel
        self.systemVersion = systemVersion
        self.appVersion = appVersion
        self.schema = schema
    }

    public func setCallbacks(
        onSessionChanged: (@Sendable (TelegramSessionState) async -> Void)? = nil,
        onUpdate: (@Sendable (TlObject) async -> Void)? = nil,
        onDisconnect: (@Sendable (Bool) async -> Void)? = nil
    ) {
        self.onSessionChanged = onSessionChanged
        self.onUpdate = onUpdate
        self.onDisconnect = onDisconnect
    }

    public func restoreSession(_ s: TelegramSessionState) {
        dcId = s.dcId
        if let b64 = s.authKeyBase64, let raw = Data(base64Encoded: b64), raw.count == 256 {
            authKey = raw
            authKeyId = MtProtoCrypto.authKeyId(raw)
        } else {
            authKey = nil
            authKeyId = 0
        }
        serverSalt = s.serverSalt
        timeOffset = s.timeOffset
        triedReconnectOn404 = false
    }

    public func snapshotSession(userId: Int64? = nil, displayName: String? = nil, phone: String? = nil) -> TelegramSessionState {
        TelegramSessionState(
            dcId: dcId,
            authKeyBase64: authKey?.base64EncodedString(),
            serverSalt: serverSalt,
            timeOffset: timeOffset,
            userId: userId,
            displayName: displayName,
            phone: phone
        )
    }

    public func connect(targetDc: Int? = nil) async throws {
        guard !closed else { throw MtProtoError.disconnected }
        let dc = targetDc ?? dcId
        if socket != nil && dc == dcId && authKey != nil { return }
        if let existing = connectTask {
            if dc == dcId {
                try await existing.value
                return
            }
            existing.cancel()
            connectTask = nil
        }
        let task = Task<Void, Error> {
            try await self.performConnect(dc: dc)
        }
        connectTask = task
        defer { if connectTask == task { connectTask = nil } }
        try await task.value
    }

    private func performConnect(dc: Int) async throws {
        try Task.checkCancellation()
        guard !closed else { throw MtProtoError.disconnected }
        disconnectSocket()
        if dc != dcId {
            dcId = dc
            authKey = nil
            authKeyId = 0
            serverSalt = 0
            triedReconnectOn404 = false
        }
        guard let hostPort = Self.productionDCs[dc] ?? Self.productionDCs[2] else {
            throw MtProtoError.unknownDC(dc)
        }
        let sock = try TcpFrameSocket(host: hostPort.host, port: hostPort.port)
        do {
            try await sock.connect()
            try Task.checkCancellation()
            guard !closed else { throw MtProtoError.disconnected }
            // Intermediate MTProto framing header: 0xEEEEEEEE
            try await sock.send(Data([0xEE, 0xEE, 0xEE, 0xEE]))
            try Task.checkCancellation()
            guard !closed else { throw MtProtoError.disconnected }
        } catch {
            sock.close()
            throw error
        }
        socket = sock
        sessionId = Self.randomInt64()
        seqNo = 0
        lastMsgId = 0
        seenServerMsgIds.removeAll()
        seenServerMsgSet.removeAll()
        layerInitialized = false

        if authKey == nil {
            do {
                try await createAuthKey()
                try Task.checkCancellation()
                guard !closed, socket === sock else { throw CancellationError() }
                let snap = snapshotSession()
                if let cb = onSessionChanged { await cb(snap) }
                try Task.checkCancellation()
                guard !closed, socket === sock else { throw CancellationError() }
            } catch {
                if socket === sock { disconnectSocket() } else { sock.close() }
                throw error
            }
        }
        guard !closed, socket === sock else {
            sock.close()
            throw CancellationError()
        }
        startReader()
    }

    /// Tears down the TCP transport and reader/ping tasks while preserving the persisted auth key and DC state.
    public func resetTransport() {
        connectTask?.cancel()
        connectTask = nil
        disconnectSocket()
    }

    public func close() {
        closed = true
        connectTask?.cancel()
        connectTask = nil
        onSessionChanged = nil
        onUpdate = nil
        onDisconnect = nil
        disconnectSocket()
        let pool = mediaClients
        mediaClients.removeAll()
        for mc in pool.values { Task { await mc.close() } }
        for t in mediaClientTasks.values { t.cancel() }
        mediaClientTasks.removeAll()
        authKey = nil
        authKeyId = 0
        serverSalt = 0
        layerInitialized = false
    }

    private func disconnectSocket() {
        readerTask?.cancel()
        readerTask = nil
        pingTask?.cancel()
        pingTask = nil
        ackFlushTask?.cancel()
        ackFlushTask = nil
        ackQueue.removeAll()
        socket?.close()
        socket = nil
        layerInitialized = false
        failAllPending(MtProtoError.disconnected)
    }

    private func failAllPending(_ error: Error) {
        let copy = pending
        pending.removeAll()
        for cont in copy.values { cont.resume(throwing: error) }
    }

    private static func randomInt64() -> Int64 {
        let d = MtProtoCrypto.randomBytes(8)
        return d.withUnsafeBytes { $0.loadUnaligned(as: Int64.self) }
    }

    private static func le32(_ v: Int32) -> Data {
        var le = v.littleEndian
        return Data(bytes: &le, count: 4)
    }

    private static func le64(_ v: Int64) -> Data {
        var le = v.littleEndian
        return Data(bytes: &le, count: 8)
    }

    private func nextMsgId() -> Int64 {
        // MTProto client msg_ids must be strictly increasing and divisible by 4.
        let t = Date().timeIntervalSince1970
        let wholeSec = Int64(floor(t)) + timeOffset
        let frac = UInt64(max(0, min(0.999_999_999, t - floor(t))) * Double(1 << 30)) << 2
        let raw = (UInt64(bitPattern: wholeSec) << 32) | (frac & ~UInt64(3))
        var mid = Int64(bitPattern: raw)
        if mid <= lastMsgId { mid = lastMsgId + 4 }
        lastMsgId = mid
        return mid
    }

    private func nextSeqNo(contentRelated: Bool) -> Int32 {
        let s = seqNo * 2 + (contentRelated ? 1 : 0)
        if contentRelated { seqNo += 1 }
        return s
    }

    private func writeFrameRaw(_ payload: Data) async throws {
        guard let sock = socket else {
            throw MtProtoError.notConnected
        }
        var frame = Data(capacity: 4 + payload.count)
        frame.append(Self.le32(Int32(payload.count)))
        frame.append(payload)
        try await sock.send(frame)
    }

    private func readFrameRaw(_ sock: TcpFrameSocket) async throws -> Data {
        let lenBytes = try await sock.readExact(4)
        let rawLen = lenBytes.withUnsafeBytes { Int32(littleEndian: $0.loadUnaligned(as: Int32.self)) }
        if rawLen < 0 {
            let absCode = Int64(rawLen) == Int64(Int32.min) ? Int32(400) : Int32(abs(Int64(rawLen)))
            throw TelegramRpcError(code: absCode, rpcMessage: "TRANSPORT_ERROR_\(absCode)")
        }
        guard rawLen > 0 && rawLen < 64 * 1024 * 1024 else {
            throw MtProtoError.invalidFrameLength(rawLen)
        }
        let body = try await sock.readExact(Int(rawLen))
        // MTProto Intermediate transport errors (e.g. -404 revoked key, -429 flood) arrive as 4-byte negative Int32 payloads.
        if body.count == 4 {
            let code = body.withUnsafeBytes { Int32(littleEndian: $0.loadUnaligned(as: Int32.self)) }
            let absCode = Int64(code) == Int64(Int32.min) ? Int32(400) : Int32(abs(Int64(code)))
            throw TelegramRpcError(code: absCode, rpcMessage: "TRANSPORT_ERROR_\(absCode)")
        }
        return body
    }

    private func sendUnencrypted(_ obj: TlObject) async throws -> TlObject {
        guard let sock = socket else {
            throw MtProtoError.notConnected
        }
        let body = try schema.encode(obj)
        var payload = Data(capacity: 20 + body.count)
        payload.append(Self.le64(0))
        payload.append(Self.le64(nextMsgId()))
        payload.append(Self.le32(Int32(body.count)))
        payload.append(body)
        try await writeFrameRaw(payload)
        let resp = try await readFrameRaw(sock)
        guard resp.count >= 20 else {
            throw MtProtoError.shortUnencryptedFrame
        }
        var offset = 20
        let decoded = try schema.readObject(from: resp, offset: &offset, expectedCtorId: nil)
        guard case .object(let tl) = decoded else {
            throw MtProtoError.handshakeFailed("Expected TL object in handshake")
        }
        return tl
    }

    private func createAuthKey() async throws {
        let nonce = MtProtoCrypto.randomBytes(16)
        let resPq = try await sendUnencrypted(TlObject("mt_req_pq_multi", ["nonce": .bytes(nonce)]))
        guard resPq.bytes("nonce") == nonce,
              let serverNonce = resPq.bytes("server_nonce"), serverNonce.count == 16,
              let pq = resPq.bytes("pq") else {
            throw MtProtoError.handshakeFailed("Malformed resPQ")
        }
        let fps = resPq.list("server_public_key_fingerprints").compactMap(\.longValue)
        guard let rsaKey = MtProtoCrypto.productionRsaKeys.first(where: { k in fps.contains(k.fingerprint) }) else {
            throw MtProtoError.handshakeFailed("No matching Telegram RSA public key")
        }

        let (p, q) = try MtProtoCrypto.factorizePq(pq)
        let newNonce = MtProtoCrypto.randomBytes(32)
        let innerData = try schema.encode(TlObject("mt_p_q_inner_data_dc", [
            "pq": .bytes(pq), "p": .bytes(p), "q": .bytes(q),
            "nonce": .bytes(nonce), "server_nonce": .bytes(serverNonce),
            "new_nonce": .bytes(newNonce), "dc": .int(Int32(dcId)),
        ]))
        let encData = try MtProtoCrypto.rsaPad(data: innerData, key: rsaKey)
        let dhParams = try await sendUnencrypted(TlObject("mt_req_DH_params", [
            "nonce": .bytes(nonce), "server_nonce": .bytes(serverNonce),
            "p": .bytes(p), "q": .bytes(q),
            "public_key_fingerprint": .long(rsaKey.fingerprint),
            "encrypted_data": .bytes(encData),
        ]))
        guard dhParams.name == "mt_server_DH_params_ok",
              dhParams.bytes("nonce") == nonce,
              dhParams.bytes("server_nonce") == serverNonce,
              let encAns = dhParams.bytes("encrypted_answer") else {
            throw MtProtoError.handshakeFailed("DH handshake failed: \(dhParams.name)")
        }
        let (tmpKey, tmpIv) = MtProtoCrypto.dhKeyIv(serverNonce: serverNonce, newNonce: newNonce)
        let answerWithHash = try AesIge.decrypt(encAns, key: tmpKey, iv: tmpIv)
        guard answerWithHash.count > 20 else {
            throw MtProtoError.handshakeFailed("Truncated server_DH_inner_data")
        }
        var off = 20
        guard case .object(let innerDh) = try schema.readObject(from: answerWithHash, offset: &off, expectedCtorId: nil),
              innerDh.name == "mt_server_DH_inner_data",
              innerDh.bytes("nonce") == nonce,
              innerDh.bytes("server_nonce") == serverNonce,
              answerWithHash.count - off < 16,
              MtProtoCrypto.constantTimeEquals(MtProtoCrypto.sha1(answerWithHash.subdata(in: 20..<off)), answerWithHash.subdata(in: 0..<20)),
              let gVal = innerDh.int("g"),
              let dhPrimeBytes = innerDh.bytes("dh_prime"),
              let gABytes = innerDh.bytes("g_a"),
              let serverTime = innerDh.int("server_time") else {
            throw MtProtoError.handshakeFailed("Invalid server_DH_inner_data")
        }
        let dhPrime = BigNat(bigEndianData: dhPrimeBytes)
        let gA = BigNat(bigEndianData: gABytes)
        guard MtProtoCrypto.validateDhParameters(p: dhPrime, g: gVal),
              MtProtoCrypto.validateDhValue(gA, p: dhPrime) else {
            throw MtProtoError.handshakeFailed("Unsafe DH parameters")
        }
        timeOffset = Int64(serverTime) - Int64(Date().timeIntervalSince1970)

        let g = BigNat(UInt64(gVal))
        var retryId: Int64 = 0
        for _ in 0..<3 {
            let b = BigNat(bigEndianData: MtProtoCrypto.randomBytes(256))
            let gB = g.modPow(exponent: b, modulus: dhPrime)
            guard MtProtoCrypto.validateDhValue(gB, p: dhPrime) else { continue }
            let keyBytes = gA.modPow(exponent: b, modulus: dhPrime).toBigEndianData(fixedLength: 256)

            let clientDh = try schema.encode(TlObject("mt_client_DH_inner_data", [
                "nonce": .bytes(nonce), "server_nonce": .bytes(serverNonce),
                "retry_id": .long(retryId), "g_b": .bytes(gB.toBigEndianData(fixedLength: 256)),
            ]))
            let clientHash = MtProtoCrypto.sha1(clientDh)
            let unpaddedLen = clientHash.count + clientDh.count
            let padLen = (16 - (unpaddedLen % 16)) % 16
            var clientPadded = Data(capacity: unpaddedLen + padLen)
            clientPadded.append(clientHash)
            clientPadded.append(clientDh)
            if padLen > 0 { clientPadded.append(MtProtoCrypto.randomBytes(padLen)) }
            let clientEnc = try AesIge.encrypt(clientPadded, key: tmpKey, iv: tmpIv)

            let genAns = try await sendUnencrypted(TlObject("mt_set_client_DH_params", [
                "nonce": .bytes(nonce), "server_nonce": .bytes(serverNonce), "encrypted_data": .bytes(clientEnc),
            ]))
            guard genAns.bytes("nonce") == nonce, genAns.bytes("server_nonce") == serverNonce else {
                throw MtProtoError.handshakeFailed("DH gen nonce mismatch")
            }
            let authAuxHash = MtProtoCrypto.sha1(keyBytes).prefix(8)
            if genAns.name == "mt_dh_gen_ok" {
                let expectedHash1 = MtProtoCrypto.sha1(newNonce, Data([1]), Data(authAuxHash)).subdata(in: 4..<20)
                guard let gotHash1 = genAns.bytes("new_nonce_hash1"),
                      MtProtoCrypto.constantTimeEquals(gotHash1, expectedHash1) else {
                    throw MtProtoError.handshakeFailed("DH new_nonce_hash1 mismatch")
                }
                authKey = keyBytes
                authKeyId = MtProtoCrypto.authKeyId(keyBytes)
                let n0 = newNonce.withUnsafeBytes { Int64(littleEndian: $0.loadUnaligned(as: Int64.self)) }
                let s0 = serverNonce.withUnsafeBytes { Int64(littleEndian: $0.loadUnaligned(as: Int64.self)) }
                serverSalt = n0 ^ s0
                return
            } else if genAns.name == "mt_dh_gen_retry" {
                let expectedHash2 = MtProtoCrypto.sha1(newNonce, Data([2]), Data(authAuxHash)).subdata(in: 4..<20)
                guard let gotHash2 = genAns.bytes("new_nonce_hash2"),
                      MtProtoCrypto.constantTimeEquals(gotHash2, expectedHash2) else {
                    throw MtProtoError.handshakeFailed("DH new_nonce_hash2 mismatch")
                }
                retryId = authAuxHash.withUnsafeBytes { Int64(littleEndian: $0.loadUnaligned(as: Int64.self)) }
                continue
            } else {
                throw MtProtoError.handshakeFailed("DH gen failed: \(genAns.name)")
            }
        }
        throw MtProtoError.handshakeFailed("DH handshake exceeded retries")
    }

    private func startReader() {
        readerTask?.cancel()
        pingTask?.cancel()
        guard let sock = socket else { return }
        readerTask = Task { [weak self] in
            while !Task.isCancelled {
                guard let self else { break }
                do {
                    let frame = try await self.readFrameRaw(sock)
                    await self.handleEncryptedFrame(frame)
                } catch is CancellationError {
                    return
                } catch let rpc as TelegramRpcError where rpc.code == Self.transportAuthKeyNotFound {
                    await self.handleTransport404(error: rpc, socket: sock)
                    return
                } catch {
                    if !Task.isCancelled {
                        await self.handleReaderExit(error: error, authInvalidated: false, socket: sock)
                    }
                    return
                }
            }
        }
        pingTask = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(45))
                guard !Task.isCancelled, let self else { break }
                let pid = Self.randomInt64()
                _ = try? await self.sendEncrypted(
                    TlObject("mt_ping_delay_disconnect", ["ping_id": .long(pid), "disconnect_delay": .int(75)]),
                    contentRelated: false
                )
            }
        }
    }

    /// Tolerates one transient MTProto `-404` by dropping the socket without wiping the auth key so the next
    /// reconnect opens a fresh session; only a second consecutive `-404` (with no valid frame in between) invalidates auth.
    private func handleTransport404(error: TelegramRpcError, socket sock: TcpFrameSocket) async {
        guard self.socket === sock else { return }
        if !triedReconnectOn404 {
            triedReconnectOn404 = true
            await handleReaderExit(error: error, authInvalidated: false, socket: sock)
            return
        }
        await handleReaderExit(error: error, authInvalidated: true, socket: sock)
    }

    private func handleReaderExit(error: Error?, authInvalidated: Bool, socket sock: TcpFrameSocket) async {
        guard self.socket === sock else { return }
        if authInvalidated {
            authKey = nil
            authKeyId = 0
            serverSalt = 0
        }
        disconnectSocket()
        if let cb = onDisconnect, error != nil || authInvalidated {
            await cb(authInvalidated)
        }
    }

    private func prepareEncryptedFrame(_ obj: TlObject, contentRelated: Bool) throws -> (msgId: Int64, frame: Data) {
        guard let key = authKey else {
            throw MtProtoError.missingAuthKey
        }
        let body = try schema.encode(obj)
        let msgId = nextMsgId()
        let seq = nextSeqNo(contentRelated: contentRelated)
        let unpaddedLen = 32 + body.count
        // MTProto 2.0 requires 12...1024 bytes of random padding aligned to 16-byte AES blocks.
        var padLen = (16 - (unpaddedLen % 16)) % 16
        if padLen < 12 { padLen += 16 }
        var plain = Data(capacity: unpaddedLen + padLen)
        plain.append(Self.le64(serverSalt))
        plain.append(Self.le64(sessionId))
        plain.append(Self.le64(msgId))
        plain.append(Self.le32(seq))
        plain.append(Self.le32(Int32(body.count)))
        plain.append(body)
        plain.append(MtProtoCrypto.randomBytes(padLen))

        let msgKey = MtProtoCrypto.mtp2MsgKey(authKey: key, paddedPlain: plain, fromClient: true)
        let (aesKey, aesIv) = MtProtoCrypto.mtp2KeyIv(authKey: key, msgKey: msgKey, fromClient: true)
        let enc = try AesIge.encrypt(plain, key: aesKey, iv: aesIv)
        var frame = Data(capacity: 24 + enc.count)
        frame.append(Self.le64(authKeyId))
        frame.append(msgKey)
        frame.append(enc)
        return (msgId, frame)
    }

    @discardableResult
    private func sendEncrypted(_ obj: TlObject, contentRelated: Bool) async throws -> Int64 {
        let prepared = try prepareEncryptedFrame(obj, contentRelated: contentRelated)
        try await sendFrameSerialized(prepared.frame)
        return prepared.msgId
    }

    private func sendFrameSerialized(_ frame: Data) async throws {
        let prev = writeChain
        let next = Task<Error?, Never> {
            await prev?.value
            do {
                try await self.writeFrameRaw(frame)
                return nil
            } catch {
                return error
            }
        }
        writeChain = Task<Void, Never> { _ = await next.value }
        if let err = await next.value { throw err }
    }

    private func handleEncryptedFrame(_ frame: Data) async {
        guard let key = authKey, frame.count >= 40, (frame.count - 24) % 16 == 0 else { return }
        let frameAuthKeyId = frame.withUnsafeBytes { Int64(littleEndian: $0.loadUnaligned(fromByteOffset: 0, as: Int64.self)) }
        guard frameAuthKeyId == authKeyId else { return }
        let fBase = frame.startIndex
        let msgKey = frame[(fBase + 8)..<(fBase + 24)]
        let enc = frame[(fBase + 24)..<frame.endIndex]
        let (aesKey, aesIv) = MtProtoCrypto.mtp2KeyIv(authKey: key, msgKey: msgKey, fromClient: false)
        guard let plain = try? AesIge.decrypt(enc, key: aesKey, iv: aesIv), plain.count >= 44 else { return }
        let expectedMsgKey = MtProtoCrypto.mtp2MsgKey(authKey: key, paddedPlain: plain, fromClient: false)
        guard MtProtoCrypto.constantTimeEquals(msgKey, expectedMsgKey) else { return }
        let frameSessionId = plain.withUnsafeBytes { Int64(littleEndian: $0.loadUnaligned(fromByteOffset: 8, as: Int64.self)) }
        guard frameSessionId == sessionId else { return }
        triedReconnectOn404 = false
        let msgId = plain.withUnsafeBytes { Int64(littleEndian: $0.loadUnaligned(fromByteOffset: 16, as: Int64.self)) }
        let seq = plain.withUnsafeBytes { Int32(littleEndian: $0.loadUnaligned(fromByteOffset: 24, as: Int32.self)) }
        let len = plain.withUnsafeBytes { Int32(littleEndian: $0.loadUnaligned(fromByteOffset: 28, as: Int32.self)) }
        let padLen = plain.count - (32 + Int(len))
        guard len > 0, (len % 4) == 0, padLen >= 12, padLen <= 1024 else { return }
        // Server msg_id must have low 2 bits == 1 (RPC response/push) or 3 (content-unrelated response).
        guard (msgId & 3) == 1 || (msgId & 3) == 3 else { return }
        guard seenServerMsgSet.insert(msgId).inserted else { return }
        seenServerMsgIds.append(msgId)
        if seenServerMsgIds.count > 512 {
            let old = seenServerMsgIds.removeFirst()
            seenServerMsgSet.remove(old)
        }

        if (seq & 1) != 0 { ackQueue.append(msgId) }
        var off = 32
        let pBase = plain.startIndex
        let bodySlice = plain[pBase..<(pBase + 32 + Int(len))]
        if let decoded = try? schema.readObject(from: bodySlice, offset: &off, expectedCtorId: nil) {
            await dispatchIncoming(decoded, frameMsgId: msgId)
        }
        if ackQueue.count >= 8 {
            await flushAcks()
        } else if !ackQueue.isEmpty && ackFlushTask == nil {
            ackFlushTask = Task { [weak self] in
                try? await Task.sleep(for: .seconds(2))
                guard !Task.isCancelled, let self else { return }
                await self.flushAcks()
            }
        }
    }

    private func flushAcks() async {
        ackFlushTask?.cancel()
        ackFlushTask = nil
        guard !ackQueue.isEmpty else { return }
        let toAck = ackQueue.map { TlValue.long($0) }
        ackQueue.removeAll()
        _ = try? await sendEncrypted(TlObject("mt_msgs_ack", ["msg_ids": .vector(toAck)]), contentRelated: false)
    }

    private func dispatchIncoming(_ val: TlValue, frameMsgId: Int64) async {
        guard case .object(let tl) = val else { return }
        switch tl.name {
        case "mt_msg_container":
            for m in tl.objects("messages") {
                let seq = m.int("seqno") ?? 0
                let mid = m.long("msg_id") ?? 0
                if (seq & 1) != 0 && mid != 0 { ackQueue.append(mid) }
                if let body = m.fields["body"] { await dispatchIncoming(body, frameMsgId: mid != 0 ? mid : frameMsgId) }
            }
        case "mt_rpc_result":
            guard let reqId = tl.long("req_msg_id"), let cont = pending.removeValue(forKey: reqId) else { return }
            let res = tl.fields["result"] ?? .null
            if case .object(let errObj) = res, errObj.name == "mt_rpc_error" {
                cont.resume(throwing: TelegramRpcError(code: errObj.int("error_code") ?? 0, rpcMessage: errObj.str("error_message") ?? "RPC_ERROR"))
            } else {
                cont.resume(returning: res)
            }
        case "mt_bad_server_salt":
            if let s = tl.long("new_server_salt") { serverSalt = s }
            let snap = snapshotSession()
            if let cb = onSessionChanged { await cb(snap) }
            if let badId = tl.long("bad_msg_id"), let cont = pending.removeValue(forKey: badId) {
                cont.resume(throwing: MtProtoRetry.badServerSalt)
            }
        case "mt_bad_msg_notification":
            let code = tl.int("error_code") ?? 0
            if BadMsgErrorCode.isTimeSkew(code) {
                let serverSec = frameMsgId >> 32
                timeOffset = serverSec - Int64(Date().timeIntervalSince1970)
                lastMsgId = 0
                let snap = snapshotSession()
                if let cb = onSessionChanged { await cb(snap) }
            }
            if let badId = tl.long("bad_msg_id"), let cont = pending.removeValue(forKey: badId) {
                let retry: MtProtoRetry = BadMsgErrorCode.isSeqMismatch(code) ? .badSeq(code: code) : .badMsg(code: code)
                cont.resume(throwing: retry)
            }
        case "mt_new_session_created":
            if let s = tl.long("server_salt") { serverSalt = s }
            let snap = snapshotSession()
            if let cb = onSessionChanged { await cb(snap) }
        case "mt_pong", "mt_msgs_ack":
            break
        default:
            if tl.name.hasPrefix("update") || tl.name.hasPrefix("updates") {
                if let cb = onUpdate { await cb(tl) }
            }
        }
    }

    public func invoke(_ method: TlObject, allowDcMigrate: Bool = true) async throws -> TlValue {
        if socket == nil || authKey == nil { try await connect() }
        var attempts = 0
        while true {
            attempts += 1
            let wrapped: TlObject
            if !layerInitialized {
                wrapped = TlObject("invokeWithLayer", [
                    "layer": .int(Int32(schema.layer)),
                    "query": .object(TlObject("initConnection", [
                        "api_id": .int(apiId),
                        "device_model": .string(deviceModel),
                        "system_version": .string(systemVersion),
                        "app_version": .string(appVersion),
                        "system_lang_code": .string("en"),
                        "lang_pack": .string(""),
                        "lang_code": .string("en"),
                        "query": .object(method),
                    ])),
                ])
            } else {
                wrapped = method
            }

            do {
                let res = try await sendRpcOnce(wrapped)
                layerInitialized = true
                return res
            } catch let retry as MtProtoRetry {
                guard attempts < 5 else { throw retry.asRpcError }
                switch retry {
                case .badSeq:
                    startFreshSession()
                case .badMsg(let code) where BadMsgErrorCode.isTimeSkew(code) && (code == BadMsgErrorCode.msgIdTooHigh || !layerInitialized):
                    startFreshSession()
                case .badServerSalt where !layerInitialized:
                    // A cold-start BAD_SERVER_SALT consumed seq=1 without initializing the layer; reset session
                    // state so the retry does not send seq=3 and deadlock on BAD_MSG_33.
                    startFreshSession()
                default:
                    break
                }
                continue
            } catch MtProtoError.sessionReset {
                if attempts < 5 { continue }
                throw MtProtoError.sessionReset
            } catch let rpc as TelegramRpcError {
                if allowDcMigrate, let dc = Self.parseMigrateDc(rpc.rpcMessage), attempts < 4 {
                    try await connect(targetDc: dc)
                    continue
                }
                if rpc.rpcMessage.hasPrefix("FLOOD_WAIT_"),
                   let secs = Int(rpc.rpcMessage.dropFirst("FLOOD_WAIT_".count)),
                   secs <= 15, attempts < 3 {
                    try await Task.sleep(for: .seconds(secs + 1))
                    continue
                }
                throw rpc
            }
        }
    }

    /// Resets session id and seq_no after a bad_seq error, failing pending calls since old-session replies are dropped.
    private func startFreshSession() {
        sessionId = Self.randomInt64()
        seqNo = 0
        lastMsgId = 0
        ackFlushTask?.cancel()
        ackFlushTask = nil
        ackQueue.removeAll()
        seenServerMsgIds.removeAll()
        seenServerMsgSet.removeAll()
        layerInitialized = false
        failAllPending(MtProtoError.sessionReset)
    }

    private func cancelPendingRpc(_ msgId: Int64, error: Error) {
        if let cont = pending.removeValue(forKey: msgId) {
            cont.resume(throwing: error)
        }
    }

    private func sendRpcOnce(_ obj: TlObject, timeoutSeconds: Int = 30) async throws -> TlValue {
        let prepared = try prepareEncryptedFrame(obj, contentRelated: true)
        let msgId = prepared.msgId
        let timeoutTask = Task { [weak self] in
            try? await Task.sleep(for: .seconds(timeoutSeconds))
            guard !Task.isCancelled, let self else { return }
            await self.cancelPendingRpc(msgId, error: MtProtoError.requestTimedOut)
        }
        defer { timeoutTask.cancel() }
        return try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { cont in
                self.pending[msgId] = cont
                Task {
                    do {
                        try await self.sendFrameSerialized(prepared.frame)
                    } catch {
                        self.cancelPendingRpc(msgId, error: error)
                    }
                }
            }
        } onCancel: {
            Task { await self.cancelPendingRpc(msgId, error: CancellationError()) }
        }
    }

    private static func parseMigrateDc(_ message: String) -> Int? {
        for prefix in ["PHONE_MIGRATE_", "USER_MIGRATE_", "NETWORK_MIGRATE_"] {
            if message.hasPrefix(prefix), let dc = Int(message.dropFirst(prefix.count)) { return dc }
        }
        return nil
    }

    // MARK: - High-Level Telegram API Calls

    public func getSelf() async throws -> TelegramLiveUser? {
        let res = try await invoke(TlObject("users.getUsers", [
            "id": .vector([.object(TlObject("inputUserSelf"))]),
        ]))
        guard let u = res.vectorValue?.first?.objectValue, u.name == "user", let uid = u.long("id") else { return nil }
        let parts = [u.str("first_name"), u.str("last_name")].compactMap { $0 }.filter { !$0.isEmpty }
        let name = parts.isEmpty ? "Telegram User" : parts.joined(separator: " ")
        return TelegramLiveUser(id: uid, displayName: name, phone: u.str("phone"), username: u.str("username"))
    }

    public func exportLoginToken() async throws -> TlObject {
        let res = try await invoke(TlObject("auth.exportLoginToken", [
            "api_id": .int(apiId),
            "api_hash": .string(apiHash),
            "except_ids": .vector([]),
        ]))
        guard case .object(let obj) = res else {
            throw MtProtoError.unexpectedResponse("login token")
        }
        return obj
    }

    public func importLoginToken(dc: Int, token: Data) async throws -> TlObject {
        try await connect(targetDc: dc)
        let res = try await invoke(TlObject("auth.importLoginToken", ["token": .bytes(token)]), allowDcMigrate: false)
        guard case .object(let obj) = res else {
            throw MtProtoError.unexpectedResponse("importLoginToken")
        }
        return obj
    }

    public func sendCode(phone: String) async throws -> TlObject {
        let res = try await invoke(TlObject("auth.sendCode", [
            "phone_number": .string(phone),
            "api_id": .int(apiId),
            "api_hash": .string(apiHash),
            "settings": .object(TlObject("codeSettings")),
        ]))
        guard case .object(let obj) = res else {
            throw MtProtoError.unexpectedResponse("sendCode")
        }
        return obj
    }

    public func signIn(phone: String, phoneCodeHash: String, code: String) async throws -> TlObject {
        let res = try await invoke(TlObject("auth.signIn", [
            "phone_number": .string(phone),
            "phone_code_hash": .string(phoneCodeHash),
            "phone_code": .string(code),
        ]))
        guard case .object(let obj) = res else {
            throw MtProtoError.unexpectedResponse("signIn")
        }
        return obj
    }

    public func checkPassword(_ password: String) async throws -> TlObject {
        guard case .object(let info) = try await invoke(TlObject("account.getPassword")),
              let algo = info.obj("current_algo"),
              algo.name == "passwordKdfAlgoSHA256SHA256PBKDF2HMACSHA512iter100000SHA256ModPow",
              let srpId = info.long("srp_id"),
              let srpB = info.bytes("srp_B"),
              let pBytes = algo.bytes("p"),
              let salt1 = algo.bytes("salt1"),
              let salt2 = algo.bytes("salt2") else {
            throw MtProtoError.missing2FAParameters
        }
        let srp = try MtProtoCrypto.computeSrp(
            password: password,
            srpId: srpId,
            srpB: srpB,
            g: algo.int("g") ?? 2,
            p: pBytes,
            salt1: salt1,
            salt2: salt2
        )
        guard case .object(let auth) = try await invoke(TlObject("auth.checkPassword", ["password": .object(srp)])) else {
            throw MtProtoError.unexpectedResponse("checkPassword")
        }
        return auth
    }

    public func logOut() async {
        _ = try? await invoke(TlObject("auth.logOut"))
        close()
    }

    public static func inputPeer(peerType: TelegramPeerType, peerId: Int64, accessHash: Int64) -> TlObject {
        switch peerType {
        case .user: return TlObject("inputPeerUser", ["user_id": .long(peerId), "access_hash": .long(accessHash)])
        case .chat: return TlObject("inputPeerChat", ["chat_id": .long(peerId)])
        case .channel: return TlObject("inputPeerChannel", ["channel_id": .long(peerId), "access_hash": .long(accessHash)])
        }
    }

    private struct DialogCursor {
        var date: Int32 = 0
        var messageId: Int32 = 0
        var peer = TlObject("inputPeerEmpty")
    }

    private struct DialogPageIndex {
        let msgsByKey: [String: TlObject]
        let usersById: [Int64: TlObject]
        let chatsById: [Int64: TlObject]

        init(response res: TlObject) {
            var msgs: [String: TlObject] = [:]
            for m in res.objects("messages") {
                if let id = m.int("id") {
                    msgs["\(TelegramMtProtoClient.dialogPeerKey(m.obj("peer_id"))):\(id)"] = m
                }
            }
            var users: [Int64: TlObject] = [:]
            for u in res.objects("users") {
                if let id = u.long("id") { users[id] = u }
            }
            var chats: [Int64: TlObject] = [:]
            for c in res.objects("chats") {
                if let id = c.long("id") { chats[id] = c }
            }
            self.msgsByKey = msgs
            self.usersById = users
            self.chatsById = chats
        }
    }

    private struct ResolvedDialogPeer {
        let peerType: TelegramPeerType
        let peerId: Int64
        let accessHash: Int64
        let name: String
        let exportType: String
    }

    private struct ParsedDialog {
        let seenKey: String
        let chat: TelegramLiveChat
        let lastDate: Int32?
        let topMessageId: Int32
        let inputPeer: TlObject
    }

    private static func dialogPeerKey(_ peer: TlObject?) -> String {
        switch peer?.name {
        case "peerUser": return "user:\(peer?.long("user_id") ?? 0)"
        case "peerChat": return "chat:\(peer?.long("chat_id") ?? 0)"
        case "peerChannel": return "channel:\(peer?.long("channel_id") ?? 0)"
        default: return ""
        }
    }

    private static func resolveDialogPeer(
        _ peer: TlObject,
        index: DialogPageIndex,
        selfId: Int64
    ) -> ResolvedDialogPeer? {
        switch peer.name {
        case "peerUser":
            guard let uid = peer.long("user_id") else { return nil }
            let u = index.usersById[uid]
            let parts = [u?.str("first_name"), u?.str("last_name")].compactMap { $0 }.filter { !$0.isEmpty }
            let name = uid == selfId ? "Saved Messages" : (parts.isEmpty ? "User \(uid)" : parts.joined(separator: " "))
            let exportType = TelegramLiveMapper.exportChatType(
                peerType: .user, peerId: uid, selfId: selfId, isBot: u?.bool("bot") == true
            )
            return ResolvedDialogPeer(
                peerType: .user, peerId: uid, accessHash: u?.long("access_hash") ?? 0,
                name: name, exportType: exportType
            )
        case "peerChat":
            guard let cid = peer.long("chat_id") else { return nil }
            let c = index.chatsById[cid]
            return ResolvedDialogPeer(
                peerType: .chat, peerId: cid, accessHash: 0,
                name: c?.str("title") ?? "Group \(cid)", exportType: "private_group"
            )
        case "peerChannel":
            guard let cid = peer.long("channel_id") else { return nil }
            let c = index.chatsById[cid]
            let exportType = TelegramLiveMapper.exportChatType(
                peerType: .channel,
                peerId: cid,
                selfId: selfId,
                isMegagroup: c?.bool("megagroup") == true,
                isBroadcast: c?.bool("broadcast") == true,
                hasUsername: !(c?.str("username") ?? "").isEmpty
            )
            return ResolvedDialogPeer(
                peerType: .channel, peerId: cid, accessHash: c?.long("access_hash") ?? 0,
                name: c?.str("title") ?? "Channel \(cid)", exportType: exportType
            )
        default:
            return nil
        }
    }

    private static func parseDialog(
        _ dialog: TlObject,
        index: DialogPageIndex,
        selfId: Int64
    ) -> ParsedDialog? {
        guard let peer = dialog.obj("peer"),
              let resolved = resolveDialogPeer(peer, index: index, selfId: selfId) else {
            return nil
        }
        let topId = dialog.int("top_message") ?? 0
        let last = index.msgsByKey["\(dialogPeerKey(peer)):\(topId)"]
        let lastDate = last?.int("date")
        let chat = TelegramLiveChat(
            chatId: String(resolved.peerId),
            name: resolved.name,
            type: resolved.exportType,
            importable: TelegramImport.canBringIn(type: resolved.exportType),
            peerType: resolved.peerType,
            peerId: resolved.peerId,
            accessHash: resolved.accessHash,
            lastAt: lastDate.map { Int64($0) * 1000 },
            preview: last?.str("message") ?? "",
            unread: Int(dialog.int("unread_count") ?? 0)
        )
        return ParsedDialog(
            seenKey: "\(resolved.peerType.rawValue):\(resolved.peerId)",
            chat: chat,
            lastDate: lastDate,
            topMessageId: topId,
            inputPeer: inputPeer(peerType: resolved.peerType, peerId: resolved.peerId, accessHash: resolved.accessHash)
        )
    }

    public func getDialogs(selfId: Int64, limit: Int32 = 100) async throws -> [TelegramLiveChat] {
        var out: [TelegramLiveChat] = []
        var cursor = DialogCursor()
        var seen = Set<String>()

        for _ in 0..<5 {
            guard case .object(let res) = try await invoke(TlObject("messages.getDialogs", [
                "offset_date": .int(cursor.date),
                "offset_id": .int(cursor.messageId),
                "offset_peer": .object(cursor.peer),
                "limit": .int(limit),
                "hash": .long(0),
            ])) else { break }

            let dialogs = res.objects("dialogs")
            if dialogs.isEmpty { break }
            let index = DialogPageIndex(response: res)
            var nextCursor = cursor

            for dialog in dialogs where dialog.name == "dialog" {
                guard let parsed = Self.parseDialog(dialog, index: index, selfId: selfId) else { continue }
                if seen.insert(parsed.seenKey).inserted {
                    out.append(parsed.chat)
                }
                if let date = parsed.lastDate { nextCursor.date = date }
                nextCursor.messageId = parsed.topMessageId
                nextCursor.peer = parsed.inputPeer
            }
            if dialogs.count < Int(limit) { break }
            cursor = nextCursor
        }
        return out
    }

    /// Snapshot of read watermark, online status, and profile photo metadata for one Telegram dialog.
    /// A dialog participant's display name, profile photo reference, and access hash.
    public typealias DialogUserMeta = (name: String, photoId: Int64?, photoDcId: Int?, accessHash: Int64)

    public struct DialogPresenceInfo: Sendable {
        public var peerType: TelegramPeerType
        public var peerId: Int64
        public var accessHash: Int64
        public var readOutboxMaxId: Int64
        public var status: TelegramOnlineStatus?
        public var lastOnlineAt: Int64?
        public var nextOfflineAt: Int64?
        public var photoId: Int64?
        public var photoDcId: Int?
    }

    /// Parses a TL `UserStatus` object (or bot flag) into `(status, lastOnlineAt, nextOfflineAt)`.
    public static func parseUserStatus(
        _ statusObj: TlObject?,
        isBot: Bool = false
    ) -> (status: TelegramOnlineStatus, lastOnlineAt: Int64?, nextOfflineAt: Int64?)? {
        if isBot { return (.bot, nil, nil) }
        guard let statusObj else { return nil }
        switch statusObj.name {
        case "userStatusOnline":
            let exp = statusObj.int("expires").map { Int64($0) * 1000 }
            return (.online, nil, exp)
        case "userStatusOffline":
            let was = statusObj.int("was_online").map { Int64($0) * 1000 }
            return (.offline, was, nil)
        case "userStatusRecently":
            return (.recently, nil, nil)
        case "userStatusLastWeek":
            return (.withinWeek, nil, nil)
        case "userStatusLastMonth":
            return (.withinMonth, nil, nil)
        case "userStatusEmpty":
            return (.longTimeAgo, nil, nil)
        default:
            return nil
        }
    }

    /// Maps a TL `SendMessageAction` to our typing action (`nil` for cancel / unrecognized).
    public static func parseTypingAction(_ actionObj: TlObject?) -> TelegramTypingAction? {
        guard let name = actionObj?.name else { return nil }
        switch name {
        case "sendMessageCancelAction": return nil
        case "sendMessageRecordAudioAction", "sendMessageRecordRoundAction": return .recording
        case "sendMessageUploadPhotoAction", "sendMessageUploadVideoAction", "sendMessageUploadDocumentAction", "sendMessageUploadAudioAction", "sendMessageUploadRoundAction":
            return .uploading
        case "sendMessageTypingAction": return .typing
        default: return nil
        }
    }

    /// Fetches read watermarks, user online status, and profile photo IDs for recent dialogs in one lightweight RPC.
    public func getDialogsPresence(limit: Int32 = 100) async throws -> (dialogs: [DialogPresenceInfo], usersById: [Int64: DialogUserMeta]) {
        guard case .object(let res) = try await invoke(TlObject("messages.getDialogs", [
            "offset_date": .int(0),
            "offset_id": .int(0),
            "offset_peer": .object(TlObject("inputPeerEmpty")),
            "limit": .int(limit),
            "hash": .long(0),
        ])) else { return ([], [:]) }

        let index = DialogPageIndex(response: res)
        var usersMeta: [Int64: DialogUserMeta] = [:]
        for (uid, u) in index.usersById {
            let first = u.str("first_name") ?? ""
            let last = u.str("last_name") ?? ""
            let name = [first, last].filter { !$0.isEmpty }.joined(separator: " ")
            let photo = u.obj("photo")
            let photoId = photo?.name == "userProfilePhoto" ? photo?.long("photo_id") : nil
            let dc = photo?.name == "userProfilePhoto" ? photo?.int("dc_id").map(Int.init) : nil
            usersMeta[uid] = (name: name.isEmpty ? "User \(uid)" : name, photoId: photoId, photoDcId: dc, accessHash: u.long("access_hash") ?? 0)
        }

        var out: [DialogPresenceInfo] = []
        for dialog in res.objects("dialogs") where dialog.name == "dialog" {
            guard let peer = dialog.obj("peer") else { continue }
            let readOutbox = Int64(dialog.int("read_outbox_max_id") ?? 0)
            switch peer.name {
            case "peerUser":
                guard let uid = peer.long("user_id") else { continue }
                let u = index.usersById[uid]
                let isBot = u?.bool("bot") == true
                let st = Self.parseUserStatus(u?.obj("status"), isBot: isBot)
                let photo = u?.obj("photo")
                let photoId = photo?.name == "userProfilePhoto" ? photo?.long("photo_id") : nil
                let photoDc = photo?.name == "userProfilePhoto" ? photo?.int("dc_id").map(Int.init) : nil
                out.append(DialogPresenceInfo(
                    peerType: .user, peerId: uid, accessHash: u?.long("access_hash") ?? 0,
                    readOutboxMaxId: readOutbox, status: st?.status, lastOnlineAt: st?.lastOnlineAt,
                    nextOfflineAt: st?.nextOfflineAt, photoId: photoId, photoDcId: photoDc
                ))
            case "peerChat":
                guard let cid = peer.long("chat_id") else { continue }
                let c = index.chatsById[cid]
                let photo = c?.obj("photo")
                let photoId = photo?.name == "chatPhoto" ? photo?.long("photo_id") : nil
                let photoDc = photo?.name == "chatPhoto" ? photo?.int("dc_id").map(Int.init) : nil
                out.append(DialogPresenceInfo(
                    peerType: .chat, peerId: cid, accessHash: 0,
                    readOutboxMaxId: readOutbox, status: nil, lastOnlineAt: nil,
                    nextOfflineAt: nil, photoId: photoId, photoDcId: photoDc
                ))
            case "peerChannel":
                guard let cid = peer.long("channel_id") else { continue }
                let c = index.chatsById[cid]
                let photo = c?.obj("photo")
                let photoId = photo?.name == "chatPhoto" ? photo?.long("photo_id") : nil
                let photoDc = photo?.name == "chatPhoto" ? photo?.int("dc_id").map(Int.init) : nil
                out.append(DialogPresenceInfo(
                    peerType: .channel, peerId: cid, accessHash: c?.long("access_hash") ?? 0,
                    readOutboxMaxId: readOutbox, status: nil, lastOnlineAt: nil,
                    nextOfflineAt: nil, photoId: photoId, photoDcId: photoDc
                ))
            default:
                continue
            }
        }
        return (out, usersMeta)
    }

    /// Marks incoming messages up to `maxId` as read in a Telegram chat or supergroup.
    public func readHistory(peerType: TelegramPeerType, peerId: Int64, accessHash: Int64, maxId: Int32) async throws {
        if peerType == .channel {
            _ = try await invoke(TlObject("channels.readHistory", [
                "channel": .object(TlObject("inputChannel", ["channel_id": .long(peerId), "access_hash": .long(accessHash)])),
                "max_id": .int(maxId),
            ]))
        } else {
            _ = try await invoke(TlObject("messages.readHistory", [
                "peer": .object(Self.inputPeer(peerType: peerType, peerId: peerId, accessHash: accessHash)),
                "max_id": .int(maxId),
            ]))
        }
    }

    /// Sends or cancels a live typing indicator in a linked Telegram chat.
    public func setTyping(peerType: TelegramPeerType, peerId: Int64, accessHash: Int64, typing: Bool) async throws {
        let action = TlObject(typing ? "sendMessageTypingAction" : "sendMessageCancelAction")
        _ = try await invoke(TlObject("messages.setTyping", [
            "peer": .object(Self.inputPeer(peerType: peerType, peerId: peerId, accessHash: accessHash)),
            "action": .object(action),
        ]))
    }

    /// Downloads the small (160×160) profile photo for a Telegram user, group, or channel.
    public func downloadPeerPhoto(peerType: TelegramPeerType, peerId: Int64, accessHash: Int64, photoId: Int64, dcId: Int) async throws -> Data {
        let loc = TlObject("inputPeerPhotoFileLocation", [
            "peer": .object(Self.inputPeer(peerType: peerType, peerId: peerId, accessHash: accessHash)),
            "photo_id": .long(photoId),
        ])
        return try await downloadFile(dcId: dcId, location: loc, maxBytes: Self.filePartSize)
    }

    public func getHistory(
        peerType: TelegramPeerType, peerId: Int64, accessHash: Int64,
        offsetId: Int32 = 0, limit: Int32 = 50
    ) async throws -> (messages: [TlObject], names: TelegramLiveMapper.PeerNames) {
        guard case .object(let res) = try await invoke(TlObject("messages.getHistory", [
            "peer": .object(Self.inputPeer(peerType: peerType, peerId: peerId, accessHash: accessHash)),
            "offset_id": .int(offsetId),
            "offset_date": .int(0),
            "add_offset": .int(0),
            "limit": .int(limit),
            "max_id": .int(0),
            "min_id": .int(0),
            "hash": .long(0),
        ])) else { return ([], TelegramLiveMapper.PeerNames()) }
        return (res.objects("messages"), Self.extractNames(from: res))
    }

    public func getMessages(
        peerType: TelegramPeerType, peerId: Int64, accessHash: Int64, ids: [Int32]
    ) async throws -> (messages: [TlObject], names: TelegramLiveMapper.PeerNames) {
        let inputIds = ids.map { TlValue.object(TlObject("inputMessageID", ["id": .int($0)])) }
        let call: TlObject
        if peerType == .channel {
            call = TlObject("channels.getMessages", [
                "channel": .object(TlObject("inputChannel", ["channel_id": .long(peerId), "access_hash": .long(accessHash)])),
                "id": .vector(inputIds),
            ])
        } else {
            call = TlObject("messages.getMessages", ["id": .vector(inputIds)])
        }
        guard case .object(let res) = try await invoke(call) else { return ([], TelegramLiveMapper.PeerNames()) }
        return (res.objects("messages"), Self.extractNames(from: res))
    }

    public static func extractNames(from res: TlObject) -> TelegramLiveMapper.PeerNames {
        var users: [Int64: String] = [:]
        for u in res.objects("users") {
            guard let id = u.long("id") else { continue }
            let parts = [u.str("first_name"), u.str("last_name")].compactMap { $0 }.filter { !$0.isEmpty }
            users[id] = parts.isEmpty ? "Deleted Account" : parts.joined(separator: " ")
        }
        var chats: [Int64: String] = [:]
        for c in res.objects("chats") {
            if let id = c.long("id"), let t = c.str("title") { chats[id] = t }
        }
        return TelegramLiveMapper.PeerNames(users: users, chats: chats)
    }

    private static func toTlEntities(_ entities: [TelegramEntity]) -> [TlValue] {
        entities.map { e in
            var f: [String: TlValue] = [
                "offset": .int(Int32(e.offset)),
                "length": .int(Int32(e.length)),
            ]
            if let u = e.url { f["url"] = .string(u) }
            if let l = e.language { f["language"] = .string(l) }
            return .object(TlObject(e.type, f))
        }
    }

    public func sendMessage(
        peerType: TelegramPeerType, peerId: Int64, accessHash: Int64,
        text: String, entities: [TelegramEntity], replyToMsgId: Int32? = nil, randomId: Int64
    ) async throws -> Int64? {
        var fields: [String: TlValue] = [
            "peer": .object(Self.inputPeer(peerType: peerType, peerId: peerId, accessHash: accessHash)),
            "message": .string(text),
            "random_id": .long(randomId),
        ]
        if !entities.isEmpty { fields["entities"] = .vector(Self.toTlEntities(entities)) }
        if let rid = replyToMsgId {
            fields["reply_to"] = .object(TlObject("inputReplyToMessage", ["reply_to_msg_id": .int(rid)]))
        }
        let res = try await invoke(TlObject("messages.sendMessage", fields))
        guard case .object(let obj) = res else { return nil }
        if obj.name == "updateShortSentMessage", let id = obj.int("id") { return Int64(id) }
        for u in obj.objects("updates") {
            if u.name == "updateMessageID", let id = u.int("id") { return Int64(id) }
            if let m = u.obj("message"), let id = m.int("id") { return Int64(id) }
        }
        return nil
    }

    public func editMessage(
        peerType: TelegramPeerType, peerId: Int64, accessHash: Int64,
        msgId: Int32, text: String, entities: [TelegramEntity]
    ) async throws {
        var fields: [String: TlValue] = [
            "peer": .object(Self.inputPeer(peerType: peerType, peerId: peerId, accessHash: accessHash)),
            "id": .int(msgId),
            "message": .string(text),
        ]
        if !entities.isEmpty { fields["entities"] = .vector(Self.toTlEntities(entities)) }
        _ = try await invoke(TlObject("messages.editMessage", fields))
    }

    public func sendReaction(
        peerType: TelegramPeerType, peerId: Int64, accessHash: Int64, msgId: Int32, emojis: [String]
    ) async throws {
        var fields: [String: TlValue] = [
            "peer": .object(Self.inputPeer(peerType: peerType, peerId: peerId, accessHash: accessHash)),
            "msg_id": .int(msgId),
        ]
        if !emojis.isEmpty {
            fields["reaction"] = .vector(emojis.map { .object(TlObject("reactionEmoji", ["emoticon": .string($0)])) })
        }
        _ = try await invoke(TlObject("messages.sendReaction", fields))
    }

    public func deleteMessages(peerType: TelegramPeerType, peerId: Int64, accessHash: Int64, ids: [Int32], revoke: Bool) async throws {
        if peerType == .channel {
            _ = try await invoke(TlObject("channels.deleteMessages", [
                "channel": .object(TlObject("inputChannel", ["channel_id": .long(peerId), "access_hash": .long(accessHash)])),
                "id": .vector(ids.map { .int($0) }),
            ]))
        } else {
            var f: [String: TlValue] = ["id": .vector(ids.map { .int($0) })]
            if revoke { f["revoke"] = .bool(true) }
            _ = try await invoke(TlObject("messages.deleteMessages", f))
        }
    }

    /// Telegram's upload/download part size (512 KB) and the size above which uploads use `inputFileBig` (10 MB).
    private static let filePartSize = 512 * 1024
    private static let bigFileThreshold = 10 * 1024 * 1024

    /// Uploads raw bytes to Telegram in 512 KB parts, returning `inputFile` (≤ 10 MB) or `inputFileBig` (> 10 MB).
    public func uploadFile(bytes: Data, fileName: String) async throws -> TlObject {
        let fileId = Int64.random(in: Int64.min...Int64.max)
        let chunkSize = Self.filePartSize
        let totalParts = max(1, (bytes.count + chunkSize - 1) / chunkSize)
        let isBig = bytes.count > Self.bigFileThreshold
        for part in 0..<totalParts {
            let start = bytes.index(bytes.startIndex, offsetBy: min(bytes.count, part * chunkSize))
            let end = bytes.index(bytes.startIndex, offsetBy: min(bytes.count, (part + 1) * chunkSize))
            let slice = Data(bytes[start..<end])
            if isBig {
                _ = try await invoke(TlObject("upload.saveBigFilePart", [
                    "file_id": .long(fileId),
                    "file_part": .int(Int32(part)),
                    "file_total_parts": .int(Int32(totalParts)),
                    "bytes": .bytes(slice),
                ]))
            } else {
                _ = try await invoke(TlObject("upload.saveFilePart", [
                    "file_id": .long(fileId),
                    "file_part": .int(Int32(part)),
                    "bytes": .bytes(slice),
                ]))
            }
        }
        if isBig {
            return TlObject("inputFileBig", [
                "id": .long(fileId),
                "parts": .int(Int32(totalParts)),
                "name": .string(fileName),
            ])
        } else {
            return TlObject("inputFile", [
                "id": .long(fileId),
                "parts": .int(Int32(totalParts)),
                "name": .string(fileName),
                "md5_checksum": .string(""),
            ])
        }
    }

    /// Sends a single media message (`inputMediaUploadedPhoto`, `inputMediaUploadedDocument`, `inputMediaGeoPoint`, etc.).
    public func sendMedia(
        peerType: TelegramPeerType, peerId: Int64, accessHash: Int64,
        media: TlObject, caption: TelegramText, replyToMsgId: Int32? = nil, randomId: Int64
    ) async throws -> Int64? {
        var fields: [String: TlValue] = [
            "peer": .object(Self.inputPeer(peerType: peerType, peerId: peerId, accessHash: accessHash)),
            "media": .object(media),
            "message": .string(caption.text),
            "random_id": .long(randomId),
        ]
        if !caption.entities.isEmpty { fields["entities"] = .vector(Self.toTlEntities(caption.entities)) }
        if let rid = replyToMsgId {
            fields["reply_to"] = .object(TlObject("inputReplyToMessage", ["reply_to_msg_id": .int(rid)]))
        }
        let res = try await invoke(TlObject("messages.sendMedia", fields))
        guard case .object(let obj) = res else { return nil }
        if obj.name == "updateShortSentMessage", let id = obj.int("id") { return Int64(id) }
        for u in obj.objects("updates") {
            if u.name == "updateMessageID", let id = u.int("id") { return Int64(id) }
            if let m = u.obj("message"), let id = m.int("id") { return Int64(id) }
        }
        return nil
    }

    /// Uploads an `inputMediaUploaded*` without sending, returning a server-referenced `inputMediaPhoto`/`inputMediaDocument` for `sendMultiMedia`.
    public func uploadMediaForAlbum(
        peerType: TelegramPeerType, peerId: Int64, accessHash: Int64, media: TlObject
    ) async throws -> TlObject? {
        guard case .object(let res) = try await invoke(TlObject("messages.uploadMedia", [
            "peer": .object(Self.inputPeer(peerType: peerType, peerId: peerId, accessHash: accessHash)),
            "media": .object(media),
        ])) else { return nil }
        switch res.name {
        case "messageMediaPhoto":
            guard let p = res.obj("photo"), p.name == "photo",
                  let pid = p.long("id"),
                  let hash = p.long("access_hash"),
                  let ref = p.bytes("file_reference") else { return nil }
            let inputPhoto = TlObject("inputPhoto", [
                "id": .long(pid),
                "access_hash": .long(hash),
                "file_reference": .bytes(ref),
            ])
            return TlObject("inputMediaPhoto", ["id": .object(inputPhoto)])
        case "messageMediaDocument":
            guard let doc = res.obj("document"), doc.name == "document",
                  let did = doc.long("id"),
                  let hash = doc.long("access_hash"),
                  let ref = doc.bytes("file_reference") else { return nil }
            let inputDoc = TlObject("inputDocument", [
                "id": .long(did),
                "access_hash": .long(hash),
                "file_reference": .bytes(ref),
            ])
            return TlObject("inputMediaDocument", ["id": .object(inputDoc)])
        default:
            return nil
        }
    }

    /// Sends a media album (`messages.sendMultiMedia`) and returns `[randomId: sentMessageId]`.
    public func sendMultiMedia(
        peerType: TelegramPeerType, peerId: Int64, accessHash: Int64,
        items: [(media: TlObject, caption: TelegramText, randomId: Int64)],
        replyToMsgId: Int32? = nil
    ) async throws -> [Int64: Int64] {
        let singles: [TlValue] = items.map { item in
            var f: [String: TlValue] = [
                "media": .object(item.media),
                "random_id": .long(item.randomId),
                "message": .string(item.caption.text),
            ]
            if !item.caption.entities.isEmpty {
                f["entities"] = .vector(Self.toTlEntities(item.caption.entities))
            }
            return .object(TlObject("inputSingleMedia", f))
        }
        var fields: [String: TlValue] = [
            "peer": .object(Self.inputPeer(peerType: peerType, peerId: peerId, accessHash: accessHash)),
            "multi_media": .vector(singles),
        ]
        if let rid = replyToMsgId {
            fields["reply_to"] = .object(TlObject("inputReplyToMessage", ["reply_to_msg_id": .int(rid)]))
        }
        guard case .object(let res) = try await invoke(TlObject("messages.sendMultiMedia", fields)) else { return [:] }
        var byRandom: [Int64: Int64] = [:]
        for u in res.objects("updates") {
            if u.name == "updateMessageID", let rid = u.long("random_id"), let mid = u.int("id") {
                byRandom[rid] = Int64(mid)
            }
        }
        return byRandom
    }

    /// Sends a location pin (`inputMediaGeoPoint`) to a Telegram chat.
    public func sendLocation(
        peerType: TelegramPeerType, peerId: Int64, accessHash: Int64,
        lat: Double, lng: Double, replyToMsgId: Int32? = nil, randomId: Int64
    ) async throws -> Int64? {
        let geo = TlObject("inputMediaGeoPoint", [
            "geo_point": .object(TlObject("inputGeoPoint", ["lat": .double(lat), "long": .double(lng)])),
        ])
        return try await sendMedia(
            peerType: peerType, peerId: peerId, accessHash: accessHash,
            media: geo, caption: TelegramText(text: "", entities: []),
            replyToMsgId: replyToMsgId, randomId: randomId
        )
    }

    // MARK: - Sticker Packs

    public struct TelegramStickerSetSummary: Codable, Sendable, Hashable, Identifiable {
        public var id: Int64
        public var accessHash: Int64
        public var shortName: String
        public var title: String
        public var count: Int
        public var thumbDcId: Int?
        public var thumbVersion: Int?
        public var hasRasterThumb: Bool

        public init(
            id: Int64,
            accessHash: Int64,
            shortName: String,
            title: String,
            count: Int,
            thumbDcId: Int? = nil,
            thumbVersion: Int? = nil,
            hasRasterThumb: Bool = false
        ) {
            self.id = id
            self.accessHash = accessHash
            self.shortName = shortName
            self.title = title
            self.count = count
            self.thumbDcId = thumbDcId
            self.thumbVersion = thumbVersion
            self.hasRasterThumb = hasRasterThumb
        }

        /// TL file location for the pack's raster thumbnail icon when Telegram advertises one.
        public var thumbLocation: TlObject? {
            guard hasRasterThumb, let ver = thumbVersion, ver > 0 else { return nil }
            let set = TlObject("inputStickerSetID", [
                "id": .long(id),
                "access_hash": .long(accessHash),
            ])
            return TlObject("inputStickerSetThumb", [
                "stickerset": .object(set),
                "thumb_version": .int(Int32(ver)),
            ])
        }
    }

    public struct TelegramStickerDoc: Codable, Sendable, Hashable, Identifiable {
        public var id: Int64
        public var accessHash: Int64
        public var fileReference: Data
        public var dcId: Int
        public var mimeType: String
        public var emoji: String
        public var isAnimated: Bool
        public var isVideo: Bool
        public var width: Int
        public var height: Int
        public var packId: String?
        public var thumbSizeType: String?

        public var fileLocation: TlObject {
            TlObject("inputDocumentFileLocation", [
                "id": .long(id),
                "access_hash": .long(accessHash),
                "file_reference": .bytes(fileReference),
                "thumb_size": .string(""),
            ])
        }

        public var thumbLocation: TlObject? {
            guard let t = thumbSizeType, !t.isEmpty else { return nil }
            return TlObject("inputDocumentFileLocation", [
                "id": .long(id),
                "access_hash": .long(accessHash),
                "file_reference": .bytes(fileReference),
                "thumb_size": .string(t),
            ])
        }
    }

    private static func parseStickerDoc(_ doc: TlObject, packIdHint: String? = nil) -> TelegramStickerDoc? {
        guard doc.name == "document",
              let did = doc.long("id"),
              let hash = doc.long("access_hash"),
              let ref = doc.bytes("file_reference"),
              let dc = doc.int("dc_id") else { return nil }
        let mime = doc.str("mime_type") ?? "image/webp"
        let attrs = doc.objects("attributes")
        let stickerAttr = attrs.first { $0.name == "documentAttributeSticker" }
        let emoji = stickerAttr?.str("alt") ?? ""
        let imgSize = attrs.first { $0.name == "documentAttributeImageSize" }
        let vidAttr = attrs.first { $0.name == "documentAttributeVideo" }
        let w = Int(vidAttr?.int("w") ?? imgSize?.int("w") ?? 512)
        let h = Int(vidAttr?.int("h") ?? imgSize?.int("h") ?? 512)
        let isAnimated = mime == StickerFile.animationMime
        let isVideo = mime.hasPrefix("video/")
        let packId: String? = packIdHint ?? {
            guard let set = stickerAttr?.obj("stickerset"), set.name == "inputStickerSetID", let sid = set.long("id") else { return nil }
            return String(sid)
        }()
        let thumbs = doc.objects("thumbs")
        let rasterThumb = thumbs.first { t in
            (t.name == "photoSize" || t.name == "photoSizeProgressive")
                && (t.str("type") == "s" || t.str("type") == "m")
        } ?? thumbs.first { $0.name == "photoSize" }
        return TelegramStickerDoc(
            id: did,
            accessHash: hash,
            fileReference: ref,
            dcId: Int(dc),
            mimeType: mime,
            emoji: emoji,
            isAnimated: isAnimated,
            isVideo: isVideo,
            width: max(64, w),
            height: max(64, h),
            packId: packId,
            thumbSizeType: rasterThumb?.str("type")
        )
    }

    /// Lists the user's installed regular (non-archived, non-mask, non-emoji) Telegram sticker packs.
    public func getAllStickers() async throws -> [TelegramStickerSetSummary] {
        guard case .object(let res) = try await invoke(TlObject("messages.getAllStickers", ["hash": .long(0)])),
              res.name == "messages.allStickers" else { return [] }
        return res.objects("sets").compactMap { s in
            guard let id = s.long("id"),
                  !s.bool("archived"), !s.bool("masks"), !s.bool("emojis") else { return nil }
            let title = s.str("title") ?? ""
            let thumbs = s.objects("thumbs")
            let hasRaster = thumbs.contains { t in
                (t.name == "photoSize" || t.name == "photoSizeProgressive")
                    && (t.str("type") == "s" || t.str("type") == "m")
            }
            return TelegramStickerSetSummary(
                id: id,
                accessHash: s.long("access_hash") ?? 0,
                shortName: s.str("short_name") ?? "",
                title: title.isEmpty ? "Stickers" : title,
                count: Int(s.int("count") ?? 0),
                thumbDcId: s.int("thumb_dc_id").map(Int.init),
                thumbVersion: s.int("thumb_version").map(Int.init),
                hasRasterThumb: hasRaster
            )
        }
    }

    /// Fetches all sticker documents inside one installed Telegram sticker set.
    public func getStickerSet(setId: Int64, accessHash: Int64) async throws -> [TelegramStickerDoc] {
        let input = TlObject("inputStickerSetID", ["id": .long(setId), "access_hash": .long(accessHash)])
        guard case .object(let res) = try await invoke(TlObject("messages.getStickerSet", [
            "stickerset": .object(input),
            "hash": .int(0),
        ])), res.name == "messages.stickerSet" else { return [] }
        let packId = String(setId)
        return res.objects("documents").compactMap { Self.parseStickerDoc($0, packIdHint: packId) }
    }

    /// Fetches the user's favorited Telegram sticker documents.
    public func getFavedStickers() async throws -> [TelegramStickerDoc] {
        guard case .object(let res) = try await invoke(TlObject("messages.getFavedStickers", ["hash": .long(0)])),
              res.name == "messages.favedStickers" else { return [] }
        return res.objects("stickers").compactMap { Self.parseStickerDoc($0) }
    }

    public func downloadFile(
        dcId targetDc: Int,
        location: TlObject,
        maxBytes: Int = 100 * 1024 * 1024,
        expectedSize: Int? = nil
    ) async throws -> Data {
        var currentDc = targetDc
        for _ in 0..<2 {
            do {
                if currentDc == self.dcId {
                    return try await downloadFileHere(location: location, maxBytes: maxBytes, expectedSize: expectedSize)
                }
                let mediaClient = try await pooledMediaClient(for: currentDc)
                return try await mediaClient.downloadFileHere(location: location, maxBytes: maxBytes, expectedSize: expectedSize)
            } catch let rpc as TelegramRpcError where rpc.rpcMessage.hasPrefix("FILE_MIGRATE_") {
                if let migrated = Int(rpc.rpcMessage.dropFirst("FILE_MIGRATE_".count)), migrated != currentDc {
                    currentDc = migrated
                    continue
                }
                throw rpc
            }
        }
        throw MtProtoError.tooManyFileRedirects
    }

    private func pooledMediaClient(for targetDc: Int) async throws -> TelegramMtProtoClient {
        if let existing = mediaClients[targetDc] { return existing }
        if let inFlight = mediaClientTasks[targetDc] { return try await inFlight.value }
        let setup = Task<TelegramMtProtoClient, Error> { try await self.makeMediaClient(for: targetDc) }
        mediaClientTasks[targetDc] = setup
        let result = await setup.result
        // close() drops the task; a client that finishes after that is not kept.
        let stillWanted = mediaClientTasks[targetDc] == setup
        if stillWanted { mediaClientTasks[targetDc] = nil }
        let mediaClient = try result.get()
        guard stillWanted else {
            await mediaClient.close()
            throw CancellationError()
        }
        mediaClients[targetDc] = mediaClient
        return mediaClient
    }

    private func makeMediaClient(for targetDc: Int) async throws -> TelegramMtProtoClient {
        guard case .object(let exported) = try await invoke(TlObject("auth.exportAuthorization", ["dc_id": .int(Int32(targetDc))])),
              let eid = exported.long("id"), let ebytes = exported.bytes("bytes") else {
            throw MtProtoError.authExportFailed
        }
        let mediaClient = TelegramMtProtoClient(
            apiId: apiId, apiHash: apiHash,
            deviceModel: deviceModel, systemVersion: systemVersion, appVersion: appVersion, schema: schema
        )
        do {
            try await mediaClient.connect(targetDc: targetDc)
            _ = try await mediaClient.invoke(TlObject("auth.importAuthorization", [
                "id": .long(eid), "bytes": .bytes(ebytes),
            ]), allowDcMigrate: false)
            return mediaClient
        } catch {
            await mediaClient.close()
            throw error
        }
    }

    private func downloadFileHere(location: TlObject, maxBytes: Int, expectedSize: Int? = nil) async throws -> Data {
        var out = Data()
        if let expectedSize, expectedSize > 0 {
            out.reserveCapacity(min(expectedSize, maxBytes))
        }
        var offset: Int64 = 0
        let chunkSize: Int32 = 512 * 1024
        while true {
            guard case .object(let res) = try await invoke(TlObject("upload.getFile", [
                "location": .object(location),
                "offset": .long(offset),
                "limit": .int(chunkSize),
            ]), allowDcMigrate: false) else { break }
            if res.name == "upload.fileCdnRedirect" {
                throw MtProtoError.cdnRedirectUnsupported
            }
            guard let bytes = res.bytes("bytes"), !bytes.isEmpty else { break }
            if out.count + bytes.count > maxBytes {
                throw MtProtoError.fileTooLarge(maxBytes: maxBytes)
            }
            out.append(bytes)
            offset += Int64(bytes.count)
            if bytes.count < Int(chunkSize) { break }
        }
        return out
    }
}
