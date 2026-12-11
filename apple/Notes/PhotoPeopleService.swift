import CoreGraphics
import Foundation
import ImageIO
import NotesKit
import SwiftUI
import Vision

#if os(macOS)
import AppKit
#else
import UIKit
#endif

/// On-device People / face clustering service backed by Apple Vision (`VNDetectFaceLandmarksRequest`).
/// Runs 100% locally (including unlocked encrypted spaces), persists per-account in `AppBuild.folder`,
/// and never sends faces or descriptors off the device.
@MainActor
@Observable
final class PhotoPeopleService {
    private(set) var data: PeopleData = .empty
    private(set) var version = 0
    private(set) var scanning = false
    private(set) var scanDone = 0
    private(set) var scanTotal = 0

    @ObservationIgnored private var accountId: String = ""
    @ObservationIgnored private var scanTask: Task<Void, Never>?

    private func storageURL(for accountId: String) -> URL {
        let safe = accountId.replacingOccurrences(of: "/", with: "_")
        return AppBuild.folder.appending(path: "people-\(safe).json")
    }

    func load(accountId: String) {
        stopScan()
        self.accountId = accountId
        guard !accountId.isEmpty else {
            data = .empty
            version += 1
            return
        }
        let url = storageURL(for: accountId)
        if let raw = try? Data(contentsOf: url), let decoded = try? JSONDecoder().decode(PeopleData.self, from: raw) {
            data = decoded
        } else {
            data = .empty
        }
        version += 1
    }

    func unload() {
        stopScan()
        accountId = ""
        data = .empty
        version += 1
    }

    func forget(accountId: String) {
        if self.accountId == accountId { unload() }
        try? FileManager.default.removeItem(at: storageURL(for: accountId))
    }

    private func persist() {
        version += 1
        guard !accountId.isEmpty else { return }
        let snapshot = data
        let url = storageURL(for: accountId)
        Task.detached {
            if let encoded = try? JSONEncoder().encode(snapshot) {
                try? encoded.write(to: url, options: .atomic)
            }
        }
    }

    func reset() {
        stopScan()
        data = .empty
        if !accountId.isEmpty {
            try? FileManager.default.removeItem(at: storageURL(for: accountId))
        }
        version += 1
    }

    func rename(personId: String, name: String) {
        data = PhotoPeople.renamePerson(data, personId: personId, name: name)
        persist()
    }

    func merge(sourceId: String, into targetId: String) {
        data = PhotoPeople.mergePeople(data, sourceId: sourceId, into: targetId)
        persist()
    }

    func detachFace(faceId: String) {
        data = PhotoPeople.removeFaceFromPerson(data, faceId: faceId)
        persist()
    }

    func toggleHide(personId: String) {
        data = PhotoPeople.toggleHidePerson(data, personId: personId)
        persist()
    }

    func stopScan() {
        scanTask?.cancel()
        scanTask = nil
        scanning = false
    }

    /// Scans all readable photos across unlocked spaces (including unlocked encrypted spaces) on-device using Apple Vision.
    func scanPhotos(model: AppModel) {
        guard !scanning else { return }
        let scannedSet = Set(data.scanned)
        var targets: [(photoId: String, displayId: String, vaultId: String)] = []
        var seen = Set<String>()
        for card in model.index.live where card.isEntry && !card.deleted {
            guard !model.lockedVaults.contains(card.vaultId) else { continue }
            for page in [card.content] + card.morePages {
                let facts = Doc.mediaFacts(page)
                for m in Doc.media(page) {
                    guard case .photo(let pid) = m, facts[pid]?.look != .sticker else { continue }
                    guard seen.insert(pid).inserted, !scannedSet.contains(pid) else { continue }
                    let displayId = Doc.displayPhotoId(pid, facts: facts[pid])
                    targets.append((pid, displayId, card.vaultId))
                }
            }
        }
        guard !targets.isEmpty else {
            model.say("All unlocked photos have already been scanned for people.")
            return
        }

        scanning = true
        scanDone = 0
        scanTotal = targets.count
        let targetAccount = model.accountId

        scanTask = Task {
            defer {
                scanning = false
                scanTask = nil
            }
            for item in targets {
                if Task.isCancelled || self.accountId != targetAccount { break }
                if let raw = await Attachments.shared.data(item.displayId, model: model) {
                    let faces = await Task.detached(priority: .utility) {
                        Self.detectFaces(in: raw, photoId: item.photoId, vaultId: item.vaultId)
                    }.value
                    if Task.isCancelled || self.accountId != targetAccount { break }
                    self.data = PhotoPeople.assignFacesToPeople(
                        existing: self.data,
                        newFaces: faces,
                        scannedPhotoIds: [item.photoId]
                    )
                    self.persist()
                }
                self.scanDone += 1
            }
            if !Task.isCancelled && self.accountId == targetAccount {
                model.say("Finished scanning photos for people.")
            }
        }
    }

