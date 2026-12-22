// Provides the client for Permafrost, the hosted storage service, following the API in docs/PERMAFROST.md. Objects live
// at `/v1/objects/<key>`, and every request carries the access key as a bearer token. This file also names the
// service's web pages, which setup, errors and the browser link to.

import http from 'node:http';
import { isIP } from 'node:net';
import { sleep } from './abort.js';
import { oversized, request, type HTTPResponse, type Transport } from './http.js';
import {
  attempts,
  DamagedObjectError,
  errExists,
  errNotFound,
  hash,
  retryDelay,
  validObjectKey,
  type Backend,
  type Usage,
} from './storage.js';

// Addresses

export const defaultPermafrostURL = 'https://permafrost.getfro.st';
export const defaultPermafrostHost = new URL(defaultPermafrostURL).host;

// Provides the URL where people get a key for the default server. Setup opens it, and the key is pasted back in.
export const permafrostKeyPage = 'https://getfro.st/perma';
export const permafrostAccountPage = permafrostKeyPage + '/portal';
// Provides the URL where people with an account get a new key, which stops the old one working.
export const permafrostRecoverPage = permafrostKeyPage + '/recover';
export const permafrostSupport = 'care@getfro.st';

// Identifies the host a `storage.permafrost.url` setting points at. Blank means the default server.
function permafrostHost(url: string): string {
  try {
    return url ? new URL(url).host : defaultPermafrostHost;
  } catch {
    return url;
  }
}

export const isDefaultPermafrost = (url: string) => permafrostHost(url) === defaultPermafrostHost;

// Names a Permafrost server for output. The default server is just Permafrost, and a custom one adds its host.
export function permafrostName(url: string): string {
  return isDefaultPermafrost(url) ? 'Permafrost' : `Permafrost (${permafrostHost(url)})`;
}

// Permafrost servers may use plain http only on these hosts.
function isLoopback(host: string): boolean {
  host = host.replace(/^\[|\]$/g, '');
  return (
    host === 'localhost' ||
    host === '::1' ||
    (isIP(host) === 4 && host.split('.')[0] === '127') ||
    /^::ffff:127\./i.test(host)
  );
}

// Errors

// Represents an error response from Permafrost. `detail` is the server's own message, when it sent one. A 401 gets a
// message of its own, since it means the access key was refused.
export class APIError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public detail = '',
  ) {
    super(
      status === 401
        ? 'the Permafrost access key was rejected' +
            (detail
              ? ': ' + detail + ' (run `frost init` to reconfigure storage)'
              : ' (it may be invalid or expired; run `frost init` to reconfigure storage)')
        : `permafrost: ${message} (${status} ${code})`,
    );
  }

  get unauthorized(): boolean {
    return this.status === 401;
  }
}

// Status 429 and 5xx responses other than 507 (account full) are worth another attempt. Everything else is a definite
// answer.
const retriable = (status: number) => status === 429 || (status >= 500 && status !== 507);

// Client

export class PermafrostBackend implements Backend {
  #base: URL;
  #token: string;

  // The server URL must use `https`, or `http` on a loopback host for local testing.
  constructor(
    base: string,
    token: string,
    private transport: Transport = request,
    private pause = sleep,
  ) {
    try {
      this.#base = new URL(base.replace(/\/$/, ''));
    } catch {
      throw new Error('permafrost: invalid url');
    }
    if (!this.#base.host || this.#base.username || this.#base.password || this.#base.search || this.#base.hash)
      throw new Error('permafrost: invalid url');
    if (this.#base.protocol !== 'https:' && !(this.#base.protocol === 'http:' && isLoopback(this.#base.hostname)))
      throw new Error('permafrost: url must use https');
    if (!token) throw new Error('permafrost: token is required');
    this.#token = token;
  }

  toString(): string {
    return permafrostName(this.#base.toString());
  }

  // Combines the server with a short hash of the token, so a different account is a different location without
  // recording the token itself.
  location(): string {
    return this.#base.toString().replace(/\/$/, '') + '#' + hash(this.#token).slice(0, 16);
  }

  // Returns the URL of an API path on this server, such as `/v1/usage`.
  #url(path: string): URL {
    return new URL(this.#base.toString().replace(/\/$/, '') + path);
  }

  #objectURL(key: string): URL {
    if (!validObjectKey(key)) throw new Error('permafrost: invalid object key');
    return this.#url('/v1/objects/' + key);
  }

  // Sends a request with up to four attempts. Transport errors and retriable statuses retry after 0.5, 1 and 2 seconds,
  // or after the server's `Retry-After`, up to a minute. Responses are capped at 16 MiB.
  async #do(
    method: string,
    url: URL,
    data?: Buffer,
    extra: Record<string, string> = {},
    signal?: AbortSignal,
  ): Promise<HTTPResponse> {
    let last: unknown;
    for (let attempt = 0; attempt < attempts; attempt++) {
      signal?.throwIfAborted();
      let wait = retryDelay(attempt);
      try {
        const headers = { authorization: 'Bearer ' + this.#token, 'user-agent': 'frost', ...extra };
        const response = await this.transport(url, method, headers, data, 16 << 20, signal);
        if (response.status >= 200 && response.status < 300) return response;

        // Uses the JSON error body when there is one.
        let code = 'unknown';
        let detail = '';
        try {
          const decoded = JSON.parse(response.body.toString());
          if (typeof decoded.error?.code === 'string') code = decoded.error.code;
          if (typeof decoded.error?.message === 'string') detail = decoded.error.message.slice(0, 1000);
        } catch {
          // Keeps the HTTP error when the body isn't JSON.
        }

        const message = detail || (http.STATUS_CODES[response.status] ?? 'unknown');
        const error = new APIError(response.status, code, message, detail);
        if (!retriable(response.status)) throw error;
        last = error;
        const retry = response.headers['retry-after'];
        if (typeof retry === 'string' && /^\d+$/.test(retry)) wait = Math.min(Number(retry), 60) * 1000;
      } catch (error) {
        // The `APIError` thrown above lands here too and is rethrown unless it can be retried. An oversized response
        // would only be downloaded again, so it isn't retried either.
        signal?.throwIfAborted();
        if (error instanceof APIError && !retriable(error.status)) throw error;
        if (oversized(error)) throw error;
        last = error;
      }
      if (attempt < attempts - 1) await this.pause(wait, signal);
    }
    throw last;
  }

  // `x-content-sha256` lets the server reject a damaged upload.
  async put(key: string, data: Buffer, signal?: AbortSignal): Promise<void> {
    await this.#do(
      'PUT',
      this.#objectURL(key),
      data,
      {
        'content-type': 'application/octet-stream',
        'content-length': String(data.length),
        'x-content-sha256': hash(data),
      },
      signal,
    );
  }

  // Sends a conditional create. 412 means the key already exists.
  async putNew(key: string, data: Buffer, signal?: AbortSignal): Promise<void> {
    try {
      await this.#do(
        'PUT',
        this.#objectURL(key),
        data,
        {
          'content-type': 'application/octet-stream',
          'content-length': String(data.length),
          'x-content-sha256': hash(data),
          'if-none-match': '*',
        },
        signal,
      );
    } catch (error) {
      if (error instanceof APIError && error.status === 412) throw errExists;
      throw error;
    }
  }

