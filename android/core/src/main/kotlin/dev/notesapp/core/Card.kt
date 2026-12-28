package dev.notesapp.core

import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import java.time.ZoneId

/** Notes and todos are entries in the journal; a tag is a card too. The diary is a vault of ordinary entries. */
enum class CardType { note, todo, tag }

/** A color an entry's bubble can be tinted with, as the web app's `CARD_COLORS`. */
enum class CardColor { red, orange, yellow, green, blue, purple, pink, gray }

/** A place attached to an entry: coordinates, with an optional human-readable label. */
data class CardLocation(val lat: Double, val lng: Double, val label: String? = null) {
    val displayName: String get() = label?.trim()?.takeIf { it.isNotEmpty() } ?: String.format(java.util.Locale.US, "%.4f, %.4f", lat, lng)

    val json: JsonElement
        get() = jobj("lat" to j(lat), "lng" to j(lng), "label" to label?.trim()?.takeIf { it.isNotEmpty() }?.let(::j))

    companion object {
        fun from(e: JsonElement?): CardLocation? {
            val lat = e["lat"].double ?: return null
            val lng = e["lng"].double ?: return null
            return CardLocation(lat, lng, e["label"].str?.trim()?.takeIf { it.isNotEmpty() })
        }
    }
}

/** Live location sharing state attached alongside `location`: updates periodically until `expiresAt` or stopped. */
data class LiveLocation(
    val expiresAt: Long,
    val active: Boolean,
    val updatedAt: Long,
    val heading: Int? = null,
    val speed: Double? = null,
) {
    val json: JsonObject
        get() {
            val fields = mutableMapOf<String, JsonElement>(
                "expiresAt" to j(expiresAt),
                "active" to j(active),
                "updatedAt" to j(updatedAt),
            )
            heading?.let { fields["heading"] = j(it) }
            speed?.let { fields["speed"] = j(it) }
            return JsonObject(fields)
        }

    companion object {
        fun from(e: JsonElement?): LiveLocation? {
            val o = e as? JsonObject ?: return null
            val exp = o["expiresAt"].long ?: return null
            val active = o["active"].bool ?: return null
            val upd = o["updatedAt"].long ?: exp
            return LiveLocation(exp, active, upd, o["heading"].long?.toInt(), o["speed"].double)
        }
    }
}

/** Who wrote an entry, stored in the payload so shared vaults work like chat rooms, even offline or encrypted. */
data class CardAuthor(val id: String, val name: String, val picture: String? = null) {
    val json: JsonElement
        get() = jobj("id" to j(id), "name" to j(name), "picture" to picture?.trim()?.takeIf { it.isNotEmpty() }?.let(::j))

    companion object {
        fun from(e: JsonElement?): CardAuthor? {
            val id = e["id"].str?.takeIf { it.isNotEmpty() } ?: return null
            val name = e["name"].str ?: return null
            return CardAuthor(id, name, e["picture"].str?.trim()?.takeIf { it.isNotEmpty() })
        }
    }
}

/** An entry this entry replies to, keeping a short snapshot (and optional highlighted excerpt) in case the original is filtered out or deleted. */
data class CardReply(val id: String, val authorName: String? = null, val preview: String? = null, val quote: String? = null) {
    val json: JsonElement
        get() {
            val fields = mutableListOf<Pair<String, JsonElement>>("id" to j(id))
            authorName?.trim()?.takeIf { it.isNotEmpty() }?.let { fields.add("authorName" to j(it)) }
            preview?.trim()?.takeIf { it.isNotEmpty() }?.let { fields.add("preview" to j(it)) }
            quote?.trim()?.takeIf { it.isNotEmpty() }?.let { fields.add("quote" to j(it)) }
            return JsonObject(fields.toMap())
        }

    companion object {
        private val WHITESPACE = Regex("\\s+")

        /** Normalizes a highlighted passage for a quoted reply (single spaces, trimmed, max 240 chars). */
        fun normalizeQuote(raw: String?): String? {
            val clean = raw?.replace(WHITESPACE, " ")?.trim()
            return clean?.takeIf { it.isNotEmpty() }?.take(240)
        }

        /** Builds a reply payload from a target card and an optional quoted excerpt. */
        fun of(card: Card, quote: String? = null): CardReply {
            if (card.viewOnce) {
                return CardReply(
                    id = card.id,
                    authorName = card.author?.name?.trim()?.takeIf { it.isNotEmpty() },
                    preview = "View-once message",
                )
            }
            val cleanQuote = normalizeQuote(quote)
            return CardReply(
                id = card.id,
                authorName = card.author?.name?.trim()?.takeIf { it.isNotEmpty() },
                preview = (cleanQuote ?: card.displayTitle).take(120),
                quote = cleanQuote,
            )
        }

        fun from(e: JsonElement?): CardReply? {
            val id = e["id"].str?.takeIf { it.isNotEmpty() } ?: return null
            return CardReply(
                id,
                e["authorName"].str?.trim()?.takeIf { it.isNotEmpty() },
                e["preview"].str?.trim()?.takeIf { it.isNotEmpty() },
                e["quote"].str?.trim()?.takeIf { it.isNotEmpty() },
            )
        }
    }
}

