import AuthenticationServices
import NotesKit
#if !os(macOS)
import PhotosUI
#endif
import SwiftUI
import UniformTypeIdentifiers

/// Settings, grouped as the web app's: the account and the others to switch to, then a row for each group, each to a
/// page of its own. A phone's Account tab is the same.
struct SettingsPage: View {
    @Environment(AppModel.self) private var model
    @Environment(WindowState.self) private var window
    /// As the phone's Account tab: titled "Account" instead of "Settings".
    var switcher = false
    @State private var route: Route?

    enum Route: Hashable, Identifiable {
        case account, features, vaults, tags, feeds, stickers, notifications, appearance, writing, privacy, data, feedback
        var id: Self { self }
    }

    @ViewBuilder
    private func destination(_ dest: Route) -> some View {
        switch dest {
        case .account: SettingsAccountPage(openData: { route = .data })
        case .features: SettingsFeaturesPage()
        case .vaults: VaultsPage()
        case .tags: TagsPage()
        case .feeds: FeedAlgorithmSettingsView(vaultId: nil, showSettingsBack: true)
        case .stickers: SettingsStickersPage()
        case .notifications: SettingsNotificationsPage()
        case .appearance: SettingsAppearancePage()
        case .writing: SettingsWritingPage()
        case .privacy: SettingsPrivacyPage()
        case .data: SettingsDataPage()
        case .feedback: FeedbackPage()
        }
    }

    var body: some View {
        if let forced = window.settingsRoute, !switcher {
            destination(forced)
                .id(forced)
                .environment(\.settingsBack, { window.settingsRoute = nil })
        } else {
            settingsList
        }
    }

