import Foundation

/// The journal stream, as the web app's `stream.ts`: what it's narrowed to, how it's ordered, and the day each bubble
/// is grouped under.
public struct StreamItem: Sendable, Hashable, Identifiable {
    public var card: Card
    /// The day it's grouped under: written, or edited or due with those sorts ('' for no due date), or a tag's ID with
    /// a group sort.
    public var day: String
    public var at: Int64
    public var id: String { card.id }

    public init(card: Card, day: String, at: Int64) {
        self.card = card
        self.day = day
        self.at = at
    }
}

public struct StreamFilter: Codable, Sendable, Hashable {
    /// Notes (stacks left out), todos, or stacks.
    public enum EntryType: String, Codable, Sendable, CaseIterable { case note, todo, stack }
    /// Open or done, or open and due by today, after today, or with no date, or waiting.
    public enum TodoStatus: String, Codable, Sendable, CaseIterable { case open, done, today, upcoming, undated, waiting }
    /// Entries holding something besides plain text, matching the web's `Contains`.
    public enum Contains: String, Codable, Sendable, CaseIterable { case link, photo, video, audio, file, checklist, code, entry, location, hidden }
    /// Oldest first like a chat (the default), newest first, recently edited, by due date, or by an ordered tag group.
    public enum Sort: Codable, Sendable, Hashable {
        case written, newest, edited, due
        case group(String)
    }

    public var sort: Sort = .written
    public var type: EntryType?
    public var status: TodoStatus?
    /// A preset (`today`, `yesterday`, `week`, `month`, `this-month`, `last-month`, `this-year`, `last-year`),
    /// a day (`YYYY-MM-DD`), or a range written `from..to`.
    public var when: String?
    public var tagId: String?
    public var vaultId: String?
    /// The spaces of the folder picked above the list of spaces, when it isn't All and no one space is: a view across
    /// spaces (Today, the calendar, Photos) keeps to them. Set as a view is shown, not part of the page.
    public var vaultIds: Set<String>?
    public var has: Contains?
    /// Archived entries instead of the rest.
    public var archived = false
    /// Templates instead of the rest.
    public var template = false
    /// Unified Scheduled messages & Reminders view (`entry_reminders` + `scheduled_cards`), shown under Type.
    public var reminder = false
    /// Global All Feeds hub (`More → Feeds`), aggregating posts across all unlocked Feed Spaces.
    public var feeds = false
    /// Shown as a board: a tag group's ID, `state` for Open, Waiting and Done, or `pick` to choose.
    public var board: String?
    /// A layout across spaces (Calendar, Timeline, Photos, Links, Files, Archive, Trash, History from More) that keeps
    /// its Space chip when narrowed to a space, as opposed to a space's own layout.
    public var across = false

    public init(
        sort: Sort = .written, type: EntryType? = nil, status: TodoStatus? = nil, when: String? = nil, tagId: String? = nil, vaultId: String? = nil,
        vaultIds: Set<String>? = nil, has: Contains? = nil, archived: Bool = false, template: Bool = false, reminder: Bool = false, feeds: Bool = false, board: String? = nil, across: Bool = false
    ) {
        self.sort = sort
        self.type = type
        self.status = status
        self.when = when
        self.tagId = tagId
        self.vaultId = vaultId
        self.vaultIds = vaultIds
        self.has = has
        self.archived = archived
        self.template = template
        self.reminder = reminder
        self.feeds = feeds
        self.board = board
        self.across = across
    }

