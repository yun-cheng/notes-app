import NotesKit
import PhotosUI
import SwiftUI
import UniformTypeIdentifiers

enum DocFormatAction: Equatable {
    case bold, italic, underline, strike
    case heading, checklist, tick, bullet, ordered, quote, code, hide
}

struct DocFormatTrigger: Equatable {
    // Unique ID ensures `.onChange(of: formatTrigger)` still fires when the same action is tapped twice in a row.
    let id = UUID()
    let action: DocFormatAction
}

/// Docked rich-text formatting toolbar shown when Aa is active.
struct DocFormatBar: View {
    @Binding var showHidden: Bool
    let onAction: (DocFormatAction) -> Void

    var body: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 4) {
                textButton("B", weight: .bold, help: "Bold") { onAction(.bold) }
                textButton("I", italic: true, help: "Italic") { onAction(.italic) }
                textButton("U", underline: true, help: "Underline") { onAction(.underline) }
                textButton("S", strike: true, help: "Strikethrough") { onAction(.strike) }
                Divider().frame(height: 16).padding(.horizontal, 2)
                iconButton("textformat.size", help: "Heading") { onAction(.heading) }
                iconButton("checklist", help: "Checklist") { onAction(.checklist) }
                iconButton("checkmark.square", help: "Tick") { onAction(.tick) }
                iconButton("list.bullet", help: "Bulleted list") { onAction(.bullet) }
                iconButton("list.number", help: "Numbered list") { onAction(.ordered) }
                iconButton("text.quote", help: "Quote") { onAction(.quote) }
                iconButton("chevron.left.forwardslash.chevron.right", help: "Code (⌘E)") { onAction(.code) }
                iconButton("eye.slash", help: "Hide the selected words") { onAction(.hide) }
                iconButton(showHidden ? "eye" : "eye.circle", help: showHidden ? "Cover hidden words" : "Show hidden words") { showHidden.toggle() }
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 6)
        }
        .buttonStyle(.plain)
        .foregroundStyle(Theme.text)
        .background(Theme.surface)
    }

    private func textButton(_ label: String, weight: Font.Weight = .medium, italic: Bool = false, underline: Bool = false, strike: Bool = false, help: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Text(label)
                .font(.system(size: 14, weight: weight))
                .italic(italic)
                .underline(underline)
                .strikethrough(strike)
                .frame(width: 28, height: 28)
                .background(RoundedRectangle(cornerRadius: 6).fill(Theme.sunken.opacity(0.6)))
        }
        .help(help)
        .accessibilityLabel(help)
    }

    private func iconButton(_ systemImage: String, help: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Image(systemName: systemImage)
                .font(.system(size: 14))
                .frame(width: 28, height: 28)
                .contentShape(Rectangle())
        }
        .foregroundStyle(Theme.muted)
        .help(help)
        .accessibilityLabel(help)
    }
}

/// Edits a card body as rich text. Lists continue when Return is pressed, and end on an empty item. With the entry
/// it's in (`card`), its photos, videos, voice messages and files show where they are in the text, as the web's editor
/// shows them, each with its menu (and Remove, where it can be changed), the text around them edited as before;
/// without it they're named in the text ([Photo], [File: name]).
struct DocEditor: View {
    let editable: Bool
    var formatTrigger: DocFormatTrigger? = nil
    @Binding var showHidden: Bool
    var placeholder = ""
    var card: Card? = nil
    var saveDelayMs: Int = 400
    var isScheduled: Bool = false
    var flushBox: DocFlushBox? = nil
    var onDirtyChange: ((Bool) -> Void)? = nil
    let content: JSONValue
    let titleOf: (String, String) -> String
    let onSave: (JSONValue) -> Void
    /// The page, as stretches of text and the attachments between them.
    @State private var parts: [DocPart]
    @State private var pendingSave: Task<Void, Never>?
    /// What the page reads back as when last saved (or as opened), so a close with no edits saves nothing.
    @State private var saved: JSONValue?
    @State private var beforeLockToken: UUID?
    @State private var selfFlushBox = DocFlushBox()
    @FocusState private var focus: UUID?
    /// The stretch of text the formatting buttons act on: the one last typed in.
    @State private var current: UUID?
    @Environment(\.fontResolutionContext) private var fontContext
    @Environment(\.dynamicTypeSize) private var systemDynamicTypeSize
    @Environment(\.scenePhase) private var scenePhase
    @Environment(AppModel.self) private var model
    @Environment(WindowState.self) private var window

    /// The last paste while the text is still as it left it, offered in the other distinct styles (`PasteStyle`).
    @State private var pasted: PasteOffer?
    /// Part currently receiving a programmatic text edit (paste, backticks, slash) so `.onChange` doesn't re-enter.
    @State private var ignoringChangeForPart: UUID?
    /// Inline note-link picker opened from `/link` in the slash menu, targeting this text part.
    @State private var linkingPartId: UUID?
    @State private var linkQuery = ""
    /// Photo/video picker opened from `/photo` in the slash menu, inserting after this text part.
    @State private var pickingPhoto = false
    @State private var photoInsertPartId: UUID?
    @State private var pickedMedia: [PhotosPickerItem] = []

    private struct PasteOffer {
        let partId: UUID
        let clip: PastedClip
        var style: PasteStyle
        let styles: [PasteStyle]
        let start: Int
        var length: Int
    }

    init(content: JSONValue, editable: Bool, titleOf: @escaping (String, String) -> String, formatTrigger: DocFormatTrigger? = nil, showHidden: Binding<Bool> = .constant(false), placeholder: String = "", card: Card? = nil, saveDelayMs: Int = 400, isScheduled: Bool = false, flushBox: DocFlushBox? = nil, onDirtyChange: ((Bool) -> Void)? = nil, onSave: @escaping (JSONValue) -> Void) {
        self.editable = editable
        self.formatTrigger = formatTrigger
        self._showHidden = showHidden
        self.placeholder = placeholder
        self.card = card
        self.saveDelayMs = saveDelayMs
        self.isScheduled = isScheduled
        self.flushBox = flushBox
        self.onDirtyChange = onDirtyChange
        self.content = content
        self.titleOf = titleOf
        self.onSave = onSave
        _parts = State(initialValue: DocPart.split(content, inline: card != nil, titleOf: titleOf, showHidden: showHidden.wrappedValue))
    }

    /// Selected words in an editable text part, when the entry can be quoted in a reply.
    private var selectedReplyQuote: String? {
        guard editable, !isScheduled, let card, !model.viewOnly, !card.archived, !card.deleted, !card.isService else { return nil }
        var candidates = parts.filter(\.isText)
        if let idx = candidates.firstIndex(where: { $0.id == current }), idx > 0 {
            candidates.insert(candidates.remove(at: idx), at: 0)
        }
        for part in candidates {
            guard case .ranges(let ranges) = part.selection.indices(in: part.doc.text) else { continue }
            let raw = ranges.ranges.map { String(part.doc.text[$0].characters) }.joined(separator: " ")
            if let quote = CardReply.normalizeQuote(raw) { return quote }
        }
        return nil
    }

