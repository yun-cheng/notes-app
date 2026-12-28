import Foundation
import Testing
@testable import NotesKit

/// The web's cases, from `src/ui/FeedReaderBody.test.ts` and `FeedReaderBody.render.test.ts`.
@Suite struct FeedLinksTests {
    private let a = "https://www.threads.com/@someone/post/DExample123"
    private let b = "https://news.example.com/story/42"

    private func t(_ text: String, link: String? = nil, mark: String? = nil) -> JSONValue {
        var node: [String: JSONValue] = ["type": "text", "text": .string(text)]
        if let link { node["marks"] = [["type": "link", "attrs": ["href": .string(link)]]] }
        if let mark { node["marks"] = [["type": .string(mark)]] }
        return .object(node)
    }
    private let cardLink: JSONValue = ["type": "cardLink", "attrs": ["id": "x"]]

    private struct Ran: Equatable { let left: String; let urls: [String] }
    private func run(_ line: [JSONValue], decide: (String, Bool) -> FeedLinks.LineEnd = { _, _ in .take }) -> Ran {
        var urls: [String] = []
        let left = FeedLinks.takeLineEndLinks(line) { url, withWords in
            let what = decide(url, withWords)
            if what == .take { urls.insert(url, at: 0) }
            return what
        }
        return Ran(left: left.map { $0["text"]?.stringValue ?? $0["type"]?.stringValue ?? "" }.joined(), urls: urls)
    }

    @Test func takesAnAddressOnALineOfItsOwn() {
        for line in [[t(a)], [t("  \(a)  ")], [t(a, link: a)], [t("threads.com/@someone/po…", link: a)], [t("www.threads.com/@someone/po...", link: a)]] {
            #expect(run(line) == Ran(left: "", urls: [a]))
        }
    }

    @Test func takesOneThatEndsALineAndLeavesTheWordsBeforeIt() {
        #expect(run([t("來源：\(a)")]) == Ran(left: "來源：", urls: [a]))
        #expect(run([t("看這篇 "), t(a, link: a), t("。")]) == Ran(left: "看這篇 ", urls: [a]))
        #expect(run([t("兩篇 \(a) \(b)")]) == Ran(left: "兩篇 ", urls: [a, b]))
        #expect(run([t(": \(a)")]) == Ran(left: "", urls: [a]))
        #expect(run([t("→ "), t(a, link: a)]) == Ran(left: "", urls: [a]))
        #expect(run([t("▶", link: b), t(" \(a)")]) == Ran(left: "▶ ", urls: [a]))
        #expect(run([t("★★★★☆ \(a)")]) == Ran(left: "★★★★☆ ", urls: [a]))
    }

    @Test func leavesOneThatsPartOfASentence() {
        let lines: [[JSONValue]] = [
            [t("看 \(a) 這篇")], [t("（來源 \(a)）")], [t("\(a) ?")], [t("全文", link: a)], [t("threads.com", link: b)],
            [t(a, mark: "code")], [t(a), cardLink], [t("No link here.")], [t("。")], [], [t("\(a)…")], [t("\(a)...")],
            [t("今天天氣很好"), t("…", link: a)],
        ]
        for line in lines {
            let whole = line.map { $0["text"]?.stringValue ?? "cardLink" }.joined()
            #expect(run(line) == Ran(left: whole, urls: []), "\(whole)")
        }
        #expect(run([cardLink, t(" \(a)")]) == Ran(left: "cardLink ", urls: [a]))
        #expect(run([t("https://people.example.edu/~")]) == Ran(left: "", urls: ["https://people.example.edu/~"]))
        #expect(run([t("EXAMPLE.com/%E4%B8%AD", link: "https://example.com/中")]) == Ran(left: "", urls: ["https://example.com/中"]))
    }

    @Test func stopsAtTheFirstLeftAndPassesOverPhotos() {
        let photo = "https://i.imgur.com/AbCd123.jpg"
        #expect(run([t("\(a) \(b)")]) { url, _ in url == b ? .take : .leave } == Ran(left: "\(a) ", urls: [b]))
        #expect(run([t("\(a) \(b)")]) { url, _ in url == a ? .take : .leave } == Ran(left: "\(a) \(b)", urls: []))
        #expect(run([t("看 \(b)。")]) { _, _ in .pass } == Ran(left: "看 \(b)。", urls: []))
        #expect(run([t("\(a) \(photo)")]) { url, _ in url == photo ? .pass : .take } == Ran(left: photo, urls: [a]))
        #expect(run([t("看 "), t(a, link: a), t(" "), t(photo, link: photo)]) { url, _ in url == photo ? .pass : .take } == Ran(left: "看 \(photo)", urls: [a]))
    }

    @Test func saysWhetherThereAreWordsBeforeTheAddress() {
        var words: [Bool] = []
        for line in [[t("原文：\(a)")], [t(": \(a)")], [t("來源 ", mark: "bold"), t(a, link: a)], [t("\(a) \(b)")], [t("▶", link: a), t(" \(b)")]] {
            _ = run(line) { _, withWords in words.append(withWords); return .take }
        }
        #expect(words == [true, false, true, false, false, true])
    }

