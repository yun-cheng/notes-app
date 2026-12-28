import Foundation
import Observation

/// Pushes local changes and pulls remote ones. Mirrors the web app's `SyncEngine`.
@MainActor
@Observable
public final class SyncEngine {
    public enum State: Sendable, Equatable { case idle, syncing, offline, signedOut, error }

    public private(set) var state: State = .idle
    public private(set) var pending = 0
    public private(set) var lastSyncedAt: Date?
    /// How many times it has read everything new from the server, so a refresh can tell whether it got through.
    public private(set) var pulls = 0

    private let repo: Repository
    private let api: any SyncAPI
    private let onSynced: (@MainActor () -> Void)?
    private var running: Task<Void, Never>?
    private var again = false
    private var debounce: Task<Void, Never>?
    private var stopped = false

    public init(repo: Repository, api: any SyncAPI, onSynced: (@MainActor () -> Void)? = nil) {
        self.repo = repo
        self.api = api
        self.onSynced = onSynced
    }

    public var summary: String {
        let waiting = pending == 0 ? "" : "\(pending) \(pending == 1 ? "change" : "changes") waiting"
        switch state {
        case .syncing: return "Syncing…"
        case .offline: return waiting.isEmpty ? "Offline" : "Offline, \(waiting)"
        case .signedOut: return "Sign in again to sync"
        case .error: return "Couldn't sync, will retry"
        case .idle: return waiting.isEmpty ? "Synced" : waiting.prefix(1).uppercased() + waiting.dropFirst()
        }
    }

    /// Syncs shortly after the latest local change.
    public func schedule(after seconds: Double = 1.5) {
        guard !stopped else { return }
        debounce?.cancel()
        debounce = Task { [weak self] in
            try? await Task.sleep(for: .seconds(seconds))
            guard !Task.isCancelled, let self, !self.stopped else { return }
            await self.sync()
        }
    }

    /// Cancels any scheduled or in-flight sync so sign-out / account switches never retain or write to an old account's store.
    public func cancel() {
        stopped = true
        again = false
        debounce?.cancel()
        debounce = nil
        running?.cancel()
    }

    /// Cancels and awaits completion of any in-flight sync pass.
    public func stop() async {
        cancel()
        if let running { await running.value }
        running = nil
    }

    /// Returns once no sync is running (at once if none is).
    public func settled() async {
        if let running { await running.value }
    }

    /// Runs a sync. If one is already running, another follows it.
    public func sync() async {
        guard !stopped else { return }
        if state == .signedOut {
            // What's written meanwhile waits for the next sign-in, and is counted.
            pending = (try? await repo.pendingCount()) ?? pending
            return
        }
        if let running {
            again = true
            return await running.value
        }
        let task = Task<Void, Never> { [weak self] in
            await self?.runUntilSettled()
        }
        running = task
        await task.value
    }

    private func runUntilSettled() async {
        // Clear `running` atomically on @MainActor right as the loop exits so concurrent callers waking from
        // `settled()`/`running.value` never attach `again = true` to an already-finished Task.
        defer { running = nil }
        repeat {
            guard !stopped && !Task.isCancelled else { return }
            again = false
            await runOnce()
        } while again && !stopped && !Task.isCancelled && state != .signedOut
    }

    private func runOnce() async {
        guard !stopped && !Task.isCancelled else { return }
        state = .syncing
        var next: State = .idle
        var syncedAny = false
        do {
            // 1. Replay offline vault creates/updates first so newly created vaults exist on the server.
            let refusedOps = try await flushVaultOps()
            if stopped || Task.isCancelled { throw CancellationError() }
            // 2. Refresh vaults & sharing access BEFORE pushing cards so keyring.isEncrypted reflects remote E2EE
            // enable/disable changes and never transmits plaintext into a newly encrypted vault.
            async let vaults = api.vaults()
            async let shared = api.shared()
            let access = try await shared
            if stopped || Task.isCancelled { throw CancellationError() }
            // Newly shared cards can be older than the cursor, so pull everything again when access grows.
            if try await repo.applyAccess(vaults: try await vaults, shared: access.cards, vaultShares: access.vaults ?? []) {
                try await repo.setCursor(0)
            }
            try await repo.putCommentCounts(access.comments ?? [])
            if let folders = access.folders { try await repo.putChatFolders(folders) }
            if let notifyDefault = access.notify_default { try await repo.putNotifyDefault(notifyDefault) }
            if stopped || Task.isCancelled { throw CancellationError() }
            // 3. Push local dirty cards against up-to-date vault encryption/access metadata.
            let pushResult = try await push()
            syncedAny = pushResult.synced > 0
            let refused = pushResult.refused + refusedOps
            if stopped || Task.isCancelled { throw CancellationError() }
            // 4. Pull remote changes.
            try await pull()
            pulls += 1
            if refused > 0 { next = .error } else { lastSyncedAt = Date() }
        } catch is CancellationError {
            state = .idle
            return
        } catch APIError.offline {
            next = .offline
        } catch APIError.signedOut {
            next = .signedOut
        } catch {
            if stopped || Task.isCancelled {
                state = .idle
                return
            }
            Trail.shared.note("error", "Sync: \(Trail.plainError(error))")
            next = .error
        }
        if stopped || Task.isCancelled {
            state = .idle
            return
        }
        pending = (try? await repo.pendingCount()) ?? 0
        state = next
        if syncedAny { onSynced?() }
    }

