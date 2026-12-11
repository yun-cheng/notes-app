import CoreImage
import Foundation
import NotesKit
import Observation

#if os(macOS)
import AppKit
#else
import UIKit
#endif

/// Account-scoped local link state for a single live Telegram chat.
struct TelegramLinkedChat: Codable, Sendable, Hashable, Identifiable {
    var id: String { chatId }
    var chatId: String
    var vaultId: String
    var peerType: String // "user" | "chat" | "channel"
    var peerId: Int64
    var accessHash: Int64
    var name: String
    /// `"all"` ("Everything") or `"scroll"` ("As I scroll").
    var mode: String
    var complete: Bool
    var oldestId: Int32
    var newestId: Int32
    var unlinked: Bool
}

/// Manages live Telegram MTProto connection, QR/phone/2FA auth, background backfill,
/// 4-way on-screen-first media downloads, live updates, and local write-back.
@MainActor
@Observable
final class TelegramLiveService {
    enum ConnectionState: Equatable {
        case disconnected
        case connecting
        case connected(userId: Int64, name: String)
        case needs2FA
        case error(String)
    }

    private struct PersistedState: Codable {
        var session: TelegramSessionState
        var linked: [TelegramLinkedChat]
    }

    private(set) var accountId: String = ""
    private(set) var state: ConnectionState = .disconnected
    private(set) var session = TelegramSessionState()
    private(set) var linked: [TelegramLinkedChat] = []
    private(set) var dialogs: [TelegramLiveChat] = []
    private(set) var loadingDialogs = false
    private(set) var qrTokenURL: String?
    private(set) var qrImage: PlatformImage?
    private(set) var activeDownloads: Int = 0
    private(set) var syncingChatIds: Set<String> = []
    private(set) var loadingEarlierVaultIds: Set<String> = []

    @ObservationIgnored private var client: TelegramMtProtoClient?
    @ObservationIgnored private weak var boundModel: AppModel?
    @ObservationIgnored private var qrPollTask: Task<Void, Never>?
    @ObservationIgnored private var backfillTasks: [String: Task<Void, Never>] = [:]
    @ObservationIgnored private var downloadWorkers: [Task<Void, Never>] = []
    @ObservationIgnored private var comingQueues: [String: ComingChatQueue] = [:]
    @ObservationIgnored private var mediaRefsByKey: [String: LiveMediaRef] = [:]
    @ObservationIgnored private var busyFiles: Set<String> = []
    @ObservationIgnored private var screenWant: TelegramFileOrder.Want?
    @ObservationIgnored private var writeBackEchoKeys: Set<String> = []

    var isConfigured: Bool { AppBuild.telegramKeys != nil }

    var isConnected: Bool {
        if case .connected = state { return true }
        return false
    }

    var connectedName: String? {
        if case .connected(_, let name) = state { return name }
        return session.displayName
    }

    var connectedUserId: Int64? {
        if case .connected(let uid, _) = state { return uid }
        return session.userId
    }

    func linkedChat(forVault vaultId: String) -> TelegramLinkedChat? {
        linked.first { $0.vaultId == vaultId }
    }

    func linkedChat(forChatId chatId: String) -> TelegramLinkedChat? {
        linked.first { $0.chatId == chatId }
    }

    // MARK: - Account Lifecycle & Local Persistence

    func load(accountId: String, model: AppModel) {
        if self.accountId == accountId && self.boundModel === model { return }
        stopTasks()
        self.accountId = accountId
        self.boundModel = model
        self.dialogs = []
        self.qrTokenURL = nil
        self.qrImage = nil
        self.state = .disconnected

        guard !accountId.isEmpty else {
            self.session = TelegramSessionState()
            self.linked = []
            return
        }
        if let data = try? Data(contentsOf: storeURL(for: accountId)),
           let decoded = try? JSONDecoder().decode(PersistedState.self, from: data) {
            self.session = decoded.session
            self.linked = decoded.linked
            if decoded.session.authKeyBase64 != nil, decoded.session.userId != nil {
                Task { await reconnectIfPossible() }
            }
        } else {
            self.session = TelegramSessionState()
            self.linked = []
        }
    }

    private func storeURL(for accountId: String) -> URL {
        let safe = accountId.replacingOccurrences(of: "/", with: "_")
        return AppBuild.folder.appending(path: "telegram-live-\(safe).json")
    }

