import NotesKit
import SwiftUI

/// How photos render inside text/todo bubbles, matching the persisted `photoStyle` preference and per-card override.
private enum PhotoPreviewStyle: String, Sendable {
    case large
    case thumbs
    case off

    init(raw: String) {
        self = PhotoPreviewStyle(rawValue: raw) ?? .large
    }
}

private enum StreamMediaSizing {
    static let minAspectRatio: Double = 0.3
    static let defaultAspectRatio: Double = 1.2

    static func displayAspectRatio(for alone: StreamPhotoLayout.AloneShape?) -> CGFloat {
        CGFloat(max(minAspectRatio, alone?.ratio ?? defaultAspectRatio))
    }
}

/// One entry in the journal, as the web app's bubble: a note's title and text or a todo's checkbox and title, its tags
/// with a todo's dates on their right, and a bottom row of its reactions on the left and its badges, page, More or
/// Less, vault and time on the right. Its pages turn with the arrows along its sides. A double-click (a tap on a phone)
/// opens it; a right-click opens its menu. Its photos, files and links render inside the bubble. On a phone a long
/// press picks it, as the web's.
struct BubbleView: View {
    @Environment(AppModel.self) private var model
    @Environment(WindowState.self) private var window
    @Environment(\.scheduledBubble) private var sched
    @AppStorage("photoStyle") private var devicePhotoStyle = PhotoPreviewStyle.thumbs.rawValue
    #if os(iOS)
    @Environment(\.horizontalSizeClass) private var sizeClass
    #endif
    let card: Card
    var fullWidth = false
    var compact = false
    var hideWaiting = false
    var mine = false
    var grouped = false
    var hideSender = false
    var chatRoom = false
    var highlighted = false
    var picked = false
    var onPick: () -> Void = {}
    /// A Shift-click: picks every entry from the last picked to this one; without it, Shift-click picks this one alone.
    var onPickRange: (() -> Void)?
    var picking = false
    /// Every entry picked with it, for the menu of several, as the web's; and how to stop picking.
    var selection: [String] = []
    var stopPicking: () -> Void = {}
    @State private var page = 0
    @State private var unfolded = false
    @State private var revealed = false
    @State private var hovering = false

    static let defaultFoldLines = 6
    private static let compactFoldLines = 2
    private var foldLineLimit: Int { compact ? Self.compactFoldLines : Self.defaultFoldLines }

    var body: some View {
        if card.viewOnce {
            ViewOnceBubbleView(
                card: card,
                mine: mine,
                picked: picked,
                picking: picking,
                highlighted: highlighted,
                onPick: onPick
            )
            .frame(maxWidth: .infinity, alignment: mine ? .trailing : .leading)
        } else {
            standardBubbleBody
        }
    }

    @ViewBuilder
    private var standardBubbleBody: some View {
        let pages = BubbleMemo.value(model, card, "pages") { [card.content] + card.turnPages }
        let shown = min(page, pages.count - 1)
        let doc = pages[shown]
        let lineCount = BubbleMemo.value(model, card, "lineCount\(shown)") { Doc.previewLines(doc).count }
        let long = lineCount > foldLineLimit
        let fold = BubbleFold(long: long, unfolded: $unfolded)
        let media = BubbleMemo.value(model, card, "media\(shown)") { Doc.media(doc) }
        let allFiles = BubbleMemo.value(model, card, "files\(shown)") { Doc.files(doc).filter { !$0.isVideo } }
        let voices = allFiles.filter(\.isAudio)
        let files = allFiles.filter { !$0.isAudio }
        let photoStyle = PhotoPreviewStyle(raw: card.payload["preview"]?["photos"]?.stringValue ?? devicePhotoStyle)
        let facts: [String: PhotoFacts] = (!media.isEmpty && photoStyle != .off)
            ? BubbleMemo.value(model, card, "facts\(shown)") { Doc.mediaFacts(doc) }
            : [:]
        let hasTopPhotos = card.type != .todo && !media.isEmpty && photoStyle != .off
        #if os(iOS)
        let widthFraction: CGFloat = sizeClass == .compact ? (chatRoom ? 0.86 : 1) : 0.85
        #else
        let widthFraction: CGFloat = 0.85
        #endif
        let shape = BubbleLook.shape(mine: mine, groupedBefore: grouped)
        let tr = Translations.shared
        let _ = tr.revision
        let trPieces: [String]? = page == 0
            ? BubbleMemo.value(model, card, "trPieces") { TranslationCore.extractCardTranslationPieces(card, titleOf: model.index.titleOf) }
            : nil
        let spaceTrCfg = tr.configFor(card.vaultId)
        let savedTr = tr.savedOf(card.id)
        let workingTr = tr.isWorking(card.id)
        let onDeviceTr = tr.onDeviceStateOf(card.id)
        let resolvedTr: ResolvedBubbleTranslation = {
            guard sched == nil, page == 0, let trPieces else { return ResolvedBubbleTranslation(skipAutoRequest: true) }
            return TranslationCore.resolveBubbleTranslation(
                sentTranslation: card.sentTranslation,
                pieces: trPieces,
                translation: savedTr,
                autoOn: spaceTrCfg.enabled,
                targetTo: spaceTrCfg.enabled ? spaceTrCfg.to : nil,
                mode: spaceTrCfg.enabled ? spaceTrCfg.mode : nil,
                skipLangs: tr.skipLangs,
                mine: mine
            )
        }()
        let hasTrMark = page == 0 && (workingTr || onDeviceTr != nil || resolvedTr.done != nil || resolvedTr.kept != nil)
        let translateMarkView: AnyView? = hasTrMark ? AnyView(
            BubbleTranslateMark(card: card, trPieces: trPieces, resolved: resolvedTr, working: workingTr, onDeviceState: onDeviceTr, spaceConfig: spaceTrCfg)
        ) : nil
        let autoTrTaskId = "\(card.id):\(card.updatedAt):\(page):\(spaceTrCfg.enabled):\(spaceTrCfg.to):\(tr.skipLangs.joined(separator: ",")):\(resolvedTr.skipAutoRequest)"

        MaxWidth(fraction: fullWidth ? 1 : widthFraction) {
            BubbleColumn(spacing: 0, fillProposal: fullWidth) {
                if hasTopPhotos {
                    BubbleHeader(card: card, mine: mine, grouped: grouped, hideSender: hideSender, padded: true)
                    BubbleEmbeddedMedia(card: card, media: media, facts: facts, edgeToEdge: true, thumbs: photoStyle == .thumbs, picking: picking, onPick: onPick)
                }
                BubbleColumn(spacing: 2, fillProposal: hasTopPhotos || fullWidth) {
                    if !hasTopPhotos {
                        BubbleHeader(card: card, mine: mine, grouped: grouped, hideSender: hideSender)
                    }
                    if let call = card.call {
                        CallBubbleView(card: card, call: call, mine: mine)
                    } else {
                        if let tg = card.telegram, let coming = tg.coming {
                            ComingMediaPreview(tg: tg, coming: coming)
                                .padding(.bottom, 4)
                        }
                        textBody(doc: doc, shown: shown, resolvedTr: resolvedTr)
                        inlineMedia(media: media, facts: facts, style: photoStyle)
                        attachments(voices: voices, files: files)
                        if shown == 0, let live = card.liveLocation, let loc = card.location {
                            LiveLocationBubbleView(card: card, location: loc, live: live)
                                .padding(.top, 4)
                        }
                    }
                    if page == 0 && card.feed?.isPttArticle == true {
                        PttBubbleCommentsToggle(card: card)
                    }
                    BubbleTags(card: card, hideWaiting: hideWaiting)
                    BubbleMeta(
                        card: card,
                        page: page,
                        pages: pages.count,
                        fold: fold,
                        translateMark: translateMarkView,
                        compact: compact,
                        hideWaiting: hideWaiting
                    )
                }
                .entryBodyFont()
                .padding(.leading, pages.count > 1 ? (card.type == .todo ? 22 : 24) : 12)
                .padding(.trailing, pages.count > 1 ? 24 : 12)
                .padding(.top, hasTopPhotos ? 6 : 7)
                .padding(.bottom, 5)
            }
            .modifier(BubbleLook(color: card.color, mine: mine, picked: picked, highlighted: highlighted, hovering: hovering, clips: hasTopPhotos, groupedBefore: grouped))
            .overlay { if pages.count > 1 { PageEdges(page: $page, count: pages.count, shown: hovering) } }
            .overlay(alignment: mine ? .topLeading : .topTrailing) {
                #if os(macOS)
                if sched == nil && !picking && (hovering || model.copyOffer?.cardId == card.id) {
                    CopyCorner(card: card)
                        .offset(x: mine ? -30 : 30)
                }
                #endif
            }
            .contentShape(shape)
            #if os(macOS)
            // Its words take the mouse to be selectable (`BubbleWords`), and leave it to these clicks while picking.
            .environment(\.bubbleClicks, BubbleClicks(card: card, picking: picking, isScheduled: sched != nil))
            #endif
            .modifier(BubbleInteraction(
                card: card,
                picked: picked,
                picking: picking,
                selection: selection,
                onPick: onPick,
                onPickRange: onPickRange,
                stopPicking: stopPicking,
                opensEntry: true,
                revealHidden: { revealed.toggle() },
                onHover: { hovering = $0 }
            ))
        }
        .frame(maxWidth: .infinity, alignment: mine ? .trailing : .leading)
        .onChange(of: window.turnPage?.n) {
            guard let turn = window.turnPage, turn.id == card.id, pages.count > 1 else { return }
            withAnimation(.easeOut(duration: 0.2)) { page = (page + turn.by + pages.count) % pages.count }
        }
        .task(id: autoTrTaskId) {
            if sched == nil && page == 0 && spaceTrCfg.enabled && !resolvedTr.skipAutoRequest, let pieces = trPieces {
                Translations.shared.requestAutoTranslate(card: card, pieces: pieces, model: model)
            }
        }
        .accessibilityElement(children: .combine)
        // Opening is what pressing it does, as on the web; ticking a todo is one of its named actions.
        .accessibilityAction {
            if let sched { sched.onEdit() } else { window.openEntry = card.id }
        }
        .accessibilityAction(named: card.isDone ? "Mark not done" : "Mark done") {
            if let sched { sched.onToggleTodo?() }
            else if card.type == .todo, model.canEdit(card) { model.setDone(card, !card.isDone) }
        }
    }

    @ViewBuilder
    private func textBody(doc: JSONValue, shown: Int, resolvedTr: ResolvedBubbleTranslation) -> some View {
        if page == 0, let translated = resolvedTr.done, !resolvedTr.bilingual {
            HStack(alignment: .top, spacing: 6) {
                if card.type == .todo { TodoCheck(card: card) }
                VStack(alignment: .leading, spacing: 2) {
                    if let title = translated.pieces.first?.trimmingCharacters(in: .whitespacesAndNewlines), !title.isEmpty {
                        Text(title).fontWeight(.semibold)
                    }
                    let bodyText = translated.pieces.dropFirst().joined(separator: "\n")
                    if !bodyText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                        Text(bodyText)
                            .lineLimit((!unfolded && compact) ? foldLineLimit : nil)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
            }
        } else {
            if card.type == .todo {
                todoBody(doc: doc, shown: shown)
            } else {
                noteBody(doc: doc, shown: shown)
            }
            if page == 0, let translated = resolvedTr.done, resolvedTr.bilingual {
                BilingualBlock(pieces: translated.pieces, maxLines: (!unfolded && compact) ? foldLineLimit : nil)
            }
        }
    }

    private func todoBody(doc: JSONValue, shown: Int) -> some View {
        HStack(alignment: .top, spacing: 6) {
            TodoCheck(card: card)
            VStack(alignment: .leading, spacing: 2) {
                Text(card.title)
                    .foregroundStyle(card.isDone ? Theme.muted : Theme.text)
                    .strikethrough(card.isDone, color: Theme.muted)
                if !BubbleMemo.value(model, card, "blank\(shown)", { Doc.isBlank(doc) }) || page > 0 {
                    BubbleText(doc: doc, folded: !unfolded, maxLines: foldLineLimit, revealed: revealed, memo: (card, shown), clampVisual: compact)
                }
            }
        }
    }

    @ViewBuilder
    private func noteBody(doc: JSONValue, shown: Int) -> some View {
        if card.isStack, page == 0 {
            let heading = card.title.trimmingCharacters(in: .whitespaces)
            let blank = BubbleMemo.value(model, card, "blank\(shown)") { Doc.isBlank(doc) }
            if !heading.isEmpty || blank {
                HStack(spacing: 6) {
                    Image(systemName: "square.stack").foregroundStyle(Theme.accent).scaledFont(13)
                    Text(heading.isEmpty ? "Stack" : heading).fontWeight(.semibold)
                }
            }
        } else if !card.title.trimmingCharacters(in: .whitespaces).isEmpty, page == 0 {
            Text(card.title).fontWeight(.semibold)
        }
        if !BubbleMemo.value(model, card, "textEmpty\(shown)", { Doc.previewParts(doc).isEmpty }) {
            BubbleText(doc: doc, folded: !unfolded, maxLines: foldLineLimit, revealed: revealed, memo: (card, shown), clampVisual: compact)
        }
        if card.isStack && !window.openStacks.contains(card.id) {
            StackPreview(stack: card)
        }
    }

    @ViewBuilder
    private func inlineMedia(media: [Doc.Media], facts: [String: PhotoFacts], style: PhotoPreviewStyle) -> some View {
        if card.type == .todo && !media.isEmpty && style != .off {
            BubbleEmbeddedMedia(
                card: card, media: media, facts: facts, edgeToEdge: false,
                thumbs: style == .thumbs, picking: picking, onPick: onPick
            )
            .padding(.top, 4)
        }
        if !media.isEmpty && style == .off {
            MediaCountButton(card: card, media: media).padding(.top, 4)
        }
    }

    @ViewBuilder
    private func attachments(voices: [Doc.FileInfo], files: [Doc.FileInfo]) -> some View {
        if !voices.isEmpty || !files.isEmpty || (page == 0 && BubbleLinks.has(card, model: model)) {
            VStack(alignment: .leading, spacing: 4) {
                ForEach(voices) { file in VoicePlayer(file: file, vaultId: card.vaultId, card: card, embedded: true) }
                ForEach(files) { file in FileChip(file: file, vaultId: card.vaultId) }
                if page == 0 { BubbleLinks(card: card, embedded: true) }
            }
            .padding(.top, 4)
        }
    }
}

/// "3 photos", in place of the photos themselves where they aren't shown.
private struct MediaCountButton: View {
    @Environment(WindowState.self) private var window
    let card: Card
    let media: [Doc.Media]

