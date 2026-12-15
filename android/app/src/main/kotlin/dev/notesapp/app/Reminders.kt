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

    private fun pending(c: Context, id: String, card: Card? = null): PendingIntent {
        val intent = Intent(c, ReminderReceiver::class.java).setAction("due:$id").putExtra("cardId", id)
        if (card != null) {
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

    /** Schedules the soonest reminders again from the todos as they are now, when they changed. */
    fun reschedule(c: Context, index: CardIndex) {
        val now = System.currentTimeMillis()
        val soon = if (on(c)) index.todos.mapNotNull { card -> fireAt(c, card)?.let { card to it } }.filter { it.second > now }.sortedBy { it.second }.take(MOST) else emptyList()
        val signature = soon.joinToString(",") { "${it.first.id}|${it.first.title}|${it.second}" }
        if (signature == scheduled) return
        scheduled = signature
        val alarms = c.getSystemService(AlarmManager::class.java)
        for (id in scheduledIds(c)) runCatching { alarms.cancel(pending(c, id)) }
        for ((card, at) in soon) runCatching { alarms.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, at, pending(c, card.id, card)) }
        // Kept on the device, so the next run of the app can cancel what this one set, for todos it may not see then.
        prefs(c).edit().putStringSet("ids", soon.map { it.first.id }.toSet()).apply()
    }

    private fun scheduledIds(c: Context): Set<String> = prefs(c).getStringSet("ids", null) ?: emptySet()

    /** Cancels every reminder this device set, as an account signs out. */
    fun cancelAll(c: Context) {
        val alarms = c.getSystemService(AlarmManager::class.java)
        for (id in scheduledIds(c)) runCatching { alarms.cancel(pending(c, id)) }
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
        val open = PendingIntent.getActivity(
            c,
            ("chat:${vault.id}").hashCode(),
            Intent(c, MainActivity::class.java).putExtra("vaultId", vault.id).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
        val isPrivate = vault.isPrivate || vault.isEncrypted
        val display = vault.resolveLockedDisplay(isPrivate)
        val spaceTitle = if (vault.hidden) "Private space" else display.name.ifBlank { "Space" }
        val safeSender = if (vault.hidden || display.style == "disguise") null else sender
        val text = if (!safeSender.isNullOrBlank()) "$safeSender: $body" else body
        val n = Notification.Builder(c, MESSAGES_CHANNEL)
            .setSmallIcon(android.R.drawable.ic_dialog_email)
            .setContentTitle(if (isReply && !isPrivate) "$spaceTitle · Reply" else spaceTitle)
            .setContentText(text)
            .setVisibility(if (isPrivate) Notification.VISIBILITY_PRIVATE else Notification.VISIBILITY_PUBLIC)
            .setContentIntent(open)
            .setGroup("chat:${vault.id}")
            .setAutoCancel(true)
            .build()
        runCatching { c.getSystemService(NotificationManager::class.java).notify(("chat:${vault.id}").hashCode(), n) }
    }

    /** Nothing to do itself: the app's start, which a broadcast brings, reschedules the reminders. */
    class BootReceiver : BroadcastReceiver() {
        override fun onReceive(c: Context, intent: Intent) {}
    }

    class ReminderReceiver : BroadcastReceiver() {
        override fun onReceive(c: Context, intent: Intent) {
            val id = intent.getStringExtra("cardId") ?: return
            channel(c)
            val open = PendingIntent.getActivity(
                c, id.hashCode(), Intent(c, MainActivity::class.java).putExtra("cardId", id).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP),
                PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
            )
            val n = Notification.Builder(c, CHANNEL)
                .setSmallIcon(android.R.drawable.ic_popup_reminder)
                .setContentTitle(intent.getStringExtra("title") ?: "Todo")
                .setContentText(intent.getStringExtra("body"))
                .setContentIntent(open)
                .setAutoCancel(true)
                .build()
            runCatching { c.getSystemService(NotificationManager::class.java).notify(id.hashCode(), n) }
        }
    }
}
