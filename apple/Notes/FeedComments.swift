import NotesKit
import SwiftUI

/// PTT comments fetched while the app is open, so going back to a post shows them at once, also offline. Never on disk,
/// and forgotten when a private space locks.
@MainActor
final class FeedPttComments {
    static let shared = FeedPttComments()
    nonisolated static let freshMs: Int64 = 3 * 60_000
    static let maxKept = 60

    struct Kept {
        let account: String
        let data: PttCommentsResponse
        let at: Int64
        func isFresh(now: Int64 = Int64(Date().timeIntervalSince1970 * 1000)) -> Bool { now - at < FeedPttComments.freshMs }
    }

    private var kept: [String: Kept] = [:]
    /// The least recently used first.
    private var order: [String] = []

    func comments(account: String, cardId: String) -> Kept? {
        guard let hit = kept[cardId], hit.account == account else { return nil }
        touch(cardId)
        return hit
    }

    func put(account: String, cardId: String, data: PttCommentsResponse, now: Int64 = Int64(Date().timeIntervalSince1970 * 1000)) {
        kept[cardId] = Kept(account: account, data: data, at: now)
        touch(cardId)
        while order.count > Self.maxKept { kept[order.removeFirst()] = nil }
    }

    func clear() {
        kept = [:]
        order = []
    }

    private func touch(_ cardId: String) {
        order.removeAll { $0 == cardId }
        order.append(cardId)
    }
}

/// A PTT post's comments, asked for as it's opened.
struct PttCommentsView: View {
    @Environment(AppModel.self) private var model
    let card: Card
    var compact = false
    var allowServerPreview = true
    var shortMediaGroup: ShortMediaGroupCoordinator? = nil
    var externalRefreshSeq: Int = 0

    var body: some View {
        // Nothing about an encrypted, locked or withheld space's posts is asked of the server.
        if let vault = model.vault(card.vaultId), !vault.isEncrypted, !vault.isWithheld, !model.lockedVaults.contains(vault.id),
           !card.deleted, card.seq > 0 {
            PttComments(
                card: card, vault: vault, compact: compact, allowServerPreview: allowServerPreview && !model.viewOnly,
                shortMediaGroup: shortMediaGroup, refreshSeq: externalRefreshSeq, kept: FeedPttComments.shared.comments(account: model.accountId, cardId: card.id)
            )
            .id("\(model.accountId):\(card.id)")
        }
    }
}

private struct PttComments: View {
    @Environment(AppModel.self) private var model
    let card: Card
    let vault: Vault
    let compact: Bool
    let allowServerPreview: Bool
    let shortMediaGroup: ShortMediaGroupCoordinator?
    let refreshSeq: Int

    private static let shownFirst = 80

    @State private var data: PttCommentsResponse?
    @State private var loading: Bool
    @State private var refreshing = false
    @State private var error: String?
    @State private var request = 0
    @State private var filter = PttCommentFilter.all
    @State private var view = CommentsPicked()
    @State private var summary = CommentSummarizer()
    @State private var pressedPhoto: FeedPhotoPress?

    init(card: Card, vault: Vault, compact: Bool, allowServerPreview: Bool, shortMediaGroup: ShortMediaGroupCoordinator?, refreshSeq: Int, kept: FeedPttComments.Kept?) {
        self.card = card
        self.vault = vault
        self.compact = compact
        self.allowServerPreview = allowServerPreview
        self.shortMediaGroup = shortMediaGroup
        self.refreshSeq = refreshSeq
        _data = State(initialValue: kept?.data)
        _loading = State(initialValue: kept == nil)
    }

    private var postAuthor: String {
        let said = data?.authorId.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return (said.isEmpty ? PttFeeds.extractAuthorId(card.feed?.author) : said).lowercased()
    }

