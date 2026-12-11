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
            let pid = file.poster ?? Doc.posterId(file.id)
            poster = await Attachments.shared.thumbnail(pid, pixels: 600, model: model)
            guard !reduceMotion else {
                stopPlayer()
                return
            }
            guard let url = await Attachments.shared.fileURL(file.id, name: file.name.isEmpty ? "video.mp4" : file.name, model: model) else { return }
            guard !Task.isCancelled else { return }
            let item = AVPlayerItem(url: url)
            let q = AVQueuePlayer()
            q.isMuted = true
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
            player?.pause()
        }
    }

    private func stopPlayer() {
        player?.pause()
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
            wantsLayer = true
            playerLayer.videoGravity = .resizeAspectFill
            layer?.addSublayer(playerLayer)
        }
        required init?(coder: NSCoder) { nil }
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
}
#endif

/// Frameless sticker renderer: draws the still image immediately and overlays the looping `.tgs` Lottie
/// animation when present and Reduce Motion is off.
struct StickerMediaView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    let photoId: String
    let facts: PhotoFacts?
    let vaultId: String
    @State private var still: PlatformImage?
    @State private var animation: LottieAnimation?

    var body: some View {
        let displayId = Doc.displayPhotoId(photoId, facts: facts)
        ZStack {
            if let still {
                Image(platform: still)
                    .resizable()
                    .scaledToFit()
            } else {
                ProgressView().controlSize(.small)
            }
            if let animation, !reduceMotion {
                LottieView(animation: animation)
                    .playing(loopMode: .loop)
                    .resizable()
                    .scaledToFit()
            }
        }
        .frame(maxWidth: 180, maxHeight: 180)
        .task(id: "\(displayId)|\(facts?.motion?.id ?? "")|\(reduceMotion)") {
            still = await Attachments.shared.thumbnail(displayId, pixels: 400, model: model)
            guard !reduceMotion, let motion = facts?.motion else {
                animation = nil
                return
            }
            guard let bytes = await Attachments.shared.data(motion.id, model: model) else { return }
            guard !Task.isCancelled else { return }
            let anim: LottieAnimation? = await Task.detached {
                guard let json = StickerFile.readLottieJSON(bytes),
                      let jsonData = json.data(using: .utf8) else { return nil }
                return try? LottieAnimation.from(data: jsonData)
            }.value
            if !Task.isCancelled {
                animation = anim
            }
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
                let rowRatio = max(0.2, CGFloat(layout.ratios[rowIdx]))
                let totalGap = gap * CGFloat(max(0, row.count - 1))
                let availWidth = max(40, targetWidth - totalGap)
                let rowHeight = max(72, min(320, availWidth / rowRatio))
                HStack(spacing: gap) {
                    ForEach(Array(row.enumerated()), id: \.offset) { colIdx, itemIdx in
                        let tile = tiles[itemIdx]
                        let isLastTile = rowIdx == layout.rows.count - 1 && colIdx == row.count - 1
                        let tileWidth = max(32, availWidth * (clampedShapes[itemIdx] / rowRatio))
                        tileView(tile, width: tileWidth, height: rowHeight, more: isLastTile ? extraCount : 0)
                    }
                }
            }
        }
        .frame(width: targetWidth, alignment: .leading)
    }

    private func tileView(_ tile: Tile, width: CGFloat, height: CGFloat, more: Int) -> some View {
        ShapedFill(media: tile.media, facts: tile.facts, vaultId: tile.vaultId, cornerRadius: 0)
            .frame(width: width, height: height)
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
            .onTapGesture { onTap(tile) }
            .modifier(PickOnCommandClick { onPick(tile) })
            .contextMenu {
                EntryMenu(card: tile.card, revealHidden: {})
                Divider()
                PhotoMenu(id: tile.media.id, card: tile.card, places: false)
                PublicLinkMenu(id: tile.media.id, vaultId: tile.vaultId)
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
        let targetId = card.serviceKind == .pinned ? card.replyTo?.id : nil
        let label = HStack(spacing: 5) {
            Image(systemName: iconName)
                .font(.system(size: 11))
            Text(text)
                .font(.system(size: 12))
                .multilineTextAlignment(.center)
            Text(Date(ms: card.createdAt), format: .dateTime.hour().minute())
                .font(.system(size: 10))
                .opacity(0.75)
        }
        .foregroundStyle(Theme.muted)
        .padding(.vertical, 4)
        .padding(.horizontal, 8)
        .frame(maxWidth: .infinity, alignment: .center)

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
