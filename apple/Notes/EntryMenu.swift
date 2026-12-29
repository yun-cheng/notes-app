import NotesKit
import SwiftUI

#if os(macOS)
import AppKit
#else
import UIKit
#endif

/// An entry's context menu, matching Web and Android: fast everyday actions + quick organize (Tags, Due date, Color)
/// at the top level, secondary management actions grouped in a More submenu, and Archive / Move to Trash at the bottom.
struct EntryMenu: View {
    @Environment(AppModel.self) private var model
    @Environment(WindowState.self) private var window
    let card: Card
    var picked: Bool = false
    var onPick: (() -> Void)? = nil
    var revealHidden: () -> Void = {}

    var body: some View {
        if card.deleted {
            trashed
        } else if card.viewOnce {
            viewOnceMenu
        } else if card.isService {
            serviceMenu
        } else {
            menu
        }
    }

    @ViewBuilder
    private var viewOnceMenu: some View {
        if model.canManage(card), !card.deleted {
            Button(role: .destructive) { model.scrubAndDeleteCard(card.id) } label: { Label("Delete", systemImage: "trash") }
        }
    }

    @ViewBuilder
    private var serviceMenu: some View {
        Button { Clipboard.copy(card.displayTitle); model.say("Copied") } label: { Label("Copy", systemImage: "square.on.square") }
        if model.canManage(card) {
            Section {
                Button { model.archive([card.id], !card.archived) } label: { Label(card.archived ? "Unarchive" : "Archive", systemImage: "archivebox") }
                Button(role: .destructive) { model.trash([card.id]) } label: {
                    Label("Move to Trash", systemImage: "trash").foregroundStyle(Theme.alert)
                }
            }
        }
    }

    /// In the Trash, an entry is only restored or copied.
    @ViewBuilder
    private var trashed: some View {
        if model.canRestore(card) {
            Button {
                let id = card.id
                model.telegram.cancelDeletions(cardIds: [id])
                model.perform { try await $0.setDeleted(id, false) }
                model.say("Restored", undoable: true)
            } label: { Label("Restore", systemImage: "arrow.uturn.backward") }
        }
        Button { Clipboard.copyEntry(card, model: model) } label: { Label("Copy", systemImage: "square.on.square") }
    }

