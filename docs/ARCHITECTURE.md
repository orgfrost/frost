# Architecture

Frost is a TypeScript application that runs on its own bundled Node.js runtime. There's no daemon or server component. Automatic backups are ordinary scheduled jobs that start the installed CLI.

## Source layout

| Path | Holds |
|---|---|
| `src/cli/` | Commands, prompts, configuration, terminal output and scheduler sync |
| `src/core/` | Keys, chunking, configuration parsing, repository objects, storage locks, manifests, storage clients and shared utilities |
| `src/engine/` | Backup, restore, verification and deletion pipelines with bounded work queues |
| `src/platform/` | Native filesystem bindings, OS locks, scheduler generators, updates, signatures and desktop integration |
| `src/ui/` | Cell measurement, terminal colours and wordmarks shared by the CLI and TUI |
| `src/tui/` | Snapshot browser, interactive setup, terminal renderer and demo |
| `assets/` | BIP39 wordlist, vector wordmarks and sound assets |
| `test/` | Unit, integration, platform, security and snapshot fixture tests |
| `tools/` | Build scripts, dependency auditing, packaging and benchmarks |
| `install/` | Shell, PowerShell and npm installers, package launchers and the release signing public key |
| `scripts/` | Release coordination scripts |

The CLI layer connects user inputs to engine operations and starts the TUI. The engine coordinates `core/repo`, `core/manifest` and `core/chunker`. The repository encrypts and authenticates objects through `core/crypto`, while storage clients handle raw byte transport. The UI module gives the CLI and TUI the same rendering primitives without either depending on the other. Apart from a pure JavaScript TOML parser, everything comes from Node.js itself, including networking, cryptography, zstd compression and worker threads.

## Keys

`frost init` generates a 256-bit master key using the system CSPRNG and displays it as a 24-word BIP39 recovery phrase. HKDF-SHA256 derives distinct subkeys using domain separation labels:

| Subkey | Used for |
|---|---|
| Encryption | XChaCha20-Poly1305 authenticated encryption for all objects |
| Chunk ID | HMAC-SHA256 for chunk addressing and deduplication |
| Chunker | Seed table for FastCDC gear hashing |
| Fingerprint | Public identifier shown in `frost status` |

The master key stays in the main process. Worker threads receive only the derived keys their job needs, so a worker that only computes chunk IDs gets only the chunk-ID key. Cryptographic buffers are zeroed after processing.

## Backup

