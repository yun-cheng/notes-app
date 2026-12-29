import NotesKit
import SwiftUI

extension Card {
    /// A todo on the calendar and the timeline: from its start date to its due date, or on the one day it has.
    var span: (from: String, to: String)? {
        guard let from = start ?? due, let to = due ?? start else { return nil }
        return from <= to ? (from, to) : (to, from)
    }
}

extension AppModel {
    /// Moves a todo by some days: its due date and start date both, so a span keeps its length.
    func shift(_ id: String, by days: Int) {
        guard days != 0 else { return }
        update(id) { c in
            if let d = c.due { c.due = DateKey.adding(days, to: d) }
            if let s = c.start { c.start = DateKey.adding(days, to: s) }
        }
    }

    /// Moves one end of a todo's span: its start (a start on its due date is none) or its due date. An end can't pass
    /// the other.
    func stretch(_ id: String, end: Bool, by days: Int) {
        guard days != 0, let card = card(id), let span = card.span else { return }
        update(id) { c in
            if end {
                let to = max(span.from, DateKey.adding(days, to: span.to))
                c.due = to
                if c.start == nil && span.from != to { c.start = span.from }
            } else {
                let from = min(span.to, DateKey.adding(days, to: span.from))
                c.start = from == span.to ? nil : from
                if c.due == nil { c.due = span.to }
            }
        }
    }

    /// Todos the calendar and the timeline show: the journal's filter for them, if it has one.
    func datedTodos(_ filter: StreamFilter?, in window: WindowState? = nil) -> [Card] {
        let f = filter ?? StreamFilter()
        let scopedFilter = (window ?? activeWindow)?.scoped(f, in: self) ?? f
        let match = Stream.matcher(scopedFilter.with { $0.type = .todo }, today: today, sharedInto: sharedInto)
        return index.todos.filter { $0.span != nil && match($0, nil) }
    }
}

/// A todo on the calendar and the timeline, from its start to its due date, as the web's `Span`.
struct Span: Identifiable {
    let card: Card
    let from: String
    let to: String
    var id: String { card.id }
    /// What a screen reader says of its bar, as the web's.
    var spoken: String {
        let days = from == to ? DateKey.formatDay(to) : "\(DateKey.formatDay(from)) to \(DateKey.formatDay(to))"
        return "\(card.displayTitle): \(days)" + (card.dueTime.map { ", \($0)" } ?? "")
    }

    /// The todos' spans, the earliest first, a longer one before a shorter from the same day, then by time and title.
    static func of(_ todos: [Card]) -> [Span] {
        todos.compactMap { c in c.span.map { Span(card: c, from: $0.from, to: $0.to) } }
            .sorted { a, b in
                if a.from != b.from { return a.from < b.from }
                if a.to != b.to { return a.to > b.to }
                let ta = a.card.dueTime ?? "99", tb = b.card.dueTime ?? "99"
                if ta != tb { return ta < tb }
                if a.card.title != b.card.title { return a.card.title < b.card.title }
                return a.card.id < b.card.id
            }
    }

    /// The spans in a run of days in rows, each holding spans that don't overlap, so a span keeps one row.
    static func lanes(_ days: [String], _ all: [Span]) -> [[Span]] {
        guard let first = days.first, let last = days.last else { return [] }
        var rows: [[Span]] = []
        for span in all where span.to >= first && span.from <= last {
            if let i = rows.firstIndex(where: { $0.last!.to < span.from }) { rows[i].append(span) } else { rows.append([span]) }
        }
        return rows
    }

    /// The days it covers within a run of days: the index of its first, and how many.
    func place(in days: [String]) -> (at: Int, length: Int)? {
        guard let first = days.first, let last = days.last, to >= first, from <= last else { return nil }
        let a = max(from, first), b = min(to, last)
        return (DateKey.daysBetween(first, a), DateKey.daysBetween(a, b) + 1)
    }

    /// Its tint, as the web's chips and bars: the todo's color, waiting striped, done faint.
    var fill: AnyShapeStyle {
        if card.waiting && !card.isDone { return AnyShapeStyle(Theme.sunken) }
        if let c = card.color { return AnyShapeStyle(Theme.tint(c).opacity(0.35)) }
        return AnyShapeStyle(Theme.accentSoft)
    }
}

