package dev.notesapp.app

import dev.notesapp.core.isWritableTarget

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.media.AudioManager
import android.media.ToneGenerator
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import dev.notesapp.core.CallEventStream
import dev.notesapp.core.CallSession
import dev.notesapp.core.Calls
import dev.notesapp.core.CardAuthor
import dev.notesapp.core.Doc
import dev.notesapp.core.IceServerEntry
import dev.notesapp.core.PublicCallSession
import dev.notesapp.core.Vault
import dev.notesapp.core.arr
import dev.notesapp.core.bool
import dev.notesapp.core.get
import dev.notesapp.core.j
import dev.notesapp.core.joinedPeerIds
import dev.notesapp.core.jobj
import dev.notesapp.core.long
import dev.notesapp.core.obj
import dev.notesapp.core.parseJson
import dev.notesapp.core.str
import dev.notesapp.core.waitingParticipants
import kotlinx.serialization.json.JsonElement
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.ByteString.Companion.toByteString
import java.net.URLEncoder
import java.util.UUID
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

data class CallCaptionEntry(
    val id: String,
    val peerId: String,
    val speaker: String,
    val isLocal: Boolean,
    val text: String,
    val lang: String?,
    val translated: String? = null,
    val translatedTo: String? = null,
    val final: Boolean = true,
    val at: Long = System.currentTimeMillis(),
)

data class CallReactionBurst(
    val id: String,
    val peerId: String,
    val speaker: String,
    val emoji: String,
    val at: Long = System.currentTimeMillis(),
)

val CALL_REACTION_EMOJIS = listOf("👍", "❤️", "👏", "😂", "🎉", "😮")

sealed interface CallGreenRoomTarget {
    data class Start(
        val vaultId: String,
        val vaultName: String,
        val kind: String,
        val invite: Boolean = false,
        val postInviteToChat: Boolean = false,
        val dropIn: Boolean = false,
        val roomName: String? = null,
    ) : CallGreenRoomTarget

    data class Join(
        val call: CallSession,
        val initialVideo: Boolean,
    ) : CallGreenRoomTarget
}

private data class LifecycleWatch(
    val live: Boolean,
    val locked: Set<String>,
    val phase: AppModel.Phase,
    val incomingId: String?,
)

/**
 * Coordinates voice, video, and group calls across shared spaces, Telegram invite-to-call chats,
 * and public `/call/:token` guest links — mirroring Web's `CallContext.tsx` and `guestCall.tsx`.
 */
class CallController(private val model: AppModel, private val context: Context) {
    var activeCalls by mutableStateOf<List<CallSession>>(emptyList()); internal set
    var currentCall by mutableStateOf<CallSession?>(null); private set
    var media by mutableStateOf(CallMediaSnapshot()); private set
    var minimized by mutableStateOf(false)
    var deafened by mutableStateOf(false); private set
    var peerVolumes by mutableStateOf<Map<String, Float>>(loadPeerVolumes(context)); private set
    var captionsEnabled by mutableStateOf(false); private set
    var captionSpokenLang by mutableStateOf(loadCaptionSpokenLang(context)); private set
    var captionTranslateTo by mutableStateOf(loadCaptionTranslateTo(context)); private set
    var captions by mutableStateOf<List<CallCaptionEntry>>(emptyList()); private set
    var captionNotice by mutableStateOf<String?>(null); private set
    var reactions by mutableStateOf<List<CallReactionBurst>>(emptyList()); private set
    /** Map of `peerId -> raisedAtMs` for participants with a raised hand. */
    var raisedHands by mutableStateOf<Map<String, Long>>(emptyMap()); private set
    val isHandRaised: Boolean get() = peerId in raisedHands
    var busy by mutableStateOf(false); private set

    /** Pending or joined guest invite call opened via `/call/:token` deep link. */
    var guestToken by mutableStateOf<String?>(null); private set
    var guestLobby by mutableStateOf<PublicCallSession?>(null); private set
    var guestCall by mutableStateOf<PublicCallSession?>(null); private set
    var guestWaiting by mutableStateOf(false); private set
    var guestLoading by mutableStateOf(false); private set
    var greenRoom by mutableStateOf<CallGreenRoomTarget?>(null); private set
    private var guestIceServers: List<IceServerEntry> = emptyList()
    private var prevWaitingPeers: Set<String> = emptySet()

    private val declinedIds = HashSet<String>()
    private val loggedCallIds = HashSet<String>()
    private var peerId: String = makePeerId()
    private var sessionGen = 0
    private var engine: WebRtcCallEngine? = null
    private var stream: CallEventStream? = null
    private var heartbeatJob: Job? = null
    private var pollJob: Job? = null
    private var lifecycleObserverJob: Job? = null
    private var bgRingPollJob: Job? = null
    private var ringJob: Job? = null
    private var ringMode: String? = null
    private var lastFgsSig: String? = null
    private var lastIncomingNotifId: String? = null
    private var wasMutedBeforeDeafen: Boolean = false
    private var prevRemotePeers: Set<String> = emptySet()
    private var captionStream: CallCaptionStreamClient? = null
    private var refreshActiveJob: Job? = null
    @Volatile private var lastInterimBroadcastMs: Long = 0L
    @Volatile private var lastInterimBroadcastId: String = ""
    @Volatile private var lastReactionSentMs: Long = 0L

    val myPeerId: String get() = peerId

    val incomingCall: CallSession?
        get() {
            if (model.phase != AppModel.Phase.signedIn) return null
            if (currentCall != null || guestCall != null) return null
            val me = model.accountId
            if (me.isBlank()) return null
            return activeCalls.firstOrNull { c ->
                val v = model.vault(c.vaultId)
                val hiddenLocked = v != null && v.hidden && v.id in model.lockedVaults
                val withheld = v?.isWithheld == true
                !hiddenLocked &&
                    !withheld &&
                    c.state == "ringing" &&
                    c.createdBy != me &&
                    c.id !in declinedIds &&
                    c.participants.none { it.userId == me && (it.state == "joined" || it.state == "declined") }
            }
        }

    private fun isVaultLocked(vaultId: String?): Boolean =
        !vaultId.isNullOrBlank() && vaultId in model.lockedVaults

    private fun promptUnlockForCall(vaultId: String) {
        val v = model.vault(vaultId)
        if (v != null) {
            if (v.hidden) {
                model.say("Unlock the hidden space first to join its call.")
                model.page = Page.Vaults
            } else {
                val label = v.resolveLockedDisplay(true).name
                model.say("Unlock “$label” before joining this call.")
                model.page = Page.forSpace(v, locked = true)
            }
        } else {
            model.say("Unlock this space before joining its call.")
        }
    }

    private data class OngoingNotifSpec(val title: String, val isPrivate: Boolean, val startedAt: Long)

    private fun ongoingNotificationSpec(): OngoingNotifSpec? {
        currentCall?.let { activeMember ->
            val activeVault = model.vault(activeMember.vaultId)
            val activePrivate = activeVault?.let { it.isPrivate || it.isEncrypted } == true
            val activeLocked = activeVault != null && activeVault.id in model.lockedVaults
            val safeVaultName = when {
                activeVault != null && (activeLocked || activePrivate) -> activeVault.resolveLockedDisplay(true).name
                else -> activeMember.vaultName
            }
            val title = if (activeMember.dropIn && !activePrivate) {
                "${activeMember.roomName ?: "Voice Room"} · $safeVaultName"
            } else {
                safeVaultName.ifBlank { if (activePrivate) "Notes" else activeMember.creatorName }
            }
            return OngoingNotifSpec(title, activePrivate, activeMember.answeredAt ?: activeMember.createdAt)
        }
        guestCall?.let { activeGuest ->
            return OngoingNotifSpec("Call with ${activeGuest.hostName}", false, activeGuest.answeredAt ?: activeGuest.createdAt)
        }
        return null
    }

    fun activeCallForVault(vaultId: String): CallSession? =
        activeCalls.firstOrNull { it.vaultId == vaultId }

    fun activeCallsForVault(vaultId: String): List<CallSession> =
        activeCalls.filter { it.vaultId == vaultId }

    private fun playCue(tone: Int, durationMs: Int = 90, volume: Int = 38) {
        if (deafened && tone != ToneGenerator.TONE_PROP_ACK && tone != ToneGenerator.TONE_PROP_NACK) return
        model.scope.launch(Dispatchers.Default) {
            runCatching {
                // Use STREAM_MUSIC (not STREAM_VOICE_CALL) so short chimes never trigger Android's
                // AudioDeviceBroker to drop or reset the active speakerphone/Bluetooth communication route.
                val tg = ToneGenerator(AudioManager.STREAM_MUSIC, volume)
                try {
                    tg.startTone(tone, durationMs)
                    delay(durationMs.toLong() + 40L)
                } finally {
                    tg.release()
                }
            }
        }
    }

    private fun makePeerId(): String = "p-${UUID.randomUUID().toString().replace("-", "").take(12)}"

    /** Whether a call card or invite link can be written into `vault` on this device. */
    private fun canPostIn(vault: Vault): Boolean =
        vault.isWritableTarget(model.lockedVaults)

