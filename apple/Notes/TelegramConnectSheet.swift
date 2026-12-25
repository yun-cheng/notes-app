import NotesKit
import SwiftUI

struct TelegramConnectSheet: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss

    private enum AuthTab: String, CaseIterable { case qr = "QR code", phone = "Phone number" }
    private enum PhoneStep { case phone, code }
    private enum SortBy: String, CaseIterable { case telegram = "As in Telegram", name = "Name" }

    @State private var authTab: AuthTab = .qr
    @State private var phoneStep: PhoneStep = .phone
    @State private var phone = ""
    @State private var phoneCodeHash = ""
    @State private var code = ""
    @State private var password = ""
    @State private var busy = false
    @State private var authError: String?

    @State private var activeTab: TelegramImport.ChatTab = .all
    @State private var searchText = ""
    @State private var sortBy: SortBy = .telegram
    @State private var selectedDialogIds: Set<TelegramLiveChat.ID> = []
    @State private var modeByDialogId: [TelegramLiveChat.ID: TelegramSyncMode] = [:]
    @State private var confirmSignOut = false
    @State private var forceSignIn = false

    private var tg: TelegramLiveService { model.telegram }

    var body: some View {
        NavigationStack {
            Group {
                if !tg.isConfigured {
                    unconfiguredView
                } else if tg.isConnected {
                    connectedView
                } else if tg.state == .needs2FA {
                    passwordView
                } else if tg.hasSavedSession && !forceSignIn {
                    reconnectingView
                } else {
                    signInView
                }
            }
            .navigationTitle("Telegram")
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
        .frame(minWidth: 460, minHeight: 500)
        #endif
        .onDisappear { tg.stopQRLogin(forceCloseLogin: true) }
        .onChange(of: tg.isConnected) { _, connected in
            if connected { forceSignIn = false }
        }
        .confirmationDialog("Sign out of Telegram?", isPresented: $confirmSignOut) {
            Button("Sign out of Telegram", role: .destructive) {
                phoneStep = .phone
                code = ""
                password = ""
                authError = nil
                selectedDialogIds = []
                modeByDialogId = [:]
                Task { await tg.signOut() }
            }
        } message: {
            Text("Already imported messages stay in your spaces. Live syncing stops on this device.")
        }
    }

    // MARK: - Unconfigured Build

    private var unconfiguredView: some View {
        Form {
            Section("Not set up in this build") {
                Text("Live Telegram sync needs Telegram API credentials (`TELEGRAM_API_ID` and `TELEGRAM_API_HASH` from my.telegram.org) supplied when this app is built.")
                    .font(.subheadline)
                    .foregroundStyle(Theme.muted)
                Text("You can still bring in any chat right now using Import from Telegram in Settings → Your data with a Telegram Desktop JSON export.")
                    .font(.caption)
                    .foregroundStyle(Theme.muted)
            }
        }
        .formStyle(.grouped)
    }

    // MARK: - Reconnecting Saved Session

    private var reconnectingView: some View {
        Form {
            Section {
                if case .error(let msg) = tg.state {
                    Text(msg)
                        .font(.subheadline)
                        .foregroundStyle(Theme.alert)
                    HStack(spacing: 10) {
                        Button("Try again") { tg.retryReconnectNow() }
                            .prominentOnAccent()
                        Button("Sign in again") { forceSignIn = true }
                            .buttonStyle(.bordered)
                        Button("Sign out", role: .destructive) { confirmSignOut = true }
                            .buttonStyle(.bordered)
                    }
                } else {
                    HStack(spacing: 10) {
                        ProgressView()
                        Text("Reconnecting to Telegram…")
                            .font(.subheadline)
                            .foregroundStyle(Theme.muted)
                    }
                    Button("Sign in again") { forceSignIn = true }
                        .buttonStyle(.bordered)
                }
            } footer: {
                Text("Your Telegram session is already saved on this device. Waiting to reconnect before asking you to sign in again.")
            }
        }
        .formStyle(.grouped)
        .task { tg.ensureConnectedOnForeground() }
    }

    // MARK: - Sign In (QR / Phone)

    private var signInView: some View {
        Form {
            Section {
                Picker("Sign in with", selection: $authTab) {
                    ForEach(AuthTab.allCases, id: \.self) { Text($0.rawValue).tag($0) }
                }
                .pickerStyle(.segmented)
                .segmentedAccentTint()
            }

            if authTab == .qr {
                Section {
                    VStack(spacing: 12) {
                        if let img = tg.qrImage {
                            Image(platform: img)
                                .interpolation(.none)
                                .resizable()
                                .scaledToFit()
                                .frame(width: 200, height: 200)
                                .padding(10)
                                .background(RoundedRectangle(cornerRadius: 12).fill(Color.white))
                        } else {
                            ProgressView()
                                .frame(width: 200, height: 200)
                        }
                        Text("Open Telegram on your phone → Settings → Devices → Link Desktop Device, then scan this code.")
                            .font(.caption)
                            .foregroundStyle(Theme.muted)
                            .multilineTextAlignment(.center)
                        Button("Refresh QR code") { tg.startQRLogin() }
                            .buttonStyle(.bordered)
                    }
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 8)
                } footer: {
                    Text("Your Telegram session stays only on this device and is never sent to the Notes server.")
                }
            } else {
                Section {
                    if phoneStep == .phone {
                        TextField("Phone number (e.g. +1 555 0100)", text: $phone)
                            #if os(iOS)
                            .keyboardType(.phonePad)
                            #endif
                        Button("Send code") { sendCode() }
                            .prominentOnAccent()
                            .disabled(phone.trimmingCharacters(in: .whitespaces).isEmpty || busy)
                    } else {
                        LabeledContent("Phone", value: phone)
                        TextField("Verification code", text: $code)
                            #if os(iOS)
                            .keyboardType(.numberPad)
                            #endif
                        HStack {
                            Button("Verify") { verifyCode() }
                                .prominentOnAccent()
                                .disabled(code.trimmingCharacters(in: .whitespaces).isEmpty || busy)
                            Button("Back") { phoneStep = .phone; code = ""; authError = nil }
                        }
                    }
                } header: {
                    Text("Phone verification")
                } footer: {
                    Text("Your Telegram session stays only on this device and is never sent to the Notes server.")
                }
            }

            if case .error(let msg) = tg.state {
                Section { Text(msg).foregroundStyle(Theme.alert).font(.caption) }
            }
            if let authError {
                Section { Text(authError).foregroundStyle(Theme.alert).font(.caption) }
            }
        }
        .formStyle(.grouped)
        .task(id: authTab) {
            authError = nil
            if authTab == .qr { tg.startQRLogin() } else { tg.stopQRLogin() }
        }
    }

    // MARK: - 2FA Password

    private var passwordView: some View {
        Form {
            Section("Two-step verification") {
                Text("This Telegram account has a cloud password enabled.")
                    .font(.subheadline)
                    .foregroundStyle(Theme.muted)
                SecureField("Telegram password", text: $password)
                HStack {
                    Button("Continue") { verifyPassword() }
                        .prominentOnAccent()
                        .disabled(password.isEmpty || busy)
                    Button("Start over") {
                        phoneStep = .phone
                        code = ""
                        password = ""
                        authError = nil
                        tg.resetAuthFlow()
                    }
                    .disabled(busy)
                }
                if let authError {
                    Text(authError).foregroundStyle(Theme.alert).font(.caption)
                }
            }
        }
        .formStyle(.grouped)
    }

    // MARK: - Connected & Chat Picker

    private var shownDialogs: [TelegramLiveChat] {
        let q = searchText.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let filtered = tg.dialogs.filter { d in
            guard activeTab.matches(type: d.type) else { return false }
            if q.isEmpty { return true }
            return d.name.lowercased().contains(q)
        }
        switch sortBy {
        case .telegram: return filtered
        case .name: return filtered.sorted { $0.name.localizedCaseInsensitiveCompare($1.name) == .orderedAscending }
        }
    }

    private var connectedView: some View {
        let shown = shownDialogs
        return Form {
            Section("Connected account") {
                HStack {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(tg.connectedName ?? "Telegram").fontWeight(.semibold)
                        Text("Direct connection from this device")
                            .font(.caption)
                            .foregroundStyle(Theme.muted)
                    }
                    Spacer()
                    Button("Sign out", role: .destructive) { confirmSignOut = true }
                        .buttonStyle(.bordered)
                }
            }

            Section {
                TelegramChatTabBar(chatTypes: tg.dialogs.map(\.type), activeTab: $activeTab)
                if tg.dialogs.count >= 6 {
                    TextField("Search chats…", text: $searchText)
                }
                Picker("Sort", selection: $sortBy) {
                    ForEach(SortBy.allCases, id: \.self) { Text($0.rawValue).tag($0) }
                }
                .pickerStyle(.segmented)
                .segmentedAccentTint()
                .frame(maxWidth: 240)
                if tg.loadingDialogs {
                    HStack(spacing: 8) {
                        ProgressView().controlSize(.small)
                        Text("Loading Telegram chats…").font(.caption).foregroundStyle(Theme.muted)
                    }
                } else if shown.isEmpty {
                    Text("No chats found.").foregroundStyle(Theme.muted)
                } else {
                    ForEach(shown) { d in
                        TelegramDialogRow(
                            chat: d,
                            isLinked: tg.linkedChat(peerType: d.peerType, peerId: d.peerId)?.unlinked == false,
                            isSelected: Binding(
                                get: { selectedDialogIds.contains(d.id) },
                                set: { on in
                                    if on { selectedDialogIds.insert(d.id) } else { selectedDialogIds.remove(d.id) }
                                }
                            ),
                            mode: Binding(
                                get: { modeByDialogId[d.id] ?? .scroll },
                                set: { modeByDialogId[d.id] = $0 }
                            )
                        )
                    }
                }
            } header: {
                HStack {
                    Text("Chats")
                    Spacer()
                    Button("Refresh") { Task { await tg.loadDialogs() } }.font(.caption)
                }
            }

            if !selectedDialogIds.isEmpty {
                Section {
                    Button {
                        linkSelected()
                    } label: {
                        Text("Link \(selectedDialogIds.count) \(selectedDialogIds.count == 1 ? "chat" : "chats")")
                    }
                    .prominentOnAccent()
                    .disabled(busy)
                }
            }
        }
        .formStyle(.grouped)
        .task {
            if tg.dialogs.isEmpty { await tg.loadDialogs() }
        }
    }

    // MARK: - Actions

    private func runAuth(_ work: @escaping @MainActor () async throws -> Void) {
        busy = true
        authError = nil
        Task {
            defer { busy = false }
            do {
                try await work()
            } catch {
                authError = error.localizedDescription
            }
        }
    }

    private func sendCode() {
        let trimmedPhone = phone.trimmingCharacters(in: .whitespaces)
        runAuth {
            phoneCodeHash = try await tg.sendPhoneCode(phone: trimmedPhone)
            phoneStep = .code
        }
    }

    private func verifyCode() {
        let trimmedPhone = phone.trimmingCharacters(in: .whitespaces)
        let trimmedCode = code.trimmingCharacters(in: .whitespaces)
        runAuth {
            try await tg.verifyPhoneCode(
                phone: trimmedPhone,
                phoneCodeHash: phoneCodeHash,
                code: trimmedCode
            )
        }
    }

    private func verifyPassword() {
        let pwd = password
        runAuth {
            try await tg.verifyPassword(pwd)
            password = ""
        }
    }

    private func linkSelected() {
        let picks: [(chat: TelegramLiveChat, mode: TelegramSyncMode)] = tg.dialogs.compactMap { d in
            guard selectedDialogIds.contains(d.id), d.importable else { return nil }
            return (chat: d, mode: modeByDialogId[d.id] ?? .scroll)
        }
        guard !picks.isEmpty else { return }
        busy = true
        Task {
            defer { busy = false }
            await tg.linkChats(picks, model: model)
            selectedDialogIds = []
            dismiss()
        }
    }
}

