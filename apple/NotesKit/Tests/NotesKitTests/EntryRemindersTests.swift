import CryptoKit
import Foundation
import Testing
@testable import NotesKit

@Suite("EntryReminders")
struct EntryRemindersTests {
    private var utcCalendar: Calendar {
        var c = Calendar(identifier: .gregorian)
        c.timeZone = TimeZone(secondsFromGMT: 0)!
        return c
    }

    @Test("Builds Telegram-style presets in ascending future order")
    func presets() {
        let cal = utcCalendar
        let morningDate = cal.date(from: DateComponents(year: 2026, month: 12, day: 16, hour: 10, minute: 0))!
        let morning = Int64(morningDate.timeIntervalSince1970 * 1000)
        let list = EntryReminders.buildPresets(now: morning, calendar: cal, locale: Locale(identifier: "en_US"))
        #expect(list.map(\.id) == ["20m", "1h", "3h", "tonight", "tomorrow", "next-mon"])
        #expect(list.allSatisfy { $0.at > morning })

        let lateDate = cal.date(from: DateComponents(year: 2026, month: 12, day: 16, hour: 19, minute: 45))!
        let late = Int64(lateDate.timeIntervalSince1970 * 1000)
        let lateList = EntryReminders.buildPresets(now: late, calendar: cal, locale: Locale(identifier: "en_US"))
        #expect(!lateList.contains(where: { $0.id == "tonight" }))

        let sundayDate = cal.date(from: DateComponents(year: 2026, month: 12, day: 20, hour: 10, minute: 0))!
        let sunday = Int64(sundayDate.timeIntervalSince1970 * 1000)
        #expect(!EntryReminders.buildPresets(now: sunday, calendar: cal, locale: Locale(identifier: "en_US")).contains(where: { $0.id == "next-mon" }))

        let mondayDate = cal.date(from: DateComponents(year: 2026, month: 12, day: 21, hour: 10, minute: 0))!
        let monday = Int64(mondayDate.timeIntervalSince1970 * 1000)
        #expect(EntryReminders.buildPresets(now: monday, calendar: cal, locale: Locale(identifier: "en_US")).contains(where: { $0.id == "next-mon" }))
    }

    @Test("Formats reminder times and compact badges")
    func formatting() {
        let cal = utcCalendar
        let nowDate = cal.date(from: DateComponents(year: 2026, month: 12, day: 16, hour: 14, minute: 0))!
        let now = Int64(nowDate.timeIntervalSince1970 * 1000)
        let locale = Locale(identifier: "en_US")
        #expect(EntryReminders.formatReminderTime(now - 1000, now: now, calendar: cal, locale: locale) == "Due now")
        #expect(EntryReminders.formatReminderTime(now + 20 * 60_000, now: now, calendar: cal, locale: locale) == "in 20m")
        #expect(EntryReminders.formatReminderBadge(now + 20 * 60_000, now: now, calendar: cal, locale: locale) == "20m")
        #expect(!EntryReminders.formatReminderTime(now + 59 * 60_000 + 45_000, now: now, calendar: cal, locale: locale).contains("60m"))
        #expect(!EntryReminders.formatReminderBadge(now + 59 * 60_000 + 45_000, now: now, calendar: cal, locale: locale).contains("60m"))
        #expect(EntryReminders.formatReminderTime(now + 2 * 3_600_000, now: now, calendar: cal, locale: locale).hasPrefix("Today "))
    }

