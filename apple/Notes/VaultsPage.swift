import NotesKit
import SwiftUI
#if os(macOS)
import AppKit
#else
import UIKit
#endif

/// Spaces and folders, segmented directly into Spaces | Folders so opening it lands straight on the spaces list with
/// one tap to switch to folder tabs.
struct VaultsPage: View {
    @Environment(WindowState.self) private var window
    @State private var segment: Segment = .spaces
    /// What's open over it. Kept here rather than in the phone's navigation path, which holds pages only.
    @State private var route: Route?

    enum Segment: CaseIterable, Identifiable {
        case spaces, folders
        var id: Self { self }
        var title: LocalizedStringKey {
            switch self {
            case .spaces: "Spaces"
            case .folders: "Folders"
            }
        }
    }

    enum Route: Hashable, Identifiable {
        case space(String), newSpace, hidden, folder(String?)
        var id: Self { self }
    }

    var body: some View {
        Group {
            #if os(macOS)
            VStack(spacing: 0) {
                HStack {
                    Picker("Spaces and folders", selection: $segment) {
                        ForEach(Segment.allCases) { item in
                            Text(item.title).tag(item)
                        }
                    }
                    .pickerStyle(.segmented)
                    .segmentedAccentTint()
                    .labelsHidden()
                    .frame(maxWidth: 240)
                    Spacer()
                }
                .padding(.horizontal, 24)
                .padding(.top, 14)
                .padding(.bottom, 2)
                .frame(maxWidth: 740, alignment: .leading)
                .frame(maxWidth: .infinity, alignment: .center)

                Form {
                    if segment == .spaces {
                        SpacesTabSection(onOpen: { route = $0 })
                            .macGroupedCardSurface()
                    } else {
                        FoldersTabSection(onOpenFolder: { route = .folder($0) })
                            .macGroupedCardSurface()
                    }
                }
                .themedForm()
            }
            .background(Theme.bg.ignoresSafeArea())
            #else
            Form {
                Section {
                    Picker("Spaces and folders", selection: $segment) {
                        ForEach(Segment.allCases) { item in
                            Text(item.title).tag(item)
                        }
                    }
                    .pickerStyle(.segmented)
                    .segmentedAccentTint()
                    .labelsHidden()
                    .listRowBackground(Color.clear)
                    .listRowInsets(EdgeInsets(top: 0, leading: 0, bottom: 0, trailing: 0))
                }
                if segment == .spaces {
                    SpacesTabSection(onOpen: { route = $0 })
                        .macGroupedCardSurface()
                } else {
                    FoldersTabSection(onOpenFolder: { route = .folder($0) })
                        .macGroupedCardSurface()
                }
            }
            .themedForm()
            #endif
        }
        .macSerifTitle("Spaces and folders", showSettingsBack: true)
        .navigationDestination(item: $route) { dest in
            switch dest {
            case .space(let id): VaultDetail(id: id)
            case .newSpace:
                NewSpacePage(
                    done: { self.route = nil },
                    onCreatedVault: { vaultId in
                        self.route = nil
                        window.page = .journal(StreamFilter(vaultId: vaultId))
                    }
                )
            case .hidden: HiddenSpacePage { self.route = nil }
            case .folder(let id): FolderPage(id: id) { self.route = nil }
            }
        }
    }

    static func describe(_ vault: Vault) -> String {
        var parts: [String] = []
        parts.append(vault.isOwner ? "Yours" : "Shared with you as \(vault.role == .viewer ? "a viewer" : "an editor")")
        if let n = vault.members, n > 1 { parts.append("\(n) people") }
        if vault.isEncrypted { parts.append("end-to-end encrypted") } else if vault.isPrivate { parts.append("locked by a PIN") }
        if vault.hidden { parts.append("hidden") }
        if vault.isWithheld { parts.append(vault.isEncrypted ? "waiting to be let in" : "set a PIN to see it") }
        if let w = vault.waiting, w > 0 { parts.append("\(w) waiting to be let in") }
        return parts.joined(separator: " · ")
    }
}

/// The Spaces segment: a search, New space and Join first, every space found by name, Open a hidden space last.
private struct SpacesTabSection: View {
    @Environment(AppModel.self) private var model
    @Environment(WindowState.self) private var window
    @State private var query = ""
    let onOpen: (VaultsPage.Route) -> Void

    var body: some View {
        let words = query.trimmingCharacters(in: .whitespaces).lowercased()
        let locked = model.lockedVaults
        // Search matches what the row shows: a locked space's discreet display name, never its real one.
        let shown = model.shownVaults.filter { v in
            words.isEmpty || v.resolveLockedDisplay(locked: locked.contains(v.id)).name.lowercased().contains(words)
        }
        let counts = model.index.live.reduce(into: [String: Int]()) { $0[$1.vaultId, default: 0] += 1 }
        Section { ListSearch(prompt: "Search spaces", text: $query) }
        Section {
            if words.isEmpty {
                OpenRow(title: "New space", icon: "plus", accent: true) { onOpen(.newSpace) }
                OpenRow(title: "Join via invite link…", icon: "link.badge.plus", detail: "Paste a /join/… link to join a shared space") {
                    window.joinInviteToken = nil
                    window.showJoinSheet = true
                }
            }
            ForEach(shown) { vault in
                let isLocked = locked.contains(vault.id)
                let display = vault.resolveLockedDisplay(locked: isLocked)
                let rowIcon = (isLocked && display.showLockIcon) ? "lock" : (!isLocked && vault.isPrivate) ? "lock" : "doc.text"
                OpenRow(title: display.name, icon: rowIcon, detail: state(vault, count: counts[vault.id] ?? 0), strong: true) { onOpen(.space(vault.id)) }
            }
            if !words.isEmpty && shown.isEmpty { Text("No space is called that.").foregroundStyle(Theme.muted) }
            if words.isEmpty && (model.isFeatureEnabled(FeatureFlags.privateSpaces) || model.vaults.contains(where: \.hidden)) {
                OpenRow(title: "Open a hidden space", icon: "lock", quiet: true) { onOpen(.hidden) }
            }
        } footer: {
            Text("A space decides who can see a note. Use tags for topics.")
        }
    }

    /// What the list says of a vault, as the web's: how many cards, or that it's locked or needs a PIN, whether it's
    /// encrypted, and who's waiting to be let in.
    private func state(_ v: Vault, count: Int) -> String? {
        // A locked space says only what its discreet display allows.
        if model.lockedVaults.contains(v.id) {
            return v.resolveLockedDisplay(locked: true).preview
        }
        let first = v.isWithheld
            ? (v.isEncrypted && v.isMemberCopy ? "Waiting to be let in" : "Needs your PIN")
            : count == 1 ? "1 card" : "\(count.formatted()) cards"
        var parts = [first]
        if v.isEncrypted { parts.append("Encrypted") }
        if let w = v.waiting, w > 0 { parts.append("\(w) waiting to be let in") }
        return parts.joined(separator: " · ")
    }
}

/// The Folders segment: New folder first, each to its page, with arrows to move it up or down the tabs.
private struct FoldersTabSection: View {
    @Environment(AppModel.self) private var model
    let onOpenFolder: (String?) -> Void

    var body: some View {
        let folders = model.chatFolders
        Section {
            OpenRow(title: "New folder", icon: "plus", accent: true) { onOpenFolder(nil) }
            ForEach(Array(folders.enumerated()), id: \.element.id) { i, f in
                HStack(spacing: 6) {
                    OpenRow(title: f.name, icon: "folder", detail: "\(f.vaultIds.count) \(f.vaultIds.count == 1 ? "space" : "spaces")", arrow: false) { onOpenFolder(f.id) }
                    Button { moveFolder(i, to: i - 1) } label: { Image(systemName: "chevron.up") }
                        .buttonStyle(.borderless).disabled(i == 0).accessibilityLabel("Move \(f.name) up")
                    Button { moveFolder(i, to: i + 1) } label: { Image(systemName: "chevron.down") }
                        .buttonStyle(.borderless).disabled(i == folders.count - 1).accessibilityLabel("Move \(f.name) down")
                }
            }
        } footer: {
            Text("Group spaces into folder tabs shown above your spaces list. Synced across devices.")
        }
    }

    private func moveFolder(_ from: Int, to: Int) {
        var next = model.chatFolders
        guard next.indices.contains(from), next.indices.contains(to) else { return }
        next.insert(next.remove(at: from), at: to)
        model.saveChatFolders(next)
    }
}

/// A row that opens a page, with its icon, a line under its name, and the arrow on the right.
struct OpenRow: View {
    let title: String
    let icon: String
    var detail: String? = nil
    var accent = false
    var quiet = false
    /// A name as heavy without a line under it, for a list where only some have one (a locked space says nothing more).
    var strong = false
    /// The arrow on the right; a row with buttons of its own there (a folder's arrows up and down) has none.
    var arrow = true
    /// Something new there.
    var new = false
    let open: () -> Void
    #if os(iOS)
    @ScaledMetric private var iconWidth: CGFloat = 20
    #else
    private let iconWidth: CGFloat = 20
    #endif

    var body: some View {
        Button(action: open) {
            HStack(spacing: 10) {
                Image(systemName: icon).foregroundStyle(accent ? Theme.accent : Theme.muted).frame(width: iconWidth)
                VStack(alignment: .leading, spacing: 2) {
                    Text(title).fontWeight(detail != nil || strong ? .semibold : .regular).foregroundStyle(accent ? Theme.accent : quiet ? Theme.muted : Theme.text)
                    if let detail { Text(detail).font(.caption).foregroundStyle(Theme.muted) }
                }
                Spacer()
                if new { NewDot() }
                if arrow { Image(systemName: "chevron.right").font(.footnote.weight(.semibold)).foregroundStyle(Theme.muted.opacity(0.6)) }
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }
}

/// A search field at the top of a long list, as the web's.
struct ListSearch: View {
    let prompt: String
    @Binding var text: String

    var body: some View {
        HStack(spacing: 8) {
            Image(systemName: "magnifyingglass").foregroundStyle(Theme.muted)
            TextField(prompt, text: $text)
                .autocorrectionDisabled()
                #if os(iOS)
                .textInputAutocapitalization(.never)
                #endif
            if !text.isEmpty {
                Button { text = "" } label: { Image(systemName: "xmark.circle.fill").foregroundStyle(Theme.muted) }.buttonStyle(.plain)
            }
        }
    }
}

/// Draws `content` with the time now: each second while a timed AI session ending at `untils` is active, once more
/// when the last one stops ending, then never again (`PrivacyTiers.ticks`).
struct AiSessionClock<Content: View>: View {
    let untils: [Int64]
    let content: (Int64) -> Content

    init(untils: [Int64], @ViewBuilder content: @escaping (Int64) -> Content) {
        self.untils = untils
        self.content = content
    }

    var body: some View {
        let ticks = PrivacyTiers.ticks(untils: untils, from: Int64(Date().timeIntervalSince1970 * 1000))
        TimelineView(.explicit(ticks.map { Date(timeIntervalSince1970: Double($0) / 1000) })) { context in
            content(Int64(context.date.timeIntervalSince1970 * 1000))
        }
    }
}

/// A titled list of what a choice keeps or loses, one `bullet` line each.
struct LossList: View {
    let title: String
    let lines: [String]
    var bullet = "✕"
    var titleColor: Color = Theme.alert

    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(title)
                .font(.caption.weight(.semibold))
                .foregroundStyle(titleColor)
            ForEach(lines, id: \.self) { line in
                Text("\(bullet) \(line)")
                    .font(.caption)
                    .foregroundStyle(Theme.muted)
            }
        }
        .padding(.vertical, 2)
    }
}

/// The privacy levels to pick from, the picked one showing what it keeps and what you'll lose.
struct PrivacyTierPicker: View {
    @Binding var selected: PrivacyTier
    var tiers: [PrivacyTier] = PrivacyTier.allCases

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            ForEach(tiers) { tier in
                let picked = tier == selected
                VStack(alignment: .leading, spacing: 6) {
                    VStack(alignment: .leading, spacing: 6) {
                        HStack(spacing: 8) {
                            Image(systemName: picked ? "largecircle.fill.circle" : "circle")
                                .foregroundStyle(picked ? Theme.accent : Theme.muted)
                            Text(tier.label)
                                .font(.subheadline.weight(.semibold))
                                .foregroundStyle(Theme.text)
                            Spacer()
                        }
                        Text(tier.tagline)
                            .font(.caption)
                            .foregroundStyle(Theme.muted)
                    }
                    .accessibilityElement(children: .ignore)
                    .accessibilityLabel(tier.label)
                    .accessibilityHint(tier.tagline)
                    .accessibilityAddTraits(picked ? [.isButton, .isSelected] : [.isButton])
                    if picked && !tier.keeps.isEmpty {
                        LossList(title: "What you keep", lines: tier.keeps, bullet: "✓", titleColor: Theme.text)
                    }
                    if picked && !tier.loses.isEmpty {
                        LossList(title: "What you'll lose", lines: tier.loses)
                    }
                }
                .padding(10)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(picked ? Theme.sunken : Theme.surface, in: RoundedRectangle(cornerRadius: 10))
                .overlay(
                    RoundedRectangle(cornerRadius: 10)
                        .stroke(picked ? Theme.accent : Theme.line, lineWidth: picked ? 1.5 : 1)
                )
                .contentShape(Rectangle())
                .onTapGesture { selected = tier }
            }
        }
        .padding(.vertical, 4)
    }
}

