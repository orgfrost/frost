// Encodes SSH wire format types, shared by SFTP packets and OpenSSH key files: big-endian integers and byte strings
// prefixed with their length. `platform/signature.ts` reads the same format and keeps its own copy, since the
// `getfrost` npm package ships it without this file.

// Writes a 32-bit unsigned integer.
export function u32(value: number): Buffer {
  const b = Buffer.allocUnsafe(4);
  b.writeUInt32BE(value);
  return b;
}

// Writes a 64-bit unsigned integer from a safe integer.
export function u64(value: number): Buffer {
  const b = Buffer.allocUnsafe(8);
  b.writeBigUInt64BE(BigInt(value));
  return b;
}

// Writes a string or bytes, prefixed with their length as a `u32`.
export function sshString(value: string | Buffer): Buffer {
  const data = typeof value === 'string' ? Buffer.from(value) : value;
  return Buffer.concat([u32(data.length), data]);
}
