package dev.notesapp.app

import android.content.Context
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Matrix
import android.util.Base64
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Edit
import androidx.compose.material.icons.outlined.Person
import androidx.compose.material.icons.outlined.Visibility
import androidx.compose.material.icons.outlined.VisibilityOff
import androidx.compose.material3.Icon
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.google.mlkit.vision.common.InputImage
import com.google.mlkit.vision.face.Face
import com.google.mlkit.vision.face.FaceDetection
import com.google.mlkit.vision.face.FaceDetectorOptions
import com.google.mlkit.vision.face.FaceLandmark
import dev.notesapp.core.FaceBox
import dev.notesapp.core.NewDetectedFace
import dev.notesapp.core.PeopleData
import dev.notesapp.core.PersonSummary
import dev.notesapp.core.PhotoPeople
import dev.notesapp.core.json
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext
import java.io.ByteArrayOutputStream
import java.io.File
import java.util.UUID
import kotlin.coroutines.resume
import kotlin.math.PI
import kotlin.math.abs
import kotlin.math.atan2
import kotlin.math.hypot
import kotlin.math.sqrt

/**
 * On-device People / face clustering store & ML Kit scanner (100% local, never sent to the server, works offline and
 * in unlocked encrypted spaces). Kept per account on disk so switching accounts stays cleanly isolated.
 */
object PhotoPeopleStore {
    private var appContext: Context? = null
    private var activeAccount: String = ""
    private var scanJob: Job? = null

    var data by mutableStateOf(PhotoPeople.EMPTY); private set
    var running by mutableStateOf(false); private set
    var done by mutableIntStateOf(0); private set
    var total by mutableIntStateOf(0); private set
    var error by mutableStateOf<String?>(null); private set

    private val avatarCache = android.util.LruCache<String, ImageBitmap>(256)
    private val fileLock = Any()
    @Volatile private var purgeGen = 0L

    fun init(context: Context) {
        appContext = context.applicationContext
    }

    private fun storeFile(accountId: String): File? {
        val ctx = appContext ?: return null
        val safe = accountId.replace(Regex("[^A-Za-z0-9._-]"), "_")
        return File(ctx.filesDir, "people_$safe.json")
    }

    fun switchAccount(accountId: String) {
        if (activeAccount == accountId) return
        stopScan()
        avatarCache.evictAll()
        activeAccount = accountId
        val f = storeFile(accountId)
        data = synchronized(fileLock) {
            if (f != null && f.exists()) {
                runCatching { json.decodeFromString(PeopleData.serializer(), f.readText()) }.getOrDefault(PhotoPeople.EMPTY)
            } else PhotoPeople.EMPTY
        }
        error = null
    }

    /** Stops scanning and clears in-memory face clusters/avatars without touching disk (for sign-out with `keep`). */
    fun detach() {
        stopScan()
        activeAccount = ""
        data = PhotoPeople.EMPTY
        avatarCache.evictAll()
        error = null
    }

    /** Stops and joins any active scan before removing an account's face-cluster file so it cannot resurrect on disk. */
    suspend fun forgetAccount(accountId: String) {
        val job = scanJob
        if (activeAccount == accountId) {
            activeAccount = ""
            data = PhotoPeople.EMPTY
            avatarCache.evictAll()
            error = null
        }
        stopScan()
        runCatching { job?.cancel(); job?.join() }
        withContext(Dispatchers.IO) {
            synchronized(fileLock) {
                storeFile(accountId)?.delete()
            }
        }
    }

    /** Removes all plaintext face crops belonging to `vaultId` (e.g. when a space is upgraded to E2EE). */
    fun purgeVault(vaultId: String) {
        if (vaultId.isBlank()) return
        purgeGen++
        val cur = data
        val removedFaces = cur.faces.filter { it.vaultId == vaultId }
        if (removedFaces.isEmpty()) return
        stopScan()
        val removedPhotoIds = removedFaces.mapTo(HashSet()) { it.photoId }
        val keptFaces = cur.faces.filterNot { it.vaultId == vaultId }
        val keptByPerson = keptFaces.groupBy { it.personId }
        val keptPeople = cur.people.mapNotNull { person ->
            val faces = keptByPerson[person.id] ?: return@mapNotNull null
            val cover = if (faces.any { it.id == person.coverFaceId }) person.coverFaceId else faces.first().id
            person.copy(coverFaceId = cover)
        }
        val next = PeopleData(
            scanned = cur.scanned.filterNot { it in removedPhotoIds },
            faces = keptFaces,
            people = keptPeople,
        )
        avatarCache.evictAll()
        persist(next)
    }

