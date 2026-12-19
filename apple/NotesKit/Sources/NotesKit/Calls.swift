import CryptoKit
import Foundation

// MARK: - Structured Call Records & Verification (port of src/domain/calls.ts & src/calls/protocol.ts)

public enum CallKind: String, Codable, Sendable, Hashable {
    case voice
    case video
}

public enum CallOutcome: String, Codable, Sendable, Hashable {
    case answered
    case missed
    case declined
    case cancelled
    case busy
    case started
}

/// Structured call record stored in `Card.payload["call"]` for live WebRTC calls and imported/linked Telegram calls.
public struct CallInfo: Codable, Sendable, Hashable {
    public var kind: CallKind
    public var group: Bool?
    public var outcome: CallOutcome
    public var duration: Int?
    public var callId: String?
    public var participants: [String]?

    public init(
        kind: CallKind,
        group: Bool? = nil,
        outcome: CallOutcome,
        duration: Int? = nil,
        callId: String? = nil,
        participants: [String]? = nil
    ) {
        self.kind = kind
        self.group = group == true ? true : nil
        self.outcome = outcome
        self.duration = (duration ?? 0) > 0 ? duration : nil
        let trimmedCallId = callId?.trimmingCharacters(in: .whitespacesAndNewlines)
        self.callId = (trimmedCallId?.isEmpty == false) ? trimmedCallId : nil
        if let participants {
            let clean = participants.map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
            self.participants = clean.isEmpty ? nil : Array(clean.prefix(20))
        } else {
            self.participants = nil
        }
    }

    public var json: JSONValue {
        var obj: [String: JSONValue] = [
            "kind": .string(kind.rawValue),
            "outcome": .string(outcome.rawValue),
        ]
        if group == true { obj["group"] = .bool(true) }
        if let duration, duration > 0 { obj["duration"] = .int(Int64(duration)) }
        if let callId, !callId.isEmpty { obj["callId"] = .string(callId) }
        if let participants, !participants.isEmpty {
            obj["participants"] = .array(participants.map(JSONValue.string))
        }
        return .object(obj)
    }

    public init?(_ json: JSONValue?) {
        guard let obj = json?.objectValue,
              let outcomeStr = obj["outcome"]?.stringValue,
              let outcome = CallOutcome(rawValue: outcomeStr) else { return nil }
        let kind: CallKind = obj["kind"]?.stringValue == "video" ? .video : .voice
        let duration: Int? = {
            switch obj["duration"] {
            case .int(let i) where i > 0: return Int(i)
            case .double(let d) where d.isFinite && d > 0: return Int(d.rounded())
            default: return nil
            }
        }()
        // The designated initializer trims and drops empty `callId` / `participants` values.
        self.init(
            kind: kind,
            group: obj["group"]?.boolValue,
            outcome: outcome,
            duration: duration,
            callId: obj["callId"]?.stringValue,
            participants: obj["participants"]?.arrayValue?.compactMap(\.stringValue)
        )
    }
}

public enum CallSessionState: String, Codable, Sendable, Hashable {
    case ringing
    case active
    case ended
}

public enum CallMode: String, Codable, Sendable, Hashable {
    case direct
    case group
}

public enum CallEndReason: String, Codable, Sendable, Hashable {
    case ended
    case missed
    case declined
    case cancelled
}

public enum CallSignalKind: String, Codable, Sendable, Hashable {
    case offer
    case answer
    case ice
    case bye
    case caption
    case control
}

public struct CallTranscribeResult: Codable, Sendable, Hashable {
    public var text: String
    public var language: String?

    public init(text: String, language: String?) {
        self.text = text
        self.language = language
    }
}

public struct CallTranslateResult: Codable, Sendable, Hashable {
    public var text: String
    public var from: String
    public var to: String
    public var unchanged: Bool

    public init(text: String, from: String, to: String, unchanged: Bool) {
        self.text = text
        self.from = from
        self.to = to
        self.unchanged = unchanged
    }
}

public enum ParticipantState: String, Codable, Sendable, Hashable {
    case waiting
    case joined
    case declined
    case left
}

public struct CallParticipant: Codable, Sendable, Hashable, Identifiable {
    public var id: String { peerId }
    public var userId: String
    public var peerId: String
    public var name: String
    public var picture: String?
    public var isGuest: Bool?
    public var state: ParticipantState
    public var muted: Bool
    public var deafened: Bool?
    public var video: Bool
    public var screen: Bool
    public var joinedAt: Int64
    public var lastSeen: Int64

