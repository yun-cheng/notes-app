import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { getHighlightRegex, HighlightText } from './components';

const renderHighlight = (text: string, query?: string) => renderToStaticMarkup(createElement(HighlightText, { text, query }));

describe('HighlightText & getHighlightRegex', () => {
  it('returns null regex and plain text for empty or whitespace queries', () => {
    expect(getHighlightRegex('')).toBeNull();
    expect(getHighlightRegex('   ')).toBeNull();
    expect(renderHighlight('Kyoto itinerary', '')).toBe('Kyoto itinerary');
    expect(renderHighlight('Kyoto itinerary', '   ')).toBe('Kyoto itinerary');
    expect(renderHighlight('', 'kyoto')).toBe('');
  });

  it('escapes regex metacharacters and punctuation queries safely without throwing or over-matching', () => {
    expect(renderHighlight('Learn C++ and c guide', 'C++')).toBe(
      'Learn <mark class="search-hit">C</mark>++ and <mark class="search-hit">c</mark> guide',
    );
    expect(renderHighlight('Use [+] to add items', '[+]')).toBe('Use <mark class="search-hit">[+]</mark> to add items');
    expect(renderHighlight('Formula (a+b) equals sum', '(a+b)')).toBe(
      'Formul<mark class="search-hit">a</mark> (<mark class="search-hit">a</mark>+<mark class="search-hit">b</mark>) equ<mark class="search-hit">a</mark>ls sum',
    );
    expect(renderHighlight('Match literal .* not everything', '.*')).toBe(
      'Match literal <mark class="search-hit">.*</mark> not everything',
    );
    expect(renderHighlight('No wildcard here', '.*')).toBe('No wildcard here');
  });

  it('prefers longer overlapping prefix terms so "planning" is highlighted as one mark', () => {
    expect(renderHighlight('Start planning the plan today', 'plan planning')).toBe(
      'Start <mark class="search-hit">planning</mark> the <mark class="search-hit">plan</mark> today',
    );
  });

  it('highlights CJK characters across spaceless runs', () => {
    expect(renderHighlight('十一月的京都红叶计划', '京都')).toBe(
      '十一月的<mark class="search-hit">京</mark><mark class="search-hit">都</mark>红叶计划',
    );
  });

  it('produces identical results across repeated calls sharing the cached gi regex', () => {
    const query = 'kyoto';
    const r1 = getHighlightRegex(query);
    const r2 = getHighlightRegex(query);
    expect(r1).not.toBeNull();
    expect(r2).toBe(r1);
    for (let i = 0; i < 4; i++) {
      expect(renderHighlight('Kyoto temples in KYOTO', query)).toBe(
        '<mark class="search-hit">Kyoto</mark> temples in <mark class="search-hit">KYOTO</mark>',
      );
    }
  });
});
