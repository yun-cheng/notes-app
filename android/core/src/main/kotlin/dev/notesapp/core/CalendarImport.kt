package dev.notesapp.core

import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import java.security.MessageDigest
import java.time.Instant
import java.time.LocalDate
import java.time.ZoneId
import java.time.ZoneOffset
import java.time.ZonedDateTime

/**
 * Pure RFC 5545 `.ics` parser, Google Calendar event converter, deterministic cross-platform IDs
 * (`gcal:<20 hex>`, `ics:<20 hex>`, `cal-<24 hex>`), and cross-device synced calendar link reconciler.
 * Matches Web (`calendarImport.ts`) and Apple byte-for-byte.
 */
object CalendarImport {
    private fun shaHex(input: String, bytes: Int): String =
        MessageDigest.getInstance("SHA-256").digest(input.toByteArray(Charsets.UTF_8))
            .copyOf(bytes)
            .joinToString("") { "%02x".format(it) }

    fun sourceId(kind: String, key: String): String = "$kind:${shaHex("$kind:${key.trim()}", 10)}"

    fun eventCardId(vaultId: String, sourceId: String, eventUid: String): String =
        "cal-${shaHex("cal:$vaultId\u0000$sourceId\u0000$eventUid", 12)}"

    @Serializable
    data class Event(
        val id: String,
        val uid: String,
        val summary: String,
        val description: String = "",
        val location: String? = null,
        val htmlLink: String? = null,
        val startDate: String = "",
        val startTime: String? = null,
        val endDate: String = "",
        val endTime: String? = null,
        val allDay: Boolean = false,
        val cancelled: Boolean = false,
        val createdAt: Long? = null,
        val updatedAt: Long? = null,
    )

    data class ParsedIcs(val name: String, val events: List<Event>)

    @Serializable
    data class LinkedCalendarSource(
        val id: String,
        val provider: String, // "google_calendar" | "ics"
        val sourceKey: String,
        val title: String,
        val vaultId: String,
        val lastSyncedAt: Long = 0L,
        val updatedAt: Long = 0L,
    )

    data class CalendarReconcileResult(
        val next: List<LinkedCalendarSource>,
        val changed: Boolean,
        val pushToServer: List<LinkedCalendarSource>,
    )

    private val UNESCAPE_N = Regex("""\\n""", RegexOption.IGNORE_CASE)
    private val DATE_ONLY = Regex("""^(\d{4})(\d{2})(\d{2})""")
    private val DATE_TIME = Regex("""^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})?(Z)?$""", RegexOption.IGNORE_CASE)
    private val VALUE_DATE = Regex("""VALUE=DATE(?:;|$)""", RegexOption.IGNORE_CASE)
    private val HTML_TAG = Regex("""<[^>]+>""")

    private fun unescape(raw: String): String = raw
        .replace(UNESCAPE_N, "\n")
        .replace("\\,", ",")
        .replace("\\;", ";")
        .replace("\\\\", "\\")
        .trim()

    private fun shiftDateKey(dateKey: String, deltaDays: Long): String =
        runCatching { LocalDate.parse(dateKey).plusDays(deltaDays).toString() }.getOrDefault(dateKey)

    private fun parseIcsDateValue(rawValue: String, params: String, zone: ZoneId): Triple<String, String?, Boolean>? {
        val v = rawValue.trim()
        val isDateOnly = VALUE_DATE.containsMatchIn(params) || (v.length == 8 && v.all(Char::isDigit))
        if (isDateOnly) {
            val m = DATE_ONLY.find(v) ?: return null
            return Triple("${m.groupValues[1]}-${m.groupValues[2]}-${m.groupValues[3]}", null, true)
        }
        val m = DATE_TIME.matchEntire(v) ?: return null
        val g = m.groupValues
        if (g[7].equals("Z", ignoreCase = true)) {
            val dt = runCatching {
                ZonedDateTime.of(
                    g[1].toInt(), g[2].toInt(), g[3].toInt(),
                    g[4].toInt(), g[5].toInt(), g[6].toIntOrNull() ?: 0, 0,
                    ZoneOffset.UTC,
                ).withZoneSameInstant(zone)
            }.getOrNull() ?: return null
            val date = "%04d-%02d-%02d".format(dt.year, dt.monthValue, dt.dayOfMonth)
            val time = "%02d:%02d".format(dt.hour, dt.minute)
            return Triple(date, time, false)
        }
        return Triple("${g[1]}-${g[2]}-${g[3]}", "${g[4]}:${g[5]}", false)
    }

