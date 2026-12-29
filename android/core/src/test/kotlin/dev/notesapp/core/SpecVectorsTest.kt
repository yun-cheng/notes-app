package dev.notesapp.core

import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.builtins.MapSerializer
import kotlinx.serialization.builtins.serializer
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.long
import kotlinx.serialization.json.longOrNull
import java.io.File
import java.time.DayOfWeek
import java.time.Instant
import java.time.ZoneId
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * Runs the shared cross-platform golden vectors in `spec/vectors/` against Android `:core`
 * so Kotlin, Swift, and Web domain rules cannot silently drift apart.
 */
class SpecVectorsTest {
    companion object {
        // Walk up from Gradle's working directory (`<repo>/android/core` or `<repo>/android`) to find `<repo>/spec/vectors/`.
        private fun vectorFile(name: String): File {
            val start = File(System.getProperty("user.dir")).canonicalFile
            return generateSequence(start) { it.parentFile }
                .firstNotNullOfOrNull { File(it, "spec/vectors/$name").takeIf(File::isFile) }
                ?: error("Could not find spec/vectors/$name above $start")
        }

        fun vectorText(name: String): String = vectorFile(name).readText()
    }

    private fun loadVector(name: String): JsonElement =
        runCatching { json.parseToJsonElement(vectorText(name)) }
            .getOrElse { e -> throw IllegalStateException("Invalid JSON in spec/vectors/$name: ${e.message}", e) }

    private fun requireArray(root: JsonElement, key: String): List<JsonElement> {
        val items = assertNotNull(root[key].arr, "Missing array '$key'")
        assertTrue(items.isNotEmpty(), "Empty vector array '$key'")
        return items
    }

    private fun requireStr(obj: JsonElement, key: String, context: String): String {
        val elem = assertNotNull(obj[key], "Missing '$key' in $context")
        return assertNotNull(elem.str, "Expected string for '$key' in $context, got $elem")
    }

    private fun optionalStr(obj: JsonElement, key: String, context: String): String? {
        val elem = assertNotNull(obj[key], "Missing '$key' in $context")
        if (elem is JsonNull) return null
        return assertNotNull(elem.str, "Expected string or null for '$key' in $context, got $elem")
    }

    private fun requireBool(obj: JsonElement, key: String, context: String): Boolean {
        val elem = assertNotNull(obj[key], "Missing '$key' in $context")
        return assertNotNull(elem.bool, "Expected boolean for '$key' in $context, got $elem")
    }

    private fun requireInt(obj: JsonElement, key: String, context: String): Int {
        val elem = assertNotNull(obj[key], "Missing '$key' in $context")
        val value = assertNotNull(elem.long, "Expected integer for '$key' in $context, got $elem")
        return Math.toIntExact(value)
    }

    private fun requireLong(obj: JsonElement, key: String, context: String): Long {
        val elem = assertNotNull(obj[key], "Missing '$key' in $context")
        return assertNotNull(elem.long, "Expected long for '$key' in $context, got $elem")
    }

    private fun optionalInt(obj: JsonElement, key: String, context: String): Int? {
        val elem = obj[key] ?: return null
        if (elem is JsonNull) return null
        val value = assertNotNull(elem.long, "Expected integer or null for '$key' in $context, got $elem")
        return Math.toIntExact(value)
    }

    private fun optionalLong(obj: JsonElement, key: String, context: String): Long? {
        val elem = obj[key] ?: return null
        if (elem is JsonNull) return null
        return assertNotNull(elem.long, "Expected long or null for '$key' in $context, got $elem")
    }

    private fun optionalBool(obj: JsonElement, key: String, context: String): Boolean? {
        val elem = obj[key] ?: return null
        if (elem is JsonNull) return null
        return assertNotNull(elem.bool, "Expected boolean or null for '$key' in $context, got $elem")
    }

    private fun parseLockedDisplaySpec(elem: JsonElement?, context: String): LockedDisplay? {
        if (elem == null || elem is JsonNull) return null
        return LockedDisplay(
            style = requireStr(elem, "style", context),
            name = optionalStr(elem, "name", context),
            icon = optionalStr(elem, "icon", context),
            preview = optionalStr(elem, "preview", context),
        )
    }

    private fun parseQuietSpec(elem: JsonElement, context: String): QuietSchedule {
        val daysElem = elem["days"]
        val days = if (daysElem == null || daysElem is JsonNull) null
        else assertNotNull(daysElem.arr, "Expected array for 'days' in $context").map {
            Math.toIntExact(assertNotNull(it.long, "Non-int day in $context: $it"))
        }
        return QuietSchedule(
            start = requireStr(elem, "start", context),
            end = requireStr(elem, "end", context),
            days = days,
        )
    }

    private fun requireRepeat(elem: JsonElement?, context: String): Repeat {
        val node = assertNotNull(elem, "Missing repeat in $context")
        val unitName = requireStr(node, "unit", context)
        val unit = assertNotNull(Repeat.Unit.entries.firstOrNull { it.name == unitName }, "Unknown repeat unit '$unitName' in $context")
        val every = requireInt(node, "every", context)
        assertTrue(every >= 1, "Repeat.every must be >= 1 in $context, got $every")
        return Repeat(unit, every)
    }

    private fun optionalRepeat(obj: JsonElement, key: String, context: String): Repeat? {
        val elem = assertNotNull(obj[key], "Missing '$key' in $context")
        return if (elem is JsonNull) null else requireRepeat(elem, context)
    }

    private fun jsWeekdayToDayOfWeek(jsDay: Int): DayOfWeek = when (jsDay) {
        0 -> DayOfWeek.SUNDAY
        1 -> DayOfWeek.MONDAY
        2 -> DayOfWeek.TUESDAY
        3 -> DayOfWeek.WEDNESDAY
        4 -> DayOfWeek.THURSDAY
        5 -> DayOfWeek.FRIDAY
        6 -> DayOfWeek.SATURDAY
        else -> error("Invalid JS weekStart value: $jsDay")
    }

