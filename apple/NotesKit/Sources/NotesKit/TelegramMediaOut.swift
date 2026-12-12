import Foundation

/// Outgoing rich media extraction, Telegram waveform encoding, album/caption eligibility,
/// refusal formatting, and Trash-deletes-in-Telegram eligibility (port of `mediaOut.ts`,
/// `deleting.ts`, and `writeBack.ts` helpers).
public enum TelegramMediaOut {
    /// Maximum caption length Telegram accepts on media messages.
    public static let maxCaption = 1024
    /// Maximum items Telegram accepts in one media group (album).
    public static let maxAlbumItems = 10
    /// Maximum JPEG thumbnail size Telegram accepts for uploaded videos (200 KB).
    public static let maxVideoThumbBytes = 200 * 1024
    /// Undo / "Keep in Telegram" grace window before Telegram deletion is sent (5 seconds).
    public static let deleteGraceMs: Int64 = 5_000

    public enum OutgoingMedia: Sendable, Hashable {
        case photo(id: String)
        case sticker(
            id: String,
            motionId: String? = nil,
            isVideo: Bool = false,
            isAnimatedFile: Bool = false,
            tgFileId: String? = nil,
            emoji: String? = nil,
            name: String? = nil,
            mime: String? = nil
        )
        case video(
            id: String,
            name: String,
            mime: String,
            poster: String?,
            width: Int?,
            height: Int?,
            duration: Double?,
            look: MediaLook? = nil
        )
        case voice(
            id: String,
            name: String,
            mime: String,
            duration: Double?,
            peaks: [Double]
        )
        case audio(
            id: String,
            name: String,
            mime: String,
            duration: Double?
        )
        case document(
            id: String,
            name: String,
            mime: String
        )

        public var attachmentId: String {
            switch self {
            case .photo(let id): id
            case .sticker(let id, let motionId, _, _, _, _, _, _): motionId ?? id
            case .video(let id, _, _, _, _, _, _, _): id
            case .voice(let id, _, _, _, _): id
            case .audio(let id, _, _, _): id
            case .document(let id, _, _): id
            }
        }
    }

    /// Extracts every outgoing attachment across a card's main content and extra pages, in document order.
    public static func extract(from card: Card) -> [OutgoingMedia] {
        var out: [OutgoingMedia] = []
        let docs = [card.content] + card.morePages
        for doc in docs {
            Doc.walk(doc) { node in
                guard let type = node["type"]?.stringValue, let attrs = node["attrs"] else { return }
                if type == "photo", let rawId = attrs["id"]?.stringValue, !rawId.isEmpty {
                    let facts = Doc.photoFacts(attrs)
                    let displayId = Doc.displayPhotoId(rawId, facts: facts)
                    let tgFileId = nonEmpty(attrs["tgFileId"]?.stringValue)
                    let emoji = nonEmpty(attrs["emoji"]?.stringValue)
                    if facts.look == .sticker {
                        let motionId = (facts.motion?.mime == StickerFile.animationMime) ? facts.motion?.id : nil
                        out.append(.sticker(
                            id: displayId,
                            motionId: motionId,
                            isVideo: false,
                            isAnimatedFile: false,
                            tgFileId: tgFileId,
                            emoji: emoji
                        ))
                    } else {
                        out.append(.photo(id: displayId))
                    }
                    return
                }
                if type == "file", let file = Doc.files(node).first {
                    let tgFileId = nonEmpty(attrs["tgFileId"]?.stringValue)
                    let emoji = nonEmpty(attrs["emoji"]?.stringValue)
                    let rawLook = attrs["look"]?.stringValue.flatMap(MediaLook.init(rawValue:)) ?? file.look
                    let mimeLower = (file.mime ?? "").lowercased()

                    if mimeLower == StickerFile.animationMime {
                        out.append(.sticker(
                            id: file.id,
                            motionId: nil,
                            isVideo: false,
                            isAnimatedFile: true,
                            tgFileId: tgFileId,
                            emoji: emoji,
                            name: file.name,
                            mime: StickerFile.animationMime
                        ))
                        return
                    }
                    if file.isVideo {
                        if rawLook == .sticker {
                            out.append(.sticker(
                                id: file.id,
                                motionId: nil,
                                isVideo: true,
                                isAnimatedFile: false,
                                tgFileId: tgFileId,
                                emoji: emoji,
                                name: file.name,
                                mime: file.mime ?? "video/webm"
                            ))
                        } else {
                            out.append(.video(
                                id: file.id,
                                name: file.name,
                                mime: file.mime ?? "video/mp4",
                                poster: file.poster,
                                width: clampPositiveInt(file.width),
                                height: clampPositiveInt(file.height),
                                duration: file.duration,
                                look: rawLook
                            ))
                        }
                        return
                    }
                    if rawLook == .sticker {
                        out.append(.sticker(
                            id: file.id,
                            motionId: nil,
                            isVideo: false,
                            isAnimatedFile: false,
                            tgFileId: tgFileId,
                            emoji: emoji,
                            name: file.name,
                            mime: file.mime ?? "image/webp"
                        ))
                        return
                    }
                    if file.isAudio {
                        let isOgg = mimeLower == "audio/ogg" || file.name.lowercased().hasSuffix(".ogg")
                        if isOgg {
                            out.append(.voice(
                                id: file.id,
                                name: file.name,
                                mime: "audio/ogg",
                                duration: file.duration,
                                peaks: file.peaks
                            ))
                        } else {
                            out.append(.audio(
                                id: file.id,
                                name: file.name,
                                mime: file.mime ?? "audio/mpeg",
                                duration: file.duration
                            ))
                        }
                        return
                    }
                    out.append(.document(
                        id: file.id,
                        name: file.name,
                        mime: file.mime ?? "application/octet-stream"
                    ))
                }
            }
        }
        return out
    }

