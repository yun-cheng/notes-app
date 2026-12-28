import Foundation

/// Notes and todos are entries in the journal; a tag is a card too. The diary used to be a type of its own and is now
/// a vault of ordinary entries (see `modernPayload`).
public enum CardType: String, Sendable, CaseIterable {
    case note, todo, tag
}

/// A color an entry's bubble can be tinted with, as the web app's `CARD_COLORS`.
public enum CardColor: String, Sendable, CaseIterable {
    case red, orange, yellow, green, blue, purple, pink, gray
}

/// A place attached to an entry: coordinates, with an optional human-readable label.
public struct CardLocation: Sendable, Hashable {
    public var lat: Double
    public var lng: Double
    public var label: String?

    public init(lat: Double, lng: Double, label: String? = nil) {
        self.lat = lat
        self.lng = lng
        self.label = label?.trimmingCharacters(in: .whitespacesAndNewlines).nilIfEmpty
    }

    public var displayName: String {
        label ?? String(format: "%.4f, %.4f", lat, lng)
    }

    public var mapsURL: URL? {
        var comps = URLComponents(string: "https://maps.apple.com/")
        var items = [URLQueryItem(name: "ll", value: "\(lat),\(lng)")]
        if let label { items.append(URLQueryItem(name: "q", value: label)) }
        comps?.queryItems = items
        return comps?.url
    }

    public var json: JSONValue {
        var obj: [String: JSONValue] = ["lat": .double(lat), "lng": .double(lng)]
        if let label { obj["label"] = .string(label) }
        return .object(obj)
    }

    public init?(_ json: JSONValue?) {
        guard let obj = json?.objectValue else { return nil }
        let lat: Double? = switch obj["lat"] {
        case .double(let d): d
        case .int(let i): Double(i)
        default: nil
        }
        let lng: Double? = switch obj["lng"] {
        case .double(let d): d
        case .int(let i): Double(i)
        default: nil
        }
        guard let lat, let lng else { return nil }
        self.init(lat: lat, lng: lng, label: obj["label"]?.stringValue)
    }
}

/// Live location sharing state attached alongside `location`: updates periodically until `expiresAt` or stopped.
public struct LiveLocation: Sendable, Hashable {
    public var expiresAt: Int64
    public var active: Bool
    public var updatedAt: Int64
    public var heading: Int?
    public var speed: Double?

    public init(expiresAt: Int64, active: Bool, updatedAt: Int64, heading: Int? = nil, speed: Double? = nil) {
        self.expiresAt = expiresAt
        self.active = active
        self.updatedAt = updatedAt
        self.heading = heading
        self.speed = speed
    }

    public var json: JSONValue {
        var obj: [String: JSONValue] = [
            "expiresAt": .int(expiresAt),
            "active": .bool(active),
            "updatedAt": .int(updatedAt),
        ]
        if let heading { obj["heading"] = .int(Int64(heading)) }
        if let speed { obj["speed"] = .double(speed) }
        return .object(obj)
    }

    public init?(_ json: JSONValue?) {
        guard let obj = json?.objectValue,
              let exp = obj["expiresAt"]?.intValue,
              let act = obj["active"]?.boolValue else { return nil }
        let upd = obj["updatedAt"]?.intValue ?? exp
        let hdg = obj["heading"]?.intValue.map(Int.init)
        let spd: Double? = switch obj["speed"] {
        case .double(let d): d
        case .int(let i): Double(i)
        default: nil
        }
        self.init(expiresAt: exp, active: act, updatedAt: upd, heading: hdg, speed: spd)
    }
}

/// Who wrote an entry, stored in the payload so shared vaults work like chat rooms, even offline or encrypted.
public struct CardAuthor: Sendable, Hashable {
    public var id: String
    public var name: String
    public var picture: String?

    public init(id: String, name: String, picture: String? = nil) {
        self.id = id
        self.name = name
        self.picture = picture?.trimmingCharacters(in: .whitespacesAndNewlines).nilIfEmpty
    }

    public var json: JSONValue {
        var obj: [String: JSONValue] = ["id": .string(id), "name": .string(name)]
        if let picture { obj["picture"] = .string(picture) }
        return .object(obj)
    }

    public init?(_ json: JSONValue?) {
        guard let obj = json?.objectValue,
              let id = obj["id"]?.stringValue, !id.isEmpty,
              let name = obj["name"]?.stringValue else { return nil }
        self.init(id: id, name: name, picture: obj["picture"]?.stringValue)
    }
}

