import { strFromU8, Unzip, UnzipInflate, UnzipPassThrough } from 'fflate';
import type { CardIndex } from './cardIndex';
import { isEmptyDoc } from './content';
import { isDateKey, isTimeKey, parseDateKey } from './dates';
import type { Entry } from './entry';
import { fromMarkdown, type LinkResolver } from './markdownIn';
import { parseRepeat } from './repeat';

/** One file to bring in: its path (folders kept, for a zip) and its words. */
export interface TextFile {
  path: string;
  text: string;
  /** When the file was last changed, for a note whose front matter doesn't say when it was written. */
  modified?: number;
}

/** Files read as notes: Markdown, and plain text, which reads the same. */
export const IMPORTABLE = /\.(md|markdown|mdown|txt)$/i;
/** More files than this in one go is more likely a mistake than a notebook. */
export const IMPORT_LIMIT = 5000;
/** Maximum total uncompressed text read from one zip archive, to protect browser memory. */
export const MAX_ZIP_BYTES = 100 * 1024 * 1024;

function isSafeArchivePath(name: string): boolean {
  if (!name || name.includes('\0')) return false;
  if (name.startsWith('/') || name.startsWith('\\') || /^[A-Za-z]:/.test(name)) return false;
  return !name.split(/[/\\]/).some((part) => part === '..');
}

/** The Markdown and text files in a zip, like an export from this app, Obsidian or Bear. Hidden files and macOS's extras are left out. */
export function filesFromZip(bytes: Uint8Array, { maxFiles = IMPORT_LIMIT, maxBytes = MAX_ZIP_BYTES } = {}): TextFile[] {
  const hidden = (name: string) => name.split(/[/\\]/).some((part) => part.startsWith('.') || part === '__MACOSX');
  let count = 0;
  let total = 0;
  let limitErr: Error | null = null;
  const out: TextFile[] = [];

  const uz = new Unzip();
  uz.register(UnzipPassThrough);
  uz.register(UnzipInflate);
  uz.onfile = (file) => {
    if (limitErr) return;
    if (file.compression !== 0 && file.compression !== 8) return;
    if (!isSafeArchivePath(file.name) || !IMPORTABLE.test(file.name) || hidden(file.name)) return;
    count++;
    if (count > maxFiles) {
      limitErr = new Error(`That archive has more than ${maxFiles.toLocaleString()} notes.`);
      return;
    }
    if (typeof file.originalSize === 'number' && total + file.originalSize > maxBytes) {
      limitErr = new Error('That archive is too large to import at once.');
      return;
    }
    const chunks: Uint8Array[] = [];
    let entryBytes = 0;
    file.ondata = (err, chunk, final) => {
      if (limitErr) return;
      if (err) {
        limitErr = err;
        return;
      }
      if (chunk.byteLength > 0) {
        total += chunk.byteLength;
        if (total > maxBytes) {
          limitErr = new Error('That archive is too large to import at once.');
          file.terminate();
          return;
        }
        chunks.push(chunk);
        entryBytes += chunk.byteLength;
      }
      if (final) {
        const joined = chunks.length === 1 ? chunks[0] : new Uint8Array(entryBytes);
        if (chunks.length !== 1) {
          let offset = 0;
          for (const c of chunks) {
            joined.set(c, offset);
            offset += c.byteLength;
          }
        }
        out.push({ path: file.name, text: strFromU8(joined) });
      }
    };
    file.start();
  };
  const CHUNK = 8192;
  if (bytes.length === 0) {
    uz.push(bytes, true);
  } else {
    for (let off = 0; off < bytes.length && !limitErr; off += CHUNK) {
      const end = Math.min(off + CHUNK, bytes.length);
      uz.push(bytes.subarray(off, end), end === bytes.length);
    }
  }
  if (limitErr) throw limitErr;
  return out;
}

type Field = string | string[];

