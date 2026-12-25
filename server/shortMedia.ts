import { decodeEntities } from '../src/domain/feedParser';
import {
  formatTaipeiMmdd,
  isShortMediaDestructiveUrl,
  parseShortMediaLink,
  type ParsedShortMediaLink,
  type ShortMediaHost,
} from '../src/domain/shortMediaLink';
import { isPublicWebUrl, type WebFetch } from './unfurl';

/**
 * Click-triggered, SSRF-safe resolver for Taiwan short-link media hosts (`lurl.cc` and `myppt.cc`).
 *
 * Security & policy invariants:
 * - Strictly allowlists HTTPS `lurl.cc` and `myppt.cc` (validated via `parseShortMediaLink` + `isPublicWebUrl`).
 * - Always uses `redirect: 'manual'` (max 3 hops) with per-hop `isPublicWebUrl` validation, strict 8s timeouts,
 *   512 KB HTML response cap, and zero HTTPS→HTTP downgrades.
 * - Never forwards `POST` bodies or cookies to off-origin hosts (including `307`/`308` redirects), and never parses
 *   off-origin HTML responses even when a redirect URL ends with an image extension.
 * - Never bypasses Cloudflare / Turnstile / CAPTCHA challenges — aborts immediately with `status: 'external_only'`.
 * - Uses strictly linear (`O(N)`) tag scanners to eliminate polynomial ReDoS on untrusted HTML.
 * - Single-request in-memory cookie jar scoped strictly to the same allowlisted HTTPS host family (never persisted).
 * - Only tries up to 4 bounded date-password hints (or 1 explicit user-typed password) when a public HTML
 *   password form is present.
 */

const MAX_HTML_BYTES = 512 * 1024;
const MAX_REDIRECTS = 3;
const REQUEST_TIMEOUT_MS = 8_000;
const MAX_CANDIDATE_PASSWORDS = 4;
const MAX_PASSWORD_CHARS = 32;
const MAX_IMAGES = 6;
const MAX_VIDEOS = 4;
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

export type ShortMediaResolveStatus = 'ok' | 'password_required' | 'external_only';
export type ShortMediaExternalReason = 'challenge' | 'expired' | 'video' | 'no_image' | 'unreachable';
export type ShortMediaKind = 'image' | 'video' | 'mixed';

export interface ShortMediaResolveResult {
  status: ShortMediaResolveStatus;
  url: string;
  host: ShortMediaHost;
  images?: string[];
  videos?: string[];
  poster?: string;
  mediaKind?: ShortMediaKind;
  title?: string;
  description?: string;
  uploadDate?: string;
  fileSize?: string;
  expiresText?: string;
  passwordProtected?: boolean;
  unlockedWith?: string;
  triedPasswords?: string[];
  wrongPassword?: boolean;
  reason?: ShortMediaExternalReason;
  message?: string;
}

const RASTER_CT_RE = /^image\/(jpeg|png|gif|webp|avif|bmp|heic|heif)(?:$|;|\s)/i;
const VIDEO_CT_RE = /^video\/(mp4|webm|quicktime|ogg)(?:$|;|\s)/i;
const DIRECT_VIDEO_URL_RE = /\.(?:mp4|webm|m3u8|mov)(?:$|[?#])/i;

const MAX_COOKIE_HEADER_BYTES = 4096;
const MAX_FORM_FIELDS = 32;
const MAX_FORM_FIELD_NAME = 128;
const MAX_FORM_FIELD_VALUE = 2048;
const MAX_FORM_TOTAL_CHARS = 16_384;
const FORBIDDEN_FORM_KEYS = new Set(['__proto__', 'prototype', 'constructor']);
const COOKIE_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]{1,128}$/;
const COOKIE_VALUE_RE = /^(?:"[\x21\x23-\x2b\x2d-\x3a\x3c-\x5b\x5d-\x7e]{0,1024}"|[\x21\x23-\x2b\x2d-\x3a\x3c-\x5b\x5d-\x7e]{0,1024})$/;
const ALLOWED_SHORT_MEDIA_HOSTS = new Set<ShortMediaHost>([
  'lurl.cc',
  'myppt.cc',
  'ppt.cc',
  'duk.tw',
  'risu.io',
  'meee.com.tw',
  'drrop.cc',
  'oktw.cc',
  'liurl.cc',
  'urlo.cc',
]);

/** Defensive runtime allowlist check (guards against prototype property lookups like `constructor` / `__proto__`). */
export function isAllowedShortMediaHost(host: unknown): host is ShortMediaHost {
  return typeof host === 'string' && ALLOWED_SHORT_MEDIA_HOSTS.has(host as ShortMediaHost);
}

const ASCII_CTRL_RE = /[\u0000-\u001f\u007f]/g;
const MEDIA_FILENAME_EXT_RE = /\.(?:jpe?g|png|webp|gif|avif|bmp|heic|heif|mp4|webm|mov|m3u8)$/i;
const DESTRUCTIVE_PATH_SEGMENTS = new Set([
  'd',
  'del',
  'delete',
  'remove',
  'rm',
  'destroy',
  'revoke',
  'purge',
  'erase',
  'manage',
  'admin',
  'edit',
  'report',
  'abuse',
  'logout',
]);
const AUTH_PATH_SEGMENTS = new Set(['login', 'signin', 'sign-in', 'register', 'signup', 'sign-up', 'auth']);
const AGE_GATE_EXTRA_BLOCKED_SEGMENTS = new Set([...AUTH_PATH_SEGMENTS, 'contact', 'search']);
const DESTRUCTIVE_SCRIPT_SEGMENT_RE =
  /^(?:d|del|delete|remove|rm|destroy|revoke|purge|erase|manage|admin|edit|report|abuse|logout)\.(?:php|phtml|asp|aspx|jsp|cgi|do|action|html?|json|xml)$/;
const DESTRUCTIVE_COMPOUND_SEGMENT_RE =
  /^(?:delete|remove|destroy|revoke|purge|erase|manage|admin)[-_][a-z0-9_.-]+$|^del[-_](?:file|item|link|media|post|img|image|video|url|token|key|id|entry|photo|pic|record|share|all|confirm|now|me)(?:[._-][a-z0-9_.-]*)?$|^[a-z0-9_.-]+[-_](?:delete|remove|destroy|revoke|purge|erase)(?:\.(?:php|phtml|asp|aspx|jsp|cgi|do|action|html?|json|xml))?$/;
const DESTRUCTIVE_QUERY_KEYS = new Set([
  'del',
  'delete',
  'remove',
  'destroy',
  'revoke',
  'purge',
  'erase',
  'manage',
  'admin',
  'edit',
  'report',
  'abuse',
  'logout',
]);
const DESTRUCTIVE_QUERY_KEY_COMPOUND_RE =
  /^(?:del|delete|remove|destroy|revoke|purge|erase|manage|admin)[-_][a-z0-9_-]+$|^[a-z0-9_-]+[-_](?:delete|remove|destroy|revoke|purge|erase)$/;
const ACTION_METHOD_KEYS = new Set([
  'action',
  'act',
  'mode',
  'op',
  'cmd',
  'do',
  'task',
  'method',
  '_method',
  'func',
  'type',
  'command',
  'event',
]);

/**
 * Non-throwing iterative percent-decoder: decodes valid `%XX` byte runs independently so a malformed `%ZZ`
 * elsewhere in the URL can never prevent decoding `%64` -> `d`, and catches double/triple encoding.
 */
function safeDecodePercentRounds(raw: string, maxRounds = 3): string[] {
  const rounds = [raw];
  let cur = raw;
  for (let i = 0; i < maxRounds; i++) {
    const next = cur.replace(/(?:%[0-9a-fA-F]{2})+/g, (seq) => {
      try {
        return decodeURIComponent(seq);
      } catch {
        // Fallback byte-by-byte for invalid UTF-8 sequences like `%ff` alongside `%64`.
        return seq.replace(/%([0-9a-fA-F]{2})/g, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));
      }
    });
    if (next === cur) break;
    rounds.push(next);
    cur = next;
  }
  return rounds;
}

function isShortMediaHostName(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/\.+$/, '');
  for (const root of ALLOWED_SHORT_MEDIA_HOSTS) {
    if (h === root || h.endsWith(`.${root}`)) return true;
  }
  return false;
}

function normalizedDecodedSegments(pathname: string): string[] {
  const out: string[] = [];
  for (const round of safeDecodePercentRounds(pathname, 3)) {
    for (const rawSeg of round.split(/[\/\\]+/)) {
      const cleaned = rawSeg.replace(ASCII_CTRL_RE, '').split(';')[0]?.trim().toLowerCase() ?? '';
      if (cleaned) out.push(cleaned);
    }
  }
  return out;
}

function hasDestructivePathSegment(pathname: string): boolean {
  for (const seg of normalizedDecodedSegments(pathname)) {
    if (DESTRUCTIVE_PATH_SEGMENTS.has(seg)) return true;
    if (DESTRUCTIVE_SCRIPT_SEGMENT_RE.test(seg)) return true;
    if (!MEDIA_FILENAME_EXT_RE.test(seg) && DESTRUCTIVE_COMPOUND_SEGMENT_RE.test(seg)) return true;
  }
  return false;
}

function hasBlockedPathSegment(pathname: string, blocked: ReadonlySet<string>): boolean {
  for (const seg of normalizedDecodedSegments(pathname)) {
    if (blocked.has(seg)) return true;
  }
  return false;
}

function isDestructiveFormField(rawKey: string, rawVal: string): boolean {
  const normKeyRounds = safeDecodePercentRounds(rawKey.replace(/\+/g, ' '), 3).map((s) =>
    s.replace(ASCII_CTRL_RE, '').trim().toLowerCase(),
  );
  const normValRounds = safeDecodePercentRounds(rawVal.replace(/\+/g, ' '), 3).map((s) =>
    s.replace(ASCII_CTRL_RE, '').trim().toLowerCase(),
  );
  for (const key of normKeyRounds) {
    if (!key) continue;
    if (DESTRUCTIVE_QUERY_KEYS.has(key) || DESTRUCTIVE_QUERY_KEY_COMPOUND_RE.test(key)) return true;
    if (ACTION_METHOD_KEYS.has(key)) {
      for (const val of normValRounds) {
        if (!val) continue;
        if (DESTRUCTIVE_PATH_SEGMENTS.has(val) || DESTRUCTIVE_COMPOUND_SEGMENT_RE.test(val)) return true;
      }
    }
  }
  return false;
}

function hasDestructiveQuery(search: string): boolean {
  const raw = search.startsWith('?') ? search.slice(1) : search;
  if (!raw) return false;
  for (const token of raw.split(/[&;]/)) {
    if (!token) continue;
    const eq = token.indexOf('=');
    const key = eq >= 0 ? token.slice(0, eq) : token;
    const val = eq >= 0 ? token.slice(eq + 1) : '';
    if (isDestructiveFormField(key, val)) return true;
  }
  return false;
}

/**
 * Hardened server-side destructive URL detector for all allowlisted short-media host families.
 * Defends against malformed percent-encoding, double/triple encoding, matrix params, encoded backslashes/NULs,
 * script extensions, valueless destructive query flags, and encoded query keys/values.
 */
