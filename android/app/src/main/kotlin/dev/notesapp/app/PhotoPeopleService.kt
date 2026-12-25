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
import dev.notesapp.core.VaultCrypto
import dev.notesapp.core.json
import java.lang.ref.WeakReference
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
 * in unlocked encrypted spaces).
 *
 * Security & privacy storage partitioning (matching Apple `PhotoPeopleService.swift` & Web `src/photos/people.ts`):
 * - Open-space clusters live in `people_<account>.json` — NEVER containing encrypted vault faces or scanned photo IDs.
 * - Each encrypted vault's faces, people, and scanned photo IDs are sealed separately with its 32-byte AES-256-GCM
 *   vault key (`AAD = "people|<vaultId>"`) in `people_<account>_vault_<vaultId>.bin` via atomic write.
 * - Encrypted vaults cluster strictly within their own `vaultId` scope and are evicted immediately from memory on lock.
 * - Corrupt/unreadable sealed vault files stay unloaded (`VaultReadResult.Unreadable`) so `persist()` never overwrites them.
 */
object PhotoPeopleStore {
    private var appContext: Context? = null
    @Volatile private var activeAccount: String = ""
    private var boundModelRef: WeakReference<AppModel>? = null
    private var scanJob: Job? = null

    var data by mutableStateOf(PhotoPeople.EMPTY); private set
    var running by mutableStateOf(false); private set
    var done by mutableIntStateOf(0); private set
    var total by mutableIntStateOf(0); private set
    var error by mutableStateOf<String?>(null); private set

    private val avatarCache = android.util.LruCache<String, ImageBitmap>(256)
    private val fileLock = Any()
    private val loadedEncryptedVaults = HashSet<String>()
    private val unreadableEncryptedVaults = HashSet<String>()
    private val scannedByVault = HashMap<String, MutableSet<String>>()
    @Volatile private var purgeGen = 0L

    private sealed class VaultReadResult {
        data class Loaded(val data: PeopleData) : VaultReadResult()
        data object Missing : VaultReadResult()
        data object Unreadable : VaultReadResult()
    }

    fun init(context: Context) {
        appContext = context.applicationContext
    }

    fun bindModel(model: AppModel) {
        boundModelRef = WeakReference(model)
    }

    private fun safeId(raw: String): String = raw.replace(Regex("[^A-Za-z0-9._-]"), "_")

    internal fun openStoreFile(accountId: String): File? {
        val ctx = appContext ?: return null
        return File(ctx.filesDir, "people_${safeId(accountId)}.json")
    }

    internal fun vaultStoreFile(accountId: String, vaultId: String): File? {
        val ctx = appContext ?: return null
        return File(ctx.filesDir, "people_${safeId(accountId)}_vault_${safeId(vaultId)}.bin")
    }

    private fun vaultAad(vaultId: String): ByteArray = "people|$vaultId".toByteArray(Charsets.UTF_8)

    private fun writeBytesAtomic(file: File, bytes: ByteArray) {
        file.parentFile?.mkdirs()
        val tmp = File(file.parentFile, ".${file.name}.tmp.${System.nanoTime()}")
        try {
            tmp.writeBytes(bytes)
            if (!tmp.renameTo(file)) {
                file.writeBytes(bytes)
                tmp.delete()
            }
        } catch (e: Exception) {
            tmp.delete()
            throw e
        }
    }

    private fun deleteAllVaultFilesLocked(accountId: String) {
        val ctx = appContext ?: return
        val prefix = "people_${safeId(accountId)}_vault_"
        ctx.filesDir.listFiles()?.forEach { f ->
            if (f.name.startsWith(prefix) && f.name.endsWith(".bin")) {
                runCatching { f.delete() }
            }
        }
    }

    private fun readVaultFileLocked(accountId: String, vaultId: String, key: ByteArray): VaultReadResult {
        val f = vaultStoreFile(accountId, vaultId) ?: return VaultReadResult.Missing
        if (!f.exists()) return VaultReadResult.Missing
        val raw = runCatching { f.readBytes() }.getOrNull() ?: return VaultReadResult.Unreadable
        if (raw.isEmpty()) return VaultReadResult.Missing
        val plain = VaultCrypto.openBytes(key, raw, aad = vaultAad(vaultId)) ?: return VaultReadResult.Unreadable
        val decoded = runCatching {
            json.decodeFromString(PeopleData.serializer(), String(plain, Charsets.UTF_8))
        }.getOrNull() ?: return VaultReadResult.Unreadable
        return VaultReadResult.Loaded(decoded)
    }