    @Test func knowsAnAddressTheBBSCutAtItsMargin() {
        let full = [t(String(repeating: "字", count: 19) + "https://news.example.com/2024/12/27/b")]
        #expect(FeedLinks.isCutAtMargin(full, next: [t("usiness/story-123.html 這篇很棒")]))
        #expect(FeedLinks.isCutAtMargin(full, next: [t("-123.html")]))
        #expect(!FeedLinks.isCutAtMargin(full, next: nil))
        for next in ["", "這篇很棒", "--", "======", "https://b.example/x"] { #expect(!FeedLinks.isCutAtMargin(full, next: [t(next)]), "\(next)") }
        #expect(!FeedLinks.isCutAtMargin([t(a)], next: [t("Read.me")]))
    }

    @Test func cardsAreForOrdinaryPublicPages() {
        let images: Set<String> = ["https://media.example.org/enclosure/42"]
        func key(_ url: String, selfUrl: String = "http://ptt.cc/bbs/Stock/M.1766500000.A.001.html") -> String? {
            FeedLinks.cardKey(url, feedImageSet: images, quotedIds: ["250000001"], selfUrl: selfUrl)
        }
        #expect(key(b) == "news.example.com/story/42")
        for url in [
            "https://i.imgur.com/AbCd123.jpg", "https://media.example.org/enclosure/42",
            "https://megapx-assets.dcard.tw/images/f59a4724-e40d-4ee9-b4fd-87062dbfa076", "https://youtu.be/dQw4w9WgXcQ",
            "https://lurl.cc/AbCdE", "https://drrop.cc/d/secret-token", "https://www.dcard.tw/f/tech/p/250000001",
            "https://www.ptt.cc/bbs/Stock/M.1766500000.A.001.html", "http://127.0.0.1/admin", "https://example.com:8443/internal",
            "http://localhost/nope", "https://user:pass@example.com/auth", "https://[2001:2::1]/bench", "https://[2001:10::1]/orchid",
            "https://zh.wikipedia.org/wiki/" + String(repeating: "中", count: 300), "",
        ] {
            #expect(key(url) == nil, "\(url)")
        }
        let own = "https://www.dcard.tw/f/tech/p/250000999"
        #expect(key("https://www.dcard.tw/p/250000999", selfUrl: own) == nil)
        #expect(key("https://www.dcard.tw/f/tech/p/250000999-some-slug?utm_source=share", selfUrl: own) == nil)
        #expect(key("https://www.dcard.tw/f/tech/p/250000998", selfUrl: own) != nil)
    }

    /// What a post's lines show, its cards as `[address]`.
    private func show(_ lines: [[JSONValue]], platform: String = "dcard", cards: Bool = true) -> [String] {
        var placer = FeedLinkPlacer(feed: CardFeedSource(platform: platform), cardsAllowed: cards)
        return lines.enumerated().flatMap { at, written -> [String] in
            let placed = placer.place(written, next: at + 1 < lines.count ? lines[at + 1] : nil)
            let left = FeedLinks.plainText(placed.line).trimmingCharacters(in: .whitespacesAndNewlines)
            return (left.isEmpty ? [] : [left]) + placed.cards.map { "[\($0)]" }
        }
    }

    @Test func linksShowOnceWhereTheyWereFirstWritten() {
        #expect(show(["hi", a, "more", "about: \(b)", "bye", a, "\(a) \(b)"].map { [t($0)] }) == ["hi", "[\(a)]", "more", "about:", "[\(b)]", "bye"])
        #expect(show([[t("see \(a) here")], [t("bye")], [t(a)]]) == ["see \(a) here", "bye"])
        #expect(show([[t(b)], [t("\(a) \(b)")]]) == ["[\(b)]", "[\(a)]"])
        #expect(show([[t("look \(a) \(a)")]]) == ["look", "[\(a)]"])
        #expect(show([[t(a)], [t("\(a)?igshid=x")]]) == ["[\(a)]"])
    }

    @Test func linksAreNeverLost() {
        for label in [" ", "\u{200b}"] { #expect(show([[t("hi "), t(label, link: a)], [t(a)]]).last == "[\(a)]") }
        #expect(show([[t("\(a)#one")], [t("\(a)#two")]]) == ["[\(a)#one]", "[\(a)#two]"])
        #expect(show([[t(a)], [t("source: \(a)")]]) == ["[\(a)]", "source: \(a)"])
        #expect(show([[t(a)], [t("原文：")], [t(a)]]) == ["[\(a)]", "原文：", a])
        let many = (0..<6).map { "https://many.example/post/\($0)" }
        #expect(show(many.map { [t($0)] }) == many.enumerated().map { $0 < 4 ? "[\($1)]" : $1 })
        let cut = String(repeating: "字", count: 20) + "https://news.example.com/2024/12/27"
        #expect(show([[t(cut)], [t("/story-123.html 很棒")]], platform: "ptt") == [cut, "/story-123.html 很棒"])
        #expect(show([[t(cut)], [t("/story-123.html 很棒")]]).count == 3)
    }

    @Test func withPreviewsOffTheyStayAddressesOnceEach() {
        #expect(show([[t("hi")], [t(a)], [t("bye")], [t(a)]], cards: false) == ["hi", a, "bye"])
    }
}
