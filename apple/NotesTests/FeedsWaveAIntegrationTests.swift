import Foundation
@testable import Notes
@testable import NotesKit
import XCTest

@MainActor
final class FeedsWaveAIntegrationTests: XCTestCase {
    private var server: FakeNotesHttpServer!
    private var model: AppModel!

    override func setUp() async throws {
        server = try FakeNotesHttpServer()
        model = try await NotesTestEnv.startSignedIn(server: server)
    }

    override func tearDown() async throws {
        if let model, let server {
            FeedAutoSummarizeStore.shared.clear()
            await ShortMediaCache.shared.clear()
            await PttCommentThumbLoader.shared.clearCache()
            await NotesTestEnv.tearDown(model: model, server: server)
        }
    }

    func testFeedsSidebarTabAndFeedSpaceSettingsPersistence() async throws {
        let account = server.snapshot().account
        let feedSpace = FakeNotesHttpServer.makeVault(
            id: "v-feed-\(account.id)",
            name: "PTT Stock",
            ownerId: account.id,
            chat: Vault.ChatSettings(feed: Vault.FeedSettings(enabled: true))
        )
        let sharedSpace = FakeNotesHttpServer.makeVault(
            id: "v-shared-\(account.id)",
            name: "Team",
            ownerId: account.id,
            members: 2
        )
        server.withState { $0.vaults.append(contentsOf: [feedSpace, sharedSpace]) }
        await model.sync?.sync()
        try await NotesTestEnv.waitUntil { self.model.vault(feedSpace.id) != nil }

        // Sidebar tabs separate Feeds from Personal while All shows everything.
        XCTAssertEqual(model.folderTabs.map(\.id), ["all", "feeds", "shared", "personal"])
        let feedIds = FolderTab.spaces(in: FolderTab.feeds, model.shownVaults, model.chatFolders).map(\.id)
        let personalIds = FolderTab.spaces(in: FolderTab.personal, model.shownVaults, model.chatFolders).map(\.id)
        XCTAssertEqual(feedIds, [feedSpace.id])
        XCTAssertFalse(personalIds.contains(feedSpace.id))

        // Feed Space defaults to top-to-bottom newest-first page.
        let loadedFeedSpace = try XCTUnwrap(model.vault(feedSpace.id))
        let page = Page.forSpace(loadedFeedSpace, locked: false)
        if case .journal(let f) = page {
            XCTAssertEqual(f.sort, .newest)
            XCTAssertEqual(f.vaultId, feedSpace.id)
        } else {
            XCTFail("Expected journal page for Feed Space")
        }

        // Persist Reader & Dcard settings through VaultEncryption.save.
        var chat = loadedFeedSpace.chat ?? Vault.ChatSettings()
        chat.feed = Vault.FeedSettings(
            enabled: true,
            defaultMode: "latest",
            retentionDays: 30,
            mutedKeywords: ["spoiler"],
            mutedAuthors: ["@noisy"],
            calmMode: true,
            dcardBoards: ["tech_job", "stock"],
            dcardPostsPerBoard: 30,
            dcardAutoSyncMinutes: 60,
            dcardHotPrefetchLimit: 30
        )
        try await VaultEncryption(model: model).save(loadedFeedSpace, VaultChanges(chat: .some(chat.normalized)))
        try await NotesTestEnv.waitUntil { self.model.vault(feedSpace.id)?.chat?.feed?.retentionDays == 30 }

        let persisted = try XCTUnwrap(model.vault(feedSpace.id)?.chat?.feed)
        XCTAssertEqual(persisted.defaultMode, "latest")
        XCTAssertEqual(persisted.calmMode, true)
        XCTAssertEqual(persisted.mutedKeywords, ["spoiler"])
        XCTAssertEqual(persisted.mutedAuthors, ["noisy"])
        XCTAssertEqual(persisted.dcardBoards, ["tech_job", "stock"])
        XCTAssertEqual(persisted.dcardAutoSyncMinutes, 60)
    }

