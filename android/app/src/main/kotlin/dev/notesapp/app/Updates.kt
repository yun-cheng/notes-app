package dev.notesapp.app

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageInstaller
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Button
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.notesapp.core.AppUpdate
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL
import java.security.MessageDigest
import java.util.Locale

/**
 * Updates from inside the app, as it isn't in a store: about once a day it looks for a newer release on GitHub, and
 * Update downloads it and hands it to Android, which takes it only if it's signed with the same key. The first time,
 * Android wants Notes allowed to install apps, and a yes to the update; once Notes has updated itself, Android 12 and
 * later don't ask again. A dev build has none unless it's given where to look (`-Pupdates=http://localhost:8000/android.json`).
 */
object Updates {
    enum class Step { idle, checking, downloading, installing }

    val on get() = BuildConfig.UPDATES.isNotEmpty()
    /** A release newer than this one. */
    var found by mutableStateOf<AppUpdate?>(null)
        private set
    var step by mutableStateOf(Step.idle)
        private set
    /** How much of it has come, from 0 to 1. */
    var progress by mutableStateOf(0f)
        private set
    var downloadedBytes by mutableLongStateOf(0L)
        private set
    var totalBytes by mutableLongStateOf(0L)
        private set
    var statusDetail by mutableStateOf<String?>(null)
        private set
    /** Whether the last look got an answer, rather than failing. */
    var lookedWell = false
        private set
    /** What went wrong, or that there's nothing newer, for whoever asked. */
    var said by mutableStateOf<String?>(null)
        private set
    /** Later puts the bar off for a day; Settings still has it. */
    var put by mutableStateOf(false)
        private set

    /** Asking to be allowed to install, before anything is downloaded: Android's own question, in the middle of an install, drops it. */
    var asking by mutableStateOf(false)
        private set
    /** Gone to Android's settings for that: the update goes on once back. */
    private var sent = false
    @Volatile private var downloadJob: Job? = null

    fun cancel() {
        downloadJob?.cancel()
        downloadJob = null
    }

    fun answer(c: Context, yes: Boolean) {
        asking = false
        if (!yes) return
        sent = true
        val settings = Intent(android.provider.Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, android.net.Uri.parse("package:${c.packageName}"))
        runCatching { c.startActivity(settings) }.onFailure { sent = false; said = "Allow Notes to install unknown apps in Android's settings, then try again." }
    }

    private const val CHANNEL = "updates"
    private const val CHANNEL_PROGRESS = "updates_progress"
    private const val NOTE = 2
    private const val NOTE_PROGRESS = 3
    private const val NOTE_INSTALL = 4
    private const val ACTION_CANCEL_DOWNLOAD = "dev.notesapp.app.CANCEL_UPDATE_DOWNLOAD"
    private const val MAX_STALLED_ATTEMPTS = 5
    private const val MAX_DOWNLOAD_ATTEMPTS = 24
    private val RETRY_DELAYS_MS = longArrayOf(1_000L, 2_000L, 3_000L, 5_000L, 8_000L)
    private val local get() = BuildConfig.UPDATES.startsWith("http://")
    private fun prefs(c: Context) = c.getSharedPreferences("updates", Context.MODE_PRIVATE)

    /** On coming to the app: looks, if it hasn't for a day. */
    suspend fun look(c: Context) {
        if (!on) return
        val notes = c.getSystemService(NotificationManager::class.java)
        notes.cancel(NOTE)
        notes.cancel(NOTE_INSTALL)
        // Back from Android's own question, left without an answer: an install that's going on has closed the app by then.
        if (step == Step.installing) {
            delay(20_000)
            if (step == Step.installing) step = Step.idle
        }
        val now = System.currentTimeMillis()
        put = !AppUpdate.dayPast(prefs(c).getLong("later", 0), now)
        if (sent) {
            sent = false
            if (c.packageManager.canRequestPackageInstalls()) return install(c)
        }
        if (step == Step.idle && AppUpdate.dayPast(prefs(c).getLong("looked", 0), now)) check(c, asked = false)
        else if (found == null) {
            found = prefs(c).getString("found", null)
                ?.let { AppUpdate.parse(it, local)?.resolve(supportedAbis(), local) }
                ?.takeIf(::newer)
        }
    }

