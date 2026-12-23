import { appRemoteEntry, appRemoteName } from "@t3tools/plugin-api/federation";
import type { federation, HostShares, PluginOptions } from "./types/build.ts";

/** Where the built web client holds the remote. The server serves it at the same path. */
export const T3_API_CLIENT_PATH = `federation/${appRemoteName}`;

// A plugin needs only the shared packages it uses, so some may not be installed.
const resolved = (name: string, resolve: PluginOptions["resolve"]) => {
  try {
    return resolve ? [resolve(name)] : [];
  } catch {
    return [];
  }
};

/** Makes `t3_api/build`'s `federation`, which returns options for the standard Module Federation plugin. */
export const makeFederation =
  (shares: HostShares): typeof federation =>
  ({ target = "web", host = "feature", resolve, remotes, shared, ...options }) => ({
    filename: "remoteEntry.js",
    dts: false,
    ...options,
    remotes: { [appRemoteName]: `${appRemoteName}@${appRemoteEntry}`, ...remotes },
    shared: {
      ...Object.fromEntries(
        (target === "web" ? shares.web : shares.node[host]).flatMap(({ name, requiredVersion }) => {
          const config = {
            shareKey: name,
            import: false,
            singleton: true,
            strictVersion: true,
            requiredVersion,
          };
          return [name, ...resolved(name, resolve)].map((key) => [key, config]);
        }),
      ),
      ...shared,
    },
  });
