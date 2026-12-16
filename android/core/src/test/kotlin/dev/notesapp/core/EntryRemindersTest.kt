package dev.notesapp.core

import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNotNull
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import java.time.LocalDateTime
import java.time.ZoneId
import java.util.Locale

class EntryRemindersTest {
    private val utc = ZoneId.of("UTC")

    @Test
    fun `builds Telegram-style presets in ascending future order`() {
        val morning = LocalDateTime.of(2026, 12, 16, 10, 0).atZone(utc).toInstant().toEpochMilli()
        val presets = EntryReminders.buildPresets(morning, utc, Locale.US)
        assertEquals(listOf("20m", "1h", "3h", "tonight", "tomorrow", "next-mon"), presets.map { it.id })
        assertTrue(presets.all { it.at > morning })

        val lateEvening = LocalDateTime.of(2026, 12, 16, 19, 45).atZone(utc).toInstant().toEpochMilli()
        val latePresets = EntryReminders.buildPresets(lateEvening, utc, Locale.US)
        assertFalse(latePresets.any { it.id == "tonight" })

        // Sunday omits "next-mon" because tomorrow IS Monday; Monday includes "next-mon" (7 days away).
        val sunday = LocalDateTime.of(2026, 12, 20, 10, 0).atZone(utc).toInstant().toEpochMilli()
        assertFalse(EntryReminders.buildPresets(sunday, utc, Locale.US).any { it.id == "next-mon" })
        val monday = LocalDateTime.of(2026, 12, 21, 10, 0).atZone(utc).toInstant().toEpochMilli()
        assertTrue(EntryReminders.buildPresets(monday, utc, Locale.US).any { it.id == "next-mon" })
    }

    @Test
    fun `formats reminder times, badges, and parses local date time`() {
        val now = LocalDateTime.of(2026, 12, 16, 14, 0).atZone(utc).toInstant().toEpochMilli()
        assertEquals("Due now", EntryReminders.formatReminderTime(now - 1_000, now, utc, Locale.US))
        assertEquals("in 20m", EntryReminders.formatReminderTime(now + 20 * 60_000, now, utc, Locale.US))
        assertEquals("20m", EntryReminders.formatReminderBadge(now + 20 * 60_000, now, utc, Locale.US))
        // 59m45s must not render as "in 60m" or "60m".
        assertFalse(EntryReminders.formatReminderTime(now + 59 * 60_000 + 45_000, now, utc, Locale.US).contains("60m"))
        assertFalse(EntryReminders.formatReminderBadge(now + 59 * 60_000 + 45_000, now, utc, Locale.US).contains("60m"))
        assertTrue(EntryReminders.formatReminderTime(now + 2 * 3_600_000, now, utc, Locale.US).startsWith("Today "))
        val tomorrow = LocalDateTime.of(2026, 12, 17, 9, 0).atZone(utc).toInstant().toEpochMilli()
        assertTrue(EntryReminders.formatReminderTime(tomorrow, now, utc, Locale.US).startsWith("Tomorrow "))
        val nextYear = LocalDateTime.of(2027, 1, 5, 9, 0).atZone(utc).toInstant().toEpochMilli()
        assertTrue(EntryReminders.formatReminderTime(nextYear, now, utc, Locale.US).contains("2027"))

        val parsed = EntryReminders.parseLocalDateTime("2026-12-20", "15:45", utc)
        assertEquals(LocalDateTime.of(2026, 12, 20, 15, 45).atZone(utc).toInstant().toEpochMilli(), parsed)
        assertNull(EntryReminders.parseLocalDateTime("2026-02-31", "09:00", utc))
        assertNull(EntryReminders.parseLocalDateTime("bad", "09:00", utc))
    }

    @Test
    fun `converts sent cards to clean scheduled payloads and back while stripping sent-only state`() {
        val sendAt = 1_800_000_000_000L
        val sent = Card(
            id = "c1",
            vaultId = "v1",
            updatedAt = 1_700_000_000_500L,
            deleted = false,
            seq = 42L,
            payload = jobj(
                "type" to j("todo"),
                "title" to j("Pay rent"),
                "content" to Doc.fromText("Wire transfer"),
                "tags" to JsonArray(listOf(j("bills"))),
                "color" to j("blue"),
                "due" to j("2026-12-20"),
                "dueTime" to j("09:00"),
                "waiting" to j(true),
                "status" to j("open"),
                "createdAt" to j(1_700_000_000_000L),
                "pinnedAt" to j(1_700_000_000_100L),
                "archived" to j(false),
                "position" to j(5),
                "editedAt" to j(1_700_000_000_200L),
                "telegram" to jobj("chat" to j("tg1"), "id" to j(99)),
                "reactions" to jobj("👍" to JsonArray(listOf(j("u1")))),
            ),
        )

        val payload = EntryReminders.cardToScheduledPayload(sent, sendAt, CardAuthor("u2", "Alice"))
        assertEquals("todo", payload["type"].str)
        assertEquals("Pay rent", payload["title"].str)
        assertEquals(sendAt, payload["createdAt"].long)
        assertEquals("2026-12-20", payload["due"].str)
        assertEquals("blue", payload["color"].str)
        assertNull(payload["pinnedAt"])
        assertNull(payload["telegram"])
        assertNull(payload["reactions"])
        assertNull(payload["position"])
        assertNull(payload["editedAt"])
        assertEquals("Alice", payload["author"]["name"].str)

        val item = ScheduledCardItem("sched-1", "v1", "u2", sendAt, payload.toString(), true, "me", 1L, sendAt - 10)
        val synth = EntryReminders.scheduledToCard(item, payload)
        assertNotNull(synth)
        assertEquals("sched-1", synth!!.id)
        assertEquals(sendAt, synth.createdAt)
        assertEquals(listOf("bills"), synth.tags)
        assertEquals(CardColor.blue, synth.color)

        // Tag payloads are rejected.
        assertNull(EntryReminders.scheduledToCard(item, jobj("type" to j("tag"), "title" to j("Work"))))
    }

