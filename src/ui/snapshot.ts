import { toShot, type Shot } from './screenshots';

/**
 * A picture of the screen as it is at a press, menus and open photos included, with no browser prompt, on phones too.
 * The page is copied at once, with its styles, scroll places, pictures and what's typed; the copy is then drawn inside
 * an SVG, after whatever opens next. What the browser won't let a page read (a picture from another site) is left blank.
 */

/** Drawn again just before: a map's picture is gone from its canvas once it's on screen. */
export const beforeSnapshot = new Set<() => void>();

/**
 * What a rule's text leaves out: a shorthand with a `var()` in it (`font: 500 15px var(--sans)`) reads back empty once a
 * later line sets part of it. Those are taken from how each element looks instead.
 */
type Lost = { selector: string; props: string[] }[];

/** Everything that styles the page now: rules for other screen sizes or colors are left out, as the SVG could read them its own way. */
function styles(rules: CSSRuleList, lost: Lost): string {
  let css = '';
  for (const rule of rules) {
    if (rule instanceof CSSMediaRule) {
      if (window.matchMedia(rule.media.mediaText).matches) css += styles(rule.cssRules, lost);
    } else if (!(rule instanceof CSSFontFaceRule || rule instanceof CSSKeyframesRule)) {
      css += `${rule.cssText}\n`;
      const props = [...rule.cssText.matchAll(/([\w-]+): ;/g)].map((m) => m[1]);
      if (props.length && rule instanceof CSSStyleRule) lost.push({ selector: rule.selectorText, props });
    }
  }
  return css;
}

function pageStyles(): { css: string; lost: Lost } {
  let css = '';
  const lost: Lost = [];
  for (const sheet of document.styleSheets) {
    try {
      css += styles(sheet.cssRules, lost);
    } catch {
      // Another site's, which can't be read.
    }
  }
  return { css, lost };
}

/** A picture, video frame or canvas as data, no bigger than it's shown; '' when the browser won't let it be read. */
function picture(el: HTMLImageElement | HTMLVideoElement | HTMLCanvasElement, shown: DOMRect): string {
  const [w, h] = el instanceof HTMLImageElement ? [el.naturalWidth, el.naturalHeight] : el instanceof HTMLVideoElement ? [el.videoWidth, el.videoHeight] : [el.width, el.height];
  if (!w || !h) return '';
  const scale = Math.min(1, (Math.max(shown.width / w, shown.height / h) * Math.min(2, devicePixelRatio)) || 1);
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(w * scale));
  canvas.height = Math.max(1, Math.round(h * scale));
  try {
    canvas.getContext('2d')!.drawImage(el, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL('image/webp', 0.85);
  } catch {
    return '';
  }
}

const BLANK = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
const SKIP = 'script, style, link, noscript, iframe, template, .no-snapshot';

/** How far a sticky element is from where it would lie without sticking. */
function stuck(el: HTMLElement): { x: number; y: number } {
  const at = el.getBoundingClientRect();
  const was = el.style.cssText;
  el.style.setProperty('position', 'relative', 'important');
  el.style.setProperty('inset', 'auto', 'important');
  const lies = el.getBoundingClientRect();
  el.style.cssText = was;
  return { x: at.left - lies.left, y: at.top - lies.top };
}

