package dev.notesapp.app

import android.animation.ValueAnimator
import android.annotation.SuppressLint
import android.content.Context
import android.graphics.Bitmap
import android.graphics.BitmapShader
import android.graphics.Canvas
import android.graphics.Color as AndroidColor
import android.graphics.Matrix
import android.graphics.Paint
import android.graphics.PointF
import android.graphics.RectF
import android.graphics.Shader
import android.graphics.Typeface
import android.view.Gravity
import android.view.MotionEvent
import android.view.animation.LinearInterpolator
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.viewinterop.AndroidView
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import dev.notesapp.core.Heat
import dev.notesapp.core.HeatSpot
import dev.notesapp.core.MapBounds
import dev.notesapp.core.MapCluster
import dev.notesapp.core.MapClusters
import dev.notesapp.core.PhotoPlace
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.launch
import org.maplibre.android.MapLibre
import org.maplibre.android.camera.CameraPosition
import org.maplibre.android.camera.CameraUpdateFactory
import org.maplibre.android.geometry.LatLng
import org.maplibre.android.geometry.LatLngBounds
import org.maplibre.android.maps.MapLibreMap
import org.maplibre.android.maps.MapLibreMapOptions
import org.maplibre.android.maps.MapView
import org.maplibre.android.maps.Style
import org.maplibre.android.style.expressions.Expression
import org.maplibre.android.style.layers.CircleLayer
import org.maplibre.android.style.layers.HeatmapLayer
import org.maplibre.android.style.layers.Property
import org.maplibre.android.style.layers.PropertyFactory
import org.maplibre.android.style.layers.SymbolLayer
import org.maplibre.android.style.sources.GeoJsonOptions
import org.maplibre.android.style.sources.GeoJsonSource
import org.maplibre.geojson.Feature
import org.maplibre.geojson.FeatureCollection
import org.maplibre.geojson.Point
import kotlin.math.abs
import kotlin.math.log2
import kotlin.math.floor
import kotlin.math.min
import kotlin.math.pow

/** The looks a map can have, as the web's (`mapStyles.ts`): OpenFreeMap's, drawn from OpenStreetMap, with no key. */
enum class MapLook(val key: String, val label: String, private val style: String, val land: Color, val water: Color) {
    Auto("auto", "Auto (light or dark)", "", Color.Unspecified, Color.Unspecified),
    Bright("bright", "Bright", "bright", Color(0xFFF8F4F0), Color(0xFF9CC6DF)),
    Classic("liberty", "Classic", "liberty", Color(0xFFEDE9DF), Color(0xFF8DB4F5)),
    Minimal("positron", "Minimal", "positron", Color(0xFFEEF0EC), Color(0xFFBCC3C6)),
    NightBlue("fiord", "Night blue", "fiord", Color(0xFF4C5A7A), Color(0xFF2F3A54)),
    Midnight("dark", "Midnight", "dark", Color(0xFF1E2022), Color(0xFF0D0E10));

    /** The look itself: Auto is Bright in light and Night blue in dark. */
    fun shown(dark: Boolean) = if (this != Auto) this else if (dark) NightBlue else Bright
    val url get() = "https://tiles.openfreemap.org/styles/$style"

    companion object {
        fun of(key: String) = entries.firstOrNull { it.key == key } ?: Auto
    }
}

/** Whether the app shows dark, by its setting or the device's. */
@Composable
fun appDark() = when (Settings.theme) { "dark" -> true; "light" -> false; else -> isSystemInDarkTheme() }

/** Somewhere for the map to go: asked anew each time, though it's the same place. No place fits everything in view. */
class MapGo(val place: PhotoPlace? = null, val zoom: Double = 0.0)

/** What Show on map came for, marked where it is: a photo by itself, an entry by its pin. */
data class MapMark(val place: PhotoPlace, val thumb: String? = null)

private fun PhotoPlace.latLng() = LatLng(lat, lng)
private fun PhotoPlace.point(): Point = Point.fromLngLat(lng, lat)

/** The middle of the world, for a map with nowhere to open at. */
private val MAP_START = PhotoPlace(30.0, 10.0)

