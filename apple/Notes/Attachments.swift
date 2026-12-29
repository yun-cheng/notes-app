import AVKit
import CoreImage
import CoreImage.CIFilterBuiltins
import CryptoKit
import ImageIO
import NotesKit
import PhotosUI
import SwiftUI
import UniformTypeIdentifiers

#if os(macOS)
import AppKit
typealias PlatformImage = NSImage
extension Image {
    init(platform: PlatformImage) { self.init(nsImage: platform) }
}
#else
import UIKit
typealias PlatformImage = UIImage
extension Image {
    init(platform: PlatformImage) { self.init(uiImage: platform) }
}
#endif

/// Photos and files on this device, as the web app's photo queue: each is kept here as the server keeps it (sealed, in
/// an encrypted vault), shown from here at once, and uploaded in the background until the server has it.
@MainActor
final class Attachments {
    static let shared = Attachments()

    /// One waiting to go up.
    struct Pending: Codable, Hashable {
        var id: String
        var vaultId: String
        var mime: String
        var sealed: Bool
        var fileName: String?
        var width: Double?
        var height: Double?
        var duration: Double?
        /// The account it's for; others wait until that account is open again.
        var account: String?
        /// True for full-res originals: removed from local disk cache once the server has them.
        var dropAfterUpload: Bool?
    }

    private var loading: [String: Task<Data?, Never>] = [:]
    private var uploading: Task<Void, Never>?
    private var again = false
    /// Those the server wouldn't take, and when to try each again. A new start of the app tries them all.
    private var refused: [String: (seconds: Double, until: Date)] = [:]
    private let folder: URL = {
        let f = AppBuild.folder.appending(path: "attachments", directoryHint: .isDirectory)
        try? FileManager.default.createDirectory(at: f, withIntermediateDirectories: true)
        return f
    }()
    private var queueFile: URL { folder.appending(path: "pending.json") }

    private func file(_ id: String) -> URL { folder.appending(path: id.replacingOccurrences(of: "/", with: "_")) }

    private var pendingCache: [Pending]?

    var pending: [Pending] {
        get {
            if let cached = pendingCache { return cached }
            let loaded = (try? JSONDecoder().decode([Pending].self, from: Data(contentsOf: queueFile))) ?? []
            pendingCache = loaded
            return loaded
        }
        set {
            pendingCache = newValue
            let url = queueFile
            let encoded = try? JSONEncoder().encode(newValue)
            if let encoded {
                try? encoded.write(to: url, options: .atomic)
            }
        }
    }

    /// Invalidates the in-memory pending cache so the next read reloads from disk (for testing).
    func reloadPendingFromDisk() {
        pendingCache = nil
    }

    /// Deletes an account's photos and files from this device as it signs out, with any still waiting to go up.
    func forget(account: String, ids: Set<String>) {
        let leaving = pending.filter { $0.account == account }
        let allIds = ids.union(leaving.map(\.id))
        for id in allIds {
            loading.removeValue(forKey: id)?.cancel()
            try? FileManager.default.removeItem(at: file(id))
        }
        pending = pending.filter { $0.account != account }
        forgetThumbnails()
    }

    /// Drops photos just added that no entry ended up holding: from this device, and from what waits to go up.
    func discard(_ nodes: [JSONValue]) {
        let ids = Set(nodes.flatMap { node -> [String] in
            let attrs = node["attrs"]
            return [attrs?["id"]?.stringValue, attrs?["original"]?["id"]?.stringValue, attrs?["motion"]?["id"]?.stringValue].compactMap(\.self)
        })
        guard !ids.isEmpty else { return }
        pending.removeAll { ids.contains($0.id) }
        for id in ids { try? FileManager.default.removeItem(at: file(id)) }
    }

    /// The bytes as stored: from this device, or fetched once from the server.
    func stored(_ id: String, api: ServerAPI) async -> Data? {
        let url = file(id)
        if let data = await Task.detached(operation: { try? Data(contentsOf: url) }).value { return data }
        if let task = loading[id] { return await task.value }
        let task = Task<Data?, Never> {
            guard !Task.isCancelled, let data = try? await api.attachment(id), !Task.isCancelled else { return nil }
            await Task.detached(priority: .utility) {
                try? data.write(to: url, options: .atomic)
            }.value
            guard !Task.isCancelled else {
                try? FileManager.default.removeItem(at: url)
                return nil
            }
            return data
        }
        loading[id] = task
        let data = await task.value
        if loading[id] == task { loading[id] = nil }
        return data
    }

    /// The photo's or file's own bytes: opened with its vault's key when sealed. Nil while that key isn't open.
    func data(_ id: String, model: AppModel) async -> Data? {
        guard let stored = await stored(id, api: model.api) else { return nil }
        // Where it was taken, put back for whoever added it.
        let patch = model.placePatches[id]
        guard let vault = AttachmentSeal.sealedVault(stored) else { return patch.map { PlaceStrip.restore(stored, $0) } ?? stored }
        guard let key = model.repo.keyring.key(vault) else { return nil }
        return await Task.detached {
            guard let data = AttachmentSeal.open(stored, id: id, key: key)?.data else { return nil }
            return patch.map { PlaceStrip.restore(data, $0) } ?? data
        }.value
    }

    private let thumbs: NSCache<NSString, PlatformImage> = {
        let c = NSCache<NSString, PlatformImage>()
        c.countLimit = 250
        c.totalCostLimit = 80 * 1024 * 1024
        return c
    }()
    private var thumbGen: UInt64 = 0

    var thumbnailCacheLimits: (count: Int, bytes: Int) { (thumbs.countLimit, thumbs.totalCostLimit) }

    /// A photo no bigger than `pixels` on its longest side, for a thumbnail: read, opened and shrunk off the main
    /// thread rather than decoded whole, and kept in memory for when it scrolls by again.
    func thumbnail(_ id: String, pixels: Int, model: AppModel) async -> PlatformImage? {
        let key = "\(id)@\(pixels)" as NSString
        if let hit = thumbs.object(forKey: key) { return hit }
        let gen = thumbGen
        guard let data = await data(id, model: model) else { return nil }
        guard let cg = await Task.detached(operation: { Self.shrink(data, pixels: pixels) }).value else { return nil }
        guard gen == thumbGen else { return nil }
        #if os(macOS)
        let image = NSImage(cgImage: cg, size: NSSize(width: cg.width, height: cg.height))
        #else
        let image = UIImage(cgImage: cg)
        #endif
        let cost = max(1, cg.bytesPerRow * cg.height)
        thumbs.setObject(image, forKey: key, cost: cost)
        return image
    }

    /// Drops the thumbnails kept in memory, when a vault locks or the account signs out.
    func forgetThumbnails() {
        thumbGen &+= 1
        thumbs.removeAllObjects()
    }

