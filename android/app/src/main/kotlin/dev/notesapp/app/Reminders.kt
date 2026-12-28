package dev.notesapp.app

import android.app.AlarmManager
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import dev.notesapp.core.Card
import dev.notesapp.core.CardIndex
import dev.notesapp.core.CardType
import dev.notesapp.core.DateKey
import dev.notesapp.core.EntryReminderItem
import dev.notesapp.core.TimeKey
import dev.notesapp.core.Vault
import java.net.URLDecoder
import java.net.URLEncoder
import java.time.LocalTime
import java.time.ZoneId
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull

/**
 * Due-date reminders and shared-vault chat notifications on this device, as the web app's: an open todo with a due
 * date (not waiting, archived or a template) reminds at its time less the lead, or for a date alone at the time
 * picked, and newly arrived messages/replies in shared vaults notify per vault rules.
 */
object Reminders {
    private const val MOST = 60
    private const val CHANNEL = "due"
    private const val MESSAGES_CHANNEL = "messages"
    /** What's scheduled now; null until this run of the app first schedules, so what an earlier run left is cleared. */
    private var scheduled: String? = null
    private var scheduledEntryReminders: String? = null

    private fun prefs(c: Context) = c.getSharedPreferences("reminders", Context.MODE_PRIVATE)
    fun on(c: Context) = prefs(c).getBoolean("on", false)
    fun at(c: Context) = prefs(c).getString("at", null) ?: "09:00"
    fun lead(c: Context) = prefs(c).getInt("lead", 0)
    fun set(c: Context, on: Boolean? = null, at: String? = null, lead: Int? = null) {
        prefs(c).edit().apply { on?.let { putBoolean("on", it) }; at?.let { putString("at", it) }; lead?.let { putInt("lead", it) } }.apply()
        scheduled = "-"
        scheduledEntryReminders = "-"
    }

    /** Whether a notification would show here: turned on in the app, and still allowed by the system. */
    fun reach(c: Context) = on(c) && c.getSystemService(NotificationManager::class.java).areNotificationsEnabled()

    /** Says a reminder was set, and offers to turn notifications on while this device wouldn't show it. */
    fun saySet(message: String, model: AppModel) {
        if (reach(model.context)) return model.say(message)
        model.showToast(
            Toast("$message. Notifications are off on this device.", undo = false, action = "Turn on" to {
                if (on(model.context)) {
                    // On in the app, so it's the system that holds them back.
                    val system = Intent(android.provider.Settings.ACTION_APP_NOTIFICATION_SETTINGS)
                        .putExtra(android.provider.Settings.EXTRA_APP_PACKAGE, model.context.packageName)
                        .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                    runCatching { model.context.startActivity(system) }
                } else {
                    model.settingsRoute = SettingsRoute.Notifications
                    model.page = Page.Settings
                }
            }),
        )
    }

    /** When a todo reminds, in milliseconds, or null. */
    fun fireAt(c: Context, card: Card): Long? {
        if (card.type != CardType.todo || card.isDone || card.waiting || card.archived || card.template) return null
        val day = DateKey.parse(card.due) ?: return null
        val time = card.dueTime ?: at(c)
        val (hour, minute) = parseHourMinute(time) ?: return null
        var ms = day.atTime(LocalTime.of(hour, minute)).atZone(ZoneId.systemDefault()).toInstant().toEpochMilli()
        if (card.dueTime != null) ms -= lead(c) * 60_000L
        return ms
    }

