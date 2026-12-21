import Foundation
@testable import Notes
import XCTest

final class PttViewsTests: XCTestCase {
    func testCommentThumbLoaderBlocksPrivateLoopbackLinkLocalAndULAAddresses() {
        // Blocked hostnames
        XCTAssertFalse(PttCommentThumbLoader.isPublicHostName("localhost"))
        XCTAssertFalse(PttCommentThumbLoader.isPublicHostName("metadata.goog"))
        XCTAssertFalse(PttCommentThumbLoader.isPublicHostName("foo.localhost"))
        XCTAssertFalse(PttCommentThumbLoader.isPublicHostName("printer.local"))
        XCTAssertFalse(PttCommentThumbLoader.isPublicHostName("service.internal"))
        XCTAssertFalse(PttCommentThumbLoader.isPublicHostName("fe80::1%en0"))
        XCTAssertTrue(PttCommentThumbLoader.isPublicHostName("i.imgur.com"))

        // Blocked IPv4 ranges
        XCTAssertEqual(PttCommentThumbLoader.isPublicIPString("0.0.0.0"), false)
        XCTAssertEqual(PttCommentThumbLoader.isPublicIPString("10.0.0.1"), false)
        XCTAssertEqual(PttCommentThumbLoader.isPublicIPString("100.64.0.1"), false)
        XCTAssertEqual(PttCommentThumbLoader.isPublicIPString("127.0.0.1"), false)
        XCTAssertEqual(PttCommentThumbLoader.isPublicIPString("169.254.169.254"), false)
        XCTAssertEqual(PttCommentThumbLoader.isPublicIPString("172.16.0.1"), false)
        XCTAssertEqual(PttCommentThumbLoader.isPublicIPString("192.88.99.1"), false)
        XCTAssertEqual(PttCommentThumbLoader.isPublicIPString("192.168.1.1"), false)
        XCTAssertEqual(PttCommentThumbLoader.isPublicIPString("224.0.0.1"), false)
        XCTAssertEqual(PttCommentThumbLoader.isPublicIPString("255.255.255.255"), false)
        // Public IPv4
        XCTAssertEqual(PttCommentThumbLoader.isPublicIPString("1.1.1.1"), true)
        XCTAssertEqual(PttCommentThumbLoader.isPublicIPString("8.8.8.8"), true)

        // Blocked IPv6 ranges (loopback, unspecified, ULA, link-local, multicast, IPv4-mapped private, NAT64 private)
        XCTAssertEqual(PttCommentThumbLoader.isPublicIPString("::"), false)
        XCTAssertEqual(PttCommentThumbLoader.isPublicIPString("::1"), false)
        XCTAssertEqual(PttCommentThumbLoader.isPublicIPString("fc00::1"), false)
        XCTAssertEqual(PttCommentThumbLoader.isPublicIPString("fd12:3456::1"), false)
        XCTAssertEqual(PttCommentThumbLoader.isPublicIPString("fe80::1"), false)
        XCTAssertEqual(PttCommentThumbLoader.isPublicIPString("ff02::1"), false)
        XCTAssertEqual(PttCommentThumbLoader.isPublicIPString("::ffff:127.0.0.1"), false)
        XCTAssertEqual(PttCommentThumbLoader.isPublicIPString("::ffff:10.0.0.1"), false)
        XCTAssertEqual(PttCommentThumbLoader.isPublicIPString("64:ff9b::169.254.169.254"), false)
        XCTAssertEqual(PttCommentThumbLoader.isPublicIPString("2001::1"), false)
        XCTAssertEqual(PttCommentThumbLoader.isPublicIPString("2001:db8::1"), false)
        XCTAssertEqual(PttCommentThumbLoader.isPublicIPString("2002:7f00:0001::1"), false)
        XCTAssertEqual(PttCommentThumbLoader.isPublicIPString("3fff::1"), false)
        // Public IPv6
        XCTAssertEqual(PttCommentThumbLoader.isPublicIPString("2606:4700:4700::1111"), true)
        XCTAssertEqual(PttCommentThumbLoader.isPublicIPString("::ffff:1.1.1.1"), true)
    }

    func testCommentThumbLoaderRejectsNonHttpsCredentialsAndPrivateLiteralsBeforeNetwork() async {
        let rejected = [
            "http://i.imgur.com/test.jpg",
            "https://user:pass@i.imgur.com/test.jpg",
            "https://127.0.0.1/secret.jpg",
            "https://[::1]/secret.jpg",
            "https://localhost/secret.jpg",
        ]
        for raw in rejected {
            guard let url = URL(string: raw) else {
                XCTFail("Invalid test URL: \(raw)")
                continue
            }
            let image = await PttCommentThumbLoader.shared.load(url: url)
            XCTAssertNil(image, "Expected \(raw) to be rejected")
        }
    }
}
