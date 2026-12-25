import Foundation

// MARK: - DTOs

public struct EntryReminderItem: Codable, Sendable, Hashable, Identifiable {
    public var id: String
    public var cardId: String
    public var vaultId: String
    public var userId: String
    public var remindAt: Int64
    public var scope: String
    public var title: String
    public var createdAt: Int64
    public var updatedAt: Int64

    public init(
        id: String,
        cardId: String,
        vaultId: String,
        userId: String,
        remindAt: Int64,
        scope: String = "me",
        title: String = "",
        createdAt: Int64 = 0,
        updatedAt: Int64 = 0
    ) {
        self.id = id
        self.cardId = cardId
        self.vaultId = vaultId
        self.userId = userId
        self.remindAt = remindAt
        self.scope = scope
        self.title = title
        self.createdAt = createdAt
        self.updatedAt = updatedAt
    }

    private enum CodingKeys: String, CodingKey {
        case id, cardId, vaultId, userId, remindAt, scope, title, createdAt, updatedAt
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        cardId = try c.decode(String.self, forKey: .cardId)
        vaultId = try c.decode(String.self, forKey: .vaultId)
        userId = try c.decode(String.self, forKey: .userId)
        remindAt = try c.decode(Int64.self, forKey: .remindAt)
        scope = try c.decodeIfPresent(String.self, forKey: .scope) ?? "me"
        title = try c.decodeIfPresent(String.self, forKey: .title) ?? ""
        createdAt = try c.decodeIfPresent(Int64.self, forKey: .createdAt) ?? 0
        updatedAt = try c.decodeIfPresent(Int64.self, forKey: .updatedAt) ?? 0
    }
}

public struct ScheduledCardItem: Codable, Sendable, Hashable, Identifiable {
    public var id: String
    public var vaultId: String
    public var userId: String
    public var sendAt: Int64
    public var payload: String
    public var remind: Bool
    public var remindScope: String
    public var createdAt: Int64
    public var updatedAt: Int64

    public init(
        id: String,
        vaultId: String,
        userId: String,
        sendAt: Int64,
        payload: String,
        remind: Bool = false,
        remindScope: String = "me",
        createdAt: Int64 = 0,
        updatedAt: Int64 = 0
    ) {
        self.id = id
        self.vaultId = vaultId
        self.userId = userId
        self.sendAt = sendAt
        self.payload = payload
        self.remind = remind
        self.remindScope = remindScope
        self.createdAt = createdAt
        self.updatedAt = updatedAt
    }

    private enum CodingKeys: String, CodingKey {
        case id, vaultId, userId, sendAt, payload, remind, remindScope, createdAt, updatedAt
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        vaultId = try c.decode(String.self, forKey: .vaultId)
        userId = try c.decode(String.self, forKey: .userId)
        sendAt = try c.decode(Int64.self, forKey: .sendAt)
        payload = try c.decode(String.self, forKey: .payload)
        remind = try c.decodeIfPresent(Bool.self, forKey: .remind) ?? false
        remindScope = try c.decodeIfPresent(String.self, forKey: .remindScope) ?? "me"
        createdAt = try c.decodeIfPresent(Int64.self, forKey: .createdAt) ?? 0
        updatedAt = try c.decodeIfPresent(Int64.self, forKey: .updatedAt) ?? 0
    }
}

public struct EntryRemindersResponse: Decodable, Sendable {
    public var reminders: [EntryReminderItem]
    public var scheduled: [ScheduledCardItem]
    public var serverNow: Int64

    private enum CodingKeys: String, CodingKey { case reminders, scheduled, serverNow }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        reminders = try c.decodeIfPresent([EntryReminderItem].self, forKey: .reminders) ?? []
        scheduled = try c.decodeIfPresent([ScheduledCardItem].self, forKey: .scheduled) ?? []
        serverNow = try c.decodeIfPresent(Int64.self, forKey: .serverNow) ?? 0
    }
}

public struct DeliverDueResponse: Decodable, Sendable {
    public var published: Int
    public var reminded: Int

    private enum CodingKeys: String, CodingKey { case published, reminded }

    public init(published: Int = 0, reminded: Int = 0) {
        self.published = published
        self.reminded = reminded
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        published = try c.decodeIfPresent(Int.self, forKey: .published) ?? 0
        reminded = try c.decodeIfPresent(Int.self, forKey: .reminded) ?? 0
    }
}

