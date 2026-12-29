package dev.notesapp.app

import android.Manifest
import android.app.Activity
import android.content.Context
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.graphics.SurfaceTexture
import android.media.projection.MediaProjectionManager
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.util.Log
import android.view.TextureView
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.FastOutSlowInEasing
import androidx.compose.animation.core.tween
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.layout.wrapContentSize
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.grid.GridCells
import androidx.compose.foundation.lazy.grid.LazyVerticalGrid
import androidx.compose.foundation.lazy.grid.items
import androidx.compose.foundation.lazy.items as rowItems
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.BluetoothAudio
import androidx.compose.material.icons.outlined.Call
import androidx.compose.material.icons.outlined.CallEnd
import androidx.compose.material.icons.outlined.CallMade
import androidx.compose.material.icons.outlined.CallMissed
import androidx.compose.material.icons.outlined.CallReceived
import androidx.compose.material.icons.outlined.Cameraswitch
import androidx.compose.material.icons.outlined.Close
import androidx.compose.material.icons.outlined.ClosedCaption
import androidx.compose.material.icons.outlined.Headset
import androidx.compose.material.icons.outlined.HeadsetOff
import androidx.compose.material.icons.outlined.KeyboardArrowDown
import androidx.compose.material.icons.outlined.Link
import androidx.compose.material.icons.outlined.LinkOff
import androidx.compose.material.icons.outlined.Lock
import androidx.compose.material.icons.outlined.LockOpen
import androidx.compose.material.icons.outlined.Mic
import androidx.compose.material.icons.outlined.MicOff
import androidx.compose.material.icons.outlined.MoreHoriz
import androidx.compose.material.icons.outlined.PushPin
import androidx.compose.material.icons.outlined.Refresh
import androidx.compose.material.icons.outlined.ScreenShare
import androidx.compose.material.icons.outlined.Shield
import androidx.compose.material.icons.outlined.StopScreenShare
import androidx.compose.material.icons.outlined.Tune
import androidx.compose.material.icons.outlined.Translate
import androidx.compose.material.icons.outlined.Videocam
import androidx.compose.material.icons.outlined.VideocamOff
import androidx.compose.material.icons.outlined.VolumeOff
import androidx.compose.material.icons.outlined.VolumeUp
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Slider
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.key
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import androidx.core.content.ContextCompat
import dev.notesapp.core.CallSession
import dev.notesapp.core.Calls
import dev.notesapp.core.Card
import dev.notesapp.core.PublicCallSession
import dev.notesapp.core.SpacePresence
import dev.notesapp.core.Vault
import kotlinx.coroutines.delay
import org.webrtc.EglBase
import org.webrtc.EglRenderer
import org.webrtc.GlRectDrawer
import org.webrtc.VideoFrame
import org.webrtc.VideoSink
import org.webrtc.VideoTrack
import java.text.DateFormat
import java.util.Date
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong

private val CallGreen = Color(0xFF22C55E)
private val CallRed = Color(0xFFEF4444)
private val CallStageBg = Color(0xFF0F1115)
private val CallTileBg = Color(0xFF1A1E26)

private data class StagePeer(
    val peerId: String,
    val userId: String,
    val name: String,
    val picture: String?,
    val muted: Boolean,
    val deafened: Boolean,
    val video: Boolean,
    val screen: Boolean,
    val isMe: Boolean,
    val isGuest: Boolean = false,
    val roleLabel: String? = null,
    val isCoHost: Boolean = false,
)

/** Requests `RECORD_AUDIO` (and `CAMERA` for video calls) before running a call start/join/answer action. */
@Composable
internal fun rememberCallPermissionRunner(): (wantVideo: Boolean, action: () -> Unit) -> Unit {
    val context = LocalContext.current
    var pending by remember { mutableStateOf<(() -> Unit)?>(null) }
    val launcher = rememberLauncherForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) {
        val run = pending ?: return@rememberLauncherForActivityResult
        pending = null
        run()
    }
    return { wantVideo, action ->
        val needed = buildList {
            if (ContextCompat.checkSelfPermission(context, Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
                add(Manifest.permission.RECORD_AUDIO)
            }
            if (wantVideo && ContextCompat.checkSelfPermission(context, Manifest.permission.CAMERA) != PackageManager.PERMISSION_GRANTED) {
                add(Manifest.permission.CAMERA)
            }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S &&
                ContextCompat.checkSelfPermission(context, Manifest.permission.BLUETOOTH_CONNECT) != PackageManager.PERMISSION_GRANTED
            ) {
                add(Manifest.permission.BLUETOOTH_CONNECT)
            }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
                ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
            ) {
                add(Manifest.permission.POST_NOTIFICATIONS)
            }
        }
        if (needed.isNotEmpty()) {
            pending = action
            launcher.launch(needed.toTypedArray())
        } else {
            action()
        }
    }
}