/// Countdown pill in a space's toolbar while its owner's timed AI session runs, with a menu to add time or revoke.
struct AiSessionBadge: View {
    @Environment(AppModel.self) private var model
    let vault: Vault
    @State private var busy = false

    var body: some View {
        if vault.aiSession() != nil {
            AiSessionClock(untils: vault.ai_access_until.map { [$0] } ?? []) { nowMs in
                if let session = vault.aiSession(nowMs: nowMs) {
                    Menu {
                        Text("Temporary AI access (\(session.access.label)) · \(session.timeWords)")
                        Divider()
                        if !session.ending {
                            ForEach(PrivacyTiers.aiSessionExtensions, id: \.self) { mins in
                                Button("+\(mins) min") { change(session.access, minutes: mins) }
                            }
                        }
                        Button("Revoke now", role: .destructive) { change(nil) }
                    } label: {
                        HStack(spacing: 4) {
                            Image(systemName: "clock")
                                .imageScale(.small)
                            Text(session.ending ? "AI ending…" : "AI \(PrivacyTiers.formatCountdown(session.remainingMs))")
                                .font(.caption.weight(.semibold))
                                .monospacedDigit()
                        }
                        .padding(.horizontal, 8)
                        .padding(.vertical, 4)
                        .foregroundStyle(Theme.accent)
                        .background(Theme.accent.opacity(0.14), in: Capsule())
                        .overlay(Capsule().stroke(Theme.accent.opacity(0.35), lineWidth: 1))
                    }
                    .disabled(busy)
                    .accessibilityLabel("Temporary AI session")
                    .accessibilityValue(session.timeWords)
                    .help("Temporary AI access (\(session.access.label)) · \(session.timeWords)")
                }
            }
        }
    }

    /// Adds `minutes` to the session with `access`, or revokes it with nil.
    private func change(_ access: Vault.AIAccess?, minutes: Int = 5) {
        guard !busy else { return }
        busy = true
        Task {
            await model.setAiSession(vault.id, access: access, minutes: minutes, extend: access != nil)
            busy = false
        }
    }
}

/// Space settings: start a timed AI session where it adds access, or add time to or revoke the running one (shown
/// whatever the space's own AI access).
private struct AiTemporarySessionControls: View {
    @Environment(AppModel.self) private var model
    let vault: Vault
    @State private var chosen: Vault.AIAccess = .write
    @State private var busy = false

    var body: some View {
        AiSessionClock(untils: vault.ai_access_until.map { [$0] } ?? []) { nowMs in
            content(vault.aiSession(nowMs: nowMs))
        }
    }

    @ViewBuilder
    private func content(_ session: AiSession?) -> some View {
        if let session {
            VStack(alignment: .leading, spacing: 6) {
                HStack(spacing: 8) {
                    Text("Temporary AI access")
                        .font(.subheadline.weight(.semibold))
                    Spacer()
                    Text("\(session.access.label) · \(session.timeWords)")
                        .font(.caption.weight(.medium))
                        .foregroundStyle(Theme.accent)
                        .monospacedDigit()
                }
                HStack(spacing: 6) {
                    if !session.ending {
                        ForEach(PrivacyTiers.aiSessionExtensions, id: \.self) { mins in
                            durationPill("+\(mins) min") { change(session.access, minutes: mins, extend: true) }
                        }
                    }
                    Spacer(minLength: 0)
                    Button("Revoke", role: .destructive) { change(nil) }
                        .font(.caption.weight(.medium))
                        .buttonStyle(.borderless)
                }
                .disabled(busy)
            }
            .padding(.vertical, 2)
        } else if vault.canOpenTempAi {
            let choices = vault.tempAiChoices
            let access = choices.contains(chosen) ? chosen : choices[0]
            VStack(alignment: .leading, spacing: 6) {
                Text("Temporary AI access")
                    .font(.subheadline.weight(.semibold))
                Text(
                    choices.count > 1
                        ? "Grant short-term access without leaving permanent access on."
                        : "Temporarily allow \(access.label.lowercased()) without leaving permanent access on."
                )
                .font(.caption)
                .foregroundStyle(Theme.muted)
                if choices.count > 1 {
                    Picker("Temporary AI level", selection: Binding(get: { access }, set: { chosen = $0 })) {
                        ForEach(choices, id: \.self) { a in Text(a.label).tag(a) }
                    }
                    .pickerStyle(.segmented)
                    .segmentedAccentTint()
                    .labelsHidden()
                }
                HStack(spacing: 6) {
                    ForEach(Array(PrivacyTiers.aiSessionDurations.enumerated()), id: \.element) { idx, mins in
                        durationPill(idx == 0 ? "Allow \(mins) min" : "\(mins) min") { change(access, minutes: mins) }
                            .accessibilityLabel("Allow \(mins) minutes")
                    }
                }
                .disabled(busy)
            }
            .padding(.vertical, 2)
        }
    }

    private func durationPill(_ title: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Text(title)
                .font(.caption.weight(.medium))
                .monospacedDigit()
                .foregroundStyle(Theme.accent)
                .padding(.horizontal, 10)
                .padding(.vertical, 5)
                .background(Capsule().fill(Theme.sunken))
                .overlay(Capsule().stroke(Theme.line, lineWidth: 1))
        }
        .buttonStyle(.plain)
    }

    private func change(_ access: Vault.AIAccess?, minutes: Int = 5, extend: Bool = false) {
        guard !busy else { return }
        busy = true
        Task {
            await model.setAiSession(vault.id, access: access, minutes: minutes, extend: extend)
            busy = false
        }
    }
}

/// One time only, in an owned Screen-Locked space's settings: says its cloud features now stay on.
private struct PrivacyTiersNote: View {
    @AppStorage("privacyTiersNoteSeen") private var seen = false

    var body: some View {
        if !seen {
            VStack(alignment: .leading, spacing: 6) {
                Text("Cloud translation and Photo search now stay on in Screen-Locked spaces. You can turn them off below.")
                    .font(.callout)
                Button("Got it") { seen = true }
                    .buttonStyle(.borderless)
            }
            .padding(.vertical, 2)
        }
    }
}

private enum NewSpaceKind: String, CaseIterable, Identifiable {
    case normal, feed
    var id: Self { self }
    var label: String { self == .normal ? "Normal space" : "From a feed source" }
}

private struct CreatedFeedBridge: Equatable {
    let vaultId: String
    let spaceName: String
    let presetId: String
    let token: String
    let pushUrl: String
}

/// A new space: either a normal space (with optional PIN/E2EE) or created directly from a feed source.
struct NewSpacePage: View {
    @Environment(AppModel.self) private var model
    let done: () -> Void
    var onCreatedVault: ((String) -> Void)? = nil
    var showCancelButton = false

    @State private var kind: NewSpaceKind = .normal
    @State private var name = ""
    @State private var tier: PrivacyTier = .standard
    @State private var pin = ""
    @State private var recoveryKey: String?
    @State private var recoveryVaultId: String?

    @State private var presetId = "ptt"
    @State private var feedSpaceName = PttFeeds.suggestFeedSpaceName(presetId: "ptt")
    @State private var feedNameTouched = false
    @State private var pttBoard = ""
    @State private var pttMinPush = 0
    @State private var pttSkipAnn = true
    @State private var pttTags: [String] = []
    @State private var pttKeywords = ""
    @State private var feedUrl = ""
    @State private var subreddit = ""
    @State private var createdBridge: CreatedFeedBridge?
    @State private var copiedField: String?

    @State private var working = false
    @State private var message: String?

    private var needsPin: Bool { tier != .standard }
    private var willEncrypt: Bool { tier == .encrypted }
    private var preset: FeedSourcePreset {
        PttFeeds.feedSourceCatalog.first(where: { $0.id == presetId }) ?? PttFeeds.feedSourceCatalog[0]
    }