    private static func nonEmpty(_ s: String?) -> String? {
        guard let s, !s.isEmpty else { return nil }
        return s
    }

    private static func clampPositiveInt(_ v: Double?) -> Int? {
        guard let v, v.isFinite, v > 0 else { return nil }
        return Int(min(Double(Int32.max), v.rounded()))
    }

    private static func clampInt32(_ v: Int?) -> Int32 {
        guard let v, v > 0 else { return 0 }
        return Int32(clamping: v)
    }

    private static func clampSecondsInt32(_ v: Double?) -> Int32 {
        guard let v, v.isFinite, v > 0 else { return 0 }
        return Int32(min(Double(Int32.max), v.rounded()))
    }

    /// Whether an attachment can be grouped into a Telegram media album (`messages.sendMultiMedia`).
    public static func isAlbumMedia(_ item: OutgoingMedia) -> Bool {
        switch item {
        case .photo: return true
        case .video(_, _, _, _, _, _, _, let look): return look == nil
        default: return false
        }
    }

    /// Whether an attachment can carry a Telegram caption directly.
    public static func supportsCaption(_ item: OutgoingMedia) -> Bool {
        switch item {
        case .sticker: return false
        case .video(_, _, _, _, _, _, _, let look): return look != .round
        default: return true
        }
    }

    /// Whether an entry is a pure single sticker with no caption text (sent immediately without settle delay).
    public static func isPureSticker(media: [OutgoingMedia], text: TelegramText) -> Bool {
        guard media.count == 1, case .sticker = media[0] else { return false }
        return text.text.isEmpty
    }

    /// Scales 0–100 loudness peaks to Telegram's 0–31 5-bit samples.
    public static func waveformSamples(from peaks: [Double]) -> [UInt8] {
        guard !peaks.isEmpty else { return [] }
        return peaks.prefix(100).map { p in
            let clamped = max(0.0, min(100.0, p.isFinite ? p : 0.0))
            return UInt8(max(0, min(31, Int(((clamped / 100.0) * 31.0).rounded()))))
        }
    }

