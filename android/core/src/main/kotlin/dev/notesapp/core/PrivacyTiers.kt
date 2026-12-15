package dev.notesapp.core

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
            "Cloud translation (Gemma 4), Photo search & OCR, voice transcripts, link previews",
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
            "Cloud translation (Gemma 4), Photo search & OCR, voice transcripts, link previews",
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
            "On-device encryption (e1:) for notes, comments, photos, files, places, and faces",
            "On-device Search, Calendar, Photos, Faces, Map, and on-device translation when unlocked",
            "Discreet or disguised sidebar, lock on unfocus, and encrypted sharing",
        ),
        loses = listOf(
            "No cloud MCP / AI access, cloud translation (Gemma 4), or server Photo OCR",
            "No voice transcripts, link previews, or single-card sharing",
            "No server-assisted PIN reset — losing both PIN and recovery key permanently loses data",
            "Shared members must set a PIN and be manually \"Let in\" by the owner",
        ),
    ),
}

val HIDDEN_SPACE_LOSES: List<String> = listOf(
    "Removed from the sidebar and Spaces list until opened via Settings → Open a hidden space",
    "No notifications, unread badges, or Quick Capture targeting while locked",
    "Exits back to home immediately when locked",
)

val AI_SESSION_DURATIONS: List<Int> = listOf(5, 15, 30)

data class ActiveAiSession(val access: String, val until: Long, val remainingMs: Long)

fun formatAiCountdown(remainingMs: Long): String {
    val totalSec = ((remainingMs + 999L) / 1000L).coerceAtLeast(0L)
    val mins = totalSec / 60L
    val secs = totalSec % 60L
    return "$mins:${secs.toString().padStart(2, '0')}"
}
