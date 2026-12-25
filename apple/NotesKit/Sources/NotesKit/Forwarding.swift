import Foundation

/// Pure helpers for forwarding entries to another space, mirroring the web app's `forwardEntry.ts`.
public enum Forwarding {
    /// Writable, unlocked non-Feed spaces that can receive forwarded entries, oldest first (default vault at the top).
    public static func destinations(vaults: [Vault], locked: Set<String>) -> [Vault] {
        vaults
            .sorted { a, b in
                if a.created_at != b.created_at { return a.created_at < b.created_at }
                return a.id < b.id
            }
            .filter { isWriteOrImportTarget($0, lockedVaults: locked) }
    }

    /// Entries eligible for forwarding: live, non-service, non-call notes and todos, oldest first.
    public static func forwardableCards(_ cards: [Card]) -> [Card] {
        cards
            .filter { $0.isEntry && !$0.deleted && !$0.isService && $0.call == nil && !$0.viewOnce }
            .sorted { $0.createdAt < $1.createdAt }
    }

    /// Attribution label for a forwarded copy: preserves existing `forwardedFrom`, else author or source space name.
    public static func attribution(for card: Card, sourceVaultName: String?) -> String? {
        if let existing = card.forwardedFrom?.trimmingCharacters(in: .whitespacesAndNewlines), !existing.isEmpty {
            return existing
        }
        if let author = card.author?.name.trimmingCharacters(in: .whitespacesAndNewlines), !author.isEmpty {
            return author
        }
        if let source = sourceVaultName?.trimmingCharacters(in: .whitespacesAndNewlines), !source.isEmpty {
            return source
        }
        return nil
    }

    /// SF Symbol name for a space row in the Forward destination picker.
    public static func spaceIcon(for vault: Vault) -> String {
        if vault.lock == .pin { return "lock" }
        if vault.isChatSpace || (vault.members ?? 1) > 1 { return "bubble.left.and.bubble.right" }
        return "tray"
    }

    /// Clones a document for forwarding, remapping copied attachment IDs and optionally stripping Telegram-only `tgFileId`.
    public static func prepareDoc(
        _ node: JSONValue,
        renamed: [String: String?],
        stripTelegramIds: Bool
    ) -> JSONValue {
        let copied = renamed.isEmpty ? node : withCopies(node, renamed)
        guard stripTelegramIds else { return copied }
        return strippingTelegramIds(copied)
    }

    /// Rewrites photo/file attachment IDs (and their `original`, `motion`, `edited`, `poster` references) using `renamed`.
    /// Entries mapped to `.some(nil)` are removed when a sidecar couldn't be copied.
    public static func withCopies(_ node: JSONValue, _ renamed: [String: String?]) -> JSONValue {
        guard case .object(var o) = node else { return node }
        let type = o["type"]?.stringValue
        if type == "photo" || type == "file", var attrs = o["attrs"]?.objectValue {
            if let id = attrs["id"]?.stringValue, let newId = renamed[id] ?? nil {
                attrs["id"] = .string(newId)
            }
            if type == "photo" {
                if var orig = attrs["original"]?.objectValue, let oid = orig["id"]?.stringValue, let entry = renamed[oid] {
                    if let newOid = entry {
                        orig["id"] = .string(newOid)
                        attrs["original"] = .object(orig)
                    } else {
                        attrs.removeValue(forKey: "original")
                    }
                }
                if var mot = attrs["motion"]?.objectValue, let mid = mot["id"]?.stringValue, let entry = renamed[mid] {
                    if let newMid = entry {
                        mot["id"] = .string(newMid)
                        attrs["motion"] = .object(mot)
                    } else {
                        attrs.removeValue(forKey: "motion")
                    }
                }
                if let ed = attrs["edited"]?.stringValue, let entry = renamed[ed] {
                    if let newEd = entry {
                        attrs["edited"] = .string(newEd)
                    } else {
                        attrs.removeValue(forKey: "edited")
                    }
                }
            }
            if type == "file", let poster = attrs["poster"]?.stringValue, let entry = renamed[poster] {
                if let newPoster = entry {
                    attrs["poster"] = .string(newPoster)
                } else {
                    attrs.removeValue(forKey: "poster")
                }
            }
            o["attrs"] = .object(attrs)
        }
        if let children = o["content"]?.arrayValue {
            o["content"] = .array(children.map { withCopies($0, renamed) })
        }
        return .object(o)
    }

    private static func strippingTelegramIds(_ node: JSONValue) -> JSONValue {
        guard case .object(var o) = node else { return node }
        let type = o["type"]?.stringValue
        if (type == "photo" || type == "file"), var attrs = o["attrs"]?.objectValue, attrs["tgFileId"] != nil {
            attrs.removeValue(forKey: "tgFileId")
            o["attrs"] = .object(attrs)
        }
        if let children = o["content"]?.arrayValue {
            o["content"] = .array(children.map { strippingTelegramIds($0) })
        }
        return .object(o)
    }

    /// Toast summary after forwarding one or more entries.
    public static func summaryMessage(count: Int, destinationName: String, failedAttachments: Int) -> String {
        let base = count == 1
            ? "Forwarded to “\(destinationName)”"
            : "Forwarded \(count) entries to “\(destinationName)”"
        guard failedAttachments > 0 else { return base }
        return "\(base) (\(failedAttachments) attachment\(failedAttachments == 1 ? "" : "s") not available offline)"
    }
}
