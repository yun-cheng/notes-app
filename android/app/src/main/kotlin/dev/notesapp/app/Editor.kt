package dev.notesapp.app

import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.width

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.FormatListBulleted
import androidx.compose.material.icons.outlined.Check
import androidx.compose.material.icons.outlined.CheckBox
import androidx.compose.material.icons.outlined.Checklist
import androidx.compose.material.icons.outlined.Code
import androidx.compose.material.icons.outlined.ContentCopy
import androidx.compose.material.icons.outlined.Delete
import androidx.compose.material.icons.outlined.FormatBold
import androidx.compose.material.icons.outlined.FormatItalic
import androidx.compose.material.icons.outlined.FormatListNumbered
import androidx.compose.material.icons.outlined.FormatQuote
import androidx.compose.material.icons.outlined.FormatStrikethrough
import androidx.compose.material.icons.outlined.KeyboardArrowDown
import androidx.compose.material.icons.outlined.TextFields
import androidx.compose.material.icons.outlined.Title
import androidx.compose.material.icons.outlined.VisibilityOff
import androidx.compose.material.icons.outlined.Visibility
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.input.OffsetMapping
import androidx.compose.ui.text.input.TextFieldValue
import androidx.compose.ui.text.input.TransformedText
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.text.style.TextDecoration
import dev.notesapp.core.CodeHighlight
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.foundation.combinedClickable
import androidx.annotation.VisibleForTesting
import dev.notesapp.core.Doc
import dev.notesapp.core.str
import dev.notesapp.core.jobj
import dev.notesapp.core.jarr
import dev.notesapp.core.j
import dev.notesapp.core.get
import dev.notesapp.core.arr
import dev.notesapp.core.Card
import androidx.compose.material.icons.outlined.MoreVert
import androidx.compose.foundation.layout.widthIn
import dev.notesapp.core.DocText
import dev.notesapp.core.RichText
import dev.notesapp.core.TextStyle
import kotlinx.coroutines.delay
import kotlinx.serialization.json.JsonElement

/** Colors the editor shows styles in. */
@VisibleForTesting
internal data class EditorColors(val accent: Color, val sunken: Color, val hidden: Color, val muted: Color, val cover: Color? = null)

/** Rich text as the editor shows it: marks as styles, headings large, links tinted, markers quiet. */
@VisibleForTesting
internal fun styled(rich: RichText, c: EditorColors, scale: Float): AnnotatedString = buildAnnotatedString {
    append(rich.text)
    for ((from, to, style) in rich.runs()) {
        style ?: continue
        addStyle(
            SpanStyle(
                fontWeight = if (style.bold) FontWeight.Bold else null,
                fontStyle = if (style.italic) FontStyle.Italic else null,
                fontFamily = if (style.code) Theme.mono else null,
                // Hidden words are covered, as the web draws them, unless shown from the formatting row.
                background = if (style.hidden) (c.cover ?: c.hidden) else if (style.code) c.sunken else Color.Unspecified,
                color = if (style.hidden && c.cover != null) Color.Transparent else if (style.link != null || style.card != null || style.node != null) c.accent else Color.Unspecified,
                textDecoration = listOfNotNull(if (style.strike) TextDecoration.LineThrough else null, if (style.underline || style.link != null) TextDecoration.Underline else null)
                    .takeIf { it.isNotEmpty() }?.let { TextDecoration.combine(it) },
            ),
            from, to,
        )
    }
    // Headings, checked tasks, and code fences by their markers, a line at a time. This runs on every keystroke, so a
    // line's first character (the ones DocText's headingLevel and taskMarker can start with) decides whether it is worth
    // cutting out as a substring at all; plain prose lines never allocate one.
    val text = rich.text
    var start = 0
    while (start <= text.length) {
        val nl = text.indexOf('\n', start)
        val end = if (nl < 0) text.length else nl
        if (start < end) {
            when (text[start]) {
                '#' -> DocText.headingLevel(text.substring(start, end))?.let { level ->
                    val baseSize = when (level) { 1 -> 24f; 2 -> 21f; else -> 18f }
                    addStyle(SpanStyle(fontWeight = FontWeight.Bold, fontSize = (baseSize * scale).sp), start, end)
                    // Its # marks drawn as nothing, as the web shows a heading.
                    addStyle(SpanStyle(fontSize = 1.sp, color = Color.Transparent), start, start + level)
                }
                ' ', '☐', '☑', '[' -> DocText.taskMarker(text.substring(start, end))?.let { task ->
                    if (task.checked) addStyle(SpanStyle(color = c.accent), start + task.indent * 2, start + task.indent * 2 + 1)
                }
                '`' -> if (text.startsWith("```", startIndex = start)) {
                    addStyle(SpanStyle(fontFamily = Theme.mono, color = c.muted), start, end)
                }
            }
        }
        if (nl < 0) break
        start = nl + 1
    }
}

/**
 * Visually strips leading `# ` / `## ` / `### ` heading markers so headings sit flush-left with body paragraphs
 * (no left-indent ghost width from hidden hashes or the trailing heading-sized space) while keeping an exact
 * monotonic [OffsetMapping] for `BasicTextField` cursor/selection handling.
 */