export function isDestructiveShortMediaUrl(raw: string | null | undefined): boolean {
  if (isShortMediaDestructiveUrl(raw)) return true;
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (!trimmed) return false;
  let u: URL;
  try {
    u = new URL(trimmed);
  } catch {
    return false;
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return false;
  if (!isShortMediaHostName(u.hostname)) return false;
  if (hasDestructivePathSegment(u.pathname)) return true;
  if (hasDestructiveQuery(u.search)) return true;
  return false;
}

const CHALLENGE_HTML_RE =
  /(?:id=["'](?:challenge-running|challenge-stage|cf-challenge-running|cf-wrapper|challenge-form|turnstile-wrapper)["']|class=["'][^"'<>]{0,256}(?:cf-browser-verification|cf-turnstile|g-recaptcha|h-captcha)[^"'<>]{0,256}["']|challenges\.cloudflare\.com|\/cdn-cgi\/challenge-platform\/[^"'\s<>]{0,128}orchestrate)/i;

const CHALLENGE_TITLE_RE =
  /^\s*(?:Just a moment|Attention Required|One more step|請稍候|请稍候|確認您是人類|确认您是人类)/i;

const EXPIRED_TEXT_RE =
  /(?:連結已失效|連結已過期|連結已被?移除|已過期|檔案已過期|檔案不存在|檔案已被?移除|找不到(?:檔案|頁面|連結)|連結不存在|已刪除|超過觀看次數|已達(?:觀看|瀏覽|下載)上限|(?:觀看|瀏覽|下載)次數已達上限|view\s+limit\s+reached|link\s+(?:has\s+)?expired|file\s+(?:not\s+found|expired|deleted))/i;

const WRONG_PASSWORD_RE = /(?:密碼錯誤|密碼不正確|驗證失敗|wrong\s+password|incorrect\s+password|invalid\s+password)/i;
const RATE_LIMIT_TEXT_RE = /(?:嘗試次數過多|請勿頻繁|請求過於頻繁|too\s+many\s+(?:attempts|requests)|rate\s*limit)/i;

const NON_CONTENT_IMG_URL_RE =
  /(?:logo|favicon|(?:^|[/_.-])icons?(?:[/_.-]|$)|avatar|banner|advert|(?:^|[/_.-])ads?(?:[/_.-]|$)|doubleclick|googlesyndication|googletagmanager|google-analytics|facebook\.com\/tr|line\.me|qrcode|(?:^|[/_.-])qr(?:[/_.-]|$)|(?:^|[/_.-])(?:spinner|loading|placeholder)(?:[/_.-]|$)|badge|button|apple-touch|mstile|og[_-]?(?:img|image|card)|(?:^|[/_.-])share(?:[_-]?(?:img|image|card|default|icon))?\.(?:png|jpe?g|webp|gif)|default[_-]?(?:img|image|share|thumb|cover|preview)|link[_-]?(?:icon|img|image|preview|card|bg)|site[_-]?(?:img|image|logo|banner|icon|card|bg)|promo|sponsor|donate|buymeacoffee|linepay|jkopay|ecpay|paypal|app[_-]?store|google[_-]?play|tutorial|guide|howto|watermark|no[_-]?image|not[_-]?found|\/(?:static|assets|public|themes?|dist|css|js|vendor|plugins|components|layout|common|brand|site|template|_next|_nuxt|icons|illustrations?|ui|home|landing|marketing|resources|build|bundles?|help|docs|faq)\/)/i;

const NON_CONTENT_IMG_ATTR_RE =
  /(?:logo|favicon|(?:^|[\s_-])icons?(?:[\s_-]|$)|avatar|banner|advert|(?:^|[\s_-])ads?(?:[\s_-]|$)|qrcode|(?:^|[\s_-])qr(?:[\s_-]|$)|badge|button|brand|header|footer|navbar|sidebar|menu|promo|sponsor|social|watermark|donate)/i;

const SITE_DECOR_IMG_ATTR_RE =
  /(?:^|[\s_-])(?:hero|mascot|illustration|share|tutorial|guide|howto|steps?)(?:[\s_-]|$)/i;

const BRAND_IMG_ATTR_RE = /(?:myppt|lurl|liurl|urlo|ppt\.cc|meee|duk\.tw|圖鴨|risu|drrop|oktw|短網址|縮網址)/i;
const BRAND_IMG_PATH_RE = /(?:^|[/_.-])(?:myppt|lurl|liurl|urlo|pptcc|meee|duk|risu|drrop|oktw)(?:[/_.-]|$)/i;
const ROOT_HOST_SITE_IMG_DIR_RE = /^\/(?:img|images)\//i;
const ROOT_HOST_SITE_DECOR_PATH_RE = /(?:^|[/_.-])(?:hero|mascot|illustration|res)(?:[/_.-]|$)/i;
const TINY_TW_SIZE_CLASS_RE = /(?:^|[\s:])(?:size|w|h)-(?:[1-9](?:\.5)?|1[0-6]|px)(?=\s|$)/i;
const TINY_TW_ARBITRARY_PX_RE = /(?:^|[\s:])(?:size|w|h)-\[(\d+(?:\.\d+)?)px\](?=\s|$)/gi;
const CHROME_CONTAINER_TAGS = new Set(['div', 'section', 'ul', 'ol', 'figure', 'span', 'article']);
const CHROME_CONTAINER_ROLES = new Set(['navigation', 'banner', 'contentinfo', 'complementary', 'menubar', 'toolbar']);
const CHROME_CONTAINER_ATTR_RE =
  /(?:^|\s)(?:header|nav|footer|sidebar|sidenav|topbar|navbar|copyright|breadcrumb|promo|sponsor|advert|donate|qrcode|qr-code|tutorial|guide|howto)(?=\s|$)|(?:^|\s)(?:site|page|app|main|top|bottom|global)[_-](?:header|nav|navbar|footer|sidebar|brand|logo)(?:[_-][a-z0-9-]+)?(?=\s|$)|(?:^|\s)(?:ad|promo|sponsor|cookie|social)[_-](?:box|unit|banner|container|wrap|wrapper|bar|links|icons|consent|card|slot|block)(?:[_-][a-z0-9-]+)?(?=\s|$)/i;

const UPLOADED_MEDIA_HINT_RE =
  /(?:^https:\/\/(?:img\d*|i\d*|cdn\d*|file\d*|files\d*|media\d*|storage\d*|pic\d*|pics\d*|photo\d*|photos\d*|s3|r2|mpr\d*|v\d*|up\d*|dl\d*)\.|(?:r2\.dev|cloudflarestorage\.com|amazonaws\.com|cloudfront\.net|b-cdn\.net|i\.meee\.com\.tw)\/|\/(?:upload|uploads|files?|media|photos?|pics?|p|image_upload|user_uploads?|content|data|20\d{6})\/)/i;

const DIRECT_RASTER_HREF_RE = /\.(?:jpe?g|png|webp|gif|avif|bmp|heic|heif)(?:$|[?#])/i;

const LAZY_PLACEHOLDER_ATTR_RE = /(?:^|[\s_-])(?:spinner|loading|placeholder)(?:[\s_-]|$)/i;

const SVG_OR_ICO_PATH_RE = /\.(?:svgz?|ico)$/i;

const ACCOUNT_FIELD_RE = /(?:email|e-mail|username|user_name|userid|account|帳號|信箱)/i;
const NON_TEXT_INPUT_TYPES = new Set([
  'hidden',
  'submit',
  'button',
  'checkbox',
  'radio',
  'file',
  'image',
  'reset',
]);

/** Strictly requires HTTPS (default port only) and the exact allowlisted short-media host (or its subdomain). */
function isSameShortMediaFamily(urlStr: string, host: ShortMediaHost): boolean {
  if (!isAllowedShortMediaHost(host)) return false;
  try {
    const u = new URL(urlStr);
    if (u.protocol !== 'https:' || u.port) return false;
    const h = u.hostname.toLowerCase();
    return h === host || h.endsWith(`.${host}`);
  } catch {
    return false;
  }
}

/** Allowed same-host Referer for `POST /api/fetch-image` when loading images resolved from allowlisted short-media hosts. */
export function allowlistedShortMediaReferer(imageUrl: string): string | null {
  if (isDestructiveShortMediaUrl(imageUrl)) return null;
  try {
    const u = new URL(imageUrl);
    if (u.protocol !== 'https:' || u.port || u.username || u.password) return null;
    const h = u.hostname.toLowerCase().replace(/\.+$/, '');
    if (h === 'lurl.cc' || h.endsWith('.lurl.cc')) return 'https://lurl.cc/';
    if (h === 'myppt.cc' || h.endsWith('.myppt.cc')) return 'https://myppt.cc/';
    if (h === 'ppt.cc' || h.endsWith('.ppt.cc')) return 'https://ppt.cc/';
    if (h === 'meee.com.tw' || h.endsWith('.meee.com.tw')) return 'https://meee.com.tw/';
    if (h === 'duk.tw' || h.endsWith('.duk.tw')) return 'https://duk.tw/';
    if (h === 'risu.io' || h.endsWith('.risu.io')) return 'https://risu.io/';
    if (h === 'drrop.cc' || h.endsWith('.drrop.cc')) return 'https://drrop.cc/';
    if (h === 'oktw.cc' || h.endsWith('.oktw.cc')) return 'https://oktw.cc/';
    if (h === 'liurl.cc' || h.endsWith('.liurl.cc')) return 'https://liurl.cc/';
    if (h === 'urlo.cc' || h.endsWith('.urlo.cc')) return 'https://urlo.cc/';
    return null;
  } catch {
    return null;
  }
}

/** 1-to-1 ASCII-only lowercasing so UTF-16 code-unit offsets stay exact even when HTML contains expanding chars like `\u0130`. */
function asciiLower(s: string): string {
  return s.replace(/[A-Z]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) + 32));
}

/** Linear-time (`O(N)`) removal of paired tag blocks (`<script>`, `<style>`, `<form>`, etc.), safe against unclosed tags. */
function stripPairedTagBlocks(html: string, tagNames: readonly string[]): string {
  const lower = asciiLower(html);
  const tagSet = new Set(tagNames.map((t) => asciiLower(t)));
  let out = '';
  let cursor = 0;
  const len = html.length;

  while (cursor < len) {
    const lt = lower.indexOf('<', cursor);
    if (lt < 0) {
      out += html.slice(cursor);
      break;
    }
    let matchedTag: string | null = null;
    for (const tag of tagSet) {
      if (lower.startsWith(tag, lt + 1)) {
        const after = lower.charCodeAt(lt + 1 + tag.length);
        // Must end with whitespace, `>`, or `/`
        if (after === 62 || after === 47 || after === 32 || after === 9 || after === 10 || after === 13) {
          matchedTag = tag;
          break;
        }
      }
    }
    if (!matchedTag) {
      out += html.slice(cursor, lt + 1);
      cursor = lt + 1;
      continue;
    }
    out += html.slice(cursor, lt);
    const openEnd = lower.indexOf('>', lt + 1 + matchedTag.length);
    if (openEnd < 0) break;
    if (lower.charCodeAt(openEnd - 1) === 47) {
      // Self-closing tag `<tag ... />`
      cursor = openEnd + 1;
      continue;
    }
    const closeToken = `</${matchedTag}`;
    const closeStart = lower.indexOf(closeToken, openEnd + 1);
    if (closeStart < 0) {
      // Unclosed tag: drop remainder cleanly in O(1) without quadratic backtracking.
      break;
    }
    const closeEnd = lower.indexOf('>', closeStart + closeToken.length);
    if (closeEnd < 0) break;
    out += ' ';
    cursor = closeEnd + 1;
  }
  return out;
}

/** Linear-time (`O(N)`) extractor of paired `<tag attrs>inner</tag>` blocks, safe against unclosed tags. */
function extractPairedTagBlocks(
  html: string,
  tagName: string,
  maxBlocks = 32,
): { openAttrs: string; inner: string }[] {
  const lower = asciiLower(html);
  const tag = asciiLower(tagName);
  const closeToken = `</${tag}`;
  const blocks: { openAttrs: string; inner: string }[] = [];
  let cursor = 0;
  const len = html.length;

  while (cursor < len && blocks.length < maxBlocks) {
    const lt = lower.indexOf(`<${tag}`, cursor);
    if (lt < 0) break;
    const afterIdx = lt + 1 + tag.length;
    const after = lower.charCodeAt(afterIdx);
    if (after !== 62 && after !== 47 && after !== 32 && after !== 9 && after !== 10 && after !== 13) {
      cursor = afterIdx;
      continue;
    }
    const openEnd = lower.indexOf('>', afterIdx);
    if (openEnd < 0) break;
    const closeStart = lower.indexOf(closeToken, openEnd + 1);
    if (closeStart < 0) break;
    const closeEnd = lower.indexOf('>', closeStart + closeToken.length);
    if (closeEnd < 0) break;
    blocks.push({
      openAttrs: html.slice(afterIdx, openEnd),
      inner: html.slice(openEnd + 1, closeStart),
    });
    cursor = closeEnd + 1;
  }
  return blocks;
}

async function readUpTo(res: Response, limit: number): Promise<Uint8Array> {
  if (!res.body) return new Uint8Array();
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      total += value.byteLength;
      if (total >= limit) break;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  const capped = Math.min(total, limit);
  const out = new Uint8Array(capped);
  let at = 0;
  for (const c of chunks) {
    if (at >= capped) break;
    const slice = at + c.byteLength > capped ? c.subarray(0, capped - at) : c;
    out.set(slice, at);
    at += slice.byteLength;
  }
  return out;
}

function collectSetCookies(res: Response, jar: Map<string, string>) {
  const rawList: string[] = [];
  const hdrs = res.headers as Headers & { getSetCookie?: () => string[] };
  if (typeof hdrs.getSetCookie === 'function') {
    rawList.push(...hdrs.getSetCookie());
  } else {
    const single = res.headers.get('set-cookie');
    if (single) {
      // Split multiple Set-Cookie headers safely without splitting `Expires=Wed, 21 Dec ...` commas.
      rawList.push(...single.split(/,(?=\s*[A-Za-z0-9_.-]+=)/));
    }
  }
  for (const line of rawList) {
    const first = line.split(';')[0]?.trim();
    if (!first) continue;
    const eq = first.indexOf('=');
    if (eq <= 0) continue;
    const name = first.slice(0, eq).trim();
    const val = first.slice(eq + 1).trim();
    if (!COOKIE_NAME_RE.test(name) || !COOKIE_VALUE_RE.test(val)) continue;
    if (jar.size < 24 || jar.has(name)) jar.set(name, val);
  }
}

function serializeCookieHeader(jar: ReadonlyMap<string, string>): string {
  const parts: string[] = [];
  let total = 0;
  for (const [k, v] of jar.entries()) {
    if (!COOKIE_NAME_RE.test(k) || !COOKIE_VALUE_RE.test(v)) continue;
    const pair = `${k}=${v}`;
    const nextTotal = total + (parts.length > 0 ? 2 : 0) + pair.length;
    if (nextTotal > MAX_COOKIE_HEADER_BYTES) break;
    parts.push(pair);
    total = nextTotal;
  }
  return parts.join('; ');
}

interface FetchStepResult {
  status: number;
  url: string;
  contentType: string;
  html: string;
  isRasterImage: boolean;
  isDirectVideo: boolean;
}

async function fetchAllowlistedStep(
  targetUrl: string,
  hostFamily: ShortMediaHost,
  fetcher: WebFetch,
  jar: Map<string, string>,
  opts: {
    method?: 'GET' | 'POST';
    body?: string;
    referer?: string;
    contentType?: string;
    signal?: AbortSignal;
  } = {},
): Promise<FetchStepResult | null> {
  const signal = opts.signal ?? AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  let current = targetUrl;
  let method: 'GET' | 'POST' = opts.method ?? 'GET';
  let body = opts.body;
  let contentType = opts.contentType;
  let leftHostFamily = false;

  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    if (!isPublicWebUrl(current) || isDestructiveShortMediaUrl(current)) return null;
    const sameFamily = !leftHostFamily && isSameShortMediaFamily(current, hostFamily);
    if (!sameFamily) leftHostFamily = true;
    // Never send POST requests off the allowlisted HTTPS short-media host family.
    if (!sameFamily && method !== 'GET') return null;

    const headers: Record<string, string> = {
      accept: 'text/html,application/xhtml+xml,image/avif,image/webp,image/png,image/jpeg,*/*;q=0.5',
      'accept-language': 'zh-TW,zh;q=0.9,en;q=0.8',
      'user-agent': USER_AGENT,
    };
    if (sameFamily) {
      const cookieHdr = serializeCookieHeader(jar);
      if (cookieHdr) headers.cookie = cookieHdr;
      if (opts.referer && isSameShortMediaFamily(opts.referer, hostFamily)) {
        headers.referer = opts.referer;
        if (method === 'POST') {
          try {
            headers.origin = new URL(opts.referer).origin;
          } catch {
            // ignore
          }
        }
      }
    }
    if (method === 'POST' && contentType) {
      headers['content-type'] = contentType;
    }

    const res = await fetcher(current, {
      method,
      redirect: 'manual',
      headers,
      ...(method === 'POST' && body !== undefined ? { body } : {}),
      signal,
    });
    if (sameFamily) collectSetCookies(res, jar);

    const loc = res.headers.get('location');
    if (res.status >= 300 && res.status < 400 && loc) {
      await res.body?.cancel().catch(() => undefined);
      let nextUrl: string;
      try {
        nextUrl = new URL(loc, current).href;
      } catch {
        return null;
      }
      if (!isPublicWebUrl(nextUrl) || isDestructiveShortMediaUrl(nextUrl)) return null;

      let nextMethod = method;
      let nextBody = body;
      let nextContentType = contentType;
      if (res.status === 301 || res.status === 302 || res.status === 303) {
        nextMethod = 'GET';
        nextBody = undefined;
        nextContentType = undefined;
      }

      const nextSameFamily = !leftHostFamily && isSameShortMediaFamily(nextUrl, hostFamily);
      if (!nextSameFamily) {
        leftHostFamily = true;
        // Never forward POST (including 307/308) or HTTPS→HTTP downgrades off-origin,
        // and only follow off-origin GET redirects that target a public HTTPS raster image or video path.
        if (nextMethod !== 'GET') return null;
        try {
          const parsedNext = new URL(nextUrl);
          if (parsedNext.protocol !== 'https:') return null;
          if (!DIRECT_RASTER_HREF_RE.test(parsedNext.pathname) && !DIRECT_VIDEO_URL_RE.test(parsedNext.pathname)) {
            return null;
          }
        } catch {
          return null;
        }
      }
      method = nextMethod;
      body = nextBody;
      contentType = nextContentType;
      current = nextUrl;
      continue;
    }

    const ct = (res.headers.get('content-type') ?? '').trim();
    if (res.ok && (RASTER_CT_RE.test(ct) || VIDEO_CT_RE.test(ct))) {
      await res.body?.cancel().catch(() => undefined);
      return {
        status: res.status,
        url: current,
        contentType: ct,
        html: '',
        isRasterImage: RASTER_CT_RE.test(ct),
        isDirectVideo: VIDEO_CT_RE.test(ct),
      };
    }

    // Never read or parse HTML from an off-origin redirect target (even if its URL ended with `.jpg`/`.mp4`).
    if (!sameFamily) {
      await res.body?.cancel().catch(() => undefined);
      return null;
    }

    const bytes = await readUpTo(res, MAX_HTML_BYTES);
    const html = new TextDecoder().decode(bytes);
    return {
      status: res.status,
      url: current,
      contentType: ct,
      html,
      isRasterImage: false,
      isDirectVideo: false,
    };
  }
  return null;
}

function parseTagAttrs(tagHtml: string): Map<string, string> {
  const attrs = new Map<string, string>();
  for (const m of tagHtml.matchAll(/([a-zA-Z0-9_:-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g)) {
    const key = m[1].toLowerCase();
    const val = m[2] ?? m[3] ?? m[4] ?? '';
    if (!attrs.has(key)) attrs.set(key, decodeEntities(val));
  }
  return attrs;
}

interface ParsedPasswordForm {
  actionUrl: string;
  method: 'GET' | 'POST';
  passwordFieldName: string;
  hiddenFields: Record<string, string>;
  hasExplicitForm: boolean;
  hasExplicitAction: boolean;
}

const PASSWORD_HINT_NAME_RE = /(?:urlpass|pass(?:word|wd|code)?|pwd|pasa|(?:^|[^a-z])pw(?:$|[^a-z])|密碼|通關密語|secret)/i;
const HONEYPOT_FIELD_RE = /(?:myppt_fuck|honeypot|hp_field|bot_trap)/i;

const HIDDEN_CLASS_RE = /(?:^|\s)(?:d-none|hidden|is-hidden|sr-only|visually-hidden)(?:\s|$)/i;

function isHiddenByAttrs(attrs: Map<string, string>): boolean {
  if (attrs.has('hidden')) return true;
  if ((attrs.get('aria-hidden') ?? '').toLowerCase() === 'true') return true;
  const cls = attrs.get('class') ?? '';
  if (cls && HIDDEN_CLASS_RE.test(cls)) return true;
  const style = (attrs.get('style') ?? '').replace(/\s+/g, '').toLowerCase();
  if (style.includes('display:none') || style.includes('visibility:hidden')) return true;
  return false;
}

function isHiddenOrHoneypotInput(attrs: Map<string, string>): boolean {
  if (isHiddenByAttrs(attrs)) return true;
  const hay = `${attrs.get('name') ?? ''} ${attrs.get('id') ?? ''}`;
  if (HONEYPOT_FIELD_RE.test(hay)) return true;
  return false;
}

function isEditablePasswordCandidate(attrs: Map<string, string>): boolean {
  if (attrs.has('readonly') || attrs.has('disabled')) return false;
  if (isHiddenOrHoneypotInput(attrs)) return false;
  const type = (attrs.get('type') ?? 'text').toLowerCase();
  if (NON_TEXT_INPUT_TYPES.has(type)) return false;
  if (type === 'password') return true;
  const hay = `${attrs.get('name') ?? ''} ${attrs.get('id') ?? ''} ${attrs.get('placeholder') ?? ''}`;
  return PASSWORD_HINT_NAME_RE.test(hay);
}

const AGE_GATE_HINT_RE = /(?:over\s*18|over18|age[_-]?sync|age[_-]?verify|adult|年滿\s*18|滿\s*18\s*歲|18\s*歲以上|成年)/i;
const DESTRUCTIVE_FORM_HINT_RE = /(?:delete|remove|destroy|revoke|刪除|移除)/i;
const DESTRUCTIVE_FORM_PHRASE_RE =
  /(?:刪除|移除)\s*(?:密碼|檔案|連結|圖片|影片|貼文|此)|(?:delete|remove|destroy|revoke)\s+(?:password|file|link|image|photo|video|post|this)/i;
const AGE_GATE_NEGATIVE_VALUE_RE = /^(?:no|false|0|decline|leave|cancel|exit|back|under18|離開|取消|未滿|否)$/i;

function formHasDestructiveControls(
  formAttrs: Map<string, string>,
  formInner: string,
  inputs: readonly Map<string, string>[],
  pageUrl: string,
): boolean {
  const formMeta = `${formAttrs.get('id') ?? ''} ${formAttrs.get('name') ?? ''} ${formAttrs.get('class') ?? ''} ${formAttrs.get('aria-label') ?? ''} ${formAttrs.get('data-action') ?? ''}`;
  if (DESTRUCTIVE_FORM_HINT_RE.test(formMeta)) return true;

  const buttons = extractPairedTagBlocks(formInner, 'button', 16);
  const labelsAndHeadings = [
    ...extractPairedTagBlocks(formInner, 'label', 16),
    ...extractPairedTagBlocks(formInner, 'legend', 8),
    ...extractPairedTagBlocks(formInner, 'h1', 4),
    ...extractPairedTagBlocks(formInner, 'h2', 4),
    ...extractPairedTagBlocks(formInner, 'h3', 4),
    ...extractPairedTagBlocks(formInner, 'h4', 4),
    ...extractPairedTagBlocks(formInner, 'h5', 4),
    ...extractPairedTagBlocks(formInner, 'h6', 4),
  ];
  for (const blk of labelsAndHeadings) {
    const txt = decodeEntities(blk.inner.replace(/<[^<>]+>/g, ' '));
    if (DESTRUCTIVE_FORM_HINT_RE.test(txt)) return true;
  }
  const innerPlainText = decodeEntities(formInner.replace(/<[^<>]+>/g, ' '));
  if (DESTRUCTIVE_FORM_PHRASE_RE.test(innerPlainText)) return true;

  for (const inp of inputs) {
    const type = (inp.get('type') ?? '').toLowerCase();
    const name = (inp.get('name') ?? '').trim();
    const id = (inp.get('id') ?? '').trim();
    const val = (inp.get('value') ?? '').trim();
    if (name && isDestructiveFormField(name, val)) return true;
    if (id && isDestructiveFormField(id, val)) return true;
    const rawFormAction = (inp.get('formaction') ?? '').trim();
    if (rawFormAction && !rawFormAction.startsWith('#') && !/^javascript:/i.test(rawFormAction)) {
      try {
        const resolved = new URL(rawFormAction, pageUrl);
        if (isDestructiveShortMediaUrl(resolved.href) || hasDestructivePathSegment(resolved.pathname)) return true;
      } catch {
        return true;
      }
    }
    if (type === 'submit' || type === 'button' || type === 'image') {
      const btnText = `${name} ${val} ${inp.get('id') ?? ''} ${inp.get('aria-label') ?? ''}`;
      if (DESTRUCTIVE_FORM_HINT_RE.test(btnText)) return true;
    }
  }

  for (const btn of buttons) {
    const bAttrs = parseTagAttrs(btn.openAttrs);
    const bName = (bAttrs.get('name') ?? '').trim();
    const bVal = (bAttrs.get('value') ?? '').trim();
    if (bName && isDestructiveFormField(bName, bVal)) return true;
    const rawFormAction = (bAttrs.get('formaction') ?? '').trim();
    if (rawFormAction && !rawFormAction.startsWith('#') && !/^javascript:/i.test(rawFormAction)) {
      try {
        const resolved = new URL(rawFormAction, pageUrl);
        if (isDestructiveShortMediaUrl(resolved.href) || hasDestructivePathSegment(resolved.pathname)) return true;
      } catch {
        return true;
      }
    }
    const bText = `${bName} ${bVal} ${bAttrs.get('id') ?? ''} ${bAttrs.get('aria-label') ?? ''} ${decodeEntities(btn.inner.replace(/<[^<>]+>/g, ' '))}`;
    if (DESTRUCTIVE_FORM_HINT_RE.test(bText)) return true;
  }

  return false;
}

interface ParsedAgeVerifyForm {
  actionUrl: string;
  method: 'GET' | 'POST';
  fields: Record<string, string>;
}

/** Detects a standalone 18+ age-confirmation `<form>` (without a password/account/text field or destructive action) so age gates can be confirmed before checking for password/media. */
function parseAgeVerifyForm(html: string, pageUrl: string, hostFamily: ShortMediaHost): ParsedAgeVerifyForm | null {
  const cleaned = stripNonVisibleHtml(html);
  const forms = extractPairedTagBlocks(cleaned, 'form');
  for (const fm of forms) {
    const formAttrs = parseTagAttrs(fm.openAttrs);
    if (isHiddenByAttrs(formAttrs)) continue;
    const rawMethod = (formAttrs.get('method') ?? '').trim().toUpperCase();
    if (rawMethod && rawMethod !== 'GET' && rawMethod !== 'POST') continue;
    const method: 'GET' | 'POST' = rawMethod === 'GET' ? 'GET' : 'POST';
    const rawAction = (formAttrs.get('action') ?? '').trim();
    const formText = `${fm.openAttrs} ${decodeEntities(fm.inner.replace(/<[^<>]+>/g, ' '))}`;
    if (!AGE_GATE_HINT_RE.test(formText)) continue;
    if (DESTRUCTIVE_FORM_HINT_RE.test(formText)) continue;
    if (/<textarea\b/i.test(fm.inner)) continue;
    const inputs = [...fm.inner.matchAll(/<input\b[^<>]*>/gi)].map((m) => parseTagAttrs(m[0]));
    if (inputs.some((a) => isEditablePasswordCandidate(a))) continue;
    if (formHasDestructiveControls(formAttrs, fm.inner, inputs, pageUrl)) continue;
    // Reject any form that accepts free-text/email/account input (e.g. report/contact/login forms mentioning "adult").
    const hasEditableTextOrAccount = inputs.some((a) => {
      if (a.has('disabled') || a.has('readonly') || isHiddenOrHoneypotInput(a)) return false;
      const t = (a.get('type') ?? 'text').toLowerCase();
      if (t === 'email' || t === 'text' || t === 'search' || t === 'tel' || t === 'url' || t === 'number') return true;
      const hay = `${a.get('name') ?? ''} ${a.get('id') ?? ''} ${a.get('placeholder') ?? ''}`;
      return ACCOUNT_FIELD_RE.test(hay);
    });
    if (hasEditableTextOrAccount) continue;
    let actionUrl = pageUrl;
    if (rawAction && !rawAction.startsWith('#') && !/^javascript:/i.test(rawAction)) {
      try {
        const resolved = new URL(rawAction, pageUrl);
        if (!isPublicWebUrl(resolved.href) || !isSameShortMediaFamily(resolved.href, hostFamily)) continue;
        actionUrl = resolved.href;
      } catch {
        continue;
      }
    }
    try {
      const parsedAction = new URL(actionUrl);
      if (
        isDestructiveShortMediaUrl(parsedAction.href) ||
        hasBlockedPathSegment(parsedAction.pathname, AGE_GATE_EXTRA_BLOCKED_SEGMENTS)
      ) {
        continue;
      }
    } catch {
      continue;
    }
    const fields: Record<string, string> = Object.create(null);
    let fieldCount = 0;
    let totalChars = 0;
    for (const inp of inputs) {
      if (fieldCount >= MAX_FORM_FIELDS) break;
      const type = (inp.get('type') ?? '').toLowerCase();
      const name = (inp.get('name') ?? '').trim();
      if (!name || name.length > MAX_FORM_FIELD_NAME || FORBIDDEN_FORM_KEYS.has(name)) continue;
      if (HONEYPOT_FIELD_RE.test(`${name} ${inp.get('id') ?? ''}`)) continue;
      let val: string | null = null;
      if (type === 'hidden') {
        val = inp.get('value') ?? '';
      } else if (type === 'submit' || type === 'checkbox' || type === 'radio') {
        const candidateVal = (inp.get('value') ?? '').trim() || '1';
        if (AGE_GATE_NEGATIVE_VALUE_RE.test(candidateVal)) continue;
        if (!Object.hasOwn(fields, name)) val = candidateVal;
      }
      if (val === null || val.length > MAX_FORM_FIELD_VALUE) continue;
      if (isDestructiveFormField(name, val)) continue;
      const prevLen = Object.hasOwn(fields, name) ? fields[name].length : 0;
      const delta = Object.hasOwn(fields, name) ? val.length - prevLen : name.length + val.length;
      if (totalChars + delta > MAX_FORM_TOTAL_CHARS) continue;
      if (!Object.hasOwn(fields, name)) fieldCount++;
      fields[name] = val;
      totalChars += delta;
    }
    return { actionUrl, method, fields };
  }
  return null;
}

/** Detects a password unlock `<form>` (or standalone editable password `<input>`) on a short-media page. */
export function parsePasswordForm(html: string, pageUrl: string, hostFamily: ShortMediaHost): ParsedPasswordForm | null {
  // Strip comments and inert/script blocks in a single O(N) pass so `<form><input type="password">` inside scripts/comments never triggers a false gate.
  const cleaned = stripNonVisibleHtml(html);
  const forms = extractPairedTagBlocks(cleaned, 'form');
  for (const fm of forms) {
    const formAttrs = parseTagAttrs(fm.openAttrs);
    if (isHiddenByAttrs(formAttrs)) continue;
    const rawMethod = (formAttrs.get('method') ?? '').trim().toUpperCase();
    if (rawMethod && rawMethod !== 'GET' && rawMethod !== 'POST') continue;
    const method: 'GET' | 'POST' = rawMethod === 'GET' ? 'GET' : 'POST';
    const inputs = [...fm.inner.matchAll(/<input\b[^<>]*>/gi)].map((m) => parseTagAttrs(m[0]));
    const pwdInput =
      inputs.find(
        (a) =>
          !a.has('readonly') &&
          !a.has('disabled') &&
          !isHiddenOrHoneypotInput(a) &&
          (a.get('type') ?? '').toLowerCase() === 'password',
      ) ?? inputs.find((a) => isEditablePasswordCandidate(a));
    if (!pwdInput) continue;

    // Skip site account login/registration forms (`email`/`username` + password, or `/login` action).
    const hasAccountField = inputs.some((a) => {
      if (a === pwdInput) return false;
      const t = (a.get('type') ?? 'text').toLowerCase();
      if (t === 'email') return true;
      if (NON_TEXT_INPUT_TYPES.has(t)) return false;
      const hay = `${a.get('name') ?? ''} ${a.get('id') ?? ''} ${a.get('placeholder') ?? ''}`;
      return ACCOUNT_FIELD_RE.test(hay);
    });
    if (hasAccountField) continue;

    // Skip destructive/management forms (e.g. uploader delete-password forms on drrop.cc/oktw.cc).
    const pwdHay = `${pwdInput.get('name') ?? ''} ${pwdInput.get('id') ?? ''} ${pwdInput.get('placeholder') ?? ''} ${pwdInput.get('aria-label') ?? ''}`;
    if (DESTRUCTIVE_FORM_HINT_RE.test(pwdHay)) continue;
    if (formHasDestructiveControls(formAttrs, fm.inner, inputs, pageUrl)) continue;

    const rawAction = (formAttrs.get('action') ?? '').trim();
    let actionUrl = pageUrl;
    let hasExplicitAction = false;
    if (rawAction && !rawAction.startsWith('#') && !/^javascript:/i.test(rawAction)) {
      try {
        const resolved = new URL(rawAction, pageUrl);
        if (!isPublicWebUrl(resolved.href) || !isSameShortMediaFamily(resolved.href, hostFamily)) continue;
        actionUrl = resolved.href;
        hasExplicitAction = true;
      } catch {
        continue;
      }
    }
    try {
      const parsedAction = new URL(actionUrl);
      if (
        isDestructiveShortMediaUrl(parsedAction.href) ||
        hasBlockedPathSegment(parsedAction.pathname, AUTH_PATH_SEGMENTS)
      ) {
        continue;
      }
    } catch {
      continue;
    }
    const rawPwdField = (pwdInput.get('name') || pwdInput.get('id') || 'password').trim();
    const passwordFieldName =
      rawPwdField && rawPwdField.length <= MAX_FORM_FIELD_NAME && !FORBIDDEN_FORM_KEYS.has(rawPwdField)
        ? rawPwdField
        : 'password';
    const hiddenFields: Record<string, string> = Object.create(null);
    let fieldCount = 0;
    let totalChars = 0;
    for (const inp of inputs) {
      if (fieldCount >= MAX_FORM_FIELDS) break;
      const type = (inp.get('type') ?? '').toLowerCase();
      const name = (inp.get('name') ?? '').trim();
      if (!name || name === passwordFieldName || name.length > MAX_FORM_FIELD_NAME || FORBIDDEN_FORM_KEYS.has(name)) continue;
      // Never populate honeypot trap fields (e.g. `#myppt_fuck` on myppt.cc).
      if (HONEYPOT_FIELD_RE.test(`${name} ${inp.get('id') ?? ''}`)) continue;
      if (type === 'hidden' || type === 'submit') {
        const val = inp.get('value') ?? '';
        if (val.length > MAX_FORM_FIELD_VALUE) continue;
        if (isDestructiveFormField(name, val)) continue;
        const prevLen = Object.hasOwn(hiddenFields, name) ? hiddenFields[name].length : 0;
        const delta = Object.hasOwn(hiddenFields, name) ? val.length - prevLen : name.length + val.length;
        if (totalChars + delta > MAX_FORM_TOTAL_CHARS) continue;
        if (!Object.hasOwn(hiddenFields, name)) fieldCount++;
        hiddenFields[name] = val;
        totalChars += delta;
      }
    }
    // Also capture the first non-destructive named `<button type="submit">` so PHP `isset($_POST['submit'])` checks pass.
    for (const btn of extractPairedTagBlocks(fm.inner, 'button', 8)) {
      if (fieldCount >= MAX_FORM_FIELDS) break;
      const bAttrs = parseTagAttrs(btn.openAttrs);
      const bType = (bAttrs.get('type') ?? 'submit').toLowerCase();
      if (bType !== 'submit') continue;
      const name = (bAttrs.get('name') ?? '').trim();
      if (!name || name === passwordFieldName || name.length > MAX_FORM_FIELD_NAME || FORBIDDEN_FORM_KEYS.has(name)) continue;
      if (Object.hasOwn(hiddenFields, name)) continue;
      if (HONEYPOT_FIELD_RE.test(`${name} ${bAttrs.get('id') ?? ''}`)) continue;
      const val = bAttrs.get('value') ?? '1';
      if (val.length > MAX_FORM_FIELD_VALUE) continue;
      if (isDestructiveFormField(name, val)) continue;
      const delta = name.length + val.length;
      if (totalChars + delta > MAX_FORM_TOTAL_CHARS) continue;
      fieldCount++;
      hiddenFields[name] = val;
      totalChars += delta;
      break;
    }
    return {
      actionUrl,
      method,
      passwordFieldName,
      hiddenFields,
      hasExplicitForm: true,
      hasExplicitAction,
    };
  }

  // Fallback for JS-driven lock pages with a bare editable password `<input>` strictly outside any `<form>`.
  if (isDestructiveShortMediaUrl(pageUrl)) return null;
  const withoutForms = stripPairedTagBlocks(cleaned, ['form']);
  for (const m of withoutForms.matchAll(/<input\b[^<>]*>/gi)) {
    const attrs = parseTagAttrs(m[0]);
    if (isEditablePasswordCandidate(attrs)) {
      const bareName = (attrs.get('name') ?? '').trim();
      const bareId = (attrs.get('id') ?? '').trim();
      const bareHay = `${bareName} ${bareId} ${attrs.get('placeholder') ?? ''} ${attrs.get('aria-label') ?? ''}`;
      if (
        DESTRUCTIVE_FORM_HINT_RE.test(bareHay) ||
        (bareName && isDestructiveFormField(bareName, '')) ||
        (bareId && isDestructiveFormField(bareId, ''))
      ) {
        continue;
      }
      const rawPwdField = (attrs.get('name') || attrs.get('id') || 'password').trim();
      const passwordFieldName =
        rawPwdField && rawPwdField.length <= MAX_FORM_FIELD_NAME && !FORBIDDEN_FORM_KEYS.has(rawPwdField)
          ? rawPwdField
          : 'password';
      return {
        actionUrl: pageUrl,
        method: 'POST',
        passwordFieldName,
        hiddenFields: Object.create(null),
        hasExplicitForm: false,
        hasExplicitAction: false,
      };
    }
  }
  return null;
}

const CONTROL_AND_BIDI_RE = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;
const NON_VISIBLE_TAGS = ['script', 'style', 'noscript', 'template'] as const;

/** Scrubs ASCII/C1 control characters and Unicode BiDi controls from untrusted page metadata. */
function sanitizeMetaText(raw: string): string {
  return raw.replace(CONTROL_AND_BIDI_RE, '').replace(/\s+/g, ' ').trim();
}

/**
 * Single-pass linear-time (`O(N)`) scanner that removes HTML comments (`<!-- ... -->`) and non-rendered
 * paired blocks (`<script>`, `<style>`, `<noscript>`, `<template>`) in document order, so literal `"<!--"`
 * inside inline JavaScript never truncates subsequent HTML and `<script>` inside comments never swallows markup.
 */
function stripNonVisibleHtml(html: string): string {
  const lower = asciiLower(html);
  const len = html.length;
  let out = '';
  let cursor = 0;

  while (cursor < len) {
    const lt = lower.indexOf('<', cursor);
    if (lt < 0) {
      out += html.slice(cursor);
      break;
    }
    if (lower.startsWith('<!--', lt)) {
      out += html.slice(cursor, lt) + ' ';
      const close = lower.indexOf('-->', lt + 4);
      if (close < 0) break;
      cursor = close + 3;
      continue;
    }
    let matchedTag: string | null = null;
    for (const tag of NON_VISIBLE_TAGS) {
      if (lower.startsWith(tag, lt + 1)) {
        const after = lower.charCodeAt(lt + 1 + tag.length);
        if (after === 62 || after === 47 || after === 32 || after === 9 || after === 10 || after === 13) {
          matchedTag = tag;
          break;
        }
      }
    }
    if (!matchedTag) {
      out += html.slice(cursor, lt + 1);
      cursor = lt + 1;
      continue;
    }
    out += html.slice(cursor, lt);
    const openEnd = lower.indexOf('>', lt + 1 + matchedTag.length);
    if (openEnd < 0) break;
    if (lower.charCodeAt(openEnd - 1) === 47) {
      cursor = openEnd + 1;
      continue;
    }
    const closeToken = `</${matchedTag}`;
    const closeStart = lower.indexOf(closeToken, openEnd + 1);
    if (closeStart < 0) break;
    const closeEnd = lower.indexOf('>', closeStart + closeToken.length);
    if (closeEnd < 0) break;
    out += ' ';
    cursor = closeEnd + 1;
  }
  return out;
}

/**
 * Single-pass linear-time (`O(N)`) extractor of `<script>` inner bodies that ignores HTML comments outside
 * scripts while preserving literal `"<!--"` strings inside `<script>` code.
 */
function extractScriptBlocks(html: string): string[] {
  const lower = asciiLower(html);
  const len = html.length;
  const blocks: string[] = [];
  let cursor = 0;

  while (cursor < len && blocks.length < 32) {
    const lt = lower.indexOf('<', cursor);
    if (lt < 0) break;
    if (lower.startsWith('<!--', lt)) {
      const close = lower.indexOf('-->', lt + 4);
      if (close < 0) break;
      cursor = close + 3;
      continue;
    }
    if (lower.startsWith('<script', lt)) {
      const after = lower.charCodeAt(lt + 7);
      if (after === 62 || after === 47 || after === 32 || after === 9 || after === 10 || after === 13) {
        const openEnd = lower.indexOf('>', lt + 7);
        if (openEnd < 0) break;
        if (lower.charCodeAt(openEnd - 1) === 47) {
          cursor = openEnd + 1;
          continue;
        }
        const closeStart = lower.indexOf('</script', openEnd + 1);
        if (closeStart < 0) break;
        const closeEnd = lower.indexOf('>', closeStart + 8);
        if (closeEnd < 0) break;
        blocks.push(html.slice(openEnd + 1, closeStart));
        cursor = closeEnd + 1;
        continue;
      }
    }
    cursor = lt + 1;
  }
  return blocks;
}

const HIDDEN_CONTAINER_TAGS = new Set(['div', 'span', 'p', 'section', 'aside', 'form', 'label', 'small', 'ul', 'li']);

/**
 * Linear-time (`O(N)`) removal of HTML elements hidden via `hidden`, `aria-hidden="true"`, `d-none`/`hidden` class,
 * or inline `display:none`/`visibility:hidden`, respecting nested tags of the same name so static hidden error alerts
 * (e.g. `<div class="alert d-none">密碼錯誤</div>`) never poison visible-text checks while genuinely shown alerts still match.
 */
function stripHiddenElements(html: string): string {
  const lower = asciiLower(html);
  const len = html.length;
  let out = '';
  let cursor = 0;

  while (cursor < len) {
    const lt = lower.indexOf('<', cursor);
    if (lt < 0) {
      out += html.slice(cursor);
      break;
    }
    const openEnd = lower.indexOf('>', lt + 1);
    if (openEnd < 0) {
      out += html.slice(cursor);
      break;
    }
    const tagSlice = html.slice(lt + 1, openEnd);
    const m = tagSlice.match(/^([a-zA-Z][a-zA-Z0-9]*)\b([\s\S]*)$/);
    if (!m) {
      out += html.slice(cursor, openEnd + 1);
      cursor = openEnd + 1;
      continue;
    }
    const tagName = asciiLower(m[1]);
    const rest = m[2];
    const isSelfClosing = rest.trimEnd().endsWith('/');
    if (HIDDEN_CONTAINER_TAGS.has(tagName) && isHiddenByAttrs(parseTagAttrs(rest))) {
      out += html.slice(cursor, lt) + ' ';
      if (isSelfClosing) {
        cursor = openEnd + 1;
        continue;
      }
      // Advance past matching closing `</tagName>` tracking same-tag nesting depth in strict O(N) time.
      let depth = 1;
      let scan = openEnd + 1;
      const openTok = `<${tagName}`;
      const closeTok = `</${tagName}`;
      let nextOpen = -2;
      let nextClose = -2;
      while (scan < len && depth > 0) {
        if (nextOpen === -2 || (nextOpen >= 0 && nextOpen < scan)) {
          nextOpen = lower.indexOf(openTok, scan);
        }
        if (nextClose === -2 || (nextClose >= 0 && nextClose < scan)) {
          nextClose = lower.indexOf(closeTok, scan);
        }
        if (nextClose < 0) {
          scan = len;
          break;
        }
        if (nextOpen >= 0 && nextOpen < nextClose) {
          const ch = lower.charCodeAt(nextOpen + openTok.length);
          const endOfOpen = lower.indexOf('>', nextOpen + openTok.length);
          if (endOfOpen < 0) {
            scan = len;
            break;
          }
          if ((ch === 62 || ch === 32 || ch === 9 || ch === 10 || ch === 13 || ch === 47) && lower.charCodeAt(endOfOpen - 1) !== 47) {
            depth++;
          }
          scan = endOfOpen + 1;
        } else {
          const ch = lower.charCodeAt(nextClose + closeTok.length);
          const endOfClose = lower.indexOf('>', nextClose + closeTok.length);
          if (endOfClose < 0) {
            scan = len;
            break;
          }
          if (ch === 62 || ch === 32 || ch === 9 || ch === 10 || ch === 13) {
            depth--;
          }
          scan = endOfClose + 1;
        }
      }
      cursor = scan;
      continue;
    }
    out += html.slice(cursor, openEnd + 1);
    cursor = openEnd + 1;
  }
  return out;
}

/** Extracts visible plain text (excluding comments, scripts, styles, hidden elements, and tags) for heuristic matching. */
function extractVisibleText(html: string): string {
  const cleanHtml = stripHiddenElements(stripNonVisibleHtml(html));
  return decodeEntities(cleanHtml.replace(/<[^<>]+>/g, ' ')).replace(/\s+/g, ' ');
}

/** Extracts a visible 4-digit `MMDD` upload-date hint (e.g. `2026-12-21` -> `1221`) from the page text, if present. */
export function extractUploadDateMmdd(html: string): string | null {
  const cleanHtml = stripNonVisibleHtml(html);

  const validate = (mRaw: string, dRaw: string): string | null => {
    const m = Number(mRaw);
    const d = Number(dRaw);
    if (!Number.isInteger(m) || !Number.isInteger(d) || m < 1 || m > 12 || d < 1 || d > 31) return null;
    return `${String(m).padStart(2, '0')}${String(d).padStart(2, '0')}`;
  };

  // Priority 0: `.login_span` elements used by real `lurl.cc` / `myppt.cc` pages to show upload timestamps.
  for (const sp of extractPairedTagBlocks(cleanHtml, 'span', 256)) {
    const cls = (parseTagAttrs(sp.openAttrs).get('class') ?? '').toLowerCase();
    if (!cls.includes('login_span')) continue;
    const spText = decodeEntities(sp.inner.replace(/<[^<>]+>/g, ' ')).replace(/\s+/g, ' ');
    const full = spText.match(/(?:20\d{2}[/-])?(\d{1,2})[/-](\d{1,2})/);
    if (full) {
      const mmdd = validate(full[1], full[2]);
      if (mmdd) return mmdd;
    }
    const cjk = spText.match(/(\d{1,2})\s*月\s*(\d{1,2})\s*日/);
    if (cjk) {
      const mmdd = validate(cjk[1], cjk[2]);
      if (mmdd) return mmdd;
    }
  }

  const text = decodeEntities(cleanHtml.replace(/<[^<>]+>/g, ' ')).replace(/\s+/g, ' ');

  // Priority 1: explicitly labeled upload date/time (e.g. `上傳時間：2026-12-21 14:20` or `上傳日期 12/21` or `12月21日`).
  const labeled = text.match(
    /(?:上傳(?:時間|日期)?|發布(?:時間|日期)?|建立(?:時間|日期)?|upload(?:ed)?(?:\s+(?:date|time|at))?)[^0-9]{0,20}(?:20\d{2}[/-])?(\d{1,2})[/-](\d{1,2})/i,
  );
  if (labeled) {
    const mmdd = validate(labeled[1], labeled[2]);
    if (mmdd) return mmdd;
  }
  const labeledCjk = text.match(
    /(?:上傳(?:時間|日期)?|發布(?:時間|日期)?|建立(?:時間|日期)?)[^0-9]{0,20}(?:20\d{2}\s*年\s*)?(\d{1,2})\s*月\s*(\d{1,2})\s*日/i,
  );
  if (labeledCjk) {
    const mmdd = validate(labeledCjk[1], labeledCjk[2]);
    if (mmdd) return mmdd;
  }

  // Priority 2: explicit YYYY-MM-DD HH:MM or YYYY/MM/DD timestamp in page copy (skipping leading or trailing expiry dates, scoped per block/line).
  const lineText = decodeEntities(
    cleanHtml
      .replace(/<(?:br|hr)\b[^<>]*>/gi, '\n')
      .replace(/<\/(?:div|p|li|tr|td|th|section|article|header|footer|h[1-6]|span)\b[^<>]*>/gi, '\n')
      .replace(/<[^<>]+>/g, ' '),
  )
    .replace(/[ \t]+/g, ' ')
    .replace(/\n+/g, '\n');
  for (const fullTs of lineText.matchAll(/\b20\d{2}[/-](\d{1,2})[/-](\d{1,2})(?:\s+\d{1,2}:\d{2})?/g)) {
    const idx = fullTs.index ?? 0;
    const lineStart = lineText.lastIndexOf('\n', idx) + 1;
    const rawLineEnd = lineText.indexOf('\n', idx + fullTs[0].length);
    const lineEnd = rawLineEnd === -1 ? lineText.length : rawLineEnd;
    const before = lineText
      .slice(Math.max(lineStart, idx - 24), idx)
      .replace(/^.*20\d{2}[/-]\d{1,2}[/-]\d{1,2}/, '');
    if (/(?:到期|過期|失效|保留至|有效期限|expir)/i.test(before)) continue;
    const after = lineText.slice(idx + fullTs[0].length, Math.min(lineEnd, idx + fullTs[0].length + 14));
    if (/^\s*(?:到期|過期|失效|自動刪除|刪除|expir)/i.test(after)) continue;
    const mmdd = validate(fullTs[1], fullTs[2]);
    if (mmdd) return mmdd;
  }

  return null;
}

const IGNORED_SCRIPT_COOKIE_RE =
  /(?:^|[_-])(?:over18|is_over18|over18_years|age_sync|age_verify|adult|ga|gid|gat|fbp|fbc|cf|phpsessid|jsessionid|csrftoken|csrf|xsrf|token|theme|lang|locale|darkmode|consent|cookie|notice|banner|popup|ad|session|sess)(?:$|[_-])/i;
const PASSWORD_COOKIE_HINT_RE = /(?:^|[_-])(?:psc|pwd|pass|passwd|password|lurl|liurl|urlo|unlock|key|code)(?:$|[_-])/i;

/**
 * Extracts dynamic password-cookie names written by inline JS on JS-driven lock pages
 * (e.g. `document.cookie = "psc_AbC12=" + pwd` or `setCookie("pwd_AbC12", ...)`),
 * skipping constant-literal UI/consent cookies and session/CSRF cookie names.
 */
function extractScriptPasswordCookieNames(html: string, codes: readonly string[]): string[] {
  const prioritized: string[] = [];
  const fallback: string[] = [];
  const lowerCodes = codes.map((c) => c.toLowerCase()).filter(Boolean);
  const push = (raw: string | undefined) => {
    if (!raw) return;
    const name = raw.trim();
    if (!name || name.length > 64 || !COOKIE_NAME_RE.test(name)) return;
    const isPasswordLike =
      PASSWORD_COOKIE_HINT_RE.test(name) || lowerCodes.some((c) => name.toLowerCase().includes(c));
    if (!isPasswordLike && IGNORED_SCRIPT_COOKIE_RE.test(name)) return;
    const bucket = isPasswordLike ? prioritized : fallback;
    if (!prioritized.includes(name) && !fallback.includes(name) && bucket.length < 6) {
      bucket.push(name);
    }
  };
  for (const scriptBody of extractScriptBlocks(html)) {
    // Match `document.cookie = "name=" + expr` (dynamic value; skips static literals like `"notice=1; path=/"`).
    for (const m of scriptBody.matchAll(/document\.cookie\s*=\s*['"]([A-Za-z0-9_-]{2,64})=['"]\s*\+/g)) {
      push(m[1]);
    }
    for (const m of scriptBody.matchAll(/document\.cookie\s*=\s*`([A-Za-z0-9_-]{2,64})=\$\{/g)) {
      push(m[1]);
    }
    for (const m of scriptBody.matchAll(/document\.cookie\s*=\s*['"]([A-Za-z0-9_-]{2,24}_)['"]\s*\+/g)) {
      for (const c of codes) push(`${m[1]}${c}`);
    }
    // Match `setCookie("name", variableOrCall)` (skips constant string/boolean/number literals like `setCookie("age_sync", "true")`).
    for (const m of scriptBody.matchAll(
      /(?:setCookie|set_cookie|\$\.cookie|Cookies\.set)\s*\(\s*['"]([A-Za-z0-9_-]{2,64})['"]\s*,\s*(?!['"`]|true\b|false\b|\d+(?:\s*[,)]))/g,
    )) {
      push(m[1]);
    }
    for (const m of scriptBody.matchAll(
      /(?:setCookie|set_cookie|\$\.cookie|Cookies\.set)\s*\(\s*['"]([A-Za-z0-9_-]{2,24}_)['"]\s*\+/g,
    )) {
      for (const c of codes) push(`${m[1]}${c}`);
    }
  }
  return [...prioritized, ...fallback].slice(0, 6);
}

function extractRawTitleFromClean(cleanHtml: string): string | undefined {
  const titles = extractPairedTagBlocks(cleanHtml, 'title');
  if (!titles.length) return undefined;
  return sanitizeMetaText(decodeEntities(titles[0].inner)) || undefined;
}

function extractRawTitle(html: string): string | undefined {
  return extractRawTitleFromClean(stripNonVisibleHtml(html));
}

const GENERIC_SITE_TITLE_RE =
  /^(?:lurl(?:\.cc)?|liurl(?:\.cc)?|urlo(?:\.cc)?|myppt(?:\.cc)?|ppt(?:\.cc)?|meee(?:\.com\.tw)?|duk(?:\.tw)?|圖鴨上床|risu(?:\.io)?|drrop(?:\.cc)?|oktw(?:\.cc)?|短網址|縮網址|免費縮網址|免費圖床|圖片分享|影片分享|lurl\s*縮網址|liurl\s*縮網址|urlo\s*縮網址|myppt\s*縮網址|ppt\s*縮網址|drrop(?:\.cc)?\s*[縮短]網址|oktw(?:\.cc)?\s*[縮短]網址|liurl(?:\.cc)?\s*[縮短]網址|urlo(?:\.cc)?\s*[縮短]網址)$/i;

const GENERIC_SITE_DESC_RE =
  /(?:免費縮網址|短網址產生器|縮短網址|免費圖床|lurl\.cc|liurl\.cc|urlo\.cc|myppt\.cc|ppt\.cc|meee\.com\.tw|duk\.tw|risu\.io|drrop\.cc|oktw\.cc|free url shortener|shorten your url)/i;

function cleanPageTitle(cleanHtml: string): string | undefined {
  const raw = extractRawTitleFromClean(cleanHtml);
  if (!raw) return undefined;
  const stripped = raw
    .replace(/\s*[-–—|｜]\s*(?:LURL|LIURL|URLO|MyPPT|PPT\.cc|Meee|duk\.tw|圖鴨上床|Risu|drrop(?:\.cc)?|oktw(?:\.cc)?|liurl(?:\.cc)?|urlo(?:\.cc)?|短網址|縮網址).*$/i, '')
    .trim();
  const candidate = (stripped || raw).slice(0, 120).trim();
  if (!candidate || GENERIC_SITE_TITLE_RE.test(candidate)) return undefined;
  return candidate;
}

export interface ShortMediaPageMeta {
  title?: string;
  description?: string;
  uploadDate?: string;
  fileSize?: string;
  expiresText?: string;
}

/** Extracts useful non-boilerplate page metadata (title, description, upload date, file size, expiry) so users see context without opening the link. */
export function extractShortMediaPageMeta(html: string): ShortMediaPageMeta {
  const cleanHtml = stripNonVisibleHtml(html);
  const title = cleanPageTitle(cleanHtml);
  let description: string | undefined;
  for (const m of cleanHtml.matchAll(/<meta\b[^<>]*>/gi)) {
    const attrs = parseTagAttrs(m[0]);
    const key = (attrs.get('property') ?? attrs.get('name') ?? '').toLowerCase();
    if (key === 'description' || key === 'og:description' || key === 'twitter:description') {
      const val = sanitizeMetaText(attrs.get('content') ?? '');
      if (val && val.length >= 4 && !GENERIC_SITE_DESC_RE.test(val)) {
        description = val.slice(0, 200);
        break;
      }
    }
  }

  const text = decodeEntities(cleanHtml.replace(/<[^<>]+>/g, ' ')).replace(/\s+/g, ' ');

  let uploadDate: string | undefined;
  const labeledDate = text.match(
    /(?:上傳(?:時間|日期)?|發布(?:時間|日期)?|建立(?:時間|日期)?|upload(?:ed)?(?:\s+(?:date|time|at))?)[^0-9]{0,16}(20\d{2}[/-]\d{1,2}[/-]\d{1,2}(?:\s+\d{1,2}:\d{2})?)/i,
  );
  if (labeledDate) {
    uploadDate = labeledDate[1].replace(/\//g, '-');
  } else {
    const plainDate = text.match(/\b(20\d{2}[/-]\d{1,2}[/-]\d{1,2}(?:\s+\d{1,2}:\d{2})?)\b/);
    if (plainDate) uploadDate = plainDate[1].replace(/\//g, '-');
  }

  let fileSize: string | undefined;
  const sizeMatch = text.match(
    /(?:(?:檔案)?大小|size)[^0-9]{0,12}(\d+(?:\.\d{1,2})?\s*(?:KB|MB|GB|Bytes?))/i,
  );
  if (sizeMatch) {
    fileSize = sizeMatch[1].replace(/\s+/g, ' ').trim();
  }

  let expiresText: string | undefined;
  const expMatch = text.match(
    /(?:到期(?:時間|日期)?|有效期限|過期(?:時間|日期)?|保留至|expires?(?:\s+(?:at|on|in))?)[^0-9\u4e00-\u9fff]{0,10}(20\d{2}[/-]\d{1,2}[/-]\d{1,2}(?:\s+\d{1,2}:\d{2})?|\d+\s*(?:天|小時|日|days?|hours?))/i,
  );
  if (expMatch) {
    expiresText = expMatch[1].replace(/\//g, '-').trim();
  }

  return {
    ...(title ? { title } : {}),
    ...(description && description !== title ? { description } : {}),
    ...(uploadDate ? { uploadDate } : {}),
    ...(fileSize ? { fileSize } : {}),
    ...(expiresText ? { expiresText } : {}),
  };
}

function hasDirectVideoPathname(rawHref: string, pageUrl: string): boolean {
  try {
    const u = new URL(rawHref, pageUrl);
    return DIRECT_VIDEO_URL_RE.test(u.pathname);
  } catch {
    return false;
  }
}

function hasDirectRasterPathname(rawHref: string, pageUrl: string): boolean {
  try {
    const u = new URL(rawHref, pageUrl);
    return DIRECT_RASTER_HREF_RE.test(u.pathname);
  } catch {
    return false;
  }
}

function normalizeCandidateVideoUrl(
  raw: string | undefined,
  pageUrl: string,
  requireVideoPathExt = false,
): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith('data:') || trimmed.startsWith('blob:')) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed, pageUrl);
  } catch {
    return null;
  }
  const resolved = parsed.href;
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password) return null;
  if (!isPublicWebUrl(resolved) || isDestructiveShortMediaUrl(resolved)) return null;
  if (requireVideoPathExt && !DIRECT_VIDEO_URL_RE.test(parsed.pathname)) return null;
  if (NON_CONTENT_IMG_URL_RE.test(resolved)) return null;
  return resolved;
}

function isBareOrWwwSameHost(imgUrl: URL, pageUrlObj: URL | null): boolean {
  if (!pageUrlObj) return false;
  const imgHost = imgUrl.hostname.toLowerCase().replace(/^www\./, '');
  const pageHost = pageUrlObj.hostname.toLowerCase().replace(/^www\./, '');
  return imgHost === pageHost;
}

function isSiteAssetImageUrl(imgUrl: URL, pageUrlObj: URL | null): boolean {
  if (!isBareOrWwwSameHost(imgUrl, pageUrlObj)) return false;
  if (UPLOADED_MEDIA_HINT_RE.test(imgUrl.href)) return false;
  const path = imgUrl.pathname;
  // On bare/www short-media hosts, top-level `/img/` and `/images/` house site UI/marketing assets
  // (author uploads live on CDN subdomains or `/uploads/`, `/files/`, `/p/`, `/20YYYYMMDD/`).
  if (ROOT_HOST_SITE_IMG_DIR_RE.test(path)) return true;
  if (BRAND_IMG_PATH_RE.test(path) || ROOT_HOST_SITE_DECOR_PATH_RE.test(path)) return true;
  return false;
}

function normalizeCandidateImageUrl(raw: string | undefined, pageUrl: string): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith('data:') || trimmed.startsWith('blob:')) return null;
  let parsed: URL;
  let pageUrlObj: URL | null = null;
  try {
    parsed = new URL(trimmed, pageUrl);
  } catch {
    return null;
  }
  try {
    pageUrlObj = new URL(pageUrl);
  } catch {
    pageUrlObj = null;
  }
  const resolved = parsed.href;
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
  if (!isPublicWebUrl(resolved) || isDestructiveShortMediaUrl(resolved)) return null;
  if (SVG_OR_ICO_PATH_RE.test(parsed.pathname) || NON_CONTENT_IMG_URL_RE.test(resolved)) return null;
  if (isSiteAssetImageUrl(parsed, pageUrlObj)) return null;
  return resolved;
}

function isSiteChromeContainer(attrs: Map<string, string>): boolean {
  const role = (attrs.get('role') ?? '').trim().toLowerCase();
  if (role && CHROME_CONTAINER_ROLES.has(role)) return true;
  const hay = `${attrs.get('class') ?? ''} ${attrs.get('id') ?? ''}`;
  return CHROME_CONTAINER_ATTR_RE.test(hay);
}

function containsUploadedMedia(slice: string, pageUrl: string): boolean {
  if (/<video\b/i.test(slice)) return true;
  if (slice.includes('<img') || slice.includes('<IMG')) {
    for (const m of slice.matchAll(/<img\b[^<>]*>/gi)) {
      const imgAttrs = parseTagAttrs(m[0]);
      const rawSrc = imgAttrs.get('data-original') || imgAttrs.get('data-src') || imgAttrs.get('data-lazy-src') || imgAttrs.get('src');
      const norm = normalizeCandidateImageUrl(rawSrc, pageUrl);
      if (norm && UPLOADED_MEDIA_HINT_RE.test(norm)) return true;
    }
  }
  return false;
}

/**
 * Linear-time (`O(N)`) removal of non-semantic site-chrome containers (`<div class="navbar">`, `<div class="footer">`,
 * `<div class="promo">`, `<section class="tutorial">`, etc.), respecting same-tag nesting depth and preserving any
 * container that wraps real uploaded media (`<video>` or `UPLOADED_MEDIA_HINT_RE` `<img>`).
 */
function stripSiteChromeContainers(html: string, pageUrl: string): string {
  const lower = asciiLower(html);
  const len = html.length;
  let out = '';
  let cursor = 0;

  while (cursor < len) {
    const lt = lower.indexOf('<', cursor);
    if (lt < 0) {
      out += html.slice(cursor);
      break;
    }
    const openEnd = lower.indexOf('>', lt + 1);
    if (openEnd < 0) {
      out += html.slice(cursor);
      break;
    }
    const tagSlice = html.slice(lt + 1, openEnd);
    const nestedLt = tagSlice.indexOf('<');
    if (nestedLt >= 0) {
      const nextLtPos = lt + 1 + nestedLt;
      out += html.slice(cursor, nextLtPos);
      cursor = nextLtPos;
      continue;
    }
    const m = tagSlice.match(/^([a-zA-Z][a-zA-Z0-9]*)\b([\s\S]*)$/);
    if (!m) {
      out += html.slice(cursor, openEnd + 1);
      cursor = openEnd + 1;
      continue;
    }
    const tagName = asciiLower(m[1]);
    const rest = m[2];
    const isSelfClosing = rest.trimEnd().endsWith('/');
    if (CHROME_CONTAINER_TAGS.has(tagName) && isSiteChromeContainer(parseTagAttrs(rest))) {
      if (isSelfClosing) {
        out += html.slice(cursor, lt) + ' ';
        cursor = openEnd + 1;
        continue;
      }
      let depth = 1;
      let scan = openEnd + 1;
      const openTok = `<${tagName}`;
      const closeTok = `</${tagName}`;
      let nextOpen = lower.indexOf(openTok, scan);
      let nextClose = lower.indexOf(closeTok, scan);
      while (scan < len && depth > 0) {
        if (nextClose >= 0 && nextClose < scan) nextClose = lower.indexOf(closeTok, scan);
        if (nextClose < 0) {
          scan = len;
          break;
        }
        if (nextOpen >= 0 && nextOpen < scan) nextOpen = lower.indexOf(openTok, scan);
        if (nextOpen >= 0 && nextOpen < nextClose) {
          const ch = lower.charCodeAt(nextOpen + openTok.length);
          const endOfOpen = lower.indexOf('>', nextOpen + openTok.length);
          if (endOfOpen < 0) {
            scan = len;
            break;
          }
          if ((ch === 62 || ch === 32 || ch === 9 || ch === 10 || ch === 13 || ch === 47) && lower.charCodeAt(endOfOpen - 1) !== 47) {
            depth++;
          }
          scan = endOfOpen + 1;
        } else {
          const ch = lower.charCodeAt(nextClose + closeTok.length);
          const endOfClose = lower.indexOf('>', nextClose + closeTok.length);
          if (endOfClose < 0) {
            scan = len;
            break;
          }
          if (ch === 62 || ch === 32 || ch === 9 || ch === 10 || ch === 13) {
            depth--;
          }
          scan = endOfClose + 1;
        }
      }
      if (containsUploadedMedia(html.slice(openEnd + 1, scan), pageUrl)) {
        out += html.slice(cursor, openEnd + 1);
        cursor = openEnd + 1;
      } else {
        out += html.slice(cursor, lt) + ' ';
        cursor = scan;
      }
      continue;
    }
    out += html.slice(cursor, openEnd + 1);
    cursor = openEnd + 1;
  }
  return out;
}

/** Strips `<button>...</button>` icon wrappers unless they wrap an uploaded photo URL (`UPLOADED_MEDIA_HINT_RE`). */
function stripNonMediaButtonBlocks(html: string, pageUrl: string): string {
  const lower = asciiLower(html);
  let out = '';
  let cursor = 0;
  const len = html.length;
  while (cursor < len) {
    const lt = lower.indexOf('<button', cursor);
    if (lt < 0) {
      out += html.slice(cursor);
      break;
    }
    const after = lower.charCodeAt(lt + 7);
    if (after !== 62 && after !== 32 && after !== 9 && after !== 10 && after !== 13 && after !== 47) {
      out += html.slice(cursor, lt + 7);
      cursor = lt + 7;
      continue;
    }
    const openEnd = lower.indexOf('>', lt + 7);
    if (openEnd < 0) {
      out += html.slice(cursor);
      break;
    }
    const closeStart = lower.indexOf('</button', openEnd + 1);
    if (closeStart < 0) {
      out += html.slice(cursor);
      break;
    }
    const closeEnd = lower.indexOf('>', closeStart + 8);
    if (closeEnd < 0) {
      out += html.slice(cursor);
      break;
    }
    const innerHtml = html.slice(openEnd + 1, closeStart);
    let wrapsUploadedPhoto = false;
    if (innerHtml.includes('<img') || innerHtml.includes('<IMG')) {
      for (const m of innerHtml.matchAll(/<img\b[^<>]*>/gi)) {
        const imgAttrs = parseTagAttrs(m[0]);
        const rawSrc = imgAttrs.get('data-original') || imgAttrs.get('data-src') || imgAttrs.get('data-lazy-src') || imgAttrs.get('src');
        const norm = normalizeCandidateImageUrl(rawSrc, pageUrl);
        if (norm && UPLOADED_MEDIA_HINT_RE.test(norm)) {
          wrapsUploadedPhoto = true;
          break;
        }
      }
    }
    if (wrapsUploadedPhoto) {
      out += html.slice(cursor, closeEnd + 1);
    } else {
      out += html.slice(cursor, lt) + ' ';
    }
    cursor = closeEnd + 1;
  }
  return out;
}

function parseHtmlPixelAttr(raw: string | undefined): number {
  if (!raw) return NaN;
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed || trimmed.endsWith('%')) return NaN;
  const m = trimmed.match(/^(\d+(?:\.\d+)?)(?:px)?$/);
  return m ? Number(m[1]) : NaN;
}

