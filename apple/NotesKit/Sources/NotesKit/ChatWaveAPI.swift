import Foundation

// MARK: - GIFs, View-Once, and Shareable Space Folders DTOs

public struct GifItem: Codable, Sendable, Hashable, Identifiable {
    public var id: String
    public var title: String
    public var previewUrl: String
    public var url: String
    public var mime: String
    public var width: Int
    public var height: Int

    public init(id: String, title: String = "GIF", previewUrl: String, url: String, mime: String = "image/gif", width: Int = 320, height: Int = 240) {
        self.id = id
        self.title = title
        self.previewUrl = previewUrl
        self.url = url
        self.mime = mime
        self.width = width
        self.height = height
    }

    private enum CodingKeys: String, CodingKey {
        case id, title, previewUrl, url, mime, width, height
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        title = try c.decodeIfPresent(String.self, forKey: .title) ?? "GIF"
        previewUrl = try c.decode(String.self, forKey: .previewUrl)
        url = try c.decode(String.self, forKey: .url)
        mime = try c.decodeIfPresent(String.self, forKey: .mime) ?? "image/gif"
        width = try c.decodeIfPresent(Int.self, forKey: .width) ?? 320
        height = try c.decodeIfPresent(Int.self, forKey: .height) ?? 240
    }
}

public struct GifSearchResponse: Codable, Sendable {
    public var configured: Bool
    public var provider: String?
    public var next: String?
    public var items: [GifItem]

    public init(configured: Bool = false, provider: String? = nil, next: String? = nil, items: [GifItem] = []) {
        self.configured = configured
        self.provider = provider
        self.next = next
        self.items = items
    }

    private enum CodingKeys: String, CodingKey { case configured, provider, next, items }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        configured = try c.decodeIfPresent(Bool.self, forKey: .configured) ?? false
        provider = try c.decodeIfPresent(String.self, forKey: .provider)
        next = try c.decodeIfPresent(String.self, forKey: .next)
        items = try c.decodeIfPresent([GifItem].self, forKey: .items) ?? []
    }
}

public struct ViewOnceRecord: Codable, Sendable, Hashable {
    public var viewedAt: Int64?
    public var viewedByOther: Bool

    public init(viewedAt: Int64? = nil, viewedByOther: Bool = false) {
        self.viewedAt = viewedAt
        self.viewedByOther = viewedByOther
    }

    private enum CodingKeys: String, CodingKey { case viewedAt, viewedByOther }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        viewedAt = try c.decodeIfPresent(Int64.self, forKey: .viewedAt)
        viewedByOther = try c.decodeIfPresent(Bool.self, forKey: .viewedByOther) ?? false
    }
}

public struct ViewOnceResponse: Codable, Sendable {
    public var viewed: [String: ViewOnceRecord]

    public init(viewed: [String: ViewOnceRecord] = [:]) {
        self.viewed = viewed
    }

    private enum CodingKeys: String, CodingKey { case viewed }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        viewed = try c.decodeIfPresent([String: ViewOnceRecord].self, forKey: .viewed) ?? [:]
    }
}

public struct FolderInviteLink: Codable, Sendable, Hashable, Identifiable {
    public var id: String { token }
    public var token: String
    public var name: String
    public var vaultIds: [String]
    public var role: String
    public var createdAt: Int64
    public var expiresAt: Int64?
    public var maxUses: Int?
    public var uses: Int

    public init(token: String, name: String, vaultIds: [String] = [], role: String = "editor", createdAt: Int64 = 0, expiresAt: Int64? = nil, maxUses: Int? = nil, uses: Int = 0) {
        self.token = token
        self.name = name
        self.vaultIds = vaultIds
        self.role = role
        self.createdAt = createdAt
        self.expiresAt = expiresAt
        self.maxUses = maxUses
        self.uses = uses
    }

    private enum CodingKeys: String, CodingKey {
        case token, name, vaultIds, role, createdAt, expiresAt, maxUses, uses
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        token = try c.decode(String.self, forKey: .token)
        name = try c.decode(String.self, forKey: .name)
        vaultIds = try c.decodeIfPresent([String].self, forKey: .vaultIds) ?? []
        role = try c.decodeIfPresent(String.self, forKey: .role) ?? "editor"
        createdAt = try c.decodeIfPresent(Int64.self, forKey: .createdAt) ?? 0
        expiresAt = try c.decodeIfPresent(Int64.self, forKey: .expiresAt)
        maxUses = try c.decodeIfPresent(Int.self, forKey: .maxUses)
        uses = try c.decodeIfPresent(Int.self, forKey: .uses) ?? 0
    }
}

/// What a folder link's role lets people do, and how much of the link is left, in the web's words.
public enum FolderInviteWords {
    public static func role(_ role: String) -> String { role == "viewer" ? "Can view and comment" : "Can edit" }

