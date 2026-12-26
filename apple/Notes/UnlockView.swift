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

    private var lockDisplayName: String {
        vault.resolveLockedDisplay(locked: true).name
    }

    /// Disguised and hidden spaces stay quiet (no padlock or "is locked" banner) to match Web's `LockedVault`.
    private var isDiscreet: Bool {
        vault.usesDiscreetUnlockScreen
    }

    private var promptSubtitle: String {
        switch step {
        case .pin:
            return vault.isEncrypted
                ? "Enter your PIN to decrypt and open this space."
                : "Enter your PIN to open this space."
        case .key:
            return "Enter your recovery key to reset the PIN."
        case .newPin:
            return isMember
                ? "Choose a new PIN to ask this space’s owner for access again."
                : "Choose a new PIN for this space."
        }
    }

    private var submitTitle: String {
        switch step {
        case .pin: "Unlock"
        case .key: "Next"
        case .newPin: isMember ? "Set PIN and ask" : "Unlock and set PIN"
        }
    }

    var body: some View {
        Group {
            if isDiscreet {
                discreetBody
            } else {
                standardBody
            }
        }
        .background(Theme.bg.ignoresSafeArea())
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

    /// Quiet blank stream + composer-like PIN dock for disguised or hidden spaces so the cover identity stays intact.
    private var discreetBody: some View {
        VStack(spacing: 0) {
            ScrollView {
                if !said.isEmpty || weakWarning != nil {
                    VStack(alignment: .leading, spacing: 8) {
                        ForEach(said) { item in
                            bubble(item.text, alert: item.alert)
                        }
                        if let weak = weakWarning {
                            bubble("Anyone with a copy of the server’s data could find a PIN like this in \(weak), by trying them all. A longer one, or a few words, keeps the space safe for years.")
                        }
                    }
                    .frame(maxWidth: 720, alignment: .leading)
                    .frame(maxWidth: .infinity)
                    .padding(.horizontal, 16)
                    .padding(.vertical, 16)
                }
            }
            .scrollDismissesKeyboard(.interactively)
            .frame(maxWidth: .infinity, maxHeight: .infinity)

            discreetDock
        }
    }

    private var discreetDock: some View {
        HStack(alignment: .center, spacing: 6) {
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
                        .font(.body.weight(.medium))
                        .foregroundStyle(Theme.muted)
                        .frame(width: 32, height: 32)
                        .contentShape(Rectangle())
                }
                .menuStyle(.button)
                .buttonStyle(.plain)
                .menuIndicator(.hidden)
                .fixedSize()
                .accessibilityLabel("More options")
            } else {
                Button {
                    focused = true
                } label: {
                    Image(systemName: "plus")
                        .font(.body.weight(.medium))
                        .foregroundStyle(Theme.muted)
                        .frame(width: 32, height: 32)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Focus")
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
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.vertical, 4)
            } else {
                PinField(step == .pin ? "PIN" : "New PIN", text: $value, onSubmit: submit)
                    .textFieldStyle(.plain)
                    .focused($focused)
                    .id(step)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.vertical, 4)
            }

            if !value.isEmpty {
                Button(action: submit) {
                    Group {
                        if working {
                            ProgressView().controlSize(.small)
                        } else {
                            Image(systemName: "arrow.up")
                                .font(.body.weight(.semibold))
                        }
                    }
                    .frame(width: 32, height: 32)
                    .background(Circle().fill(Theme.accent))
                    .foregroundStyle(Theme.onAccent)
                }
                .buttonStyle(.plain)
                .disabled(working || (step == .key ? value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty : value.isEmpty))
                .accessibilityLabel(submitTitle)
            }
        }
        .frame(maxWidth: .infinity)
        .padding(.horizontal, 6)
        .padding(.vertical, 4)
        .background(RoundedRectangle(cornerRadius: 22).fill(Theme.surface))
        .overlay(RoundedRectangle(cornerRadius: 22).stroke(focused ? Theme.accent : Theme.line))
        .padding(.horizontal, 16)
        .padding(.vertical, 8)
        .frame(maxWidth: 720)
        .frame(maxWidth: .infinity)
        .background(Theme.bg)
    }

    private var standardBody: some View {
        ScrollView {
            VStack(spacing: 18) {
                Spacer(minLength: 48)

                ZStack {
                    Circle()
                        .fill(Theme.accentSoft)
                        .frame(width: 60, height: 60)
                    Image(systemName: step == .key ? "key.fill" : (vault.isEncrypted ? "lock.shield.fill" : "lock.fill"))
                        .font(.system(size: 26, weight: .semibold))
                        .foregroundStyle(Theme.accent)
                }
                .accessibilityHidden(true)

                VStack(spacing: 6) {
                    Text("\(lockDisplayName) is locked")
                        .font(.title3.weight(.semibold))
                        .foregroundStyle(Theme.text)
                        .multilineTextAlignment(.center)
                    Text(promptSubtitle)
                        .font(.subheadline)
                        .foregroundStyle(Theme.muted)
                        .multilineTextAlignment(.center)
                }

                VStack(spacing: 12) {
                    HStack(spacing: 10) {
                        Image(systemName: step == .key ? "key" : "lock")
                            .font(.system(size: 15, weight: .medium))
                            .foregroundStyle(Theme.muted)
                            .frame(width: 20)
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
                    }
                    .padding(.horizontal, 14)
                    .padding(.vertical, 11)
                    .background(RoundedRectangle(cornerRadius: 12, style: .continuous).fill(Theme.surface))
                    .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).stroke(Theme.line))

                    Button(action: submit) {
                        HStack(spacing: 8) {
                            if working { ProgressView().controlSize(.small) }
                            Text(submitTitle)
                        }
                        .frame(maxWidth: .infinity)
                    }
                    .prominentOnAccent()
                    .controlSize(.large)
                    .disabled(working || value.isEmpty)
                    .accessibilityLabel(submitTitle)
                }

                if hasMenuOptions {
                    HStack(spacing: 16) {
                        if step == .pin {
                            if deviceOn {
                                Button {
                                    useDevice()
                                } label: {
                                    Label("Use \(DeviceUnlock.name)", systemImage: DeviceUnlock.name == "Face ID" ? "faceid" : "touchid")
                                }
                                .buttonStyle(.bordered)
                                .controlSize(.small)
                            }
                            if vault.isEncrypted {
                                Button("Forgot PIN?") { startForgot() }
                                    .buttonStyle(.borderless)
                                    .font(.subheadline)
                                    .foregroundStyle(Theme.accent)
                            }
                        } else {
                            Button("Use my PIN") {
                                recoveryKey = ""
                                ask(.pin, "Type its PIN above to open it.")
                            }
                            .buttonStyle(.borderless)
                            .font(.subheadline)
                            .foregroundStyle(Theme.accent)
                        }
                    }
                    .padding(.top, 2)
                }

                if !said.isEmpty || weakWarning != nil {
                    VStack(alignment: .leading, spacing: 8) {
                        ForEach(said) { item in
                            bubble(item.text, alert: item.alert)
                        }
                        if let weak = weakWarning {
                            bubble("Anyone with a copy of the server’s data could find a PIN like this in \(weak), by trying them all. A longer one, or a few words, keeps the space safe for years.")
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.top, 4)
                }

                Spacer(minLength: 40)
            }
            .padding(.horizontal, 24)
            .frame(maxWidth: 380)
            .frame(maxWidth: .infinity)
            .containerRelativeFrame(.vertical, alignment: .center)
        }
        .scrollDismissesKeyboard(.interactively)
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
        let dir = isDiscreet ? "below" : "above"
        if isMember {
            ask(
                .newPin,
                "Your PIN held your copy of its key. With a new one, you ask its owner again, and see nothing in it until they let you in once more.",
                "Type a new PIN \(dir)."
            )
        } else {
            ask(.key, "Type your recovery key \(dir): the one shown when this space was encrypted.")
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
        let dir = isDiscreet ? "below" : "above"
        if step == .key {
            recoveryKey = typed
            ask(.newPin, "Now type a new PIN for it \(dir).")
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
                        ask(.key, "That recovery key isn't right. Type it again \(dir).", alert: true)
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
