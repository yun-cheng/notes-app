import Lottie
import NotesKit
import SwiftUI

#if os(macOS)
import AppKit
#else
import UIKit
#endif

private let quickMoodEmojis: [String] = ["👍", "❤️", "😂", "😍", "🔥", "😢", "😡", "🤔", "🎉", "🙏", "😎", "😴"]

/// Unified `Emoji | Stickers` composer tray matching the Web & Android experience:
/// - Zero exposed input boxes at rest (icon-only top tabs + compact search icon)
/// - Tapping search expands an auto-focused pill search bar (+ quick mood emoji chips in Stickers mode)
/// - Merged `★ Favorites` tab (app favorites + Telegram faves, deduplicated)
/// - Icon-only collection & Telegram pack cover tabs
/// - Bottom segmented `Emoji | Stickers` mode switcher remembering last mode
/// - Viewport-only, window-focus-aware animated `.tgs` previews
struct EmojiStickersTray: View {
    enum Mode: String, CaseIterable {
        case emoji = "Emoji"
        case stickers = "Stickers"
        case gifs = "GIFs"
    }

    enum StickerTab: Hashable {
        case favorites
        case recent
        case collection(String)
        case tgPack(Int64)

        var isTgPack: Bool {
            if case .tgPack = self { return true }
            return false
        }
    }

    @Environment(AppModel.self) private var model
    let vaultId: String?
    let onPickEmoji: (String) -> Void
    let onPickSavedSticker: (Stickers.FavoriteSticker) -> Void
    let onPickTelegramSticker: (TelegramMtProtoClient.TelegramStickerDoc) -> Void
    var onPickGif: (GifItem) -> Void = { _ in }
    let onOrganize: (Stickers.FavoriteSticker) -> Void
    let onClose: () -> Void
    var embeddedInPopover: Bool = false

    @State private var mode: Mode = .emoji
    @State private var initializedMode = false
    @State private var searchOpen = false
    @State private var query = ""
    @State private var selectedEmojiSection = "emoji-group-0"
    @State private var stickerTab: StickerTab = .favorites
    @State private var autoPickedInitialTab = false
    @State private var renamingCollection: Stickers.StickerCollection?
    @State private var renameText = ""
    @State private var recentStickers: [Stickers.FavoriteSticker] = []
    @State private var searchingAllPacks = false
    @State private var attemptedDriveBackups: Set<String> = []
    @FocusState private var searchFocused: Bool

    private var isTelegramSpace: Bool {
        model.isTelegramSpace(vaultId)
    }

    private var allowTelegramScope: Bool {
        model.stickers.telegramStickersEverywhere || isTelegramSpace
    }

    private var canLoadLiveTelegram: Bool {
        allowTelegramScope && model.telegram.isConnected
    }

    /// True when either live Telegram is connected OR disk-cached packs/faves are available for instant display.
    private var showTelegramStickers: Bool {
        allowTelegramScope && (model.telegram.isConnected || !model.stickers.telegramPacks.isEmpty || !model.stickers.telegramFaved.isEmpty)
    }

    private var telegramVaultIds: Set<String> {
        Set(model.vaults.compactMap { v in model.isTelegramSpace(v.id) ? v.id : nil })
    }

    private var visibleFavorites: [Stickers.FavoriteSticker] {
        Stickers.visibleSavedStickers(model.stickers.favorites, allowTelegram: allowTelegramScope)
    }

    private var visibleCollections: [Stickers.StickerCollection] {
        Stickers.visibleCollections(model.stickers.collections, allowTelegram: allowTelegramScope)
    }

    /// Telegram faved stickers merged into `★ Favorites`, deduplicated against app-synced favorites.
    private var extraTgFaved: [TelegramMtProtoClient.TelegramStickerDoc] {
        guard showTelegramStickers else { return [] }
        return model.stickers.telegramFaved.filter { doc in
            let sid = "tg:\(doc.id)"
            return !visibleFavorites.contains { $0.id == sid || $0.sourceId == sid }
        }
    }

