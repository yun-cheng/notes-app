import NotesKit
import SwiftUI

/// Which page hosts a `FilterRow`, controlling which chips appear and how the Tag chip scopes its tags.
enum FilterRowMode {
    case journal, archive, trash, history, dated, map, photos, links, files

    var isDated: Bool { self == .dated }
    var isLibrary: Bool { self == .map || self == .photos || self == .links || self == .files }
    var offerTemplates: Bool { self != .archive && self != .trash && !isDated && !isLibrary }
}

/// One choice inside a filter chip's menu or sheet (`PickMenuChip`).
struct FilterPickItem: Identifiable {
    let id: String
    let label: String
    let icon: String?
    let tint: Color?
    let headingId: String?
    let headingTitle: String?
    let topRank: Int?
    /// Said at its right: how many there are.
    let hint: String?
    let checked: Bool
    let onPick: () -> Void

    init(
        id: String, label: String, icon: String? = nil, tint: Color? = nil,
        headingId: String? = nil, headingTitle: String? = nil, topRank: Int? = nil, hint: String? = nil,
        checked: Bool, onPick: @escaping () -> Void
    ) {
        self.id = id
        self.label = label
        self.icon = icon
        self.tint = tint
        self.headingId = headingId
        self.headingTitle = headingTitle
        self.topRank = topRank
        self.hint = hint
        self.checked = checked
        self.onPick = onPick
    }
}

/// The row under the title bar that narrows a page, matching the web app's `FilterBar`:
/// word-labeled chips (`Type`, `Status` when Todos is picked, `Contains`, `Date`, `Tag`, `Space` on cross-space views)
/// with `Any…` first and a checkmark, `In <folder> ×` when folder-scoped, and `Clear all` once any filter is on.
struct FilterRow<Lead: View, End: View>: View {
    @Environment(AppModel.self) private var model
    @Environment(WindowState.self) private var window
    @Binding var filter: StreamFilter
    @Binding var pickDates: Bool
    var mode: FilterRowMode = .journal
    /// Whether the Space chip is shown (cross-space views). A space's own pages omit it and keep `vaultId` on Clear all.
    var space = true
    /// Whether `lead` currently has a filter active (so `Clear all` shows and runs `onClear`).
    var leadOn = false
    var onClear: (() -> Void)? = nil
    /// On the Map, the entries in view of it under a filter: only their tags are offered.
    var inView: ((StreamFilter) -> Set<String>)? = nil
    @ViewBuilder var lead: () -> Lead
    @ViewBuilder var end: () -> End

    @State private var localPickDates = false

    private var inSpace: Bool { !space && filter.vaultId != nil }

    private var hasActiveFilter: Bool {
        if leadOn { return true }
        if !mode.isDated && !mode.isLibrary && (filter.effectiveType != nil || filter.template || filter.reminder) { return true }
        if filter.status != nil { return true }
        if !mode.isDated && !mode.isLibrary && filter.has != nil { return true }
        if mode == .history && filter.archived { return true }
        if !mode.isDated && filter.when != nil { return true }
        if filter.tagId != nil { return true }
        if space && filter.vaultId != nil { return true }
        return false
    }

    private var offerSchedule: Bool { mode == .journal }
    private var vaultScheduleCounts: VaultScheduleCounts {
        inSpace && offerSchedule ? model.entryReminders.countsForVault(filter.vaultId, model: model) : VaultScheduleCounts()
    }

    /// How wide the fade at the chips' trailing edge is, hinting there are more to scroll to. (Computed: a generic
    /// type can't hold a stored static.)
    private static var edgeFade: CGFloat { 24 }

