package dev.notesapp.core

import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonPrimitive
import java.io.File
import kotlin.math.roundToInt
import kotlin.math.roundToLong

/** Problems and suggestions people send from inside the app, as the web's `domain/reports.ts`. */

@Suppress("EnumEntryName")
@Serializable
enum class ReportKind(val label: String) { bug("Problem"), idea("Suggestion") }

/** One thing that happened before a report: a page opened, a request that failed, an error. `ago` in seconds. */
@Serializable data class TrailStep(val ago: Long, val kind: String, val what: String)

/** About the app and device, never what's in the notes: rows by heading, and what happened just before. */
@Serializable
data class ReportDetails(val facts: Map<String, Map<String, JsonPrimitive>>, val trail: List<TrailStep>) {
    /** As plain text: what the person sees they're sending. */
    val text: String
        get() = buildList {
            for ((heading, rows) in facts) add((listOf(heading) + rows.map { (k, v) -> "  $k: ${v.content}" }).joinToString("\n"))
            if (trail.isNotEmpty()) add((listOf("What happened before") + trail.map { "  ${before(it.ago)} before, ${it.kind}: ${it.what.replace("\n", "\n    ")}" }).joinToString("\n"))
        }.joinToString("\n\n")

    private fun before(s: Long) = when {
        s < 60 -> "${s}s"
        s < 3600 -> "${(s / 60.0).roundToInt()}m"
        else -> "${((s / 360.0).roundToLong() / 10.0).toString().removeSuffix(".0")}h"
    }
}

/** A screenshot to send; `data` is base64. */
@Serializable data class NewShot(val mime: String, val width: Int, val height: Int, val data: String)

@Serializable
data class NewReport(val client_id: String, val kind: ReportKind, val body: String, val details: ReportDetails?, val platform: String, val version: String, val shots: List<NewShot>)

@Serializable data class ReportShot(val id: String, val width: Int, val height: Int)
@Serializable data class ReportMessage(val id: Long, val author: String, val body: String, val created_at: Long, val shots: List<ReportShot> = emptyList())

@Serializable
data class Report(
    val id: Long, val kind: ReportKind, val body: String, val status: String, val platform: String = "", val created_at: Long,
    /** Something new for the person who sent it. */
    val unread: Boolean = false,
    val shots: List<ReportShot> = emptyList(),
    // With one report asked for, these too.
    val details: ReportDetails? = null,
    val messages: List<ReportMessage> = emptyList(),
) {
    val resolved get() = status == "done" || status == "closed"
    val statusLabel get() = when (status) {
        "planned" -> "Planned"
        "doing" -> "In progress"
        "done" -> "Done"
        "closed" -> "Closed"
        else -> "Received"
    }
}

object Reports {
    const val WORDS = 5000
    const val SHOTS = 4
    /** A screenshot's longest side, and the most bytes it's sent as. */
    const val SHOT_SIDE = 2000
    const val SHOT_BYTES = 700_000

    /** Trouble that passes: no connection, a session that ended, the server in trouble. Anything else it turned down. */
    private fun passing(e: Throwable) = e is ApiError.Offline || e is ApiError.SignedOut || (e is ApiError.Status && e.code >= 500)

    /** Sends a report, or keeps it to send later. True when it went; throws when the server turned it down. */
    suspend fun sendOrKeep(report: NewReport, waiting: ReportsWaiting, send: suspend (NewReport) -> Unit): Boolean = try {
        send(report)
        true
    } catch (e: ApiError) {
        if (!passing(e)) throw e
        waiting.keep(report)
        false
    }

    /** Sends what's waiting. Gives how many went. One sent twice is kept once by the server. */
    suspend fun sendWaiting(waiting: ReportsWaiting, send: suspend (NewReport) -> Unit): Int {
        var sent = 0
        for (file in waiting.files()) {
            val report = waiting.read(file)
            if (report != null) {
                try {
                    send(report)
                    sent++
                } catch (e: ApiError) {
                    if (passing(e) || (e is ApiError.Status && e.code == 429)) break
                    // Turned down for good: asking again would only hold up the rest.
                }
            }
            file.delete()
        }
        return sent
    }
}

/** Reports an account wrote without a connection, a file each: with their screenshots they're too big for a database row. */
class ReportsWaiting(private val folder: File) {
    fun keep(report: NewReport) {
        folder.mkdirs()
        File(folder, "${report.client_id}.json").writeText(json.encodeToString(NewReport.serializer(), report))
    }

