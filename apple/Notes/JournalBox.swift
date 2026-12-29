import NotesKit
import PhotosUI
import SwiftUI
import UniformTypeIdentifiers
#if os(macOS)
import AppKit

@MainActor
enum MacInputMethod {
    /// True while a macOS IME (Pinyin, Zhuyin, Japanese, Korean, dead-key accents) has active uncommitted marked text.
    static var isComposing: Bool {
        if let client = NSApp?.keyWindow?.firstResponder as? NSTextInputClient, client.hasMarkedText() {
            return true
        }
        return (NSApp?.windows ?? []).contains { win in
            (win.firstResponder as? NSTextInputClient)?.hasMarkedText() == true
        }
    }
}
#endif

/// The box at the foot of the journal, as the web app's `JournalBox`: `[]` makes a checkbox, a todo (`TodoLines`),
/// `#tag` files it, `#diary` sends it to the Diary vault, and `@fri @3pm @weekly` give a todo its date, time and
/// repeat. Return saves on a computer, Shift-Return starts a new line; on a phone Return is a new line and the arrow
/// saves. What's typed but not saved is kept as a draft, one for each view of the journal.
struct JournalBox: View {
    @Environment(AppModel.self) private var model
    @Environment(WindowState.self) private var window
    let filter: StreamFilter
    var onSent: () -> Void = {}
    @State private var text = ""
    @State private var unlock: Vault?
    /// Photos and files added to the box, saved with what's typed.
    @State private var attached: [JSONValue] = []
    @State private var picking: [PhotosPickerItem] = []
    @State private var importing = false
    @State private var pickingPhotos = false
    @State private var stagedMedia: [StagedMediaDraft] = []
    @State private var sendingStaged = false
    @State private var sendProgress: (done: Int, total: Int)?
    @State private var recordNow = 0
    @State private var recording = VoiceRecording()
    @State private var ignoringImageUrl: String?
    @State private var location: CardLocation?
    /// Picking where it's written on a map, instead of where the device is.
    @State private var placing = false
    @State private var locating = false
    /// A recent paste in the writing box whose formatting/Markdown can be switched before saving.
    @State private var pastedBox: BoxPaste?
    /// Floating Emoji | Stickers composer tray visibility.
    @State private var showEmojiTray = false
    /// Organize-sticker sheet target from the tray.
    @State private var organizingSticker: Stickers.FavoriteSticker?
    @State private var sendPreview: (text: String, engine: TranslationEngine?)? = nil
    @State private var previewingSend = false
    @State private var sending = false
    @State private var sendDialogMode: String? = nil // "schedule" | "send-remind"
    @State private var pendingReminderAfterUnlock: ReminderPickResult? = nil
    @State private var disappearSeconds = 0
    @State private var viewOnce = false
    @State private var pendingSilentAfterUnlock = false
    @Environment(\.fontResolutionContext) private var fontContext
    // iOS drives a UIKit text view through a Binding, which FocusState can't reach.
    #if os(macOS)
    @FocusState private var focused: Bool
    #else
    @State private var focused = false
    #endif

    private struct BoxPaste {
        let clip: PastedClip
        var style: PasteStyle
        let styles: [PasteStyle]
        let textSnapshot: String
    }

    /// The web's name for this view's draft, so the box's draft follows the account to its other devices.
    private var draftKey: String { filter.with { $0.sort = .written }.journalPath }

    /// What the box starts with: a checkbox where the journal shows todos, as the web's.
    private var start: String { filter.effectiveType == .todo ? TodoLines.box : "" }

    /// Quiet prompt shown while the composer is empty (including when a todo view pre-fills `☐ `).
    private var placeholderText: String {
        if filter.status == .today { return "Add a todo due today…" }
        if filter.status == .upcoming { return "Add an upcoming todo…" }
        if filter.effectiveType == .todo { return "Add a todo…" }
        if let vaultId = filter.vaultId, let vault = model.vault(vaultId),
           vault.isChatSpace && !vault.isSavedMessages {
            return "Message \(vault.name)…"
        }
        return "Write a note…"
    }

    #if os(macOS)
    /// What's typing in the box: changes made through it keep the cursor and can be undone. (A `TextSelection`'s places
    /// are in another copy of the text, and crash when used in this one.)
    private var editor: NSTextView? {
        guard focused else { return nil }
        return NSApp.windows.lazy.compactMap { $0.firstResponder as? NSTextView }.first { $0.string == text }
    }
    #endif

    /// Where the cursor is: on a phone, or with the cursor elsewhere, taken to be at the end.
    private var cursor: String.Index {
        #if os(macOS)
        if let at = editor.flatMap({ Range($0.selectedRange(), in: text) }) { return at.upperBound }
        #endif
        return text.endIndex
    }

    /// Whether the cursor's line is a todo.
    private var todo: Bool { TodoLines.isTodo(text, at: cursor) }

    /// Puts the text in the box in place of what's there, with the same after the cursor as there was.
    private func put(_ new: String) {
        #if os(macOS)
        if let editor {
            let old = text as NSString, changed = new as NSString
            let tail = old.length - NSMaxRange(editor.selectedRange())
            editor.insertText(new, replacementRange: NSRange(location: 0, length: old.length))
            editor.setSelectedRange(NSRange(location: max(0, changed.length - tail), length: 0))
            return
        }
        #endif
        text = new
    }

    private func toggleTodo() {
        put(TodoLines.toggled(text, at: cursor))
        focused = true
    }

    /// A draft bound for a private or encrypted vault stays on this device, in memory only.
    private var keepDraftLocal: Bool {
        let v = model.vault(targetVault)
        return v?.isEncrypted == true || v?.isPrivate == true
    }

    /// Removes the first attachment matching `node` (preferring `attrs.id`, falling back to value equality) without
    /// relying on a potentially stale captured `ForEach` array offset.
    static func removeAttachment(from list: inout [JSONValue], matching node: JSONValue) {
        if let id = node["attrs"]?["id"]?.stringValue,
           let idx = list.firstIndex(where: { $0["attrs"]?["id"]?.stringValue == id }) {
            list.remove(at: idx)
            return
        }
        if let idx = list.firstIndex(of: node) {
            list.remove(at: idx)
        }
    }

    /// The current reply target only when it belongs to (or is shared into) the space this box writes into.
    private var activeReply: ReplyTarget? {
        guard let target = window.replyingTo else { return nil }
        if let scopeVault = filter.vaultId {
            let inTarget = target.card.vaultId == scopeVault
                || (model.sharedInto[target.card.id]?.contains(scopeVault) == true)
            guard inTarget else { return nil }
        }
        return target
    }

    private func effectiveSendTarget(for cfg: SpaceTranslateConfig) -> InferredSendLanguage {
        if cfg.sendTo != TranslationCore.sendLangAuto {
            return InferredSendLanguage(code: cfg.sendTo, inferred: false, source: "manual")
        }
        guard cfg.sendEnabled, !targetVault.isEmpty else {
            return InferredSendLanguage(code: TranslationCore.defaultSendLanguage(readingTo: cfg.to), inferred: false, source: "fallback")
        }
        let spaceCards = model.index.live.filter { $0.vaultId == targetVault && $0.isEntry && !$0.archived && !$0.template }
        return TranslationCore.inferSendLanguage(
            cards: spaceCards,
            replyToId: activeReply?.card.id,
            accountId: model.accountId,
            myAliasId: model.vault(targetVault)?.my_alias_id,
            readingTo: cfg.to,
            detectedFrom: { Translations.shared.detectedFromOf($0) },
            fallback: TranslationCore.defaultSendLanguage(readingTo: cfg.to),
            titleOf: model.index.titleOf
        )
    }

    private func previewSendTranslation(to toLang: String, allowCloud: Bool) {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, !previewingSend else { return }
        previewingSend = true
        Task {
            defer { previewingSend = false }
            let res = await Translations.shared.translateDraftText(pieces: ["", trimmed], to: toLang, allowCloud: allowCloud, model: model)
            switch res.kind {
            case "done":
                let joined = res.pieces.filter { !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }.joined(separator: "\n")
                sendPreview = (joined, res.via)
            case "same":
                model.say("Already in \(TranslationCore.languageName(toLang)).")
            case "limit":
                model.say("Daily translation limit reached. More tomorrow.")
            default:
                model.say("Couldn’t preview translation just now.")
            }
        }
    }

    @ViewBuilder
    private func composerTranslateSection(cfg: SpaceTranslateConfig, sendTarget: InferredSendLanguage, allowCloud: Bool) -> some View {
        if cfg.sendEnabled && !targetVault.isEmpty {
            ComposerTranslateBar(
                sendTo: cfg.sendTo,
                effectiveTarget: sendTarget,
                previewText: sendPreview?.text,
                previewEngine: sendPreview?.engine,
                previewing: previewingSend,
                canPreview: !TodoLines.isBlank(text) && !sending,
                onPickTarget: { next in
                    Translations.shared.updateSpaceConfig(targetVault) { $0.sendTo = next }
                    sendPreview = nil
                },
                onPreview: { previewSendTranslation(to: sendTarget.code, allowCloud: allowCloud) },
                onDismissPreview: { sendPreview = nil },
                onTurnOff: {
                    Translations.shared.updateSpaceConfig(targetVault) { $0.sendEnabled = false }
                    sendPreview = nil
                }
            )
        }
    }

