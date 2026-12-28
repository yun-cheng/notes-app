import AVKit
import Foundation
import ImageIO
import NotesKit
import Observation
import SwiftUI

// MARK: - View-Once Store

/// Tracks view-once consumption per account with local UserDefaults persistence and an offline retry queue
/// so view-once entries are consumed immediately on open and cannot be re-opened even offline.
@MainActor
@Observable
final class ViewOnceStore {
    static let shared = ViewOnceStore()

    private(set) var revision = 0
    @ObservationIgnored private var accountId = ""
    @ObservationIgnored private var records: [String: ViewOnceRecord] = [:]
    @ObservationIgnored private var pendingSync: Set<String> = []

    func switchAccount(_ nextAccountId: String) {
        guard accountId != nextAccountId else { return }
        accountId = nextAccountId
        records.removeAll()
        pendingSync.removeAll()
        loadLocal()
        revision += 1
    }

    func clear() {
        accountId = ""
        records.removeAll()
        pendingSync.removeAll()
        revision += 1
    }

    func isViewedByMe(_ cardId: String) -> Bool {
        records[cardId]?.viewedAt != nil
    }

    func isViewedByOther(_ cardId: String) -> Bool {
        records[cardId]?.viewedByOther == true
    }

    /// Marks a view-once entry consumed immediately locally and syncs to the server (retrying on reconnect).
    func consume(_ cardId: String, model: AppModel) {
        let now = Int64(Date().timeIntervalSince1970 * 1000)
        let prev = records[cardId]
        if prev?.viewedAt == nil {
            records[cardId] = ViewOnceRecord(viewedAt: now, viewedByOther: prev?.viewedByOther == true)
            pendingSync.insert(cardId)
            saveLocal()
            revision += 1
        }
        Task { [weak self] in
            guard let self, model.account != nil else { return }
            await self.flushPending(api: model.api)
        }
    }

    func refresh(api: ServerAPI) async {
        let expected = accountId
        guard !expected.isEmpty else { return }
        await flushPending(api: api)
        guard accountId == expected else { return }
        guard let res = try? await api.viewOnceState(), accountId == expected else { return }
        var changed = false
        for (cid, rec) in res.viewed {
            let cur = records[cid]
            let merged = ViewOnceRecord(
                viewedAt: rec.viewedAt ?? cur?.viewedAt,
                viewedByOther: rec.viewedByOther || (cur?.viewedByOther == true)
            )
            if cur != merged {
                records[cid] = merged
                changed = true
            }
        }
        if changed {
            saveLocal()
            revision += 1
        }
    }

    private func flushPending(api: ServerAPI) async {
        let expected = accountId
        guard !expected.isEmpty, !pendingSync.isEmpty else { return }
        let ids = Array(pendingSync)
        for cid in ids {
            if let at = try? await api.markCardViewedOnce(cardId: cid) {
                guard accountId == expected else { return }
                pendingSync.remove(cid)
                let cur = records[cid]
                records[cid] = ViewOnceRecord(viewedAt: at, viewedByOther: cur?.viewedByOther == true)
            }
        }
        guard accountId == expected else { return }
        saveLocal()
        revision += 1
    }

    static func forget(accountId: String) {
        guard !accountId.isEmpty else { return }
        let defaults = UserDefaults.standard
        defaults.removeObject(forKey: AppBuild.kept("viewOnce.viewed.\(accountId)"))
        defaults.removeObject(forKey: AppBuild.kept("viewOnce.pending.\(accountId)"))
    }

    private func loadLocal() {
        guard !accountId.isEmpty else { return }
        let defaults = UserDefaults.standard
        let viewed = defaults.stringArray(forKey: AppBuild.kept("viewOnce.viewed.\(accountId)")) ?? []
        for raw in viewed {
            let parts = raw.split(separator: ":", maxSplits: 1)
            guard parts.count >= 1, !parts[0].isEmpty else { continue }
            let cid = String(parts[0])
            let at = parts.count > 1 ? (Int64(parts[1]) ?? 1) : 1
            records[cid] = ViewOnceRecord(viewedAt: at, viewedByOther: false)
        }
        let pending = defaults.stringArray(forKey: AppBuild.kept("viewOnce.pending.\(accountId)")) ?? []
        pendingSync = Set(pending)
    }

    private func saveLocal() {
        guard !accountId.isEmpty else { return }
        let defaults = UserDefaults.standard
        let viewed = records.compactMap { cid, rec -> String? in
            guard let at = rec.viewedAt else { return nil }
            return "\(cid):\(at)"
        }
        defaults.set(viewed, forKey: AppBuild.kept("viewOnce.viewed.\(accountId)"))
        defaults.set(Array(pendingSync), forKey: AppBuild.kept("viewOnce.pending.\(accountId)"))
    }
}

// MARK: - Live Location Tracker

/// Manages active live-location sharing sessions on macOS & iOS: refreshes coordinates every 20 seconds via
/// `LocationFetcher`, updates the entry in `Repository`, and auto-stops on expiry, manual Stop, vault lock, or sign-out.
@MainActor
@Observable
final class LiveLocationTracker {
    static let shared = LiveLocationTracker()

    struct Session {
        let sessionId: UUID
        let cardId: String
        let vaultId: String
        let expiresAt: Int64
        let task: Task<Void, Never>
    }

    @ObservationIgnored private var sessions: [String: Session] = [:]
    private(set) var activeCardIds: Set<String> = []