    @Test
    fun matchesDatesVectors() {
        val v = loadVector("dates.json")
        for (c in requireArray(v, "isDateKey")) {
            val input = requireStr(c, "input", "isDateKey")
            assertEquals(requireBool(c, "expected", "isDateKey($input)"), DateKey.isKey(input), "isDateKey($input)")
        }
        for (c in requireArray(v, "addDays")) {
            val from = requireStr(c, "from", "addDays")
            val days = requireInt(c, "days", "addDays($from)")
            assertEquals(requireStr(c, "expected", "addDays($from, $days)"), DateKey.adding(days, from), "addDays($from, $days)")
        }
        for (c in requireArray(v, "daysBetween")) {
            val from = requireStr(c, "from", "daysBetween")
            val to = requireStr(c, "to", "daysBetween($from)")
            assertEquals(requireInt(c, "expected", "daysBetween($from, $to)"), DateKey.daysBetween(from, to), "daysBetween($from, $to)")
        }
        for (c in requireArray(v, "addMonths")) {
            val month = requireStr(c, "month", "addMonths")
            val delta = requireInt(c, "delta", "addMonths($month)")
            assertEquals(requireStr(c, "expected", "addMonths($month, $delta)"), DateKey.addMonths(month, delta), "addMonths($month, $delta)")
        }
        for (c in requireArray(v, "monthGrid")) {
            val month = requireStr(c, "month", "monthGrid")
            val weekStart = requireInt(c, "weekStart", "monthGrid($month)")
            val ctx = "monthGrid($month, $weekStart)"
            val grid = DateKey.monthGrid(month, jsWeekdayToDayOfWeek(weekStart))
            assertEquals(requireInt(c, "length", ctx), grid.size, "$ctx: length")
            assertEquals(requireStr(c, "first", ctx), grid.first(), "$ctx: first")
            assertEquals(requireStr(c, "last", ctx), grid.last(), "$ctx: last")
        }
        for (c in requireArray(v, "parseTime")) {
            val input = requireStr(c, "input", "parseTime")
            assertEquals(optionalStr(c, "expected", "parseTime($input)"), TimeKey.parse(input), "parseTime($input)")
        }
        for (c in requireArray(v, "parseRepeat")) {
            val input = requireStr(c, "input", "parseRepeat")
            assertEquals(optionalRepeat(c, "expected", "parseRepeat($input)"), parseRepeat(input), "parseRepeat($input)")
        }
        for (c in requireArray(v, "nextDue")) {
            val due = optionalStr(c, "due", "nextDue")
            val today = requireStr(c, "today", "nextDue($due)")
            val ctx = "nextDue($due, $today)"
            val rep = requireRepeat(c["repeat"], ctx)
            assertEquals(requireStr(c, "expected", ctx), rep.nextDue(due, today), ctx)
        }
    }

    @Test
    fun matchesEntryParserVectors() {
        val v = loadVector("entry-parser.json")
        val today = requireStr(v, "today", "entry-parser.json")
        for (c in requireArray(v, "parseDue")) {
            val word = requireStr(c, "word", "parseDue")
            assertEquals(optionalStr(c, "expected", "parseDue($word)"), EntryParser.parseDue(word, today), "parseDue($word)")
        }
        for (c in requireArray(v, "parseEntry")) {
            val name = requireStr(c, "name", "parseEntry")
            val input = requireStr(c, "input", name)
            val parsed = EntryParser.parseEntry(input, today)
            val expected = assertNotNull(c["expected"], "Missing 'expected' in $name")
            if (expected is JsonNull) {
                assertNull(parsed, name)
                continue
            }
            val entry = assertNotNull(parsed, name)
            assertEquals(requireStr(expected, "kind", name), entry.kind.name, "$name: kind")
            assertEquals(requireBool(expected, "diary", name), entry.diary, "$name: diary")
            assertEquals(requireStr(expected, "title", name), entry.title, "$name: title")
            assertEquals(requireBool(expected, "done", name), entry.done, "$name: done")
            assertEquals(optionalStr(expected, "due", name), entry.due, "$name: due")
            assertEquals(optionalStr(expected, "dueTime", name), entry.dueTime, "$name: dueTime")
            assertEquals(optionalRepeat(expected, "repeat", name), entry.repeat, "$name: repeat")
            val expectedTags = assertNotNull(expected["tags"].arr, "Missing 'tags' in $name")
                .map { assertNotNull(it.str, "Non-string tag in $name: $it") }
            assertEquals(expectedTags, entry.tags, "$name: tags")
            assertEquals(requireStr(expected, "plainText", name), Doc.plainText(entry.content), "$name: plainText")
        }
    }

    @Test
    fun matchesMarkdownVectors() {
        val v = loadVector("markdown.json")
        val titles = assertNotNull(v["titles"].obj, "Missing 'titles' in markdown.json")
            .mapValues { (k, valEl) -> assertNotNull(valEl.str, "Non-string title for '$k'") }
        val resolver = Doc.TitleOf { id, fallback -> titles[id] ?: fallback }
        for (c in requireArray(v, "cases")) {
            val name = requireStr(c, "name", "markdown case")
            val doc = assertNotNull(c["doc"].obj, "Expected object 'doc' in $name")
            assertEquals(requireStr(c, "markdown", name), Markdown.from(doc, resolver), "$name (markdown)")
            assertEquals(requireStr(c, "plain", name), Markdown.plain(doc, resolver), "$name (plain)")
        }
    }