/** A map view, made once and kept in step with the screen it's on. Turning and tilting are off, as on the web. */
@Composable
private fun rememberMapView(): MapView {
    val context = LocalContext.current
    // What shows until the map does: its land, not a light page in a dark app.
    val land = MapLook.of(Settings.mapLook).shown(appDark()).land.toArgb()
    val view = remember {
        MapLibre.getInstance(context.applicationContext)
        // Drawn as a texture, so what's over it, and the page as it comes and goes, is drawn with it.
        val attrMargin = (14f * context.resources.displayMetrics.density).toInt()
        MapView(
            context,
            MapLibreMapOptions.createFromAttributes(context)
                .textureMode(true)
                .foregroundLoadColor(land)
                .rotateGesturesEnabled(false)
                .tiltGesturesEnabled(false)
                .logoEnabled(false)
                .compassEnabled(false)
                .attributionGravity(Gravity.BOTTOM or Gravity.END)
                .attributionMargins(intArrayOf(attrMargin, attrMargin, attrMargin, attrMargin)),
        ).also { it.onCreate(null) }
    }
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    DisposableEffect(view, lifecycle) {
        var started = false
        var resumed = false
        fun start() { if (!started) { started = true; view.onStart() } }
        fun pause() { if (resumed) { resumed = false; view.onPause() } }
        fun stop() { pause(); if (started) { started = false; view.onStop() } }
        // Adding it says what's already happened.
        val observer = LifecycleEventObserver { _, event ->
            when (event) {
                Lifecycle.Event.ON_START -> start()
                Lifecycle.Event.ON_RESUME -> { start(); if (!resumed) { resumed = true; view.onResume() } }
                Lifecycle.Event.ON_PAUSE -> pause()
                Lifecycle.Event.ON_STOP -> stop()
                else -> {}
            }
        }
        lifecycle.addObserver(observer)
        onDispose { lifecycle.removeObserver(observer); stop(); view.onDestroy() }
    }
    return view
}

/**
 * The Map itself, as the web's `MapView`: an always-on heat map of where most was written, under clusters (a count, or
 * the newest photo with its count), entries' pins and photos. A cluster pressed zooms into it; a pin or a photo opens
 * (`onOpen`, given a cluster too when its points are all at one spot). Nothing of the entries leaves the device: the
 * tile server learns only which part of the world is looked at. It opens where `keep` was left while the app stays open.
 */
@Composable
fun MapCanvas(
    clusters: MapClusters, look: MapLook, keep: String, start: Pair<PhotoPlace, Double>?, go: MapGo?, you: PhotoPlace?, mark: MapMark?, pins: Boolean,
    modifier: Modifier, onView: (MapBounds) -> Unit, onOpen: (MapCluster) -> Unit, onProblem: (Boolean) -> Unit,
    /** How much of its foot the list under it is slid over (`MapGrip`), in pixels: what's in view is what shows. */
    covered: Int = 0,
) {
    val model = LocalModel.current
    val scope = rememberCoroutineScope()
    val view = rememberMapView()
    val palette = Theme.p
    val drawer = remember { MapDrawer(view, model, scope, keep, start, go) }
    drawer.onView = onView
    drawer.onOpen = onOpen
    drawer.onProblem = onProblem
    SideEffect { drawer.cover(covered); drawer.show(clusters, look, you, mark, pins, palette, go) }
    DisposableEffect(drawer) { onDispose { drawer.close() } }
    AndroidView({ view }, modifier)
}

/** Keeps a map's layers as they should be: its style comes later than what's on it, and again with each look. */
private class MapDrawer(private val view: MapView, private val model: AppModel, private val scope: CoroutineScope, private val keep: String, private val start: Pair<PhotoPlace, Double>?, private var went: MapGo?) {
    var onView: (MapBounds) -> Unit = {}
    var onOpen: (MapCluster) -> Unit = {}
    var onProblem: (Boolean) -> Unit = {}
    private val faces = PinFaces(view.context)
    private var map: MapLibreMap? = null
    private var style: Style? = null
    private var opened = false
    /** Opened before the entries had come (a first sync): fitted once they come. */
    private var fitLater = false
    private var clusters = MapClusters(emptyList())
    private var look: MapLook? = null
    private var you: PhotoPlace? = null
    private var mark: MapMark? = null
    private var pins = true
    /** The stretch of the map its pins are made for, wider than what's in view. */
    private var covered: Pair<MapBounds, Int>? = null
    /** The clusters drawn, by ID, and the name of the picture the style has for each. */
    private var drawn = emptyMap<String, MapCluster>()
    private val pictured = HashMap<String, String>()
    /** Pictures no pin uses any more, let go once the pins are placed again. */
    private val stale = ArrayList<String>()
    private var markPicture: String? = null
    private var made = 0
    private var placing = false
    private val pulse = ValueAnimator.ofFloat(0f, 1f).apply {
        duration = 1600
        repeatCount = ValueAnimator.INFINITE
        interpolator = LinearInterpolator()
        addUpdateListener {
            val t = it.animatedValue as Float
            style?.getLayer(PULSE)?.setProperties(PropertyFactory.circleRadius(14f + 26f * t), PropertyFactory.circleOpacity(0.45f * (1 - t)))
        }
    }
    private val failed = MapView.OnDidFailLoadingMapListener { onProblem(true) }
    private val loaded = MapView.OnDidFinishLoadingMapListener { onProblem(false) }

