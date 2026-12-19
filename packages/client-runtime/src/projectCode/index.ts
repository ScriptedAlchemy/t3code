import { part, plural } from "gt-i18n";
import {
  WS_METHODS,
  type ProjectCodeIndexInfo,
  type ProjectCodeQueryInput,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import type { Atom } from "effect/reactivity";
import { mSource, msg } from "gt-i18n";
import type { M } from "gt-i18n";
import type { EnvironmentRegistry } from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import {
  EnvironmentRpcUnavailableError,
  getInitialServerConfig,
  requestGuarded,
} from "../rpc/client.ts";
import { createEnvironmentGuardedRpcQueryAtomFamily } from "../state/runtime.ts";

const requireProjectCode = Effect.fn("ProjectCode.requireCapability")(function* () {
  const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
  const config = yield* getInitialServerConfig();
  if (config.environment.capabilities.projectCode !== true) {
    return yield* new EnvironmentRpcUnavailableError({
      environmentId: supervisor.target.environmentId,
      message:
        "Project code queries need the TraceDecay plugin installed and selected on this server.",
    });
  }
});

const execute = Effect.fn("ProjectCode.query")(function* (input: ProjectCodeQueryInput) {
  yield* requireProjectCode();
  return yield* requestGuarded(WS_METHODS.projectCodeQuery, input);
});

export function createProjectCodeAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  return {
    query: createEnvironmentGuardedRpcQueryAtomFamily(runtime, {
      label: "project-code:query",
      tag: WS_METHODS.projectCodeQuery,
      staleTimeMs: 0,
      execute,
    }),
    // Badges read freshness without indexing; a short stale window keeps remounts from
    // asking the plugin again each time a panel reopens.
    freshness: createEnvironmentGuardedRpcQueryAtomFamily(runtime, {
      label: "project-code:freshness",
      tag: WS_METHODS.projectCodeQuery,
      staleTimeMs: 30_000,
      execute,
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
          )} Code queries refresh the index.`,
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