    nonisolated static func shrink(_ data: Data, pixels: Int) -> CGImage? {
        guard let source = CGImageSourceCreateWithData(data as CFData, nil) else { return nil }
        let options: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true, kCGImageSourceThumbnailMaxPixelSize: pixels,
            kCGImageSourceCreateThumbnailWithTransform: true, kCGImageSourceShouldCacheImmediately: true,
        ]
        return CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary)
    }

    static let tempMediaDir = URL.temporaryDirectory.appending(path: "notes-media-tmp", directoryHint: .isDirectory)
    private var tempFileCache: [String: URL] = [:]
    // Bumped by forgetTempFiles() so in-flight writes delete their file instead of leaking decrypted media after lock.
    private var tempGen: UInt64 = 0
    private var tempCleanupTask: Task<Void, Never>?

    private static func sanitizedPathComponent(_ raw: String, fallback: String) -> String {
        guard !raw.isEmpty else { return fallback }
        let component = URL(filePath: raw).lastPathComponent
        if component.isEmpty || component == "." || component == ".." || component == "/" || component.contains("/") {
            return fallback
        }
        return component
    }

    /// The bytes in a file of their own, with the name given, for a player or for opening in another app.
    func fileURL(_ id: String, name: String, model: AppModel) async -> URL? {
        let safeId = Self.sanitizedPathComponent(id, fallback: "media")
        let fileName = Self.sanitizedPathComponent(name, fallback: "file")
        let cacheKey = "\(safeId)|\(fileName)"
        if let cached = tempFileCache[cacheKey] {
            if FileManager.default.fileExists(atPath: cached.path(percentEncoded: false)) {
                return cached
            }
            tempFileCache.removeValue(forKey: cacheKey)
        }
        let gen = tempGen
        guard let data = await data(id, model: model), !Task.isCancelled else { return nil }
        guard tempGen == gen else { return nil }
        let dir = Self.tempMediaDir.appending(path: safeId, directoryHint: .isDirectory)
        let url = dir.appending(path: fileName)
        let pendingCleanup = tempCleanupTask
        let wrote: Bool = await Task.detached(priority: .utility) {
            await pendingCleanup?.value
            do {
                try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
                try data.write(to: url, options: .atomic)
                return true
            } catch {
                return false
            }
        }.value
        guard wrote else { return nil }
        guard tempGen == gen else {
            Task.detached(priority: .utility) { _ = try? FileManager.default.removeItem(at: url) }
            return nil
        }
        tempFileCache[cacheKey] = url
        guard !Task.isCancelled else { return nil }
        return url
    }

    /// Drops decrypted temporary media files and cached stickers on vault lock, account switch, or sign-out.
    func forgetTempFiles() {
        tempGen &+= 1
        tempFileCache.removeAll()
        StickerCache.shared.clear()
        let dir = Self.tempMediaDir
        let prev = tempCleanupTask
        tempCleanupTask = Task.detached(priority: .utility) {
            await prev?.value
            try? FileManager.default.removeItem(at: dir)
        }
    }

    /// Drops pending uploads and their staged files for a deleted vault.
    func forget(vault vaultId: String, account accountId: String, model: AppModel) {
        let removed = pending.filter { $0.vaultId == vaultId && $0.account == accountId }
        pending.removeAll { $0.vaultId == vaultId && $0.account == accountId }
        for item in removed {
            try? FileManager.default.removeItem(at: file(item.id))
        }
        model.uploads.waiting = waiting(model)
    }

    // MARK: Adding

    /// A photo shrunk as the web app's `prepare.ts` does: no edge over 2048 points, a JPEG at 0.85, except a small
    /// PNG, GIF or WebP, which stays as it is.
    nonisolated static func prepare(_ data: Data) -> (data: Data, mime: String, width: Double, height: Double)? {
        guard let source = CGImageSourceCreateWithData(data as CFData, nil),
            let props = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any]
        else { return nil }
        let w = (props[kCGImagePropertyPixelWidth] as? Double) ?? 0
        let h = (props[kCGImagePropertyPixelHeight] as? Double) ?? 0
        let type = CGImageSourceGetType(source) as String?
        let keep: [String: String] = [UTType.png.identifier: "image/png", UTType.gif.identifier: "image/gif", UTType.webP.identifier: "image/webp"]
        let maxKeepBytes = type == UTType.gif.identifier ? 12_000_000 : 2_000_000
        if let type, let mime = keep[type], data.count < maxKeepBytes, max(w, h) <= 2048 { return (data, mime, w, h) }
        let options: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true, kCGImageSourceThumbnailMaxPixelSize: 2048,
            kCGImageSourceCreateThumbnailWithTransform: true,
        ]
        guard let image = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary), let jpeg = jpeg(image, quality: 0.85) else { return nil }
        return (jpeg, "image/jpeg", Double(image.width), Double(image.height))
    }

    nonisolated static func jpeg(_ image: CGImage, quality: Double) -> Data? {
        let out = NSMutableData()
        guard let dest = CGImageDestinationCreateWithData(out, UTType.jpeg.identifier as CFString, 1, nil) else { return nil }
        CGImageDestinationAddImage(dest, image, [kCGImageDestinationLossyCompressionQuality: quality] as CFDictionary)
        return CGImageDestinationFinalize(dest) ? out as Data : nil
    }

    /// Downscales an image to a compact <= 768px JPEG (~40–100 KB) for Workers AI vision indexing.
    nonisolated static func prepareVision(_ data: Data) -> Data? {
        guard let cg = shrink(data, pixels: 768) else { return nil }
        return jpeg(cg, quality: 0.78)
    }

    /// Renders a non-destructive `PhotoEdit` (rotate, flipH, crop, brightness, contrast, saturation, warmth) from
    /// source bytes using Core Image, capping the longest edge at 2048px.
    nonisolated static func renderEditedPhoto(_ raw: Data, edit: PhotoEdit, maxEdge: CGFloat = 2048) -> (data: Data, width: Double, height: Double)? {
        guard var ci = CIImage(data: raw, options: [.applyOrientationProperty: true]) else { return nil }
        ci = ci.transformed(by: CGAffineTransform(translationX: -ci.extent.origin.x, y: -ci.extent.origin.y))
        if let rot = edit.rotate {
            let rad = -CGFloat(rot) * .pi / 180
            ci = ci.transformed(by: CGAffineTransform(rotationAngle: rad))
            ci = ci.transformed(by: CGAffineTransform(translationX: -ci.extent.origin.x, y: -ci.extent.origin.y))
        }
        if edit.flipH {
            ci = ci.transformed(by: CGAffineTransform(scaleX: -1, y: 1))
            ci = ci.transformed(by: CGAffineTransform(translationX: -ci.extent.origin.x, y: -ci.extent.origin.y))
        }
        if let crop = edit.crop?.normalized {
            let ext = ci.extent
            let cx = ext.origin.x + CGFloat(crop.x) * ext.width
            // CoreImage y-axis is bottom-up, whereas normalized PhotoCrop y is top-down.
            let cy = ext.origin.y + CGFloat(1.0 - crop.y - crop.h) * ext.height
            let cw = max(1, CGFloat(crop.w) * ext.width)
            let ch = max(1, CGFloat(crop.h) * ext.height)
            ci = ci.cropped(to: CGRect(x: cx, y: cy, width: cw, height: ch))
            ci = ci.transformed(by: CGAffineTransform(translationX: -ci.extent.origin.x, y: -ci.extent.origin.y))
        }
        let maxDim = max(ci.extent.width, ci.extent.height)
        if maxDim > maxEdge, maxDim > 0 {
            let s = maxEdge / maxDim
            ci = ci.transformed(by: CGAffineTransform(scaleX: s, y: s))
            ci = ci.transformed(by: CGAffineTransform(translationX: -ci.extent.origin.x, y: -ci.extent.origin.y))
        }
        if edit.brightness != 0 || edit.contrast != 0 || edit.saturation != 0 {
            let filter = CIFilter.colorControls()
            filter.inputImage = ci
            filter.brightness = Float(edit.brightness) * 0.004
            filter.contrast = Float(1.0 + Double(edit.contrast) * 0.006)
            filter.saturation = Float(max(0.0, 1.0 + Double(edit.saturation) * 0.01))
            if let out = filter.outputImage { ci = out }
        }
        if edit.warmth != 0 {
            let filter = CIFilter.temperatureAndTint()
            filter.inputImage = ci
            filter.neutral = CIVector(x: CGFloat(6500 + edit.warmth * 30), y: 0)
            filter.targetNeutral = CIVector(x: 6500, y: 0)
            if let out = filter.outputImage { ci = out }
        }
        let ctx = CIContext()
        guard let cg = ctx.createCGImage(ci, from: ci.extent), let data = jpeg(cg, quality: 0.88) else { return nil }
        return (data, Double(cg.width), Double(cg.height))
    }

    /// The largest file the server takes, the largest original photo, and the largest video.
    static let maxFileBytes = 25 * 1024 * 1024
    static let maxOriginalBytes = 200 * 1024 * 1024
    static let maxVideoBytes = 1024 * 1024 * 1024

    struct ExtractedPhotoMeta {
        var taken: String?
        var camera: PhotoCamera?
        var place: PhotoPlace?
        var origWidth: Int?
        var origHeight: Int?
        var origMime: String
        var origExt: String
    }

    /// Reads EXIF date taken (with timezone offset), camera/lens/exposure settings, GPS coordinates, and original pixel dimensions.
    nonisolated static func extractPhotoMeta(_ raw: Data) -> ExtractedPhotoMeta {
        var meta = ExtractedPhotoMeta(taken: nil, camera: nil, place: nil, origWidth: nil, origHeight: nil, origMime: "image/jpeg", origExt: "jpg")
        guard let source = CGImageSourceCreateWithData(raw as CFData, nil) else { return meta }
        if let uti = CGImageSourceGetType(source) as String?, let type = UTType(uti) {
            if let mime = type.preferredMIMEType { meta.origMime = mime }
            if let ext = type.preferredFilenameExtension { meta.origExt = ext }
        }
        guard let props = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any] else { return meta }
        let orient = (props[kCGImagePropertyOrientation] as? Int) ?? 1
        let rawW = (props[kCGImagePropertyPixelWidth] as? NSNumber)?.intValue
        let rawH = (props[kCGImagePropertyPixelHeight] as? NSNumber)?.intValue
        if let w = rawW, let h = rawH, w > 0, h > 0 {
            if orient >= 5 && orient <= 8 { meta.origWidth = h; meta.origHeight = w }
            else { meta.origWidth = w; meta.origHeight = h }
        }
        let exif = props[kCGImagePropertyExifDictionary] as? [CFString: Any]
        let tiff = props[kCGImagePropertyTIFFDictionary] as? [CFString: Any]
        let rawDate = (exif?[kCGImagePropertyExifDateTimeOriginal] as? String)
            ?? (exif?[kCGImagePropertyExifDateTimeDigitized] as? String)
            ?? (tiff?[kCGImagePropertyTIFFDateTime] as? String)
        let rawOffset = (exif?[kCGImagePropertyExifOffsetTimeOriginal] as? String)
            ?? (exif?[kCGImagePropertyExifOffsetTimeDigitized] as? String)
            ?? (exif?[kCGImagePropertyExifOffsetTime] as? String)
        if let rawDate, let m = rawDate.trimmingCharacters(in: .whitespaces).wholeMatch(of: /(\d{4})[:\-](\d{2})[:\-](\d{2})[ T](\d{2}):(\d{2}):(\d{2})/) {
            let offset: String
            if let rawOffset, rawOffset.trimmingCharacters(in: .whitespaces).wholeMatch(of: /[+-]\d{2}:\d{2}|Z/) != nil {
                offset = rawOffset.trimmingCharacters(in: .whitespaces)
            } else {
                offset = ""
            }
            meta.taken = "\(m.1)-\(m.2)-\(m.3)T\(m.4):\(m.5):\(m.6)\(offset)"
        }
        let isoVal: Int? = {
            if let arr = exif?[kCGImagePropertyExifISOSpeedRatings] as? [NSNumber], let first = arr.first?.intValue, first > 0 { return first }
            if let n = (exif?[kCGImagePropertyExifISOSpeedRatings] as? NSNumber)?.intValue, n > 0 { return n }
            return nil
        }()
        let cam = PhotoCamera(
            make: (tiff?[kCGImagePropertyTIFFMake] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
            model: (tiff?[kCGImagePropertyTIFFModel] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
            lens: (exif?[kCGImagePropertyExifLensModel] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
            f: (exif?[kCGImagePropertyExifFNumber] as? NSNumber)?.doubleValue,
            exposure: (exif?[kCGImagePropertyExifExposureTime] as? NSNumber)?.doubleValue,
            iso: isoVal,
            focal: (exif?[kCGImagePropertyExifFocalLength] as? NSNumber)?.doubleValue,
            focal35: (exif?[kCGImagePropertyExifFocalLenIn35mmFilm] as? NSNumber)?.intValue
        )
        if !cam.isEmpty { meta.camera = cam }
        if let gps = props[kCGImagePropertyGPSDictionary] as? [CFString: Any],
           let rawLat = (gps[kCGImagePropertyGPSLatitude] as? NSNumber)?.doubleValue,
           let rawLng = (gps[kCGImagePropertyGPSLongitude] as? NSNumber)?.doubleValue
        {
            let latRef = (gps[kCGImagePropertyGPSLatitudeRef] as? String)?.uppercased() ?? "N"
            let lngRef = (gps[kCGImagePropertyGPSLongitudeRef] as? String)?.uppercased() ?? "E"
            let lat = latRef == "S" ? -abs(rawLat) : abs(rawLat)
            let lng = lngRef == "W" ? -abs(rawLng) : abs(rawLng)
            if lat.isFinite, lng.isFinite, abs(lat) <= 90, abs(lng) <= 180, !(lat == 0 && lng == 0) {
                meta.place = PhotoPlace(lat: lat, lng: lng)
            }
        }
        return meta
    }

    nonisolated static func cameraJSON(_ c: PhotoCamera) -> JSONValue {
        var o: [String: JSONValue] = [:]
        if let v = c.make, !v.isEmpty { o["make"] = .string(v) }
        if let v = c.model, !v.isEmpty { o["model"] = .string(v) }
        if let v = c.lens, !v.isEmpty { o["lens"] = .string(v) }
        if let v = c.f, v > 0 { o["f"] = .double(v) }
        if let v = c.exposure, v > 0 { o["exposure"] = .double(v) }
        if let v = c.iso, v > 0 { o["iso"] = .int(Int64(v)) }
        if let v = c.focal, v > 0 { o["focal"] = .double(v) }
        if let v = c.focal35, v > 0 { o["focal35"] = .int(Int64(v)) }
        return .object(o)
    }

    enum AddError: LocalizedError {
        case notAPicture, tooBig(String), locked, placeStays
        var errorDescription: String? {
            switch self {
            case .notAPicture: "That isn't a picture this app can read."
            case .tooBig(let s): s
            case .locked: "Open the space first."
            case .placeStays: "This photo says where it was taken, and that couldn’t be taken out of it, so it wasn’t added."
            }
        }
    }

    /// Reads a short video clip's duration in seconds from raw bytes (used for Live Photo / Motion Photo clips).
    static func videoDuration(_ data: Data, ext: String = "mp4") async -> Double? {
        let url = URL.temporaryDirectory.appending(path: UUID().uuidString + "." + ext)
        guard (try? data.write(to: url)) != nil else { return nil }
        defer { try? FileManager.default.removeItem(at: url) }
        let secs = try? await AVURLAsset(url: url).load(.duration).seconds
        return secs.flatMap { $0.isFinite && $0 > 0 ? $0 : nil }
    }

    /// Keeps a photo for an entry in `vaultId` and queues its upload (plus its full-res original when different, up to 200 MB,
    /// and any embedded Android Motion Photo MP4 or paired Apple Live Photo clip under `Doc.motionId(id)`).
    /// Returns the photo node with EXIF `taken`, `camera`, `original`, and `motion` attributes. Where it was taken is taken
    /// out of a photo kept as it is, and, sealed for a space that doesn't share it, of its original and clip (`PlaceStrip`);
    /// `onPatch` gets what was taken out of the photo itself when the ID was given, as its place is then the caller's.
    func addPhoto(
        _ raw: Data,
        vaultId: String,
        model: AppModel,
        id given: String? = nil,
        seal: Bool? = nil,
        fileName: String? = nil,
        keepOriginal: Bool = true,
        skipVision: Bool = false,
        motionVideo: (data: Data, mime: String)? = nil,
        placeOverride: PhotoPlace? = nil,
        onPatch: ((PlacePatch) -> Void)? = nil
    ) async throws -> JSONValue {
        let isCompanion = given != nil && (given!.hasSuffix("-poster") || given!.hasSuffix("-orig") || given!.hasSuffix("-motion") || given!.hasSuffix("-edited"))
        let needMotionExtract = !isCompanion && motionVideo == nil
        let (photo, meta, embeddedMotion) = await Task.detached(operation: {
            (Self.prepare(raw), Self.extractPhotoMeta(raw), needMotionExtract ? MotionPhoto.extractMotionVideo(raw) : nil)
        }).value
        guard var photo else { throw AddError.notAPicture }
        let asIs = raw == photo.data
        let hides = hidesPlaces(vaultId, model: model, seal: seal)
        var patches: [String: PlacePatch] = [:]
        let id = given ?? UUID().uuidString.lowercased()
        if asIs {
            guard let clean = await Task.detached(operation: { PlaceStrip.photo(raw) }).value else { throw AddError.placeStays }
            photo.data = clean.data
            patches[id] = clean.patch
            onPatch?(clean.patch)
        }
        try await keep(id, photo.data, vaultId: vaultId, model: model, seal: seal, pending: Pending(id: id, vaultId: vaultId, mime: photo.mime, sealed: false, width: photo.width, height: photo.height))

        var attrs: [String: JSONValue] = ["id": .string(id)]
        if photo.width > 0 && photo.height > 0 {
            attrs["width"] = .double(photo.width)
            attrs["height"] = .double(photo.height)
        }
        if let taken = meta.taken { attrs["taken"] = .string(taken) }
        if let cam = meta.camera { attrs["camera"] = Self.cameraJSON(cam) }
        if !isCompanion && !skipVision {
            model.enqueuePhotoVision(photoId: id, vaultId: vaultId, data: photo.data)
        }

        // One whose place can't be taken out isn't kept: the photo shown is.
        let original: (data: Data, patch: PlacePatch)? =
            if !keepOriginal || isCompanion || raw.count > Self.maxOriginalBytes || asIs { nil }
            else if hides { await Task.detached { PlaceStrip.photo(raw, strict: true) }.value }
            else { (raw, []) }
        if let original {
            let origId = Doc.originalId(id)
            let origName = fileName?.isEmpty == false ? fileName! : "Photo.\(meta.origExt)"
            let kept: Void? = try? await keep(
                origId, original.data, vaultId: vaultId, model: model, seal: seal,
                pending: Pending(
                    id: origId, vaultId: vaultId, mime: meta.origMime, sealed: false, fileName: origName,
                    width: meta.origWidth.map(Double.init), height: meta.origHeight.map(Double.init),
                    dropAfterUpload: true
                )
            )
            var origObj: [String: JSONValue] = [
                "id": .string(origId),
                "name": .string(origName),
                "mime": .string(meta.origMime),
                "size": .int(Int64(raw.count)),
            ]
            if let ow = meta.origWidth { origObj["width"] = .int(Int64(ow)) }
            if let oh = meta.origHeight { origObj["height"] = .int(Int64(oh)) }
            if kept != nil {
                attrs["original"] = .object(origObj)
                patches[origId] = original.patch
            }
        }

        let motionSource: (data: Data, mime: String)? = motionVideo ?? embeddedMotion.map { ($0, "video/mp4") }
        if (!isCompanion || motionVideo != nil), let m = motionSource, !m.data.isEmpty, m.data.count <= Self.maxVideoBytes {
            let mId = Doc.motionId(id)
            let ext = m.mime == "video/quicktime" ? "mov" : "mp4"
            let dur = await Self.videoDuration(m.data, ext: ext)
            let clip: (data: Data, patch: PlacePatch) = hides ? await Task.detached { PlaceStrip.video(m.data) }.value ?? (m.data, []) : (m.data, [])
            let kept: Void? = try? await keep(
                mId, clip.data, vaultId: vaultId, model: model, seal: seal,
                pending: Pending(
                    id: mId, vaultId: vaultId, mime: m.mime, sealed: false, fileName: "motion.\(ext)",
                    duration: dur, dropAfterUpload: true
                )
            )
            var mObj: [String: JSONValue] = [
                "id": .string(mId),
                "mime": .string(m.mime),
                "size": .int(Int64(m.data.count)),
            ]
            if let dur { mObj["duration"] = .double(dur) }
            if kept != nil {
                attrs["motion"] = .object(mObj)
                patches[mId] = clip.patch
            }
        }
        if !isCompanion { model.putPhotoPlace(photoId: id, vaultId: vaultId, place: placeOverride ?? meta.place, patches: patches) }
        return ["type": "photo", "attrs": .object(attrs)]
    }

    /// Whether what's sealed for the space has where it was taken taken out first: everyone in it gets the same file, so
    /// unless it shares photo locations.
    func hidesPlaces(_ vaultId: String, model: AppModel, seal: Bool? = nil) -> Bool {
        let vault = model.vault(vaultId)
        return (seal ?? (vault?.isEncrypted == true)) && vault?.chat?.sharePlaces != true
    }

    /// Keeps a raw attachment copy under an explicit ID (used for re-sealing originals/motion/edited renders).
    func keepRawAttachment(_ data: Data, id: String, name: String?, mime: String, vaultId: String, model: AppModel, seal: Bool?, dropAfterUpload: Bool = false) async throws {
        try await keep(id, data, vaultId: vaultId, model: model, seal: seal, pending: Pending(id: id, vaultId: vaultId, mime: mime, sealed: false, fileName: name, dropAfterUpload: dropAfterUpload ? true : nil))
    }

    /// A video's still, size, length, creation date (`taken`), camera make/model, and ISO 6709 location.
    static func videoFacts(_ data: Data, name: String) async -> (poster: Data?, width: Double?, height: Double?, duration: Double?, taken: String?, camera: PhotoCamera?, place: PhotoPlace?) {
        let url = URL.temporaryDirectory.appending(path: UUID().uuidString + "-" + name)
        guard (try? data.write(to: url)) != nil else { return (nil, nil, nil, nil, nil, nil, nil) }
        defer { try? FileManager.default.removeItem(at: url) }
        let asset = AVURLAsset(url: url)
        let duration = try? await asset.load(.duration).seconds
        let track = try? await asset.loadTracks(withMediaType: .video).first
        let size = try? await track?.load(.naturalSize)
        let transform = try? await track?.load(.preferredTransform)
        let rotatedSize: (Double, Double)? = size.map { s in
            if let t = transform, abs(t.b) > 0.5 && abs(t.c) > 0.5 { return (Double(abs(s.height)), Double(abs(s.width))) }
            return (Double(abs(s.width)), Double(abs(s.height)))
        }
        let generator = AVAssetImageGenerator(asset: asset)
        generator.appliesPreferredTrackTransform = true
        generator.maximumSize = CGSize(width: 1280, height: 1280)
        let still = try? await generator.image(at: CMTime(seconds: min(0.5, (duration ?? 0) / 2), preferredTimescale: 600)).image
        let poster = still.flatMap { jpeg($0, quality: 0.82) }
        var taken: String? = nil
        if let creation = try? await asset.load(.creationDate)?.load(.dateValue) {
            let comps = Calendar.current.dateComponents([.year, .month, .day, .hour, .minute, .second], from: creation)
            if let y = comps.year, y > 1970, let mo = comps.month, let d = comps.day, let h = comps.hour, let mi = comps.minute, let sc = comps.second {
                taken = String(format: "%04d-%02d-%02dT%02d:%02d:%02d%@", y, mo, d, h, mi, sc, PhotoInfo.localOffset(creation))
            }
        }
        var make: String? = nil
        var modelName: String? = nil
        var place: PhotoPlace? = nil
        if let items = try? await asset.load(.commonMetadata) {
            for item in items {
                if item.commonKey == .commonKeyMake, let s = try? await item.load(.stringValue) { make = s }
                if item.commonKey == .commonKeyModel, let s = try? await item.load(.stringValue) { modelName = s }
                if item.commonKey == .commonKeyLocation, let s = try? await item.load(.stringValue), place == nil {
                    place = PhotoPlace.parseISO6709(s)
                }
            }
        }
        let cam = PhotoCamera(make: make, model: modelName)
        return (poster, rotatedSize?.0, rotatedSize?.1, duration.flatMap { $0.isFinite && $0 > 0 ? $0 : nil }, taken, cam.isEmpty ? nil : cam, place)
    }

    /// Keeps a video with its still beside it, as a photo under the video's ID plus `-poster`.
    func addVideo(
        _ data: Data,
        name: String,
        mime: String,
        vaultId: String,
        model: AppModel,
        id given: String? = nil,
        placeOverride: PhotoPlace? = nil,
        skipVision: Bool = false
    ) async throws -> JSONValue {
        let facts = await Self.videoFacts(data, name: name)
        let id = given ?? UUID().uuidString.lowercased()
        var extra: [String: JSONValue] = [:]
        if let poster = facts.poster,
           let still = try? await addPhoto(
               poster, vaultId: vaultId, model: model, id: Doc.posterId(id), keepOriginal: false, skipVision: true
           ) {
            extra["poster"] = still["attrs"]?["id"] ?? .null
        }
        if let w = facts.width { extra["width"] = .double(w) }
        if let h = facts.height { extra["height"] = .double(h) }
        if let taken = facts.taken { extra["taken"] = .string(taken) }
        if let cam = facts.camera { extra["camera"] = Self.cameraJSON(cam) }
        let video: (data: Data, patch: PlacePatch) = hidesPlaces(vaultId, model: model) ? await Task.detached { PlaceStrip.video(data) }.value ?? (data, []) : (data, [])
        model.putPhotoPlace(photoId: id, vaultId: vaultId, place: placeOverride ?? facts.place, patches: [id: video.patch])
        if !skipVision, let poster = facts.poster {
            model.enqueuePhotoVision(photoId: id, vaultId: vaultId, data: poster)
        }
        return try await addFile(video.data, name: name, mime: mime, vaultId: vaultId, model: model, duration: facts.duration, extra: extra, id: id)
    }

    func addFile(_ data: Data, name: String, mime: String, vaultId: String, model: AppModel, duration: Double? = nil, extra: [String: JSONValue] = [:], id given: String? = nil, seal: Bool? = nil) async throws -> JSONValue {
        let video = mime.hasPrefix("video/")
        let limit = video ? Self.maxVideoBytes : Self.maxFileBytes
        if data.count > limit {
            throw AddError.tooBig("\(name) is \(ByteCountFormatter.string(fromByteCount: Int64(data.count), countStyle: .file)). \(video ? "Videos" : "Files") can be up to \(ByteCountFormatter.string(fromByteCount: Int64(limit), countStyle: .file)).")
        }
        let id = given ?? UUID().uuidString.lowercased()
        var data = data
        // A video attached as a file says where it was shot too.
        if given == nil, video, hidesPlaces(vaultId, model: model, seal: seal), let clean = await Task.detached(operation: { [data] in PlaceStrip.video(data) }).value {
            data = clean.data
            model.putPhotoPlace(photoId: id, vaultId: vaultId, place: nil, patches: [id: clean.patch])
        }
        try await keep(id, data, vaultId: vaultId, model: model, seal: seal, pending: Pending(id: id, vaultId: vaultId, mime: mime, sealed: false, fileName: name, duration: duration))
        return Doc.fileNode(id: id, name: name, mime: mime, size: Int64(data.count), duration: duration, extra: extra)
    }

    /// Seals it if it's to be sealed and writes it here, both off the main thread (a video can be a gigabyte).
    private func keep(_ id: String, _ data: Data, vaultId: String, model: AppModel, seal: Bool?, pending item: Pending) async throws {
        var item = item
        item.account = model.accountId
        var key: SymmetricKey?
        if seal ?? (model.vault(vaultId)?.isEncrypted == true) {
            guard let k = model.repo.keyring.key(vaultId) else { throw AddError.locked }
            key = k
            item.sealed = true
        }
        let url = file(id)
        let facts = AttachmentSeal.Facts(mime: item.mime, size: data.count, name: item.fileName, width: item.width, height: item.height, duration: item.duration)
        try await Task.detached {
            let stored = try key.map { try AttachmentSeal.seal(data, id: id, vaultId: vaultId, key: $0, facts: facts) } ?? data
            try stored.write(to: url)
        }.value
        pending.append(item)
        model.uploads.waiting = waiting(model)
        Task { await upload(model: model) }
    }

    /// Sends what's waiting, as the web app's `upload`. Asked while it's sending, it goes over the list once more after,
    /// for what was added meanwhile; every caller waits for the end.
    func upload(model: AppModel) async {
        again = true
        let task = uploading ?? Task {
            while again {
                again = false
                await uploadOnce(model)
            }
            uploading = nil
        }
        uploading = task
        await task.value
    }

    /// One at a time, oldest first. One the server refuses or fails on stays, original and all, to be tried again, and
    /// the rest go on. A space whose owner hasn't connected Google Drive holds up only its own; what would stop the
    /// rest too (offline, signed out) ends it.
    private func uploadOnce(_ model: AppModel) async {
        let expectedAccount = model.accountId
        guard !expectedAccount.isEmpty else { return }
        let sessionApi = model.api
        var noDrive: Set<String> = []
        var problem: UploadState.Problem?
        defer {
            if model.accountId == expectedAccount {
                let left = waiting(model)
                if !noDrive.isEmpty, problem == nil || problem == .failed { problem = .needsDrive }
                model.uploads = UploadState(waiting: left, problem: left > 0 ? problem : nil, noDrive: noDrive)
            }
        }
        for item in pending where item.account == expectedAccount {
            guard model.accountId == expectedAccount else { return }
            if noDrive.contains(item.vaultId) { continue }
            if let wait = refused[item.id], wait.until > .now {
                problem = .failed
                continue
            }
            let url = file(item.id)
            guard let data = await Task.detached(operation: { try? Data(contentsOf: url) }).value else {
                pending.removeAll { $0.id == item.id }
                continue
            }
            guard model.accountId == expectedAccount else { return }
            let result: ServerAPI.UploadResult
            do {
                result = try await sessionApi.upload(
                    item.id, data: data, mime: item.sealed ? "application/octet-stream" : item.mime, vaultId: item.vaultId, sealed: item.sealed,
                    fileName: item.fileName, width: item.width, height: item.height, duration: item.duration)
            } catch APIError.status {
                result = .rejected
            } catch is CancellationError {
                return
            } catch {
                problem = error as? APIError == .signedOut ? .signedOut : .offline
                return
            }
            switch result {
            case .ok:
                refused[item.id] = nil
                pending.removeAll { $0.id == item.id }
                if model.accountId == expectedAccount { model.uploads.waiting = waiting(model) }
                if item.dropAfterUpload == true { try? FileManager.default.removeItem(at: url) }
            case .rejected:
                problem = .failed
                // Its space may not be on the server yet. Half a minute, then twice as long each time, up to an hour: a
                // photo that can't go up isn't sent every minute over a phone's connection.
                let seconds = min((refused[item.id]?.seconds ?? 15) * 2, 3600)
                refused[item.id] = (seconds, .now + seconds)
            case .needsDrive:
                // Kept here until Google Drive is connected; shown from this device meanwhile.
                noDrive.insert(item.vaultId)
            case .notConfigured:
                problem = .notConfigured
                return
            }
        }
    }

    /// How many of this account's wait to go up.
    private func waiting(_ model: AppModel) -> Int { pending.count { $0.account == model.accountId } }

    /// Says what was just added to a space stays on this device when it can't go up, as the web's `useKeptHere`: what
    /// waits in another space doesn't count, and only the space's owner, whose Google Drive it needs, gets the way to
    /// Settings. `sent` is for photos and files that are entries already: while the message that said so still shows,
    /// this takes its place and keeps its Undo. Later, Undo could take back something else. Returns whether it said so.
    @discardableResult
    func tellKept(_ nodes: [JSONValue], vaultId: String, model: AppModel, sent: Bool = false) async -> Bool {
        guard !nodes.isEmpty else { return false }
        let said = model.toast
        await upload(model: model)
        let undo = sent && said?.undo == true && model.toast == said
        let one = nodes.count == 1
        var these = one ? "This" : "These"
        if !sent {
            let kinds = Set(nodes.map { node in
                guard node["type"]?.stringValue == "file" else { return "photo" }
                let mime = node["attrs"]?["mime"]?.stringValue ?? ""
                return mime.hasPrefix("video/") ? "video" : mime.hasPrefix("audio/") ? "voice message" : "file"
            })
            these += " \(kinds.count == 1 ? kinds.first! : "attachment")\(one ? "" : "s")"
        }
        these += one ? " stays" : " stay"
        if model.uploads.noDrive.contains(vaultId) {
            let mine = model.vault(vaultId)?.isOwner ?? true
            model.toast = Toast(message: "\(these) on this device until \(mine ? "Google Drive is connected" : "the space's owner connects Google Drive").", undo: undo, settings: mine)
        } else if model.uploads.problem == .notConfigured {
            model.say("\(these) on this device for now: storage isn't set up on the server yet.", undoable: undo)
        } else {
            return false
        }
        return true
    }
}

/// A photo, or a video's still, as a square thumbnail.
struct PhotoThumb: View {
    @Environment(AppModel.self) private var model
    let media: Doc.Media
    let vaultId: String
    var size: CGFloat? = nil
    var proxy = false
    @State private var image: PlatformImage?

    var body: some View {
        Color.clear
            .aspectRatio(1, contentMode: .fit)
            .frame(width: size, height: size)
            .overlay {
                if let image {
                    Image(platform: image).resizable().scaledToFill()
                } else {
                    Theme.sunken.overlay { Image(systemName: model.vault(vaultId)?.isEncrypted == true ? "lock" : "photo").foregroundStyle(Theme.muted) }
                }
            }
            .overlay(alignment: .topTrailing) {
                if case .video(let file) = media { VideoMark(duration: file.duration) }
            }
            .clipShape(RoundedRectangle(cornerRadius: 6))
            .task(id: media.id) {
                let id: String =
                    switch media {
                    case .photo(let id): id
                    case .video(let file): file.poster ?? Doc.posterId(file.id)
                    }
                if FeedPhotos.isWeb(id) {
                    image = await FeedPhotos.image(id, proxy: proxy, model: model).map(PlatformImage.init(whole:))
                    return
                }
                // Three pixels a point, for the size it's shown at; a grid cell when it fills its space.
                image = await Attachments.shared.thumbnail(id, pixels: Int((size ?? 200) * 3), model: model)
            }
    }
}

/// An entry's photos, videos, voice messages, files and web links, under its bubble, as the web app's `Attachments`:
/// photos and videos whole at their own shapes (large, as thumbnails, or as a count, by the device's setting or the
/// entry's own), four at most with the rest counted on the last; voice messages playing where they are; files as chips;
/// links as cards.
struct EntryAttachments: View {
    @Environment(AppModel.self) private var model
    @Environment(WindowState.self) private var window
    @AppStorage("photoStyle") private var deviceStyle = "thumbs"
    let card: Card
    @State private var viewing: String?

    static let maxPhotos = 4

    var body: some View {
        let media = BubbleMemo.value(model, card, "media") { Doc.media(card.content) }
        let all = BubbleMemo.value(model, card, "files") { Doc.files(card.content).filter { !$0.isVideo } }
        let voices = all.filter(\.isAudio)
        let files = all.filter { !$0.isAudio }
        let style = card.payload["preview"]?["photos"]?.stringValue ?? deviceStyle
        if !media.isEmpty || !all.isEmpty || BubbleLinks.has(card, model: model) {
            VStack(alignment: .leading, spacing: 4) {
                if !media.isEmpty, style == "off" {
                    Button { viewing = media[0].id } label: {
                        Label(Self.mediaCount(media), systemImage: media.allSatisfy { if case .video = $0 { true } else { false } } ? "video" : "photo")
                            .font(.footnote).foregroundStyle(Theme.muted)
                            .padding(.horizontal, 10).padding(.vertical, 4)
                            .background(Capsule().fill(Theme.surface)).overlay(Capsule().stroke(Theme.line))
                    }
                    .buttonStyle(.plain)
                } else if !media.isEmpty {
                    let height: CGFloat = style == "thumbs" ? 180 : 280
                    FlowLayout(spacing: 4, fits: true) {
                        ForEach(Array(media.prefix(Self.maxPhotos).enumerated()), id: \.element.id) { i, m in
                            let more = i == Self.maxPhotos - 1 ? media.count - Self.maxPhotos : 0
                            ShapedThumb(media: m, vaultId: card.vaultId, height: height, alone: media.count == 1 && style != "thumbs", more: more)
                                .onTapGesture { viewing = m.id }
                                .contextMenu {
                                    PhotoMenu(id: m.id, card: card)
                                    PublicLinkMenu(id: m.id, vaultId: card.vaultId)
                                }
                        }
                    }
                }
                ForEach(voices) { file in VoicePlayer(file: file, vaultId: card.vaultId, card: card) }
                ForEach(files) { file in FileChip(file: file, vaultId: card.vaultId) }
                BubbleLinks(card: card)
            }
            .frame(maxWidth: 560, alignment: .leading)
            .padding(.top, 2)
            .onChange(of: viewing) { _, start in
                guard let start else { return }
                window.viewer = ViewerRequest(media: media, start: start, vaultId: card.vaultId)
                viewing = nil
            }
        }
    }

    /// "3 photos", "1 video", "2 photos and 1 video".
    static func mediaCount(_ items: [Doc.Media]) -> String {
        let videos = items.filter { if case .video = $0 { true } else { false } }.count
        let photos = items.count - videos
        func say(_ n: Int, _ one: String) -> String { n == 1 ? "1 \(one)" : "\(n.formatted()) \(one)s" }
        if photos > 0 && videos > 0 { return "\(say(photos, "photo")) and \(say(videos, "video"))" }
        return videos > 0 ? say(videos, "video") : say(photos, "photo")
    }
}

/// As wide as `width`, or as there's room for, and as tall as its shape makes it then: nothing runs off a narrow screen.
struct FitWidth: Layout {
    let width: CGFloat
    let ratio: CGFloat
    var heights: ClosedRange<CGFloat> = 0 ... .infinity

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let w = min(proposal.width ?? width, width)
        return CGSize(width: w, height: min(max(w / ratio, heights.lowerBound), heights.upperBound))
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        for view in subviews { view.place(at: CGPoint(x: bounds.midX, y: bounds.midY), anchor: .center, proposal: ProposedViewSize(bounds.size)) }
    }
}

/// A photo, or a video's still, whole at its own shape, a row's height tall (a lone one larger, up to 480 points),
/// as the web's `.thumb`; a video marked with its length, and the last of a row with how many more there are.
struct ShapedThumb: View {
    @Environment(AppModel.self) private var model
    let media: Doc.Media
    let vaultId: String
    var height: CGFloat = 280
    var alone = false
    var more = 0
    @State private var image: PlatformImage?

    private var aspect: CGFloat {
        if let image, image.size.height > 0 { return image.size.width / image.size.height }
        if case .video(let f) = media, let w = f.width, let h = f.height, h > 0 { return w / h }
        return 1
    }

    var body: some View {
        let tall = alone ? min(480, 440 / max(aspect, 0.3)) : height
        let width = min(alone ? 560 : 440, max(96, tall * aspect))
        // One too wide for that is shorter, not set in bands, as one too wide for the screen is.
        FitWidth(width: width, ratio: max(aspect, width / tall)) { ZStack {
            Theme.sunken
            if let image {
                Image(platform: image).resizable().scaledToFit()
            } else {
                Image(systemName: model.vault(vaultId)?.isEncrypted == true ? "lock" : "photo").foregroundStyle(Theme.muted)
            }
            if more > 0 {
                Color.black.opacity(0.45)
                Text("+\(more)").font(.title3.weight(.bold)).foregroundStyle(.white)
            }
        } }
        .overlay(alignment: .topTrailing) {
            if case .video(let file) = media, more == 0 { VideoMark(duration: file.duration) }
        }
        .clipShape(RoundedRectangle(cornerRadius: 12))
        .overlay(RoundedRectangle(cornerRadius: 12).stroke(Theme.line))
        .contentShape(RoundedRectangle(cornerRadius: 12))
        .task(id: media.id) {
            let id: String =
                switch media {
                case .photo(let id): id
                case .video(let file): file.poster ?? Doc.posterId(file.id)
                }
            image = await Attachments.shared.thumbnail(id, pixels: 1200, model: model)
        }
    }
}

/// A video's length with a play mark, in a dark pill in a corner of its still, as the web's `VideoMark`.
struct VideoMark: View {
    let duration: Double?

    var body: some View {
        HStack(spacing: 3) {
            if let duration { Text(Doc.clipLength(duration)).monospacedDigit() }
            Image(systemName: "play.fill").imageScale(.small)
        }
        .font(.caption2.weight(.semibold))
        .foregroundStyle(.white)
        .padding(.horizontal, 7).padding(.vertical, 3)
        .background(Capsule().fill(.black.opacity(0.55)))
        .fixedSize()
        .padding(6)
    }
}

/// Compact LIVE pill shown on Live Photos & Motion Photos across tiles, bubbles, and the viewer.
struct LiveBadge: View {
    var active = false

    var body: some View {
        HStack(spacing: 3) {
            Image(systemName: "livephoto").imageScale(.small)
            Text("LIVE")
        }
        .font(.caption2.weight(.semibold))
        .foregroundStyle(active ? Theme.onAccent : .white)
        .padding(.horizontal, 7).padding(.vertical, 3)
        .background(Capsule().fill(active ? Theme.accent.opacity(0.85) : Color.black.opacity(0.55)))
        .padding(6)
    }
}

/// A photo's right-click menu: favorite, copy, download original, open entry, show in journal, trash.
struct PhotoMenu: View {
    @Environment(AppModel.self) private var model
    @Environment(WindowState.self) private var window
    let id: String
    let card: Card
    /// Whether it says where it was taken: not under its entry's own menu, which does.
    var places = true

    var body: some View {
        let liveCard = model.card(card.id) ?? card
        let facts = Doc.mediaFacts(in: liveCard, id: id)
        let isFav = facts?.favorite == true
        if model.canEdit(liveCard) {
            Button(isFav ? "Remove from favorites" : "Add to favorites") {
                model.toggleMediaFavorite(cardId: liveCard.id, mediaId: id, on: !isFav)
            }
        }
        Button("Copy photo") {
            Task {
                let targetId = Doc.displayPhotoId(id, facts: facts)
                guard let data = await Attachments.shared.data(targetId, model: model), let image = PlatformImage(data: data) else { return }
                #if os(macOS)
                NSPasteboard.general.clearContents()
                NSPasteboard.general.writeObjects([image])
                #else
                UIPasteboard.general.image = image
                #endif
                model.say("Copied")
            }
        }
        Button(facts?.original != nil ? "Download original" : "Download photo") {
            Task { await saveMediaAttachment(id: id, facts: facts, fallbackName: "Photo-\(id.prefix(8)).jpg", model: model, window: window) }
        }
        Button("Open entry") { window.openEntry = liveCard.id }
        Button("Show in journal") { window.page = .journal(StreamFilter(vaultId: liveCard.vaultId)); window.lastSaved = liveCard.id }
        if places, let place = model.place(ofPhoto: id, facts: facts) { LocationItems(place: place, cardId: liveCard.id, photoId: id) }
        if MediaEntry.isPureMedia(liveCard) && model.canManage(liveCard) {
            Divider()
            Button("Move to Trash", role: .destructive) { model.trash([liveCard.id]) }
        }
    }
}

/// Saves a photo's original (when present) or display copy to Downloads on Mac, or opens the share preview on iOS.
@MainActor
func saveMediaAttachment(id: String, facts: PhotoFacts?, fallbackName: String, model: AppModel, window: WindowState? = nil) async {
    let targetId = facts?.original?.id ?? Doc.displayPhotoId(id, facts: facts)
    let fileName = facts?.original?.name ?? fallbackName
    guard let url = await Attachments.shared.fileURL(targetId, name: fileName, model: model) else {
        model.say("That file can't be fetched now.")
        return
    }
    #if os(macOS)
    let downloads = FileManager.default.urls(for: .downloadsDirectory, in: .userDomainMask)[0]
    var target = downloads.appending(path: fileName)
    var n = 1
    while FileManager.default.fileExists(atPath: target.path) {
        n += 1
        let base = (fileName as NSString).deletingPathExtension
        let ext = (fileName as NSString).pathExtension
        target = downloads.appending(path: ext.isEmpty ? "\(base) \(n)" : "\(base) \(n).\(ext)")
    }
    do {
        try FileManager.default.copyItem(at: url, to: target)
        NSWorkspace.shared.activateFileViewerSelecting([target])
        model.say("Saved to Downloads")
    } catch {
        model.say("It couldn't be saved to Downloads.")
    }
    #else
    (window ?? model.activeWindow)?.preview = url
    #endif
}

/// An attached file as a chip, as the web app's: its kind, name, and size with its extension; pressing it opens it in
/// the app that reads it, the share button shares it by a public link (in a vault that can), and the arrow saves a
/// copy (to Downloads on a Mac; a phone offers where). A sound plays where it is instead.
struct FileChip: View {
    @Environment(AppModel.self) private var model
    @Environment(WindowState.self) private var window
    let file: Doc.FileInfo
    let vaultId: String
    /// On the Files page, stretches across the full reading column with right-aligned action buttons.
    var fullWidth = false
    @State private var opening = false

    var body: some View {
        if file.isAudio {
            VoicePlayer(file: file, vaultId: vaultId)
        } else {
            HStack(spacing: 0) {
                Button(action: open) {
                    HStack(spacing: 10) {
                        Image(systemName: file.symbol)
                            .frame(width: 28, height: 28)
                            .background(RoundedRectangle(cornerRadius: 8).fill(Theme.sunken))
                            .foregroundStyle(Theme.muted)
                        VStack(alignment: .leading, spacing: 1) {
                            Text(file.name).font(.subheadline.weight(.semibold)).lineLimit(1).truncationMode(.middle)
                            Text(Self.detail(file)).font(.caption).foregroundStyle(Theme.muted)
                        }
                        if opening { ProgressView().controlSize(.small) }
                        if fullWidth { Spacer(minLength: 8) }
                    }
                    .padding(.leading, 8).padding(.trailing, 4).padding(.vertical, 6)
                    .frame(maxWidth: fullWidth ? .infinity : nil, alignment: .leading)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .help("Open \(file.name)")
                if model.vault(vaultId).map({ $0.role != .viewer && !$0.isEncrypted }) ?? false {
                    Button(action: share) { Image(systemName: "square.and.arrow.up").frame(width: 34, height: 40).contentShape(Rectangle()) }
                        .buttonStyle(.plain).foregroundStyle(Theme.muted)
                        .help("Share via public link (anyone with it can open it)")
                        .accessibilityLabel("Share \(file.name) via a public link")
                }
                Button(action: save) { Image(systemName: "arrow.down.to.line").frame(width: 34, height: 40).contentShape(Rectangle()) }
                    .buttonStyle(.plain).foregroundStyle(Theme.muted)
                    .help("Download")
                    .accessibilityLabel("Download \(file.name)")
            }
            .frame(maxWidth: fullWidth ? .infinity : 360, alignment: .leading)
            .fixedSize(horizontal: !fullWidth, vertical: false)
            .background(RoundedRectangle(cornerRadius: 12).fill(Theme.surface))
            .overlay(RoundedRectangle(cornerRadius: 12).stroke(Theme.line))
        }
    }

    /// "150 B · TXT", as the web's chip.
    static func detail(_ file: Doc.FileInfo) -> String {
        [file.size.map(fileSize), extensionLabel(file.name)].compactMap { $0 }.joined(separator: " · ")
    }

    /// A file's size as the web app writes it: "150 B", "12 KB", "3.4 MB", "1.2 GB".
    static func fileSize(_ bytes: Int64) -> String {
        if bytes < 1024 { return "\(bytes) B" }
        if bytes < 1024 * 1024 { return "\(Int((Double(bytes) / 1024).rounded())) KB" }
        if bytes >= 1024 * 1024 * 1024 { return String(format: "%g GB", (Double(bytes) / 1_073_741_824 * 10).rounded() / 10) }
        let mb = Double(bytes) / 1_048_576
        return mb < 10 ? String(format: "%.1f MB", mb) : "\(Int(mb.rounded())) MB"
    }

    /// A file's extension in capitals, "PDF", or "File".
    static func extensionLabel(_ name: String) -> String {
        guard let dot = name.lastIndex(of: "."), case let ext = name[name.index(after: dot)...], (1...5).contains(ext.count), ext.allSatisfy({ $0.isLetter || $0.isNumber }) else { return "File" }
        return ext.uppercased()
    }

    private func share() {
        Task {
            switch await model.api.shareDriveLink(file.id) {
            case .success(let url):
                Clipboard.copy(url)
                model.say("Public link copied")
            case .failure(let error):
                model.say(error.localizedDescription)
            }
        }
    }

    private func save() {
        Task {
            guard let url = await Attachments.shared.fileURL(file.id, name: file.name, model: model) else {
                model.say("That file can't be fetched now.")
                return
            }
            #if os(macOS)
            let downloads = FileManager.default.urls(for: .downloadsDirectory, in: .userDomainMask)[0]
            var target = downloads.appending(path: file.name)
            var n = 1
            while FileManager.default.fileExists(atPath: target.path) {
                n += 1
                let base = (file.name as NSString).deletingPathExtension
                let ext = (file.name as NSString).pathExtension
                target = downloads.appending(path: ext.isEmpty ? "\(base) \(n)" : "\(base) \(n).\(ext)")
            }
            do {
                try FileManager.default.copyItem(at: url, to: target)
                NSWorkspace.shared.activateFileViewerSelecting([target])
            } catch {
                model.say("It couldn't be saved to Downloads.")
            }
            #else
            window.preview = url
            #endif
        }
    }

    private func open() {
        opening = true
        Task {
            defer { opening = false }
            guard let url = await Attachments.shared.fileURL(file.id, name: file.name, model: model) else {
                model.say("That file can't be fetched now.")
                return
            }
            #if os(macOS)
            NSWorkspace.shared.open(url)
            #else
            window.preview = url
            #endif
        }
    }
}

/// What the photo viewer shows, as the web's `PhotoViewer` is opened: the photos and videos to page through, which to
/// start at, and, from the Photos page, each one's entry for its caption.
struct ViewerRequest: Identifiable {
    let id = UUID()
    var media: [Doc.Media]
    var start: String
    var vaultId: String
    /// By photo, the entry it's in and its day, named over the photo to open it.
    var entries: [String: (card: String, day: String)] = [:]
    /// Non-nil when opened from a collapsed Photo Stack tile on Photos.
    var stackKey: String? = nil
    /// The feed post whose photos these are, still on their site: their addresses are their IDs.
    var feedPost: String? = nil
    /// Whether the server may fetch those that can't be fetched from here.
    var proxy = false
    /// When non-nil, forces the Details panel open or closed (on appear and whenever it changes).
    var infoOpenOverride: Bool? = nil
}

/// Photos and videos over the whole window, as the web's viewer: the one shown in the middle, zoomed with a pinch, the
/// wheel or + and −; the previous and next at its sides; how far along it is; a row of all of them along the foot;
/// from the Photos page, its entry and day at the top, pressed to open it; star to favorite, trash for pure media
/// entries, info panel for caption/date/EXIF/original download, and a close. Arrows page, Esc closes.
struct MediaViewer: View {
    @Environment(AppModel.self) private var model
    @Environment(WindowState.self) private var window
    @Environment(\.openURL) private var openURL
    #if os(iOS)
    @Environment(\.horizontalSizeClass) private var sizeClass
    #endif
    let request: ViewerRequest
    let close: () -> Void
    @State private var current: String = ""
    @State private var scale: CGFloat = 1
    @State private var liveReplayToken = 0
    @State private var livePlaying = false
    @State private var trashed: Set<String> = []
    @State private var editingPhoto = false
    @AppStorage("photoInfoOpen") private var storedInfoOpen = false
    @State private var infoOpen = false
    @FocusState private var focused: Bool

    private var activeMedia: [Doc.Media] {
        request.media.filter { !trashed.contains($0.id) }
    }

    private func cardFor(_ mediaId: String) -> Card? {
        if FeedPhotos.isWeb(mediaId) { return nil }
        if let entry = request.entries[mediaId], let c = model.card(entry.card), !c.deleted { return c }
        return model.index.live.first { c in
            ( [c.content] + c.morePages ).contains { Doc.media($0).contains { $0.id == mediaId } }
        }
    }

    var body: some View {
        let media = activeMedia
        let at = media.firstIndex { $0.id == current } ?? 0
        let currentMedia: Doc.Media? = media.indices.contains(at) ? media[at] : nil
        let currentCard: Card? = currentMedia.flatMap { cardFor($0.id) }
        let currentFacts: PhotoFacts? = currentMedia.flatMap { m in currentCard.flatMap { Doc.mediaFacts(in: $0, id: m.id) } }
        let currentCaption: String = currentMedia.flatMap { m in currentCard.map { MediaEntry.photoCaption(in: $0, mediaId: m.id) } } ?? ""
        let isFav = currentFacts?.favorite == true
        let canEdit = currentCard.map { model.canEdit($0) } ?? false
        let canTrash = currentCard.map { MediaEntry.isPureMedia($0) && model.canManage($0) } ?? false

        HStack(spacing: 0) {
            ZStack {
                Color(red: 0x0B / 255, green: 0x0D / 255, blue: 0x0C / 255).ignoresSafeArea()
                    .contentShape(Rectangle())
                    .onTapGesture(perform: close)
                if let m = currentMedia {
                    MediaPage(media: m, facts: currentFacts, vaultId: request.vaultId, proxy: request.proxy, scale: $scale, liveReplayToken: liveReplayToken, livePlaying: $livePlaying)
                        .id(m.id)
                        .padding(.horizontal, narrow ? 0 : media.count > 1 ? 56 : 16)
                        .padding(.top, narrow && request.entries[current] != nil ? 92 : 52)
                        .padding(.bottom, media.count > 1 ? (currentCaption.isEmpty ? 104 : 138) : (currentCaption.isEmpty ? 24 : 64))
                        // A swipe pages, as on a phone's photo viewer, while the photo isn't zoomed.
                        .simultaneousGesture(DragGesture(minimumDistance: 30).onEnded { v in
                            guard scale <= 1, abs(v.translation.width) > abs(v.translation.height), abs(v.translation.width) > 60 else { return }
                            step(v.translation.width < 0 ? 1 : -1)
                        })
                        .accessibilityAction(named: "Next") { step(1) }
                        .accessibilityAction(named: "Previous") { step(-1) }
                        .contextMenu {
                            if case .photo(let id) = m, let entry = currentCard {
                                PhotoMenu(id: id, card: entry)
                            }
                        }
                }
                VStack {
                    HStack(spacing: 8) {
                        if !narrow { entryButton(currentCaption) }
                        Spacer()
                        if scale > 1 {
                            Button("\(Int(scale * 100))% · Fit") { withAnimation { scale = 1 } }
                                .buttonStyle(.plain).foregroundStyle(.white).font(.system(size: 13))
                                .padding(.horizontal, 10).padding(.vertical, 6).background(Capsule().fill(.black.opacity(0.55)))
                                .help("Fit the photo to the screen (0)")
                        }
                        if currentFacts?.livePhotoMotion != nil, case .photo = currentMedia {
                            Button {
                                scale = 1
                                liveReplayToken += 1
                            } label: {
                                HStack(spacing: 4) {
                                    Image(systemName: "livephoto").font(.system(size: 12, weight: .semibold))
                                    Text("LIVE").font(.system(size: 12, weight: .semibold))
                                }
                                .foregroundStyle(livePlaying ? Theme.onAccent : .white)
                                .padding(.horizontal, 10).padding(.vertical, 7)
                                .background(Capsule().fill(livePlaying ? Theme.accent.opacity(0.85) : Color.black.opacity(0.55)))
                            }
                            .buttonStyle(.plain)
                            .help("Play Live Photo (L)")
                            .accessibilityLabel("Play Live Photo")
                        }
                        if canEdit, let m = currentMedia, let card = currentCard {
                            if case .photo = m {
                                viewerIcon("crop.rotate", "Edit photo") {
                                    scale = 1
                                    editingPhoto = true
                                }
                                .help("Edit photo (E)")
                            }
                            viewerIcon(isFav ? "star.fill" : "star", isFav ? "Remove from favorites" : "Add to favorites", tint: isFav ? .yellow : .white) {
                                model.toggleMediaFavorite(cardId: card.id, mediaId: m.id, on: !isFav)
                            }
                            .help(isFav ? "Remove from favorites (F)" : "Add to favorites (F)")
                        }
                        if canTrash, let m = currentMedia, let card = currentCard {
                            viewerIcon("trash", "Move to Trash") {
                                trashCurrent(media: m, card: card)
                            }
                            .help("Move to Trash")
                        }
                        if currentMedia != nil && currentCard != nil {
                            viewerIcon(infoOpen ? "info.circle.fill" : "info.circle", "Details", active: infoOpen) {
                                withAnimation(.easeInOut(duration: 0.18)) {
                                    infoOpen.toggle()
                                    #if os(macOS)
                                    storedInfoOpen = infoOpen
                                    #endif
                                }
                            }
                            .help("Details (I)")
                        }
                        if let m = currentMedia, FeedPhotos.isWeb(m.id) {
                            if let post = request.feedPost.flatMap({ model.card($0) }) {
                                let saving = FeedPhotoSaves.shared.running[post.id] != nil
                                if saving || model.feedPhotosToSave(post).contains(m.id) {
                                    viewerIcon("square.and.arrow.down", saving ? "Saving to Drive…" : "Save to Drive", tint: .white.opacity(saving ? 0.5 : 1)) {
                                        Task { await model.saveFeedPhotos(post, only: m.id) }
                                    }
                                    .disabled(saving)
                                    .help("Save to Drive")
                                }
                            }
                            if let url = PttFeeds.safeHttpURL(m.id) {
                                viewerIcon("arrow.up.right", "Open original") { openURL(url) }
                                    .help("Open original")
                            }
                        }
                        viewerIcon("xmark", "Close", action: close)
                    }
                    .padding(12)
                    // On a phone the buttons leave no room beside them, so it has a line of its own, as on the web.
                    if narrow {
                        entryButton(currentCaption)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .padding(.horizontal, 12)
                    }
                    Spacer()
                    if !currentCaption.isEmpty {
                        Text(currentCaption)
                            .font(.system(size: 13.5))
                            .foregroundStyle(.white)
                            .multilineTextAlignment(.center)
                            .lineLimit(3)
                            .padding(.horizontal, 14).padding(.vertical, 7)
                            .background(RoundedRectangle(cornerRadius: 10).fill(.black.opacity(0.62)))
                            .padding(.horizontal, 20)
                            .padding(.bottom, media.count > 1 ? 4 : 14)
                    }
                    if let stackKey = request.stackKey, media.count > 1, let m = currentMedia {
                        let isTop = DisplayPrefs.shared.photoStackTopPicks[stackKey] == m.id
                        let otherPureIds: [String] = media.filter { $0.id != m.id }.compactMap { other in
                            guard let c = cardFor(other.id), MediaEntry.isPureMedia(c), model.canManage(c) else { return nil }
                            return c.id
                        }
                        HStack(spacing: 8) {
                            Button {
                                DisplayPrefs.shared.photoStackTopPicks[stackKey] = m.id
                                model.say("Set as top pick")
                            } label: {
                                Label(isTop ? "Top pick" : "Set as top pick", systemImage: isTop ? "checkmark.circle.fill" : "star.circle")
                                    .font(.caption.weight(.semibold))
                                    .padding(.horizontal, 10).padding(.vertical, 5)
                                    .background(Capsule().fill(isTop ? Theme.accent.opacity(0.85) : Color.black.opacity(0.65)))
                                    .foregroundStyle(isTop ? Theme.onAccent : .white)
                            }
                            .buttonStyle(.plain)
                            if !otherPureIds.isEmpty {
                                Button {
                                    for other in media where other.id != m.id { trashed.insert(other.id) }
                                    model.trash(otherPureIds)
                                } label: {
                                    Text("Keep only this")
                                        .font(.caption.weight(.semibold))
                                        .padding(.horizontal, 10).padding(.vertical, 5)
                                        .background(Capsule().fill(Color.black.opacity(0.65)))
                                        .foregroundStyle(.white)
                                }
                                .buttonStyle(.plain)
                            }
                            Button {
                                DisplayPrefs.shared.unstackedPhotoStacks.insert(stackKey)
                                model.say("Unstacked")
                                close()
                            } label: {
                                Text("Unstack")
                                    .font(.caption.weight(.semibold))
                                    .padding(.horizontal, 10).padding(.vertical, 5)
                                    .background(Capsule().fill(Color.black.opacity(0.65)))
                                    .foregroundStyle(.white)
                            }
                            .buttonStyle(.plain)
                        }
                        .padding(.bottom, 4)
                    }
                    if media.count > 1 {
                        Text("\(at + 1) / \(media.count)").font(.system(size: 12).monospacedDigit()).foregroundStyle(.white.opacity(0.8))
                        ScrollViewReader { proxy in
                            ScrollView(.horizontal, showsIndicators: false) {
                                LazyHStack(spacing: 6) {
                                    ForEach(media) { m in
                                        Button { current = m.id; scale = 1 } label: {
                                            PhotoThumb(media: m, vaultId: request.vaultId, size: 48, proxy: request.proxy)
                                                .frame(width: 48, height: 48)
                                                .clipShape(RoundedRectangle(cornerRadius: 6))
                                                .overlay(RoundedRectangle(cornerRadius: 6).stroke(.white, lineWidth: m.id == current ? 2 : 0))
                                                .opacity(m.id == current ? 1 : 0.6)
                                        }
                                        .buttonStyle(.plain)
                                        .id(m.id)
                                    }
                                }
                                .padding(.horizontal, 12)
                            }
                            .frame(height: 56)
                            .onChange(of: current) { _, id in withAnimation { proxy.scrollTo(id, anchor: .center) } }
                            .onAppear { proxy.scrollTo(request.start, anchor: .center) }
                        }
                        .padding(.bottom, 12)
                        .accessibilityLabel("All of them")
                    }
                }
                if media.count > 1, !narrow {
                    HStack {
                        side("chevron.left", "Previous") { step(-1) }
                        Spacer()
                        side("chevron.right", "Next") { step(1) }
                    }
                    .padding(.horizontal, 10)
                }
            }
            .focusable()
            .focused($focused)
            .focusEffectDisabled()
            .onKeyPress(.leftArrow) { step(-1); return .handled }
            .onKeyPress(.rightArrow) { step(1); return .handled }
            .onKeyPress(.escape) { close(); return .handled }
            .onKeyPress(characters: CharacterSet(charactersIn: "+=-0iIfFlLeE")) { press in
                switch press.characters {
                case "+", "=": withAnimation { scale = min(6, scale * 1.5) }
                case "-": withAnimation { scale = max(1, scale / 1.5) }
                case "0": withAnimation { scale = 1 }
                case "e", "E":
                    if canEdit, case .photo = currentMedia {
                        scale = 1
                        editingPhoto = true
                    }
                case "l", "L":
                    if currentFacts?.livePhotoMotion != nil {
                        scale = 1
                        liveReplayToken += 1
                    }
                case "i", "I":
                    withAnimation(.easeInOut(duration: 0.18)) {
                        infoOpen.toggle()
                        #if os(macOS)
                        storedInfoOpen = infoOpen
                        #endif
                    }
                case "f", "F":
                    if let m = currentMedia, let card = currentCard, model.canEdit(card) {
                        model.toggleMediaFavorite(cardId: card.id, mediaId: m.id, on: !isFav)
                    }
                default: break
                }
                return .handled
            }
            #if os(macOS)
            if infoOpen, let m = currentMedia, let card = currentCard {
                PhotoInfoPanel(media: m, card: card, facts: currentFacts, dark: true, openEntry: {
                    close()
                    window.openEntry = card.id
                }, showInSpace: {
                    close()
                    window.page = .journal(StreamFilter(vaultId: card.vaultId))
                    window.lastSaved = card.id
                }, searchLabel: { label in
                    close()
                    window.pendingPhotosQuery = label
                    window.page = .photos()
                }, selectPerson: { personId in
                    close()
                    window.pendingPhotosPersonId = personId
                    window.page = .photos()
                }, dismiss: {
                    withAnimation(.easeInOut(duration: 0.18)) {
                        infoOpen = false
                        storedInfoOpen = false
                    }
                })
                .frame(width: 310)
                .transition(.move(edge: .trailing))
            }
            #endif
        }
        #if !os(macOS)
        .sheet(isPresented: $infoOpen) {
            if let m = currentMedia, let card = currentCard {
                NavigationStack {
                    PhotoInfoPanel(media: m, card: card, facts: currentFacts, dark: false, openEntry: {
                        infoOpen = false
                        close()
                        window.openEntryAfterDismiss(card.id)
                    }, showInSpace: {
                        infoOpen = false
                        close()
                        window.page = .journal(StreamFilter(vaultId: card.vaultId))
                        window.lastSaved = card.id
                    }, searchLabel: { label in
                        infoOpen = false
                        close()
                        window.pendingPhotosQuery = label
                        window.page = .photos()
                    }, selectPerson: { personId in
                        infoOpen = false
                        close()
                        window.pendingPhotosPersonId = personId
                        window.page = .photos()
                    }, dismiss: { infoOpen = false })
                    .navigationTitle("Details")
                    .navigationBarTitleDisplayMode(.inline)
                    .toolbar {
                        ToolbarItem(placement: .confirmationAction) {
                            Button("Done") { infoOpen = false }
                        }
                    }
                }
                .presentationDetents([.fraction(0.74), .large])
                .presentationDragIndicator(.visible)
            }
        }
        #endif
        #if os(macOS)
        .background(MediaViewerWindowChrome())
        #endif
        .preferredColorScheme(.dark)
        .onAppear {
            current = request.start
            if let forced = request.infoOpenOverride {
                infoOpen = forced
            } else {
                #if os(macOS)
                infoOpen = storedInfoOpen
                #endif
            }
            focused = true
        }
        .onChange(of: request.infoOpenOverride) { _, next in
            if let next { infoOpen = next }
        }
        .sheet(isPresented: $editingPhoto) {
            if let m = currentMedia, case .photo(let pid) = m, let card = currentCard {
                PhotoEditorSheet(photoId: pid, card: card, facts: currentFacts) {
                    editingPhoto = false
                }
            }
        }
    }

    private func viewerIcon(_ icon: String, _ label: String, tint: Color = .white, active: Bool = false, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Image(systemName: icon)
                .font(.system(size: 15, weight: .semibold))
                .frame(width: 36, height: 36)
                .background(Circle().fill(active ? Color.white.opacity(0.22) : Color.black.opacity(0.55)))
        }
        .buttonStyle(.plain)
        .foregroundStyle(tint)
        .accessibilityLabel(label)
    }

    private func trashCurrent(media: Doc.Media, card: Card) {
        let list = activeMedia
        let idx = list.firstIndex { $0.id == media.id } ?? 0
        trashed.insert(media.id)
        model.trash([card.id])
        let remaining = activeMedia
        if remaining.isEmpty {
            close()
        } else {
            current = remaining[min(idx, remaining.count - 1)].id
            scale = 1
        }
    }

    private func side(_ icon: String, _ label: String, _ go: @escaping () -> Void) -> some View {
        Button(action: go) {
            Image(systemName: icon).font(.system(size: 17, weight: .semibold)).frame(width: 40, height: 40)
                .background(Circle().fill(.black.opacity(0.55)))
        }
        .buttonStyle(.plain).foregroundStyle(.white)
        .accessibilityLabel(label)
    }

    /// On an iPhone photos take the whole width and are swiped through, without the arrows at their sides.
    private var narrow: Bool {
        #if os(iOS)
        sizeClass == .compact
        #else
        false
        #endif
    }

    /// The entry the photo shown is in and its day, pressed to open it.
    @ViewBuilder private func entryButton(_ caption: String) -> some View {
        if let entry = request.entries[current], let card = model.card(entry.card) {
            let label: String = {
                if !card.displayTitle.isEmpty { return card.displayTitle }
                if !caption.isEmpty { return caption }
                return model.vault(card.vaultId)?.name ?? "Untitled"
            }()
            Button {
                close()
                window.openEntryAfterDismiss(card.id)
            } label: {
                HStack(spacing: 6) {
                    Text(label).fontWeight(.semibold).lineLimit(1)
                    Text(DateKey.relativeDay(entry.day, today: model.today)).foregroundStyle(.white.opacity(0.7)).lineLimit(1).fixedSize()
                    Image(systemName: "chevron.right").font(.system(size: 11, weight: .semibold))
                }
                .font(.system(size: 13))
                .padding(.horizontal, 12).padding(.vertical, 6)
                .background(Capsule().fill(.black.opacity(0.55)))
            }
            .buttonStyle(.plain)
            .foregroundStyle(.white)
            .accessibilityLabel("Open the entry: \(label)")
        }
    }

    /// The previous or next photo, round from the last to the first.
    private func step(_ by: Int) {
        let media = activeMedia
        guard let at = media.firstIndex(where: { $0.id == current }), !media.isEmpty else { return }
        current = media[(at + by + media.count) % media.count].id
        scale = 1
    }
}

#if os(macOS)
/// Switches the hosting `NSWindow` titlebar/toolbar chrome to dark `#0B0D0C` while `MediaViewer` is presented in
/// Light mode so there is no stark white Aqua titlebar strip above the dark fullscreen viewer, then restores it on dismiss.
private struct MediaViewerWindowChrome: NSViewRepresentable {
    @MainActor
    private final class WindowChromeRegistry {
        struct Saved {
            var count: Int
            let appearance: NSAppearance?
            let backgroundColor: NSColor?
            let titlebarTransparent: Bool
            let titleVisibility: NSWindow.TitleVisibility
            let toolbarVisible: Bool?
        }
        static let shared = WindowChromeRegistry()
        private var savedByWindow: [ObjectIdentifier: Saved] = [:]

        func retain(window win: NSWindow) {
            let key = ObjectIdentifier(win)
            if var existing = savedByWindow[key] {
                existing.count += 1
                savedByWindow[key] = existing
            } else {
                savedByWindow[key] = Saved(
                    count: 1,
                    appearance: win.appearance,
                    backgroundColor: win.backgroundColor,
                    titlebarTransparent: win.titlebarAppearsTransparent,
                    titleVisibility: win.titleVisibility,
                    toolbarVisible: win.toolbar?.isVisible
                )
            }
            win.appearance = NSAppearance(named: .darkAqua)
            win.backgroundColor = NSColor(srgbRed: 0x0B / 255.0, green: 0x0D / 255.0, blue: 0x0C / 255.0, alpha: 1)
            win.titlebarAppearsTransparent = true
            win.titleVisibility = .hidden
            win.toolbar?.isVisible = false
        }

        func release(window win: NSWindow) {
            let key = ObjectIdentifier(win)
            guard var existing = savedByWindow[key] else { return }
            existing.count -= 1
            if existing.count > 0 {
                savedByWindow[key] = existing
                return
            }
            savedByWindow.removeValue(forKey: key)
            win.appearance = existing.appearance
            win.backgroundColor = existing.backgroundColor
            win.titlebarAppearsTransparent = existing.titlebarTransparent
            win.titleVisibility = existing.titleVisibility
            if let wasVisible = existing.toolbarVisible {
                win.toolbar?.isVisible = wasVisible
            }
        }
    }

    final class ChromeView: NSView {
        private weak var attachedWindow: NSWindow?

        override func viewDidMoveToWindow() {
            super.viewDidMoveToWindow()
            if let next = window {
                guard attachedWindow !== next else { return }
                restore()
                attachedWindow = next
                WindowChromeRegistry.shared.retain(window: next)
            } else {
                restore()
            }
        }

        func restore() {
            guard let win = attachedWindow else { return }
            attachedWindow = nil
            WindowChromeRegistry.shared.release(window: win)
        }
    }

    func makeNSView(context: Context) -> ChromeView { ChromeView(frame: .zero) }
    func updateNSView(_ nsView: ChromeView, context: Context) {}
    static func dismantleNSView(_ nsView: ChromeView, coordinator: ()) {
        nsView.restore()
    }
}
#endif

/// Details side panel (Mac) / sheet (iOS) for the photo viewer: inline caption editor, editable date taken,
/// camera/EXIF metadata, original resolution & download, and entry/space links.
struct PhotoInfoPanel: View {
    @Environment(AppModel.self) private var model
    @Environment(WindowState.self) private var window
    let media: Doc.Media
    let card: Card
    let facts: PhotoFacts?
    let dark: Bool
    let openEntry: () -> Void
    let showInSpace: () -> Void
    let searchLabel: (String) -> Void
    let selectPerson: (String) -> Void
    let dismiss: () -> Void

    @State private var captionDraft = ""
    @State private var editingDate = false
    @State private var placing = false
    @State private var dateDraft = ""
    @State private var timeDraft = ""
    @State private var zoneDraft = ""
    @State private var scanningVision = false

    private var fg: Color { dark ? .white : Theme.text }
    private var sub: Color { dark ? .white.opacity(0.68) : Theme.muted }
    private var fieldBg: Color { dark ? .white.opacity(0.1) : Theme.sunken }
    private var border: Color { dark ? .white.opacity(0.14) : Theme.line }

    private var liveCard: Card { model.card(card.id) ?? card }
    private var liveFacts: PhotoFacts? { Doc.mediaFacts(in: liveCard, id: media.id) ?? facts }
    private var storedCaption: String { MediaEntry.photoCaption(in: liveCard, mediaId: media.id) }
    private var canEdit: Bool { model.canEdit(liveCard) }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 18) {
                #if os(macOS)
                HStack {
                    Text("Details").font(.headline).foregroundStyle(fg)
                    Spacer()
                    Button(action: dismiss) {
                        Image(systemName: "xmark").font(.system(size: 13, weight: .semibold)).foregroundStyle(sub)
                            .frame(width: 26, height: 26).contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Close details")
                }
                #endif

                // Caption
                VStack(alignment: .leading, spacing: 6) {
                    Text("Caption").font(.caption.weight(.semibold)).foregroundStyle(sub)
                    if canEdit {
                        TextField("Add a caption…", text: $captionDraft, axis: .vertical)
                            .textFieldStyle(.plain)
                            .font(.subheadline)
                            .foregroundStyle(fg)
                            .lineLimit(1...4)
                            .padding(.horizontal, 10).padding(.vertical, 8)
                            .background(RoundedRectangle(cornerRadius: 8).fill(fieldBg))
                            .overlay(RoundedRectangle(cornerRadius: 8).stroke(border))
                            .onSubmit { saveCaption() }
                        if captionDraft.trimmingCharacters(in: .whitespacesAndNewlines) != storedCaption {
                            HStack(spacing: 8) {
                                Button("Save") { saveCaption() }
                                    .prominentOnAccent().controlSize(.small)
                                Button("Cancel") { captionDraft = storedCaption }
                                    .buttonStyle(.bordered).controlSize(.small)
                            }
                        }
                    } else if !storedCaption.isEmpty {
                        Text(storedCaption).font(.subheadline).foregroundStyle(fg)
                    } else {
                        Text("No caption").font(.subheadline).foregroundStyle(sub)
                    }
                }

                // Date taken
                VStack(alignment: .leading, spacing: 6) {
                    HStack {
                        Text("Date taken").font(.caption.weight(.semibold)).foregroundStyle(sub)
                        Spacer()
                        if canEdit && !editingDate {
                            Button("Edit") { beginEditDate() }
                                .buttonStyle(.plain).font(.caption.weight(.semibold)).foregroundStyle(Theme.accent)
                        }
                    }
                    if editingDate {
                        HStack(spacing: 8) {
                            TextField("YYYY-MM-DD", text: $dateDraft)
                                .textFieldStyle(.plain).font(.subheadline.monospacedDigit()).foregroundStyle(fg)
                                .padding(.horizontal, 8).padding(.vertical, 6)
                                .background(RoundedRectangle(cornerRadius: 7).fill(fieldBg))
                                .overlay(RoundedRectangle(cornerRadius: 7).stroke(border))
                            TextField("HH:MM", text: $timeDraft)
                                .textFieldStyle(.plain).font(.subheadline.monospacedDigit()).foregroundStyle(fg)
                                .frame(width: 72)
                                .padding(.horizontal, 8).padding(.vertical, 6)
                                .background(RoundedRectangle(cornerRadius: 7).fill(fieldBg))
                                .overlay(RoundedRectangle(cornerRadius: 7).stroke(border))
                        }
                        HStack(spacing: 8) {
                            let parsed = PhotoInfo.formatTakenFields(date: dateDraft, time: timeDraft, zone: zoneDraft)
                            Button("Save") {
                                if let iso = parsed {
                                    model.saveMediaTaken(cardId: liveCard.id, mediaId: media.id, taken: iso)
                                    editingDate = false
                                }
                            }
                            .prominentOnAccent()
                            .controlSize(.small)
                            .disabled(parsed == nil)
                            if liveFacts?.taken != nil {
                                Button("Clear") {
                                    model.saveMediaTaken(cardId: liveCard.id, mediaId: media.id, taken: nil)
                                    editingDate = false
                                }
                                .buttonStyle(.bordered).controlSize(.small)
                            }
                            Button("Cancel") { editingDate = false }
                                .buttonStyle(.bordered).controlSize(.small)
                        }
                    } else if let taken = liveFacts?.taken, let lbl = PhotoInfo.takenLabel(taken) {
                        Text(lbl.day).font(.subheadline.weight(.medium)).foregroundStyle(fg)
                        Text([lbl.time, lbl.zone].compactMap { $0 }.joined(separator: " · "))
                            .font(.caption).foregroundStyle(sub)
                    } else {
                        let d = Date(ms: liveCard.createdAt)
                        Text(d.formatted(date: .complete, time: .shortened)).font(.subheadline).foregroundStyle(fg)
                        Text("From entry creation date").font(.caption).foregroundStyle(sub)
                    }
                }

                // File & Resolution
                VStack(alignment: .leading, spacing: 6) {
                    Text(isVideo ? "Video" : "Photo").font(.caption.weight(.semibold)).foregroundStyle(sub)
                    if let orig = liveFacts?.original {
                        infoRow(icon: "doc", title: orig.name, detail: originalSummary(orig))
                    } else if case .video(let f) = media {
                        let dims = (f.width != nil && f.height != nil) ? "\(Int(f.width!)) × \(Int(f.height!))" : nil
                        let dur = f.duration.map { Doc.clipLength($0) }
                        let sz = f.size.map { PhotoInfo.fileSize($0) }
                        infoRow(icon: "film", title: f.name, detail: [dims, dur, sz].compactMap { $0 }.joined(separator: " · "))
                    } else if let w = liveFacts?.width, let h = liveFacts?.height {
                        let mp = PhotoInfo.megapixels(width: w, height: h)
                        infoRow(icon: "photo", title: "\(w) × \(h)", detail: mp)
                    }
                    if let motion = liveFacts?.livePhotoMotion {
                        let dur = motion.duration.map { String(format: "%.1fs", $0) }
                        infoRow(icon: "livephoto", title: "Live Photo", detail: [dur, PhotoInfo.fileSize(motion.size)].compactMap { $0 }.joined(separator: " · "))
                    }
                }

                // Camera & EXIF
                if let camera = liveFacts?.camera {
                    VStack(alignment: .leading, spacing: 6) {
                        Text("Camera").font(.caption.weight(.semibold)).foregroundStyle(sub)
                        if let name = PhotoInfo.cameraName(camera) {
                            let exp = PhotoInfo.exposureLine(camera)
                            infoRow(icon: "camera", title: name, detail: [camera.lens, exp.isEmpty ? nil : exp].compactMap { $0 }.joined(separator: "\n"))
                        } else {
                            let exp = PhotoInfo.exposureLine(camera)
                            if !exp.isEmpty { infoRow(icon: "camera", title: exp, detail: camera.lens ?? "") }
                        }
                    }
                }

                // Where it was taken: this account's own record, or what its uploader shares.
                let known = model.photoPlaces[media.id]
                let place = model.place(ofPhoto: media.id, facts: liveFacts)
                let canPlace = canEdit && known?.mine ?? true
                if place != nil || canPlace {
                    VStack(alignment: .leading, spacing: 8) {
                        HStack {
                            Text("Location").font(.caption.weight(.semibold)).foregroundStyle(sub)
                            Spacer()
                            if canPlace {
                                Button(place == nil ? "Add" : "Edit") { placing = true }
                                    .buttonStyle(.plain).font(.caption.weight(.semibold)).foregroundStyle(Theme.accent)
                            }
                        }
                        if let place {
                            let town = PlaceNames.shared.name(place)
                            let who = known.map { $0.mine ? "Only visible to you unless shared in space settings" : "Shared by uploader" }
                            infoRow(icon: "mappin.and.ellipse", title: town ?? place.coordsLabel, detail: [town == nil ? nil : place.coordsLabel, who].compactMap { $0 }.joined(separator: "\n"))
                            HStack {
                                Button { model.showOnMap(place, cardId: liveCard.id, photoId: media.id) } label: { Text("Show on map").frame(maxWidth: .infinity) }
                                if let url = place.googleMapsURL {
                                    Link(destination: url) { Text("Google Maps").frame(maxWidth: .infinity) }.help("Open in Google Maps").accessibilityLabel("Open in Google Maps")
                                }
                            }
                            .font(.footnote.weight(.medium))
                            .buttonStyle(.bordered)
                            .controlSize(.small)
                        } else {
                            infoRow(icon: "mappin.and.ellipse", title: "No location", detail: "")
                        }
                    }
                    .sheet(isPresented: $placing) {
                        PlacePicker(isVideo ? "shot" : "taken", initial: place) { model.savePlace(ofPhoto: media.id, in: liveCard, $0) }
                    }
                }

                // Recognized contents & OCR (photo_vision)
                let photoVault = model.vault(liveCard.vaultId)
                let ocrBlocked = photoVault?.allowsPhotoOcr != true
                let recognized = ocrBlocked ? nil : model.photoVision[media.id]
                let scanTargetId: String = {
                    switch media {
                    case .photo(let pid): return Doc.displayPhotoId(pid, facts: liveFacts)
                    case .video(let f): return f.poster ?? ""
                    }
                }()
                let canScan = canEdit && !ocrBlocked && !scanTargetId.isEmpty
                VStack(alignment: .leading, spacing: 8) {
                    HStack {
                        Text(isVideo ? "In this video" : "In this photo").font(.caption.weight(.semibold)).foregroundStyle(sub)
                        Spacer()
                        if canScan {
                            Button(scanningVision ? "Scanning…" : (recognized != nil ? "Rescan" : "Scan")) {
                                guard !scanningVision else { return }
                                scanningVision = true
                                let force = recognized != nil
                                let mediaId = media.id
                                let vaultId = liveCard.vaultId
                                let target = scanTargetId
                                Task {
                                    defer { scanningVision = false }
                                    guard let raw = await Attachments.shared.data(target, model: model) else {
                                        model.say("Photo is not loaded on this device yet.")
                                        return
                                    }
                                    if let err = await model.scanPhotoVision(photoId: mediaId, vaultId: vaultId, data: raw, force: force) {
                                        model.say(err)
                                    }
                                }
                            }
                            .buttonStyle(.plain)
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(Theme.accent)
                            .disabled(scanningVision)
                        }
                    }
                    if ocrBlocked {
                        Text(photoVault?.isEncrypted == true ? "Photos in encrypted spaces aren’t scanned." : "Photo search & OCR is turned off for this space.")
                            .font(.caption).foregroundStyle(sub)
                    } else if let rec = recognized {
                        if !rec.summary.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                            Text(rec.summary).font(.subheadline).foregroundStyle(fg)
                        }
                        if !rec.labels.isEmpty {
                            FlowLayout(spacing: 6) {
                                ForEach(rec.labels, id: \.self) { label in
                                    Button { searchLabel(label) } label: {
                                        Text(label)
                                            .font(.caption)
                                            .padding(.horizontal, 8).padding(.vertical, 4)
                                            .background(Capsule().fill(fieldBg))
                                            .overlay(Capsule().stroke(border))
                                            .foregroundStyle(fg)
                                    }
                                    .buttonStyle(.plain)
                                }
                            }
                        }
                        let ocr = rec.ocr.trimmingCharacters(in: .whitespacesAndNewlines)
                        if !ocr.isEmpty {
                            VStack(alignment: .leading, spacing: 4) {
                                HStack {
                                    Text("Text in photo").font(.caption.weight(.semibold)).foregroundStyle(sub)
                                    Spacer()
                                    Button("Copy") {
                                        Clipboard.copy(ocr)
                                        model.say("Text copied")
                                    }
                                    .buttonStyle(.plain).font(.caption.weight(.semibold)).foregroundStyle(Theme.accent)
                                }
                                Text(ocr)
                                    .font(.caption)
                                    .foregroundStyle(fg)
                                    .textSelection(.enabled)
                                    .padding(8)
                                    .frame(maxWidth: .infinity, alignment: .leading)
                                    .background(RoundedRectangle(cornerRadius: 8).fill(fieldBg))
                            }
                            .padding(.top, 4)
                        }
                    } else {
                        Text("Not scanned for search yet.").font(.caption).foregroundStyle(sub)
                    }
                }

                let detectedPeople = model.people.peopleInPhoto(photoId: media.id, allowedVaults: model.readableVaultIds)
                if !detectedPeople.isEmpty {
                    VStack(alignment: .leading, spacing: 8) {
                        Text("People").font(.caption.weight(.semibold)).foregroundStyle(sub)
                        FlowLayout(spacing: 6) {
                            ForEach(detectedPeople, id: \.face.id) { entry in
                                HStack(spacing: 6) {
                                    Button {
                                        selectPerson(entry.person.id)
                                    } label: {
                                        HStack(spacing: 6) {
                                            FaceAvatarView(dataURL: entry.face.avatar, size: 22)
                                            Text(entry.person.name.isEmpty ? "Unnamed person" : entry.person.name)
                                                .font(.caption.weight(.medium))
                                                .foregroundStyle(fg)
                                        }
                                    }
                                    .buttonStyle(.plain)
                                    Button {
                                        model.people.detachFace(faceId: entry.face.id)
                                    } label: {
                                        Image(systemName: "xmark")
                                            .font(.system(size: 9, weight: .bold))
                                            .foregroundStyle(sub)
                                    }
                                    .buttonStyle(.plain)
                                    .help("Not this person")
                                    .accessibilityLabel("Not this person")
                                }
                                .padding(.leading, 4)
                                .padding(.trailing, 8)
                                .padding(.vertical, 3)
                                .background(Capsule().fill(fieldBg))
                                .overlay(Capsule().stroke(border))
                            }
                        }
                    }
                }

                // Entry & Space
                VStack(alignment: .leading, spacing: 8) {
                    Text("Where").font(.caption.weight(.semibold)).foregroundStyle(sub)
                    if let spaceName = model.vault(liveCard.vaultId)?.name {
                        Text(spaceName).font(.subheadline.weight(.medium)).foregroundStyle(fg)
                    }
                    HStack(spacing: 8) {
                        Button("Open entry", action: openEntry).buttonStyle(.bordered).controlSize(.small)
                        Button("Show in journal", action: showInSpace).buttonStyle(.bordered).controlSize(.small)
                    }
                }

                // Download original / file
                Button {
                    Task {
                        let fallback: String = {
                            if case .video(let f) = media { return f.name }
                            return "Photo-\(media.id.prefix(8)).jpg"
                        }()
                        await saveMediaAttachment(id: media.id, facts: liveFacts, fallbackName: fallback, model: model, window: window)
                    }
                } label: {
                    Label(liveFacts?.original != nil ? "Download original" : (isVideo ? "Download video" : "Download photo"), systemImage: "arrow.down.to.line")
                        .frame(maxWidth: .infinity)
                }
                .prominentOnAccent()
                .controlSize(.regular)
            }
            .padding(16)
            .padding(.bottom, 20)
        }
        .contentMargins(.bottom, 24, for: .scrollContent)
        #if !os(macOS)
        .safeAreaInset(edge: .bottom, spacing: 0) {
            // Keep scrolled content clear of the iPhone sheet's bottom rounded corners so chips never clip diagonally.
            (dark ? Color(white: 0.11) : Theme.bg).frame(height: 18)
        }
        #endif
        .background(dark ? Color(white: 0.11) : Theme.bg)
        .transformEnvironment(\.colorScheme) { if dark { $0 = .dark } }
        .onAppear { syncDrafts() }
        .onChange(of: media.id) { _, _ in editingDate = false; syncDrafts() }
        .onChange(of: storedCaption) { _, next in captionDraft = next }
    }

    private var isVideo: Bool {
        if case .video = media { return true }
        return false
    }

    private func syncDrafts() {
        captionDraft = storedCaption
    }

    private func saveCaption() {
        model.saveMediaCaption(cardId: liveCard.id, mediaId: media.id, caption: captionDraft)
    }

    private func beginEditDate() {
        let fields = PhotoInfo.parseTakenFields(liveFacts?.taken, fallbackMs: liveCard.createdAt)
        dateDraft = fields.date
        timeDraft = fields.time
        zoneDraft = fields.zone
        editingDate = true
    }

    private func originalSummary(_ orig: PhotoOriginal) -> String {
        var parts: [String] = []
        if let w = orig.width, let h = orig.height {
            let mp = PhotoInfo.megapixels(width: w, height: h)
            parts.append(mp.isEmpty ? "\(w) × \(h)" : "\(w) × \(h) (\(mp))")
        }
        parts.append(PhotoInfo.fileSize(orig.size))
        let ext = FileChip.extensionLabel(orig.name)
        if ext != "File" { parts.append(ext) }
        return parts.joined(separator: " · ")
    }

    private func infoRow(icon: String, title: String, detail: String) -> some View {
        HStack(alignment: .top, spacing: 10) {
            Image(systemName: icon).font(.system(size: 14)).foregroundStyle(sub).frame(width: 18).padding(.top, 2)
            VStack(alignment: .leading, spacing: 2) {
                Text(title).font(.subheadline).foregroundStyle(fg)
                if !detail.isEmpty {
                    Text(detail).font(.caption).foregroundStyle(sub)
                }
            }
        }
    }
}