    var body: some View {
        let postedAt = data.map(\.publishedAt).flatMap { $0 > 0 ? $0 : nil } ?? card.createdAt
        let merged = FeedDisplay.mergePttComments(data?.comments ?? [], postCreatedAt: postedAt)
        let author = postAuthor
        let blocked = FeedComments.blockedKeys(vault.chat?.feed?.mutedAuthors)
        let found = FeedComments.filterPtt(merged, filter: filter, postAuthor: author, onlyBy: view.onlyBy?.key, query: view.query, blocked: blocked)
        let canBlock = !model.viewOnly && vault.isAdmin && vault.isFeedSpace
        let loaded = loading || refreshing ? 0 : data?.comments.count ?? 0

        CommentsColumn {
            CommentsHead(total: data.map(FeedComments.pttTotal) ?? 0) {
                if merged.count >= FeedComments.filtersFrom || filter != .all || view.searching {
                    CommentsMenu(name: "Filter", value: filter == .all ? nil : filter.label) {
                        PttCommentFilter.allCases.filter { $0 != .op || !author.isEmpty }.map { choice in
                            let count = switch choice {
                            case .all: data?.comments.count ?? 0
                            case .up: data?.pushCount ?? 0
                            case .down: data?.booCount ?? 0
                            case .op: merged.count { $0.userId.lowercased() == author }
                            }
                            return FilterPickItem(id: choice.rawValue, label: choice.menuLabel, hint: "\(count)", checked: filter == choice) { filter = choice }
                        }
                    }
                    CommentsSearchToggle(view: view)
                }
                if CommentSummarizer.isAllowed(card, model) {
                    CommentsAction(label: summary.running ? "Summarizing…" : "Summarize", icon: "sparkles") {
                        Task { await summary.run(card, model, force: false) }
                    }
                    .disabled(summary.running || loaded == 0)
                }
                CommentsAction(label: refreshing ? "Refreshing…" : "Refresh", icon: "arrow.clockwise") { Task { await load(refresh: true) } }
                    .disabled(loading || refreshing)
            }
            CommentsSearch(view: view, hint: "Search comments or author…")
            CommentSummaryView(summary: summary, card: card)

            if let error, !loading { CommentsError(text: error) { Task { await load(refresh: true) } } }
            if loading || (data == nil && refreshing) {
                CommentsLoading()
            } else if let data {
                if data.comments.isEmpty {
                    CommentsNote("No comments yet.")
                } else if found.isEmpty {
                    CommentsNote("No matching comments.")
                } else {
                    let shown = view.showAll ? found : Array(found.prefix(Self.shownFirst))
                    LazyVStack(alignment: .leading, spacing: 0) {
                        CommentsLine()
                        ForEach(shown) { row($0, last: $0.id == shown.last?.id, author: author, blocked: blocked, canBlock: canBlock, postedAt: postedAt, all: merged) }
                    }
                    ShowAllComments(total: found.count, shown: shown.count, view: view)
                }
            }
        }
        // A press between the comments isn't a press on the bubble they're in.
        .modifier(TapAbsorber(active: compact))
        .feedPhotoViewer($pressedPhoto, card: card, proxy: allowServerPreview)
        .modifier(CommentSummaryByItself(summary: summary, card: card, loaded: compact ? 0 : loaded))
        .task {
            let kept = FeedPttComments.shared.comments(account: model.accountId, cardId: card.id)
            if kept == nil { await load(refresh: false) } else if kept?.isFresh() == false { await load(refresh: false, quiet: true) }
        }
        .onChange(of: refreshSeq) { _, seq in
            if seq > 0 { Task { await load(refresh: true) } }
        }
    }

    private func row(_ c: MergedPttComment, last: Bool, author: String, blocked: Set<String>, canBlock: Bool, postedAt: Int64, all: [MergedPttComment]) -> some View {
        let key = FeedComments.authorMatchKey(c.userId)
        let who = view.person(c.userId, key: c.userId.lowercased(), blocked: blocked.contains(key), canBlock: canBlock) { block in
            view.forget({ FeedComments.authorMatchKey($0) == key }, comments: all.filter { FeedComments.authorMatchKey($0.userId) == key }.map { "\($0.floor)" })
            Task { await model.setFeedAuthorBlocked(vaultId: vault.id, author: c.userId, authorKey: nil, block: block) }
        }
        return CommentRow(
            who: who, view: view, id: "\(c.floor)", last: last,
            time: FeedComments.pttTime(c.time, postCreatedAt: postedAt),
            isOp: !author.isEmpty && c.userId.lowercased() == author,
            up: c.tag == "推" ? true : c.tag == "噓" ? false : nil
        ) {
            FeedAvatarView(name: c.userId, seed: c.userId.lowercased(), size: 24)
        } content: {
            CommentMediaTextView(
                text: c.content, allowServerPreview: allowServerPreview, postCreatedAt: card.createdAt,
                shortMediaGroup: shortMediaGroup, onTapImage: { pressedPhoto = $0 }
            )
        }
    }

    /// `quiet` renews comments that are already showing: nothing says so, nor if it fails.
    private func load(refresh: Bool, quiet: Bool = false) async {
        let account = model.accountId
        request += 1
        let mine = request
        if refresh { refreshing = true } else if !quiet { loading = true }
        error = nil
        do {
            let res = try await model.api.pttComments(cardId: card.id, refresh: refresh)
            guard mine == request, account == model.accountId else { return }
            // Only now: if it fails, what was there stays.
            if refresh { summary.forget(card) }
            data = res
            FeedPttComments.shared.put(account: account, cardId: card.id, data: res)
        } catch {
            guard mine == request, account == model.accountId else { return }
            if !quiet, !Task.isCancelled { self.error = PttFeeds.friendlyError(error, fallback: "Could not load comments.") }
        }
        loading = false
        refreshing = false
    }
}

/// A Dcard post's comments, which came with the post.
struct DcardCommentsSection: View {
    @Environment(AppModel.self) private var model
    let card: Card
    let feed: CardFeedSource
    let allowServerPreview: Bool
    var allowAvatarProxy: Bool = false
    let shortMediaGroup: ShortMediaGroupCoordinator
    var onTapImage: ((FeedPhotoPress) -> Void)? = nil