    var body: some View {
        Form {
            if let bridge = createdBridge {
                bridgeDoneSections(bridge)
            } else {
                Section {
                    Picker("Space type", selection: $kind) {
                        ForEach(NewSpaceKind.allCases) { k in
                            Text(k.label).tag(k)
                        }
                    }
                    .pickerStyle(.segmented)
                    .segmentedAccentTint()
                    .labelsHidden()
                    .disabled(working)
                    .onChange(of: kind) { message = nil }
                    #if os(iOS)
                    .listRowBackground(Color.clear)
                    .listRowInsets(EdgeInsets(top: 0, leading: 0, bottom: 0, trailing: 0))
                    #endif
                }

                if kind == .normal {
                    normalSections
                } else {
                    feedSections
                }
            }
        }
        .themedForm()
        .navigationTitle("New space")
        .interactiveDismissDisabled(working || createdBridge != nil)
        .toolbar {
            if showCancelButton && !working && createdBridge == nil {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel", action: done)
                }
            }
        }
        .sheet(id: $recoveryKey, onDismiss: {
            if let vid = recoveryVaultId, let onCreatedVault {
                recoveryVaultId = nil
                onCreatedVault(vid)
            } else {
                done()
            }
        }) { key in RecoveryKeySheet(key: key) }
    }

    @ViewBuilder
    private var normalSections: some View {
        Section {
            TextField("Space name", text: $name)
                .disabled(working)
            if model.isFeatureEnabled(FeatureFlags.privateSpaces) {
                PrivacyTierPicker(selected: $tier)
                if needsPin {
                    PinField(willEncrypt ? "PIN (encrypts this space)" : "PIN (locks this space)", text: $pin)
                }
            }
        }
        Section {
            Button(working ? "Creating…" : "Create space", action: createNormal)
                .disabled(name.trimmingCharacters(in: .whitespaces).isEmpty || (needsPin && pin.count < VaultPin.minLength) || working)
            if let message { Text(message).foregroundStyle(Theme.alert) }
        }
    }

    @ViewBuilder
    private var feedSections: some View {
        Section("Choose source") {
            FlowLayout(spacing: 6) {
                ForEach(PttFeeds.feedSourceCatalog) { src in
                    let active = src.id == presetId
                    Button {
                        presetId = src.id
                        message = nil
                        updateSuggestedName(presetId: src.id)
                    } label: {
                        Text("\(src.name) · \(src.badge)")
                            .scaledFont(12, weight: active ? .semibold : .regular)
                            .foregroundStyle(active ? Theme.text : Theme.muted)
                            .padding(.horizontal, 9)
                            .padding(.vertical, 4)
                            .background(active ? Theme.accentSoft : Theme.sunken, in: Capsule())
                            .overlay(Capsule().strokeBorder(active ? Theme.accent : Theme.line, lineWidth: 1))
                    }
                    .buttonStyle(.plain)
                    .disabled(working)
                }
            }
            .padding(.vertical, 2)
            Text(preset.subtitle)
                .font(.caption)
                .foregroundStyle(Theme.muted)
        }

        Section(preset.name) {
            if preset.mode == "ptt" {
                FlowLayout(spacing: 6) {
                    ForEach(PttFeeds.boardPresets) { b in
                        let active = pttBoard.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == b.board.lowercased()
                        Button {
                            pttBoard = b.board
                            message = nil
                            updateSuggestedName(presetId: "ptt", board: b.board)
                        } label: {
                            Text("\(b.board) \(b.label)")
                                .scaledFont(12, weight: active ? .semibold : .regular)
                                .foregroundStyle(active ? Theme.text : Theme.muted)
                                .padding(.horizontal, 9)
                                .padding(.vertical, 4)
                                .background(active ? Theme.accentSoft : Theme.sunken, in: Capsule())
                                .overlay(Capsule().strokeBorder(active ? Theme.accent : Theme.line, lineWidth: 1))
                        }
                        .buttonStyle(.plain)
                        .disabled(working)
                    }
                }
                .padding(.vertical, 2)

                TextField("PTT board name or URL (e.g. Gossiping, Stock)", text: $pttBoard)
                    .disabled(working)
                    .autocorrectionDisabled()
                    #if os(iOS)
                    .textInputAutocapitalization(.never)
                    #endif
                    .onChange(of: pttBoard) { updateSuggestedName(presetId: "ptt", board: pttBoard) }

                Picker("Minimum push count", selection: $pttMinPush) {
                    ForEach(PttFeeds.minPushOptions, id: \.value) { opt in
                        Text(opt.label).tag(opt.value)
                    }
                }
                .disabled(working)

                Toggle("Skip pinned [公告] announcements", isOn: $pttSkipAnn)
                    .disabled(working)

                FlowLayout(spacing: 5) {
                    ForEach(PttFeeds.commonTags, id: \.self) { tag in
                        let active = pttTags.contains { $0.lowercased() == tag.lowercased() }
                        Button {
                            if active {
                                pttTags.removeAll { $0.lowercased() == tag.lowercased() }
                            } else {
                                pttTags.append(tag)
                            }
                        } label: {
                            Text("[\(tag)]")
                                .scaledFont(11.5, weight: active ? .semibold : .regular)
                                .foregroundStyle(active ? Theme.text : Theme.muted)
                                .padding(.horizontal, 8)
                                .padding(.vertical, 3)
                                .background(active ? Theme.accentSoft : Theme.sunken, in: Capsule())
                                .overlay(Capsule().strokeBorder(active ? Theme.accent : Theme.line, lineWidth: 1))
                        }
                        .buttonStyle(.plain)
                        .disabled(working)
                    }
                }

                TextField("Title keywords (optional, e.g. 台積電, 特價)", text: $pttKeywords)
                    .disabled(working)
                    .autocorrectionDisabled()
            } else if preset.mode == "reddit" {
                TextField("Subreddit (e.g. LocalLLaMA, r/programming)", text: $subreddit)
                    .disabled(working)
                    .autocorrectionDisabled()
                    #if os(iOS)
                    .textInputAutocapitalization(.never)
                    #endif
                    .onChange(of: subreddit) { updateSuggestedName(presetId: "reddit", sub: subreddit) }
            } else if preset.mode == "rss" {
                TextField(
                    preset.id == "youtube" ? "YouTube channel or feed URL" : "Website, RSS, Atom, or RSSHub URL",
                    text: $feedUrl
                )
                .disabled(working)
                .autocorrectionDisabled()
                #if os(iOS)
                .textInputAutocapitalization(.never)
                #endif
                .onChange(of: feedUrl) { updateSuggestedName(presetId: preset.id, url: feedUrl) }
            } else {
                Text(
                    preset.id == "ptt-live"
                        ? "Creates a space and Push bridge token for bridges/ptt_bbs_bridge.py --watch."
                        : "Creates a space and scoped Push bridge token for our browser extension or local bridge script."
                )
                .font(.callout)
                .foregroundStyle(Theme.muted)
            }

            TextField("Space name", text: $feedSpaceName)
                .disabled(working)
                .onChange(of: feedSpaceName) {
                    let trimmed = feedSpaceName.trimmingCharacters(in: .whitespaces)
                    if trimmed.isEmpty {
                        feedNameTouched = false
                    } else {
                        let suggested = PttFeeds.suggestFeedSpaceName(presetId: presetId, pttBoard: pttBoard, url: feedUrl, subreddit: subreddit)
                        if feedSpaceName != suggested {
                            feedNameTouched = true
                        }
                    }
                }
        }

        Section {
            Button(
                working
                    ? (preset.mode == "push" ? "Creating space & token…" : "Creating & syncing…")
                    : (preset.mode == "push" ? "Create space & get token" : "Create space & sync"),
                action: createFromFeed
            )
            .disabled(working)
            if let message { Text(message).foregroundStyle(Theme.alert) }
        } footer: {
            Text("Feed-linked spaces use standard (non-encrypted) storage so the server can sync new posts.")
        }
    }

    @ViewBuilder
    private func bridgeDoneSections(_ bridge: CreatedFeedBridge) -> some View {
        Section("\(bridge.spaceName) is ready") {
            Text("Save this bridge token now — it is only shown once.")
                .font(.callout)
                .foregroundStyle(Theme.muted)
            Text(bridge.token)
                .font(.system(.caption, design: .monospaced))
                .textSelection(.enabled)
            Button(copiedField == "token" ? "Copied token ✓" : "Copy token") {
                copyText(bridge.token, field: "token", label: "Token")
            }
            Text(bridge.pushUrl)
                .font(.system(.caption, design: .monospaced))
                .textSelection(.enabled)
            Button(copiedField == "url" ? "Copied Push URL ✓" : "Copy Push URL") {
                copyText(bridge.pushUrl, field: "url", label: "Push URL")
            }
        }
        Section {
            Button("Open \(bridge.spaceName) →") {
                if let onCreatedVault { onCreatedVault(bridge.vaultId) } else { done() }
            }
        }
    }

    private func updateSuggestedName(presetId nextPreset: String, board: String? = nil, url: String? = nil, sub: String? = nil, force: Bool = false) {
        if feedNameTouched && !force { return }
        feedSpaceName = PttFeeds.suggestFeedSpaceName(
            presetId: nextPreset,
            pttBoard: board ?? pttBoard,
            url: url ?? feedUrl,
            subreddit: sub ?? subreddit
        )
    }

    private func copyText(_ value: String, field: String, label: String) {
        #if os(macOS)
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(value, forType: .string)
        #else
        UIPasteboard.general.string = value
        #endif
        copiedField = field
        model.say("\(label) copied")
    }

    private func createNormal() {
        guard !working else { return }
        let n = name.trimmingCharacters(in: .whitespaces)
        let p = needsPin ? pin : ""
        guard !n.isEmpty, !needsPin || p.count >= VaultPin.minLength else { return }
        working = true
        message = nil
        Task {
            defer { working = false }
            do {
                let encrypt = willEncrypt
                let hashed: JSONValue? = (needsPin && !encrypt) ? await Task.detached { VaultPin.hash(p) }.value : nil
                let made = encrypt ? try await Task.detached { try VaultKeys.create(pin: p) }.value : nil
                let changes = VaultChanges(
                    name: n,
                    pin: hashed.map { .some($0) },
                    encryption: made.map { .some($0.encryption) }
                )
                let vault = try await model.repo.createVaultLocal(ownerId: model.accountId, changes: changes)
                model.trackEvent("space_created")
                if let made {
                    model.trackEvent("space_encrypted")
                    model.repo.keyring.set(vault.id, key: made.key)
                }
                await model.refresh()
                if needsPin { await model.open(vault.id) }
                model.sync?.schedule(after: 0)
                model.say("Made \(n)")
                if let made {
                    recoveryVaultId = vault.id
                    recoveryKey = made.recoveryKey
                } else if let onCreatedVault {
                    onCreatedVault(vault.id)
                } else {
                    done()
                }
            } catch {
                message = "That space couldn't be created."
            }
        }
    }

    private func createFromFeed() {
        guard !working else { return }
        message = nil
        let chosenPreset = preset
        var resolvedBoard: String?
        var resolvedUrl: String?
        var resolvedSub: String?
        switch chosenPreset.mode {
        case "ptt":
            guard let b = PttFeeds.normalizeBoardName(pttBoard) else {
                message = "Pick a PTT board above or enter a valid board name (e.g. Gossiping, Stock, Soft_Job)."
                return
            }
            resolvedBoard = b
        case "reddit":
            guard let s = PttFeeds.normalizeRedditSubreddit(subreddit) else {
                message = "Enter a valid subreddit name (e.g. LocalLLaMA or r/programming)."
                return
            }
            resolvedSub = s
            resolvedUrl = "https://www.reddit.com/r/\(s)/.rss"
        case "rss":
            let u = feedUrl.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !u.isEmpty else {
                message = chosenPreset.id == "youtube"
                    ? "Paste a YouTube channel URL, @handle, or channel feed URL."
                    : "Paste a website, RSS, Atom, JSON Feed, or RSSHub URL."
                return
            }
            guard let safe = PttFeeds.normalizeFeedURL(u, presetId: chosenPreset.id) else {
                message = chosenPreset.id == "youtube"
                    ? "Enter a valid YouTube channel URL or @handle (e.g. @3blue1brown)."
                    : "Enter a valid public http(s) URL."
                return
            }
            resolvedUrl = safe.absoluteString
        default:
            break
        }

        let trimmedName = feedSpaceName.trimmingCharacters(in: .whitespacesAndNewlines)
        let finalName = trimmedName.isEmpty
            ? PttFeeds.suggestFeedSpaceName(presetId: chosenPreset.id, pttBoard: resolvedBoard ?? "", url: resolvedUrl ?? "", subreddit: resolvedSub ?? "")
            : String(trimmedName.prefix(80))
        let chosenTags = pttTags
        let chosenKeywords = Array(
            pttKeywords
                .components(separatedBy: CharacterSet(charactersIn: ",，\n"))
                .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
                .filter { !$0.isEmpty }
                .prefix(8)
        )
        let chosenMinPush = pttMinPush
        let chosenSkipAnn = pttSkipAnn

        working = true
        Task {
            defer { working = false }
            var createdVaultId: String?
            do {
                let created = try await model.api.createVault(
                    VaultChanges(name: finalName, chat: .some(Vault.ChatSettings(feed: Vault.FeedSettings(enabled: true))))
                )
                createdVaultId = created.id
                let feedRes: CreateSpaceFeedResponse
                switch chosenPreset.mode {
                case "ptt":
                    feedRes = try await model.api.createPttBoardFeed(
                        vaultId: created.id,
                        pttBoard: resolvedBoard!,
                        minPush: chosenMinPush,
                        skipAnnouncements: chosenSkipAnn,
                        titleTags: chosenTags,
                        keywords: chosenKeywords
                    )
                case "reddit":
                    feedRes = try await model.api.createRssFeed(
                        vaultId: created.id,
                        url: resolvedUrl!,
                        platform: "reddit",
                        title: "r/\(resolvedSub!)"
                    )
                case "rss":
                    feedRes = try await model.api.createRssFeed(
                        vaultId: created.id,
                        url: resolvedUrl!,
                        platform: chosenPreset.id == "youtube" ? "youtube" : nil
                    )
                default:
                    feedRes = try await model.api.createPushBridge(
                        vaultId: created.id,
                        platform: chosenPreset.platform,
                        title: chosenPreset.id == "ptt-live" ? "PyPtt Real-Time Bridge" : "\(chosenPreset.name) Push Bridge"
                    )
                }
                // Feed is attached — never delete the vault if local persist or sync blips transiently.
                createdVaultId = nil
                model.trackEvent("space_created")
                try? await model.repo.putVaults([created])
                await model.sync?.sync()
                await model.refresh()

                if chosenPreset.mode == "push", let tok = feedRes.token, !tok.isEmpty, let purl = feedRes.pushUrl, !purl.isEmpty {
                    createdBridge = CreatedFeedBridge(
                        vaultId: created.id,
                        spaceName: created.name,
                        presetId: chosenPreset.id,
                        token: tok,
                        pushUrl: purl
                    )
                    model.say("Created \(created.name) — copy your bridge token")
                } else {
                    let count = feedRes.imported ?? 0
                    if let err = feedRes.feed.lastError, !err.isEmpty {
                        model.say("Created \(created.name), first sync failed: \(err)")
                    } else if count > 0 {
                        model.say("Created \(created.name) · imported \(count) posts")
                    } else {
                        model.say("Created \(created.name)")
                    }
                    if let onCreatedVault { onCreatedVault(created.id) } else { done() }
                }
            } catch {
                if let vid = createdVaultId {
                    _ = try? await model.api.deleteVault(vid, fromDrive: false)
                }
                message = PttFeeds.friendlyError(error, fallback: "That feed space couldn't be created.")
            }
        }
    }
}

/// A hidden space, out of the app until its PIN is typed here; back to the list once it's open.
struct HiddenSpacePage: View {
    @Environment(AppModel.self) private var model
    let done: () -> Void
    @State private var pin = ""
    @State private var recovering = false
    @State private var recoveryKey = ""
    @State private var newPin = ""
    @State private var working = false
    @State private var message: String?

    var body: some View {
        Form {
            if recovering {
                Section {
                    TextField("Recovery key", text: $recoveryKey)
                        .autocorrectionDisabled()
                        #if os(iOS)
                        .textInputAutocapitalization(.characters)
                        #endif
                    PinField("New PIN", text: $newPin, onSubmit: recover)
                    Button("Recover and open", action: recover).disabled(recoveryKey.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || newPin.count < VaultPin.minLength || working)
                    Button("Use PIN instead") {
                        recovering = false
                        recoveryKey = ""
                        newPin = ""
                        message = nil
                    }
                    .foregroundStyle(Theme.muted)
                    if let message { Text(message).foregroundStyle(Theme.alert) }
                } footer: {
                    Text("Enter the recovery key shown when this hidden space was encrypted, along with a new PIN.")
                }
            } else {
                Section {
                    PinField("PIN", text: $pin, onSubmit: open)
                    Button("Unlock", action: open).disabled(pin.isEmpty || working)
                    Button("Forgot PIN?") {
                        recovering = true
                        message = nil
                    }
                    .foregroundStyle(Theme.muted)
                    if let message { Text(message).foregroundStyle(Theme.alert) }
                } footer: {
                    Text("A hidden space stays out of the app until its PIN is entered here.")
                }
            }
        }
        .themedForm()
        .navigationTitle("Open a hidden space")
    }

    private func open() {
        let entered = pin
        pin = ""
        working = true
        Task {
            defer { working = false }
            message = await model.unlockHidden(pin: entered).problem
            if message == nil { done() }
        }
    }

    private func recover() {
        let key = recoveryKey.trimmingCharacters(in: .whitespacesAndNewlines)
        let nextPin = newPin
        guard !key.isEmpty, nextPin.count >= VaultPin.minLength else { return }
        working = true
        message = nil
        Task {
            defer { working = false }
            let candidates = model.vaults.filter { $0.hidden && $0.isEncrypted && !$0.isMemberCopy && model.lockedVaults.contains($0.id) }
            do {
                for vault in candidates {
                    if try await VaultEncryption(model: model).recover(vault, recoveryKey: key, newPin: nextPin) {
                        done()
                        return
                    }
                }
                message = "That recovery key didn't match any locked hidden space."
            } catch {
                message = (error as? LocalizedError)?.errorDescription ?? (error as? APIError == .offline ? "Connect to the internet to recover this space." : "That didn't work. Try again.")
            }
        }
    }
}

