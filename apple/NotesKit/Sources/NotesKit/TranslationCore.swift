import Foundation

/// Which engine produced a translation: server Gemma 4 (`server`) or Apple on-device (`device`).
public enum TranslationEngine: String, Codable, Sendable, Hashable {
    case server
    case device
}

/// Human-readable name for a translation engine shown in bubble popovers & menus.
public func translationEngineLabel(_ via: TranslationEngine?, deviceLabel: String = "Apple (on-device)") -> String? {
    switch via {
    case .server: return "Gemma 4"
    case .device: return deviceLabel
    case nil: return nil
    }
}

/// Daily server Gemma 4 translation quota returned by `/api/translate/usage`, `/api/translate`, `/api/translate/batch`, `/api/translate/text`.
public struct TranslateUsage: Codable, Sendable, Hashable {
    public var used: Int
    public var limit: Int
    public var day: String

    public init(used: Int, limit: Int, day: String) {
        self.used = used
        self.limit = limit
        self.day = day
    }
}

/// A durable server Gemma 4 translation row returned by `GET /api/translations`.
public struct SyncedTranslation: Codable, Sendable, Hashable {
    public var cardId: String
    public var source: String
    public var from: String
    public var to: String
    public var pieces: [String]
    public var updatedAt: Int64

    public init(cardId: String, source: String, from: String, to: String, pieces: [String], updatedAt: Int64) {
        self.cardId = cardId
        self.source = source
        self.from = from
        self.to = to
        self.pieces = pieces
        self.updatedAt = updatedAt
    }
}

/// Local SQLite-persisted (or in-memory transient) translation for a card.
public struct SavedTranslation: Codable, Sendable, Hashable {
    public var cardId: String
    public var source: String
    public var pieces: [String]
    public var from: String
    public var to: String
    public var shown: Bool
    public var auto: Bool
    public var same: Bool
    public var skipKey: String
    public var via: TranslationEngine?
    public var savedAt: Int64

    public init(
        cardId: String,
        source: String,
        pieces: [String],
        from: String,
        to: String,
        shown: Bool = true,
        auto: Bool = false,
        same: Bool = false,
        skipKey: String = "",
        via: TranslationEngine? = nil,
        savedAt: Int64 = 0
    ) {
        self.cardId = cardId
        self.source = source
        self.pieces = pieces
        self.from = from
        self.to = to
        self.shown = shown
        self.auto = auto
        self.same = same
        self.skipKey = skipKey
        self.via = via
        self.savedAt = savedAt
    }
}

/// Sender-attached translation created by "Translate on send", stored inside `card.payload["sentTranslation"]`.
public struct SentTranslation: Codable, Sendable, Hashable {
    public var from: String
    public var to: String
    public var pieces: [String]
    public var source: String
    public var via: TranslationEngine?
    public var sig: String?

    public init(
        from: String,
        to: String,
        pieces: [String],
        source: String,
        via: TranslationEngine? = nil,
        sig: String? = nil
    ) {
        self.from = from
        self.to = to
        self.pieces = pieces
        self.source = source
        self.via = via
        self.sig = sig
    }

    public var json: JSONValue {
        var obj: [String: JSONValue] = [
            "from": .string(from),
            "to": .string(to),
            "pieces": .array(pieces.map(JSONValue.string)),
            "source": .string(source),
        ]
        if let via { obj["via"] = .string(via.rawValue) }
        if let sig, !sig.isEmpty { obj["sig"] = .string(sig) }
        return .object(obj)
    }

    public init?(_ json: JSONValue?) {
        guard let obj = json?.objectValue,
              let from = obj["from"]?.stringValue, !from.isEmpty,
              let to = obj["to"]?.stringValue, !to.isEmpty,
              let source = obj["source"]?.stringValue,
              let rawPieces = obj["pieces"]?.arrayValue else {
            return nil
        }
        let pieces = rawPieces.compactMap(\.stringValue)
        guard pieces.count == rawPieces.count else { return nil }
        let via = obj["via"]?.stringValue.flatMap(TranslationEngine.init(rawValue:))
        let sig = obj["sig"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines)
        self.init(from: from, to: to, pieces: pieces, source: source, via: via, sig: (sig?.isEmpty == false) ? sig : nil)
    }
}

