import NotesKit
import SwiftUI

/// What's written but not yet sent, kept for the account and following it between devices, as the web app's
/// `drafts.ts`: the journal box's, one for each view of the journal, and a comment's, one for each entry. Kept here
/// as it's typed, sent a moment after typing stops, others' taken in after each sync; one emptied or sent goes
/// everywhere. One bound for an encrypted vault stays in memory only, and is never sent.
@MainActor
@Observable
final class Drafts {
    static let shared = Drafts()

    struct Entry: Codable {
        var value: JSONValue?
        var at: Date
        var dirty: Bool?
        var server: Int64?
    }

    struct Kept: Codable {
        var entries: [String: Entry] = [:]
        var fetched: Int64 = 0
    }

    @ObservationIgnored private var memory: [String: JSONValue] = [:]
    @ObservationIgnored private var timer: Task<Void, Never>?
    @ObservationIgnored private var sending = false
    @ObservationIgnored private var sendAgain = false
    @ObservationIgnored private var sendWaiters: [CheckedContinuation<Void, Never>] = []
    @ObservationIgnored var accountId = ""
    @ObservationIgnored var api: ServerAPI?
    /// Invoked whenever a draft changes from another device during `sync()`.
    @ObservationIgnored var onArrived: ((_ kind: String, _ key: String, _ value: JSONValue?) -> Void)?
    /// Bumped when a draft comes from another device, so an empty box can take it in.
    var arrived: [String: Int] = [:]

    private var storeKey: String { AppBuild.kept("drafts:\(accountId)") }

    /// The drafts as last read or written, so a keystroke doesn't decode and encode them all; stored a moment after
    /// the last change.
    @ObservationIgnored private var cached: (key: String, kept: Kept)?
    @ObservationIgnored private var storing: Task<Void, Never>?

    /// How long a sent draft is kept; read watermarks and sticker metadata are kept for good.
    private static let retention: TimeInterval = 30 * 86_400
    private static let keptForeverKinds: Set<String> = ["seen", Stickers.draftsKind, TranslationCore.draftKind]

    private static func isExpired(_ entry: Entry, kind: String, now: Date) -> Bool {
        entry.dirty != true && !keptForeverKinds.contains(kind) && now.timeIntervalSince(entry.at) >= retention
    }

    private func read() -> Kept {
        if let cached, cached.key == storeKey { return cached.kept }
        var kept = Kept()
        if let data = UserDefaults.standard.data(forKey: storeKey), let stored = try? JSONDecoder().decode(Kept.self, from: data) {
            let now = Date()
            kept = stored
            kept.entries = kept.entries.filter { k, e in
                e.dirty == true || (e.value != nil && !Self.isExpired(e, kind: String(k.prefix { $0 != ":" }), now: now))
            }
        }
        cached = (storeKey, kept)
        return kept
    }

    private func flushStoring() {
        storing?.cancel()
        storing = nil
        if let cached {
            UserDefaults.standard.set(try? JSONEncoder().encode(cached.kept), forKey: cached.key)
        }
    }

    /// Switches `Drafts` cleanly to a different account, flushing any pending local write for the previous account
    /// and clearing in-memory state so nothing crosses accounts.
    func switchAccount(id: String, api: ServerAPI?) {
        flushStoring()
        timer?.cancel()
        timer = nil
        cached = nil
        memory.removeAll()
        arrived.removeAll()
        onArrived = nil
        accountId = id
        self.api = api
    }

    /// Detaches from the current account without deleting persisted drafts (used on sign-out / account switch).
    func detach() {
        switchAccount(id: "", api: nil)
    }

    /// Drops in-memory private/encrypted drafts when a private space locks.
    func clearMemory() {
        memory.removeAll()
    }

    private func write(_ kept: Kept) {
        let key = storeKey
        cached = (key, kept)
        storing?.cancel()
        storing = Task {
            try? await Task.sleep(for: .milliseconds(500))
            if !Task.isCancelled { UserDefaults.standard.set(try? JSONEncoder().encode(kept), forKey: key) }
        }
    }

    func get(_ kind: String, _ key: String) -> JSONValue? {
        let k = "\(kind):\(key)"
        if let m = memory[k] { return m }
        guard let entry = read().entries[k], !Self.isExpired(entry, kind: kind, now: Date()) else { return nil }
        return entry.value?.isNull == true ? nil : entry.value
    }

    /// All stored entries of `kind` (`key -> value`), for hydrating synced read watermarks and sticker metadata.
    func list(_ kind: String) -> [String: JSONValue] {
        let prefix = "\(kind):"
        let now = Date()
        var out: [String: JSONValue] = [:]
        for (k, e) in read().entries {
            guard k.hasPrefix(prefix), let val = e.value, !val.isNull, !Self.isExpired(e, kind: kind, now: now) else { continue }
            out[String(k.dropFirst(prefix.count))] = val
        }
        return out
    }