public struct ReminderPreset: Sendable, Hashable, Identifiable {
    public var id: String
    public var label: String
    public var hint: String
    public var at: Int64

    public init(id: String, label: String, hint: String, at: Int64) {
        self.id = id
        self.label = label
        self.hint = hint
        self.at = at
    }
}

public struct VaultScheduleCounts: Sendable, Hashable {
    public var reminders: Int
    public var scheduled: Int
    public var total: Int { reminders + scheduled }

    public init(reminders: Int = 0, scheduled: Int = 0) {
        self.reminders = reminders
        self.scheduled = scheduled
    }
}

// MARK: - ServerAPI

public extension ServerAPI {
    private static func reminderPathPart(_ raw: String) -> String {
        raw.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed.subtracting(CharacterSet(charactersIn: "/"))) ?? raw
    }

    private static func reminderQueryPart(_ raw: String) -> String {
        raw.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed.subtracting(CharacterSet(charactersIn: "&=+?"))) ?? raw
    }

    private static func reminderError(data: Data, status: Int) -> Error {
        struct ErrBody: Decodable { let error: String? }
        if let msg = (try? JSONDecoder().decode(ErrBody.self, from: data))?.error, !msg.isEmpty {
            return NSError(domain: "NotesAPI", code: status, userInfo: [NSLocalizedDescriptionKey: msg])
        }
        return APIError.status(status)
    }

    private func reminderJson<T: Decodable>(_ type: T.Type, _ path: String, method: String = "GET", body: (any Encodable)? = nil) async throws -> T {
        let (data, status) = try await send(path, method: method, body: body)
        guard (200..<300).contains(status) else { throw Self.reminderError(data: data, status: status) }
        return try JSONDecoder().decode(type, from: data)
    }

    func entryReminders(vaultId: String? = nil) async throws -> EntryRemindersResponse {
        let query = vaultId.flatMap { $0.isEmpty ? nil : "?vaultId=\(Self.reminderQueryPart($0))" } ?? ""
        return try await reminderJson(EntryRemindersResponse.self, "/entry-reminders\(query)")
    }

    func createEntryReminder(
        cardId: String,
        vaultId: String,
        remindAt: Int64,
        scope: String = "me",
        title: String = ""
    ) async throws -> EntryReminderItem {
        struct Body: Encodable {
            let cardId: String
            let vaultId: String
            let remindAt: Int64
            let scope: String
            let title: String
        }
        struct Envelope: Decodable { let reminder: EntryReminderItem }
        return try await reminderJson(
            Envelope.self,
            "/entry-reminders",
            method: "POST",
            body: Body(cardId: cardId, vaultId: vaultId, remindAt: remindAt, scope: scope, title: title)
        ).reminder
    }

    func updateEntryReminder(
        id: String,
        remindAt: Int64? = nil,
        scope: String? = nil
    ) async throws -> EntryReminderItem {
        struct Body: Encodable {
            let remindAt: Int64?
            let scope: String?
        }
        struct Envelope: Decodable { let reminder: EntryReminderItem }
        return try await reminderJson(
            Envelope.self,
            "/entry-reminders/\(Self.reminderPathPart(id))",
            method: "PATCH",
            body: Body(remindAt: remindAt, scope: scope)
        ).reminder
    }

    func deleteEntryReminder(id: String) async throws {
        let (data, status) = try await send("/entry-reminders/\(Self.reminderPathPart(id))", method: "DELETE")
        guard (200..<300).contains(status) else { throw Self.reminderError(data: data, status: status) }
    }

    func deliverDueEntryReminders() async throws -> DeliverDueResponse {
        struct Empty: Encodable {}
        return try await reminderJson(DeliverDueResponse.self, "/entry-reminders/deliver-due", method: "POST", body: Empty())
    }

    func scheduleCard(
        vaultId: String,
        sendAt: Int64,
        payload: String,
        id: String? = nil,
        remind: Bool = false,
        remindScope: String = "me"
    ) async throws -> ScheduledCardItem {
        struct Body: Encodable {
            let id: String?
            let vaultId: String
            let sendAt: Int64
            let payload: String
            let remind: Bool
            let remindScope: String
        }
        struct Envelope: Decodable { let scheduled: ScheduledCardItem }
        return try await reminderJson(
            Envelope.self,
            "/scheduled-cards",
            method: "POST",
            body: Body(id: id, vaultId: vaultId, sendAt: sendAt, payload: payload, remind: remind, remindScope: remindScope)
        ).scheduled
    }

    func updateScheduledCard(
        id: String,
        sendAt: Int64? = nil,
        payload: String? = nil,
        remind: Bool? = nil,
        remindScope: String? = nil
    ) async throws -> ScheduledCardItem {
        struct Body: Encodable {
            let sendAt: Int64?
            let payload: String?
            let remind: Bool?
            let remindScope: String?
        }
        struct Envelope: Decodable { let scheduled: ScheduledCardItem }
        return try await reminderJson(
            Envelope.self,
            "/scheduled-cards/\(Self.reminderPathPart(id))",
            method: "PATCH",
            body: Body(sendAt: sendAt, payload: payload, remind: remind, remindScope: remindScope)
        ).scheduled
    }

    func publishScheduledCardNow(id: String) async throws -> String {
        struct Res: Decodable { let cardId: String }
        return try await reminderJson(Res.self, "/scheduled-cards/\(Self.reminderPathPart(id))/send-now", method: "POST").cardId
    }

    func cancelScheduledCard(id: String) async throws {
        let (data, status) = try await send("/scheduled-cards/\(Self.reminderPathPart(id))", method: "DELETE")
        guard (200..<300).contains(status) else { throw Self.reminderError(data: data, status: status) }
    }
}

