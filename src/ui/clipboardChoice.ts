import { iconElement } from './Icon';
import { currentVisualViewport, onVisualViewportChange } from './useVisualViewport';

/** The styles a copy or paste could have gone in, with the one it went in marked. */
export interface ClipboardChoice {
  kind: 'copy' | 'paste';
  /** "Copied as rich text", "Pasted with formatting": the chip's tooltip and spoken name. */
  title: string;
  options: { label: string; current: boolean; run: () => void }[];
}

/** What a chip is shown by: an element, or a spot such as the end of words selected. */
export type ChipAnchor = Pick<Element, 'getBoundingClientRect' | 'isConnected'>;

/** How long a copy's chip stays when it isn't opened or pointed at, like the toast it replaced. */
export const COPY_CHIP_MS = 10_000;

/**
 * The chip itself: a clipboard and an arrow, which open a small menu under it of the styles, one a row, the one used
 * ticked (since 2026-12-09; before, they opened sideways in the chip itself), or over it where there's no room under. What a copy did is said by
 * the toast ("Copied as rich text"). Drawn as plain elements, since it's shown in an editor's text as well as over the
 * page. A press never takes the focus.
 */
export function choiceChip(choice: ClipboardChoice, open: boolean, toggle: () => void): HTMLElement {
  const name = choice.kind === 'copy' ? 'Copy' : 'Paste';
  const box = document.createElement('span');
  box.className = `clip-choice${open ? ' is-open' : ''}`;
  box.contentEditable = 'false';
  box.addEventListener('mousedown', (e) => e.preventDefault());

  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'clip-choice__toggle';
  button.title = open ? `Close ${name.toLowerCase()} options` : `${choice.title} · change`;
  button.setAttribute('aria-label', `${name} options: ${choice.title[0].toLowerCase()}${choice.title.slice(1)}`);
  button.setAttribute('aria-expanded', String(open));
  button.append(iconElement(choice.kind === 'copy' ? 'copy' : 'paste', 15), iconElement(open ? 'up' : 'down', 12));
  button.addEventListener('click', toggle);
  box.append(button);

  if (open) {
    const menu = document.createElement('span');
    menu.className = 'clip-choice__menu';
    menu.setAttribute('role', 'group');
    menu.setAttribute('aria-label', `${name} as`);
    const head = document.createElement('span');
    head.className = 'clip-choice__head';
    head.textContent = `${name} as`;
    menu.append(head);
    for (const option of choice.options) {
      const item = document.createElement('button');
      item.type = 'button';
      item.setAttribute('aria-pressed', String(option.current));
      // The tick's room is kept on every row, so the names line up.
      const tick = option.current ? iconElement('check', 13) : document.createElement('span');
      tick.classList.add('clip-choice__tick');
      item.append(tick, option.label);
      item.addEventListener('click', option.current ? toggle : option.run);
      menu.append(item);
    }
    box.append(menu);
    // Over the chip where there's no room under it (respecting visualViewport above an open mobile keyboard).
    requestAnimationFrame(() => menu.getBoundingClientRect().bottom > currentVisualViewport().bottom - 8 && box.classList.add('is-up'));
  }
  return box;
}

let shown: (() => void) | null = null;

/** Takes away the chip `showChoiceNear` put up, if there is one. */
export const closeChoiceNear = () => shown?.();

/**
 * The chip over the page just under where words copied end (or over it where there's no room under), following them
 * as the page scrolls. It goes after a while unless it's opened or pointed at, on a press anywhere else, on Escape, or
 * once the words are gone. One at a time, with the menu of `offerStylesOn`.
 */
