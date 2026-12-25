import Foundation

// MARK: - Multi-Device Coordinator & External Integrations Models

public struct SyncLeaseStatus: Codable, Sendable, Equatable {
    public let isLeader: Bool
    public let leaderDeviceId: String
    public let leaderPlatform: String
    public let leaderPriority: Int
    public let expiresAt: Int64
    public let ttlMs: Int64

    public init(isLeader: Bool, leaderDeviceId: String, leaderPlatform: String, leaderPriority: Int, expiresAt: Int64, ttlMs: Int64) {
        self.isLeader = isLeader
        self.leaderDeviceId = leaderDeviceId
        self.leaderPlatform = leaderPlatform
        self.leaderPriority = leaderPriority
        self.expiresAt = expiresAt
        self.ttlMs = ttlMs
    }
}

public struct SyncedTelegramLink: Codable, Sendable, Equatable {
    public let chatId: String
    public let peerId: Int64
    public let vaultId: String
    public let name: String
    public let mode: String
    public let since: Int64
    public let deleted: Bool
    public let updatedAt: Int64

    public init(chatId: String, peerId: Int64, vaultId: String, name: String, mode: String = "all", since: Int64 = 0, deleted: Bool = false, updatedAt: Int64 = 0) {
        self.chatId = chatId
        self.peerId = peerId
        self.vaultId = vaultId
        self.name = name
        self.mode = mode
        self.since = since
        self.deleted = deleted
        self.updatedAt = updatedAt
    }
}

public struct SyncedIntegrationLink: Codable, Sendable, Equatable {
    public let provider: String
    public let sourceId: String
    public let sourceType: String
    public let title: String
    public let vaultId: String
    public let lastSyncedAt: Int64
    public let meta: [String: JSONValue]?
    public let deleted: Bool
    public let updatedAt: Int64

    public init(provider: String, sourceId: String, sourceType: String, title: String, vaultId: String, lastSyncedAt: Int64 = 0, meta: [String: JSONValue]? = nil, deleted: Bool = false, updatedAt: Int64 = 0) {
        self.provider = provider
        self.sourceId = sourceId
        self.sourceType = sourceType
        self.title = title
        self.vaultId = vaultId
        self.lastSyncedAt = lastSyncedAt
        self.meta = meta
        self.deleted = deleted
        self.updatedAt = updatedAt
    }
}

public struct NotionStatus: Codable, Sendable, Equatable {
    public let connected: Bool
    public let workspaceName: String?
    public let oauthEnabled: Bool?
}

public struct NotionConnectResult: Codable, Sendable, Equatable {
    public let connected: Bool
    public let workspaceName: String
}

public struct NotionSearchItem: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let type: String
    public let title: String
    public let url: String?
    public let editedAt: Int64?
    public let icon: String?
}

public struct PulledNotionPage: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let title: String
    public let url: String?
    public let createdAt: Int64?
    public let editedAt: Int64?
    public let tags: [String]?
    public let blocks: [JSONValue]?
}

public struct NotionPullResponse: Codable, Sendable, Equatable {
    public let pages: [PulledNotionPage]
    public let hasMore: Bool?
    public let nextCursor: String?
}

public struct GooglePhotosStatus: Codable, Sendable, Equatable {
    public let connected: Bool
    public let email: String?
    public let configured: Bool
}

public struct GooglePhotosPickerSession: Codable, Sendable, Equatable {
    public let id: String
    public let pickerUri: String
    public let pollingIntervalMs: Int64?
}

public struct GooglePickedMediaItem: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let baseUrl: String
    public let mimeType: String?
    public let filename: String?
    public let createTime: String?
    public let width: Int?
    public let height: Int?
    public let type: String?
}

public struct GooglePhotosPollResponse: Codable, Sendable, Equatable {
    public let ready: Bool
    public let items: [GooglePickedMediaItem]?
    public let nextPageToken: String?
}

public struct GoogleCalendarStatus: Codable, Sendable, Equatable {
    public let connected: Bool
    public let email: String?
    public let configured: Bool
    public let hasLinks: Bool?
}