public struct TranslateLanguageOption: Sendable, Hashable, Identifiable {
    public var id: String { code }
    public let code: String
    public let label: String
    public let nativeLabel: String

    public init(code: String, label: String, nativeLabel: String) {
        self.code = code
        self.label = label
        self.nativeLabel = nativeLabel
    }
}

public enum TranslateDisplayMode: String, Codable, Sendable, Hashable, CaseIterable {
    case bilingual
    case replace

    public var label: String {
        switch self {
        case .bilingual: return "Bilingual"
        case .replace: return "Translated"
        }
    }
}

/// Synced per-space translation config (`drafts` kind `"translate"`, key = `vaultId`).
public struct SpaceTranslateConfig: Codable, Sendable, Hashable {
    public var enabled: Bool
    public var to: String
    public var mode: TranslateDisplayMode
    public var sendEnabled: Bool
    public var sendTo: String

    public init(
        enabled: Bool = false,
        to: String = TranslationCore.deviceLanguage(),
        mode: TranslateDisplayMode = .bilingual,
        sendEnabled: Bool = false,
        sendTo: String = TranslationCore.sendLangAuto
    ) {
        self.enabled = enabled
        self.to = to
        self.mode = mode
        self.sendEnabled = sendEnabled
        self.sendTo = sendTo
    }
}

public struct InferredSendLanguage: Sendable, Hashable {
    public var code: String
    public var inferred: Bool
    public var source: String // "reply" | "chat" | "fallback" | "manual"

    public init(code: String, inferred: Bool, source: String) {
        self.code = code
        self.inferred = inferred
        self.source = source
    }
}

public struct ResolvedBubbleTranslation: Sendable, Hashable {
    public var sentTr: SentTranslation?
    public var matched: SavedTranslation?
    public var kept: SavedTranslation?
    public var done: SavedTranslation?
    public var bilingual: Bool
    public var skippedByPref: Bool
    public var skipAutoRequest: Bool

    public init(
        sentTr: SentTranslation? = nil,
        matched: SavedTranslation? = nil,
        kept: SavedTranslation? = nil,
        done: SavedTranslation? = nil,
        bilingual: Bool = false,
        skippedByPref: Bool = false,
        skipAutoRequest: Bool = false
    ) {
        self.sentTr = sentTr
        self.matched = matched
        self.kept = kept
        self.done = done
        self.bilingual = bilingual
        self.skippedByPref = skippedByPref
        self.skipAutoRequest = skipAutoRequest
    }
}

/// Shared, platform-independent translation logic for Apple platforms matching Web (`translatePieces.ts`, `detectLanguage.ts`,
/// `spaceTranslate.tsx`, `bubbles.tsx`) and Android (`TranslationCore.kt`).
public enum TranslationCore {
    public static let draftKind = "translate"
    public static let prefsKey = "_prefs"
    public static let sendLangAuto = "auto"