/** Structured call log bubble in the chat stream (both live app calls and imported Telegram calls). */
@OptIn(ExperimentalFoundationApi::class)
@Composable
fun CallBubble(
    card: Card,
    maxWidth: Dp,
    picked: Boolean,
    picking: Boolean,
    mine: Boolean,
    onPick: () -> Unit,
) {
    val model = LocalModel.current
    val call = card.call ?: return
    val vault = model.vault(card.vaultId)
    val locked = card.vaultId in model.lockedVaults
    val outgoing = if (card.author != null) {
        SpacePresence.isOwnAuthor(card.author?.id, model.accountId, vault)
    } else mine
    val pres = Calls.callPresentation(call, outgoing, card.author?.name)
    val isShared = (vault?.members ?: 1) > 1
    val isTelegram = vault?.chat?.telegram != null
    val canCallBack = vault != null && (isShared || isTelegram) && !vault.isWithheld && !locked && !card.archived && !card.deleted
    var menu by remember { mutableStateOf(false) }

    val icon: ImageVector = when {
        call.kind == "video" -> Icons.Outlined.Videocam
        pres.missed -> Icons.Outlined.CallMissed
        outgoing -> Icons.Outlined.CallMade
        else -> Icons.Outlined.CallReceived
    }
    val iconTint = if (pres.missed) CallRed else Theme.accent
    val iconBg = if (pres.missed) CallRed.copy(alpha = 0.14f) else Theme.accentSoft
    val timeText = remember(card.createdAt) {
        DateFormat.getTimeInstance(DateFormat.SHORT).format(Date(card.createdAt))
    }

    Box(Modifier.widthIn(max = maxWidth)) {
        Row(
            Modifier
                .clip(RoundedCornerShape(16.dp))
                .background(if (mine) Theme.accentSoft.copy(alpha = 0.7f) else Theme.surface)
                .border(if (picked) 2.dp else 1.dp, if (picked) Theme.accent else Theme.line, RoundedCornerShape(16.dp))
                .combinedClickable(
                    onClick = { if (picking) onPick() else menu = true },
                    onLongClick = onPick,
                )
                .padding(horizontal = 12.dp, vertical = 10.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Box(
                Modifier.size(36.dp).clip(CircleShape).background(iconBg),
                contentAlignment = Alignment.Center,
            ) {
                Icon(icon, null, Modifier.size(18.dp), tint = iconTint)
            }
            Column(Modifier.weight(1f, fill = false), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                Text(
                    pres.title,
                    fontSize = 14.5.sp,
                    fontWeight = FontWeight.SemiBold,
                    color = if (pres.missed) CallRed else Theme.text,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                Text(
                    listOfNotNull(pres.subtitle.takeIf { it.isNotBlank() }, timeText).joinToString(" · "),
                    fontSize = 12.sp,
                    color = Theme.muted,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
            if (canCallBack) {
                val runWithPerms = rememberCallPermissionRunner()
                val busy = model.calls.busy || model.calls.currentCall != null || model.calls.guestCall != null
                IconButton(
                    enabled = !busy,
                    onClick = {
                        runWithPerms(call.kind == "video") {
                            model.calls.startCall(
                                vaultId = card.vaultId,
                                kind = call.kind,
                                invite = !isShared,
                                postInviteToChat = isTelegram && !isShared,
                            )
                        }
                    },
                    modifier = Modifier.size(34.dp),
                ) {
                    Icon(
                        if (call.kind == "video") Icons.Outlined.Videocam else Icons.Outlined.Call,
                        if (call.kind == "video") "Call back with video" else "Call back",
                        Modifier.size(18.dp),
                        tint = if (busy) Theme.muted else Theme.accent,
                    )
                }
            }
        }
        EntryMenu(card, menu, onDismiss = { menu = false }, onRevealHidden = {}, onPick = onPick)
    }
}

/** Voice & Video call buttons shown in a space's top bar (shared spaces, linked Telegram chats, or unlocked spaces). */
@Composable
fun SpaceCallButtons(vault: Vault) {
    val model = LocalModel.current
    val calls = model.calls
    val shared = (vault.members ?: 1) > 1
    val telegram = vault.chat?.telegram != null
    val activeList = calls.activeCallsForVault(vault.id)
    val activeCall = activeList.firstOrNull { !it.dropIn }
    val activeRoom = activeList.firstOrNull { it.dropIn }
    val inThisCall = calls.currentCall?.vaultId == vault.id
    val inOtherCall = (calls.currentCall != null && !inThisCall) || calls.guestCall != null
    val runWithPerms = rememberCallPermissionRunner()
    if (!model.isFeatureEnabled(dev.notesapp.core.FeatureFlags.CALLS)) return
    val meetingsOn = model.isFeatureEnabled(dev.notesapp.core.FeatureFlags.MEETINGS)

    fun trigger(kind: String) {
        if (inThisCall) {
            calls.minimized = false
            return
        }
        runWithPerms(kind == "video") {
            if (activeCall != null) {
                calls.joinCall(activeCall.id, withVideo = kind == "video")
            } else {
                calls.startCall(vault.id, kind, invite = !shared, postInviteToChat = telegram && !shared)
            }
        }
    }

    fun triggerRoom() {
        if (inThisCall) {
            calls.minimized = false
            return
        }
        runWithPerms(false) {
            if (activeRoom != null) {
                calls.joinCall(activeRoom.id, withVideo = false)
            } else {
                calls.startVoiceRoom(vault.id, "Lounge")
            }
        }
    }

    val inThisRoom = inThisCall && calls.currentCall?.dropIn == true
    val showVoiceRoom = (shared && meetingsOn) || activeRoom != null || inThisRoom
    if (showVoiceRoom) {
        IconButton(enabled = !calls.busy && !inOtherCall, onClick = { triggerRoom() }) {
            Icon(
                Icons.Outlined.Headset,
                if (inThisRoom) "Return to voice room"
                else if (activeRoom != null) "Drop into ${activeRoom.roomName ?: "Voice Room"}"
                else "Open voice room",
                tint = if (inThisRoom || activeRoom != null) CallGreen else Theme.text,
            )
        }
    }
    IconButton(enabled = !calls.busy && !inOtherCall, onClick = { trigger("voice") }) {
        Icon(
            Icons.Outlined.Call,
            if (inThisCall) "Return to call" else if (activeCall != null) "Join voice call" else "Voice call",
            tint = if (inThisCall && calls.currentCall?.dropIn != true) CallGreen else Theme.text,
        )
    }
    IconButton(enabled = !calls.busy && !inOtherCall, onClick = { trigger("video") }) {
        Icon(
            Icons.Outlined.Videocam,
            if (inThisCall) "Return to call" else if (activeCall != null) "Join video call" else "Video call",
            tint = if (inThisCall && calls.currentCall?.dropIn != true) CallGreen else Theme.text,
        )
    }
    if (meetingsOn && !inThisCall) {
        IconButton(
            enabled = !calls.busy && !inOtherCall,
            onClick = {
                if (activeCall != null) {
                    calls.openGreenRoom(CallGreenRoomTarget.Join(activeCall, initialVideo = activeCall.kind == "video"))
                } else {
                    calls.openGreenRoom(
                        CallGreenRoomTarget.Start(
                            vaultId = vault.id,
                            vaultName = vault.name,
                            kind = "video",
                            invite = !shared,
                            postInviteToChat = telegram && !shared,
                        ),
                    )
                }
            },
        ) {
            Icon(Icons.Outlined.Tune, "Call lobby preview", tint = Theme.muted)
        }
    }
}

/** Slim live banner(s) at the top of a space while calls or Discord-style drop-in voice rooms are live. */
@Composable
fun SpaceCallBanner(vaultId: String) {
    val model = LocalModel.current
    val calls = model.calls
    val list = calls.activeCallsForVault(vaultId)
    if (list.isEmpty()) return
    val runWithPerms = rememberCallPermissionRunner()

    Column(Modifier.fillMaxWidth()) {
        list.forEach { active ->
            val inThisCall = calls.currentCall?.id == active.id
            val joinedCount = active.participants.count { it.state == "joined" }
            val label = when {
                active.dropIn -> active.roomName ?: "Voice Room"
                active.mode == "group" -> "Group ${active.kind} call"
                active.kind == "video" -> "Video call"
                else -> "Voice call"
            }
            Row(
                Modifier
                    .fillMaxWidth()
                    .background(CallGreen.copy(alpha = if (active.dropIn) 0.16f else 0.14f))
                    .padding(horizontal = 14.dp, vertical = 8.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                Box(Modifier.size(8.dp).clip(CircleShape).background(CallGreen))
                if (active.dropIn) {
                    Icon(Icons.Outlined.VolumeUp, null, Modifier.size(16.dp), tint = CallGreen)
                }
                Text(
                    when {
                        inThisCall && active.dropIn -> "You’re in $label · $joinedCount ${if (joinedCount == 1) "person" else "people"}"
                        inThisCall -> "You’re in this ${active.kind} call"
                        active.dropIn -> "$label · $joinedCount ${if (joinedCount == 1) "person" else "people"} hanging out"
                        active.state == "ringing" -> "$label · ${active.creatorName} is calling"
                        else -> "$label in progress · $joinedCount ${if (joinedCount == 1) "person" else "people"}"
                    },
                    Modifier.weight(1f),
                    fontSize = 13.sp,
                    fontWeight = FontWeight.Medium,
                    color = Theme.text,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                if (inThisCall) {
                    TextButton(onClick = { calls.minimized = false }) { Text("Return", fontWeight = FontWeight.SemiBold) }
                } else {
                    val busy = calls.busy || calls.currentCall != null || calls.guestCall != null
                    val blockedByLock = active.locked && active.createdBy != model.accountId && model.accountId !in active.coHosts
                    if (blockedByLock) {
                        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                            Icon(Icons.Outlined.Lock, "Locked", Modifier.size(14.dp), tint = Color(0xFFF59E0B))
                            Text("Locked", fontSize = 12.sp, fontWeight = FontWeight.SemiBold, color = Color(0xFFF59E0B))
                        }
                    } else {
                        val wantVideo = !active.dropIn && active.kind == "video"
                        TextButton(enabled = !busy, onClick = {
                            calls.openGreenRoom(CallGreenRoomTarget.Join(active, initialVideo = wantVideo))
                        }) {
                            Text("Preview", fontSize = 12.5.sp, color = Theme.muted)
                        }
                        TextButton(enabled = !busy, onClick = {
                            runWithPerms(wantVideo) { calls.joinCall(active.id, withVideo = wantVideo) }
                        }) {
                            Text(if (active.dropIn) "Drop in" else "Join", fontWeight = FontWeight.SemiBold, color = CallGreen)
                        }
                    }
                }
            }
        }
    }
}

/** Root-level call UI host mounted in `Root()`: incoming ring banner, guest lobby, minimized PiP bar, and full call stage. */
@Composable
fun CallOverlayHost() {
    val model = LocalModel.current
    val calls = model.calls
    val runWithPerms = rememberCallPermissionRunner()

    calls.greenRoom?.let { target ->
        CallGreenRoomDialog(
            target = target,
            busy = calls.busy,
            onDismiss = { calls.closeGreenRoom() },
            onConfirm = { withVideo, startMuted, preferSpeaker, waitingRoom ->
                runWithPerms(withVideo) {
                    calls.confirmGreenRoom(
                        withVideo = withVideo,
                        startMuted = startMuted,
                        preferSpeaker = preferSpeaker,
                        waitingRoom = waitingRoom,
                    )
                }
            },
        )
    }

    calls.incomingCall?.let { incoming ->
        val incomingVault = model.vault(incoming.vaultId)
        val incomingLocked = incomingVault != null && incomingVault.id in model.lockedVaults
        IncomingCallBanner(
            incoming = incoming,
            vault = incomingVault,
            locked = incomingLocked,
            onDecline = { calls.declineCall(incoming.id) },
            onPreview = { calls.openGreenRoom(CallGreenRoomTarget.Join(incoming, initialVideo = incoming.kind == "video")) },
            onAnswerAudio = { runWithPerms(false) { calls.joinCall(incoming.id, withVideo = false) } },
            onAnswerVideo = { runWithPerms(true) { calls.joinCall(incoming.id, withVideo = true) } },
        )
    }

    val pendingGuestToken = calls.guestToken
    if (pendingGuestToken != null && calls.guestCall == null) {
        GuestCallLobbyDialog(
            token = pendingGuestToken,
            lobby = calls.guestLobby,
            loading = calls.guestLoading,
            busy = calls.busy,
            defaultName = model.account?.name ?: "",
            onDismiss = { calls.dismissGuestLobby() },
            onJoin = { name, withVideo, startMuted ->
                runWithPerms(withVideo) { calls.joinGuestCall(name, withVideo = withVideo, startMuted = startMuted) }
            },
        )
    }

    val memberCall = calls.currentCall
    val pubCall = calls.guestCall
    if (memberCall == null && pubCall == null) return

    if (pubCall != null && calls.guestWaiting) {
        Dialog(
            onDismissRequest = { calls.leaveGuestCall() },
            properties = DialogProperties(usePlatformDefaultWidth = false, decorFitsSystemWindows = false),
        ) {
            Box(
                Modifier
                    .fillMaxSize()
                    .background(CallStageBg)
                    .padding(24.dp),
                contentAlignment = Alignment.Center,
            ) {
                Column(
                    horizontalAlignment = Alignment.CenterHorizontally,
                    verticalArrangement = Arrangement.spacedBy(14.dp),
                ) {
                    Text("Waiting to be admitted…", color = Color.White, fontSize = 20.sp, fontWeight = FontWeight.SemiBold)
                    Text(
                        "${pubCall.hostName} has been notified. You’ll join automatically once approved.",
                        color = Color.White.copy(alpha = 0.72f),
                        fontSize = 14.sp,
                        textAlign = TextAlign.Center,
                    )
                    OutlinedButton(onClick = { calls.leaveGuestCall() }) {
                        Text("Cancel", color = Color.White)
                    }
                }
            }
        }
        return
    }

    val memberVault = memberCall?.let { model.vault(it.vaultId) }
    val memberLocked = memberVault != null && memberVault.id in model.lockedVaults
    val memberDisplay = memberVault?.resolveLockedDisplay(memberLocked)
    val safeVaultName = when {
        memberCall == null -> ""
        memberLocked && memberDisplay != null -> memberDisplay.name
        else -> memberCall.vaultName
    }
    val title = when {
        memberCall?.dropIn == true -> "${if (memberLocked) "Call" else (memberCall.roomName ?: "Voice Room")} · $safeVaultName"
        memberCall != null -> safeVaultName.ifBlank { if (memberLocked) "Call" else memberCall.creatorName }
        else -> pubCall?.hostName?.let { "$it’s call" }.orEmpty()
    }
    val answeredAt = memberCall?.answeredAt ?: pubCall?.answeredAt
    val callState = memberCall?.state ?: pubCall?.state ?: "active"
    val myPeer = calls.myPeerId

    val stagePeers = remember(memberCall, pubCall, myPeer, calls.media.muted, calls.deafened, calls.media.video, calls.media.screen) {
        if (memberCall != null) {
            memberCall.participants.filter { it.state == "joined" }.map { p ->
                val isMe = p.peerId == myPeer
                val isPeerHost = p.userId == memberCall.createdBy
                val isPeerCoHost = p.userId in memberCall.coHosts
                StagePeer(
                    peerId = p.peerId,
                    userId = p.userId.ifBlank { p.peerId },
                    name = if (isMe) "You" else p.name,
                    picture = p.picture,
                    muted = if (isMe) calls.media.muted else p.muted,
                    deafened = if (isMe) calls.deafened else p.deafened,
                    video = if (isMe) calls.media.video else p.video,
                    screen = if (isMe) calls.media.screen else p.screen,
                    isMe = isMe,
                    isGuest = p.isGuest == true,
                    roleLabel = when {
                        isPeerHost -> "Host"
                        isPeerCoHost -> "Co-host"
                        else -> null
                    },
                    isCoHost = isPeerCoHost,
                )
            }
        } else {
            pubCall?.participants.orEmpty().filter { it.state == "joined" }.map { p ->
                val isMe = p.peerId == myPeer
                StagePeer(
                    peerId = p.peerId,
                    userId = p.peerId,
                    name = if (isMe) "You" else p.name,
                    picture = p.picture,
                    muted = if (isMe) calls.media.muted else p.muted,
                    deafened = if (isMe) calls.deafened else p.deafened,
                    video = if (isMe) calls.media.video else p.video,
                    screen = if (isMe) calls.media.screen else p.screen,
                    isMe = isMe,
                )
            }
        }
    }

    var elapsedSec by remember(memberCall?.id, pubCall?.id, answeredAt) { mutableIntStateOf(0) }
    LaunchedEffect(answeredAt) {
        if (answeredAt == null) {
            elapsedSec = 0
            return@LaunchedEffect
        }
        while (true) {
            elapsedSec = maxOf(0, ((System.currentTimeMillis() - answeredAt) / 1000L).toInt())
            delay(1_000L)
        }
    }
    val statusLine = when {
        answeredAt != null -> Calls.formatCallTimer(elapsedSec)
        memberCall?.inviteToken != null && stagePeers.size <= 1 -> "Waiting for someone to join…"
        callState == "ringing" -> "Ringing…"
        else -> "Connecting…"
    }
    val onLeave = { if (memberCall != null) calls.leaveCall() else calls.leaveGuestCall() }

    val localSpeaking = myPeer in calls.media.speakingPeers
    val localLevel = calls.media.localAudioLevel

    if (calls.minimized) {
        val place = if (memberCall?.dropIn == true) "in room" else "in call"
        MinimizedCallBar(
            title = title,
            subtitle = "$statusLine · ${stagePeers.size} $place",
            muted = calls.media.muted,
            speaking = localSpeaking,
            onExpand = { calls.minimized = false },
            onToggleMute = { calls.toggleMute() },
            onLeave = onLeave,
        )
        return
    }

    // Full-screen call stage
    Dialog(
        onDismissRequest = { calls.minimized = true },
        properties = DialogProperties(usePlatformDefaultWidth = false, decorFitsSystemWindows = false),
    ) {
        val stageView = LocalView.current
        val keepAwake = calls.media.video || calls.media.screen || calls.media.speakerOn ||
            calls.media.selectedAudioRoute?.kind != "earpiece"
        DisposableEffect(stageView, keepAwake) {
            val prev = stageView.keepScreenOn
            stageView.keepScreenOn = keepAwake
            onDispose { stageView.keepScreenOn = prev }
        }
        val runStagePerms = rememberCallPermissionRunner()
        Column(
            Modifier
                .fillMaxSize()
                .background(CallStageBg)
                .padding(top = statusBarTop())
                .navigationBarsPadding(),
        ) {
            // Top bar: minimize, title + timer, E2EE 4-emoji badge, invite link button
            Row(
                Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 10.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                IconButton(onClick = { calls.minimized = true }) {
                    Icon(Icons.Outlined.KeyboardArrowDown, "Minimize call", tint = Color.White)
                }
                Column(Modifier.weight(1f)) {
                    Text(title, color = Color.White, fontSize = 16.sp, fontWeight = FontWeight.SemiBold, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                        Text(statusLine, color = Color.White.copy(alpha = 0.72f), fontSize = 12.5.sp)
                        if (memberCall?.locked == true) {
                            Icon(Icons.Outlined.Lock, "Room locked", Modifier.size(13.dp), tint = Color(0xFFFBBF24))
                        }
                        calls.media.quality?.let { q ->
                            CallSignalBars(quality = q)
                        }
                        MicLevelBars(level = localLevel, muted = calls.media.muted)
                    }
                }
                calls.media.safetyEmojis?.let { emojis ->
                    Text(
                        emojis.joinToString(" "),
                        Modifier
                            .clip(RoundedCornerShape(999.dp))
                            .background(Color.White.copy(alpha = 0.12f))
                            .padding(horizontal = 10.dp, vertical = 4.dp),
                        fontSize = 15.sp,
                    )
                }
                if (memberCall != null && model.isFeatureEnabled(dev.notesapp.core.FeatureFlags.MEETINGS)) {
                    IconButton(onClick = { calls.copyInviteLink() }) {
                        Icon(Icons.Outlined.Link, "Copy call invite link", tint = Color.White)
                    }
                    if (calls.isModerator && !memberCall.inviteToken.isNullOrBlank()) {
                        IconButton(onClick = { calls.revokeInviteLink() }) {
                            Icon(Icons.Outlined.LinkOff, "Revoke invite link", tint = CallRed)
                        }
                    }
                }
            }

            if (calls.media.screen) {
                Row(
                    Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 16.dp, vertical = 4.dp)
                        .clip(RoundedCornerShape(999.dp))
                        .background(CallGreen.copy(alpha = 0.22f))
                        .padding(horizontal = 12.dp, vertical = 6.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.Center,
                ) {
                    Text("You’re sharing your screen", color = Color.White, fontSize = 12.5.sp, fontWeight = FontWeight.Medium)
                }
            }
            if (calls.media.notice != null || calls.media.reconnecting) {
                Row(
                    Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 16.dp, vertical = 4.dp)
                        .clip(RoundedCornerShape(12.dp))
                        .background(Color(0xFFF59E0B).copy(alpha = 0.18f))
                        .padding(horizontal = 12.dp, vertical = 6.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Text(
                        calls.media.notice ?: "Connection unstable — reconnecting…",
                        Modifier.weight(1f),
                        color = Color(0xFFFDE68A),
                        fontSize = 12.sp,
                    )
                    if (calls.media.reconnecting) {
                        Text(
                            "Reconnect",
                            Modifier
                                .clip(RoundedCornerShape(999.dp))
                                .background(Color.Black.copy(alpha = 0.35f))
                                .clickable { calls.reconnectCall() }
                                .padding(horizontal = 10.dp, vertical = 4.dp),
                            color = Color.White,
                            fontSize = 11.5.sp,
                            fontWeight = FontWeight.SemiBold,
                        )
                    }
                }
            }
            if (calls.isModerator && calls.waitingParticipants.isNotEmpty()) {
                Column(
                    Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 16.dp, vertical = 4.dp)
                        .clip(RoundedCornerShape(14.dp))
                        .background(Color(0xFFF59E0B).copy(alpha = 0.2f))
                        .border(1.dp, Color(0xFFF59E0B).copy(alpha = 0.5f), RoundedCornerShape(14.dp))
                        .padding(horizontal = 12.dp, vertical = 8.dp),
                    verticalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    Row(
                        Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.SpaceBetween,
                    ) {
                        Text(
                            if (calls.waitingParticipants.size == 1) "${calls.waitingParticipants[0].name} wants to join"
                            else "${calls.waitingParticipants.size} guests waiting to join",
                            color = Color(0xFFFEF3C7),
                            fontSize = 12.5.sp,
                            fontWeight = FontWeight.SemiBold,
                        )
                        if (calls.waitingParticipants.size > 1) {
                            Text(
                                "Admit all",
                                Modifier
                                    .clip(RoundedCornerShape(999.dp))
                                    .background(CallGreen)
                                    .clickable { calls.admitAllGuests() }
                                    .padding(horizontal = 10.dp, vertical = 3.dp),
                                color = Color.White,
                                fontSize = 11.5.sp,
                                fontWeight = FontWeight.SemiBold,
                            )
                        }
                    }
                    calls.waitingParticipants.forEach { wp ->
                        Row(
                            Modifier.fillMaxWidth(),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            Text(wp.name, Modifier.weight(1f), color = Color.White, fontSize = 13.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                            Text(
                                "Deny",
                                Modifier
                                    .clip(RoundedCornerShape(999.dp))
                                    .background(Color.White.copy(alpha = 0.16f))
                                    .clickable { calls.denyGuest(wp.peerId) }
                                    .padding(horizontal = 10.dp, vertical = 4.dp),
                                color = Color.White,
                                fontSize = 11.5.sp,
                                fontWeight = FontWeight.SemiBold,
                            )
                            Text(
                                "Admit",
                                Modifier
                                    .clip(RoundedCornerShape(999.dp))
                                    .background(CallGreen)
                                    .clickable { calls.admitGuest(wp.peerId) }
                                    .padding(horizontal = 10.dp, vertical = 4.dp),
                                color = Color.White,
                                fontSize = 11.5.sp,
                                fontWeight = FontWeight.SemiBold,
                            )
                        }
                    }
                }
            }
            if (calls.raisedHands.isNotEmpty()) {
                val orderedHands = calls.raisedHands.entries.sortedBy { it.value }.map { (pid, _) ->
                    if (pid == myPeer) "You" else stagePeers.firstOrNull { it.peerId == pid }?.name ?: "Participant"
                }
                Row(
                    Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 16.dp, vertical = 3.dp)
                        .clip(RoundedCornerShape(999.dp))
                        .background(Color(0xFFF59E0B).copy(alpha = 0.22f))
                        .border(1.dp, Color(0xFFF59E0B).copy(alpha = 0.5f), RoundedCornerShape(999.dp))
                        .padding(horizontal = 12.dp, vertical = 5.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Text("✋", fontSize = 13.sp)
                    Text(
                        orderedHands.joinToString(", "),
                        Modifier.weight(1f),
                        color = Color(0xFFFDE68A),
                        fontSize = 12.5.sp,
                        fontWeight = FontWeight.SemiBold,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                    if (calls.isHandRaised) {
                        Text(
                            "Lower",
                            Modifier
                                .clip(RoundedCornerShape(999.dp))
                                .background(Color.Black.copy(alpha = 0.3f))
                                .clickable { calls.toggleRaiseHand() }
                                .padding(horizontal = 9.dp, vertical = 2.dp),
                            color = Color(0xFFFEF3C7),
                            fontSize = 11.5.sp,
                            fontWeight = FontWeight.Medium,
                        )
                    }
                }
            }

            // Video / participant grid (with auto-spotlight for shared screens & tap-to-pin)
            val remotes = stagePeers.filterNot { it.isMe }
            val shownTiles = if (remotes.isNotEmpty()) remotes else stagePeers
            var pinnedPeerId by remember(memberCall?.id, pubCall?.id) { mutableStateOf<String?>(null) }
            var dismissedAutoSpot by remember(memberCall?.id, pubCall?.id) { mutableStateOf<String?>(null) }
            val screenSharer = shownTiles.firstOrNull { it.screen }
            LaunchedEffect(screenSharer?.peerId) {
                if (screenSharer == null || (dismissedAutoSpot != null && dismissedAutoSpot != screenSharer.peerId)) {
                    dismissedAutoSpot = null
                }
            }
            val spotlightPeer = shownTiles.firstOrNull { it.peerId == pinnedPeerId }
                ?: if (screenSharer != null && screenSharer.peerId != dismissedAutoSpot) screenSharer else null
            val stripPeers = if (spotlightPeer != null) shownTiles.filterNot { it.peerId == spotlightPeer.peerId } else emptyList()
            val cols = if (shownTiles.size <= 1) 1 else 2

            Box(Modifier.weight(1f).fillMaxWidth().padding(12.dp)) {
                if (spotlightPeer != null) {
                    Column(Modifier.fillMaxSize(), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                        CallPeerTile(
                            p = spotlightPeer,
                            calls = calls,
                            isPinned = true,
                            onTogglePin = if (shownTiles.size > 1 || pinnedPeerId != null) {
                                {
                                    pinnedPeerId = null
                                    if (screenSharer?.peerId == spotlightPeer.peerId) {
                                        dismissedAutoSpot = spotlightPeer.peerId
                                    }
                                }
                            } else null,
                            modifier = Modifier.fillMaxWidth().weight(1f),
                        )
                        if (stripPeers.isNotEmpty()) {
                            LazyRow(
                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                                modifier = Modifier.fillMaxWidth().height(112.dp),
                            ) {
                                rowItems(stripPeers, key = { it.peerId }) { p ->
                                    CallPeerTile(
                                        p = p,
                                        calls = calls,
                                        isPinned = false,
                                        compact = true,
                                        onTogglePin = {
                                            pinnedPeerId = p.peerId
                                            dismissedAutoSpot = null
                                        },
                                        modifier = Modifier.width(120.dp).height(112.dp),
                                    )
                                }
                            }
                        }
                    }
                } else {
                    LazyVerticalGrid(
                        columns = GridCells.Fixed(cols),
                        modifier = Modifier.fillMaxSize(),
                        horizontalArrangement = Arrangement.spacedBy(10.dp),
                        verticalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        items(shownTiles, key = { it.peerId }) { p ->
                            CallPeerTile(
                                p = p,
                                calls = calls,
                                isPinned = false,
                                onTogglePin = if (shownTiles.size > 1) {
                                    {
                                        pinnedPeerId = p.peerId
                                        dismissedAutoSpot = null
                                    }
                                } else null,
                                modifier = Modifier.fillMaxWidth().aspectRatio(if (cols == 1) 0.75f else 0.85f),
                            )
                        }
                    }
                }

                // Local camera PiP corner when remote peers are present and local video is active
                val localTrack = calls.media.localVideoTrack
                val egl = calls.media.eglContext
                if (remotes.isNotEmpty() && localTrack != null && egl != null) {
                    Box(
                        Modifier
                            .align(Alignment.BottomEnd)
                            .padding(8.dp)
                            .size(width = 104.dp, height = 144.dp)
                            .clip(RoundedCornerShape(14.dp))
                            .border(
                                width = if (localSpeaking) 2.5.dp else 1.5.dp,
                                color = if (localSpeaking) CallGreen else Color.White.copy(alpha = 0.35f),
                                shape = RoundedCornerShape(14.dp),
                            )
                            .background(Color.Black),
                    ) {
                        CallVideoSurface(
                            track = localTrack,
                            eglContext = egl,
                            mirror = calls.media.frontCamera && !calls.media.screen,
                            fit = calls.media.screen,
                        )
                        if (calls.isHandRaised) {
                            Box(
                                Modifier
                                    .align(Alignment.TopStart)
                                    .padding(4.dp)
                                    .size(22.dp)
                                    .clip(CircleShape)
                                    .background(Color(0xFFF59E0B)),
                                contentAlignment = Alignment.Center,
                            ) {
                                Text("✋", fontSize = 11.sp)
                            }
                        }
                        if (calls.media.video && !calls.media.screen) {
                            IconButton(
                                onClick = { calls.switchCamera() },
                                modifier = Modifier
                                    .align(Alignment.TopEnd)
                                    .padding(4.dp)
                                    .size(26.dp)
                                    .clip(CircleShape)
                                    .background(Color.Black.copy(alpha = 0.55f)),
                            ) {
                                Icon(Icons.Outlined.Cameraswitch, "Flip camera", Modifier.size(14.dp), tint = Color.White)
                            }
                        }
                    }
                }

                // Animated floating emoji reactions rising from the bottom of the stage
                if (calls.reactions.isNotEmpty()) {
                    CallReactionsOverlay(
                        reactions = calls.reactions,
                        modifier = Modifier.fillMaxSize(),
                    )
                }
            }

            // Live Captions & Live Translation panel
            var showTranscriptDialog by remember { mutableStateOf(false) }
            if (calls.captionsEnabled) {
                CallCaptionsPanel(
                    calls = calls,
                    onOpenTranscript = { showTranscriptDialog = true },
                )
            }
            if (showTranscriptDialog) {
                val finals = calls.captions.filter { it.final && it.text.isNotBlank() }
                AlertDialog(
                    onDismissRequest = { showTranscriptDialog = false },
                    title = { Text("Call Transcript") },
                    text = {
                        if (finals.isEmpty()) {
                            Text("Spoken captions will appear here automatically.")
                        } else {
                            Column(
                                Modifier.heightIn(max = 360.dp).verticalScroll(rememberScrollState()),
                                verticalArrangement = Arrangement.spacedBy(8.dp),
                            ) {
                                finals.takeLast(50).forEach { line ->
                                    val hasTr = !line.translated.isNullOrBlank() && line.translated != line.text
                                    Column {
                                        Text(
                                            if (line.isLocal) "You" else line.speaker,
                                            fontSize = 11.sp,
                                            fontWeight = FontWeight.SemiBold,
                                            color = CallGreen,
                                        )
                                        Text(if (hasTr) line.translated!! else line.text, fontSize = 13.sp)
                                        if (hasTr) {
                                            Text(line.text, fontSize = 11.sp, color = Color.Gray)
                                        }
                                    }
                                }
                            }
                        }
                    },
                    confirmButton = {
                        TextButton(onClick = { showTranscriptDialog = false }) { Text("Done") }
                    },
                    dismissButton = {
                        if (finals.isNotEmpty()) {
                            TextButton(onClick = { calls.copyTranscript() }) { Text("Copy") }
                        }
                    },
                )
            }

            // Compact 5-button mobile control bar (Mute, Camera, Audio, More, End Call) so phones never overflow.
            val ctx = LocalContext.current
            val screenShareLauncher = rememberLauncherForActivityResult(ActivityResultContracts.StartActivityForResult()) { res ->
                val data = res.data
                if (res.resultCode == Activity.RESULT_OK && data != null) {
                    calls.startScreenShare(data)
                }
            }
            var showAudioMenu by remember { mutableStateOf(false) }
            var showMoreMenu by remember { mutableStateOf(false) }
            val activeRoute = calls.media.selectedAudioRoute
            val audioIcon = when (activeRoute?.kind) {
                "bluetooth" -> Icons.Outlined.BluetoothAudio
                "wired" -> Icons.Outlined.Headset
                "earpiece" -> Icons.Outlined.VolumeOff
                else -> if (calls.media.speakerOn) Icons.Outlined.VolumeUp else Icons.Outlined.VolumeOff
            }
            val meetingsEnabled = model.isFeatureEnabled(dev.notesapp.core.FeatureFlags.MEETINGS)
            val moreHasActive =
                (meetingsEnabled && (calls.captionsEnabled || calls.media.screen)) ||
                    calls.deafened ||
                    calls.isHandRaised ||
                    (calls.isModerator && (memberCall?.locked == true || memberCall?.waitingRoom == true || calls.waitingParticipants.isNotEmpty()))

            Row(
                Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 16.dp),
                horizontalArrangement = Arrangement.spacedBy(14.dp, Alignment.CenterHorizontally),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                CallControlCircle(
                    icon = if (calls.media.muted) Icons.Outlined.MicOff else Icons.Outlined.Mic,
                    label = if (calls.media.muted) "Unmute" else "Mute",
                    active = calls.media.muted,
                    speakingLevel = if (calls.media.muted) 0f else if (localSpeaking) maxOf(localLevel, 0.35f) else localLevel,
                    onClick = {
                        if (calls.media.muted && !calls.media.hasMic) {
                            runStagePerms(false) { calls.toggleMute() }
                        } else {
                            calls.toggleMute()
                        }
                    },
                )
                CallControlCircle(
                    icon = if (calls.media.video) Icons.Outlined.Videocam else Icons.Outlined.VideocamOff,
                    label = if (calls.media.video) "Camera off" else "Camera on",
                    active = !calls.media.video,
                    onClick = {
                        if (!calls.media.video) {
                            runStagePerms(true) { calls.toggleVideo() }
                        } else {
                            calls.toggleVideo()
                        }
                    },
                )
                Box {
                    CallControlCircle(
                        icon = audioIcon,
                        label = activeRoute?.label ?: if (calls.media.speakerOn) "Speaker" else "Earpiece",
                        active = calls.media.speakerOn || activeRoute?.kind == "bluetooth" || activeRoute?.kind == "wired",
                        onClick = {
                            if (calls.media.audioRoutes.size > 2) showAudioMenu = true
                            else calls.toggleSpeaker()
                        },
                    )
                    DropdownMenu(expanded = showAudioMenu, onDismissRequest = { showAudioMenu = false }) {
                        calls.media.audioRoutes.forEach { route ->
                            DropdownMenuItem(
                                text = {
                                    Text(if (route.id == activeRoute?.id) "✓ ${route.label}" else route.label)
                                },
                                onClick = {
                                    showAudioMenu = false
                                    calls.selectAudioRoute(route.id)
                                },
                            )
                        }
                    }
                }
                Box {
                    Box {
                        CallControlCircle(
                            icon = Icons.Outlined.MoreHoriz,
                            label = "More call controls",
                            active = showMoreMenu,
                            onClick = { showMoreMenu = true },
                        )
                        if (moreHasActive && !showMoreMenu) {
                            Box(
                                Modifier
                                    .align(Alignment.TopEnd)
                                    .padding(3.dp)
                                    .size(9.dp)
                                    .clip(CircleShape)
                                    .background(CallGreen),
                            )
                        }
                    }
                    DropdownMenu(expanded = showMoreMenu, onDismissRequest = { showMoreMenu = false }) {
                        // Quick P2P emoji reaction strip (keeps the 5-button mobile bar uncluttered)
                        Row(
                            Modifier.padding(horizontal = 10.dp, vertical = 6.dp),
                            horizontalArrangement = Arrangement.spacedBy(4.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            CALL_REACTION_EMOJIS.forEach { emoji ->
                                Box(
                                    Modifier
                                        .size(34.dp)
                                        .clip(CircleShape)
                                        .background(Color.Black.copy(alpha = 0.06f))
                                        .clickable {
                                            showMoreMenu = false
                                            calls.sendReaction(emoji)
                                        },
                                    contentAlignment = Alignment.Center,
                                ) {
                                    Text(emoji, fontSize = 18.sp)
                                }
                            }
                        }
                        DropdownMenuItem(
                            text = { Text(if (calls.isHandRaised) "✋ Lower Hand" else "✋ Raise Hand") },
                            onClick = {
                                showMoreMenu = false
                                calls.toggleRaiseHand()
                            },
                        )
                        HorizontalDivider()
                        if (model.isFeatureEnabled(dev.notesapp.core.FeatureFlags.MEETINGS)) {
                            DropdownMenuItem(
                                text = { Text(if (calls.captionsEnabled) "✓ Live Captions (CC)" else "Live Captions (CC)") },
                                leadingIcon = { Icon(Icons.Outlined.ClosedCaption, null, Modifier.size(18.dp)) },
                                onClick = {
                                    showMoreMenu = false
                                    calls.toggleCaptions()
                                },
                            )
                            DropdownMenuItem(
                                text = { Text(if (calls.media.screen) "Stop Screen Share" else "Share Screen") },
                                leadingIcon = {
                                    Icon(
                                        if (calls.media.screen) Icons.Outlined.StopScreenShare else Icons.Outlined.ScreenShare,
                                        null,
                                        Modifier.size(18.dp),
                                    )
                                },
                                onClick = {
                                    showMoreMenu = false
                                    if (calls.media.screen) {
                                        calls.stopScreenShare()
                                    } else {
                                        val mgr = ctx.getSystemService(Context.MEDIA_PROJECTION_SERVICE) as? MediaProjectionManager
                                        if (mgr != null) screenShareLauncher.launch(mgr.createScreenCaptureIntent())
                                    }
                                },
                            )
                        }
                        DropdownMenuItem(
                            text = { Text(if (calls.deafened) "✓ Deafen (On)" else "Deafen") },
                            leadingIcon = {
                                Icon(
                                    if (calls.deafened) Icons.Outlined.HeadsetOff else Icons.Outlined.Headset,
                                    null,
                                    Modifier.size(18.dp),
                                )
                            },
                            onClick = {
                                showMoreMenu = false
                                calls.toggleDeafen()
                            },
                        )
                        if (calls.media.video && !calls.media.screen) {
                            DropdownMenuItem(
                                text = { Text("Flip Camera") },
                                leadingIcon = { Icon(Icons.Outlined.Cameraswitch, null, Modifier.size(18.dp)) },
                                onClick = {
                                    showMoreMenu = false
                                    calls.switchCamera()
                                },
                            )
                        }
                        if (calls.isModerator && memberCall != null && model.isFeatureEnabled(dev.notesapp.core.FeatureFlags.MEETINGS)) {
                            HorizontalDivider()
                            DropdownMenuItem(
                                text = { Text(if (memberCall.locked) "✓ Room Locked (Unlock)" else "Lock Room") },
                                leadingIcon = {
                                    Icon(
                                        if (memberCall.locked) Icons.Outlined.Lock else Icons.Outlined.LockOpen,
                                        null,
                                        Modifier.size(18.dp),
                                    )
                                },
                                onClick = {
                                    showMoreMenu = false
                                    calls.setRoomLocked(!memberCall.locked)
                                },
                            )
                            DropdownMenuItem(
                                text = { Text(if (memberCall.waitingRoom) "✓ Guest Waiting Room (On)" else "Guest Waiting Room") },
                                leadingIcon = { Icon(Icons.Outlined.Shield, null, Modifier.size(18.dp)) },
                                onClick = {
                                    showMoreMenu = false
                                    calls.setWaitingRoom(!memberCall.waitingRoom)
                                },
                            )
                            DropdownMenuItem(
                                text = { Text("Mute Everyone") },
                                leadingIcon = { Icon(Icons.Outlined.MicOff, null, Modifier.size(18.dp)) },
                                onClick = {
                                    showMoreMenu = false
                                    calls.muteAllParticipants()
                                },
                            )
                        }
                        DropdownMenuItem(
                            text = { Text("Reconnect Network") },
                            leadingIcon = { Icon(Icons.Outlined.Refresh, null, Modifier.size(18.dp)) },
                            onClick = {
                                showMoreMenu = false
                                calls.reconnectCall()
                            },
                        )
                    }
                }
                Box(
                    Modifier
                        .size(54.dp)
                        .clip(CircleShape)
                        .background(CallRed)
                        .clickable(onClick = onLeave),
                    contentAlignment = Alignment.Center,
                ) {
                    Icon(Icons.Outlined.CallEnd, "End call", Modifier.size(24.dp), tint = Color.White)
                }
            }
        }
    }
}

private val CAPTION_LANG_OPTIONS = listOf(
    "" to "Original",
    "en" to "English",
    "zh" to "中文 (简体)",
    "zh-Hant" to "中文 (繁體)",
    "ja" to "日本語",
    "ko" to "한국어",
    "es" to "Español",
    "fr" to "Français",
    "de" to "Deutsch",
    "pt" to "Português",
    "it" to "Italiano",
    "ru" to "Русский",
    "hi" to "हिन्दी",
    "ar" to "العربية",
)

@Composable
private fun CallCaptionsPanel(
    calls: CallController,
    onOpenTranscript: () -> Unit,
) {
    var spokenMenuOpen by remember { mutableStateOf(false) }
    var langMenuOpen by remember { mutableStateOf(false) }
    val spokenLabel = CAPTION_LANG_OPTIONS.firstOrNull { it.first == calls.captionSpokenLang }
        ?.let { if (it.first.isBlank()) "Auto" else it.second } ?: "Auto"
    val currentLabel = CAPTION_LANG_OPTIONS.firstOrNull { it.first == calls.captionTranslateTo }?.second ?: "Original"
    val recent = calls.captions.takeLast(3)
    Column(
        Modifier
            .fillMaxWidth()
            .padding(horizontal = 12.dp)
            .clip(RoundedCornerShape(14.dp))
            .background(Color.Black.copy(alpha = 0.72f))
            .border(1.dp, Color.White.copy(alpha = 0.14f), RoundedCornerShape(14.dp))
            .padding(horizontal = 12.dp, vertical = 8.dp),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        Row(
            Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            Text(
                "CC",
                Modifier
                    .clip(RoundedCornerShape(999.dp))
                    .background(CallGreen.copy(alpha = 0.25f))
                    .padding(horizontal = 6.dp, vertical = 2.dp),
                color = CallGreen,
                fontSize = 10.sp, lineHeight = 14.sp,
                fontWeight = FontWeight.Bold,
            )
            Box {
                Row(
                    Modifier
                        .clip(RoundedCornerShape(999.dp))
                        .background(Color.White.copy(alpha = 0.12f))
                        .clickable { spokenMenuOpen = true }
                        .padding(horizontal = 7.dp, vertical = 3.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(3.dp),
                ) {
                    Icon(Icons.Outlined.Mic, "Speaker language", Modifier.size(11.dp), tint = Color.White)
                    Text(spokenLabel, color = Color.White, fontSize = 10.5.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                }
                DropdownMenu(expanded = spokenMenuOpen, onDismissRequest = { spokenMenuOpen = false }) {
                    CAPTION_LANG_OPTIONS.forEach { (code, rawLabel) ->
                        val label = if (code.isBlank()) "Auto-detect" else rawLabel
                        DropdownMenuItem(
                            text = { Text(if (code == calls.captionSpokenLang) "✓ $label" else label) },
                            onClick = {
                                spokenMenuOpen = false
                                calls.updateCaptionSpokenLang(code)
                            },
                        )
                    }
                }
            }
            Box {
                Row(
                    Modifier
                        .clip(RoundedCornerShape(999.dp))
                        .background(Color.White.copy(alpha = 0.12f))
                        .clickable { langMenuOpen = true }
                        .padding(horizontal = 7.dp, vertical = 3.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(3.dp),
                ) {
                    Icon(Icons.Outlined.Translate, "Translate captions", Modifier.size(11.dp), tint = Color.White)
                    Text(
                        if (calls.captionTranslateTo.isBlank()) "Original" else "→ $currentLabel",
                        color = Color.White,
                        fontSize = 10.5.sp,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
                DropdownMenu(expanded = langMenuOpen, onDismissRequest = { langMenuOpen = false }) {
                    CAPTION_LANG_OPTIONS.forEach { (code, label) ->
                        DropdownMenuItem(
                            text = { Text(if (code == calls.captionTranslateTo) "✓ $label" else label) },
                            onClick = {
                                langMenuOpen = false
                                calls.updateCaptionTranslateTo(code)
                            },
                        )
                    }
                }
            }
            Spacer(Modifier.weight(1f))
            val count = calls.captions.count { it.final }
            Text(
                if (count > 0) "Log ($count)" else "Log",
                Modifier
                    .clip(RoundedCornerShape(999.dp))
                    .background(Color.White.copy(alpha = 0.1f))
                    .clickable(onClick = onOpenTranscript)
                    .padding(horizontal = 7.dp, vertical = 3.dp),
                color = Color.White.copy(alpha = 0.85f),
                fontSize = 10.5.sp,
            )
        }
        calls.captionNotice?.let { err ->
            Text(err, color = Color(0xFFFBBF24), fontSize = 11.sp)
        }
        if (recent.isEmpty()) {
            Text(
                if (calls.captionTranslateTo.isBlank()) "Listening for speech…" else "Listening… live translation ready",
                color = Color.White.copy(alpha = 0.62f),
                fontSize = 12.sp,
            )
        } else {
            recent.forEach { line ->
                val hasTr = !line.translated.isNullOrBlank() && line.translated != line.text
                Column(verticalArrangement = Arrangement.spacedBy(1.dp)) {
                    Text(
                        if (line.isLocal) "You" else line.speaker,
                        color = CallGreen,
                        fontSize = 10.5.sp,
                        fontWeight = FontWeight.SemiBold,
                    )
                    Text(
                        if (hasTr) line.translated!! else line.text,
                        color = Color.White,
                        fontSize = 13.5.sp,
                        fontWeight = FontWeight.Medium,
                    )
                    if (hasTr) {
                        Text(
                            line.text,
                            color = Color.White.copy(alpha = 0.6f),
                            fontSize = 11.sp,
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun CallSignalBars(quality: String) {
    val activeCount = when (quality) {
        "good" -> 3
        "fair" -> 2
        else -> 1
    }
    val activeColor = when (quality) {
        "good" -> CallGreen
        "fair" -> Color(0xFFF0B94A)
        else -> CallRed
    }
    Row(verticalAlignment = Alignment.Bottom, horizontalArrangement = Arrangement.spacedBy(2.dp)) {
        listOf(5.dp, 8.dp, 11.dp).forEachIndexed { i, h ->
            Box(
                Modifier
                    .width(3.dp)
                    .height(h)
                    .clip(RoundedCornerShape(1.dp))
                    .background(if (i < activeCount) activeColor else Color.White.copy(alpha = 0.25f)),
            )
        }
    }
}

@Composable
private fun MicLevelBars(level: Float, muted: Boolean) {
    if (muted) {
        Icon(Icons.Outlined.MicOff, "Microphone muted", Modifier.size(13.dp), tint = CallRed.copy(alpha = 0.85f))
        return
    }
    val clamped = level.coerceIn(0f, 1f)
    val weights = listOf(0.65f, 1.0f, 0.8f)
    val isLive = clamped > 0.05f
    Row(
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(2.dp),
        modifier = Modifier.height(12.dp),
    ) {
        Icon(
            Icons.Outlined.Mic,
            if (isLive) "Speaking" else "Microphone active",
            Modifier.size(12.dp),
            tint = if (isLive) CallGreen else Color.White.copy(alpha = 0.55f),
        )
        weights.forEach { w ->
            val h = (3f + clamped * w * 9f).dp
            Box(
                Modifier
                    .width(2.5.dp)
                    .height(h)
                    .clip(RoundedCornerShape(1.dp))
                    .background(if (isLive) CallGreen else Color.White.copy(alpha = 0.28f)),
            )
        }
    }
}

@Composable
private fun CallControlCircle(
    icon: ImageVector,
    label: String,
    active: Boolean,
    speakingLevel: Float = 0f,
    onClick: () -> Unit,
) {
    val speaking = !active && speakingLevel > 0.05f
    Box(
        Modifier
            .size(46.dp)
            .clip(CircleShape)
            .then(
                if (speaking) {
                    Modifier.border(
                        width = (2f + speakingLevel.coerceIn(0f, 1f) * 1.5f).dp,
                        color = CallGreen,
                        shape = CircleShape,
                    )
                } else Modifier
            )
            .background(
                when {
                    active -> Color.White
                    speaking -> CallGreen.copy(alpha = 0.24f)
                    else -> Color.White.copy(alpha = 0.16f)
                },
            )
            .clickable(onClick = onClick),
        contentAlignment = Alignment.Center,
    ) {
        Icon(
            icon,
            label,
            Modifier.size(22.dp),
            tint = when {
                active -> CallStageBg
                speaking -> CallGreen
                else -> Color.White
            },
        )
    }
}

@Composable
private fun CallPeerTile(
    p: StagePeer,
    calls: CallController,
    isPinned: Boolean,
    onTogglePin: (() -> Unit)?,
    modifier: Modifier = Modifier,
    compact: Boolean = false,
) {
    val track = if (p.isMe) calls.media.localVideoTrack else calls.media.remoteVideoTracks[p.peerId]
    val egl = calls.media.eglContext
    val speaking = p.peerId in calls.media.speakingPeers
    val handRaised = p.peerId in calls.raisedHands
    val showVideo = track != null && egl != null && (p.video || p.screen)

    Box(
        modifier
            .clip(RoundedCornerShape(if (compact) 14.dp else 18.dp))
            .then(
                if (speaking) Modifier.border(2.5.dp, CallGreen, RoundedCornerShape(if (compact) 14.dp else 18.dp))
                else Modifier
            )
            .background(if (p.screen) Color.Black else CallTileBg),
        contentAlignment = Alignment.Center,
    ) {
        if (showVideo && track != null && egl != null) {
            CallVideoSurface(
                track = track,
                eglContext = egl,
                mirror = p.isMe && calls.media.frontCamera && !p.screen,
                fit = p.screen,
            )
        } else {
            Column(horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(if (compact) 4.dp else 8.dp)) {
                Box(
                    Modifier.then(
                        if (speaking) Modifier.border(if (compact) 2.dp else 3.dp, CallGreen, CircleShape).padding(3.dp)
                        else Modifier
                    ),
                ) {
                    PersonAvatar(p.peerId, p.name, p.picture, if (compact) 42.dp else 68.dp)
                }
                Text(
                    p.name,
                    color = Color.White,
                    fontSize = if (compact) 11.5.sp else 15.sp,
                    fontWeight = FontWeight.Medium,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                if (!compact) {
                    val stateText = calls.media.connectionStates[p.peerId]
                    if (!p.isMe && stateText != null && stateText != "connected") {
                        Text(stateText, color = Color.White.copy(alpha = 0.6f), fontSize = 12.sp)
                    }
                }
            }
        }
        if (handRaised) {
            Box(
                Modifier
                    .align(Alignment.TopStart)
                    .padding(if (compact) 6.dp else 10.dp)
                    .size(if (compact) 22.dp else 28.dp)
                    .clip(CircleShape)
                    .background(Color(0xFFF59E0B)),
                contentAlignment = Alignment.Center,
            ) {
                Text("✋", fontSize = if (compact) 11.sp else 14.sp)
            }
        }
        Row(
            Modifier
                .align(Alignment.BottomStart)
                .padding(if (compact) 6.dp else 10.dp)
                .clip(RoundedCornerShape(999.dp))
                .background(Color.Black.copy(alpha = 0.55f))
                .padding(horizontal = if (compact) 7.dp else 10.dp, vertical = if (compact) 2.dp else 4.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            Text(p.name, color = Color.White, fontSize = if (compact) 10.5.sp else 12.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
            p.roleLabel?.let { role ->
                Text(
                    role,
                    Modifier
                        .clip(RoundedCornerShape(999.dp))
                        .background(CallGreen.copy(alpha = 0.28f))
                        .padding(horizontal = 6.dp, vertical = 1.dp),
                    color = Color(0xFFA7F3D0),
                    fontSize = 9.5.sp, lineHeight = 13.sp,
                    fontWeight = FontWeight.SemiBold,
                )
            }
            if (p.screen) {
                Text(
                    "Screen",
                    Modifier
                        .clip(RoundedCornerShape(999.dp))
                        .background(CallGreen)
                        .padding(horizontal = 6.dp, vertical = 1.dp),
                    color = Color.White,
                    fontSize = 10.sp, lineHeight = 14.sp,
                    fontWeight = FontWeight.SemiBold,
                )
            }
            if (p.deafened) Icon(Icons.Outlined.HeadsetOff, "Deafened", Modifier.size(13.dp), tint = CallRed)
            if (p.muted) Icon(Icons.Outlined.MicOff, "Muted", Modifier.size(13.dp), tint = CallRed)
            else if (speaking) Icon(Icons.Outlined.Mic, "Speaking", Modifier.size(13.dp), tint = CallGreen)
        }
        var showVolDialog by remember(p.peerId) { mutableStateOf(false) }
        val currentVol = calls.peerVolumes[p.userId] ?: 1f
        if (!compact || onTogglePin != null) {
            Row(
                Modifier.align(Alignment.TopEnd).padding(6.dp),
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                if (onTogglePin != null) {
                    IconButton(
                        onClick = onTogglePin,
                        modifier = Modifier
                            .size(if (compact) 26.dp else 30.dp)
                            .clip(CircleShape)
                            .background(if (isPinned) CallGreen.copy(alpha = 0.8f) else Color.Black.copy(alpha = 0.55f)),
                    ) {
                        Icon(
                            Icons.Outlined.PushPin,
                            if (isPinned) "Unpin ${p.name}" else "Pin ${p.name}",
                            Modifier.size(if (compact) 13.dp else 15.dp),
                            tint = Color.White,
                        )
                    }
                }
                if (!p.isMe && !compact) {
                    IconButton(
                        onClick = { showVolDialog = true },
                        modifier = Modifier
                            .size(30.dp)
                            .clip(CircleShape)
                            .background(
                                if (kotlin.math.abs(currentVol - 1f) > 0.02f) CallGreen.copy(alpha = 0.7f)
                                else Color.Black.copy(alpha = 0.55f),
                            ),
                    ) {
                        Icon(
                            if (currentVol < 0.02f) Icons.Outlined.VolumeOff else Icons.Outlined.VolumeUp,
                            "Volume for ${p.name}",
                            Modifier.size(15.dp),
                            tint = Color.White,
                        )
                    }
                    if (calls.isModerator && LocalModel.current.isFeatureEnabled(dev.notesapp.core.FeatureFlags.MEETINGS)) {
                        if (!p.muted) {
                            IconButton(
                                onClick = { calls.muteParticipant(p.peerId) },
                                modifier = Modifier
                                    .size(30.dp)
                                    .clip(CircleShape)
                                    .background(Color.Black.copy(alpha = 0.55f)),
                            ) {
                                Icon(Icons.Outlined.MicOff, "Mute ${p.name}", Modifier.size(15.dp), tint = Color.White)
                            }
                        }
                        val isPeerHost = p.roleLabel == "Host"
                        if (calls.isHost && !p.isGuest && !isPeerHost) {
                            IconButton(
                                onClick = { calls.setCoHost(p.userId, !p.isCoHost) },
                                modifier = Modifier
                                    .size(30.dp)
                                    .clip(CircleShape)
                                    .background(if (p.isCoHost) CallGreen.copy(alpha = 0.8f) else Color.Black.copy(alpha = 0.55f)),
                            ) {
                                Icon(
                                    Icons.Outlined.Shield,
                                    if (p.isCoHost) "Remove ${p.name} as co-host" else "Make ${p.name} co-host",
                                    Modifier.size(15.dp),
                                    tint = Color.White,
                                )
                            }
                        }
                        if (calls.isHost || !isPeerHost) {
                            IconButton(
                                onClick = { calls.kickParticipant(p.peerId) },
                                modifier = Modifier
                                    .size(30.dp)
                                    .clip(CircleShape)
                                    .background(Color.Black.copy(alpha = 0.55f)),
                            ) {
                                Icon(Icons.Outlined.Close, "Remove ${p.name}", Modifier.size(15.dp), tint = CallRed)
                            }
                        }
                    }
                }
            }
        }
        if (showVolDialog) {
            val pct = (currentVol * 100).toInt()
            AlertDialog(
                onDismissRequest = { showVolDialog = false },
                title = { Text("${p.name} volume") },
                text = {
                    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                        Text("$pct%", fontWeight = FontWeight.SemiBold)
                        Slider(
                            value = currentVol,
                            onValueChange = { calls.setPeerVolume(p.userId, p.peerId, it, persist = false) },
                            onValueChangeFinished = { calls.persistPeerVolumes() },
                            valueRange = 0f..2f,
                        )
                    }
                },
                confirmButton = {
                    TextButton(onClick = { showVolDialog = false }) { Text("Done") }
                },
                dismissButton = {
                    if (pct != 100) {
                        TextButton(onClick = { calls.setPeerVolume(p.userId, p.peerId, 1f, persist = true) }) {
                            Text("Reset 100%")
                        }
                    }
                },
            )
        }
    }
}

@Composable
private fun CallReactionsOverlay(
    reactions: List<CallReactionBurst>,
    modifier: Modifier = Modifier,
) {
    val risePx = with(LocalDensity.current) { 210.dp.toPx() }
    BoxWithConstraints(modifier) {
        val maxW = maxWidth
        reactions.forEach { burst ->
            key(burst.id) {
                val progress = remember(burst.id) { Animatable(0f) }
                LaunchedEffect(burst.id) {
                    progress.animateTo(1f, animationSpec = tween(durationMillis = 2_700, easing = FastOutSlowInEasing))
                }
                val p = progress.value
                val alpha = when {
                    p < 0.12f -> p / 0.12f
                    p > 0.75f -> ((1f - p) / 0.25f).coerceIn(0f, 1f)
                    else -> 1f
                }
                val laneFrac = 0.12f + ((kotlin.math.abs(burst.id.hashCode()) % 64) / 100f)
                val xPad = (maxW * laneFrac).coerceIn(12.dp, (maxW - 110.dp).coerceAtLeast(12.dp))
                Row(
                    Modifier
                        .align(Alignment.BottomStart)
                        .padding(start = xPad, bottom = 16.dp)
                        .graphicsLayer {
                            translationY = -p * risePx
                            this.alpha = alpha
                            val s = if (p < 0.12f) 0.78f + (p / 0.12f) * 0.28f else 1f
                            scaleX = s
                            scaleY = s
                        }
                        .clip(RoundedCornerShape(999.dp))
                        .background(Color(0xCC12161C))
                        .border(1.dp, Color.White.copy(alpha = 0.18f), RoundedCornerShape(999.dp))
                        .padding(horizontal = 10.dp, vertical = 5.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(5.dp),
                ) {
                    Text(burst.emoji, fontSize = 20.sp)
                    Text(burst.speaker, color = Color.White, fontSize = 12.sp, fontWeight = FontWeight.SemiBold, maxLines = 1)
                }
            }
        }
    }
}

/**
 * TextureView-backed WebRTC video renderer for Jetpack Compose.
 * Monitors actual GPU frame swaps (`onSurfaceTextureUpdated`); if frames keep arriving from WebRTC
 * but OpenGL ES / ANGLE stops swapping buffers for >1.8s, triggers `onRenderStall` so `CallVideoSurface`
 * transparently switches to the pure CPU Bitmap renderer.
 */
private class CallTextureViewRenderer(
    context: Context,
    private val onRenderStall: () -> Unit,
) : TextureView(context), TextureView.SurfaceTextureListener, VideoSink {
    private val eglRenderer = EglRenderer("CallTex")
    @Volatile private var initialized = false
    private var boundTrack: VideoTrack? = null
    private var mirror = false
    @Volatile private var fit = false
    @Volatile private var rotatedWidth = 0
    @Volatile private var rotatedHeight = 0
    private val sinkFrames = AtomicLong(0L)
    private val drawnFrames = AtomicLong(0L)
    @Volatile private var surfaceReadyAtMs = 0L
    @Volatile private var lastDrawMs = 0L
    private val stallReported = AtomicBoolean(false)

    init {
        surfaceTextureListener = this
        isOpaque = false
    }

    fun init(eglContext: EglBase.Context) {
        if (initialized) return
        initialized = true
        eglRenderer.init(eglContext, EglBase.CONFIG_PLAIN, GlRectDrawer())
        eglRenderer.setMirror(mirror)
        if (isAvailable) {
            surfaceTexture?.let { st ->
                surfaceReadyAtMs = System.currentTimeMillis()
                lastDrawMs = 0L
                eglRenderer.createEglSurface(st)
                updateAspectRatio(width, height)
            }
        }
    }

    fun setMirrorEnabled(enabled: Boolean) {
        if (mirror == enabled) return
        mirror = enabled
        if (initialized) eglRenderer.setMirror(enabled)
    }

    fun setFitEnabled(enabled: Boolean) {
        if (fit == enabled) return
        fit = enabled
        updateAspectRatio(width, height)
        requestLayout()
    }

    private fun updateAspectRatio(w: Int, h: Int) {
        if (!initialized || w <= 0 || h <= 0) return
        // For FIT, onMeasure sizes the TextureView to match the frame's aspect ratio, so 0f preserves the full frame.
        eglRenderer.setLayoutAspectRatio(if (fit) 0f else w.toFloat() / h.toFloat())
    }

    override fun onMeasure(widthSpec: Int, heightSpec: Int) {
        val maxW = MeasureSpec.getSize(widthSpec)
        val maxH = MeasureSpec.getSize(heightSpec)
        if (fit && maxW > 0 && maxH > 0) {
            val rw = rotatedWidth
            val rh = rotatedHeight
            if (rw > 0 && rh > 0) {
                val videoAspect = rw.toFloat() / rh.toFloat()
                val viewAspect = maxW.toFloat() / maxH.toFloat()
                val (w, h) = if (videoAspect > viewAspect) {
                    maxW to (maxW / videoAspect).toInt().coerceIn(1, maxH)
                } else {
                    (maxH * videoAspect).toInt().coerceIn(1, maxW) to maxH
                }
                setMeasuredDimension(w, h)
            } else {
                // Before the first frame arrives, claim full bounds so SurfaceTexture initializes immediately.
                setMeasuredDimension(maxW, maxH)
            }
        } else {
            super.onMeasure(widthSpec, heightSpec)
        }
    }

    override fun onFrame(frame: VideoFrame) {
        if (!initialized) return
        val count = sinkFrames.incrementAndGet()
        val rw = frame.rotatedWidth
        val rh = frame.rotatedHeight
        if (rw != rotatedWidth || rh != rotatedHeight) {
            rotatedWidth = rw
            rotatedHeight = rh
            if (fit) post { requestLayout() }
        }
        eglRenderer.onFrame(frame)
        val readyAt = surfaceReadyAtMs
        if (readyAt > 0L && count >= 10L) {
            val now = System.currentTimeMillis()
            val lastDraw = lastDrawMs
            val stalled = (lastDraw == 0L && now - readyAt > 1_800L) ||
                (lastDraw > 0L && now - lastDraw > 1_800L)
            if (stalled && stallReported.compareAndSet(false, true)) {
                Log.w("NotesCall", "CallTextureViewRenderer stalled (in=$count, drawn=${drawnFrames.get()}); switching to Bitmap fallback")
                post { onRenderStall() }
            }
        }
    }

    override fun onSurfaceTextureAvailable(surface: SurfaceTexture, width: Int, height: Int) {
        if (!initialized) return
        surfaceReadyAtMs = System.currentTimeMillis()
        lastDrawMs = 0L
        eglRenderer.createEglSurface(surface)
        updateAspectRatio(width, height)
    }

    override fun onSurfaceTextureSizeChanged(surface: SurfaceTexture, width: Int, height: Int) {
        updateAspectRatio(width, height)
    }

    override fun onSurfaceTextureDestroyed(surface: SurfaceTexture): Boolean {
        surfaceReadyAtMs = 0L
        if (initialized) {
            val latch = CountDownLatch(1)
            eglRenderer.releaseEglSurface { latch.countDown() }
            runCatching { latch.await(500, TimeUnit.MILLISECONDS) }
        }
        return true
    }

    override fun onSurfaceTextureUpdated(surface: SurfaceTexture) {
        drawnFrames.incrementAndGet()
        lastDrawMs = System.currentTimeMillis()
        callVideoDrawnFramesCounter.incrementAndGet()
    }

    fun bindTrack(track: VideoTrack?) {
        if (boundTrack === track) return
        boundTrack?.let { runCatching { it.removeSink(this) } }
        boundTrack = track
        if (track != null && initialized) {
            runCatching { track.addSink(this) }
        }
    }

    fun release() {
        bindTrack(null)
        if (!initialized) return
        initialized = false
        surfaceReadyAtMs = 0L
        surfaceTextureListener = null
        runCatching { eglRenderer.release() }
    }
}

/** Converts a WebRTC `I420Buffer` (with 0/90/180/270° rotation) into an ARGB pixel array for pure-Compose fallback rendering. */
private fun i420ToArgbRotated(
    i420: VideoFrame.I420Buffer,
    rotation: Int,
    step: Int,
    outPixels: IntArray,
): Pair<Int, Int> {
    val sw = i420.width
    val sh = i420.height
    val sampleW = (sw + step - 1) / step
    val sampleH = (sh + step - 1) / step
    val rot = ((rotation % 360) + 360) % 360
    val dstW = if (rot == 90 || rot == 270) sampleH else sampleW
    val dstH = if (rot == 90 || rot == 270) sampleW else sampleH
    val yBuf = i420.dataY
    val uBuf = i420.dataU
    val vBuf = i420.dataV
    val yStride = i420.strideY
    val uStride = i420.strideU
    val vStride = i420.strideV

    var sy = 0
    var row = 0
    while (row < sampleH) {
        val yRow = sy * yStride
        val uvRow = (sy shr 1)
        val uRow = uvRow * uStride
        val vRow = uvRow * vStride
        var sx = 0
        var col = 0
        while (col < sampleW) {
            val yVal = (yBuf.get(yRow + sx).toInt() and 0xFF) - 16
            val uvCol = sx shr 1
            val uVal = (uBuf.get(uRow + uvCol).toInt() and 0xFF) - 128
            val vVal = (vBuf.get(vRow + uvCol).toInt() and 0xFF) - 128
            val yScaled = if (yVal < 0) 0 else yVal * 298
            val r = ((yScaled + 409 * vVal + 128) shr 8).coerceIn(0, 255)
            val g = ((yScaled - 100 * uVal - 208 * vVal + 128) shr 8).coerceIn(0, 255)
            val b = ((yScaled + 516 * uVal + 128) shr 8).coerceIn(0, 255)
            val argb = (0xFF shl 24) or (r shl 16) or (g shl 8) or b
            val dx: Int
            val dy: Int
            when (rot) {
                90 -> {
                    dx = sampleH - 1 - row
                    dy = col
                }
                180 -> {
                    dx = sampleW - 1 - col
                    dy = sampleH - 1 - row
                }
                270 -> {
                    dx = row
                    dy = sampleW - 1 - col
                }
                else -> {
                    dx = col
                    dy = row
                }
            }
            outPixels[dy * dstW + dx] = argb
            sx += step
            col++
        }
        sy += step
        row++
    }
    return dstW to dstH
}

/**
 * Pure Compose `Image` fallback video renderer (zero OpenGL ES / ANGLE / SurfaceView / TextureView).
 * Activated automatically if GPU/EGL rendering stalls on a device driver.
 */
@Composable
private fun CallBitmapVideoSurface(
    track: VideoTrack,
    mirror: Boolean,
    fit: Boolean,
) {
    var currentBitmap by remember(track) { mutableStateOf<Bitmap?>(null) }
    var frameSeq by remember(track) { mutableIntStateOf(0) }
    DisposableEffect(track) {
        val mainHandler = Handler(Looper.getMainLooper())
        val executor = Executors.newSingleThreadExecutor()
        val busy = AtomicBoolean(false)
        val disposed = AtomicBoolean(false)
        var buffers = arrayOfNulls<Bitmap>(2)
        var pixels = IntArray(0)
        var bufIdx = 0

        val sink = VideoSink { frame ->
            if (disposed.get() || !busy.compareAndSet(false, true)) return@VideoSink
            frame.retain()
            try {
                executor.execute {
                    var i420: VideoFrame.I420Buffer? = null
                    try {
                        if (disposed.get()) return@execute
                        i420 = frame.buffer.toI420() ?: return@execute
                        val step = if (i420.width * i420.height > 921_600) 2 else 1
                        val sampleW = (i420.width + step - 1) / step
                        val sampleH = (i420.height + step - 1) / step
                        val needed = sampleW * sampleH
                        if (pixels.size < needed) pixels = IntArray(needed)
                        val (dstW, dstH) = i420ToArgbRotated(i420, frame.rotation, step, pixels)
                        if (dstW <= 0 || dstH <= 0) return@execute
                        bufIdx = 1 - bufIdx
                        var bmp = buffers[bufIdx]
                        if (bmp == null || bmp.width != dstW || bmp.height != dstH) {
                            bmp = Bitmap.createBitmap(dstW, dstH, Bitmap.Config.ARGB_8888)
                            buffers[bufIdx] = bmp
                        }
                        bmp.setPixels(pixels, 0, dstW, 0, 0, dstW, dstH)
                        val published = bmp
                        mainHandler.post {
                            if (!disposed.get()) {
                                currentBitmap = published
                                frameSeq++
                            }
                        }
                    } catch (_: Throwable) {
                        // Drop malformed frame safely.
                    } finally {
                        runCatching { i420?.release() }
                        runCatching { frame.release() }
                        busy.set(false)
                    }
                }
            } catch (_: Throwable) {
                runCatching { frame.release() }
                busy.set(false)
            }
        }
        runCatching { track.addSink(sink) }
        onDispose {
            disposed.set(true)
            runCatching { track.removeSink(sink) }
            currentBitmap = null
            runCatching {
                executor.execute {
                    for (i in buffers.indices) buffers[i] = null
                    pixels = IntArray(0)
                }
            }
            executor.shutdown()
        }
    }
    val bmp = currentBitmap
    // Read frameSeq so Compose redraws when the double-buffered Bitmap pair swaps.
    if (bmp != null && frameSeq >= 0) {
        Image(
            bitmap = bmp.asImageBitmap(),
            contentDescription = null,
            contentScale = if (fit) ContentScale.Fit else ContentScale.Crop,
            modifier = Modifier
                .fillMaxSize()
                .graphicsLayer { if (mirror) scaleX = -1f },
        )
    }
}

/** Monotonic count of GPU frames drawn by `CallTextureViewRenderer` (verified by instrumented video tests). */
internal val callVideoDrawnFramesCounter = AtomicLong(0L)

/** Wraps WebRTC `CallTextureViewRenderer` safely inside Compose with automatic pure-Bitmap fallback if EGL stalls. */
@Composable
internal fun CallVideoSurface(
    track: VideoTrack,
    eglContext: EglBase.Context,
    mirror: Boolean,
    fit: Boolean = false,
) {
    var useBitmapFallback by remember(track, eglContext) { mutableStateOf(false) }
    if (useBitmapFallback) {
        CallBitmapVideoSurface(track = track, mirror = mirror, fit = fit)
        return
    }
    androidx.compose.runtime.key(eglContext) {
        Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
            AndroidView(
                factory = { ctx ->
                    CallTextureViewRenderer(ctx, onRenderStall = { useBitmapFallback = true }).apply {
                        setMirrorEnabled(mirror)
                        setFitEnabled(fit)
                        init(eglContext)
                        bindTrack(track)
                    }
                },
                update = { view ->
                    view.setMirrorEnabled(mirror)
                    view.setFitEnabled(fit)
                    view.bindTrack(track)
                },
                onReset = { view ->
                    view.bindTrack(null)
                },
                onRelease = { view ->
                    runCatching { view.release() }
                },
                modifier = if (fit) Modifier.wrapContentSize() else Modifier.fillMaxSize(),
            )
        }
    }
}

@Composable
private fun IncomingCallBanner(
    incoming: CallSession,
    vault: dev.notesapp.core.Vault?,
    locked: Boolean,
    onDecline: () -> Unit,
    onPreview: () -> Unit,
    onAnswerAudio: () -> Unit,
    onAnswerVideo: () -> Unit,
) {
    val display = vault?.resolveLockedDisplay(locked)
    val hideIdentity = locked && (vault?.hidden == true || display?.style == "disguise")
    val safeVaultName = if (locked && display != null) display.name else incoming.vaultName
    val safeCallerName = if (hideIdentity) safeVaultName.ifBlank { "Notes" } else incoming.creatorName.ifBlank { safeVaultName }
    val safePicture = if (hideIdentity) null else incoming.creatorPicture
    val subtitle = if (hideIdentity) "Incoming ${incoming.kind} call" else "Incoming ${incoming.kind} call · $safeVaultName"
    Box(Modifier.fillMaxSize().padding(top = statusBarTop() + 8.dp, start = 12.dp, end = 12.dp), contentAlignment = Alignment.TopCenter) {
        Row(
            Modifier
                .widthIn(max = 460.dp)
                .fillMaxWidth()
                .clip(RoundedCornerShape(16.dp))
                .background(Theme.raised)
                .border(1.dp, CallGreen.copy(alpha = 0.5f), RoundedCornerShape(16.dp))
                .padding(horizontal = 14.dp, vertical = 12.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            PersonAvatar(if (hideIdentity) incoming.id else incoming.createdBy.ifEmpty { incoming.id }, safeCallerName, safePicture, 40.dp)
            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                Text(
                    safeCallerName,
                    fontWeight = FontWeight.SemiBold,
                    fontSize = 15.sp,
                    color = Theme.text,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                Text(
                    subtitle,
                    fontSize = 12.5.sp,
                    color = Theme.muted,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
            Box(
                Modifier.size(34.dp).clip(CircleShape).background(Theme.sunken).clickable(onClick = onPreview),
                contentAlignment = Alignment.Center,
            ) { Icon(Icons.Outlined.Tune, "Preview mic and camera", Modifier.size(18.dp), tint = Theme.text) }
            Box(
                Modifier.size(38.dp).clip(CircleShape).background(CallRed).clickable(onClick = onDecline),
                contentAlignment = Alignment.Center,
            ) { Icon(Icons.Outlined.CallEnd, "Decline", Modifier.size(20.dp), tint = Color.White) }
            Box(
                Modifier.size(38.dp).clip(CircleShape).background(CallGreen).clickable(onClick = onAnswerAudio),
                contentAlignment = Alignment.Center,
            ) { Icon(Icons.Outlined.Call, "Answer with audio", Modifier.size(20.dp), tint = Color.White) }
            if (incoming.kind == "video") {
                Box(
                    Modifier.size(38.dp).clip(CircleShape).background(Theme.accent).clickable(onClick = onAnswerVideo),
                    contentAlignment = Alignment.Center,
                ) { Icon(Icons.Outlined.Videocam, "Answer with video", Modifier.size(20.dp), tint = Theme.onAccent) }
            }
        }
    }
}

@Composable
private fun CallGreenRoomDialog(
    target: CallGreenRoomTarget,
    busy: Boolean,
    onDismiss: () -> Unit,
    onConfirm: (withVideo: Boolean, startMuted: Boolean, preferSpeaker: Boolean, waitingRoom: Boolean) -> Unit,
) {
    val initialVideo = when (target) {
        is CallGreenRoomTarget.Start -> target.kind == "video"
        is CallGreenRoomTarget.Join -> target.initialVideo
    }
    var withVideo by remember(target) { mutableStateOf(initialVideo) }
    var startMuted by remember(target) { mutableStateOf(false) }
    var preferSpeaker by remember(target) { mutableStateOf(initialVideo) }
    var waitingRoom by remember(target) { mutableStateOf(false) }

    val model = LocalModel.current
    val targetVaultId = when (target) {
        is CallGreenRoomTarget.Start -> target.vaultId
        is CallGreenRoomTarget.Join -> target.call.vaultId
    }
    val targetVault = model.vault(targetVaultId)
    val vaultLocked = targetVaultId in model.lockedVaults
    val safeSpaceName = when {
        targetVault != null && vaultLocked -> targetVault.resolveLockedDisplay(true).name
        targetVault != null -> targetVault.name
        target is CallGreenRoomTarget.Start -> target.vaultName
        target is CallGreenRoomTarget.Join -> target.call.vaultName
        else -> "Space"
    }
    val title = when (target) {
        is CallGreenRoomTarget.Start -> if (target.dropIn && !vaultLocked) "Join ${target.roomName ?: "Voice Room"}" else "Start call in $safeSpaceName"
        is CallGreenRoomTarget.Join -> "Join ${if (target.call.dropIn && !vaultLocked) target.call.roomName ?: "Voice Room" else safeSpaceName}"
    }
    val showWaitingToggle = target is CallGreenRoomTarget.Start && !target.dropIn
    val isLocked = target is CallGreenRoomTarget.Join && target.call.locked

    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text(title, fontSize = 18.sp, fontWeight = FontWeight.SemiBold) },
        text = {
            Column(Modifier.verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                Text("Check your mic, camera, and speaker before entering.", fontSize = 13.sp, color = Theme.muted)
                Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.SpaceBetween) {
                    Text("Start muted", fontSize = 14.sp)
                    Switch(checked = startMuted, onCheckedChange = { startMuted = it })
                }
                Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.SpaceBetween) {
                    Text("Camera on", fontSize = 14.sp)
                    Switch(checked = withVideo, onCheckedChange = { withVideo = it; if (it) preferSpeaker = true })
                }
                Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.SpaceBetween) {
                    Text("Speakerphone", fontSize = 14.sp)
                    Switch(checked = preferSpeaker, onCheckedChange = { preferSpeaker = it })
                }
                if (showWaitingToggle) {
                    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.SpaceBetween) {
                        Column(Modifier.weight(1f).padding(end = 8.dp)) {
                            Text("Guest waiting room", fontSize = 14.sp)
                            Text("Approve external guests before they enter", fontSize = 11.5.sp, color = Theme.muted)
                        }
                        Switch(checked = waitingRoom, onCheckedChange = { waitingRoom = it })
                    }
                }
                if (isLocked) {
                    Text("This call is locked by the host.", color = CallRed, fontSize = 13.sp, fontWeight = FontWeight.Medium)
                }
            }
        },
        confirmButton = {
            Button(
                enabled = !busy && !isLocked,
                onClick = { onConfirm(withVideo, startMuted, preferSpeaker, waitingRoom) },
            ) {
                Text(if (target is CallGreenRoomTarget.Start) "Start call" else "Join call")
            }
        },
        dismissButton = { TextButton(onClick = onDismiss) { Text("Cancel") } },
    )
}

@Composable
private fun GuestCallLobbyDialog(
    token: String,
    lobby: PublicCallSession?,
    loading: Boolean,
    busy: Boolean,
    defaultName: String,
    onDismiss: () -> Unit,
    onJoin: (name: String, withVideo: Boolean, startMuted: Boolean) -> Unit,
) {
    var guestName by remember(token) { mutableStateOf(defaultName) }
    var startMuted by remember(token) { mutableStateOf(false) }
    AlertDialog(
        onDismissRequest = onDismiss,
        title = {
            Text(
                if (lobby != null) "${lobby.hostName}’s ${lobby.kind} call" else "Opening call…",
                fontSize = 18.sp,
                fontWeight = FontWeight.SemiBold,
            )
        },
        text = {
            if (loading || lobby == null) {
                Text("Connecting to call invite…", color = Theme.muted, fontSize = 14.sp)
            } else {
                Column(Modifier.verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    val count = lobby.joinedCount ?: lobby.participants.count { it.state == "joined" }
                    Text(
                        buildString {
                            append(
                                if (count > 0) "$count ${if (count == 1) "person" else "people"} in the call right now."
                                else "Ready to join this call.",
                            )
                            if (lobby.waitingRoom) append(" Host approval required.")
                        },
                        fontSize = 13.5.sp,
                        color = Theme.muted,
                    )
                    OutlinedTextField(
                        value = guestName,
                        onValueChange = { guestName = it.take(40) },
                        label = { Text("Your name") },
                        singleLine = true,
                        modifier = Modifier.fillMaxWidth(),
                    )
                    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.SpaceBetween) {
                        Text("Join muted", fontSize = 14.sp)
                        Switch(checked = startMuted, onCheckedChange = { startMuted = it })
                    }
                    if (lobby.locked) {
                        Text("This call is locked by the host.", color = CallRed, fontSize = 13.sp, fontWeight = FontWeight.Medium)
                    }
                }
            }
        },
        confirmButton = {
            if (lobby != null) {
                val blocked = busy || lobby.locked
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    OutlinedButton(enabled = !blocked, onClick = { onJoin(guestName, false, startMuted) }) {
                        Text(if (lobby.waitingRoom) "Ask (Audio)" else "Audio")
                    }
                    Button(enabled = !blocked, onClick = { onJoin(guestName, true, startMuted) }) {
                        Text(if (lobby.waitingRoom) "Ask to join" else "Join video")
                    }
                }
            }
        },
        dismissButton = { TextButton(onClick = onDismiss) { Text("Cancel") } },
    )
}

@Composable
private fun MinimizedCallBar(
    title: String,
    subtitle: String,
    muted: Boolean,
    speaking: Boolean = false,
    onExpand: () -> Unit,
    onToggleMute: () -> Unit,
    onLeave: () -> Unit,
) {
    Box(Modifier.fillMaxSize().padding(bottom = 84.dp, start = 14.dp, end = 14.dp), contentAlignment = Alignment.BottomCenter) {
        Row(
            Modifier
                .widthIn(max = 420.dp)
                .fillMaxWidth()
                .clip(RoundedCornerShape(999.dp))
                .background(CallStageBg)
                .border(1.dp, CallGreen.copy(alpha = 0.55f), RoundedCornerShape(999.dp))
                .clickable(onClick = onExpand)
                .padding(horizontal = 14.dp, vertical = 10.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Box(Modifier.size(8.dp).clip(CircleShape).background(CallGreen))
            Column(Modifier.weight(1f)) {
                Text(title, color = Color.White, fontSize = 13.5.sp, fontWeight = FontWeight.SemiBold, maxLines = 1, overflow = TextOverflow.Ellipsis)
                Text(subtitle, color = Color.White.copy(alpha = 0.72f), fontSize = 11.5.sp)
            }
            IconButton(
                onClick = onToggleMute,
                modifier = Modifier
                    .size(34.dp)
                    .then(
                        if (!muted && speaking) Modifier.border(2.dp, CallGreen, CircleShape)
                        else Modifier
                    ),
            ) {
                Icon(
                    if (muted) Icons.Outlined.MicOff else Icons.Outlined.Mic,
                    "Toggle mute",
                    tint = if (!muted && speaking) CallGreen else Color.White,
                )
            }
            Box(
                Modifier.size(34.dp).clip(CircleShape).background(CallRed).clickable(onClick = onLeave),
                contentAlignment = Alignment.Center,
            ) { Icon(Icons.Outlined.CallEnd, "End call", Modifier.size(18.dp), tint = Color.White) }
        }
    }
}
