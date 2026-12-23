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
import dev.notesapp.core.TimeKey
import dev.notesapp.core.Vault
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

    private fun prefs(c: Context) = c.getSharedPreferences("reminders", Context.MODE_PRIVATE)
    fun on(c: Context) = prefs(c).getBoolean("on", false)
    fun at(c: Context) = prefs(c).getString("at", null) ?: "09:00"
    fun lead(c: Context) = prefs(c).getInt("lead", 0)
    fun set(c: Context, on: Boolean? = null, at: String? = null, lead: Int? = null) {
        prefs(c).edit().apply { on?.let { putBoolean("on", it) }; at?.let { putString("at", it) }; lead?.let { putInt("lead", it) } }.apply()
        scheduled = "-"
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

    /** Cancels every reminder and active notification this device set, as an account signs out or switches. */
    fun cancelAll(c: Context) {
        val alarms = c.getSystemService(AlarmManager::class.java)
        for (entry in scheduledEntries(c)) {
            val id = entry.substringBefore('|')
            runCatching { alarms.cancel(pending(c, id)) }
        }
        runCatching { c.getSystemService(NotificationManager::class.java).cancelAll() }
        prefs(c).edit().remove("ids").apply()
        scheduled = null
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
                    }
                } finally {
                    pendingResult.finish()
                }
            }
        }
    }

    class ReminderReceiver : BroadcastReceiver() {
        override fun onReceive(c: Context, intent: Intent) {
            val id = intent.getStringExtra("cardId") ?: return
            channel(c)
            val isPrivate = intent.getBooleanExtra("private", false)
            val openIntent = Intent(c, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP).apply {
                if (!isPrivate) putExtra("cardId", id)
            }
            val open = PendingIntent.getActivity(
                c, id.hashCode(), openIntent,
                PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
            )
            val n = Notification.Builder(c, CHANNEL)
                .setSmallIcon(android.R.drawable.ic_popup_reminder)
                .setContentTitle(intent.getStringExtra("title") ?: "Todo")
                .setContentText(intent.getStringExtra("body"))
                .setVisibility(if (isPrivate) Notification.VISIBILITY_PRIVATE else Notification.VISIBILITY_PUBLIC)
                .setContentIntent(open)
                .setAutoCancel(true)
                .build()
            runCatching { c.getSystemService(NotificationManager::class.java).notify(id.hashCode(), n) }
        }
    }
}
