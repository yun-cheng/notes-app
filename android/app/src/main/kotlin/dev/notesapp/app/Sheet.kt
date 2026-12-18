package dev.notesapp.app

import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalWindowInfo
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp

/**
 * Caps a menu sheet's scrollable body to a share of the window, so a long menu scrolls inside the sheet instead of
 * reaching under the status bar; never less than [min], and [fallback] before the window has been measured.
 */
@Composable
internal fun cappedSheetHeight(fraction: Float = 0.72f, min: Dp = 240.dp, fallback: Dp = 420.dp): Dp {
    val windowHeight = with(LocalDensity.current) { LocalWindowInfo.current.containerSize.height.toDp() }
    return if (windowHeight > 0.dp) (windowHeight * fraction).coerceAtLeast(min) else fallback
}

/** A sheet from the foot of the screen, as the Swift app's sheets and the web's dialogs on a phone. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun Sheet(dismiss: () -> Unit, full: Boolean = false, content: @Composable ColumnScope.() -> Unit) {
    val state = rememberModalBottomSheetState(skipPartiallyExpanded = full)
    ModalBottomSheet(onDismissRequest = dismiss, sheetState = state, containerColor = Theme.bg, contentWindowInsets = { androidx.compose.foundation.layout.WindowInsets(0) }) {
        SyncDialogSystemBars()
        // Lift sheet inputs above the soft keyboard while keeping bottom inset clearance when the IME is closed.
        Column(Modifier.navigationBarsPadding().imePadding(), content = content)
    }
}
