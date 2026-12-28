import NotesKit
import SwiftUI
import UserNotifications
#if os(iOS)
import BackgroundTasks
#endif

/// Due-date reminders on this device, as the web app's: an open todo with a due date (not waiting, archived or a
/// template) reminds at its time less the lead, or for a date alone at the time picked. The web sends them by push from
/// the server; here the device schedules them itself, which works offline and for encrypted vaults alike.
@MainActor
enum Reminders {
    nonisolated static let onKey = "remindersOn"
    static let atKey = "remindAt"
    static let leadKey = "remindLead"
    /// The system keeps at most 64 waiting; the soonest go first.
    static let most = 60

    static var on: Bool { UserDefaults.standard.bool(forKey: onKey) }

    /// A notification in a few seconds, to see that reminders reach this device, as the web's Send a test.
    static func test() {
        let content = UNMutableNotificationContent()
        content.title = "Test reminder"
        content.body = "Reminders reach this device."
        content.sound = .default
        let request = UNNotificationRequest(identifier: "test-\(UUID().uuidString)", content: content, trigger: UNTimeIntervalNotificationTrigger(timeInterval: 3, repeats: false))
        UNUserNotificationCenter.current().add(request)
    }

    /// Says a reminder was set, and offers to turn notifications on while this device wouldn't show it.
    static func saySet(_ message: String, model: AppModel) {
        model.say(message)
        guard let said = model.toast?.id else { return }
        Task {
            guard await !reach(), model.toast?.id == said else { return }
            model.toast = Toast(message: "\(message). Notifications are off on this device.", undo: false, action: .init(name: "Turn on") { [weak model] in
                guard let model else { return }
                Task { await turnOnAndSay(model: model) }
            })
        }
    }

    /// Whether a notification would show here: turned on in the app, and still allowed by the system.
    private static func reach() async -> Bool {
        guard on else { return false }
        return await UNUserNotificationCenter.current().notificationSettings().authorizationStatus != .denied
    }

    static func turnOnAndSay(model: AppModel) async {
        guard await turnOn() else { return model.say("Notifications are off for this app. Turn them on in Settings.") }
        reschedule(
            model.index, vaults: model.vaults, locked: model.lockedVaults, entryReminders: model.entryReminders.reminders,
            entryRemindersLoaded: model.entryReminders.loaded, clockOffsetMs: model.entryReminders.clockOffsetMs, accountId: model.accountId
        )
        model.say("Reminders are on on this device")
    }

