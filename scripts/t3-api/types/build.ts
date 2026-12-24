/** The published types of `t3_api/build`. A plugin's type check reads this file alone. */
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

export interface PluginOptions {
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

export interface FederationOptions {
  readonly name: string;
  readonly exposes: Record<string, string>;
  readonly filename: string;
  readonly dts: false;
  readonly remotes: Record<string, string>;
  readonly shared: Record<string, object>;
}

/** The T3 Code build these files came from. */
export declare const release: {
  readonly version: string;
  readonly hostApiVersion: string;
  readonly effectVersion: string;
  readonly reactVersion: string;
  readonly effectPatchSha256: string | null;
  readonly apiDigest: string;
};

/** Returns options for the standard Module Federation plugin. */
export declare const federation: (options: PluginOptions) => FederationOptions;
