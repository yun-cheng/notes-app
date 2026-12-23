import Foundation
import zlib

public enum ZipError: LocalizedError, Sendable, Equatable {
    case entryExceedsSizeLimit
    case compressedEntryExceedsSizeLimit
    case invalidLocalHeader
    case invalidLocalHeaderOffset
    case truncatedEntry
    case decompressionFailed
    case unsupportedCompressionMethod(UInt16)
    case truncatedArchive
    case unreadableTrailer
    case missingCentralDirectory
    case centralDirectoryExceedsSizeLimit

    public var errorDescription: String? {
        switch self {
        case .entryExceedsSizeLimit:
            return "ZIP entry exceeds size limit."
        case .compressedEntryExceedsSizeLimit:
            return "ZIP compressed entry exceeds size limit."
        case .invalidLocalHeader:
            return "Invalid ZIP local header."
        case .invalidLocalHeaderOffset:
            return "Invalid ZIP local header offset."
        case .truncatedEntry:
            return "Truncated ZIP entry."
        case .decompressionFailed:
            return "Could not decompress ZIP entry."
        case .unsupportedCompressionMethod(let method):
            return "Unsupported ZIP compression method \(method)."
        case .truncatedArchive:
            return "ZIP archive is truncated or empty."
        case .unreadableTrailer:
            return "Could not read ZIP trailer."
        case .missingCentralDirectory:
            return "Not a valid ZIP archive (missing central directory)."
        case .centralDirectoryExceedsSizeLimit:
            return "ZIP central directory exceeds size limit."
        }
    }
}