/// An entry this entry replies to, keeping a short snapshot in case the original is filtered out or deleted.
public struct CardReply: Sendable, Hashable {
    public var id: String
    public var authorName: String?
    public var preview: String?
    /// Highlighted excerpt quoted from the original entry (shown instead of its whole title).
    public var quote: String?

    public init(id: String, authorName: String? = nil, preview: String? = nil, quote: String? = nil) {
        self.id = id
        self.authorName = authorName?.trimmingCharacters(in: .whitespacesAndNewlines).nilIfEmpty
        self.preview = preview?.trimmingCharacters(in: .whitespacesAndNewlines).nilIfEmpty
        self.quote = Self.normalizeQuote(quote)
    }

    /// Collapses whitespace and caps a highlighted passage for a quoted reply.
    public static func normalizeQuote(_ raw: String?) -> String? {
        guard let raw else { return nil }
        let collapsed = raw.replacing(/\s+/, with: " ").trimmingCharacters(in: .whitespacesAndNewlines)
        guard !collapsed.isEmpty else { return nil }
        return String(collapsed.prefix(240))
    }

    /// Builds the reply snapshot stored on a newly written reply entry.
    public static func of(_ card: Card, quote: String? = nil) -> CardReply {
        if card.viewOnce {
            return CardReply(id: card.id, authorName: card.author?.name, preview: "View-once message", quote: nil)
        }
        let cleanQuote = normalizeQuote(quote)
        let preview = String((cleanQuote ?? card.displayTitle).prefix(120))
        return CardReply(id: card.id, authorName: card.author?.name, preview: preview, quote: cleanQuote)
    }

    /// Text shown in a reply quote banner: the highlighted quote if present, else the live title or stored preview.
    public func displaySnippet(live: Card?) -> String {
        if let quote { return "“\(quote)”" }
        return live?.displayTitle ?? preview ?? "Original message"
    }

    public var json: JSONValue {
        var obj: [String: JSONValue] = ["id": .string(id)]
        if let authorName { obj["authorName"] = .string(authorName) }
        if let preview { obj["preview"] = .string(preview) }
        if let quote { obj["quote"] = .string(quote) }
        return .object(obj)
    }

    public init?(_ json: JSONValue?) {
        guard let obj = json?.objectValue, let id = obj["id"]?.stringValue, !id.isEmpty else { return nil }
        self.init(
            id: id,
            authorName: obj["authorName"]?.stringValue,
            preview: obj["preview"]?.stringValue,
            quote: obj["quote"]?.stringValue
        )
    }
}

public extension String {
    /// `nil` for an empty string, else the string itself.
    var nilIfEmpty: String? { isEmpty ? nil : self }
}

/// How a todo comes back: every N days, weeks, months or years, or every weekday (Monday to Friday, `every` 1).
public struct Repeat: Sendable, Hashable {
    public enum Unit: String, Sendable, CaseIterable { case day, week, month, year, weekday }
    public var unit: Unit
    public var every: Int

    public init(unit: Unit, every: Int) {
        self.unit = unit
        self.every = max(1, every)
    }

    public var json: JSONValue { ["unit": .string(unit.rawValue), "every": .int(Int64(every))] }

    init?(_ json: JSONValue?) {
        guard let unit = json?["unit"]?.stringValue.flatMap(Unit.init(rawValue:)) else { return nil }
        self.init(unit: unit, every: Int(json?["every"]?.intValue ?? 1))
    }
}

/// What a centered system event line in a chat says happened: its icon.
public enum ServiceKind: String, Codable, Sendable, Hashable {
    case pinned, created, added, joined, left, removed, renamed
}

/// Stand-in metadata for media still downloading from Telegram live sync.
public struct TelegramComing: Codable, Sendable, Hashable {
    public var kind: String
    public var look: String?
    public var width: Int?
    public var height: Int?
    public var thumb: String?

    public init(kind: String, look: String? = nil, width: Int? = nil, height: Int? = nil, thumb: String? = nil) {
        self.kind = kind
        self.look = look
        self.width = width
        self.height = height
        self.thumb = thumb
    }

    public var json: JSONValue {
        var obj: [String: JSONValue] = ["kind": .string(kind)]
        if let look { obj["look"] = .string(look) }
        if let width { obj["width"] = .int(Int64(width)) }
        if let height { obj["height"] = .int(Int64(height)) }
        if let thumb { obj["thumb"] = .string(thumb) }
        return .object(obj)
    }

