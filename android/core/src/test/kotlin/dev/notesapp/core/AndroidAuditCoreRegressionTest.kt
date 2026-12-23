package dev.notesapp.core

import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

class AndroidAuditCoreRegressionTest {

    @Test
    fun isBlankExcludesServicePinnedCallAndTelegramComingCards() = runBlocking {
        val store = MemoryStore()
        val repo = Repository(store)
        val v = Vault(id = "v-shared", name = "Family", owner_id = "u1", members = 2, created_at = 1_000L)
        repo.putVaults(listOf(v))

        val pinned = repo.createNote(
            vaultId = v.id,
            extra = jobj("service" to j("pinned"), "replyTo" to jobj("id" to j("c1"), "preview" to j("Hello"))),
        )
        assertFalse(pinned.isBlank, "Service pinned card must not be classified as blank")
        assertTrue(repo.pushable().any { it.id == pinned.id }, "Service pinned card must be included in pushable()")

        val callCard = Card(
            id = "call-1",
            vaultId = v.id,
            updatedAt = 2_000L,
            deleted = false,
            seq = 0L,
            payload = jobj(
                "type" to j("note"),
                "title" to j(""),
                "content" to Doc.empty,
                "tags" to jarr(emptyList()),
                "createdAt" to j(2_000L),
                "call" to jobj("callId" to j("call-1"), "kind" to j("voice"), "outcome" to j("answered")),
            ),
        )
        assertFalse(callCard.isBlank, "Call card with empty content must not be classified as blank")

        val comingCard = Card(
            id = "tg-coming-1",
            vaultId = v.id,
            updatedAt = 3_000L,
            deleted = false,
            seq = 0L,
            payload = jobj(
                "type" to j("note"),
                "title" to j(""),
                "content" to Doc.empty,
                "tags" to jarr(emptyList()),
                "createdAt" to j(3_000L),
                "telegram" to TelegramSource(chat = "123", id = 99L, coming = TelegramComing(kind = "photo")).json,
            ),
        )
        assertFalse(comingCard.isBlank, "Telegram coming placeholder must not be classified as blank")
    }

    @Test
    fun docTextPreservesPttStyleUnknownMarksLinkCardLinkAttrsAndHeadingsH4ToH6() {
        val doc = Doc.of(
            listOf(
                jobj(
                    "type" to j("heading"),
                    "attrs" to jobj("level" to j(5)),
                    "content" to jarr(listOf(jobj("type" to j("text"), "text" to j("Deep section")))),
                ),
                jobj(
                    "type" to j("paragraph"),
                    "content" to jarr(
                        listOf(
                            jobj(
                                "type" to j("text"),
                                "text" to j("ANSI"),
                                "marks" to jarr(
                                    listOf(
                                        jobj("type" to j("pttStyle"), "attrs" to jobj("fg" to j(33), "hl" to j(true))),
                                        jobj("type" to j("highlight"), "attrs" to jobj("color" to j("#ff0"))),
                                    ),
                                ),
                            ),
                            jobj("type" to j("text"), "text" to j(" ")),
                            jobj(
                                "type" to j("text"),
                                "text" to j("Example"),
                                "marks" to jarr(
                                    listOf(
                                        jobj(
                                            "type" to j("link"),
                                            "attrs" to jobj(
                                                "href" to j("https://example.com"),
                                                "target" to j("_blank"),
                                                "rel" to j("noopener"),
                                            ),
                                        ),
                                    ),
                                ),
                            ),
                            jobj("type" to j("text"), "text" to j(" ")),
                            jobj(
                                "type" to j("cardLink"),
                                "attrs" to jobj("id" to j("c-42"), "label" to j("Linked"), "kind" to j("quote")),
                            ),
                        ),
                    ),
                ),
            ),
        )

        val dt = DocText.from(doc)
        val roundTripped = dt.doc()
        val blocks = roundTripped["content"].arr.orEmpty()
        assertEquals(2, blocks.size)
        assertEquals("heading", blocks[0]["type"].str)
        assertEquals(5L, blocks[0]["attrs"]["level"].long)

        val paraRuns = blocks[1]["content"].arr.orEmpty()
        val ansiRun = paraRuns.first { it["text"].str == "ANSI" }
        val ansiMarks = ansiRun["marks"].arr.orEmpty()
        assertTrue(ansiMarks.any { it["type"].str == "pttStyle" && it["attrs"]["fg"].long == 33L })
        assertTrue(ansiMarks.any { it["type"].str == "highlight" && it["attrs"]["color"].str == "#ff0" })

        val linkRun = paraRuns.first { it["text"].str == "Example" }
        val linkMark = linkRun["marks"].arr.orEmpty().first { it["type"].str == "link" }
        assertEquals("https://example.com", linkMark["attrs"]["href"].str)
        assertEquals("_blank", linkMark["attrs"]["target"].str)
        assertEquals("noopener", linkMark["attrs"]["rel"].str)

        val cardLink = paraRuns.first { it["type"].str == "cardLink" }
        assertEquals("c-42", cardLink["attrs"]["id"].str)
        assertEquals("quote", cardLink["attrs"]["kind"].str)
    }