    private fun writeFile(accountId: String, next: PeopleData) {
        if (accountId.isBlank()) return
        val f = storeFile(accountId) ?: return
        synchronized(fileLock) {
            if (activeAccount != accountId) return
            runCatching { f.writeTextAtomic(json.encodeToString(PeopleData.serializer(), next)) }
        }
    }

    private fun persist(next: PeopleData) {
        data = next
        writeFile(activeAccount, next)
    }

    fun rename(personId: String, name: String) = persist(PhotoPeople.renamePerson(data, personId, name))
    fun merge(sourceId: String, targetId: String) = persist(PhotoPeople.mergePeople(data, sourceId, targetId))
    fun removeFace(faceId: String) = persist(PhotoPeople.removeFaceFromPerson(data, faceId))
    fun toggleHide(personId: String) = persist(PhotoPeople.toggleHidePerson(data, personId))
    fun evictAvatars() {
        avatarCache.evictAll()
    }

    fun clearAll() {
        stopScan()
        persist(PhotoPeople.EMPTY)
        avatarCache.evictAll()
    }

    fun stopScan() {
        scanJob?.cancel()
        scanJob = null
        running = false
    }

    data class ScannablePhoto(val photoId: String, val displayId: String, val vaultId: String)

    fun scanPhotos(model: AppModel, photos: List<ScannablePhoto>) {
        if (running || photos.isEmpty()) return
        val scannedSet = data.scanned.toSet()
        // Never persist unencrypted face crops from end-to-end encrypted spaces to plaintext disk JSON.
        val todo = photos.filter { it.photoId !in scannedSet && model.vault(it.vaultId)?.isEncrypted != true }
        if (todo.isEmpty()) return
        running = true
        done = 0
        total = todo.size
        error = null
        val accountAtStart = activeAccount

        scanJob = model.scope.launch {
            val myJob = coroutineContext[Job]
            val detector = FaceDetection.getClient(
                FaceDetectorOptions.Builder()
                    .setPerformanceMode(FaceDetectorOptions.PERFORMANCE_MODE_ACCURATE)
                    .setLandmarkMode(FaceDetectorOptions.LANDMARK_MODE_ALL)
                    .setMinFaceSize(0.08f)
                    .build(),
            )
            var dirtyCount = 0
            try {
                for ((idx, item) in todo.withIndex()) {
                    if (activeAccount != accountAtStart) break
                    // Re-check encryption status before each photo so an E2EE upgrade mid-scan never writes face crops.
                    if (model.vault(item.vaultId)?.isEncrypted == true) continue
                    val startPurgeGen = purgeGen
                    val bmp = Attachments.bitmap(item.displayId, model, 800)
                    if (bmp != null) {
                        val detected = withContext(Dispatchers.Default) {
                            detectAndDescribe(detector, bmp, item)
                        }
                        if (detected != null && activeAccount == accountAtStart && purgeGen == startPurgeGen && model.vault(item.vaultId)?.isEncrypted != true) {
                            val current = data
                            val next = withContext(Dispatchers.Default) {
                                PhotoPeople.assignFacesToPeople(current, detected, listOf(item.photoId))
                            }
                            if (activeAccount == accountAtStart && purgeGen == startPurgeGen && model.vault(item.vaultId)?.isEncrypted != true) {
                                data = next
                                dirtyCount++
                                if (dirtyCount >= 10) {
                                    dirtyCount = 0
                                    withContext(Dispatchers.IO) { writeFile(accountAtStart, next) }
                                }
                            }
                        }
                    }
                    if (activeAccount == accountAtStart) done = idx + 1
                }
            } catch (e: kotlinx.coroutines.CancellationException) {
                throw e
            } catch (e: Exception) {
                if (activeAccount == accountAtStart) error = e.message ?: "Face scanning failed."
            } finally {
                runCatching { detector.close() }
                if (dirtyCount > 0 && activeAccount == accountAtStart) {
                    val snapshot = data
                    withContext(kotlinx.coroutines.NonCancellable + Dispatchers.IO) {
                        writeFile(accountAtStart, snapshot)
                    }
                }
                if (scanJob === myJob) {
                    running = false
                    scanJob = null
                }
            }
        }
    }