public struct GoogleCalendarInfo: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let summary: String
    public let primary: Bool
    public let backgroundColor: String?
    public let timeZone: String?
    public let accessRole: String?
}

public struct ClippedArticle: Codable, Sendable, Equatable {
    public let url: String
    public let title: String?
    public let description: String?
    public let image: String?
    public let site: String?
    public let markdown: String
}

public struct CalendarFeedStatus: Codable, Sendable, Equatable {
    public let enabled: Bool
    public let url: String?
    public let vaultId: String?

    public init(enabled: Bool, url: String? = nil, vaultId: String? = nil) {
        self.enabled = enabled
        self.url = url
        self.vaultId = vaultId
    }
}

public struct DriveBackupStatus: Codable, Sendable, Equatable {
    public let driveConnected: Bool
    public let lastBackupAt: Int64?
    public let filename: String?
    public let bytes: Int64?
    public let fileId: String?

    public init(driveConnected: Bool, lastBackupAt: Int64? = nil, filename: String? = nil, bytes: Int64? = nil, fileId: String? = nil) {
        self.driveConnected = driveConnected
        self.lastBackupAt = lastBackupAt
        self.filename = filename
        self.bytes = bytes
        self.fileId = fileId
    }
}

public struct DriveBackupUploadResult: Codable, Sendable, Equatable {
    public let ok: Bool
    public let fileId: String
    public let filename: String
    public let bytes: Int64
    public let lastBackupAt: Int64
}

public struct IntegrationAPIError: LocalizedError, Sendable {
    public let message: String
    public let status: Int?
    public init(message: String, status: Int? = nil) {
        self.message = message
        self.status = status
    }
    public var errorDescription: String? { message }
}

// MARK: - ServerAPI Extension

public extension ServerAPI {
    private func parseServerError(_ data: Data, fallback: String, status: Int? = nil) -> IntegrationAPIError {
        if let obj = try? JSONDecoder().decode([String: JSONValue].self, from: data),
           let msg = obj["error"]?.stringValue, !msg.isEmpty {
            return IntegrationAPIError(message: msg, status: status)
        }
        return IntegrationAPIError(message: fallback, status: status)
    }

    // MARK: Telegram Multi-Device Coordinator

    func claimTelegramUploadLease(deviceId: String, platform: String) async -> SyncLeaseStatus? {
        struct Body: Encodable { let deviceId: String; let platform: String }
        return try? await json(SyncLeaseStatus.self, "/telegram/lease", method: "POST", body: Body(deviceId: deviceId, platform: platform))
    }

    func releaseTelegramUploadLease(deviceId: String) async {
        struct Body: Encodable { let deviceId: String }
        _ = try? await send("/telegram/lease", method: "DELETE", body: Body(deviceId: deviceId))
    }

    func fetchTelegramSyncedLinks() async -> [SyncedTelegramLink]? {
        struct Resp: Decodable { let links: [SyncedTelegramLink] }
        return (try? await json(Resp.self, "/telegram/links"))?.links
    }

    func upsertTelegramSyncedLink(chatId: String, peerId: Int64, vaultId: String, name: String, mode: String, since: Int64) async {
        struct Body: Encodable { let peerId: Int64; let vaultId: String; let name: String; let mode: String; let since: Int64 }
        _ = try? await send(
            "/telegram/links/" + Self.part(chatId),
            method: "PUT",
            body: Body(peerId: peerId, vaultId: vaultId, name: name, mode: mode, since: since)
        )
    }

    func deleteTelegramSyncedLink(chatId: String) async {
        _ = try? await send("/telegram/links/" + Self.part(chatId), method: "DELETE")
    }

    // MARK: Generalized Integration Coordinator

    func claimIntegrationSyncLease(provider: String, deviceId: String, platform: String) async -> SyncLeaseStatus? {
        struct Body: Encodable { let deviceId: String; let platform: String }
        return try? await json(
            SyncLeaseStatus.self,
            "/integrations/\(Self.part(provider))/lease",
            method: "POST",
            body: Body(deviceId: deviceId, platform: platform)
        )
    }

