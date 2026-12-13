import CryptoKit
import Foundation

/// Telegram Desktop JSON export parser & deterministic card ID generator, matching the web's `telegramImport.ts`.
public enum TelegramImport {
    public enum ChatTab: String, CaseIterable, Sendable, Identifiable {
        case all = "All"
        case chats = "Chats"
        case groups = "Groups"
        case publicGroups = "Public groups"
        case channels = "Channels"
        case bots = "Bots"

        public var id: String { rawValue }

        public func matches(type: String) -> Bool {
            switch self {
            case .all: return true
            case .chats: return type == "personal_chat" || type == "saved_messages"
            case .groups: return type == "private_group" || type == "private_supergroup"
            case .publicGroups: return type == "public_supergroup"
            case .channels: return type == "private_channel" || type == "public_channel"
            case .bots: return type == "bot_chat"
            }
        }
    }

    public struct Chat: Sendable, Identifiable {
        public var id: String
        public var name: String
        public var type: String
        public var messages: [[String: JSONValue]]
        public var folder: String

        public init(id: String, name: String, type: String, messages: [[String: JSONValue]], folder: String = "") {
            self.id = id
            self.name = name
            self.type = type
            self.messages = messages
            self.folder = folder
        }

        public var canBringIn: Bool { TelegramImport.canBringIn(type: type) }
        public var isSavedMessages: Bool { type == "saved_messages" }
        public var isPersonal: Bool { type == "personal_chat" || type == "bot_chat" }
    }

    public struct Export: Sendable {
        public var chats: [Chat]
        public var me: String?

        public init(chats: [Chat], me: String? = nil) {
            self.chats = chats
            self.me = me
        }
    }

    public struct Sender: Sendable, Hashable, Identifiable {
        public var id: String
        public var name: String
        public var messages: Int

        public init(id: String, name: String, messages: Int) {
            self.id = id
            self.name = name
            self.messages = messages
        }
    }

    public enum MediaKind: String, Sendable, Hashable { case photo, video, voice, audio, file }

    public struct Media: Sendable, Hashable {
        public var kind: MediaKind
        public var path: String
        public var name: String
        public var mime: String?
        public var duration: Double?
        public var look: MediaLook?
        public var animation: String?
        public var emoji: String?
        public var width: Int?
        public var height: Int?
        public var thumb: String?

        public init(
            kind: MediaKind, path: String, name: String, mime: String? = nil, duration: Double? = nil,
            look: MediaLook? = nil, animation: String? = nil, emoji: String? = nil,
            width: Int? = nil, height: Int? = nil, thumb: String? = nil
        ) {
            self.kind = kind
            self.path = path
            self.name = name
            self.mime = mime
            self.duration = duration
            self.look = look
            self.animation = animation
            self.emoji = emoji
            self.width = width
            self.height = height
            self.thumb = thumb
        }
    }

    public struct Message: Sendable, Identifiable {
        public var id: Int64
        public var at: Int64
        public var author: CardAuthor
        public var content: [JSONValue]
        public var media: Media?
        public var missing: String?
        public var replyTo: Int64?
        public var forwardedFrom: String?
        public var editedAt: Int64?
        public var location: CardLocation?
        public var reactions: [String: [String]]?
        public var service: Bool
        public var pins: Int64?
        public var album: Int64?
        public var call: CallInfo?

        public init(
            id: Int64, at: Int64, author: CardAuthor, content: [JSONValue],
            media: Media? = nil, missing: String? = nil, replyTo: Int64? = nil,
            forwardedFrom: String? = nil, editedAt: Int64? = nil, location: CardLocation? = nil,
            reactions: [String: [String]]? = nil, service: Bool = false, pins: Int64? = nil, album: Int64? = nil,
            call: CallInfo? = nil
        ) {
            self.id = id
            self.at = at
            self.author = author
            self.content = content
            self.media = media
            self.missing = missing
            self.replyTo = replyTo
            self.forwardedFrom = forwardedFrom
            self.editedAt = editedAt
            self.location = location
            self.reactions = reactions
            self.service = service
            self.pins = pins
            self.album = album
            self.call = call
        }