    /// Encodes 0–100 loudness peaks into Telegram's MTProto 5-bit packed `waveform` bytes.
    public static func packWaveform(peaks: [Double]) -> Data? {
        let samples = waveformSamples(from: peaks)
        guard !samples.isEmpty else { return nil }
        let totalBits = samples.count * 5
        let byteCount = (totalBits + 7) / 8
        var out = [UInt8](repeating: 0, count: byteCount)
        for (i, sample) in samples.enumerated() {
            let bitOffset = i * 5
            let byteIndex = bitOffset / 8
            let shift = bitOffset % 8
            let val = UInt16(sample & 0x1F) << shift
            out[byteIndex] |= UInt8(val & 0xFF)
            if byteIndex + 1 < byteCount {
                out[byteIndex + 1] |= UInt8((val >> 8) & 0xFF)
            }
        }
        return Data(out)
    }

    /// Detects basic raster image MIME/extension from file header bytes.
    public static func inferImageFormat(_ bytes: Data) -> (mime: String, ext: String) {
        if bytes.count >= 4 {
            let b0 = bytes[bytes.startIndex]
            let b1 = bytes[bytes.startIndex + 1]
            let b2 = bytes[bytes.startIndex + 2]
            let b3 = bytes[bytes.startIndex + 3]
            if b0 == 0x89 && b1 == 0x50 && b2 == 0x4E && b3 == 0x47 {
                return ("image/png", "png")
            }
            if b0 == 0x47 && b1 == 0x49 && b2 == 0x46 && b3 == 0x38 {
                return ("image/gif", "gif")
            }
            if bytes.count >= 12 &&
               b0 == 0x52 && b1 == 0x49 && b2 == 0x46 && b3 == 0x46 &&
               bytes[bytes.startIndex + 8] == 0x57 && bytes[bytes.startIndex + 9] == 0x45 &&
               bytes[bytes.startIndex + 10] == 0x42 && bytes[bytes.startIndex + 11] == 0x50 {
                return ("image/webp", "webp")
            }
        }
        return ("image/jpeg", "jpg")
    }

    /// Checks whether poster bytes are a valid JPEG within Telegram's 200 KB video-thumb limit.
    public static func isUsableVideoThumb(_ bytes: Data) -> Bool {
        guard bytes.count >= 3, bytes.count <= maxVideoThumbBytes else { return false }
        return bytes[bytes.startIndex] == 0xFF && bytes[bytes.startIndex + 1] == 0xD8 && bytes[bytes.startIndex + 2] == 0xFF
    }

    /// Builds TL `DocumentAttribute` objects for an outgoing media item.
    public static func documentAttributes(for item: OutgoingMedia, fileNameOverride: String? = nil) -> [TlObject] {
        switch item {
        case .photo:
            return []
        case .sticker(_, let motionId, let isVideo, let isAnimatedFile, _, let emoji, let name, _):
            let fileName: String
            if let override = fileNameOverride, !override.isEmpty {
                fileName = override
            } else if motionId != nil || isAnimatedFile {
                fileName = "sticker.tgs"
            } else if isVideo {
                fileName = (name?.isEmpty == false) ? name! : "sticker.webm"
            } else {
                fileName = "sticker.webp"
            }
            return [
                TlObject("documentAttributeSticker", [
                    "alt": .string(emoji ?? ""),
                    "stickerset": .object(TlObject("inputStickerSetEmpty")),
                ]),
                TlObject("documentAttributeFilename", ["file_name": .string(fileName)]),
            ]
        case .video(_, let name, _, _, let width, let height, let duration, let look):
            let safeDuration = (duration?.isFinite == true && (duration ?? 0) > 0) ? min(duration!, Double(Int32.max)) : 0
            var videoFields: [String: TlValue] = [
                "supports_streaming": .bool(true),
                "duration": .double(safeDuration),
                "w": .int(clampInt32(width)),
                "h": .int(clampInt32(height)),
            ]
            if look == .round {
                videoFields["round_message"] = .bool(true)
            }
            var attrs: [TlObject] = [
                TlObject("documentAttributeVideo", videoFields),
                TlObject("documentAttributeFilename", ["file_name": .string(fileNameOverride ?? name)]),
            ]
            if look == .gif {
                attrs.append(TlObject("documentAttributeAnimated"))
            }
            return attrs
        case .voice(_, let name, _, let duration, let peaks):
            var audioFields: [String: TlValue] = [
                "voice": .bool(true),
                "duration": .int(clampSecondsInt32(duration)),
            ]
            if let wf = packWaveform(peaks: peaks) {
                audioFields["waveform"] = .bytes(wf)
            }
            return [
                TlObject("documentAttributeAudio", audioFields),
                TlObject("documentAttributeFilename", ["file_name": .string(fileNameOverride ?? name)]),
            ]
        case .audio(_, let name, _, let duration):
            return [
                TlObject("documentAttributeAudio", [
                    "duration": .int(clampSecondsInt32(duration)),
                ]),
                TlObject("documentAttributeFilename", ["file_name": .string(fileNameOverride ?? name)]),
            ]
        case .document(_, let name, _):
            return [
                TlObject("documentAttributeFilename", ["file_name": .string(fileNameOverride ?? name)]),
            ]
        }
    }