    public static let languages: [TranslateLanguageOption] = [
        TranslateLanguageOption(code: "en", label: "English", nativeLabel: "English"),
        TranslateLanguageOption(code: "zh-Hant", label: "Traditional Chinese", nativeLabel: "繁體中文"),
        TranslateLanguageOption(code: "zh-Hans", label: "Simplified Chinese", nativeLabel: "简体中文"),
        TranslateLanguageOption(code: "ja", label: "Japanese", nativeLabel: "日本語"),
        TranslateLanguageOption(code: "ko", label: "Korean", nativeLabel: "한국어"),
        TranslateLanguageOption(code: "es", label: "Spanish", nativeLabel: "Español"),
        TranslateLanguageOption(code: "fr", label: "French", nativeLabel: "Français"),
        TranslateLanguageOption(code: "de", label: "German", nativeLabel: "Deutsch"),
        TranslateLanguageOption(code: "pt", label: "Portuguese", nativeLabel: "Português"),
        TranslateLanguageOption(code: "it", label: "Italian", nativeLabel: "Italiano"),
        TranslateLanguageOption(code: "ru", label: "Russian", nativeLabel: "Русский"),
        TranslateLanguageOption(code: "ar", label: "Arabic", nativeLabel: "العربية"),
        TranslateLanguageOption(code: "hi", label: "Hindi", nativeLabel: "हिन्दी"),
        TranslateLanguageOption(code: "vi", label: "Vietnamese", nativeLabel: "Tiếng Việt"),
        TranslateLanguageOption(code: "th", label: "Thai", nativeLabel: "ไทย"),
        TranslateLanguageOption(code: "id", label: "Indonesian", nativeLabel: "Bahasa Indonesia"),
        TranslateLanguageOption(code: "tr", label: "Turkish", nativeLabel: "Türkçe"),
        TranslateLanguageOption(code: "nl", label: "Dutch", nativeLabel: "Nederlands"),
        TranslateLanguageOption(code: "pl", label: "Polish", nativeLabel: "Polski"),
        TranslateLanguageOption(code: "uk", label: "Ukrainian", nativeLabel: "Українська"),
    ]

    public static func isValidLangTag(_ tag: String) -> Bool {
        let parts = tag.split(separator: "-", omittingEmptySubsequences: false)
        guard !parts.isEmpty, parts.count <= 3 else { return false }
        let first = parts[0]
        guard first.count >= 2 && first.count <= 3, first.allSatisfy({ $0.isASCII && $0.isLetter }) else { return false }
        for part in parts.dropFirst() {
            guard part.count >= 2 && part.count <= 8, part.allSatisfy({ $0.isASCII && ($0.isLetter || $0.isNumber) }) else { return false }
        }
        return true
    }

    public static func deviceLanguage(locale: Locale = .current) -> String {
        let preferred = Locale.preferredLanguages.first ?? locale.identifier
        let normalized = canonicalLang(preferred)
        if !normalized.isEmpty && isValidLangTag(normalized) { return normalized }
        return "en"
    }

    /// Normalizes language codes into canonical server tags (`zh-TW` → `zh-Hant`, `zh-CN` → `zh-Hans`, `en-US` → `en`).
    public static func canonicalLang(_ raw: String) -> String {
        let clean = raw.trimmingCharacters(in: .whitespacesAndNewlines).replacingOccurrences(of: "_", with: "-")
        if clean.isEmpty { return "" }
        let parts = clean.split(separator: "-").map { String($0).lowercased() }
        guard let base = parts.first else { return "" }
        if base == "zh" {
            if parts.contains("hant") || parts.contains("tw") || parts.contains("hk") || parts.contains("mo") { return "zh-Hant" }
            return "zh-Hans"
        }
        return base
    }

    public static func normalizeTargetLanguage(_ raw: String, fallback: String = "en") -> String {
        let clean = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !clean.isEmpty, isValidLangTag(clean) else { return fallback }
        let canon = canonicalLang(clean)
        return canon.isEmpty ? fallback : canon
    }

    /// True when two BCP-47 tags represent the same language (distinguishing `zh-Hans` vs `zh-Hant`).
    public static func sameLanguageCode(_ a: String, _ b: String) -> Bool {
        let ca = canonicalLang(a)
        let cb = canonicalLang(b)
        if ca.isEmpty || cb.isEmpty { return false }
        if ca == cb { return true }
        let aBase = a.lowercased().split(separator: "-").first.map(String.init) ?? ""
        let bBase = b.lowercased().split(separator: "-").first.map(String.init) ?? ""
        if aBase == "zh" && bBase == "zh" {
            let aRaw = a.lowercased().replacingOccurrences(of: "_", with: "-")
            let bRaw = b.lowercased().replacingOccurrences(of: "_", with: "-")
            if aRaw == "zh" || bRaw == "zh" { return true }
        }
        return false
    }

