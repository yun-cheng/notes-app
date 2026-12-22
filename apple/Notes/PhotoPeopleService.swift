import CoreGraphics
import CryptoKit
import Foundation
import ImageIO
import NotesKit
import SwiftUI
import Vision

#if os(macOS)
import AppKit
#else
import UIKit
#endif

/// On-device face detection and clustering backed by Apple Vision; persisted locally per account and never uploaded.
@MainActor
@Observable
final class PhotoPeopleService {
    @ObservationIgnored private var _data: PeopleData = .empty
    // Track via `version` so scans can batch SwiftUI updates instead of invalidating on every face.
    var data: PeopleData {
        let _ = version
        return _data
    }
    private(set) var version = 0
    private(set) var scanning = false
    private(set) var scanDone = 0
    private(set) var scanTotal = 0

    @ObservationIgnored private var accountId: String = ""
    @ObservationIgnored private weak var boundModel: AppModel?
    @ObservationIgnored private var scanTask: Task<Void, Never>?
    @ObservationIgnored private var activeScanId: UUID?
    @ObservationIgnored private var storageTask: Task<Void, Never>?
    @ObservationIgnored private let store = PeopleStore()
    @ObservationIgnored private var storageGen: UInt64 = 0
    @ObservationIgnored private var persistGen: UInt64 = 0
    @ObservationIgnored private var dataMutationGen: UInt64 = 0
    @ObservationIgnored private var pendingDemotedURLs: Set<URL> = []
    @ObservationIgnored private var loadedPrivateVaults: Set<String> = []
    // Private vaults whose file read is in flight; moved to loadedPrivateVaults only on success.
    @ObservationIgnored private var loadingPrivateVaults: Set<String> = []
    @ObservationIgnored private var scannedByVault: [String: Set<String>] = [:]

    private struct VisibleCacheKey: Hashable {
        let allowed: Set<String>
        let includeHidden: Bool
    }
    private struct ScannedCountKey: Equatable {
        let version: Int
        let indexVersion: Int
        let allowed: Set<String>
    }
    @ObservationIgnored private var visibleCacheVersion = -1
    @ObservationIgnored private var visibleCache: [VisibleCacheKey: [PersonSummary]] = [:]
    @ObservationIgnored private var scannedCountMemo: (key: ScannedCountKey, value: Int)?
    @ObservationIgnored private var photoIndexVersion = -1
    @ObservationIgnored private var facesByPhoto: [String: [DetectedFace]] = [:]
    @ObservationIgnored private var peopleById: [String: PersonRecord] = [:]

    private func clearCaches() {
        visibleCacheVersion = -1
        visibleCache.removeAll()
        scannedCountMemo = nil
        photoIndexVersion = -1
        facesByPhoto.removeAll()
        peopleById.removeAll()
    }

