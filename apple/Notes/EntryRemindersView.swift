import NotesKit
import SwiftUI

struct ReminderPickResult: Sendable {
    var at: Int64
    var scope: String = "me"
    var remind: Bool = true
}

/// Environment context supplied around a pending scheduled entry rendered with the real `BubbleView` / `MediaBubbleView`.
struct ScheduledBubbleActions: Sendable {
    let item: ScheduledCardItem
    let locked: Bool
    let readOnly: Bool
    let spaceName: String?
    let busy: Bool
    let onEdit: @MainActor () -> Void
    let onReschedule: @MainActor () -> Void
    let onSendNow: @MainActor () -> Void
    let onToggleTodo: (@MainActor () -> Void)?
    let onSaveCard: @MainActor (Card) -> Void
    let onCancel: @MainActor () -> Void
}

extension EnvironmentValues {
    @Entry var scheduledBubble: ScheduledBubbleActions? = nil
}

/// Telegram-style modal dialog for setting a reminder or scheduling a message:
/// quick presets, native DatePicker, optional Only me / Everyone scope, Notify toggle, and Clear action.
struct ReminderDialog: View {
    let title: String
    var subtitle: String? = nil
    var note: String? = nil
    var mode: String = "remind" // "remind" | "schedule"
    var initialAt: Int64? = nil
    var initialScope: String = "me"
    var initialRemind: Bool = true
    var canRemindEveryone: Bool = false
    var submitLabel: String? = nil
    let onDismiss: @MainActor () -> Void
    let onPick: @MainActor (ReminderPickResult) async throws -> Void
    var onClear: (@MainActor () async throws -> Void)? = nil

    @State private var customDate: Date
    @State private var scope: String
    @State private var remindOnSend: Bool
    @State private var busy = false
    @State private var error: String? = nil
    @State private var presets: [ReminderPreset] = EntryReminders.buildPresets()

    init(
        title: String,
        subtitle: String? = nil,
        note: String? = nil,
        mode: String = "remind",
        initialAt: Int64? = nil,
        initialScope: String = "me",
        initialRemind: Bool = true,
        canRemindEveryone: Bool = false,
        submitLabel: String? = nil,
        onDismiss: @escaping @MainActor () -> Void,
        onPick: @escaping @MainActor (ReminderPickResult) async throws -> Void,
        onClear: (@MainActor () async throws -> Void)? = nil
    ) {
        self.title = title
        self.subtitle = subtitle
        self.note = note
        self.mode = mode
        self.initialAt = initialAt
        self.initialScope = initialScope
        self.initialRemind = initialRemind
        self.canRemindEveryone = canRemindEveryone
        self.submitLabel = submitLabel
        self.onDismiss = onDismiss
        self.onPick = onPick
        self.onClear = onClear
        let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
        let defaultMs = (initialAt ?? 0) > nowMs ? initialAt! : nowMs + 3_600_000
        _customDate = State(initialValue: Date(timeIntervalSince1970: Double(defaultMs) / 1000))
        _scope = State(initialValue: canRemindEveryone ? initialScope : "me")
        _remindOnSend = State(initialValue: initialRemind)
    }

    private var isSchedule: Bool { mode == "schedule" }

    private func submit(at: Int64) {
        guard !busy else { return }
        let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
        guard at > nowMs else {
            error = "Pick a time in the future."
            return
        }
        error = nil
        busy = true
        Task { @MainActor in
            defer { busy = false }
            do {
                try await onPick(
                    ReminderPickResult(
                        at: at,
                        scope: canRemindEveryone ? scope : "me",
                        remind: isSchedule ? remindOnSend : true
                    )
                )
            } catch {
                self.error = error.localizedDescription
            }
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 8) {
                Image(systemName: isSchedule ? "clock" : "bell")
                    .foregroundStyle(Theme.accent)
                VStack(alignment: .leading, spacing: 2) {
                    Text(title).font(.headline)
                    if let subtitle, !subtitle.isEmpty {
                        Text(subtitle).font(.caption).foregroundStyle(Theme.muted).lineLimit(1)
                    }
                }
                Spacer()
                Button { if !busy { onDismiss() } } label: {
                    Image(systemName: "xmark").foregroundStyle(Theme.muted)
                }
                .buttonStyle(.plain)
            }

            if let note, !note.isEmpty {
                Text(note).font(.caption).foregroundStyle(Theme.muted)
            }

            if isSchedule {
                Toggle("Notify when sent", isOn: $remindOnSend)
                    .disabled(busy)
            }

            if canRemindEveryone && (!isSchedule || remindOnSend) {
                Picker("Who", selection: $scope) {
                    Text("Only me").tag("me")
                    Text("Everyone").tag("everyone")
                }
                .pickerStyle(.segmented)
                .segmentedAccentTint()
                .disabled(busy)
            }

            VStack(spacing: 5) {
                ForEach(presets) { preset in
                    Button {
                        let fresh = EntryReminders.buildPresets().first(where: { $0.id == preset.id })?.at ?? preset.at
                        submit(at: fresh)
                    } label: {
                        HStack {
                            Text(preset.label).foregroundStyle(Theme.text)
                            Spacer()
                            Text(preset.hint).font(.footnote).foregroundStyle(Theme.muted)
                        }
                        .padding(.horizontal, 12)
                        .padding(.vertical, 8)
                        .background(RoundedRectangle(cornerRadius: 9).fill(Theme.sunken))
                    }
                    .buttonStyle(.plain)
                    .disabled(busy)
                }
            }

            Divider()

            VStack(alignment: .leading, spacing: 6) {
                Text("Custom date & time").font(.caption.weight(.medium)).foregroundStyle(Theme.muted)
                DatePicker(
                    "When",
                    selection: $customDate,
                    in: Date()...,
                    displayedComponents: [.date, .hourAndMinute]
                )
                .labelsHidden()
                .disabled(busy)
            }

            if let error {
                Text(error).font(.caption).foregroundStyle(Theme.alert)
            }

            HStack {
                if let onClear {
                    Button("Clear", role: .destructive) {
                        guard !busy else { return }
                        busy = true
                        Task { @MainActor in
                            defer { busy = false }
                            do {
                                try await onClear()
                            } catch {
                                self.error = error.localizedDescription
                            }
                        }
                    }
                    .disabled(busy)
                }
                Spacer()
                Button("Cancel") { if !busy { onDismiss() } }
                    .keyboardShortcut(.cancelAction)
                    .disabled(busy)
                Button(submitLabel ?? (isSchedule ? "Schedule" : "Set")) {
                    submit(at: Int64(customDate.timeIntervalSince1970 * 1000))
                }
                .prominentOnAccent()
                .keyboardShortcut(.defaultAction)
                .disabled(busy)
            }
        }
        .padding(18)
        #if os(macOS)
        .frame(width: 370)
        #else
        .presentationDetents([.medium, .large])
        #endif
        .task {
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(30))
                presets = EntryReminders.buildPresets()
            }
        }
    }
}

