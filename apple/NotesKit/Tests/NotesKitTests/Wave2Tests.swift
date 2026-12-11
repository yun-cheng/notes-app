import Foundation
import Testing

@testable import NotesKit

@Suite struct Wave2Tests {
    private func makeCard(
        id: String = "c1",
        title: String = "",
        text: String = "hi",
        authorId: String? = nil,
        authorName: String? = nil,
        createdAt: Int64 = 1000,
        service: ServiceKind? = nil
    ) -> Card {
        var payload: [String: JSONValue] = [
            "type": "note",
            "title": .string(title),
            "content": text.isEmpty ? Doc.empty : Doc.fromText(text),
            "tags": [],
            "createdAt": .int(createdAt),
        ]
        if let authorId, let authorName {
            payload["author"] = CardAuthor(id: authorId, name: authorName).json
        }
        if let service {
            payload["service"] = .string(service.rawValue)
        }
        return Card(id: id, vaultId: "v1", updatedAt: createdAt, deleted: false, seq: 0, payload: payload)
    }

    @Test func streamPhotoLayoutAloneAndAlbum() {
        let wide = StreamPhotoLayout.aloneShape(16.0 / 9.0)
        #expect(wide.width == 420)
        #expect(abs((wide.ratio ?? 0) - 16.0 / 9.0) < 0.001)

        let tall = StreamPhotoLayout.aloneShape(0.2)
        #expect(tall.width == 200)
        #expect(abs((tall.ratio ?? 0) - StreamPhotoLayout.tallest) < 0.001)

        let unknown = StreamPhotoLayout.aloneShape(nil)
        #expect(unknown.width == 420 && unknown.ratio == nil)

        let album4 = StreamPhotoLayout.albumLayout([1.5, 1.5, 1.5, 1.5])
        #expect(album4.rows.flatMap { $0 } == [0, 1, 2, 3])
        #expect(album4.rows.count == 2)
        #expect(album4.width <= StreamPhotoLayout.mostWide && album4.width >= StreamPhotoLayout.leastWide + 40)

        let album6 = StreamPhotoLayout.albumLayout([1.0, 1.0, 1.0, 1.0, 1.0, 1.0])
        #expect(album6.rows.flatMap { $0 } == [0, 1, 2, 3, 4, 5])
        #expect(album6.rows.allSatisfy { $0.count >= 1 && $0.count <= 3 })
    }

    @Test func senderColorDeterminismAndTelegramMod() {
        #expect(SenderColors.index(for: "telegram:user7") == 0)
        #expect(SenderColors.index(for: "telegram:user8") == 1)
        #expect(SenderColors.index(for: "telegram:channel100000000000000000007") == 2)
        let a = SenderColors.index(for: "user-alice")
        #expect(a >= 0 && a < 7)
        #expect(SenderColors.index(for: "user-alice") == a)
    }

    @Test func chatGrouping5MinuteWindow() {
        let c1 = makeCard(id: "1", authorId: "u1", authorName: "Me", createdAt: 1000)
        let c2 = makeCard(id: "2", authorId: nil, authorName: nil, createdAt: 1000 + 4 * 60_000)
        let c3 = makeCard(id: "3", authorId: "u1", authorName: "Me", createdAt: 1000 + 10 * 60_000)
        let svc = makeCard(id: "4", authorId: "u1", authorName: "Me", createdAt: 1000 + 60_000, service: .pinned)
        let i1 = StreamItem(card: c1, day: "2026-12-10", at: c1.createdAt)
        let i2 = StreamItem(card: c2, day: "2026-12-10", at: c2.createdAt)
        let i3 = StreamItem(card: c3, day: "2026-12-10", at: c3.createdAt)
        let isvc = StreamItem(card: svc, day: "2026-12-10", at: svc.createdAt)

        #expect(ChatDisplay.isGrouped(current: i2, after: i1, accountId: "u1", sort: .written))
        #expect(ChatDisplay.isGrouped(current: i2, after: i1, accountId: "u1", sort: .newest))
        #expect(!ChatDisplay.isGrouped(current: i2, after: i1, accountId: "u1", sort: .edited))
        #expect(!ChatDisplay.isGrouped(current: i3, after: i2, accountId: "u1", sort: .written))
        #expect(!ChatDisplay.isGrouped(current: isvc, after: i1, accountId: "u1", sort: .written))
    }