    private fun supportedAbis(): List<String> = Build.SUPPORTED_ABIS?.toList().orEmpty()

    private fun newer(u: AppUpdate) = u.code > BuildConfig.VERSION_CODE

    suspend fun check(c: Context, asked: Boolean = true, manifestUrl: String = BuildConfig.UPDATES) {
        if (step != Step.idle || manifestUrl.isEmpty()) return
        step = Step.checking
        said = null
        lookedWell = false
        val isLocal = manifestUrl.startsWith("http://")
        try {
            val text = withContext(Dispatchers.IO) {
                open(manifestUrl, allowHttp = isLocal) { http ->
                    val out = java.io.ByteArrayOutputStream()
                    val buf = ByteArray(8192)
                    var total = 0
                    http.inputStream.use { stream ->
                        while (true) {
                            currentCoroutineContext().ensureActive()
                            val n = stream.read(buf)
                            if (n < 0) break
                            total += n
                            if (total > 1024 * 1024) throw IOException("Update manifest too large")
                            out.write(buf, 0, n)
                        }
                    }
                    out.toString("UTF-8")
                }
            }
            val release = AppUpdate.parse(text, isLocal)?.resolve(supportedAbis(), isLocal) ?: throw IOException("Not a release")
            found = release.takeIf(::newer)
            lookedWell = true
            prefs(c).edit().putLong("looked", System.currentTimeMillis()).putString("found", text).apply()
            if (asked && found == null) said = "You have the latest version."
        } catch (e: CancellationException) {
            throw e
        } catch (_: Exception) {
            if (asked) said = "Couldn't check for a new version. Try again with a connection."
        } finally {
            step = Step.idle
        }
    }

    fun later(c: Context) {
        put = true
        said = null
        prefs(c).edit().putLong("later", System.currentTimeMillis()).apply()
    }

    private suspend fun <T> open(
        url: String,
        allowHttp: Boolean = local,
        headers: Map<String, String> = emptyMap(),
        allowStatuses: Set<Int> = setOf(200),
        readTimeoutMs: Int = 15_000,
        activeJob: Job? = null,
        read: suspend (HttpURLConnection) -> T,
    ): T {
        var current = url
        for (hop in 0 until 5) {
            val parsed = URL(current)
            if (!allowHttp && !parsed.protocol.equals("https", ignoreCase = true)) {
                throw IOException("Refusing non-HTTPS update URL")
            }
            val http = parsed.openConnection() as HttpURLConnection
            http.connectTimeout = 15_000
            http.readTimeout = readTimeoutMs
            http.useCaches = false
            http.instanceFollowRedirects = false
            for ((k, v) in headers) http.setRequestProperty(k, v)
            val handle = activeJob?.invokeOnCompletion {
                // Disconnect off the cancelling (often UI) thread so a synchronized HttpURLConnection.disconnect() never stalls Cancel.
                Thread { runCatching { http.disconnect() } }.apply { isDaemon = true; start() }
            }
            try {
                val code = http.responseCode
                if (code in 301..303 || code == 307 || code == 308) {
                    val loc = http.getHeaderField("Location") ?: throw IOException("Missing redirect Location")
                    current = URL(parsed, loc).toString()
                    continue
                }
                if (code !in allowStatuses) throw IOException("Answered $code")
                return read(http)
            } finally {
                handle?.dispose()
                runCatching { http.disconnect() }
            }
        }
        throw IOException("Too many redirects")
    }

