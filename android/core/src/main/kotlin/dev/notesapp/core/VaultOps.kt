package dev.notesapp.core

import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonElement

/**
 * A queued offline vault creation, vault update, or account default AI access change, replayed by `SyncEngine`
 * before cards are pushed so entries written into an offline-created vault sync cleanly.
 */
@Serializable
data class PendingVaultOp(
    val op: String,
    val id: String? = null,
    val changes: VaultChanges? = null,
    val ai_access: String? = null,
    val folders: List<ChatFolder>? = null,
)

object VaultOps {
    const val PENDING_KEY = "pendingVaultOps"
    const val DEFAULT_AI_KEY = "aiDefaultAccess"
    const val CHAT_FOLDERS_KEY = "chatFolders"

    /**
     * A new vault's name as the server takes it: trimmed, never empty, and at most 80 UTF-16 units (as the server
     * counts them), cut between whole code points, so a vault made here can always reach it.
     */
    fun spaceName(name: String?): String {
        val trimmed = name?.trim()?.takeIf { it.isNotEmpty() } ?: "Untitled space"
        if (trimmed.length <= 80) return trimmed
        val end = if (Character.isHighSurrogate(trimmed[79])) 79 else 80
        return trimmed.substring(0, end).trimEnd()
    }

    /** Builds a local `Vault` for an offline creation, matching the server's defaults. */
    fun newLocalVault(id: String, ownerId: String, changes: VaultChanges, now: Long, defaultAi: String = "write"): Vault {
        val rawEnc: JsonElement? = if (changes.clearEncryption) null else changes.encryption?.takeUnless { it.isNull }
        val isMemberEnc = rawEnc.obj?.containsKey("member") == true
        val encryption: JsonElement? = if (rawEnc != null && !isMemberEnc) rawEnc else null
        // E2EE vaults unlock via Argon2id key unwrap and never store a weaker PBKDF2 PIN hash alongside it.
        val pin: JsonElement? = if (encryption != null || changes.clearPin) null else changes.pin?.takeUnless { it.isNull }
        val hasLock = pin != null || encryption != null
        val override: String? = when {
            encryption != null -> null
            changes.ai_access != null && changes.ai_access != "default" -> changes.ai_access
            else -> null
        }
        val aiAccess = when {
            encryption != null -> "off"
            override != null -> override
            hasLock -> "off"
            else -> defaultAi
        }
        val name = spaceName(changes.name)
        val lockedDisplay = if (hasLock && !changes.clearLockedDisplay) changes.locked_display?.normalized() else null
        return Vault(
            id = id,
            name = name,
            owner_id = ownerId,
            lock = if (hasLock) "pin" else "none",
            ai_access = aiAccess,
            created_at = now,
            pin = pin,
            hidden = hasLock && (changes.hidden == true),
            locked_display = lockedDisplay,
            role = "owner",
            members = 1,
            encryption = encryption,
            cloud_translate = encryption == null && changes.cloud_translate != false,
            photo_ocr = encryption == null && changes.photo_ocr != false,
            members_need_pin = pin != null && encryption == null && (changes.members_need_pin == true),
            ai_access_override = override,
            notify = if (changes.clearNotify) null else changes.notify,
            chat = if (changes.clearChat) null else changes.chat,
            pinned_at = if (changes.clearPinnedAt) null else changes.pinned_at,
            archived_at = if (changes.clearArchivedAt) null else changes.archived_at,
        )
    }

