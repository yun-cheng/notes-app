package dev.notesapp.app

import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.ImageDecoder
import android.media.ExifInterface
import android.media.MediaMetadataRetriever
import android.net.Uri
import android.provider.MediaStore
import android.provider.OpenableColumns
import android.text.format.Formatter
import android.util.LruCache
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.PickVisualMediaRequest
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.runtime.Composable
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.platform.LocalContext
import androidx.core.content.FileProvider
import dev.notesapp.core.AttachmentSeal
import dev.notesapp.core.AttachmentSweep
import dev.notesapp.core.Doc
import dev.notesapp.core.PhotoCamera
import dev.notesapp.core.PhotoPlace
import dev.notesapp.core.PlaceStrip
import dev.notesapp.core.RawPreview
import dev.notesapp.core.ServerApi
import dev.notesapp.core.StoredAttachment
import dev.notesapp.core.str
import dev.notesapp.core.SyncEngine
import dev.notesapp.core.arr
import dev.notesapp.core.get
import dev.notesapp.core.j
import dev.notesapp.core.jarr
import dev.notesapp.core.jobj
import dev.notesapp.core.json
import dev.notesapp.core.with
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.serialization.Serializable
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.builtins.MapSerializer
import kotlinx.serialization.builtins.serializer
import kotlin.math.abs
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import java.io.ByteArrayOutputStream
import java.io.File
import java.util.UUID

/**
 * Photos and files on this device, as the web app's photo queue: each is kept here as the server keeps it (sealed, in
 * an encrypted vault), shown from here at once, and uploaded in the background until the server has it.
 */
object Attachments {
    /** One waiting to go up. */
    @Serializable
    data class Pending(
        val id: String, val vaultId: String, val mime: String, val sealed: Boolean = false, val fileName: String? = null,
        val width: Double? = null, val height: Double? = null, val duration: Double? = null,
        /** The account it's for; others wait until that account is open again. */
        val account: String? = null,
        /** True for full-res originals: removed from local disk cache once the server has them. */
        val dropAfterUpload: Boolean = false,
    )

    class AddError(message: String) : Exception(message)

    /** The largest file the server takes, the largest original photo, and the largest video. */
    const val MAX_FILE_BYTES = 25 * 1024 * 1024
    private const val MAX_ORIGINAL_BYTES = 200 * 1024 * 1024
    const val MAX_VIDEO_BYTES = 1024 * 1024 * 1024
    /** Bounds single-buffer reads from ContentResolver streams to prevent uncaught OOM crashes. */
    const val MAX_IN_MEMORY_IMAGE_BYTES = 100 * 1024 * 1024
    const val MAX_IN_MEMORY_VIDEO_BYTES = 256 * 1024 * 1024

    private lateinit var folder: File
    private lateinit var cache: File
    private val loading = mutableMapOf<String, CompletableDeferred<ByteArray?>>()
    private val queueLock = Any()
    private var uploading: kotlinx.coroutines.Job? = null
    private var again = false
    /** Monotonic generation bumped on every lock/evict/sign-out so in-flight decrypts/decodes never resurrect stale plaintext. */
    @Volatile private var cacheEpoch = 0L

    private class Refused(val wait: Long, val until: Long)

    /** Those the server wouldn't take, and when to try each again. A new start of the app tries them all. */
    private val refused = mutableMapOf<String, Refused>()

    fun init(context: Context) {
        folder = File(context.filesDir, "attachments").apply { mkdirs() }
        cache = context.cacheDir
    }

    private fun safeName(s: String, fallback: String = "file"): String =
        s.replace(Regex("[^A-Za-z0-9._-]"), "_").trim('.').take(120).ifEmpty { fallback }

    private fun file(id: String) = File(folder, safeName(id, "att"))
    private val queueFile get() = File(folder, "pending.json")

    /** What waits to go up: read from its file once, then kept in memory and written back atomically as it changes. */
    private var queue: List<Pending>? = null
    var pending: List<Pending>
        get() = synchronized(queueLock) {
            queue ?: runCatching { json.decodeFromString(ListSerializer(Pending.serializer()), queueFile.readText()) }.getOrDefault(emptyList()).also { queue = it }
        }
        set(v) { updatePending { v } }

    private fun updatePending(transform: (List<Pending>) -> List<Pending>): List<Pending> = synchronized(queueLock) {
        val cur = queue ?: runCatching { json.decodeFromString(ListSerializer(Pending.serializer()), queueFile.readText()) }.getOrDefault(emptyList())
        val next = transform(cur)
        queue = next
        queueFile.writeTextAtomic(json.encodeToString(ListSerializer(Pending.serializer()), next))
        next
    }

    /** Removes decrypted temp copies in `cache/open` (called on vault lock and sign-out). */
    fun clearOpenCache() {
        cacheEpoch++
        if (::cache.isInitialized) runCatching { File(cache, "open").deleteRecursively() }
    }

    /**
     * Atomically moves `cache/open` aside on the caller thread so subsequent file opens never race with deletion,
     * then deletes the moved directory off the main thread.
     */
    fun clearOpenCacheAsync(scope: kotlinx.coroutines.CoroutineScope) {
        cacheEpoch++
        if (!::cache.isInitialized) return
        val dir = File(cache, "open")
        if (!dir.exists()) return
        val trash = File(cache, "open-trash-${System.nanoTime()}")
        if (dir.renameTo(trash)) {
            scope.launch(Dispatchers.IO) { runCatching { trash.deleteRecursively() } }
        } else {
            scope.launch(Dispatchers.IO) { runCatching { dir.deleteRecursively() } }
        }
    }

    /** Clears decoded bitmaps from RAM (called on vault lock and account switches so sealed photos don't linger). */
    fun evictBitmaps() {
        cacheEpoch++
        bitmaps.evictAll()
    }

    /** Cancels any in-flight attachment upload loop (called on account switch/sign-out). */
    fun cancelUploads() {
        again = false
        uploading?.cancel()
        uploading = null
    }

    /** Clears in-memory & Compose-bound attachment caches on the main thread during sign-out teardown. */
    fun forgetMemory() {
        cacheEpoch++
        cancelUploads()
        bitmaps.evictAll()
        PhotoShapes.clear()
        VoicePlayback.reset()
        Transcriber.clear()
    }

    /** Deletes an account's stored attachment files and pending queue entries on disk (safe on `Dispatchers.IO`). */
    fun forgetDisk(accountId: String, ids: Set<String>) {
        val leaving = pending.filter { it.account == accountId }
        for (id in ids + leaving.map { it.id }) file(id).delete()
        updatePending { it.filter { item -> item.account != accountId } }
        clearOpenCache()
        clearStickerCache()
    }

    /** Deletes an account's photos and files from this device as it signs out, with any still waiting to go up. */
    fun forget(accountId: String, ids: Set<String>) {
        forgetDisk(accountId, ids)
        forgetMemory()
    }

    /** Drops photos just added that no entry ended up holding: from this device, and from what waits to go up. */
    suspend fun discard(nodes: List<JsonElement>) = withContext(kotlinx.coroutines.NonCancellable + Dispatchers.IO) {
        val ids = nodes.map { it["attrs"] }.flatMap { listOf(it["id"].str, it["original"]["id"].str, it["motion"]["id"].str) }.filterNotNull().toSet()
        if (ids.isEmpty()) return@withContext
        updatePending { it.filter { item -> item.id !in ids } }
        for (id in ids) file(id).delete()
    }