    public init?(_ json: JSONValue?) {
        guard let obj = json?.objectValue, let kind = obj["kind"]?.stringValue, !kind.isEmpty else { return nil }
        self.init(
            kind: kind,
            look: obj["look"]?.stringValue,
            width: obj["width"]?.intValue.map(Int.init),
            height: obj["height"]?.intValue.map(Int.init),
            thumb: obj["thumb"]?.stringValue
        )
    }
}

/// Where an imported or live-synced Telegram message came from.
public struct TelegramSource: Codable, Sendable, Hashable {
    public var chat: String
    public var id: Int64
    public var coming: TelegramComing?

    public init(chat: String, id: Int64, coming: TelegramComing? = nil) {
        self.chat = chat
        self.id = id
        self.coming = coming
    }

    public var json: JSONValue {
        var obj: [String: JSONValue] = ["chat": .string(chat), "id": .int(id)]
        if let coming { obj["coming"] = coming.json }
        return .object(obj)
    }

    public init?(_ json: JSONValue?) {
        guard let obj = json?.objectValue,
              let chat = obj["chat"]?.stringValue, !chat.isEmpty,
              let id = obj["id"]?.intValue else { return nil }
        self.init(chat: chat, id: id, coming: TelegramComing(obj["coming"]))
    }
}

/// A decoded card. Its payload stays raw JSON, so fields written by a newer app aren't lost when this one saves.
public struct Card: Identifiable, Sendable, Hashable {
    public var id: String
    public var vaultId: String
    public var updatedAt: Int64
    public var deleted: Bool
    public var seq: Int64
    public var payload: [String: JSONValue]
    /// A stand-in for a card in an encrypted vault this device can't read yet. It must never be saved.
    public var sealed: Bool

    public init(id: String, vaultId: String, updatedAt: Int64, deleted: Bool, seq: Int64, payload: [String: JSONValue], sealed: Bool = false) {
        self.id = id
        self.vaultId = vaultId
        self.updatedAt = updatedAt
        self.deleted = deleted
        self.seq = seq
        self.payload = payload
        self.sealed = sealed
    }

    public var type: CardType {
        payload["type"]?.stringValue.flatMap(CardType.init(rawValue:)) ?? .note
    }

    public var isEntry: Bool { type != .tag }

    public var title: String {
        get { payload["title"]?.stringValue ?? "" }
        set { payload["title"] = .string(newValue) }
    }

    public var content: JSONValue {
        get { payload["content"] ?? Doc.empty }
        set { payload["content"] = newValue }
    }

    /// IDs of tag cards.
    public var tags: [String] {
        get { payload["tags"]?.arrayValue?.compactMap(\.stringValue) ?? [] }
        set { payload["tags"] = .array(newValue.map(JSONValue.string)) }
    }

    public var createdAt: Int64 {
        get { payload["createdAt"]?.intValue ?? updatedAt }
        set { payload["createdAt"] = .int(newValue) }
    }

    private func flag(_ key: String) -> Bool { payload[key]?.boolValue ?? false }

    /// Sets a flag that most cards leave out: false removes it, as the web app does.
    private mutating func setFlag(_ key: String, _ on: Bool) {
        if on { payload[key] = true } else { payload.removeValue(forKey: key) }
    }

    /// Put away: out of the journal and the todo counts, still searchable, until unarchived.
    public var archived: Bool {
        get { flag("archived") }
        set { setFlag("archived", newValue) }
    }

    /// Kept to start new entries from: only under the journal's Templates filter.
    public var template: Bool {
        get { flag("template") }
        set { setFlag("template", newValue) }
    }

    /// Opens to read until this is turned off, for everyone.
    public var viewOnly: Bool {
        get { flag("viewOnly") }
        set { setFlag("viewOnly", newValue) }
    }

    public var color: CardColor? {
        get { payload["color"]?.stringValue.flatMap(CardColor.init(rawValue:)) }
        set { payload["color"] = newValue.map { .string($0.rawValue) } ?? .null }
    }

    /// Its place in a board column, once dragged there: lower first.
    public var position: Double? {
        get {
            switch payload["position"] {
            case .int(let i): Double(i)
            case .double(let d): d
            default: nil
            }
        }
        set { payload["position"] = newValue.map(JSONValue.double) ?? .null }
    }

