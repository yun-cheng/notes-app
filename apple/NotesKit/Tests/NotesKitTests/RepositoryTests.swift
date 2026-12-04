import Foundation
import Testing

@testable import NotesKit

final class Clock: @unchecked Sendable {
    var now: Int64 = 1_000
    var ids = 0
    func tick() -> Int64 {
        now += 1
        return now
    }
    func id() -> String {
        ids += 1
        return "id-\(ids)"
    }
}

let personal = Vault(id: "v1", name: "Personal", owner_id: "u1", lock: .none, ai_access: .off, created_at: 1, pin: nil, hidden: false)

func makeRepo(_ clock: Clock = Clock()) async throws -> Repository {
    let repo = try Repository(path: ":memory:", now: { clock.tick() }, newId: { clock.id() })
    _ = try await repo.applyAccess(vaults: [personal], shared: [])
    return repo
}

@Suite struct CardTests {
    @Test func keepsFieldsItDoesNotKnow() throws {
        let text = #"{"type":"note","title":"Hi","content":{"type":"doc","content":[{"type":"callout","attrs":{"tone":"warm"}}]},"tags":[],"futureField":{"a":[1,2.5,true,null]}}"#
        let payload = try JSON.decode([String: JSONValue].self, from: text)
        let again = try JSON.decode([String: JSONValue].self, from: try JSON.string(payload))
        #expect(again == payload)
        #expect(again["futureField"]?["a"] == [1, .double(2.5), true, nil])
    }

    @Test func plainTextAndBlankness() {
        let doc: JSONValue = ["type": "doc", "content": [
            ["type": "paragraph", "content": [["type": "text", "text": "See "], ["type": "cardLink", "attrs": ["id": "c2", "label": "Old"]]]],
            ["type": "paragraph", "content": [["type": "text", "text": "next"]]],
        ]]
        #expect(Doc.plainText(doc) == "See Old next")
        #expect(Doc.plainText(doc, titleOf: { _, _ in "New" }) == "See New next")
        #expect(Doc.linkedCardIds(doc) == ["c2"])
        var card = Card(id: "a", vaultId: "v", updatedAt: 1, deleted: false, seq: 0, payload: ["type": "note", "title": "", "tags": [], "content": Doc.empty])
        #expect(card.isBlank)
        card.content = ["type": "doc", "content": [["type": "photo", "attrs": ["id": "p1"]]]]
        #expect(!card.isBlank)
    }

    @Test func dateKeys() {
        #expect(DateKey.adding(1, to: "2026-02-28") == "2026-03-01")
        #expect(DateKey.adding(-1, to: "2026-01-01") == "2025-12-31")
    }
}

@Suite struct RepositoryTests {
    @Test func createsAndUpdatesCards() async throws {
        let repo = try await makeRepo()
        let note = try await repo.createNote(title: "First")
        #expect(note.vaultId == "v1")
        try await repo.update(note.id) { $0.title = "Renamed" }
        #expect(try await repo.card(note.id)?.title == "Renamed")

        let todo = try await repo.createTodo(title: "Buy milk", due: "2026-11-12")
        try await repo.setDone(todo.id, true)
        let done = try #require(try await repo.card(todo.id))
        #expect(done.isDone && done.completedAt != nil && done.due == "2026-11-12")
    }

    @Test func everyCardReadAgainShowsWhatChanged() async throws {
        let repo = try await makeRepo()
        let a = try await repo.createNote(title: "A")
        let b = try await repo.createNote(title: "B")
        #expect(try await repo.allCards().map(\.title).sorted() == ["A", "B"])
        // Read again: one renamed, one marked sent, and one new.
        try await repo.update(a.id) { $0.title = "A2" }
        try await repo.markSynced(id: b.id, updatedAt: b.updatedAt, seq: 9)
        _ = try await repo.createNote(title: "C")
        let all = try await repo.allCards()
        #expect(all.map(\.title).sorted() == ["A2", "B", "C"])
        #expect(all.first { $0.id == b.id }?.seq == 9)
    }

