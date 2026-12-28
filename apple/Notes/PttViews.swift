import Darwin
import Foundation
import ImageIO
import NotesKit
import SwiftUI

private enum PttPalette {
    static let badgeBg = Theme.color(0x1B3B6F, 0x388BFD).opacity(0.16)
    static let badgeFg = Theme.color(0x153B73, 0x79C0FF)
    static let boomBg = Theme.color(0xE53935, 0xEF4444).opacity(0.18)
    static let boomFg = Theme.color(0xC62828, 0xFF6B6B)
    static let hotBg = Theme.color(0xF59E0B, 0xF59E0B).opacity(0.18)
    static let hotFg = Theme.color(0xB45309, 0xFBBF24)
    static let warmBg = Theme.color(0x10B981, 0x10B981).opacity(0.16)
    static let warmFg = Theme.color(0x047857, 0x34D399)
    static let booBg = Theme.color(0x64748B, 0x64748B).opacity(0.16)
    static let booFg = Theme.color(0x475569, 0x94A3B8)
    static let userFg = Theme.color(0x92400E, 0xFCD34D)
}

struct PttPushBadgeView: View {
    let label: String?
    let score: Int?

    private var displayText: String {
        let trimmed = (label ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmed.isEmpty { return trimmed }
        if let score, score != 0 { return PttFeeds.formatPushLabel(score) }
        return ""
    }

    private var toneColors: (Color, Color) {
        switch PttFeeds.pushTone(label: displayText, score: score) {
        case .boom: (PttPalette.boomBg, PttPalette.boomFg)
        case .hot: (PttPalette.hotBg, PttPalette.hotFg)
        case .warm: (PttPalette.warmBg, PttPalette.warmFg)
        case .boo: (PttPalette.booBg, PttPalette.booFg)
        case .neutral: (Theme.sunken, Theme.muted)
        }
    }

    var body: some View {
        let text = displayText
        if !text.isEmpty {
            let colors = toneColors
            Text(text)
                .font(.system(size: 11, weight: .bold).monospacedDigit())
                .foregroundStyle(colors.1)
                .padding(.horizontal, 6)
                .padding(.vertical, 1)
                .background(colors.0, in: Capsule())
        }
    }
}

/// Feed attribution bar (platform pill, PTT board + push score, author/source, and Open ↗ link).
struct FeedSourceHeaderView: View {
    let feed: CardFeedSource

    private var isPtt: Bool { feed.platform.lowercased() == "ptt" }
    private var who: String? {
        if let a = feed.author, !a.isEmpty { return a }
        if let s = feed.source, !s.isEmpty { return s }
        return nil
    }
    private var secondary: String? {
        guard let a = feed.author, !a.isEmpty, let s = feed.source, !s.isEmpty, s != a else { return nil }
        return s
    }

    var body: some View {
        FlowLayout(spacing: 6, fits: true) {
            Text(feed.platformLabel)
                .font(.system(size: 11, weight: .semibold))
                .foregroundStyle(isPtt ? PttPalette.badgeFg : Theme.text)
                .padding(.horizontal, 7)
                .padding(.vertical, 1)
                .background(isPtt ? PttPalette.badgeBg : Theme.sunken, in: Capsule())
                .overlay(Capsule().strokeBorder(Theme.line, lineWidth: 1))

            if isPtt, let board = feed.pttBoard, !board.isEmpty {
                Text(board)
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundStyle(Theme.text)
                    .padding(.horizontal, 6)
                    .padding(.vertical, 1)
                    .background(Theme.sunken, in: Capsule())
                    .overlay(Capsule().strokeBorder(Theme.line, lineWidth: 1))
            }

            if isPtt {
                PttPushBadgeView(label: feed.pttPushLabel, score: feed.pttPushScore)
            }

            if let who {
                Text(who)
                    .font(.system(size: 12, weight: .semibold))
                    .foregroundStyle(Theme.text)
                    .lineLimit(1)
            }

            if let secondary {
                Text("· \(secondary)")
                    .font(.system(size: 11.5))
                    .foregroundStyle(Theme.muted)
                    .lineLimit(1)
            }

            if let url = PttFeeds.safeHttpURL(feed.url) {
                Link("Open ↗", destination: url)
                    .font(.system(size: 11.5, weight: .medium))
                    .foregroundStyle(Theme.accent)
            }
        }
    }
}

/// Expandable inline PTT comments toggle inside a stream bubble.
struct PttBubbleCommentsToggle: View {
    let card: Card
    @State private var open = false

    private var buttonLabel: String {
        if open { return "Hide comments" }
        if let count = card.feed?.pttCommentCount, count > 0 { return "Comments (\(count))" }
        return "Show comments"
    }