    @Test("Converts sent entries to clean scheduled payloads and round-trips E2EE")
    func conversionsAndCrypto() throws {
        let sendAt: Int64 = 1_800_000_000_000
        let sent = Card(
            id: "c1",
            vaultId: "v1",
            updatedAt: 1_700_000_000_500,
            deleted: false,
            seq: 42,
            payload: [
                "type": .string("todo"),
                "title": .string("Pay rent"),
                "content": Doc.fromText("Wire transfer"),
                "tags": .array([.string("bills")]),
                "color": .string("blue"),
                "due": .string("2026-12-20"),
                "status": .string("open"),
                "pinnedAt": .int(1_700_000_000_100),
                "telegram": .object(["chat": .string("tg1"), "id": .int(99)]),
                "reactions": .object(["👍": .array([.string("u1")])]),
                "position": .int(5),
                "editedAt": .int(1_700_000_000_200),
                "createdAt": .int(1_700_000_000_000),
            ]
        )

        let payload = EntryReminders.cardToScheduledPayload(sent, sendAt: sendAt, author: CardAuthor(id: "u2", name: "Alice"))
        #expect(payload["type"]?.stringValue == "todo")
        #expect(payload["title"]?.stringValue == "Pay rent")
        #expect(payload["createdAt"]?.intValue == sendAt)
        #expect(payload["pinnedAt"] == nil)
        #expect(payload["telegram"] == nil)
        #expect(payload["reactions"] == nil)
        #expect(payload["position"] == nil)
        #expect(payload["editedAt"] == nil)
        #expect(payload["author"]?["name"]?.stringValue == "Alice")

        let keyring = Keyring()
        let vault = Vault(
            id: "v1",
            name: "Secret",
            owner_id: "u1",
            lock: .pin,
            ai_access: .off,
            created_at: 1,
            pin: nil,
            hidden: false,
            role: .owner,
            members: 2,
            encryption: .string("e1")
        )
        keyring.setVaults([vault])
        keyring.set("v1", key: SymmetricKey(size: .bits256))

        let sealed = try EntryReminders.encodeScheduledPayload(keyring: keyring, payload: payload, id: "s1", vaultId: "v1", sendAt: sendAt)
        #expect(VaultCrypto.isEncrypted(sealed))
        #expect(EntryReminders.scheduledPayloadPreview(sealed) == "Encrypted scheduled message")

        let item = ScheduledCardItem(id: "s1", vaultId: "v1", userId: "u1", sendAt: sendAt, payload: sealed)
        #expect(EntryReminders.decodeScheduledCard(keyring: keyring, item: item, locked: true) == nil)
        let decoded = EntryReminders.decodeScheduledCard(keyring: keyring, item: item, locked: false)
        #expect(decoded?.title == "Pay rent")
        #expect(decoded?.createdAt == sendAt)
        #expect(decoded?.tags == ["bills"])

        #expect(EntryReminders.whenRangeForScheduled("this-month", today: "2026-02-15", calendar: utcCalendar) == ("2026-02-01", "2026-02-28"))
        #expect(EntryReminders.whenRangeForScheduled("this-year", today: "2026-12-16", calendar: utcCalendar) == ("2026-01-01", "2026-12-31"))
        #expect(EntryReminders.canRemindEveryone(vault))
        var restricted = vault
        restricted.role = .editor
        restricted.chat = Vault.ChatSettings(onlyAdminsPost: true)
        #expect(!EntryReminders.canRemindEveryone(restricted))
        let ownRem = EntryReminderItem(id: "r1", cardId: "c1", vaultId: "v1", userId: "u1", remindAt: sendAt, scope: "me")
        #expect(EntryReminders.canEditReminder(ownRem, accountId: "u1", vault: vault, viewOnly: false))
        #expect(!EntryReminders.canEditReminder(ownRem, accountId: "u1", vault: vault, viewOnly: true))
        #expect(EntryReminders.canScheduleExistingCard(sent, vault: vault, lockedVaults: [], canManage: true, viewOnly: false))
        #expect(!EntryReminders.canScheduleExistingCard(sent, vault: vault, lockedVaults: ["v1"], canManage: true, viewOnly: false))
        #expect(!EntryReminders.canScheduleExistingCard(sent, vault: vault, lockedVaults: [], canManage: true, viewOnly: true))
        let rf = StreamFilter(vaultId: "v1", reminder: true)
        #expect(rf.journalPath.contains("reminder=1"))
    }
}
