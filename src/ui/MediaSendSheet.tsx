import { useEffect, useRef, useState, type DragEvent } from 'react';
import { createPortal } from 'react-dom';
import { DISAPPEAR_OPTIONS, formatDuration } from '../domain/chatSettings';
import { count as plural } from '../domain/plural';
import { pairLivePhotoFiles } from '../photos/motionPhoto';
import { isAndroidBrowser, isPictureFile, isRawFile, mediaPickerAccept } from '../photos/raw';
import { fileSize } from '../photos/service';
import { isVideoFile } from '../photos/video';
import { useBackToClose } from './backStack';
import { composing } from './composing';
import { Icon } from './Icon';
import { useTouchSwipe } from './photoZoom';
import { useBackdropClose } from './useBackdrop';
import { useDialogFocus } from './useDialogFocus';
import { useEscapeToClose } from './useEscapeToClose';

const isVisual = (f: File) => isPictureFile(f) || isVideoFile(f);
const enterSaves = () => typeof window !== 'undefined' && !window.matchMedia('(pointer: coarse)').matches;

export interface MediaSendOptions {
  viewOnce?: boolean;
  silent?: boolean;
  disappearSeconds?: number;
}

export interface StagedMediaSendItem {
  file: File;
  motionVideo?: File;
  kind: 'photo' | 'video';
  caption: string;
}

interface DraftItem extends StagedMediaSendItem {
  key: string;
  unpreviewable: boolean;
}

function buildDrafts(files: File[], firstCaption = ''): DraftItem[] {
  const paired = pairLivePhotoFiles(files).filter(({ file }) => isVisual(file));
  return paired.map(({ file, motionVideo }, i) => ({
    key: `${file.name}-${file.size}-${file.lastModified}-${crypto.randomUUID()}`,
    file,
    motionVideo,
    kind: isVideoFile(file) ? 'video' : 'photo',
    caption: i === 0 ? firstCaption : '',
    unpreviewable: isRawFile(file),
  }));
}

const kept = (items: StagedMediaSendItem[]): DraftItem[] => items.map((i) => ({ ...i, key: crypto.randomUUID(), unpreviewable: isRawFile(i.file) }));

function titleFor(items: readonly DraftItem[]): string {
  const photos = items.filter((i) => i.kind === 'photo').length;
  const videos = items.length - photos;
  if (items.length === 1) return videos ? 'Send video' : 'Send photo';
  if (photos && videos) return `Send ${plural(photos, 'photo')} and ${plural(videos, 'video')}`;
  return videos ? `Send ${plural(videos, 'video')}` : `Send ${plural(photos, 'photo')}`;
}

function formatBadge(file: File): string {
  const ext = /\.([a-z0-9]+)$/i.exec(file.name)?.[1]?.toUpperCase();
  return ext || 'PHOTO';
}

/**
 * Telegram/WhatsApp-style Send Media sheet (since 2026-12-07): previews picked, pasted or dropped photos and videos
 * cleanly outside the bottom composer bar, supports individual captions per photo/video (while a single caption on
 * the first photo acts as the collage caption), lets users add or remove items before sending, and sends in one tap
 * or Enter on desktop.
 */