    fun avatarBitmap(dataUrl: String): ImageBitmap? {
        if (dataUrl.isEmpty()) return null
        avatarCache.get(dataUrl)?.let { return it }
        val comma = dataUrl.indexOf(',')
        val b64 = if (comma >= 0) dataUrl.substring(comma + 1) else dataUrl
        val bytes = runCatching { Base64.decode(b64, Base64.DEFAULT) }.getOrNull() ?: return null
        val bmp = BitmapFactory.decodeByteArray(bytes, 0, bytes.size) ?: return null
        return bmp.asImageBitmap().also { avatarCache.put(dataUrl, it) }
    }

    private suspend fun detectFaces(detector: com.google.mlkit.vision.face.FaceDetector, bitmap: Bitmap): List<Face>? =
        suspendCancellableCoroutine { cont ->
            val img = InputImage.fromBitmap(bitmap, 0)
            detector.process(img)
                .addOnSuccessListener { list -> if (cont.isActive) cont.resume(list) }
                .addOnFailureListener { if (cont.isActive) cont.resume(null) }
        }

    private suspend fun detectAndDescribe(
        detector: com.google.mlkit.vision.face.FaceDetector,
        bitmap: Bitmap,
        item: ScannablePhoto,
    ): List<NewDetectedFace>? {
        val faces = detectFaces(detector, bitmap) ?: return null
        if (faces.isEmpty()) return emptyList()
        val w = bitmap.width.toFloat().coerceAtLeast(1f)
        val h = bitmap.height.toFloat().coerceAtLeast(1f)
        val out = mutableListOf<NewDetectedFace>()
        for (face in faces) {
            val rect = face.boundingBox
            if (rect.width() < 24 || rect.height() < 24) continue
            val crop = alignedFaceCrop(bitmap, face) ?: continue
            val avatar = encodeAvatar(crop)
            val descriptor = PhotoPeople.encodeDescriptor(extractDescriptor128(crop, face))
            val box = FaceBox(
                x = (rect.left / w).coerceIn(0f, 1f),
                y = (rect.top / h).coerceIn(0f, 1f),
                w = (rect.width() / w).coerceIn(0f, 1f),
                h = (rect.height() / h).coerceIn(0f, 1f),
            )
            out.add(NewDetectedFace("face-${UUID.randomUUID()}", item.photoId, item.vaultId, box, descriptor, avatar))
            crop.recycle()
        }
        return out
    }

    private fun alignedFaceCrop(src: Bitmap, face: Face): Bitmap? = runCatching {
        val b = face.boundingBox
        val padX = (b.width() * 0.22f).toInt()
        val padY = (b.height() * 0.22f).toInt()
        val left = (b.left - padX).coerceIn(0, src.width - 1)
        val top = (b.top - padY).coerceIn(0, src.height - 1)
        val right = (b.right + padX).coerceIn(left + 1, src.width)
        val bottom = (b.bottom + padY).coerceIn(top + 1, src.height)
        val sub = Bitmap.createBitmap(src, left, top, right - left, bottom - top)

        val le = face.getLandmark(FaceLandmark.LEFT_EYE)?.position
        val re = face.getLandmark(FaceLandmark.RIGHT_EYE)?.position
        val rotated = if (le != null && re != null) {
            val angleDeg = Math.toDegrees(atan2((re.y - le.y).toDouble(), (re.x - le.x).toDouble())).toFloat()
            if (abs(angleDeg) in 2f..45f) {
                val m = Matrix().apply { postRotate(-angleDeg, sub.width / 2f, sub.height / 2f) }
                Bitmap.createBitmap(sub, 0, 0, sub.width, sub.height, m, true).also { sub.recycle() }
            } else sub
        } else sub

        val scaled = Bitmap.createScaledBitmap(rotated, 96, 96, true)
        if (scaled !== rotated) rotated.recycle()
        scaled
    }.getOrNull()

