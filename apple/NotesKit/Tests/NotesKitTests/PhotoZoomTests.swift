import CoreGraphics
import XCTest

@testable import NotesKit

final class PhotoZoomTests: XCTestCase {
    private func photo() -> PhotoZoom {
        var zoom = PhotoZoom()
        zoom.photo = CGSize(width: 400, height: 300)
        zoom.room = CGSize(width: 400, height: 800)
        return zoom
    }

    func testDoubleTapGoesCloserToWhereItWasThenBack() {
        var zoom = photo()
        XCTAssertEqual(zoom.toggle(at: CGPoint(x: 100, y: 150)), 2.5)
        XCTAssertEqual(zoom.offset, CGSize(width: 150, height: 0))
        XCTAssertEqual(zoom.toggle(at: .zero), 1)
        XCTAssertEqual(zoom.offset, .zero)
    }

    func testADragStopsAtThePhotosEdges() {
        var zoom = photo()
        _ = zoom.toggle(at: CGPoint(x: 200, y: 150))
        zoom.drag(.zero)
        zoom.drag(CGSize(width: 5000, height: -5000))
        XCTAssertEqual(zoom.offset, CGSize(width: 300, height: 0), "750 high fits the room, so it only moves sideways")
        XCTAssertEqual(zoom.settle(), 2.5)
        zoom.drag(.zero)
        zoom.drag(CGSize(width: -100, height: 0))
        XCTAssertEqual(zoom.offset.width, 200, "A second drag goes on from the first")
    }

    func testAPinchGoesOnFromTheLastAndHardlyZoomedIsWhole() {
        var zoom = photo()
        XCTAssertEqual(zoom.pinch(2, at: CGPoint(x: 200, y: 150)), 2)
        XCTAssertEqual(zoom.settle(), 2)
        XCTAssertEqual(zoom.pinch(2, at: CGPoint(x: 200, y: 150)), 4)
        _ = zoom.settle()
        XCTAssertEqual(zoom.pinch(0.26, at: CGPoint(x: 200, y: 150)), 1.04, accuracy: 0.001)
        XCTAssertEqual(zoom.settle(), 1)
    }
}