/// Paging through months or weeks, with Today, at the top of the page at every width, matching the web's head row.
struct DateNav: View {
    let label: String
    let earlier: String
    let later: String
    let onEarlier: () -> Void
    let onLater: () -> Void
    let onToday: () -> Void

    var body: some View {
        HStack(spacing: 6) {
            Text(label).font(.headline).lineLimit(1)
            Spacer()
            Button("Today", action: onToday).buttonStyle(.bordered)
            Button(action: onEarlier) { Image(systemName: "chevron.left").frame(width: 28, height: 28).contentShape(Rectangle()) }
                .help(earlier).accessibilityLabel(earlier)
            Button(action: onLater) { Image(systemName: "chevron.right").frame(width: 28, height: 28).contentShape(Rectangle()) }
                .help(later).accessibilityLabel(later)
        }
        .buttonStyle(.plain)
        .padding(.horizontal, 16)
        .padding(.vertical, 6)
    }
}

/// The month as a calendar with the todos on it, as the web app's: each from its start to its due date in rows that
/// keep a span on one line through its week, named on its first day and at the start of each week, dragged to another
/// day to move it. A day is picked by pressing it: its todos, and a box to add one due that day, show under the month.
/// On a phone, where a day is too narrow for names, a day shows how many it has.
struct CalendarPage: View {
    @Environment(AppModel.self) private var model
    @Environment(WindowState.self) private var window
    #if os(iOS)
    @Environment(\.horizontalSizeClass) private var sizeClass
    #endif
    @State private var month = DateKey.monthKey(DateKey.today())
    @State private var picked: String?
    @State private var filter: StreamFilter
    @State private var query = ""
    @State private var searching = false
    static let shownLanes = 3

    init(initialFilter: StreamFilter = StreamFilter(type: .todo, across: true)) {
        _filter = State(initialValue: initialFilter.with { $0.type = .todo })
    }

    private var narrow: Bool {
        #if os(iOS)
        sizeClass == .compact
        #else
        false
        #endif
    }

    private var inSpace: String? { !filter.across ? filter.vaultId : nil }

    var body: some View {
        let q = query.trimmingCharacters(in: .whitespaces)
        let hits = q.isEmpty ? nil : Set(model.searchHits(q).map(\.card.id))
        let todos = model.datedTodos(filter, in: window).filter { hits == nil || hits!.contains($0.id) }
        let all = Span.of(todos)
        let weekStart = DisplayPrefs.shared.firstWeekday
        let grid = DateKey.monthGrid(month, weekStart: weekStart)
        let weeks = (0..<6).map { Array(grid[($0 * 7)..<($0 * 7 + 7)]) }
        let day = picked ?? (DateKey.monthKey(model.today) == month ? model.today : month + "-01")
        let diaryDays = Set(model.index.live.filter { $0.isEntry && $0.vaultId == model.diaryVault?.id }.map(Stream.entryDay))
        let title = inSpace.flatMap { model.vault($0)?.name } ?? "Calendar"
        VStack(spacing: 0) {
            FilterChipsForDated(filter: $filter, layout: .calendar)
            nav
            ScrollView {
                VStack(alignment: .leading, spacing: 3) {
                    HStack(spacing: 3) {
                        ForEach(grid.prefix(7), id: \.self) { d in
                            Text(DateKey.date(d).map { $0.formatted(.dateTime.weekday(.abbreviated)) } ?? "").font(.caption).foregroundStyle(Theme.muted).frame(maxWidth: .infinity)
                        }
                    }
                    ForEach(weeks, id: \.first) { week in
                        MonthWeek(week: week, month: month, all: all, picked: day, diaryDays: diaryDays, narrow: narrow) { picked = $0; if DateKey.monthKey($0) != month { month = DateKey.monthKey($0) } }
                    }
                    DayAgenda(day: day, all: all).padding(.top, 18)
                }
                .padding(16)
            }
        }
        .pageBackground()
        .macSerifTitle(title, inlineOnIOS: true)
        .pageSearchBar(isPresented: $searching, query: $query, placeholder: "Search \(title)")
        .toolbar {
            ToolbarItemGroup(placement: .primaryAction) {
                if !searching {
                    Button { searching = true } label: { Label("Search", systemImage: "magnifyingglass") }
                        .keyboardShortcut("/", modifiers: [])
                }
                if let vaultId = inSpace {
                    SpaceMenuButton(vaultId: vaultId)
                }
            }
        }
    }