    public init(
        userId: String,
        peerId: String,
        name: String,
        picture: String? = nil,
        isGuest: Bool? = nil,
        state: ParticipantState = .joined,
        muted: Bool = false,
        deafened: Bool? = nil,
        video: Bool = false,
        screen: Bool = false,
        joinedAt: Int64 = 0,
        lastSeen: Int64 = 0
    ) {
        self.userId = userId
        self.peerId = peerId
        self.name = name
        self.picture = picture
        self.isGuest = isGuest
        self.state = state
        self.muted = muted
        self.deafened = deafened
        self.video = video
        self.screen = screen
        self.joinedAt = joinedAt
        self.lastSeen = lastSeen
    }
}

public struct CallSession: Codable, Sendable, Hashable, Identifiable {
    public var id: String
    public var vaultId: String
    public var vaultName: String
    public var kind: CallKind
    public var mode: CallMode
    public var dropIn: Bool?
    public var roomName: String?
    public var createdBy: String
    public var creatorName: String
    public var creatorPicture: String?
    public var state: CallSessionState
    public var createdAt: Int64
    public var answeredAt: Int64?
    public var endedAt: Int64?
    public var endReason: CallEndReason?
    public var inviteToken: String?
    public var locked: Bool?
    public var waitingRoom: Bool?
    public var coHosts: [String]?
    public var participants: [CallParticipant]

    public var joinedParticipants: [CallParticipant] {
        participants.filter { $0.state == .joined }
    }

    public var waitingParticipants: [CallParticipant] {
        participants.filter { $0.state == .waiting }
    }

    public init(
        id: String,
        vaultId: String,
        vaultName: String,
        kind: CallKind,
        mode: CallMode,
        dropIn: Bool? = nil,
        roomName: String? = nil,
        createdBy: String,
        creatorName: String,
        creatorPicture: String? = nil,
        state: CallSessionState,
        createdAt: Int64,
        answeredAt: Int64? = nil,
        endedAt: Int64? = nil,
        endReason: CallEndReason? = nil,
        inviteToken: String? = nil,
        locked: Bool? = nil,
        waitingRoom: Bool? = nil,
        coHosts: [String]? = nil,
        participants: [CallParticipant] = []
    ) {
        self.id = id
        self.vaultId = vaultId
        self.vaultName = vaultName
        self.kind = kind
        self.mode = mode
        self.dropIn = dropIn
        self.roomName = roomName
        self.createdBy = createdBy
        self.creatorName = creatorName
        self.creatorPicture = creatorPicture
        self.state = state
        self.createdAt = createdAt
        self.answeredAt = answeredAt
        self.endedAt = endedAt
        self.endReason = endReason
        self.inviteToken = inviteToken
        self.locked = locked
        self.waitingRoom = waitingRoom
        self.coHosts = coHosts
        self.participants = participants
    }
}

public struct PublicCallParticipant: Codable, Sendable, Hashable, Identifiable {
    public var id: String { peerId }
    public var peerId: String
    public var name: String
    public var picture: String?
    public var isGuest: Bool
    public var state: ParticipantState
    public var muted: Bool
    public var deafened: Bool?
    public var video: Bool
    public var screen: Bool
    public var joinedAt: Int64
}

public struct PublicCallSession: Codable, Sendable, Hashable, Identifiable {
    public var id: String
    public var kind: CallKind
    public var mode: CallMode
    public var dropIn: Bool?
    public var roomName: String?
    public var hostName: String
    public var hostPicture: String?
    public var state: CallSessionState
    public var createdAt: Int64
    public var answeredAt: Int64?
    public var endedAt: Int64?
    public var endReason: CallEndReason?
    public var locked: Bool?
    public var waitingRoom: Bool?
    public var joinedCount: Int?
    public var participants: [PublicCallParticipant]

    public var joinedParticipants: [PublicCallParticipant] {
        participants.filter { $0.state == .joined }
    }

    public init(
        id: String,
        kind: CallKind,
        mode: CallMode,
        dropIn: Bool? = nil,
        roomName: String? = nil,
        hostName: String,
        hostPicture: String? = nil,
        state: CallSessionState,
        createdAt: Int64,
        answeredAt: Int64? = nil,
        endedAt: Int64? = nil,
        endReason: CallEndReason? = nil,
        locked: Bool? = nil,
        waitingRoom: Bool? = nil,
        joinedCount: Int? = nil,
        participants: [PublicCallParticipant] = []
    ) {
        self.id = id
        self.kind = kind
        self.mode = mode
        self.dropIn = dropIn
        self.roomName = roomName
        self.hostName = hostName
        self.hostPicture = hostPicture
        self.state = state
        self.createdAt = createdAt
        self.answeredAt = answeredAt
        self.endedAt = endedAt
        self.endReason = endReason
        self.locked = locked
        self.waitingRoom = waitingRoom
        self.joinedCount = joinedCount
        self.participants = participants
    }
}

