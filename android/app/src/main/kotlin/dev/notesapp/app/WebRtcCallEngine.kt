package dev.notesapp.app

import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import android.media.AudioManager
import androidx.core.content.ContextCompat
import dev.notesapp.core.CallSignalEvent
import dev.notesapp.core.Calls
import dev.notesapp.core.IceServerEntry
import dev.notesapp.core.j
import dev.notesapp.core.jobj
import dev.notesapp.core.long
import dev.notesapp.core.obj
import dev.notesapp.core.str
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.serialization.json.JsonElement
import org.webrtc.AudioSource
import org.webrtc.AudioTrack
import org.webrtc.Camera2Enumerator
import org.webrtc.CameraVideoCapturer
import org.webrtc.DataChannel
import org.webrtc.DefaultVideoDecoderFactory
import org.webrtc.DefaultVideoEncoderFactory
import org.webrtc.EglBase
import org.webrtc.IceCandidate
import org.webrtc.MediaConstraints
import org.webrtc.MediaStream
import org.webrtc.MediaStreamTrack
import org.webrtc.PeerConnection
import org.webrtc.PeerConnectionFactory
import org.webrtc.RtpReceiver
import org.webrtc.RtpSender
import org.webrtc.RtpTransceiver
import org.webrtc.SdpObserver
import org.webrtc.SessionDescription
import org.webrtc.SurfaceTextureHelper
import org.webrtc.VideoSource
import org.webrtc.VideoTrack
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.coroutines.resume

/** Live immutable snapshot of WebRTC tracks, peer connection states, and E2EE safety emojis for Compose UI. */
data class CallMediaSnapshot(
    val localVideoTrack: VideoTrack? = null,
    val remoteVideoTracks: Map<String, VideoTrack> = emptyMap(),
    val connectionStates: Map<String, String> = emptyMap(),
    val muted: Boolean = false,
    val video: Boolean = false,
    val speakerOn: Boolean = false,
    val frontCamera: Boolean = true,
    val hasMic: Boolean = false,
    val hasCamera: Boolean = false,
    val safetyEmojis: List<String>? = null,
    val eglContext: EglBase.Context? = null,
    val notice: String? = null,
)

/**
 * Native WebRTC P2P mesh engine (`io.getstream:stream-webrtc-android`) implementing MDN Perfect Negotiation
 * (`polite = myPeerId < remotePeerId`), compatible with Web's `src/calls/webrtc.ts` and `/call/:token` guests.
 *
 * Lazily initializes `PeerConnectionFactory` and `EglBase` only when a call is joined so cold start and
 * Robolectric unit tests never load native WebRTC binaries.
 */
