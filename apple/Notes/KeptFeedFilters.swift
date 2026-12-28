import NotesKit

enum FeedStreamSortMode: String, CaseIterable {
    case newest = "Newest"
    case hot = "Hot"
    case oldest = "Oldest"
}

enum FeedGenderFilter: String, CaseIterable {
    case all = ""
    case male = "M"
    case female = "F"
    case other = "other"

    var menuLabel: String {
        switch self {
        case .all: "All genders"
        case .male: "Male (藍頭)"
        case .female: "Female (粉頭)"
        case .other: "Other / Unspecified"
        }
    }
}

/// What a feed is narrowed to and sorted by. Nil is the feed's own default.
struct FeedFilters: Equatable {
    var mode: FeedNewsroomMode?
    var read: FeedReadFilter?
    var source: String?
    var category: String?
    var time: FeedTimeRange = .all
    var gender: FeedGenderFilter = .all
    var pinnedOnly = false
    var savedOnly = false
    var readSort: FeedReadSort = .time
    var latestSort: FeedStreamSortMode = .newest
}

/// Each feed's filters and sort while the app is open, for coming back to it from a post, a page or another space.
/// Sensitive, a topic and the search aren't kept, so they never show again unasked.
@MainActor
final class KeptFeedFilters {
    static let shared = KeptFeedFilters()
    private var kept: [String: FeedFilters] = [:]

    func of(_ feed: String) -> FeedFilters { kept[feed] ?? FeedFilters() }

    func keep(_ feed: String, _ filters: FeedFilters) {
        kept[feed] = filters == FeedFilters() ? nil : filters
    }

    func clear() { kept = [:] }
}
