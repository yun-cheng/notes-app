import { useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { mediaItems } from '../domain/content';
import { canonicalFeedImageUrl, collectFeedEntryPhotoUrls } from '../domain/feedDisplay';
import { safeHttpHref } from '../domain/feedParser';
import type { NoteCard, TodoCard } from '../domain/types';
import { factsIn, PhotoViewer } from './Attachments';
import { Shield } from './EntryMenu';
import { useSaveFeedImagesToDrive } from './feedMediaSave';

/**
 * Opens the app's native `PhotoViewer` for external feed photos (and any Drive-archived photos on the same entry),
 * with zoom, swipe/arrow navigation across all photos in the entry, Escape-to-close, and Save to Drive in the toolbar.
 */
export function FeedPhotoLightbox({
  card,
  urls,
  startUrl,
  proxyOnError = false,
  allowHttpProxy = false,
  onClose,
}: {
  card?: NoteCard | TodoCard;
  /** Explicit URL list (e.g. comment thumbnails); when omitted, collects all photos in `card`. */
  urls?: readonly string[];
  startUrl: string;
  /** Allow falling back to `POST /api/fetch-image` when direct `https://` image load fails (e.g. Referer-protected short-media images). */
  proxyOnError?: boolean;
  /** Allow falling back to `POST /api/fetch-image` for legacy `http://` feed images in open Cloud-AI-enabled spaces. */
  allowHttpProxy?: boolean;
  onClose: () => void;
}) {
  const saveHook = useSaveFeedImagesToDrive(card);
  const [remappedIds, setRemappedIds] = useState<ReadonlyMap<string, string>>(() => new Map());

  const { ids, externalUrls, startIndex, facts } = useMemo(() => {
    const extList = urls
      ? urls
          .map((u) => safeHttpHref(u))
          .filter((u): u is string => !!u)
      : card
        ? collectFeedEntryPhotoUrls(card)
        : [];
    const attachedMedia = !urls && card ? mediaItems(card.content).filter((m) => !m.video) : [];
    const attachedIds = attachedMedia.map((m) => m.id);
    const extMap = new Map<string, string>();
    const allIds: string[] = [...attachedIds];
    for (const u of extList) {
      if (!u || extMap.has(u)) continue;
      extMap.set(u, u);
      allIds.push(u);
    }
    const normalizedStart = canonicalFeedImageUrl(startUrl) ?? safeHttpHref(startUrl) ?? startUrl;
    const remappedStart = remappedIds.get(startUrl) ?? remappedIds.get(normalizedStart) ?? normalizedStart;
    let idx = allIds.indexOf(remappedStart);
    if (idx < 0) idx = allIds.indexOf(startUrl);
    return {
      ids: allIds,
      externalUrls: extMap,
      startIndex: idx >= 0 ? idx : 0,
      facts: attachedMedia.length ? factsIn(attachedMedia) : undefined,
    };
  }, [card, urls, startUrl, remappedIds]);

  if (!ids.length) return null;

  return createPortal(
    <Shield>
      <PhotoViewer
        ids={ids}
        facts={facts}
        cardFor={!urls && card ? () => card : undefined}
        externalUrls={externalUrls}
        proxyExternalOnError={proxyOnError}
        allowExternalHttpProxy={allowHttpProxy || proxyOnError}
        replaceIds={remappedIds}
        start={startIndex}
        onClose={onClose}
        onSaveExternal={
          card && saveHook.canSave
            ? (u) => {
                void saveHook.saveToDrive([u], {
                  onBeforePatch: (savedMap) => {
                    if (!savedMap.size) return;
                    setRemappedIds((cur) => {
                      const next = new Map(cur);
                      for (const [extUrl, photoId] of savedMap) next.set(extUrl, photoId);
                      return next;
                    });
                  },
                });
              }
            : undefined
        }
        savingExternal={!!saveHook.saving}
      />
    </Shield>,
    document.body,
  );
}
