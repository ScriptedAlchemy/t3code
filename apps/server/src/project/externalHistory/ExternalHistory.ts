import {
  ExternalHistoryError,
  type ExternalHistoryRequest,
  type ExternalHistoryResponse,
  type ExternalHistorySource,
} from "@t3tools/contracts/externalHistory";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import {
  type ProviderNativeHistory,
  ProviderNativeHistoryError,
} from "@t3tools/provider-core/server/nativeHistory";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as Semaphore from "effect/Semaphore";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import { resolveOpenCodeDataDirs } from "@t3tools/provider-opencode/server/usage";

import * as ServerConfig from "../../config.ts";
import * as ServerSettings from "../../serverSettings.ts";
import { ProviderDriverCatalog } from "../../provider/ProviderDriverCatalog.ts";
import { providerHistoryProfiles } from "../providerHistoryProfiles.ts";
import * as ProviderInstanceRegistry from "../../provider/ProviderInstanceRegistry.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import { hostTracingContext } from "../../plugins/FeatureServiceBindings.ts";
import { FeatureRuntime } from "../../plugins/FeatureRuntime.ts";
import { makeLocalHistory, scopedTranscripts } from "./LocalHistory.ts";
import { makeHistorySupport } from "./historySupport.ts";
import { makeClaudeHistoryStore, makePiHistoryStore } from "./JsonlHistoryStore.ts";
import { makeOpenCodeHistoryStore } from "./OpenCodeHistoryStore.ts";
import type { LocalHistoryStore } from "./LocalHistoryStore.ts";

export class ExternalHistory extends Context.Service<
  ExternalHistory,
  {
    readonly query: (
      input: ExternalHistoryRequest,
    ) => Effect.Effect<ExternalHistoryResponse, ExternalHistoryError>;
  }
>()("t3/project/externalHistory/ExternalHistory") {}

const LABEL_SEPARATOR = " · ";
const encodeFingerprint = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const encodeIdentity = Schema.encodeSync(
  Schema.fromJsonString(
    Schema.Struct({
      driverKind: Schema.String,
      continuationKey: Schema.String,
    }),
  ),
);

type Source = { readonly info: ExternalHistorySource } & (
  | { readonly _tag: "native"; readonly native: ProviderNativeHistory; readonly readers: number }
  | { readonly _tag: "local"; readonly store: LocalHistoryStore }
  | { readonly _tag: "unavailable" }
);

// A signed-out or older instance must not hide a shared home that another enabled instance
// can read. Retry only availability/capability failures, never evidence or cursor mismatches.
function alternateNativeReader(
  first: ProviderNativeHistory,
  second: ProviderNativeHistory,
): ProviderNativeHistory {
  const fallback = <A>(
    primary: Effect.Effect<A, ProviderNativeHistoryError>,
    secondary: () => Effect.Effect<A, ProviderNativeHistoryError>,
  ) =>
    primary.pipe(
      Effect.catchIf(
        (error) => error.reason === "unavailable" || error.reason === "unsupported",
        () => secondary(),
      ),
    );
  return {
    list: (input) => fallback(first.list(input), () => second.list(input)),
    items: (input) => fallback(first.items(input), () => second.items(input)),
    readSource: (input) => fallback(first.readSource(input), () => second.readSource(input)),
  };
}

/** Local labels end in the store's path, which tells one home from another. Numbers do that here. */
function withoutPaths(response: Extract<ExternalHistoryResponse, { operation: "sources" }>) {
  const seen = new Map<string, number>();
  return {
    ...response,
    sources: response.sources.map((source) => {
      if (source.kind !== "local_transcript") return source;
      const name = source.label.split(LABEL_SEPARATOR, 1)[0]!;
      const count = (seen.get(name) ?? 0) + 1;
      seen.set(name, count);
      return { ...source, label: count === 1 ? name : `${name} ${count}` };
    }),
  };
}

