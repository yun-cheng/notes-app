/**
 * Plays animated stickers (since 2026-12-10), in a chunk of its own loaded the first time one shows. Lottie's light
 * canvas player: it has no expressions, the part of Lottie that runs code an animation carries, so a sticker can only
 * ever draw (Telegram's own format allows none either).
 */
import lottie, { type AnimationConfigWithData } from 'lottie-web/build/player/lottie_light_canvas';

/** Plays `json` in `container`, looped, filling it; `onShown` once its first frame is drawn. */
export function playSticker(container: HTMLElement, json: string, onShown: () => void): () => void {
  const anim = lottie.loadAnimation<'canvas'>({
    container,
    renderer: 'canvas',
    loop: true,
    autoplay: true,
    animationData: JSON.parse(json),
    rendererSettings: { clearCanvas: true, preserveAspectRatio: 'xMidYMid meet' },
  });
  anim.addEventListener('DOMLoaded', onShown);
  return () => anim.destroy();
}

const empty = (ctx: CanvasRenderingContext2D, edge: number) => {
  const { data } = ctx.getImageData(0, 0, edge, edge);
  for (let i = 3; i < data.length; i += 16) if (data[i]) return false;
  return true;
};

/**
 * A still of the sticker, `edge` pixels square, for wherever it doesn't play: its first frame, or its middle one if
 * it starts empty (one that appears as it plays). Null if it can't be drawn.
 */
export async function stickerStill(json: string, edge = 512): Promise<Blob | null> {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = edge;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  // Drawn into a canvas of its own, off the page: with no container, the player draws into the context given.
  const config: Omit<AnimationConfigWithData<'canvas'>, 'container'> = {
    renderer: 'canvas',
    loop: false,
    autoplay: false,
    animationData: JSON.parse(json),
    rendererSettings: { context: ctx, clearCanvas: true, preserveAspectRatio: 'xMidYMid meet', dpr: 1 },
  };
  const anim = lottie.loadAnimation(config as AnimationConfigWithData<'canvas'>);
  try {
    await new Promise<void>((done, fail) => {
      if (anim.isLoaded) return done();
      anim.addEventListener('DOMLoaded', () => done());
      anim.addEventListener('data_failed', () => fail(new Error('Sticker not drawn')));
      setTimeout(() => fail(new Error('Sticker not drawn')), 5000);
    });
    anim.resize(edge, edge);
    anim.goToAndStop(0, true);
    if (empty(ctx, edge)) anim.goToAndStop(Math.floor(anim.totalFrames / 2), true);
    if (empty(ctx, edge)) return null;
    return await new Promise<Blob | null>((done) => canvas.toBlob(done, 'image/webp', 0.9));
  } finally {
    anim.destroy();
  }
}
