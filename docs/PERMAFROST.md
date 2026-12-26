# Permafrost

Permafrost is a hosted object storage service for Frost. It provides four object operations and an account usage endpoint. Backup objects are encrypted client-side prior to upload.

This document defines the `v1` protocol contract implemented by `PermafrostBackend` in `src/core/permafrost.ts`. Conformance tests run against the loopback reference server in `test/core/storage.test.ts`.

Version: `v1`

## Basics

| Property | Value |
|---|---|
| Base URL | `storage.permafrost.url`, or `https://permafrost.getfro.st` by default |
| Authentication | `Authorization: Bearer <token>` header on all requests |
| Transport | HTTPS. Plain `http://` is allowed only for loopback addresses (`localhost`, `127.0.0.1`) |
| Object payload | Binary stream, `Content-Type: application/octet-stream` |
| Metadata payload | JSON, UTF-8 |

## Object keys

Object keys follow hierarchical path naming (for example, `chunks/ab/ab12...` or `snapshots/maple-absurd-3f1c9a0b2e7`).

- Valid characters are `a-z`, `0-9`, `.`, `_`, `-` and `/`.
- Length must be between 1 and 1024 bytes.
- Keys must not have leading slashes, empty segments or `.` and `..` path segments.
- Keys are case-sensitive.

Keys map directly to URL paths without percent-encoding. Servers reject invalid, percent-encoded or dot-segment paths with `400 invalid_key` before URL normalisation executes.

## Endpoints

### `PUT /v1/objects/{key}`

Writes object bytes to `key`, replacing existing objects unless conditional headers are present.

| Header | Required | Description |
|---|---|---|
| `Content-Length` | Yes | Body size in bytes, greater than zero |
| `X-Content-SHA256` | Yes | Lowercase hex SHA-256 of the request payload |
| `If-None-Match` | No | When set to `*`, creates the object only if absent. Returns `412 already_exists` if key exists |

Responses: `204` stored, `400 invalid_body`, `400 checksum_mismatch`, `401 unauthorized`, `403 read_only`, `412 already_exists`, `413 too_large`, `503 unavailable`, `507 quota_exceeded`.

Empty payloads are rejected with `400 invalid_body`. Maximum object size is 16 MiB.

Servers must process `If-None-Match: *` atomically across concurrent connections. A conditional upload must never overwrite existing keys.

Servers enforce storage quotas prior to committing writes. Uploads exceeding quota limits return `507 quota_exceeded`. Replacing an existing object accounts only for the net difference in payload size. Read-only accounts reject uploads with `403 read_only` while permitting reads, listings and deletions.

Frost stores small objects under `locks/` and `deletions/` before it deletes snapshots, and may replace `frost.repo` with one of the same size. Servers should accept these when an account is over its quota, or a full account can't delete anything to make room. The default service allows them up to 1 MiB in all.

### `GET /v1/objects/{key}`

Downloads the object payload.

Responses: `200` with raw payload and `X-Content-SHA256` header, `404 not_found`.

Clients validate downloaded bytes against `X-Content-SHA256` and verify cryptographic authentication tags.

### `DELETE /v1/objects/{key}`

Deletes the target object. Deleting non-existent keys returns success.

Responses: `204`.

### `GET /v1/objects?prefix={prefix}&cursor={cursor}`

Lists keys starting with `prefix` in pages up to 1000 items in stable sort order.

```json
{
  "keys": ["chunks/ab/ab12...", "chunks/ab/ab34..."],
  "next_cursor": "opaque-cursor-string"
}
```

Pass `next_cursor` as the `cursor` query parameter on subsequent calls. An empty or missing `next_cursor` signals the final page. Cursors must not cycle.

Responses: `200`.

### `GET /v1/usage`

Returns current storage usage and account limits.

```json
{
  "used_bytes": 41200000000,
  "quota_bytes": 50000000000,
  "read_only": false,
  "message": ""
}
```

| Field | Type | Description |
|---|---|---|
| `used_bytes` | integer | Total bytes consumed by stored objects |
| `quota_bytes` | integer | Maximum allowed bytes, or `0` for unlimited storage |
| `read_only` | boolean | `true` when uploads are blocked by account status |
| `message` | string | Informational warning regarding account limits, or empty |

When `message` is non-empty, Frost displays it as a warning in CLI and status screens.

Responses: `200`. Endpoints returning `404` indicate an unmetered server.

## Authentication

Tokens are issued by the service provider. For the default service, tokens are generated at [getfro.st/perma](https://getfro.st/perma). `frost init` accepts the token directly or opens the registration page during setup.

## Errors

Error responses return JSON bodies:

```json
{ "error": { "code": "not_found", "message": "object not found" } }
```

| HTTP Status | Error Code | Meaning |
|---|---|---|
| 400 | `invalid_key` | Key breaks naming or character constraints |
| 400 | `invalid_body` | Body is empty or length differs from `Content-Length` |
| 400 | `checksum_mismatch` | Body does not match `X-Content-SHA256` |
| 401 | `unauthorized` | Token is missing, expired or invalidated |
| 403 | `forbidden` | Token lacks permissions for requested operation |
| 403 | `read_only` | Account is restricted from uploads |
| 404 | `not_found` | Key does not exist |
| 405 | `method_not_allowed` | Endpoint doesn't support the HTTP method |
| 411 | `length_required` | `Content-Length` header is missing |
| 412 | `already_exists` | Conditional create found an existing key |
| 413 | `too_large` | Body exceeds 16 MiB limit |
| 429 | `rate_limited` | Rate limit reached; inspect `Retry-After` header |
| 500, 502, 503, 504 | `unavailable` | Transient server failure; retry request |
| 507 | `quota_exceeded` | Write exceeds account storage limit |

## Retries

Clients retry `429`, transient `5xx` errors (excluding `507`) and network socket timeouts. Retries use exponential backoff starting at 500 ms up to four attempts, honoring `Retry-After` headers up to 60 seconds.

If a conditional `PUT` loses its response and returns `412 already_exists` on retry, the client downloads the object. Every sealed object has a random nonce, so identical bytes mean the client's own write succeeded. Anything else counts as a failed write. Clients do not follow HTTP redirects.

## Server visibility

The server sees object keys, sizes, upload times and the connecting IP address. File names, folder structure, contents and snapshot file lists all arrive encrypted. Chunk keys are keyed HMACs, so the server can't tell whether a known file is in a backup.