import Foundation

public struct PttBoardPreset: Sendable, Hashable, Identifiable {
    public let board: String
    public let label: String
    public let category: String
    public var id: String { board }

    public init(board: String, label: String, category: String) {
        self.board = board
        self.label = label
        self.category = category
    }
}

public enum PttPushTone: String, Sendable {
    case boom, hot, warm, boo, neutral
}

public enum PttFeeds {
    public static let boardPresets: [PttBoardPreset] = [
        PttBoardPreset(board: "Gossiping", label: "八卦", category: "熱門"),
        PttBoardPreset(board: "Stock", label: "股板", category: "理財"),
        PttBoardPreset(board: "Soft_Job", label: "軟體工作", category: "科技"),
        PttBoardPreset(board: "Tech_Job", label: "科技業", category: "科技"),
        PttBoardPreset(board: "C_Chat", label: "西洽 ACG", category: "娛樂"),
        PttBoardPreset(board: "Lifeismoney", label: "省錢", category: "生活"),
        PttBoardPreset(board: "MobileComm", label: "手機通訊", category: "科技"),
        PttBoardPreset(board: "NBA", label: "NBA", category: "運動"),
        PttBoardPreset(board: "Baseball", label: "棒球", category: "運動"),
        PttBoardPreset(board: "Beauty", label: "表特", category: "熱門"),
        PttBoardPreset(board: "Japan_Travel", label: "日旅", category: "旅遊"),
        PttBoardPreset(board: "home-sale", label: "房板", category: "理財"),
    ]

    public static let minPushOptions: [(value: Int, label: String)] = [
        (0, "All posts"),
        (10, "≥ 10 推"),
        (30, "≥ 30 推"),
        (50, "≥ 50 推"),
        (100, "爆 (100+ 推)"),
    ]

    private static func isAsciiAlphaNum(_ scalar: UnicodeScalar) -> Bool {
        let v = scalar.value
        return (v >= 0x30 && v <= 0x39) || (v >= 0x41 && v <= 0x5A) || (v >= 0x61 && v <= 0x7A)
    }

    private static func isAsciiDigit(_ scalar: UnicodeScalar) -> Bool {
        scalar.value >= 0x30 && scalar.value <= 0x39
    }

    private static func isValidBoardName(_ s: String) -> Bool {
        guard !s.isEmpty, s.count <= 40, let first = s.unicodeScalars.first else { return false }
        guard isAsciiAlphaNum(first) else { return false }
        return s.unicodeScalars.allSatisfy { sc in
            isAsciiAlphaNum(sc) || sc == "_" || sc == "." || sc == "-"
        }
    }

    private static func boardFromPttPath(_ rawPath: String) -> String? {
        let noFrag = rawPath.split(separator: "#", maxSplits: 1).first.map(String.init) ?? rawPath
        let noQuery = noFrag.split(separator: "?", maxSplits: 1).first.map(String.init) ?? noFrag
        let comps = noQuery.split(separator: "/").map(String.init)
        guard !comps.isEmpty else { return nil }
        let head = comps[0].lowercased()
        if head == "bbs", comps.count >= 2, isValidBoardName(comps[1]) {
            if comps.count == 2 { return comps[1] }
            if comps.count == 3 {
                let tail = comps[2].lowercased()
                if tail.hasPrefix("index"), tail.hasSuffix(".html") {
                    let mid = tail.dropFirst(5).dropLast(5)
                    if mid.unicodeScalars.allSatisfy(isAsciiDigit) { return comps[1] }
                }
            }
            return nil
        }
        if head == "atom", comps.count == 2, comps[1].lowercased().hasSuffix(".xml") {
            let stem = String(comps[1].dropLast(4))
            return isValidBoardName(stem) ? stem : nil
        }
        return nil
    }

