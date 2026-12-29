import Foundation

/// What happened in a shared space, as returned by `GET /api/vaults/:id/events`.
public struct SpaceEvent: Codable, Sendable, Hashable, Identifiable {
    public struct Person: Codable, Sendable, Hashable {
        public var id: String?
        public var name: String
        public init(id: String? = nil, name: String) {
            self.id = id
            self.name = name
        }
    }

    public var id: String
    public var at: Int64
    public var kind: ServiceKind
    public var actor: Person
    public var who: Person?
    public var name: String?

    public init(id: String, at: Int64, kind: ServiceKind, actor: Person, who: Person? = nil, name: String? = nil) {
        self.id = id
        self.at = at
        self.kind = kind
        self.actor = actor
        self.who = who
        self.name = name
    }
}

/// Sharing, comments and history on the server, as the web app's `http.ts`.
public struct VaultPeople: Codable, Sendable, Hashable {
    public struct Member: Codable, Sendable, Hashable, Identifiable {
        public var user_id: String
        public var name: String
        public var email: String
        public var role: Vault.Role
        /// Whether they've locked the vault with a PIN of their own.
        public var locked: Bool
        /// In an encrypted vault: the public key they asked for its key with, and whether the owner let them in.
        public var key: Key?
        /// Profile photo URL / custom avatar (omitted for anonymous members).
        public var picture: String? = nil
        public var anonymous: Bool? = nil
        public var isYou: Bool? = nil
        public var id: String { user_id }
    }
    public struct Key: Codable, Sendable, Hashable {
        public var `public`: String
        public var given: Bool
    }
    public struct Invite: Codable, Sendable, Hashable {
        public var email: String
        public var role: Vault.Role
    }
    public var members: [Member]
    public var invites: [Invite]
    public init(members: [Member], invites: [Invite]) {
        self.members = members
        self.invites = invites
    }
}

/// An active shareable invite link for joining a space (`/join/<token>`).
public struct VaultInviteLink: Codable, Sendable, Equatable, Identifiable {
    public var token: String
    public var role: Vault.Role
    public var allowAnonymous: Bool
    public var createdAt: Int64
    public var expiresAt: Int64?
    public var maxUses: Int?
    public var uses: Int
    public var createdByName: String
    public var id: String { token }

    public init(
        token: String,
        role: Vault.Role = .editor,
        allowAnonymous: Bool = false,
        createdAt: Int64 = 0,
        expiresAt: Int64? = nil,
        maxUses: Int? = nil,
        uses: Int = 0,
        createdByName: String = ""
    ) {
        self.token = token
        self.role = role
        self.allowAnonymous = allowAnonymous
        self.createdAt = createdAt
        self.expiresAt = expiresAt
        self.maxUses = maxUses
        self.uses = uses
        self.createdByName = createdByName
    }
}

/// Public preview of a space invite link before accepting it (`GET /api/join/:token`).
public struct InviteLinkPreview: Codable, Sendable, Equatable {
    public var vaultName: String
    public var inviterName: String
    public var role: Vault.Role
    public var allowAnonymous: Bool
    public var suggestedAlias: String?
    public var encrypted: Bool
    public var membersNeedPin: Bool
    public var membersCount: Int
    public var expiresAt: Int64?
    public var remainingUses: Int?

    public init(
        vaultName: String,
        inviterName: String,
        role: Vault.Role = .editor,
        allowAnonymous: Bool = false,
        suggestedAlias: String? = nil,
        encrypted: Bool = false,
        membersNeedPin: Bool = false,
        membersCount: Int = 1,
        expiresAt: Int64? = nil,
        remainingUses: Int? = nil
    ) {
        self.vaultName = vaultName
        self.inviterName = inviterName
        self.role = role
        self.allowAnonymous = allowAnonymous
        self.suggestedAlias = suggestedAlias
        self.encrypted = encrypted
        self.membersNeedPin = membersNeedPin
        self.membersCount = membersCount
        self.expiresAt = expiresAt
        self.remainingUses = remainingUses
    }
}

/// Result of accepting a space invite link (`POST /api/join/:token`).
public struct JoinInviteResult: Codable, Sendable, Equatable {
    public var vaultId: String
    public var vaultName: String
    public var role: Vault.Role
    public var alreadyMember: Bool
    public var anonymous: Bool?
    public var alias: String?
    public var aliasId: String?
    public var encrypted: Bool
    public var membersNeedPin: Bool

    public init(
        vaultId: String,
        vaultName: String,
        role: Vault.Role = .editor,
        alreadyMember: Bool = false,
        anonymous: Bool? = nil,
        alias: String? = nil,
        aliasId: String? = nil,
        encrypted: Bool = false,
        membersNeedPin: Bool = false
    ) {
        self.vaultId = vaultId
        self.vaultName = vaultName
        self.role = role
        self.alreadyMember = alreadyMember
        self.anonymous = anonymous
        self.alias = alias
        self.aliasId = aliasId
        self.encrypted = encrypted
        self.membersNeedPin = membersNeedPin
    }
}

public struct CardShares: Codable, Sendable, Hashable {
    public struct Person: Codable, Sendable, Hashable, Identifiable {
        public var user_id: String
        public var name: String
        public var email: String
        public var role: SharedCard.Role
        public var id: String { user_id }
    }
    public struct Invite: Codable, Sendable, Hashable {
        public var email: String
        public var role: SharedCard.Role
    }
    public struct VaultShare: Codable, Sendable, Hashable {
        public var vault_id: String
        public var name: String
        public var role: SharedCard.Role
        public var members: Int
    }
    public struct Link: Codable, Sendable, Hashable {
        public var token: String
        public var created_at: Int64
        public var expires_at: Int64?
    }
    public var people: [Person]
    public var invites: [Invite]
    public var vaults: [VaultShare]
    public var links: [Link]
}

public struct CardComment: Codable, Sendable, Hashable, Identifiable {
    public var id: String
    public var author_id: String
    public var author: String
    public var body: String
    public var created_at: Int64
    public var resolved_at: Int64?
}

public struct VersionInfo: Codable, Sendable, Hashable, Identifiable {
    public var id: Int64
    public var started_at: Int64
    public var saved_at: Int64
    public var author: String?
    public var via: String?
}

public struct VersionResponse: Codable, Sendable, Hashable {
    public var id: Int64
    public var started_at: Int64
    public var saved_at: Int64
    public var author: String?
    public var via: String?
    public var payload: String
}

