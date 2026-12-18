import Foundation
import Testing

@testable import NotesKit

/// Runs the shared cross-platform golden vectors in `spec/vectors/` against `NotesKit` so Swift,
/// Kotlin, and Web domain rules cannot silently drift apart.
@Suite struct SpecVectorsTests {
    private struct VectorLoadError: Error, CustomStringConvertible {
        let description: String
    }

    private struct RepeatSpec: Decodable {
        let every: Int
        let unit: String

        func toRepeat(context: String) throws -> Repeat {
            let parsedUnit = try #require(Repeat.Unit(rawValue: unit), "Unknown repeat unit '\(unit)' in \(context)")
            #expect(every >= 1, "Repeat.every must be >= 1 in \(context)")
            return Repeat(unit: parsedUnit, every: every)
        }
    }

    private struct DatesFile: Decodable {
        struct IsDateKeyCase: Decodable { let input: String; let expected: Bool }
        struct AddDaysCase: Decodable { let from: String; let days: Int; let expected: String }
        struct DaysBetweenCase: Decodable { let from: String; let to: String; let expected: Int }
        struct AddMonthsCase: Decodable { let month: String; let delta: Int; let expected: String }
        struct MonthGridCase: Decodable { let month: String; let weekStart: Int; let length: Int; let first: String; let last: String }
        struct ParseTimeCase: Decodable { let input: String; let expected: String? }
        struct ParseRepeatCase: Decodable { let input: String; let expected: RepeatSpec? }
        struct NextDueCase: Decodable { let due: String?; let repeatSpec: RepeatSpec; let today: String; let expected: String
            enum CodingKeys: String, CodingKey { case due, repeatSpec = "repeat", today, expected }
        }

        let isDateKey: [IsDateKeyCase]
        let addDays: [AddDaysCase]
        let daysBetween: [DaysBetweenCase]
        let addMonths: [AddMonthsCase]
        let monthGrid: [MonthGridCase]
        let parseTime: [ParseTimeCase]
        let parseRepeat: [ParseRepeatCase]
        let nextDue: [NextDueCase]
    }

    private struct EntryParserFile: Decodable {
        struct ParseDueCase: Decodable { let word: String; let expected: String? }
        struct ExpectedEntry: Decodable {
            let kind: String
            let diary: Bool
            let title: String
            let done: Bool
            let due: String?
            let dueTime: String?
            let repeatSpec: RepeatSpec?
            let tags: [String]
            let plainText: String
            enum CodingKeys: String, CodingKey {
                case kind, diary, title, done, due, dueTime, repeatSpec = "repeat", tags, plainText
            }
        }
        struct ParseEntryCase: Decodable { let name: String; let input: String; let expected: ExpectedEntry? }

        let today: String
        let parseDue: [ParseDueCase]
        let parseEntry: [ParseEntryCase]
    }

    private struct MarkdownFile: Decodable {
        struct Case: Decodable { let name: String; let doc: JSONValue; let markdown: String; let plain: String }
        let titles: [String: String]
        let cases: [Case]
    }

    private static func loadVector<T: Decodable>(_ name: String, as type: T.Type) throws -> T {
        // Walk up from `#filePath` to find the repo root containing `spec/vectors/<name>`.
        var dir = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
        while dir.path != "/" {
            let candidate = dir.appendingPathComponent("spec/vectors/\(name)")
            if FileManager.default.fileExists(atPath: candidate.path) {
                let data = try Data(contentsOf: candidate)
                return try JSONDecoder().decode(T.self, from: data)
            }
            let parent = dir.deletingLastPathComponent()
            if parent == dir { break }
            dir = parent
        }
        throw VectorLoadError(description: "Could not find spec/vectors/\(name) above \(#filePath)")
    }