    @Test
    fun docTextNeverNestsBlockNodesInsideParagraphs() {
        val tableNode = jobj("type" to j("table"), "content" to jarr(emptyList()))
        val photoNode = Doc.photoNode("p1", 800.0, 600.0)
        val doc = Doc.of(
            listOf(
                tableNode,
                jobj(
                    "type" to j("bulletList"),
                    "content" to jarr(
                        listOf(
                            jobj("type" to j("listItem"), "content" to jarr(listOf(photoNode))),
                        ),
                    ),
                ),
            ),
        )

        val dt = DocText.from(doc)
        // Simulate typing text on the same line right after the [table] placeholder.
        val editedText = dt.text.edited(dt.text.text.replace("[table]", "[table] caption"))
        val out = DocText(editedText, dt.stash).doc()
        val topBlocks = out["content"].arr.orEmpty()

        // Every paragraph anywhere in the output must contain ONLY inline nodes (no table/photo).
        fun assertNoBlockInParagraph(node: JsonObject) {
            if (node["type"].str == "paragraph") {
                for (child in node["content"].arr.orEmpty()) {
                    val t = child["type"].str
                    assertFalse(t == "table" || t == "photo" || t == "file", "Found block node '$t' nested inside paragraph!")
                }
            }
            for (child in node["content"].arr.orEmpty()) {
                child.obj?.let(::assertNoBlockInParagraph)
            }
        }
        assertNoBlockInParagraph(out as JsonObject)
        assertTrue(topBlocks.any { it["type"].str == "table" }, "Table block must be preserved at block level")
        assertTrue(topBlocks.any { it["type"].str == "paragraph" && Doc.plainText(Doc.of(listOf(it))).contains("caption") })

        // Heading line containing a stashed block must also split it into a sibling block without destroying it.
        val headingEdited = dt.text.edited(dt.text.text.replace("[table]", "## Title [table]"))
        val headingOut = DocText(headingEdited, dt.stash).doc()
        val headingBlocks = headingOut["content"].arr.orEmpty()
        assertTrue(headingBlocks.any { it["type"].str == "heading" && it["attrs"]["level"].long == 2L })
        assertTrue(headingBlocks.any { it["type"].str == "table" }, "Stashed block on heading line must not be destroyed")
    }

    @Test
    fun mediaEntryRejectsFeedCardsAndMarkedCaptions() {
        val photoDoc = Doc.of(listOf(Doc.photoNode("p1", 800.0, 600.0)))
        val feedCard = Card(
            id = "feed-photo",
            vaultId = "v1",
            updatedAt = 1000L,
            deleted = false,
            seq = 1L,
            payload = jobj(
                "type" to j("note"),
                "title" to j(""),
                "content" to photoDoc,
                "tags" to jarr(emptyList()),
                "createdAt" to j(1000L),
                "feed" to jobj("platform" to j("ptt"), "sourceName" to j("Gossiping")),
            ),
        )
        assertNull(MediaEntry.mediaKind(feedCard), "Feed card must not be misclassified as pure media")

        val markedCaptionDoc = Doc.of(
            listOf(
                jobj(
                    "type" to j("paragraph"),
                    "content" to jarr(
                        listOf(
                            jobj(
                                "type" to j("text"),
                                "text" to j("Bold caption"),
                                "marks" to jarr(listOf(jobj("type" to j("bold")))),
                            ),
                        ),
                    ),
                ),
            ),
        )
        assertNull(MediaEntry.extractShortCaption(markedCaptionDoc), "Marked caption must not be flattened to plain text")
    }

