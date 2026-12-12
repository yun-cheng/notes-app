import { textToDoc } from './content';
import type { CardColor, JSONNode } from './types';

/**
 * Google Keep Takeout JSON parser: reads `.json` files exported by Google Takeout (`Takeout/Keep/`),
 * preserving text, checklists, labels, colors, pins, archives, annotations, attachments, and original timestamps.
 */

export interface KeepAttachment {
  filePath: string;
  mimetype: string;
}

export interface ParsedKeepNote {
  title: string;
  content: JSONNode;
  tags: string[];
  color?: CardColor;
  pinnedAt?: number;
  archived: boolean;
  trashed: boolean;
  createdAt: number;
  editedAt?: number;
  attachments: KeepAttachment[];
  hasChecklist: boolean;
  dedupSeed: string;
}

const KEEP_COLOR_MAP: Record<string, CardColor> = {
  RED: 'red',
  CORAL: 'red',
  ORANGE: 'orange',
  PEACH: 'orange',
  YELLOW: 'yellow',
  SAND: 'yellow',
  GREEN: 'green',
  SAGE: 'green',
  MINT: 'green',
  TEAL: 'blue',
  BLUE: 'blue',
  CERULEAN: 'blue',
  FOG: 'blue',
  STORM: 'blue',
  DARKBLUE: 'blue',
  PURPLE: 'purple',
  DUSK: 'purple',
  PINK: 'pink',
  BLOSSOM: 'pink',
  BROWN: 'orange',
  CLAY: 'orange',
  GRAY: 'gray',
  CHALK: 'gray',
};

/** Maps a Google Keep Takeout color name to our `CardColor` palette (returns undefined for DEFAULT/WHITE). */
export function mapKeepColor(raw: unknown): CardColor | undefined {
  if (typeof raw !== 'string') return undefined;
  return KEEP_COLOR_MAP[raw.trim().toUpperCase()];
}

interface RawKeepJson {
  title?: unknown;
  textContent?: unknown;
  listContent?: unknown;
  labels?: unknown;
  color?: unknown;
  isPinned?: unknown;
  isArchived?: unknown;
  isTrashed?: unknown;
  createdTimestampUsec?: unknown;
  userEditedTimestampUsec?: unknown;
  attachments?: unknown;
  annotations?: unknown;
}

/** Whether a parsed JSON object looks like a Google Keep Takeout note file. */
export function isKeepNoteJson(raw: unknown): raw is RawKeepJson {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const obj = raw as Record<string, unknown>;
  const hasTimestamp = typeof obj.createdTimestampUsec === 'number' || typeof obj.userEditedTimestampUsec === 'number';
  const hasKeepField =
    'textContent' in obj ||
    'listContent' in obj ||
    'isTrashed' in obj ||
    'isPinned' in obj ||
    'isArchived' in obj;
  return hasTimestamp && hasKeepField;
}

