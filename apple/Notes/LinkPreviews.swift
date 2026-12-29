import NotesKit
import SwiftUI

/// Link previews kept on the device, as the web app's `useLinkPreview`: one kept from before shows at once, however old,
/// as a chat app's does, and past a week (an hour, for a page that gave nothing) is asked for again behind it. A page
/// that now gives nothing keeps the preview it gave, and is asked again in an hour. Links in encrypted vaults are never
/// previewed, so those addresses don't leave the device.
@MainActor
final class LinkPreviews {
    static let shared = LinkPreviews()
    private static let week: TimeInterval = 7 * 86400
    private static let hour: TimeInterval = 3600
    private struct Kept: Codable {
        var preview: LinkPreview?
        var at: Date
    }
    private static let storeKey = AppBuild.kept("linkPreviews")
    private var kept: [String: Kept] = (try? JSONDecoder().decode([String: Kept].self, from: UserDefaults.standard.data(forKey: AppBuild.kept("linkPreviews")) ?? Data())) ?? [:]
    private var asking: Set<String> = []

    /// Clears in-memory previews when a private vault locks (unpersisted private previews stay out of RAM).
    func clearMemory() {
        asking.removeAll()
        kept = (try? JSONDecoder().decode([String: Kept].self, from: UserDefaults.standard.data(forKey: Self.storeKey) ?? Data())) ?? [:]
    }

    /// Resets in-memory previews on account switch or sign-out.
    func reset() {
        asking.removeAll()
        kept.removeAll()
    }

    /// The preview kept for a link, however old, asking nothing of the server: shown at once.
    func kept(_ url: String) -> LinkPreview? { kept[url]?.preview }

    /// The link's preview: the one kept while it's fresh, else asked of the server and kept.
    func preview(_ url: String, api: ServerAPI) async -> LinkPreview? {
        if ShortMediaLink.isHostedURL(url) || ShortMediaLink.isDestructiveURL(url) {
            return nil
        }
        let was = kept[url]
        if let was, Date().timeIntervalSince(was.at) < (was.preview == nil ? Self.hour : Self.week) { return was.preview }
        guard !asking.contains(url) else { return was?.preview }
        asking.insert(url)
        defer { asking.remove(url) }
        // Not reached: what was kept stays, to be asked again next time.
        guard let got = try? await api.unfurl(url) else { return was?.preview }
        let useful = got.title == nil && got.description == nil && got.image == nil ? nil : got
        if useful == nil, let old = was?.preview {
            // Only down for now, maybe: it keeps what it gave, asked again in an hour.
            kept[url] = Kept(preview: old, at: Date().addingTimeInterval(Self.hour - Self.week))
        } else {
            kept[url] = Kept(preview: useful, at: Date())
        }
        if kept.count > 500 {
            kept = Dictionary(uniqueKeysWithValues: kept.sorted { $0.value.at > $1.value.at }.prefix(400).map { ($0.key, $0.value) })
        }
        UserDefaults.standard.set(try? JSONEncoder().encode(kept), forKey: Self.storeKey)
        return kept[url]?.preview
    }
}

/// How link previews show: a card, one line, or not at all; each entry can override the device's setting.
enum LinkStyle: String, CaseIterable { case card, compact, off }

/// An entry's web links under its bubble, as cards or one line each (three at most, the rest counted), by the device's
/// setting or the entry's own. Links in an encrypted vault aren't sent anywhere to preview, so they show their site.
struct BubbleLinks: View {
    @Environment(AppModel.self) private var model
    @AppStorage("linkStyle") private var deviceStyle = LinkStyle.card.rawValue
    let card: Card
    var embedded = false
    /// In the open entry, its short-media links open by themselves, on any page and with link cards off: they stand for photos.
    var opened = false

    static func style(_ card: Card) -> LinkStyle {
        card.payload["preview"]?["links"]?.stringValue.flatMap(LinkStyle.init(rawValue:)) ?? LinkStyle(rawValue: UserDefaults.standard.string(forKey: "linkStyle") ?? "") ?? .card
    }

    static func urls(_ card: Card, model: AppModel) -> [String] {
        BubbleMemo.value(model, card, "links") { Doc.linkUrls(card.content).filter { !Doc.isImageUrl($0) } }
    }

    /// Whether an entry has links to show under it.
    static func has(_ card: Card, model: AppModel) -> Bool { style(card) != .off && !urls(card, model: model).isEmpty }