    private var trimmedQuery: String {
        query.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    /// What recent stickers depend on: the tab, the account, the Telegram scope, the cards and which spaces are locked.
    private var recentStickersTaskKey: String {
        let live = model.index.live
        return "\(mode == .stickers)|\(model.accountId)|\(allowTelegramScope)|\(live.count)|\(live.first?.updatedAt ?? 0)|\(model.lockedVaults.count)"
    }

    /// Pack IDs referenced by saved Telegram favorites / collections so their thumbnails resolve immediately.
    private var referencedTgPackIds: [Int64] {
        var ids = Set<Int64>()
        for s in visibleFavorites {
            if let pid = s.tgPackId.flatMap(Int64.init) { ids.insert(pid) }
        }
        for col in visibleCollections {
            for s in col.stickers {
                if let pid = s.tgPackId.flatMap(Int64.init) { ids.insert(pid) }
            }
        }
        return ids.sorted()
    }

    private func recomputeRecentStickers() {
        recentStickers = Stickers.recentStickers(
            cards: model.index.live,
            accountId: model.accountId,
            lockedVaults: model.lockedVaults,
            excludedVaults: allowTelegramScope ? [] : telegramVaultIds,
            allowTelegram: allowTelegramScope
        )
    }

    private func maybeAutoPickFirstPack() {
        guard mode == .stickers,
              !autoPickedInitialTab,
              stickerTab == .favorites,
              visibleFavorites.isEmpty,
              extraTgFaved.isEmpty,
              recentStickers.isEmpty,
              visibleCollections.isEmpty,
              canLoadLiveTelegram,
              let firstPack = model.stickers.telegramPacks.first else { return }
        autoPickedInitialTab = true
        stickerTab = .tgPack(firstPack.id)
    }

    private func tgFavorite(of doc: TelegramMtProtoClient.TelegramStickerDoc) -> Stickers.FavoriteSticker {
        Stickers.FavoriteSticker(
            id: "tg:\(doc.id)",
            sourceId: "tg:\(doc.id)",
            isVideo: doc.isVideo ? true : nil,
            emoji: doc.emoji.isEmpty ? nil : doc.emoji,
            tgPackId: doc.packId ?? "faved"
        )
    }

    var body: some View {
        let content = VStack(spacing: 0) {
            switch mode {
            case .emoji:
                emojiSection
            case .stickers:
                stickersSection
            case .gifs:
                GifPickerView(onPickGif: onPickGif)
            }
            Divider().overlay(Theme.line)
            bottomModeSwitcher
        }
        .frame(height: 344)

        Group {
            if embeddedInPopover {
                content
                    .frame(width: 348)
                    .background(Theme.raised)
            } else {
                content
                    #if os(macOS)
                    .frame(width: 348)
                    #endif
                    .background(
                        RoundedRectangle(cornerRadius: 16)
                            .fill(Theme.raised)
                            .shadow(color: .black.opacity(0.14), radius: 12, y: 4)
                    )
                    .overlay(RoundedRectangle(cornerRadius: 16).stroke(Theme.line))
            }
        }
        .onAppear {
            if !initializedMode {
                initializedMode = true
                switch model.stickers.lastPickerMode {
                case "stickers": mode = .stickers
                case "gifs": mode = .gifs
                default: mode = .emoji
                }
            }
            if mode == .stickers {
                recomputeRecentStickers()
                maybeAutoPickFirstPack()
            }
        }
        .onChange(of: mode) { _, next in
            let key: String = switch next {
            case .stickers: "stickers"
            case .gifs: "gifs"
            case .emoji: "emoji"
            }
            model.stickers.setLastPickerMode(key)
            query = ""
            searchOpen = false
            searchFocused = false
            if next == .stickers {
                recomputeRecentStickers()
                maybeAutoPickFirstPack()
            }
        }
        .task(id: "\(mode == .stickers)|\(canLoadLiveTelegram)|\(model.accountId)|\(model.telegram.connectedUserId ?? 0)") {
            if mode == .stickers && canLoadLiveTelegram {
                await model.stickers.loadTelegramPacksIfNeeded(telegram: model.telegram)
                maybeAutoPickFirstPack()
            }
        }
        .task(id: stickerTab) {
            guard canLoadLiveTelegram, case .tgPack(let packId) = stickerTab else { return }
            if let pack = model.stickers.telegramPacks.first(where: { $0.id == packId }) {
                await model.stickers.loadTelegramPack(pack, telegram: model.telegram)
            }
        }
        .task(id: "\(mode == .stickers)|\(canLoadLiveTelegram)|\(model.stickers.telegramPacks.count)|\(referencedTgPackIds)") {
            guard mode == .stickers, canLoadLiveTelegram, !referencedTgPackIds.isEmpty else { return }
            let byId = Dictionary(uniqueKeysWithValues: model.stickers.telegramPacks.map { ($0.id, $0) })
            let toLoad = referencedTgPackIds.compactMap { pid -> TelegramMtProtoClient.TelegramStickerSetSummary? in
                guard model.stickers.telegramPackDocs[pid] == nil else { return nil }
                return byId[pid]
            }
            for pack in toLoad {
                if Task.isCancelled { return }
                await model.stickers.loadTelegramPack(pack, telegram: model.telegram)
            }
        }
        .task(id: "\(trimmedQuery)|\(mode == .stickers)|\(canLoadLiveTelegram)|\(model.stickers.telegramPacks.count)") {
            guard mode == .stickers, canLoadLiveTelegram, !trimmedQuery.isEmpty else {
                searchingAllPacks = false
                return
            }
            let unloaded = model.stickers.telegramPacks.filter { model.stickers.telegramPackDocs[$0.id] == nil }
            guard !unloaded.isEmpty else {
                searchingAllPacks = false
                return
            }
            let stickers = model.stickers
            let telegram = model.telegram
            searchingAllPacks = true
            defer { searchingAllPacks = false }
            let batchSize = 3
            var idx = 0
            while idx < unloaded.count {
                if Task.isCancelled { return }
                let end = min(idx + batchSize, unloaded.count)
                let slice = Array(unloaded[idx..<end])
                await stickers.loadTelegramPacksBatch(slice, telegram: telegram)
                idx = end
            }
        }
        .task(id: "\(mode == .stickers)|\(canLoadLiveTelegram)|\(model.accountId)|\(model.stickers.favorites.count)|\(model.stickers.collections.count)|\(model.stickers.telegramPackDocs.count)|\(model.stickers.telegramFaved.count)") {
            guard mode == .stickers, canLoadLiveTelegram else { return }
            let candidates = visibleFavorites + visibleCollections.flatMap(\.stickers)
            for s in candidates {
                guard !s.isDriveBacked else { continue }
                let key = "\(model.accountId):\(s.sourceId ?? s.id)"
                guard let doc = model.stickers.telegramDoc(forSaved: s) else { continue }
                guard attemptedDriveBackups.insert(key).inserted else { continue }
                model.backupTelegramStickerToDrive(doc)
            }
        }
        .task(id: recentStickersTaskKey) {
            if mode == .stickers {
                recomputeRecentStickers()
                maybeAutoPickFirstPack()
            }
        }
        .onChange(of: showTelegramStickers) { _, allowed in
            if !allowed, case .tgPack = stickerTab {
                stickerTab = .favorites
            }
        }
        .onChange(of: visibleCollections.map(\.id)) { _, ids in
            if case .collection(let cid) = stickerTab, !ids.contains(cid) {
                stickerTab = .favorites
            }
        }
        .onChange(of: model.telegram.connectedUserId) { _, _ in
            if case .tgPack = stickerTab {
                stickerTab = .favorites
            }
        }
        .onChange(of: model.stickers.telegramPacks.map(\.id)) { _, ids in
            if case .tgPack(let pid) = stickerTab,
               model.stickers.loadedTelegramPacks,
               !ids.contains(pid) {
                stickerTab = .favorites
            }
            maybeAutoPickFirstPack()
        }
        .alert(
            "Rename collection",
            isPresented: Binding(get: { renamingCollection != nil }, set: { if !$0 { renamingCollection = nil } })
        ) {
            TextField("Collection name", text: $renameText)
            Button("Save") {
                if let col = renamingCollection {
                    model.stickers.renameCollection(id: col.id, name: renameText)
                }
                renamingCollection = nil
            }
            Button("Cancel", role: .cancel) { renamingCollection = nil }
        }
    }

    // MARK: - Search Pill & Mood Chips

    private var expandedSearchHeader: some View {
        HStack(spacing: 6) {
            HStack(spacing: 6) {
                Image(systemName: "magnifyingglass")
                    .font(.system(size: 12, weight: .medium))
                    .foregroundStyle(Theme.muted)
                TextField(mode == .emoji ? "Search emoji…" : "Search stickers…", text: $query)
                    .textFieldStyle(.plain)
                    .font(.callout)
                    .focused($searchFocused)
                Button {
                    if !query.isEmpty {
                        query = ""
                    } else {
                        searchOpen = false
                        searchFocused = false
                    }
                } label: {
                    Image(systemName: "xmark.circle.fill")
                        .font(.system(size: 13))
                        .foregroundStyle(Theme.muted)
                }
                .buttonStyle(.plain)
                .accessibilityLabel(query.isEmpty ? "Close search" : "Clear search")
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 6)
            .background(Capsule().fill(Theme.surface))
            .overlay(Capsule().stroke(Theme.line))

            closeButton
        }
        .padding(.horizontal, 10)
        .padding(.top, 8)
        .padding(.bottom, 6)
        .task {
            searchFocused = true
        }
    }

    private var quickMoodChipRow: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 4) {
                ForEach(quickMoodEmojis, id: \.self) { mood in
                    let active = trimmedQuery == mood
                    Button {
                        query = active ? "" : mood
                    } label: {
                        Text(mood)
                            .font(.system(size: 16))
                            .frame(width: 28, height: 28)
                            .background(Circle().fill(active ? Theme.accentSoft : Theme.surface))
                            .overlay(Circle().stroke(active ? Theme.accent.opacity(0.45) : Theme.line))
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Filter by \(mood)")
                }
            }
            .padding(.horizontal, 10)
        }
        .padding(.bottom, 6)
    }

    private var searchToggleButton: some View {
        Button {
            searchOpen = true
            searchFocused = true
        } label: {
            Image(systemName: "magnifyingglass")
                .font(.system(size: 13, weight: .medium))
                .foregroundStyle(Theme.muted)
                .frame(width: 28, height: 28)
                .contentShape(Circle())
        }
        .buttonStyle(.plain)
        .help(mode == .emoji ? "Search emoji" : "Search stickers")
        .accessibilityLabel(mode == .emoji ? "Search emoji" : "Search stickers")
    }

    private var closeButton: some View {
        Button(action: onClose) {
            Image(systemName: "xmark")
                .font(.system(size: 12, weight: .semibold))
                .foregroundStyle(Theme.muted)
                .frame(width: 26, height: 26)
                .contentShape(Circle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Close picker")
    }

    // MARK: - Bottom Mode Switcher

    private var bottomModeSwitcher: some View {
        HStack {
            Spacer(minLength: 0)
            HStack(spacing: 2) {
                modePill(.emoji, title: "Emoji", icon: "face.smiling")
                modePill(.stickers, title: "Stickers", icon: "sparkles")
                modePill(.gifs, title: "GIFs", icon: "photo.on.rectangle.angled")
            }
            .padding(2)
            .background(Capsule().fill(Theme.surface))
            .overlay(Capsule().stroke(Theme.line))
            Spacer(minLength: 0)
        }
        .padding(.vertical, 6)
        .padding(.horizontal, 10)
    }

    private func modePill(_ target: Mode, title: String, icon: String) -> some View {
        let active = mode == target
        return Button {
            mode = target
        } label: {
            HStack(spacing: 5) {
                Image(systemName: icon)
                    .font(.system(size: 11, weight: .medium))
                Text(title)
                    .font(.caption.weight(active ? .semibold : .medium))
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 4)
            .background(Capsule().fill(active ? Theme.accentSoft : .clear))
            .foregroundStyle(active ? Theme.accent : Theme.muted)
        }
        .buttonStyle(.plain)
    }

    // MARK: - Emoji Mode

    private var emojiSection: some View {
        ScrollViewReader { proxy in
            VStack(spacing: 0) {
                if searchOpen {
                    expandedSearchHeader
                } else {
                    HStack(spacing: 4) {
                        ScrollView(.horizontal, showsIndicators: false) {
                            HStack(spacing: 2) {
                                if !model.stickers.recentEmoji.isEmpty {
                                    emojiTabIcon(
                                        active: selectedEmojiSection == "emoji-recent",
                                        helpText: "Recent"
                                    ) {
                                        Image(systemName: "clock")
                                            .font(.system(size: 13, weight: .medium))
                                            .foregroundStyle(selectedEmojiSection == "emoji-recent" ? Theme.accent : Theme.muted)
                                    } action: {
                                        selectedEmojiSection = "emoji-recent"
                                        withAnimation(.easeOut(duration: 0.18)) {
                                            proxy.scrollTo("emoji-recent", anchor: .top)
                                        }
                                    }
                                }
                                ForEach(Array(EmojiData.groups.enumerated()), id: \.offset) { idx, group in
                                    let sectionId = "emoji-group-\(idx)"
                                    emojiTabIcon(
                                        active: selectedEmojiSection == sectionId,
                                        helpText: group.name
                                    ) {
                                        Text(group.emoji.first?.char ?? "•")
                                            .font(.system(size: 15))
                                    } action: {
                                        selectedEmojiSection = sectionId
                                        withAnimation(.easeOut(duration: 0.18)) {
                                            proxy.scrollTo(sectionId, anchor: .top)
                                        }
                                    }
                                }
                            }
                        }
                        searchToggleButton
                        closeButton
                    }
                    .padding(.horizontal, 10)
                    .padding(.top, 8)
                    .padding(.bottom, 6)
                }

                Divider().overlay(Theme.line.opacity(0.6))

                ScrollView {
                    let columns = [GridItem(.adaptive(minimum: 34, maximum: 42), spacing: 4)]
                    VStack(alignment: .leading, spacing: 8) {
                        Color.clear.frame(height: 0).id("emoji-grid-top")
                        if !trimmedQuery.isEmpty {
                            let hits = EmojiData.search(trimmedQuery)
                            if hits.isEmpty {
                                Text("No matching emoji")
                                    .font(.callout)
                                    .foregroundStyle(Theme.muted)
                                    .frame(maxWidth: .infinity, minHeight: 140)
                            } else {
                                LazyVGrid(columns: columns, spacing: 4) {
                                    ForEach(hits, id: \.self) { ch in emojiCell(ch) }
                                }
                            }
                        } else {
                            if !model.stickers.recentEmoji.isEmpty {
                                Text("Recent")
                                    .font(.caption.weight(.semibold))
                                    .foregroundStyle(Theme.muted)
                                    .id("emoji-recent")
                                LazyVGrid(columns: columns, spacing: 4) {
                                    ForEach(model.stickers.recentEmoji, id: \.self) { ch in emojiCell(ch) }
                                }
                            }
                            ForEach(Array(EmojiData.groups.enumerated()), id: \.offset) { idx, group in
                                Text(group.name)
                                    .font(.caption.weight(.semibold))
                                    .foregroundStyle(Theme.muted)
                                    .padding(.top, idx == 0 && model.stickers.recentEmoji.isEmpty ? 0 : 4)
                                    .id("emoji-group-\(idx)")
                                LazyVGrid(columns: columns, spacing: 4) {
                                    ForEach(group.emoji, id: \.self) { e in emojiCell(e.char) }
                                }
                            }
                        }
                    }
                    .padding(.horizontal, 10)
                    .padding(.vertical, 8)
                }
                .onChange(of: query) { _, _ in
                    proxy.scrollTo("emoji-grid-top", anchor: .top)
                }
            }
        }
    }

    private func emojiTabIcon<Content: View>(
        active: Bool,
        helpText: String,
        @ViewBuilder content: () -> Content,
        action: @escaping () -> Void
    ) -> some View {
        Button(action: action) {
            content()
                .frame(width: 28, height: 28)
                .background(RoundedRectangle(cornerRadius: 7).fill(active ? Theme.accentSoft : .clear))
                .contentShape(RoundedRectangle(cornerRadius: 7))
        }
        .buttonStyle(.plain)
        .help(helpText)
        .accessibilityLabel(helpText)
    }

    private func emojiCell(_ ch: String) -> some View {
        Button {
            model.stickers.recordEmoji(ch)
            onPickEmoji(ch)
        } label: {
            Text(ch)
                .font(.system(size: 24))
                .frame(width: 34, height: 34)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }

    // MARK: - Stickers Mode

    private var stickersSection: some View {
        VStack(spacing: 0) {
            if searchOpen {
                expandedSearchHeader
                quickMoodChipRow
            } else {
                HStack(spacing: 4) {
                    stickerIconTabStrip
                    searchToggleButton
                    closeButton
                }
                .padding(.horizontal, 10)
                .padding(.top, 8)
                .padding(.bottom, 6)
            }

            Divider().overlay(Theme.line.opacity(0.6))

            ScrollViewReader { proxy in
                ScrollView {
                    VStack(alignment: .leading, spacing: 8) {
                        Color.clear.frame(height: 0).id("sticker-grid-top")
                        if !trimmedQuery.isEmpty {
                            stickerSearchGrid(trimmedQuery)
                        } else {
                            stickerActiveTabGrid
                        }
                    }
                    .padding(.horizontal, 10)
                    .padding(.vertical, 8)
                }
                .onChange(of: stickerTab) { _, _ in
                    proxy.scrollTo("sticker-grid-top", anchor: .top)
                }
                .onChange(of: query) { _, _ in
                    proxy.scrollTo("sticker-grid-top", anchor: .top)
                }
            }

            telegramStatusFooter
        }
    }

    private var stickerIconTabStrip: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            LazyHStack(spacing: 4) {
                stickerSystemTabIcon(
                    systemName: "star.fill",
                    label: "Favorites",
                    active: stickerTab == .favorites
                ) {
                    stickerTab = .favorites
                }
                stickerSystemTabIcon(
                    systemName: "clock",
                    label: "Recent",
                    active: stickerTab == .recent
                ) {
                    stickerTab = .recent
                }
                ForEach(visibleCollections) { col in
                    CollectionCoverTab(
                        collection: col,
                        active: stickerTab == .collection(col.id)
                    ) {
                        stickerTab = .collection(col.id)
                    }
                    .contextMenu {
                        Button("Rename…") {
                            renamingCollection = col
                            renameText = col.name
                        }
                        Button("Move left") { model.stickers.moveCollection(id: col.id, delta: -1) }
                        Button("Move right") { model.stickers.moveCollection(id: col.id, delta: 1) }
                        Divider()
                        Button("Delete collection", role: .destructive) {
                            if stickerTab == .collection(col.id) { stickerTab = .favorites }
                            model.stickers.deleteCollection(id: col.id)
                        }
                    }
                }
                if showTelegramStickers {
                    if model.stickers.loadingTelegramPacks && model.stickers.telegramPacks.isEmpty {
                        ProgressView().controlSize(.small).padding(.horizontal, 6)
                    }
                    ForEach(model.stickers.telegramPacks) { pack in
                        TelegramPackCoverTab(
                            pack: pack,
                            active: stickerTab == .tgPack(pack.id)
                        ) {
                            stickerTab = .tgPack(pack.id)
                            if canLoadLiveTelegram {
                                Task { await model.stickers.loadTelegramPack(pack, telegram: model.telegram) }
                            }
                        }
                    }
                }
            }
            .padding(.vertical, 1)
        }
        .frame(height: 32)
    }

    private func stickerSystemTabIcon(
        systemName: String,
        label: String,
        active: Bool,
        action: @escaping () -> Void
    ) -> some View {
        Button(action: action) {
            Image(systemName: systemName)
                .font(.system(size: 13, weight: .medium))
                .foregroundStyle(active ? Theme.accent : Theme.muted)
                .frame(width: 30, height: 30)
                .background(RoundedRectangle(cornerRadius: 8).fill(active ? Theme.accentSoft : .clear))
                .overlay(RoundedRectangle(cornerRadius: 8).stroke(active ? Theme.accent.opacity(0.35) : .clear))
                .contentShape(RoundedRectangle(cornerRadius: 8))
        }
        .buttonStyle(.plain)
        .help(label)
        .accessibilityLabel(label)
    }

    @ViewBuilder
    private var stickerActiveTabGrid: some View {
        let columns = [GridItem(.adaptive(minimum: 64, maximum: 76), spacing: 8)]
        switch stickerTab {
        case .favorites:
            Text("Favorites")
                .font(.caption.weight(.semibold))
                .foregroundStyle(Theme.muted)
            if visibleFavorites.isEmpty && extraTgFaved.isEmpty {
                emptyStickersView("No favorite stickers yet. Right-click or long-press any sticker to save it, or make one in Settings → Stickers.")
            } else {
                LazyVGrid(columns: columns, spacing: 8) {
                    ForEach(visibleFavorites) { item in
                        savedStickerTile(item, inCollectionId: nil, canReorderFavorites: true)
                    }
                    ForEach(extraTgFaved) { doc in
                        telegramStickerTile(doc)
                    }
                }
            }
        case .recent:
            Text("Recent")
                .font(.caption.weight(.semibold))
                .foregroundStyle(Theme.muted)
            if recentStickers.isEmpty {
                emptyStickersView("Stickers you send will show up here.")
            } else {
                LazyVGrid(columns: columns, spacing: 8) {
                    ForEach(recentStickers) { item in
                        savedStickerTile(item, inCollectionId: nil, canReorderFavorites: false)
                    }
                }
            }
        case .collection(let cid):
            if let col = visibleCollections.first(where: { $0.id == cid }) {
                Text(col.name)
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(Theme.muted)
                if col.stickers.isEmpty {
                    emptyStickersView("“\(col.name)” is empty. Right-click or long-press any sticker and choose Organize sticker… to add it here.")
                } else {
                    LazyVGrid(columns: columns, spacing: 8) {
                        ForEach(col.stickers) { item in
                            savedStickerTile(item, inCollectionId: cid, canReorderFavorites: false)
                        }
                    }
                }
            } else {
                emptyStickersView("Collection not found.")
            }
        case .tgPack(let packId):
            let pack = model.stickers.telegramPacks.first(where: { $0.id == packId })
            if let pack {
                Text(pack.title)
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(Theme.muted)
            }
            if !showTelegramStickers {
                emptyStickersView(allowTelegramScope ? "Reconnect Telegram to load your sticker packs." : "Telegram stickers are only shown in linked Telegram chats.")
            } else {
                let docs = model.stickers.telegramPackDocs[packId]
                let isLoading = model.stickers.loadingTelegramPackIds.contains(packId)
                let hasError = model.stickers.telegramPackErrors.contains(packId)
                if let docs {
                    if docs.isEmpty {
                        emptyStickersView("This pack has no stickers.")
                    } else {
                        LazyVGrid(columns: columns, spacing: 8) {
                            ForEach(docs) { doc in
                                telegramStickerTile(doc)
                            }
                        }
                    }
                } else if isLoading || (!hasError && pack != nil) {
                    ProgressView().frame(maxWidth: .infinity, minHeight: 140)
                } else {
                    VStack(spacing: 8) {
                        Text("Couldn’t load this Telegram sticker pack.")
                            .font(.callout)
                            .foregroundStyle(Theme.muted)
                        if let pack {
                            Button("Try again") {
                                Task { await model.stickers.loadTelegramPack(pack, telegram: model.telegram, force: true) }
                            }
                            .buttonStyle(.bordered)
                        }
                    }
                    .frame(maxWidth: .infinity, minHeight: 140)
                }
            }
        }
    }

    @ViewBuilder
    private var telegramStatusFooter: some View {
        if canLoadLiveTelegram, let err = model.stickers.telegramPacksError, !stickerTab.isTgPack {
            HStack(spacing: 8) {
                Text(err).font(.caption).foregroundStyle(Theme.alert).lineLimit(1)
                Spacer(minLength: 4)
                Button("Retry") {
                    Task { await model.stickers.loadTelegramPacksIfNeeded(telegram: model.telegram, force: true) }
                }
                .buttonStyle(.bordered)
                .controlSize(.small)
            }
            .padding(.horizontal, 10)
            .padding(.bottom, 6)
        } else if allowTelegramScope && !model.telegram.isConnected {
            HStack(spacing: 8) {
                if model.telegram.hasSavedSession, case .error(let msg) = model.telegram.state {
                    Text(msg).font(.caption).foregroundStyle(Theme.alert).lineLimit(1)
                    Spacer(minLength: 4)
                    Button("Reconnect") { model.telegram.retryReconnectNow() }
                        .buttonStyle(.bordered)
                        .controlSize(.small)
                } else {
                    Text(model.telegram.hasSavedSession
                         ? "Reconnecting to Telegram to load your sticker packs…"
                         : "Connect Telegram in Settings → Your data to load your sticker packs.")
                        .font(.caption)
                        .foregroundStyle(Theme.muted)
                        .lineLimit(2)
                    Spacer(minLength: 0)
                }
            }
            .padding(.horizontal, 10)
            .padding(.bottom, 6)
        } else if !isTelegramSpace && model.telegram.isConnected && !model.stickers.telegramStickersEverywhere {
            Text("Telegram stickers are set to Linked chats only (Settings → Stickers).")
                .font(.caption)
                .foregroundStyle(Theme.muted)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.horizontal, 10)
                .padding(.bottom, 6)
        }
    }

    @ViewBuilder
    private func stickerSearchGrid(_ q: String) -> some View {
        let matchingEmojis = EmojiData.search(q)
        let labels = model.stickers.labels
        let results: (local: [Stickers.FavoriteSticker], tg: [TelegramMtProtoClient.TelegramStickerDoc]) = {
            var seenIds = Set<String>()
            var localMatches: [Stickers.FavoriteSticker] = []

            func consider(_ item: Stickers.FavoriteSticker, packTitle: String? = nil) {
                guard seenIds.insert(item.labelKey).inserted else { return }
                if Stickers.matchesQuery(
                    emoji: item.emoji,
                    label: labels[item.labelKey],
                    packTitle: packTitle,
                    query: q,
                    matchingEmojis: matchingEmojis
                ) {
                    localMatches.append(item)
                }
            }

            for s in visibleFavorites { consider(s) }
            for col in visibleCollections {
                for s in col.stickers { consider(s, packTitle: col.name) }
            }
            for s in recentStickers { consider(s) }

            var tgMatches: [TelegramMtProtoClient.TelegramStickerDoc] = []
            if showTelegramStickers {
                var seenTg = Set<Int64>()
                for doc in model.stickers.telegramFaved where seenTg.insert(doc.id).inserted {
                    if seenIds.contains("tg:\(doc.id)") { continue }
                    if Stickers.matchesQuery(emoji: doc.emoji, label: labels["tg:\(doc.id)"], query: q, matchingEmojis: matchingEmojis) {
                        tgMatches.append(doc)
                    }
                }
                for pack in model.stickers.telegramPacks {
                    for doc in (model.stickers.telegramPackDocs[pack.id] ?? []) where seenTg.insert(doc.id).inserted {
                        if seenIds.contains("tg:\(doc.id)") { continue }
                        if Stickers.matchesQuery(emoji: doc.emoji, label: labels["tg:\(doc.id)"], packTitle: pack.title, query: q, matchingEmojis: matchingEmojis) {
                            tgMatches.append(doc)
                        }
                    }
                }
            }
            return (localMatches, tgMatches)
        }()

        let columns = [GridItem(.adaptive(minimum: 64, maximum: 76), spacing: 8)]
        if results.local.isEmpty && results.tg.isEmpty {
            if searchingAllPacks {
                HStack(spacing: 8) {
                    ProgressView().controlSize(.small)
                    Text("Searching all sticker packs…")
                        .font(.callout)
                        .foregroundStyle(Theme.muted)
                }
                .frame(maxWidth: .infinity, minHeight: 140)
            } else {
                emptyStickersView("No stickers match “\(q)”.")
            }
        } else {
            LazyVGrid(columns: columns, spacing: 8) {
                ForEach(results.local) { item in
                    savedStickerTile(item, inCollectionId: nil, canReorderFavorites: false)
                }
                ForEach(results.tg) { doc in
                    telegramStickerTile(doc)
                }
            }
            if searchingAllPacks {
                HStack(spacing: 6) {
                    ProgressView().controlSize(.small)
                    Text("Searching remaining packs…")
                        .font(.caption)
                        .foregroundStyle(Theme.muted)
                }
                .padding(.top, 4)
            }
        }
    }

    private func savedStickerTile(
        _ item: Stickers.FavoriteSticker,
        inCollectionId: String?,
        canReorderFavorites: Bool
    ) -> some View {
        let isFav = Stickers.isFavorite(model.stickers.favorites, id: item.id, sourceId: item.sourceId)
        return Button {
            if !item.isDriveBacked, item.isTelegram, let doc = model.stickers.telegramDoc(forSaved: item) {
                onPickTelegramSticker(doc)
            } else {
                onPickSavedSticker(item)
            }
        } label: {
            SavedStickerThumb(item: item)
                .frame(width: 66, height: 66)
                .padding(4)
                .background(RoundedRectangle(cornerRadius: 10).fill(Theme.surface))
        }
        .buttonStyle(.plain)
        .accessibilityLabel(model.stickers.labels[item.labelKey] ?? item.emoji ?? "Sticker")
        .contextMenu {
            Button {
                let added = model.stickers.toggleFavorite(item)
                model.say(added ? "Added to favorite stickers" : "Removed from favorite stickers")
            } label: {
                Label(isFav ? "Remove from favorites" : "Add to favorites", systemImage: isFav ? "star.slash" : "star")
            }
            Button {
                onOrganize(item)
            } label: {
                Label("Organize sticker…", systemImage: "folder.badge.plus")
            }
            if canReorderFavorites {
                Divider()
                Button("Move left") { model.stickers.moveFavorite(item.id, delta: -1) }
                Button("Move right") { model.stickers.moveFavorite(item.id, delta: 1) }
            }
            if let cid = inCollectionId {
                Divider()
                Button("Move left") { model.stickers.moveInCollection(collectionId: cid, stickerId: item.id, delta: -1) }
                Button("Move right") { model.stickers.moveInCollection(collectionId: cid, stickerId: item.id, delta: 1) }
                Button("Remove from collection", role: .destructive) {
                    model.stickers.toggleInCollection(collectionId: cid, item: item)
                }
            }
        }
    }

    private func telegramStickerTile(_ doc: TelegramMtProtoClient.TelegramStickerDoc) -> some View {
        let favItem = tgFavorite(of: doc)
        let isFav = Stickers.isFavorite(model.stickers.favorites, id: favItem.id, sourceId: favItem.sourceId)
        return Button {
            onPickTelegramSticker(doc)
        } label: {
            TelegramStickerThumb(doc: doc)
                .frame(width: 66, height: 66)
                .padding(4)
                .background(RoundedRectangle(cornerRadius: 10).fill(Theme.surface))
        }
        .buttonStyle(.plain)
        .accessibilityLabel(model.stickers.labels["tg:\(doc.id)"] ?? (doc.emoji.isEmpty ? "Sticker" : doc.emoji))
        .contextMenu {
            Button {
                let added = model.stickers.toggleFavorite(favItem)
                if added { model.backupTelegramStickerToDrive(doc) }
                model.say(added ? "Added to favorite stickers" : "Removed from favorite stickers")
            } label: {
                Label(isFav ? "Remove from favorites" : "Add to favorites", systemImage: isFav ? "star.slash" : "star")
            }
            Button {
                onOrganize(favItem)
            } label: {
                Label("Organize sticker…", systemImage: "folder.badge.plus")
            }
        }
    }

    private func emptyStickersView(_ message: String) -> some View {
        Text(message)
            .font(.callout)
            .foregroundStyle(Theme.muted)
            .multilineTextAlignment(.center)
            .padding(20)
            .frame(maxWidth: .infinity, minHeight: 150)
    }
}