    private fun writeVaultFileLocked(accountId: String, vaultId: String, key: ByteArray, vaultData: PeopleData) {
        val f = vaultStoreFile(accountId, vaultId) ?: return
        if (vaultData.faces.isEmpty() && vaultData.scanned.isEmpty() && vaultData.people.isEmpty()) {
            runCatching { f.delete() }
            return
        }
        val plain = json.encodeToString(PeopleData.serializer(), vaultData).toByteArray(Charsets.UTF_8)
        val sealed = VaultCrypto.sealBytes(key, plain, aad = vaultAad(vaultId))
        runCatching { writeBytesAtomic(f, sealed) }
    }

    private fun encryptedVaultIds(model: AppModel? = boundModelRef?.get()): Set<String> {
        val out = HashSet<String>()
        model?.vaults?.forEach { if (it.isEncrypted) out.add(it.id) }
        synchronized(fileLock) {
            out.addAll(loadedEncryptedVaults)
            out.addAll(unreadableEncryptedVaults)
            out.addAll(scannedByVault.keys)
        }
        return out
    }

    fun vaultScopeOf(vaultId: String, model: AppModel? = boundModelRef?.get()): String? =
        if (vaultId in encryptedVaultIds(model)) vaultId else null

    fun isEncryptedVaultLoaded(vaultId: String): Boolean =
        synchronized(fileLock) { vaultId in loadedEncryptedVaults }

    fun switchAccount(accountId: String, model: AppModel? = null) {
        if (model != null) boundModelRef = WeakReference(model)
        if (activeAccount == accountId) return
        stopScan()
        avatarCache.evictAll()
        val f = openStoreFile(accountId)
        val encIds = model?.vaults?.filter { it.isEncrypted }?.mapTo(HashSet()) { it.id }.orEmpty()
        data = synchronized(fileLock) {
            activeAccount = accountId
            loadedEncryptedVaults.clear()
            unreadableEncryptedVaults.clear()
            scannedByVault.clear()
            val raw = if (f != null && f.exists()) {
                runCatching { json.decodeFromString(PeopleData.serializer(), f.readText()) }.getOrDefault(PhotoPeople.EMPTY)
            } else PhotoPeople.EMPTY
            if (encIds.isEmpty()) raw else PhotoPeople.excluding(raw, encIds)
        }
        error = null
    }

    /** Stops scanning and clears in-memory face clusters/avatars without touching disk (for sign-out with `keep`). */
    fun detach() {
        stopScan()
        boundModelRef = null
        synchronized(fileLock) {
            activeAccount = ""
            loadedEncryptedVaults.clear()
            unreadableEncryptedVaults.clear()
            scannedByVault.clear()
        }
        data = PhotoPeople.EMPTY
        avatarCache.evictAll()
        error = null
    }

    /** Stops and joins any active scan before removing an account's open AND sealed face-cluster files. */
    suspend fun forgetAccount(accountId: String) {
        val job = scanJob
        var wasActive = false
        synchronized(fileLock) {
            if (activeAccount == accountId) {
                activeAccount = ""
                loadedEncryptedVaults.clear()
                unreadableEncryptedVaults.clear()
                scannedByVault.clear()
                wasActive = true
            }
        }
        if (wasActive) {
            data = PhotoPeople.EMPTY
            avatarCache.evictAll()
            error = null
        }
        stopScan()
        runCatching { job?.cancel(); job?.join() }
        withContext(Dispatchers.IO) {
            synchronized(fileLock) {
                openStoreFile(accountId)?.delete()
                deleteAllVaultFilesLocked(accountId)
            }
        }
    }