    /// True when two tags share the same primary language (treats `zh-Hans` and `zh-Hant` as Chinese).
    public static func sameLanguageTag(_ a: String, _ b: String) -> Bool {
        let aBase = a.trimmingCharacters(in: .whitespacesAndNewlines).lowercased().replacingOccurrences(of: "_", with: "-").split(separator: "-").first.map(String.init) ?? ""
        let bBase = b.trimmingCharacters(in: .whitespacesAndNewlines).lowercased().replacingOccurrences(of: "_", with: "-").split(separator: "-").first.map(String.init) ?? ""
        return !aBase.isEmpty && aBase == bBase
    }

    public static func matchesSkipLang(_ lang: String?, skip: [String]) -> Bool {
        guard let lang, !lang.isEmpty, lang != "und", !skip.isEmpty else { return false }
        return skip.contains { sameLanguageCode(lang, $0) }
    }

    public static func skipKeyOf(_ skip: [String]) -> String {
        var unique = Set<String>()
        for code in skip {
            let c = canonicalLang(code)
            if !c.isEmpty { unique.insert(c) }
        }
        return unique.sorted().joined(separator: ",")
    }

    public static func defaultSendLanguage(readingTo: String) -> String {
        sameLanguageCode(readingTo, "en") ? "es" : "en"
    }

    /// Localized name of a language tag in the user's current UI locale (never unreadable in a foreign script).
    public static func languageName(_ code: String, locale: Locale = .current) -> String {
        if code == sendLangAuto { return "Auto" }
        let canon = canonicalLang(code)
        if let localized = locale.localizedString(forIdentifier: canon), !localized.isEmpty {
            return localized.prefix(1).uppercased() + localized.dropFirst()
        }
        if let opt = languages.first(where: { sameLanguageCode($0.code, canon) }) { return opt.label }
        return code
    }

    /// Option label for pickers: UI-localized name with native subtitle when distinct, e.g. `Japanese (日本語)`.
    public static func languageOptionLabel(_ code: String, locale: Locale = .current) -> String {
        let opt = languages.first { sameLanguageCode($0.code, code) }
        let localized = languageName(opt?.code ?? code, locale: locale)
        guard let native = opt?.nativeLabel, !native.isEmpty else { return localized }
        if localized.lowercased() == native.lowercased() || localized.lowercased().contains(native.lowercased()) {
            return localized
        }
        return "\(localized) (\(native))"
    }

    /// True if pieces contain at least one Unicode letter after removing URLs, handles, and emoji/punctuation.
    public static func hasTranslatableText(_ pieces: [String]) -> Bool {
        let raw = pieces.joined(separator: " ")
        let cleaned = stripUrlsAndHandles(raw)
        return cleaned.unicodeScalars.contains { CharacterSet.letters.contains($0) }
    }

    private static func stripUrlsAndHandles(_ text: String) -> String {
        text.split(whereSeparator: \.isWhitespace).filter { token in
            let s = token.lowercased()
            if s.hasPrefix("http://") || s.hasPrefix("https://") || s.hasPrefix("www.") { return false }
            if s.hasPrefix("@") || s.hasPrefix("#") { return false }
            return true
        }.joined(separator: " ")
    }

    // MARK: - Synced Draft Serialization (kind = "translate")