public struct CallSignalEvent: Codable, Sendable, Hashable {
    public var id: Int
    public var callId: String
    public var fromPeer: String
    public var fromUser: String
    public var toPeer: String?
    public var kind: CallSignalKind
    public var payload: JSONValue
    public var createdAt: Int64
}

public struct IceServerEntry: Codable, Sendable, Hashable {
    public var urls: [String]
    public var username: String?
    public var credential: String?

    public init(urls: [String], username: String? = nil, credential: String? = nil) {
        self.urls = urls
        self.username = username
        self.credential = credential
    }

    private enum CodingKeys: String, CodingKey {
        case urls, username, credential
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        if let single = try? c.decode(String.self, forKey: .urls) {
            self.urls = [single]
        } else {
            self.urls = (try? c.decode([String].self, forKey: .urls)) ?? []
        }
        self.username = try c.decodeIfPresent(String.self, forKey: .username)
        self.credential = try c.decodeIfPresent(String.self, forKey: .credential)
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(urls, forKey: .urls)
        try c.encodeIfPresent(username, forKey: .username)
        try c.encodeIfPresent(credential, forKey: .credential)
    }
}

public enum Calls {
    /// Deterministic card ID for a live call's history record so multiple participants never duplicate cards.
    public static func cardId(for callId: String) -> String { "call-\(callId)" }

    /// Shareable guest invite link (`/call/<token>`).
    public static func inviteURL(site: URL, token: String) -> URL {
        site.appending(path: "call").appending(path: token)
    }

    /// Redacts `/call/<token>` and `/public/calls/<token>` invite tokens before writing feedback trails or diagnostics.
    public static func redactCallTokens(in text: String) -> String {
        text
            .replacing(/\/public\/calls\/[A-Za-z0-9_-]+/, with: "/public/calls/…")
            .replacing(/\/call\/[A-Za-z0-9_-]+/, with: "/call/…")
    }

    /// Human-readable call duration: `"42 s"`, `"3 min 15 s"`, `"1 h 4 min"`.
    public static func formatDuration(_ seconds: Int) -> String {
        let s = max(0, seconds)
        if s < 60 { return "\(s) s" }
        let h = s / 3600
        let m = (s % 3600) / 60
        let rem = s % 60
        if h > 0 { return m > 0 ? "\(h) h \(m) min" : "\(h) h" }
        return rem > 0 ? "\(m) min \(rem) s" : "\(m) min"
    }

    /// Timer format shown inside an active call overlay: `"00:42"`, `"1:04:09"`.
    public static func formatTimer(_ seconds: Int) -> String {
        let s = max(0, seconds)
        let h = s / 3600
        let m = (s % 3600) / 60
        let sec = s % 60
        return h > 0 ? String(format: "%d:%02d:%02d", h, m, sec) : String(format: "%02d:%02d", m, sec)
    }

    public struct Presentation: Sendable, Equatable {
        public var title: String
        public var subtitle: String
        public var missed: Bool
    }

    /// Presentation copy for a structured call card relative to the viewer.
    public static func presentation(call: CallInfo, outgoing: Bool, callerName: String? = nil) -> Presentation {
        let kindWord = call.kind == .video ? "video call" : "voice call"
        if call.group == true {
            let title = call.kind == .video ? "Group video call" : "Group voice call"
            var parts: [String] = []
            if let dur = call.duration, dur > 0 { parts.append(formatDuration(dur)) }
            if let people = call.participants, people.count > 1 { parts.append("\(people.count) people") }
            if parts.isEmpty, let callerName, !callerName.isEmpty {
                parts.append("Started by \(outgoing ? "you" : callerName)")
            }
            return Presentation(title: title, subtitle: parts.joined(separator: " · "), missed: false)
        }

        let missed = !outgoing && (call.outcome == .missed || call.outcome == .cancelled)
        switch call.outcome {
        case .missed:
            return Presentation(
                title: outgoing ? "Unanswered \(kindWord)" : "Missed \(kindWord)",
                subtitle: outgoing ? "No answer" : "Tap to call back",
                missed: !outgoing
            )
        case .declined, .busy:
            return Presentation(
                title: "Declined \(kindWord)",
                subtitle: call.outcome == .busy ? "Busy" : "Declined",
                missed: false
            )
        case .cancelled:
            return Presentation(
                title: outgoing ? "Cancelled \(kindWord)" : "Missed \(kindWord)",
                subtitle: outgoing ? "Cancelled" : "Tap to call back",
                missed: missed
            )
        case .answered, .started:
            let title = outgoing ? "Outgoing \(kindWord)" : "Incoming \(kindWord)"
            let subtitle = call.duration.flatMap { $0 > 0 ? formatDuration($0) : nil } ?? "Connected"
            return Presentation(title: title, subtitle: subtitle, missed: false)
        }
    }