export function showChoiceNear(anchor: ChipAnchor, choice: ClipboardChoice) {
  closeChoiceNear();
  let open = false;
  let hovered = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const host = document.createElement('div');
  host.className = 'clip-choice-float';

  const place = () => {
    if (!anchor.isConnected) return close();
    const r = anchor.getBoundingClientRect();
    const vv = currentVisualViewport();
    const { offsetWidth: w, offsetHeight: h } = host;
    const y = r.bottom + 4 + h <= vv.bottom - 8 ? r.bottom + 4 : r.top - h - 4;
    host.style.top = `${Math.max(vv.top + 8, Math.min(y, vv.bottom - h - 8))}px`;
    host.style.left = `${Math.max(8, Math.min(r.right - 6, vv.width - w - 8))}px`;
    host.style.visibility = r.bottom < vv.top || r.top > vv.bottom ? 'hidden' : '';
  };
  const wait = () => {
    if (timer) clearTimeout(timer);
    timer = open || hovered ? null : setTimeout(close, COPY_CHIP_MS);
  };
  const draw = () => {
    const chip = choiceChip(
      {
        ...choice,
        options: choice.options.map((o) => ({ ...o, run: () => (close(), o.run()) })),
      },
      open,
      () => {
        open = !open;
        pointedOpen = false;
        draw();
        wait();
      },
    );
    host.replaceChildren(chip);
    place();
  };
  const outside = (e: Event) => !host.contains(e.target as Node) && close();
  const escape = (e: KeyboardEvent) => {
    if (e.key !== 'Escape') return;
    e.preventDefault();
    e.stopPropagation();
    close();
  };
  // Pointed at with a mouse, it opens to the styles, and closes again when the mouse leaves unless it was pressed open
  // (since 2026-12-09; before, only a press opened it).
  let pointedOpen = false;
  const enter = (e: PointerEvent) => {
    hovered = true;
    if (e.pointerType === 'mouse' && !open) {
      open = pointedOpen = true;
      draw();
    }
    wait();
  };
  const leave = () => {
    hovered = false;
    if (pointedOpen && open) {
      open = pointedOpen = false;
      draw();
    }
    wait();
  };

  let unsubVv: (() => void) | null = null;
  function close() {
    if (timer) clearTimeout(timer);
    host.remove();
    window.removeEventListener('scroll', place, true);
    unsubVv?.();
    document.removeEventListener('pointerdown', outside, true);
    document.removeEventListener('keydown', escape, true);
    if (shown === close) shown = null;
  }

  host.addEventListener('pointerenter', enter);
  host.addEventListener('pointerleave', leave);
  document.body.append(host);
  draw();
  wait();
  window.addEventListener('scroll', place, { capture: true, passive: true });
  unsubVv = onVisualViewportChange(place);
  document.addEventListener('pointerdown', outside, true);
  document.addEventListener('keydown', escape, true);
  shown = close;
}

/**
 * After entries are copied with a copy button (a bubble's, the picking bar's, an open entry's), that button offers
 * the other styles itself, with no chip of its own beside it (since 2026-12-09; before, a chip with a second copy icon
 * by the entry): it stays shown, tinted, and the mouse on it opens a small Copy as menu under it at once (or over it
 * where there's no room under), one style a row with the one used ticked, closing once the mouse leaves both. It goes
 * after a while unless the menu is open or pointed at, on a press anywhere else, on Escape, or once the button is gone.
 */
