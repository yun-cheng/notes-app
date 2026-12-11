package dev.notesapp.core

import kotlinx.serialization.json.JsonElement
import java.time.LocalTime
import java.util.Locale
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue

/** The web app's own test cases for the journal box, run against the Kotlin port. */
class EntryTest {
    private val today = "2026-11-12" // a Thursday
    private fun t(text: String, marks: List<JsonElement>? = null) = jobj("type" to j("text"), "text" to j(text), "marks" to marks?.let(::jarr))
    private fun para(vararg c: JsonElement) = if (c.isEmpty()) jobj("type" to j("paragraph")) else jobj("type" to j("paragraph"), "content" to jarr(c.toList()))
    private fun item(checked: Boolean, vararg c: JsonElement) = jobj("type" to j("taskItem"), "attrs" to jobj("checked" to j(checked)), "content" to jarr(c.toList()))
    private fun tasks(vararg items: JsonElement) = jobj("type" to j("taskList"), "content" to jarr(items.toList()))
    private fun doc(vararg c: JsonElement) = jobj("type" to j("doc"), "content" to jarr(c.toList()))
    private fun parse(s: String) = EntryParser.parseEntry(s, today)

    @Test fun plainTextIsANote() {
        val e = parse("Call the bank\nabout the card")!!
        assertEquals(Entry.Kind.note, e.kind)
        assertEquals(Doc.fromText("Call the bank\nabout the card"), e.content)
        assertNull(parse("  \n "))
        assertNull(parse("#work #home"))
        assertNull(parse("[] "))
    }

    @Test fun tags() {
        val e = parse("Idea for the #Work offsite\n#ideas #work")!!
        assertEquals(listOf("Work", "ideas"), e.tags)
        assertEquals(Doc.fromText("Idea for the offsite"), e.content)
        assertEquals(listOf("家裡"), parse("買菜 #家裡")!!.tags)
        assertEquals(emptyList(), parse("issue#12 and C#")!!.tags)
    }

    @Test fun todoMarkers() {
        for (text in listOf("[] Buy milk", "[ ] Buy milk", "[]Buy milk", "TODO Buy milk", "Buy milk #todo")) {
            val e = parse(text)!!
            assertEquals(Entry.Kind.todo, e.kind, text)
            assertEquals("Buy milk", e.title, text)
        }
        assertEquals(Entry.Kind.note, parse("todo list for the week")!!.kind)
        assertTrue(parse("[x] Bought milk")!!.done)
        assertEquals(Doc.fromText("passport\ncharger"), parse("[] Pack for the trip\npassport\ncharger")!!.content)
        assertEquals(Doc.empty, parse("[] Pack")!!.content)
    }

    @Test fun dueDatesAndDiary() {
        val rent = parse("[] Pay rent @tomorrow #home")!!
        assertEquals("Pay rent", rent.title)
        assertEquals("2026-11-13", rent.due)
        assertEquals(listOf("home"), rent.tags)
        assertEquals("Email @someone", parse("[] Email @someone")!!.title)
        assertEquals(Doc.fromText("Lunch @friday was fun"), parse("Lunch @friday was fun")!!.content)
        val walk = parse("Long walk by the river. #diary")!!
        assertTrue(walk.diary)
        assertEquals(Doc.fromText("Long walk by the river."), walk.content)
    }

    @Test fun severalEntries() {
        fun titles(text: String, all: Boolean = false) = EntryParser.parseEntries(text, today, all).map { e ->
            "${e.kind}:${e.title.ifEmpty { e.content["content"][0]["content"][0]["text"].str ?: "" }}"
        }
        assertEquals(listOf("todo:milk", "todo:eggs", "todo:call mom"), titles("[] milk\n[] eggs @tomorrow\nTODO call mom"))
        assertEquals(listOf("note:Shopping for the party", "todo:cake", "todo:candles"), titles("Shopping for the party\n[] cake\n[] candles"))
        assertEquals(listOf(listOf("dairy", "groceries", "home"), listOf("groceries", "home")), EntryParser.parseEntries("[] milk #dairy\n[] bread\n\n#groceries #home", today).map { it.tags })
        assertEquals(listOf("todo:milk", "todo:eggs", "todo:bread"), titles("milk\n\neggs\n[] bread", true))
    }

