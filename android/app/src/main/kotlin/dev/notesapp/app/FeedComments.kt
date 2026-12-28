package dev.notesapp.app

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.AutoAwesome
import androidx.compose.material.icons.outlined.FavoriteBorder
import androidx.compose.material.icons.outlined.MoreHoriz
import androidx.compose.material.icons.outlined.PushPin
import androidx.compose.material.icons.outlined.Refresh
import androidx.compose.material.icons.outlined.Search
import androidx.compose.material.icons.outlined.Visibility
import androidx.compose.material.icons.outlined.VisibilityOff
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.compositeOver
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.notesapp.core.Card
import dev.notesapp.core.DcardComment
import dev.notesapp.core.DcardCommentFilter
import dev.notesapp.core.DcardParser
import dev.notesapp.core.DcardSubComment
import dev.notesapp.core.FeedComments
import dev.notesapp.core.FeedDigest
import dev.notesapp.core.FeedDisplay
import dev.notesapp.core.PttCommentFilter
import dev.notesapp.core.PttCommentsResponse
import dev.notesapp.core.PttCommentsSummaryResponse
import dev.notesapp.core.PttFeeds
import dev.notesapp.core.RelativeFeedTime
import dev.notesapp.core.SpaceFeedSettings
import dev.notesapp.core.Vault
import dev.notesapp.core.VaultChanges
import dev.notesapp.core.VaultChatSettings
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch

/** PTT comments fetched while the app is open, so going back to a post shows them at once, also offline. Never on disk. */
class FeedPttComments {
    class Kept(val vaultId: String, val data: PttCommentsResponse, private val at: Long) {
        fun isFresh(now: Long = System.currentTimeMillis()): Boolean = now - at < FRESH_MS
    }

    // The least recently used go first.
    private val kept = object : LinkedHashMap<String, Kept>(16, 0.75f, true) {
        override fun removeEldestEntry(eldest: MutableMap.MutableEntry<String, Kept>): Boolean = size > MAX_KEPT
    }

    fun of(cardId: String): Kept? = kept[cardId]

    fun put(card: Card, data: PttCommentsResponse, now: Long = System.currentTimeMillis()) {
        kept[card.id] = Kept(card.vaultId, data, now)
    }

    fun dropVaults(vaultIds: Set<String>) = keepVaults { it !in vaultIds }

    fun keepVaults(keep: (vaultId: String) -> Boolean) {
        kept.values.removeAll { !keep(it.vaultId) }
    }

    fun clear() = kept.clear()

    companion object {
        const val FRESH_MS = 3 * 60_000L
        const val MAX_KEPT = 60
    }
}

private const val PTT_SHOWN_FIRST = 80
private const val DCARD_SHOWN_FIRST = 40
private const val REPLIES_SHOWN_FIRST = 2