    private static let shownFirst = 40
    private static let repliesShownFirst = 2

    @State private var sort = DcardCommentSortMode.dcard
    @State private var filter = DcardCommentFilterMode.all
    @State private var view = CommentsPicked()
    @State private var opened: Set<Int> = []
    @State private var summary = CommentSummarizer()

    private var vault: Vault? { model.vault(card.vaultId) }

    private struct Row: Identifiable {
        let comment: DcardComment
        /// What's said above it, for the first of its part.
        let heading: DcardCommentSectionKind?
        let last: Bool
        var id: Int { comment.floor }
    }

    var body: some View {
        let comments = feed.dcardComments
        let total = FeedDisplay.effectiveCommentCount(feed)
        let blocked = FeedComments.blockedKeys(vault?.chat?.feed?.mutedAuthors)
        let found = FeedComments.filterDcard(comments, onlyBy: view.onlyBy?.key, query: view.query, blocked: blocked)
        let sections = DcardFeeds.orderComments(found, sort: sort, filter: filter)
        let count = sections.reduce(0) { $0 + $1.comments.count }
        let rows = rows(sections, most: view.showAll ? count : Self.shownFirst)

        CommentsColumn {
            CommentsHead(total: total) {
                if comments.count >= 2 || sort != .dcard {
                    CommentsMenu(name: "Sort", value: sort == .dcard ? nil : sort.label, usual: DcardCommentSortMode.dcard.label) {
                        DcardCommentSortMode.allCases.map { choice in
                            FilterPickItem(id: choice.rawValue, label: choice.label, checked: sort == choice) { sort = choice }
                        }
                    }
                }
                if comments.count >= FeedComments.filtersFrom || filter != .all || view.searching {
                    CommentsMenu(name: "Filter", value: filter == .all ? nil : filter.label) {
                        DcardCommentFilterMode.allCases.compactMap { choice in
                            let count = FeedComments.countDcard(comments, choice)
                            if count == 0, choice != .all { return nil }
                            return FilterPickItem(id: choice.rawValue, label: choice.menuLabel, hint: "\(count)", checked: filter == choice) { filter = choice }
                        }
                    }
                    CommentsSearchToggle(view: view)
                }
                if CommentSummarizer.isAllowed(card, model), !comments.isEmpty {
                    CommentsAction(label: summary.running ? "Summarizing…" : "Summarize", icon: "sparkles") {
                        Task { await summary.run(card, model, force: false) }
                    }
                    .disabled(summary.running)
                }
            }
            CommentsSearch(view: view, hint: "Search comments, author, or B5…")
            CommentSummaryView(summary: summary, card: card)

            if comments.isEmpty {
                CommentsNote(total > 0 ? "This post has \(total) \(total == 1 ? "comment" : "comments")." : "No synced comments yet.")
                if let url = PttFeeds.safeHttpURL(feed.url) { QuietLink(label: "Open original ↗", url: url) }
            } else if rows.isEmpty {
                CommentsNote("No matching comments.")
            } else {
                LazyVStack(alignment: .leading, spacing: 0) {
                    CommentsLine()
                    ForEach(rows) { row in
                        if sections.count > 1, let heading = row.heading { CommentsHeading(kind: heading) }
                        comment(row.comment, last: row.last, blocked: blocked)
                    }
                }
                ShowAllComments(total: count, shown: rows.count, view: view)
            }
        }
        .modifier(CommentSummaryByItself(summary: summary, card: card, loaded: comments.count))
    }

    private func rows(_ sections: [OrderedDcardCommentSection], most: Int) -> [Row] {
        let all = sections.flatMap { section in section.comments.enumerated().map { (section.kind, $0.offset, $0.element) } }.prefix(most)
        return all.enumerated().map { i, item in Row(comment: item.2, heading: item.1 == 0 ? item.0 : nil, last: i == all.count - 1) }
    }

    private func person(_ author: String, isHost: Bool?, authorKey: String?, blocked: Set<String>) -> CommentPerson {
        let identity = DcardFeeds.uniqueCommentAuthorKey(isHost: isHost, authorKey: authorKey, author: author)
        let canBlock = !model.viewOnly && vault?.isAdmin == true && vault?.isFeedSpace == true
        return view.person(
            author, key: identity,
            blocked: FeedComments.isDcardBlocked(author: author, authorKey: identity, blocked: blocked),
            canBlock: canBlock && FeedComments.canBlockDcard(author: author, authorKey: identity)
        ) { block in
            func same(_ name: String, _ host: Bool?, _ key: String?) -> Bool {
                FeedComments.authorMatchKey(name) == FeedComments.authorMatchKey(author)
                    || DcardFeeds.uniqueCommentAuthorKey(isHost: host, authorKey: key, author: name) == identity
            }
            let theirs = feed.dcardComments.flatMap { c in
                c.subComments.filter { same($0.author, $0.isHost, $0.authorKey) }.map { "\(c.floor)-\($0.subFloor)" }
                    + (same(c.author, c.isHost, c.authorKey) ? ["\(c.floor)"] : [])
            }
            view.forget({ $0 == identity }, comments: theirs)
            Task { await model.setFeedAuthorBlocked(vaultId: card.vaultId, author: author, authorKey: identity, block: block) }
        }
    }