/// What a vault's settings change: its name, this account's PIN, whether it's hidden, AI access, encryption.
public struct VaultChanges: Codable, Sendable, Equatable {
    public var id: String?
    public var name: String?
    public var pin: JSONValue??
    public var hidden: Bool?
    public var ai_access: Vault.AIAccessSetting?
    public var cloud_translate: Bool?
    public var photo_ocr: Bool?
    public var encryption: JSONValue??
    public var members_need_pin: Bool?
    public var notify: VaultNotify??
    public var chat: Vault.ChatSettings??
    public var pinned_at: Int64??
    public var archived_at: Int64??
    public var locked_display: Vault.LockedDisplay??

    public init(id: String? = nil, name: String? = nil, pin: JSONValue?? = nil, hidden: Bool? = nil, ai_access: Vault.AIAccessSetting? = nil, cloud_translate: Bool? = nil, photo_ocr: Bool? = nil, encryption: JSONValue?? = nil, members_need_pin: Bool? = nil, notify: VaultNotify?? = nil, chat: Vault.ChatSettings?? = nil, pinned_at: Int64?? = nil, archived_at: Int64?? = nil, locked_display: Vault.LockedDisplay?? = nil) {
        self.id = id
        self.name = name
        self.pin = pin
        self.hidden = hidden
        self.ai_access = ai_access
        self.cloud_translate = cloud_translate
        self.photo_ocr = photo_ocr
        self.encryption = encryption
        self.members_need_pin = members_need_pin
        self.notify = notify
        self.chat = chat
        self.pinned_at = pinned_at
        self.archived_at = archived_at
        self.locked_display = locked_display
    }

    enum Keys: String, CodingKey { case id, name, pin, hidden, ai_access, cloud_translate, photo_ocr, encryption, members_need_pin, notify, chat, pinned_at, archived_at, locked_display }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Keys.self)
        id = try c.decodeIfPresent(String.self, forKey: .id)
        name = try c.decodeIfPresent(String.self, forKey: .name)
        if c.contains(.pin) {
            let v = try c.decode(JSONValue.self, forKey: .pin)
            pin = .some(v == .null ? nil : v)
        } else { pin = nil }
        hidden = try c.decodeIfPresent(Bool.self, forKey: .hidden)
        ai_access = try c.decodeIfPresent(Vault.AIAccessSetting.self, forKey: .ai_access)
        cloud_translate = try c.decodeIfPresent(Bool.self, forKey: .cloud_translate)
        photo_ocr = try c.decodeIfPresent(Bool.self, forKey: .photo_ocr)
        if c.contains(.encryption) {
            let v = try c.decode(JSONValue.self, forKey: .encryption)
            encryption = .some(v == .null ? nil : v)
        } else { encryption = nil }
        members_need_pin = try c.decodeIfPresent(Bool.self, forKey: .members_need_pin)
        if c.contains(.notify) {
            notify = .some(try c.decodeIfPresent(VaultNotify.self, forKey: .notify))
        } else { notify = nil }
        if c.contains(.chat) {
            chat = .some(try c.decodeIfPresent(Vault.ChatSettings.self, forKey: .chat))
        } else { chat = nil }
        if c.contains(.pinned_at) {
            pinned_at = .some(try c.decodeIfPresent(Int64.self, forKey: .pinned_at))
        } else { pinned_at = nil }
        if c.contains(.archived_at) {
            archived_at = .some(try c.decodeIfPresent(Int64.self, forKey: .archived_at))
        } else { archived_at = nil }
        if c.contains(.locked_display) {
            locked_display = .some(try c.decodeIfPresent(Vault.LockedDisplay.self, forKey: .locked_display))
        } else { locked_display = nil }
    }

    /// A field left nil is left out; one set to `.some(nil)` is sent as null, to clear it.
    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: Keys.self)
        try c.encodeIfPresent(id, forKey: .id)
        try c.encodeIfPresent(name, forKey: .name)
        if let pin { try c.encode(pin ?? .null, forKey: .pin) }
        try c.encodeIfPresent(hidden, forKey: .hidden)
        try c.encodeIfPresent(ai_access, forKey: .ai_access)
        try c.encodeIfPresent(cloud_translate, forKey: .cloud_translate)
        try c.encodeIfPresent(photo_ocr, forKey: .photo_ocr)
        if let encryption { try c.encode(encryption ?? .null, forKey: .encryption) }
        try c.encodeIfPresent(members_need_pin, forKey: .members_need_pin)
        if let notify {
            if let value = notify { try c.encode(value, forKey: .notify) } else { try c.encodeNil(forKey: .notify) }
        }
        if let chat {
            if let value = chat { try c.encode(value, forKey: .chat) } else { try c.encodeNil(forKey: .chat) }
        }
        if let pinned_at {
            if let value = pinned_at { try c.encode(value, forKey: .pinned_at) } else { try c.encodeNil(forKey: .pinned_at) }
        }
        if let archived_at {
            if let value = archived_at { try c.encode(value, forKey: .archived_at) } else { try c.encodeNil(forKey: .archived_at) }
        }
        if let locked_display {
            if let value = locked_display { try c.encode(value, forKey: .locked_display) } else { try c.encodeNil(forKey: .locked_display) }
        }
    }

    /// Merges newer changes on top of earlier ones.
    public func merging(_ other: VaultChanges) -> VaultChanges {
        VaultChanges(
            id: other.id ?? id,
            name: other.name ?? name,
            pin: other.pin != nil ? other.pin : pin,
            hidden: other.hidden ?? hidden,
            ai_access: other.ai_access ?? ai_access,
            cloud_translate: other.cloud_translate ?? cloud_translate,
            photo_ocr: other.photo_ocr ?? photo_ocr,
            encryption: other.encryption != nil ? other.encryption : encryption,
            members_need_pin: other.members_need_pin ?? members_need_pin,
            notify: other.notify != nil ? other.notify : notify,
            chat: other.chat != nil ? other.chat : chat,
            pinned_at: other.pinned_at != nil ? other.pinned_at : pinned_at,
            archived_at: other.archived_at != nil ? other.archived_at : archived_at,
            locked_display: other.locked_display != nil ? other.locked_display : locked_display
        )
    }
}

extension ServerAPI {
    static func part(_ s: String) -> String { s.addingPercentEncoding(withAllowedCharacters: .alphanumerics.union(CharacterSet(charactersIn: "-._~"))) ?? s }
    static func card(_ id: String) -> String { "/cards/\(part(id))" }
    static func vault(_ id: String) -> String { "/vaults/\(part(id))" }

    // Vaults

    public func createVault(_ changes: VaultChanges) async throws -> Vault { try await json(Vault.self, "/vaults", method: "POST", body: changes) }
    public func updateVault(_ id: String, _ changes: VaultChanges) async throws -> Vault { try await json(Vault.self, Self.vault(id), method: "PATCH", body: changes) }

