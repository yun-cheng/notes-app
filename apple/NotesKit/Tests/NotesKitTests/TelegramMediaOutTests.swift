import Foundation
@testable import NotesKit
import XCTest

final class TelegramMediaOutTests: XCTestCase {
    private func makeNote(
        id: String = "c-1",
        content: JSONValue,
        pages: [JSONValue] = [],
        authorId: String? = "acct-me",
        telegram: TelegramSource? = nil,
        service: Bool = false
    ) -> Card {
        var payload: [String: JSONValue] = [
            "id": .string(id),
            "type": "note",
            "title": "",
            "content": content,
            "vaultId": "v-tg",
            "createdAt": .int(1_000),
            "updatedAt": .int(1_000),
        ]
        if !pages.isEmpty { payload["pages"] = .array(pages) }
        if let authorId { payload["author"] = CardAuthor(id: authorId, name: "Me").json }
        if let telegram { payload["telegram"] = telegram.json }
        if service { payload["service"] = "joined" }
        return Card(id: id, vaultId: "v-tg", updatedAt: 1_000, deleted: false, seq: 0, payload: payload)
    }

    func testExtractPrefersEditedPhotoAndClassifiesAllMediaKinds() {
        let doc: JSONValue = [
            "type": "doc",
            "content": [
                ["type": "photo", "attrs": ["id": "p-orig", "edited": "p-edit"]],
                ["type": "photo", "attrs": ["id": "s-static", "look": "sticker", "emoji": "🐱"]],
                ["type": "photo", "attrs": [
                    "id": "s-anim-poster",
                    "look": "sticker",
                    "motion": ["id": "s-anim-tgs", "mime": .string(StickerFile.animationMime), "size": .int(2048)],
                ]],
                ["type": "file", "attrs": [
                    "id": "v-plain", "name": "clip.mp4", "mime": "video/mp4", "size": .int(5000),
                    "poster": "v-plain-poster", "width": .int(1280), "height": .int(720), "duration": .double(12.4),
                ]],
                ["type": "file", "attrs": [
                    "id": "v-round", "name": "note.mp4", "mime": "video/mp4", "size": .int(3000),
                    "look": "round", "duration": .double(4.0),
                ]],
                ["type": "file", "attrs": [
                    "id": "v-gif", "name": "loop.mp4", "mime": "video/mp4", "size": .int(2000),
                    "look": "gif",
                ]],
                ["type": "file", "attrs": [
                    "id": "s-vid", "name": "dance.webm", "mime": "video/webm", "size": .int(1000),
                    "look": "sticker", "emoji": "💃",
                ]],
                ["type": "file", "attrs": [
                    "id": "a-voice", "name": "voice.ogg", "mime": "audio/ogg", "size": .int(1500),
                    "duration": .double(6.5), "peaks": [.int(0), .int(50), .int(100)],
                ]],
                ["type": "file", "attrs": [
                    "id": "a-m4a", "name": "memo.m4a", "mime": "audio/mp4", "size": .int(1500),
                    "duration": .double(8.0),
                ]],
                ["type": "file", "attrs": [
                    "id": "f-pdf", "name": "report.pdf", "mime": "application/pdf", "size": .int(9000),
                ]],
            ],
        ]
        let page2: JSONValue = [
            "type": "doc",
            "content": [
                ["type": "file", "attrs": [
                    "id": "s-tgs-file", "name": "wave.tgs", "mime": .string(StickerFile.animationMime), "size": .int(900),
                ]],
            ],
        ]
        let card = makeNote(content: doc, pages: [page2])
        let items = TelegramMediaOut.extract(from: card)
        XCTAssertEqual(items.count, 11)

        XCTAssertEqual(items[0], .photo(id: "p-edit"))
        XCTAssertTrue(TelegramMediaOut.isAlbumMedia(items[0]))
        XCTAssertTrue(TelegramMediaOut.supportsCaption(items[0]))

        XCTAssertEqual(items[1], .sticker(id: "s-static", emoji: "🐱"))
        XCTAssertFalse(TelegramMediaOut.isAlbumMedia(items[1]))
        XCTAssertFalse(TelegramMediaOut.supportsCaption(items[1]))

        XCTAssertEqual(items[2], .sticker(id: "s-anim-poster", motionId: "s-anim-tgs"))
        XCTAssertEqual(items[2].attachmentId, "s-anim-tgs")

        XCTAssertEqual(items[3], .video(
            id: "v-plain", name: "clip.mp4", mime: "video/mp4",
            poster: "v-plain-poster", width: 1280, height: 720, duration: 12.4, look: nil
        ))
        XCTAssertTrue(TelegramMediaOut.isAlbumMedia(items[3]))
        XCTAssertTrue(TelegramMediaOut.supportsCaption(items[3]))

        XCTAssertEqual(items[4], .video(
            id: "v-round", name: "note.mp4", mime: "video/mp4",
            poster: nil, width: nil, height: nil, duration: 4.0, look: .round
        ))
        XCTAssertFalse(TelegramMediaOut.isAlbumMedia(items[4]))
        XCTAssertFalse(TelegramMediaOut.supportsCaption(items[4]))

        XCTAssertEqual(items[5], .video(
            id: "v-gif", name: "loop.mp4", mime: "video/mp4",
            poster: nil, width: nil, height: nil, duration: nil, look: .gif
        ))
        XCTAssertFalse(TelegramMediaOut.isAlbumMedia(items[5]))
        XCTAssertTrue(TelegramMediaOut.supportsCaption(items[5]))

        XCTAssertEqual(items[6], .sticker(
            id: "s-vid", isVideo: true, emoji: "💃", name: "dance.webm", mime: "video/webm"
        ))

        XCTAssertEqual(items[7], .voice(
            id: "a-voice", name: "voice.ogg", mime: "audio/ogg", duration: 6.5, peaks: [0, 50, 100]
        ))
        XCTAssertFalse(TelegramMediaOut.isAlbumMedia(items[7]))
        XCTAssertTrue(TelegramMediaOut.supportsCaption(items[7]))

        XCTAssertEqual(items[8], .audio(id: "a-m4a", name: "memo.m4a", mime: "audio/mp4", duration: 8.0))
        XCTAssertEqual(items[9], .document(id: "f-pdf", name: "report.pdf", mime: "application/pdf"))
        XCTAssertEqual(items[10], .sticker(
            id: "s-tgs-file", isAnimatedFile: true, name: "wave.tgs", mime: StickerFile.animationMime
        ))
    }

