import Foundation
import Testing

@testable import NotesKit

/// Runs the shared cross-platform golden vectors in `spec/vectors/` against `NotesKit` so Swift,
/// Kotlin, and Web domain rules cannot silently drift apart.
@Suite struct SpecVectorsTests {
    private struct VectorLoadError: Error, CustomStringConvertible {
        let description: String
    }

    private struct RepeatSpec: Decodable {
        let every: Int
        let unit: String

        func toRepeat(context: String) throws -> Repeat {
            let parsedUnit = try #require(Repeat.Unit(rawValue: unit), "Unknown repeat unit '\(unit)' in \(context)")
            #expect(every >= 1, "Repeat.every must be >= 1 in \(context)")
            return Repeat(unit: parsedUnit, every: every)
        }
    }

    private struct DatesFile: Decodable {
        struct IsDateKeyCase: Decodable { let input: String; let expected: Bool }
        struct AddDaysCase: Decodable { let from: String; let days: Int; let expected: String }
        struct DaysBetweenCase: Decodable { let from: String; let to: String; let expected: Int }
        struct AddMonthsCase: Decodable { let month: String; let delta: Int; let expected: String }
        struct MonthGridCase: Decodable { let month: String; let weekStart: Int; let length: Int; let first: String; let last: String }
        struct ParseTimeCase: Decodable { let input: String; let expected: String? }
        struct ParseRepeatCase: Decodable { let input: String; let expected: RepeatSpec? }
        struct NextDueCase: Decodable { let due: String?; let repeatSpec: RepeatSpec; let today: String; let expected: String
            enum CodingKeys: String, CodingKey { case due, repeatSpec = "repeat", today, expected }
        }

        let isDateKey: [IsDateKeyCase]
        let addDays: [AddDaysCase]
        let daysBetween: [DaysBetweenCase]
        let addMonths: [AddMonthsCase]
        let monthGrid: [MonthGridCase]
        let parseTime: [ParseTimeCase]
        let parseRepeat: [ParseRepeatCase]
        let nextDue: [NextDueCase]
    }

    private struct EntryParserFile: Decodable {
        struct ParseDueCase: Decodable { let word: String; let expected: String? }
        struct ExpectedEntry: Decodable {
            let kind: String
            let diary: Bool
            let title: String
            let done: Bool
            let due: String?
            let dueTime: String?
            let repeatSpec: RepeatSpec?
            let tags: [String]
            let plainText: String
            enum CodingKeys: String, CodingKey {
                case kind, diary, title, done, due, dueTime, repeatSpec = "repeat", tags, plainText
            }
        }
        struct ParseEntryCase: Decodable { let name: String; let input: String; let expected: ExpectedEntry? }

        let today: String
        let parseDue: [ParseDueCase]
        let parseEntry: [ParseEntryCase]
    }

    private struct MarkdownFile: Decodable {
        struct Case: Decodable { let name: String; let doc: JSONValue; let markdown: String; let plain: String }
        let titles: [String: String]
        let cases: [Case]
    }

    private struct LockedDisplaySpec: Decodable {
        let style: String
        let name: String?
        let icon: String?
        let preview: String?

        func toModel(context: String) throws -> Vault.LockedDisplay {
            let mode = try #require(Vault.LockedDisplay.Mode(rawValue: style), "Unknown locked display style '\(style)' in \(context)")
            return Vault.LockedDisplay(mode: mode, name: name, icon: icon, preview: preview)
        }
    }

    private struct LockedDisplayFile: Decodable {
        struct NormalizeCase: Decodable {
            let name: String
            let input: LockedDisplaySpec
            let expected: LockedDisplaySpec?
        }
        struct VaultInput: Decodable {
            let name: String
            let hidden: Bool
            let chatIcon: String?
            let lockedDisplay: LockedDisplaySpec?
        }
        struct ResolvedExpected: Decodable {
            let style: String
            let name: String
            let icon: String?
            let preview: String
            let showLockIcon: Bool
        }
        struct ResolveCase: Decodable {
            let name: String
            let vault: VaultInput
            let isLocked: Bool
            let expected: ResolvedExpected
        }
        let normalize: [NormalizeCase]
        let resolve: [ResolveCase]
    }

    private struct SeenSpec: Decodable {
        let at: Int64
        let feedAt: Int64?
        let unread: Bool
    }

    private struct UnreadCountsFile: Decodable {
        struct MergeCase: Decodable {
            let name: String
            let local: SeenSpec?
            let remote: SeenSpec
            let expectedChanged: Bool
            let expected: SeenSpec?
        }
        struct VaultSpec: Decodable {
            let id: String
            let members: Int?
            let lock: String?
            let hidden: Bool?
            let withheld: Bool?
            let archivedAt: Int64?
            let calmMode: Bool?
            let notifyMode: String?
            let myAliasId: String?
            let telegramChat: String?
            let telegramSaved: Bool?
            let mutedKeywords: [String]?
        }
        struct CardSpec: Decodable {
            let id: String
            let vaultId: String
            let type: String?
            let createdAt: Int64
            let updatedAt: Int64?
            let authorId: String?
            let archived: Bool?
            let template: Bool?
            let deleted: Bool?
            let isFeed: Bool?
            let importedAt: Int64?
            let sealed: Bool?
        }
        struct UnreadCase: Decodable {
            let name: String
            let accountId: String
            let locked: [String]
            let vaults: [VaultSpec]
            let cards: [CardSpec]
            let sharedInto: [String: [String]]
            let seen: [String: SeenSpec]
            let readFeedIds: [String]?
            let expected: [String: Int]
        }
        let mergeRemote: [MergeCase]
        let unreadCounts: [UnreadCase]
    }