    /// 64 distinct emojis matching web & Android for 4-emoji DTLS-SRTP E2EE verification.
    private static let safetyEmojiTable: [String] = [
        "🐶", "🐱", "🦊", "🐻", "🐼", "🦁", "🐸", "🐵",
        "🦉", "🦆", "🐧", "🐢", "🐙", "🦋", "🐝", "🐞",
        "🌸", "🌻", "🌲", "🌵", "🍀", "🍎", "🍋", "🍉",
        "🍓", "🥑", "🍕", "🍩", "☕", "🍵", "⚽", "🏀",
        "🎸", "🎺", "🎨", "🎯", "🚀", "✈️", "⛵", "🚲",
        "🚂", "🏠", "🏰", "⛺", "🌋", "🌙", "⭐", "☀️",
        "🌈", "❄️", "🔥", "💧", "💎", "🔑", "🔔", "🎁",
        "🎈", "📚", "✏️", "🧭", "⚓", "🧩", "🎲", "👑",
    ]

    /// Order-independent 4-emoji DTLS-SRTP verification code matching `deriveCallSafetyEmojis` on web & Android.
    public static func safetyEmojis(fingerprintA: String, fingerprintB: String) -> [String] {
        let pair = [
            fingerprintA.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
            fingerprintB.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
        ].sorted().joined(separator: "|")
        let digest = Array(SHA256.hash(data: Data(pair.utf8)))
        return (0..<4).map { i in safetyEmojiTable[Int(digest[i] & 63)] }
    }

    /// Extracts the `a=fingerprint:` attribute from an SDP string, or nil if absent.
    public static func extractSdpFingerprint(_ sdp: String?) -> String? {
        guard let sdp else { return nil }
        for line in sdp.split(whereSeparator: \.isNewline) {
            if line.hasPrefix("a=fingerprint:") {
                let val = line.dropFirst("a=fingerprint:".count).trimmingCharacters(in: .whitespacesAndNewlines)
                return val.isEmpty ? nil : val
            }
        }
        return nil
    }
}

// MARK: - ServerAPI Call Endpoints

extension ServerAPI {
    public func fetchIceServers() async throws -> [IceServerEntry] {
        struct Resp: Decodable { let iceServers: [IceServerEntry] }
        return try await json(Resp.self, "/calls/ice").iceServers
    }

    public func fetchActiveCalls() async throws -> [CallSession] {
        struct Resp: Decodable { let calls: [CallSession] }
        return try await json(Resp.self, "/calls/active").calls
    }

    public func fetchCallSession(_ callId: String) async throws -> CallSession {
        struct Resp: Decodable { let call: CallSession }
        return try await json(Resp.self, "/calls/\(Self.part(callId))").call
    }

    public func startCallSession(
        vaultId: String,
        kind: CallKind,
        peerId: String,
        invite: Bool = false,
        dropIn: Bool = false,
        roomName: String? = nil,
        waitingRoom: Bool = false,
        muted: Bool = false
    ) async throws -> CallSession {
        struct Body: Encodable {
            let vault_id: String
            let kind: String
            let peer_id: String
            let invite: Bool?
            let drop_in: Bool?
            let room_name: String?
            let waiting_room: Bool?
            let muted: Bool?
        }
        struct Resp: Decodable { let call: CallSession }
        return try await json(
            Resp.self,
            "/calls",
            method: "POST",
            body: Body(
                vault_id: vaultId,
                kind: kind.rawValue,
                peer_id: peerId,
                invite: invite ? true : nil,
                drop_in: dropIn ? true : nil,
                room_name: roomName,
                waiting_room: waitingRoom ? true : nil,
                muted: muted ? true : nil
            )
        ).call
    }

    public func createCallInvite(callId: String) async throws -> (inviteToken: String, call: CallSession) {
        struct Resp: Decodable { let inviteToken: String; let call: CallSession }
        let res = try await json(Resp.self, "/calls/\(Self.part(callId))/invite", method: "POST", body: [String: String]())
        return (res.inviteToken, res.call)
    }

    public func revokeCallInvite(callId: String) async throws -> CallSession {
        struct Resp: Decodable { let call: CallSession }
        return try await json(Resp.self, "/calls/\(Self.part(callId))/invite", method: "DELETE").call
    }