    var body: some View {
        Button {
            window.viewer = ViewerRequest(media: media, start: media[0].id, vaultId: card.vaultId)
        } label: {
            let allVideos = media.allSatisfy { if case .video = $0 { true } else { false } }
            Label(EntryAttachments.mediaCount(media), systemImage: allVideos ? "video" : "photo")
                .font(.footnote).foregroundStyle(Theme.muted)
                .padding(.horizontal, 10).padding(.vertical, 4)
                .background(Capsule().fill(Theme.sunken))
        }
        .buttonStyle(.plain)
    }
}

/// An entry's own photos and videos outside a bubble, as on a feed post whose photos were saved to Drive.
struct EntryPhotos: View {
    @AppStorage("photoStyle") private var devicePhotoStyle = PhotoPreviewStyle.thumbs.rawValue
    let card: Card

    var body: some View {
        let media = Doc.media(card.content)
        let style = PhotoPreviewStyle(raw: card.payload["preview"]?["photos"]?.stringValue ?? devicePhotoStyle)
        if !media.isEmpty, style == .off {
            MediaCountButton(card: card, media: media)
        } else if !media.isEmpty {
            BubbleEmbeddedMedia(
                card: card, media: media, facts: Doc.mediaFacts(card.content), edgeToEdge: false, thumbs: style == .thumbs, picking: false, onPick: {}
            )
        }
    }
}

private struct BubbleEmbeddedMedia: View {
    @Environment(WindowState.self) private var window
    @Environment(\.scheduledBubble) private var sched
    let card: Card
    let media: [Doc.Media]
    let facts: [String: PhotoFacts]
    let edgeToEdge: Bool
    let thumbs: Bool
    let picking: Bool
    let onPick: () -> Void
    private static let maxShown = 6

    var body: some View {
        let visible = Array(media.prefix(Self.maxShown))
        let extra = max(0, media.count - Self.maxShown)
        let maxW: CGFloat = thumbs ? 260 : CGFloat(StreamPhotoLayout.mostWide)
        let entryMap = Dictionary(media.map { ($0.id, (card.id, Stream.entryDay(card))) }, uniquingKeysWith: { first, _ in first })
        if visible.count == 1, let m = visible.first {
            let itemFacts = facts[m.id]
            let alone = StreamPhotoLayout.aloneShape(PhotoShapes.ratio(for: m, facts: itemFacts))
            let ratio = StreamMediaSizing.displayAspectRatio(for: alone)
            let w = min(maxW, CGFloat(alone.width))
            ShapedFill(media: m, facts: itemFacts, vaultId: card.vaultId, cornerRadius: edgeToEdge ? 0 : 10)
                .aspectRatio(ratio, contentMode: .fit)
                .frame(maxWidth: w, maxHeight: CGFloat(StreamPhotoLayout.mostTall))
                .clipped()
                .contentShape(Rectangle())
                .onMediaTap(picking: picking, onPick: onPick) {
                    if let sched {
                        sched.onEdit()
                    } else {
                        window.viewer = ViewerRequest(media: media, start: m.id, vaultId: card.vaultId, entries: entryMap)
                    }
                }
                .spokenButton(m.spokenName(itemFacts))
                .contextMenu {
                    if let sched {
                        ScheduledEntryMenu(item: sched.item, card: card, readOnly: sched.readOnly, busy: sched.busy, onEdit: sched.onEdit, onReschedule: sched.onReschedule, onSendNow: sched.onSendNow, onCancel: sched.onCancel, onSaveCard: sched.onSaveCard)
                    } else {
                        PhotoMenu(id: m.id, card: card)
                        PublicLinkMenu(id: m.id, vaultId: card.vaultId)
                    }
                }
        } else if visible.count > 1 {
            let tiles: [StreamAlbumGrid.Tile] = visible.map { m in
                StreamAlbumGrid.Tile(id: m.id, media: m, facts: facts[m.id], vaultId: card.vaultId, card: card, selected: false)
            }
            StreamAlbumGrid(
                tiles: tiles,
                extraCount: extra,
                maxWidth: maxW,
                onTap: { tile in
                    if picking { onPick() }
                    else { window.viewer = ViewerRequest(media: media, start: tile.media.id, vaultId: card.vaultId, entries: entryMap) }
                },
                onPick: { _ in onPick() }
            )
            .clipShape(RoundedRectangle(cornerRadius: edgeToEdge ? 0 : 10))
        }
    }
}

extension PhotoShapes {
    /// Best known aspect ratio (`width / height`) for a photo or video: cached learned shape first, then EXIF/video metadata.
    static func ratio(for media: Doc.Media, facts: PhotoFacts?) -> Double? {
        if let r = shared.ratios[media.id], r > 0 { return r }
        if let w = facts?.width, let h = facts?.height, h > 0 { return Double(w) / Double(h) }
        if case .video(let f) = media, let w = f.width, let h = f.height, h > 0 { return w / h }
        return nil
    }
}

private extension View {
    func onMediaTap(picking: Bool, onPick: @escaping () -> Void, open: @escaping () -> Void) -> some View {
        onTapGesture {
            #if os(macOS)
            if picking || PickKeys.adding { onPick(); return }
            #else
            if picking { onPick(); return }
            #endif
            open()
        }
    }
}

/// Sender, forwarded label, and quoted reply header, matching the web's `BubbleTop`.
private struct BubbleHeader: View {
    @Environment(AppModel.self) private var model
    let card: Card
    let mine: Bool
    let grouped: Bool
    let hideSender: Bool
    var padded = false
    var replyMaxWidth: CGFloat? = nil

    private var showSender: Bool {
        !mine && !grouped && !hideSender && card.author != nil && card.author?.id != model.accountId
    }

    private var hasAny: Bool {
        showSender || card.feed != nil || card.forwardedFrom != nil || card.replyTo != nil
    }

    @ViewBuilder
    private var rows: some View {
        if showSender, let author = card.author { SenderHeaderView(author: author) }
        if let feed = card.feed { FeedSourceHeaderView(feed: feed) }
        if let fwd = card.forwardedFrom { ForwardedHeaderView(from: fwd) }
        if let reply = card.replyTo {
            if let maxW = replyMaxWidth {
                ReplyQuoteView(reply: reply).frame(maxWidth: maxW)
            } else {
                ReplyQuoteView(reply: reply)
            }
        }
    }

    var body: some View {
        if hasAny {
            if padded {
                VStack(alignment: .leading, spacing: 2) { rows }
                    .padding(.horizontal, 12).padding(.top, 7).padding(.bottom, 4)
            } else {
                rows
            }
        }
    }
}

#if os(macOS)
private struct MacOpenOnDoubleTap: ViewModifier {
    let enabled: Bool
    let picking: Bool
    let open: () -> Void

    @ViewBuilder
    func body(content: Content) -> some View {
        if enabled {
            content.onTapGesture(count: 2) { if !picking && PickKeys.none { open() } }
        } else {
            content
        }
    }
}

private struct MacHover: ViewModifier {
    let onHover: ((Bool) -> Void)?

    @ViewBuilder
    func body(content: Content) -> some View {
        if let onHover {
            content.onHover(perform: onHover)
        } else {
            content
        }
    }
}
#endif

private struct BubbleInteraction<ExtraMenu: View>: ViewModifier {
    @Environment(WindowState.self) private var window
    @Environment(\.scheduledBubble) private var sched
    let card: Card
    let picked: Bool
    let picking: Bool
    let selection: [String]
    let onPick: () -> Void
    var onPickRange: (() -> Void)? = nil
    let stopPicking: () -> Void
    var opensEntry = false
    var revealHidden: () -> Void = {}
    var onHover: ((Bool) -> Void)? = nil
    @ViewBuilder let extraMenu: () -> ExtraMenu

    @ViewBuilder
    func body(content: Content) -> some View {
        if let sched {
            #if os(macOS)
            content
                .modifier(MacOpenOnDoubleTap(enabled: !sched.locked && !sched.readOnly, picking: false) { sched.onEdit() })
                .modifier(MacHover(onHover: onHover))
                .contextMenu {
                    ScheduledEntryMenu(
                        item: sched.item,
                        card: card,
                        readOnly: sched.readOnly,
                        busy: sched.busy,
                        onEdit: sched.onEdit,
                        onReschedule: sched.onReschedule,
                        onSendNow: sched.onSendNow,
                        onCancel: sched.onCancel,
                        onSaveCard: sched.onSaveCard
                    )
                }
            #else
            content
                .onTapGesture { if !sched.locked && !sched.readOnly { sched.onEdit() } }
                .contextMenu {
                    ScheduledEntryMenu(
                        item: sched.item,
                        card: card,
                        readOnly: sched.readOnly,
                        busy: sched.busy,
                        onEdit: sched.onEdit,
                        onReschedule: sched.onReschedule,
                        onSendNow: sched.onSendNow,
                        onCancel: sched.onCancel,
                        onSaveCard: sched.onSaveCard
                    )
                }
            #endif
        } else {
        let placed = content
            // Where the bubble is, so a drag that starts on it doesn't pick with a box (`BoxPick`).
            .streamPlace(card.id, part: "bubble")
        #if os(macOS)
        let interactive = placed
            .modifier(MacOpenOnDoubleTap(enabled: opensEntry, picking: picking) { window.openEntry = card.id })
            .onTapGesture { if picking { onPick() } }
            // Bind Cmd/Shift to high-priority gestures: a plain tap waits for double-click, by when modifiers may be up.
            .highPriorityGesture(TapGesture().modifiers(.command).onEnded { onPick() })
            .highPriorityGesture(TapGesture().modifiers(.shift).onEnded { (onPickRange ?? onPick)() })
            .modifier(MacHover(onHover: onHover))
        Group {
            if opensEntry || picking {
                interactive
                    .accessibilityAction(named: picking ? (picked ? "Unselect" : "Select") : "Open entry") {
                        if picking { onPick() } else { window.openEntry = card.id }
                    }
            } else {
                interactive
            }
        }
            .contextMenu {
                if picked && selection.count > 1 {
                    SeveralMenu(ids: selection, stop: stopPicking)
                } else {
                    EntryMenu(card: card, picked: picked, onPick: onPick, revealHidden: revealHidden)
                    extraMenu()
                }
            }
        #else
        if opensEntry {
            placed
                // A tap opens it on a phone, with no wait for a second tap.
                .onTapGesture { if picking { onPick() } else { window.openEntry = card.id } }
                .modifier(PickOnCommandClick(onPick: onPick))
                .accessibilityAction(named: picking ? (picked ? "Unselect" : "Select") : "Open entry") {
                    if picking { onPick() } else { window.openEntry = card.id }
                }
        } else {
            placed
                .contextMenu {
                    EntryMenu(card: card, picked: picked, onPick: onPick, revealHidden: revealHidden)
                    extraMenu()
                }
        }
        #endif
        }
    }
}

private extension BubbleInteraction where ExtraMenu == EmptyView {
    init(
        card: Card, picked: Bool, picking: Bool, selection: [String],
        onPick: @escaping () -> Void, onPickRange: (() -> Void)? = nil, stopPicking: @escaping () -> Void,
        opensEntry: Bool = false, revealHidden: @escaping () -> Void = {}, onHover: ((Bool) -> Void)? = nil
    ) {
        self.init(
            card: card, picked: picked, picking: picking, selection: selection,
            onPick: onPick, onPickRange: onPickRange, stopPicking: stopPicking,
            opensEntry: opensEntry, revealHidden: revealHidden, onHover: onHover,
            extraMenu: { EmptyView() }
        )
    }
}

private struct ForwardedHeaderView: View {
    let from: String

    var body: some View {
        HStack(spacing: 4) {
            Image(systemName: "arrowshape.turn.up.right.fill")
                .scaledFont(10)
            Text("Forwarded from \(from)")
                .scaledFont(11, weight: .medium)
                .lineLimit(1)
        }
        .foregroundStyle(Theme.muted)
        .padding(.bottom, 1)
    }
}

/// A bubble's shape, with its tail on its sender's side and tight inner corners inside a 5-minute grouped run.
struct BubbleLook: ViewModifier {
    @Environment(\.scheduledBubble) private var sched
    let color: CardColor?
    let mine: Bool
    let picked: Bool
    let highlighted: Bool
    let hovering: Bool
    /// Photos fill it to its edges, so they're cut to its shape.
    var clips = false
    var groupedBefore = false

    static func shape(mine: Bool, groupedBefore: Bool = false) -> UnevenRoundedRectangle {
        let topLeading: CGFloat = (!mine && groupedBefore) ? 4 : 16
        let topTrailing: CGFloat = (mine && groupedBefore) ? 4 : 16
        let bottomLeading: CGFloat = !mine ? 4 : 16
        let bottomTrailing: CGFloat = mine ? 4 : 16
        return UnevenRoundedRectangle(
            topLeadingRadius: topLeading,
            bottomLeadingRadius: bottomLeading,
            bottomTrailingRadius: bottomTrailing,
            topTrailingRadius: topTrailing
        )
    }

    func body(content: Content) -> some View {
        let shape = Self.shape(mine: mine, groupedBefore: groupedBefore)
        Group {
            if clips { content.background(shape.fill(background)).clipShape(shape) } else { content.background(shape.fill(background)) }
        }
        .overlay {
            if sched != nil {
                shape.stroke(Theme.accent.opacity(0.48), style: StrokeStyle(lineWidth: 1.2, dash: [6, 4]))
            } else {
                shape.stroke(stroke, lineWidth: picked || highlighted ? 2 : 1)
            }
        }
    }

    private var background: Color {
        if picked { return Theme.accentSoft }
        if let color { return Theme.tint(color).opacity(0.16) }
        return mine ? Theme.accent.opacity(0.10) : Theme.surface
    }