/** A PTT post's comments, asked for as it's opened. */
@Composable
fun PttCommentsSection(
    card: Card,
    compact: Boolean = false,
    allowShortMediaPreview: Boolean = false,
    refreshSeq: Int = 0,
) {
    val feed = card.feed ?: return
    if (!feed.isPttArticle || card.deleted || card.seq <= 0L) return
    val model = LocalModel.current
    val scope = rememberCoroutineScope()
    // Nothing about an encrypted or withheld space's posts is asked of the server.
    val vault = model.vault(card.vaultId)?.takeIf { !it.isEncrypted && !it.isWithheld } ?: return

    var pressedPhoto by remember(card.id) { mutableStateOf<FeedPhotoPress?>(null) }
    pressedPhoto?.let { FeedPhotoViewer(card, it, allowShortMediaPreview) { pressedPhoto = null } }
    var data by remember(card.id) { mutableStateOf(model.pttComments.of(card.id)?.data) }
    var loading by remember(card.id) { mutableStateOf(data == null) }
    var refreshing by remember(card.id) { mutableStateOf(false) }
    var error by remember(card.id) { mutableStateOf<String?>(null) }
    var filter by remember(card.id) { mutableStateOf(PttCommentFilter.ALL) }
    val view = remember(card.id) { CommentsView() }
    var request by remember(card.id) { mutableIntStateOf(0) }

    val summary = rememberCommentSummary(card, vault, if (loading || refreshing) 0 else data?.comments?.size ?: 0) { force ->
        model.api.summarizePttComments(card.id, lang = null, force = force)
    }

    /** `quiet` renews comments that are already showing: nothing says so, nor if it fails. */
    suspend fun load(refresh: Boolean, quiet: Boolean = false) {
        val mine = ++request
        if (refresh) refreshing = true else if (!quiet) loading = true
        error = null
        try {
            val res = model.api.pttComments(card.id, refresh)
            if (mine != request) return
            // Only now: if it fails, what was there stays.
            if (refresh) summary.forget()
            data = res
            model.pttComments.put(card, res)
            model.recordLiveFeedCommentCount(card.id, FeedComments.pttTotal(res))
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            if (mine == request && !quiet) error = PttFeeds.friendlyError(e, "Could not load comments.")
        } finally {
            if (mine == request) {
                loading = false
                refreshing = false
            }
        }
    }

    LaunchedEffect(card.id) {
        val kept = model.pttComments.of(card.id)
        if (kept == null) load(refresh = false)
        else if (!kept.isFresh()) load(refresh = false, quiet = true)
    }
    var seenRefresh by remember(card.id) { mutableIntStateOf(refreshSeq) }
    LaunchedEffect(refreshSeq) {
        if (refreshSeq != seenRefresh) {
            seenRefresh = refreshSeq
            load(refresh = true)
        }
    }

    val current = data
    val postAuthor = (current?.authorId?.takeIf { it.isNotBlank() } ?: PttFeeds.extractAuthorId(feed.author)).lowercase()
    val postedAt = current?.publishedAt?.takeIf { it > 0 } ?: card.createdAt
    val merged = remember(current, postedAt) {
        FeedDisplay.mergePttComments(
            current?.comments.orEmpty(),
            postCreatedAt = postedAt,
            nowMs = current?.fetchedAt?.takeIf { it > 0 } ?: System.currentTimeMillis(),
        )
    }
    val blocked = remember(vault.chat?.feed?.mutedAuthors) { FeedComments.blockedKeys(vault.chat?.feed?.mutedAuthors) }
    val filtered = remember(merged, filter, postAuthor, view.onlyBy, view.query, blocked) {
        FeedComments.filterPtt(merged, filter, postAuthor, view.onlyBy?.key, view.query, blocked)
    }
    val canBlock = !model.viewOnly && vault.isAdmin && vault.isFeedSpace
    fun setBlocked(name: String, block: Boolean) {
        val key = FeedComments.authorMatchKey(name)
        view.forget({ FeedComments.authorMatchKey(it) == key }, merged.filter { FeedComments.authorMatchKey(it.userId) == key }.map { "${it.floor}" })
        scope.launch { model.setFeedAuthorBlocked(vault.id, name, null, block) }
    }

    CommentsColumn(compact) {
        CommentsHead(current?.let(FeedComments::pttTotal) ?: 0) {
            if (merged.size >= FeedComments.FILTERS_FROM || filter != PttCommentFilter.ALL || view.searching) {
                CommentsMenu("Filter", filter.short.takeIf { filter != PttCommentFilter.ALL }) {
                    PttCommentFilter.entries.filter { it != PttCommentFilter.OP || postAuthor.isNotEmpty() }.map { choice ->
                        val count = when (choice) {
                            PttCommentFilter.ALL -> current?.comments?.size ?: 0
                            PttCommentFilter.UP -> current?.pushCount ?: 0
                            PttCommentFilter.DOWN -> current?.booCount ?: 0
                            PttCommentFilter.OP -> merged.count { it.userId.lowercase() == postAuthor }
                        }
                        FilterPickItem(choice.name, choice.label, hint = "$count", checked = filter == choice) { filter = choice }
                    }
                }
                SearchToggle(view)
            }
            if (summary.allowed) {
                val canAsk = !summary.running && !loading && !refreshing && !current?.comments.isNullOrEmpty()
                CommentsAction(if (summary.running) "Summarizing…" else "Summarize", Icons.Outlined.AutoAwesome, canAsk) { summary.run(false) }
            }
            CommentsAction(if (refreshing) "Refreshing…" else "Refresh", Icons.Outlined.Refresh, !loading && !refreshing) {
                scope.launch { load(refresh = true) }
            }
        }
        CommentsSearch(view, "Search comments or author…")
        CommentSummary(summary)

        error?.takeIf { !loading }?.let { CommentsError(it) { scope.launch { load(refresh = true) } } }
        when {
            loading || (current == null && refreshing) -> CommentsLoading()
            current == null -> Unit
            current.comments.isEmpty() -> CommentsNote("No comments yet.")
            filtered.isEmpty() -> CommentsNote("No matching comments.")
            else -> {
                val shown = if (view.showAll) filtered else filtered.take(PTT_SHOWN_FIRST)
                CommentsList {
                    shown.forEachIndexed { i, comment ->
                        key(comment.floor) {
                            val isBlocked = FeedComments.authorMatchKey(comment.userId) in blocked
                            CommentRow(
                                who = view.person(comment.userId, comment.userId.lowercase(), isBlocked, canBlock) { setBlocked(comment.userId, it) },
                                peek = view.peek("${comment.floor}"),
                                last = i == shown.lastIndex,
                                avatar = { SenderAvatar(comment.userId) },
                                time = remember(comment.time, postedAt) { FeedDisplay.formatPttCommentTime(comment.time, postCreatedAt = postedAt) },
                                isOp = postAuthor.isNotEmpty() && comment.userId.lowercase() == postAuthor,
                                up = when (comment.tag) {
                                    "推" -> true
                                    "噓" -> false
                                    else -> null
                                },
                            ) {
                                CommentBodyWithMedia(
                                    content = comment.content,
                                    postCreatedAt = card.createdAt,
                                    allowShortMediaPreview = allowShortMediaPreview,
                                    onOpenPhoto = { pressedPhoto = it },
                                )
                            }
                        }
                    }
                }
                ShowAllComments(filtered.size, shown.size) { view.showAll = true }
            }
        }
    }
}