/** A quoted value as written, or the value with its quotes taken off. */
function scalar(raw: string): string {
  const v = raw.trim();
  if (v.startsWith('"') && v.endsWith('"') && v.length > 1) {
    try {
      return String(JSON.parse(v));
    } catch {
      return v.slice(1, -1);
    }
  }
  if (v.startsWith("'") && v.endsWith("'") && v.length > 1) return v.slice(1, -1).replace(/''/g, "'");
  return v;
}

/** `[a, "b, c"]` as its items. */
function inlineList(raw: string): string[] {
  const items = raw.trim().slice(1, -1).match(/\s*("(?:[^"\\]|\\.)*"|'(?:[^']|'')*'|[^,]+)/g) ?? [];
  return items.map(scalar).filter(Boolean);
}

/**
 * The fields at the top of a Markdown file, between `---` lines, and the rest of it. Only the simple YAML that
 * notes apps write: `key: value`, quoted or not, and lists as `[a, b]` or as `- a` lines under the key.
 */
export function splitFrontMatter(text: string): { fields: Record<string, Field>; body: string } {
  const src = text.replace(/^﻿/, '').replace(/\r\n?/g, '\n');
  const lines = src.split('\n');
  if (lines[0].trim() !== '---') return { fields: {}, body: src };
  const end = lines.findIndex((l, i) => i > 0 && (l.trim() === '---' || l.trim() === '...'));
  if (end < 0) return { fields: {}, body: src };

  const fields: Record<string, Field> = {};
  let listKey: string | null = null;
  for (const line of lines.slice(1, end)) {
    const item = line.match(/^\s*-\s+(.*)$/);
    if (item && listKey) {
      (fields[listKey] as string[]).push(scalar(item[1]));
      continue;
    }
    const pair = line.match(/^([\w-]+)\s*:\s*(.*)$/);
    if (!pair) continue;
    const key = pair[1].toLowerCase();
    const value = pair[2].trim();
    listKey = null;
    if (!value) {
      fields[key] = [];
      listKey = key;
    } else fields[key] = value.startsWith('[') && value.endsWith(']') ? inlineList(value) : scalar(value);
  }
  return { fields, body: lines.slice(end + 1).join('\n') };
}

const one = (f: Field | undefined): string | undefined => (Array.isArray(f) ? f[0] : f)?.trim() || undefined;
const many = (f: Field | undefined): string[] => (f === undefined ? [] : Array.isArray(f) ? f : f.split(/[,\s]+/));

/** A tag as notes apps write it, without its `#`. */
const tagName = (t: string) => t.trim().replace(/^#/, '').trim();

/** A moment written as a date (`2026-11-18`, that day at noon here) or a date and time; never later than now. */
function moment(value: string | undefined, now: number): number | undefined {
  if (!value) return undefined;
  const at = isDateKey(value) ? parseDateKey(value).getTime() : Date.parse(value);
  return Number.isFinite(at) && at > 0 ? Math.min(at, now) : undefined;
}

/** Strips Notion's trailing 32-hex-character page ID from exported filenames/titles (e.g. `Roadmap 1a2b...3f4e` → `Roadmap`). */
export function stripNotionUuid(name: string): string {
  return name.replace(/\s+[0-9a-f]{32}$/i, '').trim() || name;
}

/** Whether a path looks like a Notion Markdown export (contains a 32-hex-character UUID suffix on a file or folder). */
export function hasNotionUuid(path: string): boolean {
  return path
    .replace(/\\/g, '/')
    .split('/')
    .some((seg) => /\s+[0-9a-f]{32}(?:\.[^.]+)?$/i.test(seg));
}

const baseName = (path: string) => stripNotionUuid(path.split('/').pop()!.replace(IMPORTABLE, ''));

/** Strips an optional Markdown image title (`"caption"` or `'caption'`) from a `![alt](target "title")` inner string. */
function stripMdTitle(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith('<')) {
    const close = trimmed.indexOf('>');
    if (close > 0) return trimmed.slice(1, close).trim();
  }
  const quote = trimmed.at(-1);
  if ((quote === '"' || quote === "'") && trimmed.length >= 3) {
    const open = trimmed.lastIndexOf(quote, trimmed.length - 2);
    if (open > 0 && /\s/.test(trimmed[open - 1])) {
      return trimmed.slice(0, open).trim();
    }
  }
  return trimmed;
}