    func start(cardId: String, vaultId: String, expiresAt: Int64, model: AppModel) {
        sessions.removeValue(forKey: cardId)?.task.cancel()
        let sessionId = UUID()
        activeCardIds.insert(cardId)
        let task = Task { @MainActor [weak self] in
            defer {
                if let self, self.sessions[cardId]?.sessionId == sessionId {
                    self.sessions.removeValue(forKey: cardId)
                    self.activeCardIds.remove(cardId)
                }
            }
            while !Task.isCancelled {
                let now = Int64(Date().timeIntervalSince1970 * 1000)
                if now >= expiresAt {
                    await self?.markStopped(cardId: cardId, model: model)
                    break
                }
                try? await Task.sleep(for: .seconds(20))
                if Task.isCancelled { break }
                let tick = Int64(Date().timeIntervalSince1970 * 1000)
                if tick >= expiresAt {
                    await self?.markStopped(cardId: cardId, model: model)
                    break
                }
                guard let card = model.card(cardId),
                      !card.deleted,
                      !model.lockedVaults.contains(card.vaultId),
                      let live = card.liveLocation,
                      live.active else { break }
                guard let nextLoc = try? await LocationFetcher.shared.fetch(named: false) else { continue }
                let updatedLoc = CardLocation(lat: nextLoc.lat, lng: nextLoc.lng, label: card.location?.label)
                let updatedLive = LiveLocation(expiresAt: live.expiresAt, active: live.active, updatedAt: tick)
                _ = try? await model.repo.update(cardId, auto: true, undoable: false) { c in
                    c.location = updatedLoc
                    c.liveLocation = updatedLive
                }
                await model.refresh()
                model.sync?.schedule(after: 0.5)
            }
        }
        sessions[cardId] = Session(sessionId: sessionId, cardId: cardId, vaultId: vaultId, expiresAt: expiresAt, task: task)
    }

    func stop(cardId: String, model: AppModel) {
        sessions.removeValue(forKey: cardId)?.task.cancel()
        activeCardIds.remove(cardId)
        Task { [weak self] in
            await self?.markStopped(cardId: cardId, model: model)
        }
    }

    func stopForVaults(_ vaultIds: Set<String>) {
        guard !vaultIds.isEmpty else { return }
        let matching = sessions.values.filter { vaultIds.contains($0.vaultId) }.map(\.cardId)
        for cid in matching {
            sessions.removeValue(forKey: cid)?.task.cancel()
            activeCardIds.remove(cid)
        }
    }

    func stopAll() {
        for s in sessions.values { s.task.cancel() }
        sessions.removeAll()
        activeCardIds.removeAll()
    }

    private func markStopped(cardId: String, model: AppModel) async {
        guard let card = model.card(cardId),
              !card.deleted,
              !model.lockedVaults.contains(card.vaultId),
              let live = card.liveLocation,
              live.active else { return }
        let stoppedLive = LiveLocation(
            expiresAt: live.expiresAt,
            active: false,
            updatedAt: Int64(Date().timeIntervalSince1970 * 1000)
        )
        _ = try? await model.repo.update(cardId, auto: true, undoable: false) { c in
            c.liveLocation = stoppedLive
        }
        await model.refresh()
        model.sync?.schedule(after: 0.3)
    }
}

// MARK: - Disappearing Mark

/// Compact ticking hourglass badge shown in `BubbleMeta` when an entry has an expiration timer.
struct DisappearingMarkView: View {
    let expiresAt: Int64

    var body: some View {
        TimelineView(.periodic(from: .now, by: 5)) { context in
            let nowMs = Int64(context.date.timeIntervalSince1970 * 1000)
            let rem = max(Int64(0), expiresAt - nowMs)
            let urgent = rem <= 60_000
            HStack(spacing: 2) {
                Image(systemName: "hourglass")
                    .font(.system(size: 10))
                Text(Vault.ChatSettings.formatCountdown(rem))
                    .font(.system(size: 11))
                    .monospacedDigit()
            }
            .foregroundStyle(urgent ? Theme.alert : Theme.muted)
            .help("Disappears in \(Vault.ChatSettings.formatCountdown(rem))")
        }
    }
}

// MARK: - View-Once Bubble & Reveal Sheet

/// What a view-once entry shows, fetched before it counts as opened: from then on the server refuses its photos and
/// videos, so opening first would lose them unseen.
struct ViewOnceMedia: Identifiable {
    let id = UUID()
    var photos: [String: PlatformImage] = [:]
    var videos: [String: URL] = [:]

    /// Nil when any of it can't be fetched.
    @MainActor
    static func load(
        _ media: [Doc.Media],
        photo: @MainActor (String) async -> PlatformImage?,
        video: @MainActor (Doc.FileInfo) async -> URL?
    ) async -> ViewOnceMedia? {
        var loaded = ViewOnceMedia()
        for item in media {
            switch item {
            case .photo(let id):
                guard let image = await photo(id) else { return nil }
                loaded.photos[id] = image
            case .video(let file):
                guard let url = await video(file) else { return nil }
                loaded.videos[file.id] = url
            }
        }
        return Task.isCancelled ? nil : loaded
    }
}

/// Sealed pill for view-once entries: fetches what it holds, then counts as opened and shows it once in a sheet.
struct ViewOnceBubbleView: View {
    @Environment(AppModel.self) private var model
    let card: Card
    let mine: Bool
    let picked: Bool
    let picking: Bool
    let highlighted: Bool
    let onPick: () -> Void

    @State private var opening = false
    @State private var revealed: ViewOnceMedia?