struct MediaPage: View {
    @Environment(AppModel.self) private var model
    let media: Doc.Media
    var facts: PhotoFacts? = nil
    let vaultId: String
    var proxy = false
    @Binding var scale: CGFloat
    var liveReplayToken: Int = 0
    @Binding var livePlaying: Bool
    @State private var image: PlatformImage?
    @State private var missing = false
    @State private var zoom = PhotoZoom()
    @State private var loadedOriginal = false
    @State private var player: AVPlayer?
    @State private var motionPlayer: AVPlayer?
    @State private var motionEndObserver: NSObjectProtocol?
    @State private var motionTask: Task<Void, Never>?

    var body: some View {
        Group {
            switch media {
            case .photo(let pid):
                if facts?.look == .sticker {
                    StickerMediaView(photoId: pid, facts: facts)
                        .scaleEffect(scale)
                } else if livePlaying, let motionPlayer, scale <= 1 {
                    VideoPlayer(player: motionPlayer)
                        .onTapGesture { stopMotion() }
                } else if let image {
                    Image(platform: image).resizable().scaledToFit()
                        .onGeometryChange(for: CGSize.self) { $0.size } action: { zoom.photo = $0 }
                        .scaleEffect(scale)
                        .offset(zoom.offset)
                        .gesture(
                            MagnifyGesture()
                                .onChanged { scale = zoom.pinch($0.magnification, at: $0.startLocation) }
                                .onEnded { _ in withAnimation { scale = zoom.settle() } }
                        )
                        .simultaneousGesture(
                            DragGesture(minimumDistance: 4)
                                .onChanged { if scale > 1 { zoom.drag($0.translation) } }
                                .onEnded { _ in _ = zoom.settle() }
                        )
                        .onTapGesture(count: 2) { at in withAnimation { scale = zoom.toggle(at: at) } }
                        .accessibilityLabel("Photo")
                } else if missing {
                    Text("This photo can’t be loaded now.").foregroundStyle(.white.opacity(0.8)).font(.callout)
                } else {
                    ProgressView().tint(.white)
                }
            case .video:
                if let player { VideoPlayer(player: player) } else { ProgressView().tint(.white) }
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .onGeometryChange(for: CGSize.self) { $0.size } action: { zoom.room = $0 }
        .task(id: "\(media.id):\(facts?.edited ?? "")") {
            loadedOriginal = false
            missing = false
            stopMotion()
            switch media {
            case .photo(let id):
                if FeedPhotos.isWeb(id) {
                    let loaded = await FeedPhotos.image(id, pixels: PttCommentThumbLoader.viewerPixels, proxy: proxy, model: model)
                    guard !Task.isCancelled else { return }
                    image = loaded.map(PlatformImage.init(whole:))
                    missing = image == nil
                    return
                }
                let displayId = Doc.displayPhotoId(id, facts: facts)
                let data = await Attachments.shared.data(displayId, model: model)
                guard !Task.isCancelled else { return }
                image = data.flatMap { PlatformImage(data: $0) }
                missing = image == nil
                if let motion = facts?.livePhotoMotion, facts?.edited == nil, scale <= 1 {
                    startMotion(motion)
                }
            case .video(let file):
                if let url = await Attachments.shared.fileURL(file.id, name: file.name, model: model), !Task.isCancelled {
                    player = AVPlayer(url: url)
                    // As the web's viewer, a video plays as it's opened.
                    player?.play()
                }
            }
        }
        .onChange(of: liveReplayToken) { _, _ in
            guard case .photo = media, let motion = facts?.livePhotoMotion else { return }
            if livePlaying { stopMotion() }
            else { startMotion(motion) }
        }
        // Zoom-to-original: zooming into an unedited photo swaps in the full-resolution original when available.
        .onChange(of: scale) { _, s in
            zoom.scaled(to: s)
            if s > 1 { stopMotion() }
            guard s > 1.2, !loadedOriginal, case .photo = media, facts?.edited == nil, let origId = facts?.original?.id else { return }
            loadedOriginal = true
            Task {
                if let data = await Attachments.shared.data(origId, model: model), let full = PlatformImage(data: data) {
                    image = full
                }
            }
        }
        .onDisappear {
            player?.pause()
            stopMotion()
        }
    }

    private func startMotion(_ motion: PhotoMotion) {
        stopMotion()
        motionTask = Task {
            guard let url = await Attachments.shared.fileURL(motion.id, name: "live.mp4", model: model),
                  !Task.isCancelled else { return }
            motionTask = nil
            let p = AVPlayer(url: url)
            let playerId = ObjectIdentifier(p)
            motionPlayer = p
            livePlaying = true
            motionEndObserver = NotificationCenter.default.addObserver(
                forName: .AVPlayerItemDidPlayToEndTime,
                object: p.currentItem,
                queue: .main
            ) { _ in
                MainActor.assumeIsolated {
                    if let current = motionPlayer, ObjectIdentifier(current) == playerId {
                        stopMotion()
                    }
                }
            }
            p.play()
        }
    }

    private func stopMotion() {
        motionTask?.cancel()
        motionTask = nil
        if let obs = motionEndObserver {
            NotificationCenter.default.removeObserver(obs)
            motionEndObserver = nil
        }
        motionPlayer?.pause()
        motionPlayer = nil
        livePlaying = false
    }
}

/// One staged photo or video waiting in the Telegram/WhatsApp-style Send Media sheet before upload.
struct StagedMediaDraft: Identifiable {
    let id = UUID()
    let data: Data
    let name: String
    let mime: String
    let isVideo: Bool
    var preview: PlatformImage?
    var caption: String = ""
    /// Companion Apple Live Photo clip paired when still + `.MOV`/`.MP4` are picked or dropped together.
    var motionVideo: (data: Data, mime: String)? = nil

    static func make(data: Data, name: String, mime: String, isVideo: Bool, caption: String = "", motionVideo: (data: Data, mime: String)? = nil) -> StagedMediaDraft {
        let preview: PlatformImage? = isVideo ? nil : PlatformImage(data: data)
        return StagedMediaDraft(data: data, name: name, mime: mime, isVideo: isVideo, preview: preview, caption: caption, motionVideo: motionVideo)
    }
}

/// Ephemeral / delivery options chosen in `MediaSendSheet`.
struct MediaSendOptions: Equatable {
    var viewOnce = false
    var silent = false
    var disappearSeconds = 0
}

/// Telegram/WhatsApp-style Send Media sheet: previews picked/pasted/dropped photos and videos, supports individual
/// per-photo captions (with item 0 seeded from the box's short caption), filmstrip navigation, add/remove controls,
/// and sends as pure media entries sharing a batch ID when multiple.
struct MediaSendSheet: View {
    @Binding var items: [StagedMediaDraft]
    let sending: Bool
    let progress: (done: Int, total: Int)?
    var initialOptions: MediaSendOptions = MediaSendOptions()
    let onSend: ([StagedMediaDraft], MediaSendOptions) -> Void
    let onCancel: () -> Void

    @State private var active = 0
    @State private var addingMore = false
    @State private var extraPicking: [PhotosPickerItem] = []
    @State private var options = MediaSendOptions()
    @State private var didInitOptions = false
    @FocusState private var captionFocused: Bool

    private var currentIndex: Int { min(active, max(0, items.count - 1)) }

    private var titleText: String {
        let videos = items.filter(\.isVideo).count
        let photos = items.count - videos
        func plural(_ n: Int, _ one: String) -> String { n == 1 ? "1 \(one)" : "\(n) \(one)s" }
        if items.count == 1 { return videos == 1 ? "Send video" : "Send photo" }
        if photos > 0 && videos > 0 { return "Send \(plural(photos, "photo")) and \(plural(videos, "video"))" }
        return videos > 0 ? "Send \(plural(videos, "video"))" : "Send \(plural(photos, "photo"))"
    }

    var body: some View {
        let idx = currentIndex
        let captionedCount = items.filter { !$0.caption.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }.count
        VStack(spacing: 0) {
            // Header
            HStack {
                VStack(alignment: .leading, spacing: 2) {
                    Text(titleText).font(.headline)
                    if items.count > 1 && captionedCount > 0 {
                        Text(captionedCount == 1 ? "1 caption" : "\(captionedCount) captions")
                            .font(.caption).foregroundStyle(Theme.muted)
                    }
                }
                Spacer()
                Button("Cancel", action: onCancel)
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                    .disabled(sending)
            }
            .padding(.horizontal, 16).padding(.vertical, 12)
            Divider()

            if items.indices.contains(idx) {
                let current = items[idx]
                // Stage
                ZStack {
                    Color.black.opacity(0.08)
                    if current.isVideo {
                        VStack(spacing: 8) {
                            Image(systemName: "film").font(.system(size: 40)).foregroundStyle(Theme.muted)
                            Text(current.name).font(.subheadline.weight(.medium)).lineLimit(1)
                            Text(PhotoInfo.fileSize(Int64(current.data.count))).font(.caption).foregroundStyle(Theme.muted)
                        }
                        .padding(20)
                    } else if let img = current.preview {
                        Image(platform: img).resizable().scaledToFit().padding(8)
                    } else {
                        VStack(spacing: 6) {
                            Image(systemName: "photo").font(.system(size: 36)).foregroundStyle(Theme.muted)
                            Text(current.name).font(.caption).foregroundStyle(Theme.muted)
                        }
                    }
                    if items.count > 1 {
                        HStack {
                            Button { active = (idx - 1 + items.count) % items.count } label: {
                                Image(systemName: "chevron.left").font(.system(size: 14, weight: .semibold))
                                    .frame(width: 32, height: 32).background(Circle().fill(.black.opacity(0.55))).foregroundStyle(.white)
                            }
                            .buttonStyle(.plain)
                            Spacer()
                            Button { active = (idx + 1) % items.count } label: {
                                Image(systemName: "chevron.right").font(.system(size: 14, weight: .semibold))
                                    .frame(width: 32, height: 32).background(Circle().fill(.black.opacity(0.55))).foregroundStyle(.white)
                            }
                            .buttonStyle(.plain)
                        }
                        .padding(.horizontal, 10)
                    }
                }
                .frame(maxWidth: .infinity)
                #if os(macOS)
                .frame(minHeight: 220, maxHeight: 340)
                #else
                // Allow the stage to shrink when the iOS software keyboard opens for caption input.
                .frame(minHeight: 60, maxHeight: 340)
                .layoutPriority(-1)
                #endif
                .clipped()
                .simultaneousGesture(DragGesture(minimumDistance: 30).onEnded { v in
                    guard items.count > 1, !sending, abs(v.translation.width) > abs(v.translation.height), abs(v.translation.width) > 50 else { return }
                    active = (idx + (v.translation.width < 0 ? 1 : -1) + items.count) % items.count
                })

                // Filmstrip + Add more
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 8) {
                        ForEach(Array(items.enumerated()), id: \.element.id) { i, item in
                            let selected = i == idx
                            let hasCap = !item.caption.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                            ZStack(alignment: .topTrailing) {
                                Button {
                                    if let currentIdx = items.firstIndex(where: { $0.id == item.id }) {
                                        active = currentIdx
                                    }
                                } label: {
                                    ZStack {
                                        Theme.sunken
                                        if let img = item.preview {
                                            Image(platform: img).resizable().scaledToFill()
                                        } else {
                                            Image(systemName: item.isVideo ? "film" : "photo").foregroundStyle(Theme.muted)
                                        }
                                    }
                                    .frame(width: 54, height: 54)
                                    .clipShape(RoundedRectangle(cornerRadius: 8))
                                    .overlay(RoundedRectangle(cornerRadius: 8).stroke(selected ? Theme.accent : Theme.line, lineWidth: selected ? 2.5 : 1))
                                    .overlay(alignment: .bottomLeading) {
                                        if hasCap {
                                            Circle().fill(Theme.accent).frame(width: 7, height: 7).padding(4)
                                        }
                                    }
                                }
                                .buttonStyle(.plain)
                                if !sending {
                                    Button {
                                        let removeId = item.id
                                        if let removeIdx = items.firstIndex(where: { $0.id == removeId }) {
                                            items.remove(at: removeIdx)
                                            if items.isEmpty { onCancel() }
                                            else { active = min(active, items.count - 1) }
                                        }
                                    } label: {
                                        Image(systemName: "xmark.circle.fill")
                                            .font(.system(size: 15))
                                            .foregroundStyle(.white, .black.opacity(0.65))
                                    }
                                    .buttonStyle(.plain)
                                    .offset(x: 4, y: -4)
                                }
                            }
                        }
                        if !sending {
                            Button { addingMore = true } label: {
                                VStack(spacing: 2) {
                                    Image(systemName: "plus").font(.body.weight(.semibold))
                                }
                                .frame(width: 54, height: 54)
                                .background(RoundedRectangle(cornerRadius: 8).fill(Theme.sunken))
                                .overlay(RoundedRectangle(cornerRadius: 8).stroke(Theme.line, style: StrokeStyle(lineWidth: 1, dash: [4])))
                                .foregroundStyle(Theme.muted)
                            }
                            .buttonStyle(.plain)
                            .help("Add more photos or videos")
                        }
                    }
                    .padding(.horizontal, 16).padding(.vertical, 10)
                }

                Divider()

                // Ephemeral & delivery toggles (View once, Silent, Disappearing timer)
                HStack(spacing: 8) {
                    Button {
                        options.viewOnce.toggle()
                    } label: {
                        HStack(spacing: 4) {
                            Image(systemName: "1.circle.fill")
                            Text("View once")
                        }
                        .font(.caption.weight(.medium))
                        .foregroundStyle(options.viewOnce ? Theme.accent : Theme.muted)
                        .padding(.horizontal, 10)
                        .padding(.vertical, 5)
                        .background(Capsule().fill(options.viewOnce ? Theme.accentSoft : Theme.sunken))
                    }
                    .buttonStyle(.plain)
                    .disabled(sending)

                    Button {
                        options.silent.toggle()
                    } label: {
                        HStack(spacing: 4) {
                            Image(systemName: options.silent ? "bell.slash.fill" : "bell")
                            Text("Silent")
                        }
                        .font(.caption.weight(.medium))
                        .foregroundStyle(options.silent ? Theme.accent : Theme.muted)
                        .padding(.horizontal, 10)
                        .padding(.vertical, 5)
                        .background(Capsule().fill(options.silent ? Theme.accentSoft : Theme.sunken))
                    }
                    .buttonStyle(.plain)
                    .disabled(sending)

                    Menu {
                        ForEach(Vault.ChatSettings.disappearOptions, id: \.seconds) { opt in
                            Button {
                                options.disappearSeconds = opt.seconds
                            } label: {
                                Label(opt.label, systemImage: options.disappearSeconds == opt.seconds ? "checkmark" : "hourglass")
                            }
                        }
                    } label: {
                        HStack(spacing: 4) {
                            Image(systemName: "hourglass")
                            Text(options.disappearSeconds > 0 ? Vault.ChatSettings.formatDuration(options.disappearSeconds) : "Timer")
                        }
                        .font(.caption.weight(.medium))
                        .foregroundStyle(options.disappearSeconds > 0 ? Theme.accent : Theme.muted)
                        .padding(.horizontal, 10)
                        .padding(.vertical, 5)
                        .background(Capsule().fill(options.disappearSeconds > 0 ? Theme.accentSoft : Theme.sunken))
                    }
                    .menuStyle(.borderlessButton)
                    .fixedSize()
                    .disabled(sending)

                    Spacer(minLength: 0)
                }
                .padding(.horizontal, 14)
                .padding(.top, 10)

                // Caption + Send bar
                HStack(alignment: .bottom, spacing: 8) {
                    let placeholder = items.count == 1 ? "Add a caption…" : "Caption for \(current.isVideo ? "video" : "photo") \(idx + 1) of \(items.count)…"
                    TextField(placeholder, text: Binding(
                        get: { items.indices.contains(idx) ? items[idx].caption : "" },
                        set: { if items.indices.contains(idx) { items[idx].caption = $0 } }
                    ), axis: .vertical)
                        .textFieldStyle(.plain)
                        .lineLimit(1...4)
                        .focused($captionFocused)
                        .disabled(sending)
                        .padding(.horizontal, 12).padding(.vertical, 8)
                        .background(RoundedRectangle(cornerRadius: 12).fill(Theme.sunken))
                        #if os(macOS)
                        .onKeyPress(.return, phases: .down) { press in
                            if MacInputMethod.isComposing { return .ignored }
                            if press.modifiers.contains(.shift) || press.modifiers.contains(.option) {
                                if items.indices.contains(idx) { items[idx].caption += "\n" }
                                return .handled
                            }
                            if !sending && !items.isEmpty { onSend(items, options) }
                            return .handled
                        }
                        #endif

                    Button {
                        if !sending && !items.isEmpty { onSend(items, options) }
                    } label: {
                        if let p = progress {
                            Text("\(p.done)/\(p.total)").font(.subheadline.weight(.semibold).monospacedDigit())
                                .padding(.horizontal, 14).padding(.vertical, 8)
                        } else {
                            Text(sending ? "Sending…" : "Send").font(.subheadline.weight(.semibold))
                                .padding(.horizontal, 16).padding(.vertical, 8)
                        }
                    }
                    .prominentOnAccent()
                    .disabled(sending || items.isEmpty)
                }
                .padding(14)
            }
        }
        #if os(macOS)
        .frame(minWidth: 460, idealWidth: 520)
        #endif
        .background(Theme.bg)
        .photosPicker(isPresented: $addingMore, selection: $extraPicking, matching: .any(of: [.images, .videos]))
        .onChange(of: extraPicking) { _, picked in
            guard !picked.isEmpty else { return }
            extraPicking = []
            Task {
                for item in picked {
                    guard let data = try? await item.loadTransferable(type: Data.self) else { continue }
                    let isVideo = item.supportedContentTypes.contains { $0.conforms(to: .movie) }
                    let type = item.supportedContentTypes.first { $0.conforms(to: isVideo ? .movie : .image) }
                    let ext = type?.preferredFilenameExtension ?? (isVideo ? "mov" : "jpg")
                    let mime = type?.preferredMIMEType ?? (isVideo ? "video/quicktime" : "image/jpeg")
                    let draft = StagedMediaDraft.make(data: data, name: isVideo ? "Video.\(ext)" : "Photo.\(ext)", mime: mime, isVideo: isVideo)
                    items.append(draft)
                }
            }
        }
        .onAppear {
            if !didInitOptions {
                options = initialOptions
                didInitOptions = true
            }
            #if os(macOS)
            captionFocused = true
            #endif
        }
    }
}