function copyPage(): string {
  beforeSnapshot.forEach((draw) => draw());
  // In a document of its own, so the copies of pictures fetch nothing.
  const doc = document.implementation.createHTMLDocument('');
  const root = doc.importNode(document.documentElement, true);
  const [W, H] = [window.innerWidth, window.innerHeight];
  const { css, lost } = pageStyles();

  const walk = (from: Element, to: HTMLElement) => {
    const children = [...from.children];
    const copies = [...to.children] as HTMLElement[];
    children.forEach((el, i) => {
      const copy = copies[i];
      if (el.matches(SKIP)) return copy.remove();
      if (!(el instanceof HTMLElement)) return;
      const box = el.getBoundingClientRect();
      const style = getComputedStyle(el);
      if (style.display === 'none') return copy.remove();
      for (const { selector, props } of lost) if (el.matches(selector)) for (const p of props) copy.style.setProperty(p, style.getPropertyValue(p));
      // To the fraction: rounded, hundreds of entries above would move the page.
      const size = () => Object.assign(copy.style, { boxSizing: 'border-box', width: `${box.width}px`, height: `${box.height}px`, minHeight: '0', flex: 'none' });
      // Far down a long list: its room is kept, not what's in it.
      if (box.height > 0 && box.width > 0 && style.display !== 'inline' && (box.bottom < -50 || box.top > H + 50 || box.right < -50 || box.left > W + 50)) {
        copy.replaceChildren();
        if (el instanceof HTMLImageElement) copy.setAttribute('src', BLANK);
        size();
        return;
      }
      if (el instanceof HTMLImageElement || el instanceof HTMLVideoElement || el instanceof HTMLCanvasElement) {
        const data = picture(el, box) || (el instanceof HTMLVideoElement ? el.poster.startsWith('data:') && el.poster : '') || BLANK;
        const img = el instanceof HTMLImageElement ? copy : doc.createElement('img');
        img.className = el.className;
        img.style.cssText = `${el.style.cssText};box-sizing:border-box;width:${el.offsetWidth}px;height:${el.offsetHeight}px;object-fit:${style.objectFit}`;
        for (const name of ['srcset', 'sizes', 'loading']) img.removeAttribute(name);
        img.setAttribute('src', data);
        if (img !== copy) copy.replaceWith(img);
        return;
      }
      if (el instanceof HTMLTextAreaElement) copy.textContent = el.value;
      else if (el instanceof HTMLInputElement) {
        copy.setAttribute('value', el.value);
        copy.toggleAttribute('checked', el.checked);
      } else if (el instanceof HTMLSelectElement) [...copy.querySelectorAll('option')].forEach((o, n) => o.toggleAttribute('selected', n === el.selectedIndex));
      if (style.position === 'sticky') {
        const { x, y } = stuck(el);
        Object.assign(copy.style, { position: 'relative', inset: 'auto', top: `${y}px`, left: `${x}px` });
      }
      walk(el, copy);
      // A list scrolled inside the page: its contents move up by as much, since nothing scrolls in a picture.
      if (el.scrollTop || el.scrollLeft) {
        copy.style.overflow = 'hidden';
        for (const child of [...copy.children] as HTMLElement[]) child.style.translate = `${-el.scrollLeft}px ${-el.scrollTop}px`;
      }
    });
  };
  const body = root.querySelector('body')!;
  walk(document.body, body);
  root.querySelector('head')?.remove();

  const dark = getComputedStyle(document.documentElement).colorScheme;
  root.style.colorScheme = dark.includes('dark') && (!dark.includes('light') || window.matchMedia('(prefers-color-scheme: dark)').matches) ? 'dark' : 'light';
  root.style.fontSize = getComputedStyle(document.documentElement).fontSize;
  const style = doc.createElement('style');
  // What's fixed stays put; the page itself moves up by how far it's scrolled.
  style.textContent = `${css.replaceAll(':root', 'html')}\n*, ::before, ::after { animation: none !important; transition: none !important; }\nhtml { display: block; position: relative; width: ${W}px; height: ${H}px; overflow: hidden; background: ${getComputedStyle(document.body).backgroundColor}; }\nbody { display: block; position: absolute; top: ${-window.scrollY}px; left: 0; width: ${document.body.getBoundingClientRect().width}px; }`;
  root.prepend(style);
  // Characters XML can't hold would spoil the whole picture.
  // eslint-disable-next-line no-control-regex
  const markup = new XMLSerializer().serializeToString(root).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f￾￿]/g, '');
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}"><foreignObject x="0" y="0" width="${W}" height="${H}">${markup}</foreignObject></svg>`;
}

async function draw(svg: string, W: number, H: number): Promise<Shot> {
  const img = new Image();
  // As data: a canvas an SVG from a blob address was drawn on can't be read back in some browsers.
  img.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
  await img.decode();
  const scale = Math.min(2, devicePixelRatio);
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(W * scale);
  canvas.height = Math.round(H * scale);
  const context = canvas.getContext('2d')!;
  // Safari draws an SVG before the pictures inside it are ready, so it's drawn again once they've had time.
  const safari = /applewebkit/i.test(navigator.userAgent) && !/chrome|android/i.test(navigator.userAgent);
  for (const wait of safari ? [0, 150, 350] : [0]) {
    if (wait) await new Promise((done) => setTimeout(done, wait));
    context.drawImage(img, 0, 0, canvas.width, canvas.height);
  }
  return toShot(canvas, canvas.width, canvas.height);
}

/** Copies the screen now, and gives its picture once drawn; null when it can't be made. */
export function snapshot(): Promise<Shot | null> {
  try {
    const svg = copyPage();
    return draw(svg, window.innerWidth, window.innerHeight).catch((err: unknown) => (console.error('Snapshot failed', err), null));
  } catch (err) {
    console.error('Snapshot failed', err);
    return Promise.resolve(null);
  }
}