    public func updateCallSettings(callId: String, locked: Bool? = nil, waitingRoom: Bool? = nil) async throws -> CallSession {
        struct Body: Encodable { let locked: Bool?; let waiting_room: Bool? }
        struct Resp: Decodable { let call: CallSession }
        return try await json(
            Resp.self,
            "/calls/\(Self.part(callId))/settings",
            method: "PATCH",
            body: Body(locked: locked, waiting_room: waitingRoom)
        ).call
    }

    public func admitWaitingGuest(callId: String, peerId: String? = nil, all: Bool = false) async throws -> CallSession {
        struct Body: Encodable { let peer_id: String?; let all: Bool? }
        struct Resp: Decodable { let call: CallSession }
        return try await json(
            Resp.self,
            "/calls/\(Self.part(callId))/admit",
            method: "POST",
            body: Body(peer_id: all ? nil : peerId, all: all ? true : nil)
        ).call
    }

    public func denyWaitingGuest(callId: String, peerId: String) async throws -> CallSession {
        struct Body: Encodable { let peer_id: String }
        struct Resp: Decodable { let call: CallSession }
        return try await json(
            Resp.self,
            "/calls/\(Self.part(callId))/deny",
            method: "POST",
            body: Body(peer_id: peerId)
        ).call
    }

    public func muteCallParticipant(callId: String, peerId: String? = nil, all: Bool = false) async throws -> CallSession {
        struct Body: Encodable { let peer_id: String?; let all: Bool? }
        struct Resp: Decodable { let call: CallSession }
        return try await json(
            Resp.self,
            "/calls/\(Self.part(callId))/mute",
            method: "POST",
            body: Body(peer_id: all ? nil : peerId, all: all ? true : nil)
        ).call
    }

    public func setCallCoHost(callId: String, userId: String, coHost: Bool) async throws -> CallSession {
        struct Body: Encodable { let user_id: String; let co_host: Bool }
        struct Resp: Decodable { let call: CallSession }
        return try await json(
            Resp.self,
            "/calls/\(Self.part(callId))/cohost",
            method: "POST",
            body: Body(user_id: userId, co_host: coHost)
        ).call
    }

    public func kickCallParticipant(callId: String, peerId: String) async throws -> CallSession {
        struct Body: Encodable { let peer_id: String }
        struct Resp: Decodable { let call: CallSession }
        return try await json(Resp.self, "/calls/\(Self.part(callId))/kick", method: "POST", body: Body(peer_id: peerId)).call
    }

    public func registerCallPushToken(_ token: String) async throws {
        struct Body: Encodable { let platform: String; let token: String }
        _ = try await send("/calls/push-token", method: "POST", body: Body(platform: "ios_voip", token: token))
    }

    public func unregisterCallPushToken(_ token: String) async throws {
        struct Body: Encodable { let platform: String; let token: String }
        _ = try await send("/calls/push-token", method: "DELETE", body: Body(platform: "ios_voip", token: token))
    }

    public func joinCallSession(
        callId: String,
        peerId: String,
        video: Bool? = nil,
        muted: Bool? = nil
    ) async throws -> CallSession {
        struct Body: Encodable { let peer_id: String; let video: Bool?; let muted: Bool? }
        struct Resp: Decodable { let call: CallSession }
        return try await json(
            Resp.self,
            "/calls/\(Self.part(callId))/join",
            method: "POST",
            body: Body(peer_id: peerId, video: video, muted: muted)
        ).call
    }

    public func declineCallSession(callId: String, peerId: String) async throws -> CallSession {
        struct Body: Encodable { let peer_id: String }
        struct Resp: Decodable { let call: CallSession }
        return try await json(Resp.self, "/calls/\(Self.part(callId))/decline", method: "POST", body: Body(peer_id: peerId)).call
    }

    public func leaveCallSession(callId: String, peerId: String) async throws -> CallSession {
        struct Body: Encodable { let peer_id: String }
        struct Resp: Decodable { let call: CallSession }
        return try await json(Resp.self, "/calls/\(Self.part(callId))/leave", method: "POST", body: Body(peer_id: peerId)).call
    }

    public func updateCallMediaState(
        callId: String,
        peerId: String,
        muted: Bool? = nil,
        deafened: Bool? = nil,
        video: Bool? = nil,
        screen: Bool? = nil
    ) async throws {
        struct Body: Encodable {
            let peer_id: String
            let muted: Bool?
            let deafened: Bool?
            let video: Bool?
            let screen: Bool?
        }
        _ = try await send(
            "/calls/\(Self.part(callId))/state",
            method: "POST",
            body: Body(peer_id: peerId, muted: muted, deafened: deafened, video: video, screen: screen)
        )
    }

