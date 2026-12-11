package dev.notesapp.app

import android.app.TimePickerDialog
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import dev.notesapp.core.QuietSchedule
import dev.notesapp.core.TimeKey
import dev.notesapp.core.Vault
import dev.notesapp.core.VaultChanges
import dev.notesapp.core.VaultNotify
import kotlinx.coroutines.launch
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.util.Locale

private val DAY_NAMES = listOf("Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat")

/**
 * Per-member notification controls for a shared vault: mode (all / replies / off),
 * temporary mute, throttle cooldown, and scheduled quiet hours. Saved offline-first.
 */
@Composable
fun VaultNotifyControls(vault: Vault) {
    val model = LocalModel.current
    val context = LocalContext.current
    val current = vault.notify ?: VaultNotify()
    val effectiveMode = current.effectiveMode(model.notifyDefault)
    val nowMs = System.currentTimeMillis()
    val tempMuted = (current.mutedUntil ?: 0L) > nowMs
    val quiet = current.quiet

    fun save(next: VaultNotify, message: String? = null) {
        val normalized = next.normalized()
        model.scope.launch {
            try {
                model.repo.updateVaultLocal(
                    vault.id,
                    VaultChanges(notify = normalized, clearNotify = normalized == null),
                )
                model.sync?.schedule(model.scope, 0)
                message?.let { model.say(it) }
            } catch (_: Exception) {
                model.say("That change couldn't be saved.")
            }
        }
    }

    val defaultWord = when (model.notifyDefault) {
        "replies" -> "Replies to me"
        "off" -> "Off"
        else -> "All messages"
    }
    val selectedKey = current.mode ?: "default"
    val modeLabels = listOfNotNull(
        "default" to "Default ($defaultWord)",
        "all" to "All messages",
        if (!vault.isEncrypted) "replies" to "Replies to me" else null,
        "off" to "Off",
    )
    ChoiceRow("Notifications", modeLabels.firstOrNull { it.first == selectedKey }?.second ?: "Default ($defaultWord)") { close ->
        for ((k, label) in modeLabels) {
            MenuCheck(label, selectedKey == k) {
                close()
                val nextMode = if (k == "default") null else k
                save(current.copy(mode = nextMode, mutedUntil = if (nextMode == "off") null else current.mutedUntil))
            }
        }
    }
    if (vault.isEncrypted) {
        FormText("End-to-end encrypted spaces notify without revealing message text, so replies-only isn't available.")
    }

    if (effectiveMode != "off") {
        FormDivider()
        if (tempMuted && current.mutedUntil != null) {
            val zdt = Instant.ofEpochMilli(current.mutedUntil!!).atZone(ZoneId.systemDefault())
            val sameDay = zdt.toLocalDate() == Instant.ofEpochMilli(nowMs).atZone(ZoneId.systemDefault()).toLocalDate()
            val fmt = if (sameDay) DateTimeFormatter.ofPattern("h:mm a", Locale.getDefault()) else DateTimeFormatter.ofPattern("MMM d, h:mm a", Locale.getDefault())
            FormRow("Muted until", zdt.format(fmt)) {
                TextButton(onClick = { save(current.copy(mutedUntil = null), "Notifications unmuted") }) { Text("Unmute") }
            }
        }
        Column(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 10.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            Text("Silence temporarily", style = MaterialTheme.typography.bodyMedium, color = Theme.muted)
            Row(Modifier.horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                for ((label, ms) in VaultNotify.MUTE_DURATIONS) {
                    OutlinedButton(onClick = { save(current.copy(mutedUntil = System.currentTimeMillis() + ms), "Muted for $label") }) {
                        Text(label)
                    }
                }
            }
        }

        FormDivider()
        val throttleSec = current.throttleSeconds ?: 0
        val throttleLabel = VaultNotify.THROTTLE_OPTIONS.firstOrNull { it.first == throttleSec }?.second ?: "Every message"
        ChoiceRow("Throttle", throttleLabel) { close ->
            for ((sec, label) in VaultNotify.THROTTLE_OPTIONS) {
                MenuCheck(label, throttleSec == sec) {
                    close()
                    save(current.copy(throttleSeconds = sec.takeIf { it > 0 }))
                }
            }
        }

        FormDivider()
        SwitchRow("Scheduled quiet hours", quiet != null) { on ->
            save(
                current.copy(
                    quiet = if (on) QuietSchedule(start = "22:00", end = "08:00") else null,
                    timeZone = if (on) ZoneId.systemDefault().id else null,
                ),
            )
        }
        if (quiet != null) {
            FormRow("From", TimeKey.format(quiet.start), Modifier.clickable {
                val p = quiet.start.split(":")
                val hour = p.getOrNull(0)?.toIntOrNull()?.coerceIn(0, 23) ?: 22
                val minute = p.getOrNull(1)?.toIntOrNull()?.coerceIn(0, 59) ?: 0
                TimePickerDialog(context, { _, h, m ->
                    val hhmm = "%02d:%02d".format(java.util.Locale.US, h, m)
                    save(current.copy(quiet = quiet.copy(start = hhmm), timeZone = ZoneId.systemDefault().id))
                }, hour, minute, android.text.format.DateFormat.is24HourFormat(context)).show()
            })
            FormRow("To", TimeKey.format(quiet.end), Modifier.clickable {
                val p = quiet.end.split(":")
                val hour = p.getOrNull(0)?.toIntOrNull()?.coerceIn(0, 23) ?: 8
                val minute = p.getOrNull(1)?.toIntOrNull()?.coerceIn(0, 59) ?: 0
                TimePickerDialog(context, { _, h, m ->
                    val hhmm = "%02d:%02d".format(java.util.Locale.US, h, m)
                    save(current.copy(quiet = quiet.copy(end = hhmm), timeZone = ZoneId.systemDefault().id))
                }, hour, minute, android.text.format.DateFormat.is24HourFormat(context)).show()
            })
            Row(
                Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 8.dp),
                horizontalArrangement = Arrangement.spacedBy(4.dp),
            ) {
                val everyDay = quiet.days.isNullOrEmpty()
                DAY_NAMES.forEachIndexed { day, label ->
                    val selected = quiet.days?.contains(day) == true
                    val bg = when {
                        selected -> Theme.accent
                        everyDay -> Theme.accent.copy(alpha = 0.14f)
                        else -> Theme.sunken
                    }
                    val fg = when {
                        selected -> Theme.onAccent
                        everyDay -> Theme.accent
                        else -> Theme.text
                    }
                    Box(
                        Modifier
                            .weight(1f)
                            .clip(RoundedCornerShape(999.dp))
                            .background(bg)
                            .clickable {
                                val nextDays = (quiet.days ?: emptyList()).toMutableSet()
                                if (day in nextDays) nextDays.remove(day) else nextDays.add(day)
                                val cleaned = nextDays.sorted().takeIf { it.isNotEmpty() && it.size < 7 }
                                save(current.copy(quiet = quiet.copy(days = cleaned), timeZone = ZoneId.systemDefault().id))
                            }
                            .padding(vertical = 6.dp),
                        contentAlignment = Alignment.Center,
                    ) {
                        Text(label, style = MaterialTheme.typography.labelSmall, fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Normal, color = fg)
                    }
                }
            }
            FormText("${if (quiet.days.isNullOrEmpty()) "Every day" else "Selected days only"} · ${current.timeZone ?: ZoneId.systemDefault().id}")
        }
    }
}

/** Dialog opened from a shared vault's top-bar bell button. */
@Composable
fun VaultNotifyDialog(vaultId: String, onDismiss: () -> Unit) {
    val model = LocalModel.current
    val vault = model.vault(vaultId) ?: return
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text("Notifications · ${vault.name}") },
        text = {
            Column(Modifier.verticalScroll(rememberScrollState())) {
                VaultNotifyControls(vault)
            }
        },
        containerColor = Theme.raised,
        confirmButton = { TextButton(onClick = onDismiss) { Text("Done") } },
    )
}