function hasTinyInlineOrUtilitySize(attrs: Map<string, string>): boolean {
  const w = parseHtmlPixelAttr(attrs.get('width'));
  const h = parseHtmlPixelAttr(attrs.get('height'));
  if ((Number.isFinite(w) && w > 0 && w < 80) || (Number.isFinite(h) && h > 0 && h < 80)) return true;
  const style = (attrs.get('style') ?? '').toLowerCase();
  if (style) {
    const sw = style.match(/(?:^|[;\s])(?:max-)?width\s*:\s*(\d+(?:\.\d+)?)px/);
    const sh = style.match(/(?:^|[;\s])(?:max-)?height\s*:\s*(\d+(?:\.\d+)?)px/);
    if ((sw && Number(sw[1]) > 0 && Number(sw[1]) < 80) || (sh && Number(sh[1]) > 0 && Number(sh[1]) < 80)) {
      return true;
    }
  }
  const cls = attrs.get('class') ?? '';
  if (cls) {
    if (TINY_TW_SIZE_CLASS_RE.test(cls)) return true;
    for (const m of cls.matchAll(TINY_TW_ARBITRARY_PX_RE)) {
      const px = Number(m[1]);
      if (Number.isFinite(px) && px > 0 && px < 80) return true;
    }
  }
  return false;
}