    private enum CodingKeys: String, CodingKey {
        case sort, type, status, when, tagId, vaultId, vaultIds, has, archived, template, reminder, feeds, board, across
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        sort = try c.decodeIfPresent(Sort.self, forKey: .sort) ?? .written
        type = try c.decodeIfPresent(EntryType.self, forKey: .type)
        status = try c.decodeIfPresent(TodoStatus.self, forKey: .status)
        when = try c.decodeIfPresent(String.self, forKey: .when)
        tagId = try c.decodeIfPresent(String.self, forKey: .tagId)
        vaultId = try c.decodeIfPresent(String.self, forKey: .vaultId)
        vaultIds = try c.decodeIfPresent(Set<String>.self, forKey: .vaultIds)
        has = try c.decodeIfPresent(Contains.self, forKey: .has)
        archived = try c.decodeIfPresent(Bool.self, forKey: .archived) ?? false
        template = try c.decodeIfPresent(Bool.self, forKey: .template) ?? false
        reminder = try c.decodeIfPresent(Bool.self, forKey: .reminder) ?? false
        feeds = try c.decodeIfPresent(Bool.self, forKey: .feeds) ?? false
        board = try c.decodeIfPresent(String.self, forKey: .board)
        across = try c.decodeIfPresent(Bool.self, forKey: .across) ?? false
    }

    /// Whether it mixes every space: no space, tag, status, day, Archive, templates, reminders, or All Feeds. No stream
    /// does any more, as on the web; the journal opens a space instead.
    public var mixesSpaces: Bool { vaultId == nil && tagId == nil && status == nil && when == nil && !archived && !template && !reminder && !feeds }

    public var isFiltered: Bool { type != nil || status != nil || when != nil || tagId != nil || vaultId != nil || has != nil || archived || template || reminder || feeds }

    /// Narrowed by more than the space it's opened in, which isn't a filter to take off: what an empty page goes by.
    public var isNarrowed: Bool { across ? isFiltered : with { $0.vaultId = nil }.isFiltered }

    /// A todo status only makes sense for todos, so it narrows to them.
    public var effectiveType: EntryType? { status != nil ? .todo : type }

    public enum Part: Sendable, Hashable { case type, status, when, tag, vault, has, archived, template, reminder }

    /// The parts a filter is made of, in the order they're named, each with what's left without it.
    public var parts: [(part: Part, without: StreamFilter)] {
        var out: [(Part, StreamFilter)] = []
        if effectiveType != nil {
            var f = self
            f.type = nil
            f.status = nil
            out.append((.type, f))
        }
        if status != nil {
            var f = self
            f.type = effectiveType
            f.status = nil
            out.append((.status, f))
        }
        if when != nil { out.append((.when, with { $0.when = nil })) }
        if tagId != nil { out.append((.tag, with { $0.tagId = nil })) }
        if vaultId != nil { out.append((.vault, with { $0.vaultId = nil })) }
        if has != nil { out.append((.has, with { $0.has = nil })) }
        if archived { out.append((.archived, with { $0.archived = false })) }
        if template { out.append((.template, with { $0.template = false })) }
        if reminder { out.append((.reminder, with { $0.reminder = false })) }
        return out
    }

    public func with(_ change: (inout StreamFilter) -> Void) -> StreamFilter {
        var f = self
        change(&f)
        return f
    }

}

extension StreamFilter.Sort {
    public static let labels: [(StreamFilter.Sort, String)] = [(.written, "Oldest first"), (.newest, "Newest first"), (.edited, "Recently edited"), (.due, "Due date")]

    public func label(groups: [TagGroup]) -> String {
        if case .group(let id) = self, let g = groups.first(where: { $0.id == id }) { return "By \(g.title.lowercased())" }
        return Self.labels.first { $0.0 == self }?.1 ?? "Oldest first"
    }
}