/** A photo or video still being fetched from Telegram, keeping its shape and tiny preview in the stream. */
data class TelegramComing(
    val kind: String, // "photo" | "video"
    val look: String? = null, // "round" | "gif"
    val width: Int? = null,
    val height: Int? = null,
    val thumb: String? = null,
) {
    val json: JsonObject
        get() {
            val fields = mutableMapOf<String, JsonElement>("kind" to j(kind))
            look?.let { fields["look"] = j(it) }
            if (width != null && height != null && width > 0 && height > 0) {
                fields["width"] = j(width)
                fields["height"] = j(height)
            }
            thumb?.takeIf { it.startsWith("data:image/jpeg;base64,") }?.let { fields["thumb"] = j(it) }
            return JsonObject(fields)
        }

    companion object {
        fun from(e: JsonElement?): TelegramComing? {
            val o = e as? JsonObject ?: return null
            val kind = o["kind"].str?.takeIf { it == "photo" || it == "video" } ?: return null
            val w = o["width"].long?.toInt()?.takeIf { it > 0 }
            val h = o["height"].long?.toInt()?.takeIf { it > 0 }
            val thumb = o["thumb"].str?.takeIf { it.startsWith("data:image/jpeg;base64,") }
            return TelegramComing(kind, o["look"].str, if (w != null && h != null) w else null, if (w != null && h != null) h else null, thumb)
        }
    }
}

/** A nested reply (`B1-1`) under a Dcard comment. */
data class DcardSubComment(
    val subFloor: Int,
    val author: String,
    val content: String,
    val likeCount: Int? = null,
    val isHost: Boolean = false,
    val gender: String? = null,
    val avatar: String? = null,
    val authorKey: String? = null,
    val createdAt: Long? = null,
) {
    val json: JsonObject
        get() {
            val fields = mutableMapOf<String, JsonElement>(
                "subFloor" to j(subFloor),
                "author" to j(author),
                "content" to j(content),
            )
            likeCount?.takeIf { it > 0 }?.let { fields["likeCount"] = j(it) }
            if (isHost) fields["isHost"] = j(true)
            gender?.takeIf { it == "M" || it == "F" || it == "D" }?.let { fields["gender"] = j(it) }
            avatar?.takeIf { it.isNotEmpty() }?.let { fields["avatar"] = j(it) }
            authorKey?.takeIf { it.isNotEmpty() }?.let { fields["authorKey"] = j(it) }
            createdAt?.takeIf { it > 0L }?.let { fields["createdAt"] = j(it) }
            return JsonObject(fields)
        }

    companion object {
        fun from(e: JsonElement?): DcardSubComment? {
            val o = e as? JsonObject ?: return null
            val subFloor = o["subFloor"].long?.toInt()?.takeIf { it > 0 } ?: return null
            val content = o["content"].str?.trim()?.take(420)?.takeIf { it.isNotEmpty() } ?: return null
            val author = o["author"].str?.trim()?.take(80)?.ifEmpty { "匿名" } ?: "匿名"
            val gender = o["gender"].str?.trim()?.uppercase()?.takeIf { it == "M" || it == "F" || it == "D" }
            val avatar = DcardParser.sanitizeAvatarUrl(o["avatar"].str)
            val authorKey = o["authorKey"].str?.trim()?.take(80)?.takeIf { it.isNotEmpty() }
            val likeCount = o["likeCount"].long?.toInt()?.takeIf { it >= 0 }
            val createdAt = o["createdAt"].long?.takeIf { it > 0L }
            return DcardSubComment(
                subFloor = subFloor,
                author = author,
                content = content,
                likeCount = likeCount,
                isHost = o["isHost"].bool == true,
                gender = gender,
                avatar = avatar,
                authorKey = authorKey,
                createdAt = createdAt,
            )
        }
    }
}