    private var settingsList: some View {
        Form {
            Group {
            if let account = model.account {
                Section {
                    HStack(spacing: 12) {
                        Avatar(account: account, size: 48)
                        VStack(alignment: .leading, spacing: 2) {
                            HStack(spacing: 6) {
                                Text(account.name).font(.headline).lineLimit(1)
                                if account.email.lowercased().hasSuffix(".test") { DemoTag() }
                            }
                            Text(account.email).font(.subheadline).foregroundStyle(Theme.muted).lineLimit(1)
                        }
                    }
                    .padding(.vertical, 4)
                    let others = model.accounts.filter { $0.id != account.id }
                    if !others.isEmpty { Text("Switch to").font(.caption).foregroundStyle(Theme.muted) }
                    ForEach(others) { other in
                        Button { model.switchTo(other) } label: {
                            HStack(spacing: 12) {
                                Avatar(account: other, size: 28)
                                VStack(alignment: .leading, spacing: 1) {
                                    Text(other.name).foregroundStyle(Theme.text).lineLimit(1)
                                    Text(other.email).font(.caption).foregroundStyle(Theme.muted).lineLimit(1)
                                }
                                Spacer(minLength: 0)
                            }
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel("Switch to \(other.name) (\(other.email))")
                    }
                    Button { model.addingAccount = true } label: {
                        // Not a Label: in a list, a long one wraps back under its icon.
                        HStack(spacing: 12) {
                            Image(systemName: "plus").frame(minWidth: 28)
                            Text("Add another account")
                        }
                        .foregroundStyle(Theme.accent)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                }
            }
            Section("Workspace") {
                OpenRow(title: "Account and sync", icon: "gearshape", detail: "Profile photo, sync now, storage, sign out") { route = .account }
                OpenRow(title: "Features", icon: "slider.horizontal.3", detail: "Choose which specialized tools to show — boards, timeline, meeting tools, templates, locks") { route = .features }
                OpenRow(title: "Spaces and folders", icon: "square.stack.3d.up", detail: "Who can see a note, locks, people; the folder tabs and their order") { route = .vaults }
                OpenRow(title: "Tags", icon: "tag", detail: "Groups, colors and pinned tags") { route = .tags }
            }
            Section("Experience") {
                OpenRow(title: "Notifications", icon: "bell", detail: "Reminders on this device, and each shared space") { route = .notifications }
                OpenRow(title: "Appearance", icon: "photo", detail: "Theme, text size, previews, calendar") { route = .appearance }
                OpenRow(title: "Writing", icon: "pencil", detail: "Copy as, paste as, location") { route = .writing }
                OpenRow(title: "Feeds", icon: "newspaper", detail: "Interest prompt, AI digest automation, morning briefing, source weights") { route = .feeds }
                OpenRow(title: "Stickers", icon: "face.smiling", detail: "Favorites, collections, photo cutouts and Telegram packs") { route = .stickers }
            }
            Section("Trust & data") {
                OpenRow(title: "Privacy and security", icon: "lock", detail: "Online & read status, locks, hidden spaces, AI apps") { route = .privacy }
                OpenRow(title: "Your data", icon: "archivebox", detail: "Backup, restore, export, import, Google Drive") { route = .data }
            }
            Section {
                OpenRow(title: "Help and feedback", icon: "exclamationmark.bubble", detail: "Report a problem, suggest something, see the answers", new: Feedback.shared.unread > 0) { route = .feedback }
            }
            Section("App version") {
                #if os(macOS)
                LabeledContent("Notes \(AppBuild.version)") {
                    if let updates = Updates.shared { CheckForUpdatesButton(updates: updates) }
                }
                #else
                Text("Notes \(AppBuild.version)")
                #endif
            }
            }
            .macGroupedCardSurface()
        }
        .themedForm()
        .macSerifTitle(switcher ? "Account" : "Settings")
        .onChange(of: window.openYourData, initial: true) { _, open in
            // The phone's Account tab may be there behind it: only the page itself goes on.
            guard open, !switcher else { return }
            window.openYourData = false
            route = .data
        }
        .onChange(of: window.openFeedSettings, initial: true) { _, open in
            guard open, !switcher else { return }
            window.openFeedSettings = false
            route = .feeds
        }
        .onChange(of: Feedback.shared.openPage, initial: true) { _, open in
            guard open, !switcher else { return }
            Feedback.shared.openPage = false
            route = .feedback
        }
        .navigationDestination(item: $route) { dest in
            destination(dest)
                .environment(\.settingsBack, { route = nil })
        }
    }

    static func driveResult(_ result: String?) -> String {
        switch result {
        case "connected": "Google Drive is connected. Waiting photos and files will upload now."
        case "denied": "Google Drive was not connected."
        case "expired": "That took too long. Try connecting Google Drive again."
        default: "Google Drive couldn't be connected. Try again."
        }
    }
}

// MARK: - Drive storage meter

private func formatStorageBytes(_ bytes: Int64) -> String {
    let f = ByteCountFormatter()
    f.countStyle = .file
    return f.string(fromByteCount: bytes)
}

private struct DriveStorageMeter: View {
    let storage: DriveStorage
    let appBytes: Int64

    var body: some View {
        let pct: Double? = storage.limit.flatMap { $0 > 0 ? min(1, Double(storage.used) / Double($0)) : nil }
        let tint: Color = if let pct, pct >= 0.95 { Theme.alert } else if let pct, pct >= 0.85 { .orange } else { Theme.accent }
        VStack(alignment: .leading, spacing: 6) {
            HStack {
                Text(storage.limit.map { "\(formatStorageBytes(storage.used)) of \(formatStorageBytes($0)) used" } ?? "\(formatStorageBytes(storage.used)) used")
                    .font(.subheadline.weight(.medium))
                Spacer()
                if let pct {
                    Text("\(Int((pct * 100).rounded()))%")
                        .font(.subheadline.weight(.semibold).monospacedDigit())
                        .foregroundStyle(pct >= 0.85 ? tint : Theme.muted)
                }
            }
            if let limit = storage.limit, limit > 0 {
                ProgressView(value: Double(min(storage.used, limit)), total: Double(limit))
                    .tint(tint)
            }
            if appBytes > 0 {
                Text("About \(formatStorageBytes(appBytes)) is from photos, videos and files in this app.")
                    .font(.caption)
                    .foregroundStyle(Theme.muted)
            }
        }
        .padding(.vertical, 2)
    }
}

// MARK: - Features

private struct SettingsFeaturesPage: View {
    @Environment(AppModel.self) private var model

    private var activeGoals: [String] {
        FeatureFlags.activeGoalsFromResolved(model.features.resolved)
    }

    private func toggleGoal(_ goalId: String) {
        let nextGoals: [String]
        if goalId == "simple" {
            nextGoals = ["simple"]
        } else {
            let current = activeGoals.filter { $0 != "simple" }
            let toggled = current.contains(goalId) ? current.filter { $0 != goalId } : current + [goalId]
            nextGoals = toggled.isEmpty ? ["simple"] : toggled
        }
        model.updateFeatures(
            overrides: FeatureFlags.overridesFromGoals(nextGoals),
            goals: nextGoals
        )
    }

    private func toggleFeature(_ key: String, enabled: Bool) {
        var nextResolved = model.features.resolved
        nextResolved[key] = enabled
        model.updateFeatures(
            overrides: [key: enabled],
            goals: FeatureFlags.activeGoalsFromResolved(nextResolved)
        )
    }

    var body: some View {
        let state = model.features
        let goals = activeGoals
        let userFeatures = FeatureFlags.meta.filter(\.userToggleable)

        Form {
            Section {
                FlowLayout(spacing: 8) {
                    ForEach(FeatureFlags.usageGoals) { goal in
                        let active = goals.contains(goal.id)
                        Button {
                            toggleGoal(goal.id)
                        } label: {
                            Text(goal.label)
                                .font(.subheadline.weight(active ? .semibold : .medium))
                                .foregroundStyle(active ? Theme.onAccent : Theme.text)
                                .padding(.horizontal, 12)
                                .padding(.vertical, 7)
                                .background(Capsule().fill(active ? Theme.accent : Theme.sunken))
                                .overlay(Capsule().stroke(active ? Theme.accent : Theme.line, lineWidth: 1))
                        }
                        .buttonStyle(.plain)
                        .help(goal.hint)
                        .accessibilityAddTraits(active ? .isSelected : [])
                    }
                }
                .padding(.vertical, 4)
            } header: {
                Text("What do you mainly use Notes for?")
            } footer: {
                Text("Core basics — Journal, Notes, Todos, Photos, Links, Files, Map, Stickers, and simple Voice/Video Calls — always stay on. Pick your main uses above to turn specialized tools on or off in one click.")
            }

            Section {
                ForEach(userFeatures) { meta in
                    let adminDisabled = !state.isServerAllowed(meta.key)
                    Explained(meta.description + (adminDisabled ? " (Currently turned off by the app administrator.)" : "")) {
                        Toggle(meta.title, isOn: Binding(
                            get: { state.isEnabled(meta.key) },
                            set: { next in
                                guard !adminDisabled else { return }
                                toggleFeature(meta.key, enabled: next)
                            }
                        ))
                        .disabled(adminDisabled)
                    }
                }
            } header: {
                Text("Specialized features")
            } footer: {
                Text("Turning a feature off only hides it from menus and sidebars — your existing notes, todos, and spaces stay completely safe and reappear if you turn it back on.")
            }
        }
        .themedForm()
        .macSerifTitle("Features", showSettingsBack: true)
    }
}

// MARK: - Account and sync

private struct SettingsAccountPage: View {
    @Environment(AppModel.self) private var model
    let openData: () -> Void
    @State private var drive: DriveStorageStatus?
    @State private var offline = false
    @State private var savingAvatar = false
    #if os(macOS)
    @State private var importingAvatarFile = false
    #else
    @State private var pickingAvatarPhoto = false
    @State private var pickedAvatarItem: PhotosPickerItem?
    #endif
    @State private var deleting = false

    var body: some View {
        Form {
            Section("Account") {
                if let account = model.account {
                    let synced = model.sync.map { s in " " + s.summary + (s.lastSyncedAt.map { ", last synced at " + $0.formatted(date: .omitted, time: .shortened) } ?? "") + "." } ?? ""
                    Text("Signed in as \(account.name) (\(account.email)).\(synced)")
                    if account.email.lowercased().hasSuffix(".test") {
                        Text("This is the demo account on your local server, for trying the app. Running npm run demo puts its sample notes back as they were and keeps anything you added, but keep notes that matter in your own account: sign out, then sign in with Google.")
                            .font(.callout)
                            .padding(10)
                            .background(RoundedRectangle(cornerRadius: 10).fill(Theme.accentSoft))
                    }
                }
                HStack {
                    if let sync = model.sync { Button("Sync now") { Task { await sync.sync() } }.disabled(sync.state == .syncing || sync.state == .signedOut) }
                    Button("Sign out", action: model.signOut)
                }
                .buttonStyle(.bordered)
            }
            if let account = model.account {
                Section {
                    HStack(spacing: 14) {
                        Avatar(account: account, size: 52)
                        VStack(alignment: .leading, spacing: 6) {
                            HStack(spacing: 8) {
                                #if os(macOS)
                                Button("Upload photo…") { importingAvatarFile = true }
                                    .disabled(savingAvatar)
                                #else
                                Button("Choose photo…") { pickingAvatarPhoto = true }
                                    .disabled(savingAvatar)
                                #endif
                                if model.presence.privacy?.avatar != nil {
                                    Button("Reset") { saveAvatar(nil) }
                                        .disabled(savingAvatar)
                                }
                            }
                            .buttonStyle(.bordered)
                            Text("Shown on your messages and in shared spaces (never in spaces you joined anonymously).")
                                .font(.caption)
                                .foregroundStyle(Theme.muted)
                        }
                    }
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: 6) {
                            ForEach(Presence.avatarEmojiPresets, id: \.self) { emoji in
                                let selected = model.presence.privacy?.avatar == emoji
                                Button { saveAvatar(emoji) } label: {
                                    Text(emoji)
                                        .scaledFont(20)
                                        .frame(width: 34, height: 34)
                                        .background(Circle().fill(selected ? Theme.accentSoft : Theme.sunken))
                                        .overlay(Circle().stroke(selected ? Theme.accent : .clear, lineWidth: 1.5))
                                }
                                .buttonStyle(.plain)
                                .disabled(savingAvatar)
                            }
                        }
                        .padding(.vertical, 2)
                    }
                } header: {
                    Text("Profile avatar")
                }
            }
            Section("Google Drive storage") {
                if offline {
                    Text("Connect to the internet to check Google Drive storage.").foregroundStyle(Theme.muted)
                } else if let drive {
                    if !drive.configured {
                        Text("Photo and file storage isn't set up on this server yet.").foregroundStyle(Theme.muted)
                    } else if !drive.connected {
                        Text("Google Drive isn't connected yet. Connect it in Your data to sync photos, originals and files.").foregroundStyle(Theme.muted)
                        Button("Manage Drive", action: openData)
                    } else if let storage = drive.storage {
                        DriveStorageMeter(storage: storage, appBytes: drive.appBytes ?? 0)
                        let pct = storage.limit.flatMap { $0 > 0 ? Double(storage.used) / Double($0) : nil } ?? 0
                        Text("Connected\(drive.email.map { " to \($0)" } ?? ""). Originals and videos count toward your Google storage.")
                            .font(.caption).foregroundStyle(Theme.muted)
                        HStack(spacing: 12) {
                            Button("Manage Drive", action: openData)
                            if pct >= 0.85, let url = URL(string: "https://one.google.com/storage") {
                                Link("Manage Google storage", destination: url)
                            }
                        }
                    } else {
                        Text("Connected\(drive.email.map { " to \($0)" } ?? ""). Couldn't check Google Drive storage right now.").foregroundStyle(Theme.muted)
                        Button("Try again") { Task { await load() } }
                    }
                } else {
                    Text("Checking Google Drive storage…").foregroundStyle(Theme.muted)
                }
            }
            Section("Danger zone") {
                Button(role: .destructive) { deleting = true } label: {
                    HStack(spacing: 10) {
                        Image(systemName: "trash").frame(width: 20).foregroundStyle(Theme.alert)
                        VStack(alignment: .leading, spacing: 2) {
                            Text("Delete account").foregroundStyle(Theme.alert)
                            Text("Permanently erase your account and all synced notes").font(.caption).foregroundStyle(Theme.muted)
                        }
                        Spacer()
                        Image(systemName: "chevron.right").font(.footnote.weight(.semibold)).foregroundStyle(Theme.muted.opacity(0.6))
                    }
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
            }
        }
        .themedForm()
        .macSerifTitle("Account and sync", showSettingsBack: true)
        .sheet(isPresented: $deleting) {
            DeleteAccountSheet()
        }
        #if os(macOS)
        .fileImporter(isPresented: $importingAvatarFile, allowedContentTypes: [.image]) { result in
            guard case .success(let url) = result else { return }
            Task {
                let data: Data? = await Task.detached {
                    let scoped = url.startAccessingSecurityScopedResource()
                    defer { if scoped { url.stopAccessingSecurityScopedResource() } }
                    return try? Data(contentsOf: url)
                }.value
                if let data { await uploadAvatarPhoto(data) }
            }
        }
        #else
        .photosPicker(isPresented: $pickingAvatarPhoto, selection: $pickedAvatarItem, matching: .images)
        .onChange(of: pickedAvatarItem) { _, item in
            guard let item else { return }
            pickedAvatarItem = nil
            Task {
                if let data = try? await item.loadTransferable(type: Data.self) {
                    await uploadAvatarPhoto(data)
                }
            }
        }
        #endif
        .task { await load() }
    }

    private func load() async {
        offline = false
        _ = await model.presence.loadPrivacy(model: model)
        do { drive = try await model.api.driveStorage() } catch { offline = true }
    }

    private func saveAvatar(_ value: String?) {
        savingAvatar = true
        Task {
            defer { savingAvatar = false }
            do {
                _ = try await model.presence.updateAvatar(value, model: model)
                model.say(value == nil ? "Avatar reset" : "Avatar updated")
            } catch {
                model.say("Couldn't update avatar.")
            }
        }
    }

    private func uploadAvatarPhoto(_ raw: Data) async {
        savingAvatar = true
        defer { savingAvatar = false }
        guard let encoded = await Task.detached(operation: { AvatarImageCache.encodeProfilePhoto(raw) }).value else {
            model.say("Choose a smaller image.")
            return
        }
        do {
            _ = try await model.presence.updateAvatar(encoded, model: model)
            model.say("Avatar updated")
        } catch {
            model.say("Couldn't update avatar.")
        }
    }
}

// MARK: - Notifications

private struct SettingsNotificationsPage: View {
    @Environment(AppModel.self) private var model
    @State private var openVaultId: String?