    fun startPolling() {
        pollJob?.cancel()
        pollJob = model.scope.launch {
            while (isActive) {
                if (model.isLiveActive && model.phase == AppModel.Phase.signedIn) {
                    refreshActive()
                }
                delay(ACTIVE_POLL_MS)
            }
        }
        lifecycleObserverJob?.cancel()
        lifecycleObserverJob = model.scope.launch {
            snapshotFlow {
                LifecycleWatch(model.isLiveActive, model.lockedVaults, model.phase, incomingCall?.id)
            }.collect { (live, lockedSet, _, incomingId) ->
                // Dismiss Green Room immediately if its target space was locked (e.g. on app background lockAll).
                greenRoom?.let { target ->
                    val vid = when (target) {
                        is CallGreenRoomTarget.Start -> target.vaultId
                        is CallGreenRoomTarget.Join -> target.call.vaultId
                    }
                    if (vid in lockedSet) greenRoom = null
                }
                updateRingtone()
                syncCallService()
                // When backgrounded while an incoming call is ringing (including calls arriving via push while backgrounded),
                // poll briefly so remote cancel clears the system notification.
                if (!live && incomingId != null && bgRingPollJob?.isActive != true) {
                    bgRingPollJob = model.scope.launch {
                        repeat(20) {
                            delay(3_000L)
                            if (model.isLiveActive || incomingCall == null) return@launch
                            refreshActive()
                        }
                    }
                } else if (live || incomingId == null) {
                    bgRingPollJob?.cancel()
                    bgRingPollJob = null
                }
            }
        }
    }

    fun stopPolling() {
        pollJob?.cancel()
        pollJob = null
        lifecycleObserverJob?.cancel()
        lifecycleObserverJob = null
        bgRingPollJob?.cancel()
        bgRingPollJob = null
    }

    fun refreshActive() {
        val expectedAccount = model.accountId
        val apiClient = model.api
        val hasShared = model.vaults.any { (it.members ?: 1) > 1 && !it.isWithheld }
        if (expectedAccount.isBlank() || model.phase != AppModel.Phase.signedIn || (!hasShared && currentCall == null) || apiClient.token == null) {
            if (activeCalls.isNotEmpty()) activeCalls = emptyList()
            updateRingtone()
            return
        }
        refreshActiveJob?.cancel()
        refreshActiveJob = model.scope.launch {
            val list = try {
                apiClient.activeCalls()
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                return@launch
            }
            if (model.accountId != expectedAccount || model.phase != AppModel.Phase.signedIn) return@launch
            activeCalls = list
            updateRingtone()
            syncCallService()
        }
    }

    private fun syncCallService() {
        val activeMember = currentCall
        val activeGuest = guestCall
        if (activeMember != null) {
            if (lastIncomingNotifId != null) {
                CallForegroundService.cancelIncomingNotification(context)
                lastIncomingNotifId = null
            }
            val spec = ongoingNotificationSpec() ?: return
            val isVideoCall = media.video || activeMember.kind == "video"
            val useCameraFgs = media.video
            val isMuted = media.muted
            val isScreen = media.screen
            val sig = "m|${spec.title}|${spec.isPrivate}|$isVideoCall|$useCameraFgs|$isMuted|$isScreen|${spec.startedAt}"
            if (sig != lastFgsSig) {
                lastFgsSig = sig
                CallForegroundService.startOrUpdate(
                    context = context,
                    title = spec.title,
                    isVideo = isVideoCall,
                    isMuted = isMuted,
                    isScreen = isScreen,
                    startedAt = spec.startedAt,
                    isPrivate = spec.isPrivate,
                    useCameraFgs = useCameraFgs,
                )
            }
            return
        }
        if (activeGuest != null) {
            if (lastIncomingNotifId != null) {
                CallForegroundService.cancelIncomingNotification(context)
                lastIncomingNotifId = null
            }
            val title = "Call with ${activeGuest.hostName}"
            val isVideoCall = media.video || activeGuest.kind == "video"
            val useCameraFgs = media.video
            val isMuted = media.muted
            val isScreen = media.screen
            val startedAt = activeGuest.answeredAt ?: activeGuest.createdAt
            val sig = "g|$title|$isVideoCall|$useCameraFgs|$isMuted|$isScreen|$startedAt"
            if (sig != lastFgsSig) {
                lastFgsSig = sig
                CallForegroundService.startOrUpdate(
                    context = context,
                    title = title,
                    isVideo = isVideoCall,
                    isMuted = isMuted,
                    isScreen = isScreen,
                    startedAt = startedAt,
                    useCameraFgs = useCameraFgs,
                )
            }
            return
        }
        if (lastFgsSig != null) {
            lastFgsSig = null
            CallForegroundService.stop(context)
        }
        // Only post the system incoming CallStyle notification when backgrounded; while active in foreground,
        // the in-app banner + ToneGenerator handle ringing cleanly without playing two ringtones at once.
        val ring = incomingCall
        if (ring != null && !model.isLiveActive) {
            if (lastIncomingNotifId != ring.id) {
                lastIncomingNotifId = ring.id
                val ringVault = model.vault(ring.vaultId)
                val ringPrivate = ringVault?.let { it.isPrivate || it.isEncrypted } == true
                val ringDisplay = ringVault?.resolveLockedDisplay(ringPrivate)
                val hideCaller = ringPrivate && (ringVault?.hidden == true || ringDisplay?.style == "disguise")
                val safeSpace = when {
                    ringVault == null -> ring.vaultName
                    ringVault.hidden && ringPrivate -> "Notes"
                    ringPrivate -> ringDisplay?.name?.ifBlank { "Notes" } ?: "Notes"
                    else -> ringVault.name
                }
                val safeCaller = if (hideCaller) "Incoming call" else ring.creatorName
                CallForegroundService.showIncomingNotification(
                    context = context,
                    callId = ring.id,
                    callerName = safeCaller,
                    spaceName = safeSpace,
                    isVideo = ring.kind == "video",
                )
            }
        } else if (lastIncomingNotifId != null) {
            lastIncomingNotifId = null
            CallForegroundService.cancelIncomingNotification(context)
        }
    }

    private fun updateRingtone() {
        val cur = currentCall
        val mode = when {
            cur != null && cur.state == "ringing" && cur.createdBy == model.accountId && cur.inviteToken.isNullOrBlank() -> "outgoing"
            cur == null && incomingCall != null && model.isLiveActive -> "incoming"
            else -> null
        }
        if (mode == null) {
            stopRingtone()
            return
        }
        if (ringJob?.isActive == true && ringMode == mode) return
        stopRingtone()
        ringMode = mode
        ringJob = model.scope.launch(Dispatchers.Default) {
            val incoming = mode == "incoming"
            val periodMs = if (incoming) INCOMING_RING_PERIOD_MS else OUTGOING_RING_PERIOD_MS
            val volume = if (incoming) INCOMING_RING_VOLUME else OUTGOING_RING_VOLUME
            val am = context.getSystemService(Context.AUDIO_SERVICE) as? AudioManager
            while (isActive) {
                // Respect Silent/Vibrate ringer mode for incoming rings, and use STREAM_MUSIC for outgoing ringback
                // so Android's AudioDeviceBroker doesn't reset the active speaker/Bluetooth communication route.
                val shouldPlay = !incoming || am == null || am.ringerMode == AudioManager.RINGER_MODE_NORMAL
                if (shouldPlay) {
                    val streamType = if (incoming) AudioManager.STREAM_RING else AudioManager.STREAM_MUSIC
                    val tg = runCatching { ToneGenerator(streamType, volume) }.getOrNull()
                    if (tg != null) {
                        try {
                            runCatching { tg.startTone(ToneGenerator.TONE_SUP_RINGTONE, RING_TONE_MS.toInt()) }
                            delay(RING_TONE_MS + 50L)
                        } finally {
                            runCatching { tg.release() }
                        }
                    }
                }
                delay(periodMs - RING_TONE_MS - 50L)
            }
        }
    }

    private fun stopRingtone() {
        ringJob?.cancel()
        ringJob = null
        ringMode = null
    }

    private fun teardownMedia() {
        sessionGen++
        stopCaptionCapture()
        heartbeatJob?.cancel()
        heartbeatJob = null
        stream?.stop()
        stream = null
        val oldEngine = engine
        engine = null
        stopRingtone()
        lastFgsSig = null
        lastIncomingNotifId = null
        CallForegroundService.stop(context)
        CallForegroundService.cancelIncomingNotification(context)
        prevRemotePeers = emptySet()
        deafened = false
        captionsEnabled = false
        captions = emptyList()
        captionNotice = null
        reactions = emptyList()
        raisedHands = emptyMap()
        guestWaiting = false
        prevWaitingPeers = emptySet()
        // Clear Compose media state FIRST so CallVideoSurface releases sinks before native WebRTC disposal runs.
        media = CallMediaSnapshot()
        minimized = false
        oldEngine?.destroy()
    }

    fun openGreenRoom(target: CallGreenRoomTarget) {
        if (currentCall != null || guestCall != null) return
        val targetVaultId = when (target) {
            is CallGreenRoomTarget.Start -> target.vaultId
            is CallGreenRoomTarget.Join -> target.call.vaultId
        }
        if (isVaultLocked(targetVaultId)) {
            promptUnlockForCall(targetVaultId)
            return
        }
        greenRoom = target
    }

    fun closeGreenRoom() {
        greenRoom = null
    }

    fun confirmGreenRoom(withVideo: Boolean, startMuted: Boolean, preferSpeaker: Boolean, waitingRoom: Boolean) {
        val target = greenRoom ?: return
        greenRoom = null
        when (target) {
            is CallGreenRoomTarget.Start -> startCall(
                vaultId = target.vaultId,
                kind = if (withVideo) "video" else "voice",
                invite = target.invite,
                postInviteToChat = target.postInviteToChat,
                dropIn = target.dropIn,
                roomName = target.roomName,
                waitingRoom = waitingRoom,
                startMuted = startMuted,
                preferSpeaker = preferSpeaker,
            )
            is CallGreenRoomTarget.Join -> joinCall(
                callId = target.call.id,
                withVideo = withVideo,
                startMuted = startMuted,
                preferSpeaker = preferSpeaker,
            )
        }
    }

