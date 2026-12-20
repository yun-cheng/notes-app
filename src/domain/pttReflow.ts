import { sanitizePttStyleAttrs, type PttStyleAttrs } from './pttStyle';
import type { JSONNode } from './types';

/**
 * Pure PTT BBS legacy line-break reflow helpers.
 *
 * Traditional PTT terminals and editors (PCMan, Term.ptt.cc, JPTT, news templates) hard-wrap
 * prose around 52-80 terminal columns (26-40 CJK chars) by inserting literal newlines. On modern
 * responsive screens (mobile 390px, desktop 640px), those fixed-width breaks create ragged
 * orphan lines. These pure display-time helpers unwrap hard-wrapped intra-paragraph lines while
 * preserving intentional line breaks (blank-line paragraphs, short punchy lines, poems, lists,
 * news/template headers, URLs/inline images, fullwidth-indented paragraphs, ASCII/ANSI art, and
 * column-aligned tables) as well as all TipTap inline marks (`pttStyle`, `link`, `bold`, etc.).
 */

const ENDS_WITH_URL_RE = /https?:\/\/\S+$/i;
const STARTS_WITH_URL_RE = /^https?:\/\//i;
const BARE_URL_RE = /https?:\/\/[^\s<>"'\]）」。，、]+/gi;

// Box-drawing, block elements, and heavy ANSI/ASCII graphic primitives (including Big5 `╭╮╰╯`, `▁▂▃`, `▏▎▍`).
const ART_CHARS_RE = /[\u2500-\u259f◢◣◤◥]/;
// Column-aligned tabular whitespace (3+ ASCII spaces, tab, or 2+ fullwidth spaces between non-space tokens) or pipe tables.
const TABULAR_ROW_RE = /(?:\S(?:[ ]{3,}|\t|\u3000{2,})\S|\|[^|\n]+\|)/;

const PTT_META_OR_DIVIDER_RE =
  /^(?:※\s*|Sent from |(?:--|([-=─═*_~～])\1{2,})\s*$|(?:作者|看板|標題|時間)\s*[:：])/i;

const NEXT_INDENT_RE = /^(?:\u3000|[ ]{2,}|\t)/;
const NEXT_LIST_RE =
  /^(?:\d{1,3}(?:\.(?!\d)\s*|[、)）]\s*)|[（(]\d{1,3}[）)]\s*|[①-⑳]\s*|[一二三四五六七八九十]+[、.．]\s*|[-*+]\s+|[•・·●◆■□★☆◎▲▼▶※→⇒>]\s*|:(?:\s|$))/;
const NEXT_LABEL_RE =
  /^(?:(?:Q|A)\d*|PS|P\.S\.|備註|補充|更新|原文|來源|連結|心得|結論|總結|重點|附註|註|媒體來源|記者署名|完整新聞標題|完整新聞內文|完整新聞連結)\s*[:：]/i;
const SHORT_KV_PREFIX_RE = /^(?:([^\s:：]{1,10})：|([^\s:：]{1,14}):(?:\s|$))/;
const SECTION_BRACKET_START_RE = /^【[^】]{1,24}】/;
const SECTION_BRACKET_ONLY_RE = /^【[^】]{1,24}】$/;

