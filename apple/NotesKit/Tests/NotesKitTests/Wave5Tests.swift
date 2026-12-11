import Foundation
import Testing
@testable import NotesKit

@Suite("Wave 5: Telegram Import, TL Schema & MTProto Crypto")
struct Wave5Tests {
    @Test func telegramCardIdIsDeterministicUUIDv8() {
        let a = TelegramImport.cardId(vaultId: "vault-1", chatId: "12345", messageId: 99)
        let b = TelegramImport.cardId(vaultId: "vault-1", chatId: "12345", messageId: 99)
        let c = TelegramImport.cardId(vaultId: "vault-1", chatId: "12345", messageId: 100)
        #expect(a == b)
        #expect(a != c)
        #expect(a.count == 36)
        // UUIDv8 nibble check: position 14 == '8', variant at position 19 in 8/9/a/b
        let chars = Array(a)
        #expect(chars[14] == "8")
        #expect(["8", "9", "a", "b"].contains(chars[19]))
    }

    @Test func exportParsingSendersAlbumsAndPins() throws {
        let jsonStr = #"""
        {
          "personal_information": { "user_id": 100 },
          "chats": {
            "list": [
              {
                "id": 200,
                "name": "Alice",
                "type": "personal_chat",
                "messages": [
                  { "id": 1, "type": "message", "date_unixtime": "1700000000", "from": "Me", "from_id": "user100", "text": ["Hello ", {"type": "bold", "text": "world"}] },
                  { "id": 2, "type": "message", "date_unixtime": "1700000000", "from": "Alice", "from_id": "user200", "photo": "photos/a.jpg", "width": 800, "height": 600 },
                  { "id": 3, "type": "message", "date_unixtime": "1700000000", "from": "Alice", "from_id": "user200", "photo": "photos/b.jpg", "width": 800, "height": 600 },
                  { "id": 4, "type": "service", "date_unixtime": "1700000005", "actor": "Alice", "actor_id": "user200", "action": "pin_message", "message_id": 1 }
                ]
              },
              {
                "id": 300,
                "name": "News",
                "type": "public_channel",
                "messages": [
                  { "id": 1, "type": "message", "date_unixtime": "1700000001", "text": "Broadcast" }
                ]
              }
            ]
          }
        }
        """#
        let val = try JSONDecoder().decode(JSONValue.self, from: Data(jsonStr.utf8))
        let exp = try #require(TelegramImport.readExport(json: val))
        #expect(exp.me == "user100")
        #expect(exp.chats.count == 2)
        #expect(exp.chats[0].canBringIn == true)
        #expect(exp.chats[1].canBringIn == false)

        let aliceChat = exp.chats[0]
        #expect(TelegramImport.guessMe(aliceChat, known: exp.me) == "user100")
        let msgs = TelegramImport.messages(from: aliceChat, me: "user100", account: CardAuthor(id: "me", name: "My Name"))
        #expect(msgs.count == 4)
        #expect(msgs[0].author.id == "me")
        #expect(msgs[1].at == msgs[0].at + 1)
        #expect(msgs[2].at == msgs[0].at + 2)
        // Messages 2 and 3 are consecutive photos in same second from Alice -> grouped into album 2
        #expect(msgs[1].album == 2)
        #expect(msgs[2].album == 2)
        // Pin service line
        #expect(msgs[3].service == true)
        #expect(msgs[3].pins == 1)
    }

    @Test func hugeNumbersInExportAreSkippedInsteadOfCrashing() throws {
        let chat: JSONValue = .object([
            "id": .int(200),
            "name": .string("Alice"),
            "type": .string("personal_chat"),
            "messages": .array([
                .object(["id": .string("1e30"), "type": .string("message"), "date_unixtime": .string("1700000000"), "text": .string("bad id")]),
                .object(["id": .int(2), "type": .string("message"), "date_unixtime": .string("1e300"), "text": .string("bad date")]),
                .object(["id": .int(3), "type": .string("message"), "date_unixtime": .string("1700000000"), "edited_unixtime": .double(1e30), "text": .string("ok")]),
            ]),
        ])
        let exp = try #require(TelegramImport.readExport(json: chat))
        let msgs = TelegramImport.messages(from: exp.chats[0], me: nil, account: CardAuthor(id: "me", name: "Me"))
        #expect(msgs.map(\.id) == [3])
        #expect(msgs.first?.editedAt == nil)
        let summary = TelegramImport.summary(of: exp.chats[0])
        #expect(summary.messages == 3)
        #expect(summary.from == 1_700_000_000_000)
        #expect(summary.to == 1_700_000_000_000)

        // A chat ID too big for Int64 drops the chat.
        let badChat: JSONValue = .object([
            "id": .double(1e30),
            "messages": .array([.object(["id": .int(1), "type": .string("message"), "date_unixtime": .string("1700000000"), "text": .string("hi")])]),
        ])
        #expect(TelegramImport.readExport(json: badChat) == nil)

        #expect(TelegramImport.toInt64(9.3e18) == nil)
        #expect(TelegramImport.toInt64(-9.3e18) == nil)
        #expect(TelegramImport.toInt64(.infinity) == nil)
        #expect(TelegramImport.toInt64(42.9) == 42)
        #expect(TelegramImport.millis(1e300) == nil)
        #expect(TelegramImport.millis(0) == nil)
        #expect(TelegramImport.millis(1.5) == 1500)
    }

    @Test func telegramToTextAndFileOrder() {
        var card = Card(id: "abc12345-6789-8000-8000-000000000001", vaultId: "v1", updatedAt: 1000, deleted: false, seq: 1, payload: [
            "type": "note",
            "title": "Test",
            "content": [
                "type": "doc",
                "content": [
                    [
                        "type": "paragraph",
                        "content": [
                            ["type": "text", "text": "Hi "],
                            ["type": "text", "text": "bold", "marks": [["type": "bold"]]],
                        ],
                    ],
                    [
                        "type": "paragraph",
                        "content": [
                            ["type": "text", "text": "📎 photo.jpg (in Telegram)"],
                        ],
                    ],
                ],
            ],
        ])
        card.setReactions(["👍": ["me", "other"], "🔥": ["other"]])
        let tgText = TelegramToText.fromCard(card)
        #expect(tgText.text == "Hi bold")
        #expect(tgText.entities.count == 1)
        #expect(tgText.entities[0].type == "messageEntityBold")
        #expect(tgText.entities[0].offset == 3)
        #expect(tgText.entities[0].length == 4)
        #expect(TelegramToText.myReactions(card.reactions, me: "me") == ["👍"])
        #expect(TelegramToText.hash("hello").count == 16)

        #expect(TelegramFileOrder.fileKey(chatId: "c1", msgId: 2) == "c1:2")

        let coming: [String: [Int64]] = [
            "c1": [3, 2, 1],
            "c2": Array((Int64(1)...Int64(20)).reversed()),
        ]
        let pendingSets: [String: Set<Int64>] = [
            "c1": [1, 2, 3],
            "c2": Set(Int64(1)...Int64(20)),
        ]
        let onScreen = TelegramFileOrder.nextFiles(
            coming: coming,
            want: TelegramFileOrder.Want(chatId: "c1", ids: [2, 1], at: 1000),
            now: 2000,
            busyByChat: ["c1": [2]],
            pendingByChat: pendingSets
        )
        #expect(onScreen?.chatId == "c1")
        #expect(onScreen?.ids == [1])
        #expect(onScreen?.onScreen == true)

        let fallback = TelegramFileOrder.nextFiles(
            coming: coming,
            want: nil,
            now: 2000,
            busyByChat: ["c2": [20]],
            pendingByChat: pendingSets
        )
        #expect(fallback?.chatId == "c2")
        #expect(fallback?.ids == [19, 18, 17, 16, 15, 14, 13, 12])
        #expect(fallback?.onScreen == false)
    }

    @Test func tlSchemaLoadsFromBundleAndRoundTrips() throws {
        let schema = TlSchema.shared
        #expect(schema.layer == 236)
        #expect(schema.byId.count > 1000)
        #expect(schema.byName["messages.sendMessage"] != nil)
        #expect(schema.byName["inputPeerUser"] != nil)

        let req = TlObject("messages.sendMessage", [
            "peer": .object(TlObject("inputPeerUser", ["user_id": .long(42), "access_hash": .long(999999)])),
            "message": .string("Hello from Swift"),
            "random_id": .long(123456789),
            "entities": .vector([
                .object(TlObject("messageEntityBold", ["offset": .int(0), "length": .int(5)])),
            ]),
        ])
        let encoded = try schema.encode(req)
        let decoded = try schema.decode(encoded)
        let obj = try #require(decoded.objectValue)
        #expect(obj.name == "messages.sendMessage")
        #expect(obj.str("message") == "Hello from Swift")
        #expect(obj.long("random_id") == 123456789)
        #expect(obj.obj("peer")?.long("user_id") == 42)
        #expect(obj.objects("entities").count == 1)

        // Large bytes payload exercises readRaw's zero-copy slice path.
        let bigPayload = Data((0..<8192).map { UInt8($0 & 0xFF) })
        let bigReq = TlObject("auth.importLoginToken", ["token": .bytes(bigPayload)])
        let bigEnc = try schema.encode(bigReq)
        let bigDec = try #require(try schema.decode(bigEnc).objectValue)
        #expect(bigDec.bytes("token") == bigPayload)
    }

    @Test func strippedPhotoProducesValidJPEG() throws {
        let stripped = Data([1, 40, 30, 0xAB, 0xCD])
        let jpg = try #require(StrippedPhoto.toJPEG(stripped))
        #expect(jpg[0] == 0xFF && jpg[1] == 0xD8)
        #expect(jpg[164] == 40 && jpg[166] == 30)
        #expect(jpg[jpg.count - 2] == 0xFF && jpg[jpg.count - 1] == 0xD9)
    }

    @Test func bigNatAndMtProtoCryptoPrimitives() throws {
        // BigNat modPow: 5^117 mod 19 == 1
        let a = BigNat(5)
        let e = BigNat(117)
        let m = BigNat(19)
        #expect(a.modPow(exponent: e, modulus: m) == BigNat(1))

        // Factorize 64-bit semiprime: 1000003 * 1000033 = 1000036000099
        let pqVal: UInt64 = 1_000_003 * 1_000_033
        let pqData = BigNat(pqVal).toBigEndianData()
        let (pData, qData) = try MtProtoCrypto.factorizePq(pqData)
        #expect(BigNat(bigEndianData: pData) == BigNat(1_000_003))
        #expect(BigNat(bigEndianData: qData) == BigNat(1_000_033))
        // Cross-DC auth constructors present in bundled Layer 236 schema
        #expect(TlSchema.shared.byName["auth.exportAuthorization"] != nil)
        #expect(TlSchema.shared.byName["auth.exportedAuthorization"] != nil)
        #expect(TlSchema.shared.byName["auth.importAuthorization"] != nil)

        // AES-256-IGE round-trip (multi-block, empty, and non-zero-startIndex slice)
        let key = MtProtoCrypto.randomBytes(32)
        let iv = MtProtoCrypto.randomBytes(32)
        let plain = Data((0..<48).map { UInt8($0) })
        let enc = try AesIge.encrypt(plain, key: key, iv: iv)
        #expect(enc != plain)
        let dec = try AesIge.decrypt(enc, key: key, iv: iv)
        #expect(dec == plain)
        #expect(try AesIge.encrypt(Data(), key: key, iv: iv).isEmpty)
        #expect(try AesIge.decrypt(Data(), key: key, iv: iv).isEmpty)
        var paddedEnc = Data([0xAA, 0xBB, 0xCC, 0xDD])
        paddedEnc.append(enc)
        let slicedDec = try AesIge.decrypt(paddedEnc[4..<paddedEnc.endIndex], key: key, iv: iv)
        #expect(slicedDec == plain)

        // PBKDF2-HMAC-SHA512 sanity
        let dk = try MtProtoCrypto.pbkdf2HmacSha512(password: Data("secret".utf8), salt: Data("salt".utf8), iterations: 100, dkLen: 64)
        #expect(dk.count == 64)
        let dk2 = try MtProtoCrypto.pbkdf2HmacSha512(password: Data("secret".utf8), salt: Data("salt".utf8), iterations: 100, dkLen: 64)
        #expect(dk == dk2)

        // DH & MTProto2 key/IV sizes
        let (dhKey, dhIv) = MtProtoCrypto.dhKeyIv(serverNonce: Data(count: 16), newNonce: Data(count: 32))
        #expect(dhKey.count == 32 && dhIv.count == 32)
        let authKey = MtProtoCrypto.randomBytes(256)
        let msgKey = MtProtoCrypto.mtp2MsgKey(authKey: authKey, paddedPlain: Data(count: 64), fromClient: true)
        #expect(msgKey.count == 16)
        let (mk, mi) = MtProtoCrypto.mtp2KeyIv(authKey: authKey, msgKey: msgKey, fromClient: true)
        #expect(mk.count == 32 && mi.count == 32)

        // Constant-time equality & DH parameter rejection & prime factorization failure
        #expect(MtProtoCrypto.constantTimeEquals(Data([1, 2, 3]), Data([1, 2, 3])))
        #expect(!MtProtoCrypto.constantTimeEquals(Data([1, 2, 3]), Data([1, 2, 4])))
        #expect(!MtProtoCrypto.constantTimeEquals(Data([1, 2]), Data([1, 2, 3])))
        #expect(!MtProtoCrypto.validateDhParameters(p: BigNat(23), g: 2))
        #expect(throws: Error.self) {
            _ = try MtProtoCrypto.factorizePq(BigNat(1_000_003).toBigEndianData())
        }
    }

    @Test func liveMapperAttributesOutgoingOneToOneToSelf() {
        let msg = TlObject("message", [
            "id": .int(7),
            "date": .int(1_700_000_000),
            "out": .bool(true),
            "message": .string("hello"),
        ])
        let names = TelegramLiveMapper.PeerNames(users: [100: "Me", 200: "Alice"])
        let mapped = TelegramLiveMapper.mapMessage(msg, chatId: "user200", peerType: "user", peerId: 200, names: names, selfId: 100)
        #expect(mapped?.raw["from_id"]?.stringValue == "user100")
        #expect(mapped?.raw["from"]?.stringValue == "Me")
    }

    @Test func liveMapperSharedReactionParsing() {
        let reactionsObj = TlObject("messageReactions", [
            "results": .vector([
                .object(TlObject("reactionCount", [
                    "reaction": .object(TlObject("reactionEmoji", ["emoticon": .string("👍")])),
                    "count": .int(3),
                    "chosen_order": .int(0),
                ])),
                .object(TlObject("reactionCount", [
                    "reaction": .object(TlObject("reactionPaid")),
                    "count": .int(1),
                ])),
            ]),
            "recent_reactions": .vector([
                .object(TlObject("messagePeerReaction", [
                    "reaction": .object(TlObject("reactionEmoji", ["emoticon": .string("👍")])),
                    "peer_id": .object(TlObject("peerUser", ["user_id": .long(200)])),
                ])),
            ]),
        ])
        let cardReactions = TelegramLiveMapper.mapCardReactions(reactionsObj, selfId: 100, accountId: "me")
        #expect(cardReactions["👍"] == ["me", "telegram:user200", "telegram:someone-2"])
        #expect(cardReactions["⭐"] == ["telegram:someone-0"])

        let names = TelegramLiveMapper.PeerNames(users: [100: "Me", 200: "Alice"])
        let exported = TelegramLiveMapper.exportReactions(reactionsObj, names: names, selfId: 100)
        #expect(exported.count == 2)
        #expect(exported[0]["emoji"]?.stringValue == "👍")
        #expect(exported[0]["count"]?.intValue == 3)
        let recent = exported[0]["recent"]?.arrayValue ?? []
        #expect(recent.count == 2)
        #expect(recent[0]["from_id"]?.stringValue == "user100")
        #expect(recent[1]["from_id"]?.stringValue == "user200")
        #expect(exported[1]["emoji"]?.stringValue == "⭐")
    }
}
