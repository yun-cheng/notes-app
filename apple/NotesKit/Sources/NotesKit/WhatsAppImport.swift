import CryptoKit
import Foundation

/// WhatsApp chat export parser (iOS & Android `.txt` / `.zip`), matching Web (`whatsappImport.ts`) and Android
/// byte-for-byte on deterministic card IDs (`wa-<24 hex>`), Unicode-safe sender IDs, date-order detection, and media classification.
public enum WhatsAppImport {
    public enum MediaKind: String, Sendable, Hashable {
        case photo, sticker, video, audio, file
    }

    public struct Attachment: Sendable, Hashable {
        public let filename: String
        public let kind: MediaKind
        public init(filename: String, kind: MediaKind) {
            self.filename = filename
            self.kind = kind
        }
    }

    public struct Message: Sendable, Hashable {
        public let seq: Int
        public let at: Int64
        public let sender: String?
        public let text: String
        public let attachment: Attachment?
        public let location: CardLocation?
        public let edited: Bool
        public let service: Bool

        public init(
            seq: Int,
            at: Int64,
            sender: String?,
            text: String,
            attachment: Attachment? = nil,
            location: CardLocation? = nil,
            edited: Bool = false,
            service: Bool = false
        ) {
            self.seq = seq
            self.at = at
            self.sender = sender
            self.text = text
            self.attachment = attachment
            self.location = location
            self.edited = edited
            self.service = service
        }
    }

    public struct Sender: Sendable, Hashable {
        public let name: String
        public let count: Int
        public init(name: String, count: Int) {
            self.name = name
            self.count = count
        }
    }

    public struct ParsedChat: Sendable, Hashable {
        public let name: String
        public let chatKey: String
        public let messages: [Message]
        public let senders: [Sender]
        public let personal: Bool
        public let mediaCount: Int
        public let firstAt: Int64?
        public let lastAt: Int64?
    }

    private struct RawHeader {
        let a: Int
        let b: Int
        let c: Int
        let hour: Int
        let minute: Int
        let second: Int
        let ampm: String?
        let rest: String
    }

    private static let extMime: [String: String] = [
        "jpg": "image/jpeg", "jpeg": "image/jpeg", "png": "image/png", "gif": "image/gif",
        "webp": "image/webp", "heic": "image/heic", "heif": "image/heif", "avif": "image/avif", "bmp": "image/bmp",
        "mp4": "video/mp4", "mov": "video/quicktime", "m4v": "video/x-m4v", "webm": "video/webm",
        "3gp": "video/3gpp", "mkv": "video/x-matroska",
        "opus": "audio/ogg", "ogg": "audio/ogg", "oga": "audio/ogg", "m4a": "audio/mp4",
        "mp3": "audio/mpeg", "aac": "audio/aac", "wav": "audio/wav", "flac": "audio/flac",
        "pdf": "application/pdf", "txt": "text/plain", "csv": "text/csv", "json": "application/json", "zip": "application/zip",
    ]

