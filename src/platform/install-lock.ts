// Opens the installation folder through trusted, retained handles and holds the OS lock that keeps the installer and
// updater from running at the same time. Both use it to delete old versions before they let go of the lock.

import { readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import {
  backend,
  existing,
  openRoot,
  sameFile,
  trustedAncestorLink,
  type RootDirectory,
  type RootFile,
} from './fs-root.js';

export const errBusy = new Error('another Frost update is already running');

// Opens (and optionally creates) the installation folder as a retained handle. Windows refuses any link on the way. On
// POSIX every component, not only links, must pass the trusted ancestor check, and the folder itself must belong to
// root or us and not be writable by group or others.
export async function installationDirectory(name: string, create = false): Promise<RootDirectory> {
  if (process.platform === 'win32') return openRoot(name, { create, mode: 0o700 });
  const native = await backend();
  const uid = process.getuid?.();
  let absolute = path.resolve(name);
  let volume = path.parse(absolute).root;
  let current = volume;
  let links = 0;
  let parts = absolute.slice(volume.length).split(path.sep).filter(Boolean);
  let directory = native.openRoot(volume);

  try {
    while (parts.length) {
      const component = parts.shift()!;
      const parent = directory.stat();
      const info = existing(directory, component);
      // A missing entry stands in as ours, so only its parent is checked.
      if (!trustedAncestorLink(info ?? { uid: uid ?? 0 }, parent, uid))
        throw new Error(path.join(current, component) + ' is in an untrusted installation folder');

      // Following a trusted link restarts the walk at the target's volume root.
      if (info?.isSymbolicLink()) {
        if (++links > 40) throw new Error('too many links in ' + name);
        absolute = path.resolve(current, directory.readlink(component));
        volume = path.parse(absolute).root;
        parts = [...absolute.slice(volume.length).split(path.sep).filter(Boolean), ...parts];
        directory.close();
        directory = native.openRoot(volume);
        current = volume;
        continue;
      }

      // Rechecks the opened folder to catch any swap between `lstat` and `open`.
      const next = directory.openDirectory(component, { create, mode: 0o700 });
      try {
        const opened = next.stat();
        if (!trustedAncestorLink(opened, parent, uid) || (info && !sameFile(info, opened)))
          throw new Error(path.join(current, component) + ' changed while opening the installation folder');
      } catch (error) {
        next.close();
        throw error;
      }
      directory.close();
      directory = next;
      current = path.join(current, component);
    }

    // Unlike its ancestors, the installation folder gets no sticky-bit exception.
    const info = directory.stat();
    if ((info.uid !== 0 && info.uid !== uid) || info.mode & 0o022)
      throw new Error(name + ' is an untrusted installation folder');
    return directory;
  } catch (error) {
    directory.close();
    throw error;
  }
}

// Calling the lock releases it. `check()` confirms the path still names the folder that was locked.
interface InstallationLock {
  (): Promise<void>;
  check(): Promise<void>;
}

// Takes a strict exclusive lock on `.frost-update.lock` inside the installation root and keeps the root handle open
// until release. A lock held elsewhere throws `errBusy`.
export async function installationLock(root: string): Promise<InstallationLock> {
  const directory = await installationDirectory(root, true);
  const original = directory.stat();
  let file: RootFile | undefined;
  try {
    file = directory.open('.frost-update.lock', { read: true, write: true, create: true, mode: 0o600 });
    file.lock(true);
  } catch (error) {
    try {
      file?.close();
    } finally {
      directory.close();
    }
    if (['EBUSY', 'EAGAIN', 'EWOULDBLOCK'].includes((error as NodeJS.ErrnoException).code ?? '')) throw errBusy;
    throw error;
  }

  const held = file;
  return Object.assign(
    async () => {
      // Closing the file releases the OS lock.
      try {
        held.close();
      } finally {
        directory.close();
      }
    },
    {
      // Reopens the root by path and compares its identity with the folder that was locked.
      check: async () => {
        if (!directory.stat().isDirectory()) throw new Error('installation root changed while installing');
        const current = await installationDirectory(root);
        try {
          if (!sameFile(original, current.stat())) throw new Error('installation root changed while installing');
        } finally {
          current.close();
        }
      },
    },
  );
}

// Deletes what earlier installs and updates left behind, once a new version is active and while the lock is held. The
// version before it stays, because a process still running it loads some of its scripts as it goes. Anything that can't
// be deleted waits for the next update.
export async function removeOldVersions(root: string, version: string, previous: unknown): Promise<void> {
  const remove = async (folder: string, old: (name: string) => boolean) => {
    for (const entry of await readdir(folder, { withFileTypes: true }).catch(() => []))
      if (entry.isDirectory() && old(entry.name))
        await rm(path.join(folder, entry.name), { recursive: true, force: true }).catch(() => {});
  };
  await remove(root, name => /^\.frost-(?:update|install)-/.test(name));

  // Without a different version recorded before this one, there's no telling which other version may still be running.
  if (typeof previous === 'string' && previous !== version)
    await remove(path.join(root, 'versions'), name => /^v\d/.test(name) && name !== version && name !== previous);
}