/** A top-level Dcard comment (`B1`, `B2`, ...), optionally with nested subcomments (`B1-1`). */
data class DcardComment(
    val floor: Int,
    val commentId: String? = null,
    val author: String,
    val content: String,
    val likeCount: Int? = null,
    val isHost: Boolean = false,
    val isPinned: Boolean = false,
    val isPopular: Boolean = false,
    val gender: String? = null,
    val avatar: String? = null,
    val authorKey: String? = null,
    val createdAt: Long? = null,
    val subCommentCount: Int? = null,
    val subComments: List<DcardSubComment> = emptyList(),
) {
    val json: JsonObject
        get() {
            val fields = mutableMapOf<String, JsonElement>(
                "floor" to j(floor),
                "author" to j(author),
                "content" to j(content),
            )
            commentId?.takeIf { it.isNotEmpty() }?.let { fields["commentId"] = j(it) }
            likeCount?.takeIf { it > 0 }?.let { fields["likeCount"] = j(it) }
            if (isHost) fields["isHost"] = j(true)
            if (isPinned) fields["isPinned"] = j(true)
            if (isPopular) fields["isPopular"] = j(true)
            gender?.takeIf { it == "M" || it == "F" || it == "D" }?.let { fields["gender"] = j(it) }
            avatar?.takeIf { it.isNotEmpty() }?.let { fields["avatar"] = j(it) }
            authorKey?.takeIf { it.isNotEmpty() }?.let { fields["authorKey"] = j(it) }
            createdAt?.takeIf { it > 0L }?.let { fields["createdAt"] = j(it) }
            subCommentCount?.takeIf { it > 0 }?.let { fields["subCommentCount"] = j(it) }
            if (subComments.isNotEmpty()) fields["subComments"] = jarr(subComments.map { it.json })
            return JsonObject(fields)
        }

    companion object {
        fun from(e: JsonElement?): DcardComment? {
            val o = e as? JsonObject ?: return null
            val floor = o["floor"].long?.toInt()?.takeIf { it > 0 } ?: return null
            val content = o["content"].str?.trim()?.take(420)?.takeIf { it.isNotEmpty() } ?: return null
            val author = o["author"].str?.trim()?.take(80)?.ifEmpty { "匿名" } ?: "匿名"
            val gender = o["gender"].str?.trim()?.uppercase()?.takeIf { it == "M" || it == "F" || it == "D" }
            val avatar = DcardParser.sanitizeAvatarUrl(o["avatar"].str)
            val authorKey = o["authorKey"].str?.trim()?.take(80)?.takeIf { it.isNotEmpty() }
            val subs = o["subComments"].arr?.mapNotNull(DcardSubComment::from)?.take(15) ?: emptyList()
            val subCount = o["subCommentCount"].long?.toInt()?.takeIf { it >= 0 }
            return DcardComment(
                floor = floor,
                commentId = o["commentId"].str?.trim()?.take(64)?.takeIf { it.isNotEmpty() },
                author = author,
                content = content,
                likeCount = o["likeCount"].long?.toInt()?.takeIf { it >= 0 },
                isHost = o["isHost"].bool == true,
                isPinned = o["isPinned"].bool == true,
                isPopular = o["isPopular"].bool == true,
                gender = gender,
                avatar = avatar,
                authorKey = authorKey,
                createdAt = o["createdAt"].long?.takeIf { it > 0L },
                subCommentCount = subCount,
                subComments = subs,
            )
        }
    }
}

/** A quoted Dcard post embedded or linked inside a Dcard post. */
data class DcardQuotedPost(
    val postId: String,
    val url: String,
    val title: String,
    val excerpt: String? = null,
    val forum: String? = null,
    val forumName: String? = null,
    val author: String? = null,
    val gender: String? = null,
    val avatar: String? = null,
    val likeCount: Int? = null,
    val commentCount: Int? = null,
) {
    val json: JsonObject
        get() {
            val fields = mutableMapOf<String, JsonElement>(
                "postId" to j(postId),
                "url" to j(url),
                "title" to j(title),
            )
            excerpt?.takeIf { it.isNotEmpty() }?.let { fields["excerpt"] = j(it) }
            forum?.takeIf { it.isNotEmpty() }?.let { fields["forum"] = j(it) }
            forumName?.takeIf { it.isNotEmpty() }?.let { fields["forumName"] = j(it) }
            author?.takeIf { it.isNotEmpty() }?.let { fields["author"] = j(it) }
            gender?.takeIf { it == "M" || it == "F" || it == "D" }?.let { fields["gender"] = j(it) }
            avatar?.takeIf { it.isNotEmpty() }?.let { fields["avatar"] = j(it) }
            likeCount?.takeIf { it >= 0 }?.let { fields["likeCount"] = j(it) }
            commentCount?.takeIf { it >= 0 }?.let { fields["commentCount"] = j(it) }
            return JsonObject(fields)
        }

    companion object {
        fun from(e: JsonElement?): DcardQuotedPost? {
            val o = e as? JsonObject ?: return null
            val postId = o["postId"].str?.trim()?.takeIf { it.isNotEmpty() } ?: return null
            val url = PttFeeds.safeHttpUrl(o["url"].str) ?: return null
            val title = o["title"].str?.trim()?.take(200)?.takeIf { it.isNotEmpty() } ?: return null
            return DcardQuotedPost(
                postId = postId,
                url = url,
                title = title,
                excerpt = o["excerpt"].str?.trim()?.take(240)?.takeIf { it.isNotEmpty() },
                forum = o["forum"].str?.trim()?.take(64)?.takeIf { it.isNotEmpty() },
                forumName = o["forumName"].str?.trim()?.take(64)?.takeIf { it.isNotEmpty() },
                author = o["author"].str?.trim()?.take(80)?.takeIf { it.isNotEmpty() },
                gender = o["gender"].str?.trim()?.uppercase()?.takeIf { it == "M" || it == "F" || it == "D" },
                avatar = DcardParser.sanitizeAvatarUrl(o["avatar"].str),
                likeCount = o["likeCount"].long?.toInt()?.takeIf { it >= 0 },
                commentCount = o["commentCount"].long?.toInt()?.takeIf { it >= 0 },
            )
        }
    }
}