    static func turnOn() async -> Bool {
        let granted = (try? await UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound, .badge])) ?? false
        UserDefaults.standard.set(granted, forKey: onKey)
        return granted
    }

    /// When a todo reminds, or nil.
    static func fireAt(_ card: Card) -> Date? {
        guard card.type == .todo, !card.isDone, !card.waiting, !card.archived, !card.template, let due = card.due, let day = DateKey.date(due) else { return nil }
        let at = UserDefaults.standard.string(forKey: atKey) ?? "09:00"
        let time = card.dueTime ?? at
        let parts = time.split(separator: ":").compactMap { Int($0) }
        guard parts.count == 2, var date = Calendar.current.date(bySettingHour: parts[0], minute: parts[1], second: 0, of: day) else { return nil }
        if card.dueTime != nil { date.addTimeInterval(-Double(UserDefaults.standard.integer(forKey: leadKey)) * 60) }
        return date
    }

    /// What's scheduled now; nil until this launch first schedules, so what an earlier launch left is cleared too.
    private static var scheduled: String?
    private static var rescheduleTask: Task<Void, Never>?

    /// Whether an already-pending `due:` notification for a currently locked vault should be preserved.
    /// Hidden spaces, unmasked (plaintext) notifications, and notifications from another account are never preserved.
    nonisolated static func shouldPreservePending(
        userInfo: [AnyHashable: Any],
        locked: Set<String>,
        hiddenVaultIds: Set<String>,
        accountId: String = ""
    ) -> Bool {
        if !accountId.isEmpty {
            guard (userInfo["accountId"] as? String) == accountId else { return false }
        }
        let vid = (userInfo["reminderVaultId"] as? String) ?? (userInfo["vaultId"] as? String)
        let alreadyMasked = userInfo["isPrivate"] as? Bool == true
        let wasHidden = (userInfo["isHidden"] as? Bool == true) || (vid.map { hiddenVaultIds.contains($0) } ?? false)
        guard let vid, locked.contains(vid), alreadyMasked, !wasHidden else { return false }
        return true
    }

    /// Identifier prefixes managed by the local reminder scheduler (`due:` todos + `erem:` entry reminders).
    nonisolated static func isManagedReminderId(_ id: String) -> Bool {
        id.hasPrefix("due:") || id.hasPrefix(EntryReminders.localNotificationPrefix)
    }

    /// Cancels all pending/delivered `due:` and `erem:` notifications and resets scheduling state (called on account switch & sign-out).
    static func clearAll() {
        scheduled = nil
        rescheduleTask?.cancel()
        rescheduleTask = Task {
            let center = UNUserNotificationCenter.current()
            let pending = await center.pendingNotificationRequests()
            guard !Task.isCancelled else { return }
            let managedIds = pending.filter { Self.isManagedReminderId($0.identifier) }.map(\.identifier)
            if !managedIds.isEmpty { center.removePendingNotificationRequests(withIdentifiers: managedIds) }
        }
        // Clear previously delivered `due:` / `erem:` notifications in a detached-from-reschedule task so an immediate
        // `reschedule(...)` for the new account never cancels clearing the old account's delivered notifications.
        Task {
            let center = UNUserNotificationCenter.current()
            let delivered = await center.deliveredNotifications()
            let deliveredManagedIds = delivered.map(\.request.identifier).filter { Self.isManagedReminderId($0) }
            if !deliveredManagedIds.isEmpty { center.removeDeliveredNotifications(withIdentifiers: deliveredManagedIds) }
        }
    }

    /// Immediately removes pending & delivered `erem:<id>` notifications for completed or deleted entry reminders.
    static func cancelEntryReminders(ids: [String]) {
        let identifiers = ids.map { "\(EntryReminders.localNotificationPrefix)\($0)" }
        guard !identifiers.isEmpty else { return }
        let center = UNUserNotificationCenter.current()
        center.removePendingNotificationRequests(withIdentifiers: identifiers)
        center.removeDeliveredNotifications(withIdentifiers: identifiers)
    }

    /// Removes already-delivered managed (`due:` / `erem:`) banners belonging to vaults that were just locked,
    /// so plaintext reminder previews never linger in Notification Center after locking a space.
    static func clearDeliveredForVaults(_ vaultIds: Set<String>) {
        guard !vaultIds.isEmpty else { return }
        Task {
            let center = UNUserNotificationCenter.current()
            let delivered = await center.deliveredNotifications()
            let matching = delivered.compactMap { note -> String? in
                let id = note.request.identifier
                guard Self.isManagedReminderId(id) else { return nil }
                let info = note.request.content.userInfo
                let vid = (info["reminderVaultId"] as? String) ?? (info["vaultId"] as? String)
                guard let vid, vaultIds.contains(vid) else { return nil }
                return id
            }
            if !matching.isEmpty {
                center.removeDeliveredNotifications(withIdentifiers: matching)
            }
        }
    }

    /// Schedules the soonest Todo due-date (`due:`) and Entry Reminder (`erem:`) notifications within the shared
    /// `most` (60) pending cap, masking private/locked/encrypted spaces, suppressing locked hidden vaults and
    /// view-once/expired cards, and preserving already-masked locked-vault pending notifications.
    static func reschedule(
        _ index: CardIndex,
        vaults: [Vault] = [],
        locked: Set<String> = [],
        entryReminders: [EntryReminderItem] = [],
        entryRemindersLoaded: Bool = true,
        clockOffsetMs: Int64 = 0,
        accountId: String = ""
    ) {
        let now = Date()
        let nowMs = Int64(now.timeIntervalSince1970 * 1000)
        let privateVaultIds = Set(vaults.filter { $0.isPrivate || $0.isEncrypted || $0.pin != nil || $0.members_need_pin == true }.map(\.id))
        let hiddenVaultIds = Set(vaults.filter(\.hidden).map(\.id))
        let withheldVaultIds = Set(vaults.filter(\.isWithheld).map(\.id))
        let enabled = on
        let soonTodos = enabled
            ? Array(index.todos
                .filter { !(hiddenVaultIds.contains($0.vaultId) && locked.contains($0.vaultId)) }
                .compactMap { card in fireAt(card).map { (card, $0) } }
                .filter { $0.1 > now }
                .sorted { $0.1 < $1.1 }
                .prefix(most))
            : []
        let plannedEntries = enabled
            ? Array(EntryReminders.planLocalNotifications(
                reminders: entryReminders,
                cardsById: index.byId,
                vaults: vaults,
                lockedVaults: locked,
                nowMs: nowMs,
                clockOffsetMs: clockOffsetMs
            ).prefix(most))
            : []
        let unloadedCardSig: [String] = entryRemindersLoaded
            ? []
            : ["uc:\(index.byId.count):\(index.byId.values.filter { $0.deleted || $0.viewOnce }.count)"]
        let signature = ([enabled ? "1" : "0", "acc:\(accountId)"]
            + soonTodos.map { "d:\($0.0.id)|\(privateVaultIds.contains($0.0.vaultId) ? "p" : $0.0.title)|\($0.1.timeIntervalSince1970)" }
            + plannedEntries.map { "e:\($0.reminderId)|\($0.isPrivate ? "p" : $0.title)|\($0.body)|\($0.fireAtMs / 1000)" }
            + ["el:\(entryRemindersLoaded ? "1" : "0")"]
            + unloadedCardSig
            + locked.sorted()
            + privateVaultIds.sorted().map { "p:\($0)" }
            + withheldVaultIds.sorted().map { "w:\($0)" }
            + hiddenVaultIds.sorted().map { "h:\($0)" }).joined(separator: ",")
        guard signature != scheduled else { return }
        scheduled = signature
        rescheduleTask?.cancel()
        rescheduleTask = Task {
            let center = UNUserNotificationCenter.current()
            let pending = await center.pendingNotificationRequests()
            guard !Task.isCancelled else { return }

            var stale: [String] = []
            var preserved: [(id: String, date: Date)] = []
            var freshIds = Set(soonTodos.map { "due:\($0.0.id)" })
            for plan in plannedEntries { freshIds.insert(plan.identifier) }
            let vaultById = Dictionary(vaults.map { ($0.id, $0) }, uniquingKeysWith: { _, latest in latest })

            if !enabled {
                stale = pending.filter { Self.isManagedReminderId($0.identifier) }.map(\.identifier)
            } else {
                for req in pending where Self.isManagedReminderId(req.identifier) {
                    guard !freshIds.contains(req.identifier),
                          let fire = (req.trigger as? UNCalendarNotificationTrigger)?.nextTriggerDate(),
                          fire > now else {
                        stale.append(req.identifier)
                        continue
                    }
                    let info = req.content.userInfo
                    if req.identifier.hasPrefix("due:") {
                        if !locked.isEmpty,
                           Self.shouldPreservePending(userInfo: info, locked: locked, hiddenVaultIds: hiddenVaultIds, accountId: accountId) {
                            preserved.append((id: req.identifier, date: fire))
                        } else {
                            stale.append(req.identifier)
                        }
                    } else if !entryRemindersLoaded {
                        // Offline / cold-start before server entryReminders load: preserve safe existing `erem:` requests.
                        let accMatches = !accountId.isEmpty && (info["accountId"] as? String) == accountId
                        let vid = (info["reminderVaultId"] as? String) ?? (info["vaultId"] as? String)
                        guard accMatches,
                              let vid,
                              let vault = vaultById[vid],
                              !vault.isWithheld,
                              !(hiddenVaultIds.contains(vid) && locked.contains(vid)) else {
                            stale.append(req.identifier)
                            continue
                        }
                        let mustBeMasked = locked.contains(vid) || privateVaultIds.contains(vid) || hiddenVaultIds.contains(vid)
                        if mustBeMasked && (info["isPrivate"] as? Bool) != true {
                            stale.append(req.identifier)
                            continue
                        }
                        if let cid = info["cardId"] as? String {
                            if let card = index.byId[cid] {
                                let fireMs = Int64(fire.timeIntervalSince1970 * 1000)
                                if card.deleted || card.viewOnce || card.isExpired(chat: vault.chat, now: max(nowMs, fireMs)) {
                                    stale.append(req.identifier)
                                    continue
                                }
                            } else if !locked.contains(vid) && !index.byId.isEmpty {
                                stale.append(req.identifier)
                                continue
                            }
                        }
                        preserved.append((id: req.identifier, date: fire))
                    } else {
                        stale.append(req.identifier)
                    }
                }
            }

            // Enforce the global `most` (60) cap across preserved locked reminders, due todos, and entry reminders
            // so iOS's 64-pending-notification hard limit is never exceeded.
            enum Slot {
                case preserved(id: String, date: Date)
                case freshTodo(card: Card, date: Date)
                case freshEntry(plan: EntryReminders.LocalNotificationPlan, date: Date)
                var date: Date {
                    switch self {
                    case .preserved(_, let d): d
                    case .freshTodo(_, let d): d
                    case .freshEntry(_, let d): d
                    }
                }
            }
            let ranked: [Slot] = enabled
                ? Array((preserved.map { Slot.preserved(id: $0.id, date: $0.date) }
                    + soonTodos.map { Slot.freshTodo(card: $0.0, date: $0.1) }
                    + plannedEntries.map { Slot.freshEntry(plan: $0, date: Date(timeIntervalSince1970: Double($0.fireAtMs) / 1000.0)) })
                    .sorted { $0.date < $1.date }
                    .prefix(most))
                : []
            let keptPreservedIds = Set(ranked.compactMap { slot -> String? in
                if case .preserved(let id, _) = slot { return id }
                return nil
            })
            for p in preserved where !keptPreservedIds.contains(p.id) {
                stale.append(p.id)
            }
            if !stale.isEmpty {
                center.removePendingNotificationRequests(withIdentifiers: stale)
            }
            guard enabled, !Task.isCancelled else { return }
            for slot in ranked {
                guard !Task.isCancelled else { return }
                switch slot {
                case .preserved:
                    continue
                case .freshTodo(let card, let at):
                    let isPrivate = privateVaultIds.contains(card.vaultId)
                    let isHidden = hiddenVaultIds.contains(card.vaultId)
                    let content = UNMutableNotificationContent()
                    content.title = isPrivate ? "Private reminder" : (card.title.trimmingCharacters(in: .whitespaces).isEmpty ? "Todo" : card.title)
                    content.body = isPrivate ? "Due reminder" : (card.dueTime.map { "Due at \(TimeKey.format($0))" } ?? "Due today")
                    content.sound = .default
                    var info: [AnyHashable: Any] = ["reminderVaultId": card.vaultId, "isPrivate": isPrivate, "isHidden": isHidden]
                    if !accountId.isEmpty { info["accountId"] = accountId }
                    if !isHidden && !isPrivate { info["cardId"] = card.id }
                    content.userInfo = info
                    content.threadIdentifier = "due"
                    let parts = Calendar.current.dateComponents([.year, .month, .day, .hour, .minute], from: at)
                    try? await center.add(UNNotificationRequest(identifier: "due:\(card.id)", content: content, trigger: UNCalendarNotificationTrigger(dateMatching: parts, repeats: false)))
                case .freshEntry(let plan, let at):
                    let content = UNMutableNotificationContent()
                    content.title = plan.title
                    content.body = plan.body
                    content.sound = .default
                    var info: [AnyHashable: Any] = ["reminderVaultId": plan.vaultId, "isPrivate": plan.isPrivate, "isHidden": plan.isHidden]
                    if !accountId.isEmpty { info["accountId"] = accountId }
                    if plan.includeCardId { info["cardId"] = plan.cardId }
                    content.userInfo = info
                    content.threadIdentifier = "erem"
                    let parts = Calendar.current.dateComponents([.year, .month, .day, .hour, .minute, .second], from: at)
                    try? await center.add(UNNotificationRequest(identifier: plan.identifier, content: content, trigger: UNCalendarNotificationTrigger(dateMatching: parts, repeats: false)))
                }
            }
        }
    }

    /// Fires a local OS notification for a newly received shared-vault message or reply.
    static func notifyMessage(vault: Vault, locked: Bool = false, sender: String?, body: String, isReply: Bool) {
        let content = UNMutableNotificationContent()
        let isPrivate = vault.isPrivate || vault.isEncrypted
        let titleBase: String
        if vault.hidden {
            titleBase = "Notes"
        } else if locked || isPrivate {
            titleBase = vault.resolveLockedDisplay(locked: true).name
        } else {
            titleBase = vault.name
        }
        content.title = (isReply && !isPrivate) ? "\(titleBase) · Reply" : titleBase
        if !isPrivate, let sender, !sender.isEmpty {
            content.body = "\(sender): \(body)"
        } else {
            content.body = body
        }
        content.sound = .default
        if !vault.hidden {
            content.userInfo = ["vaultId": vault.id]
        }
        content.threadIdentifier = vault.hidden ? "chat:private" : "chat:\(vault.id)"
        let request = UNNotificationRequest(identifier: "chat:\(vault.hidden ? "private" : vault.id):\(UUID().uuidString)", content: content, trigger: nil)
        UNUserNotificationCenter.current().add(request)
    }
}

