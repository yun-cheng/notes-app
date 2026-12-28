import Foundation

/// Which addresses are to the same page, and which got a sign-in page instead. Mirrors the web's `linkAddress.ts`.
public enum LinkAddress {
    /// Says who shared a link or where, not what it's to.
    nonisolated(unsafe) private static let shareParam = /(?i)(?:utm_[a-z0-9_]+|fbclid|gclid|igsh|igshid|xmt|slof)/
    private static let newHost = ["threads.net": "threads.com", "twitter.com": "x.com"]

    static func host(_ url: URL) -> String {
        var host = (url.host(percentEncoded: true) ?? "").lowercased()
        // Not `www.com` itself.
        for prefix in ["www.", "m."] where host.hasPrefix(prefix) && host.dropFirst(prefix.count).dropFirst().contains(".") {
            host.removeFirst(prefix.count)
            break
        }
        return newHost[host] ?? host
    }

    static func port(_ url: URL) -> Int? {
        guard let port = url.port, port != (url.scheme?.lowercased() == "http" ? 80 : 443) else { return nil }
        return port
    }

    /// What two addresses of the same page have in common: without the scheme, `www.`, trailing slash and what a share
    /// button adds, and with a site's old host as its new one. A `#hash` counts: it may be another section, or page.
    public static func sameLinkKey(_ raw: String) -> String? {
        guard let url = PttFeeds.safeHttpURL(raw) else { return nil }
        var path = url.path(percentEncoded: true)
        while path.hasSuffix("/") { path.removeLast() }
        // Cut out as written: decoded and written anew, `a%20b` would no longer match itself.
        let query = (url.query(percentEncoded: true) ?? "").split(separator: "&").filter {
            $0.prefix { $0 != "=" }.wholeMatch(of: shareParam) == nil
        }.joined(separator: "&")
        let hash = url.fragment(percentEncoded: true) ?? ""
        return host(url) + (port(url).map { ":\($0)" } ?? "") + (path.isEmpty ? "/" : path)
            + (query.isEmpty ? "" : "?\(query)") + (hash.isEmpty ? "" : "#\(hash)")
    }

    /// Sites that give a sign-in page for what they won't show without an account. Elsewhere "Sign in" may be a song.
    private static let walled: Set<String> = ["threads.com", "instagram.com", "facebook.com", "x.com", "linkedin.com"]
    /// "Log in" as a whole part of the title ("Threads • Log in"), or the whole of it ("Log into Facebook").
    nonisolated(unsafe) private static let loginTitle =
        /(?i)(?:^|\s[-–—]\s|[•|·])\s*(?:(?:log[ -]?in|sign[ -]?in)(?: or sign[ -]?up)?|登入|登录)\s*(?:$|\s[-–—]\s|[•|·])|^(?:(?:log ?in|sign in) ?to|登入|登录)\s+[\p{L}\d]+(?:\s*[\/|]\s*[\p{L}\d]+)?$/
    nonisolated(unsafe) private static let loginPath = /(?i)^\/(?:(?:accounts?|users?|auth|session|i\/flow)\/)?(?:log|sign)[-_]?in(?:[\/.]|$)/
    nonisolated(unsafe) private static let wallPath = /(?i)^\/(?:authwall|checkpoint)(?:[\/.]|$)/

    /// A link that got its site's sign-in or front page instead of what it's to, going by where it led and that page's
    /// title. A short link to another site's front page is what it's to.
    public static func isLoginWall(asked: String, got: String, title: String? = nil) -> Bool {
        guard let from = PttFeeds.safeHttpURL(asked), let to = PttFeeds.safeHttpURL(got), host(from) == host(to) else { return false }
        let fromPath = from.path(percentEncoded: true), toPath = to.path(percentEncoded: true)
        if fromPath.firstMatch(of: loginPath) != nil { return false }
        if toPath.firstMatch(of: loginPath) != nil { return true }
        if walled.contains(host(to)) {
            if toPath.firstMatch(of: wallPath) != nil { return true }
            let title = title?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            if !title.isEmpty, title.firstMatch(of: loginTitle) != nil { return true }
        }
        // One level down it may only be a tidier address, and `?p=123` is a page.
        let query = to.query(percentEncoded: true) ?? ""
        let isError = query.split(separator: "&").contains { $0.prefix { $0 != "=" } == "error" }
        let front = (toPath.isEmpty || toPath == "/") && (query.isEmpty || isError)
        return front && fromPath.split(separator: "/").count > 1
    }
}
