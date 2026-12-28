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
        FeedSignalsStore.shared.setAccount("")
        if let model, let server {
            FeedAutoSummarizeStore.shared.clear()
            FeedInteractionsStore.shared.clear()
            FeedDigestCacheStore.shared.clear()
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
        let digest = try await model.api.fetchFeedDigest(limit: 1, privateSpaces: [])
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

    /// Verifies Wave B Like/Save interaction store hydration, optimistic rollback on failure,
    /// cross-account isolation, lock purging, configuredSources decoding, and E2EE/PIN/view-only fail-closed gating.
    func testFeedsWaveBLikeSaveInteractionsRollbackAndConfiguredSources() async throws {
        let accountId = model.accountId
        let api = model.api

        server.withState { s in
            s.feedVotes["card-1"] = 1
            s.feedSaved["card-1"] = 1_760_000_000_000
            s.feedConfiguredSources = [
                FeedConfiguredSource(vaultId: "v-ptt", key: "ptt:stock"),
                FeedConfiguredSource(vaultId: "v-dcard", key: "dcard:tech_job"),
            ]
        }

        // Verify GET /api/feeds/digest returns configuredSources + saved + votes.
        let digest = try await api.fetchFeedDigest(vaultId: "v-ptt", limit: 20, privateSpaces: [])
        XCTAssertEqual(digest.configuredSources, [
            FeedConfiguredSource(vaultId: "v-ptt", key: "ptt:stock"),
            FeedConfiguredSource(vaultId: "v-dcard", key: "dcard:tech_job"),
        ])
        XCTAssertEqual(digest.saved?["card-1"], 1_760_000_000_000)

        let interactions = FeedInteractionsStore.shared
        interactions.clear()
        defer { interactions.clear() }

        // 1. Hydrate from GET /api/feeds/digest.
        await interactions.ensureHydrated(accountId: accountId, vaultId: "v-ptt", privateSpaces: [], api: api, isCurrentAccount: { true })
        XCTAssertEqual(interactions.vote(accountId: accountId, cardId: "card-1"), 1)
        XCTAssertTrue(interactions.isSaved(accountId: accountId, cardId: "card-1"))
        XCTAssertFalse(interactions.isSaved(accountId: "other-account", cardId: "card-1"))

        // 2. Optimistic Save + confirmed persistence.
        interactions.setSaved(accountId: accountId, cardId: "card-2", nextSaved: true, api: api, isCurrentAccount: { true })
        XCTAssertTrue(interactions.isSaved(accountId: accountId, cardId: "card-2"))
        try await NotesTestEnv.waitUntil { (self.server.snapshot().feedSaved["card-2"] ?? 0) > 0 }
        XCTAssertTrue(interactions.isSaved(accountId: accountId, cardId: "card-2"))

        // 3. Failure rolls back Save and Like to last confirmed state.
        server.withState { $0.failNextFeedFeedback = true }
        interactions.setSaved(accountId: accountId, cardId: "card-2", nextSaved: false, api: api, isCurrentAccount: { true })
        XCTAssertFalse(interactions.isSaved(accountId: accountId, cardId: "card-2"))
        try await NotesTestEnv.waitUntil { interactions.isSaved(accountId: accountId, cardId: "card-2") }

        server.withState { $0.failNextFeedFeedback = true }
        interactions.setVote(accountId: accountId, cardId: "card-1", nextVote: 0, api: api, isCurrentAccount: { true })
        XCTAssertEqual(interactions.vote(accountId: accountId, cardId: "card-1"), 0)
        try await NotesTestEnv.waitUntil { interactions.vote(accountId: accountId, cardId: "card-1") == 1 }

        // 4. Locking vault purges interactions & remembered top post for that vault.
        interactions.rememberTopFeedCard(accountId: accountId, vaultId: "v-ptt", cardId: "card-1")
        XCTAssertEqual(interactions.topFeedCardIds(accountId: accountId)["v-ptt"], "card-1")
        interactions.purgeLockedVaults(["v-ptt"]) { cid in cid == "card-1" ? "v-ptt" : "v-other" }
        XCTAssertEqual(interactions.vote(accountId: accountId, cardId: "card-1"), 0)
        XCTAssertFalse(interactions.isSaved(accountId: accountId, cardId: "card-1"))
        XCTAssertNil(interactions.topFeedCardIds(accountId: accountId)["v-ptt"])
        XCTAssertTrue(interactions.isSaved(accountId: accountId, cardId: "card-2"))

        // 5. E2EE, PIN-locked, hidden, Cloud-AI-off, and view-only fail-closed gating.
        let openVault = Vault(id: "v-open", name: "Feeds", owner_id: accountId, lock: .none, ai_access: .write, created_at: 1, pin: nil, hidden: false, role: .owner, members: 1)
        let encVault = Vault(id: "v-enc", name: "Secret", owner_id: accountId, lock: .pin, ai_access: .off, created_at: 1, pin: nil, hidden: false, role: .owner, members: 1, encryption: .object(["v": .int(1)]))
        let pinVault = Vault(id: "v-pin", name: "PIN", owner_id: accountId, lock: .pin, ai_access: .write, created_at: 1, pin: nil, hidden: false, role: .owner, members: 1)
        let hiddenVault = Vault(id: "v-hid", name: "Hidden", owner_id: accountId, lock: .none, ai_access: .write, created_at: 1, pin: nil, hidden: true, role: .owner, members: 1)
        let noAiVault = Vault(id: "v-noai", name: "NoAI", owner_id: accountId, lock: .none, ai_access: .write, created_at: 1, pin: nil, hidden: false, role: .owner, members: 1, cloud_translate: false)
        let card = Card(
            id: "c-live",
            vaultId: "v-open",
            updatedAt: 1,
            deleted: false,
            seq: 5,
            payload: [
                "type": .string("note"),
                "title": .string("Hello"),
                "content": Doc.empty,
                "tags": .array([]),
                "createdAt": .int(1),
                "feed": CardFeedSource(platform: "ptt").json,
            ]
        )
        XCTAssertTrue(FeedInteractionsStore.canInteract(card: card, vault: openVault, viewOnly: false, lockedVaults: []))
        XCTAssertFalse(FeedInteractionsStore.canInteract(card: card, vault: openVault, viewOnly: true, lockedVaults: []))
        XCTAssertFalse(FeedInteractionsStore.canInteract(card: card, vault: openVault, viewOnly: false, lockedVaults: ["v-open"]))
        XCTAssertFalse(FeedInteractionsStore.canInteract(card: card, vault: encVault, viewOnly: false, lockedVaults: []))
        XCTAssertTrue(FeedInteractionsStore.canInteract(card: card, vault: pinVault, viewOnly: false, lockedVaults: []))
        XCTAssertFalse(FeedInteractionsStore.canInteract(card: card, vault: pinVault, viewOnly: false, lockedVaults: [pinVault.id]))
        XCTAssertTrue(FeedInteractionsStore.canInteract(card: card, vault: hiddenVault, viewOnly: false, lockedVaults: []))
        XCTAssertFalse(FeedInteractionsStore.canInteract(card: card, vault: hiddenVault, viewOnly: false, lockedVaults: [hiddenVault.id]))
        XCTAssertFalse(FeedInteractionsStore.canInteract(card: card, vault: noAiVault, viewOnly: false, lockedVaults: []))
    }

    func testPr135DestructiveDeleteUrlsNeverHitServerOrThumbLoader() async throws {
        let deleteUrl = "https://drrop.cc/d/SecretDeleteToken"
        let encodedDeleteUrl = "https://drrop.cc/d%2fSecretDeleteToken"
        let queryDeleteUrl = "https://oktw.cc/AbCd123?action=delete"

        // ServerAPI.unfurl returns bare LinkPreview without calling /api/unfurl
        let unfurled = try await model.api.unfurl(deleteUrl)
        XCTAssertEqual(unfurled.url, deleteUrl)
        XCTAssertNil(unfurled.title)

        // LinkPreviews.preview returns nil without calling server
        let preview = await LinkPreviews.shared.preview(encodedDeleteUrl, api: model.api)
        XCTAssertNil(preview)

        // fetchPicture, fetchWebPicture, resolveShortMedia, clipWebUrl all throw locally without touching the server
        do {
            _ = try await model.api.fetchPicture(deleteUrl)
            XCTFail("Expected fetchPicture to reject destructive URL")
        } catch {}
        do {
            _ = try await model.api.fetchWebPicture(url: encodedDeleteUrl)
            XCTFail("Expected fetchWebPicture to reject destructive URL")
        } catch {}
        do {
            _ = try await model.api.resolveShortMedia(url: queryDeleteUrl)
            XCTFail("Expected resolveShortMedia to reject destructive URL")
        } catch {}
        do {
            _ = try await model.api.clipWebUrl(url: deleteUrl)
            XCTFail("Expected clipWebUrl to reject destructive URL")
        } catch {}

        // PttCommentThumbLoader refuses destructive URL before issuing direct or proxied GET
        let thumb = await PttCommentThumbLoader.shared.load(url: URL(string: deleteUrl)!, proxyAPI: model.api)
        XCTAssertNil(thumb)
        XCTAssertTrue(server.snapshot().fetchImageCalls.isEmpty)
    }

    func testPr130SwrFeedCacheAndDetailSummaryRoundTrip() async throws {
        let account = server.snapshot().account
        let feedSpace = FakeNotesHttpServer.makeVault(
            id: "v-swr-\(account.id)",
            name: "Feeds SWR",
            ownerId: account.id,
            chat: Vault.ChatSettings(feed: Vault.FeedSettings(enabled: true))
        )
        let aiItem = FeedCardAi(
            cardId: "card-swr-1",
            vaultId: feedSpace.id,
            lang: "en",
            labels: ["Tech"],
            summary: "1-line TL;DR",
            detailSummary: "• First key point\n• Second key point",
            clusterKey: "k-swr",
            clusterTitle: "Cluster",
            kind: "news",
            quality: 5,
            entities: [],
            updatedAt: 1_760_000_000_000
        )
        server.withState {
            $0.vaults.append(feedSpace)
            $0.feedEnrichments = [aiItem]
            $0.feedTasteProfile.lang = "en"
        }
        await model.sync?.sync()
        try await NotesTestEnv.waitUntil { self.model.vault(feedSpace.id) != nil }
        let loadedVault = try XCTUnwrap(model.vault(feedSpace.id))

        // First visit populates SWR cache and hydrates detailSummary
        await FeedDigestCacheStore.shared.revalidateIfNeeded(
            accountId: account.id,
            vault: loadedVault,
            lockedVaults: [],
            api: model.api,
            expectedLang: "en",
            privateSpaces: [],
            force: false,
            isCurrentAccount: { self.model.accountId == account.id }
        )
        let cached = try XCTUnwrap(FeedDigestCacheStore.shared.entry(accountId: account.id, vaultId: feedSpace.id, expectedLang: "en"))
        XCTAssertEqual(cached.enrichments["card-swr-1"]?.detailSummary, "• First key point\n• Second key point")
        let callsAfterFirst = server.snapshot().feedDigestCalls
        XCTAssertEqual(callsAfterFirst, 1)

        // Second visit within 30s TTL skips redundant network call
        await FeedDigestCacheStore.shared.revalidateIfNeeded(
            accountId: account.id,
            vault: loadedVault,
            lockedVaults: [],
            api: model.api,
            expectedLang: "en",
            privateSpaces: [],
            force: false,
            isCurrentAccount: { self.model.accountId == account.id }
        )
        XCTAssertEqual(server.snapshot().feedDigestCalls, callsAfterFirst)

        // Explicit force refresh revalidates
        await FeedDigestCacheStore.shared.revalidateIfNeeded(
            accountId: account.id,
            vault: loadedVault,
            lockedVaults: [],
            api: model.api,
            expectedLang: "en",
            privateSpaces: [],
            force: true,
            isCurrentAccount: { self.model.accountId == account.id }
        )
        XCTAssertEqual(server.snapshot().feedDigestCalls, callsAfterFirst + 1)

        // Clearing vault wipes cached space entry
        FeedDigestCacheStore.shared.clearForVault(accountId: account.id, vaultId: feedSpace.id)
        XCTAssertNil(FeedDigestCacheStore.shared.entry(accountId: account.id, vaultId: feedSpace.id, expectedLang: "en"))
    }

    /// An unlocked PIN space's feed has AI like any other, but its summaries never reach the device, and go when it locks;
    /// another PIN space still unlocked keeps its own.
    func testPinFeedSummariesStayInMemoryAndGoOnLock() async throws {
        let account = server.snapshot().account
        func pinFeed(_ name: String) -> Vault {
            FakeNotesHttpServer.makeVault(
                id: "v-\(name)-\(account.id)", name: name, ownerId: account.id, lock: .pin,
                chat: Vault.ChatSettings(feed: Vault.FeedSettings(enabled: true, summaryLang: "en"))
            )
        }
        let secret = pinFeed("secret"), other = pinFeed("other")
        func summary(_ vault: Vault) -> FeedCardAi {
            FeedCardAi(
                cardId: "card-\(vault.name)", vaultId: vault.id, lang: "en", labels: ["Tech"], summary: "Summary of \(vault.name)",
                clusterKey: "k", clusterTitle: "C", kind: "news", quality: 5, entities: [], updatedAt: 1_760_000_000_000
            )
        }
        server.withState {
            $0.vaults.append(contentsOf: [secret, other])
            $0.feedTasteProfile.lang = "en"
        }
        await model.sync?.sync()
        try await NotesTestEnv.waitUntil { self.model.vault(secret.id) != nil && self.model.vault(other.id) != nil }
        XCTAssertEqual(model.unlockedPrivateFeeds, [])

        let store = FeedDigestCacheStore.shared
        func load(_ id: String) async throws {
            let vault = try XCTUnwrap(model.vault(id))
            server.withState { $0.feedEnrichments = [summary(id == secret.id ? secret : other)] }
            await store.revalidateIfNeeded(
                accountId: account.id, vault: vault, lockedVaults: model.lockedVaults, api: model.api, expectedLang: "en",
                privateSpaces: model.unlockedPrivateFeeds, force: true, isCurrentAccount: { self.model.accountId == account.id }
            )
        }
        func shown(_ vault: Vault) -> String? {
            store.entry(accountId: account.id, vaultId: vault.id)?.enrichments["card-\(vault.name)"]?.summary
        }
        // Locked: not even asked for.
        let before = server.snapshot().feedDigestCalls
        try await load(secret.id)
        XCTAssertEqual(server.snapshot().feedDigestCalls, before)
        XCTAssertNil(shown(secret))

        await model.open(secret.id)
        await model.open(other.id)
        XCTAssertEqual(Set(model.unlockedPrivateFeeds), [secret.id, other.id])
        try await load(secret.id)
        try await load(other.id)
        XCTAssertEqual(shown(secret), "Summary of secret")
        XCTAssertEqual(shown(other), "Summary of other")
        let sent = try XCTUnwrap(server.snapshot().feedDigestPrivate.last ?? nil)
        XCTAssertTrue(sent.contains(secret.id) && sent.contains(other.id), sent)
        XCTAssertNil(UserDefaults.standard.data(forKey: AppBuild.kept("feedDigestCache.v1:\(account.id)")))

        model.lock(secret.id)
        XCTAssertNil(shown(secret))
        XCTAssertEqual(shown(other), "Summary of other")
        XCTAssertEqual(model.unlockedPrivateFeeds, [other.id])
    }

    func testWaveCImplicitSignalsBatchRefetchBriefingAskAndLogs() async throws {
        let account = try XCTUnwrap(model.account)
        let feedSpace = FakeNotesHttpServer.makeVault(
            id: "v-wavec-\(account.id)",
            name: "Wave C Feeds",
            ownerId: account.id,
            chat: Vault.ChatSettings(feed: Vault.FeedSettings(enabled: true, summaryLang: "ja"))
        )
        let logItem = FeedFetchLogItem(
            id: "log-1",
            at: 1_760_000_000_000,
            kind: "post",
            platform: "ptt",
            target: "PTT Stock",
            source: "refetch",
            status: "ok",
            imported: 0,
            updated: 1,
            count: 7,
            message: nil
        )
        server.withState {
            $0.vaults.append(feedSpace)
            $0.feedLogsByVault[feedSpace.id] = [logItem]
        }
        await model.sync?.sync()
        try await NotesTestEnv.waitUntil { self.model.vault(feedSpace.id) != nil }

        // 1. Batched implicit signals: expand_summary suppresses skip and flushes cleanly
        FeedSignalsStore.shared.setAccount(account.id)
        FeedSignalsStore.shared.queue(
            accountId: account.id,
            cardId: "card-sig-1",
            signal: "expand_summary",
            api: model.api,
            isCurrentAccount: { self.model.accountId == account.id }
        )
        // Skip on already-engaged card is ignored
        FeedSignalsStore.shared.queue(
            accountId: account.id,
            cardId: "card-sig-1",
            signal: "skip",
            api: model.api,
            isCurrentAccount: { self.model.accountId == account.id }
        )
        FeedSignalsStore.shared.flushNow()
        try await NotesTestEnv.waitUntil { !self.server.snapshot().feedBatchEvents.isEmpty }
        let batches = server.snapshot().feedBatchEvents
        XCTAssertEqual(batches.first, [FeedFeedbackEvent(cardId: "card-sig-1", signal: "expand_summary")])
        FeedSignalsStore.shared.setAccount("")

        // 2. Refetch card, Briefing, Ask My Feed, and Fetch Logs endpoints
        let refetched = try await model.api.refetchFeedCard(vaultId: feedSpace.id, cardId: "card-ptt-1")
        XCTAssertTrue(refetched.ok)
        XCTAssertEqual(refetched.commentCount, 7)

        let briefingRes = try await model.api.fetchFeedBriefing(windowKey: "7d", vaultId: feedSpace.id, lang: "ja", force: true)
        XCTAssertEqual(briefingRes.briefing.lang, "ja")
        XCTAssertEqual(briefingRes.briefing.cached, false)

        let askRes = try await model.api.askMyFeed(question: "What happened?", windowKey: "30d", vaultId: feedSpace.id, lang: "ja")
        XCTAssertEqual(askRes.citations.first?.cardId, "card-ask-1")

        let logsBefore = try await model.api.listSpaceFeedLogs(vaultId: feedSpace.id)
        XCTAssertEqual(logsBefore.count, 1)
        try await model.api.clearSpaceFeedLogs(vaultId: feedSpace.id)
        let logsAfter = try await model.api.listSpaceFeedLogs(vaultId: feedSpace.id)
        XCTAssertTrue(logsAfter.isEmpty)

        // 3. Entry reminder notification identifier recognition
        XCTAssertTrue(Reminders.isManagedReminderId("due:c1"))
        XCTAssertTrue(Reminders.isManagedReminderId("erem:r1"))
        XCTAssertFalse(Reminders.isManagedReminderId("chat:v1:123"))
    }

    func testFeedSpaceMenuVisibilityAndWriteTargetExclusions() async throws {
        let account = server.snapshot().account
        let feedAdmin = FakeNotesHttpServer.makeVault(
            id: "v-feed-admin-\(account.id)",
            name: "Taiwan Feeds",
            ownerId: account.id,
            role: .owner,
            members: 2,
            chat: Vault.ChatSettings(feed: Vault.FeedSettings(enabled: true))
        )
        let feedViewer = FakeNotesHttpServer.makeVault(
            id: "v-feed-viewer-\(account.id)",
            name: "Shared Feeds",
            ownerId: "other-owner",
            role: .viewer,
            members: 2,
            chat: Vault.ChatSettings(feed: Vault.FeedSettings(enabled: true))
        )
        let normalShared = FakeNotesHttpServer.makeVault(
            id: "v-normal-shared-\(account.id)",
            name: "Family",
            ownerId: account.id,
            role: .owner,
            members: 2
        )
        server.withState { st in
            st.vaults.append(contentsOf: [feedAdmin, feedViewer, normalShared])
        }
        await model.sync?.sync()
        try await NotesTestEnv.waitUntil {
            self.model.vault(feedAdmin.id) != nil && self.model.vault(feedViewer.id) != nil && self.model.vault(normalShared.id) != nil
        }

        let window = WindowState(persistsTabs: false)
        let loadedAdmin = try XCTUnwrap(model.vault(feedAdmin.id))
        let loadedViewer = try XCTUnwrap(model.vault(feedViewer.id))
        let loadedNormal = try XCTUnwrap(model.vault(normalShared.id))

        let adminIds = Set(SpaceMenuButton.menuItems(
            vault: loadedAdmin,
            model: model,
            window: window,
            includeCalls: true,
            onNotify: {},
            onRoomInfo: {},
            onSyncFeeds: {}
        ).map(\.id))
        XCTAssertTrue(adminIds.contains("sync-feeds"))
        XCTAssertTrue(adminIds.contains("trash"))
        XCTAssertTrue(adminIds.contains("settings"))
        XCTAssertFalse(adminIds.contains("view-only"))
        XCTAssertFalse(adminIds.contains("history"))
        XCTAssertFalse(adminIds.contains("archive"))
        XCTAssertFalse(adminIds.contains("call-voice"))
        XCTAssertFalse(adminIds.contains("call-video"))
        XCTAssertFalse(adminIds.contains("notify"))
        XCTAssertTrue(adminIds.contains("room-info"))
        XCTAssertFalse(adminIds.contains("ai-temp-session"))

        let viewerIds = Set(SpaceMenuButton.menuItems(
            vault: loadedViewer,
            model: model,
            window: window,
            includeCalls: true,
            onNotify: {},
            onRoomInfo: {},
            onSyncFeeds: {}
        ).map(\.id))
        XCTAssertFalse(viewerIds.contains("sync-feeds"))
        XCTAssertFalse(viewerIds.contains("view-only"))
        XCTAssertFalse(viewerIds.contains("history"))
        XCTAssertFalse(viewerIds.contains("archive"))
        XCTAssertTrue(viewerIds.contains("room-info"))
        XCTAssertTrue(viewerIds.contains("trash"))
        XCTAssertTrue(viewerIds.contains("settings"))

        let normalIds = Set(SpaceMenuButton.menuItems(
            vault: loadedNormal,
            model: model,
            window: window,
            includeCalls: true,
            onNotify: {},
            onRoomInfo: {},
            onSyncFeeds: {}
        ).map(\.id))
        XCTAssertFalse(normalIds.contains("sync-feeds"))
        XCTAssertTrue(normalIds.contains("view-only"))
        XCTAssertTrue(normalIds.contains("archive"))
        XCTAssertTrue(normalIds.contains("history"))
        XCTAssertTrue(normalIds.contains("notify"))
        XCTAssertTrue(normalIds.contains("room-info"))

        // Legacy archived entry in a Feed Space unlocks the Archive menu item.
        server.withState { st in
            st.seq += 1
            st.records["archived-feed-card"] = CardRecord(
                id: "archived-feed-card",
                vault_id: feedAdmin.id,
                updated_at: 5_000,
                deleted: false,
                seq: st.seq,
                payload: #"{"type":"note","title":"Old feed post","archived":true,"tags":[],"content":{"type":"doc"}}"#
            )
        }
        await model.sync?.sync()
        try await NotesTestEnv.waitUntil { self.model.card("archived-feed-card")?.archived == true }
        let adminWithArchiveIds = Set(SpaceMenuButton.menuItems(
            vault: loadedAdmin,
            model: model,
            window: window,
            onSyncFeeds: {}
        ).map(\.id))
        XCTAssertTrue(adminWithArchiveIds.contains("archive"))

        // Write/move/forward/tag pickers exclude Feed Spaces.
        XCTAssertFalse(isWriteOrImportTarget(loadedAdmin, lockedVaults: model.lockedVaults))
        XCTAssertFalse(isWriteOrImportTarget(loadedViewer, lockedVaults: model.lockedVaults))
        XCTAssertTrue(isWriteOrImportTarget(loadedNormal, lockedVaults: model.lockedVaults))
        XCTAssertFalse(TagEdits.homes(model).contains(where: { $0.id == feedAdmin.id || $0.id == feedViewer.id }))
        XCTAssertFalse(Forwarding.destinations(vaults: model.vaults, locked: model.lockedVaults).contains(where: { $0.id == feedAdmin.id || $0.id == feedViewer.id }))

        // Global More -> Feeds hub routes cleanly.
        let feedsDest = Page.destination("feeds")
        if case .journal(let f) = feedsDest.page {
            XCTAssertTrue(f.feeds)
            XCTAssertFalse(f.mixesSpaces)
        } else {
            XCTFail("Expected feeds destination to route to journal with feeds=true")
        }
    }
}