/// A folder: its name and its spaces, and Delete; with no `id`, a new one. Synced across the account's devices.
struct FolderPage: View {
    @Environment(AppModel.self) private var model
    let id: String?
    let done: () -> Void
    @State private var name = ""
    @State private var picked: Set<String> = []
    /// Those in the folder as it was opened, listed first so they're found among hundreds; a tick doesn't move a space.
    @State private var inAtOpen: Set<String> = []
    @State private var query = ""
    @State private var loaded = false

    var body: some View {
        let folder = id.flatMap { id in model.chatFolders.first { $0.id == id } }
        let words = query.trimmingCharacters(in: .whitespaces).lowercased()
        let locked = model.lockedVaults
        let spaces = model.shownVaults.filter { inAtOpen.contains($0.id) } + model.shownVaults.filter { !inAtOpen.contains($0.id) }
        let found = words.isEmpty ? spaces : spaces.filter { v in
            v.resolveLockedDisplay(locked: locked.contains(v.id)).name.lowercased().contains(words)
        }
        Form {
            Section { TextField("Folder name (e.g. Work, Family)…", text: $name) }
            Section("Spaces in it (\(picked.count))") {
                ListSearch(prompt: "Search spaces", text: $query)
                if !words.isEmpty && found.isEmpty { Text("No space is called that.").foregroundStyle(Theme.muted) }
                ForEach(found) { v in
                    let isLocked = locked.contains(v.id)
                    let label = v.resolveLockedDisplay(locked: isLocked).name
                    Toggle(isOn: Binding(get: { picked.contains(v.id) }, set: { on in if on { picked.insert(v.id) } else { picked.remove(v.id) } })) {
                        Text(label + (!isLocked && (v.members ?? 1) > 1 ? " (\(v.members!) members)" : ""))
                    }
                }
            }
            if let folder {
                ShareFolderSectionView(folder: folder)
            }
            Section {
                Button(folder == nil ? "Add folder" : "Save") { save(folder) }
                    .disabled(name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || picked.isEmpty)
                if let folder {
                    Button("Delete folder", role: .destructive) {
                        model.saveChatFolders(model.chatFolders.filter { $0.id != folder.id })
                        model.say("Deleted “\(folder.name)”")
                        done()
                    }
                }
            }
        }
        .themedForm()
        .navigationTitle(folder?.name ?? "New folder")
        .onAppear {
            guard !loaded else { return }
            loaded = true
            if let folder { name = folder.name; picked = Set(folder.vaultIds); inAtOpen = picked }
        }
    }

    private func save(_ folder: ChatFolder?) {
        let clean = String(name.trimmingCharacters(in: .whitespacesAndNewlines).prefix(40))
        guard !clean.isEmpty, !picked.isEmpty else { return }
        let ids = Array(picked)
        if let folder {
            model.saveChatFolders(model.chatFolders.map { $0.id == folder.id ? ChatFolder(id: $0.id, name: clean, vaultIds: ids) : $0 })
            model.say("Updated “\(clean)”")
        } else {
            let fid = "f-\(UUID().uuidString.prefix(8).lowercased())"
            model.saveChatFolders(model.chatFolders + [ChatFolder(id: fid, name: clean, vaultIds: ids)])
            model.say("Created folder “\(clean)”")
        }
        done()
    }
}

/// The recovery key of a vault just encrypted, shown once.
struct RecoveryKeySheet: View {
    @Environment(\.dismiss) private var dismiss
    let key: String

    var body: some View {
        VStack(spacing: 16) {
            Image(systemName: "key.fill").font(.largeTitle).foregroundStyle(Theme.accent)
            Text("Save this recovery key").font(.title2.bold())
            Text("It's the only way into this space if the PIN is forgotten. It isn't stored anywhere, and won't be shown again.")
                .multilineTextAlignment(.center).foregroundStyle(Theme.muted)
            Text(key).font(.title3.monospaced()).multilineTextAlignment(.center).fixedSize(horizontal: false, vertical: true).textSelection(.enabled).padding().background(RoundedRectangle(cornerRadius: 10).fill(Theme.sunken))
            HStack {
                Button("Copy") { Clipboard.copy(key) }
                Button("I saved it") { dismiss() }.prominentOnAccent()
            }
        }
        .padding(24)
        .frame(minWidth: 380)
        .interactiveDismissDisabled()
    }
}

/// Places the optional macOS space-back button to the left of `.macSerifTitle` so both locked and unlocked views keep it.
private struct VaultDetailHeader: ViewModifier {
    let vaultId: String
    let title: String
    let showSpaceBack: Bool

    func body(content: Content) -> some View {
        content.macSerifTitle(title, backVaultId: showSpaceBack ? vaultId : nil)
    }
}

/// A vault's settings, as the web app's VaultSettings and VaultPeopleSection: its name, the lock (a PIN, encryption,
/// members' own PINs, hidden), AI access, and who's in it.
struct VaultDetail: View {
    enum SectionRoute: Hashable, Identifiable, Sendable {
        case feeds, general, people, privacy, preferences
        var id: Self { self }
    }

    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    let id: String
    var titleOverride: String? = nil
    var showSpaceBack: Bool = false
    var forcedSection: SectionRoute? = nil
    var onBackFromForcedSection: (() -> Void)? = nil
    @State private var name = ""
    @State private var editingName = false
    @State private var pin = ""
    @State private var editingPin = false
    @State private var currentPin = ""
    @State private var encryptingNow = false
    @State private var newLockTier: PrivacyTier = .locked
    @State private var busy: String?
    @State private var recoveryKey: String?
    @State private var confirmStop = false
    @State private var stopPin = ""
    @State private var confirmRemove = false
    @State private var deviceOn = false
    @State private var roomDescription = ""
    @State private var customSpaceIcon = ""
    @State private var editingCustomIcon = false
    @State private var editingDesc = false
    @State private var disguiseName = ""
    @State private var disguiseIcon = ""
    @State private var disguisePreview = ""

    var body: some View {
        if let vault = model.vault(id) {
            if !vault.isWithheld && model.lockedVaults.contains(vault.id) {
                if vault.hidden {
                    Theme.bg.ignoresSafeArea()
                        .task(id: vault.id) { dismiss() }
                } else {
                    UnlockView(vault: vault)
                        .modifier(VaultDetailHeader(
                            vaultId: id,
                            title: vault.resolveLockedDisplay(locked: true).name,
                            showSpaceBack: showSpaceBack
                        ))
                }
            } else {
                let owner = vault.isOwner
                let admin = vault.isAdmin
                let hasFeedCards = model.index.live.contains { $0.vaultId == vault.id && $0.feed != nil }
                let showFeedsGroup = !vault.isWithheld && (vault.isFeedSpace || hasFeedCards)
                let showLockControls = vault.isPrivate || vault.isEncrypted || vault.isWithheld || model.isFeatureEnabled(FeatureFlags.privateSpaces)
                let showCloudToggles = owner && !vault.isEncrypted && !vault.isWithheld
                let showAiAccess = owner && !vault.isEncrypted && !vault.isWithheld && !vault.isFeedSpace && model.isFeatureEnabled(FeatureFlags.aiMcp)
                let canShowForced: Bool = {
                    guard let forced = forcedSection else { return false }
                    if vault.isWithheld { return forced == .people }
                    if forced == .feeds { return showFeedsGroup && admin && !model.viewOnly }
                    if forced == .privacy { return showLockControls || showCloudToggles || showAiAccess }
                    return true
                }()
                Group {
                    if let forced = forcedSection, canShowForced {
                        forcedSectionView(
                            forced,
                            vault: vault,
                            owner: owner,
                            admin: admin,
                            showLockControls: showLockControls,
                            showCloudToggles: showCloudToggles,
                            showAiAccess: showAiAccess
                        )
                        .id(forced)
                        .environment(\.settingsBack, onBackFromForcedSection)
                    } else {
                        spaceSettingsHub(
                            vault: vault,
                            owner: owner,
                            admin: admin,
                            showFeedsGroup: showFeedsGroup,
                            showLockControls: showLockControls,
                            showCloudToggles: showCloudToggles,
                            showAiAccess: showAiAccess
                        )
                    }
                }
                .onChange(of: id, initial: true) {
                    if let v = model.vault(id) { resetDrafts(for: v) }
                }
                .sheet(id: $recoveryKey) { key in RecoveryKeySheet(key: key) }
                .alert("Stop encrypting \(vault.name)?", isPresented: $confirmStop) {
                    SecureField("PIN to keep locking (optional)", text: $stopPin)
                    Button("Stop encrypting") {
                        let keepPin = stopPin.trimmingCharacters(in: .whitespacesAndNewlines)
                        stopPin = ""
                        if !keepPin.isEmpty && keepPin.count < VaultPin.minLength {
                            model.say("A PIN needs at least \(VaultPin.minLength) characters.")
                            return
                        }
                        step("Decrypting…") {
                            try await VaultEncryption(model: model).decrypt(vault, stopPin: keepPin.isEmpty ? nil : keepPin)
                            deviceOn = false
                            model.say(keepPin.isEmpty ? "Space is no longer encrypted or locked" : "Space is no longer encrypted")
                        }
                    }
                    Button("Cancel", role: .cancel) { stopPin = "" }
                } message: {
                    Text("Its cards, photos and files will be decrypted and stored readable again. Enter a PIN if you still want to keep it locked with a PIN, or leave blank to remove the lock too.")
                }
                .confirmationDialog("Remove the PIN from \(vault.name)?", isPresented: $confirmRemove) {
                    Button("Remove PIN", role: .destructive) { removePin(vault) }
                } message: {
                    Text(vault.isEncrypted ? "Its cards, photos and files will be decrypted and stored readable again." : "It won't be private any more.")
                }
            }
        } else {
            ContentUnavailableView("Not found", systemImage: "questionmark.folder")
        }
    }

    @ViewBuilder
    private func spaceSettingsHub(
        vault: Vault,
        owner: Bool,
        admin: Bool,
        showFeedsGroup: Bool,
        showLockControls: Bool,
        showCloudToggles: Bool,
        showAiAccess: Bool
    ) -> some View {
        Form {
            if showFeedsGroup {
                Section("Feeds") {
                    if admin && !model.viewOnly {
                        NavigationLink {
                            FeedSourcesHubView(vaultId: vault.id)
                        } label: {
                            SpaceSettingsHubRow(
                                icon: "dot.radiowaves.up.forward",
                                title: "Sources & sync",
                                summary: feedsSourcesSummary(vault)
                            )
                        }
                        .buttonStyle(.plain)
                        if vault.isFeedSpace && !vault.isEncrypted {
                            NavigationLink {
                                FeedReaderSettingsView(vaultId: vault.id)
                            } label: {
                                SpaceSettingsHubRow(
                                    icon: "line.3.horizontal.decrease.circle",
                                    title: "Reader",
                                    summary: feedsReaderSummary(vault)
                                )
                            }
                            .buttonStyle(.plain)
                        }
                    }
                    if !model.viewOnly {
                        NavigationLink {
                            FeedAlgorithmSettingsView(vaultId: vault.id)
                        } label: {
                            SpaceSettingsHubRow(
                                icon: "sparkles",
                                title: "Feed algorithm",
                                summary: "Interest prompt, AI digest automation, morning briefing, source weights"
                            )
                        }
                        .buttonStyle(.plain)
                    }
                }
            }

            Section("Space") {
                if !vault.isWithheld {
                    NavigationLink {
                        spaceGeneralPage(vault, admin: admin)
                    } label: {
                        SpaceSettingsHubRow(
                            icon: "gearshape",
                            title: "General",
                            summary: vault.isFeedSpace
                                ? "Name, icon, delete space"
                                : "Name, icon, layout, room rules, auto-archive"
                        )
                    }
                    .buttonStyle(.plain)
                }
                NavigationLink {
                    spacePeoplePage(vault)
                } label: {
                    let memberCount = max(1, vault.members ?? 1)
                    SpaceSettingsHubRow(
                        icon: "person.2",
                        title: "People & sharing",
                        summary: memberCount <= 1 ? "Just you" : "\(memberCount) members"
                    )
                }
                .buttonStyle(.plain)
            }

            if showLockControls || showCloudToggles || showAiAccess || !vault.isWithheld {
                Section("Privacy & device") {
                    if showLockControls || showCloudToggles || showAiAccess {
                        NavigationLink {
                            spacePrivacyPage(vault, owner: owner, showLockControls: showLockControls, showCloudToggles: showCloudToggles, showAiAccess: showAiAccess)
                        } label: {
                            SpaceSettingsHubRow(
                                icon: "lock.shield",
                                title: "Privacy & AI",
                                summary: privacySummary(vault)
                            )
                        }
                        .buttonStyle(.plain)
                    }
                    if !vault.isWithheld {
                        NavigationLink {
                            spacePreferencesPage(vault)
                        } label: {
                            SpaceSettingsHubRow(
                                icon: "bell",
                                title: "Just for you",
                                summary: "Notifications for this space, location on this device"
                            )
                        }
                        .buttonStyle(.plain)
                        if !showFeedsGroup && admin {
                            NavigationLink {
                                FeedSourcesHubView(vaultId: vault.id)
                            } label: {
                                SpaceSettingsHubRow(
                                    icon: "dot.radiowaves.up.forward",
                                    title: "Feed sources",
                                    summary: "Connect RSS, PTT, Dcard, or push bridges"
                                )
                            }
                            .buttonStyle(.plain)
                        }
                    }
                }
            }

            if let busy { Section { HStack { ProgressView(); Text(busy) } } }
        }
        .themedForm()
        .modifier(VaultDetailHeader(
            vaultId: id,
            title: titleOverride ?? vault.name,
            showSpaceBack: showSpaceBack
        ))
    }