const SENTENCE_END_RE = /[。！？!?…][」』）】》"']?$/;
const CONTINUATION_PUNCT_RE = /[，、；,]$/;
const ASCII_JOIN_END_RE = /[A-Za-z0-9,.;:)\]]$/;
const ASCII_JOIN_START_RE = /^[A-Za-z0-9(\[]/;
const ASCII_END_RE = /[A-Za-z0-9]$/;
const ASCII_START_RE = /^[A-Za-z0-9]/;
const NON_ASCII_END_RE = /[^\x00-\x7f]$/;
const NON_ASCII_START_RE = /^[^\x00-\x7f]/;
const LEADING_ASCII_TOKEN_RE = /^[A-Za-z0-9_./+-]+/;
const CJK_TRAILING_PUNCT_RE = /^[，。、！？；：）」』】》]/;

/** Estimates BBS terminal column width (CJK / fullwidth = 2 cols, ASCII = 1 col). */
export function pttDisplayWidth(text: string): number {
  let width = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    width += code > 0x7f ? 2 : 1;
  }
  return width;
}

/** Estimates the terminal column width of the first indivisible token on `nextLine` (for inverse word-wrap checks). */
function firstTokenDisplayWidth(raw: string): number {
  const s = raw.trimStart();
  if (!s) return 0;
  const ascii = s.match(LEADING_ASCII_TOKEN_RE);
  if (ascii) return Math.min(36, ascii[0].length);
  const chars = Array.from(s);
  let w = pttDisplayWidth(chars[0] ?? '');
  if (chars[1] && CJK_TRAILING_PUNCT_RE.test(chars[1])) {
    w += pttDisplayWidth(chars[1]);
  }
  return w;
}

function isShortKeyValuePrefix(trimmed: string): boolean {
  const m = trimmed.match(SHORT_KV_PREFIX_RE);
  if (!m) return false;
  const key = m[1] ?? m[2] ?? '';
  if (!key || /^https?$/i.test(key)) return false;
  return pttDisplayWidth(key) <= 18;
}

/** Returns true when a paragraph block looks like ASCII/ANSI art or a column-aligned table that must not be reflowed. */
export function isPttStructuredBlock(
  plainLines: readonly string[],
  opts?: { multiBgLineCount?: number },
): boolean {
  if (plainLines.length < 2) return false;
  if ((opts?.multiBgLineCount ?? 0) >= 2) return true;
  let tabularLines = 0;
  for (const line of plainLines) {
    if (ART_CHARS_RE.test(line)) return true;
    if (TABULAR_ROW_RE.test(line)) {
      tabularLines++;
      if (tabularLines >= 2) return true;
    }
  }
  return false;
}

/** Computes the representative non-final wrap column for a paragraph block (used to adapt to 60-80 col writers). */
function computeParagraphWrapCol(plainLines: readonly string[]): number {
  let maxCols = 0;
  for (let i = 0; i < plainLines.length - 1; i++) {
    const w = pttDisplayWidth(plainLines[i].trimEnd());
    if (w > maxCols) maxCols = w;
  }
  return maxCols;
}

/** Decides whether two consecutive raw BBS lines inside the same paragraph should be unwrapped onto one line. */
export function shouldJoinPttLines(
  prevRaw: string,
  nextRaw: string,
  ctx: { paraWrapCol: number; inQuote?: boolean },
): boolean {
  const prev = prevRaw.trimEnd();
  const next = nextRaw.trimStart();
  if (!prev || !next) return false;

  // Never glue across URLs (including standalone image or reference links).
  if (ENDS_WITH_URL_RE.test(prev) || STARTS_WITH_URL_RE.test(next)) return false;

  const prevTrim = prev.trimStart();
  // Preserve PTT metadata headers, quotes attribution (`※ 引述`), client footers, and visual dividers.
  if (PTT_META_OR_DIVIDER_RE.test(prevTrim) || PTT_META_OR_DIVIDER_RE.test(next)) return false;

  // Preserve indented new paragraphs (e.g. Taiwanese Chinese fullwidth `\u3000\u3000`) and indented sub-items.
  if (NEXT_INDENT_RE.test(nextRaw)) return false;

  // Preserve lists, numbered items, Q&A / news labels, key-value fields, and section brackets.
  if (
    NEXT_LIST_RE.test(next) ||
    NEXT_LABEL_RE.test(next) ||
    isShortKeyValuePrefix(next) ||
    SECTION_BRACKET_START_RE.test(next)
  ) {
    return false;
  }

  // A trailing colon introduces the following line, list, or URL.
  if (/[:：]$/.test(prev)) return false;

  const prevCols = pttDisplayWidth(prev);

  // Preserve standalone bracketed headings and short key-value lines (`薪資：150萬`).
  if (SECTION_BRACKET_ONLY_RE.test(prevTrim)) return false;
  if (prevCols < 52 && isShortKeyValuePrefix(prevTrim)) return false;

  const baseMin = ctx.inQuote ? 48 : 52;
  const sentenceEndMin = ctx.inQuote ? 58 : 62;
  const wrapTarget = ctx.inQuote ? 64 : 68;

  // Lines ending a sentence (`。！？!?…`) are joined ONLY when clearly hitting the BBS right margin.
  if (SENTENCE_END_RE.test(prev)) {
    if (prevCols >= sentenceEndMin) return true;
    if (ctx.paraWrapCol >= sentenceEndMin && prevCols >= ctx.paraWrapCol - 6 && prevCols >= 52) return true;
    return false;
  }

  // Lines ending with explicit continuation punctuation (`，、；,`) can safely unwrap even at manual ~32-50 col wraps
  // without ever mashing unpunctuated short thoughts together.
  if (CONTINUATION_PUNCT_RE.test(prev)) {
    return prevCols >= 32;
  }

  // Mid-clause / mid-word wrap: unwrap when near BBS terminal width, when the next token would have overflowed
  // the wrap margin (inverse word-wrap), or when consistent with an obviously hard-wrapped paragraph.
  if (prevCols >= baseMin) return true;
  const nextFirstCols = firstTokenDisplayWidth(next);
  if (prevCols >= 38 && prevCols + 1 + nextFirstCols >= wrapTarget) return true;
  if (ctx.paraWrapCol >= 54 && prevCols >= Math.max(40, ctx.paraWrapCol - 10)) return true;

  return false;
}

/** Chooses the cleanest join separator (`' '` or `''`) between two unwrapped PTT lines. */
export function pttReflowJoinSeparator(prevRaw: string, nextRaw: string): '' | ' ' {
  const hadTrailingSpace = /[ \t]+$/.test(prevRaw);
  const prev = prevRaw.trimEnd();
  const next = nextRaw.trimStart();
  if (!prev || !next) return '';
  if (ASCII_JOIN_END_RE.test(prev) && ASCII_JOIN_START_RE.test(next)) return ' ';
  if (
    hadTrailingSpace &&
    ((ASCII_END_RE.test(prev) && NON_ASCII_START_RE.test(next)) ||
      (NON_ASCII_END_RE.test(prev) && ASCII_START_RE.test(next)))
  ) {
    return ' ';
  }
  return '';
}

/** Reflows an array of plain-text lines belonging to a single PTT paragraph. */
export function reflowPttPlainLines(lines: readonly string[], opts?: { inQuote?: boolean }): string[] {
  if (lines.length < 2) return [...lines];
  if (isPttStructuredBlock(lines)) return [...lines];

  const paraWrapCol = computeParagraphWrapCol(lines);
  const out: string[] = [lines[0]];
  let prevRaw = lines[0];

  for (let i = 1; i < lines.length; i++) {
    const nextRaw = lines[i];
    if (shouldJoinPttLines(prevRaw, nextRaw, { paraWrapCol, inQuote: opts?.inQuote })) {
      const sep = pttReflowJoinSeparator(prevRaw, nextRaw);
      out[out.length - 1] = `${out[out.length - 1].trimEnd()}${sep}${nextRaw.trimStart()}`;
    } else {
      out.push(nextRaw);
    }
    prevRaw = nextRaw;
  }
  return out;
}

function inlineNodesToPlainText(nodes: readonly JSONNode[]): string {
  let out = '';
  for (const n of nodes) {
    if (n.type === 'text' && typeof n.text === 'string') out += n.text;
  }
  return out;
}

function lineHasBgStyle(nodes: readonly JSONNode[]): boolean {
  const bgs = new Set<string>();
  for (const n of nodes) {
    if (n.type !== 'text' || !n.text || !Array.isArray(n.marks)) continue;
    const ptt = n.marks.find((m) => m.type === 'pttStyle');
    const bg = ptt ? sanitizePttStyleAttrs(ptt.attrs)?.bg : undefined;
    if (!bg) continue;
    // Space-painted ANSI pixel art (`\x1b[41m  \x1b[m`) uses whitespace-only runs with background colors.
    if (!n.text.trim()) return true;
    bgs.add(bg);
    if (bgs.size >= 2) return true;
  }
  return false;
}

function lineHasInlineImage(nodes: readonly JSONNode[], isImageUrl?: (raw: string) => boolean): boolean {
  for (const n of nodes) {
    if (n.type === 'image' || n.type === 'photo') return true;
    if (!isImageUrl || n.type !== 'text' || typeof n.text !== 'string') continue;
    const link = n.marks?.find((m) => m.type === 'link' && typeof m.attrs?.href === 'string');
    if (link && isImageUrl(String(link.attrs?.href ?? ''))) return true;
    BARE_URL_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = BARE_URL_RE.exec(n.text)) !== null) {
      if (isImageUrl(m[0])) return true;
    }
  }
  return false;
}