/// Sends photos and files no entry holds to the Trash, brings back those held again, and deletes for good those
/// 30 days in it, as the web app's `AttachmentKeeper`: after a sync that left nothing waiting, every ten minutes.
@MainActor
@Observable
final class AttachmentKeeper {
    static let shared = AttachmentKeeper()
    private(set) var trash: [StoredAttachment] = []
    @ObservationIgnored private var last = Date.distantPast
    @ObservationIgnored private var running = false
    @ObservationIgnored private var generation: UInt64 = 0

    /// Resets per-account trashed attachment state on sign-out or account switch so Account A's trash never leaks to Account B.
    func reset() {
        generation &+= 1
        trash = []
        last = .distantPast
    }

    func sweep(model: AppModel, now: Bool = false) async {
        guard !running, now || Date().timeIntervalSince(last) > 600, let sync = model.sync, sync.state == .idle, sync.pending == 0, sync.lastSyncedAt != nil else { return }
        let expectedAccount = model.accountId
        guard !expectedAccount.isEmpty else { return }
        let repoRef = model.repo
        let apiRef = model.api
        let gen = generation
        running = true
        defer { running = false }
        last = Date()
        // Don't trash attachments before pending scheduled cards have loaded, and exclude any space with pending scheduled messages.
        if !model.entryReminders.loaded { return }
        guard let stored = try? await apiRef.attachments() else { return }
        guard gen == generation, model.accountId == expectedAccount, model.repo === repoRef else { return }
        let holders = (try? await repoRef.meta("attachmentHolders", as: [String: AttachmentSweep.Holder].self)) ?? [:]
        guard gen == generation, model.accountId == expectedAccount, model.repo === repoRef else { return }
        // A vault this device can't read all of says nothing about which of its photos are held: locked here, or
        // with cards it can't open, or holding pending scheduled entries.
        let unread = model.lockedVaults
            .union(model.cards.filter(\.sealed).map(\.vaultId))
            .union(model.vaults.filter { $0.isEncrypted && repoRef.keyring.key($0.id) == nil }.map(\.id))
            .union(model.entryReminders.pendingScheduledVaultIds())
        let plan = AttachmentSweep.plan(
            stored: stored, cards: model.cards.filter { !unread.contains($0.vaultId) },
            judges: { id in model.vault(id).map { $0.role != .viewer && !unread.contains(id) } ?? false }, mayDelete: unread.isEmpty,
            holders: holders, now: Repository.milliseconds())
        try? await repoRef.setMeta("attachmentHolders", plan.holders)
        guard gen == generation, model.accountId == expectedAccount, model.repo === repoRef else { return }
        if !plan.trash.isEmpty || !plan.keep.isEmpty { try? await apiRef.markAttachments(trash: plan.trash, keep: plan.keep) }
        for id in plan.remove {
            guard gen == generation, model.accountId == expectedAccount, model.repo === repoRef else { return }
            _ = try? await apiRef.deleteAttachment(id)
        }
        guard gen == generation, model.accountId == expectedAccount, model.repo === repoRef else { return }
        let changed = !plan.trash.isEmpty || !plan.keep.isEmpty || !plan.remove.isEmpty
        let latest = changed ? ((try? await apiRef.attachments()) ?? stored) : stored
        guard gen == generation, model.accountId == expectedAccount, model.repo === repoRef else { return }
        trash = latest.filter { $0.trashed_at != nil }.sorted { ($0.trashed_at ?? 0) > ($1.trashed_at ?? 0) }
    }