    private var activeSlash: (partId: UUID, query: String)? {
        guard editable else { return nil }
        let activeId = focus ?? current
        guard let part = parts.first(where: { $0.id == activeId && $0.isText })
            ?? (parts.count == 1 && parts[0].isText ? parts[0] : nil) else { return nil }
        guard let hit = Self.slashTrigger(in: part.doc.text, selection: part.selection) else { return nil }
        return (part.id, hit.query)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            ForEach($parts) { $part in
                if let node = part.node, let card {
                    InlineAttachment(node: node, card: card, media: Doc.media(content), isScheduled: isScheduled, remove: editable ? { remove(part.id) } : nil)
                } else if let cb = part.codeBlock {
                    if editable {
                        CodeBlockEditor(
                            language: Binding(
                                get: { part.codeBlock?.language },
                                set: {
                                    part.codeBlock?.language = $0
                                    scheduleSave()
                                }
                            ),
                            code: Binding(
                                get: { part.codeBlock?.code ?? "" },
                                set: {
                                    part.codeBlock?.code = $0
                                    scheduleSave()
                                }
                            ),
                            focused: $focus,
                            partId: part.id,
                            onUnwrap: { unwrapCodeBlock(part.id) },
                            onRemove: { remove(part.id) }
                        )
                    } else {
                        CodeSnippet(text: cb.code, language: cb.language)
                    }
                } else if editable {
                    TextEditor(text: $part.doc.text, selection: $part.selection)
                        .foregroundStyle(Theme.text)
                        .scrollContentBackground(.hidden)
                        .scrollDisabled(true)
                        .focused($focus, equals: part.id)
                        .overlay(alignment: .topLeading) {
                            if parts.count == 1 && part.doc.text.characters.isEmpty && !placeholder.isEmpty {
                                Text(placeholder).foregroundStyle(Theme.muted.opacity(0.7)).padding(.leading, 5).padding(.top, 1).allowsHitTesting(false)
                            }
                        }
                        .onChange(of: part.doc.text) { old, new in
                            current = part.id
                            defer { scheduleSave() }
                            if ignoringChangeForPart == part.id {
                                ignoringChangeForPart = nil
                                return
                            }
                            if pasteArrived(part.id, old: old, new: new) { return }
                            pasted = nil
                            guard let insertion = Self.singleInsertedChar(old: old, new: new) else { return }
                            if insertion.char == "`", handleInlineBacktick(part.id, at: insertion.offset) { return }
                            if insertion.char == "\n" {
                                if convertCodeFenceOnReturn(part.id, new: new, newlineOffset: insertion.offset) { return }
                                continueList(part.id, new: new, newlineOffset: insertion.offset)
                            }
                        }
                } else if !(parts.count > 1 && part.doc.text.characters.isEmpty) {
                    #if os(macOS)
                    BubbleWords(text: part.doc.text, toggleHidden: { _ in })
                        .environment(\.bubbleClicks, card.map { BubbleClicks(card: $0, picking: false) })
                        .frame(maxWidth: .infinity, alignment: .leading)
                    #else
                    IOSBubbleWords(text: part.doc.text, card: card, toggleHidden: { _ in })
                        .frame(maxWidth: .infinity, alignment: .leading)
                    #endif
                }
            }
            if let slash = activeSlash {
                let items = DocSlashItem.matching(slash.query, canAddPhoto: card != nil)
                if !items.isEmpty {
                    DocSlashMenu(items: items) { item in
                        applySlash(item, in: slash.partId)
                    }
                }
            }
            if let linkTargetPart = linkingPartId, editable {
                DocNoteLinkPicker(
                    query: $linkQuery,
                    excludingId: card?.id,
                    onPick: { target in
                        insertCardLink(target, in: linkTargetPart)
                        linkingPartId = nil
                        linkQuery = ""
                    },
                    onCancel: {
                        linkingPartId = nil
                        linkQuery = ""
                    }
                )
            }
            if let quote = selectedReplyQuote, let card {
                Button {
                    window.startReply(to: card, quote: quote)
                } label: {
                    Label("Reply to selection", systemImage: "arrowshape.turn.up.left")
                        .font(.caption.weight(.medium))
                }
                .buttonStyle(.bordered)
                .controlSize(.small)
            }
            if editable, let pasted, pasted.styles.count > 1 {
                PasteChoiceChip(style: pasted.style, styles: pasted.styles, pick: { repaste($0) }, dismiss: { self.pasted = nil })
            }
        }
        .font(DocText.bodyFont)
        .dynamicTypeSize(DisplayPrefs.shared.adjustedDynamicTypeSize(from: systemDynamicTypeSize))
        .onChange(of: focus) { _, id in if let id { current = id } }
        .onChange(of: formatTrigger) { _, trigger in
            guard let trigger else { return }
            runFormat(trigger.action)
        }
        .onChange(of: showHidden) { _, shown in
            for i in parts.indices where parts[i].isText { Self.dress(&parts[i].doc.text, showHidden: shown) }
        }
        // Changed elsewhere while open (Undo/Redo, Version History restore, remote sync, or attachment transcript update).
        .onChange(of: content) { _, new in refresh(from: new) }
        .onChange(of: editable) { _, _ in
            selfFlushBox.flush = { saveNow() }
            flushBox?.flush = { saveNow() }
        }
        .onChange(of: scenePhase) { _, phase in
            if phase != .active { saveNow() }
        }
        .onAppear {
            if saved == nil { saved = output() }
            selfFlushBox.flush = { saveNow() }
            flushBox?.flush = { saveNow() }
            if beforeLockToken == nil {
                let box = selfFlushBox
                beforeLockToken = model.registerBeforeLockFlush { box.flush?() }
            }
        }
        .onDisappear {
            if let token = beforeLockToken {
                model.unregisterBeforeLockFlush(token)
                beforeLockToken = nil
            }
            selfFlushBox.flush = nil
            flushBox?.flush = nil
            saveNow()
        }
        .background {
            if editable {
                Button("Code") { toggleCode() }
                    .keyboardShortcut("e", modifiers: [.command])
                    .frame(width: 0, height: 0)
                    .opacity(0)
                    .accessibilityHidden(true)
                Button("Hide") { hide() }
                    .keyboardShortcut("h", modifiers: [.command, .shift])
                    .frame(width: 0, height: 0)
                    .opacity(0)
                    .accessibilityHidden(true)
            }
        }
        .photosPicker(isPresented: $pickingPhoto, selection: $pickedMedia, maxSelectionCount: 5, matching: .any(of: [.images, .videos]))
        .onChange(of: pickedMedia) { _, items in
            guard !items.isEmpty, let card else { return }
            let targetPart = photoInsertPartId
            pickedMedia = []
            photoInsertPartId = nil
            Task { await appendPickedMedia(items, card: card, after: targetPart) }
        }
    }

    /// Builds a TipTap `codeBlock` node matching `DocText`'s serialization format.
    static func codeBlockNode(language: String?, code: String) -> JSONValue {
        let trimmed = language?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        var node: JSONValue = ["type": "codeBlock", "attrs": ["language": trimmed.isEmpty ? nil : .string(trimmed)]]
        if !code.isEmpty { node["content"] = [["type": "text", "text": .string(code)]] }
        return node
    }

    /// The page as it reads back: each stretch of text, code blocks, and attachments between them. A stretch left empty
    /// beside an attachment or code block adds nothing.
    private func output() -> JSONValue {
        if parts.count == 1, parts[0].isText { return parts[0].doc.doc(in: fontContext) }
        var out: [JSONValue] = []
        for part in parts {
            if let node = part.node { out.append(node); continue }
            if let cb = part.codeBlock { out.append(Self.codeBlockNode(language: cb.language, code: cb.code)); continue }
            let blocks = part.doc.doc(in: fontContext)["content"]?.arrayValue ?? []
            if blocks != [["type": "paragraph"]] { out += blocks }
        }
        return ["type": "doc", "content": .array(out.isEmpty ? [["type": "paragraph"]] : out)]
    }

    /// Takes an attachment or code block out of the page, joining the text around it.
    private func remove(_ id: UUID) {
        guard let i = parts.firstIndex(where: { $0.id == id }) else { return }
        ignoringChangeForPart = nil
        parts.remove(at: i)
        let joined = output()
        parts = DocPart.split(joined, inline: card != nil, titleOf: titleOf, showHidden: showHidden)
        if !parts.contains(where: { $0.id == current }) { current = parts.first(where: \.isText)?.id }
        saveNow()
    }

    /// Converts a code block back into plain text lines in place.
    private func unwrapCodeBlock(_ id: UUID) {
        guard let i = parts.firstIndex(where: { $0.id == id }), let cb = parts[i].codeBlock else { return }
        ignoringChangeForPart = nil
        let plain = DocText(doc: Doc.fromText(cb.code), titleOf: titleOf)
        parts[i] = DocPart(doc: plain)
        let joined = output()
        parts = DocPart.split(joined, inline: card != nil, titleOf: titleOf, showHidden: showHidden)
        if !parts.contains(where: { $0.id == current }) { current = parts.first(where: \.isText)?.id }
        saveNow()
    }

    /// Whether an incoming `content` update from the model (Undo/Redo, Version History restore, or remote sync)
    /// should rebuild the editor's `parts` rather than only patching attachment metadata.
    nonisolated static func shouldRebuildParts(
        incoming: JSONValue,
        saved: JSONValue?,
        currentOutput: JSONValue,
        hasPendingSave: Bool
    ) -> Bool {
        guard incoming != currentOutput else { return false }
        guard !hasPendingSave else { return false }
        guard let saved else { return true }
        return saved == currentOutput
    }

    /// Rebuilds the editor on external changes (Undo/Redo, version restore, remote sync) when no local edits are in
    /// flight; otherwise merges updated attachment metadata (such as voice transcripts) without clobbering typing.
    private func refresh(from content: JSONValue) {
        let currentOut = output()
        if Self.shouldRebuildParts(
            incoming: content,
            saved: saved,
            currentOutput: currentOut,
            hasPendingSave: pendingSave != nil
        ) {
            ignoringChangeForPart = nil
            pasted = nil
            parts = DocPart.split(content, inline: card != nil, titleOf: titleOf, showHidden: showHidden)
            if !parts.contains(where: { $0.id == current }) {
                current = parts.first(where: \.isText)?.id
            }
            saved = output()
            onDirtyChange?(false)
            return
        }
        var latest: [String: JSONValue] = [:]
        for node in content["content"]?.arrayValue ?? [] {
            if let id = node["attrs"]?["id"]?.stringValue { latest[id] = node }
        }
        let unchanged = saved == currentOut
        for i in parts.indices {
            guard let node = parts[i].node, let id = node["attrs"]?["id"]?.stringValue, let now = latest[id], now != node else { continue }
            parts[i].node = now
        }
        if unchanged { saved = output() }
    }

    /// A paste the editor just took in its own way: re-applied in the style Settings picks, with its other distinct
    /// styles offered via `PasteChoiceChip`. Reads directly from the inserted `AttributedString` (never touching the
    /// system clipboard, so iOS never shows an "Allow Paste?" prompt). Inside a code block, text stays as it is.
    private func pasteArrived(_ partId: UUID, old: AttributedString, new: AttributedString) -> Bool {
        let o = Array(old.characters), n = Array(new.characters)
        var p = 0
        while p < o.count, p < n.count, o[p] == n[p] { p += 1 }
        var q = 0
        while q < o.count - p, q < n.count - p, o[o.count - 1 - q] == n[n.count - 1 - q] { q += 1 }
        let insertedCount = n.count - p - q
        guard insertedCount >= 2 else { return false }
        let fences = String(n[0..<p]).components(separatedBy: "\n").filter { $0.hasPrefix("```") }.count
        guard fences % 2 == 0 else { return false }
        let startIdx = new.characters.index(new.startIndex, offsetBy: p)
        let endIdx = new.characters.index(startIdx, offsetBy: insertedCount)
        let slice = AttributedString(new[startIdx..<endIdx])
        let clip = PastedClip(inserted: slice, fontContext: fontContext)
        // Autocorrect, QuickType, dictation and Undo put in more than one character too, but in the formatting of the
        // text around it, as typing does: only a stretch formatted unlike its neighbour, or reading as Markdown, is
        // taken for a paste.
        if !clip.hasMarkdown, let at = p > 0 ? p - 1 : (p + insertedCount < n.count ? p + insertedCount : nil) {
            let i = new.characters.index(new.startIndex, offsetBy: at)
            let around = new[i..<new.characters.index(after: i)].runs.first?.attributes
            if slice.runs.allSatisfy({ $0.attributes == around }) { return false }
        }
        let style = PasteStyle.chosen
        let styles = clip.distinct(from: style)
        guard styles.count > 1 else { return false }
        let length = put(clip.styled(style, titleOf: titleOf), in: partId, at: p, replacing: insertedCount)
        pasted = PasteOffer(partId: partId, clip: clip, style: style, styles: styles, start: p, length: length)
        return true
    }

    /// Re-applies the last paste in another style while nothing has been typed since.
    private func repaste(_ style: PasteStyle) {
        guard let offer = pasted else { return }
        let length = put(offer.clip.styled(style, titleOf: titleOf), in: offer.partId, at: offer.start, replacing: offer.length)
        pasted?.length = length
        pasted?.style = style
    }

    /// Replaces `length` characters at `start` in `partId` with `styled`, placing the cursor after it.
    private func put(_ styled: AttributedString, in partId: UUID, at start: Int, replacing length: Int) -> Int {
        ignoringChangeForPart = partId
        edit(partId) { text, selection in
            let safeStart = min(start, text.characters.count)
            let safeLen = min(length, text.characters.count - safeStart)
            let a = text.characters.index(text.startIndex, offsetBy: safeStart)
            let b = text.characters.index(a, offsetBy: safeLen)
            text.replaceSubrange(a..<b, with: styled)
            Self.dress(&text, showHidden: showHidden)
            let end = text.characters.index(text.startIndex, offsetBy: min(safeStart + styled.characters.count, text.characters.count))
            selection = AttributedTextSelection(range: end..<end)
        }
        return styled.characters.count
    }

    /// Edits the stretch of text with this ID, keeping its selection with the change.
    private func edit(_ id: UUID?, _ change: (inout AttributedString, inout AttributedTextSelection) -> Void) {
        guard let i = parts.firstIndex(where: { $0.id == id && $0.isText }) ?? parts.lastIndex(where: \.isText) else { return }
        var text = parts[i].doc.text
        var selection = parts[i].selection
        change(&text, &selection)
        parts[i].doc.text = text
        parts[i].selection = selection
    }

    /// How the text looks, as the web editor shows it, without changing what it reads back as: a heading's # marks
    /// drawn as nothing (the space after them keeps the heading's size for what's typed there), a ticked box in the
    /// accent, hidden words covered unless shown, links in the accent, and everything else in `Theme.text`.
    static func dress(_ text: inout AttributedString, showHidden: Bool) {
        var start = text.startIndex
        while start < text.endIndex {
            var end = start
            while end < text.endIndex, text.characters[end] != "\n" { end = text.characters.index(after: end) }
            let line = String(text.characters[start..<end])
            let hashes = line.prefix { $0 == "#" }.count
            if (1...3).contains(hashes), line.dropFirst(hashes).hasPrefix(" ") {
                // Hide the trailing space too once text follows so headings align flush-left with body paragraphs;
                // keep the space at heading size only on an empty heading line so newly typed characters inherit it.
                let hideCount = line.count > hashes + 1 ? hashes + 1 : hashes
                let marks = start..<text.characters.index(start, offsetBy: hideCount)
                text[marks].font = .system(size: 0.1)
                text[marks].foregroundColor = .clear
            }
            if let task = DocText.taskMarker(line), task.checked {
                let box = text.characters.index(start, offsetBy: task.indent * 2)
                text[box..<text.characters.index(after: box)].foregroundColor = Theme.accent
            }
            start = end < text.endIndex ? text.characters.index(after: end) : end
        }
        for run in text.runs where run.backgroundColor != nil {
            text[run.range].foregroundColor = showHidden ? Theme.text : .clear
            text[run.range].backgroundColor = showHidden ? DocText.hiddenTint : Theme.muted.opacity(0.55)
        }
        // Every run gets a colour: iOS 26's TextEditor in a dark sheet draws a run with none in black. Links first, so
        // they keep the accent they'd otherwise take from having none.
        let linkRanges = text.runs.compactMap { $0.foregroundColor == nil && $0.link != nil ? $0.range : nil }
        for range in linkRanges {
            text[range].foregroundColor = Theme.accent
        }
        var defaults = AttributeContainer()
        defaults.foregroundColor = Theme.text
        text.mergeAttributes(defaults, mergePolicy: .keepCurrent)
    }

    private func scheduleSave() {
        pendingSave?.cancel()
        if saveDelayMs <= 0 {
            saveNow()
            return
        }
        onDirtyChange?(true)
        let delay = saveDelayMs
        pendingSave = Task {
            try? await Task.sleep(for: .milliseconds(delay))
            if !Task.isCancelled { saveNow() }
        }
    }

    private func saveNow() {
        pendingSave?.cancel()
        pendingSave = nil
        onDirtyChange?(false)
        guard editable else { return }
        let out = output()
        guard out != saved else { return }
        saved = out
        onSave(out)
    }

    private static func marker(_ s: String) -> AttributedString {
        var a = AttributedString(s)
        a.font = DocText.bodyFont
        a.foregroundColor = Theme.text
        return a
    }

    /// The start of the line holding the cursor.
    private static func lineStart(_ text: AttributedString, _ selection: AttributedTextSelection) -> AttributedString.Index? {
        let cursor: AttributedString.Index
        switch selection.indices(in: text) {
        case .insertionPoint(let i): cursor = i
        case .ranges(let ranges): guard let first = ranges.ranges.first else { return nil }; cursor = first.lowerBound
        }
        var i = cursor
        while i > text.startIndex {
            let before = text.characters.index(before: i)
            if text.characters[before] == "\n" { break }
            i = before
        }
        return i
    }

    /// If `new` differs from `old` by a single inserted character, returns its character offset and value.
    static func singleInsertedChar(old: AttributedString, new: AttributedString) -> (offset: Int, char: Character)? {
        var oi = old.startIndex
        var ni = new.startIndex
        var offset = 0
        while oi < old.endIndex, ni < new.endIndex, old.characters[oi] == new.characters[ni] {
            oi = old.characters.index(after: oi)
            ni = new.characters.index(after: ni)
            offset += 1
        }
        guard ni < new.endIndex else { return nil }
        let inserted = new.characters[ni]
        var tailN = new.characters.index(after: ni)
        var tailO = oi
        while tailO < old.endIndex, tailN < new.endIndex {
            guard old.characters[tailO] == new.characters[tailN] else { return nil }
            tailO = old.characters.index(after: tailO)
            tailN = new.characters.index(after: tailN)
        }
        guard tailO == old.endIndex, tailN == new.endIndex else { return nil }
        return (offset, inserted)
    }

    /// After Return on a list item, starts the next item, or ends the list if the item was empty.
    private func continueList(_ id: UUID, new: AttributedString, newlineOffset: Int) {
        guard parts.first(where: { $0.id == id })?.doc.text == new else { return }
        let (startOffset, line) = Self.lineBefore(offset: newlineOffset, in: new)
        // Ends the list: drops the empty item's line along with the Return just typed.
        func removeLine() {
            edit(id) { t, sel in
                let s = t.characters.index(t.startIndex, offsetBy: startOffset)
                let e = t.characters.index(t.startIndex, offsetBy: newlineOffset + 1)
                t.transform(updating: &sel) { text in text.removeSubrange(s..<e) }
            }
        }
        func startItem(_ next: String) {
            edit(id) { t, sel in
                let c = t.characters.index(t.startIndex, offsetBy: newlineOffset + 1)
                t.transform(updating: &sel) { text in text.insert(Self.marker(next), at: c) }
            }
        }
        if let task = DocText.taskMarker(line) {
            // A checklist goes on with a new box, or ends on an empty one.
            if line.dropFirst(task.length).trimmingCharacters(in: .whitespaces).isEmpty {
                removeLine()
            } else {
                startItem(String(repeating: "  ", count: task.indent) + "☐ ")
            }
            return
        }
        guard let marker = DocText.listMarker(line) else { return }
        if line.dropFirst(marker.length).trimmingCharacters(in: .whitespaces).isEmpty {
            removeLine()
            return
        }
        let indent = String(repeating: "  ", count: marker.indent)
        startItem(indent + (marker.ordered ? "\(marker.number + 1). " : "• "))
    }

    /// Returns the character offset of the line start and the text before `offset` on that line.
    private static func lineBefore(offset: Int, in text: AttributedString) -> (startOffset: Int, line: String) {
        let end = text.characters.index(text.startIndex, offsetBy: offset)
        var start = end
        while start > text.startIndex, text.characters[text.characters.index(before: start)] != "\n" {
            start = text.characters.index(before: start)
        }
        let startOffset = text.characters.distance(from: text.startIndex, to: start)
        return (startOffset, String(text.characters[start..<end]))
    }

    /// Ticks the checklist item on the cursor's line, or unticks it.
    private func tick() {
        edit(focus ?? current) { t, sel in
            guard let start = Self.lineStart(t, sel) else { return }
            let rest = String(t.characters[start...].prefix { $0 != "\n" })
            guard let task = DocText.taskMarker(rest) else { return }
            let at = t.characters.index(start, offsetBy: task.indent * 2)
            t.transform(updating: &sel) { text in
                let end = text.characters.index(at, offsetBy: 1)
                text.replaceSubrange(at..<end, with: Self.marker(task.checked ? "☐" : "☑"))
            }
            Self.dress(&t, showHidden: showHidden)
        }
    }

    private enum InlineTrait { case bold, italic }

    private func runFormat(_ action: DocFormatAction) {
        switch action {
        case .bold: toggleInlineTrait(.bold)
        case .italic: toggleInlineTrait(.italic)
        case .underline: toggleLineStyle(AttributeScopes.SwiftUIAttributes.UnderlineStyleAttribute.self)
        case .strike: toggleLineStyle(AttributeScopes.SwiftUIAttributes.StrikethroughStyleAttribute.self)
        case .heading: toggleMarker("## ")
        case .checklist: toggleMarker("☐ ")
        case .tick: tick()
        case .bullet: toggleMarker("• ")
        case .ordered: toggleMarker("1. ")
        case .quote: toggleMarker("> ")
        case .code: toggleCode()
        case .hide: hide()
        }
    }

    private func toggleInlineTrait(_ trait: InlineTrait) {
        let ctx = fontContext
        let shown = showHidden
        edit(focus ?? current) { t, sel in
            guard case .ranges(let ranges) = sel.indices(in: t) else { return }
            let nonEmpty = ranges.ranges.filter { !$0.isEmpty }
            guard !nonEmpty.isEmpty else { return }
            let enable = !Self.selectionHasTrait(trait, in: t, ranges: nonEmpty, context: ctx)
            t.transform(updating: &sel) { text in
                var cachedLineStart: AttributedString.Index?
                var cachedHeadingLevel = 0
                for range in nonEmpty {
                    let runSnapshots = text[range].runs.map { ($0.range, $0.font) }
                    for (runRange, runFont) in runSnapshots {
                        let resolved = runFont?.resolve(in: ctx)
                        let baseFont: Font
                        if resolved?.isMonospaced == true {
                            baseFont = Font.body.monospaced()
                        } else {
                            let line = Self.lineHeadingLevel(
                                at: runRange.lowerBound,
                                in: text,
                                cachedStart: cachedLineStart,
                                cachedLevel: cachedHeadingLevel
                            )
                            cachedLineStart = line.lineStart
                            cachedHeadingLevel = line.level
                            baseFont = line.level > 0 ? DocText.headingFont(line.level) : DocText.bodyFont
                        }
                        text[runRange].font = Self.fontApplying(trait, enabled: enable, to: baseFont, resolved: resolved)
                    }
                }
            }
            Self.dress(&t, showHidden: shown)
        }
    }

    private static func selectionHasTrait(
        _ trait: InlineTrait,
        in text: AttributedString,
        ranges: [Range<AttributedString.Index>],
        context: Font.Context
    ) -> Bool {
        ranges.allSatisfy { range in
            text[range].runs.allSatisfy { run in
                guard let resolved = run.font?.resolve(in: context) else { return false }
                return trait == .bold ? resolved.isBold : resolved.isItalic
            }
        }
    }

    private static func lineHeadingLevel(
        at pos: AttributedString.Index,
        in text: AttributedString,
        cachedStart: AttributedString.Index?,
        cachedLevel: Int
    ) -> (lineStart: AttributedString.Index, level: Int) {
        var start = pos
        while start > text.startIndex, text.characters[text.characters.index(before: start)] != "\n" {
            start = text.characters.index(before: start)
        }
        if start == cachedStart { return (start, cachedLevel) }
        var cur = start
        var hashes = 0
        while hashes < 3, cur < text.endIndex, text.characters[cur] == "#" {
            hashes += 1
            cur = text.characters.index(after: cur)
        }
        let level = (hashes > 0 && cur < text.endIndex && text.characters[cur] == " ") ? hashes : 0
        return (start, level)
    }

    private static func fontApplying(_ trait: InlineTrait, enabled: Bool, to base: Font, resolved: Font.Resolved?) -> Font {
        let nextBold = trait == .bold ? enabled : (resolved?.isBold == true)
        let nextItalic = trait == .italic ? enabled : (resolved?.isItalic == true)
        var font = base
        if nextBold { font = font.bold() }
        if nextItalic { font = font.italic() }
        return font
    }

    private func toggleLineStyle<K: AttributedStringKey>(_ key: K.Type) where K.Value == Text.LineStyle {
        edit(focus ?? current) { t, sel in
            guard case .ranges(let ranges) = sel.indices(in: t) else { return }
            let nonEmpty = ranges.ranges.filter { !$0.isEmpty }
            guard !nonEmpty.isEmpty else { return }
            let enable = !nonEmpty.allSatisfy { range in
                t[range].runs.allSatisfy { $0[K.self] != nil }
            }
            t.transform(updating: &sel) { text in
                for range in nonEmpty {
                    text[range][K.self] = enable ? .single : nil
                }
            }
        }
    }

    /// Hides the selected words under dots in the bubble, as the web's Hide, or shows them again.
    private func hide() {
        let shown = showHidden
        edit(focus ?? current) { t, sel in
            guard case .ranges(let ranges) = sel.indices(in: t) else { return }
            t.transform(updating: &sel) { text in
                for range in ranges.ranges {
                    let hidden = text[range].runs.allSatisfy { $0.backgroundColor != nil }
                    text[range].backgroundColor = hidden ? nil : DocText.hiddenTint
                    if hidden { text[range].foregroundColor = nil }
                }
            }
            Self.dress(&t, showHidden: shown)
        }
    }

    /// Toggles inline code on a single-line selection, or turns the current line / selection into a code block.
    private func toggleCode() {
        let activeId = focus ?? current
        if let activeId, let idx = parts.firstIndex(where: { $0.id == activeId }), parts[idx].codeBlock != nil {
            unwrapCodeBlock(activeId)
            return
        }
        guard let idx = parts.firstIndex(where: { $0.id == activeId && $0.isText }) ?? parts.lastIndex(where: \.isText) else { return }
        let partId = parts[idx].id
        let text = parts[idx].doc.text
        let sel = parts[idx].selection
        if case .ranges(let ranges) = sel.indices(in: text),
           let first = ranges.ranges.first,
           ranges.ranges.count == 1,
           !first.isEmpty,
           !String(text[first].characters).contains("\n") {
            let allMono = text[first].runs.allSatisfy { $0.font?.resolve(in: fontContext).isMonospaced == true }
            ignoringChangeForPart = partId
            edit(partId) { t, selection in
                t.transform(updating: &selection) { attributed in
                    attributed[first].font = allMono ? DocText.bodyFont : Font.body.monospaced()
                }
            }
            scheduleSave()
            return
        }
        insertCodeBlock(from: partId, language: nil)
    }

    /// Splits a text part around a new code block: with `initialCode`, an empty block at the cursor that keeps all the
    /// text around it; otherwise the cursor's line(s) become the block. One newline each side joins it to its
    /// neighbors and is dropped; `before` / `after` are nil when there's no text on that side.
    static func codeBlockSplit(
        _ text: AttributedString,
        selection: AttributedTextSelection,
        initialCode: String?
    ) -> (before: AttributedString?, code: String, after: AttributedString?) {
        let cut: (start: AttributedString.Index, end: AttributedString.Index, code: String)
        if let initialCode {
            let cursor: AttributedString.Index = switch selection.indices(in: text) {
            case .insertionPoint(let p): p
            case .ranges(let ranges): ranges.ranges.first?.lowerBound ?? text.endIndex
            }
            cut = (cursor, cursor, initialCode)
        } else {
            let lineStart = Self.lineStart(text, selection) ?? text.endIndex
            let selEnd: AttributedString.Index = switch selection.indices(in: text) {
            case .insertionPoint(let p): p
            case .ranges(let ranges): ranges.ranges.last?.upperBound ?? lineStart
            }
            let lineEnd = Self.lineEnd(text, from: max(lineStart, selEnd))
            cut = (lineStart, lineEnd, String(text.characters[lineStart..<lineEnd]))
        }
        var beforeEnd = cut.start
        if beforeEnd > text.startIndex, text.characters[text.characters.index(before: beforeEnd)] == "\n" {
            beforeEnd = text.characters.index(before: beforeEnd)
        }
        var afterStart = cut.end
        if afterStart < text.endIndex, text.characters[afterStart] == "\n" {
            afterStart = text.characters.index(after: afterStart)
        }
        let before = cut.start > text.startIndex ? AttributedString(text[text.startIndex..<beforeEnd]) : nil
        let after = cut.end < text.endIndex ? AttributedString(text[afterStart..<text.endIndex]) : nil
        return (before, cut.code, after)
    }

    /// Replaces a text part with the text before, a new editable `CodeBlockEditor` part, and the text after.
    private func insertCodeBlock(from partId: UUID, language: String?, initialCode: String? = nil) {
        guard let idx = parts.firstIndex(where: { $0.id == partId && $0.isText }) else { return }
        ignoringChangeForPart = nil
        let part = parts[idx]
        let split = Self.codeBlockSplit(part.doc.text, selection: part.selection, initialCode: initialCode)
        func textPart(_ text: AttributedString) -> DocPart {
            var doc = DocText(text: text, stash: part.doc.stash)
            Self.dress(&doc.text, showHidden: showHidden)
            return DocPart(doc: doc)
        }

        var replacement: [DocPart] = []
        if let before = split.before { replacement.append(textPart(before)) }
        let codePart = DocPart(codeBlock: CodeBlockState(language: language, code: split.code))
        replacement.append(codePart)
        if let after = split.after {
            replacement.append(textPart(after))
        } else if idx == parts.count - 1 {
            replacement.append(DocPart())
        }

        parts.replaceSubrange(idx...idx, with: replacement)
        current = codePart.id
        focus = codePart.id
        scheduleSave()
    }

    private static func lineEnd(_ text: AttributedString, from start: AttributedString.Index) -> AttributedString.Index {
        var i = start
        while i < text.endIndex, text.characters[i] != "\n" {
            i = text.characters.index(after: i)
        }
        return i
    }

    /// Converts typed `` `words` `` into inline monospaced code once the closing backtick arrives.
    static func convertInlineBackticks(
        in text: inout AttributedString,
        selection: inout AttributedTextSelection,
        fontContext: Font.Context
    ) -> Bool {
        guard case .insertionPoint(let cursor) = selection.indices(in: text),
              cursor > text.startIndex else { return false }
        let closeIdx = text.characters.index(before: cursor)
        guard text.characters[closeIdx] == "`" else { return false }
        // Ignore ``` code fences.
        if closeIdx > text.startIndex, text.characters[text.characters.index(before: closeIdx)] == "`" { return false }

        var scan = closeIdx
        var openIdx: AttributedString.Index?
        while scan > text.startIndex {
            let prev = text.characters.index(before: scan)
            let ch = text.characters[prev]
            if ch == "\n" { break }
            if ch == "`" {
                // Skip if part of multiple backticks.
                if prev > text.startIndex, text.characters[text.characters.index(before: prev)] == "`" { return false }
                openIdx = prev
                break
            }
            scan = prev
        }
        guard let openIdx else { return false }
        let innerStart = text.characters.index(after: openIdx)
        guard innerStart < closeIdx else { return false }
        let inner = String(text.characters[innerStart..<closeIdx])
        guard !inner.trimmingCharacters(in: .whitespaces).isEmpty else { return false }
        if text[innerStart..<closeIdx].runs.allSatisfy({ $0.font?.resolve(in: fontContext).isMonospaced == true }) {
            return false
        }

        let openOffset = text.characters.distance(from: text.startIndex, to: openIdx)
        var code = AttributedString(inner)
        code.font = Font.body.monospaced()
        code.foregroundColor = Theme.text
        text.replaceSubrange(openIdx..<cursor, with: code)
        let afterOffset = min(openOffset + code.characters.count, text.characters.count)
        let after = text.characters.index(text.startIndex, offsetBy: afterOffset)
        selection = AttributedTextSelection(range: after..<after)
        return true
    }

    private func handleInlineBacktick(_ id: UUID, at offset: Int) -> Bool {
        guard let idx = parts.firstIndex(where: { $0.id == id && $0.isText }) else { return false }
        var text = parts[idx].doc.text
        guard offset < text.characters.count else { return false }
        let cursor = text.characters.index(text.startIndex, offsetBy: offset + 1)
        var sel = AttributedTextSelection(range: cursor..<cursor)
        guard Self.convertInlineBackticks(in: &text, selection: &sel, fontContext: fontContext) else { return false }
        ignoringChangeForPart = id
        parts[idx].doc.text = text
        parts[idx].selection = sel
        return true
    }

    /// Parses a fenced opening line (```` ``` ```` or ```` ```swift ````) into an empty `CodeBlockState`.
    static func parseCodeFence(_ line: String) -> CodeBlockState? {
        guard line.hasPrefix("```") else { return nil }
        let lang = String(line.dropFirst(3)).trimmingCharacters(in: .whitespaces)
        guard !lang.contains(" ") else { return nil }
        return CodeBlockState(language: lang.isEmpty ? nil : lang, code: "")
    }

    /// Pressing Return after ```` ```lang ```` turns that line into an editable code block with that language.
    private func convertCodeFenceOnReturn(_ id: UUID, new: AttributedString, newlineOffset: Int) -> Bool {
        guard parts.first(where: { $0.id == id })?.doc.text == new else { return false }
        let (startOffset, line) = Self.lineBefore(offset: newlineOffset, in: new)
        guard let fence = Self.parseCodeFence(line),
              let idx = parts.firstIndex(where: { $0.id == id && $0.isText }) else { return false }
        var text = parts[idx].doc.text
        let removeStart = text.characters.index(text.startIndex, offsetBy: startOffset)
        let removeEnd = text.characters.index(text.startIndex, offsetBy: newlineOffset + 1)
        text.removeSubrange(removeStart..<removeEnd)
        let cursor = text.characters.index(text.startIndex, offsetBy: min(startOffset, text.characters.count))
        parts[idx].doc.text = text
        parts[idx].selection = AttributedTextSelection(range: cursor..<cursor)
        insertCodeBlock(from: id, language: fence.language, initialCode: "")
        return true
    }

    /// Detects a `/` slash-insert query at the start of the cursor's line (e.g. `/`, `/co`, `/link`).
    static func slashTrigger(in text: AttributedString, selection: AttributedTextSelection) -> (query: String, range: Range<AttributedString.Index>)? {
        guard case .insertionPoint(let cursor) = selection.indices(in: text),
              let start = lineStart(text, selection),
              cursor > start else { return nil }
        let prefix = String(text.characters[start..<cursor])
        guard prefix.hasPrefix("/"), !prefix.contains(" "), !prefix.contains("\t") else { return nil }
        return (String(prefix.dropFirst()), start..<cursor)
    }

    /// Runs a `/` menu pick: takes the typed `/query` out of its line, then applies the item there.
    private func applySlash(_ item: DocSlashItem, in partId: UUID) {
        // Found again in the text as it is now, rather than from indices kept since the menu was drawn.
        edit(partId) { text, sel in
            guard let hit = Self.slashTrigger(in: text, selection: sel) else { return }
            ignoringChangeForPart = partId
            let startOffset = text.characters.distance(from: text.startIndex, to: hit.range.lowerBound)
            text.removeSubrange(hit.range)
            let cursor = text.characters.index(text.startIndex, offsetBy: startOffset)
            sel = AttributedTextSelection(range: cursor..<cursor)
        }
        switch item {
        case .heading: toggleMarker("## ", in: partId)
        case .bulletList: toggleMarker("• ", in: partId)
        case .orderedList: toggleMarker("1. ", in: partId)
        case .checklist: toggleMarker("☐ ", in: partId)
        case .quote: toggleMarker("> ", in: partId)
        case .codeBlock: insertCodeBlock(from: partId, language: nil, initialCode: "")
        case .divider:
            edit(partId) { text, sel in
                guard case .insertionPoint(let at) = sel.indices(in: text) else { return }
                let atOffset = text.characters.distance(from: text.startIndex, to: at)
                let rule = Self.marker("---\n")
                text.insert(rule, at: at)
                let end = text.characters.index(text.startIndex, offsetBy: atOffset + rule.characters.count)
                sel = AttributedTextSelection(range: end..<end)
            }
        case .photo:
            photoInsertPartId = partId
            pickingPhoto = true
        case .noteLink:
            linkingPartId = partId
            linkQuery = ""
        }
        scheduleSave()
    }

    private func insertCardLink(_ target: Card, in partId: UUID) {
        let label = target.displayTitle
        var linkText = AttributedString(label)
        linkText.font = DocText.bodyFont
        linkText.link = DocText.cardURL(target.id)
        linkText.foregroundColor = Theme.accent
        let inserted = linkText + Self.marker(" ")
        ignoringChangeForPart = partId
        edit(partId) { text, sel in
            let at: AttributedString.Index = switch sel.indices(in: text) {
            case .insertionPoint(let i): i
            case .ranges(let ranges): ranges.ranges.first?.lowerBound ?? text.endIndex
            }
            let atOffset = text.characters.distance(from: text.startIndex, to: at)
            text.insert(inserted, at: at)
            let end = text.characters.index(text.startIndex, offsetBy: min(atOffset + inserted.characters.count, text.characters.count))
            sel = AttributedTextSelection(range: end..<end)
        }
        focus = partId
        scheduleSave()
    }

    private func appendPickedMedia(_ items: [PhotosPickerItem], card: Card, after partId: UUID?) async {
        var addedNodes: [JSONValue] = []
        for item in items {
            guard let data = try? await item.loadTransferable(type: Data.self) else { continue }
            let isVideo = item.supportedContentTypes.contains { $0.conforms(to: .movie) }
            let type = item.supportedContentTypes.first { $0.conforms(to: isVideo ? .movie : .image) }
            do {
                if isVideo {
                    let ext = type?.preferredFilenameExtension ?? "mov"
                    let mime = type?.preferredMIMEType ?? "video/quicktime"
                    let node = try await Attachments.shared.addVideo(data, name: "Video.\(ext)", mime: mime, vaultId: card.vaultId, model: model)
                    addedNodes.append(node)
                } else {
                    let node = try await Attachments.shared.addPhoto(data, vaultId: card.vaultId, model: model)
                    addedNodes.append(node)
                }
            } catch {
                model.say(error.localizedDescription)
            }
        }
        guard !addedNodes.isEmpty else { return }
        let insertIdx = partId.flatMap { id in parts.firstIndex(where: { $0.id == id }).map { $0 + 1 } } ?? parts.count
        let newParts = addedNodes.map { DocPart(node: $0) }
        parts.insert(contentsOf: newParts, at: min(insertIdx, parts.count))
        if parts.last?.isText != true { parts.append(DocPart()) }
        saveNow()
    }

    /// Adds a block marker to the cursor's line, or removes it if the line already has it.
    private func toggleMarker(_ marker: String, in partId: UUID? = nil) {
        let shown = showHidden
        edit(partId ?? focus ?? current) { t, sel in
            guard let start = Self.lineStart(t, sel) else { return }
            let rest = String(t.characters[start...].prefix { $0 != "\n" })
            let existing = DocText.taskMarker(rest).map { rest.prefix($0.length) } ?? DocText.listMarker(rest).map { rest.prefix($0.length) }
                ?? ["## ", "# ", "### ", "> "].first { rest.hasPrefix($0) }.map { rest.prefix($0.count) }
            t.transform(updating: &sel) { text in
                if let existing {
                    let end = text.characters.index(start, offsetBy: existing.count)
                    text.removeSubrange(start..<end)
                    if existing == marker || (DocText.listMarker(String(existing)) != nil && DocText.listMarker(marker) != nil && DocText.listMarker(String(existing))!.ordered == DocText.listMarker(marker)!.ordered) { return }
                }
                text.insert(Self.marker(marker), at: start)
            }
            Self.dress(&t, showHidden: shown)
        }
    }
}

