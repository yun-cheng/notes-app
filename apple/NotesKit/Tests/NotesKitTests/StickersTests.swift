import Foundation
@testable import NotesKit
import XCTest

final class StickersTests: XCTestCase {
    private func makeStickerCard(
        id: String,
        photoId: String? = nil,
        motionId: String? = nil,
        videoId: String? = nil,
        emoji: String? = nil,
        stickerKey: String? = nil,
        vaultId: String = "v1",
        authorId: String = "acct-me",
        createdAt: Int64 = 1_000,
        deleted: Bool = false
    ) -> Card {
        var attrs: [String: JSONValue] = ["look": "sticker"]
        let node: JSONValue
        if let videoId {
            attrs["id"] = .string(videoId)
            attrs["name"] = "clip.webm"
            attrs["mime"] = "video/webm"
            attrs["size"] = .int(4096)
            if let emoji { attrs["emoji"] = .string(emoji) }
            if let stickerKey { attrs["stickerKey"] = .string(stickerKey) }
            node = ["type": "file", "attrs": .object(attrs)]
        } else {
            attrs["id"] = .string(photoId ?? "p1")
            if let emoji { attrs["emoji"] = .string(emoji) }
            if let stickerKey { attrs["stickerKey"] = .string(stickerKey) }
            if let motionId {
                attrs["motion"] = ["id": .string(motionId), "mime": .string(StickerFile.animationMime), "size": .int(2048)]
            }
            node = ["type": "photo", "attrs": .object(attrs)]
        }
        return Card(id: id, vaultId: vaultId, updatedAt: createdAt, deleted: deleted, seq: 0, payload: [
            "id": .string(id),
            "type": "note",
            "title": "",
            "content": ["type": "doc", "content": [node]],
            "vaultId": .string(vaultId),
            "author": CardAuthor(id: authorId, name: "Me").json,
            "createdAt": .int(createdAt),
            "updatedAt": .int(createdAt),
            "deleted": .bool(deleted),
        ])
    }

    func testStickerExtractionAndRecentsDedup() {
        let c1 = makeStickerCard(id: "c1", photoId: "p-cat-1", emoji: "🐱", stickerKey: "cat", createdAt: 100)
        let c2 = makeStickerCard(id: "c2", photoId: "p-cat-2", emoji: "🐱", stickerKey: "cat", createdAt: 300)
        let c3 = makeStickerCard(id: "c3", photoId: "p-tgs", motionId: "m-tgs", emoji: "🎉", createdAt: 200)
        let cOther = makeStickerCard(id: "c4", photoId: "p-other", authorId: "acct-sam", createdAt: 400)
        let cLocked = makeStickerCard(id: "c5", photoId: "p-secret", vaultId: "v-locked", createdAt: 500)
        let cDel = makeStickerCard(id: "c6", photoId: "p-del", createdAt: 600, deleted: true)

        let recents = Stickers.recentStickers(
            cards: [c1, c2, c3, cOther, cLocked, cDel],
            accountId: "acct-me",
            lockedVaults: ["v-locked"]
        )
        XCTAssertEqual(recents.map(\.id), ["p-cat-2", "p-tgs"])
        XCTAssertEqual(recents[0].sourceId, "cat")
        XCTAssertEqual(recents[1].motionId, "m-tgs")
    }

    func testFavoritesCollectionsVisibilityAndReorder() {
        let local = Stickers.FavoriteSticker(id: "loc-1", sourceId: "src-loc", emoji: "🔥")
        let tg = Stickers.FavoriteSticker(id: "tg-1", sourceId: "tg:1", emoji: "😎", tgPackId: "pack-9")

        var favs: [Stickers.FavoriteSticker] = []
        let r1 = Stickers.toggleFavorite(favs, item: local, now: 10)
        XCTAssertTrue(r1.added)
        favs = r1.list
        let r2 = Stickers.toggleFavorite(favs, item: tg, now: 20)
        XCTAssertTrue(r2.added)
        favs = r2.list
        XCTAssertTrue(Stickers.isFavorite(favs, id: "other-copy", sourceId: "src-loc"))

        // Visibility hides Telegram pack stickers unless allowTelegram is true.
        XCTAssertEqual(Stickers.visibleSavedStickers(favs, allowTelegram: false).map(\.id), ["loc-1"])
        XCTAssertEqual(Stickers.visibleSavedStickers(favs, allowTelegram: true).map(\.id), ["tg-1", "loc-1"])

        // Reorder favorites.
        let movedFavs = Stickers.moveFavorite(favs, stickerId: "loc-1", delta: -1)
        XCTAssertEqual(movedFavs.map(\.id), ["loc-1", "tg-1"])

        // Collections create, rename, toggle, reorder, visibility, delete.
        var cols: [Stickers.StickerCollection] = []
        let cA = Stickers.createCollection(cols, name: "Cats", initial: local, now: 100, id: "col-1")
        cols = cA.list
        let cB = Stickers.createCollection(cols, name: "TG Only", initial: tg, now: 200, id: "col-2")
        cols = cB.list
        XCTAssertEqual(Stickers.visibleCollections(cols, allowTelegram: false).map(\.id), ["col-1"])
        XCTAssertEqual(Stickers.visibleCollections(cols, allowTelegram: true).map(\.id), ["col-1", "col-2"])

        cols = Stickers.renameCollection(cols, id: "col-1", name: "Kittens")
        XCTAssertEqual(cols[0].name, "Kittens")
        cols = Stickers.moveCollection(cols, id: "col-2", delta: -1)
        XCTAssertEqual(cols.map(\.id), ["col-2", "col-1"])
        cols = Stickers.deleteCollection(cols, id: "col-2")
        XCTAssertEqual(cols.map(\.id), ["col-1"])
    }