/** Origin metadata stored on entries imported from a connected RSS / PTT / Dcard / social feed. */
data class CardFeedSource(
    val platform: String,
    val source: String? = null,
    val author: String? = null,
    val url: String? = null,
    val images: List<String> = emptyList(),
    val archivedImages: List<String> = emptyList(),
    val externalId: String? = null,
    val pttBoard: String? = null,
    val pttPushLabel: String? = null,
    val pttPushScore: Int? = null,
    val pttCommentCount: Int? = null,
    val dcardForum: String? = null,
    val dcardForumName: String? = null,
    val dcardLikeCount: Int? = null,
    val dcardCommentCount: Int? = null,
    val dcardCollectionCount: Int? = null,
    val dcardImpressions: Long? = null,
    val dcardImpressionLabel: String? = null,
    val dcardAuthorGender: String? = null,
    val dcardAuthorAvatar: String? = null,
    val dcardTopics: List<String> = emptyList(),
    val dcardQuotedPosts: List<DcardQuotedPost> = emptyList(),
    val dcardComments: List<DcardComment> = emptyList(),
    /** When the server brought it into the space: posts don't arrive in the order they were published. */
    val importedAt: Long? = null,
) {
    val isPttArticle: Boolean get() = PttFeeds.isValidArticleUrl(url)
    val isDcardArticle: Boolean get() = platform.equals("dcard", ignoreCase = true) || DcardParser.parsePostUrl(url) != null
    val platformLabel: String get() = PttFeeds.platformLabel(platform)

    val json: JsonObject
        get() {
            val fields = mutableMapOf<String, JsonElement>("platform" to j(platform))
            source?.takeIf { it.isNotEmpty() }?.let { fields["source"] = j(it) }
            author?.takeIf { it.isNotEmpty() }?.let { fields["author"] = j(it) }
            url?.takeIf { it.isNotEmpty() }?.let { fields["url"] = j(it) }
            if (images.isNotEmpty()) fields["images"] = jstrings(images)
            if (archivedImages.isNotEmpty()) fields["archivedImages"] = jstrings(archivedImages)
            externalId?.takeIf { it.isNotEmpty() }?.let { fields["externalId"] = j(it) }
            importedAt?.let { fields["importedAt"] = j(it) }
            pttBoard?.takeIf { it.isNotEmpty() }?.let { fields["pttBoard"] = j(it) }
            pttPushLabel?.takeIf { it.isNotEmpty() }?.let { fields["pttPushLabel"] = j(it) }
            pttPushScore?.let { fields["pttPushScore"] = j(it) }
            pttCommentCount?.let { fields["pttCommentCount"] = j(it) }
            dcardForum?.takeIf { it.isNotEmpty() }?.let { fields["dcardForum"] = j(it) }
            dcardForumName?.takeIf { it.isNotEmpty() }?.let { fields["dcardForumName"] = j(it) }
            dcardLikeCount?.let { fields["dcardLikeCount"] = j(it) }
            dcardCommentCount?.let { fields["dcardCommentCount"] = j(it) }
            dcardCollectionCount?.let { fields["dcardCollectionCount"] = j(it) }
            dcardImpressions?.let { fields["dcardImpressions"] = j(it) }
            dcardImpressionLabel?.takeIf { it.isNotEmpty() }?.let { fields["dcardImpressionLabel"] = j(it) }
            dcardAuthorGender?.takeIf { it == "M" || it == "F" || it == "D" }?.let { fields["dcardAuthorGender"] = j(it) }
            dcardAuthorAvatar?.takeIf { it.isNotEmpty() }?.let { fields["dcardAuthorAvatar"] = j(it) }
            if (dcardTopics.isNotEmpty()) fields["dcardTopics"] = jstrings(dcardTopics)
            if (dcardQuotedPosts.isNotEmpty()) fields["dcardQuotedPosts"] = jarr(dcardQuotedPosts.map { it.json })
            if (dcardComments.isNotEmpty()) fields["dcardComments"] = jarr(dcardComments.map { it.json })
            return JsonObject(fields)
        }

    companion object {
        fun from(e: JsonElement?): CardFeedSource? {
            val o = e as? JsonObject ?: return null
            val platform = o["platform"].str?.trim()?.takeIf { it.isNotEmpty() } ?: return null
            val imgs = o["images"].arr?.mapNotNull { PttFeeds.safeHttpUrl(it.str) }?.take(12) ?: emptyList()
            val archived = o["archivedImages"].arr?.mapNotNull { PttFeeds.safeHttpUrl(it.str) }?.take(60) ?: emptyList()
            val topics = o["dcardTopics"].arr?.mapNotNull { it.str?.trim()?.take(30)?.takeIf { s -> s.isNotEmpty() } }?.distinct()?.take(8) ?: emptyList()
            val quoted = o["dcardQuotedPosts"].arr?.mapNotNull(DcardQuotedPost::from)?.take(3) ?: emptyList()
            val rawComments = o["dcardComments"].arr?.mapNotNull(DcardComment::from)?.take(50) ?: emptyList()
            // Cap total nested subcomments across the post to 120 matching Web.
            var remainingSubs = 120
            val comments = rawComments.map { c ->
                if (c.subComments.isEmpty()) c
                else if (remainingSubs <= 0) c.copy(subComments = emptyList())
                else {
                    val kept = c.subComments.take(remainingSubs)
                    remainingSubs -= kept.size
                    if (kept.size == c.subComments.size) c else c.copy(subComments = kept)
                }
            }
            val gender = o["dcardAuthorGender"].str?.trim()?.uppercase()?.takeIf { it == "M" || it == "F" || it == "D" }
            return CardFeedSource(
                platform = platform,
                source = o["source"].str?.trim()?.takeIf { it.isNotEmpty() },
                author = o["author"].str?.trim()?.takeIf { it.isNotEmpty() },
                url = o["url"].str?.trim()?.takeIf { it.isNotEmpty() },
                images = imgs,
                archivedImages = archived,
                externalId = o["externalId"].str?.trim()?.takeIf { it.isNotEmpty() },
                pttBoard = o["pttBoard"].str?.trim()?.takeIf { it.isNotEmpty() },
                pttPushLabel = o["pttPushLabel"].str?.trim()?.takeIf { it.isNotEmpty() },
                pttPushScore = o["pttPushScore"].long?.toInt(),
                pttCommentCount = o["pttCommentCount"].long?.toInt(),
                dcardForum = o["dcardForum"].str?.trim()?.takeIf { it.isNotEmpty() },
                dcardForumName = o["dcardForumName"].str?.trim()?.takeIf { it.isNotEmpty() },
                dcardLikeCount = o["dcardLikeCount"].long?.toInt()?.takeIf { it >= 0 },
                dcardCommentCount = o["dcardCommentCount"].long?.toInt()?.takeIf { it >= 0 },
                dcardCollectionCount = o["dcardCollectionCount"].long?.toInt()?.takeIf { it >= 0 },
                dcardImpressions = o["dcardImpressions"].long?.takeIf { it >= 0L },
                dcardImpressionLabel = o["dcardImpressionLabel"].str?.trim()?.take(60)?.takeIf { it.isNotEmpty() },
                dcardAuthorGender = gender,
                dcardAuthorAvatar = DcardParser.sanitizeAvatarUrl(o["dcardAuthorAvatar"].str),
                dcardTopics = topics,
                dcardQuotedPosts = quoted,
                dcardComments = comments,
                importedAt = o["importedAt"].long?.takeIf { it > 0L },
            )
        }
    }
}

