import { ProviderInstallationError, downloadDistribution } from "@t3tools/plugin-api/installation";
import { PLUGIN_LOCK_FILE } from "@t3tools/plugin-api/registry";
import { validateRemoteProviderUrl } from "@t3tools/plugin-api/release";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { readRemotePluginFile } from "./remoteFeatureCompanion.ts";
import { pluginWriteError } from "./pluginArtifactStore.ts";

/** What a registry said it offers, so an artifact cannot install another plugin in its place. */
export interface ExpectedRelease {
  readonly pluginId: string;
  readonly releaseId: string;
  /** Another registry, publisher or local copy supplied the installed release. */
  readonly changesSource?: boolean;
  /** The registry that lists it. Its install record is finished only after the install. */
  readonly registry?: {
    readonly registryUrl: string;
    readonly registryName: string;
    readonly publisher?: string;
  };
  /** The installed release is turned off, and an update must not turn it on. */
  readonly keepDisabled?: boolean;
  /** The user chose to install it. Unset for an update, a repair or the CLI. */
  readonly firstInstall?: boolean;
}

// `C:\store` parses as a URL, so only an explicit `scheme://` selects a publisher.
export const isPluginUrl = (source: string) => /^[a-z][a-z\d+.-]*:\/\//i.test(source);

export const requireExpectedRelease = (
  release: ExpectedRelease,
  expected: ExpectedRelease | undefined,
) =>
  expected === undefined ||
  (release.pluginId === expected.pluginId && release.releaseId === expected.releaseId)
    ? Effect.void
    : Effect.fail(
        new ProviderInstallationError({
          problem: `The source lists  ${expected.pluginId} ${expected.releaseId}, but the download is ${release.pluginId} ${release.releaseId}.`,
        }),
      );

/** The local directory of a packed distribution. A URL is downloaded for the caller's scope. */
export const localDistribution = Effect.fn("PluginDistribution.local")(
  function* (source: string, pin: string) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    if (!isPluginUrl(source)) return path.resolve(source);
    const base = yield* Effect.try({
      try: () => {
        const url = new URL(validateRemoteProviderUrl(source));
        if (url.search) throw new Error("Unexpected query.");
        if (url.pathname.endsWith("/" + PLUGIN_LOCK_FILE)) return new URL("./", url);
        if (!url.pathname.endsWith("/")) url.pathname += "/";
        return url;
      },
      catch: () =>
        new ProviderInstallationError({
          problem: "Use an HTTPS address of a packed plugin, without credentials or a query.",
        }),
    });
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-plugin-" });
    yield* downloadDistribution(directory, pin, (file, limit, exactSize) =>
      readRemotePluginFile(new URL(file, base), limit, { exactSize }),
    );
    return directory;
  },
  Effect.mapError((cause) =>
    cause._tag === "PlatformError"
      ? pluginWriteError("Cannot save the downloaded plugin.", cause)
      : new ProviderInstallationError({
          problem: `${cause.problem} Check for updates before retrying. If the problem persists, contact the publisher.`,
          cause,
        }),
  ),
);
