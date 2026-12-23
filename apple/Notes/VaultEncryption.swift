import CryptoKit
import NotesKit
import SwiftUI

/// Turning a vault's encryption on and off, changing its PIN, recovering it, and letting members in, as the web app's
/// `useVaultEncryption`. Each step that changes how cards are stored syncs first and after, so the server ends up
/// holding only one kind of payload.
@MainActor
struct VaultEncryption {
    let model: AppModel
    var repo: Repository { model.repo }
    var api: ServerAPI { model.api }

    struct NeedsPin: LocalizedError {
        var errorDescription: String? { "Lock the space and open it with its PIN first." }
    }

    struct OutOfReach: LocalizedError {
        let count: Int
        var errorDescription: String? { "\(count == 1 ? "A photo or file" : "\(count) photos or files") in it can't be fetched now. Try again when you're online." }
    }

    static func encryptingName(_ vaultId: String) -> String { "encrypting:\(vaultId)" }

    @discardableResult
    func save(_ vault: Vault, _ changes: VaultChanges, sync: Bool = true) async throws -> Vault {
        let updated = try await repo.updateVaultLocal(id: vault.id, changes: changes)
        await model.refresh()
        if sync { model.sync?.schedule(after: 0) }
        return updated
    }

    /// Encrypts a vault's cards under a new key, setting `pin` as its PIN. Returns the recovery key to show once.
    func encrypt(_ vault: Vault, pin: String) async throws -> String {
        let repoRef = model.repo
        let startEpoch = model.lockEpoch
        await model.sync?.sync()
        guard model.repo === repoRef else { throw CancellationError() }
        let made = try await Task.detached { try VaultKeys.create(pin: pin) }.value
        guard model.repo === repoRef else { throw CancellationError() }
        // Noted first, so the cards are still stored again if this stops partway.
        try await repoRef.setMeta(Self.encryptingName(vault.id), true)
        do {
            try await save(vault, VaultChanges(pin: .some(nil), encryption: .some(made.encryption)), sync: false)
        } catch {
            try? await repoRef.setMeta(Self.encryptingName(vault.id), Bool?.none)
            throw error
        }
        guard model.repo === repoRef else { return made.recoveryKey }
        if model.lockEpoch == startEpoch {
            repoRef.keyring.set(vault.id, key: made.key)
            model.trackEvent("space_encrypted")
            await model.open(vault.id)
            guard model.repo === repoRef, model.lockEpoch == startEpoch else { return made.recoveryKey }
            _ = await finishEncrypting(vault.id)
            // Its photos and files are sealed too, in the background.
            Task {
                guard model.repo === repoRef else { return }
                _ = try? await reseal(vault.id, seal: true)
            }
        } else {
            model.trackEvent("space_encrypted")
        }
        return made.recoveryKey
    }

    /// Finishes turning encryption on: stores its cards again under the key, sends them, seals its comments and has
    /// the server drop the readable versions it kept. Asked again whenever the vault is opened. True once done.
    func finishEncrypting(_ vaultId: String) async -> Bool {
        guard (try? await repo.meta(Self.encryptingName(vaultId), as: Bool.self)) == true else { return true }
        guard let key = repo.keyring.key(vaultId) else { return false }
        try? await repo.recodeVault(vaultId)
        await model.sync?.sync()
        let unsent = ((try? await repo.pushable()) ?? []).contains { $0.vault_id == vaultId }
        guard !unsent, model.sync?.state == .idle else { return false }
        do {
            let open = try await api.vaultComments(vaultId).filter { !VaultCrypto.isEncrypted($0.body) }
            try await api.putVaultComments(vaultId, try open.map { ($0.id, try VaultKeys.encryptComment(key, $0.body, cardId: $0.card_id, vaultId: vaultId)) })
            try await api.purgePlaintextHistory(vaultId)
            try await repo.setMeta(Self.encryptingName(vaultId), Bool?.none)
            return true
        } catch {
            return false
        }
    }

