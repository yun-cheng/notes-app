import NotesKit
import SwiftUI

/// What stands above a feed's posts: the morning briefing, a taste check-in, what Explore is, and a board to follow.
struct FeedTopCards: View {
    @Environment(AppModel.self) private var model
    /// Nil for all feeds.
    let vaultId: String?
    let mode: FeedNewsroomMode
    let topic: String?
    let cards: [Card]
    let ai: (Card) -> FeedCardAi?
    let onReadBriefing: () -> Void

    @State private var briefingAway = false
    @State private var boardsAway: Set<String> = []
    @State private var saving = false
    @State private var following = false

    private var cached: FeedDigestCacheEntry? {
        FeedDigestCacheStore.shared.entry(accountId: model.accountId, vaultId: vaultId)
    }

    /// What was learned, and why a board is suggested, don't say from which space.
    private var someLocked: Bool { model.vaults.contains { $0.isFeedSpace && model.lockedVaults.contains($0.id) } }

    private var briefing: FeedBriefing? {
        guard mode == .forYou, vaultId == nil, !model.viewOnly, !briefingAway, let cached, cached.aiAvailable else { return nil }
        return cached.latestMorningBriefing
    }

    private var checkIn: [FeedTasteSuggestion] {
        guard mode == .forYou, !model.viewOnly,
              let profile = FeedInteractionsStore.shared.cachedProfile(accountId: model.accountId) else { return [] }
        let now = Repository.milliseconds()
        // Most of the time nothing was learned strongly enough, and then the posts needn't be gone through.
        guard !FeedCheckIn.suggestions(profile, labels: [:], nowMs: now).isEmpty else { return [] }
        var labels: [String: String] = [:]
        for card in cards {
            for label in ai(card)?.labels ?? [] {
                let key = FeedDigest.feedLabelKey(label)
                if !key.isEmpty, labels[key] == nil { labels[key] = label }
            }
        }
        guard someLocked else { return FeedCheckIn.suggestions(profile, labels: labels, nowMs: now) }
        let authors = Set(cards.map { FeedRanking.authorKey($0.feed?.author ?? $0.feed?.source) })
        let sources = Set(cards.map { FeedDigest.feedSourceKey($0.feed) })
        return FeedCheckIn.suggestions(profile, labels: labels, nowMs: now) {
            switch $0.bucket {
            case .labelWeights: labels[$0.key] != nil
            case .authorWeights: authors.contains($0.key)
            case .sourceWeights: sources.contains($0.key)
            case .kindWeights: true
            }
        }
    }

    private var board: FeedBoardDiscovery? {
        guard mode == .forYou || mode == .explore, topic == nil, !model.viewOnly else { return nil }
        return cached?.discoveries.first { !boardsAway.contains($0.board) }
    }

    var body: some View {
        let briefing = briefing, checkIn = checkIn, board = board
        if briefing != nil || !checkIn.isEmpty || mode == .explore || board != nil {
            VStack(spacing: 10) {
                if let briefing { briefingCard(briefing) }
                if !checkIn.isEmpty { checkInCard(checkIn) }
                if mode == .explore { FeedExploreBanner() }
                if let board { boardCard(board) }
            }
            .frame(maxWidth: 640)
            .frame(maxWidth: .infinity)
            .padding(.bottom, 8)
        }
    }

    private func briefingCard(_ briefing: FeedBriefing) -> some View {
        TopCard(label: "Morning briefing ready", tint: 0.09, line: 0.45) {
            VStack(alignment: .leading, spacing: 2) {
                Text("Morning Briefing ready").textCase(.uppercase).font(.caption2.bold()).foregroundStyle(Theme.accent)
                Text(briefing.headline).font(.callout.weight(.semibold)).foregroundStyle(Theme.text)
            }
            HStack(spacing: 4) {
                Button("Read briefing →", action: onReadBriefing).prominentOnAccent()
                Button("×") { briefingAway = true }
                    .buttonStyle(QuietButtonStyle())
                    .accessibilityLabel("Dismiss morning briefing banner")
            }
        }
    }

