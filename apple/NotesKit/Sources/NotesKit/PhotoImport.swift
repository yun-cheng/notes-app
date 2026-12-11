import CryptoKit
import Foundation

/// Bulk photo/video library import planner matching the web's `photoImport.ts`:
/// Google Takeout sidecar `.json` parsing & naming quirks, Apple Live Photo `.MOV` pairing,
/// timezone-aware date taken reconciliation, and resumable item fingerprints.
public enum PhotoImport {
    public struct TakeoutMeta: Sendable, Hashable {
        public var taken: String?
        public var lat: Double?
        public var lng: Double?
        public var description: String?
        public var favorite: Bool
        public var album: String?

        public init(
            taken: String? = nil, lat: Double? = nil, lng: Double? = nil,
            description: String? = nil, favorite: Bool = false, album: String? = nil
        ) {
            self.taken = taken
            self.lat = lat
            self.lng = lng
            self.description = description
            self.favorite = favorite
            self.album = album
        }

        public var isEmpty: Bool {
            taken == nil && lat == nil && lng == nil && description == nil && !favorite && album == nil
        }
    }

    public enum MediaKind: String, Sendable, Equatable { case photo, video }

    /// Lightweight source file reference (either disk file or ZIP entry) used during planning.
    public struct SourceRef: Sendable, Hashable {
        public var id: String
        public var path: String
        public var name: String
        public var size: Int64
        public var mime: String

        public init(id: String, path: String, name: String, size: Int64, mime: String? = nil) {
            self.id = id
            self.path = PhotoImport.normPath(path)
            self.name = name
            self.size = size
            self.mime = mime ?? PhotoImport.mimeType(forExt: PhotoImport.extOf(name))
        }
    }

    public struct PlannedItem: Sendable, Hashable, Identifiable {
        public var id: String { fingerprint }
        public var path: String
        public var kind: MediaKind
        public var primary: SourceRef
        public var motionVideo: SourceRef?
        public var meta: TakeoutMeta?
        public var fingerprint: String
        public var nameFingerprint: String

        public init(
            path: String, kind: MediaKind, primary: SourceRef, motionVideo: SourceRef? = nil,
            meta: TakeoutMeta? = nil, fingerprint: String, nameFingerprint: String? = nil
        ) {
            self.path = path
            self.kind = kind
            self.primary = primary
            self.motionVideo = motionVideo
            self.meta = meta
            self.fingerprint = fingerprint
            self.nameFingerprint = nameFingerprint ?? PhotoImport.resumeFingerprint(path: primary.name, size: primary.size)
        }
    }

    public struct Plan: Sendable, Equatable {
        public var items: [PlannedItem]
        public var photos: Int
        public var videos: Int
        public var livePhotos: Int
        public var withSidecar: Int
        public var skipped: Int

        public init(items: [PlannedItem] = [], photos: Int = 0, videos: Int = 0, livePhotos: Int = 0, withSidecar: Int = 0, skipped: Int = 0) {
            self.items = items
            self.photos = photos
            self.videos = videos
            self.livePhotos = livePhotos
            self.withSidecar = withSidecar
            self.skipped = skipped
        }
    }

    private static let mimeByExt: [String: String] = [
        "jpg": "image/jpeg", "jpeg": "image/jpeg", "jfif": "image/jpeg",
        "png": "image/png", "webp": "image/webp", "gif": "image/gif",
        "avif": "image/avif", "bmp": "image/bmp", "tif": "image/tiff", "tiff": "image/tiff",
        "heic": "image/heic", "heif": "image/heif",
        "dng": "image/x-adobe-dng", "cr2": "image/x-canon-cr2", "cr3": "image/x-canon-cr3",
        "nef": "image/x-nikon-nef", "arw": "image/x-sony-arw", "raf": "image/x-fuji-raf", "orf": "image/x-olympus-orf",
        "mp4": "video/mp4", "m4v": "video/mp4", "mov": "video/quicktime",
        "webm": "video/webm", "mkv": "video/x-matroska", "3gp": "video/3gpp", "avi": "video/x-msvideo",
        "json": "application/json",
    ]

    private static let pictureExts: Set<String> = [
        "jpg", "jpeg", "jfif", "png", "webp", "gif", "avif", "bmp", "tif", "tiff", "heic", "heif",
        "dng", "cr2", "cr3", "nef", "arw", "raf", "orf",
    ]
    private static let videoExts: Set<String> = ["mp4", "m4v", "mov", "webm", "mkv", "3gp", "avi"]

    public static func extOf(_ name: String) -> String {
        guard let dot = name.lastIndex(of: "."), dot != name.startIndex else { return "" }
        return String(name[name.index(after: dot)...]).lowercased()
    }