internal fun transformedHeadingText(rich: RichText, colors: EditorColors, scale: Float = 1f): TransformedText {
    val base = styled(rich, colors, scale)
    val text = base.text
    val hiddenPrefixes = mutableListOf<IntRange>()
    var start = 0
    while (start <= text.length) {
        val nl = text.indexOf('\n', start)
        val end = if (nl < 0) text.length else nl
        if (start < end && text[start] == '#') {
            DocText.headingLevel(text.substring(start, end))?.let { level ->
                // Strip `# ` / `## ` / `### ` once heading text follows so headings sit flush-left; keep the trailing
                // space on an empty heading line (`"## "`) so the cursor retains heading height before text is typed.
                val hideCount = if (end > start + level + 1) level + 1 else level
                hiddenPrefixes.add(start until (start + hideCount))
            }
        }
        if (nl < 0) break
        start = nl + 1
    }
    if (hiddenPrefixes.isEmpty()) return TransformedText(base, OffsetMapping.Identity)

    // Precompute exact bidirectional offset tables (text length is bounded by a single entry page).
    val origLen = text.length
    val origToTrans = IntArray(origLen + 1)
    val transBuilder = StringBuilder(origLen)
    var pIdx = 0
    var tPos = 0
    var i = 0
    while (i < origLen) {
        if (pIdx < hiddenPrefixes.size && i == hiddenPrefixes[pIdx].first) {
            val skipEnd = hiddenPrefixes[pIdx].last + 1
            while (i < skipEnd) {
                origToTrans[i] = tPos
                i++
            }
            pIdx++
        } else {
            origToTrans[i] = tPos
            transBuilder.append(text[i])
            tPos++
            i++
        }
    }
    origToTrans[origLen] = tPos
    val transLen = tPos
    val transToOrig = IntArray(transLen + 1)
    // Map each visual offset to the rightmost original offset that collapses to it so typing at column 0 of a
    // heading inserts immediately after `# ` / `## ` / `### `, preserving the heading prefix.
    for (o in 0..origLen) {
        transToOrig[origToTrans[o]] = o
    }

    val stripped = buildAnnotatedString {
        append(transBuilder.toString())
        for (range in base.spanStyles) {
            val s = origToTrans[range.start.coerceIn(0, origLen)]
            val e = origToTrans[range.end.coerceIn(0, origLen)]
            if (s < e) addStyle(range.item, s, e)
        }
    }
    val mapping = object : OffsetMapping {
        override fun originalToTransformed(offset: Int): Int = origToTrans[offset.coerceIn(0, origLen)]
        override fun transformedToOriginal(offset: Int): Int = transToOrig[offset.coerceIn(0, transLen)]
    }
    return TransformedText(stripped, mapping)
}

/** State of a structured TipTap `codeBlock` node inside [DocEditor]. */
internal data class CodeBlockState(
    val language: String? = null,
    val code: String = "",
)

/** A stretch of a page's text, a structured code block, or an attachment (photo/file), as the Swift app's `DocPart`. */
private data class DocPart(
    val key: Int,
    val node: JsonElement? = null,
    val codeBlock: CodeBlockState? = null,
    val blocks: List<JsonElement> = emptyList(),
)

/** Whether a page's block shows as itself rather than in the text: a photo, a video, a voice message or a file. */
private fun isAttachment(node: JsonElement) = node["type"].str in setOf("photo", "file")

private fun isCodeBlock(node: JsonElement) = node["type"].str == "codeBlock"

private fun extractCodeBlock(node: JsonElement): CodeBlockState {
    val lang = node["attrs"]["language"].str?.trim()?.takeIf { it.isNotEmpty() }
    val code = node["content"].arr.orEmpty().joinToString("") { it["text"].str.orEmpty() }
    return CodeBlockState(language = lang, code = code)
}

/** Builds a TipTap `codeBlock` JSON node, omitting `content` when empty to match ProseMirror/Web/Apple. */
internal fun codeBlockNode(language: String?, code: String): JsonObject {
    val cleanLang = language?.trim()?.takeIf { it.isNotEmpty() }
    val attrs = jobj("language" to (cleanLang?.let(::j) ?: JsonNull))
    return if (code.isEmpty()) {
        jobj("type" to j("codeBlock"), "attrs" to attrs)
    } else {
        jobj(
            "type" to j("codeBlock"),
            "attrs" to attrs,
            "content" to jarr(listOf(jobj("type" to j("text"), "text" to j(code)))),
        )
    }
}

private fun plainParagraphBlocks(text: String): List<JsonElement> {
    if (text.isEmpty()) return emptyList()
    return text.split('\n').map { line ->
        if (line.isEmpty()) jobj("type" to j("paragraph"))
        else jobj("type" to j("paragraph"), "content" to jarr(listOf(jobj("type" to j("text"), "text" to j(line)))))
    }
}

private fun RichText.sliceRange(start: Int, end: Int): RichText {
    val s = start.coerceIn(0, text.length)
    val e = end.coerceIn(s, text.length)
    return RichText(text.substring(s, e), styles.subList(s, e).toList())
}

private val CODE_FENCE_OPEN_RE = Regex("^```([A-Za-z0-9_+#.-]{0,32})\\s*$")

/** A page as stretches of text, structured code blocks, and attachments, always ending with a text stretch. */
private fun splitPage(content: JsonElement, includeAttachments: Boolean = true, first: Int = 0): List<DocPart> {
    val parts = mutableListOf<DocPart>()
    val run = mutableListOf<JsonElement>()
    var key = first
    for (block in content["content"].arr.orEmpty()) {
        when {
            isCodeBlock(block) -> {
                if (run.isNotEmpty()) { parts.add(DocPart(key++, blocks = run.toList())); run.clear() }
                parts.add(DocPart(key++, codeBlock = extractCodeBlock(block)))
            }
            includeAttachments && isAttachment(block) -> {
                if (run.isNotEmpty()) { parts.add(DocPart(key++, blocks = run.toList())); run.clear() }
                parts.add(DocPart(key++, node = block))
            }
            else -> run.add(block)
        }
    }
    parts.add(DocPart(key, blocks = run.toList()))
    return parts
}

private fun pageOf(blocks: List<JsonElement>) = jobj("type" to j("doc"), "content" to jarr(blocks.ifEmpty { listOf(jobj("type" to j("paragraph"))) }))

/**
 * Edits a card body as rich text with structured Code Block editors (language picker + syntax highlighting)
 * and inline attachments (photos, videos, voice messages, files), matching Web & Apple `DocEditor`.
 */