    /**
     * Downloads [update] into `updates/` inside app cache using HTTP Range resume so switching apps,
     * slow links, or brief drops don't stall or restart from byte 0. Caller verifies SHA-256 before install.
     */
    internal suspend fun downloadToCache(
        update: AppUpdate,
        updatesDir: File,
        allowHttp: Boolean = local,
        onProgress: (downloaded: Long, total: Long, detail: String?) -> Unit = { _, _, _ -> },
    ): File = withContext(Dispatchers.IO) {
        updatesDir.mkdirs()
        val targetName = "notes-${update.code}.apk"
        val partName = "$targetName.part"
        updatesDir.listFiles()?.forEach { f ->
            if (f.name != targetName && f.name != partName) f.delete()
        }
        val target = File(updatesDir, targetName)
        val part = File(updatesDir, partName)
        if (target.exists()) {
            if (target.length() == update.size && sha256Of(target) == update.sha256) {
                onProgress(update.size, update.size, null)
                return@withContext target
            }
            target.delete()
        }
        var stalledAttempts = 0
        var totalAttempts = 0
        var verifiedRetryOnMismatch = false
        val job = currentCoroutineContext()[Job]
        while (true) {
            currentCoroutineContext().ensureActive()
            totalAttempts++
            if (part.exists()) {
                val len = part.length()
                if (len > update.size) part.delete()
                else if (len == update.size) {
                    if (sha256Of(part) == update.sha256) {
                        moveIntoPlace(part, target)
                        onProgress(update.size, update.size, null)
                        return@withContext target
                    }
                    part.delete()
                }
            }
            var offset = if (part.exists()) part.length() else 0L
            val startOffset = offset
            val usedResume = offset > 0L
            onProgress(offset, update.size, null)
            try {
                open(
                    url = update.url,
                    allowHttp = allowHttp,
                    headers = if (offset > 0L) mapOf("Range" to "bytes=$offset-") else emptyMap(),
                    allowStatuses = setOf(200, 206, 416),
                    activeJob = job,
                ) { http ->
                    when (http.responseCode) {
                        416 -> {
                            part.delete()
                            offset = 0L
                        }
                        206 -> {
                            val rangeStart = parseRangeStart(http.getHeaderField("Content-Range"))
                            if (rangeStart != null && rangeStart != offset) {
                                part.delete()
                                throw IOException("Unexpected Content-Range starting at $rangeStart (expected $offset)")
                            }
                            if (rangeStart == null && offset > 0L) {
                                part.delete()
                                throw IOException("Missing Content-Range for partial download")
                            }
                            offset = streamBody(http, part, append = true, startOffset = offset, expectedTotal = update.size, onProgress = onProgress)
                        }
                        else -> {
                            offset = streamBody(http, part, append = false, startOffset = 0L, expectedTotal = update.size, onProgress = onProgress)
                        }
                    }
                }
                if (offset == update.size && part.exists() && part.length() == update.size) {
                    if (sha256Of(part) == update.sha256) {
                        moveIntoPlace(part, target)
                        onProgress(update.size, update.size, null)
                        return@withContext target
                    }
                    part.delete()
                    if (!usedResume || verifiedRetryOnMismatch) throw BadDigestException("Not what was published")
                    verifiedRetryOnMismatch = true
                } else {
                    throw IOException("Incomplete download ($offset / ${update.size})")
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: BadDigestException) {
                throw e
            } catch (e: Exception) {
                currentCoroutineContext().ensureActive()
                val progressed = offset > startOffset
                if (progressed) stalledAttempts = 0 else stalledAttempts++
                if (stalledAttempts >= MAX_STALLED_ATTEMPTS || totalAttempts >= MAX_DOWNLOAD_ATTEMPTS) throw e
                val backoff = RETRY_DELAYS_MS[(stalledAttempts - 1).coerceIn(0, RETRY_DELAYS_MS.lastIndex)]
                val pct = if (update.size > 0L) (offset * 100L / update.size).coerceIn(0L, 100L) else 0L
                val detail = if (offset > 0L) "Connection interrupted, retrying… ($pct%)" else "Connection interrupted, retrying…"
                onProgress(offset, update.size, detail)
                delay(backoff)
            }
        }
        @Suppress("UNREACHABLE_CODE")
        error("Unreachable")
    }

    private suspend fun streamBody(
        http: HttpURLConnection,
        part: File,
        append: Boolean,
        startOffset: Long,
        expectedTotal: Long,
        onProgress: (Long, Long, String?) -> Unit,
    ): Long {
        var size = startOffset
        var lastEmitMs = 0L
        val bytes = ByteArray(64 * 1024)
        FileOutputStream(part, append).use { out ->
            http.inputStream.use { stream ->
                while (true) {
                    currentCoroutineContext().ensureActive()
                    val n = stream.read(bytes)
                    if (n < 0) break
                    size += n
                    if (size > expectedTotal) {
                        out.flush()
                        part.delete()
                        throw IOException("Too long")
                    }
                    out.write(bytes, 0, n)
                    val now = System.currentTimeMillis()
                    if (now - lastEmitMs >= 150L || size == expectedTotal) {
                        lastEmitMs = now
                        onProgress(size, expectedTotal, null)
                    }
                }
            }
            out.flush()
        }
        return size
    }

    private class BadDigestException(message: String) : IOException(message)

    private fun parseRangeStart(header: String?): Long? {
        if (header == null) return null
        val match = Regex("""bytes\s+(\d+)-\d+/(?:\d+|\*)""").find(header.trim()) ?: return null
        return match.groupValues[1].toLongOrNull()
    }

    private fun sha256Of(file: File): String {
        val sum = MessageDigest.getInstance("SHA-256")
        val buf = ByteArray(64 * 1024)
        file.inputStream().use { input ->
            while (true) {
                val n = input.read(buf)
                if (n < 0) break
                sum.update(buf, 0, n)
            }
        }
        return sum.digest().joinToString("") { "%02x".format(it) }
    }

    private fun moveIntoPlace(src: File, dst: File) {
        dst.delete()
        if (!src.renameTo(dst)) {
            src.copyTo(dst, overwrite = true)
            src.delete()
        }
    }

    /** Downloads the release with resume support (kept alive by DownloadService), checks SHA-256, and hands it to Android. */
    suspend fun install(c: Context, manifestUrl: String = BuildConfig.UPDATES) {
        if (step != Step.idle) return
        if (!c.packageManager.canRequestPackageInstalls()) {
            asking = true
            return
        }
        downloadJob = currentCoroutineContext()[Job]
        var id = -1
        val installer = c.packageManager.packageInstaller
        try {
            // The newest there is by now: one found days ago may have been followed by others.
            check(c, asked = false, manifestUrl = manifestUrl)
            val update = found ?: return
            if (step != Step.idle) return
            step = Step.downloading
            progress = 0f
            downloadedBytes = 0L
            totalBytes = update.size
            statusDetail = null
            said = null
            runCatching { c.startForegroundService(Intent(c, DownloadService::class.java)) }
            var lastNotifyMs = 0L
            val apk = downloadToCache(
                update = update,
                updatesDir = File(c.cacheDir, "updates"),
                allowHttp = manifestUrl.startsWith("http://"),
            ) { done, total, detail ->
                downloadedBytes = done
                totalBytes = total
                progress = if (total > 0L) (done.toFloat() / total).coerceIn(0f, 1f) else 0f
                statusDetail = detail
                val now = System.currentTimeMillis()
                if (now - lastNotifyMs >= 500L || detail != null || done == total) {
                    lastNotifyMs = now
                    notifyDownloadProgress(c)
                }
            }
            withContext(Dispatchers.IO) {
                // One left from an update that was never finished.
                installer.mySessions.forEach { runCatching { installer.abandonSession(it.sessionId) } }
                val params = PackageInstaller.SessionParams(PackageInstaller.SessionParams.MODE_FULL_INSTALL)
                params.setAppPackageName(c.packageName)
                params.setSize(apk.length())
                if (Build.VERSION.SDK_INT >= 31) params.setRequireUserAction(PackageInstaller.SessionParams.USER_ACTION_NOT_REQUIRED)
                id = installer.createSession(params)
                installer.openSession(id).use { session ->
                    session.openWrite("notes.apk", 0, apk.length()).use { out ->
                        val bytes = ByteArray(64 * 1024)
                        apk.inputStream().use { input ->
                            while (true) {
                                currentCoroutineContext().ensureActive()
                                val n = input.read(bytes)
                                if (n < 0) break
                                out.write(bytes, 0, n)
                            }
                        }
                        session.fsync(out)
                    }
                    stopDownloadService(c)
                    step = Step.installing
                    statusDetail = null
                    prefs(c).edit().putBoolean("updating", true).commit()
                    // Android adds its answer to the intent, so it has to be one it can change.
                    val flags = PendingIntent.FLAG_UPDATE_CURRENT or if (Build.VERSION.SDK_INT >= 31) PendingIntent.FLAG_MUTABLE else 0
                    session.commit(PendingIntent.getBroadcast(c, id, Intent(c, InstallReceiver::class.java), flags).intentSender)
                }
            }
            apk.delete()
        } catch (e: CancellationException) {
            if (id >= 0) runCatching { installer.abandonSession(id) }
            stopDownloadService(c)
            resetDownloadUi()
            throw e
        } catch (_: Exception) {
            if (id >= 0) runCatching { installer.abandonSession(id) }
            stopDownloadService(c)
            resetDownloadUi()
            said = "The update couldn't be downloaded. Try again with a connection."
        } finally {
            downloadJob = null
        }
    }

    internal fun resetForTest() {
        cancel()
        found = null
        said = null
        put = false
        asking = false
        sent = false
        resetDownloadUi()
    }

    private fun resetDownloadUi() {
        step = Step.idle
        progress = 0f
        downloadedBytes = 0L
        totalBytes = 0L
        statusDetail = null
    }

    private fun ensureChannels(c: Context) {
        val notes = c.getSystemService(NotificationManager::class.java)
        notes.createNotificationChannel(NotificationChannel(CHANNEL, "App updates", NotificationManager.IMPORTANCE_DEFAULT))
        notes.createNotificationChannel(NotificationChannel(CHANNEL_PROGRESS, "App update download", NotificationManager.IMPORTANCE_LOW))
    }

    private fun buildProgressNotification(c: Context): Notification {
        ensureChannels(c)
        val open = PendingIntent.getActivity(c, NOTE_PROGRESS, Intent(c, MainActivity::class.java), PendingIntent.FLAG_IMMUTABLE)
        val cancel = PendingIntent.getService(
            c,
            NOTE_PROGRESS,
            Intent(c, DownloadService::class.java).setAction(ACTION_CANCEL_DOWNLOAD),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val pct = (progress * 100f).toInt().coerceIn(0, 100)
        val body = updateWords()
        val builder = Notification.Builder(c, CHANNEL_PROGRESS)
            .setSmallIcon(android.R.drawable.stat_sys_download)
            .setContentTitle("Downloading Notes update")
            .setContentText(body)
            .setContentIntent(open)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .addAction(Notification.Action.Builder(null, "Cancel", cancel).build())
        if (totalBytes > 0L) builder.setProgress(100, pct, false) else builder.setProgress(100, 0, true)
        return builder.build()
    }

    private fun notifyDownloadProgress(c: Context) {
        if (step != Step.downloading) return
        runCatching { c.getSystemService(NotificationManager::class.java).notify(NOTE_PROGRESS, buildProgressNotification(c)) }
    }

    private fun stopDownloadService(c: Context) {
        runCatching { c.stopService(Intent(c, DownloadService::class.java)) }
        runCatching { c.getSystemService(NotificationManager::class.java).cancel(NOTE_PROGRESS) }
    }

    /** Keeps the app active with a foreground notification while a large release APK downloads. */
    class DownloadService : Service() {
        override fun onBind(intent: Intent?): IBinder? = null

        override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
            val note = buildProgressNotification(this)
            if (Build.VERSION.SDK_INT >= 29) startForeground(NOTE_PROGRESS, note, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC)
            else startForeground(NOTE_PROGRESS, note)
            if (intent?.action == ACTION_CANCEL_DOWNLOAD) {
                cancel()
                stopForeground(STOP_FOREGROUND_REMOVE)
                stopSelf()
                return START_NOT_STICKY
            }
            if (step != Step.downloading) {
                stopForeground(STOP_FOREGROUND_REMOVE)
                stopSelf()
            }
            return START_NOT_STICKY
        }

        override fun onTimeout(startId: Int, fgsType: Int) {
            cancel()
            stopForeground(STOP_FOREGROUND_REMOVE)
            stopSelf()
        }
    }

    /** What Android says of the install: that it needs the person's word, or that it didn't go in. Once it's in, this process is gone. */
    class InstallReceiver : BroadcastReceiver() {
        override fun onReceive(c: Context, intent: Intent) {
            when (val status = intent.getIntExtra(PackageInstaller.EXTRA_STATUS, PackageInstaller.STATUS_FAILURE)) {
                PackageInstaller.STATUS_PENDING_USER_ACTION -> {
                    val ask = if (Build.VERSION.SDK_INT >= 33) intent.getParcelableExtra(Intent.EXTRA_INTENT, Intent::class.java)
                    else @Suppress("DEPRECATION") intent.getParcelableExtra(Intent.EXTRA_INTENT)
                    ask ?: return
                    val prompt = ask.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                    runCatching { c.startActivity(prompt) }
                    // Fallback if Android blocked starting the installer prompt while the app was backgrounded.
                    ensureChannels(c)
                    val tap = PendingIntent.getActivity(c, NOTE_INSTALL, prompt, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
                    val note = Notification.Builder(c, CHANNEL)
                        .setSmallIcon(android.R.drawable.stat_sys_download_done)
                        .setContentTitle("Notes update ready")
                        .setContentText("Tap to finish installing the new version.")
                        .setContentIntent(tap)
                        .setAutoCancel(true)
                        .build()
                    runCatching { c.getSystemService(NotificationManager::class.java).notify(NOTE_INSTALL, note) }
                }
                PackageInstaller.STATUS_SUCCESS -> {}
                else -> {
                    prefs(c).edit().remove("updating").apply()
                    resetDownloadUi()
                    said = when (status) {
                        PackageInstaller.STATUS_FAILURE_ABORTED -> null
                        PackageInstaller.STATUS_FAILURE_STORAGE -> "There isn't enough room on this device to update."
                        else -> "Android couldn't install the update."
                    }
                }
            }
        }
    }

    /** The new version is in, and Android closed the app to do it: a way back. */
    class UpdatedReceiver : BroadcastReceiver() {
        override fun onReceive(c: Context, intent: Intent) {
            if (intent.action != Intent.ACTION_MY_PACKAGE_REPLACED || !prefs(c).getBoolean("updating", false)) return
            prefs(c).edit().remove("updating").remove("found").apply()
            ensureChannels(c)
            val notes = c.getSystemService(NotificationManager::class.java)
            notes.cancel(NOTE_PROGRESS)
            notes.cancel(NOTE_INSTALL)
            val open = PendingIntent.getActivity(c, NOTE, Intent(c, MainActivity::class.java), PendingIntent.FLAG_IMMUTABLE)
            val note = Notification.Builder(c, CHANNEL).setSmallIcon(android.R.drawable.stat_sys_download_done)
                .setContentTitle("Notes is up to date").setContentText("Tap to open it again.").setContentIntent(open).setAutoCancel(true).build()
            runCatching { notes.notify(NOTE, note) }
        }
    }
}

/** A newer version is ready: Update, or Later. Over the page, as `SessionBanner`. */
@Composable
fun UpdateBanner(top: androidx.compose.ui.unit.Dp) {
    val model = LocalModel.current
    val context = LocalContext.current.applicationContext
    Column(Modifier.fillMaxWidth().background(Theme.accentSoft).padding(top = top).padding(horizontal = 14.dp, vertical = 6.dp)) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(4.dp)) {
            Text(Updates.said ?: updateWords(), Modifier.weight(1f), fontSize = 14.sp, color = Theme.text)
            if (Updates.step == Updates.Step.idle || Updates.step == Updates.Step.checking) {
                TextButton(onClick = { Updates.later(context) }) { Text("Later", color = Theme.muted) }
                Button(onClick = { model.scope.launch { Updates.install(context) } }, enabled = Updates.step == Updates.Step.idle) { Text("Update") }
            } else if (Updates.step == Updates.Step.downloading) {
                TextButton(onClick = { Updates.cancel() }) { Text("Cancel", color = Theme.muted) }
            }
        }
        if (Updates.step == Updates.Step.downloading) UpdateProgress()
    }
}