    @Test fun fromTheBox() {
        val entries = EntryParser.entries(doc(para(t("Party prep")), para(t("at Sam’s")), tasks(item(false, para(t("cake @fri"))), item(true, para(t("balloons")))), para(t("#home"))), today)
        assertEquals(3, entries.size)
        assertEquals(doc(para(t("Party prep")), para(t("at Sam’s"))), entries[0].content)
        assertEquals(listOf("home"), entries[0].tags)
        assertEquals("cake", entries[1].title)
        assertEquals("2026-11-13", entries[1].due)
        assertTrue(entries[2].done)
        val code = jobj("type" to j("codeBlock"), "content" to jarr(listOf(t("#include <stdio.h>\n@media print {}"))))
        val inline = listOf(jobj("type" to j("code")))
        val coded = EntryParser.entries(doc(para(t("Snippet #c")), code, tasks(item(false, para(t("run "), t("@daily", inline), t(" #ops @fri"))))), today)
        assertEquals(doc(para(t("Snippet")), code), coded[0].content)
        assertEquals("run @daily", coded[1].title)
        assertEquals("2026-11-13", coded[1].due)
        val nested = item(false, para(t("Trip")), para(t("passport")), tasks(item(false, para(t("book hotel")))))
        assertEquals(listOf("Trip", "book hotel"), EntryParser.entries(doc(tasks(nested)), today).map { it.title })
        // Single-strip only removes the leading marker; inline-code marker is never parsed as a todo.
        val doublePrefix = EntryParser.entries(doc(para(t("[] "), t("[] inner"))), today)
        assertEquals(1, doublePrefix.size)
        assertEquals(Entry.Kind.todo, doublePrefix[0].kind)
        assertEquals("[] inner", doublePrefix[0].title)
        val codedTodo = EntryParser.entries(doc(para(t("[] buy milk", inline))), today)
        assertEquals(1, codedTodo.size)
        assertEquals(Entry.Kind.note, codedTodo[0].kind)
    }

    @Test fun dueWords() {
        assertEquals("2026-11-13", EntryParser.parseDue("fri", today))
        assertEquals("2026-11-16", EntryParser.parseDue("monday", today))
        assertEquals("2026-11-19", EntryParser.parseDue("thu", today))
        assertNull(EntryParser.parseDue("2026-02-30", today))
        assertNull(EntryParser.parseDue("fr", today))
        val rent = parse("[] Pay rent @monthly @2026-12-01 @9am")!!
        assertEquals("2026-12-01", rent.due)
        assertEquals("09:00", rent.dueTime)
        assertEquals(Repeat(Repeat.Unit.month, 1), rent.repeat)
        assertEquals("15:30", parse("[] Call the dentist @3:30pm")!!.dueTime)
        assertEquals("Ask @bob about 3pm", parse("[] Ask @bob about 3pm")!!.title)
    }
}

class TypedMarkersTest {
    @Test fun typedListsQuotesAndHeadings() {
        val types = Doc.fromText("# Plan\n- milk\n- eggs\n2. first\n3. second\n> said so\nplain")["content"].arr!!.map { it["type"].str }
        assertEquals(listOf("heading", "bulletList", "orderedList", "blockquote", "paragraph"), types)
        assertEquals(2, Doc.fromText("- milk\n- eggs")["content"].arr!!.first()["content"].arr!!.size)
        assertEquals(2L, Doc.fromText("2. first")["content"].arr!!.first()["attrs"]["start"].long)
        assertEquals("paragraph", Doc.fromText("-not a list")["content"].arr!!.first()["type"].str)
    }
}

class RepeatTest {
    private val today = "2026-11-12"
    private val weekly = Repeat(Repeat.Unit.week, 1)
    private val monthly = Repeat(Repeat.Unit.month, 1)
    private val weekdays = Repeat(Repeat.Unit.weekday, 1)

    @Test fun nextDue() {
        assertEquals("2026-11-13", Repeat(Repeat.Unit.day, 1).nextDue(today, today))
        assertEquals("2026-11-26", Repeat(Repeat.Unit.week, 2).nextDue(today, today))
        assertEquals("2026-11-16", weekly.nextDue("2026-11-09", today))
        assertEquals("2026-11-30", monthly.nextDue("2026-08-30", today))
        assertEquals("2026-02-28", monthly.nextDue("2026-01-31", "2026-01-31"))
        assertEquals("2026-03-31", monthly.nextDue("2026-01-31", "2026-03-05"))
        assertEquals("2029-02-28", Repeat(Repeat.Unit.year, 1).nextDue("2028-02-29", "2028-02-29"))
        assertEquals("2026-11-16", weekdays.nextDue("2026-11-13", "2026-11-13"))
        assertEquals("2026-11-16", weekdays.firstDue("2026-11-14"))
        assertEquals("2026-11-19", weekly.nextDue(null, today))
        // Invalid dates or non-positive intervals never infinite-loop.
        assertEquals("2026-11-13", Repeat(Repeat.Unit.day, 1).nextDue("bad-date", today))
        assertEquals(today, Repeat(Repeat.Unit.day, 1).nextDue(today, "bad-today"))
        assertEquals(today, Repeat(Repeat.Unit.day, 0).nextDue(today, today))
        assertEquals(today, Repeat(Repeat.Unit.day, -2).nextDue(today, today))
    }

