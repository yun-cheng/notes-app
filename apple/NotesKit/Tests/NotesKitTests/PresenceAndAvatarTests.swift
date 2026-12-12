import Foundation
import Testing

@testable import NotesKit

@Suite struct PresenceAndAvatarTests {
    private func makeVault(
        id: String = "v1",
        name: String = "Team",
        members: Int? = 2,
        chat: Vault.ChatSettings? = nil,
        myAliasId: String? = nil,
        peer: Vault.Peer? = nil
    ) -> Vault {
        Vault(
            id: id,
            name: name,
            owner_id: "me",
            lock: .none,
            ai_access: .off,
            created_at: 1000,
            pin: nil,
            hidden: false,
            role: .owner,
            members: members,
            encryption: nil,
            waiting: nil,
            members_need_pin: nil,
            withheld: nil,
            ai_access_override: nil,
            notify: nil,
            chat: chat,
            pinned_at: nil,
            my_alias: myAliasId != nil ? "Blue Otter" : nil,
            my_alias_id: myAliasId,
            peer: peer
        )
    }

    @Test func imageAvatarDetectionAndChatSettingsIcon() {
        #expect(Presence.isImageAvatar("https://example.com/a.jpg"))
        #expect(Presence.isImageAvatar("http://localhost:8787/a.png"))
        #expect(Presence.isImageAvatar("data:image/jpeg;base64,abc"))
        #expect(!Presence.isImageAvatar("🦊"))
        #expect(!Presence.isImageAvatar(""))
        #expect(!Presence.isImageAvatar(nil))

        let settings = Vault.ChatSettings(icon: "  🚀  ")
        #expect(settings.icon == "🚀")
        #expect(settings.normalized?.icon == "🚀")

        let tooLong = Vault.ChatSettings(icon: String(repeating: "a", count: 20))
        #expect(tooLong.icon == nil)
        #expect(tooLong.normalized == nil)
    }

