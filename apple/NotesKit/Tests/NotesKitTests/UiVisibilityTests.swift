import Foundation
import Testing

@testable import NotesKit

/// Validates `resolveSpaceChromeVisibility(_:)` against every scenario and all 26 fields
/// in the canonical cross-platform `spec/ui-visibility.json` contract.
@Suite struct UiVisibilityTests {
    private struct LoadError: Error, CustomStringConvertible {
        let description: String
    }

    private struct RawInput: Decodable {
        let hasSpace: Bool?
        let isFeedSpace: Bool?
        let isAllFeedsView: Bool?
        let isLocked: Bool?
        let isWithheld: Bool?
        let isArchivedView: Bool?
        let isTemplatesView: Bool?
        let isScheduleView: Bool?
        let isBoardView: Bool?
        let viewOnly: Bool?
        let canPost: Bool?
        let isAdmin: Bool?
        let isSharedSpace: Bool?
        let hasPinLock: Bool?
        let hasArchivedInFeedSpace: Bool?
        let feedDefaultMode: String?
        let newsroomMode: String?
        let aiMcpEnabled: Bool?
        let canOpenAiSession: Bool?
    }

    private struct RawExpected: Decodable {
        let showFeedNewsroom: Bool
        let showFeedFilterBar: Bool
        let showGenericFilterBar: Bool
        let showSortMenu: Bool
        let showLayoutMenu: Bool
        let showComposer: Bool
        let showReadOnlyBar: Bool
        let showHeaderRefreshFeedButton: Bool
        let showHeaderFeedSettingsButton: Bool
        let showHeaderCallButtons: Bool
        let showHeaderAiSessionBadge: Bool
        let showHeaderNotifyButton: Bool
        let showHeaderLockButton: Bool
        let showHeaderSpaceMenu: Bool
        let showSpaceMenuSyncFeeds: Bool
        let showSpaceMenuCalls: Bool
        let showSpaceMenuNotify: Bool
        let showSpaceMenuRoomInfo: Bool
        let showSpaceMenuViewOnly: Bool
        let showSpaceMenuArchive: Bool
        let showSpaceMenuTrash: Bool
        let showSpaceMenuHistory: Bool
        let showSpaceMenuAiSession: Bool
        let showDayBadges: Bool
        let allowAsWriteOrImportTarget: Bool
        let defaultFeedReadFilter: String

