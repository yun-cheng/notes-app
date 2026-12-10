/**
 * An animated sticker's file as its animation (since 2026-12-10): Telegram's `.tgs` is a Lottie animation, gzipped.
 * Read with a cap on its size once unzipped, so a file made to grow huge as it's unzipped stops early, and checked to
 * be an animation, not just any JSON.
 */

/** Telegram keeps a sticker's file under 64 KB; once unzipped one is rarely more than a few hundred. */
export const MOST_STICKER_BYTES = 4 * 1024 * 1024;

const isGzip = (head: Uint8Array) => head.length >= 2 && head[0] === 0x1f && head[1] === 0x8b;

async function unzipped(file: Blob, most: number): Promise<Uint8Array | null> {
  const stream = file.stream().pipeThrough(new DecompressionStream('gzip'));
  const reader = stream.getReader();
  const parts: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > most) {
      await reader.cancel();
      return null;
    }
    parts.push(value);
  }
  const out = new Uint8Array(size);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.byteLength;
  }
  return out;
}

/** The animation's JSON, as text, or null for a file that isn't one (or is too big once unzipped). */
export async function readSticker(file: Blob, most = MOST_STICKER_BYTES): Promise<string | null> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  const plain = isGzip(bytes) ? await unzipped(file, most).catch(() => null) : bytes.byteLength <= most ? bytes : null;
  if (!plain) return null;
  const text = new TextDecoder().decode(plain);
  try {
    const data: unknown = JSON.parse(text);
    if (!data || typeof data !== 'object') return null;
    const { w, h, fr, ip, op, layers } = data as Record<string, unknown>;
    const nums = [w, h, fr, ip, op].every((n) => typeof n === 'number' && Number.isFinite(n));
    return nums && Array.isArray(layers) && (w as number) > 0 && (h as number) > 0 && (op as number) > (ip as number) ? text : null;
  } catch {
    return null;
  }
}