    var body: some View {
        let shared = model.vaults.filter { ($0.members ?? 1) > 1 && !($0.hidden && model.lockedVaults.contains($0.id)) }
        Form {
            Group {
            RemindersSettings()
            Section {
                Explained("The default for every shared space. A space can have its own instead, from its settings.") {
                    Picker("Notify me of", selection: Binding(
                        get: { model.notifyDefault },
                        set: { mode in Task { await model.setNotifyDefault(mode) } }
                    )) {
                        ForEach(NotifyMode.allCases, id: \.self) { m in Text(m.label).tag(m) }
                    }
                }
                if shared.isEmpty {
                    Text("No shared spaces yet. Their messages and replies notify you here once you have some.").foregroundStyle(Theme.muted)
                } else {
                    ForEach(shared) { vault in
                        let isLocked = model.lockedVaults.contains(vault.id)
                        let label = vault.resolveLockedDisplay(locked: isLocked).name
                        let prefix = vault.notify?.mode != nil ? "Its own: " : "Default: "
                        let desc = prefix + (vault.notify ?? VaultNotify()).describe(defaultMode: model.notifyDefault)
                        OpenRow(title: label, icon: "bubble.left", detail: desc) { openVaultId = vault.id }
                    }
                }
            } header: {
                Text("Shared spaces")
            } footer: {
                Text("Configure mute, throttle, and quiet hours per shared space.")
            }
            }
            .macGroupedCardSurface()
        }
        .themedForm()
        .macSerifTitle("Notifications", showSettingsBack: true)
        .navigationDestination(item: $openVaultId) { id in VaultDetail(id: id) }
    }
}

// MARK: - Appearance

private struct SettingsAppearancePage: View {
    @Environment(AppModel.self) private var model
    @AppStorage("linkStyle") private var linkStyle = LinkStyle.card.rawValue
    @AppStorage("photoStyle") private var photoStyle = "thumbs"
    @AppStorage(RailYears.key) private var railYears = "entries"

    var body: some View {
        @Bindable var model = model
        @Bindable var prefs = DisplayPrefs.shared
        let eligible = model.eligibleVisionMedia()
        let indexedCount = eligible.filter { model.photoVision[$0.id] != nil }.count
        let missingCount = eligible.count - indexedCount
        let vp = model.visionProgress
        Form {
            Group {
            Section {
                Picker("Theme", selection: $prefs.theme) {
                    ForEach(DisplayPrefs.themes, id: \.0) { Text($0.1).tag($0.0) }
                }
                Picker("Text size", selection: $prefs.textSize) {
                    ForEach(DisplayPrefs.textSizes, id: \.0) { Text($0.1).tag($0.0) }
                }
                Toggle("View only", isOn: $model.viewOnly)
            } header: {
                Text("Look")
            } footer: {
                Text("On this device. Text size changes entries' text in the journal and an open entry.")
            }
            Section {
                Picker("Link previews", selection: $linkStyle) {
                    Text("Cards").tag("card")
                    Text("One line").tag("compact")
                    Text("Off").tag("off")
                }
                Picker("Photos", selection: $photoStyle) {
                    Text("Large").tag("large")
                    Text("Thumbnails").tag("thumbs")
                    Text("Off").tag("off")
                }
                Picker("Rail years", selection: $railYears) {
                    ForEach(RailYears.choices, id: \.0) { Text($0.1).tag($0.0) }
                }
            } header: {
                Text("Journal display")
            } footer: {
                Text("How web links and photos show under entries on this device. Links in the text can always be clicked. The rail beside a long page gives each year room for its entries, or, nearer years larger, more room to the years nearest the one you're reading, less the further off. It changes once the pointer leaves the rail, or the rail is let go.")
            }
            Section {
                Toggle("Stack similar photos", isOn: $prefs.photoStacks)
                if model.isFeatureEnabled(FeatureFlags.photoAi) {
                    Toggle("Search inside photos", isOn: $prefs.photoSearch)
                    if prefs.photoSearch, !eligible.isEmpty {
                        HStack {
                            Text(vp.running ? "Scanning \(vp.done) of \(vp.total) photos…" : "\(indexedCount.formatted()) of \(eligible.count.formatted()) photos indexed")
                                .font(.subheadline).foregroundStyle(Theme.muted)
                            Spacer()
                            if vp.running {
                                Button("Stop") { model.stopVisionScan() }
                                    .buttonStyle(.bordered).controlSize(.small)
                            } else if missingCount > 0 {
                                Button("Scan older photos") { model.backfillPhotoVision() }
                                    .buttonStyle(.bordered).controlSize(.small)
                            }
                        }
                        if vp.limited {
                            Text("Daily photo scan limit reached. Try again tomorrow.").font(.caption).foregroundStyle(Theme.muted)
                        } else if vp.unavailable {
                            Text("Photo scanning isn't enabled on this server.").font(.caption).foregroundStyle(Theme.muted)
                        }
                    }
                }
                PeopleSettingsRow()
            } header: {
                Text("Photos")
            } footer: {
                Text("Stack similar photos groups rapid shots within 20 seconds into one Top-pick tile. Search inside photos is off unless you turn it on. Photos you add are then read by AI on the app's server (Cloudflare), for the things, scenes and text in them, so search finds them, and what you search photos for goes there too. Never for encrypted spaces, or spaces with Photo search & OCR turned off.")
            }
            Section {
                Picker("Map style", selection: $prefs.mapLook) {
                    ForEach(MapLook.allCases, id: \.self) { Text($0.label).tag($0) }
                }
            } header: {
                Text("Map")
            } footer: {
                Text("How maps look on this device: the Map, and where you pick a place. Auto is Bright while the app is light and Night blue while it’s dark. You can also change it on the Map. Places are named on this device, from GeoNames.")
            }
            Section("Calendar") {
                Picker("Weeks start on", selection: $prefs.weekStart) {
                    ForEach(DisplayPrefs.weekStarts, id: \.0) { Text($0.1).tag($0.0) }
                }
            }
            }
            .macGroupedCardSurface()
        }
        .themedForm()
        .macSerifTitle("Appearance", showSettingsBack: true)
    }
}

private struct PeopleSettingsRow: View {
    @Environment(AppModel.self) private var model
    @State private var isConfirmingReset = false

