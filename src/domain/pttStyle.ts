import type { JSONNode } from './types';

/**
 * Pure PTT BBS text style helpers (ANSI colors + highlight/bold).
 * Maps PTT's `www.ptt.cc` `<span class="f0..f7 b0..b7 hl">` classes and raw BBS ANSI SGR codes
 * (`\x1b[1;33m...\x1b[m`) into strictly allowlisted TipTap/ProseMirror `pttStyle` marks.
 */

export type PttFgColor = 'f0' | 'f1' | 'f2' | 'f3' | 'f4' | 'f5' | 'f6' | 'f7';
export type PttBgColor = 'b0' | 'b1' | 'b2' | 'b3' | 'b4' | 'b5' | 'b6' | 'b7';

export interface PttStyleAttrs {
  fg?: PttFgColor;
  bg?: PttBgColor;
  hl?: true;
}

const VALID_FG = new Set<string>(['f0', 'f1', 'f2', 'f3', 'f4', 'f5', 'f6', 'f7']);
const VALID_BG = new Set<string>(['b0', 'b1', 'b2', 'b3', 'b4', 'b5', 'b6', 'b7']);

/**
 * Validates and normalizes `pttStyle` mark attributes against the strict PTT ANSI allowlist.
 * Returns `null` when no effective visual style remains (e.g. plain `f7` on default background).
 */
export function sanitizePttStyleAttrs(raw: Record<string, unknown> | PttStyleAttrs | null | undefined): PttStyleAttrs | null {
  if (!raw || typeof raw !== 'object') return null;
  const rawFg = typeof raw.fg === 'string' && VALID_FG.has(raw.fg) ? (raw.fg as PttFgColor) : undefined;
  const rawBg = typeof raw.bg === 'string' && VALID_BG.has(raw.bg) ? (raw.bg as PttBgColor) : undefined;
  const hl = raw.hl === true ? true : undefined;

  // `f7` is PTT's default text color; only keep it explicitly when paired with a dark background (`b0`..`b6`).
  const fg = rawFg === 'f7' && (!rawBg || rawBg === 'b7') ? undefined : rawFg;
  if (!fg && !rawBg && !hl) return null;

  return {
    ...(fg ? { fg } : {}),
    ...(rawBg ? { bg: rawBg } : {}),
    ...(hl ? { hl: true } : {}),
  };
}

/**
 * Parses raw PTT class tokens (`"f3 b4 hl"` or `"ptt-f3 ptt-b4 ptt-hl"`) WITHOUT dropping `f7`,
 * so nested `<span class="f7">` can explicitly reset an inherited parent foreground color before sanitization.
 */
export function parseRawPttSpanClasses(classAttr: string | undefined | null): PttStyleAttrs | null {
  if (!classAttr) return null;
  let fg: PttFgColor | undefined;
  let bg: PttBgColor | undefined;
  let hl: true | undefined;
  for (const rawToken of classAttr.trim().split(/\s+/)) {
    const token = rawToken.startsWith('ptt-') ? rawToken.slice(4) : rawToken;
    if (VALID_FG.has(token)) fg = token as PttFgColor;
    else if (VALID_BG.has(token)) bg = token as PttBgColor;
    else if (token === 'hl') hl = true;
  }
  if (!fg && !bg && !hl) return null;
  return {
    ...(fg ? { fg } : {}),
    ...(bg ? { bg } : {}),
    ...(hl ? { hl: true } : {}),
  };
}

/** Parses PTT web HTML class list (e.g. `"f3 b4 hl"`) into sanitized `PttStyleAttrs`. */
export function parsePttSpanClasses(classAttr: string | undefined | null): PttStyleAttrs | null {
  return sanitizePttStyleAttrs(parseRawPttSpanClasses(classAttr));
}

/**
 * Merges a child PTT style onto an inherited parent style (matching CSS span inheritance on `www.ptt.cc`).
 * Preserves explicit child `fg: 'f7'` so `<span class="f3">A<span class="f7">B</span></span>` resets `B` to default
 * and `<span class="b4 f3">A<span class="f7">B</span></span>` switches `B` to white on blue.
 */
export function mergePttStyles(parent: PttStyleAttrs | null, child: PttStyleAttrs | null): PttStyleAttrs | null {
  if (!parent) return sanitizePttStyleAttrs(child);
  if (!child) return sanitizePttStyleAttrs(parent);
  return sanitizePttStyleAttrs({
    fg: child.fg ?? parent.fg,
    bg: child.bg ?? parent.bg,
    hl: child.hl || parent.hl ? true : undefined,
  });
}

