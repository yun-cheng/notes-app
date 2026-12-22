import { encodeDescriptor, type FaceBox } from '../domain/photoPeople';

export interface RawDetectedFace {
  box: FaceBox;
  descriptor: string;
  avatar: string;
}

const MODEL_URI = '/models/face';
const MAX_DETECT_EDGE = 1024;
const AVATAR_SIZE = 96;

type FaceApiModule = typeof import('@vladmandic/face-api');

let loadedModule: Promise<FaceApiModule> | null = null;

/**
 * Lazily imports `@vladmandic/face-api` and loads the self-hosted detection, landmark, and 128-dim recognition
 * models from `/models/face` once per session. Never runs until the user starts a People scan.
 */
async function ensureModels(): Promise<FaceApiModule> {
  if (!loadedModule) {
    loadedModule = (async () => {
      const faceapi = await import('@vladmandic/face-api');
      await Promise.all([
        faceapi.nets.ssdMobilenetv1.loadFromUri(MODEL_URI),
        faceapi.nets.faceLandmark68TinyNet.loadFromUri(MODEL_URI),
        faceapi.nets.faceRecognitionNet.loadFromUri(MODEL_URI),
      ]);
      return faceapi;
    })().catch((err) => {
      loadedModule = null;
      throw err;
    });
  }
  return loadedModule;
}

/** Crops a generously padded square 96x96 JPEG avatar centered on a detected face box. */
function cropFaceAvatar(source: HTMLCanvasElement, box: { x: number; y: number; width: number; height: number }): string {
  const pad = Math.max(box.width, box.height) * 0.35;
  const side = Math.min(Math.min(source.width, source.height), Math.max(box.width, box.height) + pad * 2);
  const cx = box.x + box.width / 2;
  const cy = box.y + box.height / 2;
  const sx = Math.max(0, Math.min(source.width - side, cx - side / 2));
  const sy = Math.max(0, Math.min(source.height - side, cy - side / 2));
  const sw = Math.max(1, Math.min(side, source.width - sx));
  const sh = Math.max(1, Math.min(side, source.height - sy));

  const out = document.createElement('canvas');
  out.width = AVATAR_SIZE;
  out.height = AVATAR_SIZE;
  const ctx = out.getContext('2d');
  if (!ctx) return '';
  ctx.drawImage(source, sx, sy, sw, sh, 0, 0, AVATAR_SIZE, AVATAR_SIZE);
  return out.toDataURL('image/jpeg', 0.82);
}

/**
 * Runs 100% on-device face detection & 128-dim descriptor extraction on one image blob.
 * Works offline (once models are cached) and on encrypted spaces — nothing ever leaves the browser.
 */
export async function detectFacesInBlob(blob: Blob): Promise<RawDetectedFace[]> {
  if (typeof document === 'undefined' || typeof createImageBitmap !== 'function') return [];
  const faceapi = await ensureModels();
  let bmp: ImageBitmap;
  try {
    bmp = await createImageBitmap(blob);
  } catch {
    // Per-image decode error (corrupted/unsupported blob): skip this photo instead of aborting the whole scan.
    return [];
  }
  try {
    const long = Math.max(bmp.width, bmp.height);
    const scale = long > MAX_DETECT_EDGE ? MAX_DETECT_EDGE / long : 1;
    const width = Math.max(1, Math.round(bmp.width * scale));
    const height = Math.max(1, Math.round(bmp.height * scale));
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) return [];
    ctx.drawImage(bmp, 0, 0, width, height);

    const detections = await faceapi
      .detectAllFaces(canvas, new faceapi.SsdMobilenetv1Options({ minConfidence: 0.55 }))
      .withFaceLandmarks(true)
      .withFaceDescriptors();

    return detections
      .filter((d) => d.detection.box.width >= 20 && d.detection.box.height >= 20)
      .map((d) => {
        const b = d.detection.box;
        return {
          box: {
            x: Math.max(0, b.x / width),
            y: Math.max(0, b.y / height),
            w: Math.min(1, b.width / width),
            h: Math.min(1, b.height / height),
          },
          descriptor: encodeDescriptor(d.descriptor),
          avatar: cropFaceAvatar(canvas, b),
        };
      });
  } finally {
    bmp.close();
  }
}