    /// Puts a photo or file back: at the end of the entry it was in, or in a new note in its vault.
    func putBack(_ a: StoredAttachment, model: AppModel) {
        let apiRef = model.api
        let stillId = Doc.posterId(a.id)
        let still = a.mime.hasPrefix("video/") && trash.contains { $0.id == stillId } ? stillId : nil
        let node = a.isFile
            ? Doc.fileNode(id: a.id, name: a.name ?? "Untitled", mime: a.mime, size: a.size, poster: still, width: a.width, height: a.height, duration: a.duration)
            : Doc.photoNode(a.id, width: a.width, height: a.height)
        let from = a.trashed_from.flatMap { model.card($0) }
        model.perform { repo in
            if let from, from.isEntry, !from.deleted, await model.canEdit(from) {
                try await repo.update(from.id) { c in c.content["content"] = .array((c.content["content"]?.arrayValue ?? []) + [node]) }
                await MainActor.run { model.say("Put back in “\(from.displayTitle)”", undoable: true) }
            } else {
                try await repo.createNote(content: ["type": "doc", "content": [node]], vaultId: a.vault_id)
                await MainActor.run { model.say("Put back, in a new note", undoable: true) }
            }
            try? await apiRef.markAttachments(trash: [], keep: [a.id] + (still.map { [$0] } ?? []))
        }
        trash.removeAll { $0.id == a.id || $0.id == still }
    }

