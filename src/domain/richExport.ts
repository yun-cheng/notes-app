import { strToU8, zipSync } from 'fflate';
import { extraCardMarkdown, FOLDER, isExportHiddenCard, safeIso, safeName, yamlId } from './backup';
import { todosToIcs } from './calendarExport';
import { linkTitle, resolveTags, type CardIndex } from './cardIndex';
import { cardPages, displayPhotoId, displayTitle, photoFacts } from './content';
import { toMarkdown } from './markdown';
import { repeatWord } from './repeat';
import { isStack, stackEntries, stacksOf } from './stacks';
import type { Card, JSONNode } from './types';

export { todosToIcs };

const MIME_EXT: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/avif': 'avif',
  'image/heic': 'heic',
  'video/mp4': 'mp4',
  'video/quicktime': 'mov',
  'video/webm': 'webm',
  'audio/webm': 'webm',
  'audio/mp4': 'm4a',
  'audio/mpeg': 'mp3',
  'audio/ogg': 'ogg',
  'application/pdf': 'pdf',
  'text/plain': 'txt',
};

function assetFilename(id: string, givenName: string | null, mime: string, used: Set<string>): string {
  const cleanId =
    safeName(id, 'asset')
      .replace(/\.\.+/g, '')
      .replace(/[^A-Za-z0-9._-]+/g, '-')
      .replace(/^[.-]+|[.-]+$/g, '') || 'asset';
  const rawBase = givenName?.trim()
    ? safeName(givenName, cleanId.slice(0, 12) || 'asset').replace(/\.\.+/g, '.')
    : cleanId.slice(0, 16) || 'asset';
  const dot = rawBase.lastIndexOf('.');
  let stem = (dot > 0 ? rawBase.slice(0, dot) : rawBase).replace(/\.\.+/g, '.').replace(/^[.\s-]+|[.\s-]+$/g, '');
  let ext = dot > 0 ? rawBase.slice(dot + 1).replace(/[^a-zA-Z0-9]/g, '').toLowerCase() : '';
  if (!ext) ext = MIME_EXT[mime.split(';')[0].trim().toLowerCase()] ?? 'bin';
  if (!stem) stem = cleanId.slice(0, 12) || 'asset';
  let candidate = `${stem}.${ext}`;
  for (let n = 2; used.has(candidate.toLowerCase()); n++) candidate = `${stem}-${n}.${ext}`;
  used.add(candidate.toLowerCase());
  return candidate;
}

function renderCardMarkdown(index: CardIndex, card: Card, assetMap: Map<string, string>, now = Date.now()): string {
  const titleOf = (id: string, fallback: string) => {
    const target = index.byId.get(id);
    if (target && isExportHiddenCard(target, now)) return 'Private';
    return linkTitle(index, id, fallback);
  };
  const front = [`id: ${yamlId(card.id)}`, `type: ${card.type}`, `title: ${JSON.stringify(card.title)}`];
  if (card.template) front.push('template: true');
  if (card.archived) front.push('archived: true');
  if (card.color) front.push(`color: ${card.color}`);
  if (card.pinnedAt) front.push(`pinned: ${safeIso(card.pinnedAt)}`);
  if (card.forwardedFrom) front.push(`forwardedFrom: ${JSON.stringify(card.forwardedFrom)}`);
  if (card.location) {
    front.push(`location: ${JSON.stringify(card.location.label ? `${card.location.label} (${card.location.lat}, ${card.location.lng})` : `${card.location.lat}, ${card.location.lng}`)}`);
  }
  if (card.type === 'todo') {
    front.push(`status: ${card.status}`);
    if (card.waiting) front.push('waiting: true');
    if (card.start) front.push(`start: ${card.start}`);
    if (card.due) front.push(`due: ${card.due}`);
    if (card.due && card.dueTime) front.push(`time: "${card.dueTime}"`);
    if (card.due && card.repeat) front.push(`repeat: ${repeatWord(card.repeat)}`);
  }
  const tags = resolveTags(index, card.tags);
  if (tags.length) front.push(`tags: [${tags.map((t) => JSON.stringify(t.title)).join(', ')}]`);
  front.push(`created: ${safeIso(card.createdAt)}`, `updated: ${safeIso(card.updatedAt)}`);

  const pages = cardPages(card)
    .map((page, i) => `\n\n## Page ${i + 2}\n\n${toMarkdown(page, titleOf)}`)
    .join('');
  const entries = isStack(card) ? stackEntries(card, index.byId, stacksOf(index)).filter((e) => !isExportHiddenCard(e, now)) : [];
  const stacked = entries.length
    ? `\n\n## In this stack\n\n${entries.map((e, i) => `${i + 1}. [[${titleOf(e.id, displayTitle(e))}]]`).join('\n')}`
    : '';
  let body = toMarkdown(card.content, titleOf) + pages + stacked + extraCardMarkdown(card);

  if (assetMap.size > 0) {
    body = body.replace(/\(attachment:([^)]+)\)/g, (match, id: string) => {
      const file = assetMap.get(id);
      if (!file) return match;
      const encoded = encodeURIComponent(file).replace(/\(/g, '%28').replace(/\)/g, '%29');
      return `(../assets/${encoded})`;
    });
  }

  return `---\n${front.join('\n')}\n---\n\n# ${card.title || displayTitle(card)}\n\n${body}\n`;
}

