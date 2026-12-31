import { ProviderInstallationError, readProviderPin } from "@t3tools/plugin-api/installation";
import {
  accountsUsing,
  type AllowedSource,
  approvalsStartedFile,
  describeSourceKey,
  encodeSavedSources,
  firstApprovals,
  isAllowedSource,
  isOldLocal,
  liveApprovals,
  type ProviderSelectionSource,
  type ProviderSource,
  providerSourcesFile,
  reachableAccounts,
  readAllowedSources,
  readProviderAccounts,
  readProviderSources,
  savesOwnKeys,
  withLocalDigests,
} from "@t3tools/plugin-api/provider-sources";
import type { ProviderPluginRelease } from "@t3tools/plugin-api/release";
import { canonicalizeJson } from "@t3tools/contracts/canonicalDigest";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import { looksLikeAnotherName, visibleText } from "@t3tools/shared/displayText";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { acquireServiceSelectionLock } from "../cloud/serviceSelectionLock.ts";
import { allowedButStillHeld } from "./launchSelection.ts";
import { readMachineAccounts } from "./machineAccounts.ts";
import { holdPluginChangeLock } from "./pluginChangeLock.ts";
import type { ExpectedRelease } from "./pluginDistribution.ts";

export interface AccountRequest {
  readonly pluginId: string;
  readonly title: string;
  readonly driverKinds: ReadonlyArray<string>;
  readonly source: ProviderSource;
  /** Names of the saved accounts. Empty when only a sign-in outside T3 Code is at stake. */
  readonly accounts: ReadonlyArray<string>;
  /** The last other source of this plugin. The user need not have allowed it. */
  readonly previous?: Omit<ProviderSource, "key">;
  /** Allowed since this desktop app started without it. Only the app's restart loads it. */
  readonly allowed?: true;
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
  const write = (filePath: string, contents: string) =>
    writeFileStringAtomically({ filePath, contents, mode: 0o600 });
  yield* Effect.gen(function* () {
    if (allowed !== saved) yield* write(file, yield* encodeSavedSources({ format: 1, allowed }));
    // Last, so an interrupted first start is still the first one.
    const fs = yield* FileSystem.FileSystem;
    const started = approvalsStartedFile(yield* Path.Path, stateDir);
    if (yield* fs.exists(started)) return;
    yield* fs.makeDirectory((yield* Path.Path).dirname(started), { recursive: true, mode: 0o700 });
    yield* write(started, "1\n");
  }).pipe(
    Effect.mapError((cause) => fail("Cannot save which plugins may use your accounts.", cause)),
  );
}, Effect.scoped);

const kindsOf = (release: ProviderPluginRelease): ReadonlyArray<string> =>
  release.providers.map(({ driverKind }) => driverKind);

const add = (allowed: ReadonlyArray<AllowedSource>, grants: ReadonlyArray<AllowedSource>) =>
  grants.reduce<ReadonlyArray<AllowedSource>>((all, grant) => {
    const sameSource = (item: AllowedSource) =>
      item.pluginId === grant.pluginId && item.source === grant.source;
    // The user's answer and what T3 allowed by itself stay apart, as only one of them can end.
    const last = all.find(
      (item) => sameSource(item) && (item.seen === undefined) === (grant.seen === undefined),
    );
    const kinds = new Set([...(last?.driverKinds ?? []), ...grant.driverKinds]);
    return [
      ...all.filter((item) => item !== last && !(sameSource(item) && grant.seen === undefined)),
      {
        ...grant,
        driverKinds: [...kinds],
        ...(grant.seen && { seen: [...new Set([...(last?.seen ?? []), ...grant.seen])] }),
      },
    ];
  }, allowed);

// The drivers import much of the server, which reads this decision while it is still loading.
const builtInKinds = Effect.promise(() => import("../provider/builtInDrivers.ts")).pipe(
  Effect.map(
    ({ BUILT_IN_DRIVERS }): ReadonlySet<string> =>
      new Set(BUILT_IN_DRIVERS.map(({ driverKind }) => driverKind)),
  ),
);

/** Undefined when a place that adds accounts cannot be read, so nobody takes that for "none". */
const readAccounts = Effect.fn("ProviderAccounts.readAccounts")(function* (
  stateDir: string,
  { plugins }: Pick<ProviderSelectionSource, "plugins">,
) {
  const saved = yield* readProviderAccounts(stateDir);
  const machine = yield* readMachineAccounts(plugins.flatMap(({ release }) => kindsOf(release)));
  return saved && machine && [...saved, ...machine];
});