    var body: some View {
        HStack(spacing: 4) {
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 6) {
                    lead()
                    if !mode.isDated && !mode.isLibrary {
                        typeChip
                    }
                    if !mode.isLibrary && (mode.isDated || (filter.effectiveType == .todo && !filter.template && !filter.reminder)) {
                        statusChip
                    }
                    if !mode.isDated && !mode.isLibrary {
                        containsChip
                    }
                    if offerSchedule && vaultScheduleCounts.total > 0 {
                        scheduleToggleChip
                    }
                    if mode == .history {
                        archivedToggleChip
                    }
                    if !mode.isDated {
                        dateChip
                    }
                    tagChip
                    if space {
                        spaceChip
                    }
                    FolderChip(filter: filter)
                    if hasActiveFilter {
                        Button("Clear all") {
                            filter = StreamFilter(
                                sort: filter.sort,
                                vaultId: inSpace ? filter.vaultId : nil,
                                archived: mode == .archive,
                                board: filter.board,
                                across: filter.across
                            )
                            onClear?()
                        }
                        .buttonStyle(.plain)
                        .font(.subheadline.weight(.medium))
                        .foregroundStyle(Theme.accent)
                        .padding(.horizontal, 6)
                    }
                }
                .padding(.leading, 16)
                // Just past the fade below, so the last chip scrolled to the end shows whole, not faded.
                .padding(.trailing, Self.edgeFade + 4)
                .padding(.vertical, 8)
            }
            .overlay(alignment: .trailing) {
                LinearGradient(colors: [.clear, Theme.bg.opacity(0.75), Theme.bg], startPoint: .leading, endPoint: .trailing)
                    .frame(width: Self.edgeFade)
                    .allowsHitTesting(false)
            }
            end()
                #if os(iOS)
                // On what it sets apart, so there's no line where that's empty (a page across spaces has no layouts).
                .padding(.leading, 5)
                .overlay(alignment: .leading) { Theme.line.opacity(0.6).frame(width: 1, height: 18) }
                #endif
        }
        .background(Theme.bg)
        .overlay(alignment: .bottom) { Theme.line.frame(height: 1) }
        .sheet(isPresented: $localPickDates) { DatesDialog(filter: $filter) }
    }

    // MARK: - Chips

    private var typeChip: some View {
        let type = filter.effectiveType
        let label = filter.reminder ? "Reminders" : (filter.template ? "Templates" : (type.flatMap { StreamLabels.type[$0] } ?? "Type"))
        let isSet = filter.reminder || filter.template || type != nil
        var items: [FilterPickItem] = [
            FilterPickItem(id: "any", label: "Any type", checked: !isSet) {
                filter.type = nil; filter.status = nil; filter.template = false; filter.reminder = false
            },
            FilterPickItem(id: "note", label: "Notes", icon: "doc.text", checked: type == .note && !filter.template && !filter.reminder) {
                filter.type = .note; filter.status = nil; filter.template = false; filter.reminder = false
            },
            FilterPickItem(id: "todo", label: "Todos", icon: "checkmark.circle", checked: type == .todo && !filter.template && !filter.reminder) {
                filter.type = .todo; filter.template = false; filter.reminder = false
            },
            FilterPickItem(id: "stack", label: "Stacks", icon: "square.stack", checked: type == .stack && !filter.template && !filter.reminder) {
                filter.type = .stack; filter.status = nil; filter.template = false; filter.reminder = false
            },
        ]
        if mode.offerTemplates && model.isFeatureEnabled(FeatureFlags.templates) {
            items.append(FilterPickItem(id: "template", label: "Templates", icon: "doc.on.doc", checked: filter.template) {
                filter.type = nil; filter.status = nil; filter.template = true; filter.reminder = false
            })
        }
        if offerSchedule {
            let counts = vaultScheduleCounts
            let remLabel = counts.total > 0 ? "Reminders (\(counts.total))" : "Reminders"
            items.append(FilterPickItem(id: "reminder", label: remLabel, icon: "bell", checked: filter.reminder) {
                filter.type = nil; filter.status = nil; filter.template = false; filter.reminder = true; filter.board = nil
            })
        }
        return PickMenuChip(title: "Type", label: label, isSet: isSet, items: { items })
    }

    private var scheduleToggleChip: some View {
        let counts = vaultScheduleCounts
        return Button {
            if filter.reminder {
                filter.reminder = false
            } else {
                filter.type = nil
                filter.status = nil
                filter.template = false
                filter.reminder = true
                filter.board = nil
            }
        } label: {
            HStack(spacing: 4) {
                Image(systemName: counts.scheduled > 0 ? "clock" : "bell")
                    .font(.system(size: 11, weight: .semibold))
                Text("\(counts.total)")
                    .font(.subheadline.weight(.semibold))
                    .monospacedDigit()
            }
            .foregroundStyle(Theme.accent)
            .padding(.horizontal, 8)
            .frame(minHeight: 28)
            .background(Capsule().fill(Theme.accentSoft.opacity(filter.reminder ? 1 : 0.72)))
            .overlay(Capsule().strokeBorder(Theme.accent.opacity(filter.reminder ? 1 : 0.28), lineWidth: 1))
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Scheduled and reminders (\(counts.total))")
        .help("Scheduled & reminders (\(counts.total))")
    }

    private var statusChip: some View {
        let statuses = StreamLabels.statusOrder.filter { !mode.isDated || $0 != .undated }
        let label = filter.status.flatMap { StreamLabels.status[$0] } ?? "Status"
        let items: [FilterPickItem] = [
            FilterPickItem(id: "any", label: "Any status", checked: filter.status == nil) {
                filter.status = nil
                if !mode.isDated { filter.type = .todo }
            }
        ] + statuses.map { s in
            FilterPickItem(id: s.rawValue, label: StreamLabels.status[s] ?? s.rawValue, icon: statusIcon(s), checked: filter.status == s) {
                filter.type = .todo
                filter.status = s
            }
        }
        return PickMenuChip(title: "Status", label: label, isSet: filter.status != nil, items: { items })
    }

    private var containsChip: some View {
        let label = filter.has.flatMap { StreamLabels.contains[$0] } ?? "Contains"
        let items: [FilterPickItem] = [
            FilterPickItem(id: "any", label: "Anything", checked: filter.has == nil) { filter.has = nil }
        ] + StreamFilter.Contains.allCases.map { c in
            FilterPickItem(id: c.rawValue, label: StreamLabels.containsChoice[c] ?? c.rawValue, icon: c.icon, checked: filter.has == c) {
                filter.has = c
            }
        }
        return PickMenuChip(title: "Contains", label: label, isSet: filter.has != nil, items: { items })
    }

    private var archivedToggleChip: some View {
        Button { filter.archived.toggle() } label: {
            HStack(spacing: 4) {
                if filter.archived { Image(systemName: "checkmark").imageScale(.small) }
                Text("Archived")
            }
            .font(.subheadline.weight(filter.archived ? .medium : .regular))
            .padding(.horizontal, 10)
            .frame(minHeight: 28)
            .background(Capsule().fill(filter.archived ? Theme.accentSoft : Theme.sunken))
            .foregroundStyle(filter.archived ? Theme.text : Theme.muted)
        }
        .buttonStyle(.plain)
    }

    private var dateChip: some View {
        let isSet = filter.when != nil
        let label = filter.when.map { StreamLabels.when($0, today: model.today) } ?? "Date"
        return Button {
            if pickDates {
                pickDates = false
            }
            localPickDates = true
        } label: {
            HStack(spacing: 4) {
                Text(label).lineLimit(1)
                Image(systemName: "chevron.down").font(.system(size: 10, weight: .semibold))
            }
            .font(.subheadline.weight(isSet ? .medium : .regular))
            .padding(.horizontal, 10)
            .frame(minHeight: 28)
            .background(Capsule().fill(isSet ? Theme.accentSoft : Theme.sunken))
            .foregroundStyle(isSet ? Theme.text : Theme.muted)
        }
        .buttonStyle(.plain)
    }

    private var tagChip: some View {
        let picked = filter.tagId.flatMap { model.card($0) }
        let group = filter.tagId.flatMap { model.index.tagGroups.groupOf[$0] }
        let label: String = {
            guard let picked else { return "Tag" }
            if let group { return "\(group.title): \(picked.displayTitle)" }
            return picked.displayTitle
        }()
        let tint = picked?.color.map { Theme.tint($0) }
        return PickMenuChip(
            title: "Tag",
            label: label,
            isSet: filter.tagId != nil,
            tint: tint,
            searchNoun: "tags",
            emptyText: "No entries shown here have tags.",
            items: { buildTagItems() }
        )
    }

    private var spaceChip: some View {
        let picked = filter.vaultId.flatMap { model.vault($0) }
        let label = picked.map { $0.resolveLockedDisplay(locked: model.lockedVaults.contains($0.id)).name } ?? "Space"
        return PickMenuChip(
            title: "Space",
            label: label,
            isSet: filter.vaultId != nil,
            searchNoun: "spaces",
            emptyText: "No spaces.",
            items: { buildSpaceItems() }
        )
    }

    // MARK: - Tag & Space Item Builders

    private func buildTagItems() -> [FilterPickItem] {
        let byPhotoDay = mode == .photos
        var restFilter = window.scoped(filter, in: model)
        restFilter.tagId = nil
        if byPhotoDay || mode == .map { restFilter.when = nil }
        let range = byPhotoDay ? filter.when.map { Stream.whenRange($0, today: model.today) } : nil
        let rest = Stream.matcher(restFilter, today: model.today, sharedInto: model.sharedInto)
        let inView = inView?(window.scoped(filter, in: model).with { $0.tagId = nil })
        let source = mode == .trash ? model.index.trash : model.index.live
        var uses: [String: Int] = [:]
        if filter.reminder {
            let scoped = window.scoped(filter, in: model)
            let allowed = scoped.vaultId == nil ? scoped.vaultIds : nil
            var seenRem = Set<String>()
            let remMatcher = Stream.matcher(scoped.with { $0.tagId = nil; $0.reminder = false }, today: model.today, sharedInto: model.sharedInto)
            for r in model.entryReminders.reminders {
                if let vid = scoped.vaultId, r.vaultId != vid { continue }
                if scoped.vaultId == nil, let allowed, !allowed.contains(r.vaultId) { continue }
                if !seenRem.insert(r.cardId).inserted { continue }
                guard let c = model.index.byId[r.cardId], c.isEntry, !c.deleted, remMatcher(c, nil) else { continue }
                for t in c.tags { uses[t, default: 0] += 1 }
            }
            let schedMatcher = Stream.matcher(scoped.with { $0.tagId = nil; $0.when = nil; $0.reminder = false }, today: model.today, sharedInto: model.sharedInto)
            let schedRange = filter.when.map { EntryReminders.whenRangeForScheduled($0, today: model.today) }
            for s in model.entryReminders.scheduled {
                if let vid = scoped.vaultId, s.vaultId != vid { continue }
                if scoped.vaultId == nil, let allowed, !allowed.contains(s.vaultId) { continue }
                guard let decoded = EntryReminders.decodeScheduledCard(keyring: model.repo.keyring, item: s, locked: model.lockedVaults.contains(s.vaultId)),
                      schedMatcher(decoded, nil) else { continue }
                if let schedRange {
                    let d = DateKey.of(Date(ms: s.sendAt))
                    if d < schedRange.0 || d > schedRange.1 { continue }
                }
                for t in decoded.tags { uses[t, default: 0] += 1 }
            }
        } else {
            for c in source {
                guard c.isEntry, inView?.contains(c.id) ?? true, rest(c, nil) else { continue }
                if mode != .history && mode != .trash {
                    if c.archived != filter.archived || c.template != filter.template { continue }
                    if mode == .dated && (c.type != .todo || c.due == nil) { continue }
                    if mode == .photos {
                        let media = ([c.content] + c.morePages).flatMap(Doc.media)
                        if media.isEmpty { continue }
                        if let range {
                            let anyInRange = media.contains { m in
                                let (d, _) = PhotoInfo.shotAt(facts: Doc.mediaFacts(in: c, id: m.id), card: c)
                                return d >= range.0 && d <= range.1
                            }
                            if !anyInRange { continue }
                        }
                    }
                    if mode == .links && Doc.linkUrls(c.content).isEmpty { continue }
                    if mode == .files && Doc.fileIds(c.content).isEmpty { continue }
                }
                for t in c.tags { uses[t, default: 0] += 1 }
            }
        }
        let keep: (Card) -> Bool = { t in uses[t.id] != nil || filter.tagId == t.id }
        let sectionShowLimit = 5
        func section(_ id: String, _ title: String, _ tags: [Card], ordered: Bool = false) -> [FilterPickItem] {
            let ranked = ordered ? tags : tags.sorted {
                let ca = uses[$0.id] ?? 0, cb = uses[$1.id] ?? 0
                if ca != cb { return ca > cb }
                return $0.displayTitle.localizedCaseInsensitiveCompare($1.displayTitle) == .orderedAscending
            }
            var top: [String: Int] = [:]
            for (i, t) in ranked.prefix(sectionShowLimit).enumerated() { top[t.id] = i }
            if let cur = filter.tagId, top[cur] == nil, ranked.contains(where: { $0.id == cur }) { top[cur] = sectionShowLimit }
            return ranked.map { t in
                FilterPickItem(
                    id: t.id,
                    label: t.displayTitle,
                    icon: "tag",
                    tint: t.color.map { Theme.tint($0) },
                    headingId: id,
                    headingTitle: title,
                    topRank: top[t.id],
                    checked: filter.tagId == t.id
                ) { filter.tagId = t.id }
            }
        }
        let tg = model.index.tagGroups
        var out: [FilterPickItem] = [
            FilterPickItem(id: "any", label: "Any tag", checked: filter.tagId == nil) { filter.tagId = nil }
        ]
        let pinned = model.index.pinnedTags.filter { tg.groupOf[$0.id] == nil && keep($0) }
        out.append(contentsOf: section("pinned", "Pinned", pinned))
        for g in tg.groups {
            out.append(contentsOf: section("group:\(g.id)", g.title, g.members.filter(keep), ordered: g.ordered))
        }
        let plain = model.index.tags.filter { !$0.pinned && tg.groupOf[$0.id] == nil && keep($0) }
        out.append(contentsOf: section("tags", "Tags", plain))
        return out
    }

    private func buildSpaceItems() -> [FilterPickItem] {
        let scope = window.folderScope(in: model)
        let locked = model.lockedVaults
        let vaults = model.vaults.filter { v in
            !(v.hidden && locked.contains(v.id)) && (scope == nil || scope!.ids.contains(v.id) || v.id == filter.vaultId)
        }
        var out: [FilterPickItem] = [
            FilterPickItem(id: "any", label: "Any space", checked: filter.vaultId == nil) { filter.vaultId = nil }
        ]
        for v in vaults {
            let isLocked = locked.contains(v.id)
            let display = v.resolveLockedDisplay(locked: isLocked)
            let icon = (isLocked && display.showLockIcon) ? "lock" : (v.members ?? 1) > 1 ? "bubble.left.and.bubble.right" : v.isQuickNotes(of: model.accountId) ? "note.text" : "tray"
            out.append(FilterPickItem(id: v.id, label: display.name, icon: icon, checked: filter.vaultId == v.id) {
                filter.vaultId = v.id
            })
        }
        return out
    }

    private func statusIcon(_ s: StreamFilter.TodoStatus) -> String {
        switch s {
        case .open: "circle"
        case .today: "sun.max"
        case .upcoming: "calendar"
        case .undated: "calendar.badge.minus"
        case .waiting: "hourglass"
        case .done: "checkmark.circle"
        }
    }
}

