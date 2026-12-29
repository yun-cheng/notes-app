import Foundation
import NotesKit
import Observation

/// Holds active server-backed entry reminders & scheduled messages for the signed-in account,
/// runs a server-clock-adjusted due watcher, and exposes CRUD + "Schedule for later" operations.
@MainActor
@Observable
final class EntryRemindersState {
    private(set) var reminders: [EntryReminderItem] = []
    private(set) var scheduled: [ScheduledCardItem] = []
    private(set) var loaded = false

    @ObservationIgnored private(set) var clockOffsetMs: Int64 = 0
    @ObservationIgnored private var generation: Int = 0
    @ObservationIgnored private var active: Bool = true
    @ObservationIgnored private var refreshAgain: Bool = false
    @ObservationIgnored private var refreshTask: Task<Void, Never>?
    @ObservationIgnored private var watcherTask: Task<Void, Never>?
    /// Saying what's due, once the server has cleared it. A refresh meanwhile starts the watcher afresh, but not this: cut
    /// short, it would never be said.
    @ObservationIgnored private var fireTask: Task<Void, Never>?
    @ObservationIgnored private var firedIds: Set<String> = []
    @ObservationIgnored private var retryAfter: [String: Int64] = [:]
    @ObservationIgnored private var retryAttempt: [String: Int] = [:]

    func reset() {
        generation += 1
        refreshAgain = false
        refreshTask?.cancel()
        refreshTask = nil
        watcherTask?.cancel()
        watcherTask = nil
        fireTask?.cancel()
        fireTask = nil
        clockOffsetMs = 0
        firedIds.removeAll()
        retryAfter.removeAll()
        retryAttempt.removeAll()
        reminders = []
        scheduled = []
        loaded = false
    }

    func setActive(_ isForeground: Bool, model: AppModel) {
        guard active != isForeground else { return }
        active = isForeground
        if active {
            armWatcher(model: model)
        } else {
            watcherTask?.cancel()
            watcherTask = nil
        }
    }

    func pendingScheduledVaultIds() -> Set<String> {
        Set(scheduled.map(\.vaultId))
    }

    /// Syncs `UNUserNotificationCenter` local notifications (`erem:<id>`) alongside Todo due dates.
    private func syncLocalNotifications(model: AppModel) {
        Reminders.reschedule(
            model.index,
            vaults: model.vaults,
            locked: model.lockedVaults,
            entryReminders: reminders,
            entryRemindersLoaded: loaded,
            clockOffsetMs: clockOffsetMs,
            accountId: model.accountId
        )
    }

    /// Drops reminders for cards known deleted locally so badges/rows disappear immediately on trash.
    func pruneDeletedCards(_ byId: [String: Card], model: AppModel) {
        guard !reminders.isEmpty else { return }
        let removedIds = reminders.filter { byId[$0.cardId]?.deleted == true }.map(\.id)
        let next = reminders.filter { byId[$0.cardId]?.deleted != true }
        if next.count != reminders.count {
            reminders = next
            Reminders.cancelEntryReminders(ids: removedIds)
            syncLocalNotifications(model: model)
            armWatcher(model: model)
        }
    }

    /// Drops reminders and scheduled cards belonging to a deleted space immediately.
    func pruneVault(_ vaultId: String, model: AppModel) {
        let removedIds = reminders.filter { $0.vaultId == vaultId }.map(\.id)
        let nextRem = reminders.filter { $0.vaultId != vaultId }
        let nextSched = scheduled.filter { $0.vaultId != vaultId }
        if nextRem.count != reminders.count || nextSched.count != scheduled.count {
            reminders = nextRem
            scheduled = nextSched
            Reminders.cancelEntryReminders(ids: removedIds)
            syncLocalNotifications(model: model)
            armWatcher(model: model)
        }
    }

    func remindersForCard(_ cardId: String) -> [EntryReminderItem] {
        reminders.filter { $0.cardId == cardId }
    }

    func countsForVault(_ vaultId: String?, model: AppModel) -> VaultScheduleCounts {
        guard let vaultId else { return VaultScheduleCounts() }
        if let v = model.vault(vaultId), v.hidden && model.lockedVaults.contains(v.id) {
            return VaultScheduleCounts()
        }
        let rCount = reminders.filter { $0.vaultId == vaultId }.count
        let sCount = scheduled.filter { $0.vaultId == vaultId }.count
        return VaultScheduleCounts(reminders: rCount, scheduled: sCount)
    }

