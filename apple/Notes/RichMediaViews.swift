import AVFoundation
import Lottie
import NotesKit
import SwiftUI

#if os(macOS)
import AppKit
#else
import UIKit
#endif

/// Muted, looping video surface with no playback chrome (for round video messages and GIFs).
/// Falls back to the video's still poster while loading or when Reduce Motion is enabled.
struct LoopingMutedVideoView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    let file: Doc.FileInfo
    let vaultId: String
    @State private var poster: PlatformImage?
    @State private var player: AVQueuePlayer?
    @State private var looper: AVPlayerLooper?

    var body: some View {
        ZStack {
            Theme.sunken
            if let poster {
                Image(platform: poster)
                    .resizable()
                    .scaledToFill()
            } else {
                Image(systemName: "film").foregroundStyle(Theme.muted)
            }
            if let player, !reduceMotion {
                PlayerLayerSurface(player: player)
            }
        }
        .clipped()
        .task(id: "\(file.id)|\(reduceMotion)") {
            stopPlayer()
            let pid = file.poster ?? Doc.posterId(file.id)
            poster = await Attachments.shared.thumbnail(pid, pixels: 600, model: model)
            guard !reduceMotion else { return }
            guard let url = await Attachments.shared.fileURL(file.id, name: file.name.isEmpty ? "video.mp4" : file.name, model: model) else { return }
            guard !Task.isCancelled else { return }
            let item = AVPlayerItem(url: url)
            let q = AVQueuePlayer()
            q.isMuted = true
            q.preventsDisplaySleepDuringVideoPlayback = false
            q.actionAtItemEnd = .none
            let l = AVPlayerLooper(player: q, templateItem: item)
            player = q
            looper = l
            q.play()
        }
        .onAppear {
            if !reduceMotion { player?.play() }
        }
        .onDisappear {
            stopPlayer()
        }
    }

    private func stopPlayer() {
        looper?.disableLooping()
        player?.pause()
        player?.removeAllItems()
        looper = nil
        player = nil
    }
}

#if os(macOS)
private struct PlayerLayerSurface: NSViewRepresentable {
    let player: AVPlayer

    final class HostView: NSView {
        let playerLayer = AVPlayerLayer()
        override init(frame: NSRect) {
            super.init(frame: frame)
            playerLayer.videoGravity = .resizeAspectFill
            self.layer = playerLayer
            self.wantsLayer = true
        }
        required init?(coder: NSCoder) { nil }
        override func makeBackingLayer() -> CALayer { playerLayer }
        override func layout() {
            super.layout()
            playerLayer.frame = bounds
        }
    }

    func makeNSView(context: Context) -> HostView {
        let v = HostView()
        v.playerLayer.player = player
        return v
    }

    func updateNSView(_ nsView: HostView, context: Context) {
        if nsView.playerLayer.player !== player {
            nsView.playerLayer.player = player
        }
        nsView.playerLayer.frame = nsView.bounds
    }

    static func dismantleNSView(_ nsView: HostView, coordinator: ()) {
        nsView.playerLayer.player = nil
    }
}
#else
private struct PlayerLayerSurface: UIViewRepresentable {
    let player: AVPlayer

    final class HostView: UIView {
        override class var layerClass: AnyClass { AVPlayerLayer.self }
        var playerLayer: AVPlayerLayer { layer as! AVPlayerLayer }
        override init(frame: CGRect) {
            super.init(frame: frame)
            playerLayer.videoGravity = .resizeAspectFill
        }
        required init?(coder: NSCoder) { nil }
    }

    func makeUIView(context: Context) -> HostView {
        let v = HostView()
        v.playerLayer.player = player
        return v
    }

    func updateUIView(_ uiView: HostView, context: Context) {
        if uiView.playerLayer.player !== player {
            uiView.playerLayer.player = player
        }
    }

    static func dismantleUIView(_ uiView: HostView, coordinator: ()) {
        uiView.playerLayer.player = nil
    }
}
#endif

/// Caches parsed Lottie animations for `.tgs` animated stickers, cleared via `Attachments.shared.forgetTempFiles()`.
@MainActor
final class StickerCache {
    static let shared = StickerCache()
    private let cache: NSCache<NSString, LottieAnimation> = {
        let c = NSCache<NSString, LottieAnimation>()
        c.countLimit = 64
        return c
    }()
    private(set) var generation: UInt64 = 0

    func animation(for id: String) -> LottieAnimation? {
        cache.object(forKey: id as NSString)
    }

    func set(_ animation: LottieAnimation, for id: String) {
        cache.setObject(animation, forKey: id as NSString)
    }