    public static func used(_ link: FolderInviteLink) -> String {
        "Used \(link.uses)\(link.maxUses.map { "/\($0)" } ?? "") \(link.uses == 1 ? "time" : "times")"
    }

    /// "Expires Jan 4, 2027 · 3 uses left"; nil for a link without limits.
    public static func limits(_ preview: FolderInvitePreview, locale: Locale = .current, timeZone: TimeZone = .current) -> String? {
        var parts: [String] = []
        if let at = preview.expiresAt {
            var style = Date.FormatStyle(date: .abbreviated, time: .omitted, locale: locale)
            style.timeZone = timeZone
            parts.append("Expires \(Date(timeIntervalSince1970: Double(at) / 1000).formatted(style))")
        }
        if let left = preview.remainingUses { parts.append("\(left) \(left == 1 ? "use" : "uses") left") }
        return parts.isEmpty ? nil : parts.joined(separator: " · ")
    }
}

public struct FolderInviteLinksResponse: Codable, Sendable {
    public var links: [FolderInviteLink]

    public init(links: [FolderInviteLink] = []) { self.links = links }

    private enum CodingKeys: String, CodingKey { case links }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        links = try c.decodeIfPresent([FolderInviteLink].self, forKey: .links) ?? []
    }
}

public struct CreateFolderInviteResponse: Codable, Sendable {
    public var link: FolderInviteLink
    public var links: [FolderInviteLink]

    private enum CodingKeys: String, CodingKey { case link, links }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        link = try c.decode(FolderInviteLink.self, forKey: .link)
        links = try c.decodeIfPresent([FolderInviteLink].self, forKey: .links) ?? []
    }
}

public struct FolderInviteSpace: Codable, Sendable, Hashable, Identifiable {
    public var id: String
    public var name: String
    public var membersCount: Int

    public init(id: String, name: String, membersCount: Int = 1) {
        self.id = id
        self.name = name
        self.membersCount = membersCount
    }

    private enum CodingKeys: String, CodingKey { case id, name, membersCount }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        name = try c.decode(String.self, forKey: .name)
        membersCount = try c.decodeIfPresent(Int.self, forKey: .membersCount) ?? 1
    }
}

public struct FolderInvitePreview: Codable, Sendable {
    public var name: String
    public var inviterName: String
    public var role: String
    public var spaces: [FolderInviteSpace]
    public var expiresAt: Int64?
    public var remainingUses: Int?

    private enum CodingKeys: String, CodingKey {
        case name, inviterName, role, spaces, expiresAt, remainingUses
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        name = try c.decode(String.self, forKey: .name)
        inviterName = try c.decodeIfPresent(String.self, forKey: .inviterName) ?? "Someone"
        role = try c.decodeIfPresent(String.self, forKey: .role) ?? "editor"
        spaces = try c.decodeIfPresent([FolderInviteSpace].self, forKey: .spaces) ?? []
        expiresAt = try c.decodeIfPresent(Int64.self, forKey: .expiresAt)
        remainingUses = try c.decodeIfPresent(Int.self, forKey: .remainingUses)
    }
}

public struct JoinFolderResult: Codable, Sendable {
    public var folder: ChatFolder
    public var joinedVaultIds: [String]
    public var alreadyMemberVaultIds: [String]
    public var skippedVaultIds: [String]

    private enum CodingKeys: String, CodingKey {
        case folder, joinedVaultIds, alreadyMemberVaultIds, skippedVaultIds
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        folder = try c.decode(ChatFolder.self, forKey: .folder)
        joinedVaultIds = try c.decodeIfPresent([String].self, forKey: .joinedVaultIds) ?? []
        alreadyMemberVaultIds = try c.decodeIfPresent([String].self, forKey: .alreadyMemberVaultIds) ?? []
        skippedVaultIds = try c.decodeIfPresent([String].self, forKey: .skippedVaultIds) ?? []
    }
}

// MARK: - ServerAPI Chat Wave Endpoints

