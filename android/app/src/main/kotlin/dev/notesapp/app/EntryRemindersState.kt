package dev.notesapp.app

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import dev.notesapp.core.Card
import dev.notesapp.core.EntryReminderItem
import dev.notesapp.core.EntryReminders
import dev.notesapp.core.ScheduledCardItem
import dev.notesapp.core.StreamFilter
import dev.notesapp.core.TelegramMediaOut
import dev.notesapp.core.VaultScheduleCounts
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonObject
import java.util.UUID

/**
 * Holds active server-backed entry reminders & scheduled messages for the signed-in account,
 * runs a lightweight server-clock-adjusted due watcher, and exposes CRUD + "Schedule for later" operations.
 */
class EntryRemindersState(private val model: AppModel) {
    var reminders by mutableStateOf<List<EntryReminderItem>>(emptyList()); private set
    var scheduled by mutableStateOf<List<ScheduledCardItem>>(emptyList()); private set
    var loaded by mutableStateOf(false); private set
    /** True ONLY once `/api/entry-reminders` has returned a full authoritative snapshot for this session. */
    var hasServerSnapshot by mutableStateOf(false); private set

    private var clockOffsetMs: Long = 0L
    private var generation: Int = 0
    private var active: Boolean = true
    private var refreshAgain: Boolean = false
    private var refreshJob: Job? = null
    private var watcherJob: Job? = null
    /** Saying what's due, once the server has cleared it. A refresh meanwhile starts the watcher afresh, but not this: cut short, it would never be said. */
    private var fireJob: Job? = null
    private val firedIds = HashSet<String>()
    private val retryAfter = HashMap<String, Long>()
    private val retryAttempt = HashMap<String, Int>()

    fun reset() {
        generation++
        refreshAgain = false
        refreshJob?.cancel()
        refreshJob = null
        watcherJob?.cancel()
        watcherJob = null
        fireJob?.cancel()
        fireJob = null
        clockOffsetMs = 0L
        firedIds.clear()
        retryAfter.clear()
        retryAttempt.clear()
        reminders = emptyList()
        scheduled = emptyList()
        loaded = false
        hasServerSnapshot = false
        // What it asks is of the account just left.
        if (model.toast?.choices?.isNotEmpty() == true) model.toast = null
    }

    fun setActive(isForeground: Boolean) {
        if (active == isForeground) return
        active = isForeground
        if (active) {
            armWatcher()
        } else {
            watcherJob?.cancel()
            watcherJob = null
        }
    }

    fun pendingScheduledVaultIds(): Set<String> =
        scheduled.mapTo(HashSet()) { it.vaultId }

    private fun isSuppressed(r: EntryReminderItem, cardsById: Map<String, Card> = model.index.byId, nowMs: Long = serverNowMs()): Boolean {
        val card = cardsById[r.cardId]
        val vault = model.vault(r.vaultId)
        return Reminders.isEntryReminderCardSuppressed(card, vault, nowMs)
    }

    /**
     * Schedules/updates OS AlarmManager notifications for all active, non-suppressed entry reminders.
     * When `reminders` have not yet been loaded from the server (e.g. cold boot or offline launch),
     * preserves persisted alarms instead of wiping open-space alarms with an empty list (unless reminders are turned OFF).
     */
    fun rescheduleOsAlarms(forceReRegister: Boolean = false) {
        if (model.accountId.isBlank() || model.phase != AppModel.Phase.signedIn) return
        if (!Reminders.on(model.context)) {
            Reminders.rescheduleEntryReminders(
                c = model.context,
                reminders = emptyList(),
                cardsById = model.index.byId,
                vaults = model.vaults,
                locked = model.lockedVaults,
                clockOffsetMs = clockOffsetMs,
                forceReRegister = forceReRegister,
            )
            return
        }
        if (!hasServerSnapshot) {
            Reminders.reregisterPersistedEntryReminders(
                c = model.context,
                vaults = model.vaults,
                locked = model.lockedVaults,
                cardsById = model.index.byId,
                reRegisterAlarms = forceReRegister,
            )
            return
        }
        Reminders.rescheduleEntryReminders(
            c = model.context,
            reminders = reminders,
            cardsById = model.index.byId,
            vaults = model.vaults,
            locked = model.lockedVaults,
            clockOffsetMs = clockOffsetMs,
            forceReRegister = forceReRegister,
        )
    }