/** A Dcard post's comments, which came with the post. */
@Composable
fun DcardCommentsSection(card: Card, vault: Vault?, allowShortMediaPreview: Boolean) {
    var pressedPhoto by remember(card.id) { mutableStateOf<FeedPhotoPress?>(null) }
    pressedPhoto?.let { FeedPhotoViewer(card, it, allowShortMediaPreview) { pressedPhoto = null } }
    val feed = card.feed ?: return
    val model = LocalModel.current
    val scope = rememberCoroutineScope()
    val uriHandler = LocalUriHandler.current
    val comments = feed.dcardComments
    val total = maxOf(feed.dcardCommentCount ?: 0, comments.size)
    val original = PttFeeds.safeHttpUrl(feed.url)

    var sort by remember(card.id) { mutableStateOf("dcard") }
    var filter by remember(card.id) { mutableStateOf(DcardCommentFilter.ALL) }
    val view = remember(card.id) { CommentsView() }
    var opened by remember(card.id) { mutableStateOf<Set<Int>>(emptySet()) }
    val summary = rememberCommentSummary(card, vault, comments.size) { force ->
        model.api.summarizeDcardComments(card.id, lang = null, force = force)
    }

    val blocked = remember(vault?.chat?.feed?.mutedAuthors) { FeedComments.blockedKeys(vault?.chat?.feed?.mutedAuthors) }
    val filtered = remember(comments, filter, view.onlyBy, view.query, blocked) {
        FeedComments.filterDcard(comments, filter, view.onlyBy?.key, view.query, blocked)
    }
    val sections = remember(filtered, sort) { DcardParser.orderComments(filtered, sort) }
    val rows = remember(sections, view.showAll) {
        sections.flatMap { section -> section.comments.map { section to it } }
            .let { if (view.showAll) it else it.take(DCARD_SHOWN_FIRST) }
    }
    val canBlock = !model.viewOnly && vault != null && vault.isAdmin && vault.isFeedSpace
    val showsReplies = view.onlyBy != null || view.query.isNotBlank() || filter == DcardCommentFilter.HOST

    fun person(author: String, isHost: Boolean, authorKey: String?): CommentPerson {
        val identity = DcardParser.uniqueCommentAuthorKey(author, isHost, authorKey)
        return view.person(
            author,
            identity,
            FeedComments.isDcardBlocked(author, identity, blocked),
            canBlock && FeedComments.canBlockDcard(author, identity),
        ) { block ->
            fun same(name: String, host: Boolean, theirs: String?) =
                FeedComments.authorMatchKey(name) == FeedComments.authorMatchKey(author) ||
                    DcardParser.uniqueCommentAuthorKey(name, host, theirs) == identity
            val theirs = comments.flatMap { c ->
                c.subComments.filter { same(it.author, it.isHost, it.authorKey) }.map { "${c.floor}-${it.subFloor}" } +
                    listOfNotNull("${c.floor}".takeIf { same(c.author, c.isHost, c.authorKey) })
            }
            view.forget({ it == identity }, theirs)
            if (vault != null) scope.launch { model.setFeedAuthorBlocked(vault.id, author, identity, block) }
        }
    }

    CommentsColumn {
        CommentsHead(total) {
            if (comments.size >= 2 || sort != "dcard") {
                CommentsMenu("Sort", DCARD_SORTS[sort].takeIf { sort != "dcard" }) {
                    DCARD_SORTS.map { (id, label) -> FilterPickItem(id, label, checked = sort == id) { sort = id } }
                }
            }
            if (comments.size >= FeedComments.FILTERS_FROM || filter != DcardCommentFilter.ALL || view.searching) {
                CommentsMenu("Filter", filter.short.takeIf { filter != DcardCommentFilter.ALL }) {
                    DcardCommentFilter.entries.mapNotNull { choice ->
                        val count = FeedComments.countDcard(comments, choice)
                        if (count == 0 && choice != DcardCommentFilter.ALL) null
                        else FilterPickItem(choice.name, choice.label, hint = "$count", checked = filter == choice) { filter = choice }
                    }
                }
                SearchToggle(view)
            }
            if (summary.allowed && comments.isNotEmpty()) {
                CommentsAction(if (summary.running) "Summarizing…" else "Summarize", Icons.Outlined.AutoAwesome, !summary.running) { summary.run(false) }
            }
        }
        CommentsSearch(view, "Search comments, author, or B5…")
        CommentSummary(summary)

        when {
            comments.isEmpty() -> {
                CommentsNote(if (total > 0) "This post has $total ${if (total == 1) "comment" else "comments"}." else "No synced comments yet.")
                original?.let { QuietLink("Open original ↗") { runCatching { uriHandler.openUri(it) } } }
            }
            rows.isEmpty() -> CommentsNote("No matching comments.")
            else -> {
                CommentsList {
                    rows.forEachIndexed { i, (section, comment) ->
                        if (sections.size > 1 && (i == 0 || rows[i - 1].first !== section)) GroupLabel(section.title, section.kind == "pinned")
                        key(comment.floor) {
                            CommentRow(
                                who = person(comment.author, comment.isHost, comment.authorKey),
                                peek = view.peek("${comment.floor}"),
                                last = i == rows.lastIndex,
                                avatar = { FeedAvatar(comment.author, comment.gender, comment.avatar, seed = comment.author, size = 24.dp) },
                                time = comment.createdAt?.takeIf { it > 0 }?.let { FeedDisplay.formatRelativeFeedTime(it) },
                                floor = "B${comment.floor}",
                                isOp = comment.isHost,
                                pinned = comment.isPinned,
                                likes = comment.likeCount ?: 0,
                                thread = maxOf(comment.subCommentCount ?: 0, comment.subComments.size) > 0,
                            ) {
                                CommentBodyWithMedia(comment.content, comment.createdAt ?: card.createdAt, allowShortMediaPreview, onOpenPhoto = { pressedPhoto = it })
                                DcardReplies(
                                    comment = comment,
                                    all = showsReplies || comment.floor in opened,
                                    canHide = comment.floor in opened,
                                    original = original,
                                    toggle = { opened = if (comment.floor in opened) opened - comment.floor else opened + comment.floor },
                                ) { reply ->
                                    CommentRow(
                                        who = person(reply.author, reply.isHost, reply.authorKey),
                                        peek = view.peek("${comment.floor}-${reply.subFloor}"),
                                        reply = true,
                                        avatar = { FeedAvatar(reply.author, reply.gender, reply.avatar, seed = reply.author, size = 22.dp) },
                                        time = reply.createdAt?.takeIf { it > 0 }?.let { FeedDisplay.formatRelativeFeedTime(it) },
                                        floor = "B${comment.floor}-${reply.subFloor}",
                                        isOp = reply.isHost,
                                        likes = reply.likeCount ?: 0,
                                    ) {
                                        CommentBodyWithMedia(
                                            reply.content,
                                            reply.createdAt ?: comment.createdAt ?: card.createdAt,
                                            allowShortMediaPreview,
                                            onOpenPhoto = { pressedPhoto = it },
                                        )
                                    }
                                }
                            }
                        }
                    }
                }
                ShowAllComments(filtered.size, rows.size) { view.showAll = true }
            }
        }
    }
}