    /**
     * Loads and decrypts an unlocked encrypted vault's sealed face bundle into memory (idempotent).
     * If the sealed file is corrupt/unreadable, leaves it unloaded so `persist()` never overwrites it.
     */
    fun onVaultUnlocked(vaultId: String, model: AppModel) {
        boundModelRef = WeakReference(model)
        val acc = activeAccount
        if (acc.isBlank() || vaultId.isBlank()) return
        val vault = model.vault(vaultId)
        if (vault == null || !vault.isEncrypted) return
        val key = model.repo.keyring.key(vaultId) ?: return
        var merged: PeopleData? = null
        synchronized(fileLock) {
            if (activeAccount != acc || vaultId in loadedEncryptedVaults) return
            when (val res = readVaultFileLocked(acc, vaultId, key)) {
                is VaultReadResult.Loaded -> {
                    loadedEncryptedVaults.add(vaultId)
                    unreadableEncryptedVaults.remove(vaultId)
                    val s = scannedByVault.getOrPut(vaultId) { HashSet() }
                    s.addAll(res.data.scanned)
                    res.data.faces.forEach { s.add(it.photoId) }
                    merged = PhotoPeople.merging(data, res.data)
                }
                VaultReadResult.Missing -> {
                    loadedEncryptedVaults.add(vaultId)
                    unreadableEncryptedVaults.remove(vaultId)
                    scannedByVault.getOrPut(vaultId) { HashSet() }
                }
                VaultReadResult.Unreadable -> {
                    unreadableEncryptedVaults.add(vaultId)
                }
            }
        }
        merged?.let { data = it }
    }

    /** Evicts one or more locked vaults' face clusters, scanned IDs, and cached avatars from memory immediately. */
    fun onVaultsLocked(vaultIds: Set<String>) {
        if (vaultIds.isEmpty()) return
        purgeGen++
        stopScan()
        val dropPhotos = HashSet<String>()
        synchronized(fileLock) {
            for (vid in vaultIds) {
                loadedEncryptedVaults.remove(vid)
                unreadableEncryptedVaults.remove(vid)
                scannedByVault.remove(vid)?.let { dropPhotos.addAll(it) }
            }
        }
        val next = PhotoPeople.excluding(data, vaultIds, dropPhotos)
        if (next != data) data = next
        avatarCache.evictAll()
    }

    fun onVaultLocked(vaultId: String) = onVaultsLocked(setOf(vaultId))

    /** Evicts all encrypted vault clusters from memory (e.g. Lock All). */
    fun onLockAll() {
        val ids = synchronized(fileLock) {
            (loadedEncryptedVaults + unreadableEncryptedVaults + scannedByVault.keys).toSet()
        }
        if (ids.isNotEmpty()) onVaultsLocked(ids) else avatarCache.evictAll()
    }

    /**
     * Reconciles encrypted vault states after a refresh/sync:
     * - Evicts any encrypted vault that is locked or missing its key.
     * - Strips any legacy plaintext encrypted-vault faces from the open file without wiping unlocked sealed vaults.
     * - Loads any unlocked encrypted vault whose sealed file hasn't been mounted yet.
     */
    fun reconcileVaults(model: AppModel) {
        boundModelRef = WeakReference(model)
        val acc = activeAccount
        if (acc.isBlank()) return
        val encrypted = model.vaults.filter { it.isEncrypted }
        val lockedOrKeyless = HashSet<String>()
        val unlockedEncrypted = ArrayList<String>()
        for (v in encrypted) {
            val unlocked = v.id !in model.lockedVaults && model.repo.keyring.hasKey(v.id)
            if (unlocked) unlockedEncrypted.add(v.id) else lockedOrKeyless.add(v.id)
        }
        if (lockedOrKeyless.isNotEmpty()) {
            // Strip any stale plaintext faces for locked encrypted vaults (never touch their `.bin` files).
            val hasStaleInMem = data.faces.any { it.vaultId in lockedOrKeyless }
            if (hasStaleInMem || synchronized(fileLock) { lockedOrKeyless.any { it in loadedEncryptedVaults } }) {
                onVaultsLocked(lockedOrKeyless)
                writeOpenOnly(acc, data, model)
            }
        }
        for (vid in unlockedEncrypted) {
            if (!isEncryptedVaultLoaded(vid)) {
                onVaultUnlocked(vid, model)
            }
        }
    }

    /** Captures a vault's current face/people subset before E2EE upgrade so `save()`/`refresh()` cannot wipe it first. */
    fun snapshotVaultForEncryption(vaultId: String, extraScannedPhotoIds: Set<String> = emptySet()): PeopleData {
        if (vaultId.isBlank()) return PhotoPeople.EMPTY
        val cur = data
        val extra = synchronized(fileLock) { (scannedByVault[vaultId].orEmpty() + extraScannedPhotoIds) }
        return PhotoPeople.subset(cur, setOf(vaultId), extra)
    }