        /// Builds the `Card` `extra` payload dictionary shared by export and live Telegram importers.
        public func cardExtra(
            chatId: String,
            coming: TelegramComing? = nil,
            mediaKind: String? = nil,
            replyTo: CardReply? = nil,
            pinnedAt: Int64? = nil
        ) -> [String: JSONValue] {
            var extra: [String: JSONValue] = [
                "author": author.json,
                "telegram": TelegramSource(chat: chatId, id: id, coming: coming).json,
            ]
            if let mediaKind { extra["media"] = .string(mediaKind) }
            if let album { extra["batch"] = .string("tg-\(chatId)-\(album)") }
            if service { extra["service"] = Card.serviceMark(pins != nil ? .pinned : nil) }
            if let replyTo { extra["replyTo"] = replyTo.json }
            if let forwardedFrom { extra["forwardedFrom"] = .string(forwardedFrom) }
            if let editedAt { extra["editedAt"] = .int(editedAt) }
            if let location { extra["location"] = location.json }
            if let reactions, !reactions.isEmpty {
                extra["reactions"] = .object(reactions.mapValues { .array($0.map(JSONValue.string)) })
            }
            if let pinnedAt { extra["pinnedAt"] = .int(pinnedAt) }
            if let call { extra["call"] = call.json }
            return extra
        }
    }

    public struct ChatSummary: Sendable, Equatable {
        public var messages: Int
        public var media: Int
        public var from: Int64?
        public var to: Int64?

        public init(messages: Int = 0, media: Int = 0, from: Int64? = nil, to: Int64? = nil) {
            self.messages = messages
            self.media = media
            self.from = from
            self.to = to
        }
    }

    private static let importableTypes: Set<String> = [
        "personal_chat", "saved_messages", "private_group", "private_supergroup", "public_supergroup",
    ]

    public static func canBringIn(type: String) -> Bool { importableTypes.contains(type) }

    private static let mimeTable: [String: String] = [
        "jpg": "image/jpeg", "jpeg": "image/jpeg", "png": "image/png", "webp": "image/webp", "gif": "image/gif", "heic": "image/heic",
        "mp4": "video/mp4", "mov": "video/quicktime", "webm": "video/webm", "mkv": "video/x-matroska",
        "ogg": "audio/ogg", "oga": "audio/ogg", "opus": "audio/ogg", "mp3": "audio/mpeg", "m4a": "audio/mp4", "wav": "audio/wav", "flac": "audio/flac",
        "pdf": "application/pdf", "zip": "application/zip", "txt": "text/plain",
    ]

    private static func str(_ v: JSONValue?) -> String? {
        guard let s = v?.stringValue, !s.isEmpty else { return nil }
        return s
    }

    private static func num(_ v: JSONValue?) -> Double? {
        switch v {
        case .int(let i): return Double(i)
        case .double(let d) where d.isFinite: return d
        case .string(let s):
            let t = s.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !t.isEmpty, let d = Double(t), d.isFinite else { return nil }
            return d
        default: return nil
        }
    }

    private static func int64(_ v: JSONValue?) -> Int64? {
        if case .int(let i) = v { return i }
        return num(v).flatMap(toInt64)
    }

    /// Bounds-checked `Double` to `Int64` conversion so out-of-range export values return `nil` instead of trapping.
    static func toInt64(_ d: Double) -> Int64? {
        guard d.isFinite, d >= -0x1p63, d < 0x1p63 else { return nil }
        return Int64(d)
    }

    /// Unix seconds to milliseconds, or nil unless the time is positive and before year ~318000.
    static func millis(_ seconds: Double) -> Int64? {
        guard seconds > 0, seconds < 1e13 else { return nil }
        return Int64(seconds * 1000)
    }

    private static func extOf(_ path: String) -> String {
        guard let dot = path.lastIndex(of: ".") else { return "" }
        return String(path[path.index(after: dot)...]).lowercased()
    }

    private static func baseName(_ path: String) -> String {
        path.split(separator: "/").last.map(String.init) ?? path
    }

    public static func mimeOf(_ path: String, given: String? = nil) -> String {
        if let given, !given.isEmpty { return given }
        return mimeTable[extOf(path)] ?? "application/octet-stream"
    }

    // Telegram exports omitted media as parenthesized placeholders like "(File not included...)".
    private static func isLeftOut(_ path: String?) -> Bool {
        guard let path, path.count >= 2 else { return false }
        return path.hasPrefix("(") && path.hasSuffix(")")
    }

