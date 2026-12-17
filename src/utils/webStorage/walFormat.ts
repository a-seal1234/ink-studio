/**
 * TASK-209 — canonical INKW WAL frame format.
 *
 * Moved verbatim from `src/services/recoveryService.ts` (which now re-exports
 * these names) so the web OPFS storage stack and the native recovery service
 * share ONE definition of the binary framing — the on-disk format is unchanged:
 *
 *   [Magic: 4 bytes 'INKW'][EntryType: 1 byte][PayloadLength: 4 bytes u32 LE]
 *   [CRC32: 4 bytes u32 LE][Payload]
 *
 * Pure byte functions — no DOM/Tauri imports, safe inside the storage worker
 * bundle and in Node unit tests.
 */

export const WAL_MAGIC_BYTES = new Uint8Array([0x49, 0x4e, 0x4b, 0x57]); // 'INKW'
export const WAL_ENTRY_STROKE_TILE_DELTA = 1;
export const WAL_ENTRY_VECTOR_STROKE = 2;
export const WAL_ENTRY_LAYER_MUTATION = 3;

// IEEE 802.3 standard CRC-32 lookup table
const CRC32_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let k = 0; k < 8; k++) {
    c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  CRC32_TABLE[i] = c >>> 0;
}

/**
 * Computes standard IEEE 802.3 CRC32 checksum for arbitrary byte arrays.
 */
export function computeCrc32(data: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < data.length; i++) {
    crc = CRC32_TABLE[(crc ^ data[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

export interface WalFrame {
  entryType: number;
  payload: Uint8Array;
}

/**
 * Packs a WAL entry into atomic framing header:
 * [Magic: 4 bytes (0x494E4B57 "INKW")][EntryType: 1 byte][PayloadLength: 4 bytes (u32 LE)][CRC32: 4 bytes][Payload]
 */
export function formatWalFrame(entryType: number, payload: Uint8Array): Uint8Array {
  const frame = new Uint8Array(13 + payload.length);
  const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);

  frame[0] = 0x49; // 'I'
  frame[1] = 0x4e; // 'N'
  frame[2] = 0x4b; // 'K'
  frame[3] = 0x57; // 'W'

  frame[4] = entryType;
  view.setUint32(5, payload.length, true);

  const crc = computeCrc32(payload);
  view.setUint32(9, crc, true);

  frame.set(payload, 13);
  return frame;
}

/**
 * Parses all valid binary chunks from a WAL stream, safely discarding incomplete or corrupted trailing bytes.
 */
export function parseWalFrames(buffer: Uint8Array): {
  validFrames: WalFrame[];
  corruptedTail: boolean;
} {
  const validFrames: WalFrame[] = [];
  let offset = 0;
  const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);

  while (offset + 13 <= buffer.length) {
    if (
      buffer[offset] !== 0x49 ||
      buffer[offset + 1] !== 0x4e ||
      buffer[offset + 2] !== 0x4b ||
      buffer[offset + 3] !== 0x57
    ) {
      return { validFrames, corruptedTail: true };
    }

    const entryType = buffer[offset + 4];
    const payloadLen = view.getUint32(offset + 5, true);
    const expectedCrc = view.getUint32(offset + 9, true);

    if (offset + 13 + payloadLen > buffer.length) {
      // Incomplete trailing chunk from sudden crash mid-write
      return { validFrames, corruptedTail: true };
    }

    const payload = buffer.subarray(offset + 13, offset + 13 + payloadLen);
    const actualCrc = computeCrc32(payload);
    if (actualCrc !== expectedCrc) {
      // CRC32 mismatch from corrupted tail
      return { validFrames, corruptedTail: true };
    }

    validFrames.push({ entryType, payload: new Uint8Array(payload) });
    offset += 13 + payloadLen;
  }

  const hasRemainingBytes = offset < buffer.length;
  return { validFrames, corruptedTail: hasRemainingBytes };
}
