package dev.notesapp.app

import android.app.Activity
import android.content.Context
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.PixelFormat
import android.graphics.Rect
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.view.Gravity
import android.view.MotionEvent
import android.view.PixelCopy
import android.view.SurfaceView
import android.view.View
import android.view.ViewGroup
import android.view.ViewTreeObserver
import android.view.Window
import android.view.WindowManager
import android.view.inspector.WindowInspector
import android.widget.FrameLayout
import androidx.activity.ComponentActivity
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Feedback
import androidx.compose.material3.Icon
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.ComposeView
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.DialogWindowProvider
import androidx.lifecycle.setViewTreeLifecycleOwner
import androidx.lifecycle.setViewTreeViewModelStoreOwner
import androidx.savedstate.setViewTreeSavedStateRegistryOwner
import dev.notesapp.core.Crash
import dev.notesapp.core.NewReport
import dev.notesapp.core.ReportKind
import dev.notesapp.core.Reports
import dev.notesapp.core.ReportsWaiting
import dev.notesapp.core.Trail
import dev.notesapp.core.json
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.async
import kotlinx.coroutines.suspendCancellableCoroutine
import java.io.File
import kotlin.coroutines.resume
import kotlin.math.hypot

/** Problems and suggestions sent from inside the app, as the web's `state/reports.ts`: the form asked for, what's new, and what waits for a connection. */
object Feedback {
    /** The form asked for, with the picture of the screen it's about when it was asked for there, or the crash it's about. */
    class Asked(val kind: ReportKind, val screen: Deferred<Shot?>? = null, val crash: Crash? = null)

    var asked by mutableStateOf<Asked?>(null)
        private set
    /** What's written and not sent, kept while the app runs, so a look back at the page doesn't lose it. */
    var draft = ""
    var draftShots = emptyList<Shot>()
    /** How many of this account's reports have something new. */
    var unread by mutableIntStateOf(0)
        private set
    /** Goes up as one is sent, for the page of them to look again. */
    var changed by mutableIntStateOf(0)
        private set
    /** How the app went down last time, until it's reported or put aside. */
    var crash by mutableStateOf<Crash?>(null)
        private set
    /** Settings is to open at Help and feedback. */
    var openPage by mutableStateOf(false)

    val opened = System.currentTimeMillis()
    private var of: String? = null
    private var lookedAt = 0L
    private var sending = false
    private val crashWatched = java.util.concurrent.atomic.AtomicBoolean(false)

    /** Defense-in-depth sanitizer for crash/trail text before persisting or submitting. */
    internal fun scrubReportText(raw: String): String {
        val capped = raw.take(6000)
        val quoteSentinel = "\uE000"
        return capped
            .replace(Regex("JSON input:.*", RegexOption.DOT_MATCHES_ALL), "JSON input: …")
            .replace(Regex("\"[^\"\\n]*\"|“[^”\\n]*”|`[^`\\n]*`"), quoteSentinel)
            .replace(Regex("(?<![A-Za-z0-9])'[^'\\n]*'(?![A-Za-z0-9])"), quoteSentinel)
            .replace(Regex("\"[^\"\\n]*$|“[^”\\n]*$|`[^`\\n]*$", RegexOption.MULTILINE), quoteSentinel)
            .replace(Regex("(?:^|(?<=[\\s=:(,]))'[^'\\n]*$", RegexOption.MULTILINE), quoteSentinel)
            .replace(quoteSentinel, "\"…\"")
            .replace(Regex("(?i)\\bBearer\\s+[A-Za-z0-9._~+/=-]+"), "Bearer [redacted]")
            .replace(Regex("(?i)\\b(access_token|refresh_token|id_token|client_secret|authorization|auth_token|api_key|secret|password|passwd|token|pin|code)\\s*[:=]\\s*[^\\s,;&}\"']+"), "$1=[redacted]")
            .replace(Regex("\\beyJ[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]{8,}(?:\\.[A-Za-z0-9_-]*)?"), "[jwt]")
            .replace(Regex("(?i)\\b(?:wss?|file|notesapp(?:-dev)?):\\/\\/[^\\s)\"']+"), "url://…")
            .replace(Regex("(?:\\/(?:Users|home|data\\/user\\/\\d+)|[A-Za-z]:\\\\Users)[^\\s)\"']+"), "/path/…")
            .replace(Regex("(?i)\\/(?:s|join|join-folder|call|invite-links|folder-invites|invites|shares|links)\\/[^\\s?#/\"')]+"), "/[redacted]")
            .replace(Regex("(?i)\\/public\\/(?:calls|calendar)\\/[^\\s?#/\"')]+"), "/public/[redacted]")
            .replace(Regex("(?i)\\/telegram\\/links\\/[^\\s?#/\"')]+"), "/telegram/links/[redacted]")
            .replace(Regex("(?i)\\/vaults\\/hidden\\b"), "/vaults")
            .replace(Regex("[^\\s@%]+(?:@|%40)[^\\s@%]+\\.[^\\s@%]+", RegexOption.IGNORE_CASE), "…@…")
            .replace(Regex("\\?[^\\s#]+"), "?…")
            .replace(Regex("#[^\\s)\"']+"), "#…")
    }