/// Random-access ZIP/ZIP64 reader (Store and Deflate) with per-entry size caps.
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

    private struct CentralDirectoryLocation {
        let entryCount: UInt64
        let size: UInt64
        let offset: UInt64
    }

    private enum Format {
        static let localFileHeaderSignature: UInt32 = 0x0403_4B50
        static let centralDirectoryHeaderSignature: UInt32 = 0x0201_4B50
        static let eocdSignature: UInt32 = 0x0605_4B50
        static let zip64EocdLocatorSignature: UInt32 = 0x0706_4B50
        static let zip64EocdSignature: UInt32 = 0x0606_4B50

        static let storeMethod: UInt16 = 0
        static let deflateMethod: UInt16 = 8

        static let localHeaderSize = 30
        static let localHeaderNameLengthOffset = 26
        static let localHeaderExtraLengthOffset = 28

        static let eocdMinSize = 22
        static let eocdEntriesOffset = 10
        static let eocdSizeOffset = 12
        static let eocdOffsetField = 16
        /// EOCD fixed size (22) + maximum 16-bit ZIP comment length (65,535).
        static let maxEocdSearchWindow: UInt64 = 65_557

        static let zip64LocatorSize = 20
        static let zip64LocatorEocdOffsetField = 8
        static let zip64EocdMinSize = 56
        static let zip64EntriesOffset = 32
        static let zip64SizeOffset = 40
        static let zip64CdOffsetField = 48

        static let centralHeaderMinSize = 46
        static let cdMethodOffset = 10
        static let cdCompressedSizeOffset = 20
        static let cdUncompressedSizeOffset = 24
        static let cdNameLengthOffset = 28
        static let cdExtraLengthOffset = 30
        static let cdCommentLengthOffset = 32
        static let cdLocalHeaderOffsetField = 42

        static let extraFieldHeaderSize = 4
        static let zip64ExtraFieldHeaderId: UInt16 = 0x0001
        static let zip64Sentinel32: UInt64 = 0xFFFF_FFFF

        static let maxCentralDirectoryBytes: UInt64 = 128 * 1024 * 1024
        static let deflateOverheadAllowance: UInt64 = 64 * 1024
        static let maxEntries: Int = 100_000
        static let maxPathBytes: Int = 1024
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
            throw ZipError.entryExceedsSizeLimit
        }
        let header = try readSlice(offset: entry.localHeaderOffset, length: Format.localHeaderSize)
        guard header.count == Format.localHeaderSize,
              Self.u32(header, 0) == Format.localFileHeaderSignature else {
            throw ZipError.invalidLocalHeader
        }
        let nameLength = UInt64(Self.u16(header, Format.localHeaderNameLengthOffset))
        let extraLength = UInt64(Self.u16(header, Format.localHeaderExtraLengthOffset))
        let (afterHeader, overflowHeader) = entry.localHeaderOffset.addingReportingOverflow(UInt64(Format.localHeaderSize))
        let (afterName, overflowName) = afterHeader.addingReportingOverflow(nameLength)
        let (dataOffset, overflowExtra) = afterName.addingReportingOverflow(extraLength)
        guard !overflowHeader && !overflowName && !overflowExtra else {
            throw ZipError.invalidLocalHeaderOffset
        }
        let compressedLimit: UInt64 = entry.method == Format.storeMethod
            ? UInt64(maxBytes)
            : UInt64(maxBytes) + Format.deflateOverheadAllowance
        guard entry.compressedSize <= compressedLimit else {
            throw ZipError.compressedEntryExceedsSizeLimit
        }
        let raw = try readSlice(offset: dataOffset, length: Int(entry.compressedSize))
        guard raw.count == Int(entry.compressedSize) else {
            throw ZipError.truncatedEntry
        }
        switch entry.method {
        case Format.storeMethod:
            return raw
        case Format.deflateMethod:
            guard let inflated = Self.inflateRaw(raw, maxBytes: maxBytes, expectedSize: entry.uncompressedSize) else {
                throw ZipError.decompressionFailed
            }
            return inflated
        default:
            throw ZipError.unsupportedCompressionMethod(entry.method)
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
            let start = data.startIndex + Int(offset)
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
        let location = try locateCentralDirectory(source: source)
        guard location.size <= Format.maxCentralDirectoryBytes else {
            throw ZipError.centralDirectoryExceedsSizeLimit
        }
        let centralDirectory = try readSlice(source: source, offset: location.offset, length: Int(location.size))
        return parseCentralDirectoryEntries(from: centralDirectory, expectedCount: location.entryCount)
    }

    private static func locateCentralDirectory(source: Source) throws -> CentralDirectoryLocation {
        let total = totalLength(of: source)
        guard total >= UInt64(Format.eocdMinSize) else {
            throw ZipError.truncatedArchive
        }
        let tailLength = Int(min(total, Format.maxEocdSearchWindow))
        let tailOffset = total - UInt64(tailLength)
        let tail = try readSlice(source: source, offset: tailOffset, length: tailLength)
        guard tail.count >= Format.eocdMinSize else {
            throw ZipError.unreadableTrailer
        }

        var eocdOffset: Int?
        for offset in stride(from: tail.count - Format.eocdMinSize, through: 0, by: -1) {
            if u32(tail, offset) == Format.eocdSignature {
                eocdOffset = offset
                break
            }
        }
        guard let eocdOffset else {
            throw ZipError.missingCentralDirectory
        }

        var entryCount = UInt64(u16(tail, eocdOffset + Format.eocdEntriesOffset))
        var size = UInt64(u32(tail, eocdOffset + Format.eocdSizeOffset))
        var offset = UInt64(u32(tail, eocdOffset + Format.eocdOffsetField))

        let locatorOffset = eocdOffset - Format.zip64LocatorSize
        if locatorOffset >= 0 && u32(tail, locatorOffset) == Format.zip64EocdLocatorSignature {
            let zip64EocdOffset = u64(tail, locatorOffset + Format.zip64LocatorEocdOffsetField)
            let zip64Header = try readSlice(source: source, offset: zip64EocdOffset, length: Format.zip64EocdMinSize)
            if zip64Header.count == Format.zip64EocdMinSize && u32(zip64Header, 0) == Format.zip64EocdSignature {
                entryCount = u64(zip64Header, Format.zip64EntriesOffset)
                size = u64(zip64Header, Format.zip64SizeOffset)
                offset = u64(zip64Header, Format.zip64CdOffsetField)
            }
        }

        return CentralDirectoryLocation(entryCount: entryCount, size: size, offset: offset)
    }

    private static func parseCentralDirectoryEntries(from centralDirectory: Data, expectedCount: UInt64) -> [Entry] {
        var entries: [Entry] = []
        var offset = 0
        var parsedCount: UInt64 = 0

        while offset + Format.centralHeaderMinSize <= centralDirectory.count
            && parsedCount < expectedCount
            && entries.count < Format.maxEntries {
            guard u32(centralDirectory, offset) == Format.centralDirectoryHeaderSignature else { break }
            let method = u16(centralDirectory, offset + Format.cdMethodOffset)
            var compressedSize = UInt64(u32(centralDirectory, offset + Format.cdCompressedSizeOffset))
            var uncompressedSize = UInt64(u32(centralDirectory, offset + Format.cdUncompressedSizeOffset))
            let nameLength = Int(u16(centralDirectory, offset + Format.cdNameLengthOffset))
            let extraLength = Int(u16(centralDirectory, offset + Format.cdExtraLengthOffset))
            let commentLength = Int(u16(centralDirectory, offset + Format.cdCommentLengthOffset))
            var localHeaderOffset = UInt64(u32(centralDirectory, offset + Format.cdLocalHeaderOffsetField))

            let recordLength = Format.centralHeaderMinSize + nameLength + extraLength + commentLength
            guard offset + recordLength <= centralDirectory.count else { break }

            let nameStart = offset + Format.centralHeaderMinSize
            let extraStart = nameStart + nameLength
            let extraEnd = extraStart + extraLength

            if nameLength <= Format.maxPathBytes {
                let rawName = String(decoding: centralDirectory.subdata(in: nameStart..<extraStart), as: UTF8.self)

                if compressedSize == Format.zip64Sentinel32
                    || uncompressedSize == Format.zip64Sentinel32
                    || localHeaderOffset == Format.zip64Sentinel32 {
                    applyZip64ExtraField(
                        from: centralDirectory,
                        range: extraStart..<extraEnd,
                        uncompressedSize: &uncompressedSize,
                        compressedSize: &compressedSize,
                        localHeaderOffset: &localHeaderOffset
                    )
                }

                if let cleanPath = sanitizeEntryPath(rawName) {
                    entries.append(Entry(
                        path: cleanPath,
                        method: method,
                        compressedSize: compressedSize,
                        uncompressedSize: uncompressedSize,
                        localHeaderOffset: localHeaderOffset
                    ))
                }
            }

            offset += recordLength
            parsedCount += 1
        }
        return entries
    }

    private static func applyZip64ExtraField(
        from data: Data,
        range: Range<Int>,
        uncompressedSize: inout UInt64,
        compressedSize: inout UInt64,
        localHeaderOffset: inout UInt64
    ) {
        var cursor = range.lowerBound
        while cursor + Format.extraFieldHeaderSize <= range.upperBound {
            let headerId = u16(data, cursor)
            let fieldLength = Int(u16(data, cursor + 2))
            let bodyStart = cursor + Format.extraFieldHeaderSize
            let bodyEnd = min(range.upperBound, bodyStart + fieldLength)
            if headerId == Format.zip64ExtraFieldHeaderId {
                // ZIP64 extra fields omit non-sentinel values and appear in fixed order: uncompressed, compressed, offset.
                var fieldCursor = bodyStart
                if uncompressedSize == Format.zip64Sentinel32 && fieldCursor + 8 <= bodyEnd {
                    uncompressedSize = u64(data, fieldCursor)
                    fieldCursor += 8
                }
                if compressedSize == Format.zip64Sentinel32 && fieldCursor + 8 <= bodyEnd {
                    compressedSize = u64(data, fieldCursor)
                    fieldCursor += 8
                }
                if localHeaderOffset == Format.zip64Sentinel32 && fieldCursor + 8 <= bodyEnd {
                    localHeaderOffset = u64(data, fieldCursor)
                }
                return
            }
            cursor = bodyEnd
        }
    }

    private static func sanitizeEntryPath(_ rawName: String) -> String? {
        let clean = rawName
            .replacingOccurrences(of: "\\", with: "/")
            .trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        if rawName.hasSuffix("/") || clean.isEmpty || clean.split(separator: "/").contains("..") {
            return nil
        }
        return clean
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