/// Icon-only tab button for a custom sticker collection (uses first sticker thumbnail or first character fallback).
private struct CollectionCoverTab: View {
    let collection: Stickers.StickerCollection
    let active: Bool
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            Group {
                if let first = collection.stickers.first {
                    SavedStickerThumb(item: first, animate: false)
                        .padding(3)
                } else {
                    Text(String(collection.name.prefix(1)).uppercased())
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(active ? Theme.accent : Theme.muted)
                }
            }
            .frame(width: 30, height: 30)
            .background(RoundedRectangle(cornerRadius: 8).fill(active ? Theme.accentSoft : .clear))
            .overlay(RoundedRectangle(cornerRadius: 8).stroke(active ? Theme.accent.opacity(0.35) : .clear))
            .contentShape(RoundedRectangle(cornerRadius: 8))
        }
        .buttonStyle(.plain)
        .help(collection.name)
        .accessibilityLabel(collection.name)
    }
}

/// Icon-only tab button for a Telegram sticker pack (uses pack raster thumb or first sticker thumbnail, or initial fallback).
private struct TelegramPackCoverTab: View {
    @Environment(AppModel.self) private var model
    let pack: TelegramMtProtoClient.TelegramStickerSetSummary
    let active: Bool
    let action: () -> Void

    @State private var image: PlatformImage?

