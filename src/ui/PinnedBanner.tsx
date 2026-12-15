import { useEffect, useState } from 'react';
import { useBackToClose } from './backStack';
import { createPortal } from 'react-dom';
import { displayTitle } from '../domain/content';
import { extractCardTranslationPieces } from '../domain/translatePieces';
import type { NoteCard, TodoCard } from '../domain/types';
import { useCards } from '../state/CardsContext';
import { Icon } from './Icon';
import { resolveTranslatedCardSnippet, useSpaceTranslateContext, useTranslatedSnippet } from './spaceTranslate';
import { translationOf } from './translate';
import { useToast } from './Toast';
import { useBackdropClose } from './useBackdrop';
import { useUndo } from './useUndo';
import { usePermissions } from './viewOnly';

type Entry = NoteCard | TodoCard;

function withAuthor(entry: Entry, text: string, names: boolean): string {
  return names && entry.author?.name ? `${entry.author.name}: ${text}` : text;
}

/**
 * Telegram-style pinned message bar shown at the top of a vault when one or more entries are pinned.
 * Clicking jumps smoothly to the shown pinned entry (and cycles when there are multiple); an "All"
 * button lists every pinned message so any of them can be jumped to or unpinned. Each is unpinned only where its own
 * space lets this account pin: one shared in from another space goes by that space's role, as its entry menu does.
 */
export function PinnedBanner({
  pinned,
  onJump,
  canUnpin,
  names = true,
}: {
  pinned: Entry[];
  onJump: (id: string) => void;
  canUnpin: boolean;
  /** Who wrote each, before its words; not in a chat with one person (`isOneOnOne`), as Telegram has it. */
  names?: boolean;
}) {
  const { repo } = useCards();
  const may = usePermissions();
  const mayUnpin = (entry: Entry) => canUnpin && may(entry).pin;
  const toast = useToast();
  const { undoButton } = useUndo();
  const [index, setIndex] = useState(0);
  const [listOpen, setListOpen] = useState(false);
  const backdrop = useBackdropClose(() => setListOpen(false));
  useBackToClose(() => setListOpen(false), listOpen);
  const spaceTranslate = useSpaceTranslateContext();
  const safeIndex = pinned.length ? index % pinned.length : 0;
  const current = pinned[safeIndex];
  const currentText = useTranslatedSnippet({
    card: current,
    vaultId: current?.vaultId,
    createdAt: current?.createdAt ?? 0,
    fallback: current ? displayTitle(current) : '',
  });

  useEffect(() => {
    if (!listOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopImmediatePropagation();
      setListOpen(false);
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [listOpen]);

  if (!pinned.length || !current) return null;

  const unpin = (entry: Entry) => {
    const action = repo.action();
    void repo.update(entry.id, { pinnedAt: null });
    toast('Unpinned', { actions: [undoButton(action)] });
  };

  const handleJump = () => {
    onJump(current.id);
    if (pinned.length > 1) setIndex((safeIndex + 1) % pinned.length);
  };

  return (
    <>
      <div className="pinned-banner" role="region" aria-label="Pinned messages">
        <button type="button" className="pinned-banner__main" onClick={handleJump} title="Jump to pinned message">
          <span className="pinned-banner__icon">
            <Icon name="pin" size={14} />
          </span>
          <span className="pinned-banner__body">
            <span className="pinned-banner__label">
              {pinned.length > 1 ? `Pinned message ${safeIndex + 1} of ${pinned.length}` : 'Pinned message'}
            </span>
            <span className="pinned-banner__text">{withAuthor(current, currentText, names)}</span>
          </span>
        </button>
        {pinned.length > 1 && (
          <button
            type="button"
            className="pinned-banner__btn"
            aria-label={`View all ${pinned.length} pinned messages`}
            title="View all pinned messages"
            onClick={() => setListOpen(true)}
          >
            <Icon name="list" size={15} />
          </button>
        )}
        {mayUnpin(current) && (
          <button
            type="button"
            className="pinned-banner__btn"
            aria-label="Unpin message"
            title="Unpin"
            onClick={() => unpin(current)}
          >
            <Icon name="close" size={14} />
          </button>
        )}
      </div>
      {/* On the page itself, not in the title bar that opens it, whose own layer kept the sidebar and the rail above it. */}
      {listOpen &&
        createPortal(
          <div className="dialog-backdrop" {...backdrop}>
            <div className="dialog pinned-dialog" role="dialog" aria-modal="true" aria-label="Pinned messages">
              <div className="dialog__head">
                <h2>Pinned messages ({pinned.length})</h2>
                <button type="button" className="icon-btn" aria-label="Close" onClick={() => setListOpen(false)}>
                  <Icon name="close" size={18} />
                </button>
              </div>
              <div className="pinned-list">
                {pinned.map((entry) => (
                  <div key={entry.id} className="pinned-list__row">
                    <button
                      type="button"
                      className="pinned-list__jump"
                      onClick={() => {
                        setListOpen(false);
                        onJump(entry.id);
                      }}
                    >
                      <span className="pinned-list__text">
                        {withAuthor(
                          entry,
                          resolveTranslatedCardSnippet({
                            card: entry,
                            pieces: extractCardTranslationPieces(entry),
                            translation: translationOf(entry.id),
                            enabled: !!spaceTranslate?.enabled,
                            to: spaceTranslate?.to ?? '',
                            skipLangs: spaceTranslate?.skipLangs ?? [],
                            fallback: displayTitle(entry),
                          }),
                          names,
                        )}
                      </span>
                    </button>
                    {mayUnpin(entry) && (
                      <button
                        type="button"
                        className="btn btn--quiet"
                        onClick={() => {
                          unpin(entry);
                          if (pinned.length <= 1) setListOpen(false);
                        }}
                      >
                        Unpin
                      </button>
                    )}
                  </div>
                ))}
              </div>
            </div>
          </div>,
          document.body,
        )}
    </>
  );
}
