import Foundation

/// Bytes changed in a file, by where they were: a run starting at `at`, as it was.
public struct PlaceRun: Sendable, Hashable {
    public var at: Int
    public var was: Data

    public init(at: Int, was: Data) {
        self.at = at
        self.was = was
    }
}

public typealias PlacePatch = [PlaceRun]

/// Where a photo or video was taken, as its file says it, taken out of the file's bytes before it's sealed, as the web
/// app's `exifPlace.ts` and `videoMeta.ts`: the EXIF GPS directory emptied, XMP's GPS fields and a movie's location
/// blanked, every length and offset kept, the picture untouched. What was changed is kept, to put back for whoever
/// added it (`restore`).
public enum PlaceStrip {
    /// A photo's bytes without where it was taken, and what was changed; nil when its EXIF doesn't read, or it still says
    /// where after. `strict` refuses a kind of file this can't read, too.
    public static func photo(_ data: Data, strict: Bool = false) -> (data: Data, patch: PlacePatch)? {
        var f = Bytes(data)
        if strict, !known(f) { return nil }
        // Where it is, read once: taking a place out changes no length.
        guard let scan = scanRegions(f) else { return nil }
        let regions = scan.regions
        for t in tiffStarts(f, regions, exifItems: scan.exifItems) {
            switch gpsOf(f, t) {
            case .unreadable: return nil
            case .none: break
            case .at(let at, let count): empty(&f, t, at, count)
            }
        }
        // Fail closed when an ISO/HEIF Exif item declares bytes we couldn't locate a TIFF header in.
        for item in scan.exifItems {
            if tiffStarts(f, [item], exifItems: [item]).isEmpty { return nil }
        }
        for t in cr3Gps(f) {
            guard case .at(let at, let count) = ownDirectory(f, t) else { return nil }
            empty(&f, t, at, count)
        }
        for r in clipRanges(f, regions) { f.write(r.lowerBound, 0x20, r.count) }
        for x in xmpFields(f, regions) { f.write(x.range.lowerBound, 0x20, x.range.count) }
        if says(f, regions, exifItems: scan.exifItems) { return nil }
        return (f.patch.isEmpty ? data : Data(f.b), f.patch)
    }

    /// Whether the file says where it was taken.
    public static func saysPlace(_ data: Data) -> Bool {
        let f = Bytes(data)
        let scan = scanRegions(f) ?? (regions: [0..<f.count], exifItems: [])
        return says(f, scan.regions, exifItems: scan.exifItems)
    }

    /// A video's bytes without where it was shot, and what was changed; nil when it's a movie whose header can't be found.
    public static func video(_ data: Data) -> (data: Data, patch: PlacePatch)? {
        let base = data.startIndex
        func head(_ at: Int) -> Bytes { Bytes(data[(base + at)..<min(data.endIndex, base + at + 16)]) }
        var at = 0
        while at + 8 <= data.count {
            let h = head(at)
            var length = h.u32(0)
            let type = h.fourcc(4)
            // Not a movie of this kind (a WebM): nothing this knows of says where.
            if at == 0, !["ftyp", "moov", "wide", "free", "skip", "mdat", "pnot"].contains(type) { return (data, []) }
            if length == 1 { length = h.u64(8) } else if length == 0 { length = data.count - at }
            if length < 8 || length > data.count - at { return nil }
            if type == "moov" {
                let moov = Bytes(data[(base + at)..<(base + at + length)])
                var out = data
                var patch: PlacePatch = []
                for r in moovRanges(moov, 0, moov.count) {
                    let there = (base + at + r.lowerBound)..<(base + at + r.upperBound)
                    patch.append(PlaceRun(at: at + r.lowerBound, was: Data(data[there])))
                    out.replaceSubrange(there, with: repeatElement(UInt8(0x20), count: r.count))
                }
                return (out, patch)
            }
            at += length
        }
        return nil
    }