    @ViewBuilder
    private var menu: some View {
        let edit = model.canEdit(card)
        let tr = Translations.shared
        let _ = tr.revision
        let trPieces = TranslationCore.extractCardTranslationPieces(card, titleOf: model.index.titleOf)
        let spaceTrCfg = tr.configFor(card.vaultId)
        let isOwnCard = Presence.isOwnAuthor(card.author?.id, accountId: model.accountId, vault: model.vault(card.vaultId))
        let resolvedTr: ResolvedBubbleTranslation = {
            guard let trPieces else { return ResolvedBubbleTranslation(skipAutoRequest: true) }
            return TranslationCore.resolveBubbleTranslation(
                sentTranslation: card.sentTranslation,
                pieces: trPieces,
                translation: tr.savedOf(card.id),
                autoOn: spaceTrCfg.enabled,
                targetTo: spaceTrCfg.enabled ? spaceTrCfg.to : nil,
                mode: spaceTrCfg.enabled ? spaceTrCfg.mode : nil,
                skipLangs: tr.skipLangs,
                mine: isOwnCard
            )
        }()
        let isTranslated = resolvedTr.done != nil
        let setTranslationShown: (Bool) -> Void = { show in
            guard let pieces = trPieces else { return }
            let source = pieces.joined(separator: "\n")
            if let saved = tr.savedOf(card.id), saved.source == source {
                tr.show(card.id, show, manual: true)
            } else if let active = resolvedTr.done ?? resolvedTr.kept {
                tr.seedLocal(cardId: card.id, source: source, pieces: active.pieces, from: active.from, to: active.to, shown: show, auto: false, via: active.via, keep: false)
            }
        }
        let currentStack = model.index.stackOf[card.id]
        let targetStacks = (!card.isStack && !card.deleted && !model.viewOnly)
            ? model.index.live.filter { $0.isStack && !$0.archived && $0.id != currentStack && model.canEdit($0) }
            : []

        if let seenLabel = seenByLabel {
            Section {
                Button {} label: { Label(seenLabel, systemImage: "checkmark.circle") }
                    .disabled(true)
            }
        }
        // Group 1: everyday actions (+ contextual items only when relevant).
        Section {
            Button { window.openEntry = card.id } label: { Label(edit ? "Edit" : "Open", systemImage: edit ? "pencil" : "arrow.up.forward.square") }
            if !model.viewOnly && !card.archived {
                Button {
                    window.startReply(to: card)
                } label: { Label("Reply", systemImage: "arrowshape.turn.up.left") }
            }
            if !model.viewOnly && card.call == nil && model.hasForwardDestinations {
                Button {
                    window.panel = .forward([card.id])
                } label: { Label("Forward to…", systemImage: "arrowshape.turn.up.right") }
            }
            if !model.viewOnly && !card.archived && !card.template && !card.isService {
                let rems = model.entryReminders.remindersForCard(card.id)
                let active = rems.first(where: { $0.userId == model.accountId && $0.scope == "me" }) ?? rems.first
                let label = active.map { "Reminder · \(EntryReminders.formatReminderTime($0.remindAt))" } ?? "Remind…"
                Button {
                    window.panel = .remind(card.id)
                } label: { Label(label, systemImage: "bell") }
            }
            if EntryReminders.canScheduleExistingCard(card, vault: model.vault(card.vaultId), lockedVaults: model.lockedVaults, canManage: model.canManage(card), viewOnly: model.viewOnly) {
                Button {
                    window.panel = .scheduleExisting(card.id)
                } label: { Label("Schedule for later…", systemImage: "clock") }
            }
            if model.canPin(card) && !card.archived && !card.template {
                let pinning = card.pinnedAt == nil
                Button {
                    model.pin([card], pinning)
                } label: { Label(pinning ? "Pin" : "Unpin", systemImage: pinning ? "pin" : "pin.slash") }
            }
            if let onPick {
                Button(action: onPick) {
                    Label(picked ? "Unselect" : "Select", systemImage: picked ? "checkmark.circle.fill" : "checkmark.circle")
                }
            }
            if card.template && !model.viewOnly {
                Button { model.startFrom(card, window: window) } label: { Label("Use this template", systemImage: "doc.on.doc") }
            }
            if let done = resolvedTr.done {
                let from = (!done.from.isEmpty && done.from != "und") ? TranslationCore.languageName(done.from) : nil
                let engine = translationEngineLabel(done.via, deviceLabel: "Apple (on-device)")
                let detail = [from, engine].compactMap { $0 }.joined(separator: " · ")
                Button { setTranslationShown(false) } label: {
                    Label(detail.isEmpty ? "Show original" : "Show original (\(detail))", systemImage: "translate")
                }
                if edit {
                    Button {
                        let doc = Doc.fromText(done.pieces.filter { !$0.trimmingCharacters(in: .whitespaces).isEmpty }.joined(separator: "\n"))
                        model.update(card.id) { c in c.morePages = c.morePages.filter { !Doc.isBlank($0) } + [doc] }
                        model.say("Saved as page \(card.turnPages.count + 2)", undoable: true)
                    } label: {
                        Label("Save translation as page", systemImage: "doc.badge.plus")
                    }
                }
                if !spaceTrCfg.enabled {
                    Button {
                        tr.updateSpaceConfig(card.vaultId) { $0.enabled = true }
                    } label: {
                        Label("Translate whole space", systemImage: "translate")
                    }
                }
            }
            if Doc.previewLines(card.content, hidden: .mark).joined().contains(Doc.hideOpen) {
                Button(action: revealHidden) { Label("Show hidden words", systemImage: "eye") }
            }
            if let sticker = Stickers.stickerOfCard(card, vault: model.vault(card.vaultId)) {
                let isFav = Stickers.isFavorite(model.stickers.favorites, id: sticker.id, sourceId: sticker.sourceId)
                Button {
                    let added = model.stickers.toggleFavorite(sticker)
                    model.say(added ? "Added to favorite stickers" : "Removed from favorite stickers")
                } label: {
                    Label(isFav ? "Remove from favorite stickers" : "Add to favorite stickers", systemImage: isFav ? "star.slash" : "star")
                }
                Button {
                    window.panel = .organizeSticker(sticker)
                } label: {
                    Label("Organize sticker…", systemImage: "folder.badge.plus")
                }
            }
        }
        // Group 2: quick organize (Tags, Due date on todos, Color palette).
        if edit {
            Section {
                Button { window.panel = .tags(card.id) } label: { Label("Tags…", systemImage: "tag") }
                if card.type == .todo { Button { window.panel = .due(card.id) } label: { Label("Due date…", systemImage: "calendar") } }
            }
            Section("Color") {
                Picker("Color", selection: Binding(get: { card.color.map { $0.rawValue } ?? "" }, set: { setColor(CardColor(rawValue: $0)) })) {
                    Image(platform: Swatch.image(nil)).tag("")
                    ForEach(CardColor.allCases, id: \.self) { c in Image(platform: Swatch.image(c)).tag(c.rawValue).accessibilityLabel(Theme.colorName(c)) }
                }
                .pickerStyle(.palette)
                .labelsHidden()
            }
        }
        // Group 3: secondary actions tucked into a clean More submenu.
        Section {
            Menu {
                Section {
                    if edit {
                        Button {
                            let id = card.id
                            let to: CardType = card.type == .todo ? .note : .todo
                            model.perform { try await $0.retype(id, to: to) }
                        } label: { Label(card.type == .todo ? "Make it a note" : "Make it a todo", systemImage: card.type == .todo ? "doc.text" : "checkmark.square") }
                    }
                    if model.canManage(card) {
                        Button { window.panel = .vaults(card.id) } label: { Label("Spaces…", systemImage: "tray.2") }
                    }
                    if !targetStacks.isEmpty {
                        Menu {
                            ForEach(targetStacks) { target in
                                Button(target.displayTitle) {
                                    let stacks = model.index.live.filter(\.isStack)
                                    let plan = stackPlan([card.id], into: target, stacks: stacks)
                                    let group = model.repo.action()
                                    model.perform { repo in
                                        for (stackId, list) in plan {
                                            try await repo.update(stackId, group: group) { $0.stack = list }
                                        }
                                    }
                                    model.say("Added to “\(target.displayTitle)”", undoable: true)
                                }
                            }
                        } label: { Label("Add to stack", systemImage: "square.stack.3d.up") }
                    }
                    if let stack = currentStack, edit {
                        Button {
                            let id = card.id
                            model.update(stack) { $0.stack = ($0.stack ?? []).filter { $0 != id } }
                        } label: { Label("Take out of the stack", systemImage: "square.stack") }
                    }
                    if edit {
                        Button { window.panel = .place(card.id) } label: { Label(card.location == nil ? "Add location…" : "Location…", systemImage: "mappin.and.ellipse") }
                    }
                }
                if let at = model.place(of: card) {
                    LocationItems(place: at.place, cardId: card.id, photoId: at.photoId)
                }
                Section {
                    if !isTranslated, trPieces != nil {
                        if let hidden = resolvedTr.kept {
                            Button { setTranslationShown(true) } label: {
                                Label("Show in \(TranslationCore.languageName(hidden.to))", systemImage: "translate")
                            }
                        } else {
                            Button {
                                tr.translate(card, model: model, explicitTo: spaceTrCfg.enabled ? spaceTrCfg.to : nil)
                            } label: { Label("Translate", systemImage: "translate") }
                        }
                    }
                    if !spaceTrCfg.enabled, trPieces != nil {
                        Button {
                            tr.updateSpaceConfig(card.vaultId) { $0.enabled = true }
                        } label: { Label("Translate whole space", systemImage: "translate") }
                    }
                    if model.canManage(card) { Button { window.panel = .share(card.id) } label: { Label("Share…", systemImage: "square.and.arrow.up") } }
                    Button { model.copyEntryLink(card) } label: { Label("Copy link", systemImage: "link") }
                    if !card.template && card.isEntry && edit && model.isFeatureEnabled(FeatureFlags.templates) {
                        Button { model.saveAsTemplate(card) } label: { Label("Save as template", systemImage: "doc.on.doc") }
                    }
                    if model.canWrite(card) && !model.viewOnly {
                        Toggle(isOn: Binding(get: { card.viewOnly }, set: { on in model.update(card.id) { $0.viewOnly = on } })) { Label("View only", systemImage: "eye") }
                    }
                }
            } label: {
                Label("More", systemImage: "ellipsis.circle")
            }
        }
        // Group 4: lifecycle actions.
        if model.canManage(card) {
            Section {
                Button { model.archive([card.id], !card.archived) } label: { Label(card.archived ? "Unarchive" : "Archive", systemImage: "archivebox") }
                Button(role: .destructive) { model.trash([card.id]) } label: {
                    Label("Move to Trash", systemImage: "trash").foregroundStyle(Theme.alert)
                }
                if model.telegram.isConnected, model.canDeleteInTelegram(card) {
                    Button(role: .destructive) {
                        model.trash([card.id], keepInTelegram: true)
                    } label: {
                        Label("Remove here only", systemImage: "trash").foregroundStyle(Theme.alert)
                    }
                }
            }
        }
    }

