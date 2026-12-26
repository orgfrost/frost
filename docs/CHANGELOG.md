# Changelog

Notable changes to Frost, newest release first.

## v0.1.1

### Added

- **Deleting snapshots is possible now.** Run `frost delete` with a snapshot's ID, or press `[x]` in the snapshot browser. Frost shows how much space it frees and asks first. Update Frost on every computer that shares the storage before you delete anything, because v0.1.0 can't open it afterwards.
- **Frost can clear out old snapshots after each backup.** Set how many daily, weekly and monthly snapshots to keep, for example with `frost config set keep.daily 7`. It's off until you do, and only covers the computer you set it on.
- **A failed scheduled backup provides a notification.** It gives the reason and appears at most once a day until a backup works. Turn it off with `frost config set notify.failed false`.
- **The snapshot browser can now find files by name.** Open a snapshot, press `[/]` and type part of a name, then press `[enter]` to go to the file.
- **`frost status --json` prints your backups' status for scripts.** It includes the last backup, the next one, the latest health check and every snapshot.
- **You can limit how fast Frost uploads.** Set a speed in megabits per second with `frost config set upload.limit 20`.

### Improved

- **Computers that share storage keep their snapshots apart.** `latest` and times like `yesterday` now mean the computer you're using, and `frost status` shows which computer took each snapshot. To restore from another one, add its name with `frost restore --computer`.

## v0.1.0

### Added

- Sic partum.