import { expect, type Page } from '@playwright/test';
import {
  collectLayoutViolations,
  LAYOUT_THRESHOLDS,
  type ControlSnapshot,
  type HeadSnapshot,
  type LayoutInvariantOptions,
  type OverlapViolation,
  type OverlaySnapshot,
  type PageSnapshot,
  type RectSnapshot,
} from './layoutInvariantsCore';

export type { LayoutInvariantOptions };

/** Captures an atomic DOM geometry and computed-style snapshot for `collectLayoutViolations`. */
export async function collectLayoutSnapshot(
  page: Page,
  { shouldCheckOverflow, shouldCheckNotify }: { shouldCheckOverflow: boolean; shouldCheckNotify: boolean },
): Promise<PageSnapshot> {
  return page.evaluate(
    ({ checkOverflow, checkNotify, minBoxPx, overflowTol, overlapTol }) => {
      // `clientWidth` excludes reserved classic scrollbar gutters (`scrollbar-gutter: stable`).
      const viewportWidth = document.documentElement.clientWidth || window.innerWidth;
      const viewportHeight = document.documentElement.clientHeight || window.innerHeight;
      const docScrollWidth = document.documentElement.scrollWidth;

      const toRect = (r: DOMRect): RectSnapshot => ({
        left: r.left,
        top: r.top,
        right: r.right,
        bottom: r.bottom,
        width: r.width,
        height: r.height,
      });

      const describeEl = (el: Element): string => {
        const tag = el.tagName.toLowerCase();
        const cls =
          typeof el.className === 'string' && el.className.trim()
            ? `.${el.className.trim().split(/\s+/).slice(0, 3).join('.')}`
            : '';
        const aria = el.getAttribute('aria-label');
        const title = el.getAttribute('title');
        const rawText = (el.textContent ?? '').replace(/\s+/g, ' ').trim();
        const snippet = rawText.length > 40 ? `${rawText.slice(0, 39)}…` : rawText;
        const details: string[] = [];
        if (aria) details.push(`aria-label="${aria}"`);
        else if (title) details.push(`title="${title}"`);
        if (snippet) details.push(`text="${snippet}"`);
        return `${tag}${cls}${details.length ? ` (${details.join(', ')})` : ''}`;
      };

      const styleCache = new Map<Element, CSSStyleDeclaration>();
      const styleOf = (el: Element): CSSStyleDeclaration => {
        let cs = styleCache.get(el);
        if (!cs) {
          cs = getComputedStyle(el);
          styleCache.set(el, cs);
        }
        return cs;
      };

      // Checks non-overridable hiding (`display: none`, `opacity: 0`, `inert`) up the ancestor chain.
      // `visibility` is checked only on the target element because descendants can legally override `visibility: visible`.
      const containerCache = new Map<Element, boolean>();
      const isContainerRendered = (el: Element): boolean => {
        const cached = containerCache.get(el);
        if (cached !== undefined) return cached;
        if (!el.isConnected || (el instanceof HTMLElement && el.inert)) {
          containerCache.set(el, false);
          return false;
        }
        const cs = styleOf(el);
        if (cs.display === 'none' || parseFloat(cs.opacity) === 0) {
          containerCache.set(el, false);
          return false;
        }
        const parentOk = el.parentElement ? isContainerRendered(el.parentElement) : true;
        containerCache.set(el, parentOk);
        return parentOk;
      };

      // Separates CSS rendering from box size so 0px-crushed headings and collapsed overlays are still inspected.
      const isCssRendered = (el: Element): boolean => {
        if (!isContainerRendered(el)) return false;
        const vis = styleOf(el).visibility;
        return vis !== 'hidden' && vis !== 'collapse';
      };

      const visibleRect = (el: Element): RectSnapshot | null => {
        const r = el.getBoundingClientRect();
        if (r.width <= minBoxPx || r.height <= minBoxPx) return null;
        return isCssRendered(el) ? toRect(r) : null;
      };

      // Clips a control against intentional horizontal scrollers (e.g. `.filter-bar__chips`) inside `boundary`.
      // A `position: fixed` element escapes ancestor clipping, while a `position: fixed` ancestor still clips its own children.
      const visibleRectInBoundary = (el: Element, initialRect: RectSnapshot, boundary: Element): RectSnapshot | null => {
        if (styleOf(el).position === 'fixed') return initialRect;
        let r = initialRect;
        let cur = el.parentElement;
        while (cur && cur !== boundary) {
          const cs = styleOf(cur);
          if (cs.overflowX === 'auto' || cs.overflowX === 'scroll') {
            const cr = cur.getBoundingClientRect();
            const left = Math.max(r.left, cr.left);
            const right = Math.min(r.right, cr.right);
            const top = Math.max(r.top, cr.top);
            const bottom = Math.min(r.bottom, cr.bottom);
            const width = right - left;
            const height = bottom - top;
            if (width <= minBoxPx || height <= minBoxPx) return null;
            r = { left, top, right, bottom, width, height };
          }
          if (cs.position === 'fixed') break;
          cur = cur.parentElement;
        }
        return r;
      };

      const sampleOverflowOffenders = (): ControlSnapshot[] => {
        const samples: ControlSnapshot[] = [];
        if (!checkOverflow || docScrollWidth <= viewportWidth + overflowTol) return samples;
        for (const el of document.querySelectorAll('body *')) {
          if (samples.length >= 5) break;
          const r = el.getBoundingClientRect();
          if (r.width <= minBoxPx || r.height <= minBoxPx || r.right <= viewportWidth + overflowTol) continue;
          if (!isCssRendered(el)) continue;
          // Fixed elements escape ancestor clipping; fixed ancestors still clip their own children before breaking.
          let clipped = false;
          if (styleOf(el).position !== 'fixed') {
            let p = el.parentElement;
            while (p && p !== document.documentElement) {
              const pcs = styleOf(p);
              const ox = pcs.overflowX;
              if (
                (ox === 'hidden' || ox === 'clip' || ox === 'auto' || ox === 'scroll') &&
                p.getBoundingClientRect().right <= viewportWidth + overflowTol
              ) {
                clipped = true;
                break;
              }
              if (pcs.position === 'fixed') break;
              p = p.parentElement;
            }
          }
          if (!clipped) samples.push({ descriptor: describeEl(el), rect: toRect(r) });
        }
        return samples;
      };

      const inspectHeads = (): HeadSnapshot[] => {
        const heads: HeadSnapshot[] = [];
        for (const head of document.querySelectorAll('.page__head, .feed-post-page__head')) {
          if (!visibleRect(head)) continue;
          const headStyle = styleOf(head);

          let h1El: Element | null = null;
          let h1Snap: HeadSnapshot['h1'] = null;
          const h1 = head.querySelector('h1');
          if (h1 && isCssRendered(h1)) {
            const text = (h1.textContent ?? '').replace(/\s+/g, ' ').trim();
            if (text.length > 0) {
              h1El = h1;
              h1Snap = { text, rect: toRect(h1.getBoundingClientRect()) };
            }
          }

          const entries: { el: Element; snap: ControlSnapshot }[] = [];
          for (const ctrl of head.querySelectorAll('button, a[href], [role="button"], [role="link"]')) {
            // Ignore menu/dialog/listbox items rendered inside non-portaled fixed popovers nested under `.page__head`.
            const nestedOverlay = ctrl.closest('[role="menu"], [role="dialog"], [role="listbox"]');
            if (nestedOverlay && head.contains(nestedOverlay)) continue;
            const rawRect = visibleRect(ctrl);
            if (!rawRect) continue;
            const rect = visibleRectInBoundary(ctrl, rawRect, head);
            if (!rect) continue;
            entries.push({ el: ctrl, snap: { descriptor: describeEl(ctrl), rect } });
          }

          const overlappingControls: OverlapViolation[] = [];
          for (let i = 0; i < entries.length; i++) {
            for (let j = i + 1; j < entries.length; j++) {
              const a = entries[i];
              const b = entries[j];
              // Ancestor/descendant interactive wrappers legitimately share the same bounding box.
              if (a.el.contains(b.el) || b.el.contains(a.el)) continue;
              const overlapX = Math.min(a.snap.rect.right, b.snap.rect.right) - Math.max(a.snap.rect.left, b.snap.rect.left);
              const overlapY = Math.min(a.snap.rect.bottom, b.snap.rect.bottom) - Math.max(a.snap.rect.top, b.snap.rect.top);
              if (overlapX > overlapTol && overlapY > overlapTol) {
                overlappingControls.push({ a: a.snap, b: b.snap, overlapX, overlapY });
              }
            }
          }

          // Also check `h1` against sibling header actions (skipping buttons legitimately nested inside `h1`, e.g. `.page__members`).
          if (h1El && h1Snap && h1Snap.rect.width > minBoxPx && h1Snap.rect.height > minBoxPx) {
            const h1Control: ControlSnapshot = { descriptor: `h1 "${h1Snap.text}"`, rect: h1Snap.rect };
            for (const entry of entries) {
              if (h1El.contains(entry.el) || entry.el.contains(h1El)) continue;
              const overlapX =
                Math.min(h1Snap.rect.right, entry.snap.rect.right) - Math.max(h1Snap.rect.left, entry.snap.rect.left);
              const overlapY =
                Math.min(h1Snap.rect.bottom, entry.snap.rect.bottom) - Math.max(h1Snap.rect.top, entry.snap.rect.top);
              if (overlapX > overlapTol && overlapY > overlapTol) {
                overlappingControls.push({ a: h1Control, b: entry.snap, overlapX, overlapY });
              }
            }
          }

          heads.push({
            h1: h1Snap,
            bgColor: headStyle.backgroundColor,
            textColor: headStyle.color,
            controls: entries.map((e) => e.snap),
            overlappingControls,
          });
        }
        return heads;
      };

      // Check `.vault-notify-btn` document-wide so a bell rendered outside `.page__head` cannot slip past.
      const inspectVisibleNotifyButtons = (): ControlSnapshot[] => {
        if (!checkNotify) return [];
        const buttons: ControlSnapshot[] = [];
        for (const btn of document.querySelectorAll('.vault-notify-btn')) {
          const rect = visibleRect(btn);
          if (rect) buttons.push({ descriptor: describeEl(btn), rect });
        }
        return buttons;
      };

      const inspectOverlays = (): OverlaySnapshot[] => {
        const overlays: OverlaySnapshot[] = [];
        for (const el of document.querySelectorAll('[role="dialog"], [role="menu"], [role="listbox"]')) {
          if (!isCssRendered(el)) continue;
          const cs = styleOf(el);
          overlays.push({
            role: el.getAttribute('role') ?? 'overlay',
            descriptor: describeEl(el),
            rect: toRect(el.getBoundingClientRect()),
            bgColor: cs.backgroundColor,
            textColor: cs.color,
          });
        }
        return overlays;
      };

      const bodyStyle = styleOf(document.body);
      const htmlStyle = styleOf(document.documentElement);

      return {
        viewportWidth,
        viewportHeight,
        docScrollWidth,
        overflowSamples: sampleOverflowOffenders(),
        bodyBgColor: bodyStyle.backgroundColor,
        htmlBgColor: htmlStyle.backgroundColor,
        bodyTextColor: bodyStyle.color,
        heads: inspectHeads(),
        visibleNotifyButtons: inspectVisibleNotifyButtons(),
        overlays: inspectOverlays(),
      };
    },
    {
      checkOverflow: shouldCheckOverflow,
      checkNotify: shouldCheckNotify,
      minBoxPx: LAYOUT_THRESHOLDS.minBoxPx,
      overflowTol: LAYOUT_THRESHOLDS.overflowTolerancePx,
      overlapTol: LAYOUT_THRESHOLDS.overlapTolerancePx,
    },
  );
}

/**
 * Reusable Web layout and dark-mode invariant guard.
 * Captures an atomic DOM snapshot and fails with concrete element diagnostics if any invariant is violated.
 */
export async function assertLayoutInvariants(
  page: Page,
  label: string,
  options: LayoutInvariantOptions = {},
): Promise<void> {
  const snapshot = await collectLayoutSnapshot(page, {
    shouldCheckOverflow: !options.allowOverflow,
    shouldCheckNotify: Boolean(options.checkPhoneNotifyHidden),
  });
  const violations = collectLayoutViolations(snapshot, label, options);
  expect(
    violations,
    `[${label}] Layout/theme invariants failed (${violations.length}):\n${violations.map((v) => `  - ${v}`).join('\n')}`,
  ).toEqual([]);
}
