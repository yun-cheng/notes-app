import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { displayPhotoId } from '../domain/content';
import { relativeDay } from '../domain/dates';
import { isPureMedia } from '../domain/mediaEntry';
import { removePhotoFromCard } from '../domain/mediaPatch';
import type { PhotoItem } from '../domain/photos';
import { count as plural } from '../domain/plural';
import type { NoteCard, TodoCard } from '../domain/types';
import { scanDuplicates, type DuplicateGroup } from '../photos/duplicates';
import { fileSize } from '../photos/service';
import { useServices, useToday } from '../state/CardsContext';
import { factsIn, PhotoViewer, videosIn } from './Attachments';
import { useBackToClose } from './backStack';
import { usePhotoUrl } from './editor/photo';
import { Icon } from './Icon';
import { useBackdropClose } from './useBackdrop';
import { useUndo } from './useUndo';
import { usePermissions } from './viewOnly';

/**
 * On-device duplicate and near-duplicate photo reviewer (since 2026-12-06). Scans photos in the current Photos view
 * by exact content hash + perceptual dHash, pre-selects editable non-best extras, and removes them cleanly in a
 * single undoable action (trashing pure media entries, or removing only the inline photo block inside rich notes).
 */
export function DuplicatesDialog({ items, onClose }: { items: readonly PhotoItem[]; onClose: () => void }) {
  const { photos, repo } = useServices();
  const may = usePermissions();
  const today = useToday();
  const { said } = useUndo();
  const backdrop = useBackdropClose(onClose);
  useBackToClose(onClose);

  // Snapshot the scan input on open so removing items doesn't trigger a fresh scan mid-review.
  const initialRef = useRef(items);
  const [scanning, setScanning] = useState(true);
  const [progress, setProgress] = useState({ done: 0, total: items.filter((i) => !i.video).length });
  const [groups, setGroups] = useState<DuplicateGroup[]>([]);
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [preview, setPreview] = useState<{ group: DuplicateGroup; at: number } | null>(null);

  const canRemove = (item: PhotoItem) => item.card.type !== 'tag' && may(item.card).edit;

  useEffect(() => {
    const controller = new AbortController();
    setScanning(true);
    void scanDuplicates(initialRef.current, (id) => photos.blob(id), {
      signal: controller.signal,
      onProgress: (done, total) => setProgress({ done, total }),
    }).then((found) => {
      if (controller.signal.aborted) return;
      setGroups(found);
      const defaults = new Set<string>();
      for (const g of found) {
        for (const entry of g.items) {
          if (entry.key !== g.bestKey && canRemove(entry.item)) defaults.add(entry.key);
        }
      }
      setSelected(defaults);
      setScanning(false);
    });
    return () => controller.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [photos]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || preview) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      onClose();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [onClose, preview]);

  const toggle = (key: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const skipGroup = (group: DuplicateGroup) => {
    const keys = new Set(group.items.map((x) => x.key));
    setGroups((prev) => prev.filter((g) => g.id !== group.id));
    setSelected((prev) => {
      const next = new Set(prev);
      for (const k of keys) next.delete(k);
      return next;
    });
  };

  const selectedEntries = useMemo(() => {
    const list: { key: string; item: PhotoItem; bytes: number }[] = [];
    for (const g of groups) {
      for (const entry of g.items) {
        if (selected.has(entry.key) && canRemove(entry.item)) list.push(entry);
      }
    }
    return list;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [groups, selected]);

  const reclaimBytes = useMemo(
    () => selectedEntries.reduce((sum, e) => sum + (e.item.facts?.original?.size ?? e.bytes), 0),
    [selectedEntries],
  );

  const removeSelected = () => {
    if (!selectedEntries.length) return;
    const pureCardIds = new Set<string>();
    const inlineByCard = new Map<string, { card: NoteCard | TodoCard; ids: string[] }>();

    for (const { item } of selectedEntries) {
      if (item.card.type === 'tag' || !may(item.card).edit) continue;
      if (isPureMedia(item.card)) {
        pureCardIds.add(item.card.id);
      } else {
        const bucket = inlineByCard.get(item.card.id) ?? { card: item.card, ids: [] };
        bucket.ids.push(item.id);
        inlineByCard.set(item.card.id, bucket);
      }
    }

    const action = repo.action();
    let removed = 0;
    for (const id of pureCardIds) {
      void repo.setDeleted(id, true);
      removed++;
    }
    for (const { card, ids } of inlineByCard.values()) {
      let draft: NoteCard | TodoCard = card;
      let patch: ReturnType<typeof removePhotoFromCard> = null;
      for (const mediaId of ids) {
        const step = removePhotoFromCard(draft, mediaId);
        if (step) {
          draft = { ...draft, ...(step.content ? { content: step.content } : {}), ...(step.pages ? { pages: step.pages } : {}) };
          patch = { ...(patch ?? {}), ...step };
          removed++;
        }
      }
      if (patch) void repo.update(card.id, patch);
    }

    if (!removed) return;
    said(removed === 1 ? 'Removed 1 duplicate' : `Removed ${plural(removed, 'duplicate')}`, action);

    const removedKeys = new Set(selectedEntries.map((e) => e.key));
    const remaining = groups
      .map((g) => ({ ...g, items: g.items.filter((x) => !removedKeys.has(x.key)) }))
      .filter((g) => g.items.length >= 2);
    setGroups(remaining);
    setSelected(new Set());
    if (!remaining.length) onClose();
  };

  const pct = progress.total ? Math.round((progress.done / progress.total) * 100) : 100;

  return createPortal(
    <>
      <div className="dialog-backdrop" {...backdrop}>
        <div className="dialog dups-dialog" role="dialog" aria-modal="true" aria-label="Duplicates and similar shots">
          <div className="dialog__head">
            <h2>Duplicates &amp; similar shots</h2>
            <button type="button" className="icon-btn" aria-label="Close" onClick={onClose}>
              <Icon name="close" size={18} />
            </button>
          </div>
          <div className="dups-dialog__body">
            {scanning ? (
              <div className="dups-progress" role="status">
                <p>
                  Scanning {progress.done} of {progress.total} {progress.total === 1 ? 'photo' : 'photos'} on this device…
                </p>
                <div className="dups-progress__track" aria-hidden="true">
                  <div className="dups-progress__fill" style={{ width: `${pct}%` }} />
                </div>
              </div>
            ) : !groups.length ? (
              <div className="dups-empty">
                <p>No duplicates or similar shots found.</p>
                <p className="prose-note">Your photos look clean.</p>
              </div>
            ) : (
              <div className="dups-groups">
                <p className="prose-note dups-summary">
                  Found {plural(groups.length, 'group')}. The highest-quality copy is marked <strong>Best</strong> and kept; extras are checked for removal.
                </p>
                {groups.map((group) => (
                  <section key={group.id} className="dups-group" aria-label={group.kind === 'exact' ? 'Exact duplicate group' : 'Similar shots group'}>
                    <div className="dups-group__head">
                      <span className={`dups-badge dups-badge--${group.kind}`}>
                        {group.kind === 'exact' ? 'Exact duplicate' : 'Similar shots'}
                      </span>
                      <span className="dups-group__count">{plural(group.items.length, 'photo')}</span>
                      <button type="button" className="btn btn--quiet dups-group__skip" onClick={() => skipGroup(group)}>
                        Skip
                      </button>
                    </div>
                    <div className="dups-grid">
                      {group.items.map((entry, idx) => {
                        const editable = canRemove(entry.item);
                        const checked = selected.has(entry.key);
                        const isBest = entry.key === group.bestKey;
                        const size = entry.item.facts?.original?.size ?? entry.bytes;
                        return (
                          <div key={entry.key} className={`dups-tile${checked ? ' is-remove' : ''}${isBest ? ' is-best' : ''}`}>
                            <button
                              type="button"
                              className="dups-tile__thumb"
                              aria-label="Inspect photo"
                              onClick={() => setPreview({ group, at: idx })}
                            >
                              <DupThumb item={entry.item} />
                              {isBest && <span className="dups-tile__best">Best</span>}
                              {entry.item.facts?.favorite && (
                                <span className="dups-tile__fav" aria-label="Favourited">
                                  <Icon name="star" size={11} />
                                </span>
                              )}
                            </button>
                            <div className="dups-tile__meta">
                              <div className="dups-tile__info">
                                <span className="dups-tile__day">{relativeDay(entry.item.day, today)}</span>
                                <span className="dups-tile__sub">
                                  {fileSize(size)}
                                  {!isPureMedia(entry.item.card) ? ' · In note' : ''}
                                </span>
                              </div>
                              {editable ? (
                                <label className="dups-tile__pick" title={checked ? 'Marked to remove' : 'Keep this copy'}>
                                  <input
                                    type="checkbox"
                                    checked={checked}
                                    onChange={() => toggle(entry.key)}
                                    aria-label={`Remove copy from ${relativeDay(entry.item.day, today)}`}
                                  />
                                  <span>{checked ? 'Remove' : 'Keep'}</span>
                                </label>
                              ) : (
                                <span className="dups-tile__readonly">Read-only</span>
                              )}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </section>
                ))}
              </div>
            )}
          </div>
          <div className="dups-dialog__foot">
            <span className="dups-dialog__status">
              {scanning
                ? 'Checking exact & visual matches'
                : selectedEntries.length > 0
                  ? `${plural(selectedEntries.length, 'photo')} to remove${reclaimBytes ? ` (${fileSize(reclaimBytes)})` : ''}`
                  : groups.length
                    ? 'Pick extras to remove'
                    : ''}
            </span>
            <div className="dups-dialog__actions">
              <button type="button" className="btn btn--quiet" onClick={onClose}>
                {scanning ? 'Cancel' : groups.length ? 'Close' : 'Done'}
              </button>
              {!scanning && groups.length > 0 && (
                <button type="button" className="btn btn--primary" disabled={!selectedEntries.length} onClick={removeSelected}>
                  Remove {selectedEntries.length || ''} {selectedEntries.length === 1 ? 'duplicate' : 'duplicates'}
                </button>
              )}
            </div>
          </div>
        </div>
      </div>
      {preview && (
        <PhotoViewer
          ids={preview.group.items.map((x) => x.item.id)}
          videos={videosIn(preview.group.items.map((x) => x.item))}
          facts={factsIn(preview.group.items.map((x) => x.item))}
          start={preview.at}
          onClose={() => setPreview(null)}
          cardFor={(at) => {
            const c = preview.group.items[at]?.item.card;
            return c && c.type !== 'tag' ? c : undefined;
          }}
        />
      )}
    </>,
    document.body,
  );
}

function DupThumb({ item }: { item: PhotoItem }) {
  const { url } = usePhotoUrl(displayPhotoId(item.id, item.facts), 400);
  return url ? <img src={url} alt="" loading="lazy" draggable={false} /> : <span className="dups-tile__empty" />;
}
