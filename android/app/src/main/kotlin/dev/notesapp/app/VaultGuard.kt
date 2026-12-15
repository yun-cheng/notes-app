package dev.notesapp.app

import dev.notesapp.core.Vault
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

/**
 * Keeping private vaults shut, as the web's `VaultLocks`: every open vault locks after the configured idle timeout
 * (5 minutes by default), and when the phone's owner leaves the app or the screen goes off (`MainActivity`); after
 * five wrong PINs, the next try waits 30 seconds.
 */
object VaultGuard {
    /** Configured idle timeout (1, 5 or 15 min), or null when set to "Leaving the space" / "Leaving the app"; `-PvaultIdleSeconds=20` overrides. */
    val idleMs: Long?
        get() {
            if (BuildConfig.VAULT_IDLE_SECONDS != 300L) return BuildConfig.VAULT_IDLE_SECONDS * 1000L
            return when (Settings.lockAfter) {
                "1" -> 60_000L
                "5" -> 5 * 60_000L
                "15" -> 15 * 60_000L
                "space", "leave" -> null
                else -> 5 * 60_000L
            }
        }
    /** Whether private spaces lock immediately when leaving the space or unfocusing the app window. */
    val lockOnSpaceLeave: Boolean get() = Settings.lockAfter == "space"

    /** True while the system BiometricPrompt sheet is showing, so window unfocus does not lock mid-enrollment. */
    @Volatile
    var biometricPromptActive: Boolean = false

    const val FREE_TRIES = 5
    const val WAIT_MS = 30_000L
}

/** Whether a non-space page is a staging screen where a hidden or new private space may be unlocked before opening it. */
internal val Page.isStagingForHiddenUnlock: Boolean
    get() = this is Page.Vaults || this is Page.Settings || this.isList

internal sealed interface FocusLockDecision {
    data object None : FocusLockDecision
    data object LockAll : FocusLockDecision
    data class LockExcept(val keepVaultId: String?) : FocusLockDecision
}

/** Decides what to lock across a page transition when "Lock after: Leaving the space" is active. */
internal fun spaceFocusLockDecision(oldPage: Page, nextPage: Page, lockOnSpaceLeave: Boolean): FocusLockDecision {
    if (!lockOnSpaceLeave) return FocusLockDecision.None
    val oldVault = oldPage.scopedVaultId
    val nextVault = nextPage.scopedVaultId
    if (oldVault != null && nextVault != oldVault) return FocusLockDecision.LockExcept(nextVault)
    if (nextVault != null) return FocusLockDecision.LockExcept(nextVault)
    if (!nextPage.isStagingForHiddenUnlock) return FocusLockDecision.LockAll
    return FocusLockDecision.None
}

/** What trying a PIN came to, with the web's words for it. */
enum class PinResult(val problem: String?) {
    Ok(null),
    Wrong("That PIN isn't right."),
    Throttled("Too many tries. Wait 30 seconds and try again."),
}

/** Starts the idle lock timer again, as anything done in the app does (no timer when set to Leaving the app). */
fun AppModel.touchVaults() {
    idleLock?.cancel()
    val wait = VaultGuard.idleMs
    idleLock = if (openVaults.isEmpty() || wait == null) null else scope.launch {
        delay(wait)
        lockAll()
    }
}

private val AppModel.pinThrottled get() = System.currentTimeMillis() < pinBlockedUntil

/** A wrong PIN: the fifth in a row makes the next try wait. */
private fun AppModel.pinFailed(): PinResult {
    if (++pinFailures >= VaultGuard.FREE_TRIES) {
        pinBlockedUntil = System.currentTimeMillis() + VaultGuard.WAIT_MS
        pinFailures = 0
    }
    return PinResult.Wrong
}

/** Opens a private vault with its PIN, unless too many wrong ones were just tried. */
suspend fun AppModel.unlockWithPin(vault: Vault, pin: String): PinResult {
    if (pinThrottled) return PinResult.Throttled
    return if (unlock(vault, pin, false)) { pinFailures = 0; PinResult.Ok } else pinFailed()
}

/** Opens every hidden vault this PIN opens, as one try, as the web's. */
suspend fun AppModel.unlockHidden(pin: String): PinResult {
    if (pinThrottled) return PinResult.Throttled
    var opened = 0
    for (v in vaults) if (v.hidden && v.id !in openVaults && unlock(v, pin, false)) opened++
    return if (opened > 0) { pinFailures = 0; PinResult.Ok } else pinFailed()
}

/** Recovers a hidden encrypted space owned by this account using its recovery key and sets a new PIN. */
suspend fun AppModel.recoverHidden(recoveryKey: String, newPin: String): Boolean {
    val enc = VaultEncryption(this)
    for (v in vaults) {
        if (v.hidden && v.isEncrypted && !v.isMemberCopy && v.id !in openVaults) {
            if (enc.recover(v, recoveryKey, newPin)) return true
        }
    }
    return false
}