    private func persist() {
        guard !accountId.isEmpty else { return }
        let payload = PersistedState(session: session, linked: linked)
        if let data = try? JSONEncoder().encode(payload) {
            try? data.write(to: storeURL(for: accountId), options: .atomic)
        }
    }

    private func stopTasks() {
        qrPollTask?.cancel()
        qrPollTask = nil
        for t in backfillTasks.values { t.cancel() }
        backfillTasks.removeAll()
        for t in downloadWorkers { t.cancel() }
        downloadWorkers.removeAll()
        comingQueues.removeAll()
        mediaRefsByKey.removeAll()
        busyFiles.removeAll()
        let old = client
        client = nil
        if let old { Task { await old.close() } }
    }

    private func ensureClient() async throws -> TelegramMtProtoClient {
        if let existing = client { return existing }
        guard let keys = AppBuild.telegramKeys else {
            throw NSError(domain: "TelegramLive", code: 1, userInfo: [NSLocalizedDescriptionKey: "Telegram API keys are not set in this build."])
        }
        #if os(macOS)
        let device = "Mac"
        let sys = "macOS"
        #else
        let device = "iPhone"
        let sys = "iOS"
        #endif
        let c = TelegramMtProtoClient(
            apiId: keys.id,
            apiHash: keys.hash,
            deviceModel: device,
            systemVersion: sys,
            appVersion: AppBuild.version.isEmpty ? "1.0" : AppBuild.version
        )
        await c.restoreSession(session)
        await c.setCallbacks(
            onSessionChanged: { [weak self] snap in
                await MainActor.run {
                    guard let self else { return }
                    self.session.dcId = snap.dcId
                    self.session.authKeyBase64 = snap.authKeyBase64
                    self.session.serverSalt = snap.serverSalt
                    self.session.timeOffset = snap.timeOffset
                    self.persist()
                }
            },
            onUpdate: { [weak self] update in
                await MainActor.run {
                    guard let self else { return }
                    Task { await self.handleIncomingUpdate(update) }
                }
            }
        )
        self.client = c
        return c
    }

    func reconnectIfPossible() async {
        guard isConfigured, session.authKeyBase64 != nil else { return }
        state = .connecting
        do {
            let c = try await ensureClient()
            try await c.connect()
            if let me = try await c.getSelf() {
                finishAuth(user: me)
            } else {
                state = .disconnected
            }
        } catch {
            state = .error(error.localizedDescription)
        }
    }

    private func finishAuth(user: TelegramLiveUser) {
        session.userId = user.id
        session.displayName = user.displayName
        session.phone = user.phone
        persist()
        state = .connected(userId: user.id, name: user.displayName)
        qrPollTask?.cancel()
        qrPollTask = nil
        qrTokenURL = nil
        qrImage = nil
        startBackgroundSyncForLinked()
    }

    // MARK: - Auth: QR Code

    func startQRLogin() {
        qrPollTask?.cancel()
        qrTokenURL = nil
        qrImage = nil
        state = .connecting
        qrPollTask = Task {
            do {
                let c = try await ensureClient()
                try await c.connect()
                while !Task.isCancelled {
                    let res = try await c.exportLoginToken()
                    switch res.name {
                    case "auth.loginToken":
                        if let token = res.bytes("token") {
                            let b64 = token.base64EncodedString()
                                .replacingOccurrences(of: "+", with: "-")
                                .replacingOccurrences(of: "/", with: "_")
                                .replacingOccurrences(of: "=", with: "")
                            let url = "tg://login?token=\(b64)"
                            qrTokenURL = url
                            qrImage = Self.makeQRImage(url)
                        }
                        try await Task.sleep(for: .seconds(3))
                    case "auth.loginTokenMigrateTo":
                        if let dc = res.int("dc_id"), let token = res.bytes("token") {
                            let imported = try await c.importLoginToken(dc: Int(dc), token: token)
                            if imported.name == "auth.loginTokenSuccess", let me = try await c.getSelf() {
                                finishAuth(user: me)
                                return
                            }
                        }
                    case "auth.loginTokenSuccess":
                        if let me = try await c.getSelf() {
                            finishAuth(user: me)
                            return
                        }
                    default:
                        try await Task.sleep(for: .seconds(3))
                    }
                }
            } catch let rpc as TelegramRpcError where rpc.rpcMessage == "SESSION_PASSWORD_NEEDED" {
                state = .needs2FA
            } catch is CancellationError {
                return
            } catch {
                state = .error(error.localizedDescription)
            }
        }
    }