public enum StreamLabels {
    public static let contains: [StreamFilter.Contains: String] = [
        .link: "With links",
        .photo: "With photos",
        .video: "With videos",
        .audio: "With voice or sound",
        .file: "With files",
        .checklist: "With checklists",
        .code: "With code",
        .entry: "With links to entries",
        .location: "With a place",
        .hidden: "With hidden text",
    ]
    public static let containsChoice: [StreamFilter.Contains: String] = [
        .link: "Links",
        .photo: "Photos",
        .video: "Videos",
        .audio: "Voice and sound",
        .file: "Files",
        .checklist: "Checklists",
        .code: "Code",
        .entry: "Links to entries",
        .location: "A place",
        .hidden: "Hidden text",
    ]
    public static let status: [StreamFilter.TodoStatus: String] = [
        .open: "Open", .done: "Done", .today: "Due today", .upcoming: "Upcoming", .undated: "No date", .waiting: "Waiting",
    ]
    public static let statusOrder: [StreamFilter.TodoStatus] = [.open, .today, .upcoming, .undated, .waiting, .done]
    public static let type: [StreamFilter.EntryType: String] = [.note: "Notes", .todo: "Todos", .stack: "Stacks"]
    /// The presets in the order the date picker offers them.
    public static let whenOrder: [(key: String, label: String)] = [
        ("today", "Today"),
        ("yesterday", "Yesterday"),
        ("week", "Past 7 days"),
        ("month", "Past 30 days"),
        ("this-month", "This month"),
        ("last-month", "Last month"),
        ("this-year", "This year"),
        ("last-year", "Last year"),
    ]
    public static let when: [String: String] = Dictionary(uniqueKeysWithValues: whenOrder.map { ($0.key, $0.label) })

    public static func when(_ when: String, today: String) -> String {
        if let preset = Self.when[when] { return preset }
        if let (from, to) = Stream.dayRange(when) {
            let year = today.prefix(4)
            guard let a = DateKey.date(from), let b = DateKey.date(to) else { return when }
            var style = Date.FormatStyle().month(.abbreviated).day()
            if from.prefix(4) != year || to.prefix(4) != year { style = style.year() }
            return "\(a.formatted(style)) – \(b.formatted(style))"
        }
        return DateKey.relativeDay(when, today: today)
    }
}

/// A length of time the date picker can measure from a picked day: "2 weeks ending Nov 9".
public enum DateSpanUnit: String, Sendable, CaseIterable { case day, week, month, year }
public enum DateSpanSide: String, Sendable, CaseIterable { case starting, ending, around }

public enum Stream {
    /// The first and last day of a `from..to` range, or nil when it isn't one.
    public static func dayRange(_ when: String) -> (String, String)? {
        guard let m = when.wholeMatch(of: /(\d{4}-\d{2}-\d{2})\.\.(\d{4}-\d{2}-\d{2})/) else { return nil }
        let (a, b) = (String(m.1), String(m.2))
        return DateKey.isKey(a) && DateKey.isKey(b) && a <= b ? (a, b) : nil
    }

    /// The `when` for the days from one to another, in either order: a single day when they're the same.
    public static func daysWhen(_ a: String, _ b: String) -> String {
        if a == b { return a }
        return a < b ? "\(a)..\(b)" : "\(b)..\(a)"
    }

    private static func moveBy(_ day: String, count: Int, unit: DateSpanUnit) -> String {
        switch unit {
        case .day: DateKey.adding(count, to: day)
        case .week: DateKey.adding(count * 7, to: day)
        case .month: DateKey.addMonthsClamped(day, count)
        case .year: DateKey.addMonthsClamped(day, count * 12)
        }
    }

    /// The first and last day of a span from a picked day, both included.
    public static func spanRange(_ day: String, count: Int, unit: DateSpanUnit, side: DateSpanSide) -> (String, String) {
        switch side {
        case .starting: (day, DateKey.adding(-1, to: moveBy(day, count: count, unit: unit)))
        case .ending: (DateKey.adding(1, to: moveBy(day, count: -count, unit: unit)), day)
        case .around: (moveBy(day, count: -count, unit: unit), moveBy(day, count: count, unit: unit))
        }
    }

    /// Starting from the day, unless that would run past today, where nothing is written yet.
    public static func spanSide(_ day: String, count: Int, unit: DateSpanUnit, today: String) -> DateSpanSide {
        spanRange(day, count: count, unit: unit, side: .starting).1 > today ? .ending : .starting
    }