@Composable
fun DocEditor(
    content: JsonElement,
    editable: Boolean,
    onSave: (JsonElement) -> Unit,
    modifier: Modifier = Modifier,
    onTools: ((@Composable () -> Unit)?) -> Unit = {},
    placeholder: String = "",
    card: Card? = null,
    saveDelayMs: Long = 400L,
) {
    val includeAttachments = card != null
    if (!editable && content["content"].arr.orEmpty().none { isCodeBlock(it) || (includeAttachments && isAttachment(it)) }) {
        TextStretch(content, false, onSave, modifier, onTools, placeholder, saveDelayMs = saveDelayMs)
        return
    }
    val save by rememberUpdatedState(onSave)
    var parts by remember { mutableStateOf(splitPage(content, includeAttachments)) }
    // Each stretch's text or code block as last edited, by its key.
    val texts = remember { mutableMapOf<Int, JsonElement>() }
    val codeBlocks = remember { mutableMapOf<Int, CodeBlockState>() }
    // Silent local flush hooks so structural mutations (unwrap/remove/insert) never drop sibling <400ms edits.
    val partFlushers = remember { mutableMapOf<Int, () -> Unit>() }
    fun flushSiblings(excludeKey: Int? = null) {
        for ((k, flush) in partFlushers.toList()) {
            if (k != excludeKey) flush()
        }
    }
    var focusCodePartKey by remember { mutableStateOf<Int?>(null) }
    val emittedPages = remember { ArrayDeque<JsonElement>().apply { addLast(content) } }
    fun recordEmittedPage(doc: JsonElement) {
        if (emittedPages.lastOrNull() != doc) {
            if (emittedPages.size >= 16) emittedPages.removeFirst()
            emittedPages.addLast(doc)
        }
    }
    fun consumeEmittedPage(doc: JsonElement): Boolean {
        val idx = emittedPages.indexOf(doc)
        if (idx < 0) return false
        repeat(idx) { emittedPages.removeFirst() }
        return true
    }
    fun page(of: List<DocPart> = parts): JsonElement {
        val out = mutableListOf<JsonElement>()
        for (part in of) {
            part.node?.let { out.add(it); continue }
            if (part.codeBlock != null) {
                val cb = codeBlocks[part.key] ?: part.codeBlock
                out.add(codeBlockNode(cb.language, cb.code))
                continue
            }
            val blocks = texts[part.key]?.get("content").arr?.toList() ?: part.blocks
            // A stretch left empty beside a code block or attachment adds nothing.
            if (blocks != listOf(jobj("type" to j("paragraph")))) out += blocks
        }
        return pageOf(out)
    }
    fun emitNow(nextParts: List<DocPart> = parts) {
        val next = page(nextParts)
        recordEmittedPage(next)
        save(next)
    }
    // Reconcile external updates (Undo/Redo, version restore, remote sync, or voice transcripts).
    LaunchedEffect(content) {
        if (consumeEmittedPage(content)) return@LaunchedEffect
        val incoming = content["content"].arr.orEmpty()
        val curBlocks = page()["content"].arr.orEmpty()
        val onlyAttachmentAttrsChanged = incoming.size == curBlocks.size && incoming.indices.all { i ->
            val a = incoming[i]
            val b = curBlocks[i]
            if (includeAttachments && isAttachment(a) && isAttachment(b)) a["attrs"]["id"].str == b["attrs"]["id"].str
            else a == b
        }
        if (onlyAttachmentAttrsChanged) {
            val latest = incoming.mapNotNull { n -> n["attrs"]["id"].str?.let { it to n } }.toMap()
            val next = parts.map { p -> p.node?.get("attrs")?.get("id").str?.let(latest::get)?.takeIf { it != p.node }?.let { p.copy(node = it) } ?: p }
            if (next != parts) parts = next
        } else {
            texts.clear()
            codeBlocks.clear()
            parts = splitPage(content, includeAttachments, (parts.maxOfOrNull { it.key } ?: 0) + 1)
        }
        emittedPages.clear()
        emittedPages.addLast(content)
    }
    val media = remember(content) { Doc.media(content) }
    Column(modifier, verticalArrangement = Arrangement.spacedBy(6.dp)) {
        for (part in parts) androidx.compose.runtime.key(part.key) {
            val node = part.node
            val initialCb = part.codeBlock
            if (node != null && card != null) {
                InlineAttachment(node, card, media, if (editable) ({
                    flushSiblings(excludeKey = part.key)
                    val joined = page(parts.filter { it.key != part.key })
                    texts.clear()
                    codeBlocks.clear()
                    partFlushers.clear()
                    parts = splitPage(joined, includeAttachments, (parts.maxOf { it.key }) + 1)
                    recordEmittedPage(joined)
                    save(joined)
                }) else null)
            } else if (initialCb != null) {
                val curCb = codeBlocks[part.key] ?: initialCb
                CodeBlockEditor(
                    state = curCb,
                    editable = editable,
                    autoFocus = focusCodePartKey == part.key,
                    onAutoFocusConsumed = { if (focusCodePartKey == part.key) focusCodePartKey = null },
                    saveDelayMs = saveDelayMs,
                    onRegisterFlusher = { flusher ->
                        if (flusher == null) partFlushers.remove(part.key) else partFlushers[part.key] = flusher
                    },
                    onSnapshot = { nextCb -> codeBlocks[part.key] = nextCb },
                    onChange = { nextCb ->
                        codeBlocks[part.key] = nextCb
                        emitNow()
                    },
                    onUnwrap = { liveCode ->
                        flushSiblings(excludeKey = part.key)
                        codeBlocks.remove(part.key)
                        val replaced = parts.map { p ->
                            if (p.key == part.key) DocPart(p.key, blocks = plainParagraphBlocks(liveCode)) else p
                        }
                        val joined = page(replaced)
                        texts.clear()
                        codeBlocks.clear()
                        partFlushers.clear()
                        parts = splitPage(joined, includeAttachments, (parts.maxOf { it.key }) + 1)
                        recordEmittedPage(joined)
                        save(joined)
                    },
                    onRemove = {
                        flushSiblings(excludeKey = part.key)
                        val joined = page(parts.filter { it.key != part.key })
                        texts.clear()
                        codeBlocks.clear()
                        partFlushers.clear()
                        parts = splitPage(joined, includeAttachments, (parts.maxOf { it.key }) + 1)
                        recordEmittedPage(joined)
                        save(joined)
                    },
                )
            } else {
                TextStretch(
                    content = pageOf(part.blocks),
                    editable = editable,
                    onSave = { doc ->
                        texts[part.key] = doc
                        emitNow()
                    },
                    modifier = Modifier,
                    onTools = onTools,
                    placeholder = if (parts.size == 1) placeholder else "",
                    minHeight = if (parts.size == 1) 200.dp else if (part == parts.last()) 80.dp else 0.dp,
                    cardId = card?.id,
                    vaultId = card?.vaultId,
                    saveDelayMs = saveDelayMs,
                    onRegisterFlusher = { flusher ->
                        if (flusher == null) partFlushers.remove(part.key) else partFlushers[part.key] = flusher
                    },
                    onSnapshot = { doc -> texts[part.key] = doc },
                    onInsertCodeBlock = if (editable) { beforeDoc, language, initialCode, afterDoc ->
                        flushSiblings(excludeKey = part.key)
                        val nextKeyBase = (parts.maxOfOrNull { it.key } ?: 0) + 1
                        var k = nextKeyBase
                        val rebuilt = mutableListOf<DocPart>()
                        var insertedCodeKey: Int? = null
                        for (p in parts) {
                            if (p.key != part.key) {
                                // Snapshot any dirty text/code so rebuilding parts preserves everything cleanly.
                                val snap = when {
                                    p.node != null -> p
                                    p.codeBlock != null -> p.copy(codeBlock = codeBlocks[p.key] ?: p.codeBlock)
                                    else -> p.copy(blocks = texts[p.key]?.get("content").arr?.toList() ?: p.blocks)
                                }
                                rebuilt.add(snap)
                                continue
                            }
                            val beforeBlocks = beforeDoc["content"].arr?.toList().orEmpty()
                            if (beforeBlocks.isNotEmpty() && beforeBlocks != listOf(jobj("type" to j("paragraph")))) {
                                rebuilt.add(DocPart(k++, blocks = beforeBlocks))
                            }
                            val cbKey = k++
                            insertedCodeKey = cbKey
                            rebuilt.add(DocPart(cbKey, codeBlock = CodeBlockState(language = language, code = initialCode)))
                            val afterBlocks = afterDoc["content"].arr?.toList().orEmpty()
                            rebuilt.add(DocPart(k++, blocks = afterBlocks))
                        }
                        if (rebuilt.lastOrNull()?.node != null || rebuilt.lastOrNull()?.codeBlock != null) {
                            rebuilt.add(DocPart(k++, blocks = emptyList()))
                        }
                        texts.clear()
                        codeBlocks.clear()
                        partFlushers.remove(part.key)
                        parts = rebuilt
                        focusCodePartKey = insertedCodeKey
                        emitNow(rebuilt)
                    } else null,
                )
            }
        }
    }
}