    /** The bytes as stored: from this device, or fetched once from the server. */
    private suspend fun stored(id: String, api: ServerApi): ByteArray? {
        val f = file(id)
        withContext(Dispatchers.IO) { if (f.exists()) f.readBytes() else null }?.let { return it }
        val (waiting, owner) = synchronized(loading) {
            val existing = loading[id]
            if (existing != null) existing to false
            else CompletableDeferred<ByteArray?>().also { loading[id] = it } to true
        }
        if (!owner) return waiting.await()
        return try {
            val data = runCatching { api.attachment(id) }.getOrNull()
            if (data != null) withContext(Dispatchers.IO) { f.writeBytes(data) }
            waiting.complete(data)
            data
        } finally {
            synchronized(loading) { loading.remove(id) }
            if (!waiting.isCompleted) waiting.complete(null)
        }
    }

    /** The photo's or file's own bytes: opened with its vault's key when sealed. Null while that key isn't open. */
    suspend fun data(id: String, model: AppModel): ByteArray? {
        val stored = stored(id, model.api) ?: return null
        // Where it was taken, put back for whoever added it.
        val patch = model.placePatches[id].orEmpty()
        val vault = AttachmentSeal.sealedVault(stored) ?: return PlaceStrip.restore(stored, patch)
        val key = model.repo.keyring.key(vault) ?: return null
        return withContext(Dispatchers.Default) { AttachmentSeal.open(stored, id, key)?.first?.let { PlaceStrip.restore(it, patch) } }
    }

    /** The bytes in a file of their own, with the name given, for a player or for opening in another app. */
    suspend fun fileFor(id: String, name: String, model: AppModel): File? {
        val epoch = cacheEpoch
        val data = data(id, model) ?: return null
        if (epoch != cacheEpoch) return null
        return withContext(Dispatchers.IO) {
            if (epoch != cacheEpoch) return@withContext null
            val dir = File(cache, "open/${safeName(id, "att")}").apply { mkdirs() }
            val out = File(dir, safeName(name, "file")).apply { writeBytes(data) }
            if (epoch != cacheEpoch) {
                runCatching { out.delete() }
                return@withContext null
            }
            out
        }
    }