    /// The first and last day of a `when`.
    public static func whenRange(_ when: String, today: String) -> (String, String) {
        switch when {
        case "today": return (today, today)
        case "yesterday":
            let y = DateKey.adding(-1, to: today)
            return (y, y)
        case "week": return (DateKey.adding(-6, to: today), today)
        case "month": return (DateKey.adding(-29, to: today), today)
        case "this-month":
            return ("\(DateKey.monthKey(today))-01", today)
        case "last-month":
            let month = DateKey.monthKey(today)
            let last = DateKey.addMonths(month, -1)
            return ("\(last)-01", DateKey.adding(-1, to: "\(month)-01"))
        case "this-year":
            let year = today.prefix(4)
            return ("\(year)-01-01", today)
        case "last-year":
            let year = (Int(today.prefix(4)) ?? 2026) - 1
            return ("\(year)-01-01", "\(year)-12-31")
        default: return dayRange(when) ?? (when, when)
        }
    }

    /// Whether an entry holds what a Contains filter asks for.
    public static func contains(_ card: Card, _ has: StreamFilter.Contains) -> Bool {
        if card.viewOnce { return false }
        let content = card.content
        switch has {
        case .link: return !Doc.linkUrls(content).isEmpty
        case .photo: return Doc.hasPhoto(content)
        case .video: return Doc.files(content).contains(where: \.isVideo)
        case .audio: return Doc.files(content).contains(where: \.isAudio)
        case .file: return !Doc.fileIds(content).isEmpty
        case .checklist: return Doc.checklistProgress(content) != nil
        case .code: return Doc.holds(content, type: "codeBlock") || Doc.holds(content, type: "code", mark: true)
        case .entry: return !Doc.linkedCardIds(content).isEmpty
        case .location: return card.location != nil
        case .hidden: return Doc.holds(content, type: "hidden", mark: true)
        }
    }

    public static func entryDay(_ card: Card) -> String { DateKey.of(Date(ms: card.createdAt)) }

    static func matchesStatus(_ card: Card, _ status: StreamFilter.TodoStatus, today: String) -> Bool {
        if status == .done { return card.isDone }
        if card.isDone { return false }
        switch status {
        case .open: return true
        case .waiting: return card.waiting
        case _ where card.waiting: return false
        case .today: return card.due.map { $0 <= today } ?? false
        case .upcoming: return card.due.map { $0 > today } ?? false
        case .undated: return card.due == nil
        default: return true
        }
    }

    /// Whether an entry passes a filter. Tags aren't entries, so none does.
    public static func matcher(_ filter: StreamFilter, today: String, sharedInto: SharedInto = [:]) -> (Card, String?) -> Bool {
        let type = filter.effectiveType
        let (from, to) = filter.when.map { whenRange($0, today: today) } ?? ("", "9999")
        let within = filter.vaultId == nil ? filter.vaultIds : nil
        return { card, day in
            guard card.isEntry else { return false }
            if let type, type == .stack ? !card.isStack : (card.type.rawValue != type.rawValue || card.isStack) { return false }
            if let tag = filter.tagId, !card.tags.contains(tag) { return false }
            if let vault = filter.vaultId, card.vaultId != vault, !(sharedInto[card.id] ?? []).contains(vault) { return false }
            if let within, !within.contains(card.vaultId), !(sharedInto[card.id] ?? []).contains(where: within.contains) { return false }
            if let status = filter.status, card.type != .todo || !matchesStatus(card, status, today: today) { return false }
            if let has = filter.has, !contains(card, has) { return false }
            if filter.archived && !card.archived { return false }
            if filter.template && !card.template { return false }
            if filter.feeds && card.feed == nil { return false }
            let d = day ?? entryDay(card)
            return d >= from && d <= to
        }
    }

