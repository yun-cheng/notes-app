import type { JSONNode } from './types';

/**
 * Pure converter from Notion API pages & block trees to TipTap `JSONNode` documents.
 * Handles rich text marks, headings, lists, checklists, quotes, callouts, code blocks, tables, equations, and media refs.
 */

export interface NotionRichText {
  plain_text?: string;
  href?: string | null;
  annotations?: {
    bold?: boolean;
    italic?: boolean;
    strikethrough?: boolean;
    code?: boolean;
  };
}

export interface NotionBlock {
  id: string;
  type: string;
  children?: NotionBlock[];
  [key: string]: unknown;
}

export interface NotionMediaRef {
  url: string;
  name: string;
  kind: 'photo' | 'video' | 'audio' | 'file';
}

export interface PulledNotionPage {
  id: string;
  title: string;
  url: string;
  createdAt: number;
  editedAt: number;
  tags: string[];
  blocks: NotionBlock[];
}

function richTextNodes(items: unknown): JSONNode[] {
  if (!Array.isArray(items)) return [];
  const out: JSONNode[] = [];
  for (const raw of items as NotionRichText[]) {
    const text = typeof raw?.plain_text === 'string' ? raw.plain_text : '';
    if (!text) continue;
    // TipTap's `code` mark declares `excludes: '_'`, so it cannot coexist with other marks.
    const marks: NonNullable<JSONNode['marks']> = [];
    if (raw.annotations?.code) {
      marks.push({ type: 'code' });
    } else {
      if (raw.annotations?.bold) marks.push({ type: 'bold' });
      if (raw.annotations?.italic) marks.push({ type: 'italic' });
      if (raw.annotations?.strikethrough) marks.push({ type: 'strike' });
      if (typeof raw.href === 'string' && /^https?:\/\//i.test(raw.href)) {
        marks.push({ type: 'link', attrs: { href: raw.href } });
      }
    }
    out.push(marks.length ? { type: 'text', text, marks } : { type: 'text', text });
  }
  return out;
}

function plainOf(items: unknown): string {
  if (!Array.isArray(items)) return '';
  return (items as NotionRichText[]).map((r) => (typeof r?.plain_text === 'string' ? r.plain_text : '')).join('');
}