    var body: some View {
        let tr = Translations.shared
        let _ = tr.revision
        let spaceTrCfg = tr.configFor(targetVault)
        let allowCloudTranslate = model.vault(targetVault)?.allowsCloudTranslate != false
        let sendTarget = effectiveSendTarget(for: spaceTrCfg)
        VStack(spacing: 6) {
            if let unlock {
                UnlockView(vault: unlock).frame(maxHeight: 260)
            }
            if !attached.isEmpty {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 6) {
                        ForEach(Array(attached.enumerated()), id: \.offset) { _, node in
                            AttachedThumb(node: node, vaultId: targetVault) {
                                Self.removeAttachment(from: &attached, matching: node)
                            }
                        }
                    }
                }
            }
            if let query = slashQuery {
                SlashMenu(query: query) { pickSlash($0) }
            } else if let sc = Stickers.emojiShortcodeQuery(in: text), !emojiShortcodeItems(sc.query).isEmpty {
                TypeaheadMenu(title: "Emoji", items: emojiShortcodeItems(sc.query)) { pickEmojiShortcode($0, tokenLength: sc.tokenLength) }
            } else if let (mark, query) = typedWord, !typeahead(mark, query).isEmpty {
                let hasMembers = filter.vaultId.flatMap { model.spaceMembersByVault[$0] }?.isEmpty == false
                let menuTitle = mark == "#" ? "Tags" : (hasMembers ? "People & due dates" : "Due date")
                TypeaheadMenu(title: menuTitle, items: typeahead(mark, query)) { pickTypeahead($0) }
            }
            #if os(iOS)
            if showEmojiTray {
                EmojiStickersTray(
                    vaultId: filter.vaultId,
                    onPickEmoji: { ch in
                        insertEmojiAtCursor(ch)
                    },
                    onPickSavedSticker: { sticker in
                        sendFromTray { await model.sendSticker(sticker, toVault: filter.vaultId, replyTo: $0) }
                    },
                    onPickTelegramSticker: { doc in
                        sendFromTray { await model.sendTelegramSticker(doc, toVault: filter.vaultId, replyTo: $0) }
                    },
                    onPickGif: { gif in
                        let exp: Int64? = disappearSeconds > 0 ? Repository.milliseconds() + Int64(disappearSeconds) * 1000 : nil
                        let vo = viewOnce
                        sendFromTray { reply in
                            let ok = await model.sendGif(
                                gif,
                                toVault: filter.vaultId,
                                tags: filter.tagId.map { [$0] } ?? [],
                                replyTo: reply,
                                expiresAt: exp,
                                viewOnce: vo
                            )
                            if ok {
                                disappearSeconds = 0
                                viewOnce = false
                            }
                            return ok
                        }
                    },
                    onOrganize: { sticker in
                        organizingSticker = sticker
                    },
                    onClose: { showEmojiTray = false }
                )
                .transition(.move(edge: .bottom).combined(with: .opacity))
            }
            #endif
            if let alias = filter.vaultId.flatMap({ model.vault($0)?.my_alias }), !alias.isEmpty {
                HStack(spacing: 5) {
                    Image(systemName: "person.fill.questionmark").scaledFont(11)
                    Text("Posting anonymously as \(alias)")
                        .font(.caption)
                    Spacer(minLength: 0)
                }
                .foregroundStyle(Theme.muted)
                .padding(.horizontal, 6)
            }
            if recording.isRecording { VoiceRecordingBar(recording: recording) }
            if let target = activeReply {
                HStack(spacing: 8) {
                    VStack(alignment: .leading, spacing: 1) {
                        Text("Replying to \(target.card.author?.name ?? "entry")")
                            .scaledFont(11, weight: .semibold)
                            .foregroundStyle(Theme.accent)
                            .lineLimit(1)
                        Text(Translations.shared.translatedSnippetForReply(CardReply(id: target.card.id, quote: target.quote), live: target.card, model: model))
                            .scaledFont(12)
                            .foregroundStyle(Theme.muted)
                            .lineLimit(1)
                    }
                    .quoteBar()
                    Spacer(minLength: 0)
                    Button { window.replyingTo = nil } label: {
                        Image(systemName: "xmark")
                            .scaledFont(11, weight: .semibold)
                            .foregroundStyle(Theme.muted)
                            .frame(width: 24, height: 24)
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Cancel reply")
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 6)
                .background(RoundedRectangle(cornerRadius: 10).fill(Theme.surface))
                .overlay(RoundedRectangle(cornerRadius: 10).stroke(Theme.line))
            }
            if locating || location != nil {
                HStack {
                    HStack(spacing: 4) {
                        Image(systemName: "mappin.and.ellipse").scaledFont(12)
                        Button { placing = true } label: {
                            Text(locating ? "Getting location…" : location.map { PlaceNames.shared.name($0) } ?? "").scaledFont(12).lineLimit(1)
                        }
                        .buttonStyle(.plain)
                        .disabled(locating)
                        .help("Change where it's written")
                        if location != nil && !locating {
                            Button { location = nil } label: { Image(systemName: "xmark").scaledFont(10, weight: .semibold) }
                                .buttonStyle(.plain)
                                .accessibilityLabel("Remove location")
                        }
                    }
                    .foregroundStyle(Theme.text)
                    .padding(.horizontal, 8).padding(.vertical, 4)
                    .background(Capsule().fill(Theme.sunken))
                    Spacer()
                }
            }
            if let offer = pastedBox, offer.styles.count > 1 {
                HStack {
                    PasteChoiceChip(style: offer.style, styles: offer.styles, pick: { pastedBox?.style = $0 }, dismiss: { pastedBox = nil })
                    Spacer()
                }
            }
            if viewOnce || disappearSeconds > 0 {
                HStack(spacing: 6) {
                    if viewOnce {
                        HStack(spacing: 4) {
                            Image(systemName: "1.circle.fill").scaledFont(11)
                            Text("View once").scaledFont(11.5, weight: .medium)
                            Button { viewOnce = false } label: {
                                Image(systemName: "xmark").scaledFont(9, weight: .bold)
                            }
                            .buttonStyle(.plain)
                            .accessibilityLabel("Turn off view once")
                        }
                        .foregroundStyle(Theme.accent)
                        .padding(.horizontal, 8)
                        .padding(.vertical, 3)
                        .background(Capsule().fill(Theme.accentSoft))
                    }
                    if disappearSeconds > 0 {
                        HStack(spacing: 4) {
                            Image(systemName: "hourglass").scaledFont(11)
                            Text("Disappears in \(Vault.ChatSettings.formatDuration(disappearSeconds))").scaledFont(11.5, weight: .medium)
                            Button { disappearSeconds = 0 } label: {
                                Image(systemName: "xmark").scaledFont(9, weight: .bold)
                            }
                            .buttonStyle(.plain)
                            .accessibilityLabel("Remove disappearing timer")
                        }
                        .foregroundStyle(Theme.accent)
                        .padding(.horizontal, 8)
                        .padding(.vertical, 3)
                        .background(Capsule().fill(Theme.accentSoft))
                    }
                    Spacer()
                }
            }
            composerTranslateSection(cfg: spaceTrCfg, sendTarget: sendTarget, allowCloud: allowCloudTranslate)
            let empty = TodoLines.isBlank(text) && attached.isEmpty && location == nil
            HStack(alignment: .bottom, spacing: 6) {
                Menu {
                    Toggle(isOn: Binding(get: { todo }, set: { _ in toggleTodo() })) { Label("Todo", systemImage: "checkmark.circle") }
                    Button { pickingPhotos = true } label: { Label("Photo or video", systemImage: "photo") }
                    Button { importing = true } label: { Label("Attach a file", systemImage: "paperclip") }
                    Button { attachLocation() } label: { Label(location == nil ? "Current location" : "Update location", systemImage: "mappin.and.ellipse") }
                    Button { placing = true } label: { Label("Choose on map", systemImage: "map") }
                    Menu {
                        ForEach(Vault.ChatSettings.liveLocationOptions, id: \.minutes) { opt in
                            Button(opt.label) { shareLiveLocation(minutes: opt.minutes) }
                        }
                    } label: { Label("Share live location", systemImage: "location.fill") }
                    Divider()
                    Toggle(isOn: $viewOnce) { Label("View once", systemImage: "1.circle") }
                    Menu {
                        ForEach(Vault.ChatSettings.disappearOptions, id: \.seconds) { opt in
                            Button {
                                disappearSeconds = opt.seconds
                            } label: {
                                Label(opt.label, systemImage: disappearSeconds == opt.seconds ? "checkmark" : "hourglass")
                            }
                        }
                    } label: {
                        Label(
                            disappearSeconds > 0 ? "Disappearing (\(Vault.ChatSettings.formatDuration(disappearSeconds)))" : "Disappearing timer",
                            systemImage: "hourglass"
                        )
                    }
                    if !targetVault.isEmpty {
                        Divider()
                        Toggle(isOn: Binding(
                            get: { spaceTrCfg.sendEnabled },
                            set: { on in tr.updateSpaceConfig(targetVault) { $0.sendEnabled = on } }
                        )) { Label("Translate on send", systemImage: "translate") }
                    }
                } label: {
                    Image(systemName: "plus")
                        .font(.body.weight(.semibold))
                        .iconInFixedFrame()
                        .frame(width: 32, height: 32)
                        .background(Circle().fill(todo ? Theme.accentSoft : .clear))
                        .foregroundStyle(todo ? Theme.accent : Theme.muted)
                        .contentShape(Circle())
                }
                .menuStyle(.button)
                .buttonStyle(.plain)
                .menuIndicator(.hidden)
                .fixedSize()
                .help(todo ? "Add · writing todos" : "Add")
                .accessibilityLabel("Add")
                #if os(macOS)
                TextField("", text: $text, prompt: Text(placeholderText).foregroundStyle(Theme.muted.opacity(0.65)), axis: .vertical)
                    .textFieldStyle(.plain)
                    .lineLimit(1...8)
                    .focused($focused)
                    .accessibilityLabel(placeholderText)
                    // A picture or file pasted in is added to the box, as on the web; text pastes where the cursor is.
                    .onPasteCommand(of: [.image, .fileURL]) { _ in pasteFromClipboard() }
                    .onKeyPress(.return, phases: .down) { press in
                        if MacInputMethod.isComposing { return .ignored }
                        if press.modifiers.contains(.shift) || press.modifiers.contains(.option) {
                            if let editor { editor.insertText("\n", replacementRange: editor.selectedRange()) } else { text += "\n" }
                            return .handled
                        }
                        send()
                        return .handled
                    }
                    .padding(.vertical, 6)
                    .overlay(alignment: .leading) {
                        if text == TodoLines.box {
                            Text(placeholderText)
                                .foregroundStyle(Theme.muted.opacity(0.65))
                                .padding(.leading, 22)
                                .lineLimit(1)
                                .allowsHitTesting(false)
                                .accessibilityHidden(true)
                        }
                    }
                #else
                IOSBoxTextView(
                    text: $text,
                    isFocused: $focused,
                    label: placeholderText,
                    onBeginEditing: { if showEmojiTray { showEmojiTray = false } },
                    onPasteImage: { addImageData($0) },
                    onPasteImageUrls: { urls, fallback in
                        for (i, url) in urls.enumerated() {
                            addImageUrl(url, fallback: i == 0 ? fallback : nil)
                        }
                    },
                    onPasteClip: { clip in
                        let style = PasteStyle.chosen
                        let styles = clip.distinct(from: style)
                        if styles.count > 1, text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                            pastedBox = BoxPaste(clip: clip, style: style, styles: styles, textSnapshot: clip.text)
                        }
                    }
                )
                .background(alignment: .leading) {
                    if text.isEmpty || text == TodoLines.box {
                        Text(placeholderText)
                            .font(.body)
                            .foregroundStyle(Theme.muted.opacity(0.65))
                            .padding(.leading, text == TodoLines.box ? 24 : 0)
                            .lineLimit(1)
                            .allowsHitTesting(false)
                            .accessibilityHidden(true)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.vertical, 2)
                #endif
                Button {
                    #if os(iOS)
                    if !showEmojiTray { focused = false }
                    #endif
                    withAnimation(.easeOut(duration: 0.16)) { showEmojiTray.toggle() }
                } label: {
                    Image(systemName: showEmojiTray ? "face.smiling.inverse" : "face.smiling")
                        .font(.body)
                        .iconInFixedFrame()
                        .frame(width: 30, height: 32)
                        .foregroundStyle(showEmojiTray ? Theme.accent : Theme.muted)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .help("Emoji & stickers")
                .accessibilityLabel("Emoji and stickers")
                #if os(macOS)
                .popover(isPresented: $showEmojiTray, arrowEdge: .bottom) {
                    EmojiStickersTray(
                        vaultId: filter.vaultId,
                        onPickEmoji: { ch in
                            insertEmojiAtCursor(ch)
                        },
                        onPickSavedSticker: { sticker in
                            sendFromTray { await model.sendSticker(sticker, toVault: filter.vaultId, replyTo: $0) }
                        },
                        onPickTelegramSticker: { doc in
                            sendFromTray { await model.sendTelegramSticker(doc, toVault: filter.vaultId, replyTo: $0) }
                        },
                        onPickGif: { gif in
                            let exp: Int64? = disappearSeconds > 0 ? Repository.milliseconds() + Int64(disappearSeconds) * 1000 : nil
                            let vo = viewOnce
                            sendFromTray { reply in
                                let ok = await model.sendGif(
                                    gif,
                                    toVault: filter.vaultId,
                                    tags: filter.tagId.map { [$0] } ?? [],
                                    replyTo: reply,
                                    expiresAt: exp,
                                    viewOnce: vo
                                )
                                if ok {
                                    disappearSeconds = 0
                                    viewOnce = false
                                }
                                return ok
                            }
                        },
                        onOrganize: { sticker in
                            showEmojiTray = false
                            organizingSticker = sticker
                        },
                        onClose: { showEmojiTray = false },
                        embeddedInPopover: true
                    )
                }
                #endif
                VoiceRecordButton(vaultId: targetVault, recording: recording, start: recordNow) { node in attached.append(node) }
                if !empty {
                    Button(action: { send() }) {
                        Image(systemName: "arrow.up")
                            .font(.body.weight(.semibold))
                            .iconInFixedFrame()
                            .frame(width: 32, height: 32)
                            .background(Circle().fill(Theme.accent))
                            .foregroundStyle(Theme.onAccent)
                    }
                    .buttonStyle(.plain)
                    .keyboardShortcut(.return, modifiers: .command)
                    .accessibilityLabel("Save")
                    .contextMenu {
                        Button {
                            send(silent: true)
                        } label: { Label("Send without sound", systemImage: "bell.slash") }
                        Menu {
                            ForEach(Vault.ChatSettings.disappearOptions, id: \.seconds) { opt in
                                Button {
                                    disappearSeconds = opt.seconds
                                } label: {
                                    Label(opt.label, systemImage: disappearSeconds == opt.seconds ? "checkmark" : "hourglass")
                                }
                            }
                        } label: { Label("Disappearing timer", systemImage: "hourglass") }
                        Button {
                            viewOnce.toggle()
                        } label: { Label(viewOnce ? "Turn off view once" : "View once", systemImage: "1.circle") }
                        if !viewOnce {
                            Divider()
                            Button {
                                sendDialogMode = "schedule"
                            } label: { Label("Schedule message…", systemImage: "clock") }
                            Button {
                                sendDialogMode = "send-remind"
                            } label: { Label("Send & set reminder…", systemImage: "bell") }
                        }
                    }
                }
            }
            .frame(maxWidth: .infinity)
            .padding(.horizontal, 6)
            .padding(.vertical, 4)
            .background(RoundedRectangle(cornerRadius: 22).fill(Theme.surface))
            .overlay(RoundedRectangle(cornerRadius: 22).stroke(focused ? Theme.accent : Theme.line))
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 8)
        .frame(maxWidth: 720)
        .frame(maxWidth: .infinity)
        .background(Theme.bg)
        .onAppear {
            text = Drafts.shared.get("journal", draftKey).map(Drafts.text) ?? start
            if window.focusBox > 0 {
                window.focusBox = 0
                focused = true
            }
        }
        .sheet(isPresented: Binding(get: { sendDialogMode != nil }, set: { if !$0 { sendDialogMode = nil } })) {
            if let mode = sendDialogMode {
                let v = model.vault(targetVault)
                ReminderDialog(
                    title: mode == "schedule" ? "Schedule message" : "Send & set reminder",
                    mode: mode == "schedule" ? "schedule" : "remind",
                    canRemindEveryone: EntryReminders.canRemindEveryone(v),
                    submitLabel: mode == "schedule" ? "Schedule" : "Send",
                    onDismiss: { sendDialogMode = nil },
                    onPick: { pick in
                        if mode == "send-remind" {
                            sendDialogMode = nil
                            send(afterSavedReminder: pick)
                        } else {
                            let vid = (filter.vaultId ?? targetVault).trimmingCharacters(in: .whitespacesAndNewlines)
                            guard !vid.isEmpty else {
                                throw NSError(domain: "NotesApp", code: 400, userInfo: [NSLocalizedDescriptionKey: "Pick a space first"])
                            }
                            if model.lockedVaults.contains(vid) {
                                unlock = model.vault(vid)
                                sendDialogMode = nil
                                return
                            }
                            let typed = text
                            let pasteChoice = pastedBox?.textSnapshot == typed ? pastedBox : nil
                            let added = Transcriber.shared.fill(attached)
                            let loc = location
                            let words = typed.trimmingCharacters(in: .whitespacesAndNewlines)
                            let boxAlone = TodoLines.isBlank(typed) && Self.startsTodo(words)
                            let target = activeReply
                            let reply = target.map { CardReply.of($0.card, quote: $0.quote) }
                            let spaceTags = tagsFor(model.index.tags, vaultId: vid, model.sharedInto)
                            let author = model.author(forVault: vid)

                            if added.count == 1,
                               let kind = MediaEntry.detectPureMediaKind(["type": "doc", "content": .array(added)]),
                               !words.contains("#"), !words.contains("@"), !Self.startsTodo(words),
                               let cap = words.isEmpty ? "" : Drafts.doc(words).flatMap({ MediaEntry.extractShortCaption($0) }) {
                                var blocks = [added[0]]
                                if let capBlock = MediaEntry.captionParagraph(cap) { blocks.append(capBlock) }
                                var payload: [String: JSONValue] = [
                                    "type": .string("note"),
                                    "title": .string(""),
                                    "content": ["type": "doc", "content": .array(blocks)],
                                    "media": .string(kind),
                                    "tags": .array(filter.tagId.map { [.string($0)] } ?? []),
                                    "createdAt": .int(pick.at),
                                ]
                                if let loc { payload["location"] = loc.json }
                                if let reply { payload["replyTo"] = reply.json }
                                if let author { payload["author"] = author.json }
                                _ = try await model.entryReminders.addScheduled(
                                    vaultId: vid,
                                    sendAt: pick.at,
                                    payload: payload,
                                    remind: pick.remind,
                                    remindScope: pick.scope,
                                    model: model
                                )
                            } else {
                                let parsed = parseComposerEntries(typed: typed, pasteChoice: pasteChoice, added: added, loc: loc, boxAlone: boxAlone)
                                guard !parsed.isEmpty else { return }
                                for (idx, entry) in parsed.enumerated() {
                                    var tagIds: [String] = []
                                    if let filterTag = filter.tagId { tagIds.append(filterTag) }
                                    for tagName in entry.tags {
                                        if let match = spaceTags.first(where: { $0.title.caseInsensitiveCompare(tagName) == .orderedSame }),
                                           !tagIds.contains(match.id) {
                                            tagIds.append(match.id)
                                        }
                                    }
                                    var payload: [String: JSONValue] = [
                                        "type": .string(entry.kind == .todo ? "todo" : "note"),
                                        "title": .string(entry.title),
                                        "content": entry.content,
                                        "tags": .array(tagIds.map { .string($0) }),
                                        "createdAt": .int(pick.at),
                                    ]
                                    if entry.kind == .todo {
                                        payload["status"] = .string(entry.done ? "done" : "open")
                                        if entry.done { payload["completedAt"] = .int(pick.at) }
                                        if let due = entry.due { payload["due"] = .string(due) }
                                        if let dueTime = entry.dueTime { payload["dueTime"] = .string(dueTime) }
                                        if let startDate = entry.start { payload["start"] = .string(startDate) }
                                        if entry.due != nil, let rep = entry.repeat { payload["repeat"] = rep.json }
                                    }
                                    if let loc { payload["location"] = loc.json }
                                    if idx == 0, let reply { payload["replyTo"] = reply.json }
                                    if let author { payload["author"] = author.json }
                                    _ = try await model.entryReminders.addScheduled(
                                        vaultId: vid,
                                        sendAt: pick.at,
                                        payload: payload,
                                        remind: pick.remind && idx == 0,
                                        remindScope: pick.scope,
                                        model: model
                                    )
                                }
                            }
                            if text == typed { text = start; pastedBox = nil; Drafts.shared.set("journal", draftKey, nil) }
                            if location == loc { location = nil }
                            if !added.isEmpty {
                                let sentIds = Set(added.compactMap { $0["attrs"]?["id"]?.stringValue })
                                attached.removeAll { node in
                                    if let id = node["attrs"]?["id"]?.stringValue { return sentIds.contains(id) }
                                    return false
                                }
                            }
                            didSend(replyingTo: target)
                            sendDialogMode = nil
                            model.say("Scheduled · \(EntryReminders.formatReminderTime(pick.at))")
                        }
                    }
                )
            }
        }
        .onChange(of: text) { old, new in
            #if os(macOS)
            if !MacInputMethod.isComposing, let carried = TodoLines.typed(from: old, to: new) {
                put(carried)
                return
            }
            #endif
            if let found = Doc.extractInsertedImageUrl(from: old, to: new) {
                if ignoringImageUrl == found.url {
                    ignoringImageUrl = nil
                } else {
                    text = found.restored
                    Drafts.shared.set("journal", draftKey, Drafts.doc(found.restored), onlyHere: keepDraftLocal)
                    addImageUrl(found.url, fallback: new)
                    return
                }
            }
            if let offer = pastedBox, offer.textSnapshot != new {
                pastedBox = nil
            }
            // A draft or starter prefix (e.g. "- [ ] " on Today/Upcoming) put back in the box wasn't pasted.
            if pastedBox == nil, new != start, let inserted = Self.insertedSlice(from: old, to: new), inserted.count >= 2,
               Drafts.shared.get("journal", draftKey).map(Drafts.text) != new {
                let clip = PastedClip(text: inserted, rich: nil)
                let style = PasteStyle.chosen
                let styles = clip.distinct(from: style)
                if styles.count > 1, old.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    pastedBox = BoxPaste(clip: clip, style: style, styles: styles, textSnapshot: new)
                }
            }
            Drafts.shared.set("journal", draftKey, Drafts.doc(new), onlyHere: keepDraftLocal)
            let hasText = !TodoLines.isBlank(new)
            if let vid = filter.vaultId, let v = model.vault(vid), !model.lockedVaults.contains(vid), !v.isWithheld {
                if (v.members ?? 1) > 1 && v.canPost {
                    model.presence.noteTyping(vaultId: vid, hasText: hasText, model: model)
                } else if v.chat?.telegram != nil && !v.isSavedMessages {
                    model.telegram.noteTyping(vaultId: vid, hasText: hasText)
                }
            }
        }
        .onChange(of: filter.vaultId) { _, _ in stopTypingIndicators() }
        .onDisappear { stopTypingIndicators() }
        #if os(macOS)
        .onChange(of: window.pastePictureToBox) { _, _ in pasteFromClipboard() }
        #endif
        .onChange(of: Drafts.shared.arrived["journal:\(draftKey)"]) {
            // From another device: taken in while the box here is empty, or cleared if sent elsewhere while unfocused.
            if let doc = Drafts.shared.get("journal", draftKey) {
                if TodoLines.isBlank(text) { text = Drafts.text(doc) }
            } else if !focused, !TodoLines.isBlank(text) {
                text = start
            }
        }
        .onChange(of: window.focusBox) { _, count in
            guard count > 0 else { return }
            window.focusBox = 0
            focused = true
        }
        #if os(macOS)
        // A field taking the keyboard selects all it holds, so the first key would replace the draft or the checkbox.
        .onChange(of: focused) { _, on in
            guard on else { return }
            Task {
                let all = NSRange(location: 0, length: (text as NSString).length)
                if let editor, all.length > 0, editor.selectedRange() == all { editor.setSelectedRange(NSRange(location: all.length, length: 0)) }
            }
        }
        #endif
        .onChange(of: window.replyingTo) { _, target in if target != nil { focused = true } }
        // Gone from the page while recording: thrown away, as on the web.
        .onDisappear { recording.finish(keep: false) }
        .onChange(of: window.pastedToBox) { _, pasted in takePasted(pasted) }
        // Shown again for it, as picking stopped.
        .onAppear { takePasted(window.pastedToBox) }
        .onChange(of: picking) { _, items in
            guard !items.isEmpty else { return }
            picking = []
            Task { await handlePickedVisuals(items) }
        }
        // Files and pictures dropped on the box are added to it; a picture dragged from a web page comes by its address.
        .dropDestination(for: URL.self) { urls, _ in
            addFiles(urls)
            return !urls.isEmpty
        }
        .sheet(isPresented: $placing) {
            PlacePicker(initial: location?.place) { location = $0.map { CardLocation(lat: $0.lat, lng: $0.lng) } }
        }
        .sheet(item: $organizingSticker) { sticker in
            OrganizeStickerSheet(sticker: sticker)
        }
        .photosPicker(isPresented: $pickingPhotos, selection: $picking, matching: .any(of: [.images, .videos]))
        .fileImporter(isPresented: $importing, allowedContentTypes: [.item], allowsMultipleSelection: true) { result in
            guard case .success(let urls) = result else { return }
            addFiles(urls)
        }
        .sheet(isPresented: Binding(get: { !stagedMedia.isEmpty }, set: { if !$0 && !sendingStaged { stagedMedia = [] } })) {
            MediaSendSheet(
                items: $stagedMedia,
                sending: sendingStaged,
                progress: sendProgress,
                initialOptions: MediaSendOptions(viewOnce: viewOnce, silent: false, disappearSeconds: disappearSeconds),
                onSend: { drafts, opts in Task { await sendStagedMedia(drafts, options: opts) } },
                onCancel: { if !sendingStaged { stagedMedia = [] } }
            )
            .interactiveDismissDisabled(sendingStaged)
        }
        .onChange(of: text) { _, _ in
            if sendPreview != nil { sendPreview = nil }
        }
        .onChange(of: model.lockedVaults) { _, locked in
            if let v = unlock, !locked.contains(v.id) {
                unlock = nil
                let rem = pendingReminderAfterUnlock
                let sil = pendingSilentAfterUnlock
                pendingReminderAfterUnlock = nil
                pendingSilentAfterUnlock = false
                send(afterSavedReminder: rem, silent: sil)
            }
        }
    }

    /// What's typed after a / that starts the last line, while the box's menu of things to add is open.
    private var slashQuery: String? {
        let last = text.split(separator: "\n", omittingEmptySubsequences: false).last.map(String.init) ?? ""
        let words = last.hasPrefix(TodoLines.box) ? String(last.dropFirst(TodoLines.box.count)) : last
        guard words.hasPrefix("/"), !words.contains(" ") else { return nil }
        return String(words.dropFirst())
    }

    /// Text pasted in the journal outside a text field, taken as if pasted here.
    private func takePasted(_ pasted: String?) {
        guard let pasted else { return }
        window.pastedToBox = nil
        if let url = Doc.standaloneImageUrl(pasted) {
            let fallback = TodoLines.isBlank(text) ? text + pasted : text + "\n" + pasted
            addImageUrl(url, fallback: fallback)
            focused = true
            return
        }
        text = TodoLines.isBlank(text) ? text + pasted : text + "\n" + pasted
        focused = true
    }

    /// The `#` or `@` word being typed at the end, as the web's box suggests tags and due dates for it.
    private var typedWord: (String, String)? {
        guard let last = text.split(separator: " ", omittingEmptySubsequences: false).last?.split(separator: "\n", omittingEmptySubsequences: false).last else { return nil }
        guard let first = last.first, first == "#" || first == "@" else { return nil }
        return (String(first), String(last.dropFirst()))
    }

    /// What's offered for a `#` or `@` word, as the web's `tagItems` and `dateItems`.
    private func typeahead(_ mark: String, _ query: String) -> [TypeaheadMenu.Item] {
        let q = query.trimmingCharacters(in: .whitespaces).lowercased()
        if mark == "#" {
            let tags = tagsFor(model.index.tags, vaultId: targetVault, model.sharedInto)
            var found = tags.filter { q.isEmpty || $0.title.lowercased().contains(q) }
                .sorted { a, b in
                    let sa = a.title.lowercased().hasPrefix(q), sb = b.title.lowercased().hasPrefix(q)
                    return sa != sb ? sa : (a.pinned && !b.pinned)
                }
                .prefix(6)
                .map { TypeaheadMenu.Item(id: $0.id, label: "#" + $0.title, hint: model.index.tagGroups.groupOf[$0.id]?.title, icon: "tag", insert: "#\($0.title) ") }
            let exact = tags.contains { $0.title.lowercased() == q } || ["todo", "diary"].contains(q) || model.index.tagGroups.isGroupName(q)
            if !q.isEmpty, !exact, q.allSatisfy({ $0.isLetter || $0.isNumber || $0 == "_" || $0 == "-" }) {
                found.append(TypeaheadMenu.Item(id: "new", label: "#" + query.trimmingCharacters(in: .whitespaces), hint: "new tag", icon: "plus", insert: "#\(query.trimmingCharacters(in: .whitespaces)) "))
            }
            return Array(found)
        }
        var items: [TypeaheadMenu.Item] = []
        if let vid = filter.vaultId, let members = model.spaceMembersByVault[vid], !members.isEmpty {
            let matched = members.filter { m in
                q.isEmpty || m.handle.lowercased().contains(q) || m.name.lowercased().contains(q)
            }.prefix(6)
            items += matched.map { m in
                TypeaheadMenu.Item(
                    id: "mention:\(m.id)",
                    label: "@\(m.handle)",
                    hint: m.isYou ? "\(m.name) (you)" : m.name,
                    icon: "at",
                    insert: "@\(m.handle) "
                )
            }
        }
        let today = model.today
        let weekday = { (d: String) in DateKey.date(d).map { $0.formatted(.dateTime.weekday(.wide)).lowercased() } ?? "" }
        let words = ["today", "tomorrow"] + (2...7).map { weekday(DateKey.adding($0, to: today)) }
        let typed = q.wholeMatch(of: /\d{4}-\d{2}-\d{2}/) != nil && EntryParser.parseDue(q, today: today) != nil ? [q] : []
        items += (words + typed).filter { $0.hasPrefix(q) }.compactMap { w -> TypeaheadMenu.Item? in
            guard let due = EntryParser.parseDue(w, today: today) else { return nil }
            return TypeaheadMenu.Item(id: w, label: "@" + w, hint: DateKey.relativeDay(due, today: today), icon: "calendar", insert: "@\(w) ")
        }
        if let time = TimeKey.parse(q) {
            items.append(TypeaheadMenu.Item(id: "time", label: "@" + q, hint: TimeKey.format(time), icon: "clock", insert: "@\(q) "))
        }
        if !q.isEmpty {
            items += Repeat.choices.map(\.word).filter { $0.hasPrefix(q) }.compactMap { w in
                Repeat.parse(w).map { TypeaheadMenu.Item(id: w, label: "@" + w, hint: $0.label, icon: "repeat", insert: "@\(w) ") }
            }
        }
        return items
    }

    /// Puts the word picked in place of the one being typed.
    private func pickTypeahead(_ item: TypeaheadMenu.Item) {
        guard let (mark, query) = typedWord else { return }
        text = String(text.dropLast(mark.count + query.count)) + item.insert
        focused = true
    }

    private func emojiShortcodeItems(_ query: String) -> [TypeaheadMenu.Item] {
        let spaced = query.replacingOccurrences(of: "_", with: " ").replacingOccurrences(of: "-", with: " ")
        var hits = EmojiData.search(query)
        if spaced != query {
            var seen = Set(hits)
            for ch in EmojiData.search(spaced) where seen.insert(ch).inserted {
                hits.append(ch)
            }
        }
        return hits.prefix(8).map { ch in
            TypeaheadMenu.Item(id: "emoji:\(ch)", label: ch, hint: ":\(query):", icon: "face.smiling", insert: ch)
        }
    }

    private func pickEmojiShortcode(_ item: TypeaheadMenu.Item, tokenLength: Int) {
        guard text.count >= tokenLength else { return }
        put(String(text.dropLast(tokenLength)) + item.insert + " ")
        model.stickers.recordEmoji(item.insert)
        focused = true
    }

    private func stopTypingIndicators() {
        model.presence.stopTyping(model: model)
        model.telegram.stopTyping()
    }

    /// After a send: drops the reply bar if it still shows what was replied to, stops typing, and tells the page.
    private func didSend(replyingTo target: ReplyTarget?) {
        if window.replyingTo == target { window.replyingTo = nil }
        stopTypingIndicators()
        onSent()
    }

    /// Closes the tray and sends a sticker as a reply to what the reply bar shows, clearing the bar once it's sent.
    private func sendFromTray(_ send: @escaping @MainActor (CardReply?) async -> Bool) {
        let target = activeReply
        let reply = target.map { CardReply.of($0.card, quote: $0.quote) }
        showEmojiTray = false
        Task {
            guard await send(reply) else { return }
            if window.replyingTo == target { window.replyingTo = nil }
            onSent()
        }
    }

    private func insertEmojiAtCursor(_ ch: String) {
        #if os(macOS)
        if let editor {
            editor.insertText(ch, replacementRange: editor.selectedRange())
            return
        }
        #endif
        text += ch
    }

    /// Takes the /word off the last line, then starts that line as the item picked, or opens what it adds.
    private func pickSlash(_ item: SlashMenu.Item) {
        var lines = text.split(separator: "\n", omittingEmptySubsequences: false).map(String.init)
        lines[lines.count - 1] = item.marker ?? ""
        text = lines.joined(separator: "\n")
        switch item.id {
        case "photo": pickingPhotos = true
        case "file": importing = true
        case "voice": recordNow += 1
        case "location": attachLocation()
        default: break
        }
        focused = true
    }

    /// The space what's added goes into: the journal's, or Quick notes.
    private var targetVault: String { filter.vaultId ?? model.quickNotesVault?.id ?? "" }

    /// Whether picking/pasting/dropping visual media should open the Telegram-style Send Media sheet
    /// instead of inserting inline into a longer note or todo.
    private var shortCaptionForSheet: String? {
        guard attached.isEmpty else { return nil }
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty { return "" }
        if trimmed.contains("#") || trimmed.contains("@") || Self.startsTodo(trimmed) { return nil }
        return Drafts.doc(trimmed).flatMap { MediaEntry.extractShortCaption($0) }
    }

    private static func startsTodo(_ words: String) -> Bool { ["☐", "☑", "[]", "[ ]"].contains { words.hasPrefix($0) } }

    /// The photo or video's node once it's attached; nil when it was staged instead, or couldn't be added.
    @discardableResult
    private func stageOrAttachVisual(data: Data, name: String, mime: String, isVideo: Bool, motionVideo: (data: Data, mime: String)? = nil) async -> JSONValue? {
        if !stagedMedia.isEmpty || shortCaptionForSheet != nil {
            let cap = stagedMedia.isEmpty ? (shortCaptionForSheet ?? "") : ""
            stagedMedia.append(StagedMediaDraft.make(data: data, name: name, mime: mime, isVideo: isVideo, caption: cap, motionVideo: motionVideo))
            return nil
        }
        do {
            let node = isVideo
                ? try await Attachments.shared.addVideo(data, name: name, mime: mime, vaultId: targetVault, model: model)
                : try await Attachments.shared.addPhoto(data, vaultId: targetVault, model: model, fileName: name, motionVideo: motionVideo)
            attached.append(node)
            return node
        } catch {
            model.say(error.localizedDescription)
            return nil
        }
    }

    private func handlePickedVisuals(_ items: [PhotosPickerItem]) async {
        let vault = targetVault
        var added: [JSONValue] = []
        for item in items {
            guard let data = try? await item.loadTransferable(type: Data.self) else { continue }
            let isVideo = item.supportedContentTypes.contains { $0.conforms(to: .movie) }
            let type = item.supportedContentTypes.first { $0.conforms(to: isVideo ? .movie : .image) }
            let ext = type?.preferredFilenameExtension ?? (isVideo ? "mov" : "jpg")
            let mime = type?.preferredMIMEType ?? (isVideo ? "video/quicktime" : "image/jpeg")
            if let node = await stageOrAttachVisual(data: data, name: isVideo ? "Video.\(ext)" : "Photo.\(ext)", mime: mime, isVideo: isVideo) { added.append(node) }
        }
        await Attachments.shared.tellKept(added, vaultId: vault, model: model)
    }

    private func sendStagedMedia(_ drafts: [StagedMediaDraft], options: MediaSendOptions) async {
        guard !drafts.isEmpty, !sendingStaged else { return }
        sendingStaged = true
        sendProgress = (0, drafts.count)
        defer {
            sendingStaged = false
            sendProgress = nil
        }
        let vault = targetVault
        var ready: [(kind: String, node: JSONValue, caption: String)] = []
        for (i, d) in drafts.enumerated() {
            do {
                let node: JSONValue
                if d.isVideo {
                    node = try await Attachments.shared.addVideo(d.data, name: d.name, mime: d.mime, vaultId: vault, model: model)
                } else {
                    node = try await Attachments.shared.addPhoto(d.data, vaultId: vault, model: model, fileName: d.name, skipVision: options.viewOnce, motionVideo: d.motionVideo)
                }
                ready.append((d.isVideo ? "video" : "photo", node, d.caption))
            } catch {
                model.say(error.localizedDescription)
            }
            sendProgress = (i + 1, drafts.count)
        }
        guard !ready.isEmpty else { return }
        let target = activeReply
        let reply = target.map { CardReply.of($0.card, quote: $0.quote) }
        let loc = location
        let exp: Int64? = options.disappearSeconds > 0 ? Repository.milliseconds() + Int64(options.disappearSeconds) * 1000 : nil
        let ids = await model.savePureMedia(
            items: ready,
            vaultId: filter.vaultId,
            tags: filter.tagId.map { [$0] } ?? [],
            replyTo: reply,
            location: loc,
            toastPrefix: options.silent ? "Sent silently" : "Sent",
            silent: options.silent,
            expiresAt: exp,
            viewOnce: options.viewOnce
        )
        if !ids.isEmpty {
            text = start
            pastedBox = nil
            disappearSeconds = 0
            viewOnce = false
            Drafts.shared.set("journal", draftKey, nil)
            if location == loc { location = nil }
            didSend(replyingTo: target)
            stagedMedia = []
            // Not waited for: the box is free again meanwhile.
            Task { await Attachments.shared.tellKept(ready.map(\.node), vaultId: vault, model: model, sent: true) }
        }
    }

    /// Attaches raw image bytes as a photo (opening Send Media sheet when the box is empty or has a short caption).
    private func addImageData(_ data: Data) {
        Task {
            let vault = targetVault
            if let node = await stageOrAttachVisual(data: data, name: "Photo.jpg", mime: "image/jpeg", isVideo: false) {
                await Attachments.shared.tellKept([node], vaultId: vault, model: model)
            }
        }
    }

    /// Brings in a pasted picture URL (a `data:image/` URI locally, or a web picture through the server) as a photo,
    /// keeping focus in the box; restores `fallback` into the text if bringing it in fails.
    private func addImageUrl(_ url: String, fallback: String? = nil) {
        let vault = targetVault
        focused = true
        Task {
            do {
                let data: Data
                if let inline = Doc.decodeDataImage(url) {
                    data = inline
                } else {
                    data = try await model.api.fetchPicture(url)
                }
                let node = try await Attachments.shared.addPhoto(data, vaultId: vault, model: model)
                attached.append(node)
                await Attachments.shared.tellKept([node], vaultId: vault, model: model)
            } catch {
                model.say(error.localizedDescription)
                if let fallback {
                    ignoringImageUrl = url
                    text = fallback
                }
            }
        }
    }

    #if os(macOS)
    /// Whether the Mac clipboard holds a picture, file, picture-only HTML, or standalone picture URL for the writing box.
    static func clipboardHasPictureOrFile() -> Bool {
        let board = NSPasteboard.general
        if let urls = board.readObjects(forClasses: [NSURL.self], options: [.urlReadingFileURLsOnly: true]) as? [URL], !urls.isEmpty { return true }
        if board.data(forType: .png) != nil || board.data(forType: .tiff) != nil { return true }
        if let html = board.string(forType: .html) {
            let found = Doc.picturesInHtml(html)
            if !found.sources.isEmpty && found.alone { return true }
        }
        if let str = board.string(forType: .string), Doc.standaloneImageUrl(str) != nil { return true }
        return false
    }

    private func pasteFromClipboard() {
        let board = NSPasteboard.general
        if let urls = board.readObjects(forClasses: [NSURL.self], options: [.urlReadingFileURLsOnly: true]) as? [URL], !urls.isEmpty {
            addFiles(urls)
            focused = true
            return
        }
        if let data = board.data(forType: .png) ?? board.data(forType: .tiff) {
            addImageData(data)
            return
        }
        if let html = board.string(forType: .html) {
            let found = Doc.picturesInHtml(html)
            if !found.sources.isEmpty && found.alone {
                found.sources.forEach { addImageUrl($0) }
                return
            }
        }
        if let str = board.string(forType: .string), let url = Doc.standaloneImageUrl(str) {
            let fallback = text.isEmpty ? str : text + "\n" + str
            addImageUrl(url, fallback: fallback)
            return
        }
    }
    #endif

    /// Adds one or more files/URLs, pairing Apple Live Photo still + `.MOV`/`.MP4` uploads sharing a basename.
    private func addFiles(_ urls: [URL]) {
        guard !urls.isEmpty else { return }
        let vault = targetVault
        struct LoadedFile {
            let url: URL
            let data: Data
            let name: String
            let mime: String
            let isImage: Bool
            let isVideo: Bool
        }
        Task {
            var local: [LoadedFile] = []
            var added: [JSONValue] = []
            for url in urls {
                if url.scheme?.hasPrefix("http") == true {
                    do {
                        let node = try await Attachments.shared.addPhoto(try await model.api.fetchPicture(url.absoluteString), vaultId: vault, model: model)
                        attached.append(node)
                        added.append(node)
                    } catch {
                        model.say(error.localizedDescription)
                    }
                    continue
                }
                let type = UTType(filenameExtension: url.pathExtension)
                let data = await Task.detached { () -> Data? in
                    let scoped = url.startAccessingSecurityScopedResource()
                    defer { if scoped { url.stopAccessingSecurityScopedResource() } }
                    return try? Data(contentsOf: url)
                }.value
                guard let data else {
                    model.say("That file can't be read. Save it to a folder first, then add it from there.")
                    continue
                }
                let isVideo = type?.conforms(to: .movie) == true
                let isImage = type?.conforms(to: .image) == true && type?.conforms(to: .svg) != true
                let mime = type?.preferredMIMEType ?? (isVideo ? "video/mp4" : isImage ? "image/jpeg" : "application/octet-stream")
                local.append(LoadedFile(url: url, data: data, name: url.lastPathComponent, mime: mime, isImage: isImage, isVideo: isVideo))
            }
            let paired = MotionPhoto.pairLivePhotos(local, nameOf: \.name, isImage: \.isImage, isVideo: \.isVideo, sizeOf: { $0.data.count })
            for entry in paired {
                let f = entry.item
                let motion = entry.motion.map { ($0.data, $0.mime) }
                do {
                    if f.isVideo || f.isImage {
                        if let node = await stageOrAttachVisual(data: f.data, name: f.name, mime: f.mime, isVideo: f.isVideo, motionVideo: f.isVideo ? nil : motion) { added.append(node) }
                    } else {
                        let node = try await Attachments.shared.addFile(f.data, name: f.name, mime: f.mime, vaultId: vault, model: model)
                        attached.append(node)
                        added.append(node)
                    }
                } catch {
                    model.say(error.localizedDescription)
                }
            }
            await Attachments.shared.tellKept(added, vaultId: vault, model: model)
        }
    }

    private static func insertedSlice(from old: String, to new: String) -> String? {
        guard new.count > old.count else { return nil }
        let o = Array(old), n = Array(new)
        var p = 0
        while p < o.count, p < n.count, o[p] == n[p] { p += 1 }
        var q = 0
        while q < o.count - p, q < n.count - p, o[o.count - 1 - q] == n[n.count - 1 - q] { q += 1 }
        return String(n[p..<(n.count - q)])
    }

    private func attachLocation() {
        guard !locating else { return }
        let isPrivateTarget = model.vault(targetVault).map { $0.isEncrypted || $0.isPrivate || $0.hidden } ?? false
        locating = true
        Task {
            do {
                location = try await LocationFetcher.shared.fetch(named: !isPrivateTarget)
            } catch {
                model.say(error.localizedDescription)
            }
            locating = false
        }
    }

    private func shareLiveLocation(minutes: Int) {
        let vid = targetVault
        guard !vid.isEmpty else { return }
        if model.lockedVaults.contains(vid) {
            unlock = model.vault(vid)
            return
        }
        guard !locating else { return }
        let isPrivateTarget = model.vault(vid).map { $0.isEncrypted || $0.isPrivate || $0.hidden } ?? false
        locating = true
        Task {
            defer { locating = false }
            do {
                let loc = try await LocationFetcher.shared.fetch(named: !isPrivateTarget)
                let now = Repository.milliseconds()
                let expiresAt = now + Int64(minutes) * 60 * 1000
                let live = LiveLocation(expiresAt: expiresAt, active: true, updatedAt: now)
                let target = activeReply
                let reply = target.map { CardReply.of($0.card, quote: $0.quote) }
                let entry = Entry(kind: .note, diary: false, title: "", content: Doc.empty, tags: [], due: nil)
                let opts = SaveOptions(
                    journal: filter,
                    today: model.today,
                    location: loc,
                    replyTo: reply,
                    liveLocation: live
                )
                switch await model.save([entry], opts) {
                case .saved(let ids, _):
                    if let cid = ids.first {
                        LiveLocationTracker.shared.start(cardId: cid, vaultId: vid, expiresAt: expiresAt, model: model)
                        didSend(replyingTo: target)
                        await model.caughtUp()
                        window.lastSaved = cid
                        model.say("Sharing live location for \(Vault.ChatSettings.formatDuration(minutes * 60))")
                    }
                case .unlock(let lockedId):
                    unlock = model.vault(lockedId)
                case .nothing:
                    break
                }
            } catch {
                model.say(error.localizedDescription)
            }
        }
    }

    private func parseComposerEntries(typed: String, pasteChoice: BoxPaste?, added: [JSONValue], loc: CardLocation?, boxAlone: Bool) -> [Entry] {
        var entries = if let pasteChoice {
            EntryParser.entries(from: {
                switch pasteChoice.style {
                case .plain: return PastedClip.plainDoc(typed)
                case .markdown: return MarkdownImport.doc(typed)
                case .rich:
                    if let rich = pasteChoice.clip.rich { return DocText(text: rich, stash: [:]).doc(in: fontContext) }
                    return PastedClip.plainDoc(typed)
                }
            }(), today: model.today)
        } else {
            EntryParser.parseEntries(boxAlone && !added.isEmpty ? "[] Photo" : TodoLines.marks(typed), today: model.today)
        }
        if !added.isEmpty {
            if let last = entries.indices.last {
                let words = (entries[last].content["content"]?.arrayValue ?? []).filter { !($0["type"] == "paragraph" && $0["content"] == nil) }
                entries[last].content = ["type": "doc", "content": .array(words + added)]
            } else {
                entries = EntryParser.entries(from: ["type": "doc", "content": .array(added)], today: model.today)
            }
        }
        if entries.isEmpty, let loc {
            entries = [boxAlone
                ? Entry(kind: .todo, diary: false, title: loc.displayName, content: Doc.empty, tags: [], due: nil)
                : Entry(kind: .note, diary: false, title: "", content: Doc.empty, tags: [], due: nil)]
        }
        return entries
    }

    private func attachReminderAfterSave(cardId: String, pick: ReminderPickResult) async {
        let savedCard = model.card(cardId)
        let vid = savedCard?.vaultId ?? targetVault
        let v = model.vault(vid)
        let cardTitle = (v?.isEncrypted == true) ? "" : (savedCard?.displayTitle ?? "")
        do {
            _ = try await model.entryReminders.setReminder(
                cardId: cardId,
                vaultId: vid,
                remindAt: pick.at,
                scope: pick.scope,
                title: cardTitle,
                model: model
            )
            Reminders.saySet("Sent · Reminder \(EntryReminders.formatReminderTime(pick.at))", model: model)
        } catch {
            model.say("Sent, but couldn’t set reminder.")
        }
    }

    private func send(skipTranslate: Bool = false, afterSavedReminder: ReminderPickResult? = nil, silent: Bool = false) {
        guard !sending else { return }
        let typed = text
        let pasteChoice = pastedBox?.textSnapshot == typed ? pastedBox : nil
        let added = Transcriber.shared.fill(attached)
        let loc = location
        guard !TodoLines.isBlank(typed) || !added.isEmpty || loc != nil else { return }
        let words = typed.trimmingCharacters(in: .whitespacesAndNewlines)
        let spaceTrCfg = Translations.shared.configFor(targetVault)
        let nowMs = Repository.milliseconds()
        let exp: Int64? = disappearSeconds > 0 ? nowMs + Int64(disappearSeconds) * 1000 : nil
        let isViewOnce = viewOnce
        // An empty checkbox: what's added with it is a todo.
        let boxAlone = TodoLines.isBlank(typed) && Self.startsTodo(words)
        // Pure media fast path: a single attached file/voice/photo/video with empty or short caption creates a pure media entry.
        if added.count == 1,
           let kind = MediaEntry.detectPureMediaKind(["type": "doc", "content": .array(added)]),
           !words.contains("#"), !words.contains("@"), !Self.startsTodo(words),
           (!spaceTrCfg.sendEnabled || skipTranslate || words.isEmpty),
           let cap = words.isEmpty ? "" : Drafts.doc(words).flatMap({ MediaEntry.extractShortCaption($0) }) {
            let target = activeReply
            let reply = target.map { CardReply.of($0.card, quote: $0.quote) }
            sending = true
            Task {
                defer { sending = false }
                let ids = await model.savePureMedia(
                    items: [(kind, added[0], cap)],
                    vaultId: filter.vaultId,
                    tags: filter.tagId.map { [$0] } ?? [],
                    replyTo: reply,
                    location: loc,
                    toastPrefix: silent ? "Sent silently" : "Sent",
                    silent: silent,
                    expiresAt: exp,
                    viewOnce: isViewOnce
                )
                if !ids.isEmpty {
                    if text == typed { text = start; pastedBox = nil; Drafts.shared.set("journal", draftKey, nil) }
                    if location == loc { location = nil }
                    disappearSeconds = 0
                    viewOnce = false
                    didSend(replyingTo: target)
                    let sent = Set(added.compactMap { $0["attrs"]?["id"]?.stringValue })
                    attached.removeAll { sent.contains($0["attrs"]?["id"]?.stringValue ?? "") }
                    if let afterSavedReminder, let lastId = ids.last {
                        await model.caughtUp()
                        await attachReminderAfterSave(cardId: lastId, pick: afterSavedReminder)
                    }
                }
            }
            return
        }
        // Photos and files go with the last entry written, as in the web's box, where they sit after the words; alone
        // they're a note of their own, or a todo named Photo.
        let entries = parseComposerEntries(typed: typed, pasteChoice: pasteChoice, added: added, loc: loc, boxAlone: boxAlone)
        let target = activeReply
        let reply = target.map { CardReply.of($0.card, quote: $0.quote) }
        let opts = SaveOptions(
            journal: filter,
            today: model.today,
            location: loc,
            replyTo: reply,
            silent: silent,
            expiresAt: exp,
            viewOnce: isViewOnce
        )
        let shouldTranslateSend = spaceTrCfg.sendEnabled && !skipTranslate && !targetVault.isEmpty && !isViewOnce
        let sendToLang = effectiveSendTarget(for: spaceTrCfg).code
        let allowCloud = model.vault(targetVault)?.allowsCloudTranslate != false
        sending = true
        Task {
            defer { sending = false }
            var finalEntries = entries
            if shouldTranslateSend {
                var out: [Entry] = []
                out.reserveCapacity(entries.count)
                for var entry in entries {
                    guard let pieces = TranslationCore.extractEntryTranslationPieces(entry, titleOf: model.index.titleOf) else {
                        out.append(entry)
                        continue
                    }
                    let tr = await Translations.shared.translateDraftText(pieces: pieces, to: sendToLang, allowCloud: allowCloud, model: model)
                    switch tr.kind {
                    case "done":
                        entry.sentTranslation = SentTranslation(
                            from: tr.from,
                            to: tr.to,
                            pieces: tr.pieces,
                            source: pieces.joined(separator: "\n"),
                            via: tr.via,
                            sig: tr.sig
                        )
                        out.append(entry)
                    case "same":
                        out.append(entry)
                    default:
                        let msg = tr.kind == "limit"
                            ? "Daily translation limit reached. Draft kept."
                            : "Couldn’t translate before sending. Draft kept."
                        model.toast = Toast(
                            message: msg,
                            undo: false,
                            action: Toast.Action(name: "Send as written") { send(skipTranslate: true, afterSavedReminder: afterSavedReminder, silent: silent) }
                        )
                        return
                    }
                }
                finalEntries = out
            }
            switch await model.save(finalEntries, opts) {
            case .saved(let ids, _):
                sendPreview = nil
                if text == typed { text = start; pastedBox = nil; Drafts.shared.set("journal", draftKey, nil) }
                if location == loc { location = nil }
                disappearSeconds = 0
                viewOnce = false
                didSend(replyingTo: target)
                let sent = Set(added.compactMap { $0["attrs"]?["id"]?.stringValue })
                attached.removeAll { sent.contains($0["attrs"]?["id"]?.stringValue ?? "") }
                // Once the stream has it, so there's somewhere to scroll to.
                await model.caughtUp()
                window.lastSaved = ids.last
                if let afterSavedReminder, let lastId = ids.last {
                    await attachReminderAfterSave(cardId: lastId, pick: afterSavedReminder)
                }
            case .unlock(let vaultId):
                pendingReminderAfterUnlock = afterSavedReminder
                pendingSilentAfterUnlock = silent
                unlock = model.vault(vaultId)
            case .nothing:
                break
            }
        }
    }
}