/** Which Telegram chat and message an entry came from or was sent as. */
data class TelegramSource(
    val chat: String,
    val id: Long,
    val coming: TelegramComing? = null,
) {
    val json: JsonObject
        get() {
            val fields = mutableMapOf<String, JsonElement>("chat" to j(chat), "id" to j(id))
            coming?.let { fields["coming"] = it.json }
            return JsonObject(fields)
        }

    companion object {
        fun from(e: JsonElement?): TelegramSource? {
            val o = e as? JsonObject ?: return null
            val chat = o["chat"].str?.takeIf { it.isNotEmpty() } ?: return null
            val id = o["id"].long ?: return null
            return TelegramSource(chat, id, TelegramComing.from(o["coming"]))
        }
    }
}

/** How a todo comes back: every N days, weeks, months or years, or every weekday. */
data class Repeat(val unit: Unit, val every: Int) {
    enum class Unit { day, week, month, year, weekday }

    val json: JsonElement get() = jobj("unit" to j(unit.name), "every" to j(every))

    companion object {
        fun from(e: JsonElement?): Repeat? {
            val unit = e["unit"].str?.let { u -> Unit.entries.firstOrNull { it.name == u } } ?: return null
            return Repeat(unit, maxOf(1, (e["every"].long ?: 1).toInt()))
        }
    }
}

