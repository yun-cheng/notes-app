import Foundation
@testable import NotesKit
import XCTest

final class CallsTests: XCTestCase {
    func testCallInfoRoundTripAndCardPayload() {
        let info = CallInfo(
            kind: .video,
            group: true,
            outcome: .answered,
            duration: 185,
            callId: "call-abc",
            participants: ["Alice", "Bob", ""]
        )
        let decoded = CallInfo(info.json)
        XCTAssertEqual(decoded?.kind, .video)
        XCTAssertEqual(decoded?.group, true)
        XCTAssertEqual(decoded?.outcome, .answered)
        XCTAssertEqual(decoded?.duration, 185)
        XCTAssertEqual(decoded?.callId, "call-abc")
        XCTAssertEqual(decoded?.participants, ["Alice", "Bob"])

        var card = Card(id: Calls.cardId(for: "call-abc"), vaultId: "v1", updatedAt: 1_000, deleted: false, seq: 0, payload: [
            "id": .string(Calls.cardId(for: "call-abc")),
            "type": "note",
            "title": "",
            "content": Doc.empty,
            "vaultId": "v1",
            "createdAt": .int(1_000),
            "updatedAt": .int(1_000),
        ])
        card.call = info
        XCTAssertEqual(card.call, info)
    }

    func testFormattingAndPresentationCopy() {
        XCTAssertEqual(Calls.formatDuration(42), "42 s")
        XCTAssertEqual(Calls.formatDuration(195), "3 min 15 s")
        XCTAssertEqual(Calls.formatDuration(3600 + 240), "1 h 4 min")
        XCTAssertEqual(Calls.formatTimer(42), "00:42")
        XCTAssertEqual(Calls.formatTimer(3849), "1:04:09")

        let missed = CallInfo(kind: .voice, outcome: .missed)
        let pIn = Calls.presentation(call: missed, outgoing: false)
        XCTAssertEqual(pIn.title, "Missed voice call")
        XCTAssertEqual(pIn.subtitle, "Tap to call back")
        XCTAssertTrue(pIn.missed)

        let pOut = Calls.presentation(call: missed, outgoing: true)
        XCTAssertEqual(pOut.title, "Unanswered voice call")
        XCTAssertFalse(pOut.missed)

        let group = CallInfo(kind: .video, group: true, outcome: .answered, duration: 120, participants: ["A", "B", "C"])
        let pGroup = Calls.presentation(call: group, outgoing: true)
        XCTAssertEqual(pGroup.title, "Group video call")
        XCTAssertEqual(pGroup.subtitle, "2 min · 3 people")
    }

    func testSafetyEmojisAreOrderIndependentAndDeterministic() {
        let fpA = "sha-256 AA:BB:CC:DD"
        let fpB = "sha-256 11:22:33:44"
        let e1 = Calls.safetyEmojis(fingerprintA: fpA, fingerprintB: fpB)
        let e2 = Calls.safetyEmojis(fingerprintA: fpB, fingerprintB: fpA)
        XCTAssertEqual(e1.count, 4)
        XCTAssertEqual(e1, e2)

        let sdp = "v=0\r\na=fingerprint:sha-256 AA:BB:CC\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n"
        XCTAssertEqual(Calls.extractSdpFingerprint(sdp), "sha-256 AA:BB:CC")
    }

    func testCallDeepLinkAndRedaction() {
        let u1 = URL(string: "https://notes.example/call/tok_abc12345")!
        XCTAssertEqual(Aliases.parseDeepLink(u1), .callInvite(token: "tok_abc12345"))

        let u2 = URL(string: "notesapp://call/tok_xyz98765")!
        XCTAssertEqual(Aliases.parseDeepLink(u2), .callInvite(token: "tok_xyz98765"))

        XCTAssertEqual(
            Trail.plainWords("Opened https://notes.example/call/secretToken12345"),
            "Opened https://notes.example/call/…"
        )
    }