    var body: some View {
        let scanning = model.people.scanning
        let readableVaults: Set<String> = scanning ? [] : model.readableVaultIds
        let peopleCount = scanning ? 0 : model.people.peopleCount(in: readableVaults)
        let scannedPeoplePhotos = scanning ? 0 : model.people.scannedCount(in: readableVaults, model: model)
        HStack {
            VStack(alignment: .leading, spacing: 2) {
                Text("People (on-device)")
                Text(statusText(scanning: scanning, peopleCount: peopleCount, scannedPhotos: scannedPeoplePhotos))
                    .font(.caption)
                    .foregroundStyle(Theme.muted)
            }
            Spacer()
            if scanning {
                Button("Stop") { model.people.stopScan() }
                    .buttonStyle(.bordered).controlSize(.small)
            } else {
                Button("Scan photos for people") { model.people.scanPhotos(model: model) }
                    .buttonStyle(.bordered).controlSize(.small)
            }
        }
        .confirmationDialog("Reset people on this device?", isPresented: $isConfirmingReset) {
            Button("Reset people", role: .destructive) {
                model.people.reset()
                model.say("People data cleared on this device")
            }
        } message: {
            Text("Removes all detected face groups and names stored on this device. Your photos are not changed.")
        }
        if scannedPeoplePhotos > 0 && !scanning {
            Button("Reset people", role: .destructive) { isConfirmingReset = true }
        }
    }

    private func statusText(scanning: Bool, peopleCount: Int, scannedPhotos: Int) -> String {
        if scanning {
            return "Scanning \(model.people.scanDone) of \(model.people.scanTotal) photos…"
        }
        if scannedPhotos > 0 {
            return "\(peopleCount) \(peopleCount == 1 ? "person" : "people") across \(scannedPhotos) scanned photos"
        }
        return "Finds faces on this device with Apple Vision (works offline and in encrypted spaces)."
    }
}

// MARK: - Writing

private struct SettingsWritingPage: View {
    @Environment(AppModel.self) private var model
    @AppStorage("copyStyle") private var copyStyle = "rich"
    @AppStorage(PasteStyle.key) private var pasteStyle = PasteStyle.rich
    @State private var openVaultId: String?

    var body: some View {
        let prefs = DisplayPrefs.shared
        let own = model.shownVaults.filter { prefs.placeChoices[$0.id] != nil }
        Form {
            Section {
                Picker("Copy as", selection: $copyStyle) {
                    Text("Rich text").tag("rich")
                    Text("Markdown").tag("markdown")
                    Text("Plain text").tag("plain")
                }
                Picker("Paste as", selection: $pasteStyle) {
                    ForEach(PasteStyle.allCases) { Text($0.label).tag($0) }
                }
            } header: {
                Text("Copy & paste")
            } footer: {
                Text((copyStyle == "markdown" ? "Copied text is Markdown, with **bold**, - lists and [links](…), and copied todos read [ ] Title @date #tag." : copyStyle == "plain" ? "Copied text is just the words: lists keep their markers, links show their addresses." : "Copied text keeps its bold, lists and links in apps like Mail, Notes and Docs, and is plain words where only text goes.") + " Entries pasted back into the journal come back whole either way. " + pasteStyle.note + " Code blocks always take text as it is.")
            }
            Section {
                Picker("Add location to new entries", selection: Binding(
                    get: { prefs.addPlace },
                    set: { next in
                        if next == "on" {
                            Task {
                                do {
                                    _ = try await LocationFetcher.shared.fetch()
                                    prefs.addPlace = "on"
                                } catch LocationFetcher.FetchError.denied {
                                    model.say("Location access is turned off. Allow it in Settings.")
                                } catch {
                                    prefs.addPlace = "on"
                                }
                            }
                        } else {
                            prefs.addPlace = "off"
                        }
                    }
                )) {
                    Text("Off").tag("off")
                    Text("On").tag("on")
                }
                if !own.isEmpty {
                    ForEach(own) { v in
                        let label = v.resolveLockedDisplay(locked: model.lockedVaults.contains(v.id)).name
                        OpenRow(title: label, icon: "location", detail: prefs.placeChoices[v.id] == "on" ? "On (this space's own)" : "Off (this space's own)") {
                            openVaultId = v.id
                        }
                    }
                }
            } header: {
                Text("Location")
            } footer: {
                Text(prefs.addPlace == "on"
                    ? "Each entry written on this device gets where it was written, shown under it and in the open entry, where it can be taken off. Everyone in a shared space sees it; an encrypted space keeps it encrypted."
                    : "Entries get a place only when you add one from + in the writing box. On, each entry written on this device gets where it was written.")
            }
        }
        .themedForm()
        .macSerifTitle("Writing", showSettingsBack: true)
        .navigationDestination(item: $openVaultId) { id in VaultDetail(id: id) }
    }
}

// MARK: - Privacy and security

/// Settings → AI apps: the timed AI sessions on spaces this account owns, by their real names, each with Revoke.
/// Locked spaces stay out, hidden or not, as in the list of spaces below.
private struct ActiveAiSessions: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        let locked = model.lockedVaults
        let candidates = model.vaults.filter { !locked.contains($0.id) && $0.aiSession() != nil }
        if !candidates.isEmpty {
            AiSessionClock(untils: candidates.compactMap(\.ai_access_until)) { nowMs in
                let sessions = candidates.compactMap { v -> (Vault, AiSession)? in
                    v.aiSession(nowMs: nowMs).map { (v, $0) }
                }
                if !sessions.isEmpty {
                    VStack(alignment: .leading, spacing: 8) {
                        Text("Active temporary AI sessions")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(Theme.muted)
                        ForEach(sessions, id: \.0.id) { vault, session in
                            HStack {
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(vault.name)
                                    Text("\(session.access.label) · \(session.timeWords)")
                                        .font(.caption)
                                        .foregroundStyle(Theme.accent)
                                        .monospacedDigit()
                                }
                                Spacer()
                                Button("Revoke", role: .destructive) {
                                    Task { await model.setAiSession(vault.id, access: nil) }
                                }
                                .buttonStyle(.borderless)
                            }
                        }
                    }
                    .padding(.vertical, 2)
                }
            }
        }
    }
}

/// A setting with what it does under it, in one row: a line of text of its own would be cut off from it by the list's divider.
private struct Explained<Setting: View>: View {
    let what: String
    let setting: Setting

    init(_ what: String, @ViewBuilder setting: () -> Setting) {
        self.what = what
        self.setting = setting()
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            setting
            Text(what).font(.caption).foregroundStyle(Theme.muted)
        }
        .padding(.vertical, 2)
    }
}

private struct SettingsPrivacyPage: View {
    @Environment(AppModel.self) private var model
    @State private var openHidden = false
    @State private var openAiApps = false
    @State private var openSettingsHistory = false
    @State private var shareOnline: Bool?
    @State private var shareRead: Bool?
    @State private var savingPresencePrivacy = false

