import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

/** One flat folder on the device. `write` puts a whole file in place, or none. */
export interface BundleFiles {
  readonly read: (name: string) => Promise<string | null>;
  readonly write: (name: string, text: string) => Promise<void>;
  readonly remove: (name: string) => Promise<void>;
  readonly list: () => Promise<ReadonlyArray<string>>;
}

export interface RemoteBundleStoreInput {
  readonly files: BundleFiles;
  /** Lowercase hex SHA-256 of the text as UTF-8, which is how the bundler names a bundle. */
  readonly sha256: (text: string) => Promise<string>;
  /** Resolves with any answer of the origin, and rejects when none came within `waitMs`. */
  readonly download: (
    url: string,
    waitMs: number,
  ) => Promise<{ readonly status: number; readonly text: string }>;
  readonly evaluate: (source: string) => void;
  /** Counted in characters, which is a minified bundle's size. */
  readonly maxSize?: number;
  readonly report?: (outcome: RemoteBundleOutcome) => void;
}

/** What one plugin's code cost this launch: `downloaded` counts bundles fetched from its origin. */
export interface RemoteBundleOutcome {
  readonly entry: string;
  readonly from: "origin" | "device" | "unavailable";
  readonly downloaded: number;
  readonly kept: boolean;
  readonly reason?: string;
}

interface Bundle {
  readonly url: string;
  readonly digest: string;
}

const INDEX = "index.json";
const MANIFEST_WAIT_MS = 4_000;
const BUNDLE_WAIT_MS = 5_000;
const Digest = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/));
const isDigest = Schema.is(Digest);
/** Per manifest address: the manifest kept for it and the size of every file that version needs. */
const Entries = Schema.Record(
  Schema.String,
  Schema.Struct({ manifest: Digest, sizes: Schema.Record(Digest, Schema.Number) }),
);
type Entries = typeof Entries.Type;
const decodeIndex = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ format: Schema.Literal(1), entries: Entries })),
);

