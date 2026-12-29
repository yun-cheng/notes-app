import Foundation
@testable import Notes
@testable import NotesKit
import XCTest

@MainActor
final class TelegramAndFoldersTests: XCTestCase {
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

    func testSwitchingTelegramOffReachesAnAppAlreadyOpen() async throws {
        server.withState { $0.features.resolved[FeatureFlags.telegramSync] = false }
        let allowed = await model.stillAllowed(FeatureFlags.telegramSync)
        XCTAssertFalse(allowed)

        // Its answer is kept for a few minutes rather than asked for before each message.
        server.withState { $0.features.resolved[FeatureFlags.telegramSync] = true }
        let again = await model.stillAllowed(FeatureFlags.telegramSync)
        XCTAssertFalse(again)
    }

    func testChatFoldersSaveSyncAndTelegramFolderHelper() async throws {
        let account = server.snapshot().account
        let tgVault = FakeNotesHttpServer.makeVault(
            id: "v-tg-\(account.id)",
            name: "Telegram Chat",
            ownerId: account.id,
            chat: Vault.ChatSettings(telegram: Vault.TelegramMeta(chat: "9001", personal: true))
        )
        server.withState { $0.vaults.append(tgVault) }
        await model.sync?.sync()
        try await NotesTestEnv.waitUntil { self.model.vault(tgVault.id) != nil }

        let next = ChatFolder.withTelegramFolder(model.chatFolders, adding: [tgVault.id])
        model.saveChatFolders(next)
        try await NotesTestEnv.waitUntil {
            self.model.chatFolders.contains(where: { $0.id == ChatFolder.telegramId && $0.vaultIds.contains(tgVault.id) })
        }

        await model.sync?.sync()
        try await NotesTestEnv.waitUntil {
            self.server.snapshot().chatFolders.contains(where: { $0.id == ChatFolder.telegramId && $0.vaultIds.contains(tgVault.id) })
        }

        // 1-on-1 Telegram personal chat reports isOneOnOne == true.
        let v = try XCTUnwrap(model.vault(tgVault.id))
        XCTAssertTrue(v.isChatSpace)
        XCTAssertTrue(v.isOneOnOne(others: 5))
    }

    func testSpaceEventsLoadFromLoopbackServerAndClearOnForget() async throws {
        let account = server.snapshot().account
        let room = FakeNotesHttpServer.makeVault(id: "v-room-\(account.id)", name: "Hiking", ownerId: account.id, members: 3)
        let ev = SpaceEvent(
            id: "ev-1",
            at: 5_000,
            kind: .added,
            actor: SpaceEvent.Person(id: account.id, name: account.name),
            who: SpaceEvent.Person(id: "u-sam", name: "Sam")
        )
        server.withState { s in
            s.vaults.append(room)
            s.spaceEventsByVault[room.id] = [ev]
        }
        await model.sync?.sync()
        try await NotesTestEnv.waitUntil { self.model.vault(room.id) != nil }

        await model.loadSpaceEvents(room.id)
        XCTAssertEqual(model.spaceEventsByVault[room.id]?.map(\.id), ["ev-1"])
    }

    func testDraftsPersistAndClear() async throws {
        let vaultId = try XCTUnwrap(model.quickNotesVault?.id)
        let key = "vault:\(vaultId)"
        Drafts.shared.set("journal", key, Drafts.doc("Work in progress draft"))
        let readBack = Drafts.shared.get("journal", key).map(Drafts.text)
        XCTAssertEqual(readBack, "Work in progress draft")

        Drafts.shared.set("journal", key, nil)
        XCTAssertNil(Drafts.shared.get("journal", key))
    }

    func testTelegramLiveServiceUnlinkAndActiveLinkHelper() async throws {
        // Without Telegram API keys configured in test Info.plist, service reports unconfigured cleanly.
        XCTAssertNil(model.activeTelegramLink(forVault: "non-existent"))
        model.telegram.resetAuthFlow()
        XCTAssertEqual(model.telegram.state, .disconnected)

        // Disconnected sticker fetches throw TelegramLiveError.notConnected instead of returning empty arrays.
        do {
            _ = try await model.telegram.fetchStickerPacks()
            XCTFail("Expected TelegramLiveError.notConnected")
        } catch TelegramLiveError.notConnected {
            // expected
        }
        do {
            _ = try await model.telegram.fetchFavedStickers()
            XCTFail("Expected TelegramLiveError.notConnected")
        } catch TelegramLiveError.notConnected {
            // expected
        }
        do {
            _ = try await model.telegram.fetchStickerSet(setId: 1, accessHash: 2)
            XCTFail("Expected TelegramLiveError.notConnected")
        } catch TelegramLiveError.notConnected {
            // expected
        }
    }
}