    public static func parseSpaceTranslate(_ raw: JSONValue?, defaultTo: String = deviceLanguage()) -> SpaceTranslateConfig {
        guard let obj = raw?.objectValue else {
            return SpaceTranslateConfig(enabled: false, to: defaultTo, mode: .bilingual, sendEnabled: false, sendTo: sendLangAuto)
        }
        let enabled = obj["enabled"]?.boolValue == true
        let to = normalizeTargetLanguage(obj["to"]?.stringValue ?? "", fallback: defaultTo)
        let mode: TranslateDisplayMode = obj["mode"]?.stringValue == "replace" ? .replace : .bilingual
        let sendEnabled = obj["sendEnabled"]?.boolValue == true
        let rawSendTo = obj["sendTo"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let sendTo: String
        if rawSendTo.isEmpty || rawSendTo == sendLangAuto {
            sendTo = sendLangAuto
        } else {
            sendTo = normalizeTargetLanguage(rawSendTo, fallback: sendLangAuto)
        }
        return SpaceTranslateConfig(enabled: enabled, to: to, mode: mode, sendEnabled: sendEnabled, sendTo: sendTo)
    }

    public static func encodeSpaceTranslate(_ cfg: SpaceTranslateConfig) -> JSONValue {
        .object([
            "enabled": .bool(cfg.enabled),
            "to": .string(cfg.to),
            "mode": .string(cfg.mode.rawValue),
            "sendEnabled": .bool(cfg.sendEnabled),
            "sendTo": .string(cfg.sendTo),
        ])
    }

    public static func parseSkipLangsDraft(_ raw: JSONValue?) -> [String] {
        guard let arr = raw?["skipLangs"]?.arrayValue else { return [] }
        var out: [String] = []
        for el in arr {
            guard let s = el.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines), !s.isEmpty, isValidLangTag(s) else { continue }
            let canon = canonicalLang(s)
            guard !canon.isEmpty else { continue }
            if !out.contains(where: { sameLanguageCode($0, canon) }) { out.append(canon) }
        }
        return out
    }

    public static func encodeSkipLangsDraft(_ skipLangs: [String]) -> JSONValue {
        .object(["skipLangs": .array(skipLangs.map(JSONValue.string))])
    }

    // MARK: - Canonical Card Translation Pieces (matches Web & Android byte-for-byte)

    private static func leadLineOf(_ parts: [Doc.PreviewPart]) -> String {
        guard case .text(let lines) = parts.first else { return "" }
        return lines.first { !$0.trimmingCharacters(in: .whitespaces).isEmpty }?.trimmingCharacters(in: .whitespaces) ?? ""
    }

    private static func withoutLeadLine(_ parts: [Doc.PreviewPart]) -> [Doc.PreviewPart] {
        guard case .text(let lines) = parts.first else { return parts }
        guard let idx = lines.firstIndex(where: { !$0.trimmingCharacters(in: .whitespaces).isEmpty }) else { return parts }
        let rest = Array(lines.dropFirst(idx + 1).drop(while: { $0.trimmingCharacters(in: .whitespaces).isEmpty }))
        return rest.isEmpty ? Array(parts.dropFirst()) : [.text(rest)] + Array(parts.dropFirst())
    }

    public static func extractCardTranslationPieces(_ card: Card, titleOf: Doc.TitleOf? = nil) -> [String]? {
        if card.type == .tag || card.deleted || card.sealed || card.isService || card.call != nil { return nil }
        if card.type == .note {
            if card.isStack {
                let masked = Doc.previewParts(card.content, titleOf: titleOf, hidden: .mask)
                let heading = card.title.trimmingCharacters(in: .whitespacesAndNewlines)
                let lead = heading.isEmpty ? leadLineOf(masked) : ""
                let shownParts = lead.isEmpty ? masked : withoutLeadLine(masked)
                var pieces = [heading.isEmpty ? lead : heading]
                for p in shownParts {
                    if case .text(let lines) = p { pieces.append(lines.joined(separator: "\n")) }
                }
                return hasTranslatableText(pieces) ? pieces : nil
            }
            if MediaEntry.isPureMedia(card) {
                let caption = MediaEntry.mediaCaption(card)
                let trimmed = caption.trimmingCharacters(in: .whitespacesAndNewlines)
                return (!trimmed.isEmpty && hasTranslatableText([caption])) ? ["", caption] : nil
            }
            if BigEmoji.of(card) != nil { return nil }
            let masked = Doc.previewParts(card.content, titleOf: titleOf, hidden: .mask)
            var pieces = [card.title.trimmingCharacters(in: .whitespacesAndNewlines)]
            for p in masked {
                if case .text(let lines) = p { pieces.append(lines.joined(separator: "\n")) }
            }
            return hasTranslatableText(pieces) ? pieces : nil
        }
        let masked = Doc.previewParts(card.content, titleOf: titleOf, hidden: .mask)
        var pieces = [card.displayTitle]
        for p in masked {
            if case .text(let lines) = p { pieces.append(lines.joined(separator: "\n")) }
        }
        return hasTranslatableText(pieces) ? pieces : nil
    }

