import Darwin
import Foundation
import ImageIO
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

/// 同標題串 (`Re:` / `Fw:` series) navigator for PTT posts in the same space & board.
struct PttSeriesView: View {
    @Environment(AppModel.self) private var model
    @Environment(WindowState.self) private var window
    let card: Card
    @State private var open = false

    private var siblings: [Card] {
        guard let feed = card.feed, feed.platform.lowercased() == "ptt",
              let key = PttFeeds.normalizeSeriesKey(board: feed.pttBoard, title: card.title) else {
            return []
        }
        return model.index.byId.values
            .filter {
                !$0.deleted &&
                $0.type != .tag &&
                $0.vaultId == card.vaultId &&
                $0.feed?.platform.lowercased() == "ptt" &&
                PttFeeds.normalizeSeriesKey(board: $0.feed?.pttBoard, title: $0.title) == key
            }
            .sorted { a, b in
                if a.createdAt != b.createdAt { return a.createdAt < b.createdAt }
                return a.id < b.id
            }
    }

    var body: some View {
        let items = siblings
        if items.count >= 2 {
            let currentIdx = items.firstIndex(where: { $0.id == card.id }) ?? 0
            VStack(alignment: .leading, spacing: 6) {
                Button {
                    open.toggle()
                } label: {
                    Text("🧵 同標題串 (\(currentIdx + 1)/\(items.count)) \(open ? "▴" : "▾")")
                        .font(.system(size: 12.5, weight: .medium))
                        .foregroundStyle(open ? Theme.accent : Theme.text)
                        .padding(.horizontal, 10)
                        .padding(.vertical, 4)
                        .background(Theme.sunken, in: Capsule())
                        .overlay(Capsule().strokeBorder(open ? Theme.accent : Theme.line, lineWidth: 1))
                }
                .buttonStyle(.plain)

                if open {
                    VStack(alignment: .leading, spacing: 4) {
                        ForEach(Array(items.enumerated()), id: \.element.id) { idx, sib in
                            let isCurrent = sib.id == card.id
                            Button {
                                if !isCurrent { window.openEntry = sib.id }
                            } label: {
                                HStack(spacing: 6) {
                                    Text("\(idx + 1).")
                                        .font(.system(size: 11.5).monospacedDigit())
                                        .foregroundStyle(Theme.muted)
                                    PttPushBadgeView(label: sib.feed?.pttPushLabel, score: sib.feed?.pttPushScore)
                                    Text(sib.title.isEmpty ? "(Untitled)" : sib.title)
                                        .font(.system(size: 12.5, weight: isCurrent ? .semibold : .regular))
                                        .foregroundStyle(Theme.text)
                                        .lineLimit(1)
                                    Spacer(minLength: 4)
                                    if isCurrent {
                                        Text("目前")
                                            .font(.system(size: 10, weight: .bold))
                                            .foregroundStyle(Theme.accent)
                                    }
                                }
                                .padding(.horizontal, 8)
                                .padding(.vertical, 5)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .contentShape(Rectangle())
                                .background(
                                    isCurrent ? Theme.accentSoft : Color.clear,
                                    in: RoundedRectangle(cornerRadius: 7, style: .continuous)
                                )
                            }
                            .buttonStyle(.plain)
                        }
                    }
                    .padding(6)
                    .background(Theme.sunken, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                    .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(Theme.line, lineWidth: 1))
                }
            }
            .onChange(of: card.id) {
                open = false
            }
        }
    }
}

/// Live Taiwan PTT推文 viewer with merged same-author lines, 推/噓/原PO filters, search, in-place highlight/block, inline media, and Gemma 4 AI summary.
struct PttCommentsView: View {
    @Environment(AppModel.self) private var model
    let card: Card
    var compact = false
    var allowServerPreview = true
    var shortMediaGroup: ShortMediaGroupCoordinator? = nil
    var externalRefreshSeq: Int = 0

    private static let initialVisibleCount = 80

    @State private var data: PttCommentsResponse?
    @State private var loading = true
    @State private var refreshing = false
    @State private var errorMessage: String?
    @State private var filter: PttCommentFilter = .all
    @State private var searchQuery = ""
    @State private var focusUser: String?
    @State private var highlightedUser: String?
    @State private var peekedBlockedFloors: Set<Int> = []
    @State private var showImages = true
    @State private var showAll = false
    @State private var summary: PttCommentsSummaryResponse?
    @State private var summarizing = false
    @State private var summaryError: String?
    @State private var requestSeq = 0
    @State private var summarySeq = 0
    @State private var autoSummarizedForCardId: String?
    @State private var lightbox: FeedLightboxItem?

    private var vault: Vault? { model.vault(card.vaultId) }

    private var mutedAuthorsLower: Set<String> {
        Set((vault?.chat?.feed?.mutedAuthors ?? []).map { $0.lowercased() })
    }

    private var cloudAiAllowed: Bool {
        guard let vault, !model.viewOnly else { return false }
        guard !vault.isEncrypted, !vault.isWithheld, !model.lockedVaults.contains(vault.id), vault.allowsCloudTranslate else { return false }
        guard !model.repo.keyring.isEncrypted(card.vaultId) && model.repo.keyring.key(card.vaultId) == nil else { return false }
        return !card.deleted && !card.archived && !card.template && card.seq > 0
    }

    private var effectiveAllowServerPreview: Bool {
        allowServerPreview && !model.viewOnly && vault?.isEncrypted == false && vault?.isWithheld == false
    }

    private var canSummarize: Bool {
        !summarizing && !loading && !refreshing && data != nil && !(data?.comments.isEmpty ?? true)
    }

    private var authorIdLower: String {
        let fromLive = data?.authorId.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if !fromLive.isEmpty { return fromLive.lowercased() }
        return PttFeeds.extractAuthorId(card.feed?.author).lowercased()
    }

