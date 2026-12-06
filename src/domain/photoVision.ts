import { tokenize } from './search';

/**
 * What Workers AI recognized inside a photo (since 2026-12-07): a concise description of the scene, searchable
 * object/scene/document labels, and any visible text (OCR). Kept only for non-encrypted spaces and merged into local
 * search so finding things or text inside photos works offline.
 */
export interface PhotoVision {
  summary: string;
  labels: string[];
  ocr: string;
  updatedAt: number;
}

export interface PhotoVisionPayload {
  summary: string;
  labels: string[];
  ocr: string;
}

const MAX_SUMMARY = 300;
const MAX_OCR = 2000;
const MAX_LABELS = 16;
const MAX_LABEL_LEN = 40;

/** Cleans a raw label list: trimmed, non-empty, deduplicated case-insensitively, capped in length and count. */
export function cleanLabels(raw: unknown): string[] {
  const list = Array.isArray(raw) ? raw : typeof raw === 'string' ? raw.split(/[,;\n]+/) : [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of list) {
    if (typeof item !== 'string') continue;
    const label = item.trim().replace(/\s+/g, ' ').slice(0, MAX_LABEL_LEN);
    if (!label) continue;
    const key = label.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(label);
    if (out.length >= MAX_LABELS) break;
  }
  return out;
}

/** Extracts the raw assistant text from either OpenAI-style `choices` or Cloudflare's `response` field. */
export function extractModelText(raw: unknown): string | null {
  if (typeof raw === 'string') return raw;
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as { response?: unknown; choices?: { message?: { content?: unknown } }[] };
  if (typeof obj.response === 'string') return obj.response;
  const content = obj.choices?.[0]?.message?.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const joined = content
      .map((part) => (part && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string' ? (part as { text: string }).text : ''))
      .join('\n')
      .trim();
    if (joined) return joined;
  }
  return null;
}

/**
 * Parses the vision model's JSON reply into `{ summary, labels, ocr }`. Tolerates Markdown code fences and stray text
 * before/after the JSON object; returns null only when nothing usable came back.
 */
export function parseVisionResponse(raw: unknown): PhotoVisionPayload | null {
  const text = extractModelText(raw);
  if (!text) return null;
  const trimmed = text.trim();
  if (!trimmed) return null;
  // Pull out a JSON object even if the model wrapped it in ```json ... ``` or added a leading note.
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed)?.[1]?.trim() ?? trimmed;
  const start = fenced.indexOf('{');
  const end = fenced.lastIndexOf('}');
  if (start >= 0 && end > start) {
    try {
      const parsed = JSON.parse(fenced.slice(start, end + 1)) as { summary?: unknown; description?: unknown; labels?: unknown; tags?: unknown; ocr?: unknown; text?: unknown };
      const summary = cleanText(parsed.summary ?? parsed.description, MAX_SUMMARY);
      const labels = cleanLabels(parsed.labels ?? parsed.tags);
      const ocr = cleanOcr(parsed.ocr ?? parsed.text, MAX_OCR);
      if (summary || labels.length || ocr) return { summary, labels, ocr };
    } catch {
      // Fall through to plain-text fallback below.
    }
  }
  // If the model answered with plain prose instead of JSON, keep it as a summary rather than discarding the scan.
  const plain = cleanText(trimmed.replace(/^```[\s\S]*?```$/g, ''), MAX_SUMMARY);
  return plain ? { summary: plain, labels: [], ocr: '' } : null;
}

function cleanText(raw: unknown, max: number): string {
  if (typeof raw !== 'string') return '';
  return raw.replace(/\s+/g, ' ').trim().slice(0, max);
}

function cleanOcr(raw: unknown, max: number): string {
  if (typeof raw !== 'string') return '';
  const cleaned = raw
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.replace(/[ \t]+/g, ' ').trim())
    .filter(Boolean)
    .join('\n')
    .slice(0, max);
  // Ignore filler answers models sometimes emit when no text is visible.
  if (/^(none|n\/a|no text|no visible text|null)$/i.test(cleaned)) return '';
  return cleaned;
}

/** Combined searchable text for a photo's recognized description, labels, and visible text. */
export function visionSearchText(v: Pick<PhotoVision, 'summary' | 'labels' | 'ocr'>): string {
  return [v.summary, v.labels.join(' '), v.ocr].filter(Boolean).join(' ');
}

/**
 * Whether every query term matches a token prefix (or exact CJK character) in this photo's vision index.
 * Used for per-photo filtering on the Photos page so a multi-photo note shows only the photo(s) that matched.
 */
export function visionMatches(v: Pick<PhotoVision, 'summary' | 'labels' | 'ocr'> | undefined, query: string): boolean {
  if (!v) return false;
  const qTokens = tokenize(query.toLowerCase());
  if (!qTokens.length) return false;
  const hay = tokenize(visionSearchText(v).toLowerCase());
  if (!hay.length) return false;
  return qTokens.every((q) => hay.some((t) => t.startsWith(q)));
}