/// Opens the entry or shared vault a notification is about when it's pressed.
final class ReminderDelegate: NSObject, UNUserNotificationCenterDelegate, @unchecked Sendable {
    static let shared = ReminderDelegate()
    var open: (@MainActor (String) -> Void)?
    var openVault: (@MainActor (String) -> Void)?

    func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse) async {
        let info = response.notification.request.content.userInfo
        if let id = info["cardId"] as? String {
            await MainActor.run { open?(id) }
        } else if let vaultId = info["vaultId"] as? String {
            await MainActor.run { openVault?(vaultId) }
        }
    }

    func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification) async -> UNNotificationPresentationOptions {
        [.banner, .sound]
    }
}

struct RemindersSettings: View {
    @Environment(AppModel.self) private var model
    @AppStorage(Reminders.onKey) private var on = false
    @AppStorage(Reminders.atKey) private var at = "09:00"
    @AppStorage(Reminders.leadKey) private var lead = 0

    var body: some View {
        Section {
            Text("Notifications on this device for due todos and new messages or replies in shared spaces (configure mute, throttle, and quiet hours per shared space). Waiting todos don't remind. This is set for each device.")
                .foregroundStyle(Theme.muted)
            HStack {
                Text("This device")
                Spacer()
                if on {
                    Button("Send a test") { Reminders.test(); model.say("Sent a test reminder") }.buttonStyle(.borderless)
                    Button("Turn off") {
                        on = false
                        Reminders.reschedule(model.index, vaults: model.vaults, locked: model.lockedVaults, entryReminders: model.entryReminders.reminders, entryRemindersLoaded: model.entryReminders.loaded, clockOffsetMs: model.entryReminders.clockOffsetMs, accountId: model.accountId)
                        model.say("Reminders are off on this device")
                    }
                    .buttonStyle(.bordered)
                } else {
                    Button("Turn on reminders") {
                        Task { await Reminders.turnOnAndSay(model: model) }
                    }
                    .prominentOnAccent()
                }
            }
            Picker("Todos with a time", selection: Binding(get: { lead }, set: { lead = $0; Reminders.reschedule(model.index, vaults: model.vaults, locked: model.lockedVaults, entryReminders: model.entryReminders.reminders, entryRemindersLoaded: model.entryReminders.loaded, clockOffsetMs: model.entryReminders.clockOffsetMs, accountId: model.accountId) })) {
                Text("At the due time").tag(0)
                Text("5 minutes before").tag(5)
                Text("10 minutes before").tag(10)
                Text("15 minutes before").tag(15)
                Text("30 minutes before").tag(30)
                Text("1 hour before").tag(60)
                Text("2 hours before").tag(120)
            }
            DatePicker("Todos with only a date", selection: Binding(get: { DuePicker.date(at) }, set: { at = TimeKey.of($0); Reminders.reschedule(model.index, vaults: model.vaults, locked: model.lockedVaults, entryReminders: model.entryReminders.reminders, entryRemindersLoaded: model.entryReminders.loaded, clockOffsetMs: model.entryReminders.clockOffsetMs, accountId: model.accountId) }), displayedComponents: .hourAndMinute)
        } header: {
            Text("Reminders & notifications")
        }
    }
}

