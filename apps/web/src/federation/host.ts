import { getInstance } from "@module-federation/runtime";

export async function loadRemoteModule<T>({ entry, expose }: { entry: string; expose: string }) {
  const pageUrl = new URL(window.location.href);
  const remoteUrl = new URL(entry, pageUrl);
  const sameDesktopOrigin =
    (pageUrl.protocol === "t3code:" || pageUrl.protocol === "t3code-dev:") &&
    remoteUrl.protocol === pageUrl.protocol &&
    remoteUrl.host === pageUrl.host;
  if (
    (remoteUrl.protocol !== "http:" && remoteUrl.protocol !== "https:" && !sameDesktopOrigin) ||
    remoteUrl.username !== "" ||
    remoteUrl.password !== ""
  ) {
    throw new Error(
      "The remote must use HTTP, HTTPS, or the desktop application origin without credentials.",
    );
  }
  const federation = getInstance((instance) => instance.name === "t3_web_host");
  if (!federation) throw new Error("The web federation host has not initialized.");
  const name = `t3_remote_${encodeURIComponent(remoteUrl.href)}`;
  federation.registerRemotes([{ name, entry: remoteUrl.href }]);
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      federation.loadRemote<T>(`${name}/${expose.replace(/^\.\//, "")}`),
      new Promise<never>((_, reject) => {
        timeout = setTimeout(() => reject(new Error("Remote module loading timed out.")), 10_000);
      }),
    ]);
  } finally {
    clearTimeout(timeout);
  }
}
