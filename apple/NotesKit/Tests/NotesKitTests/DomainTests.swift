import CryptoKit
import Foundation
import Testing

@testable import NotesKit

/// The web app's own test cases for the journal's rules, run against the Swift port.
@Suite struct EntryTests {
    static let today = "2026-11-12"  // a Thursday

    static func t(_ text: String, _ marks: [JSONValue]? = nil) -> JSONValue {
        var n: JSONValue = ["type": "text", "text": .string(text)]
        if let marks { n["marks"] = .array(marks) }
        return n
    }
    static func para(_ content: JSONValue...) -> JSONValue { content.isEmpty ? ["type": "paragraph"] : ["type": "paragraph", "content": .array(content)] }
    static func item(_ checked: Bool, _ content: JSONValue...) -> JSONValue { ["type": "taskItem", "attrs": ["checked": .bool(checked)], "content": .array(content)] }
    static func tasks(_ items: JSONValue...) -> JSONValue { ["type": "taskList", "content": .array(items)] }
    static func doc(_ content: JSONValue...) -> JSONValue { ["type": "doc", "content": .array(content)] }
    func parse(_ text: String) -> Entry? { EntryParser.parseEntry(text, today: Self.today) }

    @Test func plainTextIsANote() {
        let e = parse("Call the bank\nabout the card")
        #expect(e?.kind == .note && e?.title == "" && e?.content == Doc.fromText("Call the bank\nabout the card") && e?.due == nil)
        #expect(parse("  \n ") == nil && parse("#work #home") == nil && parse("[] ") == nil)
    }

    @Test func tags() {
        let e = parse("Idea for the #Work offsite\n#ideas #work")
        #expect(e?.tags == ["Work", "ideas"] && e?.content == Doc.fromText("Idea for the offsite"))
        #expect(parse("買菜 #家裡")?.tags == ["家裡"])
        #expect(parse("issue#12 and C#")?.tags == [])
    }

    @Test func todoMarkers() {
        for text in ["[] Buy milk", "[ ] Buy milk", "[]Buy milk", "TODO Buy milk", "Buy milk #todo"] {
            #expect(parse(text)?.kind == .todo && parse(text)?.title == "Buy milk", "\(text)")
        }
        #expect(parse("todo list for the week")?.kind == .note)
        let done = parse("[x] Bought milk")
        #expect(done?.title == "Bought milk" && done?.done == true)
        let pack = parse("[] Pack for the trip\npassport\ncharger")
        #expect(pack?.title == "Pack for the trip" && pack?.content == Doc.fromText("passport\ncharger"))
        #expect(parse("[] Pack")?.content == Doc.empty)
    }

    @Test func dueDatesAndDiary() {
        let rent = parse("[] Pay rent @tomorrow #home")
        #expect(rent?.title == "Pay rent" && rent?.due == "2026-11-13" && rent?.tags == ["home"])
        #expect(parse("[] Email @someone")?.title == "Email @someone" && parse("[] Email @someone")?.due == nil)
        #expect(parse("Lunch @friday was fun")?.content == Doc.fromText("Lunch @friday was fun"))
        let walk = parse("Long walk by the river. #diary")
        #expect(walk?.diary == true && walk?.content == Doc.fromText("Long walk by the river.") && walk?.tags == [])
        #expect(parse("[] Call grandma #diary")?.diary == true)
    }

    @Test func severalEntries() {
        let titles = { (text: String, all: Bool) in
            EntryParser.parseEntries(text, today: Self.today, allTodos: all).map { e in
                "\(e.kind.rawValue):\(e.title.isEmpty ? (e.content["content"]?.arrayValue?.first?["content"]?.arrayValue?.first?["text"]?.stringValue ?? "") : e.title)"
            }
        }
        #expect(titles("[] milk\n[] eggs @tomorrow\nTODO call mom", false) == ["todo:milk", "todo:eggs", "todo:call mom"])
        #expect(titles("Shopping for the party\n[] cake\n[] candles", false) == ["note:Shopping for the party", "todo:cake", "todo:candles"])
        #expect(EntryParser.parseEntries("[] milk #dairy\n[] bread\n\n#groceries #home", today: Self.today).map(\.tags) == [["dairy", "groceries", "home"], ["groceries", "home"]])
        #expect(titles("milk\n\neggs\n[] bread", true) == ["todo:milk", "todo:eggs", "todo:bread"])
    }

    @Test func typedListsQuotesAndHeadings() {
        let types = (Doc.fromText("# Plan\n- milk\n- eggs\n2. first\n3. second\n> said so\nplain")["content"]?.arrayValue ?? []).compactMap { $0["type"]?.stringValue }
        #expect(types == ["heading", "bulletList", "orderedList", "blockquote", "paragraph"])
        let list = Doc.fromText("- milk\n- eggs")["content"]?.arrayValue?.first
        #expect(list?["content"]?.arrayValue?.count == 2)
        #expect(Doc.fromText("2. first")["content"]?.arrayValue?.first?["attrs"]?["start"]?.intValue == 2)
        #expect(Doc.fromText("-not a list")["content"]?.arrayValue?.first?["type"]?.stringValue == "paragraph")
    }

    @Test func fromTheBox() {
        let entries = EntryParser.entries(
            from: Self.doc(Self.para(Self.t("Party prep")), Self.para(Self.t("at Sam’s")), Self.tasks(Self.item(false, Self.para(Self.t("cake @fri"))), Self.item(true, Self.para(Self.t("balloons")))), Self.para(Self.t("#home"))),
            today: Self.today)
        #expect(entries.count == 3)
        #expect(entries[0].kind == .note && entries[0].content == Self.doc(Self.para(Self.t("Party prep")), Self.para(Self.t("at Sam’s"))) && entries[0].tags == ["home"])
        #expect(entries[1].title == "cake" && entries[1].due == "2026-11-13" && entries[1].content == Doc.empty)
        #expect(entries[2].title == "balloons" && entries[2].done)

        let link: [JSONValue] = [["type": "link", "attrs": ["href": "https://a.example"]]]
        let read = EntryParser.entries(from: Self.doc(Self.para(Self.t("Read "), Self.t("this", link), Self.t(" later #reading"))), today: Self.today)
        #expect(read.first?.tags == ["reading"] && read.first?.content == Self.doc(Self.para(Self.t("Read "), Self.t("this", link), Self.t(" later"))))

        let code: JSONValue = ["type": "codeBlock", "content": [Self.t("#include <stdio.h>\n@media print {}")]]
        let inline: [JSONValue] = [["type": "code"]]
        let coded = EntryParser.entries(from: Self.doc(Self.para(Self.t("Snippet #c")), code, Self.tasks(Self.item(false, Self.para(Self.t("run "), Self.t("@daily", inline), Self.t(" #ops @fri"))))), today: Self.today)
        #expect(coded.count == 2 && coded[0].content == Self.doc(Self.para(Self.t("Snippet")), code) && coded[0].tags == ["c"])
        #expect(coded[1].title == "run @daily" && coded[1].tags == ["ops"] && coded[1].due == "2026-11-13")

        let nested = Self.item(false, Self.para(Self.t("Trip")), Self.para(Self.t("passport")), Self.tasks(Self.item(false, Self.para(Self.t("book hotel")))))
        let trip = EntryParser.entries(from: Self.doc(Self.tasks(nested)), today: Self.today)
        #expect(trip.map(\.title) == ["Trip", "book hotel"] && trip[0].content == Self.doc(Self.para(Self.t("passport"))))

        #expect(EntryParser.entries(from: Self.doc(Self.para(Self.t("[x] posted the letter"))), today: Self.today).first?.title == "posted the letter")
        #expect(EntryParser.entries(from: Self.doc(Self.para(), Self.tasks(Self.item(false, Self.para())), Self.para(Self.t("#work"))), today: Self.today).isEmpty)
        let photo: JSONValue = ["type": "photo", "attrs": ["id": "p-1"]]
        #expect(EntryParser.entries(from: Self.doc(photo), today: Self.today).first?.content == Self.doc(photo))
    }

