import NotesKit
import SwiftUI

private enum PttPalette {
    static let badgeBg = Theme.color(0x1B3B6F, 0x388BFD).opacity(0.16)
    static let badgeFg = Theme.color(0x153B73, 0x79C0FF)
    static let boomBg = Theme.color(0xE53935, 0xEF4444).opacity(0.18)
    static let boomFg = Theme.color(0xC62828, 0xFF6B6B)
    static let hotBg = Theme.color(0xF59E0B, 0xF59E0B).opacity(0.18)
    static let hotFg = Theme.color(0xB45309, 0xFBBF24)
    static let warmBg = Theme.color(0x10B981, 0x10B981).opacity(0.16)
    static let warmFg = Theme.color(0x047857, 0x34D399)
    static let booBg = Theme.color(0x64748B, 0x64748B).opacity(0.16)
    static let booFg = Theme.color(0x475569, 0x94A3B8)
    static let userFg = Theme.color(0x92400E, 0xFCD34D)
}

struct PttPushBadgeView: View {
    let label: String?
    let score: Int?

    private var displayText: String {
        let trimmed = (label ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmed.isEmpty { return trimmed }
        if let score, score != 0 { return PttFeeds.formatPushLabel(score) }
        return ""
    }

    private var toneColors: (Color, Color) {
        switch PttFeeds.pushTone(label: displayText, score: score) {
        case .boom: (PttPalette.boomBg, PttPalette.boomFg)
        case .hot: (PttPalette.hotBg, PttPalette.hotFg)
        case .warm: (PttPalette.warmBg, PttPalette.warmFg)
        case .boo: (PttPalette.booBg, PttPalette.booFg)
        case .neutral: (Theme.sunken, Theme.muted)
        }
    }

    var body: some View {
        let text = displayText
        if !text.isEmpty {
            let colors = toneColors
            Text(text)
                .font(.system(size: 11, weight: .bold).monospacedDigit())
                .foregroundStyle(colors.1)
                .padding(.horizontal, 6)
                .padding(.vertical, 1)
                .background(colors.0, in: Capsule())
        }
    }
}

/// Feed attribution bar (platform pill, PTT board + push score, author/source, and Open ↗ link).
struct FeedSourceHeaderView: View {
    let feed: CardFeedSource

    private var isPtt: Bool { feed.platform.lowercased() == "ptt" }
    private var who: String? {
        if let a = feed.author, !a.isEmpty { return a }
        if let s = feed.source, !s.isEmpty { return s }
        return nil
    }
    private var secondary: String? {
        guard let a = feed.author, !a.isEmpty, let s = feed.source, !s.isEmpty, s != a else { return nil }
        return s
    }

    var body: some View {
        FlowLayout(spacing: 6, fits: true) {
            Text(feed.platformLabel)
                .font(.system(size: 11, weight: .semibold))
                .foregroundStyle(isPtt ? PttPalette.badgeFg : Theme.text)
                .padding(.horizontal, 7)
                .padding(.vertical, 1)
                .background(isPtt ? PttPalette.badgeBg : Theme.sunken, in: Capsule())
                .overlay(Capsule().strokeBorder(Theme.line, lineWidth: 1))

            if isPtt, let board = feed.pttBoard, !board.isEmpty {
                Text(board)
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundStyle(Theme.text)
                    .padding(.horizontal, 6)
                    .padding(.vertical, 1)
                    .background(Theme.sunken, in: Capsule())
                    .overlay(Capsule().strokeBorder(Theme.line, lineWidth: 1))
            }

            if isPtt {
                PttPushBadgeView(label: feed.pttPushLabel, score: feed.pttPushScore)
            }

            if let who {
                Text(who)
                    .font(.system(size: 12, weight: .semibold))
                    .foregroundStyle(Theme.text)
                    .lineLimit(1)
            }

            if let secondary {
                Text("· \(secondary)")
                    .font(.system(size: 11.5))
                    .foregroundStyle(Theme.muted)
                    .lineLimit(1)
            }

            if let url = PttFeeds.safeHttpURL(feed.url) {
                Link("Open ↗", destination: url)
                    .font(.system(size: 11.5, weight: .medium))
                    .foregroundStyle(Theme.accent)
            }
        }
    }
}

/// Expandable inline PTT推文 toggle inside a stream bubble.
struct PttBubbleCommentsToggle: View {
    let card: Card
    @State private var open = false