    @discardableResult
    public func postCallSignal(
        callId: String,
        fromPeer: String,
        toPeer: String? = nil,
        kind: CallSignalKind,
        payload: JSONValue
    ) async throws -> Int {
        struct Body: Encodable {
            let from_peer: String
            let to_peer: String?
            let kind: String
            let payload: JSONValue
        }
        struct Resp: Decodable { let id: Int }
        return try await json(
            Resp.self,
            "/calls/\(Self.part(callId))/signal",
            method: "POST",
            body: Body(from_peer: fromPeer, to_peer: toPeer, kind: kind.rawValue, payload: payload)
        ).id
    }

    public func transcribeCallChunk(callId: String, wav: Data, lang: String? = nil) async throws -> CallTranscribeResult {
        let qs = (lang?.isEmpty == false) ? "?lang=\(Self.part(lang!))" : ""
        let (data, status) = try await send("/calls/\(Self.part(callId))/transcribe\(qs)", method: "POST", raw: wav, type: "audio/wav")
        guard (200..<300).contains(status) else { throw APIError.status(status) }
        return try JSONDecoder().decode(CallTranscribeResult.self, from: data)
    }

    public func translateCallCaption(
        callId: String,
        text: String,
        to: String,
        from: String? = nil
    ) async throws -> CallTranslateResult {
        struct Body: Encodable { let text: String; let to: String; let from: String? }
        return try await json(
            CallTranslateResult.self,
            "/calls/\(Self.part(callId))/translate",
            method: "POST",
            body: Body(text: text, to: to, from: from)
        )
    }

    // MARK: Public Guest Call Endpoints (`/api/public/calls/:token/*`)

    public func fetchPublicCall(token: String) async throws -> (call: PublicCallSession, iceServers: [IceServerEntry]) {
        struct Resp: Decodable { let call: PublicCallSession; let iceServers: [IceServerEntry] }
        let res = try await json(Resp.self, "/public/calls/\(Self.part(token))", authenticated: false)
        return (res.call, res.iceServers)
    }

    public func joinPublicCall(
        token: String,
        name: String,
        peerId: String,
        video: Bool = false,
        muted: Bool = false
    ) async throws -> PublicCallSession {
        struct Body: Encodable { let name: String; let peer_id: String; let video: Bool; let muted: Bool }
        struct Resp: Decodable { let call: PublicCallSession }
        return try await json(
            Resp.self,
            "/public/calls/\(Self.part(token))/join",
            method: "POST",
            body: Body(name: name, peer_id: peerId, video: video, muted: muted),
            authenticated: false
        ).call
    }

    public func leavePublicCall(token: String, peerId: String) async throws -> PublicCallSession {
        struct Body: Encodable { let peer_id: String }
        struct Resp: Decodable { let call: PublicCallSession }
        return try await json(
            Resp.self,
            "/public/calls/\(Self.part(token))/leave",
            method: "POST",
            body: Body(peer_id: peerId),
            authenticated: false
        ).call
    }

    public func updatePublicCallState(
        token: String,
        peerId: String,
        muted: Bool? = nil,
        deafened: Bool? = nil,
        video: Bool? = nil,
        screen: Bool? = nil
    ) async throws {
        struct Body: Encodable {
            let peer_id: String
            let muted: Bool?
            let deafened: Bool?
            let video: Bool?
            let screen: Bool?
        }
        _ = try await send(
            "/public/calls/\(Self.part(token))/state",
            method: "POST",
            body: Body(peer_id: peerId, muted: muted, deafened: deafened, video: video, screen: screen),
            authenticated: false
        )
    }

    @discardableResult
    public func postPublicCallSignal(
        token: String,
        fromPeer: String,
        toPeer: String? = nil,
        kind: CallSignalKind,
        payload: JSONValue
    ) async throws -> Int {
        struct Body: Encodable {
            let from_peer: String
            let to_peer: String?
            let kind: String
            let payload: JSONValue
        }
        struct Resp: Decodable { let id: Int }
        return try await json(
            Resp.self,
            "/public/calls/\(Self.part(token))/signal",
            method: "POST",
            body: Body(from_peer: fromPeer, to_peer: toPeer, kind: kind.rawValue, payload: payload),
            authenticated: false
        ).id
    }

    public func transcribePublicCallChunk(
        token: String,
        peerId: String,
        wav: Data,
        lang: String? = nil
    ) async throws -> CallTranscribeResult {
        var qs = "peer=\(Self.part(peerId))"
        if let lang, !lang.isEmpty { qs += "&lang=\(Self.part(lang))" }
        let (data, status) = try await send(
            "/public/calls/\(Self.part(token))/transcribe?\(qs)",
            method: "POST",
            raw: wav,
            type: "audio/wav",
            authenticated: false
        )
        guard (200..<300).contains(status) else { throw APIError.status(status) }
        return try JSONDecoder().decode(CallTranscribeResult.self, from: data)
    }

