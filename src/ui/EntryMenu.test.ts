import { afterEach, describe, expect, it, vi } from 'vitest';
import { isInputControlSelection } from './bubbleWords';
import { pointNearRange, selectedWordsIn } from './EntryMenu';

class FakeNode {
  parentElement: FakeElement | null = null;
  childNodes: FakeNode[] = [];

  append(child: FakeNode) {
    child.parentElement = this instanceof FakeElement ? this : null;
    this.childNodes.push(child);
    return child;
  }

  contains(other: Node | null): boolean {
    let cur: FakeNode | null = other as unknown as FakeNode | null;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentElement;
    }
    return false;
  }
}

class FakeElement extends FakeNode {
  readonly tagName: string;

  constructor(tagName: string) {
    super();
    this.tagName = tagName.toLowerCase();
  }

  matches(selector: string): boolean {
    return selector
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .includes(this.tagName);
  }

  closest(selector: string): FakeElement | null {
    let cur: FakeElement | null = this;
    while (cur) {
      if (cur.matches(selector)) return cur;
      cur = cur.parentElement;
    }
    return null;
  }
}

function makeRange(startContainer: FakeNode, startOffset = 0, endContainer = startContainer, endOffset = 1): Range {
  const range = {
    startContainer,
    startOffset,
    endContainer,
    endOffset,
    cloneRange: () => ({ ...range }),
  };
  return range as unknown as Range;
}

function makeSelection(opts: {
  text: string;
  anchorNode: FakeNode | null;
  focusNode: FakeNode | null;
  range?: Range;
  isCollapsed?: boolean;
  rangeCount?: number;
}): Selection {
  return {
    isCollapsed: opts.isCollapsed ?? false,
    rangeCount: opts.rangeCount ?? 1,
    anchorNode: opts.anchorNode,
    focusNode: opts.focusNode,
    getRangeAt: () => opts.range!,
    toString: () => opts.text,
  } as unknown as Selection;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('selectedWordsIn', () => {
  it('extracts trimmed text and clones the range when anchorNode is inside the container', () => {
    vi.stubGlobal('Element', FakeElement);
    const container = new FakeElement('div');
    const p = container.append(new FakeElement('p'));
    const textNode = p.append(new FakeNode());
    const range = makeRange(textNode, 0, textNode, 11);
    const sel = makeSelection({ text: '  hello feed  ', anchorNode: textNode, focusNode: textNode, range });

    const picked = selectedWordsIn(container as unknown as Node, sel);
    expect(picked?.text).toBe('hello feed');
    expect(picked?.range).not.toBe(range);
  });

  it('still matches when dragging starts outside the container and ends inside (focusNode in container)', () => {
    vi.stubGlobal('Element', FakeElement);
    const outer = new FakeElement('article');
    const container = outer.append(new FakeElement('div'));
    const textNode = container.append(new FakeNode());
    const range = makeRange(outer, 0, textNode, 5);
    const sel = makeSelection({ text: 'selected phrase', anchorNode: outer, focusNode: textNode, range });

    const picked = selectedWordsIn(container as unknown as Node, sel);
    expect(picked?.text).toBe('selected phrase');
  });

  it('returns null when the selection lives in a sibling card outside the container', () => {
    vi.stubGlobal('Element', FakeElement);
    const list = new FakeElement('div');
    const cardA = list.append(new FakeElement('article'));
    const cardB = list.append(new FakeElement('article'));
    const textA = cardA.append(new FakeNode());
    const range = makeRange(textA, 0, textA, 4);
    const sel = makeSelection({ text: 'card A', anchorNode: textA, focusNode: textA, range });

    expect(selectedWordsIn(cardB as unknown as Node, sel)).toBeNull();
  });

  it('returns null for collapsed, empty, or whitespace-only selections', () => {
    vi.stubGlobal('Element', FakeElement);
    const container = new FakeElement('div');
    const textNode = container.append(new FakeNode());
    const range = makeRange(textNode, 0, textNode, 0);

    expect(selectedWordsIn(container as unknown as Node, null)).toBeNull();
    expect(
      selectedWordsIn(
        container as unknown as Node,
        makeSelection({ text: 'abc', anchorNode: textNode, focusNode: textNode, range, isCollapsed: true }),
      ),
    ).toBeNull();
    expect(
      selectedWordsIn(
        container as unknown as Node,
        makeSelection({ text: '   \n\t ', anchorNode: textNode, focusNode: textNode, range }),
      ),
    ).toBeNull();
    expect(
      selectedWordsIn(
        container as unknown as Node,
        makeSelection({ text: 'abc', anchorNode: textNode, focusNode: textNode, range, rangeCount: 0 }),
      ),
    ).toBeNull();
  });

  it('ignores selections inside or targeting input/textarea/select form controls', () => {
    vi.stubGlobal('Element', FakeElement);
    const container = new FakeElement('div');
    const form = container.append(new FakeElement('form'));
    const input = form.append(new FakeElement('input'));

    // Chromium represents an active <input> selection as a 1-child range on its parent element pointing at the <input>.
    const wrapperRange = makeRange(form, 0, form, 1);
    const wrapperSel = makeSelection({ text: 'search query', anchorNode: form, focusNode: form, range: wrapperRange });
    expect(selectedWordsIn(container as unknown as Node, wrapperSel)).toBeNull();

    // Direct selection inside a form control descendant is also ignored.
    const innerText = input.append(new FakeNode());
    const innerRange = makeRange(innerText, 0, innerText, 5);
    const innerSel = makeSelection({ text: 'query', anchorNode: innerText, focusNode: innerText, range: innerRange });
    expect(isInputControlSelection(wrapperRange)).toBe(true);
    expect(isInputControlSelection(innerRange)).toBe(true);
    expect(selectedWordsIn(container as unknown as Node, innerSel)).toBeNull();
  });
});

describe('pointNearRange', () => {
  it('matches points inside or within slop of any rendered client rect and rejects distant clicks', () => {
    const rectA = { left: 100, top: 200, right: 240, bottom: 220, width: 140, height: 20 };
    const rectB = { left: 100, top: 224, right: 180, bottom: 244, width: 80, height: 20 };
    const range = {
      getClientRects: () => [rectA, rectB],
      getBoundingClientRect: () => ({ left: 100, top: 200, right: 240, bottom: 244, width: 140, height: 44 }),
    } as unknown as Range;

    expect(pointNearRange(range, 150, 210)).toBe(true);
    expect(pointNearRange(range, 184, 234)).toBe(true); // within default 6px slop
    expect(pointNearRange(range, 210, 234)).toBe(false); // empty right margin beside shorter 2nd line
    expect(pointNearRange(range, 150, 500)).toBe(false); // distant scroll position
  });

  it('falls back to getBoundingClientRect when getClientRects is empty', () => {
    const range = {
      getClientRects: () => [],
      getBoundingClientRect: () => ({ left: 40, top: 60, right: 120, bottom: 80, width: 80, height: 20 }),
    } as unknown as Range;

    expect(pointNearRange(range, 80, 70)).toBe(true);
    expect(pointNearRange(range, 200, 70)).toBe(false);
  });
});