    /** Resets per-account transient state when switching away from a prior account or signing out. */
    fun resetForAccount(context: Context, nextAccount: String?) {
        if (of == nextAccount) return
        val hadAccount = of != null
        of = nextAccount
        lookedAt = 0L
        unread = 0
        if (hadAccount || nextAccount == null) {
            draft = ""
            draftShots = emptyList()
            asked = null
            crash = null
            runCatching { crashFile(context).delete() }
            Trail.clear()
        }
    }

    /** One form at a time: asked for again, it stays as it is. */
    fun ask(next: Asked) { if (asked == null) asked = next }
    fun close() { asked = null }

    /** Starts a report about what's on screen now, its picture taken before the form covers it. */
    fun here(model: AppModel, kind: ReportKind = ReportKind.bug) {
        if (asked != null) return
        val activity = FeedbackButton.activity ?: return ask(Asked(kind))
        ask(Asked(kind, model.scope.async { screenPicture(activity) }))
    }

    private fun waiting(context: Context, account: String) = ReportsWaiting(File(context.filesDir, "reports/$account"))

    /** On coming to the app: sends what waits, and looks for news every five minutes, or `now`. */
    suspend fun look(context: Context, model: AppModel, now: Boolean = false) {
        val account = model.account?.id ?: return
        val api = model.api
        if (of != account) resetForAccount(context, account)
        if (!sending) {
            sending = true
            val sent = try { Reports.sendWaiting(waiting(context, account)) { api.sendReport(it) } } finally { sending = false }
            if (sent > 0 && of == account) { model.say(if (sent == 1) "Your report was sent" else "Your $sent reports were sent"); lookedAt = 0; changed++ }
        }
        if (of != account) return
        if (!now && System.currentTimeMillis() - lookedAt < 300_000) return
        val n = runCatching { api.reportsUnread() }.getOrNull() ?: return
        if (of == account) {
            lookedAt = System.currentTimeMillis()
            unread = n
        }
    }

    /** True when it went, false when it's kept to send later. Throws when the server turned it down. */
    suspend fun send(context: Context, model: AppModel, report: NewReport): Boolean {
        val api = model.api
        val account = model.accountId
        val went = Reports.sendOrKeep(report, waiting(context, account)) { api.sendReport(it) }
        if (went && (of == null || of == account)) {
            changed++
            model.trackEvent("report_submitted")
        }
        return went
    }

    fun forget(context: Context, account: String) {
        waiting(context, account).forget()
        if (of == account) {
            of = null
            lookedAt = 0L
            unread = 0
            draft = ""
            draftShots = emptyList()
            asked = null
            crash = null
            runCatching { crashFile(context).delete() }
            Trail.clear()
        }
    }

    // A crash

    private fun crashFile(context: Context) = File(context.filesDir, "crash.json")

    /** Keeps what went wrong as the app goes down, then lets Android close it as it would. */
    fun watchForCrashes(context: Context) {
        if (!crashWatched.compareAndSet(false, true)) return
        val appContext = context.applicationContext
        val file = crashFile(appContext)
        runCatching { crash = file.takeIf { it.exists() }?.let { json.decodeFromString(Crash.serializer(), it.readText()) } }
        file.delete()
        val before = Thread.getDefaultUncaughtExceptionHandler()
        Thread.setDefaultUncaughtExceptionHandler { thread, error ->
            runCatching {
                val scrubbedError = scrubReportText(Trail.plainError(error, frames = 25)).take(6000)
                val scrubbedTrail = Trail.steps().map { it.copy(what = scrubReportText(it.what).take(900)) }
                val crashed = Crash(System.currentTimeMillis(), BuildConfig.VERSION_NAME, scrubbedError, scrubbedTrail)
                file.writeText(json.encodeToString(Crash.serializer(), crashed))
            }
            before?.uncaughtException(thread, error)
        }
    }