    private fun encodeAvatar(crop96: Bitmap): String {
        val baos = ByteArrayOutputStream()
        crop96.compress(Bitmap.CompressFormat.JPEG, 76, baos)
        return "data:image/jpeg;base64," + Base64.encodeToString(baos.toByteArray(), Base64.NO_WRAP)
    }

    private const val DESCRIPTOR_DIM = 128
    private const val GRID_IMG_SIZE = 48
    private const val GRID_CELLS = 4
    private const val CELL_SIZE = GRID_IMG_SIZE / GRID_CELLS
    private const val CELL_PIXELS = (CELL_SIZE * CELL_SIZE).toFloat()
    private const val HOG_OFFSET = 0
    private const val HOG_DIM = 64
    private const val HOG_WEIGHT = 0.72f
    private const val COLOR_OFFSET = 64
    private const val COLOR_DIM = 48
    private const val COLOR_WEIGHT = 0.48f
    private const val GEO_OFFSET = 112
    private const val GEO_DIM = 16
    private const val GEO_WEIGHT = 0.50f

    private fun l2NormalizeSlice(vec: FloatArray, start: Int, count: Int, weight: Float = 1f, zeroIfSmall: Boolean = false) {
        var normSq = 0f
        for (i in start until start + count) normSq += vec[i] * vec[i]
        val scale = if (zeroIfSmall) {
            if (normSq > 1e-6f) weight / sqrt(normSq) else 0f
        } else {
            weight / sqrt(normSq).coerceAtLeast(1e-5f)
        }
        for (i in start until start + count) vec[i] *= scale
    }