    private func open() async {
        let media = Doc.media(card.content)
        let loaded = await ViewOnceMedia.load(
            media,
            photo: { await Attachments.shared.thumbnail($0, pixels: 1600, model: model) },
            video: { await Attachments.shared.fileURL($0.id, name: $0.name, model: model) }
        )
        // Gone from the screen, or its space locked or the account switched meanwhile: it hasn't been seen.
        guard !Task.isCancelled else { return }
        opening = false
        guard let now = model.card(card.id), !now.deleted, !model.lockedVaults.contains(now.vaultId) else { return }
        guard let loaded else {
            model.say("Couldn’t load media. Check your connection and try again.")
            return
        }
        // Before it's shown, so closing or crashing never allows a second look.
        ViewOnceStore.shared.consume(card.id, model: model)
        revealed = loaded
    }

    private var kindLabel: String {
        let media = Doc.media(card.content)
        if media.contains(where: { if case .video = $0 { return true }; return false }) {
            return "View-once video"
        }
        if !media.isEmpty { return "View-once photo" }
        if Doc.files(card.content).contains(where: \.isAudio) { return "View-once voice" }
        return "View-once message"
    }

    var body: some View {
        let store = ViewOnceStore.shared
        let _ = store.revision
        // Alone in a space, it's for oneself to open.
        let shared = (model.vault(card.vaultId)?.members ?? 1) > 1
        let isSender = shared && (card.author.map { Presence.isOwnAuthor($0.id, accountId: model.accountId, vault: model.vault(card.vaultId)) } ?? true)
        let viewedByMe = store.isViewedByMe(card.id)
        let viewedByOther = store.isViewedByOther(card.id)
        let consumed = !isSender && viewedByMe
        let canOpen = !isSender && !consumed
        let subtitle: String = {
            if isSender && viewedByOther { return "Opened" }
            if isSender { return "Sent · View once" }
            if consumed { return "Opened" }
            if opening { return "Loading…" }
            return "Tap to view once"
        }()

        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 10) {
                Image(systemName: (consumed || viewedByOther) ? "eye.slash" : "eye")
                    .font(.system(size: 16, weight: .semibold))
                    .foregroundStyle((consumed || viewedByOther) ? Theme.muted : Theme.accent)
                    .frame(width: 34, height: 34)
                    .background(Circle().fill((consumed || viewedByOther) ? Theme.sunken : Theme.accentSoft))
                VStack(alignment: .leading, spacing: 2) {
                    Text(kindLabel)
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(consumed ? Theme.muted : Theme.text)
                    Text(subtitle)
                        .font(.caption)
                        .foregroundStyle(canOpen ? Theme.accent : Theme.muted)
                }
            }
            HStack(spacing: 6) {
                Spacer(minLength: 0)
                if let exp = card.effectiveExpiresAt(chat: model.vault(card.vaultId)?.chat) {
                    DisappearingMarkView(expiresAt: exp)
                }
                Text(Date(ms: card.createdAt).formatted(date: .omitted, time: .shortened))
                    .font(.system(size: 11))
                    .foregroundStyle(Theme.muted)
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 10)
        .frame(minWidth: 190, maxWidth: 320, alignment: .leading)
        .background(RoundedRectangle(cornerRadius: 16).fill(picked ? Theme.accentSoft : (mine ? Theme.accent.opacity(0.10) : Theme.surface)))
        .overlay(RoundedRectangle(cornerRadius: 16).stroke(picked || highlighted ? Theme.accent : (mine ? Theme.accent.opacity(0.28) : Theme.line), lineWidth: picked || highlighted ? 2 : 1))
        .contentShape(Rectangle())
        .onTapGesture {
            if picking {
                onPick()
            } else if canOpen {
                opening = true
            } else if isSender {
                model.say("View-once entries can only be opened by recipients.")
            } else {
                model.say("This view-once message has already been opened.")
            }
        }
        .contextMenu {
            if model.canManage(card), !card.deleted {
                Button(role: .destructive) {
                    model.scrubAndDeleteCard(card.id)
                } label: {
                    Label("Delete", systemImage: "trash")
                }
            }
        }
        .task(id: opening) {
            if opening { await open() }
        }
        .onDisappear { opening = false }
        .sheet(item: $revealed) { ViewOnceRevealSheet(card: card, loaded: $0) }
    }
}

private struct ViewOnceRevealSheet: View {
    @Environment(\.dismiss) private var dismiss
    let card: Card
    let loaded: ViewOnceMedia

    var body: some View {
        let media = Doc.media(card.content)
        let files = Doc.files(card.content).filter { !$0.isVideo }
        let plain = Doc.plainText(card.content)
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    if !card.title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                        Text(card.title)
                            .font(.title3.weight(.semibold))
                            .foregroundStyle(Theme.text)
                    }
                    if !plain.isEmpty {
                        Text(plain)
                            .font(.body)
                            .foregroundStyle(Theme.text)
                    }
                    ForEach(media, id: \.id) { m in
                        switch m {
                        case .photo(let id):
                            if let image = loaded.photos[id] {
                                Image(platform: image)
                                    .resizable()
                                    .scaledToFit()
                                    .frame(maxWidth: .infinity, maxHeight: 620)
                                    .clipShape(RoundedRectangle(cornerRadius: 12))
                                    .accessibilityLabel("View-once photo")
                            }
                        case .video(let file):
                            if let url = loaded.videos[file.id] { ViewOnceVideoPlayerView(url: url) }
                        }
                    }
                    ForEach(files, id: \.id) { f in
                        HStack(spacing: 10) {
                            Image(systemName: Doc.fileSymbol(mime: f.mime))
                                .foregroundStyle(Theme.muted)
                            VStack(alignment: .leading, spacing: 2) {
                                Text(f.name)
                                    .font(.subheadline.weight(.medium))
                                    .foregroundStyle(Theme.text)
                                    .lineLimit(1)
                                if let sz = f.size {
                                    Text(FileChip.fileSize(sz))
                                        .font(.caption)
                                        .foregroundStyle(Theme.muted)
                                }
                            }
                            Spacer(minLength: 0)
                        }
                        .padding(.horizontal, 12)
                        .padding(.vertical, 10)
                        .background(RoundedRectangle(cornerRadius: 10).fill(Theme.sunken))
                    }
                }
                .padding(18)
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            .background(Theme.bg)
            .navigationTitle("View once")
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Close") { dismiss() }
                }
            }
        }
        #if os(macOS)
        .frame(minWidth: 420, minHeight: 360)
        #endif
    }
}