    /// The bytes with a patch put back: the file as it was. A run that doesn't fit is left out.
    public static func restore(_ data: Data, _ patch: PlacePatch) -> Data {
        var out = data
        // Last written first, so where two overlap, the first's bytes, as they were before any, are what stay.
        for run in patch.reversed() where run.at >= 0 && run.at <= out.count - run.was.count {
            let from = out.startIndex + run.at
            out.replaceSubrange(from..<(from + run.was.count), with: run.was)
        }
        return out
    }

    // MARK: Bytes

    /// A file's bytes. One past the end reads as 0, so a broken file can't stop the app.
    private struct Bytes {
        var b: [UInt8]
        var patch: PlacePatch = []

        init(_ data: Data) { b = [UInt8](data) }

        var count: Int { b.count }
        subscript(_ i: Int) -> Int { i >= 0 && i < b.count ? Int(b[i]) : 0 }
        func u16(_ i: Int, little: Bool = false) -> Int { little ? self[i] | self[i + 1] << 8 : self[i] << 8 | self[i + 1] }
        func u32(_ i: Int, little: Bool = false) -> Int { little ? u16(i, little: true) | u16(i + 2, little: true) << 16 : u16(i) << 16 | u16(i + 2) }
        /// More than any file holds, for one that says so.
        func u64(_ i: Int) -> Int { u32(i) >= 1 << 20 ? 1 << 52 : u32(i) << 32 | u32(i + 4) }
        func uint(_ i: Int, _ size: Int) -> Int? {
            switch size {
            case 0: 0
            case 2: u16(i)
            case 4: u32(i)
            case 8: u64(i)
            default: nil
            }
        }
        func fourcc(_ i: Int) -> String { String(String.UnicodeScalarView((0..<4).map { Unicode.Scalar(UInt8(self[i + $0])) })) }
        func inside(_ at: Int, _ length: Int) -> Bool { at >= 0 && length >= 0 && at <= b.count - length }

        func find(_ pattern: String, _ from: Int, _ to: Int) -> Int? {
            let want = Array(pattern.utf8)
            guard from >= 0, to <= b.count, to - from >= want.count else { return nil }
            return b.withUnsafeBytes { raw in
                guard let base = raw.baseAddress, let hit = memmem(base + from, to - from, want, want.count) else { return nil }
                return base.distance(to: UnsafeRawPointer(hit))
            }
        }

        func all(_ pattern: String, _ from: Int, _ to: Int) -> [Int] {
            var out: [Int] = []
            var at = from
            while let hit = find(pattern, at, to) {
                out.append(hit)
                at = hit + 1
            }
            return out
        }

        mutating func write(_ at: Int, _ value: UInt8, _ length: Int) {
            guard length > 0, inside(at, length) else { return }
            let range = at..<(at + length)
            guard b[range].contains(where: { $0 != value }) else { return }
            patch.append(PlaceRun(at: at, was: Data(b[range])))
            b.replaceSubrange(range, with: repeatElement(value, count: length))
        }
    }

    // MARK: Where a file keeps what it says of itself

    private static func isJpeg(_ f: Bytes, _ at: Int = 0) -> Bool { f[at] == 0xff && f[at + 1] == 0xd8 }
    private static func isTiff(_ f: Bytes, _ at: Int) -> Bool { f.inside(at, 8) && ["II*\0", "MM\0*"].contains(f.fourcc(at)) }
    /// Olympus's ORF and Panasonic's RW2: a TIFF with a mark of its own.
    private static func isRawTiff(_ f: Bytes) -> Bool { f.count >= 8 && ["IIRO", "IIRS", "MMOR", "IIU\0"].contains(f.fourcc(0)) }
    private static func isCr3(_ f: Bytes) -> Bool { f.fourcc(4) == "ftyp" && f.fourcc(8) == "crx " }
    private static func isPng(_ f: Bytes) -> Bool { f[0] == 0x89 && f[1] == 0x50 && f[2] == 0x4e && f[3] == 0x47 }
    private static func known(_ f: Bytes) -> Bool {
        isJpeg(f) || isPng(f) || ["RIFF", "GIF8", "FUJI"].contains(f.fourcc(0)) || (f[0] == 0x42 && f[1] == 0x4d) || f.fourcc(4) == "ftyp" || isTiff(f, 0) || isRawTiff(f)
    }