    public static func stemOf(_ name: String) -> String {
        guard let dot = name.lastIndex(of: "."), dot != name.startIndex else { return name.lowercased() }
        return String(name[..<dot]).lowercased()
    }

    public static func baseName(_ path: String) -> String {
        let p = normPath(path)
        guard let slash = p.lastIndex(of: "/") else { return p }
        return String(p[p.index(after: slash)...])
    }

    public static func dirName(_ path: String) -> String {
        let p = normPath(path)
        guard let slash = p.lastIndex(of: "/") else { return "" }
        return String(p[...slash])
    }

    public static func normPath(_ path: String) -> String {
        var p = path.replacingOccurrences(of: "\\", with: "/")
        while p.hasPrefix("/") { p.removeFirst() }
        return p
    }

    public static func mimeType(forExt ext: String) -> String {
        mimeByExt[ext.lowercased()] ?? "application/octet-stream"
    }

    public static func isPictureExt(_ ext: String) -> Bool { pictureExts.contains(ext.lowercased()) }
    public static func isVideoExt(_ ext: String) -> Bool { videoExts.contains(ext.lowercased()) }

    /// Skips macOS / Windows archive clutter.
    public static func isJunkPath(_ path: String) -> Bool {
        let p = normPath(path)
        if p.isEmpty || p.hasSuffix("/") { return true }
        let parts = p.split(separator: "/").map(String.init)
        if parts.contains(where: { $0 == "__MACOSX" || $0 == ".Trash" }) { return true }
        let base = parts.last ?? ""
        return base.hasPrefix("._") || base == ".DS_Store" || base.lowercased() == "thumbs.db"
    }

    private final class ISOFormatters: @unchecked Sendable {
        static let shared = ISOFormatters()
        private let lock = NSLock()
        private let utc: ISO8601DateFormatter
        private let fractional: ISO8601DateFormatter
        private let basic: ISO8601DateFormatter
        private let localFallback: DateFormatter

        private init() {
            let utc = ISO8601DateFormatter()
            utc.formatOptions = [.withInternetDateTime]
            utc.timeZone = TimeZone(secondsFromGMT: 0)
            self.utc = utc

            let fractional = ISO8601DateFormatter()
            fractional.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
            self.fractional = fractional

            let basic = ISO8601DateFormatter()
            basic.formatOptions = [.withInternetDateTime]
            self.basic = basic

            let df = DateFormatter()
            df.locale = Locale(identifier: "en_US_POSIX")
            df.dateFormat = "yyyy-MM-dd'T'HH:mm:ss"
            self.localFallback = df
        }

        func formatUTC(_ date: Date) -> String {
            lock.lock()
            defer { lock.unlock() }
            return utc.string(from: date)
        }

        func parse(_ s: String, defaultTimeZone: TimeZone) -> Date? {
            lock.lock()
            defer { lock.unlock() }
            if let d = fractional.date(from: s) { return d }
            if let d = basic.date(from: s) { return d }
            if localFallback.timeZone != defaultTimeZone {
                localFallback.timeZone = defaultTimeZone
            }
            return localFallback.date(from: s)
        }
    }

    private struct ParsedSidecar {
        var meta: TakeoutMeta?
        var title: String?
    }

