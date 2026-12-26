// Provides the HTTP transport that the S3 and Permafrost clients share. It reads each response into one buffer within a
// size limit, and tests replace it with their own.

import http from 'node:http';
import https from 'node:https';
import { pace, pieceSize, uploadsLimited } from './pace.js';

export interface HTTPResponse {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
}

// Sends one HTTP request and reads at most `limit` bytes of response.
export type Transport = (
  url: URL,
  method: string,
  headers: Record<string, string>,
  body: Buffer | undefined,
  limit: number,
  signal?: AbortSignal,
) => Promise<HTTPResponse>;

// Implements the real transport. The 5-minute timeout fires when the socket sits idle that long.
export const request: Transport = (url, method, headers, body, limit, signal) =>
  new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const client = url.protocol === 'https:' ? https : http;
    const req = client.request(url, { method, headers, signal, timeout: 5 * 60e3 }, async response => {
      try {
        const rawLength = response.headers['content-length'];
        const size = rawLength === undefined ? -1 : Number(rawLength);
        const bytes = await readBounded(response, limit, size);
        resolve({ status: response.statusCode ?? 0, headers: response.headers, body: bytes });
      } catch (error) {
        response.destroy();
        reject(error);
      }
    });
    req.on('timeout', () => req.destroy(new Error('request timed out')));
    req.on('error', reject);
    if (body && uploadsLimited()) sendPaced(req, body, signal).catch(error => req.destroy(error));
    else req.end(body);
  });

// Sends a body in small pieces at the speed `upload.limit` allows.
async function sendPaced(req: http.ClientRequest, body: Buffer, signal?: AbortSignal): Promise<void> {
  for (let at = 0; at < body.length && !req.destroyed; at += pieceSize) {
    const piece = body.subarray(at, at + pieceSize);
    await pace(piece.length, signal);
    if (!req.destroyed) req.write(piece);
  }
  if (!req.destroyed) req.end();
}

// Reads a body into one buffer, enforcing `limit` and, when `size` is known, the exact length. It allocates a known
// size once up front. Errors about the size start with "storage response", which clients never retry because the same
// oversized answer would only download again.
export async function readBounded(source: AsyncIterable<Uint8Array>, limit: number, size = -1): Promise<Buffer> {
  if (limit < 0 || size > limit || !Number.isSafeInteger(size)) throw new Error('storage response exceeds size limit');
  const pieces: Buffer[] = [];
  let total = 0;
  let empty = 0;
  const result = size >= 0 ? Buffer.allocUnsafe(size) : undefined;
  for await (const bytes of source) {
    // Stops after 100 empty reads in a row instead of spinning.
    if (!bytes.length) {
      if (++empty === 100) throw new Error('multiple Read calls return no data or error');
      continue;
    }
    empty = 0;
    total += bytes.length;
    if (total > limit) throw new Error('storage response exceeds size limit');
    if (size >= 0 && total > size) throw new Error("storage response length doesn't match");
    if (result) result.set(bytes, total - bytes.length);
    else pieces.push(Buffer.from(bytes));
  }
  if (size >= 0 && total !== size) throw new Error('unexpected EOF');
  return result ?? Buffer.concat(pieces, total);
}

// Checks whether an error is one of `readBounded`'s size errors.
export const oversized = (error: unknown): boolean =>
  error instanceof Error && error.message.startsWith('storage response');