private val DCARD_SORTS = linkedMapOf(
    "dcard" to "Dcard default",
    "oldest" to "Oldest (B1…)",
    "newest" to "Newest",
    "likes" to "Most liked",
)

@Composable
private fun DcardReplies(
    comment: DcardComment,
    all: Boolean,
    canHide: Boolean,
    original: String?,
    toggle: () -> Unit,
    row: @Composable (DcardSubComment) -> Unit,
) {
    val replies = comment.subComments
    val total = maxOf(comment.subCommentCount ?: 0, replies.size)
    if (total == 0) return
    val uriHandler = LocalUriHandler.current
    val shown = if (all) replies else replies.take(REPLIES_SHOWN_FIRST)
    fun replies(n: Int) = if (n == 1) "reply" else "replies"
    Column(Modifier.padding(top = 7.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
        for (reply in shown) key(reply.subFloor) { row(reply) }
        if (shown.size < replies.size) {
            QuietLink("View ${total - shown.size} more ${replies(total - shown.size)}", onClick = toggle)
        } else {
            if (canHide && replies.size > REPLIES_SHOWN_FIRST) QuietLink("Hide replies", onClick = toggle)
            if (total > replies.size && original != null) {
                val label = if (replies.isEmpty()) "$total ${replies(total)} on Dcard ↗" else "View all $total replies on Dcard ↗"
                QuietLink(label) { runCatching { uriHandler.openUri(original) } }
            }
        }
    }
}

/** What's picked in a post's comments, apart from its filter and order. */
@Stable
private class CommentsView {
    class Person(val key: String, val name: String)

    var searching by mutableStateOf(false)
    var query by mutableStateOf("")
    var highlighted by mutableStateOf<Person?>(null)
    var onlyBy by mutableStateOf<Person?>(null)
    var showAll by mutableStateOf(false)
    private var peeked by mutableStateOf<Set<String>>(emptySet())

    fun peek(id: String): Peek = Peek(id in peeked) { peeked = if (id in peeked) peeked - id else peeked + id }

    /** Someone who's blocked, or no longer, starts over: not picked, and none of their comments opened. */
    fun forget(isThem: (String) -> Boolean, comments: List<String>) {
        if (highlighted?.let { isThem(it.key) } == true) highlighted = null
        if (onlyBy?.let { isThem(it.key) } == true) onlyBy = null
        peeked = peeked - comments.toSet()
    }

    /** `key` is null for a name many people share, as a school's: it can't be picked. */
    fun person(name: String, key: String?, blocked: Boolean, canBlock: Boolean, setBlocked: (Boolean) -> Unit): CommentPerson = CommentPerson(
        name = name,
        blocked = blocked,
        canBlock = canBlock,
        canPick = key != null && !blocked,
        highlighted = key != null && !blocked && highlighted?.key == key,
        only = key != null && onlyBy?.key == key,
        highlight = { if (key != null) highlighted = Person(key, name.trim()).takeIf { highlighted?.key != key } },
        showOnly = { if (key != null) onlyBy = Person(key, name.trim()).takeIf { onlyBy?.key != key } },
        setBlocked = setBlocked,
    )
}

private class Peek(val open: Boolean, val toggle: () -> Unit)

private class CommentPerson(
    val name: String,
    val blocked: Boolean,
    val canBlock: Boolean,
    val canPick: Boolean,
    val highlighted: Boolean,
    val only: Boolean,
    val highlight: () -> Unit,
    val showOnly: () -> Unit,
    val setBlocked: (Boolean) -> Unit,
)

/** Adds a name to the space's muted authors, or takes it out, and says so. */
private suspend fun AppModel.setFeedAuthorBlocked(vaultId: String, name: String, authorKey: String?, block: Boolean) {
    val fresh = vault(vaultId) ?: return
    val chat = fresh.chat ?: VaultChatSettings()
    val feed = chat.feed ?: SpaceFeedSettings(enabled = true)
    val names = FeedComments.withBlocked(feed.mutedAuthors, name, authorKey, block).ifEmpty { null }
    try {
        VaultEncryption(this).save(fresh, VaultChanges(chat = chat.copy(feed = feed.copy(enabled = true, mutedAuthors = names)).normalized()))
        say("${if (block) "Blocked" else "Unblocked"} ${name.trim()}")
    } catch (e: CancellationException) {
        throw e
    } catch (_: Exception) {
        say("Couldn't update blocked authors.")
    }
}

/** A post's comment summary: the one made before, here or in the list, or a new one. */
@Stable
private class CommentSummaryState(
    val allowed: Boolean,
    val summary: PttCommentsSummaryResponse?,
    val running: Boolean,
    val error: String?,
    val run: (force: Boolean) -> Unit,
    val forget: () -> Unit,
)

/** `loaded` is how many comments there are to summarize, 0 while they load. */
@Composable
private fun rememberCommentSummary(
    card: Card,
    vault: Vault?,
    loaded: Int,
    ask: suspend (force: Boolean) -> PttCommentsSummaryResponse,
): CommentSummaryState {
    val model = LocalModel.current
    val scope = rememberCoroutineScope()
    val allowed = vault != null && !model.viewOnly && model.mayUseFeedAi(vault.id) &&
        !card.deleted && !card.archived && !card.template && card.seq > 0L
    val prefs = rememberFeedAutoSummarizePrefs(allowed)
    val langKey = FeedCommentSummaries.langKey(vault?.chat?.feed?.summaryLang, prefs?.lang)
    val summary = model.commentSummaries.of(card.id, langKey)
    var running by remember(card.id) { mutableStateOf(false) }
    var error by remember(card.id) { mutableStateOf<String?>(null) }
    var request by remember(card.id) { mutableIntStateOf(0) }
    var askedByItself by remember(card.id) { mutableStateOf(false) }

    fun stop() {
        request++
        running = false
        error = null
    }

    fun run(force: Boolean) {
        if (!allowed || running || loaded == 0) return
        val mine = ++request
        val account = model.accountId
        askedByItself = true
        running = true
        error = null
        scope.launch {
            try {
                val res = ask(force)
                if (mine == request && model.accountId == account) model.commentSummaries.put(card, langKey, res)
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                if (mine == request && model.accountId == account) error = PttFeeds.friendlyError(e, "Could not summarize comments.")
            } finally {
                if (mine == request) running = false
            }
        }
    }

    // Another language needs another summary.
    LaunchedEffect(langKey) {
        stop()
        askedByItself = false
    }
    LaunchedEffect(allowed) {
        if (!allowed) {
            stop()
            model.commentSummaries.drop(card.id)
        }
    }
    LaunchedEffect(allowed, prefs, card.id, loaded, langKey) {
        if (!allowed || loaded == 0 || summary != null || running || askedByItself) return@LaunchedEffect
        if (FeedDigest.shouldAutoSummarizeComments(prefs?.autoSummarizeComments == true, prefs?.autoSummarizeSources, card.feed, loaded)) run(force = false)
    }
    return CommentSummaryState(allowed, summary, running, error, ::run) {
        stop()
        model.commentSummaries.drop(card.id)
    }
}

@Composable
private fun CommentSummary(state: CommentSummaryState) {
    if (!state.allowed) return
    state.error?.let { Text(it, fontSize = 12.5.sp, color = Theme.alert) }
    state.summary?.let { FeedCommentSummaryBox(it, state.running) { state.run(true) } }
}

@Composable
private fun CommentsColumn(inBubble: Boolean = false, content: @Composable ColumnScope.() -> Unit) {
    Column(
        // A press between the comments isn't a press on the bubble they're in.
        Modifier.fillMaxWidth().then(if (inBubble) Modifier.clickable(interactionSource = null, indication = null) {} else Modifier),
        verticalArrangement = Arrangement.spacedBy(6.dp),
        content = content,
    )
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun CommentsHead(total: Int, actions: @Composable () -> Unit) {
    FlowRow(
        Modifier.fillMaxWidth(),
        horizontalArrangement = Arrangement.SpaceBetween,
        verticalArrangement = Arrangement.spacedBy(6.dp),
        itemVerticalAlignment = Alignment.CenterVertically,
    ) {
        Text(
            "Comments${if (total > 0) " ($total)" else ""}",
            Modifier.padding(end = 8.dp).semantics { heading() },
            fontSize = 15.sp,
            fontWeight = FontWeight.SemiBold,
            color = Theme.text,
        )
        FlowRow(
            horizontalArrangement = Arrangement.spacedBy(4.dp),
            verticalArrangement = Arrangement.spacedBy(4.dp),
            itemVerticalAlignment = Alignment.CenterVertically,
        ) { actions() }
    }
}

@Composable
private fun CommentsMenu(name: String, value: String?, items: () -> List<FilterPickItem>) =
    PickMenuChip("$name comments", value ?: name, isSet = value != null, items = items)

@Composable
private fun CommentsAction(label: String, icon: ImageVector, enabled: Boolean, onClick: () -> Unit) {
    val color = Theme.muted.copy(alpha = if (enabled) 1f else 0.5f)
    Row(
        Modifier.heightIn(min = 30.dp).clip(RoundedCornerShape(8.dp)).clickable(enabled = enabled, role = Role.Button, onClick = onClick)
            .padding(horizontal = 9.dp, vertical = 4.dp),
        horizontalArrangement = Arrangement.spacedBy(5.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Icon(icon, null, Modifier.size(14.dp), tint = color)
        Text(label, fontSize = 13.sp, fontWeight = FontWeight.Medium, color = color)
    }
}

@Composable
private fun SearchToggle(view: CommentsView) {
    Box(
        Modifier.size(30.dp).clip(RoundedCornerShape(8.dp))
            .background(if (view.searching) Theme.accentSoft else Color.Transparent)
            .clickable(role = Role.Button) {
                if (view.searching) view.query = ""
                view.searching = !view.searching
            },
        contentAlignment = Alignment.Center,
    ) {
        Icon(Icons.Outlined.Search, "Search comments", Modifier.size(16.dp), tint = if (view.searching) Theme.accent else Theme.muted)
    }
}

/** Whose comments alone show, and the search field, under the head. */
@Composable
private fun CommentsSearch(view: CommentsView, hint: String) {
    view.onlyBy?.let { person ->
        Text(
            "Author: ${person.name} ×",
            Modifier.clip(RoundedCornerShape(50)).background(Theme.accentSoft)
                .clickable(role = Role.Button, onClickLabel = "Show all authors") { view.onlyBy = null }
                .padding(horizontal = 10.dp, vertical = 5.dp),
            fontSize = 13.sp,
            color = Theme.text,
        )
    }
    if (!view.searching) return
    val focus = remember { FocusRequester() }
    LaunchedEffect(Unit) { focus.requestFocus() }
    BasicTextField(
        value = view.query,
        onValueChange = { view.query = it.take(64) },
        singleLine = true,
        textStyle = TextStyle(color = Theme.text, fontSize = 13.5.sp),
        cursorBrush = SolidColor(Theme.accent),
        modifier = Modifier.fillMaxWidth().focusRequester(focus),
        decorationBox = { inner ->
            Box(
                Modifier.clip(RoundedCornerShape(8.dp)).background(Theme.surface).border(1.dp, Theme.line, RoundedCornerShape(8.dp))
                    .padding(horizontal = 11.dp, vertical = 8.dp),
            ) {
                if (view.query.isEmpty()) Text(hint, fontSize = 13.5.sp, color = Theme.muted)
                inner()
            }
        },
    )
}

@Composable
private fun CommentsNote(text: String) = Text(text, Modifier.padding(vertical = 4.dp), fontSize = 13.sp, color = Theme.muted)

@Composable
private fun CommentsError(text: String, retry: () -> Unit) {
    Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
        Text(text, Modifier.weight(1f, fill = false), fontSize = 13.sp, color = Theme.alert)
        QuietLink("Retry", onClick = retry)
    }
}

@Composable
private fun CommentsLoading() {
    Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
        CommentsNote("Loading comments…")
        repeat(3) {
            Row(Modifier.fillMaxWidth().padding(vertical = 7.dp), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Box(Modifier.size(24.dp).clip(CircleShape).background(Theme.sunken))
                Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(5.dp)) {
                    Box(Modifier.fillMaxWidth(0.32f).height(11.dp).clip(RoundedCornerShape(6.dp)).background(Theme.sunken))
                    Box(Modifier.fillMaxWidth(0.78f).height(12.dp).clip(RoundedCornerShape(6.dp)).background(Theme.sunken))
                }
            }
        }
    }
}

