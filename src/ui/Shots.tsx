import { useRef, useState, type ChangeEvent, type PointerEvent as ReactPointerEvent } from 'react';
import { createPortal } from 'react-dom';
import { REPORT_SHOTS, type ReportShot } from '../domain/reports';
import { reportShotUrl } from '../sync/http';
import { useBackToClose } from './backStack';
import { Icon } from './Icon';
import { shotFromFile, toShot, type Shot } from './screenshots';
import { useReportKeys } from './reportKeys';
import { useToast } from './Toast';
import { useBackdropClose } from './useBackdrop';
import { useDialogFocus } from './useDialogFocus';

const FULL = `Up to ${REPORT_SHOTS} screenshots`;

/** Adding pictures to `shots`, however they come (picked, pasted, dropped). */
export function useAddShots(shots: Shot[], setShots: (change: (now: Shot[]) => Shot[]) => void) {
  const toast = useToast();
  const room = REPORT_SHOTS - shots.length;
  const add = async (files: Iterable<File>) => {
    const pictures = [...files].filter((f) => f.type.startsWith('image/'));
    if (pictures.length > room) toast(FULL);
    for (const file of pictures.slice(0, Math.max(0, room))) {
      try {
        const shot = await shotFromFile(file);
        setShots((now) => [...now, shot].slice(0, REPORT_SHOTS));
      } catch {
        toast("That picture couldn't be read.");
      }
    }
  };
  return {
    add,
    /** For the box they're added to: a pasted or dropped picture joins them, words go where they always do. */
    handlers: {
      onPaste: (e: React.ClipboardEvent) => {
        const files = [...e.clipboardData.files];
        if (!files.some((f) => f.type.startsWith('image/'))) return;
        e.preventDefault();
        void add(files);
      },
      onDragOver: (e: React.DragEvent) => e.dataTransfer.types.includes('Files') && e.preventDefault(),
      onDrop: (e: React.DragEvent) => {
        if (!e.dataTransfer.files.length) return;
        e.preventDefault();
        void add([...e.dataTransfer.files]);
      },
    },
  };
}

/** Screenshots going with a report: each can be marked up (hide a part, point at one) or taken off. `screen` is the one of the page, offered while it isn't among them. */
export function ShotsField({ shots, setShots, add, screen }: { shots: Shot[]; setShots: (change: (now: Shot[]) => Shot[]) => void; add: (files: Iterable<File>) => Promise<void>; screen?: Shot | null }) {
  const input = useRef<HTMLInputElement>(null);
  const [marking, setMarking] = useState<Shot | null>(null);
  const full = shots.length >= REPORT_SHOTS;

  const pick = (e: ChangeEvent<HTMLInputElement>) => {
    const files = [...(e.target.files ?? [])];
    e.target.value = '';
    void add(files);
  };

  return (
    <div className="shots">
      {shots.length > 0 && (
        <ul className="shots__list">
          {shots.map((s, i) => (
            <li key={s.id}>
              <button type="button" className="shots__open" aria-label={`Mark up screenshot ${i + 1}`} title="Hide or highlight a part" onClick={() => setMarking(s)}>
                <img src={s.url} alt="" />
                <span className="shots__edit">
                  <Icon name="edit" size={14} />
                </span>
              </button>
              <button type="button" className="shots__remove" aria-label={`Remove screenshot ${i + 1}`} title="Remove" onClick={() => setShots((now) => now.filter((x) => x.id !== s.id))}>
                <Icon name="close" size={14} />
              </button>
            </li>
          ))}
        </ul>
      )}
      <div className="button-row">
        {screen && !shots.some((s) => s.id === screen.id) && (
          <button type="button" className="btn" disabled={full} title={full ? FULL : undefined} onClick={() => setShots((now) => [screen, ...now])}>
            <Icon name="aperture" size={16} /> Add this screen
          </button>
        )}
        <button type="button" className="btn" disabled={full} title={full ? FULL : undefined} onClick={() => input.current?.click()}>
          <Icon name="image" size={16} /> Add screenshot
        </button>
        <input ref={input} type="file" accept="image/*" multiple hidden onChange={pick} />
      </div>
      {shots.length > 0 && <p className="prose-note shots__hint">Press a screenshot to hide anything private in it, or to point something out.</p>}
      {marking && (
        <ShotMarker
          shot={marking}
          onClose={() => setMarking(null)}
          onDone={(marked) => {
            // Still the same one, marked: its ID says which is the page's.
            setShots((now) => now.map((s) => (s.id === marking.id ? { ...marked, id: s.id } : s)));
            setMarking(null);
          }}
        />
      )}
    </div>
  );
}

type Mark = { hide: boolean; x: number; y: number; w: number; h: number };