const make = Effect.gen(function* () {
  const features = yield* FeatureRuntime;
  const registry = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
  const { preparedInputs } = yield* ProviderDriverCatalog;
  const settings = yield* ServerSettings.ServerSettingsService;
  const config = yield* ServerConfig.ServerConfig;
  const crypto = yield* Digest.Digest;
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;
  const local = yield* makeLocalHistory;
  const projection = yield* ProjectionStore.ProjectionStoreV2;
  const home = yield* HostProcess.HomeDirectory;
  const environment = yield* HostProcess.Environment;
  const catalogLock = yield* Semaphore.make(1);
  const excludedRoots = Effect.forEach(
    [config.baseDir, config.stateDir, path.join(home, ".t3"), path.join(home, "Downloads")],
    (dir) => fs.realPath(dir).pipe(Effect.orElseSucceed(() => path.resolve(dir))),
  );
  const inside = (root: string, parent: string) => {
    const relative = path.relative(parent, root);
    return (
      relative === "" ||
      (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative))
    );
  };
  const supportTable = makeHistorySupport({
    claudeAgent: makeClaudeHistoryStore,
    pi: makePiHistoryStore,
    opencode: makeOpenCodeHistoryStore,
    openCodeRoots: Effect.fn("ExternalHistory.openCodeRoots")(function* (env) {
      const roots: string[] = [];
      const excluded = yield* excludedRoots;
      for (const root of yield* resolveOpenCodeDataDirs(env)) {
        const canonical = yield* fs.realPath(root).pipe(Effect.option);
        if (Option.isNone(canonical) || excluded.some((parent) => inside(canonical.value, parent)))
          continue;
        const dir = canonical.value;
        const names = yield* fs.readDirectory(dir).pipe(Effect.orElseSucceed(() => [] as string[]));
        const databases = names.filter((name) => /^opencode(?:-[a-zA-Z0-9_-]+)?\.db$/.test(name));
        roots.push(...(databases.length ? databases.map((name) => path.join(dir, name)) : [dir]));
      }
      return roots;
    }),
  });
  let localCatalog = new Map<string, Source>();
  let fingerprint: string | undefined;
  const digest = (text: string) =>
    crypto.digest(Digest.sha256, new TextEncoder().encode(text)).pipe(
      Effect.map(Hex.encode),
      Effect.mapError((cause) => new ExternalHistoryError({ reason: "unavailable", cause })),
    );

  const sources = Effect.fn("ExternalHistory.sources")(function* (refresh: boolean) {
    const value = yield* settings.getSettings.pipe(
      Effect.mapError((cause) => new ExternalHistoryError({ reason: "unavailable", cause })),
    );
    if (!value.externalHistory.enabled) {
      localCatalog = new Map();
      fingerprint = undefined;
      return { enabled: false, sources: [] as Array<Source> };
    }
    const result = new Map<string, Source>();
    for (const instance of yield* registry.listInstances) {
      if (supportTable[instance.driverKind]?.kind !== "native" || !instance.nativeHistory) continue;
      const id = `codex:${yield* digest(encodeIdentity(instance.continuationIdentity))}`;
      const existing = result.get(id);
      if (!instance.enabled && existing) continue;
      if (existing?._tag === "native" && existing.readers < 3) {
        result.set(id, {
          ...existing,
          native: alternateNativeReader(existing.native, instance.nativeHistory),
          readers: existing.readers + 1,
        });
      } else if (existing === undefined || existing._tag === "unavailable")
        result.set(id, {
          ...(instance.enabled
            ? { _tag: "native" as const, native: instance.nativeHistory, readers: 1 }
            : { _tag: "unavailable" as const }),
          info: {
            id,
            label: instance.displayName ?? "Codex",
            kind: "codex",
            provider: ProviderDriverKind.make("codex"),
            capabilities: { cwdFilter: true, archived: true },
            status: instance.enabled ? "ready" : "unavailable",
            ...(!instance.enabled
              ? { message: "Enable this Codex provider to read its history." }
              : {}),
          },
        });
    }
    const accounts = providerHistoryProfiles(value.providerInstances, preparedInputs);
    const nextFingerprint = encodeFingerprint([
      value.externalHistory,
      value.providerInstances,
      accounts.map(({ instanceId, fingerprint }) => [instanceId, fingerprint]),
    ]);
    if (refresh || fingerprint !== nextFingerprint) {
      const next = new Map<string, Source>();
      const excluded = yield* excludedRoots;
      const seen = new Set<string>();
      for (const [driver, support] of Object.entries(supportTable)) {
        if (support.kind !== "local") continue;
        const profiles = [
          {
            config: undefined,
            environment: undefined,
          },
          ...accounts.flatMap(({ config }) => (config.driver === driver ? [config] : [])),
        ];
        for (const profile of profiles) {
          const env = yield* mergeProviderInstanceEnvironment(
            profile.environment,
            environment,
          ).pipe(Effect.provideService(HostProcess.HomeDirectory, home));
          const roots = yield* support
            .roots({
              config: profile.config,
              environment: env,
            })
            .pipe(
              Effect.provideService(FileSystem.FileSystem, fs),
              Effect.provideService(Path.Path, path),
              Effect.provideService(HostProcess.HomeDirectory, home),
            );
          for (const root of roots) {
            const canonical = yield* fs.realPath(root).pipe(Effect.option);
            if (Option.isNone(canonical) || excluded.some((dir) => inside(canonical.value, dir)))
              continue;
            const stat = yield* fs.stat(canonical.value).pipe(Effect.option);
            if (Option.isNone(stat)) continue;
            const identity = `${driver}:${stat.value.dev}:${Option.map(stat.value.ino, String).pipe(Option.getOrElse(() => canonical.value))}`;
            if (seen.has(identity)) continue;
            seen.add(identity);
            const id = `local:${driver}:${yield* digest(canonical.value)}`;
            const existing = localCatalog.get(id);
            if (existing?._tag === "local") {
              next.set(id, existing);
              continue;
            }
            const opened = yield* support
              .open(canonical.value, local.cache)
              .pipe(
                Effect.provideService(FileSystem.FileSystem, fs),
                Effect.provideService(Path.Path, path),
                Effect.result,
              );
            if (opened._tag === "Failure" && opened.failure.reason === "missing") continue;
            const info: ExternalHistorySource = {
              id,
              label: `${support.label}${LABEL_SEPARATOR}${canonical.value}`,
              kind: "local_transcript",
              provider: ProviderDriverKind.make(driver),
              capabilities: { cwdFilter: true, archived: false },
              status:
                opened._tag === "Success"
                  ? "ready"
                  : opened.failure.reason === "unsupported"
                    ? "unsupported_format"
                    : "unavailable",
              ...(opened._tag === "Failure" ? { message: opened.failure.message } : {}),
            };
            next.set(
              id,
              opened._tag === "Success"
                ? { _tag: "local", info, store: opened.success }
                : { _tag: "unavailable", info },
            );
          }
        }
      }
      localCatalog = next;
      fingerprint = nextFingerprint;
    }
    for (const [id, source] of localCatalog) result.set(id, source);
    return { enabled: true, sources: [...result.values()] };
  }, catalogLock.withPermit);

  const answer = Effect.fn("ExternalHistory.answer")(function* (
    input: ExternalHistoryRequest,
  ): Effect.fn.Return<ExternalHistoryResponse, ExternalHistoryError> {
    const plugin = features.historySearch?.();
    if (!plugin) {
      if (input.operation === "sources")
        return { operation: "sources", enabled: false, sources: [], unsupported: [] };
      return yield* new ExternalHistoryError({ reason: "disabled" });
    }
    let current = yield* sources(input.operation === "sources");
    const requestedId =
      input.operation === "read"
        ? input.ref.sourceId
        : input.operation === "search"
          ? input.sourceId
          : undefined;
    if (
      current.enabled &&
      requestedId &&
      !current.sources.some((source) => source.info.id === requestedId)
    )
      current = yield* sources(true);
    if (input.operation === "sources")
      return {
        operation: "sources",
        enabled: current.enabled,
        sources: current.sources
          .map(({ info }) => info)
          .filter((info) => input.catalogVersion === 2 || info.kind !== "local_transcript"),
        unsupported: Object.entries(supportTable).flatMap(([provider, support]) =>
          support.kind === "unsupported"
            ? [
                {
                  provider: ProviderDriverKind.make(provider),
                  label: support.label,
                  reason: support.reason,
                },
              ]
            : [],
        ),
      };
    if (!current.enabled) return yield* new ExternalHistoryError({ reason: "disabled" });
    const source = current.sources.find(
      (entry) =>
        entry.info.id === (input.operation === "read" ? input.ref.sourceId : input.sourceId),
    );
    if (!source) return yield* new ExternalHistoryError({ reason: "missing" });
    if (source._tag === "unavailable")
      return yield* new ExternalHistoryError({
        reason: source.info.status === "unsupported_format" ? "unsupported" : "unavailable",
      });
    if (
      input.operation === "search" &&
      ((input.filterCwd && !source.info.capabilities.cwdFilter) ||
        (input.includeArchived && !source.info.capabilities.archived))
    )
      return yield* new ExternalHistoryError({ reason: "unsupported" });
    if (input.operation === "search") {
      // Keep the reader bound to this request, including late calls from a retained callback.
      let open = true;
      const active = () => open && features.historySearch?.() === plugin;
      const run = Effect.gen(function* () {
        if (source._tag === "local") {
          const { store } = source;
          const driver = source.info.provider;
          if (!driver) return yield* new ExternalHistoryError({ reason: "unavailable" });
          const transcripts = yield* scopedTranscripts(
            store,
            input,
            (ids) =>
              projection
                .findOwnedNativeThreadIds(driver, ids)
                .pipe(
                  Effect.mapError(
                    (cause) => new ExternalHistoryError({ reason: "unavailable", cause }),
                  ),
                ),
            active,
          );
          return yield* plugin.local(input, transcripts);
        }
        return yield* plugin.native(input, {
          list: Effect.fn("ExternalHistory.list")(function* (archived, cursor) {
            if (!active() || (archived && !input.includeArchived))
              return yield* new ProviderNativeHistoryError({
                operation: "list",
                reason: "unavailable",
              });
            const page = yield* source.native.list({
              cwd: config.cwd,
              archived,
              limit: 1,
              ...(input.filterCwd === undefined ? {} : { filterCwd: input.filterCwd }),
              ...(cursor === null ? {} : { cursor }),
            });
            return {
              ...page,
              threads: page.threads.filter((thread) => thread.originator !== "T3 Code"),
            };
          }),
          items: Effect.fn("ExternalHistory.items")(function* (nativeThreadId, cursor) {
            if (!active())
              return yield* new ProviderNativeHistoryError({
                operation: "items",
                reason: "unavailable",
              });
            const page = yield* source.native.items({
              cwd: config.cwd,
              nativeThreadId,
              query: input.query,
              limit: 20,
              maxCharsPerItem: 2000,
              ...(cursor === null ? {} : { cursor }),
            });
            if (page.thread.originator === "T3 Code")
              return yield* new ProviderNativeHistoryError({
                operation: "items",
                reason: "missing",
              });
            return page;
          }),
        });
      });
      return yield* run.pipe(
        Effect.updateContext<never, never>(hostTracingContext),
        Effect.ensuring(
          Effect.sync(() => {
            open = false;
          }),
        ),
        Effect.mapError((cause) => new ExternalHistoryError({ reason: cause.reason, cause })),
      );
    }
    if (source._tag === "local") {
      const driver = source.info.provider;
      const id = source.store.nativeSessionId?.({
        key: input.ref.threadId,
        version: "",
        updatedAt: 0,
      });
      if (driver && id !== undefined) {
        const owned = yield* projection
          .findOwnedNativeThreadIds(driver, [id])
          .pipe(
            Effect.mapError((cause) => new ExternalHistoryError({ reason: "unavailable", cause })),
          );
        if (owned.has(id)) return yield* new ExternalHistoryError({ reason: "missing" });
      }
      return yield* local.read(source.store, input);
    }
    const result = yield* source.native
      .readSource({
        cwd: config.cwd,
        nativeThreadId: input.ref.threadId,
        readCursor: input.ref.readCursor,
        digest: input.ref.digest,
        ...(input.textOffset === undefined ? {} : { textOffset: input.textOffset }),
        ...(input.maxChars === undefined ? {} : { maxChars: input.maxChars }),
      })
      .pipe(Effect.mapError((cause) => new ExternalHistoryError({ reason: cause.reason, cause })));
    if (result.thread.originator === "T3 Code")
      return yield* new ExternalHistoryError({ reason: "missing" });
    return {
      operation: "read",
      ref: input.ref,
      threadTitle: result.thread.title,
      role: result.item.role,
      text: result.item.text,
      textOffset: result.item.textOffset,
      totalChars: result.item.totalChars,
      nextTextOffset: result.nextTextOffset,
    };
  });
  const query = Effect.fn("ExternalHistory.query")(function* (input: ExternalHistoryRequest) {
    const changes = yield* settings.subscribeChanges;
    const turnedOff = changes.pipe(
      Stream.filter((next) => !next.externalHistory.enabled),
      Stream.runHead,
      Effect.flatMap(
        Option.match({
          onNone: () => Effect.never,
          onSome: () => Effect.fail(new ExternalHistoryError({ reason: "disabled" })),
        }),
      ),
    );
    // Turning the permission off also stops discovery and reads, even if it is back on by the end.
    const response = yield* Effect.raceFirst(answer(input), turnedOff);
    if (response.operation === "sources" && !response.enabled) return response;
    // Reading takes a while, and the user can turn the permission off in the meantime.
    const { externalHistory } = yield* settings.getSettings.pipe(
      Effect.mapError((cause) => new ExternalHistoryError({ reason: "unavailable", cause })),
    );
    if (!externalHistory.enabled) return yield* new ExternalHistoryError({ reason: "disabled" });
    return response;
  }, Effect.scoped);
  features.bindHistory?.((input) =>
    query(input).pipe(
      Effect.map((response) =>
        response.operation === "sources" ? withoutPaths(response) : response,
      ),
      // The cause can name the user's files.
      Effect.mapError(({ reason }) => ({ reason })),
    ),
  );
  return { query };
});

export const layer = Layer.effect(ExternalHistory, make);