    func testSyncJsonRoundTripAndSearchMatching() {
        let favs = [Stickers.FavoriteSticker(id: "a", sourceId: "s1", motionId: "m1", emoji: "❤️", addedAt: 42)]
        let decodedFavs = Stickers.readFavorites(from: Stickers.encodeFavorites(favs))
        XCTAssertEqual(decodedFavs, favs)

        let cols = [Stickers.StickerCollection(id: "c1", name: "Work", createdAt: 10, stickers: favs)]
        let decodedCols = Stickers.readCollections(from: Stickers.encodeCollections(cols))
        XCTAssertEqual(decodedCols, cols)

        let labels = Stickers.withLabel([:], key: "s1", label: "coffee break")
        XCTAssertEqual(Stickers.readLabels(from: Stickers.encodeLabels(labels)), ["s1": "coffee break"])

        // Search matches custom label, pack title, direct emoji (variation-selector insensitive), and keyword-resolved emoji.
        XCTAssertTrue(Stickers.matchesQuery(emoji: "❤️", label: "coffee break", query: "coffee"))
        XCTAssertTrue(Stickers.matchesQuery(emoji: "❤", label: nil, query: "❤️"))
        XCTAssertTrue(Stickers.matchesQuery(emoji: "🔥", label: nil, query: "lit", matchingEmojis: ["🔥", "✨"]))
        XCTAssertTrue(Stickers.matchesQuery(emoji: nil, label: nil, packTitle: "Happy Dogs", query: "dogs"))
        XCTAssertFalse(Stickers.matchesQuery(emoji: "🐱", label: "cat", query: "dog", matchingEmojis: ["🐶"]))
    }

    func testEmojiShortcodeQueryDetection() {
        XCTAssertNil(Stickers.emojiShortcodeQuery(in: ""))
        XCTAssertNil(Stickers.emojiShortcodeQuery(in: ":a"))
        XCTAssertNil(Stickers.emojiShortcodeQuery(in: "10:30"))
        XCTAssertNil(Stickers.emojiShortcodeQuery(in: "https://example.com"))
        XCTAssertNil(Stickers.emojiShortcodeQuery(in: ":smile:"))

        let m1 = Stickers.emojiShortcodeQuery(in: "hello :sm")
        XCTAssertEqual(m1?.query, "sm")
        XCTAssertEqual(m1?.tokenLength, 3)

        let m2 = Stickers.emojiShortcodeQuery(in: ":thumbs_up")
        XCTAssertEqual(m2?.query, "thumbs_up")
        XCTAssertEqual(m2?.tokenLength, 10)
    }