private struct ViewOnceVideoPlayerView: View {
    let url: URL
    @State private var player: AVPlayer?

    var body: some View {
        ZStack {
            RoundedRectangle(cornerRadius: 12).fill(Color.black.opacity(0.9))
            if let player {
                VideoPlayer(player: player)
                    .clipShape(RoundedRectangle(cornerRadius: 12))
            } else {
                ProgressView().tint(.white)
            }
        }
        .frame(maxWidth: .infinity)
        .frame(height: 260)
        .onAppear {
            let p = AVPlayer(url: url)
            player = p
            p.play()
        }
        .onDisappear {
            player?.pause()
            player = nil
        }
    }
}

// MARK: - Live Location Bubble & Banner

struct LiveLocationBubbleView: View {
    @Environment(AppModel.self) private var model
    let card: Card
    let location: CardLocation
    let live: LiveLocation

    private var isMine: Bool {
        guard let author = card.author else { return true }
        return Presence.isOwnAuthor(author.id, accountId: model.accountId, vault: model.vault(card.vaultId))
    }

    var body: some View {
        TimelineView(.periodic(from: .now, by: 5)) { context in
            let nowMs = Int64(context.date.timeIntervalSince1970 * 1000)
            let active = live.active && live.expiresAt > nowMs
            let rem = max(Int64(0), live.expiresAt - nowMs)
            liveCardContent(active: active, remainingMs: rem)
        }
    }

    private func liveCardContent(active: Bool, remainingMs: Int64) -> some View {
        let liveGreen = Color(red: 0.133, green: 0.773, blue: 0.369)
        return VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 8) {
                Circle()
                    .fill(active ? liveGreen : Theme.muted)
                    .frame(width: 10, height: 10)
                VStack(alignment: .leading, spacing: 2) {
                    Text(active ? "Live location" : "Live location ended")
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(active ? liveGreen : Theme.muted)
                    Text(location.displayName)
                        .font(.caption)
                        .foregroundStyle(Theme.text)
                        .lineLimit(1)
                }
                Spacer(minLength: 4)
                if active {
                    Text(Vault.ChatSettings.formatCountdown(remainingMs))
                        .font(.caption.weight(.semibold).monospacedDigit())
                        .foregroundStyle(liveGreen)
                }
            }
            HStack(spacing: 10) {
                Button("View on map") {
                    model.showOnMap(location.place, cardId: card.id)
                }
                .buttonStyle(.plain)
                .font(.caption.weight(.semibold))
                .foregroundStyle(Theme.accent)
                Spacer(minLength: 0)
                if active && isMine && !model.viewOnly {
                    Button("Stop sharing") {
                        LiveLocationTracker.shared.stop(cardId: card.id, model: model)
                        model.say("Stopped sharing live location")
                    }
                    .buttonStyle(.plain)
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(Theme.alert)
                    .padding(.horizontal, 8)
                    .padding(.vertical, 3)
                    .background(RoundedRectangle(cornerRadius: 6).fill(Theme.alert.opacity(0.12)))
                }
            }
        }
        .padding(10)
        .background(RoundedRectangle(cornerRadius: 12).fill(active ? liveGreen.opacity(0.10) : Theme.sunken))
        .overlay(RoundedRectangle(cornerRadius: 12).stroke(active ? liveGreen.opacity(0.45) : Theme.line))
    }
}

struct LiveLocationBannerView: View {
    @Environment(AppModel.self) private var model
    let vaultId: String
    let cards: [Card]

    var body: some View {
        TimelineView(.periodic(from: .now, by: 5)) { context in
            let nowMs = Int64(context.date.timeIntervalSince1970 * 1000)
            let active = cards.filter { $0.isActiveLiveLocation(now: nowMs) && $0.location != nil }
            if let lead = active.first, let loc = lead.location, let live = lead.liveLocation {
                bannerRow(active: active, lead: lead, loc: loc, rem: max(Int64(0), live.expiresAt - nowMs))
            }
        }
    }

