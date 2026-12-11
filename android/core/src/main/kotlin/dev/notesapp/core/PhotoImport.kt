package dev.notesapp.core

import kotlinx.serialization.json.JsonObject
import java.security.MessageDigest
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.util.Base64
import kotlin.math.abs
import kotlin.math.round

/** Metadata recovered from a Google Takeout sidecar `.json` file beside a photo or video. */
data class TakeoutMeta(
    val taken: String? = null,
    val lat: Double? = null,
    val lng: Double? = null,
    val description: String? = null,
    val favorite: Boolean = false,
    val album: String? = null,
) {
    val isEmpty: Boolean
        get() = taken == null && lat == null && lng == null && description == null && !favorite && album == null
}

/** A raw media or metadata file discovered in a picked folder, file list, or ZIP archive. */
data class ImportSourceEntry(
    val path: String,
    val name: String,
    val size: Long,
    val mime: String,
)

/** A paired media item ready to import (still photo + optional paired Live Photo clip, or video). */
data class ImportPlanItem<T>(
    val path: String,
    val kind: String, // "photo" or "video"
    val entry: ImportSourceEntry,
    val payload: T,
    val motionEntry: ImportSourceEntry? = null,
    val motionPayload: T? = null,
    val meta: TakeoutMeta? = null,
)

data class ImportPlan<T>(
    val items: List<ImportPlanItem<T>>,
    val photos: Int,
    val videos: Int,
    val livePhotos: Int,
    val withSidecar: Int,
    val skipped: Int,
)

/**
 * Pure photo library import rules ported from `src/domain/photoImport.ts`:
 * Google Takeout `.json` sidecars, Apple Live Photo `.MOV`/`.MP4` pairing per folder, EXIF/sidecar timestamp merging,
 * and resume deduplication hashing.
 */
object PhotoImport {
    const val MAX_ZIP_ENTRIES = 10_000
    const val MAX_LIVE_VIDEO_BYTES = 25L * 1024 * 1024

    private val PICTURE_EXTS = setOf(
        "jpg", "jpeg", "jfif", "png", "webp", "gif", "avif", "bmp", "tif", "tiff", "heic", "heif",
        "dng", "cr2", "cr3", "nef", "arw", "raf", "orf", "rw2", "pef", "srw",
    )
    private val VIDEO_EXTS = setOf("mp4", "m4v", "mov", "webm", "mkv", "3gp", "avi")
    private val MIME_BY_EXT = mapOf(
        "jpg" to "image/jpeg", "jpeg" to "image/jpeg", "jfif" to "image/jpeg",
        "png" to "image/png", "webp" to "image/webp", "gif" to "image/gif",
        "avif" to "image/avif", "bmp" to "image/bmp", "tif" to "image/tiff", "tiff" to "image/tiff",
        "heic" to "image/heic", "heif" to "image/heif",
        "mp4" to "video/mp4", "m4v" to "video/mp4", "mov" to "video/quicktime",
        "webm" to "video/webm", "mkv" to "video/x-matroska", "3gp" to "video/3gpp", "avi" to "video/x-msvideo",
        "json" to "application/json",
    )
    private val GENERIC_TAKEOUT_DIRS = Regex("""^(takeout|google photos|photos from \d{4}|archive|trash|failed videos)$""", RegexOption.IGNORE_CASE)
    private val DUP_RX = Regex("""^(.+)\((\d+)\)(\.[^.]+)$""")
    private val UTC_FORMAT = DateTimeFormatter.ofPattern("yyyy-MM-dd'T'HH:mm:ss'Z'").withZone(ZoneId.of("UTC"))

    fun normPath(path: String): String = path.replace('\\', '/').trimStart('/')
    fun baseName(path: String): String = path.substringAfterLast('/')
    fun dirName(path: String): String = if ('/' in path) path.substringBeforeLast('/') + "/" else ""
    fun extOf(name: String): String {
        val dot = name.lastIndexOf('.')
        return if (dot > 0) name.substring(dot + 1).lowercase() else ""
    }
    fun stemOf(name: String): String {
        val dot = name.lastIndexOf('.')
        return if (dot > 0) name.substring(0, dot) else name
    }

    fun mimeForName(name: String, fallback: String = ""): String =
        MIME_BY_EXT[extOf(name)] ?: fallback.ifBlank { "application/octet-stream" }

    fun isPictureName(name: String, mime: String = ""): Boolean =
        extOf(name) in PICTURE_EXTS || mime.startsWith("image/", ignoreCase = true)

