import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { drawStickerCanvas, exportStickerBlob, STICKER_SIZE, type StickerRenderOptions, type StickerShape } from '../photos/stickerCutout';
import { Icon } from './Icon';
import { useBackToClose } from './backStack';
import { useBackdropClose } from './useBackdrop';
import { useDialogFocus } from './useDialogFocus';

export interface MadeSticker {
  blob: Blob;
  emoji?: string;
  label?: string;
  saveFavorite: boolean;
}

const SHAPES: { value: StickerShape; label: string }[] = [
  { value: 'cutout', label: 'Cutout' },
  { value: 'rounded', label: 'Rounded' },
  { value: 'circle', label: 'Circle' },
  { value: 'original', label: 'Original' },
];

/**
 * Modal for turning any photo into a 512×512 transparent WebP sticker on-device: edge cutout, rounded/circle crop,
 * white die-cut outline, and optional caption text.
 */
export function StickerMaker({
  busy,
  submitLabel = 'Save sticker',
  busyLabel = 'Saving…',
  showSaveFavorite = false,
  onCreate,
  onClose,
}: {
  busy: boolean;
  submitLabel?: string;
  busyLabel?: string;
  showSaveFavorite?: boolean;
  onCreate: (sticker: MadeSticker) => Promise<void>;
  onClose: () => void;
}) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [source, setSource] = useState<HTMLImageElement | null>(null);
  const [opts, setOpts] = useState<StickerRenderOptions>({
    shape: 'cutout',
    tolerance: 32,
    border: true,
    caption: '',
    captionPos: 'bottom',
  });
  const [emoji, setEmoji] = useState('');
  const [label, setLabel] = useState('');
  const [saveFavorite, setSaveFavorite] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useDialogFocus(dialogRef, true);
  useBackToClose(onClose);
  const backdrop = useBackdropClose(() => {
    if (!busy) onClose();
  });

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !busy) {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [busy, onClose]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !source) return;
    drawStickerCanvas(canvas, source, opts, STICKER_SIZE);
  }, [source, opts]);

  const loadFile = (file: File | undefined) => {
    if (!file) return;
    if (!file.type.startsWith('image/')) {
      setError('Choose a photo (PNG, JPEG, or WebP).');
      return;
    }
    setError(null);
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      setSource(img);
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      setError('Could not read that image.');
    };
    img.src = url;
  };

  const send = async () => {
    const canvas = canvasRef.current;
    if (!canvas || !source || busy) return;
    setError(null);
    try {
      const blob = await exportStickerBlob(canvas);
      await onCreate({ blob, emoji: emoji.trim() || undefined, label: label.trim() || undefined, saveFavorite });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not create sticker.');
    }
  };

  return createPortal(
    <div className="dialog-backdrop" {...backdrop}>
      <div
        ref={dialogRef}
        className="dialog sticker-maker"
        role="dialog"
        aria-modal="true"
        aria-label="Make a sticker"
        tabIndex={-1}
      >
        <div className="sticker-maker__head">
          <h2>Make a sticker</h2>
          <button type="button" className="icon-btn" aria-label="Close" disabled={busy} onClick={onClose}>
            <Icon name="close" size={18} />
          </button>
        </div>

        <input
          ref={fileInputRef}
          type="file"
          accept="image/*"
          hidden
          onChange={(e) => {
            loadFile(e.target.files?.[0]);
            e.target.value = '';
          }}
        />

        <div className="sticker-maker__stage">
          {source ? (
            <canvas ref={canvasRef} className="sticker-maker__canvas" aria-label="Sticker preview" />
          ) : (
            <button type="button" className="sticker-maker__pick" onClick={() => fileInputRef.current?.click()}>
              <Icon name="image" size={28} />
              <span>Choose a photo</span>
              <small>Cut out the background, add a border or text</small>
            </button>
          )}
        </div>

        {source && (
          <div className="sticker-maker__controls">
            <div className="sticker-maker__row">
              <div className="sticker-maker__shapes" role="radiogroup" aria-label="Sticker shape">
                {SHAPES.map((s) => (
                  <button
                    key={s.value}
                    type="button"
                    role="radio"
                    aria-checked={opts.shape === s.value}
                    className={`sticker-maker__chip${opts.shape === s.value ? ' is-active' : ''}`}
                    onClick={() => setOpts((o) => ({ ...o, shape: s.value }))}
                  >
                    {s.label}
                  </button>
                ))}
              </div>
              <button type="button" className="btn-link" onClick={() => fileInputRef.current?.click()}>
                Change photo
              </button>
            </div>

            {opts.shape === 'cutout' && (
              <label className="sticker-maker__slider">
                <span>Cutout strength</span>
                <input
                  type="range"
                  min={0}
                  max={100}
                  value={opts.tolerance}
                  onChange={(e) => setOpts((o) => ({ ...o, tolerance: Number(e.target.value) }))}
                />
              </label>
            )}

            <div className="sticker-maker__row">
              <label className="sticker-maker__check">
                <input
                  type="checkbox"
                  checked={opts.border}
                  onChange={(e) => setOpts((o) => ({ ...o, border: e.target.checked }))}
                />
                <span>White outline</span>
              </label>
              {showSaveFavorite && (
                <label className="sticker-maker__check">
                  <input
                    type="checkbox"
                    checked={saveFavorite}
                    onChange={(e) => setSaveFavorite(e.target.checked)}
                  />
                  <span>Save to favorites</span>
                </label>
              )}
            </div>

            <div className="sticker-maker__row">
              <input
                type="text"
                className="field__input sticker-maker__caption"
                placeholder="Optional text on sticker…"
                maxLength={40}
                value={opts.caption}
                onChange={(e) => setOpts((o) => ({ ...o, caption: e.target.value }))}
              />
              {opts.caption.trim() && (
                <button
                  type="button"
                  className="sticker-maker__chip"
                  title="Switch text between top and bottom"
                  onClick={() => setOpts((o) => ({ ...o, captionPos: o.captionPos === 'bottom' ? 'top' : 'bottom' }))}
                >
                  {opts.captionPos === 'bottom' ? 'Bottom' : 'Top'}
                </button>
              )}
              <input
                type="text"
                className="field__input sticker-maker__emoji"
                placeholder="Emoji"
                aria-label="Emoji tag"
                maxLength={8}
                value={emoji}
                onChange={(e) => setEmoji(e.target.value)}
              />
            </div>

            <div className="sticker-maker__row">
              <input
                type="text"
                className="field__input sticker-maker__caption"
                placeholder="Search label (e.g. ok, cat, morning…)"
                aria-label="Search label"
                maxLength={80}
                value={label}
                onChange={(e) => setLabel(e.target.value)}
              />
            </div>
          </div>
        )}

        {error && <p className="sticker-maker__error" role="alert">{error}</p>}

        <div className="sticker-maker__foot">
          <button type="button" className="btn btn--ghost" disabled={busy} onClick={onClose}>
            Cancel
          </button>
          <button type="button" className="btn btn--primary" disabled={!source || busy} onClick={() => void send()}>
            {busy ? busyLabel : submitLabel}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
