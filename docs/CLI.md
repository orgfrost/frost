# CLI reference

Frost has eight commands. Every command accepts `--config-dir <dir>` to override the default configuration directory and `-h` (`--help`) to print usage details. `frost --version` prints the installed version.

## Installation

Releases include their own runtime, so you don't need Node.js unless you install through npm or pnpm.

On macOS and Linux:

```sh
curl -fsSL https://getfro.st/install.sh | sh
```

On Windows, in PowerShell:

```powershell
irm https://getfro.st/install.ps1 | iex
```

The installers check the release signature and checksum, install Frost for your user and put a `frost` command on your `PATH`.

| Installer | Requirements | Default launcher path |
|---|---|---|
| `install.sh` | `curl` or `wget`, OpenSSH 8.1+ `ssh-keygen` | `/usr/local/bin` if writable, otherwise `~/.local/bin`. Git Bash uses `~/bin` |
| `install.ps1` | Windows PowerShell 5.1 or PowerShell 7 | `%LocalAppData%\frost\bin` (added to user `PATH`) |

Windows has no `ssh-keygen` signature check, so `install.ps1` verifies the release with its own OpenJS-signed `node.exe` and needs nothing else installed.

Set `FROST_INSTALL_DIR` to choose a custom launcher directory, or `FROST_VERSION` to install a specific release (for example, `$env:FROST_VERSION = 'v0.1.0'`).

| Platform | Supported architectures | Application directory |
|---|---|---|
| macOS | `amd64`, `arm64` | `~/Library/Application Support/frost/app` |
| Linux | `amd64`, `arm64` | `${XDG_DATA_HOME:-~/.local/share}/frost/app` |
| Windows | `amd64`, `arm64` | `%LocalAppData%\frost\app` |

### npm and pnpm

```sh
npm install -g getfrost
pnpm add -g getfrost
```

The `getfrost` package needs Node.js 22 or newer. Its first run downloads and verifies the matching release and installs it in the application directory above. Later commands go straight to the installed Frost.

### Manual installation

