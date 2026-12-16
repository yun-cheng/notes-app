package dev.notesapp.core

import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.JsonPrimitive
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

class PrivacyTiersTest {

    private val encryption = jobj("kdf" to j("argon2id"))

    private fun sampleVault(
        lock: String = "none",
        encrypted: Boolean = false,
        role: String = "owner",
        aiAccess: String = "off",
        cloudTranslate: Boolean? = null,
        photoOcr: Boolean? = null,
        aiTempAccess: String? = null,
        aiAccessUntil: Long? = null,
    ) = Vault(
        id = "v1",
        name = "Space",
        role = role,
        owner_id = "u1",
        lock = lock,
        ai_access = aiAccess,
        encryption = if (encrypted) encryption else null,
        cloud_translate = cloudTranslate,
        photo_ocr = photoOcr,
        ai_temp_access = aiTempAccess,
        ai_access_until = aiAccessUntil,
    )

    @Test fun privacyTierAndCloudToggles() {
        assertEquals(PrivacyTier.Standard, sampleVault().privacyTier)
        assertEquals(PrivacyTier.Locked, sampleVault(lock = "pin").privacyTier)
        assertEquals(PrivacyTier.Encrypted, sampleVault(lock = "pin", encrypted = true).privacyTier)

        assertTrue(sampleVault(lock = "pin").allowsCloudTranslate)
        assertTrue(sampleVault(lock = "pin").allowsPhotoOcr)
        val lockedOff = sampleVault(lock = "pin", cloudTranslate = false, photoOcr = false)
        assertFalse(lockedOff.allowsCloudTranslate)
        assertFalse(lockedOff.allowsPhotoOcr)
        val encrypted = sampleVault(lock = "pin", encrypted = true, cloudTranslate = true, photoOcr = true)
        assertFalse(encrypted.allowsCloudTranslate)
        assertFalse(encrypted.allowsPhotoOcr)
    }

    @Test fun aiSessionIsActiveThenEndingThenGone() {
        val now = 1_000_000L
        val v = sampleVault(lock = "pin", aiTempAccess = "read", aiAccessUntil = now + 95_000L)

        val active = v.aiSession(now)!!
        assertEquals(AiSession("read", now + 95_000L, ending = false, remainingMs = 95_000L), active)

        val ending = v.aiSession(now + 95_000L)!!
        assertTrue(ending.ending)
        assertEquals(0L, ending.remainingMs)
        assertTrue(v.aiSession(now + 95_000L + AI_SESSION_GRACE_MS - 1)!!.ending)
        assertNull(v.aiSession(now + 95_000L + AI_SESSION_GRACE_MS))

        assertNull(sampleVault(lock = "pin", encrypted = true, aiTempAccess = "read", aiAccessUntil = now + 60_000L).aiSession(now))
        assertNull(sampleVault(role = "member", aiTempAccess = "read", aiAccessUntil = now + 60_000L).aiSession(now))
        assertNull(sampleVault(aiTempAccess = "off", aiAccessUntil = now + 60_000L).aiSession(now))
        assertNull(sampleVault(aiTempAccess = "read").aiSession(now))
    }

    @Test fun theCountdownTicksEachSecondThenOnceAtTheEndThenStops() {
        val until = 100_000L
        // Active: to the next whole second of what's left.
        assertEquals(1_000L, nextAiSessionTick(listOf(until), until - 5_000L))
        assertEquals(500L, nextAiSessionTick(listOf(until), until - 4_500L))
        assertEquals(1L, nextAiSessionTick(listOf(until), until - 1L))
        // Ending: once, when it's gone.
        assertEquals(AI_SESSION_GRACE_MS, nextAiSessionTick(listOf(until), until))
        assertEquals(1_000L, nextAiSessionTick(listOf(until), until + AI_SESSION_GRACE_MS - 1_000L))
        // Gone: nothing more.
        assertNull(nextAiSessionTick(listOf(until), until + AI_SESSION_GRACE_MS))
        assertNull(nextAiSessionTick(emptyList(), until))
        // One still active keeps the ticks going for all.
        assertEquals(1_000L, nextAiSessionTick(listOf(until - 10_000L, until), until - 5_000L))
    }

    @Test fun formatAiCountdownEdgeCases() {
        assertEquals("0:00", formatAiCountdown(0L))
        assertEquals("0:00", formatAiCountdown(-500L))
        assertEquals("0:01", formatAiCountdown(1L))
        assertEquals("1:35", formatAiCountdown(95_000L))
        assertEquals("5:00", formatAiCountdown(300_000L))
        assertEquals("15:00", formatAiCountdown(900_000L))
    }

    @Test fun timedAiIsOfferedOnlyWhereItAddsAccess() {
        assertTrue(sampleVault(aiAccess = "off").canOpenTempAi)
        assertEquals(listOf("read", "write"), sampleVault(aiAccess = "off").tempAiChoices)
        assertTrue(sampleVault(aiAccess = "read").canOpenTempAi)
        assertEquals(listOf("write"), sampleVault(aiAccess = "read").tempAiChoices)
        assertFalse(sampleVault(aiAccess = "write").canOpenTempAi)
        assertFalse(sampleVault(lock = "pin", encrypted = true).canOpenTempAi)
        assertFalse(sampleVault(role = "member").canOpenTempAi)
    }

