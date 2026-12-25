package dev.notesapp.core

import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import java.io.File
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertTrue

/**
 * Validates Android `:core` `resolveSpaceChromeVisibility` against every scenario in `spec/ui-visibility.json`
 * so Android, Apple, and Web Desktop host-screen visibility rules can never drift apart.
 */
class UiVisibilityTest {
    private fun loadUiVisibilitySpec(): JsonElement {
        val start = File(System.getProperty("user.dir")).canonicalFile
        val file = generateSequence(start) { it.parentFile }
            .firstNotNullOfOrNull { File(it, "spec/ui-visibility.json").takeIf(File::isFile) }
            ?: error("Could not find spec/ui-visibility.json above $start")
        return json.parseToJsonElement(file.readText())
    }

    private fun requireBool(obj: JsonObject, key: String, ctx: String): Boolean =
        assertNotNull(obj[key]?.bool, "Missing/invalid boolean '$key' in $ctx")

    private fun requireStr(obj: JsonObject, key: String, ctx: String): String =
        assertNotNull(obj[key]?.str, "Missing/invalid string '$key' in $ctx")

    private fun parseInput(defaults: JsonObject, override: JsonObject, ctx: String): SpaceChromeInput {
        val merged = JsonObject(defaults + override)
        val newsroomRaw = merged["newsroomMode"]?.takeUnless { it is JsonNull }?.str
        return SpaceChromeInput(
            hasSpace = requireBool(merged, "hasSpace", ctx),
            isFeedSpace = requireBool(merged, "isFeedSpace", ctx),
            isAllFeedsView = requireBool(merged, "isAllFeedsView", ctx),
            isLocked = requireBool(merged, "isLocked", ctx),
            isWithheld = requireBool(merged, "isWithheld", ctx),
            isArchivedView = requireBool(merged, "isArchivedView", ctx),
            isTemplatesView = requireBool(merged, "isTemplatesView", ctx),
            isScheduleView = requireBool(merged, "isScheduleView", ctx),
            isBoardView = requireBool(merged, "isBoardView", ctx),
            viewOnly = requireBool(merged, "viewOnly", ctx),
            canPost = requireBool(merged, "canPost", ctx),
            isAdmin = requireBool(merged, "isAdmin", ctx),
            isSharedSpace = requireBool(merged, "isSharedSpace", ctx),
            hasPinLock = requireBool(merged, "hasPinLock", ctx),
            hasArchivedInFeedSpace = requireBool(merged, "hasArchivedInFeedSpace", ctx),
            feedDefaultMode = FeedDefaultMode.fromWire(requireStr(merged, "feedDefaultMode", ctx)),
            newsroomMode = FeedNewsroomMode.fromWire(newsroomRaw),
            aiMcpEnabled = requireBool(merged, "aiMcpEnabled", ctx),
            canOpenAiSession = requireBool(merged, "canOpenAiSession", ctx),
        )
    }