    func clear() {
        generation &+= 1
        cache.removeAllObjects()
    }
}

/// Frameless sticker renderer: draws the still image while loading or with Reduce Motion, and swaps in the looping `.tgs` Lottie animation once ready.
struct StickerMediaView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    let photoId: String
    let facts: PhotoFacts?
    let vaultId: String
    @State private var still: PlatformImage?
    @State private var animation: LottieAnimation?
    @State private var loaded = false

    var body: some View {
        let displayId = Doc.displayPhotoId(photoId, facts: facts)
        Group {
            if let animation, !reduceMotion {
                LottieView(animation: animation)
                    .playing(loopMode: .loop)
                    .resizable()
                    .scaledToFit()
            } else if let still {
                Image(platform: still)
                    .resizable()
                    .scaledToFit()
            } else if loaded {
                Image(systemName: "face.smiling")
                    .font(.largeTitle)
                    .foregroundStyle(Theme.muted)
            } else {
                ProgressView().controlSize(.small)
            }
        }
        .frame(maxWidth: 180, maxHeight: 180)
        .task(id: "\(displayId)|\(facts?.motion?.id ?? "")|\(reduceMotion)") {
            animation = nil
            loaded = false
            if !reduceMotion, let motion = facts?.motion,
               let cached = StickerCache.shared.animation(for: motion.id) {
                animation = cached
                loaded = true
                return
            }
            still = await Attachments.shared.thumbnail(displayId, pixels: 400, model: model)
            if !reduceMotion, let motion = facts?.motion {
                if let cached = StickerCache.shared.animation(for: motion.id) {
                    if !Task.isCancelled { animation = cached }
                } else {
                    let gen = StickerCache.shared.generation
                    if let bytes = await Attachments.shared.data(motion.id, model: model),
                       !Task.isCancelled {
                        let anim: LottieAnimation? = await Task.detached {
                            guard let jsonData = StickerFile.readLottieData(bytes) else { return nil }
                            return try? LottieAnimation.from(data: jsonData)
                        }.value
                        if let anim, !Task.isCancelled, StickerCache.shared.generation == gen {
                            StickerCache.shared.set(anim, for: motion.id)
                            animation = anim
                        }
                    }
                }
            }
            if !Task.isCancelled { loaded = true }
        }
    }
}

/// Balanced aspect-ratio album grid powered by `StreamPhotoLayout.albumLayout`, used inside bubbles and pure media batches.
struct StreamAlbumGrid: View {
    struct Tile: Identifiable {
        let id: String
        let media: Doc.Media
        let facts: PhotoFacts?
        let vaultId: String
        let card: Card
        let selected: Bool
    }

    let tiles: [Tile]
    let extraCount: Int
    let maxWidth: CGFloat
    let onTap: (Tile) -> Void
    let onPick: (Tile) -> Void

    private let gap: CGFloat = 2

    private func ratioOf(_ tile: Tile) -> Double? {
        if let r = PhotoShapes.shared.ratios[tile.media.id], r > 0 { return r }
        if let w = tile.facts?.width, let h = tile.facts?.height, h > 0 { return Double(w) / Double(h) }
        if case .video(let f) = tile.media, let w = f.width, let h = f.height, h > 0 { return w / h }
        return nil
    }

    var body: some View {
        let ratios = tiles.map(ratioOf)
        let layout = StreamPhotoLayout.albumLayout(ratios)
        let targetWidth = min(maxWidth, CGFloat(layout.width))
        let clampedShapes = ratios.map { r -> CGFloat in
            guard let r, r.isFinite, r > 0 else { return 1.0 }
            return CGFloat(StreamPhotoLayout.shownRatio(r))
        }

        VStack(alignment: .leading, spacing: gap) {
            ForEach(Array(layout.rows.enumerated()), id: \.offset) { rowIdx, row in
                let rowShapes = row.map { clampedShapes[$0] }
                AlbumRowLayout(shapes: rowShapes, targetWidth: targetWidth, gap: gap) {
                    ForEach(Array(row.enumerated()), id: \.element) { colIdx, itemIdx in
                        let tile = tiles[itemIdx]
                        let isLastTile = rowIdx == layout.rows.count - 1 && colIdx == row.count - 1
                        tileView(tile, more: isLastTile ? extraCount : 0)
                            .id(tile.id)
                    }
                }
            }
        }
        .frame(maxWidth: targetWidth, alignment: .leading)
    }

