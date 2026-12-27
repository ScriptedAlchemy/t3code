import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  PLUGIN_OPERATION_MAX_DEADLINE_MS,
  type ServerFeaturePlugin,
} from "@t3tools/contracts/plugins";
import type {
  PluginScreenDeclaration,
  PluginScreenParameters,
  PluginScreenView,
} from "@t3tools/contracts/pluginScreens";
import type { ServerConfig } from "@t3tools/contracts/server";
import { defineFeatureScreenOperation } from "@t3tools/plugin-api/feature";
import type { FeatureResult } from "@t3tools/plugin-api/feature-client";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { msg } from "gt-i18n";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { EnvironmentSupervisor } from "../connection/supervisor.ts";
import { type Marked, MarkedText, translatableMessage } from "../errors/translatable.ts";
import { invokeFeatureOperation } from "../rpc/featureOperations.ts";
import {
  createEnvironmentQueryAtomFamily,
  withEnvironmentRpcPermissions,
} from "../state/runtime.ts";

/** A declared screen with the operation that fills it, ready to ask for. */
export interface PluginScreen extends PluginScreenDeclaration {
  readonly scope: "environment" | "project";
  readonly source: {
    readonly pluginId: string;
    readonly releaseId: string;
    readonly hostApiVersion: string;
    /** Part of the request, so a restarted plugin is asked again. */
    readonly generation: string;
    readonly operationVersion: string;
  };
}

/**
 * The settings pages and screens the host can draw for a running plugin, without loading its code.
 * Both are gone while it is off or starting.
 */
export function pluginHostSurface(
  config: Pick<ServerConfig, "featurePlugins"> | null,
  pluginId: string,
): {
  readonly settingsPages: NonNullable<ServerFeaturePlugin["settingsPages"]>;
  readonly screens: ReadonlyArray<PluginScreen>;
} {
  const plugin = config?.featurePlugins?.find((entry) => entry.pluginId === pluginId);
  if (!plugin?.available || plugin.generation === undefined)
    return { settingsPages: [], screens: [] };
  const { releaseId, hostApiVersion, generation } = plugin;
  return {
    settingsPages: plugin.settingsPages ?? [],
    screens: (plugin.screens ?? []).flatMap((screen) => {
      const operation = plugin.operations.find(({ localId }) => localId === screen.operationId);
      return operation === undefined || operation.scope === "thread"
        ? []
        : [
            {
              ...screen,
              scope: operation.scope,
              source: {
                pluginId,
                releaseId,
                hostApiVersion,
                generation,
                operationVersion: operation.version,
              },
            },
          ];
    }),
  };
}

/** Whether a project can be chosen for what the host draws. A link-only screen keeps its opener's. */
export const pluginSurfaceUsesProjects = ({
  settingsPages,
  screens,
}: ReturnType<typeof pluginHostSurface>): boolean =>
  screens.some(({ scope, linkOnly }) => !linkOnly && scope === "project") ||
  settingsPages.some(({ fields }) => fields.some(({ scopes }) => scopes.includes("project")));

export interface PluginScreenQuery {
  readonly screen: Pick<PluginScreen, "localId" | "operationId" | "scope" | "source">;
  readonly projectId: ProjectId | null;
  readonly parameters: PluginScreenParameters;
}

type FailureCode = Extract<FeatureResult<never, never>, { readonly ok: false }>["code"];
const failureText = (code: FailureCode): Marked => {
  switch (code) {
    case "unavailable":
    case "incompatible":
    case "cancelled":
      return msg("This plugin isn't running right now. Try again.");
    case "forbidden":
      return msg("This connection can't read from this plugin.");
    case "invalid-scope":
      return msg("This screen isn't available here.");
    case "deadline":
      return msg("The plugin took too long to answer. Try again.");
    default:
      return msg("The plugin couldn't show this screen.");
  }
};

/** `message` is for the user: the plugin's own when it gave one, which is never translated. */
class PluginScreenError extends Schema.TaggedError<PluginScreenError>()("PluginScreenError", {
  message: Schema.String,
  i18nMessage: Schema.optionalKey(MarkedText),
}) {}

/** Reads one screen. Nothing is cached: each opening and each submit asks the plugin again. */
export function createPluginScreenAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
  createRequestId: () => string,
) {
  return createEnvironmentQueryAtomFamily(runtime, {
    label: "environment-data:plugin-screen",
    staleTimeMs: 0,
    idleTtlMs: 0,
    execute: Effect.fn("PluginScreens.read")(function* ({
      screen,
      projectId,
      parameters,
    }: PluginScreenQuery) {
      const registry = yield* AtomRegistry.AtomRegistry;
      const { environmentId } = (yield* EnvironmentSupervisor).target;
      const { operationVersion, generation, ...identity } = screen.source;
      const result = yield* invokeFeatureOperation(
        identity,
        defineFeatureScreenOperation({
          localId: screen.operationId,
          version: operationVersion,
          scope: screen.scope,
        }),
        { screenId: screen.localId, parameters },
        {
          scope:
            screen.scope === "project"
              ? { type: "project", environmentId, projectId: projectId ?? "" }
              : { type: "environment", environmentId },
          requestId: createRequestId(),
          deadlineMs: PLUGIN_OPERATION_MAX_DEADLINE_MS,
          expectedGeneration: generation,
        },
      ).pipe(withEnvironmentRpcPermissions(runtime, registry));
      if (result.ok) return result.value;
      return yield* new PluginScreenError(
        result.pluginError ?? translatableMessage(failureText(result.code)),
      );
    }),
  });
}

/** What a submit sends: every input of the view, as edited, under the submit's own parameters. */
export const submittedScreenParameters = (
  view: PluginScreenView,
  inputs: PluginScreenParameters,
  fixed: PluginScreenParameters | undefined,
): PluginScreenParameters => ({
  ...Object.fromEntries(
    view.sections.flatMap(({ items }) =>
      items.flatMap((item) => ("id" in item ? [[item.id, inputs[item.id] ?? item.value]] : [])),
    ),
  ),
  ...fixed,
});