    func testWaveformBitPackingAndClamping() {
        XCTAssertNil(TelegramMediaOut.packWaveform(peaks: []))
        let samples = TelegramMediaOut.waveformSamples(from: [-5, 0, 50, 100, 150])
        XCTAssertEqual(samples, [0, 0, 16, 31, 31])

        // 8 samples * 5 bits = 40 bits = 5 exact bytes.
        let packed = TelegramMediaOut.packWaveform(peaks: [100, 0, 100, 0, 100, 0, 100, 0])
        XCTAssertEqual(packed?.count, 5)
        // First sample is 31 (0b11111) in bits 0..4, second is 0 in bits 5..9 -> byte 0 = 0x1F.
        XCTAssertEqual(packed?[0], 0x1F)
    }

    func testImageFormatDetectionAndThumbValidation() {
        XCTAssertEqual(TelegramMediaOut.inferImageFormat(Data([0x89, 0x50, 0x4E, 0x47, 0x0D])).mime, "image/png")
        XCTAssertEqual(TelegramMediaOut.inferImageFormat(Data([0x47, 0x49, 0x46, 0x38, 0x39])).mime, "image/gif")
        XCTAssertEqual(
            TelegramMediaOut.inferImageFormat(Data([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50])).mime,
            "image/webp"
        )
        XCTAssertEqual(TelegramMediaOut.inferImageFormat(Data([0xFF, 0xD8, 0xFF, 0xE0])).ext, "jpg")

        XCTAssertTrue(TelegramMediaOut.isUsableVideoThumb(Data([0xFF, 0xD8, 0xFF, 0xE0, 0x00])))
        XCTAssertFalse(TelegramMediaOut.isUsableVideoThumb(Data([0x89, 0x50, 0x4E, 0x47])))
        XCTAssertFalse(TelegramMediaOut.isUsableVideoThumb(Data([0xFF, 0xD8, 0xFF]) + Data(repeating: 0, count: TelegramMediaOut.maxVideoThumbBytes)))
    }