/**
 * Removes `<a href="...">...</a>` blocks whose `href` navigates to a webpage (site nav, homepage,
 * social links, ads, promos) while keeping anchors that link directly to a raster image, `#` lightbox,
 * or wrap an author-uploaded media image (`UPLOADED_MEDIA_HINT_RE`).
 */
function stripNonImageAnchorBlocks(html: string, pageUrl: string): string {
  const lower = asciiLower(html);
  let out = '';
  let cursor = 0;
  const len = html.length;
  const findCloseAnchor = (from: number): number => {
    let idx = from;
    while (idx < len) {
      const hit = lower.indexOf('</a', idx);
      if (hit < 0) return -1;
      const ch = lower.charCodeAt(hit + 3);
      if (ch === 62 || ch === 32 || ch === 9 || ch === 10 || ch === 13 || ch === 47) return hit;
      idx = hit + 3;
    }
    return -1;
  };
  while (cursor < len) {
    const lt = lower.indexOf('<a', cursor);
    if (lt < 0) {
      out += html.slice(cursor);
      break;
    }
    const after = lower.charCodeAt(lt + 2);
    if (after !== 62 && after !== 32 && after !== 9 && after !== 10 && after !== 13) {
      out += html.slice(cursor, lt + 2);
      cursor = lt + 2;
      continue;
    }
    const openEnd = lower.indexOf('>', lt + 2);
    if (openEnd < 0) {
      out += html.slice(cursor);
      break;
    }
    const closeStart = findCloseAnchor(openEnd + 1);
    if (closeStart < 0) {
      out += html.slice(cursor);
      break;
    }
    const closeEnd = lower.indexOf('>', closeStart + 3);
    if (closeEnd < 0) {
      out += html.slice(cursor);
      break;
    }
    const attrs = parseTagAttrs(html.slice(lt + 2, openEnd));
    const href = (attrs.get('href') ?? '').trim();
    const innerHtml = html.slice(openEnd + 1, closeStart);
    let wrapsUploadedPhoto = false;
    if (innerHtml.includes('<img') || innerHtml.includes('<IMG')) {
      for (const m of innerHtml.matchAll(/<img\b[^<>]*>/gi)) {
        const imgAttrs = parseTagAttrs(m[0]);
        const rawSrc = imgAttrs.get('data-original') || imgAttrs.get('data-src') || imgAttrs.get('data-lazy-src') || imgAttrs.get('src');
        const norm = normalizeCandidateImageUrl(rawSrc, pageUrl);
        if (norm && UPLOADED_MEDIA_HINT_RE.test(norm)) {
          wrapsUploadedPhoto = true;
          break;
        }
      }
    }
    const keepAnchor =
      !href ||
      href.startsWith('#') ||
      /^javascript:/i.test(href) ||
      hasDirectRasterPathname(href, pageUrl) ||
      hasDirectVideoPathname(href, pageUrl) ||
      wrapsUploadedPhoto;
    if (keepAnchor) {
      out += html.slice(cursor, closeEnd + 1);
    } else {
      out += html.slice(cursor, lt) + ' ';
    }
    cursor = closeEnd + 1;
  }
  return out;
}

