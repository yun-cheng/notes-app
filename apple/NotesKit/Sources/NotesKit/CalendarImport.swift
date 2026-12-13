import CryptoKit
import Foundation

/// Pure RFC 5545 `.ics` parser, Google Calendar event converter, deterministic cross-platform IDs
/// (`gcal:<20 hex>`, `ics:<20 hex>`, `cal-<24 hex>`), and cross-device synced calendar link reconciler.
/// Matches Web (`calendarImport.ts`) and Android (`CalendarImport.kt`) byte-for-byte.
public enum CalendarImport {
    private static func shaHex(_ input: String, bytes: Int) -> String {
        let digest = Array(SHA256.hash(data: Data(input.utf8)).prefix(bytes))
        return digest.map { String(format: "%02x", $0) }.joined()
    }

    public static func sourceId(kind: String, key: String) -> String {
        let trimmed = key.trimmingCharacters(in: .whitespacesAndNewlines)
        return "\(kind):\(shaHex("\(kind):\(trimmed)", bytes: 10))"
    }

    public static func eventCardId(vaultId: String, sourceId: String, eventUid: String) -> String {
        "cal-\(shaHex("cal:\(vaultId)\u{0000}\(sourceId)\u{0000}\(eventUid)", bytes: 12))"
    }

    public struct Event: Codable, Sendable, Hashable, Identifiable {
        public let id: String
        public let uid: String
        public let summary: String
        public let description: String
        public let location: String?
        public let htmlLink: String?
        public let startDate: String
        public let startTime: String?
        public let endDate: String
        public let endTime: String?
        public let allDay: Bool
        public let cancelled: Bool
        public let createdAt: Int64?
        public let updatedAt: Int64?

        public init(
            id: String,
            uid: String,
            summary: String,
            description: String = "",
            location: String? = nil,
            htmlLink: String? = nil,
            startDate: String = "",
            startTime: String? = nil,
            endDate: String = "",
            endTime: String? = nil,
            allDay: Bool = false,
            cancelled: Bool = false,
            createdAt: Int64? = nil,
            updatedAt: Int64? = nil
        ) {
            self.id = id
            self.uid = uid
            self.summary = summary
            self.description = description
            self.location = location
            self.htmlLink = htmlLink
            self.startDate = startDate
            self.startTime = startTime
            self.endDate = endDate
            self.endTime = endTime
            self.allDay = allDay
            self.cancelled = cancelled
            self.createdAt = createdAt
            self.updatedAt = updatedAt
        }
    }

    public struct ParsedIcs: Sendable, Equatable {
        public let name: String
        public let events: [Event]

        public init(name: String, events: [Event]) {
            self.name = name
            self.events = events
        }
    }

    public struct LinkedCalendarSource: Codable, Sendable, Hashable, Identifiable {
        public let id: String
        public let provider: String // "google_calendar" | "ics"
        public let sourceKey: String
        public let title: String
        public let vaultId: String
        public let lastSyncedAt: Int64
        public let updatedAt: Int64

        public init(
            id: String,
            provider: String,
            sourceKey: String,
            title: String,
            vaultId: String,
            lastSyncedAt: Int64 = 0,
            updatedAt: Int64 = 0
        ) {
            self.id = id
            self.provider = provider
            self.sourceKey = sourceKey
            self.title = title
            self.vaultId = vaultId
            self.lastSyncedAt = lastSyncedAt
            self.updatedAt = updatedAt
        }
    }

    public struct CalendarReconcileResult: Sendable, Equatable {
        public let next: [LinkedCalendarSource]
        public let changed: Bool
        public let pushToServer: [LinkedCalendarSource]

        public init(next: [LinkedCalendarSource], changed: Bool, pushToServer: [LinkedCalendarSource]) {
            self.next = next
            self.changed = changed
            self.pushToServer = pushToServer
        }
    }

