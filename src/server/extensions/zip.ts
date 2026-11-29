import fs from 'fs';
import path from 'path';
import zlib from 'zlib';

// Minimal .zip reader for extension release assets.
// ponytail: stored + deflate entries only (what zip tools emit by default); ZIP64,
// encryption and symlinks are rejected rather than supported.

export class ZipError extends Error {}

export const MAX_UNPACKED_BYTES = 50 * 1024 * 1024;
const MAX_ENTRIES = 10_000;

const SIG_EOCD = 0x06054b50;
const SIG_CENTRAL = 0x02014b50;
const SIG_LOCAL = 0x04034b50;

function findEocd(buf: Buffer): number {
  // The EOCD record is 22 bytes plus an optional comment of up to 65535 bytes.
  const stop = Math.max(0, buf.length - 22 - 0xffff);
  for (let i = buf.length - 22; i >= stop; i--) {
    if (buf.readUInt32LE(i) === SIG_EOCD) return i;
  }
  throw new ZipError('not a zip file');
}

/** Entry path relative to the archive root; throws when it would escape the target. */
function safeName(name: string): string | null {
  const p = name.replace(/\\/g, '/');
  if (p.startsWith('/') || /^[a-zA-Z]:/.test(p) || p.split('/').some((s) => s === '..')) {
    throw new ZipError(`unsafe path in archive: ${name}`);
  }
  const trimmed = p.replace(/\/+$/, '');
  return trimmed && trimmed !== '.' ? trimmed : null;
}

/** Extracts `zip` into `dest` (created if missing). */
export function extractZip(zip: Buffer, dest: string, opts: { maxBytes?: number } = {}): void {
  const max = opts.maxBytes ?? MAX_UNPACKED_BYTES;
  const eocd = findEocd(zip);
  const count = zip.readUInt16LE(eocd + 10);
  const cdOffset = zip.readUInt32LE(eocd + 16);
  if (count === 0xffff || cdOffset === 0xffffffff) throw new ZipError('ZIP64 archives are not supported');
  if (count > MAX_ENTRIES) throw new ZipError(`too many entries (${count})`);
  fs.mkdirSync(dest, { recursive: true });

  let p = cdOffset;
  let total = 0;
  for (let n = 0; n < count; n++) {
    if (zip.readUInt32LE(p) !== SIG_CENTRAL) throw new ZipError('corrupt central directory');
    const flags = zip.readUInt16LE(p + 8);
    const method = zip.readUInt16LE(p + 10);
    const compSize = zip.readUInt32LE(p + 20);
    const size = zip.readUInt32LE(p + 24);
    const nameLen = zip.readUInt16LE(p + 28);
    const extraLen = zip.readUInt16LE(p + 30);
    const commentLen = zip.readUInt16LE(p + 32);
    const externalAttrs = zip.readUInt32LE(p + 38);
    const localOffset = zip.readUInt32LE(p + 42);
    const name = zip.subarray(p + 46, p + 46 + nameLen).toString('utf8');
    p += 46 + nameLen + extraLen + commentLen;

    if (flags & 0x1) throw new ZipError(`encrypted entry: ${name}`);
    if (((externalAttrs >>> 16) & 0xf000) === 0xa000) throw new ZipError(`symbolic link not allowed: ${name}`);
    const rel = safeName(name);
    if (rel === null) continue;
    const target = path.join(dest, ...rel.split('/'));
    if (name.endsWith('/')) { fs.mkdirSync(target, { recursive: true }); continue; }

    total += size;
    if (total > max) throw new ZipError(`archive is larger than ${Math.round(max / 1024 / 1024)} MB unpacked`);
    if (zip.readUInt32LE(localOffset) !== SIG_LOCAL) throw new ZipError(`corrupt entry: ${name}`);
    const dataStart = localOffset + 30 + zip.readUInt16LE(localOffset + 26) + zip.readUInt16LE(localOffset + 28);
    const raw = zip.subarray(dataStart, dataStart + compSize);
    let data: Buffer;
    if (method === 0) data = raw;
    else if (method === 8) data = zlib.inflateRawSync(raw, { maxOutputLength: size + 1 });
    else throw new ZipError(`unsupported compression method ${method}: ${name}`);
    if (data.length !== size) throw new ZipError(`size mismatch: ${name}`);

    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, data);
  }
}