/** The owner paused this version for a fault in it (`AppPause`): nothing goes up until it's updated, so there's no Later. */
@Composable
fun PausedBanner(words: String, top: androidx.compose.ui.unit.Dp) {
    val model = LocalModel.current
    val context = LocalContext.current.applicationContext
    val busy = Updates.step != Updates.Step.idle
    var none by remember { mutableStateOf(false) }
    Column(
        Modifier.fillMaxWidth().background(Theme.accentSoft).padding(top = top).padding(horizontal = 14.dp, vertical = 8.dp),
        verticalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        Text(words, fontSize = 14.sp, color = Theme.text)
        if (!Updates.on) return@Column
        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
            val said = if (none && !busy) "A fixed version isn't out yet. Try again later." else if (busy) updateWords() else Updates.said
            Text(said.orEmpty(), Modifier.weight(1f), fontSize = 13.sp, color = Theme.muted)
            Button(
                onClick = {
                    model.scope.launch {
                        Updates.check(context)
                        none = Updates.found == null && Updates.lookedWell
                        if (Updates.found != null) Updates.install(context)
                    }
                },
                enabled = !busy,
            ) { Text("Update") }
        }
        if (Updates.step == Updates.Step.downloading) UpdateProgress()
    }
}

@Composable
private fun UpdateProgress() = LinearProgressIndicator({ Updates.progress }, Modifier.fillMaxWidth().padding(vertical = 8.dp), color = Theme.accent, trackColor = Theme.sunken)