    @Test
    fun matchesLockedDisplayVectors() {
        val v = loadVector("locked-display.json")
        for (c in requireArray(v, "normalize")) {
            val name = requireStr(c, "name", "locked-display normalize")
            val input = assertNotNull(parseLockedDisplaySpec(c["input"], name), "Missing input in $name")
            val normalized = input.normalized()
            val expected = parseLockedDisplaySpec(c["expected"], name)
            if (expected == null) {
                assertNull(normalized, name)
            } else {
                val actual = assertNotNull(normalized, name)
                assertEquals(expected.style, actual.style, "$name: style")
                assertEquals(expected.name, actual.name, "$name: name")
                assertEquals(expected.icon, actual.icon, "$name: icon")
                assertEquals(expected.preview, actual.preview, "$name: preview")
            }
        }
        for (c in requireArray(v, "resolve")) {
            val name = requireStr(c, "name", "locked-display resolve")
            val vaultObj = assertNotNull(c["vault"], "Missing vault in $name")
            val chatIcon = optionalStr(vaultObj, "chatIcon", name)
            val vault = Vault(
                id = "v-test",
                name = requireStr(vaultObj, "name", name),
                owner_id = "u1",
                lock = "pin",
                hidden = requireBool(vaultObj, "hidden", name),
                locked_display = parseLockedDisplaySpec(vaultObj["lockedDisplay"], name),
                chat = chatIcon?.let { VaultChatSettings(icon = it) },
            )
            val resolved = vault.resolveLockedDisplay(requireBool(c, "isLocked", name))
            val expected = assertNotNull(c["expected"], "Missing expected in $name")
            assertEquals(requireStr(expected, "style", name), resolved.style, "$name: style")
            assertEquals(requireStr(expected, "name", name), resolved.name, "$name: name")
            assertEquals(optionalStr(expected, "icon", name), resolved.icon, "$name: icon")
            assertEquals(requireStr(expected, "preview", name), resolved.preview, "$name: preview")
            assertEquals(requireBool(expected, "showLockIcon", name), resolved.showLockIcon, "$name: showLockIcon")
        }
    }

    @Test
    fun matchesUnreadCountsVectors() {
        val v = loadVector("unread-counts.json")
        for (c in requireArray(v, "mergeRemote")) {
            val name = requireStr(c, "name", "unread-counts mergeRemote")
            val localElem = c["local"]
            val local = if (localElem == null || localElem is JsonNull) null
            else SeenEntry(at = requireLong(localElem, "at", name), unread = requireBool(localElem, "unread", name), feedAt = optionalLong(localElem, "feedAt", name) ?: 0L)
            val remoteElem = assertNotNull(c["remote"], "Missing remote in $name")
            val remote = SeenEntry(at = requireLong(remoteElem, "at", name), unread = requireBool(remoteElem, "unread", name), feedAt = optionalLong(remoteElem, "feedAt", name) ?: 0L)
            val merged = VaultSeen.mergeRemote(local, remote)
            assertEquals(requireBool(c, "expectedChanged", name), merged != null, "$name: changed")
            val expectedElem = c["expected"]
            if (expectedElem == null || expectedElem is JsonNull) {
                assertNull(merged, name)
            } else {
                val actual = assertNotNull(merged, name)
                assertEquals(requireLong(expectedElem, "at", name), actual.at, "$name: at")
                assertEquals(optionalLong(expectedElem, "feedAt", name) ?: 0L, actual.feedAt, "$name: feedAt")
                assertEquals(requireBool(expectedElem, "unread", name), actual.unread, "$name: unread")
            }
        }
        for (c in requireArray(v, "unreadCounts")) {
            val name = requireStr(c, "name", "unread-counts unreadCounts")
            val accountId = requireStr(c, "accountId", name)
            val lockedSet = assertNotNull(c["locked"].arr, "Missing locked in $name")
                .map { assertNotNull(it.str, "Non-string locked vault in $name") }
                .toSet()
            val vaults = requireArray(c, "vaults").map { vs ->
                val vid = requireStr(vs, "id", name)
                val tgChat = vs["telegramChat"]?.takeUnless { it is JsonNull }?.str
                val tgSaved = optionalBool(vs, "telegramSaved", name)
                val calm = optionalBool(vs, "calmMode", name)
                val muted = vs["mutedKeywords"].arr?.map { assertNotNull(it.str, "Non-string muted keyword in $name") }
                val chat = if (tgChat != null || calm == true || muted != null) {
                    VaultChatSettings(
                        telegram = tgChat?.let { TelegramSpaceLink(chat = it, saved = if (tgSaved == true) true else null) },
                        feed = if (calm == true || muted != null) SpaceFeedSettings(calmMode = calm, mutedKeywords = muted) else null,
                    )
                } else null
                Vault(
                    id = vid,
                    name = vid,
                    owner_id = accountId,
                    lock = vs["lock"]?.takeUnless { it is JsonNull }?.str ?: "none",
                    hidden = optionalBool(vs, "hidden", name) ?: false,
                    members = optionalInt(vs, "members", name) ?: 1,
                    withheld = optionalBool(vs, "withheld", name),
                    notify = vs["notifyMode"]?.takeUnless { it is JsonNull }?.str?.let { VaultNotify(mode = it) },
                    chat = chat,
                    archived_at = optionalLong(vs, "archivedAt", name),
                    my_alias_id = vs["myAliasId"]?.takeUnless { it is JsonNull }?.str,
                )
            }
            val cards = requireArray(c, "cards").map { cs ->
                val cid = requireStr(cs, "id", name)
                val isSealed = optionalBool(cs, "sealed", name) == true
                val createdAt = requireLong(cs, "createdAt", name)
                val updatedAt = optionalLong(cs, "updatedAt", name) ?: createdAt
                val fields = mutableMapOf<String, JsonElement>(
                    "type" to j(cs["type"]?.takeUnless { it is JsonNull }?.str ?: "note"),
                    "title" to j(if (isSealed) "" else cid),
                    "content" to if (isSealed) Doc.empty else Doc.fromText(cid),
                    "tags" to jstrings(emptyList()),
                    "createdAt" to j(createdAt),
                )
                if (optionalBool(cs, "archived", name) == true) fields["archived"] = j(true)
                if (optionalBool(cs, "template", name) == true) fields["template"] = j(true)
                cs["authorId"]?.takeUnless { it is JsonNull }?.str?.let { aid ->
                    fields["author"] = CardAuthor(id = aid, name = aid).json
                }
                if (optionalBool(cs, "isFeed", name) == true) {
                    val feed = mutableMapOf<String, JsonElement>("platform" to j("rss"), "externalId" to j(cid))
                    optionalLong(cs, "importedAt", name)?.let { feed["importedAt"] = j(it) }
                    fields["feed"] = JsonObject(feed)
                }
                Card(
                    id = cid,
                    vaultId = requireStr(cs, "vaultId", name),
                    updatedAt = updatedAt,
                    deleted = optionalBool(cs, "deleted", name) ?: false,
                    seq = 1L,
                    payload = JsonObject(fields),
                    sealed = isSealed,
                )
            }
            val sharedInto: SharedInto = assertNotNull(c["sharedInto"].obj, "Missing sharedInto in $name")
                .mapValues { (k, el) ->
                    assertNotNull(el.arr, "Expected array in sharedInto[$k] ($name)").map {
                        assertNotNull(it.str, "Non-string vault id in sharedInto[$k] ($name)")
                    }
                }
            val seen = assertNotNull(c["seen"].obj, "Missing seen in $name")
                .mapValues { (k, el) ->
                    SeenEntry(at = requireLong(el, "at", "$name.seen.$k"), unread = requireBool(el, "unread", "$name.seen.$k"), feedAt = optionalLong(el, "feedAt", "$name.seen.$k") ?: 0L)
                }
            val expected = assertNotNull(c["expected"].obj, "Missing expected in $name")
                .mapValues { (k, el) -> Math.toIntExact(assertNotNull(el.long, "Non-int expected[$k] in $name")) }
            val index = CardIndex(cards, lockedSet)
            val readFeedIds = c["readFeedIds"].arr.orEmpty().map { assertNotNull(it.str, "Non-string read post in $name") }.toSet()
            val actual = VaultSeen.unreadBySpace(index, sharedInto, vaults, lockedSet, accountId, seen, readFeedIds)
            assertEquals(expected, actual, name)
        }
    }

