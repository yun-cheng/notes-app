import { Mark, mergeAttributes } from '@tiptap/core';
import { parsePttSpanClasses, pttStyleClassName, sanitizePttStyleAttrs, type PttStyleAttrs } from '../../domain/pttStyle';

/**
 * Preserves PTT BBS ANSI text styles (`f0`..`f7`, `b0`..`b7`, `hl`) inside TipTap documents
 * (e.g. when a user saves a styled PTT post into an editable Space, views version history, or shares a public link).
 */
export const PttStyle = Mark.create({
  name: 'pttStyle',
  inclusive: false,

  addAttributes() {
    return {
      fg: {
        default: null,
        parseHTML: (el) => parsePttSpanClasses(el.getAttribute('data-ptt-style') || el.className)?.fg ?? null,
        renderHTML: () => ({}),
      },
      bg: {
        default: null,
        parseHTML: (el) => parsePttSpanClasses(el.getAttribute('data-ptt-style') || el.className)?.bg ?? null,
        renderHTML: () => ({}),
      },
      hl: {
        default: null,
        parseHTML: (el) => parsePttSpanClasses(el.getAttribute('data-ptt-style') || el.className)?.hl ?? null,
        renderHTML: () => ({}),
      },
    };
  },

  parseHTML() {
    return [{ tag: 'span[data-ptt-style]' }];
  },

  renderHTML({ mark, HTMLAttributes }) {
    const clean = sanitizePttStyleAttrs(mark.attrs as PttStyleAttrs);
    const cls = pttStyleClassName(clean);
    if (!cls) return ['span', mergeAttributes(HTMLAttributes), 0];
    const token = [clean?.fg, clean?.bg, clean?.hl ? 'hl' : ''].filter(Boolean).join(' ');
    return ['span', mergeAttributes(HTMLAttributes, { 'data-ptt-style': token, class: cls }), 0];
  },
});