    /// Parses a Telegram Desktop `result.json` object (single chat or full account export).
    public static func readExport(json: JSONValue, folder: String = "") -> Export? {
        guard let obj = json.objectValue else { return nil }

        func parseChat(_ raw: JSONValue) -> Chat? {
            guard let o = raw.objectValue,
                  let msgs = o["messages"]?.arrayValue,
                  let rawId = o["id"], rawId != .null else { return nil }
            let idStr: String
            switch rawId {
            case .string(let s): idStr = s
            case .int(let i): idStr = String(i)
            case .double(let d):
                guard let i = toInt64(d) else { return nil }
                idStr = String(i)
            default: return nil
            }
            let type = str(o["type"]) ?? "personal_chat"
            let name = str(o["name"]) ?? (type == "saved_messages" ? "Saved Messages" : "Telegram chat")
            let rawMsgs = msgs.compactMap(\.objectValue)
            return Chat(id: idStr, name: name, type: type, messages: rawMsgs, folder: folder)
        }

        if let one = parseChat(json) {
            return Export(chats: [one], me: nil)
        }
        var lists: [JSONValue] = []
        if let arr = obj["chats"]?["list"]?.arrayValue { lists.append(contentsOf: arr) }
        if let arr = obj["left_chats"]?["list"]?.arrayValue { lists.append(contentsOf: arr) }
        guard obj["chats"]?.objectValue != nil || !lists.isEmpty else { return nil }
        let me = obj["personal_information"]?["user_id"].flatMap(int64).map { "user\($0)" }
        let chats = lists.compactMap(parseChat).filter { !$0.messages.isEmpty }
        return Export(chats: chats, me: me)
    }

    /// Merges several exports together, deduplicating chats and messages by ID (newest export wins).
    public static func joinExports(_ exports: [Export]) -> Export {
        var order: [String] = []
        var chats: [String: Chat] = [:]
        for ex in exports {
            for c in ex.chats {
                guard let had = chats[c.id] else {
                    order.append(c.id)
                    chats[c.id] = c
                    continue
                }
                var byId: [String: (m: [String: JSONValue], folder: String)] = [:]
                for m in had.messages {
                    let key = int64(m["id"]).map(String.init) ?? str(m["id"]) ?? UUID().uuidString
                    let f = m["__folder"]?.stringValue ?? had.folder
                    byId[key] = (m, f)
                }
                for m in c.messages {
                    let key = int64(m["id"]).map(String.init) ?? str(m["id"]) ?? UUID().uuidString
                    byId[key] = (m, c.folder)
                }
                var merged: [[String: JSONValue]] = byId.values.map { item in
                    if item.folder == had.folder { return item.m }
                    var copy = item.m
                    copy["__folder"] = .string(item.folder)
                    return copy
                }
                merged.sort { (int64($0["id"]) ?? 0) < (int64($1["id"]) ?? 0) }
                chats[c.id] = Chat(id: had.id, name: c.name, type: had.type, messages: merged, folder: had.folder)
            }
        }
        let me = exports.compactMap(\.me).first
        return Export(chats: order.compactMap { chats[$0] }, me: me)
    }

    /// Senders who wrote in `chat`, most messages first.
    public static func sendersOf(_ chat: Chat) -> [Sender] {
        var by: [String: Sender] = [:]
        for m in chat.messages {
            guard let id = str(m["from_id"]) ?? str(m["actor_id"]) else { continue }
            var s = by[id] ?? Sender(id: id, name: str(m["from"]) ?? str(m["actor"]) ?? "Deleted Account", messages: 0)
            if str(m["type"]) == "message" { s.messages += 1 }
            by[id] = s
        }
        return by.values.filter { $0.messages > 0 }.sorted { a, b in
            if a.messages != b.messages { return a.messages > b.messages }
            return a.name.localizedCaseInsensitiveCompare(b.name) == .orderedAscending
        }
    }

    /// Guesses which sender ID corresponds to the importing user.
    public static func guessMe(_ chat: Chat, known: String? = nil) -> String? {
        let senders = sendersOf(chat)
        if let known, senders.contains(where: { $0.id == known }) { return known }
        if chat.type == "saved_messages", senders.count == 1 { return senders[0].id }
        if chat.type == "personal_chat", senders.count == 2 {
            return senders.first(where: { $0.name != chat.name })?.id
        }
        return nil
    }

    private static func stickerOf(_ m: [String: JSONValue], file: String, name: String) -> Media? {
        let thumb = str(m["thumbnail"])
        let still = thumb.flatMap { isLeftOut($0) ? nil : $0 }
        let emoji = str(m["sticker_emoji"])
        if !isLeftOut(file) && (str(m["mime_type"]) == StickerFile.animationMime || extOf(file) == "tgs") {
            return Media(
                kind: .photo, path: still ?? "", name: name,
                mime: still.map { mimeOf($0) } ?? "image/webp",
                look: .sticker, animation: file, emoji: emoji
            )
        }
        if isLeftOut(file), let still {
            return Media(kind: .photo, path: still, name: name, mime: mimeOf(still), look: .sticker, emoji: emoji)
        }
        return nil
    }

    private static func shapeOf(_ m: [String: JSONValue]) -> (width: Int?, height: Int?, thumb: String?) {
        let w = int64(m["width"]).flatMap { $0 > 0 ? Int($0) : nil }
        let h = int64(m["height"]).flatMap { $0 > 0 ? Int($0) : nil }
        let t = str(m["thumb_data"]).flatMap { $0.hasPrefix("data:image/jpeg;base64,") ? $0 : nil }
        return (w != nil && h != nil ? w : nil, w != nil && h != nil ? h : nil, t)
    }