@Composable
private fun CommentsList(rows: @Composable ColumnScope.() -> Unit) {
    Column(Modifier.fillMaxWidth()) {
        HorizontalDivider(color = Theme.line)
        rows()
    }
}

@Composable
private fun ShowAllComments(total: Int, shown: Int, showAll: () -> Unit) {
    if (shown < total) QuietLink("Show all $total comments (${total - shown} more)", onClick = showAll)
}

@Composable
private fun GroupLabel(title: String, pinned: Boolean) {
    Row(
        Modifier.padding(top = 9.dp, bottom = 4.dp).semantics(mergeDescendants = true) { heading() },
        horizontalArrangement = Arrangement.spacedBy(5.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        if (pinned) Icon(Icons.Outlined.PushPin, null, Modifier.size(12.dp), tint = Theme.muted)
        Text(title, fontSize = 11.5.sp, fontWeight = FontWeight.SemiBold, color = Theme.muted)
    }
}

/** A muted word that's pressed: Show, Hide, Retry, View 3 more replies. */
@Composable
private fun QuietLink(label: String, onClick: () -> Unit) {
    Text(
        label,
        Modifier.clip(RoundedCornerShape(6.dp)).clickable(role = Role.Button, onClick = onClick).padding(horizontal = 4.dp, vertical = 4.dp),
        fontSize = 12.5.sp,
        fontWeight = FontWeight.Medium,
        color = Theme.muted,
    )
}

/** A person's initial on their color, the same as theirs in a chat. */
@Composable
private fun SenderAvatar(name: String) {
    val color = Theme.sender(name.lowercase())
    Box(
        Modifier.size(24.dp).clip(CircleShape).background(color.copy(alpha = 0.13f).compositeOver(Theme.sunken))
            .border(1.dp, color.copy(alpha = 0.2f).compositeOver(Theme.line), CircleShape),
        contentAlignment = Alignment.Center,
    ) {
        Text(FeedDisplay.feedAvatarInitial(name), fontSize = 11.sp, fontWeight = FontWeight.SemiBold, color = color)
    }
}

/** One comment, or a reply under one, with its body and whatever follows it. */
@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun CommentRow(
    who: CommentPerson,
    peek: Peek,
    avatar: @Composable () -> Unit,
    time: RelativeFeedTime?,
    isOp: Boolean,
    reply: Boolean = false,
    last: Boolean = false,
    floor: String? = null,
    up: Boolean? = null,
    pinned: Boolean = false,
    likes: Int = 0,
    thread: Boolean = false,
    body: @Composable ColumnScope.() -> Unit,
) {
    val avatarSize: Dp = if (reply) 22.dp else 24.dp
    val hidden = who.blocked && !peek.open
    val tint = when {
        hidden -> Color.Transparent
        who.highlighted -> Theme.accentSoft.copy(alpha = Theme.accentSoft.alpha * 0.58f)
        pinned -> Theme.accentSoft.copy(alpha = Theme.accentSoft.alpha * 0.22f)
        else -> Color.Transparent
    }
    val accent = Theme.accent
    val line = Theme.line
    val drawsThread = thread && !hidden
    Row(
        Modifier.fillMaxWidth()
            .drawBehind {
                // Past the comments' edges, so the words stay in line with the others'.
                val out = (if (reply) 6.dp else 10.dp).toPx()
                if (tint != Color.Transparent) {
                    drawRoundRect(tint, Offset(-out, 0f), Size(size.width + 2 * out, size.height), CornerRadius(8.dp.toPx()))
                }
                if (who.highlighted && !hidden) drawRect(accent, Offset(-out, 0f), Size((if (reply) 2.dp else 3.dp).toPx(), size.height))
                if (!last && !reply) drawLine(line, Offset(0f, size.height), Offset(size.width, size.height), 1.dp.toPx())
                if (drawsThread) {
                    val x = avatarSize.toPx() / 2
                    drawLine(line, Offset(x, (7.dp + avatarSize + 5.dp).toPx()), Offset(x, size.height - 7.dp.toPx()), 2.dp.toPx())
                }
            }
            .padding(vertical = if (reply) 0.dp else 7.dp),
        horizontalArrangement = Arrangement.spacedBy(8.dp),
        verticalAlignment = if (hidden) Alignment.CenterVertically else Alignment.Top,
    ) {
        if (hidden) {
            Box(Modifier.size(avatarSize).clip(CircleShape).background(Theme.sunken).border(1.dp, line, CircleShape), contentAlignment = Alignment.Center) {
                Icon(Icons.Outlined.VisibilityOff, null, Modifier.size(13.dp), tint = Theme.muted)
            }
            Text(
                if (reply) "This reply is blocked" else "This comment is blocked",
                Modifier.weight(1f, fill = false),
                fontSize = 13.sp,
                fontStyle = FontStyle.Italic,
                color = Theme.muted,
            )
            QuietLink("Show", peek.toggle)
            Spacer(Modifier.weight(1f))
            CommentMenu(who)
            return@Row
        }
        avatar()
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(1.dp)) {
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(4.dp), verticalAlignment = Alignment.CenterVertically) {
                FlowRow(
                    Modifier.weight(1f),
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                    itemVerticalAlignment = Alignment.CenterVertically,
                ) {
                    if (floor != null) Text(floor, fontSize = 11.sp, fontWeight = FontWeight.SemiBold, color = Theme.muted)
                    Text(
                        who.name,
                        if (who.canPick) Modifier.semantics { selected = who.highlighted }.clickable(role = Role.Button, onClick = who.highlight) else Modifier,
                        fontSize = 13.sp,
                        fontWeight = if (who.highlighted) FontWeight.SemiBold else FontWeight.Medium,
                        color = if (who.highlighted) accent else Theme.muted,
                    )
                    if (!time?.label.isNullOrEmpty()) Text(time!!.label, fontSize = 12.sp, color = Theme.muted.copy(alpha = 0.85f))
                    if (isOp) CommentPill("OP", Theme.muted, Theme.sunken, line)
                    if (pinned) CommentPill("Pinned", accent, Theme.accentSoft, accent.copy(alpha = 0.26f))
                    if (up != null) {
                        val color = when {
                            up -> if (Theme.dark) Color(0xFF4ADE80) else Color(0xFF15803D)
                            else -> if (Theme.dark) Color(0xFFF87171) else Color(0xFFB91C1C)
                        }
                        Text(
                            if (up) "↑" else "↓",
                            Modifier.semantics { contentDescription = if (up) "Upvoted" else "Downvoted" },
                            fontSize = 12.sp,
                            fontWeight = FontWeight.Bold,
                            color = color,
                        )
                    }
                    if (likes > 0) {
                        Row(horizontalArrangement = Arrangement.spacedBy(3.dp), verticalAlignment = Alignment.CenterVertically) {
                            Icon(Icons.Outlined.FavoriteBorder, "Likes", Modifier.size(11.dp), tint = Theme.muted)
                            Text(DcardParser.formatCountLabel(likes), fontSize = 12.sp, color = Theme.muted)
                        }
                    }
                }
                if (who.blocked) QuietLink("Hide", peek.toggle)
                CommentMenu(who)
            }
            body()
        }
    }
}

