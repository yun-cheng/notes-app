import Foundation

/// A photo's original camera file stored beside its display copy, matching the web's `PhotoOriginal`.
public struct PhotoOriginal: Sendable, Hashable {
    public var id: String
    public var name: String
    public var mime: String
    public var size: Int64
    public var width: Int?
    public var height: Int?

    public init(id: String, name: String, mime: String, size: Int64, width: Int? = nil, height: Int? = nil) {
        self.id = id
        self.name = name
        self.mime = mime
        self.size = size
        self.width = width
        self.height = height
    }
}

/// Companion motion video clip of a Live Photo or Android Motion Photo.
public struct PhotoMotion: Sendable, Hashable {
    public var id: String
    public var mime: String
    public var size: Int64
    public var duration: Double?

    public init(id: String, mime: String, size: Int64, duration: Double? = nil) {
        self.id = id
        self.mime = mime
        self.size = size
        self.duration = duration
    }
}

/// Camera make/model/lens and exposure settings read from EXIF or video metadata.
public struct PhotoCamera: Sendable, Hashable {
    public var make: String?
    public var model: String?
    public var lens: String?
    public var f: Double?
    public var exposure: Double?
    public var iso: Int?
    public var focal: Double?
    public var focal35: Int?

    public init(
        make: String? = nil, model: String? = nil, lens: String? = nil,
        f: Double? = nil, exposure: Double? = nil, iso: Int? = nil, focal: Double? = nil, focal35: Int? = nil
    ) {
        self.make = make
        self.model = model
        self.lens = lens
        self.f = f
        self.exposure = exposure
        self.iso = iso
        self.focal = focal
        self.focal35 = focal35
    }

    public var isEmpty: Bool {
        make == nil && model == nil && lens == nil && f == nil && exposure == nil && iso == nil && focal == nil && focal35 == nil
    }
}

/// Metadata kept on a photo or video TipTap block (`taken`, `camera`, `original`, `favorite`, `motion`, `edited`).
public struct PhotoFacts: Sendable, Hashable {
    public var taken: String?
    public var camera: PhotoCamera?
    public var original: PhotoOriginal?
    public var favorite: Bool
    public var edited: String?
    public var edit: PhotoEdit?
    public var motion: PhotoMotion?
    public var width: Int?
    public var height: Int?
    /// An edited photo's size before its edits, to go back to.
    public var baseWidth: Int?
    public var baseHeight: Int?
    /// Where it was taken, in a block from before places were kept apart from the entry (2026-12-05).
    public var place: PhotoPlace?
    public var look: MediaLook?

    public init(
        taken: String? = nil, camera: PhotoCamera? = nil, original: PhotoOriginal? = nil,
        favorite: Bool = false, edited: String? = nil, edit: PhotoEdit? = nil, motion: PhotoMotion? = nil,
        width: Int? = nil, height: Int? = nil, look: MediaLook? = nil
    ) {
        self.taken = taken
        self.camera = camera
        self.original = original
        self.favorite = favorite
        self.edited = edited
        self.edit = edit
        self.motion = motion
        self.width = width
        self.height = height
        self.look = look
    }

    public var isEmpty: Bool {
        taken == nil && camera == nil && original == nil && !favorite && edited == nil && edit == nil && motion == nil && width == nil && height == nil && place == nil && look == nil
    }

    /// Live/Motion Photo clip only; animated stickers reuse `motion` for their `.tgs` file.
    public var livePhotoMotion: PhotoMotion? {
        guard let motion, look != .sticker, motion.mime != StickerFile.animationMime else { return nil }
        return motion
    }
}

extension Doc {
    public static func originalId(_ photoId: String) -> String { "\(photoId)-original" }
    public static func motionId(_ photoId: String) -> String { "\(photoId)-motion" }
    public static func displayPhotoId(_ photoId: String, facts: PhotoFacts?) -> String { facts?.edited ?? photoId }

    private static func cleanText(_ v: JSONValue?, max: Int = 120) -> String? {
        guard let s = v?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines), !s.isEmpty else { return nil }
        return String(s.prefix(max))
    }

    private static func positiveNum(_ v: JSONValue?) -> Double? {
        switch v {
        case .int(let i) where i > 0: Double(i)
        case .double(let d) where d.isFinite && d > 0: d
        default: nil
        }
    }

    private static func positiveInt(_ v: JSONValue?) -> Int? {
        guard let d = positiveNum(v), d <= 1_000_000_000 else { return nil }
        let n = Int(d.rounded())
        return n > 0 ? n : nil
    }

    private static func parseCamera(_ obj: JSONValue?) -> PhotoCamera? {
        guard case .object = obj else { return nil }
        let c = PhotoCamera(
            make: cleanText(obj?["make"]),
            model: cleanText(obj?["model"]),
            lens: cleanText(obj?["lens"]),
            f: positiveNum(obj?["f"]),
            exposure: positiveNum(obj?["exposure"]),
            iso: positiveInt(obj?["iso"]),
            focal: positiveNum(obj?["focal"]),
            focal35: positiveInt(obj?["focal35"])
        )
        return c.isEmpty ? nil : c
    }

    /// Parses `PhotoFacts` from a `photo` or `file` node's `attrs` object.
    public static func photoFacts(_ attrs: JSONValue) -> PhotoFacts {
        var facts = PhotoFacts()
        if let t = attrs["taken"]?.stringValue,
           t.wholeMatch(of: /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?([+-]\d{2}:\d{2}|Z)?/) != nil {
            facts.taken = t
        }
        facts.camera = parseCamera(attrs["camera"])
        if let o = attrs["original"], let oid = o["id"]?.stringValue, !oid.isEmpty,
           let size = o["size"]?.intValue, size > 0 {
            facts.original = PhotoOriginal(
                id: oid,
                name: cleanText(o["name"], max: 200) ?? "Photo",
                mime: cleanText(o["mime"], max: 100) ?? "application/octet-stream",
                size: size,
                width: positiveInt(o["width"]),
                height: positiveInt(o["height"])
            )
        }
        if attrs["favorite"]?.boolValue == true { facts.favorite = true }
        if let p = CardLocation(attrs["place"]),
           p.lat.isFinite, p.lng.isFinite, abs(p.lat) <= 90, abs(p.lng) <= 180 {
            facts.place = PhotoPlace(lat: p.lat, lng: p.lng)
        }
        if let ed = cleanText(attrs["edited"], max: 120) { facts.edited = ed }
        if let eObj = attrs["edit"] { facts.edit = PhotoEdit.parse(eObj) }
        if let m = attrs["motion"], let mid = m["id"]?.stringValue, !mid.isEmpty,
           let size = m["size"]?.intValue, size > 0 {
            facts.motion = PhotoMotion(
                id: mid,
                mime: cleanText(m["mime"], max: 100) ?? "video/mp4",
                size: size,
                duration: positiveNum(m["duration"])
            )
        }
        facts.width = positiveInt(attrs["width"])
        facts.height = positiveInt(attrs["height"])
        facts.baseWidth = positiveInt(attrs["baseWidth"])
        facts.baseHeight = positiveInt(attrs["baseHeight"])
        facts.look = attrs["look"]?.stringValue.flatMap(MediaLook.init(rawValue:))
        return facts
    }

    /// Map of media ID -> `PhotoFacts` across a TipTap document (photos and videos).
    public static func mediaFacts(_ content: JSONValue) -> [String: PhotoFacts] {
        var out: [String: PhotoFacts] = [:]
        walk(content) { n in
            let t = n["type"]?.stringValue
            guard (t == "photo" || t == "file"), let a = n["attrs"], let id = a["id"]?.stringValue, !id.isEmpty else { return }
            if t == "file", !(a["mime"]?.stringValue?.hasPrefix("video/") ?? false) { return }
            let f = photoFacts(a)
            if !f.isEmpty { out[id] = f }
        }
        return out
    }

    /// Looks up `PhotoFacts` for a media ID across a card's front and extra pages.
    public static func mediaFacts(in card: Card, id: String) -> PhotoFacts? {
        for page in [card.content] + card.morePages {
            if let f = mediaFacts(page)[id] { return f }
        }
        return nil
    }
}

/// Human-readable formatting for a photo's EXIF/camera details and date taken, matching `photoInfo.ts`.
public enum PhotoInfo {
    public static func exposureLabel(_ seconds: Double) -> String {
        guard seconds.isFinite, seconds > 0 else { return "" }
        if seconds >= 1 {
            let clamped = min(seconds, 1_000_000)
            let rounded = (clamped * 10).rounded() / 10
            return rounded.truncatingRemainder(dividingBy: 1) == 0 ? "\(Int(rounded)) s" : "\(rounded) s"
        }
        let inv = (1 / seconds).rounded()
        guard inv.isFinite, inv >= 1, inv <= 1_000_000 else { return "" }
        return "1/\(Int(inv)) s"
    }