/// Editable state for a single code block inside `DocEditor`.
struct CodeBlockState: Equatable, Sendable {
    var language: String?
    var code: String
}

/// A stretch of a page's text, a code block, or an attachment (a photo or a file).
struct DocPart: Identifiable {
    let id = UUID()
    var node: JSONValue?
    var codeBlock: CodeBlockState?
    var doc = DocText(text: AttributedString(), stash: [:])
    var selection = AttributedTextSelection()

    var isText: Bool { node == nil && codeBlock == nil }

    /// Whether a page's block shows as itself rather than in the text: a photo, a video, a voice message or a file.
    static func isAttachment(_ node: JSONValue) -> Bool { ["photo", "file"].contains(node["type"]?.stringValue ?? "") }

    static func isCodeBlock(_ node: JSONValue) -> Bool { node["type"]?.stringValue == "codeBlock" }

    /// A page as stretches of text, code blocks, and attachments between them, with text last, to write after them.
    static func split(_ content: JSONValue, inline: Bool, titleOf: @escaping (String, String) -> String, showHidden: Bool) -> [DocPart] {
        func text(_ blocks: [JSONValue]) -> DocPart {
            var doc = DocText(doc: ["type": "doc", "content": .array(blocks)], titleOf: titleOf)
            DocEditor.dress(&doc.text, showHidden: showHidden)
            return DocPart(doc: doc)
        }
        let blocks = content["content"]?.arrayValue ?? []
        let hasSplit = blocks.contains { isCodeBlock($0) || (inline && isAttachment($0)) }
        guard hasSplit else {
            var doc = DocText(doc: content, titleOf: titleOf)
            DocEditor.dress(&doc.text, showHidden: showHidden)
            return [DocPart(doc: doc)]
        }
        var parts: [DocPart] = []
        var run: [JSONValue] = []
        for block in blocks {
            if isCodeBlock(block) {
                if !run.isEmpty { parts.append(text(run)); run = [] }
                let lang = block["attrs"]?["language"]?.stringValue
                let code = (block["content"]?.arrayValue ?? []).compactMap { $0["text"]?.stringValue }.joined()
                parts.append(DocPart(codeBlock: CodeBlockState(language: lang?.isEmpty == true ? nil : lang, code: code)))
            } else if inline && isAttachment(block) {
                if !run.isEmpty { parts.append(text(run)); run = [] }
                parts.append(DocPart(node: block))
            } else {
                run.append(block)
            }
        }
        parts.append(text(run))
        return parts
    }
}