    private var stroke: Color {
        if picked || highlighted { return Theme.accent }
        if let color { return Theme.tint(color).opacity(0.5) }
        if mine { return Theme.accent.opacity(hovering ? 0.55 : 0.28) }
        return hovering ? Theme.muted : Theme.line
    }
}

/// A pure photo, video, voice, or file entry in the stream (whole photos, round videos, looping GIFs, and frameless stickers).
struct MediaBubbleView: View {
    @Environment(AppModel.self) private var model
    @Environment(WindowState.self) private var window
    @Environment(\.scheduledBubble) private var sched
    let card: Card
    var mine = false
    var grouped = false
    var hideSender = false
    var chatRoom = false
    var highlighted = false
    var picked = false
    var onPick: () -> Void = {}
    var onPickRange: (() -> Void)?
    var picking = false
    var selection: [String] = []
    var stopPicking: () -> Void = {}
    @State private var unfolded = false
    @State private var hovering = false

    private static let roundVideoSize: CGFloat = 220
    private static let nonVisualBubbleWidth: CGFloat = 380

    var body: some View {
        let kind = MediaEntry.mediaKind(of: card) ?? "file"
        let caption = MediaEntry.mediaCaption(card)
        let media = Doc.media(card.content)
        let files = Doc.files(card.content)
        let firstMedia = media.first
        let firstFacts = firstMedia.flatMap { Doc.mediaFacts(in: card, id: $0.id) }
        let look = firstFacts?.look

        if look == .sticker, let media = firstMedia, case .photo(let photoId) = media {
            stickerBubble(media: media, photoId: photoId, facts: firstFacts)
        } else if look == .round, let media = firstMedia, case .video(let videoFile) = media {
            roundVideoBubble(media: media, videoFile: videoFile)
        } else {
            framedMediaBubble(
                kind: kind,
                caption: caption,
                firstMedia: firstMedia,
                firstFacts: firstFacts,
                look: look,
                firstFile: files.first
            )
        }
    }

    @ViewBuilder
    private func stickerBubble(media: Doc.Media, photoId: String, facts: PhotoFacts?) -> some View {
        framelessBubble(media: media, name: MediaLook.sticker.displayName, showPhotoMenu: false) {
            StickerMediaView(photoId: photoId, facts: facts)
                .padding(picked || highlighted ? 4 : 0)
                .overlay {
                    if picked || highlighted {
                        RoundedRectangle(cornerRadius: 12).stroke(Theme.accent, lineWidth: 2)
                    }
                }
                .contentShape(Rectangle())
        }
    }

    @ViewBuilder
    private func roundVideoBubble(media: Doc.Media, videoFile: Doc.FileInfo) -> some View {
        framelessBubble(media: media, name: MediaLook.round.displayName, showPhotoMenu: true) {
            LoopingMutedVideoView(file: videoFile)
                .frame(width: Self.roundVideoSize, height: Self.roundVideoSize)
                .clipShape(Circle())
                .overlay(Circle().stroke(picked || highlighted ? Theme.accent : Theme.line, lineWidth: picked || highlighted ? 3 : 1))
                .overlay(alignment: .bottomTrailing) {
                    if let duration = videoFile.duration {
                        VideoMark(duration: duration)
                            .padding(10)
                    }
                }
                .contentShape(Circle())
        }
    }

    @ViewBuilder
    private func framedMediaBubble(
        kind: String,
        caption: String,
        firstMedia: Doc.Media?,
        firstFacts: PhotoFacts?,
        look: MediaLook?,
        firstFile: Doc.FileInfo?
    ) -> some View {
        let fold = BubbleFold(long: false, unfolded: $unfolded)
        let alone = firstMedia.map { StreamPhotoLayout.aloneShape(PhotoShapes.ratio(for: $0, facts: firstFacts)) }
        let targetWidth: CGFloat = (kind == "photo" || kind == "video")
            ? CGFloat(alone?.width ?? StreamPhotoLayout.mostWide)
            : Self.nonVisualBubbleWidth

        let tr = Translations.shared
        let _ = tr.revision
        let trPieces: [String]? = !caption.isEmpty
            ? TranslationCore.extractCardTranslationPieces(card, titleOf: model.index.titleOf)
            : nil
        let spaceTrCfg = tr.configFor(card.vaultId)
        let savedTr = tr.savedOf(card.id)
        let workingTr = tr.isWorking(card.id)
        let onDeviceTr = tr.onDeviceStateOf(card.id)
        let resolvedTr: ResolvedBubbleTranslation = {
            guard let trPieces else { return ResolvedBubbleTranslation(skipAutoRequest: true) }
            return TranslationCore.resolveBubbleTranslation(
                sentTranslation: card.sentTranslation,
                pieces: trPieces,
                translation: savedTr,
                autoOn: spaceTrCfg.enabled,
                targetTo: spaceTrCfg.enabled ? spaceTrCfg.to : nil,
                mode: spaceTrCfg.enabled ? spaceTrCfg.mode : nil,
                skipLangs: tr.skipLangs,
                mine: mine
            )
        }()
        let hasCapTrMark = !caption.isEmpty && (workingTr || onDeviceTr != nil || resolvedTr.done != nil || resolvedTr.kept != nil)
        let capTrMarkView: AnyView? = hasCapTrMark ? AnyView(
            BubbleTranslateMark(card: card, trPieces: trPieces, resolved: resolvedTr, working: workingTr, onDeviceState: onDeviceTr, spaceConfig: spaceTrCfg)
        ) : nil
        let capAutoTaskId = "\(card.id):\(card.updatedAt):\(spaceTrCfg.enabled):\(spaceTrCfg.to):\(tr.skipLangs.joined(separator: ",")):\(resolvedTr.skipAutoRequest)"

        VStack(alignment: .leading, spacing: 0) {
            BubbleHeader(card: card, mine: mine, grouped: grouped, hideSender: hideSender, padded: true)
            framedMediaContent(
                kind: kind,
                firstMedia: firstMedia,
                firstFacts: firstFacts,
                look: look,
                alone: alone,
                targetWidth: targetWidth,
                firstFile: firstFile
            )
            VStack(alignment: .leading, spacing: 2) {
                if !caption.isEmpty {
                    if let translated = resolvedTr.done, !resolvedTr.bilingual {
                        let trCap = translated.pieces.filter { !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }.joined(separator: "\n")
                        Text(trCap.isEmpty ? caption : trCap).entryBodyFont().foregroundStyle(Theme.text)
                    } else {
                        Text(caption).entryBodyFont().foregroundStyle(Theme.text)
                        if let translated = resolvedTr.done, resolvedTr.bilingual {
                            BilingualBlock(pieces: translated.pieces)
                        }
                    }
                }
                BubbleTags(card: card)
                BubbleMeta(card: card, page: 0, pages: 1, fold: fold, translateMark: capTrMarkView)
            }
            .padding(.horizontal, 12).padding(.top, caption.isEmpty ? 4 : 6).padding(.bottom, 6)
        }
        .task(id: capAutoTaskId) {
            if sched == nil && spaceTrCfg.enabled && !resolvedTr.skipAutoRequest, let pieces = trPieces {
                Translations.shared.requestAutoTranslate(card: card, pieces: pieces, model: model)
            }
        }
        .frame(maxWidth: targetWidth, alignment: .leading)
        .modifier(BubbleLook(color: card.color, mine: mine, picked: picked, highlighted: highlighted, hovering: hovering, clips: true, groupedBefore: grouped))
        .overlay(alignment: mine ? .topLeading : .topTrailing) {
            #if os(macOS)
            if sched == nil && !picking && kind == "audio" && (hovering || model.copyOffer?.cardId == card.id) {
                CopyCorner(card: card)
                    .offset(x: mine ? -30 : 30)
            }
            #endif
        }
        .modifier(BubbleInteraction(
            card: card,
            picked: picked,
            picking: picking,
            selection: selection,
            onPick: onPick,
            onPickRange: onPickRange,
            stopPicking: stopPicking,
            onHover: { hovering = $0 }
        ) {
            if sched == nil, let media = firstMedia {
                Divider()
                PhotoMenu(id: media.id, card: card, places: false)
            }
        })
        .frame(maxWidth: .infinity, alignment: mine ? .trailing : .leading)
    }

    @ViewBuilder
    private func framedMediaContent(
        kind: String,
        firstMedia: Doc.Media?,
        firstFacts: PhotoFacts?,
        look: MediaLook?,
        alone: StreamPhotoLayout.AloneShape?,
        targetWidth: CGFloat,
        firstFile: Doc.FileInfo?
    ) -> some View {
        if (kind == "photo" || kind == "video"), let media = firstMedia {
            photoOrVideoContent(
                media: media,
                facts: firstFacts,
                look: look,
                alone: alone,
                targetWidth: targetWidth
            )
        } else if kind == "audio", let file = firstFile {
            VoicePlayer(file: file, vaultId: card.vaultId, card: card, embedded: true)
                .padding(.horizontal, 8).padding(.top, 6)
        } else if let file = firstFile {
            FileChip(file: file, vaultId: card.vaultId)
                .padding(.horizontal, 8).padding(.top, 6)
        }
    }

    @ViewBuilder
    private func photoOrVideoContent(
        media: Doc.Media,
        facts: PhotoFacts?,
        look: MediaLook?,
        alone: StreamPhotoLayout.AloneShape?,
        targetWidth: CGFloat
    ) -> some View {
        let ratio = StreamMediaSizing.displayAspectRatio(for: alone)
        Group {
            if look == .gif, case .video(let gifFile) = media {
                LoopingMutedVideoView(file: gifFile)
                    .overlay(alignment: .topLeading) {
                        Text("GIF")
                            .scaledFont(10, weight: .bold)
                            .foregroundStyle(.white)
                            .padding(.horizontal, 6).padding(.vertical, 2)
                            .background(Capsule().fill(.black.opacity(0.6)))
                            .padding(8)
                    }
            } else {
                ShapedFill(media: media, facts: facts, vaultId: card.vaultId, cornerRadius: 0)
            }
        }
        .aspectRatio(ratio, contentMode: .fit)
        .frame(maxWidth: targetWidth, maxHeight: CGFloat(StreamPhotoLayout.mostTall))
        .clipped()
        .contentShape(Rectangle())
        .onMediaTap(picking: picking, onPick: onPick) { openViewer(media) }
        .spokenButton(media.spokenName(facts))
        .modifier(PickOnCommandClick(onPick: onPick))
    }

    private func openViewer(_ media: Doc.Media) {
        if let sched {
            sched.onEdit()
            return
        }
        window.viewer = ViewerRequest(
            media: [media], start: media.id, vaultId: card.vaultId,
            entries: [media.id: (card.id, Stream.entryDay(card))]
        )
    }

    @ViewBuilder
    private func framelessBubble<Content: View>(
        media: Doc.Media,
        name: String,
        showPhotoMenu: Bool,
        @ViewBuilder content: () -> Content
    ) -> some View {
        VStack(alignment: mine ? .trailing : .leading, spacing: 4) {
            BubbleHeader(card: card, mine: mine, grouped: grouped, hideSender: hideSender, replyMaxWidth: 260)
            content()
                .onMediaTap(picking: picking, onPick: onPick) { openViewer(media) }
                .spokenButton(name)
                .modifier(PickOnCommandClick(onPick: onPick))
            if sched != nil {
                BubbleMeta(card: card, page: 0, pages: 1, fold: BubbleFold(long: false, unfolded: .constant(false)))
            } else {
                CompactPillMeta(card: card)
            }
        }
        .modifier(BubbleInteraction(
            card: card,
            picked: picked,
            picking: picking,
            selection: selection,
            onPick: onPick,
            onPickRange: onPickRange,
            stopPicking: stopPicking
        ) {
            if sched == nil && showPhotoMenu {
                Divider()
                PhotoMenu(id: media.id, card: card, places: false)
            }
        })
        .frame(maxWidth: .infinity, alignment: mine ? .trailing : .leading)
    }
}

/// Frameless 1–3 big emoji message with a compact time pill below.
struct BigEmojiBubbleView: View {
    let card: Card
    let match: BigEmoji.Match
    var mine = false
    var grouped = false
    var hideSender = false
    var highlighted = false
    var picked = false
    var onPick: () -> Void = {}
    var onPickRange: (() -> Void)?
    var picking = false
    var selection: [String] = []
    var stopPicking: () -> Void = {}

    private var fontSize: CGFloat {
        switch match.count {
        case 1: 56
        case 2: 46
        default: 38
        }
    }

    var body: some View {
        VStack(alignment: mine ? .trailing : .leading, spacing: 4) {
            BubbleHeader(card: card, mine: mine, grouped: grouped, hideSender: hideSender, replyMaxWidth: 280)
            Text(match.text)
                .font(.system(size: fontSize))
                .padding(.horizontal, 4)
                .padding(.vertical, 2)
                .background {
                    if picked || highlighted {
                        RoundedRectangle(cornerRadius: 12)
                            .fill(Theme.accentSoft.opacity(0.4))
                            .overlay(RoundedRectangle(cornerRadius: 12).stroke(Theme.accent, lineWidth: 2))
                    }
                }
            CompactPillMeta(card: card)
        }
        .modifier(BubbleInteraction(
            card: card,
            picked: picked,
            picking: picking,
            selection: selection,
            onPick: onPick,
            onPickRange: onPickRange,
            stopPicking: stopPicking,
            opensEntry: true
        ))
        .frame(maxWidth: .infinity, alignment: mine ? .trailing : .leading)
    }
}

/// When an entry was written. In a chat with one other person nobody's name is shown, as the side says who wrote it, so
/// VoiceOver is told here.
private struct SentTime: View {
    @Environment(AppModel.self) private var model
    let card: Card

    private var unnamedSender: String? {
        guard let vault = model.vault(card.vaultId), (vault.members ?? 1) > 1,
              vault.isOneOnOne(others: model.otherAuthorsCount(in: vault.id)) else { return nil }
        return Presence.isOwnAuthor(card.author?.id, accountId: model.accountId, vault: vault) ? "You" : card.author?.name
    }