export function offerStylesOn(button: HTMLElement, choice: ClipboardChoice) {
  closeChoiceNear();
  let timer: ReturnType<typeof setTimeout> | null = null;
  let hiding: ReturnType<typeof setTimeout> | null = null;
  let over = false;
  const host = document.createElement('div');
  host.className = 'clip-choice-float clip-choice-float--menu';
  host.addEventListener('mousedown', (e) => e.preventDefault());
  const menu = document.createElement('div');
  menu.className = 'clip-choice__menu';
  menu.setAttribute('role', 'group');
  menu.setAttribute('aria-label', 'Copy as');
  const head = document.createElement('span');
  head.className = 'clip-choice__head';
  head.textContent = 'Copy as';
  menu.append(head);
  for (const option of choice.options) {
    const item = document.createElement('button');
    item.type = 'button';
    item.setAttribute('aria-pressed', String(option.current));
    const tick = option.current ? iconElement('check', 13) : document.createElement('span');
    tick.classList.add('clip-choice__tick');
    item.append(tick, option.label);
    item.addEventListener('click', () => (close(), option.current || option.run()));
    menu.append(item);
  }
  host.append(menu);
  button.classList.add('is-copied');
  button.setAttribute('aria-haspopup', 'true');
  button.setAttribute('aria-expanded', 'false');
  const label = button.getAttribute('aria-label');
  button.setAttribute('aria-label', `${label ?? 'Copy'} (${choice.title[0].toLowerCase()}${choice.title.slice(1)})`);

  const place = () => {
    if (!button.isConnected) return close();
    if (!host.isConnected) return;
    const r = button.getBoundingClientRect();
    const vv = currentVisualViewport();
    const { offsetWidth: w, offsetHeight: h } = host;
    const up = r.bottom + 4 + h > vv.bottom - 8;
    host.classList.toggle('is-up', up);
    host.style.top = `${Math.max(vv.top + 8, Math.min(up ? r.top - h - 4 : r.bottom + 4, vv.bottom - h - 8))}px`;
    host.style.left = `${Math.max(8, Math.min(r.left, vv.width - w - 8))}px`;
  };
  const wait = () => {
    if (timer) clearTimeout(timer);
    timer = over || host.isConnected ? null : setTimeout(close, COPY_CHIP_MS);
  };
  const show = () => {
    if (host.isConnected) return;
    document.body.append(host);
    button.setAttribute('aria-expanded', 'true');
    place();
    wait();
  };
  const hide = () => {
    host.remove();
    button.setAttribute('aria-expanded', 'false');
    wait();
  };
  // The mouse on the button or the menu opens it at once, the one just used to copy too.
  const onEnter = (e?: PointerEvent) => {
    if (e && e.pointerType !== 'mouse') return;
    over = true;
    if (hiding) clearTimeout(hiding);
    show();
    wait();
  };
  const onLeave = () => {
    over = false;
    // A moment to cross from the button to the menu.
    hiding = setTimeout(hide, 200);
  };
  const outside = (e: Event) => !host.contains(e.target as Node) && e.target !== button && !button.contains(e.target as Node) && close();
  const escape = (e: KeyboardEvent) => {
    if (e.key !== 'Escape') return;
    e.preventDefault();
    e.stopPropagation();
    close();
  };

  let unsubVv: (() => void) | null = null;
  function close() {
    for (const t of [timer, hiding]) if (t) clearTimeout(t);
    host.remove();
    button.classList.remove('is-copied');
    button.removeAttribute('aria-haspopup');
    button.removeAttribute('aria-expanded');
    if (label === null) button.removeAttribute('aria-label');
    else button.setAttribute('aria-label', label);
    button.removeEventListener('pointerenter', onEnter);
    button.removeEventListener('pointerleave', onLeave);
    window.removeEventListener('scroll', place, true);
    unsubVv?.();
    document.removeEventListener('pointerdown', outside, true);
    document.removeEventListener('keydown', escape, true);
    if (shown === close) shown = null;
  }

  button.addEventListener('pointerenter', onEnter);
  button.addEventListener('pointerleave', onLeave);
  host.addEventListener('pointerenter', onEnter);
  host.addEventListener('pointerleave', onLeave);
  if (button.matches(':hover')) onEnter();
  wait();
  window.addEventListener('scroll', place, { capture: true, passive: true });
  unsubVv = onVisualViewportChange(place);
  document.addEventListener('pointerdown', outside, true);
  document.addEventListener('keydown', escape, true);
  shown = close;
}

/** The bubble of the first of these entries on the screen, to show a copy's chip by. */
export function entryOnScreen(ids: string[]): Element | null {
  for (const id of ids) {
    for (const row of document.querySelectorAll(`[data-entry-id="${CSS.escape(id)}"]`)) {
      const el = row.querySelector('[role="article"]') ?? row;
      const r = el.getBoundingClientRect();
      if (r.height && r.bottom > 0 && r.top < window.innerHeight) return el;
    }
  }
  return null;
}