    /// On-device Apple Vision face detection + 128-dim L2-normalized appearance & landmark descriptor extraction.
    nonisolated static func detectFaces(in imageData: Data, photoId: String, vaultId: String) -> [UnassignedFace] {
        guard let cg = Attachments.shrink(imageData, pixels: 1024), cg.width > 32, cg.height > 32 else { return [] }
        let request = VNDetectFaceLandmarksRequest()
        let handler = VNImageRequestHandler(cgImage: cg, orientation: .up, options: [:])
        do {
            try handler.perform([request])
        } catch {
            return []
        }
        guard let results = request.results, !results.isEmpty else { return [] }

        let imgW = CGFloat(cg.width)
        let imgH = CGFloat(cg.height)
        var out: [UnassignedFace] = []

        for obs in results {
            guard obs.confidence >= 0.65 else { continue }
            let bb = obs.boundingBox
            guard bb.width >= 0.04, bb.height >= 0.04 else { continue }

            // Vision boundingBox is bottom-left normalized; convert to top-left normalized FaceBox.
            let normX = Double(bb.origin.x)
            let normY = Double(1.0 - bb.origin.y - bb.size.height)
            let normW = Double(bb.size.width)
            let normH = Double(bb.size.height)

            // Crop square avatar with 25% padding for clean circular presentation.
            let padX = bb.size.width * 0.25
            let padY = bb.size.height * 0.25
            let cx = (bb.origin.x + bb.size.width / 2) * imgW
            let cy = (1.0 - (bb.origin.y + bb.size.height / 2)) * imgH
            let side = max((bb.size.width + padX * 2) * imgW, (bb.size.height + padY * 2) * imgH)
            let cropRect = CGRect(
                x: max(0, cx - side / 2),
                y: max(0, cy - side / 2),
                width: min(imgW - max(0, cx - side / 2), side),
                height: min(imgH - max(0, cy - side / 2), side)
            ).integral
            guard cropRect.width >= 16, cropRect.height >= 16, let faceCrop = cg.cropping(to: cropRect) else { continue }

            let avatar = makeAvatarDataURL(faceCrop) ?? ""
            let tightRect = CGRect(
                x: max(0, CGFloat(normX) * imgW),
                y: max(0, CGFloat(normY) * imgH),
                width: min(imgW, CGFloat(normW) * imgW),
                height: min(imgH, CGFloat(normH) * imgH)
            ).integral
            let descSource = (tightRect.width >= 16 && tightRect.height >= 16) ? (cg.cropping(to: tightRect) ?? faceCrop) : faceCrop
            let vec = extractDescriptor(crop: descSource, landmarks: obs.landmarks)
            let faceId = "face-\(UUID().uuidString.lowercased())"
            out.append(UnassignedFace(
                id: faceId,
                photoId: photoId,
                vaultId: vaultId,
                box: FaceBox(x: normX, y: normY, w: normW, h: normH),
                descriptor: PhotoPeople.encodeDescriptor(vec),
                avatar: avatar
            ))
        }
        return out
    }