    init {
        view.addOnDidFailLoadingMapListener(failed)
        view.addOnDidFinishLoadingMapListener(loaded)
        view.getMapAsync { m ->
            map = m
            m.addOnCameraMoveListener { drawPins(); scheduleHeat() }
            m.addOnCameraIdleListener { report(); scaleHeat() }
            m.addOnMapClickListener { at -> press(m.projection.toScreenLocation(at)) }
            // Once it has a size, so it opens at the right place rather than moving there.
            if (view.width > 0) open() else view.addOnLayoutChangeListener(object : android.view.View.OnLayoutChangeListener {
                override fun onLayoutChange(v: android.view.View, l: Int, t: Int, r: Int, b: Int, ol: Int, ot: Int, or: Int, ob: Int) {
                    if (r > l) { v.removeOnLayoutChangeListener(this); v.post { open() } }
                }
            })
        }
    }

    private fun keepKey() = "${model.accountId}:$keep"

    private fun open() {
        val m = map ?: return
        val was = left[keepKey()]
        when {
            start != null -> m.cameraPosition = CameraPosition.Builder().target(start.first.latLng()).zoom(start.second).build()
            was != null -> m.cameraPosition = was
            else -> { fitLater = clusters.points.isEmpty(); fit(m, animated = false) }
        }
        opened = true
        cover(under)
        loadStyle()
        report()
    }

    fun show(clusters: MapClusters, look: MapLook, you: PhotoPlace?, mark: MapMark?, pins: Boolean, palette: Palette, go: MapGo?) {
        val changed = clusters !== this.clusters
        val repinned = changed || pins != this.pins || palette != faces.palette
        val relook = look != this.look
        val remark = you != this.you || mark != this.mark || palette != faces.palette
        if (palette != faces.palette) { faces.palette = palette; stale += pictured.values; pictured.clear() }
        this.clusters = clusters
        this.look = look
        this.you = you
        this.mark = mark
        this.pins = pins
        if (!opened) return
        if (relook) loadStyle() else {
            if (changed) drawHeat()
            if (repinned) { covered = null; drawPins() }
            if (remark) drawMarks()
        }
        val m = map ?: return
        if (changed && fitLater && clusters.points.isNotEmpty()) { fitLater = false; fit(m, animated = false) }
        if (go != null && go !== went) {
            went = go
            fitLater = false
            if (go.place == null) fit(m, animated = true) else fly(m, go.place, go.zoom)
        }
    }

    fun close() {
        view.removeOnDidFailLoadingMapListener(failed)
        view.removeOnDidFinishLoadingMapListener(loaded)
        pulse.cancel()
        markPicture = null
        style = null
        map = null
        opened = false
    }

    private fun fly(m: MapLibreMap, place: PhotoPlace, zoom: Double) =
        m.animateCamera(CameraUpdateFactory.newLatLngZoom(place.latLng(), zoom), 900)

    /** Every place in view, with 64 points to spare and no nearer than 13, as the web's. */
    private fun fit(m: MapLibreMap, animated: Boolean) {
        val around = MapBounds.around(clusters.points.map { it.place })
        val target = around?.let {
            // A span of nothing, as one place has, still needs some size.
            val box = LatLngBounds.from(min(90.0, it.north + 1e-6), min(180.0, it.east + 1e-6), it.south, it.west)
            val pad = (64 * view.resources.displayMetrics.density).toInt().coerceAtMost(min(view.width, view.height) / 3)
            m.getCameraForLatLngBounds(box, intArrayOf(pad, pad, pad, pad))
        }
        val at = CameraPosition.Builder().target(target?.target ?: MAP_START.latLng()).zoom(min(13.0, target?.zoom ?: 1.0)).build()
        if (animated) m.animateCamera(CameraUpdateFactory.newCameraPosition(at), 900) else m.cameraPosition = at
    }

    private fun bounds(m: MapLibreMap): MapBounds {
        val b = m.projection.getVisibleRegion(true).latLngBounds
        return MapBounds(b.longitudeWest, b.latitudeSouth, if (b.longitudeEast < b.longitudeWest) b.longitudeEast + 360 else b.longitudeEast, b.latitudeNorth)
    }