    var body: some View {
        let time = Date(ms: card.createdAt).formatted(.dateTime.hour().minute())
        Text(time).accessibilityLabel(unnamedSender.map { "\($0), \(time)" } ?? time)
    }
}

/// Comment and Reply beside the smiley, as the web's. Comment is on an entry others can comment on that has no open
/// comments yet (one that has some shows their count instead).
private struct CommentAndReply: View {
    @Environment(AppModel.self) private var model
    @Environment(WindowState.self) private var window
    let card: Card

    var body: some View {
        if !card.deleted, model.canComment(card), (model.commentCounts[card.id] ?? 0) == 0 {
            Button { window.openEntry = card.id } label: { Image(systemName: "bubble.left").scaledFont(12) }
                .smallButton(across: 4, along: 10)
                .foregroundStyle(Theme.muted)
                .help("Comment")
                .accessibilityLabel("Comment")
        }
        if !card.deleted && !card.archived && !model.viewOnly {
            Button {
                window.startReply(to: card)
            } label: { Image(systemName: "arrowshape.turn.up.left").scaledFont(11) }
                .smallButton(across: 4, along: 10)
                .foregroundStyle(Theme.muted.opacity(0.7))
                .help("Reply")
                .accessibilityLabel("Reply")
        }
    }
}

/// How many open comments an entry has, which opens them.
private struct CommentCount: View {
    @Environment(AppModel.self) private var model
    @Environment(WindowState.self) private var window
    let card: Card

    var body: some View {
        if let comments = model.commentCounts[card.id], comments > 0 {
            Button { window.openEntry = card.id } label: { Label("\(comments)", systemImage: "bubble.left").labelStyle(.titleAndIcon) }
                .smallButton(across: 4, along: 10)
                .help(comments == 1 ? "1 open comment: show" : "\(comments) open comments: show")
                .accessibilityLabel(comments == 1 ? "1 open comment" : "\(comments) open comments")
        }
    }
}

private struct CompactPillMeta: View {
    @Environment(AppModel.self) private var model
    let card: Card

    var body: some View {
        HStack(spacing: 6) {
            Reactions(card: card)
            CommentAndReply(card: card)
            CommentCount(card: card)
                .scaledFont(11)
                .foregroundStyle(Theme.muted)
            HStack(spacing: 4) {
                if model.unsynced.contains(card.id) { SyncMark() }
                if card.editedAt != nil { Text("edited").italic() }
                SentTime(card: card)
                ReadReceiptMark(card: card)
            }
            .scaledFont(10)
            .foregroundStyle(Theme.muted)
            .padding(.horizontal, 7)
            .padding(.vertical, 2)
            .background(Capsule().fill(Theme.sunken.opacity(0.85)))
        }
    }
}

/// Multiple pure photo/video entries sent together in one batch, rendered as a balanced aspect-ratio album
/// bubble in the stream while each photo stays its own independent entry.
struct MediaBatchBubbleView: View {
    @Environment(WindowState.self) private var window
    let items: [StreamItem]
    var mine = false
    var grouped = false
    var hideSender = false
    var chatRoom = false
    var highlightedId: String? = nil
    var picked: Set<String> = []
    var onPick: (String) -> Void = { _ in }
    /// Picks the whole album, as its row does, for a click on the bubble itself; Shift for a range.
    var onPickBatch: ((_ shift: Bool) -> Void)? = nil
    var picking = false
    var selection: [String] = []
    var stopPicking: () -> Void = {}
    @State private var unfolded = false
    @State private var hovering = false

    private static let maxCollage = 6

    private struct TileEntry: Identifiable {
        let card: Card
        let media: Doc.Media
        let facts: PhotoFacts?
        let day: String
        var id: String { card.id }
    }

    var body: some View {
        let entries: [TileEntry] = items.compactMap { it in
            guard let m = Doc.media(it.card.content).first else { return nil }
            return TileEntry(card: it.card, media: m, facts: Doc.mediaFacts(in: it.card, id: m.id), day: Stream.entryDay(it.card))
        }
        if let lead = entries.first?.card {
            let allMedia = entries.map(\.media)
            let entryMap = Dictionary(entries.map { ($0.media.id, ($0.card.id, $0.day)) }, uniquingKeysWith: { first, _ in first })
            let allPicked = !entries.isEmpty && entries.allSatisfy { picked.contains($0.card.id) }
            let highlighted = entries.contains { $0.card.id == highlightedId }
            let captions: [(idx: Int, text: String)] = entries.enumerated().compactMap { i, e in
                let c = MediaEntry.mediaCaption(e.card)
                return c.isEmpty ? nil : (i, c)
            }
            let firstCaption = captions.first?.text ?? ""
            let extraCaptions = max(0, captions.count - 1)
            let visible = Array(entries.prefix(Self.maxCollage))
            let extra = max(0, entries.count - Self.maxCollage)
            let fold = BubbleFold(long: false, unfolded: $unfolded)
            let tiles = visible.map { e in
                StreamAlbumGrid.Tile(id: e.card.id, media: e.media, facts: e.facts, vaultId: e.card.vaultId, card: e.card, selected: picked.contains(e.card.id))
            }
            let maxW = CGFloat(StreamPhotoLayout.mostWide)

            VStack(alignment: .leading, spacing: 0) {
                BubbleHeader(card: lead, mine: mine, grouped: grouped, hideSender: hideSender, padded: true)

                StreamAlbumGrid(
                    tiles: tiles,
                    extraCount: extra,
                    maxWidth: maxW,
                    onTap: { tile in
                        if picking { onPick(tile.card.id) }
                        else { openViewer(allMedia: allMedia, start: tile.media.id, vaultId: lead.vaultId, entryMap: entryMap) }
                    },
                    onPick: { tile in onPick(tile.card.id) }
                )

                VStack(alignment: .leading, spacing: 3) {
                    if !firstCaption.isEmpty {
                        HStack(alignment: .firstTextBaseline, spacing: 6) {
                            Text(firstCaption).entryBodyFont().foregroundStyle(Theme.text)
                            if extraCaptions > 0 {
                                Button {
                                    let targetIdx = captions.count > 1 ? captions[1].idx : 0
                                    openViewer(allMedia: allMedia, start: entries[targetIdx].media.id, vaultId: lead.vaultId, entryMap: entryMap)
                                } label: {
                                    Text("+\(extraCaptions) more \(extraCaptions == 1 ? "caption" : "captions")")
                                        .font(.caption.weight(.semibold))
                                        .foregroundStyle(Theme.accent)
                                }
                                .buttonStyle(.plain)
                            }
                        }
                    }
                    BubbleTags(card: lead)
                    BubbleMeta(card: lead, page: 0, pages: 1, fold: fold)
                }
                .padding(.horizontal, 12).padding(.top, firstCaption.isEmpty ? 4 : 6).padding(.bottom, 6)
            }
            .frame(maxWidth: maxW, alignment: .leading)
            .modifier(BubbleLook(color: lead.color, mine: mine, picked: allPicked, highlighted: highlighted, hovering: hovering, clips: true, groupedBefore: grouped))
            .modifier(BubbleInteraction(
                card: lead,
                picked: allPicked,
                picking: picking,
                selection: selection,
                onPick: { pickBatch(shift: false, lead: lead.id) },
                onPickRange: { pickBatch(shift: true, lead: lead.id) },
                stopPicking: stopPicking,
                onHover: { hovering = $0 }
            ))
            .frame(maxWidth: .infinity, alignment: mine ? .trailing : .leading)
        }
    }

    private func openViewer(allMedia: [Doc.Media], start: String, vaultId: String, entryMap: [String: (card: String, day: String)]) {
        window.viewer = ViewerRequest(media: allMedia, start: start, vaultId: vaultId, entries: entryMap)
    }

    private func pickBatch(shift: Bool, lead: String) {
        if let onPickBatch { onPickBatch(shift) } else { onPick(lead) }
    }
}

/// Sender avatar and name tinted in the sender's deterministic color.
private struct SenderHeaderView: View {
    @Environment(AppModel.self) private var model
    let author: CardAuthor

    private var color: Color { Theme.senderColor(for: author.id) }

    var body: some View {
        HStack(spacing: 5) {
            PersonAvatar(
                id: author.id,
                name: author.name,
                picture: author.picture,
                avatarData: model.telegram.senderAvatar(for: author.id),
                size: 18
            )
            Text(author.name)
                .scaledFont(12, weight: .semibold)
                .foregroundStyle(color)
                .lineLimit(1)
        }
        .padding(.bottom, 2)
    }
}

extension View {
    /// The bar down a quote's left side, as tall as its words: a shape beside them takes all the height there is.
    func quoteBar(color: Color = Theme.accent) -> some View {
        padding(.leading, 10).overlay(alignment: .leading) { RoundedRectangle(cornerRadius: 1.5).fill(color).frame(width: 3) }
    }
}

/// Quoted message header on a reply bubble; tinted in the quoted sender's color, tapping scrolls to the original entry.
private struct ReplyQuoteView: View {
    @Environment(AppModel.self) private var model
    @Environment(WindowState.self) private var window
    let reply: CardReply

    var body: some View {
        let live = model.card(reply.id).flatMap { $0.isEntry && !$0.deleted ? $0 : nil }
        let who = live?.author?.name ?? reply.authorName
        let quotedAuthorId = live?.author?.id
        let accent: Color = {
            if let id = quotedAuthorId, !id.isEmpty, id != model.accountId {
                return Theme.senderColor(for: id)
            }
            return Theme.accent
        }()
        let _ = Translations.shared.revision
        let snippet = Translations.shared.translatedSnippetForReply(reply, live: live, model: model)
        Button {
            window.jump(to: reply.id)
        } label: {
            HStack(spacing: 0) {
                VStack(alignment: .leading, spacing: 1) {
                    if let who, !who.isEmpty {
                        Text(who).scaledFont(11, weight: .semibold).foregroundStyle(accent).lineLimit(1)
                    }
                    Text(snippet).scaledFont(12).foregroundStyle(Theme.muted).lineLimit(1)
                }
                .quoteBar(color: accent)
                Spacer(minLength: 0)
            }
            .padding(.horizontal, 6)
            .padding(.vertical, 4)
            .background(RoundedRectangle(cornerRadius: 6).fill(accent.opacity(0.10)))
        }
        .buttonStyle(.plain)
        .padding(.bottom, 2)
        .help("Jump to original entry")
    }
}

/// Whether a bubble's text is long enough to fold, and whether it's open.
struct BubbleFold {
    var long: Bool
    @Binding var unfolded: Bool
}

/// A bubble's previous and next page, each the full height of a side, going round past the last or the first; shown
/// while pointed at on a computer, and always, faint, on a phone, as on the web.
struct PageEdges: View {
    @Binding var page: Int
    let count: Int
    var shown: Bool

    var body: some View {
        HStack(spacing: 0) {
            edge("chevron.left", "Previous page") { page = (page - 1 + count) % count }
            Spacer(minLength: 0)
            edge("chevron.right", "Next page") { page = (page + 1) % count }
        }
    }

    private func edge(_ icon: String, _ label: String, _ go: @escaping () -> Void) -> some View {
        Button { withAnimation(.easeOut(duration: 0.2)) { go() } } label: {
            Image(systemName: icon).scaledFont(12, weight: .semibold)
                .frame(width: 20).frame(maxHeight: .infinity)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .foregroundStyle(Theme.accent)
        #if os(macOS)
        .opacity(shown ? 1 : 0)
        #else
        .opacity(0.6)
        #endif
        .help(label)
        .accessibilityLabel(label)
    }
}

#if os(macOS)
/// The copy button in a bubble's corner while it's pointed at, as the web's. After copying a formatted entry, stays
/// visible and accented for 10 seconds as a "Copy as" menu offering the other copy styles.
struct CopyCorner: View {
    @Environment(AppModel.self) private var model
    let card: Card

    private func iconLabel(active: Bool) -> some View {
        Image(systemName: "doc.on.doc").scaledFont(11)
            .frame(width: 24, height: 24)
            .background(RoundedRectangle(cornerRadius: 8).fill(active ? Theme.accentSoft : Theme.surface))
            .overlay(RoundedRectangle(cornerRadius: 8).stroke(active ? Theme.accent : Theme.line))
            .shadow(color: .black.opacity(0.12), radius: 1.5, y: 1)
    }

    var body: some View {
        let activeOffer = model.copyOffer?.cardId == card.id ? model.copyOffer : nil
        Group {
            if let offer = activeOffer {
                Menu {
                    CopyStyleMenuItems(current: offer.style, pick: offer.reapply)
                } label: {
                    iconLabel(active: true)
                }
                .menuStyle(.borderlessButton)
                .menuIndicator(.hidden)
                .foregroundStyle(Theme.accent)
                .help("Copied \(offer.style.words) · change")
                .accessibilityLabel("Copy as")
            } else {
                Button { Clipboard.copyEntry(card, model: model) } label: {
                    iconLabel(active: false)
                }
                .buttonStyle(.plain)
                .foregroundStyle(Theme.muted)
                .help("Copy")
                .accessibilityLabel("Copy")
            }
        }
        .padding(4)
    }
}
#endif

/// What a bubble works out from its card's document, kept until the cards change, so a redraw that changes nothing
/// about it (the keyboard's focus moving, picking, scrolling back) doesn't walk the document again.
@MainActor
enum BubbleMemo {
    private final class MemoBox {
        let value: Any
        init(_ value: Any) { self.value = value }
    }

    private static var modelId: ObjectIdentifier?
    private static var version = -1
    private static let cache: NSCache<NSString, MemoBox> = {
        let c = NSCache<NSString, MemoBox>()
        c.countLimit = 4_000
        return c
    }()

    static var cacheCountLimit: Int { cache.countLimit }

    /// Synchronously purges all cached parsed bubble values (called on vault lock, sign-out, and account switch).
    static func clear() {
        cache.removeAllObjects()
        modelId = nil
        version = -1
    }

