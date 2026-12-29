package dev.notesapp.core

/**
 * Which entries of a linked chat's space may go to Telegram as new messages. A message sent by mistake reaches other
 * people, so every app asks this one rule, tried on the same examples in each (`spec/vectors/telegram-send.json`; port of
 * web's `src/telegram/sendRule.ts`).
 */
object TelegramSendRule {
    /** An entry older than this is never sent by itself: whatever makes old entries look new, they stay in the app. */
    const val MOST_AGE_TO_SEND = 24 * 60 * 60 * 1000L

    /** More messages than this, each left waiting for a while, aren't something one person wrote: none of them is sent. */
    const val MOST_WAITING = 30
    const val WAITED = 10 * 60 * 1000L

    enum class NotSent(val key: String) {
        NOT_AN_ENTRY("not-an-entry"),
        IN_TELEGRAM("in-telegram"),
        NOT_MINE("not-mine"),
        BEFORE_LINKING("before-linking"),
        DISAPPEARS("disappears"),
        COPY("copy"),
        OLD("old"),
    }

    /** Why an entry isn't sent to Telegram as a new message, or null when it is. */
    fun whyNot(card: Card, me: String, since: Long, now: Long, autoDelete: Boolean): NotSent? = when {
        !card.isEntry || card.deleted || card.template || card.isService || card.call != null -> NotSent.NOT_AN_ENTRY
        card.telegram != null -> NotSent.IN_TELEGRAM
        // One with no author may be someone else's words.
        card.author?.id != me -> NotSent.NOT_MINE
        card.createdAt < since -> NotSent.BEFORE_LINKING
        card.viewOnce || card.expiresAt != null || autoDelete -> NotSent.DISAPPEARS
        ConflictCopy.isOne(card) -> NotSent.COPY
        now - card.createdAt > MOST_AGE_TO_SEND -> NotSent.OLD
        else -> null
    }

    /**
     * Which of one chat's entries still to be sent are held back, there being too many at once. Photos added together
     * count as one, and entries only just written go however many there are.
     */
    fun heldAsTooMany(waiting: List<Card>, now: Long): List<Card> {
        val waited = waiting.filter { now - it.createdAt > WAITED }
        return if (waited.distinctBy { c -> c.batch?.ifEmpty { null } ?: c.id }.size > MOST_WAITING) waited else emptyList()
    }

    /** What the person is told about entries held back for being too many at once. */
    fun heldForNumber(n: Int): String = "$n entries were waiting to go to Telegram at once, so they weren’t sent."

    /** What the person is told about entries held back for their age. */
    fun heldForAge(n: Int): String =
        if (n == 1) "An entry written over a day ago wasn’t sent to Telegram." else "$n entries written over a day ago weren’t sent to Telegram."
}