    /// Keeps what's in a box so far, to send in a moment; nil drops it, everywhere. `onlyHere` keeps it in memory.
    func set(_ kind: String, _ key: String, _ value: JSONValue?, onlyHere: Bool = false) {
        guard !accountId.isEmpty else { return }
        let k = "\(kind):\(key)"
        if let value, onlyHere { memory[k] = value } else { memory[k] = nil }
        var kept = read()
        let had = kept.entries[k]
        if let value, !onlyHere {
            if let had, had.dirty != true, had.value == value { return }
            kept.entries[k] = Entry(value: value, at: Date(), dirty: true)
        } else if let had, had.value != nil {
            kept.entries[k] = Entry(value: nil, at: Date(), dirty: true)
        } else if let had, had.dirty != true {
            _ = had
            kept.entries[k] = nil
        } else {
            return
        }
        write(kept)
        timer?.cancel()
        timer = Task {
            try? await Task.sleep(for: .seconds(1))
            guard !Task.isCancelled else { return }
            // Let go of first: `send` cancels the timer, which would cancel this very request.
            timer = nil
            await send()
        }
    }

    func send() async {
        timer?.cancel()
        timer = nil
        guard !accountId.isEmpty else { return }
        let expectedAccount = accountId
        while sending {
            sendAgain = true
            await withCheckedContinuation { continuation in
                sendWaiters.append(continuation)
            }
            guard accountId == expectedAccount else { return }
        }
        guard let api = self.api, accountId == expectedAccount else { return }
        sending = true
        defer {
            sending = false
            let waiters = sendWaiters
            sendWaiters.removeAll()
            for waiter in waiters { waiter.resume() }
        }
        repeat {
            sendAgain = false
            guard accountId == expectedAccount else { return }
            let dirty = Array(read().entries.filter { $0.value.dirty == true })
            guard !dirty.isEmpty else { return }
            let batchSize = 100
            for start in stride(from: 0, to: dirty.count, by: batchSize) {
                guard accountId == expectedAccount else { return }
                let batch = Array(dirty[start..<min(start + batchSize, dirty.count)])
                // Every key is stored as "<kind>:<key>".
                let changes = batch.compactMap { k, e -> ServerAPI.DraftChange? in
                    guard let at = k.firstIndex(of: ":") else { return nil }
                    return .init(kind: String(k[..<at]), key: String(k[k.index(after: at)...]), value: e.value ?? .null)
                }
                guard (try? await api.sendDrafts(changes)) != nil else { return }
                guard accountId == expectedAccount else { return }
                var kept = read()
                for (k, e) in batch {
                    guard let now = kept.entries[k], now.at == e.at, now.dirty == true, now.value == e.value else { continue }
                    if now.value == nil { kept.entries[k] = nil } else { kept.entries[k]?.dirty = nil }
                }
                write(kept)
            }
        } while sendAgain
    }

    /// Sends what's waiting, then takes in what other devices changed since the last time.
    func sync() async {
        await send()
        guard let api, !accountId.isEmpty else { return }
        let expectedAccount = accountId
        let since = read().fetched
        guard let answer = try? await api.drafts(since: since > 0 ? max(0, since - 60_000) : 0) else { return }
        guard accountId == expectedAccount else { return }
        var kept = read()
        var changed: [(kind: String, key: String, value: JSONValue?)] = []
        for d in answer.drafts {
            let k = "\(d.kind):\(d.key)"
            let here = kept.entries[k]
            if here?.dirty == true || (here?.server.map { $0 >= d.at } ?? false) || memory[k] != nil { continue }
            if d.value == nil || d.value?.isNull == true {
                guard here != nil else { continue }
                kept.entries[k] = nil
                changed.append((d.kind, d.key, nil))
            } else {
                if here?.value == d.value {
                    kept.entries[k]?.server = d.at
                    continue
                }
                kept.entries[k] = Entry(value: d.value, at: Date(), server: d.at)
                changed.append((d.kind, d.key, d.value))
            }
            arrived[k, default: 0] += 1
        }
        kept.fetched = max(kept.fetched, answer.at)
        write(kept)
        for item in changed {
            onArrived?(item.kind, item.key, item.value)
        }
    }

    func forget(accountId id: String? = nil) {
        let targetId = id ?? accountId
        if id == nil || id == accountId {
            timer?.cancel()
            timer = nil
            storing?.cancel()
            storing = nil
            cached = nil
            memory.removeAll()
            arrived.removeAll()
        }
        guard !targetId.isEmpty else { return }
        UserDefaults.standard.removeObject(forKey: AppBuild.kept("drafts:\(targetId)"))
    }

    /// A journal draft as the web keeps it, a document, from what's typed in the box.
    static func doc(_ text: String) -> JSONValue? { TodoLines.isBlank(text) ? nil : TodoLines.doc(text) }

    /// A journal draft's words, as the box shows them.
    static func text(_ doc: JSONValue) -> String { Doc.previewLines(doc).joined(separator: "\n") }
}