const withoutQuery = (url: string) => url.replace(/[?#].*$/, "");
const folderOf = (entry: string) => withoutQuery(entry).replace(/\/[^/]*$/, "/");

/**
 * The bundles a Metro federation manifest names, each with the digest it publishes. Null when it
 * publishes none for one of them, as a development server's manifest does.
 */
export function manifestBundles(text: string, entry: string): ReadonlyArray<Bundle> | null {
  const manifest = JSON.parse(text);
  const container = manifest?.metaData?.remoteEntry;
  if (typeof container?.name !== "string" || !Array.isArray(manifest.exposes))
    throw new Error("The origin's answer is not a federation manifest.");
  // Any other public path puts the bundles somewhere this cannot derive.
  if (manifest.metaData.publicPath !== "auto" && manifest.metaData.publicPath !== "") return null;
  const named: Array<{ path: unknown; digest: unknown }> = [
    {
      path: [container.path, container.name].filter(Boolean).join("/"),
      digest: manifest.metaData.buildInfo?.hash,
    },
    ...manifest.exposes.map((expose: { name?: unknown; hash?: unknown }) => ({
      path: `exposed/${String(expose.name)}.bundle`,
      digest: expose.hash,
    })),
    ...(Array.isArray(manifest.shared) ? manifest.shared : []).flatMap(
      (shared: { hash?: unknown; assets?: { js?: { sync?: ReadonlyArray<unknown> } } }) =>
        (shared.assets?.js?.sync ?? [])
          // An eager share lives in the container bundle, which is already listed.
          .filter((path) => path !== container.name)
          .map((path) => ({ path, digest: shared.hash })),
    ),
  ];
  const bundles: Bundle[] = [];
  for (const { path, digest } of named) {
    if (typeof path !== "string" || !isDigest(digest)) return null;
    bundles.push({ url: `${folderOf(entry)}${path}`, digest });
  }
  return bundles;
}

/**
 * Keeps native plugin code on the device, named by its digest. A version is used only when every
 * bundle its manifest names is in hand and matches, so a run never mixes two versions.
 */
export function createRemoteBundleStore(input: RemoteBundleStoreInput) {
  const { files } = input;
  const maxSize = input.maxSize ?? 64 * 1024 * 1024;
  /** Bundles this run may evaluate, by address, each already checked against its digest. */
  const verified = new Map<string, string>();
  /** Folders of the versions in use: nothing else may be evaluated from under them. */
  const folders = new Set<string>();
  const resolving = new Map<string, Promise<string>>();
  const evaluating = new Map<string, Promise<void>>();
  let entries: Entries = {};
  /** False when the device would not let the index be read, so nothing may be judged unused. */
  let writable = true;
  let saving: Promise<boolean> = Promise.resolve(true);

  const opened = files.read(INDEX).then(
    (text) => {
      const index = text === null ? Option.none() : decodeIndex(text);
      if (Option.isSome(index)) entries = index.value.entries;
    },
    () => {
      writable = false;
    },
  );
  /** False when the index could not be written, so the device still holds the one before. */
  const save = () => {
    if (!writable) return Promise.resolve(false);
    const text = JSON.stringify({ format: 1, entries });
    saving = saving
      .then(() => files.write(INDEX, text))
      .then(
        () => true,
        () => false,
      );
    return saving;
  };
  const forget = async (entry: string) => {
    if (!(entry in entries)) return;
    entries = Object.fromEntries(Object.entries(entries).filter(([other]) => other !== entry));
    await save();
  };
  /** A file is trusted to be whole only once the index names it, and is still checked when read. */
  const readKept = async (digest: string): Promise<string | null> => {
    if (!Object.values(entries).some(({ sizes }) => digest in sizes)) return null;
    const text = await files.read(digest).catch(() => null);
    return text !== null && (await input.sha256(text)) === digest ? text : null;
  };
  const use = (entry: string, bundles: ReadonlyArray<Bundle>, texts: ReadonlyArray<string>) => {
    folders.add(folderOf(entry));
    bundles.forEach(({ url }, position) => verified.set(url, texts[position]!));
  };

  /** Brings every bundle of the manifest the origin just gave, and keeps them when they fit. */
  const adopt = async (entry: string, manifest: string, bundles: ReadonlyArray<Bundle>) => {
    const fresh = new Map<string, string>();
    const texts = await Promise.all(
      bundles.map(async ({ url, digest }) => {
        const onDevice = await readKept(digest);
        if (onDevice !== null) return onDevice;
        const answer = await input.download(url, BUNDLE_WAIT_MS);
        if (answer.status !== 200) throw new Error(`${url} answered ${answer.status}`);
        if ((await input.sha256(answer.text)) !== digest)
          throw new Error(`${url} does not match the digest its manifest names`);
        fresh.set(digest, answer.text);
        return answer.text;
      }),
    );
    const downloaded = fresh.size;
    const manifestDigest = await input.sha256(manifest);
    if ((await readKept(manifestDigest)) === null) fresh.set(manifestDigest, manifest);
    const sizes: Record<string, number> = { [manifestDigest]: manifest.length };
    bundles.forEach(({ digest }, position) => (sizes[digest] = texts[position]!.length));
    const size = Object.entries({ ...entries, [entry]: { sizes } })
      .flatMap(([, version]) => Object.values(version.sizes))
      .reduce((total, each) => total + each, 0);
    let kept = writable && size <= maxSize;
    if (kept && (fresh.size > 0 || entries[entry]?.manifest !== manifestDigest)) {
      try {
        // The index names a version only after every file of it is in place.
        await Promise.all([...fresh].map(([digest, text]) => files.write(digest, text)));
        entries = { ...entries, [entry]: { manifest: manifestDigest, sizes } };
        kept = await save();
      } catch {
        kept = false;
      }
    }
    // An older version must not come back while offline after this one has run.
    if (!kept) await forget(entry);
    use(entry, bundles, texts);
    input.report?.({ entry, from: "origin", downloaded, kept });
  };

  /** The last version kept for this address, when every file of it is still intact. */
  const lastKept = async (entry: string): Promise<string | null> => {
    const version = entries[entry];
    if (!version) return null;
    const manifest = await readKept(version.manifest);
    const bundles = manifest === null ? null : manifestBundles(manifest, entry);
    if (manifest === null || bundles === null) return null;
    const texts = await Promise.all(bundles.map(({ digest }) => readKept(digest)));
    if (texts.some((text) => text === null)) return null;
    use(entry, bundles, texts as ReadonlyArray<string>);
    input.report?.({ entry, from: "device", downloaded: 0, kept: true });
    return manifest;
  };

  const resolve = async (entry: string): Promise<string> => {
    await opened;
    const answer = await input.download(entry, MANIFEST_WAIT_MS).catch(() => undefined);
    let reason = answer ? `its origin answered ${answer.status}` : "its origin did not answer";
    if (answer?.status === 200) {
      try {
        const bundles = manifestBundles(answer.text, entry);
        if (bundles === null) {
          // No digests to check against: the package's own loader runs it, and nothing is kept.
          await forget(entry);
          reason = "its manifest publishes no digests";
          input.report?.({ entry, from: "origin", downloaded: 0, kept: false, reason });
          return answer.text;
        }
        await adopt(entry, answer.text, bundles);
        return answer.text;
      } catch (cause) {
        reason = cause instanceof Error ? cause.message : String(cause);
      }
    }
    // A withdrawn release is not out of reach: it stays unavailable, and its files stay for the
    // day its origin serves it again.
    const withdrawn = answer?.status === 404 || answer?.status === 410;
    const manifest = withdrawn ? null : await lastKept(entry);
    if (manifest !== null) return manifest;
    input.report?.({ entry, from: "unavailable", downloaded: 0, kept: false, reason });
    throw new Error(`Native plugin code is unavailable: ${reason}.`);
  };

  return {
    /** The manifest to run for this address: the origin's, or the kept one when it is out of reach. */
    manifest(entry: string): Promise<string> {
      let pending = resolving.get(entry);
      if (!pending) resolving.set(entry, (pending = resolve(entry)));
      return pending;
    },
    /** The federation package's bundle hook: `fallback` is its own download-and-run. */
    load(fallback: (address: string) => Promise<void>, address: string): Promise<void> {
      const url = withoutQuery(address);
      let pending = evaluating.get(url);
      if (pending) return pending;
      if (verified.has(url)) {
        pending = Promise.resolve().then(() => {
          input.evaluate(verified.get(url)!);
          verified.delete(url);
        });
      } else if ([...folders].some((folder) => url.startsWith(folder))) {
        pending = Promise.reject(new Error(`${url} is not named by its plugin's manifest.`));
      } else {
        return fallback(address);
      }
      evaluating.set(url, pending);
      pending.catch(() => evaluating.delete(url));
      return pending;
    },
    /** Removes what no selected plugin's kept version needs, and anything half written. */
    async prune(selected: ReadonlyArray<string>): Promise<void> {
      await opened;
      await Promise.allSettled(resolving.values());
      if (!writable) return;
      for (const entry of Object.keys(entries)) if (!selected.includes(entry)) await forget(entry);
      const needed = new Set([
        INDEX,
        ...Object.values(entries).flatMap((e) => Object.keys(e.sizes)),
      ]);
      const names = await files.list().catch(() => []);
      await Promise.all(
        names.filter((name) => !needed.has(name)).map((name) => files.remove(name).catch(() => {})),
      );
    },
  };
}

export type RemoteBundleStore = ReturnType<typeof createRemoteBundleStore>;

interface FederationScope {
  __FEDERATION__?: { __NATIVE__?: { __CACHE__?: RemoteBundleStore["load"] } };
}

/**
 * Puts the store under the federation runtime through its own two hooks: the runtime asks it for
 * a selected plugin's manifest, and the Metro loader hands it every bundle it is about to run.
 */
export function attachRemoteBundleStore(
  store: RemoteBundleStore,
  runtime: {
    readonly registerPlugins: (
      plugins: Array<{
        readonly name: string;
        readonly fetch: (url: string) => Promise<Response> | undefined;
      }>,
    ) => void;
  },
  scope: FederationScope = globalThis as FederationScope,
) {
  const selected = new Set<string>();
  ((scope.__FEDERATION__ ??= {}).__NATIVE__ ??= {}).__CACHE__ = store.load;
  runtime.registerPlugins([
    {
      name: "t3-native-plugin-code",
      fetch: (url) =>
        selected.has(url) ? store.manifest(url).then((text) => new Response(text)) : undefined,
    },
  ]);
  return {
    /** Call before loading a plugin, with its manifest address. */
    select: (entry: string) => void selected.add(entry),
    prune: () => store.prune([...selected]),
  };
}