    /**
     * Upgrades a space to E2EE:
     * - Forks any `personId` shared with other spaces into a fresh `personId` strictly scoped to [vaultId],
     *   preventing mixed-scope people from corrupting clustering or cross-contaminating open JSON.
     * - Writes plaintext open JSON excluding ALL encrypted vaults (never leaking sibling unlocked vaults!).
     * - Seals [vaultId]'s forked subset to its own `.bin` file when [model] holds the key; otherwise drops from memory.
     */
    fun onVaultEncrypted(vaultId: String, model: AppModel, preSnapshot: PeopleData? = null) {
        boundModelRef = WeakReference(model)
        val acc = activeAccount
        if (acc.isBlank() || vaultId.isBlank()) return
        purgeGen++
        stopScan()
        val key = model.repo.keyring.key(vaultId)
        val cur = data
        val rawVaultSubset = if (preSnapshot != null && (preSnapshot.faces.isNotEmpty() || preSnapshot.scanned.isNotEmpty())) {
            preSnapshot
        } else {
            PhotoPeople.subset(cur, setOf(vaultId))
        }
        val vaultPhotoIds = LinkedHashSet<String>().apply {
            addAll(rawVaultSubset.scanned)
            rawVaultSubset.faces.forEach { add(it.photoId) }
        }
        val curWithoutThisVault = PhotoPeople.excluding(cur, setOf(vaultId), vaultPhotoIds)
        val otherPersonIds = curWithoutThisVault.faces.mapTo(HashSet()) { it.personId }

        // Fork any personId that also exists in another vault so this encrypted vault's scope stays strictly isolated.
        val idRemap = HashMap<String, String>()
        for (p in rawVaultSubset.people) {
            if (p.id in otherPersonIds) {
                idRemap[p.id] = "person-${UUID.randomUUID()}"
            }
        }
        val forkedVaultSubset = if (idRemap.isEmpty()) {
            rawVaultSubset
        } else {
            rawVaultSubset.copy(
                faces = rawVaultSubset.faces.map { f -> idRemap[f.personId]?.let { f.copy(personId = it) } ?: f },
                people = rawVaultSubset.people.map { p -> idRemap[p.id]?.let { p.copy(id = it) } ?: p },
            )
        }

        val allEncrypted = encryptedVaultIds(model) + vaultId
        synchronized(fileLock) {
            if (activeAccount != acc) return
            val encScanned = HashSet<String>(vaultPhotoIds)
            for (vid in allEncrypted) scannedByVault[vid]?.let { encScanned.addAll(it) }
            // Plaintext open file MUST exclude ALL encrypted vaults and ALL of their scanned photo IDs.
            val openOnlyForDisk = PhotoPeople.excluding(curWithoutThisVault, allEncrypted, encScanned)
            openStoreFile(acc)?.let { f ->
                runCatching { f.writeTextAtomic(json.encodeToString(PeopleData.serializer(), openOnlyForDisk)) }
            }
            if (key != null) {
                loadedEncryptedVaults.add(vaultId)
                unreadableEncryptedVaults.remove(vaultId)
                val s = scannedByVault.getOrPut(vaultId) { HashSet() }
                s.addAll(vaultPhotoIds)
                if (forkedVaultSubset.faces.isNotEmpty() || forkedVaultSubset.scanned.isNotEmpty()) {
                    writeVaultFileLocked(acc, vaultId, key, forkedVaultSubset)
                }
            } else {
                loadedEncryptedVaults.remove(vaultId)
                scannedByVault.remove(vaultId)
            }
        }
        data = if (key != null) {
            PhotoPeople.merging(curWithoutThisVault, forkedVaultSubset)
        } else {
            avatarCache.evictAll()
            curWithoutThisVault
        }
    }

