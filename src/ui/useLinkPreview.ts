import { useEffect, useState } from 'react';
import { DAY } from '../domain/dates';
import { isLoginWall } from '../domain/linkAddress';
import { fetchLinkPreview } from '../sync/http';
import type { LinkPreview } from '../sync/protocol';
import { useCards } from '../state/CardsContext';

const KEEP_MS = 7 * DAY;
const RETRY_MS = 60 * 60_000;
const MAX_MEMORY = 500;

export interface Stored {
  preview: LinkPreview;
  at: number;
}

type MetaStore = { getMeta(key: string): Promise<unknown>; setMeta(key: string, value: unknown): Promise<void> };

interface RepoCache {
  memory: Map<string, Stored>;
  asking: Map<string, Promise<Stored | null>>;
}

/** Previews already read this session and in-flight requests, scoped per account repo to prevent cross-account leaks. */
const repoCaches = new WeakMap<object, RepoCache>();
let activeRepo: object | null = null;

function cacheFor(repo: object): RepoCache {
  let entry = repoCaches.get(repo);
  if (!entry) {
    entry = { memory: new Map(), asking: new Map() };
    repoCaches.set(repo, entry);
  }
  return entry;
}

function remember(cache: RepoCache, url: string, stored: Stored): void {
  cache.memory.delete(url);
  cache.memory.set(url, stored);
  if (cache.memory.size > MAX_MEMORY) {
    const oldest = cache.memory.keys().next().value;
    if (oldest !== undefined) cache.memory.delete(oldest);
  }
}

function isHttpUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function sanitizePreview(preview: LinkPreview): LinkPreview {
  // Kept from before the server told a sign-in page from what was linked.
  if (isLoginWall(preview.url, preview.url, preview.title)) return { url: preview.url };
  if (!preview.image) return preview;
  try {
    if (new URL(preview.image).protocol === 'https:') return preview;
  } catch {
    // drop invalid image URL
  }
  const clean = { ...preview };
  delete clean.image;
  return clean;
}

/** Asks the server for a link's preview again and keeps what it says, unless it says nothing where it said something. */
function ask(url: string, repo: MetaStore, cache: RepoCache, kept?: Stored): Promise<Stored | null> {
  let job = cache.asking.get(url);
  if (!job) {
    job = (async () => {
      try {
        const preview = sanitizePreview(await fetchLinkPreview(url));
        // A page that's only down for now keeps its preview, and is asked again in an hour, as one that never said.
        const got: Stored = !preview.title && kept?.preview.title ? { preview: kept.preview, at: Date.now() - KEEP_MS + RETRY_MS } : { preview, at: Date.now() };
        await repo.setMeta(`link-preview:${url}`, got);
        return got;
      } catch {
        return null;
      }
    })().finally(() => cache.asking.delete(url));
    cache.asking.set(url, job);
  }
  return job;
}

/**
 * Shows a link's preview kept from before at once, however old, and past a week (an hour, for a page that said nothing,
 * in case it was only down) asks for it again and shows what comes.
 */
export async function readPreview(url: string, repo: MetaStore, show: (kept: Stored) => void): Promise<void> {
  activeRepo = repo;
  if (!isHttpUrl(url)) return;
  const cache = cacheFor(repo);
  const seen = (kept: Stored) => {
    const clean: Stored = { ...kept, preview: sanitizePreview(kept.preview) };
    remember(cache, url, clean);
    show(clean);
  };
  const rawKept = cache.memory.get(url) ?? ((await repo.getMeta(`link-preview:${url}`)) as Stored | undefined);
  const kept = rawKept ? { ...rawKept, preview: sanitizePreview(rawKept.preview) } : undefined;
  if (kept) seen(kept);
  if (kept && Date.now() - kept.at < (kept.preview.title ? KEEP_MS : RETRY_MS)) return;
  const got = await ask(url, repo, cache, kept);
  if (got) seen(got);
}

/**
 * A link's preview, kept on this device. One kept from before shows at once, however old, as a chat app's does, and
 * past a week is asked for again behind it: it used to go until the server answered, and the entry grew under the
 * reader as its preview came back. With `allowed` false (a link in an encrypted vault) nothing is asked of the server,
 * so the address never leaves the device, and no cached preview from another space is shown.
 */
export function useLinkPreview(url: string, allowed: boolean): LinkPreview | null {
  const { repo } = useCards();
  const [loaded, setLoaded] = useState<{ repo: object; url: string; preview: LinkPreview | null } | null>(null);

  useEffect(() => {
    activeRepo = repo;
    if (!allowed || !isHttpUrl(url)) {
      setLoaded(null);
      return;
    }
    let live = true;
    void readPreview(url, repo, (kept) => live && setLoaded({ repo, url, preview: kept.preview }));
    return () => {
      live = false;
    };
  }, [repo, url, allowed]);

  if (!allowed || !isHttpUrl(url)) return null;
  if (loaded && loaded.repo === repo && loaded.url === url) return loaded.preview;
  return repoCaches.get(repo)?.memory.get(url)?.preview ?? null;
}

/** A link's preview if it was read this session for the active account, asking nothing of the server. */
export const shownPreview = (url: string): LinkPreview | undefined => (activeRepo ? repoCaches.get(activeRepo)?.memory.get(url)?.preview : undefined);

/**
 * The previews this device kept of these links, from before, asking nothing of the server: to find a link by its
 * page's title before its preview is shown again.
 */
export async function keptPreviews(repo: { getMeta(key: string): Promise<unknown> }, urls: readonly string[]): Promise<Map<string, LinkPreview>> {
  activeRepo = repo;
  const kept = new Map<string, LinkPreview>();
  await Promise.all(
    urls.map(async (url) => {
      const stored = (await repo.getMeta(`link-preview:${url}`)) as Stored | undefined;
      if (stored?.preview) kept.set(url, sanitizePreview(stored.preview));
    }),
  );
  return kept;
}