    private static func parseTakeoutSidecar(_ text: String) -> ParsedSidecar? {
        guard let data = text.data(using: .utf8),
              let obj = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else { return nil }
        let rawTitle = (obj["title"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
        let title = (rawTitle?.isEmpty == false) ? rawTitle : nil

        let keys = Set(obj.keys)
        let hasShape = keys.contains("photoTakenTime") || keys.contains("creationTime") || keys.contains("geoData") || keys.contains("geoDataExif") || keys.contains("favorited") || (keys.contains("title") && keys.contains("description"))
        guard hasShape else {
            return ParsedSidecar(meta: nil, title: title)
        }

        var meta = TakeoutMeta()

        for field in ["photoTakenTime", "creationTime"] {
            if let rec = obj[field] as? [String: Any], let rawTs = rec["timestamp"] {
                let sec: Double? = (rawTs as? NSNumber)?.doubleValue ?? (rawTs as? String).flatMap(Double.init)
                if let sec, sec.isFinite, sec > 0 {
                    meta.taken = ISOFormatters.shared.formatUTC(Date(timeIntervalSince1970: sec))
                    break
                }
            }
        }

        for field in ["geoData", "geoDataExif"] {
            if let rec = obj[field] as? [String: Any] {
                let lat = (rec["latitude"] as? NSNumber)?.doubleValue ?? (rec["latitude"] as? String).flatMap(Double.init)
                let lng = (rec["longitude"] as? NSNumber)?.doubleValue ?? (rec["longitude"] as? String).flatMap(Double.init)
                if let lat, let lng, lat.isFinite, lng.isFinite, abs(lat) <= 90, abs(lng) <= 180, (abs(lat) > 1e-6 || abs(lng) > 1e-6) {
                    meta.lat = (lat * 1_000_000).rounded() / 1_000_000
                    meta.lng = (lng * 1_000_000).rounded() / 1_000_000
                    break
                }
            }
        }

        if let desc = (obj["description"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines), !desc.isEmpty {
            meta.description = desc
        }
        if let fav = obj["favorited"] as? Bool, fav {
            meta.favorite = true
        }
        return ParsedSidecar(meta: meta.isEmpty ? nil : meta, title: title)
    }

    /// Parses a Google Takeout sidecar `.json` file into `TakeoutMeta`, or `nil` if not a Takeout media record.
    public static func parseTakeoutJson(_ text: String) -> TakeoutMeta? {
        parseTakeoutSidecar(text)?.meta
    }

    /// Extracts an album name from a photo's parent folder, ignoring generic Takeout wrapper folders.
    public static func albumFromPath(_ path: String) -> String? {
        let parts = normPath(path).split(separator: "/").map(String.init)
        guard parts.count >= 2 else { return nil }
        let folder = parts[parts.count - 2].trimmingCharacters(in: .whitespacesAndNewlines)
        guard !folder.isEmpty else { return nil }
        if folder.wholeMatch(of: /(?i)^(takeout|google photos|photos from \d{4}|archive|trash|failed videos)$/) != nil {
            return nil
        }
        return folder
    }

    /// Matches a photo/video path to its Google Takeout sidecar JSON text across Takeout's naming quirks.
    public static func matchTakeoutSidecar(
        mediaPath: String,
        jsonByLowerPath: [String: String],
        jsonByDirTitle: [String: String] = [:]
    ) -> String? {
        matchTakeoutSidecarValue(mediaPath: mediaPath, byLowerPath: jsonByLowerPath, byDirTitle: jsonByDirTitle)
    }

    private static func matchTakeoutSidecarValue<T>(
        mediaPath: String,
        byLowerPath: [String: T],
        byDirTitle: [String: T] = [:]
    ) -> T? {
        let norm = normPath(mediaPath)
        let dir = dirName(norm).lowercased()
        let lowerName = baseName(norm).lowercased()

        let directCandidates = [
            "\(dir)\(lowerName).json",
            "\(dir)\(lowerName).supplemental-metadata.json",
            "\(dir)\(lowerName).supplemental-metadat.json",
            "\(dir)\(lowerName).supplemental-meta.json",
            "\(dir)\(lowerName).suppl.json",
            "\(dir)\(String(lowerName.prefix(46))).json",
        ]
        for key in directCandidates {
            if let hit = byLowerPath[key] { return hit }
        }

        if let m = lowerName.wholeMatch(of: /^(.+)\((\d+)\)(\.[^.]+)$/) {
            let base = "\(m.1)\(m.3)"
            let num = String(m.2)
            let dupCandidates = [
                "\(dir)\(base)(\(num)).json",
                "\(dir)\(base).supplemental-metadata(\(num)).json",
                "\(dir)\(base).supplemental-metadat(\(num)).json",
                "\(dir)\(base).suppl(\(num)).json",
            ]
            for key in dupCandidates {
                if let hit = byLowerPath[key] { return hit }
            }
        }

        if let byTitle = byDirTitle["\(dir)\(lowerName)"] { return byTitle }
        return nil
    }

    /// Deterministic SHA-256 fingerprint for resuming interrupted imports across runs.
    public static func resumeFingerprint(path: String, size: Int64) -> String {
        let input = "\(normPath(path).lowercased())|\(size)"
        let digest = SHA256.hash(data: Data(input.utf8))
        return digest.prefix(16).map { String(format: "%02x", $0) }.joined()
    }

    /// Builds an import plan from discovered files, pairing Apple Live Photos per directory and matching Takeout sidecars.
    public static func buildPlan(
        files: [SourceRef],
        readJson: (SourceRef) -> String?
    ) -> Plan {
        var sidecarByLowerPath: [String: ParsedSidecar] = [:]
        var sidecarByDirTitle: [String: ParsedSidecar] = [:]
        var mediaRefs: [SourceRef] = []
        var skipped = 0

        for f in files {
            if isJunkPath(f.path) || f.size <= 0 { continue }
            let ext = extOf(f.name)
            if ext == "json" {
                if let text = readJson(f) {
                    let lower = f.path.lowercased()
                    let parsed = parseTakeoutSidecar(text) ?? ParsedSidecar(meta: nil, title: nil)
                    sidecarByLowerPath[lower] = parsed
                    if let title = parsed.title {
                        let key = "\(dirName(f.path).lowercased())\(title.lowercased())"
                        if sidecarByDirTitle[key] == nil { sidecarByDirTitle[key] = parsed }
                    }
                }
                continue
            }
            if isPictureExt(ext) || isVideoExt(ext) {
                mediaRefs.append(f)
            } else {
                skipped += 1
            }
        }

        // Group by directory to pair Apple Live Photos (`IMG_1234.HEIC` + `IMG_1234.MOV`) without crossing folders.
        var byDir: [String: [SourceRef]] = [:]
        var dirOrder: [String] = []
        for ref in mediaRefs {
            let d = dirName(ref.path).lowercased()
            if byDir[d] == nil { dirOrder.append(d) }
            byDir[d, default: []].append(ref)
        }

        var items: [PlannedItem] = []
        var photos = 0
        var videos = 0
        var livePhotos = 0
        var withSidecar = 0

        for d in dirOrder {
            let list = byDir[d] ?? []
            var clipByStem: [String: SourceRef] = [:]
            var stillStems = Set<String>()
            for f in list {
                let ext = extOf(f.name)
                if isPictureExt(ext) { stillStems.insert(stemOf(f.name)) }
            }
            for f in list {
                let ext = extOf(f.name)
                // Apple Live Photo companion clips are short .mov/.mp4 sharing a still's exact stem (typically < 25 MB).
                if (ext == "mov" || ext == "mp4") && f.size <= 25 * 1024 * 1024 {
                    let stem = stemOf(f.name)
                    if stillStems.contains(stem) && clipByStem[stem] == nil {
                        clipByStem[stem] = f
                    }
                }
            }
            let consumedClipIds = Set(clipByStem.values.map(\.id))

            for f in list {
                if consumedClipIds.contains(f.id) { continue }
                let ext = extOf(f.name)
                let kind: MediaKind = isPictureExt(ext) ? .photo : .video
                let motion = kind == .photo ? clipByStem.removeValue(forKey: stemOf(f.name)) : nil
                let parsed = matchTakeoutSidecarValue(mediaPath: f.path, byLowerPath: sidecarByLowerPath, byDirTitle: sidecarByDirTitle)?.meta
                let album = albumFromPath(f.path)
                var meta = parsed
                if let album {
                    if meta == nil { meta = TakeoutMeta(album: album) }
                    else { meta?.album = album }
                }
                if parsed != nil { withSidecar += 1 }
                if kind == .photo {
                    photos += 1
                    if motion != nil { livePhotos += 1 }
                } else {
                    videos += 1
                }
                let fp = resumeFingerprint(path: f.path, size: f.size)
                let nameFp = f.path.lowercased() == normPath(f.name).lowercased() ? fp : resumeFingerprint(path: f.name, size: f.size)
                items.append(PlannedItem(
                    path: f.path,
                    kind: kind,
                    primary: f,
                    motionVideo: motion,
                    meta: meta,
                    fingerprint: fp,
                    nameFingerprint: nameFp
                ))
            }
        }

        return Plan(items: items, photos: photos, videos: videos, livePhotos: livePhotos, withSidecar: withSidecar, skipped: skipped)
    }

    /// Reconciles EXIF `file` timestamp against Takeout UTC `record` timestamp, matching `photoImport.ts` `takenFrom`.
    public static func takenFrom(file: String?, record: String?, timeZone: TimeZone = .current) -> String? {
        guard let record, let recordDate = parseISO(record) else { return file }
        if let file {
            let hasZone = file.firstMatch(of: /([+-]\d{2}:\d{2}|Z)$/) != nil
            if let fileDate = parseISO(hasZone ? file : "\(file)Z") {
                let offMin = abs(fileDate.timeIntervalSince(recordDate)) / 60.0
                if hasZone {
                    if offMin <= 2.0 { return file }
                } else {
                    let mod15 = offMin.truncatingRemainder(dividingBy: 15.0)
                    if offMin <= 14 * 60 + 2 && min(mod15, 15.0 - mod15) <= 2.0 {
                        return file
                    }
                }
            }
        }
        let sec = timeZone.secondsFromGMT(for: recordDate)
        let sign = sec < 0 ? "-" : "+"
        let absSec = abs(sec)
        let hh = absSec / 3600
        let mm = (absSec % 3600) / 60
        let shifted = recordDate.addingTimeInterval(TimeInterval(sec))
        let base = String(ISOFormatters.shared.formatUTC(shifted).prefix(19))
        return String(format: "%@%@%02d:%02d", base, sign, hh, mm)
    }

    public static func parseISO(_ s: String, defaultTimeZone: TimeZone = .current) -> Date? {
        ISOFormatters.shared.parse(s, defaultTimeZone: defaultTimeZone)
    }
}
