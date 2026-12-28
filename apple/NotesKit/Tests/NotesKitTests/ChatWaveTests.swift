import Foundation
import Testing
@testable import NotesKit

struct ChatWaveTests {
    private func makeEntry(
        id: String,
        vaultId: String = "v1",
        createdAt: Int64 = 1_000_000,
        title: String = "Secret text",
        extra: [String: JSONValue] = [:]
    ) -> Card {
        var payload: [String: JSONValue] = [
            "type": .string("note"),
            "title": .string(title),
            "content": .object([
                "type": .string("doc"),
                "content": .array([
                    .object(["type": .string("paragraph"), "content": .array([.object(["type": .string("text"), "text": .string("Body words")])])])
                ])
            ]),
            "tags": .array([]),
            "createdAt": .int(createdAt),
        ]
        for (k, v) in extra { payload[k] = v }
        return Card(id: id, vaultId: vaultId, updatedAt: createdAt, deleted: false, seq: 1, payload: payload)
    }

    @Test func effectiveExpiresAtUsesMinimumDeadline() {
        let c = makeEntry(id: "c1", createdAt: 10_000, extra: ["expiresAt": .int(20_000)])
        let slow = Vault.ChatSettings(autoDeleteSeconds: 300)
        let fast = Vault.ChatSettings(autoDeleteSeconds: 5)
        #expect(c.effectiveExpiresAt(chat: slow) == 20_000)
        #expect(c.effectiveExpiresAt(chat: fast) == 15_000)
        #expect(c.isExpired(chat: fast, now: 15_000))
        #expect(!c.isExpired(chat: fast, now: 14_999))

        let service = makeEntry(id: "c2", createdAt: 10_000, extra: ["service": .string("joined")])
        #expect(service.effectiveExpiresAt(chat: fast) == nil)
    }

    @Test func viewOnceMasksTitleReplySearchContainsMapAndScheduling() {
        let loc = CardLocation(lat: 37.77, lng: -122.41, label: "SF")
        let c = makeEntry(id: "vo1", title: "Top Secret", extra: ["viewOnce": .bool(true), "location": loc.json])
        #expect(c.viewOnce)
        #expect(c.displayTitle == "View-once message")
        #expect(CardReply.of(c).preview == "View-once message")
        #expect(makeEntry(id: "vo2", extra: ["viewOnce": .bool(true), "media": .string("photo")]).displayTitle == "View-once photo")
        #expect(makeEntry(id: "vo3", extra: ["viewOnce": .bool(true), "media": .string("video")]).displayTitle == "View-once video")
        #expect(!Stream.contains(c, .location))

        let idx = CardIndex([c])
        let search = CardSearch(idx)
        #expect(search.search("Secret").isEmpty)
        #expect(search.search("Body").isEmpty)
        #expect(MapPoints.of([c]).isEmpty)

        let v = Vault(id: "v1", name: "Room", owner_id: "me", lock: .none, ai_access: .write, created_at: 1000, pin: nil, hidden: false, role: .owner, members: 2)
        #expect(!EntryReminders.canScheduleExistingCard(c, vault: v, lockedVaults: [], canManage: true, viewOnly: false))
        #expect(BigEmoji.of(makeEntry(id: "vo2", title: "", extra: [
            "viewOnce": .bool(true),
            "content": .object(["type": .string("doc"), "content": .array([.object(["type": .string("paragraph"), "content": .array([.object(["type": .string("text"), "text": .string("🔥")])])])])])
        ])) == nil)
        #expect(Aliases.redactInviteTokens(in: "GET /join-folder/secretToken123") == "GET /join-folder/[redacted]")
    }

    @Test func liveLocationProducesLiveMapPoints() {
        let now: Int64 = 100_000
        let loc = CardLocation(lat: 37.77, lng: -122.41, label: "Live")
        let live = LiveLocation(expiresAt: 200_000, active: true, updatedAt: 95_000)
        let active = makeEntry(id: "l1", extra: ["location": loc.json, "liveLocation": live.json])
        #expect(active.isActiveLiveLocation(now: now))
        let pts = MapPoints.of([active], now: now)
        #expect(pts.count == 1)
        #expect(pts[0].isLive)

        var stoppedLive = live
        stoppedLive.active = false
        let stopped = makeEntry(id: "l2", extra: ["location": loc.json, "liveLocation": stoppedLive.json])
        #expect(!stopped.isActiveLiveLocation(now: now))
        let ptsStopped = MapPoints.of([stopped], now: now)
        #expect(ptsStopped.count == 1)
        #expect(!ptsStopped[0].isLive)
    }

    @Test func vaultArchivedAtAndQuietUnread() {
        let v0 = VaultOps.newLocalVault(id: "v1", ownerId: "me", changes: VaultChanges(name: "Room"), now: 1_000)
        #expect(!v0.isArchived)
        let v1 = VaultOps.apply(VaultChanges(archived_at: .some(5_000)), to: v0)
        #expect(v1.isArchived)
        #expect(v1.archived_at == 5_000)
        let v2 = VaultOps.apply(VaultChanges(archived_at: .some(nil)), to: v1)
        #expect(!v2.isArchived)
        #expect(v2.archived_at == nil)

        var archivedShared = v1
        archivedShared.members = 2
        let msg = makeEntry(id: "m1", vaultId: "v1", createdAt: 2_000, extra: ["author": CardAuthor(id: "other", name: "Bob").json])
        let idx = CardIndex([msg])
        let unread = VaultSeen.unreadCounts(index: idx, sharedInto: [:], vaults: [archivedShared], locked: [], accountId: "me", seen: [:])
        #expect(unread.isEmpty)
    }

    @Test func cardToScheduledPayloadStripsEphemeralKeys() {
        let loc = CardLocation(lat: 1.0, lng: 2.0)
        let live = LiveLocation(expiresAt: 200, active: true, updatedAt: 150)
        let c = makeEntry(
            id: "c1",
            extra: ["expiresAt": .int(999), "viewOnce": .bool(true), "liveLocation": live.json, "location": loc.json]
        )
        let payload = EntryReminders.cardToScheduledPayload(c, sendAt: 5000)
        #expect(payload["expiresAt"] == nil)
        #expect(payload["viewOnce"] == nil)
        #expect(payload["liveLocation"] == nil)
        #expect(payload["location"] != nil)
    }

    @Test func aFolderLinkSaysWhatItAllowsAndWhatIsLeft() throws {
        #expect(FolderInviteWords.role("viewer") == "Can view and comment")
        #expect(FolderInviteWords.role("editor") == "Can edit")
        #expect(FolderInviteWords.used(FolderInviteLink(token: "t", name: "n", maxUses: 5, uses: 1)) == "Used 1/5 time")
        #expect(FolderInviteWords.used(FolderInviteLink(token: "t", name: "n")) == "Used 0 times")
        let us = Locale(identifier: "en_US"), utc = TimeZone(identifier: "UTC")!
        func preview(_ json: String) throws -> FolderInvitePreview { try JSONDecoder().decode(FolderInvitePreview.self, from: Data(json.utf8)) }
        let limited = try preview(#"{"name":"n","role":"viewer","spaces":[],"expiresAt":1799064000000,"remainingUses":1}"#)
        #expect(FolderInviteWords.limits(limited, locale: us, timeZone: utc) == "Expires Jan 4, 2027 · 1 use left")
        let open = try preview(#"{"name":"n","role":"viewer","spaces":[],"expiresAt":null,"remainingUses":null}"#)
        #expect(FolderInviteWords.limits(open, locale: us, timeZone: utc) == nil)
    }
}
