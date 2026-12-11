import Foundation
import Testing

@testable import NotesKit

@Suite struct Wave3Tests {
    /// Builds a minimal single-entry Deflate (method 8) ZIP archive for testing decompression and zip-bomb checks.
    private func makeDeflateZip(path: String, compressed: Data, uncompressedSize: UInt32, crc: UInt32) -> Data {
        var out = Data()
        var central = Data()
        func le16(_ v: Int, _ d: inout Data) {
            withUnsafeBytes(of: UInt16(truncatingIfNeeded: v).littleEndian) { d.append(contentsOf: $0) }
        }
        func le32(_ v: UInt32, _ d: inout Data) {
            withUnsafeBytes(of: v.littleEndian) { d.append(contentsOf: $0) }
        }
        let name = Data(path.utf8)
        // Local file header (method 8 = Deflate)
        le32(0x0403_4B50, &out); le16(20, &out); le16(0x0800, &out); le16(8, &out); le16(0, &out); le16(0x21, &out)
        le32(crc, &out); le32(UInt32(compressed.count), &out); le32(uncompressedSize, &out); le16(name.count, &out); le16(0, &out)
        out.append(name)
        out.append(compressed)
        // Central directory header
        let cdStart = UInt32(out.count)
        le32(0x0201_4B50, &central); le16(20, &central); le16(20, &central); le16(0x0800, &central); le16(8, &central); le16(0, &central); le16(0x21, &central)
        le32(crc, &central); le32(UInt32(compressed.count), &central); le32(uncompressedSize, &central); le16(name.count, &central)
        le16(0, &central); le16(0, &central); le16(0, &central); le16(0, &central); le32(0, &central); le32(0, &central)
        central.append(name)
        out.append(central)
        // End of central directory
        le32(0x0605_4B50, &out); le16(0, &out); le16(0, &out); le16(1, &out); le16(1, &out)
        le32(UInt32(central.count), &out); le32(cdStart, &out); le16(0, &out)
        return out
    }

    @Test func takeoutJsonParsingAndValidation() {
        let json = """
        {
          "title": "IMG_0001.JPG",
          "description": "Sunset at the pier",
          "photoTakenTime": { "timestamp": "1700000000" },
          "geoData": { "latitude": 37.7749295, "longitude": -122.4194155 },
          "favorited": true
        }
        """
        let meta = PhotoImport.parseTakeoutJson(json)
        #expect(meta?.taken == "2023-11-14T22:13:20Z")
        #expect(meta?.lat == 37.77493)
        #expect(meta?.lng == -122.419416)
        #expect(meta?.description == "Sunset at the pier")
        #expect(meta?.favorite == true)

        // Zero coordinates ignored; valid geoDataExif used as fallback; out-of-range coordinates rejected.
        let zeroGeo = #"{"photoTakenTime":{"timestamp":"1700000000"},"geoData":{"latitude":0,"longitude":0}}"#
        let m2 = PhotoImport.parseTakeoutJson(zeroGeo)
        #expect(m2?.lat == nil && m2?.lng == nil)

        let exifGeo = #"{"photoTakenTime":{"timestamp":"1700000000"},"geoData":{"latitude":0,"longitude":0},"geoDataExif":{"latitude":35.6895,"longitude":139.6917}}"#
        let m3 = PhotoImport.parseTakeoutJson(exifGeo)
        #expect(m3?.lat == 35.6895 && m3?.lng == 139.6917)

        let badGeo = #"{"photoTakenTime":{"timestamp":"1700000000"},"geoData":{"latitude":95,"longitude":10}}"#
        let m4 = PhotoImport.parseTakeoutJson(badGeo)
        #expect(m4?.lat == nil && m4?.lng == nil)

        // Numeric timestamps work, while JSON booleans must not coerce to 1.0 / 0.0.
        let boolFields = #"{"photoTakenTime":{"timestamp":true},"geoData":{"latitude":true,"longitude":false}}"#
        #expect(PhotoImport.parseTakeoutJson(boolFields) == nil)
        let numericTs = #"{"photoTakenTime":{"timestamp":1700000000},"geoData":{"latitude":true,"longitude":10}}"#
        let m5 = PhotoImport.parseTakeoutJson(numericTs)
        #expect(m5?.taken == "2023-11-14T22:13:20Z")
        #expect(m5?.lat == nil && m5?.lng == nil)

        // Non-takeout JSON rejected
        #expect(PhotoImport.parseTakeoutJson(#"{"foo":"bar"}"#) == nil)
    }