/** A source that was replaced before it had an account. It is known, but allowed nothing. */
const formerSource = (key: string) => "former:" + key;
/** The last source of a plugin that left. It decides nothing, and is only shown beside a new one. */
const leftSource = (key: string) => "left:" + key;
const isLeft = ({ source }: AllowedSource) => source.startsWith(leftSource(""));
const bareSource = ({ source }: AllowedSource) => source.replace(/^(?:former|left):/, "");

const asFormer = ({ pluginId, source }: AllowedSource): AllowedSource => ({
  pluginId,
  source: formerSource(source),
  driverKinds: [],
});

/**
 * Splits what the user has not agreed to into questions, and sources with no account to protect.
 * `settled` is what was allowed, without what does not count any more.
 */
const review = Effect.fn("ProviderAccounts.review")(function* (
  stateDir: string,
  selection: ProviderSelectionSource,
  saved: ReadonlyArray<AllowedSource>,
  expected?: ExpectedRelease,
) {
  const sources = yield* readProviderSources(stateDir, selection, expected);
  const allowed = withLocalDigests(saved, sources);
  const builtIn = yield* builtInKinds;
  const instances = yield* readAccounts(stateDir, selection);
  const live = yield* liveApprovals(stateDir, allowed, instances);
  const requests: Array<AccountRequest> = [];
  const grants: Array<AllowedSource> = [];
  for (const { enabled, release } of selection.plugins) {
    if (!enabled) continue;
    const { pluginId } = release;
    const source = sources.get(pluginId)!;
    const known = allowed.filter((item) => item.pluginId === pluginId);
    const own = known.filter((item) => !isLeft(item));
    const current = live.filter((item) => item.pluginId === pluginId && item.source === source.key);
    const missing = kindsOf(release).filter(
      (kind) => !current.some(({ driverKinds }) => driverKinds.includes(kind)),
    );
    if (isAllowedSource(live, release, source)) continue;
    const isKnown = current.length > 0;
    const accounts = accountsUsing(instances ?? [], pluginId, missing, !isKnown);
    const nothingToProtect =
      instances !== undefined &&
      accounts.length === 0 &&
      // Its own saved keys, like the accounts it prepares, belong to a source allowed already.
      (isKnown || !(yield* savesOwnKeys(stateDir, pluginId))) &&
      // Another source may have used a sign-in that is kept outside T3 Code.
      (isKnown || own.every((item) => item.source === formerSource(source.key))) &&
      !source.uncertain &&
      !missing.some((kind) => builtIn.has(kind));
    if (nothingToProtect) {
      const grant = { pluginId, source: source.key, driverKinds: missing };
      grants.push({ ...grant, seen: yield* reachableAccounts(stateDir, instances, grant) });
    } else {
      const last = known.findLast((item) => bareSource(item) !== source.key);
      requests.push({
        pluginId,
        title: release.title ?? pluginId,
        driverKinds: kindsOf(release),
        source,
        accounts: accounts.map(({ name }) => name),
        ...(last ? { previous: describeSourceKey(bareSource(last)) } : {}),
      });
    }
  }
  const settled = instances
    ? allowed.map((item) => (live.includes(item) ? item : asFormer(item)))
    : allowed;
  return { requests, grants, settled };
});

/** Names are untrusted, and each registry chooses its own. So the address comes first. */
const quoted = (name: string) =>
  `"${visibleText(name)}"${looksLikeAnotherName(name) ? " (written with letters that look like others)" : ""}`;
const describeSource = ({ origin, publisher, registry, url }: ProviderSource) => {
  if (origin === "unknown") return "a source T3 Code cannot identify";
  if (origin === "local") return "a local copy";
  const address = visibleText(url ?? "this server's own catalog");
  const names = [
    ...(publisher === undefined ? [] : [`publisher ${quoted(publisher)}`]),
    ...(registry === undefined ? [] : [`registry name ${quoted(registry)}`]),
  ];
  return names.length > 0 ? `${address}, ${names.join(", ")}` : address;
};

/** Shown on each held account. */
export const heldAccountReason = ({ title, source, allowed }: AccountRequest) =>
  allowed
    ? allowedAccountReason({ title })
    : `Needs your permission under Settings > Plugins. ${visibleText(title)} now comes from ${describeSource(source)}. T3 Code keeps this account from it until you allow it.`;