    /** How much of the map's foot the list is over, in pixels. */
    private var under = 0
    private var creditsAt: Int? = null

    /** What shows of the map, above the list slid over it. */
    private fun shownBounds(m: MapLibreMap): MapBounds {
        val all = bounds(m)
        if (under <= 0) return all
        val foot = m.projection.fromScreenLocation(PointF(view.width / 2f, (view.height - under).coerceAtLeast(1).toFloat()))
        return all.copy(south = foot.latitude.coerceIn(all.south, all.north))
    }

    /** The map's credits stay along the foot of what shows, padded clear of rounded map corners. */
    fun cover(px: Int) {
        under = px
        val ui = map?.uiSettings ?: return
        val minMargin = (14f * view.resources.displayMetrics.density).toInt()
        val at = creditsAt ?: maxOf(minMargin, ui.attributionMarginBottom).also { creditsAt = it }
        val right = maxOf(minMargin, ui.attributionMarginRight)
        if (ui.attributionMarginBottom != at + px || ui.attributionMarginRight != right) {
            ui.setAttributionMargins(ui.attributionMarginLeft, ui.attributionMarginTop, right, at + px)
        }
    }

    private fun report() {
        val m = map ?: return
        if (!opened) return
        left[keepKey()] = m.cameraPosition
        drawPins()
        onView(shownBounds(m))
    }

    private fun loadStyle() {
        val m = map ?: return
        val want = look ?: return
        style = null
        m.setStyle(Style.Builder().fromUri(want.url)) { s ->
            if (map == null) return@setStyle
            style = s
            pictured.clear()
            stale.clear()
            markPicture = null
            drawn = emptyMap()
            covered = null
            // The heat map's points grouped 8 apart, as the web's, each group counting for the root of how many it has.
            s.addSource(GeoJsonSource(HEAT, GeoJsonOptions().withCluster(true).withClusterRadius(8).withClusterMaxZoom(16)))
            for (id in listOf(PINS, MARKS, YOU)) s.addSource(GeoJsonSource(id))
            heat = 0.0
            s.addLayer(HeatmapLayer(HEAT, HEAT).withProperties(
                PropertyFactory.heatmapWeight(Expression.pow(Expression.coalesce(Expression.get("point_count"), Expression.literal(1)), Expression.literal(HEAT_POWER))),
                PropertyFactory.heatmapIntensity(0f),
                PropertyFactory.heatmapRadius(byZoom(*HEAT_RADIUS.map { (z, r) -> z to r.toFloat() }.toTypedArray())),
                // Blue, cyan, green, yellow, orange and red, so a place shows how many times less it has than the busiest.
                PropertyFactory.heatmapColor(Expression.interpolate(
                    Expression.linear(), Expression.heatmapDensity(),
                    Expression.stop(0f, Expression.rgba(70, 90, 255, 0)), Expression.stop(0.015f, Expression.rgba(70, 90, 255, 0.7)),
                    Expression.stop(0.05f, Expression.rgba(0, 180, 255, 0.75)), Expression.stop(0.12f, Expression.rgba(20, 205, 120, 0.8)),
                    Expression.stop(0.28f, Expression.rgba(255, 225, 40, 0.85)), Expression.stop(0.55f, Expression.rgba(255, 135, 20, 0.88)),
                    Expression.stop(1f, Expression.rgba(225, 20, 35, 0.92)),
                )),
                PropertyFactory.heatmapOpacity(byZoom(0 to 0.88f, 10 to 0.8f, 15 to 0.65f)),
            ))
            s.addLayer(symbols(PINS))
            s.addLayer(CircleLayer(PULSE, MARKS))
            s.addLayer(symbols(MARKS))
            s.addLayer(CircleLayer(YOU, YOU).withProperties(
                PropertyFactory.circleRadius(7f), PropertyFactory.circleColor(0xFF2F7BEF.toInt()), PropertyFactory.circleStrokeWidth(3f), PropertyFactory.circleStrokeColor(AndroidColor.WHITE),
            ))
            drawHeat()
            drawPins()
            drawMarks()
        }
    }

    private fun symbols(id: String) = SymbolLayer(id, id).withProperties(
        PropertyFactory.iconImage(Expression.get("icon")), PropertyFactory.iconAllowOverlap(true), PropertyFactory.iconIgnorePlacement(true),
        // An entry's pin points at its place; the rest sit on theirs.
        PropertyFactory.iconAnchor(Expression.get("anchor")), PropertyFactory.symbolSortKey(Expression.get("n")), PropertyFactory.symbolZOrder(Property.SYMBOL_Z_ORDER_AUTO),
    )