    private func checkInCard(_ suggestions: [FeedTasteSuggestion]) -> some View {
        TopCard(label: "Taste check-in suggestions", tint: 0, line: 0) {
            VStack(alignment: .leading, spacing: 2) {
                Text("Taste check-in").font(.callout.weight(.semibold)).foregroundStyle(Theme.text)
                Text("Based on your recent pins, opens, and votes — lock any of these into your permanent algorithm?")
                    .font(.footnote).foregroundStyle(Theme.muted)
            }
            FlowLayout(spacing: 6, fits: true) {
                ForEach(suggestions) { suggestion in
                    let tint = suggestion.isBoost ? Theme.accent : Theme.alert
                    Button { save([suggestion], done: suggestions.count == 1) } label: {
                        HStack(spacing: 6) {
                            Text("\(suggestion.isBoost ? "Boost" : "Less") \(suggestion.display)").lineLimit(1)
                            Text(suggestion.isBoost ? "+2" : "-2").bold()
                        }
                        .font(.caption.weight(.medium))
                        .foregroundStyle(tint)
                        .padding(.horizontal, 11)
                        .padding(.vertical, 6)
                        .background(Theme.surface, in: Capsule())
                        .overlay(Capsule().strokeBorder(tint.opacity(0.5), lineWidth: 1))
                        .contentShape(Capsule())
                    }
                    .buttonStyle(.plain)
                    .help(suggestion.reason)
                    .accessibilityHint(suggestion.reason)
                }
            }
            HStack(spacing: 4) {
                Button("Apply all") { save(suggestions, done: true) }.prominentOnAccent()
                Button("Not now") { save([], done: true) }.buttonStyle(QuietButtonStyle())
            }
        }
        .disabled(saving)
    }

    private func boardCard(_ board: FeedBoardDiscovery) -> some View {
        TopCard(label: "Discover boards", tint: 0.06, line: 0.32) {
            VStack(alignment: .leading, spacing: 2) {
                Text("Discover a board you might like").font(.callout.weight(.semibold)).foregroundStyle(Theme.text)
                Text(someLocked ? FeedCheckIn.reasonWithoutTopics : board.reason).font(.footnote).foregroundStyle(Theme.muted)
            }
            HStack(spacing: 4) {
                Button(following ? "Following…" : "+ Follow \(board.label)") { follow(board) }.prominentOnAccent().disabled(following)
                Button("Dismiss") { boardsAway.insert(board.board) }.buttonStyle(QuietButtonStyle())
            }
            if !board.samplePosts.isEmpty {
                Divider()
                VStack(alignment: .leading, spacing: 8) {
                    ForEach(Array(board.samplePosts.enumerated()), id: \.offset) { _, post in
                        if let url = PttFeeds.safeHttpURL(post.url) {
                            Link(destination: url) { sample(post) }.buttonStyle(.plain)
                        } else {
                            sample(post)
                        }
                    }
                }
            }
        }
    }