    func testFullFeedSourcesLifecyclePatchRotateClearAndOpml() async throws {
        let account = server.snapshot().account
        let feedSpace = FakeNotesHttpServer.makeVault(
            id: "v-sources-\(account.id)",
            name: "Newsroom",
            ownerId: account.id,
            chat: Vault.ChatSettings(feed: Vault.FeedSettings(enabled: true))
        )
        server.withState { $0.vaults.append(feedSpace) }
        await model.sync?.sync()

        // Create RSS, PTT, and Push bridge feeds.
        let rss = try await model.api.createRssFeed(vaultId: feedSpace.id, url: "https://blog.example.com/rss.xml", platform: "rss", title: "Example Blog", intervalMinutes: 60)
        XCTAssertEqual(rss.imported, 3)

        let ptt = try await model.api.createPttBoardFeed(vaultId: feedSpace.id, pttBoard: "Stock", minPush: 30, skipAnnouncements: true, titleTags: ["標的"])
        XCTAssertEqual(ptt.feed.platform, "ptt")

        let push = try await model.api.createPushBridge(vaultId: feedSpace.id, platform: "dcard", title: "Dcard Bridge")
        XCTAssertEqual(push.token, "push_tok_initial")
        XCTAssertNotNil(push.pushUrl)

        // Pause, edit PTT filter, and rotate push token via PATCH.
        let paused = try await model.api.updateSpaceFeed(vaultId: feedSpace.id, feedId: rss.feed.id, patch: SpaceFeedPatch(paused: true))
        XCTAssertTrue(paused.feed.paused)

        let updatedPtt = try await model.api.updateSpaceFeed(vaultId: feedSpace.id, feedId: ptt.feed.id, patch: SpaceFeedPatch(minPush: 50))
        XCTAssertEqual(FeedDisplay.parsePttFeedUrlFilters(updatedPtt.feed.url).minPush, 50)

        let rotated = try await model.api.updateSpaceFeed(vaultId: feedSpace.id, feedId: push.feed.id, patch: SpaceFeedPatch(rotateToken: true))
        XCTAssertEqual(rotated.token, "push_tok_rotated")

        // Sync & Clear posts (preserving pinned).
        let synced = try await model.api.syncSpaceFeedNow(vaultId: feedSpace.id, feedId: ptt.feed.id)
        XCTAssertEqual(synced.imported, 2)

        let cleared = try await model.api.clearSpaceFeedEntries(vaultId: feedSpace.id, keepPinned: true)
        XCTAssertEqual(cleared.cleared, 5)
        XCTAssertEqual(cleared.keptPinned, 2)

        // OPML export & re-import parse.
        let listed = try await model.api.listSpaceFeeds(vaultId: feedSpace.id)
        XCTAssertEqual(listed.count, 3)
        let exportedXml = FeedOpml.build(title: feedSpace.name, feeds: listed)
        let parsed = FeedOpml.parse(exportedXml)
        XCTAssertEqual(parsed.count, 2) // rss + ptt (push has no url)

        try await model.api.deleteSpaceFeed(vaultId: feedSpace.id, feedId: rss.feed.id)
        let afterDelete = try await model.api.listSpaceFeeds(vaultId: feedSpace.id)
        XCTAssertEqual(afterDelete.count, 2)
    }

    func testShortMediaResolveDcardSummaryTasteProfileAndPerAccountReadState() async throws {
        // 1. ShortMedia auto-unlock + manual password fallback.
        let locked = try await model.api.resolveShortMedia(url: "https://lurl.cc/AbCd123", candidatePasswords: ["0101"])
        XCTAssertEqual(locked.status, "password_required")

        let unlocked = try await model.api.resolveShortMedia(url: "https://lurl.cc/AbCd123", password: "1221")
        XCTAssertEqual(unlocked.status, "ok")
        XCTAssertEqual(unlocked.unlockedWith, "1221")
        XCTAssertEqual(unlocked.images, ["https://cdn.example.com/unlocked.jpg"])

        // 2. Dcard AI comment summary.
        let summary = try await model.api.summarizeDcardComments(cardId: "card-dcard-1")
        XCTAssertEqual(summary.commentCount, 12)
        XCTAssertFalse(summary.summary.isEmpty)

        // 3. Feed algorithm digest fetch & taste profile save.
        let digest = try await model.api.fetchFeedDigest(limit: 1)
        XCTAssertTrue(digest.aiAvailable)
        let savedProfile = try await model.api.saveFeedTasteProfile(
            FeedTasteProfilePatch(
                interestPrompt: "Swift and distributed systems",
                sourceWeights: ["ptt:Stock": 2.0],
                serendipity: 0.25,
                autoDigest: true,
                morningBriefingHour: .some(8)
            )
        )
        XCTAssertEqual(savedProfile.interestPrompt, "Swift and distributed systems")
        XCTAssertEqual(savedProfile.serendipity, 0.25, accuracy: 0.001)
        XCTAssertEqual(savedProfile.morningBriefingHour, 8)
        XCTAssertEqual(savedProfile.sourceWeights?["ptt:Stock"], 2.0)

        let clearedHour = try await model.api.saveFeedTasteProfile(FeedTasteProfilePatch(morningBriefingHour: .some(nil)))
        XCTAssertNil(clearedHour.morningBriefingHour)

        // 4. Per-account FeedReadState tracking.
        XCTAssertFalse(model.isFeedCardRead("feed-card-1"))
        model.markFeedCardRead("feed-card-1")
        XCTAssertTrue(model.isFeedCardRead("feed-card-1"))
        model.markFeedCardUnread("feed-card-1")
        XCTAssertFalse(model.isFeedCardRead("feed-card-1"))
    }

