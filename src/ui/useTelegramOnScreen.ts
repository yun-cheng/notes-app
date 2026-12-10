import { useEffect, useRef, type RefObject } from 'react';
import type { Card } from '../domain/types';
import { useServices } from '../state/CardsContext';
import { wantFiles } from '../telegram/scroll';

/** Above and below the screen, as far as counts as near it: what's scrolled to next. */
const NEAR = 1;
/** Said again this often while the screen stays where it is, as the connection forgets after a minute. */
const AGAIN_MS = 30_000;

/**
 * In a chat from Telegram: says which of its messages are on screen and near it, nearest the middle first, a moment
 * after the screen stops moving, so their photos and files are brought in before the rest (`fillFiles`), whether
 * the connection runs in this tab or another. Those already in are skipped there.
 */
export function useTelegramOnScreen(root: RefObject<HTMLElement | null>, chat: string | undefined, byId: Map<string, Card>) {
  const { accountId } = useServices();
  const cards = useRef(byId);
  cards.current = byId;
  useEffect(() => {
    const stream = root.current;
    if (!chat || !stream) return;
    let said = '';
    let timer: ReturnType<typeof setTimeout> | undefined;
    const look = () => {
      timer = undefined;
      const middle = window.innerHeight / 2;
      const far = window.innerHeight * NEAR;
      const found = new Map<number, number>();
      for (const el of stream.querySelectorAll<HTMLElement>('[data-entry-id]')) {
        const box = el.getBoundingClientRect();
        if (box.bottom < -far || box.top > window.innerHeight + far) continue;
        const source = cards.current.get(el.getAttribute('data-entry-id') ?? '')?.telegram;
        if (source?.chat === chat && !found.has(source.id)) found.set(source.id, Math.abs((box.top + box.bottom) / 2 - middle));
      }
      const ids = [...found].sort((a, b) => a[1] - b[1]).map(([id]) => id);
      const key = ids.join(',');
      if (!ids.length || key === said) return;
      said = key;
      wantFiles(accountId, chat, ids);
    };
    const soon = () => void (timer ??= setTimeout(look, 250));
    const again = setInterval(() => ((said = ''), soon()), AGAIN_MS);
    soon();
    window.addEventListener('scroll', soon, { passive: true });
    const watch = new ResizeObserver(soon);
    watch.observe(stream);
    return () => {
      clearTimeout(timer);
      clearInterval(again);
      window.removeEventListener('scroll', soon);
      watch.disconnect();
    };
  }, [root, chat, accountId]);
}
