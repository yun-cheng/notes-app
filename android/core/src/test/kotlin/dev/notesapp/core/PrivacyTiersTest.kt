package dev.notesapp.core

import kotlinx.serialization.json.JsonPrimitive
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

class PrivacyTiersTest {

    private fun sampleVault(
        lock: String = "none",
        encryption: Boolean = false,
        cloudTranslate: Boolean? = null,
        photoOcr: Boolean? = null,
        aiTempAccess: String? = null,
        aiAccessUntil: Long? = null,
    ) = Vault(
        id = "v1",
        name = "Space",
        role = "owner",
        owner_id = "u1",
        lock = lock,
        encryption = if (encryption) jobj("kdf" to j("argon2id")) else null,
        cloud_translate = cloudTranslate,
        photo_ocr = photoOcr,
        ai_temp_access = aiTempAccess,
        ai_access_until = aiAccessUntil,
    )

    @Test fun privacyTierDerivation() {
        assertEquals(PrivacyTier.Standard, sampleVault().privacyTier)
        assertEquals(PrivacyTier.Locked, sampleVault(lock = "pin").privacyTier)
        assertEquals(PrivacyTier.Encrypted, sampleVault(lock = "pin", encryption = true).privacyTier)
    }

    @Test fun cloudTogglesAllowedOnStandardAndScreenLockedOnly() {
        val standard = sampleVault()
        assertTrue(standard.allowsCloudTranslate)
        assertTrue(standard.allowsPhotoOcr)

        val locked = sampleVault(lock = "pin")
        assertTrue(locked.allowsCloudTranslate)
        assertTrue(locked.allowsPhotoOcr)

        val lockedOff = sampleVault(lock = "pin", cloudTranslate = false, photoOcr = false)
        assertFalse(lockedOff.allowsCloudTranslate)
        assertFalse(lockedOff.allowsPhotoOcr)

        val encrypted = sampleVault(lock = "pin", encryption = true, cloudTranslate = true, photoOcr = true)
        assertFalse(encrypted.allowsCloudTranslate)
        assertFalse(encrypted.allowsPhotoOcr)
    }

    @Test fun activeAiSessionRespectsExpiryAndEncryption() {
        val now = 1_000_000L
        val active = sampleVault(lock = "pin", aiTempAccess = "read", aiAccessUntil = now + 95_000L)
        val session = active.activeAiSession(now)
        assertNotNull(session)
        assertEquals("read", session!!.access)
        assertEquals(95_000L, session.remainingMs)
        assertEquals("1:35", formatAiCountdown(session.remainingMs))

        assertNull(active.activeAiSession(now + 95_000L))
        assertNull(active.activeAiSession(now + 100_000L))

        val encrypted = sampleVault(lock = "pin", encryption = true, aiTempAccess = "read", aiAccessUntil = now + 60_000L)
        assertNull(encrypted.activeAiSession(now))
    }

    @Test fun formatAiCountdownEdgeCases() {
        assertEquals("0:00", formatAiCountdown(0L))
        assertEquals("0:00", formatAiCountdown(-500L))
        assertEquals("0:01", formatAiCountdown(1L))
        assertEquals("5:00", formatAiCountdown(300_000L))
        assertEquals("15:00", formatAiCountdown(900_000L))
    }

    @Test fun settingsChangesDescribesCloudTogglesAndAiSession() {
        assertTrue("cloud_translate" in SettingsChanges.REVERTIBLE)
        assertTrue("photo_ocr" in SettingsChanges.REVERTIBLE)
        assertFalse("ai_session" in SettingsChanges.REVERTIBLE)

        val cloudOff = SettingsChange("1", 1, "space", "v1", "S", "u1", "u1", "Me", null, "cloud_translate", JsonPrimitive(true), JsonPrimitive(false))
        assertEquals(SettingsChanges.Description("Cloud translation", "On", "Off"), SettingsChanges.describe(cloudOff))

        val ocrOff = SettingsChange("2", 2, "space", "v1", "S", "u1", "u1", "Me", null, "photo_ocr", JsonPrimitive(true), JsonPrimitive(false))
        assertEquals(SettingsChanges.Description("Photo search & OCR", "On", "Off"), SettingsChanges.describe(ocrOff))

        val started = SettingsChange("3", 3, "space", "v1", "S", "u1", "u1", "Me", null, "ai_session", null, jobj("access" to j("read"), "minutes" to j(5)))
        assertEquals(SettingsChanges.Description("Allowed temporary AI access", to = "Read for 5 min"), SettingsChanges.describe(started))

        val revoked = SettingsChange("4", 4, "space", "v1", "S", "u1", "u1", "Me", null, "ai_session", jobj("access" to j("read")), null)
        assertEquals(SettingsChanges.Description("Revoked temporary AI access"), SettingsChanges.describe(revoked))
    }
}
