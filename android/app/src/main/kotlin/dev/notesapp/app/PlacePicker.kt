package dev.notesapp.app

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.focusable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Close
import androidx.compose.material.icons.outlined.MyLocation
import androidx.compose.material.icons.outlined.Search
import androidx.compose.material3.Icon
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.notesapp.core.PhotoPlace
import dev.notesapp.core.Town
import kotlin.math.abs
import kotlin.math.roundToLong

/**
 * Where an entry was written, or a photo taken, set or moved by hand, as the web's: a map to press or drag a pin on, a
 * town to find and go to, and Use current location; Save keeps the pin, Remove takes the place off. `doing` is what
 * happened there: "written", "taken" or "shot".
 */
@Composable
fun PlacePicker(doing: String, initial: PhotoPlace?, dismiss: () -> Unit, save: (PhotoPlace?) -> Unit) {
    val uris = LocalUriHandler.current
    // Takes the focus from the search field, which would only take it back if it were let go, and keep the keyboard up.
    val map = remember { FocusRequester() }
    var at by remember { mutableStateOf(initial) }
    var go by remember { mutableStateOf<MapGo?>(null) }
    var query by remember { mutableStateOf("") }
    val towns = PlaceNames.ready
    val found = remember(query, towns) { if (query.isBlank()) emptyList() else towns?.find(query, 5).orEmpty() }
    val locator = rememberLocationRequester(named = false) { at = it.place; go = MapGo(it.place, 15.0) }
    val moved = at?.let { a -> initial == null || abs(initial.lat - a.lat) > 1e-6 || abs(initial.lng - a.lng) > 1e-6 } ?: false
    fun pick(t: Town) {
        query = ""
        map.requestFocus()
        val place = PhotoPlace(t.lat, t.lng)
        at = place
        go = MapGo(place, 12.0)
    }
    FullScreen("Pick a place", dismiss, actions = {
        TextButton(enabled = moved, onClick = {
            at?.let { save(PhotoPlace((it.lat * 1e6).roundToLong() / 1e6, (it.lng * 1e6).roundToLong() / 1e6)) }
            dismiss()
        }) { Text("Save") }
    }) {
        Column(Modifier.fillMaxSize().padding(start = 16.dp, end = 16.dp, bottom = 12.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
            val shape = RoundedCornerShape(10.dp)
            Row(
                Modifier.fillMaxWidth().heightIn(min = 42.dp).clip(shape).background(Theme.surface).border(1.dp, Theme.line, shape).padding(horizontal = 12.dp, vertical = 6.dp),
                verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Icon(Icons.Outlined.Search, null, Modifier.size(18.dp), tint = Theme.muted)
                BasicTextField(
                    query, { query = it }, Modifier.weight(1f), singleLine = true, textStyle = TextStyle(color = Theme.text, fontSize = 15.sp), cursorBrush = SolidColor(Theme.accent),
                    keyboardOptions = KeyboardOptions(autoCorrectEnabled = false, imeAction = ImeAction.Search), keyboardActions = KeyboardActions(onSearch = { found.firstOrNull()?.let(::pick) }),
                    decorationBox = { inner -> if (query.isEmpty()) Text("Find a town or city", color = Theme.muted, fontSize = 15.sp); inner() },
                )
                if (query.isNotEmpty()) Icon(Icons.Outlined.Close, "Clear", Modifier.size(18.dp).clickable { query = "" }, tint = Theme.muted)
            }
            Box(Modifier.weight(1f).fillMaxWidth().focusRequester(map).focusable()) {
                PickerMap(at, { at = it }, go, MapLook.of(Settings.mapLook).shown(appDark()), Modifier.fillMaxSize().clip(shape).border(1.dp, Theme.line, shape))
                if (found.isNotEmpty()) Column(Modifier.padding(8.dp).fillMaxWidth().shadow(6.dp, shape).clip(shape).background(Theme.surface).border(1.dp, Theme.line, shape).padding(4.dp)) {
                    for (t in found) Text(t.label(), Modifier.fillMaxWidth().clickable { pick(t) }.padding(horizontal = 12.dp, vertical = 11.dp), fontSize = 15.sp, color = Theme.text, maxLines = 1)
                }
            }
            val place = at
            Row(verticalAlignment = Alignment.CenterVertically) {
                if (place == null) Text("Press the map where it was $doing, or find a town.", fontSize = 14.sp, color = Theme.muted)
                else {
                    Text(PlaceNames.name(place) ?: place.coordsLabel, Modifier.weight(1f, fill = false), fontSize = 14.sp, color = Theme.muted, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    Text(" · ", fontSize = 14.sp, color = Theme.muted)
                    Text("Open in Google Maps", Modifier.clickable { runCatching { uris.openUri(place.googleMapsUrl) } }, fontSize = 14.sp, color = Theme.accent)
                }
            }
            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                OutlinedButton(onClick = { locator.request() }, enabled = !locator.locating) {
                    Icon(Icons.Outlined.MyLocation, null, Modifier.size(16.dp))
                    Spacer(Modifier.width(6.dp))
                    Text(if (locator.locating) "Finding…" else "Use current location")
                }
                Spacer(Modifier.weight(1f))
                if (initial != null) TextButton(onClick = { save(null); dismiss() }) { Text("Remove", color = Theme.alert) }
            }
        }
    }
}