    /// One entry's own preview style; what it leaves out follows the device's setting.
    private func setPreview(_ key: String, _ value: String) {
        let id = card.id
        model.perform {
            try await $0.update(id) { c in
                var preview = c.payload["preview"]?.objectValue ?? [:]
                if value.isEmpty { preview.removeValue(forKey: key) } else { preview[key] = .string(value) }
                if preview.isEmpty { c.payload.removeValue(forKey: "preview") } else { c.payload["preview"] = .object(preview) }
            }
        }
    }

    private func setColor(_ color: CardColor?) {
        model.update(card.id) { $0.color = color }
    }

    private var seenByLabel: String? {
        guard !card.isService, !card.deleted, !model.unsynced.contains(card.id),
              let vault = model.vault(card.vaultId), (vault.members ?? 1) > 1,
              Presence.isOwnAuthor(card.author?.id, accountId: model.accountId, vault: vault),
              let presence = model.presence.presence(for: vault.id), presence.shareRead else { return nil }
        let readers = Presence.seenBy(createdAt: card.createdAt, members: presence.members)
        guard !readers.isEmpty else { return nil }
        return Presence.formatSeenBy(readers)
    }
}

/// The color swatches the menus show: a filled circle in each tint, or one struck through for none, drawn as images so
/// a menu keeps their colors.
@MainActor
enum Swatch {
    private static var made: [String: PlatformImage] = [:]

