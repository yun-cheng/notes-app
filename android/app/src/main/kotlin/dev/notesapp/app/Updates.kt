package dev.notesapp.app

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageInstaller
import android.os.Build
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
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.notesapp.core.AppUpdate
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL
import java.security.MessageDigest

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

    fun answer(c: Context, yes: Boolean) {
        asking = false
        if (!yes) return
        sent = true
        val settings = Intent(android.provider.Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, android.net.Uri.parse("package:${c.packageName}"))
        runCatching { c.startActivity(settings) }.onFailure { sent = false; said = "Allow Notes to install unknown apps in Android's settings, then try again." }
    }

    private const val CHANNEL = "updates"
    private const val NOTE = 2
    private val local get() = BuildConfig.UPDATES.startsWith("http://")
    private fun prefs(c: Context) = c.getSharedPreferences("updates", Context.MODE_PRIVATE)

    /** On coming to the app: looks, if it hasn't for a day. */
    suspend fun look(c: Context) {
        if (!on) return
        c.getSystemService(NotificationManager::class.java).cancel(NOTE)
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
        else if (found == null) found = prefs(c).getString("found", null)?.let { AppUpdate.parse(it, local) }?.takeIf(::newer)
    }

    private fun newer(u: AppUpdate) = u.code > BuildConfig.VERSION_CODE

    suspend fun check(c: Context, asked: Boolean = true) {
        if (step != Step.idle) return
        step = Step.checking
        said = null
        try {
            val text = withContext(Dispatchers.IO) {
                open(BuildConfig.UPDATES) { http ->
                    val out = java.io.ByteArrayOutputStream()
                    val buf = ByteArray(8192)
                    var total = 0
                    http.inputStream.use { stream ->
                        while (true) {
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
            val release = AppUpdate.parse(text, local) ?: throw IOException("Not a release")
            found = release.takeIf(::newer)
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

    private fun <T> open(url: String, read: (HttpURLConnection) -> T): T {
        var current = url
        for (hop in 0 until 5) {
            val parsed = URL(current)
            if (!local && !parsed.protocol.equals("https", ignoreCase = true)) {
                throw IOException("Refusing non-HTTPS update URL")
            }
            val http = parsed.openConnection() as HttpURLConnection
            http.connectTimeout = 15_000
            http.readTimeout = 30_000
            http.useCaches = false
            http.instanceFollowRedirects = false
            try {
                val code = http.responseCode
                if (code in 301..303 || code == 307 || code == 308) {
                    val loc = http.getHeaderField("Location") ?: throw IOException("Missing redirect Location")
                    current = URL(parsed, loc).toString()
                    continue
                }
                if (code != 200) throw IOException("Answered $code")
                return read(http)
            } finally {
                http.disconnect()
            }
        }
        throw IOException("Too many redirects")
    }

    /** Downloads the release straight into an install, checks it, and asks Android to put it in. */
    suspend fun install(c: Context) {
        if (!c.packageManager.canRequestPackageInstalls()) return run { asking = true }
        // The newest there is by now: one found days ago may have been followed by others.
        check(c, asked = false)
        val update = found ?: return
        if (step != Step.idle) return
        step = Step.downloading
        progress = 0f
        said = null
        val installer = c.packageManager.packageInstaller
        var id = -1
        try {
            withContext(Dispatchers.IO) {
                // One left from an update that was never finished.
                installer.mySessions.forEach { runCatching { installer.abandonSession(it.sessionId) } }
                val params = PackageInstaller.SessionParams(PackageInstaller.SessionParams.MODE_FULL_INSTALL)
                params.setAppPackageName(c.packageName)
                params.setSize(update.size)
                if (Build.VERSION.SDK_INT >= 31) params.setRequireUserAction(PackageInstaller.SessionParams.USER_ACTION_NOT_REQUIRED)
                id = installer.createSession(params)
                installer.openSession(id).use { session ->
                    val sum = MessageDigest.getInstance("SHA-256")
                    var size = 0L
                    session.openWrite("notes.apk", 0, update.size).use { out ->
                        open(update.url) { http ->
                            val bytes = ByteArray(64 * 1024)
                            while (true) {
                                val n = http.inputStream.read(bytes)
                                if (n < 0) break
                                size += n
                                if (size > update.size) throw IOException("Too long")
                                out.write(bytes, 0, n)
                                sum.update(bytes, 0, n)
                                progress = size.toFloat() / update.size
                            }
                        }
                        session.fsync(out)
                    }
                    if (size != update.size || sum.digest().joinToString("") { "%02x".format(it) } != update.sha256) throw IOException("Not what was published")
                    step = Step.installing
                    prefs(c).edit().putBoolean("updating", true).commit()
                    // Android adds its answer to the intent, so it has to be one it can change.
                    val flags = PendingIntent.FLAG_UPDATE_CURRENT or if (Build.VERSION.SDK_INT >= 31) PendingIntent.FLAG_MUTABLE else 0
                    session.commit(PendingIntent.getBroadcast(c, id, Intent(c, InstallReceiver::class.java), flags).intentSender)
                }
            }
        } catch (e: Exception) {
            if (id >= 0) runCatching { installer.abandonSession(id) }
            step = Step.idle
            if (e is CancellationException) throw e
            said = "The update couldn't be downloaded. Try again with a connection."
        }
    }

    /** What Android says of the install: that it needs the person's word, or that it didn't go in. Once it's in, this process is gone. */
    class InstallReceiver : BroadcastReceiver() {
        override fun onReceive(c: Context, intent: Intent) {
            when (intent.getIntExtra(PackageInstaller.EXTRA_STATUS, PackageInstaller.STATUS_FAILURE)) {
                PackageInstaller.STATUS_PENDING_USER_ACTION -> {
                    @Suppress("DEPRECATION") val ask = intent.getParcelableExtra<Intent>(Intent.EXTRA_INTENT) ?: return
                    runCatching { c.startActivity(ask.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)) }
                }
                PackageInstaller.STATUS_SUCCESS -> {}
                else -> {
                    prefs(c).edit().remove("updating").apply()
                    step = Step.idle
                    said = when (intent.getIntExtra(PackageInstaller.EXTRA_STATUS, 0)) {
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
            val notes = c.getSystemService(NotificationManager::class.java)
            notes.createNotificationChannel(NotificationChannel(CHANNEL, "App updates", NotificationManager.IMPORTANCE_DEFAULT))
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
    val context = androidx.compose.ui.platform.LocalContext.current.applicationContext
    Column(Modifier.fillMaxWidth().background(Theme.accentSoft).padding(top = top).padding(horizontal = 14.dp, vertical = 6.dp)) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(4.dp)) {
            Text(Updates.said ?: updateWords(), Modifier.weight(1f), fontSize = 14.sp, color = Theme.text)
            if (Updates.step == Updates.Step.idle || Updates.step == Updates.Step.checking) {
                TextButton(onClick = { Updates.later(context) }) { Text("Later", color = Theme.muted) }
                Button(onClick = { model.scope.launch { Updates.install(context) } }, enabled = Updates.step == Updates.Step.idle) { Text("Update") }
            }
        }
        if (Updates.step == Updates.Step.downloading) UpdateProgress()
    }
}

@Composable
private fun UpdateProgress() = LinearProgressIndicator({ Updates.progress }, Modifier.fillMaxWidth().padding(vertical = 8.dp), color = Theme.accent, trackColor = Theme.sunken)

private fun updateWords() = when (Updates.step) {
    Updates.Step.downloading -> "Downloading the new version…"
    Updates.Step.installing -> "Installing. Notes closes when it's done: open it again after."
    else -> "A new version is ready."
}

/** Why Android's settings are about to open, once. */
@Composable
fun UpdateQuestion() {
    if (!Updates.asking) return
    val context = androidx.compose.ui.platform.LocalContext.current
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
    val context = androidx.compose.ui.platform.LocalContext.current.applicationContext
    FormSection("App version") {
        FormText("Notes ${BuildConfig.VERSION_NAME}", muted = false)
        if (!Updates.on) return@FormSection
        val busy = Updates.step == Updates.Step.downloading || Updates.step == Updates.Step.installing
        (Updates.said ?: if (Updates.found != null || busy) updateWords() else null)?.let { FormText(it) }
        if (Updates.step == Updates.Step.downloading) Column(Modifier.padding(horizontal = 16.dp)) { UpdateProgress() }
        if (!busy) {
            if (Updates.found != null) FormButton("Update", enabled = Updates.step == Updates.Step.idle) { model.scope.launch { Updates.install(context) } }
            else FormButton(if (Updates.step == Updates.Step.checking) "Checking…" else "Check for updates", enabled = Updates.step == Updates.Step.idle) { model.scope.launch { Updates.check(context) } }
        }
    }
}