    /** Demotes a decrypted vault back to open storage: folds its faces into open JSON, then removes its `.bin` file. */
    fun onVaultDecrypted(vaultId: String, model: AppModel) {
        boundModelRef = WeakReference(model)
        val acc = activeAccount
        if (acc.isBlank() || vaultId.isBlank()) return
        purgeGen++
        stopScan()
        synchronized(fileLock) {
            loadedEncryptedVaults.remove(vaultId)
            unreadableEncryptedVaults.remove(vaultId)
            scannedByVault.remove(vaultId)
        }
        // Write open JSON first; delete the old `.bin` file only after open JSON persists cleanly.
        val openSaved = writePartitioned(acc, data, model)
        if (openSaved) {
            synchronized(fileLock) {
                vaultStoreFile(acc, vaultId)?.delete()
            }
        }
    }

    /** Removes all face clusters & deletes the sealed `.bin` file for a deleted vault. */
    fun forgetVault(vaultId: String) {
        if (vaultId.isBlank()) return
        val acc = activeAccount
        purgeGen++
        stopScan()
        val dropPhotos = HashSet<String>()
        synchronized(fileLock) {
            loadedEncryptedVaults.remove(vaultId)
            unreadableEncryptedVaults.remove(vaultId)
            scannedByVault.remove(vaultId)?.let { dropPhotos.addAll(it) }
            if (acc.isNotBlank()) vaultStoreFile(acc, vaultId)?.delete()
        }
        val next = PhotoPeople.excluding(data, setOf(vaultId), dropPhotos)
        avatarCache.evictAll()
        persist(next)
    }

    /** Removes all plaintext face crops belonging to `vaultId` (backwards-compatible helper). */
    fun purgeVault(vaultId: String) {
        if (vaultId.isBlank()) return
        val model = boundModelRef?.get()
        if (model != null && model.vault(vaultId)?.isEncrypted == true && model.repo.keyring.hasKey(vaultId)) {
            onVaultEncrypted(vaultId, model)
            return
        }
        purgeGen++
        val cur = data
        val dropPhotos = synchronized(fileLock) { scannedByVault.remove(vaultId) ?: emptySet() }
        val next = PhotoPeople.excluding(cur, setOf(vaultId), dropPhotos)
        if (next == cur && dropPhotos.isEmpty()) return
        stopScan()
        avatarCache.evictAll()
        persist(next)
    }

    private fun writeOpenOnly(accountId: String, next: PeopleData, model: AppModel?): Boolean {
        if (accountId.isBlank()) return false
        val f = openStoreFile(accountId) ?: return false
        val encIds = encryptedVaultIds(model)
        return synchronized(fileLock) {
            if (activeAccount != accountId) return@synchronized false
            val encScanned = HashSet<String>()
            for (vid in encIds) scannedByVault[vid]?.let { encScanned.addAll(it) }
            val openData = PhotoPeople.excluding(next, encIds, encScanned)
            runCatching {
                f.writeTextAtomic(json.encodeToString(PeopleData.serializer(), openData))
                true
            }.getOrDefault(false)
        }
    }

    private fun writePartitioned(accountId: String, next: PeopleData, model: AppModel? = boundModelRef?.get()): Boolean {
        if (accountId.isBlank()) return false
        val openFile = openStoreFile(accountId) ?: return false
        val encIds = encryptedVaultIds(model)
        return synchronized(fileLock) {
            if (activeAccount != accountId) return@synchronized false
            val encScanned = HashSet<String>()
            for (vid in encIds) scannedByVault[vid]?.let { encScanned.addAll(it) }
            val openData = PhotoPeople.excluding(next, encIds, encScanned)
            val openOk = runCatching {
                openFile.writeTextAtomic(json.encodeToString(PeopleData.serializer(), openData))
                true
            }.getOrDefault(false)

            // Seal each loaded encrypted vault strictly to its own `.bin` file; never touch unloaded/unreadable vaults.
            for (vid in loadedEncryptedVaults) {
                if (vid in unreadableEncryptedVaults) continue
                val key = model?.repo?.keyring?.key(vid) ?: continue
                val vaultScanned = scannedByVault[vid] ?: emptySet()
                val vaultData = PhotoPeople.subset(next, setOf(vid), vaultScanned)
                writeVaultFileLocked(accountId, vid, key, vaultData)
            }
            openOk
        }
    }

    private fun persist(next: PeopleData, model: AppModel? = boundModelRef?.get()) {
        data = next
        writePartitioned(activeAccount, next, model)
    }

    fun rename(personId: String, name: String) = persist(PhotoPeople.renamePerson(data, personId, name))