    /// Collapses accidental cross-device / write-back duplicates that share the exact same Telegram message
    /// `(vaultId, telegram.chat, telegram.id)` in a space, keeping the richer (non-coming / media / earlier) entry.
    private static func dedupeTelegramItems(_ items: [StreamItem]) -> [StreamItem] {
        var seen: [String: Int]? = nil
        var hasDup = false
        var keep = Array(repeating: true, count: items.count)

        func score(_ c: Card) -> Int {
            (c.type == .note && c.telegram?.coming != nil ? 0 : 4)
                + (c.type == .note && c.media != nil ? 2 : 0)
                + (!c.reactions.isEmpty ? 1 : 0)
        }

        for i in items.indices {
            let c = items[i].card
            guard let tg = c.telegram, !c.isService else { continue }
            let key = "\(c.vaultId)\0\(tg.chat)\0\(tg.id)"
            if seen == nil { seen = [:] }
            if let prevIdx = seen?[key] {
                hasDup = true
                let prev = items[prevIdx].card
                let cScore = score(c)
                let pScore = score(prev)
                if cScore > pScore || (cScore == pScore && c.createdAt < prev.createdAt) {
                    keep[prevIdx] = false
                    seen?[key] = i
                } else {
                    keep[i] = false
                }
            } else {
                seen?[key] = i
            }
        }
        return hasDup ? items.enumerated().compactMap { keep[$0.offset] ? $0.element : nil } : items
    }

    /// Notes and todos in the order they were written, oldest first, like messages in a chat.
    public static func items(_ index: CardIndex, _ filter: StreamFilter = StreamFilter(), today: String = DateKey.today(), sharedInto: SharedInto = [:]) -> [StreamItem] {
        let keep = matcher(filter, today: today, sharedInto: sharedInto)
        var rawItems: [StreamItem] = []
        for card in index.live where card.isEntry && card.archived == filter.archived && card.template == filter.template {
            let day = entryDay(card)
            if keep(card, day) { rawItems.append(StreamItem(card: card, day: day, at: card.createdAt)) }
        }
        let items = dedupeTelegramItems(rawItems)
        if case .group(let id) = filter.sort, let group = index.tagGroups.groups.first(where: { $0.id == id }) {
            return items.map { item -> (StreamItem, Int) in
                let rank = group.rank(item.card.tags)
                var i = item
                i.day = rank < group.members.count ? group.members[rank].id : ""
                return (i, rank)
            }.sorted { ($0.1, $0.0.at) < ($1.1, $1.0.at) }.map(\.0)
        }
        switch filter.sort {
        case .newest: return items.sorted { $0.at > $1.at }
        case .edited:
            return items.map { i in
                var e = i
                e.at = i.card.updatedAt
                e.day = DateKey.of(Date(ms: i.card.updatedAt))
                return e
            }.sorted { $0.at < $1.at }
        case .due:
            // Soonest first, and on a day by time, with todos due any time that day after the timed ones; anything
            // without a due date after, oldest written first.
            let time = { (i: StreamItem) in i.card.type == .todo ? (i.card.dueTime ?? "24:00") : "24:00" }
            return items.map { i in
                var d = i
                d.day = i.card.type == .todo ? (i.card.due ?? "") : ""
                return d
            }.sorted { a, b in
                if a.day == b.day { return (time(a), a.at) < (time(b), b.at) }
                if a.day.isEmpty { return false }
                if b.day.isEmpty { return true }
                return a.day < b.day
            }
        default: return items.sorted { $0.at < $1.at }
        }
    }

    /// The stream with each stack's entries folded into it, where the stack is in the stream too.
    public static func foldStacks(_ items: [StreamItem], stackOf: [String: String]) -> [StreamItem] {
        guard !stackOf.isEmpty else { return items }
        let shown = Set(items.map(\.card.id))
        return items.filter { i in stackOf[i.card.id].map { !shown.contains($0) } ?? true }
    }
}
