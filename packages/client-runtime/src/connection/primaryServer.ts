// apps/desktop/src/backend/DesktopOwnServer.tla.ts model-checks these, so this file imports nothing.

/** A server can move, so the platform's current address beats the saved one. */
export const primaryAddress = <Address>(current: Address | undefined, saved: Address): Address =>
  current ?? saved;

/** A restarted server can move, and refuses the token of the server before it. */
export const isSameLocalServer = <Address>(
  current: { readonly httpBaseUrl: Address; readonly token: string | undefined },
  used: { readonly httpBaseUrl: Address; readonly token: string },
): boolean => current.httpBaseUrl === used.httpBaseUrl && current.token === used.token;
