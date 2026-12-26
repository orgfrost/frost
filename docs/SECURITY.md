# Security

Frost encrypts backups on your local machine before writing to remote or local storage. Without your key, neither cloud providers, Permafrost operators nor local drive observers can decrypt backed-up files or metadata.

## Reporting a vulnerability

Report security issues privately through GitHub Security Advisories under the repository's **Security** tab using **Report a vulnerability**.

Provide details on the issue, reproduction steps and potential exploit impact. Reports are acknowledged within seven days. Please allow coordinated remediation before public disclosure.

Vulnerabilities include unauthorized access to backup data or metadata, forging or modifying snapshots, key extraction or directory traversal during restore. Standard CLI bugs should be submitted through public issues.

## Encryption

| Component | Mechanism |
|---|---|
| Master key | 256 bits generated via system CSPRNG during `frost init` |
| Recovery phrase | Master key encoded directly as 24 BIP39 words without PBKDF2 stretching |
| Subkeys | Derived via HKDF-SHA256 with purpose-specific domain labels |
| Encryption | XChaCha20-Poly1305 with random 192-bit nonces per object |
| Associated data | Repository object key (for example, `chunks/ab/ab12...`) |
| Chunk naming | HMAC-SHA256 of plaintext under a derived chunk subkey |
| Chunk boundary | FastCDC seeded by a derived chunker subkey |
| Compression | zstd compression applied before encryption when output shrinks |

File data, file names, paths, directory structures and snapshot headers are encrypted. Object keys, snapshot IDs and ciphertext lengths are visible to storage hosts. Setup writes and deletes a small unencrypted probe object with no information in it to verify storage connectivity.

Keys are never sent to remote storage or central servers.

Anyone with the key and storage access can delete snapshots with `frost delete`, from any computer.

**If you lose both the local machine and the recovery phrase, your backups cannot be recovered.**

## What storage can see

Storage operators can observe:

- Total stored objects, sizes and upload times
- Object types from key prefixes (`chunks/`, `snapshots/`, `trees/`, `locks/`, `deletions/`)
- Backup schedule timing and source IP addresses
- Net upload sizes per backup run
- Modification frequency (snapshots are written only when files change)
- Random snapshot identifiers
- Which snapshots are deleted, and when

Chunk names are keyed HMACs, so nobody can check whether you hold a known file by hashing it. Chunk boundaries are keyed too, so chunk sizes don't give the content away. Compression does run before encryption, though, so an object's size still reflects how well its data compresses.

## Integrity

Every stored object is authenticated using XChaCha20-Poly1305. Payloads fail to decrypt if modified, paired with an incorrect key or renamed, because object keys are bound as authenticated associated data. During restore and verification, decrypted chunk bytes are checked against their HMAC chunk IDs.

These checks catch modified or forged data. They can't stop a malicious storage operator from deleting or withholding objects.

Spot checks download and authenticate a sample of chunks after backups that write snapshots, and at least once daily otherwise.

## Threat model

Frost protects against:

- Unauthorized access to backup data by cloud providers, server administrators or drive observers.
- Leaked repository copies, bucket clones or stolen backup media.
- Man-in-the-middle network interception (traffic uses TLS or SSH, except with an S3 endpoint set to plain HTTP or a loopback server, and payloads are always authenticated).
- Remote SSH server spoofing via strict host-key verification.
- Restores and local storage being redirected through links or junctions planted in the path.
- Tampering, truncation or substitution of stored chunks.
- Snapshot paths that try to escape the restore folder.
- Tampered application update packages via SSH signature validation and SHA-256 digests.

Frost does not protect against:

- A compromised computer. Your key and SFTP credentials live in your config folder so scheduled backups can run unattended, which means anyone with root or your user account can read them. Use full-disk encryption and lock your screen.
- Intentional data destruction or withheld data by storage operators, or by anyone who holds your storage credentials. Independent secondary backups are recommended.
- Rollback attacks where storage withholds the newest snapshots from a machine that has never seen them.
- Traffic analysis based on backup frequency, payload sizes and connection timing.

## Updates

`frost update` and automated scheduled updates validate releases using the following checks:

| Check | Mitigation |
|---|---|
| SSH signature validation on `checksums.txt` via pinned release key | Prevents tampered releases or compromised hosting infrastructure |
| SHA-256 verification of downloaded archive | Prevents corrupted or modified downloads |
| Monotonic version comparison against current version | Blocks rollback to older releases |
| Manifest platform verification | Prevents mismatched architectures or runtimes |
| Extraction path validation | Rejects path traversal, links, device nodes and excessive extraction sizes |
| Runtime execution check | Confirms the staged binary reports expected version numbers before activation |

Failed checks abort installation immediately.

The updater uses the public key compiled into `src/platform/signature.ts`. The same key is stored in `install/release-signing.pub`.

The only executable binary shipped in releases is the pinned Node.js runtime. On Windows, runtime binaries retain upstream Authenticode signatures from the OpenJS Foundation.

Installers and updaters obtain an OS-level installation lock, flush extracted files to disk and atomically update `current.json`.

## Local files

| File | Purpose | Default permissions |
|---|---|---|
| `key` | Recovery phrase | `0600` on POSIX |
| `ssh/frost_ed25519` | SFTP SSH client key | `0600` in `0700` directory on POSIX; restricted ACL on Windows |
| `config.toml` | Settings and credentials | `0600` on POSIX |
| `manifest-*.jsonl` | Chunk and file cache | `0600` on POSIX |
| `storage-*.json` | Target storage record | `0600` on POSIX |
| `update.json` | Update verification cache | `0600` on POSIX |
| `schedule-*.json` | Scheduler tracking state | `0600` on POSIX |
| `frost.log` | Scheduled backup log | `0600` on POSIX |

Files on Windows inherit permissions from the user profile, while the `ssh` directory is explicitly locked to the active user account. When `FROST_CONFIG_DIR` or `--config-dir` names a folder, `key` and `config.toml` are locked to that account too, because the folder may be open to others.

## Verifying downloads manually

To verify a release archive manually, download the archive, `checksums.txt` and `checksums.txt.sig` from the release page, and fetch `install/release-signing.pub` from the repository.

```sh
(
  set -e
  archive='frost_X.Y.Z_linux_amd64.tar.gz'
  printf 'frost-release %s\n' "$(cat release-signing.pub)" > allowed_signers
  ssh-keygen -Y verify -f allowed_signers -I frost-release -n file -s checksums.txt.sig < checksums.txt
  selected_checksum=$(awk -v archive="$archive" '$2 == archive { line = $0; count++ } END { if (count != 1) exit 1; print line }' checksums.txt)
  printf '%s\n' "$selected_checksum" | shasum -a 256 -c -
)
```

Successful validation outputs `Good "file" signature` and confirms the archive checksum.

## Recommendations

- Store your recovery phrase in a password manager or physical safe.
- Test your recovery phrase periodically using `frost key verify`.
- Restrict S3 credentials to the single backup bucket. Use dedicated, restricted user accounts for SFTP storage.
- Keep at least one backup replica offsite.
- Monitor `frost status` and investigate verification warnings promptly.