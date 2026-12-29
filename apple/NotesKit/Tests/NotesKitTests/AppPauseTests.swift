import Foundation
import Testing
@testable import NotesKit

/// Answers every request as `answer` says, and keeps the last one asked.
private final class PausedServer: URLProtocol, @unchecked Sendable {
    nonisolated(unsafe) static var paused: String?
    nonisolated(unsafe) static var status = 200
    nonisolated(unsafe) static var version: String?

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func stopLoading() {}
    override func startLoading() {
        Self.version = request.value(forHTTPHeaderField: "X-App-Version")
        let headers = Self.paused.map { ["X-App-Paused": $0] } ?? [:]
        client?.urlProtocol(self, didReceive: HTTPURLResponse(url: request.url!, statusCode: Self.status, httpVersion: nil, headerFields: headers)!, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data(#"{"results":[]}"#.utf8))
        client?.urlProtocolDidFinishLoading(self)
    }
}

@MainActor @Suite(.serialized)
struct AppPauseTests {
    @Test func saysItsVersionAndHearsThatItIsPaused() async throws {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [PausedServer.self]
        let api = ServerAPI(site: URL(string: "https://x.test")!, token: "t", session: URLSession(configuration: config))

        (PausedServer.status, PausedServer.paused) = (503, "It%20posted%20old%20photos.")
        // A refusal the sync engine keeps the changes for, never one it drops them for (400 to 499).
        await #expect(throws: APIError.status(503)) { try await api.push([]) }
        #expect(PausedServer.version == AppPause.app)
        #expect(AppPause.shared.words?.contains("It posted old photos. What you write is safe") == true)

        (PausedServer.status, PausedServer.paused) = (200, "1")
        _ = try await api.push([])
        #expect(AppPause.shared.words?.contains("because of a problem. What") == true)

        PausedServer.paused = nil
        _ = try await api.push([])
        #expect(AppPause.shared.words == nil)
    }
}