    @Test
    fun feedSpaceEnabledFalseAndFolderTabCollisionDeduplication() {
        val disabledFeedVault = Vault(
            id = "v-disabled",
            name = "Old Feed",
            owner_id = "u1",
            created_at = 1_000L,
            chat = VaultChatSettings(feed = SpaceFeedSettings(enabled = false)),
        )
        assertFalse(disabledFeedVault.isFeedSpace, "chat.feed.enabled == false must not be treated as a Feed Space")

        val v1 = Vault(id = "v1", name = "Alpha", owner_id = "u1", created_at = 1_000L)
        val v2 = Vault(id = "v2", name = "Beta", owner_id = "u1", created_at = 2_000L)
        val folders = listOf(
            ChatFolder(id = "feeds", name = "My Feeds", vaultIds = listOf("v1")),
            ChatFolder(id = "feeds-custom", name = "Custom Feeds", vaultIds = listOf("v2")),
        )
        val tabs = FolderTab.tabs(listOf(v1, v2), folders)
        val ids = tabs.map { it.id }
        assertEquals(ids.size, ids.toSet().size, "FolderTab IDs must be unique so HorizontalPager never crashes on duplicate keys")
        assertEquals(listOf(v1), FolderTab.spaces(ids[1], listOf(v1, v2), folders))
        assertEquals(listOf(v2), FolderTab.spaces(ids[2], listOf(v1, v2), folders))
    }

    @Test
    fun pttNormalizeImageUrlBlocksPrivateAndLoopbackHosts() {
        assertNull(PttFeeds.normalizeImageUrl("https://127.0.0.1/secret.png"))
        assertNull(PttFeeds.normalizeImageUrl("https://192.168.1.10/cam.jpg"))
        assertNull(PttFeeds.normalizeImageUrl("https://localhost/internal.webp"))
        assertEquals("https://i.imgur.com/abc1234.jpg", PttFeeds.normalizeImageUrl("https://imgur.com/abc1234"))
    }

    @Test
    fun keyringCopiesAndZerosKeyBytesOnForget() {
        val kr = Keyring()
        val original = ByteArray(32) { (it + 1).toByte() }
        kr.set("v1", original)
        // Mutating caller buffer must not mutate stored key.
        original.fill(9)
        val fetched = kr.key("v1")
        assertNotNull(fetched)
        assertEquals(1.toByte(), fetched[0])
        // Mutating returned copy must not mutate stored key.
        fetched.fill(7)
        assertEquals(1.toByte(), kr.key("v1")!![0])

        kr.forget("v1")
        assertNull(kr.key("v1"))
        assertFalse(kr.hasKey("v1"))
    }

    @Test
    fun saveConflictCopyPreservesPayloadFieldsDetectsPage2AndProtectsPrivateSpaces() = runBlocking {
        val store = MemoryStore()
        val repo = Repository(store)
        val pubVault = Vault(id = "v-pub", name = "Personal", owner_id = "u1", created_at = 1_000L)
        val pinVault = Vault(id = "v-pin", name = "Diary", owner_id = "u1", lock = "pin", pin = VaultPin.hash("1234"), created_at = 2_000L)
        repo.setMainVault(pubVault.id)
        repo.putVaults(listOf(pubVault, pinVault))

        val baseDoc = Doc.fromText("Page 1 same")
        val loserPayload = jobj(
            "type" to j("note"),
            "title" to j("Post"),
            "content" to baseDoc,
            "pages" to jarr(listOf(Doc.fromText("Local page 2 edit"))),
            "tags" to jarr(emptyList()),
            "createdAt" to j(1_000L),
            "sentTranslation" to jobj("to" to j("en"), "pieces" to jarr(listOf(j("Translated")))),
            "feed" to jobj("platform" to j("dcard"), "sourceName" to j("Mood")),
            "futureField" to j("keep-me"),
            "pinnedAt" to j(999L),
            "telegram" to TelegramSource("chat-1", 42L).json,
        )
        val winnerPayload = loserPayload.with("pages", jarr(listOf(Doc.fromText("Remote page 2 edit"))))
        val loserRec = CardRecord("c1", pubVault.id, 2_000L, false, 1L, loserPayload.toString())
        val winnerRec = CardRecord("c1", pubVault.id, 3_000L, false, 2L, winnerPayload.toString())

        repo.saveConflictCopy(loserRec, winnerRec)
        val copies = repo.allCards().filter { it.title.endsWith("(conflict copy)") }
        assertEquals(1, copies.size, "Page 2+ conflict must create a conflict copy")
        val copy = copies.single()
        assertEquals(1, copy.morePages.size)
        assertEquals("Local page 2 edit", Doc.plainText(copy.morePages[0]))
        assertNotNull(copy.payload["sentTranslation"])
        assertNotNull(copy.payload["feed"])
        assertEquals("keep-me", copy.payload["futureField"].str)
        assertNull(copy.payload["pinnedAt"], "Ephemeral pinnedAt should not carry over to conflict copy")
        assertNull(copy.payload["telegram"], "Telegram message ID must not carry over to conflict copy")

        // View-once / disappearing cards must never materialize permanent conflict copies.
        val voLoser = CardRecord("c-vo", pubVault.id, 2_500L, false, 1L, loserPayload.with("viewOnce", j(true)).toString())
        val voWinner = CardRecord("c-vo", pubVault.id, 3_500L, false, 2L, winnerPayload.with("viewOnce", j(true)).toString())
        repo.saveConflictCopy(voLoser, voWinner)
        assertEquals(1, repo.allCards().count { it.title.endsWith("(conflict copy)") })

        // A withheld PIN-locked space must NEVER copy plaintext into the public fallback space.
        val withheldPin = pinVault.copy(withheld = true)
        repo.putVaults(listOf(pubVault, withheldPin))
        val pinLoser = CardRecord("c-pin", pinVault.id, 4_000L, false, 1L, loserPayload.with("title", j("Secret Diary")).toString())
        val pinWinner = CardRecord("c-pin", pinVault.id, 5_000L, false, 2L, winnerPayload.with("title", j("Secret Diary 2")).toString())
        repo.saveConflictCopy(pinLoser, pinWinner)
        assertTrue(
            repo.allCards().none { it.vaultId == pubVault.id && it.title.contains("Secret Diary") },
            "Withheld PIN space conflict must never leak into public fallback space",
        )
    }

