import Lottie
import NotesKit
import SwiftUI

#if os(macOS)
import AppKit
#else
import UIKit
#endif

/// Unified floating `Emoji | Stickers` composer tray shown above `JournalBox`.
struct EmojiStickersTray: View {
    enum Mode: String, CaseIterable {
        case emoji = "Emoji"
        case stickers = "Stickers"
    }

    enum StickerTab: Hashable {
        case favorites
        case recent
        case collection(String)
        case tgFaved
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
    let onOpenMaker: () -> Void
    let onOrganize: (Stickers.FavoriteSticker) -> Void
    let onClose: () -> Void

    @State private var mode: Mode = .emoji
    @State private var query = ""
    @State private var selectedEmojiGroup = 0
    @State private var stickerTab: StickerTab = .favorites
    @State private var creatingCollection = false
    @State private var newCollectionName = ""
    @State private var renamingCollection: Stickers.StickerCollection?
    @State private var renameText = ""
    @State private var recentStickers: [Stickers.FavoriteSticker] = []

    private var isTelegramSpace: Bool {
        model.isTelegramSpace(vaultId)
    }

    private var allowTelegramScope: Bool {
        model.stickers.telegramStickersEverywhere || isTelegramSpace
    }

    private var canLoadLiveTelegram: Bool {
        allowTelegramScope && model.telegram.isConnected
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

    /// What recent stickers depend on: the tab, the Telegram scope, the cards and which spaces are locked.
    private var recentStickersTaskKey: String {
        let live = model.index.live
        return "\(mode == .stickers)|\(allowTelegramScope)|\(live.count)|\(live.first?.updatedAt ?? 0)|\(model.lockedVaults.count)"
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

    var body: some View {
        VStack(spacing: 8) {
            headerBar
            searchBar
            if mode == .emoji {
                emojiBody
            } else {
                stickersBody
            }
        }
        .padding(10)
        .frame(height: 310)
        .background(RoundedRectangle(cornerRadius: 16).fill(Theme.raised).shadow(color: .black.opacity(0.14), radius: 12, y: 4))
        .overlay(RoundedRectangle(cornerRadius: 16).stroke(Theme.line))
        .task(id: "\(mode == .stickers)|\(canLoadLiveTelegram)|\(model.accountId)|\(model.telegram.connectedUserId ?? 0)") {
            if mode == .stickers && canLoadLiveTelegram {
                await model.stickers.loadTelegramPacksIfNeeded(telegram: model.telegram)
            }
        }
        .task(id: stickerTab) {
            guard canLoadLiveTelegram, case .tgPack(let packId) = stickerTab else { return }
            if let pack = model.stickers.telegramPacks.first(where: { $0.id == packId }) {
                await model.stickers.loadTelegramPack(pack, telegram: model.telegram)
            }
        }
        .task(id: recentStickersTaskKey) {
            if mode == .stickers {
                recomputeRecentStickers()
            }
        }
        .onChange(of: canLoadLiveTelegram) { _, allowed in
            if !allowed {
                if case .tgFaved = stickerTab { stickerTab = .favorites }
                if case .tgPack = stickerTab { stickerTab = .favorites }
            }
        }
        .onChange(of: model.telegram.connectedUserId) { _, _ in
            if case .tgFaved = stickerTab { stickerTab = .favorites }
            if case .tgPack = stickerTab { stickerTab = .favorites }
        }
        .onChange(of: model.stickers.telegramPacks.map(\.id)) { _, ids in
            if case .tgPack(let pid) = stickerTab,
               model.stickers.loadedTelegramPacks,
               !ids.contains(pid) {
                stickerTab = .favorites
            }
        }
        .alert("New sticker collection", isPresented: $creatingCollection) {
            TextField("Collection name", text: $newCollectionName)
            Button("Create") {
                if let col = model.stickers.createCollection(name: newCollectionName) {
                    stickerTab = .collection(col.id)
                }
                newCollectionName = ""
            }
            Button("Cancel", role: .cancel) { newCollectionName = "" }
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

    private var headerBar: some View {
        HStack(spacing: 8) {
            Picker("Picker mode", selection: $mode) {
                ForEach(Mode.allCases, id: \.self) { m in
                    Text(m.rawValue).tag(m)
                }
            }
            .pickerStyle(.segmented)
            .labelsHidden()
            .frame(maxWidth: 190)

            Spacer(minLength: 0)

            if mode == .stickers {
                Button {
                    onOpenMaker()
                } label: {
                    Label("Make", systemImage: "wand.and.stars")
                        .font(.caption.weight(.semibold))
                        .padding(.horizontal, 8)
                        .padding(.vertical, 4)
                        .background(Capsule().fill(Theme.accentSoft))
                        .foregroundStyle(Theme.accent)
                }
                .buttonStyle(.plain)
                .help("Make a sticker from a photo")
            }

            Button(action: onClose) {
                Image(systemName: "xmark")
                    .font(.system(size: 12, weight: .semibold))
                    .foregroundStyle(Theme.muted)
                    .frame(width: 24, height: 24)
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Close picker")
        }
    }

    private var searchBar: some View {
        HStack(spacing: 6) {
            Image(systemName: "magnifyingglass")
                .font(.caption)
                .foregroundStyle(Theme.muted)
            TextField(mode == .emoji ? "Search emoji…" : "Search stickers by mood, emoji, or label…", text: $query)
                .textFieldStyle(.plain)
                .font(.callout)
            if !query.isEmpty {
                Button { query = "" } label: {
                    Image(systemName: "xmark.circle.fill")
                        .font(.caption)
                        .foregroundStyle(Theme.muted)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Clear search")
            }
        }
        .padding(.horizontal, 9)
        .padding(.vertical, 5)
        .background(RoundedRectangle(cornerRadius: 9).fill(Theme.surface))
        .overlay(RoundedRectangle(cornerRadius: 9).stroke(Theme.line))
    }

    // MARK: - Emoji Tab

    private var emojiBody: some View {
        VStack(spacing: 6) {
            let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
            if trimmed.isEmpty {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 4) {
                        ForEach(Array(EmojiData.groups.enumerated()), id: \.offset) { idx, group in
                            Button {
                                selectedEmojiGroup = idx
                            } label: {
                                Text(group.emoji.first?.char ?? "•")
                                    .font(.system(size: 16))
                                    .padding(.horizontal, 7)
                                    .padding(.vertical, 3)
                                    .background(RoundedRectangle(cornerRadius: 7).fill(selectedEmojiGroup == idx ? Theme.accentSoft : .clear))
                            }
                            .buttonStyle(.plain)
                            .help(group.name)
                        }
                    }
                }
            }

            ScrollView {
                let columns = [GridItem(.adaptive(minimum: 34, maximum: 42), spacing: 4)]
                if !trimmed.isEmpty {
                    let hits = EmojiData.search(trimmed)
                    if hits.isEmpty {
                        Text("No matching emoji")
                            .font(.callout)
                            .foregroundStyle(Theme.muted)
                            .frame(maxWidth: .infinity, minHeight: 120)
                    } else {
                        LazyVGrid(columns: columns, spacing: 4) {
                            ForEach(hits, id: \.self) { ch in emojiCell(ch) }
                        }
                    }
                } else {
                    VStack(alignment: .leading, spacing: 8) {
                        if !model.stickers.recentEmoji.isEmpty {
                            Text("Recent").font(.caption.weight(.semibold)).foregroundStyle(Theme.muted)
                            LazyVGrid(columns: columns, spacing: 4) {
                                ForEach(model.stickers.recentEmoji, id: \.self) { ch in emojiCell(ch) }
                            }
                        }
                        if EmojiData.groups.indices.contains(selectedEmojiGroup) {
                            let group = EmojiData.groups[selectedEmojiGroup]
                            Text(group.name).font(.caption.weight(.semibold)).foregroundStyle(Theme.muted)
                            LazyVGrid(columns: columns, spacing: 4) {
                                ForEach(group.emoji, id: \.self) { e in emojiCell(e.char) }
                            }
                        }
                    }
                }
            }
        }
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

    // MARK: - Stickers Tab

    private var stickersBody: some View {
        VStack(spacing: 6) {
            let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
            if trimmed.isEmpty {
                stickerTabStrip
                stickerGridForActiveTab
            } else {
                stickerCrossTabSearchResults(trimmed)
            }
        }
    }

    private var stickerTabStrip: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 6) {
                tabPill(title: "Favorites", icon: "star.fill", active: stickerTab == .favorites) {
                    stickerTab = .favorites
                }
                tabPill(title: "Recent", icon: "clock", active: stickerTab == .recent) {
                    stickerTab = .recent
                }
                ForEach(visibleCollections) { col in
                    tabPill(title: col.name, icon: "folder", active: stickerTab == .collection(col.id)) {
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
                Button {
                    newCollectionName = ""
                    creatingCollection = true
                } label: {
                    Image(systemName: "plus")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(Theme.muted)
                        .padding(.horizontal, 8)
                        .padding(.vertical, 5)
                        .background(Capsule().fill(Theme.surface))
                        .overlay(Capsule().stroke(Theme.line))
                }
                .buttonStyle(.plain)
                .help("New sticker collection")
                .accessibilityLabel("New sticker collection")

                if canLoadLiveTelegram {
                    if !model.stickers.telegramFaved.isEmpty {
                        tabPill(title: "TG Faves", icon: "paperplane.fill", active: stickerTab == .tgFaved) {
                            stickerTab = .tgFaved
                        }
                    }
                    if model.stickers.loadingTelegramPacks && model.stickers.telegramPacks.isEmpty {
                        ProgressView().controlSize(.small).padding(.horizontal, 4)
                    }
                    ForEach(model.stickers.telegramPacks) { pack in
                        tabPill(title: pack.title, icon: nil, active: stickerTab == .tgPack(pack.id)) {
                            stickerTab = .tgPack(pack.id)
                            Task { await model.stickers.loadTelegramPack(pack, telegram: model.telegram) }
                        }
                    }
                }
            }
        }
    }

    private func tabPill(title: String, icon: String?, active: Bool, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack(spacing: 4) {
                if let icon { Image(systemName: icon).font(.system(size: 10)) }
                Text(title).font(.caption.weight(active ? .semibold : .regular)).lineLimit(1)
            }
            .padding(.horizontal, 9)
            .padding(.vertical, 5)
            .background(Capsule().fill(active ? Theme.accentSoft : Theme.surface))
            .foregroundStyle(active ? Theme.accent : Theme.text)
            .overlay(Capsule().stroke(active ? Theme.accent.opacity(0.4) : Theme.line))
        }
        .buttonStyle(.plain)
    }

    @ViewBuilder
    private var stickerGridForActiveTab: some View {
        let columns = [GridItem(.adaptive(minimum: 64, maximum: 76), spacing: 8)]
        ScrollView {
            switch stickerTab {
            case .favorites:
                if visibleFavorites.isEmpty {
                    emptyStickersView("No favorite stickers yet. Tap Make to turn a photo into a sticker, or save one from any chat.")
                } else {
                    LazyVGrid(columns: columns, spacing: 8) {
                        ForEach(visibleFavorites) { item in
                            savedStickerTile(item, inCollectionId: nil, canReorderFavorites: true)
                        }
                    }
                }
            case .recent:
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
                    if col.stickers.isEmpty {
                        emptyStickersView("“\(col.name)” is empty. Right-click any sticker and choose Organize sticker… to add it here.")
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
            case .tgFaved:
                if !canLoadLiveTelegram {
                    emptyStickersView(allowTelegramScope ? "Reconnect Telegram to load your sticker packs." : "Telegram stickers are only shown in linked Telegram chats.")
                } else if model.stickers.telegramFaved.isEmpty {
                    emptyStickersView("No favorited Telegram stickers.")
                } else {
                    LazyVGrid(columns: columns, spacing: 8) {
                        ForEach(model.stickers.telegramFaved) { doc in
                            telegramStickerTile(doc)
                        }
                    }
                }
            case .tgPack(let packId):
                if !canLoadLiveTelegram {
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
                    } else if isLoading || (!hasError && model.stickers.telegramPacks.contains(where: { $0.id == packId })) {
                        ProgressView().frame(maxWidth: .infinity, minHeight: 140)
                    } else {
                        VStack(spacing: 8) {
                            Text("Couldn’t load this Telegram sticker pack.")
                                .font(.callout)
                                .foregroundStyle(Theme.muted)
                            if let pack = model.stickers.telegramPacks.first(where: { $0.id == packId }) {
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
        telegramStatusFooter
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
        } else if !isTelegramSpace && model.telegram.isConnected && !model.stickers.telegramStickersEverywhere {
            Text("Telegram stickers are set to Linked chats only (Settings → Stickers).")
                .font(.caption)
                .foregroundStyle(Theme.muted)
                .frame(maxWidth: .infinity, alignment: .leading)
        }
    }

    private func stickerCrossTabSearchResults(_ q: String) -> some View {
        let matchingEmojis = EmojiData.search(q)
        let labels = model.stickers.labels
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
        if canLoadLiveTelegram {
            var seenTg = Set<Int64>()
            for doc in model.stickers.telegramFaved where seenTg.insert(doc.id).inserted {
                if Stickers.matchesQuery(emoji: doc.emoji, label: labels["tg:\(doc.id)"], query: q, matchingEmojis: matchingEmojis) {
                    tgMatches.append(doc)
                }
            }
            for pack in model.stickers.telegramPacks {
                for doc in (model.stickers.telegramPackDocs[pack.id] ?? []) where seenTg.insert(doc.id).inserted {
                    if Stickers.matchesQuery(emoji: doc.emoji, label: labels["tg:\(doc.id)"], packTitle: pack.title, query: q, matchingEmojis: matchingEmojis) {
                        tgMatches.append(doc)
                    }
                }
            }
        }

        let columns = [GridItem(.adaptive(minimum: 64, maximum: 76), spacing: 8)]
        return ScrollView {
            if localMatches.isEmpty && tgMatches.isEmpty {
                emptyStickersView("No stickers match “\(q)”.")
            } else {
                LazyVGrid(columns: columns, spacing: 8) {
                    ForEach(localMatches) { item in
                        savedStickerTile(item, inCollectionId: nil, canReorderFavorites: false)
                    }
                    ForEach(tgMatches) { doc in
                        telegramStickerTile(doc)
                    }
                }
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
            if item.isTelegram, let doc = model.stickers.telegramDoc(forSaved: item) {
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
        Button {
            onPickTelegramSticker(doc)
        } label: {
            TelegramStickerThumb(doc: doc)
                .frame(width: 66, height: 66)
                .padding(4)
                .background(RoundedRectangle(cornerRadius: 10).fill(Theme.surface))
        }
        .buttonStyle(.plain)
        .accessibilityLabel(doc.emoji.isEmpty ? "Sticker" : doc.emoji)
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

/// Viewport-only animated/still thumbnail for a saved local sticker.
private struct SavedStickerThumb: View {
    @Environment(AppModel.self) private var model
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    let item: Stickers.FavoriteSticker

    @State private var image: PlatformImage?
    @State private var animation: LottieAnimation?
    @State private var visible = false

    var body: some View {
        Group {
            if visible, let animation, !reduceMotion {
                LottieView(animation: animation)
                    .playing(loopMode: .loop)
                    .resizable()
                    .scaledToFit()
            } else if let image {
                Image(platform: image).resizable().scaledToFit()
            } else if let emoji = item.emoji, !emoji.isEmpty {
                Text(emoji).font(.system(size: 36))
            } else {
                Image(systemName: "face.smiling").font(.title2).foregroundStyle(Theme.muted)
            }
        }
        .onAppear { visible = true }
        .onDisappear { visible = false }
        .task(id: "\(item.id)|\(item.motionId ?? "")|\(visible)") {
            guard visible else { return }
            let previewId = item.poster ?? item.id
            let canDecodeStill = item.poster != nil || (item.isVideo != true && item.motionId != item.id)
            if image == nil, canDecodeStill {
                if let thumb = await Attachments.shared.thumbnail(previewId, pixels: 180, model: model), !Task.isCancelled {
                    image = thumb
                } else if item.isTelegram, let doc = model.stickers.telegramDoc(forSaved: item),
                          let bytes = await model.stickers.telegramStickerThumb(doc, telegram: model.telegram), !Task.isCancelled {
                    image = PlatformImage(data: bytes)
                }
            }
            if let mid = item.motionId, !reduceMotion, animation == nil {
                animation = await loadStickerAnimation(cacheKey: mid) { await Attachments.shared.data(mid, model: model) }
            }
        }
    }
}

/// Viewport-only thumbnail for a Telegram sticker pack document.
private struct TelegramStickerThumb: View {
    @Environment(AppModel.self) private var model
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    let doc: TelegramMtProtoClient.TelegramStickerDoc

    @State private var image: PlatformImage?
    @State private var animation: LottieAnimation?
    @State private var visible = false

    var body: some View {
        Group {
            if visible, let animation, !reduceMotion {
                LottieView(animation: animation)
                    .playing(loopMode: .loop)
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
            if image == nil, let bytes = await model.stickers.telegramStickerThumb(doc, telegram: model.telegram) {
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
struct OrganizeStickerSheet: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    let sticker: Stickers.FavoriteSticker

    @State private var labelText = ""
    @State private var newCollectionName = ""

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    HStack(spacing: 12) {
                        SavedStickerThumb(item: sticker)
                            .frame(width: 56, height: 56)
                            .padding(4)
                            .background(RoundedRectangle(cornerRadius: 10).fill(Theme.surface))
                        VStack(alignment: .leading, spacing: 4) {
                            Text("Search label").font(.caption).foregroundStyle(Theme.muted)
                            TextField("e.g. thumbs up, celebration", text: $labelText)
                        }
                    }
                    let isFav = Stickers.isFavorite(model.stickers.favorites, id: sticker.id, sourceId: sticker.sourceId)
                    Toggle("Favorite sticker", isOn: Binding(
                        get: { isFav },
                        set: { _ in model.stickers.toggleFavorite(sticker) }
                    ))
                }

                Section("Collections") {
                    ForEach(model.stickers.collections) { col in
                        let inCol = Stickers.isInCollection(col, stickerId: sticker.id, sourceId: sticker.sourceId)
                        Toggle(col.name, isOn: Binding(
                            get: { inCol },
                            set: { _ in model.stickers.toggleInCollection(collectionId: col.id, item: sticker) }
                        ))
                    }
                    HStack {
                        TextField("New collection name…", text: $newCollectionName)
                        Button("Add") {
                            if model.stickers.createCollection(name: newCollectionName, initial: sticker) != nil {
                                newCollectionName = ""
                            }
                        }
                        .disabled(newCollectionName.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    }
                }
            }
            .formStyle(.grouped)
            .navigationTitle("Organize sticker")
            #if os(iOS)
            .navigationBarTitleDisplayMode(.inline)
            #endif
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") {
                        model.stickers.setLabel(forKey: sticker.labelKey, label: labelText)
                        dismiss()
                    }
                }
            }
            .onAppear {
                labelText = model.stickers.labels[sticker.labelKey] ?? ""
            }
        }
        #if os(macOS)
        .frame(minWidth: 380, minHeight: 360)
        #endif
    }
}

/// Settings → Stickers management page.
struct SettingsStickersPage: View {
    @Environment(AppModel.self) private var model
    @State private var makingSticker = false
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
                LabeledContent("Favorite stickers") {
                    Text("\(model.stickers.favorites.count)").foregroundStyle(Theme.muted)
                }
            } footer: {
                Text("Favorite stickers, collections, and search labels sync automatically across all your devices.")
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
                HStack {
                    TextField("New collection name…", text: $newCollectionName)
                    Button("Create") {
                        if model.stickers.createCollection(name: newCollectionName) != nil {
                            newCollectionName = ""
                        }
                    }
                    .disabled(newCollectionName.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }
            }
        }
        .formStyle(.grouped)
        .navigationTitle("Stickers")
        .sheet(isPresented: $makingSticker) {
            StickerMakerSheet(targetVaultId: nil)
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