// MARK: - Domain Helpers

/// Pure domain helpers for Telegram-style Entry Reminders & Scheduled Messages, mirroring web `src/domain/entryReminders.ts`.
public enum EntryReminders {
    private static let minuteMs: Int64 = 60_000
    private static let hourMs: Int64 = 3_600_000

    private static let sentOnlyKeys: Set<String> = [
        "archived",
        "template",
        "pinnedAt",
        "telegram",
        "reactions",
        "viewOnly",
        "feed",
        "sentTranslation",
        "editedAt",
        "position",
        "service",
        "stack",
        "call",
        "batch",
        "expiresAt",
        "viewOnce",
        "liveLocation",
    ]

    private static func formatClock(_ at: Int64, calendar: Calendar, locale: Locale) -> String {
        let f = DateFormatter()
        f.calendar = calendar
        f.timeZone = calendar.timeZone
        f.locale = locale
        f.dateFormat = DateFormatter.dateFormat(fromTemplate: "jm", options: 0, locale: locale) ?? "h:mm a"
        return f.string(from: Date(timeIntervalSince1970: Double(at) / 1000))
    }

    private static func formatShortDay(_ at: Int64, includeYear: Bool, calendar: Calendar, locale: Locale) -> String {
        let f = DateFormatter()
        f.calendar = calendar
        f.timeZone = calendar.timeZone
        f.locale = locale
        f.dateFormat = DateFormatter.dateFormat(fromTemplate: includeYear ? "yMMMd" : "MMMd", options: 0, locale: locale)
            ?? (includeYear ? "MMM d, yyyy" : "MMM d")
        return f.string(from: Date(timeIntervalSince1970: Double(at) / 1000))
    }

    private static func formatWeekdayDay(_ at: Int64, calendar: Calendar, locale: Locale) -> String {
        let f = DateFormatter()
        f.calendar = calendar
        f.timeZone = calendar.timeZone
        f.locale = locale
        f.dateFormat = DateFormatter.dateFormat(fromTemplate: "EMMMd", options: 0, locale: locale) ?? "EEE, MMM d"
        return f.string(from: Date(timeIntervalSince1970: Double(at) / 1000))
    }