/// What can be done to entries picked together, as the web app's `BatchBar`: how many are picked, then icons to tag
/// them (a panel of their tags, each × to take it off all, and a field to add one to all), mark todos done or not,
/// waiting or dated (a panel of Today, Tomorrow, In a week and No date), make them todos or notes, move them to a vault,
/// stack, copy, archive or trash them, and × to stop.
struct BatchBar: View {
    @Environment(AppModel.self) private var model
    @Environment(WindowState.self) private var window
    @Binding var picked: Set<String>
    let all: [String]
    enum Panel { case tags, due }
    @State private var panel: Panel?
    @State private var query = ""

    var body: some View {
        let cards = picked.compactMap { model.card($0) }.sorted { $0.createdAt < $1.createdAt }
        let editable = cards.filter { !$0.viewOnce && model.canEdit($0) }
        let manageable = cards.filter { model.canManage($0) }
        let movable = manageable.filter { !$0.viewOnce }
        let copyable = cards.filter { !$0.viewOnce }
        let pinnable = cards.filter { !$0.archived && !$0.template && !$0.viewOnce && model.canPin($0) }
        let allPinned = !pinnable.isEmpty && pinnable.allSatisfy { $0.pinnedAt != nil }
        let todos = editable.filter { $0.type == .todo }
        let open = todos.filter { !$0.isDone }
        let waiting = !open.isEmpty && open.allSatisfy(\.waiting)
        let archiving = movable.contains { !$0.archived }
        let targets = model.vaults.filter { isWriteOrImportTarget($0, lockedVaults: model.lockedVaults) }
        let none = cards.isEmpty
        let forwardable = Forwarding.forwardableCards(cards)
        let forwardSpaces = Forwarding.destinations(vaults: model.vaults, locked: model.lockedVaults)
        VStack(spacing: 0) {
            if panel == .tags, !none { tagsPanel(editable) }
            if panel == .due, !todos.isEmpty { duePanel(todos) }
            #if os(iOS)
            // Compact iOS bottom bar: omit duplicate "N selected" (shown in navigation bar) and keep 5 evenly-spaced
            // >=44pt buttons with secondary bulk actions cleanly tucked in a native More menu so no icon ever clips.
            HStack(spacing: 0) {
                tool("tag", "Tags", "Add or remove tags", active: panel == .tags) { panel = panel == .tags ? nil : .tags }
                    .disabled(none)
                    .frame(maxWidth: .infinity)

                if targets.count > 1, !movable.isEmpty {
                    Menu {
                        ForEach(targets) { v in
                            Button(v.name) {
                                moveCards(movable, to: v)
                            }
                        }
                    } label: {
                        Image(systemName: "folder")
                            .font(.system(size: 18))
                            .foregroundStyle(Theme.text)
                            .frame(width: 44, height: 44)
                            .contentShape(Rectangle())
                    }
                    .accessibilityLabel("Move to…")
                    .frame(maxWidth: .infinity)
                }

                tool("archivebox", archiving ? "Archive" : "Unarchive", archiving ? "Archive: out of the journal, still in search" : "Unarchive: back to the journal") {
                    model.archive(movable.map(\.id), archiving)
                    picked = []
                }
                .disabled(movable.isEmpty)
                .frame(maxWidth: .infinity)

                tool("trash", "Move to Trash", "Move to Trash (Delete)") {
                    model.trash(manageable.map(\.id))
                    picked = []
                }
                .disabled(manageable.isEmpty)
                .frame(maxWidth: .infinity)

                Menu {
                    if !todos.isEmpty {
                        Button { setStatus(todos, done: true) } label: { Label("Mark done", systemImage: "checkmark.circle") }
                        Button { setStatus(todos, done: false) } label: { Label("Mark not done", systemImage: "circle") }
                        if !open.isEmpty {
                            Button {
                                let on = !waiting
                                model.performEach(open.map(\.id), say: on ? "Marked \(open.count) waiting" : "\(open.count) no longer waiting") { repo, id, group in
                                    try await repo.update(id, group: group) { $0.waiting = on }
                                }
                            } label: { Label(waiting ? "No longer waiting" : "Mark waiting", systemImage: "hourglass") }
                        }
                        Button { panel = panel == .due ? nil : .due } label: { Label("Set due date…", systemImage: "calendar") }
                    }
                    if editable.contains(where: { $0.type == .note }) {
                        Button { retype(editable.filter { $0.type == .note }, to: .todo) } label: { Label("Make them todos", systemImage: "checkmark.circle") }
                    }
                    if !todos.isEmpty {
                        Button { retype(todos, to: .note) } label: { Label("Make them notes", systemImage: "doc.text") }
                    }
                    if editable.count > 1 {
                        Button { stack(editable) } label: { Label("Stack", systemImage: "square.stack") }
                    }
                    if !pinnable.isEmpty {
                        Button { model.pin(pinnable, !allPinned) } label: { Label(allPinned ? "Unpin" : "Pin", systemImage: allPinned ? "pin.slash" : "pin") }
                    }
                    if !model.viewOnly && !forwardable.isEmpty && !forwardSpaces.isEmpty {
                        Button { window.panel = .forward(forwardable.map(\.id)) } label: { Label("Forward to…", systemImage: "arrowshape.turn.up.right") }
                    }
                    if !copyable.isEmpty {
                        Button { Clipboard.copyEntries(copyable, model: model) } label: { Label("Copy", systemImage: "doc.on.doc") }
                    }
                } label: {
                    Image(systemName: "ellipsis.circle")
                        .font(.system(size: 18))
                        .foregroundStyle(Theme.text)
                        .frame(width: 44, height: 44)
                        .contentShape(Rectangle())
                }
                .disabled(none)
                .accessibilityLabel("More actions")
                .frame(maxWidth: .infinity)
            }
            .padding(.horizontal, 8)
            .padding(.vertical, 4)
            #else
            HStack(spacing: 4) {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 4) {
                        tool("tag", "Tags", "Add or remove tags", active: panel == .tags) { panel = panel == .tags ? nil : .tags }.disabled(none)
                        if !todos.isEmpty {
                            Button("Done") { setStatus(todos, done: true) }.buttonStyle(.bordered)
                            Button("Not done") { setStatus(todos, done: false) }.buttonStyle(.borderless)
                            if !open.isEmpty {
                                tool("hourglass", "Waiting", waiting ? "No longer waiting" : "Waiting on someone or something", active: waiting) {
                                    let on = !waiting
                                    model.performEach(open.map(\.id), say: on ? "Marked \(open.count) waiting" : "\(open.count) no longer waiting") { repo, id, group in
                                        try await repo.update(id, group: group) { $0.waiting = on }
                                    }
                                }
                            }
                            tool("calendar", "Due date", "Set a due date", active: panel == .due) { panel = panel == .due ? nil : .due }
                        }
                        if editable.contains(where: { $0.type == .note }) {
                            tool("checkmark.circle", "Make them todos", "Make the notes todos") { retype(editable.filter { $0.type == .note }, to: .todo) }
                        }
                        if !todos.isEmpty {
                            tool("doc.text", "Make them notes", "Make the todos notes") { retype(todos, to: .note) }
                        }
                        if targets.count > 1, !movable.isEmpty {
                            Menu("Move to…") {
                                ForEach(targets) { v in
                                    Button(v.name) {
                                        moveCards(movable, to: v)
                                    }
                                }
                            }
                            .fixedSize()
                        }
                        if editable.count > 1 {
                            tool("square.stack", "Stack", editable.contains(where: \.isStack) ? "Put them in the stack picked with them" : "Stack them: one entry holding them, in an order of their own") { stack(editable) }
                        }
                        if !pinnable.isEmpty {
                            tool(allPinned ? "pin.slash" : "pin", allPinned ? "Unpin" : "Pin", allPinned ? "Unpin from the top of the space" : "Pin to the top of the space", active: allPinned) {
                                model.pin(pinnable, !allPinned)
                            }
                        }
                        if !model.viewOnly && !forwardable.isEmpty && !forwardSpaces.isEmpty {
                            tool("arrowshape.turn.up.right", "Forward to…", "Forward to another space") {
                                window.panel = .forward(forwardable.map(\.id))
                            }
                        }
                        tool("doc.on.doc", "Copy", "Copy") {
                            Clipboard.copyEntries(copyable, model: model)
                        }
                        .disabled(copyable.isEmpty)
                    }
                }
                .frame(maxWidth: .infinity)
                tool("archivebox", archiving ? "Archive" : "Unarchive", archiving ? "Archive: out of the journal, still in search" : "Unarchive: back to the journal") {
                    model.archive(movable.map(\.id), archiving)
                    picked = []
                }
                .disabled(movable.isEmpty)
                tool("trash", "Move to Trash", "Move to Trash (Delete)") {
                    model.trash(manageable.map(\.id))
                    picked = []
                }
                .disabled(manageable.isEmpty)
                tool("xmark", "Stop selecting", "Stop selecting (Esc)") { picked = [] }
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 8)
            #endif
        }
        .buttonStyle(.borderless)
        .background(Theme.surface)
        .overlay(alignment: .top) { Theme.line.frame(height: 1) }
        .onChange(of: picked.isEmpty) { _, empty in if empty { panel = nil } }
    }

    private func moveCards(_ movable: [Card], to v: Vault) {
        let ids = movable.map(\.id)
        let needsReseal = movable.contains { (model.vault($0.vaultId)?.isEncrypted == true) != v.isEncrypted }
        model.perform { repo in
            let group = "batch-\(UUID().uuidString)"
            for id in ids { try await repo.move(id, toVault: v.id, group: group) }
            await model.say("Moved \(ids.count) to \(v.name)")
            if needsReseal {
                await model.refresh()
                _ = try? await VaultEncryption(model: model).reseal(v.id, seal: v.isEncrypted)
            }
        }
    }

    private func tool(_ icon: String, _ label: String, _ help: String, active: Bool = false, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            #if os(iOS)
            Image(systemName: icon).font(.system(size: 18)).frame(width: 44, height: 44)
                .background(RoundedRectangle(cornerRadius: 10).fill(active ? Theme.accentSoft : .clear))
                .contentShape(Rectangle())
            #else
            Image(systemName: icon).font(.system(size: 16)).frame(width: 34, height: 32)
                .background(RoundedRectangle(cornerRadius: 8).fill(active ? Theme.accentSoft : .clear))
            #endif
        }
        .foregroundStyle(active ? Theme.accent : Theme.text)
        .help(help)
        .accessibilityLabel(label)
    }

    /// Their tags, each × to take it off all of them, and a field to add one to all, making it if it's new.
    private func tagsPanel(_ cards: [Card]) -> some View {
        let counts = Dictionary(cards.flatMap(\.tags).map { ($0, 1) }, uniquingKeysWith: +)
        let present = model.index.resolveTags(model.index.tagGroups.order(Array(counts.keys)))
        let vaultIds = Array(Set(cards.map(\.vaultId)))
        let offered = tagsForAll(model.index.tags, vaultIds: vaultIds, model.sharedInto)
        let q = query.trimmingCharacters(in: .whitespaces).lowercased()
        let options = q.isEmpty ? [] : Array(offered.filter { $0.title.lowercased().contains(q) }.prefix(6))
        let exact = offered.first { $0.title.lowercased() == q }
        return VStack(alignment: .leading, spacing: 8) {
            if !present.isEmpty {
                CappedScrollView(maxHeight: 96) {
                    FlowLayout(spacing: 6) {
                        ForEach(present) { tag in
                            HStack(spacing: 4) {
                                Text("#" + tag.displayTitle)
                                if let n = counts[tag.id], n < cards.count { Text("\(n)").foregroundStyle(Theme.muted) }
                                Button { removeTag(tag, from: cards) } label: { Image(systemName: "xmark").scaledFont(10, weight: .semibold) }
                                    .buttonStyle(.plain)
                                    .accessibilityLabel("Remove #\(tag.displayTitle) from the selected entries")
                            }
                            .scaledFont(13)
                            .padding(.horizontal, 10).padding(.vertical, 4)
                            .background(Capsule().fill(tag.color.map { Theme.tint($0).opacity(0.24) } ?? Theme.sunken))
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                }
            }
            TextField("Add a tag to all", text: $query)
                .textFieldStyle(.roundedBorder)
                .onSubmit { create(exact: exact, vaultIds: vaultIds, cards: cards) }
            if !q.isEmpty {
                FlowLayout(spacing: 6) {
                    ForEach(options) { t in Button(t.displayTitle) { addTag(t.id, t.displayTitle, to: cards) }.buttonStyle(.bordered) }
                    if exact == nil { Button("Create “\(query.trimmingCharacters(in: .whitespaces))”") { create(exact: nil, vaultIds: vaultIds, cards: cards) }.buttonStyle(.bordered) }
                }
            }
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func duePanel(_ todos: [Card]) -> some View {
        let today = model.today
        return ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                Button("Today") { setDue(todos, today) }
                Button("Tomorrow") { setDue(todos, DateKey.adding(1, to: today)) }
                Button("In a week") { setDue(todos, DateKey.adding(7, to: today)) }
                Button("No date") { setDue(todos, nil) }.buttonStyle(.borderless)
            }
            .buttonStyle(.bordered)
            .padding(12)
        }
    }

    private func setDue(_ todos: [Card], _ due: String?) {
        model.performEach(todos.map(\.id), say: "Changed the due date of \(todos.count == 1 ? "1 todo" : "\(todos.count) todos")") { repo, id, group in
            try await repo.update(id, group: group) { $0.due = due }
        }
        panel = nil
    }

    private func setStatus(_ todos: [Card], done: Bool) {
        let today = model.today
        let ids = todos.filter { $0.isDone != done }.map(\.id)
        model.performEach(ids, say: done ? "Marked \(ids.count) done" : "Reopened \(ids.count)") { repo, id, group in
            _ = try await repo.setDone(id, done, today: today, group: group)
        }
    }

    private func retype(_ cards: [Card], to type: CardType) {
        let n = cards.count
        model.performEach(cards.map(\.id), say: type == .todo ? "Made \(n) into \(n == 1 ? "a todo" : "todos")" : "Made \(n) into \(n == 1 ? "a note" : "notes")") { repo, id, group in
            try await repo.retype(id, to: type, group: group)
        }
    }

    private func addTag(_ tagId: String, _ name: String, to cards: [Card]) {
        query = ""
        let groups = model.index.tagGroups
        model.performEach(cards.map(\.id), say: "Tagged \(cards.count == 1 ? "1 entry" : "\(cards.count) entries") #\(name)") { repo, id, group in
            try await repo.update(id, group: group) { $0.tags = groups.with($0.tags, tagId) }
        }
    }

    private func removeTag(_ tag: Card, from cards: [Card]) {
        let ids = cards.filter { $0.tags.contains(tag.id) }.map(\.id)
        model.performEach(ids, say: "Removed #\(tag.displayTitle) from \(ids.count == 1 ? "1 entry" : "\(ids.count) entries")") { repo, id, group in
            try await repo.update(id, group: group) { $0.tags = $0.tags.filter { $0 != tag.id } }
        }
    }

    private func create(exact: Card?, vaultIds: [String], cards: [Card]) {
        let name = query.trimmingCharacters(in: .whitespaces).replacingOccurrences(of: "^#", with: "", options: .regularExpression)
        guard !name.isEmpty else { return }
        if let exact { return addTag(exact.id, exact.displayTitle, to: cards) }
        let id = UUID().uuidString.lowercased()
        let vault = vaultIds.count == 1 ? vaultIds[0] : nil
        model.perform { repo in _ = try await repo.createTag(id: id, title: name, vaultId: vault) }
        addTag(id, name, to: cards)
    }

    /// A new stack of the picked entries, or, with a stack among them, into that one.
    private func stack(_ cards: [Card]) {
        let ordered = cards.sorted { $0.createdAt < $1.createdAt }
        let stacks = model.index.live.filter(\.isStack)
        let into = ordered.first(where: \.isStack)
        let ids = ordered.map(\.id)
        let vault = ordered.first?.vaultId
        let group = model.repo.action()
        let window = window
        model.perform { repo in
            let target: Card
            if let into { target = into } else { target = try await repo.createNote(stack: [], vaultId: vault, group: group) }
            for (stackId, list) in stackPlan(ids, into: target, stacks: stacks + [target]) {
                try await repo.update(stackId, group: group) { $0.stack = list }
            }
            await MainActor.run { window.openStacks.insert(target.id) }
        }
        picked = []
        model.say("Stacked \(ids.count)", undoable: true)
    }
}

/// A photo or file added to the box, before it's saved, with an × to take it out.
struct AttachedThumb: View {
    let node: JSONValue
    let vaultId: String
    let remove: () -> Void

    var body: some View {
        ZStack(alignment: .topTrailing) {
            if node["type"] == "photo", let id = node["attrs"]?["id"]?.stringValue {
                PhotoThumb(media: .photo(id), vaultId: vaultId, size: 56)
            } else {
                VStack(spacing: 2) {
                    Image(systemName: Doc.fileSymbol(mime: node["attrs"]?["mime"]?.stringValue))
                    Text(node["attrs"]?["name"]?.stringValue ?? "File").font(.caption2).lineLimit(1)
                }
                .frame(width: 76, height: 56)
                .background(RoundedRectangle(cornerRadius: 6).fill(Theme.sunken))
            }
            Button(action: remove) { Image(systemName: "xmark.circle.fill").foregroundStyle(.white, .black.opacity(0.6)) }
                .buttonStyle(.plain).padding(2)
                .accessibilityLabel("Take it out")
        }
    }
}

/// ScrollView sized to its content up to `maxHeight`, preventing menus/tag panels from pushing the composer behind the keyboard.
struct CappedScrollView<Content: View>: View {
    let maxHeight: CGFloat
    @ViewBuilder let content: () -> Content
    @State private var contentHeight: CGFloat = 0

    var body: some View {
        ScrollView {
            content()
                .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { contentHeight = $0 }
        }
        .frame(maxHeight: contentHeight > 0 ? min(contentHeight, maxHeight) : maxHeight)
    }
}

/// A menu that opens while a `#` or `@` word is typed in the box, as the web's: tags, or dates, times and repeats.
struct TypeaheadMenu: View {
    struct Item: Identifiable {
        let id: String
        let label: String
        let hint: String?
        let icon: String
        let insert: String
    }

    let title: String
    let items: [Item]
    let pick: (Item) -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            Text(title).font(.caption.weight(.semibold)).foregroundStyle(Theme.muted).padding(.horizontal, 10).padding(.top, 6)
            CappedScrollView(maxHeight: 180) {
                VStack(alignment: .leading, spacing: 0) {
                    ForEach(items) { item in
                        Button { pick(item) } label: {
                            HStack(spacing: 10) {
                                Image(systemName: item.icon).frame(width: 20).foregroundStyle(Theme.muted)
                                Text(item.label)
                                Spacer()
                                if let hint = item.hint { Text(hint).font(.caption).foregroundStyle(Theme.muted) }
                            }
                            .padding(.horizontal, 10).padding(.vertical, 6)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                    }
                }
            }
        }
        .padding(.bottom, 4)
        .frame(maxWidth: 320, alignment: .leading)
        .background(RoundedRectangle(cornerRadius: 12).fill(Theme.surface))
        .overlay(RoundedRectangle(cornerRadius: 12).stroke(Theme.line))
    }
}