class WebRtcCallEngine(
    private val context: Context,
    private val scope: CoroutineScope,
    private val myPeerId: String,
    private val iceServers: List<IceServerEntry>,
    private val sendSignal: suspend (toPeer: String, kind: String, payload: JsonElement) -> Unit,
    private val onChange: (CallMediaSnapshot) -> Unit,
) {
    /** One remote peer's connection and its negotiation state (mutable, so not a data class). */
    private class PeerSlot(
        val peerId: String,
        val pc: PeerConnection,
        val polite: Boolean,
    ) {
        @Volatile var makingOffer: Boolean = false
        @Volatile var ignoreOffer: Boolean = false
        val pendingIce: MutableList<IceCandidate> = mutableListOf()
        var audioSender: RtpSender? = null
        var videoSender: RtpSender? = null
        var videoTransceiver: RtpTransceiver? = null
        @Volatile var remoteVideo: VideoTrack? = null
        @Volatile var connState: String = "new"
    }

    companion object {
        private val webrtcInitialized = AtomicBoolean(false)
        private fun ensureInit(context: Context) {
            if (webrtcInitialized.compareAndSet(false, true)) {
                PeerConnectionFactory.initialize(
                    PeerConnectionFactory.InitializationOptions.builder(context.applicationContext)
                        .setEnableInternalTracer(false)
                        .createInitializationOptions(),
                )
            }
        }
    }

    private val peers = ConcurrentHashMap<String, PeerSlot>()
    private var eglBase: EglBase? = null
    private var factory: PeerConnectionFactory? = null
    private var audioSource: AudioSource? = null
    private var micTrack: AudioTrack? = null
    private var videoSource: VideoSource? = null
    private var cameraCapturer: CameraVideoCapturer? = null
    private var surfaceHelper: SurfaceTextureHelper? = null
    private var cameraTrack: VideoTrack? = null

    private var prevAudioMode: Int = AudioManager.MODE_NORMAL
    private var prevSpeakerOn: Boolean = false
    private var audioConfigured = false

    @Volatile private var muted = false
    @Volatile private var video = false
    @Volatile private var speakerOn = false
    @Volatile private var frontCamera = true
    @Volatile private var safetyEmojis: List<String>? = null
    @Volatile private var safetyKey = ""
    @Volatile private var notice: String? = null
    @Volatile private var destroyed = false

    fun snapshot(): CallMediaSnapshot = CallMediaSnapshot(
        localVideoTrack = if (video) cameraTrack else null,
        remoteVideoTracks = peers.values.mapNotNull { slot -> slot.remoteVideo?.let { slot.peerId to it } }.toMap(),
        connectionStates = peers.values.associate { it.peerId to it.connState },
        muted = muted,
        video = video,
        speakerOn = speakerOn,
        frontCamera = frontCamera,
        hasMic = micTrack != null,
        hasCamera = cameraTrack != null,
        safetyEmojis = safetyEmojis,
        eglContext = eglBase?.eglBaseContext,
        notice = notice,
    )

    private fun emit() {
        if (!destroyed) onChange(snapshot())
    }

    private fun hasPermission(perm: String): Boolean =
        ContextCompat.checkSelfPermission(context, perm) == PackageManager.PERMISSION_GRANTED

    /** Initializes local WebRTC factory, microphone, and optionally camera with graceful fallbacks. */
    fun initMedia(wantVideo: Boolean): Pair<Boolean, Boolean> {
        notice = null
        try {
            ensureInit(context)
            val egl = EglBase.create()
            eglBase = egl
            val enc = DefaultVideoEncoderFactory(egl.eglBaseContext, true, true)
            val dec = DefaultVideoDecoderFactory(egl.eglBaseContext)
            factory = PeerConnectionFactory.builder()
                .setVideoEncoderFactory(enc)
                .setVideoDecoderFactory(dec)
                .createPeerConnectionFactory()
        } catch (_: Throwable) {
            notice = "Call audio/video engine unavailable on this device — receive-only mode."
            muted = true
            video = false
            emit()
            return muted to video
        }

        configureAudio(speaker = wantVideo)
        val f = factory
        if (f != null && hasPermission(Manifest.permission.RECORD_AUDIO)) {
            runCatching {
                audioSource = f.createAudioSource(MediaConstraints())
                micTrack = f.createAudioTrack("notes-audio-$myPeerId", audioSource).apply { setEnabled(true) }
            }
        }
        if (micTrack == null) {
            notice = "Microphone unavailable — listening in receive-only mode."
        }
        muted = micTrack == null

        if (wantVideo) {
            if (!startCamera()) {
                notice = if (micTrack != null) "Camera unavailable — joined with audio only."
                else "Microphone and camera unavailable — listening in receive-only mode."
            }
        }
        emit()
        return muted to video
    }

    private fun configureAudio(speaker: Boolean) {
        val am = context.getSystemService(Context.AUDIO_SERVICE) as? AudioManager ?: return
        runCatching {
            if (!audioConfigured) {
                prevAudioMode = am.mode
                @Suppress("DEPRECATION")
                prevSpeakerOn = am.isSpeakerphoneOn
                audioConfigured = true
            }
            am.mode = AudioManager.MODE_IN_COMMUNICATION
            @Suppress("DEPRECATION")
            am.isSpeakerphoneOn = speaker
            speakerOn = speaker
        }
    }

    private fun startCamera(): Boolean {
        val f = factory ?: return false
        val egl = eglBase ?: return false
        if (!hasPermission(Manifest.permission.CAMERA)) return false
        return runCatching {
            val enumerator = Camera2Enumerator(context)
            val names = enumerator.deviceNames
            val chosen = names.firstOrNull { enumerator.isFrontFacing(it) }
                ?: names.firstOrNull { enumerator.isBackFacing(it) }
                ?: return false
            frontCamera = enumerator.isFrontFacing(chosen)
            val capturer = enumerator.createCapturer(chosen, null) ?: return false
            val src = f.createVideoSource(capturer.isScreencast)
            val helper = SurfaceTextureHelper.create("NotesCallCap", egl.eglBaseContext)
            capturer.initialize(helper, context.applicationContext, src.capturerObserver)
            capturer.startCapture(1280, 720, 30)
            val track = f.createVideoTrack("notes-video-$myPeerId", src).apply { setEnabled(true) }
            cameraCapturer = capturer
            surfaceHelper = helper
            videoSource = src
            cameraTrack = track
            video = true
            true
        }.getOrDefault(false)
    }

    /** Synchronizes active peer connections with the server's joined participants list. */
    fun syncParticipants(joinedPeerIds: Set<String>) {
        if (destroyed) return
        val remotes = joinedPeerIds - myPeerId
        for (remoteId in remotes) {
            if (!peers.containsKey(remoteId)) createPeer(remoteId)
        }
        for (existing in peers.keys.toList()) {
            if (existing !in remotes) removePeer(existing)
        }
        updateSafetyEmojis()
        emit()
    }

    private fun rtcIceServers(): List<PeerConnection.IceServer> {
        val out = mutableListOf<PeerConnection.IceServer>()
        for (entry in iceServers) {
            val urls = entry.urlList
            if (urls.isEmpty()) continue
            val b = PeerConnection.IceServer.builder(urls)
            val user = entry.username
            if (!user.isNullOrBlank()) b.setUsername(user)
            val cred = entry.credential
            if (!cred.isNullOrBlank()) b.setPassword(cred)
            out.add(b.createIceServer())
        }
        if (out.isEmpty()) {
            out.add(PeerConnection.IceServer.builder(Calls.DEFAULT_STUN_URL).createIceServer())
        }
        return out
    }

    private fun createPeer(remotePeerId: String): PeerSlot? {
        val f = factory ?: return null
        val config = PeerConnection.RTCConfiguration(rtcIceServers()).apply {
            sdpSemantics = PeerConnection.SdpSemantics.UNIFIED_PLAN
            continualGatheringPolicy = PeerConnection.ContinualGatheringPolicy.GATHER_CONTINUALLY
        }
        lateinit var slot: PeerSlot
        val observer = object : PeerConnection.Observer {
            override fun onSignalingChange(state: PeerConnection.SignalingState?) {
                if (!destroyed) updateSafetyEmojis()
            }

            override fun onIceConnectionChange(state: PeerConnection.IceConnectionState?) {
                if (destroyed) return
                slot.connState = when (state) {
                    PeerConnection.IceConnectionState.CONNECTED,
                    PeerConnection.IceConnectionState.COMPLETED,
                    -> "connected"
                    PeerConnection.IceConnectionState.CHECKING -> "connecting"
                    PeerConnection.IceConnectionState.FAILED -> "failed"
                    PeerConnection.IceConnectionState.DISCONNECTED -> "disconnected"
                    PeerConnection.IceConnectionState.CLOSED -> "closed"
                    else -> "new"
                }
                if (state == PeerConnection.IceConnectionState.FAILED && !slot.polite) {
                    runCatching { slot.pc.restartIce() }
                }
                updateSafetyEmojis()
                emit()
            }

            override fun onConnectionChange(newState: PeerConnection.PeerConnectionState?) {
                if (destroyed || newState == null) return
                slot.connState = newState.name.lowercase()
                updateSafetyEmojis()
                emit()
            }

            override fun onIceConnectionReceivingChange(receiving: Boolean) {}
            override fun onIceGatheringChange(state: PeerConnection.IceGatheringState?) {}

            override fun onIceCandidate(candidate: IceCandidate?) {
                if (destroyed || candidate == null) return
                val payload = jobj(
                    "candidate" to j(candidate.sdp),
                    "sdpMid" to j(candidate.sdpMid),
                    "sdpMLineIndex" to j(candidate.sdpMLineIndex),
                )
                scope.launch(Dispatchers.IO) {
                    runCatching { sendSignal(remotePeerId, "ice", payload) }
                }
            }

            override fun onIceCandidatesRemoved(candidates: Array<out IceCandidate>?) {}
            override fun onAddStream(stream: MediaStream?) {
                if (destroyed || stream == null) return
                stream.videoTracks?.firstOrNull()?.let { vt ->
                    slot.remoteVideo = vt
                    emit()
                }
            }
            override fun onRemoveStream(stream: MediaStream?) {
                if (destroyed) return
                slot.remoteVideo = null
                emit()
            }
            override fun onDataChannel(dc: DataChannel?) {}

            override fun onTrack(transceiver: RtpTransceiver?) {
                if (destroyed) return
                val track = transceiver?.receiver?.track()
                if (track is VideoTrack) {
                    slot.remoteVideo = track
                    emit()
                }
            }

            override fun onAddTrack(receiver: RtpReceiver?, mediaStreams: Array<out MediaStream>?) {
                if (destroyed) return
                val track = receiver?.track()
                if (track is VideoTrack) {
                    slot.remoteVideo = track
                    emit()
                }
            }

            override fun onRenegotiationNeeded() {
                if (destroyed) return
                // Only the impolite peer initiates the very first offer so startup doesn't collide.
                if (slot.polite && slot.pc.localDescription == null && slot.pc.remoteDescription == null) return
                scope.launch(Dispatchers.Default) { negotiateOffer(slot) }
            }
        }

        val pc = f.createPeerConnection(config, observer) ?: return null
        slot = PeerSlot(
            peerId = remotePeerId,
            pc = pc,
            polite = myPeerId < remotePeerId,
        )
        val audio = micTrack
        if (audio != null) {
            slot.audioSender = pc.addTrack(audio, listOf("notes-local"))
        } else {
            pc.addTransceiver(
                MediaStreamTrack.MediaType.MEDIA_TYPE_AUDIO,
                RtpTransceiver.RtpTransceiverInit(RtpTransceiver.RtpTransceiverDirection.RECV_ONLY),
            )
        }
        val cam = cameraTrack
        if (cam != null) {
            slot.videoSender = pc.addTrack(cam, listOf("notes-local"))
        } else {
            slot.videoTransceiver = pc.addTransceiver(
                MediaStreamTrack.MediaType.MEDIA_TYPE_VIDEO,
                RtpTransceiver.RtpTransceiverInit(RtpTransceiver.RtpTransceiverDirection.RECV_ONLY),
            )
        }
        peers[remotePeerId] = slot
        return slot
    }

    private suspend fun negotiateOffer(slot: PeerSlot) {
        if (destroyed) return
        slot.makingOffer = true
        try {
            val offer = createSdp(slot.pc, isOffer = true) ?: return
            if (!setLocalSdp(slot.pc, offer)) return
            val payload = jobj("type" to j(offer.type.canonicalForm()), "sdp" to j(offer.description))
            runCatching { sendSignal(slot.peerId, "offer", payload) }
        } finally {
            slot.makingOffer = false
        }
    }

    fun handleSignal(sig: CallSignalEvent) {
        if (destroyed || sig.fromPeer == myPeerId) return
        scope.launch(Dispatchers.Default) {
            if (sig.kind == "bye") {
                removePeer(sig.fromPeer)
                updateSafetyEmojis()
                emit()
                return@launch
            }
            val slot = peers[sig.fromPeer] ?: createPeer(sig.fromPeer) ?: return@launch
            val pc = slot.pc
            when (sig.kind) {
                "offer", "answer" -> {
                    val obj = sig.payload.obj ?: return@launch
                    val typeStr = obj["type"].str ?: sig.kind
                    val sdpStr = obj["sdp"].str ?: return@launch
                    val sdpType = runCatching { SessionDescription.Type.fromCanonicalForm(typeStr) }.getOrNull() ?: return@launch
                    val readyForOffer = !slot.makingOffer &&
                        (pc.signalingState() == PeerConnection.SignalingState.STABLE || slot.ignoreOffer)
                    val offerCollision = sdpType == SessionDescription.Type.OFFER && !readyForOffer
                    slot.ignoreOffer = !slot.polite && offerCollision
                    if (slot.ignoreOffer) return@launch

                    val desc = SessionDescription(sdpType, sdpStr)
                    if (!setRemoteSdp(pc, desc)) return@launch
                    if (sdpType == SessionDescription.Type.OFFER) {
                        val answer = createSdp(pc, isOffer = false)
                        if (answer != null && setLocalSdp(pc, answer)) {
                            val payload = jobj("type" to j(answer.type.canonicalForm()), "sdp" to j(answer.description))
                            runCatching { sendSignal(slot.peerId, "answer", payload) }
                        }
                    }
                    val queued = synchronized(slot.pendingIce) {
                        val copy = slot.pendingIce.toList()
                        slot.pendingIce.clear()
                        copy
                    }
                    for (c in queued) runCatching { pc.addIceCandidate(c) }
                    updateSafetyEmojis()
                    emit()
                }
                "ice" -> {
                    val obj = sig.payload.obj ?: return@launch
                    val cand = obj["candidate"].str ?: return@launch
                    val mid = obj["sdpMid"].str.orEmpty()
                    val mLine = obj["sdpMLineIndex"].long?.toInt() ?: 0
                    val ice = IceCandidate(mid, mLine, cand)
                    if (pc.remoteDescription == null) {
                        synchronized(slot.pendingIce) { slot.pendingIce.add(ice) }
                    } else {
                        runCatching { pc.addIceCandidate(ice) }
                    }
                }
            }
        }
    }

    private suspend fun createSdp(pc: PeerConnection, isOffer: Boolean): SessionDescription? =
        suspendCancellableCoroutine { cont ->
            val obs = object : SdpObserver {
                override fun onCreateSuccess(sdp: SessionDescription?) { if (cont.isActive) cont.resume(sdp) }
                override fun onSetSuccess() {}
                override fun onCreateFailure(err: String?) { if (cont.isActive) cont.resume(null) }
                override fun onSetFailure(err: String?) {}
            }
            if (isOffer) pc.createOffer(obs, MediaConstraints()) else pc.createAnswer(obs, MediaConstraints())
        }

    private suspend fun setLocalSdp(pc: PeerConnection, sdp: SessionDescription): Boolean =
        suspendCancellableCoroutine { cont ->
            pc.setLocalDescription(object : SdpObserver {
                override fun onCreateSuccess(s: SessionDescription?) {}
                override fun onSetSuccess() { if (cont.isActive) cont.resume(true) }
                override fun onCreateFailure(err: String?) {}
                override fun onSetFailure(err: String?) { if (cont.isActive) cont.resume(false) }
            }, sdp)
        }

    private suspend fun setRemoteSdp(pc: PeerConnection, sdp: SessionDescription): Boolean =
        suspendCancellableCoroutine { cont ->
            pc.setRemoteDescription(object : SdpObserver {
                override fun onCreateSuccess(s: SessionDescription?) {}
                override fun onSetSuccess() { if (cont.isActive) cont.resume(true) }
                override fun onCreateFailure(err: String?) {}
                override fun onSetFailure(err: String?) { if (cont.isActive) cont.resume(false) }
            }, sdp)
        }

    private fun updateSafetyEmojis() {
        if (peers.size != 1) {
            if (safetyEmojis != null) {
                safetyEmojis = null
                safetyKey = ""
                emit()
            }
            return
        }
        val slot = peers.values.firstOrNull() ?: return
        val localFp = Calls.extractSdpFingerprint(slot.pc.localDescription?.description)
        val remoteFp = Calls.extractSdpFingerprint(slot.pc.remoteDescription?.description)
        if (localFp == null || remoteFp == null) return
        val key = "$localFp|$remoteFp"
        if (key == safetyKey) return
        safetyKey = key
        safetyEmojis = Calls.deriveCallSafetyEmojis(localFp, remoteFp)
        emit()
    }

    fun setMuted(next: Boolean): Boolean {
        val mic = micTrack
        if (mic != null) {
            mic.setEnabled(!next)
            muted = next
        } else {
            muted = true
        }
        emit()
        return muted
    }

    fun setVideo(next: Boolean): Boolean {
        if (next) {
            if (cameraTrack == null) {
                if (!startCamera()) {
                    notice = "Camera permission or hardware unavailable."
                    emit()
                    return false
                }
            }
            val cam = cameraTrack
            if (cam != null) {
                cam.setEnabled(true)
                video = true
                for (slot in peers.values) {
                    val sender = slot.videoSender
                    val transceiver = slot.videoTransceiver
                    when {
                        sender != null -> runCatching { sender.setTrack(cam, false) }
                        transceiver != null -> runCatching {
                            transceiver.direction = RtpTransceiver.RtpTransceiverDirection.SEND_RECV
                            transceiver.sender.setTrack(cam, false)
                            slot.videoSender = transceiver.sender
                        }
                        else -> slot.videoSender = runCatching { slot.pc.addTrack(cam, listOf("notes-local")) }.getOrNull()
                    }
                }
            }
        } else {
            cameraTrack?.setEnabled(false)
            video = false
        }
        emit()
        return video
    }

    fun toggleSpeaker(): Boolean {
        val next = !speakerOn
        configureAudio(speaker = next)
        emit()
        return speakerOn
    }

    fun switchCamera() {
        val cap = cameraCapturer ?: return
        runCatching {
            cap.switchCamera(object : CameraVideoCapturer.CameraSwitchHandler {
                override fun onCameraSwitchDone(isFront: Boolean) {
                    frontCamera = isFront
                    emit()
                }
                override fun onCameraSwitchError(error: String?) {}
            })
        }
    }

    private fun removePeer(remotePeerId: String) {
        val slot = peers.remove(remotePeerId) ?: return
        runCatching { slot.pc.close() }
        runCatching { slot.pc.dispose() }
    }

    fun destroy() {
        if (destroyed) return
        destroyed = true
        for (id in peers.keys.toList()) removePeer(id)
        runCatching { cameraCapturer?.stopCapture() }
        runCatching { cameraCapturer?.dispose() }
        cameraCapturer = null
        runCatching { cameraTrack?.dispose() }
        cameraTrack = null
        runCatching { videoSource?.dispose() }
        videoSource = null
        runCatching { surfaceHelper?.dispose() }
        surfaceHelper = null
        runCatching { micTrack?.dispose() }
        micTrack = null
        runCatching { audioSource?.dispose() }
        audioSource = null
        runCatching { factory?.dispose() }
        factory = null
        runCatching { eglBase?.release() }
        eglBase = null
        if (audioConfigured) {
            val am = context.getSystemService(Context.AUDIO_SERVICE) as? AudioManager
            runCatching {
                if (am != null) {
                    am.mode = prevAudioMode
                    @Suppress("DEPRECATION")
                    am.isSpeakerphoneOn = prevSpeakerOn
                }
            }
            audioConfigured = false
        }
    }
}