    func testIceServerEntryDecodesSingleAndArrayUrls() throws {
        let single = Data(#"{"urls":"stun:stun.cloudflare.com:3478"}"#.utf8)
        let multi = Data(#"{"urls":["turn:a.example","turns:b.example"],"username":"u","credential":"p"}"#.utf8)
        let s = try JSONDecoder().decode(IceServerEntry.self, from: single)
        let m = try JSONDecoder().decode(IceServerEntry.self, from: multi)
        XCTAssertEqual(s.urls, ["stun:stun.cloudflare.com:3478"])
        XCTAssertEqual(m.urls, ["turn:a.example", "turns:b.example"])
        XCTAssertEqual(m.username, "u")
        XCTAssertEqual(m.credential, "p")
    }

    func testTelegramImportProducesStructuredCallInfo() {
        let chat = TelegramImport.Chat(
            id: "100",
            name: "Alice",
            type: "personal_chat",
            messages: [[
                "id": .int(5),
                "type": "service",
                "action": "phone_call",
                "date_unixtime": .int(1_700_000_000),
                "actor": "Alice",
                "actor_id": "user9",
                "duration_seconds": .int(95),
            ]]
        )
        let parsed = TelegramImport.messages(from: chat, me: "user1", account: CardAuthor(id: "me", name: "Me"))
        XCTAssertEqual(parsed.count, 1)
        XCTAssertFalse(parsed[0].service)
        XCTAssertEqual(parsed[0].call?.kind, .voice)
        XCTAssertEqual(parsed[0].call?.outcome, .answered)
        XCTAssertEqual(parsed[0].call?.duration, 95)
    }

    func testRedactTokensAndTrailPlainRequest() {
        XCTAssertEqual(
            Calls.redactCallTokens(in: "GET /api/public/calls/secret123/events"),
            "GET /api/public/calls/…/events"
        )
        XCTAssertEqual(
            Calls.redactCallTokens(in: "Open https://notes.example/call/secret123 now"),
            "Open https://notes.example/call/… now"
        )
        XCTAssertFalse(
            Trail.plainRequest("GET /api/public/calls/superSecretToken/events").contains("superSecretToken")
        )
        XCTAssertFalse(
            Trail.plainRequest("POST /api/join/inviteSecret999").contains("inviteSecret999")
        )
        XCTAssertFalse(
            Trail.plainRequest("DELETE /api/vaults/v1/invite-links/linkTok42").contains("linkTok42")
        )
    }

    func testSSEFrameParserDispatchesOnBlankLinesAndComments() {
        var parser = SSEFrameParser()
        XCTAssertNil(parser.feed(": keepalive"))
        XCTAssertNil(parser.feed("event: state"))
        XCTAssertNil(parser.feed("data: {\"id\":\"c1\"}"))
        let first = parser.feed("")
        XCTAssertEqual(first?.event, "state")
        XCTAssertEqual(first?.data, #"{"id":"c1"}"#)

        XCTAssertNil(parser.feed("event: signal"))
        XCTAssertNil(parser.feed("data: line1"))
        XCTAssertNil(parser.feed("data: line2"))
        let second = parser.flush()
        XCTAssertEqual(second?.event, "signal")
        XCTAssertEqual(second?.data, "line1\nline2")
    }

    func testHostControlsAndWaitingRoomDecoding() throws {
        let raw = Data(#"""
        {
          "id": "call-mod",
          "vaultId": "v1",
          "vaultName": "Team",
          "kind": "video",
          "mode": "group",
          "createdBy": "u1",
          "creatorName": "Alice",
          "state": "active",
          "createdAt": 1000,
          "locked": true,
          "waitingRoom": true,
          "coHosts": ["u2"],
          "participants": [
            {"userId":"u1","peerId":"p1","name":"Alice","state":"joined","muted":false,"video":true,"screen":false,"joinedAt":1000,"lastSeen":1000},
            {"userId":"guest:g1","peerId":"g1","name":"Eve","isGuest":true,"state":"waiting","muted":false,"video":false,"screen":false,"joinedAt":1005,"lastSeen":1005}
          ]
        }
        """#.utf8)
        let session = try JSONDecoder().decode(CallSession.self, from: raw)
        XCTAssertEqual(session.locked, true)
        XCTAssertEqual(session.waitingRoom, true)
        XCTAssertEqual(session.coHosts, ["u2"])
        XCTAssertEqual(session.joinedParticipants.map(\.peerId), ["p1"])
        XCTAssertEqual(session.waitingParticipants.map(\.peerId), ["g1"])

        let pubRaw = Data(#"""
        {
          "id": "call-mod",
          "kind": "video",
          "mode": "group",
          "hostName": "Alice",
          "state": "active",
          "createdAt": 1000,
          "locked": true,
          "waitingRoom": true,
          "joinedCount": 2,
          "participants": []
        }
        """#.utf8)
        let pub = try JSONDecoder().decode(PublicCallSession.self, from: pubRaw)
        XCTAssertEqual(pub.locked, true)
        XCTAssertEqual(pub.waitingRoom, true)
        XCTAssertEqual(pub.joinedCount, 2)
    }
}
