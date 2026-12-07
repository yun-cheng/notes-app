package dev.notesapp.app

import android.Manifest
import android.annotation.SuppressLint
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.location.Geocoder
import android.location.Location
import android.location.LocationManager
import android.net.Uri
import android.os.Build
import android.os.CancellationSignal
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.platform.LocalContext
import androidx.core.content.ContextCompat
import dev.notesapp.core.CardLocation
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import java.util.Locale
import kotlin.coroutines.resume
import kotlin.math.roundToLong

class LocationRequester(val locating: Boolean, val request: () -> Unit)

/** Requests permission if needed and reads the device's current coordinates (works offline via GPS/OS providers). */
@Composable
fun rememberLocationRequester(onLocation: (CardLocation) -> Unit): LocationRequester {
    val model = LocalModel.current
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    var locating by remember { mutableStateOf(false) }

    fun fetch() {
        if (locating) return
        locating = true
        scope.launch {
            try {
                val loc = readCurrentLocation(context)
                if (loc != null) onLocation(loc)
                else model.say("Could not determine your current location.")
            } catch (_: SecurityException) {
                model.say("Location access is turned off. Allow it in Android's settings.")
            } finally {
                locating = false
            }
        }
    }

    val ask = rememberLauncherForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) { granted ->
        if (granted[Manifest.permission.ACCESS_FINE_LOCATION] == true || granted[Manifest.permission.ACCESS_COARSE_LOCATION] == true) {
            fetch()
        } else {
            model.say("Location access is turned off. Allow it in Android's settings.")
        }
    }

    fun hasPermission(): Boolean {
        return ContextCompat.checkSelfPermission(context, Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED ||
            ContextCompat.checkSelfPermission(context, Manifest.permission.ACCESS_COARSE_LOCATION) == PackageManager.PERMISSION_GRANTED
    }

    return LocationRequester(locating) {
        if (hasPermission()) fetch()
        else ask.launch(arrayOf(Manifest.permission.ACCESS_FINE_LOCATION, Manifest.permission.ACCESS_COARSE_LOCATION))
    }
}

fun hasLocationPermission(context: Context): Boolean =
    ContextCompat.checkSelfPermission(context, Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED ||
        ContextCompat.checkSelfPermission(context, Manifest.permission.ACCESS_COARSE_LOCATION) == PackageManager.PERMISSION_GRANTED

@SuppressLint("MissingPermission")
suspend fun readCurrentLocation(context: Context): CardLocation? {
    val lm = context.getSystemService(Context.LOCATION_SERVICE) as? LocationManager ?: return null
    val providers = listOf(LocationManager.FUSED_PROVIDER, LocationManager.GPS_PROVIDER, LocationManager.NETWORK_PROVIDER)
        .filter { runCatching { lm.isProviderEnabled(it) }.getOrDefault(false) }

    var fix: Location? = null
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
        for (provider in providers) {
            fix = withTimeoutOrNull(6_000L) {
                suspendCancellableCoroutine<Location?> { cont ->
                    val signal = CancellationSignal()
                    cont.invokeOnCancellation { signal.cancel() }
                    runCatching {
                        lm.getCurrentLocation(provider, signal, context.mainExecutor) { loc ->
                            if (cont.isActive) cont.resume(loc)
                        }
                    }.onFailure { if (cont.isActive) cont.resume(null) }
                }
            }
            if (fix != null) break
        }
    }
    if (fix == null) {
        fix = listOf(LocationManager.GPS_PROVIDER, LocationManager.NETWORK_PROVIDER, LocationManager.PASSIVE_PROVIDER)
            .mapNotNull { runCatching { lm.getLastKnownLocation(it) }.getOrNull() }
            .maxByOrNull { it.time }
    }
    val found = fix ?: return null
    val lat = (found.latitude * 1_000_000.0).roundToLong() / 1_000_000.0
    val lng = (found.longitude * 1_000_000.0).roundToLong() / 1_000_000.0
    val label = withTimeoutOrNull(2_000L) { reverseGeocode(context, lat, lng) }
    return CardLocation(lat, lng, label)
}

@Suppress("DEPRECATION")
private suspend fun reverseGeocode(context: Context, lat: Double, lng: Double): String? = withContext(Dispatchers.IO) {
    if (!Geocoder.isPresent()) return@withContext null
    runCatching {
        val geocoder = Geocoder(context, Locale.getDefault())
        val addr = geocoder.getFromLocation(lat, lng, 1)?.firstOrNull() ?: return@runCatching null
        val parts = listOfNotNull(addr.featureName, addr.locality, addr.countryName)
            .map { it.trim() }
            .filter { it.isNotEmpty() && !it.matches(Regex("""^-?\d+(\.\d+)?$""")) }
            .distinct()
        parts.take(2).joinToString(", ").ifEmpty { null }
    }.getOrNull()
}

/** Opens the location in the device's Maps app (falling back to Google Maps in a browser). */
fun openLocationInMaps(context: Context, loc: CardLocation) {
    val label = Uri.encode(loc.displayName)
    val geo = Intent(Intent.ACTION_VIEW, Uri.parse("geo:${loc.lat},${loc.lng}?q=${loc.lat},${loc.lng}($label)"))
    if (runCatching { context.startActivity(geo) }.isFailure) {
        runCatching {
            context.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse("https://maps.google.com/?q=${loc.lat},${loc.lng}")))
        }
    }
}