    /** Drops reminders for cards known deleted, view-once, or expired locally so badges/alarms disappear immediately. */
    fun pruneDeletedCards(cardsById: Map<String, Card>) {
        if (reminders.isEmpty()) {
            rescheduleOsAlarms()
            return
        }
        val now = serverNowMs()
        val next = reminders.filterNot { r -> isSuppressed(r, cardsById, now) }
        if (next.size != reminders.size) {
            reminders = next
            armWatcher()
        }
        rescheduleOsAlarms()
    }

    fun remindersForCard(cardId: String): List<EntryReminderItem> {
        val now = serverNowMs()
        return reminders.filter { it.cardId == cardId && !isSuppressed(it, nowMs = now) }
    }

    fun countsForVault(vaultId: String?): VaultScheduleCounts {
        if (vaultId == null) return VaultScheduleCounts()
        val locked = model.lockedVaults
        val v = model.vault(vaultId)
        if (v != null && v.hidden && v.id in locked) return VaultScheduleCounts()
        val rCount = reminders.count { it.vaultId == vaultId }
        val sCount = scheduled.count { it.vaultId == vaultId }
        return VaultScheduleCounts(reminders = rCount, scheduled = sCount)
    }

    fun visibleUpcomingCount(): Int {
        val locked = model.lockedVaults
        val rCount = reminders.count { r ->
            val v = model.vault(r.vaultId)
            !(v != null && v.hidden && v.id in locked)
        }
        val sCount = scheduled.count { s ->
            val v = model.vault(s.vaultId)
            !(v != null && v.hidden && v.id in locked)
        }
        return rCount + sCount
    }

    fun refresh() {
        if (model.accountId.isBlank() || model.phase != AppModel.Phase.signedIn) return
        if (refreshJob?.isActive == true) {
            refreshAgain = true
            return
        }
        val myGen = generation
        refreshJob = model.scope.launch {
            refreshInternal(myGen)
        }
    }

    /** Suspend refresh for `BackgroundSync` so remote entry reminders are fetched and armed as OS alarms while the app is closed. */
    suspend fun refreshNow() {
        if (model.accountId.isBlank() || model.phase != AppModel.Phase.signedIn) return
        refreshInternal(generation)
    }

    private suspend fun refreshInternal(myGen: Int) {
        try {
            do {
                refreshAgain = false
                val res = model.api.entryReminders()
                if (myGen != generation) return
                if (res.serverNow > 0L) {
                    clockOffsetMs = res.serverNow - System.currentTimeMillis()
                }
                val now = serverNowMs()
                val cardsById = model.index.byId
                val nextRem = res.reminders
                    .filterNot { isSuppressed(it, cardsById, now) }
                    .sortedBy { it.remindAt }
                val nextSched = res.scheduled.sortedBy { it.sendAt }
                val alive = HashSet<String>(nextRem.size + nextSched.size)
                nextRem.forEach { alive.add(it.id) }
                nextSched.forEach { alive.add(it.id) }
                retryAfter.keys.retainAll(alive)
                retryAttempt.keys.retainAll(alive)
                reminders = nextRem
                scheduled = nextSched
                loaded = true
                hasServerSnapshot = true
                armWatcher()
                rescheduleOsAlarms()
            } while (refreshAgain && myGen == generation && model.accountId.isNotBlank() && model.phase == AppModel.Phase.signedIn)
        } catch (e: CancellationException) {
            throw e
        } catch (_: Exception) {
            // Offline or transient failure: keep current snapshot.
        } finally {
            if (myGen == generation) refreshJob = null
        }
    }

    private fun serverNowMs(): Long = System.currentTimeMillis() + clockOffsetMs

    private fun armWatcher() {
        watcherJob?.cancel()
        watcherJob = null
        if (!active || (reminders.isEmpty() && scheduled.isEmpty())) return
        val myGen = generation
        watcherJob = model.scope.launch {
            while (isActive && myGen == generation && active) {
                val now = serverNowMs()
                var nextWakeAt = Long.MAX_VALUE
                var dueAny = false

                for (r in reminders) {
                    if (r.id in firedIds) continue
                    val blockedUntil = retryAfter[r.id] ?: 0L
                    val at = maxOf(r.remindAt, blockedUntil)
                    if (at <= now) {
                        dueAny = true
                    } else if (at < nextWakeAt) {
                        nextWakeAt = at
                    }
                }
                for (s in scheduled) {
                    val blockedUntil = retryAfter[s.id] ?: 0L
                    val at = maxOf(s.sendAt, blockedUntil)
                    if (at <= now) {
                        dueAny = true
                    } else if (at < nextWakeAt) {
                        nextWakeAt = at
                    }
                }

                if (dueAny) {
                    val firing = fireJob?.takeIf { it.isActive } ?: model.scope.launch { fireDueItems(myGen) }.also { fireJob = it }
                    firing.join()
                    delay(1_500L)
                    continue
                }
                if (nextWakeAt == Long.MAX_VALUE) break
                val waitMs = (nextWakeAt - serverNowMs()).coerceIn(500L, 60_000L)
                delay(waitMs)
            }
        }
    }