    func visibleUpcomingCount(model: AppModel) -> Int {
        let locked = model.lockedVaults
        let rCount = reminders.filter { r in
            guard let v = model.vault(r.vaultId) else { return true }
            return !(v.hidden && locked.contains(v.id))
        }.count
        let sCount = scheduled.filter { s in
            guard let v = model.vault(s.vaultId) else { return true }
            return !(v.hidden && locked.contains(v.id))
        }.count
        return rCount + sCount
    }

    func refresh(model: AppModel) {
        guard !model.accountId.isEmpty, model.phase == .signedIn else { return }
        if let existing = refreshTask, !existing.isCancelled {
            refreshAgain = true
            return
        }
        let myGen = generation
        refreshTask = Task { [weak self, weak model] in
            defer {
                if self?.generation == myGen {
                    self?.refreshTask = nil
                }
            }
            guard let self, let model else { return }
            repeat {
                self.refreshAgain = false
                let api = model.api
                do {
                    let res = try await api.entryReminders()
                    guard myGen == self.generation else { return }
                    if res.serverNow > 0 {
                        self.clockOffsetMs = res.serverNow - Self.nowMs()
                    }
                    let byId = model.index.byId
                    let nextRem = res.reminders
                        .filter { byId[$0.cardId]?.deleted != true }
                        .sorted { $0.remindAt < $1.remindAt }
                    let nextSched = res.scheduled.sorted { $0.sendAt < $1.sendAt }
                    var alive = Set<String>()
                    for r in nextRem { alive.insert(r.id) }
                    for s in nextSched { alive.insert(s.id) }
                    self.retryAfter = self.retryAfter.filter { alive.contains($0.key) }
                    self.retryAttempt = self.retryAttempt.filter { alive.contains($0.key) }
                    self.reminders = nextRem
                    self.scheduled = nextSched
                    self.loaded = true
                    self.syncLocalNotifications(model: model)
                    self.armWatcher(model: model)
                } catch {
                    // Offline or transient error: keep current snapshot.
                    break
                }
            } while self.refreshAgain && myGen == self.generation && !model.accountId.isEmpty && model.phase == .signedIn
        }
    }

    private static func nowMs() -> Int64 {
        Int64(Date().timeIntervalSince1970 * 1000)
    }

    private func serverNowMs() -> Int64 {
        Self.nowMs() + clockOffsetMs
    }

    private func armWatcher(model: AppModel) {
        watcherTask?.cancel()
        watcherTask = nil
        guard active, (!reminders.isEmpty || !scheduled.isEmpty) else { return }
        let myGen = generation
        watcherTask = Task { [weak self, weak model] in
            while !Task.isCancelled {
                guard let self, let model, myGen == self.generation, self.active else { return }
                let now = self.serverNowMs()
                var nextWakeAt = Int64.max
                var dueAny = false

                for r in self.reminders {
                    if self.firedIds.contains(r.id) { continue }
                    let at = max(r.remindAt, self.retryAfter[r.id] ?? 0)
                    if at <= now { dueAny = true }
                    else if at < nextWakeAt { nextWakeAt = at }
                }
                for s in self.scheduled {
                    let at = max(s.sendAt, self.retryAfter[s.id] ?? 0)
                    if at <= now { dueAny = true }
                    else if at < nextWakeAt { nextWakeAt = at }
                }

                if dueAny {
                    if self.fireTask == nil {
                        self.fireTask = Task {
                            await self.fireDueItems(myGen: myGen, model: model)
                            if myGen == self.generation { self.fireTask = nil }
                        }
                    }
                    await self.fireTask?.value
                    try? await Task.sleep(for: .milliseconds(1500))
                    continue
                }
                if nextWakeAt == Int64.max { return }
                let waitMs = max(Int64(500), min(Int64(60_000), nextWakeAt - self.serverNowMs()))
                try? await Task.sleep(for: .milliseconds(Int(waitMs)))
            }
        }
    }

    private func backoffIds(_ ids: [String]) {
        let now = serverNowMs()
        for id in ids {
            let attempt = (retryAttempt[id] ?? 0) + 1
            retryAttempt[id] = attempt
            let backoff = min(Int64(5 * 60_000), Int64(15_000) * (Int64(1) << min(attempt - 1, 4)))
            retryAfter[id] = now + backoff
        }
    }

