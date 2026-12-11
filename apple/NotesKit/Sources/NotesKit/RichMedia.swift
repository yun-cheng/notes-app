import Foundation
import zlib

/// Visual presentation look on a photo or video block (matching Telegram round videos, GIFs, and stickers).
public enum MediaLook: String, Codable, Sendable, Hashable {
    case round, gif, sticker

    public var displayName: String {
        switch self {
        case .sticker: "Sticker"
        case .round: "Video message"
        case .gif: "GIF"
        }
    }
}

/// Detects 1–3 standalone emoji notes drawn large without a bubble, matching the web's `bigEmoji.ts`.
public enum BigEmoji {
    public static let most = 3

    public struct Match: Sendable, Equatable {
        public var text: String
        public var count: Int
        public init(text: String, count: Int) {
            self.text = text
            self.count = count
        }
    }

    private static func isKeycap(_ ch: Character) -> Bool {
        let scalars = Array(ch.unicodeScalars)
        guard scalars.count == 2 || scalars.count == 3 else { return false }
        let first = scalars[0].value
        let isBase = (first >= 0x30 && first <= 0x39) || first == 0x23 || first == 0x2A
        guard isBase else { return false }
        if scalars.count == 2 { return scalars[1].value == 0x20E3 }
        return scalars[1].value == 0xFE0F && scalars[2].value == 0x20E3
    }

    private static func isRegionalIndicator(_ s: UnicodeScalar) -> Bool {
        s.value >= 0x1F1E6 && s.value <= 0x1F1FF
    }

    private static func isEmojiPart(_ s: UnicodeScalar) -> Bool {
        let v = s.value
        if v == 0x200D || v == 0xFE0F || v == 0x20E3 { return true }
        if v >= 0xE0020 && v <= 0xE007F { return true }
        if isRegionalIndicator(s) { return true }
        return s.properties.isEmojiPresentation || s.properties.isEmojiModifier || s.properties.isEmojiModifierBase || s.properties.isEmoji
    }

    /// True if a single user-perceived grapheme cluster is a whole drawn emoji (not plain ©/™/digits/letters).
    public static func isWholeEmoji(_ ch: Character) -> Bool {
        if isKeycap(ch) { return true }
        let scalars = Array(ch.unicodeScalars)
        guard !scalars.isEmpty else { return false }
        // Must have a drawn-as-emoji signal AND at least one emoji base scalar (reject lone FE0F / ZWJ).
        let regionalCount = scalars.filter(isRegionalIndicator).count
        let hasBase = scalars.contains { $0.properties.isEmoji || isRegionalIndicator($0) }
        let drawn = hasBase && (regionalCount >= 2 || scalars.contains { s in
            s.properties.isEmojiPresentation || s.value == 0xFE0F || s.properties.isEmojiModifier
        })
        guard drawn else { return false }
        // Reject ASCII/digit/letter/punctuation scalars outside keycaps.
        for s in scalars {
            let v = s.value
            if v < 0x80 { return false }
            if !isEmojiPart(s) { return false }
        }
        return true
    }

    /// Counts emoji when `text` contains only 1..3 emoji (and optional whitespace); returns 0 otherwise.
    public static func emojiOnlyCount(_ text: String) -> Int {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return 0 }
        var count = 0
        for ch in trimmed {
            if ch.isWhitespace { continue }
            if !isWholeEmoji(ch) { return 0 }
            count += 1
            if count > most { return 0 }
        }
        return count
    }

    /// Returns `{ text, count }` if `card` should render as a frameless big-emoji message, else `nil`.
    public static func of(_ card: Card) -> Match? {
        guard card.type == .note,
              !card.isService,
              !card.isStack,
              card.forwardedFrom == nil,
              card.title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
              card.morePages.isEmpty else {
            return nil
        }
        let blocks = (card.content["content"]?.arrayValue ?? []).filter { b in
            !(b["type"]?.stringValue == "paragraph" && (b["content"]?.arrayValue?.isEmpty ?? true))
        }
        guard blocks.count == 1, blocks[0]["type"]?.stringValue == "paragraph" else { return nil }
        var text = ""
        for node in blocks[0]["content"]?.arrayValue ?? [] {
            guard node["type"]?.stringValue == "text" else { return nil }
            if let marks = node["marks"]?.arrayValue, !marks.isEmpty { return nil }
            text += node["text"]?.stringValue ?? ""
        }
        let count = emojiOnlyCount(text)
        guard count > 0 else { return nil }
        return Match(text: text.trimmingCharacters(in: .whitespacesAndNewlines), count: count)
    }
}

/// Validates and decompresses Telegram `.tgs` animated stickers (gzipped Lottie JSON) with a strict output cap,
/// matching the web's `stickerFile.ts`.
public enum StickerFile {
    public static let animationMime = "application/x-tgsticker"
    public static let mostStickerBytes = 4 * 1024 * 1024