    func testCanDeleteInTelegramEligibility() {
        let personalVault = Vault(
            id: "v-1", name: "Alice", owner_id: "acct-me", lock: .none, ai_access: .read, created_at: 0, hidden: false,
            role: .owner,
            chat: Vault.ChatSettings(telegram: Vault.TelegramMeta(chat: "100", me: "user1", personal: true))
        )
        let groupVault = Vault(
            id: "v-2", name: "Team", owner_id: "acct-me", lock: .none, ai_access: .read, created_at: 0, hidden: false,
            role: .owner,
            chat: Vault.ChatSettings(telegram: Vault.TelegramMeta(chat: "200", me: "user1", personal: false))
        )
        let normalVault = Vault(
            id: "v-3", name: "Notes", owner_id: "acct-me", lock: .none, ai_access: .read, created_at: 0, hidden: false,
            role: .owner
        )

        let myTg = makeNote(content: Doc.empty, authorId: "acct-me", telegram: TelegramSource(chat: "200", id: 10))
        let otherTg = makeNote(content: Doc.empty, authorId: "user99", telegram: TelegramSource(chat: "100", id: 11))
        let serviceTg = makeNote(content: Doc.empty, authorId: "acct-me", telegram: TelegramSource(chat: "100", id: 12), service: true)
        let localOnly = makeNote(content: Doc.empty, authorId: "acct-me", telegram: nil)

        XCTAssertTrue(TelegramMediaOut.canDeleteInTelegram(card: myTg, vault: groupVault, accountId: "acct-me"))
        XCTAssertTrue(TelegramMediaOut.canDeleteInTelegram(card: otherTg, vault: personalVault, accountId: "acct-me"))
        XCTAssertFalse(TelegramMediaOut.canDeleteInTelegram(card: otherTg, vault: groupVault, accountId: "acct-me"))
        XCTAssertFalse(TelegramMediaOut.canDeleteInTelegram(card: serviceTg, vault: personalVault, accountId: "acct-me"))
        XCTAssertFalse(TelegramMediaOut.canDeleteInTelegram(card: localOnly, vault: personalVault, accountId: "acct-me"))
        XCTAssertFalse(TelegramMediaOut.canDeleteInTelegram(card: myTg, vault: normalVault, accountId: "acct-me"))
    }

    func testRefusalMessagesAndRetryClassification() {
        let mediaBlocked = TelegramRpcError(code: 403, rpcMessage: "CHAT_SEND_PHOTOS_FORBIDDEN")
        XCTAssertEqual(TelegramMediaOut.refusalMessage(for: mediaBlocked), "Telegram doesn’t let you send that kind of media in this chat.")
        XCTAssertFalse(TelegramMediaOut.shouldRetry(mediaBlocked))

        let flood = TelegramRpcError(code: 420, rpcMessage: "FLOOD_WAIT_15")
        XCTAssertEqual(TelegramMediaOut.refusalMessage(for: flood), "Telegram asks to slow down: it goes in a moment.")
        XCTAssertTrue(TelegramMediaOut.shouldRetry(flood))

        let networkErr = URLError(.notConnectedToInternet)
        XCTAssertTrue(TelegramMediaOut.shouldRetry(networkErr))
    }

