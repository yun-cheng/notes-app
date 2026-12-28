import NotesKit
import SwiftUI

/// Comment summaries made in the feed or on a post's page, so one made in either shows in the other. Only in memory,
/// for the account in use, and gone once a space locks. Mirrors the web's `feedCommentsCache.ts`.
@MainActor
@Observable
final class FeedCommentSummaries {
    static let shared = FeedCommentSummaries()
    private static let maxEntries = 60
    private struct Kept {
        let account: String
        let langKey: String
        let summary: PttCommentsSummaryResponse
    }
    private var kept: [String: Kept] = [:]
    @ObservationIgnored private var order: [String] = []

    /// A summary is in one language: the space's own, or else the account's.
    static func langKey(space: String?, account: String?) -> String { "\(space ?? "")|\(account ?? "")" }

    func summary(account: String, cardId: String, langKey: String) -> PttCommentsSummaryResponse? {
        guard let hit = kept[cardId], hit.account == account, hit.langKey == langKey else { return nil }
        return hit.summary
    }

    func put(account: String, cardId: String, langKey: String, summary: PttCommentsSummaryResponse) {
        guard !account.isEmpty, account != "local", summary.commentCount > 0 else { return }
        kept[cardId] = Kept(account: account, langKey: langKey, summary: summary)
        order.removeAll { $0 == cardId }
        order.append(cardId)
        while order.count > Self.maxEntries { kept[order.removeFirst()] = nil }
    }

    /// The post's comments were read again, so what was made of them may be old.
    func drop(cardId: String) {
        kept[cardId] = nil
        order.removeAll { $0 == cardId }
    }

    func clear() {
        kept = [:]
        order = []
    }
}

/// Summarize comments, in a post's opened summary in the feed, as the web's `FeedCardCommentSummary`. Shown only where
/// Cloud AI is allowed.
struct FeedCardCommentSummaryView: View {
    @Environment(AppModel.self) private var model
    let card: Card
    let onOpenComments: () -> Void
    @State private var busy = false
    @State private var none = false
    @State private var error: String?

    private var feed: CardFeedSource? { card.feed }
    private var spaceLang: String? { model.vault(card.vaultId)?.chat?.feed?.summaryLang }
    private var accountLang: String? { FeedAutoSummarizeStore.shared.prefs(for: model.accountId)?.lang }
    private var langKey: String { FeedCommentSummaries.langKey(space: spaceLang, account: accountLang) }

    var body: some View {
        if let summary = FeedCommentSummaries.shared.summary(account: model.accountId, cardId: card.id, langKey: langKey) {
            VStack(alignment: .leading, spacing: 4) {
                Text("Comments (\(summary.commentCount))").font(.system(size: 13, weight: .semibold))
                Text(summary.summary)
                ForEach(Array(summary.highlights.enumerated()), id: \.offset) { _, line in Text("• \(line)") }
                if !summary.contrarian.isEmpty {
                    Text("\(Text("Different angle:").bold()) \(summary.contrarian)").foregroundStyle(Theme.muted)
                }
            }
            .font(.system(size: 13))
            .foregroundStyle(Theme.text.opacity(0.9))
            .lineSpacing(3)
            .textSelection(.enabled)
            .fixedSize(horizontal: false, vertical: true)
            .accessibilityElement(children: .contain)
            .accessibilityLabel("AI comment summary")
        } else if feed?.isDcardPost == true, feed?.dcardComments.isEmpty == true {
            // Dcard's comments are read as the post is opened, so there's nothing to summarize before that.
            button("Open post to load comments", icon: "bubble.right", action: onOpenComments)
        } else {
            VStack(alignment: .leading, spacing: 4) {
                button(busy ? "Summarizing comments…" : "Summarize comments", icon: "sparkles") { Task { await summarize() } }
                    .disabled(busy)
                if none { Text("No comments yet.").font(.caption).foregroundStyle(Theme.muted) }
                if let error { Text(error).font(.caption).foregroundStyle(Theme.alert) }
            }
        }
    }

    private func button(_ title: String, icon: String, action: @escaping () -> Void) -> some View {
        Button(action: action) { Label(title, systemImage: icon) }
            .font(.caption.weight(.semibold))
            .buttonStyle(.bordered)
            .controlSize(.small)
    }

    private func summarize() async {
        guard !busy else { return }
        let accountId = model.accountId, key = langKey
        let isDcard = feed?.isDcardPost == true
        let lang = FeedDigest.resolveFeedCardSummaryLang(
            spaceSummaryLang: spaceLang,
            profileLang: accountLang,
            browserLang: TranslationCore.deviceLanguage(),
            platform: isDcard ? "dcard" : "ptt",
            title: card.title,
            text: Doc.plainText(card.content),
            url: feed?.url,
            fallback: "zh-Hant"
        )
        busy = true
        none = false
        error = nil
        defer { busy = false }
        do {
            let res = isDcard
                ? try await model.api.summarizeDcardComments(cardId: card.id, lang: lang)
                : try await model.api.summarizePttComments(cardId: card.id, lang: lang)
            // Locked or switched meanwhile: that has just cleared what was kept.
            guard model.accountId == accountId, !model.lockedVaults.contains(card.vaultId) else { return }
            // Nothing to keep: comments may come later, and then it's worth asking again.
            if res.commentCount == 0 { none = true } else {
                FeedCommentSummaries.shared.put(account: accountId, cardId: card.id, langKey: key, summary: res)
            }
        } catch {
            guard model.accountId == accountId else { return }
            self.error = PttFeeds.friendlyError(error, fallback: "Could not summarize comments.")
        }
    }
}