/// The box's menu of things to add, as the web's / menu: a todo, lists, a quote, a heading, a photo, a file or a voice
/// message, narrowed by what's typed after the /.
struct SlashMenu: View {
    struct Item: Identifiable {
        let id: String
        let label: String
        let icon: String
        let hint: String?
        let words: String
        let marker: String?
    }

    static let items: [Item] = [
        Item(id: "todo", label: "Todo", icon: "checkmark.square", hint: "[]", words: "todo task checkbox", marker: TodoLines.box),
        Item(id: "bullets", label: "Bullet list", icon: "list.bullet", hint: "-", words: "bullet list", marker: "- "),
        Item(id: "numbers", label: "Numbered list", icon: "list.number", hint: "1.", words: "numbered ordered list", marker: "1. "),
        Item(id: "quote", label: "Quote", icon: "text.quote", hint: ">", words: "quote blockquote", marker: "> "),
        Item(id: "photo", label: "Photo", icon: "photo", hint: nil, words: "photo image picture", marker: nil),
        Item(id: "file", label: "File", icon: "paperclip", hint: nil, words: "file attach attachment document pdf upload", marker: nil),
        Item(id: "voice", label: "Voice message", icon: "mic", hint: nil, words: "voice message record audio sound microphone dictate transcript", marker: nil),
        Item(id: "location", label: "Location", icon: "mappin.and.ellipse", hint: nil, words: "location place gps map coordinates here", marker: nil),
        Item(id: "heading", label: "Heading", icon: "textformat.size", hint: "#", words: "heading title", marker: "# "),
    ]