    @Test func reactionAttribution() {
        let names = ["u2": "Sam", "u3": "Leo", "u4": "Mia", "u5": "Zoe"]
        #expect(ChatDisplay.reactedBy(by: ["u1"], me: "u1", nameOf: { names[$0] }) == "You")
        #expect(ChatDisplay.reactedBy(by: ["u1", "u2"], me: "u1", nameOf: { names[$0] }) == "You and Sam")
        #expect(ChatDisplay.reactedBy(by: ["u1", "u2", "u3", "u4"], me: "u1", nameOf: { names[$0] }) == "You, Sam, Leo and 1 other")
        #expect(ChatDisplay.reactedBy(by: ["u2", "u3", "u4", "u5"], me: "u1", nameOf: { names[$0] }) == "Sam, Leo, Mia and 1 other")
        #expect(ChatDisplay.reactedBy(by: ["u9", "u10"], me: "u1", nameOf: { names[$0] }) == "2 people")
    }

    @Test func spaceEventsInterleaveAndCreatedOmission() {
        let c1 = makeCard(id: "1", createdAt: 5000)
        let items = [StreamItem(card: c1, day: "2026-12-10", at: 5000)]
        let events = [
            SpaceEvent(id: "e1", at: 6000, kind: .created, actor: .init(id: "u1", name: "Me")),
            SpaceEvent(id: "e2", at: 7000, kind: .added, actor: .init(id: "u1", name: "Me"), who: .init(id: "u2", name: "Sam")),
        ]
        let merged = SpaceEvents.withEvents(items, events: events, me: "u1")
        // Created at 6000 is omitted because an entry exists earlier at 5000.
        #expect(merged.count == 2)
        #expect(merged[0].card.id == "1")
        #expect(SpaceEvents.isEventLine(merged[1].card.id))
        #expect(merged[1].card.title == "You added Sam")
        #expect(SpaceEvents.pinLine(who: "You", quote: "Hello world") == "You pinned “Hello world”")
    }

    @Test func bigEmojiDetection() {
        #expect(BigEmoji.emojiOnlyCount("🔥") == 1)
        #expect(BigEmoji.emojiOnlyCount("👨‍👩‍👧 👍🏽 🇯🇵") == 3)
        #expect(BigEmoji.emojiOnlyCount("1️⃣ 2️⃣") == 2)
        #expect(BigEmoji.emojiOnlyCount("🔥 🔥 🔥 🔥") == 0)
        #expect(BigEmoji.emojiOnlyCount("hi 🔥") == 0)
        #expect(BigEmoji.emojiOnlyCount("©") == 0)
        #expect(BigEmoji.emojiOnlyCount("\u{FE0F}") == 0)

        let card = makeCard(text: "🎉❤️")
        #expect(BigEmoji.of(card) == BigEmoji.Match(text: "🎉❤️", count: 2))

        var titled = card
        titled.title = "Title"
        #expect(BigEmoji.of(titled) == nil)
    }

    @Test func serviceCardIsNeverBlank() {
        let pinCard = makeCard(id: "svc1", title: "", text: "", service: .pinned)
        #expect(pinCard.isService)
        #expect(!pinCard.isBlank)
    }

    @Test func stickerFileGzipAndValidation() {
        let validJson = #"{"w":512,"h":512,"fr":60,"ip":0,"op":180,"layers":[]}"#
        let raw = Data(validJson.utf8)
        let gz = StickerFile.gzip(raw)!
        #expect(StickerFile.isGzip(gz))
        #expect(StickerFile.readLottieJSON(gz) == validJson)
        // Zip-bomb cap aborts decompression
        #expect(StickerFile.readLottieJSON(gz, maxBytes: 10) == nil)
        // Non-Lottie JSON rejected
        let bad = StickerFile.gzip(Data(#"{"hello":"world"}"#.utf8))!
        #expect(StickerFile.readLottieJSON(bad) == nil)
        // Zero frame rate rejected
        let zeroFr = StickerFile.gzip(Data(#"{"w":512,"h":512,"fr":0,"ip":0,"op":180,"layers":[]}"#.utf8))!
        #expect(StickerFile.readLottieJSON(zeroFr) == nil)
    }
}