    private struct TodosAndRepeatFile: Decodable {
        struct OverdueCardSpec: Decodable {
            let type: String
            let status: String
            let due: String?
            let dueTime: String?
            let waiting: Bool
        }
        struct OverdueCase: Decodable {
            let name: String
            let card: OverdueCardSpec
            let today: String
            let now: String
            let expected: Bool
        }
        struct CompleteInput: Decodable {
            let due: String?
            let start: String?
            let waiting: Bool
            let repeatSpec: RepeatSpec?
            enum CodingKeys: String, CodingKey { case due, start, waiting, repeatSpec = "repeat" }
        }
        struct CompleteExpected: Decodable {
            let status: String
            let due: String?
            let start: String?
            let waiting: Bool
        }
        struct CompleteCase: Decodable {
            let name: String
            let todo: CompleteInput
            let today: String
            let expected: CompleteExpected
        }
        struct FirstDueCase: Decodable {
            let repeatSpec: RepeatSpec
            let today: String
            let expected: String
            enum CodingKeys: String, CodingKey { case repeatSpec = "repeat", today, expected }
        }
        struct NextDueCase: Decodable {
            let name: String
            let due: String?
            let repeatSpec: RepeatSpec
            let today: String
            let expected: String
            enum CodingKeys: String, CodingKey { case name, due, repeatSpec = "repeat", today, expected }
        }
        struct FormatCase: Decodable {
            let repeatSpec: RepeatSpec
            let label: String
            let word: String
            enum CodingKeys: String, CodingKey { case repeatSpec = "repeat", label, word }
        }
        let isOverdue: [OverdueCase]
        let completeTodo: [CompleteCase]
        let firstDue: [FirstDueCase]
        let nextDue: [NextDueCase]
        let repeatFormatting: [FormatCase]
    }

    private struct NotificationsFile: Decodable {
        struct EffectiveModeCase: Decodable {
            let name: String
            let notifyMode: String?
            let defaultMode: String?
            let expected: String
        }
        struct QuietSpec: Decodable {
            let start: String
            let end: String
            let days: [Int]?
        }
        struct QuietCase: Decodable {
            let name: String
            let quiet: QuietSpec
            let nowIso: String
            let timeZone: String
            let expected: Bool
        }
        struct NotifySpec: Decodable {
            let mode: String?
            let throttleSeconds: Int?
            let mutedUntilIso: String?
            let quiet: QuietSpec?
            let timeZone: String?
        }
        struct ShouldNotifyCase: Decodable {
            let name: String
            let notify: NotifySpec?
            let defaultMode: String
            let isReplyToMe: Bool
            let lastNotifiedAtIso: String?
            let nowIso: String
            let deviceTimeZone: String
            let expectedMuted: Bool
            let expectedNotify: Bool
        }
        let effectiveMode: [EffectiveModeCase]
        let isQuietNow: [QuietCase]
        let shouldNotify: [ShouldNotifyCase]
    }

