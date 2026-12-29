package dev.notesapp.core

import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject

/**
 * Turning an entry's attachments into what Telegram accepts (photos, videos, round video notes, GIFs, OGG/Opus voice
 * messages with 5-bit waveforms, audio, generic documents, stickers, and locations), plus Trash-deletes-in-Telegram
 * eligibility rules matching Web's `mediaOut.ts` and `deleting.ts`.
 */
sealed class OutgoingTelegramMedia {
    data class Photo(val id: String) : OutgoingTelegramMedia()
    data class Sticker(
        val id: String,
        val motionId: String? = null,
        val isVideo: Boolean = false,
        val tgFileId: String? = null,
        val emoji: String? = null,
        val name: String? = null,
        val mime: String? = null,
    ) : OutgoingTelegramMedia()

    data class Video(
        val id: String,
        val name: String,
        val mime: String,
        val poster: String?,
        val width: Int?,
        val height: Int?,
        val duration: Double?,
        val look: String?,
    ) : OutgoingTelegramMedia()

    data class Voice(
        val id: String,
        val name: String,
        val mime: String,
        val duration: Double?,
        val peaks: List<Double>,
    ) : OutgoingTelegramMedia()

    data class Audio(
        val id: String,
        val name: String,
        val mime: String,
        val duration: Double?,
    ) : OutgoingTelegramMedia()

    data class Document(
        val id: String,
        val name: String,
        val mime: String,
    ) : OutgoingTelegramMedia()
}

object TelegramMediaOut {
    const val MAX_TELEGRAM_CAPTION = 1024
    const val MAX_ALBUM_ITEMS = 10
    const val MAX_VIDEO_THUMB_BYTES = 200 * 1024

    /**
     * Whether an entry is this account's own, written since its chat was linked, and new to Telegram. One with no author
     * may be someone else's words, so it isn't taken as one's own, and a kept copy's words are in Telegram already.
     */
    fun isNewFromMe(card: Card, accountId: String, since: Long): Boolean =
        card.telegram == null && card.author?.id == accountId && card.createdAt >= since && !ConflictCopy.isOne(card)

    /** Extracts every attachment in an entry (across all pages), in document order. */
    fun extract(card: Card): List<OutgoingTelegramMedia> {
        val out = mutableListOf<OutgoingTelegramMedia>()
        fun walk(node: JsonElement) {
            val obj = node as? JsonObject ?: return
            val type = obj["type"].str
            val attrs = obj["attrs"].obj
            if (type == "photo" && attrs != null) {
                val rawId = attrs["id"].str
                if (!rawId.isNullOrBlank()) {
                    val facts = PhotoMeta.photoFacts(attrs)
                    val look = attrs["look"].str?.takeIf { it.isNotBlank() }
                    val tgFileId = attrs["tgFileId"].str?.takeIf { it.isNotBlank() }
                    val emoji = attrs["emoji"].str?.takeIf { it.isNotBlank() }
                    val displayId = facts.edited ?: rawId
                    if (look == "sticker") {
                        val animId = facts.motion?.takeIf { it.mime == StickerFile.MIME }?.id
                        out.add(OutgoingTelegramMedia.Sticker(displayId, motionId = animId, tgFileId = tgFileId, emoji = emoji))
                    } else {
                        out.add(OutgoingTelegramMedia.Photo(displayId))
                    }
                }
                return
            }
            if (type == "file" && attrs != null) {
                val id = attrs["id"].str
                if (!id.isNullOrBlank()) {
                    val name = attrs["name"].str ?: "file"
                    val mime = attrs["mime"].str ?: "application/octet-stream"
                    val look = attrs["look"].str?.takeIf { it.isNotBlank() }
                    val tgFileId = attrs["tgFileId"].str?.takeIf { it.isNotBlank() }
                    val emoji = attrs["emoji"].str?.takeIf { it.isNotBlank() }
                    val duration = attrs["duration"].double
                    val width = attrs["width"].double?.toInt()
                    val height = attrs["height"].double?.toInt()
                    val poster = attrs["poster"].str?.takeIf { it.isNotBlank() }
                    val peaks = attrs["peaks"].arr?.mapNotNull { it.double }.orEmpty()
                    val isVideo = mime.startsWith("video/")
                    val isAudio = mime.startsWith("audio/")
                    when {
                        isVideo && look == "sticker" -> out.add(
                            OutgoingTelegramMedia.Sticker(id, isVideo = true, tgFileId = tgFileId, emoji = emoji, name = name, mime = mime),
                        )
                        isVideo -> out.add(
                            OutgoingTelegramMedia.Video(id, name, mime, poster, width, height, duration, look),
                        )
                        isAudio && (mime.contains("ogg", ignoreCase = true) || mime.contains("opus", ignoreCase = true) || peaks.isNotEmpty()) -> out.add(
                            OutgoingTelegramMedia.Voice(id, name, mime, duration, peaks),
                        )
                        isAudio -> out.add(OutgoingTelegramMedia.Audio(id, name, mime, duration))
                        else -> out.add(OutgoingTelegramMedia.Document(id, name, mime))
                    }
                }
                return
            }
            obj["content"].arr?.forEach(::walk)
        }
        walk(card.content)
        for (page in card.morePages) walk(page)
        return out
    }

    /** Packs normalized `0.0..1.0` audio waveform peaks into Telegram's 5-bit little-endian bitstream (max 100 samples). */
    fun packWaveform5Bit(peaks: List<Double>): ByteArray {
        if (peaks.isEmpty()) return ByteArray(0)
        val sampled = if (peaks.size <= 100) peaks else List(100) { i -> peaks[(i * peaks.size) / 100] }
        val totalBits = sampled.size * 5
        val out = ByteArray((totalBits + 7) / 8)
        for (i in sampled.indices) {
            val v = (sampled[i].coerceIn(0.0, 1.0) * 31.0).toInt().coerceIn(0, 31)
            val bitPos = i * 5
            val byteIdx = bitPos / 8
            val bitOff = bitPos % 8
            out[byteIdx] = (out[byteIdx].toInt() or ((v shl bitOff) and 0xFF)).toByte()
            if (bitOff > 3 && byteIdx + 1 < out.size) {
                out[byteIdx + 1] = (out[byteIdx + 1].toInt() or (v ushr (8 - bitOff))).toByte()
            }
        }
        return out
    }

    /**
     * Whether trashing `card` can also delete its linked message in Telegram:
     * - Own messages in any linked Telegram chat (including Saved Messages)
     * - Either side's messages in a 1-on-1 linked Telegram chat (`personal == true`).
     */
    fun canDeleteInTelegram(card: Card, vault: Vault?, accountId: String): Boolean {
        if (card.isService || card.telegram == null) return false
        val tgLink = vault?.chat?.telegram ?: return false
        if (card.telegram?.chat != tgLink.chat) return false
        val mine = card.author == null || card.author?.id == accountId
        return mine || tgLink.personal == true
    }
}
