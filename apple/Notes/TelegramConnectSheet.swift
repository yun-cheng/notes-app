import NotesKit
import SwiftUI

/// Live Telegram connection & chat linker sheet (QR code + phone/code/2FA sign-in + tabbed chat picker).
struct TelegramConnectSheet: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss

    private enum AuthTab: String, CaseIterable { case qr = "QR code", phone = "Phone number" }
    private enum PhoneStep { case phone, code, password }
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
    @State private var selectedChatIds: Set<String> = []
    @State private var modeByChat: [String: String] = [:]
    @State private var confirmSignOut = false

    private var tg: TelegramLiveService { model.telegram }

    var body: some View {
        NavigationStack {
            Group {
                if !tg.isConfigured {
                    unconfiguredView
                } else if tg.isConnected {
                    connectedView
                } else if tg.state == .needs2FA || phoneStep == .password {
                    passwordView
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
        .onDisappear { tg.stopQRLogin() }
        .confirmationDialog("Sign out of Telegram?", isPresented: $confirmSignOut) {
            Button("Sign out of Telegram", role: .destructive) {
                phoneStep = .phone
                code = ""
                password = ""
                authError = nil
                selectedChatIds = []
                modeByChat = [:]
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

    // MARK: - Sign In (QR / Phone)

    private var signInView: some View {
        Form {
            Section {
                Picker("Sign in with", selection: $authTab) {
                    ForEach(AuthTab.allCases, id: \.self) { Text($0.rawValue).tag($0) }
                }
                .pickerStyle(.segmented)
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
                            .buttonStyle(.borderedProminent)
                            .disabled(phone.trimmingCharacters(in: .whitespaces).isEmpty || busy)
                    } else {
                        LabeledContent("Phone", value: phone)
                        TextField("Verification code", text: $code)
                            #if os(iOS)
                            .keyboardType(.numberPad)
                            #endif
                        HStack {
                            Button("Verify") { verifyCode() }
                                .buttonStyle(.borderedProminent)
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
                        .buttonStyle(.borderedProminent)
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
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 6) {
                        ForEach(TelegramImport.ChatTab.allCases) { tab in
                            let count = tg.dialogs.filter { tab.matches(type: $0.type) }.count
                            if tab == .all || count > 0 {
                                Button { activeTab = tab } label: {
                                    Text("\(tab.rawValue) (\(count))")
                                        .font(.caption.weight(activeTab == tab ? .semibold : .regular))
                                        .padding(.horizontal, 10)
                                        .padding(.vertical, 5)
                                        .background(Capsule().fill(activeTab == tab ? Theme.accent.opacity(0.18) : Theme.sunken))
                                }
                                .buttonStyle(.plain)
                            }
                        }
                    }
                    .padding(.vertical, 2)
                }
                if tg.dialogs.count >= 6 {
                    TextField("Search chats…", text: $searchText)
                }
                Picker("Sort", selection: $sortBy) {
                    ForEach(SortBy.allCases, id: \.self) { Text($0.rawValue).tag($0) }
                }
                .pickerStyle(.segmented)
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
                        let existing = tg.linkedChat(forChatId: d.chatId)
                        let isAlreadyLinked = existing != nil && existing?.unlinked == false
                        VStack(alignment: .leading, spacing: 6) {
                            HStack(spacing: 8) {
                                if d.importable {
                                    Toggle(isOn: Binding(
                                        get: { selectedChatIds.contains(d.chatId) || isAlreadyLinked },
                                        set: { on in
                                            if on { selectedChatIds.insert(d.chatId) } else { selectedChatIds.remove(d.chatId) }
                                        }
                                    )) {
                                        VStack(alignment: .leading, spacing: 2) {
                                            HStack(spacing: 6) {
                                                Text(d.name).fontWeight(.medium)
                                                if isAlreadyLinked {
                                                    Text("Linked").font(.caption2).foregroundStyle(Theme.accent)
                                                }
                                            }
                                            if !d.preview.isEmpty {
                                                Text(d.preview).font(.caption).foregroundStyle(Theme.muted).lineLimit(1)
                                            }
                                        }
                                    }
                                    .disabled(isAlreadyLinked)
                                } else {
                                    VStack(alignment: .leading, spacing: 2) {
                                        Text(d.name).fontWeight(.medium)
                                        if !d.preview.isEmpty {
                                            Text(d.preview).font(.caption).foregroundStyle(Theme.muted).lineLimit(1)
                                        }
                                    }
                                    Spacer()
                                    Text("Coming later")
                                        .font(.caption2)
                                        .foregroundStyle(Theme.muted)
                                        .padding(.horizontal, 8)
                                        .padding(.vertical, 3)
                                        .background(Capsule().fill(Theme.sunken))
                                }
                            }
                            if selectedChatIds.contains(d.chatId) && !isAlreadyLinked {
                                Picker("History", selection: Binding(
                                    get: { modeByChat[d.chatId] ?? "scroll" },
                                    set: { modeByChat[d.chatId] = $0 }
                                )) {
                                    Text("As I scroll").tag("scroll")
                                    Text("Everything").tag("all")
                                }
                                .pickerStyle(.segmented)
                                .controlSize(.small)
                            }
                        }
                    }
                }
            } header: {
                HStack {
                    Text("Chats")
                    Spacer()
                    Button("Refresh") { Task { await tg.loadDialogs() } }.font(.caption)
                }
            }

            if !selectedChatIds.isEmpty {
                Section {
                    Button {
                        linkSelected()
                    } label: {
                        Text("Link \(selectedChatIds.count) \(selectedChatIds.count == 1 ? "chat" : "chats")")
                    }
                    .buttonStyle(.borderedProminent)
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

    private func sendCode() {
        busy = true
        authError = nil
        Task {
            defer { busy = false }
            do {
                phoneCodeHash = try await tg.sendPhoneCode(phone: phone.trimmingCharacters(in: .whitespaces))
                phoneStep = .code
            } catch {
                authError = error.localizedDescription
            }
        }
    }

    private func verifyCode() {
        busy = true
        authError = nil
        Task {
            defer { busy = false }
            do {
                try await tg.verifyPhoneCode(
                    phone: phone.trimmingCharacters(in: .whitespaces),
                    phoneCodeHash: phoneCodeHash,
                    code: code.trimmingCharacters(in: .whitespaces)
                )
            } catch let rpc as TelegramRpcError where rpc.rpcMessage == "SESSION_PASSWORD_NEEDED" {
                phoneStep = .password
            } catch {
                authError = error.localizedDescription
            }
        }
    }

    private func verifyPassword() {
        busy = true
        authError = nil
        Task {
            defer { busy = false }
            do {
                try await tg.verifyPassword(password)
                password = ""
            } catch {
                authError = error.localizedDescription
            }
        }
    }

    private func linkSelected() {
        let picks: [(TelegramLiveChat, String)] = tg.dialogs.compactMap { d in
            guard selectedChatIds.contains(d.chatId), d.importable else { return nil }
            return (d, modeByChat[d.chatId] ?? "scroll")
        }
        guard !picks.isEmpty else { return }
        busy = true
        Task {
            defer { busy = false }
            await tg.linkChats(picks, model: model)
            selectedChatIds = []
            dismiss()
        }
    }
}