    private var buttonLabel: String {
        if open { return "收起推文" }
        if let count = card.feed?.pttCommentCount, count > 0 { return "💬 推文 (\(count))" }
        return "💬 查看推文"
    }

    var body: some View {
        if card.feed?.isPttArticle == true && !card.deleted && card.seq > 0 {
            VStack(alignment: .leading, spacing: 6) {
                Button {
                    open.toggle()
                } label: {
                    Text(buttonLabel)
                        .font(.system(size: 12, weight: .medium))
                        .foregroundStyle(open ? Theme.accent : Theme.text)
                        .padding(.horizontal, 9)
                        .padding(.vertical, 3)
                        .background(Theme.sunken, in: Capsule())
                        .overlay(Capsule().strokeBorder(open ? Theme.accent : Theme.line, lineWidth: 1))
                }
                .buttonStyle(.plain)

                if open {
                    PttCommentsView(card: card, compact: true)
                }
            }
            .padding(.top, 4)
        }
    }
}

private enum PttCommentFilter: String, CaseIterable {
    case all, push, boo, op
}

private enum FeedBusyAction: Equatable {
    case sync, remove
}

private struct IndexedPttComment: Identifiable {
    let floor: Int
    let comment: PttComment
    var id: String { "\(floor)-\(comment.userId)-\(comment.time)" }
}

/// Live Taiwan PTT推文 viewer with 推/噓/原PO filters, Refresh, and optional Gemma 4 AI comment summary.
struct PttCommentsView: View {
    @Environment(AppModel.self) private var model
    let card: Card
    var compact = false

    private static let initialVisibleCount = 80

    @State private var data: PttCommentsResponse?
    @State private var loading = true
    @State private var refreshing = false
    @State private var errorMessage: String?
    @State private var filter: PttCommentFilter = .all
    @State private var showAll = false
    @State private var summary: PttCommentsSummaryResponse?
    @State private var summarizing = false
    @State private var summaryError: String?
    @State private var requestSeq = 0
    @State private var summarySeq = 0

    private var cloudAiAllowed: Bool {
        guard let vault = model.vault(card.vaultId) else { return true }
        return vault.allowsCloudTranslate
    }

    private var canSummarize: Bool {
        !summarizing && !loading && !refreshing && data != nil && !(data?.comments.isEmpty ?? true)
    }

    private var authorIdLower: String {
        let fromLive = data?.authorId.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if !fromLive.isEmpty { return fromLive.lowercased() }
        return PttFeeds.extractAuthorId(card.feed?.author).lowercased()
    }

    private var indexedComments: [IndexedPttComment] {
        (data?.comments ?? []).enumerated().map { IndexedPttComment(floor: $0.offset + 1, comment: $0.element) }
    }

    private var opCount: Int {
        let op = authorIdLower
        guard !op.isEmpty else { return 0 }
        return indexedComments.filter { $0.comment.userId.lowercased() == op }.count
    }

    private var filteredComments: [IndexedPttComment] {
        switch filter {
        case .all:
            return indexedComments
        case .push:
            return indexedComments.filter { $0.comment.tag == "推" }
        case .boo:
            return indexedComments.filter { $0.comment.tag == "噓" }
        case .op:
            let op = authorIdLower
            guard !op.isEmpty else { return [] }
            return indexedComments.filter { $0.comment.userId.lowercased() == op }
        }
    }

    var body: some View {
        containerContent
            .padding(compact ? 8 : 12)
            .background(Theme.sunken, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(Theme.line, lineWidth: 1))
            .modifier(CompactTapAbsorber(active: compact))
            .task(id: card.id) {
                summarySeq += 1
                data = nil
                loading = true
                refreshing = false
                errorMessage = nil
                summary = nil
                summarizing = false
                summaryError = nil
                filter = .all
                showAll = false
                await loadComments(refresh: false)
            }
    }