/**
 * Extracts ONLY author-uploaded content images (and video presence) from an unlocked `lurl.cc` / `myppt.cc`
 * HTML page. Strips page chrome (`<header>`, `<nav>`, `<footer>`, `<aside>`), ad/navigation link wrappers,
 * logos, icons, site assets, SVG, tiny decorative elements, and never falls back to generic `og:image`
 * site link-card graphics.
 */
export function extractShortMediaFromHtml(
  html: string,
  pageUrl: string,
  _opts: { allowOgImage?: boolean } = {},
): {
  images: string[];
  videos: string[];
  poster?: string;
  hasVideo: boolean;
  hasPreloadMedia?: boolean;
  title?: string;
  description?: string;
  uploadDate?: string;
  fileSize?: string;
  expiresText?: string;
} {
  const withoutScripts = stripNonVisibleHtml(html);
  // Collect `<meta property="og:image">` / `twitter:image` URLs so root-host site card graphics echoed in <body> are ignored.
  const metaOgImages = new Set<string>();
  let pageUrlObj: URL | null = null;
  try {
    pageUrlObj = new URL(pageUrl);
  } catch {
    pageUrlObj = null;
  }
  for (const m of withoutScripts.matchAll(/<meta\b[^<>]*>/gi)) {
    const attrs = parseTagAttrs(m[0]);
    const key = (attrs.get('property') ?? attrs.get('name') ?? '').toLowerCase();
    if (
      key === 'og:image' ||
      key === 'og:image:url' ||
      key === 'og:image:secure_url' ||
      key === 'twitter:image' ||
      key === 'twitter:image:src'
    ) {
      const rawOg = (attrs.get('content') ?? '').trim();
      if (rawOg) {
        try {
          const ogUrl = new URL(rawOg, pageUrl);
          if (isBareOrWwwSameHost(ogUrl, pageUrlObj) && !UPLOADED_MEDIA_HINT_RE.test(ogUrl.href)) {
            metaOgImages.add(ogUrl.href);
            metaOgImages.add(`${ogUrl.origin}${ogUrl.pathname}`);
          }
        } catch {
          // ignore
        }
      }
    }
  }
  const isEchoedMetaOgImage = (normUrl: string): boolean => {
    if (metaOgImages.size === 0) return false;
    if (metaOgImages.has(normUrl)) return true;
    try {
      const u = new URL(normUrl);
      return metaOgImages.has(`${u.origin}${u.pathname}`);
    } catch {
      return false;
    }
  };
  // Strip page-chrome landmarks (`<header>`, `<nav>`, `<footer>`, `<aside>`), non-semantic chrome divs, icon buttons, and non-image link wrappers.
  const semanticMain = stripPairedTagBlocks(withoutScripts, ['header', 'nav', 'footer', 'aside']);
  const mainHtml = stripSiteChromeContainers(semanticMain, pageUrl);
  const bodyContent = stripNonMediaButtonBlocks(stripNonImageAnchorBlocks(mainHtml, pageUrl), pageUrl);

  const rawImages: string[] = [];
  const preloadImages: string[] = [];
  const preloadVideos: string[] = [];
  const seen = new Set<string>();
  const add = (raw: string | undefined) => {
    if (rawImages.length >= MAX_IMAGES * 2) return;
    const norm = normalizeCandidateImageUrl(raw, pageUrl);
    if (!norm || seen.has(norm)) return;
    seen.add(norm);
    rawImages.push(norm);
  };

  // Real `lurl.cc` and `myppt.cc` unlocked pages emit the uploaded photo/video in `<link rel="preload" as="image|video" href="...">` in `<head>`.
  for (const m of withoutScripts.matchAll(/<link\b[^<>]*>/gi)) {
    const attrs = parseTagAttrs(m[0]);
    const rel = (attrs.get('rel') ?? '').toLowerCase().split(/\s+/);
    if (!rel.includes('preload')) continue;
    const asType = (attrs.get('as') ?? '').toLowerCase();
    const href = attrs.get('href');
    if (!href) continue;
    if (asType === 'image' || (!asType && hasDirectRasterPathname(href, pageUrl))) {
      const norm = normalizeCandidateImageUrl(href, pageUrl);
      if (norm && !isEchoedMetaOgImage(norm) && !seen.has(norm)) {
        seen.add(norm);
        preloadImages.push(norm);
        rawImages.push(norm);
      }
    } else if (asType === 'video') {
      const normV = normalizeCandidateVideoUrl(href, pageUrl, false);
      if (normV) preloadVideos.push(normV);
    }
  }

  for (const m of bodyContent.matchAll(/<img\b[^<>]*>/gi)) {
    const attrs = parseTagAttrs(m[0]);
    const structuralClsId = `${attrs.get('class') ?? ''} ${attrs.get('id') ?? ''}`;
    const captionAltTitle = `${attrs.get('alt') ?? ''} ${attrs.get('title') ?? ''}`;
    const clsId = `${structuralClsId} ${captionAltTitle}`;
    const lazySrc = attrs.get('data-original') || attrs.get('data-src') || attrs.get('data-lazy-src');
    const rawCandidate = lazySrc || attrs.get('src');
    const normCandidate = normalizeCandidateImageUrl(rawCandidate, pageUrl);
    if (!normCandidate) continue;
    if (isEchoedMetaOgImage(normCandidate)) continue;
    if (NON_CONTENT_IMG_ATTR_RE.test(clsId)) continue;
    const isUploadedCandidate = UPLOADED_MEDIA_HINT_RE.test(normCandidate);
    if (SITE_DECOR_IMG_ATTR_RE.test(structuralClsId)) continue;
    if (!isUploadedCandidate && SITE_DECOR_IMG_ATTR_RE.test(captionAltTitle)) continue;
    // Reject brand-named alt/class (e.g. alt="MyPPT 短網址") unless the image URL itself is an uploaded photo path.
    if (BRAND_IMG_ATTR_RE.test(clsId) && !isUploadedCandidate) continue;
    // Only filter spinner/loading/placeholder class names when no real lazy `data-src` URL is attached.
    if (!lazySrc && LAZY_PLACEHOLDER_ATTR_RE.test(clsId)) continue;
    if (hasTinyInlineOrUtilitySize(attrs)) continue;
    add(normCandidate);
  }

  // Also check direct raster image `<a href="...jpg|png|webp">` download links on unlocked pages.
  if (rawImages.length === 0) {
    for (const m of bodyContent.matchAll(/<a\b[^<>]*>/gi)) {
      const attrs = parseTagAttrs(m[0]);
      const href = attrs.get('href');
      if (href && hasDirectRasterPathname(href, pageUrl)) {
        add(href);
      }
    }
  }

  // Extract direct video URLs (`<video src>`, `<source src>`, direct video download `<a href="...mp4|webm">`) and optional poster.
  const videos: string[] = [];
  const seenVideos = new Set<string>();
  const addVideo = (raw: string | undefined, requireVideoPathExt = false) => {
    if (videos.length >= MAX_VIDEOS) return;
    const norm = normalizeCandidateVideoUrl(raw, pageUrl, requireVideoPathExt);
    if (!norm || seenVideos.has(norm)) return;
    seenVideos.add(norm);
    videos.push(norm);
  };
  let poster: string | undefined;
  for (const pv of preloadVideos) addVideo(pv, false);
  for (const m of mainHtml.matchAll(/<video\b[^<>]*>/gi)) {
    const attrs = parseTagAttrs(m[0]);
    if (attrs.get('src')) addVideo(attrs.get('src'));
    if (attrs.get('data-src')) addVideo(attrs.get('data-src'));
    if (!poster && attrs.get('poster')) {
      const p = normalizeCandidateImageUrl(attrs.get('poster'), pageUrl);
      if (p && p.startsWith('https://')) poster = p;
    }
  }
  for (const m of mainHtml.matchAll(/<source\b[^<>]*>/gi)) {
    const attrs = parseTagAttrs(m[0]);
    const type = (attrs.get('type') ?? '').toLowerCase();
    const src = attrs.get('src') || attrs.get('data-src');
    if (src && (type.startsWith('video/') || hasDirectVideoPathname(src, pageUrl))) {
      addVideo(src, !type.startsWith('video/'));
    }
  }
  let hasVideoAnchorLink = false;
  for (const m of bodyContent.matchAll(/<a\b[^<>]*>/gi)) {
    const attrs = parseTagAttrs(m[0]);
    const href = attrs.get('href');
    if (href && hasDirectVideoPathname(href, pageUrl)) {
      hasVideoAnchorLink = true;
      if (videos.length === 0) addVideo(href, true);
    }
  }
  // If `<video>` exists in main HTML without inline src (JS-populated player), look for bounded direct HTTPS video URLs in `<script>` blocks only.
  // Excludes `?`, `#`, `@`, quotes, parens, commas, semicolons, and whitespace before the extension so query-string `.mp4` traps never match.
  if (videos.length === 0 && /<video\b/i.test(mainHtml)) {
    const scriptVideoRe =
      /https:\/\/[A-Za-z0-9._~:/!$*+%=_-]{6,300}\.(?:mp4|webm|m3u8)(?:[?#][A-Za-z0-9._~:/?#@!$&*+%=_-]{0,512})?/gi;
    for (const scriptBody of extractScriptBlocks(html)) {
      for (const m of scriptBody.matchAll(scriptVideoRe)) {
        addVideo(m[0], true);
        if (videos.length >= MAX_VIDEOS) break;
      }
      if (videos.length >= MAX_VIDEOS) break;
    }
  }

  // Prefer `<link rel="preload" as="image">` and dedicated upload/media URLs over ambiguous root-host UI images.
  // On video pages without uploaded-media photos, never fall back to ambiguous bare-host graphics.
  const preloadSet = new Set(preloadImages);
  const uploadedOnly = rawImages.filter((u) => preloadSet.has(u) || UPLOADED_MEDIA_HINT_RE.test(u));
  const images = (uploadedOnly.length > 0 ? uploadedOnly : videos.length > 0 ? [] : rawImages).slice(0, MAX_IMAGES);

  const hasVideo =
    videos.length > 0 ||
    hasVideoAnchorLink ||
    /<video\b/i.test(mainHtml) ||
    /<source\b[^<>]*type=["']video\//i.test(mainHtml);

  const hasPreloadMedia = preloadImages.length > 0 || preloadVideos.length > 0;
  const meta = extractShortMediaPageMeta(html);
  return {
    images,
    videos,
    ...(poster ? { poster } : {}),
    hasVideo,
    ...(hasPreloadMedia ? { hasPreloadMedia: true } : {}),
    ...meta,
  };
}

function isChallengeResponse(step: FetchStepResult): boolean {
  if (step.status === 403 || step.status === 503) return true;
  if (!step.html) return false;
  if (CHALLENGE_HTML_RE.test(step.html)) return true;
  const rawTitle = extractRawTitle(step.html);
  return !!rawTitle && CHALLENGE_TITLE_RE.test(rawTitle);
}

/** Validates an explicit or candidate password string (1–32 printable well-formed UTF-16 chars, no control chars). */
export function sanitizeShortMediaPassword(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.replace(/[\u0000-\u001f\u007f]/g, '').trim();
  if (!cleaned || cleaned.length > MAX_PASSWORD_CHARS) return null;
  // Reject unpaired UTF-16 surrogates so `encodeURIComponent` never throws `URIError`.
  for (let i = 0; i < cleaned.length; i++) {
    const c = cleaned.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      const next = i + 1 < cleaned.length ? cleaned.charCodeAt(i + 1) : 0;
      if (next < 0xdc00 || next > 0xdfff) return null;
      i++;
    } else if (c >= 0xdc00 && c <= 0xdfff) {
      return null;
    }
  }
  return cleaned;
}

/**
 * Resolves a single allowlisted `lurl.cc` or `myppt.cc` link on explicit user click or unencrypted entry open.
 * Tries visible upload-date + supplied date `MMDD` candidates (max 4) or a single explicit password.
 */
export async function resolveShortMediaLink(
  rawUrl: string,
  fetcher: WebFetch,
  opts: {
    password?: string;
    candidatePasswords?: readonly string[];
    now?: number;
  } = {},
): Promise<ShortMediaResolveResult | null> {
  const trimmedRaw = typeof rawUrl === 'string' ? rawUrl.trim() : '';
  if (!isPublicWebUrl(trimmedRaw) || isDestructiveShortMediaUrl(trimmedRaw)) return null;
  const parsed: ParsedShortMediaLink | null = parseShortMediaLink(trimmedRaw);
  if (!parsed || !isAllowedShortMediaHost(parsed.host)) return null;

  // Seed public age-confirmation cookies used by `lurl.cc`, `myppt.cc`, and similar Taiwan hosts
  // so 18+ confirmation modals (`#Modal_over18years` / `age_sync`) do not block the password form or unlocked image.
  const seedAgeCookies = (targetJar: Map<string, string>) => {
    targetJar.set('over18_years', 'true');
    targetJar.set('age_sync', 'true');
    targetJar.set('over18', '1');
    targetJar.set('is_over18', '1');
  };
  const jar = new Map<string, string>();
  seedAgeCookies(jar);
  const sharedDeadline = AbortSignal.timeout(12_000);
  let initial: FetchStepResult | null;
  try {
    initial = await fetchAllowlistedStep(parsed.canonicalUrl, parsed.host, fetcher, jar, {
      method: 'GET',
      signal: sharedDeadline,
    });
  } catch {
    return {
      status: 'external_only',
      url: parsed.canonicalUrl,
      host: parsed.host,
      reason: 'unreachable',
      message: `Could not reach ${parsed.label} right now.`,
    };
  }

  if (!initial) {
    return {
      status: 'external_only',
      url: parsed.canonicalUrl,
      host: parsed.host,
      reason: 'unreachable',
      message: `Could not reach ${parsed.label} right now.`,
    };
  }

  if (initial.isRasterImage) {
    return {
      status: 'ok',
      url: parsed.canonicalUrl,
      host: parsed.host,
      images: [initial.url],
      mediaKind: 'image',
    };
  }

  if (initial.isDirectVideo) {
    return {
      status: 'ok',
      url: parsed.canonicalUrl,
      host: parsed.host,
      videos: [initial.url],
      mediaKind: 'video',
    };
  }

  if (isChallengeResponse(initial)) {
    return {
      status: 'external_only',
      url: parsed.canonicalUrl,
      host: parsed.host,
      reason: 'challenge',
      message: `${parsed.label} requires browser verification — open it directly.`,
    };
  }

  if (initial.status === 404 || initial.status === 410) {
    return {
      status: 'external_only',
      url: parsed.canonicalUrl,
      host: parsed.host,
      reason: 'expired',
      message: 'Expired',
    };
  }

  if (initial.status === 429 || initial.status >= 500) {
    return {
      status: 'external_only',
      url: parsed.canonicalUrl,
      host: parsed.host,
      reason: 'unreachable',
      message: `${parsed.label} is temporarily unavailable (${initial.status}).`,
    };
  }

  // If the initial response is a standalone 18+ age-confirmation interstitial `<form>` (no password form or media yet),
  // confirm it once on the same allowlisted host so the underlying password form or media becomes visible.
  let pwdForm = parsePasswordForm(initial.html, initial.url, parsed.host);
  if (!pwdForm) {
    const preMedia = extractShortMediaFromHtml(initial.html, initial.url);
    if (preMedia.images.length === 0 && preMedia.videos.length === 0 && !preMedia.hasVideo) {
      const ageForm = parseAgeVerifyForm(initial.html, initial.url, parsed.host);
      if (ageForm) {
        try {
          const ageJar = new Map(jar);
          seedAgeCookies(ageJar);
          let afterAge: FetchStepResult | null = null;
          if (ageForm.method === 'GET') {
            const u = new URL(ageForm.actionUrl);
            for (const [k, v] of Object.entries(ageForm.fields)) u.searchParams.set(k, v);
            afterAge = await fetchAllowlistedStep(u.href, parsed.host, fetcher, ageJar, {
              method: 'GET',
              referer: initial.url,
              signal: sharedDeadline,
            });
          } else {
            const params = new URLSearchParams();
            for (const [k, v] of Object.entries(ageForm.fields)) params.set(k, v);
            afterAge = await fetchAllowlistedStep(ageForm.actionUrl, parsed.host, fetcher, ageJar, {
              method: 'POST',
              body: params.toString(),
              contentType: 'application/x-www-form-urlencoded',
              referer: initial.url,
              signal: sharedDeadline,
            });
          }
          if (afterAge && isChallengeResponse(afterAge)) {
            return {
              status: 'external_only',
              url: parsed.canonicalUrl,
              host: parsed.host,
              reason: 'challenge',
              message: `${parsed.label} requires browser verification — open it directly.`,
            };
          }
          if (afterAge && afterAge.status < 400) {
            for (const [k, v] of ageJar.entries()) jar.set(k, v);
            initial = afterAge;
            if (initial.isRasterImage) {
              return {
                status: 'ok',
                url: parsed.canonicalUrl,
                host: parsed.host,
                images: [initial.url],
                mediaKind: 'image',
              };
            }
            if (initial.isDirectVideo) {
              return {
                status: 'ok',
                url: parsed.canonicalUrl,
                host: parsed.host,
                videos: [initial.url],
                mediaKind: 'video',
              };
            }
            pwdForm = parsePasswordForm(initial.html, initial.url, parsed.host);
          }
        } catch {
          // Keep original `initial` response on transient age-gate error.
        }
      }
    }
  }

  const initialMeta = extractShortMediaPageMeta(initial.html);
  const initialLockedMedia = extractShortMediaFromHtml(initial.html, initial.url);
  const initialLockedImageSet = new Set(initialLockedMedia.images);
  const initialLockedVideoSet = new Set(initialLockedMedia.videos);
  const initialHasWrongPwdText = WRONG_PASSWORD_RE.test(extractVisibleText(initial.html));
  let resolvedUrlCode: string | null = null;
  try {
    const segs = new URL(initial.url).pathname.split('/').filter(Boolean);
    const lastSeg = segs[segs.length - 1] ?? '';
    if (lastSeg && lastSeg !== parsed.code && /^[A-Za-z0-9_-]{3,40}$/.test(lastSeg)) {
      resolvedUrlCode = lastSeg;
    }
  } catch {
    // ignore
  }
  const scriptPasswordCookies = extractScriptPasswordCookieNames(
    initial.html,
    resolvedUrlCode ? [parsed.code, resolvedUrlCode] : [parsed.code],
  );

  const buildOkResult = (
    media: ReturnType<typeof extractShortMediaFromHtml>,
    extra: Partial<ShortMediaResolveResult> = {},
  ): ShortMediaResolveResult => {
    const mediaKind: ShortMediaKind =
      media.images.length > 0 && media.videos.length > 0
        ? 'mixed'
        : media.videos.length > 0
          ? 'video'
          : 'image';
    return {
      status: 'ok',
      url: parsed.canonicalUrl,
      host: parsed.host,
      ...(media.images.length > 0 ? { images: media.images } : {}),
      ...(media.videos.length > 0 ? { videos: media.videos } : {}),
      ...(media.poster ? { poster: media.poster } : {}),
      mediaKind,
      ...(media.title || initialMeta.title ? { title: media.title || initialMeta.title } : {}),
      ...(media.description || initialMeta.description ? { description: media.description || initialMeta.description } : {}),
      ...(media.uploadDate || initialMeta.uploadDate ? { uploadDate: media.uploadDate || initialMeta.uploadDate } : {}),
      ...(media.fileSize || initialMeta.fileSize ? { fileSize: media.fileSize || initialMeta.fileSize } : {}),
      ...(media.expiresText || initialMeta.expiresText ? { expiresText: media.expiresText || initialMeta.expiresText } : {}),
      ...extra,
    };
  };

  // If there is no password gate, extract media immediately.
  if (!pwdForm) {
    const media = extractShortMediaFromHtml(initial.html, initial.url);
    if (media.images.length > 0 || media.videos.length > 0) {
      return buildOkResult(media);
    }
    if (media.hasVideo) {
      return {
        status: 'external_only',
        url: parsed.canonicalUrl,
        host: parsed.host,
        reason: 'video',
        mediaKind: 'video',
        ...initialMeta,
        message: 'This link contains a video — open it directly to watch.',
      };
    }
    if (EXPIRED_TEXT_RE.test(extractVisibleText(initial.html))) {
      return {
        status: 'external_only',
        url: parsed.canonicalUrl,
        host: parsed.host,
        reason: 'expired',
        ...initialMeta,
        message: 'Expired',
      };
    }
    return {
      status: 'external_only',
      url: parsed.canonicalUrl,
      host: parsed.host,
      reason: 'no_image',
      ...initialMeta,
      message: `No previewable media found on ${parsed.label}.`,
    };
  }

  // Build bounded password candidates: either the 1 explicit password typed by the user,
  // or up to 4 deduplicated date-based `MMDD` hints (page upload date -> client dates -> Taipei today).
  const explicitPassword = sanitizeShortMediaPassword(opts.password);
  const candidates: string[] = [];
  if (explicitPassword) {
    candidates.push(explicitPassword);
  } else {
    const pushCand = (val: string | null) => {
      if (!val || candidates.includes(val) || candidates.length >= MAX_CANDIDATE_PASSWORDS) return;
      candidates.push(val);
    };
    pushCand(extractUploadDateMmdd(initial.html));
    if (Array.isArray(opts.candidatePasswords)) {
      for (const rawCand of opts.candidatePasswords) {
        pushCand(sanitizeShortMediaPassword(rawCand));
      }
    }
    pushCand(formatTaipeiMmdd(opts.now ?? Date.now()));
  }

  const triedPasswords: string[] = [];
  let sawWrongPassword = false;

  const evaluateUnlockStep = (
    step: FetchStepResult | null,
    candidate: string,
  ): ShortMediaResolveResult | 'rate_limited' | 'wrong_password' | 'continue' => {
    if (!step) return 'continue';
    if (step.isRasterImage) {
      return {
        status: 'ok',
        url: parsed.canonicalUrl,
        host: parsed.host,
        images: [step.url],
        mediaKind: 'image',
        passwordProtected: true,
        unlockedWith: candidate,
        ...initialMeta,
      };
    }
    if (step.isDirectVideo) {
      return {
        status: 'ok',
        url: parsed.canonicalUrl,
        host: parsed.host,
        videos: [step.url],
        mediaKind: 'video',
        passwordProtected: true,
        unlockedWith: candidate,
        ...initialMeta,
      };
    }
    if (isChallengeResponse(step)) {
      return {
        status: 'external_only',
        url: parsed.canonicalUrl,
        host: parsed.host,
        reason: 'challenge',
        ...initialMeta,
        message: `${parsed.label} requires browser verification — open it directly.`,
      };
    }
    if (step.status === 404 || step.status === 410) {
      return {
        status: 'external_only',
        url: parsed.canonicalUrl,
        host: parsed.host,
        reason: 'expired',
        ...initialMeta,
        message: 'Expired',
      };
    }
    if (step.status === 429 || step.status >= 500) {
      return {
        status: 'external_only',
        url: parsed.canonicalUrl,
        host: parsed.host,
        reason: 'unreachable',
        ...initialMeta,
        message: `${parsed.label} is temporarily unavailable (${step.status}).`,
      };
    }
    const stillLocked = parsePasswordForm(step.html, step.url, parsed.host) !== null;
    const stepVisibleText = extractVisibleText(step.html);
    if (RATE_LIMIT_TEXT_RE.test(stepVisibleText)) {
      return 'rate_limited';
    }
    const media = extractShortMediaFromHtml(step.html, step.url);
    const newlyAppearedImages = media.images.filter((u) => !initialLockedImageSet.has(u));
    const newlyAppearedVideos = media.videos.filter((u) => !initialLockedVideoSet.has(u));
    const hasUploadedPreload =
      media.hasPreloadMedia === true &&
      (media.images.some((u) => UPLOADED_MEDIA_HINT_RE.test(u)) || media.videos.length > 0);
    const hasNewUploadedImage =
      newlyAppearedImages.length > 0 &&
      (newlyAppearedImages.some((u) => UPLOADED_MEDIA_HINT_RE.test(u) || hasDirectRasterPathname(u, step.url)) || !stillLocked);
    const hasNewMedia = hasUploadedPreload || hasNewUploadedImage || newlyAppearedVideos.length > 0;
    const rawWrongPwd = WRONG_PASSWORD_RE.test(stepVisibleText);
    // Do not let static pre-existing error text or stale error banners veto genuinely newly revealed media.
    const isWrongPwd = rawWrongPwd && !hasNewMedia && (!initialHasWrongPwdText || stillLocked);
    if (isWrongPwd) sawWrongPassword = true;
    const unlockedByMedia =
      hasNewMedia ||
      (!isWrongPwd &&
        ((!stillLocked && (media.images.length > 0 || media.videos.length > 0)) ||
          (stillLocked &&
            (hasUploadedPreload || hasNewUploadedImage || media.videos.length > 0) &&
            (media.images.length > 0 || media.videos.length > 0))));
    if (unlockedByMedia) {
      const effectiveMedia =
        newlyAppearedImages.length > 0 && newlyAppearedImages.length < media.images.length
          ? { ...media, images: newlyAppearedImages }
          : media;
      return buildOkResult(effectiveMedia, { passwordProtected: true, unlockedWith: candidate });
    }
    if (!stillLocked && media.hasVideo) {
      return {
        status: 'external_only',
        url: parsed.canonicalUrl,
        host: parsed.host,
        reason: 'video',
        mediaKind: 'video',
        passwordProtected: true,
        unlockedWith: candidate,
        ...initialMeta,
        ...(media.title ? { title: media.title } : {}),
        message: 'Unlocked a video — open it directly to watch.',
      };
    }
    if (!stillLocked && EXPIRED_TEXT_RE.test(stepVisibleText)) {
      return {
        status: 'external_only',
        url: parsed.canonicalUrl,
        host: parsed.host,
        reason: 'expired',
        ...initialMeta,
        message: 'Expired',
      };
    }
    return isWrongPwd ? 'wrong_password' : 'continue';
  };

  const seedPasswordCookies = (targetJar: Map<string, string>, candidate: string) => {
    const encoded = encodeURIComponent(candidate);
    targetJar.set(`psc_${parsed.code}`, encoded);
    if (resolvedUrlCode) targetJar.set(`psc_${resolvedUrlCode}`, encoded);
    if (parsed.host === 'lurl.cc') {
      targetJar.set(`lurl_${parsed.code}`, encoded);
      if (resolvedUrlCode) targetJar.set(`lurl_${resolvedUrlCode}`, encoded);
    } else if (parsed.host === 'liurl.cc') {
      targetJar.set(`liurl_${parsed.code}`, encoded);
      if (resolvedUrlCode) targetJar.set(`liurl_${resolvedUrlCode}`, encoded);
    }
    for (const cookieName of scriptPasswordCookies) {
      // Never clobber an existing server-issued cookie (e.g. session/CSRF) already present in `jar`.
      if (!targetJar.has(cookieName)) {
        targetJar.set(cookieName, encoded);
      }
    }
  };

  const runCookieGetAttempt = async (candidate: string): Promise<FetchStepResult | null> => {
    const attemptJar = new Map(jar);
    seedAgeCookies(attemptJar);
    seedPasswordCookies(attemptJar, candidate);
    return fetchAllowlistedStep(initial.url, parsed.host, fetcher, attemptJar, {
      method: 'GET',
      referer: initial.url,
      signal: sharedDeadline,
    });
  };

  const runFormAttempt = async (candidate: string): Promise<FetchStepResult | null> => {
    const attemptJar = new Map(jar);
    seedAgeCookies(attemptJar);
    seedPasswordCookies(attemptJar, candidate);
    const beforeSnapshot = new Map(attemptJar);
    let step: FetchStepResult | null;
    if (pwdForm.method === 'GET') {
      const u = new URL(pwdForm.actionUrl);
      for (const [k, v] of Object.entries(pwdForm.hiddenFields)) u.searchParams.set(k, v);
      u.searchParams.set(pwdForm.passwordFieldName, candidate);
      step = await fetchAllowlistedStep(u.href, parsed.host, fetcher, attemptJar, {
        method: 'GET',
        referer: initial.url,
        signal: sharedDeadline,
      });
    } else {
      const params = new URLSearchParams();
      for (const [k, v] of Object.entries(pwdForm.hiddenFields)) params.set(k, v);
      params.set(pwdForm.passwordFieldName, candidate);
      if (!pwdForm.hasExplicitForm) {
        const legacyKey = parsed.host === 'lurl.cc' ? `lurl_${parsed.code}` : 'password';
        attemptJar.set(legacyKey, encodeURIComponent(candidate));
      }
      step = await fetchAllowlistedStep(pwdForm.actionUrl, parsed.host, fetcher, attemptJar, {
        method: 'POST',
        body: params.toString(),
        contentType: 'application/x-www-form-urlencoded',
        referer: initial.url,
        signal: sharedDeadline,
      });
    }
    if (!step || step.isRasterImage || step.isDirectVideo || step.status >= 400 || isChallengeResponse(step)) {
      return step;
    }
    // If POST/GET returned a 2xx acknowledgement that updated cookies or issued a JS/meta reload instead of a 302,
    // perform one follow-up GET with the updated cookie jar so the unlocked page renders.
    const cookiesChanged = [...attemptJar.entries()].some(([k, v]) => beforeSnapshot.get(k) !== v);
    const looksLikeReload =
      /(?:location\.reload|window\.location|location\.href\s*=|http-equiv\s*=\s*["']refresh["'])/i.test(step.html);
    if (cookiesChanged || looksLikeReload) {
      const stepVis = extractVisibleText(step.html);
      const stepMedia = extractShortMediaFromHtml(step.html, step.url);
      const stepHasNewMedia =
        stepMedia.images.some((u) => !initialLockedImageSet.has(u)) ||
        stepMedia.videos.some((u) => !initialLockedVideoSet.has(u)) ||
        (stepMedia.hasPreloadMedia === true && (stepMedia.images.length > 0 || stepMedia.videos.length > 0));
      const freshWrongWithoutCookie =
        !cookiesChanged && WRONG_PASSWORD_RE.test(stepVis) && !initialHasWrongPwdText;
      if (!stepHasNewMedia && !RATE_LIMIT_TEXT_RE.test(stepVis) && !freshWrongWithoutCookie) {
        const reloaded = await fetchAllowlistedStep(initial.url, parsed.host, fetcher, attemptJar, {
          method: 'GET',
          referer: step.url || initial.url,
          signal: sharedDeadline,
        });
        if (reloaded) return reloaded;
      }
    }
    return step;
  };

  for (const candidate of candidates) {
    triedPasswords.push(candidate);
    // Real `lurl.cc` JS-driven pages (without an explicit form action) unlock via `Cookie: psc_<code>=<MMDD>` + `GET`;
    // explicit `<form action="...">` pages (including `myppt.cc`'s `#form_paskznblsword`) submit the form first (also carrying `psc_<code>`).
    const preferCookieFirst = !pwdForm.hasExplicitAction;
    const strategies: Array<{ kind: 'cookie' | 'form'; run: () => Promise<FetchStepResult | null> }> = preferCookieFirst
      ? [
          { kind: 'cookie', run: () => runCookieGetAttempt(candidate) },
          { kind: 'form', run: () => runFormAttempt(candidate) },
        ]
      : [
          { kind: 'form', run: () => runFormAttempt(candidate) },
          { kind: 'cookie', run: () => runCookieGetAttempt(candidate) },
        ];

    for (const strategy of strategies) {
      let step: FetchStepResult | null = null;
      try {
        step = await strategy.run();
      } catch {
        if (sharedDeadline.aborted) {
          return {
            status: 'external_only',
            url: parsed.canonicalUrl,
            host: parsed.host,
            reason: 'unreachable',
            message: `Could not reach ${parsed.label} right now.`,
          };
        }
        continue;
      }
      const outcome = evaluateUnlockStep(step, candidate);
      if (outcome === 'rate_limited') {
        return {
          status: 'external_only',
          url: parsed.canonicalUrl,
          host: parsed.host,
          reason: 'unreachable',
          ...initialMeta,
          message: `${parsed.label} temporarily rate-limited password checks — try opening directly.`,
        };
      }
      if (outcome === 'wrong_password') {
        // If a passive cookie-GET failed first on a page that actually expects a form POST, still try the form strategy.
        if (strategy.kind === 'cookie' && preferCookieFirst) continue;
        break;
      }
      if (outcome !== 'continue') return outcome;
    }
  }

  return {
    status: 'password_required',
    url: parsed.canonicalUrl,
    host: parsed.host,
    passwordProtected: true,
    ...initialMeta,
    triedPasswords,
    wrongPassword: Boolean(explicitPassword) || sawWrongPassword,
    message: explicitPassword
      ? 'Password did not unlock this link. Try another password or open directly.'
      : triedPasswords.length
        ? `Tried date password (${triedPasswords.join(', ')}) — enter the password to unlock.`
        : 'This link requires a password to view.',
  };
}