    /** Opens a file in the app that reads it. */
    fun open(context: Context, file: File, mime: String?) {
        val uri = uriFor(context, file)
        val intent = Intent(Intent.ACTION_VIEW).setDataAndType(uri, mime ?: "*/*").addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
        runCatching { context.startActivity(Intent.createChooser(intent, file.name).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)) }
    }

    /** A copy of a file in Downloads, under its name, as the web's download. */
    suspend fun saveToDownloads(context: Context, file: File, name: String, mime: String?): Boolean = withContext(Dispatchers.IO) {
        runCatching {
            val values = android.content.ContentValues().apply {
                put(MediaStore.Downloads.DISPLAY_NAME, name.ifEmpty { file.name })
                put(MediaStore.Downloads.MIME_TYPE, mime ?: "application/octet-stream")
            }
            val resolver = context.contentResolver
            val uri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values) ?: return@runCatching false
            resolver.openOutputStream(uri)?.use { out -> file.inputStream().use { it.copyTo(out) } } ?: return@runCatching false
            true
        }.getOrDefault(false)
    }

    // Adding

    private data class Prepared(val data: ByteArray, val mime: String, val width: Double, val height: Double)

    /**
     * A photo shrunk as the web app's `prepare.ts` does: no edge over 2048 points, a JPEG at 0.85, except a small PNG,
     * GIF or WebP, which stays as it is. Camera RAW files extract their embedded JPEG preview first.
     */
    private fun prepare(raw: ByteArray, rawPreview: RawPreview.Extracted? = null): Prepared? {
        if (rawPreview != null) {
            val bitmap = decodeScaled(rawPreview.jpeg, 2048, software = true) ?: return null
            val orient = rawPreview.orientation
            val oriented = if (orient != null && !RawPreview.jpegHasOrientation(rawPreview.jpeg)) {
                applyExifOrientation(bitmap, orient)
            } else bitmap
            return try {
                Prepared(oriented.jpeg(85), "image/jpeg", oriented.width.toDouble(), oriented.height.toDouble())
            } finally {
                if (oriented !== bitmap && !oriented.isRecycled) oriented.recycle()
                if (!bitmap.isRecycled) bitmap.recycle()
            }
        }
        val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        BitmapFactory.decodeByteArray(raw, 0, raw.size, bounds)
        val mime = bounds.outMimeType ?: return null
        val w = bounds.outWidth.toDouble()
        val h = bounds.outHeight.toDouble()
        val maxKeepBytes = if (mime == "image/gif") 12_000_000 else 2_000_000
        if (mime in setOf("image/png", "image/gif", "image/webp") && raw.size < maxKeepBytes && maxOf(w, h) <= 2048) return Prepared(raw, mime, w, h)
        val bitmap = decodeScaled(raw, 2048, software = true) ?: return null
        return Prepared(bitmap.jpeg(85), "image/jpeg", bitmap.width.toDouble(), bitmap.height.toDouble())
    }

    private fun applyExifOrientation(bitmap: Bitmap, orientation: Int): Bitmap {
        val m = android.graphics.Matrix()
        when (orientation) {
            ExifInterface.ORIENTATION_FLIP_HORIZONTAL -> m.postScale(-1f, 1f)
            ExifInterface.ORIENTATION_ROTATE_180 -> m.postRotate(180f)
            ExifInterface.ORIENTATION_FLIP_VERTICAL -> m.postScale(1f, -1f)
            ExifInterface.ORIENTATION_TRANSPOSE -> { m.postRotate(90f); m.postScale(-1f, 1f) }
            ExifInterface.ORIENTATION_ROTATE_90 -> m.postRotate(90f)
            ExifInterface.ORIENTATION_TRANSVERSE -> { m.postRotate(270f); m.postScale(-1f, 1f) }
            ExifInterface.ORIENTATION_ROTATE_270 -> m.postRotate(270f)
            else -> return bitmap
        }
        return runCatching { Bitmap.createBitmap(bitmap, 0, 0, bitmap.width, bitmap.height, m, true) }.getOrDefault(bitmap)
    }

    /**
     * A picture decoded no bigger than `edge` pixels, turned the way its camera says it was held. `software` keeps it
     * in memory the app can read, to encode it again.
     */
    fun decodeScaled(data: ByteArray, edge: Int, software: Boolean = false): Bitmap? = runCatching {
        ImageDecoder.decodeBitmap(ImageDecoder.createSource(java.nio.ByteBuffer.wrap(data))) { decoder, info, _ ->
            val big = maxOf(info.size.width, info.size.height)
            if (big > edge) decoder.setTargetSize(maxOf(1, info.size.width * edge / big), maxOf(1, info.size.height * edge / big))
            if (software) decoder.allocator = ImageDecoder.ALLOCATOR_SOFTWARE
        }
    }.getOrNull()

    fun Bitmap.jpeg(quality: Int): ByteArray = ByteArrayOutputStream().also { compress(Bitmap.CompressFormat.JPEG, quality, it) }.toByteArray()

    /** Downscales an image to a compact <= 768px JPEG (~40–100 KB) for Workers AI vision indexing. */
    fun prepareVision(raw: ByteArray): ByteArray? {
        val bmp = decodeScaled(raw, 768, software = true) ?: return null
        return bmp.jpeg(78)
    }

    /**
     * Renders a non-destructive `PhotoEdit` (rotate, flipH, crop, brightness, contrast, saturation, warmth) from
     * source image bytes, capping the longest edge at `maxEdge`.
     */
    fun renderEditedPhoto(raw: ByteArray, edit: dev.notesapp.core.PhotoEdit, maxEdge: Int = 2048): Pair<ByteArray, Pair<Double, Double>>? {
        val src = decodeScaled(raw, maxOf(maxEdge, 2400), software = true) ?: return null
        var oriented = src
        var cropped = src
        var scaled = src
        var finalBmp = src
        try {
            val m = android.graphics.Matrix()
            edit.rotate?.let { m.postRotate(it.toFloat()) }
            if (edit.flipH) m.postScale(-1f, 1f)
            oriented = if (!m.isIdentity) Bitmap.createBitmap(src, 0, 0, src.width, src.height, m, true) else src
            val crop = edit.crop?.normalized()
            cropped = if (crop != null) {
                val cx = (crop.x * oriented.width).toInt().coerceIn(0, maxOf(0, oriented.width - 1))
                val cy = (crop.y * oriented.height).toInt().coerceIn(0, maxOf(0, oriented.height - 1))
                val cw = (crop.w * oriented.width).toInt().coerceIn(1, maxOf(1, oriented.width - cx))
                val ch = (crop.h * oriented.height).toInt().coerceIn(1, maxOf(1, oriented.height - cy))
                Bitmap.createBitmap(oriented, cx, cy, cw, ch)
            } else oriented
            val longest = maxOf(cropped.width, cropped.height)
            scaled = if (longest > maxEdge && longest > 0) {
                val s = maxEdge.toFloat() / longest
                Bitmap.createScaledBitmap(cropped, maxOf(1, (cropped.width * s).toInt()), maxOf(1, (cropped.height * s).toInt()), true)
            } else cropped
            finalBmp = if (edit.brightness != 0 || edit.contrast != 0 || edit.saturation != 0 || edit.warmth != 0) {
                val out = Bitmap.createBitmap(scaled.width, scaled.height, Bitmap.Config.ARGB_8888)
                val canvas = android.graphics.Canvas(out)
                val cm = android.graphics.ColorMatrix()
                if (edit.saturation != 0) {
                    val sat = android.graphics.ColorMatrix().apply { setSaturation((1f + edit.saturation * 0.01f).coerceAtLeast(0f)) }
                    cm.postConcat(sat)
                }
                val c = 1f + edit.contrast * 0.006f
                val t = (-0.5f * c + 0.5f) * 255f + edit.brightness * 1.4f
                val rScale = c * (1f + edit.warmth * 0.0025f)
                val bScale = c * (1f - edit.warmth * 0.0025f)
                cm.postConcat(
                    android.graphics.ColorMatrix(
                        floatArrayOf(
                            rScale, 0f, 0f, 0f, t,
                            0f, c, 0f, 0f, t,
                            0f, 0f, bScale, 0f, t,
                            0f, 0f, 0f, 1f, 0f,
                        ),
                    ),
                )
                val paint = android.graphics.Paint(android.graphics.Paint.ANTI_ALIAS_FLAG).apply {
                    colorFilter = android.graphics.ColorMatrixColorFilter(cm)
                }
                canvas.drawBitmap(scaled, 0f, 0f, paint)
                out
            } else scaled
            return finalBmp.jpeg(88) to (finalBmp.width.toDouble() to finalBmp.height.toDouble())
        } finally {
            setOf(src, oriented, cropped, scaled, finalBmp).forEach { if (!it.isRecycled) it.recycle() }
        }
    }

    /** The address another app opens one of this app's files by. */
    fun uriFor(context: Context, file: File): Uri = FileProvider.getUriForFile(context, context.packageName + ".files", file)

    private fun newId() = UUID.randomUUID().toString().lowercase()

    private data class ExtractedPhotoMeta(
        val taken: String? = null,
        val camera: PhotoCamera? = null,
        val place: PhotoPlace? = null,
        val origWidth: Int? = null,
        val origHeight: Int? = null,
        val origMime: String = "image/jpeg",
        val origExt: String = "jpg",
    )

    private fun parseRational(raw: String?): Double? {
        val s = raw?.trim()?.takeIf { it.isNotEmpty() } ?: return null
        s.toDoubleOrNull()?.let { return it.takeIf { d -> d.isFinite() && d > 0 } }
        val parts = s.split("/")
        if (parts.size == 2) {
            val a = parts[0].trim().toDoubleOrNull() ?: return null
            val b = parts[1].trim().toDoubleOrNull()?.takeIf { it != 0.0 } ?: return null
            val d = a / b
            return d.takeIf { it.isFinite() && it > 0 }
        }
        return null
    }

    /** EXIF orientations 5–8 (transpose, rotate 90, transverse, rotate 270) turn the picture on its side. */
    private fun swapsWidthAndHeight(orientation: Int?): Boolean = orientation != null && orientation in 5..8

    private val EXIF_DATE = Regex("""^(\d{4})[:\-](\d{2})[:\-](\d{2})[ T](\d{2}):(\d{2}):(\d{2})""")
    private val EXIF_OFFSET = Regex("""^([+-]\d{2}:\d{2}|Z)$""")

    private fun extractPhotoMeta(raw: ByteArray, fileName: String?, rawPreview: RawPreview.Extracted? = null): ExtractedPhotoMeta {
        val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        BitmapFactory.decodeByteArray(raw, 0, raw.size, bounds)
        val rawMimeDetected = RawPreview.rawMime(name = fileName, head = raw)
        val rawW = bounds.outWidth.takeIf { it > 0 } ?: rawPreview?.sourceWidth
        val rawH = bounds.outHeight.takeIf { it > 0 } ?: rawPreview?.sourceHeight
        val origMime = rawMimeDetected ?: bounds.outMimeType ?: "image/jpeg"
        val origExt = when {
            fileName?.contains('.') == true -> fileName.substringAfterLast('.').lowercase().takeIf { it.length in 1..5 } ?: "jpg"
            // `image/x-adobe-dng` -> `dng`.
            rawMimeDetected != null -> rawMimeDetected.substringAfterLast('-').takeIf { it.length in 1..5 } ?: "raw"
            origMime == "image/png" -> "png"
            origMime == "image/webp" -> "webp"
            origMime == "image/heic" || origMime == "image/heif" -> "heic"
            origMime == "image/gif" -> "gif"
            else -> "jpg"
        }
        var taken: String? = null
        var camera: PhotoCamera? = null
        var place: PhotoPlace? = null
        var ow = rawW
        var oh = rawH
        // Set once an orientation has been read, so a RAW's preview can't turn the size a second time.
        var orientationKnown = false
        fun applyOrientation(orientation: Int) {
            if (swapsWidthAndHeight(orientation)) ow = oh.also { oh = ow }
            orientationKnown = true
        }
        fun readExif(source: ByteArray) {
            runCatching {
                val exif = ExifInterface(source.inputStream())
                if (!orientationKnown) {
                    val orient = exif.getAttributeInt(ExifInterface.TAG_ORIENTATION, ExifInterface.ORIENTATION_UNDEFINED)
                    if (orient != ExifInterface.ORIENTATION_UNDEFINED && orient != ExifInterface.ORIENTATION_NORMAL) applyOrientation(orient)
                }
                if (taken == null) {
                    val rawDate = exif.getAttribute(ExifInterface.TAG_DATETIME_ORIGINAL)
                        ?: exif.getAttribute(ExifInterface.TAG_DATETIME_DIGITIZED)
                        ?: exif.getAttribute(ExifInterface.TAG_DATETIME)
                    val rawOffset = exif.getAttribute(ExifInterface.TAG_OFFSET_TIME_ORIGINAL)
                        ?: exif.getAttribute(ExifInterface.TAG_OFFSET_TIME_DIGITIZED)
                        ?: exif.getAttribute(ExifInterface.TAG_OFFSET_TIME)
                    val m = rawDate?.let { EXIF_DATE.find(it.trim()) }
                    if (m != null) {
                        val off = rawOffset?.trim()?.takeIf { EXIF_OFFSET.matches(it) } ?: ""
                        taken = "${m.groupValues[1]}-${m.groupValues[2]}-${m.groupValues[3]}T${m.groupValues[4]}:${m.groupValues[5]}:${m.groupValues[6]}$off"
                    }
                }
                if (camera == null) {
                    val iso = (exif.getAttribute("PhotographicSensitivity") ?: exif.getAttribute("ISOSpeedRatings"))?.trim()?.toIntOrNull()?.takeIf { it > 0 }
                    val focal35 = exif.getAttribute(ExifInterface.TAG_FOCAL_LENGTH_IN_35MM_FILM)?.trim()?.toIntOrNull()?.takeIf { it > 0 }
                    val cam = PhotoCamera(
                        make = exif.getAttribute(ExifInterface.TAG_MAKE)?.trim()?.takeIf { it.isNotEmpty() },
                        model = exif.getAttribute(ExifInterface.TAG_MODEL)?.trim()?.takeIf { it.isNotEmpty() },
                        lens = exif.getAttribute("LensModel")?.trim()?.takeIf { it.isNotEmpty() },
                        f = parseRational(exif.getAttribute(ExifInterface.TAG_F_NUMBER)),
                        exposure = parseRational(exif.getAttribute(ExifInterface.TAG_EXPOSURE_TIME)),
                        iso = iso,
                        focal = parseRational(exif.getAttribute(ExifInterface.TAG_FOCAL_LENGTH)),
                        focal35 = focal35,
                    )
                    if (!cam.isEmpty) camera = cam
                }
                if (place == null) {
                    val ll = FloatArray(2)
                    @Suppress("DEPRECATION")
                    if (exif.getLatLong(ll)) {
                        val lat = ll[0].toDouble()
                        val lng = ll[1].toDouble()
                        if (lat.isFinite() && lng.isFinite() && abs(lat) <= 90.0 && abs(lng) <= 180.0 && !(lat == 0.0 && lng == 0.0)) {
                            place = PhotoPlace(lat, lng)
                        }
                    }
                }
            }
        }
        readExif(raw)
        if (rawPreview != null) {
            rawPreview.orientation?.let { if (!orientationKnown) applyOrientation(it) }
            if (taken == null || camera == null || place == null) readExif(rawPreview.jpeg)
        }
        return ExtractedPhotoMeta(taken, camera, place, ow, oh, origMime, origExt)
    }

    private fun cameraJson(c: PhotoCamera): JsonObject {
        val m = mutableMapOf<String, JsonElement>()
        c.make?.let { m["make"] = j(it) }
        c.model?.let { m["model"] = j(it) }
        c.lens?.let { m["lens"] = j(it) }
        c.f?.let { m["f"] = j(it) }
        c.exposure?.let { m["exposure"] = j(it) }
        c.iso?.let { m["iso"] = j(it) }
        c.focal?.let { m["focal"] = j(it) }
        c.focal35?.let { m["focal35"] = j(it) }
        return JsonObject(m)
    }

    suspend fun probeDuration(data: ByteArray, ext: String = ""): Double? = withContext(Dispatchers.IO) {
        val suffix = if (ext.isNotEmpty()) ".$ext" else ""
        val f = File(cache, "probe-${newId()}$suffix")
        val r = MediaMetadataRetriever()
        try {
            f.writeBytes(data)
            r.setDataSource(f.path)
            r.extractMetadata(MediaMetadataRetriever.METADATA_KEY_DURATION)?.toDoubleOrNull()?.div(1000.0)?.takeIf { it.isFinite() && it > 0.0 }
        } catch (_: Exception) {
            null
        } finally {
            runCatching { r.release() }
            f.delete()
        }
    }

    private suspend fun videoDuration(data: ByteArray): Double? = probeDuration(data)

    /**
     * Keeps a photo for an entry in `vaultId` and queues its upload (plus its full-res original when different, up to 200 MB,
     * and any embedded Android Motion Photo MP4 or paired Apple Live Photo clip under `PhotoMeta.motionId(id)`).
     * Returns the photo node with EXIF `taken`, `camera`, `original`, and `motion` attributes. Where it was taken is taken
     * out of a photo kept as it is, and, sealed for a space that doesn't share it, of its original and clip (`PlaceStrip`);
     * `onPatch` gets what was taken out of the photo itself when the ID was given, as its place is then the caller's.
     */
    suspend fun addPhoto(
        raw: ByteArray,
        vaultId: String,
        model: AppModel,
        given: String? = null,
        seal: Boolean? = null,
        fileName: String? = null,
        keepOriginal: Boolean = true,
        skipVision: Boolean = false,
        motionVideo: Pair<ByteArray, String>? = null,
        onPatch: (dev.notesapp.core.PlacePatch) -> Unit = {},
    ): JsonElement {
        val isCompanion = given != null && (given.endsWith("-poster") || given.endsWith("-orig") || given.endsWith("-motion") || given.endsWith("-edited"))
        val needMotionExtract = !isCompanion && motionVideo == null
        val (prepared, meta, embeddedMotion) = withContext(Dispatchers.Default) {
            val rawDetected = RawPreview.rawMime(name = fileName, head = raw) != null
            var effectivePreview = if (rawDetected) RawPreview.extract(raw) else null
            var prep = prepare(raw, effectivePreview)
            if (prep == null && !rawDetected) {
                effectivePreview = RawPreview.extract(raw)
                if (effectivePreview != null) prep = prepare(raw, effectivePreview)
            }
            val photoMeta = extractPhotoMeta(raw, fileName, effectivePreview)
            val motion = if (needMotionExtract && !rawDetected && effectivePreview == null) dev.notesapp.core.MotionPhoto.extractMotionVideo(raw) else null
            Triple(prep, photoMeta, motion)
        }
        if (prepared == null) throw AddError("That isn't a picture this app can read.")
        val id = given ?: newId()
        val asIs = raw.contentEquals(prepared.data)
        val hides = hidesPlaces(vaultId, model, seal)
        val patches = mutableMapOf<String, dev.notesapp.core.PlacePatch>()
        val photo = if (!asIs) prepared else {
            val clean = withContext(Dispatchers.Default) { PlaceStrip.photo(raw) }
                ?: throw AddError("This photo says where it was taken, and that couldn’t be taken out of it, so it wasn’t added.")
            patches[id] = clean.patch
            onPatch(clean.patch)
            prepared.copy(data = clean.data)
        }
        keep(id, photo.data, vaultId, model, seal, Pending(id, vaultId, photo.mime, width = photo.width, height = photo.height))

        val attrs = mutableMapOf<String, JsonElement>("id" to j(id))
        if (photo.width > 0 && photo.height > 0) {
            attrs["width"] = j(photo.width)
            attrs["height"] = j(photo.height)
        }
        meta.taken?.let { attrs["taken"] = j(it) }
        meta.camera?.let { attrs["camera"] = cameraJson(it) }
        if (!isCompanion && !skipVision) model.enqueuePhotoVision(id, vaultId, photo.data)

        // One whose place can't be taken out isn't kept: the photo shown is.
        val original = when {
            !keepOriginal || isCompanion || raw.size > MAX_ORIGINAL_BYTES || asIs -> null
            hides -> withContext(Dispatchers.Default) { PlaceStrip.photo(raw, strict = true) }
            else -> PlaceStrip.Clean(raw, emptyList())
        }
        if (original != null) {
            val origId = dev.notesapp.core.PhotoMeta.originalId(id)
            val origName = fileName?.takeIf { it.isNotBlank() } ?: "Photo.${meta.origExt}"
            val kept = runCatching {
                keep(
                    origId, original.data, vaultId, model, seal,
                    Pending(
                        origId, vaultId, meta.origMime, fileName = origName,
                        width = meta.origWidth?.toDouble(), height = meta.origHeight?.toDouble(),
                        dropAfterUpload = true,
                    ),
                )
            }
            val origObj = mutableMapOf<String, JsonElement>(
                "id" to j(origId),
                "name" to j(origName),
                "mime" to j(meta.origMime),
                "size" to j(raw.size.toLong()),
            )
            meta.origWidth?.let { origObj["width"] = j(it) }
            meta.origHeight?.let { origObj["height"] = j(it) }
            if (kept.isSuccess) {
                attrs["original"] = JsonObject(origObj)
                patches[origId] = original.patch
            }
        }

        val motionSource: Pair<ByteArray, String>? = motionVideo ?: embeddedMotion?.let { it to "video/mp4" }
        if ((!isCompanion || motionVideo != null) && motionSource != null && motionSource.first.isNotEmpty() && motionSource.first.size <= MAX_VIDEO_BYTES) {
            val (motionBytes, motionMime) = motionSource
            val motionId = dev.notesapp.core.PhotoMeta.motionId(id)
            val isStickerAnim = motionMime == dev.notesapp.core.StickerFile.MIME
            val ext = when {
                isStickerAnim -> "tgs"
                motionMime == "video/quicktime" -> "mov"
                else -> "mp4"
            }
            val dur = if (isStickerAnim) null else videoDuration(motionBytes)
            val clip = if (isStickerAnim) PlaceStrip.Clean(motionBytes, emptyList()) else withoutPlace(motionBytes, hides)
            val kept = runCatching {
                keep(
                    motionId, clip.data, vaultId, model, seal,
                    Pending(
                        motionId, vaultId, motionMime, fileName = "motion.$ext",
                        duration = dur, dropAfterUpload = !isStickerAnim,
                    ),
                )
            }
            val motionObj = mutableMapOf<String, JsonElement>(
                "id" to j(motionId),
                "mime" to j(motionMime),
                "size" to j(motionBytes.size.toLong()),
            )
            dur?.let { motionObj["duration"] = j(it) }
            if (kept.isSuccess) {
                attrs["motion"] = JsonObject(motionObj)
                patches[motionId] = clip.patch
            }
        }
        if (!isCompanion && !skipVision) model.putPhotoPlace(id, vaultId, meta.place, patches)
        return jobj("type" to j("photo"), "attrs" to JsonObject(attrs))
    }

    /**
     * Whether what's sealed for the space has where it was taken taken out first: everyone in it gets the same file, so
     * unless it shares photo locations.
     */
    fun hidesPlaces(vaultId: String, model: AppModel, seal: Boolean? = null): Boolean {
        val vault = model.vault(vaultId)
        return (seal ?: (vault?.isEncrypted == true)) && vault?.chat?.sharePlaces != true
    }

    /** A video or clip without where it was shot, when `hides`. */
    suspend fun withoutPlace(video: ByteArray, hides: Boolean): PlaceStrip.Clean =
        (if (hides) withContext(Dispatchers.Default) { PlaceStrip.video(video) } else null) ?: PlaceStrip.Clean(video, emptyList())

    /** Keeps a raw attachment copy under an explicit ID (used for re-sealing originals/motion/edited renders). */
    suspend fun keepRawAttachment(
        data: ByteArray,
        id: String,
        name: String?,
        mime: String,
        vaultId: String,
        model: AppModel,
        seal: Boolean?,
        dropAfterUpload: Boolean = false,
    ) {
        keep(id, data, vaultId, model, seal, Pending(id, vaultId, mime, fileName = name, dropAfterUpload = dropAfterUpload))
    }

    private data class VideoFacts(
        val poster: ByteArray?,
        val width: Double?,
        val height: Double?,
        val duration: Double?,
        val taken: String? = null,
        val place: PhotoPlace? = null,
    )

    /** A video's still, size, length, creation date (`taken`), and ISO 6709 location, as the web app's `video.ts` finds them when added. */
    private suspend fun videoFacts(data: ByteArray): VideoFacts = withContext(Dispatchers.IO) {
        val f = File(cache, "video-${newId()}")
        f.writeBytes(data)
        val r = MediaMetadataRetriever()
        try {
            r.setDataSource(f.path)
            val duration = r.extractMetadata(MediaMetadataRetriever.METADATA_KEY_DURATION)?.toDoubleOrNull()?.div(1000)
            var w = r.extractMetadata(MediaMetadataRetriever.METADATA_KEY_VIDEO_WIDTH)?.toDoubleOrNull()
            var h = r.extractMetadata(MediaMetadataRetriever.METADATA_KEY_VIDEO_HEIGHT)?.toDoubleOrNull()
            val rotation = r.extractMetadata(MediaMetadataRetriever.METADATA_KEY_VIDEO_ROTATION)?.toIntOrNull() ?: 0
            if (rotation == 90 || rotation == 270) { val t = w; w = h; h = t }
            val rawDate = r.extractMetadata(MediaMetadataRetriever.METADATA_KEY_DATE)
            val taken = rawDate?.trim()?.let { s ->
                // Formats like 20240503T142210.000Z or 2024-05-03T14:22:10Z
                val compact = Regex("""^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})""").find(s)
                if (compact != null) {
                    "${compact.groupValues[1]}-${compact.groupValues[2]}-${compact.groupValues[3]}T${compact.groupValues[4]}:${compact.groupValues[5]}:${compact.groupValues[6]}Z"
                } else {
                    Regex("""^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}([+-]\d{2}:\d{2}|Z)?)""").find(s)?.groupValues?.get(1)
                }
            }?.takeIf { !it.startsWith("1904") && !it.startsWith("1970") }
            val place = r.extractMetadata(MediaMetadataRetriever.METADATA_KEY_LOCATION)?.let { PhotoPlace.parseISO6709(it) }
            val frame = r.getFrameAtTime((minOf(0.5, (duration ?: 0.0) / 2) * 1_000_000).toLong(), MediaMetadataRetriever.OPTION_CLOSEST_SYNC)
            val poster = frame?.let { b ->
                val scale = minOf(1.0, 1280.0 / maxOf(b.width, b.height))
                val s = if (scale < 1) Bitmap.createScaledBitmap(b, maxOf(1, (b.width * scale).toInt()), maxOf(1, (b.height * scale).toInt()), true) else b
                try {
                    s.jpeg(82)
                } finally {
                    if (s !== b && !s.isRecycled) s.recycle()
                    if (!b.isRecycled) b.recycle()
                }
            }
            VideoFacts(poster, w, h, duration?.takeIf { it.isFinite() && it > 0 }, taken, place)
        } catch (_: Exception) {
            VideoFacts(null, null, null, null, null, null)
        } finally {
            r.release()
            f.delete()
        }
    }

    /** Keeps a video with its still beside it, as a photo under the video's ID plus `-poster`. */
    suspend fun addVideo(data: ByteArray, name: String, mime: String, vaultId: String, model: AppModel, given: String? = null, skipVision: Boolean = false): JsonElement {
        val facts = videoFacts(data)
        val id = given ?: newId()
        var extra = jobj()
        facts.poster?.let { p -> runCatching { addPhoto(p, vaultId, model, Doc.posterId(id), keepOriginal = false, skipVision = skipVision) }.getOrNull()?.let { extra = extra.with("poster", it["attrs"]["id"]) } }
        facts.width?.let { extra = extra.with("width", j(it)) }
        facts.height?.let { extra = extra.with("height", j(it)) }
        facts.taken?.let { extra = extra.with("taken", j(it)) }
        val video = withoutPlace(data, hidesPlaces(vaultId, model))
        if (!skipVision) {
            model.putPhotoPlace(id, vaultId, facts.place, mapOf(id to video.patch))
            facts.poster?.let { model.enqueuePhotoVision(id, vaultId, it) }
        }
        return addFile(video.data, name, mime, vaultId, model, facts.duration, extra, id)
    }

    /** Keeps a file (a video, a sound, a PDF, anything) and queues its upload. Returns the file node. */
    suspend fun addFile(
        data: ByteArray, name: String, mime: String, vaultId: String, model: AppModel,
        duration: Double? = null, extra: JsonObject = jobj(), given: String? = null, seal: Boolean? = null,
    ): JsonElement {
        val video = mime.startsWith("video/")
        val limit = if (video) MAX_VIDEO_BYTES else MAX_FILE_BYTES
        if (data.size > limit) throw AddError("$name is ${size(data.size.toLong())}. ${if (video) "Videos" else "Files"} can be up to ${size(limit.toLong())}.")
        val id = given ?: newId()
        // A video attached as a file says where it was shot too: taken out of `data` in place.
        if (given == null && video) model.putPhotoPlace(id, vaultId, null, mapOf(id to withoutPlace(data, hidesPlaces(vaultId, model, seal)).patch))
        keep(id, data, vaultId, model, seal, Pending(id, vaultId, mime, fileName = name, duration = duration))
        return Doc.fileNode(id, name, mime, data.size.toLong(), duration = duration, extra = extra)
    }

    fun size(bytes: Long): String = Formatter.formatShortFileSize(null, bytes).ifEmpty { "$bytes B" }

    /** Seals it if it's to be sealed and writes it here, both off the main thread (a video can be large). */
    private suspend fun keep(id: String, data: ByteArray, vaultId: String, model: AppModel, seal: Boolean?, pendingItem: Pending) {
        var item = pendingItem.copy(account = model.accountId)
        var key: ByteArray? = null
        if (seal ?: (model.vault(vaultId)?.isEncrypted == true)) {
            key = model.repo.keyring.key(vaultId) ?: throw AddError("Open the space first.")
            item = item.copy(sealed = true)
        }
        val facts = AttachmentSeal.Facts(item.mime, data.size, item.fileName, item.width, item.height, item.duration)
        val f = file(id)
        withContext(Dispatchers.Default) {
            val stored = key?.let { AttachmentSeal.seal(data, id, vaultId, it, facts) } ?: data
            withContext(Dispatchers.IO) { f.writeBytes(stored) }
        }
        withContext(Dispatchers.IO) { updatePending { it + item } }
        model.uploads = model.uploads.copy(waiting = waiting(model))
        model.scope.launch { upload(model) }
    }

    /**
     * Sends what's waiting, as the web app's `upload`. Asked while it's sending, it goes over the list once more after,
     * for what was added meanwhile; every caller waits for the end.
     */
    suspend fun upload(model: AppModel) {
        again = true
        // Started only once it's noted, as it may run to its end at once.
        val job = uploading?.takeIf { !it.isCompleted } ?: model.scope.launch(start = kotlinx.coroutines.CoroutineStart.LAZY) {
            while (again) {
                again = false
                uploadOnce(model)
            }
            uploading = null
        }.also { uploading = it }
        job.join()
    }

    /**
     * One at a time, oldest first. One the server refuses or fails on stays, original and all, to be tried again, and the
     * rest go on. A space whose owner hasn't connected Google Drive holds up only its own; what would stop the rest too
     * (offline, signed out) ends it.
     */
    private suspend fun uploadOnce(model: AppModel) {
        val expectedAccount = model.accountId
        if (expectedAccount.isEmpty()) return
        val noDrive = mutableSetOf<String>()
        val problem = sendAll(model, expectedAccount, noDrive)
        if (model.accountId != expectedAccount) return
        val left = waiting(model)
        val why = if (noDrive.isNotEmpty() && (problem == null || problem == UploadState.Problem.failed)) UploadState.Problem.needsDrive else problem
        model.uploads = UploadState(left, why.takeIf { left > 0 }, noDrive)
    }

    /** The pass itself: returns why some were left, adding the spaces without a Drive to `noDrive`. */
    private suspend fun sendAll(model: AppModel, expectedAccount: String, noDrive: MutableSet<String>): UploadState.Problem? {
        val apiClient = model.api
        var problem: UploadState.Problem? = null
        for (item in pending) {
            if (model.account == null || model.accountId != expectedAccount) return problem
            if (item.account != null && item.account != expectedAccount) continue
            if (item.vaultId in noDrive) continue
            if ((refused[item.id]?.until ?: 0) > System.currentTimeMillis()) { problem = UploadState.Problem.failed; continue }
            val f = file(item.id)
            val exists = withContext(Dispatchers.IO) { f.exists() }
            if (!exists) { withContext(Dispatchers.IO) { updatePending { it.filter { p -> p.id != item.id } } }; continue }
            var activeItem = item
            val needsSealing = !activeItem.sealed &&
                (model.repo.keyring.isEncrypted(activeItem.vaultId) || model.vault(activeItem.vaultId)?.isEncrypted == true)
            if (needsSealing) {
                val vaultKey = model.repo.keyring.key(activeItem.vaultId) ?: continue
                val sealedOk = try {
                    val raw = withContext(Dispatchers.IO) { f.readBytes() }
                    if (model.accountId != expectedAccount || activeItem.vaultId in model.lockedVaults) return problem
                    // Guard against double-sealing if a prior pass renamed the sealed file before persisting pending.json.
                    val alreadySealed = AttachmentSeal.sealedVault(raw) != null
                    if (alreadySealed) {
                        withContext(Dispatchers.IO) {
                            if (model.accountId != expectedAccount || !f.exists()) return@withContext
                            val nextItem = activeItem.copy(sealed = true)
                            updatePending { list -> list.map { if (it.id == activeItem.id) nextItem else it } }
                            activeItem = nextItem
                        }
                        if (model.accountId != expectedAccount) return problem
                        activeItem.sealed
                    } else {
                        val cleaned = if (activeItem.mime.startsWith("video/")) {
                            withoutPlace(raw, hidesPlaces(activeItem.vaultId, model, true)).data
                        } else raw
                        val facts = AttachmentSeal.Facts(activeItem.mime, cleaned.size, activeItem.fileName, activeItem.width, activeItem.height, activeItem.duration)
                        val sealedBytes = withContext(Dispatchers.Default) {
                            AttachmentSeal.seal(cleaned, activeItem.id, activeItem.vaultId, vaultKey, facts)
                        }
                        if (model.accountId != expectedAccount || activeItem.vaultId in model.lockedVaults) return problem
                        val wrote = withContext(Dispatchers.IO) {
                            // Re-check account/file existence right before writing so sign-out cannot resurrect a deleted file.
                            if (model.accountId != expectedAccount || activeItem.vaultId in model.lockedVaults || !f.exists()) {
                                return@withContext false
                            }
                            val tmp = File(f.parentFile, "${f.name}.seal.tmp")
                            try {
                                tmp.writeBytes(sealedBytes)
                                if (!tmp.renameTo(f)) {
                                    f.writeBytes(sealedBytes)
                                }
                            } finally {
                                if (tmp.exists()) runCatching { tmp.delete() }
                            }
                            val nextItem = activeItem.copy(sealed = true)
                            updatePending { list -> list.map { if (it.id == activeItem.id) nextItem else it } }
                            activeItem = nextItem
                            true
                        }
                        wrote
                    }
                } catch (e: kotlinx.coroutines.CancellationException) {
                    throw e
                } catch (_: Exception) {
                    false
                }
                if (!sealedOk) continue
            }
            val result = try {
                val data = withContext(Dispatchers.IO) { f.readBytes() }
                if (model.accountId != expectedAccount) return problem
                apiClient.upload(activeItem.id, data, if (activeItem.sealed) "application/octet-stream" else activeItem.mime, activeItem.vaultId, activeItem.sealed, activeItem.fileName, activeItem.width, activeItem.height, activeItem.duration)
            } catch (e: kotlinx.coroutines.CancellationException) {
                throw e
            } catch (_: dev.notesapp.core.ApiError.Status) {
                ServerApi.UploadResult.Rejected
            } catch (_: dev.notesapp.core.ApiError.SignedOut) {
                return UploadState.Problem.signedOut
            } catch (_: Exception) {
                return UploadState.Problem.offline
            }
            if (model.accountId != expectedAccount) return problem
            when (result) {
                ServerApi.UploadResult.Ok -> {
                    refused.remove(item.id)
                    withContext(Dispatchers.IO) { updatePending { it.filter { p -> p.id != item.id } } }
                    model.uploads = model.uploads.copy(waiting = waiting(model))
                    if (item.dropAfterUpload) withContext(Dispatchers.IO) { f.delete() }
                }
                // Its space may not be on the server yet. Half a minute, then twice as long each time, up to an hour: a
                // photo that can't go up isn't sent every minute over a phone's connection.
                ServerApi.UploadResult.Rejected -> {
                    problem = UploadState.Problem.failed
                    val wait = minOf((refused[item.id]?.wait ?: 15_000) * 2, 3_600_000)
                    refused[item.id] = Refused(wait, System.currentTimeMillis() + wait)
                }
                // Kept here until Google Drive is connected; shown from this device meanwhile.
                ServerApi.UploadResult.NeedsDrive -> noDrive += item.vaultId
                ServerApi.UploadResult.NotConfigured -> return UploadState.Problem.notConfigured
            }
        }
        return problem
    }

    /** How many of this account's wait to go up. */
    private fun waiting(model: AppModel) = pending.count { it.account == null || it.account == model.accountId }

    /**
     * Says what was just added to a space stays on this device when it can't go up, as the web's `useKeptHere`: what
     * waits in another space doesn't count, and only the space's owner, whose Google Drive it needs, gets the way to
     * Settings. `sent` is for photos and files that are entries already: while the message that said so still shows,
     * this takes its place and keeps its Undo. Later, Undo could take back something else. Returns
     * whether it said so.
     */
    suspend fun tellKept(nodes: List<JsonElement>, vaultId: String, model: AppModel, sent: Boolean = false): Boolean {
        if (nodes.isEmpty()) return false
        val said = model.toast
        upload(model)
        val undo = sent && said?.undo == true && model.toast == said
        val one = nodes.size == 1
        val kinds = nodes.map { node ->
            val mime = node["attrs"]["mime"].str.orEmpty()
            when {
                node["type"].str != "file" -> "photo"
                mime.startsWith("video/") -> "video"
                mime.startsWith("audio/") -> "voice message"
                else -> "file"
            }
        }.distinct()
        val what = if (sent) "" else " ${kinds.singleOrNull() ?: "attachment"}${if (one) "" else "s"}"
        val these = if (one) "This$what stays" else "These$what stay"
        if (vaultId in model.uploads.noDrive) {
            val mine = model.vault(vaultId)?.isOwner ?: true
            model.toast = Toast("$these on this device until ${if (mine) "Google Drive is connected" else "the space's owner connects Google Drive"}.", undo = undo, settings = mine)
        } else if (model.uploads.problem == UploadState.Problem.notConfigured) {
            model.say("$these on this device for now: storage isn't set up on the server yet.", undoable = undo)
        } else {
            return false
        }
        return true
    }

    // Pictures to show

    private val bitmaps = object : LruCache<String, Bitmap>(48 * 1024 * 1024) {
        override fun sizeOf(key: String, value: Bitmap) = value.byteCount
    }

    private val decoding = mutableMapOf<String, CompletableDeferred<Bitmap?>>()

    /** A photo decoded no bigger than `edge` pixels, kept a while. Two asking for the same one at once share it. */
    suspend fun bitmap(id: String, model: AppModel, edge: Int): Bitmap? {
        val key = "$id@$edge"
        bitmaps.get(key)?.let { return it }
        val (waiting, owner) = synchronized(decoding) {
            val existing = decoding[key]
            if (existing != null) existing to false
            else CompletableDeferred<Bitmap?>().also { decoding[key] = it } to true
        }
        if (!owner) return waiting.await()
        try {
            return decode(id, model, edge, key).also { waiting.complete(it) }
        } finally {
            synchronized(decoding) { decoding.remove(key) }
            if (!waiting.isCompleted) waiting.complete(null)
        }
    }

    private suspend fun decode(id: String, model: AppModel, edge: Int, key: String): Bitmap? {
        val epoch = cacheEpoch
        val data = data(id, model) ?: return null
        if (epoch != cacheEpoch) return null
        val b = withContext(Dispatchers.Default) { decodeScaled(data, edge) } ?: return null
        if (epoch != cacheEpoch) {
            runCatching { b.recycle() }
            return null
        }
        bitmaps.put(key, b)
        return b
    }
}