    func stopQRLogin() {
        qrPollTask?.cancel()
        qrPollTask = nil
    }

    private static func makeQRImage(_ text: String) -> PlatformImage? {
        guard let filter = CIFilter(name: "CIQRCodeGenerator") else { return nil }
        filter.setValue(Data(text.utf8), forKey: "inputMessage")
        filter.setValue("M", forKey: "inputCorrectionLevel")
        guard let output = filter.outputImage else { return nil }
        let scaled = output.transformed(by: CGAffineTransform(scaleX: 8, y: 8))
        let ctx = CIContext()
        guard let cg = ctx.createCGImage(scaled, from: scaled.extent) else { return nil }
        #if os(macOS)
        return NSImage(cgImage: cg, size: NSSize(width: scaled.extent.width, height: scaled.extent.height))
        #else
        return UIImage(cgImage: cg)
        #endif
    }

    // MARK: - Auth: Phone + Code + 2FA

    func sendPhoneCode(phone: String) async throws -> String {
        let c = try await ensureClient()
        try await c.connect()
        let res = try await c.sendCode(phone: phone)
        guard let hash = res.str("phone_code_hash") else {
            throw NSError(domain: "TelegramLive", code: 2, userInfo: [NSLocalizedDescriptionKey: "Telegram did not return a verification hash."])
        }
        return hash
    }

    func verifyPhoneCode(phone: String, phoneCodeHash: String, code: String) async throws {
        let c = try await ensureClient()
        do {
            _ = try await c.signIn(phone: phone, phoneCodeHash: phoneCodeHash, code: code)
            if let me = try await c.getSelf() {
                finishAuth(user: me)
            }
        } catch let rpc as TelegramRpcError where rpc.rpcMessage == "SESSION_PASSWORD_NEEDED" {
            state = .needs2FA
            throw rpc
        }
    }

    func verifyPassword(_ password: String) async throws {
        let c = try await ensureClient()
        _ = try await c.checkPassword(password)
        if let me = try await c.getSelf() {
            finishAuth(user: me)
        }
    }

    func signOut() async {
        let c = client
        stopTasks()
        if let c { await c.logOut() }
        session = TelegramSessionState()
        dialogs = []
        state = .disconnected
        persist()
        boundModel?.say("Signed out of Telegram")
    }

    // MARK: - Dialogs & Linking

    func loadDialogs() async {
        guard let uid = connectedUserId else { return }
        loadingDialogs = true
        defer { loadingDialogs = false }
        do {
            let c = try await ensureClient()
            dialogs = try await c.getDialogs(selfId: uid)
        } catch {
            boundModel?.say("Couldn't load Telegram chats: \(error.localizedDescription)")
        }
    }

    func linkChats(_ picks: [(chat: TelegramLiveChat, mode: String)], model: AppModel) async {
        guard !picks.isEmpty, let uid = connectedUserId else { return }
        self.boundModel = model
        var linkedVaultIds: [String] = []

        for (chat, mode) in picks {
            let vaultId: String
            if let existing = model.vaults.first(where: { $0.chat?.telegram?.chat == chat.chatId }) {
                vaultId = existing.id
            } else {
                let meta = Vault.TelegramMeta(
                    chat: chat.chatId,
                    me: "user\(uid)",
                    saved: chat.type == "saved_messages" ? true : nil,
                    personal: (chat.type == "personal_chat" || chat.type == "bot_chat") ? true : nil
                )
                let changes = VaultChanges(name: chat.name, chat: .some(Vault.ChatSettings(telegram: meta)))
                guard let created = try? await model.repo.createVaultLocal(ownerId: model.accountId, changes: changes) else { continue }
                vaultId = created.id
                await model.refresh()
            }
            linkedVaultIds.append(vaultId)

            if let idx = linked.firstIndex(where: { $0.chatId == chat.chatId }) {
                linked[idx].vaultId = vaultId
                linked[idx].peerType = chat.peerType
                linked[idx].peerId = chat.peerId
                linked[idx].accessHash = chat.accessHash
                linked[idx].name = chat.name
                linked[idx].mode = mode
                linked[idx].unlinked = false
                if mode == "all" { linked[idx].complete = false }
            } else {
                linked.append(TelegramLinkedChat(
                    chatId: chat.chatId,
                    vaultId: vaultId,
                    peerType: chat.peerType,
                    peerId: chat.peerId,
                    accessHash: chat.accessHash,
                    name: chat.name,
                    mode: mode,
                    complete: false,
                    oldestId: 0,
                    newestId: 0,
                    unlinked: false
                ))
            }
        }

        if !linkedVaultIds.isEmpty {
            let updatedFolders = ChatFolder.withTelegramFolder(model.chatFolders, adding: linkedVaultIds)
            if updatedFolders != model.chatFolders {
                model.saveChatFolders(updatedFolders)
            }
        }
        persist()
        model.sync?.schedule(after: 0)
        startBackgroundSyncForLinked()
        model.say("Linked \(picks.count) Telegram \(picks.count == 1 ? "chat" : "chats")")
    }