    private static func safeKey(_ s: String) -> String {
        s.replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "..", with: "_")
    }

    private func openStorageURL(for accountId: String) -> URL {
        AppBuild.folder.appending(path: "people-\(Self.safeKey(accountId)).json")
    }

    private func vaultStorageURL(for accountId: String, vaultId: String) -> URL {
        AppBuild.folder.appending(path: "people-\(Self.safeKey(accountId))-vault-\(Self.safeKey(vaultId)).bin")
    }

    private enum VaultReadResult: Sendable {
        case loaded(PeopleData)
        case missing
        case unreadable
    }

    private struct PrivateVaultSpec: Sendable {
        let url: URL
        let vaultId: String
        let scanned: Set<String>?
        let key: SymmetricKey?
    }

    private actor PeopleStore {
        func readOpen(at url: URL) -> PeopleData? {
            guard let raw = try? Data(contentsOf: url) else { return nil }
            return try? JSONDecoder().decode(PeopleData.self, from: raw)
        }

        /// Reads a private vault's People file, distinguishing a missing file from an unreadable one.
        func readVault(at url: URL, vaultId: String, key: SymmetricKey?) -> VaultReadResult {
            let raw: Data
            do {
                raw = try Data(contentsOf: url)
            } catch let error as CocoaError where error.code == .fileReadNoSuchFile {
                return .missing
            } catch let error as POSIXError where error.code == .ENOENT {
                return .missing
            } catch {
                return .unreadable
            }
            let decoder = JSONDecoder()
            if let plain = openVaultData(raw, vaultId: vaultId, key: key),
               let decoded = try? decoder.decode(PeopleData.self, from: plain) {
                return .loaded(decoded)
            }
            // Encryption may have been turned on after this file was saved as plain JSON.
            if key != nil, let decoded = try? decoder.decode(PeopleData.self, from: raw) {
                return .loaded(decoded)
            }
            return .unreadable
        }

        func deleteAccountFiles(openURL: URL, folder: URL, vaultPrefix: String) {
            let fm = FileManager.default
            try? fm.removeItem(at: openURL)
            // Locked vaults' files go too, or their faces come back on the next unlock.
            if let files = try? fm.contentsOfDirectory(at: folder, includingPropertiesForKeys: nil) {
                for f in files where f.lastPathComponent.hasPrefix(vaultPrefix) {
                    try? fm.removeItem(at: f)
                }
            }
        }

        func deleteFile(at url: URL) {
            try? FileManager.default.removeItem(at: url)
        }

        func writeSnapshot(
            snapshot: PeopleData,
            openURL: URL,
            privateVaults: Set<String>,
            privateScanned: Set<String>,
            demotedURLs: [URL],
            privateSpecs: [PrivateVaultSpec]
        ) -> Bool {
            let openData = privateVaults.isEmpty
                ? snapshot
                : PhotoPeople.excluding(snapshot, vaults: privateVaults, photoIdsToDrop: privateScanned)
            let encoder = JSONEncoder()
            var openWrote = false
            if let encoded = try? encoder.encode(openData),
               writeProtected(encoded, to: openURL) {
                openWrote = true
                for u in demotedURLs {
                    try? FileManager.default.removeItem(at: u)
                }
            }
            for item in privateSpecs {
                let vData = PhotoPeople.subset(snapshot, vaults: [item.vaultId], scannedInVaults: item.scanned)
                if let plain = try? encoder.encode(vData),
                   let out = sealVaultData(plain, vaultId: item.vaultId, key: item.key) {
                    writeProtected(out, to: item.url)
                }
            }
            return openWrote
        }

        @discardableResult
        private func writeProtected(_ bytes: Data, to url: URL) -> Bool {
            do {
                #if os(iOS)
                try bytes.write(to: url, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
                #else
                try bytes.write(to: url, options: .atomic)
                #endif
            } catch {
                return false
            }
            var target = url
            var values = URLResourceValues()
            values.isExcludedFromBackup = true
            try? target.setResourceValues(values)
            return true
        }

        private func sealVaultData(_ plain: Data, vaultId: String, key: SymmetricKey?) -> Data? {
            guard let key else { return plain }
            let aad = Data("people|\(vaultId)".utf8)
            return try? AES.GCM.seal(plain, using: key, authenticating: aad).combined
        }

        private func openVaultData(_ stored: Data, vaultId: String, key: SymmetricKey?) -> Data? {
            guard let key else { return stored }
            let aad = Data("people|\(vaultId)".utf8)
            guard let box = try? AES.GCM.SealedBox(combined: stored) else { return nil }
            return try? AES.GCM.open(box, using: key, authenticating: aad)
        }
    }

    private func resetInMemoryState(accountId: String, preserveOpenPrivateVaults: Bool = false) {
        stopScan()
        storageGen &+= 1
        persistGen &+= 1
        dataMutationGen &+= 1
        pendingDemotedURLs = []
        self.accountId = accountId
        if preserveOpenPrivateVaults {
            // Every vault file is deleted on reset, so a vault that is open now starts again from an empty file.
            loadedPrivateVaults.formUnion(loadingPrivateVaults)
        } else {
            loadedPrivateVaults = []
        }
        loadingPrivateVaults = []
        scannedByVault = [:]
        _data = .empty
        clearCaches()
        AvatarCache.clear()
        version += 1
    }

    private func deleteStoredFiles(for accountId: String) {
        guard !accountId.isEmpty else { return }
        let openURL = openStorageURL(for: accountId)
        let prefix = "people-\(Self.safeKey(accountId))-vault-"
        let folder = AppBuild.folder
        let store = self.store
        enqueueStorage {
            await store.deleteAccountFiles(openURL: openURL, folder: folder, vaultPrefix: prefix)
        }
    }

    func load(accountId: String, model: AppModel? = nil) {
        resetInMemoryState(accountId: accountId)
        self.boundModel = model
        guard !accountId.isEmpty else { return }
        let gen = storageGen

        let url = openStorageURL(for: accountId)
        let targetAccount = accountId
        let store = self.store
        enqueueStorage { [weak self] in
            guard let self, self.accountId == targetAccount, self.storageGen == gen else { return }
            let decoded = await store.readOpen(at: url)
            guard self.accountId == targetAccount, self.storageGen == gen else { return }
            if let decoded {
                // Keep only open-space faces in base memory; private vaults load on unlock.
                let privateIds = Set((self.boundModel?.vaults.filter(\.isPrivate) ?? []).map(\.id))
                let openPart = privateIds.isEmpty ? decoded : PhotoPeople.excluding(decoded, vaults: privateIds)
                // A vault opened while this file was read has already merged its faces; keep them.
                self._data = PhotoPeople.merging(self._data, with: openPart)
                self.dataMutationGen &+= 1
                self.version += 1
            }
        }
    }

    func onVaultUnlocked(_ vaultId: String, model: AppModel) {
        self.boundModel = model
        guard !accountId.isEmpty, let vault = model.vault(vaultId), vault.isPrivate,
              !model.lockedVaults.contains(vaultId),
              !loadedPrivateVaults.contains(vaultId), !loadingPrivateVaults.contains(vaultId) else { return }
        loadingPrivateVaults.insert(vaultId)
        let url = vaultStorageURL(for: accountId, vaultId: vaultId)
        let key = vault.isEncrypted ? model.repo.keyring.key(vaultId) : nil
        let targetAccount = accountId
        let gen = storageGen
        let store = self.store
        enqueueStorage { [weak self] in
            guard let self, self.accountId == targetAccount, self.storageGen == gen,
                  self.loadingPrivateVaults.contains(vaultId) else { return }
            let read = await store.readVault(at: url, vaultId: vaultId, key: key)
            guard self.accountId == targetAccount, self.storageGen == gen,
                  self.loadingPrivateVaults.remove(vaultId) != nil else { return }
            switch read {
            case .loaded(let loaded):
                self.loadedPrivateVaults.insert(vaultId)
                self.scannedByVault[vaultId, default: []].formUnion(loaded.scanned)
                self._data = PhotoPeople.merging(self._data, with: loaded)
                self.dataMutationGen &+= 1
                self.version += 1
            case .missing:
                self.loadedPrivateVaults.insert(vaultId)
            case .unreadable:
                // A file that exists but can't be read stays unloaded, so persist never overwrites it.
                break
            }
        }
    }

    func onVaultLocked(_ vaultId: String) {
        loadedPrivateVaults.remove(vaultId)
        loadingPrivateVaults.remove(vaultId)
        let droppedPhotos = scannedByVault.removeValue(forKey: vaultId) ?? []
        _data = PhotoPeople.excluding(_data, vaults: [vaultId], photoIdsToDrop: droppedPhotos)
        dataMutationGen &+= 1
        clearCaches()
        AvatarCache.clear()
        version += 1
    }

    func onLockAll() {
        stopScan()
        let toDrop = loadedPrivateVaults.union(Set((boundModel?.vaults.filter(\.isPrivate) ?? []).map(\.id)))
        var droppedPhotos = Set<String>()
        for vid in toDrop { droppedPhotos.formUnion(scannedByVault.removeValue(forKey: vid) ?? []) }
        loadedPrivateVaults.removeAll()
        loadingPrivateVaults.removeAll()
        if !toDrop.isEmpty {
            _data = PhotoPeople.excluding(_data, vaults: toDrop, photoIdsToDrop: droppedPhotos)
            dataMutationGen &+= 1
        }
        clearCaches()
        AvatarCache.clear()
        version += 1
    }

    func unload() {
        resetInMemoryState(accountId: "")
    }

    func forget(accountId: String) {
        if self.accountId == accountId { unload() }
        deleteStoredFiles(for: accountId)
    }

    func forgetVault(_ vaultId: String) {
        onVaultLocked(vaultId)
        guard !accountId.isEmpty else { return }
        let url = vaultStorageURL(for: accountId, vaultId: vaultId)
        let store = self.store
        enqueueStorage {
            await store.deleteFile(at: url)
        }
        persist()
    }

    private func enqueueStorage(_ work: @escaping @MainActor @Sendable () async -> Void) {
        let prev = storageTask
        storageTask = Task(priority: .utility) { @MainActor in
            await prev?.value
            await work()
        }
    }

    private func persist(model: AppModel? = nil) {
        version += 1
        guard !accountId.isEmpty else { return }
        let m = model ?? boundModel
        // A vault that is no longer private folds back into the open file, and its old vault file goes.
        let demoted = loadedPrivateVaults.filter { vid in m?.vault(vid)?.isPrivate == false }
        for vid in demoted {
            loadedPrivateVaults.remove(vid)
            scannedByVault.removeValue(forKey: vid)
            pendingDemotedURLs.insert(vaultStorageURL(for: accountId, vaultId: vid))
        }
        let demotedURLs = Array(pendingDemotedURLs)
        let gen = storageGen
        persistGen &+= 1
        let pGen = persistGen
        let snapshot = _data
        let openURL = openStorageURL(for: accountId)

        let privateVaults = Set((m?.vaults.filter(\.isPrivate) ?? []).map(\.id)).union(loadedPrivateVaults)
        let privateScanned = scannedByVault.filter { privateVaults.contains($0.key) }.values.reduce(into: Set<String>()) { $0.formUnion($1) }

        var privateSpecs: [PrivateVaultSpec] = []
        for vid in loadedPrivateVaults {
            let isEnc = m?.vault(vid)?.isEncrypted == true
            let key = isEnc ? m?.repo.keyring.key(vid) : nil
            if isEnc && key == nil { continue }
            privateSpecs.append(PrivateVaultSpec(url: vaultStorageURL(for: accountId, vaultId: vid), vaultId: vid, scanned: scannedByVault[vid], key: key))
        }

        let specs = privateSpecs
        let store = self.store
        enqueueStorage { [weak self] in
            // Skip superseded snapshots when a newer persist or reset has already been queued.
            guard let self, self.storageGen == gen, self.persistGen == pGen else { return }
            let openWrote = await store.writeSnapshot(
                snapshot: snapshot,
                openURL: openURL,
                privateVaults: privateVaults,
                privateScanned: privateScanned,
                demotedURLs: demotedURLs,
                privateSpecs: specs
            )
            if openWrote, !demotedURLs.isEmpty, self.storageGen == gen {
                for u in demotedURLs { self.pendingDemotedURLs.remove(u) }
            }
        }
    }

    func reset() {
        let acct = accountId
        resetInMemoryState(accountId: acct, preserveOpenPrivateVaults: true)
        deleteStoredFiles(for: acct)
    }

    func visiblePeople(allowed: Set<String>, includeHidden: Bool = false) -> [PersonSummary] {
        let v = version
        if visibleCacheVersion != v {
            visibleCacheVersion = v
            visibleCache.removeAll(keepingCapacity: true)
        }
        let key = VisibleCacheKey(allowed: allowed, includeHidden: includeHidden)
        if let hit = visibleCache[key] { return hit }
        let result = PhotoPeople.visiblePeople(_data, allowedVaults: allowed, includeHidden: includeHidden)
        visibleCache[key] = result
        return result
    }

    func peopleCount(in allowedVaults: Set<String>) -> Int {
        visiblePeople(allowed: allowedVaults, includeHidden: true).count
    }

    func peopleInPhoto(photoId: String, allowedVaults: Set<String>) -> [(face: DetectedFace, person: PersonRecord)] {
        let v = version
        if photoIndexVersion != v {
            photoIndexVersion = v
            var byPhoto: [String: [DetectedFace]] = [:]
            byPhoto.reserveCapacity(_data.faces.count)
            for f in _data.faces {
                byPhoto[f.photoId, default: []].append(f)
            }
            facesByPhoto = byPhoto
            peopleById = Dictionary(_data.people.map { ($0.id, $0) }, uniquingKeysWith: { _, last in last })
        }
        guard let faces = facesByPhoto[photoId] else { return [] }
        var out: [(face: DetectedFace, person: PersonRecord)] = []
        for f in faces where allowedVaults.contains(f.vaultId) {
            if let p = peopleById[f.personId] {
                out.append((f, p))
            }
        }
        return out
    }

    func scannedCount(in allowedVaults: Set<String>, model: AppModel) -> Int {
        let key = ScannedCountKey(version: version, indexVersion: model.indexVersion, allowed: allowedVaults)
        if let memo = scannedCountMemo, memo.key == key { return memo.value }
        let scannedSet = Set(_data.scanned)
        let count: Int
        if scannedSet.isEmpty {
            count = 0
        } else {
            var seen = Set<String>()
            for card in model.index.live where card.isEntry && !card.deleted && allowedVaults.contains(card.vaultId) {
                for page in [card.content] + card.morePages {
                    for pid in Doc.photoIds(page) where scannedSet.contains(pid) {
                        seen.insert(pid)
                    }
                }
            }
            count = seen.count
        }
        scannedCountMemo = (key, count)
        return count
    }

    func rename(personId: String, name: String) {
        _data = PhotoPeople.renamePerson(_data, personId: personId, name: name)
        dataMutationGen &+= 1
        persist()
    }

    func merge(sourceId: String, into targetId: String) {
        _data = PhotoPeople.mergePeople(_data, sourceId: sourceId, into: targetId)
        dataMutationGen &+= 1
        persist()
    }

    func detachFace(faceId: String) {
        _data = PhotoPeople.removeFaceFromPerson(_data, faceId: faceId)
        dataMutationGen &+= 1
        persist()
    }

    func toggleHide(personId: String) {
        _data = PhotoPeople.toggleHidePerson(_data, personId: personId)
        dataMutationGen &+= 1
        persist()
    }

    func stopScan() {
        activeScanId = nil
        scanTask?.cancel()
        scanTask = nil
        scanning = false
    }

    /// True when the vault is readable and, if private, its People file has finished loading.
    private func canScan(_ vaultId: String, model: AppModel) -> Bool {
        if model.lockedVaults.contains(vaultId) || model.vault(vaultId)?.isWithheld == true { return false }
        if model.vault(vaultId)?.isPrivate == true, !loadedPrivateVaults.contains(vaultId) { return false }
        return true
    }

    private func makeClusterState() async -> (state: PhotoPeople.ClusterState, mutGen: UInt64) {
        let snap = _data
        let mutGen = dataMutationGen
        let state = await runDetached(priority: .utility) {
            PhotoPeople.ClusterState(existing: snap)
        }
        return (state, mutGen)
    }

    private static let minScanSaveInterval: TimeInterval = 5.0
    private static let maxScanSaveInterval: TimeInterval = 60.0
    private static let facesPerSaveIntervalSecond: Double = 1000.0
    private static let versionBumpBatchSize = 5
    private static let versionBumpInterval: TimeInterval = 0.5

    private struct ScanTarget: Sendable {
        let photoId: String
        let displayId: String
        let vaultId: String
    }

    private enum ScanStepGuard {
        case proceed
        case skip
        case stop
    }

    private enum ClusterSyncResult {
        case unchanged
        case updated(PhotoPeople.ClusterState, UInt64)
        case skip
        case stop
    }

    private struct ScanProgressState {
        var lastSave = Date()
        var lastVersionBump = Date()
        var unbumped = 0
        var dirty = false
    }

    private func isScanActive(runId: UUID, accountId: String) -> Bool {
        !Task.isCancelled && activeScanId == runId && self.accountId == accountId
    }

    private func scanGuard(for vaultId: String, runId: UUID, accountId: String, model: AppModel) -> ScanStepGuard {
        guard isScanActive(runId: runId, accountId: accountId) else { return .stop }
        guard canScan(vaultId, model: model) else { return .skip }
        return .proceed
    }

    private func collectUnscannedTargets(model: AppModel) -> [ScanTarget] {
        let scannedSet = Set(_data.scanned)
        var targets: [ScanTarget] = []
        var seen = Set<String>()
        for card in model.index.live where card.isEntry && !card.deleted {
            guard canScan(card.vaultId, model: model) else { continue }
            for page in [card.content] + card.morePages {
                let facts = Doc.mediaFacts(page)
                for media in Doc.media(page) {
                    guard case .photo(let photoId) = media, facts[photoId]?.look != .sticker else { continue }
                    guard seen.insert(photoId).inserted, !scannedSet.contains(photoId) else { continue }
                    let displayId = Doc.displayPhotoId(photoId, facts: facts[photoId])
                    targets.append(ScanTarget(photoId: photoId, displayId: displayId, vaultId: card.vaultId))
                }
            }
        }
        return targets
    }

    private func detectFaces(for item: ScanTarget, model: AppModel) async -> [UnassignedFace]? {
        guard !Task.isCancelled else { return nil }
        guard let raw = await Attachments.shared.data(item.displayId, model: model), !Task.isCancelled else { return nil }
        return await runDetached(priority: .utility) { () -> [UnassignedFace]? in
            guard !Task.isCancelled else { return nil }
            return autoreleasepool {
                Self.detectFaces(in: raw, photoId: item.photoId, vaultId: item.vaultId)
            }
        }
    }

    private func syncClusterStateIfMutated(
        currentMutGen: UInt64,
        vaultId: String,
        runId: UUID,
        accountId: String,
        model: AppModel
    ) async -> ClusterSyncResult {
        guard currentMutGen != dataMutationGen else { return .unchanged }
        let rebuilt = await makeClusterState()
        switch scanGuard(for: vaultId, runId: runId, accountId: accountId, model: model) {
        case .stop: return .stop
        case .skip: return .skip
        case .proceed: break
        }
        if rebuilt.mutGen == dataMutationGen {
            return .updated(rebuilt.state, rebuilt.mutGen)
        }
        return .updated(PhotoPeople.ClusterState(existing: _data), dataMutationGen)
    }

    private func flushScanProgress(model: AppModel, progress: inout ScanProgressState) {
        progress.dirty = true
        progress.unbumped += 1
        let now = Date()
        let scaledInterval = Double(_data.faces.count) / Self.facesPerSaveIntervalSecond
        let saveInterval = min(Self.maxScanSaveInterval, max(Self.minScanSaveInterval, scaledInterval))
        if now.timeIntervalSince(progress.lastSave) >= saveInterval {
            persist(model: model)
            progress.lastSave = now
            progress.lastVersionBump = now
            progress.unbumped = 0
            progress.dirty = false
        } else if progress.unbumped >= Self.versionBumpBatchSize
                    || now.timeIntervalSince(progress.lastVersionBump) >= Self.versionBumpInterval {
            version += 1
            progress.lastVersionBump = now
            progress.unbumped = 0
        }
    }

    private func finishScan(runId: UUID, accountId: String, model: AppModel, progress: ScanProgressState) {
        if progress.dirty && self.accountId == accountId {
            persist(model: model)
        } else if progress.unbumped > 0 && self.accountId == accountId {
            version += 1
        }
        if activeScanId == runId {
            scanning = false
            scanTask = nil
            activeScanId = nil
        }
    }

    private func runScan(targets: [ScanTarget], runId: UUID, accountId: String, model: AppModel) async {
        var (cluster, clusterMutGen) = await makeClusterState()
        var progress = ScanProgressState()
        defer {
            finishScan(runId: runId, accountId: accountId, model: model, progress: progress)
        }

        for item in targets {
            switch await scanOne(
                item,
                cluster: &cluster,
                clusterMutGen: &clusterMutGen,
                progress: &progress,
                runId: runId,
                accountId: accountId,
                model: model
            ) {
            case .stop: return
            case .skip, .proceed: scanDone += 1
            }
        }

        if isScanActive(runId: runId, accountId: accountId) {
            model.say("Finished scanning photos for people.")
        }
    }

    /// Detects one photo's faces and assigns them to people; returns early on .stop or .skip.
    private func scanOne(
        _ item: ScanTarget,
        cluster: inout PhotoPeople.ClusterState,
        clusterMutGen: inout UInt64,
        progress: inout ScanProgressState,
        runId: UUID,
        accountId: String,
        model: AppModel
    ) async -> ScanStepGuard {
        let before = scanGuard(for: item.vaultId, runId: runId, accountId: accountId, model: model)
        guard case .proceed = before else { return before }

        let faces = await detectFaces(for: item, model: model)
        let after = scanGuard(for: item.vaultId, runId: runId, accountId: accountId, model: model)
        guard case .proceed = after else { return after }
        guard let faces else { return .skip }

        switch await syncClusterStateIfMutated(
            currentMutGen: clusterMutGen,
            vaultId: item.vaultId,
            runId: runId,
            accountId: accountId,
            model: model
        ) {
        case .stop: return .stop
        case .skip: return .skip
        case .unchanged: break
        case .updated(let state, let mutGen):
            cluster = state
            clusterMutGen = mutGen
        }

        if model.vault(item.vaultId)?.isPrivate == true {
            scannedByVault[item.vaultId, default: []].insert(item.photoId)
        }
        cluster.assign(into: &_data, faces: faces, photoId: item.photoId)
        flushScanProgress(model: model, progress: &progress)
        return .proceed
    }

    func scanPhotos(model: AppModel) {
        self.boundModel = model
        guard !scanning else { return }
        let targets = collectUnscannedTargets(model: model)
        guard !targets.isEmpty else {
            model.say("All unlocked photos have already been scanned for people.")
            return
        }

        let runId = UUID()
        activeScanId = runId
        scanning = true
        scanDone = 0
        scanTotal = targets.count
        let targetAccount = model.accountId

        scanTask = Task {
            await self.runScan(targets: targets, runId: runId, accountId: targetAccount, model: model)
        }
    }

    nonisolated static func detectFaces(in imageData: Data, photoId: String, vaultId: String) -> [UnassignedFace] {
        guard !Task.isCancelled else { return [] }
        guard let cg = Attachments.shrink(imageData, pixels: 1024), cg.width > 32, cg.height > 32 else { return [] }
        guard !Task.isCancelled else { return [] }
        let request = VNDetectFaceLandmarksRequest()
        let handler = VNImageRequestHandler(cgImage: cg, orientation: .up, options: [:])
        do {
            try handler.perform([request])
        } catch {
            return []
        }
        guard !Task.isCancelled, let results = request.results, !results.isEmpty else { return [] }

        let imgW = CGFloat(cg.width)
        let imgH = CGFloat(cg.height)
        var out: [UnassignedFace] = []

        for obs in results {
            if Task.isCancelled { return [] }
            guard obs.confidence >= 0.65 else { continue }
            let bb = obs.boundingBox
            guard bb.width >= 0.04, bb.height >= 0.04 else { continue }

            // Vision boundingBox is bottom-left normalized; convert to top-left normalized FaceBox.
            let normX = Double(bb.origin.x)
            let normY = Double(1.0 - bb.origin.y - bb.size.height)
            let normW = Double(bb.size.width)
            let normH = Double(bb.size.height)

            // Crop square avatar with 25% padding, clamped within image bounds so edge faces stay square.
            let padX = bb.size.width * 0.25
            let padY = bb.size.height * 0.25
            let cx = (bb.origin.x + bb.size.width / 2) * imgW
            let cy = (1.0 - (bb.origin.y + bb.size.height / 2)) * imgH
            let side = min(min(imgW, imgH), max((bb.size.width + padX * 2) * imgW, (bb.size.height + padY * 2) * imgH))
            let cropX = min(max(0, cx - side / 2), max(0, imgW - side))
            let cropY = min(max(0, cy - side / 2), max(0, imgH - side))
            let cropRect = CGRect(x: cropX, y: cropY, width: side, height: side).integral
            guard cropRect.width >= 16, cropRect.height >= 16, let faceCrop = cg.cropping(to: cropRect) else { continue }

            let avatar = makeAvatarDataURL(faceCrop) ?? ""
            let tightRect = CGRect(
                x: max(0, CGFloat(normX) * imgW),
                y: max(0, CGFloat(normY) * imgH),
                width: min(imgW, CGFloat(normW) * imgW),
                height: min(imgH, CGFloat(normH) * imgH)
            ).integral
            let descSource = (tightRect.width >= 16 && tightRect.height >= 16) ? (cg.cropping(to: tightRect) ?? faceCrop) : faceCrop
            let vec = extractDescriptor(crop: descSource, landmarks: obs.landmarks)
            let faceId = "face-\(UUID().uuidString.lowercased())"
            out.append(UnassignedFace(
                id: faceId,
                photoId: photoId,
                vaultId: vaultId,
                box: FaceBox(x: normX, y: normY, w: normW, h: normH),
                descriptor: PhotoPeople.encodeDescriptor(vec),
                avatar: avatar
            ))
        }
        return out
    }

    private nonisolated static func makeAvatarDataURL(_ crop: CGImage) -> String? {
        let size = 96
        let colorSpace = CGColorSpaceCreateDeviceRGB()
        guard let ctx = CGContext(
            data: nil, width: size, height: size, bitsPerComponent: 8, bytesPerRow: size * 4,
            space: colorSpace, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
        ) else { return nil }
        ctx.interpolationQuality = .high
        ctx.draw(crop, in: CGRect(x: 0, y: 0, width: size, height: size))
        guard let scaled = ctx.makeImage(), let jpeg = Attachments.jpeg(scaled, quality: 0.78) else { return nil }
        return "data:image/jpeg;base64,\(jpeg.base64EncodedString())"
    }

    private nonisolated static let descriptorCropSize = 32
    private nonisolated static let descriptorDimensions = 128
    private nonisolated static let luminanceStdFloor: Float = 0.05
    private nonisolated static let hogGrid = 4
    private nonisolated static let hogCellSize = 8
    private nonisolated static let hogBins = 6
    private nonisolated static let hogCellNormFloor: Float = 1e-4
    private nonisolated static let chromaGrid = 2
    private nonisolated static let chromaCellSize = 16
    private nonisolated static let chromaWeight: Float = 4.0
    private nonisolated static let minEyeDistance: CGFloat = 0.05
    private nonisolated static let descriptorNormFloor: Float = 1e-5

    private struct YCbCrRaster: Sendable {
        let luminance: [Float]
        let cb: [Float]
        let cr: [Float]
    }

    /// Deterministic L2-normalized 128-dim descriptor (96 HOG + 16 luminance + 8 Cb/Cr + 8 landmark ratios).
    private nonisolated static func extractDescriptor(crop: CGImage, landmarks: VNFaceLandmarks2D?) -> [Float] {
        let raster = rasterizeYCbCr(from: crop)
        var features = [Float]()
        features.reserveCapacity(descriptorDimensions)
        appendHOGFeatures(from: raster.luminance, into: &features)
        appendLuminanceMeans(from: raster.luminance, into: &features)
        appendChromaMeans(cb: raster.cb, cr: raster.cr, into: &features)
        features.append(contentsOf: landmarkGeometry(from: landmarks))
        return l2Normalized(features)
    }

    private nonisolated static func rasterizeYCbCr(from crop: CGImage) -> YCbCrRaster {
        let size = descriptorCropSize
        let pixelCount = size * size
        var rgba = [UInt8](repeating: 0, count: pixelCount * 4)
        let colorSpace = CGColorSpaceCreateDeviceRGB()
        rgba.withUnsafeMutableBytes { buf in
            if let ctx = CGContext(
                data: buf.baseAddress, width: size, height: size, bitsPerComponent: 8, bytesPerRow: size * 4,
                space: colorSpace, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
            ) {
                ctx.interpolationQuality = .medium
                ctx.draw(crop, in: CGRect(x: 0, y: 0, width: size, height: size))
            }
        }

        var luminance = [Float](repeating: 0, count: pixelCount)
        var cb = [Float](repeating: 0, count: pixelCount)
        var cr = [Float](repeating: 0, count: pixelCount)
        var meanLuminance: Float = 0
        for i in 0..<pixelCount {
            let r = Float(rgba[i * 4]) / 255.0
            let g = Float(rgba[i * 4 + 1]) / 255.0
            let b = Float(rgba[i * 4 + 2]) / 255.0
            let y = 0.299 * r + 0.587 * g + 0.114 * b
            luminance[i] = y
            cb[i] = -0.1687 * r - 0.3313 * g + 0.5 * b
            cr[i] = 0.5 * r - 0.4187 * g - 0.0813 * b
            meanLuminance += y
        }
        meanLuminance /= Float(pixelCount)
        var variance: Float = 0
        for y in luminance {
            let delta = y - meanLuminance
            variance += delta * delta
        }
        let stdDev = max(luminanceStdFloor, (variance / Float(pixelCount)).squareRoot())
        for i in 0..<luminance.count {
            luminance[i] = (luminance[i] - meanLuminance) / stdDev
        }
        return YCbCrRaster(luminance: luminance, cb: cb, cr: cr)
    }

    private nonisolated static func appendHOGFeatures(from luminance: [Float], into features: inout [Float]) {
        let size = descriptorCropSize
        for cellY in 0..<hogGrid {
            for cellX in 0..<hogGrid {
                var bins = [Float](repeating: 0, count: hogBins)
                for dy in 0..<hogCellSize {
                    let y = cellY * hogCellSize + dy
                    let yPrev = max(0, y - 1)
                    let yNext = min(size - 1, y + 1)
                    for dx in 0..<hogCellSize {
                        let x = cellX * hogCellSize + dx
                        let xPrev = max(0, x - 1)
                        let xNext = min(size - 1, x + 1)
                        let gx = luminance[y * size + xNext] - luminance[y * size + xPrev]
                        let gy = luminance[yNext * size + x] - luminance[yPrev * size + x]
                        let magnitude = (gx * gx + gy * gy).squareRoot()
                        var angle = atan2(gy, gx)
                        if angle < 0 { angle += .pi }
                        let binIndex = min(hogBins - 1, max(0, Int((angle / .pi) * Float(hogBins))))
                        bins[binIndex] += magnitude
                    }
                }
                let cellNorm = max(hogCellNormFloor, bins.reduce(0) { $0 + $1 * $1 }.squareRoot())
                for value in bins { features.append(value / cellNorm) }
            }
        }
    }

    private nonisolated static func appendLuminanceMeans(from luminance: [Float], into features: inout [Float]) {
        let size = descriptorCropSize
        let cellArea = Float(hogCellSize * hogCellSize)
        for cellY in 0..<hogGrid {
            for cellX in 0..<hogGrid {
                var sum: Float = 0
                for dy in 0..<hogCellSize {
                    for dx in 0..<hogCellSize {
                        sum += luminance[(cellY * hogCellSize + dy) * size + (cellX * hogCellSize + dx)]
                    }
                }
                features.append(sum / cellArea)
            }
        }
    }

    private nonisolated static func appendChromaMeans(cb: [Float], cr: [Float], into features: inout [Float]) {
        let size = descriptorCropSize
        let cellArea = Float(chromaCellSize * chromaCellSize)
        for cellY in 0..<chromaGrid {
            for cellX in 0..<chromaGrid {
                var sumCb: Float = 0
                var sumCr: Float = 0
                for dy in 0..<chromaCellSize {
                    for dx in 0..<chromaCellSize {
                        let idx = (cellY * chromaCellSize + dy) * size + (cellX * chromaCellSize + dx)
                        sumCb += cb[idx]
                        sumCr += cr[idx]
                    }
                }
                features.append((sumCb / cellArea) * chromaWeight)
                features.append((sumCr / cellArea) * chromaWeight)
            }
        }
    }

    private nonisolated static func landmarkCenter(_ region: VNFaceLandmarkRegion2D?) -> CGPoint? {
        guard let points = region?.normalizedPoints, !points.isEmpty else { return nil }
        var sumX: CGFloat = 0
        var sumY: CGFloat = 0
        for point in points {
            sumX += point.x
            sumY += point.y
        }
        return CGPoint(x: sumX / CGFloat(points.count), y: sumY / CGFloat(points.count))
    }

    private nonisolated static func landmarkGeometry(from landmarks: VNFaceLandmarks2D?) -> [Float] {
        let leftEye = landmarkCenter(landmarks?.leftEye) ?? CGPoint(x: 0.32, y: 0.62)
        let rightEye = landmarkCenter(landmarks?.rightEye) ?? CGPoint(x: 0.68, y: 0.62)
        let nose = landmarkCenter(landmarks?.nose) ?? CGPoint(x: 0.50, y: 0.45)
        let mouth = landmarkCenter(landmarks?.outerLips) ?? CGPoint(x: 0.50, y: 0.25)
        let eyeDistance = max(minEyeDistance, hypot(rightEye.x - leftEye.x, rightEye.y - leftEye.y))
        let midEye = CGPoint(x: (leftEye.x + rightEye.x) / 2, y: (leftEye.y + rightEye.y) / 2)
        return [
            Float(eyeDistance),
            Float(hypot(nose.x - midEye.x, nose.y - midEye.y) / eyeDistance),
            Float(hypot(mouth.x - midEye.x, mouth.y - midEye.y) / eyeDistance),
            Float(hypot(mouth.x - nose.x, mouth.y - nose.y) / eyeDistance),
            Float((nose.x - midEye.x) / eyeDistance),
            Float((mouth.x - midEye.x) / eyeDistance),
            Float(leftEye.y - nose.y),
            Float(rightEye.y - nose.y),
        ]
    }

    private nonisolated static func l2Normalized(_ vector: [Float]) -> [Float] {
        let norm = max(descriptorNormFloor, vector.reduce(0) { $0 + $1 * $1 }.squareRoot())
        return vector.map { $0 / norm }
    }
}

