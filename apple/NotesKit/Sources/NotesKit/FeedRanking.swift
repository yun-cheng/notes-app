import Foundation

/// Why a post ranks where it does, and by how much.
public struct FeedRankReason: Sendable, Equatable {
    public let text: String
    public let delta: Int

    public init(text: String, delta: Int) {
        self.text = text
        self.delta = delta
    }
}

public struct RankedFeedItem: Sendable {
    public let card: Card
    public let ai: FeedCardAi?
    public let score: Int
    public let reasons: [FeedRankReason]
    public let vote: Int
}

/// Posts on one story, the best first, or a single post.
public struct FeedStory: Sendable, Identifiable {
    public let id: String
    public let clusterKey: String
    public let headline: String
    public let primary: RankedFeedItem
    public let related: [RankedFeedItem]
    public let labels: [String]
    public let platforms: [String]
    public let score: Int
    public let latestAt: Int64
    public var exploratory = false

    /// "Story cluster · 3 posts (PTT, Dcard)"
    public var ribbon: String? {
        guard !related.isEmpty else { return nil }
        return "Story cluster · \(related.count + 1) posts (\(platforms.map(PttFeeds.platformLabel).joined(separator: ", ")))"
    }

    public func toggleLabel(open: Bool) -> String {
        let n = related.count
        if open { return "Hide \(n) related \(n == 1 ? "post" : "posts")" }
        let on = headline.isEmpty ? "" : " on “\(headline.utf16Prefix(60))”"
        return "Show \(n) more \(n == 1 ? "take" : "takes")\(on)"
    }
}

/// How the feed's views score, group and order posts, as `src/domain/feedDigest.ts` and `src/domain/feedAdaptive.ts` do:
/// the same post has the same ★ and place on every platform. `spec/feeds-vectors.json` and
/// `spec/vectors/feed-stories.json` hold them to it.
public enum FeedRanking {
    private static let halfLifeMs = 36.0 * 3_600_000
    private static let storyWindowMs: Int64 = 7 * 86_400_000
    private static let dayMs = 86_400_000.0
    private static let priorA = 2.0, priorB = 2.0

    // MARK: - Engagement

    /// What's usual for a busy board, before enough of its posts are here to tell.
    private static let velocityPriors: [String: Double] = [
        "ptt:gossiping": 4.8, "ptt:stock": 3.6, "ptt:baseball": 3.8, "ptt:nba": 3.4, "ptt:c_chat": 2.6, "ptt:beauty": 2.4,
        "ptt:lifeismoney": 2.2, "ptt:mobilecomm": 1.8, "ptt:soft_job": 1.4, "ptt:tech_job": 1.6, "ptt:japan_travel": 1.3,
        "ptt:home-sale": 1.5,
        "dcard:trending": 6.5, "dcard:tech_job": 2.2, "dcard:softwareengineer": 1.6, "dcard:stock": 3.4, "dcard:money": 2.4,
        "dcard:job": 2.6, "dcard:house": 1.8, "dcard:3c": 2.0, "dcard:apple": 2.1, "dcard:relationship": 4.6,
        "dcard:mood": 4.2, "dcard:talk": 3.6, "dcard:funny": 4.0, "dcard:food": 2.5, "dcard:travel": 2.2, "dcard:acg": 2.3,
    ]

    private static func isRankable(_ card: Card) -> Bool {
        card.feed != nil && !card.deleted && !card.archived && !card.template
    }

    public static func velocityBaselines(_ cards: [Card], nowMs: Int64) -> [String: Double] {
        var buckets: [String: [Double]] = [:]
        for card in cards where isRankable(card) {
            guard let engagement = FeedDigest.computeRawEngagement(card.feed), engagement >= 0 else { continue }
            let key = FeedDigest.feedSourceKey(card.feed)
            guard !key.isEmpty else { continue }
            buckets[key, default: []].append(
                FeedDigest.computePostVelocity(engagement: engagement, ageMs: Double(max(0, nowMs - card.createdAt)))
            )
        }
        return buckets.reduce(into: [:]) { out, bucket in
            let prior = velocityPriors[bucket.key] ?? 2
            guard bucket.value.count >= 3 else { return out[bucket.key] = prior }
            let mid = bucket.value.sorted()[bucket.value.count / 2]
            let weight = min(0.8, Double(bucket.value.count) / 10)
            out[bucket.key] = max(0.35, mid * weight + prior * (1 - weight))
        }
    }

