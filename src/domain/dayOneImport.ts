import { fromMarkdown } from './markdownIn';
import type { CardLocation, JSONNode } from './types';

/**
 * Day One JSON export parser: reads `Journal.json` from Day One's JSON ZIP export,
 * preserving Markdown text, timestamps, GPS locations, tags, starred/pinned state, and attached photos/videos.
 */

export interface DayOneMediaRef {
  kind: 'photo' | 'video';
  md5: string;
  ext: string;
}

export interface ParsedDayOneEntry {
  uuid: string;
  title: string;
  content: JSONNode;
  createdAt: number;
  editedAt?: number;
  tags: string[];
  pinnedAt?: number;
  location?: CardLocation;
  media: DayOneMediaRef[];
}

const MOMENT_IMG = /!\[[^\]]*\]\(dayone-moment:\/+[^)]+\)/gi;

export function isDayOneJson(raw: unknown): raw is { entries: unknown[] } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const obj = raw as { metadata?: unknown; entries?: unknown };
  if (!Array.isArray(obj.entries)) return false;
  const first = obj.entries[0] as Record<string, unknown> | undefined;
  return !!first && typeof first === 'object' && typeof first.creationDate === 'string' && ('text' in first || 'uuid' in first);
}

/** Parses a Day One `Journal.json` object into chronological entries. */
export function parseDayOneExport(raw: unknown, now = Date.now()): ParsedDayOneEntry[] {
  if (!isDayOneJson(raw)) return [];
  const out: ParsedDayOneEntry[] = [];

  for (const item of raw.entries) {
    if (!item || typeof item !== 'object') continue;
    const e = item as Record<string, unknown>;
    const uuid = typeof e.uuid === 'string' && e.uuid.trim() ? e.uuid.trim() : '';
    const createdMs = typeof e.creationDate === 'string' ? Date.parse(e.creationDate) : NaN;
    if (!Number.isFinite(createdMs)) continue;
    const createdAt = Math.min(createdMs, now);
    const modifiedMs = typeof e.modifiedDate === 'string' ? Date.parse(e.modifiedDate) : NaN;
    const editedAt = Number.isFinite(modifiedMs) && modifiedMs > createdMs ? Math.min(modifiedMs, now) : undefined;

    const rawText = typeof e.text === 'string' ? e.text : '';
    // Day One escapes periods (`\.`) and embeds photos/videos/audio via `![](dayone-moment:/...)`.
    const cleaned = rawText
      .replace(MOMENT_IMG, '')
      .replace(/\\\./g, '.')
      .trim();

    const media: DayOneMediaRef[] = [];
    if (Array.isArray(e.photos)) {
      for (const p of e.photos) {
        if (!p || typeof p !== 'object') continue;
        const rec = p as { md5?: unknown; type?: unknown };
        if (typeof rec.md5 === 'string' && rec.md5) {
          media.push({ kind: 'photo', md5: rec.md5, ext: typeof rec.type === 'string' && rec.type ? rec.type : 'jpeg' });
        }
      }
    }
    if (Array.isArray(e.videos)) {
      for (const v of e.videos) {
        if (!v || typeof v !== 'object') continue;
        const rec = v as { md5?: unknown; type?: unknown };
        if (typeof rec.md5 === 'string' && rec.md5) {
          media.push({ kind: 'video', md5: rec.md5, ext: typeof rec.type === 'string' && rec.type ? rec.type : 'mov' });
        }
      }
    }

    if (!cleaned && !media.length) continue;

    // Extract optional leading `# Title` heading.
    let title = '';
    let body = cleaned;
    const headingMatch = cleaned.match(/^#\s+([^\n]+)(?:\n+([\s\S]*))?$/);
    if (headingMatch) {
      title = headingMatch[1].trim();
      body = (headingMatch[2] ?? '').trim();
    }

    const content = fromMarkdown(body);
    const tags = Array.isArray(e.tags)
      ? [...new Set(e.tags.filter((t): t is string => typeof t === 'string' && !!t.trim()).map((t) => t.trim()))]
      : [];

    let location: CardLocation | undefined;
    if (e.location && typeof e.location === 'object') {
      const loc = e.location as Record<string, unknown>;
      if (
        typeof loc.latitude === 'number' &&
        typeof loc.longitude === 'number' &&
        Number.isFinite(loc.latitude) &&
        Number.isFinite(loc.longitude) &&
        Math.abs(loc.latitude) <= 90 &&
        Math.abs(loc.longitude) <= 180 &&
        !(loc.latitude === 0 && loc.longitude === 0)
      ) {
        const label = [loc.placeName, loc.localityName, loc.administrativeArea, loc.country]
          .filter((s): s is string => typeof s === 'string' && !!s.trim())
          .slice(0, 2)
          .join(', ');
        location = { lat: loc.latitude, lng: loc.longitude, ...(label ? { label } : {}) };
      }
    }

    out.push({
      uuid: uuid || `${createdAt}-${out.length}`,
      title,
      content,
      createdAt,
      ...(editedAt ? { editedAt } : {}),
      tags,
      ...(e.starred === true ? { pinnedAt: createdAt } : {}),
      ...(location ? { location } : {}),
      media,
    });
  }

  return out;
}

/** Deterministic ID for a Day One entry so re-importing skips duplicates cleanly. */
export async function dayOneCardId(vaultId: string, uuid: string): Promise<string> {
  const bytes = new TextEncoder().encode(`dayone:${vaultId}\0${uuid}`);
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  let hex = '';
  for (let i = 0; i < 12; i++) hex += digest[i].toString(16).padStart(2, '0');
  return `do-${hex}`;
}
