import { useEffect, useState } from 'react';
import { DAY } from '../domain/dates';
import { fetchLinkPreview } from '../sync/http';
import type { LinkPreview } from '../sync/protocol';
import { useCards } from '../state/CardsContext';

const KEEP_MS = 7 * DAY;
const RETRY_MS = 60 * 60_000;

export interface Stored {
  preview: LinkPreview;
  at: number;
}

type MetaStore = { getMeta(key: string): Promise<unknown>; setMeta(key: string, value: unknown): Promise<void> };

/** Previews already read this session, and the links being asked of the server, so a link shown twice is asked once. */
const memory = new Map<string, Stored>();
const asking = new Map<string, Promise<Stored | null>>();

/** Asks the server for a link's preview again and keeps what it says, unless it says nothing where it said something. */
function ask(url: string, repo: MetaStore, kept?: Stored): Promise<Stored | null> {
  let job = asking.get(url);
  if (!job) {
    job = (async () => {
      try {
        const preview = await fetchLinkPreview(url);
        // A page that's only down for now keeps its preview, and is asked again in an hour, as one that never said.
        const got: Stored = !preview.title && kept?.preview.title ? { preview: kept.preview, at: Date.now() - KEEP_MS + RETRY_MS } : { preview, at: Date.now() };
        await repo.setMeta(`link-preview:${url}`, got);
        return got;
      } catch {
        return null;
      }
    })().finally(() => asking.delete(url));
    asking.set(url, job);
  }
  return job;
}

/**
 * Shows a link's preview kept from before at once, however old, and past a week (an hour, for a page that said nothing,
 * in case it was only down) asks for it again and shows what comes.
 */
export async function readPreview(url: string, repo: MetaStore, show: (kept: Stored) => void): Promise<void> {
  const seen = (kept: Stored) => {
    memory.set(url, kept);
    show(kept);
  };
  const kept = memory.get(url) ?? ((await repo.getMeta(`link-preview:${url}`)) as Stored | undefined);
  if (kept) seen(kept);
  if (kept && Date.now() - kept.at < (kept.preview.title ? KEEP_MS : RETRY_MS)) return;
  const got = await ask(url, repo, kept);
  if (got) seen(got);
}

/**
 * A link's preview, kept on this device. One kept from before shows at once, however old, as a chat app's does, and
 * past a week is asked for again behind it: it used to go until the server answered, and the entry grew under the
 * reader as its preview came back. With `allowed` false (a link in an encrypted vault) nothing is asked of the server,
 * so the address never leaves the device.
 */
export function useLinkPreview(url: string, allowed: boolean): LinkPreview | null {
  const { repo } = useCards();
  const [preview, setPreview] = useState<LinkPreview | null>(() => (allowed ? (memory.get(url)?.preview ?? null) : null));

  useEffect(() => {
    if (!allowed) return;
    let live = true;
    void readPreview(url, repo, (kept) => live && setPreview(kept.preview));
    return () => {
      live = false;
    };
  }, [repo, url, allowed]);

  return preview;
}

/** A link's preview if it was read this session, asking nothing of the server. */
export const shownPreview = (url: string): LinkPreview | undefined => memory.get(url)?.preview;

/**
 * The previews this device kept of these links, from before, asking nothing of the server: to find a link by its
 * page's title before its preview is shown again.
 */
export async function keptPreviews(repo: { getMeta(key: string): Promise<unknown> }, urls: readonly string[]): Promise<Map<string, LinkPreview>> {
  const kept = new Map<string, LinkPreview>();
  await Promise.all(
    urls.map(async (url) => {
      const stored = (await repo.getMeta(`link-preview:${url}`)) as Stored | undefined;
      if (stored?.preview) kept.set(url, stored.preview);
    }),
  );
  return kept;
}
