package dev.notesapp.app

import android.app.Activity
import android.content.ContextWrapper
import android.graphics.drawable.ColorDrawable
import android.view.View
import android.view.Window
import android.view.WindowManager
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.DialogWindowProvider
import androidx.core.view.WindowCompat
import dev.notesapp.core.CardColor
import java.text.DateFormat
import java.util.Date

/** The web app's colors (`styles.css` `:root`), in light and dark. */
data class Palette(
    val bg: Color, val surface: Color, val sunken: Color, val raised: Color, val line: Color, val text: Color, val muted: Color,
    val accent: Color, val accentSoft: Color, val onAccent: Color, val alert: Color, val added: Color, val removed: Color,
    val codeKeyword: Color, val codeString: Color, val codeNumber: Color, val codeComment: Color, val codeTitle: Color, val codeType: Color, val codeMeta: Color,
    val senderColors: List<Color>,
)

private fun c(hex: Long) = Color(0xFF000000 or hex)

val LightPalette = Palette(
    c(0xF5F2EA), c(0xFFFEFB), c(0xE8E3D8), c(0xFFFFFF), c(0xD6CFC1), c(0x22262A), c(0x5F6563), c(0x1F5C57), c(0xC6E1D7), c(0xFBFAF6), c(0xB23A2E), c(0xD6ECD2), c(0xF5D9D3),
    c(0x8A3F9E), c(0x3D7A35), c(0xA35A12), c(0x7D837F), c(0x2160A8), c(0x1F6F74), c(0xA3434F),
    listOf(c(0xC03D33), c(0xB45A0C), c(0x7C4DBD), c(0x3A8A2E), c(0x1A7F8E), c(0x2F6FC0), c(0xB8407C)),
)
internal val DarkPalette = Palette(
    c(0x111312), c(0x1A1E1D), c(0x242A28), c(0x333B38), c(0x2D3431), c(0xF0EEE9), c(0xA1ABA7), c(0x5DB5A6), c(0x1C3833), c(0x0A1715), c(0xEF8B7A), c(0x1D3A24), c(0x42221E),
    c(0xD19AE0), c(0xA6D189), c(0xEFB37A), c(0x8B938F), c(0x8CB8F0), c(0x7FD0C8), c(0xF19AA5),
    listOf(c(0xFF8A80), c(0xFFB36B), c(0xC4A1FF), c(0x8FD17F), c(0x74D0DE), c(0x8AB8FF), c(0xFF97C6)),
)

private val LocalPalette = staticCompositionLocalOf { LightPalette }

object Theme {
    val p: Palette @Composable get() = LocalPalette.current
    val dark: Boolean @Composable get() = p === DarkPalette
    val bg @Composable get() = p.bg
    val surface @Composable get() = p.surface
    val sunken @Composable get() = p.sunken
    val raised @Composable get() = p.raised
    val line @Composable get() = p.line
    val text @Composable get() = p.text
    val muted @Composable get() = p.muted
    val accent @Composable get() = p.accent
    val accentSoft @Composable get() = p.accentSoft
    val onAccent @Composable get() = p.onAccent
    val alert @Composable get() = p.alert

    /** Deterministic chat color for a sender ID, matching the web app's 7 Telegram-ordered sender colors. */
    @Composable
    fun sender(authorId: String): Color = p.senderColors[dev.notesapp.core.SenderColors.index(authorId)]

    /** An entry's tint (`.tint--red` and the rest). */
    fun tint(color: CardColor): Color = when (color) {
        CardColor.red -> c(0xD4574A)
        CardColor.orange -> c(0xDE8A3A)
        CardColor.yellow -> c(0xD6B236)
        CardColor.green -> c(0x5A9E5F)
        CardColor.blue -> c(0x4F86C6)
        CardColor.purple -> c(0x8A6CC2)
        CardColor.pink -> c(0xCF6A9B)
        CardColor.gray -> c(0x8A8F8C)
    }

    val titleFont = FontFamily.Serif
    val mono = FontFamily.Monospace
    /** Entry text size scaled by Settings → Appearance → Text size. */
    fun entrySp(base: Float = 16f) = (base * Settings.entryScale).sp
}

private fun colorSchemeFor(p: Palette, dark: Boolean) = if (dark) {
    darkColorScheme(
        primary = p.accent,
        onPrimary = p.onAccent,
        primaryContainer = p.accentSoft,
        onPrimaryContainer = p.text,
        background = p.bg,
        onBackground = p.text,
        surface = p.surface,
        onSurface = p.text,
        surfaceVariant = p.sunken,
        onSurfaceVariant = p.muted,
        outline = Color(0xFF64726E),
        outlineVariant = p.line,
        error = p.alert,
        surfaceContainer = p.surface,
        surfaceContainerHigh = p.raised,
        surfaceContainerLow = p.surface,
        surfaceContainerHighest = p.raised,
        secondaryContainer = p.accentSoft,
    )
} else {
    lightColorScheme(
        primary = p.accent,
        onPrimary = p.onAccent,
        primaryContainer = p.accentSoft,
        onPrimaryContainer = p.text,
        background = p.bg,
        onBackground = p.text,
        surface = p.surface,
        onSurface = p.text,
        surfaceVariant = p.sunken,
        onSurfaceVariant = p.muted,
        outline = p.line,
        outlineVariant = p.line,
        error = p.alert,
        surfaceContainer = p.surface,
        surfaceContainerHigh = p.raised,
        surfaceContainerLow = p.surface,
        surfaceContainerHighest = p.raised,
        secondaryContainer = p.accentSoft,
    )
}