    nonisolated(unsafe) private static let foldRe = try! NSRegularExpression(pattern: #"\n[ \t]"#)
    nonisolated(unsafe) private static let htmlBrRe = try! NSRegularExpression(pattern: #"<br\s*/?>"#, options: [.caseInsensitive])
    nonisolated(unsafe) private static let htmlBlockEndRe = try! NSRegularExpression(pattern: #"</(?:p|div|li)>"#, options: [.caseInsensitive])
    nonisolated(unsafe) private static let htmlTagRe = try! NSRegularExpression(pattern: #"<[^>]+>"#)
    nonisolated(unsafe) private static let trailingSpacesNlRe = try! NSRegularExpression(pattern: #"[ \t]+\n"#)
    nonisolated(unsafe) private static let multiNlRe = try! NSRegularExpression(pattern: #"\n{3,}"#)

    private static func unescape(_ raw: String) -> String {
        var out = ""
        out.reserveCapacity(raw.count)
        var i = raw.startIndex
        while i < raw.endIndex {
            let ch = raw[i]
            if ch == "\\" {
                let next = raw.index(after: i)
                if next < raw.endIndex {
                    let esc = raw[next]
                    switch esc {
                    case "n", "N":
                        out.append("\n")
                        i = raw.index(after: next)
                        continue
                    case ",", ";", "\\":
                        out.append(esc)
                        i = raw.index(after: next)
                        continue
                    default:
                        break
                    }
                }
            }
            out.append(ch)
            i = raw.index(after: i)
        }
        return out.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private static func indexOfColonOutsideQuotes(_ line: String) -> String.Index? {
        var inQuotes = false
        for idx in line.indices {
            let ch = line[idx]
            if ch == "\"" { inQuotes.toggle() }
            else if ch == ":" && !inQuotes { return idx }
        }
        return nil
    }

    private static func hasDateValueParam(_ params: String) -> Bool {
        params.split(separator: ";").contains {
            $0.trimmingCharacters(in: .whitespaces).uppercased() == "VALUE=DATE"
        }
    }

    private static func isAsciiDigit(_ ch: Character) -> Bool {
        ch >= "0" && ch <= "9"
    }

    private static func isValidDate(year: Int, month: Int, day: Int) -> Bool {
        var cal = Calendar(identifier: .gregorian)
        cal.timeZone = TimeZone(secondsFromGMT: 0)!
        let comps = DateComponents(calendar: cal, timeZone: cal.timeZone, year: year, month: month, day: day)
        return comps.isValidDate(in: cal)
    }

    private static func shiftDateKey(_ dateKey: String, deltaDays: Int) -> String {
        let parts = dateKey.split(separator: "-").compactMap { Int($0) }
        guard parts.count == 3 else { return dateKey }
        var cal = Calendar(identifier: .gregorian)
        cal.timeZone = TimeZone(secondsFromGMT: 0)!
        guard let base = cal.date(from: DateComponents(year: parts[0], month: parts[1], day: parts[2])),
              let shifted = cal.date(byAdding: .day, value: deltaDays, to: base) else { return dateKey }
        let c = cal.dateComponents([.year, .month, .day], from: shifted)
        return String(format: "%04d-%02d-%02d", c.year!, c.month!, c.day!)
    }

    private static func parseIcsDateValue(_ rawValue: String, params: String, timeZone: TimeZone) -> (date: String, time: String?, allDay: Bool)? {
        let v = rawValue.trimmingCharacters(in: .whitespacesAndNewlines)
        let isDateOnly = hasDateValueParam(params) || (v.count == 8 && v.allSatisfy(isAsciiDigit))
        if isDateOnly {
            let chars = Array(v)
            guard chars.count >= 8, chars[0..<8].allSatisfy(isAsciiDigit) else { return nil }
            let yStr = String(chars[0..<4]), mStr = String(chars[4..<6]), dStr = String(chars[6..<8])
            guard let yr = Int(yStr), let mo = Int(mStr), let da = Int(dStr),
                  isValidDate(year: yr, month: mo, day: da) else { return nil }
            return ("\(yStr)-\(mStr)-\(dStr)", nil, true)
        }
        let upper = v.uppercased()
        let isUtc = upper.hasSuffix("Z")
        let clean = isUtc ? String(upper.dropLast()) : upper
        let parts = clean.split(separator: "T", omittingEmptySubsequences: false)
        guard parts.count == 2, parts[0].count == 8, parts[1].count == 4 || parts[1].count == 6 else { return nil }
        let dChars = Array(parts[0])
        let tChars = Array(parts[1])
        guard dChars.allSatisfy(isAsciiDigit), tChars.allSatisfy(isAsciiDigit) else { return nil }
        guard let yr = Int(String(dChars[0..<4])),
              let mo = Int(String(dChars[4..<6])),
              let da = Int(String(dChars[6..<8])),
              let hr = Int(String(tChars[0..<2])),
              let mi = Int(String(tChars[2..<4])) else { return nil }
        let sec = tChars.count == 6 ? (Int(String(tChars[4..<6])) ?? 0) : 0
        guard isValidDate(year: yr, month: mo, day: da),
              (0...23).contains(hr), (0...59).contains(mi), (0...60).contains(sec) else { return nil }
        if isUtc {
            var utcCal = Calendar(identifier: .gregorian)
            utcCal.timeZone = TimeZone(secondsFromGMT: 0)!
            guard let utcDate = utcCal.date(from: DateComponents(year: yr, month: mo, day: da, hour: hr, minute: mi, second: min(sec, 59))) else { return nil }
            var localCal = Calendar(identifier: .gregorian)
            localCal.timeZone = timeZone
            let c = localCal.dateComponents([.year, .month, .day, .hour, .minute], from: utcDate)
            return (
                String(format: "%04d-%02d-%02d", c.year!, c.month!, c.day!),
                String(format: "%02d:%02d", c.hour!, c.minute!),
                false
            )
        }
        return (
            String(format: "%04d-%02d-%02d", yr, mo, da),
            String(format: "%02d:%02d", hr, mi),
            false
        )
    }

    public static func parseIcs(_ rawText: String, fallbackName: String = "Calendar", timeZone: TimeZone = .current) -> ParsedIcs {
        let normalized = rawText.replacingOccurrences(of: "\r\n", with: "\n").replacingOccurrences(of: "\r", with: "\n")
        let unfolded = foldRe.stringByReplacingMatches(
            in: normalized, range: NSRange(location: 0, length: (normalized as NSString).length), withTemplate: ""
        )
        var calName = fallbackName.replacingOccurrences(of: #"\.ics$"#, with: "", options: [.regularExpression, .caseInsensitive])
            .trimmingCharacters(in: .whitespacesAndNewlines)
        if calName.isEmpty { calName = "Calendar" }

        var events: [Event] = []
        var inEvent = false
        var subDepth = 0
        var props: [String: (params: String, value: String)] = [:]

        func flush() {
            let startProp = props["DTSTART"]
            let endProp = props["DTEND"]
            let cancelled = (props["STATUS"]?.value ?? "").trimmingCharacters(in: .whitespacesAndNewlines).uppercased() == "CANCELLED"
            let uidBase = (props["UID"]?.value ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let recId = (props["RECURRENCE-ID"]?.value ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let summaryRaw = unescape(props["SUMMARY"]?.value ?? "")
            let summary = summaryRaw.isEmpty ? "(No title)" : summaryRaw
            let description = unescape(props["DESCRIPTION"]?.value ?? "")
            let locRaw = unescape(props["LOCATION"]?.value ?? "")
            let location: String? = locRaw.isEmpty ? nil : locRaw
            let rawUrl = (props["URL"]?.value ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let htmlLink: String? = (rawUrl.lowercased().hasPrefix("http://") || rawUrl.lowercased().hasPrefix("https://")) ? rawUrl : nil

            let startParsed = startProp.flatMap { parseIcsDateValue($0.value, params: $0.params, timeZone: timeZone) }
            if startParsed == nil && !cancelled { return }
            let startDate = startParsed?.date ?? ""
            let startTime = startParsed?.time
            let allDay = startParsed?.allDay ?? false
            let endParsed = endProp.flatMap { parseIcsDateValue($0.value, params: $0.params, timeZone: timeZone) }
            var endDate = endParsed?.date ?? startDate
            let endTime: String? = allDay ? nil : endParsed?.time
            if allDay && endDate > startDate {
                endDate = shiftDateKey(endDate, deltaDays: -1)
            } else if !allDay && endTime == "00:00" && endDate > startDate {
                endDate = shiftDateKey(endDate, deltaDays: -1)
            }

            let uid: String
            if !uidBase.isEmpty && !recId.isEmpty { uid = "\(uidBase)#\(recId)" }
            else if !uidBase.isEmpty { uid = uidBase }
            else { uid = "\(startDate)-\(startTime ?? "allday")-\(summary)-\(events.count)" }

            events.append(Event(
                id: uid,
                uid: uid,
                summary: summary,
                description: description,
                location: location,
                htmlLink: htmlLink,
                startDate: startDate,
                startTime: startTime,
                endDate: endDate.isEmpty ? startDate : endDate,
                endTime: endTime,
                allDay: allDay,
                cancelled: cancelled
            ))
        }

        for line in unfolded.components(separatedBy: "\n") {
            let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
            if trimmed.isEmpty { continue }
            let upper = trimmed.uppercased()
            if upper == "BEGIN:VEVENT" {
                inEvent = true
                subDepth = 0
                props = [:]
                continue
            }
            if upper == "END:VEVENT" && inEvent && subDepth == 0 {
                flush()
                inEvent = false
                props = [:]
                continue
            }
            if inEvent {
                if upper.hasPrefix("BEGIN:") {
                    subDepth += 1
                    continue
                }
                if upper.hasPrefix("END:") {
                    if subDepth > 0 { subDepth -= 1 }
                    continue
                }
                // Ignore properties inside nested sub-components (e.g., BEGIN:VALARM ... END:VALARM).
                if subDepth > 0 { continue }
            }
            guard let colon = indexOfColonOutsideQuotes(line), colon > line.startIndex else { continue }
            let lhs = String(line[..<colon])
            let value = String(line[line.index(after: colon)...])
            let name: String
            let params: String
            if let semi = lhs.firstIndex(of: ";") {
                name = String(lhs[..<semi]).trimmingCharacters(in: .whitespaces).uppercased()
                params = String(lhs[lhs.index(after: semi)...])
            } else {
                name = lhs.trimmingCharacters(in: .whitespaces).uppercased()
                params = ""
            }
            if !inEvent {
                if name == "X-WR-CALNAME" {
                    let parsed = unescape(value)
                    if !parsed.isEmpty { calName = parsed }
                }
                continue
            }
            props[name] = (params, value)
        }
        return ParsedIcs(name: calName, events: events)
    }

    private static func cleanDescription(_ raw: String) -> String {
        func replace(_ re: NSRegularExpression, in text: String, with template: String) -> String {
            re.stringByReplacingMatches(in: text, range: NSRange(location: 0, length: (text as NSString).length), withTemplate: template)
        }
        var s = replace(htmlBrRe, in: raw, with: "\n")
        s = replace(htmlBlockEndRe, in: s, with: "\n")
        s = replace(htmlTagRe, in: s, with: " ")
        s = s.replacingOccurrences(of: "&nbsp;", with: " ", options: [.caseInsensitive])
            .replacingOccurrences(of: "&amp;", with: "&", options: [.caseInsensitive])
            .replacingOccurrences(of: "&lt;", with: "<", options: [.caseInsensitive])
            .replacingOccurrences(of: "&gt;", with: ">", options: [.caseInsensitive])
            .replacingOccurrences(of: "&quot;", with: "\"", options: [.caseInsensitive])
            .replacingOccurrences(of: "&#39;", with: "'")
        s = replace(trailingSpacesNlRe, in: s, with: "\n")
        s = replace(multiNlRe, in: s, with: "\n\n")
        return s.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    public static func eventToDoc(_ ev: Event) -> JSONValue {
        var blocks: [JSONValue] = []
        if let loc = ev.location, !loc.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            blocks.append(["type": "paragraph", "content": [["type": "text", "text": .string("📍 \(loc)")]]])
        }
        if !ev.description.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            let stripped = cleanDescription(ev.description)
            if !stripped.isEmpty, let arr = Doc.fromText(stripped)["content"]?.arrayValue {
                blocks.append(contentsOf: arr)
            }
        }
        if let url = ev.htmlLink, url.lowercased().hasPrefix("http://") || url.lowercased().hasPrefix("https://") {
            blocks.append([
                "type": "paragraph",
                "content": [[
                    "type": "text",
                    "text": .string(url),
                    "marks": [["type": "link", "attrs": ["href": .string(url)]]],
                ]],
            ])
        }
        if blocks.isEmpty { blocks.append(["type": "paragraph"]) }
        return ["type": "doc", "content": .array(blocks)]
    }

    public static func reconcileLinks(local: [LinkedCalendarSource], remote: [SyncedIntegrationLink]) -> CalendarReconcileResult {
        var byId: [String: LinkedCalendarSource] = [:]
        for l in local { byId[l.id] = l }
        let liveRemoteIds = Set(remote.filter { !$0.deleted }.map(\.sourceId))
        var changed = false

        for r in remote {
            let cur = byId[r.sourceId]
            if r.deleted {
                if let cur, r.updatedAt > max(cur.updatedAt, cur.lastSyncedAt) {
                    byId.removeValue(forKey: r.sourceId)
                    changed = true
                }
                continue
            }
            let provider = r.provider == "ics" ? "ics" : "google_calendar"
            let metaKey = r.meta?["sourceKey"]?.stringValue ?? ""
            if let cur {
                let mergedLast = max(cur.lastSyncedAt, r.lastSyncedAt)
                let mergedUpdated = max(cur.updatedAt, r.updatedAt)
                let nextTitle = (r.updatedAt >= cur.updatedAt && !r.title.isEmpty) ? r.title : cur.title
                let nextVault = (r.updatedAt >= cur.updatedAt && !r.vaultId.isEmpty) ? r.vaultId : cur.vaultId
                let nextKey = (r.updatedAt >= cur.updatedAt && !metaKey.isEmpty) ? metaKey : cur.sourceKey
                if mergedLast != cur.lastSyncedAt || mergedUpdated != cur.updatedAt || nextTitle != cur.title || nextVault != cur.vaultId || nextKey != cur.sourceKey {
                    byId[r.sourceId] = LinkedCalendarSource(id: cur.id, provider: provider, sourceKey: nextKey, title: nextTitle, vaultId: nextVault, lastSyncedAt: mergedLast, updatedAt: mergedUpdated)
                    changed = true
                }
            } else if !metaKey.isEmpty {
                byId[r.sourceId] = LinkedCalendarSource(id: r.sourceId, provider: provider, sourceKey: metaKey, title: r.title, vaultId: r.vaultId, lastSyncedAt: r.lastSyncedAt, updatedAt: r.updatedAt)
                changed = true
            }
        }
        let next = byId.values.sorted { max($0.updatedAt, $0.lastSyncedAt) > max($1.updatedAt, $1.lastSyncedAt) }
        let push = next.filter { !liveRemoteIds.contains($0.id) }
        return CalendarReconcileResult(next: next, changed: changed, pushToServer: push)
    }
}
