package dev.notesapp.app

import android.app.Application
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.PowerManager
import android.view.KeyEvent
import android.view.MotionEvent
import android.view.WindowManager
import androidx.core.content.IntentCompat
import androidx.fragment.app.FragmentActivity
import androidx.activity.SystemBarStyle
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.staticCompositionLocalOf
import kotlinx.coroutines.launch

val LocalModel = staticCompositionLocalOf<AppModel> { error("No model") }

/** Times written as the phone's own: 12- or 24-hour, in its language. */
internal fun followClock(context: android.content.Context) {
    val pattern = android.text.format.DateFormat.getBestDateTimePattern(
        java.util.Locale.getDefault(), if (android.text.format.DateFormat.is24HourFormat(context)) "Hm" else "hm",
    )
    dev.notesapp.core.ClockTime.pattern = pattern.takeIf { runCatching { java.time.format.DateTimeFormatter.ofPattern(it) }.isSuccess }
}

class NotesApplication : Application() {
    lateinit var model: AppModel

    override fun onCreate() {
        super.onCreate()
        dev.notesapp.core.AppPause.app = "android ${BuildConfig.VERSION_NAME}"
        Feedback.watchForCrashes(this)
        Drafts.init(this)
        Settings.init(this)
        PlaceNames.init(this)
        Attachments.init(this)
        PhotoPeopleStore.init(this)
        TelegramLiveService.init(this)
        LinkPreviews.init(this)
        FeedInteractionsStore.init(this)
        ViewOnceState.init(this)
        followClock(this)
        model = AppModel(this, BuildConfig.SERVER)
        model.syncPeriodically()
        // Defer WorkManager, notification channel, and link-preview cache decoding off the main thread at cold launch.
        model.scope.launch(kotlinx.coroutines.Dispatchers.IO) {
            Reminders.channel(this@NotesApplication)
            BackgroundSync.plan(this@NotesApplication)
            LinkPreviews.load()
        }
    }
}

