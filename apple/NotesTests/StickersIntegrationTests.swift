import CoreGraphics
import Foundation
import ImageIO
@testable import Notes
@testable import NotesKit
import UniformTypeIdentifiers
import XCTest

@MainActor
final class StickersIntegrationTests: XCTestCase {
    private var server: FakeNotesHttpServer!
    private var model: AppModel!

    override func setUp() async throws {
        server = try FakeNotesHttpServer()
        model = try await NotesTestEnv.startSignedIn(server: server)
    }

    override func tearDown() async throws {
        if let model, let server {
            await NotesTestEnv.tearDown(model: model, server: server)
        }
    }

    private func makeSolidPNG(width: Int = 64, height: Int = 64) -> Data {
        let cs = CGColorSpaceCreateDeviceRGB()
        let ctx = CGContext(
            data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: 0,
            space: cs, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
        )!
        // White background with a colored subject square in the center.
        ctx.setFillColor(CGColor(red: 1, green: 1, blue: 1, alpha: 1))
        ctx.fill(CGRect(x: 0, y: 0, width: width, height: height))
        ctx.setFillColor(CGColor(red: 0.2, green: 0.5, blue: 0.9, alpha: 1))
        ctx.fill(CGRect(x: width / 4, y: height / 4, width: width / 2, height: height / 2))
        let cg = ctx.makeImage()!
        let out = NSMutableData()
        let dest = CGImageDestinationCreateWithData(out, UTType.png.identifier as CFString, 1, nil)!
        CGImageDestinationAddImage(dest, cg, nil)
        CGImageDestinationFinalize(dest)
        return out as Data
    }

    func testStickerCutoutRenderingAndSendCreatedStickerSyncsDrafts() async throws {
        let source = makeSolidPNG()
        let rendered = try XCTUnwrap(StickerCutout.render(sourceData: source, mask: .circle, outline: true, caption: "HI!"))
        XCTAssertGreaterThan(rendered.png.count, 100)
        XCTAssertLessThanOrEqual(rendered.width, StickerCutout.maxSide)
        XCTAssertLessThanOrEqual(rendered.height, StickerCutout.maxSide)

        let col = try XCTUnwrap(model.stickers.createCollection(name: "Pets"))
        let vaultId = try XCTUnwrap(model.quickNotesVault?.id ?? model.vaults.first?.id)
        let ok = await model.sendCreatedSticker(
            pngData: rendered.png,
            width: rendered.width,
            height: rendered.height,
            emoji: "🐾",
            label: "blue square",
            collectionId: col.id,
            saveToFavorites: true,
            toVault: vaultId
        )
        XCTAssertTrue(ok)
        XCTAssertEqual(model.stickers.favorites.count, 1)
        XCTAssertEqual(model.stickers.collections.first?.stickers.count, 1)
        let key = try XCTUnwrap(model.stickers.favorites.first?.labelKey)
        XCTAssertEqual(model.stickers.labels[key], "blue square")

        // Verify a pure sticker entry was created in the vault and Drafts received the synced sticker keys.
        let card = try XCTUnwrap(model.index.live.first { Stickers.stickerOfCard($0) != nil })
        XCTAssertEqual(Stickers.stickerOfCard(card)?.emoji, "🐾")

        await Drafts.shared.send()
        try await NotesTestEnv.waitUntil {
            let d = self.server.snapshot().drafts
            return d["stickers:favorites"] != nil && d["stickers:collections"] != nil && d["stickers:labels"] != nil
        }
        let drafts = server.snapshot().drafts
        XCTAssertNotNil(drafts["stickers:favorites"])
        XCTAssertNotNil(drafts["stickers:collections"])
        XCTAssertNotNil(drafts["stickers:labels"])
    }