/// Items offered by the `/` slash-insert menu inside an open entry, matching the web editor.
enum DocSlashItem: String, CaseIterable, Identifiable, Sendable {
    case heading, bulletList, orderedList, checklist, quote, codeBlock, divider, photo, noteLink

    var id: String { rawValue }

    var label: String {
        switch self {
        case .heading: "Heading"
        case .bulletList: "Bulleted list"
        case .orderedList: "Numbered list"
        case .checklist: "Checklist"
        case .quote: "Quote"
        case .codeBlock: "Code block"
        case .divider: "Divider"
        case .photo: "Photo or video"
        case .noteLink: "Link to note"
        }
    }

    var icon: String {
        switch self {
        case .heading: "textformat.size"
        case .bulletList: "list.bullet"
        case .orderedList: "list.number"
        case .checklist: "checklist"
        case .quote: "text.quote"
        case .codeBlock: "chevron.left.forwardslash.chevron.right"
        case .divider: "minus"
        case .photo: "photo"
        case .noteLink: "link"
        }
    }

    private var keywords: String {
        switch self {
        case .heading: "h1 h2 h3 title"
        case .bulletList: "list bullets ul"
        case .orderedList: "list numbers ol"
        case .checklist: "todo tasks checkbox"
        case .quote: "blockquote"
        case .codeBlock: "code snippet pre"
        case .divider: "rule line hr separator"
        case .photo: "image picture video media"
        case .noteLink: "link card entry reference"
        }
    }