    /// Only the metadata of a JPEG, PNG, WebP, HEIC, AVIF or CR3; the whole file for any other, or one that doesn't read
    /// as it says it is.
    private static func scanRegions(_ f: Bytes) -> (regions: [Range<Int>], exifItems: [Range<Int>])? {
        if isCr3(f) {
            let found = boxes(f, 0, f.count)?.filter { $0.type != "mdat" }.map { $0.start..<$0.end }
            return (found ?? [0..<f.count], [])
        }
        if isJpeg(f) { return (jpegRegions(f) ?? [0..<f.count], []) }
        if isPng(f) { return (pngRegions(f) ?? [0..<f.count], []) }
        if f.fourcc(0) == "RIFF", f.fourcc(8) == "WEBP" { return (webpRegions(f) ?? [0..<f.count], []) }
        if f.fourcc(4) == "ftyp" {
            if let iso = isoRegions(f) { return iso }
            return ([0..<f.count], [])
        }
        return ([0..<f.count], [])
    }

    /// Where a JPEG's picture data starts, after its EXIF and XMP; nil for one that doesn't read as one.
    private static func jpegHead(_ f: Bytes, _ start: Int) -> Int? {
        var at = start + 2
        while at + 4 <= f.count {
            guard f[at] == 0xff else { return nil }
            let marker = f[at + 1]
            if marker == 0xff { at += 1; continue }
            if marker == 0xda || marker == 0xd9 { return at }
            if marker == 0x01 || (0xd0...0xd8).contains(marker) { at += 2; continue }
            let length = f.u16(at + 2)
            if length < 2 { return nil }
            at += 2 + length
        }
        return nil
    }

    /// Its head, and the heads of the other pictures its MPF index lists (an HDR photo's gain map).
    private static func jpegRegions(_ f: Bytes) -> [Range<Int>]? {
        guard let head = jpegHead(f, 0) else { return nil }
        var regions = [0..<head]
        guard let mpf = f.find("MPF\0", 0, head), isTiff(f, mpf + 4) else { return regions }
        let t = mpf + 4
        let little = f[t] == 0x49
        let ifd = t + f.u32(t + 4, little: little)
        guard f.inside(ifd, 2) else { return nil }
        for i in 0..<f.u16(ifd, little: little) {
            let e = ifd + 2 + i * 12
            guard f.inside(e, 12) else { return nil }
            guard f.u16(e, little: little) == 0xb002 else { continue }
            let entries = t + f.u32(e + 8, little: little)
            let n = f.u32(e + 4, little: little) / 16
            guard f.inside(entries, n * 16) else { return nil }
            for k in stride(from: 1, to: n, by: 1) {
                let offset = f.u32(entries + k * 16 + 8, little: little)
                if offset == 0 { continue }
                guard isJpeg(f, t + offset), let other = jpegHead(f, t + offset) else { return nil }
                regions.append((t + offset)..<other)
            }
        }
        return regions
    }

    private static func pngRegions(_ f: Bytes) -> [Range<Int>]? {
        var regions: [Range<Int>] = []
        var at = 8
        while at + 12 <= f.count {
            let length = f.u32(at)
            let type = f.fourcc(at + 4)
            guard f.inside(at, 12 + length) else { return nil }
            if ["eXIf", "iTXt", "tEXt", "zTXt"].contains(type) { regions.append((at + 4)..<(at + 8 + length)) }
            if type == "IEND" { return regions }
            at += 12 + length
        }
        return nil
    }

