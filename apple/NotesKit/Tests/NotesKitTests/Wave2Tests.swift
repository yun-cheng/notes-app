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
        #expect(StreamPhotoLayout.aloneShape(10.0).ratio == StreamPhotoLayout.widest)

        let tall = StreamPhotoLayout.aloneShape(0.2)
        #expect(tall.width == 200)
        #expect(abs((tall.ratio ?? 0) - StreamPhotoLayout.tallest) < 0.001)

        for bad in [nil, 0.0, -1.0, Double.nan] {
            let s = StreamPhotoLayout.aloneShape(bad)
            #expect(s.width == 420 && s.ratio == nil)
        }

        let empty = StreamPhotoLayout.albumLayout([])
        #expect(empty.rows.isEmpty && empty.ratios.isEmpty && empty.width == StreamPhotoLayout.mostWide)

        let fallback = StreamPhotoLayout.albumLayout([Double.nan, -1.0])
        #expect(fallback.rows == [[0, 1]] && fallback.ratios == [2.0])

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
        let sam1 = makeCard(id: "5", authorId: "u2", authorName: "Sam", createdAt: 1000)
        let sam2 = makeCard(id: "6", authorId: "u2", authorName: "Sam", createdAt: 1000 + 60_000)
        let leo = makeCard(id: "7", authorId: "u3", authorName: "Leo", createdAt: 1000 + 90_000)
        let item = { (c: Card) in StreamItem(card: c, day: "2026-12-10", at: c.createdAt) }
        let i1 = item(c1), i2 = item(c2), i3 = item(c3), isvc = item(svc)
        let isam1 = item(sam1), isam2 = item(sam2), ileo = item(leo)

        #expect(ChatDisplay.isGrouped(current: i2, after: i1, accountId: "u1", sort: .written))
        #expect(ChatDisplay.isGrouped(current: i2, after: i1, accountId: "u1", sort: .newest))
        #expect(!ChatDisplay.isGrouped(current: i2, after: i1, accountId: "u1", sort: .edited))
        #expect(!ChatDisplay.isGrouped(current: i3, after: i2, accountId: "u1", sort: .written))
        #expect(!ChatDisplay.isGrouped(current: isvc, after: i1, accountId: "u1", sort: .written))
        #expect(!ChatDisplay.isGrouped(current: i2, after: isvc, accountId: "u1", sort: .written))
        #expect(ChatDisplay.isGrouped(current: isam2, after: isam1, accountId: "u1", sort: .written))
        #expect(!ChatDisplay.isGrouped(current: ileo, after: isam2, accountId: "u1", sort: .written))
    }

    @Test func reactionAttribution() {
        let names = ["u2": "Sam", "u3": "Leo", "u4": "Mia", "u5": "Zoe"]
        #expect(ChatDisplay.reactedBy(by: [], me: "u1", nameOf: { names[$0] }) == "")
        #expect(ChatDisplay.reactedBy(by: ["u1"], me: "u1", nameOf: { names[$0] }) == "You")
        #expect(ChatDisplay.reactedBy(by: ["u1", "u2"], me: "u1", nameOf: { names[$0] }) == "You and Sam")
        #expect(ChatDisplay.reactedBy(by: ["u1", "u2", "u3", "u4"], me: "u1", nameOf: { names[$0] }) == "You, Sam, Leo and 1 other")
        #expect(ChatDisplay.reactedBy(by: ["u1", "u2", "u3", "u4", "u5"], me: "u1", nameOf: { names[$0] }) == "You, Sam, Leo and 2 others")
        #expect(ChatDisplay.reactedBy(by: ["u2", "u3", "u4", "u5"], me: "u1", nameOf: { names[$0] }) == "Sam, Leo, Mia and 1 other")
        #expect(ChatDisplay.reactedBy(by: ["u9"], me: "u1", nameOf: { names[$0] }) == "1 person")
        #expect(ChatDisplay.reactedBy(by: ["u9", "u10"], me: "u1", nameOf: { names[$0] }) == "2 people")
    }

    @Test func spaceEventsInterleaveAndCreatedOmission() {
        let c1 = makeCard(id: "1", createdAt: 5000)
        let items = [StreamItem(card: c1, day: "2026-12-10", at: 5000)]
        let created = SpaceEvent(id: "e1", at: 6000, kind: .created, actor: .init(id: "u1", name: "Me"))
        let added = SpaceEvent(id: "e2", at: 7000, kind: .added, actor: .init(id: "u1", name: "Me"), who: .init(id: "u2", name: "Sam"))
        let merged = SpaceEvents.withEvents(items, events: [created, added], me: "u1")
        // Created at 6000 is omitted because an entry exists earlier at 5000.
        #expect(merged.count == 2)
        #expect(merged[0].card.id == "1")
        #expect(SpaceEvents.isEventLine(merged[1].card.id))
        #expect(merged[1].card.title == "You added Sam")
        // Created is kept when no older entry precedes it.
        #expect(SpaceEvents.withEvents([], events: [created], me: "u1").count == 1)

        let addedMe = SpaceEvent(id: "e3", at: 8000, kind: .added, actor: .init(id: "u2", name: "Sam"), who: .init(id: "u1", name: "Me"))
        #expect(SpaceEvents.eventLine(addedMe, me: "u1") == "Sam added you")
        #expect(SpaceEvents.pinLine(who: "You", quote: "  Hello \n  world  ") == "You pinned “Hello world”")
        #expect(SpaceEvents.pinLine(who: "You", quote: nil) == "You pinned a message")
        #expect(SpaceEvents.pinLine(who: "You", quote: String(repeating: "a", count: 50)) == "You pinned “\(String(repeating: "a", count: 39))…”")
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

        var forwarded = card
        forwarded.forwardedFrom = "Alice"
        #expect(BigEmoji.of(forwarded) == nil)

        var marked = card
        marked.content = ["type": "doc", "content": [["type": "paragraph", "content": [["type": "text", "text": "🔥", "marks": [["type": "bold"]]]]]]]
        #expect(BigEmoji.of(marked) == nil)
    }

    @Test func serviceCardIsNeverBlankAndFormatsPinTitle() {
        var pinCard = makeCard(id: "svc1", title: "", text: "", authorId: "u2", authorName: "Sam", service: .pinned)
        pinCard.replyTo = CardReply(id: "c0", authorName: "Me", preview: "Meet at 5")
        #expect(!pinCard.isBlank)
        #expect(pinCard.displayTitle == "Sam pinned “Meet at 5”")
    }

    @Test func stickerFileGzipAndValidation() {
        let validJson = #"{"w":512,"h":512,"fr":60,"ip":0,"op":180,"layers":[]}"#
        let raw = Data(validJson.utf8)
        let gz = StickerFile.gzip(raw)!
        #expect(StickerFile.isGzip(gz))
        #expect(StickerFile.readLottieJSON(gz) == validJson)
        // Plain (uncompressed) Lottie JSON also accepted and size-capped
        #expect(StickerFile.readLottieJSON(raw) == validJson)
        #expect(StickerFile.readLottieJSON(raw, maxBytes: 10) == nil)
        // Zip-bomb cap aborts decompression
        #expect(StickerFile.readLottieJSON(gz, maxBytes: 10) == nil)
        // Invalid shapes rejected: missing fields, zero frame rate, op <= ip, and boolean masquerading as NSNumber
        let bad = StickerFile.gzip(Data(#"{"hello":"world"}"#.utf8))!
        #expect(StickerFile.readLottieJSON(bad) == nil)
        let zeroFr = StickerFile.gzip(Data(#"{"w":512,"h":512,"fr":0,"ip":0,"op":180,"layers":[]}"#.utf8))!
        #expect(StickerFile.readLottieJSON(zeroFr) == nil)
        #expect(StickerFile.readLottieJSON(Data(#"{"w":512,"h":512,"fr":60,"ip":10,"op":10,"layers":[]}"#.utf8)) == nil)
        #expect(StickerFile.readLottieJSON(Data(#"{"w":true,"h":512,"fr":60,"ip":0,"op":180,"layers":[]}"#.utf8)) == nil)
    }

    @Test func livePhotoMotionExcludesAnimatedStickers() {
        let mp4 = PhotoMotion(id: "m1", mime: "video/mp4", size: 500_000)
        let tgs = PhotoMotion(id: "s1", mime: StickerFile.animationMime, size: 12_000)

        #expect(PhotoFacts(motion: mp4).livePhotoMotion == mp4)
        #expect(PhotoFacts(motion: mp4, look: .sticker).livePhotoMotion == nil)
        #expect(PhotoFacts(motion: tgs).livePhotoMotion == nil)
        #expect(PhotoFacts().livePhotoMotion == nil)

        let stickerAttrs: JSONValue = [
            "id": "p1",
            "look": "sticker",
            "motion": ["id": "s1", "mime": .string(StickerFile.animationMime), "size": 12_000],
        ]
        let parsed = Doc.photoFacts(stickerAttrs)
        #expect(parsed.look == .sticker)
        #expect(parsed.motion?.id == "s1")
        #expect(parsed.livePhotoMotion == nil)
    }
}