    static func velocityBoost(_ card: Card, baselines: [String: Double]?, nowMs: Int64) -> FeedRankReason? {
        guard let engagement = FeedDigest.computeRawEngagement(card.feed) else { return nil }
        if engagement <= -10 {
            let penalty = max(-8, round(engagement / 10))
            return FeedRankReason(text: penalty <= -3 ? "Heavily downvoted on source" : "", delta: penalty)
        }
        let velocity = FeedDigest.computePostVelocity(engagement: engagement, ageMs: Double(max(0, nowMs - card.createdAt)))
        let key = FeedDigest.feedSourceKey(card.feed)
        let baseline = baselines?[key] ?? velocityPriors[key] ?? 2
        let ratio = velocity / max(0.25, baseline)
        let delta = round(min(20, max(-3, log2(max(0.25, ratio)) * 7.5)))
        if delta >= 7 {
            var board = card.feed?.pttBoard?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            if board.isEmpty, card.feed?.platform == "dcard" {
                board = DcardFeeds.forumDisplayName(alias: card.feed?.dcardForum, explicitName: card.feed?.dcardForumName)
            }
            return FeedRankReason(text: board.isEmpty ? "Fast rising" : "Fast rising in \(board)", delta: delta)
        }
        return FeedRankReason(text: delta >= 3 ? "Heating up" : "", delta: delta)
    }

    // MARK: - Boards read often

    static func decayed(_ stat: FeedSourceStat, nowMs: Int64) -> (a: Double, b: Double) {
        let days = stat.seenAt > 0 ? max(0, Double(nowMs - stat.seenAt) / dayMs) : 0
        let decay = days > 0 ? pow(0.5, days / 30) : 1
        return (priorA + (stat.a - priorA) * decay, priorB + (stat.b - priorB) * decay)
    }

    /// What was learned about each board, from -2 to 2, as Feed algorithm's chips show it. Those that say too little are
    /// left out.
    public static func learnedSourceScores(_ stats: [String: FeedSourceStat], nowMs: Int64) -> [String: Double] {
        stats.compactMapValues { stat in
            let (a, b) = decayed(stat, nowMs: nowMs)
            guard a + b > 4.2 else { return nil }
            let score = floor((a / (a + b) - 0.5) * 400 + 0.5) / 100
            return abs(score) >= 0.08 ? score : nil
        }
    }

    static func sourceBoost(_ sourceKey: String, stats: [String: FeedSourceStat], weights: [String: Double], nowMs: Int64) -> FeedRankReason? {
        let key = FeedDigest.normalizeSourceKey(sourceKey)
        guard !key.isEmpty else { return nil }
        let explicit = weights[key] ?? 0
        var learned = 0.0, affinity = 0.0
        if let stat = stats[key] {
            let (a, b) = decayed(stat, nowMs: nowMs)
            let total = a + b, mean = a / total
            affinity = (mean - 0.5) * 26
            // A little more for a board seldom seen, unless it was turned down.
            let explore = explicit < 0 || mean < 0.45 ? 0 : min(4, (1.5 / max(4, total)).squareRoot() * 3)
            learned = min(15, max(-13, affinity + explore))
        }
        let delta = round(min(36, max(-36, explicit * 12 + learned)))
        guard abs(delta) >= 2 else { return nil }
        let label = FeedDigest.formatSourceKeyLabel(key)
        let text = if explicit != 0 {
            explicit > 0 ? "Boosted \(label)" : "Dialed down \(label)"
        } else if delta > 0 {
            affinity >= 2 ? "You often read \(label)" : "Exploring \(label)"
        } else {
            "Less engaged with \(label)"
        }
        return FeedRankReason(text: text, delta: delta)
    }

    // MARK: - Words read often

    private static let keywordStopwords: Set<String> = [
        "in", "on", "to", "of", "is", "it", "at", "by", "as", "an", "be", "do", "we", "he", "my", "so",
        "up", "no", "or", "if", "us", "am", "me", "go", "hi", "ok",
        "the", "and", "for", "with", "from", "that", "this", "have", "has", "had", "are", "was", "were",
        "will", "would", "could", "should", "about", "into", "over", "after", "before", "what", "when",
        "where", "which", "who", "why", "how", "your", "our", "their", "they", "them", "you", "not",
        "but", "out", "all", "any", "can", "just", "new", "more", "most", "some", "very", "than", "then",
        "now", "here", "there", "also", "only", "like", "make", "made", "get", "got", "one", "two", "first",
        "https", "http", "www", "com", "html", "re", "fw", "fwd", "ptt", "dcard",
        "請問", "大家", "可以", "什麼", "怎麼", "為什麼", "這樣", "這個", "那個", "不是", "沒有", "真的",
        "現在", "今天", "昨天", "明天", "一下", "一個", "一樣", "覺得", "應該", "還是", "因為", "所以",
        "但是", "如果", "已經", "開始", "出來", "問題", "分享", "心得", "新聞", "問卦", "請益", "情報",
        "討論", "閒聊", "公告", "爆卦", "求助", "推薦", "八卦", "台灣", "台北", "網友", "鄉民", "是不是",
        "低卡", "卡友", "原po", "微西斯", "黑特", "發問", "二更", "三更",
    ]
    private static let shortWords: Set<String> = [
        "ai", "ml", "js", "ts", "ui", "ux", "db", "os", "vr", "ar", "3d", "5g", "ev", "c#", "ci", "cd", "qa", "ip", "pr",
    ]