    fun parseIcs(rawText: String, fallbackName: String = "Calendar", zone: ZoneId = ZoneId.systemDefault()): ParsedIcs {
        val unfolded = rawText.replace("\r\n", "\n").replace("\r", "\n").replace(Regex("\n[ \t]"), "")
        var calName = fallbackName.replace(Regex("""\.ics$""", RegexOption.IGNORE_CASE), "").trim().ifEmpty { "Calendar" }
        val events = mutableListOf<Event>()
        var inEvent = false
        var props = mutableMapOf<String, Pair<String, String>>()

        fun flush() {
            val startProp = props["DTSTART"]
            val endProp = props["DTEND"]
            val cancelled = props["STATUS"]?.second?.trim().equals("CANCELLED", ignoreCase = true)
            val uidBase = props["UID"]?.second?.trim().orEmpty()
            val recId = props["RECURRENCE-ID"]?.second?.trim().orEmpty()
            val summary = unescape(props["SUMMARY"]?.second.orEmpty()).ifEmpty { "(No title)" }
            val description = unescape(props["DESCRIPTION"]?.second.orEmpty())
            val location = unescape(props["LOCATION"]?.second.orEmpty()).takeIf(String::isNotEmpty)
            val rawUrl = props["URL"]?.second?.trim().orEmpty()
            val htmlLink = if (Regex("^https?://", RegexOption.IGNORE_CASE).containsMatchIn(rawUrl)) rawUrl else null

            val startParsed = startProp?.let { parseIcsDateValue(it.second, it.first, zone) }
            if (startParsed == null && !cancelled) return
            val startDate = startParsed?.first.orEmpty()
            val startTime = startParsed?.second
            val allDay = startParsed?.third ?: false
            val endParsed = endProp?.let { parseIcsDateValue(it.second, it.first, zone) }
            var endDate = endParsed?.first ?: startDate
            if (allDay && endDate > startDate) endDate = shiftDateKey(endDate, -1)
            val endTime = if (allDay) null else endParsed?.second
            val uid = when {
                uidBase.isNotEmpty() && recId.isNotEmpty() -> "$uidBase#$recId"
                uidBase.isNotEmpty() -> uidBase
                else -> "$startDate-${startTime ?: "allday"}-$summary-${events.size}"
            }
            events.add(
                Event(
                    id = uid,
                    uid = uid,
                    summary = summary,
                    description = description,
                    location = location,
                    htmlLink = htmlLink,
                    startDate = startDate,
                    startTime = startTime,
                    endDate = endDate.ifEmpty { startDate },
                    endTime = endTime,
                    allDay = allDay,
                    cancelled = cancelled,
                ),
            )
        }

        for (line in unfolded.split('\n')) {
            val trimmed = line.trim()
            if (trimmed.isEmpty()) continue
            if (trimmed.equals("BEGIN:VEVENT", ignoreCase = true)) {
                inEvent = true
                props = mutableMapOf()
                continue
            }
            if (trimmed.equals("END:VEVENT", ignoreCase = true)) {
                if (inEvent) flush()
                inEvent = false
                props = mutableMapOf()
                continue
            }
            val colon = line.indexOf(':')
            if (colon <= 0) continue
            val lhs = line.substring(0, colon)
            val value = line.substring(colon + 1)
            val semi = lhs.indexOf(';')
            val name = (if (semi >= 0) lhs.substring(0, semi) else lhs).trim().uppercase()
            val params = if (semi >= 0) lhs.substring(semi + 1) else ""
            if (!inEvent) {
                if (name == "X-WR-CALNAME") unescape(value).takeIf(String::isNotEmpty)?.let { calName = it }
                continue
            }
            props[name] = params to value
        }
        return ParsedIcs(calName, events)
    }

