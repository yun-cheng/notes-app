import NotesKit
import SwiftUI
#if os(iOS)
import AVKit
#endif

#if os(macOS)
import AppKit
#else
import UIKit
#endif

/// Structured call-log bubble for live app calls and imported/linked Telegram calls.
struct CallBubbleView: View {
    @Environment(AppModel.self) private var model
    let card: Card
    let call: CallInfo
    let mine: Bool

    var body: some View {
        let info = Calls.presentation(call: call, outgoing: mine, callerName: card.author?.name)
        let vault = model.vault(card.vaultId)
        let canCallBack = !model.viewOnly && vault != nil && !model.lockedVaults.contains(card.vaultId) && vault?.isWithheld != true

        HStack(spacing: 10) {
            ZStack {
                Circle()
                    .fill(info.missed ? Theme.alert.opacity(0.16) : Theme.accentSoft)
                    .frame(width: 36, height: 36)
                Image(systemName: call.kind == .video ? "video.fill" : (info.missed ? "phone.arrow.down.left" : "phone.fill"))
                    .font(.system(size: 15, weight: .semibold))
                    .foregroundStyle(info.missed ? Theme.alert : Theme.accent)
            }

            VStack(alignment: .leading, spacing: 2) {
                Text(info.title)
                    .font(.callout.weight(.semibold))
                    .foregroundStyle(info.missed ? Theme.alert : Theme.text)
                if !info.subtitle.isEmpty {
                    Text(info.subtitle)
                        .font(.caption)
                        .foregroundStyle(Theme.muted)
                }
            }

            Spacer(minLength: 8)

            if canCallBack, let vault {
                Button {
                    Task { await model.calls.startCall(in: vault, kind: call.kind, model: model) }
                } label: {
                    Image(systemName: call.kind == .video ? "video" : "phone")
                        .font(.system(size: 13, weight: .semibold))
                        .foregroundStyle(Theme.accent)
                        .frame(width: 30, height: 30)
                        .background(Circle().fill(Theme.accentSoft))
                }
                .buttonStyle(.plain)
                .help("Call back")
                .accessibilityLabel("Call back")
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 9)
        .frame(minWidth: 210, maxWidth: 300)
    }
}

/// Live banner at the top of a space when a voice/video call or drop-in voice room is currently in progress.
struct SpaceCallBanner: View {
    @Environment(AppModel.self) private var model
    let call: CallSession

