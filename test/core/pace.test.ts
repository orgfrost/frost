// Tests that `upload.limit` holds uploads to its speed, alone and side by side, and leaves the bytes alone.

import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import { request } from '../../src/core/http.js';
import { limitUploads, pace } from '../../src/core/pace.js';
import { random } from '../support.js';

test('uploads share the limit and arrive whole', async t => {
  const bodies: Buffer[] = [];
  const server = http.createServer(async (req, res) => {
    const parts: Buffer[] = [];
    try {
      for await (const part of req) parts.push(part as Buffer);
    } catch {
      return; // The client gave up partway.
    }
    bodies.push(Buffer.concat(parts));
    res.end();
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    limitUploads(0);
    server.closeAllConnections();
    server.close();
  });
  const url = new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`);
  const put = (body: Buffer, signal?: AbortSignal) =>
    request(url, 'PUT', { 'content-length': String(body.length) }, body, 1000, signal);

  // Two uploads of 250 kB at 8 megabits, a megabyte, per second take half a second between them.
  limitUploads(8);
  const data = random(250_000);
  let start = performance.now();
  await Promise.all([put(data), put(data)]);
  const took = performance.now() - start;
  assert.ok(took > 400 && took < 2000, String(took));
  assert.ok(bodies.every(body => body.equals(data)));

  await assert.rejects(put(random(4_000_000), AbortSignal.timeout(50)));
  limitUploads(0);
  start = performance.now();
  await pace(1 << 30);
  await put(data);
  assert.ok(performance.now() - start < 300);
});
