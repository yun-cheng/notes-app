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
}