    func deleteForGood(_ a: StoredAttachment, model: AppModel) {
        let expectedAccount = model.accountId
        let apiRef = model.api
        let gen = generation
        Task {
            switch try? await apiRef.deleteAttachment(a.id) {
            case .ok?, .gone?:
                guard gen == generation, model.accountId == expectedAccount else { return }
                let still = Doc.posterId(a.id)
                if trash.contains(where: { $0.id == still }) { _ = try? await apiRef.deleteAttachment(still) }
                guard gen == generation, model.accountId == expectedAccount else { return }
                trash.removeAll { $0.id == a.id || $0.id == still }
                model.say("Deleted for good")
            case .needsDrive?:
                if model.accountId == expectedAccount { model.say("Connect Google Drive to delete it from there too.") }
            case .inUse?:
                if model.accountId == expectedAccount { model.say("An entry holds it again, so it stays.") }
            default:
                if model.accountId == expectedAccount { model.say("It couldn't be deleted now. Try again.") }
            }
        }
    }
}

/// Photos, videos and files taken out of every entry, at the top of the Trash, as the web's: each with the entry it
/// was in and the days left before it's deleted, to Google Drive's trash, to put back or delete for good. A video's
/// still goes where the video goes, so it isn't listed on its own. `vaultId` narrows it to one vault.
struct TrashedAttachments: View {
    @Environment(AppModel.self) private var model
    var vaultId: String? = nil
    @State private var confirming: StoredAttachment?

