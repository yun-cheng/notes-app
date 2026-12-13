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
        )
        val remote = listOf(
            SyncedIntegrationLink("google_calendar", "gcal:del", "calendar", "Old", "v1", 100L, jobj("sourceKey" to j("del@g")), deleted = true, updatedAt = 200L),
            SyncedIntegrationLink("ics", "ics:remote", "feed", "Holidays", "v2", 300L, jobj("sourceKey" to j("https://cal.example/h.ics")), deleted = false, updatedAt = 300L),
        )
        val res = CalendarImport.reconcileLinks(local, remote)
        assertTrue(res.changed)
        assertEquals(listOf("ics:remote", "gcal:local"), res.next.map { it.id })
        assertEquals(listOf("gcal:local"), res.pushToServer.map { it.id })
    }
}