    private static func mediaOf(_ m: [String: JSONValue]) -> (media: Media?, missing: String?) {
        if let photo = str(m["photo"]) {
            if isLeftOut(photo) { return (nil, "Photo") }
            let s = shapeOf(m)
            return (Media(kind: .photo, path: photo, name: baseName(photo), mime: mimeOf(photo), width: s.width, height: s.height, thumb: s.thumb), nil)
        }
        guard let file = str(m["file"]) else { return (nil, nil) }
        let name = str(m["file_name"]) ?? baseName(file)
        let mediaType = str(m["media_type"])
        if mediaType == "sticker", let st = stickerOf(m, file: file, name: name) {
            return (st, nil)
        }
        if isLeftOut(file) {
            return mediaType == "sticker" ? (nil, nil) : (nil, name.isEmpty ? "File" : name)
        }
        let mime = mimeOf(file, given: str(m["mime_type"]))
        let duration = num(m["duration_seconds"]).flatMap { $0 > 0 ? $0 : nil }
        let kind: MediaKind?
        switch mediaType {
        case "voice_message": kind = .voice
        case "audio_file": kind = .audio
        case "video_message", "video_file", "animation": kind = .video
        case "sticker":
            if mime.hasPrefix("image/") { kind = .photo }
            else if mime.hasPrefix("video/") { kind = .video }
            else { kind = nil }
        default: kind = .file
        }
        guard let kind else { return (nil, nil) }
        let look: MediaLook? = mediaType == "video_message" ? .round : mediaType == "animation" ? .gif : mediaType == "sticker" ? .sticker : nil
        let s: (width: Int?, height: Int?, thumb: String?) = kind == .video ? shapeOf(m) : (width: nil, height: nil, thumb: nil)
        return (Media(kind: kind, path: file, name: name, mime: mime, duration: duration, look: look, emoji: str(m["sticker_emoji"]), width: s.width, height: s.height, thumb: s.thumb), nil)
    }

    private static func marksOf(_ e: [String: JSONValue]) -> [JSONValue] {
        if let types = e["types"]?.arrayValue {
            return types.flatMap { t -> [JSONValue] in
                var sub = e
                sub["type"] = t
                sub.removeValue(forKey: "types")
                return marksOf(sub)
            }
        }
        let text = str(e["text"]) ?? ""
        switch str(e["type"]) {
        case "bold": return [["type": "bold"]]
        case "italic": return [["type": "italic"]]
        case "underline": return [["type": "underline"]]
        case "strikethrough": return [["type": "strike"]]
        case "code": return [["type": "code"]]
        case "spoiler": return [["type": "hidden"]]
        case "text_link":
            if let href = str(e["href"]) { return [["type": "link", "attrs": ["href": .string(href)]]] }
            return []
        case "link":
            let hasScheme = text.firstMatch(of: /^[a-zA-Z][a-zA-Z0-9+.-]*:/) != nil
            let href = hasScheme ? text : "https://\(text)"
            return [["type": "link", "attrs": ["href": .string(href)]]]
        case "email":
            return [["type": "link", "attrs": ["href": .string("mailto:\(text)")]]]
        default: return []
        }
    }

    private static func paragraph(_ content: [JSONValue]) -> JSONValue {
        content.isEmpty ? ["type": "paragraph"] : ["type": "paragraph", "content": .array(content)]
    }

    private static func plainLines(_ text: String) -> [JSONValue] {
        text.components(separatedBy: "\n").map { line in
            line.isEmpty ? ["type": "paragraph"] : paragraph([["type": "text", "text": .string(line)]])
        }
    }