    public static func megapixels(width: Int, height: Int) -> String {
        guard width > 0, height > 0 else { return "0 MP" }
        let mp = (Double(width) * Double(height)) / 1_000_000.0
        guard mp.isFinite, mp >= 0 else { return "0 MP" }
        if mp < 100 {
            let r = (mp * 10).rounded() / 10
            return r.truncatingRemainder(dividingBy: 1) == 0 ? "\(Int(r)) MP" : "\(r) MP"
        }
        return "\(Int(min(mp.rounded(), 1_000_000_000))) MP"
    }

    public static func cameraName(_ camera: PhotoCamera) -> String? {
        let make = camera.make?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let model = camera.model?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if make.isEmpty && model.isEmpty { return nil }
        if model.isEmpty { return make }
        if make.isEmpty || model.lowercased().hasPrefix(make.lowercased()) { return model }
        return "\(make) \(model)"
    }

    public static func exposureLine(_ camera: PhotoCamera) -> String {
        var parts: [String] = []
        if let f = camera.f, f.isFinite, f > 0, f <= 10_000 {
            let r = (f * 10).rounded() / 10
            parts.append("ƒ/\(r.truncatingRemainder(dividingBy: 1) == 0 ? "\(Int(r))" : "\(r)")")
        }
        if let e = camera.exposure {
            let label = exposureLabel(e)
            if !label.isEmpty { parts.append(label) }
        }
        if let iso = camera.iso { parts.append("ISO \(iso)") }
        if let focal = camera.focal, focal.isFinite, focal > 0, focal <= 100_000 {
            let r = (focal * 10).rounded() / 10
            let s = r.truncatingRemainder(dividingBy: 1) == 0 ? "\(Int(r))" : "\(r)"
            if let f35 = camera.focal35, f35 != Int(focal.rounded()) {
                parts.append("\(s) mm (\(f35) mm)")
            } else {
                parts.append("\(s) mm")
            }
        }
        return parts.joined(separator: " · ")
    }

    /// Parses a `taken` ISO timestamp into epoch ms (using camera clock or local zone if zone omitted).
    /// By hand: the Photos page reads every photo's, and Foundation's parsers take far longer.
    public static func parseTakenMs(_ taken: String) -> Int64? {
        let c = Array(taken.utf8)
        func number(_ from: Int, _ count: Int) -> Int? {
            guard from + count <= c.count else { return nil }
            var n = 0
            for d in c[from..<from + count] {
                guard d >= 48, d <= 57 else { return nil }
                n = n * 10 + Int(d - 48)
            }
            return n
        }
        func has(_ mark: Character, _ i: Int) -> Bool { i < c.count && c[i] == mark.asciiValue }
        guard let year = number(0, 4), has("-", 4), let month = number(5, 2), has("-", 7), let day = number(8, 2), has("T", 10),
              let hour = number(11, 2), has(":", 13), let minute = number(14, 2),
              (1...12).contains(month), (1...31).contains(day), hour < 24, minute < 60 else { return nil }
        var i = 16, second = 0
        if has(":", i) {
            guard let s = number(i + 1, 2), s < 61 else { return nil }
            second = s
            i += 3
            if has(".", i) {
                i += 1
                while i < c.count, c[i] >= 48, c[i] <= 57 { i += 1 }
            }
        }
        if i == c.count {
            // No zone: parse on device's local wall clock.
            guard let d = Calendar.current.date(from: DateComponents(year: year, month: month, day: day, hour: hour, minute: minute, second: second)) else { return nil }
            return Int64(d.timeIntervalSince1970 * 1000)
        }
        var offset = 0
        if has("Z", i) {
            guard i + 1 == c.count else { return nil }
        } else {
            guard has("+", i) || has("-", i), let h = number(i + 1, 2) else { return nil }
            let at = has(":", i + 3) ? i + 4 : i + 3
            guard let m = number(at, 2), at + 2 == c.count else { return nil }
            offset = (h * 60 + m) * (has("-", i) ? -1 : 1)
        }
        // Days since 1970, counting years from March so a leap day comes last.
        let y = month > 2 ? year : year - 1
        let era = y / 400, yoe = y - era * 400
        let doy = (153 * (month + (month > 2 ? -3 : 9)) + 2) / 5 + day - 1
        let days = era * 146_097 + yoe * 365 + yoe / 4 - yoe / 100 + doy - 719_468
        return Int64(((days * 24 + hour) * 60 + minute - offset) * 60 + second) * 1000
    }

    /// When it was taken, on the camera's clock wherever it was.
    public static func takenLabel(_ taken: String, locale: Locale = .current) -> (day: String, time: String, zone: String?)? {
        guard let m = taken.wholeMatch(of: /(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::\d{2})?([+-]\d{2}:\d{2}|Z)?/) else { return nil }
        var comps = DateComponents()
        comps.year = Int(m.1); comps.month = Int(m.2); comps.day = Int(m.3)
        comps.hour = Int(m.4); comps.minute = Int(m.5)
        guard let wall = Calendar.current.date(from: comps) else { return nil }
        let day = wall.formatted(Date.FormatStyle(locale: locale).weekday(.wide).month(.wide).day().year())
        let time = wall.formatted(Date.FormatStyle(locale: locale).hour().minute())
        var zone: String? = nil
        if let rawZone = m.6 {
            let z = String(rawZone)
            if z == "Z" || z == "+00:00" || z == "-00:00" {
                zone = "GMT"
            } else if let zm = z.wholeMatch(of: /([+-])(\d{2}):(\d{2})/) {
                let h = Int(zm.2) ?? 0
                zone = zm.3 == "00" ? "GMT\(zm.1)\(h)" : "GMT\(zm.1)\(h):\(zm.3)"
            }
        }
        return (day, time, zone)
    }

    /// Local timezone offset formatted as `+HH:MM` / `-HH:MM`.
    public static func localOffset(_ date: Date = Date()) -> String {
        let mins = TimeZone.current.secondsFromGMT(for: date) / 60
        let sign = mins >= 0 ? "+" : "-"
        let absMins = abs(mins)
        return String(format: "%@%02d:%02d", sign, absMins / 60, absMins % 60)
    }

    /// Splits a `taken` timestamp (or fallback ms) into editable `date` (`YYYY-MM-DD`), `time` (`HH:MM`), and `zone`.
    public static func parseTakenFields(_ taken: String?, fallbackMs: Int64? = nil) -> (date: String, time: String, zone: String) {
        if let taken, let m = taken.wholeMatch(of: /(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})(?::\d{2})?([+-]\d{2}:\d{2}|Z)?/) {
            return (String(m.1), String(m.2), m.3.map(String.init) ?? "")
        }
        let d = fallbackMs.map { Date(ms: $0) } ?? Date()
        let c = Calendar.current.dateComponents([.year, .month, .day, .hour, .minute], from: d)
        return (
            String(format: "%04d-%02d-%02d", c.year ?? 2026, c.month ?? 1, c.day ?? 1),
            String(format: "%02d:%02d", c.hour ?? 12, c.minute ?? 0),
            localOffset(d)
        )
    }

    /// Formats editable date/time/zone fields back into a valid `taken` ISO string, or nil if invalid.
    public static func formatTakenFields(date: String, time: String, zone: String = "") -> String? {
        let d = date.trimmingCharacters(in: .whitespacesAndNewlines)
        let tRaw = time.trimmingCharacters(in: .whitespacesAndNewlines)
        let t = String((tRaw.isEmpty ? "12:00" : tRaw).prefix(5))
        guard DateKey.isKey(d), TimeKey.isKey(t) else { return nil }
        let z = zone.wholeMatch(of: /[+-]\d{2}:\d{2}|Z/) != nil ? zone : ""
        let out = "\(d)T\(t):00\(z)"
        return parseTakenMs(out) != nil ? out : nil
    }

    /// The day and moment a photo/video was shot: its `taken` date if valid, otherwise its entry's creation date.
    public static func shotAt(facts: PhotoFacts?, card: Card) -> (day: String, at: Int64) {
        if let taken = facts?.taken, let ms = parseTakenMs(taken) {
            return (String(taken.prefix(10)), ms)
        }
        return (Stream.entryDay(card), card.createdAt)
    }

    /// Formats a byte count cleanly ("2.4 MB", "412 KB").
    public static func fileSize(_ bytes: Int64) -> String {
        if bytes < 1024 { return "\(bytes) B" }
        let kb = Double(bytes) / 1024.0
        if kb < 1024 { return "\(Int(kb.rounded())) KB" }
        let mb = kb / 1024.0
        if mb < 1024 { return String(format: "%.1f MB", mb) }
        return String(format: "%.2f GB", mb / 1024.0)
    }
}