  // Checks the body against the server's `x-content-sha256` when it sends one.
  async #download(key: string, signal?: AbortSignal): Promise<Buffer> {
    let response: HTTPResponse;
    try {
      response = await this.#do('GET', this.#objectURL(key), undefined, {}, signal);
    } catch (error) {
      if (error instanceof APIError && error.status === 404) throw errNotFound;
      throw error;
    }
    const checksum = response.headers['x-content-sha256'];
    if (checksum && hash(response.body) !== checksum)
      throw new DamagedObjectError(`permafrost get ${key}: body doesn't match its checksum`);
    return response.body;
  }

  async get(key: string, signal?: AbortSignal): Promise<Buffer> {
    return this.#download(key, signal);
  }

  // The real transport already returns a fresh buffer. A test transport might keep its own, so it gets a copy.
  async getOwned(key: string, signal?: AbortSignal): Promise<Buffer> {
    const data = await this.#download(key, signal);
    return this.transport === request ? data : Buffer.from(data);
  }

  async delete(key: string, signal?: AbortSignal): Promise<void> {
    try {
      await this.#do('DELETE', this.#objectURL(key), undefined, {}, signal);
    } catch (error) {
      if (!(error instanceof APIError && error.status === 404)) throw error;
    }
  }

  // Pages through keys with a cursor. Every key must be valid and inside the prefix, and a repeated cursor stops a
  // server that would loop forever.
  async list(prefix: string, signal?: AbortSignal): Promise<string[]> {
    const result: string[] = [];
    const seen = new Set<string>();
    let cursor = '';
    do {
      const url = this.#url('/v1/objects');
      url.searchParams.set('prefix', prefix);
      if (cursor) url.searchParams.set('cursor', cursor);
      const response = await this.#do('GET', url, undefined, {}, signal);
      const page = JSON.parse(response.body.toString()) as { keys?: unknown; next_cursor?: unknown };
      if (
        !Array.isArray(page.keys) ||
        !page.keys.every(k => typeof k === 'string' && validObjectKey(k) && k.startsWith(prefix))
      )
        throw new Error('permafrost list: invalid keys');
      if (page.next_cursor !== undefined && typeof page.next_cursor !== 'string')
        throw new Error('permafrost list: invalid cursor');
      result.push(...page.keys);
      cursor = (page.next_cursor as string) ?? '';
      if (cursor && seen.has(cursor)) throw new Error('permafrost list: repeated cursor');
      seen.add(cursor);
    } while (cursor);
    return result;
  }

  // Reads `/v1/usage`. Sizes must be whole byte counts.
  async usage(signal?: AbortSignal): Promise<Usage> {
    const response = await this.#do('GET', this.#url('/v1/usage'), undefined, {}, signal);
    const body = JSON.parse(response.body.toString()) as Record<string, unknown>;
    const count = (value: unknown) => (Number.isSafeInteger(value) && (value as number) >= 0 ? (value as number) : -1);
    const used = count(body.used_bytes);
    const quota = count(body.quota_bytes);
    if (used < 0 || quota < 0) throw new Error('permafrost usage: invalid sizes');
    return {
      used,
      quota,
      readOnly: body.read_only === true,
      message: typeof body.message === 'string' ? body.message.slice(0, 1000) : '',
    };
  }
}
