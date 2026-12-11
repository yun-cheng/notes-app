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

    @Test func joinExportsPreservesEmptyFolderAndDeduplicatesMixedIds() {
        let ex1 = TelegramImport.Export(
            chats: [
                TelegramImport.Chat(
                    id: "200",
                    name: "Old Alice",
                    type: "personal_chat",
                    messages: [
                        ["id": .int(1), "type": "message", "date_unixtime": "1700000000", "from": "Alice", "from_id": "user200", "photo": "photos/a.jpg"],
                        ["id": .int(2), "type": "message", "date_unixtime": "1700000010", "from": "Alice", "from_id": "user200", "text": "old"],
                    ],
                    folder: "part1"
                ),
            ],
            me: "user100"
        )
        let ex2 = TelegramImport.Export(
            chats: [
                TelegramImport.Chat(
                    id: "200",
                    name: "Alice",
                    type: "personal_chat",
                    messages: [
                        ["id": .string("2"), "type": "message", "date_unixtime": "1700000010", "from": "Alice", "from_id": "user200", "text": "updated"],
                        ["id": .int(3), "type": "message", "date_unixtime": "1700000020", "from": "Alice", "from_id": "user200", "photo": "photos/root.jpg"],
                    ],
                    folder: ""
                ),
            ],
            me: nil
        )
        let ex3 = TelegramImport.Export(
            chats: [
                TelegramImport.Chat(
                    id: "200",
                    name: "Alice Final",
                    type: "personal_chat",
                    messages: [
                        ["id": .double(4.0), "type": "message", "date_unixtime": "1700000030", "from": "Alice", "from_id": "user200", "photo": "photos/c.jpg"],
                    ],
                    folder: "part3"
                ),
            ],
            me: "user999"
        )

        let joined = TelegramImport.joinExports([ex1, ex2, ex3])
        #expect(joined.me == "user100")
        #expect(joined.chats.count == 1)
        let chat = joined.chats[0]
        #expect(chat.name == "Alice Final")
        #expect(chat.messages.count == 4)
        // Message 3 came from empty root folder "" and must preserve "__folder": "" across subsequent joins.
        #expect(chat.messages[2]["__folder"] == .string(""))

        let msgs = TelegramImport.messages(from: chat, me: "user100", account: CardAuthor(id: "me", name: "Me"))
        #expect(msgs.map(\.id) == [1, 2, 3, 4])
        #expect(msgs[0].media?.path == "part1/photos/a.jpg")
        #expect(msgs[1].content.first?["content"]?.arrayValue?.first?["text"] == .string("updated"))
        #expect(msgs[2].media?.path == "photos/root.jpg")
        #expect(msgs[3].media?.path == "part3/photos/c.jpg")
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
        #expect(TelegramToText.textKey(tgText) != TelegramToText.textKey(TelegramText(text: tgText.text, entities: [])))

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

        // Expired on-screen want falls back to newest across chats.
        let expiredWant = TelegramFileOrder.nextFiles(
            coming: coming,
            want: TelegramFileOrder.Want(chatId: "c1", ids: [2, 1], at: 1000),
            now: 1000 + TelegramFileOrder.wantedForMs,
            busyByChat: [:],
            pendingByChat: pendingSets
        )
        #expect(expiredWant?.chatId == "c2")
        #expect(expiredWant?.onScreen == false)
    }

    @Test func telegramToTextOverlappingMarksBlockquotesCodeAndSpoilers() {
        let card = Card(id: "c-rich", vaultId: "v1", updatedAt: 1000, deleted: false, seq: 1, payload: [
            "type": "note",
            "title": "",
            "content": [
                "type": "doc",
                "content": [
                    [
                        "type": "paragraph",
                        "content": [
                            ["type": "text", "text": "😀 "],
                            ["type": "text", "text": "ab", "marks": [["type": "bold"]]],
                            ["type": "text", "text": "cd", "marks": [["type": "bold"], ["type": "italic"]]],
                            ["type": "text", "text": "ef", "marks": [["type": "italic"], ["type": "hidden"]]],
                            ["type": "text", "text": " "],
                            ["type": "text", "text": "x()", "marks": [["type": "code"]]],
                            ["type": "text", "text": " "],
                            ["type": "text", "text": "site", "marks": [["type": "link", "attrs": ["href": "https://example.com"]]]],
                            ["type": "text", "text": " "],
                            ["type": "text", "text": "example.com", "marks": [["type": "link", "attrs": ["href": "https://example.com"]]]],
                        ],
                    ],
                    [
                        "type": "blockquote",
                        "content": [
                            ["type": "paragraph", "content": [["type": "text", "text": "q1"]]],
                            ["type": "paragraph", "content": [["type": "text", "text": "q2", "marks": [["type": "hidden"]]]]],
                        ],
                    ],
                    [
                        "type": "codeBlock",
                        "attrs": ["language": "swift"],
                        "content": [["type": "text", "text": "let n = 1"]],
                    ],
                ],
            ],
        ])

        let tg = TelegramToText.fromCard(card)
        #expect(tg.text == "😀 abcdef x() site example.com\nq1\nq2\nlet n = 1")
        #expect(tg.entities == [
            TelegramEntity(type: "messageEntityBold", offset: 3, length: 4),
            TelegramEntity(type: "messageEntityItalic", offset: 5, length: 4),
            TelegramEntity(type: "messageEntitySpoiler", offset: 7, length: 2),
            TelegramEntity(type: "messageEntityCode", offset: 10, length: 3),
            TelegramEntity(type: "messageEntityTextUrl", offset: 14, length: 4, url: "https://example.com"),
            TelegramEntity(type: "messageEntityBlockquote", offset: 31, length: 5),
            TelegramEntity(type: "messageEntitySpoiler", offset: 34, length: 2),
            TelegramEntity(type: "messageEntityPre", offset: 37, length: 9, language: "swift"),
        ])

        // Overlapping UTF-16 spans round-trip through live entity export -> TipTap blocks -> TelegramToText.
        let exported = TelegramLiveMapper.exportEntities(
            text: "😀 abcd",
            entities: [
                TlObject("messageEntityBold", ["offset": .int(3), "length": .int(3)]),
                TlObject("messageEntityItalic", ["offset": .int(5), "length": .int(2)]),
            ]
        )
        let blocks = TelegramImport.textBlocks(text: nil, entities: .array(exported))
        let roundTripped = TelegramToText.fromCard(Card(
            id: "c-rt", vaultId: "v1", updatedAt: 1, deleted: false, seq: 1,
            payload: ["type": "note", "content": ["type": "doc", "content": .array(blocks)]]
        ))
        #expect(roundTripped == TelegramText(text: "😀 abcd", entities: [
            TelegramEntity(type: "messageEntityBold", offset: 3, length: 3),
            TelegramEntity(type: "messageEntityItalic", offset: 5, length: 2),
        ]))
    }

    @Test func tlSchemaLoadsFromBundleAndRoundTrips() throws {
        let schema = TlSchema.shared
        #expect(schema.layer == 236)
        #expect(schema.byId.count > 1000)
        #expect(schema.byName["messages.sendMessage"] != nil)
        #expect(schema.byName["inputPeerUser"] != nil)
        #expect(schema.byName["auth.exportAuthorization"] != nil)
        #expect(schema.byName["auth.exportedAuthorization"] != nil)
        #expect(schema.byName["auth.importAuthorization"] != nil)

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
        #expect(StrippedPhoto.toJPEG(Data([2, 40, 30])) == nil)
        #expect(StrippedPhoto.toJPEG(Data([1, 40])) == nil)
    }

    @Test func aesIgeMultiBlockTamperingAndValidation() throws {
        let key = MtProtoCrypto.randomBytes(32)
        let iv = MtProtoCrypto.randomBytes(32)
        let plain = Data((0..<80).map { UInt8(($0 * 7) & 0xFF) }) // 5 AES blocks (80 bytes)

        let enc = try AesIge.encrypt(plain, key: key, iv: iv)
        #expect(enc.count == 80)
        #expect(enc != plain)
        #expect(try AesIge.decrypt(enc, key: key, iv: iv) == plain)

        // Empty input & non-zero-startIndex Data slice
        #expect(try AesIge.encrypt(Data(), key: key, iv: iv).isEmpty)
        #expect(try AesIge.decrypt(Data(), key: key, iv: iv).isEmpty)
        var paddedEnc = Data([0xAA, 0xBB, 0xCC, 0xDD])
        paddedEnc.append(enc)
        #expect(try AesIge.decrypt(paddedEnc[4..<paddedEnc.endIndex], key: key, iv: iv) == plain)

        // Wrong key or wrong IV must not recover plaintext.
        var wrongKey = key
        wrongKey[0] ^= 0x01
        #expect(try AesIge.decrypt(enc, key: wrongKey, iv: iv) != plain)
        var wrongIv = iv
        wrongIv[0] ^= 0x01
        #expect(try AesIge.decrypt(enc, key: key, iv: wrongIv) != plain)

        // Tampering ciphertext block 1 leaves block 0 intact and garbles block 1 through the last block (IGE chaining).
        var tampered = enc
        tampered[16] ^= 0x80
        let tamperedDec = try AesIge.decrypt(tampered, key: key, iv: iv)
        #expect(tamperedDec[0..<16] == plain[0..<16])
        #expect(tamperedDec[16..<32] != plain[16..<32])
        #expect(tamperedDec[32..<48] != plain[32..<48])
        #expect(tamperedDec[48..<64] != plain[48..<64])
        #expect(tamperedDec[64..<80] != plain[64..<80])

        // Invalid block/key/IV sizes throw.
        #expect(throws: Error.self) { _ = try AesIge.encrypt(Data(count: 15), key: key, iv: iv) }
        #expect(throws: Error.self) { _ = try AesIge.decrypt(Data(count: 17), key: key, iv: iv) }
        #expect(throws: Error.self) { _ = try AesIge.encrypt(plain, key: Data(count: 16), iv: iv) }
        #expect(throws: Error.self) { _ = try AesIge.encrypt(plain, key: key, iv: Data(count: 16)) }
    }

    @Test func dhValueAndParameterBounds() {
        let p = BigNat.one.shiftedLeft(bits: 2047) + BigNat(12345)
        let bound = BigNat.one.shiftedLeft(bits: 2048 - 64)
        #expect(p.bitLength == 2048)

        // Values <= 1 or below lower 2^(2048-64) safety bound are rejected.
        #expect(!MtProtoCrypto.validateDhValue(.zero, p: p))
        #expect(!MtProtoCrypto.validateDhValue(.one, p: p))
        #expect(!MtProtoCrypto.validateDhValue(bound - .one, p: p))

        // Exact inclusive bounds pass.
        #expect(MtProtoCrypto.validateDhValue(bound, p: p))
        #expect(MtProtoCrypto.validateDhValue(p - bound, p: p))

        // Values above upper safety bound or >= p - 1 are rejected.
        #expect(!MtProtoCrypto.validateDhValue(p - bound + .one, p: p))
        #expect(!MtProtoCrypto.validateDhValue(p - .one, p: p))
        #expect(!MtProtoCrypto.validateDhValue(p, p: p))

        // Non-2048-bit modulus is always rejected.
        let pShort = BigNat.one.shiftedLeft(bits: 2046) + BigNat(12345)
        #expect(!MtProtoCrypto.validateDhValue(bound, p: pShort))

        // Invalid DH parameters: too small p, or out-of-range generator g.
        #expect(!MtProtoCrypto.validateDhParameters(p: BigNat(23), g: 2))
        #expect(!MtProtoCrypto.validateDhParameters(p: p, g: 1))
        #expect(!MtProtoCrypto.validateDhParameters(p: p, g: 8))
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

        // PBKDF2-HMAC-SHA512 sanity
        let dk = try MtProtoCrypto.pbkdf2HmacSha512(password: Data("secret".utf8), salt: Data("salt".utf8), iterations: 100, dkLen: 64)
        #expect(dk.count == 64)
        let dk2 = try MtProtoCrypto.pbkdf2HmacSha512(password: Data("secret".utf8), salt: Data("salt".utf8), iterations: 100, dkLen: 64)
        #expect(dk == dk2)

        // DH & MTProto2 key/IV derivation (direction-separated client vs server)
        let (dhKey, dhIv) = MtProtoCrypto.dhKeyIv(serverNonce: Data(count: 16), newNonce: Data(count: 32))
        #expect(dhKey.count == 32 && dhIv.count == 32)
        let authKey = Data((0..<256).map { UInt8($0) })
        let clientMsgKey = MtProtoCrypto.mtp2MsgKey(authKey: authKey, paddedPlain: Data(count: 64), fromClient: true)
        let serverMsgKey = MtProtoCrypto.mtp2MsgKey(authKey: authKey, paddedPlain: Data(count: 64), fromClient: false)
        #expect(clientMsgKey.count == 16 && clientMsgKey != serverMsgKey)
        let (ck, ci) = MtProtoCrypto.mtp2KeyIv(authKey: authKey, msgKey: clientMsgKey, fromClient: true)
        let (sk, si) = MtProtoCrypto.mtp2KeyIv(authKey: authKey, msgKey: clientMsgKey, fromClient: false)
        #expect(ck.count == 32 && ci.count == 32)
        #expect(ck != sk && ci != si)

        // Constant-time equality & prime factorization failure
        #expect(MtProtoCrypto.constantTimeEquals(Data([1, 2, 3]), Data([1, 2, 3])))
        #expect(!MtProtoCrypto.constantTimeEquals(Data([1, 2, 3]), Data([1, 2, 4])))
        #expect(!MtProtoCrypto.constantTimeEquals(Data([1, 2]), Data([1, 2, 3])))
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
