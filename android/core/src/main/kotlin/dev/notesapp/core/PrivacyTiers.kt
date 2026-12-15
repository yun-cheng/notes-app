package dev.notesapp.core

/** A space's privacy level and what it keeps and loses, worded as on the web (`src/domain/privacyTiers.ts`). */
enum class PrivacyTier(
    val label: String,
    val tagline: String,
    val keeps: List<String>,
    val loses: List<String>,
) {
    Standard(
        label = "Standard",
        tagline = "Always open while signed in. Full cloud & device features.",
        keeps = listOf(
            "Global Search, Today, Calendar, Photos, Map, and rich notifications",
            "Cloud translation, Photo search & OCR, voice transcripts, link previews",
            "MCP / AI access (permanent or timed) and instant sharing",
        ),
        loses = emptyList(),
    ),
    Locked(
        label = "Screen-Locked (PIN)",
        tagline = "Keeps family or shared-device users out without giving up cloud features.",
        keeps = listOf(
            "PIN / biometric unlock, discreet or disguised sidebar, lock on unfocus",
            "MCP / AI access (off by default; supports 5–30 min timed sessions)",
            "Cloud translation, Photo search & OCR, voice transcripts, link previews",
            "Easy PIN reset (no recovery key needed) and instant sharing",
        ),
        loses = listOf(
            "Hidden from global Search, Today, Calendar, Photos, and Map while locked",
            "Notification previews are redacted while locked",
            "Server can still read notes (trusts server admin)",
        ),
    ),
    Encrypted(
        label = "End-to-End Encrypted",
        tagline = "Zero-knowledge: even the server admin cannot read notes, comments, photos, or files.",
        keeps = listOf(
            "On-device encryption for notes, comments, photos, files, places, and faces",
            "On-device Search, Calendar, Photos, Faces, Map, and on-device translation when unlocked",
            "Discreet or disguised sidebar, lock on unfocus, and encrypted sharing",
        ),
        loses = listOf(
            "No cloud MCP / AI access, Cloud translation, or server Photo OCR",
            "No voice transcripts, link previews, or single-card sharing",
            "No server-assisted PIN reset — losing both PIN and recovery key permanently loses data",
            ENCRYPTED_SHARED_LOSS,
        ),
    ),
}

/** The encrypted tier's loss that only matters once someone else is in the space. */
const val ENCRYPTED_SHARED_LOSS = "Shared members must set a PIN and be manually \"Let in\" by the owner"

val HIDDEN_SPACE_LOSES: List<String> = listOf(
    "Removed from the sidebar and Spaces list until opened via Settings → Open a hidden space",
    "No notifications, unread badges, or Quick Capture targeting while locked",
    "Exits back to home immediately when locked",
)

val AI_ACCESS_LABELS: Map<String, String> = mapOf("off" to "Off", "read" to "Read", "write" to "Read and write")

val AI_SESSION_DURATIONS: List<Int> = listOf(5, 15, 30)

/** What an active session can be extended by. */
val AI_SESSION_EXTENSIONS: List<Int> = listOf(5, 15)

/** How long after `until` a session still shows as ending, with Revoke, in case this device's clock runs fast. */
const val AI_SESSION_GRACE_MS: Long = 5 * 60_000L

/** A timed AI session as its owner sees it: active (counting down) until `until`, then ending for a grace period. */
data class AiSession(val access: String, val until: Long, val ending: Boolean, val remainingMs: Long)

/**
 * This owner's timed AI session on a non-encrypted space at `nowMs`: active before `until`, ending for
 * [AI_SESSION_GRACE_MS] after it, and null (gone) otherwise.
 */
fun Vault.aiSession(nowMs: Long = System.currentTimeMillis()): AiSession? {
    if (!isOwner || isEncrypted) return null
    val access = ai_temp_access?.takeIf { it == "read" || it == "write" } ?: return null
    val until = ai_access_until ?: return null
    if (nowMs >= until + AI_SESSION_GRACE_MS) return null
    return AiSession(access, until, ending = nowMs >= until, remainingMs = (until - nowMs).coerceAtLeast(0L))
}

/**
 * How long until a countdown for sessions ending at `untils` next changes at `nowMs`: the next whole second while
 * any is active, then once when the last ending one is gone, and null when nothing is left to wait for.
 */
fun nextAiSessionTick(untils: Collection<Long>, nowMs: Long): Long? {
    val active = untils.filter { it > nowMs }
    if (active.isNotEmpty()) return active.minOf { (it - nowMs - 1) % 1000L + 1 }
    return untils.map { it + AI_SESSION_GRACE_MS - nowMs }.filter { it > 0 }.minOrNull()
}

/** Whether a timed AI session would add access: an owned, non-encrypted space whose own AI access is below write. */
val Vault.canOpenTempAi: Boolean get() = isOwner && !isEncrypted && ai_access != "write"

/** The temporary access levels that add to this space's own: only write when it already allows read. */
val Vault.tempAiChoices: List<String> get() = if (ai_access == "read") listOf("write") else listOf("read", "write")

fun formatAiCountdown(remainingMs: Long): String {
    val totalSec = ((remainingMs + 999L) / 1000L).coerceAtLeast(0L)
    val mins = totalSec / 60L
    val secs = totalSec % 60L
    return "$mins:${secs.toString().padStart(2, '0')}"
}