    var body: some View {
        Button(action: action) {
            Group {
                if let image {
                    Image(platform: image)
                        .resizable()
                        .scaledToFit()
                        .padding(3)
                } else {
                    Text(String(pack.title.prefix(1)).uppercased())
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(active ? Theme.accent : Theme.muted)
                }
            }
            .frame(width: 30, height: 30)
            .background(RoundedRectangle(cornerRadius: 8).fill(active ? Theme.accentSoft : .clear))
            .overlay(RoundedRectangle(cornerRadius: 8).stroke(active ? Theme.accent.opacity(0.35) : .clear))
            .contentShape(RoundedRectangle(cornerRadius: 8))
        }
        .buttonStyle(.plain)
        .help(pack.title)
        .accessibilityLabel(pack.title)
        .task(id: "\(pack.id)|\(model.telegram.isConnected)") {
            guard image == nil else { return }
            if let data = await model.stickers.telegramPackIcon(pack, telegram: model.telegram), !Task.isCancelled {
                image = PlatformImage(data: data)
            }
        }
    }
}

/// A sticker's Lottie animation from the shared cache, or decoded off the main thread from `bytes` and cached, unless
/// the cache was cleared (vault lock or sign-out) or the task was cancelled meanwhile.
@MainActor
private func loadStickerAnimation(cacheKey: String, bytes: @MainActor () async -> Data?) async -> LottieAnimation? {
    if let cached = StickerCache.shared.animation(for: cacheKey) { return cached }
    let gen = StickerCache.shared.generation
    guard let data = await bytes(), !Task.isCancelled else { return nil }
    let anim: LottieAnimation? = await Task.detached {
        guard let json = StickerFile.readLottieData(data) else { return nil }
        return try? LottieAnimation.from(data: json)
    }.value
    guard let anim, !Task.isCancelled, StickerCache.shared.generation == gen else { return nil }
    StickerCache.shared.set(anim, for: cacheKey)
    return anim
}