    private var containerContent: some View {
        VStack(alignment: .leading, spacing: 8) {
            headerRow
            if let summaryError {
                Text(summaryError)
                    .font(.system(size: 12))
                    .foregroundStyle(Theme.alert)
            }
            if let summary {
                PttCommentSummaryCard(summary: summary)
            }
            commentsBody
        }
    }

    @ViewBuilder
    private var headerRow: some View {
        FlowLayout(spacing: 6) {
            Text("PTT 推文")
                .font(.system(size: 13, weight: .semibold))
                .foregroundStyle(Theme.text)

            if let data {
                PttPushBadgeView(label: data.pushLabel, score: data.netScore)
                Text("推 \(data.pushCount)")
                    .font(.system(size: 12, weight: .semibold).monospacedDigit())
                    .foregroundStyle(PttPalette.warmFg)
                Text("噓 \(data.booCount)")
                    .font(.system(size: 12, weight: .semibold).monospacedDigit())
                    .foregroundStyle(PttPalette.boomFg)
                Text("→ \(data.arrowCount)")
                    .font(.system(size: 12).monospacedDigit())
                    .foregroundStyle(Theme.muted)
                Text("(\(data.comments.count) 樓)")
                    .font(.system(size: 12).monospacedDigit())
                    .foregroundStyle(Theme.muted)
            }

            if cloudAiAllowed {
                Button {
                    Task { await runSummary() }
                } label: {
                    Text(summarizing ? "整理中…" : "AI 整理推文")
                        .font(.system(size: 12, weight: .medium))
                        .foregroundStyle(canSummarize ? Theme.accent : Theme.muted)
                        .padding(.horizontal, 8)
                        .padding(.vertical, 3)
                        .background(Theme.surface, in: RoundedRectangle(cornerRadius: 7, style: .continuous))
                        .overlay(RoundedRectangle(cornerRadius: 7, style: .continuous).strokeBorder(Theme.line, lineWidth: 1))
                }
                .buttonStyle(.plain)
                .disabled(!canSummarize)
            }

            let canRefresh = !loading && !refreshing
            Button {
                Task { await loadComments(refresh: true) }
            } label: {
                Text(refreshing ? "更新中…" : "Refresh")
                    .font(.system(size: 12, weight: .medium))
                    .foregroundStyle(canRefresh ? Theme.accent : Theme.muted)
                    .padding(.horizontal, 8)
                    .padding(.vertical, 3)
                    .background(Theme.surface, in: RoundedRectangle(cornerRadius: 7, style: .continuous))
                    .overlay(RoundedRectangle(cornerRadius: 7, style: .continuous).strokeBorder(Theme.line, lineWidth: 1))
            }
            .buttonStyle(.plain)
            .disabled(!canRefresh)
        }
    }

    @ViewBuilder
    private var commentsBody: some View {
        if loading {
            Text("載入推文中…")
                .font(.system(size: 12.5))
                .foregroundStyle(Theme.muted)
        } else if let errorMessage {
            HStack {
                Text(errorMessage)
                    .font(.system(size: 12.5))
                    .foregroundStyle(Theme.alert)
                Spacer()
                Button("Retry") {
                    Task { await loadComments(refresh: true) }
                }
                .font(.system(size: 12.5, weight: .medium))
            }
        } else if let data, !data.comments.isEmpty {
            filterRow(data: data)
            let items = filteredComments
            if items.isEmpty {
                Text("此篩選條件下沒有推文。")
                    .font(.system(size: 12.5))
                    .foregroundStyle(Theme.muted)
            } else {
                let visible = showAll ? items : Array(items.prefix(Self.initialVisibleCount))
                let hiddenCount = max(0, items.count - visible.count)
                let op = authorIdLower
                VStack(alignment: .leading, spacing: 4) {
                    ForEach(visible) { item in
                        PttCommentRowView(
                            floor: item.floor,
                            comment: item.comment,
                            isOp: !op.isEmpty && item.comment.userId.lowercased() == op
                        )
                    }
                }
                if hiddenCount > 0 {
                    Button("顯示全部 \(items.count) 則推文（尚有 \(hiddenCount) 則）") {
                        showAll = true
                    }
                    .font(.system(size: 12.5, weight: .medium))
                    .foregroundStyle(Theme.accent)
                    .buttonStyle(.plain)
                    .padding(.top, 2)
                }
            }
        } else {
            Text("目前尚無推文。")
                .font(.system(size: 12.5))
                .foregroundStyle(Theme.muted)
        }
    }

