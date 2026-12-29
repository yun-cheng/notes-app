import NotesKit
import SwiftUI

/// The order each feed was first shown in, so opening a post, liking one or a sync never moves the others. Only in
/// memory, and a private space's is forgotten as it locks.
@MainActor
enum FeedOrders {
    private static var kept: [String: (view: String, ids: [String])] = [:]
    private static var fallbacks: [String: FeedRankingSnapshot] = [:]
    private static var passes: [String: (view: String, passes: [String: FeedPass])] = [:]
    /// Changes with each `forget`, for `FeedStoryList` to rank again.
    private(set) static var generation = 0

    static func ids(_ feed: String, view: String) -> [String]? {
        guard let kept = kept[feed], kept.view == view else { return nil }
        return kept.ids
    }

    static func keep(_ feed: String, view: String, ids: [String]) { kept[feed] = (view, ids) }

    /// What a feed with no AI is ranked by: the same until it's refreshed, or its posts' ages would reorder it.
    static func fallback(_ feed: String, make: () -> FeedRankingSnapshot) -> FeedRankingSnapshot {
        if let known = fallbacks[feed] { return known }
        let made = make()
        fallbacks[feed] = made
        return made
    }

    /// The posts scrolled past as the feed was first ranked: one passed since moves only at the next ranking.
    static func passes(_ feed: String, view: String, make: () -> [String: FeedPass]) -> [String: FeedPass] {
        if let known = passes[feed], known.view == view { return known.passes }
        let made = make()
        passes[feed] = (view, made)
        return made
    }

    static func forget(_ feed: String) {
        kept[feed] = nil
        fallbacks[feed] = nil
        passes[feed] = nil
        generation += 1
    }

    /// As `spaces` lock: their feeds, and their posts in the others, whose order someone may be reading.
    static func forget(spaces: Set<String>, spaceOf: (String) -> String?) {
        func stays(_ id: String) -> Bool { spaceOf(id).map { !spaces.contains($0) } ?? false }
        for feed in Set(kept.keys).union(fallbacks.keys).union(passes.keys) {
            if spaces.contains(where: { feed.hasSuffix(":\($0)") }) {
                forget(feed)
                continue
            }
            if let order = kept[feed] { kept[feed] = (order.view, order.ids.filter(stays)) }
            if let known = passes[feed] { passes[feed] = (known.view, known.passes.filter { stays($0.key) }) }
            if let known = fallbacks[feed] {
                fallbacks[feed] = FeedRankingSnapshot(profile: known.profile, votes: known.votes.filter { stays($0.key) }, nowMs: known.nowMs)
            }
        }
        generation += 1
    }

    static func forgetAll() {
        kept = [:]
        fallbacks = [:]
        passes = [:]
        generation += 1
    }
}

/// The open feed's stories, ranked again only when something they depend on changed.
@MainActor
final class FeedStoryList {
    struct Input: Equatable {
        let feed: String
        let view: String
        let mode: FeedNewsroomMode
        let cards: Int
        let revisions: [Int]
        let picksFromOutside: Bool
        let ranking: FeedRankingSnapshot
        let ready: Bool
        let settings: [String: Vault.FeedSettings]
    }

    private var input: Input?
    private(set) var stories: [FeedStory] = []
    /// Muted posts, the last in For You.
    private(set) var muted: [String] = []
    /// The Visual Wall's posts.
    private(set) var visual: [RankedFeedItem] = []
    private var storyByPrimary: [String: FeedStory] = [:]
    /// Changes as posts come, go or move.
    private(set) var version = 0

    func story(_ primaryId: String) -> FeedStory? { storyByPrimary[primaryId] }

    /// Whether the filters leave any post, shown in this view or not.
    private(set) var hasPosts = false

    var postCount: Int { stories.reduce(muted.count) { $0 + 1 + $1.related.count } }