    func unlink(chatId: String) {
        if let idx = linked.firstIndex(where: { $0.chatId == chatId }) {
            linked[idx].unlinked = true
        }
        backfillTasks[chatId]?.cancel()
        backfillTasks.removeValue(forKey: chatId)
        comingQueues.removeValue(forKey: chatId)
        persist()
    }

    func unlinkVault(_ vaultId: String) {
        for item in linked where item.vaultId == vaultId {
            backfillTasks[item.chatId]?.cancel()
            backfillTasks.removeValue(forKey: item.chatId)
            comingQueues.removeValue(forKey: item.chatId)
        }
        linked.removeAll { $0.vaultId == vaultId }
        persist()
    }

    func linkAgain(chatId: String, mode: String) {
        guard let idx = linked.firstIndex(where: { $0.chatId == chatId }) else { return }
        linked[idx].unlinked = false
        linked[idx].mode = mode
        if mode == "all" { linked[idx].complete = false }
        persist()
        startBackgroundSyncForLinked()
    }

    func setMode(chatId: String, mode: String) {
        guard let idx = linked.firstIndex(where: { $0.chatId == chatId }) else { return }
        linked[idx].mode = mode
        if mode == "all" && !linked[idx].unlinked {
            linked[idx].complete = false
            startBackfill(for: linked[idx])
        } else {
            backfillTasks[chatId]?.cancel()
            backfillTasks.removeValue(forKey: chatId)
        }
        persist()
    }

    // MARK: - History Sync ("Everything" & "As I scroll")

    private func startBackgroundSyncForLinked() {
        guard isConnected else { return }
        for item in linked where !item.unlinked {
            startBackfill(for: item)
        }
    }

    private func startBackfill(for item: TelegramLinkedChat) {
        backfillTasks[item.chatId]?.cancel()
        backfillTasks[item.chatId] = Task { [weak self] in
            guard let self else { return }
            self.syncingChatIds.insert(item.chatId)
            defer { self.syncingChatIds.remove(item.chatId) }

            // Always fetch newest 50 first to catch up.
            _ = await self.fetchPage(chatId: item.chatId, offsetId: 0, limit: 50)

            // If mode == "all", continue paging backward until history ends.
            while !Task.isCancelled {
                guard let current = self.linkedChat(forChatId: item.chatId),
                      !current.unlinked,
                      current.mode == "all",
                      !current.complete,
                      current.oldestId > 0 else { break }
                let count = await self.fetchPage(chatId: item.chatId, offsetId: current.oldestId, limit: 50)
                if count < 50 {
                    if let idx = self.linked.firstIndex(where: { $0.chatId == item.chatId }) {
                        self.linked[idx].complete = true
                        self.persist()
                    }
                    break
                }
                try? await Task.sleep(for: .milliseconds(350))
            }
        }
    }

    func loadEarlierIfNeeded(vaultId: String) {
        guard isConnected,
              let item = linkedChat(forVault: vaultId),
              !item.unlinked,
              !item.complete,
              item.oldestId > 0,
              !loadingEarlierVaultIds.contains(vaultId) else { return }
        loadingEarlierVaultIds.insert(vaultId)
        Task {
            defer { loadingEarlierVaultIds.remove(vaultId) }
            let count = await fetchPage(chatId: item.chatId, offsetId: item.oldestId, limit: 50)
            if count < 50, let idx = linked.firstIndex(where: { $0.chatId == item.chatId }) {
                linked[idx].complete = true
                persist()
            }
        }
    }