/// Subtle bell badge inside `BubbleMeta` when an entry has an upcoming reminder.
struct BubbleReminderBadge: View {
    @Environment(AppModel.self) private var model
    @Environment(WindowState.self) private var window
    let card: Card

    private func snooze(_ reminder: EntryReminderItem, minutes: Int64) {
        let nextAt = max(Int64(Date().timeIntervalSince1970 * 1000), reminder.remindAt) + minutes * 60_000
        Task { @MainActor in
            do {
                _ = try await model.entryReminders.rescheduleReminder(id: reminder.id, remindAt: nextAt, model: model)
                model.say("Snoozed · \(EntryReminders.formatReminderTime(nextAt))")
            } catch {
                model.say(error.localizedDescription)
            }
        }
    }

    var body: some View {
        let rems = model.entryReminders.remindersForCard(card.id)
        if let active = rems.first(where: { $0.userId == model.accountId && $0.scope == "me" }) ?? rems.first {
            TimelineView(.periodic(from: .now, by: 30)) { ctx in
                let nowMs = Int64(ctx.date.timeIntervalSince1970 * 1000)
                let more = rems.count > 1 ? " +\(rems.count - 1)" : ""
                Menu {
                    if rems.count == 1 {
                        Section {
                            Text(EntryReminders.formatReminderTime(active.remindAt, now: nowMs))
                            Text(active.scope == "everyone" ? "Everyone in this space" : "Only for you")
                        }
                        actions(active)
                    } else {
                        // Its own and the space's: a menu can't hold the web's tabs, so each opens its own.
                        ForEach(rems) { r in
                            Menu {
                                actions(r)
                            } label: {
                                Text(r.scope == "everyone" ? "Everyone" : "Only me")
                                Text(EntryReminders.formatReminderTime(r.remindAt, now: nowMs))
                            }
                        }
                    }
                } label: {
                    HStack(spacing: 3) {
                        Image(systemName: "bell.fill").scaledFont(9)
                        Text(EntryReminders.formatReminderBadge(active.remindAt, now: nowMs) + more)
                            .scaledFont(11, weight: .semibold)
                    }
                    .foregroundStyle(Theme.accent)
                    .padding(.horizontal, 6)
                    .padding(.vertical, 2)
                    .background(Capsule().fill(Theme.accentSoft.opacity(0.75)))
                }
                .menuStyle(.borderlessButton)
                .menuIndicator(.hidden)
                .fixedSize()
                .help("Reminder · \(EntryReminders.formatReminderTime(active.remindAt, now: nowMs))")
            }
        }
    }

    @ViewBuilder
    private func actions(_ reminder: EntryReminderItem) -> some View {
        if EntryReminders.canEditReminder(reminder, accountId: model.accountId, vault: model.vault(card.vaultId), viewOnly: model.viewOnly) {
            Button("Snooze 15 min") { snooze(reminder, minutes: 15) }
            Button("Snooze 1 hour") { snooze(reminder, minutes: 60) }
            Button("Change time…") { window.panel = .remind(card.id, reminder: reminder.id) }
            Divider()
            Button("Clear reminder", role: .destructive) {
                Task { @MainActor in
                    do {
                        try await model.entryReminders.deleteReminder(id: reminder.id, model: model)
                        model.say("Reminder cleared")
                    } catch {
                        model.say(error.localizedDescription)
                    }
                }
            }
        }
    }
}

