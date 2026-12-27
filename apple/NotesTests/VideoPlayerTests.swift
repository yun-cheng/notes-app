import AVKit
import SwiftUI
import XCTest

/// SwiftUI's video player finds AVKit's own only once the app has loaded AVKit. The compiler links AVKit just when the
/// app's code names something from it, which on the Mac it doesn't, so showing any video closed the app until
/// project.yml linked it by name.
@MainActor
final class VideoPlayerTests: XCTestCase {
    func testShowingAVideoDoesNotCloseTheApp() {
        let view = VideoPlayer(player: AVPlayer()).frame(width: 200, height: 120)
        #if os(macOS)
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 200, height: 120), styleMask: [.borderless], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = NSHostingView(rootView: view)
        window.contentView?.layoutSubtreeIfNeeded()
        XCTAssertFalse(window.contentView?.subviews.isEmpty ?? true)
        #else
        let window = UIWindow(frame: CGRect(x: 0, y: 0, width: 200, height: 120))
        window.rootViewController = UIHostingController(rootView: view)
        window.isHidden = false
        window.layoutIfNeeded()
        XCTAssertFalse(window.rootViewController?.view.subviews.isEmpty ?? true)
        window.isHidden = true
        #endif
    }
}
