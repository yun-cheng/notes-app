import Foundation

/// A queued offline vault creation, vault update, or account default AI access change, flushed by `SyncEngine`
/// before cards are pushed so entries written into an offline-created vault sync cleanly.
public struct PendingVaultOp: Codable, Sendable, Equatable {
    public enum Kind: String, Codable, Sendable { case create, update, ai_default, folders }
    public var op: Kind
    public var id: String?
    public var changes: VaultChanges?
    public var ai_access: Vault.AIAccess?
    public var folders: [ChatFolder]?

    public init(op: Kind, id: String? = nil, changes: VaultChanges? = nil, ai_access: Vault.AIAccess? = nil, folders: [ChatFolder]? = nil) {
        self.op = op
        self.id = id
        self.changes = changes
        self.ai_access = ai_access
        self.folders = folders
    }
}

public enum VaultOps {
    public static let pendingKey = "pendingVaultOps"
    public static let defaultAiKey = "aiDefaultAccess"
    public static let chatFoldersKey = "chatFolders"

    /// Builds a local `Vault` for an offline creation, matching the server's defaults.
    /// A new vault's name as the server takes it: trimmed, never empty, and at most 80 UTF-16 units (as the server
    /// counts them), cut between whole characters, so a vault made here can always reach it.
    public static func spaceName(_ name: String?) -> String {
        let trimmed = (name ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        var out = ""
        for ch in trimmed.isEmpty ? "Untitled space" : trimmed {
            if out.utf16.count + String(ch).utf16.count > 80 { break }
            out.append(ch)
        }
        return out.trimmingCharacters(in: .whitespaces)
    }

    public static func newLocalVault(id: String, ownerId: String, changes: VaultChanges, now: Int64, defaultAi: Vault.AIAccess = .write) -> Vault {
        let rawPin: JSONValue? = changes.pin ?? nil
        let rawEnc: JSONValue? = changes.encryption ?? nil
        let isMemberEnc = rawEnc?.objectValue?.keys.contains("member") ?? false
        let encryption: JSONValue? = rawEnc != nil && rawEnc != .null && !isMemberEnc ? rawEnc : nil
        // Encrypted vaults authenticate solely via Argon2id wrapped key; never keep a weak PBKDF2 hash.
        let pin: JSONValue? = encryption != nil ? nil : (rawPin == .null ? nil : rawPin)
        let hasLock = pin != nil || encryption != nil
        let override: Vault.AIAccess? = if encryption != nil {
            nil
        } else if let req = changes.ai_access, req != .default {
            Vault.AIAccess(rawValue: req.rawValue)
        } else {
            nil
        }
        let aiAccess: Vault.AIAccess = encryption != nil ? .off : (override ?? (hasLock ? .off : defaultAi))
        let lockedDisplay = hasLock ? (changes.locked_display ?? nil)?.normalized : nil
        return Vault(
            id: id,
            name: spaceName(changes.name),
            owner_id: ownerId,
            lock: hasLock ? .pin : .none,
            ai_access: aiAccess,
            created_at: now,
            pin: pin,
            hidden: hasLock && (changes.hidden ?? false),
            role: .owner,
            members: 1,
            encryption: encryption,
            waiting: nil,
            members_need_pin: hasLock && encryption == nil && (changes.members_need_pin ?? false),
            withheld: nil,
            ai_access_override: override,
            chat: changes.chat ?? nil,
            pinned_at: changes.pinned_at ?? nil,
            archived_at: changes.archived_at ?? nil,
            locked_display: lockedDisplay,
            cloud_translate: encryption == nil && changes.cloud_translate != false,
            photo_ocr: encryption == nil && changes.photo_ocr != false
        )
    }

    /// Applies `changes` locally to an existing `Vault`.
    public static func apply(_ changes: VaultChanges, to vault: Vault, defaultAi: Vault.AIAccess = .write) -> Vault {
        var out = vault
        let isAdmin = !vault.isWithheld && vault.isAdmin
        let pinCleared: Bool = if let p = changes.pin { p == nil || p == .null } else { false }
        let rawPin: JSONValue? = if let p = changes.pin {
            (p == nil || p == .null) ? nil : p
        } else {
            vault.pin
        }
        var nextEnc: JSONValue? = if let enc = changes.encryption {
            (enc == nil || enc == .null) ? nil : enc
        } else {
            vault.encryption
        }
        if !vault.isOwner && pinCleared && changes.encryption == nil && vault.isMemberCopy {
            nextEnc = .object(["version": .int(1), "member": .null])
        }
        let isEmptyMemberEnc: Bool = if let obj = nextEnc?.objectValue, obj.keys.contains("member") {
            obj["member"] == nil || obj["member"] == .null
        } else {
            false
        }
        let hasActiveEnc = nextEnc != nil && nextEnc != .null && !isEmptyMemberEnc
        let nextPin: JSONValue? = hasActiveEnc ? nil : rawPin
        let hasLock = nextPin != nil || hasActiveEnc
        let hidden = hasLock && (changes.hidden ?? vault.hidden)
        out.lock = hasLock ? .pin : .none
        out.pin = nextPin
        out.hidden = hidden
        if !hasLock {
            out.locked_display = nil
        } else if let ld = changes.locked_display {
            out.locked_display = ld?.normalized
        }
        if let notify = changes.notify { out.notify = notify }
        if let pinned = changes.pinned_at { out.pinned_at = pinned }
        if let archived = changes.archived_at { out.archived_at = archived }
        if isAdmin {
            if let name = changes.name?.trimmingCharacters(in: .whitespacesAndNewlines), !name.isEmpty { out.name = name }
            if let chat = changes.chat { out.chat = chat }
        }
        out.encryption = nextEnc
        if !vault.isOwner {
            if isEmptyMemberEnc { out.withheld = true }
            let memberGrant = nextEnc?["member"]?["grant"]
            let memberHasGrant = memberGrant != nil && memberGrant != .null
            if out.isWithheld && !memberHasGrant {
                out.lock = .none
            }
            return out
        }
        if let mnp = changes.members_need_pin {
            out.members_need_pin = nextPin != nil && !hasActiveEnc && mnp
        } else if nextPin == nil || hasActiveEnc {
            out.members_need_pin = false
        }
        var override = vault.ai_access_override
        let becamePrivate = hasLock && !vault.isPrivate
        if hasActiveEnc {
            override = nil
        } else if let req = changes.ai_access {
            override = req == .default ? nil : Vault.AIAccess(rawValue: req.rawValue)
        } else if becamePrivate {
            override = nil
        }
        out.ai_access_override = override
        out.ai_access = hasActiveEnc ? .off : (override ?? (hasLock ? .off : defaultAi))
        if hasActiveEnc {
            out.cloud_translate = false
            out.photo_ocr = false
        } else {
            // Once encryption stops they stay off, unless the same change turns them on.
            if let ct = changes.cloud_translate { out.cloud_translate = ct }
            else if vault.isEncrypted { out.cloud_translate = false }
            if let po = changes.photo_ocr { out.photo_ocr = po }
            else if vault.isEncrypted { out.photo_ocr = false }
        }
        if hasActiveEnc || becamePrivate {
            out.ai_temp_access = nil
            out.ai_access_until = nil
        }
        return out
    }

    /// Coalesces a new vault op into the queue.
    public static func enqueue(_ ops: [PendingVaultOp], _ next: PendingVaultOp) -> [PendingVaultOp] {
        switch next.op {
        case .ai_default:
            return ops.filter { $0.op != .ai_default } + [next]
        case .folders:
            return ops.filter { $0.op != .folders } + [next]
        case .update:
            if let id = next.id, let patch = next.changes,
               let idx = ops.firstIndex(where: { ($0.op == .create || $0.op == .update) && $0.id == id }) {
                var out = ops
                let prev = ops[idx]
                out[idx] = PendingVaultOp(op: prev.op, id: id, changes: (prev.changes ?? VaultChanges()).merging(patch))
                return out
            }
            return ops + [next]
        case .create:
            return ops + [next]
        }
    }

    /// Overlays pending offline creates/updates on top of the server's vault list so an offline-created vault or
    /// pending rename/lock is preserved until synced.
    public static func overlay(server: [Vault], local: [Vault], ops: [PendingVaultOp], defaultAi: Vault.AIAccess = .write) -> [Vault] {
        guard !ops.isEmpty else { return server }
        var out = server
        var effectiveDefault = defaultAi
        for op in ops {
            switch op.op {
            case .ai_default:
                if let a = op.ai_access {
                    effectiveDefault = a
                    out = out.map { v in
                        guard v.isOwner && !v.isPrivate && !v.isEncrypted && v.ai_access_override == nil else { return v }
                        var copy = v
                        copy.ai_access = a
                        return copy
                    }
                }
            case .create:
                if let id = op.id, !out.contains(where: { $0.id == id }), let existing = local.first(where: { $0.id == id }) {
                    out.append(existing)
                }
            case .update:
                if let id = op.id, let patch = op.changes {
                    out = out.map { $0.id == id ? apply(patch, to: $0, defaultAi: effectiveDefault) : $0 }
                }
            case .folders:
                break
            }
        }
        return out
    }
}
