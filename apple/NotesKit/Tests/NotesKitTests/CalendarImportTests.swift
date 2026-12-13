import Foundation
import Testing

@testable import NotesKit

@Suite struct CalendarImportTests {
    @Test func parsesIcsFoldedLinesAllDayTimedCancelledAndDeterministicIds() {
        let ics = [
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
        ].joined(separator: "\r\n")

        let parsed = CalendarImport.parseIcs(ics, timeZone: TimeZone(secondsFromGMT: 0)!)
        #expect(parsed.name == "Team, Engineering")
        #expect(parsed.events.count == 3)
        #expect(parsed.events[0].startDate == "2026-07-01")
        #expect(parsed.events[0].endDate == "2026-07-03")
        #expect(parsed.events[0].allDay)
        #expect(parsed.events[0].location == "Kyoto, Japan")
        #expect(parsed.events[0].description.contains("Line one\nLine two continued here"))
        #expect(parsed.events[0].htmlLink == "https://example.com/offsite")
        #expect(parsed.events[1].startTime == "09:30")
        #expect(parsed.events[2].cancelled)

        let doc = CalendarImport.eventToDoc(parsed.events[0])
        let plain = Doc.plainText(doc)
        #expect(plain.contains("Kyoto, Japan"))
        #expect(plain.contains("https://example.com/offsite"))

        let sid = CalendarImport.sourceId(kind: "gcal", key: "ann@example.com")
        #expect(sid.hasPrefix("gcal:") && sid.count == 25)
        let cid1 = CalendarImport.eventCardId(vaultId: "v1", sourceId: sid, eventUid: "evt-1@example.com")
        let cid2 = CalendarImport.eventCardId(vaultId: "v1", sourceId: sid, eventUid: "evt-1@example.com")
        let cid3 = CalendarImport.eventCardId(vaultId: "v1", sourceId: sid, eventUid: "evt-2@example.com")
        #expect(cid1 == cid2 && cid1 != cid3)
        #expect(cid1.hasPrefix("cal-") && cid1.count == 28)
    }

    @Test func reconcilesCalendarLinksAcrossDevices() {
        let local = [
            CalendarImport.LinkedCalendarSource(id: "gcal:local", provider: "google_calendar", sourceKey: "local@g", title: "Local", vaultId: "v1", lastSyncedAt: 100, updatedAt: 100),
            CalendarImport.LinkedCalendarSource(id: "gcal:del", provider: "google_calendar", sourceKey: "del@g", title: "Old", vaultId: "v1", lastSyncedAt: 100, updatedAt: 100),
            CalendarImport.LinkedCalendarSource(id: "gcal:relink", provider: "google_calendar", sourceKey: "relink@g", title: "Relinked", vaultId: "v1", lastSyncedAt: 350, updatedAt: 350),
        ]
        let remote = [
            SyncedIntegrationLink(provider: "google_calendar", sourceId: "gcal:del", sourceType: "calendar", title: "Old", vaultId: "v1", lastSyncedAt: 100, meta: ["sourceKey": "del@g"], deleted: true, updatedAt: 200),
            SyncedIntegrationLink(provider: "google_calendar", sourceId: "gcal:relink", sourceType: "calendar", title: "Relinked", vaultId: "v1", lastSyncedAt: 100, meta: ["sourceKey": "relink@g"], deleted: true, updatedAt: 200),
            SyncedIntegrationLink(provider: "ics", sourceId: "ics:remote", sourceType: "feed", title: "Holidays", vaultId: "v2", lastSyncedAt: 300, meta: ["sourceKey": "https://cal.example/h.ics"], deleted: false, updatedAt: 300),
        ]
        let res = CalendarImport.reconcileLinks(local: local, remote: remote)
        #expect(res.changed)
        #expect(res.next.map(\.id) == ["gcal:relink", "ics:remote", "gcal:local"])
        #expect(res.pushToServer.map(\.id) == ["gcal:relink", "gcal:local"])
    }

    @Test func handlesValarmValueDateTimeQuotedColonsEscapesUtcMidnightAndInvalidDates() {
        let ics = [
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
        ].joined(separator: "\r\n")

        let la = TimeZone(identifier: "America/Los_Angeles")!
        let parsed = CalendarImport.parseIcs(ics, timeZone: la)
        #expect(parsed.events.count == 2)

        let e0 = parsed.events[0]
        #expect(e0.summary == "Real Event")
        #expect(e0.startDate == "2026-08-01")
        #expect(e0.startTime == "22:00")
        #expect(e0.endDate == "2026-08-01")
        #expect(e0.endTime == "00:00")
        #expect(!e0.allDay)
        #expect(e0.description == "Path C:\\new\\dir<br/>Second &amp; third</p>Fourth")
        let plain = Doc.plainText(CalendarImport.eventToDoc(e0))
        #expect(plain.contains("Path C:\\new\\dir"))
        #expect(plain.contains("Second & third"))
        #expect(plain.contains("Fourth"))

        let e1 = parsed.events[1]
        #expect(e1.startDate == "2026-08-01")
        #expect(e1.startTime == "18:30")
        #expect(e1.endTime == "19:30")
    }
}