    fun startCall(
        vaultId: String,
        kind: String,
        invite: Boolean = false,
        postInviteToChat: Boolean = false,
        dropIn: Boolean = false,
        roomName: String? = null,
        waitingRoom: Boolean = false,
        startMuted: Boolean = false,
        preferSpeaker: Boolean? = null,
    ) {
        if (isVaultLocked(vaultId)) {
            promptUnlockForCall(vaultId)
            return
        }
        if (busy || currentCall != null || guestCall != null) return
        busy = true
        val expectedAccount = model.accountId
        val startGen = sessionGen
        val myPeer = makePeerId()
        peerId = myPeer
        model.scope.launch {
            try {
                val session = model.api.startCall(
                    vaultId,
                    kind,
                    myPeer,
                    invite = invite,
                    dropIn = dropIn,
                    roomName = roomName,
                    waitingRoom = waitingRoom,
                    muted = startMuted,
                )
                if (startGen != sessionGen || model.accountId != expectedAccount || isVaultLocked(session.vaultId)) {
                    runCatching { model.api.leaveCall(session.id, myPeer) }
                    return@launch
                }
                model.trackEvent("call_started")
                val token = session.inviteToken
                if (!token.isNullOrBlank()) {
                    val url = model.api.callInviteLink(token)
                    copyToClipboard("Call invite link", url)
                    model.say(if (postInviteToChat) "Call link sent & copied" else "Call invite link copied")
                    if (postInviteToChat) postInviteMessage(session, url)
                }
                attachMemberSession(session, wantVideo = kind == "video", startMuted = startMuted, preferSpeaker = preferSpeaker)
                refreshActive()
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                currentCall = null
                teardownMedia()
                model.say(e.message ?: "Could not start the call.")
            } finally {
                busy = false
            }
        }
    }

    fun startVoiceRoom(vaultId: String, roomName: String = "Lounge") {
        startCall(vaultId, kind = "voice", dropIn = true, roomName = roomName)
    }

    fun joinCall(callId: String, withVideo: Boolean, startMuted: Boolean = false, preferSpeaker: Boolean? = null) {
        if (busy || currentCall != null || guestCall != null) return
        val knownVaultId = activeCalls.firstOrNull { it.id == callId }?.vaultId
        if (isVaultLocked(knownVaultId)) {
            promptUnlockForCall(knownVaultId!!)
            return
        }
        busy = true
        val expectedAccount = model.accountId
        val startGen = sessionGen
        val myPeer = makePeerId()
        peerId = myPeer
        model.scope.launch {
            try {
                val session = model.api.joinCall(callId, myPeer, video = withVideo, muted = startMuted)
                if (startGen != sessionGen || model.accountId != expectedAccount) {
                    runCatching { model.api.leaveCall(session.id, myPeer) }
                    return@launch
                }
                if (isVaultLocked(session.vaultId)) {
                    runCatching { model.api.leaveCall(session.id, myPeer) }
                    promptUnlockForCall(session.vaultId)
                    return@launch
                }
                attachMemberSession(session, wantVideo = withVideo, startMuted = startMuted, preferSpeaker = preferSpeaker)
                refreshActive()
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                currentCall = null
                teardownMedia()
                model.say(e.message ?: "Could not join the call.")
                refreshActive()
            } finally {
                busy = false
            }
        }
    }

    fun declineCall(callId: String) {
        declinedIds.add(callId)
        stopRingtone()
        CallForegroundService.cancelIncomingNotification(context)
        model.scope.launch {
            runCatching { model.api.declineCall(callId, peerId) }.onSuccess { session ->
                if (session.state == "ended") recordCallCard(session)
            }
            refreshActive()
        }
    }

    fun leaveCall() {
        val call = currentCall
        val myPeer = peerId
        if (call != null) playCue(ToneGenerator.TONE_PROP_NACK, 110)
        currentCall = null
        teardownMedia()
        if (call == null) return
        model.scope.launch {
            val updated = model.api.leaveCall(call.id, myPeer)
            if (updated != null && updated.state == "ended") recordCallCard(updated)
            refreshActive()
        }
    }

    fun copyInviteLink() {
        val call = currentCall ?: return
        model.scope.launch {
            try {
                var tok = call.inviteToken
                if (tok.isNullOrBlank()) {
                    val (created, updated) = model.api.createCallInvite(call.id)
                    tok = created
                    currentCall = updated
                }
                val url = model.api.callInviteLink(tok)
                copyToClipboard("Call invite link", url)
                model.say("Call invite link copied")
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                model.say("Could not create invite link.")
            }
        }
    }

    val isHost: Boolean
        get() = currentCall?.createdBy == model.accountId

    val isModerator: Boolean
        get() {
            val c = currentCall ?: return false
            val me = model.accountId ?: return false
            return c.createdBy == me || me in c.coHosts
        }

    val waitingParticipants
        get() = currentCall?.waitingParticipants.orEmpty()

    fun setRoomLocked(locked: Boolean) {
        val call = currentCall ?: return
        model.scope.launch {
            runCatching { model.api.updateCallSettings(call.id, locked = locked) }
                .onSuccess { updated ->
                    currentCall = updated
                    model.say(if (locked) "Room locked" else "Room unlocked")
                }
                .onFailure { model.say("Could not update room lock.") }
        }
    }

    fun setWaitingRoom(enabled: Boolean) {
        val call = currentCall ?: return
        model.scope.launch {
            runCatching { model.api.updateCallSettings(call.id, waitingRoom = enabled) }
                .onSuccess { updated ->
                    currentCall = updated
                    model.say(if (enabled) "Guest waiting room enabled" else "Guest waiting room disabled")
                }
                .onFailure { model.say("Could not update waiting room.") }
        }
    }

    fun admitGuest(targetPeerId: String) {
        val call = currentCall ?: return
        model.scope.launch {
            runCatching { model.api.admitWaitingGuest(call.id, peerId = targetPeerId) }
                .onSuccess { updated -> currentCall = updated }
                .onFailure { model.say("Could not admit guest.") }
        }
    }

    fun admitAllGuests() {
        val call = currentCall ?: return
        model.scope.launch {
            runCatching { model.api.admitWaitingGuest(call.id, all = true) }
                .onSuccess { updated -> currentCall = updated }
                .onFailure { model.say("Could not admit guests.") }
        }
    }

    fun denyGuest(targetPeerId: String) {
        val call = currentCall ?: return
        model.scope.launch {
            runCatching { model.api.denyWaitingGuest(call.id, targetPeerId) }
                .onSuccess { updated -> currentCall = updated }
                .onFailure { model.say("Could not deny guest.") }
        }
    }

    fun muteParticipant(targetPeerId: String) {
        val call = currentCall ?: return
        model.scope.launch {
            runCatching { model.api.muteCallParticipant(call.id, peerId = targetPeerId) }
                .onSuccess { updated -> currentCall = updated }
                .onFailure { model.say("Could not mute participant.") }
        }
    }

    fun muteAllParticipants() {
        val call = currentCall ?: return
        model.scope.launch {
            runCatching { model.api.muteCallParticipant(call.id, all = true) }
                .onSuccess { updated ->
                    currentCall = updated
                    model.say("Muted everyone in the call")
                }
                .onFailure { model.say("Could not mute participants.") }
        }
    }

    fun setCoHost(userId: String, coHost: Boolean) {
        val call = currentCall ?: return
        model.scope.launch {
            runCatching { model.api.setCallCoHost(call.id, userId, coHost) }
                .onSuccess { updated ->
                    currentCall = updated
                    model.say(if (coHost) "Co-host permissions granted" else "Co-host permissions removed")
                }
                .onFailure { model.say("Could not update co-host.") }
        }
    }

    fun reconnectCall() {
        engine?.restartAllIce(reason = "Reconnecting call…", force = true)
    }

    fun revokeInviteLink() {
        val call = currentCall ?: return
        if (call.inviteToken.isNullOrBlank()) return
        model.scope.launch {
            runCatching { model.api.revokeCallInvite(call.id) }
                .onSuccess { updated ->
                    currentCall = updated
                    model.say("Invite link revoked")
                }
                .onFailure { model.say("Could not revoke invite link.") }
        }
    }

    fun kickParticipant(targetPeerId: String) {
        val call = currentCall ?: return
        model.scope.launch {
            runCatching { model.api.kickCallParticipant(call.id, targetPeerId) }
                .onSuccess { updated -> currentCall = updated }
                .onFailure { model.say("Could not remove participant.") }
        }
    }