extension AppModel {
    /// Vaults whose cards can be read now: not locked and not withheld. People only shows faces from these.
    var readableVaultIds: Set<String> {
        let locked = lockedVaults
        return Set(vaults.filter { !locked.contains($0.id) && !$0.isWithheld }.map(\.id))
    }
}

@MainActor
private enum AvatarCache {
    private static let cache: NSCache<NSString, PlatformImage> = {
        let c = NSCache<NSString, PlatformImage>()
        c.countLimit = 250
        return c
    }()
    private(set) static var generation: UInt64 = 0

    static func cached(for dataURL: String) -> PlatformImage? {
        guard !dataURL.isEmpty else { return nil }
        return cache.object(forKey: dataURL as NSString)
    }

    static func store(_ image: PlatformImage, for dataURL: String) {
        guard !dataURL.isEmpty else { return }
        cache.setObject(image, forKey: dataURL as NSString)
    }

    static func makePlatformImage(_ cg: CGImage) -> PlatformImage {
        #if os(macOS)
        PlatformImage(cgImage: cg, size: NSSize(width: cg.width, height: cg.height))
        #else
        PlatformImage(cgImage: cg)
        #endif
    }

    nonisolated static func decodeCGImage(from dataURL: String) -> CGImage? {
        guard let bytes = Doc.decodeDataImage(dataURL),
              let source = CGImageSourceCreateWithData(bytes as CFData, nil) else { return nil }
        let options: [CFString: Any] = [kCGImageSourceShouldCacheImmediately: true]
        return CGImageSourceCreateImageAtIndex(source, 0, options as CFDictionary)
    }