    let query: String
    let pick: (Item) -> Void

    var body: some View {
        let q = query.lowercased()
        let shown = Self.items.filter { q.isEmpty || $0.label.lowercased().hasPrefix(q) || $0.words.split(separator: " ").contains { $0.hasPrefix(q) } }
        if !shown.isEmpty {
            VStack(alignment: .leading, spacing: 0) {
                Text("Add").font(.caption.weight(.semibold)).foregroundStyle(Theme.muted).padding(.horizontal, 10).padding(.top, 6)
                CappedScrollView(maxHeight: 180) {
                    VStack(alignment: .leading, spacing: 0) {
                        ForEach(shown) { item in
                            Button { pick(item) } label: {
                                HStack(spacing: 10) {
                                    Image(systemName: item.icon).frame(width: 20).foregroundStyle(Theme.muted)
                                    Text(item.label)
                                    Spacer()
                                    if let hint = item.hint { Text(hint).font(.caption.monospaced()).foregroundStyle(Theme.muted) }
                                }
                                .padding(.horizontal, 10).padding(.vertical, 6)
                                .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                        }
                    }
                }
            }
            .padding(.bottom, 4)
            .frame(maxWidth: 320, alignment: .leading)
            .background(RoundedRectangle(cornerRadius: 12).fill(Theme.surface).shadow(color: .black.opacity(0.12), radius: 8, y: 2))
            .overlay(RoundedRectangle(cornerRadius: 12).stroke(Theme.line))
            .frame(maxWidth: .infinity, alignment: .leading)
        }
    }
}

#if os(iOS)
import UIKit

/// Multiline writing-box input on iOS that accepts pasted images, HTML `<img src>` pictures, and standalone picture
/// URLs without prompting the clipboard until the user explicitly chooses Paste, keeping focus so typing goes on.
private struct IOSBoxTextView: UIViewRepresentable {
    @Binding var text: String
    @Binding var isFocused: Bool
    /// What VoiceOver calls it: the prompt drawn behind it isn't the text view's own.
    let label: String
    let onBeginEditing: () -> Void
    let onPasteImage: (Data) -> Void
    let onPasteImageUrls: ([String], String?) -> Void
    let onPasteClip: (PastedClip) -> Void