    @Volatile private var crashAutoReportedAt: Long = 0L

    /** Returns the saved crash from the last run once so telemetry can auto-report it after sign-in. */
    fun consumeCrashForTelemetry(): Crash? {
        val c = crash ?: return null
        if (c.at == crashAutoReportedAt) return null
        crashAutoReportedAt = c.at
        return c
    }

    fun doneWithCrash() { crash = null }
}

// The screen's picture

/** Every window of the app as it is now, one over the other, without the feedback button: a dialog or an open menu is in it too. */
private suspend fun screenPicture(activity: Activity): Shot? = runCatching {
    val windows = WindowInspector.getGlobalWindowViews().filter { it !is FeedbackButton.Tab && it.isShown && it.width > 0 && it.height > 0 }
    val base = activity.window.decorView
    val all = Bitmap.createBitmap(base.width, base.height, Bitmap.Config.ARGB_8888)
    try {
        val canvas = Canvas(all)
        val origin = IntArray(2).also { base.getLocationOnScreen(it) }
        // Asked for all at once, before anything on screen can change.
        val pictures = kotlinx.coroutines.coroutineScope { windows.map { view -> async { view to windowPicture(view, if (view === base) activity.window else null) } } }
        for (one in pictures) {
            val (view, picture) = one.await()
            val params = view.layoutParams as? WindowManager.LayoutParams
            if (params != null && params.flags and WindowManager.LayoutParams.FLAG_DIM_BEHIND != 0) canvas.drawColor(Color.argb((params.dimAmount * 255).toInt(), 0, 0, 0))
            if (picture == null) continue
            try {
                val at = IntArray(2).also { view.getLocationOnScreen(it) }
                canvas.drawBitmap(picture, (at[0] - origin[0]).toFloat(), (at[1] - origin[1]).toFloat(), null)
            } finally {
                if (!picture.isRecycled) picture.recycle()
            }
        }
        Shot.of(all)
    } finally {
        if (!all.isRecycled) all.recycle()
    }
}.getOrNull()

private suspend fun windowPicture(view: View, window: Window?): Bitmap? {
    val bitmap = Bitmap.createBitmap(view.width, view.height, Bitmap.Config.ARGB_8888)
    val of = window ?: (view.find { it is DialogWindowProvider } as? DialogWindowProvider)?.window
    val copied = when {
        Build.VERSION.SDK_INT >= 34 -> copied { done ->
            // The part that's the window, without the room a dialog has around it for its shadow.
            PixelCopy.request(PixelCopy.Request.Builder.ofWindow(view).setSourceRect(Rect(0, 0, view.width, view.height)).setDestinationBitmap(bitmap).build(), view.context.mainExecutor) { done(it.status) }
        }
        of != null -> copied { done -> PixelCopy.request(of, bitmap, { done(it) }, Handler(Looper.getMainLooper())) }
        else -> false
    }
    // A menu's window can't be asked for before Android 14: drawn again instead.
    if (!copied && runCatching { view.draw(Canvas(bitmap)) }.isFailure) { bitmap.recycle(); return null }
    // A video is in a surface of its own, seen through a hole in the window.
    val video = view.find { it is SurfaceView && it.isShown && it.width > 0 } as? SurfaceView ?: return bitmap
    val playing = Bitmap.createBitmap(video.width, video.height, Bitmap.Config.ARGB_8888)
    if (!copied { done -> PixelCopy.request(video, playing, { done(it) }, Handler(Looper.getMainLooper())) }) { playing.recycle(); return bitmap }
    val at = Rect().also { video.getDrawingRect(it); (view as ViewGroup).offsetDescendantRectToMyCoords(video, it) }
    return try {
        Bitmap.createBitmap(view.width, view.height, Bitmap.Config.ARGB_8888).also {
            Canvas(it).apply { drawBitmap(playing, at.left.toFloat(), at.top.toFloat(), null); drawBitmap(bitmap, 0f, 0f, null) }
        }
    } finally {
        if (!playing.isRecycled) playing.recycle()
        if (!bitmap.isRecycled) bitmap.recycle()
    }
}