private func toggleScheduledTodoDone(_ card: Card) -> Card {
    var next = card
    let nextDone = !card.isDone
    next.payload["status"] = .string(nextDone ? "done" : "open")
    next.payload["completedAt"] = nextDone ? .int(Int64(Date().timeIntervalSince1970 * 1000)) : .null
    return next
}

private func toggleScheduledCardType(_ card: Card) -> Card {
    var next = card
    if card.type == .todo {
        next.payload["type"] = .string("note")
        for k in ["status", "due", "dueTime", "start", "repeat", "completedAt", "waiting"] {
            next.payload.removeValue(forKey: k)
        }
    } else {
        next.payload["type"] = .string("todo")
        next.payload["status"] = .string("open")
        next.payload["due"] = .null
        next.payload["completedAt"] = .null
    }
    return next
}

/// Full native editor sheet for a scheduled entry reusing rich `DocEditor` (preserving formatting, checklists, links,
/// and inline attachments) with nested reschedule sheet so rescheduling works reliably on both iOS and macOS.
struct ScheduledEntrySheet: View {
    @Environment(AppModel.self) private var model
    let item: ScheduledCardItem
    let card: Card
    let busy: Bool
    let canRemindEveryone: Bool
    let onSaveCard: @MainActor (Card) async throws -> Void
    let onReschedulePick: @MainActor (ReminderPickResult) async throws -> Void
    let onSendNow: @MainActor () async -> Bool
    let onCancel: @MainActor () async -> Bool
    let onDismiss: @MainActor () -> Void

    @State private var draft: Card
    @State private var dirty = false
    @State private var pickingTags = false
    @State private var saving = false
    @State private var rescheduling = false

    init(
        item: ScheduledCardItem,
        card: Card,
        busy: Bool,
        canRemindEveryone: Bool,
        onSaveCard: @escaping @MainActor (Card) async throws -> Void,
        onReschedulePick: @escaping @MainActor (ReminderPickResult) async throws -> Void,
        onSendNow: @escaping @MainActor () async -> Bool,
        onCancel: @escaping @MainActor () async -> Bool,
        onDismiss: @escaping @MainActor () -> Void
    ) {
        self.item = item
        self.card = card
        self.busy = busy
        self.canRemindEveryone = canRemindEveryone
        self.onSaveCard = onSaveCard
        self.onReschedulePick = onReschedulePick
        self.onSendNow = onSendNow
        self.onCancel = onCancel
        self.onDismiss = onDismiss
        _draft = State(initialValue: card)
    }

    /// Always reads the latest `ScheduledCardItem` from `model.entryReminders.scheduled` so `sendAt` updates live after reschedule.
    private var liveItem: ScheduledCardItem {
        model.entryReminders.scheduled.first(where: { $0.id == item.id }) ?? item
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 8) {
                TimelineView(.periodic(from: .now, by: 30)) { ctx in
                    let nowMs = Int64(ctx.date.timeIntervalSince1970 * 1000)
                    Button { rescheduling = true } label: {
                        HStack(spacing: 5) {
                            Image(systemName: "clock").scaledFont(12)
                            Text("Sends \(EntryReminders.formatReminderTime(liveItem.sendAt, now: nowMs))")
                                .scaledFont(12, weight: .semibold)
                        }
                        .foregroundStyle(Theme.accent)
                        .padding(.horizontal, 10)
                        .padding(.vertical, 5)
                        .background(Capsule().fill(Theme.accentSoft))
                    }
                    .buttonStyle(.plain)
                    .disabled(busy || saving)
                }

                Spacer()

                Button("Send now") {
                    saving = true
                    Task { @MainActor in
                        defer { saving = false }
                        if dirty {
                            do {
                                try await onSaveCard(draft)
                                dirty = false
                            } catch { return }
                        }
                        if await onSendNow() { onDismiss() }
                    }
                }
                .disabled(busy || saving)

                Button(role: .destructive) {
                    saving = true
                    Task { @MainActor in
                        defer { saving = false }
                        if await onCancel() { onDismiss() }
                    }
                } label: {
                    Image(systemName: "trash")
                }
                .buttonStyle(.plain)
                .foregroundStyle(Theme.alert)
                .disabled(busy || saving)
                .accessibilityLabel("Cancel scheduled message")

                Button { if !saving { onDismiss() } } label: {
                    Image(systemName: "xmark").foregroundStyle(Theme.muted)
                }
                .buttonStyle(.plain)
            }

            Divider()

            HStack(spacing: 8) {
                if draft.type == .todo {
                    Button {
                        draft = toggleScheduledTodoDone(draft)
                        dirty = true
                    } label: {
                        Image(systemName: draft.isDone ? "checkmark.square.fill" : "square")
                            .foregroundStyle(draft.isDone ? Theme.accent : Theme.muted)
                    }
                    .buttonStyle(.plain)
                }
                TextField("Title", text: Binding(
                    get: { draft.title },
                    set: {
                        draft.title = $0.replacingOccurrences(of: "\n", with: " ")
                        dirty = true
                    }
                ))
                .textFieldStyle(.plain)
                .font(.title3.weight(.semibold))
            }