/// Per-member notification controls for a shared vault (mode, temporary mute, throttle, quiet hours).
struct VaultNotifySection: View {
    let vault: Vault

    var body: some View {
        Section("Notifications") {
            VaultNotifyRows(vault: vault)
        }
    }
}

/// Notification rows for a shared space, placed inside its "Just for you" section.
struct VaultNotifyRows: View {
    @Environment(AppModel.self) private var model
    let vault: Vault

    private static let dayNames = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"]

    private var current: VaultNotify { vault.notify ?? VaultNotify() }
    private var effectiveMode: NotifyMode { current.effectiveMode(model.notifyDefault) }
    private var nowMs: Int64 { Int64(Date().timeIntervalSince1970 * 1000) }
    private var tempMuted: Bool { (current.mutedUntil ?? 0) > nowMs }

    var body: some View {
        Picker("Notifications", selection: Binding(
            get: { current.mode?.rawValue ?? "default" },
            set: { nextRaw in
                var next = current
                let nextMode = NotifyMode(rawValue: nextRaw)
                next.mode = nextMode
                if nextMode == .off { next.mutedUntil = nil }
                save(next)
            }
        )) {
            Text("Default (\(model.notifyDefault.label))").tag("default")
            Text("All messages").tag(NotifyMode.all.rawValue)
            if !vault.isEncrypted {
                Text("Replies to me").tag(NotifyMode.replies.rawValue)
            }
            Text("Off").tag(NotifyMode.off.rawValue)
        }

        if vault.isEncrypted {
            Text("End-to-end encrypted spaces notify without revealing message text, so replies-only isn't available.")
                .font(.caption)
                .foregroundStyle(Theme.muted)
        }

        if effectiveMode != .off {
            VStack(alignment: .leading, spacing: 8) {
                HStack {
                    Text("Silence temporarily")
                    Spacer()
                    if tempMuted, let until = current.mutedUntil {
                        let target = Date(timeIntervalSince1970: Double(until) / 1000)
                        Text("Until \(target.formatted(date: Calendar.current.isDateInToday(target) ? .omitted : .abbreviated, time: .shortened))")
                            .font(.caption)
                            .foregroundStyle(Theme.muted)
                        Button("Unmute") {
                            var next = current
                            next.mutedUntil = nil
                            save(next, toast: "Notifications unmuted")
                        }
                        .buttonStyle(.borderless)
                    }
                }
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 6) {
                        ForEach(VaultNotify.muteDurations, id: \.label) { item in
                            Button(item.label) {
                                var next = current
                                next.mutedUntil = Int64(Date().timeIntervalSince1970 * 1000) + item.ms
                                save(next, toast: "Muted for \(item.label)")
                            }
                            .buttonStyle(.bordered)
                            .controlSize(.small)
                        }
                    }
                }
            }