    public struct StartAiSessionBody: Encodable, Sendable {
        public var access: Vault.AIAccess
        public var minutes: Int
        /// Adds `minutes` to the time left of a running session (at most an hour from now) instead of starting over.
        public var extend: Bool?
        public init(access: Vault.AIAccess, minutes: Int, extend: Bool? = nil) {
            self.access = access
            self.minutes = minutes
            self.extend = extend
        }
    }

    /// Opens a timed AI session on an owner's non-encrypted space for `minutes` (5, 15, or 30), or with `extend` adds
    /// them to the time left of the running one.
    public func startAiSession(_ id: String, access: Vault.AIAccess, minutes: Int, extend: Bool = false) async throws -> Vault {
        try await json(Vault.self, "\(Self.vault(id))/ai-session", method: "POST", body: StartAiSessionBody(access: access, minutes: minutes, extend: extend ? true : nil))
    }

    /// Ends a space's timed AI session now.
    public func revokeAiSession(_ id: String) async throws -> Vault {
        try await json(Vault.self, "\(Self.vault(id))/ai-session", method: "DELETE")
    }

    public struct DecryptedCardPayload: Encodable, Sendable {
        public var id: String
        public var payload: String
        public var updated_at: Int64
        public var seq: Int64?

        public init(id: String, payload: String, updated_at: Int64, seq: Int64? = nil) {
            self.id = id
            self.payload = payload
            self.updated_at = updated_at
            self.seq = seq
        }
    }

    /// Uploads plaintext payloads for an encrypted vault before turning encryption off (`POST /vaults/:id/decrypt-cards`),
    /// chunked at 200 records per request to match the server limit.
    public func decryptVaultCards(_ id: String, records: [DecryptedCardPayload]) async throws {
        struct Body: Encodable { let records: [DecryptedCardPayload] }
        struct Res: Decodable { let count: Int? }
        guard !records.isEmpty else { return }
        var start = 0
        while start < records.count {
            let end = min(start + 200, records.count)
            _ = try await json(Res.self, Self.vault(id) + "/decrypt-cards", method: "POST", body: Body(records: Array(records[start..<end])))
            start = end
        }
    }
    /// Deletes a space for everyone in it (owner only), and optionally its photos and files from the owner's Google Drive.
    @discardableResult
    public func deleteVault(_ id: String, fromDrive: Bool = false) async throws -> Int {
        struct Res: Decodable { let deleted: Bool?; let files: Int? }
        let query = fromDrive ? "?files=1" : ""
        return try await json(Res.self, Self.vault(id) + query, method: "DELETE").files ?? 0
    }
    /// Space lifecycle events (`GET /api/vaults/:id/events`) for centered chat system lines.
    public func spaceEvents(_ id: String) async throws -> [SpaceEvent] {
        struct Res: Decodable { let events: [SpaceEvent] }
        return try await json(Res.self, Self.vault(id) + "/events").events
    }
    public func syncCreateVault(_ changes: VaultChanges) async throws -> Vault? { try await createVault(changes) }
    public func syncUpdateVault(_ id: String, _ changes: VaultChanges) async throws -> Vault? { try await updateVault(id, changes) }
    public func syncSetAiDefaultAccess(_ access: Vault.AIAccess) async throws -> [Vault]? { try await setAiDefaultAccess(access).vaults }
    public func saveChatFolders(_ folders: [ChatFolder]) async throws -> [ChatFolder] {
        struct Body: Encodable { let folders: [ChatFolder] }
        struct Res: Decodable { let folders: [ChatFolder] }
        return try await json(Res.self, "/chat-folders", method: "PUT", body: Body(folders: folders)).folders
    }
    public func syncSaveChatFolders(_ folders: [ChatFolder]) async throws -> [ChatFolder]? { try await saveChatFolders(folders) }
    public func vaultPeople(_ id: String) async throws -> VaultPeople { try await json(VaultPeople.self, Self.vault(id) + "/members") }

    public func addMember(_ vaultId: String, email: String, role: Vault.Role) async throws -> VaultPeople {
        struct Body: Encodable { let email: String; let role: Vault.Role }
        return try await json(VaultPeople.self, Self.vault(vaultId) + "/members", method: "POST", body: Body(email: email, role: role))
    }

    public func removeMember(_ vaultId: String, userId: String) async throws {
        let (_, status) = try await send(Self.vault(vaultId) + "/members/" + Self.part(userId), method: "DELETE")
        guard (200..<300).contains(status) else { throw APIError.status(status) }
    }

    public func cancelInvite(_ vaultId: String, email: String) async throws -> VaultPeople {
        try await json(VaultPeople.self, Self.vault(vaultId) + "/invites/" + Self.part(email), method: "DELETE")
    }

    /// The owner lets someone into an encrypted vault, with its key sealed to the public key they asked with.
    public func giveVaultKey(_ vaultId: String, userId: String, publicKey: String, grant: String) async throws -> VaultPeople {
        struct Body: Encodable { let `public`: String; let grant: String }
        return try await json(VaultPeople.self, Self.vault(vaultId) + "/members/" + Self.part(userId) + "/key", method: "PUT", body: Body(public: publicKey, grant: grant))
    }

    // Sharing a card

    public func shares(_ cardId: String) async throws -> CardShares { try await json(CardShares.self, Self.card(cardId) + "/shares") }

    public func share(_ cardId: String, email: String? = nil, vaultId: String? = nil, role: SharedCard.Role) async throws -> CardShares {
        struct Body: Encodable { let email: String?; let vault_id: String?; let role: SharedCard.Role }
        return try await json(CardShares.self, Self.card(cardId) + "/shares", method: "POST", body: Body(email: email, vault_id: vaultId, role: role))
    }

    /// `type` is `user`, `vault` or `invite`.
    public func unshare(_ cardId: String, type: String, target: String) async throws -> CardShares {
        try await json(CardShares.self, Self.card(cardId) + "/shares/\(type)/" + Self.part(target), method: "DELETE")
    }

    public func createLink(_ cardId: String, expiresInDays: Int?) async throws -> CardShares {
        struct Body: Encodable { let expires_in_days: Int? }
        return try await json(CardShares.self, Self.card(cardId) + "/links", method: "POST", body: Body(expires_in_days: expiresInDays))
    }

    public func deleteLink(_ cardId: String, token: String) async throws -> CardShares {
        try await json(CardShares.self, Self.card(cardId) + "/links/" + Self.part(token), method: "DELETE")
    }

    public func publicLink(_ token: String) -> URL { site.appending(path: "s/\(token)") }

    // Comments

    struct Comments: Decodable { let comments: [CardComment] }

    public func comments(_ cardId: String) async throws -> [CardComment] { try await json(Comments.self, Self.card(cardId) + "/comments").comments }