/** Replaces it once the user agreed, because the plugin still has to be loaded. */
export const allowedAccountReason = ({ title }: Pick<AccountRequest, "title">) =>
  `Restart T3 Code to use this account. You allowed ${visibleText(title)}, and it starts with the restart.`;

const describePlugins = Effect.fnUntraced(function* (
  stateDir: string,
  selection: ProviderSelectionSource,
  pluginIds: ReadonlySet<string>,
) {
  const sources = yield* readProviderSources(stateDir, selection);
  return selection.plugins.flatMap(({ enabled, release }): ReadonlyArray<AccountRequest> => {
    const { pluginId } = release;
    return enabled && pluginIds.has(pluginId)
      ? [
          {
            pluginId,
            title: release.title ?? pluginId,
            driverKinds: kindsOf(release),
            source: sources.get(pluginId)!,
            accounts: [],
          },
        ]
      : [];
  });
});

const asRequests = Effect.fnUntraced(function* (
  stateDir: string,
  selection: ProviderSelectionSource,
  allowed: ReadonlyArray<AllowedSource>,
) {
  const { requests, grants } = yield* review(stateDir, selection, allowed);
  const ungranted = yield* describePlugins(
    stateDir,
    selection,
    new Set(grants.map(({ pluginId }) => pluginId)),
  );
  return [...requests, ...ungranted];
});

/**
 * The plugins T3 must not load. Runs once per start, before any plugin code. Under the lock that
 * every change takes, it also saves what needs no question. A start that cannot have the lock, or
 * whose selection was replaced meanwhile, saves nothing and holds all that is not allowed yet.
 * `heldBefore` are the plugins that the desktop window does not run either.
 */
export const holdUnapprovedProviders = Effect.fn("ProviderAccounts.holdUnapproved")(function* (
  stateDir: string,
  selection: ProviderSelectionSource,
  heldBefore: ReadonlyArray<string> = [],
) {
  const readSaved = readAllowedSources(stateDir).pipe(Effect.orElseSucceed(() => []));
  const decide = Effect.gen(function* () {
    const now = yield* readProviderPin(stateDir).pipe(Effect.orElseSucceed(() => undefined));
    if (
      selection.pointer !== undefined &&
      (now === undefined || canonicalizeJson(now) !== canonicalizeJson(selection.pointer))
    )
      return undefined;
    const saved = yield* readSaved;
    const first =
      saved === "absent"
        ? firstApprovals(selection, yield* readProviderSources(stateDir, selection))
        : [];
    const allowed = saved === "absent" ? first : saved;
    const { requests, grants, settled } = yield* review(stateDir, selection, allowed);
    const next = add(settled, grants);
    // Also marks that this version has run, when there is nothing else to save.
    yield* updateAllowed(stateDir, (current) =>
      current !== "absent" && canonicalizeJson(current) === canonicalizeJson(next) ? current : next,
    ).pipe(Effect.catch((error) => Effect.logWarning(error.problem, { cause: error.cause })));
    return requests;
  });
  const decided = yield* holdPluginChangeLock(stateDir, 5_000).pipe(
    Effect.andThen(decide),
    Effect.scoped,
    Effect.catch((error) =>
      Effect.logWarning(error.problem, { cause: error.cause }).pipe(Effect.as(undefined)),
    ),
  );
  let requests: ReadonlyArray<AccountRequest>;
  if (decided) requests = decided;
  else {
    const saved = yield* readSaved;
    requests = yield* asRequests(stateDir, selection, saved === "absent" ? [] : saved);
  }
  const allowed = allowedButStillHeld(
    heldBefore,
    new Set(requests.map(({ pluginId }) => pluginId)),
  );
  if (allowed.size === 0) return requests;
  const others = yield* describePlugins(stateDir, selection, allowed);
  return [...requests, ...others.map((request) => ({ ...request, allowed: true as const }))];
});

/**
 * Adds the accounts that came while these plugins ran to what T3 allowed by itself, so the next
 * start knows them. `sources` are the keys the plugins started with.
 */