    private static func parseIsoDate(_ iso: String, context: String) throws -> Date {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime]
        return try #require(formatter.date(from: iso), "Invalid ISO timestamp '\(iso)' in \(context)")
    }

    static func loadVector<T: Decodable>(_ name: String, as type: T.Type) throws -> T {
        // Walk up from `#filePath` to find the repo root containing `spec/vectors/<name>`.
        var dir = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
        while dir.path != "/" {
            let candidate = dir.appendingPathComponent("spec/vectors/\(name)")
            if FileManager.default.fileExists(atPath: candidate.path) {
                let data = try Data(contentsOf: candidate)
                return try JSONDecoder().decode(T.self, from: data)
            }
            let parent = dir.deletingLastPathComponent()
            if parent == dir { break }
            dir = parent
        }
        throw VectorLoadError(description: "Could not find spec/vectors/\(name) above \(#filePath)")
    }

    @Test func matchesDatesVectors() throws {
        let v = try Self.loadVector("dates.json", as: DatesFile.self)
        #expect(!v.isDateKey.isEmpty)
        for c in v.isDateKey {
            #expect(DateKey.isKey(c.input) == c.expected, "isDateKey(\(c.input))")
        }
        #expect(!v.addDays.isEmpty)
        for c in v.addDays {
            #expect(DateKey.adding(c.days, to: c.from) == c.expected, "addDays(\(c.from), \(c.days))")
        }
        #expect(!v.daysBetween.isEmpty)
        for c in v.daysBetween {
            #expect(DateKey.daysBetween(c.from, c.to) == c.expected, "daysBetween(\(c.from), \(c.to))")
        }
        #expect(!v.addMonths.isEmpty)
        for c in v.addMonths {
            #expect(DateKey.addMonths(c.month, c.delta) == c.expected, "addMonths(\(c.month), \(c.delta))")
        }
        #expect(!v.monthGrid.isEmpty)
        for c in v.monthGrid {
            #expect((0...6).contains(c.weekStart), "Invalid JS weekStart: \(c.weekStart)")
            // Vector uses JS weekday convention (0 = Sunday, 1 = Monday); Calendar.weekday is 1-based (1 = Sunday).
            let grid = DateKey.monthGrid(c.month, weekStart: c.weekStart + 1)
            #expect(grid.count == c.length, "monthGrid(\(c.month), \(c.weekStart)): length")
            #expect(grid.first == c.first, "monthGrid(\(c.month), \(c.weekStart)): first")
            #expect(grid.last == c.last, "monthGrid(\(c.month), \(c.weekStart)): last")
        }
        #expect(!v.parseTime.isEmpty)
        for c in v.parseTime {
            #expect(TimeKey.parse(c.input) == c.expected, "parseTime(\(c.input))")
        }
        #expect(!v.parseRepeat.isEmpty)
        for c in v.parseRepeat {
            let expected = try c.expected?.toRepeat(context: "parseRepeat(\(c.input))")
            #expect(Repeat.parse(c.input) == expected, "parseRepeat(\(c.input))")
        }
        #expect(!v.nextDue.isEmpty)
        for c in v.nextDue {
            let rep = try c.repeatSpec.toRepeat(context: "nextDue(\(c.due ?? "nil"), \(c.today))")
            #expect(rep.nextDue(after: c.due, today: c.today) == c.expected, "nextDue(\(c.due ?? "nil"), \(c.today))")
        }
    }

    @Test func matchesEntryParserVectors() throws {
        let v = try Self.loadVector("entry-parser.json", as: EntryParserFile.self)
        #expect(!v.parseDue.isEmpty)
        for c in v.parseDue {
            #expect(EntryParser.parseDue(c.word, today: v.today) == c.expected, "parseDue(\(c.word))")
        }
        #expect(!v.parseEntry.isEmpty)
        for c in v.parseEntry {
            let parsed = EntryParser.parseEntry(c.input, today: v.today)
            guard let expected = c.expected else {
                #expect(parsed == nil, "\(c.name)")
                continue
            }
            let entry = try #require(parsed, "\(c.name)")
            #expect(entry.kind.rawValue == expected.kind, "\(c.name): kind")
            #expect(entry.diary == expected.diary, "\(c.name): diary")
            #expect(entry.title == expected.title, "\(c.name): title")
            #expect(entry.done == expected.done, "\(c.name): done")
            #expect(entry.due == expected.due, "\(c.name): due")
            #expect(entry.dueTime == expected.dueTime, "\(c.name): dueTime")
            let expectedRepeat = try expected.repeatSpec?.toRepeat(context: c.name)
            #expect(entry.repeat == expectedRepeat, "\(c.name): repeat")
            #expect(entry.tags == expected.tags, "\(c.name): tags")
            #expect(Doc.plainText(entry.content) == expected.plainText, "\(c.name): plainText")
        }
    }

    @Test func matchesMarkdownVectors() throws {
        let v = try Self.loadVector("markdown.json", as: MarkdownFile.self)
        let resolver: Doc.TitleOf = { id, fallback in v.titles[id] ?? fallback }
        #expect(!v.cases.isEmpty)
        for c in v.cases {
            #expect(Markdown.from(c.doc, title: resolver) == c.markdown, "\(c.name) (markdown)")
            #expect(Markdown.plain(c.doc, title: resolver) == c.plain, "\(c.name) (plain)")
        }
    }

    @Test func matchesLockedDisplayVectors() throws {
        let v = try Self.loadVector("locked-display.json", as: LockedDisplayFile.self)
        #expect(!v.normalize.isEmpty)
        for c in v.normalize {
            let model = try c.input.toModel(context: c.name)
            let normalized = model.normalized
            guard let expected = c.expected else {
                #expect(normalized == nil, "\(c.name)")
                continue
            }
            let actual = try #require(normalized, "\(c.name)")
            #expect(actual.mode.rawValue == expected.style, "\(c.name): style")
            #expect(actual.name == expected.name, "\(c.name): name")
            #expect(actual.icon == expected.icon, "\(c.name): icon")
            #expect(actual.preview == expected.preview, "\(c.name): preview")
        }
        #expect(!v.resolve.isEmpty)
        for c in v.resolve {
            let ld = try c.vault.lockedDisplay?.toModel(context: c.name)
            let chat = c.vault.chatIcon.map { Vault.ChatSettings(icon: $0) }
            let vault = Vault(
                id: "v-test",
                name: c.vault.name,
                owner_id: "u1",
                lock: .pin,
                ai_access: .off,
                created_at: 1,
                pin: nil,
                hidden: c.vault.hidden,
                chat: chat,
                locked_display: ld
            )
            let resolved = vault.resolveLockedDisplay(locked: c.isLocked)
            #expect(resolved.style.rawValue == c.expected.style, "\(c.name): style")
            #expect(resolved.name == c.expected.name, "\(c.name): name")
            #expect(resolved.icon == c.expected.icon, "\(c.name): icon")
            #expect((resolved.preview ?? "") == c.expected.preview, "\(c.name): preview")
            #expect(resolved.showLockIcon == c.expected.showLockIcon, "\(c.name): showLockIcon")
        }
    }

    @Test func matchesUnreadCountsVectors() throws {
        let v = try Self.loadVector("unread-counts.json", as: UnreadCountsFile.self)
        #expect(!v.mergeRemote.isEmpty)
        for c in v.mergeRemote {
            let local = c.local.map { SeenEntry(at: $0.at, feedAt: $0.feedAt, unread: $0.unread ? true : nil) }
            let remote = SeenEntry(at: c.remote.at, feedAt: c.remote.feedAt, unread: c.remote.unread ? true : nil)
            let merged = VaultSeen.mergeRemote(local: local, remote: remote)
            #expect((merged != nil) == c.expectedChanged, "\(c.name): changed")
            if let expected = c.expected {
                let actual = try #require(merged, "\(c.name)")
                #expect(actual.at == expected.at, "\(c.name): at")
                #expect(actual.feedAt == expected.feedAt, "\(c.name): feedAt")
                #expect(actual.isUnread == expected.unread, "\(c.name): unread")
            } else {
                #expect(merged == nil, "\(c.name)")
            }
        }
        #expect(!v.unreadCounts.isEmpty)
        for c in v.unreadCounts {
            let vaults: [Vault] = try c.vaults.map { vs in
                let lock = try #require(Vault.Lock(rawValue: vs.lock ?? "none"), "Unknown lock in \(c.name)")
                let notify: VaultNotify? = try vs.notifyMode.map { raw in
                    let mode = try #require(NotifyMode(rawValue: raw), "Unknown notifyMode in \(c.name)")
                    return VaultNotify(mode: mode)
                }
                let tg = vs.telegramChat.map { Vault.TelegramMeta(chat: $0, saved: vs.telegramSaved == true ? true : nil) }
                let feed = vs.calmMode == true || vs.mutedKeywords != nil ? Vault.FeedSettings(mutedKeywords: vs.mutedKeywords, calmMode: vs.calmMode) : nil
                let chat = (tg != nil || feed != nil) ? Vault.ChatSettings(telegram: tg, feed: feed) : nil
                return Vault(
                    id: vs.id,
                    name: vs.id,
                    owner_id: c.accountId,
                    lock: lock,
                    ai_access: .off,
                    created_at: 1,
                    pin: nil,
                    hidden: vs.hidden ?? false,
                    members: vs.members ?? 1,
                    withheld: vs.withheld,
                    notify: notify,
                    chat: chat,
                    archived_at: vs.archivedAt,
                    my_alias_id: vs.myAliasId
                )
            }
            let cards: [Card] = c.cards.map { cs in
                let isSealed = cs.sealed == true
                var payload: [String: JSONValue] = [
                    "type": .string(cs.type ?? "note"),
                    "title": .string(isSealed ? "" : cs.id),
                    "content": isSealed ? Doc.empty : Doc.fromText(cs.id),
                    "tags": .array([]),
                    "createdAt": .int(cs.createdAt),
                ]
                if cs.archived == true { payload["archived"] = .bool(true) }
                if cs.template == true { payload["template"] = .bool(true) }
                if let authorId = cs.authorId {
                    payload["author"] = CardAuthor(id: authorId, name: authorId).json
                }
                if cs.isFeed == true {
                    var feed: [String: JSONValue] = ["platform": .string("rss"), "externalId": .string(cs.id)]
                    if let importedAt = cs.importedAt { feed["importedAt"] = .int(importedAt) }
                    payload["feed"] = .object(feed)
                }
                return Card(
                    id: cs.id,
                    vaultId: cs.vaultId,
                    updatedAt: cs.updatedAt ?? cs.createdAt,
                    deleted: cs.deleted ?? false,
                    seq: 1,
                    payload: payload,
                    sealed: isSealed
                )
            }
            let lockedSet = Set(c.locked)
            let index = CardIndex(cards, locked: lockedSet)
            var seen: [String: SeenEntry] = [:]
            for (vid, s) in c.seen {
                seen[vid] = SeenEntry(at: s.at, feedAt: s.feedAt, unread: s.unread ? true : nil)
            }
            let actual = VaultSeen.unreadCounts(
                index: index,
                sharedInto: c.sharedInto,
                vaults: vaults,
                locked: lockedSet,
                accountId: c.accountId,
                seen: seen,
                isRead: Set(c.readFeedIds ?? []).contains
            )
            #expect(actual == c.expected, "\(c.name)")
        }
    }

    private struct FeedReadsFile: Decodable {
        struct Sent: Decodable {
            let at: Int64
            let read: Bool
        }
        struct MarkCase: Decodable {
            let name: String
            let times: [String: Int64]
            let now: Int64
            let cardId: String
            let read: Bool
            let expectedTimes: [String: Int64]
            let expectedSent: Sent?
        }
        struct RemoteCase: Decodable {
            let name: String
            let times: [String: Int64]
            let pending: [String]
            let reads: [FeedReadChange]
            let expectedTimes: [String: Int64]
            let expectedRead: [String]
            let expectedUnread: [String]
        }
        struct FirstSyncCase: Decodable {
            let name: String
            let now: Int64
            let times: [String: Int64]
            let pending: [FeedReadChange]
            let expected: [FeedReadChange]
        }
        let mark: [MarkCase]
        let applyRemote: [RemoteCase]
        let firstSync: [FirstSyncCase]
    }

    @Test func matchesFeedReadsVectors() throws {
        let v = try Self.loadVector("feed-reads.json", as: FeedReadsFile.self)
        #expect(!v.mark.isEmpty && !v.applyRemote.isEmpty && !v.firstSync.isEmpty)
        for c in v.mark {
            var tracker = FeedReadTracker(times: c.times)
            let sent = c.read ? tracker.markRead(c.cardId, nowMs: c.now) : tracker.markUnread(c.cardId, nowMs: c.now)
            #expect(tracker.times == c.expectedTimes, "\(c.name): times")
            #expect(sent == c.expectedSent.map { FeedReadChange(cardId: c.cardId, at: $0.at, read: $0.read) }, "\(c.name): sent")
        }
        for c in v.applyRemote {
            var tracker = FeedReadTracker(times: c.times)
            let change = tracker.applyRemote(c.reads, pending: Set(c.pending))
            #expect(tracker.times == c.expectedTimes, "\(c.name): times")
            #expect(change.read == Set(c.expectedRead), "\(c.name): read")
            #expect(change.unread == Set(c.expectedUnread), "\(c.name): unread")
        }
        for c in v.firstSync {
            var outbox = FeedReadOutbox()
            for change in c.pending { outbox.queue(change) }
            var later = outbox
            outbox.startIfNeeded(times: c.times, nowMs: c.now)
            #expect(outbox.pending == Dictionary(uniqueKeysWithValues: c.expected.map { ($0.cardId, $0) }), "\(c.name)")
            later.received(at: 1)
            let before = later
            later.startIfNeeded(times: c.times, nowMs: c.now)
            #expect(later == before, "\(c.name): only the first time")
        }
    }

    private struct FeedBoardAiFile: Decodable {
        struct Case: Decodable {
            let name: String
            let enabled: Bool
            let sources: [String]
            let known: [String]
            let targets: [String]
            let on: Bool
            let expectedEnabled: Bool
            let expectedSources: [String]
            let expectedNoRoom: Bool
        }
        let toggles: [Case]
    }

    @Test func matchesFeedBoardAiVectors() throws {
        let v = try Self.loadVector("feed-board-ai.json", as: FeedBoardAiFile.self)
        #expect(!v.toggles.isEmpty)
        for c in v.toggles {
            let after = FeedDigest.toggleBatchAutoSummarize(
                enabled: c.enabled, selectedSources: c.sources, allKnownKeys: c.known, rawTargetKeys: c.targets, nextOn: c.on
            )
            #expect(after.enabled == c.expectedEnabled, "\(c.name)")
            #expect(after.sources == c.expectedSources, "\(c.name)")
            let noRoom = c.on && FeedDigest.noRoomForSources(before: (c.enabled, c.sources), after: after)
            #expect(noRoom == c.expectedNoRoom, "\(c.name): room")
        }
    }

    private struct FeedCheckInFile: Decodable {
        struct Learned: Decodable {
            let labelWeights: [String: Double]?
            let learnedLabels: [String: Double]?
            let learnedAuthors: [String: Double]?
            let learnedKinds: [String: Double]?
            let sourceStats: [String: FeedSourceStat]?
            let checkinDismissedAt: Int64?
        }
        struct Expected: Decodable, Equatable {
            let bucket: String
            let key: String
            let display: String
            let weight: Double
        }
        struct Case: Decodable {
            let name: String
            let profile: Learned
            let allow: [String]?
            let expected: [Expected]
        }
        let now: Int64
        let labels: [String: String]
        let cases: [Case]
    }

    @Test func matchesFeedCheckInVectors() throws {
        let v = try Self.loadVector("feed-check-in.json", as: FeedCheckInFile.self)
        #expect(!v.cases.isEmpty)
        for c in v.cases {
            let profile = FeedTasteProfile(
                labelWeights: c.profile.labelWeights ?? [:], learnedLabels: c.profile.learnedLabels ?? [:],
                learnedAuthors: c.profile.learnedAuthors ?? [:], learnedKinds: c.profile.learnedKinds ?? [:],
                sourceStats: c.profile.sourceStats, checkinDismissedAt: c.profile.checkinDismissedAt ?? 0
            )
            let found = FeedCheckIn.suggestions(profile, labels: v.labels, nowMs: v.now) { c.allow?.contains($0.id) ?? true }
            #expect(found.map { .init(bucket: $0.bucket.rawValue, key: $0.key, display: $0.display, weight: $0.weight) } == c.expected, "\(c.name)")
        }
    }

    private struct FeedFiltersFile: Decodable {
        struct Choice: Decodable, Equatable { let key: String, label: String, count: Int? }
        struct Sources: Decodable { let name: String, space: String, sensitive: [String], feeds: [JSONValue], expected: [Choice] }
        struct Platforms: Decodable { let present: [String], expected: [String] }
        struct CategoryLabel: Decodable { let space: String?, category: String, sourceKey: String?, expected: String }
        struct Pick: Decodable { let category: String, sourceKey: String? }
        struct CategoryMatch: Decodable { let filter: Pick, category: String?, sourceKey: String?, expected: Bool }
        struct Tag: Decodable { let name: String, tag: String, title: String, text: String, topics: [String], expected: Bool }
        struct Gender: Decodable { let filter: String, platform: String, gender: String?, expected: Bool }
        struct Post: Decodable { let hoursAgo: Int64, labels: [String] }
        struct Topic: Decodable, Equatable { let label: String, badge: String }
        struct Topics: Decodable { let name: String, now: Int64, windowMs: Int64, posts: [Post], expected: [Topic] }
        let sources: [Sources], platforms: [Platforms], categoryLabels: [CategoryLabel], categoryMatches: [CategoryMatch]
        let tags: [Tag], genders: [Gender], topics: [Topics]
    }

    @Test func matchesFeedFilterVectors() throws {
        let v = try Self.loadVector("feed-filters.json", as: FeedFiltersFile.self)
        #expect(!v.sources.isEmpty && !v.platforms.isEmpty && !v.categoryLabels.isEmpty && !v.categoryMatches.isEmpty)
        #expect(!v.tags.isEmpty && !v.genders.isEmpty && !v.topics.isEmpty)
        for c in v.sources {
            let settings = Vault.FeedSettings(enabled: true, sensitiveSources: c.sensitive)
            let found = FeedFilterRules.sources(c.feeds.map { CardFeedSource($0) }, spaceName: c.space, settings: settings)
            #expect(found.map { .init(key: $0.key, label: $0.label, count: $0.count) } == c.expected, "\(c.name)")
        }
        for c in v.platforms {
            #expect(FeedFilterRules.platforms(present: Set(c.present)).map(\.label) == c.expected)
        }
        for c in v.categoryLabels {
            #expect(FeedFilterRules.label(of: .init(category: c.category, sourceKey: c.sourceKey), spaceName: c.space) == c.expected)
        }
        for c in v.categoryMatches {
            let pick = FeedCategoryPick(category: c.filter.category, sourceKey: c.filter.sourceKey)
            #expect(FeedFilterRules.matches(pick, category: c.category, sourceKey: c.sourceKey) == c.expected, "\(c)")
        }
        for c in v.tags {
            let feed = CardFeedSource(platform: "dcard", dcardTopics: c.topics)
            #expect(FeedFilterRules.matchesTag(c.tag, feed: feed) { "\(c.title) \(c.text)" } == c.expected, "\(c.name)")
        }
        for c in v.genders {
            let feed = CardFeedSource(platform: c.platform, dcardAuthorGender: c.gender.flatMap(DcardGender.init(rawValue:)))
            #expect(FeedFilterRules.matchesGender(try #require(FeedGenderFilter(rawValue: c.filter)), feed: feed) == c.expected, "\(c)")
        }
        for c in v.topics {
            let posts = c.posts.map { (createdAt: c.now - $0.hoursAgo * 3_600_000, labels: $0.labels) }
            let found = FeedLabelTrend.of(posts, nowMs: c.now, windowMs: c.windowMs)
            #expect(found.map { .init(label: $0.label, badge: $0.badge) } == c.expected, "\(c.name)")
        }
    }

    private struct FeedMuteFile: Decodable {
        struct Case: Decodable {
            let name: String
            let feed: [String: String]
            let text: String
            let mutedAuthors: [String]?
            let mutedKeywords: [String]?
            let reason: String?
        }
        let cases: [Case]
    }

    @Test func matchesFeedMuteVectors() throws {
        let v = try Self.loadVector("feed-mute.json", as: FeedMuteFile.self)
        #expect(!v.cases.isEmpty)
        for c in v.cases {
            let feed = CardFeedSource(platform: "rss", source: c.feed["source"], author: c.feed["author"])
            var settings = Vault.FeedSettings()
            settings.mutedAuthors = c.mutedAuthors
            settings.mutedKeywords = c.mutedKeywords
            #expect(FeedDisplay.feedMuteReason(feed: feed, textHaystack: c.text, settings: settings) == c.reason, "\(c.name)")
        }
    }

    private struct FeedPrivacyFile: Decodable {
        struct Case: Decodable {
            let name: String
            let vault: [String: JSONValue]
            let locked: Bool
            let expectedAi: Bool
            let expectedOpen: Bool
            let expectedPrivate: Bool
        }
        let spaces: [Case]
    }

    @Test func matchesFeedPrivacyVectors() throws {
        let v = try Self.loadVector("feed-privacy.json", as: FeedPrivacyFile.self)
        #expect(!v.spaces.isEmpty)
        let base: [String: JSONValue] = [
            "id": .string("v1"), "name": .string("Feed"), "owner_id": .string("u1"), "lock": .string("none"),
            "ai_access": .string("off"), "created_at": .int(1), "hidden": .bool(false),
        ]
        for c in v.spaces {
            let data = try JSONEncoder().encode(JSONValue.object(base.merging(c.vault) { $1 }))
            let vault = try JSONDecoder().decode(Vault.self, from: data)
            #expect(vault.allowsFeedAi == c.expectedAi, "\(c.name): AI")
            #expect(vault.isOpenToFeedAi == c.expectedOpen, "\(c.name): open")
            #expect(Vault.unlockedPrivateFeeds([vault], locked: c.locked ? ["v1"] : []) == (c.expectedPrivate ? ["v1"] : []), "\(c.name): private")
        }
    }

    private struct FeedPostMediaFile: Decodable {
        struct Case: Decodable {
            struct Saved: Decodable { let content: JSONValue; let feed: JSONValue }
            let name: String
            let card: [String: JSONValue]
            let lines: [String]
            let savedUrls: [String]
            let expectedLinks: [String]
            let expectedCarded: [Bool]
            let expectedPhotos: [String]
            let expectedSaved: Saved
        }
        let posts: [Case]
    }

    @Test func matchesFeedPostMediaVectors() throws {
        let v = try Self.loadVector("feed-post-media.json", as: FeedPostMediaFile.self)
        #expect(!v.posts.isEmpty)
        for c in v.posts {
            let content = try #require(c.card["content"]), raw = try #require(c.card["feed"])
            let feed = try #require(CardFeedSource(raw), "\(c.name): feed")
            let links = FeedPostMedia.linksToCard(title: c.card["title"]?.stringValue ?? "", content: content, feed: feed)
            #expect(links == c.expectedLinks, "\(c.name): links")
            let keys = Set(links.prefix(FeedPostMedia.maxLinkCards).map(FeedPostMedia.linkCardKey))
            #expect(c.lines.map { FeedPostMedia.isOnlyCardedLinks($0, keys: keys) } == c.expectedCarded, "\(c.name): lines")
            #expect(FeedPostMedia.photoUrls(content: content, feed: feed) == c.expectedPhotos, "\(c.name): photos")
            let nodes = c.savedUrls.indices.map { JSONValue.object(["type": "photo", "attrs": ["id": .string("p\($0)")]]) }
            let saved = FeedPostMedia.withSavedPhotos(content: content, feed: raw, nodes: nodes, savedUrls: c.savedUrls)
            #expect(saved.content == c.expectedSaved.content, "\(c.name): saved text")
            #expect(saved.feed == c.expectedSaved.feed, "\(c.name): saved source")
        }
    }

    private struct FeedAlgorithmPageFile: Decodable {
        struct Pace: Decodable {
            let name: String
            let budget: FeedReadingBudget
            let dailyReads: Int
            let pace: String
        }
        struct Learned: Decodable {
            let now: Int64
            let stats: [String: FeedSourceStat]
            let expected: [String: Double]
        }
        struct AllOn: Decodable {
            let name: String
            let enabled: Bool
            let sources: [String]
            let keys: [String]
            let expected: Bool
        }
        let pace: [Pace]
        let learned: Learned
        let allOn: [AllOn]
    }

    @Test func matchesFeedAlgorithmPageVectors() throws {
        let v = try Self.loadVector("feed-algorithm-page.json", as: FeedAlgorithmPageFile.self)
        #expect(!v.pace.isEmpty && !v.allOn.isEmpty)
        for c in v.pace {
            #expect(c.budget.dailyReads == c.dailyReads, "\(c.name)")
            #expect(c.budget.pace.rawValue == c.pace, "\(c.name)")
        }
        #expect(FeedRanking.learnedSourceScores(v.learned.stats, nowMs: v.learned.now) == v.learned.expected)
        for c in v.allOn {
            #expect(FeedDigest.allSourcesOn(enabled: c.enabled, chosen: c.sources, keys: c.keys) == c.expected, "\(c.name)")
        }
    }

    private struct FeedSourceSettingsFile: Decodable {
        struct Synced: Decodable { let name: String; let at: Int64?; let now: Int64; let expected: String }
        struct Boards: Decodable { let name: String; let picked: [String]; let typed: String; let boards: [String]; let invalid: String? }
        struct Settings: Decodable { let name: String; let feed: Vault.FeedSettings; let expected: JSONValue }
        struct Filters: Decodable { let name: String; let url: String; let expected: String }
        struct Name: Decodable { let alias: String; let expected: String }
        let synced: [Synced]
        let dcardBoards: [Boards]
        let dcardSettings: [Settings]
        let pttFilters: [Filters]
        let dcardNames: [Name]
    }

    @Test func matchesFeedSourceSettingsVectors() throws {
        let v = try Self.loadVector("feed-source-settings.json", as: FeedSourceSettingsFile.self)
        #expect(!v.synced.isEmpty && !v.dcardBoards.isEmpty && !v.dcardSettings.isEmpty && !v.dcardNames.isEmpty)
        for c in v.synced {
            #expect(FeedDisplay.syncedAgo(c.at, nowMs: c.now) == c.expected, "\(c.name)")
        }
        for c in v.dcardBoards {
            let choice = DcardFeeds.boardChoice(picked: c.picked, typed: c.typed)
            #expect(choice.boards == c.boards && choice.invalid == c.invalid, "\(c.name)")
        }
        for c in v.dcardSettings {
            let kept = try JSONDecoder().decode(JSONValue.self, from: JSONEncoder().encode(c.feed))
            #expect(kept == c.expected, "\(c.name)")
        }
        for c in v.pttFilters {
            #expect((FeedDisplay.pttFilterSummary(c.url) ?? "") == c.expected, "\(c.name)")
        }
        for c in v.dcardNames {
            #expect(DcardFeeds.forumDisplayName(alias: c.alias) == c.expected, "\(c.alias)")
        }
    }

    private struct NewFeedSpaceFile: Decodable {
        struct Case: Decodable {
            struct Choice: Decodable {
                let source: String
                let pttBoards: [String]?, dcardBoards: [String]?
                let pttTyped: String?, dcardTyped: String?, url: String?, subreddit: String?, name: String?
            }
            struct Feed: Decodable {
                let kind: String, platform: String
                let pttBoard: String?, url: String?, title: String?
            }
            let name: String
            let choice: Choice
            let suggested: String
            let space: String?
            let feeds: [Feed]?
            let problem: String?
        }
        let cases: [Case]
    }

    @Test func matchesNewFeedSpaceVectors() throws {
        let v = try Self.loadVector("feed-new-space.json", as: NewFeedSpaceFile.self)
        #expect(!v.cases.isEmpty)
        for c in v.cases {
            let choice = FeedSpaceChoice(
                source: c.choice.source, pttBoards: c.choice.pttBoards ?? [], pttTyped: c.choice.pttTyped ?? "",
                dcardBoards: c.choice.dcardBoards ?? [], dcardTyped: c.choice.dcardTyped ?? "",
                url: c.choice.url ?? "", subreddit: c.choice.subreddit ?? "", name: c.choice.name ?? ""
            )
            #expect(choice.suggestedName == c.suggested, "\(c.name)")
            do throws(NewFeedSpace.Problem) {
                let space = try NewFeedSpace(choice)
                #expect(c.problem == nil && space.name == c.space, "\(c.name)")
                // A website's kind is left for the server to tell.
                let sources = space.sources.map { NewFeedSpace.Source(kind: $0.kind, platform: $0.platform ?? "rss", pttBoard: $0.pttBoard, url: $0.url, title: $0.title) }
                #expect(sources == c.feeds?.map { NewFeedSpace.Source(kind: $0.kind, platform: $0.platform, pttBoard: $0.pttBoard, url: $0.url, title: $0.title) }, "\(c.name)")
            } catch {
                #expect(error.message == c.problem, "\(c.name)")
            }
        }
    }

    private struct SpacePickerFile: Decodable {
        struct Space: Decodable { let id: String; let name: String; let members: Int?; let pinned_at: Int64?; let encrypted: Bool? }
        struct Tab: Decodable, Equatable {
            let id: String, label: String, count: Int
            init(from decoder: any Decoder) throws {
                var c = try decoder.unkeyedContainer()
                (id, label, count) = (try c.decode(String.self), try c.decode(String.self), try c.decode(Int.self))
            }
        }
        struct TabsCase: Decodable { let name: String; let spaces: [String]; let expected: [Tab] }
        struct Case: Decodable { let name: String; let folder: String; let query: String; let expected: [String] }
        struct About: Decodable { let space: String; let expected: String }
        let spaces: [Space], folders: [ChatFolder], tabs: [TabsCase], cases: [Case], about: [About]
    }

    private struct TelegramSendFile: Decodable {
        struct Case: Decodable {
            let name: String
            let card: [String: JSONValue]
            let deleted: Bool?
            let autoDelete: Bool?
            let expected: String?
        }
        struct Waiting: Decodable {
            struct Group: Decodable { let count: Int; let createdAt: Int64; let batch: String? }
            let name: String, groups: [Group], held: Int
        }
        let me: String
        let since: Int64
        let now: Int64
        let cases: [Case]
        let waiting: [Waiting]
    }

    @Test func matchesTelegramSendVectors() throws {
        let v = try Self.loadVector("telegram-send.json", as: TelegramSendFile.self)
        #expect(!v.cases.isEmpty)
        for c in v.cases {
            let card = Card(id: "c", vaultId: "v", updatedAt: v.now, deleted: c.deleted == true, seq: 1, payload: c.card)
            let why = TelegramSendRule.whyNot(card, me: v.me, since: v.since, now: v.now, autoDelete: c.autoDelete == true)
            #expect(why?.rawValue == c.expected, "\(c.name)")
        }
        #expect(!v.waiting.isEmpty)
        for w in v.waiting {
            let waiting = w.groups.enumerated().flatMap { i, g in
                (0..<g.count).map { n in
                    var payload: [String: JSONValue] = ["type": "note", "createdAt": .int(g.createdAt)]
                    if let batch = g.batch { payload["batch"] = .string(batch) }
                    return Card(id: "\(i)-\(n)", vaultId: "v", updatedAt: v.now, deleted: false, seq: 1, payload: payload)
                }
            }
            #expect(TelegramSendRule.heldAsTooMany(waiting, now: v.now).count == w.held, "\(w.name)")
        }
    }

    @Test func matchesSpacePickerVectors() throws {
        let v = try Self.loadVector("space-picker.json", as: SpacePickerFile.self)
        #expect(!v.tabs.isEmpty && !v.cases.isEmpty && !v.about.isEmpty)
        let spaces = v.spaces.map { s in
            var space = Vault(id: s.id, name: s.name, owner_id: "u1", lock: .none, ai_access: .off, created_at: 1, pin: nil, hidden: false, encryption: s.encrypted == true ? ["v": 1] : nil)
            space.members = s.members
            space.pinned_at = s.pinned_at
            return space
        }
        for c in v.tabs {
            let tabs = SpacePicker.tabs(spaces.filter { c.spaces.contains($0.id) }, v.folders)
            #expect(tabs == c.expected.map { SpacePicker.Tab(id: $0.id, label: $0.label, count: $0.count) }, "\(c.name)")
        }
        for c in v.cases {
            #expect(SpacePicker.shown(spaces, in: c.folder, v.folders, query: c.query).map(\.id) == c.expected, "\(c.name)")
        }
        for c in v.about {
            #expect(spaces.first { $0.id == c.space }.map(SpacePicker.about) == c.expected, "\(c.space)")
        }
    }

    @Test func matchesTodosAndRepeatVectors() throws {
        let v = try Self.loadVector("todos-and-repeat.json", as: TodosAndRepeatFile.self)
        #expect(!v.isOverdue.isEmpty)
        for c in v.isOverdue {
            var payload: [String: JSONValue] = [
                "type": .string(c.card.type),
                "title": .string("Card"),
                "content": Doc.empty,
                "tags": .array([]),
                "status": .string(c.card.status),
                "waiting": .bool(c.card.waiting),
            ]
            if let due = c.card.due { payload["due"] = .string(due) }
            if let dueTime = c.card.dueTime { payload["dueTime"] = .string(dueTime) }
            let card = Card(id: "c1", vaultId: "v1", updatedAt: 1, deleted: false, seq: 1, payload: payload)
            #expect(card.isOverdue(today: c.today, now: c.now) == c.expected, "\(c.name)")
        }
        #expect(!v.completeTodo.isEmpty)
        for c in v.completeTodo {
            var payload: [String: JSONValue] = [
                "type": .string("todo"),
                "title": .string("Todo"),
                "content": Doc.empty,
                "tags": .array([]),
                "status": .string("open"),
                "waiting": .bool(c.todo.waiting),
            ]
            if let due = c.todo.due { payload["due"] = .string(due) }
            if let start = c.todo.start { payload["start"] = .string(start) }
            if let repSpec = c.todo.repeatSpec {
                payload["repeat"] = try repSpec.toRepeat(context: c.name).json
            }
            var card = Card(id: "t1", vaultId: "v1", updatedAt: 1, deleted: false, seq: 1, payload: payload)
            card.complete(today: c.today, at: 1_000)
            #expect((card.isDone ? "done" : "open") == c.expected.status, "\(c.name): status")
            #expect(card.due == c.expected.due, "\(c.name): due")
            #expect(card.start == c.expected.start, "\(c.name): start")
            #expect(card.waiting == c.expected.waiting, "\(c.name): waiting")
        }
        #expect(!v.firstDue.isEmpty)
        for c in v.firstDue {
            let rep = try c.repeatSpec.toRepeat(context: "firstDue(\(c.today))")
            #expect(rep.firstDue(today: c.today) == c.expected, "firstDue(\(c.repeatSpec.unit), \(c.today))")
        }
        #expect(!v.nextDue.isEmpty)
        for c in v.nextDue {
            let rep = try c.repeatSpec.toRepeat(context: c.name)
            #expect(rep.nextDue(after: c.due, today: c.today) == c.expected, "\(c.name)")
        }
        #expect(!v.repeatFormatting.isEmpty)
        for c in v.repeatFormatting {
            let rep = try c.repeatSpec.toRepeat(context: c.word)
            #expect(rep.label == c.label, "\(c.word): label")
            #expect(rep.word == c.word, "\(c.word): word")
            #expect(Repeat.parse(c.word) == rep, "\(c.word): roundtrip")
        }
    }

    @Test func matchesNotificationsVectors() throws {
        let v = try Self.loadVector("notifications.json", as: NotificationsFile.self)
        #expect(!v.effectiveMode.isEmpty)
        for c in v.effectiveMode {
            let notifyMode = try c.notifyMode.map { try #require(NotifyMode(rawValue: $0), "Unknown mode in \(c.name)") }
            let defaultMode = try c.defaultMode.map { try #require(NotifyMode(rawValue: $0), "Unknown defaultMode in \(c.name)") } ?? .all
            let actual = VaultNotify(mode: notifyMode).effectiveMode(defaultMode)
            #expect(actual.rawValue == c.expected, "\(c.name)")
        }
        #expect(!v.isQuietNow.isEmpty)
        for c in v.isQuietNow {
            let tz = try #require(TimeZone(identifier: c.timeZone), "Unknown timezone '\(c.timeZone)' in \(c.name)")
            let now = try Self.parseIsoDate(c.nowIso, context: c.name)
            let schedule = QuietSchedule(start: c.quiet.start, end: c.quiet.end, days: c.quiet.days)
            #expect(schedule.isQuiet(at: now, timeZone: tz) == c.expected, "\(c.name)")
        }
        #expect(!v.shouldNotify.isEmpty)
        for c in v.shouldNotify {
            let defaultMode = try #require(NotifyMode(rawValue: c.defaultMode), "Unknown defaultMode in \(c.name)")
            let deviceTz = try #require(TimeZone(identifier: c.deviceTimeZone), "Unknown deviceTimeZone in \(c.name)")
            let now = try Self.parseIsoDate(c.nowIso, context: c.name)
            let lastMs = try c.lastNotifiedAtIso.map { Int64(try Self.parseIsoDate($0, context: c.name).timeIntervalSince1970 * 1000) }
            let notify: VaultNotify
            if let n = c.notify {
                let mode = try n.mode.map { try #require(NotifyMode(rawValue: $0), "Unknown mode in \(c.name)") }
                let mutedUntilMs = try n.mutedUntilIso.map { Int64(try Self.parseIsoDate($0, context: c.name).timeIntervalSince1970 * 1000) }
                let quiet = n.quiet.map { QuietSchedule(start: $0.start, end: $0.end, days: $0.days) }
                notify = VaultNotify(mode: mode, throttleSeconds: n.throttleSeconds, mutedUntil: mutedUntilMs, quiet: quiet, timeZone: n.timeZone)
            } else {
                notify = VaultNotify()
            }
            #expect(notify.isMuted(at: now, timeZone: deviceTz, defaultMode: defaultMode) == c.expectedMuted, "\(c.name): muted")
            #expect(notify.shouldNotify(isReplyToMe: c.isReplyToMe, lastNotifiedAt: lastMs, at: now, timeZone: deviceTz, defaultMode: defaultMode) == c.expectedNotify, "\(c.name): shouldNotify")
        }
    }
}