    public static func buildPresets(
        now: Int64 = Int64(Date().timeIntervalSince1970 * 1000),
        calendar: Calendar = .current,
        locale: Locale = .current
    ) -> [ReminderPreset] {
        let baseDate = Date(timeIntervalSince1970: Double(now) / 1000)
        var presets: [ReminderPreset] = []

        let in20 = ((now + 20 * minuteMs + minuteMs - 1) / minuteMs) * minuteMs
        presets.append(ReminderPreset(id: "20m", label: "In 20 minutes", hint: formatClock(in20, calendar: calendar, locale: locale), at: in20))

        let in1h = ((now + hourMs + minuteMs - 1) / minuteMs) * minuteMs
        presets.append(ReminderPreset(id: "1h", label: "In 1 hour", hint: formatClock(in1h, calendar: calendar, locale: locale), at: in1h))

        let in3h = ((now + 3 * hourMs + minuteMs - 1) / minuteMs) * minuteMs
        presets.append(ReminderPreset(id: "3h", label: "In 3 hours", hint: formatClock(in3h, calendar: calendar, locale: locale), at: in3h))

        let dayStart = calendar.startOfDay(for: baseDate)
        if let tonightDate = calendar.date(bySettingHour: 20, minute: 0, second: 0, of: dayStart) {
            let tonight = Int64(tonightDate.timeIntervalSince1970 * 1000)
            if tonight - now >= 30 * minuteMs {
                presets.append(ReminderPreset(id: "tonight", label: "Tonight", hint: formatClock(tonight, calendar: calendar, locale: locale), at: tonight))
            }
        }

        if let tomorrowDay = calendar.date(byAdding: .day, value: 1, to: dayStart),
           let tomorrowDate = calendar.date(bySettingHour: 9, minute: 0, second: 0, of: tomorrowDay) {
            let tomorrow = Int64(tomorrowDate.timeIntervalSince1970 * 1000)
            presets.append(ReminderPreset(id: "tomorrow", label: "Tomorrow morning", hint: formatClock(tomorrow, calendar: calendar, locale: locale), at: tomorrow))
        }

        // Apple Calendar weekday: Sunday=1, Monday=2 ... Saturday=7 -> days until next Monday (1..7)
        let wd = calendar.component(.weekday, from: baseDate)
        let rawDays = (9 - wd) % 7
        let daysToMon = rawDays == 0 ? 7 : rawDays
        if daysToMon > 1,
           let nextMonDay = calendar.date(byAdding: .day, value: daysToMon, to: dayStart),
           let nextMonDate = calendar.date(bySettingHour: 9, minute: 0, second: 0, of: nextMonDay) {
            let nextMon = Int64(nextMonDate.timeIntervalSince1970 * 1000)
            let dayLabel = formatWeekdayDay(nextMon, calendar: calendar, locale: locale)
            let clock = formatClock(nextMon, calendar: calendar, locale: locale)
            presets.append(ReminderPreset(id: "next-mon", label: "Next Monday", hint: "\(dayLabel), \(clock)", at: nextMon))
        }

        return presets
    }

    public static func formatReminderTime(
        _ at: Int64,
        now: Int64 = Int64(Date().timeIntervalSince1970 * 1000),
        calendar: Calendar = .current,
        locale: Locale = .current
    ) -> String {
        let diff = at - now
        if diff <= 0 { return "Due now" }
        if diff < hourMs {
            let mins = max(1, Int64((Double(diff) / Double(minuteMs)).rounded()))
            if mins < 60 { return "in \(mins)m" }
        }
        let targetDate = Date(timeIntervalSince1970: Double(at) / 1000)
        let nowDate = Date(timeIntervalSince1970: Double(now) / 1000)
        let clock = formatClock(at, calendar: calendar, locale: locale)
        if calendar.isDate(targetDate, inSameDayAs: nowDate) { return "Today \(clock)" }
        if let tomorrow = calendar.date(byAdding: .day, value: 1, to: nowDate),
           calendar.isDate(targetDate, inSameDayAs: tomorrow) {
            return "Tomorrow \(clock)"
        }
        let sameYear = calendar.component(.year, from: targetDate) == calendar.component(.year, from: nowDate)
        let day = formatShortDay(at, includeYear: !sameYear, calendar: calendar, locale: locale)
        return "\(day), \(clock)"
    }

