package dev.notesapp.app

import android.Manifest
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.media.AudioAttributes
import android.media.AudioDeviceCallback
import android.media.AudioDeviceInfo
import android.media.AudioFocusRequest
import android.media.AudioFormat
import android.media.AudioManager
import android.media.AudioRecord
import android.media.MediaRecorder
import android.media.projection.MediaProjection
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import android.util.Log
import androidx.core.content.ContextCompat
import dev.notesapp.core.CallSignalEvent
import dev.notesapp.core.Calls
import dev.notesapp.core.IceServerEntry
import dev.notesapp.core.Voice
import dev.notesapp.core.j
import dev.notesapp.core.jobj
import dev.notesapp.core.long
import dev.notesapp.core.obj
import dev.notesapp.core.str
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.asCoroutineDispatcher
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import java.util.concurrent.Executors
import kotlinx.serialization.json.JsonElement
import org.webrtc.AudioSource
import org.webrtc.AudioTrack
import org.webrtc.Camera1Enumerator
import org.webrtc.Camera2Enumerator
import org.webrtc.CameraEnumerator
import org.webrtc.CameraVideoCapturer
import org.webrtc.CapturerObserver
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
import org.webrtc.RTCStatsReport
import org.webrtc.RtpReceiver
import org.webrtc.RtpSender
import org.webrtc.RtpTransceiver
import org.webrtc.ScreenCapturerAndroid
import org.webrtc.SdpObserver
import org.webrtc.SessionDescription
import org.webrtc.SurfaceTextureHelper
import org.webrtc.VideoFrame
import org.webrtc.VideoSource
import org.webrtc.VideoTrack
import org.webrtc.audio.AudioDeviceModule
import org.webrtc.audio.JavaAudioDeviceModule
import java.io.ByteArrayOutputStream
import java.nio.ByteBuffer
import java.nio.charset.StandardCharsets
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong
import kotlin.coroutines.resume
import kotlin.math.abs
import kotlin.math.min
import kotlin.math.sqrt

/** An output route available during a call (Earpiece, Speaker, Bluetooth, or Wired headset). */
data class CallAudioRoute(
    val id: String,
    val label: String,
    /** One of: `"earpiece"`, `"speaker"`, `"bluetooth"`, `"wired"`. */
    val kind: String,
)