    @Test func matchesDatesVectors() throws {
        let v = try Self.loadVector("dates.json", as: DatesFile.self)
        #expect(!v.isDateKey.isEmpty)
        for c in v.isDateKey {
            #expect(DateKey.isKey(c.input) == c.expected, "isDateKey(\(c.input))")
        }
        #expect(!v.addDays.isEmpty)
        for c in v.addDays {
            #expect(DateKey.adding(c.days, to: c.from) == c.expected, "addDays(\(c.from), \(c.days))")
        }
        #expect(!v.daysBetween.isEmpty)
        for c in v.daysBetween {
            #expect(DateKey.daysBetween(c.from, c.to) == c.expected, "daysBetween(\(c.from), \(c.to))")
        }
        #expect(!v.addMonths.isEmpty)
        for c in v.addMonths {
            #expect(DateKey.addMonths(c.month, c.delta) == c.expected, "addMonths(\(c.month), \(c.delta))")
        }
        #expect(!v.monthGrid.isEmpty)
        for c in v.monthGrid {
            #expect((0...6).contains(c.weekStart), "Invalid JS weekStart: \(c.weekStart)")
            // Vector uses JS weekday convention (0 = Sunday, 1 = Monday); Calendar.weekday is 1-based (1 = Sunday).
            let grid = DateKey.monthGrid(c.month, weekStart: c.weekStart + 1)
            #expect(grid.count == c.length, "monthGrid(\(c.month), \(c.weekStart)): length")
            #expect(grid.first == c.first, "monthGrid(\(c.month), \(c.weekStart)): first")
            #expect(grid.last == c.last, "monthGrid(\(c.month), \(c.weekStart)): last")
        }
        #expect(!v.parseTime.isEmpty)
        for c in v.parseTime {
            #expect(TimeKey.parse(c.input) == c.expected, "parseTime(\(c.input))")
        }
        #expect(!v.parseRepeat.isEmpty)
        for c in v.parseRepeat {
            let expected = try c.expected?.toRepeat(context: "parseRepeat(\(c.input))")
            #expect(Repeat.parse(c.input) == expected, "parseRepeat(\(c.input))")
        }
        #expect(!v.nextDue.isEmpty)
        for c in v.nextDue {
            let rep = try c.repeatSpec.toRepeat(context: "nextDue(\(c.due ?? "nil"), \(c.today))")
            #expect(rep.nextDue(after: c.due, today: c.today) == c.expected, "nextDue(\(c.due ?? "nil"), \(c.today))")
        }
    }

    @Test func matchesEntryParserVectors() throws {
        let v = try Self.loadVector("entry-parser.json", as: EntryParserFile.self)
        #expect(!v.parseDue.isEmpty)
        for c in v.parseDue {
            #expect(EntryParser.parseDue(c.word, today: v.today) == c.expected, "parseDue(\(c.word))")
        }
        #expect(!v.parseEntry.isEmpty)
        for c in v.parseEntry {
            let parsed = EntryParser.parseEntry(c.input, today: v.today)
            guard let expected = c.expected else {
                #expect(parsed == nil, "\(c.name)")
                continue
            }
            let entry = try #require(parsed, "\(c.name)")
            #expect(entry.kind.rawValue == expected.kind, "\(c.name): kind")
            #expect(entry.diary == expected.diary, "\(c.name): diary")
            #expect(entry.title == expected.title, "\(c.name): title")
            #expect(entry.done == expected.done, "\(c.name): done")
            #expect(entry.due == expected.due, "\(c.name): due")
            #expect(entry.dueTime == expected.dueTime, "\(c.name): dueTime")
            let expectedRepeat = try expected.repeatSpec?.toRepeat(context: c.name)
            #expect(entry.repeat == expectedRepeat, "\(c.name): repeat")
            #expect(entry.tags == expected.tags, "\(c.name): tags")
            #expect(Doc.plainText(entry.content) == expected.plainText, "\(c.name): plainText")
        }
    }

    @Test func matchesMarkdownVectors() throws {
        let v = try Self.loadVector("markdown.json", as: MarkdownFile.self)
        let resolver: Doc.TitleOf = { id, fallback in v.titles[id] ?? fallback }
        #expect(!v.cases.isEmpty)
        for c in v.cases {
            #expect(Markdown.from(c.doc, title: resolver) == c.markdown, "\(c.name) (markdown)")
            #expect(Markdown.plain(c.doc, title: resolver) == c.plain, "\(c.name) (plain)")
        }
    }
}
