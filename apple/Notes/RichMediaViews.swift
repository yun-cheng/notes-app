import AVFoundation
import Lottie
import NotesKit
import SwiftUI

#if os(macOS)
import AppKit
#else
import UIKit
#endif

/// Chrome-free muted looping video for round videos and GIFs, showing the still poster while loading or under Reduce Motion.
struct LoopingMutedVideoView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    let file: Doc.FileInfo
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

@MainActor
final class StickerCache {
    static let shared = StickerCache()
    private let cache: NSCache<NSString, LottieAnimation> = {
        let c = NSCache<NSString, LottieAnimation>()
        c.countLimit = 64
        return c
    }()
    // Prevents in-flight sticker decodes from repopulating the cache after a vault lock or sign-out.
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

/// Frameless sticker view that shows the still image until the `.tgs` Lottie animation is ready (or under Reduce Motion),
/// pausing playback when the window/app loses focus.
struct StickerMediaView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.scenePhase) private var scenePhase
    #if os(macOS)
    @Environment(\.controlActiveState) private var controlActiveState
    #endif
    let photoId: String
    let facts: PhotoFacts?
    @State private var still: PlatformImage?
    @State private var animation: LottieAnimation?
    @State private var loaded = false

    private var animationsActive: Bool {
        #if os(macOS)
        scenePhase == .active && controlActiveState != .inactive
        #else
        scenePhase == .active
        #endif
    }

    var body: some View {
        let displayId = Doc.displayPhotoId(photoId, facts: facts)
        Group {
            if let animation, !reduceMotion {
                LottieView(animation: animation)
                    .playbackMode(animationsActive ? .playing(.fromProgress(0, toProgress: 1, loopMode: .loop)) : .paused)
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
        .task(id: "\(displayId)|\(stickerAnimation?.id ?? "")|\(reduceMotion)") {
            animation = nil
            loaded = false
            let motion = reduceMotion ? nil : stickerAnimation
            if let motion, let cached = StickerCache.shared.animation(for: motion.id) {
                animation = cached
                loaded = true
                return
            }
            still = await Attachments.shared.thumbnail(displayId, pixels: 400, model: model)
            if let motion, let anim = await loadAnimation(motion), !Task.isCancelled {
                animation = anim
            }
            if !Task.isCancelled { loaded = true }
        }
    }

    /// The sticker's `.tgs` file; stickers keep it in `motion`, which is a Live Photo clip for other photos.
    private var stickerAnimation: PhotoMotion? {
        facts?.look == .sticker ? facts?.motion : nil
    }

    /// The decoded animation from the cache, or decoded off the main actor and cached.
    private func loadAnimation(_ motion: PhotoMotion) async -> LottieAnimation? {
        // Checked again: another view may have cached it while the still loaded.
        if let cached = StickerCache.shared.animation(for: motion.id) { return cached }
        let gen = StickerCache.shared.generation
        guard let bytes = await Attachments.shared.data(motion.id, model: model), !Task.isCancelled else { return nil }
        let anim: LottieAnimation? = await Task.detached {
            guard let jsonData = StickerFile.readLottieData(bytes) else { return nil }
            return try? LottieAnimation.from(data: jsonData)
        }.value
        guard let anim, !Task.isCancelled, StickerCache.shared.generation == gen else { return nil }
        StickerCache.shared.set(anim, for: motion.id)
        return anim
    }
}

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

    private struct AlbumRow: Identifiable {
        let id: String
        let tiles: [Tile]
        let shapes: [CGFloat]
    }

    private let gap: CGFloat = 2

    var body: some View {
        let ratios = tiles.map { PhotoShapes.ratio(for: $0.media, facts: $0.facts) }
        let layout = StreamPhotoLayout.albumLayout(ratios)
        let targetWidth = min(maxWidth, CGFloat(layout.width))
        let clampedShapes = ratios.map { r -> CGFloat in
            guard let r, r.isFinite, r > 0 else { return 1.0 }
            return CGFloat(StreamPhotoLayout.shownRatio(r))
        }
        let albumRows: [AlbumRow] = layout.rows.compactMap { row in
            let validIndices = row.filter { tiles.indices.contains($0) && clampedShapes.indices.contains($0) }
            guard !validIndices.isEmpty else { return nil }
            let rowTiles = validIndices.map { tiles[$0] }
            let rowShapes = validIndices.map { clampedShapes[$0] }
            return AlbumRow(
                id: rowTiles.map(\.id).joined(separator: "|"),
                tiles: rowTiles,
                shapes: rowShapes
            )
        }
        let lastRowId = albumRows.last?.id
        let lastTileId = albumRows.last?.tiles.last?.id

        VStack(alignment: .leading, spacing: gap) {
            ForEach(albumRows) { row in
                let isLastRow = row.id == lastRowId
                AlbumRowLayout(shapes: row.shapes, targetWidth: targetWidth, gap: gap) {
                    ForEach(row.tiles) { tile in
                        let isLastTile = isLastRow && tile.id == lastTileId
                        tileView(tile, more: isLastTile ? extraCount : 0)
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
            .spokenButton(tile.media.spokenName(tile.facts) + (more > 0 ? ", and \(more) more" : ""), picked: tile.selected)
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

/// Centered system event line for space lifecycle events, pins, and Telegram service messages.
struct ServiceLineView: View {
    @Environment(AppModel.self) private var model
    @Environment(WindowState.self) private var window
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
                Button { window.jump(to: targetId) } label: { label }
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