    /// Converts Telegram `text` / `text_entities` into TipTap block nodes.
    public static func textBlocks(text: JSONValue?, entities: JSONValue? = nil) -> [JSONValue] {
        let parts: [[String: JSONValue]]
        if let ents = entities?.arrayValue, !ents.isEmpty {
            parts = ents.compactMap(\.objectValue)
        } else if let s = text?.stringValue {
            parts = [["type": "plain", "text": .string(s)]]
        } else if let arr = text?.arrayValue {
            parts = arr.compactMap { item -> [String: JSONValue]? in
                if let s = item.stringValue { return ["type": "plain", "text": .string(s)] }
                return item.objectValue
            }
        } else {
            parts = []
        }

        var blocks: [JSONValue] = []
        var line: [JSONValue] = []
        var open = false
        var afterBlock = false

        func endLine() {
            blocks.append(paragraph(line))
            line = []
            open = false
        }

        for e in parts {
            var t = str(e["text"]) ?? ""
            let kind = str(e["type"])
            if kind == "pre" || kind == "blockquote" {
                if open && !line.isEmpty { endLine() }
                line = []
                open = false
                if kind == "pre" {
                    var node: [String: JSONValue] = [
                        "type": "codeBlock",
                        "attrs": ["language": str(e["language"]).map(JSONValue.string) ?? .null],
                    ]
                    if !t.isEmpty { node["content"] = [["type": "text", "text": .string(t)]] }
                    blocks.append(.object(node))
                } else {
                    blocks.append(["type": "blockquote", "content": .array(plainLines(t))])
                }
                afterBlock = true
                continue
            }
            // Telegram puts a separating "\n" in the text run after block entities; drop it to avoid a blank line.
            if afterBlock && t.hasPrefix("\n") { t.removeFirst() }
            afterBlock = false
            let marks = marksOf(e)
            let pieces = t.components(separatedBy: "\n")
            for (i, piece) in pieces.enumerated() {
                if i > 0 { endLine() }
                open = true
                if !piece.isEmpty {
                    var node: [String: JSONValue] = ["type": "text", "text": .string(piece)]
                    if !marks.isEmpty { node["marks"] = .array(marks) }
                    line.append(.object(node))
                }
            }
        }
        if open && (!line.isEmpty || !blocks.isEmpty) { endLine() }
        while let last = blocks.last, last["type"]?.stringValue == "paragraph", last["content"] == nil {
            blocks.removeLast()
        }
        return blocks
    }

    private static func extrasOf(_ m: [String: JSONValue]) -> (content: [JSONValue], location: CardLocation?) {
        var out: [JSONValue] = []
        var loc: CardLocation? = nil
        if let poll = m["poll"]?.objectValue {
            let qNodes = textBlocks(text: poll["question"]).flatMap { $0["content"]?.arrayValue ?? [] }
            out.append(paragraph([["type": "text", "text": "📊 "]] + qNodes))
            for a in (poll["answers"]?.arrayValue ?? []).compactMap(\.objectValue) {
                let words = textBlocks(text: a["text"]).flatMap { $0["content"]?.arrayValue ?? [] }
                let votes = int64(a["voters"]) ?? 0
                out.append(paragraph([["type": "text", "text": "• "]] + words + [["type": "text", "text": .string(" — \(votes) \(votes == 1 ? "vote" : "votes")")]]))
            }
            if poll["closed"]?.boolValue == true {
                out.append(paragraph([["type": "text", "text": "Poll closed"]]))
            }
        }
        if let c = m["contact_information"]?.objectValue {
            let who = [str(c["first_name"]), str(c["last_name"])].compactMap { $0 }.joined(separator: " ")
            let label = [who.isEmpty ? nil : who, str(c["phone_number"])].compactMap { $0 }.joined(separator: ", ")
            out.append(paragraph([["type": "text", "text": .string("👤 \(label.isEmpty ? "Contact" : label)")]]))
        }
        if let l = m["location_information"]?.objectValue {
            let lat = num(l["latitude"])
            let lng = num(l["longitude"])
            let label = [str(m["place_name"]), str(m["address"])].compactMap { $0 }.joined(separator: ", ")
            if let lat, let lng {
                loc = CardLocation(lat: lat, lng: lng, label: label.isEmpty ? nil : label)
            }
            let live = num(m["live_location_period_seconds"]) != nil
            out.append(paragraph([["type": "text", "text": .string("📍 \(label.isEmpty ? (live ? "Live location" : "Location") : label)")]]))
        }
        if let game = str(m["game_title"]) {
            out.append(paragraph([["type": "text", "text": .string("🎮 \(game)")]]))
        }
        if let inv = m["invoice_information"]?.objectValue, let title = str(inv["title"]) {
            out.append(paragraph([["type": "text", "text": .string("🧾 \(title)")]]))
        }
        if let todo = m["todo_list"]?.objectValue {
            let titleNodes = textBlocks(text: todo["title"]).flatMap { $0["content"]?.arrayValue ?? [] }
            out.append(paragraph([["type": "text", "text": "☑️ "]] + titleNodes))
            for a in (todo["answers"]?.arrayValue ?? []).compactMap(\.objectValue) {
                let words = textBlocks(text: a["text"]).flatMap { $0["content"]?.arrayValue ?? [] }
                out.append(paragraph([["type": "text", "text": "• "]] + words))
            }
        }
        return (out, loc)
    }