    @Test
    fun matchesFeedReadsVectors() {
        val v = loadVector("feed-reads.json")
        fun times(c: JsonElement, key: String, name: String) =
            assertNotNull(c[key].obj, "Missing $key in $name").mapValues { (id, at) -> assertNotNull(at.long, "Non-int $key[$id] in $name") }
        fun changes(c: JsonElement, key: String, name: String) = assertNotNull(c[key].arr, "Missing $key in $name")
            .map { FeedReadChange(requireStr(it, "cardId", name), requireLong(it, "at", name), requireBool(it, "read", name)) }
        fun ids(c: JsonElement, key: String, name: String) =
            assertNotNull(c[key].arr, "Missing $key in $name").map { assertNotNull(it.str, "Non-string $key in $name") }.toSet()

        for (c in requireArray(v, "mark")) {
            val name = requireStr(c, "name", "feed-reads mark")
            val times = times(c, "times", name)
            val cardId = requireStr(c, "cardId", name)
            val now = requireLong(c, "now", name)
            val marked = if (requireBool(c, "read", name)) FeedReads.markRead(times, cardId, now) else FeedReads.markUnread(times, cardId, now)
            assertEquals(times(c, "expectedTimes", name), marked?.times ?: times, "$name: times")
            val sent = c["expectedSent"]
            if (sent == null || sent is JsonNull) assertNull(marked, "$name: sent")
            else assertEquals(FeedReadChange(cardId, requireLong(sent, "at", name), requireBool(sent, "read", name)), marked?.change, "$name: sent")
        }
        for (c in requireArray(v, "applyRemote")) {
            val name = requireStr(c, "name", "feed-reads applyRemote")
            val times = times(c, "times", name)
            val remote = FeedReads.applyRemote(times, changes(c, "reads", name), ids(c, "pending", name))
            assertEquals(times(c, "expectedTimes", name), remote?.times ?: times, "$name: times")
            assertEquals(ids(c, "expectedRead", name), remote?.read.orEmpty(), "$name: read")
            assertEquals(ids(c, "expectedUnread", name), remote?.unread.orEmpty(), "$name: unread")
        }
        for (c in requireArray(v, "firstSync")) {
            val name = requireStr(c, "name", "feed-reads firstSync")
            val waiting = changes(c, "pending", name).fold(FeedReadOutbox()) { box, change -> box.queue(change) }
            val started = waiting.startIfNeeded(times(c, "times", name), requireLong(c, "now", name))
            assertEquals(changes(c, "expected", name).associateBy { it.cardId }, started.pending, name)
            assertEquals(waiting.received(1), waiting.received(1).startIfNeeded(times(c, "times", name), requireLong(c, "now", name)), "$name: only the first time")
        }
    }