Download the archive for your platform from the [latest release](https://github.com/orgfrost/frost/releases/latest) and verify its signature before extraction. Then run the installer from the unpacked folder.

On macOS or Linux:

```sh
./runtime/bin/node install.mjs "$PWD" "$HOME/.local/bin"
```

On Windows:

```powershell
.\runtime\bin\node.exe .\install.mjs "$PWD" "$env:LOCALAPPDATA\frost\bin"
```

## `frost init`

`frost init` starts an interactive setup wizard in the terminal:

| Step | Options |
|---|---|
| Storage | Permafrost, S3-compatible service, Self-hosted (SFTP) or Local drive |
| Folders | The folders to back up, with no duplicates or folders inside another one |
| Skip | File patterns and folder names to ignore, starting from the default exclusions |
| Schedule | Backup frequency, or disabled |
| Recovery phrase | For new storage, a 24-word phrase to write down and confirm. For existing backups, their phrase |
| Review | Summary of all selections. Press `[s]` to save |

Setup tests the storage with a write, a read and a conditional create, and goes back to the storage questions if anything fails.

When piped, `frost init` runs non-interactively, accepting one input per line.

### Self-hosted storage

Self-hosted storage connects to an SSH server running SFTP, such as a Linux server or a NAS, or a Mac or Windows PC with SSH turned on. Setup prompts for the connection target (`user@hostname` or an SSH config `Host`) and repository directory.

Frost makes its own SSH key at `~/.config/frost/ssh/frost_ed25519`, so scheduled backups don't need your SSH agent or a password. Setup offers two ways to add it to the server:

| Option | Behaviour |
|---|---|
| Automatic install | ssh logs in once with your password and adds Frost's key to `~/.ssh/authorized_keys`, restricted so it can't forward connections or open a terminal |
| Manual install | Displays the public key path so you can append it to the remote server manually |

### Local drive storage

Local drive storage targets an absolute path on a mounted internal or external volume (for example, `/Volumes/Backup/frost` or `E:\frost`). Setup creates the last folder in that path if it's missing.

Frost only creates that folder during setup, so an unplugged drive can't send backups to the disk underneath. Scheduled runs wait a few minutes for a missing drive before they fail.

### Storage compatibility

Frost needs storage that can create an object only when it doesn't exist yet, which stops two machines from overwriting each other's snapshots. Setup tests this and refuses storage that can't do it.

| Storage | Requirement |
|---|---|
| Self-hosted | Hard links via `hardlink@openssh.com`, on ext4, Btrfs, XFS, ZFS, APFS or NTFS |
| Local drive | A filesystem that supports no-replace renames or hard links |
| Permafrost | Always supported |
| S3-compatible | Conditional uploads (`If-None-Match: *`), which not every provider supports |

| S3 provider | Conditional PUT support status |
|---|---|
| Amazon S3 | Supported |
| Cloudflare R2 | Supported |
| Ceph (RGW) | Supported in modern releases |
| SeaweedFS | Supported |
| MinIO | Supported |
| Backblaze B2 | Unsupported (missing `If-None-Match` on upload) |
| Wasabi | Unsupported |
| Garage | Unsupported |

## `frost backup`

Backs up configured paths, uploading only data that changed. Unchanged states save no new snapshot.

| Flag | Description |
|---|---|
| `-n`, `--dry-run` | Scans and lists changed files without uploading data or writing snapshots |
| `--path <dir>` | Backs up the specified directory instead of configured paths. Repeatable |
| `--exclude <pattern>` | Appends an exclusion pattern for this run. Repeatable |
| `--no-verify` | Skips post-backup spot verification |

After saving a snapshot, Frost downloads and validates a random sample of chunks (`verify.sample`). If verification finds a new problem, `frost backup` exits with status `1`. Problems that an earlier check already reported show as a warning on every backup until they're repaired.

In an interactive terminal, `frost backup` asks for confirmation if a scheduled backup is due within an hour or completed within the previous hour.

### What's backed up

Frost backs up regular files, directories and symbolic links, preserving modification times and POSIX permissions. Sockets, pipes, devices and unfinished restore files (`.frost-partial-*`) are skipped, and extended attributes and access control lists aren't kept.

### Error handling

| Scenario | Engine response |
|---|---|
| A file or folder inside a backed-up folder can't be read | It's skipped and counted in the snapshot, and the backup continues |
| A configured folder is missing | The rest are backed up, with a warning |
| Every configured folder is missing | The backup fails |
| A file changes while it's read | It's read again at the end. If it's still changing, the snapshot keeps its previous copy or warns |

On macOS, scheduled backups need Full Disk Access for the bundled Node.js binary (`~/Library/Application Support/frost/app/runtime/bin/node`) to read protected locations like Documents, Desktop and Mail. Files stored only in iCloud are skipped rather than downloaded.

## `frost restore [snapshot] [paths...]`

Restores files from a snapshot. Running without arguments in a terminal opens the snapshot browser.

### Picking a snapshot

Snapshot identifiers use two BIP39 words and a four-character suffix (for example, `maple-absurd-3f1c`).

| Input format | Target snapshot |
|---|---|
| `latest` | This computer's newest snapshot |
| `maple-absurd-3f1c` | Specific snapshot ID or unambiguous prefix |
| `3 days ago`, `12h`, `2w` | Newest snapshot prior to that relative time |
| `yesterday`, `today` | Newest snapshot recorded by the end of that day |
| `2026-09-20`, `2026-09-20 14:30` | Newest snapshot recorded at or before that timestamp |

Passing paths limits the restore to those specific files or directories.

### Several computers

Computers that share storage and a recovery phrase share one list of snapshots. `latest` and times select this computer's snapshots, and an ID selects any computer's.

| Situation | Selected snapshot |
|---|---|
| `--computer <name>` | Only that computer's, for IDs too. A name without its domain works when it matches one computer |
| This computer has no snapshots and one other computer does | The other computer's |
| This computer has no snapshots and several others do | None. The error lists their names |

Computers are told apart by hostname, ignoring case. After a rename, a computer still recognizes the last snapshot it saved, and others with the same old name, until it saves one under the new name. Computers with the same hostname count as one, which is usual for Windows and WSL on the same PC.

The restore output names the computer when the storage holds several, and `--overwrite` warns when the snapshot isn't from this one.

### Destination modes

Choose one destination flag:

| Flag | Browser option | Description |
|---|---|---|
| `--beside` | Beside originals | Restores into `frost-restore-<id>` adjacent to original files |
| `--to <dir>` | Elsewhere | Restores into `frost-restore-<id>` inside the specified directory |
| `--overwrite` | Overwrite | Replaces existing files in their original locations |

Use `-y` or `--yes` to skip confirmation prompts when using `--overwrite`.

### Overwriting

`--overwrite` requires snapshots from a compatible OS. Files that already match the snapshot aren't downloaded again. Restores refuse to write through an unsafe link above a destination, as [Native filesystem operations](ARCHITECTURE.md#native-filesystem-operations) explains.

### Items that can't be restored

A file whose data storage has lost or damaged is left out, and so is a link this system refuses to create. Frost restores everything else, lists each item with the reason and exits with status `1`. With `--overwrite`, the file already there stays as it is.

A snapshot whose header is damaged is left out of `frost restore`, `frost status` and `frost browse` with a warning.

### Interrupted restores

If a restore stops, Frost prints the command that resumes it. The rerun skips files that are already done and continues a partial file from its last good chunk. A restore folder keeps a `.frost-restore` marker until the restore finishes.

## `frost status`

Displays repository configuration, key fingerprints, storage use, scheduler state, verification history and the 10 most recent snapshots.

| Flag | Description |
|---|---|
| `--verify` | Checks a sample of chunks now and compares the chunk list with storage |
| `-a`, `--all` | Lists all snapshots in storage |

When several computers share the storage, a `computer` column names the one that took each snapshot, and the `protected` row counts only this computer's. Narrow terminals leave out the `new` column to make room.

## `frost browse`

Opens the interactive terminal snapshot browser.

| Screen | Keys |
|---|---|
| Home | `[enter]` Browse, `[r]` Refresh |
| Snapshots | `[enter]` Open snapshot, `[d]` Diff with the same computer's previous snapshot, `[m]` Mark snapshot, `[d]` Diff against marked |
| Files | `[enter]` Open folder, `[←]` Parent folder, `[space]` Toggle selection, `[a]` Select/unselect all, `[c]` Clear selection, `[r]` Restore |
| Restore | `[1]` `[2]` `[3]` Select destination mode, `[enter]` Confirm restore, `[y]` Confirm overwrite, `[esc]` Cancel |
| Global | `[h]` Help, `[s]` Settings, `[v]` Toggle fingerprint, `[esc]` Back, `[q]` Quit |

## `frost update`

Downloads and installs the latest Frost release.

| Flag | Description |
|---|---|
| `--check` | Checks for newer releases without downloading |

The updater checks the release signature and checksum and tests the new version before switching to it. Settings, keys and manifests remain untouched.

### Automatic updates

After scheduled backups, Frost checks for a new release at most every 20 hours and installs it while `update.auto` is on. A release already found by `frost update --check` installs without waiting for the next check. With `update.auto` set to `false`, only `frost update` installs updates.

## `frost config`

Inspects and updates configuration settings.

| Command | Description |
|---|---|
| `frost config` | Prints all settings. Secrets are masked unless `--show-secrets` is passed |
| `frost config get <key>` | Prints the value of a specific setting |
| `frost config set <key> <values...>` | Updates a setting and applies scheduler updates |
| `frost config edit [editor]` | Opens `config.toml` in `$VISUAL`, `$EDITOR` or the default system editor |

### Editing config.toml directly

You can edit `config.toml` in any text editor. The next CLI command applies changes:

- Modifying `schedule.*` updates or removes the operating system scheduled job.
- A changed storage location is checked the first time a command uses it.

### Settings

| Key | Default | Description |
|---|---|---|
| `paths` | | Directories included in backups |
| `exclude` | Standard system patterns | Patterns or absolute paths to ignore |
| `schedule.enabled` | `true` | Enables background scheduled runs |
| `schedule.every` | `daily` | `hourly`, `2h`, `3h`, `4h`, `6h`, `8h`, `12h`, `daily` or `weekly` |
| `schedule.time` | `15:00` | Local run time (`HH:MM`). Interval schedules offset from this time |
| `schedule.day` | `sunday` | Day of week for weekly schedules |
| `schedule.catch_up` | `true` | Runs missed backups after system wakes from sleep or boot |
| `verify.sample` | `20` | Number of chunks validated after backup. Set `0` to disable |
| `update.auto` | `true` | Installs verified updates after scheduled runs |
| `storage.backend` | | `permafrost`, `s3`, `sftp` or `local` |
| `storage.sftp.host` | | SSH hostname or SSH config host alias |
| `storage.sftp.port` | `0` | Port (`0` uses SSH config or port 22) |
| `storage.sftp.path` | `frost` | Destination folder on the remote server |
| `storage.local.path` | | Absolute path on target drive |
| `storage.s3.endpoint` | | S3 endpoint hostname or URL |
| `storage.s3.region` | | S3 region identifier |
| `storage.s3.bucket` | | S3 bucket name |
| `storage.s3.prefix` | `frost` | Object prefix inside the bucket |
| `storage.s3.access_key_id` | | AWS access key |
| `storage.s3.secret_access_key` | | AWS secret key |
| `storage.s3.insecure` | `false` | Disables TLS when endpoint lacks a scheme (local testing only) |
| `storage.permafrost.url` | | Custom Permafrost API URL |
| `storage.permafrost.token` | | Permafrost bearer access token |

### Moving backups

To move your backups, copy the whole repository folder (`frost.repo`, `chunks/`, `snapshots/` and `trees/`) to the new place. Then point Frost at it with `frost config set` or `frost init`. `frost config set` checks that the new location holds the same repository and that your key opens it before saving.

### Environment variables

| Variable | Overrides |
|---|---|
| `FROST_S3_ACCESS_KEY_ID`, `AWS_ACCESS_KEY_ID` | `storage.s3.access_key_id` |
| `FROST_S3_SECRET_ACCESS_KEY`, `AWS_SECRET_ACCESS_KEY` | `storage.s3.secret_access_key` |
| `FROST_PERMAFROST_TOKEN` | `storage.permafrost.token` |
| `FROST_CONFIG_DIR` | Configuration directory path |
| `FROST_CACHE_DIR` | Cache directory path |

Environment variables override values in memory and are never written to `config.toml`.

## `frost key <show | verify | import>`

| Subcommand | Description |
|---|---|
| `show` | Displays the 24-word recovery phrase after typing `show` |
| `verify` | Validates a typed recovery phrase against the active key and storage |
| `import` | Installs an existing recovery phrase, validating it against storage |

## Files

| Purpose | macOS and Linux | Windows |
|---|---|---|
| Configuration | `~/.config/frost/config.toml` | `%AppData%\frost\config.toml` |
| Key file | `~/.config/frost/key` | `%AppData%\frost\key` |
| SFTP SSH key | `~/.config/frost/ssh/frost_ed25519` | `%AppData%\frost\ssh\frost_ed25519` |
| Manifest cache | `~/.cache/frost/manifest-<repo>.jsonl` | `%LocalAppData%\frost\manifest-<repo>.jsonl` |
| Storage record | `~/.cache/frost/storage-<config>.json` | `%LocalAppData%\frost\storage-<config>.json` |
| Update cache | `~/.cache/frost/update.json` | `%LocalAppData%\frost\update.json` |
| Schedule log | `~/.cache/frost/schedule-<config>.json` | `%LocalAppData%\frost\schedule-<config>.json` |
| Run log file | `~/.cache/frost/frost.log` | `%LocalAppData%\frost\frost.log` |

## Scheduled jobs

| Operating system | Scheduler | Location |
|---|---|---|
| macOS | launchd | `~/Library/LaunchAgents/st.getfro.frost.plist` |
| Linux with systemd | systemd user timer | `~/.config/systemd/user/frost-backup.{service,timer}` |
| Linux without systemd | cron | crontab entry tagged `# frost-backup` |
| Windows | Task Scheduler | Task named `frost backup` |

Scheduled jobs run `frost backup --scheduled`, writing log messages to `frost.log` (or systemd journal) and checking for application updates.

### Missed runs

With `schedule.catch_up` on, a backup missed while the computer was asleep or off runs once when it's back, however many runs it missed. Scheduled runs also wait up to five minutes for the network and up to an hour for another Frost process to finish.

## Exit codes

Frost exits with code `0` on success and code `1` on error, including failed backups, new verification failures and restores that leave something out.