    private static func joinNames(_ v: JSONValue?) -> String {
        let list = (v?.arrayValue ?? []).map { $0.stringValue.flatMap { $0.isEmpty ? nil : $0 } ?? "Deleted Account" }
        guard let last = list.last else { return "someone" }
        if list.count == 1 { return last }
        return "\(list.dropLast().joined(separator: ", ")) and \(last)"
    }

    private static func ttlText(_ seconds: Double) -> String {
        func say(_ n: Int, _ unit: String) -> String { "\(n) \(unit)\(n == 1 ? "" : "s")" }
        let days = Int((seconds / 86_400).rounded())
        if days >= 365 { return say(Int((Double(days) / 365).rounded()), "year") }
        if days >= 28 { return say(Int((Double(days) / 30).rounded()), "month") }
        if days >= 7 && days % 7 == 0 { return say(days / 7, "week") }
        if days >= 1 { return say(days, "day") }
        return say(max(1, Int((seconds / 3600).rounded())), "hour")
    }

    private static func serviceLine(_ m: [String: JSONValue], actor: String) -> String? {
        let title = str(m["title"])
        switch str(m["action"]) {
        case "create_group": return "\(actor) created the group\(title.map { " “\($0)”" } ?? "")"
        case "create_channel": return "Channel created\(title.map { ": “\($0)”" } ?? "")"
        case "edit_group_title": return "\(actor) changed the group name to “\(title ?? "")”"
        case "edit_group_photo": return "\(actor) changed the group photo"
        case "delete_group_photo": return "\(actor) removed the group photo"
        case "invite_members": return "\(actor) added \(joinNames(m["members"]))"
        case "remove_members":
            let who = joinNames(m["members"])
            return who == actor ? "\(actor) left the group" : "\(actor) removed \(who)"
        case "join_group_by_link": return "\(actor) joined the group via invite link"
        case "join_group_by_request": return "\(actor) was accepted into the group"
        case "pin_message": return "\(actor) pinned a message"
        case "joined_telegram": return "\(actor) joined Telegram"
        case "take_screenshot": return "\(actor) took a screenshot"
        case "group_call": return "\(actor) started a video chat"
        case "topic_created": return "\(actor) created the topic “\(title ?? "")”"
        case "topic_edit": return title.map { "\(actor) changed the topic name to “\($0)”" } ?? "\(actor) changed the topic"
        case "migrate_to_supergroup", "migrate_from_group": return "The group was upgraded to a supergroup"
        case "clear_history": return "History was cleared"
        case "set_messages_ttl":
            let period = num(m["period"]) ?? num(m["period_seconds"]) ?? 0
            return period > 0 ? "\(actor) set messages to delete automatically after \(ttlText(period))" : "\(actor) turned off deleting messages automatically"
        case "invite_to_group_call": return "\(actor) invited \(joinNames(m["members"])) to the video chat"
        case "group_call_scheduled": return "\(actor) scheduled a video chat"
        case "set_chat_wallpaper", "set_same_chat_wallpaper": return "\(actor) changed the chat wallpaper"
        case "suggest_profile_photo": return "\(actor) suggested a new profile photo"
        case "send_premium_gift", "send_star_gift", "gift_code_prize": return "🎁 \(actor) sent a gift"
        case "boost_apply": return "\(actor) boosted the group"
        case "custom_action": return str(m["information_text"])
        case "edit_chat_theme":
            return str(m["emoticon"]).map { "\(actor) changed the chat theme to \($0)" } ?? "\(actor) changed the chat theme"
        case "phone_call":
            let secs = num(m["duration_seconds"]) ?? 0
            if str(m["discard_reason"]) == "missed" { return "📞 Missed call from \(actor)" }
            if str(m["discard_reason"]) == "busy" { return "📞 Declined call" }
            if secs <= 0 { return "📞 Cancelled call from \(actor)" }
            return "📞 Call from \(actor), \(secs < 60 ? "\(Int(secs.rounded())) s" : "\(Int((secs / 60).rounded())) min")"
        case nil: return str(m["information_text"])
        default: return nil
        }
    }

    /// Parses all messages in `chat` oldest-first with 1ms same-second tie-breaking, albums, pins, formatting, and reactions.
    public static func messages(from chat: Chat, me: String?, account: CardAuthor) -> [Message] {
        let resolveAuthor: (String?, String?) -> CardAuthor = { id, name in
            if let id, id == me { return account }
            return CardAuthor(id: "telegram:\(id ?? "unknown")", name: name ?? "Deleted Account")
        }

        let sorted = chat.messages.sorted { (int64($0["id"]) ?? 0) < (int64($1["id"]) ?? 0) }
        var parsed: [Message] = []
        var lastSecond: Int64 = .min
        var withinSecond: Int64 = 0

        for raw in sorted {
            guard let id = int64(raw["id"]),
                  let sent = sentTimestampMs(of: raw) else { continue }
            if sent == lastSecond { withinSecond = min(withinSecond + 1, 999) } else { withinSecond = 0 }
            lastSecond = sent
            let at = sent + withinSecond
            let folder = raw["__folder"]?.stringValue ?? chat.folder

            if let message = parseMessage(raw, id: id, at: at, folder: folder, me: me, resolveAuthor: resolveAuthor) {
                parsed.append(message)
            }
        }

        deduplicatePins(in: &parsed)
        assignAlbums(in: &parsed)
        return parsed
    }