    private suspend fun attachMemberSession(
        session: CallSession,
        wantVideo: Boolean,
        startMuted: Boolean = false,
        preferSpeaker: Boolean? = null,
    ) {
        teardownMedia()
        val gen = sessionGen
        val myPeer = peerId
        val bearer = model.api.token ?: return
        currentCall = session
        greenRoom = null
        minimized = false
        updateRingtone()
        syncCallService()

        val iceServers = runCatching { model.api.callIceServers() }.getOrDefault(Calls.DEFAULT_ICE_SERVERS)
        if (gen != sessionGen) return

        val rtc = WebRtcCallEngine(
            context = context,
            parentScope = model.scope,
            myPeerId = myPeer,
            iceServers = iceServers,
            sendSignal = { toPeer, kind, payload ->
                model.api.postCallSignal(session.id, myPeer, toPeer, kind, payload)
            },
            onChange = { snap ->
                model.scope.launch(Dispatchers.Main) {
                    if (gen == sessionGen) {
                        media = snap
                        syncCallService()
                    }
                }
            },
            onNetworkHandoff = { stream?.reconnectNow() },
        )
        engine = rtc
        rtc.setCaptionReceiveListener { fromPeer, rawJson ->
            val el = parseJson(rawJson) ?: return@setCaptionReceiveListener
            model.scope.launch(Dispatchers.Main) {
                if (gen == sessionGen) handleIncomingDataMessage(fromPeer, el)
            }
        }
        rtc.setDataChannelOpenListener { remotePeer ->
            model.scope.launch(Dispatchers.Main) {
                if (gen != sessionGen) return@launch
                val raisedAt = raisedHands[myPeer] ?: return@launch
                val payload = jobj("kind" to j("hand"), "raised" to j(true), "at" to j(raisedAt))
                rtc.sendCaptionToPeer(remotePeer, payload.toString())
            }
        }

        val (actualMuted, actualVideo) = withContext(Dispatchers.Default) {
            rtc.initMedia(wantVideo, startMuted = startMuted, preferSpeaker = preferSpeaker)
        }
        if (gen != sessionGen) {
            rtc.destroy()
            return
        }
        model.scope.launch {
            runCatching {
                model.api.updateCallMediaState(session.id, myPeer, muted = actualMuted, deafened = false, video = actualVideo, screen = false)
            }
        }
        prevRemotePeers = session.participants.filter { it.state == "joined" && it.peerId != myPeer }.map { it.peerId }.toSet()
        for (p in session.participants) {
            if (p.peerId != myPeer) {
                peerVolumes[p.userId]?.let { rtc.setPeerVolume(p.peerId, it.toDouble()) }
            }
        }
        if (session.dropIn || session.state == "active") playCue(ToneGenerator.TONE_PROP_ACK, 110)
        rtc.syncParticipants(session.joinedPeerIds)

        val evStream = CallEventStream.forMember(
            site = model.api.site,
            token = bearer,
            callId = session.id,
            peerId = myPeer,
            scope = model.scope,
            onState = { next ->
                model.scope.launch(Dispatchers.Main) {
                    if (gen != sessionGen) return@launch
                    currentCall = next
                    updateRingtone()
                    syncCallService()
                    val selfRow = next.participants.firstOrNull { it.peerId == myPeer }
                    if (next.state == "ended" || selfRow?.state == "left") {
                        currentCall = null
                        teardownMedia()
                        if (next.state == "ended") recordCallCard(next)
                        else model.say("You were removed from the call.")
                        refreshActive()
                        return@launch
                    }
                    val nextRemotes = next.participants.filter { it.state == "joined" && it.peerId != myPeer }.map { it.peerId }.toSet()
                    if (!deafened) {
                        if (nextRemotes.any { it !in prevRemotePeers }) playCue(ToneGenerator.TONE_PROP_BEEP, 80, 32)
                        else if (prevRemotePeers.any { it !in nextRemotes }) playCue(ToneGenerator.TONE_PROP_BEEP2, 80, 30)
                    }
                    prevRemotePeers = nextRemotes
                    val nextWaiting = next.waitingParticipants.map { it.peerId }.toSet()
                    if (isModerator && !deafened && nextWaiting.any { it !in prevWaitingPeers }) {
                        playCue(ToneGenerator.TONE_PROP_BEEP, 90, 36)
                    }
                    prevWaitingPeers = nextWaiting
                    pruneRaisedHands(nextRemotes + myPeer)
                    for (p in next.participants) {
                        if (p.peerId != myPeer) {
                            peerVolumes[p.userId]?.let { rtc.setPeerVolume(p.peerId, it.toDouble()) }
                        }
                    }
                    pruneRaisedHands(next.joinedPeerIds.toSet() + myPeer)
                    rtc.syncParticipants(next.joinedPeerIds)
                }
            },
            onSignal = { sig ->
                when (sig.kind) {
                    "caption" -> model.scope.launch(Dispatchers.Main) {
                        if (gen == sessionGen) handleIncomingCaption(sig.fromPeer, sig.payload)
                    }
                    "control" -> model.scope.launch(Dispatchers.Main) {
                        if (gen == sessionGen) handleIncomingControl(sig.payload, rtc)
                    }
                    else -> rtc.handleSignal(sig)
                }
            },
            onFatalClose = { _ ->
                model.scope.launch(Dispatchers.Main) {
                    if (gen != sessionGen) return@launch
                    currentCall = null
                    teardownMedia()
                    model.say("The call ended.")
                    refreshActive()
                }
            },
        )
        stream = evStream
        evStream.start()

        heartbeatJob = model.scope.launch {
            while (isActive && gen == sessionGen) {
                delay(HEARTBEAT_MS)
                runCatching { model.api.updateCallMediaState(session.id, myPeer) }
            }
        }
    }

    // --- Public guest invite calls (/call/:token) ---

    fun openGuestCall(token: String) {
        if (currentCall != null || guestCall != null) {
            model.say("Leave your current call before opening another.")
            return
        }
        val startGen = sessionGen
        guestToken = token
        guestLobby = null
        guestLoading = true
        model.scope.launch {
            try {
                val (session, ice) = model.api.publicCall(token)
                if (startGen != sessionGen || guestToken != token) return@launch
                guestIceServers = ice
                guestLobby = session
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                if (startGen == sessionGen && guestToken == token) {
                    guestToken = null
                    model.say(e.message ?: "This call link has expired or ended.")
                }
            } finally {
                if (startGen == sessionGen && (guestToken == token || guestToken == null)) {
                    guestLoading = false
                }
            }
        }
    }

    fun dismissGuestLobby() {
        if (guestCall == null) {
            guestToken = null
            guestLobby = null
            guestLoading = false
        }
    }

    fun joinGuestCall(displayName: String, withVideo: Boolean, startMuted: Boolean = false) {
        val tok = guestToken ?: return
        val cleanName = displayName.trim().ifEmpty { model.account?.name ?: "Guest" }.take(40)
        if (busy || guestCall != null) return
        busy = true
        val startGen = sessionGen
        val myPeer = makePeerId()
        peerId = myPeer
        model.scope.launch {
            try {
                val session = model.api.joinPublicCall(tok, cleanName, myPeer, video = withVideo, muted = startMuted)
                if (startGen != sessionGen || guestToken != tok) {
                    runCatching { model.api.leavePublicCall(tok, myPeer) }
                    return@launch
                }
                guestLobby = null
                attachGuestSession(tok, session, wantVideo = withVideo, startMuted = startMuted)
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                guestCall = null
                teardownMedia()
                model.say(e.message ?: "Could not join the call.")
            } finally {
                busy = false
            }
        }
    }

    fun leaveGuestCall() {
        val tok = guestToken
        val myPeer = peerId
        guestCall = null
        guestLobby = null
        guestToken = null
        teardownMedia()
        if (tok == null) return
        model.scope.launch {
            runCatching { model.api.leavePublicCall(tok, myPeer) }
        }
    }

    private fun handleIncomingControl(payload: JsonElement, rtc: WebRtcCallEngine?) {
        val obj = payload.obj ?: return
        when (obj["action"].str) {
            "mute" -> {
                wasMutedBeforeDeafen = true
                val mutedNow = rtc?.setMuted(true) ?: true
                syncMediaPatch(muted = mutedNow)
                val by = obj["by"].str?.takeIf { it.isNotBlank() }
                model.say(if (by != null) "Muted by $by" else "Muted by host")
            }
            "denied" -> {
                guestCall = null
                guestToken = null
                teardownMedia()
                model.say("The host declined your request to join.")
            }
        }
    }