export interface ExportPhotoRef {
  /** Base photo ID referenced in the card document. */
  refId: string;
  /** Edited render blob ID when edited, otherwise `refId`. */
  fetchId: string;
}

/** Collects unique photo references across all pages of exportable `cards` (resolving edited photo blob IDs). */
export function collectPhotoRefs(cards: Card[], now = Date.now()): ExportPhotoRef[] {
  const seen = new Map<string, ExportPhotoRef>();
  const walk = (node: JSONNode | undefined) => {
    if (!node) return;
    if (node.type === 'photo' && typeof node.attrs?.id === 'string' && node.attrs.id) {
      const refId = node.attrs.id;
      if (!seen.has(refId)) {
        seen.set(refId, { refId, fetchId: displayPhotoId(refId, photoFacts(node.attrs)) });
      }
    }
    for (const child of node.content ?? []) walk(child);
  };
  for (const card of cards) {
    if (card.deleted || isExportHiddenCard(card, now)) continue;
    for (const page of [card.content, ...cardPages(card)]) walk(page);
  }
  return [...seen.values()];
}

interface ExportAssetRef extends ExportPhotoRef {
  name: string | null;
  mime: string | null;
}

function collectMarkdownAssets(cards: Card[]): ExportAssetRef[] {
  const seen = new Map<string, ExportAssetRef>();
  const walk = (node: JSONNode | undefined) => {
    if (!node) return;
    if (node.type === 'photo' && typeof node.attrs?.id === 'string' && node.attrs.id) {
      const refId = node.attrs.id;
      if (!seen.has(refId)) {
        seen.set(refId, { refId, fetchId: displayPhotoId(refId, photoFacts(node.attrs)), name: null, mime: null });
      }
    } else if (node.type === 'file' && typeof node.attrs?.id === 'string' && node.attrs.id) {
      const refId = node.attrs.id;
      if (!seen.has(refId)) {
        seen.set(refId, {
          refId,
          fetchId: refId,
          name: typeof node.attrs?.name === 'string' ? node.attrs.name : null,
          mime: typeof node.attrs?.mime === 'string' ? node.attrs.mime : null,
        });
      }
    }
    for (const child of node.content ?? []) walk(child);
  };
  for (const card of cards) {
    for (const page of [card.content, ...cardPages(card)]) walk(page);
  }
  return [...seen.values()];
}

const DEFAULT_MAX_ZIP_TOTAL_BYTES = 150 * 1024 * 1024;
const DEFAULT_MAX_ZIP_ASSET_BYTES = 50 * 1024 * 1024;