    @ViewBuilder
    private func forcedSectionView(
        _ section: SectionRoute,
        vault: Vault,
        owner: Bool,
        admin: Bool,
        showLockControls: Bool,
        showCloudToggles: Bool,
        showAiAccess: Bool
    ) -> some View {
        switch section {
        case .feeds:
            FeedSourcesHubView(vaultId: vault.id)
        case .general:
            spaceGeneralPage(vault, admin: admin, title: "\(vault.name) · General", useSerifBackTitle: true)
        case .people:
            spacePeoplePage(vault, title: "\(vault.name) · People & sharing", useSerifBackTitle: true)
        case .privacy:
            spacePrivacyPage(
                vault,
                owner: owner,
                showLockControls: showLockControls,
                showCloudToggles: showCloudToggles,
                showAiAccess: showAiAccess,
                title: "\(vault.name) · Privacy & AI",
                useSerifBackTitle: true
            )
        case .preferences:
            spacePreferencesPage(vault, title: "\(vault.name) · Just for you", useSerifBackTitle: true)
        }
    }

    @ViewBuilder
    private func sectionTitled<Content: View>(_ title: String, useSerifBackTitle: Bool, @ViewBuilder content: () -> Content) -> some View {
        if useSerifBackTitle {
            content()
                .macSerifTitle(title, inlineOnIOS: true, showSettingsBack: onBackFromForcedSection != nil)
        } else {
            content()
                .navigationTitle(title)
                #if os(iOS)
                .navigationBarTitleDisplayMode(.inline)
                #endif
        }
    }

    @ViewBuilder
    private func spacePeoplePage(_ vault: Vault, title: String = "People & sharing", useSerifBackTitle: Bool = false) -> some View {
        sectionTitled(title, useSerifBackTitle: useSerifBackTitle) {
            Form {
                VaultPeopleSection(vault: vault)
            }
            .themedForm()
        }
    }

    @ViewBuilder
    private func spacePreferencesPage(_ vault: Vault, title: String = "Just for you", useSerifBackTitle: Bool = false) -> some View {
        sectionTitled(title, useSerifBackTitle: useSerifBackTitle) {
            Form {
                Section("Just for you") {
                    if (vault.members ?? 1) > 1 {
                        VaultNotifyRows(vault: vault)
                    }
                    placeChoiceRow(vault)
                }
            }
            .themedForm()
        }
    }

    private func feedsSourcesSummary(_ vault: Vault) -> String {
        if let boards = vault.chat?.feed?.dcardBoards, !boards.isEmpty {
            let names = boards.prefix(3).map { DcardFeeds.forumDisplayName(alias: $0) }.joined(separator: ", ")
            return "Dcard: \(names) · sources, refetch & clear"
        }
        return "Connected RSS, PTT, Dcard & push bridges, refetch & clear"
    }

    private func feedsReaderSummary(_ vault: Vault) -> String {
        let fs = vault.chat?.feed
        var parts: [String] = [fs?.defaultMode == "latest" ? "Latest view" : "For You view"]
        if let days = fs?.retentionDays, days > 0 { parts.append("Auto-prune \(days)d") }
        if fs?.calmMode == true { parts.append("Calm mode") }
        let mutedCount = (fs?.mutedKeywords?.count ?? 0) + (fs?.mutedAuthors?.count ?? 0)
        if mutedCount > 0 { parts.append("\(mutedCount) muted") }
        return parts.joined(separator: " · ")
    }

    private func privacySummary(_ vault: Vault) -> String {
        var parts: [String] = [vault.isEncrypted ? "Encrypted" : (vault.isPrivate ? "Locked with PIN" : "Open")]
        if vault.hidden { parts.append("Hidden") }
        if !vault.isFeedSpace && !vault.isEncrypted { parts.append("AI: \(vault.ai_access.label)") }
        return parts.joined(separator: " · ")
    }

    @ViewBuilder
    private func spaceGeneralPage(_ vault: Vault, admin: Bool, title: String = "General", useSerifBackTitle: Bool = false) -> some View {
        sectionTitled(title, useSerifBackTitle: useSerifBackTitle) {
            Form {
                Section("This space") {
                    if admin {
                        if editingName {
                            let trimmed = name.trimmingCharacters(in: .whitespaces)
                            HStack {
                                TextField("Space name", text: $name)
                                Button("Save") {
                                    change(vault, VaultChanges(name: trimmed), done: "Renamed") {
                                        editingName = false
                                    }
                                }
                                .disabled(trimmed.isEmpty || trimmed == vault.name || busy != nil)
                                Button("Cancel") {
                                    name = vault.name
                                    editingName = false
                                }
                                .foregroundStyle(Theme.muted)
                            }
                            .buttonStyle(.borderless)
                        } else {
                            HStack {
                                VStack(alignment: .leading, spacing: 2) {
                                    Text("Name").font(.caption).foregroundStyle(Theme.muted)
                                    Text(vault.name)
                                }
                                Spacer()
                                Button("Rename") {
                                    name = vault.name
                                    editingName = true
                                }
                                .buttonStyle(.borderless)
                            }
                        }
                        if !vault.isFeedSpace {
                            let currentLayout = vault.chat?.defaultLayout ?? "list"
                            let allowedLayouts = Vault.ChatSettings.defaultLayoutOptions.filter { opt in
                                if opt.id == currentLayout { return true }
                                switch opt.id {
                                case "board": return model.isFeatureEnabled(FeatureFlags.boards)
                                case "calendar", "timeline": return model.isFeatureEnabled(FeatureFlags.planning)
                                default: return true
                                }
                            }
                            if allowedLayouts.count > 1 {
                                Picker("Default layout", selection: Binding(
                                    get: { currentLayout },
                                    set: { next in
                                        var updated = vault.chat ?? Vault.ChatSettings()
                                        updated.defaultLayout = next == "list" ? nil : next
                                        change(vault, VaultChanges(chat: .some(updated.normalized)), done: "Default layout updated")
                                    }
                                )) {
                                    ForEach(allowedLayouts, id: \.id) { opt in
                                        Text(opt.label).tag(opt.id)
                                    }
                                }
                            }
                        }
                        spaceIconPicker(vault)
                    } else if !vault.isFeedSpace, let layout = vault.chat?.defaultLayout, let opt = Vault.ChatSettings.defaultLayoutOptions.first(where: { $0.id == layout }) {
                        LabeledContent("Default layout", value: opt.label)
                    }
                    if !vault.isFeedSpace && ((vault.members ?? 1) > 1 || vault.chat?.hasRoomSettings == true) {
                        roomControls(vault)
                    }
                    if !vault.isFeedSpace {
                        retentionRows(vault)
                    }
                }
                if !vault.isFeedSpace, vault.chat?.telegram != nil {
                    TelegramSpaceSection(vault: vault)
                }
                if vault.owner_id == model.accountId && !vault.isBuiltIn {
                    DeleteSpaceSection(vault: vault)
                }
            }
            .themedForm()
        }
    }

    @ViewBuilder
    private func spacePrivacyPage(
        _ vault: Vault,
        owner: Bool,
        showLockControls: Bool,
        showCloudToggles: Bool,
        showAiAccess: Bool,
        title: String = "Privacy & AI",
        useSerifBackTitle: Bool = false
    ) -> some View {
        sectionTitled(title, useSerifBackTitle: useSerifBackTitle) {
            Form {
                Section("Privacy") {
                    if showLockControls {
                        lock(vault)
                    }
                    if showCloudToggles {
                        if vault.isPrivate { PrivacyTiersNote() }
                        Toggle(isOn: Binding(
                            get: { vault.allowsCloudTranslate },
                            set: { on in change(vault, VaultChanges(cloud_translate: on), done: on ? "Cloud translation turned on" : "Cloud translation turned off") }
                        )) {
                            Text("Cloud translation")
                            Text("Uses the server's translator for higher quality; when off, only on-device translation is used and cached server translations for this space are deleted.")
                        }
                        Toggle(isOn: Binding(
                            get: { vault.allowsPhotoOcr },
                            set: { on in change(vault, VaultChanges(photo_ocr: on), done: on ? "Photo search & OCR turned on" : "Photo search & OCR turned off") }
                        )) {
                            Text("Photo search & OCR")
                            Text("Recognizes text and scenes in photos for search; turning off deletes existing scan results for this space.")
                        }
                    }
                    if showAiAccess {
                        if vault.isPrivate {
                            Picker("AI access", selection: Binding(
                                get: { vault.ai_access },
                                set: { a in change(vault, VaultChanges(ai_access: a == .off ? .default : Vault.AIAccessSetting(rawValue: a.rawValue) ?? .default), done: "AI access changed") }
                            )) {
                                Text("Off (default)").tag(Vault.AIAccess.off)
                                Text("Read").tag(Vault.AIAccess.read)
                                Text("Read and write").tag(Vault.AIAccess.write)
                            }
                            Text("Screen-Locked spaces default to off and don't follow your account default.")
                                .font(.caption).foregroundStyle(Theme.muted)
                        } else {
                            let defaultLabel = vault.ai_access_override == nil ? "Default (\(vault.ai_access.label))" : "Default"
                            Picker("AI access", selection: Binding(get: { vault.aiAccessSetting }, set: { a in change(vault, VaultChanges(ai_access: a), done: "AI access changed") })) {
                                Text(defaultLabel).tag(Vault.AIAccessSetting.default)
                                Text("Off").tag(Vault.AIAccessSetting.off)
                                Text("Read").tag(Vault.AIAccessSetting.read)
                                Text("Read and write").tag(Vault.AIAccessSetting.write)
                            }
                        }
                        AiTemporarySessionControls(vault: vault)
                    }
                }
            }
            .themedForm()
        }
    }

    private func resetDrafts(for vault: Vault) {
        editingName = false
        editingDesc = false
        editingPin = false
        encryptingNow = false
        pin = ""
        currentPin = ""
        stopPin = ""
        name = vault.name
        roomDescription = vault.chat?.description ?? ""
        disguiseName = vault.locked_display?.name ?? ""
        disguiseIcon = vault.locked_display?.icon ?? ""
        disguisePreview = vault.locked_display?.preview ?? ""
        deviceOn = model.account.map { DeviceUnlock.isOn($0.id, vault.id) } ?? false
    }

