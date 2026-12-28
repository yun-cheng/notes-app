import Foundation

/// Which of a feed post's links show as cards, and where. Mirrors the link part of the web's `FeedReaderBody.tsx`.
public enum FeedLinks {
    /// How many of a post's links become cards; the rest stay as they were written.
    public static let maxCards = 4

    /// A page the server may be asked to preview: public, on the usual port, and not short media.
    public static func isPreviewable(_ raw: String) -> Bool {
        guard let clean = FeedDisplay.cleanPublicHttpUrl(raw), clean.count <= 2048, let url = URL(string: clean),
              LinkAddress.port(url) == nil,
              !ShortMediaLink.isHostedURL(clean), !ShortMediaLink.isDestructiveURL(clean) else { return false }
        // Benchmarking and ORCHID ranges, which the server refuses.
        let host = (url.host() ?? "").lowercased()
        return host.firstMatch(of: /^\[?2001:0{0,3}(?:2:|1[0-9a-f]:|2[0-9a-f]:)/) == nil
    }

    /// Whether a link shows where it was written as a photo, YouTube, a quoted post or short media, not by its address.
    public static func showsInPlace(_ raw: String, feedImageSet: Set<String> = [], quotedIds: Set<String> = []) -> Bool {
        FeedDisplay.resolveInlineImageUrl(raw, feedImageSet: feedImageSet) != nil
            || FeedDisplay.parseYouTubeEmbed(raw) != nil
            || ShortMediaLink.parse(raw) != nil
            || DcardFeeds.parsePostURL(raw).map { quotedIds.contains($0.postId) } == true
    }

    /// The key (`LinkAddress.sameLinkKey`) of a link to show as a card, or nil for one that shows as something else,
    /// can't be previewed, or is to the post itself.
    public static func cardKey(_ raw: String, feedImageSet: Set<String> = [], quotedIds: Set<String> = [], selfUrl: String? = nil) -> String? {
        guard !raw.isEmpty, !showsInPlace(raw, feedImageSet: feedImageSet, quotedIds: quotedIds), isPreviewable(raw),
              let key = LinkAddress.sameLinkKey(raw) else { return nil }
        guard let selfUrl else { return key }
        if key == LinkAddress.sameLinkKey(selfUrl) { return nil }
        if let id = DcardFeeds.parsePostURL(raw)?.postId, id == DcardFeeds.parsePostURL(selfUrl)?.postId { return nil }
        return key
    }

    /// What to do with an address at the end of a line: take it out, for its card to show in its place; pass over it, as
    /// it shows as something else; or leave it, and those before it, in the text.
    public enum LineEnd: Sendable { case take, pass, leave }

    private static let afterAddress = Set(" \t\u{3000}.。,，;；!！")

    /// Text without what may follow an address at the end of a line and go with it. Nil after "…" or "..", as that
    /// address was cut short. A bracket stays: its other half is before the address.
    private static func untilAddress(_ text: String) -> String? {
        var kept = text[...]
        while let last = kept.last, afterAddress.contains(last) { kept.removeLast() }
        let after = text[kept.endIndex...]
        return after.hasPrefix("..") || kept.last == "…" ? nil : String(kept)
    }

    /// An address as written, and not a link with words of its own. Sites cut a long one short with "…".
    private static func isWrittenAddress(_ label: String, _ href: String) -> Bool {
        func bare(_ raw: String) -> String {
            let plain = raw.trimmingCharacters(in: .whitespacesAndNewlines)
                .replacing(/^(?i)https?:\/\//, with: "").replacing(/^(?i)www\./, with: "").lowercased()
            return plain.removingPercentEncoding ?? plain
        }
        let written = bare(label).replacing(/(?:…|\.{3})$/, with: "")
        if label.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { return true }
        return written.contains { $0 == "." || $0 == "/" } && bare(href).hasPrefix(written)
    }

    private static func text(_ node: JSONValue) -> String? {
        node["type"]?.stringValue == "text" ? node["text"]?.stringValue ?? "" : nil
    }

    public static func linkHref(_ node: JSONValue) -> String? {
        node["marks"]?.arrayValue?.first { $0["type"]?.stringValue == "link" }?["attrs"]?["href"]?.stringValue
    }

    /// What says nothing on a line once its address is gone: a quote's colon, an arrow, a bullet.
    private static let marksOnly = CharacterSet.whitespacesAndNewlines.union(CharacterSet(charactersIn: "\u{FEFF}:：>＞→➜※|｜•‧·*–—-"))
    private static func isMarksOnly(_ text: String) -> Bool { text.unicodeScalars.allSatisfy(marksOnly.contains) }

    /// Whether a line says something besides addresses.
    private static func hasWords(_ line: [JSONValue]) -> Bool {
        line.contains { node in
            guard let text = text(node) else { return true }
            if let href = linkHref(node) { return !isWrittenAddress(text, href) }
            return Doc.splitLinks(text).contains { $0.href == nil && !isMarksOnly($0.text) }
        }
    }

    /// Takes the addresses at the end of a line out of it. One with words after it, or words for its label, is part of a
    /// sentence and stays. `decide` is told whether the line says something besides.
    public static func takeLineEndLinks(_ line: [JSONValue], decide: (_ url: String, _ withWords: Bool) -> LineEnd) -> [JSONValue] {
        func with(_ node: JSONValue, text: String) -> JSONValue {
            var obj = node.objectValue ?? [:]
            obj["text"] = .string(text)
            return .object(obj)
        }
        var kept = line, at = line, passed: [JSONValue] = [], taken = false
        while let last = at.last, let written = text(last),
              last["marks"]?.arrayValue?.contains(where: { $0["type"]?.stringValue == "code" }) != true {
            var before = Array(at.dropLast())
            let url: String, itself: JSONValue
            if let href = linkHref(last) {
                guard !written.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty, isWrittenAddress(written, href) else { break }
                (url, itself) = (href, last)
            } else {
                guard let text = untilAddress(written) else { break }
                if text.isEmpty {
                    at = before
                    continue
                }
                guard let end = Doc.splitLinks(text).last, let href = end.href else { break }
                let head = String(text.dropLast(end.text.count))
                if !head.isEmpty { before.append(with(last, text: head)) }
                (url, itself) = (href, with(last, text: end.text))
            }
            let what = decide(url, hasWords(before))
            if what == .leave { break }
            if what == .pass {
                passed.insert(itself, at: 0)
            } else {
                kept = before + passed
                taken = true
            }
            at = before
        }
        let saysNothing = kept.allSatisfy { node in linkHref(node) == nil && text(node).map(isMarksOnly) == true }
        return taken && saysNothing ? [] : kept
    }

    /// Columns a line of a BBS post has when it was likely cut at the margin (80, less what quoting and long words leave).
    private static let fullLine = 70

    public static func plainText(_ line: [JSONValue]) -> String { line.map { text($0) ?? "\u{FFFC}" }.joined() }

    /// Whether the BBS cut the address ending this line at its margin, the rest of it starting the next: alone, it would
    /// open the wrong page.
    public static func isCutAtMargin(_ line: [JSONValue], next: [JSONValue]?) -> Bool {
        guard let next else { return false }
        let written = plainText(line).replacing(/\s+$/, with: "")
        return PttReflow.displayWidth(written) >= fullLine
            && plainText(next).firstMatch(of: /^(?!(?i:https?:)|--|[=_*]{3})[A-Za-z0-9_~!$&'()*+,;=:@%\/?#.\-]/) != nil
    }
}

/// Which links of one post became cards, as it's read from its top: each shows once.
public struct FeedLinkPlacer {
    private let feedImageSet: Set<String>
    private let quotedIds: Set<String>
    private let selfUrl: String?
    private let isPtt: Bool
    private var cardsLeft: Int
    /// Links shown so far, as cards or in the text.
    private var seen: Set<String> = []
    /// The line before ends in a colon, naming what comes next.
    private var afterColon = false

    public init(feed: CardFeedSource, cardsAllowed: Bool) {
        feedImageSet = Set(feed.images)
        quotedIds = Set(feed.dcardQuotedPosts.map(\.postId))
        selfUrl = feed.url
        isPtt = feed.platform.lowercased() == "ptt"
        cardsLeft = cardsAllowed ? FeedLinks.maxCards : 0
    }

    private func cardKey(_ url: String) -> String? {
        FeedLinks.cardKey(url, feedImageSet: feedImageSet, quotedIds: quotedIds, selfUrl: selfUrl)
    }

    /// The line without the addresses that show as cards after it, and those cards' addresses.
    public mutating func place(_ written: [JSONValue], next: [JSONValue]?) -> (line: [JSONValue], cards: [String]) {
        var cards: [String] = [], onThisLine = Set<String>(), atLineEnd = true
        let line = FeedLinks.takeLineEndLinks(written) { url, withWords in
            guard let key = cardKey(url) else {
                return FeedLinks.showsInPlace(url, feedImageSet: feedImageSet, quotedIds: quotedIds) ? .pass : .leave
            }
            if isPtt && atLineEnd && FeedLinks.isCutAtMargin(written, next: next) { return .leave }
            atLineEnd = false
            // Once each: one written again, or added at the end by its source, goes. Not from after words that name it.
            if seen.contains(key) { return (withWords || afterColon) && !onThisLine.contains(key) ? .leave : .take }
            if cardsLeft == 0 { return .leave }
            onThisLine.insert(key)
            seen.insert(key)
            cardsLeft -= 1
            cards.insert(url, at: 0)
            return .take
        }
        noteLinks(in: line)
        let said = FeedLinks.plainText(line).trimmingCharacters(in: .whitespacesAndNewlines)
        if !said.isEmpty || !cards.isEmpty { afterColon = cards.isEmpty && (said.hasSuffix(":") || said.hasSuffix("：")) }
        return (line, cards)
    }

    /// The links that stay in the text, not to show again on their own below.
    public mutating func noteLinks(in line: [JSONValue]) {
        for node in line where node["type"]?.stringValue == "text" {
            let text = node["text"]?.stringValue ?? ""
            if let href = FeedLinks.linkHref(node) {
                // Not one whose label shows nothing: written again, it's the first anyone sees.
                let visible = text.unicodeScalars.contains { !$0.properties.isWhitespace && $0.properties.generalCategory != .format }
                if visible, let key = cardKey(href) { seen.insert(key) }
            } else {
                for part in Doc.splitLinks(text) {
                    if let key = part.href.flatMap(cardKey) { seen.insert(key) }
                }
            }
        }
    }
}
