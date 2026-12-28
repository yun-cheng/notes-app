import Foundation
import Testing

@testable import NotesKit

@Suite struct ChatPolishTests {
    private func makeVault(
        id: String,
        name: String,
        owner: String = "me",
        members: Int? = 1,
        role: Vault.Role = .owner,
        lock: Vault.Lock = .none,
        withheld: Bool? = nil,
        createdAt: Int64 = 1000,
        chat: Vault.ChatSettings? = nil
    ) -> Vault {
        Vault(
            id: id,
            name: name,
            owner_id: owner,
            lock: lock,
            ai_access: .off,
            created_at: createdAt,
            pin: nil,
            hidden: false,
            role: role,
            members: members,
            encryption: nil,
            waiting: nil,
            members_need_pin: nil,
            withheld: withheld,
            ai_access_override: nil,
            notify: nil,
            chat: chat,
            pinned_at: nil
        )
    }

    private func makeCard(
        id: String,
        vaultId: String = "v1",
        type: CardType = .note,
        title: String = "",
        text: String = "hello",
        authorId: String? = "other",
        authorName: String? = "Sam",
        createdAt: Int64 = 1000,
        archived: Bool = false,
        deleted: Bool = false,
        service: ServiceKind? = nil,
        forwardedFrom: String? = nil
    ) -> Card {
        var payload: [String: JSONValue] = [
            "type": .string(type.rawValue),
            "title": .string(title),
            "content": text.isEmpty ? Doc.empty : Doc.fromText(text),
            "tags": [],
            "createdAt": .int(createdAt),
        ]
        if let authorId, let authorName {
            payload["author"] = CardAuthor(id: authorId, name: authorName).json
        }
        if archived { payload["archived"] = true }
        if let service { payload["service"] = .string(service.rawValue) }
        if let forwardedFrom { payload["forwardedFrom"] = .string(forwardedFrom) }
        return Card(id: id, vaultId: vaultId, updatedAt: createdAt, deleted: deleted, seq: 0, payload: payload)
    }

    // MARK: - SeenEntry & VaultSeen

    @Test func seenEntryParsesObjectAndLegacyNumber() {
        #expect(SeenEntry(.int(5000)) == SeenEntry(at: 5000))
        #expect(SeenEntry(.object(["at": .int(7000)])) == SeenEntry(at: 7000))
        #expect(SeenEntry(.object(["at": .int(7000), "unread": true])) == SeenEntry(at: 7000, unread: true))
        #expect(SeenEntry(.int(-5)) == nil)
        #expect(SeenEntry(.string("nope")) == nil)

        let entry = SeenEntry(at: 9000, unread: true)
        #expect(SeenEntry(entry.json) == entry)
    }

    @Test func vaultSeenMergeAndTransitions() {
        // Advancing watermark clears manual unread.
        let markedUnread = VaultSeen.markUnread(local: SeenEntry(at: 1000))
        #expect(markedUnread == SeenEntry(at: 1000, unread: true))
        #expect(VaultSeen.markUnread(local: markedUnread) == nil)

        let cleared = VaultSeen.markSeen(local: markedUnread, at: 500)
        #expect(cleared == SeenEntry(at: 1000))
        #expect(VaultSeen.markSeen(local: cleared, at: 1000) == nil)

        // Remote older watermark never regresses local unless remote toggled manual unread.
        #expect(VaultSeen.mergeRemote(local: SeenEntry(at: 5000), remote: SeenEntry(at: 3000)) == nil)
        #expect(VaultSeen.mergeRemote(local: SeenEntry(at: 5000), remote: SeenEntry(at: 3000, unread: true)) == SeenEntry(at: 5000, unread: true))
        #expect(VaultSeen.mergeRemote(local: SeenEntry(at: 5000, unread: true), remote: SeenEntry(at: 6000)) == SeenEntry(at: 6000))
    }