    var body: some View {
        @Bindable var prefs = DisplayPrefs.shared
        Form {
            Group {
            Section {
                Explained("When off, others can't see when you're online or last seen, and you won't see theirs.") {
                    Toggle("Share online status", isOn: Binding(
                        get: { shareOnline ?? model.presence.privacy?.shareOnline ?? true },
                        set: { on in Task { await togglePresencePrivacy(shareOnline: on) } }
                    ))
                    .disabled(savingPresencePrivacy || (shareOnline == nil && model.presence.privacy == nil))
                }
                Explained("When off, others won't see when you've read their messages, and you won't see theirs.") {
                    Toggle("Share read status", isOn: Binding(
                        get: { shareRead ?? model.presence.privacy?.shareRead ?? true },
                        set: { on in Task { await togglePresencePrivacy(shareRead: on) } }
                    ))
                    .disabled(savingPresencePrivacy || (shareRead == nil && model.presence.privacy == nil))
                }
            } header: {
                Text("Shared spaces activity")
            }
            Section {
                Explained("Helps improve reliability with anonymous screen views, feature counts, and scrubbed crash reports. Never includes note text, titles, search queries, or personal details.") {
                    Toggle("Share anonymous diagnostics", isOn: Binding(
                        get: { prefs.telemetryEnabled },
                        set: { next in
                            prefs.telemetryEnabled = next
                            if !next { model.clearPendingTelemetry() }
                        }
                    ))
                }
            } header: {
                Text("Anonymous usage and crash reports")
            }
            if model.isFeatureEnabled(FeatureFlags.privateSpaces) || model.vaults.contains(where: { $0.isPrivate || $0.isEncrypted || $0.hidden }) {
                Section {
                    Picker("Lock after", selection: Binding(
                        get: { prefs.lockAfter },
                        set: { next in prefs.lockAfter = next; model.onLockAfterChanged() }
                    )) {
                        ForEach(DisplayPrefs.lockAfters, id: \.0) { Text($0.1).tag($0.0) }
                    }
                } header: {
                    Text("Screen-Locked spaces")
                } footer: {
                    #if os(macOS)
                    Text("How long a Screen-Locked space stays open on this device with nothing done. Leaving the space locks it as soon as you switch away or leave the window; it always locks when the app goes to the background.")
                    #else
                    Text("How long a Screen-Locked space stays open on this device with nothing done. Leaving the space locks it as soon as you switch away; it always locks when the app goes to the background.")
                    #endif
                }
                Section {
                    OpenRow(title: "Open a hidden space", icon: "lock") { openHidden = true }
                } header: {
                    Text("Hidden spaces")
                } footer: {
                    Text("A hidden space stays out of the app until its PIN is entered.")
                }
            }
            if model.isFeatureEnabled(FeatureFlags.aiMcp) {
                Section {
                    OpenRow(
                        title: "AI apps",
                        icon: "sparkles",
                        detail: "Connector address, per-space access, temporary sessions and activity"
                    ) {
                        openAiApps = true
                    }
                } header: {
                    Text("AI apps")
                } footer: {
                    Text("Connect Claude or other AI apps and choose which spaces they can read or edit.")
                }
            }
            Section {
                OpenRow(title: "See settings history", icon: "clock.arrow.circlepath") { openSettingsHistory = true }
            } header: {
                Text("Settings history")
            } footer: {
                Text("What was changed in settings, by you, by others in shared spaces and by AI apps, with a way to change most of it back.")
            }
            }
            .macGroupedCardSurface()
        }
        .themedForm()
        .macSerifTitle("Privacy and security", showSettingsBack: true)
        .navigationDestination(isPresented: $openHidden) { HiddenSpacePage { openHidden = false } }
        .navigationDestination(isPresented: $openAiApps) { SettingsAiAppsPage() }
        .navigationDestination(isPresented: $openSettingsHistory) {
            SettingsHistoryView(vaultId: nil)
                .pageBackground()
                .macSerifTitle("Settings history", showSettingsBack: true)
                .environment(\.settingsBack, { openSettingsHistory = false })
        }
        .task { await load() }
    }

    private func load() async {
        if let p = await model.presence.loadPrivacy(model: model) {
            shareOnline = p.shareOnline
            shareRead = p.shareRead
        }
    }

    private func togglePresencePrivacy(shareOnline newOnline: Bool? = nil, shareRead newRead: Bool? = nil) async {
        let prevOnline = shareOnline
        let prevRead = shareRead
        if let newOnline { shareOnline = newOnline }
        if let newRead { shareRead = newRead }
        savingPresencePrivacy = true
        defer { savingPresencePrivacy = false }
        do {
            let updated = try await model.presence.updatePrivacy(shareOnline: newOnline, shareRead: newRead, model: model)
            shareOnline = updated.shareOnline
            shareRead = updated.shareRead
        } catch {
            shareOnline = prevOnline
            shareRead = prevRead
            model.say("Connect to the internet to change this.")
        }
    }
}

// MARK: - AI apps

private struct SettingsAiAppsPage: View {
    @Environment(AppModel.self) private var model
    @State private var apps: [ConnectedApp]?
    @State private var counts7d: [String: Int] = [:]
    @State private var expandedAppId: String?
    @State private var defaultAiAccess: Vault.AIAccess?
    @State private var settingsAllowed: Bool?
    @State private var savingAiDefault = false
    @State private var aiVaultFilter = ""
    @State private var filteringAiVaults = false

    var body: some View {
        let ownedOpen = model.vaults.filter { $0.isOwner && !$0.isPrivate }
        let ownedConfigurable = model.vaults.filter { $0.isOwner && !$0.isEncrypted && (!$0.isPrivate || !model.lockedVaults.contains($0.id)) }
        let shownDefault = defaultAiAccess ?? ownedOpen.first(where: { $0.ai_access_override == nil })?.ai_access ?? .write
        let q = (ownedConfigurable.count > 6 && filteringAiVaults) ? aiVaultFilter.trimmingCharacters(in: .whitespaces).lowercased() : ""
        let shownVaults = q.isEmpty ? ownedConfigurable : ownedConfigurable.filter { $0.name.lowercased().contains(q) }
        let lockedPrivateCount = model.vaults.filter { $0.isOwner && $0.isPrivate && !$0.isEncrypted && model.lockedVaults.contains($0.id) && !$0.hidden }.count
        let encryptedCount = model.vaults.filter { $0.isEncrypted && !($0.hidden && model.lockedVaults.contains($0.id)) }.count
        let sharedOpen = model.vaults.filter { !$0.isOwner && !$0.isPrivate && !$0.isWithheld && $0.ai_access != .off }

        Form {
            Section {
                LabeledContent("Connector address") {
                    Text(model.api.mcpURL.absoluteString).textSelection(.enabled)
                }
                Button("Copy address") { Clipboard.copy(model.api.mcpURL.absoluteString); model.say("Copied") }
            } header: {
                Text("Connector")
            } footer: {
                Text("Claude and other AI apps can read and edit spaces you open to them. In the app, add a custom connector with this address.")
            }

            Section("Access") {
                Explained("Applies to every unlocked space you own, including new ones, unless you choose otherwise below. Screen-Locked spaces default to off; end-to-end encrypted spaces are always off.") {
                    Picker("Default for open spaces", selection: Binding(get: { shownDefault }, set: { next in Task { await changeAiDefault(next) } })) {
                        ForEach(Vault.AIAccess.allCases, id: \.self) { a in Text(a.label).tag(a) }
                    }
                    .disabled(savingAiDefault)
                }
                ActiveAiSessions()
                Explained("In spaces they may read and write: a space's name, description, rules and archiving (where you're its owner or an admin), your notifications for it, and pinning it; and your default for shared spaces' notifications. Never AI access, PINs, encryption, hidden spaces or people.") {
                    Toggle("Let AI apps change settings", isOn: Binding(
                        get: { settingsAllowed == true },
                        set: { on in Task { await toggleAiSettings(on) } }
                    ))
                    .disabled(settingsAllowed == nil)
                }
            }

            Section("Per-space access") {
                if ownedConfigurable.count > 6 {
                    if filteringAiVaults {
                        HStack {
                            TextField("Filter spaces…", text: $aiVaultFilter)
                            Button("Done") { aiVaultFilter = ""; filteringAiVaults = false }
                                .buttonStyle(.borderless)
                        }
                    } else {
                        HStack {
                            Text("Spaces (\(ownedConfigurable.count))").font(.caption).foregroundStyle(Theme.muted)
                            Spacer()
                            Button("Filter") { filteringAiVaults = true }
                                .buttonStyle(.borderless)
                        }
                    }
                }
                ForEach(shownVaults) { vault in
                    if vault.isPrivate {
                        Picker("\(vault.name) (Screen-Locked)", selection: Binding(
                            get: { vault.ai_access },
                            set: { next in Task { await changeVaultAi(vault, next == .off ? .default : Vault.AIAccessSetting(rawValue: next.rawValue) ?? .default) } }
                        )) {
                            Text("Off (default)").tag(Vault.AIAccess.off)
                            Text("Read").tag(Vault.AIAccess.read)
                            Text("Read and write").tag(Vault.AIAccess.write)
                        }
                    } else {
                        Picker(vault.name, selection: Binding(get: { vault.aiAccessSetting }, set: { next in Task { await changeVaultAi(vault, next) } })) {
                            Text("Default (\(shownDefault.label))").tag(Vault.AIAccessSetting.default)
                            Text("Off").tag(Vault.AIAccessSetting.off)
                            Text("Read").tag(Vault.AIAccessSetting.read)
                            Text("Read and write").tag(Vault.AIAccessSetting.write)
                        }
                    }
                }
                if !q.isEmpty && shownVaults.isEmpty {
                    Text("No space matches “\(aiVaultFilter)”.").foregroundStyle(Theme.muted)
                }
                if lockedPrivateCount > 0 {
                    Text("\(lockedPrivateCount) Screen-Locked \(lockedPrivateCount == 1 ? "space is locked" : "spaces are locked") — unlock \(lockedPrivateCount == 1 ? "it" : "them") first to change AI access (off by default).")
                        .font(.caption).foregroundStyle(Theme.muted)
                }
                if encryptedCount > 0 {
                    Text("\(encryptedCount) \(encryptedCount == 1 ? "encrypted space is" : "encrypted spaces are") always off.")
                        .font(.caption).foregroundStyle(Theme.muted)
                }
                if !sharedOpen.isEmpty {
                    Text("Shared spaces open to AI (read only): " + sharedOpen.map(\.name).joined(separator: ", ") + ".")
                        .font(.caption).foregroundStyle(Theme.muted)
                }
            }

            Section("Connected apps") {
                ForEach(apps ?? []) { app in
                    let expanded = expandedAppId == app.id
                    let recent = counts7d[app.name] ?? 0
                    VStack(alignment: .leading, spacing: 8) {
                        HStack {
                            VStack(alignment: .leading, spacing: 2) {
                                Text(app.name)
                                Text(aiAppSubtitle(app, recentCount: recent))
                                    .font(.caption).foregroundStyle(Theme.muted)
                            }
                            Spacer()
                            if app.scope != "reports" {
                                Button(expanded ? "Hide activity" : "Activity") {
                                    expandedAppId = expanded ? nil : app.id
                                }
                                .buttonStyle(.bordered)
                                .controlSize(.small)
                            }
                            Button("Disconnect") { Task { try? await model.api.disconnectAiApp(app.id); await load() } }
                                .buttonStyle(.borderless)
                        }
                        if expanded {
                            AiActivityFeedView(appName: app.name, onCounts: { counts7d = $0 })
                        }
                    }
                    .padding(.vertical, 2)
                }
                if apps?.isEmpty == true {
                    Text("No AI app is connected.").foregroundStyle(Theme.muted)
                }
            }
        }
        .themedForm()
        .macSerifTitle("AI apps")
        .task { await load() }
    }