    @Test
    fun matchesFeedPrivacyVectors() {
        val base = jobj("id" to j("v1"), "name" to j("Feed"), "owner_id" to j("u1"), "created_at" to j(1))
        for (c in requireArray(loadVector("feed-privacy.json"), "spaces")) {
            val name = requireStr(c, "name", "feed-privacy")
            val vault = json.decodeFromJsonElement(Vault.serializer(), JsonObject(base + assertNotNull(c["vault"].obj, "Missing vault in $name")))
            assertEquals(requireBool(c, "expectedAi", name), vault.allowsFeedAi, "$name: AI")
            assertEquals(requireBool(c, "expectedOpen", name), vault.isOpenToFeedAi, "$name: open")
            val locked = if (requireBool(c, "locked", name)) setOf("v1") else emptySet()
            assertEquals(requireBool(c, "expectedPrivate", name), unlockedPrivateFeeds(listOf(vault), locked) == listOf("v1"), "$name: private")
        }
    }

    @Test
    fun matchesFeedPostMediaVectors() {
        for (c in requireArray(loadVector("feed-post-media.json"), "posts")) {
            val name = requireStr(c, "name", "feed-post-media")
            fun words(field: String) = json.decodeFromJsonElement(ListSerializer(String.serializer()), assertNotNull(c[field], "Missing $field in $name"))
            val raw = assertNotNull(c["card"].obj, "Missing card in $name")
            val card = Card("c1", "v1", 1, false, 1, JsonObject(raw + ("type" to j("note"))))
            val feed = assertNotNull(card.feed, "$name: feed")
            val links = FeedPostMedia.linksToCard(card.title, card.content, feed)
            assertEquals(words("expectedLinks"), links, "$name: links")
            val keys = links.take(FeedPostMedia.MAX_LINK_CARDS).map(FeedPostMedia::linkCardKey).toSet()
            val carded = json.decodeFromJsonElement(ListSerializer(Boolean.serializer()), assertNotNull(c["expectedCarded"]))
            assertEquals(carded, words("lines").map { FeedPostMedia.isOnlyCardedLinks(it, keys) }, "$name: lines")
            assertEquals(words("expectedPhotos"), FeedPostMedia.photoUrls(card.content, feed), "$name: photos")
            val urls = words("savedUrls")
            val nodes = urls.indices.map { jobj("type" to j("photo"), "attrs" to jobj("id" to j("p$it"))) }
            val (content, source) = FeedPostMedia.withSavedPhotos(card.content, assertNotNull(raw["feed"].obj), nodes, urls)
            assertEquals<JsonElement?>(c["expectedSaved"]["content"], content, "$name: saved text")
            assertEquals<JsonElement?>(c["expectedSaved"]["feed"], source, "$name: saved source")
        }
    }

    @Test
    fun matchesFeedBoardAiVectors() {
        for (c in requireArray(loadVector("feed-board-ai.json"), "toggles")) {
            val name = requireStr(c, "name", "feed-board-ai")
            fun keys(field: String) = json.decodeFromJsonElement(ListSerializer(String.serializer()), assertNotNull(c[field], "Missing $field in $name"))
            val enabled = requireBool(c, "enabled", name)
            val on = requireBool(c, "on", name)
            val after = FeedDigest.toggleBatchAutoSummarize(enabled, keys("sources"), keys("known"), keys("targets"), on)
            assertEquals(requireBool(c, "expectedEnabled", name) to keys("expectedSources"), after, name)
            assertEquals(requireBool(c, "expectedNoRoom", name), on && FeedDigest.noRoomForSources(enabled, keys("sources"), after), "$name: room")
        }
    }

    @Test
    fun matchesFeedCheckInVectors() {
        val v = loadVector("feed-check-in.json")
        val now = assertNotNull(v["now"]).jsonPrimitive.long
        val labels = json.decodeFromJsonElement(MapSerializer(String.serializer(), String.serializer()), assertNotNull(v["labels"]))
        for (c in requireArray(v, "cases")) {
            val name = requireStr(c, "name", "feed-check-in")
            val profile = json.decodeFromJsonElement(FeedTasteProfile.serializer(), assertNotNull(c["profile"], name))
            val allow = c["allow"]?.let { json.decodeFromJsonElement(ListSerializer(String.serializer()), it) }
            val found = FeedCheckIn.suggestions(profile, labels, now) { allow == null || "${it.bucket}:${it.key}" in allow }
            val expected = c["expected"]!!.jsonArray.map { e ->
                val o = e.jsonObject
                listOf("bucket", "key", "display").map { o.getValue(it).jsonPrimitive.content } + o.getValue("weight").jsonPrimitive.content
            }
            assertEquals(expected, found.map { listOf(it.bucket.name, it.key, it.display, it.weight.toInt().toString()) }, name)
        }
    }