private suspend fun copied(ask: (done: (Int) -> Unit) -> Unit): Boolean =
    suspendCancellableCoroutine { go -> runCatching { ask { if (go.isActive) go.resume(it == PixelCopy.SUCCESS) } }.onFailure { if (go.isActive) go.resume(false) } }

private fun View.find(match: (View) -> Boolean): View? {
    if (match(this)) return this
    if (this is ViewGroup) for (i in 0 until childCount) getChildAt(i).find(match)?.let { return it }
    return null
}

// The button

/**
 * A small tab at the screen's edge that starts a report about what's on screen, as the web's. It's a window of its own,
 * put back on top as dialogs, sheets and menus open, and drags along either edge, out of the way.
 */
object FeedbackButton {
    var activity: ComponentActivity? = null
        private set
    private var tab: Tab? = null
    private val mainHandler = android.os.Handler(android.os.Looper.getMainLooper())
    private val heard = java.util.WeakHashMap<View, ViewTreeObserver.OnWindowFocusChangeListener>()
    private val detachListeners = java.util.WeakHashMap<View, View.OnAttachStateChangeListener>()

    fun start(a: ComponentActivity) {
        val prev = activity
        if (prev != null && prev !== a) stop(prev)
        activity = a
    }

    fun stop(a: ComponentActivity) {
        if (activity !== a) return
        hide()
        for ((view, listener) in heard.toMap()) {
            runCatching { view.viewTreeObserver.removeOnWindowFocusChangeListener(listener) }
        }
        for ((view, listener) in detachListeners.toMap()) {
            runCatching { view.removeOnAttachStateChangeListener(listener) }
        }
        heard.clear()
        detachListeners.clear()
        activity = null
    }

    fun hide() {
        val t = tab ?: return
        tab = null
        runCatching { t.context.getSystemService(WindowManager::class.java).removeViewImmediate(t) }
    }

    fun show(model: AppModel) {
        val a = activity ?: return
        if (tab != null || a.isFinishing || a.window.decorView.windowToken == null) return
        val t = Tab(a, model)
        if (runCatching { a.windowManager.addView(t, t.params()) }.isFailure) return
        tab = t
        listen()
    }

    internal fun heardCountForTest(): Int = heard.size

    internal fun watchWindow(view: View) {
        if (view is Tab || view in heard) return
        // Post via mainHandler without capturing `view`, so WeakHashMap entries cannot pin detached dialogs/popups in RAM.
        val on = ViewTreeObserver.OnWindowFocusChangeListener { mainHandler.post { rise() } }
        val detach = object : View.OnAttachStateChangeListener {
            override fun onViewAttachedToWindow(v: View) {}
            override fun onViewDetachedFromWindow(v: View) {
                unwatchWindow(v)
            }
        }
        heard[view] = on
        detachListeners[view] = detach
        view.viewTreeObserver.addOnWindowFocusChangeListener(on)
        view.addOnAttachStateChangeListener(detach)
    }

    internal fun unwatchWindow(view: View) {
        heard.remove(view)?.let { listener ->
            runCatching { view.viewTreeObserver.removeOnWindowFocusChangeListener(listener) }
        }
        detachListeners.remove(view)?.let { listener ->
            runCatching { view.removeOnAttachStateChangeListener(listener) }
        }
    }

    /** Hears of a window opening or closing by the focus moving, wherever it is. */
    private fun listen() {
        for (v in heard.keys.toList()) {
            if (!v.isAttachedToWindow) unwatchWindow(v)
        }
        for (view in WindowInspector.getGlobalWindowViews()) {
            watchWindow(view)
        }
    }

    private fun rise() {
        val t = tab ?: return
        listen()
        if (t.held || WindowInspector.getGlobalWindowViews().lastOrNull() === t) return
        val windows = activity?.windowManager ?: return
        runCatching { windows.removeViewImmediate(t); windows.addView(t, t.params()) }.onFailure { tab = null }
    }