    public static func normalizeBoardName(_ raw: String) -> String? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        if isValidBoardName(trimmed) { return trimmed }
        if trimmed.lowercased().hasPrefix("/bbs/") || trimmed.lowercased().hasPrefix("bbs/") {
            return boardFromPttPath(trimmed)
        }
        let lower = trimmed.lowercased()
        let withScheme = (lower.hasPrefix("http://") || lower.hasPrefix("https://")) ? trimmed : "https://\(trimmed)"
        guard let url = URL(string: withScheme),
              let host = url.host()?.lowercased(),
              host == "www.ptt.cc" || host == "ptt.cc" else {
            return nil
        }
        return boardFromPttPath(url.path())
    }

    public static func isValidArticleURL(_ raw: String?) -> Bool {
        guard let raw else { return false }
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let url = URL(string: trimmed),
              let scheme = url.scheme?.lowercased(),
              scheme == "https" || scheme == "http",
              let host = url.host()?.lowercased(),
              host == "www.ptt.cc" || host == "ptt.cc" else {
            return false
        }
        let comps = url.path().split(separator: "/").map(String.init)
        guard comps.count == 3,
              comps[0].lowercased() == "bbs",
              isValidBoardName(comps[1]),
              comps[2].hasSuffix(".html") else {
            return false
        }
        let stem = String(comps[2].dropLast(5))
        let parts = stem.split(separator: ".", omittingEmptySubsequences: false)
        guard parts.count == 4,
              parts[0] == "M" || parts[0] == "G",
              (9...12).contains(parts[1].count),
              parts[1].unicodeScalars.allSatisfy(isAsciiDigit),
              parts[2] == "A",
              (1...8).contains(parts[3].count),
              parts[3].unicodeScalars.allSatisfy(isAsciiAlphaNum) else {
            return false
        }
        return true
    }

    public static func safeHttpURL(_ raw: String?) -> URL? {
        guard let raw else { return nil }
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let url = URL(string: trimmed),
              let scheme = url.scheme?.lowercased(),
              scheme == "http" || scheme == "https",
              let host = url.host(), !host.isEmpty,
              url.user() == nil, url.password() == nil else {
            return nil
        }
        return url
    }

    public static func extractAuthorId(_ raw: String?) -> String {
        guard let raw else { return "" }
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        let beforeParen = trimmed.split(separator: "(", maxSplits: 1).first.map(String.init) ?? trimmed
        let beforeSpace = beforeParen.split(separator: " ", maxSplits: 1).first.map(String.init) ?? beforeParen
        return beforeSpace.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    public static func formatPushLabel(_ score: Int) -> String {
        if score >= 100 { return "爆" }
        if score <= -100 { return "XX" }
        if score <= -10 { return "X\(min(9, (-score) / 10))" }
        if score > 0 { return String(score) }
        return ""
    }

    public static func pushTone(label: String?, score: Int?) -> PttPushTone {
        let clean = (label ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        if clean == "爆" || (score ?? Int.min) >= 100 { return .boom }
        if clean.lowercased().hasPrefix("x") || (score ?? Int.max) <= -10 { return .boo }
        let parsed = Int(clean)
        if (score ?? Int.min) >= 30 || (parsed ?? Int.min) >= 30 { return .hot }
        if (score ?? 0) > 0 || (parsed ?? 0) > 0 { return .warm }
        return .neutral
    }

    public static func platformLabel(_ platform: String) -> String {
        switch platform.lowercased() {
        case "instagram": "Instagram"
        case "threads": "Threads"
        case "x": "X"
        case "facebook": "Facebook"
        case "youtube": "YouTube"
        case "reddit": "Reddit"
        case "bluesky": "Bluesky"
        case "mastodon": "Mastodon"
        case "ptt": "PTT"
        case "rss": "RSS"
        default: "Web"
        }
    }

    public static func friendlyError(_ error: Error, fallback: String) -> String {
        if let apiErr = error as? APIError {
            switch apiErr {
            case .offline: return "You are offline — reconnect and try again."
            case .signedOut: return "Your session expired — sign in again."
            case .status: return fallback
            }
        }
        if let integrationErr = error as? IntegrationAPIError, !integrationErr.message.isEmpty {
            return integrationErr.message
        }
        let msg = error.localizedDescription.trimmingCharacters(in: .whitespacesAndNewlines)
        return msg.isEmpty ? fallback : msg
    }
}

/// Origin metadata stored on entries imported from a connected RSS / PTT / social feed.
public struct CardFeedSource: Sendable, Hashable {
    public let platform: String
    public let source: String?
    public let author: String?
    public let url: String?
    public let images: [String]
    public let externalId: String?
    public let pttBoard: String?
    public let pttPushLabel: String?
    public let pttPushScore: Int?
    public let pttCommentCount: Int?

    public init(
        platform: String,
        source: String? = nil,
        author: String? = nil,
        url: String? = nil,
        images: [String] = [],
        externalId: String? = nil,
        pttBoard: String? = nil,
        pttPushLabel: String? = nil,
        pttPushScore: Int? = nil,
        pttCommentCount: Int? = nil
    ) {
        self.platform = platform
        self.source = source
        self.author = author
        self.url = url
        self.images = images
        self.externalId = externalId
        self.pttBoard = pttBoard
        self.pttPushLabel = pttPushLabel
        self.pttPushScore = pttPushScore
        self.pttCommentCount = pttCommentCount
    }

    public var isPttArticle: Bool { PttFeeds.isValidArticleURL(url) }
    public var platformLabel: String { PttFeeds.platformLabel(platform) }

    public var json: JSONValue {
        var obj: [String: JSONValue] = ["platform": .string(platform)]
        if let source, !source.isEmpty { obj["source"] = .string(source) }
        if let author, !author.isEmpty { obj["author"] = .string(author) }
        if let url, !url.isEmpty { obj["url"] = .string(url) }
        if !images.isEmpty { obj["images"] = .array(images.map(JSONValue.string)) }
        if let externalId, !externalId.isEmpty { obj["externalId"] = .string(externalId) }
        if let pttBoard, !pttBoard.isEmpty { obj["pttBoard"] = .string(pttBoard) }
        if let pttPushLabel, !pttPushLabel.isEmpty { obj["pttPushLabel"] = .string(pttPushLabel) }
        if let pttPushScore { obj["pttPushScore"] = .int(Int64(pttPushScore)) }
        if let pttCommentCount { obj["pttCommentCount"] = .int(Int64(pttCommentCount)) }
        return .object(obj)
    }

    public init?(_ json: JSONValue?) {
        guard let obj = json?.objectValue,
              let platform = obj["platform"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines),
              !platform.isEmpty else {
            return nil
        }
        let images = obj["images"]?.arrayValue?
            .compactMap { $0.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { $0.hasPrefix("https://") } ?? []
        self.init(
            platform: platform,
            source: obj["source"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines).nilIfEmpty,
            author: obj["author"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines).nilIfEmpty,
            url: obj["url"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines).nilIfEmpty,
            images: images,
            externalId: obj["externalId"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines).nilIfEmpty,
            pttBoard: obj["pttBoard"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines).nilIfEmpty,
            pttPushLabel: obj["pttPushLabel"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines).nilIfEmpty,
            pttPushScore: obj["pttPushScore"]?.intValue.map(Int.init),
            pttCommentCount: obj["pttCommentCount"]?.intValue.map(Int.init)
        )
    }
}

public struct SpaceFeedItem: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let vaultId: String
    public let kind: String
    public let platform: String
    public let url: String?
    public let title: String
    public let intervalMinutes: Int
    public let nextPollAt: Int64
    public let lastPolledAt: Int64?
    public let lastError: String?
    public let lastItemCount: Int
    public let paused: Bool
    public let createdAt: Int64
    public let updatedAt: Int64
}

public struct SpaceFeedListResponse: Codable, Sendable, Equatable {
    public let feeds: [SpaceFeedItem]
}

public struct CreateSpaceFeedResponse: Codable, Sendable, Equatable {
    public let feed: SpaceFeedItem
    public let imported: Int?
    public let skipped: Int?
    public let token: String?
    public let pushUrl: String?
}

public struct SyncSpaceFeedResponse: Codable, Sendable, Equatable {
    public let feed: SpaceFeedItem
    public let imported: Int
    public let skipped: Int
}

public struct PttComment: Codable, Sendable, Equatable, Hashable {
    public let tag: String
    public let userId: String
    public let content: String
    public let time: String

    public init(tag: String, userId: String, content: String, time: String = "") {
        self.tag = tag
        self.userId = userId
        self.content = content
        self.time = time
    }
}

public struct PttCommentsResponse: Codable, Sendable, Equatable {
    public let board: String
    public let articleId: String
    public let url: String
    public let author: String
    public let authorId: String
    public let title: String
    public let publishedAt: Int64
    public let pushCount: Int
    public let booCount: Int
    public let arrowCount: Int
    public let netScore: Int
    public let pushLabel: String
    public let comments: [PttComment]
    public let fetchedAt: Int64
    public let cached: Bool
}

public struct FeedAiUsage: Codable, Sendable, Equatable {
    public let used: Int
    public let limit: Int
    public let remaining: Int
    public let resetsAt: String
}

public struct PttCommentsSummaryResponse: Codable, Sendable, Equatable {
    public let summary: String
    public let highlights: [String]
    public let contrarian: String
    public let commentCount: Int
    public let usage: FeedAiUsage
}

// MARK: - ServerAPI

public extension ServerAPI {
    private static func feedQueryPart(_ raw: String) -> String {
        raw.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed.subtracting(CharacterSet(charactersIn: "&=+?"))) ?? raw
    }

    private static func feedError(data: Data, status: Int) -> Error {
        struct ErrBody: Decodable { let error: String? }
        if let msg = (try? JSONDecoder().decode(ErrBody.self, from: data))?.error, !msg.isEmpty {
            return IntegrationAPIError(message: msg, status: status)
        }
        return APIError.status(status)
    }

    private func feedJson<T: Decodable>(_ type: T.Type, _ path: String, method: String = "GET", body: (any Encodable)? = nil) async throws -> T {
        let (data, status) = try await send(path, method: method, body: body)
        guard (200..<300).contains(status) else { throw Self.feedError(data: data, status: status) }
        return try JSONDecoder().decode(type, from: data)
    }

    func listSpaceFeeds(vaultId: String) async throws -> [SpaceFeedItem] {
        try await feedJson(SpaceFeedListResponse.self, "/vaults/\(Self.part(vaultId))/feeds").feeds
    }

    func createPttBoardFeed(
        vaultId: String,
        pttBoard: String,
        minPush: Int = 0,
        skipAnnouncements: Bool = true,
        title: String? = nil,
        intervalMinutes: Int = 30
    ) async throws -> CreateSpaceFeedResponse {
        struct Body: Encodable {
            let kind: String
            let platform: String
            let pttBoard: String
            let minPush: Int
            let skipAnnouncements: Bool
            let intervalMinutes: Int
            let title: String?
        }
        let cleanTitle = title?.trimmingCharacters(in: .whitespacesAndNewlines).nilIfEmpty
        return try await feedJson(
            CreateSpaceFeedResponse.self,
            "/vaults/\(Self.part(vaultId))/feeds",
            method: "POST",
            body: Body(
                kind: "rss",
                platform: "ptt",
                pttBoard: pttBoard,
                minPush: minPush,
                skipAnnouncements: skipAnnouncements,
                intervalMinutes: intervalMinutes,
                title: cleanTitle
            )
        )
    }

    func syncSpaceFeedNow(vaultId: String, feedId: String) async throws -> SyncSpaceFeedResponse {
        struct Empty: Encodable {}
        return try await feedJson(
            SyncSpaceFeedResponse.self,
            "/vaults/\(Self.part(vaultId))/feeds/\(Self.part(feedId))/sync",
            method: "POST",
            body: Empty()
        )
    }

    func deleteSpaceFeed(vaultId: String, feedId: String) async throws {
        let (data, status) = try await send("/vaults/\(Self.part(vaultId))/feeds/\(Self.part(feedId))", method: "DELETE")
        guard (200..<300).contains(status) else { throw Self.feedError(data: data, status: status) }
    }

    func pttComments(cardId: String, refresh: Bool = false) async throws -> PttCommentsResponse {
        let suffix = refresh ? "&refresh=1" : ""
        return try await feedJson(
            PttCommentsResponse.self,
            "/feeds/ptt/comments?cardId=\(Self.feedQueryPart(cardId))\(suffix)"
        )
    }

    func summarizePttComments(cardId: String, lang: String? = nil, refresh: Bool = false) async throws -> PttCommentsSummaryResponse {
        struct Body: Encodable {
            let cardId: String
            let lang: String?
            let refresh: Bool?
        }
        return try await feedJson(
            PttCommentsSummaryResponse.self,
            "/feeds/ptt/comments/summarize",
            method: "POST",
            body: Body(cardId: cardId, lang: lang?.trimmingCharacters(in: .whitespacesAndNewlines).nilIfEmpty, refresh: refresh ? true : nil)
        )
    }
}
