import CryptoKit
import Foundation
import SwiftUI
import Testing

@testable import NotesKit

/// Regression tests for the deep Apple audit covering NotesKit parsers, SSRF guards,
/// TipTap round-trips, E2EE conflict preservation, SyncEngine ordering, and audio thread safety.
@MainActor
@Suite struct AppleDeepAuditTests {

    // MARK: - Feed Parsers & SSRF Safety

    @Test func pttExtractCommentMediaHandlesUnicodeCaseFoldingWithoutCrashing() {
        // Turkish dotted İ (U+0130) expands to 2 UTF-16 code units / scalars on `.lowercased()`,
        // which used to cause String.Index out-of-bounds traps when slicing the original string.
        let text = "İİİ KKK 看圖 HTTPS://i.imgur.com/abc1234.jpg 後面還有文字"
        let media = PttFeeds.extractCommentMedia(text)
        #expect(media.images.count == 1)
        #expect(media.images.first?.absoluteString.lowercased() == "https://i.imgur.com/abc1234.jpg")
    }

    @Test func dcardParseImpressionsClampsExtremeValuesAndHandlesMultiCommaNumbers() {
        #expect(DcardFeeds.parseImpressions("1,234,567 次曝光") == 1_234_567)
        #expect(DcardFeeds.parseImpressions("2.5萬次瀏覽") == 25_000)
        // Extreme finite values clamp cleanly instead of trapping on Double -> Int; overflow to Inf returns nil.
        #expect(DcardFeeds.parseImpressions("999999999999999999999次曝光") == 1_000_000_000)
        #expect(DcardFeeds.parseImpressions("100000000000000億") == 1_000_000_000)
        #expect(DcardFeeds.parseImpressions("9999999999999999999M") == 1_000_000_000)
        #expect(DcardFeeds.parseImpressions(String(repeating: "9", count: 400) + "次曝光") == nil)
    }

    @Test func youtubeEmbedStartTimeRejectsOverflowWithoutTrapping() {
        let overflow = FeedDisplay.parseYouTubeEmbed("https://youtu.be/dQw4w9WgXcQ?t=3000000000000000h")
        #expect(overflow?.videoId == "dQw4w9WgXcQ")
        #expect(overflow?.startSeconds == nil)

        let hugeSec = FeedDisplay.parseYouTubeEmbed("https://youtu.be/dQw4w9WgXcQ?t=999999999999999999999")
        #expect(hugeSec?.videoId == "dQw4w9WgXcQ")
        #expect(hugeSec?.startSeconds == nil)

        let normal = FeedDisplay.parseYouTubeEmbed("https://youtu.be/dQw4w9WgXcQ?t=1h2m3s")
        #expect(normal?.startSeconds == 3723)
    }

    @Test func isPublicHostRejectsOctalHexShorthandIpv4AndZeroPaddedIpv6() {
        // Non-canonical IPv4 forms that Darwin/BSD resolvers accept as loopback/private
        #expect(!FeedDisplay.isPublicHost("0177.0.0.1"))
        #expect(!FeedDisplay.isPublicHost("127.1"))
        #expect(!FeedDisplay.isPublicHost("0x7f.0.0.1"))
        #expect(!FeedDisplay.isPublicHost("0x7f000001"))
        #expect(!FeedDisplay.isPublicHost("2130706433"))
        #expect(!FeedDisplay.isPublicHost("169.254.169.254"))
        #expect(!FeedDisplay.isPublicHost("10.0.0.1"))

        // Zero-padded IPv6 documentation / Teredo / ULA / loopback forms
        #expect(!FeedDisplay.isPublicHost("[2001:00:0::1]"))
        #expect(!FeedDisplay.isPublicHost("[2001:0db8::1]"))
        #expect(!FeedDisplay.isPublicHost("[0:0:0:0:0:0:0:1]"))
        #expect(!FeedDisplay.isPublicHost("[::ffff:127.0.0.1]"))
        #expect(!FeedDisplay.isPublicHost("[fc00::1]"))

        // Legitimate public hosts & IPs still pass
        #expect(FeedDisplay.isPublicHost("i.imgur.com"))
        #expect(FeedDisplay.isPublicHost("1.1.1.1"))
        #expect(FeedDisplay.isPublicHost("2606:4700:4700::1111"))
    }