    private var nav: some View {
        DateNav(label: DateKey.formatMonth(month), earlier: "Previous month", later: "Next month",
            onEarlier: { month = DateKey.addMonths(month, -1); picked = nil }, onLater: { month = DateKey.addMonths(month, 1); picked = nil },
            onToday: { month = DateKey.monthKey(model.today); picked = model.today })
    }
}

/// One week of the month: its days, and its todos' bars laid across them in rows.
struct MonthWeek: View {
    @Environment(AppModel.self) private var model
    @Environment(WindowState.self) private var window
    let week: [String]
    let month: String
    let all: [Span]
    let picked: String
    let diaryDays: Set<String>
    let narrow: Bool
    let pick: (String) -> Void
    @State private var over: String?

    static let head: CGFloat = 28
    static let lane: CGFloat = 22

    var body: some View {
        let rows = Span.lanes(week, all)
        let shown = Array(rows.prefix(CalendarPage.shownLanes))
        GeometryReader { geo in
            let col = (geo.size.width - 18) / 7
            ZStack(alignment: .topLeading) {
                HStack(spacing: 3) {
                    ForEach(week, id: \.self) { d in
                        let items = rows.compactMap { lane in lane.first { $0.from <= d && d <= $0.to } }
                        let more = items.count - shown.filter { lane in lane.contains { $0.from <= d && d <= $0.to } }.count
                        dayCell(d, count: items.count, more: narrow ? 0 : more)
                    }
                }
                if !narrow {
                    ForEach(Array(shown.enumerated()), id: \.offset) { n, lane in
                        ForEach(lane) { span in
                            if let place = span.place(in: week) {
                                bar(span, at: place.at, length: place.length, col: col)
                                    .offset(x: CGFloat(place.at) * (col + 3) + (span.from >= week[0] ? 4 : 0), y: Self.head + CGFloat(n) * Self.lane)
                            }
                        }
                    }
                }
            }
        }
        .frame(height: narrow ? 52 : max(96, Self.head + CGFloat(shown.count) * Self.lane + (rows.count > shown.count ? 18 : 0) + 8))
    }

