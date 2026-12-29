import Foundation

/// What the new space page's feed side has picked and typed, as the web's `BuildFeedSpaceInput`.
public struct FeedSpaceChoice: Sendable, Equatable {
    public var source: String
    public var pttBoards: [String]
    public var pttTyped: String
    public var dcardBoards: [String]
    public var dcardTyped: String
    public var url: String
    public var subreddit: String
    public var name: String

    public init(
        source: String, pttBoards: [String] = [], pttTyped: String = "", dcardBoards: [String] = [], dcardTyped: String = "",
        url: String = "", subreddit: String = "", name: String = ""
    ) {
        self.source = source
        self.pttBoards = pttBoards
        self.pttTyped = pttTyped
        self.dcardBoards = dcardBoards
        self.dcardTyped = dcardTyped
        self.url = url
        self.subreddit = subreddit
        self.name = name
    }

    public var preset: FeedSourcePreset {
        PttFeeds.feedSourceCatalog.first { $0.id == source } ?? PttFeeds.feedSourceCatalog[0]
    }

    /// Whether making it ends with a token to copy into the browser extension or a script.
    public var givesToken: Bool { preset.mode == "push" || (preset.mode == "dcard" && url.isBlank) }

    /// The name offered while none has been typed.
    public var suggestedName: String {
        switch preset.mode {
        case "ptt":
            let boards = PttFeeds.boardChoice(picked: pttBoards, typed: pttTyped).boards
            return boards.count == 1 ? "PTT \(boards[0])" : preset.defaultSpaceName
        case "dcard":
            let boards = DcardFeeds.boardChoice(picked: dcardBoards, typed: dcardTyped).boards
            return boards.count == 1 ? NewFeedSpace.dcardTitle(boards[0]) : preset.defaultSpaceName
        default:
            return PttFeeds.suggestFeedSpaceName(presetId: source, url: url, subreddit: subreddit)
        }
    }
}

/// A space for feeds as it's to be made, as the web's `buildFeedSpacePayload`.
public struct NewFeedSpace: Sendable, Equatable {
    /// One source to add to the space once it's made.
    public struct Source: Sendable, Equatable {
        public var kind: String
        public var platform: String?
        public var pttBoard: String?
        public var url: String?
        public var title: String?
    }

    /// Why what was picked can't be made, in words to show.
    public struct Problem: Error, Equatable {
        public let message: String
    }

    /// Untouched posts go after this long, unless it's changed in the space's settings.
    public static let retentionDays = 14
    public static let maxPttBoards = 12

    public var name: String
    public var sources: [Source]
    public var dcardBoards: [String] = []

    public init(_ choice: FeedSpaceChoice) throws(Problem) {
        let preset = choice.preset
        let named = String(choice.name.trimmingCharacters(in: .whitespacesAndNewlines).prefix(80))
        name = named.isEmpty ? choice.suggestedName : named
        switch preset.mode {
        case "ptt":
            let (boards, invalid) = PttFeeds.boardChoice(picked: choice.pttBoards, typed: choice.pttTyped)
            if let invalid { throw Problem(message: "“\(invalid)” isn't a valid PTT board name (e.g. Gossiping, Stock, Soft_Job).") }
            if boards.count > Self.maxPttBoards {
                throw Problem(message: "Pick up to \(Self.maxPttBoards) PTT boards at once (you can add more later in Space Settings).")
            }
            if boards.isEmpty { throw Problem(message: "Pick at least one PTT board above or enter a board name (e.g. Gossiping, Stock, Soft_Job).") }
            sources = boards.map { Source(kind: "rss", platform: "ptt", pttBoard: $0) }
        case "dcard":
            let (boards, invalid) = DcardFeeds.boardChoice(picked: choice.dcardBoards, typed: choice.dcardTyped)
            if let invalid { throw Problem(message: "“\(invalid)” isn't a valid Dcard forum alias or URL (e.g. tech_job, stock, 科技業).") }
            if boards.count > DcardFeeds.maxBoards { throw Problem(message: "Pick up to \(DcardFeeds.maxBoards) Dcard forums for one space.") }
            let title = boards.count == 1 ? Self.dcardTitle(boards[0]) : nil
            if choice.url.isBlank {
                sources = [Source(kind: "push", platform: "dcard", title: title ?? "Dcard Browser Bridge")]
            } else {
                let url = try Self.address(choice)
                if DcardFeeds.isDirectDcardHost(url) {
                    throw Problem(message: "Direct www.dcard.tw URLs are blocked by Cloudflare on the server. Leave the RSSHub URL blank to create a Browser Extension Push Bridge instead, or paste your self-hosted RSSHub Dcard URL.")
                }
                sources = [Source(kind: "rss", platform: "dcard", url: url, title: title ?? "Dcard RSSHub")]
            }
            dcardBoards = boards
        case "reddit":
            guard let sub = PttFeeds.normalizeRedditSubreddit(choice.subreddit) else {
                throw Problem(message: "Enter a valid subreddit name (e.g. LocalLLaMA or r/programming).")
            }
            sources = [Source(kind: "rss", platform: "reddit", url: "https://www.reddit.com/r/\(sub)/.rss", title: "r/\(sub)")]
        case "rss":
            // The server tells what kind of site it is.
            sources = [Source(kind: "rss", platform: preset.id == "youtube" ? "youtube" : nil, url: try Self.address(choice))]
        default:
            sources = [Source(kind: "push", platform: preset.platform, title: preset.id == "ptt-live" ? "PyPtt Real-Time Bridge" : "\(preset.name) Push Bridge")]
        }
    }

    static func dcardTitle(_ alias: String) -> String { "Dcard \(DcardFeeds.forumDisplayName(alias: alias))" }

    private static func address(_ choice: FeedSpaceChoice) throws(Problem) -> String {
        let youtube = choice.source == "youtube"
        if choice.url.isBlank {
            throw Problem(message: youtube ? "Paste a YouTube channel URL, @handle, or channel feed URL." : "Paste a website, RSS, Atom, JSON Feed, or RSSHub URL.")
        }
        guard let url = PttFeeds.normalizeFeedURL(choice.url, presetId: choice.source) else {
            throw Problem(message: youtube ? "Enter a valid YouTube channel URL or @handle (e.g. @3blue1brown)." : "Enter a valid public http(s) URL.")
        }
        return url.absoluteString
    }
}

private extension String {
    var isBlank: Bool { allSatisfy(\.isWhitespace) }
}