/** Returns the exact allowlisted CSS class string for a `pttStyle` mark (or `''` if empty/invalid). */
export function pttStyleClassName(raw: Record<string, unknown> | PttStyleAttrs | null | undefined): string {
  const clean = sanitizePttStyleAttrs(raw);
  if (!clean) return '';
  const cls = ['ptt-s'];
  if (clean.fg) cls.push(`ptt-${clean.fg}`);
  if (clean.bg) cls.push(`ptt-${clean.bg}`);
  if (clean.hl) cls.push('ptt-hl');
  return cls.join(' ');
}

/** Returns the compact `data-ptt-style` attribute token (e.g. `"f3 b4 hl"`) for clipboard / TipTap round-tripping. */
export function pttStyleDataToken(raw: Record<string, unknown> | PttStyleAttrs | null | undefined): string {
  const clean = sanitizePttStyleAttrs(raw);
  if (!clean) return '';
  return [clean.fg, clean.bg, clean.hl ? 'hl' : ''].filter(Boolean).join(' ');
}

/** Returns true if a TipTap `JSONNode` document contains at least one valid `pttStyle` mark. */
export function docHasPttStyle(doc: JSONNode | null | undefined): boolean {
  if (!doc) return false;
  let found = false;
  const visit = (node: JSONNode) => {
    if (found) return;
    if (node.type === 'text' && Array.isArray(node.marks)) {
      if (node.marks.some((m) => m.type === 'pttStyle' && sanitizePttStyleAttrs(m.attrs) !== null)) {
        found = true;
        return;
      }
    }
    if (Array.isArray(node.content)) {
      for (const child of node.content) visit(child);
    }
  };
  visit(doc);
  return found;
}

const USER_ONLY_NODE_TYPES = new Set(['cardLink', 'taskList', 'taskItem', 'heading', 'codeBlock']);

/** Returns true if `doc` contains user-authored rich structures that should never be overwritten by a PTT style upgrade. */
export function docHasUserEdits(doc: JSONNode | null | undefined): boolean {
  if (!doc) return false;
  let found = false;
  const visit = (node: JSONNode) => {
    if (found) return;
    if (USER_ONLY_NODE_TYPES.has(node.type)) {
      found = true;
      return;
    }
    if (node.type === 'text' && Array.isArray(node.marks)) {
      if (node.marks.some((m) => m.type === 'hidden')) {
        found = true;
        return;
      }
    }
    if (Array.isArray(node.content)) {
      for (const child of node.content) visit(child);
    }
  };
  visit(doc);
  return found;
}

export interface PttStyledRun {
  text: string;
  style?: PttStyleAttrs | null;
  href?: string;
  bold?: boolean;
  italic?: boolean;
  strike?: boolean;
}

function sameStyle(a: PttStyleAttrs | null | undefined, b: PttStyleAttrs | null | undefined): boolean {
  return (a?.fg ?? '') === (b?.fg ?? '') && (a?.bg ?? '') === (b?.bg ?? '') && !!a?.hl === !!b?.hl;
}

function buildMarksForRun(run: PttStyledRun): NonNullable<JSONNode['marks']> | undefined {
  const marks: NonNullable<JSONNode['marks']> = [];
  if (run.bold) marks.push({ type: 'bold' });
  if (run.italic) marks.push({ type: 'italic' });
  if (run.strike) marks.push({ type: 'strike' });
  const style = sanitizePttStyleAttrs(run.style);
  if (style) marks.push({ type: 'pttStyle', attrs: style as unknown as Record<string, unknown> });
  if (run.href) marks.push({ type: 'link', attrs: { href: run.href } });
  return marks.length ? marks : undefined;
}

function appendRun(line: PttStyledRun[], run: PttStyledRun) {
  if (!run.text) return;
  const prev = line.at(-1);
  if (
    prev &&
    prev.href === run.href &&
    !!prev.bold === !!run.bold &&
    !!prev.italic === !!run.italic &&
    !!prev.strike === !!run.strike &&
    sameStyle(prev.style, run.style)
  ) {
    prev.text += run.text;
    return;
  }
  line.push({ ...run });
}

function linePlainText(line: readonly PttStyledRun[]): string {
  return line.map((r) => r.text).join('');
}

function trimTrailingSpaces(line: PttStyledRun[]): PttStyledRun[] {
  const out = line.map((r) => ({ ...r }));
  while (out.length) {
    const last = out[out.length - 1];
    const trimmed = last.text.replace(/[ \t]+$/, '');
    if (trimmed) {
      last.text = trimmed;
      break;
    }
    out.pop();
  }
  return out;
}