    @Test func formatLastSeenAndSeenByAndTyping() {
        let now: Int64 = 1_700_000_000_000
        #expect(Presence.formatLastSeen(nil, now: now) == "")
        #expect(Presence.formatLastSeen(now - 20_000, now: now) == "Last seen just now")
        #expect(Presence.formatLastSeen(now - 5 * 60_000, now: now) == "Last seen 5m ago")
        #expect(Presence.formatLastSeen(now - 3 * 3_600_000, now: now) == "Last seen 3h ago")

        let members = [
            SpaceMemberPresence(id: "me", name: "Me", isYou: true, online: true, readAt: 9000),
            SpaceMemberPresence(id: "sam", name: "Sam", online: true, readAt: 5000),
            SpaceMemberPresence(id: "alex", name: "Alex", online: false, lastSeenAt: now - 120_000, readAt: 6000),
            SpaceMemberPresence(id: "kim", name: "Kim", online: false, readAt: 4000),
            SpaceMemberPresence(id: "lee", name: "Lee", online: false, readAt: 7000),
        ]
        let readers = Presence.seenBy(createdAt: 5000, members: members)
        #expect(readers.map(\.id) == ["sam", "alex", "lee"])
        #expect(Presence.formatSeenBy(readers) == "Seen by Sam, Alex and 1 other")
        #expect(Presence.formatSeenBy(Array(readers.prefix(2))) == "Seen by Sam and Alex")
        #expect(Presence.formatSeenBy(Array(readers.prefix(1))) == "Seen by Sam")

        #expect(Presence.formatTyping([]) == "")
        #expect(Presence.formatTyping([SpaceTypingUser(id: "1", name: "Sam")]) == "Sam is typing…")
        #expect(Presence.formatTyping([SpaceTypingUser(id: "1", name: "Sam"), SpaceTypingUser(id: "2", name: "Alex")]) == "Sam and Alex are typing…")
        #expect(Presence.formatTyping([
            SpaceTypingUser(id: "1", name: "Sam"),
            SpaceTypingUser(id: "2", name: "Alex"),
            SpaceTypingUser(id: "3", name: "Kim"),
            SpaceTypingUser(id: "4", name: "Lee"),
        ]) == "Sam, Alex and 2 others are typing…")
    }

    @Test func sharedHeaderSubtitleOneOnOneAndGroup() {
        let now: Int64 = 1_700_000_000_000
        let pair = makeVault(members: 2)
        let pairOnline = SpacePresenceResponse(
            members: [
                SpaceMemberPresence(id: "me", name: "Me", isYou: true, online: true),
                SpaceMemberPresence(id: "sam", name: "Sam", online: true),
            ]
        )
        let sub1 = Presence.sharedHeaderSubtitle(vault: pair, presence: pairOnline, now: now)
        #expect(sub1?.label == "Online")
        #expect(sub1?.online == true)

        let pairOffline = SpacePresenceResponse(
            members: [
                SpaceMemberPresence(id: "me", name: "Me", isYou: true, online: true),
                SpaceMemberPresence(id: "sam", name: "Sam", online: false, lastSeenAt: now - 10 * 60_000),
            ]
        )
        let sub2 = Presence.sharedHeaderSubtitle(vault: pair, presence: pairOffline, now: now)
        #expect(sub2?.label == "Last seen 10m ago")
        #expect(sub2?.online == false)

        let group = makeVault(members: 4)
        let groupPres = SpacePresenceResponse(
            members: [
                SpaceMemberPresence(id: "me", name: "Me", isYou: true, online: true),
                SpaceMemberPresence(id: "sam", name: "Sam", online: true),
                SpaceMemberPresence(id: "alex", name: "Alex", online: true),
                SpaceMemberPresence(id: "kim", name: "Kim", online: false),
            ]
        )
        let sub3 = Presence.sharedHeaderSubtitle(vault: group, presence: groupPres, now: now)
        #expect(sub3?.label == "2 online · 4 members")
        #expect(sub3?.online == true)
    }

    @Test func telegramPresenceStatusTypingAndTlHelpers() {
        let now: Int64 = 1_700_000_000_000
        let onlineP = TelegramChatPresence(peerId: 42, readOutboxMaxId: 100, status: .online, nextOfflineAt: now + 60_000)
        #expect(Presence.isTelegramOnline(onlineP, now: now))
        #expect(Presence.formatTelegramStatus(onlineP, now: now) == ("Online", true))

        let expiredP = TelegramChatPresence(peerId: 42, status: .online, nextOfflineAt: now - 120_000)
        #expect(!Presence.isTelegramOnline(expiredP, now: now))
        #expect(Presence.formatTelegramStatus(expiredP, now: now) == ("Last seen 2m ago", false))

        #expect(Presence.formatTelegramStatus(TelegramChatPresence(status: .recently), now: now) == ("Last seen recently", false))
        #expect(Presence.formatTelegramStatus(TelegramChatPresence(status: .bot), now: now) == ("Bot", false))

        #expect(Presence.formatTelegramTyping([TelegramTypingEntry(id: "u1", name: "Alice", action: .recording, until: now + 5000)]) == "Alice is recording a voice message…")
        #expect(Presence.formatTelegramTyping([TelegramTypingEntry(id: "u1", name: "Alice", action: .uploading, until: now + 5000)]) == "Alice is sending media…")

        // Verify supplemental Layer-236 TL methods are registered in TlSchema.shared.
        #expect(TlSchema.shared.byName["messages.readHistory"] != nil)
        #expect(TlSchema.shared.byName["channels.readHistory"] != nil)
        #expect(TlSchema.shared.byName["messages.setTyping"] != nil)

        // Verify TL status & action parsers.
        let parsedOnline = TelegramMtProtoClient.parseUserStatus(TlObject("userStatusOnline", ["expires": .int(1_700_000_100)]))
        #expect(parsedOnline?.status == .online)
        #expect(parsedOnline?.nextOfflineAt == 1_700_000_100_000)
        #expect(TelegramMtProtoClient.parseTypingAction(TlObject("sendMessageRecordAudioAction")) == .recording)
        #expect(TelegramMtProtoClient.parseTypingAction(TlObject("sendMessageCancelAction")) == nil)
    }

    @Test func ownAuthorRespectsAnonymousAlias() {
        let anonVault = makeVault(myAliasId: "anon:123")
        #expect(Presence.isOwnAuthor("me", accountId: "me", vault: anonVault))
        #expect(Presence.isOwnAuthor("anon:123", accountId: "me", vault: anonVault))
        #expect(!Presence.isOwnAuthor("anon:999", accountId: "me", vault: anonVault))
    }
}