    /// Extracts canonical translation pieces from an unsaved `Entry` ("Translate on send"), matching `extractCardTranslationPieces`.
    public static func extractEntryTranslationPieces(_ entry: Entry, titleOf: Doc.TitleOf? = nil) -> [String]? {
        let masked = Doc.previewParts(entry.content, titleOf: titleOf, hidden: .mask)
        var pieces = [entry.title.trimmingCharacters(in: .whitespacesAndNewlines)]
        for p in masked {
            if case .text(let lines) = p { pieces.append(lines.joined(separator: "\n")) }
        }
        return hasTranslatableText(pieces) ? pieces : nil
    }

    public static func translatedSnippet(_ pieces: [String], maxLen: Int = 140) -> String {
        let parts = pieces.map { piece in
            piece.split(whereSeparator: \.isWhitespace).joined(separator: " ")
        }.filter { !$0.isEmpty }
        guard !parts.isEmpty else { return "" }
        return String(parts.joined(separator: " — ").prefix(maxLen))
    }

    public static func validSentTranslation(_ raw: SentTranslation?, pieces: [String]?, maxChars: Int = 8000) -> SentTranslation? {
        guard let raw, let pieces, !pieces.isEmpty else { return nil }
        guard isValidLangTag(raw.to) else { return nil }
        guard raw.from == "und" || isValidLangTag(raw.from) else { return nil }
        if raw.from != "und" && sameLanguageTag(raw.from, raw.to) { return nil }
        guard raw.pieces.count == pieces.count else { return nil }
        let source = pieces.joined(separator: "\n")
        guard raw.source == source else { return nil }
        let totalChars = raw.pieces.reduce(0) { $0 + $1.count }
        guard totalChars <= maxChars else { return nil }
        let differs = zip(raw.pieces, pieces).contains { a, b in
            a.trimmingCharacters(in: .whitespacesAndNewlines) != b.trimmingCharacters(in: .whitespacesAndNewlines)
        }
        guard differs else { return nil }
        return raw
    }

    // MARK: - Lightweight Script Detection & Smart Send-Language Inference

    private static let tradHanScalars: Set<UnicodeScalar> = Set("體國學這來為時會說話對開關點發動經進過還讓給寫讀買賣電網機書車門問間長東風雲馬鳥魚龍點廣應當業實務處萬億號歲後裡裏變響選圖館飯麵雞豬貓".unicodeScalars)
    private static let simpHanScalars: Set<UnicodeScalar> = Set("体国学这来为时会说话对开关点发动经进过还让给写读买卖电网机书车门问间长东风云马鸟鱼龙广应当业实务处万亿号岁后里变响选图馆饭面鸡猪猫".unicodeScalars)
    private static let ukrainianScalars: Set<UnicodeScalar> = Set("іїєґІЇЄҐ".unicodeScalars)
    private static let vietnameseScalars: Set<UnicodeScalar> = Set("ăâđêôơưĂÂĐÊÔƠƯảãạắằẳẵặấầẩẫậẻẽẹếềểễệỉĩịỏõọốồổỗộớờởỡợủũụứừửữựỷỹỵ".unicodeScalars)

