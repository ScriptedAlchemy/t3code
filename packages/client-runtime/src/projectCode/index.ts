import { part, plural } from "gt-i18n";
import {
  WS_METHODS,
  type EnvironmentId,
  type ProjectCodeIndexInfo,
  type ProjectCodeIndexTarget,
  type ProjectCodePluginFailure,
  type ProjectCodeQueryInput,
  type ProjectFileHistoryInput,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { AsyncResult, Atom, type AtomRegistry } from "effect/reactivity";
import { mSource, msg } from "gt-i18n";
import type { M } from "gt-i18n";
import type { EnvironmentRegistry } from "../connection/registry.ts";
import { type Marked, translatableError, translatableMessage } from "../errors/translatable.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import {
  EnvironmentRpcUnavailableError,
  getInitialServerConfig,
  requestGuarded,
  subscribe,
} from "../rpc/client.ts";
import {
  createEnvironmentGuardedRpcQueryAtomFamily,
  createEnvironmentSubscriptionAtomFamily,
} from "../state/runtime.ts";

const requireProjectCode = Effect.fn("ProjectCode.requireCapability")(function* () {
  const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
  const config = yield* getInitialServerConfig();
  if (config.environment.capabilities.projectCode !== true) {
    return yield* new EnvironmentRpcUnavailableError({
      environmentId: supervisor.target.environmentId,
      ...translatableMessage(msg("Code search is not available on this server.")),
    });
  }
});

const pluginFailureMessage = (plugin: string, failure: ProjectCodePluginFailure): Marked => {
  switch (failure) {
    case "timed-out":
      return msg`Code search with ${{ plugin }} took too long. Try a narrower search.`;
    case "too-large":
      return msg`Code search with ${{ plugin }} found too much to return at once. Try a narrower search.`;
    case "not-installed":
      return msg`This server is set to search code with ${{ plugin }}, which is not installed.`;
    case "not-running":
      return msg`This server is set to search code with ${{ plugin }}, which is not running. It may be disabled.`;
    case "no-code-query":
      return msg`This server is set to search code with ${{ plugin }}, which does not support code search.`;
    case "thread-unavailable":
      return msg`Code search with ${{ plugin }} cannot read this thread. It may be archived.`;
    case "plugin-error":
      return msg`Code search with ${{ plugin }} failed.`;
  }
};

const queryProjectCode = Effect.fn("ProjectCode.request")(function* (input: ProjectCodeQueryInput) {
  yield* requireProjectCode();
  return yield* requestGuarded(WS_METHODS.projectCodeQuery, input).pipe(
    // Wire failures are tagged data, which every view shows as a generic error.
    Effect.mapError((error) => {
      if (error._tag !== "analysis-failed") return error;
      if (error.settingsProblem)
        return Object.assign(new Error(error.settingsProblem), { pluginFailure: "unavailable" });
      return error.plugin
        ? Object.assign(
            translatableError(pluginFailureMessage(error.plugin.id, error.plugin.failure)),
            { pluginFailure: error.plugin.failure },
          )
        : error;
    }),
  );
});

export function createProjectCodeAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  // An atom drops a value equal to its last one, and the same signal can arrive twice running.
  let received = 0;
  const indexEvents = createEnvironmentSubscriptionAtomFamily(runtime, {
    label: "project-code:index-events",
    idleTtlMs: 0,
    subscribe: (input: ProjectCodeIndexTarget) =>
      Stream.unwrap(
        getInitialServerConfig().pipe(
          Effect.map((config) =>
            config.environment.capabilities.projectCodeIndexEvents === true
              ? subscribe(WS_METHODS.projectCodeSubscribeIndex, input)
              : Stream.never,
          ),
        ),
      ).pipe(Stream.map((event) => ({ ...event, received: ++received }))),
  });
  const refreshTrigger = ({
    environmentId,
    input,
  }: {
    readonly environmentId: EnvironmentId;
    readonly input: ProjectCodeQueryInput;
  }) =>
    indexEvents({
      environmentId,
      input: {
        projectId: input.projectId,
        ...(input.threadId === undefined ? {} : { threadId: input.threadId }),
      },
    });
  // Queries start builds, so only a real publication or a failure re-runs one; the re-read signal
  // a settle removal or a stopped build sends would otherwise start the build it just ended.
  // Per registry, as `refreshOnSignalWhileRead` keeps its own bookkeeping.
  const queryRefreshTrigger = (target: {
    readonly environmentId: EnvironmentId;
    readonly input: ProjectCodeQueryInput;
  }) => {
    const signal = refreshTrigger(target);
    const lastSignificant = new WeakMap<AtomRegistry.AtomRegistry, number>();
    return Atom.transform(signal, (get) => {
      const event = AsyncResult.getOrElse(get(signal), () => null);
      if (event !== null && (event.outcome !== "published" || event.generation !== null)) {
        lastSignificant.set(get.registry, event.received);
      }
      return lastSignificant.get(get.registry) ?? 0;
    });
  };
  return {
    query: createEnvironmentGuardedRpcQueryAtomFamily(runtime, {
      label: "project-code:query",
      tag: WS_METHODS.projectCodeQuery,
      staleTimeMs: 0,
      refreshTrigger: queryRefreshTrigger,
      execute: queryProjectCode,
    }),
    // Badges read freshness without indexing; a short stale window keeps remounts from
    // starting a worker each time a panel reopens.
    freshness: createEnvironmentGuardedRpcQueryAtomFamily(runtime, {
      label: "project-code:freshness",
      tag: WS_METHODS.projectCodeQuery,
      staleTimeMs: 30_000,
      refreshTrigger,
      execute: queryProjectCode,
    }),
    fileHistory: createEnvironmentGuardedRpcQueryAtomFamily(runtime, {
      label: "project-code:file-history",
      tag: WS_METHODS.projectCodeFileHistory,
      staleTimeMs: 0,
      execute: (input: ProjectFileHistoryInput) =>
        requestGuarded(WS_METHODS.projectCodeFileHistory, input),
    }),
  };
}