    func makeCoordinator() -> Coordinator { Coordinator(self) }

    func makeUIView(context: Context) -> PasteAwareTextView {
        let view = PasteAwareTextView()
        view.delegate = context.coordinator
        view.backgroundColor = .clear
        view.font = .preferredFont(forTextStyle: .body)
        view.adjustsFontForContentSizeCategory = true
        view.textColor = UIColor(Theme.text)
        view.tintColor = UIColor(Theme.accent)
        view.textContainerInset = UIEdgeInsets(top: 6, left: 0, bottom: 6, right: 0)
        view.textContainer.lineFragmentPadding = 0
        view.isScrollEnabled = false
        view.setContentHuggingPriority(.defaultLow, for: .horizontal)
        view.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        view.onPaste = { [weak coordinator = context.coordinator] in
            coordinator?.handlePaste(in: view) ?? false
        }
        view.onMoveToWindow = { [weak coordinator = context.coordinator, weak view] in
            guard let coordinator, let view, coordinator.parent.isFocused, !view.isFirstResponder else { return }
            if !view.becomeFirstResponder() { coordinator.parent.isFocused = false }
        }
        view.text = text
        return view
    }

    func updateUIView(_ view: PasteAwareTextView, context: Context) {
        let coordinator = context.coordinator
        coordinator.parent = self
        if view.accessibilityLabel != label { view.accessibilityLabel = label }
        if view.text != text {
            view.setTextKeepingTail(text)
            view.invalidateIntrinsicContentSize()
            if view.isScrollEnabled { view.scrollRangeToVisible(view.selectedRange) }
        }
        if isFocused != view.isFirstResponder {
            // Defer responder changes out of updateUIView to avoid re-entrant SwiftUI state mutations.
            coordinator.focusTask?.cancel()
            coordinator.focusTask = Task { @MainActor in
                guard !Task.isCancelled else { return }
                let wantFocus = coordinator.parent.isFocused
                if wantFocus && !view.isFirstResponder {
                    // Not in a window yet: `didMoveToWindow` retries once it is.
                    guard view.window != nil else { return }
                    if !view.becomeFirstResponder() {
                        coordinator.parent.isFocused = false
                    }
                } else if !wantFocus && view.isFirstResponder {
                    view.resignFirstResponder()
                }
            }
        }
    }