    public func addComment(_ cardId: String, body: String) async throws -> [CardComment] {
        struct Body: Encodable { let body: String }
        return try await json(Comments.self, Self.card(cardId) + "/comments", method: "POST", body: Body(body: body)).comments
    }

    public func resolveComment(_ cardId: String, id: String, resolved: Bool) async throws -> [CardComment] {
        struct Body: Encodable { let resolved: Bool }
        return try await json(Comments.self, Self.card(cardId) + "/comments/" + Self.part(id), method: "PATCH", body: Body(resolved: resolved)).comments
    }

    public func deleteComment(_ cardId: String, id: String) async throws -> [CardComment] {
        try await json(Comments.self, Self.card(cardId) + "/comments/" + Self.part(id), method: "DELETE").comments
    }

    // History

    public func versions(_ cardId: String) async throws -> [VersionInfo] {
        struct R: Decodable { let versions: [VersionInfo] }
        return try await json(R.self, Self.card(cardId) + "/versions").versions
    }

    public func version(_ cardId: String, _ versionId: Int64) async throws -> VersionResponse {
        try await json(VersionResponse.self, Self.card(cardId) + "/versions/\(versionId)")
    }

    /// Closes the card's newest version, so a restore shows up as its own entry.
    public func sealVersions(_ cardId: String) async throws {
        _ = try await send(Self.card(cardId) + "/versions/seal", method: "POST", body: [String: String]())
    }
}

/// What a link's page says about itself, for a preview card. Only `url` is certain.
public struct LinkPreview: Codable, Sendable, Hashable {
    public var url: String
    public var title: String?
    public var description: String?
    /// An https image address from the page.
    public var image: String?
    public var site: String?
}

extension ServerAPI {
    /// The server reads the page's Open Graph tags, as the web app's `fetchLinkPreview`.
    public func unfurl(_ url: String) async throws -> LinkPreview {
        if ShortMediaLink.isHostedURL(url) || ShortMediaLink.isDestructiveURL(url) {
            return LinkPreview(url: url, title: nil, description: nil, image: nil, site: nil)
        }
        struct Body: Encodable { let url: String }
        return try await json(LinkPreview.self, "/unfurl", method: "POST", body: Body(url: url))
    }
}

/// A photo or file as the server keeps it.
public struct StoredAttachment: Codable, Sendable, Hashable, Identifiable {
    public var id: String
    public var vault_id: String
    public var mime: String
    public var size: Int64
    public var name: String?
    public var width: Double?
    public var height: Double?
    public var duration: Double?
    public var created_at: Int64
    /// When it was found in no entry, and so went to the Trash.
    public var trashed_at: Int64?
    /// The entry it was last in, to put it back there.
    public var trashed_from: String?
    /// 1 when it's sealed with its vault's key.
    public var sealed: Int?

    public var isSealed: Bool { (sealed ?? 0) != 0 }
    /// A file, as against a photo: it has a name, or isn't a picture.
    public var isFile: Bool { name != nil || !mime.hasPrefix("image/") }
    public static let trashDays = 30

    /// Days left before it's deleted for good.
    public func daysLeft(now: Int64) -> Int {
        guard let at = trashed_at else { return Self.trashDays }
        return max(0, Int((Double(at + Int64(Self.trashDays) * 86_400_000 - now) / 86_400_000).rounded(.up)))
    }
}

/// Which photos and files go to the Trash, come back from it, or go for good, as the web app's `planSweep`.
public enum AttachmentSweep {
    public struct Holder: Codable, Sendable, Hashable {
        public var card: String
        public var name: String?
    }

    public struct Plan: Sendable {
        public var trash: [ServerAPI.TrashMark] = []
        public var keep: [String] = []
        public var remove: [String] = []
        public var holders: [String: Holder] = [:]
    }

    /// The photos and files a card holds, on every page, a video's still and a photo's original too.
    public static func held(_ card: Card) -> [(id: String, name: String?)] {
        guard card.isEntry else { return [] }
        return ([card.content] + card.morePages).flatMap { page in
            Doc.photoIds(page).map { ($0, nil) } + Doc.photoOriginalIds(page).map { ($0, nil) } + Doc.files(page).flatMap { f in [(f.id, Optional(f.name))] + (f.poster.map { [($0, nil)] } ?? []) }
        }
    }

    /// Held ones stay or come back; ones no entry holds go to the Trash (in vaults this device can judge, and not
    /// just made); ones in the Trash 30 days go for good, when this device may.
    public static func plan(stored: [StoredAttachment], cards: [Card], judges: (String) -> Bool, mayDelete: Bool, holders: [String: Holder], now: Int64) -> Plan {
        var heldBy: [String: Holder] = [:]
        for card in cards.filter({ !$0.deleted }) + cards.filter(\.deleted) {
            for (id, name) in held(card) where heldBy[id] == nil { heldBy[id] = Holder(card: card.id, name: name) }
        }
        var plan = Plan()
        for a in stored {
            if let holder = heldBy[a.id] {
                plan.holders[a.id] = holder
                if a.trashed_at != nil { plan.keep.append(a.id) }
                continue
            }
            let last = holders[a.id]
            if let last { plan.holders[a.id] = last }
            if !judges(a.vault_id) || now - a.created_at < 10 * 60_000 { continue }
            if a.trashed_at == nil {
                plan.trash.append(.init(id: a.id, from: last?.card, name: last?.name))
            } else if mayDelete, let at = a.trashed_at, now - at >= Int64(StoredAttachment.trashDays) * 86_400_000 {
                plan.remove.append(a.id)
            }
        }
        return plan
    }
}

extension ServerAPI {
    public func attachments() async throws -> [StoredAttachment] {
        struct R: Decodable { let attachments: [StoredAttachment] }
        return try await json(R.self, "/attachments").attachments
    }

    public struct TrashMark: Encodable, Sendable {
        public var id: String
        public var from: String?
        public var name: String?
        public init(id: String, from: String?, name: String?) {
            self.id = id
            self.from = from
            self.name = name
        }
    }

    /// Sends photos and files no entry holds to the Trash, and brings back those held again.
    public func markAttachments(trash: [TrashMark], keep: [String]) async throws {
        struct Body: Encodable { let trash: [TrashMark]; let keep: [String] }
        let (_, status) = try await send("/attachments/state", method: "POST", body: Body(trash: trash, keep: keep))
        guard (200..<300).contains(status) else { throw APIError.status(status) }
    }

    public enum DeleteResult: Sendable { case ok, gone, inUse, needsDrive, error }

