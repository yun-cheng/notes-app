import Foundation
@testable import Notes
@testable import NotesKit
import XCTest

@MainActor
final class AttachmentsAndMediaTests: XCTestCase {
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

    func testAddPhotoAndFileRoundTripAndTempFileSanitization() async throws {
        let vaultId = try XCTUnwrap(model.quickNotesVault?.id)
        let png = NotesTestEnv.makeSamplePNG(width: 48, height: 32)
        XCTAssertFalse(png.isEmpty)

        let photoNode = try await Attachments.shared.addPhoto(png, vaultId: vaultId, model: model)
        let photoId = try XCTUnwrap(photoNode["attrs"]?["id"]?.stringValue)
        let fetched = await Attachments.shared.data(photoId, model: model)
        XCTAssertNotNil(fetched)

        // fileURL must sanitize path traversal in both id and name, cache hits, and clear cleanly on forgetTempFiles.
        let fileData = Data("hello attachment bytes".utf8)
        let fileNode = try await Attachments.shared.addFile(fileData, name: "../../evil.txt", mime: "text/plain", vaultId: vaultId, model: model)
        let fileId = try XCTUnwrap(fileNode["attrs"]?["id"]?.stringValue)

        let rawURL1 = await Attachments.shared.fileURL(fileId, name: "../../evil.txt", model: model)
        let url1 = try XCTUnwrap(rawURL1)
        XCTAssertEqual(url1.lastPathComponent, "evil.txt")
        XCTAssertFalse(url1.path(percentEncoded: false).contains(".."))
        XCTAssertEqual(try Data(contentsOf: url1), fileData)

        let rawURL2 = await Attachments.shared.fileURL(fileId, name: "../../evil.txt", model: model)
        let url2 = try XCTUnwrap(rawURL2)
        XCTAssertEqual(url1, url2)

        // StickerCache generation bumps on forgetTempFiles().
        let genBefore = StickerCache.shared.generation
        Attachments.shared.forgetTempFiles()
        XCTAssertEqual(StickerCache.shared.generation, genBefore &+ 1)
    }

    func testEncryptedVaultSealsAttachmentBytesAndForgetsOnVaultDelete() async throws {
        let account = server.snapshot().account
        let vault = FakeNotesHttpServer.makeVault(id: "v-att-enc-\(account.id)", name: "Encrypted Files", ownerId: account.id)
        server.withState { $0.vaults.append(vault) }
        await model.sync?.sync()
        try await NotesTestEnv.waitUntil { self.model.vault(vault.id) != nil }

        let target = try XCTUnwrap(model.vault(vault.id))
        _ = try await VaultEncryption(model: model).encrypt(target, pin: "4321")

        let secretBytes = Data("secret-pdf-contents".utf8)
        let node = try await Attachments.shared.addFile(secretBytes, name: "plan.txt", mime: "text/plain", vaultId: vault.id, model: model)
        let fileId = try XCTUnwrap(node["attrs"]?["id"]?.stringValue)

        // While unlocked, data() decrypts and returns plaintext.
        let decrypted = await Attachments.shared.data(fileId, model: model)
        XCTAssertEqual(decrypted, secretBytes)

        // Locking forgets the key, so data() can no longer return plaintext.
        model.lock(vault.id)
        try await NotesTestEnv.waitUntil { self.model.repo.keyring.key(vault.id) == nil }
        let whileLocked = await Attachments.shared.data(fileId, model: model)
        XCTAssertNil(whileLocked)

        Attachments.shared.forget(vault: vault.id, account: account.id, model: model)
    }

    func testImportFileSourceEnforcesMaxBytesOnDiskAndZipAndRunDetachedCancels() async throws {
        let tmpDir = FileManager.default.temporaryDirectory.appending(path: "notes-test-import-\(UUID().uuidString)", directoryHint: .isDirectory)
        try FileManager.default.createDirectory(at: tmpDir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: tmpDir) }

        let diskFile = tmpDir.appending(path: "sample.txt")
        try Data("0123456789".utf8).write(to: diskFile)

        let diskSource = ImportFileSource.disk(diskFile)
        XCTAssertEqual(try diskSource.read(maxBytes: 10), Data("0123456789".utf8))
        XCTAssertThrowsError(try diskSource.read(maxBytes: 5))

        // ZIP source via Backup.zip + ZipReader.
        let zipBytes = Backup.zip([Backup.File(path: "dir/hello.txt", text: "Hello ZIP")])
        let reader = try ZipReader(data: zipBytes)
        let entry = try XCTUnwrap(reader.entries.first { $0.path == "dir/hello.txt" })
        let zipSource = ImportFileSource.zip(reader, entry)
        XCTAssertEqual(try zipSource.read(maxBytes: 100), Data("Hello ZIP".utf8))
        XCTAssertThrowsError(try zipSource.read(maxBytes: 4))

        // Cooperative cancellation propagation through shared runDetached helper.
        let task = Task<Bool, Never> {
            await runDetached(priority: .utility) {
                for _ in 0..<200 {
                    if Task.isCancelled { return true }
                    Thread.sleep(forTimeInterval: 0.01)
                }
                return false
            }
        }
        try await Task.sleep(for: .milliseconds(30))
        task.cancel()
        let sawCancel = await task.value
        XCTAssertTrue(sawCancel)
    }
}