    fun isVideoName(name: String, mime: String = ""): Boolean =
        extOf(name) in VIDEO_EXTS || mime.startsWith("video/", ignoreCase = true)

    fun isZipName(name: String, mime: String = ""): Boolean =
        name.lowercase().endsWith(".zip") || mime == "application/zip" || mime == "application/x-zip-compressed"

    /** Skips macOS / Windows archive metadata clutter. */
    fun isJunkPath(path: String): Boolean {
        val p = normPath(path)
        if (p.isEmpty() || p.endsWith("/")) return true
        val parts = p.split('/')
        if (parts.any { it == "__MACOSX" || it == ".Trash" }) return true
        val base = parts.last()
        return base.startsWith("._") || base == ".DS_Store" || base.equals("thumbs.db", ignoreCase = true)
    }

    /** Parses a Google Takeout photo/video sidecar JSON string, or returns null if not a Takeout media record. */
    fun parseTakeoutJson(text: String): TakeoutMeta? =
        (parseJson(text) as? JsonObject)?.let(::parseTakeoutObject)

    private fun parseTakeoutObject(obj: JsonObject): TakeoutMeta? {
        val hasShape = "photoTakenTime" in obj || "creationTime" in obj || "geoData" in obj || "geoDataExif" in obj || "favorited" in obj || ("title" in obj && "description" in obj)
        if (!hasShape) return null

        var taken: String? = null
        for (field in listOf("photoTakenTime", "creationTime")) {
            val tsEl = obj[field]["timestamp"]
            val sec = tsEl.long ?: tsEl.str?.toLongOrNull() ?: tsEl.double?.toLong()
            if (sec != null && sec > 0L) {
                taken = UTC_FORMAT.format(Instant.ofEpochSecond(sec))
                break
            }
        }

        var lat: Double? = null
        var lng: Double? = null
        for (field in listOf("geoData", "geoDataExif")) {
            val rec = obj[field] as? JsonObject ?: continue
            val la = rec["latitude"].double ?: rec["latitude"].str?.toDoubleOrNull()
            val lo = rec["longitude"].double ?: rec["longitude"].str?.toDoubleOrNull()
            if (la != null && lo != null && la.isFinite() && lo.isFinite() && abs(la) <= 90.0 && abs(lo) <= 180.0 && (abs(la) > 1e-6 || abs(lo) > 1e-6)) {
                lat = round(la * 1e6) / 1e6
                lng = round(lo * 1e6) / 1e6
                break
            }
        }

        val description = obj["description"].str?.trim()?.takeIf { it.isNotEmpty() }
        val favorite = obj["favorited"].bool == true
        val meta = TakeoutMeta(taken = taken, lat = lat, lng = lng, description = description, favorite = favorite)
        return if (meta.isEmpty) null else meta
    }

    fun albumFromPath(path: String): String? {
        val parts = normPath(path).split('/')
        if (parts.size < 2) return null
        val folder = parts[parts.size - 2].trim()
        if (folder.isEmpty() || GENERIC_TAKEOUT_DIRS.matches(folder)) return null
        return folder
    }

    /** Matches a media path to its Google Takeout sidecar JSON text, handling all Takeout naming quirks. */
    fun <V> matchTakeoutSidecar(
        mediaPath: String,
        jsonByLowerPath: Map<String, V>,
        jsonByDirTitle: Map<String, V> = emptyMap(),
    ): V? {
        val norm = normPath(mediaPath)
        val dir = dirName(norm).lowercase()
        val lowerName = baseName(norm).lowercase()
        val direct = listOf(
            "$dir$lowerName.json",
            "$dir$lowerName.supplemental-metadata.json",
            "$dir$lowerName.supplemental-metadat.json",
            "$dir$lowerName.supplemental-meta.json",
            "$dir$lowerName.suppl.json",
            "$dir${lowerName.take(46)}.json",
        )
        for (k in direct) jsonByLowerPath[k]?.let { return it }

        DUP_RX.matchEntire(lowerName)?.let { m ->
            val base = "${m.groupValues[1]}${m.groupValues[3]}"
            val num = m.groupValues[2]
            val dups = listOf(
                "$dir$base($num).json",
                "$dir$base.supplemental-metadata($num).json",
                "$dir$base.supplemental-metadat($num).json",
                "$dir$base.suppl($num).json",
            )
            for (k in dups) jsonByLowerPath[k]?.let { return it }
        }

        jsonByDirTitle["$dir$lowerName"]?.let { return it }
        return null
    }