const MAX_EMBED_TARGET_LEN = 2048;

/** Replaces `![alt](target)` with balanced parentheses (handles filenames like `Screenshot (1).png`). */
function replaceMdEmbeds(segment: string, onMatch: (whole: string, target: string) => string): string {
  const lastClose = segment.lastIndexOf(')');
  if (lastClose < 0) return segment;
  let out = '';
  let i = 0;
  while (i < segment.length) {
    const start = segment.indexOf('![', i);
    if (start < 0 || start >= lastClose) {
      out += segment.slice(i);
      break;
    }
    const altEnd = segment.indexOf('](', start + 2);
    if (altEnd < 0 || altEnd + 2 > lastClose) {
      out += segment.slice(i);
      break;
    }
    // Scan balanced parentheses for the target (bounded to avoid quadratic scans on malformed prose).
    let depth = 1;
    let j = altEnd + 2;
    const scanEnd = Math.min(segment.length, altEnd + 2 + MAX_EMBED_TARGET_LEN);
    while (j < scanEnd && depth > 0) {
      const ch = segment[j];
      if (ch === '\\' && j + 1 < scanEnd) {
        j += 2;
        continue;
      }
      if (ch === '(') depth++;
      else if (ch === ')') depth--;
      j++;
    }
    if (depth !== 0) {
      out += segment.slice(i, altEnd + 2);
      i = altEnd + 2;
      continue;
    }
    out += segment.slice(i, start);
    const whole = segment.slice(start, j);
    const target = stripMdTitle(segment.slice(altEnd + 2, j - 1));
    out += onMatch(whole, target);
    i = j;
  }
  return out;
}

/**
 * Extracts local image/file embeds (`![alt](path)` and Obsidian `![[file.png]]`) relative to `filePath`.
 * Skips fenced/inline code blocks and URI schemes (including `attachment:` from this app's own Markdown export).
 */