    private func load() async {
        if let stored = try? await model.repo.meta(VaultOps.defaultAiKey, as: Vault.AIAccess.self) {
            defaultAiAccess = defaultAiAccess ?? stored
        }
        if let info = try? await model.api.aiAppsInfo() {
            apps = info.apps
            defaultAiAccess = info.default_access ?? .write
            settingsAllowed = info.settings == true
            try? await model.repo.setMeta(VaultOps.defaultAiKey, defaultAiAccess)
        }
        if let act = try? await model.api.aiActivity(limit: 0) {
            counts7d = act.counts_7d
        }
    }

    private func aiAppSubtitle(_ app: ConnectedApp, recentCount: Int) -> String {
        var parts: [String] = []
        if app.scope == "reports" { parts.append("Reports only, no notes") }
        parts.append(app.last_used_at.map { "Last used " + Date(ms: $0).formatted(date: .abbreviated, time: .shortened) } ?? "Not used yet")
        if app.scope != "reports" && recentCount > 0 {
            parts.append("\(recentCount) \(recentCount == 1 ? "change" : "changes") in last 7 days")
        }
        return parts.joined(separator: " · ")
    }

    private func toggleAiSettings(_ on: Bool) async {
        settingsAllowed = on
        do {
            try await model.api.setAiSettingsAllowed(on)
            model.say(on ? "AI apps may change settings" : "AI apps may no longer change settings")
        } catch {
            settingsAllowed = !on
            model.say("Connect to the internet to change this.")
        }
    }

    private func changeAiDefault(_ next: Vault.AIAccess) async {
        savingAiDefault = true
        defer { savingAiDefault = false }
        do {
            _ = try await model.repo.setAiDefaultLocal(ownerId: model.accountId, access: next)
            defaultAiAccess = next
            await model.refresh()
            model.sync?.schedule(after: 0)
            model.say("Default AI access updated")
        } catch {
            model.say("That change couldn't be saved.")
        }
    }

    private func changeVaultAi(_ vault: Vault, _ next: Vault.AIAccessSetting) async {
        do {
            try await VaultEncryption(model: model).save(vault, VaultChanges(ai_access: next))
            model.say("AI access changed")
        } catch {
            model.say((error as? APIError == .offline) ? "Connect to the internet to change a space." : "That change couldn't be saved.")
        }
    }
}

// MARK: - Your data

private struct SettingsDataPage: View {
    @Environment(AppModel.self) private var model
    @Environment(\.webAuthenticationSession) private var webAuth
    @State private var exporting: ExportFile?
    @State private var restoring = false
    @State private var importing = false
    @State private var importingPhotos = false
    @State private var importingTelegram = false
    @State private var connectingTelegram = false
    @State private var importingWhatsApp = false
    @State private var importingNotes = false
    @State private var connectingNotion = false
    @State private var connectingCalendar = false
    @State private var pickingGooglePhotos = false
    @State private var exportingRich = false
    @State private var capturingQuick = false
    @State private var confirmTelegramSignOut = false
    @State private var drive: DriveStorageStatus?
    @State private var offline = false

    private var stamp: String { DateKey.today() }

    /// How the sentence about waiting photos and files ends, as the web's `WHY`.
    private var whyWaiting: String {
        switch model.uploads.problem {
        case .needsDrive:
            // Waiting only in spaces others own, their Google Drive isn't this account's to connect.
            model.uploads.noDrive.contains { model.vault($0)?.isOwner ?? true } ? " until Google Drive is connected." : " until the space's owner connects Google Drive."
        case .notConfigured: " until storage is set up on the server."
        case .offline: " until you are back online."
        case .signedOut: " until you sign in again."
        case .failed: ". Some uploads failed and will be retried."
        case nil: "."
        }
    }