    private nonisolated static func makeAvatarDataURL(_ crop: CGImage) -> String? {
        let size = 96
        let colorSpace = CGColorSpaceCreateDeviceRGB()
        guard let ctx = CGContext(
            data: nil, width: size, height: size, bitsPerComponent: 8, bytesPerRow: size * 4,
            space: colorSpace, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
        ) else { return nil }
        ctx.interpolationQuality = .high
        ctx.draw(crop, in: CGRect(x: 0, y: 0, width: size, height: size))
        guard let scaled = ctx.makeImage(), let jpeg = Attachments.jpeg(scaled, quality: 0.78) else { return nil }
        return "data:image/jpeg;base64,\(jpeg.base64EncodedString())"
    }

    /// Computes a deterministic L2-normalized 128-dim descriptor from a 32x32 face crop (4x4 HOG + YCbCr stats + Vision landmarks).
    private nonisolated static func extractDescriptor(crop: CGImage, landmarks: VNFaceLandmarks2D?) -> [Float] {
        let sz = 32
        var rgba = [UInt8](repeating: 0, count: sz * sz * 4)
        let colorSpace = CGColorSpaceCreateDeviceRGB()
        rgba.withUnsafeMutableBytes { buf in
            if let ctx = CGContext(
                data: buf.baseAddress, width: sz, height: sz, bitsPerComponent: 8, bytesPerRow: sz * 4,
                space: colorSpace, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
            ) {
                ctx.interpolationQuality = .medium
                ctx.draw(crop, in: CGRect(x: 0, y: 0, width: sz, height: sz))
            }
        }

        // Convert to luminance + chroma maps (32x32).
        var lum = [Float](repeating: 0, count: sz * sz)
        var cb = [Float](repeating: 0, count: sz * sz)
        var cr = [Float](repeating: 0, count: sz * sz)
        var meanL: Float = 0
        for i in 0..<(sz * sz) {
            let r = Float(rgba[i * 4]) / 255.0
            let g = Float(rgba[i * 4 + 1]) / 255.0
            let b = Float(rgba[i * 4 + 2]) / 255.0
            let y = 0.299 * r + 0.587 * g + 0.114 * b
            lum[i] = y
            cb[i] = -0.1687 * r - 0.3313 * g + 0.5 * b
            cr[i] = 0.5 * r - 0.4187 * g - 0.0813 * b
            meanL += y
        }
        meanL /= Float(sz * sz)
        var varL: Float = 0
        for y in lum { let d = y - meanL; varL += d * d }
        let stdL = max(0.05, (varL / Float(sz * sz)).squareRoot())
        for i in 0..<lum.count { lum[i] = (lum[i] - meanL) / stdL }

        var feat = [Float]()
        feat.reserveCapacity(128)

        // 4x4 grid: 6-bin oriented gradient histogram (96 dims) + 2 chroma means (16 dims? wait: 4x4 * 1 = 16 dims for luminance/chroma).
        // 4x4 cells (8x8 pixels each) * 6 gradient bins = 96 dims.
        for cy in 0..<4 {
            for cx in 0..<4 {
                var bins = [Float](repeating: 0, count: 6)
                for dy in 0..<8 {
                    let y = cy * 8 + dy
                    let ym = max(0, y - 1)
                    let yp = min(sz - 1, y + 1)
                    for dx in 0..<8 {
                        let x = cx * 8 + dx
                        let xm = max(0, x - 1)
                        let xp = min(sz - 1, x + 1)
                        let gx = lum[y * sz + xp] - lum[y * sz + xm]
                        let gy = lum[yp * sz + x] - lum[ym * sz + x]
                        let mag = (gx * gx + gy * gy).squareRoot()
                        var angle = atan2(gy, gx)
                        if angle < 0 { angle += .pi }
                        let idx = min(5, max(0, Int((angle / .pi) * 6.0)))
                        bins[idx] += mag
                    }
                }
                let cellNorm = max(1e-4, bins.reduce(0) { $0 + $1 * $1 }.squareRoot())
                for b in bins { feat.append(b / cellNorm) }
            }
        }

        // 4x4 cell normalized luminance mean (16 dims -> 112 total).
        for cy in 0..<4 {
            for cx in 0..<4 {
                var sumL: Float = 0
                for dy in 0..<8 {
                    for dx in 0..<8 {
                        sumL += lum[(cy * 8 + dy) * sz + (cx * 8 + dx)]
                    }
                }
                feat.append(sumL / 64.0)
            }
        }

        // 2x2 chroma means (8 dims -> 120 total).
        for cy in 0..<2 {
            for cx in 0..<2 {
                var sumCb: Float = 0
                var sumCr: Float = 0
                for dy in 0..<16 {
                    for dx in 0..<16 {
                        let idx = (cy * 16 + dy) * sz + (cx * 16 + dx)
                        sumCb += cb[idx]
                        sumCr += cr[idx]
                    }
                }
                feat.append((sumCb / 256.0) * 4.0)
                feat.append((sumCr / 256.0) * 4.0)
            }
        }

        // 8 geometric landmark proportions (128 total).
        func centerOf(_ region: VNFaceLandmarkRegion2D?) -> CGPoint? {
            guard let pts = region?.normalizedPoints, !pts.isEmpty else { return nil }
            var sx: CGFloat = 0, sy: CGFloat = 0
            for p in pts { sx += p.x; sy += p.y }
            return CGPoint(x: sx / CGFloat(pts.count), y: sy / CGFloat(pts.count))
        }
        let le = centerOf(landmarks?.leftEye) ?? CGPoint(x: 0.32, y: 0.62)
        let re = centerOf(landmarks?.rightEye) ?? CGPoint(x: 0.68, y: 0.62)
        let nose = centerOf(landmarks?.nose) ?? CGPoint(x: 0.50, y: 0.45)
        let mouth = centerOf(landmarks?.outerLips) ?? CGPoint(x: 0.50, y: 0.25)
        let eyeDist = max(0.05, hypot(re.x - le.x, re.y - le.y))
        let midEye = CGPoint(x: (le.x + re.x) / 2, y: (le.y + re.y) / 2)
        let geom: [Float] = [
            Float(eyeDist),
            Float(hypot(nose.x - midEye.x, nose.y - midEye.y) / eyeDist),
            Float(hypot(mouth.x - midEye.x, mouth.y - midEye.y) / eyeDist),
            Float(hypot(mouth.x - nose.x, mouth.y - nose.y) / eyeDist),
            Float((nose.x - midEye.x) / eyeDist),
            Float((mouth.x - midEye.x) / eyeDist),
            Float(le.y - nose.y),
            Float(re.y - nose.y),
        ]
        feat.append(contentsOf: geom)

        // L2-normalize to unit sphere.
        let norm = max(1e-5, feat.reduce(0) { $0 + $1 * $1 }.squareRoot())
        return feat.map { $0 / norm }
    }
}