    fun eventToDoc(ev: Event): JsonElement {
        val blocks = mutableListOf<JsonElement>()
        ev.location?.takeIf(String::isNotBlank)?.let { loc ->
            blocks.add(jobj("type" to j("paragraph"), "content" to jarr(listOf(jobj("type" to j("text"), "text" to j("📍 $loc"))))))
        }
        if (ev.description.isNotBlank()) {
            val clean = ev.description.replace(HTML_TAG, " ").replace(Regex("\\s+\\n"), "\n").trim()
            if (clean.isNotEmpty()) blocks.addAll(Doc.fromText(clean)["content"].arr.orEmpty())
        }
        ev.htmlLink?.takeIf { Regex("^https?://", RegexOption.IGNORE_CASE).containsMatchIn(it) }?.let { url ->
            blocks.add(
                jobj(
                    "type" to j("paragraph"),
                    "content" to jarr(
                        listOf(
                            jobj(
                                "type" to j("text"),
                                "text" to j(url),
                                "marks" to jarr(listOf(jobj("type" to j("link"), "attrs" to jobj("href" to j(url))))),
                            ),
                        ),
                    ),
                ),
            )
        }
        return Doc.of(blocks)
    }

    fun reconcileLinks(local: List<LinkedCalendarSource>, remote: List<SyncedIntegrationLink>): CalendarReconcileResult {
        val byId = LinkedHashMap<String, LinkedCalendarSource>()
        for (l in local) byId[l.id] = l
        val remoteIds = remote.map { it.sourceId }.toSet()
        var changed = false

        for (r in remote) {
            val cur = byId[r.sourceId]
            if (r.deleted) {
                if (cur != null && r.updatedAt > maxOf(cur.updatedAt, cur.lastSyncedAt)) {
                    byId.remove(r.sourceId)
                    changed = true
                }
                continue
            }
            val provider = if (r.provider == "ics") "ics" else "google_calendar"
            val metaKey = r.meta?.get("sourceKey").str.orEmpty()
            if (cur == null) {
                if (metaKey.isEmpty()) continue
                byId[r.sourceId] = LinkedCalendarSource(r.sourceId, provider, metaKey, r.title, r.vaultId, r.lastSyncedAt, r.updatedAt)
                changed = true
            } else {
                val mergedLast = maxOf(cur.lastSyncedAt, r.lastSyncedAt)
                val mergedUpdated = maxOf(cur.updatedAt, r.updatedAt)
                val nextTitle = if (r.updatedAt >= cur.updatedAt && r.title.isNotEmpty()) r.title else cur.title
                val nextVault = if (r.updatedAt >= cur.updatedAt && r.vaultId.isNotEmpty()) r.vaultId else cur.vaultId
                val nextKey = if (r.updatedAt >= cur.updatedAt && metaKey.isNotEmpty()) metaKey else cur.sourceKey
                if (mergedLast != cur.lastSyncedAt || mergedUpdated != cur.updatedAt || nextTitle != cur.title || nextVault != cur.vaultId || nextKey != cur.sourceKey) {
                    byId[r.sourceId] = cur.copy(sourceKey = nextKey, title = nextTitle, vaultId = nextVault, lastSyncedAt = mergedLast, updatedAt = mergedUpdated)
                    changed = true
                }
            }
        }
        val next = byId.values.sortedByDescending { maxOf(it.updatedAt, it.lastSyncedAt) }
        val push = next.filter { it.id !in remoteIds }
        return CalendarReconcileResult(next, changed, push)
    }
}