    static func value<T>(_ model: AppModel, _ card: Card, _ what: String, _ make: () -> T) -> T {
        let currentModelId = ObjectIdentifier(model)
        if modelId != currentModelId || version != model.cardsVersion {
            cache.removeAllObjects()
            modelId = currentModelId
            version = model.cardsVersion
        }
        let key = "\(card.id)|\(card.updatedAt)|\(what)" as NSString
        // The box first: where T is optional, nothing kept casts to a kept nil.
        if let box = cache.object(forKey: key), let hit = box.value as? T { return hit }
        let made = make()
        cache.setObject(MemoBox(made), forKey: key)
        return made
    }
}

/// On a phone a long press picks an entry, as on the web there (what the menu offers is in the open entry's bar and the
/// picking bar). On a Mac a Cmd-click does, which the bubble's own click gestures handle.
struct PickOnCommandClick: ViewModifier {
    let onPick: () -> Void
    /// Goes up with each long press, for the small vibration the web gives there too.
    @State private var pressed = 0
    func body(content: Content) -> some View {
        #if os(macOS)
        content
        #else
        content
            .onLongPressGesture(minimumDuration: 0.5) { pressed += 1; onPick() }
            .sensoryFeedback(.impact(weight: .light), trigger: pressed)
        #endif
    }
}

/// A todo's checkbox: ticking it finishes it, or moves a repeating one on.
struct TodoCheck: View {
    @Environment(AppModel.self) private var model
    @Environment(\.scheduledBubble) private var sched
    let card: Card

    var body: some View {
        let enabled = sched.map { !$0.locked && !$0.readOnly && !$0.busy && $0.onToggleTodo != nil } ?? model.canEdit(card)
        Button {
            if let sched { sched.onToggleTodo?() } else { model.setDone(card, !card.isDone) }
        } label: {
            Image(systemName: card.isDone ? "checkmark.square.fill" : card.waiting ? "square.dashed" : "square")
                .scaledFont(17)
                .foregroundStyle(card.isDone ? Theme.accent : Theme.muted)
                .frame(height: 22)
        }
        .buttonStyle(.plain)
        .disabled(!enabled)
        .accessibilityLabel(card.isDone ? "Done" : "Not done")
    }
}

/// A document's text as a bubble shows it: lines with list markers, code blocks apart, links pressable, hidden words
/// under dots until shown, folded to `maxLines` lines when `folded`.
struct BubbleText: View {
    @Environment(AppModel.self) private var model
    let doc: JSONValue
    var folded = true
    var maxLines = BubbleView.defaultFoldLines
    var revealed = false
    /// The card and page it shows, to keep its parts between redraws.
    var memo: (card: Card, page: Int)? = nil
    /// Board cards also cap wrapped lines so one long paragraph stays compact; elsewhere "More" expands paragraph folds.
    var clampVisual = false
    /// Hidden stretches pressed to show, by their place in the text, as the web's: each is shown or hidden on its own.
    @State private var shown: Set<Int> = []

    var body: some View {
        let make = { Doc.previewParts(doc, titleOf: model.index.titleOf, markCode: true, hidden: .mark) }
        let parts = memo.map { m in BubbleMemo.value(model, m.card, "parts\(m.page)", make) } ?? make()
        let limited = folded ? Self.fold(parts, lines: maxLines) : parts
        // Each text part numbers its hidden stretches on from the ones before it.
        let starts = limited.reduce(into: [Int]()) { acc, part in
            let before = acc.last.map { last in last + Self.hiddenCount(limited[acc.count - 1]) } ?? 0
            acc.append(before)
            _ = part
        }
        let mentionMap: [String: Aliases.SpaceMemberItem] = {
            guard let vid = memo?.card.vaultId, let list = model.spaceMembersByVault[vid], !list.isEmpty else { return [:] }
            return Dictionary(list.map { ($0.handle.lowercased(), $0) }, uniquingKeysWith: { first, _ in first })
        }()
        VStack(alignment: .leading, spacing: 4) {
            ForEach(Array(limited.enumerated()), id: \.offset) { i, part in
                switch part {
                case .text(let lines):
                    let text = Self.attributed(lines.joined(separator: "\n"), revealed: revealed, shown: shown, from: starts[i], mentions: mentionMap)
                    #if os(macOS)
                    // BubbleWords (NSTextView) doesn't honor SwiftUI .lineLimit; use Text for clamped previews without hidden spans.
                    if folded && clampVisual && Self.hiddenCount(part) == 0 {
                        Text(text)
                            .lineLimit(maxLines)
                            .fixedSize(horizontal: false, vertical: true)
                    } else {
                        BubbleWords(text: text, toggleHidden: toggle)
                    }
                    #else
                    if Self.hiddenCount(part) > 0 {
                        IOSBubbleWords(text: text, card: memo?.card, toggleHidden: toggle)
                    } else {
                        Text(text)
                            .lineLimit(folded && clampVisual ? maxLines : nil)
                            .fixedSize(horizontal: false, vertical: true)
                            .textSelection(.enabled)
                    }
                    #endif
                case .code(let text, let language, _):
                    CodeSnippet(text: text, language: language)
                }
            }
        }
    }

    private func toggle(_ n: Int) {
        if shown.contains(n) { shown.remove(n) } else { shown.insert(n) }
    }

    /// The first `lines` lines of a preview.
    static func fold(_ parts: [Doc.PreviewPart], lines: Int) -> [Doc.PreviewPart] {
        var left = lines
        var out: [Doc.PreviewPart] = []
        for part in parts where left > 0 {
            switch part {
            case .text(let l):
                out.append(.text(Array(l.prefix(left))))
                left -= min(left, l.count)
            case .code(let text, let language, let prefix):
                let l = text.components(separatedBy: "\n")
                out.append(.code(text: l.prefix(left).joined(separator: "\n"), language: language, prefix: prefix))
                left -= min(left, l.count)
            }
        }
        return out
    }

    /// How many hidden stretches a part holds.
    static func hiddenCount(_ part: Doc.PreviewPart) -> Int {
        guard case .text(let lines) = part else { return 0 }
        return lines.joined().filter { String($0) == Doc.hideOpen }.count
    }

    /// Text with inline code in a code font, hidden words as dots (each pressed to show it, and again to hide it),
    /// `@Handle` mentions tinted in each member's color, and web addresses as links.
    static func attributed(
        _ text: String,
        revealed: Bool,
        shown: Set<Int> = [],
        from: Int = 0,
        mentions: [String: Aliases.SpaceMemberItem] = [:]
    ) -> AttributedString {
        var out = AttributedString()
        var rest = Substring(text)
        var inCode = false
        var inHidden = false
        var hiddenAt = from - 1
        var run = ""
        func flush() {
            guard !run.isEmpty else { return }
            let open = revealed || shown.contains(hiddenAt)
            if inHidden && !open {
                var a = AttributedString(run)
                a.foregroundColor = .clear
                a.link = URL(string: "notes-hidden-covered:\(hiddenAt)")
                out += a
            } else if inHidden {
                var a = AttributedString(run)
                a.foregroundColor = Theme.text
                a.backgroundColor = Theme.sunken
                a.link = URL(string: "notes-hidden:\(hiddenAt)")
                out += a
            } else if inCode {
                var a = AttributedString(run)
                a.font = .system(.callout, design: .monospaced)
                a.backgroundColor = Theme.sunken
                out += a
            } else {
                for piece in Doc.splitLinks(run) {
                    if let href = piece.href, let url = URL(string: href) {
                        var a = AttributedString(piece.text)
                        a.link = url
                        a.foregroundColor = Theme.accent
                        a.underlineStyle = .single
                        if inHidden { a.backgroundColor = Theme.sunken }
                        out += a
                    } else if !mentions.isEmpty {
                        out += Self.styledMentions(piece.text, mentions: mentions, inHidden: inHidden)
                    } else {
                        out += Self.plainRun(piece.text, inHidden: inHidden)
                    }
                }
            }
            run = ""
        }
        while let ch = rest.first {
            rest.removeFirst()
            switch String(ch) {
            case Doc.codeOpen: flush(); inCode = true
            case Doc.codeClose: flush(); inCode = false
            case Doc.hideOpen: flush(); inHidden = true; hiddenAt += 1
            case Doc.hideClose: flush(); inHidden = false
            default: run.append(ch)
            }
        }
        flush()
        return out
    }

    private static func styledMentions(
        _ text: String,
        mentions: [String: Aliases.SpaceMemberItem],
        inHidden: Bool
    ) -> AttributedString {
        let found = Aliases.findMentions(in: text)
        guard !found.isEmpty else { return plainRun(text, inHidden: inHidden) }
        var out = AttributedString()
        var cursor = text.startIndex
        for m in found {
            guard let member = mentions[m.handle.lowercased()] else { continue }
            if cursor < m.range.lowerBound {
                out += plainRun(text[cursor..<m.range.lowerBound], inHidden: inHidden)
            }
            var pill = AttributedString(String(text[m.range]))
            let color = member.isYou ? Theme.accent : Theme.senderColor(for: member.id)
            pill.foregroundColor = color
            pill.backgroundColor = member.isYou ? Theme.accentSoft : color.opacity(0.14)
            out += pill
            cursor = m.range.upperBound
        }
        if cursor < text.endIndex {
            out += plainRun(text[cursor...], inHidden: inHidden)
        }
        return out
    }

    /// Plain words, shaded when they sit inside hidden text.
    private static func plainRun(_ text: some StringProtocol, inHidden: Bool) -> AttributedString {
        var run = AttributedString(String(text))
        if inHidden { run.backgroundColor = Theme.sunken }
        return run
    }
}

/// A code block in a bubble: in a code font, kept as typed, colored by its language, its language named over it, with a
/// copy button.
struct CodeSnippet: View {
    let text: String
    let language: String?
    @State private var hover = false

    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            if let label = CodeHighlight.languageLabel(language) { Text(label).font(.caption2).foregroundStyle(Theme.muted) }
            ScrollView(.horizontal, showsIndicators: false) {
                Text(Self.highlighted(text, language: language)).scaledFont(13, design: .monospaced).textSelection(.enabled).fixedSize()
            }
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 8)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(RoundedRectangle(cornerRadius: 8).fill(Theme.sunken))
        .overlay(alignment: .topTrailing) {
            Button { Clipboard.copy(text) } label: { Image(systemName: "doc.on.doc").imageScale(.small) }
                .buttonStyle(.plain).foregroundStyle(Theme.muted).padding(6)
                .accessibilityLabel("Copy code")
        }
    }

    private static func highlighted(_ code: String, language: String?) -> AttributedString {
        var out = AttributedString()
        for token in CodeHighlight.tokenize(code, language: language) {
            var part = AttributedString(token.text)
            switch token.role {
            case .keyword: part.foregroundColor = Theme.codeKeyword
            case .string: part.foregroundColor = Theme.codeString
            case .number: part.foregroundColor = Theme.codeNumber
            case .comment:
                part.foregroundColor = Theme.codeComment
                part.font = .system(size: 13, design: .monospaced).italic()
            case .title: part.foregroundColor = Theme.codeTitle
            case .type: part.foregroundColor = Theme.codeType
            case .meta: part.foregroundColor = Theme.codeMeta
            case .plain: part.foregroundColor = Theme.text
            }
            out += part
        }
        return out
    }
}

/// The first few entries in a closed stack, named under its own words, as the web's `.stack__peek`.
struct StackPreview: View {
    @Environment(AppModel.self) private var model
    let stack: Card
    private static let peek = 3

    var body: some View {
        let entries = model.index.stackEntries(stack)
        if !entries.isEmpty {
            VStack(alignment: .leading, spacing: 3) {
                ForEach(entries.prefix(Self.peek)) { entry in
                    HStack(spacing: 6) {
                        Image(systemName: entry.type == .todo ? (entry.isDone ? "checkmark.square" : "square") : "doc.text").imageScale(.small).foregroundStyle(Theme.muted)
                        Text(entry.displayTitle).lineLimit(1).foregroundStyle(Theme.muted)
                    }
                    .scaledFont(14)
                }
                if entries.count > Self.peek {
                    Text("and \(entries.count - Self.peek) more").font(.caption).foregroundStyle(Theme.muted)
                }
            }
            .padding(.top, 4)
            .overlay(alignment: .top) { Divider().opacity(0.6) }
        }
    }
}

/// An open stack's entries in the journal stream, in its order, each shown as a full bubble with its attachments.
/// When editable, cards can be dragged up or down to reorder the stack, saving with undo.
struct StackCardsView: View {
    @Environment(AppModel.self) private var model
    let stack: Card
    @State private var targeted: Int?

    var body: some View {
        let members = model.index.stackEntries(stack)
        let canReorder = model.canEdit(stack) && !model.viewOnly && members.count > 1
        let memberIds = Set(members.map(\.id))
        VStack(alignment: .leading, spacing: 8) {
            if members.isEmpty {
                Text("Nothing in this stack yet.")
                    .font(.subheadline)
                    .foregroundStyle(Theme.muted)
                    .padding(.vertical, 4)
            } else {
                ForEach(Array(members.enumerated()), id: \.element.id) { index, entry in
                    VStack(alignment: .leading, spacing: 0) {
                        if targeted == index {
                            Capsule().fill(Theme.accent).frame(height: 2).padding(.bottom, 4)
                        }
                        HStack(alignment: .top, spacing: 6) {
                            if canReorder {
                                Image(systemName: "line.3.horizontal")
                                    .scaledFont(12)
                                    .foregroundStyle(Theme.muted)
                                    .frame(width: 18, height: 28)
                                    .contentShape(Rectangle())
                                    .help("Drag to reorder")
                            }
                            BubbleView(card: entry)
                        }
                        .modifier(StackDragModifier(id: entry.id, enabled: canReorder))
                        .dropDestination(for: String.self) { ids, _ in
                            targeted = nil
                            guard canReorder, let id = ids.first, memberIds.contains(id) else { return false }
                            model.reorderStack(stack, moving: id, to: index)
                            return true
                        } isTargeted: { on in
                            if canReorder { targeted = on ? index : (targeted == index ? nil : targeted) }
                        }
                    }
                }
                if canReorder {
                    VStack(spacing: 0) {
                        if targeted == members.count {
                            Capsule().fill(Theme.accent).frame(height: 2)
                        }
                        Color.clear.frame(height: 18)
                    }
                    .contentShape(Rectangle())
                    .dropDestination(for: String.self) { ids, _ in
                        targeted = nil
                        guard let id = ids.first, memberIds.contains(id) else { return false }
                        model.reorderStack(stack, moving: id, to: members.count)
                        return true
                    } isTargeted: { on in
                        targeted = on ? members.count : (targeted == members.count ? nil : targeted)
                    }
                }
            }
            if model.canEdit(stack) && !model.viewOnly && !stack.deleted && !stack.archived {
                AddToStackRow(stack: stack)
            }
        }
        .padding(.leading, 14)
        .padding(.vertical, 2)
        .overlay(alignment: .leading) {
            Rectangle().fill(Theme.line).frame(width: 2).padding(.leading, 4)
        }
        .padding(.bottom, 4)
    }
}

