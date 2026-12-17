/**
 * TASK-209 — INKB bundle format tests: round-trip, corruption detection and
 * bounds safety (the raw backup escape hatch).
 */

import { describe, expect, it } from 'vitest';
import { BUNDLE_MAGIC, decodeBundle, encodeBundle } from '../bundleFormat';

function files(): Record<string, Uint8Array> {
  return {
    CURRENT: new TextEncoder().encode('{"manifest":"manifest-000001.json","seq":1}'),
    'manifest-000001.json': new TextEncoder().encode('{"format":"ink-v2"}'),
    'tiles/layer-1/0_0.bin': new Uint8Array(Array.from({ length: 300 }, (_, i) => i % 256)),
    'wal.bin': new Uint8Array([0x49, 0x4e, 0x4b, 0x57, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0xaa]),
  };
}

describe('INKB bundle format', () => {
  it('encodes and decodes a document bundle losslessly', () => {
    const input = files();
    const encoded = encodeBundle('doc-1', input);
    expect(String.fromCharCode(encoded[0], encoded[1], encoded[2], encoded[3])).toBe(BUNDLE_MAGIC);
    const decoded = decodeBundle(encoded);
    expect(decoded.docId).toBe('doc-1');
    expect(Object.keys(decoded.files).sort()).toEqual(Object.keys(input).sort());
    for (const [rel, bytes] of Object.entries(input)) {
      expect(decoded.files[rel]).toEqual(bytes);
    }
  });

  it('handles an empty file set', () => {
    const encoded = encodeBundle('doc-empty', {});
    const decoded = decodeBundle(encoded);
    expect(decoded.docId).toBe('doc-empty');
    expect(decoded.files).toEqual({});
  });

  it('rejects a flipped payload byte (per-file CRC)', () => {
    const encoded = encodeBundle('doc-1', files());
    encoded[encoded.length - 30] ^= 0xff; // inside the wal.bin payload region
    expect(() => decodeBundle(encoded)).toThrow(/CRC mismatch/);
  });

  it('rejects a flipped footer byte (total CRC)', () => {
    const encoded = encodeBundle('doc-1', files());
    encoded[encoded.length - 1] ^= 0xff;
    expect(() => decodeBundle(encoded)).toThrow(/total CRC mismatch/);
  });

  it('rejects bad magic, truncation and trailing bytes', () => {
    const encoded = encodeBundle('doc-1', files());
    const badMagic = encoded.slice();
    badMagic[0] = 0x58;
    expect(() => decodeBundle(badMagic)).toThrow(/magic/);

    expect(() => decodeBundle(encoded.subarray(0, encoded.byteLength - 30))).toThrow(
      /truncated|missing footer/i
    );

    const withTrailing = new Uint8Array(encoded.byteLength + 1);
    withTrailing.set(encoded);
    withTrailing[encoded.byteLength] = 0;
    expect(() => decodeBundle(withTrailing)).toThrow(/trailing bytes/);
  });

  it('rejects unsafe paths inside a bundle', () => {
    expect(() => encodeBundle('doc-1', { '../escape': new Uint8Array([1]) })).toThrow(
      /unsafe bundle path/
    );
  });

  it('decoded files never alias the input buffer', () => {
    const input = files();
    const encoded = encodeBundle('doc-1', input);
    const decoded = decodeBundle(encoded);
    // Mutating the decoded copy must not affect anything else.
    decoded.files['wal.bin'][0] = 0x00;
    expect(input['wal.bin'][0]).toBe(0x49);
  });
});