    /// Stores the vault's cards readable again and drops its PIN, or with `stopPin`, keeps it locked by that PIN alone.
    func decrypt(_ vault: Vault, stopPin: String? = nil) async throws {
        // Its cards can only be stored readable again with its key open here; without it they'd stay sealed for good.
        guard let key = repo.keyring.key(vault.id) else { throw NeedsPin() }
        await model.sync?.sync()
        // Its photos and files are opened first, while the key is here.
        let failed = try await reseal(vault.id, seal: false)
        if failed > 0 { throw OutOfReach(count: failed) }
        // Upload plaintext card payloads BEFORE clearing `encryption` so a crash mid-way cannot leave ciphertext with no key.
        let payloads = try await repo.decryptedVaultPayloads(vault.id)
        if !payloads.isEmpty {
            try await api.decryptVaultCards(vault.id, records: payloads)
        }
        let hashedPin: JSONValue? = if let stopPin, !stopPin.isEmpty {
            await Task.detached { VaultPin.hash(stopPin) }.value
        } else {
            nil
        }
        try await save(vault, VaultChanges(pin: .some(hashedPin), encryption: .some(nil)), sync: false)
        // Always remove the stored 32-byte E2EE biometric key from Keychain (even if keeping a PIN)
        // so a future re-encryption under a new key cannot load the stale AES key.
        if let userId = model.account?.id {
            DeviceUnlock.turnOff(userId, vault.id)
        }
        try await repo.recodeVault(vault.id)
        try? await repo.setMeta(Self.encryptingName(vault.id), Bool?.none)
        await model.sync?.sync()
        // Flush any unsealed attachments/places queued by `reseal(seal: false)` now that `vaults.encryption` is cleared on the server.
        await Attachments.shared.upload(model: model)
        await model.syncPhotoPlaces()
        // Its comments last, once its cards are done.
        if let sealed = try? await api.vaultComments(vault.id).filter({ VaultCrypto.isEncrypted($0.body) }) {
            let opened = sealed.compactMap { c in VaultKeys.decryptComment(key, c.body, cardId: c.card_id, vaultId: vault.id).map { (c.id, $0) } }
            try? await api.putVaultComments(vault.id, opened)
        }
    }

    /// A new PIN for an encrypted vault: the owner's wraps the same key again; a member's is a new key pair, with the
    /// key they have open sealed to it.
    func rewrap(_ vault: Vault, newPin: String) async throws {
        guard let key = repo.keyring.key(vault.id), let encryption = vault.encryption else { throw NeedsPin() }
        let id = vault.id
        let next: JSONValue = try await Task.detached {
            VaultKeys.isMemberCopy(encryption)
                ? ["version": 1, "member": try VaultKeys.changeMemberPin(key, newPin: newPin, vaultId: id)]
                : try VaultKeys.changePin(encryption, key: key, newPin: newPin)
        }.value
        try await save(vault, VaultChanges(pin: .some(nil), encryption: .some(next)))
    }

    /// A member of an encrypted vault sets their own PIN, which asks its owner for its key.
    func askForKey(_ vault: Vault, pin: String) async throws {
        let member = try await Task.detached { try VaultKeys.request(pin: pin) }.value
        try await save(vault, VaultChanges(pin: .some(nil), encryption: .some(["version": 1, "member": member])))
    }

    /// Recovers an owner's encrypted vault with its recovery key, wraps its key under a new PIN, and opens it.
    func recover(_ vault: Vault, recoveryKey: String, newPin: String) async throws -> Bool {
        guard let encryption = vault.encryption, !VaultKeys.isMemberCopy(encryption) else { return false }
        let repoRef = model.repo
        let startEpoch = model.lockEpoch
        let unlocked = await Task.detached { VaultCrypto.unlock(encryption: encryption, recoveryKey: recoveryKey) }.value
        guard let key = unlocked else { return false }
        let next = try await Task.detached { try VaultKeys.changePin(encryption, key: key, newPin: newPin) }.value
        guard model.repo === repoRef else { return false }
        try await save(vault, VaultChanges(pin: .some(nil), encryption: .some(next)))
        guard model.repo === repoRef, model.lockEpoch == startEpoch else { return true }
        repoRef.keyring.set(vault.id, key: key)
        await model.open(vault.id)
        return true
    }

    /// The owner lets someone in: the vault key sealed to the public key they asked with. `pin` opens the key here if
    /// it isn't open. Nil if that PIN is wrong.
    func letIn(_ vault: Vault, userId: String, publicKey: String, pin: String?) async throws -> VaultPeople? {
        guard let encryption = vault.encryption, !vault.isMemberCopy else { return nil }
        var key = repo.keyring.key(vault.id)
        if key == nil, let pin {
            let id = vault.id
            key = await Task.detached { VaultKeys.unlock(encryption, pin: pin, vaultId: id) }.value
        }
        guard let key else { return nil }
        let grant = try VaultKeys.grant(key, to: publicKey, vaultId: vault.id)
        return try await api.giveVaultKey(vault.id, userId: userId, publicKey: publicKey, grant: grant)
    }