    func testStickerOfCardPreservesTelegramPrivacyScope() {
        let tgVault = Vault(
            id: "v-tg", name: "Alice", owner_id: "me", lock: .none, ai_access: .read, created_at: 0, hidden: false,
            role: .owner,
            chat: Vault.ChatSettings(telegram: Vault.TelegramMeta(chat: "100", me: "user1", personal: true))
        )
        let normalVault = Vault(
            id: "v-plain", name: "Notes", owner_id: "me", lock: .none, ai_access: .read, created_at: 0, hidden: false,
            role: .owner
        )
        let stickerDoc: JSONValue = [
            "type": "doc",
            "content": [[
                "type": "photo",
                "attrs": ["id": "p1", "look": "sticker", "emoji": "🔥"],
            ]],
        ]
        let tgCard = Card(
            id: "c-tg", vaultId: "v-tg", updatedAt: 100, deleted: false, seq: 1,
            payload: ["type": "note", "title": "", "content": stickerDoc, "createdAt": .int(100)]
        )
        let plainCard = Card(
            id: "c-plain", vaultId: "v-plain", updatedAt: 100, deleted: false, seq: 1,
            payload: ["type": "note", "title": "", "content": stickerDoc, "createdAt": .int(100)]
        )
        let mixedCard = Card(
            id: "c-mixed", vaultId: "v-plain", updatedAt: 100, deleted: false, seq: 1,
            payload: [
                "type": "note", "title": "Not a pure sticker",
                "content": stickerDoc, "createdAt": .int(100),
            ]
        )

        let fromTg = Stickers.stickerOfCard(tgCard, vault: tgVault)
        XCTAssertNotNil(fromTg)
        XCTAssertTrue(fromTg?.isTelegram == true)

        let fromPlain = Stickers.stickerOfCard(plainCard, vault: normalVault)
        XCTAssertNotNil(fromPlain)
        XCTAssertFalse(fromPlain?.isTelegram == true)
        XCTAssertNil(Stickers.stickerOfCard(mixedCard, vault: normalVault))

        let filtered = Stickers.recentStickers(
            cards: [tgCard, plainCard],
            accountId: "me",
            lockedVaults: [],
            excludedVaults: ["v-tg"],
            allowTelegram: false
        )
        XCTAssertEqual(filtered.map(\.id), ["p1"])
        XCTAssertEqual(filtered.count, 1)
        XCTAssertFalse(filtered[0].isTelegram)
    }

    func testTelegramPackThumbLocationAndLegacyTgsDedup() {
        let withThumb = TelegramMtProtoClient.TelegramStickerSetSummary(
            id: 42, accessHash: 99, shortName: "cats", title: "Cats", count: 10,
            thumbDcId: 2, thumbVersion: 5, hasRasterThumb: true
        )
        let loc = withThumb.thumbLocation
        XCTAssertEqual(loc?.name, "inputStickerSetThumb")
        XCTAssertEqual(loc?.int("thumb_version"), 5)
        XCTAssertEqual(loc?.obj("stickerset")?.long("id"), 42)

        let noThumb = TelegramMtProtoClient.TelegramStickerSetSummary(
            id: 43, accessHash: 100, shortName: "dogs", title: "Dogs", count: 8,
            thumbDcId: 2, thumbVersion: 5, hasRasterThumb: false
        )
        XCTAssertNil(noThumb.thumbLocation)

        // Two legacy animated .tgs cards with identical motion.size + emoji (and no stickerKey) collapse to one recent.
        let tgs1 = makeStickerCard(id: "t1", photoId: "p-t1", motionId: "m-t1", emoji: "🎉", createdAt: 100)
        let tgs2 = makeStickerCard(id: "t2", photoId: "p-t2", motionId: "m-t2", emoji: "🎉", createdAt: 200)
        let recents = Stickers.recentStickers(cards: [tgs1, tgs2], accountId: "acct-me", lockedVaults: [])
        XCTAssertEqual(recents.map(\.id), ["p-t2"])

        // Drive-backed upgrade replaces unbacked Telegram favorites & collections in place while keeping scope.
        let rawFav = Stickers.FavoriteSticker(id: "tg:777", sourceId: "tg:777", emoji: "🔥", tgPackId: "pack-1", addedAt: 10)
        XCTAssertFalse(rawFav.isDriveBacked)
        let backed = Stickers.FavoriteSticker(id: "att-still-777", sourceId: "tg:777", motionId: "att-tgs-777", driveBacked: true)
        let favUp = Stickers.upgradeBackedFavorites([rawFav], sourceId: "tg:777", backed: backed)
        XCTAssertTrue(favUp.changed)
        XCTAssertEqual(favUp.list[0].id, "att-still-777")
        XCTAssertEqual(favUp.list[0].motionId, "att-tgs-777")
        XCTAssertEqual(favUp.list[0].tgPackId, "pack-1")
        XCTAssertTrue(favUp.list[0].isDriveBacked)
        XCTAssertEqual(Stickers.readFavorites(from: Stickers.encodeFavorites(favUp.list))[0].driveBacked, true)

        let col = Stickers.StickerCollection(id: "c1", name: "Faves", stickers: [rawFav])
        let colUp = Stickers.upgradeBackedCollections([col], sourceId: "tg:777", backed: backed)
        XCTAssertTrue(colUp.changed)
        XCTAssertEqual(colUp.list[0].stickers[0].id, "att-still-777")
        XCTAssertTrue(colUp.list[0].stickers[0].isDriveBacked)
    }
}
