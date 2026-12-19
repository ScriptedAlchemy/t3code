import type {
  ModuleFederation,
  ModuleFederationRuntimePlugin,
  registerGlobalPlugins,
} from "@module-federation/runtime";

export const appRemoteName = "t3_api";
export const appRemoteEntry = "t3:plugin-api";
export const WEB_INSTALLED_PREFIX = "/federation/installed/";

export function appShareKey(moduleName: string) {
  if (!/^[a-z][a-z0-9-]*$/.test(moduleName)) throw new Error("Invalid T3 API export.");
  return moduleName === "contracts" ? "@t3tools/contracts" : `@t3tools/plugin-api/${moduleName}`;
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
    installed: boolean;
    remotes: ReadonlyMap<string, string>;
  }
>();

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

const nestedRemotes: ModuleFederationRuntimePlugin = {
  name: "t3-nested-remotes",
  afterLoadSnapshot(args) {
    const { host, moduleInfo, remoteSnapshot } = args;
    const root = hosts.has(host) ? host : containers.get(host.name)?.host;
    if (!root || !("globalName" in remoteSnapshot) || !("entry" in moduleInfo)) return args;
    const { globalName, remotesInfo } = remoteSnapshot;
    if (!globalName) return args;
    const manifest = moduleInfo.entry;
    const existing = containers.get(globalName);
    if (
      globalName === root.name ||
      globalName === appRemoteName ||
      (existing && existing.manifest !== manifest)
    ) {
      throw new Error(`Plugin container '${globalName}' already belongs to another artifact.`);
    }
    // Federation can add dynamic remotes to its snapshot later. Pin only the
    // declarations that were present when the verified manifest loaded.
    containers.set(globalName, {
      host: root,
      manifest,
      installed: new URL(manifest).pathname.includes(WEB_INSTALLED_PREFIX),
      remotes: new Map(
        Object.entries(remotesInfo).map(([name, info]) => [name, info.matchedVersion]),
      ),
    });
    return args;
  },
  beforeRegisterRemote(args) {
    const { origin, remote } = args;
    const parent = containers.get(origin.name);
    if (!parent) return args;
    const entry = "entry" in remote ? remote.entry : undefined;
    if (parent.installed && (!entry || entry !== parent.remotes.get(remote.name))) {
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
  host.registerPlugins([nestedRemotes]);
  if (!registered) {
    register([nestedRemotes]);
    registered = true;
  }
}