    private var mergedComments: [MergedPttComment] {
        FeedDisplay.mergePttComments(data?.comments ?? [], postCreatedAt: card.createdAt)
    }

    private var opCount: Int {
        let op = authorIdLower
        guard !op.isEmpty else { return 0 }
        return mergedComments.filter { $0.userId.lowercased() == op }.count
    }

    private static func isAllAsciiDigits(_ s: String) -> Bool {
        !s.isEmpty && s.unicodeScalars.allSatisfy { $0.value >= 0x30 && $0.value <= 0x39 }
    }

    private static func parseExplicitFloorJump(_ raw: String) -> Int? {
        let s = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        if s.hasPrefix("#") {
            let digits = String(s.dropFirst())
            guard digits.count <= 5, isAllAsciiDigits(digits), let n = Int(digits), n > 0 else { return nil }
            return n
        }
        if s.hasSuffix("f") || s.hasSuffix("F") || s.hasSuffix("樓") {
            let digits = String(s.dropLast())
            guard digits.count <= 5, isAllAsciiDigits(digits), let n = Int(digits), n > 0 else { return nil }
            return n
        }
        return nil
    }

    private var filteredComments: [MergedPttComment] {
        var list: [MergedPttComment]
        switch filter {
        case .all:
            list = mergedComments
        case .push:
            list = mergedComments.filter { $0.tag == "推" }
        case .boo:
            list = mergedComments.filter { $0.tag == "噓" }
        case .op:
            let op = authorIdLower
            list = op.isEmpty ? [] : mergedComments.filter { $0.userId.lowercased() == op }
        }
        if let targetUser = focusUser?.lowercased(), !targetUser.isEmpty {
            list = list.filter { $0.userId.lowercased() == targetUser }
        }
        let q = searchQuery.trimmingCharacters(in: .whitespacesAndNewlines)
        if !q.isEmpty {
            if let floorNum = Self.parseExplicitFloorJump(q) {
                list = list.filter { ($0.floor...$0.endFloor).contains(floorNum) }
            } else if q.count <= 5, Self.isAllAsciiDigits(q), let floorNum = Int(q), floorNum > 0 {
                list = list.filter {
                    ($0.floor...$0.endFloor).contains(floorNum) || $0.content.contains(q) || $0.userId.contains(q)
                }
            } else {
                let low = q.lowercased()
                list = list.filter {
                    $0.content.lowercased().contains(low) || $0.userId.lowercased().contains(low)
                }
            }
        }
        return list
    }