    @Test func unreadCountsSharedTelegramAndManual() {
        let personal = makeVault(id: "v-personal", name: "Personal", members: 1)
        let shared = makeVault(id: "v-shared", name: "Team", members: 3)
        let tgFresh = makeVault(id: "v-tg-fresh", name: "Archive Chat", members: 1, chat: Vault.ChatSettings(telegram: .init(chat: "c1", personal: false)))
        let tgVisited = makeVault(id: "v-tg-vis", name: "Alice TG", members: 1, chat: Vault.ChatSettings(telegram: .init(chat: "c2", personal: true)))
        let tgSaved = makeVault(id: "v-tg-saved", name: "Saved", members: 1, chat: Vault.ChatSettings(telegram: .init(chat: "c3", me: "user3", saved: true)))
        let locked = makeVault(id: "v-locked", name: "Secret", members: 2, lock: .pin)
        var hiddenLocked = makeVault(id: "v-hidden", name: "Ghost", members: 2, lock: .pin)
        hiddenLocked.hidden = true

        let cards = [
            makeCard(id: "c1", vaultId: "v-shared", authorId: "sam", authorName: "Sam", createdAt: 1000),
            makeCard(id: "c2", vaultId: "v-shared", authorId: "sam", authorName: "Sam", createdAt: 2000),
            makeCard(id: "c3", vaultId: "v-shared", authorId: "me", authorName: "Me", createdAt: 3000),
            makeCard(id: "c4", vaultId: "v-tg-fresh", authorId: "bob", authorName: "Bob", createdAt: 2000),
            makeCard(id: "c5", vaultId: "v-tg-vis", authorId: "alice", authorName: "Alice", createdAt: 1500),
            makeCard(id: "c6", vaultId: "v-tg-vis", authorId: "alice", authorName: "Alice", createdAt: 2500),
            makeCard(id: "c7", vaultId: "v-tg-saved", authorId: "other", authorName: "Other", createdAt: 2500),
            makeCard(id: "c8", vaultId: "v-locked", authorId: "sam", authorName: "Sam", createdAt: 2500),
            makeCard(id: "c9", vaultId: "v-hidden", authorId: "sam", authorName: "Sam", createdAt: 2500),
        ]
        let index = CardIndex(cards, locked: ["v-locked", "v-hidden"])
        var withheld = makeVault(id: "v-withheld", name: "Pending", members: 2)
        withheld.withheld = true
        let seen: [String: SeenEntry] = [
            "v-personal": SeenEntry(at: 0, unread: true),
            "v-shared": SeenEntry(at: 1500),
            "v-tg-vis": SeenEntry(at: 2000),
            "v-tg-saved": SeenEntry(at: 1000),
            "v-locked": SeenEntry(at: 0, unread: true),
            "v-hidden": SeenEntry(at: 0, unread: true),
            "v-withheld": SeenEntry(at: 0, unread: true),
        ]
        let counts = VaultSeen.unreadCounts(
            index: index,
            sharedInto: [:],
            vaults: [personal, shared, tgFresh, tgVisited, tgSaved, locked, hiddenLocked, withheld],
            locked: ["v-locked", "v-hidden"],
            accountId: "me",
            seen: seen
        )
        #expect(counts["v-personal"] == 1)
        #expect(counts["v-shared"] == 1)
        #expect(counts["v-tg-fresh"] == nil) // fresh archive import stays calm
        #expect(counts["v-tg-vis"] == 1)
        #expect(counts["v-tg-saved"] == nil)
        #expect(counts["v-locked"] == 1)
        #expect(counts["v-hidden"] == nil) // locked hidden space never inflates unread totals
        #expect(counts["v-withheld"] == nil)
    }