    var body: some View {
        if card.feed?.isPttArticle == true && !card.deleted && card.seq > 0 {
            VStack(alignment: .leading, spacing: 6) {
                Button {
                    open.toggle()
                } label: {
                    Text(buttonLabel)
                        .font(.system(size: 12, weight: .medium))
                        .foregroundStyle(open ? Theme.accent : Theme.text)
                        .padding(.horizontal, 9)
                        .padding(.vertical, 3)
                        .background(Theme.sunken, in: Capsule())
                        .overlay(Capsule().strokeBorder(open ? Theme.accent : Theme.line, lineWidth: 1))
                }
                .buttonStyle(.plain)

                if open {
                    PttCommentsView(card: card, compact: true)
                }
            }
            .padding(.top, 4)
        }
    }
}

private enum FeedBusyAction: Equatable {
    case sync, remove
}

/// Related posts: the `Re:` and `Fw:` ones of a PTT post, in the same space and board.
struct PttSeriesView: View {
    @Environment(AppModel.self) private var model
    @Environment(WindowState.self) private var window
    let card: Card
    @State private var open = false

    private var siblings: [Card] {
        guard let feed = card.feed, feed.platform.lowercased() == "ptt",
              let key = PttFeeds.normalizeSeriesKey(board: feed.pttBoard, title: card.title) else {
            return []
        }
        return model.index.byId.values
            .filter {
                !$0.deleted &&
                $0.type != .tag &&
                $0.vaultId == card.vaultId &&
                $0.feed?.platform.lowercased() == "ptt" &&
                PttFeeds.normalizeSeriesKey(board: $0.feed?.pttBoard, title: $0.title) == key
            }
            .sorted { a, b in
                if a.createdAt != b.createdAt { return a.createdAt < b.createdAt }
                return a.id < b.id
            }
    }

    var body: some View {
        let items = siblings
        if items.count >= 2 {
            let currentIdx = items.firstIndex(where: { $0.id == card.id }) ?? 0
            VStack(alignment: .leading, spacing: 6) {
                Button {
                    open.toggle()
                } label: {
                    Text("Related posts (\(currentIdx + 1)/\(items.count)) \(open ? "▴" : "▾")")
                        .font(.system(size: 12.5, weight: .medium))
                        .foregroundStyle(open ? Theme.accent : Theme.text)
                        .padding(.horizontal, 10)
                        .padding(.vertical, 4)
                        .background(Theme.sunken, in: Capsule())
                        .overlay(Capsule().strokeBorder(open ? Theme.accent : Theme.line, lineWidth: 1))
                }
                .buttonStyle(.plain)

                if open {
                    VStack(alignment: .leading, spacing: 4) {
                        ForEach(Array(items.enumerated()), id: \.element.id) { idx, sib in
                            let isCurrent = sib.id == card.id
                            Button {
                                if !isCurrent { window.openEntry = sib.id }
                            } label: {
                                HStack(spacing: 6) {
                                    Text("\(idx + 1).")
                                        .font(.system(size: 11.5).monospacedDigit())
                                        .foregroundStyle(Theme.muted)
                                    PttPushBadgeView(label: sib.feed?.pttPushLabel, score: sib.feed?.pttPushScore)
                                    Text(sib.title.isEmpty ? "(Untitled)" : sib.title)
                                        .font(.system(size: 12.5, weight: isCurrent ? .semibold : .regular))
                                        .foregroundStyle(Theme.text)
                                        .lineLimit(1)
                                    Spacer(minLength: 4)
                                    if isCurrent {
                                        Text("Current")
                                            .font(.system(size: 10, weight: .bold))
                                            .foregroundStyle(Theme.accent)
                                    }
                                }
                                .padding(.horizontal, 8)
                                .padding(.vertical, 5)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .contentShape(Rectangle())
                                .background(
                                    isCurrent ? Theme.accentSoft : Color.clear,
                                    in: RoundedRectangle(cornerRadius: 7, style: .continuous)
                                )
                            }
                            .buttonStyle(.plain)
                        }
                    }
                    .padding(6)
                    .background(Theme.sunken, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                    .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(Theme.line, lineWidth: 1))
                }
            }
            .onChange(of: card.id) {
                open = false
            }
        }
    }
}

private enum PttThumbFetchOutcome: Sendable {
    case data(Data)
    case redirect(String)
    case failed
}

private final class PttThumbDownloadDelegate: NSObject, URLSessionDataDelegate, @unchecked Sendable {
    private let maxBytes: Int
    private let lock = NSLock()
    private var buffer = Data()
    private var redirectLocation: String?
    private var outcome: PttThumbFetchOutcome?
    private var continuation: CheckedContinuation<PttThumbFetchOutcome, Never>?
    private var task: URLSessionDataTask?

    init(maxBytes: Int) {
        self.maxBytes = maxBytes
    }