private struct StackDragModifier: ViewModifier {
    let id: String
    let enabled: Bool

    func body(content: Content) -> some View {
        if enabled { content.draggable(id) } else { content }
    }
}

/// In a stack's entry sheet: all of its entries in order, each opening in its own sheet, as the web's `StackList`.
struct StackList: View {
    @Environment(AppModel.self) private var model
    @Environment(WindowState.self) private var window
    let stack: Card

    var body: some View {
        let entries = model.index.stackEntries(stack)
        VStack(alignment: .leading, spacing: 6) {
            Text("IN THIS STACK").font(.caption.weight(.semibold)).foregroundStyle(Theme.muted)
            if entries.isEmpty {
                Text("Nothing yet.")
                    .font(.subheadline)
                    .foregroundStyle(Theme.muted)
            } else {
                ForEach(Array(entries.enumerated()), id: \.element.id) { index, entry in
                    Button { window.openEntry = entry.id } label: {
                        HStack(spacing: 8) {
                            Text("\(index + 1).").font(.caption).monospacedDigit().foregroundStyle(Theme.muted).frame(minWidth: 18, alignment: .trailing)
                            Image(systemName: entry.type == .todo ? (entry.isDone ? "checkmark.square" : "square") : "doc.text").imageScale(.small).foregroundStyle(Theme.muted)
                            Text(entry.displayTitle).lineLimit(1).foregroundStyle(Theme.text)
                        }
                        .padding(.horizontal, 8)
                        .padding(.vertical, 5)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(RoundedRectangle(cornerRadius: 8).fill(Theme.sunken))
                    }
                    .buttonStyle(.plain)
                }
            }
            if model.canEdit(stack) && !model.viewOnly && !stack.deleted && !stack.archived {
                AddToStackRow(stack: stack)
            }
        }
        .padding(.vertical, 4)
    }
}

/// Inline quick-entry input to write a new note or todo directly inside a stack, as one undoable action.
struct AddToStackRow: View {
    @Environment(AppModel.self) private var model
    let stack: Card
    @State private var open = false
    @State private var text = ""
    @FocusState private var focused: Bool

    var body: some View {
        if open {
            VStack(alignment: .leading, spacing: 6) {
                TextField("Write an entry, or [] for a todo", text: $text, axis: .vertical)
                    .textFieldStyle(.plain)
                    .font(.subheadline)
                    .lineLimit(1...4)
                    .focused($focused)
                    .onSubmit { add() }
                HStack(spacing: 8) {
                    Button("Add", action: add)
                        .prominentOnAccent()
                        .controlSize(.small)
                        .disabled(text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    Button("Cancel") { text = ""; open = false }
                        .buttonStyle(.plain)
                        .font(.subheadline)
                        .foregroundStyle(Theme.muted)
                }
            }
            .padding(8)
            .background(RoundedRectangle(cornerRadius: 10).fill(Theme.surface))
            .overlay(RoundedRectangle(cornerRadius: 10).stroke(Theme.accent))
            .onAppear { focused = true }
        } else {
            Button { open = true } label: {
                Label("Add entry", systemImage: "plus")
                    .font(.subheadline)
                    .foregroundStyle(Theme.muted)
                    .padding(.horizontal, 8).padding(.vertical, 4)
            }
            .buttonStyle(.plain)
        }
    }

    private func add() {
        let typed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !typed.isEmpty else { return }
        let entries = EntryParser.parseEntries(typed, today: model.today)
        guard !entries.isEmpty else { return }
        let opts = SaveOptions(vaultId: stack.vaultId, template: stack.template, stackId: stack.id)
        Task {
            switch await model.save(entries, opts) {
            case .saved:
                text = ""
            case .unlock:
                model.say("Unlock the space first.")
            case .nothing:
                break
            }
        }
    }
}

/// An entry's tags, grouped ones first, in their tags' colors, with a todo's dates kept to the right on the same row,
/// as the web's `bubble__tags`.
struct BubbleTags: View {
    @Environment(AppModel.self) private var model
    let card: Card
    /// In the entry's sheet, the dates show in its bar instead.
    var dates = true
    /// Suppresses the redundant Waiting badge when the card is already inside the Board's Waiting column.
    var hideWaiting = false

    var body: some View {
        let tags = model.index.resolveTags(model.index.tagGroups.order(card.tags))
        let dated = dates && card.type == .todo && (card.due != nil || card.start != nil)
        if !tags.isEmpty || dated {
            FlowLayout(spacing: 6, fills: dated) {
                // As on the web, a tag on a bubble is only a label: pressing it does what pressing the bubble does.
                ForEach(tags) { tag in TagChip(tag: tag) }
                if dated {
                    Spacer(minLength: 12).layoutPriority(-1)
                    if !hideWaiting && card.waiting && !card.isDone { WaitingMark() }
                    DueLabel(card: card)
                }
            }
            .scaledFont(11)
            .foregroundStyle(Theme.muted)
            .padding(.top, 4)
            .padding(.bottom, 2)
        }
    }
}

/// A tag as a small chip: in its color, if it has one; a grouped one bolder, as the web's `chip--small`.
struct TagChip: View {
    @Environment(AppModel.self) private var model
    let tag: Card
    var large = false

    var body: some View {
        let grouped = model.index.tagGroups.groupOf[tag.id] != nil
        Text(tag.displayTitle)
            .scaledFont(large ? 13 : 12, weight: grouped ? .semibold : .regular)
            .lineLimit(1)
            .padding(.horizontal, large ? 10 : 8)
            .frame(minHeight: large ? 28 : 18)
            .background(Capsule().fill(tag.color.map { Theme.tint($0).opacity(0.24) } ?? Theme.sunken))
            .overlay { if grouped { Capsule().stroke(Theme.accent.opacity(0.45)) } }
            .foregroundStyle(tag.color == nil ? Theme.muted : Theme.text)
    }
}

/// On a template's bottom row: Use, which starts an entry from it, or Template where nothing can be changed.
struct UseTemplateButton: View {
    @Environment(AppModel.self) private var model
    @Environment(WindowState.self) private var window
    let card: Card

    var body: some View {
        if model.viewOnly || card.deleted {
            Label("Template", systemImage: "doc.on.doc").labelStyle(.titleAndIcon).foregroundStyle(Theme.accent).help("A template")
        } else {
            Button { model.startFrom(card, window: window) } label: { Label("Use", systemImage: "doc.on.doc").labelStyle(.titleAndIcon) }
                .buttonStyle(.plain).foregroundStyle(Theme.accent).fontWeight(.semibold)
                .help("Start a new entry from this template")
        }
    }
}

/// Waiting on someone else, as the web's mark beside a todo's dates.
struct WaitingMark: View {
    var body: some View {
        Label("Waiting", systemImage: "hourglass").labelStyle(.titleAndIcon).fontWeight(.semibold)
    }
}

/// The bubble's bottom row, as the web's: on the left, whether it's view only, its reactions and a way to comment; on
/// the right, Use template, its checklist and comment counts, the page shown, More or Less, its vaults and the time it
/// was written.
struct BubbleMeta: View {
    @Environment(AppModel.self) private var model
    @Environment(WindowState.self) private var window
    @Environment(\.scheduledBubble) private var sched
    let card: Card
    let page: Int
    let pages: Int
    let fold: BubbleFold
    var translateMark: AnyView? = nil
    /// Compact board cards hide chat-style timestamps and reaction/comment/reply triggers.
    var compact = false
    /// Suppresses the redundant Waiting badge inside the Board's Waiting column.
    var hideWaiting = false

    var body: some View {
        if let sched {
            FlowLayout(spacing: 6, fills: true) {
                Spacer(minLength: 4).layoutPriority(-1)
                if fold.long {
                    Button { fold.unfolded.toggle() } label: {
                        Label(fold.unfolded ? "Less" : "More", systemImage: fold.unfolded ? "chevron.up" : "chevron.down").labelStyle(.titleAndIcon)
                    }
                    .buttonStyle(.plain).scaledFont(12, weight: .semibold).foregroundStyle(Theme.accent)
                }
                if pages > 1 {
                    Text("\(page + 1)/\(pages)")
                        .scaledFont(12, weight: .semibold)
                        .foregroundStyle(Theme.accent)
                }
                if let loc = card.location {
                    Image(systemName: "mappin.and.ellipse")
                        .scaledFont(10)
                        .help("Location: \(loc.displayName)")
                }
                if let spaceName = sched.spaceName {
                    Text(spaceName)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 1)
                        .background(Capsule().fill(Theme.sunken))
                }
                if sched.item.remind {
                    Text(sched.item.remindScope == "everyone" ? "Notify everyone" : "Notify me")
                        .padding(.horizontal, 6)
                        .padding(.vertical, 1)
                        .background(Capsule().fill(Theme.sunken))
                }
                if !sched.locked && !sched.readOnly {
                    Button(action: sched.onReschedule) {
                        HStack(spacing: 3) {
                            Image(systemName: "clock").scaledFont(9)
                            Text(EntryReminders.formatReminderBadge(sched.item.sendAt))
                                .scaledFont(11, weight: .semibold)
                        }
                        .foregroundStyle(Theme.accent)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .background(Capsule().fill(Theme.accentSoft.opacity(0.75)))
                    }
                    .buttonStyle(.plain)
                    .help("Sends \(EntryReminders.formatReminderTime(sched.item.sendAt)) · Click to reschedule")
                    Button("Send now", action: sched.onSendNow)
                        .buttonStyle(.plain)
                        .scaledFont(11, weight: .semibold)
                        .foregroundStyle(Theme.text)
                        .padding(.horizontal, 7)
                        .padding(.vertical, 2)
                        .background(RoundedRectangle(cornerRadius: 6).fill(Theme.sunken))
                        .disabled(sched.busy)
                } else {
                    HStack(spacing: 3) {
                        Image(systemName: "clock").scaledFont(9)
                        Text(EntryReminders.formatReminderBadge(sched.item.sendAt))
                            .scaledFont(11, weight: .semibold)
                    }
                    .foregroundStyle(Theme.accent)
                    .padding(.horizontal, 6)
                    .padding(.vertical, 2)
                    .background(Capsule().fill(Theme.accentSoft.opacity(0.75)))
                }
            }
            .scaledFont(11)
            .foregroundStyle(Theme.muted)
            .frame(minHeight: 20)
        } else {
        FlowLayout(spacing: 6, fills: true) {
            if card.isStack {
                let count = model.index.stackEntries(card).count
                let expanded = window.openStacks.contains(card.id)
                Button { window.toggleStack(card.id) } label: {
                    Label("\(count) \(count == 1 ? "card" : "cards")", systemImage: expanded ? "chevron.up" : "chevron.down").labelStyle(.titleAndIcon)
                }
                .buttonStyle(.plain)
                .scaledFont(12, weight: .semibold)
                .foregroundStyle(Theme.accent)
                .help(expanded ? "Close the stack" : "Open the stack")
            }
            if card.viewOnly { Image(systemName: "eye").foregroundStyle(Theme.accent).help("View only").accessibilityLabel("View only") }
            Reactions(card: card, showPicker: !compact)
            if !compact { CommentAndReply(card: card) }
            Spacer(minLength: 8).layoutPriority(-1)
            if card.template { UseTemplateButton(card: card) }
            if let progress = BubbleMemo.value(model, card, "checklist", { Doc.checklistProgress(card.content) }) {
                let all = progress.done == progress.total
                Label("\(progress.done)/\(progress.total)", systemImage: "checklist").labelStyle(.titleAndIcon).monospacedDigit()
                    .padding(.horizontal, all ? 5 : 0)
                    .background(RoundedRectangle(cornerRadius: 6).fill(all ? Theme.tint(.green).opacity(0.22) : .clear))
                    .foregroundStyle(all ? Theme.text : Theme.muted)
                    .help("\(progress.done) of \(progress.total) checklist items done")
            }
            CommentCount(card: card)
            if pages > 1 {
                Text("\(page + 1)/\(pages)").scaledFont(12, weight: .semibold).monospacedDigit().foregroundStyle(Theme.accent)
                    .help("Page \(page + 1) of \(pages)")
            }
            if fold.long {
                Button { fold.unfolded.toggle() } label: {
                    Label(fold.unfolded ? "Less" : "More", systemImage: fold.unfolded ? "chevron.up" : "chevron.down").labelStyle(.titleAndIcon)
                }
                .buttonStyle(.plain).scaledFont(12, weight: .semibold).foregroundStyle(Theme.accent)
            }
            if !hideWaiting, card.type != .todo || (card.due == nil && card.start == nil), card.waiting && !card.isDone { WaitingMark() }
            VaultLabel(card: card)
            if model.unsynced.contains(card.id) { SyncMark() }
            if let loc = card.location, card.liveLocation == nil { BubblePlace(cardId: card.id, location: loc) }
            if let translateMark { translateMark }
            BubbleReminderBadge(card: card)
            if let exp = card.effectiveExpiresAt(chat: model.vault(card.vaultId)?.chat) {
                DisappearingMarkView(expiresAt: exp)
            }
            if card.silent {
                Image(systemName: "bell.slash")
                    .scaledFont(10)
                    .foregroundStyle(Theme.muted)
                    .help("Sent silently")
            }
            if !compact {
                if card.editedAt != nil { Text("edited").italic() }
                SentTime(card: card).padding(.leading, 4)
                ReadReceiptMark(card: card)
            }
        }
        .scaledFont(11)
        .foregroundStyle(Theme.muted)
        .frame(minHeight: compact ? 0 : 20)
        }
    }
}

/// Where an entry was written, as a pin beside its time that opens the Map there, as the web's; its name comes as it's
/// pointed at.
struct BubblePlace: View {
    @Environment(AppModel.self) private var model
    let cardId: String
    let location: CardLocation
    @State private var pointed = false