private data class ReadUriPayload(val name: String, val mime: String, val isRawPhoto: Boolean, val data: ByteArray)

/** Photos, videos and files picked to add, read and kept for the vault they're going into. */
class Pickers(val photos: () -> Unit, val files: () -> Unit, val addUris: (List<Uri>) -> Unit)

@Composable
fun rememberAttachmentPickers(vaultId: String, add: (JsonElement) -> Unit): Pickers {
    val model = LocalModel.current
    val context = LocalContext.current
    // In the order picked, and what can't go up said once for all of them.
    fun read(uris: List<Uri>) {
        model.scope.launch {
            val added = mutableListOf<JsonElement>()
            for (uri in uris) try {
                val (name, mime, isRawPhoto, data) = withContext(Dispatchers.IO) {
                    val resolver = context.contentResolver
                    val displayName = resolver.query(uri, null, null, null, null)?.use { c ->
                        val i = c.getColumnIndex(OpenableColumns.DISPLAY_NAME)
                        if (i >= 0 && c.moveToFirst()) c.getString(i) else null
                    } ?: "File"
                    val resolvedMime = resolveUriMime(context, uri, displayName)
                    // Too big is said before reading it all into memory.
                    val size = resolver.query(uri, arrayOf(OpenableColumns.SIZE), null, null, null)?.use { c ->
                        if (c.moveToFirst() && !c.isNull(0)) c.getLong(0) else null
                    }
                    val rawPhoto = RawPreview.isRawMimeOrName(resolvedMime, displayName)
                    val isVideo = resolvedMime.startsWith("video/")
                    val isImage = (resolvedMime.startsWith("image/") && resolvedMime != "image/svg+xml") || rawPhoto
                    val readCap = when {
                        isVideo -> Attachments.MAX_IN_MEMORY_VIDEO_BYTES
                        isImage -> Attachments.MAX_IN_MEMORY_IMAGE_BYTES
                        else -> Attachments.MAX_FILE_BYTES
                    }
                    if (size != null && size > readCap) {
                        val kind = when {
                            isVideo -> "Videos"
                            isImage -> "Photos"
                            else -> "Files"
                        }
                        throw Attachments.AddError("$displayName is ${Attachments.size(size)}. $kind can be up to ${Attachments.size(readCap.toLong())}.")
                    }
                    val stream = resolver.openInputStream(uri) ?: throw Attachments.AddError("That file can't be read.")
                    val bytes = stream.use { it.readBounded(readCap) }
                        ?: throw Attachments.AddError("$displayName is too large to attach on this device (max ${Attachments.size(readCap.toLong())}).")
                    ReadUriPayload(displayName, resolvedMime, rawPhoto, bytes)
                }
                val node = when {
                    mime.startsWith("video/") -> Attachments.addVideo(data, name, mime, vaultId, model)
                    (mime.startsWith("image/") && mime != "image/svg+xml") || isRawPhoto -> Attachments.addPhoto(data, vaultId, model, fileName = name)
                    else -> Attachments.addFile(data, name, mime, vaultId, model)
                }
                add(node)
                added += node
            } catch (e: Exception) {
                model.say(e.message ?: "That couldn't be added.")
            }
            Attachments.tellKept(added, vaultId, model)
        }
    }
    val photos = rememberLauncherForActivityResult(ActivityResultContracts.PickMultipleVisualMedia()) { uris -> read(uris) }
    val files = rememberLauncherForActivityResult(ActivityResultContracts.OpenMultipleDocuments()) { uris -> read(uris) }
    return Pickers(
        { photos.launch(PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageAndVideo)) },
        { files.launch(arrayOf("*/*")) },
        ::read,
    )
}