function cloneTrimEnd(nodes: readonly JSONNode[]): JSONNode[] {
  const out = nodes.map((n) => ({ ...n }));
  for (let i = out.length - 1; i >= 0; i--) {
    const n = out[i];
    if (n.type !== 'text' || typeof n.text !== 'string') break;
    const trimmed = n.text.replace(/[ \t]+$/, '');
    if (trimmed) {
      n.text = trimmed;
      break;
    }
    out.pop();
  }
  return out;
}

function cloneTrimStart(nodes: readonly JSONNode[]): JSONNode[] {
  const out = nodes.map((n) => ({ ...n }));
  while (out.length) {
    const n = out[0];
    if (n.type !== 'text' || typeof n.text !== 'string') break;
    const trimmed = n.text.replace(/^[ \t]+/, '');
    if (trimmed) {
      n.text = trimmed;
      break;
    }
    out.shift();
  }
  return out;
}

function nodePttBg(node: JSONNode | undefined): PttStyleAttrs['bg'] | undefined {
  if (!node || node.type !== 'text' || !Array.isArray(node.marks)) return undefined;
  const mark = node.marks.find((m) => m.type === 'pttStyle');
  return mark ? sanitizePttStyleAttrs(mark.attrs)?.bg : undefined;
}

/** Splits paragraph inline children into lines on both `hardBreak` nodes and any literal `\r`/`\n` inside text nodes. */
function splitParagraphChildrenToLines(children: readonly JSONNode[] | undefined): JSONNode[][] {
  if (!children?.length) return [];
  const lines: JSONNode[][] = [[]];
  for (const child of children) {
    if (child.type === 'hardBreak') {
      lines.push([]);
      continue;
    }
    if (child.type === 'text' && typeof child.text === 'string' && /[\r\n]/.test(child.text)) {
      const parts = child.text.split(/\r\n|\r|\n/);
      parts.forEach((part, idx) => {
        if (idx > 0) lines.push([]);
        if (part) lines[lines.length - 1].push({ ...child, text: part });
      });
      continue;
    }
    lines[lines.length - 1].push(child);
  }
  return lines;
}