    /// Says what's due, with the web's Open and Snooze; several at once are one message.
    private func sayDue(_ due: [(reminder: EntryReminderItem, label: String)], model: AppModel) {
        guard let first = due.first else { return }
        let reminders = due.map(\.reminder)
        func snoozing(_ name: String, _ minutes: Int64) -> Toast.Action {
            .init(name: name) { [weak self, weak model] in
                guard let self, let model else { return }
                self.snooze(reminders, minutes: minutes, model: model)
            }
        }
        if due.count == 1 {
            let open = Toast.Action(name: "Open") { [weak model] in model?.activeWindow?.openEntry = first.reminder.cardId }
            model.toast = Toast(message: "Reminder: \(first.label)", undo: false, choices: [open, snoozing("Snooze 15m", 15), snoozing("Snooze 1h", 60)])
        } else {
            let all = Toast.Action(name: "View all") { [weak model] in model?.activeWindow?.page = .reminders }
            model.toast = Toast(message: "\(due.count) reminders due: \(first.label) (+\(due.count - 1) more)", undo: false, choices: [all, snoozing("Snooze all 15m", 15)])
        }
    }

    /// Reminds this person again in a while: only them, so no one else's reminder moves and a viewer may do it too.
    private func snooze(_ due: [EntryReminderItem], minutes: Int64, model: AppModel) {
        let myGen = generation
        let at = serverNowMs() + minutes * 60_000
        Task { [weak self, weak model] in
            var failed = 0
            for r in due {
                guard let self, let model, myGen == self.generation else { return }
                do {
                    try await self.setReminder(cardId: r.cardId, vaultId: r.vaultId, remindAt: at, title: r.title, model: model)
                } catch {
                    failed += 1
                }
            }
            guard let self, let model, myGen == self.generation else { return }
            let length = minutes >= 60 ? "\(minutes / 60)h" : "\(minutes)m"
            if failed > 0 {
                model.say(due.count == 1 ? "Couldn’t snooze reminder" : "Couldn’t snooze \(failed) of \(due.count) reminders")
            } else {
                model.say(due.count == 1 ? "Snoozed for \(length)" : "Snoozed \(due.count) reminders for \(length)")
            }
        }
    }

    private func fireDueItems(myGen: Int, model: AppModel) async {
        let now = serverNowMs()
        let dueReminders = reminders.filter { r in
            !firedIds.contains(r.id) && r.remindAt <= now && (retryAfter[r.id] ?? 0) <= now
        }
        let dueScheduled = scheduled.filter { s in
            s.sendAt <= now && (retryAfter[s.id] ?? 0) <= now
        }
        guard !dueReminders.isEmpty || !dueScheduled.isEmpty else { return }

        do {
            let res = try await model.api.deliverDueEntryReminders()
            guard myGen == generation else { return }

            if !dueReminders.isEmpty {
                let locked = model.lockedVaults
                var said: [(reminder: EntryReminderItem, label: String)] = []
                for r in dueReminders {
                    firedIds.insert(r.id)
                    retryAfter.removeValue(forKey: r.id)
                    retryAttempt.removeValue(forKey: r.id)
                    let isLocked = locked.contains(r.vaultId)
                    if isLocked && model.vault(r.vaultId)?.hidden == true { continue }
                    // Of a private space even while it's open: the message stays on screen, past the space locking again.
                    let vault = model.vault(r.vaultId)
                    let label: String
                    if isLocked || vault == nil || vault?.isPrivate == true || vault?.isEncrypted == true {
                        label = "Private reminder"
                    } else {
                        let cardTitle = model.card(r.cardId)?.displayTitle.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
                        label = !cardTitle.isEmpty ? cardTitle : (!r.title.isEmpty ? r.title : "Entry reminder")
                    }
                    said.append((r, label))
                }
                sayDue(said, model: model)
                let firedSet = Set(dueReminders.map(\.id))
                reminders.removeAll { firedSet.contains($0.id) }
                Reminders.cancelEntryReminders(ids: Array(firedSet))
                syncLocalNotifications(model: model)
            }

            if !dueScheduled.isEmpty && res.published == 0 {
                // Slow mode or clock skew deferred publish; back off instead of spinning.
                backoffIds(dueScheduled.map(\.id))
            } else {
                for s in dueScheduled {
                    retryAfter.removeValue(forKey: s.id)
                    retryAttempt.removeValue(forKey: s.id)
                }
            }

            if res.published > 0 || res.reminded > 0 {
                refresh(model: model)
                if res.published > 0 {
                    await model.sync?.sync()
                }
            }
        } catch {
            backoffIds(dueReminders.map(\.id) + dueScheduled.map(\.id))
        }
    }