export const rememberAccounts = Effect.fn("ProviderAccounts.remember")(function* (
  stateDir: string,
  running: Pick<ProviderSelectionSource, "plugins">,
  sources: ReadonlyMap<string, string>,
) {
  const saved = yield* readAllowedSources(stateDir).pipe(Effect.orElseSucceed(() => []));
  const isRunning = (item: AllowedSource) =>
    item.seen !== undefined && sources.get(item.pluginId) === item.source;
  if (saved === "absent" || !saved.some(isRunning)) return;
  const instances = yield* readAccounts(stateDir, running);
  if (!instances) return;
  const seen = new Map<AllowedSource, ReadonlyArray<string>>();
  for (const item of saved.filter(isRunning)) {
    const ids = yield* reachableAccounts(stateDir, instances, item);
    if (new Set(ids).symmetricDifference(new Set(item.seen)).size > 0) seen.set(item, ids);
  }
  if (seen.size === 0) return;
  const stale = new Map([...seen].map(([item, ids]) => [canonicalizeJson(item), ids]));
  yield* updateAllowed(stateDir, (current) =>
    (current === "absent" ? [] : current).map((item) => {
      const ids = stale.get(canonicalizeJson(item));
      return ids ? { ...item, seen: ids } : item;
    }),
  );
});

/** The questions for the saved selection, for Settings. */
export const pendingAccountRequests = Effect.fn("ProviderAccounts.pending")(function* (
  stateDir: string,
  selection: ProviderSelectionSource,
) {
  const saved = yield* readAllowedSources(stateDir).pipe(Effect.orElseSucceed(() => []));
  const allowed =
    saved === "absent"
      ? firstApprovals(selection, yield* readProviderSources(stateDir, selection))
      : saved;
  return (yield* review(stateDir, selection, allowed)).requests;
});

const allow = (
  stateDir: string,
  requests: ReadonlyArray<AccountRequest>,
  first: ReadonlyArray<AllowedSource> = [],
) =>
  updateAllowed(stateDir, (saved) =>
    add(
      saved === "absent" ? first : saved,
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
  const sources = yield* readProviderSources(stateDir, selection);
  yield* allow(stateDir, [request], firstApprovals(selection, sources));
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
    unused.has(pluginId) && unused.get(pluginId) !== source && !/^(?:former|left):/.test(source);
  const base = (saved: "absent" | ReadonlyArray<AllowedSource>) => {
    // A key without a digest belongs to the copy that is replaced now, and to no later one.
    const allowed =
      saved === "absent"
        ? current
          ? firstApprovals(current, before!)
          : []
        : withLocalDigests(saved, before ?? new Map()).map((item) =>
            isOldLocal(item) && before?.get(item.pluginId)?.key !== after?.get(item.pluginId)?.key
              ? asFormer(item)
              : item,
          );
    if (
      saved !== "absent" &&
      canonicalizeJson(allowed) === canonicalizeJson(saved) &&
      !allowed.some((item) => changed.has(item.pluginId) || isUnused(item))
    )
      return saved;
    const left = [...changed].flatMap((pluginId) => {
      const last = allowed.findLast((item) => item.pluginId === pluginId);
      return last ? [{ pluginId, source: leftSource(bareSource(last)), driverKinds: [] }] : [];
    });
    return [
      ...left,
      ...allowed
        .filter((item) => !changed.has(item.pluginId))
        .map((item) => (isUnused(item) ? asFormer(item) : item)),
    ];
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
    // One that waits already, and that this change is not about, gains nothing by it.
    const waitsAlready = ({ pluginId: id, source }: AccountRequest) => {
      if (pluginId !== undefined || before?.get(id)?.key !== source.key) return false;
      const releaseIn = (selection: ProviderSelectionSource | undefined) =>
        selection?.plugins.find((item) => item.enabled && item.release.pluginId === id)?.release;
      const [old, new_] = [releaseIn(current), releaseIn(next)];
      return old !== undefined && canonicalizeJson(old) === canonicalizeJson(new_);
    };
    const [refused] = mode === "refuse" ? requests.filter((request) => !waitsAlready(request)) : [];
    if (refused) {
      const { title, accounts, source } = refused;
      const names = accounts.length > 0 ? ` (${visibleText(accounts.slice(0, 5).join(", "))})` : "";
      return yield* fail(
        `${visibleText(title)} comes from ${describeSource(source)}. You have not allowed it to use your existing accounts${names}. Nothing was changed. To allow it, run the command again with --allow-accounts. Its code then runs in T3 Code with full access.`,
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
