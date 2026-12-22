// Defines the storage contract every backend follows, with the errors, size limits and retry policy they share. Clients
// live in their own files: s3.ts, permafrost.ts, sftp.ts for a server reached over SSH and local.ts for a folder on a
// drive. backends.ts picks one from the config.

import { createHash } from 'node:crypto';

// Contract

// Under the storage contract, `putNew` creates an absent key atomically or throws `errExists`, `get` throws
// `errNotFound` for a missing key and deleting a missing key succeeds. Ordinary methods leave the caller's buffers
// alone.
export interface Backend {
  put(key: string, data: Buffer, signal?: AbortSignal): Promise<void>;
  putNew(key: string, data: Buffer, signal?: AbortSignal): Promise<void>;
  get(key: string, signal?: AbortSignal): Promise<Buffer>;
  // Returns a fresh exclusive buffer that Frost may detach or erase after download.
  getOwned?(key: string, signal?: AbortSignal): Promise<Buffer>;
  list(prefix: string, signal?: AbortSignal): Promise<string[]>;
  delete(key: string, signal?: AbortSignal): Promise<void>;
  // Reports how much the account stores and may store, for storage that reports it.
  usage?(signal?: AbortSignal): Promise<Usage>;
  toString(): string;
  // Identifies the complete destination. Backup only trusts the manifest's chunk list at the location where it was
  // checked.
  location?(): string;
  // Identifies the storage behind the location, such as the drive mounted at a path, for storage where two copies of
  // one repository can take turns at the same location.
  identity?(signal?: AbortSignal): Promise<string>;
  // Creates the storage's top folder when it's missing but its parent exists. Only setup calls it, so a drive that
  // isn't connected never becomes a new repository on whatever is mounted in its place.
  prepare?(signal?: AbortSignal): Promise<void>;
  // Ends connections the backend keeps open. Idle connections don't keep the process alive anyway.
  close?(): Promise<void>;
}

// Describes an account's storage use. `quota` is 0 when there's no limit. `message` is the server's own text for the
// person, such as a warning that the account is nearly full, or empty.
export interface Usage {
  used: number;
  quota: number;
  readOnly: boolean;
  message: string;
}

// Returns the location that identifies a backend's destination, falling back to how it prints.
export function location(backend: Backend): string {
  return backend.location?.() ?? backend.toString();
}

// Errors

export const errNotFound = new Error('object not found');
export const errExists = new Error('object already exists');
export const errConditionalUnsupported = new Error(
  'storage must support conditional object creation (If-None-Match: *)',
);

// Thrown when storage says itself that the object it sent isn't what was uploaded.
export class DamagedObjectError extends Error {}

// The storage's top folder is missing, like a drive that isn't connected or a server folder that's gone. Its code lets
// scheduled backups wait for it a little while, the way they wait for the network.
export class MissingRootError extends Error {
  readonly code = 'ENOMEDIUM';
}

// Thrown for a folder whose filesystem can't create a file only when its name is free, which conditional creates need.
// The storage fails closed rather than risk two machines overwriting each other's metadata.
export class UnsafeFolderError extends Error {
  readonly code = 'ENOTSUP';
}

// Limits and retries

// The largest sealed object is 256 MiB of plaintext plus room for the seal. A sealed chunk is at most 8 MiB plus that
// room.
export const maxObjectSize = (256 << 20) + 64;
export const maxChunkSize = (8 << 20) + 64;

// Storage clients try a request up to four times, waiting 0.5, 1 and 2 seconds between attempts. Each client decides
// which failures are worth another attempt.
export const attempts = 4;
export const retryDelay = (attempt: number): number => 500 * 2 ** attempt;

// Object keys

// Object keys Frost writes use lowercase letters, digits, `.`, `_`, `-` and `/`, with no empty, `.` or `..` segments.
export function validObjectKey(key: string): boolean {
  return (
    key.length > 0 &&
    key.length <= 1024 &&
    /^[a-z0-9._/-]+$/.test(key) &&
    key.split('/').every(segment => !!segment && segment !== '.' && segment !== '..')
  );
}

// Returns the SHA-256 of data as hex, which HTTP clients send so servers can reject damaged uploads.
export function hash(data: Uint8Array | string): string {
  return createHash('sha256').update(data).digest('hex');
}