    @Test func dueWords() {
        #expect(EntryParser.parseDue("Tomorrow", today: Self.today) == "2026-11-13")
        #expect(EntryParser.parseDue("2026-02-30", today: Self.today) == nil)
        #expect(EntryParser.parseDue("fr", today: Self.today) == nil)
        #expect(EntryParser.parseDue("fri", today: Self.today) == "2026-11-13")
        #expect(EntryParser.parseDue("monday", today: Self.today) == "2026-11-16")
        #expect(EntryParser.parseDue("thu", today: Self.today) == "2026-11-19")
        let rent = parse("[] Pay rent @monthly @2026-12-01 @9am")
        #expect(rent?.due == "2026-12-01" && rent?.dueTime == "09:00" && rent?.repeat == Repeat(unit: .month, every: 1))
        let dentist = parse("[] Call the dentist @3:30pm")
        #expect(dentist?.due == Self.today && dentist?.dueTime == "15:30")
        #expect(parse("[] Ask @bob about 3pm")?.title == "Ask @bob about 3pm")
        #expect(["fri", "3pm", "weekly", "bob"].map { EntryParser.dueKind($0, today: Self.today) } == [.date, .time, .repeat, nil])
    }
}

@Suite struct RepeatTests {
    static let today = "2026-11-12"
    let daily = Repeat(unit: .day, every: 1)
    let weekly = Repeat(unit: .week, every: 1)
    let monthly = Repeat(unit: .month, every: 1)
    let weekdays = Repeat(unit: .weekday, every: 1)

    @Test func nextDue() {
        #expect(daily.nextDue(after: Self.today, today: Self.today) == "2026-11-13")
        #expect(Repeat(unit: .week, every: 2).nextDue(after: Self.today, today: Self.today) == "2026-11-26")
        #expect(Repeat(unit: .year, every: 1).nextDue(after: Self.today, today: Self.today) == "2027-11-12")
        #expect(weekly.nextDue(after: "2026-11-20", today: Self.today) == "2026-11-27")
        #expect(daily.nextDue(after: "2026-11-09", today: Self.today) == "2026-11-13")
        #expect(weekly.nextDue(after: "2026-11-09", today: Self.today) == "2026-11-16")
        #expect(monthly.nextDue(after: "2026-08-30", today: Self.today) == "2026-11-30")
        #expect(monthly.nextDue(after: "2026-01-31", today: "2026-01-31") == "2026-02-28")
        #expect(monthly.nextDue(after: "2026-01-31", today: "2026-03-05") == "2026-03-31")
        #expect(Repeat(unit: .year, every: 1).nextDue(after: "2028-02-29", today: "2028-02-29") == "2029-02-28")
        #expect(weekdays.nextDue(after: "2026-11-13", today: "2026-11-13") == "2026-11-16")
        #expect(weekdays.nextDue(after: "2026-11-09", today: Self.today) == "2026-11-13")
        #expect(weekdays.firstDue(today: "2026-11-14") == "2026-11-16")
        #expect(weekly.firstDue(today: "2026-11-14") == "2026-11-14")
        #expect(weekly.nextDue(after: nil, today: Self.today) == "2026-11-19")
    }