    func rank(
        _ next: Input, cards: () -> [Card], ai: (Card) -> FeedCardAi?, isMuted: (Card) -> Bool, embeddings: () -> [String: String],
        passes: () -> [String: FeedPass]
    ) {
        guard next != input else { return }
        input = next
        var shown: [Card] = [], muted: [String] = [], aiById: [String: FeedCardAi] = [:]
        for card in cards() {
            if isMuted(card) { muted.append(card.id) } else {
                shown.append(card)
                aiById[card.id] = ai(card)
            }
        }
        let view = "\(next.view)|\(next.ranking.nowMs)"
        var ranked = FeedRanking.stories(
            shown, ai: aiById, profile: next.ranking.profile, votes: next.ranking.votes, nowMs: next.ranking.nowMs,
            options: FeedRanking.Options(
                highSignalOnly: next.mode == .highSignal, explore: next.mode == .explore, picksFromOutside: next.picksFromOutside,
                vectors: embeddings().compactMapValues(PhotoVision.decodeEmbedding),
                passes: FeedOrders.passes(next.feed, view: view, make: passes)
            )
        )
        if let ids = FeedOrders.ids(next.feed, view: view) {
            ranked = FeedRanking.keepingOrder(ranked, of: ids)
        } else if next.ready, !ranked.isEmpty {
            FeedOrders.keep(next.feed, view: view, ids: ranked.map(\.primary.card.id))
        }
        hasPosts = !shown.isEmpty || !muted.isEmpty
        if !ranked.elementsEqual(stories, by: { $0.primary.card.id == $1.primary.card.id }) { version += 1 }
        stories = ranked
        self.muted = next.mode == .forYou ? muted : []
        visual = next.mode == .visual ? ranked.flatMap { [$0.primary] + $0.related }.filter { FeedRanking.isVisual($0.card, ai: $0.ai) } : []
        storyByPrimary = Dictionary(ranked.map { ($0.primary.card.id, $0) }, uniquingKeysWith: { first, _ in first })
    }
}

/// Several posts on one story in one card, the best first, with a button for the rest; or a pick from outside the
/// reader's taste, marked so.
struct FeedStoryCardView<Primary: View, Related: View>: View {
    let story: FeedStory
    let isOpen: Bool
    let toggle: () -> Void
    @ViewBuilder let primary: Primary
    @ViewBuilder let related: (RankedFeedItem) -> Related
    @Environment(\.feedEdgeToEdge) private var edgeToEdge
    private var side: CGFloat { edgeToEdge ? 16 : 18 }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            FlowLayout(spacing: 8, fits: true) {
                if let ribbon = story.ribbon { Text(ribbon).foregroundStyle(Theme.accent) }
                if story.exploratory { Text("Explore · serendipity pick").foregroundStyle(Theme.muted) }
            }
            .scaledFont(11.5, weight: .medium)
            .padding(.horizontal, side)
            .padding(.vertical, 6)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(Theme.sunken.opacity(0.65))
            Divider().overlay(Theme.line)

            primary

            if !story.related.isEmpty {
                VStack(alignment: .leading, spacing: 0) {
                    Button(action: toggle) {
                        Text(story.toggleLabel(open: isOpen))
                            .scaledFont(13, weight: .medium)
                            .foregroundStyle(Theme.muted)
                            .multilineTextAlignment(.leading)
                            .padding(.vertical, 6)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityHint(isOpen ? "Expanded" : "Collapsed")
                    if isOpen {
                        ForEach(story.related, id: \.card.id) { item in
                            Divider().overlay(Theme.line)
                            related(item)
                        }
                    }
                }
                // Under the words of the post above, past its avatar.
                .padding(EdgeInsets(top: 0, leading: edgeToEdge ? 58 : 66, bottom: 6, trailing: side))
            }
        }
        .overlay(alignment: .leading) {
            if story.exploratory { Rectangle().fill(Theme.accent.opacity(0.45)).frame(width: 3) }
        }
    }
}

extension EnvironmentValues {
    /// On a phone the ranked views' posts run from edge to edge, as the web's under 640px.
    var feedEdgeToEdge: Bool {
        #if os(iOS)
        horizontalSizeClass == .compact
        #else
        false
        #endif
    }
}

/// One post's part of the surface that the ranked views' posts share: rounded where it starts and ends, with a line under
/// each. Edge to edge, it reaches past the list's padding and has only the lines.
struct FeedSurface: ViewModifier {
    @Environment(\.feedEdgeToEdge) private var edgeToEdge
    let first: Bool
    let last: Bool

    func body(content: Content) -> some View {
        if edgeToEdge {
            content
                .overlay(alignment: .top) { if first { line } }
                .overlay(alignment: .bottom) { line }
                .padding(.horizontal, -16)
        } else {
            let shape = UnevenRoundedRectangle(
                topLeadingRadius: first ? 20 : 0, bottomLeadingRadius: last ? 20 : 0,
                bottomTrailingRadius: last ? 20 : 0, topTrailingRadius: first ? 20 : 0, style: .continuous
            )
            content
                .background(Theme.surface)
                .overlay {
                    // An end that goes on in the next post is left outside, so that only the sides show there.
                    shape.strokeBorder(Theme.line, lineWidth: 1)
                        .padding(.top, first ? 0 : -1)
                        .padding(.bottom, last ? 0 : -1)
                }
                .overlay(alignment: .bottom) { if !last { line } }
                .clipShape(shape)
                .frame(maxWidth: 640)
                .frame(maxWidth: .infinity)
        }
    }

    private var line: some View { Rectangle().fill(Theme.line).frame(height: 1).allowsHitTesting(false) }
}