export type ProjectCodeIndexBadge = {
  readonly label: string;
  readonly tone: "ok" | "warn" | "muted";
  readonly detail: string;
};

const REFRESH_DETAIL = {
  building: msg("A newer index is being built."),
  failed: msg("The last refresh failed, so this index is still answering."),
} as const;

const FIRST_INDEX_BADGE: Record<"building" | "failed", ProjectCodeIndexBadge> = {
  building: {
    label: msg("Indexing"),
    tone: "muted",
    detail: msg("Building the first index for this checkout."),
  },
  failed: {
    label: msg("Index failed"),
    tone: "warn",
    detail: msg(
      "Building the first index for this checkout failed. The next code query tries again.",
    ),
  },
};

/**
 * The plain-text badge every client shows for an index. Stale names the commit the index was
 * built at when HEAD has moved since, otherwise how many files changed under it.
 */
export function projectCodeIndexBadge(
  index: ProjectCodeIndexInfo | undefined,
  resolve: M = mSource,
): ProjectCodeIndexBadge {
  const badge = describeIndexState(index, resolve);
  if (index?.refresh === undefined) return badge;
  if (index.state === "unindexed") {
    const first = FIRST_INDEX_BADGE[index.refresh];
    return { ...first, label: resolve(first.label), detail: resolve(first.detail) };
  }
  return { ...badge, detail: `${badge.detail} ${resolve(REFRESH_DETAIL[index.refresh])}` };
}

function describeIndexState(
  index: ProjectCodeIndexInfo | undefined,
  resolve: M,
): ProjectCodeIndexBadge {
  if (index === undefined) {
    return {
      label: resolve(msg("Unavailable")),
      tone: "muted",
      detail: resolve(msg("This server does not report index freshness.")),
    };
  }
  const indexedAt = index.indexedCommit === null ? null : index.indexedCommit.slice(0, 7);
  switch (index.state) {
    case "ready":
      return {
        label: resolve(msg("Ready")),
        tone: "ok",
        detail:
          indexedAt === null
            ? resolve(
                msg`Index generation ${{
                  generation: index.generation,
                }} matches the checkout.`,
              )
            : resolve(
                msg`Index generation ${{
                  generation: index.generation,
                }} matches the checkout at ${{
                  commit: indexedAt,
                }}.`,
              ),
      };
    case "partial":
      return {
        label: resolve(msg("Partial")),
        tone: "warn",
        detail: resolve(
          msg("Some files are not indexed or references are unresolved. Results may be missing."),
        ),
      };
    case "stale": {
      const moved =
        indexedAt !== null && index.headCommit !== null && index.headCommit !== index.indexedCommit;
      return {
        label: moved
          ? resolve(
              msg`Stale @${{
                commit: indexedAt,
              }}`,
            )
          : resolve(msg("Stale")),
        tone: "warn",
        detail: resolve(
          msg`${plural(
            {
              count: index.changedFiles,
            },
            {
              one: part`${{
                count: index.changedFiles,
              }} file has changed since indexing.`,
              other: part`${{
                count: index.changedFiles,
              }} files have changed since indexing.`,
            },
          )} Code queries refresh the index, and so do agent turns while automatic indexing is on.`,
        ),
      };
    }
    case "indexing":
      return {
        label: resolve(msg("Indexing")),
        tone: "muted",
        detail: resolve(msg("Another code query is indexing this checkout.")),
      };
    case "unindexed":
      return {
        label: resolve(msg("Not indexed")),
        tone: "muted",
        detail: resolve(
          msg("This checkout has not been indexed yet. The first code query indexes it."),
        ),
      };
  }
}