    private func comment(_ c: DcardComment, last: Bool, blocked: Set<String>) -> some View {
        CommentRow(
            who: person(c.author, isHost: c.isHost, authorKey: c.authorKey, blocked: blocked), view: view, id: "\(c.floor)", last: last,
            floor: "B\(c.floor)", time: c.createdAt.map { FeedDisplay.formatRelativeTime(ms: $0) } ?? "", isOp: c.isHost == true,
            pinned: c.isPinned == true, likes: c.likeCount ?? 0, thread: max(c.subCommentCount ?? 0, c.subComments.count) > 0
        ) {
            FeedAvatarView(name: c.author, gender: c.gender, avatarUrl: c.avatar, size: 24, allowProxy: allowAvatarProxy)
        } content: {
            words(c.content, at: c.createdAt)
            replies(c, blocked: blocked)
        }
    }

    private func words(_ text: String, at: Int64?) -> some View {
        CommentMediaTextView(
            text: text, allowServerPreview: allowServerPreview, postCreatedAt: at ?? card.createdAt,
            shortMediaGroup: shortMediaGroup, onTapImage: onTapImage
        )
    }

    @ViewBuilder
    private func replies(_ c: DcardComment, blocked: Set<String>) -> some View {
        let total = max(c.subCommentCount ?? 0, c.subComments.count)
        if total > 0 {
            let isOpen = opened.contains(c.floor)
            let all = isOpen || view.onlyBy != nil || !view.query.trimmingCharacters(in: .whitespaces).isEmpty || filter == .host
            let shown = all ? c.subComments : Array(c.subComments.prefix(Self.repliesShownFirst))
            VStack(alignment: .leading, spacing: 6) {
                ForEach(shown, id: \.subFloor) { reply in
                    CommentRow(
                        who: person(reply.author, isHost: reply.isHost, authorKey: reply.authorKey, blocked: blocked),
                        view: view, id: "\(c.floor)-\(reply.subFloor)", isReply: true,
                        floor: "B\(c.floor)-\(reply.subFloor)", time: reply.createdAt.map { FeedDisplay.formatRelativeTime(ms: $0) } ?? "",
                        isOp: reply.isHost == true, likes: reply.likeCount ?? 0
                    ) {
                        FeedAvatarView(name: reply.author, gender: reply.gender, avatarUrl: reply.avatar, size: 22, allowProxy: allowAvatarProxy)
                    } content: {
                        words(reply.content, at: reply.createdAt ?? c.createdAt)
                    }
                }
                if shown.count < c.subComments.count {
                    let more = total - shown.count
                    QuietButton(label: "View \(more) more \(more == 1 ? "reply" : "replies")") { opened.insert(c.floor) }
                } else {
                    if isOpen, c.subComments.count > Self.repliesShownFirst {
                        QuietButton(label: "Hide replies") { opened.remove(c.floor) }
                    }
                    if total > c.subComments.count, let url = PttFeeds.safeHttpURL(feed.url) {
                        QuietLink(
                            label: c.subComments.isEmpty ? "\(total) \(total == 1 ? "reply" : "replies") on Dcard ↗" : "View all \(total) replies on Dcard ↗",
                            url: url
                        )
                    }
                }
            }
            .padding(.top, 7)
        }
    }
}

// MARK: - What's picked

/// What's picked in a post's comments, apart from its filter and order.
@MainActor @Observable
final class CommentsPicked {
    struct Person: Equatable {
        let key: String
        let name: String
    }

    var searching = false
    var query = ""
    var highlighted: Person?
    var onlyBy: Person?
    var showAll = false
    private(set) var peeked: Set<String> = []

    func togglePeek(_ id: String) { peeked.formSymmetricDifference([id]) }

    /// Someone who's blocked, or no longer, starts over: not picked, and none of their comments opened.
    func forget(_ isThem: (String) -> Bool, comments: [String]) {
        if let key = highlighted?.key, isThem(key) { highlighted = nil }
        if let key = onlyBy?.key, isThem(key) { onlyBy = nil }
        peeked.subtract(comments)
    }

    /// `key` is nil for a name many people share, as a school's: it can't be picked.
    func person(_ name: String, key: String?, blocked: Bool, canBlock: Bool, setBlocked: @escaping (Bool) -> Void) -> CommentPerson {
        let person = key.map { Person(key: $0, name: name.trimmingCharacters(in: .whitespacesAndNewlines)) }
        return CommentPerson(
            name: name, blocked: blocked, canBlock: canBlock,
            canPick: person != nil && !blocked,
            highlighted: person != nil && !blocked && highlighted?.key == key,
            only: person != nil && onlyBy?.key == key,
            highlight: { [self] in highlighted = highlighted?.key == key ? nil : person },
            showOnly: { [self] in onlyBy = onlyBy?.key == key ? nil : person },
            setBlocked: setBlocked
        )
    }
}