    @ViewBuilder
    private func filterRow(data: PttCommentsResponse) -> some View {
        FlowLayout(spacing: 5) {
            filterChip("全部 (\(data.comments.count))", target: .all)
            filterChip("推 (\(data.pushCount))", target: .push)
            filterChip("噓 (\(data.booCount))", target: .boo)
            if !authorIdLower.isEmpty {
                filterChip("原PO (\(opCount))", target: .op)
            }
        }
    }

    private func filterChip(_ title: String, target: PttCommentFilter) -> some View {
        let active = filter == target
        return Button {
            filter = target
        } label: {
            Text(title)
                .font(.system(size: 12, weight: active ? .semibold : .regular))
                .foregroundStyle(active ? Theme.text : Theme.muted)
                .padding(.horizontal, 9)
                .padding(.vertical, 3)
                .background(active ? Theme.accentSoft : Theme.surface, in: Capsule())
                .overlay(Capsule().strokeBorder(active ? Theme.accent : Theme.line, lineWidth: 1))
        }
        .buttonStyle(.plain)
    }

    @MainActor
    private func loadComments(refresh: Bool) async {
        let targetCardId = card.id
        requestSeq += 1
        let seq = requestSeq
        if refresh {
            refreshing = true
            summarySeq += 1
            summarizing = false
            summary = nil
            summaryError = nil
        } else {
            loading = true
            refreshing = false
        }
        errorMessage = nil
        do {
            let res = try await model.api.pttComments(cardId: targetCardId, refresh: refresh)
            guard !Task.isCancelled, seq == requestSeq, targetCardId == card.id else { return }
            data = res
        } catch {
            guard !Task.isCancelled, seq == requestSeq, targetCardId == card.id else { return }
            errorMessage = PttFeeds.friendlyError(error, fallback: "Could not load PTT comments.")
        }
        if seq == requestSeq && targetCardId == card.id {
            loading = false
            refreshing = false
        }
    }

    @MainActor
    private func runSummary() async {
        guard canSummarize else { return }
        let targetCardId = card.id
        summarySeq += 1
        let seq = summarySeq
        summarizing = true
        summaryError = nil
        do {
            let res = try await model.api.summarizePttComments(cardId: targetCardId)
            guard !Task.isCancelled, seq == summarySeq, targetCardId == card.id else { return }
            summary = res
        } catch {
            guard !Task.isCancelled, seq == summarySeq, targetCardId == card.id else { return }
            summaryError = PttFeeds.friendlyError(error, fallback: "Could not summarize comments.")
        }
        if seq == summarySeq && targetCardId == card.id {
            summarizing = false
        }
    }
}

private struct CompactTapAbsorber: ViewModifier {
    let active: Bool

    func body(content: Content) -> some View {
        if active {
            content.contentShape(Rectangle()).onTapGesture {}
        } else {
            content
        }
    }
}

private struct PttCommentSummaryCard: View {
    let summary: PttCommentsSummaryResponse

    var body: some View {
        VStack(alignment: .leading, spacing: 5) {
            HStack {
                Text("AI 推文摘要")
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundStyle(Theme.text)
                Spacer()
                Text("\(summary.commentCount) 則 · AI \(summary.usage.used)/\(summary.usage.limit)")
                    .font(.system(size: 11).monospacedDigit())
                    .foregroundStyle(Theme.muted)
            }
            Text(summary.summary)
                .font(.system(size: 13))
                .foregroundStyle(Theme.text)
            ForEach(Array(summary.highlights.enumerated()), id: \.offset) { _, line in
                Text("• \(line)")
                    .font(.system(size: 12.5))
                    .foregroundStyle(Theme.text)
            }
            if !summary.contrarian.isEmpty {
                Text("反面意見：\(summary.contrarian)")
                    .font(.system(size: 12.5))
                    .foregroundStyle(Theme.muted)
            }
        }
        .padding(10)
        .background(Theme.surface, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 8, style: .continuous).strokeBorder(Theme.accent.opacity(0.35), lineWidth: 1))
    }
}