    @Test fun newLocalVaultSetsCloudTogglesAndAiByTier() {
        val standard = VaultOps.newLocalVault("a", "u1", VaultChanges(name = "A"), 1L)
        assertEquals("write", standard.ai_access)
        assertEquals(true, standard.cloud_translate)
        assertEquals(true, standard.photo_ocr)
        val off = VaultOps.newLocalVault("b", "u1", VaultChanges(name = "B", pin = j("hash"), photo_ocr = false), 1L)
        assertEquals("off", off.ai_access)
        assertEquals(true, off.cloud_translate)
        assertEquals(false, off.photo_ocr)
        val e2ee = VaultOps.newLocalVault("c", "u1", VaultChanges(name = "C", encryption = encryption, cloud_translate = true), 1L)
        assertEquals("off", e2ee.ai_access)
        assertEquals(false, e2ee.cloud_translate)
        assertEquals(false, e2ee.photo_ocr)
    }

    @Test fun applyKeepsCloudTogglesAndTimedAiInStep() {
        val session = sampleVault(aiTempAccess = "write", aiAccessUntil = 9_000L)
        // An explicit change wins; a Screen-Locked space keeps its toggles and its session when renamed.
        val locked = VaultOps.apply(VaultChanges(cloud_translate = false), session.copy(lock = "pin", pin = j("h")))
        assertEquals(false, locked.cloud_translate)
        assertEquals(true, locked.photo_ocr)
        assertEquals("write", locked.ai_temp_access)
        assertEquals(9_000L, VaultOps.apply(VaultChanges(name = "R"), locked).ai_access_until)

        // Making a Standard space private ends its session, keeping its toggles.
        val madePrivate = VaultOps.apply(VaultChanges(pin = j("h")), session)
        assertNull(madePrivate.ai_temp_access)
        assertNull(madePrivate.ai_access_until)
        assertEquals(true, madePrivate.photo_ocr)

        // Encrypting turns both off and ends the session.
        val encrypted = VaultOps.apply(VaultChanges(encryption = encryption, cloud_translate = true), session)
        assertEquals(false, encrypted.cloud_translate)
        assertEquals(false, encrypted.photo_ocr)
        assertNull(encrypted.ai_temp_access)
        assertNull(encrypted.ai_access_until)

        // Stopping encryption keeps them off, unless the same change turns one on.
        val stopped = VaultOps.apply(VaultChanges(clearEncryption = true, pin = j("h")), encrypted)
        assertEquals(false, stopped.cloud_translate)
        assertEquals(false, stopped.photo_ocr)
        val stoppedOn = VaultOps.apply(VaultChanges(clearEncryption = true, pin = j("h"), photo_ocr = true), encrypted)
        assertEquals(false, stoppedOn.cloud_translate)
        assertEquals(true, stoppedOn.photo_ocr)
    }

    @Test fun pendingVaultEditsCarryTheCloudToggles() = runBlocking {
        val repo = makeRepo()
        repo.updateVaultLocal("v1", VaultChanges(cloud_translate = false))
        repo.updateVaultLocal("v1", VaultChanges(photo_ocr = false))
        val op = repo.pendingVaultOps().single()
        assertEquals(VaultChanges(cloud_translate = false, photo_ocr = false), op.changes)

        // The first one acknowledged, the second still waits.
        repo.finishVaultOp(PendingVaultOp("update", "v1", VaultChanges(cloud_translate = false)))
        assertEquals(VaultChanges(photo_ocr = false), repo.pendingVaultOps().single().changes)
    }

    @Test fun aServerSessionKeepsEditsWaitingToSync() = runBlocking {
        val repo = makeRepo()
        repo.updateVaultLocal("v1", VaultChanges(photo_ocr = false))
        val server = personal.copy(name = "Old name", photo_ocr = true, ai_temp_access = "read", ai_access_until = 5_000L)
        repo.setAiSessionLocal(server)
        val stored = repo.vaults().single { it.id == "v1" }
        assertEquals("read", stored.ai_temp_access)
        assertEquals(5_000L, stored.ai_access_until)
        assertEquals(false, stored.photo_ocr)
        assertEquals("Personal", stored.name)
    }

    @Test fun settingsChangesDescribeCloudTogglesAndAiSessions() {
        assertTrue("cloud_translate" in SettingsChanges.REVERTIBLE)
        assertTrue("photo_ocr" in SettingsChanges.REVERTIBLE)
        assertFalse("ai_session" in SettingsChanges.REVERTIBLE)

        fun change(field: String, before: kotlinx.serialization.json.JsonElement?, after: kotlinx.serialization.json.JsonElement?) =
            SettingsChange("1", 1, "space", "v1", "S", "u1", "u1", "Me", null, field, before, after)
        assertEquals(SettingsChanges.Description("Cloud translation", "On", "Off"), SettingsChanges.describe(change("cloud_translate", JsonPrimitive(true), JsonPrimitive(false))))
        assertEquals(SettingsChanges.Description("Photo search & OCR", "On", "Off"), SettingsChanges.describe(change("photo_ocr", JsonPrimitive(true), JsonPrimitive(false))))
        assertEquals(
            SettingsChanges.Description("Opened temporary AI access (Read and write, 15 min)"),
            SettingsChanges.describe(change("ai_session", null, jobj("access" to j("write"), "minutes" to j(15)))),
        )
        assertEquals(SettingsChanges.Description("Revoked temporary AI access"), SettingsChanges.describe(change("ai_session", jobj("access" to j("read")), null)))
    }
}
