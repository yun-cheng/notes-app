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
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.OpenInNew
import androidx.compose.material.icons.outlined.ContentCopy
import androidx.compose.material.icons.outlined.Link
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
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
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.ui.unit.TextUnit
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.notesapp.core.Doc
import dev.notesapp.core.LinkPreview
import dev.notesapp.core.ServerApi
import dev.notesapp.core.json
import kotlinx.serialization.Serializable
import kotlinx.serialization.builtins.MapSerializer
import kotlinx.serialization.builtins.serializer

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
    @Volatile private var activeAccountId = ""
    @Volatile private var clearEpoch = 0L

    private fun prefKey(accountId: String = activeAccountId): String =
        if (accountId.isNotBlank()) "kept:$accountId" else "kept"

    fun init(context: Context) {
        prefs = context.getSharedPreferences("linkPreviews", Context.MODE_PRIVATE)
    }

    /** Switches link preview storage to `accountId` so cached URLs/titles never cross account boundaries. */
    fun switchAccount(accountId: String) {
        if (activeAccountId == accountId && loaded) return
        synchronized(loadLock) {
            clearEpoch++
            synchronized(this) {
                kept.clear()
                asking.clear()
            }
            activeAccountId = accountId
            loaded = false
        }
    }

    /** Clears in-memory previews (on lock / sign-out) and optionally deletes an account's disk cache. */
    fun clear(forgetAccountId: String? = null) {
        synchronized(loadLock) {
            clearEpoch++
            synchronized(this) {
                kept.clear()
                asking.clear()
            }
            loaded = false
            if (forgetAccountId != null) {
                prefs?.edit()?.remove(prefKey(forgetAccountId))?.remove("kept")?.apply()
                if (activeAccountId == forgetAccountId) activeAccountId = ""
            }
        }
    }

    /** Decodes cached link previews off the main thread so cold launch never stalls on SharedPreferences JSON. */
    fun load() {
        if (loaded) return
        synchronized(loadLock) {
            if (loaded) return
            val raw = prefs?.getString(prefKey(), null)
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

    private fun isBlockedPreviewUrl(url: String): Boolean =
        dev.notesapp.core.ShortMediaLink.isDestructiveUrl(url) ||
            dev.notesapp.core.ShortMediaLink.isShortMediaUrl(url) ||
            dev.notesapp.core.ShortMediaLink.isHostedUrl(url)

    /** The preview kept for a link, however old, asking nothing of the server: shown at once. */
    fun kept(url: String): LinkPreview? {
        if (isBlockedPreviewUrl(url)) return null
        return if (loaded) synchronized(this) { kept[url]?.preview } else null
    }

    /** The link's preview: the one kept while it's fresh, else asked of the server and kept. */
    suspend fun preview(url: String, api: ServerApi): LinkPreview? {
        if (isBlockedPreviewUrl(url)) return null
        val acc = activeAccountId
        val startEpoch = clearEpoch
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
            if (activeAccountId != acc || clearEpoch != startEpoch) return null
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
            val key = prefKey(acc)
            kotlinx.coroutines.withContext(kotlinx.coroutines.Dispatchers.IO) {
                prefs?.edit()?.putString(key, json.encodeToString(ser, snapshot))?.apply()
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
fun LinkCard(
    url: String,
    compact: Boolean,
    preview: Boolean = true,
    address: Boolean = false,
    inBubble: Boolean = false,
    fullWidth: Boolean = false,
    /** In a feed post's text: as wide as it, and as high waiting, loaded or with nothing to show, so the text never moves. */
    inPost: Boolean = false,
) {
    val model = LocalModel.current
    val uri = LocalUriHandler.current
    val context = LocalContext.current
    // Never auto-unfurl destructive short-media delete/manage links or hosted short-media share pages.
    val allowPreview = preview &&
        !dev.notesapp.core.ShortMediaLink.isDestructiveUrl(url) &&
        !dev.notesapp.core.ShortMediaLink.isShortMediaUrl(url) &&
        !dev.notesapp.core.ShortMediaLink.isHostedUrl(url)
    // What was kept from before shows at once, however old, while the server is asked again past a week.
    val got by produceState(if (allowPreview) LinkPreviews.kept(url) else null, url, allowPreview) {
        if (allowPreview) value = LinkPreviews.preview(url, model.api)
    }
    // A page that only asks to sign in says nothing about the link.
    val linkPreview = got?.takeUnless { dev.notesapp.core.FeedLinks.isLoginWall(it.url, it.url, it.title) }
    var menu by remember { mutableStateOf(false) }
    val path = remember(url) { runCatching { java.net.URI(url).let { (it.path ?: "") + (it.query?.let { q -> "?$q" } ?: "") }.trimEnd('/') }.getOrDefault("") }
    Box(if (fullWidth) Modifier.fillMaxWidth() else Modifier) {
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
            val widthMod = if (fullWidth) Modifier.fillMaxWidth().testTag("link-card-full") else Modifier.widthIn(max = 440.dp)
            val cardMod = if (inPost) {
                Modifier.fillMaxWidth().height(68.dp).testTag("link-card-post").clip(RoundedCornerShape(12.dp))
                    .background(Theme.sunken.copy(alpha = 0.55f)).border(1.dp, Theme.line, RoundedCornerShape(12.dp)).then(open)
                    .padding(start = 7.dp, end = 12.dp)
            } else if (inBubble) {
                widthMod
                    .clip(RoundedCornerShape(topStart = 4.dp, topEnd = 8.dp, bottomEnd = 8.dp, bottomStart = 4.dp))
                    .background(Theme.sunken.copy(alpha = 0.65f))
                    .drawBehind { drawLine(accent, Offset(0f, 0f), Offset(0f, size.height), strokeWidth = 2.5.dp.toPx()) }
                    .then(open)
                    .padding(start = 10.dp, end = 10.dp, top = 7.dp, bottom = 7.dp)
            } else {
                widthMod.clip(RoundedCornerShape(12.dp)).background(Theme.surface).border(1.dp, Theme.line, RoundedCornerShape(12.dp)).then(open)
                    .padding(
                        if (fullWidth) PaddingValues(start = 12.dp, end = 6.dp, top = 9.dp, bottom = 9.dp)
                        else if (rich) PaddingValues(8.dp)
                        else PaddingValues(start = 9.dp, end = 12.dp, top = 7.dp, bottom = 7.dp),
                    )
            }
            Row(
                cardMod,
                horizontalArrangement = Arrangement.spacedBy(10.dp),
                verticalAlignment = if (rich && !fullWidth && !inPost) Alignment.Top else Alignment.CenterVertically,
            ) {
                val src = linkPreview?.image?.takeUnless { dev.notesapp.core.ShortMediaLink.isDestructiveUrl(it) }
                val image by produceState<ImageBitmap?>(null, src) { value = src?.let { WebImages.load(it) } }
                val img = image
                if (img != null) Image(img, null, Modifier.size(if (inPost) 52.dp else 64.dp).clip(RoundedCornerShape(8.dp)), contentScale = ContentScale.Crop)
                else Box(Modifier.size(if (inPost) 52.dp else 28.dp).clip(RoundedCornerShape(8.dp)).background(Theme.sunken), contentAlignment = Alignment.Center) { Icon(Icons.Outlined.Link, null, Modifier.size(16.dp), tint = Theme.muted) }
                Column(if (fullWidth || inPost) Modifier.weight(1f) else Modifier, verticalArrangement = Arrangement.spacedBy(if (inPost) 0.dp else 1.dp)) {
                    // One line for the title when there's a description to read too, two when it's all there is.
                    val titleLines = if (inPost && linkPreview?.description != null) 1 else 2
                    linkPreview?.title?.let { Text(it, fontWeight = FontWeight.SemiBold, fontSize = 14.sp, lineHeight = if (inPost) 18.sp else TextUnit.Unspecified, maxLines = titleLines, overflow = TextOverflow.Ellipsis, color = Theme.text) }
                    linkPreview?.description?.let { Text(it, fontSize = 12.sp, lineHeight = if (inPost) 16.sp else TextUnit.Unspecified, color = Theme.muted, maxLines = if (inPost) 1 else 2, overflow = TextOverflow.Ellipsis) }
                    if (!address || !rich) Text(linkPreview?.site ?: Doc.siteName(url), fontSize = if (rich) 11.sp else 13.sp, fontWeight = if (rich) FontWeight.Medium else FontWeight.SemiBold, color = if (rich) Theme.muted else Theme.text, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    if (address) Text(runCatching { java.net.URLDecoder.decode(url, "UTF-8") }.getOrDefault(url), fontSize = 12.sp, color = Theme.accent, maxLines = 2, overflow = TextOverflow.Ellipsis)
                    else if (path.isNotEmpty() && !rich) Text(path, fontSize = 12.sp, color = Theme.muted, maxLines = 1, overflow = TextOverflow.Ellipsis)
                }
                if (fullWidth) {
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Icon(
                            Icons.Outlined.ContentCopy, "Copy link address",
                            Modifier.size(36.dp).clip(RoundedCornerShape(8.dp)).clickable { copyToClipboard(context, url, "Link"); model.say("Link copied") }.padding(9.dp),
                            tint = Theme.muted,
                        )
                        Icon(
                            Icons.AutoMirrored.Outlined.OpenInNew, "Open link",
                            Modifier.size(36.dp).clip(RoundedCornerShape(8.dp)).clickable { runCatching { uri.openUri(url) } }.padding(9.dp),
                            tint = Theme.muted,
                        )
                    }
                }
            }
        }
        DropdownMenu(menu, { menu = false }) {
            DropdownMenuItem(text = { Text("Open link") }, onClick = { menu = false; runCatching { uri.openUri(url) } })
            DropdownMenuItem(text = { Text("Copy link address") }, onClick = { menu = false; copyToClipboard(context, url, "Link") })
        }
    }
}