    static func image(_ color: CardColor?) -> PlatformImage {
        let key = color?.rawValue ?? "none"
        if let hit = made[key] { return hit }
        let size = CGSize(width: 16, height: 16)
        func draw(_ ctx: CGContext) {
            let r = CGRect(origin: .zero, size: size).insetBy(dx: 1.5, dy: 1.5)
            if let color {
                ctx.setFillColor(PlatformColor(Theme.tint(color)).cgColor)
                ctx.fillEllipse(in: r)
            } else {
                ctx.setStrokeColor(PlatformColor.gray.cgColor)
                ctx.setLineWidth(1.5)
                ctx.strokeEllipse(in: r.insetBy(dx: 0.5, dy: 0.5))
                ctx.setStrokeColor(PlatformColor(Theme.alert).cgColor)
                ctx.move(to: CGPoint(x: r.minX + 3, y: r.maxY - 3))
                ctx.addLine(to: CGPoint(x: r.maxX - 3, y: r.minY + 3))
                ctx.strokePath()
            }
        }
        #if os(macOS)
        let image = NSImage(size: size, flipped: false) { _ in
            if let ctx = NSGraphicsContext.current?.cgContext { draw(ctx) }
            return true
        }
        image.isTemplate = false
        #else
        let image = UIGraphicsImageRenderer(size: size).image { draw($0.cgContext) }.withRenderingMode(.alwaysOriginal)
        #endif
        made[key] = image
        return image
    }
}

/// The panels an entry's menu opens into.
enum EntryPanel: Identifiable, Hashable {
    case tags(String)
    case due(String)
    case vaults(String)
    case share(String)
    case history(String)
    case place(String)
    case forward([String])
    case saveToSpace(String)
    case organizeSticker(Stickers.FavoriteSticker)
    /// `reminder` is the one to change, where an entry has two; else the person's own.
    case remind(String, reminder: String? = nil)
    case scheduleExisting(String)

    var id: String {
        switch self {
        case .tags(let i): "tags:\(i)"
        case .due(let i): "due:\(i)"
        case .vaults(let i): "vaults:\(i)"
        case .share(let i): "share:\(i)"
        case .history(let i): "history:\(i)"
        case .place(let i): "place:\(i)"
        case .forward(let ids): "forward:\(ids.joined(separator: ","))"
        case .saveToSpace(let i): "save:\(i)"
        case .organizeSticker(let s): "sticker:\(s.id)"
        case .remind(let i, let reminder): "remind:\(i):\(reminder ?? "")"
        case .scheduleExisting(let i): "schedule:\(i)"
        }
    }
}

extension AppModel {
    /// Archives or unarchives entries together, as one action to undo.
    func archive(_ ids: [String], _ on: Bool) {
        performEach(ids, say: on ? (ids.count == 1 ? "Archived" : "Archived \(ids.count) entries") : "Unarchived") { repo, id, group in
            try await repo.update(id, group: group) { $0.archived = on }
        }
    }

    /// Pins entries to the top of their vault, or unpins them, as one action to undo: those already so are left.
    /// Pinning in a shared space writes a `service: "pinned"` note in the same undo group so Undo reverts both.
    func pin(_ cards: [Card], _ on: Bool) {
        let targets = cards.filter { ($0.pinnedAt != nil) != on }
        guard !targets.isEmpty else { return }
        let now = on ? Int64(Date().timeIntervalSince1970 * 1000) : nil
        let sharedVaults = Set(vaults.filter { ($0.members ?? 1) > 1 }.map(\.id))
        let group = repo.action()
        let label = targets.count == 1 ? (on ? "Pinned" : "Unpinned") : (on ? "Pinned \(targets.count)" : "Unpinned \(targets.count)")
        let authorsByVault = Dictionary(uniqueKeysWithValues: Set(targets.map(\.vaultId)).compactMap { vid in
            author(forVault: vid).map { (vid, $0) }
        })
        perform { repo in
            for card in targets {
                try await repo.update(card.id, group: group) { $0.pinnedAt = now }
                if on && sharedVaults.contains(card.vaultId) {
                    var extra: [String: JSONValue] = [
                        "service": Card.serviceMark(.pinned),
                        "replyTo": CardReply(id: card.id, authorName: card.author?.name, preview: card.displayTitle).json,
                    ]
                    if let me = authorsByVault[card.vaultId] { extra["author"] = me.json }
                    try await repo.createNote(title: "", content: Doc.empty, vaultId: card.vaultId, extra: extra, group: group)
                }
            }
        }
        say(label, undoable: true)
    }

    /// Whether trashing `card` can also delete it in its linked Telegram chat.
    func canDeleteInTelegram(_ card: Card) -> Bool {
        TelegramMediaOut.canDeleteInTelegram(card: card, vault: vault(card.vaultId), accountId: accountId)
            && activeTelegramLink(forVault: card.vaultId) != nil
    }

    /// Whether any unlocked space can take forwarded entries.
    var hasForwardDestinations: Bool {
        !Forwarding.destinations(vaults: vaults, locked: lockedVaults).isEmpty
    }