    static func dismantleUIView(_ uiView: PasteAwareTextView, coordinator: Coordinator) {
        coordinator.focusTask?.cancel()
        coordinator.scrollTask?.cancel()
    }

    func sizeThatFits(_ proposal: ProposedViewSize, uiView: PasteAwareTextView, context: Context) -> CGSize? {
        let lineHeight = uiView.font?.lineHeight ?? 20
        let minHeight = ceil(lineHeight) + 12
        if let proposedWidth = proposal.width {
            if proposedWidth <= 0 {
                // Report a small flexible minimum so HStack ranks this view as flexible and gives it all leftover width.
                return CGSize(width: 44, height: minHeight)
            }
            if !proposedWidth.isFinite {
                return CGSize(width: max(uiView.bounds.width, 44), height: minHeight)
            }
        }
        let width = proposal.width.flatMap { $0.isFinite && $0 > 0 ? $0 : nil } ?? uiView.bounds.width
        guard width.isFinite && width > 0 else { return CGSize(width: 44, height: minHeight) }
        let maxHeight = ceil(lineHeight * 8) + uiView.textContainerInset.top + uiView.textContainerInset.bottom
        let fitted = uiView.sizeThatFits(CGSize(width: width, height: .greatestFiniteMagnitude))
        let needsScroll = fitted.height > maxHeight
        if uiView.isScrollEnabled != needsScroll {
            // Defer isScrollEnabled out of layout probes and re-measure against the real laid-out width.
            let coordinator = context.coordinator
            coordinator.scrollTask?.cancel()
            coordinator.scrollTask = Task { @MainActor in
                guard !Task.isCancelled else { return }
                let realWidth = uiView.bounds.width
                guard realWidth.isFinite && realWidth > 0 else { return }
                let realHeight = uiView.sizeThatFits(CGSize(width: realWidth, height: .greatestFiniteMagnitude)).height
                let shouldScroll = realHeight > maxHeight
                if uiView.isScrollEnabled != shouldScroll { uiView.isScrollEnabled = shouldScroll }
                if shouldScroll { uiView.scrollRangeToVisible(uiView.selectedRange) }
            }
        }
        return CGSize(width: width, height: min(max(fitted.height, minHeight), maxHeight))
    }