    @Test
    fun matchesFeedFilterVectors() {
        val v = loadVector("feed-filters.json")
        fun words(e: JsonElement?) = json.decodeFromJsonElement(ListSerializer(String.serializer()), assertNotNull(e))
        fun JsonObject.text(key: String) = getValue(key).jsonPrimitive.contentOrNull

        for (c in requireArray(v, "sources").map { it.jsonObject }) {
            val feeds = c.getValue("feeds").jsonArray.map { CardFeedSource.from(it) }
            val settings = SpaceFeedSettings(enabled = true, sensitiveSources = words(c["sensitive"]))
            val expected = c.getValue("expected").jsonArray.map { it.jsonObject }.map { FeedSourceChoice(it.text("key")!!, it.text("label")!!, it.text("count")!!.toInt()) }
            assertEquals(expected, FeedFilterRules.sources(feeds, c.text("space"), settings), c.text("name"))
        }
        for (c in requireArray(v, "platforms").map { it.jsonObject }) {
            assertEquals(words(c["expected"]), FeedFilterRules.platforms(words(c["present"]).toSet()).map { it.label })
        }
        for (c in requireArray(v, "categoryLabels").map { it.jsonObject }) {
            assertEquals(c.text("expected"), FeedFilterRules.categoryLabel(FeedCategoryPick(c.text("category")!!, c.text("sourceKey")), c.text("space")), "$c")
        }
        for (c in requireArray(v, "categoryMatches").map { it.jsonObject }) {
            val pick = c.getValue("filter").jsonObject.let { FeedCategoryPick(it.text("category")!!, it.text("sourceKey")) }
            assertEquals(c.text("expected").toBoolean(), FeedFilterRules.matches(pick, c.text("category"), c.text("sourceKey")), "$c")
        }
        for (c in requireArray(v, "tags").map { it.jsonObject }) {
            val feed = CardFeedSource(platform = "dcard", dcardTopics = words(c["topics"]))
            assertEquals(c.text("expected").toBoolean(), FeedFilterRules.matchesTag(c.text("tag"), feed) { "${c.text("title")} ${c.text("text")}" }, c.text("name"))
        }
        for (c in requireArray(v, "genders").map { it.jsonObject }) {
            val filter = FeedGenderFilter.entries.first { it.key == c.text("filter") }
            val feed = CardFeedSource(platform = c.text("platform")!!, dcardAuthorGender = c.text("gender"))
            assertEquals(c.text("expected").toBoolean(), FeedFilterRules.matchesGender(filter, feed), "$c")
        }
        for (c in requireArray(v, "topics").map { it.jsonObject }) {
            val now = c.text("now")!!.toLong()
            val posts = c.getValue("posts").jsonArray.map { it.jsonObject }
            val cards = posts.map {
                val at = now - it.text("hoursAgo")!!.toLong() * 3_600_000L
                Card(it.text("id")!!, "v", at, false, 1, JsonObject(mapOf("type" to j("note"), "createdAt" to j(at))))
            }
            val ai = posts.associate { it.text("id")!! to FeedCardAi(it.text("id")!!, labels = words(it["labels"])) }
            val expected = c.getValue("expected").jsonArray.map { it.jsonObject }.map { it.text("label") to it.text("badge") }
            assertEquals(expected, FeedDigest.computeLabelTrends(cards, ai, now, c.text("windowMs")!!.toLong()).map { it.label to it.badge }, c.text("name"))
        }
    }

    @Test
    fun matchesFeedMuteVectors() {
        for (c in requireArray(loadVector("feed-mute.json"), "cases")) {
            val name = requireStr(c, "name", "feed-mute")
            fun words(field: String) = c[field]?.let { json.decodeFromJsonElement(ListSerializer(String.serializer()), it) }
            val feed = assertNotNull(c["feed"], name).jsonObject.let { CardFeedSource(platform = "rss", source = it["source"]?.jsonPrimitive?.content, author = it["author"]?.jsonPrimitive?.content) }
            val settings = SpaceFeedSettings(enabled = true, mutedAuthors = words("mutedAuthors"), mutedKeywords = words("mutedKeywords"))
            assertEquals(assertNotNull(c["reason"], name).jsonPrimitive.contentOrNull, FeedDisplay.feedMuteReason(feed, requireStr(c, "text", name), settings), name)
        }
    }

    @Test
    fun matchesFeedAlgorithmPageVectors() {
        val v = loadVector("feed-algorithm-page.json")
        for (c in requireArray(v, "pace")) {
            val name = requireStr(c, "name", "feed-algorithm-page pace")
            val budget = json.decodeFromJsonElement(FeedReadingBudget.serializer(), assertNotNull(c["budget"], name))
            assertEquals(c["dailyReads"].toString(), budget.dailyReads.toString(), name)
            assertEquals(requireStr(c, "pace", name), budget.pace.label.lowercase(), name)
        }
        val learned = assertNotNull(v["learned"]).jsonObject
        val stats = json.decodeFromJsonElement(MapSerializer(String.serializer(), FeedSourceStat.serializer()), assertNotNull(learned["stats"]))
        val expected = json.decodeFromJsonElement(MapSerializer(String.serializer(), Double.serializer()), assertNotNull(learned["expected"]))
        assertEquals(expected, FeedDigest.learnedSourceScores(stats, assertNotNull(learned["now"]).jsonPrimitive.long))
        for (c in requireArray(v, "allOn")) {
            val name = requireStr(c, "name", "feed-algorithm-page allOn")
            fun keys(field: String) = json.decodeFromJsonElement(ListSerializer(String.serializer()), assertNotNull(c[field], "Missing $field in $name"))
            assertEquals(requireBool(c, "expected", name), FeedDigest.allSourcesOn(requireBool(c, "enabled", name), keys("sources"), keys("keys")), name)
        }
    }

    @Test
    fun matchesFeedSourceSettingsVectors() {
        val v = loadVector("feed-source-settings.json")
        for (c in requireArray(v, "synced")) {
            val name = requireStr(c, "name", "synced")
            val now = assertNotNull(c["now"], name).jsonPrimitive.long
            assertEquals(requireStr(c, "expected", name), FeedDisplay.syncedAgo(assertNotNull(c["at"], name).jsonPrimitive.longOrNull, now), name)
        }
        fun strings(e: JsonElement?) = json.decodeFromJsonElement(ListSerializer(String.serializer()), assertNotNull(e))
        for (c in requireArray(v, "dcardBoards")) {
            val name = requireStr(c, "name", "dcardBoards")
            val expected = strings(c["boards"]) to optionalStr(c, "invalid", name)
            assertEquals(expected, DcardParser.boardChoice(strings(c["picked"]), requireStr(c, "typed", name)), name)
        }
        for (c in requireArray(v, "dcardSettings")) {
            val name = requireStr(c, "name", "dcardSettings")
            val feed = json.decodeFromJsonElement(SpaceFeedSettings.serializer(), assertNotNull(c["feed"], name))
            assertEquals(c["expected"], json.encodeToJsonElement(SpaceFeedSettings.serializer(), assertNotNull(feed.normalized(), name)), name)
        }
        for (c in requireArray(v, "pttFilters")) {
            val name = requireStr(c, "name", "pttFilters")
            assertEquals(requireStr(c, "expected", name), FeedDisplay.pttFilterSummary(requireStr(c, "url", name)), name)
        }
        for (c in requireArray(v, "dcardNames")) {
            val alias = requireStr(c, "alias", "dcardNames")
            assertEquals(requireStr(c, "expected", alias), DcardParser.forumDisplayName(alias, null), alias)
        }
    }