    @Test fun timeKeyBoundsAndLocale() {
        for (bad in listOf("-1:00", "24:00", "12:60", "1440", "bad")) {
            assertEquals(bad, TimeKey.format(bad, Locale.US))
        }
        assertEquals("9:05 AM", TimeKey.format("09:05", Locale.US).replace('\u202F', ' '))
        val prev = Locale.getDefault()
        try {
            Locale.setDefault(Locale.forLanguageTag("ar-EG"))
            assertEquals("09:30", TimeKey.parse("9:30am"))
            assertEquals("09:05", TimeKey.of(LocalTime.of(9, 5)))
        } finally {
            Locale.setDefault(prev)
        }
    }

    @Test fun words() {
        assertEquals(weekly, parseRepeat("Weekly"))
        assertEquals(Repeat(Repeat.Unit.month, 3), parseRepeat("every-3-months"))
        for (w in listOf("every-0-days", "every-2-weekdays", "fortnightly", "every", "every-2")) assertNull(parseRepeat(w), w)
        for (r in repeatChoices + Repeat(Repeat.Unit.day, 3)) assertEquals(r, parseRepeat(r.word))
        assertEquals(listOf("Daily", "Every weekday", "Weekly", "Every 2 weeks", "Monthly", "Yearly"), repeatChoices.map { it.label })
    }
}

class StackOrderTest {
    @Test fun moveInStackKeepsHiddenInPlace() {
        assertEquals(listOf("b", "hidden", "c", "a"), moveInStack(listOf("a", "hidden", "b", "c"), listOf("a", "b", "c"), "a", 2))
        assertEquals(listOf("c", "hidden", "a", "b"), moveInStack(listOf("a", "hidden", "b", "c"), listOf("a", "b", "c"), "c", 0))
        // Duplicate IDs in list or shown do not throw and remain deterministic.
        val deduped = moveInStack(listOf("a", "b", "a", "c"), listOf("a", "a", "b", "c"), "c", 0)
        assertEquals("c", deduped.first())
        assertTrue(deduped.containsAll(listOf("a", "b", "c")))
    }

    @Test fun pastedPicturesAndImageUrls() {
        assertEquals("https://img.example/cat.PNG?w=600", Doc.standaloneImageUrl(" https://img.example/cat.PNG?w=600 "))
        assertNull(Doc.standaloneImageUrl("https://github.com/yun-cheng/notes-app"))
        assertNull(Doc.standaloneImageUrl("https://img.example/icon.svg"))
        assertNull(Doc.standaloneImageUrl("look https://img.example/cat.jpg"))
        assertEquals("https://img.example/cat.jpg" to "Look at this ", Doc.extractInsertedImageUrl("Look at this ", "Look at this https://img.example/cat.jpg"))
        assertNull(Doc.extractInsertedImageUrl("https://img.example/cat.jp", "https://img.example/cat.jpg"))
        val alone = Doc.picturesInHtml("""<img src="https://img.example/a.png?a=1&amp;b=2">""")
        assertEquals(Doc.PastedPictures(listOf("https://img.example/a.png?a=1&b=2"), alone = true), alone)
        val mixed = Doc.picturesInHtml("""<p>Hello <img src='https://img.example/a.png'></p>""")
        assertEquals(Doc.PastedPictures(listOf("https://img.example/a.png"), alone = false), mixed)
        // Out-of-range numeric HTML entities do not throw and keep the raw entity.
        val badEntity = Doc.picturesInHtml("""<img src="https://img.example/a.png?x=&#x110000;&y=&#9999999;">""")
        assertEquals(listOf("https://img.example/a.png?x=&#x110000;&y=&#9999999;"), badEntity.sources)
        assertEquals(true, Doc.decodeDataImage("data:image/png;base64,iVBORw==") != null)
        assertNull(Doc.decodeDataImage("data:image/svg+xml;base64,PHN2Zz4="))
    }