/**
 * Sends photos and files no entry holds to the Trash, brings back those held again, and deletes for good those 30
 * days in it, as the web app's `AttachmentKeeper`: after a sync that left nothing waiting, every ten minutes.
 */
object AttachmentKeeper {
    val trash = mutableStateOf<List<StoredAttachment>>(emptyList())
    private var last = 0L
    private var running = false
    private val holdersSer = MapSerializer(String.serializer(), AttachmentSweep.Holder.serializer())

    suspend fun sweep(model: AppModel, now: Boolean = false) {
        val s = model.syncStatus
        if (running || (!now && System.currentTimeMillis() - last < 600_000) || model.sync == null || s.state != SyncEngine.State.idle || s.pending > 0 || s.lastSyncedAt == null) return
        running = true
        try {
            last = System.currentTimeMillis()
            val api = model.api
            val stored = runCatching { api.attachments() }.getOrNull() ?: return
            val holders = model.repo.metaString("attachmentHolders")?.let { runCatching { json.decodeFromString(holdersSer, it) }.getOrNull() } ?: emptyMap()
            // Worked out off the main thread, from what the app shows now: it walks every entry.
            val locked = model.lockedVaults
            val vaults = model.vaults
            val cards = model.cards
            val keyring = model.repo.keyring
            // Don't trash attachments before we've loaded pending scheduled cards, and keep any vault with pending scheduled messages out of sweep judgment.
            if (model.accountId.isNotBlank() && !model.entryReminders.loaded) return
            val scheduledVaults = model.entryReminders.pendingScheduledVaultIds()
            val plan = withContext(Dispatchers.Default) {
                // A vault this device can't read all of (locked, encrypted elsewhere, or holding pending scheduled entries) isn't judged.
                val unread = AttachmentSweep.unreadVaults(locked, vaults, cards) { keyring.key(it) != null } + scheduledVaults
                AttachmentSweep.plan(
                    stored, cards.filter { it.vaultId !in unread },
                    judges = { id -> vaults.firstOrNull { it.id == id }?.let { it.role != "viewer" && id !in unread } ?: false }, mayDelete = unread.isEmpty(),
                    holders = holders, now = System.currentTimeMillis(),
                )
            }
            model.repo.setMetaString("attachmentHolders", json.encodeToString(holdersSer, plan.holders))
            if (plan.trash.isNotEmpty() || plan.keep.isNotEmpty()) runCatching { api.markAttachments(plan.trash, plan.keep) }
            for (id in plan.remove) runCatching { api.deleteAttachment(id) }
            val changed = plan.trash.isNotEmpty() || plan.keep.isNotEmpty() || plan.remove.isNotEmpty()
            val latest = if (changed) runCatching { api.attachments() }.getOrNull() ?: stored else stored
            trash.value = latest.filter { it.trashed_at != null }.sortedByDescending { it.trashed_at }
        } finally {
            running = false
        }
    }

