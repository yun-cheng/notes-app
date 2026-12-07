/** A file in a zip: where it's kept, and how. */
export interface ZipEntry {
  path: string;
  size: number;
  /** Its bytes, read and unpacked only now. One kept as it is (stored) is a slice of the zip, so nothing's copied. */
  open(): Promise<Blob>;
}

const view = async (blob: Blob) => new DataView(await blob.arrayBuffer());
/** A 64-bit number of the zip's, as far as a file's size goes. */
const u64 = (v: DataView, at: number) => v.getUint32(at, true) + v.getUint32(at + 4, true) * 2 ** 32;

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
    const big = await view(zip.slice(u64(tail, end - 12), u64(tail, end - 12) + 56));
    count = u64(big, 32);
    size = u64(big, 40);
    at = u64(big, 48);
  }
  const list = await view(zip.slice(at, at + size));
  const entries: ZipEntry[] = [];
  let p = 0;
  for (let i = 0; i < count && p + 46 <= list.byteLength && list.getUint32(p, true) === 0x02014b50; i++) {
    const method = list.getUint16(p + 10, true);
    let packed = list.getUint32(p + 20, true);
    let full = list.getUint32(p + 24, true);
    const nameLength = list.getUint16(p + 28, true);
    const extraLength = list.getUint16(p + 30, true);
    let local = list.getUint32(p + 42, true);
    const path = new TextDecoder().decode(new Uint8Array(list.buffer, p + 46, nameLength));
    for (let x = p + 46 + nameLength; x + 4 <= p + 46 + nameLength + extraLength; x += 4 + list.getUint16(x + 2, true)) {
      if (list.getUint16(x, true) !== 1) continue;
      let q = x + 4;
      if (full === 0xffffffff) (full = u64(list, q)), (q += 8);
      if (packed === 0xffffffff) (packed = u64(list, q)), (q += 8);
      if (local === 0xffffffff) local = u64(list, q);
    }
    p += 46 + nameLength + extraLength + list.getUint16(p + 32, true);
    if (method !== 0 && method !== 8) continue;
    entries.push({
      path,
      size: full,
      open: async () => {
        const head = await view(zip.slice(local, local + 30));
        const from = local + 30 + head.getUint16(26, true) + head.getUint16(28, true);
        const bytes = zip.slice(from, from + packed);
        return method === 0 ? bytes : new Response(bytes.stream().pipeThrough(new DecompressionStream('deflate-raw'))).blob();
      },
    });
  }
  return entries;
}