/**
 * Reflows an array of TipTap inline lines belonging to a single PTT paragraph, preserving all marks
 * (`pttStyle`, `link`, `bold`, `italic`, `code`, `strike`) and keeping inline-image lines intact.
 */
export function reflowPttInlineLines(
  lines: readonly JSONNode[][],
  opts?: { inQuote?: boolean; isImageUrl?: (raw: string) => boolean },
): JSONNode[][] {
  if (lines.length < 2) return lines.map((ln) => [...ln]);

  const plainLines = lines.map(inlineNodesToPlainText);
  let multiBgLineCount = 0;
  for (const ln of lines) {
    if (lineHasBgStyle(ln)) multiBgLineCount++;
  }
  if (isPttStructuredBlock(plainLines, { multiBgLineCount })) {
    return lines.map((ln) => [...ln]);
  }

  const paraWrapCol = computeParagraphWrapCol(plainLines);
  const imageFlags = lines.map((ln) => lineHasInlineImage(ln, opts?.isImageUrl));
  const out: JSONNode[][] = [[...lines[0]]];
  let prevRaw = plainLines[0];
  let prevHadImage = imageFlags[0];

  for (let i = 1; i < lines.length; i++) {
    const nextRaw = plainLines[i];
    const nextHasImage = imageFlags[i];
    if (
      !prevHadImage &&
      !nextHasImage &&
      shouldJoinPttLines(prevRaw, nextRaw, { paraWrapCol, inQuote: opts?.inQuote })
    ) {
      const sep = pttReflowJoinSeparator(prevRaw, nextRaw);
      const left = cloneTrimEnd(out[out.length - 1]);
      const right = cloneTrimStart(lines[i]);
      if (sep === ' ' && left.length && right.length) {
        const leftBg = nodePttBg(left[left.length - 1]);
        const rightBg = nodePttBg(right[0]);
        if (leftBg && leftBg === rightBg) {
          left.push({ type: 'text', text: ' ', marks: [{ type: 'pttStyle', attrs: { bg: leftBg } }] });
        } else {
          left.push({ type: 'text', text: ' ' });
        }
      }
      out[out.length - 1] = [...left, ...right];
    } else {
      out.push([...lines[i]]);
    }
    prevRaw = nextRaw;
    prevHadImage = nextHasImage;
  }
  return out;
}

function joinInlineLinesWithHardBreaks(lines: readonly JSONNode[][]): JSONNode[] {
  const content: JSONNode[] = [];
  lines.forEach((line, idx) => {
    if (idx > 0) content.push({ type: 'hardBreak' });
    for (const node of line) content.push(node);
  });
  return content;
}

/**
 * Losslessly reflows legacy PTT BBS hard-wrapped line breaks across a TipTap `JSONNode` document
 * (operating inside `paragraph` blocks, including those nested inside `blockquote` and list items),
 * returning a new document with all real paragraph boundaries, inline images, links, and `pttStyle` marks intact.
 */
export function reflowPttDoc(
  doc: JSONNode,
  opts?: { isImageUrl?: (raw: string) => boolean },
): JSONNode {
  const walk = (node: JSONNode, inQuote: boolean): JSONNode => {
    if (node.type === 'codeBlock') return node;
    if (node.type === 'paragraph') {
      if (!node.content?.length) return node;
      const lines = splitParagraphChildrenToLines(node.content);
      if (lines.length < 2) return node;
      const reflowed = reflowPttInlineLines(lines, { inQuote, isImageUrl: opts?.isImageUrl });
      // Return original reference unchanged if no line breaks were removed.
      if (reflowed.length === lines.length) return node;
      return { ...node, content: joinInlineLinesWithHardBreaks(reflowed) };
    }
    if (!node.content?.length) return node;
    const nextInQuote = inQuote || node.type === 'blockquote';
    let changed = false;
    const nextContent = node.content.map((child) => {
      const mapped = walk(child, nextInQuote);
      if (mapped !== child) changed = true;
      return mapped;
    });
    return changed ? { ...node, content: nextContent } : node;
  };
  return walk(doc, false);
}
