/**
 * Resolves once the desktop app's own server is ready. Do not keep the result: during an outage
 * another app's server may answer on the port, and only the desktop app knows.
 */
export async function readDesktopPrimaryBearerToken(): Promise<string | null> {
  if (typeof window === "undefined") return null;
  return (await window.desktopBridge?.getLocalEnvironmentBearerToken()) ?? null;
}
