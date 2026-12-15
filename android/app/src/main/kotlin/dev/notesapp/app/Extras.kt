package dev.notesapp.app

import android.content.Context
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Link
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.google.mlkit.nl.languageid.LanguageIdentification
import com.google.mlkit.nl.translate.TranslateLanguage
import com.google.mlkit.nl.translate.Translation
import com.google.mlkit.nl.translate.TranslatorOptions
import dev.notesapp.core.Card
import dev.notesapp.core.CardIndex
import dev.notesapp.core.Doc
import dev.notesapp.core.LinkPreview
import dev.notesapp.core.ServerApi
import dev.notesapp.core.json
import kotlinx.coroutines.launch
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.serialization.Serializable
import kotlinx.serialization.builtins.MapSerializer
import kotlinx.serialization.builtins.serializer
import java.util.Locale
import kotlin.coroutines.resume

/**
 * Link previews kept on the device, as the web app's `useLinkPreview`: one kept from before shows at once, however old,
 * as a chat app's does, and past a week (an hour, for a page that gave nothing) is asked for again behind it. A page that
 * now gives nothing keeps the preview it gave, and is asked again in an hour. Links in encrypted vaults are never
 * previewed, so those addresses don't leave the device.
 */
object LinkPreviews {
    @Serializable data class Kept(val preview: LinkPreview? = null, val at: Long)
    private val ser = MapSerializer(String.serializer(), Kept.serializer())
    private var prefs: android.content.SharedPreferences? = null
    private var kept = mutableMapOf<String, Kept>()
    private val asking = mutableSetOf<String>()
    private val loadLock = Any()

    @Volatile private var loaded = false

    fun init(context: Context) {
        prefs = context.getSharedPreferences("linkPreviews", Context.MODE_PRIVATE)
    }

    /** Decodes cached link previews off the main thread so cold launch never stalls on SharedPreferences JSON. */
    fun load() {
        if (loaded) return
        synchronized(loadLock) {
            if (loaded) return
            val raw = prefs?.getString("kept", null)
            val decoded = raw?.let { runCatching { json.decodeFromString(ser, it) }.getOrNull() }
            if (decoded != null) {
                synchronized(this) {
                    for ((k, v) in decoded) kept.putIfAbsent(k, v)
                }
            }
            loaded = true
        }
    }

    private const val HOUR = 3_600_000L
    private const val WEEK = 7 * 86_400_000L

    /** The preview kept for a link, however old, asking nothing of the server: shown at once. */
    fun kept(url: String): LinkPreview? = if (loaded) synchronized(this) { kept[url]?.preview } else null

    /** The link's preview: the one kept while it's fresh, else asked of the server and kept. */
    suspend fun preview(url: String, api: ServerApi): LinkPreview? {
        if (!loaded) kotlinx.coroutines.withContext(kotlinx.coroutines.Dispatchers.IO) { load() }
        val now = System.currentTimeMillis()
        val was = synchronized(this) {
            val existing = kept[url]
            if (existing != null && now - existing.at < if (existing.preview == null) HOUR else WEEK) return existing.preview
            if (!asking.add(url)) return existing?.preview
            existing
        }
        try {
            // Not reached: what was kept stays, to be asked again next time.
            val got = runCatching { api.unfurl(url) }.getOrNull() ?: return was?.preview
            val useful = got.takeIf { it.title != null || it.description != null || it.image != null }
            val old = was?.preview
            val entry = if (useful == null && old != null) Kept(old, now + HOUR - WEEK) else Kept(useful, now)
            val snapshot: Map<String, Kept>
            synchronized(this) {
                // Only down for now, maybe: it keeps what it gave, asked again in an hour.
                kept[url] = entry
                if (kept.size > 500) kept = kept.entries.sortedByDescending { it.value.at }.take(400).associate { it.key to it.value }.toMutableMap()
                snapshot = kept.toMap()
            }
            kotlinx.coroutines.withContext(kotlinx.coroutines.Dispatchers.IO) {
                prefs?.edit()?.putString("kept", json.encodeToString(ser, snapshot))?.apply()
            }
            return entry.preview
        } finally {
            synchronized(this) { asking.remove(url) }
        }
    }
}

/**
 * A link as a card opening in the browser, as the web app's `LinkCard`: the page's own title, description and image
 * when it can be previewed, or else its site and path. With `address`, its whole address shows under it, as the Links
 * page has it.
 */
