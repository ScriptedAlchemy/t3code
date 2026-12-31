// apps/desktop/src/backend/DesktopOwnServer.tla.ts model-checks this, so it imports nothing.

/** Whether a request already goes to the primary's current address. */
export const keepsRequestAddress = <Origin>(
  requestOrigin: Origin,
  currentOrigin: Origin,
  resolvedOrigin: () => Origin,
): boolean => requestOrigin === currentOrigin || requestOrigin === resolvedOrigin();