    private func bannerRow(active: [Card], lead: Card, loc: CardLocation, rem: Int64) -> some View {
        let liveGreen = Color(red: 0.133, green: 0.773, blue: 0.369)
        let vault = model.vault(vaultId)
        let own = active.first { c in
            guard let author = c.author else { return true }
            return Presence.isOwnAuthor(author.id, accountId: model.accountId, vault: vault)
        }
        let who: String = {
            if active.count > 1 { return "\(active.count) people sharing live location" }
            if own?.id == lead.id { return "Sharing your live location" }
            return "\(lead.author?.name ?? "Someone") is sharing live location"
        }()
        return HStack(spacing: 10) {
            Image(systemName: "location.fill")
                .foregroundStyle(liveGreen)
            VStack(alignment: .leading, spacing: 1) {
                Text(who)
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(Theme.text)
                    .lineLimit(1)
                Text("\(Vault.ChatSettings.formatCountdown(rem)) left · Click to view on map")
                    .font(.caption2)
                    .foregroundStyle(Theme.muted)
            }
            Spacer(minLength: 4)
            if let own, !model.viewOnly {
                Button("Stop") {
                    LiveLocationTracker.shared.stop(cardId: own.id, model: model)
                    model.say("Stopped sharing live location")
                }
                .buttonStyle(.plain)
                .font(.caption.weight(.semibold))
                .foregroundStyle(Theme.alert)
                .padding(.horizontal, 9)
                .padding(.vertical, 4)
                .background(RoundedRectangle(cornerRadius: 7).fill(Theme.alert.opacity(0.12)))
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 7)
        .background(RoundedRectangle(cornerRadius: 10).fill(liveGreen.opacity(0.12)))
        .overlay(RoundedRectangle(cornerRadius: 10).stroke(liveGreen.opacity(0.35)))
        .contentShape(Rectangle())
        .onTapGesture { model.showOnMap(loc.place, cardId: lead.id) }
        .padding(.horizontal, 12)
        .padding(.vertical, 4)
    }
}

// MARK: - Room Info Popover / Sheet

/// Lightweight Room Info view opened directly from the chat header (`N members` / title / info button)
/// without navigating away from the chat.
struct RoomInfoPopoverView: View {
    @Environment(AppModel.self) private var model
    @Environment(WindowState.self) private var window
    let vault: Vault
    let presence: SpacePresenceResponse?
    let members: [Aliases.SpaceMemberItem]
    let onDismiss: () -> Void
    let onOpenNotify: () -> Void
    let onOpenSettings: () -> Void

    @State private var inviteUrl: String?
    @State private var loadingInvite = false

    private var onlineIds: Set<String> {
        Set((presence?.members ?? []).filter { $0.online == true }.map(\.id))
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 12) {
                headerBlock
                if let desc = vault.chat?.description, !desc.isEmpty {
                    Text(desc).font(.subheadline).foregroundStyle(Theme.text)
                }
                quickActionsRow
                inviteRow
                if !members.isEmpty {
                    Divider().overlay(Theme.line)
                    membersList
                }
                Divider().overlay(Theme.line)
                Button {
                    onDismiss()
                    onOpenSettings()
                } label: {
                    Label("Space settings", systemImage: "gearshape")
                        .frame(maxWidth: .infinity)
                }
                .buttonStyle(.bordered)
            }
            .padding(16)
        }
        .background(Theme.bg)
        #if os(macOS)
        .frame(width: 330)
        .frame(maxHeight: 460)
        #endif
        .task(id: vault.id) {
            guard vault.isAdmin, !vault.isWithheld, model.account != nil else { return }
            let api = model.api
            loadingInvite = true
            defer { loadingInvite = false }
            let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
            if let links = try? await api.vaultInviteLinks(vault.id),
               let first = links.first(where: { ($0.expiresAt ?? Int64.max) > nowMs }) {
                inviteUrl = "\(api.site.absoluteString.trimmingCharacters(in: CharacterSet(charactersIn: "/")))/join/\(first.token)"
            }
        }
    }

    private var headerBlock: some View {
        let count = max(members.count, vault.members ?? 1)
        let onlineCount = onlineIds.count
        let autoDel = vault.chat?.autoDeleteSeconds ?? 0
        var parts = [count == 1 ? "1 member" : "\(count) members"]
        if onlineCount > 0 { parts.append("\(onlineCount) online") }
        if autoDel > 0 { parts.append("Auto-delete \(Vault.ChatSettings.formatDuration(autoDel))") }
        return HStack(spacing: 10) {
            SpaceAvatar(vault: vault, fallbackIcon: "bubble.left.and.bubble.right", size: 42, online: onlineIds.contains { $0 != model.accountId })
            VStack(alignment: .leading, spacing: 2) {
                Text(vault.name).font(.headline).foregroundStyle(Theme.text).lineLimit(1)
                Text(parts.joined(separator: " · ")).font(.caption).foregroundStyle(Theme.muted)
            }
            Spacer(minLength: 0)
        }
    }

    private var quickActionsRow: some View {
        let muted = vault.notify?.isMuted() ?? false
        return HStack(spacing: 8) {
            quickPill(icon: muted ? "bell.slash" : "bell", title: muted ? "Muted" : "Notify") {
                onDismiss()
                onOpenNotify()
            }
            quickPill(icon: "photo", title: "Photos") {
                onDismiss()
                window.page = .photos(StreamFilter(vaultId: vault.id))
            }
            quickPill(icon: "doc", title: "Files") {
                onDismiss()
                window.page = .files(StreamFilter(vaultId: vault.id))
            }
            quickPill(icon: "map", title: "Map") {
                onDismiss()
                window.page = .map(StreamFilter(vaultId: vault.id))
            }
        }
    }

    private func quickPill(icon: String, title: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            VStack(spacing: 4) {
                Image(systemName: icon).font(.system(size: 15))
                Text(title).font(.caption2)
            }
            .foregroundStyle(Theme.text)
            .frame(maxWidth: .infinity)
            .padding(.vertical, 8)
            .background(RoundedRectangle(cornerRadius: 9).fill(Theme.sunken))
        }
        .buttonStyle(.plain)
    }

    @ViewBuilder
    private var inviteRow: some View {
        if let url = inviteUrl {
            Button {
                Clipboard.copy(url)
                model.say("Copied invite link")
            } label: {
                HStack(spacing: 8) {
                    Image(systemName: "link").foregroundStyle(Theme.accent)
                    Text(url).font(.caption).foregroundStyle(Theme.text).lineLimit(1).truncationMode(.middle)
                    Spacer(minLength: 0)
                    Image(systemName: "doc.on.doc").font(.caption).foregroundStyle(Theme.muted)
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 8)
                .background(RoundedRectangle(cornerRadius: 8).fill(Theme.sunken))
            }
            .buttonStyle(.plain)
        } else if loadingInvite {
            HStack(spacing: 6) {
                ProgressView().controlSize(.small)
                Text("Checking invite links…").font(.caption).foregroundStyle(Theme.muted)
            }
        }
    }

    private var membersList: some View {
        let sorted = members.sorted { a, b in
            let ao = onlineIds.contains(a.id)
            let bo = onlineIds.contains(b.id)
            if ao != bo { return ao }
            return a.name.localizedCaseInsensitiveCompare(b.name) == .orderedAscending
        }
        let picById = Dictionary((presence?.members ?? []).map { ($0.id, $0.picture) }, uniquingKeysWith: { first, _ in first })
        let liveGreen = Color(red: 0.133, green: 0.773, blue: 0.369)
        return VStack(alignment: .leading, spacing: 8) {
            Text("MEMBERS").font(.caption2.weight(.semibold)).foregroundStyle(Theme.muted)
            ForEach(sorted) { m in
                let isOnline = onlineIds.contains(m.id)
                HStack(spacing: 8) {
                    PersonAvatar(id: m.id, name: m.name, picture: m.anonymous ? nil : (picById[m.id] ?? nil), size: 30, online: isOnline)
                    VStack(alignment: .leading, spacing: 1) {
                        HStack(spacing: 5) {
                            Text(m.isYou ? "\(m.name) (you)" : m.name)
                                .font(.subheadline.weight(.medium))
                                .foregroundStyle(Theme.text)
                                .lineLimit(1)
                            if m.anonymous {
                                Text("alias")
                                    .font(.caption2)
                                    .foregroundStyle(Theme.muted)
                                    .padding(.horizontal, 5)
                                    .padding(.vertical, 1)
                                    .background(RoundedRectangle(cornerRadius: 5).fill(Theme.sunken))
                            }
                        }
                        Text(isOnline ? "online" : (m.handle.isEmpty ? "" : "@\(m.handle)"))
                            .font(.caption2)
                            .foregroundStyle(isOnline ? liveGreen : Theme.muted)
                    }
                    Spacer(minLength: 0)
                }
            }
        }
    }
}