// A FragmentActivity, as the fingerprint sheet needs one; it's a ComponentActivity too.
class MainActivity : FragmentActivity() {
    private val model get() = (application as NotesApplication).model

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        FeedbackButton.start(this)
        if (savedInstanceState == null) handle(intent)
        setContent {
            val dark = appDark()
            androidx.compose.runtime.LaunchedEffect(dark) {
                val barStyle = if (dark) {
                    SystemBarStyle.dark(android.graphics.Color.TRANSPARENT)
                } else {
                    SystemBarStyle.light(android.graphics.Color.TRANSPARENT, android.graphics.Color.TRANSPARENT)
                }
                enableEdgeToEdge(statusBarStyle = barStyle, navigationBarStyle = barStyle)
                applySystemBarAppearance(window, dark, windowBgColor = if (dark) DarkPalette.bg else LightPalette.bg)
            }
            // Keep unlocked private spaces out of Android Recents / screenshots.
            val hasUnlockedPrivate = model.openVaults.isNotEmpty()
            androidx.compose.runtime.LaunchedEffect(hasUnlockedPrivate) {
                if (hasUnlockedPrivate) {
                    window.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
                } else {
                    window.clearFlags(WindowManager.LayoutParams.FLAG_SECURE)
                }
            }
            NotesTheme {
                CompositionLocalProvider(LocalModel provides model) { Root() }
            }
            // Tells Android when the journal first shows entries (the preview, or all of them), as its measure of a
            // launch: `adb logcat` says "Fully drawn" with the time since the app was opened.
            val drawn = model.preview != null || model.loaded
            androidx.compose.runtime.LaunchedEffect(drawn) { if (drawn) reportFullyDrawn() }
        }
    }

    override fun onDestroy() {
        FeedbackButton.stop(this)
        super.onDestroy()
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        handle(intent)
    }

    // Any touch or key press resets the open vaults' idle lock timer, as the web's clicks and keys do.
    override fun dispatchTouchEvent(ev: MotionEvent): Boolean {
        if (ev.actionMasked == MotionEvent.ACTION_DOWN) model.touchVaults()
        return super.dispatchTouchEvent(ev)
    }

    override fun dispatchKeyEvent(event: KeyEvent): Boolean {
        if (event.action == KeyEvent.ACTION_DOWN) {
            model.touchVaults()
            if (model.phase == AppModel.Phase.signedIn && !model.addingAccount) {
                val shortcut = classifyGlobalShortcut(
                    event.keyCode,
                    event.isCtrlPressed || event.isMetaPressed,
                    event.isShiftPressed,
                    event.unicodeChar,
                    outsideTextInput = false,
                )
                if (handleGlobalShortcut(model, shortcut, closeEntryOnEscape = false)) return true
            }
        }
        return super.dispatchKeyEvent(event)
    }

    /** Set while an internal picker or chooser the app opened is in front, NOT an external browser tab. */
    private var ownScreen = false
    private var pickerLockJob: kotlinx.coroutines.Job? = null

    private fun isInternalPickerIntent(intent: Intent?): Boolean {
        intent ?: return false
        if (intent.component?.packageName == packageName) return true
        val action = intent.action ?: return false
        return action == Intent.ACTION_GET_CONTENT ||
            action == Intent.ACTION_OPEN_DOCUMENT ||
            action == Intent.ACTION_OPEN_DOCUMENT_TREE ||
            action == Intent.ACTION_CREATE_DOCUMENT ||
            action == Intent.ACTION_PICK ||
            action == Intent.ACTION_CHOOSER ||
            action == "android.provider.action.PICK_IMAGES" ||
            action == "androidx.activity.result.contract.action.PICK_IMAGES" ||
            action == "android.content.pm.action.REQUEST_PERMISSIONS" ||
            action == android.provider.MediaStore.ACTION_IMAGE_CAPTURE ||
            action == android.provider.MediaStore.ACTION_VIDEO_CAPTURE
    }

    override fun startActivity(intent: Intent, options: Bundle?) {
        ownScreen = isInternalPickerIntent(intent)
        try {
            super.startActivity(intent, options)
        } catch (e: Exception) {
            ownScreen = false
            throw e
        }
    }

    @Deprecated("Called by the activity result launchers, which open the pickers")
    override fun startActivityForResult(intent: Intent, requestCode: Int, options: Bundle?) {
        ownScreen = isInternalPickerIntent(intent)
        try {
            @Suppress("DEPRECATION") super.startActivityForResult(intent, requestCode, options)
        } catch (e: Exception) {
            ownScreen = false
            throw e
        }
    }

    // In multi-window / split-screen / desktop modes on Android 10+, tapping another app's window revokes
    // top-resumed focus without firing onUserLeaveHint(). In-app Compose dialogs/menus do not trigger this.
    override fun onTopResumedActivityChanged(isTopResumedActivity: Boolean) {
        super.onTopResumedActivityChanged(isTopResumedActivity)
        if (!isTopResumedActivity && VaultGuard.lockOnSpaceLeave && !ownScreen && !VaultGuard.biometricPromptActive) {
            model.lockAll()
        }
    }

    override fun onPause() {
        super.onPause()
        if (Build.VERSION.SDK_INT < 29 && VaultGuard.lockOnSpaceLeave && !ownScreen && !VaultGuard.biometricPromptActive) {
            model.lockAll()
        }
    }

    // Leaving the app (Home, switching to another app, or opening an external browser tab) locks every private vault,
    // as the web's do when the page is hidden. Android gives the same hint when the app opens an internal media/file
    // picker or permission sheet, so those alone are exempted while the idle timer keeps running. Keep `ownScreen`
    // set until `onStop`/`onResume` so `onTopResumedActivityChanged(false)` / `onPause()` fired right after
    // `onUserLeaveHint()` also see the exemption.
    override fun onUserLeaveHint() {
        super.onUserLeaveHint()
        if (!ownScreen) model.lockAll()
    }

    override fun onStop() {
        super.onStop()
        val wasOwnScreen = ownScreen
        ownScreen = false
        model.setLiveActive(false)
        model.flushTelemetry()
        val interactive = (getSystemService(POWER_SERVICE) as PowerManager).isInteractive
        // Lock on every background stop (covering notification-shade switches and incoming calls where
        // onUserLeaveHint() never fires), except during configuration changes, biometric prompts, or active
        // internal pickers (which still arm a bounded fallback timer so vaults never stay unlocked indefinitely).
        if (!isChangingConfigurations && !VaultGuard.biometricPromptActive) {
            if (!wasOwnScreen || !interactive) {
                pickerLockJob?.cancel()
                pickerLockJob = null
                model.lockAll()
            } else {
                pickerLockJob?.cancel()
                val graceMs = VaultGuard.idleMs ?: 120_000L
                pickerLockJob = model.scope.launch {
                    kotlinx.coroutines.delay(graceMs)
                    model.lockAll()
                }
            }
        }
    }

    override fun onStart() {
        super.onStart()
        followClock(this)
        pickerLockJob?.cancel()
        pickerLockJob = null
    }

    override fun onResume() {
        super.onResume()
        ownScreen = false
        pickerLockJob?.cancel()
        pickerLockJob = null
        model.newDay()
        model.setLiveActive(true)
        model.scope.launch { Updates.look(applicationContext) }
        model.scope.launch { Feedback.look(applicationContext, model) }
        // Initial launch already runs refresh() + sync() in AppModel.begin(); avoid contending with it on first resume.
        if (model.loaded) {
            model.scope.launchSync(model)
            model.entryReminders.refresh()
            TelegramLiveService.ensureConnected(model)
        }
    }

    /** A reminder opens its todo; a chat notification opens its shared vault; shared text/media/files go into the journal box; Google Drive's answer is said. */
    private fun handle(intent: Intent?) {
        intent ?: return
        if (intent.getBooleanExtra(CallForegroundService.EXTRA_RETURN_TO_CALL, false)) {
            model.calls.minimized = false
            intent.removeExtra(CallForegroundService.EXTRA_RETURN_TO_CALL)
        }
        intent.getStringExtra("cardId")?.let { cid ->
            if (model.loaded) {
                val lockedVid = model.index.lockedCards[cid]
                if (lockedVid == null || model.vault(lockedVid)?.hidden != true) {
                    model.openEntry = cid
                }
            } else {
                model.pendingOpenEntry = cid
            }
        }
        intent.getStringExtra("vaultId")?.let { vid ->
            if (model.loaded) {
                val v = model.vault(vid)
                if (v == null || !v.hidden || vid in model.openVaults) {
                    model.page = v?.let { Page.forSpace(it, vid in model.lockedVaults) }
                        ?: Page.Journal(dev.notesapp.core.StreamFilter(vaultId = vid))
                }
            } else {
                model.pendingOpenVault = vid
            }
        }
        if (intent.action == Intent.ACTION_SEND || intent.action == Intent.ACTION_SEND_MULTIPLE) {
            val subject = intent.getStringExtra(Intent.EXTRA_SUBJECT)?.trim().orEmpty()
            val text = intent.getStringExtra(Intent.EXTRA_TEXT)?.trim().orEmpty()
            val combined = when {
                subject.isNotEmpty() && text.isNotEmpty() && !text.contains(subject) -> "$subject\n$text"
                text.isNotEmpty() -> text
                subject.isNotEmpty() -> subject
                else -> ""
            }
            if (combined.isNotEmpty()) model.sharedText = combined
            val uris = extractSharedUris(intent)
            if (uris.isNotEmpty()) model.sharedUris = uris
        }
        val data = intent.data
        if (data?.scheme == BuildConfig.APP_SCHEME && data.host == "drive") {
            model.say(driveResult(data.getQueryParameter("result")))
            model.driveReturned++
            intent.data = null
        } else if (data != null) {
            val path = data.path.orEmpty()
            val folderToken = when {
                data.scheme == BuildConfig.APP_SCHEME && data.host == "join-folder" -> path.trimStart('/').takeIf { it.isNotEmpty() }
                path.startsWith("/join-folder/") -> path.removePrefix("/join-folder/").substringBefore('/').takeIf { it.isNotEmpty() }
                else -> null
            }
            val joinToken = if (folderToken == null) {
                when {
                    data.scheme == BuildConfig.APP_SCHEME && data.host == "join" -> path.trimStart('/').takeIf { it.isNotEmpty() }
                    else -> dev.notesapp.core.Aliases.parseJoinToken(data.toString())
                }
            } else null
            if (folderToken != null) {
                model.pendingJoinFolderToken = folderToken
                intent.data = null
            } else if (joinToken != null) {
                model.pendingJoinToken = joinToken
                intent.data = null
            } else {
                val callToken = when {
                    data.scheme == BuildConfig.APP_SCHEME && data.host == "call" -> path.trimStart('/').takeIf { it.isNotEmpty() }
                    else -> dev.notesapp.core.Calls.parseCallToken(data.toString())
                }
                if (callToken != null) {
                    if (model.phase == AppModel.Phase.loading) {
                        model.pendingGuestCallToken = callToken
                    } else {
                        model.calls.openGuestCall(callToken)
                    }
                    intent.data = null
                } else if (data.scheme == BuildConfig.APP_SCHEME && data.host == "journal") {
                    val entryId = path.trimStart('/').takeIf { it.isNotEmpty() }
                    if (entryId != null) {
                        if (model.loaded) {
                            val lockedVid = model.index.lockedCards[entryId]
                            if (lockedVid == null || model.vault(lockedVid)?.hidden != true) {
                                model.openEntry = entryId
                            }
                        } else {
                            model.pendingOpenEntry = entryId
                        }
                        intent.data = null
                    }
                } else if (data.scheme == BuildConfig.APP_SCHEME && data.host == "capture") {
                    val capTitle = data.getQueryParameter("title")?.trim().orEmpty()
                    val capUrl = data.getQueryParameter("url")?.trim().orEmpty()
                    val capText = data.getQueryParameter("text")?.trim().orEmpty()
                    val capVault = data.getQueryParameter("vault")?.trim().orEmpty()
                    val todoRaw = data.getQueryParameter("todo")?.trim().orEmpty()
                    val isTodo = todoRaw == "1" || todoRaw.equals("true", ignoreCase = true) ||
                        data.getQueryParameter("type").equals("todo", ignoreCase = true)
                    if (capVault.isNotEmpty()) {
                        if (model.loaded) {
                            model.findCaptureVault(capVault)?.let {
                                model.page = Page.Journal(dev.notesapp.core.StreamFilter(vaultId = it.id))
                            }
                        } else {
                            model.pendingCaptureVault = capVault
                        }
                    }
                    val pieces = buildList {
                        if (capTitle.isNotEmpty()) add(capTitle)
                        if (capUrl.isNotEmpty() && !capText.contains(capUrl)) add(capUrl)
                        if (capText.isNotEmpty()) add(capText)
                    }
                    if (pieces.isNotEmpty()) {
                        val combined = pieces.joinToString("\n")
                        model.sharedText = if (isTodo && !combined.startsWith("[ ] ")) "[ ] $combined" else combined
                    }
                    intent.data = null
                }
            }
        }
    }
}

/** Collects shared content URIs from `ACTION_SEND` / `ACTION_SEND_MULTIPLE` (EXTRA_STREAM or ClipData), preserving order. */
internal fun extractSharedUris(intent: Intent): List<Uri> {
    val out = LinkedHashSet<Uri>()
    when (intent.action) {
        Intent.ACTION_SEND -> {
            IntentCompat.getParcelableExtra(intent, Intent.EXTRA_STREAM, Uri::class.java)?.let(out::add)
        }
        Intent.ACTION_SEND_MULTIPLE -> {
            IntentCompat.getParcelableArrayListExtra(intent, Intent.EXTRA_STREAM, Uri::class.java)?.filterNotNull()?.let(out::addAll)
        }
    }
    if (out.isEmpty()) {
        val clip = intent.clipData
        if (clip != null) {
            for (i in 0 until clip.itemCount) clip.getItemAt(i)?.uri?.let(out::add)
        }
    }
    return out.toList()
}

private fun kotlinx.coroutines.CoroutineScope.launchSync(model: AppModel) = launch {
    model.refresh()
    model.sync?.sync()
    Drafts.sync()
    model.syncFeedReads()
}
