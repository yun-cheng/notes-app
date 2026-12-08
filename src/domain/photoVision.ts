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
  /** Base64-encoded Int8-quantized BGE-M3 embedding vector for fuzzy / cross-lingual semantic photo search. */
  embedding?: string;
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

const words = new WeakMap<object, string[]>();

/**
 * Whether every query term matches a token prefix (or exact CJK character) in this photo's vision index.
 * Used for per-photo filtering on the Photos page so a multi-photo note shows only the photo(s) that matched.
 */
export function visionMatches(v: Pick<PhotoVision, 'summary' | 'labels' | 'ocr'> | undefined, query: string): boolean {
  if (!v) return false;
  const qTokens = tokenize(query.toLowerCase());
  if (!qTokens.length) return false;
  // Each photo's words, split once: every photo is looked at with every letter typed.
  let hay = words.get(v);
  if (!hay) words.set(v, (hay = tokenize(visionSearchText(v).toLowerCase())));
  if (!hay.length) return false;
  return qTokens.every((q) => hay.some((t) => t.startsWith(q)));
}

/** Default cosine similarity cutoff for BGE-M3 semantic photo search (high precision, catches synonyms & cross-lingual queries). */
export const SEMANTIC_MIN_SCORE = 0.56;

/**
 * L2-normalizes a float embedding vector, quantizes each component to signed Int8 (`[-127, 127]`), and encodes as
 * compact base64 (~1.36 KB for 1024-dim BGE-M3). Returns null if the vector is empty or zero-norm.
 */
export function quantizeEmbedding(floats: readonly number[]): string | null {
  if (!floats.length) return null;
  let normSq = 0;
  for (let i = 0; i < floats.length; i++) {
    const v = floats[i];
    if (!Number.isFinite(v)) return null;
    normSq += v * v;
  }
  if (normSq <= 0) return null;
  const inv = 1 / Math.sqrt(normSq);
  // Scale by maxAbs after normalization so tiny values in 1024-dim vectors preserve full 8-bit precision.
  let maxAbs = 0;
  for (let i = 0; i < floats.length; i++) {
    const a = Math.abs(floats[i] * inv);
    if (a > maxAbs) maxAbs = a;
  }
  const scale = maxAbs > 0 ? 127 / maxAbs : 127;
  const bytes = new Uint8Array(floats.length);
  for (let i = 0; i < floats.length; i++) {
    const q = Math.max(-127, Math.min(127, Math.round(floats[i] * inv * scale)));
    bytes[i] = q & 0xff;
  }
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

/** Decodes a base64 Int8-quantized embedding back into an `Int8Array`, or null if malformed. */
export function decodeEmbedding(b64: string | null | undefined): Int8Array | null {
  if (!b64) return null;
  try {
    const bin = atob(b64);
    if (!bin.length) return null;
    const out = new Int8Array(bin.length);
    for (let i = 0; i < bin.length; i++) {
      const u = bin.charCodeAt(i);
      out[i] = u > 127 ? u - 256 : u;
    }
    return out;
  } catch {
    return null;
  }
}

/** Cosine similarity in `[-1, 1]` between two equal-length Int8 embedding vectors (independent of quantization scale). */
export function cosineSimilarity(a: Int8Array, b: Int8Array): number {
  if (!a.length || a.length !== b.length) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    const x = a[i];
    const y = b[i];
    dot += x * y;
    normA += x * x;
    normB += y * y;
  }
  const denom = Math.sqrt(normA * normB);
  return denom > 0 ? dot / denom : 0;
}

/** Scores all embedded photos against `queryVec`, returning matches at or above `minScore` sorted best-first. */
export function semanticPhotoMatches(
  queryVec: Int8Array,
  vectors: ReadonlyMap<string, Int8Array>,
  minScore = SEMANTIC_MIN_SCORE,
): Map<string, number> {
  const hits: [string, number][] = [];
  for (const [id, vec] of vectors) {
    const score = cosineSimilarity(queryVec, vec);
    if (score >= minScore) hits.push([id, score]);
  }
  hits.sort((a, b) => b[1] - a[1]);
  return new Map(hits);
}
