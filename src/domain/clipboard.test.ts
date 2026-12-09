import { describe, expect, it } from 'vitest';
import { decodeEntries, encodeEntries, entriesClipboard, entriesText, entryText, isPlainText, toEntries } from './clipboard';
import { parseEntries } from './entry';
import { doc, link, note, p, text, todo } from './testFixtures';
import type { JSONNode } from './types';

const names: Record<string, string> = { w: 'work', h: 'home' };
const tagName = (id: string) => names[id];
const linkTitle = (_id: string, label: string) => label;

describe('copying entries', () => {
  const plan = todo('t', '2026-11-20', { title: 'Plan trip', tags: ['w'], content: doc(p(text('Book the train'))) });
  const done = todo('d', null, { title: 'Call mum', status: 'done' });
  const idea = note('n', '', { content: doc(p(text('Big '), text('idea', [{ type: 'bold' }])), p(link('x', 'Other note'))), tags: ['w', 'h', 'gone'] });

  it('writes todos the way the journal box reads them, and notes as Markdown', () => {
    expect(entriesText([plan, done, idea], tagName, linkTitle)).toBe(
      ['[ ] Plan trip @2026-11-20 #work\nBook the train', '[x] Call mum', 'Big **idea**\n\n[[Other note]]\n#work #home'].join('\n\n'),
    );
    const call = todo('c', null, { title: 'Call dad' });
    expect(entriesText([done, call, plan], tagName, linkTitle)).toBe('[x] Call mum\n[ ] Call dad\n\n[ ] Plan trip @2026-11-20 #work\nBook the train');
  });

  it('copies in the style picked: Markdown, plain words, or HTML with plain words beside it', () => {
    expect(entriesClipboard([plan, idea], tagName, linkTitle, 'markdown')).toEqual({ text: entriesText([plan, idea], tagName, linkTitle) });
    expect(entriesClipboard([plan, done], tagName, linkTitle, 'plain')).toEqual({ text: 'Plan trip\n\nBook the train\n\nCall mum' });
    const titled = note('m', 'Ideas <b>', { content: doc(p(text('Big '), text('idea', [{ type: 'bold' }]))) });
    expect(entriesClipboard([plan, done, titled], tagName, linkTitle, 'rich')).toEqual({
      text: 'Plan trip\n\nBook the train\n\nCall mum\n\nIdeas <b>\n\nBig idea',
      html: '<p>☐ Plan trip</p><p>Book the train</p><p>☑ Call mum</p><p><strong>Ideas &lt;b&gt;</strong></p><p>Big <strong>idea</strong></p>',
    });
  });

  it('copies just the words of one entry', () => {
    expect(entryText({ ...plan, dueTime: '18:00' }, linkTitle)).toBe('Plan trip\n\nBook the train');
    expect(entryText(done, linkTitle)).toBe('Call mum');
    expect(entryText(idea, linkTitle)).toBe('Big idea\n\nOther note');
  });

  it('copies plain text: links as addresses, lists with their markers, no photos or quote marks', () => {
    const url = 'https://example.com/a';
    const linked = (t: string, href: string) => text(t, [{ type: 'link', attrs: { href } }]);
    const item = (t: string) => ({ type: 'listItem', content: [p(text(t))] });
    const rich = note('r', 'Trip', {
      content: doc(
        p(text('See '), linked(url, url), text(' and '), linked('the map', 'https://maps.example')),
        { type: 'bulletList', content: [item('passport'), item('charger')] },
        { type: 'orderedList', attrs: { start: 1 }, content: [item('pack'), item('go')] },
        { type: 'blockquote', content: [p(text('Travel light'))] },
        { type: 'photo', attrs: { id: 'ph' } },
        p(text('Line one'), { type: 'hardBreak' }, text('line two')),
      ),
    });
    expect(entryText(rich, linkTitle)).toBe(
      ['Trip', `See ${url} and the map (https://maps.example)`, '- passport\n- charger', '1. pack\n2. go', 'Travel light', 'Line one\nline two'].join('\n\n'),
    );
  });

  it('carries a due time and repeat both ways', () => {
    const gym = todo('g', '2026-11-16', { title: 'Gym', dueTime: '18:00', repeat: { unit: 'week', every: 2 } });
    const text = entriesText([gym], tagName, linkTitle);
    expect(text).toBe('[ ] Gym @2026-11-16 @18:00 @every-2-weeks');
    expect(parseEntries(text, '2026-11-12')).toMatchObject([{ title: 'Gym', due: '2026-11-16', dueTime: '18:00', repeat: { unit: 'week', every: 2 } }]);
    expect(decodeEntries(encodeEntries(toEntries([gym], tagName)))).toMatchObject([{ dueTime: '18:00', repeat: { unit: 'week', every: 2 } }]);
  });

  it('drops a time or repeat it does not understand, and keeps the todo', () => {
    const raw = JSON.stringify({ app: 'notes', version: 1, entries: [{ kind: 'todo', title: 'X', content: { type: 'doc' }, tags: [], due: '2026-11-16', dueTime: '25:00', repeat: { unit: 'hour', every: 1 } }] });
    expect(decodeEntries(raw)).toEqual([{ kind: 'todo', title: 'X', content: { type: 'doc' }, tags: [], due: '2026-11-16' }]);
  });

  it('reads back as the same todos when typed into the journal', () => {
    const back = parseEntries(entriesText([plan, done], tagName, linkTitle), '2026-11-12');
    expect(back.map((e) => [e.kind, e.title, e.due, e.done ?? false, e.tags])).toEqual([
      ['todo', 'Plan trip', '2026-11-20', false, ['work']],
      ['todo', 'Call mum', null, true, []],
    ]);
  });

  it('keeps everything in the exact copy, with tags by name', () => {
    const entries = toEntries([plan, done, idea], tagName);
    expect(entries.map((e) => [e.kind, e.tags])).toEqual([
      ['todo', ['work']],
      ['todo', []],
      ['note', ['work', 'home']],
    ]);
    expect(decodeEntries(encodeEntries(entries))).toEqual(entries);
  });

  it('takes nothing that isn’t an exact copy from this app', () => {
    const one = encodeEntries(toEntries([plan], tagName));
    const tamper = (fn: (data: { entries: Record<string, unknown>[] } & Record<string, unknown>) => void) => {
      const data = JSON.parse(one);
      fn(data);
      return decodeEntries(JSON.stringify(data));
    };
    expect(decodeEntries('')).toBeNull();
    expect(decodeEntries('not json')).toBeNull();
    expect(decodeEntries('{"entries":[]}')).toBeNull();
    expect(tamper((d) => (d.app = 'other'))).toBeNull();
    expect(tamper((d) => (d.entries[0].kind = 'tag'))).toBeNull();
    expect(tamper((d) => (d.entries[0].content = { type: 'paragraph' }))).toBeNull();
    expect(tamper((d) => (d.entries[0].tags = [1]))).toBeNull();
    expect(tamper((d) => (d.entries[0].due = 'soon'))).toBeNull();
    expect(tamper((d) => (d.entries = []))).toBeNull();
    expect(tamper((d) => (d.entries[0].kind = 'note'))?.[0].due).toBeNull();
  });
});