/// Viewport-only, window-focus-aware animated/still thumbnail for a saved sticker.
private struct SavedStickerThumb: View {
    @Environment(AppModel.self) private var model
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.scenePhase) private var scenePhase
    #if os(macOS)
    @Environment(\.controlActiveState) private var controlActiveState
    #endif
    let item: Stickers.FavoriteSticker
    var animate: Bool = true

    @State private var image: PlatformImage?
    @State private var animation: LottieAnimation?
    @State private var visible = false

    private var animationsActive: Bool {
        #if os(macOS)
        scenePhase == .active && controlActiveState != .inactive
        #else
        scenePhase == .active
        #endif
    }

    var body: some View {
        Group {
            if animate, visible, let animation, !reduceMotion {
                LottieView(animation: animation)
                    .playbackMode(animationsActive ? .playing(.fromProgress(0, toProgress: 1, loopMode: .loop)) : .paused)
                    .resizable()
                    .scaledToFit()
            } else if let image {
                Image(platform: image).resizable().scaledToFit()
            } else if let emoji = item.emoji, !emoji.isEmpty {
                Text(emoji).font(.system(size: animate ? 36 : 16))
            } else {
                Image(systemName: "face.smiling")
                    .font(animate ? .title2 : .caption)
                    .foregroundStyle(Theme.muted)
            }
        }
        .onAppear { visible = true }
        .onDisappear { visible = false }
        .task(id: "\(item.id)|\(item.motionId ?? "")|\(visible)|\(item.isTelegram ? model.stickers.telegramPackDocs.count : 0)|\(item.isTelegram ? model.stickers.telegramFaved.count : 0)") {
            guard visible else { return }
            let previewId = item.poster ?? item.id
            let canDecodeStill = item.isTelegram || item.poster != nil || (item.isVideo != true && item.motionId != item.id)
            let resolvedTgDoc = item.isTelegram ? model.stickers.telegramDoc(forSaved: item) : nil

            if image == nil, canDecodeStill {
                if !previewId.hasPrefix("tg:"),
                   let thumb = await Attachments.shared.thumbnail(previewId, pixels: 180, model: model),
                   !Task.isCancelled {
                    image = thumb
                } else if let doc = resolvedTgDoc,
                          let bytes = await model.stickers.telegramStickerThumb(doc, telegram: model.telegram),
                          !Task.isCancelled {
                    image = PlatformImage(data: bytes)
                }
            }
            if animate, !reduceMotion, animation == nil {
                if let mid = item.motionId {
                    animation = await loadStickerAnimation(cacheKey: mid) {
                        await Attachments.shared.data(mid, model: model)
                    }
                } else if let doc = resolvedTgDoc, doc.isAnimated {
                    animation = await loadStickerAnimation(cacheKey: "tg:\(doc.id)") {
                        await model.stickers.telegramStickerFull(doc, telegram: model.telegram)
                    }
                }
            }
        }
    }
}