    func trash(_ ids: [String], keepInTelegram: Bool = false) {
        guard !ids.isEmpty else { return }
        let cards = ids.compactMap { card($0) }
        let base = ids.count == 1 ? "Moved to Trash" : "Moved \(ids.count) entries to Trash"
        let eligibleForTelegram: [Card] = (!keepInTelegram && telegram.isConnected)
            ? cards.filter(canDeleteInTelegram)
            : []
        let viewOnceIds = Set(cards.filter { $0.viewOnce || $0.effectiveExpiresAt(chat: vault($0.vaultId)?.chat) != nil }.map(\.id))
        let allEphemeral = !ids.isEmpty && viewOnceIds.count == ids.count
        for id in ids { LiveLocationTracker.shared.stop(cardId: id, model: self) }
        let group = repo.action()
        perform { [weak self] repo in
            for id in ids {
                if viewOnceIds.contains(id) {
                    _ = try? await repo.update(id, auto: true, undoable: false) { c in
                        c.title = ""
                        c.content = Doc.empty
                        c.morePages = []
                        c.location = nil
                        c.liveLocation = nil
                        c.payload.removeValue(forKey: "preview")
                        c.payload.removeValue(forKey: "media")
                        c.payload.removeValue(forKey: "replyTo")
                        c.payload.removeValue(forKey: "sentTranslation")
                        c.deleted = true
                    }
                } else {
                    try await repo.setDeleted(id, true, group: group)
                }
            }
            if !viewOnceIds.isEmpty {
                try? await repo.purgeChanges(for: viewOnceIds)
            }
            if allEphemeral {
                await MainActor.run { self?.say("Deleted") }
                return
            }
            guard !eligibleForTelegram.isEmpty else { return }
            await MainActor.run {
                guard let self else { return }
                let queued = self.telegram.queueDeletions(cards: eligibleForTelegram, model: self)
                guard !queued.isEmpty else {
                    self.say(base, undoable: true)
                    return
                }
                self.toast = Toast(
                    message: "\(base) · Deleting in Telegram…",
                    undo: true,
                    action: .init(name: "Keep in Telegram") { [weak self] in
                        let kept = self?.telegram.cancelDeletions(cardIds: queued) ?? false
                        self?.say(kept ? "Kept in Telegram" : "Already deleted in Telegram")
                    },
                    onUndo: { [weak self] in
                        self?.telegram.cancelDeletions(cardIds: queued)
                    },
                    duration: Double(TelegramMediaOut.deleteGraceMs) / 1000.0
                )
            }
        }
        if !allEphemeral && eligibleForTelegram.isEmpty {
            say(base, undoable: true)
        }
    }

    /// A copy under Templates, to start new entries from; the entry stays where it is.
    func saveAsTemplate(_ card: Card) {
        let source = card
        perform { repo in
            var extra: [String: JSONValue] = ["template": true]
            if let c = source.color { extra["color"] = .string(c.rawValue) }
            try await repo.createEntry(
                todo: source.type == .todo, title: source.title, content: source.content, pages: source.turnPages, tags: source.tags, vaultId: source.vaultId,
                extra: extra)
        }
        say("Saved as a template", undoable: true)
    }

    /// A new entry from a template: its words with the date filled in and its checklists unticked.
    func startFrom(_ template: Card, window: WindowState? = nil) {
        let fields = template.fromTemplate(today: today)
        let vault = template.vaultId
        let me = author(forVault: vault)
        perform { repo in
            let tags = fields["tags"]?.arrayValue?.compactMap(\.stringValue) ?? []
            let pages = fields["pages"]?.arrayValue ?? []
            var extra: [String: JSONValue] = [:]
            if let c = fields["color"] { extra["color"] = c }
            if let p = fields["preview"] { extra["preview"] = p }
            if let me { extra["author"] = me.json }
            let card = try await repo.createEntry(
                todo: fields["type"] == "todo", title: fields["title"]?.stringValue ?? "", content: fields["content"] ?? Doc.empty, pages: pages, tags: tags,
                vaultId: vault, extra: extra)
            await MainActor.run { (window ?? self.activeWindow)?.openEntry = card.id }
        }
    }