// MARK: - GIF Picker View

struct GifPickerView: View {
    @Environment(AppModel.self) private var model
    let onPickGif: (GifItem) -> Void

    @State private var query = ""
    @State private var items: [GifItem] = []
    @State private var configured = true
    @State private var provider: String?
    @State private var loading = false
    @State private var error: String?
    @State private var directUrl = ""
    /// Where the next page starts, for the words in `query`.
    @State private var next: String?
    @State private var loadingMore = false

    private let columns = [GridItem(.flexible(), spacing: 6, alignment: .top), GridItem(.flexible(), spacing: 6, alignment: .top)]

    var body: some View {
        VStack(spacing: 6) {
            if configured {
                HStack(spacing: 6) {
                    Image(systemName: "magnifyingglass").font(.caption).foregroundStyle(Theme.muted)
                    TextField("Search GIFs…", text: $query)
                        .textFieldStyle(.plain)
                        .font(.subheadline)
                    if !query.isEmpty {
                        Button { query = "" } label: {
                            Image(systemName: "xmark.circle.fill").font(.caption).foregroundStyle(Theme.muted)
                        }
                        .buttonStyle(.plain)
                    }
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 6)
                .background(Capsule().fill(Theme.sunken))
                .padding(.horizontal, 8)
                .padding(.top, 6)
            }
            gifBody
        }
        .task(id: query) {
            let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmed.isEmpty {
                try? await Task.sleep(for: .milliseconds(280))
                if Task.isCancelled { return }
            }
            guard model.account != nil else {
                error = "Sign in to search GIFs."
                return
            }
            let api = model.api
            loading = true
            loadingMore = false
            next = nil
            error = nil
            do {
                let res = trimmed.isEmpty
                    ? try await api.trendingGifs(limit: 24)
                    : try await api.searchGifs(query: trimmed, limit: 24)
                configured = res.configured
                provider = res.provider
                items = res.items
                next = res.next
            } catch {
                guard !Task.isCancelled else { return }
                // Not the GIFs of the words before.
                items = []
                self.error = error.localizedDescription
            }
            loading = false
        }
    }

    private func loadMore() async {
        guard let pos = next, !loadingMore, model.account != nil else { return }
        let asked = query, words = query.trimmingCharacters(in: .whitespacesAndNewlines)
        loadingMore = true
        let res = words.isEmpty
            ? try? await model.api.trendingGifs(pos: pos, limit: 24)
            : try? await model.api.searchGifs(query: words, pos: pos, limit: 24)
        guard query == asked, next == pos else { return }
        // What's already here stays when the next page can't be had.
        if let res {
            let seen = Set(items.map(\.id))
            items += res.items.filter { !seen.contains($0.id) }
            next = res.next
        }
        loadingMore = false
    }

