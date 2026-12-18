#if os(macOS)
import CryptoKit
import Darwin
import Synchronization
#endif
import Foundation
import Security

/// Per-account device secrets (Notes session tokens and Telegram MTProto auth keys).
///
/// Uses the OS Keychain on iOS and Team-signed macOS builds. On ad-hoc signed macOS builds (`CODE_SIGN_IDENTITY=-`),
/// `login.keychain-db` binds item ACLs to each release binary's CDHash, which breaks saved credentials (especially
/// background Telegram reconnects) after every Sparkle update. For ad-hoc macOS builds, secrets are stored inside the
/// App Sandbox container (`0600`, excluded from backups), migrating any existing Keychain item once automatically.
enum Keychain {
    // Named after the app, so a dev build beside the released one keeps its own (dev.notesapp.notes.session for the release).
    private static let service = AppBuild.kept(AppBuild.id + ".session")

    #if os(macOS)
    /// Per-(service, account) write/clear generation counter so background read migrations never overwrite a newer write or clear.
    private static let generations = Mutex<[String: UInt64]>([:])

    private static func genKey(service: String, account: String) -> String {
        "\(service)\0\(account)"
    }

    private static func currentGeneration(service: String, account: String) -> UInt64 {
        let key = genKey(service: service, account: account)
        return generations.withLock { $0[key, default: 0] }
    }

    /// True when this macOS binary has no Apple Developer Team ID (ad-hoc signed, e.g. GitHub Actions Mac releases).
    static let isAdHocMacBuild: Bool = {
        var code: SecCode?
        guard SecCodeCopySelf(SecCSFlags(), &code) == errSecSuccess, let code else { return false }
        var staticCode: SecStaticCode?
        guard SecCodeCopyStaticCode(code, SecCSFlags(), &staticCode) == errSecSuccess, let staticCode else { return false }
        var info: CFDictionary?
        guard SecCodeCopySigningInformation(staticCode, SecCSFlags(rawValue: kSecCSSigningInformation), &info) == errSecSuccess,
              let dict = info as? [String: Any] else { return false }
        let team = dict[kSecCodeInfoTeamIdentifier as String] as? String
        return team?.isEmpty ?? true
    }()