    private suspend fun attachGuestSession(
        token: String,
        session: PublicCallSession,
        wantVideo: Boolean,
        startMuted: Boolean = false,
    ) {
        teardownMedia()
        val gen = sessionGen
        val myPeer = peerId
        guestCall = session
        val initialSelf = session.participants.firstOrNull { it.peerId == myPeer }
        guestWaiting = initialSelf?.state == "waiting"
        minimized = false
        syncCallService()

        val iceServers = guestIceServers.ifEmpty { Calls.DEFAULT_ICE_SERVERS }
        var mediaInitialized = false
        val rtc = WebRtcCallEngine(
            context = context,
            parentScope = model.scope,
            myPeerId = myPeer,
            iceServers = iceServers,
            sendSignal = { toPeer, kind, payload ->
                model.api.postPublicCallSignal(token, myPeer, toPeer, kind, payload)
            },
            onChange = { snap ->
                model.scope.launch(Dispatchers.Main) {
                    if (gen == sessionGen) {
                        media = snap
                        syncCallService()
                    }
                }
            },
            onNetworkHandoff = { stream?.reconnectNow() },
        )
        engine = rtc
        rtc.setCaptionReceiveListener { fromPeer, rawJson ->
            val el = parseJson(rawJson) ?: return@setCaptionReceiveListener
            model.scope.launch(Dispatchers.Main) {
                if (gen == sessionGen) handleIncomingDataMessage(fromPeer, el)
            }
        }
        rtc.setDataChannelOpenListener { remotePeer ->
            model.scope.launch(Dispatchers.Main) {
                if (gen != sessionGen) return@launch
                val raisedAt = raisedHands[myPeer] ?: return@launch
                val payload = jobj("kind" to j("hand"), "raised" to j(true), "at" to j(raisedAt))
                rtc.sendCaptionToPeer(remotePeer, payload.toString())
            }
        }

        suspend fun ensureGuestMedia(activeSession: PublicCallSession) {
            if (mediaInitialized) return
            mediaInitialized = true
            val (actualMuted, actualVideo) = withContext(Dispatchers.Default) {
                rtc.initMedia(wantVideo, startMuted = startMuted)
            }
            if (gen != sessionGen) {
                rtc.destroy()
                return
            }
            model.scope.launch {
                runCatching { model.api.updatePublicCallState(token, myPeer, muted = actualMuted, video = actualVideo, screen = false) }
            }
            rtc.syncParticipants(activeSession.joinedPeerIds)
        }

        if (!guestWaiting) {
            ensureGuestMedia(session)
            if (gen != sessionGen) return
        }

        val evStream = CallEventStream.forGuest(
            site = model.api.site,
            inviteToken = token,
            peerId = myPeer,
            scope = model.scope,
            onState = { next ->
                model.scope.launch(Dispatchers.Main) {
                    if (gen != sessionGen) return@launch
                    guestCall = next
                    val selfRow = next.participants.firstOrNull { it.peerId == myPeer }
                    if (next.state == "ended" || selfRow?.state == "left") {
                        teardownMedia()
                        guestCall = null
                        guestToken = null
                        model.say(if (next.state == "ended") "The call ended." else "You were removed from the call.")
                        return@launch
                    }
                    if (selfRow?.state == "declined") {
                        teardownMedia()
                        guestCall = null
                        guestToken = null
                        model.say("The host declined your request to join.")
                        return@launch
                    }
                    if (selfRow?.state == "joined") {
                        guestWaiting = false
                        if (!mediaInitialized) {
                            ensureGuestMedia(next)
                        } else {
                            rtc.syncParticipants(next.joinedPeerIds)
                        }
                    }
                    pruneRaisedHands(next.joinedPeerIds.toSet() + myPeer)
                }
            },
            onSignal = { sig ->
                when (sig.kind) {
                    "caption" -> model.scope.launch(Dispatchers.Main) {
                        if (gen == sessionGen) handleIncomingCaption(sig.fromPeer, sig.payload)
                    }
                    "control" -> model.scope.launch(Dispatchers.Main) {
                        if (gen == sessionGen) handleIncomingControl(sig.payload, rtc)
                    }
                    else -> rtc.handleSignal(sig)
                }
            },
            onFatalClose = { _ ->
                model.scope.launch(Dispatchers.Main) {
                    if (gen != sessionGen) return@launch
                    guestCall = null
                    guestToken = null
                    teardownMedia()
                    model.say("The call ended.")
                }
            },
        )
        stream = evStream
        evStream.start()

        heartbeatJob = model.scope.launch {
            while (isActive && gen == sessionGen) {
                delay(HEARTBEAT_MS)
                runCatching { model.api.updatePublicCallState(token, myPeer) }
            }
        }
    }

    // --- Live controls ---

    fun toggleMute() {
        val rtc = engine ?: return
        val next = rtc.setMuted(!rtc.snapshot().muted)
        var nextDeafened = deafened
        if (!next && nextDeafened) {
            nextDeafened = rtc.setDeafened(false)
            deafened = false
        }
        playCue(if (next) ToneGenerator.TONE_PROP_NACK else ToneGenerator.TONE_PROP_ACK, 70, 30)
        syncMediaPatch(muted = next, deafened = nextDeafened)
    }

    fun toggleDeafen() {
        val rtc = engine ?: return
        val want = !deafened
        val nextMuted: Boolean
        if (want) {
            wasMutedBeforeDeafen = rtc.snapshot().muted
            nextMuted = rtc.setMuted(true)
            rtc.setDeafened(true)
            deafened = true
            playCue(ToneGenerator.TONE_PROP_NACK, 100, 35)
        } else {
            rtc.setDeafened(false)
            deafened = false
            nextMuted = rtc.setMuted(wasMutedBeforeDeafen)
            playCue(ToneGenerator.TONE_PROP_ACK, 100, 35)
        }
        syncMediaPatch(muted = nextMuted, deafened = deafened)
    }

    fun setPeerVolume(userId: String, peerId: String, volume: Float, persist: Boolean = false) {
        val clamped = volume.coerceIn(0f, 2f)
        peerVolumes = peerVolumes + (userId to clamped)
        engine?.setPeerVolume(peerId, clamped.toDouble())
        if (persist) savePeerVolumes(context, peerVolumes)
    }

    fun persistPeerVolumes() {
        savePeerVolumes(context, peerVolumes)
    }

    // --- Floating Reactions & Raise Hand (P2P DataChannel) ---

    fun sendReaction(emoji: String) {
        val clean = emoji.trim().take(8)
        if (clean.isEmpty() || (currentCall == null && guestCall == null)) return
        val now = System.currentTimeMillis()
        if (now - lastReactionSentMs < 150L) return
        lastReactionSentMs = now
        val rid = "r-$now-${UUID.randomUUID().toString().take(4)}"
        appendReactionBurst(rid, peerId, "You", clean, now)
        val payload = jobj("kind" to j("reaction"), "id" to j(rid), "emoji" to j(clean), "at" to j(now))
        engine?.broadcastCaption(payload.toString())
    }

    fun toggleRaiseHand() {
        if (currentCall == null && guestCall == null) return
        val now = System.currentTimeMillis()
        val nextRaised = peerId !in raisedHands
        raisedHands = if (nextRaised) raisedHands + (peerId to now) else raisedHands - peerId
        val payload = jobj("kind" to j("hand"), "raised" to j(nextRaised), "at" to j(now))
        engine?.broadcastCaption(payload.toString())
    }

    private fun pruneRaisedHands(activePeers: Set<String>) {
        if (raisedHands.isEmpty()) return
        val kept = raisedHands.filterKeys { it in activePeers }
        if (kept.size != raisedHands.size) raisedHands = kept
    }

    private fun appendReactionBurst(id: String, fromPeer: String, speaker: String, emoji: String, at: Long) {
        if (reactions.any { it.id == id }) return
        reactions = (reactions + CallReactionBurst(id, fromPeer, speaker, emoji, at)).takeLast(16)
        val gen = sessionGen
        model.scope.launch(Dispatchers.Main) {
            delay(2_800L)
            if (gen == sessionGen) {
                reactions = reactions.filterNot { it.id == id }
            }
        }
    }

    private fun handleIncomingDataMessage(fromPeer: String, payload: JsonElement) {
        val obj = payload.obj ?: return
        when (obj["kind"].str) {
            "reaction" -> {
                val emoji = obj["emoji"].str?.trim()?.take(8).orEmpty()
                if (emoji.isEmpty()) return
                val rawId = obj["id"].str?.takeIf { it.isNotBlank() } ?: "${System.currentTimeMillis()}"
                val at = obj["at"].long ?: System.currentTimeMillis()
                val speaker = currentCall?.participants?.firstOrNull { it.peerId == fromPeer }?.name
                    ?: guestCall?.participants?.firstOrNull { it.peerId == fromPeer }?.name
                    ?: "Participant"
                appendReactionBurst("$fromPeer:$rawId", fromPeer, speaker, emoji, at)
            }
            "hand" -> {
                val raised = obj["raised"].bool == true
                val wasRaised = fromPeer in raisedHands
                val at = obj["at"].long ?: System.currentTimeMillis()
                raisedHands = if (raised) raisedHands + (fromPeer to at) else raisedHands - fromPeer
                if (raised && !wasRaised && !deafened) {
                    playCue(ToneGenerator.TONE_PROP_BEEP, 70, 30)
                }
            }
            else -> handleIncomingCaption(fromPeer, payload)
        }
    }

    private fun isCurrentCallPrivate(): Boolean =
        currentCall?.let { call -> model.vault(call.vaultId)?.let { it.isEncrypted || it.isPrivate } } == true

    fun toggleCaptions() {
        val next = !captionsEnabled
        captionsEnabled = next
        captionNotice = null
        val rtc = engine ?: return
        if (next) {
            val gen = sessionGen
            startCaptionCapture(gen, rtc)
            val target = captionTranslateTo
            if (target.isNotBlank()) {
                val recent = captions.filter { it.final && it.translatedTo != target }.takeLast(5)
                for (entry in recent) {
                    translateCaptionEntry(gen, entry.id, entry.text, entry.lang, target)
                }
            }
        } else {
            stopCaptionCapture()
        }
    }

    private fun buildCaptionStreamUrl(): Pair<String, String?>? {
        val site = model.api.site.trimEnd('/')
        val wsBase = when {
            site.startsWith("https://") -> "wss://${site.removePrefix("https://")}"
            site.startsWith("http://") -> "ws://${site.removePrefix("http://")}"
            else -> return null
        }
        val spoken = captionSpokenLang.trim()
        val langQuery = if (spoken.isNotEmpty()) "lang=${URLEncoder.encode(spoken, "UTF-8")}" else ""
        val call = currentCall
        if (call != null) {
            val bearer = model.api.token ?: return null
            val q = if (langQuery.isNotEmpty()) "?$langQuery" else ""
            return "$wsBase/api/calls/${URLEncoder.encode(call.id, "UTF-8")}/transcribe/stream$q" to bearer
        }
        val tok = guestToken
        if (tok != null && guestCall != null) {
            val peerQ = "peer=${URLEncoder.encode(peerId, "UTF-8")}"
            val q = if (langQuery.isNotEmpty()) "?$peerQ&$langQuery" else "?$peerQ"
            return "$wsBase/api/public/calls/${URLEncoder.encode(tok, "UTF-8")}/transcribe/stream$q" to null
        }
        return null
    }