    private func dayCell(_ d: String, count: Int, more: Int) -> some View {
        let today = d == model.today
        let inMonth = DateKey.monthKey(d) == month
        let dayBadge = Text(String(Int(d.suffix(2)) ?? 0))
            .font(.system(size: 13, weight: today ? .semibold : .regular))
            .monospacedDigit()
            .frame(minWidth: 24, minHeight: 24)
            .background(Circle().fill(today ? Theme.accent : .clear))
            .foregroundStyle(today ? Theme.onAccent : inMonth ? Theme.text : Theme.muted)
        return VStack(alignment: narrow ? .center : .leading, spacing: 0) {
            if narrow {
                // Overlay the diary dot so it never pushes the centered day number or Today circle off-center.
                dayBadge
                    .overlay(alignment: .trailing) {
                        if diaryDays.contains(d) {
                            Circle()
                                .fill(Theme.accent)
                                .frame(width: 5, height: 5)
                                // 5pt dot + 2pt gap clears the 24pt day circle's trailing edge without shifting center alignment.
                                .offset(x: 7)
                                .help("Written in the diary")
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .center)
            } else {
                HStack(spacing: 4) {
                    dayBadge
                    if diaryDays.contains(d) {
                        Circle()
                            .fill(Theme.accent)
                            .frame(width: 5, height: 5)
                            .help("Written in the diary")
                    }
                }
                .padding(.horizontal, 6)
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            if narrow && count > 0 {
                Text("\(count)")
                    .font(.system(size: 10, weight: .semibold))
                    .monospacedDigit()
                    .padding(.horizontal, 5)
                    .padding(.vertical, 1)
                    .background(Theme.accentSoft, in: Capsule())
                    .foregroundStyle(Theme.accent)
                    .padding(.top, 2)
            }
            Spacer(minLength: 0)
            if more > 0 { Text("+\(more) more").font(.system(size: 11)).foregroundStyle(Theme.muted).padding(.horizontal, 6).padding(.bottom, 4) }
        }
        .padding(.top, 4)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background {
            ZStack {
                RoundedRectangle(cornerRadius: 9)
                    .fill(over == d ? Theme.accentSoft : inMonth ? Theme.surface : Theme.surface.opacity(0.45))
                if today && over != d {
                    // Subtle Today tint wash over the cell surface so today stands out alongside the day circle.
                    RoundedRectangle(cornerRadius: 9)
                        .fill(Theme.accent.opacity(0.08))
                }
            }
        }
        .overlay {
            if d == picked {
                // Stronger picked border on phones; softer on wide grids so multi-day bars aren't visually sliced.
                RoundedRectangle(cornerRadius: 9)
                    .strokeBorder(Theme.accent.opacity(narrow ? 0.8 : 0.45), lineWidth: 1.5)
            }
        }
        .contentShape(Rectangle())
        .onTapGesture { pick(d) }
        .contextMenu {
            Button("Written this day") { window.page = .journal(StreamFilter(when: d)) }
            if let diary = model.diaryVault { Button("Diary for this day") { window.page = .journal(StreamFilter(when: d, vaultId: diary.id)) } }
        }
        .dropDestination(for: String.self) { items, _ in
            guard let parts = items.first?.split(separator: "|"), parts.count == 2 else { return false }
            model.shift(String(parts[0]), by: DateKey.daysBetween(String(parts[1]), d))
            return true
        } isTargeted: { over = $0 ? d : (over == d ? nil : over) }
    }

    private func bar(_ span: Span, at: Int, length: Int, col: CGFloat) -> some View {
        let starts = span.from >= week[0]
        let ends = span.to <= week[6]
        let width = CGFloat(length) * (col + 3) - 3 - (starts ? 4 : 0) - (ends ? 4 : 0)
        // Its time, on the day it's due, where its name is: a todo on one day of this week.
        let time = span.card.dueTime.flatMap { max(span.from, week[0]) == span.to ? $0 : nil }
        return HStack(spacing: 4) {
            if let time { Text(time).foregroundStyle(Theme.muted).monospacedDigit() }
            Text(span.card.displayTitle).foregroundStyle(span.card.isDone ? Theme.muted : Theme.text)
        }
        .font(.system(size: 12))
        .lineLimit(1)
        .padding(.horizontal, 6)
        .frame(width: max(8, width), height: 20, alignment: .leading)
        .background {
            SpanBarFill(
                span: span,
                shape: UnevenRoundedRectangle(topLeadingRadius: starts ? 6 : 0, bottomLeadingRadius: starts ? 6 : 0, bottomTrailingRadius: ends ? 6 : 0, topTrailingRadius: ends ? 6 : 0)
            )
        }
        .opacity(span.card.isDone ? 0.7 : 1)
        .contentShape(Rectangle())
        .onTapGesture { window.openEntry = span.card.id }
        .spokenButton(span.spoken)
        .draggable("\(span.card.id)|\(max(span.from, week[0]))")
        .help(span.card.displayTitle + (span.from != span.to ? " (\(DateKey.formatDay(span.from)) – \(DateKey.formatDay(span.to)))" : ""))
    }
}

/// The picked day under the month: its todos, ticked or opened from here, and a box to add one due that day.
struct DayAgenda: View {
    @Environment(AppModel.self) private var model
    @Environment(WindowState.self) private var window
    let day: String
    let all: [Span]
    @State private var text = ""

    var body: some View {
        let items = all.filter { $0.from <= day && day <= $0.to }
        VStack(alignment: .leading, spacing: 0) {
            HStack(alignment: .firstTextBaseline, spacing: 12) {
                Text(DateKey.relativeDay(day, today: model.today)).font(.system(size: 18, weight: .semibold, design: .serif))
                Spacer()
                Button("Written this day") { window.page = .journal(StreamFilter(when: day)) }.buttonStyle(.plain).font(.footnote.weight(.medium)).foregroundStyle(Theme.accent)
            }
            .padding(.bottom, 6)
            if items.isEmpty { Text("Nothing due or under way.").foregroundStyle(Theme.muted).padding(.vertical, 4) }
            ForEach(items) { span in
                HStack(spacing: 8) {
                    TodoCheck(card: span.card)
                    Button { window.openEntry = span.card.id } label: {
                        Text(span.card.displayTitle).foregroundStyle(span.card.isDone ? Theme.muted : Theme.text).frame(maxWidth: .infinity, alignment: .leading)
                    }
                    .buttonStyle(.plain)
                    Text(span.from != span.to ? "\(DateKey.relativeDay(span.from, today: model.today)) – \(DateKey.relativeDay(span.to, today: model.today))" : span.card.dueTime.map { TimeKey.format($0) } ?? "")
                        .font(.footnote).foregroundStyle(Theme.muted).multilineTextAlignment(.trailing)
                }
                .padding(.vertical, 6)
                .overlay(alignment: .bottom) { Rectangle().fill(Theme.line).frame(height: 1) }
            }
            if !model.viewOnly {
                HStack(spacing: 8) {
                    Image(systemName: "plus").foregroundStyle(Theme.muted)
                    TextField("Add a todo due \(DateKey.relativeDayInSentence(day, today: model.today))", text: $text)
                        .textFieldStyle(.plain)
                        .padding(.horizontal, 10).padding(.vertical, 8)
                        .background(RoundedRectangle(cornerRadius: 8).fill(Theme.surface))
                        .overlay(RoundedRectangle(cornerRadius: 8).stroke(Theme.line))
                        .onSubmit(add)
                }
                .padding(.top, 8)
            }
        }
    }

    private func add() {
        let typed = text
        guard !typed.trimmingCharacters(in: .whitespaces).isEmpty else { return }
        let entries = EntryParser.parseEntries(typed, today: model.today, allTodos: true)
        Task {
            switch await model.save(entries, SaveOptions(due: day)) {
            case .saved: if text == typed { text = "" }
            case .unlock: model.say("Unlock the space first.")
            case .nothing: break
            }
        }
    }
}

/// The calendar's and timeline's filter row: Status, Tag, Space (when across spaces), Folder, Clear all, and Layout menu when in a space.
struct FilterChipsForDated: View {
    @Binding var filter: StreamFilter
    let layout: SpaceLayout

    var body: some View {
        FilterRow(filter: $filter, pickDates: .constant(false), mode: .dated, space: filter.vaultId == nil || filter.across) {
            LayoutMenu(current: layout, filter: filter)
                .padding(.trailing, 8)
        }
    }
}

/// Todos as bars on a run of weeks, as the web app's Timeline: one row each, its name in a column on the left, from
/// its start date to its due date, or a short bar on the day it has. A bar is dragged to move both dates, or by an
/// end to change one. The arrows move two weeks at a time.
struct TimelinePage: View {
    @Environment(AppModel.self) private var model
    @Environment(WindowState.self) private var window
    #if os(iOS)
    @Environment(\.horizontalSizeClass) private var sizeClass
    #endif
    @State private var from: String?
    @State private var filter: StreamFilter
    @State private var query = ""
    @State private var searching = false
    @State private var showDone = false
    @State private var jumpToToday = 0
    static let day: CGFloat = 34
    static let headHeight: CGFloat = 56
    static let length = 56
    static let step = 14

    init(initialFilter: StreamFilter = StreamFilter(type: .todo, across: true)) {
        _filter = State(initialValue: initialFilter.with { $0.type = .todo })
    }

    private var narrow: Bool {
        #if os(iOS)
        sizeClass == .compact
        #else
        false
        #endif
    }

    private var names: CGFloat { narrow ? 160 : 220 }
    private var inSpace: String? { !filter.across ? filter.vaultId : nil }

    /// "Nov 3 – Nov 9, 2026". `compact`, for a phone's width, follows Web's `formatRange(…, { compact })`: no years
    /// across New Year (the months place it), none within this year, and one trailing year for a range wholly in another.
    private static func rangeLabel(from a: String, to b: String, compact: Bool = false) -> String {
        guard let d0 = DateKey.date(a), let d1 = DateKey.date(b) else { return "\(a) – \(b)" }
        let short = Date.FormatStyle.dateTime.month(.abbreviated).day()
        let withYear = short.year()
        let sameYear = Calendar.current.isDate(d0, equalTo: d1, toGranularity: .year)
        if compact && (!sameYear || Calendar.current.isDate(d0, equalTo: .now, toGranularity: .year)) {
            return "\(d0.formatted(short)) – \(d1.formatted(short))"
        }
        return "\(d0.formatted(sameYear ? short : withYear)) – \(d1.formatted(withYear))"
    }

    @MainActor
    static func weekOf(_ day: String) -> String {
        guard let date = DateKey.date(day) else { return day }
        let offset = (Calendar.current.component(.weekday, from: date) - DisplayPrefs.shared.firstWeekday + 7) % 7
        return DateKey.adding(-offset, to: day)
    }

    var body: some View {
        let start = from ?? DateKey.adding(-7, to: Self.weekOf(model.today))
        let days = (0..<Self.length).map { DateKey.adding($0, to: start) }
        let q = query.trimmingCharacters(in: .whitespaces)
        let hits = q.isEmpty ? nil : Set(model.searchHits(q).map(\.card.id))
        let todos = model.datedTodos(filter, in: window).filter { hits == nil || hits!.contains($0.id) }
        let placed = Span.of(todos).compactMap { s in s.place(in: days).map { (span: s, at: $0.at, length: $0.length) } }
        let doneCount = placed.count { $0.span.card.isDone }
        let includeDone = showDone || filter.status == .done
        let rows = includeDone ? placed : placed.filter { !$0.span.card.isDone }
        let label = Self.rangeLabel(from: days[0], to: days[days.count - 1], compact: narrow)
        let title = inSpace.flatMap { model.vault($0)?.name } ?? "Timeline"
        let anchorDay = days.firstIndex(of: model.today).map { days[max(0, $0 - (narrow ? 2 : 5))] } ?? days[0]
        VStack(spacing: 0) {
            FilterChipsForDated(filter: $filter, layout: .timeline)
            DateNav(label: label, earlier: "Two weeks earlier", later: "Two weeks later", onEarlier: { from = DateKey.adding(-Self.step, to: start) }, onLater: { from = DateKey.adding(Self.step, to: start) }, onToday: { from = nil; jumpToToday += 1 })
            if filter.status != .done && doneCount > 0 {
                HStack {
                    Spacer()
                    Button(showDone ? "Hide done (\(doneCount))" : "Show done (\(doneCount))") { showDone.toggle() }
                        .font(.caption.weight(.medium))
                        .buttonStyle(.borderless)
                        .foregroundStyle(Theme.accent)
                }
                .padding(.horizontal, 16)
                .padding(.bottom, 4)
            }
            if rows.isEmpty {
                if !includeDone && doneCount > 0 {
                    ContentUnavailableView(
                        "All \(doneCount) dated \(doneCount == 1 ? "todo" : "todos") done",
                        systemImage: "checkmark.circle",
                        description: Text("Toggle Show done above to view completed todos in these weeks.")
                    )
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                } else {
                    ContentUnavailableView("No todos with dates in these weeks", systemImage: "align.horizontal.left", description: Text("Give a todo a due date, and a start date for one that takes days."))
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                }
            } else {
                ScrollView(.vertical) {
                    HStack(alignment: .top, spacing: 0) {
                        VStack(alignment: .leading, spacing: 0) {
                            Color.clear.frame(width: names, height: Self.headHeight)
                            ForEach(rows, id: \.span.id) { row in
                                Button { window.openEntry = row.span.card.id } label: {
                                    HStack(spacing: narrow ? 5 : 7) {
                                        TimelineStatusIcon(done: row.span.card.isDone, waiting: row.span.card.waiting)
                                        Text(row.span.card.displayTitle)
                                            .font(.system(size: narrow ? 12 : 14))
                                            .lineLimit(narrow ? 2 : 1)
                                            .multilineTextAlignment(.leading)
                                            .strikethrough(row.span.card.isDone)
                                            .foregroundStyle(row.span.card.isDone ? Theme.muted : Theme.text)
                                    }
                                    .padding(.horizontal, narrow ? 8 : 10)
                                    .frame(width: names, height: 34, alignment: .leading)
                                    .contentShape(Rectangle())
                                }
                                .buttonStyle(.plain)
                            }
                        }
                        .frame(width: names, alignment: .leading)
                        .background(Theme.surface)
                        .overlay(alignment: .trailing) { Rectangle().fill(Theme.line).frame(width: 1) }
                        .zIndex(1)
                        ScrollViewReader { proxy in
                            ScrollView(.horizontal) {
                                VStack(alignment: .leading, spacing: 0) {
                                    TimelineHead(days: days, anchorDay: from == nil ? anchorDay : nil)
                                    ZStack(alignment: .topLeading) {
                                        HStack(spacing: 0) {
                                            ForEach(days, id: \.self) { d in
                                                Rectangle().fill(TimelineHead.weekend(d) ? Theme.sunken.opacity(0.6) : .clear)
                                                    .frame(width: Self.day)
                                                    .id(d)
                                            }
                                        }
                                        if let at = days.firstIndex(of: model.today) {
                                            Rectangle().fill(Theme.accent.opacity(0.5)).frame(width: 2).offset(x: (CGFloat(at) + 0.5) * Self.day - 1)
                                        }
                                        VStack(alignment: .leading, spacing: 0) {
                                            ForEach(rows, id: \.span.id) { row in
                                                TimelineBar(span: row.span, at: row.at, length: row.length, days: days, showLabel: !narrow).frame(height: 34, alignment: .topLeading)
                                            }
                                        }
                                    }
                                    .frame(height: CGFloat(rows.count) * 34 + 8)
                                }
                                .frame(width: CGFloat(Self.length) * Self.day)
                                .padding(.trailing, 8)
                            }
                            .clipped()
                            // Default window (`from == nil`) opens near today; paged windows start at `days[0]`. `jumpToToday` re-scrolls when `from` is already nil.
                            .onChange(of: start, initial: true) { proxy.scrollTo(from == nil ? anchorDay : days[0], anchor: .leading) }
                            .onChange(of: jumpToToday) { proxy.scrollTo(anchorDay, anchor: .leading) }
                        }
                    }
                    .background(RoundedRectangle(cornerRadius: 12).fill(Theme.surface))
                    .overlay(RoundedRectangle(cornerRadius: 12).stroke(Theme.line))
                    .clipShape(RoundedRectangle(cornerRadius: 12))
                    .padding(16)
                }
            }
        }
        .pageBackground()
        .macSerifTitle(title, inlineOnIOS: true)
        .pageSearchBar(isPresented: $searching, query: $query, placeholder: "Search \(title)")
        .toolbar {
            ToolbarItemGroup(placement: .primaryAction) {
                if !searching {
                    Button { searching = true } label: { Label("Search", systemImage: "magnifyingglass") }
                        .keyboardShortcut("/", modifiers: [])
                }
                if let vaultId = inSpace {
                    SpaceMenuButton(vaultId: vaultId)
                }
            }
        }
    }
}

/// The timeline's days: the month's name on its first and on the first shown, a weekday's letter, the date; weekends
/// shaded and today in the accent.
struct TimelineHead: View {
    @Environment(AppModel.self) private var model
    let days: [String]
    /// Leading visible day when scrolled to today on open so the starting month label stays in view.
    var anchorDay: String? = nil

    static func weekend(_ d: String) -> Bool {
        guard let date = DateKey.date(d) else { return false }
        return Calendar.current.isDateInWeekend(date)
    }

    var body: some View {
        HStack(spacing: 0) {
            ForEach(Array(days.enumerated()), id: \.element) { i, d in
                let date = DateKey.date(d) ?? Date()
                let today = d == model.today
                let showMonth: Bool = {
                    if i == 0 || d.hasSuffix("-01") { return true }
                    if let anchorDay, d == anchorDay {
                        let prevIsFirst = i > 0 && days[i - 1].hasSuffix("-01")
                        let nextIsFirst = i + 1 < days.count && days[i + 1].hasSuffix("-01")
                        return !prevIsFirst && !nextIsFirst
                    }
                    return false
                }()
                VStack(spacing: 1) {
                    Text(date.formatted(.dateTime.weekday(.narrow)))
                        .font(.system(size: 10))
                        .foregroundStyle(today ? Theme.accent : Theme.muted)
                    Text(String(Int(d.suffix(2)) ?? 0))
                        .font(.system(size: 12, weight: today ? .semibold : .regular))
                        .monospacedDigit()
                        .foregroundStyle(today ? Theme.onAccent : Theme.muted)
                        .frame(minWidth: 22, minHeight: 18)
                        .background(Capsule().fill(today ? Theme.accent : .clear))
                }
                .padding(.top, 18).padding(.bottom, 4)
                .frame(width: TimelinePage.day, height: TimelinePage.headHeight, alignment: .bottom)
                .background(Self.weekend(d) ? Theme.sunken.opacity(0.6) : .clear)
                .overlay(alignment: .topLeading) {
                    if showMonth {
                        Text(date.formatted(.dateTime.month(.abbreviated))).font(.system(size: 12, weight: .semibold)).foregroundStyle(Theme.text)
                            .fixedSize().padding(.leading, 4).padding(.top, 2)
                    }
                }
            }
        }
        .frame(height: TimelinePage.headHeight)
        .overlay(alignment: .bottom) { Rectangle().fill(Theme.line).frame(height: 1) }
    }
}

struct TimelineBar: View {
    @Environment(AppModel.self) private var model
    @Environment(WindowState.self) private var window
    let span: Span
    let at: Int
    let length: Int
    let days: [String]
    var showLabel: Bool = true
    @State private var drag: CGFloat = 0
    @State private var stretchEnd: CGFloat = 0
    @State private var stretchStart: CGFloat = 0

    var body: some View {
        let w = TimelinePage.day
        let movable = model.canEdit(span.card)
        let cutStart = span.from < days[0]
        let cutEnd = span.to > days[days.count - 1]
        let shownLength = CGFloat(length) * w
        let width = max(8, shownLength - 4 - stretchStart + stretchEnd)
        HStack(spacing: 0) {
            if movable { handle { stretchStart = $0 } end: { model.stretch(span.card.id, end: false, by: Self.days($0)); stretchStart = 0 } }
            Text(showLabel && width > 2 * w ? span.card.displayTitle : "").font(.system(size: 12)).lineLimit(1).padding(.horizontal, 8).frame(maxWidth: .infinity, alignment: .leading)
            if movable { handle { stretchEnd = $0 } end: { model.stretch(span.card.id, end: true, by: Self.days($0)); stretchEnd = 0 } }
        }
        .frame(width: width, height: 22)
        .background {
            SpanBarFill(
                span: span,
                shape: UnevenRoundedRectangle(topLeadingRadius: cutStart ? 0 : 7, bottomLeadingRadius: cutStart ? 0 : 7, bottomTrailingRadius: cutEnd ? 0 : 7, topTrailingRadius: cutEnd ? 0 : 7)
            )
        }
        .opacity(span.card.isDone ? 0.55 : 1)
        .offset(x: CGFloat(at) * w + 2 + drag + stretchStart, y: 6)
        .gesture(movable ? DragGesture(minimumDistance: 4).onChanged { drag = $0.translation.width }.onEnded { v in
            model.shift(span.card.id, by: Self.days(v.translation.width))
            drag = 0
        } : nil)
        .onTapGesture { window.openEntry = span.card.id }
        .spokenButton(span.spoken)
        .help(span.from == span.to ? DateKey.formatDay(span.to) : "\(DateKey.formatDay(span.from)) – \(DateKey.formatDay(span.to))")
    }

    static func days(_ x: CGFloat) -> Int { Int((x / TimelinePage.day).rounded()) }

    private func handle(change: @escaping (CGFloat) -> Void, end: @escaping (CGFloat) -> Void) -> some View {
        Rectangle().fill(Color.clear).frame(width: 7).contentShape(Rectangle())
            .gesture(DragGesture(minimumDistance: 2).onChanged { change($0.translation.width) }.onEnded { end($0.translation.width) })
            #if os(macOS)
            .onHover { inside in if inside { NSCursor.resizeLeftRight.push() } else { NSCursor.pop() } }
            #endif
    }
}

private struct TimelineStatusIcon: View {
    let done: Bool
    let waiting: Bool

    var body: some View {
        Group {
            if done {
                RoundedRectangle(cornerRadius: 3)
                    .fill(Theme.accent)
            } else if waiting {
                RoundedRectangle(cornerRadius: 3)
                    .strokeBorder(Theme.muted, style: StrokeStyle(lineWidth: 1.5, dash: [3, 2]))
            } else {
                RoundedRectangle(cornerRadius: 3)
                    .strokeBorder(Theme.muted, lineWidth: 1.5)
            }
        }
        .frame(width: 12, height: 12)
    }
}

private struct SpanBarFill<S: Shape>: View {
    @Environment(\.colorScheme) private var colorScheme
    let span: Span
    let shape: S

    var body: some View {
        if span.card.waiting && !span.card.isDone {
            let isDark = colorScheme == .dark
            ZStack {
                shape.fill(isDark ? Color.white.opacity(0.08) : Theme.sunken.opacity(0.45))
                Canvas { ctx, size in
                    var path = Path()
                    for x in stride(from: -size.height, to: size.width + size.height, by: 10) {
                        path.move(to: CGPoint(x: x, y: size.height))
                        path.addLine(to: CGPoint(x: x + size.height, y: 0))
                    }
                    ctx.stroke(path, with: .color(isDark ? Color.white.opacity(0.18) : Theme.line.opacity(0.8)), lineWidth: 3)
                }
                .clipShape(shape)
                shape.stroke(isDark ? Color.white.opacity(0.24) : Theme.line, lineWidth: 1)
            }
        } else {
            shape.fill(span.fill)
        }
    }
}