/** Strips a leading PTT quote marker (`:` plus optional single space) across the start of styled runs. */
function stripQuotePrefix(line: PttStyledRun[]): PttStyledRun[] {
  const out = line.map((r) => ({ ...r }));
  let strippedColon = false;
  let strippedSpace = false;
  while (out.length && (!strippedColon || !strippedSpace)) {
    const head = out[0];
    if (!head.text) {
      out.shift();
      continue;
    }
    if (!strippedColon) {
      if (head.text.startsWith(':')) {
        head.text = head.text.slice(1);
        strippedColon = true;
        if (!head.text) {
          out.shift();
          continue;
        }
      } else {
        break;
      }
    }
    if (strippedColon && !strippedSpace) {
      if (head.text.startsWith(' ')) {
        head.text = head.text.slice(1);
      }
      strippedSpace = true;
      if (!head.text) out.shift();
    }
  }
  return out;
}

function runsToInlineNodes(lines: PttStyledRun[][]): JSONNode[] {
  const content: JSONNode[] = [];
  lines.forEach((line, lIdx) => {
    if (lIdx > 0) content.push({ type: 'hardBreak' });
    for (const run of line) {
      if (!run.text) continue;
      const marks = buildMarksForRun(run);
      content.push(marks ? { type: 'text', text: run.text, marks } : { type: 'text', text: run.text });
    }
  });
  return content;
}

const MAX_PTT_DOC_CHARS = 8_000;
/** Caps serialized styled doc JSON so heavy single-char ANSI art cannot blow past D1/cache limits. */
const MAX_PTT_DOC_RUNS = 1_200;
const MAX_PTT_DOC_JSON_BYTES = 96 * 1024;

/**
 * Converts styled PTT lines into a TipTap `JSONNode` document (`paragraph` with `hardBreak`s and `blockquote` for `: ` lines),
 * preserving all allowlisted `pttStyle` marks and links while collapsing excessive blank lines and capping length & JSON size.
 */
export function buildPttStyledDoc(rawLines: PttStyledRun[][]): { doc: JSONNode; hasStyles: boolean } {
  const lines: PttStyledRun[][] = [];
  let remaining = MAX_PTT_DOC_CHARS;
  let runCount = 0;
  let blankStreak = 0;

  for (const rawLine of rawLines) {
    if (remaining <= 0) break;
    const cleaned = trimTrailingSpaces(rawLine);
    const plain = linePlainText(cleaned);
    if (!plain.trim()) {
      if (!lines.length) continue;
      blankStreak++;
      if (blankStreak <= 1) lines.push([]);
      continue;
    }
    blankStreak = 0;
    const bounded: PttStyledRun[] = [];
    for (const run of cleaned) {
      if (remaining <= 0) break;
      const slice = run.text.length <= remaining ? run.text : run.text.slice(0, remaining);
      remaining -= slice.length;
      // Once past the run cap (heavy ANSI art), collapse remaining runs into plain text so articles never bloat or drop.
      const nextRun: PttStyledRun = runCount >= MAX_PTT_DOC_RUNS ? { text: slice, href: run.href } : { ...run, text: slice };
      const prevLen = bounded.length;
      appendRun(bounded, nextRun);
      if (bounded.length > prevLen) runCount++;
    }
    if (bounded.length) {
      lines.push(bounded);
      remaining = Math.max(0, remaining - 1);
    }
  }
  while (lines.length && !lines[lines.length - 1].length) lines.pop();

  const buildBlocks = (inputLines: PttStyledRun[][]): JSONNode[] => {
    const blocks: JSONNode[] = [];
    let i = 0;
    while (i < inputLines.length) {
      if (!inputLines[i].length) {
        i++;
        continue;
      }
      const isQuoteLine = (ln: PttStyledRun[]) => /^:(?:\s|$)/.test(linePlainText(ln));
      if (isQuoteLine(inputLines[i])) {
        const quotedLines: PttStyledRun[][] = [];
        while (i < inputLines.length && inputLines[i].length && isQuoteLine(inputLines[i])) {
          quotedLines.push(stripQuotePrefix(inputLines[i]));
          i++;
        }
        const inline = runsToInlineNodes(quotedLines);
        blocks.push({
          type: 'blockquote',
          content: [inline.length ? { type: 'paragraph', content: inline } : { type: 'paragraph' }],
        });
        continue;
      }
      const paraLines: PttStyledRun[][] = [];
      while (i < inputLines.length && inputLines[i].length && !isQuoteLine(inputLines[i])) {
        paraLines.push(inputLines[i]);
        i++;
      }
      const inline = runsToInlineNodes(paraLines);
      blocks.push(inline.length ? { type: 'paragraph', content: inline } : { type: 'paragraph' });
    }
    return blocks;
  };

  const blocks = buildBlocks(lines);
  const doc: JSONNode = {
    type: 'doc',
    content: blocks.length ? blocks : [{ type: 'paragraph' }],
  };

  // Guard against oversized JSON (e.g. hundreds of long links + styled fragments) by stripping style marks gracefully.
  if (JSON.stringify(doc).length > MAX_PTT_DOC_JSON_BYTES) {
    const plainLines = lines.map((ln) => (ln.length ? [{ text: linePlainText(ln) }] : []));
    const fallbackBlocks = buildBlocks(plainLines);
    return {
      doc: { type: 'doc', content: fallbackBlocks.length ? fallbackBlocks : [{ type: 'paragraph' }] },
      hasStyles: false,
    };
  }
  return { doc, hasStyles: docHasPttStyle(doc) };
}