/// Viewport-only, window-focus-aware thumbnail for a Telegram sticker pack document.
private struct TelegramStickerThumb: View {
    @Environment(AppModel.self) private var model
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.scenePhase) private var scenePhase
    #if os(macOS)
    @Environment(\.controlActiveState) private var controlActiveState
    #endif
    let doc: TelegramMtProtoClient.TelegramStickerDoc

    @State private var image: PlatformImage?
    @State private var animation: LottieAnimation?
    @State private var visible = false

    private var animationsActive: Bool {
        #if os(macOS)
        scenePhase == .active && controlActiveState != .inactive
        #else
        scenePhase == .active
        #endif
    }

    var body: some View {
        Group {
            if visible, let animation, !reduceMotion {
                LottieView(animation: animation)
                    .playbackMode(animationsActive ? .playing(.fromProgress(0, toProgress: 1, loopMode: .loop)) : .paused)
                    .resizable()
                    .scaledToFit()
            } else if let image {
                Image(platform: image).resizable().scaledToFit()
            } else if !doc.emoji.isEmpty {
                Text(doc.emoji).font(.system(size: 36))
            } else {
                ProgressView().controlSize(.small)
            }
        }
        .onAppear { visible = true }
        .onDisappear { visible = false }
        .task(id: "\(doc.id)|\(visible)") {
            guard visible else { return }
            if image == nil, let bytes = await model.stickers.telegramStickerThumb(doc, telegram: model.telegram), !Task.isCancelled {
                image = PlatformImage(data: bytes)
            }
            if doc.isAnimated, !reduceMotion, animation == nil {
                animation = await loadStickerAnimation(cacheKey: "tg:\(doc.id)") {
                    await model.stickers.telegramStickerFull(doc, telegram: model.telegram)
                }
            }
        }
    }
}

