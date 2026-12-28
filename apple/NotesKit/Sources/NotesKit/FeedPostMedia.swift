import Foundation

/// A feed post's links as cards in the list, and its photos to save, as the web's `feedPostMedia.ts`.
public enum FeedPostMedia {
    /// How many of a post's links show as cards under its text.
    public static let maxLinkCards = 3
    private static let maxArchived = 60

    /// One key for the addresses of one page, or of one shared photo.
    static func linkCardKey(_ url: String) -> String {
        ShortMediaLink.parse(url).map { "sm:\($0.canonicalUrl)" } ?? LinkAddress.sameLinkKey(url) ?? url
    }

    private static func pictureSet(_ images: [String]) -> Set<String> {
        Set(images.map { PttFeeds.normalizeImageURL($0)?.absoluteString ?? $0 })
    }

    /// A photo's address as it's fetched and kept, or nil for one that isn't a photo's.
    private static func canonical(_ raw: String, _ pictures: Set<String>) -> String? {
        guard ShortMediaLink.parse(raw) == nil, !ShortMediaLink.isHostedURL(raw) else { return nil }
        return FeedDisplay.resolveInlineImageUrl(raw, feedImageSet: pictures) ?? FeedDisplay.cleanPublicHttpUrl(raw)
    }

    /// A post's links to show as cards, one page once however its address was shared. Its photos aren't among them, as
    /// they show as photos, nor are links that delete what they're to.
    public static func linksToCard(title: String, content: JSONValue, feed: CardFeedSource?) -> [String] {
        let pictures = pictureSet((feed?.images ?? []) + (feed?.archivedImages ?? []))
        let shown = Set(pictures.map(FeedDisplay.feedImageDedupeKey))
        var seen = Set<String>()
        let inTitle = Doc.splitLinks(title).compactMap(\.href).filter { ShortMediaLink.parse($0) != nil }
        return (inTitle + Doc.linkUrls(content)).filter { url in
            if ShortMediaLink.isDestructiveURL(url) { return false }
            if !shown.isEmpty, let image = FeedDisplay.resolveInlineImageUrl(url, feedImageSet: pictures),
               shown.contains(FeedDisplay.feedImageDedupeKey(image)) { return false }
            return seen.insert(linkCardKey(url)).inserted
        }
    }

    /// Whether a line is only addresses that have their cards, so it needn't be written as well.
    static func isOnlyCardedLinks(_ line: String, keys: Set<String>) -> Bool {
        guard !keys.isEmpty else { return false }
        let bare = line.trimmingCharacters(in: .whitespaces).replacing(/^(?:[•☐☑]|\d+\.)\s+/, with: "")
        let parts = Doc.splitLinks(bare)
        return parts.contains { $0.href != nil } && parts.allSatisfy { part in
            part.href.map { keys.contains(linkCardKey($0)) } ?? (part.text.wholeMatch(of: /[\s.。,，;；!！]*/) != nil)
        }
    }

    /// A preview without the lines that are only addresses shown as `cards` under it.
    public static func excerpt(_ text: String, without cards: [String]) -> String {
        let keys = Set(cards.map(linkCardKey))
        return text.components(separatedBy: "\n").filter { !isOnlyCardedLinks($0, keys: keys) }
            .joined(separator: "\n").replacing(/\n{3,}/, with: "\n\n").trimmingCharacters(in: .whitespacesAndNewlines)
    }

    /// A post's photos that are still only on their site: those in its text first, then the rest.
    public static func photoUrls(content: JSONValue, feed: CardFeedSource) -> [String] {
        let pictures = pictureSet(feed.images)
        let saved = Set(feed.archivedImages.flatMap { [$0, canonical($0, pictures) ?? $0] }.map(FeedDisplay.feedImageDedupeKey))
        var seen = Set<String>()
        var out: [String] = []
        func add(_ url: String?) {
            guard let url else { return }
            let key = FeedDisplay.feedImageDedupeKey(url)
            if !saved.contains(key), seen.insert(key).inserted { out.append(url) }
        }
        func walk(_ node: JSONValue) {
            if node["type"]?.stringValue == "image", let src = node["attrs"]?["src"]?.stringValue { add(canonical(src, pictures)) }
            if node["type"]?.stringValue == "text" {
                let hrefs = FeedLinks.linkHref(node).map { [$0] } ?? Doc.splitLinks(node["text"]?.stringValue ?? "").compactMap(\.href)
                for href in hrefs { add(FeedDisplay.resolveInlineImageUrl(href, feedImageSet: pictures)) }
            }
            node["content"]?.arrayValue?.forEach(walk)
        }
        walk(content)
        for image in feed.images { add(canonical(image, pictures)) }
        return out
    }

    /// A post's text and source once photos of it (`savedUrls`) are saved: they're at its top as the entry's own
    /// (`nodes`), and no longer among those shown from their site. `feed` is as stored, so what this app doesn't know stays.
    public static func withSavedPhotos(
        content: JSONValue, feed: JSONValue, nodes: [JSONValue], savedUrls: [String]
    ) -> (content: JSONValue, feed: JSONValue) {
        let blocks = (content["content"]?.arrayValue ?? []).filter {
            $0["type"]?.stringValue != "paragraph" || $0["content"]?.arrayValue?.isEmpty == false
        }
        let doc: JSONValue = ["type": "doc", "content": .array(nodes + (blocks.isEmpty ? [["type": "paragraph"]] : blocks))]
        guard var next = feed.objectValue else { return (doc, feed) }
        let images = (next["images"]?.arrayValue ?? []).compactMap(\.stringValue)
        let pictures = pictureSet(images)
        let saved = Set(savedUrls)
        let left = images.filter { !saved.contains($0) && !saved.contains(canonical($0, pictures) ?? $0) }
        var archived = (next["archivedImages"]?.arrayValue ?? []).compactMap(\.stringValue)
        for url in savedUrls.map({ canonical($0, pictures) ?? $0 }) where !archived.contains(url) { archived.append(url) }
        next["images"] = left.isEmpty ? nil : .array(left.map(JSONValue.string))
        next["archivedImages"] = archived.isEmpty ? nil : .array(archived.suffix(maxArchived).map(JSONValue.string))
        return (doc, .object(next))
    }
}