            ScrollView {
                DocEditor(
                    content: draft.content,
                    editable: !saving,
                    titleOf: model.index.titleOf,
                    placeholder: draft.type == .todo ? "Details" : "Write a note…",
                    card: draft,
                    saveDelayMs: 0,
                    isScheduled: true
                ) { nextDoc in
                    draft.content = nextDoc
                    dirty = true
                }
                .id(item.id)
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            .frame(minHeight: 150)

            let resolvedTags = model.index.resolveTags(draft.tags)
            if !resolvedTags.isEmpty {
                FlowLayout(spacing: 6) {
                    ForEach(resolvedTags) { tag in
                        Button {
                            draft.tags = draft.tags.filter { $0 != tag.id }
                            dirty = true
                        } label: {
                            TagChip(tag: tag, large: true)
                        }
                        .buttonStyle(.plain)
                    }
                }
            }

            if pickingTags {
                let allTags = tagsFor(model.index.tags, vaultId: draft.vaultId, model.sharedInto)
                FlowLayout(spacing: 6) {
                    ForEach(allTags) { tag in
                        let has = draft.tags.contains(tag.id)
                        Button {
                            draft.tags = has ? draft.tags.filter { $0 != tag.id } : draft.tags + [tag.id]
                            dirty = true
                        } label: {
                            Text(tag.displayTitle)
                                .font(.footnote)
                                .foregroundStyle(has ? Theme.accent : Theme.text)
                                .padding(.horizontal, 10)
                                .padding(.vertical, 4)
                                .background(Capsule().fill(has ? Theme.accentSoft : Theme.sunken))
                        }
                        .buttonStyle(.plain)
                    }
                }
            }

            Divider()

            HStack(spacing: 8) {
                Button {
                    draft = toggleScheduledCardType(draft)
                    dirty = true
                } label: {
                    Image(systemName: draft.type == .todo ? "doc.text" : "checkmark.circle")
                        .foregroundStyle(Theme.muted)
                }
                .buttonStyle(.plain)
                .help(draft.type == .todo ? "Make a note" : "Make a todo")

                Button { pickingTags.toggle() } label: {
                    Image(systemName: "tag")
                        .foregroundStyle(pickingTags ? Theme.accent : Theme.muted)
                }
                .buttonStyle(.plain)
                .help("Tags")

                Spacer()

                Button(dirty ? "Discard" : "Close") { if !saving { onDismiss() } }
                    .keyboardShortcut(.cancelAction)
                    .disabled(saving)

                Button(saving ? "Saving…" : "Save") {
                    saving = true
                    Task { @MainActor in
                        defer { saving = false }
                        do {
                            try await onSaveCard(draft)
                            dirty = false
                            onDismiss()
                        } catch { }
                    }
                }
                .prominentOnAccent()
                .keyboardShortcut(.defaultAction)
                .disabled(busy || saving)
            }
        }
        .padding(18)
        #if os(macOS)
        .frame(width: 500, height: 480)
        #endif
        .onChange(of: card) { _, next in
            if !dirty { draft = next }
        }
        .sheet(isPresented: $rescheduling) {
            ReminderDialog(
                title: "Reschedule message",
                subtitle: draft.displayTitle.isEmpty ? nil : draft.displayTitle,
                mode: "schedule",
                initialAt: liveItem.sendAt,
                initialScope: liveItem.remindScope,
                initialRemind: liveItem.remind,
                canRemindEveryone: canRemindEveryone,
                submitLabel: "Update",
                onDismiss: { rescheduling = false },
                onPick: { pick in
                    try await onReschedulePick(pick)
                    rescheduling = false
                }
            )
        }
    }
}

/// Full context menu for a scheduled entry bubble (`Send now`, `Reschedule…`, `Edit`, `Tags`, `Make a todo/note`, `Copy`, `Color`, `Cancel`).
struct ScheduledEntryMenu: View {
    @Environment(AppModel.self) private var model
    let item: ScheduledCardItem
    let card: Card
    let readOnly: Bool
    var busy: Bool = false
    let onEdit: @MainActor () -> Void
    let onReschedule: @MainActor () -> Void
    let onSendNow: @MainActor () -> Void
    let onCancel: @MainActor () -> Void
    let onSaveCard: @MainActor (Card) -> Void