    @Test func incrementalIndexMatchesFullRebuild() async throws {
        let repo = try await makeRepo()
        let tagWork = try await repo.createTag(title: "Work")
        let n1 = try await repo.createNote(title: "First", tags: [tagWork.id])
        let td1 = try await repo.createTodo(title: "Buy milk", due: "2026-11-20", tags: [tagWork.id])

        var idx = CardIndex(try await repo.allCards())
        func check() async throws {
            let all = try await repo.allCards()
            let inc = idx.updating(nextCards: all)
            let fresh = CardIndex(all)
            #expect(inc.live.map(\.id) == fresh.live.map(\.id))
            #expect(inc.todos.map(\.id) == fresh.todos.map(\.id))
            #expect(inc.trash.map(\.id) == fresh.trash.map(\.id))
            #expect(inc.tags.map(\.id) == fresh.tags.map(\.id))
            #expect(inc.stackOf == fresh.stackOf)
            #expect(Set(inc.backlinks.keys) == Set(fresh.backlinks.keys))
            for (k, list) in fresh.backlinks {
                #expect(Set(inc.backlinks[k]?.map { "\($0.from.id):\($0.kind)" } ?? []) == Set(list.map { "\($0.from.id):\($0.kind)" }))
            }
            idx = inc
        }

        // Tick todo
        try await repo.setDone(td1.id, true)
        try await check()
        // Add a link and archive note
        try await repo.update(n1.id) { c in
            c.archived = true
            c.content = ["type": "doc", "content": [["type": "paragraph", "content": [["type": "cardLink", "attrs": ["id": .string(td1.id), "label": "Buy milk"]]]]]]
        }
        try await check()
        // Trash todo
        try await repo.setDeleted(td1.id, true)
        try await check()
        // Add a stack and drop a card
        _ = try await repo.createNote(title: "Deck", stack: [n1.id])
        try await check()
        try await repo.dropCards([td1.id])
        try await check()
    }

    @Test func blankNewCardsStayLocal() async throws {
        let repo = try await makeRepo()
        _ = try await repo.createNote()
        let named = try await repo.createNote(title: "Kept")
        #expect(try await repo.pushable().map(\.id) == [named.id])
    }

