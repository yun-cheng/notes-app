import CryptoKit
import Foundation
import LocalAuthentication
import NotesKit
import Security

/// Opening a private vault with Face ID or Touch ID, as the web app's "Unlock with fingerprint". A Keychain item that
/// only the device's biometrics open holds the vault's key (an encrypted vault) or a mark (one locked by a PIN alone),
/// for one account's vault on this device. Adding a face or finger to the device turns it off, as the system does.
/// On a Mac, a Keychain item locked to Touch ID needs the app signed with a provisioning profile, which builds made
/// here aren't, so there it's kept in the ordinary Keychain and Touch ID is asked before it's read, as on the web.
enum DeviceUnlock {
    private static let service = AppBuild.kept(AppBuild.id + ".vault")
    private static let mark = Data("open".utf8)

    private static func query(_ userId: String, _ vaultId: String) -> [String: Any] {
        var q: [String: Any] = [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service, kSecAttrAccount as String: "\(userId):\(vaultId)"]
        #if os(iOS)
        q[kSecUseDataProtectionKeychain as String] = true
        #endif
        return q
    }

    /// Whether this device can check a face or finger at all.
    static var available: Bool { LAContext().canEvaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, error: nil) }

    /// "Face ID", "Touch ID" or "Optic ID", for the switch and the button.
    static var name: String {
        let context = LAContext()
        _ = context.canEvaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, error: nil)
        switch context.biometryType {
        case .faceID: return "Face ID"
        case .opticID: return "Optic ID"
        default: return "Touch ID"
        }
    }

    /// Whether it's on for this vault, without asking for a face or finger.
    static func isOn(_ userId: String, _ vaultId: String) -> Bool {
        var q = query(userId, vaultId)
        q[kSecReturnAttributes as String] = true
        let context = LAContext()
        context.interactionNotAllowed = true
        q[kSecUseAuthenticationContext as String] = context
        let status = SecItemCopyMatching(q as CFDictionary, nil)
        return status == errSecSuccess || status == errSecInteractionNotAllowed
    }

    enum Problem: LocalizedError {
        case cancelled, failed, needsPin
        var errorDescription: String? {
            switch self {
            case .cancelled: nil
            case .failed: "\(DeviceUnlock.name) couldn't be set up on this device."
            case .needsPin: "Open the space first."
            }
        }
    }

    /// Turns it on: checks the face or finger once, then keeps the open vault's key (or the mark) behind it.
    static func turnOn(_ vault: Vault, userId: String, keyring: Keyring) async throws {
        var secret = mark
        if vault.isEncrypted {
            guard let key = keyring.key(vault.id) else { throw Problem.needsPin }
            secret = key.withUnsafeBytes { Data($0) }
        }
        do {
            _ = try await VaultResignGuard.suppressing {
                try await LAContext().evaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, localizedReason: "Open \(vault.name) with \(name) on this device")
            }
        } catch let error as LAError where [.userCancel, .appCancel, .systemCancel].contains(error.code) {
            throw Problem.cancelled
        } catch {
            throw Problem.failed
        }
        SecItemDelete(query(userId, vault.id) as CFDictionary)
        var q = query(userId, vault.id)
        q[kSecValueData as String] = secret
        #if os(iOS)
        guard let access = SecAccessControlCreateWithFlags(nil, kSecAttrAccessibleWhenPasscodeSetThisDeviceOnly, .biometryCurrentSet, nil) else { throw Problem.failed }
        q[kSecAttrAccessControl as String] = access
        #else
        q[kSecAttrAccessible as String] = kSecAttrAccessibleWhenUnlockedThisDeviceOnly
        #endif
        guard SecItemAdd(q as CFDictionary, nil) == errSecSuccess else { throw Problem.failed }
    }

    static func turnOff(_ userId: String, _ vaultId: String) {
        SecItemDelete(query(userId, vaultId) as CFDictionary)
    }

    /// Removes saved biometric vault-unlock items for a single signed-out account without affecting other signed-in accounts.
    static func clearAccount(_ userId: String) {
        var q: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecReturnAttributes as String: true,
            kSecMatchLimit as String: kSecMatchLimitAll,
        ]
        #if os(iOS)
        q[kSecUseDataProtectionKeychain as String] = true
        #endif
        var result: CFTypeRef?
        guard SecItemCopyMatching(q as CFDictionary, &result) == errSecSuccess,
              let items = result as? [[String: Any]] else { return }
        let prefix = "\(userId):"
        for item in items {
            guard let account = item[kSecAttrAccount as String] as? String, account.hasPrefix(prefix) else { continue }
            var del: [String: Any] = [
                kSecClass as String: kSecClassGenericPassword,
                kSecAttrService as String: service,
                kSecAttrAccount as String: account,
            ]
            #if os(iOS)
            del[kSecUseDataProtectionKeychain as String] = true
            #endif
            SecItemDelete(del as CFDictionary)
        }
    }

    enum ReadResult {
        case secret(Data)
        case cancelled
        case failed
    }

    /// Asks for the face or finger, and gives what's kept: the vault's key, or the mark.
    static func readDetailed(_ vault: Vault, userId: String) async -> ReadResult {
        var q = query(userId, vault.id)
        q[kSecReturnData as String] = true
        q[kSecMatchLimit as String] = kSecMatchLimitOne
        let context = LAContext()
        let label = vault.hidden ? "this space" : vault.resolveLockedDisplay(locked: true).name
        do {
            let ok = try await VaultResignGuard.suppressing {
                try await context.evaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, localizedReason: "Open \(label)")
            }
            guard ok else { return .failed }
        } catch let error as LAError where [.userCancel, .appCancel, .systemCancel].contains(error.code) {
            return .cancelled
        } catch {
            return .failed
        }
        q[kSecUseAuthenticationContext as String] = context
        let found = q
        let data: Data? = await Task.detached {
            var item: CFTypeRef?
            guard SecItemCopyMatching(found as CFDictionary, &item) == errSecSuccess else { return nil }
            return item as? Data
        }.value
        return data.map(ReadResult.secret) ?? .failed
    }

    static func read(_ vault: Vault, userId: String) async -> Data? {
        if case .secret(let d) = await readDetailed(vault, userId: userId) { return d }
        return nil
    }
}

enum DeviceUnlockOutcome { case opened, cancelled, failed }

extension AppModel {
    /// Opens a private vault with Face ID or Touch ID. An encrypted one gets its key back from the Keychain.
    func unlockWithDeviceDetailed(_ vault: Vault) async -> DeviceUnlockOutcome {
        guard let userId = account?.id else { return .failed }
        let epoch = lockEpoch
        let repoRef = repo
        switch await DeviceUnlock.readDetailed(vault, userId: userId) {
        case .cancelled:
            return .cancelled
        case .failed:
            return .failed
        case .secret(let secret):
            guard lockEpoch == epoch, repo === repoRef else { return .cancelled }
            if vault.isEncrypted {
                // A mark kept before the vault was encrypted holds no key: the PIN has to open it now.
                guard secret.count == 32 else {
                    DeviceUnlock.turnOff(userId, vault.id)
                    return .failed
                }
                repoRef.keyring.set(vault.id, key: SymmetricKey(data: secret))
            }
            pinFailures = 0
            await open(vault.id)
            if vault.isEncrypted { Task { _ = await VaultEncryption(model: self).finishEncrypting(vault.id) } }
            return .opened
        }
    }

    func unlockWithDevice(_ vault: Vault) async -> Bool {
        await unlockWithDeviceDetailed(vault) == .opened
    }
}