    var body: some View {
        let name = pointed ? PlaceNames.shared.name(location) : location.displayName
        Button { model.showOnMap(location.place, cardId: cardId) } label: {
            Image(systemName: "mappin.and.ellipse").scaledFont(11).padding(.horizontal, 3).padding(.vertical, 2).contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .onHover { if $0 { pointed = true } }
        .help("Written at \(name). Show on map")
        .accessibilityLabel("Written at \(name): show on map")
    }
}

/// On an entry saved here but not on the server yet, as the web's: a clock, or a warning once syncing has failed.
struct SyncMark: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        let stuck = model.sync.map { $0.state == .error || $0.state == .signedOut } ?? false
        let words = stuck ? "Couldn't sync yet. Saved on this device." : "Saved on this device, not synced yet"
        Image(systemName: stuck ? "exclamationmark.triangle" : "clock")
            .foregroundStyle(stuck ? Theme.alert : Theme.muted)
            .help(words)
            .accessibilityLabel(words)
    }
}

/// Sent (`✓`) or read (`✓✓`) mark on own synced entries in shared spaces (when read receipts are enabled)
/// or linked Telegram chats (excluding Saved Messages).
struct ReadReceiptMark: View {
    @Environment(AppModel.self) private var model
    let card: Card

    var body: some View {
        if let state = receiptState {
            Text(state.read ? "✓✓" : "✓")
                .scaledFont(10, weight: .semibold)
                .foregroundStyle(state.read ? Theme.accent : Theme.muted)
                .help(state.label)
                .accessibilityLabel(state.label)
        }
    }

    private var receiptState: (read: Bool, label: String)? {
        guard !card.isService, !card.deleted, !model.unsynced.contains(card.id) else { return nil }
        let vault = model.vault(card.vaultId)
        guard Presence.isOwnAuthor(card.author?.id, accountId: model.accountId, vault: vault) else { return nil }

        // Shared space read receipts
        if let vault, (vault.members ?? 1) > 1,
           let presence = model.presence.presence(for: vault.id),
           presence.shareRead {
            let readers = Presence.seenBy(createdAt: card.createdAt, members: presence.members)
            if !readers.isEmpty {
                return (true, Presence.formatSeenBy(readers))
            }
            return (false, "Sent")
        }

        // Linked Telegram chat read receipts (excluding Saved Messages)
        if let vault, vault.chat?.telegram != nil, !vault.isSavedMessages,
           let tgMsgId = card.telegram?.id, tgMsgId > 0,
           let tgPresence = model.telegram.presence(forVault: vault.id) {
            if tgPresence.readOutboxMaxId >= tgMsgId {
                return (true, "Read")
            }
            return (false, "Sent")
        }

        return nil
    }
}

/// The vaults an entry is in, as the web's: its own, then any it's also in; left out with only one vault, or when the
/// journal already shows its one vault. An entry shared with this account alone says so.
struct VaultLabel: View {
    @Environment(AppModel.self) private var model
    @Environment(WindowState.self) private var window
    let card: Card

    var body: some View {
        let ids = [card.vaultId] + (model.sharedInto[card.id] ?? [])
        let displays = ids.compactMap { model.visibleVaultDisplay($0) }
        if displays.isEmpty {
            if model.vault(card.vaultId) == nil { Label("Shared with you", systemImage: "square.and.arrow.up").labelStyle(.titleAndIcon).help("Shared with you from someone else's space") }
        } else if model.shownVaults.count > 1, !(window.page.filter?.vaultId != nil && displays.count < 2) {
            HStack(spacing: 3) {
                ForEach(Array(displays.enumerated()), id: \.element.id) { i, d in
                    if d.showLock { Image(systemName: "lock").imageScale(.small) }
                    Text(d.name + (i < displays.count - 1 ? "," : ""))
                }
            }
            .help("In \(displays.map(\.name).joined(separator: ", "))")
        }
    }
}

/// A todo's dates as a sentence, red once overdue, and how it repeats, named, as the web's `DueLabel`: "Due tomorrow at
/// 6:00 PM", "Starts Mon, Nov 30, due Fri, Dec 4", "↻ Every 3 days".
struct DueLabel: View {
    @Environment(AppModel.self) private var model
    let card: Card
    var short = false

    var body: some View {
        let text = Self.text(card, today: model.today, short: short)
        if !text.isEmpty {
            HStack(spacing: 6) {
                Text(text).fontWeight(.semibold)
                    .foregroundStyle(card.isOverdue(today: model.today) ? Theme.alert : Theme.muted)
                if let r = card.repeat {
                    HStack(spacing: 2) {
                        Image(systemName: "repeat").imageScale(.small)
                        if !short { Text(r.label) }
                    }
                    .help("Repeats: \(r.label.lowercased())")
                }
            }
        }
    }

    /// The web's `dueText`.
    static func text(_ card: Card, today: String, short: Bool = false) -> String {
        let starts = !card.isDone ? card.start.flatMap { $0 > today ? $0 : nil } : nil
        guard let due = card.due else {
            guard let starts else { return "" }
            return short ? "From \(DateKey.relativeDay(starts, today: today))" : "Starts \(DateKey.relativeDayInSentence(starts, today: today))"
        }
        let time = card.dueTime.map { TimeKey.format($0) } ?? ""
        if short {
            return (starts.map { DateKey.relativeDay($0, today: today) + " – " } ?? "") + DateKey.relativeDay(due, today: today) + (time.isEmpty ? "" : ", \(time)")
        }
        let when = DateKey.relativeDayInSentence(due, today: today) + (time.isEmpty ? "" : " at \(time)")
        return starts.map { "Starts \(DateKey.relativeDayInSentence($0, today: today)), due \(when)" } ?? "Due \(when)"
    }
}

/// An entry's reactions as the web's chips, each emoji with how many put it on, filled where this account did, a press
/// toggling it; then the faint smiley that opens the picker.
struct Reactions: View {
    @Environment(AppModel.self) private var model
    #if os(iOS)
    @Environment(\.horizontalSizeClass) private var sizeClass
    /// The smiley grows with the text beside it.
    @ScaledMetric private var textScale: CGFloat = 1
    #else
    private let textScale: CGFloat = 1
    #endif
    let card: Card
    var large = false
    var showPicker = true
    @State private var picking = false
    #if os(iOS)
    @State private var pickingMore = false
    @State private var pendingMore = false
    #endif
    @State private var inspectingEmoji: String? = nil
    @State private var suppressTapEmoji: String? = nil

    var body: some View {
        // The payload's object keeps no order, so they go by emoji, the same on every redraw.
        let reactions = card.reactions.filter { !$0.value.isEmpty }.keys.sorted()
        let names = reactions.isEmpty ? [:] : model.authorNames(in: card.vaultId)
        ForEach(reactions, id: \.self) { emoji in
            let by = card.reactions[emoji] ?? []
            let mine = by.contains(model.accountId)
            let who = ChatDisplay.reactedBy(by: by, me: model.accountId, nameOf: { names[$0] })
            Button {
                if suppressTapEmoji == emoji {
                    suppressTapEmoji = nil
                    return
                }
                if canReact {
                    toggle(emoji)
                } else {
                    inspectingEmoji = emoji
                }
            } label: {
                HStack(spacing: 3) {
                    Text(emoji).scaledFont(large ? 16 : 13)
                    Text("\(by.count)").scaledFont(large ? 13 : 11, weight: .medium).monospacedDigit()
                }
                .padding(.leading, large ? 8 : 5).padding(.trailing, large ? 10 : 7)
                .frame(height: large ? 28 : 20)
                .background(Capsule().fill(mine ? Theme.accentSoft : Theme.surface))
                .overlay(Capsule().stroke(mine ? Theme.accent.opacity(0.55) : Theme.line))
                .foregroundStyle(mine ? Theme.text : Theme.muted)
                .contentShape(Capsule())
            }
            .buttonStyle(.plain)
            .simultaneousGesture(
                LongPressGesture(minimumDuration: 0.35).onEnded { _ in
                    suppressTapEmoji = emoji
                    inspectingEmoji = emoji
                }
            )
            .popover(isPresented: Binding(
                get: { inspectingEmoji == emoji },
                set: { isPresented in
                    if !isPresented, inspectingEmoji == emoji {
                        inspectingEmoji = nil
                        if suppressTapEmoji == emoji { suppressTapEmoji = nil }
                    }
                }
            )) {
                HStack(spacing: 6) {
                    Text(emoji)
                    Text(who).font(.caption).foregroundStyle(Theme.text)
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 8)
                .presentationCompactAdaptation(.popover)
            }
            .help("\(who)\(canReact ? (mine ? ". Press to take yours off" : ". Press to add yours") : "")")
            .accessibilityLabel("\(emoji) \(by.count): \(who)")
            .accessibilityAction(named: "Show who reacted") {
                inspectingEmoji = emoji
            }
        }
        if canReact && showPicker {
            Button { picking = true } label: {
                SmileyIcon(size: (large ? 16 : 13) * textScale)
                    .frame(width: (large ? 28 : 20) * textScale, height: (large ? 28 : 20) * textScale)
                    .contentShape(Circle())
                    .opacity(picking ? 1 : 0.55)
            }
            .buttonStyle(.plain)
            .help("Add a reaction")
            .accessibilityLabel("Add a reaction")
            .popover(isPresented: $picking) {
                #if os(iOS)
                let expandInSheet: (() -> Void)? = sizeClass == .compact ? {
                    pendingMore = true
                    picking = false
                } : nil
                #else
                let expandInSheet: (() -> Void)? = nil
                #endif
                ReactionPicker(
                    mine: isMine,
                    onExpand: expandInSheet
                ) { emoji in
                    toggle(emoji)
                    picking = false
                }
                .presentationCompactAdaptation(.popover)
                #if os(iOS)
                // Present the expanded sheet only after UIKit finishes dismissing the popover.
                .onDisappear {
                    if pendingMore {
                        pendingMore = false
                        pickingMore = true
                    }
                }
                #endif
            }
            #if os(iOS)
            // Compact iPhone expanded emoji search opens in a resizable sheet so the software keyboard never clips it.
            .sheet(isPresented: $pickingMore) {
                ReactionPicker(
                    mine: isMine,
                    expandedSheet: true
                ) { emoji in
                    toggle(emoji)
                    pickingMore = false
                }
                .presentationDetents([.medium, .large])
                .presentationDragIndicator(.visible)
            }
            // Cancel a queued sheet transition if this Reactions row disappears before the popover finishes dismissing.
            .onDisappear { pendingMore = false }
            #endif
        }
    }

    /// Anyone who could change the entry can react, even while it's set to view only; not in the Trash.
    private var canReact: Bool { !card.deleted && model.canWrite(card) }

    private func isMine(_ emoji: String) -> Bool { card.reactions[emoji]?.contains(model.accountId) == true }

    private func toggle(_ emoji: String) {
        let me = model.accountId
        let id = card.id
        model.perform { repo in
            let updated = try await repo.update(id) { $0.toggleReaction(emoji, me: me) }
            guard let updated else { return }
            await MainActor.run {
                model.telegram.syncLocalReaction(card: updated, model: model)
            }
        }
    }
}

/// An outline smiley, as the web's icon: drawn here, since the system's symbol fills in on a dark background.
struct SmileyIcon: View {
    let size: CGFloat

    var body: some View {
        Canvas { ctx, sz in
            let r = min(sz.width, sz.height) / 2 - 0.75
            let c = CGPoint(x: sz.width / 2, y: sz.height / 2)
            let line = max(1, size / 11)
            ctx.stroke(Path(ellipseIn: CGRect(x: c.x - r, y: c.y - r, width: r * 2, height: r * 2)), with: .foreground, lineWidth: line)
            let eye = r * 0.13
            for dx in [-0.33, 0.33] {
                ctx.fill(Path(ellipseIn: CGRect(x: c.x + r * dx - eye, y: c.y - r * 0.28 - eye, width: eye * 2, height: eye * 2)), with: .foreground)
            }
            var mouth = Path()
            mouth.addArc(center: CGPoint(x: c.x, y: c.y + r * 0.05), radius: r * 0.5, startAngle: .degrees(25), endAngle: .degrees(155), clockwise: false)
            ctx.stroke(mouth, with: .foreground, style: StrokeStyle(lineWidth: line, lineCap: .round))
        }
        .frame(width: size, height: size)
        .accessibilityHidden(true)
    }
}

/// The emoji picker, as the web's: the common reactions in a row, then + for any emoji, by group with the ones used
/// lately first, or found by name, or typed or pasted in from the system's emoji keyboard.
struct ReactionPicker: View {
    let mine: (String) -> Bool
    var expandedSheet = false
    var onExpand: (() -> Void)? = nil
    let pick: (String) -> Void
    @State private var more = false
    @State private var query = ""
    @FocusState private var searching: Bool
    @AppStorage("recentReactions") private var recentRaw = ""

    static let recentLimit = 16