/** Boxes drawn over a screenshot: black ones that hide what's under them for good, or red outlines that point at it. */
function ShotMarker({ shot, onDone, onClose }: { shot: Shot; onDone: (shot: Shot) => void; onClose: () => void }) {
  const toast = useToast();
  useBackToClose(onClose);
  useReportKeys(onClose);
  const stage = useRef<SVGSVGElement>(null);
  const [hide, setHide] = useState(true);
  const [marks, setMarks] = useState<Mark[]>([]);
  const [drawing, setDrawing] = useState<{ x: number; y: number; to: { x: number; y: number } } | null>(null);
  const line = Math.max(3, Math.round(Math.max(shot.width, shot.height) / 300));

  const at = (e: ReactPointerEvent) => {
    const r = stage.current!.getBoundingClientRect();
    const within = (n: number, most: number) => Math.round(Math.max(0, Math.min(1, n)) * most);
    return { x: within((e.clientX - r.left) / r.width, shot.width), y: within((e.clientY - r.top) / r.height, shot.height) };
  };
  const box = (d: NonNullable<typeof drawing>): Mark => ({ hide, x: Math.min(d.x, d.to.x), y: Math.min(d.y, d.to.y), w: Math.abs(d.x - d.to.x), h: Math.abs(d.y - d.to.y) });
  const finish = () => {
    if (drawing) {
      const b = box(drawing);
      // A press without a drag draws nothing.
      if (b.w > line * 2 && b.h > line * 2) setMarks((m) => [...m, b]);
    }
    setDrawing(null);
  };

  const done = async () => {
    if (!marks.length) return onClose();
    try {
      const picture = await createImageBitmap(shot.blob);
      const canvas = document.createElement('canvas');
      canvas.width = shot.width;
      canvas.height = shot.height;
      const draw = canvas.getContext('2d')!;
      draw.drawImage(picture, 0, 0);
      for (const m of marks) {
        if (m.hide) {
          draw.fillStyle = '#000';
          draw.fillRect(m.x, m.y, m.w, m.h);
        } else {
          draw.strokeStyle = '#e5352b';
          draw.lineWidth = line;
          draw.strokeRect(m.x, m.y, m.w, m.h);
        }
      }
      onDone(await toShot(canvas, canvas.width, canvas.height));
    } catch {
      toast("That couldn't be marked. Try again.");
    }
  };

  const shown = drawing ? [...marks, box(drawing)] : marks;
  return createPortal(
    <div className="shot-view report no-snapshot" role="dialog" aria-modal="true" aria-label="Mark up the screenshot">
      <div className="shot-view__bar">
        <button type="button" className="btn btn--quiet" onClick={onClose}>
          Cancel
        </button>
        <div className="segmented" role="group" aria-label="What a box does">
          <button type="button" aria-pressed={hide} onClick={() => setHide(true)}>
            Hide
          </button>
          <button type="button" aria-pressed={!hide} onClick={() => setHide(false)}>
            Highlight
          </button>
        </div>
        <button type="button" className="icon-btn" aria-label="Undo the last box" title="Undo" disabled={!marks.length} onClick={() => setMarks((m) => m.slice(0, -1))}>
          <Icon name="undo" size={18} />
        </button>
        <button type="button" className="btn btn--primary" onClick={() => void done()}>
          Done
        </button>
      </div>
      <p className="shot-view__hint">{hide ? 'Drag over anything private to black it out.' : 'Drag a box around what you mean.'}</p>
      <div className="shot-view__stage">
        <svg
          ref={stage}
          viewBox={`0 0 ${shot.width} ${shot.height}`}
          style={{ aspectRatio: `${shot.width} / ${shot.height}`, maxWidth: shot.width }}
          onPointerDown={(e) => {
            e.currentTarget.setPointerCapture(e.pointerId);
            const p = at(e);
            setDrawing({ ...p, to: p });
          }}
          onPointerMove={(e) => drawing && setDrawing({ ...drawing, to: at(e) })}
          onPointerUp={finish}
          onPointerCancel={() => setDrawing(null)}
        >
          <image href={shot.url} width={shot.width} height={shot.height} />
          {shown.map((m, i) => (
            <rect key={i} x={m.x} y={m.y} width={m.w} height={m.h} fill={m.hide ? '#000' : 'none'} stroke={m.hide ? 'none' : '#e5352b'} strokeWidth={line} />
          ))}
        </svg>
      </div>
    </div>,
    document.body,
  );
}

/** Screenshots a report came with, each opening large. */
export function SentShots({ shots }: { shots: ReportShot[] }) {
  const [open, setOpen] = useState<ReportShot | null>(null);
  if (!shots.length) return null;
  return (
    <>
      <ul className="shots__list shots__list--sent">
        {shots.map((s, i) => (
          <li key={s.id}>
            <button type="button" className="shots__open" aria-label={`Open screenshot ${i + 1}`} onClick={() => setOpen(s)}>
              <img src={reportShotUrl(s.id)} alt="" width={s.width} height={s.height} loading="lazy" />
            </button>
          </li>
        ))}
      </ul>
      {open && <ShotView shot={open} onClose={() => setOpen(null)} />}
    </>
  );
}

function ShotView({ shot, onClose }: { shot: ReportShot; onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  useBackToClose(onClose);
  useReportKeys(onClose);
  useDialogFocus(ref);
  const backdrop = useBackdropClose(onClose);
  return createPortal(
    <div ref={ref} tabIndex={-1} className="shot-view" role="dialog" aria-modal="true" aria-label="Screenshot" {...backdrop}>
      <div className="shot-view__bar">
        <button type="button" className="btn" autoFocus onClick={onClose}>
          Close
        </button>
      </div>
      <div className="shot-view__stage">
        <img src={reportShotUrl(shot.id)} alt="Screenshot" width={shot.width} height={shot.height} />
      </div>
    </div>,
    document.body,
  );
}