    @discardableResult
    private func fetchPage(chatId: String, offsetId: Int32, limit: Int32) async -> Int {
        guard let item = linkedChat(forChatId: chatId), !item.unlinked, let model = boundModel else { return 0 }
        do {
            let c = try await ensureClient()
            let (tlMsgs, names) = try await c.getHistory(
                peerType: item.peerType, peerId: item.peerId, accessHash: item.accessHash,
                offsetId: offsetId, limit: limit
            )
            if tlMsgs.isEmpty { return 0 }
            let ids = tlMsgs.compactMap { $0.int("id") }
            if let minId = ids.min(), let maxId = ids.max(),
               let idx = linked.firstIndex(where: { $0.chatId == chatId }) {
                if linked[idx].oldestId == 0 || minId < linked[idx].oldestId { linked[idx].oldestId = minId }
                if maxId > linked[idx].newestId { linked[idx].newestId = maxId }
                persist()
            }
            await ingest(tlMessages: tlMsgs, names: names, item: item, model: model)
            return tlMsgs.count
        } catch {
            return 0
        }
    }

    // MARK: - Ingesting TL Messages into Notes Cards

    private func ingest(
        tlMessages: [TlObject],
        names: TelegramLiveMapper.PeerNames,
        item: TelegramLinkedChat,
        model: AppModel
    ) async {
        guard let selfUid = connectedUserId else { return }
        let accountAuthor = model.account.map { CardAuthor(id: $0.id, name: $0.name, picture: $0.picture) }
            ?? CardAuthor(id: model.accountId, name: "You")
        let meStr = "user\(selfUid)"

        var rawList: [[String: JSONValue]] = []
        var refsByMsgId: [Int64: LiveMediaRef] = [:]
        for tl in tlMessages {
            if let mapped = TelegramLiveMapper.mapMessage(
                tl, chatId: item.chatId, peerType: item.peerType, peerId: item.peerId, names: names
            ) {
                rawList.append(mapped.raw)
                if let ref = mapped.mediaRef, let mid = mapped.raw["id"]?.intValue {
                    refsByMsgId[mid] = ref
                }
            }
        }
        guard !rawList.isEmpty else { return }

        let tempChat = TelegramImport.Chat(id: item.chatId, name: item.name, type: "personal_chat", messages: rawList)
        let parsed = TelegramImport.messages(from: tempChat, me: meStr, account: accountAuthor)
        var addedAny = false
        var newComingIds: [Int64] = []

        for msg in parsed {
            let cardId = TelegramImport.cardId(vaultId: item.vaultId, chatId: item.chatId, messageId: msg.id)
            if (try? await model.repo.isKept(cardId)) == true { continue }

            var blocks: [JSONValue] = []
            var coming: TelegramComing? = nil
            if let med = msg.media, let ref = refsByMsgId[msg.id] {
                let key = TelegramFileOrder.fileKey(chatId: item.chatId, msgId: msg.id)
                mediaRefsByKey[key] = ref
                coming = TelegramComing(
                    kind: med.kind.rawValue,
                    width: med.width,
                    height: med.height,
                    thumb: med.thumb
                )
                blocks.append([
                    "type": "paragraph",
                    "content": [["type": "text", "text": .string("📎 \(med.name) (in Telegram)")]],
                ])
                newComingIds.append(msg.id)
            }
            blocks.append(contentsOf: msg.content)
            if blocks.isEmpty { continue }

            var extra: [String: JSONValue] = [
                "author": msg.author.json,
                "telegram": TelegramSource(chat: item.chatId, id: msg.id, coming: coming).json,
            ]
            if let album = msg.album { extra["batch"] = .string("tg-\(item.chatId)-\(album)") }
            if msg.service { extra["service"] = msg.pins != nil ? .string("pinned") : .bool(true) }
            if let replyId = msg.replyTo {
                let targetId = TelegramImport.cardId(vaultId: item.vaultId, chatId: item.chatId, messageId: replyId)
                extra["replyTo"] = CardReply(id: targetId).json
            }
            if let fwd = msg.forwardedFrom { extra["forwardedFrom"] = .string(fwd) }
            if let edited = msg.editedAt { extra["editedAt"] = .int(edited) }
            if let loc = msg.location { extra["location"] = loc.json }
            if let rx = msg.reactions, !rx.isEmpty {
                extra["reactions"] = .object(rx.mapValues { .array($0.map(JSONValue.string)) })
            }

            if (try? await model.repo.createNote(
                id: cardId, title: "",
                content: ["type": "doc", "content": .array(blocks)],
                vaultId: item.vaultId, createdAt: msg.at, extra: extra, group: nil
            )) != nil {
                addedAny = true
            }
        }

        if !newComingIds.isEmpty {
            var q = comingQueues[item.chatId] ?? ComingChatQueue(
                chatId: item.chatId, peerType: item.peerType, peerId: item.peerId,
                accessHash: item.accessHash, name: item.name, vaultId: item.vaultId, ids: []
            )
            let merged = Set(q.ids).union(newComingIds)
            q.ids = Array(merged).sorted(by: >)
            comingQueues[item.chatId] = q
            ensureDownloadWorkers()
        }

        if addedAny {
            await model.refresh()
            model.sync?.schedule(after: 1.5)
        }
    }