    var body: some View {
        let style = card.payload["preview"]?["links"]?.stringValue.flatMap(LinkStyle.init(rawValue:)) ?? LinkStyle(rawValue: deviceStyle) ?? .card
        let isPrivateOrEncrypted = model.vault(card.vaultId).map { $0.isEncrypted || $0.isPrivate || $0.hidden } ?? true
        let all = Self.urls(card, model: model)
        let short = opened ? ShortMediaCards.links(in: card, model: model) : []
        let urls = opened ? all.filter { ShortMediaLink.parse($0) == nil } : all
        if !short.isEmpty { ShortMediaCards(card: card, urls: short, previewing: !isPrivateOrEncrypted, autoLoad: true) }
        if style != .off {
            if !opened, urls.prefix(3).contains(where: { ShortMediaLink.parse($0) != nil }) {
                ShortMediaCards(card: card, urls: Array(urls.prefix(3)), previewing: !isPrivateOrEncrypted, compact: style == .compact, embedded: embedded)
            } else {
                ForEach(urls.prefix(3), id: \.self) { url in
                    LinkCard(url: url, compact: style == .compact, previewing: !isPrivateOrEncrypted, embedded: embedded)
                }
            }
            if urls.count > 3 {
                Text("and \(urls.count - 3) more links").font(.caption).foregroundStyle(Theme.muted).padding(.leading, 4)
            }
        }
    }
}

/// An entry's links in order, a lurl.cc or ppt.cc one as what it holds: one password opens them all, and a photo opens
/// in the app's own viewer.
struct ShortMediaCards: View {
    static let most = 12

    let card: Card
    let urls: [String]
    let previewing: Bool
    var compact = false
    var embedded = false
    var autoLoad = false
    @State private var group = ShortMediaGroupCoordinator()
    @State private var pressed: FeedPhotoPress?

    /// Every one on any of the entry's pages, once each.
    static func links(in card: Card, model: AppModel) -> [String] {
        BubbleMemo.value(model, card, "short-media") {
            var seen = Set<String>()
            let all = ([card.content] + card.morePages).flatMap { Doc.linkUrls($0) }
            return Array(all.filter { ShortMediaLink.parse($0).map { seen.insert($0.canonicalUrl).inserted } ?? false }.prefix(most))
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            ForEach(urls, id: \.self) { url in
                if let link = ShortMediaLink.parse(url) {
                    ShortMediaLinkCardView(
                        link: link, allowServerPreview: previewing, postCreatedAt: card.createdAt, compact: embedded,
                        autoLoad: autoLoad, group: group, onTapImage: { pressed = $0 }
                    )
                } else {
                    LinkCard(url: url, compact: compact, previewing: previewing, embedded: embedded)
                }
            }
        }
        .feedPhotoViewer($pressed, card: card, proxy: previewing)
    }
}

/// A link as a card opening in the browser, as the web app's `LinkCard`: the page's own title, description and image
/// when it can be previewed, or else its site and path. With `address`, its whole address shows under it, as the Links
/// page has it.
struct LinkCard: View {
    @Environment(AppModel.self) private var model
    @Environment(\.openURL) private var openURL
    let url: String
    var compact = false
    var previewing = true
    var address = false
    /// Inside a bubble, draws a left accent bar instead of an outer bordered card.
    var embedded = false
    /// On the Links page, stretches across the full reading column instead of capping at bubble width.
    var fullWidth = false
    /// In a feed post's text, the same height waiting, loaded, or with only the site and path, so nothing moves.
    var inPost = false
    #if os(iOS)
    @ScaledMetric private var inPostHeight: CGFloat = 68
    #else
    private let inPostHeight: CGFloat = 68
    #endif
    /// What the server said this time; until then, what was kept from before shows at once, however old.
    @State private var fetched: LinkPreview?
    private var shortMedia: ParsedShortMediaLink? { ShortMediaLink.parse(url) }
    private var canPreview: Bool {
        previewing
            && shortMedia == nil
            && !ShortMediaLink.isHostedURL(url)
            && !ShortMediaLink.isDestructiveURL(url)
    }
    private var preview: LinkPreview? {
        guard canPreview else { return nil }
        guard let got = fetched ?? LinkPreviews.shared.kept(url) else { return nil }
        // The site's sign-in page isn't what was linked.
        return LinkAddress.isLoginWall(asked: url, got: got.url, title: got.title) ? nil : got
    }

    private var path: String {
        guard let u = URL(string: url) else { return "" }
        var p = (u.path(percentEncoded: false) + (u.query.map { "?" + $0 } ?? ""))
        if p.hasSuffix("/") { p.removeLast() }
        return p
    }