    private static func webpRegions(_ f: Bytes) -> [Range<Int>]? {
        var regions: [Range<Int>] = []
        var at = 12
        while at + 8 <= f.count {
            let length = f.u32(at + 4, little: true)
            guard f.inside(at, 8 + length) else { return nil }
            if ["EXIF", "XMP "].contains(f.fourcc(at)) { regions.append(at..<(at + 8 + length)) }
            at += 8 + length + (length & 1)
        }
        return regions
    }

    private struct Box {
        var type: String
        var start: Int
        var body: Int
        var end: Int
    }

    /// An ISO media file's boxes in a span; nil when they don't read, or with `partly` those before that.
    private static func boxes(_ f: Bytes, _ start: Int, _ end: Int, partly: Bool = false) -> [Box]? {
        var found: [Box] = []
        var at = start
        while at + 8 <= end {
            var size = f.u32(at)
            var header = 8
            if size == 1 {
                size = f.u64(at + 8)
                header = 16
            } else if size == 0 {
                size = end - at
            }
            if size < header || size > end - at { return partly ? found : nil }
            found.append(Box(type: f.fourcc(at + 4), start: at, body: at + header, end: at + size))
            at += size
        }
        return found
    }

    /// A HEIC's or AVIF's meta box, and its Exif and XMP items, wherever its item locations put them.
    private static func isoRegions(_ f: Bytes) -> (regions: [Range<Int>], exifItems: [Range<Int>])? {
        guard let meta = boxes(f, 0, f.count)?.first(where: { $0.type == "meta" }),
            let inner = boxes(f, meta.body + 4, meta.end),
            let iinf = inner.first(where: { $0.type == "iinf" }), let iloc = inner.first(where: { $0.type == "iloc" }),
            let infes = boxes(f, iinf.body + 4 + (f[iinf.body] == 0 ? 2 : 4), iinf.end)
        else { return nil }
        var wanted = Set<Int>()
        var exifIds = Set<Int>()
        for x in infes where x.type == "infe" && f[x.body] >= 2 {
            let short = f[x.body] == 2
            let kind = f.fourcc(x.body + (short ? 8 : 10))
            if kind == "Exif" || kind == "mime" {
                let itemId = short ? f.u16(x.body + 4) : f.u32(x.body + 4)
                wanted.insert(itemId)
                if kind == "Exif" { exifIds.insert(itemId) }
            }
        }
        var regions = [meta.start..<meta.end]
        var exifItems: [Range<Int>] = []
        let idat = inner.first(where: { $0.type == "idat" })
        let v = f[iloc.body]
        let methods = v == 1 || v == 2
        let wide = v < 2 ? 2 : 4
        var at = iloc.body + 4
        let offsetSize = f[at] >> 4, lengthSize = f[at] & 15, baseSize = f[at + 1] >> 4
        let indexSize = methods ? f[at + 1] & 15 : 0
        at += 2
        var left = f.uint(at, wide) ?? 0
        at += wide
        while left > 0 {
            left -= 1
            if at > iloc.end { return nil }
            let id = f.uint(at, wide) ?? 0
            at += wide
            let method = methods ? f[at + 1] & 15 : 0
            at += methods ? 4 : 2
            guard let base = f.uint(at, baseSize) else { return nil }
            at += baseSize
            let extents = f.u16(at)
            at += 2
            for _ in 0..<extents {
                if at > iloc.end { return nil }
                at += indexSize
                let offset = f.uint(at, offsetSize)
                at += offsetSize
                let length = f.uint(at, lengthSize)
                at += lengthSize
                if !wanted.contains(id) { continue }
                if method == 1 {
                    // In the meta box's idat box (method 1): already inside `meta` region, but track Exif item extent too.
                    if exifIds.contains(id), let idat, let offset, let length {
                        let start = idat.body + base + offset
                        let end = length > 0 ? start + length : idat.end
                        if start >= idat.body && end <= idat.end && start < end {
                            exifItems.append(start..<end)
                        }
                    }
                    continue
                }
                guard method == 0, let offset, let length, f.inside(base + offset, length) else { return nil }
                let span = (base + offset)..<(length > 0 ? base + offset + length : f.count)
                regions.append(span)
                if exifIds.contains(id) { exifItems.append(span) }
            }
        }
        return (regions, exifItems)
    }

