// Picks the storage client for the backend named in config.toml. Each client lives in its own file and follows the
// contract in storage.ts. Creating a client does no I/O.

import { backendNames, sshKeyPath, type Storage } from './config.js';
import { LocalBackend } from './local.js';
import { defaultPermafrostURL, PermafrostBackend } from './permafrost.js';
import { S3Backend } from './s3.js';
import { SFTPBackend } from './sftp.js';
import type { Backend } from './storage.js';

export function newBackend(storage: Storage): Backend {
  switch (storage.backend) {
    case 's3':
      return new S3Backend(storage.s3);
    case 'permafrost':
      return new PermafrostBackend(storage.permafrost.url || defaultPermafrostURL, storage.permafrost.token);
    case 'sftp':
      return new SFTPBackend(storage.sftp, { identity: sshKeyPath() });
    case 'local':
      return new LocalBackend(storage.local);
    default:
      throw new Error(`unknown storage.backend ${JSON.stringify(storage.backend)} (${backendNames})`);
  }
}