    @Test
    fun matchesNewFeedSpaceVectors() {
        fun list(o: JsonObject, key: String) = o[key]?.jsonArray?.map { it.jsonPrimitive.content }.orEmpty()
        fun text(o: JsonObject, key: String) = o[key]?.jsonPrimitive?.content.orEmpty()
        for (c in requireArray(loadVector("feed-new-space.json"), "cases")) {
            val name = requireStr(c, "name", "cases")
            val o = assertNotNull(c["choice"], name).jsonObject
            val choice = FeedSpaceChoice(
                requireStr(o, "source", name), list(o, "pttBoards"), text(o, "pttTyped"), list(o, "dcardBoards"), text(o, "dcardTyped"),
                text(o, "url"), text(o, "subreddit"), text(o, "name"),
            )
            assertEquals(requireStr(c, "suggested", name), choice.suggestedName, name)
            val made = runCatching { NewFeedSpace.of(choice) }
            assertEquals(c["problem"]?.jsonPrimitive?.content, made.exceptionOrNull()?.message, name)
            made.getOrNull()?.let { space ->
                assertEquals(requireStr(c, "space", name), space.name, name)
                val expected = requireArray(c, "feeds").map { f ->
                    NewFeedSource(text(f.jsonObject, "kind"), text(f.jsonObject, "platform"), f.jsonObject["pttBoard"]?.jsonPrimitive?.content, f.jsonObject["url"]?.jsonPrimitive?.content, f.jsonObject["title"]?.jsonPrimitive?.content)
                }
                // A website's kind is left for the server to tell.
                assertEquals(expected, space.sources.map { it.copy(platform = it.platform ?: "rss") }, name)
            }
        }
    }

    @Test
    fun matchesTelegramSendVectors() {
        val v = loadVector("telegram-send.json")
        val me = requireStr(v, "me", "telegram-send")
        val since = requireLong(v, "since", "telegram-send")
        val now = requireLong(v, "now", "telegram-send")
        for (c in requireArray(v, "cases")) {
            val name = requireStr(c, "name", "cases")
            val card = Card("c", "v", now, c["deleted"].bool == true, 1L, assertNotNull(c["card"].obj, name))
            val why = TelegramSendRule.whyNot(card, me, since, now, autoDelete = c["autoDelete"].bool == true)
            assertEquals(c["expected"].str, why?.key, name)
        }
        for (w in requireArray(v, "waiting")) {
            val waiting = requireArray(w.obj!!, "groups").flatMapIndexed { i, g ->
                List(g["count"].long!!.toInt()) { n ->
                    val payload = jobj("type" to j("note"), "createdAt" to j(g["createdAt"].long!!), "batch" to g["batch"].str?.let(::j))
                    Card("$i-$n", "v", now, false, 1L, payload)
                }
            }
            assertEquals(w["held"].long!!.toInt(), TelegramSendRule.heldAsTooMany(waiting, now).size, requireStr(w, "name", "waiting"))
        }
    }

    @Test
    fun matchesSpacePickerVectors() {
        val v = loadVector("space-picker.json")
        fun ids(o: JsonObject, key: String) = assertNotNull(o[key], key).jsonArray.map { it.jsonPrimitive.content }
        val spaces = requireArray(v, "spaces").map { it.jsonObject }.map { s ->
            Vault(
                requireStr(s, "id", "spaces"), requireStr(s, "name", "spaces"), "u1", created_at = 1,
                members = s["members"]?.jsonPrimitive?.int, pinned_at = s["pinned_at"]?.jsonPrimitive?.long,
                encryption = if ("encrypted" in s) JsonObject(mapOf("v" to JsonPrimitive(1))) else null,
            )
        }
        val folders = requireArray(v, "folders").map { it.jsonObject }.map { ChatFolder(requireStr(it, "id", "folders"), requireStr(it, "name", "folders"), ids(it, "vaultIds")) }
        for (c in requireArray(v, "tabs").map { it.jsonObject }) {
            val expected = requireArray(c, "expected").map { t -> t.jsonArray.let { SpacePicker.Tab(it[0].jsonPrimitive.content, it[1].jsonPrimitive.content, it[2].jsonPrimitive.int) } }
            assertEquals(expected, SpacePicker.tabs(spaces.filter { it.id in ids(c, "spaces") }, folders), requireStr(c, "name", "tabs"))
        }
        for (c in requireArray(v, "cases").map { it.jsonObject }) {
            val name = requireStr(c, "name", "cases")
            assertEquals(ids(c, "expected"), SpacePicker.shown(spaces, requireStr(c, "folder", name), folders, requireStr(c, "query", name)).map { it.id }, name)
        }
        for (c in requireArray(v, "about").map { it.jsonObject }) {
            assertEquals(requireStr(c, "expected", "about"), SpacePicker.about(spaces.first { it.id == requireStr(c, "space", "about") }))
        }
    }