    var body: some View {
        let count = call.joinedParticipants.count
        let alreadyInThis = model.calls.currentCall?.id == call.id
        let isRoom = call.dropIn == true
        let roomTitle = call.roomName ?? "Voice Room"
        HStack(spacing: 10) {
            Image(systemName: isRoom ? "speaker.wave.2.fill" : (call.kind == .video ? "video.fill" : "phone.fill"))
                .font(.callout)
                .foregroundStyle(.white)
                .frame(width: 28, height: 28)
                .background(Circle().fill(Color.green))
            VStack(alignment: .leading, spacing: 1) {
                Text(isRoom ? roomTitle : (call.kind == .video ? "Video call in progress" : "Voice call in progress"))
                    .font(.callout.weight(.semibold))
                    .foregroundStyle(Theme.text)
                Text(
                    isRoom
                        ? "\(count) \(count == 1 ? "person" : "people") hanging out"
                        : "\(count) \(count == 1 ? "person" : "people") in call"
                )
                    .font(.caption)
                    .foregroundStyle(Theme.muted)
            }
            Spacer(minLength: 8)
            let isLockedForMe = call.locked == true && call.createdBy != model.accountId && !(call.coHosts?.contains(model.accountId) == true)
            if !alreadyInThis && isLockedForMe {
                Label("Locked", systemImage: "lock.fill")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(.orange)
            } else {
                if !alreadyInThis {
                    Button("Preview") {
                        model.calls.openGreenRoom(.join(call: call, initialVideo: !isRoom && call.kind == .video))
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                }
                Button(alreadyInThis ? "Return" : (isRoom ? "Drop in" : "Join")) {
                    if alreadyInThis {
                        model.calls.minimized = false
                    } else {
                        Task { await model.calls.joinCall(call, video: !isRoom && call.kind == .video, model: model) }
                    }
                }
                .buttonStyle(.borderedProminent)
                .tint(.green)
                .controlSize(.small)
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 8)
        .background(Theme.surface)
        .overlay(alignment: .bottom) { Divider() }
    }
}

/// Floating incoming call banner displayed at the top of the app window.
struct IncomingCallBanner: View {
    @Environment(AppModel.self) private var model
    let call: CallSession

    private var lockedVaultDisplay: (hideIdentity: Bool, vaultName: String) {
        let vault = model.vault(call.vaultId)
        let isLocked = model.lockedVaults.contains(call.vaultId)
        guard isLocked, let vault else { return (false, call.vaultName) }
        let d = vault.resolveLockedDisplay(locked: true)
        return (vault.hidden || d.isDisguised, d.name)
    }

    private var subtitle: String {
        let mode = call.mode == .group ? "group " : ""
        let kind = call.kind == .video ? "video" : "voice"
        let info = lockedVaultDisplay
        if info.hideIdentity {
            return "Incoming \(mode)\(kind) call"
        }
        return "Incoming \(mode)\(kind) call · \(info.vaultName)"
    }

    var body: some View {
        let info = lockedVaultDisplay
        let callerTitle = info.hideIdentity ? info.vaultName : call.creatorName
        HStack(spacing: 12) {
            PersonAvatar(id: info.hideIdentity ? call.id : call.createdBy, name: callerTitle, picture: info.hideIdentity ? nil : call.creatorPicture, size: 40)
            VStack(alignment: .leading, spacing: 2) {
                Text(callerTitle)
                    .font(.callout.weight(.semibold))
                    .foregroundStyle(Theme.text)
                    .lineLimit(1)
                Text(subtitle)
                    .font(.caption)
                    .foregroundStyle(Theme.muted)
                    .lineLimit(1)
            }
            Spacer(minLength: 8)
            Button {
                model.calls.openGreenRoom(.join(call: call, initialVideo: call.kind == .video))
            } label: {
                Image(systemName: "slider.horizontal.3")
                    .foregroundStyle(Theme.text)
                    .frame(width: 32, height: 32)
                    .background(Circle().fill(Theme.sunken))
            }
            .buttonStyle(.plain)
            .help("Preview mic and camera")
            .accessibilityLabel("Preview mic and camera")

            Button {
                Task { await model.calls.declineCall(call, model: model) }
            } label: {
                Image(systemName: "phone.down.fill")
                    .foregroundStyle(.white)
                    .frame(width: 34, height: 34)
                    .background(Circle().fill(Theme.alert))
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Decline call")

            Button {
                Task { await model.calls.joinCall(call, video: call.kind == .video, model: model) }
            } label: {
                Image(systemName: call.kind == .video ? "video.fill" : "phone.fill")
                    .foregroundStyle(.white)
                    .frame(width: 34, height: 34)
                    .background(Circle().fill(Color.green))
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Answer call")
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 10)
        .background(RoundedRectangle(cornerRadius: 16).fill(Theme.raised).shadow(color: .black.opacity(0.22), radius: 14, y: 6))
        .overlay(RoundedRectangle(cornerRadius: 16).stroke(Theme.line))
        .padding(.horizontal, 16)
        .padding(.top, 12)
        .frame(maxWidth: 460)
    }
}

/// Floating compact Picture-in-Picture pill shown when an active call is minimized.
struct CallPipBar: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        HStack(spacing: 12) {
            Circle().fill(Color.green).frame(width: 8, height: 8)
            VStack(alignment: .leading, spacing: 1) {
                Text(model.calls.displayTitle).font(.caption.weight(.semibold)).foregroundStyle(Theme.text).lineLimit(1)
                Text(Calls.formatTimer(model.calls.elapsedSeconds)).font(.caption2.monospacedDigit()).foregroundStyle(Theme.muted)
            }
            Spacer(minLength: 4)
            Button { model.calls.toggleMute(model: model) } label: {
                Image(systemName: model.calls.muted ? "mic.slash.fill" : "mic.fill")
                    .font(.caption)
                    .foregroundStyle(model.calls.muted ? Theme.alert : Theme.text)
                    .frame(width: 28, height: 28)
                    .background(Circle().fill(Theme.sunken))
            }
            .buttonStyle(.plain)
            .accessibilityLabel(model.calls.muted ? "Unmute" : "Mute")
            Button { model.calls.minimized = false } label: {
                Image(systemName: "arrow.up.left.and.arrow.down.right")
                    .font(.caption)
                    .foregroundStyle(Theme.text)
                    .frame(width: 28, height: 28)
                    .background(Circle().fill(Theme.sunken))
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Expand call")
            Button { Task { await model.calls.leaveCall(model: model) } } label: {
                Image(systemName: "phone.down.fill")
                    .font(.caption)
                    .foregroundStyle(.white)
                    .frame(width: 28, height: 28)
                    .background(Circle().fill(Theme.alert))
            }
            .buttonStyle(.plain)
            .accessibilityLabel("End call")
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .background(Capsule().fill(Theme.raised).shadow(color: .black.opacity(0.22), radius: 12, y: 4))
        .overlay(Capsule().stroke(Theme.line))
        .frame(maxWidth: 320)
        .onTapGesture { model.calls.minimized = false }
    }
}

/// Full-screen / modal Call Stage showing participant video grid, 4-emoji DTLS-SRTP E2EE verification,
/// local camera preview, and Mute / Video / Flip / Speaker / Invite Link / Minimize / End controls.
struct CallStageView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.openURL) private var openURL

    private struct PeerTile: Identifiable {
        let id: String
        let userId: String
        let name: String
        let picture: String?
        let muted: Bool
        let deafened: Bool
        let video: Bool
        let screen: Bool
        let isGuest: Bool
        let roleLabel: String?
        let isCoHost: Bool
    }

    @State private var volumePopoverPeerId: String?
    @State private var pinnedPeerId: String?
    @State private var dismissedAutoSpotPeerId: String?
    @State private var showTranscriptSheet = false

    private var stageSubtitle: String {
        let state: CallSessionState = model.calls.currentCall?.state ?? model.calls.currentGuestCall?.session.state ?? .ringing
        if state == .ringing {
            if model.calls.currentCall?.inviteToken != nil {
                return "Waiting for others to join · \(Calls.formatTimer(model.calls.elapsedSeconds))"
            }
            return "Ringing…"
        }
        return Calls.formatTimer(model.calls.elapsedSeconds)
    }

    private var remoteTiles: [PeerTile] {
        let me = model.calls.localPeerId
        if let call = model.calls.currentCall {
            return call.joinedParticipants
                .filter { $0.peerId != me }
                .map { p in
                    let isPeerHost = p.userId == call.createdBy
                    let isPeerCoHost = call.coHosts?.contains(p.userId) == true
                    return PeerTile(
                        id: p.peerId,
                        userId: p.userId.isEmpty ? p.peerId : p.userId,
                        name: p.name,
                        picture: p.picture,
                        muted: p.muted,
                        deafened: p.deafened == true,
                        video: p.video,
                        screen: p.screen,
                        isGuest: p.isGuest == true,
                        roleLabel: isPeerHost ? "Host" : (isPeerCoHost ? "Co-host" : nil),
                        isCoHost: isPeerCoHost
                    )
                }
        }
        if let guest = model.calls.currentGuestCall {
            return guest.session.joinedParticipants
                .filter { $0.peerId != me }
                .map {
                    PeerTile(
                        id: $0.peerId,
                        userId: $0.peerId,
                        name: $0.name,
                        picture: $0.picture,
                        muted: $0.muted,
                        deafened: $0.deafened == true,
                        video: $0.video,
                        screen: $0.screen,
                        isGuest: $0.isGuest,
                        roleLabel: nil,
                        isCoHost: false
                    )
                }
        }
        return []
    }

    private var activeCallKey: String {
        model.calls.currentCall?.id ?? model.calls.currentGuestCall?.session.id ?? ""
    }

    private var activeScreenSharerId: String? {
        remoteTiles.first { $0.screen }?.id
    }

    var body: some View {
        ZStack {
            Color(red: 0.08, green: 0.09, blue: 0.12).ignoresSafeArea()
            if model.calls.guestWaiting, let guest = model.calls.currentGuestCall {
                VStack(spacing: 14) {
                    PersonAvatar(id: guest.session.id, name: guest.session.hostName, picture: guest.session.hostPicture, size: 76)
                    Text("Waiting to be admitted…")
                        .font(.title3.weight(.semibold))
                        .foregroundStyle(.white)
                    Text("\(guest.session.hostName) has been notified. You’ll connect automatically once approved.")
                        .font(.callout)
                        .foregroundStyle(.white.opacity(0.74))
                        .multilineTextAlignment(.center)
                        .padding(.horizontal, 24)
                    Button("Cancel") {
                        Task { await model.calls.leaveCall(model: model) }
                    }
                    .buttonStyle(.bordered)
                    .tint(.white)
                }
                .padding(24)
            } else {
                VStack(spacing: 14) {
                    topBar
                    if model.calls.screenOn {
                        Text("You’re sharing your screen")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(.white)
                            .padding(.horizontal, 12)
                            .padding(.vertical, 5)
                            .background(Capsule().fill(.green.opacity(0.32)))
                    }
                    if model.calls.statusNotice != nil || model.calls.engine.handoffNotice != nil || model.calls.engine.reconnecting {
                        HStack(spacing: 10) {
                            Text(model.calls.statusNotice ?? model.calls.engine.handoffNotice ?? "Connection unstable — reconnecting…")
                                .font(.caption)
                                .foregroundStyle(.white.opacity(0.92))
                            if model.calls.engine.reconnecting {
                                Button("Reconnect") {
                                    Task { await model.calls.reconnectCall() }
                                }
                                .font(.caption2.weight(.semibold))
                                .foregroundStyle(.white)
                                .padding(.horizontal, 9)
                                .padding(.vertical, 3)
                                .background(Capsule().fill(.black.opacity(0.36)))
                                .buttonStyle(.plain)
                            }
                        }
                        .padding(.horizontal, 12)
                        .padding(.vertical, 5)
                        .background(Capsule().fill(model.calls.engine.reconnecting ? Color.orange.opacity(0.28) : .white.opacity(0.14)))
                    }
                    if model.calls.isModerator(for: model), !model.calls.waitingParticipants.isEmpty {
                        waitingRoomBanner
                    }
                    if !model.calls.raisedHands.isEmpty {
                        raisedHandsBanner
                    }
                    participantsStage
                    if model.calls.captionsEnabled {
                        captionsPanel
                    }
                    controlBar
                }
                .padding(16)
            }
        }
        .sheet(isPresented: $showTranscriptSheet) {
            transcriptSheet
        }
        #if os(macOS)
        .frame(minWidth: 560, minHeight: 460)
        #endif
        .onChange(of: activeCallKey) { _, _ in
            pinnedPeerId = nil
            dismissedAutoSpotPeerId = nil
        }
        .onChange(of: activeScreenSharerId) { _, newId in
            if newId == nil || (dismissedAutoSpotPeerId != nil && dismissedAutoSpotPeerId != newId) {
                dismissedAutoSpotPeerId = nil
            }
        }
    }

    private var topBar: some View {
        HStack(spacing: 10) {
            VStack(alignment: .leading, spacing: 2) {
                Text(model.calls.displayTitle)
                    .font(.headline)
                    .foregroundStyle(.white)
                    .lineLimit(1)
                HStack(spacing: 6) {
                    Text(stageSubtitle)
                        .font(.caption.monospacedDigit())
                        .foregroundStyle(.white.opacity(0.75))
                    if model.calls.currentCall?.locked == true {
                        Label("Locked", systemImage: "lock.fill")
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(.orange)
                    }
                    if let quality = model.calls.engine.quality {
                        CallSignalBarsView(quality: quality)
                            .help("Connection: \(quality.rawValue)\(model.calls.engine.rttMs.map { " (\($0) ms)" } ?? "")")
                    }
                    CallMicLevelBarsView(level: model.calls.engine.localAudioLevel, muted: model.calls.muted)
                }
            }
            Spacer(minLength: 8)
            if model.calls.safetyEmojis.count == 4 {
                HStack(spacing: 4) {
                    Image(systemName: "lock.shield.fill").font(.caption2).foregroundStyle(.green)
                    Text(model.calls.safetyEmojis.joined()).font(.callout)
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 5)
                .background(Capsule().fill(.white.opacity(0.12)))
                .help("End-to-end encrypted (DTLS-SRTP). If the other person sees the same 4 emoji, your call is private.")
            }
            if model.isFeatureEnabled(FeatureFlags.meetings), model.calls.isModerator(for: model), let call = model.calls.currentCall {
                Menu {
                    Button {
                        Task { await model.calls.setRoomLocked(!(call.locked == true), model: model) }
                    } label: {
                        Label(
                            call.locked == true ? "Unlock Room" : "Lock Room",
                            systemImage: call.locked == true ? "lock.open" : "lock.fill"
                        )
                    }
                    Button {
                        Task { await model.calls.setWaitingRoom(!(call.waitingRoom == true), model: model) }
                    } label: {
                        Label(
                            call.waitingRoom == true ? "Disable Guest Waiting Room" : "Enable Guest Waiting Room",
                            systemImage: "person.badge.shield.checkmark"
                        )
                    }
                    Button {
                        Task { await model.calls.muteAllParticipants(model: model) }
                    } label: {
                        Label("Mute Everyone", systemImage: "mic.slash")
                    }
                    if !(call.inviteToken ?? "").isEmpty {
                        Divider()
                        Button(role: .destructive) {
                            Task { await model.calls.revokeInviteLink(model: model) }
                        } label: {
                            Label("Revoke Invite Link", systemImage: "link.badge.minus")
                        }
                    }
                } label: {
                    ZStack(alignment: .topTrailing) {
                        Image(systemName: "shield.lefthalf.filled")
                            .foregroundStyle((call.locked == true || call.waitingRoom == true) ? Color.orange : .white)
                            .frame(width: 32, height: 32)
                            .background(Circle().fill(.white.opacity(0.14)))
                        if !model.calls.waitingParticipants.isEmpty {
                            Circle()
                                .fill(Color.orange)
                                .frame(width: 9, height: 9)
                        }
                    }
                }
                .menuStyle(.borderlessButton)
                .help("Host controls")
                .accessibilityLabel("Host controls")
            }
            if let token = model.calls.currentCall?.inviteToken ?? model.calls.currentGuestCall?.token {
                Button {
                    openURL(Calls.inviteURL(site: model.api.site, token: token))
                } label: {
                    Image(systemName: "safari")
                        .foregroundStyle(.white)
                        .frame(width: 32, height: 32)
                        .background(Circle().fill(.white.opacity(0.14)))
                }
                .buttonStyle(.plain)
                .help("Open call in browser")
                .accessibilityLabel("Open call in browser")
            }
            #if os(iOS)
            AudioRoutePickerButton()
                .frame(width: 32, height: 32)
                .background(Circle().fill(.white.opacity(0.14)))
            #endif
            Button {
                model.calls.minimized = true
            } label: {
                Image(systemName: "arrow.down.right.and.arrow.up.left")
                    .foregroundStyle(.white)
                    .frame(width: 32, height: 32)
                    .background(Circle().fill(.white.opacity(0.14)))
            }
            .buttonStyle(.plain)
            .help("Minimize call")
            .accessibilityLabel("Minimize call")
        }
    }

    private var waitingRoomBanner: some View {
        let waiting = model.calls.waitingParticipants
        return VStack(alignment: .leading, spacing: 6) {
            HStack {
                Text(
                    waiting.count == 1
                        ? "\(waiting[0].name) wants to join"
                        : "\(waiting.count) guests waiting to join"
                )
                .font(.caption.weight(.semibold))
                .foregroundStyle(Color(red: 0.99, green: 0.95, blue: 0.78))
                Spacer()
                if waiting.count > 1 {
                    Button("Admit all") {
                        Task { await model.calls.admitAllGuests(model: model) }
                    }
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(.white)
                    .padding(.horizontal, 9)
                    .padding(.vertical, 3)
                    .background(Capsule().fill(Color.green))
                    .buttonStyle(.plain)
                }
            }
            ForEach(waiting) { wp in
                HStack(spacing: 8) {
                    Text(wp.name)
                        .font(.caption)
                        .foregroundStyle(.white)
                        .lineLimit(1)
                    Spacer()
                    Button("Deny") {
                        Task { await model.calls.denyGuest(peerId: wp.peerId, model: model) }
                    }
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(.white)
                    .padding(.horizontal, 9)
                    .padding(.vertical, 3)
                    .background(Capsule().fill(.white.opacity(0.18)))
                    .buttonStyle(.plain)
                    Button("Admit") {
                        Task { await model.calls.admitGuest(peerId: wp.peerId, model: model) }
                    }
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(.white)
                    .padding(.horizontal, 9)
                    .padding(.vertical, 3)
                    .background(Capsule().fill(Color.green))
                    .buttonStyle(.plain)
                }
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .background(
            RoundedRectangle(cornerRadius: 12)
                .fill(Color.orange.opacity(0.20))
                .overlay(RoundedRectangle(cornerRadius: 12).stroke(Color.orange.opacity(0.5), lineWidth: 1))
        )
    }

    private var raisedHandsBanner: some View {
        let orderedNames: [String] = model.calls.raisedHands
            .sorted { $0.value < $1.value }
            .map { pid, _ in
                if pid == model.calls.localPeerId { return "You" }
                return remoteTiles.first(where: { $0.id == pid })?.name ?? "Participant"
            }
        return HStack(spacing: 8) {
            Text("✋").font(.caption)
            Text(orderedNames.joined(separator: ", "))
                .font(.caption.weight(.semibold))
                .foregroundStyle(Color(red: 0.99, green: 0.90, blue: 0.54))
                .lineLimit(1)
            if model.calls.isHandRaised {
                Button("Lower") {
                    model.calls.toggleRaiseHand()
                }
                .font(.caption2.weight(.semibold))
                .foregroundStyle(.white)
                .padding(.horizontal, 8)
                .padding(.vertical, 2)
                .background(Capsule().fill(.black.opacity(0.32)))
                .buttonStyle(.plain)
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 5)
        .background(
            Capsule()
                .fill(Color.orange.opacity(0.24))
                .overlay(Capsule().stroke(Color.orange.opacity(0.55), lineWidth: 1))
        )
    }

    private var participantsStage: some View {
        ZStack(alignment: .bottomTrailing) {
            let localSpeaking = model.calls.engine.speakingPeers.contains(model.calls.localPeerId)
            if remoteTiles.isEmpty {
                VStack(spacing: 14) {
                    PersonAvatar(
                        id: model.calls.currentCall?.id ?? model.calls.currentGuestCall?.session.id ?? "call",
                        name: model.calls.displayTitle,
                        picture: model.calls.currentCall?.creatorPicture ?? model.calls.currentGuestCall?.session.hostPicture,
                        size: 84
                    )
                    .padding(4)
                    .overlay(Circle().stroke(localSpeaking ? Color.green : Color.clear, lineWidth: 3))
                    Text(
                        model.calls.currentCall?.dropIn == true
                            ? "Anyone in this space can drop in anytime"
                            : (model.calls.currentCall?.inviteToken != nil ? "Share the call link to invite anyone" : "Waiting for answer…")
                    )
                        .font(.callout)
                        .foregroundStyle(.white.opacity(0.75))
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                let screenSharer = remoteTiles.first { $0.screen }
                let spotlightPeer = remoteTiles.first { $0.id == pinnedPeerId }
                    ?? ((screenSharer != nil && screenSharer?.id != dismissedAutoSpotPeerId) ? screenSharer : nil)
                if let spot = spotlightPeer {
                    let others = remoteTiles.filter { $0.id != spot.id }
                    VStack(spacing: 10) {
                        remotePeerTileView(spot, isPinned: true, compact: false)
                            .frame(maxWidth: .infinity, maxHeight: .infinity)
                        if !others.isEmpty {
                            ScrollView(.horizontal, showsIndicators: false) {
                                HStack(spacing: 8) {
                                    ForEach(others) { peer in
                                        remotePeerTileView(peer, isPinned: false, compact: true)
                                            .frame(width: 128, height: 96)
                                    }
                                }
                            }
                            .frame(height: 100)
                        }
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                } else {
                    let cols = remoteTiles.count <= 1
                        ? [GridItem(.flexible())]
                        : [GridItem(.flexible(), spacing: 10), GridItem(.flexible(), spacing: 10)]
                    LazyVGrid(columns: cols, spacing: 10) {
                        ForEach(remoteTiles) { peer in
                            remotePeerTileView(peer, isPinned: false, compact: false)
                                .frame(minHeight: remoteTiles.count == 1 ? 280 : 180)
                        }
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                }
            }

            if model.calls.videoOn, let localTrack = model.calls.engine.localVideoTrack {
                ZStack(alignment: .topTrailing) {
                    WebRtcVideoView(track: localTrack, mirrored: true)
                        .frame(width: 112, height: 152)
                        .clipShape(RoundedRectangle(cornerRadius: 12))
                        .overlay(
                            RoundedRectangle(cornerRadius: 12)
                                .stroke(localSpeaking ? Color.green : .white.opacity(0.35), lineWidth: localSpeaking ? 2.5 : 1)
                        )
                    if !model.calls.screenOn {
                        Button {
                            model.calls.switchCamera()
                        } label: {
                            Image(systemName: "arrow.triangle.2.circlepath.camera")
                                .font(.caption2.weight(.bold))
                                .foregroundStyle(.white)
                                .frame(width: 24, height: 24)
                                .background(Circle().fill(.black.opacity(0.55)))
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel("Flip camera")
                        .padding(5)
                    }
                }
                .overlay(alignment: .topLeading) {
                    if model.calls.isHandRaised {
                        Text("✋")
                            .font(.caption2)
                            .frame(width: 22, height: 22)
                            .background(Circle().fill(Color.orange))
                            .padding(5)
                    }
                }
                .shadow(radius: 8)
                .padding(10)
            }

            if !model.calls.floatingReactions.isEmpty {
                FloatingReactionsLayerView(reactions: model.calls.floatingReactions)
                    .allowsHitTesting(false)
            }
        }
    }

    @ViewBuilder
    private func remotePeerTileView(_ peer: PeerTile, isPinned: Bool, compact: Bool) -> some View {
        let speaking = model.calls.engine.speakingPeers.contains(peer.id)
        let corner: CGFloat = compact ? 12 : 16
        ZStack(alignment: .bottomLeading) {
            RoundedRectangle(cornerRadius: corner)
                .fill(peer.screen ? Color.black : .white.opacity(0.08))
            if let track = model.calls.engine.remoteVideoTracks[peer.id], peer.video || peer.screen {
                WebRtcVideoView(track: track, fit: peer.screen)
                    .clipShape(RoundedRectangle(cornerRadius: corner))
            } else {
                PersonAvatar(id: peer.id, name: peer.name, picture: peer.picture, size: compact ? 40 : 68)
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            }
            HStack(spacing: 5) {
                Text(peer.name)
                    .font(compact ? .caption2.weight(.semibold) : .caption.weight(.semibold))
                    .foregroundStyle(.white)
                    .lineLimit(1)
                if let role = peer.roleLabel {
                    Text(role)
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(Color(red: 0.65, green: 0.95, blue: 0.82))
                        .padding(.horizontal, 6)
                        .padding(.vertical, 1)
                        .background(Capsule().fill(Color.green.opacity(0.28)))
                }
                if peer.screen {
                    Text("Screen")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(.white)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 1)
                        .background(Capsule().fill(.green))
                }
                if peer.deafened {
                    Image(systemName: "speaker.slash.fill").font(.caption2).foregroundStyle(.red)
                }
                if peer.muted {
                    Image(systemName: "mic.slash.fill").font(.caption2).foregroundStyle(.red)
                } else if speaking {
                    Image(systemName: "mic.fill").font(.caption2).foregroundStyle(.green)
                }
            }
            .padding(.horizontal, compact ? 6 : 8)
            .padding(.vertical, compact ? 2 : 4)
            .background(Capsule().fill(.black.opacity(0.55)))
            .padding(compact ? 6 : 10)

            VStack {
                HStack(spacing: 6) {
                    if model.calls.raisedHands[peer.id] != nil {
                        Text("✋")
                            .font(compact ? .caption2 : .caption)
                            .frame(width: compact ? 22 : 28, height: compact ? 22 : 28)
                            .background(Circle().fill(Color.orange))
                            .accessibilityLabel("\(peer.name) raised hand")
                    }
                    Spacer()
                    if remoteTiles.count > 1 || pinnedPeerId == peer.id {
                        Button {
                            if isPinned {
                                pinnedPeerId = nil
                                if remoteTiles.first(where: { $0.screen })?.id == peer.id {
                                    dismissedAutoSpotPeerId = peer.id
                                }
                            } else {
                                pinnedPeerId = peer.id
                                dismissedAutoSpotPeerId = nil
                            }
                        } label: {
                            Image(systemName: isPinned ? "pin.slash.fill" : "pin.fill")
                                .font(.caption2.weight(.bold))
                                .foregroundStyle(.white)
                                .frame(width: compact ? 22 : 26, height: compact ? 22 : 26)
                                .background(Circle().fill(isPinned ? Color.green.opacity(0.8) : .black.opacity(0.55)))
                        }
                        .buttonStyle(.plain)
                        .help(isPinned ? "Unpin" : "Pin to spotlight")
                        .accessibilityLabel(isPinned ? "Unpin \(peer.name)" : "Pin \(peer.name)")
                    }
                    if !compact {
                        let currentVol = model.calls.peerVolumes[peer.userId] ?? 1.0
                        let isCustomVol = abs(currentVol - 1.0) > 0.02
                        Button {
                            volumePopoverPeerId = (volumePopoverPeerId == peer.id) ? nil : peer.id
                        } label: {
                            Image(systemName: currentVol < 0.02 ? "speaker.slash.fill" : "speaker.wave.2.fill")
                                .font(.caption.weight(.bold))
                                .foregroundStyle(.white)
                                .frame(width: 26, height: 26)
                                .background(Circle().fill(isCustomVol ? Color.green.opacity(0.75) : .black.opacity(0.55)))
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel("Volume for \(peer.name)")
                        .popover(
                            isPresented: Binding(
                                get: { volumePopoverPeerId == peer.id },
                                set: { if !$0 && volumePopoverPeerId == peer.id { volumePopoverPeerId = nil } }
                            )
                        ) {
                            let pct = Int((currentVol * 100.0).rounded())
                            VStack(alignment: .leading, spacing: 10) {
                                HStack {
                                    Text("\(peer.name) volume").font(.caption.weight(.semibold))
                                    Spacer()
                                    Text("\(pct)%").font(.caption.monospacedDigit())
                                }
                                Slider(
                                    value: Binding(
                                        get: { model.calls.peerVolumes[peer.userId] ?? 1.0 },
                                        set: { model.calls.setPeerVolume($0, userId: peer.userId, peerId: peer.id, persist: false) }
                                    ),
                                    in: 0.0...2.0,
                                    onEditingChanged: { editing in
                                        if !editing { model.calls.persistPeerVolumes() }
                                    }
                                )
                                if pct != 100 {
                                    Button("Reset to 100%") {
                                        model.calls.setPeerVolume(1.0, userId: peer.userId, peerId: peer.id, persist: true)
                                    }
                                    .font(.caption)
                                }
                            }
                            .padding(14)
                            .frame(width: 210)
                        }
                        if model.calls.isModerator(for: model) && model.isFeatureEnabled(FeatureFlags.meetings) {
                            if !peer.muted {
                                Button {
                                    Task { await model.calls.muteParticipant(peerId: peer.id, model: model) }
                                } label: {
                                    Image(systemName: "mic.slash")
                                        .font(.caption.weight(.bold))
                                        .foregroundStyle(.white)
                                        .frame(width: 26, height: 26)
                                        .background(Circle().fill(.black.opacity(0.55)))
                                }
                                .buttonStyle(.plain)
                                .accessibilityLabel("Mute \(peer.name)")
                            }
                            if model.calls.isHost(for: model), !peer.isGuest, peer.roleLabel != "Host" {
                                Button {
                                    Task { await model.calls.setCoHost(userId: peer.userId, coHost: !peer.isCoHost, model: model) }
                                } label: {
                                    Image(systemName: "shield.lefthalf.filled")
                                        .font(.caption.weight(.bold))
                                        .foregroundStyle(peer.isCoHost ? .green : .white)
                                        .frame(width: 26, height: 26)
                                        .background(Circle().fill(.black.opacity(0.55)))
                                }
                                .buttonStyle(.plain)
                                .accessibilityLabel(peer.isCoHost ? "Remove \(peer.name) as co-host" : "Make \(peer.name) co-host")
                            }
                            if model.calls.isHost(for: model) || peer.roleLabel != "Host" {
                                Button {
                                    Task { await model.calls.kickParticipant(peerId: peer.id, model: model) }
                                } label: {
                                    Image(systemName: "xmark")
                                        .font(.caption.weight(.bold))
                                        .foregroundStyle(.red)
                                        .frame(width: 26, height: 26)
                                        .background(Circle().fill(.black.opacity(0.55)))
                                }
                                .buttonStyle(.plain)
                                .accessibilityLabel("Remove \(peer.name)")
                            }
                        }
                    }
                }
                .padding(compact ? 5 : 8)
                Spacer()
            }
        }
        .overlay(
            RoundedRectangle(cornerRadius: corner)
                .stroke(speaking ? Color.green : Color.clear, lineWidth: 2.5)
        )
    }

    private var controlBar: some View {
        let localSpeaking = model.calls.engine.speakingPeers.contains(model.calls.localPeerId)
        let micLevel = model.calls.muted ? 0.0 : (localSpeaking ? max(model.calls.engine.localAudioLevel, 0.35) : model.calls.engine.localAudioLevel)
        let leaveLabel = model.calls.currentCall?.dropIn == true ? "Leave voice room" : "End call"
        #if os(iOS)
        let meetingsOn = model.isFeatureEnabled(FeatureFlags.meetings)
        let moreHasActive = (meetingsOn && (model.calls.captionsEnabled || model.calls.screenOn)) || model.calls.deafened || model.calls.isHandRaised
        return HStack(spacing: 14) {
            callControlButton(
                icon: model.calls.muted ? "mic.slash.fill" : "mic.fill",
                label: model.calls.muted ? "Unmute" : "Mute",
                active: model.calls.muted,
                speakingLevel: micLevel
            ) {
                model.calls.toggleMute(model: model)
            }

            callControlButton(
                icon: model.calls.videoOn ? "video.fill" : "video.slash.fill",
                label: model.calls.videoOn ? "Camera off" : "Camera on",
                active: model.calls.videoOn
            ) {
                model.calls.toggleVideo(model: model)
            }

            callControlButton(
                icon: model.calls.speakerOn ? "speaker.wave.3.fill" : "speaker.fill",
                label: model.calls.speakerOn ? "Speaker" : "Earpiece",
                active: model.calls.speakerOn
            ) {
                model.calls.toggleSpeaker()
            }

            Menu {
                Menu {
                    ForEach(CallController.reactionPalette, id: \.self) { emoji in
                        Button(emoji) {
                            model.calls.sendReaction(emoji)
                        }
                    }
                } label: {
                    Label("React", systemImage: "face.smiling")
                }
                Button {
                    model.calls.toggleRaiseHand()
                } label: {
                    Label(
                        model.calls.isHandRaised ? "Lower Hand" : "Raise Hand",
                        systemImage: model.calls.isHandRaised ? "hand.raised.fill" : "hand.raised"
                    )
                }
                Divider()
                if model.isFeatureEnabled(FeatureFlags.meetings) {
                    Button {
                        model.calls.toggleCaptions(model: model)
                    } label: {
                        Label(
                            model.calls.captionsEnabled ? "Captions On" : "Live Captions (CC)",
                            systemImage: model.calls.captionsEnabled ? "captions.bubble.fill" : "captions.bubble"
                        )
                    }
                    Button {
                        model.calls.toggleScreenShare(model: model)
                    } label: {
                        Label(
                            model.calls.screenOn ? "Stop Screen Share" : "Share Screen",
                            systemImage: model.calls.screenOn ? "rectangle.inset.filled.and.person.filled" : "rectangle.on.rectangle"
                        )
                    }
                }
                Button {
                    model.calls.toggleDeafen(model: model)
                } label: {
                    Label(
                        model.calls.deafened ? "Undeafen" : "Deafen",
                        systemImage: model.calls.deafened ? "speaker.slash.fill" : "headphones"
                    )
                }
                if model.calls.videoOn && !model.calls.screenOn {
                    Button {
                        model.calls.switchCamera()
                    } label: {
                        Label("Flip Camera", systemImage: "arrow.triangle.2.circlepath.camera")
                    }
                }
                if model.isFeatureEnabled(FeatureFlags.meetings), model.calls.currentCall != nil {
                    Button {
                        Task { await model.calls.createOrCopyInviteLink(model: model) }
                    } label: {
                        Label("Copy Invite Link", systemImage: "link.badge.plus")
                    }
                }
                Button {
                    Task { await model.calls.reconnectCall() }
                } label: {
                    Label("Reconnect Network", systemImage: "arrow.clockwise")
                }
            } label: {
                ZStack(alignment: .topTrailing) {
                    Image(systemName: "ellipsis")
                        .font(.body.weight(.semibold))
                        .foregroundStyle(.white)
                        .frame(width: 46, height: 46)
                        .background(Circle().fill(.white.opacity(0.16)))
                    if moreHasActive {
                        Circle()
                            .fill(.green)
                            .frame(width: 9, height: 9)
                            .padding(3)
                    }
                }
            }
            .accessibilityLabel("More call controls")

            Button {
                Task { await model.calls.leaveCall(model: model) }
            } label: {
                Image(systemName: "phone.down.fill")
                    .font(.title3)
                    .foregroundStyle(.white)
                    .frame(width: 56, height: 48)
                    .background(Capsule().fill(Theme.alert))
            }
            .buttonStyle(.plain)
            .help(leaveLabel)
            .accessibilityLabel(leaveLabel)
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 10)
        .background(Capsule().fill(.white.opacity(0.10)))
        #else
        return HStack(spacing: 14) {
            callControlButton(
                icon: model.calls.muted ? "mic.slash.fill" : "mic.fill",
                label: model.calls.muted ? "Unmute" : "Mute",
                active: model.calls.muted,
                speakingLevel: micLevel
            ) {
                model.calls.toggleMute(model: model)
            }

            callControlButton(
                icon: model.calls.deafened ? "speaker.slash.fill" : "headphones",
                label: model.calls.deafened ? "Undeafen" : "Deafen",
                active: model.calls.deafened
            ) {
                model.calls.toggleDeafen(model: model)
            }

            callControlButton(
                icon: model.calls.videoOn ? "video.fill" : "video.slash.fill",
                label: model.calls.videoOn ? "Camera off" : "Camera on",
                active: model.calls.videoOn
            ) {
                model.calls.toggleVideo(model: model)
            }

            if model.calls.videoOn && !model.calls.screenOn {
                callControlButton(icon: "arrow.triangle.2.circlepath.camera", label: "Flip", active: false) {
                    model.calls.switchCamera()
                }
            }

            if model.isFeatureEnabled(FeatureFlags.meetings) {
                callControlButton(
                    icon: model.calls.screenOn ? "rectangle.inset.filled.and.person.filled" : "rectangle.on.rectangle",
                    label: model.calls.screenOn ? "Stop share" : "Share",
                    active: model.calls.screenOn
                ) {
                    model.calls.toggleScreenShare(model: model)
                }

                callControlButton(
                    icon: model.calls.captionsEnabled ? "captions.bubble.fill" : "captions.bubble",
                    label: model.calls.captionsEnabled ? "Captions off" : "Live captions",
                    active: model.calls.captionsEnabled
                ) {
                    model.calls.toggleCaptions(model: model)
                }

                if model.calls.currentCall != nil {
                    callControlButton(icon: "link.badge.plus", label: "Invite", active: false) {
                        Task { await model.calls.createOrCopyInviteLink(model: model) }
                    }
                }
            }

            Menu {
                ForEach(CallController.reactionPalette, id: \.self) { emoji in
                    Button(emoji) {
                        model.calls.sendReaction(emoji)
                    }
                }
                Divider()
                Button {
                    model.calls.toggleRaiseHand()
                } label: {
                    Label(
                        model.calls.isHandRaised ? "Lower Hand" : "Raise Hand",
                        systemImage: model.calls.isHandRaised ? "hand.raised.fill" : "hand.raised"
                    )
                }
            } label: {
                VStack(spacing: 3) {
                    Image(systemName: model.calls.isHandRaised ? "hand.raised.fill" : "face.smiling")
                        .font(.body.weight(.semibold))
                        .foregroundStyle(model.calls.isHandRaised ? Color.orange : .white)
                        .frame(width: 44, height: 44)
                        .background(Circle().fill(model.calls.isHandRaised ? Color.orange.opacity(0.24) : .white.opacity(0.16)))
                    Text(model.calls.isHandRaised ? "Hand up" : "React")
                        .font(.caption2)
                        .foregroundStyle(.white.opacity(0.85))
                }
            }
            .menuStyle(.borderlessButton)
            .help("Send reaction or raise hand")
            .accessibilityLabel("Send reaction or raise hand")

            Button {
                Task { await model.calls.leaveCall(model: model) }
            } label: {
                Image(systemName: "phone.down.fill")
                    .font(.title3)
                    .foregroundStyle(.white)
                    .frame(width: 56, height: 48)
                    .background(Capsule().fill(Theme.alert))
            }
            .buttonStyle(.plain)
            .help(leaveLabel)
            .accessibilityLabel(leaveLabel)
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 10)
        .background(Capsule().fill(.white.opacity(0.10)))
        #endif
    }

    private static let captionLanguages: [(code: String, label: String)] = [
        ("", "Original"),
        ("en", "English"),
        ("zh", "中文 (简体)"),
        ("zh-Hant", "中文 (繁體)"),
        ("ja", "日本語"),
        ("ko", "한국어"),
        ("es", "Español"),
        ("fr", "Français"),
        ("de", "Deutsch"),
        ("pt", "Português"),
        ("it", "Italiano"),
        ("ru", "Русский"),
        ("hi", "हिन्दी"),
        ("ar", "العربية"),
    ]

    private var captionsPanel: some View {
        let spokenLabel = Self.captionLanguages.first(where: { $0.code == model.calls.captionSpokenLang })
            .map { $0.code.isEmpty ? "Auto" : $0.label } ?? "Auto"
        let currentLabel = Self.captionLanguages.first(where: { $0.code == model.calls.captionTranslateTo })?.label ?? "Original"
        let recent = Array(model.calls.captions.suffix(3))
        let finalCount = model.calls.captions.filter(\.final).count
        return VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 6) {
                Text("CC")
                    .font(.caption2.weight(.bold))
                    .foregroundStyle(.green)
                    .padding(.horizontal, 6)
                    .padding(.vertical, 2)
                    .background(Capsule().fill(.green.opacity(0.22)))
                Menu {
                    ForEach(Self.captionLanguages, id: \.code) { opt in
                        let title = opt.code.isEmpty ? "Auto-detect" : opt.label
                        Button {
                            model.calls.setCaptionSpokenLang(opt.code, model: model)
                        } label: {
                            if opt.code == model.calls.captionSpokenLang {
                                Label(title, systemImage: "checkmark")
                            } else {
                                Text(title)
                            }
                        }
                    }
                } label: {
                    HStack(spacing: 3) {
                        Image(systemName: "mic.fill")
                        Text(spokenLabel).lineLimit(1)
                    }
                    .font(.caption2.weight(.medium))
                    .foregroundStyle(.white)
                    .padding(.horizontal, 7)
                    .padding(.vertical, 3)
                    .background(Capsule().fill(.white.opacity(0.14)))
                }
                #if os(macOS)
                .menuStyle(.borderlessButton)
                #endif
                Menu {
                    ForEach(Self.captionLanguages, id: \.code) { opt in
                        Button {
                            model.calls.setCaptionTranslateTo(opt.code, model: model)
                        } label: {
                            if opt.code == model.calls.captionTranslateTo {
                                Label(opt.label, systemImage: "checkmark")
                            } else {
                                Text(opt.label)
                            }
                        }
                    }
                } label: {
                    HStack(spacing: 3) {
                        Image(systemName: "globe")
                        Text(model.calls.captionTranslateTo.isEmpty ? "Original" : "→ \(currentLabel)").lineLimit(1)
                    }
                    .font(.caption2.weight(.medium))
                    .foregroundStyle(.white)
                    .padding(.horizontal, 7)
                    .padding(.vertical, 3)
                    .background(Capsule().fill(.white.opacity(0.14)))
                }
                #if os(macOS)
                .menuStyle(.borderlessButton)
                #endif
                Spacer()
                Button {
                    showTranscriptSheet = true
                } label: {
                    Text(finalCount > 0 ? "Log (\(finalCount))" : "Log")
                        .font(.caption2.weight(.medium))
                        .foregroundStyle(.white.opacity(0.88))
                        .padding(.horizontal, 7)
                        .padding(.vertical, 3)
                        .background(Capsule().fill(.white.opacity(0.12)))
                }
                .buttonStyle(.plain)
            }
            if let notice = model.calls.captionNotice {
                Text(notice)
                    .font(.caption2)
                    .foregroundStyle(.yellow)
            }
            if recent.isEmpty {
                Text(model.calls.captionTranslateTo.isEmpty ? "Listening for live captions…" : "Listening… live translation ready")
                    .font(.caption)
                    .foregroundStyle(.white.opacity(0.65))
            } else {
                ForEach(recent) { line in
                    let hasTr = (line.translated?.isEmpty == false) && line.translated != line.text
                    VStack(alignment: .leading, spacing: 1) {
                        Text(line.isLocal ? "You" : line.speaker)
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(.green)
                        Text(hasTr ? (line.translated ?? line.text) : line.text)
                            .font(.callout.weight(.medium))
                            .foregroundStyle(.white.opacity(line.final ? 1.0 : 0.72))
                        if hasTr {
                            Text(line.text)
                                .font(.caption2)
                                .foregroundStyle(.white.opacity(0.62))
                        }
                    }
                }
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .frame(maxWidth: 640, alignment: .leading)
        .background(
            RoundedRectangle(cornerRadius: 14)
                .fill(.black.opacity(0.72))
                .overlay(RoundedRectangle(cornerRadius: 14).stroke(.white.opacity(0.14), lineWidth: 1))
        )
    }

    private var transcriptSheet: some View {
        let finals = model.calls.captions.filter { $0.final && !$0.text.isEmpty }
        return NavigationStack {
            Group {
                if finals.isEmpty {
                    ContentUnavailableView("No captions yet", systemImage: "captions.bubble", description: Text("Spoken captions will appear here during the call."))
                } else {
                    List(finals) { line in
                        let hasTr = (line.translated?.isEmpty == false) && line.translated != line.text
                        VStack(alignment: .leading, spacing: 3) {
                            Text(line.isLocal ? "You" : line.speaker)
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(.secondary)
                            Text(hasTr ? (line.translated ?? line.text) : line.text)
                                .font(.body)
                            if hasTr {
                                Text(line.text)
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                            }
                        }
                        .padding(.vertical, 2)
                    }
                }
            }
            .navigationTitle("Call Transcript")
            .toolbar {
                if !finals.isEmpty {
                    ToolbarItem(placement: .cancellationAction) {
                        Button("Copy") {
                            let text = model.calls.formattedTranscript()
                            #if os(macOS)
                            NSPasteboard.general.clearContents()
                            NSPasteboard.general.setString(text, forType: .string)
                            #else
                            UIPasteboard.general.string = text
                            #endif
                            model.say("Transcript copied")
                        }
                    }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { showTranscriptSheet = false }
                }
            }
        }
        #if os(macOS)
        .frame(minWidth: 380, minHeight: 420)
        #endif
    }

    private func callControlButton(
        icon: String,
        label: String,
        active: Bool,
        speakingLevel: Double = 0,
        action: @escaping () -> Void
    ) -> some View {
        let speaking = !active && speakingLevel > 0.05
        return Button(action: action) {
            Image(systemName: icon)
                .font(.body.weight(.semibold))
                .foregroundStyle(active ? Color.black : (speaking ? Color.green : Color.white))
                .frame(width: 46, height: 46)
                .background(
                    Circle().fill(active ? Color.white : (speaking ? Color.green.opacity(0.24) : Color.white.opacity(0.16)))
                )
                .overlay(
                    Circle().stroke(speaking ? Color.green : Color.clear, lineWidth: 2.2)
                )
        }
        .buttonStyle(.plain)
        .help(label)
        .accessibilityLabel(label)
    }
}

private struct CallMicLevelBarsView: View {
    let level: Double
    let muted: Bool

    var body: some View {
        if muted {
            Image(systemName: "mic.slash.fill")
                .font(.caption2)
                .foregroundStyle(.red.opacity(0.85))
                .accessibilityLabel("Microphone muted")
        } else {
            let clamped = min(max(level, 0), 1)
            let isLive = clamped > 0.05
            HStack(spacing: 2) {
                Image(systemName: "mic.fill")
                    .font(.system(size: 10))
                    .foregroundStyle(isLive ? Color.green : .white.opacity(0.55))
                ForEach([0.65, 1.0, 0.8], id: \.self) { weight in
                    RoundedRectangle(cornerRadius: 1)
                        .fill(isLive ? Color.green : .white.opacity(0.28))
                        .frame(width: 2.5, height: CGFloat(3.0 + clamped * weight * 8.0))
                }
            }
            .frame(height: 11)
            .accessibilityLabel(isLive ? "Speaking" : "Microphone active")
        }
    }
}

/// Guest lobby sheet opened via `/call/:token` deep link (supports joining natively OR opening in browser).
struct GuestCallSheet: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @Environment(\.openURL) private var openURL
    let token: String

    @State private var session: PublicCallSession?
    @State private var loading = true
    @State private var errorMessage: String?
    @State private var displayName = ""
    @State private var wantVideo = false
    @State private var startMuted = false
    @State private var joining = false

    var body: some View {
        NavigationStack {
            Group {
                if loading {
                    ProgressView("Loading call…")
                        .frame(maxWidth: .infinity, minHeight: 180)
                        .padding(16)
                } else if let errorMessage {
                    VStack(spacing: 10) {
                        Image(systemName: "phone.down.circle").font(.system(size: 38)).foregroundStyle(Theme.muted)
                        Text(errorMessage).font(.callout).foregroundStyle(Theme.muted).multilineTextAlignment(.center)
                    }
                    .padding()
                } else if let session {
                    if session.state == .ended {
                        VStack(spacing: 10) {
                            Image(systemName: "phone.down.circle").font(.system(size: 38)).foregroundStyle(Theme.muted)
                            Text("This call has ended.").font(.headline)
                        }
                        .padding()
                    } else {
                        Form {
                            Section {
                                VStack(spacing: 8) {
                                    PersonAvatar(id: session.id, name: session.hostName, picture: session.hostPicture, size: 64)
                                    Text("\(session.hostName)’s \(session.kind == .video ? "video" : "voice") call")
                                        .font(.title3.weight(.semibold))
                                    let n = session.joinedParticipants.count
                                    Text("\(n) \(n == 1 ? "person" : "people") currently in call")
                                        .font(.callout)
                                        .foregroundStyle(Theme.muted)
                                }
                                .frame(maxWidth: .infinity)
                                .padding(.vertical, 4)
                            }
                            .listRowBackground(Color.clear)

                            Section("Your name") {
                                TextField("Display name", text: $displayName)
                            }
                            Section("Join with") {
                                Toggle("Camera on", isOn: $wantVideo)
                                Toggle("Start muted", isOn: $startMuted)
                                if session.locked == true {
                                    Label("This call is locked by the host.", systemImage: "lock.fill")
                                        .font(.caption)
                                        .foregroundStyle(.red)
                                } else if session.waitingRoom == true {
                                    Label("Host approval required before joining.", systemImage: "person.badge.shield.checkmark")
                                        .font(.caption)
                                        .foregroundStyle(Theme.muted)
                                }
                            }
                            Section {
                                HStack(spacing: 12) {
                                    Button("Open in browser") {
                                        openURL(Calls.inviteURL(site: model.api.site, token: token))
                                        dismiss()
                                    }
                                    .buttonStyle(.bordered)

                                    Button {
                                        Task { await joinNow() }
                                    } label: {
                                        Label(
                                            joining ? "Joining…" : (session.waitingRoom == true ? "Ask to join" : "Join call"),
                                            systemImage: wantVideo ? "video.fill" : "phone.fill"
                                        )
                                    }
                                    .buttonStyle(.borderedProminent)
                                    .tint(.green)
                                    .disabled(joining || session.locked == true || displayName.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                                }
                                .frame(maxWidth: .infinity, alignment: .center)
                            }
                            .listRowBackground(Color.clear)
                        }
                        .formStyle(.grouped)
                        .scrollDismissesKeyboard(.interactively)
                    }
                }
            }
            .navigationTitle("Join call")
            #if os(iOS)
            .navigationBarTitleDisplayMode(.inline)
            #endif
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Close") { dismiss() }
                }
            }
        }
        #if os(macOS)
        .frame(minWidth: 400, minHeight: 420)
        #endif
        .task(id: token) {
            loading = true
            errorMessage = nil
            session = nil
            displayName = model.account?.name ?? "Guest"
            do {
                let res = try await model.api.fetchPublicCall(token: token)
                session = res.call
                wantVideo = res.call.kind == .video
            } catch {
                errorMessage = "This call link is invalid or has expired."
            }
            loading = false
        }
    }

    private func joinNow() async {
        let name = displayName.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !name.isEmpty else { return }
        joining = true
        defer { joining = false }
        do {
            try await model.calls.joinGuestCall(
                token: token,
                name: name,
                video: wantVideo,
                muted: startMuted,
                model: model
            )
            dismiss()
        } catch {
            errorMessage = error.localizedDescription
        }
    }
}

#if os(iOS)
/// Native iOS audio route picker (AirPods, Bluetooth headsets, Speaker, Earpiece).
private struct AudioRoutePickerButton: UIViewRepresentable {
    func makeUIView(context: Context) -> AVRoutePickerView {
        let view = AVRoutePickerView()
        view.tintColor = .white
        view.activeTintColor = UIColor(red: 0.36, green: 0.71, blue: 0.65, alpha: 1.0)
        view.prioritizesVideoDevices = false
        return view
    }

    func updateUIView(_ uiView: AVRoutePickerView, context: Context) {}
}
#endif

private struct CallSignalBarsView: View {
    let quality: WebRtcCallEngine.CallQuality

    private var activeCount: Int {
        switch quality {
        case .good: return 3
        case .fair: return 2
        case .poor: return 1
        }
    }

    private var activeColor: Color {
        switch quality {
        case .good: return .green
        case .fair: return .orange
        case .poor: return .red
        }
    }

    var body: some View {
        HStack(alignment: .bottom, spacing: 2) {
            ForEach(0..<3, id: \.self) { i in
                RoundedRectangle(cornerRadius: 1)
                    .fill(i < activeCount ? activeColor : Color.white.opacity(0.25))
                    .frame(width: 3, height: CGFloat(4 + i * 3))
            }
        }
        .accessibilityLabel("Connection quality: \(quality.rawValue)")
    }
}

private struct FloatingReactionsLayerView: View {
    let reactions: [CallReactionBurst]

    var body: some View {
        GeometryReader { geo in
            ZStack(alignment: .bottomLeading) {
                ForEach(reactions) { burst in
                    FloatingReactionPillView(burst: burst, stageWidth: geo.size.width)
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
    }
}

private struct FloatingReactionPillView: View {
    let burst: CallReactionBurst
    let stageWidth: CGFloat
    @State private var risen = false
    @State private var fading = false

    private var xOffset: CGFloat {
        let lane = CGFloat(abs(burst.id.hashValue) % 64) / 100.0
        let raw = stageWidth * (0.12 + lane)
        return min(max(12, raw), max(12, stageWidth - 110))
    }

    var body: some View {
        HStack(spacing: 5) {
            Text(burst.emoji).font(.title3)
            Text(burst.speaker)
                .font(.caption.weight(.semibold))
                .foregroundStyle(.white)
                .lineLimit(1)
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 5)
        .background(
            Capsule()
                .fill(Color.black.opacity(0.76))
                .overlay(Capsule().stroke(.white.opacity(0.18), lineWidth: 1))
        )
        .offset(x: xOffset, y: risen ? -210 : -16)
        .opacity(fading ? 0 : 1)
        .scaleEffect(risen ? 1.0 : 0.8)
        .onAppear {
            withAnimation(.easeOut(duration: 2.5)) {
                risen = true
            }
            withAnimation(.easeIn(duration: 0.65).delay(2.0)) {
                fading = true
            }
        }
    }
}

/// Pre-Call Green Room Lobby sheet for signed-in members (camera/mic mute/waiting-room check before entering).
struct CallGreenRoomSheet: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    let target: CallGreenRoomTarget

    @State private var wantVideo: Bool
    @State private var startMuted = false
    @State private var waitingRoom = false
    @State private var starting = false

    init(target: CallGreenRoomTarget) {
        self.target = target
        switch target {
        case .start(_, let kind):
            _wantVideo = State(initialValue: kind == .video)
        case .join(_, let initialVideo):
            _wantVideo = State(initialValue: initialVideo)
        }
    }

    private var titleText: String {
        switch target {
        case .start(let vault, _):
            let name = CallController.safeCallTitle(vaultId: vault.id, fallback: vault.name, model: model)
            return "Ready to call \(name)?"
        case .join(let call, _):
            let isLocked = model.lockedVaults.contains(call.vaultId)
            let name = (call.dropIn == true && !isLocked)
                ? (call.roomName ?? "Voice Room")
                : CallController.safeCallTitle(vaultId: call.vaultId, fallback: call.vaultName, model: model)
            return "Ready to join \(name)?"
        }
    }

    private var showWaitingToggle: Bool {
        if case .start = target { return true }
        return false
    }

    private var isLocked: Bool {
        if case .join(let call, _) = target { return call.locked == true }
        return false
    }

    var body: some View {
        NavigationStack {
            Form {
                Section("Pre-call check") {
                    Toggle("Camera on", isOn: $wantVideo)
                    Toggle("Start muted", isOn: $startMuted)
                    if showWaitingToggle {
                        Toggle("Guest waiting room (approve external guests)", isOn: $waitingRoom)
                    }
                    if isLocked {
                        Label("This call is locked by the host.", systemImage: "lock.fill")
                            .font(.caption)
                            .foregroundStyle(.red)
                    }
                }
                Section {
                    HStack {
                        Spacer()
                        Button {
                            guard !starting else { return }
                            starting = true
                            Task {
                                await model.calls.confirmGreenRoom(
                                    video: wantVideo,
                                    startMuted: startMuted,
                                    waitingRoom: waitingRoom,
                                    model: model
                                )
                                starting = false
                                dismiss()
                            }
                        } label: {
                            Label(
                                starting ? "Connecting…" : (showWaitingToggle ? "Start call" : "Join call"),
                                systemImage: wantVideo ? "video.fill" : "phone.fill"
                            )
                        }
                        .buttonStyle(.borderedProminent)
                        .tint(.green)
                        .disabled(starting || isLocked)
                        Spacer()
                    }
                }
                .listRowBackground(Color.clear)
            }
            .formStyle(.grouped)
            .navigationTitle(titleText)
            #if os(iOS)
            .navigationBarTitleDisplayMode(.inline)
            #endif
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") {
                        model.calls.closeGreenRoom()
                        dismiss()
                    }
                }
            }
        }
        #if os(macOS)
        .frame(minWidth: 380, minHeight: 300)
        #endif
    }
}