    static func keyword(_ raw: String) -> String {
        let clean = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            .replacing(#/^[#@]+/#, with: "").replacing(#/\s+/#, with: " ").lowercased().utf16Prefix(28)
        guard clean.utf16.count >= 2, !keywordStopwords.contains(clean), clean.contains(where: { !("0"..."9").contains($0) }) else { return "" }
        if clean.utf16.count == 2, clean.utf8.allSatisfy({ $0 < 0x80 }), !shortWords.contains(clean) { return "" }
        return clean
    }

    static func keywords(title: String, entities: [String], labels: [String]) -> [String] {
        var out: [String] = []
        func add(_ raw: String) {
            let k = keyword(raw)
            if !k.isEmpty, out.count < 10, !out.contains(k) { out.append(k) }
        }
        entities.forEach(add)
        labels.forEach(add)
        let clean = title.trimmingCharacters(in: .whitespacesAndNewlines)
            .replacing(#/^(?:(?:Re|Fw|Fwd):\s*)+/#.ignoresCase(), with: "")
            .replacing(#/^(?:\[[^\[\]]{1,12}\]\s*)+/#, with: "")
            .replacing(#/https?:\/\/\S+/#.ignoresCase(), with: " ")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        for match in clean.matches(of: #/(?:[a-z][a-z0-9_+#.\-]{1,23}|[0-9]+[a-z][a-z0-9_\-]{0,12})/#.ignoresCase()) {
            let word = String(match.output).replacing(#/[._\-]+$/#, with: "")
            if word.count >= 2 { add(word) }
        }
        for match in clean.matches(of: #/[\u{4e00}-\u{9fff}]{2,}/#) {
            let run = String(match.output)
            if run.count <= 4 {
                add(run)
            } else {
                add(String(run.prefix(3)))
                add(String(run.prefix(2)))
                add(String(run.suffix(2)))
            }
        }
        return out
    }

    static func keywordBoost(title: String, entities: [String], labels: [String], learned: [String: Double]) -> FeedRankReason? {
        guard !learned.isEmpty else { return nil }
        var sum = 0.0, best = 0.0, bestWord = ""
        for word in keywords(title: title, entities: entities, labels: labels) {
            guard let weight = learned[word], weight != 0 else { continue }
            let delta = weight * 9
            sum += delta
            if abs(delta) > abs(best) { (best, bestWord) = (delta, word) }
        }
        let delta = round(min(18, max(-14, sum)))
        guard abs(delta) >= 2, !bestWord.isEmpty else { return nil }
        return FeedRankReason(text: delta > 0 ? "Matches \"\(bestWord)\" you read" : "Often skipped \"\(bestWord)\"", delta: delta)
    }

    // MARK: - Meaning

    static func semanticBoost(_ vector: [Int8]?, liked: [Int8]?, disliked: [Int8]?) -> FeedRankReason? {
        guard let vector else { return nil }
        func similarity(_ other: [Int8]?) -> Double? {
            guard let other, other.count == vector.count else { return nil }
            return PhotoVision.cosineSimilarity(vector, other)
        }
        let raw: Double
        switch (similarity(liked), similarity(disliked)) {
        case let (pos?, neg?): raw = (pos - neg) * 58 + (pos - 0.48) * 18
        case let (pos?, nil): raw = (pos - 0.46) * 55
        case let (nil, neg?): raw = -(neg - 0.46) * 52
        case (nil, nil): return nil
        }
        let delta = round(min(20, max(-16, raw)))
        guard abs(delta) >= 3 else { return nil }
        return FeedRankReason(text: delta > 0 ? "Semantically similar to posts you read" : "Similar to posts you skipped", delta: delta)
    }

    // MARK: - The interest prompt

    struct Term {
        let text: String
        /// Whole words for Latin ones, so "ai" isn't found in "main".
        let word: NSRegularExpression?

        init(_ text: String) {
            self.text = text
            // JavaScript's `\b`: a Chinese character isn't part of a word, so "AI" is one in "台積電AI".
            let edge = "(?:(?<=[A-Za-z0-9_])(?![A-Za-z0-9_])|(?<![A-Za-z0-9_])(?=[A-Za-z0-9_]))"
            word = text.utf8.allSatisfy { $0 < 0x80 }
                ? try? NSRegularExpression(pattern: edge + NSRegularExpression.escapedPattern(for: text) + edge, options: .caseInsensitive)
                : nil
        }

        func matches(_ hay: String) -> Bool {
            guard let word else { return hay.contains(text) }
            return word.firstMatch(in: hay, range: NSRange(hay.startIndex..., in: hay)) != nil
        }
    }

    struct Terms {
        var positive: [Term] = []
        var negative: [Term] = []
    }

    private static let promptStopwords: Set<String> = [
        "more", "less", "no", "not", "without", "mute", "downrank", "avoid", "hide", "skip", "don't", "dont",
        "about", "with", "from", "that", "this", "like", "want", "read", "posts", "post", "articles", "news",
        "updates", "show", "only", "prefer", "focus", "and", "the", "for", "into", "over", "than", "very",
        "good", "high", "signal", "少看", "不要", "避免", "隱藏", "過濾", "多看", "喜歡",
    ]
    private static let negatives = "\\b(?:less|no|avoid|hide|skip|mute|downrank|without|don'?t|not)\\b|(?:少看|不要|避免|隱藏|過濾)"
    private static let negativeClause = try! NSRegularExpression(pattern: negatives, options: .caseInsensitive)
    private static let clauseEnd = try! NSRegularExpression(
        pattern: "[;\\n]+|,\\s*(?=\(negatives))|\\b(?:but|except)\\b", options: .caseInsensitive
    )
    private static let wordEnd = try! NSRegularExpression(pattern: "[,，、/|]+|\\s+")
    private static let wordTrim = try! NSRegularExpression(pattern: "^[^\\p{L}\\p{N}@#]+|[^\\p{L}\\p{N}]+$")

    static func promptWords(_ prompt: String) -> (positive: [String], negative: [String]) {
        let clean = prompt.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !clean.isEmpty else { return ([], []) }
        var positive: [String] = [], negative: [String] = []
        for clause in split(clean, at: clauseEnd) {
            let isNegative = negativeClause.firstMatch(in: clause, range: NSRange(clause.startIndex..., in: clause)) != nil
            for raw in split(clause, at: wordEnd) {
                let word = wordTrim.stringByReplacingMatches(in: raw, range: NSRange(raw.startIndex..., in: raw), withTemplate: "")
                guard word.utf16.count >= 2, !promptStopwords.contains(word) else { continue }
                if isNegative {
                    if !negative.contains(word), negative.count < 24 { negative.append(word) }
                } else if !positive.contains(word), positive.count < 24 {
                    positive.append(word)
                }
            }
        }
        return (positive, negative)
    }

    private static func split(_ text: String, at end: NSRegularExpression) -> [String] {
        var parts: [String] = [], from = text.startIndex
        for match in end.matches(in: text, range: NSRange(text.startIndex..., in: text)) {
            guard let range = Range(match.range, in: text) else { continue }
            parts.append(String(text[from..<range.lowerBound]))
            from = range.upperBound
        }
        return parts + [String(text[from...])]
    }

    static func terms(_ prompt: String) -> Terms {
        let words = promptWords(prompt)
        return Terms(positive: words.positive.map(Term.init), negative: words.negative.map(Term.init))
    }

    // MARK: - A post's score

    public static func authorKey(_ raw: String?) -> String {
        guard let raw, !raw.isEmpty, !FeedDisplay.isGenericAnonymousAuthor(raw) else { return "" }
        return raw.trimmingCharacters(in: .whitespacesAndNewlines)
            .replacing(#/^@+/#, with: "").replacing(#/\s+/#, with: " ").utf16Prefix(80).lowercased()
    }

    private static func author(_ card: Card) -> String? {
        [card.feed?.author, card.feed?.source].lazy.compactMap { $0 }.first { !$0.isEmpty }
    }

    public static func score(
        _ card: Card,
        ai: FeedCardAi?,
        profile: FeedTasteProfile,
        vote: Int,
        nowMs: Int64,
        baselines: [String: Double]? = nil
    ) -> RankedFeedItem {
        score(card, ai: ai, profile: profile, vote: vote, nowMs: nowMs, terms: terms(profile.interestPrompt), baselines: baselines)
    }

    private static func score(
        _ card: Card,
        ai: FeedCardAi?,
        profile: FeedTasteProfile,
        vote: Int,
        nowMs: Int64,
        terms: Terms,
        baselines: [String: Double]?,
        vector: [Int8]? = nil,
        liked: [Int8]? = nil,
        disliked: [Int8]? = nil
    ) -> RankedFeedItem {
        var reasons: [FeedRankReason] = []
        func add(_ reason: FeedRankReason?) -> Double {
            guard let reason, reason.delta != 0 else { return 0 }
            if !reason.text.isEmpty { reasons.append(reason) }
            return Double(reason.delta)
        }

        let quality = min(5, max(1, ai?.quality ?? 3))
        var score = Double(quality * 14)
        if ai != nil, quality != 3 {
            reasons.append(FeedRankReason(text: "\(quality > 3 ? "High" : "Low") signal (\(quality)/5)", delta: (quality - 3) * 14))
        }

        let ageMs = Double(max(0, nowMs - card.createdAt))
        let freshness = 28 * pow(0.5, ageMs / halfLifeMs)
        score += freshness
        if ageMs <= 6 * 3_600_000 { reasons.append(FeedRankReason(text: "Fresh", delta: round(freshness))) }

        let signals = FeedDigest.effectiveFeedCardSignals(card: card, ai: ai)
        if let kind = signals.kind {
            let explicit = profile.kindWeights[kind] ?? 0
            let usual: Double = explicit != 0 ? 0 : kind == "promo" ? -12 : kind == "deep-dive" ? 4 : 0
            let delta = explicit * 11 + (profile.learnedKinds[kind] ?? 0) * 6 + usual
            if abs(delta) >= 2 {
                score += delta
                reasons.append(FeedRankReason(text: FeedDigest.kindLabel(kind) ?? kind, delta: round(delta)))
            }
        }

        var labelSum = 0.0, bestLabel = "", bestDelta = 0.0, seen = Set<String>()
        for label in signals.labels {
            let key = FeedDigest.feedLabelKey(label)
            guard !key.isEmpty, seen.insert(key).inserted else { continue }
            let delta = (profile.labelWeights[key] ?? 0) * 13 + (profile.learnedLabels[key] ?? 0) * 8
            labelSum += delta
            if abs(delta) > abs(bestDelta) { (bestDelta, bestLabel) = (delta, label) }
        }
        labelSum = min(45, max(-45, labelSum))
        score += labelSum
        if !bestLabel.isEmpty, abs(labelSum) >= 2, (bestDelta > 0) == (labelSum > 0) {
            reasons.append(FeedRankReason(text: "#\(bestLabel)", delta: round(bestDelta)))
        }

        let who = authorKey(author(card))
        if !who.isEmpty {
            let delta = (profile.authorWeights[who] ?? 0) * 12 + (profile.learnedAuthors[who] ?? 0) * 7
            if abs(delta) >= 2 {
                score += delta
                reasons.append(FeedRankReason(text: author(card) ?? who, delta: round(delta)))
            }
        }

        if !terms.positive.isEmpty || !terms.negative.isEmpty {
            let hay = ([card.title, ai?.summary ?? ""] + signals.labels + (ai?.entities ?? [])
                + [card.feed?.author ?? "", Doc.plainText(card.content).utf16Prefix(400)]).joined(separator: " ").lowercased()
            if let hit = terms.positive.first(where: { $0.matches(hay) }) {
                score += add(FeedRankReason(text: "Matches \"\(hit.text)\"", delta: 14))
            }
            if let hit = terms.negative.first(where: { $0.matches(hay) }) {
                score += add(FeedRankReason(text: "Avoids \"\(hit.text)\"", delta: -18))
            }
        }

        if vote == 1 { score += add(FeedRankReason(text: "Liked", delta: 18)) }
        if vote == -1 { score += add(FeedRankReason(text: "Downvoted", delta: -38)) }
        if (card.pinnedAt ?? 0) > 0 { score += add(FeedRankReason(text: "Pinned", delta: 10)) }

        score += add(velocityBoost(card, baselines: baselines, nowMs: nowMs))
        score += add(sourceBoost(
            FeedDigest.feedSourceKey(card.feed), stats: profile.sourceStats ?? [:], weights: profile.sourceWeights ?? [:], nowMs: nowMs
        ))
        score += add(keywordBoost(
            title: card.title, entities: ai?.entities ?? [], labels: signals.labels, learned: profile.learnedKeywords ?? [:]
        ))
        score += add(semanticBoost(vector, liked: liked, disliked: disliked))

        reasons.sort { abs($0.delta) != abs($1.delta) ? abs($0.delta) > abs($1.delta) : $0.text < $1.text }
        return RankedFeedItem(card: card, ai: ai, score: round(score), reasons: Array(reasons.prefix(4)), vote: vote)
    }

    /// Whether the Visual Wall shows a post: it has a photo or video, or the AI calls it visual.
    public static func isVisual(_ card: Card, ai: FeedCardAi?) -> Bool {
        guard let feed = card.feed, isRankable(card) else { return false }
        return feed.images.contains { PttFeeds.safeHttpURL($0) != nil && !ShortMediaLink.isHostedURL($0) }
            || !Doc.photoIds(card.content).isEmpty
            || !ShortMediaLink.extractFromCard(card, limit: 1).isEmpty
            || ai?.kind == "visual"
    }

    // MARK: - Stories

    public struct Options: Sendable {
        /// Only posts with this topic.
        public var label: String?
        /// High Signal: only posts of quality 4 or 5.
        public var highSignalOnly = false
        /// Explore: posts outside what was boosted come first.
        public var explore = false
        /// For You's few picks from outside the reader's taste. One topic's posts have none.
        public var picksFromOutside = true
        public var vectors: [String: [Int8]] = [:]
        /// Posts scrolled past unopened, which go lower. Left out by the views that don't lower them.
        public var passes: [String: FeedPass] = [:]

        public init(
            label: String? = nil, highSignalOnly: Bool = false, explore: Bool = false, picksFromOutside: Bool = true,
            vectors: [String: [Int8]] = [:], passes: [String: FeedPass] = [:]
        ) {
            self.label = label
            self.picksFromOutside = picksFromOutside
            self.highSignalOnly = highSignalOnly
            self.explore = explore
            self.vectors = vectors
            self.passes = passes
        }
    }

    public static func stories(
        _ cards: [Card],
        ai: [String: FeedCardAi],
        profile: FeedTasteProfile,
        votes: [String: Int],
        nowMs: Int64,
        options: Options = Options()
    ) -> [FeedStory] {
        let label = options.label.map(FeedDigest.feedLabelKey) ?? ""
        let baselines = velocityBaselines(cards, nowMs: nowMs)
        let liked = options.explore ? nil : PhotoVision.decodeEmbedding(profile.posVec)
        let disliked = PhotoVision.decodeEmbedding(profile.negVec)
        let allTerms = terms(profile.interestPrompt)
        var scoring = profile, scoringTerms = allTerms
        if options.explore {
            // Only what was turned down counts, or the topics already boosted would come first here too.
            func down(_ weights: [String: Double]) -> [String: Double] { weights.filter { $0.value < 0 } }
            scoring = FeedTasteProfile(
                labelWeights: down(profile.labelWeights), authorWeights: down(profile.authorWeights),
                kindWeights: down(profile.kindWeights), sourceWeights: down(profile.sourceWeights ?? [:])
            )
            scoringTerms.positive = []
        }

        var scored: [RankedFeedItem] = []
        for card in cards where isRankable(card) {
            let cardAi = ai[card.id]
            if !label.isEmpty, cardAi?.labels.contains(where: { FeedDigest.feedLabelKey($0) == label }) != true { continue }
            if options.highSignalOnly, (cardAi?.quality ?? 0) < 4 { continue }
            let vote = votes[card.id] ?? 0
            if options.explore, isLeftOutOfExplore(card, ai: cardAi, vote: vote, profile: profile, terms: allTerms) { continue }
            var item = score(
                card, ai: cardAi, profile: scoring, vote: options.explore ? 0 : vote, nowMs: nowMs, terms: scoringTerms,
                baselines: baselines, vector: options.vectors[card.id], liked: liked, disliked: disliked
            )
            if options.explore { item = exploring(item, vote: vote, profile: profile) }
            scored.append(item)
        }

        let stories = grouped(scored, passes: options.passes).sorted(by: storyOrder)
        if options.explore {
            return stories.map { story in
                var story = story
                story.exploratory = story.primary.ai != nil
                    && !story.labels.contains { (profile.labelWeights[FeedDigest.feedLabelKey($0)] ?? 0) > 0 }
                    && (profile.authorWeights[authorKey(author(story.primary.card))] ?? 0) <= 0
                return story
            }
        }
        return label.isEmpty && options.picksFromOutside ? withPicksFromOutside(stories, profile: profile, passes: options.passes) : stories
    }

    private static func isLeftOutOfExplore(_ card: Card, ai: FeedCardAi?, vote: Int, profile: FeedTasteProfile, terms: Terms) -> Bool {
        if vote == -1 { return true }
        if let ai, ai.quality < 3 || ai.kind == "promo" || (profile.kindWeights[ai.kind] ?? 0) < 0 { return true }
        let who = authorKey(author(card))
        if (profile.authorWeights[who] ?? 0) < 0 || (profile.learnedAuthors[who] ?? 0) < -0.2 { return true }
        if (profile.sourceWeights?[FeedDigest.feedSourceKey(card.feed)] ?? 0) < 0 { return true }
        for label in ai?.labels ?? [] {
            let key = FeedDigest.feedLabelKey(label)
            if (profile.labelWeights[key] ?? 0) < 0 || (profile.learnedLabels[key] ?? 0) < -0.2 { return true }
        }
        guard !terms.negative.isEmpty else { return false }
        let hay = "\(card.title) \(ai?.summary ?? "") \((ai?.labels ?? []).joined(separator: " ")) \(Doc.plainText(card.content).utf16Prefix(300))"
            .lowercased()
        return terms.negative.contains { $0.matches(hay) }
    }

    private static func exploring(_ item: RankedFeedItem, vote: Int, profile: FeedTasteProfile) -> RankedFeedItem {
        var reasons = item.reasons, delta = 0
        // One not summarized yet stays, but gets no lift over those known to be good.
        if let ai = item.ai {
            let who = authorKey(author(item.card)), keys = ai.labels.map(FeedDigest.feedLabelKey)
            let boosted = keys.contains { (profile.labelWeights[$0] ?? 0) > 0 } || (profile.authorWeights[who] ?? 0) > 0
            let learned = keys.contains { (profile.learnedLabels[$0] ?? 0) >= 0.6 } || (profile.learnedAuthors[who] ?? 0) >= 0.6
            delta = boosted ? -18 : learned ? 8 : 22
            let text = boosted ? "Already in your usual boosted topics"
                : learned ? "Under-explored angle" : "Fresh perspective · outside your usual topics"
            reasons.insert(FeedRankReason(text: text, delta: delta), at: 0)
        }
        return RankedFeedItem(card: item.card, ai: item.ai, score: item.score + delta, reasons: Array(reasons.prefix(4)), vote: vote)
    }

    /// The AI's name for the story, or for a PTT post its title without "Re:" and its category.
    private static func storyKey(_ item: RankedFeedItem) -> String {
        let named = clusterKey(item.ai?.clusterKey)
        guard named.isEmpty, item.card.feed?.platform == "ptt" else { return named }
        let board = item.card.feed?.pttBoard?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        var title = item.card.title.replacing(#/\s+/#, with: " ").trimmingCharacters(in: .whitespacesAndNewlines)
        guard !board.isEmpty else { return "" }
        for _ in 0..<8 {
            guard let prefix = title.prefixMatch(of: #/(?:Re:\s*|Fw:\s*|\[Fw\]\s*)/#.ignoresCase()) else { break }
            title = String(title[prefix.range.upperBound...]).trimmingCharacters(in: .whitespaces)
        }
        guard title.utf16.count >= 2 else { return "" }
        let slug = clusterKey(title.replacing(#/^\[[^\[\]]{1,16}\]\s*/#, with: ""))
        return slug.utf16.count >= 2 ? "ptt:\(clusterKey(board)):\(slug)" : ""
    }

    static func clusterKey(_ raw: String?) -> String {
        (raw ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            .replacing(#/[^a-z0-9\u{4e00}-\u{9fff}\u{3040}-\u{30ff}\u{ac00}-\u{d7af}]+/#, with: "-")
            .replacing(#/^-+|-+$/#, with: "")
            .utf16Prefix(64)
    }

    private static func newerFirst(_ a: RankedFeedItem, _ b: RankedFeedItem) -> Bool {
        a.card.createdAt != b.card.createdAt ? a.card.createdAt > b.card.createdAt : a.card.id < b.card.id
    }

    private static func storyOrder(_ a: FeedStory, _ b: FeedStory) -> Bool {
        if a.score != b.score { return a.score > b.score }
        return a.latestAt != b.latestAt ? a.latestAt > b.latestAt : a.id < b.id
    }

    private static func grouped(_ items: [RankedFeedItem], passes: [String: FeedPass]) -> [FeedStory] {
        var groups: [(key: String, items: [RankedFeedItem])] = []
        var byKey: [String: [Int]] = [:]
        for item in items.sorted(by: newerFirst) {
            let key = storyKey(item)
            if !key.isEmpty, let at = byKey[key]?.first(where: {
                abs(groups[$0].items[0].card.createdAt - item.card.createdAt) <= storyWindowMs
            }) {
                groups[at].items.append(item)
            } else {
                if !key.isEmpty { byKey[key, default: []].append(groups.count) }
                groups.append((key, [item]))
            }
        }
        return groups.map { story($0.items, key: $0.items.count > 1 ? $0.key : "", passes: passes) }
    }

    /// What scrolling past a post takes off it. Not one that's liked or pinned.
    private static func passPenalty(_ item: RankedFeedItem, passes: [String: FeedPass]) -> FeedRankReason? {
        item.vote == 1 || item.card.pinnedAt != nil ? nil : passes[item.card.id]?.penalty(for: item.card.feed)
    }

    private static func story(_ items: [RankedFeedItem], key: String, passes: [String: FeedPass]) -> FeedStory {
        let ordered = items.sorted { $0.score != $1.score ? $0.score > $1.score : newerFirst($0, $1) }
        var primary = ordered[0]
        // The whole story goes lower, not only the post shown for it: otherwise another post of it would take its place.
        if let penalty = passPenalty(primary, passes: passes) {
            let reasons = ([penalty] + primary.reasons.prefix(3)).enumerated()
                .sorted { abs($0.element.delta) != abs($1.element.delta) ? abs($0.element.delta) > abs($1.element.delta) : $0.offset < $1.offset }
            primary = RankedFeedItem(
                card: primary.card, ai: primary.ai, score: primary.score + penalty.delta, reasons: reasons.map(\.element), vote: primary.vote
            )
        }
        var labels: [String] = [], labelKeys = Set<String>(), platforms: [String] = [], sources = Set<String>()
        for item in ordered {
            let raw = item.card.feed?.platform ?? "", platform = FeedDigest.supportedPlatforms.contains(raw) ? raw : "web"
            if !platforms.contains(platform) { platforms.append(platform) }
            let source = authorKey(author(item.card) ?? platform)
            if !source.isEmpty { sources.insert("\(platform):\(source)") }
            for label in item.ai?.labels ?? [] {
                let key = FeedDigest.feedLabelKey(label)
                if !key.isEmpty, labelKeys.insert(key).inserted { labels.append(label) }
            }
        }
        let named = ordered.lazy.compactMap { $0.ai?.clusterTitle }.first { !$0.isEmpty }
        return FeedStory(
            id: key.isEmpty ? "card:\(primary.card.id)" : "cluster:\(key):\(primary.card.id)",
            clusterKey: key,
            headline: named ?? (primary.card.title.isEmpty ? primary.ai?.summary ?? "" : primary.card.title),
            primary: primary,
            related: Array(ordered.dropFirst()),
            labels: Array(labels.prefix(5)),
            platforms: platforms,
            // A story told by several is worth more.
            score: primary.score + min(12, max(0, sources.count - 1) * 4),
            latestAt: ordered.map(\.card.createdAt).max() ?? primary.card.createdAt
        )
    }

    /// For You's few picks from outside the reader's taste, spread among the rest.
    private static func withPicksFromOutside(_ stories: [FeedStory], profile: FeedTasteProfile, passes: [String: FeedPass]) -> [FeedStory] {
        var share = profile.serendipity
        if share == 0.15, let budget = profile.readingBudget, let paced = pacedSerendipity(budget) { share = paced }
        share = (min(0.5, max(0, share)) * 100).rounded() / 100
        // Taken from, and spread over, the posts not scrolled past. Those passed are mostly at the end, where they'd leave nothing
        // else to pick from, and a pick spaced out over them would end up below what's been seen.
        let unpassed = passes.isEmpty ? stories : stories.filter { passPenalty($0.primary, passes: passes) == nil }
        guard share > 0, unpassed.count >= 6 else { return stories }
        let count = Double(unpassed.count)
        let wanted = max(1, min(4, Int(count * share)))
        let main = min(unpassed.count, max(4, Int(count * (1 - share))))
        let picked = unpassed[main...].filter { story in
            let item = story.primary
            if item.vote == -1 { return false }
            if let ai = item.ai, ai.quality < 3 || ai.kind == "promo" || (profile.kindWeights[ai.kind] ?? 0) < 0 { return false }
            if (profile.authorWeights[authorKey(author(item.card))] ?? 0) < 0 { return false }
            if (profile.sourceWeights?[FeedDigest.feedSourceKey(item.card.feed)] ?? 0) < 0 { return false }
            return !story.labels.contains {
                let key = FeedDigest.feedLabelKey($0)
                return (profile.labelWeights[key] ?? 0) != 0 || (profile.learnedLabels[key] ?? 0) < -0.2
            }
        }.prefix(wanted)
        guard !picked.isEmpty else { return stories }
        let ids = Set(picked.map(\.id)), base = stories.filter { !ids.contains($0.id) }
        let step = min(max(2, Int(1 / max(0.1, share))), max(2, (unpassed.count - picked.count) / (picked.count + 1)))
        let lastUnpassed = unpassed.last { !ids.contains($0.id) }?.id
        var rest = picked.map { story in
            var story = story
            story.exploratory = true
            return story
        }[...]
        var out: [FeedStory] = []
        for (i, story) in base.enumerated() {
            out.append(story)
            if (i + 1) % step == 0, let next = rest.popFirst() { out.append(next) }
            if story.id == lastUnpassed {
                out += rest
                rest = []
            }
        }
        return out
    }

    /// More from outside for someone who reads a lot. Nil when nothing has been read yet.
    static func pacedSerendipity(_ budget: FeedReadingBudget) -> Double? {
        budget.dailyReads > 0 ? budget.pace.serendipity : nil
    }

    // MARK: - A steady order

    /// The stories in the order they were first shown in, whatever they'd score now, with new ones after them.
    public static func keepingOrder(_ stories: [FeedStory], of shown: [String]) -> [FeedStory] {
        let places = Dictionary(shown.enumerated().map { ($1, $0) }, uniquingKeysWith: min)
        let keyed = stories.enumerated().map { at, story in
            (story, places[story.primary.card.id] ?? story.related.compactMap { places[$0.card.id] }.min(), at)
        }
        return keyed.sorted { a, b in
            switch (a.1, b.1) {
            case let (x?, y?): x != y ? x < y : a.2 < b.2
            case (_?, nil): true
            case (nil, _?): false
            case (nil, nil): a.2 < b.2
            }
        }.map(\.0)
    }

    /// Latest first by when any post of the story was read or saved.
    public static func byTime(_ stories: [FeedStory], times: [String: Int64]) -> [FeedStory] {
        func time(_ story: FeedStory) -> Int64 { ([story.primary] + story.related).map { times[$0.card.id] ?? 0 }.max() ?? 0 }
        return stories.map { ($0, time($0)) }.sorted { a, b in
            if a.1 != b.1 { return a.1 > b.1 }
            if a.0.score != b.0.score { return a.0.score > b.0.score }
            return a.0.primary.card.createdAt > b.0.primary.card.createdAt
        }.map(\.0)
    }

    /// As JavaScript's `Math.round`: a half goes up.
    private static func round(_ value: Double) -> Int { Int((value + 0.5).rounded(.down)) }
}

extension String {
    /// The first `count` UTF-16 units, as JavaScript's `slice` counts.
    func utf16Prefix(_ count: Int) -> String {
        utf16.count <= count ? self : String(decoding: utf16.prefix(count), as: UTF16.self)
    }
}
