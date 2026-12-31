import type {
  ModuleFederation,
  ModuleFederationRuntimePlugin,
  registerGlobalPlugins,
} from "@module-federation/runtime";

export const appRemoteName = "t3_api";
export const appRemoteEntry = "t3:plugin-api";
export const WEB_INSTALLED_PREFIX = "/federation/installed/";

interface AppModule {
  readonly module: string;
  /**
   * "host": a running host shares it, so a plugin can import it at run time.
   * "published": only the published remote has it, for builds, tests and types.
   */
  readonly node?: "host" | "published";
  readonly web?: "host" | "published";
}

/** Every public `t3_api/<name>`. The host and the published remote both read this table. */
export const appModules = {
  contracts: { module: "@t3tools/contracts", node: "host", web: "host" },
  release: { module: "@t3tools/plugin-api/release", node: "host", web: "host" },
  feature: { module: "@t3tools/plugin-api/feature", node: "host", web: "host" },
  "feature-domain": { module: "@t3tools/plugin-api/feature-domain", node: "host", web: "host" },
  "feature-services": { module: "@t3tools/plugin-api/feature-services", node: "host", web: "host" },
  "feature-client": { module: "@t3tools/plugin-api/feature-client", web: "host" },
  "feature-subscription": { module: "@t3tools/plugin-api/feature-subscription", web: "host" },
  ui: { module: "@t3tools/plugin-api/ui", web: "host" },
  "feature-server": { module: "@t3tools/plugin-api/feature-server", node: "host" },
  "feature-project-storage": {
    module: "@t3tools/plugin-api/feature-project-storage",
    node: "host",
  },
  "feature-generation": { module: "@t3tools/plugin-api/feature-generation", node: "host" },
  "feature-finalization": { module: "@t3tools/plugin-api/feature-finalization", node: "host" },
  "feature-state": { module: "@t3tools/plugin-api/feature-state", node: "host" },
  "feature-context": { module: "@t3tools/plugin-api/feature-context", node: "host" },
  "feature-thread-policy": { module: "@t3tools/plugin-api/feature-thread-policy", node: "host" },
  "feature-evidence": { module: "@t3tools/plugin-api/feature-evidence", node: "host" },
  "feature-preview": { module: "@t3tools/plugin-api/feature-preview", node: "host" },
  "feature-project-workers": {
    module: "@t3tools/plugin-api/feature-project-workers",
    node: "host",
  },
  "feature-skill-pack": { module: "@t3tools/plugin-api/feature-skill-pack", node: "host" },
  "feature-resources": { module: "@t3tools/plugin-api/feature-resources", node: "host" },
  "provider-preparation": { module: "@t3tools/plugin-api/provider-preparation", node: "host" },
  "provider-host": { module: "@t3tools/provider-core/server/ProviderHost", node: "host" },
  "cli-args": { module: "@t3tools/shared/cliArgs", node: "host" },
  "secret-provider-release": {
    module: "@t3tools/plugin-api/secret-provider-release",
    node: "host",
  },
  client: { module: "@t3tools/plugin-api/client", web: "published" },
  server: { module: "@t3tools/plugin-api/server", node: "published" },
  "usage-limit-source": { module: "@t3tools/plugin-api/usage-limit-source", node: "published" },
  sharing: { module: "@t3tools/plugin-api/sharing", node: "published" },
  "feature-release": { module: "@t3tools/plugin-api/feature-release", node: "published" },
  "feature-sharing": { module: "@t3tools/plugin-api/feature-sharing", node: "published" },
  "feature-installation": {
    module: "@t3tools/plugin-api/feature-installation",
    node: "published",
  },
  "ui-release": { module: "@t3tools/plugin-api/ui-release", node: "published" },
  "ui-sharing": { module: "@t3tools/plugin-api/ui-sharing", node: "published" },
  artifacts: { module: "@t3tools/plugin-api/artifacts", node: "published" },
  "surface-parity": {
    module: "@t3tools/plugin-api/surface-parity",
    node: "published",
    web: "published",
  },
} as const satisfies Record<string, AppModule>;

const isAppModule = (name: string): name is keyof typeof appModules =>
  Object.hasOwn(appModules, name);

export function appShareKey(moduleName: string) {
  if (!isAppModule(moduleName)) {
    throw new Error(`This host does not provide T3 API export './${moduleName}'.`);
  }
  return appModules[moduleName].module;
}

interface NestedRemote {
  readonly entry: string;
  readonly exposes: Set<string>;
}

// Each compiled remote creates its own Federation instance. Remember the manifest
// URL before its entry runs, so a child resolves against its parent even on the
// Node artifact server's random port and Electron's custom protocol.
const hosts = new WeakSet<ModuleFederation>();
const containers = new Map<
  string,
  {
    host: ModuleFederation;
    manifest: string;
    remotes: ReadonlyMap<string, NestedRemote> | undefined;
  }
>();

function installedRemotes(host: ModuleFederation, manifest: string) {
  // The snapshot collapses imports by container and can gain dynamic remotes.
  // Only the original manifest records which exports this parent may import.
  const source = host.snapshotHandler.manifestCache.get(manifest);
  if (!source) throw new Error("Missing verified federation manifest.");
  const remotes = new Map<string, NestedRemote>();
  for (const remote of source.remotes ?? []) {
    const { federationContainerName: name, moduleName } = remote;
    if (!("entry" in remote)) throw new Error("Missing nested remote entry.");
    const binding = remotes.get(name) ?? { entry: remote.entry, exposes: new Set<string>() };
    binding.exposes.add(moduleName === "." ? "." : `./${moduleName}`);
    remotes.set(name, binding);
  }
  return remotes;
}

