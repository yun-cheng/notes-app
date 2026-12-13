package dev.notesapp.app

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.media.AudioManager
import android.media.ToneGenerator
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import dev.notesapp.core.CallEventStream
import dev.notesapp.core.CallSession
import dev.notesapp.core.Calls
import dev.notesapp.core.CardAuthor
import dev.notesapp.core.Doc
import dev.notesapp.core.IceServerEntry
import dev.notesapp.core.PublicCallSession
import dev.notesapp.core.j
import dev.notesapp.core.jobj
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.util.UUID

/**
 * Coordinates voice, video, and group calls across shared spaces, Telegram invite-to-call chats,
 * and public `/call/:token` guest links — mirroring Web's `CallContext.tsx` and `guestCall.tsx`.
 */
class CallController(private val model: AppModel, private val context: Context) {
    var activeCalls by mutableStateOf<List<CallSession>>(emptyList()); private set
    var currentCall by mutableStateOf<CallSession?>(null); private set
    var media by mutableStateOf(CallMediaSnapshot()); private set
    var minimized by mutableStateOf(false)
    var busy by mutableStateOf(false); private set
    var error by mutableStateOf<String?>(null)

    /** Pending or joined guest invite call opened via `/call/:token` deep link. */
    var guestToken by mutableStateOf<String?>(null); private set
    var guestLobby by mutableStateOf<PublicCallSession?>(null); private set
    var guestCall by mutableStateOf<PublicCallSession?>(null); private set
    var guestLoading by mutableStateOf(false); private set
    private var guestIceServers: List<IceServerEntry> = emptyList()

    private val declinedIds = HashSet<String>()
    private val loggedCallIds = HashSet<String>()
    private var peerId: String = makePeerId()
    private var sessionGen = 0
    private var engine: WebRtcCallEngine? = null
    private var stream: CallEventStream? = null
    private var heartbeatJob: Job? = null
    private var pollJob: Job? = null
    private var ringJob: Job? = null
    private var ringMode: String? = null

    val myPeerId: String get() = peerId

    val incomingCall: CallSession?
        get() {
            if (currentCall != null || guestCall != null) return null
            val me = model.accountId
            return activeCalls.firstOrNull { c ->
                c.state == "ringing" &&
                    c.createdBy != me &&
                    c.id !in declinedIds &&
                    c.participants.none { it.userId == me && (it.state == "joined" || it.state == "declined") }
            }
        }

    fun activeCallForVault(vaultId: String): CallSession? =
        activeCalls.firstOrNull { it.vaultId == vaultId }

    private fun makePeerId(): String = "p-${UUID.randomUUID().toString().replace("-", "").take(12)}"

    fun startPolling() {
        pollJob?.cancel()
        pollJob = model.scope.launch {
            while (isActive) {
                if (model.isLiveActive && model.phase == AppModel.Phase.signedIn) {
                    refreshActive()
                }
                delay(15_000L)
            }
        }
    }

    fun stopPolling() {
        pollJob?.cancel()
        pollJob = null
    }

    fun refreshActive() {
        val hasShared = model.vaults.any { (it.members ?: 1) > 1 && !it.isWithheld }
        if (!hasShared || model.api.token == null) {
            if (activeCalls.isNotEmpty()) activeCalls = emptyList()
            updateRingtone()
            return
        }
        model.scope.launch {
            runCatching { model.api.activeCalls() }.onSuccess { list ->
                activeCalls = list
                updateRingtone()
            }
        }
    }