    static func matching(_ query: String, canAddPhoto: Bool) -> [DocSlashItem] {
        let q = query.trimmingCharacters(in: .whitespaces).lowercased()
        return allCases.filter { item in
            if item == .photo && !canAddPhoto { return false }
            guard !q.isEmpty else { return true }
            return item.label.lowercased().contains(q) || item.keywords.contains(q)
        }
    }
}

private struct DocSlashMenu: View {
    let items: [DocSlashItem]
    let pick: (DocSlashItem) -> Void

    var body: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 6) {
                ForEach(items) { item in
                    Button { pick(item) } label: {
                        Label(item.label, systemImage: item.icon)
                            .font(.caption.weight(.medium))
                            .padding(.horizontal, 10)
                            .padding(.vertical, 6)
                            .background(RoundedRectangle(cornerRadius: 8).fill(Theme.sunken))
                            .foregroundStyle(Theme.text)
                    }
                    .buttonStyle(.plain)
                }
            }
        }
        .padding(.vertical, 2)
    }
}

/// Inline note picker shown after choosing `/Link to note` inside an open entry.
private struct DocNoteLinkPicker: View {
    @Environment(AppModel.self) private var model
    @Binding var query: String
    let excludingId: String?
    let onPick: (Card) -> Void
    let onCancel: () -> Void
    @FocusState private var focused: Bool