    public static func formatReminderBadge(
        _ at: Int64,
        now: Int64 = Int64(Date().timeIntervalSince1970 * 1000),
        calendar: Calendar = .current,
        locale: Locale = .current
    ) -> String {
        let diff = at - now
        if diff <= 0 { return "Now" }
        if diff < hourMs {
            let mins = max(1, Int64((Double(diff) / Double(minuteMs)).rounded()))
            if mins < 60 { return "\(mins)m" }
        }
        let targetDate = Date(timeIntervalSince1970: Double(at) / 1000)
        let nowDate = Date(timeIntervalSince1970: Double(now) / 1000)
        let clock = formatClock(at, calendar: calendar, locale: locale)
        if calendar.isDate(targetDate, inSameDayAs: nowDate) { return clock }
        if let tomorrow = calendar.date(byAdding: .day, value: 1, to: nowDate),
           calendar.isDate(targetDate, inSameDayAs: tomorrow) {
            return "Tomorrow \(clock)"
        }
        return formatShortDay(at, includeYear: false, calendar: calendar, locale: locale)
    }

    public static func canRemindEveryone(_ vault: Vault?) -> Bool {
        guard let vault else { return false }
        return (vault.members ?? 1) > 1 && !vault.isWithheld && vault.canPost
    }

    public static func canEditReminder(_ item: EntryReminderItem, accountId: String, vault: Vault?, viewOnly: Bool) -> Bool {
        guard !viewOnly else { return false }
        return item.userId == accountId || (item.scope == "everyone" && canRemindEveryone(vault))
    }

    public static func whenRangeForScheduled(_ when: String, today: String, calendar: Calendar = .current) -> (String, String) {
        if when == "this-month" {
            let month = DateKey.monthKey(today)
            let nextMonth = DateKey.addMonths(month, 1, calendar: calendar)
            return ("\(month)-01", DateKey.adding(-1, to: "\(nextMonth)-01", calendar: calendar))
        }
        if when == "this-year" {
            let year = String(today.prefix(4))
            return ("\(year)-01-01", "\(year)-12-31")
        }
        return Stream.whenRange(when, today: today)
    }

    public static func scheduledToCard(_ item: ScheduledCardItem, payload: [String: JSONValue]?) -> Card? {
        guard var payload else { return nil }
        if payload["type"]?.stringValue == "tag" { return nil }
        payload["createdAt"] = .int(item.sendAt)
        return Card(
            id: item.id,
            vaultId: item.vaultId,
            updatedAt: item.updatedAt,
            deleted: false,
            seq: 0,
            payload: payload,
            sealed: false
        )
    }

    public static func cardToScheduledPayload(_ card: Card, sendAt: Int64, author: CardAuthor? = nil) -> [String: JSONValue] {
        var next: [String: JSONValue] = [:]
        for (k, v) in card.payload where !sentOnlyKeys.contains(k) {
            next[k] = v
        }
        next["createdAt"] = .int(sendAt)
        if let author { next["author"] = author.json }
        return next
    }

    public static func canScheduleExistingCard(
        _ card: Card,
        vault: Vault?,
        lockedVaults: Set<String>,
        canManage: Bool,
        viewOnly: Bool
    ) -> Bool {
        guard !viewOnly, canManage, card.isEntry, !card.deleted, !card.archived, !card.template, !card.viewOnce else { return false }
        if card.isService || card.call != nil || card.telegram?.coming != nil { return false }
        if card.isStack { return false }
        guard let vault, !lockedVaults.contains(vault.id), !vault.isWithheld else { return false }
        return vault.canPost
    }

    public static func scheduledPayloadPreview(_ payload: String) -> String {
        if VaultCrypto.isEncrypted(payload) { return "Encrypted scheduled message" }
        guard let obj = try? JSON.decode([String: JSONValue].self, from: payload) else { return "Scheduled entry" }
        let synth = Card(id: "", vaultId: "", updatedAt: 0, deleted: false, seq: 0, payload: obj)
        let t = synth.displayTitle.trimmingCharacters(in: .whitespacesAndNewlines)
        return t.isEmpty ? "Scheduled entry" : t
    }

    public static func decodeScheduledCard(keyring: Keyring, item: ScheduledCardItem, locked: Bool) -> Card? {
        guard !locked else { return nil }
        let payload = keyring.decode(item.payload, id: item.id, vaultId: item.vaultId)
        return scheduledToCard(item, payload: payload)
    }

    public static func encodeScheduledPayload(
        keyring: Keyring,
        payload: [String: JSONValue],
        id: String,
        vaultId: String,
        sendAt: Int64
    ) throws -> String {
        var stamped = payload
        stamped["createdAt"] = .int(sendAt)
        return try keyring.encode(stamped, id: id, vaultId: vaultId)
    }