    private fun startCaptionCapture(gen: Int, rtc: WebRtcCallEngine) {
        stopCaptionCapture()
        if (isCurrentCallPrivate()) {
            captionNotice = "Private/encrypted spaces don't send audio to server AI. P2P captions from peers still appear."
            return
        }
        val wsTarget = buildCaptionStreamUrl()
        if (wsTarget == null) {
            rtc.setCaptionChunkListener { wav -> handleLocalCaptionWav(gen, wav) }
            return
        }
        val (url, bearer) = wsTarget
        val fallbackTriggered = AtomicBoolean(false)
        val client = CallCaptionStreamClient(
            url = url,
            bearerToken = bearer,
            scope = model.scope,
            onTranscript = { rawId, text, detectedLang, isFinal ->
                if (gen != sessionGen || !captionsEnabled) return@CallCaptionStreamClient
                emitLocalCaption(gen, rawId, text, detectedLang ?: captionSpokenLang.ifBlank { null }, isFinal)
            },
            onFallback = {
                if (!fallbackTriggered.compareAndSet(false, true)) return@CallCaptionStreamClient
                model.scope.launch(Dispatchers.Main) {
                    if (gen != sessionGen || !captionsEnabled) return@launch
                    val curRtc = engine ?: return@launch
                    captionStream?.close()
                    captionStream = null
                    captionNotice = "Using Whisper batch fallback (streaming captions unavailable)."
                    curRtc.setCaptionPcmListener(null)
                    curRtc.setCaptionChunkListener { wav -> handleLocalCaptionWav(gen, wav) }
                }
            },
        )
        captionStream = client
        client.start()
        rtc.setCaptionPcmListener { pcm -> client.sendPcm(pcm) }
    }

    private fun stopCaptionCapture() {
        engine?.setCaptionPcmListener(null)
        engine?.setCaptionChunkListener(null)
        captionStream?.close()
        captionStream = null
        lastInterimBroadcastId = ""
        lastInterimBroadcastMs = 0L
    }

    fun updateCaptionSpokenLang(lang: String) {
        captionSpokenLang = lang
        saveCaptionSpokenLang(context, lang)
        val rtc = engine
        if (captionsEnabled && rtc != null) {
            startCaptionCapture(sessionGen, rtc)
        }
    }

    fun updateCaptionTranslateTo(lang: String) {
        captionTranslateTo = lang
        saveCaptionTranslateTo(context, lang)
        // Always clear stale translations from any previous target language first.
        captions = captions.map {
            if (it.translated != null || it.translatedTo != null) it.copy(translated = null, translatedTo = null) else it
        }
        if (lang.isBlank() || !captionsEnabled) return
        val gen = sessionGen
        val recent = captions.filter { it.final }.takeLast(5)
        for (entry in recent) {
            translateCaptionEntry(gen, entry.id, entry.text, entry.lang, lang)
        }
    }

    fun copyTranscript() {
        val finals = captions.filter { it.final && it.text.isNotBlank() }
        if (finals.isEmpty()) return
        val text = finals.joinToString("\n") { line ->
            if (!line.translated.isNullOrBlank() && line.translated != line.text) {
                "${line.speaker}: ${line.translated} (${line.text})"
            } else {
                "${line.speaker}: ${line.text}"
            }
        }
        copyToClipboard("Call transcript", text)
        model.say("Transcript copied.")
    }

    private fun emitLocalCaption(gen: Int, rawId: String, text: String, detectedLang: String?, isFinal: Boolean) {
        val clean = text.trim()
        if (clean.isEmpty()) return
        val myPeer = peerId
        val fullId = "$myPeer:$rawId"
        val at = System.currentTimeMillis()
        // 1. Render locally immediately (zero wait on signaling or broadcast).
        model.scope.launch(Dispatchers.Main) {
            if (gen != sessionGen) return@launch
            captionNotice = null
            val myName = currentCall?.participants?.firstOrNull { it.peerId == myPeer }?.name
                ?: guestCall?.participants?.firstOrNull { it.peerId == myPeer }?.name
                ?: "You"
            upsertCaption(
                CallCaptionEntry(
                    id = fullId,
                    peerId = myPeer,
                    speaker = myName,
                    isLocal = true,
                    text = clean,
                    lang = detectedLang,
                    final = isFinal,
                    at = at,
                ),
            )
            val target = captionTranslateTo
            if (captionsEnabled && isFinal && target.isNotBlank()) {
                translateCaptionEntry(gen, fullId, clean, detectedLang, target)
            }
        }

        // 2. Broadcast over DTLS-encrypted WebRTC DataChannel (~20-50 ms); throttle interims to 250 ms.
        if (!isFinal) {
            if (rawId == lastInterimBroadcastId && at - lastInterimBroadcastMs < 250L) return
            lastInterimBroadcastId = rawId
            lastInterimBroadcastMs = at
        }
        val payload = jobj(
            "kind" to j("caption"),
            "id" to j(rawId),
            "text" to j(clean),
            "lang" to j(detectedLang),
            "final" to j(isFinal),
            "at" to j(at),
        )
        val deliveredP2P = engine?.broadcastCaption(payload.toString()) == true

        // 3. Fall back to signaling server ONLY for finalized lines when any peer lacks an open DataChannel.
        if (isFinal && !deliveredP2P && !isCurrentCallPrivate()) {
            val call = currentCall
            val tok = guestToken
            model.scope.launch(Dispatchers.IO) {
                runCatching {
                    when {
                        call != null -> model.api.postCallSignal(call.id, myPeer, null, "caption", payload)
                        tok != null -> model.api.postPublicCallSignal(tok, myPeer, null, "caption", payload)
                    }
                }
            }
        }
    }

    private suspend fun handleLocalCaptionWav(gen: Int, wav: ByteArray) {
        val call = currentCall
        val tok = guestToken
        val myPeer = peerId
        val spokenHint = captionSpokenLang.ifBlank { null }
        val res = runCatching {
            when {
                call != null -> model.api.transcribeCallChunk(call.id, wav, spokenHint)
                tok != null && guestCall != null -> model.api.transcribePublicCallChunk(tok, myPeer, wav, spokenHint)
                else -> return
            }
        }.getOrElse { err ->
            withContext(Dispatchers.Main) {
                if (gen == sessionGen && captionsEnabled) {
                    captionNotice = err.message ?: "Live captions unavailable"
                }
            }
            return
        }
        val text = res.text.trim()
        if (text.isEmpty()) return
        val detectedLang = res.language?.takeIf { it.isNotBlank() } ?: spokenHint
        val rawId = "c-${System.currentTimeMillis()}-${UUID.randomUUID().toString().take(4)}"
        emitLocalCaption(gen, rawId, text, detectedLang, isFinal = true)
    }

    private fun handleIncomingCaption(fromPeer: String, payload: JsonElement) {
        val obj = payload.obj ?: return
        val text = obj["text"].str?.trim().orEmpty()
        if (text.isEmpty()) return
        val rawId = obj["id"].str?.takeIf { it.isNotBlank() } ?: "${System.currentTimeMillis()}"
        val fullId = "$fromPeer:$rawId"
        val existing = captions.firstOrNull { it.id == fullId }
        val lang = obj["lang"].str?.takeIf { it.isNotBlank() }
        val isFinal = obj["final"].bool ?: true
        if (existing != null && existing.final && (!isFinal || existing.text == text)) return
        val at = obj["at"].long ?: System.currentTimeMillis()
        val speaker = currentCall?.participants?.firstOrNull { it.peerId == fromPeer }?.name
            ?: guestCall?.participants?.firstOrNull { it.peerId == fromPeer }?.name
            ?: "Participant"
        upsertCaption(
            CallCaptionEntry(
                id = fullId,
                peerId = fromPeer,
                speaker = speaker,
                isLocal = false,
                text = text,
                lang = lang,
                final = isFinal,
                at = at,
            ),
        )
        val target = captionTranslateTo
        if (captionsEnabled && isFinal && target.isNotBlank()) {
            val fromHint = lang ?: captionSpokenLang.ifBlank { null }
            translateCaptionEntry(sessionGen, fullId, text, fromHint, target)
        }
    }

    private fun translateCaptionEntry(gen: Int, id: String, text: String, fromLang: String?, toLang: String) {
        if (toLang.isBlank()) return
        if (!fromLang.isNullOrBlank() && normLang(fromLang) == normLang(toLang)) return
        val call = currentCall
        val isPrivate = isCurrentCallPrivate()
        val tok = guestToken
        val myPeer = peerId
        model.scope.launch(Dispatchers.IO) {
            // 1. Try instant on-device ML Kit translation first (~20-50 ms, works offline and in E2EE spaces).
            val local = runCatching {
                Translations.translateCaptionOnDevice(
                    text = text,
                    fromHint = fromLang,
                    toLang = toLang,
                    allowSimplifiedForHant = isPrivate,
                )
            }.getOrNull()
            if (local != null) {
                val (translatedText, detectedFrom) = local
                val unchanged = translatedText.trim() == text.trim() ||
                    normLang(detectedFrom) == normLang(toLang)
                model.scope.launch(Dispatchers.Main) {
                    if (gen != sessionGen || captionTranslateTo != toLang) return@launch
                    captions = captions.map { e ->
                        if (e.id != id) e
                        else if (unchanged) e.copy(lang = detectedFrom.ifBlank { e.lang })
                        else e.copy(lang = detectedFrom.ifBlank { e.lang }, translated = translatedText, translatedTo = toLang)
                    }
                }
                return@launch
            }
            // 2. Never send private/E2EE space call captions to the server for translation.
            if (isPrivate) return@launch
            val res = runCatching {
                when {
                    call != null -> model.api.translateCallCaption(call.id, text, toLang, fromLang)
                    tok != null && guestCall != null -> model.api.translatePublicCallCaption(tok, myPeer, text, toLang, fromLang)
                    else -> return@launch
                }
            }.getOrNull() ?: return@launch
            model.scope.launch(Dispatchers.Main) {
                if (gen != sessionGen || captionTranslateTo != toLang) return@launch
                captions = captions.map { e ->
                    if (e.id != id) e
                    else if (res.unchanged) e.copy(lang = res.from.ifBlank { e.lang })
                    else e.copy(lang = res.from.ifBlank { e.lang }, translated = res.text, translatedTo = toLang)
                }
            }
        }
    }