    @ViewBuilder
    private var gifBody: some View {
        if !configured {
            VStack(spacing: 8) {
                Text("GIF search is not configured on this server.")
                    .font(.caption)
                    .foregroundStyle(Theme.muted)
                    .multilineTextAlignment(.center)
                TextField("Paste a GIF URL (Tenor / Giphy / Klipy)", text: $directUrl)
                    .textFieldStyle(.roundedBorder)
                Button("Send GIF") {
                    let u = directUrl.trimmingCharacters(in: .whitespacesAndNewlines)
                    if u.hasPrefix("https://") {
                        onPickGif(GifItem(id: u, title: "GIF", previewUrl: u, url: u))
                        directUrl = ""
                    }
                }
                .disabled(!directUrl.trimmingCharacters(in: .whitespacesAndNewlines).hasPrefix("https://"))
            }
            .padding(14)
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        } else if loading && items.isEmpty {
            ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
        } else if let error, items.isEmpty {
            Text(error).font(.caption).foregroundStyle(Theme.muted).frame(maxWidth: .infinity, maxHeight: .infinity)
        } else if items.isEmpty {
            Text(query.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? "No trending GIFs right now." : "No GIFs match “\(query)”.")
                .font(.caption)
                .foregroundStyle(Theme.muted)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
        } else {
            ScrollView {
                LazyVGrid(columns: columns, spacing: 6) {
                    ForEach(items) { gif in
                        GifGridCell(gif: gif) { onPickGif(gif) }
                    }
                }
                .padding(.horizontal, 8)
                .padding(.bottom, 6)
                if next != nil {
                    Button(loadingMore ? "Loading…" : "Load more") { Task { await loadMore() } }
                        .buttonStyle(.borderless)
                        .disabled(loadingMore)
                        .padding(.bottom, 6)
                }
                if let provider {
                    Text("Powered by \(provider.capitalized)")
                        .font(.caption2)
                        .foregroundStyle(Theme.muted)
                        .frame(maxWidth: .infinity, alignment: .trailing)
                        .padding(.horizontal, 10)
                        .padding(.bottom, 4)
                }
            }
        }
    }
}

private struct GifGridCell: View {
    let gif: GifItem
    let onTap: () -> Void

    var body: some View {
        let ratio = min(2.0, max(0.75, CGFloat(gif.width) / CGFloat(max(1, gif.height))))
        Button(action: onTap) {
            ZStack(alignment: .bottomLeading) {
                // The tile takes its size from the shape alone: a picture sizing it would spill over its neighbours.
                Theme.sunken
                    .aspectRatio(ratio, contentMode: .fit)
                    .overlay {
                        MovingWebImage(url: URL(string: gif.previewUrl)) {
                            Text("GIF").font(.caption2).foregroundStyle(Theme.muted)
                        }
                    }
                    .clipped()

                Text("GIF")
                    .font(.system(size: 9, weight: .bold))
                    .foregroundStyle(.white)
                    .padding(.horizontal, 4)
                    .padding(.vertical, 1)
                    .background(RoundedRectangle(cornerRadius: 4).fill(Color.black.opacity(0.55)))
                    .padding(4)
            }
            .clipShape(RoundedRectangle(cornerRadius: 9))
            .contentShape(RoundedRectangle(cornerRadius: 9))
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Send GIF: \(gif.title)")
    }
}

/// A picture from the web that plays when it moves, while it's on screen and motion isn't turned down.
private struct MovingWebImage<Placeholder: View>: View {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    let url: URL?
    @ViewBuilder let placeholder: Placeholder
    @State private var frame: CGImage?
    @State private var playing: Playing?

    @MainActor
    private final class Playing {
        var stopped = false
    }

    var body: some View {
        Group {
            if let frame {
                Image(decorative: frame, scale: 1).resizable().scaledToFill()
            } else {
                placeholder
            }
        }
        .task(id: "\(url?.absoluteString ?? "")|\(reduceMotion)") {
            playing?.stopped = true
            guard let url, url.scheme == "https", let data = try? await URLSession.shared.data(from: url).0, !Task.isCancelled else { return }
            if let source = CGImageSourceCreateWithData(data as CFData, nil) { frame = CGImageSourceCreateImageAtIndex(source, 0, nil) }
            guard !reduceMotion else { return }
            let now = Playing()
            playing = now
            CGAnimateImageDataWithBlock(data as CFData, nil) { _, image, stop in
                stop.pointee = MainActor.assumeIsolated {
                    if !now.stopped { frame = image }
                    return now.stopped
                }
            }
        }
        .onDisappear { playing?.stopped = true }
    }
}

// MARK: - Shareable Space Folder Section & Join Sheet

struct ShareFolderSectionView: View {
    @Environment(AppModel.self) private var model
    let folder: ChatFolder

    @State private var links: [FolderInviteLink] = []
    @State private var loading = false
    @State private var busy = false
    @State private var role = Vault.Role.editor

    private var eligibleVaultIds: [String] {
        folder.vaultIds.filter { vid in
            guard let v = model.vault(vid) else { return false }
            return v.isAdmin && !v.isPrivate && !v.isEncrypted && !v.isWithheld && !v.isBuiltIn && !v.hidden && !v.needsMemberPins
        }
    }

    var body: some View {
        Section("Share folder") {
            let skipped = folder.vaultIds.count - eligibleVaultIds.count
            Text(
                eligibleVaultIds.isEmpty
                    ? "Only unlocked, non-private spaces you admin can be shared in a folder link."
                    : "Create a link that invites people to \(eligibleVaultIds.count) \(eligibleVaultIds.count == 1 ? "space" : "spaces") and creates this folder for them."
                        + (skipped > 0 ? " (\(skipped) built-in, private, or non-admin \(skipped == 1 ? "space" : "spaces") excluded.)" : "")
            )
            .font(.caption)
            .foregroundStyle(Theme.muted)

            Picker("People joining", selection: $role) {
                Text("Can edit").tag(Vault.Role.editor)
                Text("Can view and comment").tag(Vault.Role.viewer)
            }
            .disabled(eligibleVaultIds.isEmpty || busy)

            Button(busy ? "Creating link…" : "Create invite link") {
                createLink()
            }
            .disabled(eligibleVaultIds.isEmpty || busy)

            if loading {
                ProgressView().controlSize(.small)
            } else {
                ForEach(links) { link in
                    linkRow(link)
                }
            }
        }
        .task(id: folder.id) {
            await loadLinks()
        }
    }