    @Test
    fun lockedE2eeConflictQueuedAndDrainedOnUnlockAndCursorResetNotClobbered() = runBlocking {
        val store = MemoryStore()
        val repo = Repository(store)
        val made = VaultKeys.create("2468")
        val e2eeVault = Vault(
            id = "v-e2ee",
            name = "Encrypted",
            owner_id = "u1",
            encryption = made.encryption,
            created_at = 1_000L,
        )
        repo.putVaults(listOf(e2eeVault))
        repo.keyring.set(e2eeVault.id, made.key)

        val localPayload = jobj(
            "type" to j("note"),
            "title" to j("Local secret"),
            "content" to Doc.fromText("Local body"),
            "tags" to jarr(emptyList()),
            "createdAt" to j(1_000L),
        )
        val serverPayload = localPayload.with("title", j("Server secret"))
        val loserRec = CardRecord("c-sec", e2eeVault.id, 2_000L, false, 1L, repo.keyring.encode(localPayload, "c-sec", e2eeVault.id))
        val winnerRec = CardRecord("c-sec", e2eeVault.id, 3_000L, false, 2L, repo.keyring.encode(serverPayload, "c-sec", e2eeVault.id))

        // Lock vault before conflict arrives.
        repo.keyring.forget(e2eeVault.id)
        repo.queueLockedConflict(loserRec, winnerRec)
        assertEquals(0, repo.drainPendingConflicts(e2eeVault.id))

        // Unlock vault and drain queued encrypted conflict.
        repo.keyring.set(e2eeVault.id, made.key)
        assertEquals(1, repo.drainPendingConflicts(e2eeVault.id))
        val copies = repo.allCards().filter { it.vaultId == e2eeVault.id && it.title == "Local secret (conflict copy)" }
        assertEquals(1, copies.size)

        // Verify advanceCursor refuses to overwrite a concurrent reset to 0.
        repo.setCursor(500L)
        val (since, gen) = repo.cursorWithGen()
        assertEquals(500L, since)
        repo.putVaults(listOf(e2eeVault, Vault(id = "v-new", name = "New", owner_id = "u1", created_at = 2_000L)))
        assertEquals(0L, repo.cursor())
        assertFalse(repo.advanceCursor(gen, 510L))
        assertEquals(0L, repo.cursor())
    }

    @Test
    fun finishVaultOpAllVaultsPreservesConcurrentLocalEncryption() = runBlocking {
        val store = MemoryStore()
        val repo = Repository(store)
        val v1 = Vault(id = "v1", name = "Personal", owner_id = "u1", created_at = 1_000L)
        repo.putVaults(listOf(v1))

        val aiOp = PendingVaultOp("ai_default", ai_access = "off")
        repo.setAiDefaultLocal("u1", "off")
        val enc = VaultKeys.create("1234").encryption
        repo.updateVaultLocal(v1.id, VaultChanges(encryption = enc))

        // Server returns pre-encryption snapshot for ai_default; atomic finishVaultOp must keep local encryption.
        repo.finishVaultOp(aiOp, allVaults = listOf(v1.copy(ai_access = "off")))
        val updated = repo.vaults().single { it.id == v1.id }
        assertTrue(updated.isEncrypted, "Concurrent local vault encryption must not be overwritten by stale ai_default snapshot")
        assertTrue(repo.keyring.isEncrypted(v1.id))
    }
}