private struct PttCommentRowView: View {
    let floor: Int
    let comment: PttComment
    let isOp: Bool

    private var tagColor: Color {
        switch comment.tag {
        case "推": PttPalette.warmFg
        case "噓": PttPalette.boomFg
        default: PttPalette.hotFg
        }
    }

    private var attributedContent: AttributedString {
        var result = AttributedString()
        for part in Doc.splitLinks(comment.content) {
            var piece = AttributedString(part.text)
            if let href = part.href, let url = PttFeeds.safeHttpURL(href) {
                piece.link = url
                piece.foregroundColor = Theme.accent
                piece.underlineStyle = .single
            }
            result.append(piece)
        }
        return result
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            HStack(spacing: 6) {
                Text("\(floor)F")
                    .font(.system(size: 11).monospacedDigit())
                    .foregroundStyle(Theme.muted)
                Text(comment.tag)
                    .font(.system(size: 12.5, weight: .bold))
                    .foregroundStyle(tagColor)
                Text(comment.userId)
                    .font(.system(size: 12.5, weight: .semibold))
                    .foregroundStyle(PttPalette.userFg)
                if isOp {
                    Text("原PO")
                        .font(.system(size: 10, weight: .bold))
                        .foregroundStyle(Theme.accent)
                        .padding(.horizontal, 4)
                        .padding(.vertical, 1)
                        .background(Theme.accentSoft, in: RoundedRectangle(cornerRadius: 4, style: .continuous))
                }
                Spacer()
                if !comment.time.isEmpty {
                    Text(comment.time)
                        .font(.system(size: 11).monospacedDigit())
                        .foregroundStyle(Theme.muted)
                }
            }
            Text(attributedContent)
                .font(.system(size: 13))
                .foregroundStyle(Theme.text)
                .fixedSize(horizontal: false, vertical: true)
        }
        .padding(.horizontal, 8)
        .padding(.vertical, 5)
        .background(isOp ? Theme.accentSoft : Theme.surface.opacity(0.65), in: RoundedRectangle(cornerRadius: 6, style: .continuous))
    }
}

/// Space Settings section for managing Taiwan PTT board subscriptions and connected feeds.
struct PttFeedSourcesSection: View {
    @Environment(AppModel.self) private var model
    let vault: Vault

    @State private var feeds: [SpaceFeedItem] = []
    @State private var loading = true
    @State private var loadError: String?
    @State private var boardInput = ""
    @State private var minPush = 0
    @State private var skipAnnouncements = true
    @State private var submitting = false
    @State private var busyById: [String: FeedBusyAction] = [:]
    @State private var pendingRemove: SpaceFeedItem?
    @State private var errorMessage: String?