    private static func sentTimestampMs(of raw: [String: JSONValue]) -> Int64? {
        if let unix = num(raw["date_unixtime"]), let ms = millis(unix) { return ms }
        if let dateString = str(raw["date"]), let date = PhotoImport.parseISO(dateString) {
            return Int64(date.timeIntervalSince1970 * 1000)
        }
        return nil
    }

    private static func parseMessage(
        _ raw: [String: JSONValue],
        id: Int64,
        at: Int64,
        folder: String,
        me: String?,
        resolveAuthor: (String?, String?) -> CardAuthor
    ) -> Message? {
        switch str(raw["type"]) {
        case "service":
            return parseServiceMessage(raw, id: id, at: at, me: me, resolveAuthor: resolveAuthor)
        case "message":
            return parseRegularMessage(raw, id: id, at: at, folder: folder, resolveAuthor: resolveAuthor)
        default:
            return nil
        }
    }

    private static func parseServiceMessage(
        _ raw: [String: JSONValue],
        id: Int64,
        at: Int64,
        me: String?,
        resolveAuthor: (String?, String?) -> CardAuthor
    ) -> Message? {
        let actorId = str(raw["actor_id"])
        let author = resolveAuthor(actorId, str(raw["actor"]))
        let actorLabel = (actorId != nil && actorId == me) ? "You" : author.name
        guard let line = serviceLine(raw, actor: actorLabel) else { return nil }
        let action = str(raw["action"])
        if action == "phone_call" {
            let secs = Int((num(raw["duration_seconds"]) ?? 0).rounded())
            let reason = str(raw["discard_reason"])
            let outcome: CallOutcome = {
                if reason == "missed" { return .missed }
                if reason == "busy" { return .busy }
                return secs > 0 ? .answered : .cancelled
            }()
            let call = CallInfo(kind: .voice, outcome: outcome, duration: secs > 0 ? secs : nil)
            return Message(id: id, at: at, author: author, content: plainLines(line), service: false, call: call)
        }
        let pins = action == "pin_message" ? int64(raw["message_id"]) : nil
        return Message(id: id, at: at, author: author, content: plainLines(line), service: true, pins: pins)
    }

    private static func parseRegularMessage(
        _ raw: [String: JSONValue],
        id: Int64,
        at: Int64,
        folder: String,
        resolveAuthor: (String?, String?) -> CardAuthor
    ) -> Message? {
        let fromName: String? = (raw["from"] == .null) ? "Deleted Account" : str(raw["from"])
        let author = resolveAuthor(str(raw["from_id"]), fromName)
        var (media, missing) = mediaOf(raw)
        let extras = extrasOf(raw)
        var content = textBlocks(text: raw["text"], entities: raw["text_entities"]) + extras.content
        if media == nil && content.isEmpty && str(raw["media_type"]) == "sticker" {
            content = plainLines(str(raw["sticker_emoji"]) ?? "Sticker")
        }
        if media == nil && missing == nil && content.isEmpty { return nil }

        if var med = media, !folder.isEmpty {
            if !med.path.isEmpty { med.path = "\(folder)/\(med.path)" }
            if let anim = med.animation, !anim.isEmpty { med.animation = "\(folder)/\(anim)" }
            media = med
        }

        let reactions = parseReactions(from: raw["reactions"], resolveAuthor: resolveAuthor)
        // Ignore cross-chat replies (reply_to_peer_id set), whose message IDs belong to another chat.
        let replyTo = str(raw["reply_to_peer_id"]) == nil ? int64(raw["reply_to_message_id"]) : nil
        let forwarded = str(raw["forwarded_from"]) ?? str(raw["saved_from"])
        let editedAt = num(raw["edited_unixtime"]).flatMap(millis)

        return Message(
            id: id, at: at, author: author, content: content,
            media: media, missing: missing, replyTo: replyTo,
            forwardedFrom: forwarded, editedAt: editedAt, location: extras.location,
            reactions: reactions.isEmpty ? nil : reactions
        )
    }