    var body: some View {
        let showMore = expandedSheet || more
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 0) {
                ForEach(commonReactions, id: \.self) { cell($0, size: 22, height: 36) }
                if !expandedSheet {
                    Spacer(minLength: 0)
                    Button {
                        if let onExpand {
                            onExpand()
                        } else {
                            more.toggle()
                            // Skip auto-focus on iOS/iPadOS so expanding a popover doesn't pop the software keyboard over it.
                            #if os(macOS)
                            if more { searching = true }
                            #endif
                        }
                    } label: {
                        Image(systemName: more ? "chevron.up" : "plus").scaledFont(14, weight: .medium)
                            .frame(width: 36, height: 36).contentShape(Rectangle())
                    }
                    .buttonStyle(.plain).foregroundStyle(Theme.muted)
                    .help("Any emoji")
                    .accessibilityLabel("More emoji")
                }
            }
            if showMore {
                TextField("Search, or type any emoji", text: $query)
                    .textFieldStyle(.roundedBorder)
                    .focused($searching)
                    .onSubmit { if let first = found.first { choose(first) } }
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 2) {
                        if !query.trimmingCharacters(in: .whitespaces).isEmpty {
                            if found.isEmpty {
                                Text("No emoji called that. Type or paste one, from the emoji keyboard.")
                                    .font(.footnote).foregroundStyle(Theme.muted).padding(4)
                            } else {
                                grid(found)
                            }
                        } else {
                            if !recent.isEmpty { section("Recent", recent) }
                            ForEach(EmojiData.groups, id: \.name) { g in section(g.name, g.emoji.map(\.char)) }
                        }
                    }
                }
                .scrollDismissesKeyboard(.interactively)
                .frame(minHeight: expandedSheet ? 120 : 232, maxHeight: expandedSheet ? .infinity : 232)
            }
        }
        .padding(expandedSheet ? 14 : 6)
        .frame(minWidth: expandedSheet ? nil : 296, maxWidth: expandedSheet ? .infinity : 296)
    }

    private var found: [String] {
        var seen = Set<String>()
        return (Self.emojisIn(query) + EmojiData.search(query)).filter { seen.insert($0).inserted }
    }

    private var recent: [String] { recentRaw.split(separator: " ").map(String.init) }

    private func section(_ name: String, _ emoji: [String]) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(name).font(.caption.weight(.semibold)).foregroundStyle(Theme.muted).padding(.horizontal, 4).padding(.top, 6)
            grid(emoji)
        }
    }

    private func grid(_ emoji: [String]) -> some View {
        LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: 0), count: 8), spacing: 0) {
            ForEach(Self.once(emoji), id: \.self) { cell($0, size: 20, height: 34) }
        }
    }

    private func cell(_ emoji: String, size: CGFloat, height: CGFloat) -> some View {
        Button { choose(emoji) } label: {
            Text(emoji).font(.system(size: size))
                .frame(maxWidth: .infinity).frame(minWidth: 34, minHeight: height)
                .background(RoundedRectangle(cornerRadius: 8).fill(mine(emoji) ? Theme.accentSoft : .clear))
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(emoji)
    }

    private func choose(_ emoji: String) {
        recentRaw = ([emoji] + recent.filter { $0 != emoji }).prefix(Self.recentLimit).joined(separator: " ")
        pick(emoji)
    }

    /// Each once, in order.
    static func once(_ list: [String]) -> [String] {
        var seen = Set<String>()
        return list.filter { seen.insert($0).inserted }
    }

    /// The emoji in what was typed or pasted, one per character as seen, in order and without repeats.
    static func emojisIn(_ text: String) -> [String] {
        var seen = Set<String>()
        return text.filter { ch in
            guard let first = ch.unicodeScalars.first else { return false }
            return first.properties.isEmojiPresentation || (first.properties.isEmoji && ch.unicodeScalars.count > 1)
        }
        .map(String.init)
        .filter { seen.insert($0).inserted }
    }
}

/// Offers its child at most a share of the width, and is as wide as the child then is: a bubble fits its words, up to
/// 85% of the column, matching the web's `max-width: 85%`.
struct MaxWidth: Layout {
    var fraction: CGFloat
    var limit: CGFloat = .infinity

    private func offer(_ proposal: ProposedViewSize) -> ProposedViewSize {
        guard let w = proposal.width, w.isFinite else { return ProposedViewSize(width: limit.isFinite ? limit : nil, height: proposal.height) }
        return ProposedViewSize(width: min(limit, w * fraction), height: proposal.height)
    }

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        subviews.first?.sizeThatFits(offer(proposal)) ?? .zero
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        subviews.first?.place(at: bounds.origin, proposal: ProposedViewSize(width: bounds.width, height: bounds.height))
    }
}

/// A bubble's parts, one under another, as wide as the widest. The last, its bottom row, fills that width, so the time is
/// at the bubble's right edge however short the row is (`FlowLayout.fills`); asked how wide it is with no width
/// offered, it says what it needs.
struct BubbleColumn: Layout {
    var spacing: CGFloat
    /// Expands to the proposed width so text/meta under edge-to-edge top media spans the media's width.
    var fillProposal: Bool = false

    private func width(_ proposal: ProposedViewSize, _ subviews: Subviews) -> CGFloat {
        let most = proposal.width ?? .infinity
        let offer = ProposedViewSize(width: proposal.width, height: nil)
        let natural = min(most, subviews.indices.map { subviews[$0].sizeThatFits($0 == subviews.count - 1 ? .unspecified : offer).width }.max() ?? 0)
        if fillProposal, let pw = proposal.width, pw.isFinite {
            return max(natural, min(most, pw))
        }
        return natural
    }

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let width = width(proposal, subviews)
        let heights = subviews.map { $0.sizeThatFits(ProposedViewSize(width: width, height: nil)).height }
        return CGSize(width: width, height: heights.reduce(0, +) + spacing * CGFloat(max(0, heights.count - 1)))
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        let offer = ProposedViewSize(width: bounds.width, height: nil)
        var y = bounds.minY
        for view in subviews {
            view.place(at: CGPoint(x: bounds.minX, y: y), proposal: offer)
            y += view.sizeThatFits(offer).height + spacing
        }
    }
}

/// Lays its children out in rows, wrapping, as the web's flex-wrap.
struct FlowLayout: Layout {
    var spacing: CGFloat = 6
    /// Whether each is told how wide a row is, for photos, which fit themselves to it.
    var fits = false
    /// Whether it takes all the width it's offered, what follows its Spacer at the right edge on every row.
    var fills = false

    private func offer(_ width: CGFloat) -> ProposedViewSize { fits ? ProposedViewSize(width: width, height: nil) : .unspecified }

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let rows = arrange(width: proposal.width ?? .infinity, subviews)
        let height = rows.map(\.height).reduce(0, +) + spacing * CGFloat(max(0, rows.count - 1))
        // As wide as what's in it, so a bubble fits its words, as the web's.
        let width = rows.map(\.width).max() ?? 0
        let offered = proposal.width ?? width
        return CGSize(width: fills && offered.isFinite ? offered : min(offered, width), height: height)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        var y = bounds.minY
        let spacer = subviews.firstIndex { $0.priority < 0 }
        for row in arrange(width: bounds.width, subviews) {
            let pushed = fills && spacer.map { (row.items.first ?? 0) > $0 } == true
            var x = pushed ? max(bounds.minX, bounds.maxX - row.width) : bounds.minX
            // A Spacer pushes what follows it to the right edge.
            let flexible = row.items.filter { subviews[$0].priority < 0 }.count
            let extra = flexible > 0 ? (bounds.width - row.width) / CGFloat(flexible) : 0
            for i in row.items {
                let size = subviews[i].sizeThatFits(offer(bounds.width))
                if subviews[i].priority < 0 {
                    x += extra + size.width + spacing
                    continue
                }
                subviews[i].place(at: CGPoint(x: x, y: y + (row.height - size.height) / 2), proposal: offer(bounds.width))
                x += size.width + spacing
            }
            y += row.height + spacing
        }
    }

    struct Row {
        var items: [Int] = []
        var width: CGFloat = 0
        var height: CGFloat = 0
    }

    private func arrange(width: CGFloat, _ subviews: Subviews) -> [Row] {
        var rows: [Row] = [Row()]
        for i in subviews.indices {
            let size = subviews[i].sizeThatFits(offer(width))
            let add = (rows[rows.count - 1].items.isEmpty ? 0 : spacing) + size.width
            if rows[rows.count - 1].width + add > width && !rows[rows.count - 1].items.isEmpty {
                rows.append(Row())
            }
            let gap = rows[rows.count - 1].items.isEmpty ? 0 : spacing
            rows[rows.count - 1].items.append(i)
            rows[rows.count - 1].width += gap + size.width
            rows[rows.count - 1].height = max(rows[rows.count - 1].height, size.height)
        }
        return rows
    }
}

#if os(macOS)
/// The menu of several picked entries, as the web's: Copy, Cut and Stop selecting; Archive (or Unarchive) and Move to
/// Trash for those this account may change.
struct SeveralMenu: View {
    @Environment(AppModel.self) private var model
    @Environment(WindowState.self) private var window
    let ids: [String]
    let stop: () -> Void

    var body: some View {
        let cards = ids.compactMap { model.card($0) }.sorted { $0.createdAt < $1.createdAt }
        let forwardable = Forwarding.forwardableCards(cards)
        let canForward = !model.viewOnly && !forwardable.isEmpty && model.hasForwardDestinations
        let copyable = cards.filter { !$0.viewOnce }
        let manageable = cards.filter(model.canManage)
        let archivable = manageable.filter { !$0.viewOnce }
        let pinnable = cards.filter { !$0.archived && !$0.template && !$0.viewOnce && model.canPin($0) }
        let pinning = pinnable.contains { $0.pinnedAt == nil }
        let archiving = archivable.contains { !$0.archived }
        Section("\(cards.count) selected") {
            if !copyable.isEmpty {
                Button { Clipboard.copyEntries(copyable, model: model) } label: { Label("Copy", systemImage: "doc.on.doc") }
            }
            if canForward {
                Button {
                    window.panel = .forward(forwardable.map(\.id))
                } label: { Label("Forward to…", systemImage: "arrowshape.turn.up.right") }
            }
            if !archivable.isEmpty {
                Button {
                    Clipboard.copyEntries(archivable, model: model, announce: false)
                    stop()
                    model.trash(archivable.map(\.id))
                } label: { Label("Cut", systemImage: "scissors") }
            }
            Button(action: stop) { Label("Stop selecting", systemImage: "checkmark") }
        }
        if !pinnable.isEmpty || !manageable.isEmpty {
            Section {
                if !pinnable.isEmpty {
                    Button {
                        stop()
                        model.pin(pinnable, pinning)
                    } label: { Label(pinning ? "Pin" : "Unpin", systemImage: pinning ? "pin" : "pin.slash") }
                }
                if !archivable.isEmpty {
                    Button { stop(); model.archive(archivable.map(\.id), archiving) } label: { Label(archiving ? "Archive" : "Unarchive", systemImage: "archivebox") }
                }
                if !manageable.isEmpty {
                    Button(role: .destructive) { stop(); model.trash(manageable.map(\.id)) } label: { Label("Move to Trash", systemImage: "trash") }
                    if model.telegram.isConnected,
                       manageable.contains(where: model.canDeleteInTelegram) {
                        Button { stop(); model.trash(manageable.map(\.id), keepInTelegram: true) } label: { Label("Remove here only", systemImage: "trash") }
                    }
                }
            }
        }
    }
}
#endif

#if os(macOS)
/// The keys held now, as the web reads them from its events: a double-click with one held doesn't open, and Shift or
/// Cmd at the start of a box drag adds to what's picked.
enum PickKeys {
    static var held: NSEvent.ModifierFlags { NSEvent.modifierFlags.intersection(.deviceIndependentFlagsMask) }
    static var none: Bool { held.intersection([.command, .shift, .option, .control]).isEmpty }
    static var adding: Bool { !held.intersection([.command, .shift]).isEmpty }
}
#endif

/// Placeholder preview for Telegram media still downloading in the background.
private struct ComingMediaPreview: View {
    @Environment(AppModel.self) private var model
    let tg: TelegramSource
    let coming: TelegramComing
    @State private var previewImage: PlatformImage?

    var body: some View {
        Group {
            if coming.look == MediaLook.round.rawValue {
                ZStack {
                    mediaBackdrop
                    loadingPill("Loading video message…")
                }
                .frame(width: 220, height: 220)
                .clipShape(Circle())
            } else if coming.look == MediaLook.sticker.rawValue {
                ZStack {
                    mediaBackdrop
                    loadingPill("Loading sticker…")
                }
                .frame(width: 160, height: 160)
                .clipShape(RoundedRectangle(cornerRadius: 12))
            } else if coming.kind == "photo" || coming.kind == "video" {
                let ratio: Double? = {
                    if let w = coming.width, let h = coming.height, w > 0, h > 0 { return Double(w) / Double(h) }
                    return nil
                }()
                let shape = StreamPhotoLayout.aloneShape(ratio)
                let aspect = StreamMediaSizing.displayAspectRatio(for: shape)
                let label = coming.look == MediaLook.gif.rawValue
                    ? "Loading GIF…"
                    : (coming.kind == "video" ? "Loading video…" : "Loading photo…")
                ZStack {
                    mediaBackdrop
                    loadingPill(label)
                }
                .aspectRatio(aspect, contentMode: .fit)
                .frame(maxWidth: CGFloat(shape.width), maxHeight: CGFloat(StreamPhotoLayout.mostTall))
                .clipShape(RoundedRectangle(cornerRadius: 12))
            } else if coming.kind == "voice" || coming.kind == "audio" {
                HStack(spacing: 8) {
                    Image(systemName: "waveform")
                        .foregroundStyle(Theme.accent)
                    ProgressView().controlSize(.small)
                    Text(coming.kind == "voice" ? "Loading voice message…" : "Loading audio…")
                        .font(.caption.weight(.medium))
                        .foregroundStyle(Theme.muted)
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 10)
                .background(Theme.sunken, in: RoundedRectangle(cornerRadius: 10))
            } else {
                HStack(spacing: 8) {
                    Image(systemName: "doc")
                        .foregroundStyle(Theme.muted)
                    ProgressView().controlSize(.small)
                    Text("Loading file…")
                        .font(.caption.weight(.medium))
                        .foregroundStyle(Theme.muted)
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 10)
                .background(Theme.sunken, in: RoundedRectangle(cornerRadius: 10))
            }
        }
        .task(id: coming.thumb) {
            guard let dataURL = coming.thumb, let raw = Doc.decodeDataImage(dataURL) else {
                previewImage = nil
                return
            }
            previewImage = PlatformImage(data: raw)
        }
        .onAppear {
            model.telegram.reportOnScreen(chatId: tg.chat, msgId: tg.id)
        }
    }

    @ViewBuilder
    private var mediaBackdrop: some View {
        if let img = previewImage {
            Image(platform: img)
                .resizable()
                .scaledToFill()
                .blur(radius: 10)
        } else {
            Rectangle().fill(Theme.sunken)
        }
    }

    private func loadingPill(_ text: String) -> some View {
        HStack(spacing: 6) {
            ProgressView().controlSize(.small)
            Text(text)
                .font(.caption.weight(.medium))
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 6)
        .background(.ultraThinMaterial, in: Capsule())
    }
}