            Picker("Throttle", selection: Binding(
                get: { current.throttleSeconds ?? 0 },
                set: { sec in
                    var next = current
                    next.throttleSeconds = sec > 0 ? sec : nil
                    save(next)
                }
            )) {
                ForEach(VaultNotify.throttleOptions, id: \.seconds) { option in
                    Text(option.label).tag(option.seconds)
                }
            }

            Toggle("Scheduled quiet hours", isOn: Binding(
                get: { current.quiet != nil },
                set: { on in
                    var next = current
                    next.quiet = on ? QuietSchedule(start: "22:00", end: "08:00") : nil
                    next.timeZone = on ? TimeZone.current.identifier : nil
                    save(next)
                }
            ))

            if let quiet = current.quiet {
                DatePicker("From", selection: Binding(
                    get: { DuePicker.date(quiet.start) },
                    set: { d in updateQuiet(start: TimeKey.of(d), end: quiet.end, days: quiet.days) }
                ), displayedComponents: .hourAndMinute)

                DatePicker("To", selection: Binding(
                    get: { DuePicker.date(quiet.end) },
                    set: { d in updateQuiet(start: quiet.start, end: TimeKey.of(d), days: quiet.days) }
                ), displayedComponents: .hourAndMinute)

                VStack(alignment: .leading, spacing: 6) {
                    HStack(spacing: 4) {
                        ForEach(0..<7, id: \.self) { day in
                            let selected = quiet.days?.contains(day) == true
                            let everyDay = quiet.days == nil || quiet.days?.isEmpty == true
                            Button {
                                toggleDay(day, quiet: quiet)
                            } label: {
                                Text(Self.dayNames[day])
                                    .font(.caption.weight(selected ? .semibold : .regular))
                                    .frame(maxWidth: .infinity)
                                    .padding(.vertical, 5)
                                    .background(selected ? Theme.accent : everyDay ? Theme.accent.opacity(0.14) : Color.secondary.opacity(0.12))
                                    .foregroundStyle(selected ? Theme.onAccent : everyDay ? Theme.accent : Color.primary)
                                    .clipShape(Capsule())
                            }
                            .buttonStyle(.plain)
                            .accessibilityLabel(Calendar.current.weekdaySymbols.indices.contains(day) ? Calendar.current.weekdaySymbols[day] : Self.dayNames[day])
                            .accessibilityAddTraits(selected ? .isSelected : [])
                        }
                    }
                    Text("\(quiet.days?.isEmpty == false ? "Selected days only" : "Every day") · \(current.timeZone ?? TimeZone.current.identifier)")
                        .font(.caption)
                        .foregroundStyle(Theme.muted)
                }
            }
        }
    }

    private func updateQuiet(start: String, end: String, days: [Int]?) {
        var next = current
        next.quiet = QuietSchedule(start: start, end: end, days: days)
        next.timeZone = TimeZone.current.identifier
        save(next)
    }

    private func toggleDay(_ day: Int, quiet: QuietSchedule) {
        var set = Set(quiet.days ?? [])
        if set.contains(day) { set.remove(day) } else { set.insert(day) }
        let days = set.isEmpty || set.count == 7 ? nil : Array(set).sorted()
        updateQuiet(start: quiet.start, end: quiet.end, days: days)
    }

    private func save(_ next: VaultNotify, toast: String? = nil) {
        let normalized = next.normalized
        Task {
            do {
                _ = try await model.repo.updateVaultLocal(id: vault.id, changes: VaultChanges(notify: .some(normalized)))
                model.sync?.schedule(after: 0)
                if let toast { model.say(toast) }
            } catch {
                model.say("That change couldn't be saved.")
            }
        }
    }
}

