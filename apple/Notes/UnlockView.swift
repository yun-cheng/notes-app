import CryptoKit
import NotesKit
import SwiftUI

/// A vault locked by a PIN, shown as a quiet journal stream + writing box matching the web's `LockedVault`:
/// starts empty so it looks like an ordinary blank space; the PIN goes in the usual composer dock as dots,
/// whose `+` opens subtle options (Face ID/Touch ID, Forgot PIN?, or Use my PIN while recovering) with no mic.
struct UnlockView: View {
    @Environment(AppModel.self) private var model
    let vault: Vault

    private enum Step { case pin, key, newPin }
    private struct Said: Identifiable {
        let id = UUID()
        let text: String
        var alert: Bool = false
    }

    @State private var step: Step = .pin
    @State private var value = ""
    @State private var recoveryKey = ""
    @State private var working = false
    @State private var said: [Said] = []
    @State private var deviceOn = false
    @FocusState private var focused: Bool

    /// A member's copy of an encrypted vault's key has no recovery key: they ask its owner for it again.
    private var isMember: Bool { vault.isEncrypted && vault.isMemberCopy }

    private var hasMenuOptions: Bool {
        step != .pin || deviceOn || vault.isEncrypted
    }

    private var weakWarning: String? {
        guard step == .newPin && !isMember else { return nil }
        return VaultPin.foundWithin(value)
    }

    var body: some View {
        VStack(spacing: 0) {
            ScrollViewReader { proxy in
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 8) {
                        ForEach(said) { item in
                            bubble(item.text, alert: item.alert)
                                .id(item.id)
                        }
                        if let weak = weakWarning {
                            bubble("Anyone with a copy of the server’s data could find a PIN like this in \(weak), by trying them all. A longer one, or a few words, keeps the space safe for years.")
                                .id("weak-warning")
                        }
                    }
                    .padding(.horizontal, 16)
                    .padding(.vertical, 16)
                    .frame(maxWidth: 740, alignment: .leading)
                    .frame(maxWidth: .infinity)
                }
                .onChange(of: said.count) { _, _ in
                    if let last = said.last { withAnimation { proxy.scrollTo(last.id, anchor: .bottom) } }
                }
                .onChange(of: weakWarning) { _, w in
                    if w != nil { withAnimation { proxy.scrollTo("weak-warning", anchor: .bottom) } }
                }
            }

            Divider().overlay(Theme.line)

            // Composer dock (lock menu on left, PIN/key input in middle, send button on right, no mic)
            HStack(spacing: 8) {
                if hasMenuOptions {
                    Menu {
                        if step == .pin {
                            if deviceOn {
                                Button {
                                    useDevice()
                                } label: {
                                    Label("Use \(DeviceUnlock.name)", systemImage: DeviceUnlock.name == "Face ID" ? "faceid" : "touchid")
                                }
                            }
                            if vault.isEncrypted {
                                Button {
                                    startForgot()
                                } label: {
                                    Label("Forgot PIN?", systemImage: "arrow.uturn.backward")
                                }
                            }
                        } else {
                            Button {
                                recoveryKey = ""
                                ask(.pin, "Type its PIN below to open it.")
                            } label: {
                                Label("Use my PIN", systemImage: "lock")
                            }
                        }
                    } label: {
                        Image(systemName: "plus")
                            .font(.system(size: 16, weight: .medium))
                            .foregroundStyle(Theme.muted)
                            .frame(width: 32, height: 32)
                            .contentShape(Rectangle())
                    }
                    .menuStyle(.borderlessButton)
                    .menuIndicator(.hidden)
                    .fixedSize()
                    .accessibilityLabel("More options")
                } else {
                    Button { focused = true } label: {
                        Image(systemName: "plus")
                            .font(.system(size: 16, weight: .medium))
                            .foregroundStyle(Theme.muted)
                            .frame(width: 32, height: 32)
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("More options")
                }

                if step == .key {
                    TextField("Recovery key", text: $value)
                        .textFieldStyle(.plain)
                        .autocorrectionDisabled()
                        #if os(iOS)
                        .textInputAutocapitalization(.characters)
                        .submitLabel(.next)
                        #endif
                        .focused($focused)
                        .onSubmit(submit)
                } else {
                    PinField(step == .pin ? "PIN" : "New PIN", text: $value, onSubmit: submit)
                        .textFieldStyle(.plain)
                        .focused($focused)
                        .id(step)
                }

                if !value.isEmpty || working {
                    Button(action: submit) {
                        if working {
                            ProgressView().controlSize(.small).frame(width: 30, height: 30)
                        } else {
                            Image(systemName: "arrow.up.circle.fill")
                                .font(.system(size: 26))
                                .foregroundStyle(Theme.accent)
                        }
                    }
                    .buttonStyle(.plain)
                    .disabled(working || value.isEmpty)
                    .accessibilityLabel(step == .key ? "Next" : step == .pin ? "Unlock" : isMember ? "Set PIN and ask" : "Unlock and set PIN")
                }
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 6)
            .background(RoundedRectangle(cornerRadius: 22).fill(Theme.surface))
            .overlay(RoundedRectangle(cornerRadius: 22).stroke(Theme.line))
            .padding(.horizontal, 12)
            .padding(.vertical, 10)
            .frame(maxWidth: 740)
            .frame(maxWidth: .infinity)
            .background(Theme.bg)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .task(id: vault.id) {
            step = .pin
            value = ""
            recoveryKey = ""
            said = []
            deviceOn = model.account.map { DeviceUnlock.isOn($0.id, vault.id) } ?? false
            if deviceOn {
                useDevice()
            } else {
                focused = true
            }
        }
    }