    // MARK: What says where

    private static func tiffStarts(_ f: Bytes, _ regions: [Range<Int>], exifItems: [Range<Int>] = []) -> Set<Int> {
        var starts = Set<Int>()
        for r in regions {
            if r.lowerBound == 0, isTiff(f, 0) || isRawTiff(f) { starts.insert(0) }
            for (mark, skip) in [("Exif\0\0", 6), ("eXIf", 4), ("EXIF", 8)] {
                for i in f.all(mark, r.lowerBound, r.upperBound) where isTiff(f, i + skip) { starts.insert(i + skip) }
            }
        }
        // Per ISO/IEC 23008-12 Annex A.2.1 (HEIF/AVIF), an `Exif` item starts with a 4-byte `exif_tiff_header_offset`
        // followed by the TIFF header at `4 + offset` (often 0, with no `"Exif\0\0"` prefix).
        for item in exifItems where item.count >= 12 {
            let rel = f.u32(item.lowerBound)
            let tiffAt = item.lowerBound + 4 + rel
            if tiffAt >= item.lowerBound + 4, tiffAt < item.upperBound, isTiff(f, tiffAt) {
                starts.insert(tiffAt)
            }
        }
        return starts
    }

    /// Canon's CR3 keeps its GPS in a box of its own (CMT4), a TIFF whose own directory is the GPS one.
    private static func cr3Gps(_ f: Bytes) -> [Int] {
        guard isCr3(f) else { return [] }
        func within(_ from: Int, _ to: Int, _ type: String) -> [Box] { (boxes(f, from, to) ?? []).filter { $0.type == type } }
        var found: [Int] = []
        for moov in within(0, f.count, "moov") {
            for uuid in within(moov.body, moov.end, "uuid") {
                for gps in within(uuid.body + 16, uuid.end, "CMT4") where isTiff(f, gps.body) { found.append(gps.body) }
            }
        }
        return found
    }

    private enum Gps {
        case none, unreadable
        case at(Int, count: Int)
    }

    private static func directory(_ f: Bytes, _ at: Int, little: Bool) -> Gps {
        guard f.inside(at, 2) else { return .unreadable }
        let count = f.u16(at, little: little)
        return f.inside(at + 2, count * 12) ? .at(at, count: count) : .unreadable
    }

    private static func ownDirectory(_ f: Bytes, _ t: Int) -> Gps {
        let little = f[t] == 0x49
        return directory(f, t + f.u32(t + 4, little: little), little: little)
    }

    private static func gpsOf(_ f: Bytes, _ t: Int) -> Gps {
        guard case .at(let ifd, let count) = ownDirectory(f, t) else { return .unreadable }
        let little = f[t] == 0x49
        for i in 0..<count where f.u16(ifd + 2 + i * 12, little: little) == 0x8825 {
            return directory(f, t + f.u32(ifd + 2 + i * 12 + 8, little: little), little: little)
        }
        return .none
    }

    private static func empty(_ f: inout Bytes, _ t: Int, _ at: Int, _ count: Int) {
        let little = f[t] == 0x49
        let sizes = [0, 1, 1, 2, 4, 8, 1, 1, 2, 4, 8, 4, 8]
        for k in 0..<count {
            let e = at + 2 + k * 12
            let type = f.u16(e + 2, little: little)
            let size = (type > 0 && type < sizes.count ? sizes[type] : 1) * f.u32(e + 4, little: little)
            if size > 4 { f.write(t + f.u32(e + 8, little: little), 0, size) }
            f.write(e, 0, 12)
        }
        f.write(at, 0, 2)
    }