describe('a card with more than one page', () => {
  const card = note('f', 'Peru', { content: doc(p(text('Capital?'))), pages: [doc(p(text('Lima'))), doc(p(text('Spanish')))] });

  it('copies its pages after its front, in every style', () => {
    expect(entriesText([card], tagName, linkTitle)).toBe('Peru\nCapital?\n\n## Page 2\n\nLima\n\n## Page 3\n\nSpanish');
    expect(entriesClipboard([card], tagName, linkTitle, 'plain')).toEqual({ text: 'Peru\n\nCapital?\n\nPage 2:\nLima\n\nPage 3:\nSpanish' });
    expect(entriesClipboard([card], tagName, linkTitle, 'rich').html).toBe(
      '<p><strong>Peru</strong></p><p>Capital?</p><p><strong>Page 2</strong></p><p>Lima</p><p><strong>Page 3</strong></p><p>Spanish</p>',
    );
  });

  it('keeps them when pasted back, and leaves out blank ones', () => {
    expect(decodeEntries(encodeEntries(toEntries([card], tagName)))![0].pages).toEqual([doc(p(text('Lima'))), doc(p(text('Spanish')))]);
    const blank = note('b', '', { pages: [doc(p())] });
    expect(toEntries([blank], tagName)[0].pages).toBeUndefined();
  });

  it('pastes a back copied before there were pages as its one page', () => {
    const raw = JSON.stringify({ app: 'notes', version: 1, entries: [{ kind: 'note', title: '', content: doc(p(text('Q'))), back: doc(p(text('A'))), tags: [], due: null }] });
    expect(decodeEntries(raw)![0].pages).toEqual([doc(p(text('A')))]);
  });
});

describe('plain text', () => {
  const words = (...content: JSONNode[]) => note('n', '', { content: doc(...content) });
  const voice = { type: 'file', attrs: { id: 'v1', name: 'Voice.webm', mime: 'audio/webm', transcript: 'Pick up the tickets.' } };

  it('is words alone, or a photo, file or voice message, with nothing to choose a style for', () => {
    expect(isPlainText([words(p(text('Call the bank')), p(text('Then the school')))])).toBe(true);
    expect(isPlainText([words(voice)])).toBe(true);
    expect(isPlainText([note('n', '', { content: doc(p(text('Milk'))), tags: ['t'] })])).toBe(true);
  });

  it('isn’t once there’s a title, formatting, a list, a link or a todo', () => {
    expect(isPlainText([note('n', 'Groceries', { content: doc(p(text('Milk'))) })])).toBe(false);
    expect(isPlainText([words({ type: 'paragraph', content: [text('Milk', [{ type: 'bold' }])] })])).toBe(false);
    expect(isPlainText([words({ type: 'bulletList', content: [{ type: 'listItem', content: [p(text('Milk'))] }] })])).toBe(false);
    expect(isPlainText([words({ type: 'paragraph', content: [link('x', 'Trip')] })])).toBe(false);
    expect(isPlainText([todo('Call the bank', null)])).toBe(false);
  });
});