    private fun upsertCaption(entry: CallCaptionEntry) {
        val idx = captions.indexOfFirst { it.id == entry.id }
        val updated = if (idx >= 0) {
            captions.toMutableList().apply { this[idx] = this[idx].copy(text = entry.text, lang = entry.lang ?: this[idx].lang, final = entry.final, at = entry.at) }
        } else {
            (captions + entry).takeLast(200)
        }
        captions = updated
    }

    private fun normLang(code: String): String {
        val lower = code.trim().lowercase()
        return when {
            lower.startsWith("zh-tw") || lower.startsWith("zh-hk") || lower.startsWith("zh-mo") || lower.startsWith("zh-hant") -> "zh-hant"
            lower.startsWith("zh") -> "zh"
            else -> lower.substringBefore('-')
        }
    }

    fun toggleVideo() {
        val rtc = engine ?: return
        val gen = sessionGen
        val want = !rtc.snapshot().video
        model.scope.launch {
            if (want) {
                // Android 14+ requires FOREGROUND_SERVICE_TYPE_CAMERA before opening the camera mid-call.
                val spec = ongoingNotificationSpec()
                lastFgsSig = null
                CallForegroundService.startOrUpdate(
                    context = context,
                    title = spec?.title ?: "Ongoing call",
                    isVideo = true,
                    isMuted = media.muted,
                    isScreen = media.screen,
                    startedAt = spec?.startedAt ?: 0L,
                    isPrivate = spec?.isPrivate ?: false,
                    useCameraFgs = true,
                )
                delay(80L)
            }
            if (gen != sessionGen || engine !== rtc) return@launch
            val actual = withContext(Dispatchers.Default) { rtc.setVideo(want) }
            if (gen != sessionGen || engine !== rtc) return@launch
            syncMediaPatch(video = actual)
            lastFgsSig = null
            syncCallService()
        }
    }

    fun toggleSpeaker() {
        engine?.toggleSpeaker()
    }

    fun selectAudioRoute(routeId: String) {
        engine?.selectAudioRoute(routeId)
    }

    fun switchCamera() {
        engine?.switchCamera()
    }

    fun startScreenShare(permissionData: Intent) {
        val rtc = engine ?: return
        val gen = sessionGen
        // Android 14+ requires the mediaProjection foreground service type BEFORE calling getMediaProjection.
        val spec = ongoingNotificationSpec()
        lastFgsSig = null
        CallForegroundService.startOrUpdate(
            context = context,
            title = spec?.title ?: "Ongoing call",
            isVideo = media.video,
            isMuted = media.muted,
            isScreen = true,
            startedAt = spec?.startedAt ?: 0L,
            isPrivate = spec?.isPrivate ?: false,
            useCameraFgs = media.video,
        )
        model.scope.launch {
            delay(120L)
            if (gen != sessionGen || engine !== rtc) return@launch
            val started = withContext(Dispatchers.Default) {
                rtc.startScreenShare(permissionData) {
                    model.scope.launch(Dispatchers.Main) {
                        if (gen != sessionGen || engine !== rtc) return@launch
                        syncMediaPatch(screen = false)
                        lastFgsSig = null
                        syncCallService()
                    }
                }
            }
            if (gen != sessionGen || engine !== rtc) {
                if (started) withContext(Dispatchers.Default) { rtc.stopScreenShare() }
                return@launch
            }
            if (started) syncMediaPatch(screen = true)
            lastFgsSig = null
            syncCallService()
        }
    }

    fun stopScreenShare() {
        val rtc = engine ?: return
        model.scope.launch {
            withContext(Dispatchers.Default) { rtc.stopScreenShare() }
            syncMediaPatch(screen = false)
            syncCallService()
        }
    }

    private fun syncMediaPatch(
        muted: Boolean? = null,
        deafened: Boolean? = null,
        video: Boolean? = null,
        screen: Boolean? = null,
    ) {
        val myPeer = peerId
        currentCall?.let { call ->
            model.scope.launch {
                runCatching { model.api.updateCallMediaState(call.id, myPeer, muted = muted, deafened = deafened, video = video, screen = screen) }
            }
            return
        }
        val tok = guestToken
        if (guestCall != null && tok != null) {
            model.scope.launch {
                runCatching { model.api.updatePublicCallState(tok, myPeer, muted = muted, deafened = deafened, video = video, screen = screen) }
            }
        }
    }

    private fun postInviteMessage(session: CallSession, url: String) {
        val vault = model.vault(session.vaultId) ?: return
        if (!canPostIn(vault)) return
        val emoji = if (session.kind == "video") "📹" else "📞"
        val label = if (session.kind == "video") "video call" else "voice call"
        val text = "$emoji Join my $label: $url"
        val author = CardAuthor(session.createdBy, session.creatorName, session.creatorPicture)
        model.scope.launch {
            runCatching {
                model.repo.createNote(
                    content = Doc.fromText(text),
                    vaultId = session.vaultId,
                    extra = jobj("author" to author.json),
                    auto = true,
                )
                model.refresh()
                model.sync?.sync()
            }
        }
    }

    private fun recordCallCard(session: CallSession) {
        if (session.dropIn) return
        if (!loggedCallIds.add(session.id)) return
        model.scope.launch {
            val isCaller = session.createdBy == model.accountId
            // The caller records the card at once; others wait a moment and sync, in case the caller already did.
            if (!isCaller) {
                delay(CALLEE_RECORD_DELAY_MS)
                runCatching { model.sync?.sync() }
            }
            val cardId = Calls.callCardId(session.id)
            if (model.repo.isKept(cardId)) return@launch
            val vault = model.vault(session.vaultId) ?: return@launch
            if (!canPostIn(vault)) return@launch
            val info = Calls.buildCallInfo(session)
            val fallback = Calls.callPresentation(info, outgoing = false, callerName = session.creatorName).title
            val author = CardAuthor(session.createdBy, session.creatorName, session.creatorPicture)
            runCatching {
                model.repo.createNote(
                    id = cardId,
                    content = Doc.fromText(fallback),
                    vaultId = session.vaultId,
                    createdAt = session.createdAt.takeIf { it > 0L },
                    extra = jobj("author" to author.json, "call" to info.json),
                    auto = true,
                )
                model.refresh()
                model.sync?.sync()
            }
        }
    }

    private fun copyToClipboard(label: String, text: String) {
        val cm = context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager ?: return
        cm.setPrimaryClip(ClipData.newPlainText(label, text))
    }

    /** Tears down call state and media. Returns `(memberCallId, peerId)` when the caller will invoke `leaveCall` before revoking the session token. */
    fun cleanup(sendRemoteLeave: Boolean = true, leavingToken: String? = null): Pair<String, String>? {
        val leavingMemberCall = currentCall
        val leavingGuestToken = guestToken
        val leavingGuestCall = guestCall
        val leavingPeer = peerId
        val apiClient = if (leavingToken != null) dev.notesapp.core.ServerApi(model.api.site, leavingToken) else model.api
        stopPolling()
        refreshActiveJob?.cancel()
        refreshActiveJob = null
        activeCalls = emptyList()
        declinedIds.clear()
        loggedCallIds.clear()
        busy = false
        currentCall = null
        guestCall = null
        guestLobby = null
        guestToken = null
        guestLoading = false
        greenRoom = null
        teardownMedia()
        if (leavingGuestCall != null && leavingGuestToken != null) {
            model.scope.launch(Dispatchers.IO) {
                runCatching { apiClient.leavePublicCall(leavingGuestToken, leavingPeer) }
            }
        }
        val pendingMemberLeave = leavingMemberCall?.let { it.id to leavingPeer }
        if (sendRemoteLeave && pendingMemberLeave != null && apiClient.token != null) {
            model.scope.launch(Dispatchers.IO) {
                runCatching { apiClient.leaveCall(pendingMemberLeave.first, pendingMemberLeave.second) }
            }
            return null
        }
        return pendingMemberLeave
    }