    fun files(): List<File> = folder.listFiles()?.sortedBy { it.lastModified() } ?: emptyList()
    fun read(file: File): NewReport? = runCatching { json.decodeFromString(NewReport.serializer(), file.readText()) }.getOrNull()
    fun forget() { folder.deleteRecursively() }
}

/**
 * What happened lately in the app (pages opened, requests that failed, errors), to go with a report when someone sends
 * one, as the web's `trail.ts`. Never what's in the notes: pages lose their search words, and errors what they quote.
 */
object Trail {
    private const val KEEP = 60
    private class Step(val at: Long, val kind: String, val what: String)
    private val steps = mutableListOf<Step>()

    @Synchronized
    fun note(kind: String, what: String, at: Long = System.currentTimeMillis()) {
        val text = what.take(900)
        val last = steps.lastOrNull()
        // Said twice in a row (an error caught, then logged) is once.
        if (text.isEmpty() || (last?.what == text && last.kind == kind)) return
        // A request tried again and again keeps only its latest, so it can't push out everything else.
        if (kind == "request") steps.removeAll { it.kind == kind && it.what == text }
        steps.add(Step(at, kind, text))
        if (steps.size > KEEP) steps.removeAt(0)
    }

    @Synchronized
    fun steps(now: Long = System.currentTimeMillis()): List<TrailStep> = steps.map { TrailStep(maxOf(0, ((now - it.at) / 1000.0).roundToLong()), it.kind, it.what) }

    @Synchronized
    fun clear() = steps.clear()

    /** An ID by its first letters: enough to see it's the same one again. */
    fun short(id: String) = if (id.length > 12) "${id.take(8)}…" else id

    /** A request's address: which one, never its query or invite link tokens. */
    fun plainRequest(path: String): String {
        val parts = path.substringBefore('?').split('/')
        return parts.mapIndexed { i, seg ->
            val prev = parts.getOrNull(i - 1)
            val prev2 = parts.getOrNull(i - 2)
            if (seg.isNotEmpty() && (prev == "join" || prev == "invite-links" || prev == "call" || (prev == "calls" && prev2 == "public"))) "[token]" else short(seg)
        }.joinToString("/")
    }

    /** What a page shows, by its filter, never a search's words or a tag's or space's name. */
    fun plainFilter(f: StreamFilter): String = listOfNotNull(
        f.vaultId?.let { "space ${short(it)}" }, f.tagId?.let { "tag ${short(it)}" }, f.type?.let { "type $it" }, f.status?.let { "status $it" }, f.`when`?.let { "when $it" },
        f.has?.let { "has $it" }, f.board?.let { "board ${short(it)}" }, "archived".takeIf { f.archived }, "templates".takeIf { f.template }, "across spaces".takeIf { f.across },
        when (val s = f.sort) {
            is StreamFilter.Sort.Written -> null
            is StreamFilter.Sort.Group -> "sort ${short(s.id)}"
            else -> "sort ${s.toString().lowercase()}"
        },
    ).joinToString(", ")

    private val ids = Regex("[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}", RegexOption.IGNORE_CASE)

    /** An error's words without what they quote, addresses' queries, emails or whole IDs. */
    fun plainWords(words: String) = words
        // A JSON error ends with the text it was reading, over lines of its own.
        .replace(Regex("JSON input:.*", RegexOption.DOT_MATCHES_ALL), "JSON input: …")
        .replace(Regex("[\"“'][^\\n]*[\"”']"), "\"…\"")
        .replace(Regex("\\?\\S+"), "?…")
        .replace(Regex("[^\\s@]+@[^\\s@]+\\.[^\\s@]+"), "…@…")
        .replace(ids) { short(it.value) }

    /** An error in short: its name and words, where in the code it came from, and what was behind it. */
    fun plainError(error: Throwable, frames: Int = 6): String = buildList {
        var e: Throwable? = error
        repeat(3) {
            val now = e ?: return@repeat
            add("${if (it > 0) "from " else ""}${now.javaClass.name}: ${plainWords(now.message.orEmpty()).take(300)}".removeSuffix(": "))
            now.stackTrace.take(frames).forEach { f -> add("at ${f.className}.${f.methodName}(${f.fileName}:${f.lineNumber})") }
            e = now.cause.takeIf { c -> c !== now }
        }
    }.joinToString("\n")
}

/** A crash, kept as the app goes down, to offer to report once it's open again. */
@Serializable data class Crash(val at: Long, val version: String, val error: String, val trail: List<TrailStep>)