    // MARK: - 4-Way On-Screen-First Media Downloader

    func reportOnScreen(chatId: String, msgId: Int64) {
        let now = Int64(Date().timeIntervalSince1970 * 1000)
        var ids = (screenWant?.chatId == chatId ? screenWant?.ids : nil) ?? []
        ids.removeAll { $0 == msgId }
        ids.insert(msgId, at: 0)
        if ids.count > 24 { ids = Array(ids.prefix(24)) }
        screenWant = TelegramFileOrder.Want(chatId: chatId, ids: ids, at: now)
        ensureDownloadWorkers()
    }

    private func ensureDownloadWorkers() {
        downloadWorkers.removeAll { $0.isCancelled }
        guard isConnected, !comingQueues.isEmpty else { return }
        while downloadWorkers.count < TelegramFileOrder.downloadsAtOnce {
            let worker = Task<Void, Never> { [weak self] in
                guard let self else { return }
                await self.downloadLoop()
            }
            downloadWorkers.append(worker)
        }
    }

    private func downloadLoop() async {
        while !Task.isCancelled {
            let now = Int64(Date().timeIntervalSince1970 * 1000)
            guard let pick = TelegramFileOrder.nextFiles(
                coming: comingQueues, want: screenWant, now: now, busy: busyFiles
            ), let msgId = pick.ids.first else {
                break
            }
            let key = TelegramFileOrder.fileKey(chatId: pick.chatId, msgId: msgId)
            busyFiles.insert(key)
            activeDownloads = busyFiles.count
            defer {
                busyFiles.remove(key)
                activeDownloads = busyFiles.count
            }
            await downloadComingMedia(chatId: pick.chatId, msgId: msgId)
            if var q = comingQueues[pick.chatId] {
                q.ids.removeAll { $0 == msgId }
                if q.ids.isEmpty { comingQueues.removeValue(forKey: pick.chatId) } else { comingQueues[pick.chatId] = q }
            }
        }
    }

    private func downloadComingMedia(chatId: String, msgId: Int64) async {
        guard let model = boundModel, let item = linkedChat(forChatId: chatId), !item.unlinked else { return }
        let key = TelegramFileOrder.fileKey(chatId: chatId, msgId: msgId)
        guard let ref = mediaRefsByKey[key] else { return }
        let cardId = TelegramImport.cardId(vaultId: item.vaultId, chatId: chatId, messageId: msgId)
        guard let card = model.index.byId[cardId], let coming = card.telegram?.coming else {
            mediaRefsByKey.removeValue(forKey: key)
            return
        }
        do {
            let c = try await ensureClient()
            let bytes = try await c.downloadFile(dcId: ref.dcId, location: ref.location)
            let fileName = ref.path.split(separator: "/").last.map(String.init) ?? "file"
            let mime = TelegramImport.mimeOf(fileName)
            let node: JSONValue
            switch coming.kind {
            case "photo":
                node = try await Attachments.shared.addPhoto(bytes, vaultId: item.vaultId, model: model, fileName: fileName, keepOriginal: false)
            case "video":
                node = try await Attachments.shared.addVideo(bytes, name: fileName, mime: mime, vaultId: item.vaultId, model: model)
            case "voice":
                node = try await Attachments.shared.addFile(bytes, name: fileName, mime: mime, vaultId: item.vaultId, model: model, extra: ["voice": .bool(true)])
            default:
                node = try await Attachments.shared.addFile(bytes, name: fileName, mime: mime, vaultId: item.vaultId, model: model)
            }
            mediaRefsByKey.removeValue(forKey: key)
            _ = try? await model.repo.update(cardId, auto: true) { card in
                var blocks = card.content["content"]?.arrayValue ?? []
                blocks.removeAll { block in
                    block["type"]?.stringValue == "paragraph" &&
                    Doc.plainText(["type": "doc", "content": [block]]).wholeMatch(of: TelegramToText.standInPattern) != nil
                }
                blocks.insert(node, at: 0)
                card.content = ["type": "doc", "content": .array(blocks)]
                card.media = coming.kind
                if var src = card.telegram {
                    src.coming = nil
                    card.telegram = src
                }
            }
            await model.refresh()
            model.sync?.schedule(after: 1.5)
        } catch {
            // Keep placeholder if download fails or file reference expires; will retry next sync.
        }
    }