/// Sheet presentation of `VaultNotifySection` opened from a shared vault's toolbar bell button.
struct VaultNotifySheet: View {
    @Environment(\.dismiss) private var dismiss
    @Environment(AppModel.self) private var model
    let vaultId: String

    var body: some View {
        NavigationStack {
            if let vault = model.vault(vaultId) {
                Form {
                    VaultNotifySection(vault: vault)
                }
                .formStyle(.grouped)
                .navigationTitle("Notifications · \(vault.name)")
                .toolbar {
                    ToolbarItem(placement: .confirmationAction) {
                        Button("Done") { dismiss() }
                    }
                }
            } else {
                ContentUnavailableView("Space not found", systemImage: "bell.slash")
            }
        }
        #if os(macOS)
        .frame(minWidth: 420, minHeight: 380)
        #endif
    }
}

#if os(iOS)
/// A sync now and then with the app in the background, while reminders are on, so a todo given a time on another
/// device still reminds here; the web gets this from the server's pushes. iOS decides when it runs.
enum BackgroundSync {
    static let id = "dev.notesapp.notes.sync"

    static func plan() {
        guard UserDefaults.standard.bool(forKey: Reminders.onKey) else { return BGTaskScheduler.shared.cancel(taskRequestWithIdentifier: id) }
        let request = BGAppRefreshTaskRequest(identifier: id)
        request.earliestBeginDate = .now.addingTimeInterval(30 * 60)
        try? BGTaskScheduler.shared.submit(request)
    }
}

extension AppModel {
    /// Pulls what changed and sets this device's reminders again.
    func syncInBackground() async {
        await waitForAccountReady()
        await sync?.sync()
        await refresh()
    }
}
#endif