export function extractLocalMediaRefs(
  markdown: string,
  filePath: string,
  hasFile?: (ref: { resolved: string; basename: string }) => boolean,
): { cleaned: string; refs: { raw: string; resolved: string; basename: string }[] } {
  const dir = filePath.includes('/') ? filePath.slice(0, filePath.lastIndexOf('/')) : '';
  const refs: { raw: string; resolved: string; basename: string }[] = [];
  const resolveRef = (rawTarget: string) => {
    let decoded = rawTarget.trim().replace(/^<|>$/g, '');
    try {
      decoded = decodeURIComponent(decoded);
    } catch {
      // Keep raw string if percent-encoding is malformed.
    }
    decoded = decoded.split('#')[0].split('?')[0].replace(/\\/g, '/').replace(/^\.\//, '');
    // Skip any URI scheme (http:, https:, data:, attachment:, mailto:, dayone-moment:, etc.).
    if (!decoded || /^[a-z][a-z0-9+.-]*:/i.test(decoded)) return null;
    const joined = dir ? `${dir}/${decoded}` : decoded;
    const stack: string[] = [];
    for (const part of joined.split('/')) {
      if (!part || part === '.') continue;
      if (part === '..') stack.pop();
      else stack.push(part);
    }
    const resolved = stack.join('/');
    const basename = stack.at(-1) ?? decoded;
    return { raw: rawTarget, resolved, basename };
  };

  const WIKI_EMBED = /!\[\[([^\]|]+)(?:\|[^\]]*)?\]\]/g;
  const processProse = (segment: string) => {
    let s = replaceMdEmbeds(segment, (whole, target) => {
      const found = resolveRef(target);
      if (!found || (hasFile && !hasFile(found))) return whole;
      refs.push(found);
      return '';
    });
    s = s.replace(WIKI_EMBED, (whole, target: string) => {
      if (!/\.[a-z0-9]{2,6}$/i.test(target.trim()) || IMPORTABLE.test(target.trim())) return whole;
      const found = resolveRef(target);
      if (!found || (hasFile && !hasFile(found))) return whole;
      refs.push(found);
      return '';
    });
    return s;
  };

  // Preserve fenced code blocks (` ``` ` / `~~~`) and inline code spans (`` `...` ``).
  const lines = markdown.split('\n');
  let fence: string | null = null;
  const outLines = lines.map((line) => {
    const trimmed = line.trimStart();
    if (!fence) {
      const open = /^(```+|~~~+)/.exec(trimmed);
      if (open) {
        fence = open[1][0].repeat(open[1].length);
        return line;
      }
    } else {
      if (trimmed.startsWith(fence) && trimmed.slice(fence.length).trim() === '') {
        fence = null;
      }
      return line;
    }
    // Split line by inline backtick spans so code inside backticks stays intact.
    return line.replace(/(`+[^`]*`+)|([^`]+)/g, (part, code: string | undefined, prose: string | undefined) =>
      code ? part : prose ? processProse(prose) : part,
    );
  });

  return { cleaned: outLines.join('\n'), refs };
}

/** The file's lines, with a first `# Heading` taken off when it's the title. */
function withoutTitleHeading(body: string): { heading: string | undefined; rest: string } {
  const lines = body.split('\n');
  const first = lines.findIndex((l) => l.trim());
  const m = first >= 0 ? lines[first].trim().match(/^#\s+(.+)$/) : null;
  if (!m) return { heading: undefined, rest: body };
  let h = m[1].trimEnd();
  let hashStart = h.length;
  while (hashStart > 0 && h[hashStart - 1] === '#') hashStart--;
  if (hashStart < h.length && (hashStart === 0 || h[hashStart - 1] === ' ' || h[hashStart - 1] === '\t')) {
    h = h.slice(0, hashStart).trimEnd();
  }
  return { heading: h.trim(), rest: lines.slice(first + 1).join('\n') };
}

/**
 * The front and the pages behind it, as this app's export and copies write them: each page under `## Page 2`,
 * `## Page 3` and so on, in order. A heading that only looks like one stays in the text.
 */
function splitPages(body: string): string[] {
  const lines = body.split('\n');
  const parts: string[][] = [[]];
  for (const line of lines) {
    const m = line.trim().match(/^##\s+Page\s+(\d+)$/i);
    if (m && Number(m[1]) === parts.length + 1) parts.push([]);
    else parts.at(-1)!.push(line);
  }
  return parts.map((p) => p.join('\n'));
}

/** What `readImport` made of the files. */
export interface ImportPlan {
  /** One entry per file, in the order given, each with the ID it'll be saved under. */
  entries: (Entry & { id: string; mediaRefs?: { raw: string; resolved: string; basename: string }[] })[];
  /** Files exported from this app whose card is already here. */
  already: number;
  /** Files with nothing in them, and tag files from this app's export. */
  skipped: number;
}

/**
 * Turns Markdown and text files into entries, one per file. The title comes from the front matter's `title`, then
 * a first `# Heading`, then the file's name. Front matter can also give `tags`, when it was written (`created` or
 * `date`) and, on a todo (`type: todo`), `status`, `due`, `time`, `start` and `repeat`, as this app's Markdown
 * export writes them; `[[links]]` reach the other files by title or name, then cards already here by title.
 */
export function readImport(
  files: TextFile[],
  index: CardIndex,
  newId: () => string,
  now = Date.now(),
  hasFile?: (ref: { resolved: string; basename: string }) => boolean,
): ImportPlan {
  const plan: ImportPlan = { entries: [], already: 0, skipped: 0 };
  const parsed = files.map((file) => {
    const { fields, body } = splitFrontMatter(file.text);
    const { heading, rest } = withoutTitleHeading(body);
    const named = one(fields.title) ?? heading;
    const title = named ?? baseName(file.path);
    // A heading that isn't the title stays in the text.
    const text = heading !== undefined && heading !== title ? body : rest;
    const type = one(fields.type)?.toLowerCase();
    const exportedId = one(fields.id);
    const isAlready = !!exportedId && (index.byId.get(exportedId)?.deleted === false || index.lockedCards.has(exportedId));
    const isTag = type === 'tag';
    const own = exportedId ? text.replace(/\n## In this stack\n[\s\S]*$/, '') : text;
    const { cleaned: ownCleaned, refs: mediaRefs } = isAlready || isTag ? { cleaned: '', refs: [] } : extractLocalMediaRefs(own, file.path, hasFile);
    const isEmpty = !isAlready && !isTag && !named?.trim() && !ownCleaned.trim() && !mediaRefs.length;
    return { file, fields, named, title, type, exportedId, isAlready, isTag, isEmpty, ownCleaned, mediaRefs, id: newId() };
  });

  // Links reach another imported file by its title or file name (or the existing card ID if already imported), before other cards here.
  const byName = new Map<string, { id: string; label: string }>();
  for (const p of parsed) {
    if (p.isTag || p.isEmpty) continue;
    const target = p.isAlready && p.exportedId
      ? { id: p.exportedId, label: index.byId.get(p.exportedId)?.title || p.title }
      : { id: p.id, label: p.title };
    for (const key of [baseName(p.file.path), p.title]) byName.set(key.toLowerCase(), target);
  }
  const existing = new Map<string, { id: string; label: string }>();
  for (const card of index.live) {
    const key = card.title.trim().toLowerCase();
    if (key && !existing.has(key)) existing.set(key, { id: card.id, label: card.title });
  }
  const resolve: LinkResolver = (raw) => {
    // Obsidian's `[[Note|shown as]]`, `[[Note#Heading]]`, and Notion UUID suffixes go to the note.
    const key = stripNotionUuid(raw.split('|')[0].split('#')[0].trim()).toLowerCase();
    return byName.get(key) ?? existing.get(key) ?? null;
  };

  for (const { file, fields, named, title, type, isAlready, isTag, isEmpty, ownCleaned, mediaRefs, id } of parsed) {
    if (isAlready) {
      plan.already++;
      continue;
    }
    if (isTag || isEmpty) {
      plan.skipped++;
      continue;
    }
    const [front, ...rest] = splitPages(ownCleaned);
    const content = fromMarkdown(front, resolve);
    const pages = rest.map((page) => fromMarkdown(page, resolve)).filter((page) => !isEmptyDoc(page));
    // A file with nothing in it but its name (and no local media embeds) is nothing to bring in.
    if (!named?.trim() && isEmptyDoc(content) && !pages.length && !mediaRefs.length) {
      plan.skipped++;
      continue;
    }

    const entry: Entry & { id: string; mediaRefs?: { raw: string; resolved: string; basename: string }[] } = {
      id,
      kind: type === 'todo' ? 'todo' : 'note',
      title: title.trim(),
      content,
      ...(pages.length ? { pages } : {}),
      ...(mediaRefs.length ? { mediaRefs } : {}),
      tags: [...new Set(many(fields.tags).map(tagName).filter(Boolean))],
      due: null,
    };
    const created = moment(one(fields.created) ?? one(fields.date), now) ?? (file.modified ? Math.min(file.modified, now) : undefined);
    if (created !== undefined) entry.createdAt = created;
    if (one(fields.template) === 'true') entry.template = true;
    if (entry.kind === 'todo') {
      const due = one(fields.due);
      if (isDateKey(due)) {
        entry.due = due;
        const time = one(fields.time);
        if (isTimeKey(time)) entry.dueTime = time;
        const repeat = parseRepeat(one(fields.repeat) ?? '');
        if (repeat) entry.repeat = repeat;
      }
      const start = one(fields.start);
      if (isDateKey(start) && (!entry.due || start <= entry.due)) entry.start = start;
      if (/^(done|completed|closed)$/i.test(one(fields.status) ?? '') || one(fields.done) === 'true') entry.done = true;
    }
    plan.entries.push(entry);
  }
  return plan;
}