export function MediaSendSheet({
  initialItems,
  initialFiles,
  initialCaption = '',
  initialOptions,
  sending,
  progress,
  onSend,
  onClose,
}: {
  /** What was about to be sent when its space turned out to be locked, captions and all. */
  initialItems?: StagedMediaSendItem[];
  initialFiles: File[];
  initialCaption?: string;
  initialOptions?: MediaSendOptions;
  sending: boolean;
  progress: { done: number; total: number } | null;
  onSend: (items: StagedMediaSendItem[], opts?: MediaSendOptions) => Promise<void>;
  onClose: () => void;
}) {
  const [items, setItems] = useState<DraftItem[]>(() => (initialItems ? kept(initialItems) : buildDrafts(initialFiles, initialCaption)));
  const [urls, setUrls] = useState<Record<string, string>>({});
  const [active, setActive] = useState(0);
  const [dragging, setDragging] = useState(false);
  const [viewOnce, setViewOnce] = useState(() => !!initialOptions?.viewOnce);
  const [silent, setSilent] = useState(() => !!initialOptions?.silent);
  const [disappearSeconds, setDisappearSeconds] = useState(() => initialOptions?.disappearSeconds ?? 0);
  const picker = useRef<HTMLInputElement>(null);
  const captionRef = useRef<HTMLTextAreaElement>(null);
  const itemsRef = useRef(items);
  itemsRef.current = items;

  const safeClose = () => {
    if (!sending) onClose();
  };
  const backdrop = useBackdropClose(safeClose);
  useBackToClose(safeClose);

  // Manage object URLs cleanly across StrictMode remounts and item additions/removals without recreating on caption edits.
  const itemKeys = items.map((i) => i.key).join('|');
  useEffect(() => {
    const made: Record<string, string> = {};
    for (const item of itemsRef.current) made[item.key] = URL.createObjectURL(item.file);
    setUrls(made);
    return () => {
      for (const url of Object.values(made)) URL.revokeObjectURL(url);
    };
  }, [itemKeys]);

  // Close automatically if no visual items survived filtering.
  useEffect(() => {
    if (!items.length) onClose();
  }, [items.length, onClose]);

  // Auto-focus caption on desktop so Enter sends right away; leave unfocused on touch phones so the keyboard doesn't cover the preview.
  useEffect(() => {
    if (enterSaves()) captionRef.current?.focus();
  }, []);

  const currentIndex = Math.min(active, Math.max(0, items.length - 1));
  const current = items[currentIndex];
  const swipe = useTouchSwipe({
    enabled: items.length > 1 && !sending,
    onStep: (delta) => setActive((i) => (i + delta + itemsRef.current.length) % itemsRef.current.length),
  });

  // Auto-size the caption textarea up to 3 lines without showing a stray scrollbar on single lines.
  useEffect(() => {
    const el = captionRef.current;
    if (!el) return;
    el.style.height = 'auto';
    const next = el.scrollHeight + 2;
    el.style.height = `${Math.min(next, 88)}px`;
    el.style.overflowY = next > 88 ? 'auto' : 'hidden';
  }, [current?.caption, currentIndex]);

  const dialogRef = useRef<HTMLDivElement>(null);
  useDialogFocus(dialogRef);
  useEscapeToClose(() => {
    if (!sending) onClose();
  });

  // Keyboard shortcuts: Left/Right steps through items when not editing caption.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (itemsRef.current.length < 2) return;
      const inInput = e.target instanceof HTMLTextAreaElement || e.target instanceof HTMLInputElement;
      if (inInput && !e.altKey) return;
      if (e.key === 'ArrowLeft') {
        e.preventDefault();
        setActive((i) => (i - 1 + itemsRef.current.length) % itemsRef.current.length);
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        setActive((i) => (i + 1) % itemsRef.current.length);
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, []);

  if (!current) return null;

  const appendFiles = (files: File[]) => {
    const added = buildDrafts(files);
    if (!added.length) return;
    setItems((prev) => {
      const next = [...prev, ...added];
      setActive(prev.length);
      return next;
    });
  };

  const removeAt = (index: number) => {
    if (sending) return;
    setItems((prev) => {
      const next = prev.filter((_, i) => i !== index);
      setActive((cur) => Math.min(cur, Math.max(0, next.length - 1)));
      return next;
    });
  };

  const setCaptionAt = (index: number, caption: string) => {
    setItems((prev) => prev.map((item, i) => (i === index ? { ...item, caption } : item)));
  };

  const markUnpreviewable = (key: string) => {
    setItems((prev) => prev.map((item) => (item.key === key ? { ...item, unpreviewable: true } : item)));
  };

  const submit = () => {
    if (sending || !items.length) return;
    void onSend(
      items.map(({ file, motionVideo, kind, caption }) => ({ file, motionVideo, kind, caption })),
      {
        ...(viewOnce ? { viewOnce: true } : {}),
        ...(silent ? { silent: true } : {}),
        ...(disappearSeconds > 0 ? { disappearSeconds } : {}),
      },
    );
  };

  const captionedCount = items.filter((i) => i.caption.trim()).length;
  const placeholder =
    items.length === 1
      ? 'Add a caption…'
      : `Caption for ${current.kind} ${currentIndex + 1} of ${items.length}…`;

  const onDrop = (e: DragEvent) => {
    e.preventDefault();
    setDragging(false);
    if (sending) return;
    const files = [...(e.dataTransfer?.files ?? [])];
    if (files.length) appendFiles(files);
  };

  return createPortal(
    <div className="dialog-backdrop" {...backdrop}>
      <div
        ref={dialogRef}
        tabIndex={-1}
        className={`dialog media-send${dragging ? ' is-dragging' : ''}`}
        role="dialog"
        aria-modal="true"
        aria-label={titleFor(items)}
        onDragOver={(e) => {
          if ([...(e.dataTransfer?.types ?? [])].includes('Files')) {
            e.preventDefault();
            setDragging(true);
          }
        }}
        onDragLeave={(e) => {
          if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
          setDragging(false);
        }}
        onDrop={onDrop}
      >
        <div className="dialog__head media-send__head">
          <div className="media-send__title-wrap">
            <h2>{titleFor(items)}</h2>
            {items.length > 1 && captionedCount > 0 && (
              <span className="media-send__sub">{plural(captionedCount, 'caption')}</span>
            )}
          </div>
          <button type="button" className="icon-btn" aria-label="Cancel" disabled={sending} onClick={safeClose}>
            <Icon name="close" size={18} />
          </button>
        </div>

        <div className="media-send__stage" {...swipe.handlers}>
          {current.kind === 'video' ? (
            urls[current.key] && <video key={current.key} src={urls[current.key]} className="media-send__preview" style={swipe.style} controls playsInline muted />
          ) : current.unpreviewable ? (
            <div className="media-send__fallback" style={swipe.style}>
              <span className="media-send__format">{formatBadge(current.file)}</span>
              <span className="media-send__filename">{current.file.name}</span>
              <span className="media-send__filesize">{fileSize(current.file.size)}</span>
            </div>
          ) : urls[current.key] ? (
            <img
              key={current.key}
              src={urls[current.key]}
              alt={current.file.name}
              className="media-send__preview"
              style={swipe.style}
              draggable={false}
              onError={() => markUnpreviewable(current.key)}
            />
          ) : null}
          {current.motionVideo && (
            <span className="media-send__live" aria-label="Live Photo">
              <Icon name="live" size={13} />
              LIVE
            </span>
          )}
          {items.length > 1 && (
            <>
              <button
                type="button"
                className="media-send__nav media-send__nav--prev"
                aria-label="Previous item"
                disabled={sending}
                onClick={() => setActive((i) => (i - 1 + items.length) % items.length)}
              >
                <Icon name="left" size={18} />
              </button>
              <button
                type="button"
                className="media-send__nav media-send__nav--next"
                aria-label="Next item"
                disabled={sending}
                onClick={() => setActive((i) => (i + 1) % items.length)}
              >
                <Icon name="right" size={18} />
              </button>
              <span className="media-send__counter">
                {currentIndex + 1} / {items.length}
              </span>
            </>
          )}
        </div>

        <div className="media-send__strip" role="listbox" aria-label="Selected media">
          {items.map((item, i) => (
            <div key={item.key} className={`media-send__thumb-wrap${i === currentIndex ? ' is-active' : ''}`}>
              <button
                type="button"
                role="option"
                aria-selected={i === currentIndex}
                aria-label={`${item.kind === 'video' ? 'Video' : 'Photo'} ${i + 1} of ${items.length}${item.caption.trim() ? `, caption: ${item.caption.trim()}` : ''}`}
                className="media-send__thumb"
                disabled={sending}
                onClick={() => {
                  setActive(i);
                  if (enterSaves()) captionRef.current?.focus();
                }}
              >
                {item.kind === 'video' ? (
                  urls[item.key] && <video src={urls[item.key]} muted playsInline preload="metadata" />
                ) : item.unpreviewable ? (
                  <span className="media-send__thumb-raw">{formatBadge(item.file)}</span>
                ) : urls[item.key] ? (
                  <img src={urls[item.key]} alt="" draggable={false} onError={() => markUnpreviewable(item.key)} />
                ) : null}
                {item.kind === 'video' && (
                  <span className="media-send__thumb-badge" aria-hidden="true">
                    <Icon name="video" size={11} />
                  </span>
                )}
                {item.caption.trim() && (
                  <span className="media-send__thumb-cap" title={item.caption.trim()} aria-label="Has caption">
                    Aa
                  </span>
                )}
              </button>
              <button
                type="button"
                className="media-send__thumb-remove"
                aria-label={`Remove ${item.kind} ${i + 1}`}
                title="Remove"
                disabled={sending}
                onClick={(e) => {
                  e.stopPropagation();
                  removeAt(i);
                }}
              >
                <Icon name="close" size={11} />
              </button>
            </div>
          ))}
          <button
            type="button"
            className="media-send__add"
            aria-label="Add more photos or videos"
            title="Add more photos or videos"
            disabled={sending}
            onClick={() => picker.current?.click()}
          >
            <Icon name="plus" size={18} />
          </button>
          <input
            ref={picker}
            type="file"
            accept={mediaPickerAccept()}
            multiple
            hidden
            onChange={(e) => {
              const files = [...(e.target.files ?? [])];
              e.target.value = '';
              if (files.length) appendFiles(files);
            }}
          />
        </div>

        {isAndroidBrowser() && (
          <p className="media-send__note">Android removes photo locations from browser uploads. You can add a location in photo Details (ⓘ) after sending.</p>
        )}

        <div className="media-send__options">
          <button
            type="button"
            className={`media-send__opt${viewOnce ? ' is-active' : ''}`}
            aria-pressed={viewOnce}
            disabled={sending}
            title="View once (hidden from Photos gallery)"
            onClick={() => setViewOnce((v) => !v)}
          >
            <Icon name="eye" size={14} />
            <span>View once</span>
          </button>
          <button
            type="button"
            className={`media-send__opt${silent ? ' is-active' : ''}`}
            aria-pressed={silent}
            disabled={sending}
            title="Send without notification sound"
            onClick={() => setSilent((v) => !v)}
          >
            <Icon name="bellOff" size={14} />
            <span>Silent</span>
          </button>
          <label className={`media-send__opt${disappearSeconds > 0 ? ' is-active' : ''}`} title="Auto-delete timer">
            <Icon name="hourglass" size={14} />
            <select
              aria-label="Disappearing timer"
              disabled={sending}
              value={disappearSeconds}
              onChange={(e) => setDisappearSeconds(Number(e.target.value))}
            >
              {DISAPPEAR_OPTIONS.map((o) => (
                <option key={o.seconds} value={o.seconds}>
                  {o.seconds === 0 ? 'Timer: Off' : `Disappear: ${formatDuration(o.seconds)}`}
                </option>
              ))}
            </select>
          </label>
        </div>

        <div className="media-send__foot">
          <textarea
            ref={captionRef}
            className="media-send__caption"
            rows={1}
            maxLength={280}
            disabled={sending}
            placeholder={placeholder}
            aria-label={placeholder}
            value={current.caption}
            onChange={(e) => setCaptionAt(currentIndex, e.target.value)}
            onKeyDown={(e) => {
              if (e.key !== 'Enter' || composing(e)) return;
              if (e.metaKey || e.ctrlKey || (!e.shiftKey && enterSaves())) {
                e.preventDefault();
                submit();
              }
            }}
          />
          <button type="button" className="btn btn--primary media-send__btn" disabled={sending} onClick={submit}>
            {sending && progress ? `Sending ${progress.done}/${progress.total}…` : sending ? 'Sending…' : items.length > 1 ? `Send ${items.length}` : 'Send'}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