/**
 * Exports a chosen set of cards (single card, single space, or full account) as a Markdown + Media `.zip` bundle
 * with all reachable Markdown-referenced photos/files packed into `assets/` and relative Markdown links rewritten.
 */
export async function buildMarkdownMediaZip(
  index: CardIndex,
  cards: Card[],
  loadBlob?: (id: string) => Promise<Blob | null>,
  onProgress?: (done: number, total: number) => void,
  opts?: { maxTotalBytes?: number; maxAssetBytes?: number; signal?: AbortSignal; now?: number },
): Promise<{ zipBytes: Uint8Array; cardCount: number; assetCount: number; skippedAssets: number }> {
  const now = opts?.now ?? Date.now();
  const maxTotalBytes = opts?.maxTotalBytes ?? DEFAULT_MAX_ZIP_TOTAL_BYTES;
  const maxAssetBytes = opts?.maxAssetBytes ?? DEFAULT_MAX_ZIP_ASSET_BYTES;
  const live = cards.filter((c) => !c.deleted && !index.lockedCards.has(c.id) && !isExportHiddenCard(c, now));
  const wantedAssets = collectMarkdownAssets(live);

  const zipEntries: Record<string, Uint8Array> = {};
  const filenameByRefId = new Map<string, string>();
  const filenameByBlobId = new Map<string, string>();
  const usedAssetNames = new Set<string>();
  let totalAssetBytes = 0;
  let skippedAssets = 0;

  if (loadBlob && wantedAssets.length > 0) {
    let done = 0;
    const total = wantedAssets.length;
    for (const ref of wantedAssets) {
      if (opts?.signal?.aborted) throw new Error('Export cancelled.');
      const reused = filenameByBlobId.get(ref.fetchId);
      if (reused) {
        filenameByRefId.set(ref.refId, reused);
      } else {
        try {
          const blob = await loadBlob(ref.fetchId);
          if (opts?.signal?.aborted) throw new Error('Export cancelled.');
          if (blob && blob.size > 0) {
            if (blob.size > maxAssetBytes || totalAssetBytes + blob.size > maxTotalBytes) {
              skippedAssets++;
            } else {
              const mime = blob.type || ref.mime || 'application/octet-stream';
              const file = assetFilename(ref.refId, ref.name, mime, usedAssetNames);
              zipEntries[`assets/${file}`] = new Uint8Array(await blob.arrayBuffer());
              totalAssetBytes += blob.size;
              filenameByBlobId.set(ref.fetchId, file);
              filenameByRefId.set(ref.refId, file);
            }
          }
        } catch (err) {
          if (opts?.signal?.aborted) throw err;
          // Skip unreadable attachment without aborting export.
        }
      }
      done++;
      onProgress?.(done, total);
    }
  }

  if (opts?.signal?.aborted) throw new Error('Export cancelled.');
  const usedPaths = new Set<string>();
  for (const card of live) {
    const base = safeName(card.title || displayTitle(card));
    let path = `${FOLDER[card.type]}/${base}.md`;
    for (let n = 2; usedPaths.has(path.toLowerCase()); n++) path = `${FOLDER[card.type]}/${base} (${n}).md`;
    usedPaths.add(path.toLowerCase());
    zipEntries[path] = strToU8(renderCardMarkdown(index, card, filenameByRefId, now));
  }

  return {
    zipBytes: zipSync(zipEntries, { level: 0 }),
    cardCount: live.length,
    assetCount: filenameByBlobId.size,
    skippedAssets,
  };
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function safeHref(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return /^https?:\/\//i.test(trimmed) || /^mailto:/i.test(trimmed) ? trimmed : null;
}

function renderInlineHtml(nodes: JSONNode[] | undefined, titleOf: (id: string, fallback: string) => string): string {
  return (nodes ?? [])
    .map((n) => {
      if (n.type === 'hardBreak') return '<br/>';
      if (n.type === 'cardLink') {
        return `<span class="chip">${escapeHtml(titleOf(String(n.attrs?.id ?? ''), String(n.attrs?.label ?? '')))}</span>`;
      }
      if (n.type !== 'text') return '';
      let html = escapeHtml(n.text ?? '');
      for (const mark of n.marks ?? []) {
        if (mark.type === 'code') html = `<code>${html}</code>`;
        else if (mark.type === 'bold') html = `<strong>${html}</strong>`;
        else if (mark.type === 'italic') html = `<em>${html}</em>`;
        else if (mark.type === 'strike') html = `<del>${html}</del>`;
        else if (mark.type === 'link') {
          const href = safeHref(mark.attrs?.href);
          if (href) html = `<a href="${escapeHtml(href)}">${html}</a>`;
        }
      }
      return html;
    })
    .join('');
}

/** Raster MIME allowlist for inline HTML export (excludes SVG to prevent embedded script execution). */
export const SAFE_RASTER_MIMES: ReadonlySet<string> = new Set([
  'image/jpeg',
  'image/png',
  'image/gif',
  'image/webp',
  'image/avif',
  'image/bmp',
]);
const SAFE_RASTER_DATA_URL_RE = /^data:image\/(?:jpeg|png|gif|webp|avif|bmp);base64,[A-Za-z0-9+/=]+$/i;

function renderBlockHtml(
  node: JSONNode,
  titleOf: (id: string, fallback: string) => string,
  imageDataUrls: Map<string, string>,
): string {
  switch (node.type) {
    case 'paragraph': {
      const inner = renderInlineHtml(node.content, titleOf);
      return inner ? `<p>${inner}</p>` : '';
    }
    case 'heading': {
      const rawLvl = Number(node.attrs?.level ?? 2);
      const lvl = Number.isFinite(rawLvl) ? Math.min(6, Math.max(1, Math.trunc(rawLvl))) : 2;
      return `<h${lvl}>${renderInlineHtml(node.content, titleOf)}</h${lvl}>`;
    }
    case 'bulletList':
      return `<ul>${(node.content ?? []).map((li) => `<li>${renderBlocksHtml(li.content, titleOf, imageDataUrls)}</li>`).join('')}</ul>`;
    case 'orderedList':
      return `<ol>${(node.content ?? []).map((li) => `<li>${renderBlocksHtml(li.content, titleOf, imageDataUrls)}</li>`).join('')}</ol>`;
    case 'taskList':
      return `<ul class="tasks">${(node.content ?? [])
        .map((li) => {
          const checked = li.attrs?.checked === true;
          return `<li><span>${checked ? '☑' : '☐'}</span> ${renderBlocksHtml(li.content, titleOf, imageDataUrls)}</li>`;
        })
        .join('')}</ul>`;
    case 'blockquote':
      return `<blockquote>${renderBlocksHtml(node.content, titleOf, imageDataUrls)}</blockquote>`;
    case 'codeBlock': {
      const code = (node.content ?? []).map((t) => t.text ?? '').join('');
      return `<pre><code>${escapeHtml(code)}</code></pre>`;
    }
    case 'photo': {
      const id = String(node.attrs?.id ?? '');
      const alt = escapeHtml(String(node.attrs?.alt || 'Photo'));
      const dataUrl = imageDataUrls.get(id);
      const safeDataUrl = dataUrl && SAFE_RASTER_DATA_URL_RE.test(dataUrl) ? escapeHtml(dataUrl) : null;
      return safeDataUrl ? `<figure><img src="${safeDataUrl}" alt="${alt}" /></figure>` : `<p class="muted">[Photo: ${alt}]</p>`;
    }
    case 'file': {
      const name = escapeHtml(String(node.attrs?.name || 'Attachment'));
      const transcript = typeof node.attrs?.transcript === 'string' ? node.attrs.transcript.trim() : '';
      return `<p class="muted">📎 ${name}</p>${transcript ? `<blockquote>${escapeHtml(transcript)}</blockquote>` : ''}`;
    }
    case 'horizontalRule':
      return '<hr/>';
    default:
      return renderInlineHtml(node.content, titleOf);
  }
}

function renderBlocksHtml(
  nodes: JSONNode[] | undefined,
  titleOf: (id: string, fallback: string) => string,
  imageDataUrls: Map<string, string>,
): string {
  return (nodes ?? []).map((n) => renderBlockHtml(n, titleOf, imageDataUrls)).filter(Boolean).join('\n');
}

/** Renders one or more cards into a clean, self-contained HTML document ready for archival or Print-to-PDF. */
export function cardsToPrintableHtml(
  index: CardIndex,
  cards: Card[],
  opts?: { title?: string; imageDataUrls?: Map<string, string>; now?: number },
): string {
  const now = opts?.now ?? Date.now();
  const docTitle = opts?.title?.trim() || 'Notes Export';
  const imageDataUrls = opts?.imageDataUrls ?? new Map<string, string>();
  const titleOf = (id: string, fallback: string) => {
    const target = index.byId.get(id);
    if (target && isExportHiddenCard(target, now)) return 'Private';
    return linkTitle(index, id, fallback);
  };
  const live = cards.filter((c) => !c.deleted && c.type !== 'tag' && !index.lockedCards.has(c.id) && !isExportHiddenCard(c, now));

  const sections = live.map((card) => {
    const tags = resolveTags(index, card.tags);
    const metaParts: string[] = [];
    if (card.type === 'todo') {
      metaParts.push(card.status === 'done' ? 'Done' : card.waiting ? 'Waiting' : 'Todo');
      if (card.due) metaParts.push(`Due ${card.due}${card.dueTime ? ` ${card.dueTime}` : ''}`);
      if (card.due && card.repeat) metaParts.push(`Repeats ${repeatWord(card.repeat)}`);
    }
    if (card.pinnedAt) metaParts.push('Pinned');
    if (card.archived) metaParts.push('Archived');
    if (card.forwardedFrom) metaParts.push(`Forwarded from ${card.forwardedFrom}`);
    const createdDate = new Date(card.createdAt);
    metaParts.push(Number.isFinite(createdDate.getTime()) ? createdDate.toLocaleDateString() : '');
    const tagChips = tags.map((t) => `<span class="tag">#${escapeHtml(t.title)}</span>`).join(' ');
    const replyHtml =
      card.replyTo && (card.replyTo.authorName || card.replyTo.quote || card.replyTo.preview)
        ? `<blockquote>Replying to ${escapeHtml([card.replyTo.authorName, card.replyTo.quote || card.replyTo.preview].filter(Boolean).join(': '))}</blockquote>`
        : '';
    const pagesHtml = [card.content, ...cardPages(card)]
      .map((p, i) => `${i > 0 ? `<div class="page-sep">Page ${i + 1}</div>` : ''}${renderBlocksHtml(p.content, titleOf, imageDataUrls)}`)
      .join('\n');
    const extras: string[] = [];
    if (card.location) {
      const coords = `${card.location.lat.toFixed(4)}, ${card.location.lng.toFixed(4)}`;
      extras.push(`<p class="muted">📍 ${escapeHtml(card.location.label ? `${card.location.label} (${coords})` : coords)}</p>`);
    }
    if (card.type === 'note' && card.call) {
      const kind = card.call.kind === 'video' ? 'Video call' : 'Voice call';
      const dur = typeof card.call.duration === 'number' && card.call.duration > 0 ? ` (${card.call.duration}s)` : '';
      extras.push(`<p class="muted">📞 ${escapeHtml(`${kind}: ${card.call.outcome}${dur}`)}</p>`);
    }
    if (card.feed) {
      const href = safeHref(card.feed.url);
      const label = escapeHtml([card.feed.source || card.feed.platform, card.feed.author].filter(Boolean).join(' · '));
      extras.push(`<p class="muted">${href ? `<a href="${escapeHtml(href)}">${label || escapeHtml(href)}</a>` : label}</p>`);
    }
    const entries = isStack(card) ? stackEntries(card, index.byId, stacksOf(index)).filter((e) => !isExportHiddenCard(e, now)) : [];
    const stackHtml = entries.length
      ? `<div class="page-sep">In this stack</div><ol>${entries.map((e) => `<li>${escapeHtml(titleOf(e.id, displayTitle(e)))}</li>`).join('')}</ol>`
      : '';

    return `<article class="entry">
      <header>
        <h2>${escapeHtml(card.title || displayTitle(card))}</h2>
        <div class="meta">${escapeHtml(metaParts.filter(Boolean).join(' · '))} ${tagChips}</div>
      </header>
      <div class="body">${replyHtml}${pagesHtml}${extras.join('')}${stackHtml}</div>
    </article>`;
  });

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${escapeHtml(docTitle)}</title>
<style>
  :root { color-scheme: light; }
  body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; color: #1c1b18; background: #fff; max-width: 760px; margin: 0 auto; padding: 32px 24px; line-height: 1.6; }
  h1 { font-size: 1.75rem; margin: 0 0 8px; }
  .subtitle { color: #6b675f; font-size: 0.9rem; margin-bottom: 28px; }
  .entry { border-top: 1px solid #e6e2d8; padding: 20px 0; break-inside: avoid; }
  .entry h2 { font-size: 1.25rem; margin: 0 0 6px; }
  .meta { color: #6b675f; font-size: 0.85rem; margin-bottom: 12px; display: flex; flex-wrap: wrap; gap: 6px; align-items: center; }
  .tag, .chip { background: #f3efe6; color: #4a463f; padding: 1px 8px; border-radius: 999px; font-size: 0.8rem; }
  .body img { max-width: 100%; border-radius: 8px; margin: 8px 0; }
  blockquote { border-left: 3px solid #d4cfc4; margin: 12px 0; padding: 4px 14px; color: #4a463f; }
  pre { background: #f6f4ef; padding: 12px; border-radius: 8px; overflow-x: auto; font-size: 0.88rem; }
  code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
  .tasks { list-style: none; padding-left: 4px; }
  .muted { color: #7a766d; font-size: 0.9rem; }
  .page-sep { margin: 16px 0 8px; font-size: 0.8rem; font-weight: 600; color: #7a766d; text-transform: uppercase; letter-spacing: 0.04em; }
  @media print { body { padding: 0; } .entry { border-top-color: #ddd; } }
</style>
</head>
<body>
  <h1>${escapeHtml(docTitle)}</h1>
  <div class="subtitle">Exported ${escapeHtml(new Date().toLocaleString())} · ${live.length} ${live.length === 1 ? 'entry' : 'entries'}</div>
  ${sections.join('\n')}
</body>
</html>`;
}

/** Builds a safe 1-click browser bookmarklet that opens `/capture` with the active page URL, title, and highlighted selection. */
export function makeWebClipperBookmarklet(origin: string): string {
  const trimmed = origin.trim().replace(/\/+$/, '');
  const cleanOrigin = /^https?:\/\//i.test(trimmed) ? trimmed : 'https://notes.example.com';
  // Fall back from 2000 → 800 chars when multi-byte/CJK percent-encoding expands the query past browser URL limits.
  const code = `(()=>{const u=location.href,t=document.title,raw=window.getSelection?.()?.toString()||'';let s=encodeURIComponent(raw.slice(0,2000));if(s.length>3500)s=encodeURIComponent(raw.slice(0,800));window.open(${JSON.stringify(cleanOrigin + '/capture')} + '?url=' + encodeURIComponent(u) + '&title=' + encodeURIComponent(t) + (s ? '&text=' + s : ''), '_blank', 'noopener');})()`;
  return `javascript:${encodeURIComponent(code)}`;
}
