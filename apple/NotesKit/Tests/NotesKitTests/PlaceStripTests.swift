import Foundation
import ImageIO
import Testing

@testable import NotesKit

/// The web app's `exifPlace.test.ts`, on the same files.
struct PlaceStripTests {
    static func ascii(_ s: String) -> [UInt8] { s.unicodeScalars.map { UInt8($0.value) } }
    static func be32(_ n: Int) -> [UInt8] { [24, 16, 8, 0].map { UInt8(n >> $0 & 255) } }
    static func box(_ type: String, _ body: [UInt8]) -> [UInt8] { be32(8 + body.count) + ascii(type) + body }
    /// A big-endian TIFF whose GPS directory has one entry: GPSLatitudeRef "N".
    static let tiff: [UInt8] = [0x4d, 0x4d, 0, 0x2a, 0, 0, 0, 8, 0, 1, 0x88, 0x25, 0, 4, 0, 0, 0, 1, 0, 0, 0, 26, 0, 0, 0, 0, 0, 1, 0, 1, 0, 2, 0, 0, 0, 2, 0x4e, 0, 0, 0, 0, 0, 0, 0]
    static let exif = ascii("Exif\0\0") + tiff
    static let shot = "+34.9671+135.7727/"
    static let clip = box("ftyp", ascii("mp42")) + box("mdat", [1, 2, 3]) + box("moov", box("udta", box("\u{a9}xyz", [0, UInt8(shot.count), 0, 0] + ascii(shot))))

    func check(_ bytes: [UInt8], strict: Bool = false) throws {
        let file = Data(bytes)
        #expect(PlaceStrip.saysPlace(file))
        let out = try #require(PlaceStrip.photo(file, strict: strict))
        #expect(!PlaceStrip.saysPlace(out.data))
        #expect(out.data.count == file.count)
        #expect(PlaceStrip.restore(out.data, out.patch) == file)
    }

    @Test func jpegHeadOnly() throws {
        let picture: [UInt8] = [0xff, 0xda, 0, 2] + Self.exif + [0xff, 0xd9]
        let file = [0xff, 0xd8, 0xff, 0xe1, 0, UInt8(Self.exif.count + 2)] + Self.exif + picture
        try check(file)
        #expect(Array(try #require(PlaceStrip.photo(Data(file))).data.suffix(picture.count)) == picture)
    }

    @Test func heicItem() throws {
        let iinf = Self.box("iinf", [0, 0, 0, 0, 0, 1] + Self.box("infe", [2, 0, 0, 0, 0, 1, 0, 0] + Self.ascii("Exif") + [0]))
        let ftyp = Self.box("ftyp", Self.ascii("heicmif1"))
        let item: [UInt8] = [0, 0, 0, 6] + Self.exif
        func meta(_ offset: Int, len: Int) -> [UInt8] {
            Self.box("meta", [0, 0, 0, 0] + iinf + Self.box("iloc", [0, 0, 0, 0, 0x44, 0, 0, 1, 0, 1, 0, 0, 0, 1] + Self.be32(offset) + Self.be32(len)))
        }
        let before = ftyp.count + meta(0, len: item.count).count + 8 + 4096
        try check(ftyp + meta(before, len: item.count) + Self.box("mdat", [UInt8](repeating: 7, count: 4096) + item))

        // ISO/IEC 23008-12 Annex A.2.1: valid HEIC/AVIF Exif item with `exif_tiff_header_offset == 0` (no "Exif\0\0" prefix).
        let zeroOffsetItem: [UInt8] = [0, 0, 0, 0] + Self.tiff
        let beforeZero = ftyp.count + meta(0, len: zeroOffsetItem.count).count + 8 + 4096
        try check(ftyp + meta(beforeZero, len: zeroOffsetItem.count) + Self.box("mdat", [UInt8](repeating: 7, count: 4096) + zeroOffsetItem), strict: true)

        // Fail closed when an Exif item holds unreadable bytes with no TIFF header.
        let garbageItem: [UInt8] = [0, 0, 0, 0] + [UInt8](repeating: 0xAA, count: 32)
        let beforeGarbage = ftyp.count + meta(0, len: garbageItem.count).count + 8 + 4096
        #expect(PlaceStrip.photo(Data(ftyp + meta(beforeGarbage, len: garbageItem.count) + Self.box("mdat", [UInt8](repeating: 7, count: 4096) + garbageItem)), strict: true) == nil)
    }