    var body: some View {
        if vault.isAdmin && !vault.isWithheld {
            if vault.isEncrypted {
                Section("Feed sources / PTT 批踢踢") {
                    Text("Feed sources aren’t available on end-to-end encrypted spaces because feeds sync on the server. Create a regular space to follow PTT boards or RSS feeds.")
                        .font(.callout)
                        .foregroundStyle(Theme.muted)
                }
            } else {
                Section {
                    presetPicker
                    TextField("PTT board name or URL (e.g. Gossiping, Stock, Soft_Job)", text: $boardInput)
                        .disabled(submitting)
                        .autocorrectionDisabled()
                        .onSubmit {
                            Task { await addBoard() }
                        }
                        #if os(iOS)
                        .textInputAutocapitalization(.never)
                        #endif
                    Picker("Minimum push count", selection: $minPush) {
                        ForEach(PttFeeds.minPushOptions, id: \.value) { opt in
                            Text(opt.label).tag(opt.value)
                        }
                    }
                    .disabled(submitting)
                    Toggle("Skip pinned [公告] announcements", isOn: $skipAnnouncements)
                        .disabled(submitting)
                    if let errorMessage {
                        Text(errorMessage)
                            .font(.callout)
                            .foregroundStyle(Theme.alert)
                    }
                    Button(submitting ? "Adding PTT board…" : "Add PTT board & sync") {
                        Task { await addBoard() }
                    }
                    .disabled(submitting)

                    feedsList
                } header: {
                    Text("Feed sources / PTT 批踢踢")
                } footer: {
                    Text("Subscribe to any Taiwan PTT board without a PTT login. Posts import with full text, images, and live 推文.")
                }
                .confirmationDialog(
                    pendingRemove.map { "Remove \($0.title)?" } ?? "Remove feed?",
                    isPresented: Binding(get: { pendingRemove != nil }, set: { if !$0 { pendingRemove = nil } }),
                    titleVisibility: .visible
                ) {
                    if let target = pendingRemove {
                        Button("Remove", role: .destructive) {
                            pendingRemove = nil
                            Task { await removeFeed(target) }
                        }
                    }
                    Button("Cancel", role: .cancel) { pendingRemove = nil }
                } message: {
                    Text("New posts will stop syncing. Entries already imported into this space will stay.")
                }
                .task(id: vault.id) {
                    feeds = []
                    loading = true
                    loadError = nil
                    boardInput = ""
                    minPush = 0
                    skipAnnouncements = true
                    submitting = false
                    busyById = [:]
                    pendingRemove = nil
                    errorMessage = nil
                    await reloadFeeds()
                }
            }
        }
    }

    private var presetPicker: some View {
        FlowLayout(spacing: 6) {
            ForEach(PttFeeds.boardPresets) { preset in
                let active = boardInput.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == preset.board.lowercased()
                Button {
                    boardInput = preset.board
                    errorMessage = nil
                } label: {
                    Text("\(preset.board) \(preset.label)")
                        .font(.system(size: 12, weight: active ? .semibold : .regular))
                        .foregroundStyle(active ? Theme.text : Theme.muted)
                        .padding(.horizontal, 9)
                        .padding(.vertical, 4)
                        .background(active ? Theme.accentSoft : Theme.sunken, in: Capsule())
                        .overlay(Capsule().strokeBorder(active ? Theme.accent : Theme.line, lineWidth: 1))
                }
                .buttonStyle(.plain)
                .disabled(submitting)
            }
        }
        .padding(.vertical, 4)
    }

    @ViewBuilder
    private var feedsList: some View {
        if loading {
            Text("Loading connected feeds…")
                .font(.callout)
                .foregroundStyle(Theme.muted)
        } else if let loadError {
            VStack(alignment: .leading, spacing: 4) {
                Text(loadError)
                    .font(.callout)
                    .foregroundStyle(Theme.alert)
                Button("Retry") {
                    Task { await reloadFeeds() }
                }
            }
        } else if feeds.isEmpty {
            Text("No feeds connected to this space yet.")
                .font(.callout)
                .foregroundStyle(Theme.muted)
        } else {
            ForEach(feeds) { feed in
                feedRow(feed)
            }
        }
    }