    @Test func takeoutSidecarMatchingQuirks() {
        let map: [String: String] = [
            "album/img_1.jpg.supplemental-metadata.json": "S1",
            "album/img_2.jpg(1).json": "S2",
            "album/a_very_long_filename_that_gets_truncated_at_46.json": "S3",
        ]
        #expect(PhotoImport.matchTakeoutSidecar(mediaPath: "Album/IMG_1.jpg", jsonByLowerPath: map) == "S1")
        #expect(PhotoImport.matchTakeoutSidecar(mediaPath: "Album/IMG_2(1).jpg", jsonByLowerPath: map) == "S2")
        #expect(PhotoImport.matchTakeoutSidecar(mediaPath: "Album/a_very_long_filename_that_gets_truncated_at_46_chars_total.jpg", jsonByLowerPath: map) == "S3")
        #expect(PhotoImport.matchTakeoutSidecar(mediaPath: "Album/IMG_3.jpg", jsonByLowerPath: [:], jsonByDirTitle: ["album/img_3.jpg": "S4"]) == "S4")
    }

    @Test func planPairsLivePhotosAndMatchesSidecars() {
        let refs: [PhotoImport.SourceRef] = [
            .init(id: "1", path: "Takeout/Google Photos/Kyoto/IMG_100.HEIC", name: "IMG_100.HEIC", size: 2_000_000),
            .init(id: "2", path: "Takeout/Google Photos/Kyoto/IMG_100.MOV", name: "IMG_100.MOV", size: 3_500_000),
            .init(id: "3", path: "Takeout/Google Photos/Kyoto/IMG_100.HEIC.supplemental-metadata.json", name: "IMG_100.HEIC.supplemental-metadata.json", size: 200),
            .init(id: "4", path: "Takeout/Google Photos/Photos from 2024/CLIP.mp4", name: "CLIP.mp4", size: 8_000_000),
            .init(id: "5", path: "__MACOSX/._IMG_100.HEIC", name: "._IMG_100.HEIC", size: 512),
            .init(id: "6", path: "Takeout/Google Photos/Kyoto/IMG_200.HEIC", name: "IMG_200.HEIC", size: 2_000_000),
            // Oversized > 25 MB clip with same stem must stay a standalone video, not pair as a Live Photo.
            .init(id: "7", path: "Takeout/Google Photos/Kyoto/IMG_200.MOV", name: "IMG_200.MOV", size: 26 * 1024 * 1024),
        ]
        let sidecar = #"{"photoTakenTime":{"timestamp":"1700000000"},"favorited":true}"#
        let plan = PhotoImport.buildPlan(files: refs) { ref in ref.id == "3" ? sidecar : nil }
        #expect(plan.photos == 2)
        #expect(plan.livePhotos == 1)
        #expect(plan.videos == 2)
        #expect(plan.withSidecar == 1)
        #expect(plan.items.count == 4)
        let live = plan.items.first { $0.primary.id == "1" }
        #expect(live?.motionVideo?.id == "2")
        #expect(live?.meta?.favorite == true)
        #expect(live?.meta?.album == "Kyoto")
        // Generic Takeout wrapper folder produces no album name.
        let clip = plan.items.first { $0.primary.id == "4" }
        #expect(clip?.meta?.album == nil)
    }