    var body: some View {
        containerContent
            .padding(compact ? 8 : 12)
            .background(Theme.sunken, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(Theme.line, lineWidth: 1))
            .modifier(CompactTapAbsorber(active: compact))
            .sheet(item: $lightbox) { item in
                FeedImageLightboxSheet(item: item)
            }
            .task(id: "\(model.accountId):\(card.id)") {
                summarySeq += 1
                data = nil
                loading = true
                refreshing = false
                errorMessage = nil
                summary = nil
                summarizing = false
                summaryError = nil
                autoSummarizedForCardId = nil
                filter = .all
                searchQuery = ""
                focusUser = nil
                highlightedUser = nil
                peekedBlockedFloors = []
                showAll = false
                await loadComments(refresh: false)
                guard !Task.isCancelled, !compact, cloudAiAllowed else { return }
                _ = await FeedAutoSummarizeStore.shared.ensurePrefsLoaded(accountId: model.accountId, api: model.api)
                guard !Task.isCancelled else { return }
                maybeAutoSummarizeComments()
            }
            .onChange(of: FeedAutoSummarizeStore.shared.revision) { _, _ in
                maybeAutoSummarizeComments()
            }
            .onChange(of: vault?.chat?.feed?.summaryLang) { _, _ in
                summarySeq += 1
                summary = nil
                summarizing = false
                summaryError = nil
                autoSummarizedForCardId = nil
                maybeAutoSummarizeComments()
            }
            .onChange(of: externalRefreshSeq) { _, seq in
                guard seq > 0 else { return }
                Task { await loadComments(refresh: true) }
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
                PttCommentSummaryCard(
                    summary: summary,
                    refreshing: summarizing,
                    onRefresh: cloudAiAllowed ? { Task { await runSummary(force: true) } } : nil
                )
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

            if data?.source == "bbs" {
                Text("BBS 即時")
                    .font(.system(size: 10.5, weight: .bold))
                    .foregroundStyle(Theme.accent)
                    .padding(.horizontal, 6)
                    .padding(.vertical, 1)
                    .background(Theme.accentSoft, in: Capsule())
            }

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
            TextField("搜尋推文 / ID / #50 樓", text: $searchQuery)
                .textFieldStyle(.plain)
                .font(.system(size: 12.5))
                .padding(.horizontal, 9)
                .padding(.vertical, 5)
                .background(Theme.surface, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: 8, style: .continuous).strokeBorder(Theme.line, lineWidth: 1))
            let items = filteredComments
            if items.isEmpty {
                Text("此篩選條件下沒有推文。")
                    .font(.system(size: 12.5))
                    .foregroundStyle(Theme.muted)
            } else {
                let visible = showAll ? items : Array(items.prefix(Self.initialVisibleCount))
                let hiddenCount = max(0, items.count - visible.count)
                let op = authorIdLower
                let mutedSet = mutedAuthorsLower
                let canBlockAuthors = vault?.isFeedSpace == true && vault?.isAdmin == true && !model.viewOnly
                LazyVStack(alignment: .leading, spacing: 4) {
                    ForEach(visible) { item in
                        let uidLower = item.userId.lowercased()
                        let isBlocked = !uidLower.isEmpty && mutedSet.contains(uidLower)
                        let isPeeking = peekedBlockedFloors.contains(item.floor)
                        let isHighlighted = highlightedUser?.lowercased() == uidLower
                        if isBlocked && !isPeeking {
                            HStack(spacing: 8) {
                                Text("\(item.floor)F · This comment is blocked")
                                    .font(.caption)
                                    .foregroundStyle(Theme.muted)
                                Spacer()
                                Button("Show") { peekedBlockedFloors.insert(item.floor) }
                                    .font(.caption)
                                    .buttonStyle(.borderless)
                                if canBlockAuthors {
                                    Button("Unblock") { toggleBlockPttAuthor(item.userId, currentlyBlocked: true) }
                                        .font(.caption)
                                        .buttonStyle(.borderless)
                                }
                            }
                            .padding(.horizontal, 8)
                            .padding(.vertical, 6)
                            .background(Theme.surface.opacity(0.5), in: RoundedRectangle(cornerRadius: 6, style: .continuous))
                        } else {
                            PttCommentRowView(
                                item: item,
                                isOp: !op.isEmpty && uidLower == op,
                                isHighlighted: isHighlighted,
                                isBlocked: isBlocked,
                                canBlock: canBlockAuthors && !uidLower.isEmpty,
                                showImages: showImages,
                                allowServerPreview: effectiveAllowServerPreview,
                                postCreatedAt: card.createdAt,
                                shortMediaGroup: shortMediaGroup,
                                onToggleHighlight: { uid in
                                    if highlightedUser?.lowercased() == uid.lowercased() {
                                        highlightedUser = nil
                                    } else {
                                        highlightedUser = uid
                                    }
                                },
                                onFocusUser: { uid in
                                    if focusUser?.lowercased() == uid.lowercased() {
                                        focusUser = nil
                                    } else {
                                        focusUser = uid
                                    }
                                },
                                onToggleBlock: { uid, blocked in
                                    toggleBlockPttAuthor(uid, currentlyBlocked: blocked)
                                },
                                onHidePeek: isBlocked ? { peekedBlockedFloors.remove(item.floor) } : nil,
                                onTapImage: { lightbox = $0 }
                            )
                        }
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
            Button {
                showImages.toggle()
            } label: {
                Text(showImages ? "圖片 開" : "圖片 關")
                    .font(.system(size: 12, weight: showImages ? .semibold : .regular))
                    .foregroundStyle(showImages ? Theme.text : Theme.muted)
                    .padding(.horizontal, 9)
                    .padding(.vertical, 3)
                    .background(showImages ? Theme.accentSoft : Theme.surface, in: Capsule())
                    .overlay(Capsule().strokeBorder(showImages ? Theme.accent : Theme.line, lineWidth: 1))
            }
            .buttonStyle(.plain)

            if let focusUser {
                Button {
                    self.focusUser = nil
                } label: {
                    Text("只看 \(focusUser) ×")
                        .font(.system(size: 12, weight: .semibold))
                        .foregroundStyle(Theme.text)
                        .padding(.horizontal, 9)
                        .padding(.vertical, 3)
                        .background(Theme.accentSoft, in: Capsule())
                        .overlay(Capsule().strokeBorder(Theme.accent, lineWidth: 1))
                }
                .buttonStyle(.plain)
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
            FeedCommentSummaries.shared.drop(cardId: targetCardId)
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
    private func toggleBlockPttAuthor(_ userId: String, currentlyBlocked: Bool) {
        guard let vault, vault.isFeedSpace, vault.isAdmin, !model.viewOnly else { return }
        let clean = userId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !clean.isEmpty else { return }
        Task {
            var chat = vault.chat ?? Vault.ChatSettings()
            var fs = chat.feed ?? Vault.FeedSettings(enabled: true)
            var list = fs.mutedAuthors ?? []
            if currentlyBlocked {
                list.removeAll { $0.lowercased() == clean.lowercased() }
            } else if !list.contains(where: { $0.lowercased() == clean.lowercased() }) {
                list.append(clean)
            }
            fs.mutedAuthors = list.isEmpty ? nil : list
            chat.feed = fs.normalized ?? Vault.FeedSettings(enabled: true)
            do {
                try await VaultEncryption(model: model).save(vault, VaultChanges(chat: .some(chat.normalized)))
                model.say(currentlyBlocked ? "Unblocked \(clean)" : "Blocked \(clean)")
            } catch {
                model.say(PttFeeds.friendlyError(error, fallback: "Could not update blocked authors."))
            }
        }
    }

    /// As the feed keeps it, for one made there to show here.
    private var summaryLangKey: String {
        FeedCommentSummaries.langKey(space: vault?.chat?.feed?.summaryLang, account: FeedAutoSummarizeStore.shared.prefs(for: model.accountId)?.lang)
    }

    /// Shows the summary made of these comments before, here or in the feed.
    private func takeKeptSummary() {
        guard summary == nil, !summarizing, cloudAiAllowed else { return }
        summary = FeedCommentSummaries.shared.summary(account: model.accountId, cardId: card.id, langKey: summaryLangKey)
    }

    @MainActor
    private func maybeAutoSummarizeComments() {
        takeKeptSummary()
        guard !compact,
              cloudAiAllowed,
              canSummarize,
              summary == nil,
              autoSummarizedForCardId != card.id,
              let commentCount = data?.comments.count,
              let prefs = FeedAutoSummarizeStore.shared.prefs(for: model.accountId) else { return }
        guard FeedDigest.shouldAutoSummarizeComments(
            autoSummarizeComments: prefs.autoSummarizeComments,
            autoSummarizeSources: prefs.autoSummarizeSources,
            feed: card.feed,
            commentCount: commentCount
        ) else { return }
        autoSummarizedForCardId = card.id
        Task { await runSummary(force: false) }
    }

    @MainActor
    private func runSummary(force: Bool = false) async {
        guard cloudAiAllowed, canSummarize else { return }
        let targetCardId = card.id
        let targetAccountId = model.accountId
        let profileLang = FeedAutoSummarizeStore.shared.prefs(for: targetAccountId)?.lang
        let lang = FeedDigest.resolveFeedCardSummaryLang(
            spaceSummaryLang: vault?.chat?.feed?.summaryLang,
            profileLang: profileLang,
            browserLang: TranslationCore.deviceLanguage(),
            platform: "ptt",
            title: card.title,
            text: Doc.plainText(card.content),
            url: card.feed?.url,
            fallback: "zh-Hant"
        )
        let langKey = summaryLangKey
        summarySeq += 1
        let seq = summarySeq
        autoSummarizedForCardId = targetCardId
        summarizing = true
        summaryError = nil
        defer {
            if seq == summarySeq && targetCardId == card.id && targetAccountId == model.accountId {
                summarizing = false
            }
        }
        do {
            let res = try await model.api.summarizePttComments(cardId: targetCardId, lang: lang, force: force)
            guard !Task.isCancelled, seq == summarySeq, targetCardId == card.id, targetAccountId == model.accountId, cloudAiAllowed else { return }
            summary = res
            FeedCommentSummaries.shared.put(account: targetAccountId, cardId: targetCardId, langKey: langKey, summary: res)
        } catch {
            guard !Task.isCancelled, seq == summarySeq, targetCardId == card.id, targetAccountId == model.accountId, cloudAiAllowed else { return }
            summaryError = PttFeeds.friendlyError(error, fallback: "Could not summarize comments.")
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
    var refreshing: Bool = false
    var onRefresh: (() -> Void)? = nil

    var body: some View {
        VStack(alignment: .leading, spacing: 5) {
            HStack(spacing: 6) {
                Text("AI 推文摘要")
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundStyle(Theme.text)
                Spacer()
                if summary.cached == true {
                    Text("Cached")
                        .font(.system(size: 10.5, weight: .semibold))
                        .foregroundStyle(Theme.muted)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 1)
                        .background(Theme.sunken, in: Capsule())
                        .help("Loaded from cache (0 AI quota used)")
                }
                Text("\(summary.commentCount) 則 · AI \(summary.usage.used)/\(summary.usage.limit)")
                    .font(.system(size: 11).monospacedDigit())
                    .foregroundStyle(Theme.muted)
                if let onRefresh {
                    Button(refreshing ? "Refreshing…" : "Refresh") { onRefresh() }
                        .font(.system(size: 11, weight: .medium))
                        .buttonStyle(.borderless)
                        .disabled(refreshing)
                }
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
    let item: MergedPttComment
    let isOp: Bool
    let isHighlighted: Bool
    let isBlocked: Bool
    let canBlock: Bool
    let showImages: Bool
    let allowServerPreview: Bool
    let postCreatedAt: Int64
    let shortMediaGroup: ShortMediaGroupCoordinator?
    let onToggleHighlight: (String) -> Void
    let onFocusUser: (String) -> Void
    let onToggleBlock: (String, Bool) -> Void
    let onHidePeek: (() -> Void)?
    let onTapImage: (FeedLightboxItem) -> Void

    private var tagColor: Color {
        switch item.tag {
        case "推": PttPalette.warmFg
        case "噓": PttPalette.boomFg
        default: PttPalette.hotFg
        }
    }

    private var floorLabel: String {
        item.endFloor > item.floor ? "\(item.floor)–\(item.endFloor)F" : "\(item.floor)F"
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 6) {
                FeedAvatarView(name: item.userId, size: 22, allowProxy: false)
                Text(floorLabel)
                    .font(.system(size: 11).monospacedDigit())
                    .foregroundStyle(Theme.muted)
                Text(item.tag)
                    .font(.system(size: 12.5, weight: .bold))
                    .foregroundStyle(tagColor)
                Button {
                    onToggleHighlight(item.userId)
                } label: {
                    Text(item.userId)
                        .font(.system(size: 12.5, weight: .semibold))
                        .foregroundStyle(PttPalette.userFg)
                }
                .buttonStyle(.plain)
                if isOp {
                    Text("原PO")
                        .font(.system(size: 10, weight: .bold))
                        .foregroundStyle(Theme.accent)
                        .padding(.horizontal, 4)
                        .padding(.vertical, 1)
                        .background(Theme.accentSoft, in: RoundedRectangle(cornerRadius: 4, style: .continuous))
                }
                Spacer(minLength: 4)
                if !item.time.isEmpty {
                    Text(item.time)
                        .font(.system(size: 11).monospacedDigit())
                        .foregroundStyle(Theme.muted)
                }
                if let onHidePeek {
                    Button("Hide", action: onHidePeek)
                        .font(.caption2)
                        .buttonStyle(.borderless)
                }
                Menu {
                    Button(isHighlighted ? "Clear highlight" : "Highlight comments by \(item.userId)") {
                        onToggleHighlight(item.userId)
                    }
                    Button("Only comments by \(item.userId)") {
                        onFocusUser(item.userId)
                    }
                    if canBlock {
                        Divider()
                        Button(isBlocked ? "Unblock \(item.userId)" : "Block \(item.userId)", role: isBlocked ? nil : .destructive) {
                            onToggleBlock(item.userId, isBlocked)
                        }
                    }
                } label: {
                    Image(systemName: "ellipsis")
                        .font(.caption2)
                        .foregroundStyle(Theme.muted)
                        .frame(width: 20, height: 18)
                        .contentShape(Rectangle())
                }
                .menuStyle(.borderlessButton)
                .fixedSize()
            }

            if showImages {
                CommentMediaTextView(
                    text: item.content,
                    allowServerPreview: allowServerPreview,
                    postCreatedAt: postCreatedAt,
                    shortMediaGroup: shortMediaGroup,
                    onTapImage: onTapImage
                )
            } else {
                Text(item.content)
                    .font(.system(size: 13))
                    .foregroundStyle(Theme.text)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .padding(.horizontal, 8)
        .padding(.vertical, 6)
        .background(
            isHighlighted ? Theme.accentSoft : (isOp ? Theme.accentSoft.opacity(0.55) : Theme.surface.opacity(0.65)),
            in: RoundedRectangle(cornerRadius: 6, style: .continuous)
        )
    }
}

private enum PttThumbFetchOutcome: Sendable {
    case data(Data)
    case redirect(String)
    case failed
}

private final class PttThumbDownloadDelegate: NSObject, URLSessionDataDelegate, @unchecked Sendable {
    private let maxBytes: Int
    private let lock = NSLock()
    private var buffer = Data()
    private var redirectLocation: String?
    private var outcome: PttThumbFetchOutcome?
    private var continuation: CheckedContinuation<PttThumbFetchOutcome, Never>?
    private var task: URLSessionDataTask?

    init(maxBytes: Int) {
        self.maxBytes = maxBytes
    }

    func start(request: URLRequest, on session: URLSession) async -> PttThumbFetchOutcome {
        await withTaskCancellationHandler {
            await withCheckedContinuation { (cont: CheckedContinuation<PttThumbFetchOutcome, Never>) in
                let dataTask: URLSessionDataTask?
                lock.lock()
                if Task.isCancelled {
                    outcome = .failed
                    lock.unlock()
                    cont.resume(returning: .failed)
                    return
                }
                continuation = cont
                let created = session.dataTask(with: request)
                created.delegate = self
                task = created
                dataTask = created
                lock.unlock()
                dataTask?.resume()
            }
        } onCancel: {
            self.cancel()
        }
    }

    private func cancel() {
        let taskToCancel: URLSessionDataTask?
        let contToResume: CheckedContinuation<PttThumbFetchOutcome, Never>?
        lock.lock()
        taskToCancel = task
        task = nil
        if outcome == nil {
            outcome = .failed
        }
        buffer.removeAll(keepingCapacity: false)
        contToResume = continuation
        continuation = nil
        lock.unlock()
        taskToCancel?.cancel()
        contToResume?.resume(returning: .failed)
    }

    private func finish(_ result: PttThumbFetchOutcome) {
        let contToResume: CheckedContinuation<PttThumbFetchOutcome, Never>?
        lock.lock()
        if outcome == nil {
            outcome = result
        }
        let finalOutcome = outcome ?? .failed
        task = nil
        buffer.removeAll(keepingCapacity: false)
        contToResume = continuation
        continuation = nil
        lock.unlock()
        contToResume?.resume(returning: finalOutcome)
    }

    func urlSession(
        _ session: URLSession,
        task: URLSessionTask,
        willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest,
        completionHandler: @escaping @Sendable (URLRequest?) -> Void
    ) {
        let loc = response.value(forHTTPHeaderField: "Location")?.trimmingCharacters(in: .whitespacesAndNewlines)
        lock.lock()
        if let loc, !loc.isEmpty {
            redirectLocation = loc
        }
        lock.unlock()
        completionHandler(nil)
    }

    func urlSession(
        _ session: URLSession,
        dataTask: URLSessionDataTask,
        didReceive response: URLResponse,
        completionHandler: @escaping @Sendable (URLSession.ResponseDisposition) -> Void
    ) {
        guard let http = response as? HTTPURLResponse else {
            completionHandler(.cancel)
            return
        }
        if (300..<400).contains(http.statusCode) {
            let loc = http.value(forHTTPHeaderField: "Location")?.trimmingCharacters(in: .whitespacesAndNewlines)
            lock.lock()
            if redirectLocation == nil, let loc, !loc.isEmpty {
                redirectLocation = loc
            }
            lock.unlock()
            completionHandler(.cancel)
            return
        }
        guard (200..<300).contains(http.statusCode),
              http.url?.scheme?.lowercased() == "https" else {
            completionHandler(.cancel)
            return
        }
        if let mime = http.mimeType?.lowercased(), !mime.isEmpty, !mime.hasPrefix("image/") {
            completionHandler(.cancel)
            return
        }
        if http.expectedContentLength > Int64(maxBytes) {
            completionHandler(.cancel)
            return
        }
        if http.expectedContentLength > 0 {
            let expected = Int(min(http.expectedContentLength, Int64(maxBytes)))
            lock.lock()
            buffer.reserveCapacity(expected)
            lock.unlock()
        }
        completionHandler(.allow)
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        var exceeded = false
        lock.lock()
        if outcome != nil || buffer.count + data.count > maxBytes {
            buffer.removeAll(keepingCapacity: false)
            outcome = .failed
            exceeded = true
        } else {
            buffer.append(data)
        }
        lock.unlock()
        if exceeded {
            dataTask.cancel()
        }
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: (any Error)?) {
        let loc: String?
        let alreadySet: PttThumbFetchOutcome?
        let collected: Data
        lock.lock()
        loc = redirectLocation
        alreadySet = outcome
        collected = buffer
        lock.unlock()

        if let loc {
            finish(.redirect(loc))
            return
        }
        if let alreadySet {
            finish(alreadySet)
            return
        }
        if error != nil || collected.isEmpty {
            finish(.failed)
            return
        }
        finish(.data(collected))
    }
}

actor PttCommentThumbLoader {
    static let shared = PttCommentThumbLoader()

    static let maxBytes = 2 * 1024 * 1024
    static let maxRedirects = 3
    private static let maxThumbnailPixelSize = 480
    private static let maxCacheEntries = 40
    private static let maxCacheBytes = 16 * 1024 * 1024
    private static let maxConcurrentDownloads = 4

    private static let session: URLSession = {
        let config = URLSessionConfiguration.ephemeral
        config.httpCookieStorage = nil
        config.httpShouldSetCookies = false
        config.httpCookieAcceptPolicy = .never
        config.urlCache = nil
        config.requestCachePolicy = .reloadIgnoringLocalCacheData
        config.timeoutIntervalForRequest = 8
        config.timeoutIntervalForResource = 12
        return URLSession(configuration: config)
    }()

    private struct CacheEntry {
        let image: CGImage
        let bytes: Int
    }

    private var cache: [URL: CacheEntry] = [:]
    private var cacheOrder: [URL] = []
    private var cacheBytes = 0
    private var generation: UInt64 = 0

    private var activeCount = 0
    private var waiters: [(id: UUID, continuation: CheckedContinuation<Void, Error>)] = []

    func clearCache() {
        generation &+= 1
        cache.removeAll()
        cacheOrder.removeAll()
        cacheBytes = 0
    }

    func load(url: URL, proxyAPI: ServerAPI? = nil) async -> CGImage? {
        // Never issue direct or proxied GETs to destructive/management short-media URLs (e.g. drrop.cc/d/<token>).
        if ShortMediaLink.isDestructiveURL(url.absoluteString) {
            return nil
        }
        if let cached = cachedImage(for: url) {
            return cached
        }
        let gen = generation
        do {
            try await acquireSlot()
        } catch {
            return nil
        }
        defer { releaseSlot() }

        if gen != generation { return nil }
        if let cached = cachedImage(for: url) {
            return cached
        }

        if let cgImage = await Self.fetchThumbnail(url: url) {
            if gen == generation { storeCached(cgImage, for: url) }
            return cgImage
        }
        // Optional authenticated SSRF-safe `/api/fetch-image` fallback for hotlink-protected or legacy http:// images
        // (never called when proxyAPI is nil, e.g. encrypted spaces or view-only mode).
        if let proxyAPI, !Task.isCancelled, gen == generation,
           let scheme = url.scheme?.lowercased(), scheme == "http" || scheme == "https",
           url.user() == nil, url.password() == nil,
           (url.port == nil || url.port == 80 || url.port == 443),
           let host = url.host(), FeedDisplay.isPublicHost(host),
           let data = try? await proxyAPI.fetchWebPicture(url: url.absoluteString),
           data.count <= 10 * 1024 * 1024,
           let cgImage = Self.decodeThumbnail(from: data) {
            if gen == generation { storeCached(cgImage, for: url) }
            return cgImage
        }
        return nil
    }

    private func cachedImage(for url: URL) -> CGImage? {
        guard let entry = cache[url] else { return nil }
        if let idx = cacheOrder.firstIndex(of: url) {
            cacheOrder.remove(at: idx)
        }
        cacheOrder.append(url)
        return entry.image
    }

    private func storeCached(_ image: CGImage, for url: URL) {
        let cost = max(1, image.bytesPerRow * image.height)
        if let existing = cache.removeValue(forKey: url) {
            cacheBytes -= existing.bytes
            cacheOrder.removeAll { $0 == url }
        }
        cache[url] = CacheEntry(image: image, bytes: cost)
        cacheOrder.append(url)
        cacheBytes += cost
        while cacheOrder.count > Self.maxCacheEntries || (cacheBytes > Self.maxCacheBytes && cacheOrder.count > 1) {
            let oldest = cacheOrder.removeFirst()
            if let removed = cache.removeValue(forKey: oldest) {
                cacheBytes -= removed.bytes
            }
        }
    }

    private func acquireSlot() async throws {
        if activeCount < Self.maxConcurrentDownloads {
            activeCount += 1
            return
        }
        let waiterId = UUID()
        try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
                if Task.isCancelled {
                    continuation.resume(throwing: CancellationError())
                    return
                }
                if activeCount < Self.maxConcurrentDownloads {
                    activeCount += 1
                    continuation.resume()
                    return
                }
                waiters.append((id: waiterId, continuation: continuation))
            }
        } onCancel: {
            Task { await self.cancelWaiter(id: waiterId) }
        }
    }

    private func cancelWaiter(id: UUID) {
        guard let idx = waiters.firstIndex(where: { $0.id == id }) else { return }
        let waiter = waiters.remove(at: idx)
        waiter.continuation.resume(throwing: CancellationError())
    }

    private func releaseSlot() {
        if !waiters.isEmpty {
            let next = waiters.removeFirst()
            next.continuation.resume()
        } else {
            activeCount = max(0, activeCount - 1)
        }
    }

    private nonisolated static func fetchThumbnail(url: URL) async -> CGImage? {
        var current = url
        for hop in 0...maxRedirects {
            if Task.isCancelled { return nil }
            if ShortMediaLink.isDestructiveURL(current.absoluteString) { return nil }
            guard current.scheme?.lowercased() == "https",
                  current.user() == nil,
                  current.password() == nil,
                  let host = current.host(),
                  !host.isEmpty else {
                return nil
            }
            let isPublic = await Task.detached(priority: .utility) {
                Self.resolveAndValidatePublicHost(host)
            }.value
            guard isPublic, !Task.isCancelled else { return nil }

            var req = URLRequest(url: current)
            req.timeoutInterval = 8
            req.httpShouldHandleCookies = false
            req.cachePolicy = .reloadIgnoringLocalCacheData

            let delegate = PttThumbDownloadDelegate(maxBytes: maxBytes)
            switch await delegate.start(request: req, on: session) {
            case .redirect(let loc):
                guard hop < maxRedirects,
                      let nextURL = URL(string: loc, relativeTo: current)?.absoluteURL else {
                    return nil
                }
                current = nextURL
                continue
            case .data(let data):
                guard !data.isEmpty, !Task.isCancelled else { return nil }
                return decodeThumbnail(from: data)
            case .failed:
                return nil
            }
        }
        return nil
    }

    private nonisolated static func decodeThumbnail(from data: Data) -> CGImage? {
        guard let source = CGImageSourceCreateWithData(data as CFData, nil) else { return nil }
        let options: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceThumbnailMaxPixelSize: maxThumbnailPixelSize,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceShouldCacheImmediately: true,
        ]
        return CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary)
    }

    nonisolated static func isPublicHostName(_ rawHost: String) -> Bool {
        var host = rawHost.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if host.hasPrefix("[") && host.hasSuffix("]") {
            host = String(host.dropFirst().dropLast())
        }
        while host.hasSuffix(".") {
            host.removeLast()
        }
        guard !host.isEmpty, !host.contains("%") else { return false }
        if host == "localhost" || host == "metadata.goog" || host.hasSuffix(".localhost") || host.hasSuffix(".local") || host.hasSuffix(".internal") || host.hasSuffix(".arpa") {
            return false
        }
        return true
    }

    nonisolated static func isPublicIPv4(_ b0: UInt8, _ b1: UInt8, _ b2: UInt8, _ b3: UInt8) -> Bool {
        if b0 == 0 || b0 == 10 || b0 == 127 { return false }
        if b0 == 100 && (b1 & 0xC0) == 64 { return false }
        if b0 == 169 && b1 == 254 { return false }
        if b0 == 172 && (b1 & 0xF0) == 16 { return false }
        if b0 == 192 && b1 == 0 && (b2 == 0 || b2 == 2) { return false }
        if b0 == 192 && b1 == 88 && b2 == 99 { return false }
        if b0 == 192 && b1 == 168 { return false }
        if b0 == 198 && (b1 == 18 || b1 == 19) { return false }
        if b0 == 198 && b1 == 51 && b2 == 100 { return false }
        if b0 == 203 && b1 == 0 && b2 == 113 { return false }
        if b0 >= 224 { return false }
        return true
    }

    nonisolated static func isPublicIPv6(_ bytes: [UInt8]) -> Bool {
        guard bytes.count == 16 else { return false }
        let first10Zero = bytes[0..<10].allSatisfy { $0 == 0 }
        // IPv4-mapped ::ffff:0:0/96
        if first10Zero && bytes[10] == 0xFF && bytes[11] == 0xFF {
            return isPublicIPv4(bytes[12], bytes[13], bytes[14], bytes[15])
        }
        // NAT64 well-known prefix 64:ff9b::/96
        if bytes[0] == 0x00 && bytes[1] == 0x64 && bytes[2] == 0xFF && bytes[3] == 0x9B && bytes[4..<12].allSatisfy({ $0 == 0 }) {
            return isPublicIPv4(bytes[12], bytes[13], bytes[14], bytes[15])
        }
        // Unspecified ::, loopback ::1, IPv4-compatible ::/96
        if first10Zero && bytes[10] == 0 && bytes[11] == 0 {
            return false
        }
        // ULA fc00::/7
        if (bytes[0] & 0xFE) == 0xFC { return false }
        // Link-local fe80::/10 and site-local fec0::/10
        if bytes[0] == 0xFE && ((bytes[1] & 0xC0) == 0x80 || (bytes[1] & 0xC0) == 0xC0) { return false }
        // Multicast ff00::/8
        if bytes[0] == 0xFF { return false }
        // Teredo 2001::/32, documentation 2001:db8::/32, 6to4 2002::/16, RFC 9637 documentation 3fff::/20
        if bytes[0] == 0x20 && bytes[1] == 0x01 && bytes[2] == 0x00 && bytes[3] == 0x00 { return false }
        if bytes[0] == 0x20 && bytes[1] == 0x01 && bytes[2] == 0x0D && bytes[3] == 0xB8 { return false }
        if bytes[0] == 0x20 && bytes[1] == 0x02 { return false }
        if bytes[0] == 0x3F && bytes[1] == 0xFF && (bytes[2] & 0xF0) == 0x00 { return false }
        // Require Global Unicast 2000::/3
        return (bytes[0] & 0xE0) == 0x20
    }

    nonisolated static func isPublicIPString(_ raw: String) -> Bool? {
        var host = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        if host.hasPrefix("[") && host.hasSuffix("]") {
            host = String(host.dropFirst().dropLast())
        }
        var addr4 = in_addr()
        if inet_pton(AF_INET, host, &addr4) == 1 {
            return withUnsafeBytes(of: addr4) { buf in
                isPublicIPv4(buf[0], buf[1], buf[2], buf[3])
            }
        }
        var addr6 = in6_addr()
        if inet_pton(AF_INET6, host, &addr6) == 1 {
            return withUnsafeBytes(of: addr6) { buf in
                isPublicIPv6(Array(buf))
            }
        }
        return nil
    }

    nonisolated static func resolveAndValidatePublicHost(_ rawHost: String) -> Bool {
        guard isPublicHostName(rawHost) else { return false }
        var host = rawHost.trimmingCharacters(in: .whitespacesAndNewlines)
        if host.hasPrefix("[") && host.hasSuffix("]") {
            host = String(host.dropFirst().dropLast())
        }
        if let literal = isPublicIPString(host) {
            return literal
        }
        var hints = addrinfo()
        hints.ai_family = AF_UNSPEC
        hints.ai_socktype = SOCK_STREAM
        var result: UnsafeMutablePointer<addrinfo>?
        let status = getaddrinfo(host, nil, &hints, &result)
        guard status == 0, let head = result else { return false }
        defer { freeaddrinfo(head) }

        var count = 0
        var ptr: UnsafeMutablePointer<addrinfo>? = head
        while let current = ptr {
            let info = current.pointee
            if info.ai_family == AF_INET, let sa = info.ai_addr {
                let sin = sa.withMemoryRebound(to: sockaddr_in.self, capacity: 1) { $0.pointee }
                let ok = withUnsafeBytes(of: sin.sin_addr) { buf in
                    isPublicIPv4(buf[0], buf[1], buf[2], buf[3])
                }
                if !ok { return false }
                count += 1
            } else if info.ai_family == AF_INET6, let sa = info.ai_addr {
                let sin6 = sa.withMemoryRebound(to: sockaddr_in6.self, capacity: 1) { $0.pointee }
                let ok = withUnsafeBytes(of: sin6.sin6_addr) { buf in
                    isPublicIPv6(Array(buf))
                }
                if !ok { return false }
                count += 1
            } else {
                return false
            }
            ptr = info.ai_next
        }
        return count > 0
    }
}

/// Space Settings section for viewing connected feed sources (RSS and PTT) and adding PTT boards.
struct PttFeedSourcesSection: View {
    @Environment(AppModel.self) private var model
    let vault: Vault

    @State private var feeds: [SpaceFeedItem] = []
    @State private var loading = true
    @State private var loadError: String?
    @State private var adding = false
    @State private var boardInput = ""
    @State private var minPush = 0
    @State private var skipAnnouncements = true
    @State private var selectedTags: [String] = []
    @State private var keywordsInput = ""
    @State private var submitting = false
    @State private var busyById: [String: FeedBusyAction] = [:]
    @State private var pendingRemove: SpaceFeedItem?
    @State private var errorMessage: String?

    var body: some View {
        if vault.isAdmin && !vault.isWithheld {
            if vault.isEncrypted {
                Section("Feed sources") {
                    Text("Not available in encrypted spaces because feeds sync on the server.")
                        .font(.caption)
                        .foregroundStyle(Theme.muted)
                }
            } else {
                Section {
                    if loading {
                        Text("Checking feed sources…")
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
                    } else if feeds.isEmpty && !adding {
                        HStack(spacing: 12) {
                            VStack(alignment: .leading, spacing: 2) {
                                Text("None connected")
                                    .foregroundStyle(Theme.text)
                                Text("Follow PTT boards in this space.")
                                    .font(.caption)
                                    .foregroundStyle(Theme.muted)
                            }
                            Spacer()
                            Button("Add feed source", action: startAdding)
                            .buttonStyle(.bordered)
                            .controlSize(.small)
                        }
                        .padding(.vertical, 2)
                    } else {
                        ForEach(feeds) { feed in
                            feedRow(feed)
                        }
                        if !adding {
                            Button(action: startAdding) {
                                Label("Add feed source", systemImage: "plus")
                            }
                        }
                    }

                    if adding {
                        addFeedForm
                    }
                } header: {
                    Text("Feed sources")
                } footer: {
                    if adding {
                        Text("Follow PTT boards without logging in. New posts import automatically with text, images, and comments.")
                    }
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
                    adding = false
                    boardInput = ""
                    minPush = 0
                    skipAnnouncements = true
                    selectedTags = []
                    keywordsInput = ""
                    submitting = false
                    busyById = [:]
                    pendingRemove = nil
                    errorMessage = nil
                    await reloadFeeds()
                }
            }
        }
    }

    /// Opens the add form with no error left over from an earlier attempt.
    private func startAdding() {
        errorMessage = nil
        adding = true
    }

    @ViewBuilder
    private var addFeedForm: some View {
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
        Toggle("Skip pinned announcements", isOn: $skipAnnouncements)
            .disabled(submitting)
        tagFilterPicker
        TextField("Title keywords (optional)", text: $keywordsInput)
            .disabled(submitting)
            .autocorrectionDisabled()
            .onSubmit {
                Task { await addBoard() }
            }
        if let errorMessage {
            Text(errorMessage)
                .font(.callout)
                .foregroundStyle(Theme.alert)
        }
        HStack(spacing: 12) {
            Button(submitting ? "Adding…" : "Add & sync") {
                Task { await addBoard() }
            }
            .disabled(submitting)
            Button("Cancel") {
                adding = false
                errorMessage = nil
            }
            .foregroundStyle(Theme.muted)
            .disabled(submitting)
        }
        .buttonStyle(.borderless)
    }

    private var tagFilterPicker: some View {
        FlowLayout(spacing: 5) {
            ForEach(PttFeeds.commonTags, id: \.self) { tag in
                let active = selectedTags.contains(tag)
                Button {
                    if active {
                        selectedTags.removeAll { $0 == tag }
                    } else {
                        selectedTags.append(tag)
                    }
                } label: {
                    Text("[\(tag)]")
                        .font(.system(size: 11.5, weight: active ? .semibold : .regular))
                        .foregroundStyle(active ? Theme.text : Theme.muted)
                        .padding(.horizontal, 8)
                        .padding(.vertical, 3)
                        .background(active ? Theme.accentSoft : Theme.sunken, in: Capsule())
                        .overlay(Capsule().strokeBorder(active ? Theme.accent : Theme.line, lineWidth: 1))
                }
                .buttonStyle(.plain)
                .disabled(submitting)
            }
        }
        .padding(.vertical, 2)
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
        let chosenTags = selectedTags
        let chosenKeywords = keywordsInput
            .components(separatedBy: CharacterSet(charactersIn: ",，\n"))
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
            .prefix(8)
        do {
            let res = try await model.api.createPttBoardFeed(
                vaultId: targetVaultId,
                pttBoard: board,
                minPush: minPush,
                skipAnnouncements: skipAnnouncements,
                titleTags: chosenTags,
                keywords: Array(chosenKeywords)
            )
            guard !Task.isCancelled, targetVaultId == vault.id else { return }
            feeds.insert(res.feed, at: 0)
            loadError = nil
            loading = false
            boardInput = ""
            selectedTags = []
            keywordsInput = ""
            adding = false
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