    func start(request: URLRequest, on session: URLSession) async -> PttThumbFetchOutcome {
        await withTaskCancellationHandler {
            await withCheckedContinuation { (cont: CheckedContinuation<PttThumbFetchOutcome, Never>) in
                let dataTask: URLSessionDataTask?
                lock.lock()
                if Task.isCancelled {
                    outcome = .failed
                    lock.unlock()
                    cont.resume(returning: .failed)
                    return
                }
                continuation = cont
                let created = session.dataTask(with: request)
                created.delegate = self
                task = created
                dataTask = created
                lock.unlock()
                dataTask?.resume()
            }
        } onCancel: {
            self.cancel()
        }
    }

    private func cancel() {
        let taskToCancel: URLSessionDataTask?
        let contToResume: CheckedContinuation<PttThumbFetchOutcome, Never>?
        lock.lock()
        taskToCancel = task
        task = nil
        if outcome == nil {
            outcome = .failed
        }
        buffer.removeAll(keepingCapacity: false)
        contToResume = continuation
        continuation = nil
        lock.unlock()
        taskToCancel?.cancel()
        contToResume?.resume(returning: .failed)
    }

    private func finish(_ result: PttThumbFetchOutcome) {
        let contToResume: CheckedContinuation<PttThumbFetchOutcome, Never>?
        lock.lock()
        if outcome == nil {
            outcome = result
        }
        let finalOutcome = outcome ?? .failed
        task = nil
        buffer.removeAll(keepingCapacity: false)
        contToResume = continuation
        continuation = nil
        lock.unlock()
        contToResume?.resume(returning: finalOutcome)
    }

    func urlSession(
        _ session: URLSession,
        task: URLSessionTask,
        willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest,
        completionHandler: @escaping @Sendable (URLRequest?) -> Void
    ) {
        let loc = response.value(forHTTPHeaderField: "Location")?.trimmingCharacters(in: .whitespacesAndNewlines)
        lock.lock()
        if let loc, !loc.isEmpty {
            redirectLocation = loc
        }
        lock.unlock()
        completionHandler(nil)
    }

