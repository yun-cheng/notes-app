import { toBase64 } from '../domain/base64';
import { SHOT_BYTES, SHOT_SIDE, type NewShot } from '../domain/reports';

/** A screenshot added to a report, not yet sent: shrunk, as it will go. */
export interface Shot {
  id: string;
  blob: Blob;
  url: string;
  width: number;
  height: number;
}

type Source = HTMLCanvasElement | ImageBitmap;

/** A picture as a screenshot to send: small enough for the server, still sharp enough to read. */
export async function toShot(source: Source, width: number, height: number): Promise<Shot> {
  let side = SHOT_SIDE;
  for (;;) {
    const scale = Math.min(1, side / Math.max(width, height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(width * scale));
    canvas.height = Math.max(1, Math.round(height * scale));
    const draw = canvas.getContext('2d')!;
    // A JPEG has no see-through: white, not black.
    draw.fillStyle = '#fff';
    draw.fillRect(0, 0, canvas.width, canvas.height);
    draw.drawImage(source, 0, 0, canvas.width, canvas.height);
    for (const quality of [0.9, 0.75, 0.6]) {
      const blob = await new Promise<Blob | null>((done) => canvas.toBlob(done, 'image/jpeg', quality));
      if (!blob) throw new Error('The browser could not make the picture');
      if (blob.size <= SHOT_BYTES) return { id: crypto.randomUUID(), blob, url: URL.createObjectURL(blob), width: canvas.width, height: canvas.height };
    }
    side = Math.round(side * 0.75);
  }
}

export async function shotFromFile(file: Blob): Promise<Shot> {
  const picture = await createImageBitmap(file);
  try {
    return await toShot(picture, picture.width, picture.height);
  } finally {
    picture.close();
  }
}

export const toSend = (shots: Shot[]): Promise<NewShot[]> =>
  Promise.all(shots.map(async (s) => ({ mime: s.blob.type, width: s.width, height: s.height, data: toBase64(new Uint8Array(await s.blob.arrayBuffer())) })));