function extractFileUrl(payload: Record<string, unknown> | undefined): { url: string; name: string } | null {
  if (!payload) return null;
  const type = payload.type;
  let url = '';
  if (type === 'file' && payload.file && typeof payload.file === 'object') {
    url = String((payload.file as { url?: unknown }).url ?? '');
  } else if (type === 'external' && payload.external && typeof payload.external === 'object') {
    url = String((payload.external as { url?: unknown }).url ?? '');
  }
  if (!url || !/^https?:\/\//i.test(url)) return null;
  const rawName = typeof payload.name === 'string' && payload.name.trim() ? payload.name.trim() : '';
  let name = rawName;
  if (!name) {
    try {
      name = decodeURIComponent(new URL(url).pathname.split('/').pop() || 'attachment');
    } catch {
      name = 'attachment';
    }
  }
  return { url, name };
}

/** Converts a Notion block tree into TipTap `JSONNode` content plus extracted media references. */
export function notionBlocksToDoc(blocks: readonly NotionBlock[]): { content: JSONNode; media: NotionMediaRef[] } {
  const media: NotionMediaRef[] = [];
  const nodes = collectBlockNodes(blocks, media);
  return { content: { type: 'doc', content: nodes.length ? nodes : [{ type: 'paragraph' }] }, media };
}

function collectBlockNodes(list: readonly NotionBlock[], media: NotionMediaRef[]): JSONNode[] {
  const nodes: JSONNode[] = [];
  let i = 0;
  while (i < list.length) {
    const b = list[i];
    const payload = (b[b.type] && typeof b[b.type] === 'object' ? b[b.type] : undefined) as Record<string, unknown> | undefined;

    // Group consecutive bulleted, numbered, or to_do items into a single list node.
    if (b.type === 'bulleted_list_item' || b.type === 'numbered_list_item' || b.type === 'to_do') {
      const listType = b.type === 'bulleted_list_item' ? 'bulletList' : b.type === 'numbered_list_item' ? 'orderedList' : 'taskList';
      const items: JSONNode[] = [];
      while (i < list.length && list[i].type === b.type) {
        const cur = list[i];
        const p = (cur[cur.type] && typeof cur[cur.type] === 'object' ? cur[cur.type] : undefined) as Record<string, unknown> | undefined;
        const inline = richTextNodes(p?.rich_text);
        const itemContent: JSONNode[] = [inline.length ? { type: 'paragraph', content: inline } : { type: 'paragraph' }];
        if (cur.children?.length) {
          const nestedNodes = collectBlockNodes(cur.children, media);
          if (nestedNodes.length) itemContent.push(...nestedNodes);
        }
        if (b.type === 'to_do') {
          items.push({ type: 'taskItem', attrs: { checked: p?.checked === true }, content: itemContent });
        } else {
          items.push({ type: 'listItem', content: itemContent });
        }
        i++;
      }
      nodes.push({ type: listType, content: items });
      continue;
    }

    switch (b.type) {
      case 'paragraph': {
        const inline = richTextNodes(payload?.rich_text);
        if (inline.length) nodes.push({ type: 'paragraph', content: inline });
        break;
      }
      case 'heading_1':
      case 'heading_2':
      case 'heading_3': {
        const inline = richTextNodes(payload?.rich_text);
        const level = b.type === 'heading_1' ? 2 : 3;
        if (inline.length) nodes.push({ type: 'heading', attrs: { level }, content: inline });
        break;
      }
      case 'quote':
      case 'callout': {
        const inline = richTextNodes(payload?.rich_text);
        const icon = payload?.icon && typeof payload.icon === 'object' ? (payload.icon as { emoji?: unknown }).emoji : undefined;
        const lead: JSONNode[] = typeof icon === 'string' && icon ? [{ type: 'text', text: `${icon} ` }, ...inline] : inline;
        if (lead.length) nodes.push({ type: 'blockquote', content: [{ type: 'paragraph', content: lead }] });
        break;
      }
      case 'code': {
        const code = plainOf(payload?.rich_text);
        const lang = typeof payload?.language === 'string' && payload.language !== 'plain text' ? payload.language : undefined;
        nodes.push({
          type: 'codeBlock',
          ...(lang ? { attrs: { language: lang } } : {}),
          ...(code ? { content: [{ type: 'text', text: code }] } : {}),
        });
        break;
      }
      case 'equation': {
        const expr = typeof payload?.expression === 'string' ? payload.expression.trim() : '';
        if (expr) nodes.push({ type: 'codeBlock', content: [{ type: 'text', text: expr }] });
        break;
      }
      case 'table_row': {
        if (Array.isArray(payload?.cells)) {
          const text = (payload.cells as unknown[]).map((cell) => plainOf(cell).trim()).join(' | ').trim();
          if (text) nodes.push({ type: 'paragraph', content: [{ type: 'text', text }] });
        }
        break;
      }
      case 'child_page':
      case 'child_database': {
        const title = typeof payload?.title === 'string' ? payload.title.trim() : '';
        if (title) nodes.push({ type: 'paragraph', content: [{ type: 'text', text: title }] });
        break;
      }
      case 'divider':
        nodes.push({ type: 'horizontalRule' });
        break;
      case 'bookmark':
      case 'embed':
      case 'link_preview': {
        const url = typeof payload?.url === 'string' ? payload.url : '';
        if (/^https?:\/\//i.test(url)) {
          nodes.push({
            type: 'paragraph',
            content: [{ type: 'text', text: url, marks: [{ type: 'link', attrs: { href: url } }] }],
          });
        }
        break;
      }
      case 'image':
      case 'video':
      case 'audio':
      case 'file':
      case 'pdf': {
        const extracted = extractFileUrl(payload);
        if (extracted) {
          const kind = b.type === 'image' ? 'photo' : b.type === 'video' ? 'video' : b.type === 'audio' ? 'audio' : 'file';
          media.push({ url: extracted.url, name: extracted.name, kind });
        }
        const caption = richTextNodes(payload?.caption);
        if (caption.length) nodes.push({ type: 'paragraph', content: caption });
        break;
      }
      case 'toggle': {
        const inline = richTextNodes(payload?.rich_text);
        if (inline.length) nodes.push({ type: 'paragraph', content: inline });
        break;
      }
      default: {
        const inline = richTextNodes(payload?.rich_text);
        if (inline.length) nodes.push({ type: 'paragraph', content: inline });
        break;
      }
    }

    if (b.children?.length) nodes.push(...collectBlockNodes(b.children, media));
    i++;
  }
  return nodes;
}

/** Extracts title and tag names from a Notion API page object's `properties`. */
export function extractNotionPageMeta(page: Record<string, unknown>): { title: string; tags: string[] } {
  let title = '';
  const tags: string[] = [];
  const props = page.properties && typeof page.properties === 'object' ? (page.properties as Record<string, Record<string, unknown>>) : {};
  for (const prop of Object.values(props)) {
    if (!prop || typeof prop !== 'object') continue;
    if (prop.type === 'title' && Array.isArray(prop.title)) {
      title = plainOf(prop.title).trim();
    } else if (prop.type === 'multi_select' && Array.isArray(prop.multi_select)) {
      for (const opt of prop.multi_select) {
        const name = typeof (opt as { name?: unknown })?.name === 'string' ? (opt as { name: string }).name.trim() : '';
        if (name && !tags.includes(name)) tags.push(name);
      }
    } else if (prop.type === 'select' && prop.select && typeof prop.select === 'object') {
      const name = typeof (prop.select as { name?: unknown }).name === 'string' ? (prop.select as { name: string }).name.trim() : '';
      if (name && !tags.includes(name)) tags.push(name);
    }
  }
  return { title: title || 'Untitled', tags };
}

/** Deterministic card ID for a synced Notion page inside `vaultId`, enabling incremental in-place updates. */
export async function notionCardId(vaultId: string, notionPageId: string): Promise<string> {
  const cleanId = notionPageId.replace(/-/g, '').toLowerCase();
  const bytes = new TextEncoder().encode(`notion:${vaultId}\0${cleanId}`);
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  let hex = '';
  for (let i = 0; i < 12; i++) hex += digest[i].toString(16).padStart(2, '0');
  return `ntn-${hex}`;
}

/**
 * Deterministic attachment ID for a Notion page's embedded media (keyed by page ID + index + filename rather than
 * Notion's expiring S3 signed URL), so re-syncing updated pages never uploads duplicate files to Google Drive.
 */
export async function notionAttachmentId(
  vaultId: string,
  notionPageId: string,
  mediaIndex: number,
  mediaName: string,
): Promise<string> {
  const cleanId = notionPageId.replace(/-/g, '').toLowerCase();
  const bytes = new TextEncoder().encode(`notion-att:${vaultId}\0${cleanId}\0${mediaIndex}\0${mediaName.toLowerCase()}`);
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  let hex = '';
  for (let i = 0; i < 10; i++) hex += digest[i].toString(16).padStart(2, '0');
  return `ntnatt-${hex}`;
}