    private var trimmedQuery: String { query.trimmingCharacters(in: .whitespaces) }

    private var candidates: [Card] {
        let q = trimmedQuery
        if q.isEmpty {
            return Array(
                model.index.live
                    .filter { card in
                        card.isEntry && !card.archived && card.id != excludingId
                            && !FeedDigest.isFeedCardSensitive(card.feed, settings: model.vault(card.vaultId)?.chat?.feed)
                    }
                    .sorted { $0.updatedAt > $1.updatedAt }
                    .prefix(6)
            )
        }
        return Array(
            model.textSearchHits(q)
                .map(\.card)
                .filter { $0.isEntry && $0.id != excludingId }
                .prefix(6)
        )
    }

    var body: some View {
        let hits = candidates
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 8) {
                Image(systemName: "link")
                    .foregroundStyle(Theme.muted)
                    .accessibilityHidden(true)
                TextField("Link to a note…", text: $query)
                    .textFieldStyle(.plain)
                    .font(.callout)
                    .focused($focused)
                    .onSubmit { if let first = hits.first { onPick(first) } }
                    .onKeyPress(.escape) {
                        onCancel()
                        return .handled
                    }
                Button(action: onCancel) {
                    Image(systemName: "xmark").font(.caption).foregroundStyle(Theme.muted)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Cancel link")
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 6)
            .background(RoundedRectangle(cornerRadius: 8).fill(Theme.surface).stroke(Theme.line))
            if !hits.isEmpty {
                VStack(alignment: .leading, spacing: 2) {
                    ForEach(hits) { target in
                        Button { onPick(target) } label: {
                            HStack(spacing: 6) {
                                Image(systemName: target.type == .todo ? "checkmark.circle" : "doc.text")
                                    .font(.caption)
                                    .foregroundStyle(Theme.muted)
                                    .accessibilityHidden(true)
                                Text(target.displayTitle)
                                    .font(.callout)
                                    .foregroundStyle(Theme.text)
                                    .lineLimit(1)
                                Spacer(minLength: 0)
                            }
                            .padding(.horizontal, 8)
                            .padding(.vertical, 5)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                    }
                }
            } else if !trimmedQuery.isEmpty {
                Text("No matching notes")
                    .font(.caption)
                    .foregroundStyle(Theme.muted)
                    .padding(.horizontal, 8)
                    .padding(.vertical, 4)
            }
        }
        .padding(8)
        .background(RoundedRectangle(cornerRadius: 10).fill(Theme.sunken))
        .onAppear { focused = true }
    }
}