    /// Its pages after the first (`content`), as kept, blank ones included. A card from before it could have more
    /// than one had at most one more, its `back`. As the web app's `storedPages`.
    public var morePages: [JSONValue] {
        get {
            if type == .tag { return [] }
            if let pages = payload["pages"]?.arrayValue { return pages.filter(Doc.isDoc) }
            if let back = payload["back"], Doc.isDoc(back) { return [back] }
            return []
        }
        set {
            // Blank pages at the end are nothing to turn to.
            var pages = newValue
            while let last = pages.last, Doc.isBlank(last) { pages.removeLast() }
            payload["pages"] = pages.isEmpty ? .null : .array(pages)
            if let back = payload["back"], !back.isNull { payload["back"] = .null }
        }
    }

    /// Every page with something on it after the first: what turning it over shows.
    public var turnPages: [JSONValue] { morePages.filter { !Doc.isBlank($0) } }

    /// Emoji reactions, each with the accounts that put it on.
    public var reactions: [String: [String]] {
        guard let object = payload["reactions"]?.objectValue else { return [:] }
        return object.compactMapValues { $0.arrayValue?.compactMap(\.stringValue) }.filter { !$0.value.isEmpty }
    }

    public mutating func setReactions(_ reactions: [String: [String]]) {
        let kept = reactions.filter { !$0.value.isEmpty }
        payload["reactions"] = kept.isEmpty ? .null : .object(kept.mapValues { .array($0.map(JSONValue.string)) })
    }

    /// Optional current location attached to the entry.
    public var location: CardLocation? {
        get { CardLocation(payload["location"]) }
        set { payload["location"] = newValue?.json ?? .null }
    }

    /// Live location sharing state when this entry shares live coordinates.
    public var liveLocation: LiveLocation? {
        get { LiveLocation(payload["liveLocation"]) }
        set {
            if let newValue { payload["liveLocation"] = newValue.json } else { payload.removeValue(forKey: "liveLocation") }
        }
    }

    /// True when sent without triggering notification sounds/alerts.
    public var silent: Bool {
        get { flag("silent") }
        set { setFlag("silent", newValue) }
    }

    /// Epoch ms when this entry should auto-delete, or nil for permanent entries.
    public var expiresAt: Int64? {
        get { payload["expiresAt"]?.intValue }
        set {
            if let newValue { payload["expiresAt"] = .int(newValue) } else { payload.removeValue(forKey: "expiresAt") }
        }
    }

    /// True when this entry's content/media can only be revealed once per recipient.
    public var viewOnce: Bool {
        get { flag("viewOnce") }
        set { setFlag("viewOnce", newValue) }
    }

    /// Effective expiration deadline combining per-entry `expiresAt` and vault-level `autoDeleteSeconds` (earliest wins).
    public func effectiveExpiresAt(chat: Vault.ChatSettings? = nil) -> Int64? {
        let vaultExp: Int64? = (!isService && isEntry && !template) ? chat?.autoDeleteSeconds.flatMap { sec in
            sec > 0 ? createdAt + Int64(sec) * 1000 : nil
        } : nil
        switch (expiresAt, vaultExp) {
        case let (a?, b?): return min(a, b)
        case let (a?, nil): return a
        case let (nil, b?): return b
        case (nil, nil): return nil
        }
    }

    public func isExpired(chat: Vault.ChatSettings? = nil, now: Int64 = Int64(Date().timeIntervalSince1970 * 1000)) -> Bool {
        guard let exp = effectiveExpiresAt(chat: chat) else { return false }
        return exp <= now
    }

    public func isActiveLiveLocation(now: Int64 = Int64(Date().timeIntervalSince1970 * 1000)) -> Bool {
        guard let live = liveLocation, live.active else { return false }
        return live.expiresAt > now
    }

    /// Who wrote the entry, for shared vaults acting as chat rooms.
    public var author: CardAuthor? {
        get { CardAuthor(payload["author"]) }
        set { payload["author"] = newValue?.json ?? .null }
    }

    /// Entry this one replies to, rendered as a quoted header inside the bubble.
    public var replyTo: CardReply? {
        get { CardReply(payload["replyTo"]) }
        set { payload["replyTo"] = newValue?.json ?? .null }
    }

    /// Sender-attached translation created by "Translate on send" (preserves exact original text).
    public var sentTranslation: SentTranslation? {
        get { SentTranslation(payload["sentTranslation"]) }
        set {
            if let newValue { payload["sentTranslation"] = newValue.json } else { payload.removeValue(forKey: "sentTranslation") }
        }
    }

