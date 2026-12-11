import Foundation
import zlib

/// Streaming, random-access ZIP reader supporting Store (0) and Deflate (8), ZIP64 sizes/offsets,
/// and strict per-entry output caps so large Takeout/Telegram ZIPs never exhaust memory.
public final class ZipReader: Sendable {
    public struct Entry: Sendable, Hashable {
        public let path: String
        public let method: UInt16
        public let compressedSize: UInt64
        public let uncompressedSize: UInt64
        public let localHeaderOffset: UInt64
    }

    private enum Source: Sendable {
        case data(Data)
        case file(URL, UInt64)
    }

    private let source: Source
    public let entries: [Entry]

    public init(data: Data) throws {
        self.source = .data(data)
        self.entries = try Self.parseCentralDirectory(source: .data(data))
    }

    public init(url: URL) throws {
        let attrs = try FileManager.default.attributesOfItem(atPath: url.path)
        let size = (attrs[.size] as? NSNumber)?.uint64Value ?? 0
        let src = Source.file(url, size)
        self.source = src
        self.entries = try Self.parseCentralDirectory(source: src)
    }

    /// Reads and decompresses a single entry, enforcing `maxBytes` during inflation and Store reads.
    public func read(_ entry: Entry, maxBytes: Int = 256 * 1024 * 1024) throws -> Data {
        guard maxBytes >= 0, entry.uncompressedSize <= UInt64(maxBytes) else {
            throw NSError(domain: "ZipReader", code: 1, userInfo: [NSLocalizedDescriptionKey: "ZIP entry exceeds size limit."])
        }
        let header = try readSlice(offset: entry.localHeaderOffset, length: 30)
        guard header.count == 30, Self.u32(header, 0) == 0x0403_4B50 else {
            throw NSError(domain: "ZipReader", code: 2, userInfo: [NSLocalizedDescriptionKey: "Invalid ZIP local header."])
        }
        let nameLen = UInt64(Self.u16(header, 26))
        let extraLen = UInt64(Self.u16(header, 28))
        let (o1, ov1) = entry.localHeaderOffset.addingReportingOverflow(30)
        let (o2, ov2) = o1.addingReportingOverflow(nameLen)
        let (dataOffset, ov3) = o2.addingReportingOverflow(extraLen)
        guard !ov1 && !ov2 && !ov3 else {
            throw NSError(domain: "ZipReader", code: 2, userInfo: [NSLocalizedDescriptionKey: "Invalid ZIP local header offset."])
        }
        let compLimit: UInt64 = entry.method == 0 ? UInt64(maxBytes) : UInt64(maxBytes) + 64 * 1024
        guard entry.compressedSize <= compLimit else {
            throw NSError(domain: "ZipReader", code: 1, userInfo: [NSLocalizedDescriptionKey: "ZIP compressed entry exceeds size limit."])
        }
        let raw = try readSlice(offset: dataOffset, length: Int(entry.compressedSize))
        guard raw.count == Int(entry.compressedSize) else {
            throw NSError(domain: "ZipReader", code: 5, userInfo: [NSLocalizedDescriptionKey: "Truncated ZIP entry."])
        }
        switch entry.method {
        case 0:
            return raw
        case 8:
            guard let inflated = Self.inflateRaw(raw, maxBytes: maxBytes, expectedSize: entry.uncompressedSize) else {
                throw NSError(domain: "ZipReader", code: 3, userInfo: [NSLocalizedDescriptionKey: "Could not decompress ZIP entry."])
            }
            return inflated
        default:
            throw NSError(domain: "ZipReader", code: 4, userInfo: [NSLocalizedDescriptionKey: "Unsupported ZIP compression method \(entry.method)."])
        }
    }

    private func readSlice(offset: UInt64, length: Int) throws -> Data {
        try Self.readSlice(source: source, offset: offset, length: length)
    }

    private static func readSlice(source: Source, offset: UInt64, length: Int) throws -> Data {
        guard length >= 0 else { return Data() }
        switch source {
        case .data(let data):
            let count = UInt64(data.count)
            guard offset <= count, UInt64(length) <= count - offset else { return Data() }
            let start = Int(offset)
            return data.subdata(in: start..<(start + length))
        case .file(let url, let totalSize):
            guard offset <= totalSize else { return Data() }
            let avail = Int(min(UInt64(length), totalSize - offset))
            guard avail > 0 else { return Data() }
            let fh = try FileHandle(forReadingFrom: url)
            defer { try? fh.close() }
            try fh.seek(toOffset: offset)
            return try fh.read(upToCount: avail) ?? Data()
        }
    }

    private static func totalLength(of source: Source) -> UInt64 {
        switch source {
        case .data(let d): UInt64(d.count)
        case .file(_, let size): size
        }
    }