extension Text {
    @MainActor func feedTopicPill() -> some View {
        scaledFont(11.5)
            .foregroundStyle(Theme.muted)
            .padding(.horizontal, 9)
            .padding(.vertical, 2)
            .background(Theme.sunken, in: Capsule())
            .overlay(Capsule().strokeBorder(Theme.line, lineWidth: 1))
    }
}

struct FeedExploreBanner: View {
    var body: some View {
        Text("**Explore mode:** surfacing fresh, high-signal perspectives outside your usual boosted topics (muted topics stay hidden).")
            .scaledFont(13)
            .foregroundStyle(Theme.text)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, 14)
            .padding(.vertical, 10)
            .background(Theme.sunken, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 12, style: .continuous)
                    .strokeBorder(Theme.accent.opacity(0.35), style: StrokeStyle(lineWidth: 1, dash: [4, 3]))
            )
    }
}

/// Why a post ranks where it does, with Boost and Less for its topic and author.
struct FeedWhyRankedView: View {
    @Environment(AppModel.self) private var model
    let ranked: RankedFeedItem
    @State private var saving = false

    private var topic: String? { ranked.ai?.labels.first { !FeedDigest.feedLabelKey($0).isEmpty } }
    private var author: String? {
        guard let author = ranked.card.feed?.author, !FeedRanking.authorKey(author).isEmpty else { return nil }
        return author
    }
    private var canChange: Bool {
        FeedInteractionsStore.canInteract(
            card: ranked.card, vault: model.vault(ranked.card.vaultId), viewOnly: model.viewOnly, lockedVaults: model.lockedVaults
        ) && FeedInteractionsStore.shared.cachedProfile(accountId: model.accountId) != nil
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text("Why ranked #\(ranked.score):").font(.caption.weight(.semibold)).foregroundStyle(Theme.text)
            if ranked.reasons.isEmpty {
                Text("Baseline chronological & quality score").font(.caption).foregroundStyle(Theme.muted)
            } else {
                FlowLayout(spacing: 5, fits: true) {
                    ForEach(Array(ranked.reasons.enumerated()), id: \.offset) { _, reason in
                        let up = reason.delta >= 0
                        Text("\(reason.text) (\(up ? "+" : "")\(reason.delta))")
                            .font(.caption2.weight(.medium))
                            .foregroundStyle(up ? Theme.accent : Theme.alert)
                            .padding(.horizontal, 7)
                            .padding(.vertical, 2)
                            .background(up ? Theme.accentSoft : Theme.alert.opacity(0.12), in: Capsule())
                    }
                }
            }
            if canChange, topic != nil || author != nil {
                FlowLayout(spacing: 6, fits: true) {
                    if let topic {
                        Button("Boost #\(topic)") { change(topic: topic, to: 2, saying: "Boosted #\(topic)") }
                        Button("Less #\(topic)") { change(topic: topic, to: -2, saying: "Dialed down #\(topic)") }
                    }
                    if let author {
                        Button("Boost \(author)") { change(author: author, to: 2, saying: "Boosted \(author)") }
                    }
                }
                .font(.caption)
                .buttonStyle(.bordered)
                .controlSize(.small)
                .disabled(saving)
            }
        }
        .padding(10)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Theme.sunken, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
        // Not a press on the post around it, which would open it.
        .contentShape(Rectangle())
        .onTapGesture {}
        .accessibilityElement(children: .contain)
        .accessibilityLabel("Ranking explanation")
    }

    private func change(topic: String? = nil, author: String? = nil, to weight: Double, saying toast: String) {
        let model = model, account = model.accountId
        guard !saving, let profile = FeedInteractionsStore.shared.cachedProfile(accountId: account) else { return }
        var patch = FeedTasteProfilePatch()
        if let topic {
            patch.labelWeights = profile.labelWeights.merging([FeedDigest.feedLabelKey(topic): weight]) { _, new in new }
        }
        if let author {
            patch.authorWeights = profile.authorWeights.merging([FeedRanking.authorKey(author): weight]) { _, new in new }
        }
        saving = true
        let lockedBefore = model.lockedVaults
        Task {
            defer { saving = false }
            do {
                let saved = try await model.api.saveFeedTasteProfile(patch)
                guard model.accountId == account else { return }
                FeedInteractionsStore.shared.updateProfile(accountId: account, profile: saved)
                FeedDigestCacheStore.shared.patchProfile(accountId: account, profile: saved, rerankAll: true)
                // It names a topic or author, which may be of a space locked meanwhile.
                if model.lockedVaults.isSubset(of: lockedBefore) { model.say(toast) }
            } catch {
                guard model.accountId == account else { return }
                model.say(PttFeeds.friendlyError(error, fallback: "Could not update your feed algorithm."))
            }
        }
    }
}
