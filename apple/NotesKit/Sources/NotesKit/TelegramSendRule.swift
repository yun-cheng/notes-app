import Foundation

/// Which entries of a linked chat's space may go to Telegram as new messages. A message sent by mistake reaches other
/// people, so every app asks this one rule, tried on the same examples in each (`spec/vectors/telegram-send.json`; port
/// of web's `src/telegram/sendRule.ts`).
public enum TelegramSendRule {
    /// An entry older than this is never sent by itself: whatever makes old entries look new, they stay in the app.
    public static let mostAgeToSend: Int64 = 24 * 60 * 60 * 1000

    /// More messages than this, each left waiting for a while, aren't something one person wrote: none of them is sent.
    public static let mostWaiting = 30
    public static let waited: Int64 = 10 * 60 * 1000

    public enum NotSent: String, Sendable {
        case notAnEntry = "not-an-entry"
        case inTelegram = "in-telegram"
        case notMine = "not-mine"
        case beforeLinking = "before-linking"
        case disappears
        case copy
        case old
    }

    /// Why an entry isn't sent to Telegram as a new message, or nil when it is.
    public static func whyNot(_ card: Card, me: String, since: Int64, now: Int64, autoDelete: Bool) -> NotSent? {
        if !card.isEntry || card.deleted || card.template || card.isService || card.call != nil { return .notAnEntry }
        if card.telegram != nil { return .inTelegram }
        // One with no author may be someone else's words.
        if card.author?.id != me { return .notMine }
        if card.createdAt < since { return .beforeLinking }
        if card.viewOnce || (card.expiresAt ?? 0) > 0 || autoDelete { return .disappears }
        if ConflictCopy.isOne(card) { return .copy }
        if now - card.createdAt > mostAgeToSend { return .old }
        return nil
    }

    /// Which of one chat's entries still to be sent are held back, there being too many at once. Photos added together
    /// count as one, and entries only just written go however many there are.
    public static func heldAsTooMany(_ waiting: [Card], now: Int64) -> [Card] {
        let long = waiting.filter { now - $0.createdAt > waited }
        let messages = Set(long.map { c in c.batch.flatMap { $0.isEmpty ? nil : $0 } ?? c.id })
        return messages.count > mostWaiting ? long : []
    }

    /// What the person is told about entries held back for being too many at once.
    public static func heldForNumber(_ n: Int) -> String {
        "\(n) entries were waiting to go to Telegram at once, so they weren’t sent."
    }

    /// What the person is told about entries held back for their age.
    public static func heldForAge(_ n: Int) -> String {
        n == 1 ? "An entry written over a day ago wasn’t sent to Telegram." : "\(n) entries written over a day ago weren’t sent to Telegram."
    }
}