    /// Deletes a photo or file in the Trash for good; its file goes to Google Drive's own trash.
    public func deleteAttachment(_ id: String) async throws -> DeleteResult {
        let (data, status) = try await send("/attachments/" + Self.part(id), method: "DELETE")
        if (200..<300).contains(status) { return .ok }
        if status == 404 { return .gone }
        let error = (try? JSONDecoder().decode([String: String].self, from: data))?["error"]
        return error == "in_use" ? .inUse : error == "drive_not_connected" ? .needsDrive : .error
    }

    public struct VaultComment: Codable, Sendable {
        public var id: String
        public var card_id: String
        public var body: String
    }

    public func vaultComments(_ vaultId: String) async throws -> [VaultComment] {
        struct R: Decodable { let comments: [VaultComment] }
        return try await json(R.self, Self.vault(vaultId) + "/comments").comments
    }

    public func putVaultComments(_ vaultId: String, _ comments: [(id: String, body: String)]) async throws {
        struct C: Encodable { let id: String; let body: String }
        struct Body: Encodable { let comments: [C] }
        for start in stride(from: 0, to: comments.count, by: 500) {
            let batch = comments[start..<min(comments.count, start + 500)].map { C(id: $0.id, body: $0.body) }
            let (_, status) = try await send(Self.vault(vaultId) + "/comments", method: "PUT", body: Body(comments: batch))
            guard (200..<300).contains(status) else { throw APIError.status(status) }
        }
    }

    /// Removes plaintext versions from an encrypted vault's history on the server.
    public func purgePlaintextHistory(_ vaultId: String) async throws {
        let (_, status) = try await send(Self.vault(vaultId) + "/purge-plaintext", method: "POST", body: [String: String]())
        guard (200..<300).contains(status) else { throw APIError.status(status) }
    }
}

public struct DriveStatus: Codable, Sendable {
    public var configured: Bool
    public var connected: Bool
    public var email: String?
}

public struct DriveStorage: Codable, Sendable, Equatable {
    public var used: Int64
    public var limit: Int64?
    public var drive: Int64?
}

public struct DriveStorageStatus: Codable, Sendable {
    public var configured: Bool
    public var connected: Bool
    public var email: String?
    public var storage: DriveStorage?
    public var appBytes: Int64?
    public var failed: Bool?
}

public struct ConnectedApp: Codable, Sendable, Identifiable, Hashable {
    public var id: String
    public var name: String
    public var created_at: Int64
    public var last_used_at: Int64?
    public var scope: String? = nil

    public init(id: String, name: String, created_at: Int64, last_used_at: Int64? = nil, scope: String? = nil) {
        self.id = id
        self.name = name
        self.created_at = created_at
        self.last_used_at = last_used_at
        self.scope = scope
    }
}

/// What deleting an account would take: the vaults it owns, with their entries and other members.
public struct AccountSummary: Codable, Sendable {
    public struct OwnedVault: Codable, Sendable, Hashable, Identifiable {
        public var id: String
        public var name: String
        public var cards: Int
        public var others: Int

        public init(id: String, name: String, cards: Int, others: Int) {
            self.id = id
            self.name = name
            self.cards = cards
            self.others = others
        }
    }
    public var vaults: [OwnedVault]
    public var joined: Int

    public init(vaults: [OwnedVault], joined: Int) {
        self.vaults = vaults
        self.joined = joined
    }
}

extension ServerAPI {
    public func driveStorage() async throws -> DriveStorageStatus { try await json(DriveStorageStatus.self, "/drive/storage") }

    public struct PhotoPlaceList: Decodable, Sendable {
        /// All of them; nil when nothing changed since the version given.
        public let places: [PhotoPlaceRow]?
        public let version: String?
    }

    public func listPhotoPlaces(version: String? = nil) async throws -> PhotoPlaceList {
        try await json(PhotoPlaceList.self, "/photo-places" + (version.map { "?version=" + Self.part($0) } ?? ""))
    }

    public func putPhotoPlace(_ photoId: String, vaultId: String, data: String) async throws {
        struct Body: Encodable { let vault: String; let data: String }
        let (_, status) = try await send("/photo-places/" + Self.part(photoId), method: "PUT", body: Body(vault: vaultId, data: data))
        guard (200..<300).contains(status) else { throw APIError.status(status) }
    }

    public func removePhotoPlace(_ photoId: String) async throws {
        let (_, status) = try await send("/photo-places/" + Self.part(photoId), method: "DELETE")
        guard (200..<300).contains(status) else { throw APIError.status(status) }
    }

    public struct PhotoVisionList: Decodable, Sendable {
        /// Those changed since `since`; nil when nothing changed since the version given.
        public let items: [PhotoVisionRow]?
        /// How many there are in all.
        public let count: Int?
        public let version: String?
    }

    public func listPhotoVision(since: Int64 = 0, version: String? = nil) async throws -> PhotoVisionList {
        try await json(PhotoVisionList.self, "/photo-vision?since=\(since)" + (version.map { "&version=" + Self.part($0) } ?? ""))
    }

    public func analyzePhotoVision(_ photoId: String, vaultId: String, data: Data, mime: String = "image/jpeg", force: Bool = false) async -> VisionAnalyzeResult {
        var path = "/photo-vision/" + Self.part(photoId) + "?vault=" + Self.part(vaultId)
        if force { path += "&force=1" }
        guard let (body, status) = try? await send(path, method: "POST", raw: data, type: mime) else {
            return .error("Couldn't reach the server to scan this photo.")
        }
        if (200..<300).contains(status), let row = try? JSONDecoder().decode(PhotoVisionRow.self, from: body) {
            return .ok(row)
        }
        struct Err: Decodable { let error: String? }
        let msg = (try? JSONDecoder().decode(Err.self, from: body))?.error
        switch status {
        case 429: return .limited(msg ?? "Daily photo scan limit reached. Try again tomorrow.")
        case 501: return .unavailable(msg ?? "Photo scanning isn't enabled on this server.")
        case 403: return .encrypted(msg ?? "Encrypted spaces aren't scanned on the server.")
        default: return .error(msg ?? "Could not scan this photo right now.")
        }
    }

    public func embedPhotoQuery(_ text: String) async -> String? {
        struct Body: Encodable { let text: String }
        struct R: Decodable { let embedding: String? }
        return (try? await json(R.self, "/photo-vision/embed", method: "POST", body: Body(text: text)))?.embedding
    }

    /// The Google page that connects Drive, opened in Apple's sign-in sheet, which Google's answer closes at `notesapp://drive`
    /// (`notesapp-dev://drive` for a dev build).
    public func driveConnectURL(dev: Bool = false) async throws -> URL {
        struct R: Decodable { let url: String }
        guard let url = URL(string: try await json(R.self, "/drive/connect", method: "POST", body: DriveConnectBody(dev: dev)).url) else { throw APIError.status(0) }
        return url
    }