    var body: some View {
        if let shortMedia {
            ShortMediaLinkCardView(
                link: shortMedia,
                allowServerPreview: previewing,
                compact: true,
                autoLoad: false
            )
            .frame(maxWidth: (embedded || fullWidth) ? .infinity : 440, alignment: .leading)
        } else {
            standardLinkBody
        }
    }

    private var standardLinkBody: some View {
        Button { if let u = URL(string: url) { openURL(u) } } label: {
            if compact {
                HStack(spacing: 6) {
                    Image(systemName: "link").imageScale(.small)
                    Text(preview?.title ?? (path.isEmpty ? Doc.siteName(url) : Doc.siteName(url) + path)).foregroundStyle(Theme.text).fontWeight(.medium).lineLimit(1)
                    if preview?.title != nil { Text(preview?.site ?? Doc.siteName(url)).font(.caption).lineLimit(1) }
                }
                .font(.footnote)
                .foregroundStyle(Theme.muted)
                .padding(.horizontal, 10).padding(.vertical, 3)
                .background(Capsule().fill(Theme.surface)).overlay(Capsule().stroke(Theme.line))
            } else {
                let rich = preview?.title != nil
                let imageSide: CGFloat = inPost ? 52 : 64
                HStack(alignment: rich && !inPost ? .top : .center, spacing: inPost ? 12 : 10) {
                    if let image = preview?.image.flatMap({ ShortMediaLink.isDestructiveURL($0) ? nil : URL(string: $0) }) {
                        AsyncImage(url: image) { $0.resizable().scaledToFill() } placeholder: { Theme.sunken }
                            .frame(width: imageSide, height: imageSide).clipShape(RoundedRectangle(cornerRadius: 8))
                    } else {
                        Image(systemName: "link").frame(width: inPost ? imageSide : 28, height: inPost ? imageSide : 28)
                            .background(RoundedRectangle(cornerRadius: 8).fill(Theme.sunken)).foregroundStyle(Theme.muted)
                    }
                    VStack(alignment: .leading, spacing: 1) {
                        if let t = preview?.title { Text(t).font(.subheadline.weight(.semibold)).lineLimit(inPost && preview?.description != nil ? 1 : 2).foregroundStyle(Theme.text) }
                        if let d = preview?.description { Text(d).font(.caption).foregroundStyle(Theme.muted).lineLimit(inPost ? 1 : 2) }
                        if !address || !rich {
                            Text(preview?.site ?? Doc.siteName(url))
                                .font(rich ? .caption2.weight(.medium) : .footnote.weight(.semibold))
                                .foregroundStyle(rich ? Theme.muted : Theme.text)
                        }
                        if address {
                            Text(url.removingPercentEncoding ?? url).font(.caption).foregroundStyle(Theme.accent).lineLimit(2)
                        } else if !path.isEmpty && !rich {
                            Text(path).font(.caption).foregroundStyle(Theme.muted).lineLimit(1).truncationMode(.tail)
                        }
                    }
                    .multilineTextAlignment(.leading)
                    if fullWidth {
                        Spacer(minLength: 8)
                        Image(systemName: "arrow.up.right")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(Theme.muted.opacity(0.75))
                            .padding(.trailing, 4)
                    }
                }
                .padding(EdgeInsets(
                    top: rich ? 8 : 7,
                    leading: embedded ? (rich ? 11 : 12) : (rich ? 8 : 9),
                    bottom: rich ? 8 : 7,
                    trailing: rich ? 8 : 12
                ))
                .frame(maxWidth: (embedded || fullWidth || inPost) ? .infinity : 440, alignment: .leading)
                .fixedSize(horizontal: false, vertical: !inPost)
                .frame(height: inPost ? max(68, inPostHeight) : nil)
                .clipped()
                .contentShape(Rectangle())
                .background(RoundedRectangle(cornerRadius: embedded ? 8 : 12).fill(embedded ? Theme.sunken.opacity(0.6) : Theme.surface))
                .overlay(alignment: .leading) {
                    if embedded {
                        RoundedRectangle(cornerRadius: 1.5).fill(Theme.accent).frame(width: 3).padding(.vertical, 3)
                    }
                }
                .overlay {
                    if !embedded {
                        RoundedRectangle(cornerRadius: 12).stroke(Theme.line)
                    }
                }
            }
        }
        .buttonStyle(.plain)
        .contextMenu {
            Button("Open link") { if let u = URL(string: url) { openURL(u) } }
            Button("Copy link address") { Clipboard.copy(url) }
        }
        .task(id: url) {
            fetched = nil
            if canPreview { fetched = await LinkPreviews.shared.preview(url, api: model.api) }
        }
    }
}