public extension ServerAPI {
    private static func cwPathPart(_ raw: String) -> String {
        raw.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed.subtracting(CharacterSet(charactersIn: "/"))) ?? raw
    }

    private static func cwQueryPart(_ raw: String) -> String {
        raw.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed.subtracting(CharacterSet(charactersIn: "&=+?"))) ?? raw
    }

    private static func cwError(data: Data, status: Int) -> Error {
        struct ErrBody: Decodable { let error: String? }
        if let msg = (try? JSONDecoder().decode(ErrBody.self, from: data))?.error, !msg.isEmpty {
            return NSError(domain: "NotesAPI", code: status, userInfo: [NSLocalizedDescriptionKey: msg])
        }
        return APIError.status(status)
    }

    func trendingGifs(pos: String? = nil, limit: Int = 24) async throws -> GifSearchResponse {
        var qs = ["limit=\(limit)"]
        if let pos, !pos.isEmpty { qs.append("pos=\(Self.cwQueryPart(pos))") }
        return try await json(GifSearchResponse.self, "/gifs/trending?\(qs.joined(separator: "&"))")
    }

    func searchGifs(query: String, pos: String? = nil, limit: Int = 24) async throws -> GifSearchResponse {
        var qs = ["q=\(Self.cwQueryPart(query))", "limit=\(limit)"]
        if let pos, !pos.isEmpty { qs.append("pos=\(Self.cwQueryPart(pos))") }
        return try await json(GifSearchResponse.self, "/gifs/search?\(qs.joined(separator: "&"))")
    }

    func fetchGifBytes(url: String) async throws -> (data: Data, mime: String) {
        struct Body: Encodable { let url: String }
        let (data, status) = try await send("/gifs/fetch", method: "POST", body: Body(url: url))
        guard (200..<300).contains(status), !data.isEmpty else {
            throw Self.cwError(data: data, status: status)
        }
        let bytes = [UInt8](data.prefix(12))
        let mime: String
        if bytes.count >= 6, bytes[0] == 0x47, bytes[1] == 0x49, bytes[2] == 0x46, bytes[3] == 0x38 {
            mime = "image/gif"
        } else if bytes.count >= 12,
                  bytes[0] == 0x52, bytes[1] == 0x49, bytes[2] == 0x46, bytes[3] == 0x46,
                  bytes[8] == 0x57, bytes[9] == 0x45, bytes[10] == 0x42, bytes[11] == 0x50 {
            mime = "image/webp"
        } else if bytes.count >= 8, bytes[4] == 0x66, bytes[5] == 0x74, bytes[6] == 0x79, bytes[7] == 0x70 {
            mime = "video/mp4"
        } else if bytes.count >= 4, bytes[0] == 0x1A, bytes[1] == 0x45, bytes[2] == 0xDF, bytes[3] == 0xA3 {
            mime = "video/webm"
        } else if url.lowercased().contains(".mp4") {
            mime = "video/mp4"
        } else if url.lowercased().contains(".webp") {
            mime = "image/webp"
        } else {
            mime = "image/gif"
        }
        return (data, mime)
    }

    func viewOnceState() async throws -> ViewOnceResponse {
        try await json(ViewOnceResponse.self, "/view-once")
    }

    @discardableResult
    func markCardViewedOnce(cardId: String) async throws -> Int64 {
        struct Empty: Encodable {}
        struct Res: Decodable { let viewedAt: Int64? }
        let (data, status) = try await send("/cards/\(Self.cwPathPart(cardId))/view-once", method: "POST", body: Empty())
        guard (200..<300).contains(status) else { throw Self.cwError(data: data, status: status) }
        return (try? JSONDecoder().decode(Res.self, from: data))?.viewedAt ?? Int64(Date().timeIntervalSince1970 * 1000)
    }

    func folderInviteLinks() async throws -> [FolderInviteLink] {
        try await json(FolderInviteLinksResponse.self, "/folder-invites").links
    }

    func createFolderInviteLink(
        name: String,
        vaultIds: [String],
        role: String = "editor",
        expiresInDays: Int? = nil,
        maxUses: Int? = nil
    ) async throws -> CreateFolderInviteResponse {
        struct Body: Encodable {
            let name: String
            let vaultIds: [String]
            let role: String
            let expiresInDays: Int?
            let maxUses: Int?
        }
        let (data, status) = try await send(
            "/folder-invites",
            method: "POST",
            body: Body(name: name, vaultIds: vaultIds, role: role, expiresInDays: expiresInDays, maxUses: maxUses)
        )
        guard (200..<300).contains(status) else { throw Self.cwError(data: data, status: status) }
        return try JSONDecoder().decode(CreateFolderInviteResponse.self, from: data)
    }

    func revokeFolderInviteLink(token: String) async throws -> [FolderInviteLink] {
        let (data, status) = try await send("/folder-invites/\(Self.cwPathPart(token))", method: "DELETE")
        guard (200..<300).contains(status) else { throw Self.cwError(data: data, status: status) }
        return try JSONDecoder().decode(FolderInviteLinksResponse.self, from: data).links
    }

    func previewFolderInvite(token: String) async throws -> FolderInvitePreview {
        let (data, status) = try await send("/join-folder/\(Self.cwPathPart(token))")
        guard (200..<300).contains(status) else { throw Self.cwError(data: data, status: status) }
        return try JSONDecoder().decode(FolderInvitePreview.self, from: data)
    }

    func acceptFolderInvite(token: String) async throws -> JoinFolderResult {
        struct Empty: Encodable {}
        let (data, status) = try await send("/join-folder/\(Self.cwPathPart(token))", method: "POST", body: Empty())
        guard (200..<300).contains(status) else { throw Self.cwError(data: data, status: status) }
        return try JSONDecoder().decode(JoinFolderResult.self, from: data)
    }
}