    fun merge(sourceId: String, targetId: String): Boolean {
        val model = boundModelRef?.get()
        val scopeFn: (String) -> String? = { vid -> vaultScopeOf(vid, model) }
        if (!PhotoPeople.canMergePeople(data, sourceId, targetId, scopeFn)) return false
        persist(PhotoPeople.mergePeople(data, sourceId, targetId, vaultScopeOf = scopeFn), model)
        return true
    }

    fun removeFace(faceId: String) = persist(PhotoPeople.removeFaceFromPerson(data, faceId))
    fun toggleHide(personId: String) = persist(PhotoPeople.toggleHidePerson(data, personId))
    fun evictAvatars() {
        avatarCache.evictAll()
    }

    fun clearAll() {
        purgeGen++
        stopScan()
        val acc = activeAccount
        synchronized(fileLock) {
            loadedEncryptedVaults.clear()
            unreadableEncryptedVaults.clear()
            scannedByVault.clear()
            if (acc.isNotBlank()) deleteAllVaultFilesLocked(acc)
        }
        persist(PhotoPeople.EMPTY)
        avatarCache.evictAll()
    }

    fun stopScan() {
        scanJob?.cancel()
        scanJob = null
        running = false
    }

    data class ScannablePhoto(val photoId: String, val displayId: String, val vaultId: String)

    /** True when [vaultId] is safe to scan right now (open space, or unlocked encrypted space whose sealed bundle loaded cleanly). */
    fun canScanVault(model: AppModel, vaultId: String): Boolean {
        val v = model.vault(vaultId) ?: return false
        if (v.id in model.lockedVaults) return false
        if (!v.isEncrypted) return true
        if (!model.repo.keyring.hasKey(v.id)) return false
        if (!isEncryptedVaultLoaded(v.id)) onVaultUnlocked(v.id, model)
        return isEncryptedVaultLoaded(v.id)
    }

    fun scanPhotos(model: AppModel, photos: List<ScannablePhoto>) {
        boundModelRef = WeakReference(model)
        if (running || photos.isEmpty()) return
        // Mount any unlocked encrypted vaults first so `data.scanned` includes their already-scanned photo IDs.
        val eligible = photos.filter { canScanVault(model, it.vaultId) }
        val scannedSet = data.scanned.toSet()
        val todo = eligible.filter { it.photoId !in scannedSet }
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
                    if (!canScanVault(model, item.vaultId)) continue
                    val startPurgeGen = purgeGen
                    val bmp = Attachments.bitmap(item.displayId, model, 800)
                    if (bmp != null) {
                        val detected = withContext(Dispatchers.Default) {
                            detectAndDescribe(detector, bmp, item)
                        }
                        if (detected != null && activeAccount == accountAtStart && purgeGen == startPurgeGen && canScanVault(model, item.vaultId)) {
                            val current = data
                            val scopeFn: (String) -> String? = { vid -> vaultScopeOf(vid, model) }
                            val next = withContext(Dispatchers.Default) {
                                PhotoPeople.assignFacesToPeople(current, detected, listOf(item.photoId), vaultScopeOf = scopeFn)
                            }
                            if (activeAccount == accountAtStart && purgeGen == startPurgeGen && canScanVault(model, item.vaultId)) {
                                if (model.vault(item.vaultId)?.isEncrypted == true) {
                                    synchronized(fileLock) {
                                        scannedByVault.getOrPut(item.vaultId) { HashSet() }.add(item.photoId)
                                    }
                                }
                                data = next
                                dirtyCount++
                                if (dirtyCount >= 10) {
                                    dirtyCount = 0
                                    withContext(Dispatchers.IO) { writePartitioned(accountAtStart, next, model) }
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
                        writePartitioned(accountAtStart, snapshot, model)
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
        val peopleData = PhotoPeopleStore.data
        val others = people.filter { other ->
            other.id != selected.id &&
                PhotoPeople.canMergePeople(peopleData, selected.id, other.id) { vid -> PhotoPeopleStore.vaultScopeOf(vid, model) }
        }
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
                                        if (PhotoPeopleStore.merge(selected.id, other.id)) {
                                            merging = false
                                            onSelect(other.id)
                                            model.say("Merged into ${other.name.ifBlank { "person" }}")
                                        } else {
                                            model.say("Can’t merge people across encrypted space boundaries")
                                        }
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