    func testAutoSummarizePostsTastePersistenceEnrichForceAndCacheIsolation() async throws {
        let accountId = model.accountId

        // 1. Persist autoSummarizePosts & per-board sources via PUT /api/feeds/taste.
        let saved = try await model.api.saveFeedTasteProfile(
            FeedTasteProfilePatch(
                lang: "zh-Hant",
                autoSummarizePosts: true,
                autoSummarizePostSources: ["ptt:stock", "dcard:tech_job"],
                autoSummarizeComments: true,
                autoSummarizeSources: ["ptt:stock"]
            )
        )
        XCTAssertEqual(saved.autoSummarizePosts, true)
        XCTAssertEqual(saved.autoSummarizePostSources, ["ptt:stock", "dcard:tech_job"])
        XCTAssertEqual(saved.autoSummarizeComments, true)
        XCTAssertEqual(saved.autoSummarizeSources, ["ptt:stock"])

        // 2. Call POST /api/feeds/digest/enrich both cached and with force: true.
        let cachedRes = try await model.api.enrichFeedDigest(
            cardIds: ["card-feed-1"],
            vaultId: "v-feed",
            lang: "zh-Hant",
            maxItems: 1,
            force: false
        )
        XCTAssertEqual(cachedRes.enriched.count, 1)
        XCTAssertEqual(cachedRes.cacheHits, 1)
        XCTAssertEqual(cachedRes.freshCount, 0)

        let forcedRes = try await model.api.enrichFeedDigest(
            cardIds: ["card-feed-1"],
            vaultId: "v-feed",
            lang: "zh-Hant",
            maxItems: 1,
            force: true
        )
        XCTAssertEqual(forcedRes.cacheHits, 0)
        XCTAssertEqual(forcedRes.freshCount, 1)
        let calls = server.snapshot().feedEnrichCalls
        XCTAssertEqual(calls.count, 2)
        XCTAssertEqual(calls[0].force, false)
        XCTAssertEqual(calls[1].force, true)
        XCTAssertEqual(calls[1].lang, "zh-Hant")

        // 3. FeedAutoSummarizeStore language-aware caching, language switch invalidation, and vault-lock purging.
        let store = FeedAutoSummarizeStore.shared
        store.clear()
        store.updatePrefs(accountId: accountId, profile: saved)
        store.putCachedCardAiBatch(accountId: accountId, items: forcedRes.enriched)

        XCTAssertNotNil(store.cachedCardAi(accountId: accountId, cardId: "card-feed-1", expectedLang: "zh-Hant"))
        XCTAssertNil(store.cachedCardAi(accountId: accountId, cardId: "card-feed-1", expectedLang: "en"))
        XCTAssertNil(store.cachedCardAi(accountId: "other-account", cardId: "card-feed-1", expectedLang: "zh-Hant"))

        // Locking the vault purges cached summaries belonging to that vault.
        store.purgeLockedVaults(["v-feed"])
        XCTAssertNil(store.cachedCardAi(accountId: accountId, cardId: "card-feed-1", expectedLang: "zh-Hant"))

        // Switching digest language invalidates cached summaries for that account.
        store.putCachedCardAiBatch(accountId: accountId, items: forcedRes.enriched)
        XCTAssertNotNil(store.cachedCardAi(accountId: accountId, cardId: "card-feed-1", expectedLang: "zh-Hant"))
        var switched = saved
        switched.lang = "en"
        store.updatePrefs(accountId: accountId, profile: switched)
        XCTAssertNil(store.cachedCardAi(accountId: accountId, cardId: "card-feed-1", expectedLang: "zh-Hant"))
    }
}