    /**
     * Computes a compact L2-normalized 128-dim descriptor from an eye-aligned 96x96 face crop and facial landmarks:
     * - 64 dims: 4x4 grid of 4-orientation gradient histograms (illumination-invariant structure)
     * - 48 dims: 4x4 grid of exposure-normalized Y, Cb, Cr spatial averages
     * - 16 dims: normalized facial landmark geometry ratios (eye spacing, nose/mouth proportions, head aspect)
     */
    private fun extractDescriptor128(crop96: Bitmap, face: Face): FloatArray {
        val small = Bitmap.createScaledBitmap(crop96, GRID_IMG_SIZE, GRID_IMG_SIZE, true)
        val px = IntArray(GRID_IMG_SIZE * GRID_IMG_SIZE)
        small.getPixels(px, 0, GRID_IMG_SIZE, 0, 0, GRID_IMG_SIZE, GRID_IMG_SIZE)
        small.recycle()

        val luma = FloatArray(px.size)
        val cb = FloatArray(px.size)
        val cr = FloatArray(px.size)
        var meanY = 0f
        for (i in px.indices) {
            val c = px[i]
            val r = ((c ushr 16) and 0xFF) / 255f
            val g = ((c ushr 8) and 0xFF) / 255f
            val b = (c and 0xFF) / 255f
            val y = 0.299f * r + 0.587f * g + 0.114f * b
            luma[i] = y
            cb[i] = -0.1687f * r - 0.3313f * g + 0.5f * b
            cr[i] = 0.5f * r - 0.4187f * g - 0.0813f * b
            meanY += y
        }
        meanY /= px.size.toFloat()
        var varY = 0f
        for (y in luma) { val d = y - meanY; varY += d * d }
        val stdY = sqrt(varY / px.size).coerceAtLeast(0.05f)

        val vec = FloatArray(DESCRIPTOR_DIM)
        // 64 dims: 4x4 grid x 4 orientation bins (0, 45, 90, 135 deg)
        for (cy in 0 until GRID_CELLS) {
            for (cx in 0 until GRID_CELLS) {
                val base = HOG_OFFSET + (cy * GRID_CELLS + cx) * 4
                for (y in (cy * CELL_SIZE + 1) until ((cy + 1) * CELL_SIZE - 1)) {
                    for (x in (cx * CELL_SIZE + 1) until ((cx + 1) * CELL_SIZE - 1)) {
                        val gx = luma[y * GRID_IMG_SIZE + x + 1] - luma[y * GRID_IMG_SIZE + x - 1]
                        val gy = luma[(y + 1) * GRID_IMG_SIZE + x] - luma[(y - 1) * GRID_IMG_SIZE + x]
                        val mag = hypot(gx.toDouble(), gy.toDouble()).toFloat()
                        var angle = atan2(gy.toDouble(), gx.toDouble())
                        if (angle < 0) angle += PI
                        val bin = ((angle / PI) * 4.0).toInt().coerceIn(0, 3)
                        vec[base + bin] += mag
                    }
                }
            }
        }
        l2NormalizeSlice(vec, HOG_OFFSET, HOG_DIM, HOG_WEIGHT)

        // 48 dims: 4x4 grid x (normalized Y, Cb, Cr)
        for (cy in 0 until GRID_CELLS) {
            for (cx in 0 until GRID_CELLS) {
                val base = COLOR_OFFSET + (cy * GRID_CELLS + cx) * 3
                var sy = 0f; var scb = 0f; var scr = 0f
                for (y in (cy * CELL_SIZE) until ((cy + 1) * CELL_SIZE)) {
                    for (x in (cx * CELL_SIZE) until ((cx + 1) * CELL_SIZE)) {
                        val idx = y * GRID_IMG_SIZE + x
                        sy += (luma[idx] - meanY) / stdY
                        scb += cb[idx]
                        scr += cr[idx]
                    }
                }
                vec[base] = sy / CELL_PIXELS
                vec[base + 1] = scb / CELL_PIXELS
                vec[base + 2] = scr / CELL_PIXELS
            }
        }
        l2NormalizeSlice(vec, COLOR_OFFSET, COLOR_DIM, COLOR_WEIGHT)

        // 16 dims: normalized facial landmark geometry ratios
        val box = face.boundingBox
        val bw = box.width().toFloat().coerceAtLeast(1f)
        val bh = box.height().toFloat().coerceAtLeast(1f)
        fun lm(type: Int) = face.getLandmark(type)?.position
        val le = lm(FaceLandmark.LEFT_EYE)
        val re = lm(FaceLandmark.RIGHT_EYE)
        val nose = lm(FaceLandmark.NOSE_BASE)
        val ml = lm(FaceLandmark.MOUTH_LEFT)
        val mr = lm(FaceLandmark.MOUTH_RIGHT)
        val mb = lm(FaceLandmark.MOUTH_BOTTOM)
        val lc = lm(FaceLandmark.LEFT_CHEEK)
        val rc = lm(FaceLandmark.RIGHT_CHEEK)
        vec[GEO_OFFSET] = bw / bh
        if (le != null && re != null) {
            val eyeDist = hypot((re.x - le.x).toDouble(), (re.y - le.y).toDouble()).toFloat().coerceAtLeast(1f)
            val eyeMidX = (le.x + re.x) / 2f
            val eyeMidY = (le.y + re.y) / 2f
            vec[GEO_OFFSET + 1] = eyeDist / bw
            vec[GEO_OFFSET + 2] = (eyeMidY - box.top) / bh
            if (nose != null) {
                vec[GEO_OFFSET + 3] = (nose.y - eyeMidY) / eyeDist
                vec[GEO_OFFSET + 4] = (nose.x - eyeMidX) / eyeDist
                vec[GEO_OFFSET + 5] = hypot((nose.x - le.x).toDouble(), (nose.y - le.y).toDouble()).toFloat() / eyeDist
                vec[GEO_OFFSET + 6] = hypot((nose.x - re.x).toDouble(), (nose.y - re.y).toDouble()).toFloat() / eyeDist
            }
            if (ml != null && mr != null) {
                val mouthW = hypot((mr.x - ml.x).toDouble(), (mr.y - ml.y).toDouble()).toFloat()
                val mouthMidY = (ml.y + mr.y) / 2f
                vec[GEO_OFFSET + 7] = mouthW / eyeDist
                vec[GEO_OFFSET + 8] = (mouthMidY - eyeMidY) / eyeDist
                if (nose != null) vec[GEO_OFFSET + 9] = (mouthMidY - nose.y) / eyeDist
            }
            if (mb != null) {
                vec[GEO_OFFSET + 10] = (mb.y - eyeMidY) / eyeDist
                if (nose != null) vec[GEO_OFFSET + 11] = (mb.y - nose.y) / eyeDist
            }
            if (lc != null && rc != null) {
                val cheekW = hypot((rc.x - lc.x).toDouble(), (rc.y - lc.y).toDouble()).toFloat()
                vec[GEO_OFFSET + 12] = cheekW / eyeDist
                vec[GEO_OFFSET + 13] = ((lc.y + rc.y) / 2f - eyeMidY) / eyeDist
            }
            vec[GEO_OFFSET + 14] = (le.x - box.left) / bw
            vec[GEO_OFFSET + 15] = (box.right - re.x) / bw
        }
        l2NormalizeSlice(vec, GEO_OFFSET, GEO_DIM, GEO_WEIGHT, zeroIfSmall = true)
        l2NormalizeSlice(vec, 0, DESCRIPTOR_DIM)
        return vec
    }
}

