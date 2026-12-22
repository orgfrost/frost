// Provides a client for S3-compatible storage using AWS Signature Version 4 and path-style URLs. Keys live under the
// configured folder prefix. The prefix isn't part of the sealed object key, so a repository can move between folders.

import { createHmac } from 'node:crypto';
import http from 'node:http';
import { sleep } from './abort.js';
import { oversized, request, type HTTPResponse, type Transport } from './http.js';
import {
  attempts,
  errConditionalUnsupported,
  errExists,
  errNotFound,
  hash,
  maxChunkSize,
  maxObjectSize,
  retryDelay,
  type Backend,
} from './storage.js';

// Field names match the `[storage.s3]` settings in `config.toml`.
export interface S3Config {
  endpoint: string;
  region: string;
  bucket: string;
  prefix: string;
  access_key_id: string;
  secret_access_key: string;
  insecure: boolean;
}

// Signing

// Applies SigV4 percent-encoding. `encodeURIComponent` leaves !'()* alone, so those are encoded here too.
function awsEncode(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase());
}

function hmac(key: Buffer | string, value: string): Buffer {
  return createHmac('sha256', key).update(value).digest();
}

// Signs a request with AWS Signature Version 4 and returns the headers to send. The body's SHA-256 is always signed, so
// S3 checks the payload as well.
export function signV4(
  method: string,
  url: URL,
  headers: Record<string, string>,
  data: Buffer | undefined,
  region: string,
  accessKey: string,
  secretKey: string,
  now = new Date(),
): Record<string, string> {
  const date = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const day = date.slice(0, 8);
  const scope = `${day}/${region}/s3/aws4_request`;
  const signed: Record<string, string> = {
    ...headers,
    host: url.host,
    'x-amz-content-sha256': hash(data ?? Buffer.alloc(0)),
    'x-amz-date': date,
  };

  // Signed headers are lowercased and sorted, with runs of spaces collapsed. Query pairs sort by encoded name and then
  // value. `user-agent` and `accept-encoding` stay unsigned.
  const keys = Object.keys(signed)
    .map(k => k.toLowerCase())
    .filter(k => !['user-agent', 'accept-encoding', 'authorization'].includes(k))
    .sort();
  const canonicalHeaders = keys.map(k => `${k}:${signed[k].trim().replace(/\s+/g, ' ')}\n`).join('');
  const query = [...url.searchParams]
    .map(([key, value]) => [awsEncode(key), awsEncode(value)])
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0))
    .map(pair => pair.join('='))
    .join('&');
  const canonical = [
    method,
    url.pathname,
    query,
    canonicalHeaders,
    keys.join(';'),
    signed['x-amz-content-sha256'],
  ].join('\n');

  // The signing key chains HMACs over the day, region, service and request type.
  const signingKey = hmac(hmac(hmac(hmac('AWS4' + secretKey, day), region), 's3'), 'aws4_request');
  const signature = hmac(signingKey, `AWS4-HMAC-SHA256\n${date}\n${scope}\n${hash(canonical)}`).toString('hex');
  signed.authorization = `AWS4-HMAC-SHA256 Credential=${accessKey}/${scope}, SignedHeaders=${keys.join(';')}, Signature=${signature}`;
  return signed;
}

// Responses

class S3Error extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
  ) {
    super(`s3: ${message} (${status} ${code})`);
  }
}

// Lists the 4xx codes S3 answers with when the same request may work on another try. An upload stalled, or another write
// to the same key was still in progress.
const transient = new Set(['RequestTimeout', 'ConditionalRequestConflict', 'OperationAborted']);

// Returns the text of every `<tag>` element in an S3 response, with any namespace prefix. It's a small regex reader, so
// DOCTYPE and ENTITY declarations are refused instead of expanded. CDATA is unwrapped, and predefined and numeric
// character references are decoded.
function xmlText(xml: string, tag: string): string[] {
  if (/<!DOCTYPE|<!ENTITY/i.test(xml)) throw new Error('s3: XML declarations are unsupported');
  const pattern = new RegExp(
    `<(?:(?:[a-zA-Z_][\\w.-]*):)?${tag}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/(?:(?:[a-zA-Z_][\\w.-]*):)?${tag}\\s*>`,
    'g',
  );
  return [...xml.matchAll(pattern)].map(match =>
    match[1]
      .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, (_, text: string) => text)
      .replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (_, entity: string) =>
        entity[0] === '#'
          ? String.fromCodePoint(entity[1] === 'x' ? parseInt(entity.slice(2), 16) : Number(entity.slice(1)))
          : { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }[entity]!,
      ),
  );
}