    @Test
    fun matchesTodosAndRepeatVectors() {
        val v = loadVector("todos-and-repeat.json")
        for (c in requireArray(v, "isOverdue")) {
            val name = requireStr(c, "name", "todos isOverdue")
            val cardObj = assertNotNull(c["card"], "Missing card in $name")
            val fields = mutableMapOf<String, JsonElement>(
                "type" to j(requireStr(cardObj, "type", name)),
                "title" to j("Card"),
                "content" to Doc.empty,
                "tags" to jstrings(emptyList()),
                "status" to j(requireStr(cardObj, "status", name)),
                "waiting" to j(requireBool(cardObj, "waiting", name)),
            )
            optionalStr(cardObj, "due", name)?.let { fields["due"] = j(it) }
            optionalStr(cardObj, "dueTime", name)?.let { fields["dueTime"] = j(it) }
            val card = Card("c1", "v1", 1L, false, 1L, JsonObject(fields))
            assertEquals(
                requireBool(c, "expected", name),
                card.isOverdue(requireStr(c, "today", name), requireStr(c, "now", name)),
                name,
            )
        }
        for (c in requireArray(v, "completeTodo")) {
            val name = requireStr(c, "name", "todos completeTodo")
            val todoObj = assertNotNull(c["todo"], "Missing todo in $name")
            val fields = mutableMapOf<String, JsonElement>(
                "type" to j("todo"),
                "title" to j("Todo"),
                "content" to Doc.empty,
                "tags" to jstrings(emptyList()),
                "status" to j("open"),
                "waiting" to j(requireBool(todoObj, "waiting", name)),
            )
            optionalStr(todoObj, "due", name)?.let { fields["due"] = j(it) }
            optionalStr(todoObj, "start", name)?.let { fields["start"] = j(it) }
            optionalRepeat(todoObj, "repeat", name)?.let { fields["repeat"] = it.json }
            val completed = Card("t1", "v1", 1L, false, 1L, JsonObject(fields))
                .complete(requireStr(c, "today", name), 1_000L)
            val expected = assertNotNull(c["expected"], "Missing expected in $name")
            assertEquals(requireStr(expected, "status", name), if (completed.isDone) "done" else "open", "$name: status")
            assertEquals(optionalStr(expected, "due", name), completed.due, "$name: due")
            assertEquals(optionalStr(expected, "start", name), completed.start, "$name: start")
            assertEquals(requireBool(expected, "waiting", name), completed.waiting, "$name: waiting")
        }
        for (c in requireArray(v, "firstDue")) {
            val today = requireStr(c, "today", "firstDue")
            val rep = requireRepeat(c["repeat"], "firstDue($today)")
            assertEquals(requireStr(c, "expected", "firstDue($today)"), rep.firstDue(today), "firstDue(${rep.unit}, $today)")
        }
        for (c in requireArray(v, "nextDue")) {
            val name = requireStr(c, "name", "todos nextDue")
            val rep = requireRepeat(c["repeat"], name)
            assertEquals(requireStr(c, "expected", name), rep.nextDue(optionalStr(c, "due", name), requireStr(c, "today", name)), name)
        }
        for (c in requireArray(v, "repeatFormatting")) {
            val word = requireStr(c, "word", "repeatFormatting")
            val rep = requireRepeat(c["repeat"], word)
            assertEquals(requireStr(c, "label", word), rep.label, "$word: label")
            assertEquals(word, rep.word, "$word: word")
            assertEquals(rep, parseRepeat(word), "$word: roundtrip")
        }
    }

    @Test
    fun matchesNotificationsVectors() {
        val v = loadVector("notifications.json")
        for (c in requireArray(v, "effectiveMode")) {
            val name = requireStr(c, "name", "notifications effectiveMode")
            val notifyMode = optionalStr(c, "notifyMode", name)
            val defaultMode = optionalStr(c, "defaultMode", name) ?: "all"
            assertEquals(requireStr(c, "expected", name), VaultNotify(mode = notifyMode).effectiveMode(defaultMode), name)
        }
        for (c in requireArray(v, "isQuietNow")) {
            val name = requireStr(c, "name", "notifications isQuietNow")
            val quiet = parseQuietSpec(assertNotNull(c["quiet"], "Missing quiet in $name"), name)
            val nowMs = Instant.parse(requireStr(c, "nowIso", name)).toEpochMilli()
            val zone = ZoneId.of(requireStr(c, "timeZone", name))
            assertEquals(requireBool(c, "expected", name), quiet.isQuiet(nowMs, zone), name)
        }
        for (c in requireArray(v, "shouldNotify")) {
            val name = requireStr(c, "name", "notifications shouldNotify")
            val defaultMode = requireStr(c, "defaultMode", name)
            val nowMs = Instant.parse(requireStr(c, "nowIso", name)).toEpochMilli()
            val lastMs = optionalStr(c, "lastNotifiedAtIso", name)?.let { Instant.parse(it).toEpochMilli() }
            val deviceZone = ZoneId.of(requireStr(c, "deviceTimeZone", name))
            val notifyElem = c["notify"]
            val notify = if (notifyElem == null || notifyElem is JsonNull) {
                VaultNotify()
            } else {
                val quietElem = notifyElem["quiet"]
                VaultNotify(
                    mode = optionalStr(notifyElem, "mode", name),
                    throttleSeconds = optionalInt(notifyElem, "throttleSeconds", name),
                    mutedUntil = optionalStr(notifyElem, "mutedUntilIso", name)?.let { Instant.parse(it).toEpochMilli() },
                    quiet = if (quietElem == null || quietElem is JsonNull) null else parseQuietSpec(quietElem, name),
                    timeZone = optionalStr(notifyElem, "timeZone", name),
                )
            }
            assertEquals(requireBool(c, "expectedMuted", name), notify.isMuted(nowMs, deviceZone, defaultMode), "$name: muted")
            assertEquals(
                requireBool(c, "expectedNotify", name),
                notify.shouldNotify(requireBool(c, "isReplyToMe", name), lastMs, nowMs, deviceZone, defaultMode),
                "$name: shouldNotify",
            )
        }
    }
}
