import { cleanHttpUrl, decodeEntities, detectFeedPlatform, readAttrs } from './feedParser';
import type { FeedPlatform } from './types';

export interface OpmlFeedEntry {
  url: string;
  title: string;
  folder?: string;
  platform: FeedPlatform;
}

const MAX_OPML_BYTES = 2_000_000;
// XML 1.0 forbids C0 control chars except HT (\x09), LF (\x0a), and CR (\x0d).
// eslint-disable-next-line no-control-regex
const XML_ILLEGAL_CTRL = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;

function escapeXml(raw: string): string {
  return raw
    .replace(XML_ILLEGAL_CTRL, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

interface OutlineToken {
  isClosing: boolean;
  isSelfClosing: boolean;
  attrText: string;
}

/**
 * Quote-aware linear scanner for `<outline ...>` / `</outline>` tags so valid `>` characters
 * inside quoted attributes (e.g. `text="Tech > AI"`) do not truncate or misparse the tag.
 */
function scanOutlineTokens(xml: string): OutlineToken[] {
  const tokens: OutlineToken[] = [];
  const lower = xml.toLowerCase();
  const len = xml.length;
  let pos = 0;

  while (pos < len) {
    const lt = xml.indexOf('<', pos);
    if (lt < 0) break;

    let isClosing = false;
    let nameStart = lt + 1;
    if (xml[nameStart] === '/') {
      isClosing = true;
      nameStart++;
    }

    if (lower.startsWith('outline', nameStart)) {
      const afterName = nameStart + 7;
      const boundary = xml[afterName];
      if (boundary === '>' || boundary === '/' || boundary === ' ' || boundary === '\t' || boundary === '\n' || boundary === '\r') {
        let i = afterName;
        let quote: '"' | "'" | '' = '';
        while (i < len) {
          const ch = xml[i];
          if (quote) {
            if (ch === quote) quote = '';
          } else if (ch === '"' || ch === "'") {
            quote = ch;
          } else if (ch === '>') {
            break;
          }
          i++;
        }
        if (i >= len) break;

        let endAttr = i;
        let isSelfClosing = false;
        if (!isClosing) {
          let k = i - 1;
          while (k >= afterName && (xml[k] === ' ' || xml[k] === '\t' || xml[k] === '\n' || xml[k] === '\r')) k--;
          if (k >= afterName && xml[k] === '/') {
            isSelfClosing = true;
            endAttr = k;
          }
        }
        tokens.push({
          isClosing,
          isSelfClosing,
          attrText: isClosing ? '' : xml.slice(afterName, endAttr),
        });
        pos = i + 1;
        continue;
      }
    }
    pos = lt + 1;
  }

  return tokens;
}

/**
 * Parses an OPML 1.0 / 2.0 subscription file (e.g. exported from Feedly, Inoreader, or NetNewsWire)
 * into deduplicated public feed entries while preserving folder names.
 */
export function parseOpml(xml: string, maxItems = 200): OpmlFeedEntry[] {
  const bounded = xml.length > MAX_OPML_BYTES ? xml.slice(0, MAX_OPML_BYTES) : xml;
  const cleaned = bounded.replace(/<!--[\s\S]*?-->/g, '');
  const out: OpmlFeedEntry[] = [];
  const seen = new Set<string>();
  // Each open non-self-closing `<outline>` pushes its inherited or own folder label so `</outline>` pops symmetrically.
  const folderStack: string[] = [];

  for (const tok of scanOutlineTokens(cleaned)) {
    if (tok.isClosing) {
      if (folderStack.length > 0) folderStack.pop();
      continue;
    }

    const attrs = readAttrs(tok.attrText);
    const xmlUrl = decodeEntities(attrs.get('xmlurl') ?? '').trim();
    const label = decodeEntities(attrs.get('title') ?? attrs.get('text') ?? '').trim();
    const currentFolder = folderStack.length > 0 ? folderStack[folderStack.length - 1] : '';

    if (xmlUrl) {
      // Reuse SSRF-safe public HTTP(S) validation so private/localhost URLs are filtered out up front.
      const validUrl = cleanHttpUrl(xmlUrl);
      if (validUrl && !seen.has(validUrl)) {
        seen.add(validUrl);
        const title = (label || new URL(validUrl).hostname).slice(0, 120);
        out.push({
          url: validUrl,
          title,
          ...(currentFolder ? { folder: currentFolder } : {}),
          platform: detectFeedPlatform(validUrl, title),
        });
        if (out.length >= maxItems) break;
      }
      if (!tok.isSelfClosing) {
        folderStack.push(currentFolder);
      }
    } else if (!tok.isSelfClosing) {
      // Anonymous grouping `<outline>` inherits parent folder instead of erasing it.
      folderStack.push(label ? label.slice(0, 80) : currentFolder);
    }
  }

  return out;
}

/** Exports a Space's RSS feeds as standard OPML 2.0 XML. */
export function buildOpml(
  title: string,
  feeds: readonly { title: string; url: string | null }[],
): string {
  const outlines = feeds
    .filter((f): f is { title: string; url: string } => typeof f.url === 'string' && /^https?:\/\//i.test(f.url))
    .map(
      (f) =>
        `      <outline type="rss" text="${escapeXml(f.title)}" title="${escapeXml(f.title)}" xmlUrl="${escapeXml(f.url)}" />`,
    )
    .join('\n');

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<opml version="2.0">',
    '  <head>',
    `    <title>${escapeXml(title)}</title>`,
    '  </head>',
    '  <body>',
    `    <outline text="${escapeXml(title)}" title="${escapeXml(title)}">`,
    outlines,
    '    </outline>',
    '  </body>',
    '</opml>',
    '',
  ].join('\n');
}