    @Test
    fun `encrypts, decrypts, and redacts E2EE scheduled cards and enforces scheduling rules`() {
        val keyring = Keyring()
        val vault = Vault(id = "v-enc", owner_id = "u1", name = "Secret", lock = "pin", encryption = j("e1"), role = "owner", members = 2)
        keyring.setVaults(listOf(vault))
        val key = ByteArray(32) { (it + 7).toByte() }
        keyring.set("v-enc", key)

        val sendAt = 1_800_000_000_000L
        val payload = jobj("type" to j("note"), "title" to j("Secret draft"), "content" to Doc.fromText("Top secret"), "tags" to JsonArray(emptyList()))
        val sealed = EntryReminders.encodeScheduledPayload(keyring, payload, "s1", "v-enc", sendAt)
        assertTrue(VaultCrypto.isEncrypted(sealed))
        assertEquals("Encrypted scheduled message", EntryReminders.scheduledPayloadPreview(sealed))

        val item = ScheduledCardItem("s1", "v-enc", "u1", sendAt, sealed, false, "me", 1L, 1L)
        assertNull(EntryReminders.decodeScheduledCard(keyring, item, locked = true))
        val decoded = EntryReminders.decodeScheduledCard(keyring, item, locked = false)
        assertNotNull(decoded)
        assertEquals("Secret draft", decoded!!.title)
        assertEquals(sendAt, decoded.createdAt)

        // Date range extension for future scheduled items.
        assertEquals("2026-02-01" to "2026-02-28", EntryReminders.whenRangeForScheduled("this-month", "2026-02-15"))
        assertEquals("2026-01-01" to "2026-12-31", EntryReminders.whenRangeForScheduled("this-year", "2026-12-16"))

        // Permissions & eligibility.
        assertTrue(EntryReminders.canRemindEveryone(vault))
        assertFalse(EntryReminders.canRemindEveryone(vault.copy(role = "viewer")))
        assertFalse(EntryReminders.canRemindEveryone(vault.copy(members = 1)))
        assertFalse(EntryReminders.canRemindEveryone(vault.copy(withheld = true)))
        assertFalse(EntryReminders.canRemindEveryone(vault.copy(role = "editor", chat = VaultChatSettings(onlyAdminsPost = true))))
        assertTrue(EntryReminders.canRemindEveryone(vault.copy(role = "owner", chat = VaultChatSettings(onlyAdminsPost = true))))

        val ownRem = EntryReminderItem("r1", "c1", "v-enc", "u1", sendAt, "me", "", 1L, 2L)
        val sharedRem = EntryReminderItem("r2", "c1", "v-enc", "u2", sendAt, "everyone", "", 1L, 2L)
        assertTrue(EntryReminders.canEditReminder(ownRem, "u1", vault, viewOnly = false))
        assertFalse(EntryReminders.canEditReminder(ownRem, "u1", vault, viewOnly = true))
        assertTrue(EntryReminders.canEditReminder(sharedRem, "u1", vault, viewOnly = false))
        assertFalse(EntryReminders.canEditReminder(sharedRem, "u1", vault.copy(role = "editor", chat = VaultChatSettings(onlyAdminsPost = true)), viewOnly = false))

        val normalCard = Card("c1", "v-enc", 1L, false, 1L, jobj("type" to j("note"), "title" to j("Hi"), "content" to Doc.empty))
        assertTrue(EntryReminders.canScheduleExistingCard(normalCard, vault, emptySet(), canManage = true, viewOnly = false))
        assertFalse(EntryReminders.canScheduleExistingCard(normalCard, vault, setOf("v-enc"), canManage = true, viewOnly = false))
        assertFalse(EntryReminders.canScheduleExistingCard(normalCard, vault, emptySet(), canManage = true, viewOnly = true))
        assertFalse(EntryReminders.canScheduleExistingCard(normalCard, vault, emptySet(), canManage = false, viewOnly = false))
        val serviceCard = normalCard.copy(payload = JsonObject(normalCard.payload + ("service" to j("pinned"))))
        assertFalse(EntryReminders.canScheduleExistingCard(serviceCard, vault, emptySet(), canManage = true, viewOnly = false))

        // StreamFilter.reminder integration.
        val rf = StreamFilter(vaultId = "v-enc", reminder = true)
        assertTrue(rf.isFiltered)
        assertFalse(rf.mixesSpaces)
        assertTrue(rf.journalPath.contains("reminder=1"))
    }