/// Sheet to organize a sticker into Favorites / custom Collections and edit its custom search label.
/// Zero exposed text fields at rest: label and new-collection inputs open inline only on tap.
struct OrganizeStickerSheet: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    let sticker: Stickers.FavoriteSticker

    @State private var editingLabel = false
    @State private var labelDraft = ""
    @State private var creatingCollection = false
    @State private var newCollectionName = ""
    @FocusState private var labelFieldFocused: Bool
    @FocusState private var collectionFieldFocused: Bool

    private var currentLabel: String {
        model.stickers.labels[sticker.labelKey] ?? ""
    }

    var body: some View {
        NavigationStack {
            List {
                Section {
                    HStack(spacing: 12) {
                        SavedStickerThumb(item: sticker)
                            .frame(width: 56, height: 56)
                            .padding(4)
                            .background(RoundedRectangle(cornerRadius: 10).fill(Theme.surface))
                        VStack(alignment: .leading, spacing: 3) {
                            Text(currentLabel.isEmpty ? (sticker.emoji ?? "Sticker") : currentLabel)
                                .font(.headline)
                                .lineLimit(1)
                            Text("Save to favorites, add a custom search label, or file in collections.")
                                .font(.caption)
                                .foregroundStyle(Theme.muted)
                        }
                    }
                    .padding(.vertical, 2)

                    let isFav = Stickers.isFavorite(model.stickers.favorites, id: sticker.id, sourceId: sticker.sourceId)
                    Button {
                        let added = model.stickers.toggleFavorite(sticker)
                        if added, !sticker.isDriveBacked, let doc = model.stickers.telegramDoc(forSaved: sticker) {
                            model.backupTelegramStickerToDrive(doc)
                        }
                        model.say(added ? "Added to favorite stickers" : "Removed from favorite stickers")
                    } label: {
                        HStack {
                            Label(isFav ? "Remove from favorites" : "Add to favorites", systemImage: isFav ? "star.fill" : "star")
                                .foregroundStyle(Theme.text)
                            Spacer()
                            if isFav {
                                Image(systemName: "checkmark")
                                    .foregroundStyle(Theme.accent)
                            }
                        }
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)

                    if editingLabel {
                        HStack(spacing: 8) {
                            TextField("e.g. thumbs up, celebration", text: $labelDraft)
                                .textFieldStyle(.roundedBorder)
                                .focused($labelFieldFocused)
                                .onSubmit { saveLabel() }
                            Button("Save") { saveLabel() }
                                .prominentOnAccent()
                                .controlSize(.small)
                            Button("Cancel") {
                                editingLabel = false
                                labelFieldFocused = false
                            }
                            .buttonStyle(.borderless)
                            .controlSize(.small)
                        }
                        .task { labelFieldFocused = true }
                    } else {
                        Button {
                            labelDraft = currentLabel
                            editingLabel = true
                        } label: {
                            HStack {
                                Label(currentLabel.isEmpty ? "Add label…" : "Label", systemImage: "tag")
                                    .foregroundStyle(Theme.text)
                                Spacer()
                                if !currentLabel.isEmpty {
                                    Text(currentLabel)
                                        .font(.callout)
                                        .foregroundStyle(Theme.muted)
                                        .lineLimit(1)
                                }
                            }
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                    }
                }

                Section("Collections") {
                    ForEach(model.stickers.collections) { col in
                        let inCol = Stickers.isInCollection(col, stickerId: sticker.id, sourceId: sticker.sourceId)
                        Button {
                            let added = model.stickers.toggleInCollection(collectionId: col.id, item: sticker)
                            if added, !sticker.isDriveBacked, let doc = model.stickers.telegramDoc(forSaved: sticker) {
                                model.backupTelegramStickerToDrive(doc)
                            }
                        } label: {
                            HStack {
                                Label(col.name, systemImage: "folder")
                                    .foregroundStyle(Theme.text)
                                Spacer()
                                if inCol {
                                    Image(systemName: "checkmark")
                                        .foregroundStyle(Theme.accent)
                                }
                            }
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                    }

                    if creatingCollection {
                        HStack(spacing: 8) {
                            TextField("Collection name", text: $newCollectionName)
                                .textFieldStyle(.roundedBorder)
                                .focused($collectionFieldFocused)
                                .onSubmit { createNewCollection() }
                            Button("Add") { createNewCollection() }
                                .prominentOnAccent()
                                .controlSize(.small)
                                .disabled(newCollectionName.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                            Button("Cancel") {
                                creatingCollection = false
                                newCollectionName = ""
                                collectionFieldFocused = false
                            }
                            .buttonStyle(.borderless)
                            .controlSize(.small)
                        }
                        .task { collectionFieldFocused = true }
                    } else {
                        Button {
                            newCollectionName = ""
                            creatingCollection = true
                        } label: {
                            HStack {
                                Label("New collection…", systemImage: "plus")
                                    .foregroundStyle(Theme.accent)
                                Spacer()
                            }
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                    }
                }
            }
            .navigationTitle("Organize sticker")
            #if os(iOS)
            .navigationBarTitleDisplayMode(.inline)
            #endif
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") {
                        if editingLabel { saveLabel() }
                        dismiss()
                    }
                }
            }
        }
        #if os(macOS)
        .frame(minWidth: 380, minHeight: 340)
        #endif
    }

    private func saveLabel() {
        model.stickers.setLabel(forKey: sticker.labelKey, label: labelDraft)
        editingLabel = false
        labelFieldFocused = false
    }

    private func createNewCollection() {
        if model.stickers.createCollection(name: newCollectionName, initial: sticker) != nil {
            if !sticker.isDriveBacked, let doc = model.stickers.telegramDoc(forSaved: sticker) {
                model.backupTelegramStickerToDrive(doc)
            }
            newCollectionName = ""
            creatingCollection = false
            collectionFieldFocused = false
        }
    }
}