    /// Copies each photo and file the vault's cards hold that isn't kept as the vault keeps them (sealed or open)
    /// under a new ID, has its entries hold the copy, and sends the old one to the Trash and deletes it once the copy is
    /// up, as the web app's `reseal.ts`. Returns how many couldn't be had now.
    func reseal(_ vaultId: String, seal: Bool) async throws -> Int {
        let cards = model.cards.filter { $0.vaultId == vaultId && $0.isEntry && !$0.sealed }
        var held: [String: Doc.FileInfo?] = [:]
        var photoFactsById: [String: PhotoFacts] = [:]
        for card in cards {
            for page in [card.content] + card.morePages {
                for id in Doc.photoIds(page) where held[id] == nil { held[id] = .some(nil) }
                for (id, f) in Doc.mediaFacts(page) where photoFactsById[id] == nil { photoFactsById[id] = f }
                for file in Doc.files(page) where held[file.id] == nil { held[file.id] = file }
            }
        }
        guard !held.isEmpty else { return 0 }
        await Attachments.shared.upload(model: model)
        let waitingHere = Set(Attachments.shared.pending.map(\.id))
        // Without the server's list nothing can be told: an error, not nothing to do, or encryption would go off with
        // every photo still sealed.
        let stored = Dictionary(try await api.attachments().map { ($0.id, $0) }) { a, _ in a }
        let isWrong = { (a: StoredAttachment) in seal ? !a.isSealed || a.vault_id != vaultId : a.isSealed }
        let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
        var renamed: [String: String?] = [:]
        let hides = Attachments.shared.hidesPlaces(vaultId, model: model, seal: seal)
        // What was taken out of the copies' files, by their IDs, for whoever added them.
        var patches: [String: PlacePatch] = [:]
        var failed = 0
        for (id, file) in held {
            guard let there = stored[id] else {
                if waitingHere.contains(id) { failed += 1 }
                continue
            }
            let facts = file == nil ? photoFactsById[id] : nil
            let partIds: [String] = [facts?.original?.id, facts?.motion?.id, facts?.edited, file?.poster].compactMap { $0 }
            guard isWrong(there) || partIds.contains(where: { stored[$0].map(isWrong) ?? false }) else { continue }
            // All its files are had before any is copied, or it's left whole for another try. One that's nowhere may
            // still be on its way up from the device that added it; after a week, it's gone for good.
            var parts: [String: Data] = [:]
            var missing = false
            for part in partIds {
                if let data = await Attachments.shared.data(part, model: model) {
                    parts[part] = data
                } else if stored[part] != nil || waitingHere.contains(part) || nowMs - there.created_at < 7 * 86_400_000 {
                    missing = true
                    break
                }
            }
            let by = UUID().uuidString.lowercased()
            guard !missing, await copy(id, vaultId: vaultId, file: file, seal: seal, as: by, hides: hides, onPatch: { patches[by] = $0 }) != nil else {
                failed += 1
                continue
            }
            renamed[id] = by
            // One that can't be kept here (no room) stays as it was, still in its entry, for another try.
            func keep(_ part: String, _ data: Data, as newId: String, name: String?, mime: String, drop: Bool = false) async -> Bool {
                do {
                    try await Attachments.shared.keepRawAttachment(data, id: newId, name: name, mime: mime, vaultId: vaultId, model: model, seal: seal, dropAfterUpload: drop)
                    renamed[part] = newId
                    return true
                } catch {
                    failed += 1
                    return false
                }
            }
            for part in partIds where parts[part] == nil { renamed[part] = .some(nil) }
            if let poster = file?.poster, parts[poster] != nil {
                if let copied = await copy(poster, vaultId: vaultId, file: nil, seal: seal, as: Doc.posterId(by)) { renamed[poster] = copied } else { failed += 1 }
            }
            if let orig = facts?.original, let data = parts[orig.id] {
                let clean: (data: Data, patch: PlacePatch)? = hides ? await Task.detached { PlaceStrip.photo(data, strict: true) }.value : (data, [])
                let newId = Doc.originalId(by)
                if let clean {
                    if await keep(orig.id, clean.data, as: newId, name: orig.name, mime: orig.mime, drop: true) { patches[newId] = clean.patch }
                } else {
                    // Where it was taken can't be taken out of it: not kept, as when one is added to the space.
                    renamed[orig.id] = .some(nil)
                }
            }
            if let motion = facts?.motion, let data = parts[motion.id] {
                let clean: (data: Data, patch: PlacePatch) = hides ? await Task.detached { PlaceStrip.video(data) }.value ?? (data, []) : (data, [])
                let newId = Doc.motionId(by)
                if await keep(motion.id, clean.data, as: newId, name: "live.mp4", mime: motion.mime) { patches[newId] = clean.patch }
            }
            if let edited = facts?.edited, let data = parts[edited] {
                _ = await keep(edited, data, as: UUID().uuidString.lowercased(), name: nil, mime: "image/jpeg")
            }
        }
        guard !renamed.isEmpty else { return failed }
        let map = renamed
        for card in cards {
            try await repo.rewrite(card.id) { c in
                c.content = Self.withCopies(c.content, map)
                let pages = c.morePages.map { Self.withCopies($0, map) }
                if pages != c.morePages { c.morePages = pages }
            }
        }
        for id in held.keys { if let by = renamed[id] ?? nil { model.movePhotoPlace(id, to: by, vaultId: vaultId, patches: patches, seal: seal) } }
        // The old ones go once their copies are up. One whose copy is still waiting stays on the server until then;
        // no entry holds it any more, so the attachment sweep sends it to the Trash later.
        await Attachments.shared.upload(model: model)
        let waiting = Set(Attachments.shared.pending.map(\.id))
        let done = renamed.filter { _, by in by.map { !waiting.contains($0) } ?? true }.map(\.key)
        guard !done.isEmpty else { return failed }
        try? await api.markAttachments(trash: done.map { ServerAPI.TrashMark(id: $0, from: nil, name: nil) }, keep: [])
        for id in done { _ = try? await api.deleteAttachment(id) }
        return failed
    }