    /// Forwards one or more live, non-service entries into `dest` as copies carrying `forwardedFrom` attribution,
    /// re-copying and sealing attachments for the destination vault under one undoable action.
    @discardableResult
    func forwardEntries(_ cards: [Card], to dest: Vault, window: WindowState? = nil) async -> [Card] {
        let targets = Forwarding.forwardableCards(cards)
        guard !targets.isEmpty else { return [] }

        let vaultNames = Dictionary(uniqueKeysWithValues: vaults.map { ($0.id, $0.name) })
        let (renamed, failed) = await copyAttachmentsForForward(targets, to: dest)
        let stripTg = dest.chat?.telegram == nil
        var batches: [String: String] = [:]
        func batchFor(_ old: String?) -> String? {
            guard let old, !old.isEmpty else { return nil }
            if let existing = batches[old] { return existing }
            let next = UUID().uuidString.lowercased()
            batches[old] = next
            return next
        }

        let me = author(forVault: dest.id)
        let group = repo.action()
        var created: [Card] = []
        do {
            for card in targets {
                let content = Forwarding.prepareDoc(card.content, renamed: renamed, stripTelegramIds: stripTg)
                let pages = card.morePages.map { Forwarding.prepareDoc($0, renamed: renamed, stripTelegramIds: stripTg) }
                let from: String? = {
                    if dest.my_alias != nil && card.forwardedFrom == nil
                        && Presence.isOwnAuthor(card.author?.id, accountId: accountId, vault: vault(card.vaultId)) {
                        return dest.my_alias
                    }
                    return Forwarding.attribution(for: card, sourceVaultName: vaultNames[card.vaultId])
                }()
                var extra: [String: JSONValue] = [:]
                if let me { extra["author"] = me.json }
                if let from { extra["forwardedFrom"] = .string(from) }
                if let color = card.color { extra["color"] = .string(color.rawValue) }
                if let preview = card.payload["preview"] { extra["preview"] = preview }
                if let location = card.location { extra["location"] = location.json }
                if card.type == .todo {
                    let saved = try await repo.createTodo(
                        title: card.title,
                        due: card.due,
                        dueTime: card.dueTime,
                        start: card.start,
                        repeat: card.`repeat`,
                        content: content,
                        pages: pages,
                        vaultId: dest.id,
                        done: card.isDone,
                        waiting: card.waiting,
                        extra: extra,
                        group: group
                    )
                    created.append(saved)
                } else {
                    if let media = card.payload["media"] { extra["media"] = media }
                    if let newBatch = batchFor(card.batch) { extra["batch"] = .string(newBatch) }
                    let saved = try await repo.createNote(
                        title: card.title,
                        content: content,
                        pages: pages,
                        vaultId: dest.id,
                        extra: extra,
                        group: group
                    )
                    created.append(saved)
                }
            }
        } catch {
            print("Forward failed: \(error)")
            Trail.shared.note("error", "Forward failed: \(Trail.plainError(error))")
            say("Couldn't forward entries.")
            return []
        }

        await caughtUp()
        if !created.isEmpty, telegram.isConnected, activeTelegramLink(forVault: dest.id) != nil {
            let newIds = created.map(\.id)
            if newIds.contains(where: { index.byId[$0] == nil }) {
                await refresh()
                await caughtUp()
            }
            telegram.syncLocalSend(cardIds: newIds, model: self)
        }
        let msg = Forwarding.summaryMessage(count: targets.count, destinationName: dest.name, failedAttachments: failed)
        let targetWindow = window ?? activeWindow
        toast = Toast(
            message: msg,
            undo: true,
            action: .init(name: "Open") { [weak self, weak targetWindow] in
                guard let self else { return }
                let locked = self.lockedVaults.contains(dest.id)
                (targetWindow ?? self.activeWindow)?.page = Page.forSpace(dest, locked: locked)
            }
        )
        return created
    }

