/** A file in a zip: where it's kept, and how. */
export interface ZipEntry {
  path: string;
  size: number;
  /** Its bytes, read and unpacked only now. One kept as it is (stored) is a slice of the zip, so nothing's copied. */
  open(maxBytes?: number): Promise<Blob>;
}

const MAX_CD_SIZE = 64 * 1024 * 1024;
const MAX_ZIP_ENTRIES = 100_000;
const DEFAULT_MAX_ENTRY_BYTES = 256 * 1024 * 1024;

const view = async (blob: Blob) => new DataView(await blob.arrayBuffer());
/** A 64-bit number of the zip's, as far as a file's size goes. */
const u64 = (v: DataView, at: number) => v.getUint32(at, true) + v.getUint32(at + 4, true) * 2 ** 32;

function isSafeZipPath(path: string): boolean {
  if (!path || path.includes('\0')) return false;
  if (path.startsWith('/') || path.startsWith('\\') || /^[A-Za-z]:/.test(path)) return false;
  return !path.split(/[/\\]/).some((seg) => seg === '..');
}

function inflateBounded(raw: Blob, maxBytes: number): Promise<Blob> {
  let total = 0;
  const limiter = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      total += chunk.byteLength;
      if (total > maxBytes) {
        controller.error(new Error('A file in that ZIP is larger than the allowed size limit.'));
        return;
      }
      controller.enqueue(chunk);
    },
  });
  return new Response(raw.stream().pipeThrough(new DecompressionStream('deflate-raw')).pipeThrough(limiter)).blob();
}

/**
 * What's in a zip of any size (since 2026-12-08; a Google Takeout's are 2 GB and up), from the list at its end: only
 * that's read, and each file as it's opened, so nothing's unpacked whole in memory.
 */
export async function readZip(zip: Blob): Promise<ZipEntry[]> {
  const tailAt = Math.max(0, zip.size - 65_557);
  const tail = await view(zip.slice(tailAt));
  let end = tail.byteLength - 22;
  while (end >= 0 && tail.getUint32(end, true) !== 0x06054b50) end--;
  if (end < 0) throw new Error('That ZIP couldn’t be read. It may not have finished downloading.');
  let count = tail.getUint16(end + 10, true);
  let size = tail.getUint32(end + 12, true);
  let at = tail.getUint32(end + 16, true);
  // Over 4 GB, or 65,535 files, the real numbers are in a longer record before it.
  if (end >= 20 && tail.getUint32(end - 20, true) === 0x07064b50) {
    const eocd64At = u64(tail, end - 12);
    if (!Number.isSafeInteger(eocd64At) || eocd64At < 0 || eocd64At + 56 > zip.size) {
      throw new Error('That ZIP couldn’t be read. Its ZIP64 header is damaged.');
    }
    const big = await view(zip.slice(eocd64At, eocd64At + 56));
    if (big.byteLength !== 56 || big.getUint32(0, true) !== 0x06064b50) {
      throw new Error('That ZIP couldn’t be read. Its ZIP64 header is damaged.');
    }
    count = u64(big, 32);
    size = u64(big, 40);
    at = u64(big, 48);
  }
  if (!Number.isSafeInteger(count) || !Number.isSafeInteger(size) || !Number.isSafeInteger(at) || at < 0 || size < 0 || at + size > zip.size) {
    throw new Error('That ZIP couldn’t be read. Its directory is damaged.');
  }
  if (size > MAX_CD_SIZE || count > MAX_ZIP_ENTRIES) {
    throw new Error('That ZIP has too many entries to read safely.');
  }
  const list = await view(zip.slice(at, at + size));
  const entries: ZipEntry[] = [];
  const decoder = new TextDecoder();
  let p = 0;
  for (let i = 0; i < count && p + 46 <= list.byteLength && list.getUint32(p, true) === 0x02014b50; i++) {
    const flags = list.getUint16(p + 8, true);
    const method = list.getUint16(p + 10, true);
    let packed = list.getUint32(p + 20, true);
    let full = list.getUint32(p + 24, true);
    const nameLength = list.getUint16(p + 28, true);
    const extraLength = list.getUint16(p + 30, true);
    const commentLength = list.getUint16(p + 32, true);
    let local = list.getUint32(p + 42, true);
    const nameStart = p + 46;
    const extraStart = nameStart + nameLength;
    const extraEnd = extraStart + extraLength;
    const nextEntry = extraEnd + commentLength;
    if (nextEntry > list.byteLength) break;
    const path = decoder.decode(new Uint8Array(list.buffer, list.byteOffset + nameStart, nameLength));
    for (let x = extraStart; x + 4 <= extraEnd; ) {
      const headerId = list.getUint16(x, true);
      const dataSize = list.getUint16(x + 2, true);
      if (x + 4 + dataSize > extraEnd) break;
      if (headerId === 1) {
        let q = x + 4;
        const fieldEnd = q + dataSize;
        if (full === 0xffffffff && q + 8 <= fieldEnd) (full = u64(list, q)), (q += 8);
        if (packed === 0xffffffff && q + 8 <= fieldEnd) (packed = u64(list, q)), (q += 8);
        if (local === 0xffffffff && q + 8 <= fieldEnd) local = u64(list, q);
      }
      x += 4 + dataSize;
    }
    p = nextEntry;
    // Skip encrypted entries, unsupported compression methods, and unsafe paths.
    if ((flags & 1) !== 0 || (method !== 0 && method !== 8)) continue;
    if (!isSafeZipPath(path)) continue;
    if (!Number.isSafeInteger(packed) || !Number.isSafeInteger(full) || !Number.isSafeInteger(local) || local < 0 || local + 30 > zip.size) {
      continue;
    }
    const entryLocal = local;
    const entryPacked = packed;
    const entryMethod = method;
    entries.push({
      path,
      size: full,
      open: async (maxBytes = DEFAULT_MAX_ENTRY_BYTES) => {
        const cap = Number.isFinite(maxBytes) && maxBytes >= 0 ? maxBytes : DEFAULT_MAX_ENTRY_BYTES;
        const head = await view(zip.slice(entryLocal, entryLocal + 30));
        if (head.byteLength !== 30 || head.getUint32(0, true) !== 0x04034b50) {
          throw new Error('A file header in that ZIP is damaged.');
        }
        const from = entryLocal + 30 + head.getUint16(26, true) + head.getUint16(28, true);
        if (!Number.isSafeInteger(from) || from + entryPacked > zip.size) {
          throw new Error('A file in that ZIP is truncated.');
        }
        const bytes = zip.slice(from, from + entryPacked);
        if (entryMethod === 0) {
          if (entryPacked > cap) throw new Error('A file in that ZIP is larger than the allowed size limit.');
          return bytes;
        }
        return inflateBounded(bytes, cap);
      },
    });
  }
  return entries;
}