    private fun backoffIds(ids: Iterable<String>) {
        val now = serverNowMs()
        for (id in ids) {
            val attempt = (retryAttempt[id] ?: 0) + 1
            retryAttempt[id] = attempt
            val backoff = minOf(5 * 60_000L, 15_000L * (1L shl minOf(attempt - 1, 4)))
            retryAfter[id] = now + backoff
        }
    }

    /** Says what's due, with the web's Open and Snooze; several at once are one message. */
    private fun sayDue(due: List<Pair<EntryReminderItem, String>>) {
        val (first, label) = due.firstOrNull() ?: return
        val message = if (due.size == 1) "Reminder: $label" else "${due.size} reminders due: $label (+${due.size - 1} more)"
        val choices = if (due.size == 1) {
            listOf(
                "Open" to { model.openEntry = first.cardId },
                "Snooze 15m" to { snooze(listOf(first), 15) },
                "Snooze 1h" to { snooze(listOf(first), 60) },
            )
        } else {
            listOf("View all" to { model.page = Page.Reminders }, "Snooze all 15m" to { snooze(due.map { it.first }, 15) })
        }
        model.toast = Toast(message, undo = false, choices = choices)
    }

    /** Reminds this person again in a while: only them, so no one else's reminder moves and a viewer may do it too. */
    private fun snooze(due: List<EntryReminderItem>, minutes: Int) {
        val myGen = generation
        val at = serverNowMs() + minutes * 60_000L
        model.scope.launch {
            var failed = 0
            for (r in due) {
                if (myGen != generation) return@launch
                try {
                    setReminder(r.cardId, r.vaultId, at, title = r.title)
                } catch (e: CancellationException) {
                    throw e
                } catch (_: Exception) {
                    failed++
                }
            }
            if (myGen != generation) return@launch
            val length = if (minutes >= 60) "${minutes / 60}h" else "${minutes}m"
            model.say(
                when {
                    failed > 0 && due.size == 1 -> "Couldn’t snooze reminder"
                    failed > 0 -> "Couldn’t snooze $failed of ${due.size} reminders"
                    due.size == 1 -> "Snoozed for $length"
                    else -> "Snoozed ${due.size} reminders for $length"
                },
            )
        }
    }

    private suspend fun fireDueItems(myGen: Int) {
        val now = serverNowMs()
        val dueReminders = reminders.filter { r ->
            r.id !in firedIds && r.remindAt <= now && (retryAfter[r.id] ?: 0L) <= now
        }
        val dueScheduled = scheduled.filter { s ->
            s.sendAt <= now && (retryAfter[s.id] ?: 0L) <= now
        }
        if (dueReminders.isEmpty() && dueScheduled.isEmpty()) return

        try {
            val res = model.api.deliverDueEntryReminders()
            if (myGen != generation) return

            if (dueReminders.isNotEmpty()) {
                val locked = model.lockedVaults
                val said = ArrayList<Pair<EntryReminderItem, String>>()
                for (r in dueReminders) {
                    firedIds.add(r.id)
                    retryAfter.remove(r.id)
                    retryAttempt.remove(r.id)
                    // Cancel the matching OS alarm so the user doesn't receive a duplicate OS notification right after foreground delivery.
                    Reminders.cancelEntryReminder(model.context, r.id)
                    val v = model.vault(r.vaultId)
                    val isLocked = r.vaultId in locked
                    if (isLocked && v?.hidden == true) continue
                    val card = model.card(r.cardId)
                    if (Reminders.isEntryReminderCardSuppressed(card, v, now)) continue
                    val isPrivate = isLocked || v == null || v.isPrivate || v.isEncrypted
                    val label = if (isPrivate) {
                        "Private reminder"
                    } else {
                        card?.displayTitle?.ifBlank { null }
                            ?: r.title.ifBlank { null }
                            ?: "Entry reminder"
                    }
                    said.add(r to label)
                }
                sayDue(said)
                val firedSet = dueReminders.mapTo(HashSet()) { it.id }
                reminders = reminders.filterNot { it.id in firedSet }
                rescheduleOsAlarms()
            }

            if (dueScheduled.isNotEmpty() && res.published == 0) {
                // Slow-mode or server clock skew prevented immediate publish; back off instead of spinning.
                backoffIds(dueScheduled.map { it.id })
            } else {
                for (s in dueScheduled) {
                    retryAfter.remove(s.id)
                    retryAttempt.remove(s.id)
                }
            }

            if (res.published > 0 || res.reminded > 0) {
                refresh()
                if (res.published > 0) model.sync?.sync()
            }
        } catch (e: CancellationException) {
            throw e
        } catch (_: Exception) {
            backoffIds(dueReminders.map { it.id } + dueScheduled.map { it.id })
        }
    }