extension StreamFilter.Contains {
    /// Its icon, in the filter row's Contains menu and the command palette.
    var icon: String {
        switch self {
        case .link: "link"
        case .photo: "photo"
        case .video: "video"
        case .audio: "mic"
        case .file: "paperclip"
        case .checklist: "checklist"
        case .code: "chevron.left.forwardslash.chevron.right"
        case .entry: "doc.text"
        case .location: "mappin.and.ellipse"
        case .hidden: "eye.slash"
        }
    }
}

extension FilterRow where Lead == EmptyView, End == EmptyView {
    init(filter: Binding<StreamFilter>, pickDates: Binding<Bool>, mode: FilterRowMode = .journal, space: Bool = true) {
        self._filter = filter
        self._pickDates = pickDates
        self.mode = mode
        self.space = space
        self.lead = { EmptyView() }
        self.end = { EmptyView() }
    }
}

extension FilterRow where End == EmptyView {
    init(
        filter: Binding<StreamFilter>, pickDates: Binding<Bool>, mode: FilterRowMode = .journal, space: Bool = true,
        leadOn: Bool = false, onClear: (() -> Void)? = nil, @ViewBuilder lead: @escaping () -> Lead
    ) {
        self._filter = filter
        self._pickDates = pickDates
        self.mode = mode
        self.space = space
        self.leadOn = leadOn
        self.onClear = onClear
        self.lead = lead
        self.end = { EmptyView() }
    }
}

extension FilterRow where Lead == EmptyView {
    init(
        filter: Binding<StreamFilter>, pickDates: Binding<Bool>, mode: FilterRowMode = .journal, space: Bool = true,
        @ViewBuilder end: @escaping () -> End
    ) {
        self._filter = filter
        self._pickDates = pickDates
        self.mode = mode
        self.space = space
        self.lead = { EmptyView() }
        self.end = end
    }
}

/// A word-labeled filter chip (`label ▾`) with no `×`: pressing opens a popover on Mac or a bottom sheet on iPhone,
/// with `Any…` first, optional search when ≥ 8 choices, and collapsible tag sections with drill-down.
struct PickMenuChip: View {
    let title: String
    let label: String
    let isSet: Bool
    var tint: Color? = nil
    var searchNoun: String? = nil
    var emptyText: String? = nil
    let items: () -> [FilterPickItem]

    @State private var open = false

    var body: some View {
        Button { open = true } label: {
            HStack(spacing: 4) {
                Text(label).lineLimit(1)
                Image(systemName: "chevron.down").font(.system(size: 10, weight: .semibold))
            }
            .font(.subheadline.weight(isSet ? .medium : .regular))
            .padding(.horizontal, 10)
            .frame(minHeight: 28)
            .background(Capsule().fill(isSet ? (tint?.opacity(0.22) ?? Theme.accentSoft) : Theme.sunken))
            .foregroundStyle(isSet ? Theme.text : Theme.muted)
        }
        .buttonStyle(.plain)
        #if os(macOS)
        .popover(isPresented: $open, arrowEdge: .bottom) {
            PickMenuContent(title: title, searchNoun: searchNoun, emptyText: emptyText, items: items(), close: { open = false })
                .frame(minWidth: 220, idealWidth: 250, maxWidth: 290, maxHeight: 380)
        }
        #else
        .sheet(isPresented: $open) {
            PickMenuContent(title: title, searchNoun: searchNoun, emptyText: emptyText, items: items(), close: { open = false })
                .presentationDetents([.medium, .large])
                .presentationDragIndicator(.visible)
        }
        #endif
    }
}

struct PickMenuContent: View {
    let title: String
    let searchNoun: String?
    let emptyText: String?
    let items: [FilterPickItem]
    var fitContent: Bool = false
    let close: () -> Void

    @State private var query = ""
    @State private var sectionId: String? = nil

    private var nonAnyCount: Int { items.filter { $0.id != "any" }.count }
    private var showSearch: Bool { searchNoun != nil && nonAnyCount >= 8 }

    private var filteredItems: [FilterPickItem] {
        let q = query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let base = sectionId == nil ? items : items.filter { $0.headingId == sectionId }
        if q.isEmpty { return base }
        return base.filter { $0.id != "any" && $0.label.lowercased().contains(q) }
    }

    private struct SectionGroup: Identifiable {
        let id: String
        let title: String
        let all: [FilterPickItem]
    }