@OptIn(ExperimentalFoundationApi::class)
@Composable
fun LinkCard(url: String, compact: Boolean, preview: Boolean = true, address: Boolean = false, inBubble: Boolean = false) {
    val model = LocalModel.current
    val uri = LocalUriHandler.current
    val context = LocalContext.current
    // What was kept from before shows at once, however old, while the server is asked again past a week.
    val linkPreview by produceState(if (preview) LinkPreviews.kept(url) else null, url, preview) {
        if (preview) value = LinkPreviews.preview(url, model.api)
    }
    var menu by remember { mutableStateOf(false) }
    val path = remember(url) { runCatching { java.net.URI(url).let { (it.path ?: "") + (it.query?.let { q -> "?$q" } ?: "") }.trimEnd('/') }.getOrDefault("") }
    Box {
        val open = Modifier.combinedClickable(onClick = { runCatching { uri.openUri(url) } }, onLongClick = { menu = true })
        if (compact) Row(
            Modifier.clip(RoundedCornerShape(50)).background(if (inBubble) Theme.sunken.copy(alpha = 0.7f) else Theme.surface).border(1.dp, Theme.line, RoundedCornerShape(50)).then(open).padding(horizontal = 10.dp, vertical = 3.dp),
            horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically,
        ) {
            Icon(Icons.Outlined.Link, null, Modifier.size(14.dp), tint = Theme.muted)
            Text(linkPreview?.title ?: (Doc.siteName(url) + path), maxLines = 1, fontSize = 13.sp, fontWeight = FontWeight.Medium, color = Theme.text)
            if (linkPreview?.title != null) Text(linkPreview?.site ?: Doc.siteName(url), maxLines = 1, fontSize = 12.sp, color = Theme.muted)
        } else {
            val rich = linkPreview?.title != null
            val accent = Theme.accent
            val cardMod = if (inBubble) {
                Modifier
                    .widthIn(max = 440.dp)
                    .clip(RoundedCornerShape(topStart = 4.dp, topEnd = 8.dp, bottomEnd = 8.dp, bottomStart = 4.dp))
                    .background(Theme.sunken.copy(alpha = 0.65f))
                    .drawBehind { drawLine(accent, Offset(0f, 0f), Offset(0f, size.height), strokeWidth = 2.5.dp.toPx()) }
                    .then(open)
                    .padding(start = 10.dp, end = 10.dp, top = 7.dp, bottom = 7.dp)
            } else {
                Modifier.widthIn(max = 440.dp).clip(RoundedCornerShape(12.dp)).background(Theme.surface).border(1.dp, Theme.line, RoundedCornerShape(12.dp)).then(open)
                    .padding(if (rich) PaddingValues(8.dp) else PaddingValues(start = 9.dp, end = 12.dp, top = 7.dp, bottom = 7.dp))
            }
            Row(
                cardMod,
                horizontalArrangement = Arrangement.spacedBy(10.dp), verticalAlignment = if (rich) Alignment.Top else Alignment.CenterVertically,
            ) {
                val src = linkPreview?.image
                val image by produceState<ImageBitmap?>(null, src) { value = src?.let { WebImages.load(it) } }
                val img = image
                if (img != null) Image(img, null, Modifier.size(64.dp).clip(RoundedCornerShape(8.dp)), contentScale = ContentScale.Crop)
                else Box(Modifier.size(28.dp).clip(RoundedCornerShape(8.dp)).background(Theme.sunken), contentAlignment = Alignment.Center) { Icon(Icons.Outlined.Link, null, Modifier.size(16.dp), tint = Theme.muted) }
                Column(verticalArrangement = Arrangement.spacedBy(1.dp)) {
                    linkPreview?.title?.let { Text(it, fontWeight = FontWeight.SemiBold, fontSize = 14.sp, maxLines = 2, color = Theme.text) }
                    linkPreview?.description?.let { Text(it, fontSize = 12.sp, color = Theme.muted, maxLines = 2) }
                    if (!address || !rich) Text(linkPreview?.site ?: Doc.siteName(url), fontSize = if (rich) 11.sp else 13.sp, fontWeight = if (rich) FontWeight.Medium else FontWeight.SemiBold, color = if (rich) Theme.muted else Theme.text)
                    if (address) Text(runCatching { java.net.URLDecoder.decode(url, "UTF-8") }.getOrDefault(url), fontSize = 12.sp, color = Theme.accent, maxLines = 2)
                    else if (path.isNotEmpty() && !rich) Text(path, fontSize = 12.sp, color = Theme.muted, maxLines = 1)
                }
            }
        }
        DropdownMenu(menu, { menu = false }) {
            DropdownMenuItem(text = { Text("Open link") }, onClick = { menu = false; runCatching { uri.openUri(url) } })
            DropdownMenuItem(text = { Text("Copy link address") }, onClick = { menu = false; copyToClipboard(context, url, "Link") })
        }
    }
}

/**
 * Translating an entry's words, shown in its bubble, as the web app's `translate.ts`: by the server, which reads a whole
 * note better, except in an encrypted vault, whose words never go there; on the device where the server can't
 * (offline, or the day's translations used up). Into this device's language, or into English when it's in that.
 */
object Translations {
    data class Kept(val source: String, val pieces: List<String>, val from: String, val to: String, val shown: Boolean = true)

    sealed class State {
        data object Working : State()
        data class Done(val kept: Kept) : State() {
            val to get() = kept.to
            val shown get() = kept.shown
        }
    }

    val states = mutableStateMapOf<String, State>()

