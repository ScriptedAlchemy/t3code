import { validateManifestUrl } from "@t3tools/plugin-api/release";

export function pluginBrowserEntry(entry: string, pageHref: string): string {
  const page = new URL(pageHref);
  const remote = new URL(entry, page);
  // Electron serves the app from its own privileged origin, which is as trusted as the bundle.
  const desktopOrigin =
    (page.protocol === "t3code:" || page.protocol === "t3code-dev:") &&
    remote.protocol === page.protocol &&
    remote.host === page.host;
  validateManifestUrl(remote.href, {
    allowOrigins: desktopOrigin ? [remote.origin] : [],
  });
  return remote.href;
}
