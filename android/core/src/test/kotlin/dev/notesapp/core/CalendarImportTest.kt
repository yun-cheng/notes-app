package dev.notesapp.core

import java.time.ZoneOffset
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotEquals
import kotlin.test.assertTrue

class CalendarImportTest {
    @Test fun parsesIcsFoldedLinesAllDayTimedCancelledAndDeterministicIds() {
        val ics = listOf(
            "BEGIN:VCALENDAR",
            "VERSION:2.0",
            "X-WR-CALNAME:Team\\, Engineering",
            "BEGIN:VEVENT",
            "UID:evt-1@example.com",
            "DTSTART;VALUE=DATE:20260701",
            "DTEND;VALUE=DATE:20260704",
            "SUMMARY:Summer Offsite",
            "LOCATION:Kyoto\\, Japan",
            "DESCRIPTION:Line one\\nLine two ",
            " continued here",
            "URL:https://example.com/offsite",
            "END:VEVENT",
            "BEGIN:VEVENT",
            "UID:evt-2@example.com",
            "DTSTART;TZID=America/Los_Angeles:20260705T093000",
            "DTEND;TZID=America/Los_Angeles:20260705T101500",
            "SUMMARY:Design Review",
            "END:VEVENT",
            "BEGIN:VEVENT",
            "UID:evt-3@example.com",
            "STATUS:CANCELLED",
            "DTSTART:20260706T120000",
            "SUMMARY:Cancelled Meeting",
            "END:VEVENT",
            "END:VCALENDAR",
        ).joinToString("\r\n")

        val parsed = CalendarImport.parseIcs(ics, zone = ZoneOffset.UTC)
        assertEquals("Team, Engineering", parsed.name)
        assertEquals(3, parsed.events.size)

        val e0 = parsed.events[0]
        assertEquals("2026-07-01", e0.startDate)
        assertEquals("2026-07-03", e0.endDate)
        assertTrue(e0.allDay)
        assertEquals("Kyoto, Japan", e0.location)
        assertTrue(e0.description.contains("Line one\nLine two continued here"))
        assertEquals("https://example.com/offsite", e0.htmlLink)
        assertFalse(e0.cancelled)

        val e1 = parsed.events[1]
        assertEquals("2026-07-05", e1.startDate)
        assertEquals("09:30", e1.startTime)
        assertEquals("10:15", e1.endTime)
        assertFalse(e1.allDay)

        assertTrue(parsed.events[2].cancelled)

        val doc = CalendarImport.eventToDoc(e0)
        val plain = Doc.plainText(doc)
        assertTrue(plain.contains("Kyoto, Japan"))
        assertTrue(plain.contains("https://example.com/offsite"))

        val sid = CalendarImport.sourceId("gcal", "ann@example.com")
        assertTrue(sid.startsWith("gcal:") && sid.length == 25)
        val cid1 = CalendarImport.eventCardId("v1", sid, "evt-1@example.com")
        val cid2 = CalendarImport.eventCardId("v1", sid, "evt-1@example.com")
        val cid3 = CalendarImport.eventCardId("v1", sid, "evt-2@example.com")
        assertEquals(cid1, cid2)
        assertNotEquals(cid1, cid3)
        assertTrue(cid1.startsWith("cal-") && cid1.length == 28)
    }

    @Test fun reconcilesCalendarLinksAcrossDevices() {
        val local = listOf(
            CalendarImport.LinkedCalendarSource("gcal:local", "google_calendar", "local@g", "Local", "v1", 100L, 100L),
            CalendarImport.LinkedCalendarSource("gcal:del", "google_calendar", "del@g", "Old", "v1", 100L, 100L),
            CalendarImport.LinkedCalendarSource("gcal:relink", "google_calendar", "relink@g", "Relinked", "v1", 350L, 350L),
        )
        val remote = listOf(
            SyncedIntegrationLink("google_calendar", "gcal:del", "calendar", "Old", "v1", 100L, jobj("sourceKey" to j("del@g")), deleted = true, updatedAt = 200L),
            SyncedIntegrationLink("google_calendar", "gcal:relink", "calendar", "Relinked", "v1", 100L, jobj("sourceKey" to j("relink@g")), deleted = true, updatedAt = 200L),
            SyncedIntegrationLink("ics", "ics:remote", "feed", "Holidays", "v2", 300L, jobj("sourceKey" to j("https://cal.example/h.ics")), deleted = false, updatedAt = 300L),
        )
        val res = CalendarImport.reconcileLinks(local, remote)
        assertTrue(res.changed)
        assertEquals(listOf("gcal:relink", "ics:remote", "gcal:local"), res.next.map { it.id })
        assertEquals(listOf("gcal:relink", "gcal:local"), res.pushToServer.map { it.id })
    }

    @Test fun handlesValarmValueDateTimeQuotedColonsEscapesUtcAndArabicLocale() {
        val prevLocale = java.util.Locale.getDefault()
        java.util.Locale.setDefault(java.util.Locale("ar", "EG"))
        try {
            val ics = listOf(
                "BEGIN:VCALENDAR",
                "VERSION:2.0",
                "BEGIN:VEVENT",
                "UID:alarm-1@example.com",
                "DTSTART;VALUE=DATE-TIME;TZID=\"UTC+08:00\":20260801T220000",
                "DTEND;VALUE=DATE-TIME;TZID=\"UTC+08:00\":20260802T000000",
                "SUMMARY:Real Event",
                "DESCRIPTION:Path C:\\\\new\\\\dir<br/>Second &amp; third</p>Fourth",
                "BEGIN:VALARM",
                "ACTION:DISPLAY",
                "SUMMARY:Alarm Summary",
                "DESCRIPTION:Alarm Description",
                "END:VALARM",
                "END:VEVENT",
                "BEGIN:VEVENT",
                "UID:utc-1@example.com",
                "DTSTART:20260802T013000Z",
                "DTEND:20260802T023000Z",
                "SUMMARY:UTC Event",
                "END:VEVENT",
                "BEGIN:VEVENT",
                "UID:bad-date@example.com",
                "DTSTART;VALUE=DATE:20261345",
                "SUMMARY:Invalid Date",
                "END:VEVENT",
                "END:VCALENDAR",
            ).joinToString("\r\n")

            val parsed = CalendarImport.parseIcs(ics, zone = java.time.ZoneId.of("America/Los_Angeles"))
            assertEquals(2, parsed.events.size)

            val e0 = parsed.events[0]
            assertEquals("Real Event", e0.summary)
            assertEquals("2026-08-01", e0.startDate)
            assertEquals("22:00", e0.startTime)
            assertEquals("2026-08-01", e0.endDate)
            assertEquals("00:00", e0.endTime)
            assertFalse(e0.allDay)
            assertEquals("Path C:\\new\\dir<br/>Second &amp; third</p>Fourth", e0.description)
            val plain = Doc.plainText(CalendarImport.eventToDoc(e0))
            assertTrue(plain.contains("Path C:\\new\\dir"))
            assertTrue(plain.contains("Second & third"))
            assertTrue(plain.contains("Fourth"))

            val e1 = parsed.events[1]
            // 2026-08-02T01:30Z in PDT (-07:00) is 2026-08-01 18:30 with ASCII digits even under Arabic locale
            assertEquals("2026-08-01", e1.startDate)
            assertEquals("18:30", e1.startTime)
            assertEquals("19:30", e1.endTime)
        } finally {
            java.util.Locale.setDefault(prevLocale)
        }
    }
}
