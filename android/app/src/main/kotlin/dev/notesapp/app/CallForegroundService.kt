package dev.notesapp.app

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.media.AudioAttributes
import android.media.RingtoneManager
import android.os.Build
import android.os.IBinder
import android.os.PowerManager
import android.util.Log
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.app.Person
import androidx.core.content.ContextCompat

/**
 * Keeps active voice, video, and group calls alive when the screen locks or the user switches apps,
 * displaying an Android `CallStyle` ongoing notification with Mute and Hang Up controls.
 */
class CallForegroundService : Service() {
    private var wakeLock: PowerManager.WakeLock? = null

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        ensureChannels(this)
        if (intent?.action == ACTION_STOP || stopRequested) {
            if (startedViaForeground && !running) {
                // Satisfy Android's startForegroundService() contract briefly before stopping to prevent FGS watchdog crash.
                val stub = buildOngoingNotification(this, "Ending call…", false, true, 0L, false)
                runCatching {
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
                        startForeground(ONGOING_NOTIFICATION_ID, stub, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC)
                    } else {
                        startForeground(ONGOING_NOTIFICATION_ID, stub)
                    }
                }
            }
            running = false
            activeTypes = 0
            startedViaForeground = false
            stopForegroundSafely()
            runCatching { NotificationManagerCompat.from(this).cancel(ONGOING_NOTIFICATION_ID) }
            stopSelf(startId)
            return START_NOT_STICKY
        }

        val title = intent?.getStringExtra(EXTRA_TITLE)?.ifBlank { "Ongoing call" } ?: "Ongoing call"
        val isVideo = intent?.getBooleanExtra(EXTRA_VIDEO, false) ?: false
        val useCameraFgs = intent?.getBooleanExtra(EXTRA_CAMERA_FGS, isVideo) ?: isVideo
        val isMuted = intent?.getBooleanExtra(EXTRA_MUTED, false) ?: false
        val isScreen = intent?.getBooleanExtra(EXTRA_SCREEN, false) ?: false
        val startedAt = intent?.getLongExtra(EXTRA_STARTED_AT, 0L) ?: 0L
        val isPrivate = intent?.getBooleanExtra(EXTRA_PRIVATE, false) ?: false

        val notification = buildOngoingNotification(this, title, isVideo, isMuted, startedAt, isPrivate)

        acquireWakeLock()
        val desiredTypes = computeServiceTypes(this, useCameraFgs, isScreen)
        val started = try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
                startForeground(ONGOING_NOTIFICATION_ID, notification, desiredTypes)
            } else {
                startForeground(ONGOING_NOTIFICATION_ID, notification)
            }
            running = true
            activeTypes = desiredTypes
            startedViaForeground = false
            true
        } catch (e: RuntimeException) {
            // Covers both SecurityException and Android 14+ ForegroundServiceStartNotAllowedException (IllegalStateException).
            Log.w("NotesCall", "CallForegroundService startForeground fallback: ${e.message}")
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
                runCatching {
                    startForeground(ONGOING_NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC)
                    running = true
                    activeTypes = ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC
                    startedViaForeground = false
                    true
                }.onFailure { err ->
                    Log.w("NotesCall", "CallForegroundService dataSync fallback failed: ${err.message}")
                }.getOrDefault(false)
            } else {
                false
            }
        }
        if (!started) {
            running = false
            activeTypes = 0
            startedViaForeground = false
            releaseWakeLock()
            runCatching { NotificationManagerCompat.from(this).cancel(ONGOING_NOTIFICATION_ID) }
            stopSelf(startId)
        }
        return START_NOT_STICKY
    }

    override fun onDestroy() {
        running = false
        activeTypes = 0
        startedViaForeground = false
        releaseWakeLock()
        stopForegroundSafely()
        super.onDestroy()
    }

    private fun acquireWakeLock() {
        if (wakeLock?.isHeld == true) return
        val pm = getSystemService(POWER_SERVICE) as? PowerManager ?: return
        runCatching {
            wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "notesapp:call").apply {
                setReferenceCounted(false)
                acquire(MAX_WAKELOCK_MS)
            }
        }
    }

    private fun releaseWakeLock() {
        runCatching {
            if (wakeLock?.isHeld == true) wakeLock?.release()
        }
        wakeLock = null
    }

    private fun stopForegroundSafely() {
        runCatching { stopForeground(STOP_FOREGROUND_REMOVE) }
    }

    companion object {
        private const val LEGACY_CHANNEL_ONGOING = "notes_calls_ongoing"
        // Bumped channel ID so existing installs upgrade from IMPORTANCE_LOW to IMPORTANCE_DEFAULT,
        // which Android 12+ requires for the top-of-shade CallStyle card and status-bar ongoing call chip.
        const val CHANNEL_ONGOING = "notes_calls_ongoing_v2"
        const val CHANNEL_INCOMING = "notes_calls_incoming"
        const val ONGOING_NOTIFICATION_ID = 4101
        const val INCOMING_NOTIFICATION_ID = 4102

        const val ACTION_START_OR_UPDATE = "dev.notesapp.app.CALL_FGS_UPDATE"
        const val ACTION_STOP = "dev.notesapp.app.CALL_FGS_STOP"
        const val ACTION_HANGUP = "dev.notesapp.app.CALL_ACTION_HANGUP"
        const val ACTION_TOGGLE_MUTE = "dev.notesapp.app.CALL_ACTION_MUTE"
        const val ACTION_ANSWER_VOICE = "dev.notesapp.app.CALL_ACTION_ANSWER_VOICE"
        const val ACTION_ANSWER_VIDEO = "dev.notesapp.app.CALL_ACTION_ANSWER_VIDEO"
        const val ACTION_DECLINE = "dev.notesapp.app.CALL_ACTION_DECLINE"

        const val EXTRA_TITLE = "call_title"
        const val EXTRA_VIDEO = "call_video"
        const val EXTRA_CAMERA_FGS = "call_camera_fgs"
        const val EXTRA_MUTED = "call_muted"
        const val EXTRA_SCREEN = "call_screen"
        const val EXTRA_STARTED_AT = "call_started_at"
        const val EXTRA_CALL_ID = "call_id"
        const val EXTRA_RETURN_TO_CALL = "return_to_call"
        const val EXTRA_PRIVATE = "call_private"

        private const val MAX_WAKELOCK_MS = 2 * 60 * 60 * 1000L
        @Volatile private var running = false
        @Volatile private var activeTypes = 0
        @Volatile private var stopRequested = false
        @Volatile private var startedViaForeground = false

        private fun computeServiceTypes(context: Context, useCameraFgs: Boolean, isScreen: Boolean): Int {
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.UPSIDE_DOWN_CAKE) return 0
            var types = 0
            if (ContextCompat.checkSelfPermission(context, Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) {
                types = types or ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE
            }
            if (useCameraFgs && ContextCompat.checkSelfPermission(context, Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED) {
                types = types or ServiceInfo.FOREGROUND_SERVICE_TYPE_CAMERA
            }
            if (isScreen) {
                types = types or ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION
            }
            if (types == 0) {
                types = ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC
            }
            return types
        }

        fun ensureChannels(context: Context) {
            val nm = context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager ?: return
            runCatching { nm.deleteNotificationChannel(LEGACY_CHANNEL_ONGOING) }
            if (nm.getNotificationChannel(CHANNEL_ONGOING) == null) {
                nm.createNotificationChannel(
                    NotificationChannel(CHANNEL_ONGOING, "Ongoing calls", NotificationManager.IMPORTANCE_DEFAULT).apply {
                        description = "Shows the active call timer chip in the status bar and controls in the shade."
                        setSound(null, null)
                        enableVibration(false)
                        setShowBadge(false)
                        lockscreenVisibility = Notification.VISIBILITY_PUBLIC
                    },
                )
            }
            if (nm.getNotificationChannel(CHANNEL_INCOMING) == null) {
                val ringUri = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_RINGTONE)
                val audioAttrs = AudioAttributes.Builder()
                    .setUsage(AudioAttributes.USAGE_NOTIFICATION_RINGTONE)
                    .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                    .build()
                nm.createNotificationChannel(
                    NotificationChannel(CHANNEL_INCOMING, "Incoming calls", NotificationManager.IMPORTANCE_HIGH).apply {
                        description = "Alerts for incoming voice and video calls."
                        setSound(ringUri, audioAttrs)
                        enableVibration(true)
                        lockscreenVisibility = Notification.VISIBILITY_PUBLIC
                    },
                )
            }
        }

        fun startOrUpdate(
            context: Context,
            title: String,
            isVideo: Boolean,
            isMuted: Boolean,
            isScreen: Boolean = false,
            startedAt: Long = 0L,
            isPrivate: Boolean = false,
            useCameraFgs: Boolean = isVideo,
        ) {
            stopRequested = false
            val neededTypes = computeServiceTypes(context, useCameraFgs, isScreen)
            // When the FGS is already running with the exact same FGS types, update the notification directly
            // so mute/timer updates never invoke startForegroundService() unnecessarily; whenever types are
            // added OR removed (e.g. turning camera or screen share off), re-issue startForeground() so Android
            // releases unused CAMERA / MEDIA_PROJECTION foreground service types.
            if (running && neededTypes == activeTypes) {
                ensureChannels(context)
                val notif = buildOngoingNotification(context, title, isVideo, isMuted, startedAt, isPrivate)
                runCatching { NotificationManagerCompat.from(context).notify(ONGOING_NOTIFICATION_ID, notif) }
                return
            }
            val intent = Intent(context, CallForegroundService::class.java).apply {
                action = ACTION_START_OR_UPDATE
                putExtra(EXTRA_TITLE, title)
                putExtra(EXTRA_VIDEO, isVideo)
                putExtra(EXTRA_CAMERA_FGS, useCameraFgs)
                putExtra(EXTRA_MUTED, isMuted)
                putExtra(EXTRA_SCREEN, isScreen)
                putExtra(EXTRA_STARTED_AT, startedAt)
                putExtra(EXTRA_PRIVATE, isPrivate)
            }
            startedViaForeground = true
            runCatching { ContextCompat.startForegroundService(context, intent) }
                .onFailure { e ->
                    startedViaForeground = false
                    Log.w("NotesCall", "Could not start CallForegroundService: ${e.message}")
                }
        }

        fun stop(context: Context) {
            stopRequested = true
            running = false
            activeTypes = 0
            runCatching { context.stopService(Intent(context, CallForegroundService::class.java)) }
            runCatching { NotificationManagerCompat.from(context).cancel(ONGOING_NOTIFICATION_ID) }
        }

        fun showIncomingNotification(context: Context, callId: String, callerName: String, spaceName: String, isVideo: Boolean) {
            if (Build.VERSION.SDK_INT >= 33 &&
                ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
            ) {
                return
            }
            ensureChannels(context)
            val caller = Person.Builder().setName(callerName.ifBlank { spaceName }).setImportant(true).build()
            val openPending = returnToAppIntent(context, requestCode = 4110)
            val declinePending = actionIntent(context, ACTION_DECLINE, callId, requestCode = 4111)
            val answerAction = if (isVideo) ACTION_ANSWER_VIDEO else ACTION_ANSWER_VOICE
            val answerPending = actionIntent(context, answerAction, callId, requestCode = 4112)

            val notification = NotificationCompat.Builder(context, CHANNEL_INCOMING)
                .setSmallIcon(android.R.drawable.stat_sys_phone_call)
                .setCategory(NotificationCompat.CATEGORY_CALL)
                .setPriority(NotificationCompat.PRIORITY_MAX)
                .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
                .setOngoing(true)
                .setAutoCancel(false)
                .setContentIntent(openPending)
                .setFullScreenIntent(openPending, true)
                .setContentText(if (isVideo) "Incoming video call · $spaceName" else "Incoming voice call · $spaceName")
                .setStyle(
                    NotificationCompat.CallStyle.forIncomingCall(caller, declinePending, answerPending)
                        .setIsVideo(isVideo),
                )
                .build()

            runCatching { NotificationManagerCompat.from(context).notify(INCOMING_NOTIFICATION_ID, notification) }
        }

        fun cancelIncomingNotification(context: Context) {
            runCatching { NotificationManagerCompat.from(context).cancel(INCOMING_NOTIFICATION_ID) }
        }

        private fun buildOngoingNotification(
            context: Context,
            title: String,
            isVideo: Boolean,
            isMuted: Boolean,
            startedAt: Long,
            isPrivate: Boolean = false,
        ): Notification {
            val caller = Person.Builder().setName(title).setImportant(true).build()
            val openPending = returnToAppIntent(context, requestCode = 4101)
            val hangUpPending = actionIntent(context, ACTION_HANGUP, null, requestCode = 4102)
            val mutePending = actionIntent(context, ACTION_TOGGLE_MUTE, null, requestCode = 4103)

            val effectiveStart = if (startedAt > 0L) startedAt else System.currentTimeMillis()
            val builder = NotificationCompat.Builder(context, CHANNEL_ONGOING)
                .setSmallIcon(android.R.drawable.stat_sys_phone_call)
                .setCategory(NotificationCompat.CATEGORY_CALL)
                .setPriority(NotificationCompat.PRIORITY_DEFAULT)
                .setVisibility(if (isPrivate) NotificationCompat.VISIBILITY_PRIVATE else NotificationCompat.VISIBILITY_PUBLIC)
                .setColor(0xFF16A34A.toInt())
                .setOngoing(true)
                .setAutoCancel(false)
                .setOnlyAlertOnce(true)
                .setShowWhen(true)
                .setUsesChronometer(true)
                .setWhen(effectiveStart)
                .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
                .setContentIntent(openPending)
                .setStyle(
                    NotificationCompat.CallStyle.forOngoingCall(caller, hangUpPending)
                        .setIsVideo(isVideo),
                )
                .addAction(
                    android.R.drawable.ic_btn_speak_now,
                    if (isMuted) "Unmute" else "Mute",
                    mutePending,
                )
            return builder.build()
        }

        private fun returnToAppIntent(context: Context, requestCode: Int): PendingIntent {
            val intent = Intent(context, MainActivity::class.java).apply {
                flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_NEW_TASK
                putExtra(EXTRA_RETURN_TO_CALL, true)
            }
            return PendingIntent.getActivity(
                context,
                requestCode,
                intent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
            )
        }

        private fun actionIntent(context: Context, action: String, callId: String?, requestCode: Int): PendingIntent {
            val intent = Intent(context, CallNotificationActionReceiver::class.java).apply {
                this.action = action
                if (callId != null) putExtra(EXTRA_CALL_ID, callId)
            }
            return PendingIntent.getBroadcast(
                context,
                requestCode,
                intent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
            )
        }
    }
}

