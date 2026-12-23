import { ProviderInstallationError } from "@t3tools/plugin-api/installation";
import {
  accountsUsing,
  type AllowedSource,
  encodeSavedSources,
  isAllowedSource,
  type ProviderSelectionSource,
  type ProviderSource,
  providerSourcesFile,
  readAllowedSources,
  readProviderAccounts,
  readProviderSources,
  savesOwnKeys,
} from "@t3tools/plugin-api/provider-sources";
import type { ProviderPluginRelease } from "@t3tools/plugin-api/release";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";

import { acquireServiceSelectionLock } from "../cloud/serviceSelectionLock.ts";
import type { ExpectedRelease } from "./pluginDistribution.ts";

export interface AccountRequest {
  readonly pluginId: string;
  readonly title: string;
  readonly driverKinds: ReadonlyArray<string>;
  readonly source: ProviderSource;
  /** Names of the saved accounts. Empty when only a sign-in outside T3 Code is at stake. */
  readonly accounts: ReadonlyArray<string>;
}

/** What a change does when it needs the user's agreement. Settings asks afterwards instead. */
export const ProviderAccountMode = Context.Reference<"ask-later" | "refuse" | "allow">(
  "t3/plugins/ProviderAccountMode",
  { defaultValue: () => "ask-later" as const },
);

const fail = (problem: string, cause?: unknown) =>
  new ProviderInstallationError({ problem, cause });
const updateAllowed = Effect.fn("ProviderAccounts.updateAllowed")(function* (
  stateDir: string,
  change: (saved: "absent" | ReadonlyArray<AllowedSource>) => ReadonlyArray<AllowedSource>,
) {
  const file = providerSourcesFile(yield* Path.Path, stateDir);
  yield* Effect.acquireRelease(
    Effect.tryPromise({
      try: () => acquireServiceSelectionLock(file),
      catch: (cause) => fail("Another change to provider accounts is running. Try again.", cause),
    }),
    (release) => Effect.sync(release).pipe(Effect.catchDefect((cause) => Effect.logWarning(cause))),
  );
  const saved = yield* readAllowedSources(stateDir);
  const allowed = change(saved);
  if (allowed === saved) return;
  yield* encodeSavedSources({ format: 1, allowed }).pipe(
    Effect.flatMap((contents) => writeFileStringAtomically({ filePath: file, contents })),
    Effect.mapError((cause) => fail("Cannot save which plugins may use your accounts.", cause)),
  );
}, Effect.scoped);

const seed = (selection: ProviderSelectionSource, sources: ReadonlyMap<string, ProviderSource>) =>
  selection.plugins.flatMap(({ release }): ReadonlyArray<AllowedSource> => {
    const { key, uncertain } = sources.get(release.pluginId)!;
    return uncertain
      ? []
      : [{ pluginId: release.pluginId, source: key, driverKinds: kindsOf(release) }];
  });

const kindsOf = (release: ProviderPluginRelease): ReadonlyArray<string> =>
  release.providers.map(({ driverKind }) => driverKind);

const add = (allowed: ReadonlyArray<AllowedSource>, grants: ReadonlyArray<AllowedSource>) =>
  grants.reduce<ReadonlyArray<AllowedSource>>((all, grant) => {
    const same = (item: AllowedSource) =>
      item.pluginId === grant.pluginId && item.source === grant.source;
    const old = all.find((item) => same(item) && !item.provisional);
    const kinds = new Set([...(old?.driverKinds ?? []), ...grant.driverKinds]);
    return [...all.filter((item) => !same(item)), { ...grant, driverKinds: [...kinds] }];
  }, allowed);

// The drivers import much of the server, which reads this decision while it is still loading.
const builtInKinds = Effect.promise(() => import("../provider/builtInDrivers.ts")).pipe(
  Effect.map(
    ({ BUILT_IN_DRIVERS }): ReadonlySet<string> =>
      new Set(BUILT_IN_DRIVERS.map(({ driverKind }) => driverKind)),
  ),
);

/** A source that was replaced before it had an account. It is known, but allowed nothing. */
const formerSource = (key: string) => "former:" + key;