    /// Epoch ms when pinned inside its vault, shown in the pinned banner at the top of the vault.
    public var pinnedAt: Int64? {
        get { payload["pinnedAt"]?.intValue }
        set {
            if let newValue { payload["pinnedAt"] = .int(newValue) } else { payload.removeValue(forKey: "pinnedAt") }
        }
    }

    /// Pure media entry kind (`"photo"`, `"video"`, `"audio"`, `"file"`), or nil for regular notes/todos.
    public var media: String? {
        get { payload["media"]?.stringValue }
        set {
            if let newValue { payload["media"] = .string(newValue) } else { payload.removeValue(forKey: "media") }
        }
    }

    /// Shared batch ID grouping pure photo/video entries sent together into one stream collage.
    public var batch: String? {
        get { payload["batch"]?.stringValue }
        set {
            if let newValue { payload["batch"] = .string(newValue) } else { payload.removeValue(forKey: "batch") }
        }
    }

    /// The `service` payload value marking a centered system line: the kind's name when it has one (its icon),
    /// else plain `true`, as imported Telegram service messages use. The one place both forms are written.
    public static func serviceMark(_ kind: ServiceKind? = nil) -> JSONValue {
        kind.map { JSONValue.string($0.rawValue) } ?? .bool(true)
    }

    /// True when this card is a centered system/service line (pin event, space event, or Telegram service message),
    /// in either form `serviceMark` writes.
    public var isService: Bool {
        if payload["service"]?.boolValue == true { return true }
        if let s = payload["service"]?.stringValue, !s.isEmpty { return true }
        return false
    }

    /// The kind of service line, or nil for a plain one or a card that isn't one. Setting nil clears the mark.
    public var serviceKind: ServiceKind? {
        get { payload["service"]?.stringValue.flatMap(ServiceKind.init(rawValue:)) }
        set {
            if let newValue { payload["service"] = Self.serviceMark(newValue) } else { payload.removeValue(forKey: "service") }
        }
    }

    /// Marks (or clears) a plain service line, one with no kind.
    public mutating func setServiceFlag(_ on: Bool) {
        if on { payload["service"] = Self.serviceMark() } else { payload.removeValue(forKey: "service") }
    }

    /// Who this message was forwarded from, shown over it as Telegram shows it.
    public var forwardedFrom: String? {
        get { payload["forwardedFrom"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines).nilIfEmpty }
        set {
            if let v = newValue?.trimmingCharacters(in: .whitespacesAndNewlines).nilIfEmpty {
                payload["forwardedFrom"] = .string(v)
            } else {
                payload.removeValue(forKey: "forwardedFrom")
            }
        }
    }

    /// When its words were last edited after sending (shown as "edited").
    public var editedAt: Int64? {
        get { payload["editedAt"]?.intValue }
        set {
            if let newValue { payload["editedAt"] = .int(newValue) } else { payload.removeValue(forKey: "editedAt") }
        }
    }

    public var telegram: TelegramSource? {
        get { TelegramSource(payload["telegram"]) }
        set {
            if let newValue { payload["telegram"] = newValue.json } else { payload.removeValue(forKey: "telegram") }
        }
    }

    /// Social / RSS / Taiwan PTT feed attribution when imported into a Feed-Linked Space.
    public var feed: CardFeedSource? { CardFeedSource(payload["feed"]) }
    /// `feed?.importedAt`, without reading the rest of the post's source.
    public var feedImportedAt: Int64? { payload["feed"]?.objectValue?["importedAt"]?.intValue.flatMap { $0 > 0 ? $0 : nil } }
    /// When the post was last brought in or refreshed from its source, else when the entry last changed.
    public var feedSyncedAt: Int64 {
        let feed = payload["feed"]?.objectValue
        let at = max(feed?["dcardDetailSyncedAt"]?.intValue ?? 0, feed?["syncedAt"]?.intValue ?? 0)
        return at > 0 ? at : updatedAt
    }

    /// Structured call-log record for live WebRTC calls and imported/linked Telegram calls.
    public var call: CallInfo? {
        get { CallInfo(payload["call"]) }
        set {
            if let newValue { payload["call"] = newValue.json } else { payload.removeValue(forKey: "call") }
        }
    }

    // Stacks

    /// Set on a stack only: the entries grouped in it, in order.
    public var stack: [String]? {
        get { payload["stack"]?.arrayValue?.compactMap(\.stringValue) }
        set {
            if let newValue { payload["stack"] = .array(newValue.map(JSONValue.string)) } else { payload.removeValue(forKey: "stack") }
        }
    }

    public var isStack: Bool { type == .note && stack != nil }

    // Todos

