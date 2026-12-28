import NotesKit
import SwiftUI

/// A photo pressed in a feed post, and those it's paged with: a comment's or a link's own, or nil for all of the post's.
struct FeedPhotoPress: Equatable {
    let url: String
    var among: [String]? = nil
}

/// Feed posts' photos, still on their site, shown by address.
@MainActor
enum FeedPhotos {
    nonisolated static func isWeb(_ id: String) -> Bool { id.hasPrefix("https://") || id.hasPrefix("http://") }

    /// One, `pixels` on its longest side at most; through our server only where `proxy` allows it.
    static func image(_ url: String, pixels: Int = PttCommentThumbLoader.thumbPixels, proxy: Bool, model: AppModel) async -> CGImage? {
        guard !ShortMediaLink.isDestructiveURL(url), let clean = FeedDisplay.cleanPublicHttpUrl(url) else { return nil }
        let api = proxy && !model.viewOnly ? model.api : nil
        for candidate in [clean] + FeedDisplay.dcardMegapxFallbackUrls(clean) {
            guard !Task.isCancelled, let address = URL(string: candidate) else { return nil }
            if let loaded = await PttCommentThumbLoader.shared.load(url: address, proxyAPI: api, pixels: pixels) { return loaded }
        }
        return nil
    }

    /// The viewer over the photos of a post, its saved ones first, or of one comment, as the web's `FeedPhotoLightbox`.
    static func viewer(_ press: FeedPhotoPress, card: Card, proxy: Bool) -> ViewerRequest {
        let urls = press.among ?? card.feed.map { FeedPostMedia.photoUrls(content: card.content, feed: $0) } ?? []
        let key = FeedDisplay.feedImageDedupeKey(press.url)
        let pressed = urls.first { $0 == press.url } ?? urls.first { FeedDisplay.feedImageDedupeKey($0) == key }
        let saved = press.among == nil && pressed != nil ? Doc.photoIds(card.content) : []
        return ViewerRequest(
            media: (saved + (pressed == nil ? [press.url] : urls)).map { .photo($0) }, start: pressed ?? press.url, vaultId: card.vaultId,
            feedPost: press.among == nil ? card.id : nil, proxy: proxy
        )
    }
}

private struct FeedPhotoViewerPresenter: ViewModifier {
    @Environment(WindowState.self) private var window
    @Binding var press: FeedPhotoPress?
    let card: Card?
    let proxy: Bool
    @State private var showing: ViewerRequest?

    func body(content: Content) -> some View {
        content
            .onChange(of: press) { _, pressed in
                guard let pressed else { return }
                press = nil
                guard let card else { return }
                let request = FeedPhotos.viewer(pressed, card: card, proxy: proxy)
                #if os(macOS)
                window.viewer = request
                #else
                showing = request
                #endif
            }
            #if !os(macOS)
            // Its own, as an open post is a sheet, which the window's viewer can't come over.
            .fullScreenCover(item: $showing) { request in
                MediaViewer(request: request) { showing = nil }.presentationBackground(.black)
            }
            #endif
    }
}

extension View {
    /// Opens the app's photo viewer over a post as one of its photos is pressed.
    func feedPhotoViewer(_ press: Binding<FeedPhotoPress?>, card: Card?, proxy: Bool) -> some View {
        modifier(FeedPhotoViewerPresenter(press: press, card: card, proxy: proxy))
    }
}

extension PlatformImage {
    convenience init(whole image: CGImage) {
        #if os(macOS)
        self.init(cgImage: image, size: NSSize(width: image.width, height: image.height))
        #else
        self.init(cgImage: image)
        #endif
    }
}