    var body: some View {
        Form {
            Group {
            Section {
                #if os(macOS)
                HStack {
                    Button("Rich export & calendar feed…") { exportingRich = true }.prominentOnAccent()
                    Button("Download backup") { exportBackup() }.buttonStyle(.bordered)
                    Button("Restore from backup") { restoring = true }.buttonStyle(.bordered)
                    Button("Quick Markdown") { exportMarkdown() }.buttonStyle(.bordered)
                }
                #else
                Button("Rich export, calendar feed & Drive backup…") { exportingRich = true }.fontWeight(.semibold)
                Button("Download backup") { exportBackup() }
                Button("Restore from backup") { restoring = true }
                Button("Quick Markdown export") { exportMarkdown() }
                #endif
            } header: {
                Text("Backup & export")
            } footer: {
                Text("Your notes sync to your account. A backup is an extra copy you control. Unlock a Screen-Locked space first to include it.")
            }
            Section {
                Button("Open Quick Capture…") { capturingQuick = true }
                #if os(macOS)
                    .buttonStyle(.bordered)
                #endif
            } header: {
                Text("Quick capture & Shortcuts")
            } footer: {
                #if os(macOS)
                Text("Use Siri or Apple Shortcuts (“Save to Notes”), the macOS menu bar icon, or notesapp://capture links to save notes, todos, and web links from anywhere.")
                #else
                Text("Use Siri or Apple Shortcuts (“Save to Notes”) or notesapp://capture links to save notes, todos, and web links from anywhere.")
                #endif
            }
            let showTelegram = model.isFeatureEnabled(FeatureFlags.telegramSync)
            let showIntegrations = model.isFeatureEnabled(FeatureFlags.integrations)
            if showTelegram || showIntegrations {
                Section {
                    if showTelegram {
                        if model.telegram.isConnected {
                            let activeCount = model.telegram.linked.filter { !$0.unlinked }.count
                            LabeledContent("Telegram", value: "Connected as \(model.telegram.connectedName ?? "Telegram")")
                            if activeCount > 0 {
                                Text("\(activeCount) linked \(activeCount == 1 ? "chat" : "chats") syncing on this device.")
                                    .font(.caption).foregroundStyle(Theme.muted)
                            }
                            #if os(macOS)
                            HStack(spacing: 10) {
                                Button("Manage Telegram chats…") { connectingTelegram = true }.buttonStyle(.bordered)
                                Button("Sign out of Telegram", role: .destructive) { confirmTelegramSignOut = true }
                            }
                            #else
                            Button("Manage Telegram chats…") { connectingTelegram = true }
                            Button("Sign out of Telegram", role: .destructive) { confirmTelegramSignOut = true }
                            #endif
                        } else if model.telegram.hasSavedSession {
                            if case .error(let msg) = model.telegram.state {
                                LabeledContent("Telegram", value: "Connection paused")
                                Text(msg)
                                    .font(.caption).foregroundStyle(Theme.alert)
                                #if os(macOS)
                                HStack(spacing: 10) {
                                    Button("Retry connection") { model.telegram.retryReconnectNow() }.prominentOnAccent()
                                    Button("Manage Telegram…") { connectingTelegram = true }.buttonStyle(.bordered)
                                    Button("Sign out", role: .destructive) { confirmTelegramSignOut = true }.buttonStyle(.bordered)
                                }
                                #else
                                Button("Retry connection") { model.telegram.retryReconnectNow() }.fontWeight(.semibold)
                                Button("Manage Telegram…") { connectingTelegram = true }
                                Button("Sign out", role: .destructive) { confirmTelegramSignOut = true }
                                #endif
                            } else {
                                LabeledContent("Telegram", value: "Connecting…")
                                Button("Manage Telegram…") { connectingTelegram = true }
                                #if os(macOS)
                                    .buttonStyle(.bordered)
                                #endif
                            }
                        } else {
                            Button("Connect Telegram…") { connectingTelegram = true }
                            #if os(macOS)
                                .buttonStyle(.bordered)
                            #endif
                        }
                    }
                    if showIntegrations {
                        #if os(macOS)
                        HStack(spacing: 10) {
                            Button("Connect Notion…") { connectingNotion = true }.buttonStyle(.bordered)
                            Button("Connect Calendar & .ics…") { connectingCalendar = true }.buttonStyle(.bordered)
                            Button("Pick from Google Photos…") { pickingGooglePhotos = true }.buttonStyle(.bordered)
                        }
                        #else
                        Button("Connect Notion…") { connectingNotion = true }
                        Button("Connect Calendar & .ics…") { connectingCalendar = true }
                        Button("Pick from Google Photos…") { pickingGooglePhotos = true }
                        #endif
                    }
                } header: {
                    Text("Connect & sync")
                } footer: {
                    Text("Keep chats, pages, and photos synced directly from your other accounts. Linked chats and Notion sources stay in sync across all your devices.")
                }
            }
            Section {
                #if os(macOS)
                HStack(spacing: 10) {
                    Button("Import WhatsApp chat…") { importingWhatsApp = true }.buttonStyle(.bordered)
                    Button("Import notes & journals…") { importingNotes = true }.buttonStyle(.bordered)
                }
                HStack(spacing: 10) {
                    Button("Import Markdown") { importing = true }.buttonStyle(.bordered)
                    Button("Import photo library…") { importingPhotos = true }.buttonStyle(.bordered)
                    Button("Import Telegram export…") { importingTelegram = true }.buttonStyle(.bordered)
                }
                #else
                Button("Import WhatsApp chat…") { importingWhatsApp = true }
                Button("Import notes & journals (Keep, Day One, Notion, Markdown)…") { importingNotes = true }
                Button("Import Markdown files") { importing = true }
                Button("Import photo library…") { importingPhotos = true }
                Button("Import Telegram export…") { importingTelegram = true }
                #endif
            } header: {
                Text("Import from another app")
            } footer: {
                Text("Bring in chats from WhatsApp or Telegram Desktop, notes from Google Keep, Day One, Notion, or Obsidian/Markdown, or a photo library.")
            }
            Section {
                if offline { Text("Connect to the internet to see whether Google Drive is connected.").foregroundStyle(Theme.muted) }
                if let drive {
                    if !drive.configured {
                        Text("Photo and file storage isn't set up on the server yet, so they stay on the device that added them for now.").foregroundStyle(Theme.muted)
                    } else if drive.connected {
                        if let storage = drive.storage {
                            DriveStorageMeter(storage: storage, appBytes: drive.appBytes ?? 0)
                        }
                        LabeledContent("Google Drive", value: "Connected" + (drive.email.map { " to \($0)" } ?? ""))
                        Button("Disconnect Google Drive") { Task { await disconnectDrive() } }
                    } else {
                        Button("Connect Google Drive") { Task { await connectDrive() } }
                    }
                }
                let waiting = model.uploads.waiting
                if waiting > 0 { Text("\(waiting) \(waiting == 1 ? "photo or file is" : "photos and files are") waiting to upload\(whyWaiting)").foregroundStyle(Theme.muted) }
            } header: {
                Text("Photos and files")
            } footer: {
                Text("Photos and attached files (up to 25 MB each) are saved on this device first, then uploaded to a folder called “Notes app photos” in the Google Drive of the space's owner.")
            }
            }
            .macGroupedCardSurface()
        }
        .themedForm()
        .macSerifTitle("Your data", showSettingsBack: true)
        .task { await load() }
        .fileExporter(isPresented: Binding(get: { exporting != nil }, set: { if !$0 { exporting = nil } }), document: exporting, contentType: exporting?.type ?? .json, defaultFilename: exporting?.name) { _ in
            exporting = nil
        }
        .fileImporter(isPresented: $restoring, allowedContentTypes: [.json]) { result in
            guard case .success(let url) = result else { return }
            restore(url)
        }
        .fileImporter(isPresented: $importing, allowedContentTypes: [.plainText, UTType(filenameExtension: "md") ?? .plainText, .zip], allowsMultipleSelection: true) { result in
            guard case .success(let urls) = result else { return }
            importMarkdown(urls)
        }
        .sheet(isPresented: $importingPhotos) {
            PhotoLibraryImportSheet()
        }
        .sheet(isPresented: $importingTelegram) {
            TelegramImportSheet()
        }
        .sheet(isPresented: $connectingTelegram) {
            TelegramConnectSheet()
        }
        .sheet(isPresented: $importingWhatsApp) {
            WhatsAppImportSheet()
        }
        .sheet(isPresented: $importingNotes) {
            NotesImportSheet()
        }
        .sheet(isPresented: $connectingNotion) {
            NotionConnectSheet()
        }
        .sheet(isPresented: $connectingCalendar) {
            CalendarConnectSheet()
        }
        .sheet(isPresented: $pickingGooglePhotos) {
            GooglePhotosPickerSheet()
        }
        .sheet(isPresented: $exportingRich) {
            ExportSheet()
        }
        .sheet(isPresented: $capturingQuick) {
            QuickCaptureSheet(payload: QuickCapturePayload())
        }
        .confirmationDialog("Sign out of Telegram?", isPresented: $confirmTelegramSignOut) {
            Button("Sign out of Telegram", role: .destructive) {
                Task { await model.telegram.signOut() }
            }
        } message: {
            Text("Already imported messages stay in your spaces. Live syncing stops on this device.")
        }
    }

    private func load() async {
        offline = false
        do { drive = try await model.api.driveStorage() } catch { offline = true }
    }

    private func connectDrive() async {
        guard let url = try? await model.api.driveConnectURL(dev: AppBuild.isDev) else { return model.say("Couldn't start connecting. Check your connection and try again.") }
        do {
            let back = try await webAuth.authenticate(using: url, callback: .customScheme(AppBuild.scheme), additionalHeaderFields: [:])
            let result = URLComponents(url: back, resolvingAgainstBaseURL: false)?.queryItems?.first { $0.name == "result" }?.value
            model.say(SettingsPage.driveResult(result))
            await load()
            if result == "connected" { await model.sync?.sync() }
        } catch {}
    }

    private func disconnectDrive() async {
        do {
            try await model.api.disconnectDrive()
            model.say("Google Drive disconnected. Photos already there stay in your Drive.")
        } catch {
            model.say("Couldn't disconnect. Check your connection and try again.")
        }
        await load()
    }

