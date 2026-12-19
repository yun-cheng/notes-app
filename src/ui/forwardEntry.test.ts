import { describe, expect, it, vi } from 'vitest';
import type { JSONNode, NoteCard, Vault } from '../domain/types';
import { appendSavedFeedUrl, copyEntryAttachments, forwardAttribution, forwardDestinations, prepareForwardedDoc } from './forwardEntry';
import { normalizeReplyQuote, replyOf } from './JournalBox';

const makeVault = (id: string, extra: Partial<Vault> = {}): Vault => ({
  id,
  name: id,
  owner_id: 'me',
  lock: 'none',
  ai_access: 'off',
  created_at: 1,
  pin: null,
  hidden: false,
  ...extra,
});

const makeNote = (extra: Partial<NoteCard> = {}): NoteCard => ({
  id: 'c1',
  type: 'note',
  vaultId: 'v-src',
  title: 'Hello world',
  content: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Hello world' }] }] },
  tags: [],
  createdAt: 1000,
  updatedAt: 1000,
  deleted: false,
  seq: 1,
  ...extra,
});

describe('forwardEntry helpers', () => {
  it('filters forwardDestinations to unlocked, writable, non-withheld, non-feed spaces', () => {
    const vaults = [
      makeVault('ok'),
      makeVault('locked', { lock: 'pin' }),
      makeVault('withheld', { withheld: true }),
      makeVault('viewer', { role: 'viewer' }),
      makeVault('admins-only', { role: 'editor', chat: { onlyAdminsPost: true } }),
      makeVault('admin-ok', { role: 'owner', chat: { onlyAdminsPost: true } }),
      makeVault('feed-space', { role: 'owner', chat: { feed: { enabled: true, retentionDays: 14 } } }),
    ];
    const ids = forwardDestinations(vaults, new Set(['locked'])).map((v) => v.id);
    expect(ids).toEqual(['admin-ok', 'ok']);
  });

  it('appends a clickable source URL once when saving a feed post into an editable note', () => {
    const doc: JSONNode = { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Summary' }] }] };
    const url = 'https://www.ptt.cc/bbs/Soft_Job/M.1766001111.A.123.html';
    const withUrl = appendSavedFeedUrl(doc, url);
    expect(withUrl.content).toHaveLength(2);
    expect(withUrl.content?.[1]?.content?.[0]).toEqual({ type: 'text', text: url, marks: [{ type: 'link', attrs: { href: url } }] });
    // Calling again does not duplicate the URL, and unsafe schemes are ignored.
    expect(appendSavedFeedUrl(withUrl, url).content).toHaveLength(2);
    expect(appendSavedFeedUrl(doc, 'javascript:alert(1)').content).toHaveLength(1);
  });

  it('computes forwardedFrom attribution preserving existing source, then author, then vault name', () => {
    expect(forwardAttribution(makeNote({ forwardedFrom: 'News', author: { id: 'a', name: 'Sam' } }), 'Team')).toBe('News');
    expect(forwardAttribution(makeNote({ author: { id: 'a', name: 'Sam' } }), 'Team')).toBe('Sam');
    expect(forwardAttribution(makeNote(), 'Quick notes')).toBe('Quick notes');
    expect(forwardAttribution(makeNote())).toBeUndefined();
  });

  it('clones doc, remaps attachments, and strips tgFileId when forwarding out of Telegram', () => {
    const doc: JSONNode = {
      type: 'doc',
      content: [
        { type: 'photo', attrs: { id: 'p1', look: 'sticker', emoji: '🎉', tgFileId: 'CAAC123' } },
        { type: 'file', attrs: { id: 'f1', name: 'clip.mp4', mime: 'video/mp4', poster: 'post1', tgFileId: 'VID123' } },
      ],
    };
    const renamed = new Map<string, string | null>([
      ['p1', 'p1-copy'],
      ['f1', 'f1-copy'],
      ['post1', 'post1-copy'],
    ]);

    const outsideTg = prepareForwardedDoc(doc, renamed, true);
    expect(outsideTg.content?.[0].attrs).toEqual({ id: 'p1-copy', look: 'sticker', emoji: '🎉' });
    expect(outsideTg.content?.[1].attrs).toEqual({ id: 'f1-copy', name: 'clip.mp4', mime: 'video/mp4', poster: 'post1-copy' });
    // Original doc is not mutated.
    expect(doc.content?.[0].attrs?.id).toBe('p1');
    expect(doc.content?.[0].attrs?.tgFileId).toBe('CAAC123');

    const insideTg = prepareForwardedDoc(doc, renamed, false);
    expect(insideTg.content?.[0].attrs?.tgFileId).toBe('CAAC123');
  });

  it('copies photos and nested original/motion/poster blobs into the destination vault', async () => {
    const copyAs = vi.fn().mockResolvedValue(true);
    const dest = makeVault('v-dest', { encryption: { member: null, v: 1 } as unknown as Vault['encryption'] });
    const card = makeNote({
      content: {
        type: 'doc',
        content: [
          {
            type: 'photo',
            attrs: {
              id: 'p1',
              original: { id: 'p1-original', mime: 'image/jpeg', name: 'IMG.jpg', size: 1234, width: 100, height: 100 },
              motion: { id: 'p1-motion', mime: 'video/mp4', size: 4567, duration: 2 },
            },
          },
        ],
      },
    });
    let seq = 0;
    const { renamed, failed } = await copyEntryAttachments([card], dest, { copyAs, places: null }, () => `new-${++seq}`);
    expect(failed).toBe(0);
    expect(renamed.get('p1')).toBe('new-1');
    expect(renamed.get('p1-original')).toBe('new-1-original');
    expect(renamed.get('p1-motion')).toBe('new-1-motion');
    expect(copyAs).toHaveBeenCalledTimes(3);
    // Sealed because destination vault is encrypted.
    expect(copyAs.mock.calls[0][3]).toBe(true);
  });
});

describe('quoted reply helpers', () => {
  it('normalizes whitespace and populates CardReply.quote alongside preview', () => {
    expect(normalizeReplyQuote('  first\n\tsecond   line  ')).toBe('first second line');
    expect(normalizeReplyQuote('   ')).toBeUndefined();

    const card = makeNote({ id: 'm1', title: 'Full message title', author: { id: 'sam', name: 'Sam' } });
    expect(replyOf({ card })).toEqual({ id: 'm1', authorName: 'Sam', preview: 'Full message title' });
    expect(replyOf({ card, quote: '  highlighted\nsnippet  ' })).toEqual({
      id: 'm1',
      authorName: 'Sam',
      preview: 'highlighted snippet',
      quote: 'highlighted snippet',
    });
  });
});