    suspend fun setReminder(
        cardId: String,
        vaultId: String,
        remindAt: Long,
        scope: String = "me",
        title: String = "",
    ): EntryReminderItem {
        val myGen = generation
        val created = model.api.createEntryReminder(cardId, vaultId, remindAt, scope, title)
        if (myGen != generation) return created
        firedIds.remove(created.id)
        retryAfter.remove(created.id)
        retryAttempt.remove(created.id)
        reminders = (reminders.filterNot { it.id == created.id } + created).sortedBy { it.remindAt }
        loaded = true
        armWatcher()
        if (hasServerSnapshot) {
            rescheduleOsAlarms()
        } else {
            Reminders.upsertEntryReminder(
                c = model.context,
                reminder = created,
                card = model.index.byId[created.cardId],
                vault = model.vault(created.vaultId),
                isLocked = created.vaultId in model.lockedVaults,
                clockOffsetMs = clockOffsetMs,
            )
            refresh()
        }
        return created
    }

    suspend fun rescheduleReminder(
        id: String,
        remindAt: Long? = null,
        scope: String? = null,
    ): EntryReminderItem {
        val myGen = generation
        val updated = model.api.updateEntryReminder(id, remindAt, scope)
        if (myGen != generation) return updated
        firedIds.remove(updated.id)
        retryAfter.remove(updated.id)
        retryAttempt.remove(updated.id)
        val removedDuplicateIds = ArrayList<String>()
        reminders = reminders.filter { r ->
            val keep = when {
                r.id == id -> false
                r.cardId != updated.cardId -> true
                updated.scope == "everyone" && r.scope == "everyone" -> false
                updated.scope == "me" && r.scope == "me" && r.userId == updated.userId -> false
                else -> true
            }
            if (!keep && r.id != id) removedDuplicateIds.add(r.id)
            keep
        }.plus(updated).sortedBy { it.remindAt }
        armWatcher()
        if (hasServerSnapshot) {
            rescheduleOsAlarms()
        } else {
            for (dupId in removedDuplicateIds) Reminders.cancelEntryReminder(model.context, dupId)
            Reminders.upsertEntryReminder(
                c = model.context,
                reminder = updated,
                card = model.index.byId[updated.cardId],
                vault = model.vault(updated.vaultId),
                isLocked = updated.vaultId in model.lockedVaults,
                clockOffsetMs = clockOffsetMs,
            )
            refresh()
        }
        return updated
    }

    suspend fun deleteReminder(id: String) {
        val myGen = generation
        model.api.deleteEntryReminder(id)
        if (myGen != generation) return
        firedIds.remove(id)
        retryAfter.remove(id)
        retryAttempt.remove(id)
        reminders = reminders.filterNot { it.id == id }
        Reminders.cancelEntryReminder(model.context, id)
        armWatcher()
        rescheduleOsAlarms()
    }

    suspend fun addScheduled(
        vaultId: String,
        sendAt: Long,
        payload: JsonObject,
        id: String = UUID.randomUUID().toString(),
        remind: Boolean = false,
        remindScope: String = "me",
    ): ScheduledCardItem {
        if (vaultId.isBlank()) throw IllegalStateException("Pick a space first")
        if (vaultId in model.lockedVaults) throw IllegalStateException("Unlock this space first")
        val myGen = generation
        val encoded = EntryReminders.encodeScheduledPayload(model.repo.keyring, payload, id, vaultId, sendAt)
        val created = model.api.scheduleCard(vaultId, sendAt, encoded, id, remind, remindScope)
        if (myGen != generation) return created
        retryAfter.remove(created.id)
        retryAttempt.remove(created.id)
        scheduled = (scheduled.filterNot { it.id == created.id } + created).sortedBy { it.sendAt }
        loaded = true
        armWatcher()
        if (!hasServerSnapshot) refresh()
        return created
    }