    private func linkRow(_ link: FolderInviteLink) -> some View {
        let base = model.api.site.absoluteString.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        let url = "\(base)/join-folder/\(link.token)"
        return HStack {
            VStack(alignment: .leading, spacing: 2) {
                Text(link.name).font(.subheadline.weight(.medium))
                Text("\(link.vaultIds.count) \(link.vaultIds.count == 1 ? "space" : "spaces") · \(FolderInviteWords.role(link.role)) · \(FolderInviteWords.used(link))")
                    .font(.caption)
                    .foregroundStyle(Theme.muted)
            }
            Spacer()
            Button {
                Clipboard.copy(url)
                model.say("Copied folder invite link")
            } label: {
                Image(systemName: "doc.on.doc")
            }
            .buttonStyle(.plain)
            .foregroundStyle(Theme.accent)
            .accessibilityLabel("Copy link")
            Button(role: .destructive) {
                revokeLink(link.token)
            } label: {
                Image(systemName: "trash")
            }
            .buttonStyle(.plain)
            .foregroundStyle(Theme.alert)
            .accessibilityLabel("Revoke link")
        }
    }

    private func loadLinks() async {
        guard model.account != nil else { return }
        let api = model.api
        loading = true
        defer { loading = false }
        if let all = try? await api.folderInviteLinks() {
            links = all.filter { $0.name == folder.name || $0.vaultIds.contains(where: { folder.vaultIds.contains($0) }) }
        }
    }

    private func createLink() {
        guard model.account != nil, !eligibleVaultIds.isEmpty, !busy else { return }
        let api = model.api
        busy = true
        Task {
            defer { busy = false }
            do {
                let res = try await api.createFolderInviteLink(name: folder.name, vaultIds: eligibleVaultIds, role: role.rawValue)
                links = res.links.filter { $0.name == folder.name || $0.vaultIds.contains(where: { folder.vaultIds.contains($0) }) }
                let base = api.site.absoluteString.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
                Clipboard.copy("\(base)/join-folder/\(res.link.token)")
                model.say("Folder invite link copied")
            } catch {
                model.say(error.localizedDescription)
            }
        }
    }

    private func revokeLink(_ token: String) {
        guard model.account != nil else { return }
        let api = model.api
        Task {
            do {
                let next = try await api.revokeFolderInviteLink(token: token)
                links = next.filter { $0.name == folder.name || $0.vaultIds.contains(where: { folder.vaultIds.contains($0) }) }
                model.say("Revoked folder link")
            } catch {
                model.say(error.localizedDescription)
            }
        }
    }
}

struct JoinFolderSheet: View {
    @Environment(AppModel.self) private var model
    let token: String
    let onDismiss: () -> Void

    @State private var preview: FolderInvitePreview?
    @State private var error: String?
    @State private var joining = false

    var body: some View {
        NavigationStack {
            VStack(alignment: .leading, spacing: 14) {
                if let error {
                    Text(error).foregroundStyle(Theme.alert)
                } else if let preview {
                    Text("\(preview.inviterName) invited you to join \(preview.spaces.count) \(preview.spaces.count == 1 ? "space" : "spaces") · \(FolderInviteWords.role(preview.role))")
                        .font(.subheadline)
                        .foregroundStyle(Theme.text)
                    List(preview.spaces) { space in
                        HStack {
                            Text(space.name).font(.body.weight(.medium))
                            Spacer()
                            Text("\(space.membersCount) \(space.membersCount == 1 ? "member" : "members")")
                                .font(.caption)
                                .foregroundStyle(Theme.muted)
                        }
                    }
                    .listStyle(.plain)
                    if let limits = FolderInviteWords.limits(preview) {
                        Text(limits).font(.caption).foregroundStyle(Theme.muted)
                    }
                    Button {
                        accept()
                    } label: {
                        Text(joining ? "Joining…" : "Join folder")
                            .frame(maxWidth: .infinity)
                    }
                    .prominentOnAccent()
                    .disabled(joining)
                } else {
                    HStack(spacing: 10) {
                        ProgressView()
                        Text("Loading folder invite…").foregroundStyle(Theme.muted)
                    }
                }
            }
            .padding(18)
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
            .navigationTitle(preview?.name ?? "Join folder")
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Close") { onDismiss() }.disabled(joining)
                }
            }
        }
        #if os(macOS)
        .frame(minWidth: 400, minHeight: 320)
        #else
        .presentationDetents([.medium, .large])
        #endif
        .task(id: token) {
            guard model.account != nil else {
                error = "Sign in to join this folder."
                return
            }
            do {
                preview = try await model.api.previewFolderInvite(token: token)
            } catch {
                self.error = error.localizedDescription
            }
        }
    }

    private func accept() {
        guard model.account != nil, !joining else { return }
        let api = model.api
        joining = true
        Task {
            do {
                let res = try await api.acceptFolderInvite(token: token)
                await model.sync?.sync()
                await model.refresh()
                if res.folder.id != "all",
                   !model.chatFolders.contains(where: { $0.id == res.folder.id || $0.name.caseInsensitiveCompare(res.folder.name) == .orderedSame }) {
                    model.saveChatFolders(model.chatFolders + [res.folder])
                }
                let count = res.joinedVaultIds.count + res.alreadyMemberVaultIds.count
                model.say("Joined folder “\(res.folder.name)” (\(count) \(count == 1 ? "space" : "spaces"))")
                onDismiss()
            } catch {
                self.error = error.localizedDescription
                joining = false
            }
        }
    }
}