private fun formatMb(bytes: Long): String = String.format(Locale.US, "%.1f", bytes / (1024.0 * 1024.0))

internal fun updateWords() = when (Updates.step) {
    Updates.Step.checking -> if (Updates.found != null) "Starting download…" else "Checking…"
    Updates.Step.downloading -> Updates.statusDetail ?: if (Updates.totalBytes > 0L) {
        val pct = (Updates.progress * 100f).toInt().coerceIn(0, 100)
        "Downloading ${formatMb(Updates.downloadedBytes)} / ${formatMb(Updates.totalBytes)} MB ($pct%)"
    } else "Downloading the new version…"
    Updates.Step.installing -> "Installing. Notes closes when it's done: open it again after."
    else -> "A new version is ready."
}

/** Why Android's settings are about to open, once. */
@Composable
fun UpdateQuestion() {
    if (!Updates.asking) return
    val context = LocalContext.current
    androidx.compose.material3.AlertDialog(
        onDismissRequest = { Updates.answer(context, false) },
        title = { Text("Let Notes update itself") },
        text = { Text("Android asks for this once. In the settings that open, turn on “Allow from this source”, then go back.") },
        confirmButton = { TextButton(onClick = { Updates.answer(context, true) }) { Text("Open settings", color = Theme.accent) } },
        dismissButton = { TextButton(onClick = { Updates.answer(context, false) }) { Text("Cancel", color = Theme.muted) } },
        containerColor = Theme.raised,
    )
}

/** This version, and a newer one if there is, at the foot of Settings. */
@Composable
fun UpdateSection() {
    val model = LocalModel.current
    val context = LocalContext.current.applicationContext
    FormSection("App version") {
        FormText("Notes ${BuildConfig.VERSION_NAME}", muted = false)
        if (!Updates.on) return@FormSection
        val busy = Updates.step == Updates.Step.downloading || Updates.step == Updates.Step.installing
        (Updates.said ?: if (Updates.found != null || busy) updateWords() else null)?.let { FormText(it) }
        if (Updates.step == Updates.Step.downloading) {
            Column(Modifier.padding(horizontal = 16.dp)) { UpdateProgress() }
            FormButton("Cancel download") { Updates.cancel() }
        }
        if (!busy) {
            if (Updates.found != null) FormButton("Update", enabled = Updates.step == Updates.Step.idle) { model.scope.launch { Updates.install(context) } }
            else FormButton(if (Updates.step == Updates.Step.checking) "Checking…" else "Check for updates", enabled = Updates.step == Updates.Step.idle) { model.scope.launch { Updates.check(context) } }
        }
    }
}