struct CommentPerson {
    let name: String
    let blocked: Bool
    let canBlock: Bool
    let canPick: Bool
    let highlighted: Bool
    let only: Bool
    let highlight: () -> Void
    let showOnly: () -> Void
    let setBlocked: (Bool) -> Void
}

extension AppModel {
    /// Adds a name to the space's muted authors, or takes it out, and says so.
    func setFeedAuthorBlocked(vaultId: String, author: String, authorKey: String?, block: Bool) async {
        guard let fresh = vault(vaultId) else { return }
        var chat = fresh.chat ?? Vault.ChatSettings()
        var feed = chat.feed ?? Vault.FeedSettings(enabled: true)
        let names = FeedComments.withBlocked(feed.mutedAuthors, author: author, authorKey: authorKey, block: block)
        feed.mutedAuthors = names.isEmpty ? nil : names
        chat.feed = feed.normalized ?? Vault.FeedSettings(enabled: true)
        do {
            try await VaultEncryption(model: self).save(fresh, VaultChanges(chat: .some(chat.normalized)))
            say("\(block ? "Blocked" : "Unblocked") \(author.trimmingCharacters(in: .whitespacesAndNewlines))")
        } catch {
            say("Couldn't update blocked authors.")
        }
    }
}

// MARK: - The comments' summary

/// Asks for a post's comment summary, which `FeedCommentSummaries` keeps for here and the list.
@MainActor @Observable
final class CommentSummarizer {
    private(set) var running = false
    private(set) var error: String?
    @ObservationIgnored private var request = 0
    @ObservationIgnored private var askedByItself = false

    static func isAllowed(_ card: Card, _ model: AppModel) -> Bool {
        guard let vault = model.vault(card.vaultId), !model.viewOnly else { return false }
        guard !vault.isEncrypted, !vault.isWithheld, !model.lockedVaults.contains(vault.id), vault.allowsCloudTranslate else { return false }
        guard !model.repo.keyring.isEncrypted(card.vaultId), model.repo.keyring.key(card.vaultId) == nil else { return false }
        return !card.deleted && !card.archived && !card.template && card.seq > 0
    }

    static func langKey(_ card: Card, _ model: AppModel) -> String {
        FeedCommentSummaries.langKey(
            space: model.vault(card.vaultId)?.chat?.feed?.summaryLang,
            account: FeedAutoSummarizeStore.shared.prefs(for: model.accountId)?.lang
        )
    }

    static func summary(_ card: Card, _ model: AppModel) -> PttCommentsSummaryResponse? {
        guard isAllowed(card, model) else { return nil }
        return FeedCommentSummaries.shared.summary(account: model.accountId, cardId: card.id, langKey: langKey(card, model))
    }

    func forget(_ card: Card) {
        stop()
        FeedCommentSummaries.shared.drop(cardId: card.id)
    }

    /// Another language needs another summary.
    func startOver() {
        stop()
        askedByItself = false
    }

    private func stop() {
        request += 1
        running = false
        error = nil
    }

    func runByItself(_ card: Card, _ model: AppModel, loaded: Int) async {
        guard Self.isAllowed(card, model), loaded > 0, !running, !askedByItself, Self.summary(card, model) == nil,
              let prefs = FeedAutoSummarizeStore.shared.prefs(for: model.accountId),
              FeedDigest.shouldAutoSummarizeComments(
                  autoSummarizeComments: prefs.autoSummarizeComments, autoSummarizeSources: prefs.autoSummarizeSources,
                  feed: card.feed, commentCount: loaded
              ) else { return }
        await run(card, model, force: false)
    }

    func run(_ card: Card, _ model: AppModel, force: Bool) async {
        guard Self.isAllowed(card, model), !running else { return }
        let account = model.accountId, langKey = Self.langKey(card, model)
        let isDcard = card.feed?.isDcardPost == true
        let lang = FeedDigest.resolveFeedCardSummaryLang(
            spaceSummaryLang: model.vault(card.vaultId)?.chat?.feed?.summaryLang,
            profileLang: FeedAutoSummarizeStore.shared.prefs(for: account)?.lang,
            browserLang: TranslationCore.deviceLanguage(),
            platform: isDcard ? "dcard" : "ptt",
            title: card.title,
            text: Doc.plainText(card.content),
            url: card.feed?.url,
            fallback: "zh-Hant"
        )
        request += 1
        let mine = request
        askedByItself = true
        running = true
        error = nil
        defer { if mine == request { running = false } }
        do {
            let res = isDcard
                ? try await model.api.summarizeDcardComments(cardId: card.id, lang: lang, force: force)
                : try await model.api.summarizePttComments(cardId: card.id, lang: lang, force: force)
            guard mine == request, account == model.accountId, Self.isAllowed(card, model) else { return }
            FeedCommentSummaries.shared.put(account: account, cardId: card.id, langKey: langKey, summary: res)
        } catch {
            guard mine == request, account == model.accountId, !Task.isCancelled else { return }
            self.error = PttFeeds.friendlyError(error, fallback: "Could not summarize comments.")
        }
    }
}