/// Pure media entry helpers, matching the web's `mediaEntry.ts` and `mediaPatch.ts`.
public enum MediaEntry {
    public static let validKinds: Set<String> = ["photo", "video", "audio", "file"]
    private static let maxCaptionChars = 280
    private static let maxCaptionParagraphs = 2

    private static func nodeMediaKind(_ node: JSONValue) -> String? {
        guard let t = node["type"]?.stringValue, let id = node["attrs"]?["id"]?.stringValue, !id.isEmpty else { return nil }
        if t == "photo" { return "photo" }
        if t == "file" {
            let mime = node["attrs"]?["mime"]?.stringValue ?? ""
            if mime.hasPrefix("video/") { return "video" }
            if mime.hasPrefix("audio/") { return "audio" }
            return "file"
        }
        return nil
    }

    private static func paragraphText(_ node: JSONValue) -> String {
        var parts: [String] = []
        func visit(_ n: JSONValue) {
            if n["type"]?.stringValue == "text", let t = n["text"]?.stringValue { parts.append(t) }
            else if n["type"]?.stringValue == "hardBreak" { parts.append("\n") }
            for child in n["content"]?.arrayValue ?? [] { visit(child) }
        }
        visit(node)
        return parts.joined().trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private static func hasCardLink(_ node: JSONValue) -> Bool {
        if node["type"]?.stringValue == "cardLink" { return true }
        return (node["content"]?.arrayValue ?? []).contains(where: hasCardLink)
    }

    public static func detectPureMediaKind(_ content: JSONValue, title: String = "", pages: [JSONValue] = []) -> String? {
        if !title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || !pages.isEmpty { return nil }
        let blocks = content["content"]?.arrayValue ?? []
        var kind: String?
        var attachments = 0
        var captionParas = 0
        var captionChars = 0
        for block in blocks {
            if let k = nodeMediaKind(block) {
                attachments += 1
                if attachments > 1 { return nil }
                kind = k
                continue
            }
            guard block["type"]?.stringValue == "paragraph", !hasCardLink(block) else { return nil }
            let text = paragraphText(block)
            if text.isEmpty { continue }
            captionParas += 1
            captionChars += text.count
            if captionParas > maxCaptionParagraphs || captionChars > maxCaptionChars { return nil }
        }
        return attachments == 1 ? kind : nil
    }

    public static func mediaKind(of card: Card) -> String? {
        guard card.type == .note, card.stack == nil, !card.template, !card.viewOnce else { return nil }
        let kind = detectPureMediaKind(card.content, title: card.title, pages: card.morePages)
        if let m = card.media, validKinds.contains(m) { return kind }
        // One saved before entries said what they were (2026-12-06), or edited back down to it, is one too when it's
        // an attachment alone, without a word: otherwise it shows as an empty bubble over its attachment.
        let alone = (card.content["content"]?.arrayValue ?? []).allSatisfy { nodeMediaKind($0) != nil || paragraphText($0).isEmpty }
        return alone ? kind : nil
    }

    public static func isPureMedia(_ card: Card) -> Bool { mediaKind(of: card) != nil }

    public static func mediaCaption(_ card: Card) -> String {
        (card.content["content"]?.arrayValue ?? [])
            .filter { $0["type"]?.stringValue == "paragraph" }
            .map(paragraphText)
            .filter { !$0.isEmpty }
            .joined(separator: "\n")
    }

    public static func captionParagraph(_ caption: String) -> JSONValue? {
        let trimmed = caption.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        let lines = trimmed.replacingOccurrences(of: "\r\n", with: "\n").components(separatedBy: "\n")
        var content: [JSONValue] = []
        for (i, line) in lines.enumerated() {
            if i > 0 { content.append(["type": "hardBreak"]) }
            if !line.isEmpty { content.append(["type": "text", "text": .string(line)]) }
        }
        return content.isEmpty ? nil : ["type": "paragraph", "content": .array(content)]
    }

    /// Updates or removes the caption paragraph on a pure media entry.
    public static func withMediaCaption(_ card: Card, caption: String) -> JSONValue? {
        guard isPureMedia(card) else { return nil }
        let trimmed = caption.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed == mediaCaption(card) { return nil }
        guard let mediaBlock = (card.content["content"]?.arrayValue ?? []).first(where: { nodeMediaKind($0) != nil }) else { return nil }
        if let para = captionParagraph(trimmed) {
            return ["type": "doc", "content": [mediaBlock, para]]
        }
        return ["type": "doc", "content": [mediaBlock]]
    }

    private static func findMediaAlt(_ node: JSONValue, mediaId: String) -> String? {
        let t = node["type"]?.stringValue
        if (t == "photo" || t == "file"), node["attrs"]?["id"]?.stringValue == mediaId {
            return node["attrs"]?["alt"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        }
        for child in node["content"]?.arrayValue ?? [] {
            if let found = findMediaAlt(child, mediaId: mediaId) { return found }
        }
        return nil
    }

    /// Reads the caption for a specific photo/video: the pure media entry's caption, or the block's `alt` inside a note.
    public static func photoCaption(in card: Card, mediaId: String) -> String {
        if isPureMedia(card) { return mediaCaption(card) }
        for doc in [card.content] + card.morePages {
            if let found = findMediaAlt(doc, mediaId: mediaId) { return found }
        }
        return ""
    }

    /// Checks whether a composer document is empty or holds only a short plain caption (at most 2 paragraphs, 280 chars).
    public static func extractShortCaption(_ doc: JSONValue) -> String? {
        let blocks = doc["content"]?.arrayValue ?? []
        var lines: [String] = []
        var chars = 0
        for block in blocks {
            guard block["type"]?.stringValue == "paragraph", !hasCardLink(block) else { return nil }
            if (block["content"]?.arrayValue ?? []).contains(where: { nodeMediaKind($0) != nil }) { return nil }
            let text = paragraphText(block)
            if text.isEmpty { continue }
            lines.append(text)
            chars += text.count
            if lines.count > maxCaptionParagraphs || chars > maxCaptionChars { return nil }
        }
        return lines.joined(separator: "\n")
    }

    /// Groups consecutive stream items on the same day sharing a `batch` ID (same vault and author) into a collage unit.
    public enum StreamUnit: Identifiable {
        case single(StreamItem)
        case batch(id: String, items: [StreamItem])

        public var id: String {
            switch self {
            case .single(let item): item.id
            case .batch(let id, let items): "batch:\(id):\(items.first?.id ?? "")"
            }
        }
    }

    public static func groupBatches(_ items: [StreamItem]) -> [StreamUnit] {
        var units: [StreamUnit] = []
        var i = 0
        while i < items.count {
            let item = items[i]
            let kind = mediaKind(of: item.card)
            if let batch = item.card.batch, !batch.isEmpty, (kind == "photo" || kind == "video") {
                var run = [item]
                var j = i + 1
                while j < items.count {
                    let next = items[j]
                    let nk = mediaKind(of: next.card)
                    if next.card.batch == batch, (nk == "photo" || nk == "video"),
                       next.card.vaultId == item.card.vaultId, next.card.author?.id == item.card.author?.id {
                        run.append(next)
                        j += 1
                    } else {
                        break
                    }
                }
                if run.count > 1 {
                    units.append(.batch(id: batch, items: run))
                    i = j
                    continue
                }
            }
            units.append(.single(item))
            i += 1
        }
        return units
    }
}

/// Non-destructive TipTap attribute patching for photo and video blocks, matching `mediaPatch.ts`.
public enum MediaPatch {
    private static func patchDoc(_ node: JSONValue, mediaId: String, patch: [String: JSONValue?]) -> (node: JSONValue, changed: Bool) {
        guard case .object(var obj) = node else { return (node, false) }
        let t = obj["type"]?.stringValue
        if (t == "photo" || t == "file"), obj["attrs"]?["id"]?.stringValue == mediaId {
            var attrs = obj["attrs"]?.objectValue ?? [:]
            var changed = false
            for (k, v) in patch {
                let remove = v == nil || v == .null || v == .bool(false)
                if remove {
                    if let prev = attrs[k], prev != .null, prev != .bool(false) {
                        attrs.removeValue(forKey: k)
                        changed = true
                    } else if attrs[k] != nil {
                        attrs.removeValue(forKey: k)
                    }
                } else if let val = v, attrs[k] != val {
                    attrs[k] = val
                    changed = true
                }
            }
            if changed {
                obj["attrs"] = .object(attrs)
                return (.object(obj), true)
            }
            return (node, false)
        }
        guard case .array(let children) = obj["content"], !children.isEmpty else { return (node, false) }
        var changed = false
        let nextChildren = children.map { child -> JSONValue in
            let res = patchDoc(child, mediaId: mediaId, patch: patch)
            if res.changed { changed = true }
            return res.node
        }
        if changed {
            obj["content"] = .array(nextChildren)
            return (.object(obj), true)
        }
        return (node, false)
    }

    /// Patches `attrs` on any matching `photo` or `file` block across a card's front and extra pages in place.
    /// Keys mapped to `nil`, `.null`, or `.bool(false)` are removed so TipTap JSON stays compact.
    @discardableResult
    public static func apply(to card: inout Card, mediaId: String, patch: [String: JSONValue?]) -> Bool {
        let front = patchDoc(card.content, mediaId: mediaId, patch: patch)
        if front.changed { card.content = front.node }
        let pages = card.morePages
        var pagesChanged = false
        let nextPages = pages.map { page -> JSONValue in
            let res = patchDoc(page, mediaId: mediaId, patch: patch)
            if res.changed { pagesChanged = true }
            return res.node
        }
        if pagesChanged {
            card.payload["pages"] = .array(nextPages)
            card.payload.removeValue(forKey: "back")
        }
        return front.changed || pagesChanged
    }
}

/// Normalized crop rectangle (`0...1`) in post-rotate, post-flip photo space, matching `photoEdit.ts`.
public struct PhotoCrop: Sendable, Hashable, Codable {
    public var x: Double
    public var y: Double
    public var w: Double
    public var h: Double

    public static let full = PhotoCrop(x: 0, y: 0, w: 1, h: 1)
    private static let minCrop = 0.05
    /// Minimum normalized width/height enforced during interactive drag/resize (matches Web `PhotoEditor.tsx`).
    public static let interactiveMinCrop = 0.08

    public enum CropHandle: String, Sendable, Hashable, CaseIterable {
        case move, nw, ne, sw, se
    }

    public init(x: Double, y: Double, w: Double, h: Double) {
        self.x = x; self.y = y; self.w = w; self.h = h
    }

    public var normalized: PhotoCrop? {
        guard x.isFinite && y.isFinite && w.isFinite && h.isFinite else { return nil }
        let r4: (Double) -> Double = { ($0 * 10_000).rounded() / 10_000 }
        let nx = min(max(r4(x), 0), 1 - Self.minCrop)
        let ny = min(max(r4(y), 0), 1 - Self.minCrop)
        let nw = min(max(r4(w), Self.minCrop), 1 - nx)
        let nh = min(max(r4(h), Self.minCrop), 1 - ny)
        if nx <= 0.001 && ny <= 0.001 && nw >= 0.999 && nh >= 0.999 { return nil }
        return PhotoCrop(x: nx, y: ny, w: nw, h: nh)
    }

    /// Computes a new normalized crop box after dragging the crop body (`move`) or a corner handle (`nw`/`ne`/`sw`/`se`),
    /// optionally locked to `lockedAspect` (width/height in pixel space, keeping the opposite corner anchored).
    public func applyingDrag(
        handle: CropHandle,
        dx: Double,
        dy: Double,
        imageAspect: Double,
        lockedAspect: Double? = nil
    ) -> PhotoCrop {
        guard dx.isFinite, dy.isFinite else { return self }
        let safeImageAspect = (imageAspect.isFinite && imageAspect > 0) ? imageAspect : 1.0
        let minEdge = Self.interactiveMinCrop
        let r4: (Double) -> Double = { ($0 * 10_000).rounded() / 10_000 }
        let clamp: (Double, Double, Double) -> Double = { v, lo, hi in min(max(v, lo), hi) }

        if handle == .move {
            let nx = clamp(x + dx, 0, max(0, 1 - w))
            let ny = clamp(y + dy, 0, max(0, 1 - h))
            return PhotoCrop(x: r4(nx), y: r4(ny), w: r4(w), h: r4(h))
        }

        var left = x
        var right = x + w
        var top = y
        var bottom = y + h

        if handle == .nw || handle == .sw {
            left = clamp(x + dx, 0, max(0, right - minEdge))
        }
        if handle == .ne || handle == .se {
            right = clamp(x + w + dx, min(1, left + minEdge), 1)
        }
        if handle == .nw || handle == .ne {
            top = clamp(y + dy, 0, max(0, bottom - minEdge))
        }
        if handle == .sw || handle == .se {
            bottom = clamp(y + h + dy, min(1, top + minEdge), 1)
        }

        var nw = right - left
        var nh = bottom - top

        if let target = lockedAspect, target.isFinite, target > 0 {
            let maxW: Double = (handle == .nw || handle == .sw) ? max(minEdge, right) : max(minEdge, 1 - left)
            let maxH: Double = (handle == .nw || handle == .ne) ? max(minEdge, bottom) : max(minEdge, 1 - top)
            if abs(dx) >= abs(dy) {
                let desiredH = (nw * safeImageAspect) / target
                nh = clamp(desiredH, minEdge, maxH)
                nw = (nh * target) / safeImageAspect
            } else {
                let desiredW = (nh * target) / safeImageAspect
                nw = clamp(desiredW, minEdge, maxW)
                nh = (nw * safeImageAspect) / target
            }

            if nw > maxW {
                nw = maxW
                nh = (nw * safeImageAspect) / target
            }
            if nh > maxH {
                nh = maxH
                nw = (nh * target) / safeImageAspect
            }

            if handle == .nw || handle == .ne {
                top = bottom - nh
            }
            if handle == .nw || handle == .sw {
                left = right - nw
            }

            if left < 0 {
                left = 0
                nw = min(nw, right)
                nh = (nw * safeImageAspect) / target
                if handle == .nw { top = bottom - nh }
            } else if left + nw > 1 {
                nw = max(0, 1 - left)
                nh = (nw * safeImageAspect) / target
                if handle == .ne { top = bottom - nh }
            }
            top = clamp(top, 0, max(0, 1 - nh))
            left = clamp(left, 0, max(0, 1 - nw))
        }

        return PhotoCrop(
            x: clamp(r4(left), 0, 1 - Self.minCrop),
            y: clamp(r4(top), 0, 1 - Self.minCrop),
            w: clamp(r4(nw), Self.minCrop, 1 - clamp(r4(left), 0, 1 - Self.minCrop)),
            h: clamp(r4(nh), Self.minCrop, 1 - clamp(r4(top), 0, 1 - Self.minCrop))
        )
    }

    public static func forAspect(imageAspect: Double, targetAspect: Double) -> PhotoCrop {
        guard imageAspect.isFinite, targetAspect.isFinite, imageAspect > 0, targetAspect > 0 else { return .full }
        if abs(imageAspect - targetAspect) / max(imageAspect, targetAspect) < 0.005 { return .full }
        let r4: (Double) -> Double = { ($0 * 10_000).rounded() / 10_000 }
        if targetAspect > imageAspect {
            let h = min(max(r4(imageAspect / targetAspect), minCrop), 1)
            return PhotoCrop(x: 0, y: r4((1 - h) / 2), w: 1, h: h)
        }
        let w = min(max(r4(targetAspect / imageAspect), minCrop), 1)
        return PhotoCrop(x: r4((1 - w) / 2), y: 0, w: w, h: 1)
    }

    public var json: JSONValue {
        ["x": .double(x), "y": .double(y), "w": .double(w), "h": .double(h)]
    }

    public static func parse(_ v: JSONValue?) -> PhotoCrop? {
        guard let v else { return nil }
        func num(_ k: String) -> Double? {
            switch v[k] {
            case .int(let i): Double(i)
            case .double(let d): d
            default: nil
            }
        }
        guard let x = num("x"), let y = num("y"), let w = num("w"), let h = num("h") else { return nil }
        return PhotoCrop(x: x, y: y, w: w, h: h).normalized
    }
}

/// Non-destructive photo edit parameters stored on a photo block, matching `photoEdit.ts`.
public struct PhotoEdit: Sendable, Hashable, Codable {
    public var rotate: Int? // 90, 180, 270
    public var flipH: Bool
    public var crop: PhotoCrop?
    public var brightness: Int
    public var contrast: Int
    public var saturation: Int
    public var warmth: Int

    public init(rotate: Int? = nil, flipH: Bool = false, crop: PhotoCrop? = nil, brightness: Int = 0, contrast: Int = 0, saturation: Int = 0, warmth: Int = 0) {
        self.rotate = rotate
        self.flipH = flipH
        self.crop = crop
        self.brightness = brightness
        self.contrast = contrast
        self.saturation = saturation
        self.warmth = warmth
    }

    public var normalized: PhotoEdit? {
        let r = (rotate == 90 || rotate == 180 || rotate == 270) ? rotate : nil
        let c = crop?.normalized
        let b = min(max(brightness, -100), 100)
        let co = min(max(contrast, -100), 100)
        let s = min(max(saturation, -100), 100)
        let w = min(max(warmth, -100), 100)
        if r == nil && !flipH && c == nil && b == 0 && co == 0 && s == 0 && w == 0 { return nil }
        return PhotoEdit(rotate: r, flipH: flipH, crop: c, brightness: b, contrast: co, saturation: s, warmth: w)
    }

    public var isEmpty: Bool { normalized == nil }

    public static func rotateBy(_ current: Int?, delta: Int) -> Int? {
        let next = ((((current ?? 0) + delta) % 360) + 360) % 360
        return (next == 90 || next == 180 || next == 270) ? next : nil
    }

    public var json: JSONValue? {
        guard let n = normalized else { return nil }
        var o: [String: JSONValue] = [:]
        if let r = n.rotate { o["rotate"] = .int(Int64(r)) }
        if n.flipH { o["flipH"] = .bool(true) }
        if let c = n.crop { o["crop"] = c.json }
        if n.brightness != 0 { o["brightness"] = .int(Int64(n.brightness)) }
        if n.contrast != 0 { o["contrast"] = .int(Int64(n.contrast)) }
        if n.saturation != 0 { o["saturation"] = .int(Int64(n.saturation)) }
        if n.warmth != 0 { o["warmth"] = .int(Int64(n.warmth)) }
        return .object(o)
    }

    public static func parse(_ v: JSONValue?) -> PhotoEdit? {
        guard case .object = v else { return nil }
        func intVal(_ k: String) -> Int {
            switch v?[k] {
            case .int(let i): Int(max(-1000, min(1000, i)))
            case .double(let d) where d.isFinite: Int(max(-1000.0, min(1000.0, d.rounded())))
            default: 0
            }
        }
        let rot = intVal("rotate")
        return PhotoEdit(
            rotate: (rot == 90 || rot == 180 || rot == 270) ? rot : nil,
            flipH: v?["flipH"]?.boolValue == true,
            crop: PhotoCrop.parse(v?["crop"]),
            brightness: intVal("brightness"),
            contrast: intVal("contrast"),
            saturation: intVal("saturation"),
            warmth: intVal("warmth")
        ).normalized
    }
}

/// Curated photo memory, "On this day" from previous years or a trip, matching `memories.ts`.
public struct PhotoMemory<T>: Identifiable {
    public let id: String
    public let title: String
    public let subtitle: String
    public let cover: T
    public let items: [T]
    /// A trip away from home, rather than this day in another year.
    public let isTrip: Bool

    public init(id: String, title: String, subtitle: String, cover: T, items: [T], isTrip: Bool = false) {
        self.id = id; self.title = title; self.subtitle = subtitle; self.cover = cover; self.items = items; self.isTrip = isTrip
    }
}

public enum PhotoMemories {
    public static func buildOnThisDay<T>(
        items: [T],
        today: String,
        dayOf: (T) -> String,
        isVideo: (T) -> Bool,
        isFavorite: (T) -> Bool
    ) -> [PhotoMemory<T>] {
        guard !items.isEmpty, DateKey.isKey(today), let todayYear = Int(today.prefix(4)) else { return [] }
        let mmdd = String(today.dropFirst(5))
        var byYear: [Int: [T]] = [:]
        for item in items {
            let day = dayOf(item)
            guard day.count >= 10, String(day.dropFirst(5).prefix(5)) == mmdd, let y = Int(day.prefix(4)), y < todayYear else { continue }
            byYear[y, default: []].append(item)
        }
        return byYear.keys.sorted(by: >).compactMap { year in
            guard let list = byYear[year], let first = list.first else { return nil }
            let ago = todayYear - year
            let title = ago == 1 ? "1 year ago" : "\(ago) years ago"
            let cover = pickCover(list, isVideo: isVideo, isFavorite: isFavorite) ?? first
            let countStr = summary(list, isVideo: isVideo)
            let dateStr = DateKey.date("\(year)-\(mmdd)")?.formatted(.dateTime.month(.abbreviated).day().year()) ?? "\(year)-\(mmdd)"
            return PhotoMemory(id: "on-this-day:\(year)", title: title, subtitle: "\(dateStr) · \(countStr)", cover: cover, items: list)
        }
    }

    private static func pickCover<T>(_ items: [T], isVideo: (T) -> Bool, isFavorite: (T) -> Bool) -> T? {
        items.first { isFavorite($0) && !isVideo($0) } ?? items.first { !isVideo($0) } ?? items.first
    }

    private static func summary<T>(_ items: [T], isVideo: (T) -> Bool) -> String {
        let videos = items.filter(isVideo).count, photos = items.count - videos
        let said = [photos > 0 ? (photos == 1 ? "1 photo" : "\(photos) photos") : nil, videos > 0 ? (videos == 1 ? "1 video" : "\(videos) videos") : nil]
        return said.compactMap(\.self).joined(separator: ", ")
    }

    /// Home, from the densest half-degree square (about 55 km) of places: at least 6 places, a quarter of them there.
    public static func estimateHome(_ points: [PhotoPlace]) -> PhotoPlace? {
        let valid = points.filter { $0.lat.isFinite && $0.lng.isFinite && abs($0.lat) <= 90 && abs($0.lng) <= 180 }
        guard valid.count >= 6 else { return nil }
        let squares = Dictionary(grouping: valid) { [Int(($0.lat * 2).rounded()), Int(($0.lng * 2).rounded())] }
        guard let best = squares.values.max(by: { $0.count < $1.count }), best.count >= max(3, Int((Double(valid.count) * 0.25).rounded(.up))) else { return nil }
        let n = Double(best.count)
        return PhotoPlace(lat: best.reduce(0) { $0 + $1.lat } / n, lng: best.reduce(0) { $0 + $1.lng } / n)
    }

    /// Trips: photos taken over 60 km from home, each within four days and 350 km of the one before, newest trip first.
    public static func buildTrips<T>(
        items: [T], today: String, shotAt: (T) -> (day: String, at: Int64), placeOf: (T) -> PhotoPlace?,
        isVideo: (T) -> Bool, isFavorite: (T) -> Bool, idOf: (T) -> String, gazetteer: Gazetteer?
    ) -> [PhotoMemory<T>] {
        let located = items.compactMap { item in placeOf(item).map { (item: item, shot: shotAt(item), place: $0) } }
        guard located.count >= 2, let year = Int(today.prefix(4)) else { return [] }
        let home = estimateHome(located.map(\.place))
        let away = located.filter { x in home.map { Gazetteer.km($0, x.place) > 60 } ?? true }.sorted { $0.shot.at < $1.shot.at }
        var trips: [[(item: T, shot: (day: String, at: Int64), place: PhotoPlace)]] = []
        for x in away {
            if let prev = trips.last?.last, x.shot.at - prev.shot.at <= 4 * 86_400_000, Gazetteer.km(prev.place, x.place) <= 350 {
                trips[trips.count - 1].append(x)
            } else {
                trips.append([x])
            }
        }
        return trips.filter { $0.count >= 2 }.sorted { $0.last!.shot.at > $1.last!.shot.at }.map { trip in
            let list = Array(trip.reversed().map(\.item))
            let days = trip.map(\.shot.day)
            return PhotoMemory(
                id: "trip:\(days[0]):\(idOf(trip[0].item))", title: tripName(trip.map(\.place), gazetteer),
                subtitle: "\(dayRange(days[0], days[days.count - 1], thisYear: year)) · \(summary(list, isVideo: isVideo))",
                cover: pickCover(list, isVideo: isVideo, isFavorite: isFavorite)!, items: list, isTrip: true
            )
        }
    }

    private static func tripName(_ places: [PhotoPlace], _ gazetteer: Gazetteer?) -> String {
        guard let gazetteer else { return "Trip" }
        var counts: [(town: Town, count: Int)] = []
        for town in places.compactMap({ gazetteer.city($0) }) {
            if let i = counts.firstIndex(where: { $0.town.name == town.name && $0.town.country == town.country }) { counts[i].count += 1 } else { counts.append((town, 1)) }
        }
        let top = counts.enumerated().sorted { $0.element.count != $1.element.count ? $0.element.count > $1.element.count : $0.offset < $1.offset }.map(\.element)
        guard let first = top.first else { return "Trip" }
        if top.count >= 2, top[1].count >= max(2, Int((Double(first.count) * 0.4).rounded(.up))) { return "\(first.town.name) & \(top[1].town.name)" }
        return "Trip to \(first.town.name)"
    }

    private static func dayRange(_ first: String, _ last: String, thisYear: Int) -> String {
        guard let a = DateKey.date(first), let b = DateKey.date(last) else { return first }
        let sameYear = first.prefix(4) == last.prefix(4)
        let showYear = !sameYear || Int(first.prefix(4)) != thisYear
        let short = Date.FormatStyle.dateTime.month(.abbreviated).day()
        let end = showYear ? b.formatted(short.year()) : b.formatted(short)
        if first == last { return end }
        return "\(sameYear ? a.formatted(short) : a.formatted(short.year())) – \(end)"
    }
}

/// Photo Stacks burst grouping (20s shot-time debounce + Top-pick scoring), matching `photoStacks.ts`.
public struct PhotoStackSlot<T>: Identifiable {
    public let id: String
    public let top: T
    public let items: [T]
    public let stackKey: String?

    public init(id: String, top: T, items: [T], stackKey: String? = nil) {
        self.id = id; self.top = top; self.items = items; self.stackKey = stackKey
    }
}

public enum PhotoStacks {
    public static let debounceMs: Int64 = 20_000

    public static func stackKeyOf(_ ids: [String]) -> String {
        ids.sorted().joined(separator: "|")
    }

    public static func topPickScore(_ facts: PhotoFacts?) -> Int {
        var score = 0
        if facts?.favorite == true { score += 10_000 }
        if facts?.edit != nil { score += 5_000 }
        if facts?.motion != nil { score += 2_000 }
        if facts?.original != nil { score += 1_500 }
        let w = max(0, facts?.original?.width ?? facts?.width ?? 0)
        let h = max(0, facts?.original?.height ?? facts?.height ?? 0)
        let mpScore = (Double(w) * Double(h)) / 100_000.0
        if mpScore.isFinite && mpScore > 0 {
            score += Int(min(500.0, mpScore))
        }
        return score
    }

    /// The photos taken within the window of another one, a day's at a time: the only ones worth looking at.
    public static func burstCandidates<T>(_ items: [T], factsOf: (T) -> PhotoFacts?, isVideo: (T) -> Bool) -> [T] {
        func takenMs(_ item: T) -> Int64? {
            guard !isVideo(item), let t = factsOf(item)?.taken else { return nil }
            return PhotoInfo.parseTakenMs(t)
        }
        var out: [T] = []
        var run: [T] = []
        func flush() { if run.count >= 2 { out += run }; run = [] }
        for item in items {
            guard let t = takenMs(item) else { flush(); continue }
            if let prev = run.last.flatMap(takenMs), abs(t - prev) > debounceMs { flush() }
            run.append(item)
        }
        flush()
        return out
    }

    /// Whether two photos look alike by their signatures (`PhotoSignature`), keyed by the photo shown: the same photo
    /// does; one not looked at yet doesn't, so nothing is stacked on time alone.
    public static func looksAlike(_ a: String, _ b: String, signatures: [String: PhotoSignature?]) -> Bool {
        if a == b { return true }
        guard let sa = signatures[a] ?? nil, let sb = signatures[b] ?? nil else { return false }
        return sa.isSimilar(to: sb)
    }

    /// A day's photos and videos as tiles, those taken moments apart that look alike as one stack, as the web's
    /// `stackPhotoDays`: within `debounceMs` of the one before, and alike both it and the stack's first. A stack's
    /// photos go oldest first.
    public static func groupDay<T>(
        items: [T],
        enabled: Bool,
        idOf: (T) -> String,
        factsOf: (T) -> PhotoFacts?,
        isVideo: (T) -> Bool,
        unstacked: Set<String> = [],
        topPicks: [String: String] = [:],
        visuallySimilar: (T, T) -> Bool = { _, _ in false }
    ) -> [PhotoStackSlot<T>] {
        guard enabled else {
            return items.map { PhotoStackSlot(id: idOf($0), top: $0, items: [$0], stackKey: nil) }
        }
        func takenMs(_ item: T) -> Int64? {
            guard !isVideo(item), let t = factsOf(item)?.taken else { return nil }
            return PhotoInfo.parseTakenMs(t)
        }
        var out: [PhotoStackSlot<T>] = []
        var run: [T] = []
        func flush() {
            guard !run.isEmpty else { return }
            if run.count == 1 {
                let it = run[0]
                out.append(PhotoStackSlot(id: idOf(it), top: it, items: [it], stackKey: nil))
            } else {
                let key = stackKeyOf(run.map(idOf))
                if unstacked.contains(key) {
                    for it in run { out.append(PhotoStackSlot(id: idOf(it), top: it, items: [it], stackKey: nil)) }
                } else {
                    let ordered = run.sorted { (takenMs($0) ?? 0) < (takenMs($1) ?? 0) }
                    let chosen: T
                    if let manual = topPicks[key], let hit = ordered.first(where: { idOf($0) == manual }) {
                        chosen = hit
                    } else {
                        chosen = ordered.max { a, b in
                            let sa = topPickScore(factsOf(a)), sb = topPickScore(factsOf(b))
                            if sa != sb { return sa < sb }
                            return (takenMs(a) ?? 0) > (takenMs(b) ?? 0)
                        } ?? ordered[0]
                    }
                    out.append(PhotoStackSlot(id: idOf(chosen), top: chosen, items: ordered, stackKey: key))
                }
            }
            run = []
        }
        for item in items {
            guard let t = takenMs(item) else {
                flush()
                out.append(PhotoStackSlot(id: idOf(item), top: item, items: [item], stackKey: nil))
                continue
            }
            if let prev = run.last, let tPrev = takenMs(prev), abs(t - tPrev) <= debounceMs, visuallySimilar(prev, item),
               run.count <= 1 || visuallySimilar(run[0], item) {
                run.append(item)
            } else {
                flush()
                run.append(item)
            }
        }
        flush()
        return out
    }
}

/// What a photo looks like, small enough to compare thousands, as the web's `photoHash.ts`: a 64-bit horizontal and a
/// 64-bit vertical difference hash of its 9×9 brightness, and a 4×4 grid of its colors with the exposure evened out.
public struct PhotoSignature: Sendable, Hashable {
    public static let maxGradBits = 30
    public static let maxColorDiff = 38.0
    public static let tightGradBits = 14

    public var h: UInt64
    public var v: UInt64
    /// 16 cells of red, green and blue.
    public var c: [UInt8]

    public init(h: UInt64, v: UInt64, c: [UInt8]) { self.h = h; self.v = v; self.c = c }

    /// From a picture's pixels (red, green, blue and alpha, row by row), each of its 9×9 cells averaged, as a browser's
    /// canvas shrinks it for the web: a smoothing shrink tells a retake from the same shot differently.
    public init(width: Int, height: Int, rgba: [UInt8]) {
        var out = [UInt8](repeating: 255, count: 324)
        for cy in 0..<9 {
            for cx in 0..<9 {
                let x0 = cx * width / 9, x1 = min(width, max(x0 + 1, (cx + 1) * width / 9))
                let y0 = cy * height / 9, y1 = min(height, max(y0 + 1, (cy + 1) * height / 9))
                var sum = [0, 0, 0]
                for y in y0..<y1 {
                    for x in x0..<x1 {
                        let p = (y * width + x) * 4
                        for k in 0..<3 { sum[k] += Int(rgba[p + k]) }
                    }
                }
                let n = Double((x1 - x0) * (y1 - y0))
                for k in 0..<3 { out[(cy * 9 + cx) * 4 + k] = UInt8((Double(sum[k]) / n).rounded()) }
            }
        }
        self.init(rgba9x9: out)
    }

    /// From 9×9 pixels as red, green, blue and alpha (unused), 324 bytes.
    public init(rgba9x9 data: [UInt8]) {
        let lum: [Double] = (0..<81).map { i in
            let r = Double(data[i * 4]), g = Double(data[i * 4 + 1]), b = Double(data[i * 4 + 2])
            return 0.299 * r + 0.587 * g + 0.114 * b
        }
        let mean = lum.reduce(0, +) / 81
        let scale = mean > 12 ? 128 / mean : 1
        var h: UInt64 = 0, v: UInt64 = 0, bit: UInt64 = 0
        for y in 0..<8 {
            for x in 0..<8 {
                let i = y * 9 + x
                if lum[i] > lum[i + 1] { h |= 1 << bit }
                if lum[i] > lum[i + 9] { v |= 1 << bit }
                bit += 1
            }
        }
        var c: [UInt8] = []
        for cy in 0..<4 {
            for cx in 0..<4 {
                var sum = [0, 0, 0]
                for dy in 0..<2 {
                    for dx in 0..<2 {
                        let p = ((cy * 2 + dy) * 9 + (cx * 2 + dx)) * 4
                        for k in 0..<3 { sum[k] += Int(data[p + k]) }
                    }
                }
                // Halves rounded up, as the web's Math.round.
                for k in 0..<3 { c.append(UInt8(max(0, min(255, (Double(sum[k]) / 4 * scale + 0.5).rounded(.down))))) }
            }
        }
        self.init(h: h, v: v, c: c)
    }

    /// How far apart two are: differing hash bits (0–128), and the mean color difference (0–255).
    public func distance(to o: PhotoSignature) -> (grad: Int, color: Double) {
        let grad = (h ^ o.h).nonzeroBitCount + (v ^ o.v).nonzeroBitCount
        var sum = 0
        for i in 0..<48 { sum += abs(Int(c[i]) - Int(o.c[i])) }
        return (grad, Double(sum) / 48)
    }

    /// Whether two look like retakes of one shot rather than different scenes.
    public func isSimilar(to o: PhotoSignature) -> Bool {
        let d = distance(to: o)
        return (d.grad <= Self.maxGradBits && d.color <= Self.maxColorDiff) || d.grad <= Self.tightGradBits
    }

    /// As the web keeps it: the hashes in hex, then the colors in hex.
    public var encoded: String {
        String(h, radix: 16) + ":" + String(v, radix: 16) + ":" + c.map { String(format: "%02x", $0) }.joined()
    }

    public init?(encoded raw: String) {
        let parts = raw.split(separator: ":", omittingEmptySubsequences: false)
        guard parts.count == 3, parts[2].count == 96, let h = UInt64(parts[0], radix: 16), let v = UInt64(parts[1], radix: 16) else { return nil }
        let hex = Array(parts[2])
        var c: [UInt8] = []
        for i in 0..<48 {
            guard let b = UInt8(String(hex[i * 2...i * 2 + 1]), radix: 16) else { return nil }
            c.append(b)
        }
        self.init(h: h, v: v, c: c)
    }
}

/// Private photo/video location kept apart from entry payloads (`photo_places`, sealed in encrypted spaces).
public struct PhotoPlace: Sendable, Hashable, Codable {
    public var lat: Double
    public var lng: Double

    public init(lat: Double, lng: Double) {
        self.lat = lat
        self.lng = lng
    }

    public var jsonString: String {
        let obj: JSONValue = ["lat": .double(lat), "lng": .double(lng)]
        let data = try? JSONEncoder().encode(obj)
        return data.flatMap { String(data: $0, encoding: .utf8) } ?? "{\"lat\":\(lat),\"lng\":\(lng)}"
    }

    public static func parse(_ text: String) -> PhotoPlace? {
        guard let data = text.data(using: .utf8),
              let v = try? JSONDecoder().decode(JSONValue.self, from: data)
        else { return nil }
        func num(_ k: String) -> Double? {
            switch v[k] {
            case .int(let i): Double(i)
            case .double(let d): d
            default: nil
            }
        }
        guard let lat = num("lat"), let lng = num("lng"),
              lat.isFinite, lng.isFinite, abs(lat) <= 90, abs(lng) <= 180
        else { return nil }
        return PhotoPlace(lat: lat, lng: lng)
    }

    /// Parses an ISO 6709 location string from video metadata (e.g., `+35.6895+139.6917/` or `+35.6895+139.6917+040.000/`).
    public static func parseISO6709(_ raw: String) -> PhotoPlace? {
        let s = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let m = s.firstMatch(of: /([+-]\d+(?:\.\d+)?)([+-]\d+(?:\.\d+)?)/),
              let lat = Double(m.1), let lng = Double(m.2),
              lat.isFinite, lng.isFinite, abs(lat) <= 90, abs(lng) <= 180,
              !(lat == 0 && lng == 0)
        else { return nil }
        return PhotoPlace(lat: lat, lng: lng)
    }

    public var googleMapsURL: URL? {
        URL(string: "https://www.google.com/maps/search/?api=1&query=\(lat),\(lng)")
    }

    public var coordsLabel: String {
        String(format: "%.4f, %.4f", lat, lng)
    }
}

public struct PhotoPlaceRow: Codable, Sendable, Hashable {
    public var photo_id: String
    public var vault_id: String
    public var data: String
    public var mine: Bool

    public init(photo_id: String, vault_id: String, data: String, mine: Bool) {
        self.photo_id = photo_id; self.vault_id = vault_id; self.data = data; self.mine = mine
    }
}

public struct KnownPhotoPlace: Sendable, Hashable {
    public var vaultId: String
    public var mine: Bool
    public var place: PhotoPlace

    public init(vaultId: String, mine: Bool, place: PhotoPlace) {
        self.vaultId = vaultId; self.mine = mine; self.place = place
    }
}

/// Server-recognized scene summary, labels, OCR text, and optional Int8 embedding for a non-encrypted photo (`photo_vision`).
public struct PhotoVisionRow: Codable, Sendable, Hashable {
    public var photo_id: String
    public var vault_id: String
    public var summary: String
    public var labels: [String]
    public var ocr: String
    public var embedding: String?
    public var updated_at: Int64

    public init(photo_id: String, vault_id: String, summary: String, labels: [String], ocr: String, embedding: String? = nil, updated_at: Int64 = 0) {
        self.photo_id = photo_id
        self.vault_id = vault_id
        self.summary = summary
        self.labels = labels
        self.ocr = ocr
        self.embedding = embedding
        self.updated_at = updated_at
    }
}

public enum VisionAnalyzeResult: Sendable {
    case ok(PhotoVisionRow)
    case limited(String)
    case unavailable(String)
    case encrypted(String)
    case error(String)
}

/// Offline keyword/OCR matching and Int8-quantized cosine similarity search for `photo_vision`, matching `photoVision.ts`.
public enum PhotoVision {
    public static let semanticMinScore: Double = 0.56

    private static func isCJK(_ scalar: Unicode.Scalar) -> Bool {
        let v = scalar.value
        return (0x4E00...0x9FFF).contains(v)
            || (0x3400...0x4DBF).contains(v)
            || (0x3040...0x30FF).contains(v)
            || (0xAC00...0xD7AF).contains(v)
    }

    public static func tokenize(_ text: String) -> [String] {
        let lower = text.lowercased()
        var out: [String] = []
        var buf = ""
        func flush() {
            if !buf.isEmpty { out.append(buf); buf.removeAll(keepingCapacity: true) }
        }
        for scalar in lower.unicodeScalars {
            if isCJK(scalar) {
                flush()
                out.append(String(scalar))
            } else if CharacterSet.alphanumerics.contains(scalar) {
                buf.unicodeScalars.append(scalar)
            } else {
                flush()
            }
        }
        flush()
        return out
    }

    public static func searchText(_ row: PhotoVisionRow) -> String {
        [row.summary, row.labels.joined(separator: " "), row.ocr]
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
            .joined(separator: " ")
    }

    public static func matches(_ row: PhotoVisionRow?, query: String) -> Bool {
        guard let row else { return false }
        let qTokens = tokenize(query)
        guard !qTokens.isEmpty else { return false }
        let target = tokenize(searchText(row))
        guard !target.isEmpty else { return false }
        for qt in qTokens {
            let hit = target.contains { $0.hasPrefix(qt) }
            if !hit { return false }
        }
        return true
    }

    public static func decodeEmbedding(_ b64: String?) -> [Int8]? {
        guard let b64, !b64.isEmpty, let data = Data(base64Encoded: b64), !data.isEmpty else { return nil }
        return data.map { Int8(bitPattern: $0) }
    }

    public static func cosineSimilarity(_ a: [Int8], _ b: [Int8]) -> Double {
        let n = min(a.count, b.count)
        guard n > 0 else { return 0 }
        var dot: Double = 0
        var na: Double = 0
        var nb: Double = 0
        for i in 0..<n {
            let x = Double(a[i])
            let y = Double(b[i])
            dot += x * y
            na += x * x
            nb += y * y
        }
        let denom = sqrt(na * nb)
        return denom > 0 ? dot / denom : 0
    }

    public static func semanticMatches(query: [Int8], vectors: [String: [Int8]], minScore: Double = semanticMinScore) -> [String: Double] {
        var out: [String: Double] = [:]
        for (id, vec) in vectors {
            let s = cosineSimilarity(query, vec)
            if s >= minScore { out[id] = s }
        }
        return out
    }

    public static func snippet(_ row: PhotoVisionRow, prefix: String = "In photo") -> String {
        let raw = !row.summary.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            ? row.summary.trimmingCharacters(in: .whitespacesAndNewlines)
            : (!row.labels.isEmpty ? row.labels.joined(separator: ", ") : row.ocr.trimmingCharacters(in: .whitespacesAndNewlines))
        let body = raw.count > 120 ? String(raw.prefix(120)) + "…" : raw
        return body.isEmpty ? prefix : "\(prefix): \(body)"
    }
}

/// What AI read in photos, by word, so a search looks through the words there are, not through every photo.
public struct PhotoWords: Sendable {
    private var photos: [String: Set<String>] = [:]

    public init(_ vision: [String: PhotoVisionRow]) {
        for (id, row) in vision {
            for word in PhotoVision.tokenize(PhotoVision.searchText(row)) { photos[word, default: []].insert(id) }
        }
    }

    /// The photos with every word of `query`, each by its start, as `PhotoVision.matches`.
    public func matching(_ query: String) -> Set<String> {
        var found: Set<String>?
        for q in Set(PhotoVision.tokenize(query)) {
            var these: Set<String> = []
            for (word, ids) in photos where word.hasPrefix(q) { these.formUnion(ids) }
            found = found?.intersection(these) ?? these
            if found?.isEmpty == true { return [] }
        }
        return found ?? []
    }
}

/// `PhotoWords`, with the entries that hold those photos, in the index's order.
public struct PhotoTextSearch: Sendable {
    public let words: PhotoWords
    public let holders: [(card: Card, photos: [String])]

    public init(_ index: CardIndex, vision: [String: PhotoVisionRow], words: PhotoWords) {
        self.words = words
        holders = vision.isEmpty ? [] : index.live.compactMap { card in
            guard card.type != .tag else { return nil }
            let ids = ([card.content] + card.morePages).flatMap(Doc.media).map(\.id).filter { vision[$0] != nil }
            return ids.isEmpty ? nil : (card, ids)
        }
    }
}

/// Live Photo and Android Motion Photo extraction & upload pairing, matching `src/photos/motionPhoto.ts`.
public enum MotionPhoto {
    public static let maxLivePairBytes = 30 * 1024 * 1024
    public static let minMp4Bytes = 1024
    private static let maxSourceBytes = 80 * 1024 * 1024

    private static func u32be(_ bytes: [UInt8], _ at: Int) -> UInt32 {
        (UInt32(bytes[at]) << 24) | (UInt32(bytes[at + 1]) << 16) | (UInt32(bytes[at + 2]) << 8) | UInt32(bytes[at + 3])
    }

    private static func isFtypBox(_ bytes: [UInt8], at: Int) -> Bool {
        guard at >= 0, at + 12 <= bytes.count else { return false }
        let size = Int(u32be(bytes, at))
        guard size >= 16, size <= 128, at + size <= bytes.count else { return false }
        return bytes[at + 4] == 0x66 && bytes[at + 5] == 0x74 && bytes[at + 6] == 0x79 && bytes[at + 7] == 0x70
    }

    private static func indexOfAscii(_ bytes: [UInt8], _ needle: String, from: Int = 0) -> Int? {
        let pat = Array(needle.utf8)
        let n = pat.count
        guard n > 0, from >= 0, from + n <= bytes.count else { return nil }
        let first = pat[0]
        var i = from
        let end = bytes.count - n
        while i <= end {
            if bytes[i] == first {
                var ok = true
                for j in 1..<n where bytes[i + j] != pat[j] {
                    ok = false
                    break
                }
                if ok { return i }
            }
            i += 1
        }
        return nil
    }

    private static func readJpegXmp(_ bytes: [UInt8]) -> String? {
        guard bytes.count >= 4, bytes[0] == 0xFF, bytes[1] == 0xD8 else { return nil }
        let limit = min(bytes.count, 262_144)
        var pos = 2
        let header = Array("http://ns.adobe.com/xap/1.0/\0".utf8)
        while pos + 4 <= limit && bytes[pos] == 0xFF {
            let marker = bytes[pos + 1]
            if marker == 0xDA || marker == 0xD9 { break }
            if marker == 0xFF { pos += 1; continue }
            let segLen = (Int(bytes[pos + 2]) << 8) | Int(bytes[pos + 3])
            if segLen < 2 || pos + 2 + segLen > bytes.count { break }
            if marker == 0xE1 && segLen > header.count + 2 {
                let start = pos + 4
                var match = true
                for i in 0..<header.count where bytes[start + i] != header[i] {
                    match = false
                    break
                }
                if match {
                    let slice = bytes[(start + header.count)..<(pos + 2 + segLen)]
                    return String(decoding: slice, as: UTF8.self)
                }
            }
            pos += 2 + segLen
        }
        return nil
    }

    /// Finds the byte offset of an embedded Motion Photo MP4 inside JPEG/HEIC bytes, or nil for regular stills.
    public static func findMotionVideoOffset(_ data: Data) -> Int? {
        guard data.count >= minMp4Bytes + 64, data.count <= maxSourceBytes else { return nil }
        let bytes = [UInt8](data)

        // 1. Google / Android XMP metadata (MicroVideoOffset and Container:Directory MotionPhoto Length).
        let xmp = readJpegXmp(bytes)
        if let xmp {
            if let m = xmp.firstMatch(of: /MicroVideoOffset\s*=\s*["'](\d+)["']/) ?? xmp.firstMatch(of: /<[^:>]*:MicroVideoOffset>\s*(\d+)\s*</),
               let len = Int(m.1), len >= minMp4Bytes {
                let start = bytes.count - len
                if isFtypBox(bytes, at: start) { return start }
            }
            let hasMotionFlag = xmp.firstMatch(of: /MotionPhoto\s*=\s*["']1["']/) != nil
                || xmp.firstMatch(of: /<[^:>]*:MotionPhoto>\s*1\s*</) != nil
            if hasMotionFlag {
                for m in xmp.matches(of: /<[^>]*Item\b[\s\S]*?(?:\/>|<\/[^>]*Item>)/) {
                    let block = String(m.0)
                    guard block.range(of: #"video/(?:mp4|quicktime)|MotionPhoto"#, options: [.regularExpression, .caseInsensitive]) != nil else { continue }
                    if let lm = block.firstMatch(of: /Length\s*=\s*["'](\d+)["']/) ?? block.firstMatch(of: /<[^:>]*:Length>\s*(\d+)\s*</),
                       let len = Int(lm.1), len >= minMp4Bytes {
                        let start = bytes.count - len
                        if isFtypBox(bytes, at: start) { return start }
                    }
                }
            }
        }

        // 2. Samsung Motion Photo marker: "MotionPhoto_Data" followed immediately by MP4 ftyp box.
        if let samsung = indexOfAscii(bytes, "MotionPhoto_Data", from: 0) {
            let start = samsung + "MotionPhoto_Data".utf8.count
            if bytes.count - start >= minMp4Bytes && isFtypBox(bytes, at: start) { return start }
        }

        // 3. Fallback when XMP declared MotionPhoto/MicroVideo: scan for an MP4 ftyp box after JPEG header.
        if let xmp, xmp.firstMatch(of: /MotionPhoto\s*=\s*["']1["']|MicroVideo\s*=\s*["']1["']/) != nil {
            var from = 64
            while from < bytes.count - minMp4Bytes {
                guard let hit = indexOfAscii(bytes, "ftyp", from: from), hit >= 4 else { break }
                if isFtypBox(bytes, at: hit - 4) { return hit - 4 }
                from = hit + 4
            }
        }

        return nil
    }

    /// Extracts an embedded Android Motion Photo MP4 clip from `data`, or nil if not a Motion Photo.
    public static func extractMotionVideo(_ data: Data) -> Data? {
        guard let offset = findMotionVideoOffset(data), data.count - offset >= minMp4Bytes else { return nil }
        return data.subdata(in: offset..<data.count)
    }

    public static func stem(of name: String) -> String {
        let base = (name as NSString).lastPathComponent
        if let dot = base.lastIndex(of: "."), dot > base.startIndex {
            return base[..<dot].trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        }
        return base.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    }

    /// Pairs Apple Live Photo still + companion `.MOV`/`.MP4` items uploaded together by matching lowercase filename stem.
    public static func pairLivePhotos<T>(
        _ items: [T],
        nameOf: (T) -> String,
        isImage: (T) -> Bool,
        isVideo: (T) -> Bool,
        sizeOf: (T) -> Int
    ) -> [(item: T, motion: T?)] {
        var photosByStem: [String: Int] = [:]
        var videosByStem: [String: Int] = [:]
        for (idx, item) in items.enumerated() {
            let s = stem(of: nameOf(item))
            guard !s.isEmpty else { continue }
            if isImage(item), photosByStem[s] == nil {
                photosByStem[s] = idx
            } else if isVideo(item), sizeOf(item) > 0, sizeOf(item) <= maxLivePairBytes, videosByStem[s] == nil {
                videosByStem[s] = idx
            }
        }
        var consumedVideos: Set<Int> = []
        var pairs: [Int: T] = [:]
        for (s, photoIdx) in photosByStem {
            if let videoIdx = videosByStem[s] {
                pairs[photoIdx] = items[videoIdx]
                consumedVideos.insert(videoIdx)
            }
        }
        var out: [(item: T, motion: T?)] = []
        for (idx, item) in items.enumerated() {
            if consumedVideos.contains(idx) { continue }
            out.append((item, pairs[idx]))
        }
        return out
    }
}