    func urlSession(
        _ session: URLSession,
        dataTask: URLSessionDataTask,
        didReceive response: URLResponse,
        completionHandler: @escaping @Sendable (URLSession.ResponseDisposition) -> Void
    ) {
        guard let http = response as? HTTPURLResponse else {
            completionHandler(.cancel)
            return
        }
        if (300..<400).contains(http.statusCode) {
            let loc = http.value(forHTTPHeaderField: "Location")?.trimmingCharacters(in: .whitespacesAndNewlines)
            lock.lock()
            if redirectLocation == nil, let loc, !loc.isEmpty {
                redirectLocation = loc
            }
            lock.unlock()
            completionHandler(.cancel)
            return
        }
        guard (200..<300).contains(http.statusCode),
              http.url?.scheme?.lowercased() == "https" else {
            completionHandler(.cancel)
            return
        }
        if let mime = http.mimeType?.lowercased(), !mime.isEmpty, !mime.hasPrefix("image/") {
            completionHandler(.cancel)
            return
        }
        if http.expectedContentLength > Int64(maxBytes) {
            completionHandler(.cancel)
            return
        }
        if http.expectedContentLength > 0 {
            let expected = Int(min(http.expectedContentLength, Int64(maxBytes)))
            lock.lock()
            buffer.reserveCapacity(expected)
            lock.unlock()
        }
        completionHandler(.allow)
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        var exceeded = false
        lock.lock()
        if outcome != nil || buffer.count + data.count > maxBytes {
            buffer.removeAll(keepingCapacity: false)
            outcome = .failed
            exceeded = true
        } else {
            buffer.append(data)
        }
        lock.unlock()
        if exceeded {
            dataTask.cancel()
        }
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: (any Error)?) {
        let loc: String?
        let alreadySet: PttThumbFetchOutcome?
        let collected: Data
        lock.lock()
        loc = redirectLocation
        alreadySet = outcome
        collected = buffer
        lock.unlock()

        if let loc {
            finish(.redirect(loc))
            return
        }
        if let alreadySet {
            finish(alreadySet)
            return
        }
        if error != nil || collected.isEmpty {
            finish(.failed)
            return
        }
        finish(.data(collected))
    }
}

actor PttCommentThumbLoader {
    static let shared = PttCommentThumbLoader()

    static let maxBytes = 10 * 1024 * 1024
    static let maxRedirects = 3
    /// The longest side of a small picture, of an opened post's photo, and of one in the viewer.
    static let thumbPixels = 480, postPixels = 1600, viewerPixels = 2560
    private static let maxCacheEntries = 40
    private static let maxCacheBytes = 48 * 1024 * 1024
    private static let maxConcurrentDownloads = 4

    private static let session: URLSession = {
        let config = URLSessionConfiguration.ephemeral
        config.httpCookieStorage = nil
        config.httpShouldSetCookies = false
        config.httpCookieAcceptPolicy = .never
        config.urlCache = nil
        config.requestCachePolicy = .reloadIgnoringLocalCacheData
        config.timeoutIntervalForRequest = 8
        config.timeoutIntervalForResource = 30
        return URLSession(configuration: config)
    }()

    private struct CacheEntry {
        let image: CGImage
        let bytes: Int
    }

    private struct Key: Hashable {
        let url: URL
        let pixels: Int
    }

    private var cache: [Key: CacheEntry] = [:]
    private var cacheOrder: [Key] = []
    private var cacheBytes = 0
    private var generation: UInt64 = 0

    private var activeCount = 0
    private var waiters: [(id: UUID, continuation: CheckedContinuation<Void, Error>)] = []

    func clearCache() {
        generation &+= 1
        cache.removeAll()
        cacheOrder.removeAll()
        cacheBytes = 0
    }

    func load(url: URL, proxyAPI: ServerAPI? = nil, pixels: Int = thumbPixels) async -> CGImage? {
        let key = Key(url: url, pixels: pixels)
        // Never issue direct or proxied GETs to destructive/management short-media URLs (e.g. drrop.cc/d/<token>).
        if ShortMediaLink.isDestructiveURL(url.absoluteString) {
            return nil
        }
        if let cached = cachedImage(for: key) {
            return cached
        }
        let gen = generation
        do {
            try await acquireSlot()
        } catch {
            return nil
        }
        defer { releaseSlot() }

        if gen != generation { return nil }
        if let cached = cachedImage(for: key) {
            return cached
        }

        if let cgImage = await Self.fetchThumbnail(url: url, pixels: pixels) {
            if gen == generation { storeCached(cgImage, for: key) }
            return cgImage
        }
        // Optional authenticated SSRF-safe `/api/fetch-image` fallback for hotlink-protected or legacy http:// images
        // (never called when proxyAPI is nil, e.g. encrypted spaces or view-only mode).
        if let proxyAPI, !Task.isCancelled, gen == generation,
           let scheme = url.scheme?.lowercased(), scheme == "http" || scheme == "https",
           url.user() == nil, url.password() == nil,
           (url.port == nil || url.port == 80 || url.port == 443),
           let host = url.host(), FeedDisplay.isPublicHost(host),
           let data = try? await proxyAPI.fetchWebPicture(url: url.absoluteString),
           data.count <= 10 * 1024 * 1024,
           let cgImage = Self.decodeThumbnail(from: data, pixels: pixels) {
            if gen == generation { storeCached(cgImage, for: key) }
            return cgImage
        }
        return nil
    }

    private func cachedImage(for key: Key) -> CGImage? {
        guard let entry = cache[key] else { return nil }
        if let idx = cacheOrder.firstIndex(of: key) {
            cacheOrder.remove(at: idx)
        }
        cacheOrder.append(key)
        return entry.image
    }

    private func storeCached(_ image: CGImage, for key: Key) {
        let cost = max(1, image.bytesPerRow * image.height)
        if let existing = cache.removeValue(forKey: key) {
            cacheBytes -= existing.bytes
            cacheOrder.removeAll { $0 == key }
        }
        cache[key] = CacheEntry(image: image, bytes: cost)
        cacheOrder.append(key)
        cacheBytes += cost
        while cacheOrder.count > Self.maxCacheEntries || (cacheBytes > Self.maxCacheBytes && cacheOrder.count > 1) {
            let oldest = cacheOrder.removeFirst()
            if let removed = cache.removeValue(forKey: oldest) {
                cacheBytes -= removed.bytes
            }
        }
    }

    private func acquireSlot() async throws {
        if activeCount < Self.maxConcurrentDownloads {
            activeCount += 1
            return
        }
        let waiterId = UUID()
        try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
                if Task.isCancelled {
                    continuation.resume(throwing: CancellationError())
                    return
                }
                if activeCount < Self.maxConcurrentDownloads {
                    activeCount += 1
                    continuation.resume()
                    return
                }
                waiters.append((id: waiterId, continuation: continuation))
            }
        } onCancel: {
            Task { await self.cancelWaiter(id: waiterId) }
        }
    }

    private func cancelWaiter(id: UUID) {
        guard let idx = waiters.firstIndex(where: { $0.id == id }) else { return }
        let waiter = waiters.remove(at: idx)
        waiter.continuation.resume(throwing: CancellationError())
    }

    private func releaseSlot() {
        if !waiters.isEmpty {
            let next = waiters.removeFirst()
            next.continuation.resume()
        } else {
            activeCount = max(0, activeCount - 1)
        }
    }

    private nonisolated static func fetchThumbnail(url: URL, pixels: Int) async -> CGImage? {
        var current = url
        for hop in 0...maxRedirects {
            if Task.isCancelled { return nil }
            if ShortMediaLink.isDestructiveURL(current.absoluteString) { return nil }
            guard current.scheme?.lowercased() == "https",
                  current.user() == nil,
                  current.password() == nil,
                  let host = current.host(),
                  !host.isEmpty else {
                return nil
            }
            let isPublic = await Task.detached(priority: .utility) {
                Self.resolveAndValidatePublicHost(host)
            }.value
            guard isPublic, !Task.isCancelled else { return nil }

            var req = URLRequest(url: current)
            req.timeoutInterval = 8
            req.httpShouldHandleCookies = false
            req.cachePolicy = .reloadIgnoringLocalCacheData

            let delegate = PttThumbDownloadDelegate(maxBytes: maxBytes)
            switch await delegate.start(request: req, on: session) {
            case .redirect(let loc):
                guard hop < maxRedirects,
                      let nextURL = URL(string: loc, relativeTo: current)?.absoluteURL else {
                    return nil
                }
                current = nextURL
                continue
            case .data(let data):
                guard !data.isEmpty, !Task.isCancelled else { return nil }
                return decodeThumbnail(from: data, pixels: pixels)
            case .failed:
                return nil
            }
        }
        return nil
    }

    private nonisolated static func decodeThumbnail(from data: Data, pixels: Int) -> CGImage? {
        guard let source = CGImageSourceCreateWithData(data as CFData, nil) else { return nil }
        let options: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceThumbnailMaxPixelSize: pixels,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceShouldCacheImmediately: true,
        ]
        return CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary)
    }

    nonisolated static func isPublicHostName(_ rawHost: String) -> Bool {
        var host = rawHost.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if host.hasPrefix("[") && host.hasSuffix("]") {
            host = String(host.dropFirst().dropLast())
        }
        while host.hasSuffix(".") {
            host.removeLast()
        }
        guard !host.isEmpty, !host.contains("%") else { return false }
        if host == "localhost" || host == "metadata.goog" || host.hasSuffix(".localhost") || host.hasSuffix(".local") || host.hasSuffix(".internal") || host.hasSuffix(".arpa") {
            return false
        }
        return true
    }

    nonisolated static func isPublicIPv4(_ b0: UInt8, _ b1: UInt8, _ b2: UInt8, _ b3: UInt8) -> Bool {
        if b0 == 0 || b0 == 10 || b0 == 127 { return false }
        if b0 == 100 && (b1 & 0xC0) == 64 { return false }
        if b0 == 169 && b1 == 254 { return false }
        if b0 == 172 && (b1 & 0xF0) == 16 { return false }
        if b0 == 192 && b1 == 0 && (b2 == 0 || b2 == 2) { return false }
        if b0 == 192 && b1 == 88 && b2 == 99 { return false }
        if b0 == 192 && b1 == 168 { return false }
        if b0 == 198 && (b1 == 18 || b1 == 19) { return false }
        if b0 == 198 && b1 == 51 && b2 == 100 { return false }
        if b0 == 203 && b1 == 0 && b2 == 113 { return false }
        if b0 >= 224 { return false }
        return true
    }

    nonisolated static func isPublicIPv6(_ bytes: [UInt8]) -> Bool {
        guard bytes.count == 16 else { return false }
        let first10Zero = bytes[0..<10].allSatisfy { $0 == 0 }
        // IPv4-mapped ::ffff:0:0/96
        if first10Zero && bytes[10] == 0xFF && bytes[11] == 0xFF {
            return isPublicIPv4(bytes[12], bytes[13], bytes[14], bytes[15])
        }
        // NAT64 well-known prefix 64:ff9b::/96
        if bytes[0] == 0x00 && bytes[1] == 0x64 && bytes[2] == 0xFF && bytes[3] == 0x9B && bytes[4..<12].allSatisfy({ $0 == 0 }) {
            return isPublicIPv4(bytes[12], bytes[13], bytes[14], bytes[15])
        }
        // Unspecified ::, loopback ::1, IPv4-compatible ::/96
        if first10Zero && bytes[10] == 0 && bytes[11] == 0 {
            return false
        }
        // ULA fc00::/7
        if (bytes[0] & 0xFE) == 0xFC { return false }
        // Link-local fe80::/10 and site-local fec0::/10
        if bytes[0] == 0xFE && ((bytes[1] & 0xC0) == 0x80 || (bytes[1] & 0xC0) == 0xC0) { return false }
        // Multicast ff00::/8
        if bytes[0] == 0xFF { return false }
        // Teredo 2001::/32, documentation 2001:db8::/32, 6to4 2002::/16, RFC 9637 documentation 3fff::/20
        if bytes[0] == 0x20 && bytes[1] == 0x01 && bytes[2] == 0x00 && bytes[3] == 0x00 { return false }
        if bytes[0] == 0x20 && bytes[1] == 0x01 && bytes[2] == 0x0D && bytes[3] == 0xB8 { return false }
        if bytes[0] == 0x20 && bytes[1] == 0x02 { return false }
        if bytes[0] == 0x3F && bytes[1] == 0xFF && (bytes[2] & 0xF0) == 0x00 { return false }
        // Require Global Unicast 2000::/3
        return (bytes[0] & 0xE0) == 0x20
    }

    nonisolated static func isPublicIPString(_ raw: String) -> Bool? {
        var host = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        if host.hasPrefix("[") && host.hasSuffix("]") {
            host = String(host.dropFirst().dropLast())
        }
        var addr4 = in_addr()
        if inet_pton(AF_INET, host, &addr4) == 1 {
            return withUnsafeBytes(of: addr4) { buf in
                isPublicIPv4(buf[0], buf[1], buf[2], buf[3])
            }
        }
        var addr6 = in6_addr()
        if inet_pton(AF_INET6, host, &addr6) == 1 {
            return withUnsafeBytes(of: addr6) { buf in
                isPublicIPv6(Array(buf))
            }
        }
        return nil
    }

    nonisolated static func resolveAndValidatePublicHost(_ rawHost: String) -> Bool {
        guard isPublicHostName(rawHost) else { return false }
        var host = rawHost.trimmingCharacters(in: .whitespacesAndNewlines)
        if host.hasPrefix("[") && host.hasSuffix("]") {
            host = String(host.dropFirst().dropLast())
        }
        if let literal = isPublicIPString(host) {
            return literal
        }
        var hints = addrinfo()
        hints.ai_family = AF_UNSPEC
        hints.ai_socktype = SOCK_STREAM
        var result: UnsafeMutablePointer<addrinfo>?
        let status = getaddrinfo(host, nil, &hints, &result)
        guard status == 0, let head = result else { return false }
        defer { freeaddrinfo(head) }

        var count = 0
        var ptr: UnsafeMutablePointer<addrinfo>? = head
        while let current = ptr {
            let info = current.pointee
            if info.ai_family == AF_INET, let sa = info.ai_addr {
                let sin = sa.withMemoryRebound(to: sockaddr_in.self, capacity: 1) { $0.pointee }
                let ok = withUnsafeBytes(of: sin.sin_addr) { buf in
                    isPublicIPv4(buf[0], buf[1], buf[2], buf[3])
                }
                if !ok { return false }
                count += 1
            } else if info.ai_family == AF_INET6, let sa = info.ai_addr {
                let sin6 = sa.withMemoryRebound(to: sockaddr_in6.self, capacity: 1) { $0.pointee }
                let ok = withUnsafeBytes(of: sin6.sin6_addr) { buf in
                    isPublicIPv6(Array(buf))
                }
                if !ok { return false }
                count += 1
            } else {
                return false
            }
            ptr = info.ai_next
        }
        return count > 0
    }
}

