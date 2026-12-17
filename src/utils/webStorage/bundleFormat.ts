/**
 * TASK-209 — raw document bundle format (INKB): the escape hatch so users are
 * not trapped if browser site data is cleared.
 *
 * A bundle is a single byte stream containing every file of one document
 * directory, with per-file CRC32 and a whole-stream CRC32:
 *
 *   magic    4 bytes  'INKB'
 *   version  u16 LE
 *   docIdLen u16 LE + docId (utf8)
 *   fileCount u32 LE
 *   per file: pathLen u16 LE + path (utf8) + len u32 LE + crc32 u32 LE + bytes
 *   footer   totalCrc32 u32 LE — CRC32 over everything after the magic
 */

import { WebStorageError, isSafeRelPath } from './types';
import { computeCrc32 } from './walFormat';

export const BUNDLE_MAGIC = 'INKB';
export const BUNDLE_VERSION = 1;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export interface DecodedBundle {
  docId: string;
  files: Record<string, Uint8Array>;
}

export function encodeBundle(docId: string, files: Record<string, Uint8Array>): Uint8Array {
  const entries = Object.entries(files);
  const docIdBytes = encoder.encode(docId);
  if (docIdBytes.byteLength > 0xffff) {
    throw new WebStorageError('INTERNAL', 'bundle docId too large');
  }

  // Pre-compute each entry's serialized size.
  const headerSize = 4 + 2 + 2 + docIdBytes.byteLength + 4; // magic+version+docId+count
  let footerSize = 4;
  let entriesSize = 0;
  const prepared: Array<{ pathBytes: Uint8Array; bytes: Uint8Array; crc: number }> = [];
  for (const [rel, bytes] of entries) {
    if (!isSafeRelPath(rel)) {
      throw new WebStorageError('CORRUPT', `unsafe bundle path: ${rel}`);
    }
    const pathBytes = encoder.encode(rel);
    if (pathBytes.byteLength > 0xffff || bytes.byteLength > 0xffffffff) {
      throw new WebStorageError('INTERNAL', `bundle entry too large: ${rel}`);
    }
    prepared.push({ pathBytes, bytes, crc: computeCrc32(bytes) });
    entriesSize += 2 + pathBytes.byteLength + 4 + 4 + bytes.byteLength;
  }

  const out = new Uint8Array(headerSize + entriesSize + footerSize);
  const view = new DataView(out.buffer);
  let offset = 0;

  // magic
  out[offset] = 0x49; // I
  out[offset + 1] = 0x4e; // N
  out[offset + 2] = 0x4b; // K
  out[offset + 3] = 0x42; // B
  offset += 4;
  view.setUint16(offset, BUNDLE_VERSION, true);
  offset += 2;
  view.setUint16(offset, docIdBytes.byteLength, true);
  offset += 2;
  out.set(docIdBytes, offset);
  offset += docIdBytes.byteLength;
  view.setUint32(offset, entries.length, true);
  offset += 4;

  const crcStart = offset; // footer CRC covers everything after the magic
  for (const entry of prepared) {
    view.setUint16(offset, entry.pathBytes.byteLength, true);
    offset += 2;
    out.set(entry.pathBytes, offset);
    offset += entry.pathBytes.byteLength;
    view.setUint32(offset, entry.bytes.byteLength, true);
    offset += 4;
    view.setUint32(offset, entry.crc, true);
    offset += 4;
    out.set(entry.bytes, offset);
    offset += entry.bytes.byteLength;
  }

  const totalCrc = computeCrc32(out.subarray(crcStart, offset));
  view.setUint32(offset, totalCrc, true);
  offset += 4;

  if (offset !== out.byteLength) {
    throw new WebStorageError('INTERNAL', 'bundle encoding size mismatch');
  }
  return out;
}

export function decodeBundle(bytes: Uint8Array): DecodedBundle {
  const fail = (message: string): never => {
    throw new WebStorageError('CORRUPT', message);
  };
  if (bytes.byteLength < 12) fail('bundle too small');
  if (
    bytes[0] !== 0x49 ||
    bytes[1] !== 0x4e ||
    bytes[2] !== 0x4b ||
    bytes[3] !== 0x42
  ) {
    fail('bundle magic mismatch (expected INKB)');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const version = view.getUint16(4, true);
  if (version !== BUNDLE_VERSION) fail(`unsupported bundle version ${version}`);

  let offset = 6;
  const docIdLen = view.getUint16(offset, true);
  offset += 2;
  if (offset + docIdLen + 4 > bytes.byteLength) fail('truncated docId');
  const docId = decoder.decode(bytes.subarray(offset, offset + docIdLen));
  offset += docIdLen;

  const fileCount = view.getUint32(offset, true);
  offset += 4;
  if (fileCount > 1_000_000) fail('implausible file count');

  const crcStart = offset;
  const files: Record<string, Uint8Array> = {};
  for (let i = 0; i < fileCount; i++) {
    if (offset + 10 > bytes.byteLength) fail('truncated entry header');
    const pathLen = view.getUint16(offset, true);
    offset += 2;
    if (offset + pathLen + 8 > bytes.byteLength) fail('truncated entry path');
    const rel = decoder.decode(bytes.subarray(offset, offset + pathLen));
    offset += pathLen;
    if (!isSafeRelPath(rel)) fail(`unsafe bundle path: ${rel}`);
    const len = view.getUint32(offset, true);
    offset += 4;
    const crc = view.getUint32(offset, true);
    offset += 4;
    if (offset + len > bytes.byteLength) fail('truncated entry bytes');
    const payload = bytes.subarray(offset, offset + len);
    if (computeCrc32(payload) !== crc) fail(`CRC mismatch in bundle entry "${rel}"`);
    files[rel] = new Uint8Array(payload); // copy — never alias the input buffer
    offset += len;
  }

  if (offset + 4 > bytes.byteLength) fail('missing footer CRC');
  const totalCrc = view.getUint32(offset, true);
  offset += 4;
  if (computeCrc32(bytes.subarray(crcStart, offset - 4)) !== totalCrc) {
    fail('bundle total CRC mismatch');
  }
  if (offset !== bytes.byteLength) fail('trailing bytes after bundle footer');

  return { docId, files };
}