    @Test func xmpFields() throws {
        let xmp = Self.ascii("<x:xmpmeta>\r\n<rdf:RDF><rdf:Description exif:GPSLatitude=\"34,58.0N\" exif:GPSLatitudeRef=\"N\"/></rdf:RDF></x:xmpmeta>")
        let file: [UInt8] = [0xff, 0xd8, 0xff, 0xe1, 0, UInt8(xmp.count + 2)] + xmp + [0xff, 0xda, 0, 2, 0xff, 0xd9]
        try check(file)
        let text = String(data: try #require(PlaceStrip.photo(Data(file))).data, encoding: .isoLatin1)
        #expect(text?.contains("exif:GPSLatitude=\"        \"") == true)

        // Single-quoted XMP GPS attributes must also be stripped.
        let singleXmp = Self.ascii("<x:xmpmeta><rdf:RDF><rdf:Description exif:GPSLatitude='34,58.0N' exif:GPSLatitudeRef='N'/></rdf:RDF></x:xmpmeta>")
        let singleFile: [UInt8] = [0xff, 0xd8, 0xff, 0xe1, 0, UInt8(singleXmp.count + 2)] + singleXmp + [0xff, 0xda, 0, 2, 0xff, 0xd9]
        try check(singleFile)
        let singleText = String(data: try #require(PlaceStrip.photo(Data(singleFile))).data, encoding: .isoLatin1)
        #expect(singleText?.contains("exif:GPSLatitude='        '") == true)
    }

    @Test func rawFiles() throws {
        let gps: [UInt8] = [0x4d, 0x4d, 0, 0x2a, 0, 0, 0, 8, 0, 1, 0, 1, 0, 2, 0, 0, 0, 2, 0x4e, 0, 0, 0, 0, 0, 0, 0]
        try check(Self.tiff, strict: true)
        try check(Self.ascii("MMOR") + Self.tiff.dropFirst(4), strict: true)
        try check(Self.box("ftyp", Self.ascii("crx 0001")) + Self.box("moov", Self.box("uuid", [UInt8](repeating: 9, count: 16) + Self.box("CMT4", gps))) + Self.box("mdat", [1, 2, 3]), strict: true)
        #expect(PlaceStrip.photo(Data(repeating: 3, count: 40), strict: true) == nil)
    }

    @Test func clipsAndVideos() throws {
        let xmp = Self.ascii("<x:xmpmeta GCamera:MotionPhoto=\"1\"></x:xmpmeta>")
        try check([0xff, 0xd8, 0xff, 0xe1, 0, UInt8(xmp.count + 2)] + xmp + [0xff, 0xda, 0, 2, 5, 0xff, 0xd9] + Self.clip)
        try check(Self.box("ftyp", Self.ascii("heicmif1")) + Self.box("mdat", [4]) + Self.box("mpvd", Self.clip))
        // An iPhone's, in its metadata keys. From a slice, whose indices don't start at 0.
        let name = Self.ascii("com.apple.quicktime.location.ISO6709")
        let keys = Self.box("keys", [0, 0, 0, 0, 0, 0, 0, 1] + Self.box("mdta", name))
        let value = Self.box("data", [0, 0, 0, 1, 0, 0, 0, 0] + Self.ascii(Self.shot))
        let ilst = Self.box("ilst", Self.be32(8 + value.count) + [0, 0, 0, 1] + value)
        let mov = Self.box("ftyp", Self.ascii("qt  ")) + Self.box("moov", Self.box("meta", Self.box("hdlr", [0, 0, 0, 0]) + keys + ilst))
        // ISO/iTunes MP4 with `moov -> udta -> meta -> ilst -> ©xyz -> data` (no `keys` box).
        let itunesIlst = Self.box("ilst", Self.box("\u{a9}xyz", value))
        let itunesMp4 = Self.box("ftyp", Self.ascii("mp42")) + Self.box("moov", Self.box("udta", Self.box("meta", [0, 0, 0, 0] + Self.box("hdlr", [0, 0, 0, 0]) + itunesIlst)))
        for file in [Data(Self.clip), Data([9, 9] + mov).dropFirst(2), Data(itunesMp4)] {
            let out = try #require(PlaceStrip.video(file))
            #expect(String(data: out.data, encoding: .isoLatin1)?.contains(Self.shot) == false)
            #expect(PlaceStrip.restore(out.data, out.patch) == file)
        }
        #expect(PlaceStrip.video(Data(Self.box("ftyp", Self.ascii("mp42")))) == nil)
    }

    /// Files as the system writes them, read back by it after: no place, the rest of what they say and the picture kept.
    @Test(arguments: ["public.jpeg", "public.heic", "public.png", "public.tiff"]) func systemFiles(type: String) throws {
        let context = try #require(CGContext(data: nil, width: 64, height: 48, bitsPerComponent: 8, bytesPerRow: 0, space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue))
        let out = NSMutableData()
        // A Mac without a HEIC encoder (a CI machine) has nothing to check there.
        guard let image = context.makeImage(), let file = CGImageDestinationCreateWithData(out, type as CFString, 1, nil) else { return }
        let gps: [CFString: Any] = [kCGImagePropertyGPSLatitude: 34.9671, kCGImagePropertyGPSLatitudeRef: "N", kCGImagePropertyGPSLongitude: 135.7727, kCGImagePropertyGPSLongitudeRef: "E"]
        CGImageDestinationAddImage(file, image, [kCGImagePropertyGPSDictionary: gps, kCGImagePropertyTIFFDictionary: [kCGImagePropertyTIFFModel: "Test camera"]] as CFDictionary)
        guard CGImageDestinationFinalize(file) else { return }
        func read(_ data: Data) throws -> [CFString: Any] {
            let source = try #require(CGImageSourceCreateWithData(data as CFData, nil))
            #expect(CGImageSourceCreateImageAtIndex(source, 0, nil) != nil)
            return try #require(CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any])
        }
        func latitude(_ p: [CFString: Any]) -> Any? { (p[kCGImagePropertyGPSDictionary] as? [CFString: Any])?[kCGImagePropertyGPSLatitude] }
        #expect(latitude(try read(out as Data)) != nil)
        let clean = try #require(PlaceStrip.photo(out as Data, strict: true))
        let after = try read(clean.data)
        #expect(latitude(after) == nil)
        // A PNG's chunk no longer matches its checksum, so readers leave all it says out.
        if type != "public.png" { #expect((after[kCGImagePropertyTIFFDictionary] as? [CFString: Any])?[kCGImagePropertyTIFFModel] as? String == "Test camera") }
        #expect(PlaceStrip.restore(clean.data, clean.patch) == out as Data)
    }

    /// Whatever the bytes, it answers rather than stopping the app.
    @Test func brokenFiles() {
        var seed: UInt64 = 7
        func next() -> Int { seed = seed &* 6_364_136_223_846_793_005 &+ 1_442_695_040_888_963_407; return Int(seed >> 33) }
        let good = [[0xff, 0xd8, 0xff, 0xe1, 0, UInt8(Self.exif.count + 2)] + Self.exif + [0xff, 0xda, 0, 2], Self.tiff, Self.clip, Self.box("ftyp", Self.ascii("crx ")) + Self.clip]
        for _ in 0..<4000 {
            var bytes = good[next() % good.count]
            for _ in 0..<(next() % 6) { bytes[next() % bytes.count] = UInt8(next() % 256) }
            let file = Data(bytes.prefix(next() % (bytes.count + 1)))
            if let out = PlaceStrip.photo(file) { #expect(PlaceStrip.restore(out.data, out.patch) == file) }
            _ = PlaceStrip.video(file)
        }
    }

    @Test func records() {
        let record = PlaceRecord(place: PhotoPlace(lat: 35.5, lng: 135), patches: ["p-original": [PlaceRun(at: 3, was: Data([1, 2]))]])
        #expect(PlaceRecord.parse(record.jsonString) == record)
        // As the web app writes one without a point.
        #expect(PlaceRecord.parse(#"{"patches":{"p":[[3,"AQI="]]}}"#) == PlaceRecord(patches: ["p": [PlaceRun(at: 3, was: Data([1, 2]))]]))
    }
}