/// One chat in the picker: a toggle (or "Coming later" for chats that can't be linked yet) and,
/// once picked, how much history to bring in.
private struct TelegramDialogRow: View {
    let chat: TelegramLiveChat
    let isLinked: Bool
    @Binding var isSelected: Bool
    @Binding var mode: TelegramSyncMode

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 8) {
                if chat.importable {
                    // Already-linked chats show as on and can't be toggled.
                    Toggle(isOn: isLinked ? Binding.constant(true) : $isSelected) {
                        titleAndPreview(showsLinked: isLinked)
                    }
                    .disabled(isLinked)
                } else {
                    titleAndPreview(showsLinked: false)
                    Spacer()
                    Text("Coming later")
                        .font(.caption2)
                        .foregroundStyle(Theme.muted)
                        .padding(.horizontal, 8)
                        .padding(.vertical, 3)
                        .background(Capsule().fill(Theme.sunken))
                }
            }
            if isSelected && !isLinked {
                Picker("History", selection: $mode) {
                    ForEach(TelegramSyncMode.allCases, id: \.self) { option in
                        Text(option.label).tag(option)
                    }
                }
                .pickerStyle(.segmented)
                .segmentedAccentTint()
                .controlSize(.small)
            }
        }
    }

    private func titleAndPreview(showsLinked: Bool) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            HStack(spacing: 6) {
                Text(chat.name).fontWeight(.medium)
                if showsLinked {
                    Text("Linked").font(.caption2).foregroundStyle(Theme.accent)
                }
            }
            if !chat.preview.isEmpty {
                Text(chat.preview).font(.caption).foregroundStyle(Theme.muted).lineLimit(1)
            }
        }
    }
}
