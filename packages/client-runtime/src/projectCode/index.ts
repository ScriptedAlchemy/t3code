import { part, plural } from "gt-i18n";
import type {
  ProjectCodeError,
  ProjectCodeIndexInfo,
  ProjectCodePluginFailure,
  ProjectCodeQueryInput,
  ProjectFileHistoryInput,
} from "@t3tools/contracts/projectCode";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Effect from "effect/Effect";
import type * as Atom from "effect/reactivity/Atom";
import { mSource, msg } from "gt-i18n";
import type { M } from "gt-i18n";
import type { EnvironmentRegistry } from "../connection/registry.ts";
import { type Marked, translatableError, translatableMessage } from "../errors/translatable.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import {
  EnvironmentRpcUnavailableError,
  getInitialServerConfig,
  requestGuarded,
} from "../rpc/client.ts";
import { createEnvironmentGuardedRpcQueryAtomFamily } from "../state/runtime.ts";

const isAnalysisFailure = (
  error: unknown,
): error is Extract<ProjectCodeError, { readonly _tag: "analysis-failed" }> =>
  typeof error === "object" &&
  error !== null &&
  "_tag" in error &&
  error._tag === "analysis-failed";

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

const pluginFailureMessage = (id: string, failure: ProjectCodePluginFailure): Marked => {
  const plugin = id === "tracedecay/workspace" ? "TraceDecay" : id;
  switch (failure) {
    case "timed-out":
      return msg`Code search with ${{ plugin }} took too long. Try a narrower search.`;
    case "too-large":
      return msg`Code search with ${{ plugin }} found too much to return at once. Try a narrower search.`;
    case "not-installed":
      return msg`Code search needs ${{ plugin }}. Install it on this server, turn on “Code search in drafts and threads” for it in Settings → Plugins on web or desktop, then restart the server.`;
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

/** Wire failures are tagged data, which every view shows as a generic error. */
export function projectCodeFailure<E>(error: E | ProjectCodeError) {
  if (!isAnalysisFailure(error)) return error;
  if (error.settingsProblem)
    return Object.assign(new Error(error.settingsProblem), {
      pluginFailure: "unavailable" as const,
    });
  return error.plugin
    ? Object.assign(
        translatableError(pluginFailureMessage(error.plugin.id, error.plugin.failure)),
        { pluginFailure: error.plugin.failure },
      )
    : error;
}

/** Whether no plugin serves code queries on this server, so the user has to install one. */
export const needsCodePlugin = (failure: unknown): boolean =>
  failure instanceof Error &&
  "pluginFailure" in failure &&
  failure.pluginFailure === "not-installed";

const queryProjectCode = Effect.fn("ProjectCode.request")(function* (input: ProjectCodeQueryInput) {
  yield* requireProjectCode();
  return yield* requestGuarded(WS_METHODS.projectCodeQuery, input).pipe(
    Effect.mapError(projectCodeFailure),
  );
});

export function createProjectCodeAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  return {
    query: createEnvironmentGuardedRpcQueryAtomFamily(runtime, {
      label: "project-code:query",
      tag: WS_METHODS.projectCodeQuery,
      staleTimeMs: 0,
      execute: queryProjectCode,
    }),
    // Badges read freshness without indexing; a short stale window keeps remounts from
    // asking the plugin again each time a panel reopens.
    freshness: createEnvironmentGuardedRpcQueryAtomFamily(runtime, {
      label: "project-code:freshness",
      tag: WS_METHODS.projectCodeQuery,
      staleTimeMs: 30_000,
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

/**
 * The plain-text badge every client shows for an index. Stale names the commit the index was
 * built at when HEAD has moved since, otherwise how many files changed under it.
 */
export function projectCodeIndexBadge(
  index: ProjectCodeIndexInfo | undefined,
  resolve: M = mSource,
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
          )} The next code query refreshes the index.`,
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
