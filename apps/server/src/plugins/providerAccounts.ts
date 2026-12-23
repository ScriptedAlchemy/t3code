import { canonicalizeJson, readProviderPreparationSelection } from "@t3tools/contracts";
import type { ProviderInstallPointer } from "@t3tools/contracts";
import { ProviderInstallationError, WEB_INSTALLED_PREFIX } from "@t3tools/plugin-api/installation";
import type { ProviderPluginRelease } from "@t3tools/plugin-api/release";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

import { readSettingsObject } from "../cli/theme.ts";
import { acquireServiceSelectionLock } from "../cloud/serviceSelectionLock.ts";
import { BUILT_IN_DRIVERS } from "../provider/builtInDrivers.ts";
import type { ExpectedRelease } from "./pluginDistribution.ts";
import {
  findInstallRecord,
  type InstallRecord,
  readInstallRecords,
  releaseSource,
} from "./PluginRegistries.ts";

/**
 * Provider accounts are saved by provider type, and a plugin id does not say who wrote the code.
 * So the user agrees to each source before its code may use accounts that are already there. T3
 * does not even load a plugin that waits for this: its code would run inside the server.
 */
const Allowed = Schema.Struct({
  pluginId: Schema.String,
  source: Schema.String,
  driverKinds: Schema.Array(Schema.String),
});
type Allowed = typeof Allowed.Type;
const Saved = Schema.fromJsonString(
  Schema.Struct({ format: Schema.Literal(1), allowed: Schema.Array(Allowed) }),
);
const decodeSaved = Schema.decodeEffect(Saved);
const encodeSaved = Schema.encodeEffect(Saved);

interface Source {
  readonly key: string;
  readonly origin: "registry" | "url" | "local" | "unknown";
  /** T3 cannot be sure of the source, so the user answers for exactly these files. */
  readonly uncertain?: true;
  readonly publisher?: string | undefined;
  /** A registry's name and address, or the address a provider was added from. */
  readonly registry?: string | undefined;
  readonly url?: string | undefined;
}

export interface AccountRequest {
  readonly pluginId: string;
  readonly title: string;
  readonly driverKinds: ReadonlyArray<string>;
  readonly source: Source;
  /** Names of the saved accounts. Empty when only a sign-in outside T3 Code is at stake. */
  readonly accounts: ReadonlyArray<string>;
}

export interface ProviderSelectionSource {
  /** Undefined when it cannot be read. */
  readonly pointer: ProviderInstallPointer | undefined;
  readonly plugins: ReadonlyArray<{
    readonly enabled: boolean;
    readonly release: ProviderPluginRelease;
  }>;
}

/** What a change does when it needs the user's agreement. Settings asks afterwards instead. */
export const ProviderAccountMode = Context.Reference<"ask-later" | "refuse" | "allow">(
  "t3/plugins/ProviderAccountMode",
  { defaultValue: () => "ask-later" as const },
);

const fail = (problem: string, cause?: unknown) =>
  new ProviderInstallationError({ problem, cause });
const accountsFile = (path: Path.Path, stateDir: string) =>
  path.join(stateDir, "provider-account-sources.json");

/** `absent` means no version of T3 Code that asks has changed or started these plugins yet. */
const readAllowed = Effect.fn("ProviderAccounts.readAllowed")(function* (stateDir: string) {
  const fs = yield* FileSystem.FileSystem;
  const contents = yield* fs.readFileString(accountsFile(yield* Path.Path, stateDir)).pipe(
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound",
      () => Effect.undefined,
    ),
    Effect.mapError((cause) => fail("Cannot read which plugins may use your accounts.", cause)),
  );
  if (contents === undefined) return "absent" as const;
  // A damaged file allows nothing.
  return yield* decodeSaved(contents).pipe(
    Effect.map(({ allowed }) => allowed),
    Effect.orElseSucceed((): ReadonlyArray<Allowed> => []),
  );
});

const updateAllowed = Effect.fn("ProviderAccounts.updateAllowed")(function* (
  stateDir: string,
  change: (saved: "absent" | ReadonlyArray<Allowed>) => ReadonlyArray<Allowed>,
) {
  const file = accountsFile(yield* Path.Path, stateDir);
  yield* Effect.acquireRelease(
    Effect.tryPromise({
      try: () => acquireServiceSelectionLock(file),
      catch: (cause) => fail("Another change to provider accounts is running. Try again.", cause),
    }),
    (release) => Effect.sync(release).pipe(Effect.catchDefect((cause) => Effect.logWarning(cause))),
  );
  const saved = yield* readAllowed(stateDir);
  const allowed = change(saved);
  if (allowed === saved) return;
  yield* encodeSaved({ format: 1, allowed }).pipe(
    Effect.flatMap((contents) => writeFileStringAtomically({ filePath: file, contents })),
    Effect.mapError((cause) => fail("Cannot save which plugins may use your accounts.", cause)),
  );
}, Effect.scoped);