/**
 * A decoded card. Its payload stays raw JSON, so fields written by a newer app aren't lost when this one saves.
 * Changes return a new card.
 */
data class Card(
    val id: String,
    val vaultId: String,
    val updatedAt: Long,
    val deleted: Boolean,
    val seq: Long,
    val payload: JsonObject,
    /** A stand-in for a card in an encrypted vault this device can't read yet. It must never be saved. */
    val sealed: Boolean = false,
) {
    fun with(key: String, value: JsonElement?) = copy(payload = payload.with(key, value))
    private fun flag(key: String) = payload[key].bool == true
    /** A flag most cards leave out: false removes it, as the web app does. */
    private fun withFlag(key: String, on: Boolean) = with(key, if (on) j(true) else null)

    val type: CardType get() = payload["type"].str?.let { t -> CardType.entries.firstOrNull { it.name == t } } ?: CardType.note
    val isEntry get() = type != CardType.tag
    val title: String get() = payload["title"].str ?: ""
    fun withTitle(t: String) = with("title", j(t))
    val content: JsonElement get() = payload["content"] ?: Doc.empty
    fun withContent(c: JsonElement) = with("content", c)
    /** IDs of tag cards. */
    val tags: List<String> get() = payload["tags"].arr?.mapNotNull { it.str } ?: emptyList()
    fun withTags(t: List<String>) = with("tags", jstrings(t))
    val createdAt: Long get() = payload["createdAt"].long ?: updatedAt

    val archived get() = flag("archived")
    fun withArchived(on: Boolean) = withFlag("archived", on)
    val template get() = flag("template")
    val viewOnly get() = flag("viewOnly")
    fun withViewOnly(on: Boolean) = withFlag("viewOnly", on)
    val color: CardColor? get() = payload["color"].str?.let { c -> CardColor.entries.firstOrNull { it.name == c } }
    fun withColor(c: CardColor?) = with("color", j(c?.name))
    val position: Double? get() = payload["position"].double
    fun withPosition(p: Double?) = with("position", j(p))

    /** Its pages after the first, as kept, blank ones included; a card from before kept at most one, its `back`. */
    val morePages: List<JsonElement>
        get() {
            if (type == CardType.tag) return emptyList()
            payload["pages"].arr?.let { pages -> return pages.filter(Doc::isDoc) }
            val back = payload["back"]
            return if (back != null && Doc.isDoc(back)) listOf(back) else emptyList()
        }

    /** Its pages after the first, set: blank ones at the end go, and an old `back` is cleared. */
    fun withMorePages(pages: List<JsonElement>): Card {
        val kept = pages.dropLastWhile(Doc::isBlank)
        var c = with("pages", if (kept.isEmpty()) JsonNull else jarr(kept))
        if (payload["back"] != null && !payload["back"].isNull) c = c.with("back", JsonNull)
        return c
    }

    /** Every page with something on it after the first: what turning it over shows. */
    val turnPages: List<JsonElement> get() = morePages.filterNot(Doc::isBlank)

    /** Emoji reactions, each with the accounts that put it on. */
    val reactions: Map<String, List<String>>
        get() = payload["reactions"].obj?.mapNotNull { (k, v) -> v.arr?.mapNotNull { it.str }?.takeIf { it.isNotEmpty() }?.let { k to it } }?.toMap() ?: emptyMap()

    fun withReactions(r: Map<String, List<String>>): Card {
        val kept = r.filterValues { it.isNotEmpty() }
        return with("reactions", if (kept.isEmpty()) JsonNull else JsonObject(kept.mapValues { jstrings(it.value) }))
    }

    /** Puts this account's emoji on, or takes it off if it was there. */
    fun toggleReaction(emoji: String, me: String): Card {
        val r = reactions.toMutableMap()
        val by = r[emoji].orEmpty().toMutableList()
        if (!by.remove(me)) by.add(me)
        r[emoji] = by
        return withReactions(r)
    }

    /** Optional current location attached to the entry. */
    val location: CardLocation? get() = CardLocation.from(payload["location"])
    fun withLocation(loc: CardLocation?) = with("location", loc?.json ?: JsonNull)

    /** Live location sharing state paired with `location`. */
    val liveLocation: LiveLocation? get() = LiveLocation.from(payload["liveLocation"])
    fun withLiveLocation(live: LiveLocation?) = with("liveLocation", live?.json ?: JsonNull)

    /** Sent without notification sound / push alert ("Send without sound"). */
    val silent: Boolean get() = flag("silent")
    fun withSilent(on: Boolean) = withFlag("silent", on)

    /** Epoch ms when this disappearing entry automatically deletes itself. */
    val expiresAt: Long? get() = payload["expiresAt"].long?.takeIf { it > 0L }
    fun withExpiresAt(at: Long?) = with("expiresAt", at?.let(::j) ?: JsonNull)

    /** View-once entry: sealed until opened, hidden from Photos/search/notifications. */
    val viewOnce: Boolean get() = flag("viewOnce")
    fun withViewOnce(on: Boolean) = withFlag("viewOnce", on)

    fun isActiveLiveLocation(now: Long = System.currentTimeMillis()): Boolean =
        location != null && liveLocation?.let { it.active && it.expiresAt > now } == true

    /** Earliest expiry deadline between per-entry `expiresAt` and space-level `autoDeleteSeconds`. */
    fun effectiveExpiresAt(chat: VaultChatSettings? = null): Long? {
        val cardExp = expiresAt
        val autoSec = chat?.autoDeleteSeconds ?: 0
        val spaceExp = if (autoSec > 0 && type != CardType.tag && pinnedAt == null && !archived && !template && !isService) {
            createdAt + autoSec * 1000L
        } else null
        return when {
            cardExp != null && spaceExp != null -> minOf(cardExp, spaceExp)
            else -> cardExp ?: spaceExp
        }
    }

    fun isExpired(chat: VaultChatSettings? = null, now: Long = System.currentTimeMillis()): Boolean {
        val exp = effectiveExpiresAt(chat) ?: return false
        return exp <= now
    }

    /** Who wrote the entry, for shared vaults acting as chat rooms. */
    val author: CardAuthor? get() = CardAuthor.from(payload["author"])

    /** Translation generated at send time ("Translate on send") while keeping original text intact. */
    val sentTranslation: SentTranslation? get() = SentTranslation.from(payload["sentTranslation"])
    fun withSentTranslation(tr: SentTranslation?) = with("sentTranslation", tr?.json ?: JsonNull)

    /** Entry this one replies to, rendered as a quoted header inside the bubble. */
    val replyTo: CardReply? get() = CardReply.from(payload["replyTo"])

    /** Epoch ms when pinned inside its vault, shown in the pinned banner at the top of the vault. */
    val pinnedAt: Long? get() = payload["pinnedAt"].long
    fun withPinnedAt(at: Long?) = with("pinnedAt", at?.let(::j))

    /** Pure media entry kind (`"photo"`, `"video"`, `"audio"`, `"file"`), or null for regular notes/todos. */
    val media: String? get() = payload["media"].str

    /** Shared batch ID grouping pure photo/video entries sent together into one stream collage. */
    val batch: String? get() = payload["batch"].str

    /** Set on a stack only: the entries grouped in it, in order. */
    val stack: List<String>? get() = payload["stack"].arr?.mapNotNull { it.str }
    fun withStack(s: List<String>?) = with("stack", s?.let(::jstrings))
    val isStack get() = type == CardType.note && stack != null

    // Todos
    val isDone get() = payload["status"].str == "done"
    val due: String? get() = payload["due"].str
    fun withDue(d: String?) = with("due", j(d))
    val dueTime: String? get() = payload["dueTime"].str
    fun withDueTime(t: String?) = with("dueTime", j(t))
    val start: String? get() = payload["start"].str
    fun withStart(s: String?) = with("start", j(s))
    val repeat: Repeat? get() = Repeat.from(payload["repeat"])
    fun withRepeat(r: Repeat?) = with("repeat", r?.json ?: JsonNull)
    val waiting get() = flag("waiting")
    fun withWaiting(on: Boolean) = withFlag("waiting", on)
    val completedAt: Long? get() = payload["completedAt"].long

    // Tags
    val pinned get() = flag("pinned")
    val members: List<String>? get() = payload["members"].arr?.mapNotNull { it.str }
    val isGroup get() = type == CardType.tag && members != null
    val choosesOne get() = payload["choice"].str == "one"
    val ordered get() = flag("ordered")
    val keptToVault get() = payload["scope"].str == "vault"

    /** Service line kind ("pinned", "created", "added", "joined", "left", "removed", "renamed", or "info" for boolean `true`). */
    val service: String?
        get() {
            val s = payload["service"] ?: return null
            s.str?.takeIf { it.isNotEmpty() }?.let { return it }
            return if (s.bool == true) "info" else null
        }
    val isService: Boolean get() = type == CardType.note && service != null
    val forwardedFrom: String? get() = payload["forwardedFrom"].str?.takeIf { it.isNotBlank() }
    val editedAt: Long? get() = payload["editedAt"].long?.takeIf { it > 0L }
    val telegram: TelegramSource? get() = TelegramSource.from(payload["telegram"])
    fun withTelegram(source: TelegramSource?) = with("telegram", source?.json)
    /** Social / RSS / Taiwan PTT feed attribution when imported into a Feed-Linked Space. */
    val feed: CardFeedSource? get() = CardFeedSource.from(payload["feed"])
    /** `feed?.importedAt`, without reading the rest of the post's source. */
    val feedImportedAt: Long? get() = (payload["feed"] as? JsonObject)?.get("importedAt").long?.takeIf { it > 0L }

    /** When the post was last brought in or refreshed from its source, else when the entry last changed. */
    val feedSyncedAt: Long
        get() = (payload["feed"] as? JsonObject)?.let { maxOf(it["dcardDetailSyncedAt"].long ?: 0L, it["syncedAt"].long ?: 0L) }
            ?.takeIf { it > 0L } ?: updatedAt
    /** Structured voice/video/group call record shared by live app calls and Telegram calls. */
    val call: CallInfo? get() = if (type == CardType.note) Calls.normalizeCallInfo(payload["call"]) else null
    fun withCall(info: CallInfo?) = with("call", info?.json)

    /** The title, or for a card without one, its first line of text; a pure media entry names itself; a stack is Stack. */
    val displayTitle: String
        get() {
            if (viewOnce) {
                return when (media) {
                    "photo" -> "View-once photo"
                    "video" -> "View-once video"
                    else -> "View-once message"
                }
            }
            if (type == CardType.note && service == "pinned") {
                return SpaceEvents.pinLine(author?.name ?: "Someone", replyTo?.preview)
            }
            call?.let { return Calls.callPresentation(it, outgoing = false, callerName = author?.name).title }
            title.trim().takeIf { it.isNotEmpty() }?.let { return it }
            Doc.firstLine(content).takeIf { it.isNotEmpty() }?.let { return it }
            if (isStack) return "Stack"
            val kind = if (type == CardType.note) media ?: MediaEntry.mediaKind(this) else null
            if (kind != null) {
                if (kind == "photo" || kind == "video") {
                    val look = Doc.mediaLook(content)
                    if (look == "sticker") return "Sticker"
                    if (look == "round") return "Video message"
                    if (look == "gif") return "GIF"
                }
                if (kind == "photo") return "Photo"
                if (kind == "audio") return "Voice message"
                val file = Doc.files(content).firstOrNull()
                if (file != null && file.name.isNotBlank() && file.name != "Untitled") return file.name
                return if (kind == "video") "Video" else "File"
            }
            return "Untitled"
        }

    /** A note or todo the user opened but never wrote anything in. A photo, file, location, service event, or call counts as something. */
    val isBlank: Boolean get() =
        type != CardType.tag && !isStack && !isService && call == null && telegram?.coming == null &&
            location == null && title.isBlank() && tags.isEmpty() && Doc.isBlank(content)
}

/**
 * A card as it is now. The diary used to be its own type, one card per day; now it's a vault of ordinary entries,
 * so a diary card saved back then reads as a note written on its day (at the end of it, if started on another day).
 */
fun modernPayload(payload: JsonObject, zone: ZoneId = ZoneId.systemDefault()): JsonObject {
    if (payload["type"].str != "diary") return payload
    var out = payload.with("type", j("note"))
    val date = out["date"].str
    out = out.with("date", null)
    if (date == null) return out
    val created = out["createdAt"].long
    if (created != null && DateKey.ofMillis(created, zone) == date) return out
    val day = DateKey.parse(date) ?: return out
    val end = day.plusDays(1).atStartOfDay(zone).toInstant().toEpochMilli() - 1
    return out.with("createdAt", j(end))
}