        func toVisibility(context: String) throws -> SpaceChromeVisibility {
            let readFilter = try #require(
                FeedReadFilter(rawValue: defaultFeedReadFilter),
                "Unknown defaultFeedReadFilter '\(defaultFeedReadFilter)' in \(context)"
            )
            return SpaceChromeVisibility(
                showFeedNewsroom: showFeedNewsroom,
                showFeedFilterBar: showFeedFilterBar,
                showGenericFilterBar: showGenericFilterBar,
                showSortMenu: showSortMenu,
                showLayoutMenu: showLayoutMenu,
                showComposer: showComposer,
                showReadOnlyBar: showReadOnlyBar,
                showHeaderRefreshFeedButton: showHeaderRefreshFeedButton,
                showHeaderFeedSettingsButton: showHeaderFeedSettingsButton,
                showHeaderCallButtons: showHeaderCallButtons,
                showHeaderAiSessionBadge: showHeaderAiSessionBadge,
                showHeaderNotifyButton: showHeaderNotifyButton,
                showHeaderLockButton: showHeaderLockButton,
                showHeaderSpaceMenu: showHeaderSpaceMenu,
                showSpaceMenuSyncFeeds: showSpaceMenuSyncFeeds,
                showSpaceMenuCalls: showSpaceMenuCalls,
                showSpaceMenuNotify: showSpaceMenuNotify,
                showSpaceMenuRoomInfo: showSpaceMenuRoomInfo,
                showSpaceMenuViewOnly: showSpaceMenuViewOnly,
                showSpaceMenuArchive: showSpaceMenuArchive,
                showSpaceMenuTrash: showSpaceMenuTrash,
                showSpaceMenuHistory: showSpaceMenuHistory,
                showSpaceMenuAiSession: showSpaceMenuAiSession,
                showDayBadges: showDayBadges,
                allowAsWriteOrImportTarget: allowAsWriteOrImportTarget,
                defaultFeedReadFilter: readFilter
            )
        }
    }

    private struct Scenario: Decodable {
        let id: String
        let description: String
        let input: RawInput
        let expected: RawExpected
    }

    private struct VisibilitySpecFile: Decodable {
        let version: Int
        let defaults: RawInput
        let scenarios: [Scenario]
    }

    private static func loadSpec() throws -> VisibilitySpecFile {
        var dir = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
        while dir.path != "/" {
            let candidate = dir.appendingPathComponent("spec/ui-visibility.json")
            if FileManager.default.fileExists(atPath: candidate.path) {
                let data = try Data(contentsOf: candidate)
                return try JSONDecoder().decode(VisibilitySpecFile.self, from: data)
            }
            let parent = dir.deletingLastPathComponent()
            if parent == dir { break }
            dir = parent
        }
        throw LoadError(description: "Could not find spec/ui-visibility.json above \(#filePath)")
    }

    private static func buildInput(defaults: RawInput, override: RawInput, context: String) throws -> SpaceChromeInput {
        let defaultModeRaw = override.feedDefaultMode ?? defaults.feedDefaultMode ?? "for-you"
        let feedDefaultMode = try #require(
            FeedDefaultMode(rawValue: defaultModeRaw),
            "Unknown feedDefaultMode '\(defaultModeRaw)' in \(context)"
        )
        let newsroomRaw = override.newsroomMode ?? defaults.newsroomMode
        let newsroomMode: FeedNewsroomMode? = try newsroomRaw.map { raw in
            try #require(FeedNewsroomMode(rawValue: raw), "Unknown newsroomMode '\(raw)' in \(context)")
        }
        return SpaceChromeInput(
            hasSpace: override.hasSpace ?? defaults.hasSpace ?? true,
            isFeedSpace: override.isFeedSpace ?? defaults.isFeedSpace ?? false,
            isAllFeedsView: override.isAllFeedsView ?? defaults.isAllFeedsView ?? false,
            isLocked: override.isLocked ?? defaults.isLocked ?? false,
            isWithheld: override.isWithheld ?? defaults.isWithheld ?? false,
            isArchivedView: override.isArchivedView ?? defaults.isArchivedView ?? false,
            isTemplatesView: override.isTemplatesView ?? defaults.isTemplatesView ?? false,
            isScheduleView: override.isScheduleView ?? defaults.isScheduleView ?? false,
            isBoardView: override.isBoardView ?? defaults.isBoardView ?? false,
            viewOnly: override.viewOnly ?? defaults.viewOnly ?? false,
            canPost: override.canPost ?? defaults.canPost ?? true,
            isAdmin: override.isAdmin ?? defaults.isAdmin ?? true,
            isSharedSpace: override.isSharedSpace ?? defaults.isSharedSpace ?? false,
            hasPinLock: override.hasPinLock ?? defaults.hasPinLock ?? false,
            hasArchivedInFeedSpace: override.hasArchivedInFeedSpace ?? defaults.hasArchivedInFeedSpace ?? false,
            feedDefaultMode: feedDefaultMode,
            newsroomMode: newsroomMode,
            aiMcpEnabled: override.aiMcpEnabled ?? defaults.aiMcpEnabled ?? true,
            canOpenAiSession: override.canOpenAiSession ?? defaults.canOpenAiSession ?? true
        )
    }

    @Test func matchesEveryScenarioInUiVisibilitySpec() throws {
        let spec = try Self.loadSpec()
        #expect(spec.version == 1)
        #expect(spec.scenarios.count >= 17)

        for scenario in spec.scenarios {
            let input = try Self.buildInput(defaults: spec.defaults, override: scenario.input, context: scenario.id)
            let actual = resolveSpaceChromeVisibility(input)
            let expected = try scenario.expected.toVisibility(context: scenario.id)

            #expect(actual.showFeedNewsroom == expected.showFeedNewsroom, "\(scenario.id): showFeedNewsroom")
            #expect(actual.showFeedFilterBar == expected.showFeedFilterBar, "\(scenario.id): showFeedFilterBar")
            #expect(actual.showGenericFilterBar == expected.showGenericFilterBar, "\(scenario.id): showGenericFilterBar")
            #expect(actual.showSortMenu == expected.showSortMenu, "\(scenario.id): showSortMenu")
            #expect(actual.showLayoutMenu == expected.showLayoutMenu, "\(scenario.id): showLayoutMenu")
            #expect(actual.showComposer == expected.showComposer, "\(scenario.id): showComposer")
            #expect(actual.showReadOnlyBar == expected.showReadOnlyBar, "\(scenario.id): showReadOnlyBar")
            #expect(actual.showHeaderRefreshFeedButton == expected.showHeaderRefreshFeedButton, "\(scenario.id): showHeaderRefreshFeedButton")
            #expect(actual.showHeaderFeedSettingsButton == expected.showHeaderFeedSettingsButton, "\(scenario.id): showHeaderFeedSettingsButton")
            #expect(actual.showHeaderCallButtons == expected.showHeaderCallButtons, "\(scenario.id): showHeaderCallButtons")
            #expect(actual.showHeaderAiSessionBadge == expected.showHeaderAiSessionBadge, "\(scenario.id): showHeaderAiSessionBadge")
            #expect(actual.showHeaderNotifyButton == expected.showHeaderNotifyButton, "\(scenario.id): showHeaderNotifyButton")
            #expect(actual.showHeaderLockButton == expected.showHeaderLockButton, "\(scenario.id): showHeaderLockButton")
            #expect(actual.showHeaderSpaceMenu == expected.showHeaderSpaceMenu, "\(scenario.id): showHeaderSpaceMenu")
            #expect(actual.showSpaceMenuSyncFeeds == expected.showSpaceMenuSyncFeeds, "\(scenario.id): showSpaceMenuSyncFeeds")
            #expect(actual.showSpaceMenuCalls == expected.showSpaceMenuCalls, "\(scenario.id): showSpaceMenuCalls")
            #expect(actual.showSpaceMenuNotify == expected.showSpaceMenuNotify, "\(scenario.id): showSpaceMenuNotify")
            #expect(actual.showSpaceMenuRoomInfo == expected.showSpaceMenuRoomInfo, "\(scenario.id): showSpaceMenuRoomInfo")
            #expect(actual.showSpaceMenuViewOnly == expected.showSpaceMenuViewOnly, "\(scenario.id): showSpaceMenuViewOnly")
            #expect(actual.showSpaceMenuArchive == expected.showSpaceMenuArchive, "\(scenario.id): showSpaceMenuArchive")
            #expect(actual.showSpaceMenuTrash == expected.showSpaceMenuTrash, "\(scenario.id): showSpaceMenuTrash")
            #expect(actual.showSpaceMenuHistory == expected.showSpaceMenuHistory, "\(scenario.id): showSpaceMenuHistory")
            #expect(actual.showSpaceMenuAiSession == expected.showSpaceMenuAiSession, "\(scenario.id): showSpaceMenuAiSession")
            #expect(actual.showDayBadges == expected.showDayBadges, "\(scenario.id): showDayBadges")
            #expect(actual.allowAsWriteOrImportTarget == expected.allowAsWriteOrImportTarget, "\(scenario.id): allowAsWriteOrImportTarget")
            #expect(actual.defaultFeedReadFilter == expected.defaultFeedReadFilter, "\(scenario.id): defaultFeedReadFilter")
            #expect(actual == expected, "\(scenario.id): full visibility struct mismatch")
        }
    }

    @Test func feedSpacesNeverExposeNonFeedHostChrome() {
        for canPost in [true, false] {
            for isAdmin in [true, false] {
                for isShared in [true, false] {
                    for isBoard in [true, false] {
                        let vis = resolveSpaceChromeVisibility(
                            SpaceChromeInput(
                                hasSpace: true,
                                isFeedSpace: true,
                                isBoardView: isBoard,
                                canPost: canPost,
                                isAdmin: isAdmin,
                                isSharedSpace: isShared
                            )
                        )
                        #expect(vis.showComposer == false)
                        #expect(vis.showReadOnlyBar == false)
                        #expect(vis.showGenericFilterBar == false)
                        #expect(vis.showSortMenu == false)
                        #expect(vis.showLayoutMenu == false)
                        #expect(vis.showHeaderCallButtons == false)
                        #expect(vis.showHeaderAiSessionBadge == false)
                        #expect(vis.showHeaderNotifyButton == false)
                        #expect(vis.showSpaceMenuCalls == false)
                        #expect(vis.showSpaceMenuNotify == false)
                        #expect(vis.showSpaceMenuRoomInfo == isShared)
                        #expect(vis.showSpaceMenuViewOnly == false)
                        #expect(vis.showSpaceMenuHistory == false)
                        #expect(vis.showSpaceMenuAiSession == false)
                        #expect(vis.allowAsWriteOrImportTarget == false)
                        #expect(vis.showFeedNewsroom == true)
                        #expect(vis.showHeaderRefreshFeedButton == true)
                        #expect(vis.defaultFeedReadFilter == .unread)
                    }
                }
            }
        }
    }

    @Test func lockedOrWithheldSpacesNeverRevealChrome() {
        for isFeedSpace in [true, false] {
            for isLocked in [true, false] {
                for isWithheld in [true, false] where isLocked || isWithheld {
                    let vis = resolveSpaceChromeVisibility(
                        SpaceChromeInput(
                            hasSpace: true,
                            isFeedSpace: isFeedSpace,
                            isLocked: isLocked,
                            isWithheld: isWithheld,
                            isSharedSpace: true,
                            hasPinLock: true
                        )
                    )
                    #expect(vis.showFeedNewsroom == false)
                    #expect(vis.showFeedFilterBar == false)
                    #expect(vis.showGenericFilterBar == false)
                    #expect(vis.showComposer == false)
                    #expect(vis.showReadOnlyBar == false)
                    #expect(vis.showHeaderRefreshFeedButton == false)
                    #expect(vis.showHeaderCallButtons == false)
                    #expect(vis.showHeaderAiSessionBadge == false)
                    #expect(vis.showHeaderNotifyButton == false)
                    #expect(vis.showHeaderLockButton == false)
                    #expect(vis.showHeaderSpaceMenu == false)
                    #expect(vis.showDayBadges == false)
                    #expect(vis.allowAsWriteOrImportTarget == false)
                }
            }
        }
    }

    private static func makeVault(
        id: String,
        name: String,
        role: Vault.Role? = .owner,
        lock: Vault.Lock = .none,
        createdAt: Int64 = 100,
        chat: Vault.ChatSettings? = nil
    ) -> Vault {
        Vault(
            id: id,
            name: name,
            owner_id: "me",
            lock: lock,
            ai_access: .off,
            created_at: createdAt,
            pin: nil,
            hidden: false,
            role: role,
            members: 1,
            encryption: nil,
            waiting: nil,
            members_need_pin: nil,
            withheld: nil,
            ai_access_override: nil,
            notify: nil,
            chat: chat
        )
    }

    @Test func writeTargetAndForwardingExcludeFeedSpaces() {
        let personal = Self.makeVault(id: "v-personal", name: "Personal", role: .owner, createdAt: 100)
        let feed = Self.makeVault(
            id: "v-feed",
            name: "Taiwan Feeds",
            role: .owner,
            createdAt: 200,
            chat: Vault.ChatSettings(feed: Vault.FeedSettings(enabled: true))
        )
        let locked = Self.makeVault(id: "v-locked", name: "Diary", role: .owner, lock: .pin, createdAt: 300)
        let viewer = Self.makeVault(id: "v-viewer", name: "Read Only", role: .viewer, createdAt: 400)

        let lockedIds: Set<String> = ["v-locked"]
        #expect(isWriteOrImportTarget(personal, lockedVaults: lockedIds) == true)
        #expect(isWriteOrImportTarget(feed, lockedVaults: lockedIds) == false)
        #expect(isWriteOrImportTarget(locked, lockedVaults: lockedIds) == false)
        #expect(isWriteOrImportTarget(viewer, lockedVaults: lockedIds) == false)

        let destinations = Forwarding.destinations(vaults: [feed, locked, viewer, personal], locked: lockedIds)
        #expect(destinations.map(\.id) == ["v-personal"])
    }

    @Test func feedTimeRangeAndAllFeedsStreamFilter() throws {
        #expect(FeedTimeRange.all.durationMs == 0)
        #expect(FeedTimeRange.h1.durationMs == 3_600_000)
        #expect(FeedTimeRange.h3.durationMs == 10_800_000)
        #expect(FeedTimeRange.h6.durationMs == 21_600_000)
        #expect(FeedTimeRange.h12.durationMs == 43_200_000)
        #expect(FeedTimeRange.h24.durationMs == 86_400_000)
        #expect(FeedTimeRange.d3.durationMs == 259_200_000)
        #expect(FeedTimeRange.d7.durationMs == 604_800_000)
        #expect(FeedTimeRange.parse("6h") == .h6)
        #expect(FeedTimeRange.parse("unknown") == .all)

        let f = StreamFilter(sort: .newest, feeds: true, across: true)
        #expect(!f.mixesSpaces)
        #expect(f.isFiltered)
        #expect(f.journalPath.contains("feeds=1"))
        let encoded = try JSONEncoder().encode(f)
        let decoded = try JSONDecoder().decode(StreamFilter.self, from: encoded)
        #expect(decoded.feeds == true)
        #expect(decoded == f)
    }
}