    /// Copies every attachment held in `cards` into `dest` under fresh IDs so forwarded entries stay independent of
    /// their source vault (safe for E2EE sealing, Drive sharing, and AttachmentKeeper sweeping).
    private func copyAttachmentsForForward(_ cards: [Card], to dest: Vault) async -> (renamed: [String: String?], failed: Int) {
        var held: [String: Doc.FileInfo?] = [:]
        var photoFactsById: [String: PhotoFacts] = [:]
        for card in cards {
            for page in [card.content] + card.morePages {
                for id in Doc.photoIds(page) where held[id] == nil { held[id] = .some(nil) }
                for (id, facts) in Doc.mediaFacts(page) {
                    if photoFactsById[id] == nil { photoFactsById[id] = facts }
                    if let edited = facts.edited, held[edited] == nil { held[edited] = .some(nil) }
                }
                for file in Doc.files(page) where held[file.id] == nil { held[file.id] = file }
            }
        }
        guard !held.isEmpty else { return ([:], 0) }

        let seal = dest.isEncrypted
        let hides = Attachments.shared.hidesPlaces(dest.id, model: self, seal: seal)
        var renamed: [String: String?] = [:]
        var failed = 0

        for (id, file) in held {
            guard var raw = await Attachments.shared.data(id, model: self) else {
                failed += 1
                continue
            }
            let newId = UUID().uuidString.lowercased()
            do {
                if let file {
                    if hides, file.mime?.hasPrefix("video/") == true,
                       let clean = await Task.detached(operation: { [raw] in PlaceStrip.video(raw) }).value {
                        raw = clean.data
                    }
                    _ = try await Attachments.shared.addFile(
                        raw,
                        name: file.name,
                        mime: file.mime ?? "application/octet-stream",
                        vaultId: dest.id,
                        model: self,
                        duration: file.duration,
                        id: newId,
                        seal: seal
                    )
                } else {
                    _ = try await Attachments.shared.addPhoto(
                        raw,
                        vaultId: dest.id,
                        model: self,
                        id: newId,
                        seal: seal,
                        keepOriginal: false
                    )
                }
                renamed[id] = newId
            } catch {
                failed += 1
                continue
            }

            if file == nil, let facts = photoFactsById[id] {
                if let orig = facts.original {
                    if let origData = await Attachments.shared.data(orig.id, model: self) {
                        let clean: Data? = hides ? await Task.detached { PlaceStrip.photo(origData, strict: true)?.data }.value : origData
                        let originalNewId = Doc.originalId(newId)
                        if let clean,
                           (try? await Attachments.shared.keepRawAttachment(clean, id: originalNewId, name: orig.name, mime: orig.mime, vaultId: dest.id, model: self, seal: seal, dropAfterUpload: true)) != nil {
                            renamed[orig.id] = originalNewId
                        } else {
                            renamed[orig.id] = .some(nil)
                        }
                    } else {
                        renamed[orig.id] = .some(nil)
                    }
                }
                if let motion = facts.motion {
                    if let motData = await Attachments.shared.data(motion.id, model: self) {
                        let clean = hides ? await Task.detached { PlaceStrip.video(motData)?.data ?? motData }.value : motData
                        let motionNewId = Doc.motionId(newId)
                        if (try? await Attachments.shared.keepRawAttachment(clean, id: motionNewId, name: "live.mp4", mime: motion.mime, vaultId: dest.id, model: self, seal: seal)) != nil {
                            renamed[motion.id] = motionNewId
                        } else {
                            renamed[motion.id] = .some(nil)
                        }
                    } else {
                        renamed[motion.id] = .some(nil)
                    }
                }
            }
            if let poster = file?.poster {
                if let posterData = await Attachments.shared.data(poster, model: self) {
                    let posterNewId = Doc.posterId(newId)
                    if (try? await Attachments.shared.addPhoto(posterData, vaultId: dest.id, model: self, id: posterNewId, seal: seal, keepOriginal: false)) != nil {
                        renamed[poster] = posterNewId
                    } else {
                        renamed[poster] = .some(nil)
                    }
                } else {
                    renamed[poster] = .some(nil)
                }
            }
        }
        return (renamed, failed)
    }
}

/// The system clipboard.
enum Clipboard {
    static func copy(_ text: String) {
        #if os(macOS)
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(text, forType: .string)
        #else
        UIPasteboard.general.string = text
        #endif
    }

    /// Whether every entry is plain text alone (note with no title, formatting, lists, links, or extra pages; photos,
    /// files and voice messages count as plain since every style copies them as words). Matching web `clipboard.ts`.
    static func isPlainText(_ cards: [Card]) -> Bool {
        cards.allSatisfy { card in
            guard card.type == .note,
                  card.title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
                  card.morePages.isEmpty else { return false }
            let blocks = card.content["content"]?.arrayValue ?? []
            return blocks.allSatisfy { block in
                let type = block["type"]?.stringValue
                if type == "photo" || type == "file" { return true }
                guard type == "paragraph" else { return false }
                let children = block["content"]?.arrayValue ?? []
                return children.allSatisfy { node in
                    let nodeType = node["type"]?.stringValue
                    if nodeType == "hardBreak" { return true }
                    guard nodeType == "text" else { return false }
                    let marks = node["marks"]?.arrayValue ?? []
                    return marks.isEmpty
                }
            }
        }
    }

    /// An entry as the device's copy style says, as on the web: rich text (formatted for apps like Mail, with the
    /// Markdown beside it as its plain text, so it pastes back whole), Markdown, or just its words.
    @MainActor
    static func copyEntry(_ card: Card, model: AppModel, style: CopyStyle? = nil) {
        copyEntries([card], model: model, style: style, announce: true)
    }

    /// Several entries at once, oldest first, as the device's copy style says. Plain-text entries copy as plain words
    /// with a simple toast; formatted entries offer a 10s "Copy as" style switcher (and highlight `CopyCorner` on Mac).
    @MainActor
    static func copyEntries(_ rawCards: [Card], model: AppModel, style: CopyStyle? = nil, announce: Bool = true) {
        let cards = rawCards.filter { !$0.viewOnce }
        guard !cards.isEmpty else { return }
        let words = { cards.map { Markdown.words($0, index: model.index) }.joined(separator: "\n\n") }
        if style == nil && isPlainText(cards) {
            copy(words())
            model.setCopyOffer(nil)
            if announce {
                model.say(cards.count == 1 ? "Copied" : "Copied \(cards.count) entries")
            }
            return
        }
        let chosen = style ?? CopyStyle.chosen
        switch chosen {
        case .plain: copy(words())
        case .markdown: copy(Markdown.entries(cards, index: model.index))
        case .rich: copyRich(Markdown.entries(cards, index: model.index))
        }
        guard announce else {
            model.setCopyOffer(nil)
            return
        }
        let message = cards.count == 1 ? "Copied \(chosen.words)" : "Copied \(cards.count) entries \(chosen.words)"
        let reapply: @MainActor (CopyStyle) -> Void = { next in
            copyEntries(cards, model: model, style: next, announce: true)
        }
        model.setCopyOffer(CopyOffer(cardId: cards.first?.id, style: chosen, reapply: reapply))
        model.toast = Toast(
            message: message,
            undo: false,
            copyMenu: Toast.CopyMenu(current: chosen, pick: reapply),
            duration: 10
        )
    }

