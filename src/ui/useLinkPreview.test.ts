import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { LinkPreview } from '../sync/protocol';

const fetchLinkPreview = vi.fn<(url: string) => Promise<LinkPreview>>();
vi.mock('../sync/http', () => ({ fetchLinkPreview: (url: string) => fetchLinkPreview(url) }));
const { readPreview, shownPreview } = await import('./useLinkPreview');

const DAY = 86_400_000;
let n = 0;
const store = (meta: Record<string, unknown>) => ({
  getMeta: async (key: string) => meta[key],
  setMeta: async (key: string, value: unknown) => void (meta[key] = value),
});

describe('readPreview', () => {
  let url: string;
  beforeEach(() => {
    url = `https://example.com/page-${++n}`;
    fetchLinkPreview.mockReset();
  });

  it('shows a preview kept from weeks ago at once, then the one asked for again', async () => {
    const meta = { [`link-preview:${url}`]: { preview: { url, title: 'Old' }, at: Date.now() - 14 * DAY } };
    let answer!: (p: LinkPreview) => void;
    fetchLinkPreview.mockReturnValue(new Promise((r) => (answer = r)));
    const shown: string[] = [];
    const done = readPreview(url, store(meta), (k) => shown.push(k.preview.title ?? ''));
    await vi.waitFor(() => expect(fetchLinkPreview).toHaveBeenCalledOnce());
    expect(shown).toEqual(['Old']);
    answer({ url, title: 'New' });
    await done;
    expect(shown).toEqual(['Old', 'New']);
    expect((meta[`link-preview:${url}`] as { preview: LinkPreview }).preview.title).toBe('New');
  });

  it('asks nothing for a preview kept this week', async () => {
    const meta = { [`link-preview:${url}`]: { preview: { url, title: 'Fresh' }, at: Date.now() - DAY } };
    const shown: string[] = [];
    await readPreview(url, store(meta), (k) => shown.push(k.preview.title ?? ''));
    expect(shown).toEqual(['Fresh']);
    expect(fetchLinkPreview).not.toHaveBeenCalled();
  });

  it('keeps what a page said when it now says nothing, and asks again in an hour', async () => {
    const meta: Record<string, unknown> = { [`link-preview:${url}`]: { preview: { url, title: 'Kept' }, at: Date.now() - 14 * DAY } };
    fetchLinkPreview.mockResolvedValue({ url });
    const shown: string[] = [];
    await readPreview(url, store(meta), (k) => shown.push(k.preview.title ?? ''));
    expect(shown).toEqual(['Kept', 'Kept']);
    const kept = meta[`link-preview:${url}`] as { preview: LinkPreview; at: number };
    expect(kept.preview.title).toBe('Kept');
    expect(Date.now() - kept.at).toBeGreaterThan(7 * DAY - 61 * 60_000);
  });

  it('shows the old one still when the server can’t be reached', async () => {
    const meta = { [`link-preview:${url}`]: { preview: { url, title: 'Old' }, at: Date.now() - 14 * DAY } };
    fetchLinkPreview.mockRejectedValue(new Error('offline'));
    const shown: string[] = [];
    await readPreview(url, store(meta), (k) => shown.push(k.preview.title ?? ''));
    expect(shown).toEqual(['Old']);
  });

  it('drops a sign-in page kept as a link’s preview, and asks again', async () => {
    url = `https://www.threads.com/@a/post/${n}`;
    const meta: Record<string, unknown> = { [`link-preview:${url}`]: { preview: { url, title: 'Threads • Log in', image: 'https://cdn.example/logo.png' }, at: Date.now() - 2 * 3_600_000 } };
    fetchLinkPreview.mockResolvedValue({ url });
    const shown: LinkPreview[] = [];
    await readPreview(url, store(meta), (k) => shown.push(k.preview));
    expect(shown).toEqual([{ url }, { url }]);
  });

  it('isolates in-memory preview caches per account repo, blocks non-HTTP URLs, and strips non-HTTPS preview images', async () => {
    const repoA = store({ [`link-preview:${url}`]: { preview: { url, title: 'Secret A', image: 'http://insecure.example/x.png' }, at: Date.now() } });
    const repoB = store({});

    const shownA: LinkPreview[] = [];
    await readPreview(url, repoA, (k) => shownA.push(k.preview));
    expect(shownA[0]).toEqual({ url, title: 'Secret A' });
    expect(shownA[0].image).toBeUndefined();
    expect(shownPreview(url)?.title).toBe('Secret A');

    // Switching to repoB must NOT leak Account A's cached preview.
    fetchLinkPreview.mockResolvedValue({ url, title: 'Fresh B', image: 'https://cdn.example/ok.png' });
    const shownB: LinkPreview[] = [];
    await readPreview(url, repoB, (k) => shownB.push(k.preview));
    expect(shownB).toEqual([{ url, title: 'Fresh B', image: 'https://cdn.example/ok.png' }]);
    expect(shownPreview(url)?.title).toBe('Fresh B');

    // Non-HTTP URLs never call fetchLinkPreview.
    fetchLinkPreview.mockClear();
    await readPreview('javascript:alert(1)', repoB, () => undefined);
    expect(fetchLinkPreview).not.toHaveBeenCalled();
  });
});
