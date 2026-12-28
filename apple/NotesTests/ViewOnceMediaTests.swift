import Foundation
@testable import Notes
@testable import NotesKit
import XCTest

/// A view-once entry counts as opened only once what it holds is here: from then on the server refuses its photos.
@MainActor
final class ViewOnceMediaTests: XCTestCase {
    private var server: FakeNotesHttpServer!
    private var model: AppModel!

    override func setUp() async throws {
        server = try FakeNotesHttpServer()
        model = try await NotesTestEnv.startSignedIn(server: server)
    }

    override func tearDown() async throws {
        await NotesTestEnv.tearDown(model: model, server: server)
    }

    private func load(_ media: [Doc.Media]) async -> ViewOnceMedia? {
        await ViewOnceMedia.load(
            media,
            photo: { [model] in await Attachments.shared.thumbnail($0, pixels: 1600, model: model!) },
            video: { [model] in await Attachments.shared.fileURL($0.id, name: $0.name, model: model!) }
        )
    }

    func testNothingIsOpenedUntilAllOfItIsHere() async throws {
        let first = "once-a-\(UUID().uuidString)", second = "once-b-\(UUID().uuidString)"
        let photo = NotesTestEnv.makeSamplePNG()
        server.withState { $0.attachments[first] = photo }

        let missing = await load([.photo(first), .photo(second)])
        XCTAssertNil(missing, "one photo of two is not all of it")

        server.withState { $0.attachments[second] = photo }
        let loaded = await load([.photo(first), .photo(second)])
        XCTAssertEqual(loaded.map { Set($0.photos.keys) }, [first, second])
    }

    func testWordsAloneNeedNothingFetched() async {
        let loaded = await load([])
        XCTAssertNotNil(loaded)
    }
}
