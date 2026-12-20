import type { Entry } from './entry';
import type { JSONNode } from './types';

/**
 * Extracts and replaces translatable prose pieces inside TipTap `JSONNode` trees and composer `Entry[]`,
 * leaving code blocks, inline code, links, photos, files, and formatting marks intact.
 */

const isSkippedText = (node: JSONNode): boolean => {
  if (!node.text || !node.text.trim()) return true;
  if (node.marks?.some((m) => m.type === 'code' || m.type === 'link' || m.type === 'hidden')) return true;
  return false;
};

/** Collects every translatable text-node string from a TipTap document in tree order. */
export function extractDocPieces(doc: JSONNode): string[] {
  const out: string[] = [];
  const walk = (node: JSONNode) => {
    if (node.type === 'codeBlock') return;
    if (node.type === 'text') {
      if (!isSkippedText(node)) out.push(node.text!);
      return;
    }
    if (node.content) for (const child of node.content) walk(child);
  };
  walk(doc);
  return out;
}

/** Returns a cloned TipTap document with each extracted text node replaced by `translated` in the same order. */
export function applyDocPieces(doc: JSONNode, translated: readonly string[]): JSONNode {
  let idx = 0;
  const clone = (node: JSONNode): JSONNode => {
    if (node.type === 'codeBlock') return node;
    if (node.type === 'text') {
      if (isSkippedText(node)) return node;
      const replacement = translated[idx++];
      if (replacement === undefined) return node;
      // Preserve leading/trailing whitespace around inline marks (e.g. " **bold** ") so words don't glue together.
      const lead = /^\s*/.exec(node.text!)?.[0] ?? '';
      const trail = /\s*$/.exec(node.text!)?.[0] ?? '';
      const core = replacement.trim();
      return { ...node, text: core ? `${lead}${core}${trail}` : node.text };
    }
    if (!node.content) return node;
    return { ...node, content: node.content.map(clone) };
  };
  return clone(doc);
}

/** Collects translatable title + body pieces across an array of composer entries. */
export function extractEntriesPieces(entries: readonly Entry[]): string[] {
  const out: string[] = [];
  for (const e of entries) {
    if (e.title.trim()) out.push(e.title);
    out.push(...extractDocPieces(e.content));
  }
  return out;
}

/** Applies translated pieces back onto composer entries in exact order, returning cloned entries. */
export function applyEntriesPieces(entries: readonly Entry[], translated: readonly string[]): Entry[] {
  let idx = 0;
  return entries.map((e) => {
    let title = e.title;
    if (title.trim()) {
      const next = translated[idx++];
      if (next !== undefined && next.trim()) title = next.trim();
    }
    const count = extractDocPieces(e.content).length;
    const slice = translated.slice(idx, idx + count);
    idx += count;
    const content = count > 0 ? applyDocPieces(e.content, slice) : e.content;
    return { ...e, title, content };
  });
}