@Composable
fun FaceAvatar(avatar: String, size: Dp, modifier: Modifier = Modifier) {
    val bmp = remember(avatar) { PhotoPeopleStore.avatarBitmap(avatar) }
    if (bmp != null) {
        Image(bmp, null, modifier.size(size).clip(CircleShape), contentScale = ContentScale.Crop)
    } else {
        Box(modifier.size(size).clip(CircleShape).background(Theme.sunken), contentAlignment = Alignment.Center) {
            Icon(Icons.Outlined.Person, null, Modifier.size(size * 0.55f), tint = Theme.muted)
        }
    }
}

/**
 * Horizontal People strip & active Person banner at the top of Photos, matching `PeopleStrip.tsx`.
 */
@Composable
fun PeopleStripView(
    people: List<PersonSummary>,
    selectedId: String?,
    unscannedCount: Int,
    onSelect: (String?) -> Unit,
    onScan: () -> Unit,
) {
    val model = LocalModel.current
    val selected = remember(people, selectedId) { selectedId?.let { id -> people.firstOrNull { it.id == id } } }
    var renaming by remember(selectedId) { mutableStateOf(false) }
    var draftName by remember(selectedId) { mutableStateOf("") }
    var merging by remember(selectedId) { mutableStateOf(false) }

    if (selected != null) {
        val others = people.filter { it.id != selected.id }
        Column(
            Modifier
                .fillMaxWidth()
                .padding(horizontal = 12.dp, vertical = 6.dp)
                .clip(RoundedCornerShape(14.dp))
                .background(Theme.surface)
                .border(1.dp, Theme.line, RoundedCornerShape(14.dp))
                .padding(12.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Row(horizontalArrangement = Arrangement.spacedBy(12.dp), verticalAlignment = Alignment.CenterVertically) {
                FaceAvatar(selected.avatar, 52.dp)
                Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                    if (renaming) {
                        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                            BasicTextField(
                                value = draftName,
                                onValueChange = { draftName = it.take(60) },
                                singleLine = true,
                                textStyle = TextStyle(color = Theme.text, fontSize = 15.sp),
                                cursorBrush = SolidColor(Theme.accent),
                                modifier = Modifier
                                    .weight(1f)
                                    .clip(RoundedCornerShape(8.dp))
                                    .background(Theme.bg)
                                    .border(1.dp, Theme.accent, RoundedCornerShape(8.dp))
                                    .padding(horizontal = 10.dp, vertical = 6.dp),
                                decorationBox = { inner ->
                                    Box {
                                        if (draftName.isEmpty()) Text("Add a name…", color = Theme.muted, fontSize = 15.sp)
                                        inner()
                                    }
                                },
                            )
                            TextButton(onClick = {
                                PhotoPeopleStore.rename(selected.id, draftName)
                                renaming = false
                                model.say(if (draftName.isNotBlank()) "Named ${draftName.trim()}" else "Name cleared")
                            }) { Text("Save") }
                            TextButton(onClick = { renaming = false }) { Text("Cancel") }
                        }
                    } else {
                        Text(selected.name.ifBlank { "Unnamed person" }, fontSize = 16.sp, fontWeight = FontWeight.SemiBold, color = Theme.text)
                        Text("${selected.photoIds.size} ${if (selected.photoIds.size == 1) "photo" else "photos"}", fontSize = 12.sp, color = Theme.muted)
                    }
                }
            }
            Row(Modifier.horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                if (!renaming) {
                    OutlinedButton(onClick = { draftName = selected.name; renaming = true }) {
                        Icon(Icons.Outlined.Edit, null, Modifier.size(14.dp))
                        Spacer(Modifier.width(4.dp))
                        Text(if (selected.name.isNotBlank()) "Rename" else "Add name", fontSize = 13.sp)
                    }
                }
                if (others.isNotEmpty()) {
                    OutlinedButton(onClick = { merging = !merging }) { Text("Merge with…", fontSize = 13.sp) }
                }
                OutlinedButton(onClick = {
                    PhotoPeopleStore.toggleHide(selected.id)
                    if (!selected.hidden) {
                        onSelect(null)
                        model.say("Hidden from People strip")
                    }
                }) {
                    Icon(if (selected.hidden) Icons.Outlined.Visibility else Icons.Outlined.VisibilityOff, null, Modifier.size(14.dp))
                    Spacer(Modifier.width(4.dp))
                    Text(if (selected.hidden) "Unhide" else "Hide", fontSize = 13.sp)
                }
                OutlinedButton(onClick = { onSelect(null) }) { Text("All photos", fontSize = 13.sp) }
            }
            if (merging && others.isNotEmpty()) {
                Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    Text("Combine with:", fontSize = 12.sp, color = Theme.muted)
                    Row(Modifier.horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        for (other in others) {
                            Row(
                                Modifier
                                    .clip(RoundedCornerShape(50))
                                    .background(Theme.sunken)
                                    .clickable {
                                        PhotoPeopleStore.merge(selected.id, other.id)
                                        merging = false
                                        onSelect(other.id)
                                        model.say("Merged into ${other.name.ifBlank { "person" }}")
                                    }
                                    .padding(start = 4.dp, end = 10.dp, top = 4.dp, bottom = 4.dp),
                                horizontalArrangement = Arrangement.spacedBy(6.dp),
                                verticalAlignment = Alignment.CenterVertically,
                            ) {
                                FaceAvatar(other.avatar, 24.dp)
                                Text(other.name.ifBlank { "Unnamed" }, fontSize = 13.sp, color = Theme.text)
                            }
                        }
                    }
                }
            }
        }
        return
    }

    if (people.isEmpty() && !PhotoPeopleStore.running) return

    Column(Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 4.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
            Text("People", fontSize = 13.sp, fontWeight = FontWeight.SemiBold, color = Theme.muted)
            Spacer(Modifier.weight(1f))
            if (PhotoPeopleStore.running) {
                Text("Scanning ${PhotoPeopleStore.done} of ${PhotoPeopleStore.total}…", fontSize = 12.sp, color = Theme.muted)
                Spacer(Modifier.width(8.dp))
                Text("Stop", fontSize = 12.sp, color = Theme.accent, fontWeight = FontWeight.SemiBold, modifier = Modifier.clickable { PhotoPeopleStore.stopScan() })
            } else if (unscannedCount > 0) {
                Text(
                    if (unscannedCount > 1) "Scan ($unscannedCount)" else "Scan",
                    fontSize = 12.sp, color = Theme.accent, fontWeight = FontWeight.SemiBold,
                    modifier = Modifier.clickable(onClick = onScan),
                )
            }
        }
        Row(Modifier.horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(10.dp)) {
            for (person in people) {
                Column(
                    Modifier
                        .width(68.dp)
                        .clip(RoundedCornerShape(10.dp))
                        .clickable { onSelect(person.id) }
                        .padding(vertical = 4.dp),
                    horizontalAlignment = Alignment.CenterHorizontally,
                    verticalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    Box {
                        FaceAvatar(person.avatar, 54.dp)
                        Box(
                            Modifier
                                .align(Alignment.BottomEnd)
                                .clip(RoundedCornerShape(50))
                                .background(Theme.bg.copy(alpha = 0.9f))
                                .border(1.dp, Theme.line, RoundedCornerShape(50))
                                .padding(horizontal = 5.dp),
                        ) {
                            Text("${person.photoIds.size}", fontSize = 10.sp, fontWeight = FontWeight.SemiBold, color = Theme.text)
                        }
                    }
                    Text(
                        person.name.ifBlank { "Add name" },
                        fontSize = 12.sp,
                        color = if (person.name.isNotBlank()) Theme.text else Theme.muted,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
            }
        }
    }
}