    @discardableResult
    func setReminder(
        cardId: String,
        vaultId: String,
        remindAt: Int64,
        scope: String = "me",
        title: String = "",
        model: AppModel
    ) async throws -> EntryReminderItem {
        let myGen = generation
        let created = try await model.api.createEntryReminder(cardId: cardId, vaultId: vaultId, remindAt: remindAt, scope: scope, title: title)
        guard myGen == generation else { return created }
        firedIds.remove(created.id)
        retryAfter.removeValue(forKey: created.id)
        retryAttempt.removeValue(forKey: created.id)
        reminders = (reminders.filter { $0.id != created.id } + [created]).sorted { $0.remindAt < $1.remindAt }
        syncLocalNotifications(model: model)
        armWatcher(model: model)
        return created
    }

    @discardableResult
    func rescheduleReminder(
        id: String,
        remindAt: Int64? = nil,
        scope: String? = nil,
        model: AppModel
    ) async throws -> EntryReminderItem {
        let myGen = generation
        let updated = try await model.api.updateEntryReminder(id: id, remindAt: remindAt, scope: scope)
        guard myGen == generation else { return updated }
        firedIds.remove(updated.id)
        retryAfter.removeValue(forKey: updated.id)
        retryAttempt.removeValue(forKey: updated.id)
        reminders = reminders.filter { r in
            if r.id == id { return false }
            if r.cardId != updated.cardId { return true }
            if updated.scope == "everyone" && r.scope == "everyone" { return false }
            if updated.scope == "me" && r.scope == "me" && r.userId == updated.userId { return false }
            return true
        } + [updated]
        reminders.sort { $0.remindAt < $1.remindAt }
        syncLocalNotifications(model: model)
        armWatcher(model: model)
        return updated
    }

    func deleteReminder(id: String, model: AppModel) async throws {
        let myGen = generation
        try await model.api.deleteEntryReminder(id: id)
        guard myGen == generation else { return }
        firedIds.remove(id)
        retryAfter.removeValue(forKey: id)
        retryAttempt.removeValue(forKey: id)
        reminders.removeAll { $0.id == id }
        Reminders.cancelEntryReminders(ids: [id])
        syncLocalNotifications(model: model)
        armWatcher(model: model)
    }

    @discardableResult
    func addScheduled(
        vaultId: String,
        sendAt: Int64,
        payload: [String: JSONValue],
        id: String = UUID().uuidString.lowercased(),
        remind: Bool = false,
        remindScope: String = "me",
        model: AppModel
    ) async throws -> ScheduledCardItem {
        guard !vaultId.isEmpty else {
            throw NSError(domain: "NotesApp", code: 400, userInfo: [NSLocalizedDescriptionKey: "Pick a space first"])
        }
        guard !model.lockedVaults.contains(vaultId) else {
            throw NSError(domain: "NotesApp", code: 423, userInfo: [NSLocalizedDescriptionKey: "Unlock this space first"])
        }
        let myGen = generation
        let encoded = try EntryReminders.encodeScheduledPayload(keyring: model.repo.keyring, payload: payload, id: id, vaultId: vaultId, sendAt: sendAt)
        let created = try await model.api.scheduleCard(vaultId: vaultId, sendAt: sendAt, payload: encoded, id: id, remind: remind, remindScope: remindScope)
        guard myGen == generation else { return created }
        retryAfter.removeValue(forKey: created.id)
        retryAttempt.removeValue(forKey: created.id)
        scheduled = (scheduled.filter { $0.id != created.id } + [created]).sorted { $0.sendAt < $1.sendAt }
        armWatcher(model: model)
        return created
    }