    private fun byZoom(vararg stops: Pair<Int, Float>) =
        Expression.interpolate(Expression.linear(), Expression.zoom(), *stops.map { Expression.stop(it.first, it.second) }.toTypedArray())

    /** How strong the heat map is drawn: the busiest place in view is red, as the web's (`Heat.peak`). */
    private var heat = 0.0
    private var heatSoon = false
    private var heatGroups: MapClusters? = null

    private fun scaleHeat() {
        val m = map ?: return
        if (style?.getLayer(HEAT) == null) return
        val px = view.resources.displayMetrics.density
        val zoom = m.cameraPosition.zoom
        // Grouped here as MapLibre groups them: asked for its own, it gives those of tiles kept from other zooms too.
        val grouped = heatGroups ?: MapClusters.heat(clusters.points).also { heatGroups = it }
        val spots = grouped.at(zoom).map { c ->
            val p = m.projection.toScreenLocation(c.place.latLng())
            // Past the zoom they're grouped to, each counts for one.
            HeatSpot(p.x.toDouble(), p.y.toDouble(), if (zoom >= 17) c.count.toDouble() else c.count.toDouble().pow(HEAT_POWER))
        }
        val w = view.width.toDouble()
        val h = (view.height - under).coerceAtLeast(1).toDouble()
        val radius = HEAT_RADIUS.zipWithNext().firstOrNull { zoom < it.second.first }?.let { (a, b) -> a.second + (b.second - a.second) * ((zoom - a.first) / (b.first - a.first)).coerceIn(0.0, 1.0) }
            ?: HEAT_RADIUS.last().second
        val peak = Heat.peak(spots, radius * px) { it.x in 0.0..w && it.y in 0.0..h }
        if (peak <= 0 || (heat > 0 && abs(1 / peak / heat - 1) < 0.02)) return
        heat = 1 / peak
        style?.getLayer(HEAT)?.setProperties(PropertyFactory.heatmapIntensity(heat.toFloat()))
    }

    /** At most every 120 ms while the map moves. */
    private fun scheduleHeat() {
        if (heatSoon) return
        heatSoon = true
        view.postDelayed({ heatSoon = false; scaleHeat() }, 120)
    }

    private fun source(id: String) = style?.getSourceAs<GeoJsonSource>(id)

    private fun drawHeat() {
        heatGroups = null
        source(HEAT)?.setGeoJson(FeatureCollection.fromFeatures(clusters.points.map { Feature.fromGeometry(it.place.point()) }))
        scaleHeat()
    }

    private fun pinKey(c: MapCluster): String =
        if (c.count == 1 && !c.points[0].isPhoto && c.points[0].isLive) "${c.id}:live" else c.id

    /** The pins for the stretch in view and half a screen around it, again only once the map is past that or zoomed. */
    private fun drawPins() {
        val m = map ?: return
        val s = style ?: return
        val zoom = m.cameraPosition.zoom
        val z = floor(zoom).toInt()
        val b = bounds(m)
        covered?.let { (at, of) -> if (of == z && b.west >= at.west && b.east <= at.east && b.south >= at.south && b.north <= at.north) return }
        val dx = (b.east - b.west) / 2
        val dy = (b.north - b.south) / 2
        val wide = MapBounds(b.west - dx, b.south - dy, b.east + dx, b.north + dy)
        covered = wide to z
        val next = if (pins) clusters.at(zoom).filter { it.place in wide } else emptyList()
        drawn = next.associateBy { it.id }
        val drawnKeys = next.mapTo(HashSet()) { pinKey(it) }
        for (c in next) {
            val key = pinKey(c)
            if (key !in pictured) {
                pictured[key] = picture(s, faces.pin(c, null))
                val thumb = c.face?.thumb ?: continue
                scope.launch {
                    val photo = Attachments.bitmap(thumb, model, 200) ?: return@launch
                    view.post {
                        val was = pictured[key]
                        if (style !== s || was == null) return@post
                        stale += was
                        pictured[key] = picture(s, faces.pin(c, photo))
                        // Photos come in together, so their pins are placed together.
                        if (!placing) { placing = true; view.postDelayed({ placing = false; placePins() }, 60) }
                    }
                }
            }
        }
        // Pictures of pins long gone are let go, as each takes room on the graphics chip.
        if (pictured.size > 400) for (key in pictured.keys.filter { it !in drawnKeys }) pictured.remove(key)?.let { stale += it }
        placePins()
    }

    /** A picture in the style under a name of its own: one put in another's place isn't drawn until its tile is next made. */
    private fun picture(s: Style, bitmap: Bitmap): String = "app-picture-${++made}".also { s.addImage(it, bitmap) }

