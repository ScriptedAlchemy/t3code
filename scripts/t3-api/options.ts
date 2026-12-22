import { appRemoteEntry, appRemoteName } from "@t3tools/plugin-api/federation";

/** Where the built web client holds the remote. The server serves it at the same path. */
export const T3_API_CLIENT_PATH = `federation/${appRemoteName}`;

export interface HostShare {
  readonly name: string;
  readonly requiredVersion: string | false;
}

/** The web app is one host. On Node, each kind of plugin loads into a host with its own shares. */
export interface HostShares {
  readonly web: ReadonlyArray<HostShare>;
  readonly node: Readonly<
    Record<"feature" | "provider" | "secret-provider", ReadonlyArray<HostShare>>
  >;
}

interface PluginOptions {
  readonly name: string;
  readonly exposes: Record<string, string>;
  readonly target?: "web" | "node";
  /** The kind of plugin. It only matters on Node. */
  readonly host?: keyof HostShares["node"];
  /**
   * Resolves a package from the plugin's own directory. A plugin that bundles an Effect module the
   * host does not share needs it, because that module imports the rest of Effect by relative path.
   */
  readonly resolve?: (request: string) => string;
  readonly remotes?: Record<string, string>;
  readonly shared?: Record<string, object>;
  readonly [option: string]: unknown;
}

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
  (shares: HostShares) =>
  ({ target = "web", host = "feature", resolve, remotes, shared, ...options }: PluginOptions) => ({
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
