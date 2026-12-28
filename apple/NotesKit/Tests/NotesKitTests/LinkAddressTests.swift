import Foundation
import Testing
@testable import NotesKit

/// The web's cases, from `src/domain/linkAddress.test.ts`.
@Suite struct LinkAddressTests {
    private let post = "https://www.threads.com/@someone/post/DExample123"

    @Test func oneLinkHoweverItsAddressWasShared() {
        let key = LinkAddress.sameLinkKey(post)
        #expect(key == "threads.com/@someone/post/DExample123")
        for url in ["https://www.threads.net/@someone/post/DExample123?xmt=AQF0abc&slof=1", "http://threads.com/@someone/post/DExample123/?igshid=x&utm_source=share"] {
            #expect(LinkAddress.sameLinkKey(url) == key, "\(url)")
        }
        #expect(LinkAddress.sameLinkKey("https://www.Example.com/a/") == "example.com/a")
        #expect(LinkAddress.sameLinkKey("https://example.com") == "example.com/")
        #expect(LinkAddress.sameLinkKey("https://example.com:443/a") == "example.com/a")
        #expect(LinkAddress.sameLinkKey("https://example.com/s?q=a%20b&flag&utm_medium=x") == LinkAddress.sameLinkKey("https://example.com/s?q=a%20b&flag"))
        #expect(LinkAddress.sameLinkKey("javascript:alert(1)") == nil)
    }

    @Test func keepsApartWhatMayBeAnotherPage() {
        for (a, b) in [
            ("https://example.com/watch?v=1", "https://example.com/watch?v=2"),
            ("https://app.example/#/post/1", "https://app.example/#/post/2"),
            ("https://example.org/wiki/X#History", "https://example.org/wiki/X#Reception"),
            ("https://example.com/A", "https://example.com/a"),
            ("https://www.com/", "https://m.com/"),
        ] {
            #expect(LinkAddress.sameLinkKey(a) != LinkAddress.sameLinkKey(b), "\(a)")
        }
    }

    @Test func aSignInPageIsKnownByWhereTheLinkLed() {
        for (asked, got) in [
            ("https://www.threads.net/@someone/post/DExample123", "https://www.threads.com/?error=invalid_post"),
            ("https://www.instagram.com/p/Example/", "https://www.instagram.com/accounts/login/?next=%2Fp%2FExample%2F"),
            ("https://www.linkedin.com/posts/x", "https://www.linkedin.com/authwall?trk=x"),
            ("https://x.com/a/status/1", "https://x.com/i/flow/login?redirect_after_login=%2Fa"),
            ("https://git.example/team/repo", "https://git.example/users/sign_in"),
        ] {
            #expect(LinkAddress.isLoginWall(asked: asked, got: got), "\(asked) -> \(got)")
        }
        for (asked, got) in [
            ("https://www.threads.net/@someone/post/DExample123", post),
            ("https://short.example/a/b", "https://shop.example/"),
            ("https://short.example/x", "https://developers.example.com/identity/sign-in/web"),
            ("https://example.com/index.html", "https://example.com/"),
            ("https://example.com/2024/05/post", "https://example.com/?p=123"),
            ("https://example.com/login", "https://example.com/signin"),
            ("https://example.com/blog/login-tips", "https://example.com/blog/login-tips/"),
            ("https://git.example/org/login-old", "https://git.example/org/login"),
            ("https://example.com/?p=55", "https://example.com/blog/checkpoint"),
            ("not a link", "https://example.com/"),
        ] {
            #expect(!LinkAddress.isLoginWall(asked: asked, got: got), "\(asked) -> \(got)")
        }
    }

    @Test func aSignInPageIsKnownByItsTitleOnSitesThatDoIt() {
        for title in ["Threads • Log in", "Login • Instagram", "Log in | Facebook", "Log in", "Log into Facebook", "Facebook – log in or sign up", "Log in to X / X", "登入 Facebook", "Instagram | 登入"] {
            #expect(LinkAddress.isLoginWall(asked: post, got: post, title: title), "\(title)")
        }
        for title in [nil, "", "Someone (@someone) on Threads", "How to log in to your router", "Post-Login on Threads", "Log into Facebook without a phone number, says a new guide"] {
            #expect(!LinkAddress.isLoginWall(asked: post, got: post, title: title), "\(title ?? "none")")
        }
        let guide = "https://docs.example.com/auth/start"
        for title in ["Login – Django documentation", "Sign In - Song by Foo", "Log in"] {
            #expect(!LinkAddress.isLoginWall(asked: guide, got: guide, title: title), "\(title)")
        }
    }
}
