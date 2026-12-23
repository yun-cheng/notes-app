import CoreGraphics
import Foundation
import NotesKit

/// What photos taken moments apart look like (`PhotoSignature`), so Photos stacks a shot retaken rather than any two
/// taken close together, as the web's `photoHash.ts`. Only those near the screen are looked at, each once: kept with the
/// account on this device, except a locked-away space's, kept in memory only.
@MainActor
@Observable
final class PhotoLooks {
    /// Each photo looked at, by the photo shown; nil for one that couldn't be read.
    private(set) var signatures: [String: PhotoSignature?] = [:]
    /// Goes up as they change, for the page to stack again.
    private(set) var version = 0
    @ObservationIgnored private var readFrom: ObjectIdentifier?
    @ObservationIgnored private var sealed: Set<String> = []
    private static let key = "photoSignatures"
    private static let maxKept = 8000

    /// Forgets them, as the account changes.
    func forget() {
        signatures = [:]
        readFrom = nil
        sealed = []
        version += 1
    }

    /// Looks at the photos (by the photo shown, with their space) not looked at yet, saying what it finds as it goes.
    func look(_ wanted: [String: String], model: AppModel) async {
        let repo = model.repo
        let from = ObjectIdentifier(repo)
        if readFrom != from {
            readFrom = from
            let kept = ((try? await repo.meta(Self.key, as: [String: String].self)) ?? nil) ?? [:]
            guard readFrom == from else { return }
            for (id, raw) in kept where signatures[id] == nil { signatures[id] = PhotoSignature(encoded: raw) }
            version += 1
        }
        let missing = wanted.filter { signatures[$0.key] == nil }
        guard !missing.isEmpty else { return }
        var keep = false
        var done = 0
        for (id, vault) in missing {
            if Task.isCancelled { break }
            let found = await Self.signature(id, model: model)
            guard readFrom == from else { return }
            signatures[id] = .some(found)
            let isPrivateOrEncrypted = model.vault(vault).map { $0.isEncrypted || $0.isPrivate } ?? true
            if isPrivateOrEncrypted { sealed.insert(id) } else { keep = true }
            done += 1
            if done % 6 == 0 { version += 1 }
        }
        version += 1
        guard keep else { return }
        var out: [String: String] = [:]
        for (id, s) in signatures where !sealed.contains(id) { if let s { out[id] = s.encoded } }
        if out.count > Self.maxKept { out = Dictionary(uniqueKeysWithValues: out.prefix(Self.maxKept).map { ($0.key, $0.value) }) }
        try? await repo.setMeta(Self.key, out)
    }

    /// The photo's 9×9 cells averaged, from a copy small enough to read quickly and big enough to agree with the web's.
    private static func signature(_ id: String, model: AppModel) async -> PhotoSignature? {
        guard let data = await Attachments.shared.data(id, model: model) else { return nil }
        return await Task.detached {
            guard let small = Attachments.shrink(data, pixels: 256) else { return nil }
            let w = small.width, h = small.height
            var px = [UInt8](repeating: 0, count: w * h * 4)
            let drawn = px.withUnsafeMutableBytes { buf -> Bool in
                guard let ctx = CGContext(data: buf.baseAddress, width: w, height: h, bitsPerComponent: 8, bytesPerRow: w * 4,
                                          space: CGColorSpace(name: CGColorSpace.sRGB)!, bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue) else { return false }
                ctx.draw(small, in: CGRect(x: 0, y: 0, width: w, height: h))
                return true
            }
            return drawn ? PhotoSignature(width: w, height: h, rgba: px) : nil
        }.value
    }
}