    /** Puts a photo or file back: at the end of the entry it was in, or in a new note in its vault. */
    fun putBack(attachment: StoredAttachment, model: AppModel) {
        val stillId = Doc.posterId(attachment.id)
        val still = if (attachment.mime.startsWith("video/") && trash.value.any { it.id == stillId }) stillId else null
        val node = if (attachment.isFile) {
            Doc.fileNode(attachment.id, attachment.name ?: "Untitled", attachment.mime, attachment.size, still, attachment.width, attachment.height, attachment.duration)
        } else {
            Doc.photoNode(attachment.id, attachment.width, attachment.height)
        }
        val from = attachment.trashed_from?.let { model.card(it) }
        model.perform { repo ->
            if (from != null && from.isEntry && !from.deleted && model.canEdit(from)) {
                repo.update(from.id) { c -> c.withContent(c.content.let { (it as JsonObject).with("content", jarr((it["content"].arr ?: emptyList()) + node)) }) }
                model.say("Put back in “${from.displayTitle}”", undoable = true)
            } else {
                repo.createNote(content = Doc.of(listOf(node)), vaultId = attachment.vault_id)
                model.say("Put back, in a new note", undoable = true)
            }
            runCatching { model.api.markAttachments(emptyList(), listOfNotNull(attachment.id, still)) }
        }
        trash.value = trash.value.filter { it.id != attachment.id && it.id != still }
    }