private val DarkColorScheme = colorSchemeFor(DarkPalette, dark = true)
private val LightColorScheme = colorSchemeFor(LightPalette, dark = false)

private fun findDialogWindow(view: View): Window? =
    generateSequence(view.parent) { it.parent }
        .filterIsInstance<DialogWindowProvider>()
        .firstOrNull()
        ?.window

private fun findActivityWindow(view: View): Window? =
    generateSequence(view.context) { (it as? ContextWrapper)?.baseContext }
        .filterIsInstance<Activity>()
        .firstOrNull()
        ?.window

@Suppress("DEPRECATION")
internal fun applySystemBarAppearance(window: Window?, dark: Boolean, windowBgColor: Color? = null) {
    window ?: return
    if (windowBgColor != null) {
        window.setBackgroundDrawable(ColorDrawable(windowBgColor.toArgb()))
    }
    window.addFlags(WindowManager.LayoutParams.FLAG_DRAWS_SYSTEM_BAR_BACKGROUNDS)
    window.clearFlags(
        WindowManager.LayoutParams.FLAG_TRANSLUCENT_STATUS or
            WindowManager.LayoutParams.FLAG_TRANSLUCENT_NAVIGATION,
    )
    window.statusBarColor = android.graphics.Color.TRANSPARENT
    window.navigationBarColor = android.graphics.Color.TRANSPARENT
    WindowCompat.getInsetsController(window, window.decorView).apply {
        isAppearanceLightStatusBars = !dark
        isAppearanceLightNavigationBars = !dark
    }
    // Prevent Android (API 29+) from painting a translucent/white contrast scrim over status/nav bars.
    if (android.os.Build.VERSION.SDK_INT >= android.os.Build.VERSION_CODES.Q) {
        window.isStatusBarContrastEnforced = false
        window.isNavigationBarContrastEnforced = false
    }
}

@Composable
fun SyncDialogSystemBars(dark: Boolean = LocalPalette.current === DarkPalette) {
    val view = LocalView.current
    val dialogWindow = findDialogWindow(view)
    // Resolve only the enclosing Dialog/ModalBottomSheet window so a forced-dark dialog
    // never mutates the underlying Activity window's system bars.
    DisposableEffect(dialogWindow, dark) {
        applySystemBarAppearance(dialogWindow, dark)
        onDispose {}
    }
}

@Composable
fun NotesTheme(dark: Boolean = appDark(), syncActivityBars: Boolean = true, content: @Composable () -> Unit) {
    val p = if (dark) DarkPalette else LightPalette
    val scheme = if (dark) DarkColorScheme else LightColorScheme
    val view = LocalView.current
    val dialogWindow = findDialogWindow(view)
    val targetWindow = dialogWindow ?: if (syncActivityBars) findActivityWindow(view) else null
    val isDialog = dialogWindow != null
    // Enable edge-to-edge once per Window (never inside SideEffect, which re-runs on every
    // recomposition and triggers an infinite inset loop under ForcedSize in NotesAppE2ETest).
    DisposableEffect(targetWindow, isDialog) {
        if (targetWindow != null && !isDialog) {
            WindowCompat.setDecorFitsSystemWindows(targetWindow, false)
        }
        onDispose {}
    }
    DisposableEffect(targetWindow, dark, isDialog) {
        applySystemBarAppearance(targetWindow, dark, windowBgColor = if (isDialog) null else p.bg)
        onDispose {}
    }
    CompositionLocalProvider(LocalPalette provides p) {
        MaterialTheme(colorScheme = scheme, content = content)
    }
}

/** A page title in the web app's serif. */
@Composable
fun PageTitle(text: String, modifier: Modifier = Modifier) {
    Text(text, modifier, fontFamily = Theme.titleFont, fontWeight = FontWeight.SemiBold, fontSize = 22.sp, color = Theme.text, maxLines = 1, overflow = androidx.compose.ui.text.style.TextOverflow.Ellipsis)
}

/**
 * A time as the cards and the server keep it (milliseconds since 1970), written as this device writes dates and
 * times. Leave out `date` or `time` for the other alone.
 */
fun formatMillis(ms: Long, date: Int? = DateFormat.MEDIUM, time: Int? = DateFormat.SHORT): String = when {
    date != null && time != null -> DateFormat.getDateTimeInstance(date, time)
    date != null -> DateFormat.getDateInstance(date)
    else -> DateFormat.getTimeInstance(time ?: DateFormat.SHORT)
}.format(Date(ms))