    private fun parseExpected(obj: JsonObject, ctx: String): SpaceChromeVisibility = SpaceChromeVisibility(
        showFeedNewsroom = requireBool(obj, "showFeedNewsroom", ctx),
        showFeedFilterBar = requireBool(obj, "showFeedFilterBar", ctx),
        showGenericFilterBar = requireBool(obj, "showGenericFilterBar", ctx),
        showSortMenu = requireBool(obj, "showSortMenu", ctx),
        showLayoutMenu = requireBool(obj, "showLayoutMenu", ctx),
        showComposer = requireBool(obj, "showComposer", ctx),
        showReadOnlyBar = requireBool(obj, "showReadOnlyBar", ctx),
        showHeaderRefreshFeedButton = requireBool(obj, "showHeaderRefreshFeedButton", ctx),
        showHeaderFeedSettingsButton = requireBool(obj, "showHeaderFeedSettingsButton", ctx),
        showHeaderCallButtons = requireBool(obj, "showHeaderCallButtons", ctx),
        showHeaderAiSessionBadge = requireBool(obj, "showHeaderAiSessionBadge", ctx),
        showHeaderNotifyButton = requireBool(obj, "showHeaderNotifyButton", ctx),
        showHeaderLockButton = requireBool(obj, "showHeaderLockButton", ctx),
        showHeaderSpaceMenu = requireBool(obj, "showHeaderSpaceMenu", ctx),
        showSpaceMenuSyncFeeds = requireBool(obj, "showSpaceMenuSyncFeeds", ctx),
        showSpaceMenuCalls = requireBool(obj, "showSpaceMenuCalls", ctx),
        showSpaceMenuNotify = requireBool(obj, "showSpaceMenuNotify", ctx),
        showSpaceMenuRoomInfo = requireBool(obj, "showSpaceMenuRoomInfo", ctx),
        showSpaceMenuViewOnly = requireBool(obj, "showSpaceMenuViewOnly", ctx),
        showSpaceMenuArchive = requireBool(obj, "showSpaceMenuArchive", ctx),
        showSpaceMenuTrash = requireBool(obj, "showSpaceMenuTrash", ctx),
        showSpaceMenuHistory = requireBool(obj, "showSpaceMenuHistory", ctx),
        showSpaceMenuAiSession = requireBool(obj, "showSpaceMenuAiSession", ctx),
        showDayBadges = requireBool(obj, "showDayBadges", ctx),
        allowAsWriteOrImportTarget = requireBool(obj, "allowAsWriteOrImportTarget", ctx),
        defaultFeedReadFilter = FeedReadFilter.fromWire(requireStr(obj, "defaultFeedReadFilter", ctx)),
    )

    @Test
    fun matchesAllSpecUiVisibilityScenarios() {
        val spec = assertNotNull(loadUiVisibilitySpec().obj, "Root spec must be a JSON object")
        assertEquals(1L, spec["version"]?.long, "Unsupported spec/ui-visibility.json version")
        val defaults = assertNotNull(spec["defaults"]?.obj, "Missing defaults")
        val scenarios = assertNotNull(spec["scenarios"]?.arr, "Missing scenarios")
        assertTrue(scenarios.size >= 17, "Expected at least 17 scenarios, got ${scenarios.size}")

        val seenIds = mutableSetOf<String>()
        for (raw in scenarios) {
            val s = assertNotNull(raw.obj, "Scenario must be an object")
            val id = requireStr(s, "id", "scenario")
            assertTrue(seenIds.add(id), "Duplicate scenario id: $id")
            assertTrue(requireStr(s, "description", id).trim().length > 10, "Description too short for $id")
            val input = parseInput(defaults, assertNotNull(s["input"]?.obj, "Missing input in $id"), "$id.input")
            val expected = parseExpected(assertNotNull(s["expected"]?.obj, "Missing expected in $id"), "$id.expected")
            val actual = resolveSpaceChromeVisibility(input)
            assertEquals(expected, actual, "Scenario mismatch: $id")
        }
    }

    @Test
    fun neverLeaksComposerReadOnlyOrGenericChromeInAnyFeedSpacePermutation() {
        for (isAdmin in listOf(true, false)) {
            for (canPost in listOf(true, false)) {
                for (isSharedSpace in listOf(true, false)) {
                    for (viewOnly in listOf(true, false)) {
                        for (isBoardView in listOf(true, false)) {
                            for (feedDefaultMode in FeedDefaultMode.entries) {
                                val vis = resolveSpaceChromeVisibility(
                                    SpaceChromeInput(
                                        hasSpace = true,
                                        isFeedSpace = true,
                                        isAdmin = isAdmin,
                                        canPost = canPost,
                                        isSharedSpace = isSharedSpace,
                                        viewOnly = viewOnly,
                                        isBoardView = isBoardView,
                                        feedDefaultMode = feedDefaultMode,
                                    ),
                                )
                                assertFalse(vis.showComposer)
                                assertFalse(vis.showReadOnlyBar)
                                assertFalse(vis.showGenericFilterBar)
                                assertFalse(vis.showSortMenu)
                                assertFalse(vis.showLayoutMenu)
                                assertFalse(vis.showHeaderCallButtons)
                                assertFalse(vis.showHeaderAiSessionBadge)
                                assertFalse(vis.showHeaderNotifyButton)
                                assertFalse(vis.showSpaceMenuCalls)
                                assertFalse(vis.showSpaceMenuNotify)
                                assertFalse(vis.showSpaceMenuViewOnly)
                                assertFalse(vis.showSpaceMenuHistory)
                                assertFalse(vis.showSpaceMenuAiSession)
                                assertFalse(vis.allowAsWriteOrImportTarget)
                                assertEquals(FeedReadFilter.UNREAD, vis.defaultFeedReadFilter)
                                assertTrue(vis.showHeaderRefreshFeedButton)
                                assertEquals(isAdmin && !viewOnly, vis.showSpaceMenuSyncFeeds)
                                assertEquals(feedDefaultMode == FeedDefaultMode.LATEST, vis.showDayBadges)
                            }
                        }
                    }
                }
            }
        }
    }