    @Test func lockedDisplayWireStyleNormalizationAndResolution() throws {
        // Server/Web/Android wire JSON uses `"style"`, never `"mode"`.
        let serverJSON = Data(#"{"style":"disguise","name":"  Groceries\r\n   List ","icon":"🛒","preview":"Milk\t\tand   eggs"}"#.utf8)
        let decoded = try JSONDecoder().decode(Vault.LockedDisplay.self, from: serverJSON)
        #expect(decoded.mode == .disguise)
        #expect(decoded.name == "Groceries List")
        #expect(decoded.icon == "🛒")
        #expect(decoded.preview == "Milk and eggs")

        let reencoded = String(data: try JSONEncoder().encode(decoded), encoding: .utf8)!
        #expect(reencoded.contains(#""style":"disguise""#))
        #expect(!reencoded.contains(#""mode""#))

        // Unknown/missing style falls back to discreet and strips disguise fields.
        let fallback = try JSONDecoder().decode(Vault.LockedDisplay.self, from: Data(#"{"name":"Secret"}"#.utf8))
        #expect(fallback.mode == .discreet)
        #expect(fallback.name == nil)
        #expect(fallback.normalized == nil)

        // Caps match server/web/android (60 / 16 / 80).
        let over = Vault.LockedDisplay(
            mode: .disguise,
            name: String(repeating: "a", count: 80),
            icon: String(repeating: "b", count: 30),
            preview: String(repeating: "c", count: 120)
        )
        #expect(over.name?.utf16.count == 60)
        #expect(over.icon?.utf16.count == 16)
        #expect(over.preview?.utf16.count == 80)

        var disguised = makeVault(id: "v1", name: "Private Diary", lock: .pin, chat: Vault.ChatSettings(icon: "📓"))
        disguised.locked_display = Vault.LockedDisplay(mode: .disguise, name: "Groceries", preview: "Milk")
        let dRes = disguised.resolveLockedDisplay(locked: true)
        #expect(dRes.name == "Groceries")
        #expect(dRes.icon == "📓")
        #expect(dRes.preview == "Milk")
        #expect(!dRes.showLockIcon)
        #expect(dRes.isDisguised)
        #expect(dRes.style == .disguise)
        #expect(disguised.usesDiscreetUnlockScreen)

        var readingList = makeVault(id: "v-reading", name: "Private journal", lock: .pin)
        readingList.locked_display = Vault.LockedDisplay(mode: .disguise, name: "Reading list", icon: "📚", preview: "3 articles saved")
        let rRes = readingList.resolveLockedDisplay(locked: true)
        #expect(rRes.name == "Reading list")
        #expect(rRes.icon == "📚")
        #expect(rRes.preview == "3 articles saved")
        #expect(!rRes.showLockIcon)
        #expect(rRes.isDisguised)
        #expect(rRes.style == .disguise)
        #expect(readingList.usesDiscreetUnlockScreen)

        let plainPin = makeVault(id: "v-plain", name: "Diary", lock: .pin)
        #expect(!plainPin.usesDiscreetUnlockScreen)

        var padlock = disguised
        padlock.locked_display = Vault.LockedDisplay(mode: .locked)
        let pRes = padlock.resolveLockedDisplay(locked: true)
        #expect(pRes.name == "Private Diary")
        #expect(pRes.icon == nil)
        #expect(pRes.preview == "Locked")
        #expect(pRes.showLockIcon)
        #expect(!padlock.usesDiscreetUnlockScreen)

        var hidden = padlock
        hidden.hidden = true
        let hRes = hidden.resolveLockedDisplay(locked: true)
        #expect(hRes.name == "Notes")
        #expect(hRes.icon == nil)
        #expect(hRes.preview == nil)
        #expect(!hRes.showLockIcon)
        #expect(!hRes.isDisguised)
        #expect(hidden.usesDiscreetUnlockScreen)
    }

    @Test func vaultOpsApplyClearsPinAndHandlesNonOwnerE2EEMember() {
        var pinVault = makeVault(id: "v-pin", name: "Diary", lock: .pin)
        pinVault.pin = .object(["salt": .string("s"), "hash": .string("h")])
        pinVault.hidden = true
        pinVault.locked_display = Vault.LockedDisplay(mode: .locked)

        let unlocked = VaultOps.apply(VaultChanges(pin: .some(nil)), to: pinVault)
        #expect(unlocked.lock == .none)
        #expect(unlocked.pin == nil)
        #expect(!unlocked.hidden)
        #expect(unlocked.locked_display == nil)

        var memberE2EE = makeVault(id: "v-e2ee", name: "Shared Secret", owner: "owner", role: .editor, lock: .pin)
        memberE2EE.encryption = .object(["version": .int(1), "member": .object(["public": .string("pk"), "grant": .string("g")])])
        let cleared = VaultOps.apply(VaultChanges(pin: .some(nil)), to: memberE2EE)
        #expect(cleared.lock == .none)
        #expect(cleared.withheld == true)
        #expect(cleared.encryption?["member"] == .null)

        // While awaiting the owner's grant, a withheld E2EE member keeps lock == .none.
        let requested = VaultOps.apply(
            VaultChanges(encryption: .some(.object(["version": .int(1), "member": .object(["public": .string("pk2")])]))),
            to: cleared
        )
        #expect(requested.lock == .none)
        #expect(requested.withheld == true)

        // Creating an encrypted vault offline never keeps a PBKDF2 PIN hash alongside encryption.
        let localE2EE = VaultOps.newLocalVault(
            id: "v-new",
            ownerId: "me",
            changes: VaultChanges(
                name: "Vault",
                pin: .some(.object(["hash": .string("h")])),
                encryption: .some(.object(["version": .int(1), "wrapped": .string("w")]))
            ),
            now: 1000
        )
        #expect(localE2EE.pin == nil)
        #expect(localE2EE.lock == .pin)
    }

    @Test func cardIndexUpdatingInvalidatesLockedMetadataOnChange() {
        let c1 = makeCard(id: "c1", vaultId: "v-lock", authorId: "sam", authorName: "Sam", createdAt: 1000)
        let initial = CardIndex([c1], locked: ["v-lock"])
        #expect(initial.lockedLastAt["v-lock"] == 1000)
        #expect(initial.lockedActivity["v-lock"]?.count == 1)

        var c1Archived = c1
        c1Archived.payload["archived"] = true
        let afterArchive = initial.updating(nextCards: [c1Archived], locked: ["v-lock"])
        #expect(afterArchive.lockedLastAt["v-lock"] == nil)
        #expect(afterArchive.lockedActivity["v-lock"] == nil)
    }

    @Test func unreadDividerPlacementAndSkipping() {
        let shared = makeVault(id: "v1", name: "Team", members: 2)
        let items: [StreamItem] = [
            StreamItem(card: makeCard(id: "c1", authorId: "sam", authorName: "Sam", createdAt: 1000), day: "2026-12-12", at: 1000),
            StreamItem(card: makeCard(id: "c2", authorId: "me", authorName: "Me", createdAt: 2000), day: "2026-12-12", at: 2000),
            StreamItem(card: makeCard(id: "c3", authorId: "sam", authorName: "Sam", createdAt: 2500, service: .pinned), day: "2026-12-12", at: 2500),
            StreamItem(card: makeCard(id: "c4", authorId: "sam", authorName: "Sam", createdAt: 3000), day: "2026-12-12", at: 3000),
            StreamItem(card: makeCard(id: "c5", authorId: "sam", authorName: "Sam", createdAt: 4000), day: "2026-12-12", at: 4000),
        ]
        let divider = VaultSeen.unreadDivider(items: items, vault: shared, prevSeen: SeenEntry(at: 1500), accountId: "me")
        #expect(divider == VaultSeen.UnreadDivider(beforeId: "c4", count: 2))
        #expect(divider?.label == "2 unread messages")

        let single = VaultSeen.unreadDivider(items: items, vault: shared, prevSeen: SeenEntry(at: 3500), accountId: "me")
        #expect(single == VaultSeen.UnreadDivider(beforeId: "c5", count: 1))
        #expect(single?.label == "1 unread message")

        // Unvisited Telegram chat (members == 1, prevSeen == 0) shows no divider.
        let tg = makeVault(id: "v2", name: "TG", members: 1, chat: Vault.ChatSettings(telegram: .init(chat: "c1", personal: false)))
        #expect(VaultSeen.unreadDivider(items: items, vault: tg, prevSeen: nil, accountId: "me") == nil)
    }

    // MARK: - Quote Reply

    @Test func cardReplyQuoteNormalizationAndRoundTrip() {
        #expect(CardReply.normalizeQuote("   ") == nil)
        #expect(CardReply.normalizeQuote("hello\n\t  world  ") == "hello world")
        let long = String(repeating: "a", count: 300)
        #expect(CardReply.normalizeQuote(long)?.count == 240)

        let card = makeCard(id: "orig-1", text: "A very long message with interesting details", authorId: "sam", authorName: "Sam")
        let reply = CardReply.of(card, quote: "  interesting\n details  ")
        #expect(reply.id == "orig-1")
        #expect(reply.authorName == "Sam")
        #expect(reply.quote == "interesting details")
        #expect(reply.preview == "interesting details")
        #expect(reply.displaySnippet(live: card) == "“interesting details”")

        let decoded = CardReply(reply.json)
        #expect(decoded == reply)

        let plainReply = CardReply.of(card)
        #expect(plainReply.quote == nil)
        #expect(plainReply.displaySnippet(live: card) == card.displayTitle)
    }

    // MARK: - Forwarding

    @Test func forwardDestinationsFilteringAndOrdering() {
        let v1 = makeVault(id: "v1", name: "Second", createdAt: 2000)
        let v2 = makeVault(id: "v2", name: "First", createdAt: 1000)
        let vLocked = makeVault(id: "v3", name: "Locked", lock: .pin, createdAt: 500)
        let vViewer = makeVault(id: "v4", name: "Read-only", role: .viewer, createdAt: 600)
        let vAdminOnly = makeVault(id: "v5", name: "Announcements", role: .editor, createdAt: 700, chat: Vault.ChatSettings(onlyAdminsPost: true))
        let vWithheld = makeVault(id: "v6", name: "Pending", withheld: true, createdAt: 800)

        let dests = Forwarding.destinations(
            vaults: [v1, v2, vLocked, vViewer, vAdminOnly, vWithheld],
            locked: ["v3"]
        )
        #expect(dests.map(\.id) == ["v2", "v1"])
    }

    @Test func forwardAttributionAndDocRemapping() {
        let alreadyFwd = makeCard(id: "c1", authorId: "sam", authorName: "Sam", forwardedFrom: "Alice")
        #expect(Forwarding.attribution(for: alreadyFwd, sourceVaultName: "Team") == "Alice")

        let authored = makeCard(id: "c2", authorId: "sam", authorName: "Sam")
        #expect(Forwarding.attribution(for: authored, sourceVaultName: "Team") == "Sam")

        let unauthored = makeCard(id: "c3", authorId: nil, authorName: nil)
        #expect(Forwarding.attribution(for: unauthored, sourceVaultName: "Quick Notes") == "Quick Notes")

        let doc: JSONValue = [
            "type": "doc",
            "content": [
                [
                    "type": "photo",
                    "attrs": [
                        "id": "p1",
                        "tgFileId": "tg-123",
                        "original": ["id": "p1.orig", "mime": "image/jpeg"],
                        "motion": ["id": "p1.motion", "mime": "video/mp4"],
                        "edited": "p1-edit",
                    ],
                ],
                [
                    "type": "file",
                    "attrs": [
                        "id": "f1",
                        "name": "clip.mp4",
                        "poster": "f1.poster",
                        "tgFileId": "tg-456",
                    ],
                ],
            ],
        ]
        var renamed: [String: String?] = [
            "p1": "p2",
            "p1.orig": "p2.orig",
            "p1-edit": "p2-edit",
            "f1": "f2",
            "f1.poster": "f2.poster",
        ]
        renamed["p1.motion"] = .some(nil)
        let prepared = Forwarding.prepareDoc(doc, renamed: renamed, stripTelegramIds: true)
        let nodes = prepared["content"]?.arrayValue ?? []
        #expect(nodes.count == 2)
        let pAttrs = nodes[0]["attrs"]?.objectValue
        #expect(pAttrs?["id"] == "p2")
        #expect(pAttrs?["tgFileId"] == nil)
        #expect(pAttrs?["original"]?["id"] == "p2.orig")
        #expect(pAttrs?["motion"] == nil)
        #expect(pAttrs?["edited"] == "p2-edit")

        let fAttrs = nodes[1]["attrs"]?.objectValue
        #expect(fAttrs?["id"] == "f2")
        #expect(fAttrs?["poster"] == "f2.poster")
        #expect(fAttrs?["tgFileId"] == nil)

        // Keeping tgFileId when destination is a Telegram space.
        let keptTg = Forwarding.prepareDoc(doc, renamed: renamed, stripTelegramIds: false)
        #expect(keptTg["content"]?.arrayValue?[0]["attrs"]?["tgFileId"] == "tg-123")

        #expect(Forwarding.summaryMessage(count: 1, destinationName: "Team", failedAttachments: 0) == "Forwarded to “Team”")
        #expect(Forwarding.summaryMessage(count: 2, destinationName: "Team", failedAttachments: 1) == "Forwarded 2 entries to “Team” (1 attachment not available offline)")

        let callCard = Card(
            id: "call-1", vaultId: "v1", updatedAt: 100, deleted: false, seq: 1,
            payload: [
                "type": "note", "title": "", "content": Doc.empty, "createdAt": .int(100),
                "call": CallInfo(kind: .voice, outcome: .missed).json,
            ]
        )
        #expect(Forwarding.forwardableCards([callCard, unauthored]).map(\.id) == [unauthored.id])
    }
}
