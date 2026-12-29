import Foundation
import NotesKit

/// Each account's feed posts scrolled past unopened (`src/ui/feedPasses.ts`). Nothing watches it: a pass counts from the next
/// time the feed is ranked, not while it's read.
@MainActor
final class FeedPassStore {
    static let shared = FeedPassStore()

    private var books: [String: FeedPassBook] = [:]
    /// Each account's spaces whose posts may be written to the device. Until they're known, nothing is.
    private var openSpaces: [String: Set<String>] = [:]

    static func storageKey(_ accountId: String) -> String { AppBuild.kept("feedPasses.v1:\(accountId)") }

    private static func usable(_ accountId: String) -> Bool { !accountId.isEmpty && accountId != "local" }

    private func book(_ accountId: String) -> FeedPassBook {
        if let known = books[accountId] { return known }
        let read = UserDefaults.standard.data(forKey: Self.storageKey(accountId)).map(FeedPassBook.init(stored:)) ?? FeedPassBook()
        books[accountId] = read
        return read
    }

    private func keep(_ book: FeedPassBook, _ accountId: String) {
        books[accountId] = book
        guard let open = openSpaces[accountId] else { return }
        if let data = book.encoded(openSpaces: open) {
            UserDefaults.standard.set(data, forKey: Self.storageKey(accountId))
        } else {
            UserDefaults.standard.removeObject(forKey: Self.storageKey(accountId))
        }
    }

    func passes(accountId: String) -> [String: FeedPass] { Self.usable(accountId) ? book(accountId).passes : [:] }

    func note(accountId: String, card: Card) {
        guard Self.usable(accountId) else { return }
        var book = book(accountId)
        book.note(card.id, comments: FeedPass.commentCount(card.feed), space: card.vaultId, nowMs: Repository.milliseconds())
        keep(book, accountId)
    }

    func forget(accountId: String, cardId: String) {
        guard Self.usable(accountId) else { return }
        var book = book(accountId)
        if book.forget(cardId) { keep(book, accountId) }
    }

    /// Takes the server's counts for the posts of `spaces`, the ones it was asked about. Nil from a server that doesn't count them.
    func take(accountId: String, _ server: [String: FeedPass]?, spaces: Set<String>, spaceOf: (String) -> String?) {
        guard Self.usable(accountId), let server else { return }
        var book = book(accountId)
        book.take(server, spaces: spaces, nowMs: Repository.milliseconds(), spaceOf: spaceOf)
        keep(book, accountId)
    }

    /// Says which spaces have no PIN and aren't hidden: the device keeps no other's posts, nor those of one given a PIN since.
    func setOpenSpaces(_ open: Set<String>, accountId: String) {
        guard Self.usable(accountId), openSpaces.updateValue(open, forKey: accountId) != open else { return }
        keep(book(accountId), accountId)
    }

    /// As spaces lock. What's on the device is only of open ones, and is read again.
    func clearMemory() { books = [:] }

    func clear(accountId: String) {
        books[accountId] = nil
        openSpaces[accountId] = nil
        UserDefaults.standard.removeObject(forKey: Self.storageKey(accountId))
    }

    /// As Reset learned signals does.
    func forgetAll(accountId: String) {
        guard Self.usable(accountId) else { return }
        keep(FeedPassBook(), accountId)
    }
}