    private fun updateRingtone() {
        val cur = currentCall
        val mode = when {
            cur != null && cur.state == "ringing" && cur.createdBy == model.accountId && cur.inviteToken.isNullOrBlank() -> "outgoing"
            cur == null && incomingCall != null -> "incoming"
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
            val periodMs = if (mode == "incoming") 2_200L else 3_200L
            val vol = if (mode == "incoming") 55 else 25
            while (isActive) {
                val tg = runCatching { ToneGenerator(AudioManager.STREAM_VOICE_CALL, vol) }.getOrNull()
                if (tg != null) {
                    try {
                        runCatching { tg.startTone(ToneGenerator.TONE_SUP_RINGTONE, 500) }
                        delay(550L)
                    } finally {
                        runCatching { tg.release() }
                    }
                }
                delay(periodMs - 550L)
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
        heartbeatJob?.cancel()
        heartbeatJob = null
        stream?.stop()
        stream = null
        engine?.destroy()
        engine = null
        stopRingtone()
        media = CallMediaSnapshot()
        minimized = false
    }

    fun startCall(vaultId: String, kind: String, invite: Boolean = false, postInviteToChat: Boolean = false) {
        if (busy || currentCall != null || guestCall != null) return
        busy = true
        error = null
        peerId = makePeerId()
        model.scope.launch {
            try {
                val session = model.api.startCall(vaultId, kind, peerId, invite = invite)
                val token = session.inviteToken
                if (!token.isNullOrBlank()) {
                    val url = model.api.callInviteLink(token)
                    copyToClipboard("Call invite link", url)
                    model.say(if (postInviteToChat) "Call link sent & copied" else "Call invite link copied")
                    if (postInviteToChat) postInviteMessage(session, url)
                }
                attachMemberSession(session, wantVideo = kind == "video")
                refreshActive()
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                teardownMedia()
                currentCall = null
                val msg = e.message ?: "Could not start the call."
                error = msg
                model.say(msg)
            } finally {
                busy = false
            }
        }
    }

    fun joinCall(callId: String, withVideo: Boolean) {
        if (busy || currentCall != null || guestCall != null) return
        busy = true
        error = null
        peerId = makePeerId()
        model.scope.launch {
            try {
                val session = model.api.joinCall(callId, peerId, video = withVideo)
                attachMemberSession(session, wantVideo = withVideo)
                refreshActive()
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                teardownMedia()
                currentCall = null
                val msg = e.message ?: "Could not join the call."
                error = msg
                model.say(msg)
                refreshActive()
            } finally {
                busy = false
            }
        }
    }

    fun declineCall(callId: String) {
        declinedIds.add(callId)
        stopRingtone()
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
        teardownMedia()
        currentCall = null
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

    private suspend fun attachMemberSession(session: CallSession, wantVideo: Boolean) {
        teardownMedia()
        val gen = sessionGen
        val myPeer = peerId
        val bearer = model.api.token ?: return
        currentCall = session
        minimized = false
        error = null
        updateRingtone()

        val iceServers = runCatching { model.api.callIceServers() }
            .getOrDefault(listOf(IceServerEntry(j("stun:stun.cloudflare.com:3478"))))
        if (gen != sessionGen) return

        val rtc = WebRtcCallEngine(
            context = context,
            scope = model.scope,
            myPeerId = myPeer,
            iceServers = iceServers,
            sendSignal = { toPeer, kind, payload ->
                model.api.postCallSignal(session.id, myPeer, toPeer, kind, payload)
            },
            onChange = { snap ->
                model.scope.launch(Dispatchers.Main) {
                    if (gen == sessionGen) media = snap
                }
            },
        )
        engine = rtc

        val (actualMuted, actualVideo) = withContext(Dispatchers.Default) { rtc.initMedia(wantVideo) }
        if (gen != sessionGen) {
            rtc.destroy()
            return
        }
        model.scope.launch {
            runCatching { model.api.updateCallMediaState(session.id, myPeer, muted = actualMuted, video = actualVideo, screen = false) }
        }
        rtc.syncParticipants(session.participants.filter { it.state == "joined" }.map { it.peerId }.toSet())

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
                    if (next.state == "ended") {
                        teardownMedia()
                        currentCall = null
                        recordCallCard(next)
                        refreshActive()
                        return@launch
                    }
                    rtc.syncParticipants(next.participants.filter { it.state == "joined" }.map { it.peerId }.toSet())
                }
            },
            onSignal = { sig -> rtc.handleSignal(sig) },
        )
        stream = evStream
        evStream.start()

        heartbeatJob = model.scope.launch {
            while (isActive && gen == sessionGen) {
                delay(12_000L)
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
        guestToken = token
        guestLobby = null
        guestLoading = true
        model.scope.launch {
            try {
                val (session, ice) = model.api.publicCall(token)
                guestIceServers = ice
                guestLobby = session
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                guestToken = null
                model.say(e.message ?: "This call link has expired or ended.")
            } finally {
                guestLoading = false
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

    fun joinGuestCall(displayName: String, withVideo: Boolean) {
        val tok = guestToken ?: return
        val cleanName = displayName.trim().ifEmpty { model.account?.name ?: "Guest" }.take(40)
        if (busy || guestCall != null) return
        busy = true
        peerId = makePeerId()
        model.scope.launch {
            try {
                val session = model.api.joinPublicCall(tok, cleanName, peerId, video = withVideo)
                guestLobby = null
                attachGuestSession(tok, session, wantVideo = withVideo)
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                teardownMedia()
                guestCall = null
                model.say(e.message ?: "Could not join the call.")
            } finally {
                busy = false
            }
        }
    }

    fun leaveGuestCall() {
        val tok = guestToken
        val myPeer = peerId
        teardownMedia()
        guestCall = null
        guestLobby = null
        guestToken = null
        if (tok == null) return
        model.scope.launch {
            runCatching { model.api.leavePublicCall(tok, myPeer) }
        }
    }

    private suspend fun attachGuestSession(token: String, session: PublicCallSession, wantVideo: Boolean) {
        teardownMedia()
        val gen = sessionGen
        val myPeer = peerId
        guestCall = session
        minimized = false

        val iceServers = guestIceServers.ifEmpty { listOf(IceServerEntry(j("stun:stun.cloudflare.com:3478"))) }
        val rtc = WebRtcCallEngine(
            context = context,
            scope = model.scope,
            myPeerId = myPeer,
            iceServers = iceServers,
            sendSignal = { toPeer, kind, payload ->
                model.api.postPublicCallSignal(token, myPeer, toPeer, kind, payload)
            },
            onChange = { snap ->
                model.scope.launch(Dispatchers.Main) {
                    if (gen == sessionGen) media = snap
                }
            },
        )
        engine = rtc

        val (actualMuted, actualVideo) = withContext(Dispatchers.Default) { rtc.initMedia(wantVideo) }
        if (gen != sessionGen) {
            rtc.destroy()
            return
        }
        model.scope.launch {
            runCatching { model.api.updatePublicCallState(token, myPeer, muted = actualMuted, video = actualVideo, screen = false) }
        }
        rtc.syncParticipants(session.participants.filter { it.state == "joined" }.map { it.peerId }.toSet())

        val evStream = CallEventStream.forGuest(
            site = model.api.site,
            inviteToken = token,
            peerId = myPeer,
            scope = model.scope,
            onState = { next ->
                model.scope.launch(Dispatchers.Main) {
                    if (gen != sessionGen) return@launch
                    guestCall = next
                    if (next.state == "ended") {
                        teardownMedia()
                        guestCall = null
                        guestToken = null
                        model.say("The call ended.")
                        return@launch
                    }
                    rtc.syncParticipants(next.participants.filter { it.state == "joined" }.map { it.peerId }.toSet())
                }
            },
            onSignal = { sig -> rtc.handleSignal(sig) },
        )
        stream = evStream
        evStream.start()

        heartbeatJob = model.scope.launch {
            while (isActive && gen == sessionGen) {
                delay(12_000L)
                runCatching { model.api.updatePublicCallState(token, myPeer) }
            }
        }
    }

    // --- Live controls ---

    fun toggleMute() {
        val rtc = engine ?: return
        val next = rtc.setMuted(!rtc.snapshot().muted)
        syncMediaPatch(muted = next)
    }

    fun toggleVideo() {
        val rtc = engine ?: return
        val want = !rtc.snapshot().video
        model.scope.launch {
            val actual = withContext(Dispatchers.Default) { rtc.setVideo(want) }
            syncMediaPatch(video = actual)
        }
    }

    fun toggleSpeaker() {
        engine?.toggleSpeaker()
    }

    fun switchCamera() {
        engine?.switchCamera()
    }

    private fun syncMediaPatch(muted: Boolean? = null, video: Boolean? = null) {
        val myPeer = peerId
        currentCall?.let { call ->
            model.scope.launch { runCatching { model.api.updateCallMediaState(call.id, myPeer, muted = muted, video = video) } }
            return
        }
        val tok = guestToken
        if (guestCall != null && tok != null) {
            model.scope.launch { runCatching { model.api.updatePublicCallState(tok, myPeer, muted = muted, video = video) } }
        }
    }

    private fun postInviteMessage(session: CallSession, url: String) {
        val vault = model.vault(session.vaultId) ?: return
        if (vault.id in model.lockedVaults || vault.role == "viewer" || vault.isWithheld) return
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
        if (!loggedCallIds.add(session.id)) return
        model.scope.launch {
            val isCaller = session.createdBy == model.accountId
            if (!isCaller) {
                delay(1_200L)
                runCatching { model.sync?.sync() }
            }
            val cardId = Calls.callCardId(session.id)
            if (model.repo.isKept(cardId)) return@launch
            val vault = model.vault(session.vaultId) ?: return@launch
            if (vault.id in model.lockedVaults || vault.role == "viewer" || vault.isWithheld) return@launch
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

    fun cleanup() {
        stopPolling()
        teardownMedia()
        currentCall = null
        guestCall = null
        guestLobby = null
        guestToken = null
    }
}