    @discardableResult
    func editScheduled(
        id: String,
        vaultId: String,
        sendAt: Int64? = nil,
        payload: [String: JSONValue]? = nil,
        currentSendAt: Int64? = nil,
        remind: Bool? = nil,
        remindScope: String? = nil,
        model: AppModel
    ) async throws -> ScheduledCardItem {
        guard !model.lockedVaults.contains(vaultId) else {
            throw NSError(domain: "NotesApp", code: 423, userInfo: [NSLocalizedDescriptionKey: "Unlock this space first"])
        }
        let myGen = generation
        let effectiveSendAt = sendAt ?? currentSendAt ?? scheduled.first(where: { $0.id == id })?.sendAt ?? Self.nowMs()
        let encoded = try payload.map { try EntryReminders.encodeScheduledPayload(keyring: model.repo.keyring, payload: $0, id: id, vaultId: vaultId, sendAt: effectiveSendAt) }
        let updated = try await model.api.updateScheduledCard(id: id, sendAt: sendAt, payload: encoded, remind: remind, remindScope: remindScope)
        guard myGen == generation else { return updated }
        retryAfter.removeValue(forKey: updated.id)
        retryAttempt.removeValue(forKey: updated.id)
        scheduled = (scheduled.filter { $0.id != id } + [updated]).sorted { $0.sendAt < $1.sendAt }
        armWatcher(model: model)
        return updated
    }

    @discardableResult
    func sendScheduledNow(id: String, model: AppModel) async throws -> String {
        let myGen = generation
        let cardId = try await model.api.publishScheduledCardNow(id: id)
        guard myGen == generation else { return cardId }
        retryAfter.removeValue(forKey: id)
        retryAttempt.removeValue(forKey: id)
        scheduled.removeAll { $0.id == id }
        armWatcher(model: model)
        await model.sync?.sync()
        return cardId
    }

    func deleteScheduled(id: String, model: AppModel) async throws {
        let myGen = generation
        try await model.api.cancelScheduledCard(id: id)
        guard myGen == generation else { return }
        retryAfter.removeValue(forKey: id)
        retryAttempt.removeValue(forKey: id)
        scheduled.removeAll { $0.id == id }
        armWatcher(model: model)
    }

    /// Turns an already-sent entry into a future scheduled entry in the same space, rolling back on error and offering safe Undo.
    func scheduleExistingEntry(
        _ card: Card,
        sendAt: Int64,
        remind: Bool,
        remindScope: String,
        model: AppModel,
        window: WindowState?
    ) async throws {
        guard !model.lockedVaults.contains(card.vaultId) else {
            throw NSError(domain: "NotesApp", code: 423, userInfo: [NSLocalizedDescriptionKey: "Unlock this space first"])
        }
        let myGen = generation
        let payload = EntryReminders.cardToScheduledPayload(card, sendAt: sendAt, author: model.author(forVault: card.vaultId))
        let created = try await addScheduled(
            vaultId: card.vaultId,
            sendAt: sendAt,
            payload: payload,
            remind: remind,
            remindScope: remindScope,
            model: model
        )
        guard myGen == generation else { return }

        let group = model.repo.action()
        do {
            try await model.repo.setDeleted(card.id, true, group: group)
        } catch {
            try? await deleteScheduled(id: created.id, model: model)
            throw error
        }

        let tgQueued: [String] = (model.telegram.isConnected && model.canDeleteInTelegram(card))
            ? model.telegram.queueDeletions(cards: [card], model: model)
            : []

        let timeText = EntryReminders.formatReminderTime(sendAt)
        let schedId = created.id
        let cardId = card.id
        let cardVaultId = card.vaultId
        let customUndo: @MainActor () -> Void = { [weak self, weak model] in
            guard let self, let model else { return }
            Task { @MainActor in
                do {
                    try await self.deleteScheduled(id: schedId, model: model)
                } catch {
                    model.say("Couldn’t undo: scheduled message may have already been sent.")
                    return
                }
                if !tgQueued.isEmpty { _ = model.telegram.cancelDeletions(cardIds: tgQueued) }
                try? await model.repo.setDeleted(cardId, false)
            }
        }

        if !tgQueued.isEmpty {
            model.toast = Toast(
                message: "Scheduled for \(timeText) · Deleting in Telegram…",
                undo: true,
                action: .init(name: "Keep in Telegram") { [weak model] in
                    let kept = model?.telegram.cancelDeletions(cardIds: tgQueued) ?? false
                    model?.say(kept ? "Kept in Telegram" : "Already deleted in Telegram")
                },
                customUndo: customUndo,
                duration: Double(TelegramMediaOut.deleteGraceMs) / 1000.0
            )
        } else {
            model.toast = Toast(
                message: "Scheduled for \(timeText)",
                undo: true,
                action: .init(name: "View") { [weak window] in
                    window?.page = .journal(StreamFilter(vaultId: cardVaultId, reminder: true))
                },
                customUndo: customUndo
            )
        }
    }
}