/**
 * Structured Code Block Editor matching Web (`codeHighlight.ts`) & Apple (`DocEditor.swift`):
 * - Language dropdown (`Auto` + custom unknown language verbatim + 26 `CodeHighlight.allLanguages` including `Plain text`)
 * - Copy, Unwrap to plain text, and Remove actions
 * - Monospaced editor with live syntax highlighting via `highlightCode` & auto-save / lock-flush safety.
 */
@Composable
private fun CodeBlockEditor(
    state: CodeBlockState,
    editable: Boolean,
    autoFocus: Boolean,
    onAutoFocusConsumed: () -> Unit,
    saveDelayMs: Long,
    onRegisterFlusher: ((() -> Unit)?) -> Unit = {},
    onSnapshot: (CodeBlockState) -> Unit = {},
    onChange: (CodeBlockState) -> Unit,
    onUnwrap: (String) -> Unit,
    onRemove: () -> Unit,
) {
    if (!editable) {
        CodeSnippet(state.code, state.language)
        return
    }
    val model = LocalModel.current
    val context = androidx.compose.ui.platform.LocalContext.current
    val lifecycleOwner = androidx.lifecycle.compose.LocalLifecycleOwner.current
    val palette = Theme.p
    val latestOnChange by rememberUpdatedState(onChange)
    val latestOnSnapshot by rememberUpdatedState(onSnapshot)
    var language by remember { mutableStateOf(state.language) }
    var codeValue by remember { mutableStateOf(TextFieldValue(state.code)) }
    var dirty by remember { mutableStateOf(0) }
    var langMenuOpen by remember { mutableStateOf(false) }
    val focusRequester = remember { FocusRequester() }
    val emittedStates = remember { ArrayDeque<CodeBlockState>().apply { addLast(state) } }

    fun emitState(next: CodeBlockState) {
        if (emittedStates.lastOrNull() != next) {
            if (emittedStates.size >= 16) emittedStates.removeFirst()
            emittedStates.addLast(next)
        }
        latestOnChange(next)
    }

    LaunchedEffect(state) {
        val idx = emittedStates.indexOf(state)
        if (idx >= 0) {
            repeat(idx) { emittedStates.removeFirst() }
            return@LaunchedEffect
        }
        if (state.language != language) language = state.language
        if (state.code != codeValue.text) {
            val len = state.code.length
            codeValue = TextFieldValue(
                state.code,
                TextRange(codeValue.selection.start.coerceIn(0, len), codeValue.selection.end.coerceIn(0, len)),
            )
            dirty = 0
        }
        emittedStates.clear()
        emittedStates.addLast(state)
    }
    LaunchedEffect(autoFocus) {
        if (autoFocus) {
            runCatching { focusRequester.requestFocus() }
            onAutoFocusConsumed()
        }
    }

    fun flushNow() {
        if (dirty > 0) {
            dirty = 0
            emitState(CodeBlockState(language = language, code = codeValue.text))
        }
    }

    fun snapshotSilently() {
        if (dirty > 0) {
            dirty = 0
            latestOnSnapshot(CodeBlockState(language = language, code = codeValue.text))
        }
    }

    LaunchedEffect(dirty, saveDelayMs) {
        if (dirty > 0) {
            if (saveDelayMs > 0L) delay(saveDelayMs)
            flushNow()
        }
    }
    DisposableEffect(lifecycleOwner, model) {
        onRegisterFlusher { snapshotSilently() }
        val unregister = model.registerBeforeLockFlusher { flushNow() }
        val obs = androidx.lifecycle.LifecycleEventObserver { _, event ->
            if (event == androidx.lifecycle.Lifecycle.Event.ON_PAUSE || event == androidx.lifecycle.Lifecycle.Event.ON_STOP) {
                flushNow()
            }
        }
        lifecycleOwner.lifecycle.addObserver(obs)
        onDispose {
            onRegisterFlusher(null)
            lifecycleOwner.lifecycle.removeObserver(obs)
            unregister()
            flushNow()
        }
    }

    val canonical = remember(language) { CodeHighlight.canonicalLanguage(language) }
    val langDisplay = remember(language) { CodeHighlight.languageLabel(language) ?: "Auto" }
    val customUnknownLang = remember(language, canonical) {
        language?.trim()?.takeIf { it.isNotEmpty() && canonical == null }
    }
    val syntaxVisual = remember(language, palette) {
        VisualTransformation { text ->
            TransformedText(highlightCode(text.text, language, palette), OffsetMapping.Identity)
        }
    }

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(10.dp))
            .background(Theme.sunken)
            .border(1.dp, Theme.line, RoundedCornerShape(10.dp)),
    ) {
        // Header bar: Language picker + Copy + Unwrap + Remove
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 8.dp, vertical = 4.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            Box {
                Row(
                    modifier = Modifier
                        .clip(RoundedCornerShape(6.dp))
                        .clickable { langMenuOpen = true }
                        .padding(horizontal = 8.dp, vertical = 4.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    Text(langDisplay, fontSize = 12.sp, fontWeight = FontWeight.Medium, color = Theme.muted)
                    Icon(Icons.Outlined.KeyboardArrowDown, "Code language", Modifier.size(15.dp), tint = Theme.muted)
                }
                DropdownMenu(
                    expanded = langMenuOpen,
                    onDismissRequest = { langMenuOpen = false },
                    containerColor = Theme.raised,
                    modifier = Modifier.heightIn(max = 360.dp),
                ) {
                    DropdownMenuItem(
                        text = { Text("Auto") },
                        trailingIcon = {
                            if (language.isNullOrBlank()) Icon(Icons.Outlined.Check, null, Modifier.size(16.dp), tint = Theme.accent)
                        },
                        onClick = {
                            langMenuOpen = false
                            language = null
                            dirty = 0
                            emitState(CodeBlockState(language = null, code = codeValue.text))
                        },
                    )
                    if (customUnknownLang != null) {
                        DropdownMenuItem(
                            text = { Text(customUnknownLang) },
                            trailingIcon = { Icon(Icons.Outlined.Check, null, Modifier.size(16.dp), tint = Theme.accent) },
                            onClick = { langMenuOpen = false },
                        )
                    }
                    HorizontalDivider(color = Theme.line)
                    for (lang in CodeHighlight.allLanguages) {
                        DropdownMenuItem(
                            text = { Text(lang.label) },
                            trailingIcon = {
                                if (canonical == lang.id) Icon(Icons.Outlined.Check, null, Modifier.size(16.dp), tint = Theme.accent)
                            },
                            onClick = {
                                langMenuOpen = false
                                language = lang.id
                                dirty = 0
                                emitState(CodeBlockState(language = lang.id, code = codeValue.text))
                            },
                        )
                    }
                }
            }
            androidx.compose.foundation.layout.Spacer(Modifier.weight(1f))
            Icon(
                Icons.Outlined.ContentCopy,
                contentDescription = "Copy code",
                tint = Theme.muted,
                modifier = Modifier
                    .clip(RoundedCornerShape(6.dp))
                    .clickable {
                        copyToClipboard(context, codeValue.text, "Code")
                        model.say("Copied")
                    }
                    .padding(6.dp)
                    .size(16.dp),
            )
            Icon(
                Icons.Outlined.TextFields,
                contentDescription = "Convert to plain text",
                tint = Theme.muted,
                modifier = Modifier
                    .clip(RoundedCornerShape(6.dp))
                    .clickable {
                        dirty = 0
                        onUnwrap(codeValue.text)
                    }
                    .padding(6.dp)
                    .size(16.dp),
            )
            Icon(
                Icons.Outlined.Delete,
                contentDescription = "Remove code block",
                tint = Theme.muted,
                modifier = Modifier
                    .clip(RoundedCornerShape(6.dp))
                    .clickable {
                        dirty = 0
                        onRemove()
                    }
                    .padding(6.dp)
                    .size(16.dp),
            )
        }
        HorizontalDivider(color = Theme.line.copy(alpha = 0.7f))
        BasicTextField(
            value = codeValue,
            onValueChange = { next ->
                val textChanged = next.text != codeValue.text
                codeValue = next
                if (textChanged) dirty++
            },
            textStyle = androidx.compose.ui.text.TextStyle(
                fontFamily = Theme.mono,
                fontSize = 13.5.sp,
                lineHeight = 20.sp,
                color = Theme.text,
            ),
            cursorBrush = SolidColor(Theme.accent),
            keyboardOptions = KeyboardOptions(
                autoCorrectEnabled = false,
                capitalization = KeyboardCapitalization.None,
            ),
            visualTransformation = syntaxVisual,
            modifier = Modifier
                .fillMaxWidth()
                .heightIn(min = 56.dp)
                .focusRequester(focusRequester)
                .padding(horizontal = 10.dp, vertical = 8.dp),
            decorationBox = { inner ->
                Box {
                    if (codeValue.text.isEmpty()) {
                        Text(
                            "Write code…",
                            fontFamily = Theme.mono,
                            fontSize = 13.5.sp,
                            color = Theme.muted.copy(alpha = 0.7f),
                        )
                    }
                    inner()
                }
            },
        )
    }
}