    /** Applies `changes` locally to an existing `Vault`. */
    fun apply(changes: VaultChanges, vault: Vault, defaultAi: String = "write"): Vault {
        val isAdmin = !vault.isWithheld && vault.isAdmin
        val rawPin: JsonElement? = when {
            changes.clearPin -> null
            changes.pin != null -> changes.pin.takeUnless { it.isNull }
            else -> vault.pin
        }
        var encryption: JsonElement? = when {
            changes.clearEncryption -> null
            changes.encryption != null -> changes.encryption.takeUnless { it.isNull }
            else -> vault.encryption
        }
        if (!vault.isOwner && changes.clearPin && !changes.clearEncryption && changes.encryption == null && vault.isMemberCopy) {
            encryption = jobj("version" to j(1), "member" to kotlinx.serialization.json.JsonNull)
        }
        val isEmptyMemberEnc = encryption != null && encryption.obj?.containsKey("member") == true && encryption.obj?.get("member").isNull
        val hasActiveEncryption = encryption != null && !isEmptyMemberEnc
        val pin: JsonElement? = if (hasActiveEncryption) null else rawPin
        val hasLock = pin != null || hasActiveEncryption
        val hidden = hasLock && (changes.hidden ?: vault.hidden)
        val lockedDisplay = if (!hasLock) null else when {
            changes.clearLockedDisplay -> null
            changes.locked_display != null -> changes.locked_display.normalized()
            else -> vault.locked_display
        }
        val notify = when {
            changes.clearNotify -> null
            changes.notify != null -> changes.notify
            else -> vault.notify
        }
        val chat = if (isAdmin) when {
            changes.clearChat -> null
            changes.chat != null -> changes.chat
            else -> vault.chat
        } else vault.chat
        val pinnedAt = when {
            changes.clearPinnedAt -> null
            changes.pinned_at != null -> changes.pinned_at
            else -> vault.pinned_at
        }
        val archivedAt = when {
            changes.clearArchivedAt -> null
            changes.archived_at != null -> changes.archived_at
            else -> vault.archived_at
        }
        val name = if (isAdmin) changes.name?.trim()?.takeIf { it.isNotEmpty() } ?: vault.name else vault.name
        if (!vault.isOwner) {
            val withheld = if (isEmptyMemberEnc) true else vault.withheld
            val memberGrant = encryption?.obj?.get("member")?.obj?.get("grant")
            val memberHasGrant = memberGrant != null && !memberGrant.isNull
            val effectiveLock = if (withheld == true && !memberHasGrant) "none" else if (hasLock) "pin" else "none"
            return vault.copy(name = name, lock = effectiveLock, pin = pin, hidden = hidden, locked_display = lockedDisplay, encryption = encryption, withheld = withheld, notify = notify, chat = chat, pinned_at = pinnedAt, archived_at = archivedAt)
        }
        val membersNeedPin = when {
            changes.members_need_pin != null -> pin != null && !hasActiveEncryption && changes.members_need_pin
            pin == null || hasActiveEncryption -> false
            else -> vault.members_need_pin
        }
        val stoppedEncrypting = !hasActiveEncryption && vault.isEncrypted
        val becamePrivate = hasLock && !vault.isPrivate
        val override: String? = when {
            hasActiveEncryption -> null
            changes.ai_access != null -> if (changes.ai_access == "default") null else changes.ai_access
            becamePrivate -> null
            else -> vault.ai_access_override
        }
        val aiAccess = when {
            hasActiveEncryption -> "off"
            override != null -> override
            hasLock -> "off"
            else -> defaultAi
        }
        val cloudTranslate = when {
            hasActiveEncryption -> false
            changes.cloud_translate != null -> changes.cloud_translate
            stoppedEncrypting -> false
            else -> vault.cloud_translate ?: true
        }
        val photoOcr = when {
            hasActiveEncryption -> false
            changes.photo_ocr != null -> changes.photo_ocr
            stoppedEncrypting -> false
            else -> vault.photo_ocr ?: true
        }
        val clearTempAi = hasActiveEncryption || becamePrivate
        return vault.copy(
            name = name,
            lock = if (hasLock) "pin" else "none",
            pin = pin,
            hidden = hidden,
            locked_display = lockedDisplay,
            encryption = encryption,
            cloud_translate = cloudTranslate,
            photo_ocr = photoOcr,
            ai_temp_access = if (clearTempAi) null else vault.ai_temp_access,
            ai_access_until = if (clearTempAi) null else vault.ai_access_until,
            members_need_pin = membersNeedPin,
            ai_access = aiAccess,
            ai_access_override = override,
            notify = notify,
            chat = chat,
            pinned_at = pinnedAt,
            archived_at = archivedAt,
        )
    }

    /** Coalesces a new vault op into the queue. */
    fun enqueue(ops: List<PendingVaultOp>, next: PendingVaultOp): List<PendingVaultOp> {
        if (next.op == "ai_default") return ops.filter { it.op != "ai_default" } + next
        if (next.op == "folders") return ops.filter { it.op != "folders" } + next
        if (next.op == "update" && next.id != null && next.changes != null) {
            val idx = ops.indexOfFirst { (it.op == "create" || it.op == "update") && it.id == next.id }
            if (idx >= 0) {
                val prev = ops[idx]
                val merged = prev.copy(changes = (prev.changes ?: VaultChanges()).merging(next.changes))
                return ops.mapIndexed { i, o -> if (i == idx) merged else o }
            }
        }
        return ops + next
    }

    /** Overlays pending offline creates/updates on top of the server's vault list until synced. */
    fun overlay(server: List<Vault>, local: List<Vault>, ops: List<PendingVaultOp>, defaultAi: String = "write"): List<Vault> {
        if (ops.isEmpty()) return server
        var out = server
        var effectiveDefault = defaultAi
        for (op in ops) {
            when (op.op) {
                "ai_default" -> op.ai_access?.let { a ->
                    effectiveDefault = a
                    out = out.map { v ->
                        if (v.isOwner && !v.isPrivate && !v.isEncrypted && v.ai_access_override == null) v.copy(ai_access = a) else v
                    }
                }
                "create" -> if (op.id != null && out.none { it.id == op.id }) {
                    local.firstOrNull { it.id == op.id }?.let { out = out + it }
                }
                "update" -> if (op.id != null && op.changes != null) {
                    out = out.map { if (it.id == op.id) apply(op.changes, it, effectiveDefault) else it }
                }
            }
        }
        return out
    }
}