@Composable
private fun CommentPill(label: String, color: Color, background: Color, border: Color) {
    Text(
        label,
        Modifier.clip(RoundedCornerShape(50)).background(background).border(1.dp, border, RoundedCornerShape(50)).padding(horizontal = 5.dp),
        fontSize = 10.5.sp,
        lineHeight = 15.sp,
        fontWeight = FontWeight.Medium,
        color = color,
    )
}

@Composable
private fun CommentMenu(who: CommentPerson) {
    // Room for it is kept, so a name's row is as high without one.
    if (!who.canPick && !who.canBlock) return Spacer(Modifier.height(28.dp).width(0.dp))
    var open by remember { mutableStateOf(false) }
    Box {
        Box(
            Modifier.size(28.dp).clip(RoundedCornerShape(6.dp)).clickable(role = Role.Button) { open = true },
            contentAlignment = Alignment.Center,
        ) {
            Icon(Icons.Outlined.MoreHoriz, "Comment actions for ${who.name}", Modifier.size(16.dp), tint = Theme.muted)
        }
        DropdownMenu(open, { open = false }, containerColor = Theme.raised) {
            @Composable
            fun item(label: String, icon: ImageVector, color: Color = Theme.text, act: () -> Unit) = DropdownMenuItem(
                text = { Text(label, color = color) },
                leadingIcon = { Icon(icon, null, Modifier.size(18.dp), tint = color) },
                onClick = { open = false; act() },
            )
            if (who.canPick) {
                item(if (who.highlighted) "Clear highlight (${who.name})" else "Highlight comments by ${who.name}", Icons.Outlined.Visibility, act = who.highlight)
                item(if (who.only) "Show all authors" else "Only comments by ${who.name}", Icons.Outlined.Search, act = who.showOnly)
            }
            if (who.canBlock) {
                if (who.blocked) item("Unblock ${who.name}", Icons.Outlined.Visibility) { who.setBlocked(false) }
                else item("Block ${who.name}", Icons.Outlined.VisibilityOff, Theme.alert) { who.setBlocked(true) }
            }
        }
    }
}