/// Decodes and caches base64 `data:image/jpeg;base64,...` avatar thumbnails for People circles.
@MainActor
private enum AvatarCache {
    static let cache = NSCache<NSString, PlatformImage>()

    static func image(for dataURL: String) -> PlatformImage? {
        guard !dataURL.isEmpty else { return nil }
        let key = dataURL as NSString
        if let hit = cache.object(forKey: key) { return hit }
        guard let comma = dataURL.firstIndex(of: ",") else { return nil }
        let b64 = String(dataURL[dataURL.index(after: comma)...])
        guard let bytes = Data(base64Encoded: b64) else { return nil }
        #if os(macOS)
        guard let img = NSImage(data: bytes) else { return nil }
        #else
        guard let img = UIImage(data: bytes) else { return nil }
        #endif
        cache.setObject(img, forKey: key)
        return img
    }
}

struct FaceAvatarView: View {
    let dataURL: String
    let size: CGFloat

    var body: some View {
        Group {
            if let img = AvatarCache.image(for: dataURL) {
                Image(platform: img)
                    .resizable()
                    .scaledToFill()
            } else {
                Circle()
                    .fill(Theme.sunken)
                    .overlay(Image(systemName: "person.fill").foregroundStyle(Theme.muted))
            }
        }
        .frame(width: size, height: size)
        .clipShape(Circle())
    }
}