const registrySource = (
  record: Pick<InstallRecord, "registryUrl" | "registryName" | "publisher">,
): Source => ({
  key: releaseSource(record) ?? "local",
  origin: "registry",
  publisher: record.publisher,
  registry: record.registryName,
  url: record.registryUrl || undefined,
});

const readSources = Effect.fn("ProviderAccounts.readSources")(function* (
  stateDir: string,
  { pointer, plugins }: ProviderSelectionSource,
  expected?: ExpectedRelease,
) {
  const records = yield* readInstallRecords(stateDir).pipe(Effect.orElseSucceed(() => undefined));
  const remotes = new Map(
    pointer?.format === 2
      ? pointer.remotes.map(({ release, source }) => [
          Predicate.hasProperty(release, "pluginId") ? release.pluginId : undefined,
          source,
        ])
      : [],
  );
  return new Map(
    plugins.map(({ release }): [string, Source] => {
      const { pluginId } = release;
      const url = remotes.get(pluginId);
      if (url !== undefined)
        return [pluginId, { key: canonicalizeJson(["url", url]), origin: "url", url }];
      if (expected?.registry && expected.pluginId === pluginId)
        return [pluginId, registrySource(expected.registry)];
      const { entry } = release.artifacts.web;
      const artifact = entry.startsWith(WEB_INSTALLED_PREFIX)
        ? entry.slice(WEB_INSTALLED_PREFIX.length).split("/", 1)[0]
        : entry;
      if (!pointer || !records || artifact === undefined)
        return [
          pluginId,
          { key: canonicalizeJson(["unknown", artifact]), origin: "unknown", uncertain: true },
        ];
      const { releaseId } = release;
      const record = findInstallRecord(records, {
        kind: "provider",
        pluginId,
        releaseId,
        artifact,
      });
      if (!record) return [pluginId, { key: "local", origin: "local" }];
      const source = registrySource(record);
      // The same answer before and after the next change ties an interrupted record to its files.
      return record.artifact === undefined || record.restored
        ? [
            pluginId,
            {
              ...source,
              key: canonicalizeJson(["restored", artifact, source.key]),
              uncertain: true,
            },
          ]
        : [pluginId, source];
    }),
  );
});

const seed = (selection: ProviderSelectionSource, sources: ReadonlyMap<string, Source>) =>
  selection.plugins.flatMap(({ release }): ReadonlyArray<Allowed> => {
    const { key, uncertain } = sources.get(release.pluginId)!;
    return uncertain
      ? []
      : [{ pluginId: release.pluginId, source: key, driverKinds: kindsOf(release) }];
  });

const kindsOf = (release: ProviderPluginRelease): ReadonlyArray<string> =>
  release.providers.map(({ driverKind }) => driverKind);

const add = (allowed: ReadonlyArray<Allowed>, grants: ReadonlyArray<Allowed>) =>
  grants.reduce<ReadonlyArray<Allowed>>((all, grant) => {
    const same = (item: Allowed) =>
      item.pluginId === grant.pluginId && item.source === grant.source;
    const kinds = new Set([...(all.find(same)?.driverKinds ?? []), ...grant.driverKinds]);
    return [...all.filter((item) => !same(item)), { ...grant, driverKinds: [...kinds] }];
  }, allowed);

const BUILT_IN_KINDS: ReadonlySet<string> = new Set(
  BUILT_IN_DRIVERS.map(({ driverKind }) => driverKind),
);

/** Undefined when the settings cannot be read, so nobody takes that for "no accounts". */
const readInstances = Effect.fn("ProviderAccounts.readInstances")(function* (stateDir: string) {
  const path = yield* Path.Path;
  return yield* readSettingsObject(path.join(stateDir, "settings.json")).pipe(
    Effect.map(({ settings: { providerInstances } }) =>
      Predicate.isObject(providerInstances)
        ? Object.entries(providerInstances)
        : providerInstances === undefined
          ? []
          : undefined,
    ),
    Effect.orElseSucceed(() => undefined),
  );
});

/** Names the accounts of these types, and with `prepared` also those this plugin prepares. */
const accountsUsing = (
  instances: ReadonlyArray<readonly [string, unknown]>,
  pluginId: string,
  driverKinds: ReadonlyArray<string>,
  prepared: boolean,
) =>
  instances.flatMap(([id, instance]) => {
    if (!Predicate.isObject(instance)) return [];
    const { driver, displayName, environment } = instance as Record<string, unknown>;
    const selection =
      prepared && Array.isArray(environment)
        ? readProviderPreparationSelection(environment)
        : undefined;
    return (typeof driver === "string" && driverKinds.includes(driver)) ||
      selection === null ||
      selection?.split("#", 1)[0] === pluginId
      ? [typeof displayName === "string" && displayName.trim() ? displayName : id]
      : [];
  });