    var body: some View {
        let all = AttachmentKeeper.shared.trash
        let locked = model.lockedVaults
        let items = all.filter { !locked.contains($0.vault_id) && (vaultId == nil || $0.vault_id == vaultId) && !$0.id.hasSuffix("-poster") }
        let shown = items.filter { !$0.isFile || $0.mime.hasPrefix("video/") } + items.filter { $0.isFile && !$0.mime.hasPrefix("video/") }
        if !shown.isEmpty {
            VStack(alignment: .leading, spacing: 6) {
                Text("Photos and files").font(.headline)
                Text("Taken out of their entries. Each is deleted \(StoredAttachment.trashDays) days after. Google Drive then keeps it in its own trash for 30 days.")
                    .font(.footnote).foregroundStyle(Theme.muted).padding(.bottom, 4)
                LazyVGrid(columns: [GridItem(.adaptive(minimum: 150), spacing: 12, alignment: .top)], alignment: .leading, spacing: 14) {
                    ForEach(shown) { a in item(a, still: all.contains { $0.id == Doc.posterId(a.id) } ? Doc.posterId(a.id) : nil) }
                }
            }
            .padding(.bottom, 12)
            .confirmationDialog("Delete it for good?", isPresented: Binding(get: { confirming != nil }, set: { if !$0 { confirming = nil } }), presenting: confirming) { a in
                Button("Delete for good", role: .destructive) { AttachmentKeeper.shared.deleteForGood(a, model: model) }
            } message: { _ in
                Text("It can't be put back here. Google Drive keeps it in its own trash for 30 days.")
            }
        }
    }

    private func item(_ a: StoredAttachment, still: String?) -> some View {
        VStack(alignment: .leading, spacing: 3) {
            // The column's width, the picture cropped into it: a photo's own width mustn't push the column wider.
            Color.clear.frame(height: 130).frame(maxWidth: .infinity).overlay {
            Group {
                if a.mime.hasPrefix("video/") {
                    ShapedFill(media: .photo(still ?? Doc.posterId(a.id)), vaultId: a.vault_id, isVideoPlaceholder: true)
                } else if a.isFile {
                    VStack(alignment: .leading, spacing: 2) {
                        Image(systemName: Doc.fileSymbol(mime: a.mime)).frame(width: 28, height: 28)
                            .background(RoundedRectangle(cornerRadius: 8).fill(Theme.surface)).foregroundStyle(Theme.muted)
                        Spacer(minLength: 0)
                        Text(a.name ?? "File").font(.subheadline.weight(.semibold)).lineLimit(2)
                        Text([FileChip.fileSize(a.size), FileChip.extensionLabel(a.name ?? "")].joined(separator: " · ")).font(.caption).foregroundStyle(Theme.muted)
                    }
                    .padding(.horizontal, 12).padding(.vertical, 10)
                    .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
                    .background(Theme.sunken)
                } else {
                    ShapedFill(media: .photo(a.id), vaultId: a.vault_id)
                }
            }
            }
            .overlay(alignment: .topTrailing) {
                if a.mime.hasPrefix("video/") { VideoMark(duration: a.duration) }
            }
            .clipShape(RoundedRectangle(cornerRadius: 8))
            .padding(.bottom, 3)
            Text(a.trashed_from.flatMap { model.card($0) }.map { "From “\($0.displayTitle)”" } ?? "From an entry").font(.footnote.weight(.semibold)).lineLimit(1)
            let left = a.daysLeft(now: Repository.milliseconds())
            Text(left == 0 ? "Deleted at the next check" : left == 1 ? "1 day left" : "\(left) days left").font(.caption).foregroundStyle(Theme.muted)
            if model.vault(a.vault_id).map({ $0.role != .viewer }) ?? false {
                HStack(spacing: 4) {
                    Button { AttachmentKeeper.shared.putBack(a, model: model) } label: { Label("Restore", systemImage: "arrow.uturn.backward").lineLimit(1).minimumScaleFactor(0.6) }
                        .buttonStyle(.bordered)
                    Button(role: .destructive) { confirming = a } label: { Image(systemName: "trash") }
                        .buttonStyle(.borderless).foregroundStyle(Theme.muted).accessibilityLabel("Delete for good")
                }
                .font(.footnote)
                .padding(.top, 4)
            }
        }
    }
}

/// Non-destructive Photo Editor sheet: interactive draggable & corner-resizable crop overlay (free-form or
/// aspect-locked), rotate 90°, flip horizontally, brightness/contrast/saturation/warmth sliders, hold-to-compare
/// original, Reset, Revert to original, and Save with Undo.
struct PhotoEditorSheet: View {
    @Environment(AppModel.self) private var model
    let photoId: String
    let card: Card
    let facts: PhotoFacts?
    let dismiss: () -> Void

    private enum EditorTab: String, CaseIterable, Identifiable {
        case crop = "Crop & rotate"
        case adjust = "Adjust"
        var id: String { rawValue }
    }

    private enum CropAspectPreset: String, CaseIterable, Identifiable {
        case free = "Free"
        case original = "Original"
        case square = "1:1"
        case fourThree = "4:3"
        case threeTwo = "3:2"
        case sixteenNine = "16:9"
        case threeFour = "3:4"

        var id: String { rawValue }

        func targetAspect(orientedImageAspect: Double) -> Double? {
            switch self {
            case .free: nil
            case .original: max(0.01, orientedImageAspect)
            case .square: 1.0
            case .fourThree: 4.0 / 3.0
            case .threeTwo: 3.0 / 2.0
            case .sixteenNine: 16.0 / 9.0
            case .threeFour: 3.0 / 4.0
            }
        }
    }

    @State private var tab: EditorTab = .crop
    @State private var aspectPreset: CropAspectPreset = .free
    @State private var edit: PhotoEdit = PhotoEdit()
    @State private var sourceData: Data?
    @State private var sourceImage: PlatformImage?
    @State private var previewImage: PlatformImage?
    @State private var previewRenderedRotate: Int?
    @State private var previewRenderedCropped = false
    @State private var previewSeq = 0
    @State private var sourceAspect: Double = 1.0
    @GestureState private var comparingOriginal = false
    @State private var saving = false

    private static let editorBg = Color(red: 0.09, green: 0.10, blue: 0.10)
    private static let chipFill = Color.white.opacity(0.14)
    private static let chipText = Color.white.opacity(0.85)
    private static let labelMuted = Color.white.opacity(0.65)

    private var orientedAspect: Double {
        let base = (sourceAspect.isFinite && sourceAspect > 0.01) ? sourceAspect : 1.0
        return (edit.rotate == 90 || edit.rotate == 270) ? (1.0 / base) : base
    }

    /// Edit used for the canvas preview: uncropped while on Crop & rotate (so the live interactive overlay sits
    /// directly over the full rotated/flipped/adjusted photo), and cropped while on Adjust.
    private var previewEdit: PhotoEdit {
        var e = edit
        if tab == .crop { e.crop = nil }
        return e
    }

    private var lockedAspectRatio: Double? {
        aspectPreset.targetAspect(orientedImageAspect: orientedAspect)
    }

