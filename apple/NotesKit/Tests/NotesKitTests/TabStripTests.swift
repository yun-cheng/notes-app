import Foundation
@testable import NotesKit
import Testing

@Suite("TabStrip & StreamFilter Codable")
struct TabStripTests {
    @Test func openNavigateBackCloseAndReopen() {
        var strip = TabStrip(initial: "quick")
        #expect(strip.tabs.count == 1)
        #expect(strip.activeValue == "quick")

        strip.navigate(to: "personal", place: { $0 })
        #expect(strip.activeValue == "personal")
        #expect(strip.activeTrail == ["quick"])
        let wentBack1 = strip.goBack()
        #expect(wentBack1)
        #expect(strip.activeValue == "quick")
        let wentBack2 = strip.goBack()
        #expect(!wentBack2)

        // Navigating out of a root list view clears the trail (preserves iPhone back-to-spaces behavior).
        strip.navigate(to: "root", place: { $0 }, isRoot: { $0 == "root" })
        #expect(strip.activeTrail.isEmpty)
        strip.navigate(to: "space-a", place: { $0 }, isRoot: { $0 == "root" })
        #expect(strip.activeTrail.isEmpty)
        strip.navigate(to: "space-b", place: { $0 }, isRoot: { $0 == "root" })
        #expect(strip.activeTrail == ["space-a"])
        let wentBack3 = strip.goBack()
        #expect(wentBack3)
        #expect(strip.activeValue == "space-a")
        strip.replaceActive(with: "quick", clearingTrail: true)

        // Closing the sole tab returns false so caller can close the window.
        let closedSole = strip.close(strip.activeId)
        #expect(!closedSole)

        let photosId = strip.openTab("photos")
        let mapId = strip.openTab("map")
        #expect(strip.tabs.map(\.value) == ["quick", "photos", "map"])
        #expect(strip.activeId == mapId)

        // Close active tab -> activates neighbor and records closed tab.
        let closedMap = strip.close(mapId)
        #expect(closedMap)
        #expect(strip.activeId == photosId)
        #expect(strip.closed == ["map"])

        // Reopen closed tab restores "map" right after active tab.
        let reopened = strip.reopenClosed()
        #expect(reopened != nil)
        #expect(strip.activeValue == "map")
        #expect(strip.closed.isEmpty)
    }

    @Test func backStaysInTheSpace() {
        func trail(_ pages: String...) -> [String] {
            var strip = TabStrip(initial: pages[0])
            for page in pages.dropFirst() {
                strip.navigate(
                    to: page, place: { $0 },
                    space: { $0.hasPrefix("space") ? $0.split(separator: ":").last.map(String.init) : nil }, keepsSpace: { $0.hasPrefix("tag:") }
                )
            }
            return strip.activeTrail
        }
        #expect(trail("space:a", "space-settings:a") == ["space:a"])
        #expect(trail("space:a", "space-settings:a", "space-trash:a") == ["space:a", "space-settings:a"])
        #expect(trail("space:a", "space-settings:a", "space:a").isEmpty)
        #expect(trail("space:a", "space:b").isEmpty)
        #expect(trail("space:a", "space-settings:a", "space-settings:b").isEmpty)
        #expect(trail("photos", "space:a").isEmpty)
        #expect(trail("space:a", "tag:work") == ["space:a"])
        #expect(trail("space:a", "settings").isEmpty)
        #expect(trail("tags", "tag:work") == ["tags"])
    }

    @Test func shortcutsRelativeDuplicateReorderAndBulkClose() {
        var strip = TabStrip(initial: "t1")
        let t2 = strip.openTab("t2", afterActive: false)
        let t3 = strip.openTab("t3", afterActive: false)
        let t4 = strip.openTab("t4", afterActive: false)
        #expect(strip.tabs.map(\.value) == ["t1", "t2", "t3", "t4"])

        strip.selectShortcut(1)
        #expect(strip.activeValue == "t1")
        strip.selectShortcut(9)
        #expect(strip.activeValue == "t4")
        strip.selectRelative(1)
        #expect(strip.activeValue == "t1")
        strip.selectRelative(-1)
        #expect(strip.activeValue == "t4")

        strip.move(id: t4, to: t2)
        #expect(strip.tabs.map(\.value) == ["t1", "t4", "t2", "t3"])

        let dup = strip.duplicate(t2)
        #expect(dup != nil)
        #expect(strip.tabs.map(\.value) == ["t1", "t4", "t2", "t2", "t3"])

        strip.closeRight(of: t2)
        #expect(strip.tabs.map(\.value) == ["t1", "t4", "t2"])

        strip.closeOthers(keeping: t4)
        #expect(strip.tabs.map(\.value) == ["t4"])
        #expect(strip.activeId == t4)
        _ = t3
    }

    @Test func pruneDeletedSpaceAndPersistenceRoundTrip() throws {
        var strip = TabStrip(initial: "space:a")
        strip.navigate(to: "space:b", place: { $0 })
        let c = strip.openTab("space:deleted")
        _ = strip.openTab("photos")
        let closedDeleted = strip.close(c)
        #expect(closedDeleted)
        _ = strip.openTab("space:deleted")

        strip.prune(matching: { $0 == "space:deleted" }, fallback: "vaults")
        #expect(!strip.closed.contains("space:deleted"))
        #expect(strip.activeValue == "vaults")

        let persisted = PersistedTabStrip(from: strip)
        let encoded = try JSONEncoder().encode(persisted)
        let decoded = try JSONDecoder().decode(PersistedTabStrip<String>.self, from: encoded)
        let restored = decoded.restore(fallback: "vaults")
        #expect(restored.tabs.map(\.value) == strip.tabs.map(\.value))
        #expect(restored.activeIndex == strip.activeIndex)
    }

    @Test func streamFilterCodableRoundTrip() throws {
        let filter = StreamFilter(
            sort: .group("priority"),
            type: .todo,
            status: .today,
            when: "week",
            tagId: "tag-1",
            vaultId: "vault-1",
            has: .photo,
            archived: false,
            template: false,
            board: "state",
            across: true
        )
        let data = try JSONEncoder().encode(filter)
        let decoded = try JSONDecoder().decode(StreamFilter.self, from: data)
        #expect(decoded == filter)
    }
}