/// Space Settings section for viewing connected feed sources (RSS and PTT) and adding PTT boards.
struct PttFeedSourcesSection: View {
    @Environment(AppModel.self) private var model
    let vault: Vault

    @State private var feeds: [SpaceFeedItem] = []
    @State private var loading = true
    @State private var loadError: String?
    @State private var adding = false
    @State private var boardInput = ""
    @State private var minPush = 0
    @State private var skipAnnouncements = true
    @State private var selectedTags: [String] = []
    @State private var keywordsInput = ""
    @State private var submitting = false
    @State private var busyById: [String: FeedBusyAction] = [:]
    @State private var pendingRemove: SpaceFeedItem?
    @State private var errorMessage: String?

    var body: some View {
        if vault.isAdmin && !vault.isWithheld {
            if vault.isEncrypted {
                Section("Feed sources") {
                    Text("Not available in encrypted spaces because feeds sync on the server.")
                        .font(.caption)
                        .foregroundStyle(Theme.muted)
                }
            } else {
                Section {
                    if loading {
                        Text("Checking feed sources…")
                            .font(.callout)
                            .foregroundStyle(Theme.muted)
                    } else if let loadError {
                        VStack(alignment: .leading, spacing: 4) {
                            Text(loadError)
                                .font(.callout)
                                .foregroundStyle(Theme.alert)
                            Button("Retry") {
                                Task { await reloadFeeds() }
                            }
                        }
                    } else if feeds.isEmpty && !adding {
                        HStack(spacing: 12) {
                            VStack(alignment: .leading, spacing: 2) {
                                Text("None connected")
                                    .foregroundStyle(Theme.text)
                                Text("Follow PTT boards in this space.")
                                    .font(.caption)
                                    .foregroundStyle(Theme.muted)
                            }
                            Spacer()
                            Button("Add feed source", action: startAdding)
                            .buttonStyle(.bordered)
                            .controlSize(.small)
                        }
                        .padding(.vertical, 2)
                    } else {
                        ForEach(feeds) { feed in
                            feedRow(feed)
                        }
                        if !adding {
                            Button(action: startAdding) {
                                Label("Add feed source", systemImage: "plus")
                            }
                        }
                    }

                    if adding {
                        addFeedForm
                    }
                } header: {
                    Text("Feed sources")
                } footer: {
                    if adding {
                        Text("Follow PTT boards without logging in. New posts import automatically with text, images, and comments.")
                    }
                }
                .confirmationDialog(
                    pendingRemove.map { "Remove \($0.title)?" } ?? "Remove feed?",
                    isPresented: Binding(get: { pendingRemove != nil }, set: { if !$0 { pendingRemove = nil } }),
                    titleVisibility: .visible
                ) {
                    if let target = pendingRemove {
                        Button("Remove", role: .destructive) {
                            pendingRemove = nil
                            Task { await removeFeed(target) }
                        }
                    }
                    Button("Cancel", role: .cancel) { pendingRemove = nil }
                } message: {
                    Text("New posts will stop syncing. Entries already imported into this space will stay.")
                }
                .task(id: vault.id) {
                    feeds = []
                    loading = true
                    loadError = nil
                    adding = false
                    boardInput = ""
                    minPush = 0
                    skipAnnouncements = true
                    selectedTags = []
                    keywordsInput = ""
                    submitting = false
                    busyById = [:]
                    pendingRemove = nil
                    errorMessage = nil
                    await reloadFeeds()
                }
            }
        }
    }