    private fun placePins() {
        val s = style ?: return
        source(PINS)?.setGeoJson(FeatureCollection.fromFeatures(drawn.values.mapNotNull { c ->
            val icon = pictured[pinKey(c)] ?: return@mapNotNull null
            Feature.fromGeometry(c.place.point(), null, c.id).apply {
                addStringProperty("cluster", c.id)
                addStringProperty("icon", icon)
                addStringProperty("anchor", if (c.count == 1 && !c.points[0].isPhoto) "bottom" else "center")
                addNumberProperty("n", c.count)
            }
        }))
        stale.forEach(s::removeImage)
        stale.clear()
    }

    private fun drawMarks() {
        val s = style ?: return
        source(YOU)?.setGeoJson(FeatureCollection.fromFeatures(listOfNotNull(you?.let { Feature.fromGeometry(it.point()) })))
        val at = mark
        if (at == null) {
            pulse.cancel()
            source(MARKS)?.setGeoJson(FeatureCollection.fromFeatures(emptyList<Feature>()))
            markPicture?.let { s.removeImage(it); markPicture = null }
            return
        }
        s.getLayer(PULSE)?.setProperties(PropertyFactory.circleColor(faces.palette.accent.toArgb()))
        fun place(photo: Bitmap?) {
            val prev = markPicture
            val icon = picture(s, faces.mark(at.thumb != null, photo))
            markPicture = icon
            source(MARKS)?.setGeoJson(Feature.fromGeometry(at.place.point()).apply {
                addStringProperty("icon", icon)
                addStringProperty("anchor", if (at.thumb == null) "bottom" else "center")
                addNumberProperty("n", 0)
            })
            if (prev != null) s.removeImage(prev)
        }
        place(null)
        if (at.thumb != null) scope.launch {
            val photo = Attachments.bitmap(at.thumb, model, 200) ?: return@launch
            view.post { if (style === s && mark == at) place(photo) }
        }
        if (!pulse.isStarted) pulse.start()
    }

    private fun press(at: PointF): Boolean {
        val m = map ?: return false
        val r = 8 * view.resources.displayMetrics.density
        val id = m.queryRenderedFeatures(RectF(at.x - r, at.y - r, at.x + r, at.y + r), PINS).firstNotNullOfOrNull { f -> f.getStringProperty("cluster")?.takeIf { it in drawn } } ?: return false
        val c = drawn.getValue(id)
        val zoom = if (c.count > 1) clusters.splitZoom(c, m.cameraPosition.zoom) else null
        if (zoom != null) fly(m, c.place, min(zoom + 0.5, 18.5)) else onOpen(c)
        return true
    }

    private companion object {
        /** Where each place's map was left, while the app stays open. */
        val left = HashMap<String, CameraPosition>()
        const val HEAT = "app-heat"
        /** How much a group of points counts for: the root of how many it has, as the web's. */
        const val HEAT_POWER = 0.5
        /** How far each point glows, in dp, by zoom. */
        val HEAT_RADIUS = listOf(0 to 12.0, 5 to 20.0, 11 to 34.0, 16 to 44.0)
        const val PINS = "app-pins"
        const val PULSE = "app-pulse"
        const val MARKS = "app-marks"
        const val YOU = "app-you"
    }
}

/** The pictures of pins, as the web's: an entry's, a photo's, and a cluster's with its count. */
private class PinFaces(context: Context) {
    var palette = LightPalette
    private val d = context.resources.displayMetrics.density
    private val dpi = context.resources.displayMetrics.densityDpi

    private fun paint(color: Int) = Paint(Paint.ANTI_ALIAS_FLAG).apply { this.color = color }
    private fun shaded(color: Int) = paint(color).apply { setShadowLayer(3 * d, 0f, 1.5f * d, 0x55000000) }

    private fun picture(w: Float, h: Float, draw: Canvas.() -> Unit): Bitmap =
        Bitmap.createBitmap((w * d).toInt(), (h * d).toInt(), Bitmap.Config.ARGB_8888).also { it.density = dpi; Canvas(it).draw() }

    fun pin(c: MapCluster, photo: Bitmap?): Bitmap {
        val size = min(64f, 34f + log2(c.count.toFloat()) * 4)
        return when {
            c.count == 1 && !c.points[0].isPhoto && c.points[0].isLive -> livePin()
            c.count == 1 && !c.points[0].isPhoto -> entry(ringed = false)
            c.count == 1 -> square(52f, photo, null, ringed = false)
            c.hasPhotos -> square(size + 16, photo, count(c), ringed = false)
            else -> picture(size + 2 * EDGE, size + 2 * EDGE) {
                val mid = (size / 2 + EDGE) * d
                drawCircle(mid, mid, size / 2 * d, shaded(AndroidColor.WHITE))
                drawCircle(mid, mid, (size / 2 - 3) * d, paint(palette.accent.toArgb()))
                words(count(c), mid, mid, 13f)
            }
        }
    }