/// Summarizes as the comments come, for a board that's set to.
private struct CommentSummaryByItself: ViewModifier {
    @Environment(AppModel.self) private var model
    let summary: CommentSummarizer
    let card: Card
    let loaded: Int

    private struct When: Equatable {
        let allowed: Bool
        let langKey: String
        let loaded: Int
        let prefs: UInt64
    }

    func body(content: Content) -> some View {
        let langKey = CommentSummarizer.langKey(card, model)
        let when = When(allowed: CommentSummarizer.isAllowed(card, model), langKey: langKey, loaded: loaded, prefs: FeedAutoSummarizeStore.shared.revision)
        content
            .onChange(of: langKey) { summary.startOver() }
            .onChange(of: when, initial: true) {
                guard when.allowed, loaded > 0 else { return }
                Task {
                    _ = await FeedAutoSummarizeStore.shared.ensurePrefsLoaded(accountId: model.accountId, api: model.api)
                    await summary.runByItself(card, model, loaded: loaded)
                }
            }
    }
}

private struct CommentSummaryView: View {
    @Environment(AppModel.self) private var model
    let summary: CommentSummarizer
    let card: Card

    var body: some View {
        if CommentSummarizer.isAllowed(card, model) {
            if let error = summary.error { Text(error).font(.system(size: 12.5)).foregroundStyle(Theme.alert) }
            if let made = CommentSummarizer.summary(card, model) { box(made) }
        }
    }

    private func box(_ made: PttCommentsSummaryResponse) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 8) {
                Text("Comment summary").font(.system(size: 13, weight: .semibold))
                Spacer(minLength: 4)
                Text("\(made.commentCount) comments\(made.cached == true ? " · Cached" : "") · AI \(made.usage.used)/\(made.usage.limit)")
                    .font(.system(size: 11).monospacedDigit())
                    .foregroundStyle(Theme.muted)
                    .lineLimit(1)
                Button(summary.running ? "…" : "Refresh") { Task { await summary.run(card, model, force: true) } }
                    .font(.system(size: 11.5, weight: .medium))
                    .foregroundStyle(summary.running ? Theme.muted : Theme.accent)
                    .buttonStyle(.plain)
                    .disabled(summary.running)
            }
            Text(made.summary)
            ForEach(Array(made.highlights.enumerated()), id: \.offset) { _, line in Text("• \(line)") }
            if !made.contrarian.isEmpty {
                Text("\(Text("Different angle:").bold()) \(made.contrarian)").foregroundStyle(Theme.muted)
            }
        }
        .font(.system(size: 13))
        .foregroundStyle(Theme.text)
        .textSelection(.enabled)
        .fixedSize(horizontal: false, vertical: true)
        .padding(.horizontal, 12)
        .padding(.vertical, 10)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Theme.sunken, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(Theme.line, lineWidth: 1))
    }
}

// MARK: - Parts

private struct CommentsColumn<Content: View>: View {
    @ViewBuilder let content: Content
    var body: some View { VStack(alignment: .leading, spacing: 6) { content }.frame(maxWidth: .infinity, alignment: .leading) }
}

private struct TapAbsorber: ViewModifier {
    let active: Bool
    func body(content: Content) -> some View {
        if active { content.contentShape(Rectangle()).onTapGesture {} } else { content }
    }
}

private struct CommentsHead<Actions: View>: View {
    let total: Int
    @ViewBuilder let actions: Actions

    var body: some View {
        FlowLayout(spacing: 4, fills: true) {
            Text(total > 0 ? "Comments (\(total))" : "Comments")
                .font(.system(size: 15, weight: .semibold))
                .foregroundStyle(Theme.text)
                .accessibilityAddTraits(.isHeader)
            Spacer(minLength: 0).layoutPriority(-1)
            actions
        }
    }
}

private struct CommentsMenu: View {
    let name: String
    let value: String?
    var usual = "All"
    let items: () -> [FilterPickItem]
    var body: some View {
        PickMenuChip(title: "\(name) comments", label: value ?? name, isSet: value != nil, items: items)
            .accessibilityLabel("\(name) comments: \(value ?? usual)")
    }
}

private struct CommentsAction: View {
    @Environment(\.isEnabled) private var isEnabled
    let label: String
    let icon: String
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            HStack(spacing: 5) {
                Image(systemName: icon).font(.system(size: 12))
                Text(label).font(.system(size: 13, weight: .medium))
            }
            .foregroundStyle(Theme.muted.opacity(isEnabled ? 1 : 0.5))
            .padding(.horizontal, 7)
            .frame(minHeight: 30)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }
}