    @Test func pttReflowPreservesShortLineBreaksAfterJoinedParagraph() {
        // Line 1 is wide (>= 56 cols) so it wraps into line 2; line 2 is short, so line 3 must NOT merge into line 2.
        let wideLine = String(repeating: "測", count: 30) // 60 visual columns
        let doc: JSONValue = [
            "type": "doc",
            "content": .array([
                [
                    "type": "paragraph",
                    "content": .array([
                        ["type": "text", "text": .string(wideLine)],
                        ["type": "hardBreak"],
                        ["type": "text", "text": .string("結尾。")],
                        ["type": "hardBreak"],
                        ["type": "text", "text": .string("下一段開頭")],
                    ]),
                ],
            ]),
        ]
        let reflowed = PttReflow.reflowDoc(doc)
        let paraChildren = reflowed["content"]?[0]?["content"]?.arrayValue ?? []
        let lines = PttReflow.splitInlineIntoLines(paraChildren)
        #expect(lines.count == 2)
        #expect(lines[0].compactMap { $0["text"]?.stringValue }.joined() == "\(wideLine)結尾。")
        #expect(lines[1].compactMap { $0["text"]?.stringValue }.joined() == "下一段開頭")
    }

    // MARK: - TipTap Blank Detection & DocText Round-Trip

    @Test func docIsBlankTreatsRulesCardLinksAndUnknownNodesAsNonBlank() {
        let ruleDoc: JSONValue = ["type": "doc", "content": .array([["type": "horizontalRule"]])]
        #expect(!Doc.isBlank(ruleDoc))

        let cardLinkDoc: JSONValue = [
            "type": "doc",
            "content": .array([
                ["type": "paragraph", "content": .array([["type": "cardLink", "attrs": ["id": "c-1", "label": "Plan"]]])],
            ]),
        ]
        #expect(!Doc.isBlank(cardLinkDoc))

        let unknownTableDoc: JSONValue = [
            "type": "doc",
            "content": .array([["type": "table", "content": .array([])]]),
        ]
        #expect(!Doc.isBlank(unknownTableDoc))

        let emptyDoc: JSONValue = ["type": "doc", "content": .array([["type": "paragraph"]])]
        #expect(Doc.isBlank(emptyDoc))
    }

    @Test func docTextPreservesDeepHeadingsAndNeverNestsBlocksInsideParagraphs() {
        let context = EnvironmentValues().fontResolutionContext

        // Heading levels 4...6 must round-trip cleanly without collapsing to level 3.
        let deepHeadings: JSONValue = [
            "type": "doc",
            "content": .array([
                ["type": "heading", "attrs": ["level": 4], "content": [["type": "text", "text": "H4"]]],
                ["type": "heading", "attrs": ["level": 6], "content": [["type": "text", "text": "H6"]]],
            ]),
        ]
        let rtHeadings = DocText(doc: deepHeadings).doc(in: context)
        #expect(rtHeadings == deepHeadings)

        // Paragraph starting with a bold syntax prefix like "---" must not turn into a horizontalRule.
        let boldRulePara: JSONValue = [
            "type": "doc",
            "content": .array([
                ["type": "paragraph", "content": [["type": "text", "text": "---", "marks": [["type": "bold"]]]]],
            ]),
        ]
        let rtBoldRule = DocText(doc: boldRulePara).doc(in: context)
        #expect(rtBoldRule["content"]?[0]?["type"] == "paragraph")

        // Unknown block node inside a listItem must stay a sibling block, never nested inside paragraph.content.
        let unknownBlock: JSONValue = ["type": "customEmbed", "attrs": ["id": "emb-1"]]
        let listWithBlock: JSONValue = [
            "type": "doc",
            "content": .array([
                [
                    "type": "bulletList",
                    "content": .array([
                        [
                            "type": "listItem",
                            "content": .array([
                                ["type": "paragraph", "content": [["type": "text", "text": "Item"]]],
                                unknownBlock,
                            ]),
                        ],
                    ]),
                ],
            ]),
        ]
        let rtList = DocText(doc: listWithBlock).doc(in: context)
        let listItemBlocks = rtList["content"]?[0]?["content"]?[0]?["content"]?.arrayValue ?? []
        for block in listItemBlocks where block["type"] == "paragraph" {
            for child in block["content"]?.arrayValue ?? [] {
                #expect(child["type"] != "customEmbed")
            }
        }
        #expect(listItemBlocks.contains(unknownBlock))
    }