    /// One photo or file copied under a new ID, sealed or opened as `seal` says (not as the vault is now: while
    /// encryption goes off, the vault is still encrypted), and queued to upload.
    private func copy(_ id: String, vaultId: String, file: Doc.FileInfo?, seal: Bool, as newId: String, hides: Bool = false, onPatch: ((PlacePatch) -> Void)? = nil) async -> String? {
        guard var data = await Attachments.shared.data(id, model: model) else { return nil }
        do {
            let node: JSONValue
            if let file {
                if hides, file.mime?.hasPrefix("video/") == true, let clean = await Task.detached(operation: { [data] in PlaceStrip.video(data) }).value {
                    data = clean.data
                    onPatch?(clean.patch)
                }
                node = try await Attachments.shared.addFile(data, name: file.name, mime: file.mime ?? "application/octet-stream", vaultId: vaultId, model: model, duration: file.duration, id: newId, seal: seal)
            } else {
                node = try await Attachments.shared.addPhoto(data, vaultId: vaultId, model: model, id: newId, seal: seal, keepOriginal: false, onPatch: onPatch)
            }
            return node["attrs"]?["id"]?.stringValue
        } catch {
            return nil
        }
    }

    /// A document with each photo and file in `renamed` holding its copy instead; a still that couldn't be copied goes.
    nonisolated static func withCopies(_ node: JSONValue, _ renamed: [String: String?]) -> JSONValue {
        guard case .object(var o) = node else { return node }
        let type = o["type"]?.stringValue
        if type == "photo" || type == "file", var attrs = o["attrs"]?.objectValue {
            if let id = attrs["id"]?.stringValue, let by = renamed[id] ?? nil {
                attrs["id"] = .string(by)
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
                    if let newEd = entry { attrs["edited"] = .string(newEd) }
                    else { attrs.removeValue(forKey: "edited") }
                }
            }
            if type == "file", let poster = attrs["poster"]?.stringValue, let by = renamed[poster] { attrs["poster"] = by.map(JSONValue.string) ?? .null }
            o["attrs"] = .object(attrs)
        }
        if let children = o["content"]?.arrayValue { o["content"] = .array(children.map { withCopies($0, renamed) }) }
        return .object(o)
    }
}