    func releaseIntegrationSyncLease(provider: String, deviceId: String) async {
        struct Body: Encodable { let deviceId: String }
        _ = try? await send("/integrations/\(Self.part(provider))/lease", method: "DELETE", body: Body(deviceId: deviceId))
    }

    func fetchIntegrationSyncedLinks(provider: String) async -> [SyncedIntegrationLink]? {
        struct Resp: Decodable { let links: [SyncedIntegrationLink] }
        return (try? await json(Resp.self, "/integrations/\(Self.part(provider))/links"))?.links
    }

    func upsertIntegrationSyncedLink(provider: String, sourceId: String, sourceType: String, title: String, vaultId: String, lastSyncedAt: Int64, meta: [String: JSONValue]? = nil) async {
        struct Body: Encodable {
            let sourceType: String
            let title: String
            let vaultId: String
            let lastSyncedAt: Int64
            let meta: [String: JSONValue]?
        }
        _ = try? await send(
            "/integrations/\(Self.part(provider))/links/\(Self.part(sourceId))",
            method: "PUT",
            body: Body(sourceType: sourceType, title: title, vaultId: vaultId, lastSyncedAt: lastSyncedAt, meta: meta)
        )
    }

    func deleteIntegrationSyncedLink(provider: String, sourceId: String) async {
        _ = try? await send("/integrations/\(Self.part(provider))/links/\(Self.part(sourceId))", method: "DELETE")
    }

    // MARK: Notion API

    func notionStatus() async throws -> NotionStatus {
        try await json(NotionStatus.self, "/integrations/notion/status")
    }

    func connectNotionToken(_ token: String) async throws -> NotionConnectResult {
        struct Body: Encodable { let token: String }
        let (data, status) = try await send("/integrations/notion/connect", method: "POST", body: Body(token: token))
        guard (200..<300).contains(status) else { throw parseServerError(data, fallback: "Could not connect Notion.") }
        return try JSONDecoder().decode(NotionConnectResult.self, from: data)
    }

    func startNotionOAuthURL() async throws -> URL {
        struct Resp: Decodable { let url: String }
        let (data, status) = try await send("/integrations/notion/oauth/start", method: "POST", body: [String: String]())
        guard (200..<300).contains(status) else { throw parseServerError(data, fallback: "Notion sign-in is not configured.") }
        let resp = try JSONDecoder().decode(Resp.self, from: data)
        guard let url = URL(string: resp.url) else { throw IntegrationAPIError(message: "Invalid Notion OAuth URL.") }
        return url
    }

    func disconnectNotion() async throws {
        let (data, status) = try await send("/integrations/notion", method: "DELETE")
        guard (200..<300).contains(status) else { throw parseServerError(data, fallback: "Could not disconnect Notion.") }
    }

    func searchNotion(query: String = "") async throws -> [NotionSearchItem] {
        struct Resp: Decodable { let items: [NotionSearchItem] }
        let path = query.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            ? "/integrations/notion/search"
            : "/integrations/notion/search?q=" + Self.part(query)
        let (data, status) = try await send(path)
        guard (200..<300).contains(status) else { throw parseServerError(data, fallback: "Notion search failed.") }
        return try JSONDecoder().decode(Resp.self, from: data).items
    }

    func pullNotionTarget(targetId: String, targetType: String, since: Int64? = nil, startCursor: String? = nil) async throws -> NotionPullResponse {
        struct Body: Encodable {
            let targetId: String
            let targetType: String
            let since: Int64?
            let startCursor: String?
        }
        let (data, status) = try await send(
            "/integrations/notion/pull",
            method: "POST",
            body: Body(targetId: targetId, targetType: targetType, since: (since ?? 0) > 0 ? since : nil, startCursor: startCursor)
        )
        guard (200..<300).contains(status) else { throw parseServerError(data, fallback: "Could not pull from Notion.") }
        return try JSONDecoder().decode(NotionPullResponse.self, from: data)
    }