    /// Replays queued offline vault creates, updates, and AI default changes before pushing cards. Returns how many the
    /// server refused, so the sync shows it failed rather than looking done.
    private func flushVaultOps() async throws -> Int {
        let ops = try await repo.pendingVaultOps()
        var refused = 0
        for op in ops {
            do {
                switch op.op {
                case .create:
                    guard let id = op.id, var changes = op.changes else { continue }
                    changes.id = id
                    if let saved = try await api.syncCreateVault(changes) {
                        try await repo.finishVaultOp(op)
                        try await repo.putVaults([saved])
                    }
                case .update:
                    guard let id = op.id, let changes = op.changes else { continue }
                    if let saved = try await api.syncUpdateVault(id, changes) {
                        try await repo.finishVaultOp(op)
                        try await repo.putVaults([saved])
                    }
                case .ai_default:
                    guard let access = op.ai_access else { continue }
                    if let vaults = try await api.syncSetAiDefaultAccess(access) {
                        try await repo.putVaults(vaults)
                        try await repo.finishVaultOp(op)
                    }
                case .folders:
                    guard let folders = op.folders else { continue }
                    if try await api.syncSaveChatFolders(folders) != nil {
                        try await repo.finishVaultOp(op)
                    }
                }
            } catch APIError.offline {
                throw APIError.offline
            } catch APIError.signedOut {
                throw APIError.signedOut
            } catch APIError.status(let code) where (400..<500).contains(code) {
                refused += 1
                // A refused create stays queued: dropping it would take the space off this device, and every card
                // written in it with it. Any other change refused for good is dropped, and the next sync puts the
                // server's version back.
                if op.op != .create { try await repo.finishVaultOp(op) }
            }
        }
        return refused
    }

    /// Pushes until nothing is left that can be pushed. Returns how many records were refused vs marked synced.
    private func push() async throws -> (refused: Int, synced: Int) {
        var refused = Set<String>()
        var synced = 0
        while true {
            let batch = try await repo.pushable(limit: Limits.pushBatch, excluding: refused)
            if batch.isEmpty { return (refused.count, synced) }
            let results = try await api.push(batch)
            let byId = Dictionary(uniqueKeysWithValues: batch.map { ($0.id, $0) })
            for result in results {
                guard let local = byId[result.id] else { continue }
                switch result {
                case .ok(_, let seq):
                    try await repo.markSynced(id: local.id, updatedAt: local.updated_at, seq: seq)
                    synced += 1
                case .clientWon(_, let seq, let loser):
                    try await repo.markSynced(id: local.id, updatedAt: local.updated_at, seq: seq)
                    try await repo.saveConflictCopy(loser: loser, winner: local)
                    synced += 1
                case .serverWon(_, let server):
                    // An edit made while the push was on its way is newer than what lost: it stays, and the next push settles it.
                    if try await repo.forceRemote(server, ifUpdatedAt: local.updated_at) {
                        try await repo.saveConflictCopy(loser: local, winner: server)
                    }
                case .retry:
                    break
                case .refused(_, let server):
                    // When the server returns a canonical copy (e.g., viewer downgrade on a standard shared space),
                    // safely adopt it and preserve readable local edits in the user's home vault without downgrading
                    // private/hidden/encrypted spaces or dropping sealed edits.
                    if let server, try await repo.resolveRefusedPush(local: local, server: server) {
                        break
                    } else {
                        refused.insert(local.id)
                    }
                }
            }
            if results.allSatisfy({ if case .retry = $0 { true } else { false } }) { return (refused.count, synced) }
        }
    }

    /// How many pulled cards are put away at once, at most a page more (`pull`).
    static let pullBatch = 2000

    /// Takes what changed on the server since the last pull, a page at a time, and puts it away a few pages at once,
    /// as the web does: each time cards are put away the app reads them all again, so a first sync of thousands, page
    /// by page, would do so dozens of times over.
    private func pull() async throws {
        var since = try await repo.cursor()
        while true {
            if stopped || Task.isCancelled { throw CancellationError() }
            let batchStart = since
            var records: [CardRecord] = []
            var at: [String: Int] = [:]
            var gone: Set<String> = []
            var more = false
            repeat {
                if stopped || Task.isCancelled { throw CancellationError() }
                let page = try await api.pull(since: since)
                // Union `gone` before removing IDs present in `page.records` so a card appearing in both on the same
                // page (e.g. re-shared / moved back) is kept rather than immediately dropped.
                gone.formUnion(page.gone ?? [])
                for r in page.records {
                    if let i = at[r.id] { records[i] = r } else { at[r.id] = records.count; records.append(r) }
                    gone.remove(r.id)
                }
                since = page.next
                more = page.more
            } while more && records.count < Self.pullBatch
            if stopped || Task.isCancelled { throw CancellationError() }
            try await repo.applyRemote(records)
            if !gone.isEmpty { try await repo.dropCards(Array(gone)) }
            let advanced = try await repo.advanceCursor(from: batchStart, to: since)
            if !advanced {
                // Cursor was concurrently reset to 0 (e.g. a newly reachable vault arrived); restart from the new cursor.
                since = try await repo.cursor()
                continue
            }
            if !more { return }
        }
    }
}