1. The engine takes a storage lock, as [Storage locks](#storage-locks) explains, and lists storage again if another computer has deleted snapshots. It then scans configured paths, skipping excluded names and patterns. Missing directories are recorded in the snapshot header. Symlinks are recorded as links, while sockets, FIFOs, partial restore files and character or block devices are ignored.
2. The manifest caches each file's size, nanosecond modification time and chunk list. If size and modification time match known records, the file's chunk list is reused without reading the file.
3. Modified files pass through FastCDC chunking (256 KiB minimum, 1 MiB target, 8 MiB maximum). Cut points follow the content, so an edit only changes the chunks around it, and the chunker subkey seeds the gear table so cut points remain private. The gear scanner uses a WebAssembly routine assembled at startup, falling back to JavaScript if WebAssembly is unavailable.
4. Each chunk receives an HMAC-SHA256 ID, and chunks already present in the manifest are skipped. New chunks are compressed with zstd when that makes them smaller, encrypted with XChaCha20-Poly1305 and uploaded four at a time. Small chunks mostly wait for storage to answer, so up to eight upload together while they hold no more than 4 MiB between them. Chunks of 512 KiB or more are hashed on worker threads, so reading doesn't wait on crypto.
5. Once every upload has finished, the file list is compared with the last recorded snapshot. If nothing changed, no snapshot is saved under the conditions described below.
6. Otherwise the file list itself is chunked, encrypted and uploaded like file data. The engine then uploads `trees/<id>`, checks that it still holds its lock and uploads `snapshots/<id>`, so a snapshot only appears once its data is in storage.
7. Verification downloads a random sample of chunks and checks the newest file list.

Open handles and directory entries are checked again after reading. A file that changes while it's being read is retried after the main walk. If it keeps changing, the engine keeps the previous clean copy, or logs a warning when there isn't one.

Compression uses zstd level 3 with up to 8 MiB of history. Anything that doesn't shrink is stored uncompressed.

### Unchanged backups

The manifest tracks snapshot IDs, configured paths, SHA-256 file-list digests and two 64-bit status hashes per entry. A backup skips creating a new snapshot only when:

- Configured paths match the manifest record.
- The SHA-256 file-list digest matches the record.
- The recorded snapshot is the newest one known locally.
- The snapshot header still exists in storage.

Any divergence or storage error causes a new snapshot to be written. The per-entry hashes only count what changed for the summary. Directory timestamps don't change the digest, but permissions, file additions and file removals do.

## Repository format

The repository layout version is `2`, or `3` once a snapshot has been deleted. Both have the same objects. Version `3` keeps out versions of Frost that don't look for deletions, and the first deletion moves a repository to it. The sealed object version is `1`.

| Object key | Content |
|---|---|
| `frost.repo` | Format version, repository UUID and creation timestamp |
| `chunks/<ab>/<abcdef...>` | Encrypted file data and file-list chunks, named by HMAC ID |
| `snapshots/<id>` | Timestamp, hostname, paths, summary metrics and warning lists |
| `trees/<id>` | Ordered file-list chunk IDs and total uncompressed size |
| `locks/<kind>-<random>` | Kind (`backup` or `delete`), owner, hostname and time, while a backup or deletion runs |
| `deletions/<time>-<random>` | Hostname, time and deleted snapshot IDs |

Every stored object is sealed as `version(1) | nonce(24) | ciphertext`, with its object key as authenticated associated data, so an object renamed in storage won't decrypt. Storage prefixes and bucket names are excluded from the associated data, allowing complete repositories to move between locations without re-encryption.

Headers remain compact so `frost status` and `frost browse` can list snapshots without reading full file trees. Trees and snapshot headers use conditional creates (`If-None-Match: *`), so concurrent writers can't overwrite each other's metadata. Snapshot IDs combine two BIP39 words with 42 random bits encoded as hex (64 random bits total).

Decompressed objects are limited to 256 MiB, and downloaded chunks to 8 MiB plus encryption overhead. Snapshot warning lists keep up to 100 entries while still reporting full skip counts.

## Manifest

`manifest-<repo>.jsonl` in the cache directory is a local journal of uploaded chunk IDs, file metadata, snapshot headers and verification records. Each transaction carries a sequence number and a SHA-256 checksum, and it's flushed to disk before it takes effect in memory. Corrupt entries fail closed and require a cache rebuild. Compaction runs once the journal reaches 32 MiB and twice its last compacted size. It writes a fresh journal and replaces the old one atomically through its directory handle. A backup that saves a snapshot also forgets files that are gone from the folders it walked.

An OS file lock on `.lock` lets only one Frost process use a manifest at a time. If the lock can't be taken, the command stops.

The cached chunk list refreshes when it's empty, older than seven days or checked at a different storage location, when a referenced chunk turns out to be missing or damaged, and when storage holds a deletion record the manifest hasn't seen. Chunk IDs that failed verification stay on a list of bad chunks, and a refresh leaves them out even though storage still lists them. The next backup that has their contents uploads them again. Drive targets also record the filesystem's device and inode, so another drive mounted at the same path counts as a different location. The manifest is only a cache. Losing it costs a full scan and a storage listing, but no backups.

## Deletion

`src/engine/delete.ts` deletes snapshots and the chunks no other snapshot uses.

1. It gathers the chunks that the snapshots' file lists mention, then reads the file list of every tree that stays and takes out each chunk it finds. Pieces shared between file lists are read once. A tree that stays and can't be read stops the deletion before it changes anything.
2. It takes the storage lock, looks at the trees again and raises the layout version if needed.
3. It writes a deletion record and marks the manifest's chunk list as out of date.
4. It deletes the snapshot headers, then file data, then file-list chunks and last `trees/<id>`, checking storage for its lock before each batch of 128 objects.

A tree without a header that a record names is a deletion that stopped, and the next deletion finishes it. A tree that no record names may belong to a backup that's about to finish, so its chunks are kept.

Records are removed after 90 days. No manifest trusts its chunk list for more than seven, so by then every computer has listed storage again. Verification also reads the records, so deleted snapshots and chunks aren't reported as lost.

When the disk is nearly full and refuses the lock, the snapshot headers go first to make room for it.

`expired` in the same file applies the `keep.*` settings. The CLI runs it after a backup has saved and passed its check.

### Storage locks

The manifest lock covers one computer. `src/core/locks.ts` keeps a deletion on one computer apart from backups on others. Backups don't exclude each other.

- Each side creates its lock object and then lists the others, so at least one of two that start together sees the other. A deletion that finds another lock stops. A backup that finds a deletion waits or stops.
- A lock is renewed every 5 minutes. Others may remove one that's 30 minutes old, and a lock left by the same manifest is removed at once.
- A computer can sleep through its lock's removal, so a backup checks its lock between storing `trees/<id>` and `snapshots/<id>`. A deletion removes old locks before it reads the trees, so it either finds that tree and keeps its chunks, or the backup finds its lock gone and saves nothing.
- A deletion looks at the clock before each request and stops when it hasn't renewed its lock for 20 minutes, such as after a sleep. Each request gets 20 seconds. A computer that removes another's deletion lock waits 30 seconds, so requests already sent can land.
- Storage that refuses the lock, such as a full account, only stops a backup that has a snapshot to save.

These times assume the computers' clocks agree to within a few minutes.

## Restore

The target file tree, selected paths and destination paths are validated before writing. Chunks download with eight concurrent workers, and a chunk shared by several files downloads once. Every chunk is decrypted and validated against its HMAC ID.

Files are written to partial files (`.frost-partial-<hash>`) beside their targets, checked against the tree's recorded lengths, flushed and renamed into place. Symlinks are restored after regular files. On Windows, a link to a folder's full path on a drive becomes a junction, which needs no special privilege. Last, directory permissions and modification times apply deepest first. Restores are atomic per file. When a chunk is missing or damaged, its file is left out and the download starts again from the next one. Storage that can't be reached stops the restore, so it can resume later. A command-line restore reads cached snapshot headers when the manifest is free and never holds its lock, so a backup can run beside it.

Active restore roots hold a `.frost-restore` lock marker until finished. A resumed restore checks the files already there, keeping the ones that are complete and the matching start of a partial file.

### Native filesystem operations

`src/platform/fs-root*` opens and holds directory file descriptors. Child paths, renames, deletions and lock operations resolve relative to these descriptors using Node's native call interface, so nothing below a root is reached by a full path. Restore operations reject directory traversal, duplicate destinations, parent links and Windows alternate data streams. Local drive storage uses the same handle operations.

Overwrites inspect parent paths before acquiring root handles. POSIX systems permit symlinked parent paths only when owned by root or the current user in non-writable directories. Windows systems reject symlinked ancestor paths and junction points entirely.

## Verification

Verification fetches snapshot headers, samples chunk IDs from the manifest, downloads them using eight concurrent workers and validates both ciphertext authentication tags and plaintext HMAC IDs. It also reads the newest tree object and confirms all referenced chunks exist in storage. If a snapshot from another computer references chunks this one doesn't know, the chunk list is refreshed before anything counts as missing.

A missing or damaged chunk joins the manifest's list of bad chunks and invalidates the cached chunk list, so the next backup uploads it again from local files. Every later verification checks the bad chunks as well as its sample, until a good copy is back. A result where every failure was reported before is still recorded, but it doesn't fail the backup. If the newest file list itself can't be read, the next backup saves a new snapshot even when no files changed.

## Scheduling

`src/platform/schedule.ts` generates configuration for launchd, systemd, cron and Windows Task Scheduler. Jobs invoke the bundled runtime with `launch.mjs` and the scheduled backup arguments.

### Run records

`src/cli/runs.ts` keeps one small JSON record per configuration folder, holding when the job was installed, the schedule it follows and how the last full backup went. `frost status` uses it to report a scheduled run that failed before it reached the backups.

- Scheduled runs read the record to check whether a backup is due.
- Manual backups read it to warn when a scheduled run is about to start.
- It holds when a notification last reported a failure, so failing backups notify at most once a day.
- A run counts as active only while its process is still there and the computer hasn't restarted since.
- The manifest lock, not the record, decides who may use the backups, and scheduled runs wait up to an hour for it.

### Configuration synchronization

`src/cli/sync.ts` checks `config.toml` against the recorded job before commands run, updating the scheduler definition when settings differ. On macOS and Windows, replacing a running job can stop the backup it's running, so the change waits. A short-lived detached process (`frost config --after-backup`) applies it once the backup finishes.

## Packaging and updates

Release archives contain:

```text
runtime/bin/node[.exe]
runtime/LICENSE
versions/vX.Y.Z/src/
versions/vX.Y.Z/assets/
versions/vX.Y.Z/node_modules/@iarna/toml/
versions/vX.Y.Z/package.json
manifest.json
current.json
launch.mjs
install.mjs
frost
frost.cmd
LICENSE
README.md
```

The bundled Node.js runtime stays at a fixed path, and `current.json` points to the active version directory. `manifest.json` links the release version, platform and runtime checksum.

`tools/runtime-lock.json` pins official Node.js binaries and SHA-256 hashes. Packaging rejects undeclared files, install hooks, native modules and unexpected executables.

The update engine downloads the release archive, validates SSH signatures on `checksums.txt`, extracts it in memory within fixed size limits and runs the staged copy to confirm its version before pointing `current.json` at it. Staged files are flushed to disk before activation. Afterwards, versions older than the one that was just replaced are deleted, while the replaced version stays for any process still running it. Launchers and `launch.mjs` stay the same across updates, since runtime and code updates live inside versioned subdirectories.

The `getfrost` npm package wraps `install.mjs` and delegates execution to the installed runtime and application directory.

## TUI

The TUI (`src/tui/`) contains the snapshot browser, interactive setup wizard and layout renderer. Asynchronous tasks carry cancellation tokens and sequence numbers, so a stale response is ignored. Closing the interface cancels active work and restores the terminal.

On Windows, folder pickers run in a separate child process, which keeps their message loop off the terminal thread.

The snapshot browser indexes tree entries once per snapshot and releases the manifest lock after loading, so scheduled backups can run while you browse.

## Storage backends

`src/core/storage.ts` defines the backend contract:

```typescript
interface Backend {
  put(key: string, data: Buffer, signal?: AbortSignal): Promise<void>;
  putNew(key: string, data: Buffer, signal?: AbortSignal): Promise<void>;
  get(key: string, signal?: AbortSignal): Promise<Buffer>;
  getOwned?(key: string, signal?: AbortSignal): Promise<Buffer>;
  list(prefix: string, signal?: AbortSignal): Promise<string[]>;
  delete(key: string, signal?: AbortSignal): Promise<void>;
  usage?(signal?: AbortSignal): Promise<Usage>;
  toString(): string;
  location?(): string;
  identity?(signal?: AbortSignal): Promise<string>;
  prepare?(signal?: AbortSignal): Promise<void>;
  close?(): Promise<void>;
}
```

`putNew` atomically creates a key only when it's free and throws if the key already exists, which snapshot metadata depends on. `put` overwrites existing keys. `getOwned` returns an exclusive buffer that Frost may transfer or wipe.

| Backend | Implementation | Transport |
|---|---|---|
| `s3` | `src/core/s3.ts` | HTTPS with AWS SigV4 signing and conditional headers |
| `permafrost` | `src/core/permafrost.ts` | HTTPS with bearer token authentication |
| `sftp` | `src/core/sftp.ts` | OpenSSH client subprocess running the SFTP v3 subsystem |
| `local` | `src/core/local.ts` | Native filesystem operations on a worker thread |

SFTP and local drive backends store objects as files within a directory hierarchy. New objects are written to temporary files prefixed with `~` and then linked or renamed into place, so a reader sees each object whole or not at all. `putNew` uses `hardlink@openssh.com` over SFTP, or a rename that refuses to replace an existing file on local drives. Storage that supports neither fails closed.

`upload.limit` paces the S3, Permafrost and SFTP clients through `src/core/pace.ts`. Uploads go out in pieces of at most 16 KiB over HTTP, or one SFTP packet, and concurrent uploads take turns.

SFTP connections run through OpenSSH in batch mode, using Frost's dedicated SSH key with the SSH agent and agent forwarding disabled. Server host keys are still verified.