    class Tab(private val on: ComponentActivity, private val model: AppModel) : FrameLayout(on) {
        private val density = resources.displayMetrics.density
        private val slop = 8 * density
        private var dragged by mutableStateOf(false)
        /** A finger is on it. */
        var held = false
            private set
        private var fromX = 0f
        private var fromY = 0f
        private var picture: Deferred<Shot?>? = null

        init {
            setViewTreeLifecycleOwner(on)
            setViewTreeViewModelStoreOwner(on)
            setViewTreeSavedStateRegistryOwner(on)
            contentDescription = "Report a problem or suggest something"
            setOnClickListener { Feedback.here(model) }
            addView(ComposeView(on).apply {
                importantForAccessibility = IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS
                setContent {
                    NotesTheme {
                        val left = Settings.feedbackLeft
                        val shape = when {
                            dragged -> CircleShape
                            left -> RoundedCornerShape(topEnd = 12.dp, bottomEnd = 12.dp)
                            else -> RoundedCornerShape(topStart = 12.dp, bottomStart = 12.dp)
                        }
                        Box(Modifier.fillMaxSize().alpha(if (dragged) 1f else 0.75f).clip(shape).background(Theme.raised).border(1.dp, Theme.line, shape), contentAlignment = Alignment.Center) {
                            Icon(Icons.Outlined.Feedback, null, Modifier.size(18.dp), tint = Theme.accent)
                        }
                    }
                }
            })
        }

        private fun px(dp: Int) = (dp * density).toInt()
        private fun screen() = on.window.decorView

        fun params(dragX: Float? = null, dragY: Float = 0f) = WindowManager.LayoutParams(
            px(if (dragX != null) 48 else 26), px(48), WindowManager.LayoutParams.TYPE_APPLICATION,
            WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or WindowManager.LayoutParams.FLAG_NOT_TOUCH_MODAL or WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN or WindowManager.LayoutParams.FLAG_LAYOUT_NO_LIMITS,
            PixelFormat.TRANSLUCENT,
        ).apply {
            windowAnimations = 0
            gravity = Gravity.TOP or Gravity.LEFT
            layoutInDisplayCutoutMode = WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES
            title = "Feedback button"
            x = if (dragX != null) (dragX - width / 2).toInt() else if (Settings.feedbackLeft) 0 else screen().width - width
            y = ((if (dragX != null) dragY else Settings.feedbackY * screen().height) - height / 2).toInt()
        }

        override fun onLayout(changed: Boolean, l: Int, t: Int, r: Int, b: Int) {
            super.onLayout(changed, l, t, r, b)
            // A drag that starts at the edge is this button's, not the back gesture's.
            systemGestureExclusionRects = listOf(Rect(0, 0, width, height))
        }

        override fun onInterceptTouchEvent(ev: MotionEvent) = true

        override fun onTouchEvent(e: MotionEvent): Boolean {
            when (e.actionMasked) {
                MotionEvent.ACTION_DOWN -> {
                    held = true
                    fromX = e.rawX
                    fromY = e.rawY
                    // Now, as an open menu closes at a press outside it.
                    picture = model.scope.async { screenPicture(on) }
                }
                MotionEvent.ACTION_MOVE -> {
                    if (!dragged && hypot(e.rawX - fromX, e.rawY - fromY) > slop) {
                        dragged = true
                        picture?.cancel()
                        picture = null
                    }
                    if (dragged) runCatching { on.windowManager.updateViewLayout(this, params(e.rawX, e.rawY)) }
                }
                MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> {
                    held = false
                    if (dragged) {
                        dragged = false
                        picture?.cancel()
                        if (e.actionMasked == MotionEvent.ACTION_UP) Settings.feedbackAt(e.rawX < screen().width / 2, e.rawY / screen().height)
                        runCatching { on.windowManager.updateViewLayout(this, params()) }
                    } else if (e.actionMasked == MotionEvent.ACTION_UP) {
                        Feedback.ask(Feedback.Asked(ReportKind.bug, picture))
                    } else {
                        picture?.cancel()
                    }
                    picture = null
                }
            }
            return true
        }

        override fun onConfigurationChanged(newConfig: android.content.res.Configuration?) {
            super.onConfigurationChanged(newConfig)
            // Turned around, the edge is somewhere else.
            post { runCatching { on.windowManager.updateViewLayout(this, params()) } }
        }
    }
}