private struct CommentsSearchToggle: View {
    let view: CommentsPicked
    var body: some View {
        Button {
            if view.searching { view.query = "" }
            view.searching.toggle()
        } label: {
            Image(systemName: "magnifyingglass")
                .font(.system(size: 13))
                .foregroundStyle(view.searching ? Theme.accent : Theme.muted)
                .frame(width: 30, height: 30)
                .background(view.searching ? Theme.accentSoft : .clear, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .help("Search comments")
        .accessibilityLabel("Search comments")
        .accessibilityAddTraits(view.searching ? .isSelected : [])
    }
}

/// Whose comments alone show, and the search field, under the head.
private struct CommentsSearch: View {
    @Bindable var view: CommentsPicked
    let hint: String
    @FocusState private var focused: Bool

    var body: some View {
        if let person = view.onlyBy {
            Button("Author: \(person.name) ×") { view.onlyBy = nil }
                .font(.system(size: 13))
                .foregroundStyle(Theme.text)
                .padding(.horizontal, 10)
                .padding(.vertical, 5)
                .background(Theme.accentSoft, in: Capsule())
                .buttonStyle(.plain)
                .accessibilityHint("Shows all authors")
        }
        if view.searching {
            TextField(hint, text: $view.query)
                .textFieldStyle(.plain)
                .font(.system(size: 13.5))
                .autocorrectionDisabled()
                #if os(iOS)
                .textInputAutocapitalization(.never)
                #endif
                .focused($focused)
                .padding(.horizontal, 11)
                .padding(.vertical, 8)
                .background(Theme.surface, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: 8, style: .continuous).strokeBorder(Theme.line, lineWidth: 1))
                .onAppear { focused = true }
                .onChange(of: view.query) { _, query in if query.count > 64 { view.query = String(query.prefix(64)) } }
        }
    }
}

private struct CommentsNote: View {
    let text: String
    init(_ text: String) { self.text = text }
    var body: some View { Text(text).font(.system(size: 13)).foregroundStyle(Theme.muted).padding(.vertical, 4) }
}

private struct CommentsError: View {
    let text: String
    let retry: () -> Void
    var body: some View {
        HStack(spacing: 8) {
            Text(text).font(.system(size: 13)).foregroundStyle(Theme.alert)
            QuietButton(label: "Retry", action: retry)
        }
    }
}

private struct CommentsLoading: View {
    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            CommentsNote("Loading comments…")
            ForEach(0 ..< 3, id: \.self) { _ in
                HStack(alignment: .top, spacing: 8) {
                    Circle().fill(Theme.sunken).frame(width: 24, height: 24)
                    VStack(alignment: .leading, spacing: 5) {
                        Capsule().fill(Theme.sunken).frame(width: 110, height: 11)
                        Capsule().fill(Theme.sunken).frame(height: 12).padding(.trailing, 60)
                    }
                }
                .padding(.vertical, 7)
                .accessibilityHidden(true)
            }
        }
    }
}

private struct CommentsLine: View {
    var body: some View { Rectangle().fill(Theme.line).frame(height: 1) }
}

private struct ShowAllComments: View {
    let total: Int
    let shown: Int
    let view: CommentsPicked
    var body: some View {
        if shown < total { QuietButton(label: "Show all \(total) comments (\(total - shown) more)") { view.showAll = true } }
    }
}

private struct CommentsHeading: View {
    let kind: DcardCommentSectionKind
    var body: some View {
        HStack(spacing: 5) {
            if kind == .pinned { Image(systemName: "pin").font(.system(size: 10)) }
            Text(kind.label).font(.system(size: 11.5, weight: .semibold))
        }
        .foregroundStyle(Theme.muted)
        .padding(.top, 9)
        .padding(.bottom, 4)
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(.isHeader)
    }
}

/// A muted word that's pressed: Show, Hide, Retry, View 3 more replies.
private struct QuietButton: View {
    let label: String
    let action: () -> Void
    var body: some View { Button(action: action) { QuietLabel(label: label) }.buttonStyle(.plain) }
}

private struct QuietLink: View {
    let label: String
    let url: URL
    var body: some View { Link(destination: url) { QuietLabel(label: label) }.buttonStyle(.plain) }
}

private struct QuietLabel: View {
    let label: String
    var body: some View {
        Text(label).font(.system(size: 12.5, weight: .medium)).foregroundStyle(Theme.muted).padding(.vertical, 4).contentShape(Rectangle())
    }
}

/// One comment, or a reply under one, with its words and whatever follows them.
private struct CommentRow<Avatar: View, Content: View>: View {
    let who: CommentPerson
    let view: CommentsPicked
    let id: String
    var isReply = false
    var last = false
    var floor: String? = nil
    let time: String
    let isOp: Bool
    var up: Bool? = nil
    var pinned = false
    var likes = 0
    /// Whether replies hang under it, on a line from its picture.
    var thread = false
    @ViewBuilder let avatar: Avatar
    @ViewBuilder let content: Content

    private var hidden: Bool { who.blocked && !view.peeked.contains(id) }
    private var size: CGFloat { isReply ? 22 : 24 }