    static func clear() {
        generation &+= 1
        cache.removeAllObjects()
    }
}

struct FaceAvatarView: View {
    let dataURL: String
    let size: CGFloat
    @State private var loaded: (url: String, image: PlatformImage)?

    var body: some View {
        let img = AvatarCache.cached(for: dataURL) ?? (loaded?.url == dataURL ? loaded?.image : nil)
        Group {
            if let img {
                Image(platform: img)
                    .resizable()
                    .scaledToFill()
            } else {
                Circle()
                    .fill(Theme.sunken)
                    .overlay(Image(systemName: "person.fill").foregroundStyle(Theme.muted))
            }
        }
        .frame(width: size, height: size)
        .clipShape(Circle())
        .task(id: dataURL) {
            guard !dataURL.isEmpty else {
                loaded = nil
                return
            }
            if let hit = AvatarCache.cached(for: dataURL) {
                loaded = (dataURL, hit)
                return
            }
            loaded = nil
            let gen = AvatarCache.generation
            let url = dataURL
            let cg = await runDetached(priority: .utility) { () -> CGImage? in
                guard !Task.isCancelled else { return nil }
                return AvatarCache.decodeCGImage(from: url)
            }
            guard !Task.isCancelled, AvatarCache.generation == gen, let cg else { return }
            let img = AvatarCache.makePlatformImage(cg)
            AvatarCache.store(img, for: url)
            loaded = (url, img)
        }
    }
}