    private static func parseCentralDirectory(source: Source) throws -> [Entry] {
        let total = totalLength(of: source)
        guard total >= 22 else {
            throw NSError(domain: "ZipReader", code: 6, userInfo: [NSLocalizedDescriptionKey: "ZIP archive is truncated or empty."])
        }
        let tailLen = Int(min(total, 65_557))
        let tailOffset = total - UInt64(tailLen)
        let tail = try readSlice(source: source, offset: tailOffset, length: tailLen)
        guard tail.count >= 22 else {
            throw NSError(domain: "ZipReader", code: 6, userInfo: [NSLocalizedDescriptionKey: "Could not read ZIP trailer."])
        }

        var eocdRel = -1
        for i in stride(from: tail.count - 22, through: 0, by: -1) {
            if u32(tail, i) == 0x0605_4B50 {
                eocdRel = i
                break
            }
        }
        guard eocdRel >= 0 else {
            throw NSError(domain: "ZipReader", code: 7, userInfo: [NSLocalizedDescriptionKey: "Not a valid ZIP archive (missing central directory)."])
        }

        var cdEntries = UInt64(u16(tail, eocdRel + 10))
        var cdSize = UInt64(u32(tail, eocdRel + 12))
        var cdOffset = UInt64(u32(tail, eocdRel + 16))

        // ZIP64 End of Central Directory Locator (20 bytes before EOCD).
        if eocdRel >= 20 && u32(tail, eocdRel - 20) == 0x0706_4B50 {
            let zip64Offset = u64(tail, eocdRel - 12)
            let z64 = try readSlice(source: source, offset: zip64Offset, length: 56)
            if z64.count == 56 && u32(z64, 0) == 0x0606_4B50 {
                cdEntries = u64(z64, 32)
                cdSize = u64(z64, 40)
                cdOffset = u64(z64, 48)
            }
        }

        // Guard against absurdly huge/corrupt central directories (> 128 MB).
        guard cdSize <= 128 * 1024 * 1024 else {
            throw NSError(domain: "ZipReader", code: 8, userInfo: [NSLocalizedDescriptionKey: "ZIP central directory exceeds size limit."])
        }
        let cd = try readSlice(source: source, offset: cdOffset, length: Int(cdSize))
        var out: [Entry] = []
        var at = 0
        var count: UInt64 = 0
        while at + 46 <= cd.count && count < cdEntries {
            guard u32(cd, at) == 0x0201_4B50 else { break }
            let method = u16(cd, at + 10)
            var comp = UInt64(u32(cd, at + 20))
            var uncomp = UInt64(u32(cd, at + 24))
            let nameLen = Int(u16(cd, at + 28))
            let extraLen = Int(u16(cd, at + 30))
            let commentLen = Int(u16(cd, at + 32))
            var localOff = UInt64(u32(cd, at + 42))
            guard at + 46 + nameLen + extraLen + commentLen <= cd.count else { break }

            let nameData = cd.subdata(in: (at + 46)..<(at + 46 + nameLen))
            let rawName = String(decoding: nameData, as: UTF8.self)
            let extraStart = at + 46 + nameLen
            let extraEnd = extraStart + extraLen
            // Parse ZIP64 extra field (header ID 0x0001) if needed.
            if comp == 0xFFFF_FFFF || uncomp == 0xFFFF_FFFF || localOff == 0xFFFF_FFFF {
                var ex = extraStart
                while ex + 4 <= extraEnd {
                    let hid = u16(cd, ex)
                    let hlen = Int(u16(cd, ex + 2))
                    let bodyStart = ex + 4
                    let bodyEnd = min(extraEnd, bodyStart + hlen)
                    if hid == 0x0001 {
                        var p = bodyStart
                        if uncomp == 0xFFFF_FFFF && p + 8 <= bodyEnd { uncomp = u64(cd, p); p += 8 }
                        if comp == 0xFFFF_FFFF && p + 8 <= bodyEnd { comp = u64(cd, p); p += 8 }
                        if localOff == 0xFFFF_FFFF && p + 8 <= bodyEnd { localOff = u64(cd, p) }
                        break
                    }
                    ex = bodyEnd
                }
            }

            at += 46 + nameLen + extraLen + commentLen
            count += 1

            let clean = rawName.replacingOccurrences(of: "\\", with: "/").trimmingCharacters(in: CharacterSet(charactersIn: "/"))
            // Reject directory entries and path traversal.
            if rawName.hasSuffix("/") || clean.isEmpty || clean.split(separator: "/").contains("..") { continue }
            out.append(Entry(path: clean, method: method, compressedSize: comp, uncompressedSize: uncomp, localHeaderOffset: localOff))
        }
        return out
    }

    /// Raw DEFLATE decompression (`windowBits = -15`) with strict output cap.
    public static func inflateRaw(_ data: Data, maxBytes: Int, expectedSize: UInt64 = 0) -> Data? {
        if data.isEmpty { return Data() }
        guard maxBytes >= 0 else { return nil }
        var stream = z_stream()
        guard inflateInit2_(&stream, -15, ZLIB_VERSION, Int32(MemoryLayout<z_stream>.size)) == Z_OK else { return nil }
        defer { inflateEnd(&stream) }

        var output = Data()
        if expectedSize > 0 {
            output.reserveCapacity(Int(min(expectedSize, UInt64(maxBytes))))
        }
        let chunkSize = 32 * 1024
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

    private static func u16(_ d: Data, _ at: Int) -> UInt16 {
        UInt16(d[d.startIndex + at]) | (UInt16(d[d.startIndex + at + 1]) << 8)
    }

    private static func u32(_ d: Data, _ at: Int) -> UInt32 {
        UInt32(u16(d, at)) | (UInt32(u16(d, at + 2)) << 16)
    }

    private static func u64(_ d: Data, _ at: Int) -> UInt64 {
        UInt64(u32(d, at)) | (UInt64(u32(d, at + 4)) << 32)
    }
}