    public func disconnectDrive() async throws {
        let (_, status) = try await send("/drive", method: "DELETE")
        guard (200..<300).contains(status) else { throw APIError.status(status) }
    }

    public struct AiAppsInfo: Decodable, Sendable {
        public let apps: [ConnectedApp]
        public let default_access: Vault.AIAccess?
        public let settings: Bool?
    }

    public struct AiSettingsUpdate: Decodable, Sendable {
        public let default_access: Vault.AIAccess
        public let vaults: [Vault]
    }

    public func aiAppsInfo() async throws -> AiAppsInfo {
        try await json(AiAppsInfo.self, "/ai/apps")
    }

    public func setAiDefaultAccess(_ access: Vault.AIAccess) async throws -> AiSettingsUpdate {
        struct Body: Encodable { let default_access: Vault.AIAccess }
        return try await json(AiSettingsUpdate.self, "/ai/settings", method: "PATCH", body: Body(default_access: access))
    }

    public func setAiSettingsAllowed(_ settings: Bool) async throws {
        struct Body: Encodable { let settings: Bool }
        let (_, status) = try await send("/ai/settings", method: "PATCH", body: Body(settings: settings))
        guard (200..<300).contains(status) else { throw APIError.status(status) }
    }

    public func updateNotifyDefault(_ mode: NotifyMode) async throws {
        struct Body: Encodable { let mode: NotifyMode }
        let (_, status) = try await send("/notify-default", method: "PUT", body: Body(mode: mode))
        guard (200..<300).contains(status) else { throw APIError.status(status) }
    }

    public func disconnectAiApp(_ id: String) async throws {
        let (_, status) = try await send("/ai/apps/" + Self.part(id), method: "DELETE")
        guard (200..<300).contains(status) else { throw APIError.status(status) }
    }

    /// The address AI apps connect to.
    public var mcpURL: URL { site.appending(path: "api/mcp") }

    public func accountSummary() async throws -> AccountSummary { try await json(AccountSummary.self, "/account/summary") }

    /// Deletes this account and everything it owns. Throws a sentence saying what went wrong.
    public func deleteAccount(email: String) async throws {
        struct Body: Encodable { let email: String }
        let (data, status) = try await send("/account/delete", method: "POST", body: Body(email: email))
        guard (200..<300).contains(status) else {
            let error = (try? JSONDecoder().decode([String: String].self, from: data))?["error"]
            throw NSError(domain: "notes", code: status, userInfo: [NSLocalizedDescriptionKey: error ?? "The account couldn't be deleted. Try again."])
        }
    }
}

extension ServerAPI {
    public enum Translated: Sendable {
        case done(from: String, to: String, pieces: [String], sig: String? = nil, usage: TranslateUsage? = nil)
        case same(from: String, usage: TranslateUsage? = nil)
        case limit(usage: TranslateUsage? = nil)
        case failed
    }

    public struct BatchTranslateInput: Encodable, Sendable {
        public var cardId: String
        public var pieces: [String]
        public init(cardId: String, pieces: [String]) {
            self.cardId = cardId
            self.pieces = pieces
        }
    }

    public enum BatchTranslateItem: Sendable {
        case done(cardId: String, from: String, to: String, pieces: [String])
        case same(cardId: String, from: String)
        case skipped(cardId: String, reason: String)
    }

    public enum BatchTranslateResult: Sendable {
        case ok(results: [BatchTranslateItem], usage: TranslateUsage? = nil)
        case limit(usage: TranslateUsage? = nil)
        case failed
    }

    public struct TranslationsPage: Decodable, Sendable {
        public var translations: [SyncedTranslation]
        public var next: Int64
        public var more: Bool
        public init(translations: [SyncedTranslation], next: Int64, more: Bool) {
            self.translations = translations
            self.next = next
            self.more = more
        }
    }

    /// An entry's pieces translated by the server into `to`, or into `otherwise` when they're in `to` already.
    public func translate(cardId: String, pieces: [String], to: String, otherwise: String?, vaultId: String? = nil) async -> Translated {
        struct Body: Encodable { let cardId: String; let pieces: [String]; let to: String; let otherwise: String?; let vaultId: String? }
        struct R: Decodable { let kind: String?; let from: String?; let to: String?; let pieces: [String]?; let sig: String?; let usage: TranslateUsage? }
        guard let (data, status) = try? await send("/translate", method: "POST", body: Body(cardId: cardId, pieces: pieces, to: to, otherwise: otherwise, vaultId: vaultId)) else { return .failed }
        let decoded = try? JSONDecoder().decode(R.self, from: data)
        if status == 429 { return .limit(usage: decoded?.usage) }
        guard (200..<300).contains(status), let r = decoded else { return .failed }
        if r.kind == "same" { return .same(from: r.from ?? "", usage: r.usage) }
        guard let pieces = r.pieces, let from = r.from else { return .failed }
        return .done(from: from, to: r.to ?? to, pieces: pieces, sig: r.sig, usage: r.usage)
    }

    /// Batch-translates multiple entries in a single server Gemma 4 call (`POST /api/translate/batch`).
    public func translateBatch(items: [BatchTranslateInput], to: String, vaultId: String? = nil, skipLangs: [String] = []) async -> BatchTranslateResult {
        struct Body: Encodable { let to: String; let items: [BatchTranslateInput]; let vaultId: String?; let skipLangs: [String]? }
        struct Row: Decodable { let cardId: String; let kind: String; let from: String?; let to: String?; let pieces: [String]?; let reason: String? }
        struct R: Decodable { let results: [Row]?; let usage: TranslateUsage? }
        let body = Body(to: to, items: items, vaultId: vaultId, skipLangs: skipLangs.isEmpty ? nil : skipLangs)
        guard let (data, status) = try? await send("/translate/batch", method: "POST", body: body) else { return .failed }
        let decoded = try? JSONDecoder().decode(R.self, from: data)
        if status == 429 { return .limit(usage: decoded?.usage) }
        guard (200..<300).contains(status), let rows = decoded?.results else { return .failed }
        let mapped: [BatchTranslateItem] = rows.compactMap { row in
            switch row.kind {
            case "done":
                guard let pieces = row.pieces else { return nil }
                return .done(cardId: row.cardId, from: row.from ?? "und", to: row.to ?? to, pieces: pieces)
            case "same":
                return .same(cardId: row.cardId, from: row.from ?? "und")
            default:
                return .skipped(cardId: row.cardId, reason: row.reason ?? "skipped")
            }
        }
        return .ok(results: mapped, usage: decoded?.usage)
    }

