import CryptoKit
import Foundation
@testable import Notes
@testable import NotesKit
import XCTest

@MainActor
final class PhotoPeopleServiceTests: XCTestCase {
    private var server: FakeNotesHttpServer!
    private var model: AppModel!

    override func setUp() async throws {
        server = try FakeNotesHttpServer()
        model = try await NotesTestEnv.startSignedIn(server: server)
    }

    override func tearDown() async throws {
        if let model, let server {
            await NotesTestEnv.tearDown(model: model, server: server)
        }
    }

    private func descriptor(_ first: Float, _ second: Float = 0) -> String {
        var v = [Float](repeating: 0, count: 128)
        v[0] = first
        v[1] = second
        return PhotoPeople.encodeDescriptor(v)
    }

    private func openFileURL(accountId: String) -> URL {
        AppBuild.folder.appending(path: "people-\(accountId).json")
    }

    private func vaultFileURL(accountId: String, vaultId: String) -> URL {
        AppBuild.folder.appending(path: "people-\(accountId)-vault-\(vaultId).bin")
    }

    func testEncryptedVaultPeoplePartitionLoadsOnUnlockEvictsOnLockAndSupportsMutations() async throws {
        let account = server.snapshot().account
        let openVaultId = try XCTUnwrap(model.quickNotesVault?.id)

        // Create and encrypt a private space.
        let encSpace = FakeNotesHttpServer.makeVault(id: "v-ppl-enc-\(account.id)", name: "Private Photos", ownerId: account.id)
        server.withState { $0.vaults.append(encSpace) }
        await model.sync?.sync()
        try await NotesTestEnv.waitUntil { self.model.vault(encSpace.id) != nil }

        let targetVault = try XCTUnwrap(model.vault(encSpace.id))
        _ = try await VaultEncryption(model: model).encrypt(targetVault, pin: "5678")
        let key = try XCTUnwrap(model.repo.keyring.key(encSpace.id))

        // Seed an open-space People file + an AES-GCM encrypted private-vault People file.
        let box = FaceBox(x: 0.1, y: 0.1, w: 0.3, h: 0.3)
        let openData = PeopleData(
            scanned: ["ph-open"],
            faces: [DetectedFace(id: "f-open", photoId: "ph-open", vaultId: openVaultId, box: box, descriptor: descriptor(1, 0), personId: "p-alice", avatar: "")],
            people: [PersonRecord(id: "p-alice", name: "Alice", coverFaceId: "f-open", updatedAt: 100)]
        )
        let privateData = PeopleData(
            scanned: ["ph-priv"],
            faces: [DetectedFace(id: "f-priv", photoId: "ph-priv", vaultId: encSpace.id, box: box, descriptor: descriptor(0, 1), personId: "p-bob", avatar: "")],
            people: [PersonRecord(id: "p-bob", name: "Bob", coverFaceId: "f-priv", updatedAt: 200)]
        )

        // Lock first so private vault starts locked when loading.
        model.lockAll()
        try await NotesTestEnv.waitUntil { self.model.lockedVaults.contains(encSpace.id) }

        try JSONEncoder().encode(openData).write(to: openFileURL(accountId: account.id), options: .atomic)
        let privPlain = try JSONEncoder().encode(privateData)
        let aad = Data("people|\(encSpace.id)".utf8)
        let sealed = try XCTUnwrap(AES.GCM.seal(privPlain, using: key, authenticating: aad).combined)
        try sealed.write(to: vaultFileURL(accountId: account.id, vaultId: encSpace.id), options: .atomic)

        // Load open space only: Alice visible, Bob NOT loaded yet.
        model.people.load(accountId: account.id)
        try await NotesTestEnv.waitUntil {
            self.model.people.visiblePeople(allowed: self.model.readableVaultIds).map(\.name) == ["Alice"]
        }
        XCTAssertTrue(model.people.peopleInPhoto(photoId: "ph-priv", allowedVaults: model.readableVaultIds).isEmpty)

        // Unlock encrypted vault -> Bob loads and becomes visible.
        let encryptedVault = try XCTUnwrap(model.vault(encSpace.id))
        let unlocked = await model.unlock(encryptedVault, pin: "5678", recoveryKey: false)
        XCTAssertTrue(unlocked)
        try await NotesTestEnv.waitUntil {
            Set(self.model.people.visiblePeople(allowed: self.model.readableVaultIds).map(\.name)) == Set(["Alice", "Bob"])
        }
        XCTAssertEqual(model.people.peopleInPhoto(photoId: "ph-priv", allowedVaults: model.readableVaultIds).first?.person.name, "Bob")

        // Mutations: rename, toggleHide, detachFace, forgetVault.
        model.people.rename(personId: "p-bob", name: "Robert")
        XCTAssertTrue(model.people.visiblePeople(allowed: model.readableVaultIds).contains(where: { $0.name == "Robert" }))

        model.people.toggleHide(personId: "p-bob")
        XCTAssertFalse(model.people.visiblePeople(allowed: model.readableVaultIds, includeHidden: false).contains(where: { $0.id == "p-bob" }))
        XCTAssertTrue(model.people.visiblePeople(allowed: model.readableVaultIds, includeHidden: true).contains(where: { $0.id == "p-bob" }))

        // Lock vault -> Robert evicted from memory.
        model.lock(encSpace.id)
        XCTAssertFalse(model.people.data.faces.contains(where: { $0.vaultId == encSpace.id }))

        // Reset wipes both open and vault files on disk.
        model.people.reset()
        try await NotesTestEnv.waitUntil {
            !FileManager.default.fileExists(atPath: self.vaultFileURL(accountId: account.id, vaultId: encSpace.id).path(percentEncoded: false))
        }
        XCTAssertTrue(model.people.data.faces.isEmpty)
    }

    func testUnreadableVaultPeopleFileIsNeverOverwrittenOnPersist() async throws {
        let account = server.snapshot().account
        let pinVault = FakeNotesHttpServer.makeVault(
            id: "v-corrupt-\(account.id)",
            name: "Corrupt Vault",
            ownerId: account.id,
            lock: .pin,
            pin: VaultPin.hash("1111")
        )
        server.withState { $0.vaults.append(pinVault) }
        await model.sync?.sync()
        try await NotesTestEnv.waitUntil { self.model.vault(pinVault.id) != nil }

        // Write corrupt bytes to the vault's People file.
        let corruptBytes = Data("NOT_VALID_JSON_OR_GCM_BYTES".utf8)
        let vURL = vaultFileURL(accountId: account.id, vaultId: pinVault.id)
        try corruptBytes.write(to: vURL, options: .atomic)

        let v = try XCTUnwrap(model.vault(pinVault.id))
        _ = await model.unlock(v, pin: "1111", recoveryKey: false)
        // Give async load a moment, then trigger a persist on an unrelated mutation.
        try await Task.sleep(for: .milliseconds(150))
        model.people.rename(personId: "non-existent", name: "Trigger Persist")
        try await Task.sleep(for: .milliseconds(150))

        // Corrupt file must remain untouched on disk (H4 invariant).
        let afterBytes = try Data(contentsOf: vURL)
        XCTAssertEqual(afterBytes, corruptBytes)
    }
}