    private static func parseReactions(
        from raw: JSONValue?,
        resolveAuthor: (String?, String?) -> CardAuthor
    ) -> [String: [String]] {
        var reactions: [String: [String]] = [:]
        for entry in (raw?.arrayValue ?? []).compactMap(\.objectValue) {
            guard let emoji = str(entry["emoji"]) ?? (str(entry["type"]) == "paid" ? "⭐" : nil) else { continue }
            var reactorIds = (entry["recent"]?.arrayValue ?? []).compactMap(\.objectValue).map { person in
                resolveAuthor(str(person["from_id"]), str(person["from"])).id
            }
            let count = max(Int(int64(entry["count"]) ?? Int64(reactorIds.count)), reactorIds.count)
            if reactorIds.count < count {
                for idx in reactorIds.count..<count { reactorIds.append("telegram:someone-\(idx)") }
            }
            if !reactorIds.isEmpty { reactions[emoji, default: []].append(contentsOf: reactorIds) }
        }
        return reactions
    }

    /// Deduplicates repeated pins of the same message, keeping only the newest pin.
    private static func deduplicatePins(in messages: inout [Message]) {
        var keptPins = Set<Int64>()
        for index in stride(from: messages.count - 1, through: 0, by: -1) {
            guard let targetId = messages[index].pins else { continue }
            if keptPins.contains(targetId) {
                messages[index].pins = nil
            } else {
                keptPins.insert(targetId)
            }
        }
    }

    /// Groups consecutive plain photos/videos from the same sender in the same second into albums.
    private static func assignAlbums(in messages: inout [Message]) {
        var startIndex = 0
        while startIndex < messages.count {
            let first = messages[startIndex]
            guard isAlbumEligible(first.media) else {
                startIndex += 1
                continue
            }
            var endIndex = startIndex + 1
            while endIndex < messages.count,
                  canJoinAlbum(messages[endIndex], with: first) {
                endIndex += 1
            }
            if endIndex - startIndex > 1 {
                for memberIndex in startIndex..<endIndex {
                    messages[memberIndex].album = first.id
                }
            }
            startIndex = endIndex
        }
    }

    private static func isAlbumEligible(_ media: Media?) -> Bool {
        guard let media else { return false }
        return (media.kind == .photo || media.kind == .video) && media.look == nil
    }

    private static func canJoinAlbum(_ candidate: Message, with first: Message) -> Bool {
        isAlbumEligible(candidate.media)
            && candidate.author.id == first.author.id
            && (candidate.at / 1000) == (first.at / 1000)
            && (candidate.forwardedFrom == nil) == (first.forwardedFrom == nil)
    }

    public static func summary(of chat: Chat) -> ChatSummary {
        var messages = 0
        var media = 0
        var from: Int64?
        var to: Int64?
        for m in chat.messages where str(m["type"]) == "message" {
            messages += 1
            if mediaOf(m).media != nil { media += 1 }
            if let u = num(m["date_unixtime"]), let at = millis(u) {
                from = from.map { min($0, at) } ?? at
                to = to.map { max($0, at) } ?? at
            }
        }
        return ChatSummary(messages: messages, media: media, from: from, to: to)
    }

    /// Deterministic SHA-256 UUIDv8 card ID matching the web's `telegramCardId` and Android byte-for-byte.
    public static func cardId(vaultId: String, chatId: String, messageId: Int64) -> String {
        let input = "\(vaultId)|telegram|\(chatId)|\(messageId)"
        var bytes = Array(SHA256.hash(data: Data(input.utf8)).prefix(16))
        bytes[6] = (bytes[6] & 0x0F) | 0x80
        bytes[8] = (bytes[8] & 0x3F) | 0x80
        let hex = bytes.map { String(format: "%02x", $0) }.joined()
        let i8 = hex.index(hex.startIndex, offsetBy: 8)
        let i12 = hex.index(hex.startIndex, offsetBy: 12)
        let i16 = hex.index(hex.startIndex, offsetBy: 16)
        let i20 = hex.index(hex.startIndex, offsetBy: 20)
        return "\(hex[..<i8])-\(hex[i8..<i12])-\(hex[i12..<i16])-\(hex[i16..<i20])-\(hex[i20...])"
    }

    /// Deterministic attachment ID matching Web (`telegramAttachmentId`) and Android (`tgatt-<20 hex>`) byte-for-byte.
    public static func attachmentId(vaultId: String, chatId: String, messageId: Int64) -> String {
        let input = "\(vaultId)|telegram-att|\(chatId)|\(messageId)"
        let bytes = Array(SHA256.hash(data: Data(input.utf8)).prefix(10))
        return "tgatt-" + bytes.map { String(format: "%02x", $0) }.joined()
    }
}
