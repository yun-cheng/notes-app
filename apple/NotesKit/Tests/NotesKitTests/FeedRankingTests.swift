import Foundation
import Testing
@testable import NotesKit

/// `spec/vectors/feed-stories.json`, which the web and Android run too.
@Suite struct FeedRankingTests {
    private struct Vectors: Decodable {
        struct Post: Decodable {
            struct Ai: Decodable {
                let quality: Int, kind: String, labels: [String], summary: String
                let clusterKey: String, clusterTitle: String, entities: [String]
            }
            let id: String, title: String, body: String, ageHours: Double
            let pinned: Bool?, feed: JSONValue, ai: Ai?, vote: Int?, vector: String?
        }
        struct Stat: Decodable { let a: Double, b: Double, elapsedDays: Double }
        struct Profile: Decodable {
            let interestPrompt: String?, serendipity: Double?, posVec: String?, negVec: String?
            let labelWeights: [String: Double]?, authorWeights: [String: Double]?, kindWeights: [String: Double]?
            let sourceWeights: [String: Double]?, learnedLabels: [String: Double]?, learnedAuthors: [String: Double]?
            let learnedKinds: [String: Double]?, learnedKeywords: [String: Double]?, sourceStats: [String: Stat]?
            let readingBudget: FeedReadingBudget?
        }
        struct Story: Decodable, Equatable {
            struct Item: Decodable, Equatable { let id: String, score: Int, reasons: [String] }
            let id: String, headline: String, score: Int, posts: [Item], labels: [String], platforms: [String], exploratory: Bool
        }
        struct Case: Decodable {
            let name: String, profile: String, label: String?, highSignalOnly: Bool?, explore: Bool?, passes: [String: FeedPass]?, expected: [Story]
        }
        struct Kept: Decodable { let profile: String, shown: [String], expected: [String] }
        struct Timed: Decodable { let profile: String, times: [String: Int64], expected: [String] }
        let nowIso: String, cards: [Post], profiles: [String: Profile], cases: [Case], keepingOrder: Kept, byTime: Timed
    }

    private let spec: Vectors
    private let nowMs: Int64

    init() throws {
        spec = try SpecVectorsTests.loadVector("feed-stories.json", as: Vectors.self)
        nowMs = Int64(try Date(spec.nowIso, strategy: .iso8601).timeIntervalSince1970 * 1000)
    }

    private func stories(_ name: String, label: String? = nil, highSignalOnly: Bool = false, explore: Bool = false, passes: [String: FeedPass] = [:]) throws -> [FeedStory] {
        let p = try #require(spec.profiles[name])
        let profile = FeedTasteProfile(
            interestPrompt: p.interestPrompt ?? "", labelWeights: p.labelWeights ?? [:], authorWeights: p.authorWeights ?? [:],
            kindWeights: p.kindWeights ?? [:], sourceWeights: p.sourceWeights, learnedLabels: p.learnedLabels ?? [:],
            learnedAuthors: p.learnedAuthors ?? [:], learnedKinds: p.learnedKinds ?? [:], learnedKeywords: p.learnedKeywords,
            sourceStats: p.sourceStats?.mapValues { FeedSourceStat(a: $0.a, b: $0.b, seenAt: nowMs - Int64($0.elapsedDays * 86_400_000)) },
            posVec: p.posVec, negVec: p.negVec, readingBudget: p.readingBudget, serendipity: p.serendipity ?? 0.15
        )
        let cards = spec.cards.map { c in
            let at = nowMs - Int64(c.ageHours * 3_600_000)
            var payload: [String: JSONValue] = [
                "type": .string("note"), "title": .string(c.title), "createdAt": .int(at), "feed": c.feed,
                "content": .object(["type": .string("doc"), "content": .array([
                    .object(["type": .string("paragraph"), "content": .array([
                        .object(["type": .string("text"), "text": .string(c.body)]),
                    ])]),
                ])]),
            ]
            if c.pinned == true { payload["pinnedAt"] = .int(at) }
            return Card(id: c.id, vaultId: "v-feeds", updatedAt: at, deleted: false, seq: 1, payload: payload)
        }
        let ai = spec.cards.reduce(into: [String: FeedCardAi]()) { out, c in
            guard let a = c.ai else { return }
            out[c.id] = FeedCardAi(
                cardId: c.id, vaultId: "v-feeds", lang: "en", labels: a.labels, summary: a.summary, clusterKey: a.clusterKey,
                clusterTitle: a.clusterTitle, kind: a.kind, quality: a.quality, entities: a.entities, updatedAt: nowMs
            )
        }
        return FeedRanking.stories(
            cards, ai: ai, profile: profile, votes: spec.cards.reduce(into: [:]) { $0[$1.id] = $1.vote }, nowMs: nowMs,
            options: FeedRanking.Options(
                label: label, highSignalOnly: highSignalOnly, explore: explore,
                vectors: spec.cards.reduce(into: [:]) { $0[$1.id] = PhotoVision.decodeEmbedding($1.vector) },
                passes: passes
            )
        )
    }

    private func ids(_ stories: [FeedStory]) -> [String] { stories.map(\.primary.card.id) }

    @Test func ranksAndGroupsAsTheWebDoes() throws {
        #expect(!spec.cases.isEmpty)
        for c in spec.cases {
            let got = try stories(
                c.profile, label: c.label, highSignalOnly: c.highSignalOnly ?? false, explore: c.explore ?? false, passes: c.passes ?? [:]
            ).map { s in
                Vectors.Story(
                    id: s.id, headline: s.headline, score: s.score,
                    posts: ([s.primary] + s.related).map { .init(id: $0.card.id, score: $0.score, reasons: $0.reasons.map(\.text)) },
                    labels: s.labels, platforms: s.platforms, exploratory: s.exploratory
                )
            }
            #expect(got.map(\.id) == c.expected.map(\.id), "\(c.name)")
            for (a, b) in zip(got, c.expected) { #expect(a == b, "\(c.name)") }
        }
    }

    @Test func keepsTheOrderFirstShownWithNewStoriesAfterIt() throws {
        #expect(ids(FeedRanking.keepingOrder(try stories(spec.keepingOrder.profile), of: spec.keepingOrder.shown)) == spec.keepingOrder.expected)
    }

    @Test func goesByTheLatestTimeOfAnyPostInAStory() throws {
        #expect(ids(FeedRanking.byTime(try stories(spec.byTime.profile), times: spec.byTime.times)) == spec.byTime.expected)
    }

    @Test func namesAStoryAsTheWebDoes() throws {
        let story = try #require(try stories("taste").first { $0.related.count == 2 })
        #expect(story.ribbon == "Story cluster · 3 posts (PTT, RSS, Dcard)")
        #expect(story.toggleLabel(open: false) == "Show 2 more takes on “Apple M5 launch”")
        #expect(story.toggleLabel(open: true) == "Hide 2 related posts")
        #expect(try stories("fresh").allSatisfy { ($0.ribbon == nil) == $0.related.isEmpty })
    }

    @Test func readsAPromptAsTheWebDoes() {
        let words = FeedRanking.promptWords("More Rust systems engineering, less crypto hype; avoid celebrity gossip")
        #expect(words.positive == ["rust", "systems", "engineering"])
        #expect(words.negative == ["crypto", "hype", "celebrity", "gossip"])
        #expect(FeedRanking.Term("ai").matches("台積電ai晶片"))
        #expect(!FeedRanking.Term("ai").matches("main street"))
    }
}