    @Test fun cardSearchExactPrefixTypoAndCjk() {
        fun card(id: String, title: String, body: String = "", tags: List<String> = emptyList()) = Card(
            id, "v1", 1000L, false, 1L,
            jobj("type" to j("note"), "title" to j(title), "content" to Doc.fromText(body), "tags" to jstrings(tags)),
        )
        val tag = Card("t1", "v1", 1000L, false, 1L, jobj("type" to j("tag"), "title" to j("Groceries")))
        val c1 = card("one", "Packing list", "passport and charger")
        val c2 = card("two", "", "買菜 and errands", listOf("t1"))
        val c3 = card("three", "Holiday photos", "packing souvenirs")
        val search = CardSearch(CardIndex(listOf(tag, c1, c2, c3)))
        // Title match ranks ahead of body match
        assertEquals(listOf("one", "three"), search.search("packing").map { it.card.id })
        // Prefix match
        assertEquals(listOf("one"), search.search("passp").map { it.card.id })
        // Typo match (edit distance 1 on 7+ char word)
        assertEquals(listOf("three"), search.search("souvenrs").map { it.card.id })
        // CJK single-character terms + tag match
        assertEquals(listOf("two"), search.search("買").map { it.card.id })
        assertEquals(listOf("t1", "two"), search.search("grocer").map { it.card.id })
        // Multi-word AND
        assertEquals(listOf("one"), search.search("packing charger").map { it.card.id })
        // Relative ranking in the same field: exact > tight prefix > loose prefix > fuzzy.
        val rankSearch = CardSearch(CardIndex(listOf(
            card("fuzzy", "", "packinq"),
            card("loose", "", "packinglist"),
            card("tight", "", "packings"),
            card("exact", "", "packing"),
        )))
        assertEquals(listOf("exact", "tight", "loose", "fuzzy"), rankSearch.search("packing").map { it.card.id })
    }

    @Test fun photoEditAndMemories() {
        val edit = PhotoEdit(rotate = 90, flipH = true, crop = PhotoCrop.forAspect(1.5, 1.0), brightness = 15, warmth = -20)
        assertEquals(edit.normalized(), PhotoEdit.parse(edit.json))
        assertNull(PhotoEdit.rotateBy(270, 90))
        assertEquals(270, PhotoEdit.rotateBy(null, -90))

        data class Sample(val id: String, val day: String, val facts: PhotoFacts)
        val items = listOf(
            Sample("a", "2025-12-07", PhotoFacts(taken = "2025-12-07T10:00:00Z")),
            Sample("b", "2025-12-07", PhotoFacts(taken = "2025-12-07T10:00:05Z", favorite = true)),
            Sample("c", "2025-12-07", PhotoFacts(taken = "2025-12-07T10:05:00Z")),
            Sample("d", "2026-12-07", PhotoFacts(taken = "2026-12-07T10:00:00Z")),
        )
        val mems = PhotoMemories.buildOnThisDay(items, "2026-12-07", { it.day }, { false }, { it.facts.favorite })
        assertEquals(1, mems.size)
        assertEquals("1 year ago", mems[0].title)
        assertEquals("b", mems[0].cover.id)
    }

    @Test fun photoPlaceParsingAndEncryption() {
        val p = PhotoPlace(35.6895, 139.6917)
        assertEquals(p, PhotoPlace.parse(p.jsonString))
        assertEquals(p, PhotoPlace.parseISO6709("+35.6895+139.6917+040.000/"))
        assertNull(PhotoPlace.parseISO6709("+00.0000+000.0000/"))
        assertEquals("35.6895, 139.6917", p.coordsLabel)
        assertTrue(p.googleMapsUrl.contains("35.6895,139.6917"))

        val key = VaultCrypto.random(32)
        val sealed = VaultCrypto.encryptPayload(key, p.jsonString, "p1", "v1")
        assertTrue(VaultCrypto.isEncrypted(sealed))
        val opened = VaultCrypto.decryptPayload(key, sealed, "p1", "v1")
        assertEquals(p, opened?.let(PhotoPlace::parse))
        assertNull(VaultCrypto.decryptPayload(key, sealed, "p2", "v1"))
    }