/**
 * A photo, a video, a voice message or a file where it is in an open entry's text, as the web's editor shows it: a
 * photo or a video whole, opening full screen; a voice message's player; a file's chip. A long press on a photo gives
 * its menu; a file or a voice message has a menu button beside it, where the entry can be changed.
 */
@OptIn(androidx.compose.foundation.ExperimentalFoundationApi::class)
@Composable
private fun InlineAttachment(node: JsonElement, card: Card, media: List<Doc.Media>, remove: (() -> Unit)?) {
    val one = pageOf(listOf(node))
    val m = remember(node) { Doc.media(one).firstOrNull() }
    val file = remember(node) { Doc.files(one).firstOrNull() }
    var menu by remember { mutableStateOf(false) }
    var viewing by remember { mutableStateOf(false) }
    Box(Modifier.widthIn(max = 560.dp)) {
        if (m != null) {
            ShapedThumb(m, card.vaultId, 180.dp, alone = true, modifier = Modifier.combinedClickable(onClick = { viewing = true }, onLongClick = { menu = true }))
            DropdownMenu(menu, { menu = false }) {
                PhotoMenu(m.id, card) { menu = false }
                remove?.let { r -> DropdownMenuItem(text = { Text("Remove from the entry") }, onClick = { menu = false; r() }) }
            }
        } else if (file != null) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Box(Modifier.weight(1f, fill = false)) { if (file.isAudio) VoicePlayer(file, card.vaultId, card) else FileChip(file, card.vaultId) }
                if (remove != null) Box {
                    IconButton(onClick = { menu = true }) { Icon(Icons.Outlined.MoreVert, "More", tint = Theme.muted) }
                    DropdownMenu(menu, { menu = false }) {
                        DropdownMenuItem(text = { Text("Remove from the entry") }, onClick = { menu = false; remove() })
                    }
                }
            }
        }
    }
    if (viewing && m != null) MediaViewer(media, m.id, card.vaultId) { viewing = false }
}

