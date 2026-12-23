import Foundation

/// All card reads and writes go through here, one at a time. Mirrors the web app's `CardRepository`.
public actor Repository {
    private let store: CardStore
    public nonisolated let keyring: Keyring
    private let now: @Sendable () -> Int64
    private let newId: @Sendable () -> String
    /// The account's own main vault, which new cards go into.
    private var mainVaultId: String?
    private var changeHandler: (@Sendable () -> Void)?

    public static let milliseconds: @Sendable () -> Int64 = { Int64(Date().timeIntervalSince1970 * 1000) }

    /// `path` is the SQLite file, or ":memory:".
    public init(
        path: String, keyring: Keyring = Keyring(), now: @escaping @Sendable () -> Int64 = Repository.milliseconds,
        newId: @escaping @Sendable () -> String = { UUID().uuidString.lowercased() }
    ) throws {
        store = try CardStore(path: path)
        self.keyring = keyring
        self.now = now
        self.newId = newId
        keyring.setVaults(try store.listVaults())
    }

    /// Called after any local change, so sync can be scheduled and the UI refreshed.
    public func onChange(_ handler: @escaping @Sendable () -> Void) { changeHandler = handler }

    public func setMainVault(_ id: String?) { mainVaultId = id }

    // MARK: Reading

    func decode(_ r: CardRecord) -> Card {
        if let payload = keyring.decode(r.payload, id: r.id, vaultId: r.vault_id) {
            return Card(id: r.id, vaultId: r.vault_id, updatedAt: r.updated_at, deleted: r.deleted, seq: r.seq, payload: modernPayload(payload))
        }
        var payload: [String: JSONValue] = ["type": "note", "title": "", "tags": [], "content": Doc.empty]
        if r.silent == true { payload["silent"] = .bool(true) }
        if let exp = r.expires_at { payload["expiresAt"] = .int(exp) }
        return Card(id: r.id, vaultId: r.vault_id, updatedAt: r.updated_at, deleted: r.deleted, seq: r.seq, payload: payload, sealed: true)
    }

    /// A payload from the server's history, opened with the vault's key when it's encrypted. Nil when it can't be.
    public nonisolated func openPayload(_ payload: String, id: String, vaultId: String) -> [String: JSONValue]? {
        keyring.decode(payload, id: id, vaultId: vaultId).map { modernPayload($0) }
    }

    /// In-memory mirror of every card record in SQLite, loaded once on first `allCards` and kept up to date on every
    /// write so editing one card never re-reads thousands of rows from disk.
    private var recordMirror: [String: CardRecord]?
    /// Each decoded card's parsed payload by ID (keyed by payload text + vault keyVersion for E2EE vaults), so unchanged
    /// plaintext and unlocked E2EE cards aren't redundantly decrypted or JSON-decoded on every refresh.
    private var parsed: [String: (text: String, vaultId: String, keyVersion: UInt64, payload: [String: JSONValue])] = [:]

    /// Drops cached decrypted payloads for locked vaults (or all encrypted vaults when `vaultIds` is nil).
    public func purgeDecryptedCache(for vaultIds: Set<String>? = nil) {
        if let vaultIds {
            parsed = parsed.filter { _, entry in entry.keyVersion == 0 || !vaultIds.contains(entry.vaultId) }
        } else {
            parsed = parsed.filter { _, entry in entry.keyVersion == 0 }
        }
    }

    /// Number of currently cached decrypted E2EE card payloads (for regression testing).
    public func decryptedCacheCount() -> Int {
        parsed.values.reduce(0) { $0 + ($1.keyVersion > 0 ? 1 : 0) }
    }

    private func mirrorPut(_ records: [CardRecord]) {
        guard recordMirror != nil else { return }
        for r in records { recordMirror?[r.id] = r }
    }

    private func mirrorRemove(_ ids: [String]) {
        for id in ids {
            recordMirror?.removeValue(forKey: id)
            parsed.removeValue(forKey: id)
        }
    }

    public func allCards() throws -> [Card] {
        let records: [CardRecord]
        if let cached = recordMirror {
            records = Array(cached.values)
        } else {
            let loaded = try store.listCards()
            recordMirror = Dictionary(loaded.map { ($0.id, $0) }, uniquingKeysWith: { _, b in b })
            records = loaded
        }
        var next: [String: (text: String, vaultId: String, keyVersion: UInt64, payload: [String: JSONValue])] = [:]
        next.reserveCapacity(records.count)
        let cards = records.map { r -> Card in
            let encrypted = VaultCrypto.isEncrypted(r.payload)
            if encrypted {
                let hasKey = keyring.hasKey(r.vault_id)
                let kv = hasKey ? keyring.keyVersion(r.vault_id) : 0
                if hasKey, kv > 0, let hit = parsed[r.id], hit.text == r.payload, hit.vaultId == r.vault_id, hit.keyVersion == kv {
                    next[r.id] = hit
                    return Card(id: r.id, vaultId: r.vault_id, updatedAt: r.updated_at, deleted: r.deleted, seq: r.seq, payload: hit.payload)
                }
                let card = decode(r)
                if !card.sealed, hasKey, kv > 0 {
                    next[r.id] = (r.payload, r.vault_id, kv, card.payload)
                }
                return card
            } else {
                if let hit = parsed[r.id], hit.text == r.payload, hit.keyVersion == 0 {
                    next[r.id] = hit
                    return Card(id: r.id, vaultId: r.vault_id, updatedAt: r.updated_at, deleted: r.deleted, seq: r.seq, payload: hit.payload)
                }
                let card = decode(r)
                if !card.sealed { next[r.id] = (r.payload, r.vault_id, 0, card.payload) }
                return card
            }
        }
        parsed = next
        return cards
    }

    public func card(_ id: String) throws -> Card? {
        if let r = recordMirror?[id] { return decode(r) }
        return try store.getCard(id).map(decode)
    }

    public func vaults() throws -> [Vault] { try store.listVaults() }

    /// Saves vaults as changed here. Any newly reachable or un-withheld vault resets the pull cursor so older cards aren't missed.
    public func putVaults(_ vaults: [Vault]) throws {
        let known = Dictionary(try store.listVaults().map { ($0.id, $0) }) { a, _ in a }
        try store.putVaults(vaults)
        keyring.setVaults(try store.listVaults())
        if vaults.contains(where: { !$0.isWithheld && (known[$0.id]?.isWithheld ?? true) }) { try store.setMeta("cursor", Int64(0)) }
        changeHandler?()
    }

    /// Actor barrier: awaiting this ensures every prior enqueued repository write has committed.
    public func settled() {}

    /// Guarantees every mutation gets a strictly newer timestamp so in-flight `markSynced`/`forceRemote` never drops rapid edits.
    private func nextTimestamp(after prior: Int64) -> Int64 {
        max(now(), prior + 1)
    }

    /// Stores a card from a backup as it is, to be pushed.
    func putImported(_ card: Card) throws {
        try putImportedBatch([card])
    }

    /// Encodes all imported cards first and commits them atomically in a single SQLite batch.
    func putImportedBatch(_ cards: [Card]) throws {
        guard !cards.isEmpty else { return }
        let records = try cards.map(encode)
        try store.putCards(records)
        mirrorPut(records)
        changeHandler?()
    }

    /// Rewrites a card from what it holds now, if `change` changes it; not logged, as a reseal isn't the user's edit.
    public func rewrite(_ id: String, _ change: @Sendable (inout Card) -> Void) throws {
        guard var card = try card(id), !card.sealed else { return }
        let before = card
        change(&card)
        guard card != before else { return }
        card.updatedAt = nextTimestamp(after: before.updatedAt)
        try write(card)
    }

    // MARK: Writing

    private func encode(_ card: Card) throws -> CardRecord {
        precondition(!card.sealed, "A locked card can't be saved")
        return CardRecord(
            id: card.id, vault_id: card.vaultId, updated_at: card.updatedAt, deleted: card.deleted, seq: card.seq,
            payload: try keyring.encode(card.payload, id: card.id, vaultId: card.vaultId),
            expires_at: card.expiresAt,
            silent: card.silent ? true : nil)
    }

    /// The change log keeps 500 changes, trimmed every 50. Typing saves join one change while they come within five
    /// minutes of each other and half an hour of its start. Bulk imports are undoable only up to `logLimit` changes.
    public static let logLimit = 500
    static let trimEvery = 50
    static let joinGap: Int64 = 5 * 60_000
    static let joinSpan: Int64 = 30 * 60_000
    private var logged = 0
    private var lastCreated: Int64 = 0

    /// A new action: changes written under it are undone together.
    public nonisolated func action() -> String { UUID().uuidString.lowercased() }

    /// Saves a card. With a `group`, the change from `before` goes in the change log; `typed` lets typing join it.
    @discardableResult
    private func write(_ card: Card, group: String? = nil, typed: Bool = false, auto: Bool = false, before: Card? = nil, notify: Bool = true) throws -> Card {
        let record = try encode(card)
        let prior: CardRecord? = group == nil ? nil : try (recordMirror?[card.id] ?? store.getCard(card.id))
        try store.putCards([record])
        mirrorPut([record])
        if !card.sealed {
            if VaultCrypto.isEncrypted(record.payload) {
                let kv = keyring.keyVersion(record.vault_id)
                if kv > 0 && keyring.hasKey(record.vault_id) {
                    parsed[card.id] = (record.payload, record.vault_id, kv, card.payload)
                } else {
                    parsed.removeValue(forKey: card.id)
                }
            } else {
                parsed[card.id] = (record.payload, record.vault_id, 0, card.payload)
            }
        }
        if let group { try? log(group: group, typed: typed, auto: auto, prior: prior, before: before ?? prior.map(decode), card: card, record: record) }
        if notify { changeHandler?() }
        return card
    }

    private func log(group: String, typed explicitTyped: Bool, auto: Bool = false, prior: CardRecord?, before: Card?, card: Card, record: CardRecord) throws {
        // A card opened and left empty isn't there yet as far as the user can tell, so its first words make it.
        let made = prior == nil || before == nil || before!.isBlank
        if made && card.isBlank { return }
        let fields = made ? [] : Changes.changed(before!, card)
        if !made && fields.isEmpty { return }
        let typed = explicitTyped && (made || Changes.isTextChange(fields))
        let at = card.updatedAt

        if typed && !made, var last = try store.lastChange(), last.joins == true, last.undoneAt == nil, last.cardId == card.id,
            last.after.updated_at == prior!.updated_at, last.after.vault_id == record.vault_id, at - last.until <= Self.joinGap,
            at - last.at <= Self.joinSpan
        {
            if last.before != nil { last.fields = Array(Set(last.fields + fields)).sorted() }
            last.after = record
            last.until = at
            try store.putChange(last)
            return
        }
        var entry = ChangeEntry(at: at, until: at, group: group, cardId: card.id, before: made ? nil : prior, after: record, fields: fields)
        if typed { entry.joins = true }
        if auto { entry.auto = true }
        if let prior, !made, prior.vault_id != record.vault_id, var moved = before {
            // Stored the way its new vault stores cards, so a move into an encrypted vault leaves nothing readable here.
            entry.beforeVault = prior.vault_id
            moved.vaultId = record.vault_id
            entry.before = try? encode(moved)
        }
        try store.putChange(entry)
        if entry.beforeVault != nil, keyring.isEncrypted(record.vault_id) {
            try store.deleteChanges(try store.listChanges().filter { $0.cardId == card.id && !VaultCrypto.isEncrypted($0.after.payload) }.compactMap(\.n))
        }
        logged += 1
        if logged % Self.trimEvery == 0 { try store.trimChanges(Self.logLimit) }
    }

    func defaultVaultId() throws -> String {
        let vaults = try store.listVaults()
        if let id = mainVaultId, vaults.contains(where: { $0.id == id }) { return id }
        if let first = vaults.sorted(by: { $0.created_at < $1.created_at }).first { return first.id }
        throw DatabaseError(description: "No space yet. Sync first.")
    }

    /// Creation times never repeat, so entries saved together keep the order they were typed in. An entry written
    /// for another day says so in `createdAt`; it was still saved now.
    private func newCard(id: String? = nil, vaultId: String? = nil, createdAt: Int64? = nil, _ fields: [String: JSONValue]) throws -> Card {
        let at = max(now(), lastCreated + 1)
        lastCreated = at
        var payload: [String: JSONValue] = ["createdAt": .int(createdAt ?? at), "title": "", "content": Doc.empty, "tags": []]
        payload.merge(fields) { _, new in new }
        return Card(id: id ?? newId(), vaultId: try vaultId ?? defaultVaultId(), updatedAt: at, deleted: false, seq: 0, payload: payload)
    }

    public nonisolated func newCardId() -> String { UUID().uuidString.lowercased() }

    /// A note, or with `stack`, a stack of those entries. `extra` holds fields like `template` and `color`.
    @discardableResult
    public func createNote(
        id: String? = nil, title: String = "", content: JSONValue = Doc.empty, pages: [JSONValue] = [], stack: [String]? = nil, tags: [String] = [],
        vaultId: String? = nil, createdAt: Int64? = nil, extra: [String: JSONValue] = [:], group: String? = nil, undoable: Bool = true, notify: Bool = true
    ) throws -> Card {
        var fields: [String: JSONValue] = ["type": "note", "title": .string(title), "content": content, "tags": .array(tags.map(JSONValue.string))]
        if !pages.isEmpty { fields["pages"] = .array(pages) }
        if let stack { fields["stack"] = .array(stack.map(JSONValue.string)) }
        fields.merge(extra) { _, new in new }
        return try write(newCard(id: id, vaultId: vaultId, createdAt: createdAt, fields), group: undoable ? (group ?? action()) : nil, notify: notify)
    }

    @discardableResult
    public func createTodo(
        id: String? = nil, title: String, due: String? = nil, dueTime: String? = nil, start: String? = nil, repeat rule: Repeat? = nil,
        content: JSONValue = Doc.empty, pages: [JSONValue] = [], tags: [String] = [], vaultId: String? = nil, done: Bool = false, waiting: Bool = false,
        createdAt: Int64? = nil, extra: [String: JSONValue] = [:], group: String? = nil, auto: Bool = false, undoable: Bool = true, notify: Bool = true
    ) throws -> Card {
        var fields: [String: JSONValue] = [
            "type": "todo", "title": .string(title), "content": content, "tags": .array(tags.map(JSONValue.string)),
            "status": done ? "done" : "open", "due": due.map(JSONValue.string) ?? .null, "completedAt": .null,
        ]
        if !pages.isEmpty { fields["pages"] = .array(pages) }
        // Left off when unset, so todos without them look as they always have to the other apps.
        if due != nil, let dueTime { fields["dueTime"] = .string(dueTime) }
        if let start { fields["start"] = .string(start) }
        if due != nil, let rule { fields["repeat"] = rule.json }
        if waiting && !done { fields["waiting"] = true }
        fields.merge(extra) { _, new in new }
        var card = try newCard(id: id, vaultId: vaultId, createdAt: createdAt, fields)
        if done { card.payload["completedAt"] = .int(card.updatedAt) }
        return try write(card, group: undoable ? (group ?? action()) : nil, auto: auto, notify: notify)
    }

    /// A new note or todo: a todo takes its dates, its repeat and whether it's done; a note leaves them.
    @discardableResult
    public func createEntry(
        todo: Bool, id: String? = nil, title: String, content: JSONValue = Doc.empty, pages: [JSONValue] = [], tags: [String] = [],
        vaultId: String? = nil, due: String? = nil, dueTime: String? = nil, start: String? = nil, repeat rule: Repeat? = nil, done: Bool = false,
        waiting: Bool = false, createdAt: Int64? = nil, extra: [String: JSONValue] = [:], group: String? = nil, undoable: Bool = true
    ) throws -> Card {
        guard todo else {
            return try createNote(id: id, title: title, content: content, pages: pages, tags: tags, vaultId: vaultId, createdAt: createdAt, extra: extra, group: group, undoable: undoable)
        }
        return try createTodo(
            id: id, title: title, due: due, dueTime: dueTime, start: start, repeat: rule, content: content, pages: pages, tags: tags, vaultId: vaultId,
            done: done, waiting: waiting, createdAt: createdAt, extra: extra, group: group, undoable: undoable)
    }

    /// A tag, or with `members`, a tag group. With `vaultId`, a tag kept to that vault; without, one for every vault,
    /// in the account's own vault.
    @discardableResult
    public func createTag(
        id: String? = nil, title: String, vaultId: String? = nil, members: [String]? = nil, choosesOne: Bool = false, ordered: Bool = false, group: String? = nil, undoable: Bool = true, notify: Bool = true
    ) throws -> Card {
        var fields: [String: JSONValue] = ["type": "tag", "title": .string(title), "pinned": false]
        if let members {
            fields["members"] = .array(members.map(JSONValue.string))
            fields["choice"] = choosesOne ? "one" : "many"
            fields["ordered"] = .bool(ordered)
        } else if vaultId != nil {
            fields["scope"] = "vault"
        }
        return try write(newCard(id: id, vaultId: vaultId, fields), group: undoable ? (group ?? action()) : nil, notify: notify)
    }

    /// Applies `change` to the card and saves it, unless nothing changed. `typed` marks an edit of its words, which
    /// joins the one before it in the change log while typing goes on. With `undoable` false, nothing goes in the
    /// change log and `group` is ignored.
    @discardableResult
    public func update(_ id: String, group: String? = nil, typed: Bool = false, auto: Bool = false, undoable: Bool = true, notify: Bool = true, _ change: @Sendable (inout Card) -> Void) throws -> Card? {
        guard var card = try card(id), !card.sealed else { return nil }
        let before = card
        change(&card)
        guard card != before else { return card }
        card.updatedAt = nextTimestamp(after: before.updatedAt)
        return try write(card, group: undoable ? (group ?? action()) : nil, typed: typed && group == nil, auto: auto, before: before, notify: notify)
    }

    /// Ticks a todo, or opens it again. A repeating one moves on to its next due date instead. Returns that date.
    @discardableResult
    public func setDone(_ id: String, _ done: Bool, today: String = DateKey.today(), group: String? = nil) throws -> String? {
        let at = now()
        let updated = try update(id, group: group) { card in
            if done { card.complete(today: today, at: at) } else { card.reopen() }
        }
        return done && updated?.repeat != nil ? updated?.due : nil
    }

    public func retype(_ id: String, to type: CardType, group: String? = nil) throws {
        try update(id, group: group) { $0.retype(type) }
    }

    public func setDeleted(_ id: String, _ deleted: Bool, group: String? = nil, undoable: Bool = true) throws {
        try update(id, group: group, undoable: undoable) { $0.deleted = deleted }
    }

    /// Removes all local Undo/History change rows referencing `cardIds` (used when scrubbing view-once or expired entries).
    public func purgeChanges(for cardIds: Set<String>) throws {
        guard !cardIds.isEmpty else { return }
        let doomed = try store.listChanges().compactMap { cardIds.contains($0.cardId) ? $0.n : nil }
        try store.deleteChanges(doomed)
    }

    public func move(_ id: String, toVault vaultId: String, group: String? = nil) throws {
        try update(id, group: group) { $0.vaultId = vaultId }
    }

    /// Keeps a tag to `vaultId`, moving it there so everyone in that vault has it, or with nil makes it one for every
    /// vault, back in the account's own vault. One change, so undo puts back both.
    public func setTagScope(_ id: String, vaultId: String?, group: String? = nil) throws {
        let home = try defaultVaultId()
        try update(id, group: group) { card in
            guard card.type == .tag else { return }
            if let vaultId {
                card.vaultId = vaultId
                card.payload["scope"] = "vault"
            } else {
                card.vaultId = home
                card.payload.removeValue(forKey: "scope")
            }
        }
    }

    /// Decodes every synced readable card in a vault into plaintext JSON payloads for crash-safe E2EE decryption upload.
    public func decryptedVaultPayloads(_ vaultId: String) throws -> [ServerAPI.DecryptedCardPayload] {
        let t = now()
        return try store.listCards()
            .filter { $0.vault_id == vaultId && $0.seq > 0 }
            .map(decode)
            .filter { !$0.sealed }
            .map { card in
                let text = try JSON.string(JSONValue.object(card.payload))
                return ServerAPI.DecryptedCardPayload(id: card.id, payload: text, updated_at: max(card.updatedAt, t), seq: card.seq)
            }
    }

    /// Stores every readable card in a vault again, after its key was unlocked or its encryption changed.
    public func recodeVault(_ vaultId: String) throws {
        let records = try store.listCards().filter { $0.vault_id == vaultId }.map(decode).filter { !$0.sealed }.map(encode)
        if !records.isEmpty {
            try store.putCards(records)
            mirrorPut(records)
            changeHandler?()
        }
        // Logged changes are stored the way the vault stored its cards then, which is no longer how it does.
        try store.deleteChanges(try store.listChanges().filter { $0.after.vault_id == vaultId || $0.beforeVault == vaultId }.compactMap(\.n))
    }

    // MARK: The change log

    /// A logged change with its cards readable, if their vault's key is open.
    func decodeChange(_ entry: ChangeEntry) -> Change {
        let after = decode(entry.after)
        var before = entry.before.map(decode)
        if let v = entry.beforeVault { before?.vaultId = v }
        return Change(
            n: entry.n ?? 0, at: entry.at, until: entry.until, group: entry.group, cardId: entry.cardId, before: before, after: after, fields: entry.fields,
            undoneAt: entry.undoneAt, redoneAt: entry.redoneAt, sealed: after.sealed || (before?.sealed ?? false), auto: entry.auto == true)
    }

    /// The whole log, oldest first, each change with its card as it is now.
    public func changes() throws -> [(change: Change, current: Card?)] {
        var current: [String: Card?] = [:]
        return try store.listChanges().map { entry in
            if current[entry.cardId] == nil { current[entry.cardId] = .some(try card(entry.cardId)) }
            return (decodeChange(entry), current[entry.cardId]!)
        }
    }

    /// Takes logged changes back, or puts undone ones back, and gives the ones it did. A change is left alone when its
    /// card no longer holds what the change (or its undo) left.
    @discardableResult
    public func revert(_ ns: [Int64], undo: Bool) throws -> [Int64] {
        var done: [Int64] = []
        var stamp: Int64?
        for n in Set(ns).sorted(by: undo ? (>) : (<)) {
            guard var entry = try store.getChange(n), let current = try card(entry.cardId), !current.sealed else { continue }
            let change = decodeChange(entry)
            guard undo ? Changes.canUndo(change, current) : Changes.canRedo(change, current) else { continue }
            let at = nextTimestamp(after: current.updatedAt)
            var next = Changes.revert(current, change, undo: undo)
            next.updatedAt = at
            guard (try? write(next)) != nil else { continue }
            stamp = stamp ?? at
            if undo {
                entry.undoneAt = stamp
            } else {
                entry.undoneAt = nil
                entry.redoneAt = stamp
            }
            try store.putChange(entry)
            done.append(n)
        }
        return done
    }

    /// Undoes the newest action with anything that can be undone. Returns how many changes it took back.
    @discardableResult
    public func undo(locked: Set<String> = []) throws -> Int {
        let rows = try changes()
        let current = Dictionary(rows.map { ($0.change.cardId, $0.current) }) { a, _ in a }
        let next = Changes.nextUndo(rows.map(\.change)) {
            let v = (current[$0.cardId] ?? nil)?.vaultId ?? $0.after.vaultId
            guard !locked.contains(v) && !($0.before.map { locked.contains($0.vaultId) } ?? false) else { return false }
            return Changes.canUndo($0, current[$0.cardId] ?? nil)
        }
        return try revert(next.map(\.n), undo: true).count
    }

    @discardableResult
    public func redo(locked: Set<String> = []) throws -> Int {
        let rows = try changes()
        let current = Dictionary(rows.map { ($0.change.cardId, $0.current) }) { a, _ in a }
        let next = Changes.nextRedo(rows.map(\.change)) {
            let v = (current[$0.cardId] ?? nil)?.vaultId ?? $0.after.vaultId
            guard !locked.contains(v) && !($0.before.map { locked.contains($0.vaultId) } ?? false) else { return false }
            return Changes.canRedo($0, current[$0.cardId] ?? nil)
        }
        return try revert(next.map(\.n), undo: false).count
    }

    /// Takes back a change that came by sync, as undo would; a change of its own in the log, so it can be undone.
    public func takeBack(_ change: Change) throws -> Bool {
        guard let current = try card(change.cardId), !current.sealed, Changes.canUndo(change, current) else { return false }
        var next = Changes.revert(current, change, undo: true)
        next.updatedAt = nextTimestamp(after: current.updatedAt)
        try write(next, group: action(), before: current)
        return true
    }

    // MARK: Sync

    /// Records waiting to be pushed. A blank card that never reached the server stays local.
    public func pushable(limit: Int = .max, excluding: Set<String> = []) throws -> [CardRecord] {
        var out: [CardRecord] = []
        for var record in try store.listDirty() where !excluding.contains(record.id) {
            if out.count >= limit { break }
            // Written as plaintext before this device learned the vault is encrypted: encrypt it now, or wait for the key.
            if keyring.isEncrypted(record.vault_id) && !VaultCrypto.isEncrypted(record.payload) {
                guard keyring.hasKey(record.vault_id) else { continue }
                record = try encode(decode(record))
                try store.putCards([record])
                mirrorPut([record])
            } else if !keyring.isEncrypted(record.vault_id) && VaultCrypto.isEncrypted(record.payload), keyring.hasKey(record.vault_id) {
                // Written as ciphertext offline before another device turned encryption off: decode with open key and push plaintext.
                let decoded = decode(record)
                if !decoded.sealed {
                    record = try encode(decoded)
                    try store.putCards([record])
                    mirrorPut([record])
                }
            }
            if record.seq == 0 {
                let decoded = decode(record)
                if !decoded.sealed && decoded.isBlank { continue }
            }
            out.append(record)
        }
        return out
    }

    public func pendingCount() throws -> Int { try pushable().count + pendingVaultOps().count }

    /// Whether anything here isn't on the server yet, what can't be sent now (a locked vault's) too. A blank card that
    /// never reached the server is nothing to lose.
    public func hasUnsent() throws -> Bool {
        try !pendingVaultOps().isEmpty || store.listDirty().contains { $0.seq != 0 || VaultCrypto.isEncrypted($0.payload) || !decode($0).isBlank }
    }

    /// Pending offline vault creates/updates queued for `SyncEngine` to replay before pushing cards.
    public func pendingVaultOps() throws -> [PendingVaultOp] {
        try store.getMeta(VaultOps.pendingKey, as: [PendingVaultOp].self) ?? []
    }

    /// Drops any queued offline vault create/update ops for a deleted space so `VaultOps.overlay` does not resurrect it.
    public func dropPendingVaultOps(for vaultId: String) throws {
        let ops = try pendingVaultOps()
        let kept = ops.filter { $0.id != vaultId }
        if kept.count != ops.count {
            try store.setMeta(VaultOps.pendingKey, kept)
        }
    }

    /// True if a card with `id` currently exists locally and is not in the Trash.
    public func isKept(_ id: String) throws -> Bool {
        if let mirror = recordMirror {
            return mirror[id].map { !$0.deleted } ?? false
        }
        return try store.getCard(id).map { !$0.deleted } ?? false
    }

    /// Creates a vault locally right away and queues it for sync.
    @discardableResult
    public func createVaultLocal(ownerId: String, changes asked: VaultChanges) throws -> Vault {
        var changes = asked
        changes.name = VaultOps.spaceName(asked.name)
        let id = changes.id ?? newCardId()
        let defaultAi = try store.getMeta(VaultOps.defaultAiKey, as: Vault.AIAccess.self) ?? .write
        let vault = VaultOps.newLocalVault(id: id, ownerId: ownerId, changes: changes, now: now(), defaultAi: defaultAi)
        try store.putVaults([vault])
        keyring.setVaults(try store.listVaults())
        let ops = try pendingVaultOps()
        try store.setMeta(VaultOps.pendingKey, VaultOps.enqueue(ops, PendingVaultOp(op: .create, id: id, changes: changes)))
        changeHandler?()
        return vault
    }

    /// Updates a vault locally right away and queues the patch for sync.
    @discardableResult
    public func updateVaultLocal(id: String, changes: VaultChanges) throws -> Vault {
        guard let current = try store.listVaults().first(where: { $0.id == id }) else { throw APIError.status(404) }
        let defaultAi = try store.getMeta(VaultOps.defaultAiKey, as: Vault.AIAccess.self) ?? .write
        let updated = VaultOps.apply(changes, to: current, defaultAi: defaultAi)
        try store.putVaults([updated])
        keyring.setVaults(try store.listVaults())
        let ops = try pendingVaultOps()
        try store.setMeta(VaultOps.pendingKey, VaultOps.enqueue(ops, PendingVaultOp(op: .update, id: id, changes: changes)))
        changeHandler?()
        return updated
    }

    /// Copies only a timed AI session (`ai_temp_access`, `ai_access_until`) from the server's answer onto the stored
    /// vault, keeping its other fields and any edits still waiting to sync. The vault as stored now, or nil if gone.
    @discardableResult
    public func setAiSessionLocal(_ server: Vault) throws -> Vault? {
        guard var current = try store.listVaults().first(where: { $0.id == server.id }) else { return nil }
        current.ai_temp_access = server.ai_temp_access
        current.ai_access_until = server.ai_access_until
        try store.putVaults([current])
        changeHandler?()
        return current
    }

    /// Updates default AI access locally and queues it for sync.
    @discardableResult
    public func setAiDefaultLocal(ownerId: String, access: Vault.AIAccess) throws -> [Vault] {
        let all = try store.listVaults()
        let changed = all.compactMap { v -> Vault? in
            guard v.owner_id == ownerId && !v.isPrivate && !v.isEncrypted && v.ai_access_override == nil && v.ai_access != access else { return nil }
            var copy = v
            copy.ai_access = access
            return copy
        }
        if !changed.isEmpty { try store.putVaults(changed) }
        try store.setMeta(VaultOps.defaultAiKey, access)
        let ops = try pendingVaultOps()
        try store.setMeta(VaultOps.pendingKey, VaultOps.enqueue(ops, PendingVaultOp(op: .ai_default, ai_access: access)))
        changeHandler?()
        return try store.listVaults()
    }

    /// Returns this account's custom chat folders.
    public func chatFolders() throws -> [ChatFolder] {
        try store.getMeta(VaultOps.chatFoldersKey, as: [ChatFolder].self) ?? []
    }

    /// Saves custom chat folders locally and queues them for sync.
    @discardableResult
    public func setChatFoldersLocal(_ folders: [ChatFolder]) throws -> [ChatFolder] {
        try store.setMeta(VaultOps.chatFoldersKey, folders)
        let ops = try pendingVaultOps()
        try store.setMeta(VaultOps.pendingKey, VaultOps.enqueue(ops, PendingVaultOp(op: .folders, folders: folders)))
        changeHandler?()
        return folders
    }

    /// Stores synced chat folders from the server unless a local folder edit is still pending.
    public func putChatFolders(_ folders: [ChatFolder]) throws {
        if try pendingVaultOps().contains(where: { $0.op == .folders }) { return }
        if (try store.getMeta(VaultOps.chatFoldersKey, as: [ChatFolder].self) ?? []) != folders {
            try store.setMeta(VaultOps.chatFoldersKey, folders)
            changeHandler?()
        }
    }

    /// The account's default notification mode for shared spaces.
    public func notifyDefault() throws -> NotifyMode {
        try store.getMeta("notifyDefault", as: NotifyMode.self) ?? .all
    }

    public func putNotifyDefault(_ mode: NotifyMode) throws {
        if (try store.getMeta("notifyDefault", as: NotifyMode.self) ?? .all) != mode {
            try store.setMeta("notifyDefault", mode)
            changeHandler?()
        }
    }

    /// Removes a flushed vault op, keeping any newer edits made while it was in flight.
    public func finishVaultOp(_ sent: PendingVaultOp) throws {
        let ops = try pendingVaultOps()
        var next: [PendingVaultOp] = []
        for item in ops {
            if sent.op == .ai_default && item.op == .ai_default {
                if item.ai_access != sent.ai_access { next.append(item) }
            } else if sent.op == .folders && item.op == .folders {
                if item.folders != sent.folders { next.append(item) }
            } else if (sent.op == .create || sent.op == .update) && item.op == sent.op && item.id == sent.id {
                if item.changes != sent.changes, let c = item.changes, let s = sent.changes {
                    var rem = VaultChanges()
                    if c.name != s.name { rem.name = c.name }
                    if c.pin != s.pin { rem.pin = c.pin }
                    if c.hidden != s.hidden { rem.hidden = c.hidden }
                    if c.ai_access != s.ai_access { rem.ai_access = c.ai_access }
                    if c.cloud_translate != s.cloud_translate { rem.cloud_translate = c.cloud_translate }
                    if c.photo_ocr != s.photo_ocr { rem.photo_ocr = c.photo_ocr }
                    if c.encryption != s.encryption { rem.encryption = c.encryption }
                    if c.members_need_pin != s.members_need_pin { rem.members_need_pin = c.members_need_pin }
                    if c.notify != s.notify { rem.notify = c.notify }
                    if c.chat != s.chat { rem.chat = c.chat }
                    if c.pinned_at != s.pinned_at { rem.pinned_at = c.pinned_at }
                    if c.archived_at != s.archived_at { rem.archived_at = c.archived_at }
                    if c.locked_display != s.locked_display { rem.locked_display = c.locked_display }
                    if rem != VaultChanges() { next.append(PendingVaultOp(op: .update, id: item.id, changes: rem)) }
                }
            } else {
                next.append(item)
            }
        }
        try store.setMeta(VaultOps.pendingKey, next)
    }

    /// Removes a deleted vault, its local cards, their logged changes, and its pending ops immediately on this device.
    public func deleteVaultLocal(_ vaultId: String) throws {
        try dropPendingVaultOps(for: vaultId)
        let gone = try store.listCards().filter { $0.vault_id == vaultId }.map(\.id)
        if !gone.isEmpty {
            try store.deleteCards(gone)
            mirrorRemove(gone)
            for id in gone { parsed.removeValue(forKey: id) }
        }
        // The log goes with the space: nothing readable from it stays behind.
        let lost = Set(gone)
        try store.deleteChanges(
            try store.listChanges().filter { lost.contains($0.cardId) || $0.after.vault_id == vaultId || $0.beforeVault == vaultId }
                .compactMap(\.n))
        let remaining = try store.listVaults().filter { $0.id != vaultId }
        try store.replaceVaults(remaining)
        keyring.setVaults(remaining)
        changeHandler?()
    }

    /// The cards changed here that the server doesn't have yet, which their bubbles mark with a clock.
    public func unsyncedIds() throws -> Set<String> { Set(try store.listDirty().map(\.id)) }

    /// Takes the server's word on what this account can see: its vaults, cards shared with it, and cards shared into
    /// its vaults, which show there too. Cards it can no longer see leave the device. Returns true if access grew, so
    /// everything should be pulled again.
    public func applyAccess(vaults: [Vault], shared: [SharedCard], vaultShares: [VaultShare] = []) throws -> Bool {
        let prevVaultShares = try store.getMeta("vaultShares", as: [VaultShare].self) ?? []
        let sharesChanged = prevVaultShares != vaultShares
        if sharesChanged { try store.setMeta("vaultShares", vaultShares) }
        let known = try store.listVaults()
        let knownShared = try store.getMeta("shared", as: [SharedCard].self) ?? []
        let pendingOps = try pendingVaultOps()
        let defaultAi = try store.getMeta(VaultOps.defaultAiKey, as: Vault.AIAccess.self) ?? .write
        let effectiveVaults = VaultOps.overlay(server: vaults, local: known, ops: pendingOps, defaultAi: defaultAi)
        // A vault withheld until this account sets the PIN its owner asks for is listed, but its cards aren't here.
        let vaultIds = Set(effectiveVaults.filter { !$0.isWithheld }.map(\.id))
        let sharedIds = Set(shared.map(\.card_id))
        let outOfReach = { (r: CardRecord) in !vaultIds.contains(r.vault_id) && !sharedIds.contains(r.id) }

        // Most syncs change nothing here; then only cards made here and not yet accepted can be out of reach.
        if Set(known) == Set(effectiveVaults) && Set(knownShared) == Set(shared) {
            let stray = try store.listDirty().filter(outOfReach).map(\.id)
            if !stray.isEmpty {
                try store.deleteCards(stray)
                mirrorRemove(stray)
                changeHandler?()
            } else if sharesChanged {
                changeHandler?()
            }
            keyring.setVaults(effectiveVaults)
            return false
        }
        // A withheld vault counts as reached once it no longer is, so its cards, older than the cursor, are pulled again.
        let reached = { (list: [Vault]) in list.filter { !$0.isWithheld }.map { "v:\($0.id)" } }
        let before = Set(reached(known) + knownShared.map { "c:\($0.card_id)" })
        let after = reached(effectiveVaults) + shared.map { "c:\($0.card_id)" }
        let gone = try store.listCards().filter(outOfReach).map(\.id)
        try store.replaceVaults(effectiveVaults)
        try store.setMeta("shared", shared)
        keyring.setVaults(effectiveVaults)
        if !gone.isEmpty {
            try store.deleteCards(gone)
            mirrorRemove(gone)
        }
        // The log goes with the cards it's about, and keeps nothing readable from a vault since encrypted.
        let lost = Set(gone)
        let encrypted = Set(effectiveVaults.filter(\.isEncrypted).map(\.id))
        try store.deleteChanges(
            try store.listChanges().filter { lost.contains($0.cardId) || (encrypted.contains($0.after.vault_id) && !VaultCrypto.isEncrypted($0.after.payload)) }
                .compactMap(\.n))
        changeHandler?()
        return after.contains { !before.contains($0) }
    }

    public func sharedCards() throws -> [SharedCard] { try store.getMeta("shared", as: [SharedCard].self) ?? [] }

    /// Cards shared into this account's vaults: each shows in that vault as well as its own.
    public func vaultShares() throws -> [VaultShare] { try store.getMeta("vaultShares", as: [VaultShare].self) ?? [] }

    /// Open comments on each card, from the last sync.
    public func putCommentCounts(_ counts: [CommentCount]) throws {
        if (try store.getMeta("commentCounts", as: [CommentCount].self) ?? []) != counts {
            try store.setMeta("commentCounts", counts)
            changeHandler?()
        }
    }

    public func commentCounts() throws -> [String: Int] {
        Dictionary((try store.getMeta("commentCounts", as: [CommentCount].self) ?? []).map { ($0.card_id, $0.open) }) { a, _ in a }
    }

    /// Removes cards that someone moved out of this account's reach, along with their place in the log.
    public func dropCards(_ ids: [String]) throws {
        try store.deleteCards(ids)
        mirrorRemove(ids)
        let lost = Set(ids)
        try store.deleteChanges(try store.listChanges().filter { lost.contains($0.cardId) }.compactMap(\.n))
        changeHandler?()
    }

    public func applyRemote(_ records: [CardRecord]) throws {
        // A pull that only echoes this device's own pushes changes nothing to show.
        let stored = try store.applyRemote(records)
        if !stored.isEmpty {
            mirrorPut(stored)
            changeHandler?()
        }
    }

    /// Takes the server's version of a card. Given `ifUpdatedAt`, an edit made since then stays instead, and this says false.
    @discardableResult
    public func forceRemote(_ record: CardRecord, ifUpdatedAt: Int64? = nil) throws -> Bool {
        let taken = try store.forceRemote(record, ifUpdatedAt: ifUpdatedAt)
        if taken {
            mirrorPut([record])
            changeHandler?()
        }
        return taken
    }

    public func markSynced(id: String, updatedAt: Int64, seq: Int64) throws {
        try store.markSynced(id: id, updatedAt: updatedAt, seq: seq)
        if var rec = recordMirror?[id] {
            rec.seq = seq
            recordMirror?[id] = rec
        }
    }

    public func cursor() throws -> Int64 { try store.getMeta("cursor", as: Int64.self) ?? 0 }
    public func setCursor(_ seq: Int64) throws { try store.setMeta("cursor", seq) }

    /// Advances the pull cursor only when it still equals `expected`, preventing an in-flight pull from clobbering a concurrent reset to 0.
    @discardableResult
    public func advanceCursor(from expected: Int64, to next: Int64) throws -> Bool {
        guard try cursor() == expected else { return false }
        try store.setMeta("cursor", next)
        return true
    }

    private struct PendingConflict: Codable, Sendable, Equatable {
        var loser: CardRecord
        var winner: CardRecord
        var home: Bool
    }

    private static let pendingConflictsKey = "pendingConflicts"

    /// Keeps the losing side of a conflict as its own card, when it holds text the winner doesn't.
    /// Pass `home: true` when the card's original vault is read-only or refused writes so the conflict copy lands in the user's own vault.
    /// When either record is sealed because its E2EE vault is locked, queues the raw ciphertext pair in SQLite meta so
    /// unlocking the vault materializes the conflict copy instead of dropping offline E2EE edits.
    public func saveConflictCopy(loser loserRecord: CardRecord, winner winnerRecord: CardRecord, home: Bool = false) throws {
        let loser = decode(loserRecord)
        let winner = decode(winnerRecord)
        let targetVault = home ? (try defaultVaultId()) : loser.vaultId
        if loser.sealed || winner.sealed || (keyring.isEncrypted(targetVault) && keyring.key(targetVault) == nil) {
            var queue = try store.getMeta(Self.pendingConflictsKey, as: [PendingConflict].self) ?? []
            let item = PendingConflict(loser: loserRecord, winner: winnerRecord, home: home)
            if !queue.contains(item) {
                queue.append(item)
                try store.setMeta(Self.pendingConflictsKey, queue)
            }
            return
        }
        try writeDecodedConflictCopy(loser: loser, winner: winner, home: home)
    }

    /// Resolves any conflict copies that arrived while `vaultId` was locked and sealed.
    public func resolvePendingConflicts(for vaultId: String) throws {
        let queue = try store.getMeta(Self.pendingConflictsKey, as: [PendingConflict].self) ?? []
        guard !queue.isEmpty else { return }
        var remaining: [PendingConflict] = []
        for item in queue {
            let targetVault = item.home ? (try defaultVaultId()) : item.loser.vault_id
            if item.loser.vault_id != vaultId && item.winner.vault_id != vaultId && targetVault != vaultId {
                remaining.append(item)
                continue
            }
            let loser = decode(item.loser)
            let winner = decode(item.winner)
            if loser.sealed || winner.sealed {
                remaining.append(item)
                continue
            }
            if keyring.isEncrypted(targetVault) && keyring.key(targetVault) == nil {
                remaining.append(item)
                continue
            }
            try writeDecodedConflictCopy(loser: loser, winner: winner, home: item.home)
        }
        if remaining != queue {
            try store.setMeta(Self.pendingConflictsKey, remaining)
        }
    }

    private func writeDecodedConflictCopy(loser: Card, winner: Card, home: Bool) throws {
        if loser.deleted || loser.type == .tag || loser.isBlank { return }
        if loser.title == winner.title && loser.content == winner.content && loser.morePages == winner.morePages { return }
        let title = "\(loser.displayTitle) (conflict copy)"
        // Start from loser.payload so Page 2+ (pages/back), todo schedules, location, color, stack, and unknown fields survive.
        var fields = loser.payload
        fields["type"] = .string(loser.type.rawValue)
        fields["title"] = .string(title)
        fields["content"] = loser.content
        fields["tags"] = .array(loser.tags.map(JSONValue.string))
        fields["createdAt"] = .int(loser.createdAt)
        fields.removeValue(forKey: "pinnedAt")
        if loser.type == .todo {
            fields["status"] = loser.payload["status"] ?? "open"
            fields["due"] = loser.payload["due"] ?? .null
            fields["completedAt"] = loser.payload["completedAt"] ?? .null
        }
        let targetVault = home ? (try defaultVaultId()) : loser.vaultId
        try write(newCard(vaultId: targetVault, fields))
    }

    /// Safely resolves a server-refused (`forbidden`) push when the server returned a canonical `server` copy:
    /// - Never discards sealed edits while locked.
    /// - Never downgrades a private, hidden, or encrypted vault's edit into an unprotected home vault.
    /// - Writes any conflict copy BEFORE overwriting the local card with `server` so a locked target vault cannot drop data.
    public func resolveRefusedPush(local: CardRecord, server: CardRecord) throws -> Bool {
        let decodedLocal = decode(local)
        let decodedServer = decode(server)
        if decodedLocal.sealed || (VaultCrypto.isEncrypted(local.payload) && keyring.key(local.vault_id) == nil) {
            return false
        }
        guard let current = try store.getCard(local.id), current.updated_at == local.updated_at else {
            return false
        }
        let sourceVault = try store.listVaults().first { $0.id == local.vault_id }
        let needsConflictCopy = !decodedLocal.deleted
            && decodedLocal.type != .tag
            && !decodedLocal.isBlank
            && (decodedLocal.title != decodedServer.title
                || decodedLocal.content != decodedServer.content
                || decodedLocal.morePages != decodedServer.morePages)
        if needsConflictCopy {
            if let sourceVault, sourceVault.isPrivate || sourceVault.hidden || sourceVault.isEncrypted {
                return false
            }
            let targetVaultId = try defaultVaultId()
            if keyring.isEncrypted(targetVaultId) && keyring.key(targetVaultId) == nil {
                return false
            }
            try saveConflictCopy(loser: local, winner: server, home: true)
        }
        return try forceRemote(server, ifUpdatedAt: local.updated_at)
    }

    // MARK: Meta

    public func meta<T: Decodable>(_ key: String, as type: T.Type) throws -> T? { try store.getMeta(key, as: type) }
    public func setMeta<T: Encodable>(_ key: String, _ value: T) throws { try store.setMeta(key, value) }

    // MARK: Translations

    public func listTranslations() throws -> [SavedTranslation] { try store.listTranslations() }
    public func putTranslation(_ t: SavedTranslation) throws { try store.putTranslation(t) }
    public func putTranslations(_ items: [SavedTranslation]) throws { try store.putTranslations(items) }
    public func deleteTranslations(_ ids: [String]) throws { try store.deleteTranslations(ids) }

    /// This device's ID, made once, sent with each push so the History page can tell this device's changes apart.
    public func deviceId() throws -> String {
        if let id = try store.getMeta("deviceId", as: String.self) { return id }
        let id = newCardId()
        try store.setMeta("deviceId", id)
        return id
    }

    /// Removes everything from the device, for signing out.
    public func clear() throws {
        try store.clear()
        recordMirror = nil
        parsed = [:]
        keyring.forgetAll()
        keyring.setVaults([])
        changeHandler?()
    }
}