    private static let xmpField = try! NSRegularExpression(
        pattern: #"GPS(?:Latitude|Longitude|Altitude|DestLatitude|DestLongitude|DestBearing|ImgDirection|Speed|TimeStamp)(Ref)?\s*(?:=\s*"([^"]*)"|=\s*'([^']*)'|>([^<]*)<)"#)

    /// Each GPS field's value in the file's XMP, and whether it's only a reference (N, E).
    private static func xmpFields(_ f: Bytes, _ regions: [Range<Int>]) -> [(range: Range<Int>, ref: Bool)] {
        var out: [(range: Range<Int>, ref: Bool)] = []
        for r in regions {
            var from = r.lowerBound
            while let start = ["<x:xmpmeta", "<rdf:RDF"].compactMap({ f.find($0, from, r.upperBound) }).min() {
                let end = ["</x:xmpmeta>", "</rdf:RDF>"].compactMap { c in f.find(c, start, r.upperBound).map { $0 + c.utf8.count } }.max() ?? r.upperBound
                // Latin-1, so each character is one byte, where it was.
                if let text = String(bytes: f.b[start..<end], encoding: .isoLatin1) {
                    for m in xmpField.matches(in: text, range: NSRange(location: 0, length: end - start)) {
                        let value = [2, 3, 4].map { m.range(at: $0) }.first { $0.location != NSNotFound }
                        if let value {
                            out.append(((start + value.location)..<(start + value.location + value.length), m.range(at: 1).location != NSNotFound))
                        }
                    }
                }
                from = end
            }
        }
        return out
    }

    /// The bytes saying where the clip a motion photo carries was shot: after a JPEG's picture, or in a HEIC's own box.
    private static func clipRanges(_ f: Bytes, _ regions: [Range<Int>]) -> [Range<Int>] {
        var starts: [Int] = []
        func ftyps(_ from: Int, _ to: Int) { starts += f.all("ftyp", from, to).filter { $0 >= from + 4 }.map { $0 - 4 } }
        if isJpeg(f), let head = regions.first?.upperBound {
            if f.fourcc(f.count - 4) == "SEFT" || ["MotionPhoto", "MicroVideo"].contains(where: { f.find($0, 0, head) != nil }) { ftyps(head < f.count ? head : 0, f.count) }
        } else if f.fourcc(4) == "ftyp", !isCr3(f) {
            for x in boxes(f, 0, f.count) ?? [] where x.type == "mpvd" || x.type == "sefd" { ftyps(x.body, x.end) }
        }
        return starts.flatMap { at in
            (boxes(f, at, f.count, partly: true) ?? []).filter { $0.type == "moov" }.flatMap { moovRanges(f, $0.start, $0.end) }
        }
    }

    /// The bytes of a movie's header box saying where it was shot: an iPhone's metadata keys, Android's `©xyz`, 3GPP's `loci`.
    private static func moovRanges(_ f: Bytes, _ start: Int, _ end: Int) -> [Range<Int>] {
        var out: [Range<Int>] = []
        func add(_ from: Int, _ to: Int) { if from < to { out.append(from..<to) } }
        func inner(_ from: Int, _ to: Int) -> [Box] { boxes(f, from, to, partly: true) ?? [] }
        func visit(_ list: [Box]) {
            for x in list {
                switch x.type {
                case "udta": visit(inner(x.body, x.end))
                case "\u{a9}xyz": add(x.body + 4, min(x.end, x.body + 4 + f.u16(x.body)))
                case "loci": add(x.body + 6, x.end)
                case "meta":
                    // QuickTime's isn't a full box, ISO's is: its contents start 4 bytes on.
                    let parts = inner(f.fourcc(x.body + 4) == "hdlr" ? x.body : x.body + 4, x.end)
                    guard let ilst = parts.first(where: { $0.type == "ilst" }) else { break }
                    let keys = parts.first(where: { $0.type == "keys" })
                    let names = keys.map { k in inner(k.body + 8, k.end).map { String(decoding: f.b[$0.body..<$0.end], as: UTF8.self) } } ?? []
                    for item in inner(ilst.body, ilst.end) {
                        if item.type == "\u{a9}xyz" {
                            // Standard ISO/iTunes MP4 (`moov -> udta -> meta -> ilst -> ©xyz -> data`).
                            for value in inner(item.body, item.end) where value.type == "data" {
                                add(value.body + 8, value.end)
                            }
                            continue
                        }
                        let n = f.u32(item.body - 4) - 1
                        guard names.indices.contains(n), names[n].hasPrefix("com.apple.quicktime.location.") else { continue }
                        for value in inner(item.body, item.end) where value.type == "data" {
                            add(value.body + 8, value.end)
                        }
                    }
                default: break
                }
            }
        }
        visit(inner(start + 8, end))
        return out
    }

    private static func says(_ f: Bytes, _ regions: [Range<Int>], exifItems: [Range<Int>] = []) -> Bool {
        func holds(_ gps: Gps) -> Bool { if case .at(_, let count) = gps { count > 0 } else { false } }
        if tiffStarts(f, regions, exifItems: exifItems).contains(where: { holds(gpsOf(f, $0)) }) || cr3Gps(f).contains(where: { holds(ownDirectory(f, $0)) }) { return true }
        if xmpFields(f, regions).contains(where: { !$0.ref && f.b[$0.range].contains { $0 > 0x20 } }) { return true }
        return clipRanges(f, regions).contains { f.b[$0].contains { $0 != 0x20 && $0 != 0 } }
    }
}

/// What's kept of where a photo was taken (`photo_places`), for whoever added it: the point, and what was taken out of
/// its files before they were sealed, by attachment ID. Either may be missing.
public struct PlaceRecord: Sendable, Hashable {
    public var place: PhotoPlace?
    public var patches: [String: PlacePatch]