    fun deleteForGood(attachment: StoredAttachment, model: AppModel) {
        model.scope.launch {
            when (runCatching { model.api.deleteAttachment(attachment.id) }.getOrNull()) {
                ServerApi.DeleteResult.Ok, ServerApi.DeleteResult.Gone -> {
                    // A video's still goes with it.
                    val still = Doc.posterId(attachment.id)
                    if (trash.value.any { it.id == still }) runCatching { model.api.deleteAttachment(still) }
                    trash.value = trash.value.filter { it.id != attachment.id && it.id != still }
                    model.say("Deleted for good")
                }
                ServerApi.DeleteResult.NeedsDrive -> model.say("Connect Google Drive to delete it from there too.")
                ServerApi.DeleteResult.InUse -> model.say("An entry holds it again, so it stays.")
                else -> model.say("It couldn't be deleted now. Try again.")
            }
        }
    }
}

/** Writes `text` via a sibling `.tmp` file and renames it into place so interrupted writes never leave truncated JSON. */
internal fun File.writeTextAtomic(text: String) {
    val tmp = File(parentFile, "$name.tmp")
    tmp.writeText(text)
    if (!tmp.renameTo(this)) {
        writeText(text)
        tmp.delete()
    }
}

/** Reads at most `maxBytes` from this stream, returning `null` if the stream exceeds the cap or exhausts heap memory. */
internal fun java.io.InputStream.readBounded(maxBytes: Int): ByteArray? {
    return try {
        val out = ByteArrayOutputStream()
        val buf = ByteArray(16 * 1024)
        var total = 0
        while (true) {
            val n = read(buf)
            if (n < 0) break
            total += n
            if (total > maxBytes) return null
            out.write(buf, 0, n)
        }
        out.toByteArray()
    } catch (_: OutOfMemoryError) {
        null
    }
}

/** Queries `DISPLAY_NAME` and `SIZE` for a content URI in a single cursor call. */
internal fun android.content.ContentResolver.queryOpenableMeta(uri: Uri): Pair<String?, Long?> =
    query(uri, arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE), null, null, null)?.use { c ->
        if (!c.moveToFirst()) return@use null to null
        val nameIdx = c.getColumnIndex(OpenableColumns.DISPLAY_NAME)
        val sizeIdx = c.getColumnIndex(OpenableColumns.SIZE)
        val name = if (nameIdx >= 0 && !c.isNull(nameIdx)) c.getString(nameIdx) else null
        val size = if (sizeIdx >= 0 && !c.isNull(sizeIdx)) c.getLong(sizeIdx) else null
        name to size
    } ?: (null to null)