    func testRemoteStickerDraftArrivesLive() async throws {
        let remoteFav = Stickers.FavoriteSticker(id: "remote-1", sourceId: "src-r1", emoji: "🚀", addedAt: 999)
        server.withState { s in
            s.draftClock += 10
            s.drafts["stickers:favorites"] = ServerAPI.ServerDraft(
                kind: "stickers",
                key: "favorites",
                value: Stickers.encodeFavorites([remoteFav]),
                at: s.draftClock
            )
            s.drafts["stickers:tgEverywhere"] = ServerAPI.ServerDraft(
                kind: "stickers",
                key: "tgEverywhere",
                value: .bool(true),
                at: s.draftClock
            )
        }
        await Drafts.shared.sync()
        XCTAssertEqual(model.stickers.favorites.map(\.id), ["remote-1"])
        XCTAssertTrue(model.stickers.telegramStickersEverywhere)
    }

    func testTelegramSpaceGatingAllowsSavedTelegramStickersWithoutLocalLiveLink() async throws {
        let account = server.snapshot().account
        let tgVault = FakeNotesHttpServer.makeVault(
            id: "v-tg-past-\(account.id)",
            name: "Past Telegram Chat",
            ownerId: account.id,
            chat: Vault.ChatSettings(telegram: Vault.TelegramMeta(chat: "777", personal: true))
        )
        server.withState { $0.vaults.append(tgVault) }
        await model.sync?.sync()
        try await NotesTestEnv.waitUntil { self.model.vault(tgVault.id) != nil }

        let regularVaultId = try XCTUnwrap(model.quickNotesVault?.id)
        XCTAssertTrue(model.isTelegramSpace(tgVault.id))
        XCTAssertFalse(model.isTelegramSpace(regularVaultId))
        XCTAssertFalse(model.isTelegramSpace(""))
        XCTAssertFalse(model.isTelegramSpace(nil))

        // Save a local photo attachment so sendSticker reaches the scope check and succeeds when allowed.
        let png = makeSolidPNG()
        let node = try await Attachments.shared.addPhoto(png, vaultId: tgVault.id, model: model, fileName: "tg.png", keepOriginal: false, skipVision: true)
        let attId = try XCTUnwrap(node["attrs"]?["id"]?.stringValue)
        let tgSticker = Stickers.FavoriteSticker(id: attId, sourceId: "tg:999", emoji: "🔥", tgPackId: "pack-1", addedAt: 1)

        // With telegramStickersEverywhere == false and Telegram disconnected, blocked in regular vault but allowed in chat.telegram vault.
        model.stickers.setTelegramStickersEverywhere(false)
        let blockedRegular = await model.sendSticker(tgSticker, toVault: regularVaultId)
        XCTAssertFalse(blockedRegular)

        let allowedTgVault = await model.sendSticker(tgSticker, toVault: tgVault.id)
        XCTAssertTrue(allowedTgVault)

        // Enabling telegramStickersEverywhere allows sending into regular vaults too.
        model.stickers.setTelegramStickersEverywhere(true)
        let allowedRegular = await model.sendSticker(tgSticker, toVault: regularVaultId)
        XCTAssertTrue(allowedRegular)
    }

    func testResetTelegramCacheAndDisconnectedLoadGuard() async throws {
        await model.stickers.loadTelegramPacksIfNeeded(telegram: model.telegram)
        XCTAssertFalse(model.stickers.loadedTelegramPacks)
        XCTAssertNil(model.stickers.telegramPacksError)

        model.stickers.resetTelegramCache(clearDisk: false)
        XCTAssertFalse(model.stickers.loadedTelegramPacks)
        XCTAssertTrue(model.stickers.telegramPacks.isEmpty)
        XCTAssertTrue(model.stickers.telegramFaved.isEmpty)
        XCTAssertTrue(model.stickers.telegramPackDocs.isEmpty)
        XCTAssertTrue(model.stickers.telegramPackErrors.isEmpty)
        XCTAssertNil(model.stickers.telegramPacksError)
    }

    func testLastPickerModePersistsPerAccount() async throws {
        XCTAssertEqual(model.stickers.lastPickerMode, "emoji")
        model.stickers.setLastPickerMode("stickers")
        XCTAssertEqual(model.stickers.lastPickerMode, "stickers")
        let acctId = model.stickers.accountId
        model.stickers.load(accountId: acctId)
        XCTAssertEqual(model.stickers.lastPickerMode, "stickers")
        model.stickers.setLastPickerMode("unknown")
        XCTAssertEqual(model.stickers.lastPickerMode, "emoji")
    }
}