    final class Coordinator: NSObject, UITextViewDelegate {
        var parent: IOSBoxTextView
        var focusTask: Task<Void, Never>?
        var scrollTask: Task<Void, Never>?

        init(_ parent: IOSBoxTextView) { self.parent = parent }

        func textViewDidBeginEditing(_ textView: UITextView) {
            if !parent.isFocused { parent.isFocused = true }
            parent.onBeginEditing()
        }

        func textViewDidEndEditing(_ textView: UITextView) {
            if parent.isFocused { parent.isFocused = false }
        }

        func textViewDidChange(_ textView: UITextView) {
            var value = textView.text ?? ""
            // Checkboxes are made here, before the next key comes: not while a word is being composed (Chinese, say).
            if textView.markedTextRange == nil, let carried = TodoLines.typed(from: parent.text, to: value) {
                textView.setTextKeepingTail(carried)
                value = carried
            }
            if parent.text != value { parent.text = value }
        }

        func handlePaste(in view: UITextView) -> Bool {
            let board = UIPasteboard.general
            if let data = board.data(forPasteboardType: UTType.png.identifier)
                ?? board.data(forPasteboardType: UTType.jpeg.identifier)
                ?? board.image?.pngData() {
                parent.onPasteImage(data)
                return true
            }
            if let htmlData = board.data(forPasteboardType: UTType.html.identifier),
               let html = String(data: htmlData, encoding: .utf8) {
                let found = Doc.picturesInHtml(html)
                if !found.sources.isEmpty && found.alone {
                    parent.onPasteImageUrls(found.sources, nil)
                    return true
                }
            }
            if let str = board.string, let url = Doc.standaloneImageUrl(str) {
                let current = view.text ?? ""
                let range = Range(view.selectedRange, in: current)
                let fallback = range.map { current.replacingCharacters(in: $0, with: str) } ?? (current + str)
                parent.onPasteImageUrls([url], fallback)
                return true
            }
            if let clip = PastedClip.fromPasteboard(), clip.rich != nil || clip.hasMarkdown {
                parent.onPasteClip(clip)
            }
            return false
        }
    }
}

private extension UITextView {
    /// Replaces the text, with the same after the cursor as there was.
    func setTextKeepingTail(_ new: String) {
        let tail = (text as NSString).length - NSMaxRange(selectedRange)
        text = new
        selectedRange = NSRange(location: max(0, (new as NSString).length - tail), length: 0)
    }
}

private final class PasteAwareTextView: UITextView {
    var onPaste: (() -> Bool)?
    var onMoveToWindow: (() -> Void)?

    override func didMoveToWindow() {
        super.didMoveToWindow()
        if window != nil { onMoveToWindow?() }
    }

    override init(frame: CGRect, textContainer: NSTextContainer?) {
        super.init(frame: frame, textContainer: textContainer)
        clipsToBounds = true
    }

    required init?(coder: NSCoder) { fatalError() }

    override func canPerformAction(_ action: Selector, withSender sender: Any?) -> Bool {
        if action == #selector(paste(_:)) {
            let board = UIPasteboard.general
            if board.hasImages || board.hasStrings || board.hasURLs { return true }
        }
        return super.canPerformAction(action, withSender: sender)
    }

    override func paste(_ sender: Any?) {
        if onPaste?() == true { return }
        super.paste(sender)
    }
}
#endif