    func testMergedLayer236TlSchemaEncodesUploadMediaAlbumAndStickers() throws {
        let schema = TlSchema.shared
        let required = [
            "upload.saveFilePart", "upload.saveBigFilePart",
            "messages.sendMedia", "messages.uploadMedia", "messages.sendMultiMedia",
            "inputSingleMedia", "messages.readHistory", "channels.readHistory",
            "messages.setTyping", "messages.getAllStickers", "messages.getStickerSet",
            "messages.getFavedStickers", "messages.allStickers", "messages.favedStickers",
            "auth.exportAuthorization", "auth.importAuthorization",
        ]
        for name in required {
            XCTAssertNotNil(schema.byName[name], "Missing TL def: \(name)")
        }

        // Encode a voice document upload + sendMedia + sendMultiMedia to verify wire serialization.
        let voiceAttrs = TelegramMediaOut.documentAttributes(
            for: .voice(id: "v1", name: "voice.ogg", mime: "audio/ogg", duration: 5.2, peaks: [10, 80, 40])
        )
        let inputFile = TlObject("inputFile", [
            "id": .long(42), "parts": .int(1), "name": .string("voice.ogg"), "md5_checksum": .string(""),
        ])
        let uploadedDoc = TlObject("inputMediaUploadedDocument", [
            "file": .object(inputFile),
            "mime_type": .string("audio/ogg"),
            "attributes": .vector(voiceAttrs.map(TlValue.object)),
        ])
        let sendMedia = TlObject("messages.sendMedia", [
            "peer": .object(TlObject("inputPeerSelf")),
            "media": .object(uploadedDoc),
            "message": .string("Hello voice"),
            "random_id": .long(999),
        ])
        let encodedSend = try schema.encode(sendMedia)
        XCTAssertGreaterThan(encodedSend.count, 32)

        let single = TlObject("inputSingleMedia", [
            "media": .object(TlObject("inputMediaGeoPoint", [
                "geo_point": .object(TlObject("inputGeoPoint", ["lat": .double(37.77), "long": .double(-122.41)])),
            ])),
            "random_id": .long(12345),
            "message": .string(""),
        ])
        let multi = TlObject("messages.sendMultiMedia", [
            "peer": .object(TlObject("inputPeerSelf")),
            "multi_media": .vector([.object(single)]),
        ])
        let encodedMulti = try schema.encode(multi)
        XCTAssertGreaterThan(encodedMulti.count, 32)
    }

    func testRandomIdDistinguishesSuffixedUuidSeeds() {
        let base = "550e8400-e29b-41d4-a716-446655440000"
        let rBase = TelegramToText.randomId(base)
        let rText = TelegramToText.randomId("\(base):text")
        let rZero = TelegramToText.randomId("\(base):0")
        let rOne = TelegramToText.randomId("\(base):1")
        XCTAssertEqual(Set([rBase, rText, rZero, rOne]).count, 4)
        XCTAssertEqual(rText, TelegramToText.randomId("\(base):text"))
    }

    func testMtProtoResetTransportPreservesAuthKeyAndCloseRejectsReconnect() async {
        let keyB64 = Data((0..<256).map { UInt8(($0 * 11 + 5) & 0xff) }).base64EncodedString()
        let client = TelegramMtProtoClient(apiId: 1, apiHash: "hash")
        await client.restoreSession(TelegramSessionState(
            dcId: 5,
            authKeyBase64: keyB64,
            serverSalt: 987654321,
            timeOffset: -4,
            userId: 42,
            displayName: "Alice",
            phone: "15550100"
        ))
        await client.resetTransport()
        let snap = await client.snapshotSession(userId: 42, displayName: "Alice", phone: "15550100")
        XCTAssertEqual(snap.dcId, 5)
        XCTAssertEqual(snap.authKeyBase64, keyB64)
        XCTAssertEqual(snap.serverSalt, 987654321)
        XCTAssertEqual(snap.timeOffset, -4)

        await client.close()
        do {
            try await client.connect()
            XCTFail("Expected closed TelegramMtProtoClient.connect() to throw")
        } catch let err as MtProtoError {
            if case .disconnected = err {
                // Expected
            } else {
                XCTFail("Unexpected MtProtoError: \(err)")
            }
        } catch {
            XCTFail("Unexpected error: \(error)")
        }
    }
}