    private var sectionGroups: [SectionGroup] {
        var order: [String] = []
        var titles: [String: String] = [:]
        var map: [String: [FilterPickItem]] = [:]
        for item in filteredItems where item.headingId != nil {
            let sid = item.headingId!
            if map[sid] == nil {
                order.append(sid)
                titles[sid] = item.headingTitle ?? sid
            }
            map[sid, default: []].append(item)
        }
        return order.map { SectionGroup(id: $0, title: titles[$0]!, all: map[$0]!) }
    }

    var body: some View {
        VStack(spacing: 0) {
            #if os(iOS)
            HStack {
                Text(activeSectionTitle ?? title).font(.headline)
                Spacer()
                Button("Done", action: close).font(.subheadline.weight(.medium))
            }
            .padding(.horizontal, 16)
            .padding(.top, 14)
            .padding(.bottom, 8)
            #endif
            if showSearch {
                HStack(spacing: 6) {
                    Image(systemName: "magnifyingglass").foregroundStyle(Theme.muted)
                    TextField("Search \(searchNoun ?? "items")", text: $query)
                        .textFieldStyle(.plain)
                    if !query.isEmpty {
                        Button { query = "" } label: { Image(systemName: "xmark.circle.fill").foregroundStyle(Theme.muted) }
                            .buttonStyle(.plain)
                            .accessibilityLabel("Clear search")
                    }
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 6)
                .background(RoundedRectangle(cornerRadius: 8).fill(Theme.sunken))
                .padding(.horizontal, 12)
                .padding(.vertical, 8)
            }
            if let sid = sectionId, let name = items.first(where: { $0.headingId == sid })?.headingTitle {
                Button { sectionId = nil; query = "" } label: {
                    HStack(spacing: 6) {
                        Image(systemName: "chevron.left").font(.caption.weight(.semibold))
                        Text(name).font(.subheadline.weight(.semibold))
                        Spacer()
                    }
                    .padding(.horizontal, 14)
                    .padding(.vertical, 8)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .foregroundStyle(Theme.accent)
                Divider()
            }
            if fitContent {
                itemsList
            } else {
                ScrollView {
                    itemsList
                }
            }
        }
        .background(Theme.surface)
    }

    @ViewBuilder
    private var itemsList: some View {
        VStack(alignment: .leading, spacing: 2) {
            let q = query.trimmingCharacters(in: .whitespacesAndNewlines)
            if nonAnyCount == 0, let emptyText {
                Text(emptyText).font(.subheadline).foregroundStyle(Theme.muted).padding(16)
            } else if !q.isEmpty {
                if filteredItems.isEmpty {
                    Text("No matches.").font(.subheadline).foregroundStyle(Theme.muted).padding(16)
                } else {
                    ForEach(filteredItems) { row($0) }
                }
            } else if sectionId != nil {
                ForEach(filteredItems) { row($0) }
            } else {
                // Top ungrouped items (e.g. Any…, or flat list like Type/Status/Contains/Space)
                ForEach(filteredItems.filter { $0.headingId == nil }) { row($0) }
                let groups = sectionGroups
                ForEach(groups) { g in
                    let preview = g.all.filter { $0.topRank != nil }
                    let shown = preview.isEmpty ? g.all : preview
                    let hasMore = g.all.count > shown.count
                    Button {
                        if hasMore { sectionId = g.id }
                    } label: {
                        HStack(spacing: 4) {
                            Text(g.title).font(.caption.weight(.semibold)).foregroundStyle(Theme.muted)
                            Spacer()
                            if hasMore {
                                Text("\(g.all.count)").font(.caption).foregroundStyle(Theme.muted)
                                Image(systemName: "chevron.right").font(.caption2.weight(.semibold)).foregroundStyle(Theme.muted)
                            }
                        }
                        .padding(.horizontal, 14)
                        .padding(.top, 10)
                        .padding(.bottom, 4)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .disabled(!hasMore)
                    ForEach(shown) { row($0) }
                }
            }
        }
        .padding(.vertical, 6)
    }

    private var activeSectionTitle: String? {
        guard let sid = sectionId else { return nil }
        return items.first(where: { $0.headingId == sid })?.headingTitle
    }

    private func row(_ item: FilterPickItem) -> some View {
        Button {
            item.onPick()
            close()
        } label: {
            HStack(spacing: 10) {
                if let icon = item.icon {
                    Image(systemName: icon)
                        .frame(width: 18)
                        .foregroundStyle(item.tint ?? Theme.muted)
                } else {
                    Color.clear.frame(width: 18, height: 1)
                }
                Text(item.label)
                    .font(.subheadline)
                    .foregroundStyle(Theme.text)
                    .lineLimit(1)
                Spacer(minLength: 8)
                if let hint = item.hint { Text(hint).font(.caption).monospacedDigit().foregroundStyle(Theme.muted) }
                if item.checked {
                    Image(systemName: "checkmark")
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(Theme.accent)
                }
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 8)
            .contentShape(Rectangle())
            .background(item.checked ? Theme.accentSoft.opacity(0.45) : .clear)
        }
        .buttonStyle(.plain)
    }
}

/// A view across spaces keeps to the folder picked above the list of spaces: said here, so nothing seems missing, with
/// an × to show every space, as the web's "In Personal ×".
struct FolderChip: View {
    @Environment(AppModel.self) private var model
    @Environment(WindowState.self) private var window
    let filter: StreamFilter

    var body: some View {
        if filter.vaultId == nil, let scope = window.folderScope(in: model) {
            SetChip(label: "In \(scope.folder.label)", icon: "square.stack.3d.up") { window.pickedFolderId = FolderTab.all }
                .help("Show every space, not only \(scope.folder.label)")
        }
    }
}

/// A chip with an icon and × to clear (used for `In <folder> ×` which has no menu).
struct SetChip: View {
    let label: String
    let icon: String
    let clear: () -> Void

    var body: some View {
        HStack(spacing: 4) {
            Image(systemName: icon).imageScale(.small)
            Text(label)
            Button(action: clear) { Image(systemName: "xmark").imageScale(.small) }.buttonStyle(.plain)
        }
        .font(.subheadline.weight(.medium))
        .padding(.horizontal, 10)
        .frame(minHeight: 28)
        .background(Capsule().fill(Theme.accentSoft))
    }
}

/// Picks a date preset, a day, a range of days, or a length measured from a picked day, matching the web's `DatesDialog`.
struct DatesDialog: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    #if os(iOS)
    @Environment(\.horizontalSizeClass) private var sizeClass
    #endif
    @Binding var filter: StreamFilter
    /// A day's badge opened it: that day starts picked.
    var startDay: String? = nil

    private enum PickerView { case days, months, years }

    @State private var month = DateKey.monthKey(DateKey.today())
    @State private var from: String?
    @State private var to: String?
    @State private var view: PickerView = .days
    @State private var spanning = false
    @State private var spanCount = 1
    @State private var spanUnit: DateSpanUnit = .week
    @State private var spanSide: DateSpanSide? = nil

    private var compact: Bool {
        #if os(iOS)
        sizeClass == .compact
        #else
        false
        #endif
    }

    private var quickChoices: [(key: String?, label: String)] {
        [(nil, "Any date")] + StreamLabels.whenOrder.map { ($0.key, $0.label) }
    }

    private var activeSide: DateSpanSide {
        if let spanSide { return spanSide }
        guard let from else { return .ending }
        return Stream.spanSide(from, count: spanCount, unit: spanUnit, today: model.today)
    }

    private var spannedRange: (String, String)? {
        guard spanning, let from else { return nil }
        return Stream.spanRange(from, count: spanCount, unit: spanUnit, side: activeSide)
    }

    private var highlightedRange: ClosedRange<String>? {
        if let s = spannedRange { return min(s.0, s.1)...max(s.0, s.1) }
        if let from {
            let end = to ?? from
            return min(from, end)...max(from, end)
        }
        if let cur = filter.when {
            let (a, b) = Stream.whenRange(cur, today: model.today)
            return min(a, b)...max(a, b)
        }
        return nil
    }

    private var chosenWhen: String? {
        if let s = spannedRange { return Stream.daysWhen(s.0, s.1) }
        if let from { return Stream.daysWhen(from, to ?? from) }
        return nil
    }

    private var picking: Bool { from != nil || spanning }

    private var summary: String {
        if let chosen = chosenWhen, spannedRange != nil || (from != nil && to != nil) {
            return StreamLabels.when(chosen, today: model.today)
        }
        if let from {
            return "\(DateKey.relativeDay(from, today: model.today)) · pick a last day, or Apply"
        }
        return "Pick a day or a range"
    }

    var body: some View {
        let writtenDays = Set(model.index.live.filter(\.isEntry).map(Stream.entryDay))
        let writtenMonths = Set(writtenDays.map { String($0.prefix(7)) })
        let writtenYears = Set(writtenDays.map { String($0.prefix(4)) })

        VStack(spacing: 0) {
            HStack {
                Text("Date").font(.headline)
                Spacer()
                Button { dismiss() } label: { Image(systemName: "xmark").font(.subheadline.weight(.semibold)).foregroundStyle(Theme.muted) }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Close")
            }
            .padding(.horizontal, 18)
            .padding(.vertical, 12)
            Divider()

            if compact {
                ScrollView {
                    VStack(spacing: 10) {
                        quickHorizontal
                        calendarSection(days: writtenDays, months: writtenMonths, years: writtenYears)
                            .padding(.horizontal, 16)
                    }
                    .padding(.top, 10)
                    .padding(.bottom, 16)
                }
            } else {
                HStack(alignment: .top, spacing: 0) {
                    quickSidebar
                        .frame(width: 144)
                    Divider()
                    calendarSection(days: writtenDays, months: writtenMonths, years: writtenYears)
                        .padding(14)
                        .frame(minWidth: 272)
                }
            }

            Divider()
            HStack(spacing: 10) {
                Text(summary)
                    .font(.subheadline)
                    .foregroundStyle(Theme.muted)
                    .lineLimit(2)
                    .frame(maxWidth: .infinity, alignment: .leading)
                Button("Cancel") { dismiss() }
                Button("Apply") {
                    if let chosenWhen { filter.when = chosenWhen }
                    dismiss()
                }
                .prominentOnAccent()
                .disabled(chosenWhen == nil)
            }
            .padding(.horizontal, 18)
            .padding(.vertical, 12)
        }
        .background(Theme.surface)
        #if os(macOS)
        .frame(minWidth: 448)
        #endif
        .presentationDetents([.fraction(0.72), .large])
        .presentationDragIndicator(.visible)
        .onAppear {
            if let startDay {
                from = startDay
                month = DateKey.monthKey(startDay)
            } else if let when = filter.when, StreamLabels.when[when] == nil, DateKey.isKey(when) || Stream.dayRange(when) != nil {
                let (a, b) = Stream.whenRange(when, today: model.today)
                from = a
                to = b == a ? nil : b
                month = DateKey.monthKey(b)
            } else if let when = filter.when {
                let (_, b) = Stream.whenRange(when, today: model.today)
                month = DateKey.monthKey(b)
            }
        }
    }

    private var quickSidebar: some View {
        VStack(alignment: .leading, spacing: 2) {
            ForEach(quickChoices, id: \.label) { item in
                let isOn = !picking && filter.when == item.key
                Button {
                    if filter.when != item.key { filter.when = item.key }
                    dismiss()
                } label: {
                    HStack {
                        Text(item.label).font(.subheadline.weight(isOn ? .semibold : .regular))
                        Spacer()
                        if isOn { Image(systemName: "checkmark").font(.caption.weight(.semibold)).foregroundStyle(Theme.accent) }
                    }
                    .padding(.horizontal, 12)
                    .padding(.vertical, 7)
                    .background(RoundedRectangle(cornerRadius: 7).fill(isOn ? Theme.accentSoft : .clear))
                    .foregroundStyle(isOn ? Theme.text : Theme.muted)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
            }
        }
        .padding(10)
    }

    private var quickHorizontal: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 6) {
                ForEach(quickChoices, id: \.label) { item in
                    let isOn = !picking && filter.when == item.key
                    Button {
                        if filter.when != item.key { filter.when = item.key }
                        dismiss()
                    } label: {
                        HStack(spacing: 4) {
                            Text(item.label)
                            if isOn { Image(systemName: "checkmark").font(.caption2.weight(.semibold)) }
                        }
                        .font(.subheadline.weight(isOn ? .semibold : .regular))
                        .padding(.horizontal, 11)
                        .padding(.vertical, 6)
                        .background(Capsule().fill(isOn ? Theme.accentSoft : Theme.sunken))
                        .foregroundStyle(isOn ? Theme.text : Theme.muted)
                    }
                    .buttonStyle(.plain)
                }
            }
            .padding(.leading, 16)
            .padding(.trailing, 28)
        }
        .overlay(alignment: .trailing) {
            LinearGradient(colors: [.clear, Theme.surface.opacity(0.8), Theme.surface], startPoint: .leading, endPoint: .trailing)
                .frame(width: 24)
                .allowsHitTesting(false)
        }
    }

    @ViewBuilder
    private func calendarSection(days: Set<String>, months: Set<String>, years: Set<String>) -> some View {
        let year = Int(month.prefix(4)) ?? 2026
        let firstYear = year - (year % 12)
        let titleText: String = {
            switch view {
            case .days: return DateKey.formatMonth(month)
            case .months: return String(year)
            case .years: return "\(firstYear) – \(firstYear + 11)"
            }
        }()
        let stepMonths: Int = {
            switch view {
            case .days: return 1
            case .months: return 12
            case .years: return 144
            }
        }()
        VStack(spacing: compact ? 8 : 12) {
            HStack {
                if view != .years {
                    Button { view = view == .days ? .months : .years } label: {
                        HStack(spacing: 4) {
                            Text(titleText).font(.headline)
                            Image(systemName: "chevron.down").font(.caption.weight(.semibold))
                        }
                        .foregroundStyle(Theme.text)
                    }
                    .buttonStyle(.plain)
                } else {
                    Text(titleText).font(.headline)
                }
                Spacer()
                Button { month = DateKey.addMonths(month, -stepMonths) } label: {
                    Image(systemName: "chevron.left").frame(width: 28, height: 28)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Previous")
                Button { month = DateKey.addMonths(month, stepMonths) } label: {
                    Image(systemName: "chevron.right").frame(width: 28, height: 28)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Next")
            }

            if view == .months {
                monthsGrid(year: year, written: months)
            } else if view == .years {
                yearsGrid(firstYear: firstYear, currentYear: year, written: years)
            } else {
                MonthGrid(month: month, marked: days, selected: highlightedRange, anchor: spanning ? from : nil) { day in
                    if from == nil || to != nil || spanning {
                        from = day
                        to = nil
                    } else {
                        to = day
                    }
                }
                if !spanning {
                    Button("Set a length…") {
                        if from == nil { from = model.today }
                        to = nil
                        spanning = true
                    }
                    .buttonStyle(.plain)
                    .font(.subheadline)
                    .foregroundStyle(Theme.accent)
                    .frame(maxWidth: .infinity, alignment: .leading)
                } else if let anchor = from {
                    spanRow(anchor: anchor)
                }
            }
        }
    }

    private func monthsGrid(year: Int, written: Set<String>) -> some View {
        let thisMonth = DateKey.monthKey(model.today)
        let columns = Array(repeating: GridItem(.flexible(), spacing: 6), count: 3)
        return LazyVGrid(columns: columns, spacing: 6) {
            ForEach(1...12, id: \.self) { m in
                let key = String(format: "%04d-%02d", year, m)
                let label = DateKey.date("\(key)-01")?.formatted(.dateTime.month(.abbreviated)) ?? "\(m)"
                let inRange = highlightedRange.map { $0.lowerBound <= "\(key)-31" && $0.upperBound >= "\(key)-01" } ?? false
                Button {
                    month = key
                    view = .days
                } label: {
                    VStack(spacing: 2) {
                        Text(label).font(.subheadline.weight(key == thisMonth ? .bold : .regular))
                        Circle().fill(written.contains(key) ? Theme.accent : .clear).frame(width: 4, height: 4)
                    }
                    .frame(maxWidth: .infinity, minHeight: 38)
                    .background(RoundedRectangle(cornerRadius: 8).fill(inRange ? Theme.accentSoft : (key == month ? Theme.sunken : .clear)))
                    .foregroundStyle(Theme.text)
                }
                .buttonStyle(.plain)
            }
        }
    }

    private func yearsGrid(firstYear: Int, currentYear: Int, written: Set<String>) -> some View {
        let thisYear = String(model.today.prefix(4))
        let columns = Array(repeating: GridItem(.flexible(), spacing: 6), count: 3)
        return LazyVGrid(columns: columns, spacing: 6) {
            ForEach(0..<12, id: \.self) { i in
                let y = String(firstYear + i)
                let inRange = highlightedRange.map { $0.lowerBound <= "\(y)-12-31" && $0.upperBound >= "\(y)-01-01" } ?? false
                Button {
                    month = "\(y)\(month.dropFirst(4))"
                    view = .months
                } label: {
                    VStack(spacing: 2) {
                        Text(y).font(.subheadline.weight(y == thisYear ? .bold : .regular))
                        Circle().fill(written.contains(y) ? Theme.accent : .clear).frame(width: 4, height: 4)
                    }
                    .frame(maxWidth: .infinity, minHeight: 38)
                    .background(RoundedRectangle(cornerRadius: 8).fill(inRange ? Theme.accentSoft : (y == String(currentYear) ? Theme.sunken : .clear)))
                    .foregroundStyle(Theme.text)
                }
                .buttonStyle(.plain)
            }
        }
    }

    private func spanRow(anchor: String) -> some View {
        let shortAnchor: String = {
            if anchor == model.today { return "today" }
            guard let d = DateKey.date(anchor) else { return anchor }
            var s = Date.FormatStyle().month(.abbreviated).day()
            if anchor.prefix(4) != model.today.prefix(4) { s = s.year() }
            return d.formatted(s)
        }()
        let sideLabels: [DateSpanSide: String] = [.starting: "starting", .ending: "ending", .around: "either side of"]
        return HStack(spacing: 6) {
            HStack(spacing: 2) {
                Button { spanCount = max(1, spanCount - 1) } label: { Image(systemName: "minus").frame(width: 22, height: 22) }
                    .buttonStyle(.plain).disabled(spanCount <= 1)
                    .accessibilityLabel("Decrease length")
                Text("\(spanCount)").font(.subheadline.monospacedDigit()).frame(minWidth: 22)
                Button { spanCount = min(99, spanCount + 1) } label: { Image(systemName: "plus").frame(width: 22, height: 22) }
                    .buttonStyle(.plain).disabled(spanCount >= 99)
                    .accessibilityLabel("Increase length")
            }
            .padding(.horizontal, 4)
            .background(RoundedRectangle(cornerRadius: 6).fill(Theme.sunken))

            Menu {
                ForEach(DateSpanUnit.allCases, id: \.self) { u in
                    Button(spanCount == 1 ? u.rawValue : "\(u.rawValue)s") { spanUnit = u }
                }
            } label: {
                Text(spanCount == 1 ? spanUnit.rawValue : "\(spanUnit.rawValue)s")
                    .font(.subheadline)
                    .padding(.horizontal, 8).padding(.vertical, 4)
                    .background(RoundedRectangle(cornerRadius: 6).fill(Theme.sunken))
            }
            .buttonStyle(.plain)

            Menu {
                ForEach(DateSpanSide.allCases, id: \.self) { s in
                    Button(sideLabels[s] ?? s.rawValue) { spanSide = s }
                }
            } label: {
                Text(sideLabels[activeSide] ?? activeSide.rawValue)
                    .font(.subheadline)
                    .padding(.horizontal, 8).padding(.vertical, 4)
                    .background(RoundedRectangle(cornerRadius: 6).fill(Theme.sunken))
            }
            .buttonStyle(.plain)

            Text(shortAnchor).font(.subheadline).foregroundStyle(Theme.text).lineLimit(1)
            Spacer(minLength: 2)
            Button { spanning = false } label: { Image(systemName: "xmark").font(.caption).foregroundStyle(Theme.muted) }
                .buttonStyle(.plain)
                .help("Pick the days instead")
                .accessibilityLabel("Pick the days instead")
        }
        .padding(8)
        .background(RoundedRectangle(cornerRadius: 8).fill(Theme.bg))
    }
}

/// Six weeks of a month, each day a button, days with something marked by a dot.
struct MonthGrid: View {
    let month: String
    let marked: Set<String>
    let selected: ClosedRange<String>?
    var anchor: String? = nil
    let pick: (String) -> Void

    var body: some View {
        let weekStart = DisplayPrefs.shared.firstWeekday
        let days = DateKey.monthGrid(month, weekStart: weekStart)
        let symbols = Calendar.current.veryShortWeekdaySymbols
        let names = (0..<7).map { symbols[(weekStart - 1 + $0) % 7] }
        Grid(horizontalSpacing: 4, verticalSpacing: 3) {
            GridRow { ForEach(names.indices, id: \.self) { Text(names[$0]).font(.caption).foregroundStyle(Theme.muted) } }
            ForEach(0..<6, id: \.self) { row in
                GridRow {
                    ForEach(days[(row * 7)..<(row * 7 + 7)], id: \.self) { day in
                        let inMonth = DateKey.monthKey(day) == month
                        let isSelected = selected?.contains(day) ?? false
                        let isAnchor = anchor == day
                        Button { pick(day) } label: {
                            VStack(spacing: 2) {
                                Text(String(Int(day.suffix(2)) ?? 0))
                                    .font(.subheadline)
                                    .monospacedDigit()
                                    .lineLimit(1)
                                Circle().fill(marked.contains(day) ? Theme.accent : .clear).frame(width: 4, height: 4)
                            }
                            .frame(width: 34, height: 32)
                            .background(RoundedRectangle(cornerRadius: 8).fill(isSelected ? Theme.accentSoft : .clear))
                            .overlay(RoundedRectangle(cornerRadius: 8).stroke(isAnchor ? Theme.accent : .clear, lineWidth: 1.5))
                            .foregroundStyle(inMonth ? Theme.text : Theme.muted.opacity(0.6))
                            .fontWeight(day == DateKey.today() ? .bold : .regular)
                        }
                        .buttonStyle(.plain)
                    }
                }
            }
        }
    }
}

// MARK: - Order, Columns, Layout, and Space ⋯ menus

/// Quiet trailing button at the filter row's right: icon + label on wide screens, icon alone on narrow phones.
struct FilterRowEndButton: View {
    #if os(iOS)
    @Environment(\.horizontalSizeClass) private var sizeClass
    #endif
    let title: String
    let label: String
    let icon: String
    let items: () -> [FilterPickItem]

    @State private var open = false

    private var compact: Bool {
        #if os(iOS)
        sizeClass == .compact
        #else
        false
        #endif
    }

    var body: some View {
        Button { open = true } label: {
            HStack(spacing: 4) {
                Image(systemName: icon).font(.subheadline)
                if !compact {
                    Text(label).font(.subheadline).lineLimit(1)
                }
                Image(systemName: "chevron.down").font(.system(size: 10, weight: .semibold))
            }
            .padding(.horizontal, compact ? 8 : 10)
            .frame(minHeight: 28)
            .foregroundStyle(Theme.muted)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .help("\(title): \(label)")
        .accessibilityLabel("\(title): \(label)")
        #if os(macOS)
        .popover(isPresented: $open, arrowEdge: .bottom) {
            PickMenuContent(title: title, searchNoun: nil, emptyText: nil, items: items(), close: { open = false })
                .frame(minWidth: 210, idealWidth: 230, maxWidth: 260, maxHeight: 340)
        }
        #else
        .sheet(isPresented: $open) {
            PickMenuContent(title: title, searchNoun: nil, emptyText: nil, items: items(), close: { open = false })
                .presentationDetents([.medium])
                .presentationDragIndicator(.visible)
        }
        #endif
    }
}

/// Order (on a list) or Columns (on a board), placed at the filter row's right.
struct SortOrColumnsMenu: View {
    @Environment(AppModel.self) private var model
    @Binding var filter: StreamFilter

    var body: some View {
        let groups = model.index.tagGroups.groups
        if let board = filter.board {
            let named = board == Board.state ? "By todo state" : groups.first { $0.id == board }.map { "By \($0.title.lowercased())" } ?? "Columns"
            FilterRowEndButton(title: "Columns", label: named, icon: "rectangle.3.group") {
                [FilterPickItem(id: Board.state, label: "By todo state", icon: "checkmark.circle", checked: board == Board.state) {
                    filter.board = Board.state
                }] + groups.filter { !$0.members.isEmpty }.map { g in
                    FilterPickItem(id: g.id, label: "By \(g.title.lowercased())", icon: "tag", checked: board == g.id) {
                        filter.board = g.id
                    }
                }
            }
        } else {
            let label = filter.sort.label(groups: groups)
            FilterRowEndButton(title: "Sort", label: label, icon: "arrow.up.arrow.down") {
                StreamFilter.Sort.labels.map { sort, text in
                    FilterPickItem(id: text, label: text, checked: filter.sort == sort) { filter.sort = sort }
                } + groups.filter { $0.ordered && !$0.members.isEmpty }.map { g in
                    let s = StreamFilter.Sort.group(g.id)
                    return FilterPickItem(id: "group:\(g.id)", label: "By \(g.title.lowercased())", checked: filter.sort == s) { filter.sort = s }
                }
            }
        }
    }
}

/// Layout switcher at the filter row's right: List, Board, Calendar, Timeline, Map, then under What they hold: Photos, Links, Files.
struct LayoutMenu: View {
    @Environment(AppModel.self) private var model
    @Environment(WindowState.self) private var window
    let current: SpaceLayout
    let filter: StreamFilter
    /// Cross-space lists (Today, a tag, Archive, Templates) offer List and Board only.
    var onlyLists = false

    private var inSpace: Bool { filter.vaultId != nil && !filter.across && !filter.archived }

    var body: some View {
        if inSpace || current == .list || current == .board {
            let base = (onlyLists || !inSpace) ? [SpaceLayout.list, .board] : SpaceLayout.allCases
            let shown = base.filter { layout in
                if layout == current { return true }
                switch layout {
                case .board: return model.isFeatureEnabled(FeatureFlags.boards)
                case .calendar, .timeline: return model.isFeatureEnabled(FeatureFlags.planning)
                default: return true
                }
            }
            if shown.count > 1 {
                FilterRowEndButton(title: "Show as", label: current.label, icon: current.icon) {
                    shown.map { layout in
                        FilterPickItem(
                            id: layout.rawValue,
                            label: layout.label,
                            icon: layout.icon,
                            headingId: layout.isHeld ? "held" : nil,
                            headingTitle: layout.isHeld ? "What they hold" : nil,
                            checked: layout == current
                        ) { navigate(to: layout) }
                    }
                }
            }
        }
    }

    private func navigate(to layout: SpaceLayout) {
        guard layout != current else { return }
        switch layout {
        case .list:
            window.page = .journal(filter.with { $0.board = nil })
        case .board:
            window.page = .journal(filter.with { $0.board = filter.board ?? Board.state })
        case .calendar:
            let dated = StreamFilter(status: (filter.status == .today || filter.status == .upcoming) ? nil : filter.status, tagId: filter.tagId, vaultId: filter.vaultId, across: false)
            window.page = .calendar(dated)
        case .timeline:
            let dated = StreamFilter(status: (filter.status == .today || filter.status == .upcoming) ? nil : filter.status, tagId: filter.tagId, vaultId: filter.vaultId, across: false)
            window.page = .timeline(dated)
        case .map:
            window.page = .map(StreamFilter(when: filter.when, tagId: filter.tagId, vaultId: filter.vaultId, across: false))
        case .photos:
            window.page = .photos(StreamFilter(when: filter.when, tagId: filter.tagId, vaultId: filter.vaultId, across: false))
        case .links:
            window.page = .links(StreamFilter(when: filter.when, tagId: filter.tagId, vaultId: filter.vaultId, across: false))
        case .files:
            window.page = .files(StreamFilter(when: filter.when, tagId: filter.tagId, vaultId: filter.vaultId, across: false))
        }
    }
}

/// A space's `⋯` button in its title bar: optional calls, View only, Archive, Trash, History, and Space settings.
struct SpaceMenuButton: View {
    @Environment(AppModel.self) private var model
    @Environment(WindowState.self) private var window
    let vaultId: String
    var here: SpacePlace? = nil
    var includeCalls = false
    var onNotify: (() -> Void)? = nil
    var onRoomInfo: (() -> Void)? = nil
    var onSyncFeeds: (() -> Void)? = nil
    var syncingFeeds = false

    #if !os(macOS)
    @State private var open = false
    // iOS drops a second .sheet presented while the menu sheet is still dismissing; defer sheet-opening actions until onDismiss.
    @State private var pendingAfterDismiss: (() -> Void)?
    #endif

    var body: some View {
        if let vault = model.vault(vaultId),
           resolveSpaceChromeVisibility(
               SpaceChromeInput(
                   hasSpace: true,
                   isFeedSpace: vault.isFeedSpace,
                   isLocked: model.lockedVaults.contains(vault.id),
                   isWithheld: vault.isWithheld
               )
           ).showHeaderSpaceMenu {
            #if os(macOS)
            let items = buildItems(for: vault)
            Menu {
                ForEach(items) { item in
                    Button {
                        item.onPick()
                    } label: {
                        if let icon = item.icon {
                            Label(item.checked ? "\(item.label) ✓" : item.label, systemImage: icon)
                        } else {
                            Text(item.checked ? "\(item.label) ✓" : item.label)
                        }
                    }
                }
            } label: {
                Label("More in \(vault.name)", systemImage: "ellipsis.circle")
            }
            .menuIndicator(.hidden)
            .help("Archive, Trash, History and settings")
            #else
            Button { open = true } label: {
                Label("More in \(vault.name)", systemImage: "ellipsis.circle")
            }
            .help("Archive, Trash, History and settings")
            .sheet(isPresented: $open, onDismiss: {
                let action = pendingAfterDismiss
                pendingAfterDismiss = nil
                action?()
            }) {
                let items = buildItems(for: vault)
                PickMenuContent(title: vault.name, searchNoun: nil, emptyText: nil, items: items, close: { open = false })
                    // More than 7 rows overflow .medium on an iPhone, so a long menu opens taller rather than cut off.
                    .presentationDetents(items.count > 7 ? [.fraction(0.72), .large] : [.medium, .large])
                    .presentationDragIndicator(.visible)
            }
            #endif
        }
    }

    private func buildItems(for vault: Vault) -> [FilterPickItem] {
        #if os(macOS)
        let notifyAction = onNotify
        let roomInfoAction = onRoomInfo
        #else
        let notifyAction = deferredUntilDismiss(onNotify)
        let roomInfoAction = deferredUntilDismiss(onRoomInfo)
        #endif
        return Self.menuItems(
            vault: vault,
            model: model,
            window: window,
            here: here,
            includeCalls: includeCalls,
            onNotify: notifyAction,
            onRoomInfo: roomInfoAction,
            onSyncFeeds: onSyncFeeds,
            syncingFeeds: syncingFeeds
        )
    }

    #if !os(macOS)
    /// On a phone the next sheet can only open once this one has gone, so the action waits for `onDismiss`.
    private func deferredUntilDismiss(_ action: (() -> Void)?) -> (() -> Void)? {
        action.map { fn in { pendingAfterDismiss = fn } }
    }
    #endif

    static func menuItems(
        vault: Vault,
        model: AppModel,
        window: WindowState,
        here: SpacePlace? = nil,
        includeCalls: Bool = false,
        onNotify: (() -> Void)? = nil,
        onRoomInfo: (() -> Void)? = nil,
        onSyncFeeds: (() -> Void)? = nil,
        syncingFeeds: Bool = false
    ) -> [FilterPickItem] {
        let hasArchivedInFeedSpace = vault.isFeedSpace && model.index.live.contains {
            $0.isEntry && $0.archived && $0.vaultId == vault.id
        }
        let session = vault.aiSession()
        let chrome = resolveSpaceChromeVisibility(
            SpaceChromeInput(
                hasSpace: true,
                isFeedSpace: vault.isFeedSpace,
                isLocked: model.lockedVaults.contains(vault.id),
                isWithheld: vault.isWithheld,
                isArchivedView: here == .archive,
                viewOnly: model.viewOnly,
                canPost: vault.canPost,
                isAdmin: vault.isAdmin,
                isSharedSpace: (vault.members ?? 1) > 1,
                hasPinLock: vault.isPrivate,
                hasArchivedInFeedSpace: hasArchivedInFeedSpace,
                feedDefaultMode: vault.chat?.feed?.defaultMode == "latest" ? .latest : .forYou,
                aiMcpEnabled: model.isFeatureEnabled(FeatureFlags.aiMcp),
                canOpenAiSession: session != nil || vault.canOpenTempAi
            )
        )
        guard chrome.showHeaderSpaceMenu else { return [] }

        var items: [FilterPickItem] = []
        if chrome.showSpaceMenuSyncFeeds, let onSyncFeeds {
            items.append(FilterPickItem(
                id: "sync-feeds",
                label: syncingFeeds ? "Syncing feeds…" : "Sync feeds",
                icon: "arrow.triangle.2.circlepath",
                checked: false
            ) {
                if !syncingFeeds { onSyncFeeds() }
            })
        }
        let showCalls = chrome.showSpaceMenuCalls && includeCalls && !model.viewOnly && vault.canPost && model.isFeatureEnabled(FeatureFlags.calls)
        if showCalls {
            if model.calls.canShowVoiceRoom(for: vault, meetingsEnabled: model.isFeatureEnabled(FeatureFlags.meetings)) {
                items.append(FilterPickItem(id: "call-room", label: "Voice room", icon: "headphones", headingId: "calls", headingTitle: "Call", checked: false) {
                    Task { await model.calls.startVoiceRoom(in: vault, roomName: "Lounge", model: model) }
                })
            }
            items.append(FilterPickItem(id: "call-voice", label: "Voice call", icon: "phone", headingId: "calls", headingTitle: "Call", checked: false) {
                Task { await model.calls.startCall(in: vault, kind: .voice, model: model) }
            })
            items.append(FilterPickItem(id: "call-video", label: "Video call", icon: "video", headingId: "calls", headingTitle: "Call", checked: false) {
                Task { await model.calls.startCall(in: vault, kind: .video, model: model) }
            })
        }
        let spaceHeadingId = showCalls ? "space" : nil
        let spaceHeadingTitle = showCalls ? "Space" : nil
        if chrome.showSpaceMenuNotify, let onNotify {
            let silenced = vault.notify?.isMuted() ?? false
            items.append(FilterPickItem(id: "notify", label: "Notifications", icon: silenced ? "bell.slash" : "bell", headingId: spaceHeadingId, headingTitle: spaceHeadingTitle, checked: false, onPick: onNotify))
        }
        if chrome.showSpaceMenuRoomInfo, let onRoomInfo {
            items.append(FilterPickItem(id: "room-info", label: "About this space", icon: "info.circle", headingId: spaceHeadingId, headingTitle: spaceHeadingTitle, checked: false, onPick: onRoomInfo))
        }
        let translateEnabled = Translations.shared.configFor(vault.id).enabled
        items.append(FilterPickItem(id: "translate-space", label: "Translate space", icon: "translate", headingId: spaceHeadingId, headingTitle: spaceHeadingTitle, checked: translateEnabled) {
            Translations.shared.updateSpaceConfig(vault.id) { $0.enabled.toggle() }
        })
        if chrome.showSpaceMenuViewOnly {
            items.append(FilterPickItem(id: "view-only", label: "View only", icon: model.viewOnly ? "eye.fill" : "eye", headingId: spaceHeadingId, headingTitle: spaceHeadingTitle, checked: model.viewOnly) {
                model.viewOnly.toggle()
            })
        }
        if chrome.showSpaceMenuArchive || here == .archive {
            items.append(FilterPickItem(id: "archive", label: "Archive", icon: "archivebox", headingId: spaceHeadingId, headingTitle: spaceHeadingTitle, checked: here == .archive) {
                if here != .archive { window.page = .journal(StreamFilter(vaultId: vault.id, archived: true, across: false)) }
            })
        }
        if chrome.showSpaceMenuTrash {
            items.append(FilterPickItem(id: "trash", label: "Trash", icon: "trash", headingId: spaceHeadingId, headingTitle: spaceHeadingTitle, checked: here == .trash) {
                if here != .trash { window.page = .trash(StreamFilter(vaultId: vault.id, across: false)) }
            })
        }
        if chrome.showSpaceMenuHistory {
            items.append(FilterPickItem(id: "history", label: "History", icon: "clock.arrow.circlepath", headingId: spaceHeadingId, headingTitle: spaceHeadingTitle, checked: here == .history) {
                if here != .history { window.page = .history(StreamFilter(vaultId: vault.id, across: false)) }
            })
        }
        if chrome.showHeaderLockButton {
            items.append(FilterPickItem(id: "lock-now", label: "Lock now", icon: "lock", headingId: "settings", headingTitle: "Settings", checked: false) {
                model.lockNow(vault.id)
                model.say("Space locked")
            })
        }
        if chrome.showSpaceMenuAiSession {
            let access: Vault.AIAccess? = session == nil ? .write : nil
            items.append(FilterPickItem(
                id: "ai-temp-session",
                label: session != nil ? "Revoke temporary AI" : "Allow AI for 5 min",
                icon: "clock",
                headingId: "settings",
                headingTitle: "Settings",
                checked: session != nil
            ) {
                Task { await model.setAiSession(vault.id, access: access) }
            })
        }
        items.append(FilterPickItem(id: "settings", label: "Space settings", icon: "slider.horizontal.3", headingId: "settings", headingTitle: "Settings", checked: here == .settings) {
            if here != .settings { window.page = .spaceSettings(vault.id) }
        })
        return items
    }
}

/// On macOS, a back arrow button before the title of a space's Archive, Trash, History, or Settings, returning to the space.
struct SpaceBackButton: View {
    @Environment(AppModel.self) private var model
    @Environment(WindowState.self) private var window
    let vaultId: String
    var iconOnly = false

    var body: some View {
        #if os(macOS)
        let name = model.vault(vaultId)?.name ?? "space"
        Button {
            if let last = window.trail.last, last.place == "space:\(vaultId)" {
                window.back()
            } else if let vault = model.vault(vaultId) {
                window.page = Page.forSpace(vault, locked: model.lockedVaults.contains(vaultId))
            } else {
                window.page = .journal(StreamFilter(vaultId: vaultId))
            }
        } label: {
            if iconOnly {
                Label("Back to \(name)", systemImage: "chevron.left")
                    .labelStyle(.iconOnly)
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundStyle(Theme.muted)
                    .frame(width: 24, height: 24)
                    .contentShape(Rectangle())
            } else {
                Label("Back to \(name)", systemImage: "chevron.left")
            }
        }
        .help("Back to \(name)")
        #endif
    }
}