    // MARK: - Live Incoming Updates

    private func handleIncomingUpdate(_ tl: TlObject) async {
        guard let model = boundModel else { return }
        switch tl.name {
        case "updates", "updatesCombined":
            let names = TelegramMtProtoClient.extractNames(from: tl)
            for u in tl.objects("updates") {
                await processSingleUpdate(u, names: names, model: model)
            }
        case "updateShort":
            if let u = tl.obj("update") {
                await processSingleUpdate(u, names: TelegramLiveMapper.PeerNames(), model: model)
            }
        case "updateShortMessage":
            guard let uid = tl.long("user_id"), let item = linkedChat(forChatId: String(uid)), !item.unlinked else { return }
            _ = await fetchPage(chatId: item.chatId, offsetId: 0, limit: 10)
        case "updateShortChatMessage":
            guard let cid = tl.long("chat_id"), let item = linkedChat(forChatId: String(cid)), !item.unlinked else { return }
            _ = await fetchPage(chatId: item.chatId, offsetId: 0, limit: 10)
        default:
            break
        }
    }

    private func processSingleUpdate(_ u: TlObject, names: TelegramLiveMapper.PeerNames, model: AppModel) async {
        switch u.name {
        case "updateNewMessage", "updateNewChannelMessage":
            guard let msg = u.obj("message"), let peer = msg.obj("peer_id"),
                  let chatId = Self.chatId(from: peer),
                  let item = linkedChat(forChatId: chatId), !item.unlinked else { return }
            await ingest(tlMessages: [msg], names: names, item: item, model: model)
        case "updateEditMessage", "updateEditChannelMessage":
            guard let msg = u.obj("message"), let peer = msg.obj("peer_id"),
                  let chatId = Self.chatId(from: peer),
                  let item = linkedChat(forChatId: chatId), !item.unlinked,
                  let msgId = msg.int("id").map(Int64.init),
                  let mapped = TelegramLiveMapper.mapMessage(msg, chatId: chatId, peerType: item.peerType, peerId: item.peerId, names: names) else { return }
            let cardId = TelegramImport.cardId(vaultId: item.vaultId, chatId: chatId, messageId: msgId)
            let newText = msg.str("message") ?? ""
            let newBlocks = TelegramImport.textBlocks(text: mapped.raw["text"], entities: mapped.raw["text_entities"])
            let editAt = msg.int("edit_date").map { Int64($0) * 1000 }
            _ = try? await model.repo.update(cardId, auto: true) { card in
                if !newBlocks.isEmpty || !newText.isEmpty {
                    card.content = ["type": "doc", "content": .array(newBlocks)]
                }
                if let editAt { card.editedAt = editAt }
            }
            await model.refresh()
        case "updateMessageReactions":
            guard let peer = u.obj("peer"),
                  let chatId = Self.chatId(from: peer),
                  let item = linkedChat(forChatId: chatId), !item.unlinked,
                  let msgId = u.int("msg_id").map(Int64.init),
                  let reactionsObj = u.obj("reactions") else { return }
            let cardId = TelegramImport.cardId(vaultId: item.vaultId, chatId: chatId, messageId: msgId)
            var next: [String: [String]] = [:]
            for r in reactionsObj.objects("results") {
                let reac = r.obj("reaction")
                let emoji: String? = reac?.name == "reactionEmoji" ? reac?.str("emoticon") : (reac?.name == "reactionPaid" ? "⭐" : nil)
                guard let emoji else { continue }
                let count = Int(r.int("count") ?? 1)
                var by: [String] = []
                if r.bool("chosen_order") || r.int("chosen_order") != nil {
                    by.append(model.accountId)
                }
                while by.count < count { by.append("telegram:someone-\(by.count)") }
                next[emoji] = by
            }
            let updatedReactions = next
            _ = try? await model.repo.update(cardId, auto: true) { card in
                card.setReactions(updatedReactions)
            }
            await model.refresh()
        case "updateDeleteMessages", "updateDeleteChannelMessages":
            let ids = u.list("messages").compactMap(\.intValue).map(Int64.init)
            guard !ids.isEmpty else { return }
            let targetItems: [TelegramLinkedChat]
            if let cid = u.long("channel_id") {
                targetItems = linked.filter { $0.chatId == String(cid) && !$0.unlinked }
            } else {
                targetItems = linked.filter { !$0.unlinked }
            }
            for item in targetItems {
                for mid in ids {
                    let cid = TelegramImport.cardId(vaultId: item.vaultId, chatId: item.chatId, messageId: mid)
                    if model.index.byId[cid] != nil {
                        _ = try? await model.repo.setDeleted(cid, true)
                    }
                }
            }
            await model.refresh()
        default:
            break
        }
    }