    public static func isGzip(_ data: Data) -> Bool {
        data.count >= 2 && data[data.startIndex] == 0x1F && data[data.startIndex + 1] == 0x8B
    }

    /// Streams gzip decompression via zlib, aborting immediately if output exceeds `maxBytes`.
    public static func gunzip(_ data: Data, maxBytes: Int = mostStickerBytes) -> Data? {
        guard !data.isEmpty, data.count <= Int(UInt32.max), maxBytes > 0 else { return nil }
        var stream = z_stream()
        let initStatus = inflateInit2_(&stream, 15 + 32, ZLIB_VERSION, Int32(MemoryLayout<z_stream>.size))
        guard initStatus == Z_OK else { return nil }
        defer { inflateEnd(&stream) }

        var output = Data()
        let chunkSize = 16 * 1024
        var buffer = [UInt8](repeating: 0, count: chunkSize)

        let ok: Bool = data.withUnsafeBytes { rawBuf in
            guard let base = rawBuf.bindMemory(to: Bytef.self).baseAddress else { return false }
            stream.next_in = UnsafeMutablePointer<Bytef>(mutating: base)
            stream.avail_in = uInt(data.count)

            while true {
                let status: Int32 = buffer.withUnsafeMutableBytes { outBuf in
                    stream.next_out = outBuf.bindMemory(to: Bytef.self).baseAddress
                    stream.avail_out = uInt(chunkSize)
                    return inflate(&stream, Z_NO_FLUSH)
                }
                let produced = chunkSize - Int(stream.avail_out)
                if produced > 0 {
                    if output.count + produced > maxBytes { return false }
                    output.append(contentsOf: buffer[0..<produced])
                }
                if status == Z_STREAM_END { return true }
                if status != Z_OK { return false }
                if stream.avail_in == 0 && produced == 0 { return false }
            }
        }
        return ok ? output : nil
    }

    /// Compresses bytes with gzip (useful for tests and `.tgs` fixtures).
    public static func gzip(_ data: Data) -> Data? {
        guard data.count <= Int(UInt32.max) else { return nil }
        var stream = z_stream()
        let initStatus = deflateInit2_(&stream, Z_DEFAULT_COMPRESSION, Z_DEFLATED, 15 + 16, 8, Z_DEFAULT_STRATEGY, ZLIB_VERSION, Int32(MemoryLayout<z_stream>.size))
        guard initStatus == Z_OK else { return nil }
        defer { deflateEnd(&stream) }

        var output = Data()
        let chunkSize = 16 * 1024
        var buffer = [UInt8](repeating: 0, count: chunkSize)

        let ok: Bool = data.withUnsafeBytes { rawBuf in
            let base = rawBuf.bindMemory(to: Bytef.self).baseAddress
            stream.next_in = UnsafeMutablePointer<Bytef>(mutating: base)
            stream.avail_in = uInt(data.count)

            while true {
                let status: Int32 = buffer.withUnsafeMutableBytes { outBuf in
                    stream.next_out = outBuf.bindMemory(to: Bytef.self).baseAddress
                    stream.avail_out = uInt(chunkSize)
                    return deflate(&stream, Z_FINISH)
                }
                let produced = chunkSize - Int(stream.avail_out)
                if produced > 0 { output.append(contentsOf: buffer[0..<produced]) }
                if status == Z_STREAM_END { return true }
                if status != Z_OK && status != Z_BUF_ERROR { return false }
            }
        }
        return ok ? output : nil
    }

    /// Returns validated Lottie JSON bytes from raw `.tgs` (gzip) or plain Lottie JSON bytes, or `nil` if invalid/oversized.
    public static func readLottieData(_ data: Data, maxBytes: Int = mostStickerBytes) -> Data? {
        let plain: Data?
        if isGzip(data) {
            plain = gunzip(data, maxBytes: maxBytes)
        } else {
            plain = data.count <= maxBytes ? data : nil
        }
        guard let plain else { return nil }
        guard let obj = (try? JSONSerialization.jsonObject(with: plain)) as? [String: Any] else { return nil }
        func finiteNum(_ key: String) -> Double? {
            guard let n = obj[key] as? NSNumber, CFGetTypeID(n) != CFBooleanGetTypeID() else { return nil }
            let d = n.doubleValue
            return d.isFinite ? d : nil
        }
        guard let w = finiteNum("w"), w > 0,
              let h = finiteNum("h"), h > 0,
              let fr = finiteNum("fr"), fr > 0,
              let ip = finiteNum("ip"),
              let op = finiteNum("op"), op > ip,
              obj["layers"] is [Any] else {
            return nil
        }
        return plain
    }

    /// Returns validated Lottie JSON text from raw `.tgs` (gzip) or plain Lottie JSON bytes, or `nil` if invalid/oversized.
    public static func readLottieJSON(_ data: Data, maxBytes: Int = mostStickerBytes) -> String? {
        guard let plain = readLottieData(data, maxBytes: maxBytes) else { return nil }
        return String(data: plain, encoding: .utf8)
    }
}