    suspend fun editScheduled(
        id: String,
        vaultId: String,
        sendAt: Long? = null,
        payload: JsonObject? = null,
        currentSendAt: Long? = null,
        remind: Boolean? = null,
        remindScope: String? = null,
    ): ScheduledCardItem {
        if (vaultId in model.lockedVaults) throw IllegalStateException("Unlock this space first")
        val myGen = generation
        val effectiveSendAt = sendAt ?: currentSendAt ?: scheduled.firstOrNull { it.id == id }?.sendAt ?: System.currentTimeMillis()
        val encoded = payload?.let { EntryReminders.encodeScheduledPayload(model.repo.keyring, it, id, vaultId, effectiveSendAt) }
        val updated = model.api.updateScheduledCard(id, sendAt, encoded, remind, remindScope)
        if (myGen != generation) return updated
        retryAfter.remove(updated.id)
        retryAttempt.remove(updated.id)
        scheduled = (scheduled.filterNot { it.id == id } + updated).sortedBy { it.sendAt }
        armWatcher()
        return updated
    }

    suspend fun sendScheduledNow(id: String): String {
        val myGen = generation
        val cardId = model.api.publishScheduledCardNow(id)
        if (myGen != generation) return cardId
        retryAfter.remove(id)
        retryAttempt.remove(id)
        scheduled = scheduled.filterNot { it.id == id }
        armWatcher()
        model.sync?.sync()
        return cardId
    }

    suspend fun deleteScheduled(id: String) {
        val myGen = generation
        model.api.cancelScheduledCard(id)
        if (myGen != generation) return
        retryAfter.remove(id)
        retryAttempt.remove(id)
        scheduled = scheduled.filterNot { it.id == id }
        armWatcher()
    }

    /**
     * Turns an already-sent entry into a future scheduled entry in the same space:
     * creates the scheduled entry, soft-deletes the sent copy (rolling back on error), queues Telegram delete if
     * applicable with "Keep in Telegram", and offers safe View + Undo.
     */
    suspend fun scheduleExistingEntry(card: Card, sendAt: Long, remind: Boolean, remindScope: String) {
        if (card.vaultId in model.lockedVaults) throw IllegalStateException("Unlock this space first")
        val myGen = generation
        val vault = model.vault(card.vaultId)
        val payload = EntryReminders.cardToScheduledPayload(card, sendAt, model.authorFor(card.vaultId))
        val created = addScheduled(
            vaultId = card.vaultId,
            sendAt = sendAt,
            payload = payload,
            remind = remind,
            remindScope = remindScope,
        )
        if (myGen != generation) return

        val group = model.repo.action()
        try {
            model.repo.setDeleted(card.id, true, group)
        } catch (err: Exception) {
            runCatching { deleteScheduled(created.id) }
            throw err
        }

        val tgItems = if (TelegramLiveService.currentUser != null && card.telegram != null &&
            TelegramMediaOut.canDeleteInTelegram(card, vault, model.accountId)
        ) {
            listOf(card.id to card.telegram!!.chat)
        } else {
            emptyList()
        }
        val tgQueued = if (tgItems.isNotEmpty()) TelegramLiveService.askToDeleteInTelegram(model, tgItems) else emptyList()

        val timeText = EntryReminders.formatReminderTime(sendAt)
        val onUndo: () -> Unit = {
            model.scope.launch {
                val cancelled = runCatching { deleteScheduled(created.id) }.isSuccess
                if (!cancelled) {
                    model.say("Couldn’t undo: scheduled message may have already been sent.")
                    return@launch
                }
                if (tgQueued.isNotEmpty()) TelegramLiveService.cancelDeleteInTelegram(model, tgQueued)
                model.perform { it.setDeleted(card.id, false) }
            }
        }
        if (tgQueued.isNotEmpty()) {
            model.showToast(
                Toast(
                    message = "Scheduled for $timeText · Deleting in Telegram…",
                    undo = true,
                    action = "Keep in Telegram" to {
                        model.scope.launch {
                            TelegramLiveService.cancelDeleteInTelegram(model, tgQueued)
                            model.say("Kept in Telegram")
                        }
                    },
                    onUndo = onUndo,
                ),
            )
        } else {
            model.showToast(
                Toast(
                    message = "Scheduled for $timeText",
                    undo = true,
                    action = "View" to {
                        model.page = Page.Journal(StreamFilter(vaultId = card.vaultId, reminder = true))
                    },
                    onUndo = onUndo,
                ),
            )
        }
    }
}