/// Editable code block with a top-edge language picker (`Auto`, C..YAML, Plain text), copy button, and unwrap/remove.
private struct CodeBlockEditor: View {
    @Environment(AppModel.self) private var model
    @Binding var language: String?
    @Binding var code: String
    var focused: FocusState<UUID?>.Binding
    let partId: UUID
    let onUnwrap: () -> Void
    let onRemove: () -> Void

    var body: some View {
        let canonical = CodeHighlight.canonicalLanguage(language)
        let label = CodeHighlight.languageLabel(language) ?? "Auto"
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 8) {
                Menu {
                    Button { language = nil } label: {
                        if language == nil { Label("Auto", systemImage: "checkmark") } else { Text("Auto") }
                    }
                    Divider()
                    if let raw = language, !raw.isEmpty, canonical == nil {
                        Button { language = raw } label: {
                            Label(raw, systemImage: "checkmark")
                        }
                        Divider()
                    }
                    ForEach(CodeHighlight.allLanguages) { lang in
                        Button { language = lang.id } label: {
                            if canonical == lang.id { Label(lang.label, systemImage: "checkmark") } else { Text(lang.label) }
                        }
                    }
                } label: {
                    HStack(spacing: 4) {
                        Text(label).font(.caption.weight(.medium))
                        Image(systemName: "chevron.up.chevron.down").font(.system(size: 9)).accessibilityHidden(true)
                    }
                    .foregroundStyle(Theme.muted)
                }
                .menuStyle(.borderlessButton)
                .menuIndicator(.hidden)
                .accessibilityLabel("Code language")
                Spacer(minLength: 4)
                Button {
                    Clipboard.copy(code)
                    model.say("Copied")
                } label: {
                    Image(systemName: "doc.on.doc").font(.caption)
                }
                .help("Copy code")
                .accessibilityLabel("Copy code")
                Button(action: onUnwrap) {
                    Image(systemName: "text.alignleft").font(.caption)
                }
                .help("Convert to plain text")
                .accessibilityLabel("Convert to plain text")
                Button(role: .destructive, action: onRemove) {
                    Image(systemName: "trash").font(.caption)
                }
                .help("Remove code block")
                .accessibilityLabel("Remove code block")
            }
            .buttonStyle(.plain)
            .foregroundStyle(Theme.muted)
            .padding(.horizontal, 10)
            .padding(.vertical, 6)
            Divider()
            TextEditor(text: $code)
                .font(.system(size: 13, design: .monospaced))
                .scrollContentBackground(.hidden)
                .scrollDisabled(true)
                .autocorrectionDisabled()
                #if os(iOS)
                .textInputAutocapitalization(.never)
                #endif
                .focused(focused, equals: partId)
                .frame(minHeight: 44)
                .padding(.horizontal, 6)
                .padding(.vertical, 6)
        }
        .background(RoundedRectangle(cornerRadius: 10).fill(Theme.sunken))
        .overlay(RoundedRectangle(cornerRadius: 10).stroke(Theme.line))
    }
}