/** The secret that holds the settings and keys a plugin manages itself. */
export const pluginSettingsSecret = (pluginId: string) =>
  "provider-plugin-" + encodeURIComponent(pluginId);

const savesOwnKeys = Effect.fn("ProviderAccounts.savesOwnKeys")(function* (
  stateDir: string,
  pluginId: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  return yield* fs
    .exists(path.join(stateDir, "secrets", pluginSettingsSecret(pluginId) + ".bin"))
    .pipe(Effect.orElseSucceed(() => true));
});

/** A source that was replaced before it had an account. It is known, but allowed nothing. */
const formerSource = (key: string) => "former:" + key;

/** Splits what the user has not agreed to into questions, and sources with no account to protect. */
const review = Effect.fn("ProviderAccounts.review")(function* (
  stateDir: string,
  selection: ProviderSelectionSource,
  allowed: ReadonlyArray<Allowed>,
  expected?: ExpectedRelease,
) {
  const sources = yield* readSources(stateDir, selection, expected);
  const instances = yield* readInstances(stateDir);
  const requests: Array<AccountRequest> = [];
  const grants: Array<Allowed> = [];
  for (const { enabled, release } of selection.plugins) {
    if (!enabled) continue;
    const { pluginId } = release;
    const source = sources.get(pluginId)!;
    const own = allowed.filter((item) => item.pluginId === pluginId);
    const current = own.find((item) => item.source === source.key);
    const missing = kindsOf(release).filter((kind) => !current?.driverKinds.includes(kind));
    if (current && missing.length === 0) continue;
    const accounts = accountsUsing(instances ?? [], pluginId, missing, !current);
    const nothingToProtect =
      instances !== undefined &&
      accounts.length === 0 &&
      !(yield* savesOwnKeys(stateDir, pluginId)) &&
      // Another source may have used a sign-in that is kept outside T3 Code.
      (current !== undefined || own.every((item) => item.source === formerSource(source.key))) &&
      !source.uncertain &&
      !missing.some((kind) => BUILT_IN_KINDS.has(kind));
    if (nothingToProtect) {
      grants.push({ pluginId, source: source.key, driverKinds: missing });
    } else {
      requests.push({
        pluginId,
        title: release.title ?? pluginId,
        driverKinds: kindsOf(release),
        source,
        accounts,
      });
    }
  }
  return { requests, grants };
});

// Registry and plugin text is untrusted, and the command line prints it.
const plain = (value: string) => value.replace(/\p{Cc}/gu, " ");
const describeSource = ({ origin, publisher, registry, url }: Source) =>
  origin === "registry"
    ? plain(`${publisher ?? "an unnamed publisher"} in ${registry}${url ? ` (${url})` : ""}`)
    : origin === "unknown"
      ? "a source T3 Code cannot identify"
      : (url ?? "a local copy");

/** Shown on each held account. */
export const heldAccountReason = ({ title, source }: AccountRequest) =>
  `${plain(title)} now comes from ${describeSource(source)}. T3 Code keeps this account from it until you allow it under Settings > Providers > Plugins.`;

/** The plugins T3 must not load. Runs once per start, before any plugin code. */
export const holdUnapprovedProviders = Effect.fn("ProviderAccounts.holdUnapproved")(function* (
  stateDir: string,
  selection: ProviderSelectionSource,
) {
  const saved = yield* readAllowed(stateDir).pipe(Effect.orElseSucceed(() => []));
  const save = (grants: ReadonlyArray<Allowed>) =>
    updateAllowed(stateDir, (current) => add(current === "absent" ? [] : current, grants)).pipe(
      Effect.catch((error) => Effect.logWarning(error.problem, { cause: error.cause })),
    );
  if (saved === "absent") {
    // Updating T3 Code must not ask about the plugins that already use these accounts.
    const grants = seed(selection, yield* readSources(stateDir, selection));
    yield* save(grants);
    return (yield* review(stateDir, selection, grants)).requests;
  }
  const { requests, grants } = yield* review(stateDir, selection, saved);
  if (grants.length > 0) yield* save(grants);
  return requests;
});

/** The questions for the saved selection, for Settings. */
export const pendingAccountRequests = Effect.fn("ProviderAccounts.pending")(function* (
  stateDir: string,
  selection: ProviderSelectionSource,
) {
  const saved = yield* readAllowed(stateDir).pipe(Effect.orElseSucceed(() => []));
  return saved === "absent" ? [] : (yield* review(stateDir, selection, saved)).requests;
});

