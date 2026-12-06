import { useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import { createPortal } from 'react-dom';
import type { PhotoFacts } from '../domain/content';
import { patchMediaAttrs } from '../domain/mediaPatch';
import {
  cropForAspect,
  FULL_CROP,
  hasPhotoEdit,
  normalizeCrop,
  normalizePhotoEdit,
  orientedDimensions,
  photoEditFilter,
  rotateBy,
  type PhotoCrop,
  type PhotoEdit,
} from '../domain/photoEdit';
import type { NoteCard, TodoCard } from '../domain/types';
import { canEditFromOriginal, loadEditableImage, renderEditedPhoto } from '../photos/editRender';
import { useServices } from '../state/CardsContext';
import { useBackToClose } from './backStack';
import { Icon } from './Icon';
import { useToast } from './Toast';
import { useUndo } from './useUndo';

type Tab = 'crop' | 'adjust';
type AspectChoice = 'free' | 'original' | '1:1' | '4:3' | '3:2' | '16:9';
type Handle = 'move' | 'nw' | 'ne' | 'sw' | 'se';

const ASPECTS: { id: AspectChoice; label: string; ratio?: number }[] = [
  { id: 'free', label: 'Free' },
  { id: 'original', label: 'Original' },
  { id: '1:1', label: '1:1', ratio: 1 },
  { id: '4:3', label: '4:3', ratio: 4 / 3 },
  { id: '3:2', label: '3:2', ratio: 3 / 2 },
  { id: '16:9', label: '16:9', ratio: 16 / 9 },
];

const ADJUSTMENTS: { key: 'brightness' | 'contrast' | 'saturation' | 'warmth'; label: string }[] = [
  { key: 'brightness', label: 'Brightness' },
  { key: 'contrast', label: 'Contrast' },
  { key: 'saturation', label: 'Saturation' },
  { key: 'warmth', label: 'Warmth' },
];

const MIN_CROP = 0.08;
const clamp = (n: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, n));

/**
 * Full-screen non-destructive photo editor (since 2026-12-06): rotate 90°, flip, crop (free or aspect presets),
 * and adjust brightness, contrast, saturation and warmth. Always edits from the untouched original, renders a fresh
 * edited display copy on Save, and lets you revert to the original anytime with Undo.
 */