/// Horizontal People avatar strip at the top of Photos with filter selection, inline Rename, Merge with…, and Hide.
struct PeopleStripView: View {
    @Environment(AppModel.self) private var model
    let people: [PersonSummary]
    @Binding var selectedPersonId: String?
    @State private var renaming: PersonSummary?
    @State private var renameText = ""
    @State private var merging: PersonSummary?

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack {
                Text("People").font(.caption.weight(.semibold)).foregroundStyle(Theme.muted)
                if selectedPersonId != nil {
                    Button("Show all") { selectedPersonId = nil }
                        .buttonStyle(.plain)
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(Theme.accent)
                }
                Spacer()
            }
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 12) {
                    ForEach(people) { person in
                        let selected = selectedPersonId == person.id
                        Button {
                            selectedPersonId = selected ? nil : person.id
                        } label: {
                            VStack(spacing: 4) {
                                FaceAvatarView(dataURL: person.avatar, size: 54)
                                    .overlay(Circle().stroke(selected ? Theme.accent : Theme.line, lineWidth: selected ? 3 : 1))
                                Text(person.name.isEmpty ? "Add name" : person.name)
                                    .font(.caption2.weight(selected ? .semibold : .regular))
                                    .foregroundStyle(person.name.isEmpty ? Theme.muted : Theme.text)
                                    .lineLimit(1)
                                    .frame(width: 62)
                            }
                        }
                        .buttonStyle(.plain)
                        .contextMenu {
                            Button {
                                renameText = person.name
                                renaming = person
                            } label: { Label("Rename…", systemImage: "pencil") }
                            if people.count > 1 {
                                Button { merging = person } label: { Label("Merge with…", systemImage: "person.2") }
                            }
                            Button(role: .destructive) {
                                if selectedPersonId == person.id { selectedPersonId = nil }
                                model.people.toggleHide(personId: person.id)
                            } label: { Label("Hide", systemImage: "eye.slash") }
                        }
                    }
                }
                .padding(.vertical, 2)
            }
        }
        .sheet(item: $renaming) { person in
            NavigationStack {
                Form {
                    Section {
                        TextField("Person's name", text: $renameText)
                    }
                }
                .formStyle(.grouped)
                .navigationTitle("Name person")
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) { Button("Cancel") { renaming = nil } }
                    ToolbarItem(placement: .confirmationAction) {
                        Button("Save") {
                            model.people.rename(personId: person.id, name: renameText)
                            renaming = nil
                        }
                    }
                }
            }
            #if os(macOS)
            .frame(minWidth: 340, minHeight: 160)
            #endif
        }
        .sheet(item: $merging) { source in
            NavigationStack {
                List {
                    ForEach(people.filter { $0.id != source.id }) { target in
                        Button {
                            if selectedPersonId == source.id { selectedPersonId = target.id }
                            model.people.merge(sourceId: source.id, into: target.id)
                            merging = nil
                        } label: {
                            HStack(spacing: 10) {
                                FaceAvatarView(dataURL: target.avatar, size: 36)
                                VStack(alignment: .leading) {
                                    Text(target.name.isEmpty ? "Unnamed person" : target.name).foregroundStyle(Theme.text)
                                    Text("\(target.photoIds.count) \(target.photoIds.count == 1 ? "photo" : "photos")").font(.caption).foregroundStyle(Theme.muted)
                                }
                            }
                        }
                        .buttonStyle(.plain)
                    }
                }
                .navigationTitle("Merge with…")
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) { Button("Cancel") { merging = nil } }
                }
            }
            #if os(macOS)
            .frame(minWidth: 360, minHeight: 320)
            #endif
        }
    }
}