    private func bubble(_ text: String, alert: Bool = false) -> some View {
        Text(text)
            .font(.body)
            .foregroundStyle(alert ? Theme.alert : Theme.text)
            .padding(.horizontal, 14)
            .padding(.vertical, 10)
            .background(RoundedRectangle(cornerRadius: 14).fill(Theme.surface))
            .overlay(RoundedRectangle(cornerRadius: 14).stroke(Theme.line))
    }

    private func append(_ texts: String..., alert: Bool = false) {
        for t in texts { said.append(Said(text: t, alert: alert)) }
    }

    private func ask(_ next: Step, _ texts: String..., alert: Bool = false) {
        step = next
        value = ""
        for t in texts { said.append(Said(text: t, alert: alert)) }
        focused = true
    }

    private func startForgot() {
        recoveryKey = ""
        if isMember {
            ask(
                .newPin,
                "Your PIN held your copy of its key. With a new one, you ask its owner again, and see nothing in it until they let you in once more.",
                "Type a new PIN below."
            )
        } else {
            ask(.key, "Type your recovery key below: the one shown when this space was encrypted.")
        }
    }

    private func useDevice() {
        guard !working else { return }
        working = true
        Task {
            let outcome = await model.unlockWithDeviceDetailed(vault)
            working = false
            switch outcome {
            case .opened:
                break
            case .cancelled:
                focused = true
            case .failed:
                deviceOn = model.account.map { DeviceUnlock.isOn($0.id, vault.id) } ?? false
                append("\(DeviceUnlock.name) didn't work. Use your PIN.", alert: true)
                focused = true
            }
        }
    }

    private func submit() {
        let typed = step == .key ? value.trimmingCharacters(in: .whitespacesAndNewlines) : value
        guard !typed.isEmpty, !working else { return }
        if step == .key {
            recoveryKey = typed
            ask(.newPin, "Now type a new PIN for it below.")
            return
        }
        if step == .newPin && typed.count < VaultPin.minLength {
            ask(.newPin, "Use at least \(VaultPin.minLength) characters for the new PIN.", alert: true)
            return
        }
        working = true
        let currentStep = step
        let keySnapshot = recoveryKey
        let memberSnapshot = isMember
        Task {
            defer {
                working = false
                focused = true
            }
            do {
                if currentStep == .pin {
                    let result = await model.unlock(vault, pin: typed)
                    value = ""
                    if let msg = result.problem { append(msg, alert: true) }
                } else if memberSnapshot {
                    try await VaultEncryption(model: model).askForKey(vault, pin: typed)
                    value = ""
                } else {
                    let ok = try await VaultEncryption(model: model).recover(vault, recoveryKey: keySnapshot, newPin: typed)
                    if !ok {
                        ask(.key, "That recovery key isn't right. Type it again below.", alert: true)
                    }
                }
            } catch {
                ask(currentStep, "Couldn't set a new PIN. Try again.", alert: true)
            }
        }
    }
}

extension AppModel {
    /// Opens a private vault. An encrypted one gets its key, so its cards can be read and written.
    func unlock(_ vault: Vault, pin: String, recoveryKey: Bool) async -> Bool {
        let encryption = vault.encryption
        let stored = vault.pin
        let repoRef = repo
        let vaultId = vault.id
        let epoch = lockEpoch
        // Argon2id takes a moment, so it runs off the main thread.
        enum UnlockOutcome: Sendable {
            case failed
            case verified
            case decrypted(SymmetricKey)
        }
        let outcome: UnlockOutcome = await Task.detached {
            if let encryption, !encryption.isNull {
                let key = recoveryKey ? VaultCrypto.unlock(encryption: encryption, recoveryKey: pin) : VaultPin.unlock(encryption: encryption, pin: pin, vaultId: vaultId)
                guard let key else { return .failed }
                return .decrypted(key)
            }
            return (stored.map { VaultPin.verify(pin, against: $0) } ?? false) ? .verified : .failed
        }.value
        guard lockEpoch == epoch, repo === repoRef else { return false }
        switch outcome {
        case .failed:
            return false
        case .verified:
            pinFailures = 0
            await open(vault.id)
            return true
        case .decrypted(let key):
            repoRef.keyring.set(vaultId, key: key)
            pinFailures = 0
            await open(vault.id)
            return true
        }
    }
}
