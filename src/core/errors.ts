// Provides helpers for errors of unknown type, covering their message, errno code and underlying causes. The modules
// the `getfrost` npm package copies (see `tools/npm-package.mjs`) can't import this file, so they keep their own casts.

// Returns the message of anything thrown.
export const errorMessage = (e: unknown): string => (e instanceof Error ? e.message : String(e));

// Returns anything thrown as an `Error`.
export const asError = (e: unknown): Error => (e instanceof Error ? e : new Error(String(e)));

// Returns the errno code of a Node.js system error, such as `ENOENT`.
export const errorCode = (e: unknown): string | undefined => (e as NodeJS.ErrnoException)?.code;

// Reports whether a non-blocking lock failed because something else holds it.
export const lockBusy = (e: unknown): boolean => ['EAGAIN', 'EBUSY', 'EWOULDBLOCK'].includes(errorCode(e) ?? '');

// Yields the error, then each cause behind it in turn.
export function* causes(e: unknown): Generator<unknown> {
  for (let reason = e; reason; reason = (reason as Error).cause) yield reason;
}