    public static func searchableText(_ card: Card) -> String {
        let body = Doc.plainText(card.content)
        return "\(card.displayTitle) \(body)".lowercased()
    }

    public static let localNotificationPrefix = "erem:"

    public struct LocalNotificationPlan: Sendable, Equatable {
        public let identifier: String
        public let reminderId: String
        public let cardId: String
        public let vaultId: String
        public let fireAtMs: Int64
        public let title: String
        public let body: String
        public let isPrivate: Bool
        public let isHidden: Bool
        public let includeCardId: Bool

        public init(
            identifier: String,
            reminderId: String,
            cardId: String,
            vaultId: String,
            fireAtMs: Int64,
            title: String,
            body: String,
            isPrivate: Bool,
            isHidden: Bool,
            includeCardId: Bool
        ) {
            self.identifier = identifier
            self.reminderId = reminderId
            self.cardId = cardId
            self.vaultId = vaultId
            self.fireAtMs = fireAtMs
            self.title = title
            self.body = body
            self.isPrivate = isPrivate
            self.isHidden = isHidden
            self.includeCardId = includeCardId
        }
    }

    /// Pure local OS notification planner for `entry_reminders`:
    /// - Formats identifiers as `erem:<id>`
    /// - Adjusts server `remindAt` by `clockOffsetMs` to local device time (`remindAt - clockOffsetMs`)
    /// - Suppresses past-due items, deleted/view-once/expired cards, and locked hidden vaults
    /// - Redacts title/body and omits `cardId` for private, encrypted, hidden, or locked vaults
    public static func planLocalNotifications(
        reminders: [EntryReminderItem],
        cardsById: [String: Card],
        vaults: [Vault],
        lockedVaults: Set<String>,
        nowMs: Int64,
        clockOffsetMs: Int64 = 0
    ) -> [LocalNotificationPlan] {
        let vaultById = Dictionary(vaults.map { ($0.id, $0) }, uniquingKeysWith: { _, latest in latest })
        let serverNowMs = nowMs + clockOffsetMs
        var out: [LocalNotificationPlan] = []
        for rem in reminders {
            guard !rem.id.isEmpty, !rem.cardId.isEmpty else { continue }
            let deviceFireMs = rem.remindAt - clockOffsetMs
            guard deviceFireMs > nowMs else { continue }
            // Fail closed: unknown or withheld vaults must never schedule plaintext notifications.
            guard let vault = vaultById[rem.vaultId], !vault.isWithheld else { continue }
            let isLocked = lockedVaults.contains(rem.vaultId)
            let isHidden = vault.hidden
            if isHidden && isLocked { continue }
            let expiryCheckAt = max(serverNowMs, rem.remindAt)
            if let card = cardsById[rem.cardId] {
                if card.deleted || card.viewOnce || card.isExpired(chat: vault.chat, now: expiryCheckAt) {
                    continue
                }
            } else if !isLocked {
                // Unlocked space whose card is missing (purged after delete/view-once/expiry): do not leak `rem.title`.
                continue
            }
            let isPrivate = vault.isPrivate || vault.isEncrypted || vault.pin != nil || vault.members_need_pin == true || isHidden || isLocked
            let title: String
            let body: String
            if isPrivate {
                title = "Private reminder"
                body = "Entry reminder"
            } else {
                let cardTitle = cardsById[rem.cardId]?.displayTitle.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
                let remTitle = rem.title.trimmingCharacters(in: .whitespacesAndNewlines)
                title = !cardTitle.isEmpty ? cardTitle : (!remTitle.isEmpty ? remTitle : "Entry reminder")
                body = rem.scope == "everyone" ? "Space reminder" : "Reminder"
            }
            out.append(LocalNotificationPlan(
                identifier: "\(localNotificationPrefix)\(rem.id)",
                reminderId: rem.id,
                cardId: rem.cardId,
                vaultId: rem.vaultId,
                fireAtMs: deviceFireMs,
                title: title,
                body: body,
                isPrivate: isPrivate,
                isHidden: isHidden,
                includeCardId: !isHidden && !isPrivate
            ))
        }
        return out.sorted { a, b in
            a.fireAtMs != b.fireAtMs ? a.fireAtMs < b.fireAtMs : a.reminderId < b.reminderId
        }
    }
}