const allow = (stateDir: string, requests: ReadonlyArray<AccountRequest>) =>
  updateAllowed(stateDir, (saved) =>
    add(
      saved === "absent" ? [] : saved,
      requests.map(({ pluginId, source, driverKinds }) => ({
        pluginId,
        source: source.key,
        driverKinds,
      })),
    ),
  );

/** `source` is what the user was shown, so files that changed meanwhile are not allowed. */
export const allowProviderAccounts = Effect.fn("ProviderAccounts.allow")(function* (
  stateDir: string,
  selection: ProviderSelectionSource,
  input: { readonly pluginId: string; readonly source: string },
) {
  const request = (yield* pendingAccountRequests(stateDir, selection)).find(
    ({ pluginId, source }) => pluginId === input.pluginId && source.key === input.source,
  );
  if (!request) return yield* fail("This plugin changed. Check where it comes from and try again.");
  yield* allow(stateDir, [request]);
});

/**
 * Saves a provider selection. A plugin that leaves or arrives loses what it was allowed before the
 * selection changes, and one that is allowed now is saved only afterwards. So any failure between
 * the steps leaves accounts held, never open.
 */
export const changeProviderSelection = Effect.fn("ProviderAccounts.changeSelection")(function* <
  E,
  R,
>(input: {
  readonly stateDir: string;
  readonly current: ProviderSelectionSource | undefined;
  readonly next: ProviderSelectionSource | undefined;
  readonly expected?: ExpectedRelease | undefined;
  /** The one plugin this change is about. */
  readonly pluginId?: string | undefined;
  readonly save: Effect.Effect<void, E, R>;
}) {
  const { stateDir, current, next, expected, pluginId, save } = input;
  const idsOf = (selection: ProviderSelectionSource | undefined) =>
    new Set(selection?.plugins.map(({ release }) => release.pluginId));
  const changed = idsOf(current).symmetricDifference(idsOf(next));
  const before = current && (yield* readSources(stateDir, current));
  const after = next && (yield* readSources(stateDir, next, expected));
  const instances = yield* readInstances(stateDir);
  // T3 allows a source by itself while there is no account. That must not outlive the source, or
  // a rollback would hand it accounts made with its successor.
  const unused = new Map<string, string>();
  for (const { release } of current?.plugins ?? []) {
    const { pluginId } = release;
    const key = after?.get(pluginId)?.key;
    if (key === undefined || before!.get(pluginId)!.key === key) continue;
    const used =
      instances &&
      (accountsUsing(instances, pluginId, kindsOf(release), true).length > 0 ||
        (yield* savesOwnKeys(stateDir, pluginId)));
    if (!used) unused.set(pluginId, key);
  }
  const isUnused = ({ pluginId, source }: Allowed) =>
    unused.has(pluginId) && unused.get(pluginId) !== source && !source.startsWith(formerSource(""));
  const base = (saved: "absent" | ReadonlyArray<Allowed>) => {
    const allowed = saved === "absent" ? (current ? seed(current, before!) : []) : saved;
    if (saved !== "absent" && !allowed.some((item) => changed.has(item.pluginId) || isUnused(item)))
      return saved;
    return allowed
      .filter((item) => !changed.has(item.pluginId))
      .map((item) =>
        isUnused(item) ? { ...item, source: formerSource(item.source), driverKinds: [] } : item,
      );
  };
  const mode = yield* ProviderAccountMode;
  let requests: ReadonlyArray<AccountRequest> = [];
  if (mode !== "ask-later" && next) {
    const reviewed = yield* review(stateDir, next, base(yield* readAllowed(stateDir)), expected);
    requests = reviewed.requests.filter(
      (request) => pluginId === undefined || request.pluginId === pluginId,
    );
    const runs = (request: AccountRequest) =>
      current?.plugins.some(
        ({ enabled, release }) => enabled && release.pluginId === request.pluginId,
      ) && before?.get(request.pluginId)?.key === request.source.key;
    const [refused] = mode === "refuse" ? requests.filter((request) => !runs(request)) : [];
    if (refused) {
      const { title, accounts, source } = refused;
      const names = accounts.length > 0 ? ` (${plain(accounts.slice(0, 5).join(", "))})` : "";
      return yield* fail(
        `${plain(title)} comes from ${describeSource(source)}, which you have not allowed to use your existing accounts${names}. Nothing was changed. To allow it, run the command again with --allow-accounts.`,
      );
    }
  }
  yield* updateAllowed(stateDir, base);
  yield* save;
  if (mode === "allow" && requests.length > 0) {
    yield* allow(stateDir, requests).pipe(
      Effect.mapError(({ cause }) =>
        fail(
          "The plugin was changed, but T3 Code could not save that it may use your accounts. It will ask in Settings.",
          cause,
        ),
      ),
    );
  }
});