    public static func detectScriptLanguage(_ text: String) -> String? {
        let clean = stripUrlsAndHandles(text).trimmingCharacters(in: .whitespacesAndNewlines)
        guard !clean.isEmpty else { return nil }
        var hasKana = false
        var hasHangul = false
        var thaiCount = 0
        var arabicCount = 0
        var devaCount = 0
        var cyrillicCount = 0
        var hasUkrainian = false
        var hasHan = false
        var tradCount = 0
        var simpCount = 0
        var vietCount = 0

        for s in clean.unicodeScalars {
            let v = s.value
            if (0x3040...0x30FF).contains(v) { hasKana = true }
            else if (0xAC00...0xD7AF).contains(v) || (0x1100...0x11FF).contains(v) { hasHangul = true }
            else if (0x0E00...0x0E7F).contains(v) { thaiCount += 1 }
            else if (0x0600...0x06FF).contains(v) { arabicCount += 1 }
            else if (0x0900...0x097F).contains(v) { devaCount += 1 }
            else if (0x0400...0x04FF).contains(v) {
                cyrillicCount += 1
                if ukrainianScalars.contains(s) { hasUkrainian = true }
            } else if (0x4E00...0x9FFF).contains(v) {
                hasHan = true
                if tradHanScalars.contains(s) { tradCount += 1 }
                if simpHanScalars.contains(s) { simpCount += 1 }
            }
            if vietnameseScalars.contains(s) { vietCount += 1 }
        }

        if hasKana { return "ja" }
        if hasHangul { return "ko" }
        if thaiCount >= 2 { return "th" }
        if arabicCount >= 2 { return "ar" }
        if devaCount >= 2 { return "hi" }
        if cyrillicCount >= 2 { return hasUkrainian ? "uk" : "ru" }
        if hasHan { return tradCount > simpCount ? "zh-Hant" : "zh-Hans" }
        if vietCount >= 2 { return "vi" }
        return nil
    }

    public static func inferSendLanguage(
        cards: [Card],
        replyToId: String?,
        accountId: String,
        myAliasId: String?,
        readingTo: String,
        detectedFrom: (String) -> String?,
        fallback: String,
        titleOf: Doc.TitleOf? = nil
    ) -> InferredSendLanguage {
        func cardLang(_ card: Card) -> String? {
            if let cached = detectedFrom(card.id), !cached.isEmpty, cached != "und", isValidLangTag(cached) {
                return normalizeTargetLanguage(cached)
            }
            if let sentFrom = card.sentTranslation?.from, !sentFrom.isEmpty, sentFrom != "und", isValidLangTag(sentFrom) {
                return normalizeTargetLanguage(sentFrom)
            }
            guard let pieces = extractCardTranslationPieces(card, titleOf: titleOf) else { return nil }
            return detectScriptLanguage(pieces.joined(separator: " "))
        }

        if let replyToId, !replyToId.isEmpty,
           let target = cards.first(where: { $0.id == replyToId && !$0.deleted && !$0.isService }),
           let lang = cardLang(target), !sameLanguageTag(lang, readingTo) {
            return InferredSendLanguage(code: lang, inferred: true, source: "reply")
        }

        let recent = cards
            .filter { $0.type != .tag && !$0.deleted && !$0.archived && !$0.template && !$0.isService }
            .sorted { $0.createdAt > $1.createdAt }
            .prefix(25)

        func scorePass(_ list: [Card]) -> String? {
            var scores: [String: Double] = [:]
            var order: [String] = []
            for (idx, c) in list.enumerated() {
                guard let lang = cardLang(c), !sameLanguageTag(lang, readingTo) else { continue }
                let weight = 1.0 + Double(list.count - idx) * 0.05
                if scores[lang] == nil { order.append(lang) }
                scores[lang, default: 0] += weight
            }
            return order.max { (scores[$0] ?? 0) < (scores[$1] ?? 0) }
        }

        func isMine(_ authorId: String) -> Bool {
            authorId == accountId || (myAliasId?.isEmpty == false && authorId == myAliasId)
        }
        let others = recent.filter { card in
            guard let aid = card.author?.id else { return false }
            return !isMine(aid)
        }
        if let best = scorePass(others) {
            return InferredSendLanguage(code: best, inferred: true, source: "chat")
        }
        if let best = scorePass(Array(recent)) {
            return InferredSendLanguage(code: best, inferred: true, source: "chat")
        }
        return InferredSendLanguage(code: fallback, inferred: false, source: "fallback")
    }

