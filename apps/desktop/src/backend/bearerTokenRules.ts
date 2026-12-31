// DesktopSharedHomeToken.tla.ts and DesktopTokenAfterExit.tla.ts model-check these functions, so
// this file imports nothing at runtime.

/**
 * Nothing tells this app when a server it did not start has stopped, and a challenge for each of a
 * page's requests would pass the server's limit. A token sent to another program within this time
 * is worthless: the home's next server refuses it.
 */
const SHARED_HOME_PASS_MS = 1_000;

/** Names one server process at one port. */
export const serverKey = (pid: number | undefined, port: number | string): string =>
  `${pid}:${port}`;

/** A challenge a shared home's server passed. */
export interface SharedHomePass {
  readonly server: string;
  readonly until: number;
}

export const hasSharedHomePass = (passed: SharedHomePass, server: string, now: number): boolean =>
  passed.server === server && now < passed.until;

/** The pass a challenge's outcome earns, if any. */
export const sharedHomePassAfter = (
  signed: boolean,
  server: string,
  now: number,
): SharedHomePass | undefined =>
  signed ? { server, until: now + SHARED_HOME_PASS_MS } : undefined;

interface OwnToken {
  readonly token: string;
  readonly server: string;
  readonly refreshAtMs: number;
}

// A server refuses the tokens of the one before it, so a token belongs to one process.
export const canReuseOwnToken = (cached: OwnToken, server: string, now: number): boolean =>
  cached.server === server && now < cached.refreshAtMs;

/** Undefined when the server was replaced while it answered the login. */
export const tokenAfterLogin = (session: OwnToken, serverNow: string): string | undefined =>
  serverNow === session.server ? session.token : undefined;