struct PeopleStripView: View {
    @Environment(AppModel.self) private var model
    let people: [PersonSummary]
    var hiddenPeople: [PersonSummary] = []
    @Binding var selectedPersonId: String?
    @State private var renaming: PersonSummary?
    @State private var renameText = ""
    @State private var merging: PersonSummary?
    @State private var showHidden = false

    private var shownPeople: [PersonSummary] {
        showHidden ? (people + hiddenPeople) : people
    }

    var body: some View {
        let shown = shownPeople
        VStack(alignment: .leading, spacing: 6) {
            headerRow
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 12) {
                    ForEach(shown) { person in
                        personChip(person, canMerge: shown.count > 1)
                    }
                }
                .padding(.vertical, 2)
            }
        }
        .sheet(item: $renaming) { person in
            renameSheet(for: person)
        }
        .sheet(item: $merging) { source in
            mergeSheet(for: source)
        }
    }

    private var headerRow: some View {
        HStack {
            Text("People").font(.caption.weight(.semibold)).foregroundStyle(Theme.muted)
            if selectedPersonId != nil {
                Button("Show all") { selectedPersonId = nil }
                    .buttonStyle(.plain)
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(Theme.accent)
            }
            Spacer()
            if !hiddenPeople.isEmpty {
                Button(showHidden ? "Hide hidden" : "Hidden (\(hiddenPeople.count))") {
                    showHidden.toggle()
                }
                .buttonStyle(.plain)
                .font(.caption)
                .foregroundStyle(Theme.muted)
            }
        }
    }

    private func personChip(_ person: PersonSummary, canMerge: Bool) -> some View {
        let selected = selectedPersonId == person.id
        return Button {
            selectedPersonId = selected ? nil : person.id
        } label: {
            VStack(spacing: 4) {
                FaceAvatarView(dataURL: person.avatar, size: 54)
                    .opacity(person.hidden ? 0.5 : 1)
                    .overlay(Circle().stroke(selected ? Theme.accent : Theme.line, lineWidth: selected ? 3 : 1))
                Text(person.name.isEmpty ? "Add name" : person.name)
                    .font(.caption2.weight(selected ? .semibold : .regular))
                    .foregroundStyle(person.name.isEmpty ? Theme.muted : Theme.text)
                    .lineLimit(1)
                    .frame(width: 62)
            }
        }
        .buttonStyle(.plain)
        .contextMenu {
            personContextMenu(for: person, canMerge: canMerge)
        }
    }

    @ViewBuilder
    private func personContextMenu(for person: PersonSummary, canMerge: Bool) -> some View {
        Button {
            renameText = person.name
            renaming = person
        } label: { Label("Rename…", systemImage: "pencil") }
        if canMerge {
            Button { merging = person } label: { Label("Merge with…", systemImage: "person.2") }
        }
        if person.hidden {
            Button {
                model.people.toggleHide(personId: person.id)
            } label: { Label("Unhide", systemImage: "eye") }
        } else {
            Button(role: .destructive) {
                if selectedPersonId == person.id { selectedPersonId = nil }
                model.people.toggleHide(personId: person.id)
            } label: { Label("Hide", systemImage: "eye.slash") }
        }
    }

    private func renameSheet(for person: PersonSummary) -> some View {
        NavigationStack {
            Form {
                Section {
                    TextField("Person's name", text: $renameText)
                }
            }
            .formStyle(.grouped)
            .navigationTitle("Name person")
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { renaming = nil } }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Save") {
                        model.people.rename(personId: person.id, name: renameText)
                        renaming = nil
                    }
                }
            }
        }
        #if os(macOS)
        .frame(minWidth: 340, minHeight: 160)
        #endif
    }

    private func mergeSheet(for source: PersonSummary) -> some View {
        NavigationStack {
            List {
                ForEach(people.filter { $0.id != source.id }) { target in
                    Button {
                        if selectedPersonId == source.id { selectedPersonId = target.id }
                        model.people.merge(sourceId: source.id, into: target.id)
                        merging = nil
                    } label: {
                        HStack(spacing: 10) {
                            FaceAvatarView(dataURL: target.avatar, size: 36)
                            VStack(alignment: .leading) {
                                Text(target.name.isEmpty ? "Unnamed person" : target.name).foregroundStyle(Theme.text)
                                Text("\(target.photoIds.count) \(target.photoIds.count == 1 ? "photo" : "photos")").font(.caption).foregroundStyle(Theme.muted)
                            }
                        }
                    }
                    .buttonStyle(.plain)
                }
            }
            .navigationTitle("Merge with…")
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { merging = nil } }
            }
        }
        #if os(macOS)
        .frame(minWidth: 360, minHeight: 320)
        #endif
    }
}
