export function pluginBrowserEntry(entry: string, pageHref: string): string {
  const page = new URL(pageHref);
  const remote = new URL(entry, page);
  const desktopOrigin =
    (page.protocol === "t3code:" || page.protocol === "t3code-dev:") &&
    remote.protocol === page.protocol &&
    remote.host === page.host;
  if (
    (remote.protocol !== "http:" && remote.protocol !== "https:" && !desktopOrigin) ||
    remote.username !== "" ||
    remote.password !== ""
  ) {
    throw new Error(
      "Plugin artifacts must use HTTP, HTTPS, or the desktop origin without credentials.",
    );
  }
  return remote.href;
}