    @Test
    fun lockedOrWithheldHidesBothBarsAndKeepsFilterBarsMutuallyExclusive() {
        for (isLocked in listOf(true, false)) {
            for (isWithheld in listOf(true, false)) {
                for (isAllFeedsView in listOf(true, false)) {
                    for (isFeedSpace in listOf(true, false)) {
                        val vis = resolveSpaceChromeVisibility(
                            SpaceChromeInput(
                                hasSpace = true,
                                isLocked = isLocked,
                                isWithheld = isWithheld,
                                isAllFeedsView = isAllFeedsView,
                                isFeedSpace = isFeedSpace,
                            ),
                        )
                        if (isLocked || isWithheld) {
                            assertFalse(vis.showFeedNewsroom)
                            assertFalse(vis.showFeedFilterBar)
                            assertFalse(vis.showGenericFilterBar)
                            assertFalse(vis.allowAsWriteOrImportTarget)
                        } else {
                            assertEquals(vis.showFeedNewsroom, vis.showFeedFilterBar)
                            assertTrue(vis.showFeedFilterBar != vis.showGenericFilterBar)
                        }
                    }
                }
            }
        }
    }

    @Test
    fun forwardDestinationsAndWritableTargetExcludeFeedSpaces() {
        val personal = Vault(id = "v-personal", name = "Personal", owner_id = "u1")
        val feed = Vault(
            id = "v-feed",
            name = "Taiwan Feeds",
            owner_id = "u1",
            chat = VaultChatSettings(feed = SpaceFeedSettings(enabled = true)),
        )
        val viewer = Vault(id = "v-viewer", name = "Shared Read Only", owner_id = "u2", role = "viewer")
        val locked = Vault(id = "v-locked", name = "Diary", owner_id = "u1", lock = "pin")

        assertTrue(personal.isWritableTarget(setOf(locked.id)))
        assertFalse(feed.isWritableTarget(setOf(locked.id)))
        assertFalse(viewer.isWritableTarget(setOf(locked.id)))
        assertFalse(locked.isWritableTarget(setOf(locked.id)))

        val dests = ForwardEntry.destinations(listOf(personal, feed, viewer, locked), setOf(locked.id))
        assertEquals(listOf("v-personal"), dests.map { it.id })
    }

    @Test
    fun feedTimeRangeMatchesWebSub24hAndMultiDayOptions() {
        assertEquals(listOf("all", "1h", "3h", "6h", "12h", "24h", "3d", "7d"), FeedTimeRange.entries.map { it.key })
        assertEquals(FeedTimeRange.H1, FeedDisplay.parseFeedTimeRange("1h"))
        assertEquals(FeedTimeRange.H12, FeedDisplay.parseFeedTimeRange("12h"))
        assertEquals(FeedTimeRange.D3, FeedDisplay.parseFeedTimeRange("3d"))
        assertEquals(FeedTimeRange.ALL, FeedDisplay.parseFeedTimeRange("bogus"))
        assertEquals(3_600_000L, FeedDisplay.feedTimeRangeMs(FeedTimeRange.H1))
        assertEquals(12 * 3_600_000L, FeedDisplay.feedTimeRangeMs(FeedTimeRange.H12))
        assertEquals(7 * 86_400_000L, FeedDisplay.feedTimeRangeMs(FeedTimeRange.D7))
    }
}