    var body: some View {
        if readOnly {
            Button { Clipboard.copyEntry(card, model: model) } label: { Label("Copy", systemImage: "doc.on.doc") }
        } else {
            Section {
                Button(action: onSendNow) { Label("Send now", systemImage: "paperplane") }
                    .disabled(busy)
                Button(action: onReschedule) {
                    Label("Reschedule… (\(EntryReminders.formatReminderTime(item.sendAt)))", systemImage: "clock")
                }
                .disabled(busy)
                Button(action: onEdit) { Label("Edit", systemImage: "pencil") }
                    .disabled(busy)
            }
            Section {
                Menu {
                    let tags = tagsFor(model.index.tags, vaultId: card.vaultId, model.sharedInto)
                    if tags.isEmpty {
                        Text("No tags yet")
                    } else {
                        ForEach(tags) { tag in
                            let has = card.tags.contains(tag.id)
                            Button {
                                var next = card
                                next.tags = has ? card.tags.filter { $0 != tag.id } : card.tags + [tag.id]
                                onSaveCard(next)
                            } label: {
                                if has {
                                    Label(tag.displayTitle, systemImage: "checkmark")
                                } else {
                                    Text(tag.displayTitle)
                                }
                            }
                            .disabled(busy)
                        }
                    }
                } label: { Label("Tags", systemImage: "tag") }

                Button {
                    onSaveCard(toggleScheduledCardType(card))
                } label: {
                    Label(card.type == .todo ? "Make a note" : "Make a todo", systemImage: card.type == .todo ? "doc.text" : "checkmark.circle")
                }
                .disabled(busy)

                Button { Clipboard.copyEntry(card, model: model) } label: { Label("Copy", systemImage: "doc.on.doc") }

                Menu {
                    Button {
                        var next = card
                        next.color = nil
                        onSaveCard(next)
                    } label: {
                        if card.color == nil { Label("None", systemImage: "checkmark") } else { Text("None") }
                    }
                    ForEach(CardColor.allCases, id: \.self) { c in
                        Button {
                            var next = card
                            next.color = c
                            onSaveCard(next)
                        } label: {
                            if card.color == c { Label(c.rawValue.capitalized, systemImage: "checkmark") } else { Text(c.rawValue.capitalized) }
                        }
                    }
                } label: { Label("Color", systemImage: "paintpalette") }
            }
            Section {
                Button(role: .destructive, action: onCancel) {
                    Label("Cancel scheduled message", systemImage: "trash")
                }
                .disabled(busy)
            }
        }
    }
}

/// One scheduled entry rendered using the REAL `BubbleView` / `MediaBubbleView` + `ScheduledEntryMenu` + `ScheduledEntrySheet`.
struct ScheduledBubbleItem: View {
    @Environment(AppModel.self) private var model
    let item: ScheduledCardItem
    let mine: Bool
    let showSpace: Bool

    @State private var busy = false
    @State private var editing = false
    @State private var rescheduling = false

    private var vault: Vault? { model.vault(item.vaultId) }
    private var locked: Bool { model.lockedVaults.contains(item.vaultId) }
    private var readOnly: Bool { model.viewOnly || vault == nil || vault?.isWithheld == true || vault?.canPost != true }
    private var canRemindEveryone: Bool { EntryReminders.canRemindEveryone(vault) }
    private var spaceName: String? {
        guard showSpace, let vault else { return nil }
        return vault.resolveLockedDisplay(locked: locked).name
    }
    private var card: Card? {
        EntryReminders.decodeScheduledCard(keyring: model.repo.keyring, item: item, locked: locked)
    }
    private var preview: String {
        if locked { return "Private scheduled message" }
        if let card, !card.displayTitle.isEmpty { return card.displayTitle }
        return EntryReminders.scheduledPayloadPreview(item.payload)
    }

    private func saveCard(_ next: Card) async throws {
        busy = true
        defer { busy = false }
        do {
            _ = try await model.entryReminders.editScheduled(
                id: item.id,
                vaultId: item.vaultId,
                payload: next.payload,
                currentSendAt: item.sendAt,
                model: model
            )
            model.say("Scheduled message updated")
        } catch {
            model.say(error.localizedDescription)
            throw error
        }
    }

    private func reschedulePick(_ pick: ReminderPickResult) async throws {
        _ = try await model.entryReminders.editScheduled(
            id: item.id,
            vaultId: item.vaultId,
            sendAt: pick.at,
            remind: pick.remind,
            remindScope: pick.scope,
            model: model
        )
        model.say("Rescheduled · \(EntryReminders.formatReminderTime(pick.at))")
    }

    private func sendNow() async -> Bool {
        guard !busy else { return false }
        busy = true
        defer { busy = false }
        do {
            _ = try await model.entryReminders.sendScheduledNow(id: item.id, model: model)
            model.say("Sent")
            return true
        } catch {
            model.say(error.localizedDescription)
            return false
        }
    }

    private func cancelScheduled() async -> Bool {
        guard !busy else { return false }
        busy = true
        defer { busy = false }
        do {
            try await model.entryReminders.deleteScheduled(id: item.id, model: model)
            model.say("Scheduled message cancelled")
            return true
        } catch {
            model.say(error.localizedDescription)
            return false
        }
    }

    private func makeActions(decoded: Card?) -> ScheduledBubbleActions {
        let toggleTodo: (@MainActor () -> Void)?
        if let decoded, decoded.type == .todo, !locked, !readOnly {
            toggleTodo = {
                let next = toggleScheduledTodoDone(decoded)
                Task { @MainActor in
                    _ = try? await saveCard(next)
                }
            }
        } else {
            toggleTodo = nil
        }
        return ScheduledBubbleActions(
            item: item,
            locked: locked,
            readOnly: readOnly,
            spaceName: spaceName,
            busy: busy,
            onEdit: {
                if !locked && !readOnly && decoded != nil { editing = true }
            },
            onReschedule: {
                if !locked && !readOnly { rescheduling = true }
            },
            onSendNow: {
                Task { @MainActor in _ = await sendNow() }
            },
            onToggleTodo: toggleTodo,
            onSaveCard: { next in
                Task { @MainActor in _ = try? await saveCard(next) }
            },
            onCancel: {
                Task { @MainActor in _ = await cancelScheduled() }
            }
        )
    }