    /// Whether trashing `card` in `vault` can also delete the corresponding message on Telegram.
    /// Own messages in any linked Telegram chat, plus either side in 1-on-1 (`personal`) chats.
    public static func canDeleteInTelegram(card: Card, vault: Vault?, accountId: String) -> Bool {
        guard let cardTg = card.telegram, !card.isService, card.call == nil,
              let vaultTg = vault?.chat?.telegram,
              cardTg.chat == vaultTg.chat else { return false }
        return card.author?.id == accountId || vaultTg.personal == true
    }

    /// Plain-English Telegram refusal message matching web's `writeBack.ts`.
    public static func refusalMessage(for error: Error) -> String {
        guard let rpc = error as? TelegramRpcError else {
            return "Couldn’t reach Telegram: it goes when it can."
        }
        let code = rpc.rpcMessage
        switch code {
        case "CHAT_WRITE_FORBIDDEN", "CHAT_SEND_PLAIN_FORBIDDEN", "CHAT_RESTRICTED":
            return "Telegram doesn’t let you write in this chat."
        case "CHAT_SEND_MEDIA_FORBIDDEN", "CHAT_SEND_PHOTOS_FORBIDDEN", "CHAT_SEND_VIDEOS_FORBIDDEN",
             "CHAT_SEND_DOCS_FORBIDDEN", "CHAT_SEND_VOICES_FORBIDDEN", "CHAT_SEND_STICKERS_FORBIDDEN",
             "CHAT_SEND_GIFS_FORBIDDEN":
            return "Telegram doesn’t let you send that kind of media in this chat."
        case "USER_IS_BLOCKED", "YOU_BLOCKED_USER":
            return "Telegram can’t send it: one of you has blocked the other."
        case "MESSAGE_TOO_LONG":
            return "It’s longer than Telegram takes (4,096 characters)."
        case "MEDIA_CAPTION_TOO_LONG":
            return "Caption is longer than Telegram takes (1,024 characters)."
        case "MESSAGE_EDIT_TIME_EXPIRED":
            return "Telegram no longer lets this message be edited."
        case "MESSAGE_AUTHOR_REQUIRED":
            return "Only who wrote it can change it in Telegram."
        case "MESSAGE_DELETE_FORBIDDEN":
            return "Telegram doesn’t let this message be deleted for everyone."
        case "REACTION_INVALID", "REACTIONS_TOO_MANY":
            return "Telegram doesn’t take that reaction here."
        case "FILE_PARTS_INVALID", "PHOTO_INVALID_DIMENSIONS", "MEDIA_INVALID":
            return "Telegram couldn’t take that file."
        default:
            if code.hasPrefix("FLOOD_WAIT") {
                return "Telegram asks to slow down: it goes in a moment."
            }
            return code.isEmpty ? "Couldn’t reach Telegram: it goes when it can." : "Telegram said: \(code)"
        }
    }

    /// Whether a Telegram send/delete error is transient and should be retried later.
    public static func shouldRetry(_ error: Error) -> Bool {
        guard let rpc = error as? TelegramRpcError else { return true }
        let code = rpc.rpcMessage
        return code.isEmpty || code.hasPrefix("FLOOD_WAIT") || code == "RANDOM_ID_DUPLICATE"
    }
}