/// A photo, a video, a voice message or a file where it is in an open entry's text, as the web's editor shows it: a
/// photo or a video whole, opening full screen; a voice message's player; a file's chip. Its menu has Remove where the
/// entry can be changed.
struct InlineAttachment: View {
    @Environment(WindowState.self) private var window
    let node: JSONValue
    let card: Card
    /// Every photo and video on the page, to page through full screen.
    let media: [Doc.Media]
    var isScheduled: Bool = false
    let remove: (() -> Void)?

    var body: some View {
        let one: JSONValue = ["type": "doc", "content": [node]]
        Group {
            if let m = Doc.media(one).first {
                ShapedThumb(media: m, vaultId: card.vaultId, alone: true)
                    .onTapGesture { window.viewer = ViewerRequest(media: media, start: m.id, vaultId: card.vaultId) }
                    .contextMenu {
                        if !isScheduled {
                            PhotoMenu(id: m.id, card: card)
                            PublicLinkMenu(id: m.id, vaultId: card.vaultId)
                        }
                        removeItem
                    }
            } else if let file = Doc.files(one).first {
                Group {
                    if file.isAudio { VoicePlayer(file: file, vaultId: card.vaultId, card: card) } else { FileChip(file: file, vaultId: card.vaultId) }
                }
                .contextMenu {
                    if !isScheduled {
                        PublicLinkMenu(id: file.id, vaultId: card.vaultId)
                    }
                    removeItem
                }
            }
        }
        .frame(maxWidth: 560, alignment: .leading)
    }

    @ViewBuilder private var removeItem: some View {
        if let remove {
            Divider()
            Button("Remove from the entry", role: .destructive, action: remove)
        }
    }
}