// Checks that the body ends with a complete `<root>` element, so a cut-off or unrelated body isn't read as an empty
// listing.
function checkXML(xml: string, root: string): void {
  const name = `(?:(?:[a-zA-Z_][\\w.-]*):)?${root}`;
  if (!new RegExp(`<${name}(?:\\s[^>]*)?(?:\\s*\\/>|>[\\s\\S]*<\\/${name}\\s*>)\\s*$`).test(xml.trim()))
    throw new Error('s3: invalid XML response');
}

// Client

export class S3Backend implements Backend {
  #base: URL;
  #prefix: string;
  #region: string;
  #regionPending?: Promise<void>;

  // An endpoint without a scheme gets https, or http when `insecure` is set. The endpoint must be a bare host, and a
  // prefix is kept with one trailing slash.
  constructor(
    private config: S3Config,
    private transport: Transport = request,
    private pause = sleep,
  ) {
    const raw = config.endpoint.includes('://')
      ? config.endpoint
      : `${config.insecure ? 'http' : 'https'}://${config.endpoint}`;
    try {
      this.#base = new URL(raw);
    } catch {
      throw new Error('s3: endpoint and bucket are required');
    }
    if (!config.endpoint || !config.bucket) throw new Error('s3: endpoint and bucket are required');
    if (
      !['https:', 'http:'].includes(this.#base.protocol) ||
      this.#base.username ||
      this.#base.password ||
      this.#base.pathname !== '/' ||
      this.#base.search ||
      this.#base.hash
    )
      throw new Error(
        's3: endpoint must be an http:// or https:// URL containing a host and optional port only (no user info, path, query, or fragment)',
      );
    this.#prefix = config.prefix.replace(/^\/+|\/+$/g, '');
    if (this.#prefix) this.#prefix += '/';
    this.#region = config.region;
  }

  toString(): string {
    return `s3://${this.config.bucket}/${this.#prefix}`;
  }

  // Includes the endpoint host, so the same bucket name at another provider is another location.
  location(): string {
    return `s3://${this.#base.host.toLowerCase()}/${this.config.bucket}/${this.#prefix}`;
  }

  // Builds a path-style URL, `/<bucket>/<key>`, with each key segment encoded.
  #url(key = ''): URL {
    return new URL(`/${awsEncode(this.config.bucket)}/${key.split('/').map(awsEncode).join('/')}`, this.#base);
  }

  // With no region configured, asks the bucket for its location once. Concurrent callers share the lookup, and a failed
  // lookup is retried on the next call. An empty answer means us-east-1, and EU is the old name for eu-west-1.
  async #regionReady(signal?: AbortSignal): Promise<void> {
    if (this.#region) return;
    if (!this.#regionPending)
      this.#regionPending = (async () => {
        const url = this.#url();
        url.searchParams.set('location', '');
        const response = await this.#request('GET', url, undefined, {}, maxObjectSize, signal, 'us-east-1');
        const found = xmlText(response.body.toString(), 'LocationConstraint')[0] ?? '';
        this.#region = found === 'EU' ? 'eu-west-1' : found || 'us-east-1';
      })().catch(error => {
        this.#regionPending = undefined;
        throw error;
      });
    await this.#regionPending;
  }

  // Signs and sends a request with up to four attempts. A redirect to another region switches regions and retries at
  // once. 429, 5xx, network errors and the few 4xx codes that ask for another try retry after 0.5, 1 and 2 seconds.
  // Definite answers and oversized responses don't.
  async #request(
    method: string,
    url: URL,
    body: Buffer | undefined,
    extra: Record<string, string>,
    limit: number,
    signal?: AbortSignal,
    region = this.#region,
  ): Promise<HTTPResponse> {
    let last: unknown;
    for (let attempt = 0; attempt < attempts; attempt++) {
      signal?.throwIfAborted();
      try {
        // Without credentials, requests go unsigned.
        const unsigned = { 'user-agent': 'frost', ...extra };
        const headers =
          this.config.access_key_id && this.config.secret_access_key
            ? signV4(
                method,
                url,
                unsigned,
                body,
                region || 'us-east-1',
                this.config.access_key_id,
                this.config.secret_access_key,
              )
            : unsigned;
        const response = await this.transport(url, method, headers, body, limit, signal);
        if (response.status >= 200 && response.status < 300) return response;

        const xml = response.body.toString();
        const code = xmlText(xml, 'Code')[0] ?? 'Unknown';
        const message = xmlText(xml, 'Message')[0] ?? http.STATUS_CODES[response.status] ?? 'request failed';
        const error = new S3Error(response.status, code, message);

        // The bucket lives in another region, so switch to it and retry straight away.
        const advertised = response.headers['x-amz-bucket-region'] ?? xmlText(xml, 'Region')[0];
        if (
          (response.status === 301 || code === 'AuthorizationHeaderMalformed') &&
          typeof advertised === 'string' &&
          advertised &&
          advertised !== region
        ) {
          this.#region = advertised;
          region = advertised;
          last = error;
          continue;
        }

        // Only a missing key produces `errNotFound`. A missing bucket stays an `S3Error`.
        if (response.status === 404 && (code === 'NoSuchKey' || code === 'NotFound')) throw errNotFound;
        if (response.status === 412) throw errExists;
        // A 501 status on a conditional create means the provider doesn't support `If-None-Match`.
        if (response.status === 501 && extra['if-none-match'] === '*') throw errConditionalUnsupported;
        if (!(response.status === 429 || response.status >= 500 || transient.has(code))) throw error;
        last = error;
      } catch (error) {
        signal?.throwIfAborted();
        if (
          error instanceof S3Error ||
          error === errNotFound ||
          error === errExists ||
          error === errConditionalUnsupported ||
          oversized(error)
        )
          throw error;
        last = error;
      }
      if (attempt < attempts - 1) await this.pause(retryDelay(attempt), signal);
    }
    throw last;
  }