    /// Translates unsaved composer text ("Translate on send"), returning server Gemma 4 signature `sig`.
    public func translateText(pieces: [String], to: String) async -> Translated {
        struct Body: Encodable { let pieces: [String]; let to: String }
        struct R: Decodable { let kind: String?; let from: String?; let to: String?; let pieces: [String]?; let sig: String?; let usage: TranslateUsage? }
        guard let (data, status) = try? await send("/translate/text", method: "POST", body: Body(pieces: pieces, to: to)) else { return .failed }
        let decoded = try? JSONDecoder().decode(R.self, from: data)
        if status == 429 { return .limit(usage: decoded?.usage) }
        guard (200..<300).contains(status), let r = decoded else { return .failed }
        if r.kind == "same" { return .same(from: r.from ?? "", usage: r.usage) }
        guard let pieces = r.pieces, let from = r.from else { return .failed }
        return .done(from: from, to: r.to ?? to, pieces: pieces, sig: r.sig, usage: r.usage)
    }

    /// Pulls durable Gemma 4 translations from D1 incrementally (`since`) or for a specific space & target language.
    public func fetchTranslations(since: Int64? = nil, vaultId: String? = nil, to: String? = nil) async -> TranslationsPage? {
        var params: [String] = []
        if let since, since > 0 { params.append("since=\(since)") }
        if let vaultId, !vaultId.isEmpty, let enc = vaultId.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) {
            params.append("vault=\(enc)")
        }
        if let to, !to.isEmpty, let enc = to.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) {
            params.append("to=\(enc)")
        }
        let path = params.isEmpty ? "/translations" : "/translations?\(params.joined(separator: "&"))"
        guard let (data, status) = try? await send(path, method: "GET"), (200..<300).contains(status) else { return nil }
        return try? JSONDecoder().decode(TranslationsPage.self, from: data)
    }

    /// Fetches the user's daily server Gemma 4 translation quota (`used / limit`).
    public func fetchTranslateUsage() async -> TranslateUsage? {
        guard let (data, status) = try? await send("/translate/usage", method: "GET"), (200..<300).contains(status) else { return nil }
        return try? JSONDecoder().decode(TranslateUsage.self, from: data)
    }
}

extension ServerAPI {
    public struct DraftChange: Codable, Sendable {
        public var kind: String
        public var key: String
        public var value: JSONValue
        public init(kind: String, key: String, value: JSONValue) {
            self.kind = kind
            self.key = key
            self.value = value
        }
    }

    public struct ServerDraft: Codable, Sendable {
        public var kind: String
        public var key: String
        public var value: JSONValue?
        public var at: Int64

        public init(kind: String, key: String, value: JSONValue?, at: Int64) {
            self.kind = kind
            self.key = key
            self.value = value
            self.at = at
        }
    }

    public func drafts(since: Int64) async throws -> (drafts: [ServerDraft], at: Int64) {
        struct R: Decodable { let drafts: [ServerDraft]; let at: Int64 }
        let r = try await json(R.self, "/drafts?since=\(since)")
        return (r.drafts, r.at)
    }

    public func sendDrafts(_ drafts: [DraftChange]) async throws {
        struct Body: Encodable { let drafts: [DraftChange] }
        let (_, status) = try await send("/drafts", method: "PUT", body: Body(drafts: drafts))
        guard (200..<300).contains(status) else { throw APIError.status(status) }
    }

    /// Feed posts read or marked unread on the account's devices after `since` (all of them from 0).
    public func feedReads(since: Int64) async throws -> (reads: [FeedReadChange], at: Int64) {
        struct R: Decodable { let reads: [FeedReadChange]; let at: Int64 }
        let r = try await json(R.self, "/feeds/reads?since=\(since)")
        return (r.reads, r.at)
    }

    public func sendFeedReads(_ reads: [FeedReadChange], nowMs: Int64) async throws {
        struct Body: Encodable { let reads: [FeedReadChange]; let now: Int64 }
        let (_, status) = try await send("/feeds/reads", method: "PUT", body: Body(reads: reads, now: nowMs))
        guard (200..<300).contains(status) else { throw APIError.status(status) }
    }

    // MARK: - Presence, Read Receipts, Typing & Custom Avatars

    public func fetchChatPrivacy() async throws -> ChatPrivacy {
        try await json(ChatPrivacy.self, "/account/privacy")
    }

    public func updateChatPrivacy(shareOnline: Bool? = nil, shareRead: Bool? = nil) async throws -> ChatPrivacy {
        var body: [String: JSONValue] = [:]
        if let shareOnline { body["shareOnline"] = .bool(shareOnline) }
        if let shareRead { body["shareRead"] = .bool(shareRead) }
        return try await json(ChatPrivacy.self, "/account/privacy", method: "PUT", body: body)
    }

    /// Updates or clears (`nil`) the user's custom profile avatar (emoji or resized image data URL <= 64 KB).
    public func updateAccountAvatar(_ avatar: String?) async throws -> ChatPrivacy {
        let body: [String: JSONValue] = ["avatar": avatar.map(JSONValue.string) ?? .null]
        return try await json(ChatPrivacy.self, "/account/avatar", method: "PUT", body: body)
    }

    public func pingPresence() async throws {
        let (_, status) = try await send("/presence/ping", method: "POST")
        guard (200..<300).contains(status) else { throw APIError.status(status) }
    }

    public func fetchOnlineSpaces() async throws -> OnlineSpacesResponse {
        try await json(OnlineSpacesResponse.self, "/presence/online")
    }

    public func fetchSpacePresence(_ vaultId: String) async throws -> SpacePresenceResponse {
        try await json(SpacePresenceResponse.self, "\(Self.vault(vaultId))/presence")
    }

    public func reportVaultRead(_ vaultId: String, at: Int64) async throws {
        struct Body: Encodable { let at: Int64 }
        let (_, status) = try await send("\(Self.vault(vaultId))/read", method: "POST", body: Body(at: at))
        guard (200..<300).contains(status) else { throw APIError.status(status) }
    }

    public func sendVaultTyping(_ vaultId: String, typing: Bool) async throws {
        struct Body: Encodable { let typing: Bool }
        let (_, status) = try await send("\(Self.vault(vaultId))/typing", method: "POST", body: Body(typing: typing))
        guard (200..<300).contains(status) else { throw APIError.status(status) }
    }

    // MARK: - Invite Links & Anonymous Member Management

    /// Updates an existing member's role by `user_id` or anonymous `alias_id` (`PATCH /api/vaults/:id/members/:memberId`).
    public func updateMemberRole(_ vaultId: String, memberId: String, role: Vault.Role) async throws -> VaultPeople {
        struct Body: Encodable { let role: Vault.Role }
        let path = "\(Self.vault(vaultId))/members/\(Self.part(memberId))"
        return try await json(VaultPeople.self, path, method: "PATCH", body: Body(role: role))
    }

