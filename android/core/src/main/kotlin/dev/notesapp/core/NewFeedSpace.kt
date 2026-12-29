package dev.notesapp.core

/** What the new space page's feed side has picked and typed, as the web's `BuildFeedSpaceInput`. */
data class FeedSpaceChoice(
    val source: String,
    val pttBoards: List<String> = emptyList(),
    val pttTyped: String = "",
    val dcardBoards: List<String> = emptyList(),
    val dcardTyped: String = "",
    val url: String = "",
    val subreddit: String = "",
    val name: String = "",
) {
    val preset: FeedSourcePreset get() = PttFeeds.FEED_SOURCE_CATALOG.firstOrNull { it.id == source } ?: PttFeeds.FEED_SOURCE_CATALOG.first()

    /** Whether making it ends with a token to copy into the browser extension or a script. */
    val givesToken: Boolean get() = preset.mode == "push" || (preset.mode == "dcard" && url.isBlank())

    /** The name offered while none has been typed. */
    val suggestedName: String
        get() = when (preset.mode) {
            "ptt" -> PttFeeds.boardChoice(pttBoards, pttTyped).first.singleOrNull()?.let { "PTT $it" } ?: preset.defaultSpaceName
            "dcard" -> DcardParser.boardChoice(dcardBoards, dcardTyped).first.singleOrNull()?.let(::dcardTitle) ?: preset.defaultSpaceName
            else -> PttFeeds.suggestFeedSpaceName(source, url = url, subreddit = subreddit)
        }
}

private fun dcardTitle(alias: String) = "Dcard ${DcardParser.forumDisplayName(alias, null)}"

/** One source to add to the space once it's made. */
data class NewFeedSource(val kind: String, val platform: String?, val pttBoard: String? = null, val url: String? = null, val title: String? = null)

/** A space for feeds as it's to be made, as the web's `buildFeedSpacePayload`. */
data class NewFeedSpace(val name: String, val sources: List<NewFeedSource>, val dcardBoards: List<String> = emptyList()) {
    /** Why what was picked can't be made, in words to show. */
    class Problem(message: String) : Exception(message)

    companion object {
        /** Untouched posts go after this long, unless it's changed in the space's settings. */
        const val RETENTION_DAYS = 14
        const val MAX_PTT_BOARDS = 12

        /** @throws Problem */
        fun of(choice: FeedSpaceChoice): NewFeedSpace {
            val preset = choice.preset
            val named = choice.name.trim().take(80)
            val name = named.ifEmpty { choice.suggestedName }
            return when (preset.mode) {
                "ptt" -> {
                    val (boards, invalid) = PttFeeds.boardChoice(choice.pttBoards, choice.pttTyped)
                    if (invalid != null) throw Problem("“$invalid” isn't a valid PTT board name (e.g. Gossiping, Stock, Soft_Job).")
                    if (boards.size > MAX_PTT_BOARDS) throw Problem("Pick up to $MAX_PTT_BOARDS PTT boards at once (you can add more later in Space Settings).")
                    if (boards.isEmpty()) throw Problem("Pick at least one PTT board above or enter a board name (e.g. Gossiping, Stock, Soft_Job).")
                    NewFeedSpace(name, boards.map { NewFeedSource("rss", "ptt", pttBoard = it) })
                }
                "dcard" -> {
                    val (boards, invalid) = DcardParser.boardChoice(choice.dcardBoards, choice.dcardTyped)
                    if (invalid != null) throw Problem("“$invalid” isn't a valid Dcard forum alias or URL (e.g. tech_job, stock, 科技業).")
                    if (boards.size > DcardParser.MAX_BOARDS) throw Problem("Pick up to ${DcardParser.MAX_BOARDS} Dcard forums for one space.")
                    val title = boards.singleOrNull()?.let(::dcardTitle)
                    val source = if (choice.url.isBlank()) {
                        NewFeedSource("push", "dcard", title = title ?: "Dcard Browser Bridge")
                    } else {
                        val url = address(choice)
                        if (DcardParser.isDirectDcardHost(url)) {
                            throw Problem("Direct www.dcard.tw URLs are blocked by Cloudflare on the server. Leave the RSSHub URL blank to create a Browser Extension Push Bridge instead, or paste your self-hosted RSSHub Dcard URL.")
                        }
                        NewFeedSource("rss", "dcard", url = url, title = title ?: "Dcard RSSHub")
                    }
                    NewFeedSpace(name, listOf(source), boards)
                }
                "reddit" -> {
                    val sub = PttFeeds.normalizeRedditSubreddit(choice.subreddit) ?: throw Problem("Enter a valid subreddit name (e.g. LocalLLaMA or r/programming).")
                    NewFeedSpace(name, listOf(NewFeedSource("rss", "reddit", url = "https://www.reddit.com/r/$sub/.rss", title = "r/$sub")))
                }
                // The server tells what kind of site it is.
                "rss" -> NewFeedSpace(name, listOf(NewFeedSource("rss", "youtube".takeIf { preset.id == it }, url = address(choice))))
                else -> NewFeedSpace(name, listOf(NewFeedSource("push", preset.platform, title = if (preset.id == "ptt-live") "PyPtt Real-Time Bridge" else "${preset.name} Push Bridge")))
            }
        }

        private fun address(choice: FeedSpaceChoice): String {
            val youtube = choice.source == "youtube"
            if (choice.url.isBlank()) {
                throw Problem(if (youtube) "Paste a YouTube channel URL, @handle, or channel feed URL." else "Paste a website, RSS, Atom, JSON Feed, or RSSHub URL.")
            }
            return PttFeeds.normalizeFeedUrl(choice.url, choice.source)
                ?: throw Problem(if (youtube) "Enter a valid YouTube channel URL or @handle (e.g. @3blue1brown)." else "Enter a valid public http(s) URL.")
        }
    }
}