    @ViewBuilder
    private var lockedFallback: some View {
        HStack {
            if mine { Spacer(minLength: 40) }
            VStack(alignment: .leading, spacing: 4) {
                Text(preview).entryBodyFont().foregroundStyle(Theme.text)
                HStack(spacing: 6) {
                    if let spaceName { Text(spaceName).font(.caption2).foregroundStyle(Theme.muted) }
                    Image(systemName: "clock").scaledFont(10).foregroundStyle(Theme.accent)
                    Text("Sends \(EntryReminders.formatReminderTime(item.sendAt))")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(Theme.accent)
                }
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 9)
            .background(RoundedRectangle(cornerRadius: 16).fill(Theme.surface))
            .overlay(RoundedRectangle(cornerRadius: 16).stroke(Theme.accent.opacity(0.45), style: StrokeStyle(lineWidth: 1.2, dash: [6, 4])))
            if !mine { Spacer(minLength: 40) }
        }
    }

    var body: some View {
        let decoded = card
        let actions = makeActions(decoded: decoded)
        Group {
            if let decoded, !locked {
                Group {
                    if MediaEntry.isPureMedia(decoded) {
                        MediaBubbleView(card: decoded, mine: mine)
                    } else {
                        BubbleView(card: decoded, mine: mine)
                    }
                }
                .environment(\.scheduledBubble, actions)
            } else {
                lockedFallback
            }
        }
        .onChange(of: locked) { _, isLocked in
            if isLocked {
                editing = false
                rescheduling = false
            }
        }
        .sheet(isPresented: $editing) {
            if let decoded, !locked && !readOnly {
                ScheduledEntrySheet(
                    item: item,
                    card: decoded,
                    busy: busy,
                    canRemindEveryone: canRemindEveryone,
                    onSaveCard: { next in try await saveCard(next) },
                    onReschedulePick: { pick in try await reschedulePick(pick) },
                    onSendNow: { await sendNow() },
                    onCancel: { await cancelScheduled() },
                    onDismiss: { editing = false }
                )
            }
        }
        .sheet(isPresented: $rescheduling) {
            if !locked && !readOnly {
                ReminderDialog(
                    title: "Reschedule message",
                    subtitle: preview,
                    mode: "schedule",
                    initialAt: item.sendAt,
                    initialScope: item.remindScope,
                    initialRemind: item.remind,
                    canRemindEveryone: canRemindEveryone,
                    submitLabel: "Update",
                    onDismiss: { rescheduling = false },
                    onPick: { pick in
                        try await reschedulePick(pick)
                        rescheduling = false
                    }
                )
            }
        }
    }
}

private struct SheetStringId: Identifiable { let id: String }

/// Cross-space global Reminders & Scheduled Messages page accessible from the sidebar More tab.
struct RemindersPage: View {
    @Environment(AppModel.self) private var model
    @Environment(WindowState.self) private var window

    @State private var editingSchedId: SheetStringId?
    @State private var reschedSchedId: SheetStringId?
    @State private var reschedRemId: SheetStringId?

    private var visibleScheduled: [ScheduledCardItem] {
        let locked = model.lockedVaults
        return model.entryReminders.scheduled.filter { s in
            guard let v = model.vault(s.vaultId) else { return true }
            return !(v.hidden && locked.contains(v.id))
        }
    }

    private var visibleReminders: [EntryReminderItem] {
        let locked = model.lockedVaults
        return model.entryReminders.reminders.filter { r in
            guard let v = model.vault(r.vaultId) else { return true }
            return !(v.hidden && locked.contains(v.id))
        }
    }