    public func vaultInviteLinks(_ vaultId: String) async throws -> [VaultInviteLink] {
        struct Resp: Decodable { let links: [VaultInviteLink] }
        return try await json(Resp.self, "\(Self.vault(vaultId))/invite-links").links
    }

    public func createVaultInviteLink(
        _ vaultId: String,
        role: Vault.Role,
        expiresInDays: Int? = nil,
        maxUses: Int? = nil,
        allowAnonymous: Bool = false
    ) async throws -> (link: VaultInviteLink, links: [VaultInviteLink]) {
        var body: [String: JSONValue] = [
            "role": .string(role.rawValue),
            "allowAnonymous": .bool(allowAnonymous),
        ]
        if let expiresInDays { body["expiresInDays"] = .int(Int64(expiresInDays)) }
        if let maxUses { body["maxUses"] = .int(Int64(maxUses)) }
        struct Resp: Decodable { let link: VaultInviteLink; let links: [VaultInviteLink] }
        let created = try await json(Resp.self, "\(Self.vault(vaultId))/invite-links", method: "POST", body: body)
        return (created.link, created.links)
    }

    public func revokeVaultInviteLink(_ vaultId: String, token: String) async throws -> [VaultInviteLink] {
        struct Resp: Decodable { let links: [VaultInviteLink] }
        return try await json(Resp.self, "\(Self.vault(vaultId))/invite-links/\(Self.part(token))", method: "DELETE").links
    }

    public func previewInviteLink(token: String) async throws -> InviteLinkPreview {
        let (data, status) = try await send("/join/\(Self.part(token))")
        if (200..<300).contains(status) {
            return try JSONDecoder().decode(InviteLinkPreview.self, from: data)
        }
        throw Self.decodedError(data: data, status: status)
    }

    public func acceptInviteLink(token: String, anonymous: Bool = false, alias: String? = nil) async throws -> JoinInviteResult {
        let body: [String: JSONValue]? = anonymous
            ? ["anonymous": .bool(true), "alias": .string(alias ?? "")]
            : nil
        let (data, status) = try await send("/join/\(Self.part(token))", method: "POST", body: body)
        if (200..<300).contains(status) {
            return try JSONDecoder().decode(JoinInviteResult.self, from: data)
        }
        throw Self.decodedError(data: data, status: status)
    }

    /// The server's `{ "error": "..." }` message as a localized error, else `APIError.status`.
    private static func decodedError(data: Data, status: Int) -> Error {
        struct ErrBody: Decodable { let error: String? }
        if let msg = (try? JSONDecoder().decode(ErrBody.self, from: data))?.error, !msg.isEmpty {
            return NSError(domain: "NotesAPI", code: status, userInfo: [NSLocalizedDescriptionKey: msg])
        }
        return APIError.status(status)
    }
}

extension StreamFilter {
    /// The web app's address for this view of the journal, which names its draft: `/journal?tag=…&vault=…`.
    public var journalPath: String {
        var items: [(String, String)] = []
        switch sort {
        case .newest: items.append(("sort", "newest"))
        case .edited: items.append(("sort", "edited"))
        case .due: items.append(("sort", "due"))
        case .group(let id): items.append(("sort", "group:\(id)"))
        case .written: break
        }
        if let type { items.append(("type", type.rawValue)) }
        if let status { items.append(("status", status.rawValue)) }
        if let when { items.append(("when", when)) }
        if let tagId { items.append(("tag", tagId)) }
        if let vaultId { items.append(("vault", vaultId)) }
        if let has { items.append(("has", has.rawValue)) }
        if template { items.append(("template", "1")) }
        if reminder { items.append(("reminder", "1")) }
        if feeds { items.append(("feeds", "1")) }
        if let board { items.append(("board", board)) }
        var c = URLComponents()
        c.queryItems = items.map { URLQueryItem(name: $0.0, value: $0.1) }
        // As URLSearchParams writes it: spaces as +, the rest percent-encoded.
        let query = (c.percentEncodedQuery ?? "").replacingOccurrences(of: "%20", with: "+").replacingOccurrences(of: ":", with: "%3A")
        return (archived ? "/archive" : "/journal") + (query.isEmpty ? "" : "?" + query)
    }
}

extension ServerAPI {
    /// A picture on the web, fetched by the server, since most sites don't let others fetch their pictures.
    public func fetchPicture(_ url: String) async throws -> Data {
        if ShortMediaLink.isDestructiveURL(url) {
            throw NSError(domain: "notes", code: 400, userInfo: [NSLocalizedDescriptionKey: "That link cannot be fetched automatically."])
        }
        struct Body: Encodable { let url: String }
        let (data, status) = try await send("/fetch-image", method: "POST", body: Body(url: url))
        guard (200..<300).contains(status) else {
            let error = (try? JSONDecoder().decode([String: String].self, from: data))?["error"]
            throw NSError(domain: "notes", code: status, userInfo: [NSLocalizedDescriptionKey: error ?? "That picture couldn't be brought in."])
        }
        return data
    }
}

extension ServerAPI {
    /// Lets anyone with its Drive link open it, and answers with the link, or a sentence saying why not.
    public func shareDriveLink(_ id: String) async -> Result<String, NSError> {
        guard let (data, status) = try? await send("/attachments/" + Self.part(id) + "/link", method: "POST", body: [String: String]()) else {
            return .failure(NSError(domain: "notes", code: 0, userInfo: [NSLocalizedDescriptionKey: "Sharing needs a connection."]))
        }
        let body = (try? JSONDecoder().decode([String: String].self, from: data)) ?? [:]
        if (200..<300).contains(status), let url = body["url"] { return .success(url) }
        let why: String =
            status == 404 ? "It isn't uploaded yet. Try again in a moment."
            : body["error"] == "drive_not_connected" ? "Connect Google Drive in Settings first."
            : body["error"] == "drive_refused" ? "Google Drive won't share it by a link (a Workspace that forbids it)."
            : body["error"] == "not_in_drive" ? "It isn't in a Google Drive." : "It couldn't be shared. Try again."
        return .failure(NSError(domain: "notes", code: status, userInfo: [NSLocalizedDescriptionKey: why]))
    }

    public func stopDriveLink(_ id: String) async -> Bool {
        guard let (_, status) = try? await send("/attachments/" + Self.part(id) + "/link", method: "DELETE") else { return false }
        return (200..<300).contains(status)
    }
}

/// What `/drive/connect` is sent from an app: `{"app": true}` from the released one, `{"app": "dev"}` from a dev build.
struct DriveConnectBody: Encodable {
    let dev: Bool

    func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: Key.self)
        if dev { try c.encode("dev", forKey: .app) } else { try c.encode(true, forKey: .app) }
    }

    enum Key: CodingKey { case app }
}