    private fun pending(c: Context, id: String, card: Card? = null, isPrivate: Boolean = false): PendingIntent {
        val intent = Intent(c, ReminderReceiver::class.java).setAction("due:$id").putExtra("cardId", id)
        if (isPrivate) {
            intent.putExtra("title", "Private reminder")
            intent.putExtra("body", "Due reminder")
            intent.putExtra("private", true)
        } else if (card != null) {
            intent.putExtra("title", card.title.trim().ifEmpty { "Todo" })
            intent.putExtra("body", card.dueTime?.let { "Due at ${TimeKey.format(it)}" } ?: "Due today")
        }
        return PendingIntent.getBroadcast(c, id.hashCode(), intent, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
    }

    /** A notification now, to see that reminders reach this device, as the web's Send a test. */
    fun test(c: Context) {
        channel(c)
        val n = Notification.Builder(c, CHANNEL)
            .setSmallIcon(android.R.drawable.ic_popup_reminder)
            .setContentTitle("Test reminder")
            .setContentText("Reminders reach this device.")
            .setAutoCancel(true)
            .build()
        runCatching { c.getSystemService(NotificationManager::class.java).notify(1, n) }
    }

    /** Schedules the soonest reminders again from the todos as they are now, preserving already-scheduled alarms in locked vaults. */
    fun reschedule(
        c: Context,
        index: CardIndex,
        vaults: List<Vault> = emptyList(),
        locked: Set<String> = emptySet(),
        forceReRegister: Boolean = false,
    ) {
        val now = System.currentTimeMillis()
        val vaultById = vaults.associateBy { it.id }
        val enabled = on(c)
        val soon = if (enabled) index.todos.mapNotNull { card -> fireAt(c, card)?.let { card to it } }.filter { it.second > now }.sortedBy { it.second }.take(MOST) else emptyList()
        val signature = buildString {
            append(enabled).append(';')
            append(ZoneId.systemDefault().id).append(';')
            append(locked.sorted().joinToString(",")).append(';')
            append(vaults.filter { it.hidden }.map { it.id }.sorted().joinToString(",")).append(';')
            append(vaults.filter { it.isPrivate || it.isEncrypted }.map { it.id }.sorted().joinToString(",")).append(';')
            append(soon.joinToString(",") { (card, at) ->
                val v = vaultById[card.vaultId]
                val priv = v != null && (v.isPrivate || v.isEncrypted)
                "${card.id}|${if (priv) "priv" else card.title}|$at"
            })
        }
        if (!forceReRegister && signature == scheduled) return
        scheduled = signature
        val alarms = c.getSystemService(AlarmManager::class.java)
        val previous = scheduledEntries(c)
        val keptLocked = HashSet<String>()
        for (entry in previous) {
            val parts = entry.split('|')
            val id = parts[0]
            val vid = parts.getOrNull(1)
            val alreadyMasked = parts.getOrNull(2) == "p"
            val savedAt = parts.getOrNull(3)?.toLongOrNull()
            // Preserve alarms already set AND masked as private for non-hidden locked vaults;
            // cancel alarms for hidden locked spaces so they never fire while hidden.
            if (enabled && vid != null && vid in locked && alreadyMasked && vaultById[vid]?.hidden != true && (savedAt == null || savedAt > now)) {
                keptLocked.add(entry)
                if (forceReRegister && savedAt != null && savedAt > now) {
                    runCatching { alarms.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, savedAt, pending(c, id, card = null, isPrivate = true)) }
                }
            } else {
                runCatching { alarms.cancel(pending(c, id)) }
            }
        }
        for ((card, at) in soon) {
            val v = vaultById[card.vaultId]
            val isPrivate = v != null && (v.isPrivate || v.isEncrypted)
            runCatching { alarms.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, at, pending(c, card.id, card, isPrivate)) }
        }
        // Kept on the device, so the next run of the app can cancel what this one set, for todos it may not see then.
        val nextEntries = HashSet(keptLocked)
        for ((card, at) in soon) {
            val v = vaultById[card.vaultId]
            val isPrivate = v != null && (v.isPrivate || v.isEncrypted)
            nextEntries.add("${card.id}|${card.vaultId}|${if (isPrivate) "p" else "o"}|$at")
        }
        prefs(c).edit().putStringSet("ids", nextEntries).apply()
    }

    private fun scheduledEntries(c: Context): Set<String> = prefs(c).getStringSet("ids", null) ?: emptySet()
    private fun scheduledEntryReminderEntries(c: Context): Set<String> = prefs(c).getStringSet("erem_ids", null) ?: emptySet()

    private fun pendingEntryReminder(
        c: Context,
        reminderId: String,
        cardId: String = "",
        vaultId: String = "",
        title: String? = null,
        body: String? = null,
        isPrivate: Boolean = false,
    ): PendingIntent {
        val intent = Intent(c, ReminderReceiver::class.java)
            .setAction("erem:$reminderId")
            .putExtra("reminderId", reminderId)
            .putExtra("vaultId", vaultId)
        if (isPrivate) {
            intent.putExtra("title", "Private reminder")
            intent.putExtra("body", "Entry reminder")
            intent.putExtra("private", true)
        } else {
            if (cardId.isNotEmpty()) intent.putExtra("cardId", cardId)
            intent.putExtra("title", title?.trim()?.ifEmpty { null } ?: "Entry reminder")
            intent.putExtra("body", body?.trim()?.ifEmpty { null } ?: "Reminder")
            intent.putExtra("private", false)
        }
        return PendingIntent.getBroadcast(
            c,
            ("erem:$reminderId").hashCode(),
            intent,
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
    }

    /** True when a card must suppress reminders (deleted, view-once, or disappearing timer expired). */
    fun isEntryReminderCardSuppressed(card: Card?, vault: Vault?, nowMs: Long = System.currentTimeMillis()): Boolean {
        if (card == null) return false
        if (card.deleted || card.viewOnce) return true
        return card.isExpired(vault?.chat, nowMs)
    }

    /**
     * Schedules native OS AlarmManager notifications for upcoming server-backed `entry_reminders`, matching
     * Todo due-date alarms:
     * - Suppresses deleted, view-once, and expired disappearing cards, plus hidden locked vaults.
     * - Masks private and encrypted vaults (`"Private reminder"`, `VISIBILITY_PRIVATE`, no `cardId` extra on click,
     *   never persisting plaintext title to SharedPreferences).
     * - Preserves already-masked alarms for non-hidden locked vaults across lock/boot boundaries.
     */
    fun rescheduleEntryReminders(
        c: Context,
        reminders: List<EntryReminderItem>,
        cardsById: Map<String, Card>,
        vaults: List<Vault> = emptyList(),
        locked: Set<String> = emptySet(),
        clockOffsetMs: Long = 0L,
        forceReRegister: Boolean = false,
        nowMs: Long = System.currentTimeMillis(),
    ) {
        val vaultById = vaults.associateBy { it.id }
        val enabled = on(c)
        data class Planned(
            val id: String,
            val cardId: String,
            val vaultId: String,
            val triggerAt: Long,
            val isPrivate: Boolean,
            val title: String,
            val body: String,
            val scope: String,
        )
        val serverNow = nowMs + clockOffsetMs
        val planned = if (enabled) {
            reminders.mapNotNull { r ->
                val v = vaultById[r.vaultId]
                val isLocked = r.vaultId in locked
                if (v != null && v.hidden && isLocked) return@mapNotNull null
                val card = cardsById[r.cardId]
                if (isEntryReminderCardSuppressed(card, v, serverNow)) return@mapNotNull null
                val triggerAt = r.remindAt - clockOffsetMs
                if (triggerAt <= nowMs) return@mapNotNull null
                val isPrivate = isLocked || v == null || v.isPrivate || v.isEncrypted
                val safeTitle = if (isPrivate) {
                    ""
                } else {
                    card?.displayTitle?.trim()?.ifEmpty { null }
                        ?: r.title.trim().ifEmpty { null }
                        ?: "Entry reminder"
                }
                val body = if (isPrivate) "Entry reminder" else if (r.scope == "everyone") "Shared reminder" else "Reminder"
                Planned(r.id, r.cardId, r.vaultId, triggerAt, isPrivate, safeTitle, body, r.scope)
            }.sortedBy { it.triggerAt }.take(MOST)
        } else emptyList()

        val signature = buildString {
            append(enabled).append(';')
            append(locked.sorted().joinToString(",")).append(';')
            append(vaults.filter { it.hidden }.map { it.id }.sorted().joinToString(",")).append(';')
            append(vaults.filter { it.isPrivate || it.isEncrypted }.map { it.id }.sorted().joinToString(",")).append(';')
            append(planned.joinToString(",") { p ->
                "${p.id}|${p.cardId}|${if (p.isPrivate) "p" else p.title}|${p.triggerAt}|${p.scope}"
            })
        }
        if (!forceReRegister && signature == scheduledEntryReminders) return
        scheduledEntryReminders = signature

        val alarms = c.getSystemService(AlarmManager::class.java)
        val previous = scheduledEntryReminderEntries(c)
        val plannedIds = planned.mapTo(HashSet()) { it.id }
        val keptLocked = HashSet<String>()
        for (entry in previous) {
            val parts = entry.split('|')
            val rid = parts.getOrNull(0)?.takeIf { it.isNotEmpty() } ?: continue
            val vid = parts.getOrNull(2).orEmpty()
            val alreadyMasked = parts.getOrNull(3) == "p"
            val savedAt = parts.getOrNull(4)?.toLongOrNull()
            val isHiddenLocked = vid.isNotEmpty() && vid in locked && vaultById[vid]?.hidden == true
            val preserveLocked = enabled &&
                rid !in plannedIds &&
                vid.isNotEmpty() &&
                vid in locked &&
                alreadyMasked &&
                !isHiddenLocked &&
                savedAt != null &&
                savedAt > nowMs
            if (preserveLocked) {
                keptLocked.add(entry)
                if (forceReRegister) {
                    runCatching {
                        alarms.setAndAllowWhileIdle(
                            AlarmManager.RTC_WAKEUP,
                            savedAt!!,
                            pendingEntryReminder(c, rid, vaultId = vid, isPrivate = true),
                        )
                    }
                }
            } else {
                runCatching { alarms.cancel(pendingEntryReminder(c, rid)) }
            }
        }

        val nextEntries = HashSet(keptLocked)
        for (p in planned) {
            runCatching {
                alarms.setAndAllowWhileIdle(
                    AlarmManager.RTC_WAKEUP,
                    p.triggerAt,
                    pendingEntryReminder(
                        c = c,
                        reminderId = p.id,
                        cardId = if (p.isPrivate) "" else p.cardId,
                        vaultId = p.vaultId,
                        title = if (p.isPrivate) null else p.title,
                        body = p.body,
                        isPrivate = p.isPrivate,
                    ),
                )
            }
            val encodedTitle = if (p.isPrivate) "" else runCatching {
                URLEncoder.encode(p.title.take(120), "UTF-8")
            }.getOrDefault("")
            val safeCardId = if (p.isPrivate) "" else p.cardId
            nextEntries.add("${p.id}|$safeCardId|${p.vaultId}|${if (p.isPrivate) "p" else "o"}|${p.triggerAt}|${p.scope}|$encodedTitle")
        }
        prefs(c).edit().putStringSet("erem_ids", nextEntries).apply()
    }

    /** Re-arms (or prunes) persisted entry-reminder alarms before server `/api/entry-reminders` finishes loading (e.g. cold boot or offline launch). */
    fun reregisterPersistedEntryReminders(
        c: Context,
        vaults: List<Vault> = emptyList(),
        locked: Set<String> = emptySet(),
        cardsById: Map<String, Card> = emptyMap(),
        reRegisterAlarms: Boolean = true,
        nowMs: Long = System.currentTimeMillis(),
    ) {
        if (!on(c)) return
        val alarms = c.getSystemService(AlarmManager::class.java)
        val vaultById = vaults.associateBy { it.id }
        val kept = HashSet<String>()
        for (entry in scheduledEntryReminderEntries(c)) {
            val parts = entry.split('|')
            val rid = parts.getOrNull(0)?.takeIf { it.isNotEmpty() } ?: continue
            val cid = parts.getOrNull(1).orEmpty()
            val vid = parts.getOrNull(2).orEmpty()
            val masked = parts.getOrNull(3) == "p"
            val triggerAt = parts.getOrNull(4)?.toLongOrNull() ?: continue
            val scope = parts.getOrNull(5).orEmpty()
            val encodedTitle = parts.getOrNull(6).orEmpty()
            if (triggerAt <= nowMs) {
                runCatching { alarms.cancel(pendingEntryReminder(c, rid)) }
                continue
            }
            val v = vaultById[vid]
            if (v != null && v.hidden && vid in locked) {
                runCatching { alarms.cancel(pendingEntryReminder(c, rid)) }
                continue
            }
            val card = cid.takeIf { it.isNotEmpty() }?.let { cardsById[it] }
            if (isEntryReminderCardSuppressed(card, v, nowMs)) {
                runCatching { alarms.cancel(pendingEntryReminder(c, rid)) }
                continue
            }
            val isPrivate = masked || vid in locked || (v != null && (v.isPrivate || v.isEncrypted))
            val upgradedToPrivate = isPrivate && !masked
            val title = if (isPrivate) null else runCatching { URLDecoder.decode(encodedTitle, "UTF-8") }.getOrNull()
            val body = if (isPrivate) "Entry reminder" else if (scope == "everyone") "Shared reminder" else "Reminder"
            if (reRegisterAlarms || upgradedToPrivate) {
                runCatching {
                    alarms.setAndAllowWhileIdle(
                        AlarmManager.RTC_WAKEUP,
                        triggerAt,
                        pendingEntryReminder(
                            c = c,
                            reminderId = rid,
                            cardId = if (isPrivate) "" else cid,
                            vaultId = vid,
                            title = title,
                            body = body,
                            isPrivate = isPrivate,
                        ),
                    )
                }
            }
            if (upgradedToPrivate) {
                kept.add("$rid||$vid|p|$triggerAt|$scope|")
            } else {
                kept.add(entry)
            }
        }
        prefs(c).edit().putStringSet("erem_ids", kept).apply()
    }

    /** Upserts a single entry-reminder OS alarm without wiping other persisted alarms before the full server snapshot loads. */
    fun upsertEntryReminder(
        c: Context,
        reminder: EntryReminderItem,
        card: Card?,
        vault: Vault?,
        isLocked: Boolean,
        clockOffsetMs: Long = 0L,
        nowMs: Long = System.currentTimeMillis(),
    ) {
        if (!on(c)) return
        if (vault != null && vault.hidden && isLocked) return
        val serverNow = nowMs + clockOffsetMs
        if (isEntryReminderCardSuppressed(card, vault, serverNow)) return
        val triggerAt = reminder.remindAt - clockOffsetMs
        if (triggerAt <= nowMs) return
        val isPrivate = isLocked || vault == null || vault.isPrivate || vault.isEncrypted
        val safeTitle = if (isPrivate) {
            ""
        } else {
            card?.displayTitle?.trim()?.ifEmpty { null }
                ?: reminder.title.trim().ifEmpty { null }
                ?: "Entry reminder"
        }
        val body = if (isPrivate) "Entry reminder" else if (reminder.scope == "everyone") "Shared reminder" else "Reminder"
        val alarms = c.getSystemService(AlarmManager::class.java)
        runCatching {
            alarms.setAndAllowWhileIdle(
                AlarmManager.RTC_WAKEUP,
                triggerAt,
                pendingEntryReminder(
                    c = c,
                    reminderId = reminder.id,
                    cardId = if (isPrivate) "" else reminder.cardId,
                    vaultId = reminder.vaultId,
                    title = if (isPrivate) null else safeTitle,
                    body = body,
                    isPrivate = isPrivate,
                ),
            )
        }
        val encodedTitle = if (isPrivate) "" else runCatching {
            URLEncoder.encode(safeTitle.take(120), "UTF-8")
        }.getOrDefault("")
        val safeCardId = if (isPrivate) "" else reminder.cardId
        val next = scheduledEntryReminderEntries(c)
            .filterNot { it.substringBefore('|') == reminder.id }
            .toMutableSet()
        next.add("${reminder.id}|$safeCardId|${reminder.vaultId}|${if (isPrivate) "p" else "o"}|$triggerAt|${reminder.scope}|$encodedTitle")
        prefs(c).edit().putStringSet("erem_ids", next).apply()
        scheduledEntryReminders = "-"
    }

    /** Cancels a single entry-reminder OS alarm (e.g. when already delivered in the foreground). */
    fun cancelEntryReminder(c: Context, reminderId: String) {
        if (reminderId.isBlank()) return
        val alarms = c.getSystemService(AlarmManager::class.java)
        runCatching { alarms.cancel(pendingEntryReminder(c, reminderId)) }
        val existing = scheduledEntryReminderEntries(c)
        val next = existing.filterNot { it.substringBefore('|') == reminderId }.toSet()
        if (next.size != existing.size) {
            prefs(c).edit().putStringSet("erem_ids", next).apply()
            scheduledEntryReminders = "-"
        }
    }

    /** Cancels every reminder and active notification this device set, as an account signs out or switches. */
    fun cancelAll(c: Context) {
        val alarms = c.getSystemService(AlarmManager::class.java)
        for (entry in scheduledEntries(c)) {
            val id = entry.substringBefore('|')
            runCatching { alarms.cancel(pending(c, id)) }
        }
        for (entry in scheduledEntryReminderEntries(c)) {
            val rid = entry.substringBefore('|')
            if (rid.isNotEmpty()) runCatching { alarms.cancel(pendingEntryReminder(c, rid)) }
        }
        runCatching { c.getSystemService(NotificationManager::class.java).cancelAll() }
        prefs(c).edit().remove("ids").remove("erem_ids").apply()
        scheduled = null
        scheduledEntryReminders = null
    }

    fun channel(c: Context) {
        val nm = c.getSystemService(NotificationManager::class.java)
        nm.createNotificationChannel(NotificationChannel(CHANNEL, "Due todos", NotificationManager.IMPORTANCE_DEFAULT))
        nm.createNotificationChannel(NotificationChannel(MESSAGES_CHANNEL, "Shared space messages", NotificationManager.IMPORTANCE_DEFAULT))
    }

    /** Fires a local OS notification for a newly received shared-vault message or reply. */
    fun notifyMessage(c: Context, vault: Vault, sender: String?, body: String, isReply: Boolean) {
        channel(c)
        val isPrivate = vault.isPrivate || vault.isEncrypted
        val display = vault.resolveLockedDisplay(isPrivate)
        val openIntent = Intent(c, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP).apply {
            if (!vault.hidden) putExtra("vaultId", vault.id)
        }
        val groupKey = if (vault.hidden) "chat:private" else "chat:${vault.id}"
        val open = PendingIntent.getActivity(
            c,
            groupKey.hashCode(),
            openIntent,
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
        val spaceTitle = if (vault.hidden) "Notes" else display.name.ifBlank { "Space" }
        val safeSender = if (vault.hidden || display.style == "disguise" || isPrivate) null else sender
        val text = if (!safeSender.isNullOrBlank()) "$safeSender: $body" else body
        val n = Notification.Builder(c, MESSAGES_CHANNEL)
            .setSmallIcon(android.R.drawable.ic_dialog_email)
            .setContentTitle(if (isReply && !isPrivate) "$spaceTitle · Reply" else spaceTitle)
            .setContentText(text)
            .setVisibility(if (isPrivate) Notification.VISIBILITY_PRIVATE else Notification.VISIBILITY_PUBLIC)
            .setContentIntent(open)
            .setGroup(groupKey)
            .setAutoCancel(true)
            .build()
        runCatching { c.getSystemService(NotificationManager::class.java).notify(groupKey.hashCode(), n) }
    }

    /** Re-arms alarms after device boot, timezone shift, or wall-clock change before Android freezes the process. */
    class BootReceiver : BroadcastReceiver() {
        override fun onReceive(c: Context, intent: Intent) {
            if (!on(c)) return
            val app = c.applicationContext as? NotesApplication ?: return
            val pendingResult = goAsync()
            val isBoot = intent.action == Intent.ACTION_BOOT_COMPLETED
            app.model.scope.launch {
                try {
                    // Stay safely under Android's 10-second foreground broadcast ANR limit for TIMEZONE_CHANGED / TIME_SET.
                    withTimeoutOrNull(7_500L) {
                        while (!app.model.loaded && app.model.phase != AppModel.Phase.signedOut) {
                            delay(100)
                        }
                    }
                    if (app.model.loaded) {
                        reschedule(c.applicationContext, app.model.index, app.model.vaults, app.model.lockedVaults, forceReRegister = isBoot)
                        if (app.model.entryReminders.hasServerSnapshot) {
                            app.model.entryReminders.rescheduleOsAlarms(forceReRegister = isBoot)
                        } else {
                            reregisterPersistedEntryReminders(
                                c = c.applicationContext,
                                vaults = app.model.vaults,
                                locked = app.model.lockedVaults,
                                cardsById = app.model.index.byId,
                                reRegisterAlarms = isBoot,
                            )
                        }
                    } else if (isBoot) {
                        reregisterPersistedEntryReminders(c.applicationContext, reRegisterAlarms = true)
                    }
                } finally {
                    pendingResult.finish()
                }
            }
        }
    }

    class ReminderReceiver : BroadcastReceiver() {
        override fun onReceive(c: Context, intent: Intent) {
            if (!on(c)) return
            val reminderId = intent.getStringExtra("reminderId")?.takeIf { it.isNotEmpty() }
            val cardId = intent.getStringExtra("cardId")?.takeIf { it.isNotEmpty() }
            val vaultId = intent.getStringExtra("vaultId")?.takeIf { it.isNotEmpty() }
            val isEntryReminder = reminderId != null || intent.action?.startsWith("erem:") == true
            val notifKey = if (isEntryReminder) "erem:${reminderId ?: cardId ?: return}" else (cardId ?: return)
            var isPrivate = intent.getBooleanExtra("private", false)

            // Defense in depth: if the app process is loaded, suppress deleted / view-once / expired / hidden-locked cards
            // and upgrade privacy masking if the space was locked or encrypted after the alarm was armed.
            val app = c.applicationContext as? NotesApplication
            if (app != null && app.model.loaded) {
                val m = app.model
                val card = cardId?.let { m.index.byId[it] }
                val vid = vaultId ?: card?.vaultId ?: cardId?.let { m.index.lockedCards[it] }
                val vault = vid?.let { m.vault(it) }
                val isLocked = vid != null && vid in m.lockedVaults
                if (vault != null && vault.hidden && isLocked) return
                if (isEntryReminder && isEntryReminderCardSuppressed(card, vault)) return
                if (isLocked || (vault != null && (vault.isPrivate || vault.isEncrypted))) isPrivate = true
            }

            channel(c)
            val openIntent = Intent(c, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP).apply {
                if (!isPrivate && !cardId.isNullOrEmpty()) putExtra("cardId", cardId)
            }
            val open = PendingIntent.getActivity(
                c, notifKey.hashCode(), openIntent,
                PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
            )
            val title = if (isPrivate) "Private reminder" else (intent.getStringExtra("title") ?: if (isEntryReminder) "Entry reminder" else "Todo")
            val body = if (isPrivate) {
                if (isEntryReminder) "Entry reminder" else "Due reminder"
            } else intent.getStringExtra("body")
            val n = Notification.Builder(c, CHANNEL)
                .setSmallIcon(android.R.drawable.ic_popup_reminder)
                .setContentTitle(title)
                .setContentText(body)
                .setVisibility(if (isPrivate) Notification.VISIBILITY_PRIVATE else Notification.VISIBILITY_PUBLIC)
                .setContentIntent(open)
                .setAutoCancel(true)
                .build()
            runCatching { c.getSystemService(NotificationManager::class.java).notify(notifKey.hashCode(), n) }
        }
    }
}