    var body: some View {
        HStack(alignment: hidden ? .center : .top, spacing: 8) {
            if hidden {
                Image(systemName: "eye.slash")
                    .font(.system(size: 11))
                    .foregroundStyle(Theme.muted)
                    .frame(width: size, height: size)
                    .background(Theme.sunken, in: Circle())
                    .overlay(Circle().strokeBorder(Theme.line, lineWidth: 1))
                    .accessibilityHidden(true)
                Text(isReply ? "This reply is blocked" : "This comment is blocked").font(.system(size: 13)).italic().foregroundStyle(Theme.muted)
                QuietButton(label: "Show") { view.togglePeek(id) }
                Spacer(minLength: 0)
                CommentMenu(who: who)
            } else {
                avatar
                VStack(alignment: .leading, spacing: 1) {
                    HStack(alignment: .top, spacing: 4) {
                        about.frame(maxWidth: .infinity, minHeight: 24, alignment: .leading)
                        if who.blocked { QuietButton(label: "Hide") { view.togglePeek(id) } }
                        CommentMenu(who: who)
                    }
                    content
                }
            }
        }
        .padding(.vertical, isReply ? 0 : 7)
        .overlay(alignment: .topLeading) {
            if thread, !hidden {
                Rectangle().fill(Theme.line).frame(width: 2).padding(.top, 7 + size + 5).padding(.bottom, 7).padding(.leading, size / 2 - 1)
            }
        }
        .overlay(alignment: .bottom) { if !last, !isReply { CommentsLine() } }
        // Past the comments' edges, so the words stay in line with the others'.
        .background { tint.padding(.horizontal, isReply ? -6 : -10) }
    }

    @ViewBuilder
    private var tint: some View {
        if !hidden, who.highlighted {
            Theme.accentSoft.opacity(0.58)
                .overlay(alignment: .leading) { Theme.accent.frame(width: isReply ? 2 : 3) }
                .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
        } else if !hidden, pinned {
            Theme.accentSoft.opacity(0.22).clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
        }
    }

    private var about: some View {
        FlowLayout(spacing: 6) {
            if let floor { Text(floor).font(.system(size: 11, weight: .semibold)).foregroundStyle(Theme.muted) }
            if who.canPick {
                Button(action: who.highlight) { name }.buttonStyle(.plain).accessibilityAddTraits(who.highlighted ? .isSelected : [])
            } else {
                name
            }
            if !time.isEmpty { Text(time).font(.system(size: 12)).foregroundStyle(Theme.muted.opacity(0.85)) }
            if isOp { pill("OP", Theme.muted, Theme.sunken, Theme.line) }
            if pinned { pill("Pinned", Theme.accent, Theme.accentSoft, Theme.accent.opacity(0.26)) }
            if let up {
                Text(up ? "↑" : "↓")
                    .font(.system(size: 12, weight: .bold))
                    .foregroundStyle(up ? Theme.color(0x15803D, 0x4ADE80) : Theme.color(0xB91C1C, 0xF87171))
                    .accessibilityLabel(up ? "Upvoted" : "Downvoted")
            }
            if likes > 0 {
                HStack(spacing: 3) {
                    Image(systemName: "heart").font(.system(size: 10))
                    Text(DcardFeeds.formatCountLabel(likes)).font(.system(size: 12))
                }
                .foregroundStyle(Theme.muted)
                .accessibilityElement(children: .ignore)
                .accessibilityLabel("\(likes) likes")
            }
        }
    }

    private var name: some View {
        Text(who.name)
            .font(.system(size: 13, weight: who.highlighted ? .semibold : .medium))
            .foregroundStyle(who.highlighted ? Theme.accent : Theme.muted)
            .lineLimit(1)
    }

    private func pill(_ label: String, _ color: Color, _ fill: Color, _ border: Color) -> some View {
        Text(label)
            .font(.system(size: 10.5, weight: .medium))
            .foregroundStyle(color)
            .padding(.horizontal, 5)
            .frame(height: 16)
            .background(fill, in: Capsule())
            .overlay(Capsule().strokeBorder(border, lineWidth: 1))
    }
}

private struct CommentMenu: View {
    let who: CommentPerson

    var body: some View {
        if who.canPick || who.canBlock {
            Menu {
                if who.canPick {
                    Button(who.highlighted ? "Clear highlight (\(who.name))" : "Highlight comments by \(who.name)", systemImage: "eye", action: who.highlight)
                    Button(who.only ? "Show all authors" : "Only comments by \(who.name)", systemImage: "magnifyingglass", action: who.showOnly)
                }
                if who.canBlock {
                    if who.blocked {
                        Button("Unblock \(who.name)", systemImage: "eye") { who.setBlocked(false) }
                    } else {
                        Button("Block \(who.name)", systemImage: "eye.slash", role: .destructive) { who.setBlocked(true) }
                    }
                }
            } label: {
                Image(systemName: "ellipsis").font(.system(size: 13)).foregroundStyle(Theme.muted).frame(width: 28, height: 24).contentShape(Rectangle())
            }
            .menuStyle(.button)
            .buttonStyle(.plain)
            .menuIndicator(.hidden)
            .fixedSize()
            .accessibilityLabel("Comment actions for \(who.name)")
        }
    }
}