    private static func chatId(from peer: TlObject) -> String? {
        switch peer.name {
        case "peerUser": return peer.long("user_id").map(String.init)
        case "peerChat": return peer.long("chat_id").map(String.init)
        case "peerChannel": return peer.long("channel_id").map(String.init)
        default: return nil
        }
    }

    // MARK: - Write-Back to Telegram

    func syncLocalSend(cardId: String, model: AppModel) {
        guard isConnected,
              let card = model.index.byId[cardId],
              card.telegram == nil,
              !card.isService,
              let item = linkedChat(forVault: card.vaultId),
              !item.unlinked else { return }
        let tgText = TelegramToText.fromCard(card)
        guard !tgText.text.isEmpty else { return }
        let replyMsgId: Int32? = card.replyTo.flatMap { r in
            model.index.byId[r.id]?.telegram.map { Int32($0.id) }
        }
        let randId = TelegramToText.randomId(card.id)
        let key = "send:\(card.id)"
        guard writeBackEchoKeys.insert(key).inserted else { return }
        Task {
            defer { writeBackEchoKeys.remove(key) }
            do {
                let c = try await ensureClient()
                if let sentId = try await c.sendMessage(
                    peerType: item.peerType, peerId: item.peerId, accessHash: item.accessHash,
                    text: tgText.text, entities: tgText.entities, replyToMsgId: replyMsgId, randomId: randId
                ) {
                    _ = try? await model.repo.update(card.id, auto: true) { c in
                        c.telegram = TelegramSource(chat: item.chatId, id: sentId)
                    }
                    await model.refresh()
                }
            } catch {
                // Non-fatal: stays in Notes even if Telegram send fails offline.
            }
        }
    }

    func syncLocalEdit(cardId: String, model: AppModel) {
        guard isConnected,
              let card = model.index.byId[cardId],
              let tg = card.telegram,
              let item = linkedChat(forVault: card.vaultId),
              !item.unlinked,
              card.author?.id == model.accountId else { return }
        let tgText = TelegramToText.fromCard(card)
        guard !tgText.text.isEmpty else { return }
        Task {
            do {
                let c = try await ensureClient()
                try await c.editMessage(
                    peerType: item.peerType, peerId: item.peerId, accessHash: item.accessHash,
                    msgId: Int32(tg.id), text: tgText.text, entities: tgText.entities
                )
            } catch {}
        }
    }

    func syncLocalReaction(cardId: String, model: AppModel) {
        guard isConnected,
              let card = model.index.byId[cardId],
              let tg = card.telegram,
              let item = linkedChat(forVault: card.vaultId),
              !item.unlinked else { return }
        let mine = TelegramToText.myReactions(card.reactions, me: model.accountId)
        Task {
            do {
                let c = try await ensureClient()
                try await c.sendReaction(
                    peerType: item.peerType, peerId: item.peerId, accessHash: item.accessHash,
                    msgId: Int32(tg.id), emojis: mine
                )
            } catch {}
        }
    }

    func deleteForEveryone(card: Card, model: AppModel) async {
        guard isConnected,
              let tg = card.telegram,
              let item = linkedChat(forVault: card.vaultId),
              !item.unlinked else { return }
        do {
            let c = try await ensureClient()
            try await c.deleteMessages(
                peerType: item.peerType, peerId: item.peerId, accessHash: item.accessHash,
                ids: [Int32(tg.id)], revoke: true
            )
            model.trash([card.id])
            model.say("Deleted for everyone on Telegram")
        } catch {
            model.say("Couldn't delete on Telegram: \(error.localizedDescription)")
        }
    }
}