    func downloadNotionMedia(url: String) async -> Data? {
        struct Body: Encodable { let url: String }
        guard let (data, status) = try? await send("/integrations/notion/media", method: "POST", body: Body(url: url)),
              (200..<300).contains(status), !data.isEmpty else { return nil }
        return data
    }

    // MARK: Google Photos Picker API

    func googlePhotosStatus() async throws -> GooglePhotosStatus {
        try await json(GooglePhotosStatus.self, "/integrations/google-photos/status")
    }

    func startGooglePhotosConnectURL() async throws -> URL {
        struct Resp: Decodable { let url: String }
        let (data, status) = try await send("/integrations/google-photos/connect", method: "POST", body: [String: String]())
        guard (200..<300).contains(status) else { throw parseServerError(data, fallback: "Google Photos is not configured on this server.") }
        let resp = try JSONDecoder().decode(Resp.self, from: data)
        guard let url = URL(string: resp.url) else { throw IntegrationAPIError(message: "Invalid Google Photos connect URL.") }
        return url
    }

    func disconnectGooglePhotos() async throws {
        let (data, status) = try await send("/integrations/google-photos", method: "DELETE")
        guard (200..<300).contains(status) else { throw parseServerError(data, fallback: "Could not disconnect Google Photos.") }
    }

    func createGooglePhotosSession() async throws -> GooglePhotosPickerSession {
        let (data, status) = try await send("/integrations/google-photos/session", method: "POST", body: [String: String]())
        guard (200..<300).contains(status) else { throw parseServerError(data, fallback: "Could not start Google Photos picker.") }
        return try JSONDecoder().decode(GooglePhotosPickerSession.self, from: data)
    }

    func pollGooglePhotosSession(sessionId: String, pageToken: String? = nil) async throws -> GooglePhotosPollResponse {
        var path = "/integrations/google-photos/session/" + Self.part(sessionId)
        if let pageToken, !pageToken.isEmpty { path += "?pageToken=" + Self.part(pageToken) }
        let (data, status) = try await send(path)
        guard (200..<300).contains(status) else { throw parseServerError(data, fallback: "Could not poll Google Photos session.") }
        return try JSONDecoder().decode(GooglePhotosPollResponse.self, from: data)
    }

    func closeGooglePhotosSession(sessionId: String) async {
        _ = try? await send("/integrations/google-photos/session/" + Self.part(sessionId), method: "DELETE")
    }

    func downloadGooglePickedMedia(baseUrl: String, type: String) async -> Data? {
        struct Body: Encodable { let baseUrl: String; let type: String }
        guard let (data, status) = try? await send("/integrations/google-photos/download", method: "POST", body: Body(baseUrl: baseUrl, type: type)),
              (200..<300).contains(status), !data.isEmpty else { return nil }
        return data
    }

    // MARK: Google Calendar & .ics Feed Sync

    func googleCalendarStatus() async throws -> GoogleCalendarStatus {
        try await json(GoogleCalendarStatus.self, "/integrations/google-calendar/status")
    }

    func startGoogleCalendarConnectURL() async throws -> URL {
        struct Resp: Decodable { let url: String }
        let (data, status) = try await send("/integrations/google-calendar/connect", method: "POST", body: [String: String]())
        guard (200..<300).contains(status) else { throw parseServerError(data, fallback: "Google Calendar is not configured on this server.") }
        let resp = try JSONDecoder().decode(Resp.self, from: data)
        guard let url = URL(string: resp.url) else { throw IntegrationAPIError(message: "Invalid Google Calendar connect URL.") }
        return url
    }

    func disconnectGoogleCalendar() async throws {
        let (data, status) = try await send("/integrations/google-calendar", method: "DELETE")
        guard (200..<300).contains(status) else { throw parseServerError(data, fallback: "Could not disconnect Google Calendar.") }
    }