    @Test
    fun `ServerApi hits exact entry-reminders and scheduled-cards endpoints`() = runBlocking {
        val seen = mutableListOf<Pair<String, String>>()
        val transport = Transport { req ->
            val path = req.url.removePrefix("https://notes.test")
            seen.add(req.method to path)
            val body = when {
                req.method == "GET" && path == "/api/entry-reminders" ->
                    """{"reminders":[{"id":"r1","cardId":"c1","vaultId":"v1","userId":"u1","remindAt":1800000000000,"scope":"me","title":"Hi","createdAt":10,"updatedAt":20}],"scheduled":[{"id":"s1","vaultId":"v1","userId":"u1","sendAt":1800000060000,"payload":"{}","remind":true,"remindScope":"me","createdAt":10,"updatedAt":20}],"serverNow":1799999000000}"""
                req.method == "POST" && path == "/api/entry-reminders" ->
                    """{"reminder":{"id":"r1","cardId":"c1","vaultId":"v1","userId":"u1","remindAt":1800000000000,"scope":"me","title":"Hi","createdAt":10,"updatedAt":20}}"""
                req.method == "PATCH" && path == "/api/entry-reminders/r1" ->
                    """{"reminder":{"id":"r1","cardId":"c1","vaultId":"v1","userId":"u1","remindAt":1800000120000,"scope":"everyone","title":"Hi","createdAt":10,"updatedAt":30}}"""
                req.method == "DELETE" && path == "/api/entry-reminders/r1" ->
                    """{"ok":true}"""
                req.method == "POST" && path == "/api/entry-reminders/deliver-due" ->
                    """{"published":1,"reminded":2}"""
                req.method == "POST" && path == "/api/scheduled-cards" ->
                    """{"scheduled":{"id":"s1","vaultId":"v1","userId":"u1","sendAt":1800000060000,"payload":"{}","remind":false,"remindScope":"me","createdAt":10,"updatedAt":20}}"""
                req.method == "PATCH" && path == "/api/scheduled-cards/s1" ->
                    """{"scheduled":{"id":"s1","vaultId":"v1","userId":"u1","sendAt":1800000120000,"payload":"{}","remind":true,"remindScope":"everyone","createdAt":10,"updatedAt":30}}"""
                req.method == "POST" && path == "/api/scheduled-cards/s1/send-now" ->
                    """{"ok":true,"cardId":"c99"}"""
                req.method == "DELETE" && path == "/api/scheduled-cards/s1" ->
                    """{"ok":true}"""
                else -> error("Unexpected request: ${req.method} $path")
            }
            HttpResponse(200, body.toByteArray())
        }
        val api = ServerApi("https://notes.test", "tok", null, transport)

        val list = api.entryReminders()
        assertEquals(1, list.reminders.size)
        assertEquals(20L, list.reminders[0].updatedAt)
        assertEquals(1, list.scheduled.size)

        assertEquals("r1", api.createEntryReminder("c1", "v1", 1800000000000L, "me", "Hi").id)
        assertEquals("everyone", api.updateEntryReminder("r1", 1800000120000L, "everyone").scope)
        api.deleteEntryReminder("r1")

        val due = api.deliverDueEntryReminders()
        assertEquals(1, due.published)
        assertEquals(2, due.reminded)

        assertEquals("s1", api.scheduleCard("v1", 1800000060000L, "{}", "s1").id)
        assertEquals(1800000120000L, api.updateScheduledCard("s1", sendAt = 1800000120000L, remind = true, remindScope = "everyone").sendAt)
        assertEquals("c99", api.publishScheduledCardNow("s1"))
        api.cancelScheduledCard("s1")

        assertEquals(
            listOf(
                "GET" to "/api/entry-reminders",
                "POST" to "/api/entry-reminders",
                "PATCH" to "/api/entry-reminders/r1",
                "DELETE" to "/api/entry-reminders/r1",
                "POST" to "/api/entry-reminders/deliver-due",
                "POST" to "/api/scheduled-cards",
                "PATCH" to "/api/scheduled-cards/s1",
                "POST" to "/api/scheduled-cards/s1/send-now",
                "DELETE" to "/api/scheduled-cards/s1",
            ),
            seen,
        )
    }
}