    public init(place: PhotoPlace? = nil, patches: [String: PlacePatch] = [:]) {
        self.place = place
        self.patches = patches.filter { !$0.value.isEmpty }
    }

    public var isEmpty: Bool { place == nil && patches.isEmpty }

    public var jsonString: String {
        var o: [String: JSONValue] = [:]
        if let place {
            o["lat"] = .double(place.lat)
            o["lng"] = .double(place.lng)
        }
        if !patches.isEmpty {
            o["patches"] = .object(patches.mapValues { .array($0.map { .array([.int(Int64($0.at)), .string($0.was.base64EncodedString())]) }) })
        }
        return (try? JSONEncoder().encode(JSONValue.object(o))).map { String(decoding: $0, as: UTF8.self) } ?? "{}"
    }

    public static func parse(_ text: String) -> PlaceRecord? {
        guard let v = try? JSONDecoder().decode(JSONValue.self, from: Data(text.utf8)), case .object = v else { return nil }
        var patches: [String: PlacePatch] = [:]
        for (id, runs) in v["patches"]?.objectValue ?? [:] {
            guard case .array(let list) = runs else { continue }
            patches[id] = list.compactMap { run in
                guard case .array(let pair) = run, pair.count == 2, let was = pair[1].stringValue.flatMap({ Data(base64Encoded: $0) }) else { return nil }
                switch pair[0] {
                case .int(let at): return PlaceRun(at: Int(at), was: was)
                case .double(let at) where at >= 0 && at < 1e15: return PlaceRun(at: Int(at), was: was)
                default: return nil
                }
            }
        }
        return PlaceRecord(place: PhotoPlace.parse(text), patches: patches)
    }
}