    /// Opens the add form with no error left over from an earlier attempt.
    private func startAdding() {
        errorMessage = nil
        adding = true
    }

    @ViewBuilder
    private var addFeedForm: some View {
        presetPicker
        TextField("PTT board name or URL (e.g. Gossiping, Stock, Soft_Job)", text: $boardInput)
            .disabled(submitting)
            .autocorrectionDisabled()
            .onSubmit {
                Task { await addBoard() }
            }
            #if os(iOS)
            .textInputAutocapitalization(.never)
            #endif
        Picker("Minimum push count", selection: $minPush) {
            ForEach(PttFeeds.minPushOptions, id: \.value) { opt in
                Text(opt.label).tag(opt.value)
            }
        }
        .disabled(submitting)
        Toggle("Skip pinned announcements", isOn: $skipAnnouncements)
            .disabled(submitting)
        tagFilterPicker
        TextField("Title keywords (optional)", text: $keywordsInput)
            .disabled(submitting)
            .autocorrectionDisabled()
            .onSubmit {
                Task { await addBoard() }
            }
        if let errorMessage {
            Text(errorMessage)
                .font(.callout)
                .foregroundStyle(Theme.alert)
        }
        HStack(spacing: 12) {
            Button(submitting ? "Adding…" : "Add & sync") {
                Task { await addBoard() }
            }
            .disabled(submitting)
            Button("Cancel") {
                adding = false
                errorMessage = nil
            }
            .foregroundStyle(Theme.muted)
            .disabled(submitting)
        }
        .buttonStyle(.borderless)
    }