    /** What Show on map came for, ringed. */
    fun mark(photo: Boolean, face: Bitmap?): Bitmap = if (photo) square(56f, face, null, ringed = true) else entry(ringed = true)

    private fun count(c: MapCluster) = if (c.count >= 1000) "%.1fk".format(c.count / 1000.0) else "${c.count}"

    private fun Canvas.words(text: String, x: Float, y: Float, size: Float) {
        val p = paint(palette.onAccent.toArgb()).apply { textSize = size * d; textAlign = Paint.Align.CENTER; typeface = Typeface.DEFAULT_BOLD }
        drawText(text, x, y - (p.ascent() + p.descent()) / 2, p)
    }

    /** A green pulsing-halo pin for an active live location share. */
    fun livePin(): Bitmap {
        val w = 34f
        val h = w * 34 / 26
        val green = 0xFF22C55E.toInt()
        return picture(w + 2 * EDGE, h + EDGE) {
            val cx = (w / 2 + EDGE) * d
            val cy = (w / 2 + EDGE) * d
            drawCircle(cx, cy, (w / 2 + 5f) * d, paint(0x4422C55E))
            fun shape(inset: Float) = android.graphics.Path().apply {
                val r = (w / 2 - inset) * d
                arcTo(RectF(cx - r, cy - r, cx + r, cy + r), 140f, 260f)
                lineTo(cx, (h + EDGE - inset * 1.4f) * d)
                close()
            }
            drawPath(shape(0f), shaded(AndroidColor.WHITE))
            drawPath(shape(3f), paint(green))
            drawCircle(cx, cy, 4.5f * d, paint(AndroidColor.WHITE))
        }
    }

    /** A map pin: round, coming to a point at its foot, which is the picture's. */
    fun entry(ringed: Boolean): Bitmap {
        val w = if (ringed) 32f else 26f
        val h = w * 34 / 26
        return picture(w + 2 * EDGE, h + EDGE) {
            fun shape(inset: Float) = android.graphics.Path().apply {
                val r = (w / 2 - inset) * d
                val x = (w / 2 + EDGE) * d
                val y = (w / 2 + EDGE) * d
                arcTo(RectF(x - r, y - r, x + r, y + r), 140f, 260f)
                lineTo(x, (h + EDGE - inset * 1.4f) * d)
                close()
            }
            drawPath(shape(0f), shaded(AndroidColor.WHITE))
            drawPath(shape(3f), paint(palette.accent.toArgb()))
            drawCircle((w / 2 + EDGE) * d, (w / 2 + EDGE) * d, 4 * d, paint(AndroidColor.WHITE))
        }
    }

    private fun square(side: Float, photo: Bitmap?, count: String?, ringed: Boolean): Bitmap = picture(side + 2 * EDGE, side + 2 * EDGE) {
        fun box(inset: Float) = RectF((EDGE + inset) * d, (EDGE + inset) * d, (EDGE + side - inset) * d, (EDGE + side - inset) * d)
        if (ringed) drawRoundRect(box(-4f), 14 * d, 14 * d, paint(palette.accent.toArgb()))
        drawRoundRect(box(0f), 10 * d, 10 * d, shaded(AndroidColor.WHITE))
        val inner = box(3f)
        drawRoundRect(inner, 7 * d, 7 * d, paint(palette.sunken.toArgb()))
        if (photo != null) {
            // A picture on the graphics chip can't be drawn onto one in memory.
            val soft = if (photo.config == Bitmap.Config.HARDWARE) photo.copy(Bitmap.Config.ARGB_8888, false) else photo
            try {
                if (soft != null && soft.width > 0 && soft.height > 0) {
                    val scale = maxOf(inner.width() / soft.width, inner.height() / soft.height)
                    val shader = BitmapShader(soft, Shader.TileMode.CLAMP, Shader.TileMode.CLAMP)
                    shader.setLocalMatrix(Matrix().apply { setScale(scale, scale); postTranslate(inner.centerX() - soft.width * scale / 2, inner.centerY() - soft.height * scale / 2) })
                    drawRoundRect(inner, 7 * d, 7 * d, Paint(Paint.ANTI_ALIAS_FLAG or Paint.FILTER_BITMAP_FLAG).apply { this.shader = shader })
                }
            } finally {
                if (soft != null && soft !== photo) soft.recycle()
            }
        }
        if (count != null) {
            val wide = paint(0).apply { textSize = 12 * d; typeface = Typeface.DEFAULT_BOLD }.measureText(count) / d
            val w = maxOf(22f, wide + 12)
            val right = EDGE + side + 8
            drawRoundRect(RectF((right - w) * d, (EDGE - 8) * d, right * d, (EDGE + 14) * d), 11 * d, 11 * d, paint(palette.accent.toArgb()))
            words(count, (right - w / 2) * d, (EDGE + 3) * d, 12f)
        }
    }

