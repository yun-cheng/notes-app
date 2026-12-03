import Foundation

/// Live message delivery via Server-Sent Events (`/api/sync/events`).
/// Runs while the app is active in the foreground, triggering an immediate sync whenever another member writes
/// a card or posts a comment, with gentle backoff when offline or while the sync it starts keeps failing.
/// `onSync` says whether the sync worked.
public actor LiveSync {
    private let site: URL
    private let token: String
    private let getCursor: @Sendable () async -> Int64
    private let onSync: @Sendable () async -> Bool
    private var task: Task<Void, Never>?
    private var lastComments: Int64 = 0

    public init(
        site: URL,
        token: String,
        getCursor: @escaping @Sendable () async -> Int64,
        onSync: @escaping @Sendable () async -> Bool
    ) {
        self.site = site
        self.token = token
        self.getCursor = getCursor
        self.onSync = onSync
    }

    public func start() {
        guard task == nil else { return }
        task = Task { await self.loop() }
    }

    public func stop() {
        task?.cancel()
        task = nil
    }

    private func loop() async {
        var backoffMs: UInt64 = 1_000
        var failedSyncMs: UInt64 = 1_000
        let config = URLSessionConfiguration.default
        config.timeoutIntervalForRequest = 35
        config.timeoutIntervalForResource = 40
        let session = URLSession(configuration: config)
        defer { session.invalidateAndCancel() }

        while !Task.isCancelled {
            let since = await getCursor()
            var components = URLComponents(url: site.appending(path: "api/sync/events"), resolvingAgainstBaseURL: false)
            var query = [URLQueryItem(name: "since", value: String(since))]
            if lastComments > 0 { query.append(URLQueryItem(name: "commentsSince", value: String(lastComments))) }
            components?.queryItems = query
            guard let url = components?.url else { return }

            var request = URLRequest(url: url)
            request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
            request.setValue("text/event-stream", forHTTPHeaderField: "Accept")

            var gotHello = false
            var shouldSync = false
            do {
                let (bytes, response) = try await session.bytes(for: request)
                guard let http = response as? HTTPURLResponse else {
                    try? await Task.sleep(for: .milliseconds(backoffMs))
                    backoffMs = min(backoffMs * 2, 15_000)
                    continue
                }
                if http.statusCode == 401 {
                    _ = await onSync()
                    return
                }
                guard http.statusCode == 200 else {
                    try? await Task.sleep(for: .milliseconds(backoffMs))
                    backoffMs = min(backoffMs * 2, 15_000)
                    continue
                }
                var currentEvent = ""
                for try await line in bytes.lines {
                    if Task.isCancelled { break }
                    if line.hasPrefix("event:") {
                        currentEvent = line.dropFirst(6).trimmingCharacters(in: .whitespaces)
                    } else if line.hasPrefix("data:") {
                        let raw = line.dropFirst(5).trimmingCharacters(in: .whitespaces)
                        if let data = raw.data(using: .utf8),
                           let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                           let comments = (json["comments"] as? NSNumber)?.int64Value,
                           comments > lastComments {
                            lastComments = comments
                        }
                        if currentEvent == "hello" {
                            gotHello = true
                            backoffMs = 1_000
                        } else if currentEvent == "sync" {
                            shouldSync = true
                            backoffMs = 1_000
                            break
                        }
                    }
                }
            } catch {
                if Task.isCancelled { break }
            }

            if Task.isCancelled { break }
            if shouldSync {
                // A sync that fails leaves the cursor behind, so the server would say there's news again straight away.
                if await onSync() {
                    failedSyncMs = 1_000
                    try? await Task.sleep(for: .milliseconds(150))
                } else {
                    try? await Task.sleep(for: .milliseconds(failedSyncMs))
                    failedSyncMs = min(failedSyncMs * 2, 30_000)
                }
            } else if gotHello {
                try? await Task.sleep(for: .milliseconds(250))
            } else {
                try? await Task.sleep(for: .milliseconds(backoffMs))
                backoffMs = min(backoffMs * 2, 15_000)
            }
        }
    }
}
