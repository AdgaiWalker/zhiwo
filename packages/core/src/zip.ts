import { closeSync, createReadStream, fstatSync, openSync, readSync } from 'node:fs';
import { Readable } from 'node:stream';
import { createInflateRaw } from 'node:zlib';

/**
 * Just enough ZIP to read an AI tool's data export without a dependency:
 * the central directory (ZIP64 included — exports with attachments get big),
 * and a streaming reader for one entry (stored or deflated).
 */

export interface ZipEntry {
  name: string;
  method: number;
  compressedSize: number;
  size: number;
  localHeaderOffset: number;
}

const EOCD = 0x06054b50;
const ZIP64_LOCATOR = 0x07064b50;
const ZIP64_EOCD = 0x06064b50;
const CENTRAL = 0x02014b50;
const LOCAL = 0x04034b50;

function read(fd: number, position: number, length: number): Buffer {
  const buf = Buffer.alloc(length);
  const n = readSync(fd, buf, 0, length, position);
  return buf.subarray(0, n);
}

const u64 = (b: Buffer, o: number) => Number(b.readBigUInt64LE(o));

export function listZip(path: string): ZipEntry[] {
  const fd = openSync(path, 'r');
  try {
    const size = fstatSync(fd).size;
    const tailLen = Math.min(size, 65_557);
    const tail = read(fd, size - tailLen, tailLen);
    let eocd = -1;
    for (let i = tail.length - 22; i >= 0; i -= 1) if (tail.readUInt32LE(i) === EOCD) { eocd = i; break; }
    if (eocd < 0) throw new Error('not a zip file (no end-of-central-directory record)');
    let count = tail.readUInt16LE(eocd + 10);
    let cdSize = tail.readUInt32LE(eocd + 12);
    let cdOffset = tail.readUInt32LE(eocd + 16);
    const loc = eocd - 20;
    if (loc >= 0 && tail.readUInt32LE(loc) === ZIP64_LOCATOR) {
      const z = read(fd, u64(tail, loc + 8), 56);
      if (z.readUInt32LE(0) === ZIP64_EOCD) {
        count = u64(z, 32);
        cdSize = u64(z, 40);
        cdOffset = u64(z, 48);
      }
    }
    const cd = read(fd, cdOffset, cdSize);
    const out: ZipEntry[] = [];
    let p = 0;
    for (let i = 0; i < count && p + 46 <= cd.length; i += 1) {
      if (cd.readUInt32LE(p) !== CENTRAL) throw new Error('corrupt zip central directory');
      const method = cd.readUInt16LE(p + 10);
      let compressedSize = cd.readUInt32LE(p + 20);
      let entrySize = cd.readUInt32LE(p + 24);
      const nameLen = cd.readUInt16LE(p + 28);
      const extraLen = cd.readUInt16LE(p + 30);
      const commentLen = cd.readUInt16LE(p + 32);
      let localHeaderOffset = cd.readUInt32LE(p + 42);
      const name = cd.subarray(p + 46, p + 46 + nameLen).toString('utf8');
      // ZIP64 extended information: present only for the fields that overflowed, in this order.
      let e = p + 46 + nameLen;
      const end = e + extraLen;
      while (e + 4 <= end) {
        const id = cd.readUInt16LE(e);
        const len = cd.readUInt16LE(e + 2);
        if (id === 0x0001) {
          let q = e + 4;
          if (entrySize === 0xffffffff) { entrySize = u64(cd, q); q += 8; }
          if (compressedSize === 0xffffffff) { compressedSize = u64(cd, q); q += 8; }
          if (localHeaderOffset === 0xffffffff) { localHeaderOffset = u64(cd, q); }
        }
        e += 4 + len;
      }
      out.push({ name, method, compressedSize, size: entrySize, localHeaderOffset });
      p += 46 + nameLen + extraLen + commentLen;
    }
    return out;
  } finally {
    closeSync(fd);
  }
}

/** The bytes of one entry, decompressed, as a stream. */
export function openZipEntry(path: string, entry: ZipEntry): Readable {
  const fd = openSync(path, 'r');
  let header: Buffer;
  try { header = read(fd, entry.localHeaderOffset, 30); } finally { closeSync(fd); }
  if (header.readUInt32LE(0) !== LOCAL) throw new Error(`corrupt zip entry ${entry.name}`);
  const start = entry.localHeaderOffset + 30 + header.readUInt16LE(26) + header.readUInt16LE(28);
  if (entry.compressedSize === 0) return Readable.from([]);
  const raw = createReadStream(path, { start, end: start + entry.compressedSize - 1 });
  if (entry.method === 0) return raw;
  if (entry.method !== 8) throw new Error(`unsupported zip compression method ${entry.method} for ${entry.name}`);
  return raw.pipe(createInflateRaw());
}

/**
 * Yield the elements of a top-level JSON array one at a time, from a byte
 * stream, without holding the whole document. Structural characters are
 * ASCII, so scanning UTF-8 bytes is safe.
 */
export async function* jsonArrayElements(stream: AsyncIterable<Buffer | string>): AsyncGenerator<unknown> {
  let depth = 0;
  let inString = false;
  let escaped = false;
  let parts: Buffer[] = [];
  for await (const chunk of stream) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
    let elementStart = depth >= 2 ? 0 : -1;
    for (let i = 0; i < buf.length; i += 1) {
      const c = buf[i]!;
      if (inString) {
        if (escaped) escaped = false;
        else if (c === 0x5c) escaped = true;
        else if (c === 0x22) inString = false;
        continue;
      }
      if (c === 0x22) { inString = true; continue; }
      if (c === 0x7b || c === 0x5b) { // { [
        depth += 1;
        if (depth === 2) elementStart = i;
      } else if (c === 0x7d || c === 0x5d) { // } ]
        depth -= 1;
        if (depth === 1 && elementStart >= 0) {
          parts.push(buf.subarray(elementStart, i + 1));
          yield JSON.parse(Buffer.concat(parts).toString('utf8'));
          parts = [];
          elementStart = -1;
        }
      }
    }
    if (depth >= 2 && elementStart >= 0) parts.push(buf.subarray(elementStart));
  }
}