/// Settings → Stickers management page.
struct SettingsStickersPage: View {
    @Environment(AppModel.self) private var model
    @State private var makingSticker = false
    @State private var creatingCollection = false
    @State private var newCollectionName = ""
    @State private var renaming: Stickers.StickerCollection?
    @State private var renameText = ""

    var body: some View {
        Form {
            Section {
                Button {
                    makingSticker = true
                } label: {
                    Label("Make a sticker from a photo…", systemImage: "wand.and.stars")
                }
            } footer: {
                Text("Favorite stickers, collections, and search labels sync automatically across all your devices.")
            }

            Section {
                if model.stickers.favorites.isEmpty {
                    Text("No favorite stickers yet.")
                        .foregroundStyle(Theme.muted)
                } else {
                    let columns = [GridItem(.adaptive(minimum: 56, maximum: 64), spacing: 8)]
                    LazyVGrid(columns: columns, spacing: 8) {
                        ForEach(model.stickers.favorites) { item in
                            ZStack(alignment: .topTrailing) {
                                SavedStickerThumb(item: item)
                                    .frame(width: 54, height: 54)
                                    .padding(3)
                                    .background(RoundedRectangle(cornerRadius: 10).fill(Theme.surface))
                                Button {
                                    model.stickers.toggleFavorite(item)
                                } label: {
                                    Image(systemName: "xmark.circle.fill")
                                        .font(.system(size: 14))
                                        .foregroundStyle(Theme.muted, Theme.raised)
                                }
                                .buttonStyle(.plain)
                                .offset(x: 4, y: -4)
                                .accessibilityLabel("Remove favorite sticker")
                            }
                        }
                    }
                    .padding(.vertical, 4)
                }
            } header: {
                Text("Favorite stickers (\(model.stickers.favorites.count))")
            }

            Section {
                Toggle("Use Telegram stickers in all spaces", isOn: Binding(
                    get: { model.stickers.telegramStickersEverywhere },
                    set: { model.stickers.setTelegramStickersEverywhere($0) }
                ))
            } header: {
                Text("Telegram stickers")
            } footer: {
                if !model.stickers.telegramStickersEverywhere {
                    Text("Off by default: connected Telegram sticker packs only appear inside linked Telegram chats unless you opt in here.")
                } else if model.telegram.isConnected {
                    Text("Your Telegram sticker packs are available in every space on this device. Others see sent stickers normally without needing Telegram.")
                } else if model.telegram.hasSavedSession {
                    if case .error(let msg) = model.telegram.state {
                        Text("Enabled — \(msg) Check Settings → Your data to reconnect.")
                    } else {
                        Text("Enabled — reconnecting to Telegram on this device…")
                    }
                } else {
                    Text("Enabled — connect your Telegram account in Settings → Your data to load your sticker packs on this device.")
                }
            }

            Section("Collections") {
                if model.stickers.collections.isEmpty {
                    Text("No custom collections yet.").foregroundStyle(Theme.muted)
                } else {
                    ForEach(Array(model.stickers.collections.enumerated()), id: \.element.id) { idx, col in
                        HStack {
                            VStack(alignment: .leading, spacing: 2) {
                                Text(col.name)
                                Text("\(col.stickers.count) \(col.stickers.count == 1 ? "sticker" : "stickers")")
                                    .font(.caption)
                                    .foregroundStyle(Theme.muted)
                            }
                            Spacer()
                            Button { model.stickers.moveCollection(id: col.id, delta: -1) } label: {
                                Image(systemName: "arrow.up")
                            }
                            .buttonStyle(.borderless)
                            .disabled(idx == 0)
                            .accessibilityLabel("Move \(col.name) up")
                            Button { model.stickers.moveCollection(id: col.id, delta: 1) } label: {
                                Image(systemName: "arrow.down")
                            }
                            .buttonStyle(.borderless)
                            .disabled(idx == model.stickers.collections.count - 1)
                            .accessibilityLabel("Move \(col.name) down")
                            Button("Rename") {
                                renaming = col
                                renameText = col.name
                            }
                            .buttonStyle(.borderless)
                            Button(role: .destructive) {
                                model.stickers.deleteCollection(id: col.id)
                            } label: {
                                Image(systemName: "trash")
                            }
                            .buttonStyle(.borderless)
                            .accessibilityLabel("Delete \(col.name)")
                        }
                    }
                }
                Button {
                    newCollectionName = ""
                    creatingCollection = true
                } label: {
                    Label("New collection…", systemImage: "plus")
                }
            }
        }
        .themedForm()
        .macSerifTitle("Stickers", showSettingsBack: true)
        .task(id: "\(model.telegram.isConnected)|\(model.stickers.favorites.count)") {
            guard model.telegram.isConnected else { return }
            await model.stickers.loadTelegramPacksIfNeeded(telegram: model.telegram)
            let byId = Dictionary(uniqueKeysWithValues: model.stickers.telegramPacks.map { ($0.id, $0) })
            let packIds = Set(model.stickers.favorites.compactMap { $0.tgPackId.flatMap(Int64.init) })
            for pid in packIds {
                if Task.isCancelled { return }
                if model.stickers.telegramPackDocs[pid] == nil, let pack = byId[pid] {
                    await model.stickers.loadTelegramPack(pack, telegram: model.telegram)
                }
            }
        }
        .sheet(isPresented: $makingSticker) {
            StickerMakerSheet(targetVaultId: nil)
        }
        .alert("New sticker collection", isPresented: $creatingCollection) {
            TextField("Collection name", text: $newCollectionName)
            Button("Create") {
                _ = model.stickers.createCollection(name: newCollectionName)
                newCollectionName = ""
            }
            Button("Cancel", role: .cancel) { newCollectionName = "" }
        }
        .alert(
            "Rename collection",
            isPresented: Binding(get: { renaming != nil }, set: { if !$0 { renaming = nil } })
        ) {
            TextField("Collection name", text: $renameText)
            Button("Save") {
                if let col = renaming { model.stickers.renameCollection(id: col.id, name: renameText) }
                renaming = nil
            }
            Button("Cancel", role: .cancel) { renaming = nil }
        }
    }
}
