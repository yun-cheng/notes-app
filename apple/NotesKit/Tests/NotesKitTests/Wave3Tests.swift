import Foundation
import Testing

@testable import NotesKit

@Suite struct Wave3Tests {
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

        // Zero coordinates ignored
        let zeroGeo = #"{"photoTakenTime":{"timestamp":"1700000000"},"geoData":{"latitude":0,"longitude":0}}"#
        let m2 = PhotoImport.parseTakeoutJson(zeroGeo)
        #expect(m2?.lat == nil && m2?.lng == nil)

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
    }

    @Test func planPairsLivePhotosAndMatchesSidecars() {
        let refs: [PhotoImport.SourceRef] = [
            .init(id: "1", path: "Takeout/Google Photos/Kyoto/IMG_100.HEIC", name: "IMG_100.HEIC", size: 2_000_000),
            .init(id: "2", path: "Takeout/Google Photos/Kyoto/IMG_100.MOV", name: "IMG_100.MOV", size: 3_500_000),
            .init(id: "3", path: "Takeout/Google Photos/Kyoto/IMG_100.HEIC.supplemental-metadata.json", name: "IMG_100.HEIC.supplemental-metadata.json", size: 200),
            .init(id: "4", path: "Takeout/Google Photos/Kyoto/CLIP.mp4", name: "CLIP.mp4", size: 8_000_000),
            .init(id: "5", path: "__MACOSX/._IMG_100.HEIC", name: "._IMG_100.HEIC", size: 512),
        ]
        let sidecar = #"{"photoTakenTime":{"timestamp":"1700000000"},"favorited":true}"#
        let plan = PhotoImport.buildPlan(files: refs) { ref in ref.id == "3" ? sidecar : nil }
        #expect(plan.photos == 1)
        #expect(plan.livePhotos == 1)
        #expect(plan.videos == 1)
        #expect(plan.withSidecar == 1)
        #expect(plan.items.count == 2)
        let first = plan.items.first { $0.kind == .photo }
        #expect(first?.motionVideo?.id == "2")
        #expect(first?.meta?.favorite == true)
        #expect(first?.meta?.album == "Kyoto")
    }

    @Test func takenFromReconcilesLocalCameraClock() {
        // Same UTC instant with local +08:00 camera clock kept as camera's local time.
        let kept = PhotoImport.takenFrom(file: "2023-11-15T06:13:20", record: "2023-11-14T22:13:20Z")
        #expect(kept == "2023-11-15T06:13:20")
        // Missing EXIF falls back to Takeout converted into given timezone.
        let tz = TimeZone(secondsFromGMT: -8 * 3600)!
        let fallback = PhotoImport.takenFrom(file: nil, record: "2023-11-14T22:13:20Z", timeZone: tz)
        #expect(fallback == "2023-11-14T14:13:20-08:00")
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
        #expect(throws: Error.self) {
            _ = try reader.read(hello, maxBytes: 4)
        }
        // Corrupt / truncated archive throws
        #expect(throws: Error.self) {
            _ = try ZipReader(data: Data([0x50, 0x4B, 0x03, 0x04]))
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
}