    nonisolated(unsafe) private static let iosLineRe =
        try! NSRegularExpression(pattern: #"^\[(\d{1,4})[/.-](\d{1,2})[/.-](\d{1,4}),?\s+(\d{1,2}):(\d{2})(?::(\d{2}))?(?:\s*([AaPp]\.?\s?[Mm]\.?))?\]\s*(.*)$"#)
    nonisolated(unsafe) private static let androidLineRe =
        try! NSRegularExpression(pattern: #"^(\d{1,4})[/.-](\d{1,2})[/.-](\d{1,4}),?\s+(\d{1,2}):(\d{2})(?::(\d{2}))?(?:\s*([AaPp]\.?\s?[Mm]\.?))?\s+[-–]\s+(.*)$"#)
    nonisolated(unsafe) private static let iosAttachRe =
        try! NSRegularExpression(pattern: #"<attached:\s*([^>]+?)>"#, options: [.caseInsensitive])
    nonisolated(unsafe) private static let androidAttachRe =
        try! NSRegularExpression(pattern: #"^([^\n]+\.[a-z0-9]{2,6})\s*\(file attached\)\s*"#, options: [.caseInsensitive])
    nonisolated(unsafe) private static let editedSuffixRe =
        try! NSRegularExpression(pattern: #"\s*<This message was edited>\s*$"#, options: [.caseInsensitive])
    nonisolated(unsafe) private static let deletedBodyRe =
        try! NSRegularExpression(pattern: #"^(You deleted this message|This message was deleted)\.?$"#, options: [.caseInsensitive])
    nonisolated(unsafe) private static let encryptionNoticeRe =
        try! NSRegularExpression(pattern: #"messages and calls are end-to-end encrypted"#, options: [.caseInsensitive])
    nonisolated(unsafe) private static let mapsCoordRe =
        try! NSRegularExpression(pattern: #"https?://(?:maps\.google\.com|www\.google\.com/maps)[^\s]*?(?:[?&]q=|@)(-?\d+\.\d+),(-?\d+\.\d+)"#, options: [.caseInsensitive])
    nonisolated(unsafe) private static let locationPrefixRe =
        try! NSRegularExpression(pattern: #"^location:\s*https?://"#, options: [.caseInsensitive])

    private static func groupString(_ match: NSTextCheckingResult, _ index: Int, in text: NSString) -> String? {
        let r = match.range(at: index)
        guard r.location != NSNotFound else { return nil }
        return text.substring(with: r)
    }

    private static func matchHeader(_ line: String) -> RawHeader? {
        let ns = line as NSString
        let range = NSRange(location: 0, length: ns.length)
        guard let m = iosLineRe.firstMatch(in: line, range: range) ?? androidLineRe.firstMatch(in: line, range: range) else { return nil }
        guard let a = groupString(m, 1, in: ns).flatMap(Int.init),
              let b = groupString(m, 2, in: ns).flatMap(Int.init),
              let c = groupString(m, 3, in: ns).flatMap(Int.init),
              let hour = groupString(m, 4, in: ns).flatMap(Int.init),
              let minute = groupString(m, 5, in: ns).flatMap(Int.init) else { return nil }
        let second = groupString(m, 6, in: ns).flatMap(Int.init) ?? 0
        let ampm = groupString(m, 7, in: ns)
            .map { $0.replacingOccurrences(of: ".", with: "").replacingOccurrences(of: " ", with: "").uppercased() }
            .flatMap { $0.isEmpty ? nil : $0 }
        let rest = groupString(m, 8, in: ns) ?? ""
        return RawHeader(a: a, b: b, c: c, hour: hour, minute: minute, second: second, ampm: ampm, rest: rest)
    }

    private static func detectDateOrder(_ headers: [RawHeader]) -> String {
        var ymdVotes = 0
        var dmyVotes = 0
        var mdyVotes = 0
        var ampmCount = 0
        for h in headers {
            if h.a > 1000 { ymdVotes += 1 }
            else {
                if h.a > 12 { dmyVotes += 1 }
                if h.b > 12 { mdyVotes += 1 }
            }
            if h.ampm != nil { ampmCount += 1 }
        }
        if ymdVotes > headers.count / 2 { return "ymd" }
        if dmyVotes > mdyVotes { return "dmy" }
        if mdyVotes > dmyVotes { return "mdy" }
        if ampmCount > 0 { return "mdy" }
        return "dmy"
    }

    private static func headerToTimestamp(_ h: RawHeader, order: String, calendar: Calendar) -> Int64? {
        var year: Int
        let month: Int
        let day: Int
        switch order {
        case "ymd": year = h.a; month = h.b; day = h.c
        case "mdy": month = h.a; day = h.b; year = h.c
        default: day = h.a; month = h.b; year = h.c
        }
        guard (1...12).contains(month), (1...31).contains(day), (0...23).contains(h.hour), (0...59).contains(h.minute), (0...59).contains(h.second) else {
            return nil
        }
        if year < 100 { year += year >= 70 ? 1900 : 2000 }
        var hour = h.hour
        if let ampm = h.ampm {
            if ampm == "AM" && hour == 12 { hour = 0 }
            else if ampm == "PM" && hour < 12 { hour += 12 }
        }
        var comps = DateComponents()
        comps.year = year
        comps.month = month
        comps.day = day
        comps.hour = hour
        comps.minute = h.minute
        comps.second = h.second
        guard let date = calendar.date(from: comps) else { return nil }
        return Int64((date.timeIntervalSince1970 * 1000.0).rounded())
    }

    public static func mimeOf(_ filename: String, explicitMime: String? = nil) -> String {
        if let explicitMime, explicitMime.contains("/") { return explicitMime }
        let ext = (filename as NSString).pathExtension.lowercased()
        return extMime[ext] ?? ""
    }

    public static func classifyMedia(_ filename: String, mime: String? = nil) -> MediaKind {
        let lowerMime = (mime ?? "").lowercased()
        if lowerMime.hasPrefix("audio/") { return .audio }
        if lowerMime == "image/webp" { return .sticker }
        if lowerMime.hasPrefix("image/") { return .photo }
        if lowerMime.hasPrefix("video/") { return .video }
        let ext = (filename as NSString).pathExtension.lowercased()
        let lower = filename.lowercased()
        if ext == "webp" || lower.contains("sticker") || lower.contains("stk-") { return .sticker }
        if ["jpg", "jpeg", "png", "gif", "heic", "heif", "avif", "bmp"].contains(ext) { return .photo }
        if ["mp4", "mov", "m4v", "webm", "3gp", "mkv"].contains(ext) { return .video }
        if ["opus", "ogg", "oga", "m4a", "mp3", "aac", "wav", "flac"].contains(ext) { return .audio }
        return .file
    }

    public static func inferChatName(_ filename: String) -> String {
        let base = filename
            .replacingOccurrences(of: "\\", with: "/")
            .split(separator: "/").last.map(String.init) ?? filename
        var stripped = base
        if stripped.lowercased().hasSuffix(".zip") || stripped.lowercased().hasSuffix(".txt") {
            stripped = String(stripped.dropLast(4))
        }
        stripped = stripped.trimmingCharacters(in: .whitespacesAndNewlines)
        for prefix in ["WhatsApp Chat with ", "WhatsApp Chat - ", "WhatsApp Chat – "] {
            if stripped.lowercased().hasPrefix(prefix.lowercased()) {
                stripped = String(stripped.dropFirst(prefix.count)).trimmingCharacters(in: .whitespacesAndNewlines)
                break
            }
        }
        if stripped.lowercased() == "_chat" || stripped.lowercased() == "chat" { stripped = "" }
        return stripped.isEmpty ? "WhatsApp Chat" : stripped
    }

    public static func parse(_ rawText: String, fallbackName: String = "WhatsApp Chat", timeZone: TimeZone = .current) -> ParsedChat {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = timeZone

        let directionalScalars: Set<Unicode.Scalar> = [
            "\u{feff}", "\u{200e}", "\u{200f}",
            "\u{202a}", "\u{202b}", "\u{202c}", "\u{202d}", "\u{202e}",
            "\u{2066}", "\u{2067}", "\u{2068}", "\u{2069}",
        ]
        var cleanedScalars = String.UnicodeScalarView()
        cleanedScalars.reserveCapacity(rawText.unicodeScalars.count)
        for s in rawText.unicodeScalars {
            if directionalScalars.contains(s) { continue }
            if s == "\u{00a0}" || s == "\u{202f}" {
                cleanedScalars.append(" ")
            } else {
                cleanedScalars.append(s)
            }
        }
        let clean = String(cleanedScalars)
            .replacingOccurrences(of: "\r\n", with: "\n")
            .replacingOccurrences(of: "\r", with: "\n")

        var rawEntries: [(header: RawHeader, lines: [String])] = []
        for line in clean.components(separatedBy: "\n") {
            if let h = matchHeader(line) {
                rawEntries.append((h, [h.rest]))
            } else if !rawEntries.isEmpty {
                rawEntries[rawEntries.count - 1].lines.append(line)
            }
        }

        let order = detectDateOrder(rawEntries.map(\.header))
        var messages: [Message] = []
        var senderCounts: [String: Int] = [:]
        var mediaCount = 0

        for (i, entry) in rawEntries.enumerated() {
            guard let at = headerToTimestamp(entry.header, order: order, calendar: calendar) else { continue }
            let full = entry.lines.joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
            if full.isEmpty { continue }

            let firstLine = entry.lines[0]
            if let colonRange = firstLine.range(of: ": "), colonRange.lowerBound > firstLine.startIndex {
                let sender = String(firstLine[..<colonRange.lowerBound]).trimmingCharacters(in: .whitespacesAndNewlines)
                let afterColon = String(firstLine[colonRange.upperBound...])
                var body = ([afterColon] + entry.lines.dropFirst()).joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
                if sender.isEmpty || body.isEmpty { continue }
                let bodyRange = NSRange(location: 0, length: (body as NSString).length)
                if deletedBodyRe.firstMatch(in: body, range: bodyRange) != nil { continue }
                if encryptionNoticeRe.firstMatch(in: body, range: bodyRange) != nil { continue }

                var edited = false
                if let edMatch = editedSuffixRe.firstMatch(in: body, range: NSRange(location: 0, length: (body as NSString).length)) {
                    edited = true
                    body = (body as NSString).replacingCharacters(in: edMatch.range, with: "").trimmingCharacters(in: .whitespacesAndNewlines)
                }

                var attachment: Attachment? = nil
                let nsBody = body as NSString
                let fullBodyRange = NSRange(location: 0, length: nsBody.length)
                if let iosMatch = iosAttachRe.firstMatch(in: body, range: fullBodyRange),
                   let fn = groupString(iosMatch, 1, in: nsBody)?.trimmingCharacters(in: .whitespacesAndNewlines), !fn.isEmpty {
                    attachment = Attachment(filename: fn, kind: classifyMedia(fn))
                    body = nsBody.replacingCharacters(in: iosMatch.range, with: "").trimmingCharacters(in: .whitespacesAndNewlines)
                } else if let andMatch = androidAttachRe.firstMatch(in: body, range: fullBodyRange),
                          let fn = groupString(andMatch, 1, in: nsBody)?.trimmingCharacters(in: .whitespacesAndNewlines), !fn.isEmpty {
                    attachment = Attachment(filename: fn, kind: classifyMedia(fn))
                    body = nsBody.substring(from: andMatch.range.location + andMatch.range.length).trimmingCharacters(in: .whitespacesAndNewlines)
                }
                if attachment != nil { mediaCount += 1 }

                var location: CardLocation? = nil
                let nsBody2 = body as NSString
                if let mapMatch = mapsCoordRe.firstMatch(in: body, range: NSRange(location: 0, length: nsBody2.length)),
                   let lat = groupString(mapMatch, 1, in: nsBody2).flatMap(Double.init),
                   let lng = groupString(mapMatch, 2, in: nsBody2).flatMap(Double.init),
                   abs(lat) <= 90, abs(lng) <= 180 {
                    location = CardLocation(lat: lat, lng: lng)
                    if locationPrefixRe.firstMatch(in: body, range: NSRange(location: 0, length: nsBody2.length)) != nil {
                        body = ""
                    }
                }

                senderCounts[sender, default: 0] += 1
                messages.append(Message(seq: i, at: at, sender: sender, text: body, attachment: attachment, location: location, edited: edited))
            } else {
                let fullRange = NSRange(location: 0, length: (full as NSString).length)
                if encryptionNoticeRe.firstMatch(in: full, range: fullRange) != nil { continue }
                messages.append(Message(seq: i, at: at, sender: nil, text: full, service: true))
            }
        }

        let senders = senderCounts.map { Sender(name: $0.key, count: $0.value) }.sorted {
            if $0.count != $1.count { return $0.count > $1.count }
            return $0.name < $1.name
        }
        let cleanFallback = inferChatName(fallbackName)
        let name = cleanFallback != "WhatsApp Chat" ? cleanFallback : (senders.count == 2 ? senders[0].name : cleanFallback)
        let collapsed = name.lowercased().split(whereSeparator: \.isWhitespace).joined(separator: "-")
        let chatKey = String(("wa:" + collapsed).prefix(120))
        return ParsedChat(
            name: name,
            chatKey: chatKey,
            messages: messages,
            senders: senders,
            personal: senders.count <= 2,
            mediaCount: mediaCount,
            firstAt: messages.first?.at,
            lastAt: messages.last?.at
        )
    }

    private static func fnv1aHex(_ input: String) -> String {
        var hash: UInt32 = 0x811c9dc5
        for unit in input.utf16 {
            hash ^= UInt32(unit)
            hash = hash &* 0x01000193
        }
        return String(format: "%08x", hash)
    }

    /// Deterministic card ID matching Web (`whatsappCardId`) and Android (`wa-<24 hex>`) byte-for-byte.
    public static func cardId(vaultId: String, chatKey: String, msg: Message, occurrence: Int = 0) -> String {
        let raw = "\(vaultId)\u{0000}\(chatKey)\u{0000}\(msg.at)\u{0000}\(msg.sender ?? "")\u{0000}\(msg.text)\u{0000}\(msg.attachment?.filename ?? "")\u{0000}\(occurrence)"
        let bytes = Array(SHA256.hash(data: Data(raw.utf8)).prefix(12))
        return "wa-" + bytes.map { String(format: "%02x", $0) }.joined()
    }

    /// Unicode-safe sender author mapping matching Web (`whatsappAuthor`) and Android.
    public static func author(sender: String, meName: String?, account: CardAuthor) -> CardAuthor {
        if let meName, !meName.isEmpty, sender == meName { return account }
        let asciiParts = sender.lowercased().split { !($0.isASCII && ($0.isLetter || $0.isNumber)) }
        let ascii = String(asciiParts.joined(separator: "-").prefix(32))
        let suffix = fnv1aHex(sender)
        return CardAuthor(id: ascii.isEmpty ? "wa:\(suffix)" : "wa:\(ascii)-\(suffix)", name: sender)
    }

    public static func doc(text: String, mediaNode: JSONValue? = nil) -> JSONValue {
        var blocks: [JSONValue] = []
        if let mediaNode { blocks.append(mediaNode) }
        if !text.isEmpty {
            let d = Doc.fromText(text)
            if let arr = d["content"]?.arrayValue { blocks.append(contentsOf: arr) }
        }
        if blocks.isEmpty { blocks.append(["type": "paragraph"]) }
        return ["type": "doc", "content": .array(blocks)]
    }
}