    @Test func words() {
        #expect(Repeat.parse("Weekly") == weekly && Repeat.parse("weekdays") == weekdays && Repeat.parse("every-day") == daily)
        #expect(Repeat.parse("every-3-months") == Repeat(unit: .month, every: 3))
        for word in ["every-0-days", "every-2-weekdays", "fortnightly", "every", "every-2"] { #expect(Repeat.parse(word) == nil, "\(word)") }
        for r in Repeat.choices + [Repeat(unit: .day, every: 3)] { #expect(Repeat.parse(r.word) == r) }
        #expect(Repeat.choices.map(\.label) == ["Daily", "Every weekday", "Weekly", "Every 2 weeks", "Monthly", "Yearly"])
        #expect(Repeat(unit: .day, every: 3).label == "Every 3 days")
    }

    @Test func tickingARepeatingTodoMovesItOn() {
        var todo = Card(id: "t", vaultId: "v", updatedAt: 1, deleted: false, seq: 0, payload: ["type": "todo", "status": "open", "due": "2026-11-09", "start": "2026-11-07", "waiting": true])
        todo.repeat = weekly
        let next = todo.complete(today: Self.today, at: 5)
        #expect(next == "2026-11-16" && todo.due == "2026-11-16" && todo.start == "2026-11-14" && !todo.isDone && !todo.waiting)
        var once = Card(id: "o", vaultId: "v", updatedAt: 1, deleted: false, seq: 0, payload: ["type": "todo", "status": "open", "due": "2026-11-09"])
        #expect(once.isOverdue(today: Self.today))
        once.complete(today: Self.today, at: 5)
        #expect(once.isDone && !once.isOverdue(today: Self.today))
    }
}

@Suite struct StreamTests {
    static func card(_ id: String, _ fields: [String: JSONValue], vault: String = "v1", created: Int64 = 1) -> Card {
        var p: [String: JSONValue] = ["type": "note", "title": "", "tags": [], "content": Doc.fromText(id), "createdAt": .int(created)]
        p.merge(fields) { _, new in new }
        return Card(id: id, vaultId: vault, updatedAt: created, deleted: false, seq: 1, payload: p)
    }

    @Test func filtersAndOrders() {
        let day: Int64 = 86_400_000
        let base = Int64(DateKey.date("2026-11-10")!.timeIntervalSince1970 * 1000)
        let cards = [
            Self.card("a", [:], created: base),
            Self.card("b", ["type": "todo", "status": "open", "due": "2026-11-12"], created: base + day),
            Self.card("c", ["type": "todo", "status": "open", "due": "2026-11-20", "dueTime": "09:00"], created: base + 2 * day),
            Self.card("d", ["type": "todo", "status": "open", "due": "2026-11-12", "waiting": true], created: base + 3 * day),
            Self.card("e", ["archived": true], created: base),
            Self.card("f", ["template": true], created: base),
            Self.card("g", ["stack": ["a"]], created: base + 4 * day),
            Self.card("tag", ["type": "tag", "title": "Home"]),
        ]
        let index = CardIndex(cards)
        let ids = { (f: StreamFilter) in Stream.items(index, f, today: "2026-11-12").map(\.card.id) }
        #expect(ids(StreamFilter()) == ["a", "e", "b", "c", "d", "g"].filter { $0 != "e" })
        #expect(ids(StreamFilter(status: .today)) == ["b"])
        #expect(ids(StreamFilter(status: .waiting)) == ["d"])
        #expect(ids(StreamFilter(status: .upcoming)) == ["c"])
        #expect(ids(StreamFilter(type: .stack)) == ["g"])
        #expect(ids(StreamFilter(type: .note)) == ["a"])
        #expect(ids(StreamFilter(archived: true)) == ["e"])
        #expect(ids(StreamFilter(template: true)) == ["f"])
        #expect(ids(StreamFilter(sort: .newest)) == ["g", "d", "c", "b", "a"])
        #expect(ids(StreamFilter(sort: .due)) == ["b", "d", "c", "a", "g"])
        #expect(ids(StreamFilter(when: "2026-11-11..2026-11-12")) == ["b", "c"])
        // Kept to a folder's spaces, a card shared into one of them included; one space picked wins over the folder.
        let elsewhere = CardIndex(cards + [Self.card("h", [:], vault: "v2", created: base), Self.card("i", [:], vault: "v3", created: base)])
        let within = { (f: StreamFilter, into: SharedInto) in Stream.items(elsewhere, f, today: "2026-11-12", sharedInto: into).map(\.card.id) }
        #expect(within(StreamFilter(vaultIds: ["v2"]), [:]) == ["h"])
        #expect(within(StreamFilter(vaultIds: ["v2"]), ["i": ["v2"]]) == ["h", "i"])
        #expect(within(StreamFilter(vaultId: "v3", vaultIds: ["v2"]), [:]) == ["i"])
        #expect(Stream.foldStacks(Stream.items(index, StreamFilter(), today: "2026-11-12"), stackOf: index.stackOf).map(\.card.id) == ["b", "c", "d", "g"])
        #expect(index.stackEntries(index.byId["g"]!).map(\.id) == ["a"])
        #expect(moveInStack(["a", "hidden", "b", "c"], shown: ["a", "b", "c"], id: "a", to: 2) == ["b", "hidden", "c", "a"])
        #expect(moveInStack(["a", "hidden", "b", "c"], shown: ["a", "b", "c"], id: "c", to: 0) == ["c", "hidden", "a", "b"])
    }

    @Test func foldersOfSpaces() {
        func space(_ id: String, _ members: Int) -> Vault {
            var v = Vault(id: id, name: id, owner_id: "u1", lock: .none, ai_access: .off, created_at: 1, pin: nil, hidden: false)
            v.members = members
            return v
        }
        let alone = [space("a", 1), space("b", 1)]
        let work = ChatFolder(id: "f-work", name: "Work", vaultIds: ["b", "c"])
        #expect(FolderTab.tabs(alone, [work]).map(\.label) == ["All", "Work"])
        let mixed = alone + [space("c", 3)]
        #expect(FolderTab.tabs(mixed, []).map(\.id) == ["all", "shared", "personal"])
        #expect(FolderTab.spaces(in: "shared", mixed, []).map(\.id) == ["c"])
        #expect(FolderTab.spaces(in: "personal", mixed, []).map(\.id) == ["a", "b"])
        #expect(FolderTab.spaces(in: "f-work", mixed, [work]).map(\.id) == ["b", "c"])
    }

    @Test func pastedPicturesAndImageUrls() {
        #expect(Doc.standaloneImageUrl(" https://img.example/cat.PNG?w=600 ") == "https://img.example/cat.PNG?w=600")
        #expect(Doc.standaloneImageUrl("https://github.com/yun-cheng/notes-app") == nil)
        #expect(Doc.standaloneImageUrl("https://img.example/icon.svg") == nil)
        #expect(Doc.standaloneImageUrl("look https://img.example/cat.jpg") == nil)
        let inserted = Doc.extractInsertedImageUrl(from: "Look at this ", to: "Look at this https://img.example/cat.jpg")
        #expect(inserted?.url == "https://img.example/cat.jpg")
        #expect(inserted?.restored == "Look at this ")
        #expect(Doc.extractInsertedImageUrl(from: "https://img.example/cat.jp", to: "https://img.example/cat.jpg") == nil)
        let alone = Doc.picturesInHtml("<img src=\"https://img.example/a.png?a=1&amp;b=2\">")
        #expect(alone.sources == ["https://img.example/a.png?a=1&b=2"] && alone.alone)
        let mixed = Doc.picturesInHtml("<p>Hello <img src='https://img.example/a.png'></p>")
        #expect(mixed.sources == ["https://img.example/a.png"] && !mixed.alone)
        #expect(Doc.decodeDataImage("data:image/png;base64,iVBORw==") != nil)
        #expect(Doc.decodeDataImage("data:image/svg+xml;base64,PHN2Zz4=") == nil)
    }

    @Test func tagGroupsAndScope() {
        let high = Self.card("high", ["type": "tag", "title": "High"])
        let low = Self.card("low", ["type": "tag", "title": "Low"])
        let group = Self.card("prio", ["type": "tag", "title": "Priority", "members": ["high", "low"], "choice": "one", "ordered": true])
        let home = Self.card("home", ["type": "tag", "title": "Home", "scope": "vault"], vault: "family")
        let groups = TagGroups([group, high, low, home])
        #expect(groups.with(["high", "x"], "low") == ["x", "low"])
        #expect(groups.order(["x", "low", "high"]) == ["high", "low", "x"])
        #expect(groups.clashing(["high", "low"]) == ["high", "low"])
        #expect(groups.isGroupName(" priority "))
        #expect(groups.groups.first?.pick(["high"], nil) == [])
        let shared: SharedInto = ["home": ["personal"]]
        #expect(home.offered(in: "personal", shared) && home.offered(in: "family", [:]) && !home.offered(in: "work", shared))
        #expect(tagsFor([high, home], vaultId: "family", [:]).map(\.id) == ["home", "high"])
        #expect(tagNamed("HOME", in: [high, home], vaultId: "work", [:]) == nil)
        #expect(home.tagVaults(shared) == ["family", "personal"] && high.tagVaults(shared) == nil)
    }

    @Test func searchFindsWordsTheirStartsAndTypos() {
        let cards = [Self.card("one", ["title": "Packing list"]), Self.card("two", ["content": Doc.fromText("買菜 and errands")]), Self.card("three", ["content": Doc.fromText("Holiday photos")])]
        let search = CardSearch(CardIndex(cards))
        #expect(search.search("pack").first?.card.id == "one")
        #expect(search.search("菜").first?.card.id == "two")
        #expect(search.search("holliday").first?.card.id == "three")
        #expect(search.search("packing holiday").isEmpty)
        #expect(CardSearch.tokenize("買菜 and C#") == ["買", "菜", "and", "C"])
    }

    @Test func searchSnippetsSnapToWordBoundariesSafely() {
        let prose = "Introductory paragraph with several ordinary words before botanical gardens appear right in the middle of the sentence followed by concluding remarks"
        let snapped = CardSearch.snippet(prose, ["botanical"], width: 55)
        #expect(snapped.hasPrefix("…"))
        #expect(snapped.hasSuffix("…"))
        #expect(snapped.contains("botanical"))
        // Should not start or end mid-word ("…tory" / "…senten…").
        let inner = String(snapped.dropFirst().dropLast())
        #expect(!inner.hasPrefix(" "))
        #expect(!inner.hasSuffix(" "))
        let firstWord = inner.split(separator: " ").first.map(String.init) ?? ""
        let lastWord = inner.split(separator: " ").last.map(String.init) ?? ""
        #expect(prose.split(separator: " ").map(String.init).contains(firstWord))
        #expect(prose.split(separator: " ").map(String.init).contains(lastWord))

        // Spaceless CJK text never skips the matched term.
        let cjk = String(repeating: "漢", count: 50) + "目標詞" + String(repeating: "字", count: 50)
        let cjkSnippet = CardSearch.snippet(cjk, ["目", "標"], width: 60)
        #expect(cjkSnippet.contains("目標詞"))

        // Long spaceless token keeps the match intact instead of jumping past it.
        let longToken = String(repeating: "a", count: 55) + "needle" + String(repeating: "b", count: 55)
        let tokenSnippet = CardSearch.snippet(longToken, ["needle"], width: 60)
        #expect(tokenSnippet.contains("needle"))

        // Narrow width <= 40 clamps lead-in so the matched term stays visible.
        let narrow = CardSearch.snippet(prose, ["botanical"], width: 30)
        #expect(narrow.contains("botanical"))
        #expect(narrow.hasPrefix("…"))
        #expect(narrow.hasSuffix("…"))
    }

    @Test func searchAvoidsRepeatingUntitledFirstLineWhenBodyHasMoreLines() {
        let multiLine = Self.card("u1", ["content": Doc.fromText("Weekly sync notes\nReview Q4 roadmap with design")])
        let singleLine = Self.card("u2", ["content": Doc.fromText("Single line reminder")])
        let titled = Self.card("t1", ["title": "Project plan", "content": Doc.fromText("Weekly sync notes\nSecond line")])
        let search = CardSearch(CardIndex([multiLine, singleLine, titled]))

        let hitTitle = search.search("sync").first { $0.card.id == "u1" }
        #expect(hitTitle?.snippet == "Review Q4 roadmap with design")

        let hitBody = search.search("roadmap").first { $0.card.id == "u1" }
        #expect(hitBody?.snippet == "Review Q4 roadmap with design")

        let hitSingle = search.search("Single").first { $0.card.id == "u2" }
        #expect(hitSingle?.snippet == "Single line reminder")

        let hitTitled = search.search("sync").first { $0.card.id == "t1" }
        #expect(hitTitled?.snippet.contains("Weekly sync notes") == true)
    }

    @Test func searchFallsBackToFullTextForMatchInTruncatedUntitledFirstLine() {
        let firstLine = "Opening notes " + String(repeating: "context ", count: 10) + "constellation sighting"
        #expect(firstLine.count > Doc.firstLineMax)
        let card = Self.card("u-long", ["content": Doc.fromText("\(firstLine)\nSecond line follow-up")])
        #expect(!card.displayTitle.contains("constellation"))
        let search = CardSearch(CardIndex([card]))

        // Match sits deep in line 1 past displayTitle's truncation limit: must fall back to full text so the match isn't lost.
        let hitDeep = search.search("constellation").first { $0.card.id == "u-long" }
        #expect(hitDeep?.snippet.contains("constellation") == true)

        // Match in the visible start of line 1 still deduplicates to line 2.
        let hitHead = search.search("Opening").first { $0.card.id == "u-long" }
        #expect(hitHead?.snippet == "Second line follow-up")

        // Match in line 2 also stays on line 2.
        let hitBody = search.search("follow").first { $0.card.id == "u-long" }
        #expect(hitBody?.snippet == "Second line follow-up")
    }

    @Test func searchFallsBackToFullTextForUntitledMultiLineVoiceTranscriptMatch() {
        let voiceContent: JSONValue = [
            "type": "doc",
            "content": [
                EntryTests.para(EntryTests.t("Voice memo")),
                EntryTests.para(EntryTests.t("Meeting follow-up")),
                Doc.fileNode(
                    id: "voice-1",
                    name: "memo.m4a",
                    mime: "audio/mp4",
                    size: 2048,
                    extra: ["transcript": "Remember to book Kyoto flights before Friday"]
                ),
            ],
        ]
        let card = Self.card("u-voice", ["content": voiceContent])
        let search = CardSearch(CardIndex([card]))

        // Match lives in attached voice transcript (omitted from previewLines): must surface from full text.
        let hitTranscript = search.search("Kyoto").first { $0.card.id == "u-voice" }
        #expect(hitTranscript?.snippet.contains("Kyoto") == true)

        // Match in visible first line still deduplicates to line 2 instead of repeating the title.
        let hitFirstLine = search.search("Voice").first { $0.card.id == "u-voice" }
        #expect(hitFirstLine?.snippet == "Meeting follow-up")
    }

    @Test func retypeAndTemplates() {
        var note = Self.card("n", ["content": Doc.fromText("buy milk")])
        note.retype(.todo)
        #expect(note.type == .todo && note.title == "buy milk" && note.content == Doc.empty && note.payload["status"] == "open")
        note.retype(.note)
        #expect(note.type == .note && note.title == "" && note.content == Doc.fromText("buy milk") && note.payload["status"] == nil)
        let template = Self.card("tp", ["title": "Review {date}", "content": EntryTests.doc(EntryTests.tasks(EntryTests.item(true, EntryTests.para(EntryTests.t("Inbox"))))), "template": true, "color": "blue"])
        let made = template.fromTemplate(today: "2026-11-12")
        #expect(made["title"]?.stringValue == "Review \(DateKey.formatDay("2026-11-12"))")
        #expect(made["content"]?["content"]?.arrayValue?.first?["content"]?.arrayValue?.first?["attrs"]?["checked"] == false)
        #expect(made["color"] == "blue" && made["template"] == nil)
    }

    @Test func deduplicatesSameTelegramMessageAcrossLocalAndEchoCards() {
        var local = Self.card("local-uuid", ["content": Doc.fromText("hi")], vault: "v1", created: 10_000)
        local.telegram = TelegramSource(chat: "200", id: 42)
        var echo = Self.card("tg-det-id", ["content": Doc.fromText("hi")], vault: "v1", created: 10_500)
        echo.telegram = TelegramSource(chat: "200", id: 42)
        var comingDup = Self.card("tg-coming", ["content": Doc.fromText("photo")], vault: "v1", created: 20_000)
        comingDup.telegram = TelegramSource(chat: "200", id: 43, coming: TelegramComing(kind: "photo"))
        var richDup = Self.card("local-photo", ["content": Doc.fromText("photo"), "media": "photo"], vault: "v1", created: 20_100)
        richDup.telegram = TelegramSource(chat: "200", id: 43)
        var otherVault = Self.card("other-vault", ["content": Doc.fromText("hi")], vault: "v2", created: 10_600)
        otherVault.telegram = TelegramSource(chat: "200", id: 42)

        let index = CardIndex([local, echo, comingDup, richDup, otherVault])
        let v1Items = Stream.items(index, StreamFilter(vaultId: "v1"))
        #expect(v1Items.map(\.card.id) == ["local-uuid", "local-photo"])

        let allItems = Stream.items(index, StreamFilter())
        #expect(allItems.map(\.card.id) == ["local-uuid", "other-vault", "local-photo"])
    }
}

@Suite struct BoardTests {
    static func card(_ id: String, _ fields: [String: JSONValue]) -> Card { StreamTests.card(id, fields, created: 100) }

    @Test func columnsAndMoves() {
        let todo = Self.card("todo", ["title": "To do", "type": "tag"])
        let done = Self.card("done", ["title": "Done", "type": "tag"])
        let status = Self.card("status", ["type": "tag", "title": "Status", "members": ["todo", "done"], "choice": "one"])
        let groups = TagGroups([status, todo, done])
        let group = groups.groups[0]
        let a = Self.card("a", ["type": "todo", "status": "open", "tags": ["todo"]])
        let b = Self.card("b", ["tags": []])
        let columns = Board.columns([StreamItem(card: a, day: "", at: 1), StreamItem(card: b, day: "", at: 2)], group: group)
        #expect(columns.map(\.key) == ["", "todo", "done"] && columns[0].items.map(\.card.id) == ["b"] && columns[1].items.map(\.card.id) == ["a"])
        var moved = a
        let (became, next) = Board.groupMove(&moved, group: group, from: "todo", to: "done", today: "2026-11-12", at: 5)
        #expect(became == .done && next == nil && moved.isDone && moved.tags == ["done"])
        var back = moved
        Board.groupMove(&back, group: group, from: "done", to: "todo", today: "2026-11-12", at: 6)
        #expect(!back.isDone && back.tags == ["todo"])
        // Ticking a todo on the board moves it to Done.
        #expect(Board.tagsForStatus(["todo"], groups: groups.groups, done: true) == ["done"])
    }

    @Test func placesBetweenNeighbours() {
        var x = Self.card("x", [:])
        x.position = 1000
        var y = Self.card("y", [:])
        y.position = 2000
        let m = Self.card("m", [:])
        #expect(Board.place(m, at: 1, among: [x, y]) == ["m": 1500])
        // Already before them (written earlier): it stays put.
        #expect(Board.place(m, at: 0, among: [x, y]) == [:])
        #expect(Board.place(m, at: 2, among: [x, y]) == ["m": 2000 + 1024])
        var tight = Self.card("t", [:])
        tight.position = 1000.0
        // No room between two at the same place: the column is spaced out again, the first keeping its place.
        #expect(Board.place(m, at: 1, among: [x, tight]) == ["m": 2024, "t": 3048])
    }
}

@Suite struct VoiceTests {
    @Test func peaksCutsAndJoins() {
        let samples: [Float] = (0..<1600).map { i in i < 800 ? 0.1 : 0.5 }
        let peaks = Voice.peaks(samples, bars: 4)
        #expect(peaks == [20, 20, 100, 100])
        // 250 seconds of sound with a quiet stretch just before two minutes: cut there.
        var long = [Float](repeating: 0.3, count: 250 * 1600)
        for i in (115 * 1600)..<(116 * 1600) { long[i] = 0 }
        let cuts = Voice.cutPoints(long, rate: 1600, most: 120)
        #expect(cuts.count == 2 && abs(cuts[0] - 115 * 1600) < 1600)
        #expect(Voice.wav([0, 1, -1][...], rate: 16000).count == 44 + 6)
        let joined = Voice.join([(0, "你好", "zh", [Doc.Cue(start: 0, text: "你好")]), (120, "世界", "zh", [Doc.Cue(start: 1.5, text: "世界")])])
        #expect(joined.transcript == "你好世界" && joined.cues.last?.start == 121.5)
        let doc: JSONValue = ["type": "doc", "content": [["type": "file", "attrs": ["id": "f1", "mime": "audio/mp4"]]]]
        let next = Voice.withTranscript(doc, fileId: "f1", joined)
        #expect(Doc.files(next!).first?.transcript == "你好世界")
        #expect(Voice.withTranscript(doc, fileId: "f2", joined) == Optional<JSONValue>.none)
    }

    @Test func loudnessLeveling() {
        #expect(abs(Voice.loudness([Float](repeating: 0.5, count: 100)) - (-6.0206)) < 0.05)
        #expect(Voice.loudness([Float](repeating: 0, count: 100)) == -.infinity)
        #expect(Voice.loudness([]) == -.infinity)
        // Nothing said yet: as it is.
        #expect(Voice.nextLevel(nil, heard: -70) == nil)
        #expect(Voice.levelGain(nil) == 1)
        // A quiet recording, at -32 dB: turned up to target (-18 dB -> +14 dB).
        var level = Voice.nextLevel(nil, heard: -32)
        #expect(level == -32)
        #expect(abs(20 * log10(Voice.levelGain(level)) - (Voice.levelTarget + 32)) < 0.001)
        // A pause says nothing of how loud it speaks.
        #expect(Voice.nextLevel(level, heard: -65) == level)
        // Louder speech is followed fast, quieter slowly.
        level = Voice.nextLevel(-32, heard: -12)
        #expect(level == -22)
        #expect(abs((Voice.nextLevel(-22, heard: -32) ?? 0) - (-22.4)) < 0.0001)
        // Within limits: a whisper is turned up 18 dB at most, a shout down 6.
        #expect(abs(20 * log10(Voice.levelGain(-45)) - 18) < 0.001)
        #expect(abs(20 * log10(Voice.levelGain(-3)) - (-6)) < 0.001)

        // Real-time Leveler boosts a quiet recording toward -18 dBFS and limits loud spikes under 1.0.
        let quiet = Voice.Leveler()
        var samples = [Float](repeating: 0.025, count: 16_000) // ~ -32 dBFS for 1 second at 16 kHz
        samples.withUnsafeMutableBufferPointer { buf in
            quiet.process(channels: [buf], frames: buf.count, sampleRate: 16_000)
        }
        #expect(quiet.level != nil)
        #expect(quiet.gain > 4.0 && quiet.gain < 5.2) // +14 dB ≈ 5.01x
        #expect(Voice.loudness(Array(samples.suffix(1600))) > -20) // boosted near -18 dBFS

        // Soft limiter prevents digital clipping even on a huge transient after boosting.
        var spike: [Float] = [0.9, -0.9, 5.0, -5.0]
        let boosted = Voice.Leveler(initialLevel: -45)
        spike.withUnsafeMutableBufferPointer { buf in
            boosted.process(channels: [buf], frames: buf.count, sampleRate: 16_000)
        }
        #expect(spike.allSatisfy { abs($0) < 0.99 })
    }
}

@Suite struct MarkdownImportTests {
    @Test func readsMarkdownAndFrontMatter() {
        let doc = MarkdownImport.doc("# Trip\n\n- [ ] passport\n- [x] **charger**\n\nSee [[Packing]] and [site](https://a.example) ||secret||\n\n```js\nx()\n```")
        let types = doc["content"]?.arrayValue?.compactMap { $0["type"]?.stringValue }
        #expect(types == ["heading", "taskList", "paragraph", "codeBlock"])
        #expect(doc["content"]?.arrayValue?[1]["content"]?.arrayValue?[1]["attrs"]?["checked"] == true)
        let files = [
            (name: "Packing.md", text: "---\ntitle: \"Packing\"\ntags: [travel, \"to do\"]\ntype: todo\ndue: 2026-12-01\ntime: \"09:30\"\nrepeat: weekly\nstatus: open\n---\n\n# Packing\n\nSee [[trip notes]]\n\n## Page 2\n\nBack"),
            (name: "trip notes.md", text: "Just text, linked to [[Packing]]"),
        ]
        let entries = MarkdownImport.entries(files, today: "2026-11-22")
        #expect(entries.count == 2)
        #expect(entries[0].kind == .todo && entries[0].title == "Packing" && entries[0].tags == ["travel", "to do"] && entries[0].due == "2026-12-01" && entries[0].dueTime == "09:30" && entries[0].repeat == Repeat(unit: .week, every: 1))
        #expect(entries[0].pages.count == 1)
        // Links between the files reach each other by name.
        let link = entries[1].content["content"]?.arrayValue?.first?["content"]?.arrayValue?.last
        #expect(link?["type"] == "cardLink" && link?["attrs"]?["id"]?.stringValue == entries[0].id)
        // A zip of them, as this app's export makes.
        let zipped = Backup.zip([.init(path: "notes/a.md", text: "# A\nhello"), .init(path: ".hidden/b.md", text: "x")])
        let unzipped = MarkdownImport.filesFromZip(zipped)
        #expect(unzipped.map(\.name) == ["notes/a.md"] && unzipped.first?.text == "# A\nhello")
    }
}

@Suite struct JournalPathTests {
    @Test func namesDraftsAsTheWebDoes() {
        #expect(StreamFilter().journalPath == "/journal")
        #expect(StreamFilter(type: .todo, tagId: "t1", vaultId: "v1").journalPath == "/journal?type=todo&tag=t1&vault=v1")
        #expect(StreamFilter(sort: .group("g"), when: "2026-11-03..2026-11-09").journalPath == "/journal?sort=group%3Ag&when=2026-11-03..2026-11-09")
        #expect(StreamFilter(archived: true).journalPath == "/archive")
    }
}

@Suite struct AttachmentSweepTests {
    @Test func trashesWhatNoEntryHolds() {
        let day: Int64 = 86_400_000
        let now: Int64 = 100 * day
        func stored(_ id: String, trashed: Int64? = nil) -> StoredAttachment {
            StoredAttachment(id: id, vault_id: "v1", mime: "image/jpeg", size: 1, created_at: 0, trashed_at: trashed)
        }
        let card = StreamTests.card("c", ["content": ["type": "doc", "content": [["type": "photo", "attrs": ["id": "kept"]]]]])
        let plan = AttachmentSweep.plan(
            stored: [stored("kept", trashed: now - day), stored("loose"), stored("old", trashed: now - 31 * day)], cards: [card], judges: { _ in true }, mayDelete: true,
            holders: ["loose": .init(card: "c", name: nil)], now: now)
        #expect(plan.keep == ["kept"] && plan.trash.map(\.id) == ["loose"] && plan.trash.first?.from == "c" && plan.remove == ["old"])
        #expect(stored("x", trashed: now - day).daysLeft(now: now) == 29)
    }

    @Test func aPhotosOriginalIsHeldWithIt() {
        let card = StreamTests.card("c", ["content": ["type": "doc", "content": [["type": "photo", "attrs": ["id": "p1", "original": ["id": "p1-original", "name": "IMG.HEIC", "size": 40]]]]]])
        #expect(AttachmentSweep.held(card).map(\.id) == ["p1", "p1-original"])
    }
}

@Suite struct AutoArchiveTests {
    static let day: Int64 = AutoArchive.dayMs
    static let now: Int64 = 100 * day

    static func vault(_ id: String, archiveDoneDays: Int? = nil, role: Vault.Role? = nil, withheld: Bool? = nil) -> Vault {
        Vault(
            id: id, name: id, owner_id: "o", lock: .none, ai_access: .off, created_at: 1, pin: nil, hidden: false,
            role: role, members: nil, encryption: nil, waiting: nil, members_need_pin: nil, withheld: withheld,
            chat: archiveDoneDays.map { Vault.ChatSettings(archiveDoneDays: $0) }
        )
    }

    static func doneTodo(_ id: String, daysAgo: Int64, vaultId: String = "v", updatedDaysAgo: Int64? = nil, viewOnly: Bool = false) -> Card {
        var payload: [String: JSONValue] = [
            "type": "todo", "title": .string(id), "content": Doc.empty, "tags": [],
            "status": "done", "completedAt": .int(now - daysAgo * day), "createdAt": .int(1),
        ]
        if viewOnly { payload["viewOnly"] = true }
        return Card(id: id, vaultId: vaultId, updatedAt: now - (updatedDaysAgo ?? daysAgo) * day, deleted: false, seq: 1, payload: payload)
    }

    @Test func takesDoneTodosLeftThatLong() {
        let open = Card(id: "open", vaultId: "v", updatedAt: 0, deleted: false, seq: 1, payload: ["type": "todo", "title": "open", "status": "open", "content": Doc.empty, "tags": []])
        let todos = [Self.doneTodo("old", daysAgo: 8), Self.doneTodo("new", daysAgo: 3), open, Self.doneTodo("elsewhere", daysAgo: 40, vaultId: "w")]
        let due = AutoArchive.doneTodosToArchive(todos: todos, vaults: [Self.vault("v", archiveDoneDays: 7), Self.vault("w")], locked: [], now: Self.now)
        #expect(due.map(\.id) == ["old"])
    }

    @Test func countsFromLastChange() {
        let changed = Self.doneTodo("changed", daysAgo: 10, updatedDaysAgo: 2)
        let vaults = [Self.vault("v", archiveDoneDays: 7)]
        #expect(AutoArchive.doneTodosToArchive(todos: [changed], vaults: vaults, locked: [], now: Self.now).isEmpty)
        #expect(AutoArchive.doneTodosToArchive(todos: [changed], vaults: vaults, locked: [], now: Self.now + 5 * Self.day).map(\.id) == ["changed"])
    }

    @Test func leavesLockedWithheldViewerAndViewOnly() {
        let todos = [
            Self.doneTodo("a", daysAgo: 9),
            Self.doneTodo("b", daysAgo: 9, vaultId: "locked"),
            Self.doneTodo("c", daysAgo: 9, vaultId: "viewer"),
            Self.doneTodo("d", daysAgo: 9, viewOnly: true),
            Self.doneTodo("e", daysAgo: 9, vaultId: "withheld"),
        ]
        let vaults = [
            Self.vault("v", archiveDoneDays: 7),
            Self.vault("locked", archiveDoneDays: 7),
            Self.vault("viewer", archiveDoneDays: 7, role: .viewer),
            Self.vault("withheld", archiveDoneDays: 7, withheld: true),
        ]
        #expect(AutoArchive.doneTodosToArchive(todos: todos, vaults: vaults, locked: ["locked"], now: Self.now).map(\.id) == ["a"])
    }

    @Test func describesAutoArchivedChange() async throws {
        let repo = try Repository(path: ":memory:")
        try await repo.putVaults([Self.vault("v", archiveDoneDays: 7)])
        let todo = try await repo.createTodo(title: "Done task", vaultId: "v", done: true)
        _ = try await repo.update(todo.id, group: repo.action(), auto: true) { $0.archived = true }
        let log = try await repo.changes().map(\.change)
        #expect(log.last.map(Changes.describe) == "Archived automatically")
    }

    @Test func describesSettingsChanges() {
        let rename = SettingsChange(id: "1", at: 1, scope: "space", vault_id: "v", vault_name: "Work", user_id: "u", actor_id: "u", actor_name: "Ann", via: "Claude", field: "name", before: "Old", after: "Work")
        #expect(SettingsChanges.describe(rename) == .init(what: "Renamed the space", from: "Old", to: "Work"))
        let archive = SettingsChange(id: "2", at: 2, scope: "space", vault_id: "v", vault_name: "Work", user_id: "u", actor_id: "u", actor_name: "Ann", via: nil, field: "archiveDoneDays", before: .null, after: .int(7))
        #expect(SettingsChanges.describe(archive) == .init(what: "Archive done todos", from: "Never", to: "After a week"))
        #expect(SettingsChanges.revertible.contains("archiveDoneDays"))
        #expect(!SettingsChanges.revertible.contains("encrypted"))
    }

    @Test func streamContainsAndWhenPresets() {
        func card(_ content: JSONValue, location: CardLocation? = nil) -> Card {
            var p: [String: JSONValue] = ["type": "note", "title": "", "content": content, "tags": []]
            if let loc = location {
                p["location"] = ["lat": .double(loc.lat), "lng": .double(loc.lng)]
            }
            return Card(id: "c", vaultId: "v", updatedAt: 1, deleted: false, seq: 1, payload: p)
        }
        let videoDoc: JSONValue = ["type": "doc", "content": [Doc.fileNode(id: "f1", name: "a.mp4", mime: "video/mp4", size: 10)]]
        let audioDoc: JSONValue = ["type": "doc", "content": [Doc.fileNode(id: "f2", name: "a.m4a", mime: "audio/mp4", size: 10)]]
        let codeDoc: JSONValue = ["type": "doc", "content": [["type": "paragraph", "content": [["type": "text", "text": "x", "marks": [["type": "code"]]]]]]]
        let hiddenDoc: JSONValue = ["type": "doc", "content": [["type": "paragraph", "content": [["type": "text", "text": "s", "marks": [["type": "hidden"]]]]]]]
        let checkDoc: JSONValue = ["type": "doc", "content": [["type": "taskList", "content": [["type": "taskItem", "attrs": ["checked": false]]]]]]
        let entryDoc: JSONValue = ["type": "doc", "content": [["type": "paragraph", "content": [["type": "cardLink", "attrs": ["id": "other", "label": "Other"]]]]]]

        #expect(Stream.contains(card(videoDoc), .video))
        #expect(!Stream.contains(card(videoDoc), .audio))
        #expect(Stream.contains(card(audioDoc), .audio))
        #expect(Stream.contains(card(codeDoc), .code))
        #expect(Stream.contains(card(hiddenDoc), .hidden))
        #expect(Stream.contains(card(checkDoc), .checklist))
        #expect(Stream.contains(card(entryDoc), .entry))
        #expect(Stream.contains(card(Doc.empty, location: CardLocation(lat: 25.0, lng: 121.5)), .location))
        #expect(!Stream.contains(card(Doc.empty), .location))

        #expect(Stream.whenRange("yesterday", today: "2026-03-01") == ("2026-02-28", "2026-02-28"))
        #expect(Stream.whenRange("this-month", today: "2026-03-15") == ("2026-03-01", "2026-03-15"))
        #expect(Stream.whenRange("last-month", today: "2026-03-15") == ("2026-02-01", "2026-02-28"))
        #expect(Stream.whenRange("this-year", today: "2026-03-15") == ("2026-01-01", "2026-03-15"))
        #expect(Stream.whenRange("last-year", today: "2026-03-15") == ("2025-01-01", "2025-12-31"))

        #expect(Stream.spanRange("2026-11-03", count: 1, unit: .week, side: .starting) == ("2026-11-03", "2026-11-09"))
        #expect(Stream.spanRange("2026-11-09", count: 1, unit: .week, side: .ending) == ("2026-11-03", "2026-11-09"))
        #expect(Stream.spanRange("2026-11-09", count: 1, unit: .week, side: .around) == ("2026-11-02", "2026-11-16"))
        #expect(Stream.spanSide("2026-11-09", count: 1, unit: .week, today: "2026-11-09") == .ending)
        #expect(Stream.spanSide("2026-11-01", count: 1, unit: .week, today: "2026-11-09") == .starting)
    }

    @Test func photoFactsMediaEntryAndPatch() {
        let photoNode: JSONValue = [
            "type": "photo",
            "attrs": [
                "id": "p1",
                "width": 1200,
                "height": 800,
                "taken": "2024-05-03T14:22:10+09:00",
                "favorite": true,
                "camera": ["make": "Apple", "model": "iPhone 15 Pro", "f": .double(1.8), "exposure": .double(0.0083333), "iso": 50, "focal": .double(6.9), "focal35": 24],
                "original": ["id": "p1-original", "name": "IMG_0001.HEIC", "mime": "image/heic", "size": 3_400_000, "width": 4032, "height": 3024],
                "motion": ["id": "p1-motion", "mime": "video/mp4", "size": 900_000],
                "edited": "p1-edited",
            ],
        ]
        var card = Card(id: "c1", vaultId: "v1", updatedAt: 1, deleted: false, seq: 1, payload: [
            "type": "note",
            "title": "",
            "media": "photo",
            "batch": "b1",
            "content": ["type": "doc", "content": [photoNode, ["type": "paragraph", "content": [["type": "text", "text": "Tokyo sunset"]]]]],
            "tags": [],
        ])
        let facts = Doc.mediaFacts(in: card, id: "p1")
        #expect(facts?.taken == "2024-05-03T14:22:10+09:00")
        #expect(facts?.favorite == true)
        #expect(facts?.original?.id == "p1-original")
        #expect(facts?.motion?.id == "p1-motion")
        #expect(facts?.edited == "p1-edited")
        #expect(Doc.photoOriginalIds(card.content) == ["p1-original", "p1-motion", "p1-edited"])
        #expect(PhotoInfo.exposureLine(facts!.camera!) == "ƒ/1.8 · 1/120 s · ISO 50 · 6.9 mm (24 mm)")
        #expect(PhotoInfo.megapixels(width: 4032, height: 3024) == "12.2 MP")
        #expect(PhotoInfo.shotAt(facts: facts, card: card).day == "2024-05-03")
        #expect(PhotoInfo.formatTakenFields(date: "2024-05-03", time: "14:22", zone: "+09:00") == "2024-05-03T14:22:00+09:00")

        #expect(MediaEntry.isPureMedia(card))
        // One from before entries said what they were is one too when it's an attachment alone, without a word.
        let older = { (words: Bool) in Card(id: "c2", vaultId: "v1", updatedAt: 1, deleted: false, seq: 1, payload: [
            "type": "note", "title": "", "tags": ["home"],
            "content": ["type": "doc", "content": [photoNode, words ? ["type": "paragraph", "content": [["type": "text", "text": "The view"]]] : ["type": "paragraph"]]],
        ]) }
        #expect(MediaEntry.mediaKind(of: older(false)) == "photo")
        #expect(MediaEntry.mediaKind(of: older(true)) == nil)
        #expect(MediaEntry.photoCaption(in: card, mediaId: "p1") == "Tokyo sunset")
        if let updatedDoc = MediaEntry.withMediaCaption(card, caption: "Shibuya dusk") {
            card.content = updatedDoc
        }
        #expect(MediaEntry.photoCaption(in: card, mediaId: "p1") == "Shibuya dusk")

        let changed = MediaPatch.apply(to: &card, mediaId: "p1", patch: ["favorite": .bool(false), "taken": .string("2024-05-04T09:00:00+09:00")])
        #expect(changed)
        let after = Doc.mediaFacts(in: card, id: "p1")
        #expect(after?.favorite == false)
        #expect(after?.taken == "2024-05-04T09:00:00+09:00")
        #expect(after?.original?.id == "p1-original")
    }

    @Test func photoEditMemoriesAndStacks() {
        let edit = PhotoEdit(rotate: 90, flipH: true, crop: PhotoCrop.forAspect(imageAspect: 1.5, targetAspect: 1.0), brightness: 15, warmth: -20)
        let round = PhotoEdit.parse(edit.json)
        #expect(round == edit.normalized)
        #expect(PhotoEdit.rotateBy(270, delta: 90) == nil)
        #expect(PhotoEdit.rotateBy(nil, delta: -90) == 270)

        struct Sample { let id: String; let day: String; let facts: PhotoFacts }
        let items = [
            Sample(id: "a", day: "2025-12-07", facts: PhotoFacts(taken: "2025-12-07T10:00:00Z")),
            Sample(id: "b", day: "2025-12-07", facts: PhotoFacts(taken: "2025-12-07T10:00:05Z", favorite: true)),
            Sample(id: "c", day: "2025-12-07", facts: PhotoFacts(taken: "2025-12-07T10:05:00Z")),
            Sample(id: "d", day: "2026-12-07", facts: PhotoFacts(taken: "2026-12-07T10:00:00Z")),
        ]
        let mems = PhotoMemories.buildOnThisDay(items: items, today: "2026-12-07", dayOf: \.day, isVideo: { _ in false }, isFavorite: { $0.facts.favorite })
        #expect(mems.count == 1)
        #expect(mems[0].title == "1 year ago")
        #expect(mems[0].cover.id == "b")

        let slots = PhotoStacks.groupDay(items: Array(items.prefix(3)), enabled: true, idOf: \.id, factsOf: \.facts, isVideo: { _ in false }, visuallySimilar: { _, _ in true })
        #expect(slots.count == 2)
        #expect(slots[0].items.count == 2)
        #expect(slots[0].top.id == "b")
        #expect(slots[1].items.count == 1)
    }

    @Test func photoPlaceParsingAndEncryption() throws {
        let p = PhotoPlace(lat: 35.6895, lng: 139.6917)
        #expect(PhotoPlace.parse(p.jsonString) == p)
        #expect(PhotoPlace.parseISO6709("+35.6895+139.6917+040.000/") == p)
        #expect(PhotoPlace.parseISO6709("+00.0000+000.0000/") == nil)
        #expect(p.coordsLabel == "35.6895, 139.6917")
        #expect(p.googleMapsURL?.absoluteString.contains("35.6895,139.6917") == true)

        let key = SymmetricKey(size: .bits256)
        let sealed = try VaultCrypto.encryptPayload(key, p.jsonString, cardId: "p1", vaultId: "v1")
        #expect(VaultCrypto.isEncrypted(sealed))
        let opened = VaultCrypto.decryptPayload(key, sealed, cardId: "p1", vaultId: "v1")
        #expect(opened.flatMap(PhotoPlace.parse) == p)
        #expect(VaultCrypto.decryptPayload(key, sealed, cardId: "p2", vaultId: "v1") == nil)
    }

    @Test func photoVisionMatchingAndSemanticCosine() {
        let row = PhotoVisionRow(
            photo_id: "p1",
            vault_id: "v1",
            summary: "Whiteboard launch notes at Kyoto cafe",
            labels: ["whiteboard", "coffee", "notes"],
            ocr: "Q4 Launch 京都 2026"
        )
        #expect(PhotoVision.matches(row, query: "white launch"))
        #expect(PhotoVision.matches(row, query: "京都"))
        #expect(PhotoVision.matches(row, query: "cof"))
        #expect(!PhotoVision.matches(row, query: "sunset"))
        // The same, by word across every photo.
        let words = PhotoWords([row.photo_id: row, "other": PhotoVisionRow(photo_id: "other", vault_id: "v", summary: "Sunset launch", labels: [], ocr: "")])
        #expect(words.matching("white launch") == [row.photo_id])
        #expect(words.matching("京都") == [row.photo_id])
        #expect(words.matching("laun") == [row.photo_id, "other"])
        #expect(words.matching("  ") == [])
        #expect(PhotoVision.snippet(row).hasPrefix("In photo: Whiteboard"))

        let ocean: [Int8] = [100, 20, -10, 0]
        let seaside: [Int8] = [95, 25, -8, 2]
        let office: [Int8] = [-10, 5, 100, 50]
        let b64 = Data(ocean.map { UInt8(bitPattern: $0) }).base64EncodedString()
        #expect(PhotoVision.decodeEmbedding(b64) == ocean)
        let hits = PhotoVision.semanticMatches(query: seaside, vectors: ["p-ocean": ocean, "p-office": office])
        #expect(hits["p-ocean"] != nil)
        #expect(hits["p-office"] == nil)

        #expect(VaultPin.foundWithin("") == nil)
        #expect(VaultPin.foundWithin("1234") == "under a minute")
        #expect(VaultPin.foundWithin("correct-horse-battery-staple") == nil)
    }

    @Test func motionPhotoExtractionAndLivePhotoPairing() {
        // Fake MP4 (>= 1024 bytes starting with 20-byte ftyp box)
        var mp4 = Data(repeating: 0, count: 1200)
        mp4[3] = 20
        mp4[4] = 0x66; mp4[5] = 0x74; mp4[6] = 0x79; mp4[7] = 0x70 // "ftyp"

        // 1. Google MicroVideoOffset XMP inside JPEG APP1
        let xmp = "<x:xmpmeta GCamera:MicroVideoOffset=\"\(mp4.count)\"/>"
        let header = Data("http://ns.adobe.com/xap/1.0/\0".utf8) + Data(xmp.utf8)
        let segLen = header.count + 2
        var jpeg = Data([0xFF, 0xD8, 0xFF, 0xE1, UInt8((segLen >> 8) & 0xFF), UInt8(segLen & 0xFF)])
        jpeg.append(header)
        jpeg.append(Data(repeating: 0xAA, count: 80))
        jpeg.append(mp4)
        let extracted = MotionPhoto.extractMotionVideo(jpeg)
        #expect(extracted == mp4)

        // 2. Samsung MotionPhoto_Data marker
        let samsung = Data([0xFF, 0xD8]) + Data(repeating: 0x11, count: 80) + Data("MotionPhoto_Data".utf8) + mp4
        #expect(MotionPhoto.extractMotionVideo(samsung) == mp4)

        // 3. Ordinary JPEG without motion clip
        let plain = Data([0xFF, 0xD8]) + Data(repeating: 0x22, count: 2000)
        #expect(MotionPhoto.extractMotionVideo(plain) == nil)

        // 4. Apple Live Photo HEIC + MOV pairing
        struct Upload { let name: String; let img: Bool; let vid: Bool; let size: Int }
        let items = [
            Upload(name: "IMG_4127.HEIC", img: true, vid: false, size: 2_000_000),
            Upload(name: "IMG_4127.MOV", img: false, vid: true, size: 3_000_000),
            Upload(name: "clip.mp4", img: false, vid: true, size: 5_000_000),
        ]
        let paired = MotionPhoto.pairLivePhotos(items, nameOf: \.name, isImage: \.img, isVideo: \.vid, sizeOf: \.size)
        #expect(paired.count == 2)
        #expect(paired[0].item.name == "IMG_4127.HEIC")
        #expect(paired[0].motion?.name == "IMG_4127.MOV")
        #expect(paired[1].item.name == "clip.mp4")
        #expect(paired[1].motion == nil)
    }

    @Test func readsWhenAPhotoWasTaken() throws {
        let iso = ISO8601DateFormatter()
        for text in ["2024-02-29T23:59:58Z", "2026-12-08T16:22:04+08:00", "1999-03-01T00:00:00-05:30", "2000-01-01T00:00:00+00:00", "1969-12-31T20:00:00Z", "2100-03-01T12:00:00+14:00"] {
            let ms = try #require(iso.date(from: text)).timeIntervalSince1970 * 1000
            #expect(PhotoInfo.parseTakenMs(text) == Int64(ms), "\(text)")
        }
        let wall = try #require(Calendar.current.date(from: DateComponents(year: 2025, month: 7, day: 4, hour: 9, minute: 5)))
        #expect(PhotoInfo.parseTakenMs("2025-07-04T09:05") == Int64(wall.timeIntervalSince1970 * 1000))
        #expect(PhotoInfo.parseTakenMs("2025-07-04T09:05:00") == Int64(wall.timeIntervalSince1970 * 1000))
        for text in ["", "2025-07-04", "2025-13-04T09:05:00Z", "2025-07-04T25:05:00Z", "2025-07-04T09:05:00+8", "soon"] { #expect(PhotoInfo.parseTakenMs(text) == nil, "\(text)") }
    }
}