    @Test func takenFromReconcilesLocalCameraClock() {
        let tz = TimeZone(secondsFromGMT: -8 * 3600)!
        let utc = TimeZone(secondsFromGMT: 0)!
        // Same UTC instant with local +08:00 camera clock kept as camera's local time.
        #expect(PhotoImport.takenFrom(file: "2023-11-15T06:13:20", record: "2023-11-14T22:13:20Z", timeZone: tz) == "2023-11-15T06:13:20")
        // Zoned EXIF matching the same instant is preserved even when `timeZone` differs.
        #expect(PhotoImport.takenFrom(file: "2023-11-14T14:13:20-08:00", record: "2023-11-14T22:13:20Z", timeZone: utc) == "2023-11-14T14:13:20-08:00")
        // Missing or mismatched EXIF falls back to Takeout converted into given timezone.
        #expect(PhotoImport.takenFrom(file: nil, record: "2023-11-14T22:13:20Z", timeZone: tz) == "2023-11-14T14:13:20-08:00")
        #expect(PhotoImport.takenFrom(file: "2023-11-10T10:00:00", record: "2023-11-14T22:13:20Z", timeZone: tz) == "2023-11-14T14:13:20-08:00")
    }

    @Test func zipReaderReadsBackupZip() throws {
        let zipData = Backup.zip([
            Backup.File(path: "folder/hello.txt", text: "Hello Notes!"),
            Backup.File(path: "folder/meta.json", text: #"{"ok":true}"#),
        ])
        let reader = try ZipReader(data: zipData)
        #expect(reader.entries.count == 2)
        let hello = try #require(reader.entries.first { $0.path == "folder/hello.txt" })
        let bytes = try reader.read(hello)
        #expect(String(data: bytes, encoding: .utf8) == "Hello Notes!")
        // maxBytes enforced on Store entries
        #expect(throws: ZipError.entryExceedsSizeLimit) {
            _ = try reader.read(hello, maxBytes: 4)
        }
        // Corrupt / truncated archive throws
        #expect(throws: ZipError.truncatedArchive) {
            _ = try ZipReader(data: Data([0x50, 0x4B, 0x03, 0x04]))
        }
    }

    @Test func zipReaderHandlesNonZeroStartIndexDataSlice() throws {
        let zipData = Backup.zip([
            Backup.File(path: "slice/note.txt", text: "Sliced ZIP!"),
        ])
        let prefix = Data([0xDE, 0xAD, 0xBE, 0xEF])
        let padded = prefix + zipData + Data([0xFF])
        let slice = padded[prefix.count..<(prefix.count + zipData.count)]
        #expect(slice.startIndex == prefix.count)

        let reader = try ZipReader(data: slice)
        #expect(reader.entries.count == 1)
        let entry = try #require(reader.entries.first { $0.path == "slice/note.txt" })
        #expect(String(data: try reader.read(entry), encoding: .utf8) == "Sliced ZIP!")
    }

    @Test func zipReaderSanitizesTraversalAndDirectoryPaths() throws {
        let zipData = Backup.zip([
            Backup.File(path: "../etc/passwd", text: "nope"),
            Backup.File(path: "a/../../secret.txt", text: "nope"),
            Backup.File(path: "..\\windows\\bad.txt", text: "nope"),
            Backup.File(path: "folder/", text: ""),
            Backup.File(path: "/abs/leading.txt", text: "ok-abs"),
            Backup.File(path: "nested\\child.txt", text: "ok-win"),
        ])
        let reader = try ZipReader(data: zipData)
        #expect(reader.entries.map(\.path) == ["abs/leading.txt", "nested/child.txt"])
        let absEntry = try #require(reader.entries.first { $0.path == "abs/leading.txt" })
        #expect(String(data: try reader.read(absEntry), encoding: .utf8) == "ok-abs")
    }

    @Test func zipReaderDeflateAndZipBombProtection() throws {
        let plain = Data(("Hello deflated Notes! " + String(repeating: "abc123", count: 80)).utf8)
        let gz = try #require(StickerFile.gzip(plain))
        // Standard minimal gzip wrapper: 10-byte header (FLG == 0) + raw DEFLATE stream + 8-byte trailer.
        #expect(gz.count > 18 && gz[3] == 0)
        let rawDeflate = gz.subdata(in: 10..<(gz.count - 8))

        #expect(ZipReader.inflateRaw(rawDeflate, maxBytes: plain.count, expectedSize: UInt64(plain.count)) == plain)
        #expect(ZipReader.inflateRaw(rawDeflate, maxBytes: 16) == nil)
        #expect(ZipReader.inflateRaw(Data([0xFF, 0xFF, 0xFF]), maxBytes: 64) == nil)

        let crc = Backup.crc32(plain)
        let validZip = makeDeflateZip(path: "notes/hello.txt", compressed: rawDeflate, uncompressedSize: UInt32(plain.count), crc: crc)
        let reader = try ZipReader(data: validZip)
        let entry = try #require(reader.entries.first)
        #expect(entry.method == 8)
        #expect(try reader.read(entry) == plain)
        #expect(throws: ZipError.entryExceedsSizeLimit) {
            _ = try reader.read(entry, maxBytes: 16)
        }

        // Forged central-directory uncompressedSize bypasses header check, but streaming inflate aborts at maxBytes.
        let bombZip = makeDeflateZip(path: "bomb.txt", compressed: rawDeflate, uncompressedSize: 8, crc: crc)
        let bombReader = try ZipReader(data: bombZip)
        let bombEntry = try #require(bombReader.entries.first)
        #expect(throws: ZipError.decompressionFailed) {
            _ = try bombReader.read(bombEntry, maxBytes: 16)
        }
    }

    @Test func pairedMovClipConsumedOnlyOnce() {
        let refs: [PhotoImport.SourceRef] = [
            .init(id: "1", path: "Album/IMG_100.HEIC", name: "IMG_100.HEIC", size: 2_000_000),
            .init(id: "2", path: "Album/IMG_100.JPG", name: "IMG_100.JPG", size: 1_800_000),
            .init(id: "3", path: "Album/IMG_100.MOV", name: "IMG_100.MOV", size: 3_000_000),
        ]
        let plan = PhotoImport.buildPlan(files: refs) { _ in nil }
        let liveCount = plan.items.filter { $0.motionVideo != nil }.count
        #expect(liveCount == 1)
    }

    @Test func telegramMessageCardExtraPayload() {
        let author = CardAuthor(id: "u1", name: "Alice")
        let msg = TelegramImport.Message(
            id: 10,
            at: 1000,
            author: author,
            content: [],
            forwardedFrom: "Charlie",
            editedAt: 2000,
            location: CardLocation(lat: 35.0, lng: 135.7, label: "Kyoto"),
            reactions: ["👍": ["u1"]],
            album: 7
        )
        let extra = msg.cardExtra(
            chatId: "42",
            coming: TelegramComing(kind: "photo", width: 800, height: 600),
            mediaKind: "photo",
            replyTo: CardReply(id: "card-1", authorName: "Bob", preview: "Hi"),
            pinnedAt: 3000
        )
        #expect(extra["media"] == .string("photo"))
        #expect(extra["batch"] == .string("tg-42-7"))
        #expect(extra["forwardedFrom"] == .string("Charlie"))
        #expect(extra["editedAt"] == .int(2000))
        #expect(extra["pinnedAt"] == .int(3000))
        #expect(extra["replyTo"]?["id"] == .string("card-1"))
        #expect(extra["telegram"]?["chat"] == .string("42"))
        #expect(extra["telegram"]?["id"] == .int(10))
        #expect(extra["telegram"]?["coming"]?["kind"] == .string("photo"))
        #expect(extra["reactions"]?["👍"] == .array([.string("u1")]))
        #expect(extra["location"]?["label"] == .string("Kyoto"))
        #expect(extra["service"] == nil)

        let pinService = TelegramImport.Message(id: 11, at: 1500, author: author, content: [], service: true, pins: 10)
        #expect(pinService.cardExtra(chatId: "42")["service"] == .string("pinned"))
        let plainService = TelegramImport.Message(id: 12, at: 1600, author: author, content: [], reactions: [:], service: true)
        let plainExtra = plainService.cardExtra(chatId: "42")
        #expect(plainExtra["service"] == .bool(true))
        #expect(plainExtra["reactions"] == nil)
    }
}