    private func feedRow(_ feed: SpaceFeedItem) -> some View {
        let busyAction = busyById[feed.id]
        let isBusy = busyAction != nil
        let isPtt = feed.platform.lowercased() == "ptt"
        return VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 6) {
                Text(PttFeeds.platformLabel(feed.platform))
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundStyle(isPtt ? PttPalette.badgeFg : Theme.text)
                    .padding(.horizontal, 7)
                    .padding(.vertical, 1)
                    .background(isPtt ? PttPalette.badgeBg : Theme.sunken, in: Capsule())
                Text(feed.title)
                    .font(.subheadline.weight(.semibold))
                    .lineLimit(1)
            }
            Text("\(feed.lastItemCount) imported · every \(feed.intervalMinutes)m")
                .font(.caption)
                .foregroundStyle(Theme.muted)
            if let err = feed.lastError, !err.isEmpty {
                Text(err)
                    .font(.caption)
                    .foregroundStyle(Theme.alert)
            }
            HStack(spacing: 16) {
                if feed.kind == "rss" && !feed.paused {
                    Button(busyAction == .sync ? "Syncing…" : "Sync now") {
                        Task { await syncFeed(feed) }
                    }
                    .disabled(isBusy)
                }
                Button(busyAction == .remove ? "Removing…" : "Remove", role: .destructive) {
                    pendingRemove = feed
                }
                .disabled(isBusy)
            }
            .font(.callout)
            .buttonStyle(.borderless)
        }
        .padding(.vertical, 2)
    }

    @MainActor
    private func reloadFeeds() async {
        let targetVaultId = vault.id
        loading = true
        loadError = nil
        do {
            let list = try await model.api.listSpaceFeeds(vaultId: targetVaultId)
            guard !Task.isCancelled, targetVaultId == vault.id else { return }
            feeds = list
        } catch {
            guard !Task.isCancelled, targetVaultId == vault.id else { return }
            loadError = PttFeeds.friendlyError(error, fallback: "Could not load feeds.")
        }
        if targetVaultId == vault.id {
            loading = false
        }
    }

    @MainActor
    private func addBoard() async {
        guard !submitting else { return }
        guard let board = PttFeeds.normalizeBoardName(boardInput) else {
            errorMessage = "Enter a valid PTT board name (e.g. Gossiping, Stock, Soft_Job)."
            return
        }
        let targetVaultId = vault.id
        submitting = true
        errorMessage = nil
        do {
            let res = try await model.api.createPttBoardFeed(
                vaultId: targetVaultId,
                pttBoard: board,
                minPush: minPush,
                skipAnnouncements: skipAnnouncements
            )
            guard !Task.isCancelled, targetVaultId == vault.id else { return }
            feeds.insert(res.feed, at: 0)
            loadError = nil
            loading = false
            boardInput = ""
            let count = res.imported ?? 0
            if count > 0 { await model.sync?.sync() }
            if let err = res.feed.lastError, !err.isEmpty {
                model.say("PTT board added, first sync failed: \(err)")
            } else if count > 0 {
                model.say("Added \(res.feed.title) · imported \(count) posts")
            } else {
                model.say("Added \(res.feed.title)")
            }
        } catch {
            guard !Task.isCancelled, targetVaultId == vault.id else { return }
            errorMessage = PttFeeds.friendlyError(error, fallback: "Could not add PTT board.")
        }
        if targetVaultId == vault.id {
            submitting = false
        }
    }

    @MainActor
    private func syncFeed(_ feed: SpaceFeedItem) async {
        guard busyById[feed.id] == nil else { return }
        let targetVaultId = vault.id
        busyById[feed.id] = .sync
        do {
            let res = try await model.api.syncSpaceFeedNow(vaultId: targetVaultId, feedId: feed.id)
            guard !Task.isCancelled, targetVaultId == vault.id else { return }
            feeds = feeds.map { $0.id == feed.id ? res.feed : $0 }
            if res.imported > 0 { await model.sync?.sync() }
            model.say(res.imported > 0 ? "Imported \(res.imported) new posts" : "Already up to date")
        } catch {
            guard !Task.isCancelled, targetVaultId == vault.id else { return }
            model.say(PttFeeds.friendlyError(error, fallback: "Could not sync feed."))
        }
        if targetVaultId == vault.id {
            busyById.removeValue(forKey: feed.id)
        }
    }

    @MainActor
    private func removeFeed(_ feed: SpaceFeedItem) async {
        guard busyById[feed.id] == nil else { return }
        let targetVaultId = vault.id
        busyById[feed.id] = .remove
        do {
            try await model.api.deleteSpaceFeed(vaultId: targetVaultId, feedId: feed.id)
            guard !Task.isCancelled, targetVaultId == vault.id else { return }
            feeds.removeAll { $0.id == feed.id }
            model.say("Feed removed")
        } catch {
            guard !Task.isCancelled, targetVaultId == vault.id else { return }
            model.say(PttFeeds.friendlyError(error, fallback: "Could not remove feed."))
        }
        if targetVaultId == vault.id {
            busyById.removeValue(forKey: feed.id)
        }
    }
}