    @Test fun photoVisionMatchingAndSemanticCosine() {
        val row = PhotoVisionRow(
            photo_id = "p1",
            vault_id = "v1",
            summary = "Whiteboard launch notes at Kyoto cafe",
            labels = listOf("whiteboard", "coffee", "notes"),
            ocr = "Q4 Launch 京都 2026",
        )
        assertTrue(PhotoVision.matches(row, "white launch"))
        assertTrue(PhotoVision.matches(row, "京都"))
        assertTrue(PhotoVision.matches(row, "cof"))
        assertTrue(!PhotoVision.matches(row, "sunset"))
        // The same, by word across every photo.
        val words = PhotoWords(mapOf("p1" to row, "p2" to PhotoVisionRow(photo_id = "p2", vault_id = "v1", summary = "Sunset launch", labels = emptyList(), ocr = "")))
        assertEquals(setOf("p1"), words.matching("white launch"))
        assertEquals(setOf("p1"), words.matching("京都"))
        assertEquals(setOf("p1", "p2"), words.matching("laun"))
        assertEquals(emptySet<String>(), words.matching("  "))
        assertTrue(PhotoVision.snippet(row).startsWith("In photo: Whiteboard"))

        val ocean = byteArrayOf(100, 20, -10, 0)
        val seaside = byteArrayOf(95, 25, -8, 2)
        val office = byteArrayOf(-10, 5, 100, 50)
        val b64 = java.util.Base64.getEncoder().encodeToString(ocean)
        assertTrue(ocean.contentEquals(PhotoVision.decodeEmbedding(b64)))
        val hits = PhotoVision.semanticMatches(seaside, mapOf("p-ocean" to ocean, "p-office" to office))
        assertTrue("p-ocean" in hits)
        assertTrue("p-office" !in hits)

        assertNull(VaultPin.foundWithin(""))
        assertEquals("under a minute", VaultPin.foundWithin("1234"))
        assertNull(VaultPin.foundWithin("correct-horse-battery-staple"))
    }

    @Test fun motionPhotoExtractionAndLivePhotoPairing() {
        val mp4 = ByteArray(1200)
        mp4[3] = 20
        mp4[4] = 0x66; mp4[5] = 0x74; mp4[6] = 0x79; mp4[7] = 0x70 // "ftyp"

        // 1. Google MicroVideoOffset XMP inside JPEG APP1
        val xmp = "<x:xmpmeta GCamera:MicroVideoOffset=\"${mp4.size}\"/>"
        val header = ("http://ns.adobe.com/xap/1.0/\u0000" + xmp).toByteArray(Charsets.UTF_8)
        val segLen = header.size + 2
        val jpeg = byteArrayOf(0xFF.toByte(), 0xD8.toByte(), 0xFF.toByte(), 0xE1.toByte(), ((segLen shr 8) and 0xFF).toByte(), (segLen and 0xFF).toByte()) +
            header + ByteArray(80) { 0xAA.toByte() } + mp4
        assertTrue(mp4.contentEquals(MotionPhoto.extractMotionVideo(jpeg)))

        // 2. Samsung MotionPhoto_Data marker
        val samsung = byteArrayOf(0xFF.toByte(), 0xD8.toByte()) + ByteArray(80) { 0x11 } + "MotionPhoto_Data".toByteArray() + mp4
        assertTrue(mp4.contentEquals(MotionPhoto.extractMotionVideo(samsung)))

        // 3. Ordinary JPEG without motion clip
        val plain = byteArrayOf(0xFF.toByte(), 0xD8.toByte()) + ByteArray(2000) { 0x22 }
        assertNull(MotionPhoto.extractMotionVideo(plain))

        // 4. Apple Live Photo HEIC + MOV pairing
        data class Upload(val name: String, val img: Boolean, val vid: Boolean, val size: Int)
        val items = listOf(
            Upload("IMG_4127.HEIC", img = true, vid = false, size = 2_000_000),
            Upload("IMG_4127.MOV", img = false, vid = true, size = 3_000_000),
            Upload("clip.mp4", img = false, vid = true, size = 5_000_000),
        )
        val paired = MotionPhoto.pairLivePhotos(items, { it.name }, { it.img }, { it.vid }, { it.size })
        assertEquals(2, paired.size)
        assertEquals("IMG_4127.HEIC", paired[0].first.name)
        assertEquals("IMG_4127.MOV", paired[0].second?.name)
        assertEquals("clip.mp4", paired[1].first.name)
        assertNull(paired[1].second)
    }
}