/** Parses one Google Keep Takeout JSON object into a normalized note ready to save. */
export function parseKeepNote(raw: unknown, now = Date.now()): ParsedKeepNote | null {
  if (!isKeepNoteJson(raw)) return null;

  const title = typeof raw.title === 'string' ? raw.title.trim() : '';
  const textContent = typeof raw.textContent === 'string' ? raw.textContent.trim() : '';

  const listItems: { text: string; checked: boolean }[] = [];
  if (Array.isArray(raw.listContent)) {
    for (const item of raw.listContent) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as { text?: unknown; isChecked?: unknown };
      const text = typeof rec.text === 'string' ? rec.text.trim() : '';
      if (!text) continue;
      listItems.push({ text, checked: rec.isChecked === true });
    }
  }

  const attachments: KeepAttachment[] = [];
  if (Array.isArray(raw.attachments)) {
    for (const att of raw.attachments) {
      if (!att || typeof att !== 'object') continue;
      const rec = att as { filePath?: unknown; mimetype?: unknown };
      if (typeof rec.filePath === 'string' && rec.filePath.trim()) {
        attachments.push({
          filePath: rec.filePath.trim(),
          mimetype: typeof rec.mimetype === 'string' ? rec.mimetype : '',
        });
      }
    }
  }

  const annotationUrls: string[] = [];
  if (Array.isArray(raw.annotations)) {
    for (const ann of raw.annotations) {
      if (!ann || typeof ann !== 'object') continue;
      const rec = ann as { url?: unknown };
      if (typeof rec.url === 'string' && /^https?:\/\//i.test(rec.url) && !textContent.includes(rec.url)) {
        annotationUrls.push(rec.url);
      }
    }
  }

  if (!title && !textContent && !listItems.length && !attachments.length && !annotationUrls.length) return null;

  const blocks: JSONNode[] = [];
  if (textContent) {
    const doc = textToDoc(textContent);
    if (doc.content?.length) blocks.push(...doc.content);
  }
  if (listItems.length) {
    blocks.push({
      type: 'taskList',
      content: listItems.map((it) => ({
        type: 'taskItem',
        attrs: { checked: it.checked },
        content: [{ type: 'paragraph', content: [{ type: 'text', text: it.text }] }],
      })),
    });
  }
  for (const url of annotationUrls) {
    blocks.push({
      type: 'paragraph',
      content: [{ type: 'text', text: url, marks: [{ type: 'link', attrs: { href: url } }] }],
    });
  }

  const rawCreatedUsec =
    typeof raw.createdTimestampUsec === 'number' && raw.createdTimestampUsec > 0 ? raw.createdTimestampUsec : 0;
  const createdUsec =
    rawCreatedUsec ||
    (typeof raw.userEditedTimestampUsec === 'number' && raw.userEditedTimestampUsec > 0 ? raw.userEditedTimestampUsec : now * 1000);
  const createdAt = Math.min(Math.floor(createdUsec / 1000), now);
  const editedUsec = typeof raw.userEditedTimestampUsec === 'number' ? raw.userEditedTimestampUsec : 0;
  const editedAt = editedUsec > createdUsec ? Math.min(Math.floor(editedUsec / 1000), now) : undefined;

  const tags: string[] = [];
  if (Array.isArray(raw.labels)) {
    for (const lbl of raw.labels) {
      if (!lbl || typeof lbl !== 'object') continue;
      const name = typeof (lbl as { name?: unknown }).name === 'string' ? (lbl as { name: string }).name.trim() : '';
      if (name && !tags.includes(name)) tags.push(name);
    }
  }

  const color = mapKeepColor(raw.color);
  const pinnedAt = raw.isPinned === true ? createdAt : undefined;
  const attSeed = attachments.map((a) => a.filePath).join('\n');
  // When Keep provides a creation timestamp, key dedup on creation time + attachments so minor text edits don't duplicate.
  const dedupSeed = rawCreatedUsec
    ? `ts:${rawCreatedUsec}\0${attSeed}`
    : `content:${title}\0${textContent}\0${listItems.map((x) => x.text).join('\n')}\0${attSeed}`;

  return {
    title,
    content: { type: 'doc', content: blocks.length ? blocks : [{ type: 'paragraph' }] },
    tags,
    ...(color ? { color } : {}),
    ...(pinnedAt ? { pinnedAt } : {}),
    archived: raw.isArchived === true,
    trashed: raw.isTrashed === true,
    createdAt,
    ...(editedAt ? { editedAt } : {}),
    attachments,
    hasChecklist: listItems.length > 0,
    dedupSeed,
  };
}

/** Deterministic ID for a Google Keep note so re-importing the same Takeout ZIP skips duplicates. */
export async function keepCardId(vaultId: string, dedupSeed: string): Promise<string> {
  const bytes = new TextEncoder().encode(`keep:${vaultId}\0${dedupSeed}`);
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  let hex = '';
  for (let i = 0; i < 12; i++) hex += digest[i].toString(16).padStart(2, '0');
  return `keep-${hex}`;
}
