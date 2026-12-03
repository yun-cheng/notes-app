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

    /** Builds a local `Vault` for an offline creation, matching the server's defaults. */
    /**
     * A new vault's name as the server takes it: trimmed, never empty, and at most 80 UTF-16 units (as the server
     * counts them), cut between whole code points, so a vault made here can always reach it.
     */
    fun spaceName(name: String?): String {
        val trimmed = name?.trim()?.takeIf { it.isNotEmpty() } ?: "Untitled vault"
        if (trimmed.length <= 80) return trimmed
        val end = if (Character.isHighSurrogate(trimmed[79])) 79 else 80
        return trimmed.substring(0, end).trimEnd()
    }

    fun newLocalVault(id: String, ownerId: String, changes: VaultChanges, now: Long, defaultAi: String = "off"): Vault {
        val pin: JsonElement? = if (changes.clearPin) null else changes.pin?.takeUnless { it.isNull }
        val hasPin = pin != null
        val rawEnc: JsonElement? = if (changes.clearEncryption) null else changes.encryption?.takeUnless { it.isNull }
        val isMemberEnc = rawEnc.obj?.containsKey("member") == true
        val encryption: JsonElement? = if (hasPin && rawEnc != null && !isMemberEnc) rawEnc else null
        val override: String? = when {
            encryption != null -> null
            changes.ai_access != null && changes.ai_access != "default" -> changes.ai_access
            else -> null
        }
        val aiAccess = when {
            encryption != null -> "off"
            override != null -> override
            hasPin -> "off"
            else -> defaultAi
        }
        val name = spaceName(changes.name)
        return Vault(
            id = id,
            name = name,
            owner_id = ownerId,
            lock = if (hasPin) "pin" else "none",
            ai_access = aiAccess,
            created_at = now,
            pin = pin,
            hidden = hasPin && (changes.hidden == true),
            role = "owner",
            members = 1,
            encryption = encryption,
            members_need_pin = hasPin && encryption == null && (changes.members_need_pin == true),
            ai_access_override = override,
        )
    }

    /** Applies `changes` locally to an existing `Vault`. */
    fun apply(changes: VaultChanges, vault: Vault, defaultAi: String = "off"): Vault {
        val pin: JsonElement? = when {
            changes.clearPin -> null
            changes.pin != null -> changes.pin.takeUnless { it.isNull }
            else -> vault.pin
        }
        val hasPin = pin != null
        val hidden = hasPin && (changes.hidden ?: vault.hidden)
        val notify = when {
            changes.clearNotify -> null
            changes.notify != null -> changes.notify
            else -> vault.notify
        }
        val chat = if (vault.isAdmin) when {
            changes.clearChat -> null
            changes.chat != null -> changes.chat
            else -> vault.chat
        } else vault.chat
        val pinnedAt = when {
            changes.clearPinnedAt -> null
            changes.pinned_at != null -> changes.pinned_at
            else -> vault.pinned_at
        }
        val name = if (vault.isAdmin) changes.name?.trim()?.takeIf { it.isNotEmpty() } ?: vault.name else vault.name
        if (!vault.isOwner) {
            val enc: JsonElement? = when {
                changes.clearEncryption -> null
                changes.encryption != null -> changes.encryption.takeUnless { it.isNull }
                !hasPin -> null
                else -> vault.encryption
            }
            return vault.copy(name = name, lock = if (hasPin) "pin" else "none", pin = pin, hidden = hidden, encryption = enc, notify = notify, chat = chat, pinned_at = pinnedAt)
        }
        val encryption: JsonElement? = when {
            changes.clearEncryption -> null
            changes.encryption != null -> changes.encryption.takeUnless { it.isNull }
            !hasPin -> null
            else -> vault.encryption
        }
        val hasEnc = encryption != null
        val membersNeedPin = when {
            changes.members_need_pin != null -> hasPin && !hasEnc && changes.members_need_pin
            !hasPin || hasEnc -> false
            else -> vault.members_need_pin
        }
        val override: String? = when {
            hasEnc -> null
            changes.ai_access != null -> if (changes.ai_access == "default") null else changes.ai_access
            hasPin && !vault.isPrivate -> null
            else -> vault.ai_access_override
        }
        val aiAccess = when {
            hasEnc -> "off"
            override != null -> override
            hasPin -> "off"
            else -> defaultAi
        }
        return vault.copy(
            name = name,
            lock = if (hasPin) "pin" else "none",
            pin = pin,
            hidden = hidden,
            encryption = encryption,
            members_need_pin = membersNeedPin,
            ai_access = aiAccess,
            ai_access_override = override,
            notify = notify,
            chat = chat,
            pinned_at = pinnedAt,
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
    fun overlay(server: List<Vault>, local: List<Vault>, ops: List<PendingVaultOp>, defaultAi: String = "off"): List<Vault> {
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