    // MARK: - Backup & Restore

    @Test func backupParseAcceptsUnknownColorOmittedTodoDueAndDoubleTimestamps() throws {
        let json = """
        {
          "format": "notes-app-backup",
          "version": 1,
          "vaults": [],
          "cards": [
            {
              "id": "b-1",
              "vaultId": "v1",
              "updatedAt": 1700000000000.5,
              "createdAt": 1699999999000.5,
              "type": "todo",
              "title": "Buy milk",
              "content": { "type": "doc", "content": [{ "type": "paragraph" }] },
              "tags": [],
              "status": "open",
              "color": "lavender-future"
            }
          ]
        }
        """
        let cards = try Backup.parse(Data(json.utf8))
        #expect(cards.count == 1)
        #expect(cards[0].id == "b-1")
        #expect(cards[0].updatedAt == 1_700_000_000_000)
        #expect(cards[0].createdAt == 1_699_999_999_000)
        #expect(cards[0].type == .todo)
        #expect(cards[0].due == nil)
        #expect(cards[0].color == nil)
        #expect(cards[0].payload["color"] == "lavender-future")
    }

    @Test func restoreFieldsClearsStaleTodoFieldsWhenRestoringNote() {
        let noteCard = Card(
            id: "c-restore",
            vaultId: "v1",
            updatedAt: 500,
            deleted: false,
            seq: 1,
            payload: [
                "type": "note",
                "title": "Plain note",
                "content": Doc.fromText("Body"),
                "tags": .array([]),
            ]
        )
        let fields = noteCard.restoreFields()
        #expect(fields["type"] == "note")
        #expect(fields["status"] == .null)
        #expect(fields["waiting"] == .null)
        #expect(fields["due"] == .null)
        #expect(fields["completedAt"] == .null)
    }

    // MARK: - Repository & SyncEngine Hardening

    @Test func lockedEncryptedConflictIsQueuedAndMaterializedOnUnlock() async throws {
        let key = SymmetricKey(size: .bits256)
        let encVault = Vault(
            id: "v-e2ee-conflict",
            name: "Secret",
            owner_id: "u1",
            lock: .pin,
            ai_access: .off,
            created_at: 2,
            pin: nil,
            hidden: false,
            encryption: ["v": 1]
        )
        let server = FakeServer()
        await server.setVaults([personal, encVault])

        let clockA = Clock(); clockA.now = 1_000
        let repoA = try await makeRepo(clockA)
        _ = try await repoA.applyAccess(vaults: [personal, encVault], shared: [])
        repoA.keyring.set(encVault.id, key: key)
        let syncA = SyncEngine(repo: repoA, api: server)

        let clockB = Clock(); clockB.now = 1_000
        let repoB = try await makeRepo(clockB)
        _ = try await repoB.applyAccess(vaults: [personal, encVault], shared: [])
        repoB.keyring.set(encVault.id, key: key)
        let syncB = SyncEngine(repo: repoB, api: server)

        // Create and sync initial card to both devices (use an explicit ID distinct from makeRepo's sequential `id-1` counter).
        let initial = try await repoA.createNote(id: "c-shared-e2ee", title: "Shared note", content: Doc.fromText("v1"), vaultId: encVault.id)
        await syncA.sync()
        await syncB.sync()

        // Device A edits with newer timestamp and pushes.
        clockA.now = 5_000
        _ = try await repoA.update(initial.id) { c in
            c.content = Doc.fromText("Winner from A")
        }
        await syncA.sync()

        // Device B edits with older timestamp, then LOCKS the vault before syncing (so conflict hits while sealed).
        clockB.now = 3_000
        _ = try await repoB.update(initial.id) { c in
            c.content = Doc.fromText("Loser from B")
            c.payload["customExtra"] = "keep-me"
        }
        repoB.keyring.forget(encVault.id)

        // Background sync hits serverWon while vault is locked -> queued instead of silently dropped.
        await syncB.sync()

        // Unlock vault and resolve pending conflicts -> conflict copy appears with B's text and custom field!
        repoB.keyring.set(encVault.id, key: key)
        try await repoB.resolvePendingConflicts(for: encVault.id)

        let allB = try await repoB.allCards().filter { $0.vaultId == encVault.id && !$0.deleted }
        #expect(allB.count == 2)
        let copy = try #require(allB.first(where: { $0.id != initial.id }))
        #expect(Doc.plainText(copy.content) == "Loser from B")
        #expect(copy.payload["customExtra"] == "keep-me")
        #expect(copy.title == "Shared note (conflict copy)")
    }