    private static func sandboxSecretsFolder(create: Bool) -> URL {
        let dir = AppBuild.folder.appending(path: "secrets", directoryHint: .isDirectory)
        let path = dir.path(percentEncoded: false)
        if create {
            if !FileManager.default.fileExists(atPath: path) {
                try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
            } else {
                try? FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: path)
            }
            var target = dir
            var vals = URLResourceValues()
            vals.isExcludedFromBackup = true
            try? target.setResourceValues(vals)
        }
        return dir
    }

    private static func sandboxFileURL(service: String, account: String, createDir: Bool = false) -> URL {
        let digest = SHA256.hash(data: Data("\(service)\0\(account)".utf8))
        let hex = digest.map { String(format: "%02x", $0) }.joined()
        return sandboxSecretsFolder(create: createDir).appending(path: "\(hex).key")
    }

    private static func readSandboxFile(service: String, account: String) -> String? {
        let url = sandboxFileURL(service: service, account: account)
        guard let data = try? Data(contentsOf: url),
              let value = String(data: data, encoding: .utf8),
              !value.isEmpty else { return nil }
        return value
    }

    @discardableResult
    private static func writeSandboxFile(_ value: String, service: String, account: String) -> Bool {
        let destURL = sandboxFileURL(service: service, account: account, createDir: true)
        let tmpURL = destURL.deletingLastPathComponent().appending(path: ".\(UUID().uuidString).tmp")
        let tmpPath = tmpURL.path(percentEncoded: false)
        let destPath = destURL.path(percentEncoded: false)

        // Create temp file directly with 0600 permissions (never briefly world-readable under default umask).
        let fd = Darwin.open(tmpPath, O_WRONLY | O_CREAT | O_EXCL, S_IRUSR | S_IWUSR)
        guard fd >= 0 else { return false }
        let bytes = Array(value.utf8)
        var written = 0
        var writeFailed = false
        while written < bytes.count {
            let n = bytes.withUnsafeBytes { ptr in
                Darwin.write(fd, ptr.baseAddress!.advanced(by: written), bytes.count - written)
            }
            if n <= 0 {
                if n < 0 && errno == EINTR { continue }
                writeFailed = true
                break
            }
            written += n
        }
        let closeResult = Darwin.close(fd)
        guard !writeFailed, closeResult == 0 else {
            Darwin.unlink(tmpPath)
            return false
        }
        var target = tmpURL
        var vals = URLResourceValues()
        vals.isExcludedFromBackup = true
        try? target.setResourceValues(vals)
        if Darwin.rename(tmpPath, destPath) != 0 {
            Darwin.unlink(tmpPath)
            return false
        }
        return true
    }

    private static func deleteSandboxFile(service: String, account: String) {
        let url = sandboxFileURL(service: service, account: account)
        try? FileManager.default.removeItem(at: url)
    }
    #endif

    private static func query(service: String, account: String) -> [String: Any] {
        [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service, kSecAttrAccount as String: account]
    }

    private static func readOSKeychain(service: String, account: String) -> String? {
        var q = query(service: service, account: account)
        q[kSecReturnData as String] = true
        q[kSecMatchLimit as String] = kSecMatchLimitOne
        var item: CFTypeRef?
        guard SecItemCopyMatching(q as CFDictionary, &item) == errSecSuccess, let data = item as? Data else { return nil }
        return String(data: data, encoding: .utf8)
    }

    @discardableResult
    private static func saveOSKeychain(_ value: String, service: String, account: String) -> Bool {
        SecItemDelete(query(service: service, account: account) as CFDictionary)
        var q = query(service: service, account: account)
        q[kSecValueData as String] = Data(value.utf8)
        q[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        return SecItemAdd(q as CFDictionary, nil) == errSecSuccess
    }

    static func secret(service: String, account: String) -> String? {
        #if os(macOS)
        let gen = currentGeneration(service: service, account: account)
        if isAdHocMacBuild {
            if let kept = readSandboxFile(service: service, account: account) { return kept }
            // One-time migration from legacy CDHash-locked login Keychain item so future Sparkle updates don't prompt/drop.
            if let legacy = readOSKeychain(service: service, account: account), !legacy.isEmpty {
                let key = genKey(service: service, account: account)
                generations.withLock { map in
                    guard map[key, default: 0] == gen else { return }
                    if writeSandboxFile(legacy, service: service, account: account) {
                        SecItemDelete(query(service: service, account: account) as CFDictionary)
                    }
                }
                return legacy
            }
            return nil
        }
        if let kept = readOSKeychain(service: service, account: account), !kept.isEmpty { return kept }
        // Migrate back into OS Keychain if an ad-hoc Mac install later upgrades to a Developer ID Team-signed build.
        if let sandboxed = readSandboxFile(service: service, account: account) {
            let key = genKey(service: service, account: account)
            generations.withLock { map in
                guard map[key, default: 0] == gen else { return }
                if saveOSKeychain(sandboxed, service: service, account: account) {
                    deleteSandboxFile(service: service, account: account)
                }
            }
            return sandboxed
        }
        return nil
        #else
        return readOSKeychain(service: service, account: account)
        #endif
    }

    @discardableResult
    static func saveSecret(_ value: String, service: String, account: String) -> Bool {
        #if os(macOS)
        let key = genKey(service: service, account: account)
        return generations.withLock { map in
            map[key, default: 0] &+= 1
            if isAdHocMacBuild {
                let ok = writeSandboxFile(value, service: service, account: account)
                if ok { SecItemDelete(query(service: service, account: account) as CFDictionary) }
                return ok
            }
            let ok = saveOSKeychain(value, service: service, account: account)
            if ok { deleteSandboxFile(service: service, account: account) }
            return ok
        }
        #else
        return saveOSKeychain(value, service: service, account: account)
        #endif
    }

    static func clearSecret(service: String, account: String) {
        #if os(macOS)
        let key = genKey(service: service, account: account)
        generations.withLock { map in
            map[key, default: 0] &+= 1
            deleteSandboxFile(service: service, account: account)
            SecItemDelete(query(service: service, account: account) as CFDictionary)
        }
        #else
        SecItemDelete(query(service: service, account: account) as CFDictionary)
        #endif
    }

    /// The token for an account; `session` is where the one account signed in before several could be was kept.
    static func token(for account: String = "session") -> String? {
        secret(service: service, account: account)
    }

    static func save(_ token: String, for account: String) {
        saveSecret(token, service: service, account: account)
    }

    static func clear(for account: String) {
        clearSecret(service: service, account: account)
    }
}