    @ViewBuilder
    private func spaceIconPicker(_ vault: Vault) -> some View {
        let current = vault.chat?.icon
        VStack(alignment: .leading, spacing: 8) {
            HStack {
                Text("Space icon")
                Spacer()
                if let current {
                    Text(current).font(.system(size: 18))
                    Button("Clear") { setSpaceIcon(vault, nil, done: "Space icon cleared") }
                    .buttonStyle(.borderless)
                    .foregroundStyle(Theme.muted)
                } else {
                    Text("Default").foregroundStyle(Theme.muted)
                }
            }
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 6) {
                    ForEach(Presence.spaceIconPresets, id: \.self) { emoji in
                        let selected = current == emoji
                        Button {
                            setSpaceIcon(vault, emoji, done: "Space icon updated")
                        } label: {
                            Text(emoji)
                                .font(.system(size: 18))
                                .frame(width: 32, height: 32)
                                .background(Circle().fill(selected ? Theme.accentSoft : Theme.sunken))
                                .overlay(Circle().stroke(selected ? Theme.accent : .clear, lineWidth: 1.5))
                        }
                        .buttonStyle(.plain)
                    }
                    Button {
                        editingCustomIcon.toggle()
                    } label: {
                        Text("+ Custom")
                            .font(.caption.weight(.medium))
                            .foregroundStyle(editingCustomIcon ? Theme.accent : Theme.text)
                            .padding(.horizontal, 10)
                            .frame(height: 32)
                            .background(Capsule().fill(editingCustomIcon ? Theme.accentSoft : Theme.sunken))
                            .overlay(Capsule().stroke(editingCustomIcon ? Theme.accent : Theme.line, lineWidth: 1))
                    }
                    .buttonStyle(.plain)
                }
            }
            if editingCustomIcon {
                HStack {
                    let trimmedIcon = customSpaceIcon.trimmingCharacters(in: .whitespacesAndNewlines)
                    let isValidIcon = !trimmedIcon.isEmpty && trimmedIcon.utf16.count <= 16
                    TextField("Custom emoji…", text: $customSpaceIcon)
                    Button("Set") {
                        guard isValidIcon else { return }
                        customSpaceIcon = ""
                        editingCustomIcon = false
                        setSpaceIcon(vault, trimmedIcon, done: "Space icon updated")
                    }
                    .disabled(!isValidIcon)
                    Button("Cancel") {
                        customSpaceIcon = ""
                        editingCustomIcon = false
                    }
                }
            }
        }
    }

    private func setSpaceIcon(_ vault: Vault, _ icon: String?, done: String) {
        var chat = vault.chat ?? Vault.ChatSettings()
        chat.icon = icon
        change(vault, VaultChanges(chat: .some(chat.normalized)), done: done)
    }

    @ViewBuilder
    private func roomControls(_ vault: Vault) -> some View {
        let chat = vault.chat ?? Vault.ChatSettings()
        if vault.isAdmin {
            if editingDesc {
                HStack {
                    TextField("Room description or topic…", text: $roomDescription)
                    Button("Save") {
                        var next = chat
                        let trimmed = roomDescription.trimmingCharacters(in: .whitespacesAndNewlines)
                        next.description = trimmed.isEmpty ? nil : String(trimmed.prefix(280))
                        change(vault, VaultChanges(chat: .some(next.normalized)), done: "Room description updated") {
                            editingDesc = false
                        }
                    }
                    .disabled(roomDescription.trimmingCharacters(in: .whitespacesAndNewlines) == (chat.description ?? "") || busy != nil)
                    Button("Cancel") {
                        roomDescription = chat.description ?? ""
                        editingDesc = false
                    }
                    .foregroundStyle(Theme.muted)
                }
                .buttonStyle(.borderless)
            } else {
                HStack {
                    VStack(alignment: .leading, spacing: 2) {
                        Text("Description").font(.caption).foregroundStyle(Theme.muted)
                        Text(chat.description ?? "Not set").foregroundStyle(chat.description == nil ? Theme.muted : Theme.text)
                    }
                    Spacer()
                    Button(chat.description == nil ? "Add" : "Edit") {
                        roomDescription = chat.description ?? ""
                        editingDesc = true
                    }
                    .buttonStyle(.borderless)
                }
            }
            Toggle("Only admins can post (broadcast mode)", isOn: Binding(
                get: { chat.onlyAdminsPost == true },
                set: { on in
                    var next = chat
                    next.onlyAdminsPost = on ? true : nil
                    change(vault, VaultChanges(chat: .some(next.normalized)), done: on ? "Only admins can post" : "Editors can post again")
                }
            ))
            Toggle("Only admins can pin messages", isOn: Binding(
                get: { chat.onlyAdminsPin == true },
                set: { on in
                    var next = chat
                    next.onlyAdminsPin = on ? true : nil
                    change(vault, VaultChanges(chat: .some(next.normalized)), done: on ? "Only admins can pin" : "Editors can pin")
                }
            ))
            Toggle("Share photo locations", isOn: Binding(
                get: { chat.sharePlaces == true },
                set: { on in
                    var next = chat
                    next.sharePlaces = on ? true : nil
                    change(vault, VaultChanges(chat: .some(next.normalized)), done: on ? "Photo locations shared with members" : "Photo locations private to uploader")
                }
            ))
            Picker("Slow mode (non-admins)", selection: Binding(
                get: { chat.slowModeSeconds ?? 0 },
                set: { sec in
                    var next = chat
                    next.slowModeSeconds = sec > 0 ? sec : nil
                    change(vault, VaultChanges(chat: .some(next.normalized)), done: sec > 0 ? "Slow mode updated" : "Slow mode off")
                }
            )) {
                ForEach(Vault.ChatSettings.slowModeOptions, id: \.seconds) { opt in
                    Text(opt.label).tag(opt.seconds)
                }
            }
        } else {
            let rules: [String] = [
                chat.onlyAdminsPost == true ? "Only admins can post" : nil,
                chat.onlyAdminsPin == true ? "Only admins can pin" : nil,
                (chat.slowModeSeconds ?? 0) > 0 ? "Slow mode: \(chat.slowModeSeconds!)s" : nil,
                (chat.autoDeleteSeconds ?? 0) > 0 ? "Auto-delete: \(Vault.ChatSettings.formatDuration(chat.autoDeleteSeconds!))" : nil,
            ].compactMap { $0 }
            if let desc = chat.description { Text(desc).foregroundStyle(Theme.muted) }
            if !rules.isEmpty { Text(rules.joined(separator: " · ")).font(.caption).foregroundStyle(Theme.muted) }
        }
    }

    @ViewBuilder
    private func retentionRows(_ vault: Vault) -> some View {
        let chat = vault.chat ?? Vault.ChatSettings()
        let days = chat.archiveDoneDays ?? 0
        if vault.isAdmin {
            Picker("Archive done todos", selection: Binding(
                get: { days },
                set: { nextDays in
                    var next = chat
                    next.archiveDoneDays = nextDays > 0 ? nextDays : nil
                    let label = Vault.ChatSettings.archiveDoneLabel(nextDays).lowercased()
                    change(vault, VaultChanges(chat: .some(next.normalized)), done: nextDays > 0 ? "Done todos archived \(label)" : "Done todos stay where they are")
                }
            )) {
                ForEach(Vault.ChatSettings.archiveDoneOptions, id: \.days) { opt in
                    Text(opt.label).tag(opt.days)
                }
                if !Vault.ChatSettings.archiveDoneOptions.contains(where: { $0.days == days }) {
                    Text("After \(days) days").tag(days)
                }
            }
            Text("A todo left done and unchanged that long moves to the Archive, for everyone in this space: still found by search, and brought back from its menu.")
                .font(.caption).foregroundStyle(Theme.muted)
            Picker("Auto-delete messages", selection: Binding(
                get: { chat.autoDeleteSeconds ?? 0 },
                set: { sec in
                    var next = chat
                    next.autoDeleteSeconds = sec > 0 ? sec : nil
                    change(vault, VaultChanges(chat: .some(next.normalized)), done: sec > 0 ? "Auto-delete set to \(Vault.ChatSettings.formatDuration(sec))" : "Auto-delete off")
                }
            )) {
                ForEach(Vault.ChatSettings.autoDeleteOptions, id: \.seconds) { opt in
                    Text(opt.label).tag(opt.seconds)
                }
                if let seconds = chat.autoDeleteSeconds, seconds > 0, !Vault.ChatSettings.autoDeleteOptions.contains(where: { $0.seconds == seconds }) {
                    Text("After \(Vault.ChatSettings.formatDuration(seconds))").tag(seconds)
                }
            }
            Text("Automatically deletes unpinned entries after this time for everyone in this space.")
                .font(.caption).foregroundStyle(Theme.muted)
        } else if days > 0 {
            Text("Done todos left unchanged move to the Archive \(Vault.ChatSettings.archiveDoneLabel(days).lowercased()).")
                .font(.callout)
                .foregroundStyle(Theme.muted)
        }
    }

    @ViewBuilder
    private func placeChoiceRow(_ vault: Vault) -> some View {
        let prefs = DisplayPrefs.shared
        let defaultWord = prefs.addPlace == "on" ? "On" : "Off"
        Picker("Add location to new entries", selection: Binding(
            get: { prefs.placeChoices[vault.id] ?? "default" },
            set: { next in
                if next == "on" {
                    Task {
                        do {
                            _ = try await LocationFetcher.shared.fetch()
                            prefs.setPlaceChoice(vault.id, "on")
                        } catch LocationFetcher.FetchError.denied {
                            model.say("Location access is turned off. Allow it in Settings.")
                        } catch {
                            prefs.setPlaceChoice(vault.id, "on")
                        }
                    }
                } else {
                    prefs.setPlaceChoice(vault.id, next == "off" ? "off" : nil)
                }
            }
        )) {
            Text("Default (\(defaultWord))").tag("default")
            Text("On").tag("on")
            Text("Off").tag("off")
        }
        Text("Whether entries you write in this space on this device get where they were written.")
            .font(.caption).foregroundStyle(Theme.muted)
    }

    @ViewBuilder
    private func lock(_ vault: Vault) -> some View {
        let owner = vault.isOwner
        let isDefault = owner && (vault.isDefault(of: model.accountId) || vault.isReports(of: model.accountId))
        if vault.isEncrypted {
            Text(vault.isMemberCopy
                ? "End-to-end encrypted. Your PIN holds your copy of its key."
                : "End-to-end encrypted. Only devices where the PIN is entered\((vault.members ?? 1) > 1 ? ", yours or that of someone you let in," : "") can read this space.")
                .font(.callout).foregroundStyle(Theme.muted)
        }
        if vault.isMemberCopy && vault.encryption?["member"]?.isNull != false {
            // A member who hasn't asked for its key yet.
            PinField("Your PIN", text: $pin)
            Button("Set PIN and ask for its key") {
                let p = pin
                pin = ""
                step("Asking…") { try await VaultEncryption(model: model).askForKey(vault, pin: p); model.say("Asked for its key") }
            }
            .disabled(pin.count < VaultPin.minLength)
        } else if !isDefault {
            if let pub = vault.encryption?["member"]?["public"]?.stringValue, vault.isWithheld {
                Text("Asked for its key. Compare this code with the owner's: \(VaultKeys.keyCode(pub))").font(.callout)
            }
            if editingPin {
                if !vault.isPrivate && owner {
                    PrivacyTierPicker(selected: $newLockTier, tiers: vault.isFeedSpace ? [.locked] : [.locked, .encrypted])
                }
                PinField(vault.isPrivate ? "New PIN" : "PIN", text: $pin)
                InlineFormActions(
                    confirm: vault.isPrivate ? "Save PIN" : owner ? ((!vault.isFeedSpace && newLockTier == .encrypted) ? "Encrypt space" : "Lock space") : "Lock with my PIN",
                    disabled: pin.count < VaultPin.minLength || busy != nil,
                    onConfirm: {
                        if vault.isFeedSpace { newLockTier = .locked }
                        setPin(vault) { editingPin = false }
                    },
                    onCancel: { pin = ""; editingPin = false }
                )
            } else {
                HStack {
                    VStack(alignment: .leading, spacing: 2) {
                        Text("Privacy level")
                        Text(vault.privacyTier.label)
                            .font(.caption).foregroundStyle(Theme.muted)
                    }
                    Spacer()
                    Button(vault.isPrivate ? "Change PIN" : owner ? "Make private" : "Lock with PIN") {
                        editingPin = true
                    }
                    .buttonStyle(.borderless)
                    .disabled(busy != nil)
                }
            }
        }
        if owner && !isDefault && !vault.isFeedSpace && vault.isPrivate && !vault.isEncrypted {
            if encryptingNow {
                let shared = (vault.members ?? 1) > 1
                LossList(
                    title: "What you'll lose by encrypting",
                    lines: PrivacyTier.encrypted.loses.filter { shared || $0 != PrivacyTiers.encryptedSharedLoss }
                )
                PinField("Current PIN, to encrypt with", text: $currentPin)
                InlineFormActions(
                    confirm: "Encrypt",
                    disabled: currentPin.isEmpty || busy != nil,
                    onConfirm: { encryptNow(vault) { encryptingNow = false } },
                    onCancel: { currentPin = ""; encryptingNow = false }
                )
            } else {
                Button("Upgrade to End-to-End Encrypted…") { encryptingNow = true }.disabled(busy != nil)
            }
        }
        if owner && vault.isEncrypted { Button("Stop encrypting…") { confirmStop = true }.disabled(busy != nil) }
        if owner && vault.isPrivate && !vault.isEncrypted {
            Toggle("Everyone in it needs a PIN of their own to see it", isOn: Binding(get: { vault.needsMemberPins }, set: { on in change(vault, VaultChanges(members_need_pin: on), done: on ? "Members need a PIN" : "Members need no PIN") }))
        }
        if vault.isPrivate {
            Toggle("Hide this space until it is unlocked", isOn: Binding(get: { vault.hidden }, set: { on in change(vault, VaultChanges(hidden: on), done: on ? "Hidden" : "No longer hidden") }))
            LossList(title: "What you'll lose by hiding", lines: PrivacyTiers.hiddenSpaceLoses, bullet: "•", titleColor: Theme.muted)
            if !vault.hidden {
                let currentMode = vault.locked_display?.mode ?? .discreet
                Picker("When locked", selection: Binding(
                    get: { currentMode },
                    set: { next in
                        let ld: Vault.LockedDisplay? = switch next {
                        case .discreet: nil
                        case .locked: Vault.LockedDisplay(mode: .locked)
                        case .disguise: Vault.LockedDisplay(mode: .disguise, name: disguiseName, icon: disguiseIcon, preview: disguisePreview)
                        }
                        change(vault, VaultChanges(locked_display: .some(ld?.normalized)), done: "Locked appearance saved")
                    }
                )) {
                    Text("Discreet (normal name, blank preview)").tag(Vault.LockedDisplay.Mode.discreet)
                    Text("Disguised (custom name & icon)").tag(Vault.LockedDisplay.Mode.disguise)
                    Text("Show as locked").tag(Vault.LockedDisplay.Mode.locked)
                }
                if currentMode == .disguise {
                    TextField("Cover name (e.g. Receipts)", text: $disguiseName)
                    TextField("Cover icon / emoji (optional)", text: $disguiseIcon)
                    TextField("Cover preview text (optional)", text: $disguisePreview)
                    Button("Save disguise") {
                        let ld = Vault.LockedDisplay(mode: .disguise, name: disguiseName, icon: disguiseIcon, preview: disguisePreview)
                        change(vault, VaultChanges(locked_display: .some(ld)), done: "Disguise saved")
                    }
                    .buttonStyle(.borderless)
                    .disabled(busy != nil)
                }
            }
            if DeviceUnlock.available, let userId = model.account?.id {
                Toggle(isOn: Binding(get: { deviceOn }, set: { on in setDevice(vault, userId: userId, on: on) })) {
                    Text("Unlock with \(DeviceUnlock.name) on this device")
                    Text("Anyone whose \(DeviceUnlock.name == "Face ID" ? "face" : "finger") this device knows can then open this space, and family members often have theirs set up.")
                }
            }
            if !model.lockedVaults.contains(vault.id) { Button("Lock now") { model.lockNow(vault.id) } }
            if vault.isMemberCopy {
                Text("Your PIN holds your copy of its key, so it can be changed but not removed. To give the space up, leave it.").font(.caption).foregroundStyle(Theme.muted)
            } else if !owner && vault.needsMemberPins {
                Text("Its owner asks everyone in it to keep a PIN on it, so yours can be changed but not removed.").font(.caption).foregroundStyle(Theme.muted)
            } else {
                Button("Remove PIN…", role: .destructive) { confirmRemove = true }.disabled(busy != nil)
            }
        }
    }

    private func step(_ label: String, onSuccess: @escaping () -> Void = {}, _ work: @escaping () async throws -> Void) {
        busy = label
        Task {
            defer { busy = nil }
            do {
                try await work()
                onSuccess()
            } catch {
                model.say((error as? LocalizedError)?.errorDescription ?? (error as? APIError == .offline ? "Connect to the internet to change a space." : "That didn't work. Try again."))
            }
        }
    }

    private func change(_ vault: Vault, _ changes: VaultChanges, done: String, onSuccess: @escaping () -> Void = {}) {
        step("Saving…", onSuccess: onSuccess) {
            try await VaultEncryption(model: model).save(vault, changes)
            model.say(done)
        }
    }

    private func setPin(_ vault: Vault, onSuccess: @escaping () -> Void = {}) {
        let next = pin
        pin = ""
        let crypt = VaultEncryption(model: model)
        if vault.isEncrypted {
            step("Changing the PIN…", onSuccess: onSuccess) { try await crypt.rewrap(vault, newPin: next); model.say("PIN changed") }
        } else if !vault.isPrivate && vault.isOwner && newLockTier == .encrypted {
            step("Encrypting…", onSuccess: onSuccess) { recoveryKey = try await crypt.encrypt(vault, pin: next) }
        } else {
            let wasPrivate = vault.isPrivate
            step("Saving…", onSuccess: onSuccess) {
                let hashed = await Task.detached { VaultPin.hash(next) }.value
                try await crypt.save(vault, VaultChanges(pin: .some(hashed)))
                if !wasPrivate { await model.open(vault.id) }
                model.say(wasPrivate ? "PIN changed" : vault.isOwner ? "Space is private" : "Locked with your PIN")
            }
        }
    }

    private func encryptNow(_ vault: Vault, onSuccess: @escaping () -> Void = {}) {
        let entered = currentPin
        currentPin = ""
        guard let stored = vault.pin else {
            model.say("That PIN isn't right.")
            return
        }
        step("Encrypting…") {
            let ok = await Task.detached { VaultPin.verify(entered, against: stored) }.value
            guard ok else {
                model.say("That PIN isn't right.")
                return
            }
            recoveryKey = try await VaultEncryption(model: model).encrypt(vault, pin: entered)
            onSuccess()
        }
    }

    private func setDevice(_ vault: Vault, userId: String, on: Bool) {
        guard on else {
            DeviceUnlock.turnOff(userId, vault.id)
            deviceOn = false
            return
        }
        let epoch = model.lockEpoch
        Task {
            do {
                try await DeviceUnlock.turnOn(vault, userId: userId, keyring: model.repo.keyring) {
                    model.account?.id == userId && model.lockEpoch == epoch && (!vault.isEncrypted || model.repo.keyring.key(vault.id) != nil)
                }
                deviceOn = true
            } catch {
                if let message = (error as? LocalizedError)?.errorDescription { model.say(message) }
                deviceOn = false
            }
        }
    }

    private func removePin(_ vault: Vault) {
        if let userId = model.account?.id { DeviceUnlock.turnOff(userId, vault.id) }
        if vault.isEncrypted {
            step("Decrypting…") { try await VaultEncryption(model: model).decrypt(vault); model.say("Space is no longer private") }
        } else {
            change(vault, VaultChanges(pin: .some(nil)), done: vault.isOwner ? "Space is no longer private" : "Your PIN is removed")
        }
    }
}

