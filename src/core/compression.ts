// Provides byte-preserving compression shared by inline crypto and crypto workers.

import { constants, zstdCompressSync, zstdDecompressSync } from 'node:zlib';

export const maxPlaintextSize = 256 << 20;
const bufferSize = (size: number): number => Math.max(16384, Math.min((8 << 20) + 16384, size + 16384));

// Level 3 with up to 8 MiB of history, so a repeat anywhere in a chunk is found. Higher levels take several times as long
// for a few percent more.
const params = { [constants.ZSTD_c_compressionLevel]: 3, [constants.ZSTD_c_windowLog]: 23 };

// Returns the data itself when compression doesn't make it smaller. Even an empty zstd frame takes nine bytes.
export function compress(data: Buffer): Buffer {
  if (data.length <= 9) return data;
  const output = zstdCompressSync(data, { chunkSize: bufferSize(data.length), params });
  return output.length < data.length ? output : data;
}

// Reads the decompressed size from the first zstd frame when it records one. This value is a buffer hint. Concatenated
// frames can produce more output, so decompression also enforces its limit.
export function zstdContentSize(data: Buffer): number | undefined {
  if (data.length < 6 || data.readUInt32LE() !== 0xfd2fb528) return undefined;
  // The descriptor encodes the size width, single-segment flag and dictionary ID width.
  const descriptor = data[4];
  const single = (descriptor & 32) !== 0;
  const flag = descriptor >>> 6;
  const dict = [0, 1, 2, 4][descriptor & 3];
  const sizeBytes = flag === 0 ? (single ? 1 : 0) : [0, 2, 4, 8][flag];
  const offset = 5 + (single ? 0 : 1) + dict;
  if (!sizeBytes || offset + sizeBytes > data.length) return undefined;
  if (sizeBytes === 8) {
    const value = data.readBigUInt64LE(offset);
    return value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : undefined;
  }
  const value = data.readUIntLE(offset, sizeBytes);
  // A two-byte size is stored minus 256.
  return sizeBytes === 2 ? value + 256 : value;
}

// Known sizes avoid collecting small output blocks. Unknown sizes keep the default buffer.
export function decompress(data: Buffer): Buffer {
  const size = zstdContentSize(data);
  if (size !== undefined && size > maxPlaintextSize) throw new Error('decompressed data exceeds MaxPlaintextSize');
  return zstdDecompressSync(data, {
    chunkSize: size === undefined ? 16384 : bufferSize(size),
    maxOutputLength: maxPlaintextSize,
  });
}