    private var tagFilterPicker: some View {
        FlowLayout(spacing: 5) {
            ForEach(PttFeeds.commonTags, id: \.self) { tag in
                let active = selectedTags.contains(tag)
                Button {
                    if active {
                        selectedTags.removeAll { $0 == tag }
                    } else {
                        selectedTags.append(tag)
                    }
                } label: {
                    Text("[\(tag)]")
                        .font(.system(size: 11.5, weight: active ? .semibold : .regular))
                        .foregroundStyle(active ? Theme.text : Theme.muted)
                        .padding(.horizontal, 8)
                        .padding(.vertical, 3)
                        .background(active ? Theme.accentSoft : Theme.sunken, in: Capsule())
                        .overlay(Capsule().strokeBorder(active ? Theme.accent : Theme.line, lineWidth: 1))
                }
                .buttonStyle(.plain)
                .disabled(submitting)
            }
        }
        .padding(.vertical, 2)
    }

    private var presetPicker: some View {
        FlowLayout(spacing: 6) {
            ForEach(PttFeeds.boardPresets) { preset in
                let active = boardInput.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == preset.board.lowercased()
                Button {
                    boardInput = preset.board
                    errorMessage = nil
                } label: {
                    Text("\(preset.board) \(preset.label)")
                        .font(.system(size: 12, weight: active ? .semibold : .regular))
                        .foregroundStyle(active ? Theme.text : Theme.muted)
                        .padding(.horizontal, 9)
                        .padding(.vertical, 4)
                        .background(active ? Theme.accentSoft : Theme.sunken, in: Capsule())
                        .overlay(Capsule().strokeBorder(active ? Theme.accent : Theme.line, lineWidth: 1))
                }
                .buttonStyle(.plain)
                .disabled(submitting)
            }
        }
        .padding(.vertical, 4)
    }