export function PhotoEditor({
  id,
  facts,
  card,
  onClose,
}: {
  id: string;
  facts: PhotoFacts | undefined;
  card: NoteCard | TodoCard;
  onClose: () => void;
}) {
  const { photos, repo } = useServices();
  const toast = useToast();
  const { said } = useUndo();
  useBackToClose(onClose);

  const [img, setImg] = useState<HTMLImageElement | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [tab, setTab] = useState<Tab>('crop');
  const [aspect, setAspect] = useState<AspectChoice>('free');
  const [comparing, setComparing] = useState(false);
  const [draft, setDraft] = useState<PhotoEdit>(() => ({ ...(facts?.edit ?? {}) }));

  const stageRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [boxSize, setBoxSize] = useState<{ w: number; h: number }>({ w: 0, h: 0 });

  // Load untouched source image (preferring non-RAW original so edits preserve maximum resolution).
  useEffect(() => {
    let live = true;
    const load = async () => {
      try {
        let blob: Blob | null = null;
        let name: string | undefined;
        const orig = facts?.original;
        if (orig && canEditFromOriginal(orig.mime, orig.name)) {
          blob = await photos.blob(orig.id).catch(() => null);
          name = orig.name;
        }
        if (!blob) {
          blob = await photos.blob(id);
          name = undefined;
        }
        if (!blob) throw new Error("This photo isn't available offline yet.");
        const loaded = await loadEditableImage(blob, name);
        if (live) setImg(loaded);
      } catch (err) {
        if (live) setError(err instanceof Error ? err.message : "Couldn't open this photo for editing.");
      }
    };
    void load();
    return () => {
      live = false;
    };
  }, [id, facts?.original, photos]);

  // Escape closes editor cleanly without closing PhotoViewer underneath.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopImmediatePropagation();
      if (!saving) onClose();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [onClose, saving]);

  const oriented = useMemo(() => {
    if (!img) return { width: 1, height: 1 };
    const r = comparing ? undefined : draft.rotate;
    return orientedDimensions(img.naturalWidth || img.width, img.naturalHeight || img.height, r);
  }, [img, draft.rotate, comparing]);

  const orientedAspect = oriented.width / Math.max(1, oriented.height);
  const crop: PhotoCrop = normalizeCrop(draft.crop) ?? FULL_CROP;
  const shownCrop = tab === 'adjust' && !comparing ? crop : FULL_CROP;

  // Compute fitted display dimensions of the preview canvas inside the stage.
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage || !img) return;
    const measure = () => {
      const pad = 32;
      const availW = Math.max(120, stage.clientWidth - pad);
      const availH = Math.max(120, stage.clientHeight - pad);
      const dispAspect = (oriented.width * shownCrop.w) / Math.max(1, oriented.height * shownCrop.h);
      const w = availW / availH > dispAspect ? Math.round(availH * dispAspect) : Math.round(availW);
      const h = Math.round(w / dispAspect);
      setBoxSize({ w, h });
    };
    measure();
    const obs = new ResizeObserver(measure);
    obs.observe(stage);
    return () => obs.disconnect();
  }, [img, oriented.width, oriented.height, shownCrop.w, shownCrop.h]);

  // Draw live preview onto canvas whenever image, edit state, tab, compare mode, or boxSize changes.
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !img || !boxSize.w || !boxSize.h) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const pw = Math.max(1, Math.round(boxSize.w * dpr));
    const ph = Math.max(1, Math.round(boxSize.h * dpr));
    canvas.width = pw;
    canvas.height = ph;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const activeEdit = comparing ? {} : draft;
    const fullW = Math.max(1, Math.round(pw / shownCrop.w));
    const fullH = Math.max(1, Math.round(ph / shownCrop.h));

    // Render oriented image onto offscreen canvas then slice & filter for exact parity with export.
    const work = document.createElement('canvas');
    work.width = fullW;
    work.height = fullH;
    const wctx = work.getContext('2d');
    if (!wctx) return;
    wctx.save();
    wctx.translate(fullW / 2, fullH / 2);
    if (activeEdit.flipH) wctx.scale(-1, 1);
    if (activeEdit.rotate) wctx.rotate((activeEdit.rotate * Math.PI) / 180);
    const drawW = activeEdit.rotate === 90 || activeEdit.rotate === 270 ? fullH : fullW;
    const drawH = activeEdit.rotate === 90 || activeEdit.rotate === 270 ? fullW : fullH;
    wctx.drawImage(img, -drawW / 2, -drawH / 2, drawW, drawH);
    wctx.restore();

    ctx.clearRect(0, 0, pw, ph);
    const filter = photoEditFilter(activeEdit);
    if (filter !== 'none') ctx.filter = filter;
    ctx.drawImage(work, shownCrop.x * fullW, shownCrop.y * fullH, shownCrop.w * fullW, shownCrop.h * fullH, 0, 0, pw, ph);
  }, [img, boxSize, draft, comparing, shownCrop]);

  // Locked aspect ratio (in oriented image pixels) when a preset is chosen.
  const lockedAspect = useMemo(() => {
    if (aspect === 'free') return null;
    if (aspect === 'original') return orientedAspect;
    return ASPECTS.find((a) => a.id === aspect)?.ratio ?? null;
  }, [aspect, orientedAspect]);

  // Interactive crop drag handling (move box or drag any corner handle).
  const dragRef = useRef<{ handle: Handle; startX: number; startY: number; startCrop: PhotoCrop } | null>(null);
  const [dragging, setDragging] = useState(false);

  const onCropPointerDown = (handle: Handle) => (e: ReactPointerEvent) => {
    if (tab !== 'crop' || comparing || !boxSize.w || !boxSize.h) return;
    e.preventDefault();
    e.stopPropagation();
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    dragRef.current = { handle, startX: e.clientX, startY: e.clientY, startCrop: { ...crop } };
    setDragging(true);
  };

  const onCropPointerMove = (e: ReactPointerEvent) => {
    const d = dragRef.current;
    if (!d || !boxSize.w || !boxSize.h) return;
    const dx = (e.clientX - d.startX) / boxSize.w;
    const dy = (e.clientY - d.startY) / boxSize.h;
    const s = d.startCrop;
    let next: PhotoCrop;

    if (d.handle === 'move') {
      next = {
        x: clamp(s.x + dx, 0, 1 - s.w),
        y: clamp(s.y + dy, 0, 1 - s.h),
        w: s.w,
        h: s.h,
      };
    } else {
      let left = s.x;
      let right = s.x + s.w;
      let top = s.y;
      let bottom = s.y + s.h;
      if (d.handle === 'nw' || d.handle === 'sw') left = clamp(s.x + dx, 0, right - MIN_CROP);
      if (d.handle === 'ne' || d.handle === 'se') right = clamp(s.x + s.w + dx, left + MIN_CROP, 1);
      if (d.handle === 'nw' || d.handle === 'ne') top = clamp(s.y + dy, 0, bottom - MIN_CROP);
      if (d.handle === 'sw' || d.handle === 'se') bottom = clamp(s.y + s.h + dy, top + MIN_CROP, 1);

      let w = right - left;
      let h = bottom - top;
      if (lockedAspect) {
        // Adjust height to satisfy lockedAspect = (w * oriented.width) / (h * oriented.height) => h = w * orientedAspect / lockedAspect.
        const desiredH = (w * orientedAspect) / lockedAspect;
        if (d.handle === 'nw' || d.handle === 'ne') {
          const maxH = bottom;
          h = clamp(desiredH, MIN_CROP, maxH);
          w = (h * lockedAspect) / orientedAspect;
          top = bottom - h;
          if (d.handle === 'nw') left = right - w;
        } else {
          const maxH = 1 - top;
          h = clamp(desiredH, MIN_CROP, maxH);
          w = (h * lockedAspect) / orientedAspect;
          if (d.handle === 'sw') left = right - w;
        }
        // Keep within [0, 1] horizontally if clamping height grew/shrank width.
        if (left < 0) {
          left = 0;
          w = Math.min(w, right);
          h = (w * orientedAspect) / lockedAspect;
          if (d.handle === 'nw') top = bottom - h;
        } else if (left + w > 1) {
          w = 1 - left;
          h = (w * orientedAspect) / lockedAspect;
          if (d.handle === 'ne') top = bottom - h;
        }
      }
      next = { x: left, y: top, w, h };
    }
    setDraft((prev) => ({ ...prev, crop: normalizeCrop(next) }));
  };

  const onCropPointerUp = () => {
    dragRef.current = null;
    setDragging(false);
  };

  const pickAspect = (choice: AspectChoice) => {
    setAspect(choice);
    if (choice === 'free') return;
    const ratio = choice === 'original' ? orientedAspect : ASPECTS.find((a) => a.id === choice)?.ratio;
    if (!ratio) return;
    setDraft((prev) => ({ ...prev, crop: normalizeCrop(cropForAspect(orientedAspect, ratio)) }));
  };

  const rotate = (delta: 90 | -90) => {
    setDraft((prev) => ({ ...prev, rotate: rotateBy(prev.rotate, delta), crop: undefined }));
    setAspect('free');
  };

  const dirty = JSON.stringify(normalizePhotoEdit(draft) ?? null) !== JSON.stringify(normalizePhotoEdit(facts?.edit) ?? null);
  const hasAny = hasPhotoEdit(draft);

  const save = async () => {
    if (!img || saving) return;
    const clean = normalizePhotoEdit(draft);
    setSaving(true);
    try {
      if (!clean) {
        // Revert cleanly back to the untouched original photo.
        const origW = facts?.baseWidth ?? (img.naturalWidth || img.width);
        const origH = facts?.baseHeight ?? (img.naturalHeight || img.height);
        const patch = patchMediaAttrs(card, id, {
          edit: null,
          edited: null,
          width: origW,
          height: origH,
          baseWidth: null,
          baseHeight: null,
        });
        if (patch) {
          const action = repo.action();
          await repo.update(card.id, patch);
          said('Reverted to original', action);
        }
        onClose();
        return;
      }

      const rendered = await renderEditedPhoto(img, clean);
      const editedId = await photos.addEditedPhoto(rendered.blob, card.vaultId, rendered.width, rendered.height);
      const baseWidth = facts?.baseWidth ?? (img.naturalWidth || img.width);
      const baseHeight = facts?.baseHeight ?? (img.naturalHeight || img.height);
      const patch = patchMediaAttrs(card, id, {
        edit: clean,
        edited: editedId,
        width: rendered.width,
        height: rendered.height,
        baseWidth,
        baseHeight,
      });
      if (patch) {
        const action = repo.action();
        await repo.update(card.id, patch);
        said('Photo edited', action);
      }
      onClose();
    } catch (err) {
      toast(err instanceof Error ? err.message : "Couldn't save the edited photo.");
    } finally {
      setSaving(false);
    }
  };

  return createPortal(
    <div className="photo-editor" role="dialog" aria-modal="true" aria-label="Edit photo">
      <header className="photo-editor__top">
        <button type="button" className="photo-editor__btn" disabled={saving} onClick={onClose}>
          Cancel
        </button>
        <div className="photo-editor__top-mid">
          {hasAny && (
            <button
              type="button"
              className={`photo-editor__btn${comparing ? ' is-on' : ''}`}
              onPointerDown={() => setComparing(true)}
              onPointerUp={() => setComparing(false)}
              onPointerLeave={() => setComparing(false)}
              onPointerCancel={() => setComparing(false)}
              onKeyDown={(e) => (e.key === ' ' || e.key === 'Enter') && setComparing(true)}
              onKeyUp={() => setComparing(false)}
              title="Hold to view the untouched original"
            >
              {comparing ? 'Original' : 'Compare'}
            </button>
          )}
          {(hasAny || hasPhotoEdit(facts?.edit)) && (
            <button
              type="button"
              className="photo-editor__btn"
              disabled={!hasAny || saving}
              onClick={() => {
                setDraft({});
                setAspect('free');
              }}
            >
              Reset
            </button>
          )}
        </div>
        <button type="button" className="photo-editor__btn photo-editor__btn--save" disabled={!img || !dirty || saving} onClick={() => void save()}>
          {saving ? 'Saving…' : 'Save'}
        </button>
      </header>

      <div className="photo-editor__body">
        <div className="photo-editor__stage" ref={stageRef}>
          {error ? (
            <p className="viewer__note">{error}</p>
          ) : !img ? (
            <p className="viewer__note">Loading original…</p>
          ) : (
            <div className="photo-editor__frame" style={{ width: boxSize.w, height: boxSize.h }}>
              <canvas ref={canvasRef} className="photo-editor__canvas" style={{ width: boxSize.w, height: boxSize.h }} />
              {tab === 'crop' && !comparing && boxSize.w > 0 && (
                <div className={`photo-editor__crop-layer${dragging ? ' is-dragging' : ''}`}>
                  <div
                    className="photo-editor__crop-box"
                    style={{
                      left: `${crop.x * 100}%`,
                      top: `${crop.y * 100}%`,
                      width: `${crop.w * 100}%`,
                      height: `${crop.h * 100}%`,
                    }}
                    onPointerDown={onCropPointerDown('move')}
                    onPointerMove={onCropPointerMove}
                    onPointerUp={onCropPointerUp}
                    onPointerCancel={onCropPointerUp}
                  >
                    <span className="photo-editor__grid" aria-hidden="true" />
                    {(['nw', 'ne', 'sw', 'se'] as const).map((h) => (
                      <span
                        key={h}
                        className={`photo-editor__handle photo-editor__handle--${h}`}
                        onPointerDown={onCropPointerDown(h)}
                        onPointerMove={onCropPointerMove}
                        onPointerUp={onCropPointerUp}
                        onPointerCancel={onCropPointerUp}
                      />
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}
        </div>

        <aside className="photo-editor__panel" aria-label="Edit controls">
          <div className="photo-editor__tabs" role="tablist">
            <button type="button" role="tab" aria-selected={tab === 'crop'} className={`photo-editor__tab${tab === 'crop' ? ' is-on' : ''}`} onClick={() => setTab('crop')}>
              Crop &amp; rotate
            </button>
            <button type="button" role="tab" aria-selected={tab === 'adjust'} className={`photo-editor__tab${tab === 'adjust' ? ' is-on' : ''}`} onClick={() => setTab('adjust')}>
              Adjust
            </button>
          </div>

          {tab === 'crop' ? (
            <div className="photo-editor__controls">
              <div className="photo-editor__transforms">
                <button type="button" className="photo-editor__tool" aria-label="Rotate left" title="Rotate 90° left" onClick={() => rotate(-90)}>
                  <Icon name="rotateLeft" size={18} />
                  <span>Rotate left</span>
                </button>
                <button type="button" className="photo-editor__tool" aria-label="Rotate right" title="Rotate 90° right" onClick={() => rotate(90)}>
                  <Icon name="rotateRight" size={18} />
                  <span>Rotate right</span>
                </button>
                <button
                  type="button"
                  className={`photo-editor__tool${draft.flipH ? ' is-on' : ''}`}
                  aria-label="Flip horizontal"
                  aria-pressed={!!draft.flipH}
                  title="Flip horizontal"
                  onClick={() => setDraft((prev) => ({ ...prev, flipH: !prev.flipH }))}
                >
                  <Icon name="flip" size={18} />
                  <span>Flip</span>
                </button>
              </div>
              <div className="photo-editor__aspects" role="group" aria-label="Aspect ratio">
                {ASPECTS.map((a) => (
                  <button
                    key={a.id}
                    type="button"
                    className={`photo-editor__chip${aspect === a.id ? ' is-on' : ''}`}
                    aria-pressed={aspect === a.id}
                    onClick={() => pickAspect(a.id)}
                  >
                    {a.label}
                  </button>
                ))}
              </div>
            </div>
          ) : (
            <div className="photo-editor__sliders">
              {ADJUSTMENTS.map(({ key, label }) => {
                const value = draft[key] ?? 0;
                return (
                  <label key={key} className="photo-editor__slider">
                    <span className="photo-editor__slider-head">
                      <span>{label}</span>
                      <button
                        type="button"
                        className="photo-editor__slider-val"
                        disabled={value === 0}
                        title={value !== 0 ? `Reset ${label.toLowerCase()}` : undefined}
                        onClick={() => setDraft((prev) => ({ ...prev, [key]: undefined }))}
                      >
                        {value > 0 ? `+${value}` : value}
                      </button>
                    </span>
                    <input
                      type="range"
                      min={-100}
                      max={100}
                      step={1}
                      value={value}
                      aria-label={label}
                      onChange={(e) => {
                        const n = Number(e.target.value);
                        setDraft((prev) => ({ ...prev, [key]: n === 0 ? undefined : n }));
                      }}
                    />
                  </label>
                );
              })}
            </div>
          )}
        </aside>
      </div>
    </div>,
    document.body,
  );
}