    var body: some View {
        VStack(spacing: 0) {
            #if os(iOS)
            HStack {
                Button("Cancel", action: dismiss)
                    .buttonStyle(DarkEditorButtonStyle())
                    .disabled(saving)
                Spacer()
                Text("Edit photo").font(.headline).foregroundStyle(.white)
                Spacer()
                Button(saving ? "Saving…" : "Save") { Task { await saveEdit() } }
                    .prominentOnAccent()
                    .controlSize(.small)
                    .disabled(saving || sourceData == nil)
            }
            .padding(.horizontal, 16).padding(.vertical, 12)
            #else
            HStack {
                Text("Edit photo").font(.headline).foregroundStyle(.white)
                Spacer()
                if facts?.edit != nil {
                    Button("Revert to original") {
                        model.revertPhotoEdit(cardId: card.id, mediaId: photoId)
                        dismiss()
                    }
                    .buttonStyle(DarkEditorButtonStyle())
                    .disabled(saving)
                }
                Button("Reset") {
                    edit = PhotoEdit()
                    aspectPreset = .free
                }
                .buttonStyle(DarkEditorButtonStyle())
                .disabled(edit.isEmpty || saving)
                Button("Cancel", action: dismiss)
                    .buttonStyle(DarkEditorButtonStyle())
                    .disabled(saving)
                Button(saving ? "Saving…" : "Save") { Task { await saveEdit() } }
                    .prominentOnAccent()
                    .controlSize(.small)
                    .disabled(saving || sourceData == nil)
            }
            .padding(.horizontal, 16).padding(.vertical, 12)
            #endif
            Divider()

            ZStack {
                Color.black.opacity(0.92)
                if let img = (comparingOriginal ? sourceImage : (previewImage ?? sourceImage)) {
                    GeometryReader { geo in
                        let pad: CGFloat = 14
                        let availW = max(1, geo.size.width - pad * 2)
                        let availH = max(1, geo.size.height - pad * 2)
                        // Size the canvas image using its actual rendered aspect ratio so in-flight tab/rotation
                        // renders never stretch a stale preview frame.
                        let imgAspect: CGFloat = {
                            if img.size.height > 0 {
                                return max(0.01, img.size.width / img.size.height)
                            }
                            return CGFloat(max(0.01, orientedAspect))
                        }()
                        let fitW = min(availW, availH * imgAspect)
                        let fitH = fitW / max(0.01, imgAspect)
                        let originX = (geo.size.width - fitW) / 2
                        let originY = (geo.size.height - fitH) / 2
                        let overlayAligned = !previewRenderedCropped && previewRenderedRotate == edit.rotate

                        ZStack(alignment: .topLeading) {
                            Image(platform: img)
                                .resizable()
                                .frame(width: fitW, height: fitH)
                                .position(x: geo.size.width / 2, y: geo.size.height / 2)

                            if tab == .crop && !comparingOriginal && overlayAligned {
                                PhotoCropOverlay(
                                    crop: $edit.crop,
                                    imageRect: CGRect(x: originX, y: originY, width: fitW, height: fitH),
                                    imageAspect: Double(imgAspect),
                                    lockedAspect: lockedAspectRatio
                                )
                            }
                        }
                    }
                } else {
                    ProgressView().tint(.white)
                }
                if comparingOriginal {
                    VStack {
                        Text("Original")
                            .font(.caption.weight(.semibold)).foregroundStyle(.white)
                            .padding(.horizontal, 10).padding(.vertical, 4)
                            .background(Capsule().fill(.black.opacity(0.65)))
                            .padding(.top, 10)
                        Spacer()
                    }
                }
            }
            .frame(maxWidth: .infinity, minHeight: 240, maxHeight: .infinity)

            VStack(spacing: 0) {
                Picker("Mode", selection: $tab) {
                    ForEach(EditorTab.allCases) { item in
                        Text(item.rawValue).tag(item)
                    }
                }
                .pickerStyle(.segmented)
                .segmentedAccentTint()
                .labelsHidden()
                .padding(.horizontal, 16)
                .padding(.top, 12)
                .padding(.bottom, 6)

                ScrollView {
                    VStack(alignment: .leading, spacing: 14) {
                        if tab == .crop {
                            // Transform + Compare (stacked cleanly so "Hold to compare" never clips on 390pt phones)
                            VStack(alignment: .leading, spacing: 8) {
                                ScrollView(.horizontal, showsIndicators: false) {
                                    HStack(spacing: 8) {
                                        Group {
                                            Button {
                                                edit.rotate = PhotoEdit.rotateBy(edit.rotate, delta: -90)
                                                edit.crop = nil
                                                aspectPreset = .free
                                            } label: {
                                                Label("Rotate left", systemImage: "rotate.left").lineLimit(1)
                                            }
                                            Button {
                                                edit.rotate = PhotoEdit.rotateBy(edit.rotate, delta: 90)
                                                edit.crop = nil
                                                aspectPreset = .free
                                            } label: {
                                                Label("Rotate right", systemImage: "rotate.right").lineLimit(1)
                                            }
                                            Button { edit.flipH.toggle() } label: {
                                                Label("Flip", systemImage: "arrow.left.and.right.righttriangle.left.righttriangle.right").lineLimit(1)
                                            }
                                        }
                                        .buttonStyle(DarkEditorButtonStyle()).fixedSize()
                                    }
                                }
                                HStack(spacing: 8) {
                                    comparePill
                                    #if os(iOS)
                                    Spacer(minLength: 4)
                                    if facts?.edit != nil {
                                        Button("Revert") {
                                            model.revertPhotoEdit(cardId: card.id, mediaId: photoId)
                                            dismiss()
                                        }
                                        .buttonStyle(DarkEditorButtonStyle())
                                        .disabled(saving)
                                    }
                                    Button("Reset") {
                                        edit = PhotoEdit()
                                        aspectPreset = .free
                                    }
                                    .buttonStyle(DarkEditorButtonStyle())
                                    .disabled(edit.isEmpty || saving)
                                    #endif
                                }
                            }

                            // Interactive aspect crop presets (`Free`, `Original`, `1:1`, `4:3`, `3:2`, `16:9`, `3:4`)
                            HStack(spacing: 6) {
                                Text("Aspect").font(.caption.weight(.semibold)).foregroundStyle(Self.labelMuted)
                                ScrollView(.horizontal, showsIndicators: false) {
                                    HStack(spacing: 6) {
                                        ForEach(CropAspectPreset.allCases) { preset in
                                            let selected = aspectPreset == preset
                                            Button(preset.rawValue) {
                                                aspectPreset = preset
                                                if let ratio = preset.targetAspect(orientedImageAspect: orientedAspect) {
                                                    edit.crop = PhotoCrop.forAspect(imageAspect: orientedAspect, targetAspect: ratio).normalized
                                                }
                                            }
                                            .buttonStyle(DarkEditorButtonStyle(selected: selected))
                                            .fixedSize()
                                        }
                                    }
                                }
                            }
                            if edit.crop?.normalized != nil {
                                Button("Reset crop") {
                                    edit.crop = nil
                                    aspectPreset = .free
                                }
                                .font(.caption.weight(.medium))
                                .buttonStyle(DarkEditorButtonStyle())
                            }
                        } else {
                            // Adjustments tab
                            HStack(spacing: 8) {
                                comparePill
                                Spacer()
                            }
                            editSlider("Brightness", value: $edit.brightness)
                            editSlider("Contrast", value: $edit.contrast)
                            editSlider("Saturation", value: $edit.saturation)
                            editSlider("Warmth", value: $edit.warmth)
                        }
                    }
                    .padding(16)
                }
                .frame(maxHeight: 240)
            }
        }
        #if os(macOS)
        .frame(minWidth: 540, idealWidth: 680, minHeight: 580)
        #endif
        .background(Self.editorBg)
        // Force dark color scheme in the environment so a light ancestor sheet doesn't override `.preferredColorScheme`.
        .environment(\.colorScheme, .dark)
        .onAppear {
            edit = facts?.edit ?? PhotoEdit()
            aspectPreset = .free
        }
        .task(id: photoId) {
            // Always edit from the untouched source photo (original if present, else unedited photoId).
            var raw: Data? = nil
            if let oid = facts?.original?.id {
                raw = await Attachments.shared.data(oid, model: model)
            }
            if raw == nil {
                raw = await Attachments.shared.data(photoId, model: model)
            }
            sourceData = raw
            if let raw {
                // Bake EXIF orientation into sourceImage off-main so macOS NSImage (which ignores EXIF orientation)
                // matches CoreImage's oriented coordinate space 1:1 with PhotoCropOverlay and renderEditedPhoto.
                let oriented = await Task.detached { Attachments.renderEditedPhoto(raw, edit: PhotoEdit(), maxEdge: 1600) }.value
                guard !Task.isCancelled else { return }
                if let oriented, let img = PlatformImage(data: oriented.data) {
                    sourceImage = img
                    if oriented.height > 0 {
                        sourceAspect = Double(oriented.width) / Double(oriented.height)
                    } else if img.size.height > 0 {
                        sourceAspect = Double(img.size.width / img.size.height)
                    }
                } else if let img = PlatformImage(data: raw) {
                    sourceImage = img
                    if img.size.height > 0 { sourceAspect = Double(img.size.width / img.size.height) }
                }
            }
            await refreshPreview()
        }
        .task(id: previewEdit) {
            await refreshPreview()
        }
    }

    private var comparePill: some View {
        Text("Hold to compare")
            .font(.caption.weight(.medium))
            .lineLimit(1)
            .fixedSize()
            .padding(.horizontal, 10).padding(.vertical, 5)
            .background(Capsule().fill(comparingOriginal ? Theme.accentSoft : Self.chipFill))
            .foregroundStyle(comparingOriginal ? Theme.accent : Self.chipText)
            .gesture(DragGesture(minimumDistance: 0)
                .updating($comparingOriginal) { _, state, _ in state = true })
    }

    private func editSlider(_ title: String, value: Binding<Int>) -> some View {
        HStack(spacing: 10) {
            Text(title).font(.caption.weight(.medium)).foregroundStyle(Color.white.opacity(0.92)).frame(width: 74, alignment: .leading)
            Slider(
                value: Binding(get: { Double(value.wrappedValue) }, set: { value.wrappedValue = Int($0.rounded()) }),
                in: -100...100, step: 1
            )
            .tint(Color(red: 0x5D / 255, green: 0xB5 / 255, blue: 0xA6 / 255))
            Text("\(value.wrappedValue > 0 ? "+" : "")\(value.wrappedValue)")
                .font(.caption.monospacedDigit()).foregroundStyle(Self.labelMuted).frame(width: 36, alignment: .trailing)
        }
    }

    private func refreshPreview() async {
        guard let raw = sourceData else { return }
        previewSeq &+= 1
        let seq = previewSeq
        let targetEdit = previewEdit
        if targetEdit.isEmpty {
            previewImage = sourceImage
            previewRenderedRotate = targetEdit.rotate
            previewRenderedCropped = false
            return
        }
        let rendered = await Task.detached { Attachments.renderEditedPhoto(raw, edit: targetEdit, maxEdge: 900) }.value
        guard !Task.isCancelled, seq == previewSeq else { return }
        if let data = rendered?.data, let img = PlatformImage(data: data) {
            previewImage = img
            previewRenderedRotate = targetEdit.rotate
            previewRenderedCropped = targetEdit.crop?.normalized != nil
        }
    }

    private func saveEdit() async {
        guard let raw = sourceData, !saving else { return }
        if edit.isEmpty {
            model.revertPhotoEdit(cardId: card.id, mediaId: photoId)
            dismiss()
            return
        }
        saving = true
        defer { saving = false }
        let currentEdit = edit
        guard let rendered = await Task.detached(operation: { Attachments.renderEditedPhoto(raw, edit: currentEdit, maxEdge: 2048) }).value else {
            model.say("Couldn't render the edited photo.")
            return
        }
        await model.savePhotoEdit(cardId: card.id, mediaId: photoId, edit: currentEdit, renderedData: rendered.data, width: rendered.width, height: rendered.height)
        dismiss()
    }
}

/// Interactive draggable & corner-resizable crop overlay rendered directly on top of the oriented photo frame.
private struct PhotoCropOverlay: View {
    @Binding var crop: PhotoCrop?
    let imageRect: CGRect
    let imageAspect: Double
    let lockedAspect: Double?

    @State private var dragStart: (handle: PhotoCrop.CropHandle, startLocation: CGPoint, crop: PhotoCrop)?

    private var activeCrop: PhotoCrop {
        crop ?? .full
    }

    var body: some View {
        let c = activeCrop
        let boxX = imageRect.minX + CGFloat(c.x) * imageRect.width
        let boxY = imageRect.minY + CGFloat(c.y) * imageRect.height
        let boxW = max(1, CGFloat(c.w) * imageRect.width)
        let boxH = max(1, CGFloat(c.h) * imageRect.height)
        let boxRect = CGRect(x: boxX, y: boxY, width: boxW, height: boxH)

        ZStack(alignment: .topLeading) {
            // Outside scrim (4 bands clipped to imageRect)
            scrimBand(x: imageRect.minX, y: imageRect.minY, w: imageRect.width, h: max(0, boxRect.minY - imageRect.minY))
            scrimBand(x: imageRect.minX, y: boxRect.maxY, w: imageRect.width, h: max(0, imageRect.maxY - boxRect.maxY))
            scrimBand(x: imageRect.minX, y: boxRect.minY, w: max(0, boxRect.minX - imageRect.minX), h: boxRect.height)
            scrimBand(x: boxRect.maxX, y: boxRect.minY, w: max(0, imageRect.maxX - boxRect.maxX), h: boxRect.height)

            // Crop box body (move drag + rule-of-thirds grid + crisp white frame)
            ZStack {
                Path { path in
                    path.move(to: CGPoint(x: boxW / 3, y: 0))
                    path.addLine(to: CGPoint(x: boxW / 3, y: boxH))
                    path.move(to: CGPoint(x: boxW * 2 / 3, y: 0))
                    path.addLine(to: CGPoint(x: boxW * 2 / 3, y: boxH))
                    path.move(to: CGPoint(x: 0, y: boxH / 3))
                    path.addLine(to: CGPoint(x: boxW, y: boxH / 3))
                    path.move(to: CGPoint(x: 0, y: boxH * 2 / 3))
                    path.addLine(to: CGPoint(x: boxW, y: boxH * 2 / 3))
                }
                .stroke(Color.white.opacity(0.35), lineWidth: 1)

                Rectangle()
                    .strokeBorder(Color.white, lineWidth: 1.5)
            }
            .frame(width: boxW, height: boxH)
            .contentShape(Rectangle())
            .offset(x: boxX, y: boxY)
            .gesture(dragGesture(for: .move))

            // 4 L-bracket corner handles (`nw`, `ne`, `sw`, `se`)
            cornerHandle(.nw, at: CGPoint(x: boxRect.minX, y: boxRect.minY))
            cornerHandle(.ne, at: CGPoint(x: boxRect.maxX, y: boxRect.minY))
            cornerHandle(.sw, at: CGPoint(x: boxRect.minX, y: boxRect.maxY))
            cornerHandle(.se, at: CGPoint(x: boxRect.maxX, y: boxRect.maxY))
        }
        .coordinateSpace(name: "photoCropSpace")
        .onChange(of: lockedAspect) { _, _ in dragStart = nil }
        .onDisappear { dragStart = nil }
    }

    @ViewBuilder
    private func scrimBand(x: CGFloat, y: CGFloat, w: CGFloat, h: CGFloat) -> some View {
        if w > 0 && h > 0 {
            Rectangle()
                .fill(Color.black.opacity(0.56))
                .frame(width: w, height: h)
                .offset(x: x, y: y)
                .allowsHitTesting(false)
        }
    }

    @ViewBuilder
    private func cornerHandle(_ handle: PhotoCrop.CropHandle, at pt: CGPoint) -> some View {
        let hit: CGFloat = 32
        let arm: CGFloat = 16
        let thickness: CGFloat = 3.5
        ZStack {
            Path { path in
                switch handle {
                case .nw:
                    path.move(to: CGPoint(x: hit / 2, y: hit / 2 + arm))
                    path.addLine(to: CGPoint(x: hit / 2, y: hit / 2))
                    path.addLine(to: CGPoint(x: hit / 2 + arm, y: hit / 2))
                case .ne:
                    path.move(to: CGPoint(x: hit / 2 - arm, y: hit / 2))
                    path.addLine(to: CGPoint(x: hit / 2, y: hit / 2))
                    path.addLine(to: CGPoint(x: hit / 2, y: hit / 2 + arm))
                case .sw:
                    path.move(to: CGPoint(x: hit / 2, y: hit / 2 - arm))
                    path.addLine(to: CGPoint(x: hit / 2, y: hit / 2))
                    path.addLine(to: CGPoint(x: hit / 2 + arm, y: hit / 2))
                case .se:
                    path.move(to: CGPoint(x: hit / 2 - arm, y: hit / 2))
                    path.addLine(to: CGPoint(x: hit / 2, y: hit / 2))
                    path.addLine(to: CGPoint(x: hit / 2, y: hit / 2 - arm))
                case .move:
                    break
                }
            }
            .stroke(Color.white, style: StrokeStyle(lineWidth: thickness, lineCap: .square, lineJoin: .miter))
        }
        .frame(width: hit, height: hit)
        .contentShape(Rectangle())
        .accessibilityLabel("Crop corner \(handle.rawValue)")
        .highPriorityGesture(dragGesture(for: handle))
        .position(x: pt.x, y: pt.y)
    }

    private func dragGesture(for handle: PhotoCrop.CropHandle) -> some Gesture {
        DragGesture(minimumDistance: 0, coordinateSpace: .named("photoCropSpace"))
            .onChanged { value in
                guard imageRect.width > 1, imageRect.height > 1 else { return }
                let start: PhotoCrop
                if let existing = dragStart, existing.handle == handle, existing.startLocation == value.startLocation {
                    start = existing.crop
                } else {
                    start = activeCrop
                    dragStart = (handle, value.startLocation, start)
                }
                let dx = Double(value.translation.width / imageRect.width)
                let dy = Double(value.translation.height / imageRect.height)
                let next = start.applyingDrag(
                    handle: handle,
                    dx: dx,
                    dy: dy,
                    imageAspect: imageAspect,
                    lockedAspect: lockedAspect
                )
                crop = next.normalized
            }
            .onEnded { _ in
                dragStart = nil
                crop = crop?.normalized
            }
    }
}

/// Explicit bright-ink secondary button style for the dark photo editor so Light-mode `NSAppearance` never renders dark-on-dark labels.
private struct DarkEditorButtonStyle: ButtonStyle {
    @Environment(\.isEnabled) private var isEnabled
    var selected: Bool = false

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.subheadline.weight(selected ? .semibold : .medium))
            .foregroundStyle(
                selected
                    ? Theme.accent
                    : (isEnabled ? Color.white.opacity(0.92) : Color.white.opacity(0.45))
            )
            .padding(.horizontal, 10)
            .padding(.vertical, 5)
            .background(
                RoundedRectangle(cornerRadius: 7, style: .continuous)
                    .fill(selected ? Theme.accentSoft : Color.white.opacity(isEnabled ? 0.16 : 0.08))
            )
            .opacity(configuration.isPressed ? 0.78 : 1)
            .contentShape(RoundedRectangle(cornerRadius: 7, style: .continuous))
    }
}

/// Floating bottom-right Scroll to top / Scroll to bottom buttons for long library and list pages, offset clear of the scroll rail.
struct ScrollTopBottomButtons: View {
    let onTop: () -> Void
    let onBottom: () -> Void

    var body: some View {
        VStack(spacing: 6) {
            Button(action: onTop) {
                Image(systemName: "arrow.up")
                    .font(.system(size: 13, weight: .semibold))
                    .frame(width: 34, height: 34)
                    .background(Circle().fill(Theme.surface))
                    .overlay(Circle().stroke(Theme.line))
                    .shadow(color: .black.opacity(0.12), radius: 4, y: 2)
            }
            .buttonStyle(.plain)
            .foregroundStyle(Theme.text)
            .help("Scroll to top")
            .accessibilityLabel("Scroll to top")

            Button(action: onBottom) {
                Image(systemName: "arrow.down")
                    .font(.system(size: 13, weight: .semibold))
                    .frame(width: 34, height: 34)
                    .background(Circle().fill(Theme.surface))
                    .overlay(Circle().stroke(Theme.line))
                    .shadow(color: .black.opacity(0.12), radius: 4, y: 2)
            }
            .buttonStyle(.plain)
            .foregroundStyle(Theme.text)
            .help("Scroll to bottom")
            .accessibilityLabel("Scroll to bottom")
        }
        #if os(macOS)
        // Clear the 44pt Date Rail and its right-aligned year labels on macOS.
        .padding(.trailing, 52)
        #else
        .padding(.trailing, 16)
        #endif
        .padding(.bottom, 16)
    }
}