    public func translatePublicCallCaption(
        token: String,
        peerId: String,
        text: String,
        to: String,
        from: String? = nil
    ) async throws -> CallTranslateResult {
        struct Body: Encodable { let peer_id: String; let text: String; let to: String; let from: String? }
        return try await json(
            CallTranslateResult.self,
            "/public/calls/\(Self.part(token))/translate",
            method: "POST",
            body: Body(peer_id: peerId, text: text, to: to, from: from),
            authenticated: false
        )
    }
}

// MARK: - Reconnecting Call SSE Stream

/// Incremental Server-Sent Events line parser that preserves blank-line frame boundaries.
public struct SSEFrameParser: Sendable {
    private var currentEvent = ""
    private var dataLines: [String] = []

    public init() {}

    /// Feeds one line (without trailing `\r`/`\n`). Returns a completed `(event, data)` frame on a blank line.
    public mutating func feed(_ line: String) -> (event: String, data: String)? {
        if line.isEmpty {
            return flush()
        }
        if line.hasPrefix(":") { return nil }
        if line.hasPrefix("event:") {
            currentEvent = line.dropFirst(6).trimmingCharacters(in: .whitespaces)
        } else if line.hasPrefix("data:") {
            let d = line.dropFirst(5)
            dataLines.append(d.hasPrefix(" ") ? String(d.dropFirst()) : String(d))
        }
        return nil
    }

    /// Flushes any trailing buffered frame at EOF.
    public mutating func flush() -> (event: String, data: String)? {
        guard !dataLines.isEmpty else {
            currentEvent = ""
            return nil
        }
        let frame = (event: currentEvent, data: dataLines.joined(separator: "\n"))
        currentEvent = ""
        dataLines = []
        return frame
    }
}

/// SSE reconnect timing: first retry, retry ceiling, and the quick reconnect after a stream that delivered events.
private let sseInitialBackoffMs: UInt64 = 400
private let sseMaxBackoffMs: UInt64 = 5_000
private let sseReconnectAfterEventMs: UInt64 = 120

/// Reconnecting SSE stream for one active call (supports both authenticated `/api/calls/:id/events`
/// and public guest `/api/public/calls/:token/events` endpoints).
public actor CallEventStream<State: Decodable & Sendable> {
    private let buildRequest: @Sendable (Int) -> URLRequest?
    private let isEnded: @Sendable (State) -> Bool
    private let onState: @Sendable (State) async -> Void
    private let onSignal: @Sendable (CallSignalEvent) async -> Void
    private let onFatalClose: (@Sendable (Int) async -> Void)?
    private let session: URLSession

    private var task: Task<Void, Never>?
    private var stopped = false
    private var lastSignalId = 0

    public init(
        buildRequest: @escaping @Sendable (Int) -> URLRequest?,
        isEnded: @escaping @Sendable (State) -> Bool,
        onState: @escaping @Sendable (State) async -> Void,
        onSignal: @escaping @Sendable (CallSignalEvent) async -> Void,
        onFatalClose: (@Sendable (Int) async -> Void)? = nil,
        session: URLSession = .shared
    ) {
        self.buildRequest = buildRequest
        self.isEnded = isEnded
        self.onState = onState
        self.onSignal = onSignal
        self.onFatalClose = onFatalClose
        self.session = session
    }

    public func start() {
        stopped = false
        task?.cancel()
        task = Task { [weak self] in
            await self?.runLoop()
        }
    }

    public func stop() {
        stopped = true
        task?.cancel()
        task = nil
    }

    /// Immediately cycles the SSE socket after a Wi-Fi ↔ 5G switch without waiting for timeout.
    public func reconnectNow() {
        guard !stopped else { return }
        task?.cancel()
        task = Task { [weak self] in
            await self?.runLoop()
        }
    }

    private func runLoop() async {
        var backoffMs = sseInitialBackoffMs
        while !stopped && !Task.isCancelled {
            guard let req = buildRequest(lastSignalId) else { break }
            var gotDone = false
            do {
                let (bytes, response) = try await session.bytes(for: req)
                if let http = response as? HTTPURLResponse, http.statusCode != 200 {
                    if http.statusCode == 401 || http.statusCode == 403 || http.statusCode == 404 || http.statusCode == 410 {
                        stopped = true
                        await onFatalClose?(http.statusCode)
                        break
                    }
                    throw APIError.status(http.statusCode)
                }
                // Parse raw bytes rather than `bytes.lines`, because `AsyncLineSequence` silently skips blank lines
                // which SSE relies on as event frame terminators.
                var lineBuffer: [UInt8] = []
                var parser = SSEFrameParser()
                for try await byte in bytes {
                    if stopped || Task.isCancelled { break }
                    if byte == 0x0A { // '\n'
                        if lineBuffer.last == 0x0D { lineBuffer.removeLast() }
                        let line = String(decoding: lineBuffer, as: UTF8.self)
                        lineBuffer.removeAll(keepingCapacity: true)
                        if let frame = parser.feed(line) {
                            if frame.event == "done" {
                                gotDone = true
                                backoffMs = sseInitialBackoffMs
                            } else if await dispatch(event: frame.event, data: frame.data) {
                                stopped = true
                                break
                            }
                        }
                    } else {
                        lineBuffer.append(byte)
                    }
                }
                // A stream that ends without a trailing blank line still delivers its last frame.
                if !stopped {
                    if !lineBuffer.isEmpty {
                        if lineBuffer.last == 0x0D { lineBuffer.removeLast() }
                        _ = parser.feed(String(decoding: lineBuffer, as: UTF8.self))
                    }
                    if let frame = parser.flush() {
                        if frame.event == "done" {
                            gotDone = true
                            backoffMs = sseInitialBackoffMs
                        } else if await dispatch(event: frame.event, data: frame.data) {
                            stopped = true
                        }
                    }
                }
            } catch {
                // Reconnect with backoff below.
            }
            if stopped || Task.isCancelled { break }
            let delay = gotDone ? sseReconnectAfterEventMs : backoffMs
            if !gotDone { backoffMs = min(backoffMs * 2, sseMaxBackoffMs) }
            try? await Task.sleep(for: .milliseconds(delay))
        }
    }

    private func dispatch(event: String, data: String) async -> Bool {
        guard let raw = data.data(using: .utf8) else { return false }
        if event == "state" {
            if let state = try? JSONDecoder().decode(State.self, from: raw) {
                await onState(state)
                return isEnded(state)
            }
        } else if event == "signal" {
            if let sig = try? JSONDecoder().decode(CallSignalEvent.self, from: raw) {
                if sig.id > lastSignalId { lastSignalId = sig.id }
                await onSignal(sig)
            }
        }
        return false
    }
}