/** Splits what the user has not agreed to into questions, and sources with no account to protect. */
const review = Effect.fn("ProviderAccounts.review")(function* (
  stateDir: string,
  selection: ProviderSelectionSource,
  allowed: ReadonlyArray<AllowedSource>,
  expected?: ExpectedRelease,
) {
  const sources = yield* readProviderSources(stateDir, selection, expected);
  const instances = yield* readProviderAccounts(stateDir);
  const builtIn = yield* builtInKinds;
  const requests: Array<AccountRequest> = [];
  const grants: Array<AllowedSource> = [];
  for (const { enabled, release } of selection.plugins) {
    if (!enabled) continue;
    const { pluginId } = release;
    const source = sources.get(pluginId)!;
    const own = allowed.filter((item) => item.pluginId === pluginId && !item.provisional);
    const current = own.find((item) => item.source === source.key);
    const missing = kindsOf(release).filter((kind) => !current?.driverKinds.includes(kind));
    if (isAllowedSource(allowed, release, source)) continue;
    const accounts = accountsUsing(instances ?? [], pluginId, missing, !current);
    const nothingToProtect =
      instances !== undefined &&
      accounts.length === 0 &&
      !(yield* savesOwnKeys(stateDir, pluginId)) &&
      // Another source may have used a sign-in that is kept outside T3 Code.
      (current !== undefined || own.every((item) => item.source === formerSource(source.key))) &&
      !source.uncertain &&
      !missing.some((kind) => builtIn.has(kind));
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
const plain = (value: string) => value.replace(/[\p{Bidi_Control}\p{Cc}]/gu, " ");
const describeSource = ({ origin, publisher, registry, url }: ProviderSource) =>
  origin === "registry"
    ? plain(`${publisher ?? "an unnamed publisher"} in ${registry}${url ? ` (${url})` : ""}`)
    : origin === "unknown"
      ? "a source T3 Code cannot identify"
      : (url ?? "a local copy");

/** Shown on each held account. */
export const heldAccountReason = ({ title, source }: AccountRequest) =>
  `Needs your permission under Settings > Plugins. ${plain(title)} now comes from ${describeSource(source)}, so T3 Code keeps this account from it until you allow it.`;

/** The plugins T3 must not load. Runs once per start, before any plugin code. */
export const holdUnapprovedProviders = Effect.fn("ProviderAccounts.holdUnapproved")(function* (
  stateDir: string,
  selection: ProviderSelectionSource,
) {
  const saved = yield* readAllowedSources(stateDir).pipe(Effect.orElseSucceed(() => []));
  const save = (grants: ReadonlyArray<AllowedSource>) =>
    updateAllowed(stateDir, (current) => add(current === "absent" ? [] : current, grants)).pipe(
      Effect.catch((error) => Effect.logWarning(error.problem, { cause: error.cause })),
    );
  if (saved === "absent") {
    // Updating T3 Code must not ask about the plugins that already use these accounts.
    const grants = seed(selection, yield* readProviderSources(stateDir, selection));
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
  const saved = yield* readAllowedSources(stateDir).pipe(Effect.orElseSucceed(() => []));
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
  const before = current && (yield* readProviderSources(stateDir, current));
  const after = next && (yield* readProviderSources(stateDir, next, expected));
  const instances = yield* readProviderAccounts(stateDir);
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
  const isUnused = ({ pluginId, source }: AllowedSource) =>
    unused.has(pluginId) && unused.get(pluginId) !== source && !source.startsWith(formerSource(""));
  const base = (saved: "absent" | ReadonlyArray<AllowedSource>) => {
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
    const reviewed = yield* review(
      stateDir,
      next,
      base(yield* readAllowedSources(stateDir)),
      expected,
    );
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
  // For the desktop window, which decides before the server starts. An account can still appear
  // until then, through the plugin that runs now, so this is no answer yet.
  if (next) {
    yield* readAllowedSources(stateDir).pipe(
      Effect.flatMap((saved) => review(stateDir, next, saved === "absent" ? [] : saved, expected)),
      Effect.flatMap(({ grants }) =>
        grants.length === 0
          ? Effect.void
          : updateAllowed(stateDir, (saved) =>
              add(
                saved === "absent" ? [] : saved,
                grants.map((grant) => ({ ...grant, provisional: true as const })),
              ),
            ),
      ),
      Effect.catch((error) => Effect.logWarning(error.problem, { cause: error.cause })),
    );
  }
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