    private companion object {
        // Matches Web's `CallContext.tsx` (`ACTIVE_POLL_MS`, `HEARTBEAT_MS`).
        const val ACTIVE_POLL_MS = 90_000L
        const val HEARTBEAT_MS = 12_000L
        const val CALLEE_RECORD_DELAY_MS = 1_200L
        const val RING_TONE_MS = 500L
        const val INCOMING_RING_PERIOD_MS = 2_200L
        const val OUTGOING_RING_PERIOD_MS = 3_200L
        const val INCOMING_RING_VOLUME = 55
        const val OUTGOING_RING_VOLUME = 25
        const val PREFS_NAME = "notes_call_prefs"
        const val CAPTION_PREFS_NAME = "notes_call_caption_prefs"
        const val KEY_TRANSLATE_TO = "translate_to"
        const val KEY_SPOKEN_LANG = "spoken_lang"

        fun loadCaptionTranslateTo(context: Context): String = runCatching {
            context.getSharedPreferences(CAPTION_PREFS_NAME, Context.MODE_PRIVATE).getString(KEY_TRANSLATE_TO, "").orEmpty()
        }.getOrDefault("")

        fun saveCaptionTranslateTo(context: Context, lang: String) {
            runCatching {
                context.getSharedPreferences(CAPTION_PREFS_NAME, Context.MODE_PRIVATE)
                    .edit()
                    .putString(KEY_TRANSLATE_TO, lang)
                    .apply()
            }
        }

        fun loadCaptionSpokenLang(context: Context): String = runCatching {
            context.getSharedPreferences(CAPTION_PREFS_NAME, Context.MODE_PRIVATE).getString(KEY_SPOKEN_LANG, "").orEmpty()
        }.getOrDefault("")

        fun saveCaptionSpokenLang(context: Context, lang: String) {
            runCatching {
                context.getSharedPreferences(CAPTION_PREFS_NAME, Context.MODE_PRIVATE)
                    .edit()
                    .putString(KEY_SPOKEN_LANG, lang)
                    .apply()
            }
        }

        fun loadPeerVolumes(context: Context): Map<String, Float> = runCatching {
            val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            prefs.all.mapNotNull { (k, v) -> (v as? Float)?.let { k to it.coerceIn(0f, 2f) } }.toMap()
        }.getOrDefault(emptyMap())

        fun savePeerVolumes(context: Context, map: Map<String, Float>) {
            runCatching {
                val ed = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE).edit()
                ed.clear()
                for ((k, v) in map) ed.putFloat(k, v)
                ed.apply()
            }
        }
    }
}

/**
 * Streams raw 16 kHz Int16 LE PCM frames over WebSocket to `/api/calls/:id/transcribe/stream`
 * (Cloudflare Workers AI `@cf/deepgram/nova-3`), emitting live interim (~250-350 ms) and finalized
 * transcripts. Automatically invokes [onFallback] on handshake/transport errors so the controller
 * can seamlessly fall back to batch Whisper chunks.
 */
internal class CallCaptionStreamClient(
    private val url: String,
    private val bearerToken: String?,
    private val scope: CoroutineScope,
    private val onTranscript: (id: String, text: String, detectedLang: String?, isFinal: Boolean) -> Unit,
    private val onFallback: () -> Unit,
) {
    private val closed = AtomicBoolean(false)
    private val lock = Any()
    @Volatile private var ws: WebSocket? = null
    @Volatile private var isOpen = false
    @Volatile private var everOpened = false
    @Volatile private var reconnectAttempts = 0
    private var keepAliveJob: Job? = null
    private var reconnectJob: Job? = null
    private var utteranceId: String = nextUtteranceId()
    private var committedPrefix: String = ""

    fun start() {
        if (closed.get()) return
        connect()
    }

    private fun isCurrentSocket(webSocket: WebSocket): Boolean = synchronized(lock) { ws === webSocket }

    private fun connect() {
        if (closed.get()) return
        val reqBuilder = Request.Builder().url(url)
        if (!bearerToken.isNullOrBlank()) {
            reqBuilder.header("Authorization", "Bearer $bearerToken")
        }
        synchronized(lock) {
            if (closed.get()) return
            committedPrefix = ""
            utteranceId = nextUtteranceId()
            ws = sharedClient.newWebSocket(reqBuilder.build(), object : WebSocketListener() {
                override fun onOpen(webSocket: WebSocket, response: Response) {
                    if (closed.get() || !isCurrentSocket(webSocket)) {
                        runCatching { webSocket.close(1000, "closed") }
                        return
                    }
                    isOpen = true
                    everOpened = true
                    reconnectAttempts = 0
                    keepAliveJob?.cancel()
                    keepAliveJob = scope.launch(Dispatchers.IO) {
                        while (isActive && !closed.get() && isOpen && isCurrentSocket(webSocket)) {
                            delay(7_500L)
                            if (closed.get() || !isOpen || !isCurrentSocket(webSocket)) break
                            runCatching { webSocket.send("""{"type":"KeepAlive"}""") }
                        }
                    }
                }

                override fun onMessage(webSocket: WebSocket, text: String) {
                    if (closed.get() || !isCurrentSocket(webSocket)) return
                    handleDeepgramMessage(text)
                }

                override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                    if (isCurrentSocket(webSocket)) isOpen = false
                    runCatching { webSocket.close(code, reason) }
                }

                override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                    if (!isCurrentSocket(webSocket)) return
                    isOpen = false
                    keepAliveJob?.cancel()
                    synchronized(lock) { if (ws === webSocket) ws = null }
                    handleDisconnect()
                }

                override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                    if (!isCurrentSocket(webSocket)) return
                    isOpen = false
                    keepAliveJob?.cancel()
                    synchronized(lock) { if (ws === webSocket) ws = null }
                    handleDisconnect()
                }
            })
        }
    }

    private fun handleDisconnect() {
        if (closed.get()) return
        // Reconnect briefly on mid-call idle timeout or network blip instead of permanently downgrading to batch Whisper.
        if (everOpened && reconnectAttempts < 2) {
            reconnectAttempts += 1
            val delayMs = reconnectAttempts * 1_000L
            reconnectJob?.cancel()
            reconnectJob = scope.launch(Dispatchers.IO) {
                delay(delayMs)
                if (!closed.get()) connect()
            }
            return
        }
        onFallback()
    }

    fun sendPcm(pcm: ByteArray) {
        if (closed.get() || !isOpen || pcm.isEmpty()) return
        val socket = ws ?: return
        if (socket.queueSize() > 262_144L) return
        runCatching { socket.send(pcm.toByteString(0, pcm.size)) }
    }

    fun close() {
        if (!closed.compareAndSet(false, true)) return
        isOpen = false
        reconnectJob?.cancel()
        reconnectJob = null
        keepAliveJob?.cancel()
        keepAliveJob = null
        val socket = synchronized(lock) {
            val s = ws
            ws = null
            s
        }
        if (socket != null) {
            runCatching { socket.send("""{"type":"CloseStream"}""") }
            runCatching { socket.close(1000, "done") }
        }
    }

    private fun handleDeepgramMessage(raw: String) {
        val root = parseJson(raw)?.obj ?: return
        val type = root["type"].str
        if (type != null && type != "Results") return
        val channel = root["channel"].obj ?: return
        val alt = channel["alternatives"].arr?.firstOrNull()?.obj ?: return
        val transcript = alt["transcript"].str?.trim().orEmpty()
        val isFinal = root["is_final"].bool == true
        val speechFinal = root["speech_final"].bool == true
        val detectedLang = channel["detected_language"].str?.takeIf { it.isNotBlank() }
            ?: alt["languages"].arr?.firstOrNull()?.str?.takeIf { it.isNotBlank() }

        var emitId: String? = null
        var emitText: String? = null
        var emitFinal = false
        synchronized(lock) {
            if (transcript.isNotEmpty()) {
                val combined = joinTranscriptSegments(committedPrefix, transcript)
                if (isFinal) {
                    committedPrefix = combined
                    if (speechFinal || combined.length >= 160) {
                        emitId = utteranceId
                        emitText = combined
                        emitFinal = true
                        committedPrefix = ""
                        utteranceId = nextUtteranceId()
                    } else {
                        emitId = utteranceId
                        emitText = combined
                        emitFinal = false
                    }
                } else {
                    emitId = utteranceId
                    emitText = combined
                    emitFinal = false
                }
            } else if (speechFinal && committedPrefix.isNotEmpty()) {
                emitId = utteranceId
                emitText = committedPrefix
                emitFinal = true
                committedPrefix = ""
                utteranceId = nextUtteranceId()
            }
        }
        val id = emitId ?: return
        val text = emitText ?: return
        onTranscript(id, text, detectedLang, emitFinal)
    }

    private companion object {
        val sharedClient: OkHttpClient by lazy {
            OkHttpClient.Builder()
                .connectTimeout(10, TimeUnit.SECONDS)
                .readTimeout(0, TimeUnit.MILLISECONDS) // Required for long-lived WebSockets
                .pingInterval(20, TimeUnit.SECONDS)
                .build()
        }

        fun nextUtteranceId(): String = "s-${System.currentTimeMillis()}-${UUID.randomUUID().toString().take(4)}"

        fun isCjkChar(ch: Char): Boolean {
            val block = Character.UnicodeBlock.of(ch)
            return block == Character.UnicodeBlock.CJK_UNIFIED_IDEOGRAPHS ||
                block == Character.UnicodeBlock.CJK_UNIFIED_IDEOGRAPHS_EXTENSION_A ||
                block == Character.UnicodeBlock.CJK_COMPATIBILITY_IDEOGRAPHS ||
                block == Character.UnicodeBlock.HIRAGANA ||
                block == Character.UnicodeBlock.KATAKANA ||
                block == Character.UnicodeBlock.CJK_SYMBOLS_AND_PUNCTUATION ||
                block == Character.UnicodeBlock.HALFWIDTH_AND_FULLWIDTH_FORMS
        }

        fun joinTranscriptSegments(prefix: String, next: String): String {
            if (prefix.isEmpty()) return next
            if (isCjkChar(prefix.last()) || isCjkChar(next.first())) return "$prefix$next"
            return "$prefix $next"
        }
    }
}