    private func tileView(_ tile: Tile, more: Int) -> some View {
        ShapedFill(media: tile.media, facts: tile.facts, vaultId: tile.vaultId, cornerRadius: 0)
            .clipped()
            .overlay {
                if more > 0 {
                    Color.black.opacity(0.45)
                    Text("+\(more)").font(.title3.weight(.bold)).foregroundStyle(.white)
                }
            }
            .overlay {
                if tile.selected {
                    Rectangle().strokeBorder(Theme.accent, lineWidth: 3)
                }
            }
            .contentShape(Rectangle())
            .onTapGesture {
                #if os(macOS)
                if PickKeys.adding { onPick(tile); return }
                #endif
                onTap(tile)
            }
            .modifier(PickOnCommandClick { onPick(tile) })
            .contextMenu {
                EntryMenu(card: tile.card, revealHidden: {})
                Divider()
                PhotoMenu(id: tile.media.id, card: tile.card, places: false)
                PublicLinkMenu(id: tile.media.id, vaultId: tile.vaultId)
            }
    }
}

private struct AlbumRowLayout: Layout {
    let shapes: [CGFloat]
    let targetWidth: CGFloat
    let gap: CGFloat

    private func rowMetrics(proposal: ProposedViewSize) -> (width: CGFloat, height: CGFloat, widths: [CGFloat]) {
        let w = min(targetWidth, proposal.width ?? targetWidth)
        let totalGap = gap * CGFloat(max(0, shapes.count - 1))
        let avail = max(40, w - totalGap)
        let ratioSum = max(0.2, shapes.reduce(0, +))
        let h = max(72, min(320, avail / ratioSum))
        var widths = shapes.map { max(24, avail * ($0 / ratioSum)) }
        let sumW = widths.reduce(0, +)
        if sumW > avail, sumW > 0 {
            let scale = avail / sumW
            widths = widths.map { $0 * scale }
        }
        return (w, h, widths)
    }

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let m = rowMetrics(proposal: proposal)
        return CGSize(width: m.width, height: m.height)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        let m = rowMetrics(proposal: ProposedViewSize(width: bounds.width, height: bounds.height))
        var x = bounds.minX
        for (i, sub) in subviews.enumerated() {
            let tw = i < m.widths.count ? m.widths[i] : 0
            sub.place(at: CGPoint(x: x, y: bounds.minY), proposal: ProposedViewSize(width: tw, height: m.height))
            x += tw + gap
        }
    }
}

/// Centered system event line (space lifecycle events, pin events, or Telegram imported service lines).
struct ServiceLineView: View {
    @Environment(AppModel.self) private var model
    let card: Card

    private var iconName: String {
        switch card.serviceKind {
        case .pinned: "pin.fill"
        case .created: "sparkles"
        case .added: "person.badge.plus"
        case .joined: "person.fill.checkmark"
        case .left: "rectangle.portrait.and.arrow.right"
        case .removed: "person.badge.minus"
        case .renamed: "pencil"
        case nil: "info.circle"
        }
    }

    private var text: String {
        if card.serviceKind == .pinned {
            let who: String
            if let author = card.author {
                who = author.id == model.accountId ? "You" : (author.name.isEmpty ? "Someone" : author.name)
            } else {
                who = "Someone"
            }
            let liveQuote = card.replyTo.flatMap { model.card($0.id) }.flatMap { $0.isEntry && !$0.deleted ? $0.displayTitle : nil }
            return SpaceEvents.pinLine(who: who, quote: liveQuote ?? card.replyTo?.preview)
        }
        return card.displayTitle
    }

    var body: some View {
        let isEvent = SpaceEvents.isEventLine(card.id)
        let targetId: String? = {
            guard card.serviceKind == .pinned, let id = card.replyTo?.id,
                  let target = model.card(id), !target.deleted else { return nil }
            return id
        }()
        let label = HStack(spacing: 5) {
            Image(systemName: iconName)
                .font(.caption2)
                .accessibilityHidden(true)
            Text(text)
                .font(.caption)
                .multilineTextAlignment(.center)
            Text(Date(ms: card.createdAt), format: .dateTime.hour().minute())
                .font(.caption2)
                .opacity(0.75)
        }
        .foregroundStyle(Theme.muted)
        .padding(.vertical, 4)
        .padding(.horizontal, 8)
        .frame(maxWidth: .infinity, alignment: .center)
        .accessibilityElement(children: .combine)

        Group {
            if let targetId {
                Button { model.jump(to: targetId) } label: { label }
                    .buttonStyle(.plain)
                    .help("Jump to pinned message")
            } else {
                label
            }
        }
        .contextMenu {
            if !isEvent {
                EntryMenu(card: card, revealHidden: {})
            }
        }
    }
}