const ANSI_SGR_RE = /\x1b\[([0-9;]*)m/g;
// Strip all non-SGR CSI escape sequences (including `M`), plus incomplete trailing ESC fragments from truncation.
const ANSI_NON_SGR_RE = /\x1b\[[0-9;?]*[A-Za-ln-z]/g;
const ANSI_TRAILING_INCOMPLETE_RE = /\x1b(?:\[[0-9;?]*)?$/;
const FG_CODES: readonly PttFgColor[] = ['f0', 'f1', 'f2', 'f3', 'f4', 'f5', 'f6', 'f7'];
const BG_CODES: readonly PttBgColor[] = ['b0', 'b1', 'b2', 'b3', 'b4', 'b5', 'b6', 'b7'];

/** Returns true if a string contains at least one ANSI escape sequence (`\x1b[`). */
export function hasPttAnsiCodes(raw: string): boolean {
  return /\x1b\[/.test(raw);
}

/**
 * Parses raw PTT BBS text containing ANSI SGR sequences (`\x1b[1;33m...\x1b[m`) into both a styled TipTap `JSONNode`
 * document and clean Markdown (with all ANSI control sequences stripped).
 */
export function parsePttAnsiText(raw: string): { doc: JSONNode; markdown: string; hasStyles: boolean } {
  const normalized = raw
    .replace(/\r\n?/g, '\n')
    .replace(ANSI_NON_SGR_RE, '')
    .replace(ANSI_TRAILING_INCOMPLETE_RE, '');
  let fg: PttFgColor | undefined;
  let bg: PttBgColor | undefined;
  let hl: true | undefined;

  const lines: PttStyledRun[][] = [[]];
  const pushText = (chunk: string) => {
    const cleanChunk = chunk.replace(/\x1b/g, '');
    if (!cleanChunk) return;
    const style = sanitizePttStyleAttrs({ fg, bg, hl });
    const parts = cleanChunk.split('\n');
    parts.forEach((part, idx) => {
      if (idx > 0) lines.push([]);
      if (part) appendRun(lines[lines.length - 1], { text: part, style });
    });
  };

  let cursor = 0;
  ANSI_SGR_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = ANSI_SGR_RE.exec(normalized)) !== null) {
    pushText(normalized.slice(cursor, m.index));
    cursor = m.index + m[0].length;
    const params = m[1] === '' ? [0] : m[1].split(';').map((s) => (s === '' ? 0 : Number(s)));
    for (let idx = 0; idx < params.length; idx++) {
      const code = params[idx];
      if (!Number.isFinite(code) || code === 0) {
        fg = undefined;
        bg = undefined;
        hl = undefined;
      } else if (code === 38 || code === 48) {
        // Skip 256-color (`38;5;n`) and 24-bit RGB (`38;2;r;g;b`) extended color sub-params so they aren't parsed as SGR codes.
        const mode = params[idx + 1];
        if (mode === 5) idx += 2;
        else if (mode === 2) idx += 4;
      } else if (code === 1) {
        hl = true;
      } else if (code === 22) {
        hl = undefined;
      } else if (code >= 30 && code <= 37) {
        fg = FG_CODES[code - 30];
      } else if (code === 39) {
        fg = undefined;
      } else if (code >= 40 && code <= 47) {
        bg = BG_CODES[code - 40];
      } else if (code === 49) {
        bg = undefined;
      } else if (code >= 90 && code <= 97) {
        fg = FG_CODES[code - 90];
        hl = true;
      } else if (code >= 100 && code <= 107) {
        bg = BG_CODES[code - 100];
      }
    }
  }
  pushText(normalized.slice(cursor));

  const { doc, hasStyles } = buildPttStyledDoc(lines);
  const plainLines = normalized
    .replace(ANSI_SGR_RE, '')
    .replace(/\x1b/g, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
    .split('\n')
    .map((line) => (/^:(?:\s|$)/.test(line) ? `> ${line.replace(/^:\s?/, '')}` : line));
  const markdown = plainLines.join('\n').trim().slice(0, MAX_PTT_DOC_CHARS);
  return { doc, markdown, hasStyles };
}