private struct InlineFormActions: View {
    let confirm: String
    let disabled: Bool
    let onConfirm: () -> Void
    let onCancel: () -> Void

    var body: some View {
        HStack {
            Button(confirm, action: onConfirm)
                .disabled(disabled)
            Spacer()
            Button("Cancel", role: .cancel, action: onCancel)
                .foregroundStyle(Theme.muted)
        }
        .buttonStyle(.borderless)
    }
}

/// Who can see a vault: its members and invites, adding and removing them, and letting members into an encrypted
/// vault after comparing a code.
struct VaultPeopleSection: View {
    @Environment(AppModel.self) private var model
    let vault: Vault
    @State private var people: VaultPeople?
    @State private var offline = false
    @State private var email = ""
    @State private var addingPerson = false
    @State private var role: Vault.Role = .editor
    @State private var confirmFirst = false
    @State private var confirmLeave = false
    @State private var letting: VaultPeople.Member?
    @State private var inviteLinks: [VaultInviteLink] = []
    @State private var addingLink = false
    @State private var newLinkRole: Vault.Role = .editor
    @State private var newLinkExpiresDays: Int = 7
    @State private var newLinkMaxUses: Int = 0
    @State private var newLinkAllowAnonymous = false
    @State private var creatingLink = false

    var body: some View {
        Group {
            Section {
                if offline { Text("Connect to the internet to see who can see this space.").foregroundStyle(Theme.muted) }
                let presenceList = model.presence.presence(for: vault.id)?.members ?? []
                let presenceMembers = Dictionary(presenceList.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
                ForEach(people?.members ?? []) { m in
                    let isSelf = m.isYou == true || m.user_id == model.accountId
                    let canManage = !isSelf && m.role != .owner && (vault.isOwner || (vault.isAdmin && m.role != .admin))
                    let isOnline = presenceMembers[m.user_id]?.online == true
                    HStack(spacing: 10) {
                        PersonAvatar(
                            id: m.user_id,
                            name: m.name,
                            picture: m.anonymous == true ? nil : (m.picture ?? presenceMembers[m.user_id]?.picture),
                            size: 28,
                            online: isOnline
                        )
                        VStack(alignment: .leading, spacing: 2) {
                            HStack(spacing: 4) {
                                Text(m.name + (isSelf ? " (you)" : ""))
                                if m.anonymous == true {
                                    Text("Anonymous")
                                        .font(.caption2)
                                        .foregroundStyle(Theme.muted)
                                        .padding(.horizontal, 5)
                                        .padding(.vertical, 1)
                                        .background(Capsule().fill(Theme.sunken))
                                }
                            }
                            Text(detail(m)).font(.caption).foregroundStyle(Theme.muted)
                        }
                        Spacer()
                        if vault.isOwner, let key = m.key, !key.given { Button("Let in…") { letting = m } }
                        if canManage {
                            Picker("", selection: Binding(
                                get: { m.role },
                                set: { nextRole in
                                    run(done: "\(m.name): \(roleLabel(nextRole))") { try await $0.updateMemberRole(vault.id, memberId: m.user_id, role: nextRole) }
                                }
                            )) {
                                if vault.isOwner { Text("Admin").tag(Vault.Role.admin) }
                                Text("Can edit").tag(Vault.Role.editor)
                                Text("Can view and comment").tag(Vault.Role.viewer)
                            }
                            .labelsHidden().fixedSize()
                            Button("Remove", role: .destructive) { run(done: "Removed \(m.name)") { try await $0.removeMember(vault.id, userId: m.user_id); return try await $0.vaultPeople(vault.id) } }
                        }
                    }
                }
                ForEach(people?.invites ?? [], id: \.email) { i in
                    HStack {
                        VStack(alignment: .leading) {
                            Text(i.email)
                            Text("Invited · \(roleLabel(i.role)) · joins when they first sign in").font(.caption).foregroundStyle(Theme.muted)
                        }
                        Spacer()
                        if vault.isOwner || (vault.isAdmin && i.role != .admin) { Button("Cancel") { run { try await $0.cancelInvite(vault.id, email: i.email) } } }
                    }
                }
                if vault.isAdmin && people != nil {
                    if addingPerson {
                        TextField("Email address", text: $email)
                        Picker("Role", selection: $role) {
                            if vault.isOwner { Text("Admin").tag(Vault.Role.admin) }
                            Text("Can edit").tag(Vault.Role.editor)
                            Text("Can view and comment").tag(Vault.Role.viewer)
                        }
                        InlineFormActions(
                            confirm: "Share",
                            disabled: !email.contains("@"),
                            onConfirm: {
                                if (people?.members.count ?? 1) + (people?.invites.count ?? 0) == 1 {
                                    confirmFirst = true
                                } else {
                                    add()
                                }
                            },
                            onCancel: { email = ""; addingPerson = false }
                        )
                    } else {
                        Button("Share with someone") { addingPerson = true }
                    }
                }
                if vault.isEncrypted, let key = model.repo.keyring.key(vault.id), (people?.members.count ?? 0) > 1 {
                    Text("Its key's code here is \(VaultKeys.vaultKeyCode(key, vaultId: vault.id)). Everyone let in sees the same code. Compare it once with \(vault.isOwner ? "each of them" : "its owner").")
                        .font(.caption).foregroundStyle(Theme.muted)
                }
                if !vault.isOwner { Button("Leave this space", role: .destructive) { confirmLeave = true } }
            } header: {
                Text("People")
            } footer: {
                if vault.isOwner {
                    Text(vault.isEncrypted
                        ? "Everyone here sees every card in this space once you let them in: each sets a PIN of their own, which asks you for its key, sealed for them alone."
                        : "Everyone here sees every card in this space\(vault.needsMemberPins ? ", once they've locked it with a PIN of their own" : ""). To share just one card, use Share on that card.")
                }
            }
            if vault.isAdmin && !vault.isWithheld && people != nil {
                Section {
                    ForEach(inviteLinks) { link in
                        HStack(spacing: 8) {
                            VStack(alignment: .leading, spacing: 2) {
                                HStack(spacing: 6) {
                                    Text(roleLabel(link.role)).fontWeight(.medium)
                                    if link.allowAnonymous {
                                        Text("Anonymous allowed")
                                            .font(.caption2)
                                            .foregroundStyle(Theme.accent)
                                            .padding(.horizontal, 6)
                                            .padding(.vertical, 1)
                                            .background(Capsule().fill(Theme.accentSoft))
                                    }
                                }
                                Text(inviteLinkDetail(link)).font(.caption).foregroundStyle(Theme.muted)
                            }
                            Spacer()
                            Button("Copy link") {
                                Clipboard.copy(Aliases.inviteLinkURL(site: model.api.site, token: link.token).absoluteString)
                                model.say("Invite link copied")
                            }
                            .buttonStyle(.bordered)
                            Button("Revoke", role: .destructive) {
                                Task {
                                    do {
                                        inviteLinks = try await model.api.revokeVaultInviteLink(vault.id, token: link.token)
                                        model.say("Invite link revoked")
                                    } catch {
                                        model.say("Couldn't revoke invite link.")
                                    }
                                }
                            }
                            .buttonStyle(.borderless)
                        }
                    }
                    if addingLink {
                        Picker("Role", selection: $newLinkRole) {
                            Text("Can edit").tag(Vault.Role.editor)
                            Text("Can view and comment").tag(Vault.Role.viewer)
                        }
                        Picker("Expires", selection: $newLinkExpiresDays) {
                            Text("Never").tag(0)
                            Text("1 day").tag(1)
                            Text("7 days").tag(7)
                            Text("30 days").tag(30)
                        }
                        Picker("Max uses", selection: $newLinkMaxUses) {
                            Text("Unlimited").tag(0)
                            Text("1 use").tag(1)
                            Text("5 uses").tag(5)
                            Text("25 uses").tag(25)
                        }
                        if !vault.isEncrypted {
                            Toggle("Allow joining anonymously", isOn: $newLinkAllowAnonymous)
                        }
                        InlineFormActions(
                            confirm: creatingLink ? "Creating…" : "Create link",
                            disabled: creatingLink,
                            onConfirm: { Task { await createLink() } },
                            onCancel: { addingLink = false }
                        )
                    } else {
                        Button("Create invite link") { addingLink = true }
                    }
                } header: {
                    Text("Invite links")
                } footer: {
                    Text(vault.isEncrypted
                        ? "Anyone with an invite link can join and request the encryption key."
                        : "Share a revocable link so people can join without emailing them first.")
                }
            }
        }
        .task(id: "\(vault.id)|\(vault.isAdmin)|\(vault.isWithheld)|\(vault.lock)") {
            run { try await $0.vaultPeople(vault.id) }
            if vault.isAdmin && !vault.isWithheld {
                if let links = try? await model.api.vaultInviteLinks(vault.id) {
                    inviteLinks = links
                }
            } else {
                inviteLinks = []
            }
        }
        .onChange(of: vault.id) {
            addingPerson = false
            addingLink = false
            email = ""
        }
        .confirmationDialog("Share \(vault.name)?", isPresented: $confirmFirst) {
            Button("Share", action: add)
        } message: {
            Text("Everything in \(vault.name) will be visible to \(email)\(vault.isEncrypted ? " once you let them in" : "").")
        }
        .confirmationDialog("Leave \(vault.name)?", isPresented: $confirmLeave) {
            Button("Leave", role: .destructive) {
                run(done: "You left \(vault.name)") { api in
                    try await api.removeMember(vault.id, userId: model.accountId)
                    return VaultPeople(members: [], invites: [])
                }
            }
        } message: {
            Text("Its cards will be removed from your devices.")
        }
        .sheet(item: $letting) { m in LetInSheet(vault: vault, person: m) { people = $0 } }
    }

    private func roleLabel(_ r: Vault.Role) -> String {
        switch r {
        case .owner: "Owner"
        case .admin: "Admin"
        case .editor: "Can edit"
        case .viewer: "Can view and comment"
        }
    }

    private func detail(_ m: VaultPeople.Member) -> String {
        var s = m.email.isEmpty ? roleLabel(m.role) : "\(m.email) · \(roleLabel(m.role))"
        if vault.needsMemberPins && !vault.isEncrypted && m.role != .owner && !m.locked { s += " · No PIN yet, so sees nothing in it" }
        if vault.isEncrypted && m.role != .owner && m.key == nil { s += " · Hasn't set a PIN to ask for its key" }
        if vault.isEncrypted, let k = m.key, !k.given { s += " · Asked for its key" }
        return s
    }

    private func inviteLinkDetail(_ link: VaultInviteLink) -> String {
        var parts: [String] = []
        if let maxUses = link.maxUses {
            parts.append("\(link.uses)/\(maxUses) used")
        } else {
            parts.append("\(link.uses) \(link.uses == 1 ? "use" : "uses")")
        }
        if let exp = link.expiresAt {
            parts.append("expires \(Date(ms: exp).formatted(date: .abbreviated, time: .omitted))")
        }
        if !link.createdByName.isEmpty {
            parts.append("by \(link.createdByName)")
        }
        return parts.joined(separator: " · ")
    }

    private func createLink() async {
        creatingLink = true
        defer { creatingLink = false }
        do {
            let res = try await model.api.createVaultInviteLink(
                vault.id,
                role: newLinkRole,
                expiresInDays: newLinkExpiresDays > 0 ? newLinkExpiresDays : nil,
                maxUses: newLinkMaxUses > 0 ? newLinkMaxUses : nil,
                allowAnonymous: !vault.isEncrypted && newLinkAllowAnonymous
            )
            inviteLinks = res.links
            addingLink = false
            Clipboard.copy(Aliases.inviteLinkURL(site: model.api.site, token: res.link.token).absoluteString)
            model.say("Invite link created and copied")
        } catch {
            model.say("Couldn't create invite link.")
        }
    }

    private func add() {
        let address = email.trimmingCharacters(in: .whitespaces)
        let r = role
        run(onSuccess: {
            email = ""
            addingPerson = false
        }) { try await $0.addMember(vault.id, email: address, role: r) }
    }

    private func run(done: String? = nil, onSuccess: @escaping () -> Void = {}, _ work: @escaping (ServerAPI) async throws -> VaultPeople) {
        let api = model.api
        Task {
            do {
                people = try await work(api)
                offline = false
                onSuccess()
                if let done { model.say(done) }
                await model.sync?.sync()
            } catch APIError.offline {
                offline = true
            } catch {
                model.say("That didn't work. Check the address and try again.")
            }
        }
    }
}

/// Letting someone into an encrypted vault, after comparing the code made from the key they asked with.
struct LetInSheet: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    let vault: Vault
    let person: VaultPeople.Member
    let done: (VaultPeople) -> Void
    @State private var pin = ""
    @State private var wrong = false

    var body: some View {
        let content = VStack(spacing: 14) {
            Text("Let \(person.name) in?").font(.title3.bold())
            if let key = person.key {
                Text("Ask them to read you the code they see. It should be:").foregroundStyle(Theme.muted)
                Text(VaultKeys.keyCode(key.public)).font(.title2.monospaced())
                Text("If it isn't the same, someone may have put their key in place of theirs: don't let them in.").font(.caption).foregroundStyle(Theme.muted).multilineTextAlignment(.center)
            }
            if model.repo.keyring.key(vault.id) == nil {
                PinField("Your PIN", text: $pin).frame(maxWidth: 240)
            }
            if wrong { Text("That PIN isn't right.").foregroundStyle(Theme.alert) }
            HStack {
                Button("Cancel") { dismiss() }
                Button("Let in") {
                    guard let key = person.key else { return }
                    Task {
                        do {
                            if let people = try await VaultEncryption(model: model).letIn(vault, userId: person.user_id, publicKey: key.public, pin: pin.isEmpty ? nil : pin) {
                                done(people)
                                model.say("\(person.name) can open \(vault.name) now")
                                dismiss()
                            } else {
                                wrong = true
                            }
                        } catch {
                            model.say("That didn't work. Try again.")
                        }
                    }
                }
                .prominentOnAccent()
            }
        }
        .padding(24)

        #if os(macOS)
        content.frame(minWidth: 360)
        #else
        ScrollView { content.frame(maxWidth: .infinity) }
            .scrollDismissesKeyboard(.interactively)
        #endif
    }
}

/// Settings section to permanently delete a space and optionally its Google Drive files.
private struct DeleteSpaceSection: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    let vault: Vault
    @State private var asking: (entries: Int, files: Int)?
    @State private var fromDrive = true
    @State private var busy = false