  async put(key: string, data: Buffer, signal?: AbortSignal): Promise<void> {
    await this.#regionReady(signal);
    await this.#request(
      'PUT',
      this.#url(this.#prefix + key),
      data,
      { 'content-type': 'application/octet-stream', 'content-length': String(data.length) },
      maxObjectSize,
      signal,
    );
  }

  // `If-None-Match: *` makes the create conditional, and `#request` turns 412 into `errExists`.
  async putNew(key: string, data: Buffer, signal?: AbortSignal): Promise<void> {
    await this.#regionReady(signal);
    await this.#request(
      'PUT',
      this.#url(this.#prefix + key),
      data,
      { 'content-type': 'application/octet-stream', 'content-length': String(data.length), 'if-none-match': '*' },
      maxObjectSize,
      signal,
    );
  }

  // Chunk downloads are capped at the largest sealed chunk, 8 MiB plus overhead. Other objects can reach
  // `maxObjectSize`.
  async #download(key: string, signal?: AbortSignal): Promise<Buffer> {
    await this.#regionReady(signal);
    return (
      await this.#request(
        'GET',
        this.#url(this.#prefix + key),
        undefined,
        {},
        key.startsWith('chunks/') ? maxChunkSize : maxObjectSize,
        signal,
      )
    ).body;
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
    await this.#regionReady(signal);
    try {
      await this.#request('DELETE', this.#url(this.#prefix + key), undefined, {}, maxObjectSize, signal);
    } catch (error) {
      if (error !== errNotFound) throw error;
    }
  }

  // Calls `ListObjectsV2` with URL-encoded keys. A key outside the prefix is an error, and the folder prefix is
  // stripped from the results.
  async list(prefix: string, signal?: AbortSignal): Promise<string[]> {
    await this.#regionReady(signal);
    const result: string[] = [];
    const seen = new Set<string>();
    let cursor = '';
    do {
      const url = this.#url();
      url.searchParams.set('list-type', '2');
      url.searchParams.set('prefix', this.#prefix + prefix);
      url.searchParams.set('encoding-type', 'url');
      if (cursor) url.searchParams.set('continuation-token', cursor);
      const response = await this.#request('GET', url, undefined, {}, maxObjectSize, signal);
      const xml = response.body.toString();
      checkXML(xml, 'ListBucketResult');
      const encoded = xmlText(xml, 'EncodingType')[0] === 'url';
      for (const rawKey of xmlText(xml, 'Key')) {
        const key = encoded ? decodeURIComponent(rawKey) : rawKey;
        if (!key.startsWith(this.#prefix + prefix)) throw new Error('s3 list: invalid key prefix');
        result.push(key.slice(this.#prefix.length));
      }
      if (xmlText(xml, 'IsTruncated')[0] !== 'true') break;
      cursor = xmlText(xml, 'NextContinuationToken')[0] ?? '';
      if (!cursor || seen.has(cursor)) throw new Error('s3 list: repeated or missing cursor');
      seen.add(cursor);
    } while (cursor);
    return result;
  }
}