    private companion object {
        /** Room around a pin for its shadow and its count, the same all round, so it stays in the middle of its place. */
        const val EDGE = 12f
    }
}

/** The place picker's map: a pin where the place is, moved by pressing the map or dragging it. */
@SuppressLint("ClickableViewAccessibility")
@Composable
fun PickerMap(at: PhotoPlace?, set: (PhotoPlace) -> Unit, go: MapGo?, look: MapLook, modifier: Modifier) {
    val view = rememberMapView()
    val palette = Theme.p
    val held = remember {
        object {
            var map: MapLibreMap? = null
            var style: Style? = null
            var at: PhotoPlace? = at
            var look: MapLook? = null
            var went: MapGo? = null
            var dragging = false
            var set: (PhotoPlace) -> Unit = set
            val faces = PinFaces(view.context)

            fun pin() {
                style?.getSourceAs<GeoJsonSource>("app-pin")?.setGeoJson(FeatureCollection.fromFeatures(listOfNotNull(this.at?.let { Feature.fromGeometry(it.point()) })))
            }

            fun draw(m: MapLibreMap, look: MapLook) {
                this.look = look
                style = null
                m.setStyle(Style.Builder().fromUri(look.url)) { s ->
                    if (map == null) return@setStyle
                    style = s
                    s.addImage("app-pin", faces.entry(ringed = true))
                    s.addSource(GeoJsonSource("app-pin"))
                    s.addLayer(SymbolLayer("app-pin", "app-pin").withProperties(
                        PropertyFactory.iconImage("app-pin"), PropertyFactory.iconAllowOverlap(true), PropertyFactory.iconIgnorePlacement(true), PropertyFactory.iconAnchor(Property.ICON_ANCHOR_BOTTOM),
                    ))
                    pin()
                }
            }
        }
    }
    held.set = set
    SideEffect {
        held.faces.palette = palette
        if (!held.dragging && held.at != at) { held.at = at; held.pin() }
        val m = held.map ?: return@SideEffect
        if (held.look != look) held.draw(m, look)
        if (go?.place != null && go !== held.went) { held.went = go; m.animateCamera(CameraUpdateFactory.newLatLngZoom(go.place.latLng(), go.zoom), 900) }
    }
    DisposableEffect(view) {
        view.getMapAsync { m ->
            m.cameraPosition = CameraPosition.Builder().target((held.at ?: MAP_START).latLng()).zoom(if (held.at == null) 1.0 else 13.0).build()
            m.addOnMapClickListener { p -> val c = p.wrap(); held.set(PhotoPlace(c.latitude, c.longitude)); true }
            held.map = m
            held.draw(m, look)
        }
        val reach = 26 * view.resources.displayMetrics.density
        // From where the finger took hold of the pin to its point.
        var hold = PointF()
        view.setOnTouchListener { _, e ->
            val m = held.map ?: return@setOnTouchListener false
            when (e.actionMasked) {
                MotionEvent.ACTION_DOWN -> {
                    val p = held.at?.let { m.projection.toScreenLocation(it.latLng()) } ?: return@setOnTouchListener false
                    held.dragging = abs(e.x - p.x) < reach && e.y < p.y + reach / 2 && e.y > p.y - 2 * reach
                    hold = PointF(p.x - e.x, p.y - e.y)
                    held.dragging
                }
                MotionEvent.ACTION_MOVE -> {
                    if (held.dragging) {
                        val c = m.projection.fromScreenLocation(PointF(e.x + hold.x, e.y + hold.y)).wrap()
                        held.at = PhotoPlace(c.latitude, c.longitude)
                        held.pin()
                    }
                    held.dragging
                }
                MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> {
                    val was = held.dragging
                    held.dragging = false
                    if (was) held.at?.let(held.set)
                    was
                }
                else -> held.dragging
            }
        }
        onDispose { held.map = null; held.style = null }
    }
    AndroidView({ view }, modifier)
}