/** Handles Mute, Hang Up, Answer, and Decline taps directly from the Android CallStyle notification. */
class CallNotificationActionReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent?) {
        val action = intent?.action ?: return
        val app = context.applicationContext as? NotesApplication ?: return
        val calls = app.model.calls
        val callId = intent.getStringExtra(CallForegroundService.EXTRA_CALL_ID)

        when (action) {
            CallForegroundService.ACTION_HANGUP -> {
                if (calls.guestCall != null) calls.leaveGuestCall() else calls.leaveCall()
            }
            CallForegroundService.ACTION_TOGGLE_MUTE -> {
                calls.toggleMute()
            }
            CallForegroundService.ACTION_DECLINE -> {
                CallForegroundService.cancelIncomingNotification(context)
                if (!callId.isNullOrBlank()) calls.declineCall(callId)
            }
            CallForegroundService.ACTION_ANSWER_VOICE,
            CallForegroundService.ACTION_ANSWER_VIDEO,
            -> {
                CallForegroundService.cancelIncomingNotification(context)
                val withVideo = action == CallForegroundService.ACTION_ANSWER_VIDEO
                val knownCall = calls.activeCalls.firstOrNull { it.id == callId }
                val isLockedSpace = knownCall != null && knownCall.vaultId in app.model.lockedVaults
                if (!callId.isNullOrBlank()) calls.joinCall(callId, withVideo)
                val open = Intent(context, MainActivity::class.java).apply {
                    flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_NEW_TASK
                    if (!isLockedSpace) putExtra(CallForegroundService.EXTRA_RETURN_TO_CALL, true)
                }
                runCatching { context.startActivity(open) }
            }
        }
    }
}