    @Test func anOldDiaryCardReadsAsANoteOnItsDay() async throws {
        let repo = try await makeRepo()
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(identifier: "Asia/Taipei")!
        // Started on the 10th, for the 11th: it reads as written at the end of the 11th.
        let started = Int64(calendar.date(from: DateComponents(year: 2026, month: 11, day: 10, hour: 9))!.timeIntervalSince1970 * 1000)
        let old: [String: JSONValue] = ["type": "diary", "date": "2026-11-11", "createdAt": .int(started), "title": "", "tags": [], "content": Doc.empty]
        let modern = modernPayload(old, calendar: calendar)
        #expect(modern["type"] == "note" && modern["date"] == nil)
        let end = Int64(calendar.date(from: DateComponents(year: 2026, month: 11, day: 11, hour: 23, minute: 59, second: 59, nanosecond: 999_000_000))!.timeIntervalSince1970 * 1000)
        #expect(modern["createdAt"]?.intValue == end)
        // Written on its day: its time stays.
        let sameDay = Int64(calendar.date(from: DateComponents(year: 2026, month: 11, day: 11, hour: 8))!.timeIntervalSince1970 * 1000)
        #expect(modernPayload(["type": "diary", "date": "2026-11-11", "createdAt": .int(sameDay)], calendar: calendar)["createdAt"]?.intValue == sameDay)

        let record = CardRecord(id: "diary:v1:2026-11-11", vault_id: "v1", updated_at: 5, deleted: false, seq: 2, payload: #"{"type":"diary","date":"2026-11-11","title":"","tags":[],"content":{"type":"doc"}}"#)
        try await repo.applyRemote([record])
        #expect(try await repo.card(record.id)?.type == .note)
    }

    @Test func pagesKeepBlankOnesInTheMiddleOnly() throws {
        let words = { (text: String) -> JSONValue in ["type": "doc", "content": [["type": "paragraph", "content": [["type": "text", "text": .string(text)]]]]] }
        var card = Card(id: "c", vaultId: "v1", updatedAt: 1, deleted: false, seq: 0, payload: ["type": "note", "back": words("Old back")])
        #expect(card.turnPages == [words("Old back")])
        card.morePages = [words("Two"), Doc.empty, words("Four"), Doc.empty]
        #expect(card.morePages == [words("Two"), Doc.empty, words("Four")])
        #expect(card.turnPages == [words("Two"), words("Four")])
        #expect(card.payload["back"] == .null)
        card.morePages = [Doc.empty]
        #expect(card.payload["pages"] == .null)
    }

    @Test func remoteChangesNeverOverwriteUnpushedOnes() async throws {
        let repo = try await makeRepo()
        let note = try await repo.createNote(title: "Mine")
        let remote = CardRecord(id: note.id, vault_id: "v1", updated_at: 5, deleted: false, seq: 9, payload: #"{"type":"note","title":"Theirs","content":{"type":"doc"},"tags":[]}"#)
        try await repo.applyRemote([remote])
        #expect(try await repo.card(note.id)?.title == "Mine")

        let pushed = try #require(try await repo.pushable().first)
        try await repo.markSynced(id: note.id, updatedAt: pushed.updated_at, seq: 3)
        #expect(try await repo.pushable().isEmpty)
        try await repo.applyRemote([remote])
        #expect(try await repo.card(note.id)?.title == "Theirs")
    }

    @Test func lostAccessRemovesCards() async throws {
        let repo = try await makeRepo()
        let other = Vault(id: "v2", name: "Team", owner_id: "u2", lock: .none, ai_access: .off, created_at: 2, pin: nil, hidden: false, role: .editor)
        #expect(try await repo.applyAccess(vaults: [personal, other], shared: []))
        _ = try await repo.createNote(title: "Team note", vaultId: "v2")
        #expect(try await repo.applyAccess(vaults: [personal], shared: []) == false)
        #expect(try await repo.allCards().isEmpty)
    }
}

@Suite struct EncryptionTests {
    // Made by the web app's crypto/vaultKeys.ts.
    static let rawKey = "NumxWqjRaxqTH/cZae5pbj+iXJYtaaJ6QGZudOs8NFE="
    static let encryption: JSONValue = [
        "version": 1,
        "kdf": ["name": "argon2id", "salt": "UdG8McNxBKga+AkND5BO6A==", "memory": 64, "iterations": 1, "parallelism": 1],
        "wrapped": "j9QUtfKym3mFCfhZLA06kYQaLDWCy3RBHP57Cw0dtC4r9bzkzFpdEHYerFEw85H4Dm6S1TY9w9Bol5d/",
        "recovery": "2Im3QIq3MJ3aTelWXJR71EMlK1yyjleLNu/Akta1vIu5tY9jtQ0n0BqIymb5z6Agm6SyfU0JTi74g1d9",
    ]
    static let recoveryKey = "4J66-R6XW-KDJY-9XRC-CN6B-GR8T-HEA9-YJRK"
    static let payload =
        "e1:IUhZ3PNrJsDhgwfcJzFiTstho5VHFxnJG19z0mSLpaoEU4us3VbaUYEnCEzxZbYqx+BWKONybxFIg7/fNfEvNoWrb+7QSBUcvWYA5BNtoarJRYksnWM8aF7CixHFqlaDNDhMgEj5BCY0Cp1O"

    @Test func readsTheWebAppsCiphertext() throws {
        let key = try #require(VaultCrypto.unlock(encryption: Self.encryption, recoveryKey: Self.recoveryKey.lowercased()))
        #expect(key.withUnsafeBytes { Data($0).base64EncodedString() } == Self.rawKey)
        #expect(VaultCrypto.unlock(encryption: Self.encryption, recoveryKey: "0000-0000-0000-0000-0000-0000-0000-0000") == nil)
        let text = try #require(VaultCrypto.decryptPayload(key, Self.payload, cardId: "card-1", vaultId: "vault-1"))
        #expect(text.contains(#""title":"Secret""#))
        // Bound to its card: the same ciphertext under another ID doesn't open.
        #expect(VaultCrypto.decryptPayload(key, Self.payload, cardId: "card-2", vaultId: "vault-1") == nil)
    }

    @Test func lockedCardsAreSealedUntilTheKeyArrives() async throws {
        let clock = Clock()
        let repo = try Repository(path: ":memory:", now: { clock.tick() }, newId: { clock.id() })
        var secret = Vault(id: "vault-1", name: "Private", owner_id: "u1", lock: .pin, ai_access: .off, created_at: 1, pin: nil, hidden: false)
        secret.encryption = Self.encryption
        _ = try await repo.applyAccess(vaults: [personal, secret], shared: [])
        try await repo.applyRemote([CardRecord(id: "card-1", vault_id: "vault-1", updated_at: 1, deleted: false, seq: 1, payload: Self.payload)])

        let sealed = try #require(try await repo.card("card-1"))
        #expect(sealed.sealed && sealed.title.isEmpty)
        #expect(try await repo.update("card-1") { $0.title = "x" } == nil)

        repo.keyring.set("vault-1", key: try #require(VaultCrypto.unlock(encryption: Self.encryption, recoveryKey: Self.recoveryKey)))
        try await repo.update("card-1") { $0.title = "Still secret" }
        let stored = try #require(try await repo.pushable().first)
        #expect(stored.payload.hasPrefix("e1:") && !stored.payload.contains("Still secret"))
        #expect(try await repo.card("card-1")?.title == "Still secret")
    }
}

@Suite struct ChangeLogTests {
    static let me = "u1"
    static let vaults = [
        Vault(id: "vault-u1", name: "Personal", owner_id: "u1", lock: .none, ai_access: .off, created_at: 1, pin: nil, hidden: false),
        Vault(id: "diary-u1", name: "Diary", owner_id: "u1", lock: .pin, ai_access: .off, created_at: 2, pin: nil, hidden: false),
    ]

    func repo(_ clock: Clock = Clock()) async throws -> Repository {
        let repo = try Repository(path: ":memory:", now: { clock.tick() }, newId: { clock.id() })
        _ = try await repo.applyAccess(vaults: Self.vaults, shared: [])
        await repo.setMainVault("vault-u1")
        return repo
    }

    @Test func undoAndRedoAnEdit() async throws {
        let repo = try await repo()
        let note = try await repo.createNote(title: "First")
        try await repo.update(note.id) { $0.title = "Second" }
        #expect(try await repo.undo() == 1)
        #expect(try await repo.card(note.id)?.title == "First")
        #expect(try await repo.redo() == 1)
        #expect(try await repo.card(note.id)?.title == "Second")
        // Undoing the making of a card puts it in the Trash.
        _ = try await repo.undo()
        _ = try await repo.undo()
        #expect(try await repo.card(note.id)?.deleted == true)
    }

    @Test func typingJoinsOneChangeAndALaterEditBlocksUndo() async throws {
        let clock = Clock()
        let repo = try await repo(clock)
        let note = try await repo.createNote(content: Doc.fromText("a"))
        for word in ["ab", "abc", "abcd"] { try await repo.update(note.id, typed: true) { $0.content = Doc.fromText(word) } }
        #expect(try await repo.changes().count == 2)
        #expect(Changes.describe(try await repo.changes().last!.change) == "Edited")
        // Changed on another device since: undo leaves it alone.
        try await repo.applyRemote([])
        try await repo.update(note.id, group: "other") { $0.payload["color"] = "blue" }
        _ = try await repo.undo()
        #expect(try await repo.card(note.id)?.color == nil)
        _ = try await repo.undo()
        #expect(try await repo.card(note.id)?.content == Doc.fromText("a"))
    }

    @Test func savingTheBoxMakesTagsOnceAndIsOneUndo() async throws {
        let repo = try await repo()
        let context = SaveContext(accountId: Self.me, vaults: Self.vaults, locked: [], index: CardIndex(try await repo.allCards()), sharedInto: [:])
        let entries = EntryParser.parseEntries("Idea #diary\n[] milk #shop\n[] eggs #Shop @tomorrow", today: "2026-11-12")
        guard case .saved(let ids, _) = try await repo.save(entries, in: context), ids.count == 3 else { Issue.record("not saved"); return }
        let cards = try await repo.allCards()
        let tags = cards.filter { $0.type == .tag }
        #expect(tags.map(\.title) == ["shop"] && tags.first?.keptToVault == true && tags.first?.vaultId == "vault-u1")
        #expect(try await repo.card(ids[0])?.vaultId == "diary-u1")
        #expect(try await repo.card(ids[2])?.due == "2026-11-13")
        // A locked Diary keeps everything in the box.
        let locked = SaveContext(accountId: Self.me, vaults: Self.vaults, locked: ["diary-u1"], index: CardIndex(cards), sharedInto: [:])
        #expect(try await repo.save(EntryParser.parseEntries("x\n[] y #diary", today: "2026-11-12"), in: locked) == .unlock(vaultId: "diary-u1"))
        #expect(try await repo.undo() == 4)
        #expect(try await repo.allCards().allSatisfy(\.deleted))
    }

    @Test func writtenOutsideASpaceGoesToQuickNotes() async throws {
        let repo = try await repo()
        let quick = Vault(id: "notes-u1", name: "Inbox", owner_id: "u1", lock: .none, ai_access: .off, created_at: 3, pin: nil, hidden: false)
        let context = SaveContext(accountId: Self.me, vaults: Self.vaults + [quick], locked: [], index: CardIndex([]), sharedInto: [:])
        guard case .saved(let ids, _) = try await repo.save(EntryParser.parseEntries("x #idea\ny", today: "2026-11-12"), SaveOptions(), in: context) else { Issue.record("not saved"); return }
        #expect(try await repo.card(ids[0])?.vaultId == "notes-u1")
        #expect(try await repo.allCards().first { $0.type == .tag }?.vaultId == "notes-u1")
        // Written in a space, it stays there.
        guard case .saved(let into, _) = try await repo.save(EntryParser.parseEntries("z", today: "2026-11-12"), SaveOptions(vaultId: "vault-u1"), in: context) else { Issue.record("not saved"); return }
        #expect(try await repo.card(into[0])?.vaultId == "vault-u1")
    }

    @Test func aRepeatingTodoMovesOnWhenTicked() async throws {
        let repo = try await repo()
        let todo = try await repo.createTodo(title: "Gym", due: "2026-11-12", repeat: Repeat(unit: .week, every: 1))
        #expect(try await repo.setDone(todo.id, true, today: "2026-11-12") == "2026-11-19")
        #expect(try await repo.card(todo.id)?.isDone == false)
    }
}

@Suite struct BackupTests {
    @Test func aBackupRestoresAndMarkdownZips() async throws {
        let repo = try await makeRepo()
        let note = try await repo.createNote(title: "Kept", content: Doc.fromText("Hello"))
        let data = try Backup.make(vaults: [personal], cards: [note])
        let other = try await makeRepo()
        let cards = try Backup.parse(data)
        let result = try await other.importBackup(cards)
        let restored = try await other.card(note.id)
        #expect(result.added == 1 && restored?.title == "Kept")
        #expect(try await other.importBackup(cards).skipped == 1)
        #expect(throws: Error.self) { try Backup.parse(Data("{\"format\":\"x\"}".utf8)) }
        // A diary card from an old web backup comes back as a note.
        let old = #"{"format":"notes-app-backup","version":1,"vaults":[],"cards":[{"id":"d1","vaultId":"v1","updatedAt":5,"createdAt":5,"type":"diary","date":"2026-11-01","title":"","content":{"type":"doc"},"tags":[]}]}"#
        #expect(try Backup.parse(Data(old.utf8)).first?.type == .note)
        let files = Backup.markdownFiles(CardIndex([note]))
        #expect(files.first?.path == "notes/Kept.md" && files.first?.text.contains("title: \"Kept\"") == true)
        let zip = Backup.zip(files)
        #expect(zip.prefix(4) == Data([0x50, 0x4B, 0x03, 0x04]) && Backup.crc32(Data("abc".utf8)) == 0x3524_41C2)
    }

    @Test func cardsFromAnotherAccountGoIntoThisAccountsOwnVault() async throws {
        let repo = try Repository(path: ":memory:")
        let shared = Vault(id: "vault-team", name: "Team", owner_id: "u2", lock: .none, ai_access: .off, created_at: 1, pin: nil, hidden: false)
        let own = Vault(id: "vault-u1", name: "Personal", owner_id: "u1", lock: .none, ai_access: .off, created_at: 5, pin: nil, hidden: false)
        _ = try await repo.applyAccess(vaults: [shared, own], shared: [])
        await repo.setMainVault("vault-u1")
        let card = Card(id: "c-from-u3", vaultId: "vault-u3", updatedAt: 9, deleted: false, seq: 0, payload: ["type": "note", "title": "Mine"])
        _ = try await repo.importBackup([card])
        #expect(try await repo.card("c-from-u3")?.vaultId == "vault-u1")
    }
}