    private func plural(_ n: Int, _ one: String, _ many: String) -> String {
        "\(n) \(n == 1 ? one : many)"
    }

    var body: some View {
        let others = max(0, (vault.members ?? 1) - 1)
        let isTelegram = vault.chat?.telegram != nil
        Section("Delete space") {
            if let asking {
                VStack(alignment: .leading, spacing: 10) {
                    Text("Delete \(vault.name)\(others > 0 ? " for you and the \(plural(others, "other person", "other people")) in it" : "")?")
                        .font(.headline)
                    Text(
                        "\(asking.entries > 0 ? "Its \(plural(asking.entries, "entry", "entries")) go from every device" : "It goes from every device"), and this can’t be undone."
                        + (isTelegram ? " The chat stays in Telegram." : "")
                        + (asking.files > 0 ? " Photos and files of entries moved to other spaces stay with them." : "")
                    )
                    .font(.callout)
                    .foregroundStyle(Theme.muted)
                    if asking.files > 0 {
                        Toggle("Also delete its \(plural(asking.files, "photo or file", "photos and files")) from your Google Drive", isOn: $fromDrive)
                        if !fromDrive {
                            Text("They stay in the app’s folder in your Google Drive, where you can delete them yourself.")
                                .font(.caption)
                                .foregroundStyle(Theme.muted)
                        }
                    }
                    HStack(spacing: 12) {
                        Button("Cancel") { self.asking = nil }
                            .disabled(busy)
                        Button("Delete for good", role: .destructive) { remove(asking) }
                            .prominentOnAccent(destructive: true)
                            .disabled(busy)
                        if busy { ProgressView().controlSize(.small) }
                    }
                }
                .padding(.vertical, 4)
            } else {
                Text(
                    (others > 0
                        ? "Deletes it for everyone in it, with all its entries, on every device."
                        : "Deletes it with all its entries, on every device.")
                    + " This can’t be undone."
                    + (isTelegram ? " The chat stays in Telegram." : "")
                )
                .font(.callout)
                .foregroundStyle(Theme.muted)
                Button("Delete \(vault.name)…", role: .destructive, action: ask)
            }
        }
    }

    private func ask() {
        var entries = 0
        var files = 0
        let allCards = (model.index.live + model.index.trash).filter { $0.vaultId == vault.id }
        for card in allCards {
            if card.isEntry && !card.deleted { entries += 1 }
            for page in [card.content] + card.morePages {
                files += Doc.photoIds(page).count + Doc.fileIds(page).count
            }
        }
        fromDrive = true
        asking = (entries, files)
    }

    private func remove(_ counts: (entries: Int, files: Int)) {
        let wantsDrive = counts.files > 0 && fromDrive
        busy = true
        Task {
            defer { busy = false }
            // A space whose create is still queued was never on the server, so it only goes from this device.
            let ops = (try? await model.repo.pendingVaultOps()) ?? []
            let onServer = !ops.contains { $0.op == .create && $0.id == vault.id }
            let deleteDrive = onServer && wantsDrive
            if onServer {
                do {
                    _ = try await model.api.deleteVault(vault.id, fromDrive: deleteDrive)
                } catch APIError.offline {
                    model.say("Connect to the internet to delete a space.")
                    return
                } catch {
                    model.say("The space couldn’t be deleted. Try again in a moment.")
                    return
                }
            }
            // Cleared from this device too; a failure there after the server's delete is told, and sync reconciles.
            let deletedLocally: Bool
            do {
                deletedLocally = try await model.onVaultDeleted(vault, onServer: onServer)
            } catch {
                model.say("The space couldn’t be deleted. Try again in a moment.")
                return
            }
            dismiss()
            if deletedLocally {
                model.say(deleteDrive ? "\(vault.name) deleted. Its photos and files are being deleted from Google Drive." : "\(vault.name) deleted")
            } else {
                model.say("\(vault.name) deleted on the server, but local cleanup had an issue. Refreshing…")
            }
            await model.sync?.sync()
        }
    }
}

private struct TelegramSpaceSection: View {
    @Environment(AppModel.self) private var model
    let vault: Vault
    @State private var showConnect = false
    @State private var confirmUnlink = false

    var body: some View {
        let meta = vault.chat?.telegram
        let tg = model.telegram
        let link = meta.flatMap { tg.linkedChat(forChatId: $0.chat) } ?? tg.linkedChat(forVault: vault.id)
        let title = meta?.saved == true ? "Saved Messages" : "Telegram chat"

        Section {
            LabeledContent("Source", value: title)
            if !tg.isConnected {
                Text("Telegram isn't connected on this device. Messages already here stay synced with your account.")
                    .font(.caption)
                    .foregroundStyle(Theme.muted)
                Button("Connect Telegram…") { showConnect = true }
                    .buttonStyle(.bordered)
            } else if let link, !link.unlinked {
                LabeledContent("Status", value: link.complete ? "Linked · up to date" : (tg.syncingChatIds.contains(link.chatId) ? "Linked · syncing…" : "Linked"))
                Picker("History", selection: Binding(
                    get: { link.mode },
                    set: { next in tg.setMode(chatId: link.chatId, mode: next) }
                )) {
                    ForEach(TelegramSyncMode.allCases, id: \.self) { mode in
                        Text(mode.label).tag(mode)
                    }
                }
                Button("Unlink from Telegram", role: .destructive) { confirmUnlink = true }
            } else if let link, link.unlinked {
                Text("This space is unlinked from Telegram. Messages already here stay in Notes.")
                    .font(.caption)
                    .foregroundStyle(Theme.muted)
                HStack(spacing: 10) {
                    Button("Link again (\(TelegramSyncMode.scroll.label))") { tg.linkAgain(chatId: link.chatId, mode: .scroll) }
                        .buttonStyle(.bordered)
                    Button("Link again (\(TelegramSyncMode.all.label))") { tg.linkAgain(chatId: link.chatId, mode: .all) }
                        .buttonStyle(.bordered)
                }
            } else {
                Text("Imported from Telegram. Connect or pick this chat in Telegram settings to enable live sync on this device.")
                    .font(.caption)
                    .foregroundStyle(Theme.muted)
                Button("Manage Telegram…") { showConnect = true }
                    .buttonStyle(.bordered)
            }
        } header: {
            Text("Telegram")
        } footer: {
            Text("Everything brings in full chat history in the background. As I scroll loads 50 older messages whenever you scroll up.")
        }
        .sheet(isPresented: $showConnect) {
            TelegramConnectSheet()
        }
        .confirmationDialog("Unlink this space from Telegram?", isPresented: $confirmUnlink) {
            Button("Unlink", role: .destructive) {
                if let chatId = link?.chatId ?? meta?.chat {
                    tg.unlink(chatId: chatId)
                    model.say("Unlinked from Telegram")
                }
            }
        } message: {
            Text("Messages already in this space stay in Notes. New Telegram messages won't sync here.")
        }
    }
}