    @Test func syncEngineRefreshesAccessBeforePushPreventingPlaintextLeakToRemotelyEncryptedVault() async throws {
        let server = FakeServer()
        let plainVault = Vault(id: "v-remote-enc", name: "Work", owner_id: "u1", lock: .none, ai_access: .off, created_at: 2, pin: nil, hidden: false)
        await server.setVaults([personal, plainVault])

        let repo = try await makeRepo()
        _ = try await repo.applyAccess(vaults: [personal, plainVault], shared: [])
        let sync = SyncEngine(repo: repo, api: server)

        // Device writes a card offline while it still thinks the vault is unencrypted.
        let note = try await repo.createNote(title: "Offline sensitive", vaultId: plainVault.id)

        // Remotely, another device enabled E2EE on the vault before this device syncs.
        var encryptedVault = plainVault
        encryptedVault.lock = .pin
        encryptedVault.encryption = ["v": 1]
        await server.setVaults([personal, encryptedVault])

        await sync.sync()

        // Because SyncEngine refreshes vaults/applyAccess BEFORE push, keyring knows the vault is encrypted
        // and refuses to push the unsealed plaintext card over the wire!
        let pushed = await server.records[note.id]
        #expect(pushed == nil)
    }

    @Test func pullPreservesRecordPresentInBothRecordsAndGone() async throws {
        let server = FakeServer()
        let repo = try await makeRepo()
        let sync = SyncEngine(repo: repo, api: server)

        let payload = "{\"type\":\"note\",\"title\":\"Restored\",\"content\":{\"type\":\"doc\",\"content\":[]},\"tags\":[]}"
        let rec = CardRecord(id: "c-both", vault_id: personal.id, updated_at: 1000, deleted: false, seq: 1, payload: payload)
        await server.put(rec)
        await server.setGone(["c-both"])

        await sync.sync()

        let stored = try await repo.card("c-both")
        #expect(stored != nil)
        #expect(stored?.title == "Restored")
    }

    @Test func syncEngineNotifiesOnSyncedWhenRecordsReceiveSeq() async throws {
        let server = FakeServer()
        let repo = try await makeRepo()
        var syncedCount = 0
        let sync = SyncEngine(repo: repo, api: server, onSynced: { syncedCount += 1 })

        let note = try await repo.createNote(title: "Needs seq refresh")
        #expect(note.seq == 0)
        await sync.sync()

        #expect(syncedCount == 1)
        let after = try #require(try await repo.card(note.id))
        #expect(after.seq > 0)
    }

    @Test func sealedCardPreservesSilentFlagAndExpiresAt() async throws {
        let repo = try await makeRepo()
        let encVault = Vault(id: "v-sealed-meta", name: "E2EE", owner_id: "u1", lock: .pin, ai_access: .off, created_at: 2, pin: nil, hidden: false, encryption: ["v": 1])
        _ = try await repo.applyAccess(vaults: [personal, encVault], shared: [])

        let rec = CardRecord(
            id: "c-silent-sealed",
            vault_id: encVault.id,
            updated_at: 2000,
            deleted: false,
            seq: 5,
            payload: "e1:deadbeef",
            expires_at: 9_999_999,
            silent: true
        )
        try await repo.applyRemote([rec])

        let decoded = try #require(try await repo.card("c-silent-sealed"))
        #expect(decoded.sealed)
        #expect(decoded.silent)
        #expect(decoded.expiresAt == 9_999_999)
    }

    @Test func voiceLevelerAtomicLevelSafeUnderConcurrentAccess() async {
        let leveler = Voice.Leveler(initialLevel: -20.0)
        #expect(leveler.level == -20.0)

        await withTaskGroup(of: Void.self) { group in
            group.addTask {
                var samples = [Float](repeating: 0.25, count: 4096)
                for _ in 0..<20 {
                    samples.withUnsafeMutableBufferPointer { buf in
                        leveler.process(channels: [buf], frames: 4096, sampleRate: 44_100)
                    }
                }
            }
            group.addTask {
                for _ in 0..<200 {
                    if let lv = leveler.level {
                        #expect(lv.isFinite)
                    }
                }
            }
        }
        #expect(leveler.level != nil)
    }
}