    /** Prefers EXIF `taken` (which preserves camera wall-clock) over Takeout UTC `sidecarTaken`. */
    fun takenFrom(exifTaken: String?, sidecarTaken: String?): String? =
        exifTaken?.takeIf { it.isNotBlank() } ?: sidecarTaken?.takeIf { it.isNotBlank() }

    /** Deterministic short hash for tracking small imported photos without exposing encrypted filenames. */
    fun unnamedImportHash(vaultId: String, name: String, size: Long): String {
        val digest = MessageDigest.getInstance("SHA-256").digest("$vaultId|$name|$size".toByteArray(Charsets.UTF_8))
        return Base64.getEncoder().encodeToString(digest.copyOf(12))
    }

    /**
     * Pairs Apple Live Photo stills with companion `.MOV`/`.MP4` clips in the same directory and attaches matched
     * Google Takeout sidecar metadata.
     */
    fun <T> buildPlan(
        media: List<Pair<ImportSourceEntry, T>>,
        jsonFiles: Map<String, String>,
        skipped: Int = 0,
    ): ImportPlan<T> {
        val metaByLowerPath = HashMap<String, TakeoutMeta>()
        val metaByDirTitle = HashMap<String, TakeoutMeta>()
        for ((rawPath, text) in jsonFiles) {
            val obj = parseJson(text) as? JsonObject ?: continue
            val parsedMeta = parseTakeoutObject(obj) ?: continue
            val norm = normPath(rawPath)
            metaByLowerPath[norm.lowercase()] = parsedMeta
            val title = obj["title"].str?.trim()?.takeIf { it.isNotEmpty() }
            if (title != null) {
                val key = "${dirName(norm).lowercase()}${title.lowercase()}"
                metaByDirTitle.putIfAbsent(key, parsedMeta)
            }
        }

        val byDir = LinkedHashMap<String, MutableList<Pair<ImportSourceEntry, T>>>()
        for (pair in media) {
            val dir = dirName(normPath(pair.first.path)).lowercase()
            byDir.getOrPut(dir) { mutableListOf() }.add(pair)
        }

        val out = mutableListOf<ImportPlanItem<T>>()
        var photos = 0
        var videos = 0
        var livePhotos = 0
        var withSidecar = 0

        for (entries in byDir.values) {
            val videosByStem = HashMap<String, MutableList<Pair<ImportSourceEntry, T>>>()
            val photoList = mutableListOf<Pair<ImportSourceEntry, T>>()
            val videoList = mutableListOf<Pair<ImportSourceEntry, T>>()
            for (e in entries) {
                if (isPictureName(e.first.name, e.first.mime)) photoList.add(e)
                else if (isVideoName(e.first.name, e.first.mime)) {
                    videoList.add(e)
                    val ext = extOf(e.first.name)
                    if ((ext == "mov" || ext == "mp4") && e.first.size in 1..MAX_LIVE_VIDEO_BYTES) {
                        videosByStem.getOrPut(stemOf(e.first.name).lowercase()) { mutableListOf() }.add(e)
                    }
                }
            }
            val consumedVideos = HashSet<String>()
            for ((entry, payload) in photoList) {
                val stem = stemOf(entry.name).lowercase()
                val companion = videosByStem[stem]?.firstOrNull { it.first.path !in consumedVideos }
                if (companion != null) consumedVideos.add(companion.first.path)

                val parsed = matchTakeoutSidecar(entry.path, metaByLowerPath, metaByDirTitle)
                val album = albumFromPath(entry.path)
                val meta = when {
                    parsed != null -> parsed.copy(album = album ?: parsed.album)
                    album != null -> TakeoutMeta(album = album)
                    else -> null
                }
                if (parsed != null) withSidecar++
                photos++
                if (companion != null) livePhotos++
                out.add(ImportPlanItem(entry.path, "photo", entry, payload, companion?.first, companion?.second, meta))
            }
            for ((entry, payload) in videoList) {
                if (entry.path in consumedVideos) continue
                val parsed = matchTakeoutSidecar(entry.path, metaByLowerPath, metaByDirTitle)
                val album = albumFromPath(entry.path)
                val meta = when {
                    parsed != null -> parsed.copy(album = album ?: parsed.album)
                    album != null -> TakeoutMeta(album = album)
                    else -> null
                }
                if (parsed != null) withSidecar++
                videos++
                out.add(ImportPlanItem(entry.path, "video", entry, payload, null, null, meta))
            }
        }
        return ImportPlan(out, photos, videos, livePhotos, withSidecar, skipped)
    }
}