    func listGoogleCalendars() async throws -> [GoogleCalendarInfo] {
        struct Resp: Decodable { let calendars: [GoogleCalendarInfo] }
        let (data, status) = try await send("/integrations/google-calendar/calendars")
        guard (200..<300).contains(status) else { throw parseServerError(data, fallback: "Could not load Google Calendars.") }
        return try JSONDecoder().decode(Resp.self, from: data).calendars
    }

    func pullGoogleCalendarEvents(calendarId: String, daysBack: Int = 30, daysAhead: Int = 180, timeZone: String? = nil) async throws -> [CalendarImport.Event] {
        struct Body: Encodable { let calendarId: String; let daysBack: Int; let daysAhead: Int; let timeZone: String? }
        struct Resp: Decodable { let events: [CalendarImport.Event] }
        let (data, status) = try await send("/integrations/google-calendar/pull", method: "POST", body: Body(calendarId: calendarId, daysBack: daysBack, daysAhead: daysAhead, timeZone: timeZone))
        guard (200..<300).contains(status) else { throw parseServerError(data, fallback: "Could not pull Google Calendar events.") }
        return try JSONDecoder().decode(Resp.self, from: data).events
    }

    func fetchIcsFeed(url: String) async throws -> String {
        struct Body: Encodable { let url: String }
        struct Resp: Decodable { let ics: String }
        let (data, status) = try await send("/integrations/ics/fetch", method: "POST", body: Body(url: url))
        guard (200..<300).contains(status) else { throw parseServerError(data, fallback: "Could not load calendar feed.") }
        return try JSONDecoder().decode(Resp.self, from: data).ics
    }

    // MARK: Web Clipper, Outgoing Calendar Feed & Google Drive Backup

    func clipWebUrl(url: String) async throws -> ClippedArticle {
        if ShortMediaLink.isDestructiveURL(url) {
            throw NSError(domain: "IntegrationsAPI", code: 400, userInfo: [NSLocalizedDescriptionKey: "Cannot clip destructive or management URLs."])
        }
        struct Body: Encodable { let url: String }
        let (data, status) = try await send("/clip-url", method: "POST", body: Body(url: url))
        guard (200..<300).contains(status) else { throw parseServerError(data, fallback: "Could not clip that webpage.") }
        return try JSONDecoder().decode(ClippedArticle.self, from: data)
    }

    func calendarFeedStatus() async throws -> CalendarFeedStatus {
        try await json(CalendarFeedStatus.self, "/export/calendar-feed/status")
    }

    func enableCalendarFeed(vaultId: String? = nil, rotate: Bool = false) async throws -> CalendarFeedStatus {
        struct Body: Encodable { let vaultId: String?; let rotate: Bool }
        let (data, status) = try await send("/export/calendar-feed/enable", method: "POST", body: Body(vaultId: vaultId, rotate: rotate))
        guard (200..<300).contains(status) else { throw parseServerError(data, fallback: "Could not enable calendar feed.") }
        return try JSONDecoder().decode(CalendarFeedStatus.self, from: data)
    }

    func disableCalendarFeed() async throws {
        let (data, status) = try await send("/export/calendar-feed", method: "DELETE")
        guard (200..<300).contains(status) else { throw parseServerError(data, fallback: "Could not disable calendar feed.") }
    }

    func driveBackupStatus() async throws -> DriveBackupStatus {
        try await json(DriveBackupStatus.self, "/drive/backup/status")
    }

    func uploadDriveBackup(jsonData: Data, filename: String? = nil) async throws -> DriveBackupUploadResult {
        let path = if let filename, !filename.isEmpty {
            "/drive/backup?filename=\(Self.part(filename))"
        } else {
            "/drive/backup"
        }
        let (data, status) = try await send(path, method: "POST", raw: jsonData, type: "application/json")
        guard (200..<300).contains(status) else {
            throw parseServerError(data, fallback: "Could not upload backup to Google Drive.", status: status)
        }
        return try JSONDecoder().decode(DriveBackupUploadResult.self, from: data)
    }
}