    private func exportBackup() {
        let nowMs = Repository.milliseconds()
        let allowedVaults = model.vaults.filter { !$0.isWithheld && !model.lockedVaults.contains($0.id) }
        let vaultById = Dictionary(uniqueKeysWithValues: allowedVaults.map { ($0.id, $0) })
        let exportCards = model.cards.filter { card in
            guard let vault = vaultById[card.vaultId] else { return false }
            return !card.sealed && !card.viewOnce && !card.isExpired(chat: vault.chat, now: nowMs)
        }
        guard let data = try? Backup.make(vaults: allowedVaults, cards: exportCards) else { return }
        model.trackEvent("backup_exported")
        exporting = ExportFile(data: data, type: .json, name: "notes-backup-\(stamp).json")
    }

    private func exportMarkdown() {
        let allowedVaults = Dictionary(
            uniqueKeysWithValues: model.vaults
                .filter { !$0.isWithheld && !model.lockedVaults.contains($0.id) }
                .map { ($0.id, $0) }
        )
        exporting = ExportFile(data: Backup.zip(Backup.markdownFiles(model.index, vaults: allowedVaults)), type: .zip, name: "notes-markdown-\(stamp).zip")
    }

    private func restore(_ url: URL) {
        guard !model.viewOnly else {
            model.say("Turn off View only to restore a backup.")
            return
        }
        let startAccount = model.accountId
        let repo = model.repo
        let lockedSnap = model.lockedVaults
        Task {
            do {
                let cards = try await runDetached(priority: .userInitiated) { () throws -> [Card] in
                    let scoped = url.startAccessingSecurityScopedResource()
                    defer { if scoped { url.stopAccessingSecurityScopedResource() } }
                    let maxBackupBytes = 128 * 1024 * 1024
                    if let size = (try? url.resourceValues(forKeys: [.fileSizeKey]))?.fileSize, size > maxBackupBytes {
                        throw IntegrationAPIError(message: "Backup file is larger than 128 MB.")
                    }
                    let data = try Data(contentsOf: url)
                    if data.count > maxBackupBytes {
                        throw IntegrationAPIError(message: "Backup file is larger than 128 MB.")
                    }
                    return try Backup.parse(data)
                }
                guard model.accountId == startAccount else { return }
                let r = try await repo.importBackup(cards, locked: lockedSnap)
                guard model.accountId == startAccount else { return }
                model.say("Restored: \(r.added) added, \(r.updated) updated, \(r.skipped) already newer")
            } catch {
                if model.accountId == startAccount {
                    model.say(error.localizedDescription)
                }
            }
        }
    }

    private func importMarkdown(_ urls: [URL]) {
        guard !model.viewOnly else {
            model.say("Turn off View only to import Markdown.")
            return
        }
        let startAccount = model.accountId
        let todaySnap = model.today
        Task {
            let files = await runDetached(priority: .userInitiated) { () -> [(name: String, text: String)] in
                var out: [(name: String, text: String)] = []
                for url in urls {
                    let scoped = url.startAccessingSecurityScopedResource()
                    defer { if scoped { url.stopAccessingSecurityScopedResource() } }
                    if url.pathExtension.lowercased() == "zip" {
                        out += MarkdownImport.filesFromZip(url: url)
                    } else {
                        if let size = (try? url.resourceValues(forKeys: [.fileSizeKey]))?.fileSize,
                           size > MarkdownImport.maxZipEntryBytes {
                            continue
                        }
                        if let data = try? Data(contentsOf: url),
                           data.count <= MarkdownImport.maxZipEntryBytes,
                           let text = String(data: data, encoding: .utf8) {
                            out.append((url.lastPathComponent, text))
                        }
                    }
                }
                return out
            }
            guard model.accountId == startAccount else { return }
            let entries = MarkdownImport.entries(files, today: todaySnap)
            if case .saved(let ids, _) = await model.save(entries, SaveOptions()) {
                model.say("Imported \(ids.count) \(ids.count == 1 ? "file" : "files")", undoable: true)
            }
        }
    }
}

/// A file to save, for the system's save panel.
struct ExportFile: FileDocument {
    static let readableContentTypes: [UTType] = {
        var types: [UTType] = [.json, .zip, .html, .plainText]
        if let ics = UTType(filenameExtension: "ics"), !types.contains(ics) { types.append(ics) }
        return types
    }()
    var data: Data
    var fileURL: URL?
    var type: UTType
    var name: String

    init(data: Data, type: UTType, name: String) {
        self.data = data
        self.fileURL = nil
        self.type = type
        self.name = name
    }

    init(fileURL: URL, type: UTType, name: String) {
        self.data = Data()
        self.fileURL = fileURL
        self.type = type
        self.name = name
    }

    init(configuration: ReadConfiguration) throws {
        data = configuration.file.regularFileContents ?? Data()
        fileURL = nil
        type = .json
        name = "file"
    }

    func fileWrapper(configuration: WriteConfiguration) throws -> FileWrapper {
        if let fileURL {
            // Lazy file-backed wrapper avoids buffering large ZIPs in RAM; caller keeps temp file alive until export ends.
            return try FileWrapper(url: fileURL, options: [])
        }
        return FileWrapper(regularFileWithContents: data)
    }
}

enum DeleteAccountSummaryFormatter {
    struct Row: Identifiable, Equatable {
        let id: String
        let text: String
    }

    static func rows(
        summary: AccountSummary,
        vaults: [Vault],
        lockedVaults: Set<String>
    ) -> [Row] {
        let vaultById = Dictionary(uniqueKeysWithValues: vaults.map { ($0.id, $0) })
        return summary.vaults.compactMap { v in
            if let local = vaultById[v.id] {
                let isLocked = lockedVaults.contains(v.id)
                if local.hidden && isLocked { return nil }
                if isLocked {
                    let display = local.resolveLockedDisplay(locked: true)
                    let text = display.showLockIcon ? "\(display.name) (locked)" : display.name
                    return Row(id: v.id, text: text)
                }
            }
            let entryWord = v.cards == 1 ? "entry" : "entries"
            let sharedPart = v.others > 0 ? ", shared with \(v.others) \(v.others == 1 ? "person" : "people") who'll lose it" : ""
            return Row(id: v.id, text: "\(v.name): \(v.cards) \(entryWord)\(sharedPart)")
        }
    }
}

/// Deleting this account, after it says what goes with it and the account's email is typed to confirm.
struct DeleteAccountSheet: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @State private var summary: AccountSummary?
    @State private var email = ""
    @State private var failed: String?
    @State private var exporting: ExportFile?

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    Text("This deletes your account and everything in the spaces you own, on the server and on your devices. It can't be undone.")
                    if let summary {
                        ForEach(DeleteAccountSummaryFormatter.rows(summary: summary, vaults: model.vaults, lockedVaults: model.lockedVaults)) { row in
                            Text(row.text)
                        }
                        if summary.joined > 0 { Text("You'll also leave \(summary.joined) \(summary.joined == 1 ? "space" : "spaces") of other people.") }
                    }
                    Button("Export as Markdown first") {
                        let allowedVaults = Dictionary(
                            uniqueKeysWithValues: model.vaults
                                .filter { !$0.isWithheld && !model.lockedVaults.contains($0.id) }
                                .map { ($0.id, $0) }
                        )
                        exporting = ExportFile(data: Backup.zip(Backup.markdownFiles(model.index, vaults: allowedVaults)), type: .zip, name: "notes-markdown-\(DateKey.today()).zip")
                    }
                }
                Section("Type your email to confirm") {
                    TextField("Email", text: $email)
                    if let failed { Text(failed).foregroundStyle(Theme.alert) }
                    Button("Delete my account", role: .destructive) {
                        Task {
                            do {
                                try await model.api.deleteAccount(email: email)
                                dismiss()
                                model.forgetAccount()
                            } catch {
                                failed = error.localizedDescription
                            }
                        }
                    }
                    .disabled(email.lowercased() != model.account?.email.lowercased())
                }
            }
            .formStyle(.grouped)
            .navigationTitle("Delete account")
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } } }
            // Keep `.fileExporter` inside the sheet so iOS can present it without colliding with the sheet itself.
            .fileExporter(isPresented: Binding(get: { exporting != nil }, set: { if !$0 { exporting = nil } }), document: exporting, contentType: exporting?.type ?? .zip, defaultFilename: exporting?.name) { _ in
                exporting = nil
            }
            .task { summary = try? await model.api.accountSummary() }
        }
    }
}