    private func feedRow(_ feed: SpaceFeedItem) -> some View {
        let busyAction = busyById[feed.id]
        let isBusy = busyAction != nil
        let isPtt = feed.platform.lowercased() == "ptt"
        return VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 6) {
                Text(PttFeeds.platformLabel(feed.platform))
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundStyle(isPtt ? PttPalette.badgeFg : Theme.text)
                    .padding(.horizontal, 7)
                    .padding(.vertical, 1)
                    .background(isPtt ? PttPalette.badgeBg : Theme.sunken, in: Capsule())
                Text(feed.title)
                    .font(.subheadline.weight(.semibold))
                    .lineLimit(1)
            }
            Text("\(feed.lastItemCount) imported · every \(feed.intervalMinutes)m")
                .font(.caption)
                .foregroundStyle(Theme.muted)
            if let err = feed.lastError, !err.isEmpty {
                Text(err)
                    .font(.caption)
                    .foregroundStyle(Theme.alert)
            }
            HStack(spacing: 16) {
                if feed.kind == "rss" && !feed.paused {
                    Button(busyAction == .sync ? "Syncing…" : "Sync now") {
                        Task { await syncFeed(feed) }
                    }
                    .disabled(isBusy)
                }
                Button(busyAction == .remove ? "Removing…" : "Remove", role: .destructive) {
                    pendingRemove = feed
                }
                .disabled(isBusy)
            }
            .font(.callout)
            .buttonStyle(.borderless)
        }
        .padding(.vertical, 2)
    }

    @MainActor
    private func reloadFeeds() async {
        let targetVaultId = vault.id
        loading = true
        loadError = nil
        do {
            let list = try await model.api.listSpaceFeeds(vaultId: targetVaultId)
            guard !Task.isCancelled, targetVaultId == vault.id else { return }
            feeds = list
        } catch {
            guard !Task.isCancelled, targetVaultId == vault.id else { return }
            loadError = PttFeeds.friendlyError(error, fallback: "Could not load feeds.")
        }
        if targetVaultId == vault.id {
            loading = false
        }
    }

    @MainActor
    private func addBoard() async {
        guard !submitting else { return }
        guard let board = PttFeeds.normalizeBoardName(boardInput) else {
            errorMessage = "Enter a valid PTT board name (e.g. Gossiping, Stock, Soft_Job)."
            return
        }
        let targetVaultId = vault.id
        submitting = true
        errorMessage = nil
        let chosenTags = selectedTags
        let chosenKeywords = keywordsInput
            .components(separatedBy: CharacterSet(charactersIn: ",，\n"))
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
            .prefix(8)
        do {
            let res = try await model.api.createPttBoardFeed(
                vaultId: targetVaultId,
                pttBoard: board,
                minPush: minPush,
                skipAnnouncements: skipAnnouncements,
                titleTags: chosenTags,
                keywords: Array(chosenKeywords)
            )
            guard !Task.isCancelled, targetVaultId == vault.id else { return }
            feeds.insert(res.feed, at: 0)
            loadError = nil
            loading = false
            boardInput = ""
            selectedTags = []
            keywordsInput = ""
            adding = false
            let count = res.imported ?? 0
            if count > 0 { await model.sync?.sync() }
            if let err = res.feed.lastError, !err.isEmpty {
                model.say("PTT board added, first sync failed: \(err)")
            } else if count > 0 {
                model.say("Added \(res.feed.title) · imported \(count) posts")
            } else {
                model.say("Added \(res.feed.title)")
            }
        } catch {
            guard !Task.isCancelled, targetVaultId == vault.id else { return }
            errorMessage = PttFeeds.friendlyError(error, fallback: "Could not add PTT board.")
        }
        if targetVaultId == vault.id {
            submitting = false
        }
    }

    @MainActor
    private func syncFeed(_ feed: SpaceFeedItem) async {
        guard busyById[feed.id] == nil else { return }
        let targetVaultId = vault.id
        busyById[feed.id] = .sync
        do {
            let res = try await model.api.syncSpaceFeedNow(vaultId: targetVaultId, feedId: feed.id)
            guard !Task.isCancelled, targetVaultId == vault.id else { return }
            feeds = feeds.map { $0.id == feed.id ? res.feed : $0 }
            if res.imported > 0 { await model.sync?.sync() }
            model.say(res.imported > 0 ? "Imported \(res.imported) new posts" : "Already up to date")
        } catch {
            guard !Task.isCancelled, targetVaultId == vault.id else { return }
            model.say(PttFeeds.friendlyError(error, fallback: "Could not sync feed."))
        }
        if targetVaultId == vault.id {
            busyById.removeValue(forKey: feed.id)
        }
    }

    @MainActor
    private func removeFeed(_ feed: SpaceFeedItem) async {
        guard busyById[feed.id] == nil else { return }
        let targetVaultId = vault.id
        busyById[feed.id] = .remove
        do {
            try await model.api.deleteSpaceFeed(vaultId: targetVaultId, feedId: feed.id)
            guard !Task.isCancelled, targetVaultId == vault.id else { return }
            feeds.removeAll { $0.id == feed.id }
            model.say("Feed removed")
        } catch {
            guard !Task.isCancelled, targetVaultId == vault.id else { return }
            model.say(PttFeeds.friendlyError(error, fallback: "Could not remove feed."))
        }
        if targetVaultId == vault.id {
            busyById.removeValue(forKey: feed.id)
        }
    }
}
