/**
 * A zip file of `files`, as they are (stored, not compressed: photos are compressed already), to download several
 * at once. Names are UTF-8. Each file and the whole stay under 4 GB.
 */

const TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

/** The zip format's checksum. */
export function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

export interface ZipEntry {
  name: string;
  bytes: Uint8Array;
  /** When it was made, as the archive shows it; now if not given. */
  date?: Date;
}

/** A date as the zip format keeps it: to two seconds, in local time, from 1980. */
function dosTime(d: Date): { time: number; date: number } {
  const year = Math.min(Math.max(d.getFullYear(), 1980), 2107);
  return {
    time: (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1),
    date: ((year - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate(),
  };
}

/** The zip's bytes, in pieces to make a Blob of without copying the files again. */
export function zip(files: readonly ZipEntry[]): Uint8Array[] {
  if (files.length > 0xffff) {
    throw new RangeError('ZIP archive cannot contain more than 65,535 files.');
  }
  const encoder = new TextEncoder();
  const parts: Uint8Array[] = [];
  const central: Uint8Array[] = [];
  let offset = 0;
  for (const file of files) {
    const name = encoder.encode(file.name);
    if (name.length > 0xffff) {
      throw new RangeError('ZIP entry name exceeds 65,535 bytes.');
    }
    const crc = crc32(file.bytes);
    const size = file.bytes.length;
    if (size > 0xffffffff) {
      throw new RangeError('ZIP entry exceeds 4 GiB limit.');
    }
    if (offset > 0xffffffff || offset + 30 + name.length + size > 0xffffffff) {
      throw new RangeError('ZIP archive exceeds 4 GiB limit.');
    }
    const { time, date } = dosTime(file.date ?? new Date());
    // Version 2.0, names in UTF-8 (bit 11), stored.
    const local = new Uint8Array(30 + name.length);
    const l = new DataView(local.buffer);
    l.setUint32(0, 0x04034b50, true);
    l.setUint16(4, 20, true);
    l.setUint16(6, 0x0800, true);
    l.setUint16(8, 0, true);
    l.setUint16(10, time, true);
    l.setUint16(12, date, true);
    l.setUint32(14, crc, true);
    l.setUint32(18, size, true);
    l.setUint32(22, size, true);
    l.setUint16(26, name.length, true);
    l.setUint16(28, 0, true);
    local.set(name, 30);

    const entry = new Uint8Array(46 + name.length);
    const c = new DataView(entry.buffer);
    c.setUint32(0, 0x02014b50, true);
    c.setUint16(4, 20, true);
    c.setUint16(6, 20, true);
    c.setUint16(8, 0x0800, true);
    c.setUint16(10, 0, true);
    c.setUint16(12, time, true);
    c.setUint16(14, date, true);
    c.setUint32(16, crc, true);
    c.setUint32(20, size, true);
    c.setUint32(24, size, true);
    c.setUint16(28, name.length, true);
    // Extra, comment, disk, internal and external attributes: none.
    c.setUint32(42, offset, true);
    entry.set(name, 46);

    parts.push(local, file.bytes);
    central.push(entry);
    offset += local.length + size;
  }
  const centralSize = central.reduce((n, e) => n + e.length, 0);
  if (centralSize > 0xffffffff) {
    throw new RangeError('ZIP central directory exceeds 4 GiB limit.');
  }
  const end = new Uint8Array(22);
  const e = new DataView(end.buffer);
  e.setUint32(0, 0x06054b50, true);
  e.setUint16(8, files.length, true);
  e.setUint16(10, files.length, true);
  e.setUint32(12, centralSize, true);
  e.setUint32(16, offset, true);
  return [...parts, ...central, end];
}