    public var isDone: Bool { payload["status"]?.stringValue == "done" }

    /// A local date key (YYYY-MM-DD), or nil for no due date.
    public var due: String? {
        get { payload["due"]?.stringValue }
        set { payload["due"] = newValue.map(JSONValue.string) ?? .null }
    }

    /// Local time on the due date (HH:MM), or nil for any time that day.
    public var dueTime: String? {
        get { payload["dueTime"]?.stringValue }
        set { payload["dueTime"] = newValue.map(JSONValue.string) ?? .null }
    }

    /// The day work on it starts, on or before its due date.
    public var start: String? {
        get { payload["start"]?.stringValue }
        set { payload["start"] = newValue.map(JSONValue.string) ?? .null }
    }

    public var `repeat`: Repeat? {
        get { Repeat(payload["repeat"]) }
        set { payload["repeat"] = newValue?.json ?? .null }
    }

    /// Open but on hold: left out of what's due, and never overdue.
    public var waiting: Bool {
        get { flag("waiting") }
        set { setFlag("waiting", newValue) }
    }

    public var completedAt: Int64? { payload["completedAt"]?.intValue }

    // Tags

    /// A pinned tag appears in the sidebar.
    public var pinned: Bool { flag("pinned") }

    /// Set on a tag group only: the tags in it, in order.
    public var members: [String]? { payload["members"]?.arrayValue?.compactMap(\.stringValue) }

    public var isGroup: Bool { type == .tag && members != nil }

    /// A group's rule: an entry takes one of its tags (Priority) or any number (Topics).
    public var choosesOne: Bool { payload["choice"]?.stringValue == "one" }

    /// A group whose order ranks its tags.
    public var ordered: Bool { flag("ordered") }

    /// Kept to its vault, rather than for every vault.
    public var keptToVault: Bool { payload["scope"]?.stringValue == "vault" }

    /// The title, or for a card without one, its first line of text; a pure media entry names itself, a stack is Stack.
    public var displayTitle: String {
        if viewOnce {
            return switch media {
            case "photo": "View-once photo"
            case "video": "View-once video"
            default: "View-once message"
            }
        }
        if type == .note && serviceKind == .pinned {
            return SpaceEvents.pinLine(who: author?.name.trimmingCharacters(in: .whitespacesAndNewlines).nilIfEmpty ?? "Someone", quote: replyTo?.preview)
        }
        let t = title.trimmingCharacters(in: .whitespacesAndNewlines)
        if !t.isEmpty { return t }
        let line = Doc.firstLine(content)
        if !line.isEmpty { return line }
        if isStack { return "Stack" }
        if type == .note, let mediaKind = media ?? MediaEntry.mediaKind(of: self) {
            if mediaKind == "photo" || mediaKind == "video", let first = Doc.media(content).first, let look = Doc.mediaFacts(content)[first.id]?.look {
                return look.displayName
            }
            if mediaKind == "photo" { return "Photo" }
            if mediaKind == "audio" { return "Voice message" }
            if let file = Doc.files(content).first, !file.name.isEmpty, file.name != "Untitled" {
                return file.name
            }
            return mediaKind == "video" ? "Video" : "File"
        }
        return "Untitled"
    }

    /// A note or todo the user opened but never wrote anything in. A photo, file, or location counts as something.
    public var isBlank: Bool {
        if sealed || type == .tag || isStack || isService { return false }
        return location == nil && title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && tags.isEmpty && Doc.isBlank(content)
    }
}

/// A card as it is now. The diary used to be its own type of card, one per day; now it's a vault of ordinary
/// entries, so a diary card saved back then reads as a note written on its day (at the end of it, if it was started
/// on another day). As the web app's `modernCard`.
public func modernPayload(_ payload: [String: JSONValue], calendar: Calendar = .current) -> [String: JSONValue] {
    guard payload["type"]?.stringValue == "diary" else { return payload }
    var out = payload
    out["type"] = "note"
    let date = out.removeValue(forKey: "date")?.stringValue
    guard let date else { return out }
    if let created = out["createdAt"]?.intValue,
        DateKey.of(Date(ms: created), calendar: calendar) == date
    {
        return out
    }
    if let day = DateKey.date(date, calendar: calendar),
        let end = calendar.date(byAdding: DateComponents(day: 1, nanosecond: -1_000_000), to: calendar.startOfDay(for: day))
    {
        out["createdAt"] = .int(Int64((end.timeIntervalSince1970 * 1000).rounded()))
    }
    return out
}