    var body: some View {
        Group {
            if visibleScheduled.isEmpty && visibleReminders.isEmpty {
                ContentUnavailableView(
                    "No upcoming reminders",
                    systemImage: "bell",
                    description: Text("Open any entry to set a reminder, or use the Send menu to schedule a message.")
                )
            } else {
                TimelineView(.periodic(from: .now, by: 30)) { ctx in
                    let nowMs = Int64(ctx.date.timeIntervalSince1970 * 1000)
                    List {
                        if !visibleScheduled.isEmpty {
                            Section("Scheduled messages (\(visibleScheduled.count))") {
                                ForEach(visibleScheduled) { s in
                                    let v = model.vault(s.vaultId)
                                    let locked = model.lockedVaults.contains(s.vaultId)
                                    let readOnly = model.viewOnly || v == nil || v?.isWithheld == true || v?.canPost != true
                                    let card = EntryReminders.decodeScheduledCard(keyring: model.repo.keyring, item: s, locked: locked)
                                    let preview = locked
                                        ? "Private scheduled message"
                                        : ((card?.displayTitle.isEmpty == false ? card!.displayTitle : nil) ?? EntryReminders.scheduledPayloadPreview(s.payload))

                                    HStack(spacing: 10) {
                                        Button {
                                            if !locked && !readOnly && card != nil {
                                                editingSchedId = SheetStringId(id: s.id)
                                            }
                                        } label: {
                                            VStack(alignment: .leading, spacing: 3) {
                                                Text(preview).font(.body.weight(.medium)).foregroundStyle(Theme.text).lineLimit(2)
                                                HStack(spacing: 5) {
                                                    Image(systemName: "clock").font(.caption2).foregroundStyle(Theme.accent)
                                                    Text("Sends \(EntryReminders.formatReminderTime(s.sendAt, now: nowMs))").font(.caption).foregroundStyle(Theme.accent).lineLimit(1).fixedSize()
                                                    if let v { Text("· \(v.resolveLockedDisplay(locked: locked).name)").font(.caption).foregroundStyle(Theme.muted).lineLimit(1) }
                                                }
                                            }
                                            .frame(maxWidth: .infinity, alignment: .leading)
                                        }
                                        .buttonStyle(.plain)
                                        .disabled(locked || readOnly || card == nil)

                                        if !locked && !readOnly {
                                            Button("Send") {
                                                Task { @MainActor in
                                                    do {
                                                        _ = try await model.entryReminders.sendScheduledNow(id: s.id, model: model)
                                                        model.say("Sent")
                                                    } catch { model.say(error.localizedDescription) }
                                                }
                                            }
                                            .buttonStyle(.bordered)
                                            .controlSize(.small)

                                            Button { reschedSchedId = SheetStringId(id: s.id) } label: { Image(systemName: "calendar") }
                                                .buttonStyle(.plain)
                                                .foregroundStyle(Theme.muted)
                                                .help("Reschedule")
                                                .accessibilityLabel("Reschedule")

                                            Button(role: .destructive) {
                                                Task { @MainActor in
                                                    do {
                                                        try await model.entryReminders.deleteScheduled(id: s.id, model: model)
                                                        model.say("Scheduled message cancelled")
                                                    } catch { model.say(error.localizedDescription) }
                                                }
                                            } label: { Image(systemName: "trash") }
                                                .buttonStyle(.plain)
                                                .foregroundStyle(Theme.alert)
                                                .help("Cancel")
                                                .accessibilityLabel("Cancel this message")
                                        }
                                    }
                                    .padding(.vertical, 2)
                                }
                            }
                        }

                        if !visibleReminders.isEmpty {
                            Section("Reminders (\(visibleReminders.count))") {
                                ForEach(visibleReminders) { r in
                                    let v = model.vault(r.vaultId)
                                    let locked = model.lockedVaults.contains(r.vaultId)
                                    let canEdit = EntryReminders.canEditReminder(r, accountId: model.accountId, vault: v, viewOnly: model.viewOnly)
                                    let title: String = {
                                        if locked { return "Private reminder" }
                                        let cardTitle = model.card(r.cardId)?.displayTitle ?? ""
                                        if !cardTitle.isEmpty { return cardTitle }
                                        return r.title.isEmpty ? "Entry reminder" : r.title
                                    }()

                                    HStack(spacing: 10) {
                                        Button {
                                            if !locked { window.openEntry = r.cardId }
                                        } label: {
                                            VStack(alignment: .leading, spacing: 3) {
                                                Text(title).font(.body.weight(.medium)).foregroundStyle(Theme.text).lineLimit(2)
                                                HStack(spacing: 5) {
                                                    Image(systemName: "bell").font(.caption2).foregroundStyle(Theme.accent)
                                                    Text(EntryReminders.formatReminderTime(r.remindAt, now: nowMs)).font(.caption).foregroundStyle(Theme.accent).lineLimit(1).fixedSize()
                                                    if r.scope == "everyone" { Text("· Everyone").font(.caption).foregroundStyle(Theme.muted) }
                                                    if let v { Text("· \(v.resolveLockedDisplay(locked: locked).name)").font(.caption).foregroundStyle(Theme.muted).lineLimit(1) }
                                                }
                                            }
                                            .frame(maxWidth: .infinity, alignment: .leading)
                                        }
                                        .buttonStyle(.plain)
                                        .disabled(locked)

                                        if !locked && canEdit {
                                            Button { reschedRemId = SheetStringId(id: r.id) } label: { Image(systemName: "calendar") }
                                                .buttonStyle(.plain)
                                                .foregroundStyle(Theme.muted)
                                                .help("Change time")
                                                .accessibilityLabel("Change time")

                                            Button(role: .destructive) {
                                                Task { @MainActor in
                                                    do {
                                                        try await model.entryReminders.deleteReminder(id: r.id, model: model)
                                                        model.say("Reminder cleared")
                                                    } catch { model.say(error.localizedDescription) }
                                                }
                                            } label: { Image(systemName: "trash") }
                                                .buttonStyle(.plain)
                                                .foregroundStyle(Theme.alert)
                                                .help("Clear reminder")
                                                .accessibilityLabel("Clear reminder")
                                        }
                                    }
                                    .padding(.vertical, 2)
                                }
                            }
                        }
                    }
                    #if os(iOS)
                    // On the app's own ground, as every other page.
                    .scrollContentBackground(.hidden)
                    #endif
                }
            }
        }
        #if os(iOS)
        .background(Theme.bg.ignoresSafeArea())
        #endif
        .macSerifTitle("Reminders")
        .task { model.entryReminders.refresh(model: model) }
        .onChange(of: model.lockedVaults) { _, locked in
            if let id = editingSchedId?.id,
               let s = model.entryReminders.scheduled.first(where: { $0.id == id }),
               locked.contains(s.vaultId) {
                editingSchedId = nil
            }
            if let id = reschedSchedId?.id,
               let s = model.entryReminders.scheduled.first(where: { $0.id == id }),
               locked.contains(s.vaultId) {
                reschedSchedId = nil
            }
            if let id = reschedRemId?.id,
               let r = model.entryReminders.reminders.first(where: { $0.id == id }),
               locked.contains(r.vaultId) {
                reschedRemId = nil
            }
        }
        .sheet(item: $editingSchedId) { target in
            if let s = model.entryReminders.scheduled.first(where: { $0.id == target.id }),
               !model.lockedVaults.contains(s.vaultId),
               let c = EntryReminders.decodeScheduledCard(keyring: model.repo.keyring, item: s, locked: false) {
                let v = model.vault(s.vaultId)
                ScheduledEntrySheet(
                    item: s,
                    card: c,
                    busy: false,
                    canRemindEveryone: EntryReminders.canRemindEveryone(v),
                    onSaveCard: { next in
                        let liveSendAt = model.entryReminders.scheduled.first(where: { $0.id == s.id })?.sendAt ?? s.sendAt
                        _ = try await model.entryReminders.editScheduled(
                            id: s.id,
                            vaultId: s.vaultId,
                            payload: next.payload,
                            currentSendAt: liveSendAt,
                            model: model
                        )
                        model.say("Scheduled message updated")
                    },
                    onReschedulePick: { pick in
                        _ = try await model.entryReminders.editScheduled(
                            id: s.id,
                            vaultId: s.vaultId,
                            sendAt: pick.at,
                            remind: pick.remind,
                            remindScope: pick.scope,
                            model: model
                        )
                        model.say("Rescheduled · \(EntryReminders.formatReminderTime(pick.at))")
                    },
                    onSendNow: {
                        do {
                            _ = try await model.entryReminders.sendScheduledNow(id: s.id, model: model)
                            model.say("Sent")
                            return true
                        } catch {
                            model.say(error.localizedDescription)
                            return false
                        }
                    },
                    onCancel: {
                        do {
                            try await model.entryReminders.deleteScheduled(id: s.id, model: model)
                            model.say("Scheduled message cancelled")
                            return true
                        } catch {
                            model.say(error.localizedDescription)
                            return false
                        }
                    },
                    onDismiss: { editingSchedId = nil }
                )
            } else {
                Color.clear.task { editingSchedId = nil }
            }
        }
        .sheet(item: $reschedSchedId) { target in
            if let s = model.entryReminders.scheduled.first(where: { $0.id == target.id }),
               !model.lockedVaults.contains(s.vaultId) {
                let v = model.vault(s.vaultId)
                let decoded = EntryReminders.decodeScheduledCard(keyring: model.repo.keyring, item: s, locked: false)
                let sub = (decoded?.displayTitle.isEmpty == false ? decoded?.displayTitle : nil) ?? EntryReminders.scheduledPayloadPreview(s.payload)
                ReminderDialog(
                    title: "Reschedule message",
                    subtitle: sub,
                    mode: "schedule",
                    initialAt: s.sendAt,
                    initialScope: s.remindScope,
                    initialRemind: s.remind,
                    canRemindEveryone: EntryReminders.canRemindEveryone(v),
                    submitLabel: "Update",
                    onDismiss: { reschedSchedId = nil },
                    onPick: { pick in
                        _ = try await model.entryReminders.editScheduled(id: s.id, vaultId: s.vaultId, sendAt: pick.at, remind: pick.remind, remindScope: pick.scope, model: model)
                        model.say("Rescheduled · \(EntryReminders.formatReminderTime(pick.at))")
                        reschedSchedId = nil
                    }
                )
            } else {
                Color.clear.task { reschedSchedId = nil }
            }
        }
        .sheet(item: $reschedRemId) { target in
            if let r = model.entryReminders.reminders.first(where: { $0.id == target.id }),
               !model.lockedVaults.contains(r.vaultId) {
                let v = model.vault(r.vaultId)
                let sub = (model.card(r.cardId)?.displayTitle.isEmpty == false ? model.card(r.cardId)?.displayTitle : nil) ?? (r.title.isEmpty ? nil : r.title)
                ReminderDialog(
                    title: "Edit reminder",
                    subtitle: sub,
                    mode: "remind",
                    initialAt: r.remindAt,
                    initialScope: r.scope,
                    canRemindEveryone: EntryReminders.canRemindEveryone(v),
                    onDismiss: { reschedRemId = nil },
                    onPick: { pick in
                        _ = try await model.entryReminders.rescheduleReminder(id: r.id, remindAt: pick.at, scope: pick.scope, model: model)
                        Reminders.saySet("Reminder updated · \(EntryReminders.formatReminderTime(pick.at))", model: model)
                        reschedRemId = nil
                    },
                    onClear: {
                        try await model.entryReminders.deleteReminder(id: r.id, model: model)
                        model.say("Reminder cleared")
                        reschedRemId = nil
                    }
                )
            } else {
                Color.clear.task { reschedRemId = nil }
            }
        }
    }
}