    #if os(macOS)
    /// Converts a formatted `NSAttributedString` selection from a bubble into Markdown, returning `nil` when the
    /// selection carries no inline formatting (bold, italic, monospace, strikethrough, or external link).
    static func markdownFromSelection(_ attributed: NSAttributedString) -> String? {
        guard attributed.length > 0 else { return nil }
        var out = ""
        var formatted = false
        attributed.enumerateAttributes(in: NSRange(location: 0, length: attributed.length)) { attrs, range, _ in
            var chunk = (attributed.string as NSString).substring(with: range)
            guard !chunk.isEmpty else { return }
            let linkURL = (attrs[.link] as? URL) ?? (attrs[.link] as? String).flatMap(URL.init(string:))
            let isExternalLink = linkURL.map { $0.scheme != "notes-hidden" && $0.scheme != "notes-hidden-covered" } ?? false
            let traits = (attrs[.font] as? NSFont)?.fontDescriptor.symbolicTraits ?? []
            let isStrike = (attrs[.strikethroughStyle] as? Int ?? 0) != 0
            var markers: [String] = []
            if traits.contains(.monoSpace) {
                markers = ["`"]
            } else {
                if traits.contains(.bold) { markers.append("**") }
                if traits.contains(.italic) { markers.append("*") }
                if isStrike { markers.append("~~") }
            }
            if !markers.isEmpty {
                chunk = wrapped(chunk, in: markers.joined(), closing: markers.reversed().joined())
                formatted = true
            }
            if isExternalLink {
                if let href = linkURL?.absoluteString, href != chunk {
                    chunk = "[\(chunk)](\(href))"
                }
                formatted = true
            }
            out += chunk
        }
        return formatted ? out : nil
    }

    /// Wraps `text` in Markdown markers around its words only, as `**bold **` isn't bold: leading and trailing
    /// whitespace stays outside the markers.
    private static func wrapped(_ text: String, in opening: String, closing: String) -> String {
        let core = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !core.isEmpty, let range = text.range(of: core) else { return text }
        return String(text[..<range.lowerBound]) + opening + core + closing + String(text[range.upperBound...])
    }
    #endif

    /// Words selected in an entry, as the device's copy style says, as the web's `styledWords`: plain words copy
    /// quietly; formatted selections offer the other copy styles in the toast.
    @MainActor
    static func copyWords(_ words: String, markdown: String? = nil, model: AppModel? = nil, style: CopyStyle? = nil) {
        let effectiveMarkdown = markdown ?? (PastedClip.hasMarkdownSyntax(words) ? words : nil)
        if style == nil && effectiveMarkdown == nil {
            copy(words)
            model?.setCopyOffer(nil)
            model?.say("Copied")
            return
        }
        let chosen = style ?? CopyStyle.chosen
        let md = effectiveMarkdown ?? Markdown.from(Doc.fromText(words))
        switch chosen {
        case .plain: copy(words)
        case .markdown: copy(md)
        case .rich: copyRich(md, plain: words)
        }
        guard let model else { return }
        let reapply: @MainActor (CopyStyle) -> Void = { next in
            copyWords(words, markdown: md, model: model, style: next)
        }
        model.setCopyOffer(nil)
        model.toast = Toast(
            message: "Copied \(chosen.words)",
            undo: false,
            copyMenu: Toast.CopyMenu(current: chosen, pick: reapply),
            duration: 10
        )
    }

    /// Markdown as formatted text, with the Markdown itself (or `plain`) as the plain text beside it.
    static func copyRich(_ markdown: String, plain: String? = nil) {
        let options = AttributedString.MarkdownParsingOptions(interpretedSyntax: .inlineOnlyPreservingWhitespace)
        guard let parsed = try? AttributedString(markdown: markdown, options: options) else { return copy(markdown) }
        let attributed = NSAttributedString(parsed)
        guard let rtf = try? attributed.data(from: NSRange(location: 0, length: attributed.length), documentAttributes: [.documentType: NSAttributedString.DocumentType.rtf]) else { return copy(markdown) }
        #if os(macOS)
        let board = NSPasteboard.general
        board.clearContents()
        board.declareTypes([.rtf, .string], owner: nil)
        board.setData(rtf, forType: .rtf)
        board.setString(plain ?? markdown, forType: .string)
        #else
        UIPasteboard.general.items = [["public.rtf": rtf, "public.utf8-plain-text": plain ?? markdown]]
        #endif
    }
}