extension CallEventStream where State == CallSession {
    public static func forMember(
        site: URL,
        token: String,
        callId: String,
        peerId: String,
        onState: @escaping @Sendable (CallSession) async -> Void,
        onSignal: @escaping @Sendable (CallSignalEvent) async -> Void,
        onFatalClose: (@Sendable (Int) async -> Void)? = nil,
        session: URLSession = .shared
    ) -> CallEventStream<CallSession> {
        let base = site.absoluteString.trimmingCharacters(in: ["/"])
        let encodedCall = callId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? callId
        let encodedPeer = peerId.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? peerId
        return CallEventStream<CallSession>(
            buildRequest: { after in
                guard let url = URL(string: "\(base)/api/calls/\(encodedCall)/events?peer=\(encodedPeer)&after=\(after)") else { return nil }
                var req = URLRequest(url: url)
                req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
                req.setValue("text/event-stream", forHTTPHeaderField: "Accept")
                req.timeoutInterval = 35
                return req
            },
            isEnded: { $0.state == .ended },
            onState: onState,
            onSignal: onSignal,
            onFatalClose: onFatalClose,
            session: session
        )
    }
}

extension CallEventStream where State == PublicCallSession {
    public static func forGuest(
        site: URL,
        inviteToken: String,
        peerId: String,
        onState: @escaping @Sendable (PublicCallSession) async -> Void,
        onSignal: @escaping @Sendable (CallSignalEvent) async -> Void,
        onFatalClose: (@Sendable (Int) async -> Void)? = nil,
        session: URLSession = .shared
    ) -> CallEventStream<PublicCallSession> {
        let base = site.absoluteString.trimmingCharacters(in: ["/"])
        let encodedTok = inviteToken.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? inviteToken
        let encodedPeer = peerId.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? peerId
        return CallEventStream<PublicCallSession>(
            buildRequest: { after in
                guard let url = URL(string: "\(base)/api/public/calls/\(encodedTok)/events?peer=\(encodedPeer)&after=\(after)") else { return nil }
                var req = URLRequest(url: url)
                req.setValue("text/event-stream", forHTTPHeaderField: "Accept")
                req.timeoutInterval = 35
                return req
            },
            isEnded: { $0.state == .ended },
            onState: onState,
            onSignal: onSignal,
            onFatalClose: onFatalClose,
            session: session
        )
    }
}