function appContainer(host: ModuleFederation) {
  return {
    init() {},
    async get(expose: string) {
      if (!expose.startsWith("./")) throw new Error("Invalid T3 API export.");
      const key = appShareKey(expose.slice(2));
      // Only this host's public API shares are available. A provider host and a
      // feature host can run in the same process with different share tables.
      const factory = Object.hasOwn(host.options.shared, key) && (await host.loadShare(key));
      if (!factory) throw new Error(`This host does not provide T3 API export '${expose}'.`);
      return factory;
    },
  };
}

// Installed chunks are immutable, but an installer can withdraw the inventory
// between page loads. Recheck the manifest before using cached browser code.
const installedWebManifests: ModuleFederationRuntimePlugin = {
  name: "t3-installed-web-manifests",
  fetch(url, options, _remote, context) {
    if (
      context?.resourceType !== "manifest" ||
      !new URL(url).pathname.startsWith(WEB_INSTALLED_PREFIX)
    ) {
      return;
    }
    // oxlint-disable-next-line effecttsgo/global-fetch -- The browser Federation hook requires a native Response before Effect initializes.
    return fetch(url, {
      ...options,
      cache: "no-store",
      credentials: "omit",
      redirect: "error",
    }).then((response) => {
      if (response.status !== 200) throw new Error("Installed federation manifest is unavailable.");
      return response;
    });
  },
};

const nestedRemotes: ModuleFederationRuntimePlugin = {
  name: "t3-nested-remotes",
  beforeInit(args) {
    // Version-first initializes every child before we can check the requested export.
    if (containers.get(args.origin.name)?.remotes?.size) {
      args.userOptions.shareStrategy = "loaded-first";
    }
    return args;
  },
  afterLoadSnapshot(args) {
    const { host, moduleInfo, remoteSnapshot } = args;
    const parent = containers.get(host.name);
    const root = hosts.has(host) ? host : parent?.host;
    if (!root || !("entry" in moduleInfo)) return args;
    const manifest = moduleInfo.entry;
    const installed = new URL(manifest).pathname.includes(WEB_INSTALLED_PREFIX);
    const globalName = "globalName" in remoteSnapshot && remoteSnapshot.globalName;
    if (
      (installed && (!globalName || remoteSnapshot.version !== manifest)) ||
      (parent?.remotes && globalName !== moduleInfo.name)
    ) {
      throw new Error("Plugin snapshot differs from the verified manifest.");
    }
    if (!globalName) return args;
    const existing = containers.get(globalName);
    if (
      globalName === root.name ||
      globalName === appRemoteName ||
      (existing && existing.manifest !== manifest)
    ) {
      throw new Error(`Plugin container '${globalName}' already belongs to another artifact.`);
    }
    if (!existing) {
      containers.set(globalName, {
        host: root,
        manifest,
        remotes: installed ? installedRemotes(host, manifest) : undefined,
      });
    }
    return args;
  },
  afterMatchRemote({ origin, remote, expose }) {
    const parent = containers.get(origin.name);
    if (!parent?.remotes || !remote) return;
    const binding = parent.remotes.get(remote.name);
    if (
      !binding ||
      !("entry" in remote) ||
      remote.entry !== new URL(binding.entry, parent.manifest).href
    ) {
      throw new Error("Nested remote differs from the verified manifest.");
    }
    if (!expose || !binding.exposes.has(expose)) {
      throw new Error(`The verified manifest does not provide nested export '${expose}'.`);
    }
  },
  beforeRegisterRemote(args) {
    const { origin, remote } = args;
    const parent = containers.get(origin.name);
    if (!parent) return args;
    // A plugin may point t3_api at the published remote for use outside T3.
    // Inside, the host answers it whatever address the plugin supplied.
    if (remote.name === appRemoteName) Object.assign(remote, { entry: appRemoteEntry });
    const entry = "entry" in remote ? remote.entry : undefined;
    if (parent.remotes && (!entry || entry !== parent.remotes.get(remote.name)?.entry)) {
      throw new Error("Nested remote differs from the verified manifest.");
    }
    if (remote.name === appRemoteName && entry === appRemoteEntry) {
      // MF 2.9.4 awaits get() before invoking its factory, but its declaration
      // places the Promise on the factory result instead.
      type Container = Parameters<ModuleFederation["initRawContainer"]>[2];
      origin.initRawContainer(
        remote.name,
        entry,
        appContainer(parent.host) as unknown as Container,
      );
    } else if (entry?.startsWith("./") && "entry" in remote) {
      remote.entry = new URL(entry, parent.manifest).href;
    }
    return args;
  },
};

let registered = false;

export function enableNestedRemotes(
  host: ModuleFederation,
  register: typeof registerGlobalPlugins,
) {
  if (hosts.has(host)) return;
  hosts.add(host);
  // The root already exists. The global hook applies to future child runtimes.
  const plugins = host.options.inBrowser ? [nestedRemotes, installedWebManifests] : [nestedRemotes];
  host.registerPlugins(plugins);
  if (!registered) {
    register(plugins);
    registered = true;
  }
}