    /** Clears in-memory translations for cards matching `drop` (e.g., when a private space locks). */
    fun forget(drop: (String) -> Boolean) {
        val gone = states.keys.filter(drop)
        for (id in gone) states.remove(id)
    }

    /** The language to translate into: this device's, as the translators name it. */
    val deviceLanguage: String
        get() {
            val l = Locale.getDefault()
            if (l.language == "zh" && (l.script == "Hant" || l.country in setOf("TW", "HK", "MO"))) return "zh-Hant"
            return l.language.ifEmpty { "en" }
        }

    /** The pieces of an entry a translation covers: its title, then its lines. */
    fun pieces(card: Card, index: CardIndex) = listOf(card.title) + Doc.previewLines(card.content, index.titleOf)

    fun translate(card: Card, model: AppModel) {
        val pieces = pieces(card, model.index)
        states[card.id] = State.Working
        val isPrivate = model.vault(card.vaultId)?.let { it.isEncrypted || it.isPrivate } == true
        val mine = deviceLanguage
        model.scope.launch {
            if (!isPrivate) when (val r = model.api.translate(card.id, pieces, mine, if (mine == "en") null else "en")) {
                is ServerApi.Translated.Done -> { states[card.id] = State.Done(Kept(pieces.joinToString("\n"), r.pieces, r.from, r.to)); return@launch }
                is ServerApi.Translated.Same -> { states.remove(card.id); model.say("It's in your language already."); return@launch }
                else -> {}
            }
            // On this device, where the words stay.
            val done = onDevice(pieces, mine)
            if (done != null) states[card.id] = State.Done(Kept(pieces.joinToString("\n"), done.first, done.second, mine))
            else { states.remove(card.id); model.say("This device can't translate it.") }
        }
    }

    /** Each piece through the translator on this device, and the language they were in. */
    private suspend fun onDevice(pieces: List<String>, to: String): Pair<List<String>, String>? {
        val text = pieces.joinToString("\n")
        val from = suspendCancellableCoroutine<String?> { c ->
            LanguageIdentification.getClient().identifyLanguage(text).addOnSuccessListener { c.resume(it.takeIf { l -> l != "und" }) }.addOnFailureListener { c.resume(null) }
        } ?: return null
        val source = TranslateLanguage.fromLanguageTag(from) ?: return null
        val target = TranslateLanguage.fromLanguageTag(to.substringBefore("-")) ?: return null
        if (source == target) return null
        val translator = Translation.getClient(TranslatorOptions.Builder().setSourceLanguage(source).setTargetLanguage(target).build())
        try {
            val ready = suspendCancellableCoroutine<Boolean> { c -> translator.downloadModelIfNeeded().addOnSuccessListener { c.resume(true) }.addOnFailureListener { c.resume(false) } }
            if (!ready) return null
            val out = pieces.map { piece ->
                if (piece.isBlank()) piece else suspendCancellableCoroutine<String?> { c -> translator.translate(piece).addOnSuccessListener { c.resume(it) }.addOnFailureListener { c.resume(null) } } ?: return null
            }
            return out to from
        } finally {
            translator.close()
        }
    }

    fun show(id: String, shown: Boolean) {
        val s = states[id] as? State.Done ?: return
        states[id] = State.Done(s.kept.copy(shown = shown))
    }
}

/** An entry's translation under it, with Show original and Save as a page. */
@Composable
fun BubbleTranslation(card: Card) {
    val model = LocalModel.current
    when (val s = Translations.states[card.id]) {
        Translations.State.Working -> Row(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically) {
            CircularProgressIndicator(Modifier.size(12.dp), strokeWidth = 1.5.dp)
            Text("Translating…", fontSize = 12.sp, color = Theme.muted)
        }
        // Its words show in the bubble's place; above them, as the web's, where they're from, or a way back to them.
        is Translations.State.Done -> if (s.kept.shown) Row(horizontalArrangement = Arrangement.spacedBy(10.dp), verticalAlignment = Alignment.CenterVertically) {
            Text("From ${Locale.forLanguageTag(s.kept.from).displayLanguage.ifEmpty { s.kept.from }}", fontSize = 12.sp, color = Theme.muted)
            Text("Show original", Modifier.clickable { Translations.show(card.id, false) }, fontSize = 12.sp, color = Theme.accent)
            if (model.canEdit(card)) Text("Save as a page", Modifier.clickable {
                // The translation as a page of its own.
                val doc = Doc.fromText(s.kept.pieces.filter { it.isNotBlank() }.joinToString("\n"))
                model.update(card.id) { c -> c.withMorePages(c.morePages.filter { p -> !Doc.isBlank(p) } + doc) }
                model.say("Saved as page ${card.turnPages.size + 2}", undoable = true)
            }, fontSize = 12.sp, color = Theme.accent)
        } else Text(
            "Show in ${Locale.forLanguageTag(s.kept.to).displayLanguage.ifEmpty { s.kept.to }}", Modifier.clickable { Translations.show(card.id, true) },
            fontSize = 12.sp, color = Theme.accent,
        )
        null -> {}
    }
}