    private func sample(_ post: FeedBoardDiscovery.Sample) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 6) {
            if let heat = post.pushLabel, !heat.isEmpty { Text(heat).font(.caption.weight(.semibold)).foregroundStyle(Theme.accent) }
            Text(post.title).font(.footnote).foregroundStyle(Theme.text).multilineTextAlignment(.leading)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .contentShape(Rectangle())
    }

    /// Saves `picked`, or puts the check-in off for a week when there are none.
    private func save(_ picked: [FeedTasteSuggestion], done: Bool) {
        let model = model, account = model.accountId
        guard !saving, let profile = FeedInteractionsStore.shared.cachedProfile(accountId: account) else { return }
        saving = true
        let lockedBefore = model.lockedVaults
        Task {
            defer { saving = false }
            do {
                let saved = try await model.api.saveFeedTasteProfile(FeedCheckIn.patch(profile, picked, done: done))
                guard model.accountId == account else { return }
                FeedInteractionsStore.shared.updateProfile(accountId: account, profile: saved)
                FeedDigestCacheStore.shared.patchProfile(accountId: account, profile: saved, rerankAll: !picked.isEmpty)
                // It was written for what they liked before.
                if !picked.isEmpty { briefingAway = true }
                let said = switch picked.count {
                case 0: "Taste check-in snoozed for 7 days"
                case 1: "Locked in \(picked[0].isBoost ? "boost" : "less") for \(picked[0].display)"
                default: "Applied \(picked.count) taste check-in preferences"
                }
                // It may name something of a space locked meanwhile.
                if picked.count != 1 || model.lockedVaults.isSubset(of: lockedBefore) { model.say(said) }
            } catch {
                guard model.accountId == account else { return }
                let fallback = picked.isEmpty ? "Could not dismiss check-in." : "Could not apply taste check-in."
                model.say(PttFeeds.friendlyError(error, fallback: fallback))
            }
        }
    }

    private func follow(_ board: FeedBoardDiscovery) {
        let model = model, account = model.accountId
        var withPtt: [String] = []
        for card in cards where card.feed?.platform == "ptt" && !withPtt.contains(card.vaultId) { withPtt.append(card.vaultId) }
        guard let into = FeedCheckIn.followIn(model.vaults, current: vaultId, locked: model.lockedVaults, withPtt: withPtt) else {
            model.say("Open or create a PTT Space first to follow this board.")
            return
        }
        following = true
        Task {
            defer { following = false }
            do {
                let imported = try await model.api.createPttBoardFeed(vaultId: into.id, pttBoard: board.board).imported ?? 0
                guard model.accountId == account else { return }
                FeedDigestCacheStore.shared.forgetDiscovery(accountId: account, board: board.board)
                await model.sync?.sync()
                guard model.accountId == account, !model.lockedVaults.contains(into.id) else { return }
                model.say("Following PTT \(board.board) in “\(into.name)”" + (imported > 0 ? " · \(imported) posts imported" : ""))
            } catch {
                guard model.accountId == account else { return }
                model.say(PttFeeds.friendlyError(error, fallback: "Could not follow PTT \(board.board)."))
            }
        }
    }
}

private struct TopCard<Content: View>: View {
    let label: String
    let tint: Double
    let line: Double
    @ViewBuilder let content: Content

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: 13, style: .continuous)
        VStack(alignment: .leading, spacing: 10) { content }
            .font(.footnote)
            .padding(.horizontal, 14)
            .padding(.vertical, 12)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(tint > 0 ? Theme.accent.opacity(tint) : .clear, in: shape)
            .background(tint > 0 ? Theme.surface : Theme.sunken, in: shape)
            .overlay(shape.strokeBorder(line > 0 ? Theme.accent.opacity(line) : Theme.line, lineWidth: 1))
            .accessibilityElement(children: .contain)
            .accessibilityLabel(label)
    }
}

/// As tall as the filled button beside it.
private struct QuietButtonStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .fontWeight(.medium)
            .foregroundStyle(Theme.muted)
            .padding(.horizontal, 12)
            .padding(.vertical, 7)
            .contentShape(Rectangle())
            .opacity(configuration.isPressed ? 0.6 : 1)
    }
}

/// Why the summaries aren't there, above the posts.
struct FeedLoadFailure: View {
    let reason: String
    let onRetry: () -> Void

    var body: some View {
        HStack(spacing: 8) {
            Text(reason).font(.footnote).foregroundStyle(Theme.alert)
            Spacer(minLength: 0)
            Button("Retry", action: onRetry).buttonStyle(.borderless).foregroundStyle(Theme.accent)
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 10)
        .background(Theme.accent.opacity(0.07), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).strokeBorder(Theme.accent.opacity(0.3), lineWidth: 1))
        .frame(maxWidth: 640)
        .frame(maxWidth: .infinity)
        .padding(.bottom, 8)
    }
}