/**
 * Edits a stretch of a card body as rich text, as the Swift app's `DocEditor`. Lists and checklists go on when Return
 * is pressed, and end on an empty item; a row of buttons over the keyboard marks the words picked or the line, for the
 * stretch last typed in.
 */
@Composable
private fun TextStretch(
    content: JsonElement,
    editable: Boolean,
    onSave: (JsonElement) -> Unit,
    modifier: Modifier = Modifier,
    onTools: ((@Composable () -> Unit)?) -> Unit = {},
    placeholder: String = "",
    minHeight: androidx.compose.ui.unit.Dp = 200.dp,
    cardId: String? = null,
    vaultId: String? = null,
    saveDelayMs: Long = 400L,
    onRegisterFlusher: ((() -> Unit)?) -> Unit = {},
    onSnapshot: (JsonElement) -> Unit = {},
    onInsertCodeBlock: ((beforeDoc: JsonElement, language: String?, initialCode: String, afterDoc: JsonElement) -> Unit)? = null,
) {
    val model = LocalModel.current
    val start = remember { DocText.from(content, model.index.titleOf) }
    var stash by remember { mutableStateOf(start.stash) }
    var rich by remember { mutableStateOf(start.text) }
    var value by remember { mutableStateOf(TextFieldValue(start.text.text)) }
    var dirty by remember { mutableStateOf(0) }
    val emittedDocs = remember { ArrayDeque<JsonElement>().apply { addLast(content) } }
    val canEdit by rememberUpdatedState(editable)
    val save by rememberUpdatedState(onSave)
    val latestOnSnapshot by rememberUpdatedState(onSnapshot)
    var showHidden by remember { mutableStateOf(false) }
    val context = androidx.compose.ui.platform.LocalContext.current
    val lifecycleOwner = androidx.lifecycle.compose.LocalLifecycleOwner.current
    var pasted by remember { mutableStateOf<PasteOffer?>(null) }
    val colors = EditorColors(Theme.accent, Theme.sunken, Theme.muted.copy(alpha = 0.3f), Theme.muted, Theme.muted.copy(alpha = 0.55f).takeIf { !showHidden })

    fun saveNow() {
        if (canEdit && dirty > 0) {
            val doc = DocText(rich, stash).doc()
            if (emittedDocs.lastOrNull() != doc) {
                if (emittedDocs.size >= 16) emittedDocs.removeFirst()
                emittedDocs.addLast(doc)
            }
            dirty = 0
            save(doc)
        }
    }
    fun snapshotSilently() {
        if (canEdit && dirty > 0) {
            val doc = DocText(rich, stash).doc()
            dirty = 0
            latestOnSnapshot(doc)
        }
    }
    LaunchedEffect(content) {
        val idx = emittedDocs.indexOf(content)
        if (idx >= 0) {
            repeat(idx) { emittedDocs.removeFirst() }
            return@LaunchedEffect
        }
        val next = DocText.from(content, model.index.titleOf)
        stash = next.stash
        rich = next.text
        val len = next.text.text.length
        val sel = value.selection
        value = TextFieldValue(
            next.text.text,
            TextRange(sel.start.coerceIn(0, len), sel.end.coerceIn(0, len)),
        )
        emittedDocs.clear()
        emittedDocs.addLast(content)
        dirty = 0
    }
    LaunchedEffect(dirty, saveDelayMs) {
        if (dirty > 0) {
            if (saveDelayMs > 0L) delay(saveDelayMs)
            saveNow()
        }
    }
    DisposableEffect(lifecycleOwner, model) {
        onRegisterFlusher { snapshotSilently() }
        val unregisterLock = model.registerBeforeLockFlusher { saveNow() }
        val observer = androidx.lifecycle.LifecycleEventObserver { _, event ->
            if (event == androidx.lifecycle.Lifecycle.Event.ON_PAUSE || event == androidx.lifecycle.Lifecycle.Event.ON_STOP) {
                saveNow()
            }
        }
        lifecycleOwner.lifecycle.addObserver(observer)
        onDispose {
            onRegisterFlusher(null)
            lifecycleOwner.lifecycle.removeObserver(observer)
            unregisterLock()
            saveNow()
        }
    }

    fun set(next: RichText, selection: TextRange) {
        rich = next
        value = TextFieldValue(next.text, selection)
        dirty++
    }

    val scale = Settings.entryScale
    if (!editable) {
        val rendered = remember(rich, colors, scale) { transformedHeadingText(rich, colors, scale).text }
        SelectionContainer(modifier) { Text(rendered, color = Theme.text, fontSize = Theme.entrySp(17f), lineHeight = Theme.entrySp(25f)) }
        return
    }

    /** The start and end of the line holding the cursor. */
    fun line(): Pair<Int, Int> {
        val t = rich.text
        val at = value.selection.start.coerceIn(0, t.length)
        val s = t.lastIndexOf('\n', at - 1) + 1
        val e = t.indexOf('\n', at).let { if (it < 0) t.length else it }
        return s to e
    }

    fun toggleMarker(marker: String) {
        val (s, e) = line()
        val text = rich.text.substring(s, e)
        val existing = DocText.taskMarker(text)?.let { text.take(it.length) } ?: DocText.listMarker(text)?.let { text.take(it.length) }
            ?: listOf("## ", "# ", "### ", "> ").firstOrNull { text.startsWith(it) }
        var next = rich
        var shift = 0
        if (existing != null) {
            next = next.replace(s, s + existing.length, "")
            shift -= existing.length
            val same = existing == marker || DocText.listMarker(existing)?.ordered?.let { it == DocText.listMarker(marker)?.ordered } == true
            if (same) { set(next, TextRange(maxOf(s, value.selection.start + shift))); return }
        }
        next = next.replace(s, s, marker)
        shift += marker.length
        set(next, TextRange(value.selection.start + shift))
    }

    fun tick() {
        val (s, e) = line()
        val task = DocText.taskMarker(rich.text.substring(s, e)) ?: return
        val at = s + task.indent * 2
        set(rich.replace(at, at + 1, if (task.checked) "☐" else "☑"), value.selection)
    }

    fun mark(has: (TextStyle) -> Boolean, change: (TextStyle, Boolean) -> TextStyle) {
        val sel = value.selection
        if (sel.collapsed) return
        set(rich.toggle(sel.min, sel.max, has, change), sel)
    }

    /** Re-applies the last paste in another style while nothing has been typed since. */
    fun repaste(style: PasteStyle) {
        val offer = pasted ?: return
        val styled = offer.clip.styled(style, model.index.titleOf)
        val end = (offer.start + offer.length).coerceAtMost(rich.text.length)
        val startAt = offer.start.coerceAtMost(end)
        val next = rich.replace(startAt, end, styled)
        set(next, TextRange(startAt + styled.text.length))
        pasted = offer.copy(style = style, length = styled.text.length)
    }

    /** After Return on a list item, starts the next item, or ends the list if the item was empty. */
    fun changed(next: TextFieldValue) {
        val old = rich.text
        var edited = rich.edited(next.text)
        var selection = next.selection
        // Detect multi-char paste (outside a code block) and apply Settings.pasteStyle + post-paste choice chip.
        if (next.text.length - old.length >= 2) {
            var p = 0
            while (p < old.length && p < next.text.length && old[p] == next.text[p]) p++
            var q = 0
            while (q < old.length - p && q < next.text.length - p && old[old.length - 1 - q] == next.text[next.text.length - 1 - q]) q++
            val inserted = next.text.substring(p, next.text.length - q)
            val fences = next.text.substring(0, p).split('\n').count { it.startsWith("```") }
            if (inserted.length >= 2 && fences % 2 == 0) {
                val clip = PastedClip.fromClipboardMatch(context, inserted)
                val style = PasteStyle.chosen
                val styles = clip.distinct(style)
                if (styles.size > 1) {
                    val styled = clip.styled(style, model.index.titleOf)
                    val replaced = rich.replace(p, old.length - q, styled)
                    set(replaced, TextRange(p + styled.text.length))
                    pasted = PasteOffer(clip, style, styles, p, styled.text.length)
                    return
                }
            }
        }
        if (next.text != old) pasted = null
        if (next.text.length == old.length + 1 && selection.collapsed) {
            val at = selection.start - 1
            if (at >= 0 && next.text[at] == '\n') {
                val s = next.text.lastIndexOf('\n', at - 1) + 1
                val line = next.text.substring(s, at)
                val fenceMatch = if (onInsertCodeBlock != null) CODE_FENCE_OPEN_RE.matchEntire(line) else null
                if (fenceMatch != null && onInsertCodeBlock != null) {
                    val lang = fenceMatch.groupValues[1].trim().takeIf { it.isNotEmpty() }
                    val beforeEnd = if (s > 0 && edited.text[s - 1] == '\n') s - 1 else s
                    val beforeRich = edited.sliceRange(0, beforeEnd)
                    val afterStart = (at + 1).coerceAtMost(edited.text.length)
                    val afterRich = edited.sliceRange(afterStart, edited.text.length)
                    dirty = 0
                    onInsertCodeBlock(
                        DocText(beforeRich, stash).doc(),
                        lang,
                        "",
                        DocText(afterRich, stash).doc(),
                    )
                    return
                }
                val task = DocText.taskMarker(line)
                val list = DocText.listMarker(line)
                val length = task?.length ?: list?.length
                if (length != null) {
                    if (line.substring(length).isBlank()) {
                        // An empty item: end the list.
                        edited = edited.replace(s, at + 1, "")
                        selection = TextRange(s)
                    } else {
                        val marker = when {
                            task != null -> "  ".repeat(task.indent) + "☐ "
                            list != null -> "  ".repeat(list.indent) + if (list.ordered) "${list.number + 1}. " else "• "
                            else -> ""
                        }
                        edited = edited.replace(at + 1, at + 1, marker)
                        selection = TextRange(at + 1 + marker.length)
                    }
                }
            }
        }
        // `[] ` typed at the start of a line becomes a checkbox, `- ` a bullet, as in the web's editor.
        if (edited.text.length > old.length && selection.collapsed) {
            var p = 0
            while (p < old.length && old[p] == edited.text[p]) p++
            val at = selection.start
            val s = edited.text.lastIndexOf('\n', at - 1) + 1
            val e = edited.text.indexOf('\n', s).let { if (it < 0) edited.text.length else it }
            DocText.typedMarker(edited.text.substring(s, e))?.let { (typed, marker) ->
                if (p <= s + typed.length && at >= s + typed.length) {
                    edited = edited.replace(s, s + typed.length, marker)
                    selection = TextRange(at - typed.length + marker.length)
                }
            }
        }
        rich = edited
        value = next.copy(text = edited.text, selection = selection)
        if (edited.text != old) dirty++
    }

    val tools: @Composable () -> Unit = {
        val toolScroll = rememberScrollState()
        val fadeBg = Theme.surface
        Box(Modifier.fillMaxWidth().background(fadeBg)) {
            Row(
                Modifier.fillMaxWidth().horizontalScroll(toolScroll).padding(start = 8.dp, end = 24.dp, top = 2.dp, bottom = 2.dp),
                horizontalArrangement = Arrangement.spacedBy(2.dp), verticalAlignment = Alignment.CenterVertically,
            ) {
                Tool(Icons.Outlined.FormatBold, "Bold") { mark({ it.bold }) { s, on -> s.copy(bold = on) } }
                Tool(Icons.Outlined.FormatItalic, "Italic") { mark({ it.italic }) { s, on -> s.copy(italic = on) } }
                Tool(Icons.Outlined.FormatStrikethrough, "Strikethrough") { mark({ it.strike }) { s, on -> s.copy(strike = on) } }
                Tool(Icons.Outlined.Code, "Code") {
                    val sel = value.selection
                    val isSingleLineSelection = !sel.collapsed &&
                        '\n' !in value.text.substring(sel.min.coerceIn(0, value.text.length), sel.max.coerceIn(0, value.text.length))
                    if (isSingleLineSelection || onInsertCodeBlock == null) {
                        mark({ it.code }) { s, on -> s.copy(code = on) }
                    } else {
                        val txt = rich.text
                        val start = if (sel.collapsed) {
                            if (sel.start <= 0) 0 else txt.lastIndexOf('\n', sel.start - 1) + 1
                        } else sel.min.coerceIn(0, txt.length)
                        val end = if (sel.collapsed) {
                            txt.indexOf('\n', sel.start.coerceIn(0, txt.length)).let { if (it < 0) txt.length else it }
                        } else sel.max.coerceIn(0, txt.length)
                        val selectedCode = txt.substring(start, end)
                        val beforeEnd = if (start > 0 && txt[start - 1] == '\n') start - 1 else start
                        val afterStart = if (end < txt.length && txt[end] == '\n') end + 1 else end
                        val beforeRich = rich.sliceRange(0, beforeEnd)
                        val afterRich = rich.sliceRange(afterStart, txt.length)
                        dirty = 0
                        onInsertCodeBlock(
                            DocText(beforeRich, stash).doc(),
                            null,
                            selectedCode,
                            DocText(afterRich, stash).doc(),
                        )
                    }
                }
                Tool(Icons.Outlined.VisibilityOff, "Hide") { mark({ it.hidden }) { s, on -> s.copy(hidden = on) } }
                Tool(Icons.Outlined.Checklist, "Checklist") { toggleMarker("☐ ") }
                Tool(Icons.Outlined.CheckBox, "Tick") { tick() }
                Tool(Icons.AutoMirrored.Outlined.FormatListBulleted, "Bulleted list") { toggleMarker("• ") }
                Tool(Icons.Outlined.FormatListNumbered, "Numbered list") { toggleMarker("1. ") }
                Tool(Icons.Outlined.Title, "Heading") { toggleMarker("## ") }
                Tool(Icons.Outlined.FormatQuote, "Quote") { toggleMarker("> ") }
                Tool(Icons.Outlined.Visibility, if (showHidden) "Cover hidden words" else "Show hidden words") { showHidden = !showHidden }
            }
            if (toolScroll.canScrollForward) {
                Box(
                    Modifier
                        .align(Alignment.CenterEnd)
                        .width(24.dp)
                        .height(36.dp)
                        .background(androidx.compose.ui.graphics.Brush.horizontalGradient(listOf(Color.Transparent, fadeBg))),
                )
            }
        }
    }
    DisposableEffect(Unit) { onDispose { onTools(null) } }
    // The formatting row is offered to the sheet, which shows it from its Aa.
    LaunchedEffect(showHidden) { onTools(tools) }
    val transformed = remember(rich, colors, scale) { transformedHeadingText(rich, colors, scale) }
    val visual = remember(transformed) { VisualTransformation { transformed } }
    val wiki = remember(value.text, value.selection) {
        if (value.selection.collapsed) activeWikiLinkQuery(value.text, value.selection.start) else null
    }
    val wikiOptions = remember(wiki?.query, model.index, cardId) {
        wiki?.let { cardLinkSuggestions(model, it.query, excludeId = cardId) }.orEmpty()
    }
    Column(modifier, verticalArrangement = Arrangement.spacedBy(6.dp)) {
        BasicTextField(
            value, ::changed, Modifier.fillMaxWidth().heightIn(min = minHeight).onFocusChanged { if (it.isFocused) onTools(tools) },
            decorationBox = { inner -> Box { if (value.text.isEmpty() && placeholder.isNotEmpty()) Text(placeholder, color = Theme.muted.copy(alpha = 0.7f), fontSize = Theme.entrySp(17f), lineHeight = Theme.entrySp(25f)); inner() } },
            textStyle = androidx.compose.ui.text.TextStyle(color = Theme.text, fontSize = Theme.entrySp(17f), lineHeight = Theme.entrySp(25f)),
            cursorBrush = SolidColor(Theme.accent),
            visualTransformation = visual,
        )
        if (wiki != null && wikiOptions.isNotEmpty()) {
            Column(
                Modifier.fillMaxWidth().clip(RoundedCornerShape(12.dp)).background(Theme.surface).border(1.dp, Theme.line, RoundedCornerShape(12.dp)).padding(bottom = 4.dp),
            ) {
                Text("Link to entry", Modifier.padding(start = 10.dp, top = 6.dp), fontSize = 12.sp, fontWeight = FontWeight.SemiBold, color = Theme.muted)
                for (opt in wikiOptions) {
                    Row(
                        Modifier.fillMaxWidth().clickable {
                            val (targetId, targetTitle) = resolveCardLinkOption(model, opt, vaultId)
                            val linkStyles = List(targetTitle.length) { TextStyle(card = targetId) } + listOf(null)
                            val replacement = RichText("$targetTitle ", linkStyles)
                            val next = rich.replace(wiki.start, wiki.end, replacement)
                            set(next, TextRange(wiki.start + replacement.text.length))
                        }.padding(horizontal = 10.dp, vertical = 8.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        Icon(opt.icon, null, Modifier.size(18.dp), tint = Theme.muted)
                        Text(opt.label, Modifier.weight(1f), color = Theme.text, maxLines = 1, overflow = TextOverflow.Ellipsis)
                        Text(opt.hint, fontSize = 12.sp, color = Theme.muted)
                    }
                }
            }
        }
        pasted?.takeIf { it.styles.size > 1 }?.let { offer ->
            PasteChoiceChip(offer.style, offer.styles, ::repaste) { pasted = null }
        }
    }
}

private data class PasteOffer(val clip: PastedClip, val style: PasteStyle, val styles: List<PasteStyle>, val start: Int, val length: Int)

@Composable
private fun Tool(icon: ImageVector, label: String, action: () -> Unit) {
    Icon(icon, label, Modifier.clip(RoundedCornerShape(8.dp)).clickable(onClick = action).padding(8.dp).size(20.dp), tint = Theme.text)
}