/** Live immutable snapshot of WebRTC tracks, peer connection states, audio routes, and E2EE safety emojis for Compose UI. */
data class CallMediaSnapshot(
    val localVideoTrack: VideoTrack? = null,
    val remoteVideoTracks: Map<String, VideoTrack> = emptyMap(),
    val connectionStates: Map<String, String> = emptyMap(),
    val speakingPeers: Set<String> = emptySet(),
    /** Live normalized local microphone level in `0f..1f` for real-time speaking animations. */
    val localAudioLevel: Float = 0f,
    /** One of `"good"`, `"fair"`, `"poor"`, or null while connecting. */
    val quality: String? = null,
    val rttMs: Int? = null,
    val muted: Boolean = false,
    val deafened: Boolean = false,
    val video: Boolean = false,
    val screen: Boolean = false,
    val speakerOn: Boolean = false,
    val audioRoutes: List<CallAudioRoute> = emptyList(),
    val selectedAudioRoute: CallAudioRoute? = null,
    val frontCamera: Boolean = true,
    val hasMic: Boolean = false,
    val hasCamera: Boolean = false,
    val safetyEmojis: List<String>? = null,
    val eglContext: EglBase.Context? = null,
    val reconnecting: Boolean = false,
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
    parentScope: CoroutineScope,
    private val myPeerId: String,
    private val iceServers: List<IceServerEntry>,
    private val sendSignal: suspend (toPeer: String, kind: String, payload: JsonElement) -> Unit,
    private val onChange: (CallMediaSnapshot) -> Unit,
    private val onNetworkHandoff: (() -> Unit)? = null,
) {
    private val engineJob = kotlinx.coroutines.SupervisorJob(parentScope.coroutineContext[Job])
    private val scope = CoroutineScope(parentScope.coroutineContext + engineJob)
    private val lifecycleLock = Any()
    private var activeNativeOps = 0
    private var nativeDisposePending = false
    private var nativeDisposed = false

    private fun enterNativeOp(): Boolean = synchronized(lifecycleLock) {
        if (destroyed || nativeDisposed) return false
        activeNativeOps++
        true
    }

    private fun exitNativeOp() {
        val shouldDisposeNow = synchronized(lifecycleLock) {
            activeNativeOps = (activeNativeOps - 1).coerceAtLeast(0)
            activeNativeOps == 0 && (destroyed || nativeDisposePending) && !nativeDisposed
        }
        if (shouldDisposeNow) {
            teardownResources(closeExecutor = true)
        }
    }
    /** One remote peer's connection and its negotiation state (mutable, so not a data class). */
    private class PeerSlot(
        val peerId: String,
        val pc: PeerConnection,
        val polite: Boolean,
    ) {
        @Volatile var makingOffer: Boolean = false
        @Volatile var ignoreOffer: Boolean = false
        @Volatile var isSettingRemoteAnswerPending: Boolean = false
        @Volatile var disposed: Boolean = false
        val pendingIce: MutableList<IceCandidate> = mutableListOf()
        var audioSender: RtpSender? = null
        var videoSender: RtpSender? = null
        var videoTransceiver: RtpTransceiver? = null
        @Volatile var remoteVideo: VideoTrack? = null
        @Volatile var remoteAudio: AudioTrack? = null
        @Volatile var captionChannel: DataChannel? = null
        @Volatile var connState: String = "new"
        var disconnectJob: Job? = null
        var prevLost: Long = 0L
        var prevRecv: Long = 0L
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

    private val rtcExecutor = Executors.newSingleThreadExecutor { r ->
        Thread(r, "notes-webrtc").apply { isDaemon = true }
    }
    private val rtcDispatcher = rtcExecutor.asCoroutineDispatcher()
    private val peers = ConcurrentHashMap<String, PeerSlot>()
    private val peerVolumes = ConcurrentHashMap<String, Double>()
    @Volatile private var deafened = false
    private var eglBase: EglBase? = null
    private var eglContext: EglBase.Context? = null
    private var audioDeviceModule: AudioDeviceModule? = null
    private var factory: PeerConnectionFactory? = null
    private var audioSource: AudioSource? = null
    private var micTrack: AudioTrack? = null
    private var videoSource: VideoSource? = null
    private var cameraCapturer: CameraVideoCapturer? = null
    private var surfaceHelper: SurfaceTextureHelper? = null
    private var cameraTrack: VideoTrack? = null
    private var screenCapturer: ScreenCapturerAndroid? = null
    private var screenSurfaceHelper: SurfaceTextureHelper? = null
    private var screenSource: VideoSource? = null
    private var screenTrack: VideoTrack? = null

    private var prevAudioMode: Int = AudioManager.MODE_NORMAL
    private var prevSpeakerOn: Boolean = false
    private var audioConfigured = false
    private var audioFocusRequest: AudioFocusRequest? = null
    private var commDeviceListener: Any? = null
    private var audioDeviceCallback: AudioDeviceCallback? = null
    private var btScoStarted = false
    private var proximityLock: PowerManager.WakeLock? = null
    @Volatile private var audioInterrupted = false
    @Volatile private var audioDucked = false
    @Volatile private var desiredRouteKind: String? = null
    @Volatile private var desiredRouteId: String? = null
    @Volatile private var prevExternalRouteIds: Set<String> = emptySet()
    @Volatile private var lastRouteReassertMs: Long = 0L
    private val cameraLock = Any()
    @Volatile private var cameraGen: Int = 0
    @Volatile private var cameraCapturing: Boolean = false
    @Volatile private var usingCamera1: Boolean = false
    private var captureWidth: Int = 640
    private var captureHeight: Int = 480
    private var captureFps: Int = 24
    @Volatile private var cameraRecoveries: Int = 0
    @Volatile private var lastCameraRecoveryMs: Long = 0L
    @Volatile private var cameraStartedAtMs: Long = 0L
    @Volatile private var lastCameraFrameMs: Long = 0L
    private val cameraFrameCount = AtomicLong(0L)
    @Volatile private var lastCameraReason: String = ""
    @Volatile private var cameraRecoveryNoticeActive: Boolean = false

    @Volatile private var muted = false
    @Volatile private var video = false
    @Volatile private var screen = false
    @Volatile private var speakerOn = false
    @Volatile private var audioRoutes: List<CallAudioRoute> = emptyList()
    @Volatile private var selectedAudioRoute: CallAudioRoute? = null
    @Volatile private var speakingPeers: Set<String> = emptySet()
    @Volatile private var localAudioLevel: Float = 0f
    @Volatile private var rawMicRms: Float = 0f
    @Volatile private var lastWebRtcMicSampleAtMs: Long = 0L
    @Volatile private var localSpeakUntilMs: Long = 0L
    private val peerSpeakUntilMs = ConcurrentHashMap<String, Long>()
    private val soloMicLock = Any()
    private var soloRecorder: AudioRecord? = null
    private var soloMicJob: Job? = null
    private var audioMeterJob: Job? = null

    // Live-caption streaming PCM + VAD batch chunker fed directly by WebRTC mic PCM frames (zero extra AudioRecord conflict).
    private val captionBufLock = Any()
    @Volatile private var captionChunkListener: (suspend (ByteArray) -> Unit)? = null
    @Volatile private var captionPcmListener: ((ByteArray) -> Unit)? = null
    @Volatile private var captionReceiveListener: ((String, String) -> Unit)? = null
    @Volatile private var dataChannelOpenListener: ((String) -> Unit)? = null
    private val captionPcmBuf = ByteArrayOutputStream(3200)
    private val captionSamples = ArrayList<Float>(Voice.RATE * 5)
    private var captionHasSpeech = false
    private var captionFirstSpeechMs = 0L
    private var captionLastSpeechMs = 0L
    @Volatile private var captionUploadInFlight = false
    private var pendingCaptionWav: FloatArray? = null
    @Volatile private var quality: String? = null
    @Volatile private var rttMs: Int? = null
    @Volatile private var frontCamera = true
    @Volatile private var safetyEmojis: List<String>? = null
    @Volatile private var safetyKey = ""
    @Volatile private var notice: String? = null
    @Volatile private var handoffActive: Boolean = false
    @Volatile private var lastIceRestartMs: Long = 0L
    @Volatile private var lastNetworkSig: String? = null
    private var networkCallback: ConnectivityManager.NetworkCallback? = null
    private var networkHandoffJob: Job? = null
    @Volatile private var destroyed = false
    private var statsJob: Job? = null

    fun snapshot(): CallMediaSnapshot = CallMediaSnapshot(
        localVideoTrack = if (screen) screenTrack else if (video) cameraTrack else null,
        remoteVideoTracks = peers.values.mapNotNull { slot -> slot.remoteVideo?.let { slot.peerId to it } }.toMap(),
        connectionStates = peers.values.associate { it.peerId to it.connState },
        speakingPeers = speakingPeers,
        localAudioLevel = localAudioLevel,
        quality = quality,
        rttMs = rttMs,
        muted = muted,
        deafened = deafened,
        video = video,
        screen = screen,
        speakerOn = speakerOn,
        audioRoutes = audioRoutes,
        selectedAudioRoute = selectedAudioRoute,
        frontCamera = frontCamera,
        hasMic = micTrack != null,
        hasCamera = cameraTrack != null,
        safetyEmojis = safetyEmojis,
        eglContext = eglContext,
        reconnecting = handoffActive || peers.values.any { it.connState == "disconnected" || it.connState == "failed" },
        notice = notice,
    )

    private fun emit() {
        if (!destroyed) onChange(snapshot())
    }

    private fun hasPermission(perm: String): Boolean =
        ContextCompat.checkSelfPermission(context, perm) == PackageManager.PERMISSION_GRANTED

    /** Initializes local WebRTC factory, microphone, and optionally camera with graceful fallbacks. */
    fun initMedia(wantVideo: Boolean, startMuted: Boolean = false, preferSpeaker: Boolean? = null): Pair<Boolean, Boolean> {
        if (!enterNativeOp()) return true to false
        try {
            notice = null
            try {
                ensureInit(context)
                val egl = EglBase.create()
                eglBase = egl
                eglContext = egl.eglBaseContext
                if (destroyed) return true to false
                // Pass null shared EGL context and disable H.264 High Profile so MediaCodec encodes from I420
                // buffers instead of holding SurfaceTextureHelper's single OES texture (prevents 3-5s camera stalls).
                val enc = DefaultVideoEncoderFactory(null, true, false)
                val dec = DefaultVideoDecoderFactory(egl.eglBaseContext)
                val adm = JavaAudioDeviceModule.builder(context.applicationContext)
                    .setUseHardwareAcousticEchoCanceler(JavaAudioDeviceModule.isBuiltInAcousticEchoCancelerSupported())
                    .setUseHardwareNoiseSuppressor(JavaAudioDeviceModule.isBuiltInNoiseSuppressorSupported())
                    .setSamplesReadyCallback { samples -> onWebRtcMicSamples(samples) }
                    .createAudioDeviceModule()
                audioDeviceModule = adm
                factory = PeerConnectionFactory.builder()
                    .setAudioDeviceModule(adm)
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
            if (destroyed) return true to false

            configureAudio(speaker = preferSpeaker ?: wantVideo, preferHeadset = preferSpeaker == null)
            if (destroyed) return true to false
            val f = factory
            if (f != null && hasPermission(Manifest.permission.RECORD_AUDIO)) {
                runCatching {
                    audioSource = f.createAudioSource(MediaConstraints())
                    micTrack = f.createAudioTrack("notes-audio-$myPeerId", audioSource).apply { setEnabled(!startMuted) }
                }
            }
            if (micTrack == null) {
                notice = "Microphone unavailable — listening in receive-only mode."
            }
            muted = micTrack == null || startMuted

            if (destroyed) return true to false
            if (wantVideo) {
                if (!startCamera()) {
                    notice = if (micTrack != null) "Camera unavailable — joined with audio only."
                    else "Microphone and camera unavailable — listening in receive-only mode."
                }
            }
            if (destroyed) return true to false
            startAudioMeter()
            startStatsMonitor()
            startNetworkMonitor()
            if (micTrack != null && peers.isEmpty()) startSoloMicMonitor()
            if (destroyed) return true to false
            emit()
            return muted to video
        } finally {
            exitNativeOp()
        }
    }

    private fun networkSignature(network: Network, caps: NetworkCapabilities?): String {
        val transports = buildList {
            if (caps?.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) == true) add("wifi")
            if (caps?.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) == true) add("cell")
            if (caps?.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET) == true) add("eth")
            if (caps?.hasTransport(NetworkCapabilities.TRANSPORT_VPN) == true) add("vpn")
        }.joinToString("+")
        return "${network.networkHandle}:$transports"
    }

    private fun startNetworkMonitor() {
        val cm = context.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager ?: return
        runCatching {
            cm.activeNetwork?.let { active ->
                lastNetworkSig = networkSignature(active, cm.getNetworkCapabilities(active))
            }
            val cb = object : ConnectivityManager.NetworkCallback() {
                override fun onAvailable(network: Network) {
                    if (destroyed) return
                    val caps = cm.getNetworkCapabilities(network) ?: return
                    val sig = networkSignature(network, caps)
                    handleNetworkChange(sig)
                }

                override fun onCapabilitiesChanged(network: Network, networkCapabilities: NetworkCapabilities) {
                    if (destroyed) return
                    val sig = networkSignature(network, networkCapabilities)
                    handleNetworkChange(sig)
                }
            }
            cm.registerDefaultNetworkCallback(cb)
            networkCallback = cb
        }
    }

    private fun handleNetworkChange(sig: String) {
        val prev = lastNetworkSig
        lastNetworkSig = sig
        if (prev == null || prev == sig || peers.isEmpty()) return
        networkHandoffJob?.cancel()
        networkHandoffJob = scope.launch(Dispatchers.Default) {
            delay(750L)
            if (!destroyed) restartAllIce(reason = "Network switched — reconnecting…")
        }
    }

    /** Triggers bidirectional ICE restart across all peers (polite & impolite) after a Wi-Fi ↔ 5G handoff. */
    fun restartAllIce(reason: String = "Reconnecting…", force: Boolean = false) {
        if (destroyed) return
        val now = System.currentTimeMillis()
        if (!force && now - lastIceRestartMs < 1_500L) return
        lastIceRestartMs = now
        if (peers.isNotEmpty()) {
            handoffActive = true
            notice = reason
            emit()
        }
        onNetworkHandoff?.invoke()
        scope.launch(rtcDispatcher) {
            if (destroyed) return@launch
            for (slot in peers.values.toList()) {
                restartPeerIce(slot)
            }
            if (!destroyed && peers.values.none { it.connState != "connected" }) {
                handoffActive = false
                if (notice == reason) notice = null
                emit()
            }
        }
    }

    private suspend fun restartPeerIce(slot: PeerSlot) {
        if (destroyed || slot.disposed || peers[slot.peerId] !== slot) return
        if (slot.pc.signalingState() == PeerConnection.SignalingState.STABLE) {
            negotiateOffer(slot, iceRestart = true)
        } else {
            runCatching { slot.pc.restartIce() }
        }
    }

    fun setCaptionChunkListener(listener: (suspend (ByteArray) -> Unit)?) {
        captionChunkListener = listener
        if (listener == null) {
            synchronized(captionBufLock) {
                captionSamples.clear()
                pendingCaptionWav = null
                captionHasSpeech = false
                captionFirstSpeechMs = 0L
                captionLastSpeechMs = 0L
            }
        }
    }

    /** Registers a continuous 16 kHz Int16 LE PCM listener (~100 ms frames) for real-time streaming STT. */
    fun setCaptionPcmListener(listener: ((ByteArray) -> Unit)?) {
        captionPcmListener = listener
        synchronized(captionBufLock) {
            captionPcmBuf.reset()
        }
    }

    /** Registers a callback invoked when a remote peer sends a JSON payload (`caption`, `reaction`, or `hand`) over the `"captions"` DataChannel. */
    fun setCaptionReceiveListener(listener: ((peerId: String, payloadJson: String) -> Unit)?) {
        captionReceiveListener = listener
    }

    /** Registers a callback invoked when a peer's `"captions"` DataChannel transitions to OPEN (for late-joiner state sync). */
    fun setDataChannelOpenListener(listener: ((peerId: String) -> Unit)?) {
        dataChannelOpenListener = listener
    }

    /** Sends a JSON payload directly to a single peer over its open `"captions"` DataChannel. */
    fun sendCaptionToPeer(peerId: String, payloadJson: String): Boolean {
        if (destroyed) return false
        val slot = peers[peerId] ?: return false
        val bytes = payloadJson.toByteArray(StandardCharsets.UTF_8)
        return synchronized(slot) {
            if (destroyed || slot.disposed) return@synchronized false
            val dc = slot.captionChannel ?: return@synchronized false
            runCatching {
                if (dc.state() != DataChannel.State.OPEN || dc.bufferedAmount() >= 262_144L) false
                else dc.send(DataChannel.Buffer(ByteBuffer.wrap(bytes), false))
            }.getOrDefault(false)
        }
    }

    /**
     * Broadcasts a caption JSON payload over the DTLS-encrypted `"captions"` WebRTC DataChannel to every connected peer.
     * Returns `true` when delivered to all active peers (or in a solo call with no remote peers yet), `false` if any
     * peer lacks an open channel so the caller can fall back to the signaling server for finalized lines.
     */
    fun broadcastCaption(payloadJson: String): Boolean {
        if (destroyed) return false
        val activePeers = peers.values.toList()
        if (activePeers.isEmpty()) return true
        val bytes = payloadJson.toByteArray(StandardCharsets.UTF_8)
        var allDelivered = true
        for (slot in activePeers) {
            val ok = synchronized(slot) {
                if (destroyed || slot.disposed) return@synchronized false
                val dc = slot.captionChannel ?: return@synchronized false
                runCatching {
                    if (dc.state() == DataChannel.State.OPEN && dc.bufferedAmount() < 262_144L) {
                        dc.send(DataChannel.Buffer(ByteBuffer.wrap(bytes), false))
                    } else {
                        false
                    }
                }.getOrDefault(false)
            }
            if (!ok) allDelivered = false
        }
        return allDelivered
    }

    private fun attachCaptionChannel(slot: PeerSlot, dc: DataChannel) {
        if (slot.captionChannel === dc) return
        slot.captionChannel?.let { prev ->
            runCatching { prev.unregisterObserver() }
            runCatching { prev.close() }
        }
        slot.captionChannel = dc
        dc.registerObserver(object : DataChannel.Observer {
            override fun onBufferedAmountChange(previousAmount: Long) {}
            override fun onStateChange() {
                if (!destroyed && dc.state() == DataChannel.State.OPEN) {
                    dataChannelOpenListener?.invoke(slot.peerId)
                }
            }
            override fun onMessage(buffer: DataChannel.Buffer?) {
                if (destroyed || buffer == null || buffer.binary) return
                val data = buffer.data ?: return
                val bytes = ByteArray(data.remaining())
                data.get(bytes)
                val text = String(bytes, StandardCharsets.UTF_8)
                captionReceiveListener?.invoke(slot.peerId, text)
            }
        })
    }

    private fun feedCaptionMonoSamples(mono: FloatArray, sampleRate: Int, rms: Float) {
        val pcmListener = captionPcmListener
        val chunkListener = captionChunkListener
        if (pcmListener == null && chunkListener == null) return
        val resampled = if (sampleRate > 0) downsampleMonoTo16k(mono, sampleRate) else return

        if (pcmListener != null && !destroyed && !muted && !audioInterrupted) {
            var frameToSend: ByteArray? = null
            synchronized(captionBufLock) {
                for (s in resampled) {
                    val v = (s.coerceIn(-1f, 1f) * 32767f).toInt().coerceIn(-32768, 32767)
                    captionPcmBuf.write(v and 0xFF)
                    captionPcmBuf.write((v ushr 8) and 0xFF)
                }
                if (captionPcmBuf.size() >= 3200) { // ~100 ms @ 16 kHz Int16
                    frameToSend = captionPcmBuf.toByteArray()
                    captionPcmBuf.reset()
                }
            }
            frameToSend?.let { runCatching { pcmListener(it) } }
        }

        val listener = chunkListener ?: return
        if (destroyed || muted || audioInterrupted) {
            synchronized(captionBufLock) {
                if (captionHasSpeech) flushCaptionChunkLocked(listener)
            }
            return
        }
        val now = System.currentTimeMillis()
        val speaking = rms > 0.015f
        synchronized(captionBufLock) {
            if (speaking) {
                if (!captionHasSpeech) {
                    captionHasSpeech = true
                    captionFirstSpeechMs = now
                }
                captionLastSpeechMs = now
            }
            if (!captionHasSpeech) return
            for (s in resampled) captionSamples.add(s)
            val silenceMs = now - captionLastSpeechMs
            val spanMs = now - captionFirstSpeechMs
            // Give batch Whisper full phrase context (700ms pause / 4.5s max) so fallback never chops mid-word.
            if (silenceMs >= 700L || spanMs >= 4_500L || captionSamples.size >= Voice.RATE * 5) {
                flushCaptionChunkLocked(listener)
            }
        }
    }

    private fun flushCaptionChunkLocked(listener: suspend (ByteArray) -> Unit) {
        val count = captionSamples.size
        val copy = if (count >= (Voice.RATE * 30) / 100 && !destroyed) {
            FloatArray(count) { captionSamples[it] }
        } else null
        captionSamples.clear()
        captionHasSpeech = false
        captionFirstSpeechMs = 0L
        captionLastSpeechMs = 0L
        if (copy == null) return
        if (captionUploadInFlight) {
            // Queue latest utterance instead of dropping speech spoken while the previous chunk uploads.
            pendingCaptionWav = copy
            return
        }
        launchCaptionChunkUpload(copy, listener)
    }

    private fun launchCaptionChunkUpload(samples: FloatArray, listener: suspend (ByteArray) -> Unit) {
        captionUploadInFlight = true
        scope.launch(Dispatchers.IO) {
            var current: FloatArray? = samples
            try {
                while (current != null && !destroyed) {
                    val wav = Voice.wav(current, 0, current.size, Voice.RATE)
                    runCatching { listener(wav) }
                    current = synchronized(captionBufLock) {
                        val queued = pendingCaptionWav
                        pendingCaptionWav = null
                        if (queued == null) captionUploadInFlight = false
                        queued
                    }
                }
            } finally {
                synchronized(captionBufLock) {
                    captionUploadInFlight = false
                    pendingCaptionWav = null
                }
            }
        }
    }

    private fun onWebRtcMicSamples(samples: JavaAudioDeviceModule.AudioSamples) {
        if (destroyed || muted) {
            rawMicRms = 0f
            return
        }
        if (samples.audioFormat != AudioFormat.ENCODING_PCM_16BIT) return
        val bytes = samples.data
        val count = bytes.size / 2
        if (count <= 0) return
        val channels = samples.channelCount.coerceAtLeast(1)
        val frames = count / channels
        val needCaption = (captionChunkListener != null || captionPcmListener != null) && frames > 0
        val mono = if (needCaption) FloatArray(frames) else null
        var sumSq = 0.0
        var i = 0
        var fIdx = 0
        while (i + 1 < bytes.size) {
            val lo = bytes[i].toInt() and 0xFF
            val hi = bytes[i + 1].toInt()
            val sample = ((hi shl 8) or lo).toDouble() / 32768.0
            sumSq += sample * sample
            if (mono != null && fIdx < frames && ((i / 2) % channels == 0)) {
                mono[fIdx++] = sample.toFloat()
            }
            i += 2
        }
        val rms = sqrt(sumSq / count).toFloat()
        rawMicRms = rms
        lastWebRtcMicSampleAtMs = System.currentTimeMillis()
        if (mono != null) feedCaptionMonoSamples(mono, samples.sampleRate, rms)
    }

    private fun startSoloMicMonitor() {
        if (destroyed || muted || micTrack == null || peers.isNotEmpty()) return
        if (!hasPermission(Manifest.permission.RECORD_AUDIO)) return
        synchronized(soloMicLock) {
            if (soloMicJob?.isActive == true || peers.isNotEmpty() || destroyed) return
            val sampleRate = 16_000
            val minBuf = AudioRecord.getMinBufferSize(
                sampleRate,
                AudioFormat.CHANNEL_IN_MONO,
                AudioFormat.ENCODING_PCM_16BIT,
            )
            if (minBuf <= 0) return
            val rec = runCatching {
                AudioRecord(
                    MediaRecorder.AudioSource.VOICE_COMMUNICATION,
                    sampleRate,
                    AudioFormat.CHANNEL_IN_MONO,
                    AudioFormat.ENCODING_PCM_16BIT,
                    maxOf(minBuf, 2048),
                )
            }.getOrNull() ?: return
            if (rec.state != AudioRecord.STATE_INITIALIZED) {
                runCatching { rec.release() }
                return
            }
            if (runCatching { rec.startRecording() }.isFailure) {
                runCatching { rec.release() }
                return
            }
            soloRecorder = rec
            soloMicJob = scope.launch(Dispatchers.IO) {
                val buf = ShortArray(640) // 40ms @ 16kHz
                try {
                    while (isActive && !destroyed && !audioInterrupted && peers.isEmpty()) {
                        val read = runCatching { rec.read(buf, 0, buf.size) }.getOrDefault(-1)
                        if (read <= 0) break
                        if (muted) {
                            rawMicRms = 0f
                            continue
                        }
                        var sumSq = 0.0
                        val mono = if (captionChunkListener != null || captionPcmListener != null) FloatArray(read) else null
                        for (j in 0 until read) {
                            val s = buf[j].toDouble() / 32768.0
                            sumSq += s * s
                            if (mono != null) mono[j] = s.toFloat()
                        }
                        val rms = sqrt(sumSq / read).toFloat()
                        rawMicRms = rms
                        lastWebRtcMicSampleAtMs = System.currentTimeMillis()
                        if (mono != null) feedCaptionMonoSamples(mono, sampleRate, rms)
                    }
                } finally {
                    // Release exclusively on the reader thread so read() and release() never race.
                    runCatching { rec.stop() }
                    runCatching { rec.release() }
                    synchronized(soloMicLock) {
                        if (soloRecorder === rec) soloRecorder = null
                    }
                }
            }
        }
    }

    private fun stopSoloMicMonitor() {
        synchronized(soloMicLock) {
            soloRecorder?.let { rec -> runCatching { rec.stop() } }
            soloMicJob?.cancel()
            soloMicJob = null
        }
    }

    private fun startAudioMeter() {
        audioMeterJob?.cancel()
        audioMeterJob = scope.launch(Dispatchers.Default) {
            while (isActive && !destroyed) {
                delay(120L)
                if (destroyed) break
                val now = System.currentTimeMillis()
                val freshRms = if (muted || now - lastWebRtcMicSampleAtMs > 400L) 0f else rawMicRms
                // Scale RMS (normal speech ~0.02..0.25) smoothly into 0..1 for visual bars/rings.
                val targetLevel = if (freshRms < 0.008f) 0f else min(1f, ((freshRms - 0.008f) / 0.16f))
                val smoothed = if (targetLevel > localAudioLevel) {
                    localAudioLevel * 0.35f + targetLevel * 0.65f
                } else {
                    localAudioLevel * 0.6f + targetLevel * 0.4f
                }
                val nextLevel = if (smoothed < 0.02f) 0f else smoothed
                if (freshRms > 0.015f) {
                    localSpeakUntilMs = now + 350L
                }
                val nextSpeaking = HashSet<String>()
                if (!muted && now < localSpeakUntilMs) nextSpeaking.add(myPeerId)
                for ((pid, until) in peerSpeakUntilMs) {
                    if (now < until && peers.containsKey(pid)) nextSpeaking.add(pid)
                }
                val levelChanged = abs(nextLevel - localAudioLevel) >= 0.04f ||
                    (nextLevel == 0f && localAudioLevel != 0f)
                if (levelChanged || nextSpeaking != speakingPeers) {
                    localAudioLevel = nextLevel
                    speakingPeers = nextSpeaking
                    emit()
                }
            }
        }
    }

    private fun configureAudio(speaker: Boolean, preferHeadset: Boolean = false) {
        val am = context.getSystemService(Context.AUDIO_SERVICE) as? AudioManager ?: return
        runCatching {
            if (!audioConfigured) {
                // Never snapshot MODE_IN_COMMUNICATION as the restore target (prevents stuck call audio after hangup).
                prevAudioMode = if (am.mode == AudioManager.MODE_IN_COMMUNICATION) AudioManager.MODE_NORMAL else am.mode
                @Suppress("DEPRECATION")
                prevSpeakerOn = am.isSpeakerphoneOn
                val attrs = AudioAttributes.Builder()
                    .setUsage(AudioAttributes.USAGE_VOICE_COMMUNICATION)
                    .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                    .build()
                val req = AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT)
                    .setAudioAttributes(attrs)
                    .setAcceptsDelayedFocusGain(true)
                    .setOnAudioFocusChangeListener { change -> handleAudioFocusChange(am, change) }
                    .build()
                audioFocusRequest = req
                am.requestAudioFocus(req)
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                    val listener = AudioManager.OnCommunicationDeviceChangedListener { activeDev ->
                        if (destroyed || audioInterrupted) return@OnCommunicationDeviceChangedListener
                        handleCommunicationDeviceChanged(am, activeDev)
                    }
                    commDeviceListener = listener
                    am.addOnCommunicationDeviceChangedListener(context.mainExecutor, listener)
                }
                val devCb = object : AudioDeviceCallback() {
                    override fun onAudioDevicesAdded(addedDevices: Array<out AudioDeviceInfo>?) {
                        if (destroyed) return
                        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                            refreshAudioRoutes(am)
                            emit()
                        }
                    }

                    override fun onAudioDevicesRemoved(removedDevices: Array<out AudioDeviceInfo>?) {
                        if (destroyed) return
                        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                            val removedIds = removedDevices.orEmpty().map { it.id.toString() }.toSet()
                            if (desiredRouteId != null && desiredRouteId in removedIds) {
                                desiredRouteId = null
                                desiredRouteKind = if (video) "speaker" else "earpiece"
                            }
                            refreshAudioRoutes(am)
                            emit()
                        }
                    }
                }
                audioDeviceCallback = devCb
                am.registerAudioDeviceCallback(devCb, Handler(Looper.getMainLooper()))
                audioConfigured = true
            }
            if (audioInterrupted) return
            am.mode = AudioManager.MODE_IN_COMMUNICATION
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                val devices = am.availableCommunicationDevices
                prevExternalRouteIds = devices.filter { isBluetoothOrWired(it.type) }.map { it.id.toString() }.toSet()
                // Prefer connected Bluetooth/wired headset automatically on initial start (including video calls),
                // unless the user explicitly toggled Speaker/Earpiece.
                val external = if (preferHeadset || !speaker) devices.firstOrNull { isBluetoothOrWired(it.type) } else null
                val preferred = external ?: if (!speaker) {
                    devices.firstOrNull { it.type == AudioDeviceInfo.TYPE_BUILTIN_EARPIECE }
                        ?: devices.firstOrNull { it.type == AudioDeviceInfo.TYPE_BUILTIN_SPEAKER }
                } else {
                    devices.firstOrNull { it.type == AudioDeviceInfo.TYPE_BUILTIN_SPEAKER }
                }
                refreshAudioRoutes(am)
                if (preferred != null) {
                    val kind = routeKindFor(preferred.type)
                    desiredRouteKind = kind
                    desiredRouteId = preferred.id.toString()
                    val ok = am.setCommunicationDevice(preferred)
                    if (!ok && kind == "speaker") {
                        @Suppress("DEPRECATION")
                        am.isSpeakerphoneOn = true
                    }
                    selectedAudioRoute = audioRoutes.firstOrNull { it.id == preferred.id.toString() } ?: selectedAudioRoute
                    speakerOn = kind == "speaker"
                }
            } else {
                val hasBt = am.getDevices(AudioManager.GET_DEVICES_OUTPUTS)
                    .any { it.type == AudioDeviceInfo.TYPE_BLUETOOTH_SCO }
                if (preferHeadset && hasBt) {
                    @Suppress("DEPRECATION")
                    am.startBluetoothSco()
                    @Suppress("DEPRECATION")
                    am.isBluetoothScoOn = true
                    @Suppress("DEPRECATION")
                    am.isSpeakerphoneOn = false
                    btScoStarted = true
                    speakerOn = false
                    desiredRouteKind = "bluetooth"
                } else {
                    if (btScoStarted) {
                        @Suppress("DEPRECATION")
                        am.isBluetoothScoOn = false
                        @Suppress("DEPRECATION")
                        am.stopBluetoothSco()
                        btScoStarted = false
                    }
                    @Suppress("DEPRECATION")
                    am.isSpeakerphoneOn = speaker
                    speakerOn = speaker
                    desiredRouteKind = if (speaker) "speaker" else "earpiece"
                }
                audioRoutes = buildList {
                    add(CallAudioRoute("earpiece", "Earpiece", "earpiece"))
                    add(CallAudioRoute("speaker", "Speaker", "speaker"))
                    if (hasBt) add(CallAudioRoute("bluetooth", "Bluetooth", "bluetooth"))
                }
                selectedAudioRoute = audioRoutes.firstOrNull { it.kind == desiredRouteKind } ?: audioRoutes.first()
            }
            updateProximityWakeLock()
        }
    }

    private fun handleAudioFocusChange(am: AudioManager, focusChange: Int) {
        if (destroyed) return
        when (focusChange) {
            AudioManager.AUDIOFOCUS_LOSS,
            AudioManager.AUDIOFOCUS_LOSS_TRANSIENT,
            -> {
                if (!audioInterrupted) {
                    audioInterrupted = true
                    audioDucked = false
                    stopSoloMicMonitor()
                    micTrack?.setEnabled(false)
                    for (slot in peers.values) applyRemoteAudioSettings(slot)
                    notice = "Call audio paused for another app or phone call."
                    emit()
                }
            }
            AudioManager.AUDIOFOCUS_LOSS_TRANSIENT_CAN_DUCK -> {
                if (!audioInterrupted && !audioDucked) {
                    audioDucked = true
                    for (slot in peers.values) applyRemoteAudioSettings(slot)
                }
            }
            AudioManager.AUDIOFOCUS_GAIN -> {
                val wasInterrupted = audioInterrupted
                val wasDucked = audioDucked
                audioInterrupted = false
                audioDucked = false
                if (wasInterrupted) {
                    micTrack?.setEnabled(!muted)
                    for (slot in peers.values) applyRemoteAudioSettings(slot)
                    if (notice?.contains("paused for another", ignoreCase = true) == true) notice = null
                    runCatching { am.mode = AudioManager.MODE_IN_COMMUNICATION }
                    reapplyDesiredAudioRoute()
                    if (peers.isEmpty() && !muted && micTrack != null) startSoloMicMonitor()
                    emit()
                } else if (wasDucked) {
                    for (slot in peers.values) applyRemoteAudioSettings(slot)
                }
            }
        }
    }

    private fun updateProximityWakeLock() {
        val wantProximity = !destroyed && !video && !screen && !speakerOn &&
            (selectedAudioRoute == null || selectedAudioRoute?.kind == "earpiece")
        val pm = context.getSystemService(Context.POWER_SERVICE) as? PowerManager ?: return
        runCatching {
            if (wantProximity) {
                if (!pm.isWakeLockLevelSupported(PowerManager.PROXIMITY_SCREEN_OFF_WAKE_LOCK)) return
                val lock = proximityLock ?: pm.newWakeLock(
                    PowerManager.PROXIMITY_SCREEN_OFF_WAKE_LOCK,
                    "notesapp:call-proximity",
                ).also {
                    it.setReferenceCounted(false)
                    proximityLock = it
                }
                if (!lock.isHeld) lock.acquire(2 * 60 * 60 * 1000L)
            } else {
                proximityLock?.let { lock ->
                    if (lock.isHeld) lock.release(PowerManager.RELEASE_FLAG_WAIT_FOR_NO_PROXIMITY)
                }
            }
        }
    }

    private fun routeKindFor(type: Int): String? = when (type) {
        AudioDeviceInfo.TYPE_BUILTIN_SPEAKER -> "speaker"
        AudioDeviceInfo.TYPE_BUILTIN_EARPIECE -> "earpiece"
        AudioDeviceInfo.TYPE_BLUETOOTH_SCO -> "bluetooth"
        AudioDeviceInfo.TYPE_WIRED_HEADSET, AudioDeviceInfo.TYPE_WIRED_HEADPHONES, AudioDeviceInfo.TYPE_USB_HEADSET -> "wired"
        else -> if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S && type == AudioDeviceInfo.TYPE_BLE_HEADSET) "bluetooth" else null
    }

    private fun handleCommunicationDeviceChanged(am: AudioManager, activeDev: AudioDeviceInfo?) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S || destroyed || audioInterrupted) return
        val devices = am.availableCommunicationDevices
        val externalNow = devices.filter { isBluetoothOrWired(it.type) }.map { it.id.toString() }.toSet()
        val newlyConnectedExternal = externalNow - prevExternalRouteIds
        prevExternalRouteIds = externalNow

        // If a Bluetooth/wired headset was just connected, honor the hardware switch.
        if (newlyConnectedExternal.isNotEmpty() && activeDev != null && activeDev.id.toString() in newlyConnectedExternal) {
            desiredRouteKind = routeKindFor(activeDev.type)
            desiredRouteId = activeDev.id.toString()
            refreshAudioRoutes(am)
            emit()
            return
        }

        // Android 12+ AudioDeviceBroker can auto-revert communicationDevice back to earpiece after a few seconds
        // (e.g., before peer audio starts or when a track initializes). Re-assert the user's explicit route.
        val wantKind = desiredRouteKind
        val activeKind = activeDev?.let { routeKindFor(it.type) }
        if (wantKind != null && activeKind != wantKind) {
            val now = System.currentTimeMillis()
            if (now - lastRouteReassertMs > 400L) {
                lastRouteReassertMs = now
                val target = devices.firstOrNull { it.id.toString() == desiredRouteId }
                    ?: devices.firstOrNull { routeKindFor(it.type) == wantKind }
                if (target != null) {
                    runCatching {
                        am.mode = AudioManager.MODE_IN_COMMUNICATION
                        am.setCommunicationDevice(target)
                    }
                    refreshAudioRoutes(am, overrideSelectedId = target.id.toString())
                    emit()
                    return
                }
            }
        }
        refreshAudioRoutes(am)
        emit()
        updateProximityWakeLock()
    }

    private fun reapplyDesiredAudioRoute() {
        if (destroyed || audioInterrupted) return
        val am = context.getSystemService(Context.AUDIO_SERVICE) as? AudioManager ?: return
        val wantKind = desiredRouteKind ?: return
        runCatching {
            am.mode = AudioManager.MODE_IN_COMMUNICATION
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                val devices = am.availableCommunicationDevices
                val target = devices.firstOrNull { it.id.toString() == desiredRouteId }
                    ?: devices.firstOrNull { routeKindFor(it.type) == wantKind }
                if (target != null) {
                    lastRouteReassertMs = System.currentTimeMillis()
                    am.setCommunicationDevice(target)
                    refreshAudioRoutes(am, overrideSelectedId = target.id.toString())
                }
            } else {
                @Suppress("DEPRECATION")
                if (wantKind == "bluetooth") {
                    am.isSpeakerphoneOn = false
                    if (!btScoStarted) {
                        am.startBluetoothSco()
                        btScoStarted = true
                    }
                    am.isBluetoothScoOn = true
                    speakerOn = false
                } else {
                    if (btScoStarted) {
                        am.isBluetoothScoOn = false
                        am.stopBluetoothSco()
                        btScoStarted = false
                    }
                    am.isSpeakerphoneOn = (wantKind == "speaker")
                    speakerOn = (wantKind == "speaker")
                }
            }
        }
        emit()
        updateProximityWakeLock()
    }

    private fun isBluetoothOrWired(type: Int): Boolean =
        type == AudioDeviceInfo.TYPE_BLUETOOTH_SCO ||
            type == AudioDeviceInfo.TYPE_WIRED_HEADSET ||
            type == AudioDeviceInfo.TYPE_WIRED_HEADPHONES ||
            type == AudioDeviceInfo.TYPE_USB_HEADSET ||
            (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S && type == AudioDeviceInfo.TYPE_BLE_HEADSET)

    private fun refreshAudioRoutes(am: AudioManager, overrideSelectedId: String? = null) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) return
        val devices = am.availableCommunicationDevices
        val routes = devices.mapNotNull { dev ->
            val kind = routeKindFor(dev.type) ?: return@mapNotNull null
            val label = when (kind) {
                "speaker" -> "Speaker"
                "earpiece" -> "Earpiece"
                "bluetooth" -> dev.productName?.toString()?.takeIf { it.isNotBlank() } ?: "Bluetooth"
                "wired" -> "Headset"
                else -> "Audio"
            }
            CallAudioRoute(dev.id.toString(), label, kind)
        }
        audioRoutes = routes
        val activeId = overrideSelectedId ?: am.communicationDevice?.id?.toString()
        val matched = activeId?.let { id -> routes.firstOrNull { it.id == id } }
        selectedAudioRoute = matched ?: routes.firstOrNull()
        speakerOn = selectedAudioRoute?.kind == "speaker"
        updateProximityWakeLock()
    }

    fun selectAudioRoute(routeId: String) {
        val am = context.getSystemService(Context.AUDIO_SERVICE) as? AudioManager ?: return
        runCatching {
            am.mode = AudioManager.MODE_IN_COMMUNICATION
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                val dev = am.availableCommunicationDevices.firstOrNull { it.id.toString() == routeId }
                if (dev != null) {
                    val kind = routeKindFor(dev.type)
                    desiredRouteKind = kind
                    desiredRouteId = routeId
                    lastRouteReassertMs = System.currentTimeMillis()
                    val ok = am.setCommunicationDevice(dev)
                    if (!ok && kind == "speaker") {
                        @Suppress("DEPRECATION")
                        am.isSpeakerphoneOn = true
                    }
                    refreshAudioRoutes(am, overrideSelectedId = routeId)
                }
            } else {
                val wantBt = routeId == "bluetooth"
                val wantSpeaker = routeId == "speaker"
                desiredRouteKind = when {
                    wantBt -> "bluetooth"
                    wantSpeaker -> "speaker"
                    else -> "earpiece"
                }
                desiredRouteId = routeId
                @Suppress("DEPRECATION")
                if (wantBt) {
                    am.isSpeakerphoneOn = false
                    if (!btScoStarted) {
                        am.startBluetoothSco()
                        btScoStarted = true
                    }
                    am.isBluetoothScoOn = true
                    speakerOn = false
                } else {
                    if (btScoStarted) {
                        am.isBluetoothScoOn = false
                        am.stopBluetoothSco()
                        btScoStarted = false
                    }
                    am.isSpeakerphoneOn = wantSpeaker
                    speakerOn = wantSpeaker
                }
                selectedAudioRoute = audioRoutes.firstOrNull { it.id == routeId }
            }
        }
        emit()
        updateProximityWakeLock()
    }

    private fun createCameraEnumerator(): CameraEnumerator =
        if (Camera2Enumerator.isSupported(context)) Camera2Enumerator(context) else Camera1Enumerator(false)

    private fun pickCameraFormat(enumerator: CameraEnumerator, deviceName: String): Triple<Int, Int, Int> {
        val formats = runCatching { enumerator.getSupportedFormats(deviceName) }.getOrNull().orEmpty()
        if (formats.isEmpty()) return Triple(640, 480, 24)
        // Prefer a smooth mobile-friendly resolution (~540p/480p, max 720p) supported natively by the camera HAL
        // to avoid encoder backpressure / buffer stalls on mobile hardware codecs.
        val candidates = formats.filter { it.width in 480..1280 && it.height in 360..720 }
        val pool = candidates.ifEmpty { formats }
        val best = pool.minByOrNull { fmt ->
            val targetPixels = 640 * 480
            kotlin.math.abs(fmt.width * fmt.height - targetPixels)
        } ?: return Triple(640, 480, 24)
        val maxFps = (best.framerate.max / 1000).coerceIn(15, 30)
        val minFps = (best.framerate.min / 1000).coerceIn(15, maxFps)
        val fps = 24.coerceIn(minFps, maxFps)
        return Triple(best.width, best.height, fps)
    }

    private fun makeCameraEventsHandler(): CameraVideoCapturer.CameraEventsHandler =
        object : CameraVideoCapturer.CameraEventsHandler {
            override fun onCameraError(errorDescription: String?) {
                lastCameraReason = "err:${errorDescription.orEmpty().take(36)}"
                recoverCameraCapture("error")
            }
            override fun onCameraDisconnected() {
                lastCameraReason = "disconnected"
                recoverCameraCapture("disconnected")
            }
            override fun onCameraFreezed(errorDescription: String?) {
                lastCameraReason = "freezed:${errorDescription.orEmpty().take(36)}"
                recoverCameraCapture("freezed")
            }
            override fun onCameraOpening(cameraName: String?) {}
            override fun onFirstFrameAvailable() {}
            override fun onCameraClosed() {}
        }

    private fun wrapCameraObserver(delegate: CapturerObserver): CapturerObserver =
        object : CapturerObserver {
            override fun onCapturerStarted(success: Boolean) {
                if (success) {
                    cameraStartedAtMs = System.currentTimeMillis()
                    lastCameraFrameMs = 0L
                }
                delegate.onCapturerStarted(success)
            }

            override fun onCapturerStopped() {
                delegate.onCapturerStopped()
            }

            override fun onFrameCaptured(frame: VideoFrame?) {
                if (frame != null) {
                    val now = System.currentTimeMillis()
                    cameraFrameCount.incrementAndGet()
                    lastCameraFrameMs = now
                    if (cameraRecoveryNoticeActive) {
                        cameraRecoveryNoticeActive = false
                        if (notice?.startsWith("Camera") == true) {
                            notice = null
                            emit()
                        }
                    }
                    // Only clear the recovery counter after sustained healthy streaming so repeated 3-5s
                    // stalls still escalate to a SurfaceTextureHelper rebuild and alternate camera API.
                    if (cameraRecoveries > 0 && cameraStartedAtMs > 0L && now - cameraStartedAtMs >= 15_000L) {
                        cameraRecoveries = 0
                    }
                }
                delegate.onFrameCaptured(frame)
            }
        }

    private fun attachCameraCapturerLocked(src: VideoSource, egl: EglBase, useCamera1: Boolean): Boolean {
        val enumerator = if (useCamera1) Camera1Enumerator(false) else createCameraEnumerator()
        val names = runCatching { enumerator.deviceNames }.getOrNull().orEmpty()
        val chosen = names.firstOrNull { if (frontCamera) enumerator.isFrontFacing(it) else enumerator.isBackFacing(it) }
            ?: names.firstOrNull { enumerator.isFrontFacing(it) }
            ?: names.firstOrNull()
            ?: return false
        frontCamera = enumerator.isFrontFacing(chosen)
        val (w, h, fps) = pickCameraFormat(enumerator, chosen)
        val nextCap = enumerator.createCapturer(chosen, makeCameraEventsHandler()) ?: return false
        var nextHelper: SurfaceTextureHelper? = null
        return try {
            nextHelper = SurfaceTextureHelper.create("NotesCallCap", egl.eglBaseContext)
            nextCap.initialize(nextHelper, context.applicationContext, wrapCameraObserver(src.capturerObserver))
            captureWidth = w
            captureHeight = h
            captureFps = fps
            usingCamera1 = useCamera1
            cameraStartedAtMs = System.currentTimeMillis()
            lastCameraFrameMs = 0L
            nextCap.startCapture(w, h, fps)
            cameraCapturer = nextCap
            surfaceHelper = nextHelper
            cameraCapturing = true
            true
        } catch (t: Throwable) {
            lastCameraReason = "open:${t.message.orEmpty().take(36)}"
            runCatching { nextCap.stopCapture() }
            runCatching { nextCap.dispose() }
            runCatching { nextHelper?.dispose() }
            false
        }
    }

    /** Prefers Camera2 for native autofocus/exposure/fps, with automatic Camera1 NV21 fallback. */
    private fun attachPreferredCameraLocked(src: VideoSource, egl: EglBase): Boolean =
        attachCameraCapturerLocked(src, egl, useCamera1 = false) ||
            attachCameraCapturerLocked(src, egl, useCamera1 = true)

    private fun checkCameraWatchdog() {
        if (destroyed || !video || screen || !cameraCapturing) return
        val now = System.currentTimeMillis()
        val last = lastCameraFrameMs
        val started = cameraStartedAtMs
        val stalled = if (last > 0L) {
            now - last > 2_500L
        } else {
            started > 0L && now - started > 3_500L
        }
        if (stalled) recoverCameraCapture("watchdog")
    }

    private fun recoverCameraCapture(reason: String = "watchdog") {
        if (destroyed || !video || screen) return
        val now = System.currentTimeMillis()
        var cap: CameraVideoCapturer? = null
        var attempt = 0
        var gen = 0
        var wasCam1 = false
        synchronized(cameraLock) {
            if (destroyed || !video || screen) return
            if (cameraRecoveries >= 4 || now - lastCameraRecoveryMs < 2_000L) return
            val current = cameraCapturer ?: return
            cap = current
            attempt = ++cameraRecoveries
            lastCameraRecoveryMs = now
            gen = cameraGen
            wasCam1 = usingCamera1
        }
        val activeCap = cap ?: return
        val frames = cameraFrameCount.get()
        val backend = if (wasCam1) "cam1" else "cam2"
        Log.w("NotesCall", "Camera recovery #$attempt ($reason, $backend, frames=$frames, last=$lastCameraReason)")
        if (attempt >= 2) {
            cameraRecoveryNoticeActive = true
            notice = "Camera stalled ($backend · ${frames}f) — switching capture mode…"
            emit()
        }
        scope.launch(Dispatchers.Default) {
            // Timeout prevents a deadlocked HAL session or SurfaceTextureHelper from blocking recovery.
            withTimeoutOrNull(1_500L) {
                withContext(Dispatchers.IO) { runCatching { activeCap.stopCapture() } }
            }
            delay(250L)
            if (attempt <= 1) {
                synchronized(cameraLock) {
                    if (destroyed || !video || screen || cameraGen != gen || cameraCapturer !== activeCap) return@launch
                    runCatching {
                        cameraStartedAtMs = System.currentTimeMillis()
                        lastCameraFrameMs = 0L
                        activeCap.startCapture(captureWidth, captureHeight, captureFps)
                        cameraCapturing = true
                    }
                }
                return@launch
            }
            // Detach old capturer + SurfaceTextureHelper under lock, dispose outside lock with timeout,
            // then attach a fresh capturer onto the live VideoSource switching between Camera1 NV21 and Camera2.
            val (oldHelper, egl, src) = synchronized(cameraLock) {
                if (destroyed || !video || screen || cameraGen != gen || cameraCapturer !== activeCap) return@launch
                val h = surfaceHelper
                cameraCapturer = null
                surfaceHelper = null
                cameraCapturing = false
                Triple(h, eglBase, videoSource)
            }
            withTimeoutOrNull(1_500L) {
                withContext(Dispatchers.IO) {
                    runCatching { activeCap.dispose() }
                    runCatching { oldHelper?.dispose() }
                }
            }
            if (egl == null || src == null) return@launch
            val nextCam1 = when (attempt) {
                2 -> !wasCam1
                3 -> true
                else -> false
            }
            val ok = synchronized(cameraLock) {
                if (destroyed || !video || screen || cameraGen != gen) return@launch
                attachCameraCapturerLocked(src, egl, useCamera1 = nextCam1) ||
                    attachCameraCapturerLocked(src, egl, useCamera1 = !nextCam1)
            }
            if (!ok && attempt >= 4) {
                cameraRecoveryNoticeActive = true
                notice = "Camera stopped ($backend · ${frames}f · ${lastCameraReason.ifBlank { reason }}). Tap Camera off & on."
                emit()
            }
        }
    }

    private fun startCamera(): Boolean = synchronized(cameraLock) {
        if (destroyed) return@synchronized false
        val f = factory ?: return@synchronized false
        val egl = eglBase ?: return@synchronized false
        if (!hasPermission(Manifest.permission.CAMERA)) return@synchronized false
        cameraGen++
        cameraRecoveries = 0
        cameraFrameCount.set(0L)
        lastCameraReason = ""
        cameraRecoveryNoticeActive = false
        var src: VideoSource? = null
        try {
            src = f.createVideoSource(false)
            if (!attachPreferredCameraLocked(src, egl)) {
                runCatching { src.dispose() }
                return@synchronized false
            }
            val track = f.createVideoTrack("notes-video-$myPeerId", src).apply { setEnabled(true) }
            videoSource = src
            cameraTrack = track
            video = true
            if (notice?.contains("Camera", ignoreCase = true) == true) notice = null
            true
        } catch (_: Throwable) {
            runCatching { cameraCapturer?.stopCapture() }
            runCatching { cameraCapturer?.dispose() }
            cameraCapturer = null
            runCatching { surfaceHelper?.dispose() }
            surfaceHelper = null
            cameraCapturing = false
            runCatching { src?.dispose() }
            false
        }
    }

    /** Synchronizes active peer connections with the server's joined participants list. */
    fun syncParticipants(joinedPeerIds: Set<String>) {
        if (destroyed) return
        scope.launch(rtcDispatcher) {
            if (destroyed) return@launch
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
        // Release standalone solo mic monitor synchronously before WebRTC opens AudioRecord.
        stopSoloMicMonitor()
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
                slot.disconnectJob?.cancel()
                slot.disconnectJob = null
                if (state == PeerConnection.IceConnectionState.CONNECTED || state == PeerConnection.IceConnectionState.COMPLETED) {
                    if (peers.values.none { it.connState == "disconnected" || it.connState == "failed" }) {
                        handoffActive = false
                        if (notice?.startsWith("Network") == true || notice?.startsWith("Reconnecting") == true) {
                            notice = null
                        }
                    }
                } else if (state == PeerConnection.IceConnectionState.FAILED) {
                    scope.launch(rtcDispatcher) { restartPeerIce(slot) }
                } else if (state == PeerConnection.IceConnectionState.DISCONNECTED) {
                    // Grace period lets transient Wi-Fi/cellular blips self-heal before forcing ICE restart.
                    val graceMs = if (slot.polite) 3_200L else 2_500L
                    slot.disconnectJob = scope.launch(rtcDispatcher) {
                        delay(graceMs)
                        if (!destroyed && !slot.disposed && peers[remotePeerId] === slot && slot.connState == "disconnected") {
                            restartPeerIce(slot)
                        }
                    }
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
                slot.remoteAudio = null
                emit()
            }
            override fun onDataChannel(dc: DataChannel?) {
                if (destroyed || dc == null) return
                if (dc.label() == "captions") {
                    attachCaptionChannel(slot, dc)
                }
            }

            override fun onTrack(transceiver: RtpTransceiver?) {
                if (destroyed) return
                val track = transceiver?.receiver?.track()
                when (track) {
                    is VideoTrack -> {
                        slot.remoteVideo = track
                        emit()
                    }
                    is AudioTrack -> {
                        slot.remoteAudio = track
                        applyRemoteAudioSettings(slot)
                    }
                }
            }

            override fun onAddTrack(receiver: RtpReceiver?, mediaStreams: Array<out MediaStream>?) {
                if (destroyed) return
                val track = receiver?.track()
                when (track) {
                    is VideoTrack -> {
                        slot.remoteVideo = track
                        emit()
                    }
                    is AudioTrack -> {
                        slot.remoteAudio = track
                        applyRemoteAudioSettings(slot)
                    }
                }
            }

            override fun onRenegotiationNeeded() {
                if (destroyed || slot.disposed) return
                scope.launch(rtcDispatcher) {
                    if (destroyed || slot.disposed || peers[remotePeerId] !== slot) return@launch
                    // Only the impolite peer initiates the very first offer so startup doesn't collide.
                    if (slot.polite && slot.pc.localDescription == null && slot.pc.remoteDescription == null) return@launch
                    negotiateOffer(slot)
                }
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
        val outgoingVideo = if (screen) screenTrack else if (video) cameraTrack else null
        if (outgoingVideo != null) {
            slot.videoSender = pc.addTrack(outgoingVideo, listOf("notes-local"))
        } else {
            slot.videoTransceiver = pc.addTransceiver(
                MediaStreamTrack.MediaType.MEDIA_TYPE_VIDEO,
                RtpTransceiver.RtpTransceiverInit(RtpTransceiver.RtpTransceiverDirection.RECV_ONLY),
            )
        }
        if (!slot.polite) {
            runCatching { pc.createDataChannel("captions", DataChannel.Init()) }
                .getOrNull()
                ?.let { attachCaptionChannel(slot, it) }
        }
        peers[remotePeerId] = slot
        // Re-assert user's chosen audio route (e.g. Speaker) shortly after WebRTC initializes audio I/O for this peer.
        scope.launch(Dispatchers.Default) {
            delay(350L)
            reapplyDesiredAudioRoute()
        }
        return slot
    }

    private suspend fun negotiateOffer(slot: PeerSlot, iceRestart: Boolean = false) {
        val acquired = synchronized(slot) {
            if (destroyed || slot.disposed || slot.makingOffer || slot.pc.signalingState() != PeerConnection.SignalingState.STABLE) {
                false
            } else {
                slot.makingOffer = true
                true
            }
        }
        if (!acquired) return
        try {
            if (destroyed || slot.disposed) return
            val offer = createSdp(slot.pc, isOffer = true, iceRestart = iceRestart) ?: return
            if (destroyed || slot.disposed || !setLocalSdp(slot.pc, offer)) return
            val payload = jobj("type" to j(offer.type.canonicalForm()), "sdp" to j(offer.description))
            runCatching { sendSignal(slot.peerId, "offer", payload) }
        } finally {
            synchronized(slot) { slot.makingOffer = false }
        }
    }

    fun handleSignal(sig: CallSignalEvent) {
        if (destroyed || sig.fromPeer == myPeerId) return
        scope.launch(rtcDispatcher) {
            if (destroyed) return@launch
            if (sig.kind == "bye") {
                removePeer(sig.fromPeer)
                updateSafetyEmojis()
                emit()
                return@launch
            }
            val slot = peers[sig.fromPeer] ?: createPeer(sig.fromPeer) ?: return@launch
            if (slot.disposed) return@launch
            val pc = slot.pc
            when (sig.kind) {
                "offer", "answer" -> {
                    val obj = sig.payload.obj ?: return@launch
                    val typeStr = obj["type"].str ?: sig.kind
                    val sdpStr = obj["sdp"].str ?: return@launch
                    val sdpType = runCatching { SessionDescription.Type.fromCanonicalForm(typeStr) }.getOrNull() ?: return@launch
                    val readyForOffer = !slot.makingOffer &&
                        (pc.signalingState() == PeerConnection.SignalingState.STABLE || slot.isSettingRemoteAnswerPending)
                    val offerCollision = sdpType == SessionDescription.Type.OFFER && !readyForOffer
                    slot.ignoreOffer = !slot.polite && offerCollision
                    if (slot.ignoreOffer) return@launch

                    val desc = SessionDescription(sdpType, sdpStr)
                    slot.isSettingRemoteAnswerPending = sdpType == SessionDescription.Type.ANSWER
                    val remoteOk = try {
                        if (destroyed || slot.disposed) false else setRemoteSdp(pc, desc)
                    } finally {
                        slot.isSettingRemoteAnswerPending = false
                    }
                    if (!remoteOk || destroyed || slot.disposed) return@launch
                    if (sdpType == SessionDescription.Type.OFFER) {
                        val answer = createSdp(pc, isOffer = false)
                        if (answer != null && !destroyed && !slot.disposed && setLocalSdp(pc, answer)) {
                            val payload = jobj("type" to j(answer.type.canonicalForm()), "sdp" to j(answer.description))
                            runCatching { sendSignal(slot.peerId, "answer", payload) }
                        }
                    }
                    val queued = synchronized(slot.pendingIce) {
                        val copy = slot.pendingIce.toList()
                        slot.pendingIce.clear()
                        copy
                    }
                    for (c in queued) {
                        if (destroyed || slot.disposed) break
                        runCatching { pc.addIceCandidate(c) }
                    }
                    updateSafetyEmojis()
                    emit()
                }
                "ice" -> {
                    if (slot.ignoreOffer) return@launch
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

    private suspend fun createSdp(pc: PeerConnection, isOffer: Boolean, iceRestart: Boolean = false): SessionDescription? =
        suspendCancellableCoroutine { cont ->
            val obs = object : SdpObserver {
                override fun onCreateSuccess(sdp: SessionDescription?) { if (cont.isActive) cont.resume(sdp) }
                override fun onSetSuccess() {}
                override fun onCreateFailure(err: String?) { if (cont.isActive) cont.resume(null) }
                override fun onSetFailure(err: String?) {}
            }
            val constraints = MediaConstraints().apply {
                if (isOffer && iceRestart) mandatory.add(MediaConstraints.KeyValuePair("IceRestart", "true"))
            }
            if (isOffer) pc.createOffer(obs, constraints) else pc.createAnswer(obs, constraints)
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
        if (destroyed) return
        if (peers.size != 1) {
            if (safetyEmojis != null) {
                safetyEmojis = null
                safetyKey = ""
                emit()
            }
            return
        }
        val slot = peers.values.firstOrNull() ?: return
        scope.launch(rtcDispatcher) {
            if (destroyed || slot.disposed || peers.size != 1 || peers[slot.peerId] !== slot) return@launch
            val localFp = runCatching { Calls.extractSdpFingerprint(slot.pc.localDescription?.description) }.getOrNull()
            val remoteFp = runCatching { Calls.extractSdpFingerprint(slot.pc.remoteDescription?.description) }.getOrNull()
            if (localFp == null || remoteFp == null) return@launch
            val key = "$localFp|$remoteFp"
            if (key == safetyKey) return@launch
            safetyKey = key
            safetyEmojis = Calls.deriveCallSafetyEmojis(localFp, remoteFp)
            emit()
        }
    }

    fun setMuted(next: Boolean): Boolean {
        if (destroyed) return true
        if (!next && micTrack == null && hasPermission(Manifest.permission.RECORD_AUDIO)) {
            muted = false
            scope.launch(rtcDispatcher) {
                if (destroyed) return@launch
                val f = factory ?: return@launch
                if (micTrack == null) {
                    runCatching {
                        val src = f.createAudioSource(MediaConstraints())
                        val track = f.createAudioTrack("notes-audio-$myPeerId", src).apply { setEnabled(!muted && !audioInterrupted) }
                        audioSource = src
                        micTrack = track
                        if (notice?.contains("Microphone", ignoreCase = true) == true) notice = null
                        for (slot in peers.values.toList()) {
                            if (slot.disposed) continue
                            val existing = slot.pc.transceivers.firstOrNull { it.mediaType == MediaStreamTrack.MediaType.MEDIA_TYPE_AUDIO }
                            if (existing != null) {
                                existing.direction = RtpTransceiver.RtpTransceiverDirection.SEND_RECV
                                existing.sender.setTrack(track, false)
                                slot.audioSender = existing.sender
                                if (slot.pc.signalingState() == PeerConnection.SignalingState.STABLE) {
                                    negotiateOffer(slot)
                                }
                            } else {
                                slot.audioSender = runCatching { slot.pc.addTrack(track, listOf("notes-local")) }.getOrNull()
                            }
                        }
                    }
                }
                val mic = micTrack
                if (mic != null) {
                    mic.setEnabled(!muted && !audioInterrupted)
                    if (!muted && peers.isEmpty()) startSoloMicMonitor()
                } else {
                    muted = true
                }
                emit()
            }
            emit()
            return muted
        }
        val mic = micTrack
        if (mic != null) {
            runCatching { mic.setEnabled(!next && !audioInterrupted) }
            muted = next
        } else {
            muted = true
        }
        if (muted) {
            rawMicRms = 0f
            localAudioLevel = 0f
            localSpeakUntilMs = 0L
            speakingPeers = speakingPeers - myPeerId
        } else if (peers.isEmpty() && micTrack != null) {
            startSoloMicMonitor()
        }
        emit()
        return muted
    }

    fun setDeafened(next: Boolean): Boolean {
        deafened = next
        for (slot in peers.values) applyRemoteAudioSettings(slot)
        emit()
        return deafened
    }

    fun setPeerVolume(peerId: String, volume: Double) {
        val clamped = volume.coerceIn(0.0, 2.0)
        peerVolumes[peerId] = clamped
        peers[peerId]?.let { applyRemoteAudioSettings(it) }
    }

    private fun applyRemoteAudioSettings(slot: PeerSlot) {
        val track = slot.remoteAudio ?: return
        runCatching {
            val silenced = deafened || audioInterrupted
            track.setEnabled(!silenced)
            val baseVol = if (silenced) 0.0 else (peerVolumes[slot.peerId] ?: 1.0)
            val vol = if (!silenced && audioDucked) baseVol * 0.3 else baseVol
            track.setVolume(vol)
        }
    }

    fun setVideo(next: Boolean): Boolean {
        if (destroyed) return false
        if (next) {
            if (cameraTrack == null) {
                if (!startCamera()) {
                    notice = "Camera permission or hardware unavailable."
                    emit()
                    return false
                }
            } else {
                val restarted = synchronized(cameraLock) {
                    if (destroyed) return false
                    if (cameraCapturing) {
                        true
                    } else {
                        cameraGen++
                        cameraRecoveries = 0
                        val cap = cameraCapturer
                        if (cap != null) {
                            runCatching {
                                cameraStartedAtMs = System.currentTimeMillis()
                                lastCameraFrameMs = 0L
                                cap.startCapture(captureWidth, captureHeight, captureFps)
                                cameraCapturing = true
                                true
                            }.getOrDefault(false)
                        } else {
                            val src = videoSource
                            val egl = eglBase
                            src != null && egl != null && attachPreferredCameraLocked(src, egl)
                        }
                    }
                }
                if (!restarted) {
                    notice = "Camera permission or hardware unavailable."
                    emit()
                    return false
                }
            }
            val cam = cameraTrack
            if (cam != null) {
                cam.setEnabled(true)
                video = true
                if (notice?.contains("Camera", ignoreCase = true) == true) notice = null
                if (!screen) attachVideoTrackToPeers(cam)
            }
        } else {
            synchronized(cameraLock) {
                cameraGen++
                cameraTrack?.setEnabled(false)
                if (cameraCapturing) {
                    runCatching { cameraCapturer?.stopCapture() }
                    cameraCapturing = false
                }
                video = false
            }
            if (!screen) attachVideoTrackToPeers(null)
        }
        emit()
        updateProximityWakeLock()
        return video
    }

    private fun attachVideoTrackToPeers(track: VideoTrack?) {
        scope.launch(rtcDispatcher) {
            if (destroyed) return@launch
            attachVideoTrackToPeersOnRtc(track)
        }
    }

    private fun attachVideoTrackToPeersOnRtc(track: VideoTrack?) {
        for (slot in peers.values.toList()) {
            if (destroyed || slot.disposed) continue
            val sender = slot.videoSender
            val transceiver = slot.videoTransceiver
                ?: runCatching { slot.pc.transceivers.firstOrNull { it.mediaType == MediaStreamTrack.MediaType.MEDIA_TYPE_VIDEO } }.getOrNull()
            var needsRenegotiate = false
            when {
                sender != null -> {
                    runCatching { sender.setTrack(track, false) }
                    if (track != null && transceiver != null &&
                        transceiver.direction != RtpTransceiver.RtpTransceiverDirection.SEND_RECV &&
                        transceiver.direction != RtpTransceiver.RtpTransceiverDirection.SEND_ONLY
                    ) {
                        runCatching { transceiver.direction = RtpTransceiver.RtpTransceiverDirection.SEND_RECV }
                        needsRenegotiate = true
                    }
                }
                track != null && transceiver != null -> {
                    runCatching {
                        val wasSending = transceiver.direction == RtpTransceiver.RtpTransceiverDirection.SEND_RECV ||
                            transceiver.direction == RtpTransceiver.RtpTransceiverDirection.SEND_ONLY
                        transceiver.direction = RtpTransceiver.RtpTransceiverDirection.SEND_RECV
                        transceiver.sender.setTrack(track, false)
                        slot.videoSender = transceiver.sender
                        if (!wasSending) needsRenegotiate = true
                    }
                }
                track != null -> {
                    slot.videoSender = runCatching { slot.pc.addTrack(track, listOf("notes-local")) }.getOrNull()
                    needsRenegotiate = true
                }
            }
            if (needsRenegotiate) {
                scope.launch(rtcDispatcher) {
                    delay(80L)
                    negotiateOffer(slot)
                }
            }
        }
    }

    /** Starts Android screen sharing via `MediaProjection` + `ScreenCapturerAndroid`, replacing the video track cleanly. */
    fun startScreenShare(permissionData: Intent, onStopped: () -> Unit): Boolean {
        if (!enterNativeOp()) return false
        try {
            val f = factory ?: return false
            val egl = eglBase ?: return false
            stopScreenShare()
            var capturer: ScreenCapturerAndroid? = null
            var src: VideoSource? = null
            var helper: SurfaceTextureHelper? = null
            return try {
                val cap = ScreenCapturerAndroid(
                    permissionData,
                    object : MediaProjection.Callback() {
                        override fun onStop() {
                            stopScreenShare()
                            onStopped()
                        }
                    },
                )
                capturer = cap
                val vSrc = f.createVideoSource(true)
                src = vSrc
                val sHelper = SurfaceTextureHelper.create("NotesScreenCap", egl.eglBaseContext)
                helper = sHelper
                cap.initialize(sHelper, context.applicationContext, vSrc.capturerObserver)
                cap.startCapture(720, 1280, 15)
                val track = f.createVideoTrack("notes-screen-$myPeerId", vSrc).apply { setEnabled(true) }
                if (destroyed) {
                    runCatching { track.dispose() }
                    runCatching { cap.stopCapture() }
                    runCatching { cap.dispose() }
                    runCatching { vSrc.dispose() }
                    runCatching { sHelper.dispose() }
                    return false
                }
                screenCapturer = cap
                screenSurfaceHelper = sHelper
                screenSource = vSrc
                screenTrack = track
                screen = true
                attachVideoTrackToPeers(track)
                updateProximityWakeLock()
                emit()
                true
            } catch (_: Throwable) {
                runCatching { capturer?.stopCapture() }
                runCatching { capturer?.dispose() }
                runCatching { src?.dispose() }
                runCatching { helper?.dispose() }
                notice = "Could not start screen sharing."
                emit()
                false
            }
        } finally {
            exitNativeOp()
        }
    }

    fun stopScreenShare() {
        val had = screen || screenCapturer != null || screenTrack != null
        screen = false
        val oldCapturer = screenCapturer
        val oldTrack = screenTrack
        val oldSource = screenSource
        val oldHelper = screenSurfaceHelper
        screenCapturer = null
        screenTrack = null
        screenSource = null
        screenSurfaceHelper = null
        if (had && !destroyed) {
            // Detach screenTrack from Compose UI and every PeerConnection RtpSender BEFORE disposing native resources.
            updateProximityWakeLock()
            emit()
            scope.launch(rtcDispatcher) {
                attachVideoTrackToPeersOnRtc(if (video) cameraTrack else null)
                delay(40L)
                runCatching { oldCapturer?.stopCapture() }
                runCatching { oldCapturer?.dispose() }
                runCatching { oldTrack?.dispose() }
                runCatching { oldSource?.dispose() }
                runCatching { oldHelper?.dispose() }
            }
        } else {
            runCatching { oldCapturer?.stopCapture() }
            runCatching { oldCapturer?.dispose() }
            runCatching { oldTrack?.dispose() }
            runCatching { oldSource?.dispose() }
            runCatching { oldHelper?.dispose() }
        }
    }

    fun toggleSpeaker(): Boolean {
        val am = context.getSystemService(Context.AUDIO_SERVICE) as? AudioManager
        if (am != null && Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            refreshAudioRoutes(am)
            val targetKind = if (speakerOn) "earpiece" else "speaker"
            val target = audioRoutes.firstOrNull { it.kind == targetKind }
                ?: audioRoutes.firstOrNull { it.kind != selectedAudioRoute?.kind }
            if (target != null) {
                selectAudioRoute(target.id)
                return speakerOn
            }
        }
        val next = !speakerOn
        configureAudio(speaker = next)
        emit()
        return speakerOn
    }

    fun switchCamera() {
        val cap = synchronized(cameraLock) { cameraCapturer } ?: return
        lastCameraFrameMs = System.currentTimeMillis()
        runCatching {
            cap.switchCamera(object : CameraVideoCapturer.CameraSwitchHandler {
                override fun onCameraSwitchDone(isFront: Boolean) {
                    frontCamera = isFront
                    lastCameraFrameMs = System.currentTimeMillis()
                    emit()
                }
                override fun onCameraSwitchError(error: String?) {}
            })
        }
    }

    private fun removePeer(remotePeerId: String) {
        val slot = peers.remove(remotePeerId) ?: return
        peerVolumes.remove(remotePeerId)
        peerSpeakUntilMs.remove(remotePeerId)
        synchronized(slot) {
            slot.disposed = true
            slot.disconnectJob?.cancel()
            slot.disconnectJob = null
            slot.captionChannel?.let { dc ->
                runCatching { dc.unregisterObserver() }
                runCatching { dc.close() }
                runCatching { dc.dispose() }
            }
            slot.captionChannel = null
        }
        runCatching { slot.pc.close() }
        runCatching { slot.pc.dispose() }
        if (peers.isEmpty() && !destroyed && !muted && !audioInterrupted && micTrack != null) {
            startSoloMicMonitor()
        }
    }

    private fun startStatsMonitor() {
        statsJob?.cancel()
        statsJob = scope.launch(rtcDispatcher) {
            var tick = 0
            while (isActive && !destroyed) {
                delay(300L)
                if (destroyed) break
                tick++
                checkCameraWatchdog()
                pollStats(includeQuality = tick % 5 == 0)
            }
        }
    }

    private suspend fun pollStats(includeQuality: Boolean) {
        val currentPeers = peers.entries.toList()
        if (currentPeers.isEmpty()) {
            if (quality != null || rttMs != null) {
                quality = null
                rttMs = null
                emit()
            }
            return
        }
        val now = System.currentTimeMillis()
        var worstRtt: Int? = null
        var worstLoss = 0.0
        for ((peerId, slot) in currentPeers) {
            if (destroyed || slot.disposed) continue
            val report = suspendCancellableCoroutine<RTCStatsReport?> { cont ->
                runCatching {
                    slot.pc.getStats { r -> if (cont.isActive) cont.resume(r) }
                }.onFailure {
                    if (cont.isActive) cont.resume(null)
                }
            } ?: continue
            var lost = 0L
            var recv = 0L
            for (stat in report.statsMap.values) {
                val members = stat.members
                when (stat.type) {
                    "candidate-pair" -> if (includeQuality) {
                        if (members["state"] == "succeeded") {
                            val rtt = (members["currentRoundTripTime"] as? Number)?.toDouble()
                            if (rtt != null) {
                                val ms = (rtt * 1000.0).toInt()
                                if (worstRtt == null || ms > worstRtt) worstRtt = ms
                            }
                        }
                    }
                    "inbound-rtp" -> {
                        val kind = members["kind"]?.toString() ?: members["mediaType"]?.toString()
                        if (includeQuality && (kind == "audio" || kind == "video")) {
                            lost += ((members["packetsLost"] as? Number)?.toLong() ?: 0L).coerceAtLeast(0L)
                            recv += ((members["packetsReceived"] as? Number)?.toLong() ?: 0L).coerceAtLeast(0L)
                        }
                        if (kind == "audio") {
                            val level = (members["audioLevel"] as? Number)?.toDouble() ?: 0.0
                            if (level > 0.015) peerSpeakUntilMs[peerId] = now + 450L
                        }
                    }
                    "media-source" -> {
                        // Fallback if samples callback wasn't triggered on a given OEM device.
                        if (!muted && members["kind"]?.toString() == "audio" && now - lastWebRtcMicSampleAtMs > 500L) {
                            val level = (members["audioLevel"] as? Number)?.toDouble() ?: 0.0
                            if (level > 0.015) {
                                rawMicRms = level.toFloat()
                                lastWebRtcMicSampleAtMs = now
                                localSpeakUntilMs = now + 450L
                            }
                        }
                    }
                }
            }
            if (includeQuality) {
                val dLost = (lost - slot.prevLost).coerceAtLeast(0L)
                val dRecv = (recv - slot.prevRecv).coerceAtLeast(0L)
                slot.prevLost = lost
                slot.prevRecv = recv
                if (dRecv + dLost > 10L) {
                    worstLoss = maxOf(worstLoss, dLost.toDouble() / (dRecv + dLost).toDouble())
                }
            }
        }
        if (destroyed || !includeQuality) return
        val nextQuality = when {
            worstRtt == null -> null
            worstRtt > 350 || worstLoss > 0.08 -> "poor"
            worstRtt > 160 || worstLoss > 0.03 -> "fair"
            else -> "good"
        }
        if (nextQuality != quality || worstRtt != rttMs) {
            quality = nextQuality
            rttMs = worstRtt
            emit()
        }
    }

    fun destroy() {
        val canDisposeNow = synchronized(lifecycleLock) {
            destroyed = true
            nativeDisposePending = true
            activeNativeOps == 0 && !nativeDisposed
        }
        engineJob.cancel()
        if (canDisposeNow) {
            teardownResources(closeExecutor = true)
        }
    }

    /**
     * Idempotent hardware/OS resource cleanup invoked once `destroyed == true` and all in-flight native
     * creation ops (`initMedia`, `startScreenShare`) have exited so native JNI handles (`factory`,
     * `audioDeviceModule`, `eglBase`) are never freed while in use and OS resources never leak.
     */
    private fun teardownResources(closeExecutor: Boolean = false) {
        val proceed = synchronized(lifecycleLock) {
            if (nativeDisposed) false
            else {
                nativeDisposed = true
                true
            }
        }
        if (!proceed) return
        setCaptionChunkListener(null)
        setCaptionPcmListener(null)
        setCaptionReceiveListener(null)
        setDataChannelOpenListener(null)
        stopSoloMicMonitor()
        runCatching {
            proximityLock?.let { lock ->
                if (lock.isHeld) lock.release(PowerManager.RELEASE_FLAG_WAIT_FOR_NO_PROXIMITY)
            }
        }
        proximityLock = null
        audioInterrupted = false
        audioDucked = false
        audioMeterJob?.cancel()
        audioMeterJob = null
        statsJob?.cancel()
        statsJob = null
        peerSpeakUntilMs.clear()
        rawMicRms = 0f
        localAudioLevel = 0f
        networkHandoffJob?.cancel()
        networkHandoffJob = null
        synchronized(lifecycleLock) {
            networkCallback?.let { cb ->
                val cm = context.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager
                runCatching { cm?.unregisterNetworkCallback(cb) }
            }
            networkCallback = null
            if (audioConfigured) {
                val am = context.getSystemService(Context.AUDIO_SERVICE) as? AudioManager
                runCatching {
                    if (am != null) {
                        audioDeviceCallback?.let { am.unregisterAudioDeviceCallback(it) }
                        audioDeviceCallback = null
                        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                            (commDeviceListener as? AudioManager.OnCommunicationDeviceChangedListener)?.let {
                                am.removeOnCommunicationDeviceChangedListener(it)
                            }
                            commDeviceListener = null
                            am.clearCommunicationDevice()
                        } else if (btScoStarted) {
                            @Suppress("DEPRECATION")
                            am.isBluetoothScoOn = false
                            @Suppress("DEPRECATION")
                            am.stopBluetoothSco()
                            btScoStarted = false
                        }
                        audioFocusRequest?.let { am.abandonAudioFocusRequest(it) }
                        audioFocusRequest = null
                        am.mode = prevAudioMode
                        @Suppress("DEPRECATION")
                        am.isSpeakerphoneOn = prevSpeakerOn
                    }
                }
                audioConfigured = false
            }
        }
        // Mute/disable tracks immediately, then offload blocking stopCapture() and native dispose()/EglBase.release()
        // onto rtcDispatcher after a brief yield so Compose CallVideoSurface.onRelease detaches sinks cleanly first.
        runCatching { micTrack?.setEnabled(false) }
        runCatching { cameraTrack?.setEnabled(false) }
        runCatching { screenTrack?.setEnabled(false) }
        val disposeNative = {
            for (id in peers.keys.toList()) removePeer(id)
            stopScreenShare()
            synchronized(cameraLock) {
                cameraGen++
                cameraCapturing = false
                runCatching { cameraCapturer?.stopCapture() }
                runCatching { cameraCapturer?.dispose() }
                cameraCapturer = null
                runCatching { cameraTrack?.dispose() }
                cameraTrack = null
                runCatching { videoSource?.dispose() }
                videoSource = null
                runCatching { surfaceHelper?.dispose() }
                surfaceHelper = null
            }
            runCatching { micTrack?.dispose() }
            micTrack = null
            runCatching { audioSource?.dispose() }
            audioSource = null
            runCatching { factory?.dispose() }
            factory = null
            runCatching { audioDeviceModule?.release() }
            audioDeviceModule = null
            runCatching { eglBase?.release() }
            eglBase = null
            eglContext = null
        }
        val scheduled = runCatching {
            rtcExecutor.execute {
                if (closeExecutor) runCatching { Thread.sleep(60L) }
                disposeNative()
                if (closeExecutor) runCatching { rtcDispatcher.close() }
            }
        }.isSuccess
        if (!scheduled) {
            disposeNative()
        }
    }
}

/** Box-averaged anti-aliased mono resampler to 16 kHz (preserves speech sibilants when downsampling from 48 kHz). */
internal fun downsampleMonoTo16k(mono: FloatArray, sampleRate: Int): FloatArray {
    if (mono.isEmpty() || sampleRate <= 0 || sampleRate == Voice.RATE) return mono
    val ratio = sampleRate.toDouble() / Voice.RATE.toDouble()
    val outLen = maxOf(1, (mono.size / ratio).toInt())
    val out = FloatArray(outLen)
    if (sampleRate > Voice.RATE) {
        for (i in 0 until outLen) {
            val start = (i * ratio).toInt().coerceIn(0, mono.size - 1)
            val end = maxOf(start + 1, ((i + 1) * ratio).toInt()).coerceAtMost(mono.size)
            var sum = 0f
            for (j in start until end) sum += mono[j]
            out[i] = sum / (end - start).toFloat()
        }
    } else {
        for (i in 0 until outLen) {
            val pos = i * ratio
            val idx = pos.toInt().coerceIn(0, mono.size - 1)
            val next = (idx + 1).coerceAtMost(mono.size - 1)
            val frac = (pos - idx).toFloat()
            out[i] = mono[idx] + (mono[next] - mono[idx]) * frac
        }
    }
    return out
}