    // MARK: - Bubble Translation Resolution

    public static func resolveBubbleTranslation(
        sentTranslation: SentTranslation?,
        pieces: [String],
        translation: SavedTranslation?,
        autoOn: Bool,
        targetTo: String?,
        mode: TranslateDisplayMode?,
        skipLangs: [String],
        mine: Bool,
        allowSent: Bool = true
    ) -> ResolvedBubbleTranslation {
        let sourceKey = pieces.joined(separator: "\n")
        let sentTr = allowSent ? validSentTranslation(sentTranslation, pieces: pieces) : nil
        let sentMatchesTo = autoOn && sentTr != nil && targetTo != nil && sameLanguageCode(sentTr!.to, targetTo!)
        let sentMatchesFrom = autoOn && sentTr != nil && targetTo != nil && sentTr!.from != "und" && sameLanguageCode(sentTr!.from, targetTo!)
        let sentManualToggle: SavedTranslation? = {
            guard let sentTr, let translation, !translation.auto, translation.source == sourceKey, sameLanguageCode(translation.to, sentTr.to) else { return nil }
            return translation
        }()
        let storeMatched: SavedTranslation? = {
            guard let translation, !translation.same, !translation.pieces.isEmpty, translation.source == sourceKey else { return nil }
            if let targetTo, !sameLanguageCode(translation.to, targetTo) { return nil }
            return translation
        }()
        let sentFallback: SavedTranslation? = {
            guard let sentTr, storeMatched == nil else { return nil }
            if sentMatchesTo {
                return SavedTranslation(
                    cardId: "", source: sentTr.source, pieces: sentTr.pieces,
                    from: sentTr.from, to: sentTr.to,
                    shown: sentManualToggle?.shown ?? true, auto: true, via: sentTr.via
                )
            }
            if sentMatchesFrom && mine {
                return SavedTranslation(
                    cardId: "", source: sentTr.source, pieces: sentTr.pieces,
                    from: sentTr.from, to: sentTr.to,
                    shown: sentManualToggle?.shown ?? (mode == .bilingual), auto: false, via: sentTr.via
                )
            }
            if !autoOn {
                return SavedTranslation(
                    cardId: "", source: sentTr.source, pieces: sentTr.pieces,
                    from: sentTr.from, to: sentTr.to,
                    shown: sentManualToggle?.shown ?? true, auto: false, via: sentTr.via
                )
            }
            return nil
        }()
        let matched = storeMatched ?? sentFallback
        let usingSentTr = sentTr != nil && (sentFallback != nil || (storeMatched != nil && sameLanguageCode(storeMatched!.to, sentTr!.to)))
        let skippedByPref = autoOn && matched?.auto == true && !sentMatchesTo && matchesSkipLang(matched?.from, skip: skipLangs)
        let kept = (matched != nil && !skippedByPref && (autoOn || matched?.auto != true || usingSentTr)) ? matched : nil
        let done = (kept?.shown == true) ? kept : nil
        let bilingual = done != nil && ((autoOn && (mode == .bilingual || (sentMatchesFrom && mine))) || (!autoOn && usingSentTr))
        let skipAutoRequest = matched != nil || sentMatchesTo || sentMatchesFrom
        return ResolvedBubbleTranslation(
            sentTr: sentTr, matched: matched, kept: kept, done: done,
            bilingual: bilingual, skippedByPref: skippedByPref, skipAutoRequest: skipAutoRequest
        )
    }
}
