import type { AnyProviderDriver } from "@t3tools/provider-core/server/driver";
import type { ServerProviderPlugin } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Layer from "effect/Layer";

import * as ServerConfig from "../config.ts";
import { serveInstalledNode } from "../plugins/installedNodeArtifacts.ts";
import * as ProviderPluginSource from "../plugins/ProviderPluginSource.ts";
import type { PreparedProviderInputs } from "../plugins/providerPreparation.ts";
import { heldAccountReason } from "../plugins/providerAccounts.ts";
import { loadProviderPlugins } from "../plugins/providerPlugins.ts";
import { reserveProviderOwnership } from "../plugins/providerOwnership.ts";
import { restoreProviderSecretFields } from "../settingsSecrets.ts";

import {
  BUILT_IN_DRIVERS,
  BUILT_IN_USAGE_DRIVERS,
  type BuiltInDriversEnv,
  type BuiltInUsageReadersEnv,
} from "./builtInDrivers.ts";

export class ProviderDriverCatalog extends Context.Reference<{
  readonly drivers: ReadonlyArray<AnyProviderDriver<BuiltInDriversEnv>>;
  readonly usageDrivers: ReadonlyArray<
    AnyProviderDriver<BuiltInDriversEnv, BuiltInUsageReadersEnv>
  >;
  readonly preparedInputs?: PreparedProviderInputs;
  readonly providerPlugins?: ReadonlyArray<ServerProviderPlugin>;
  /** Why accounts of a type wait for the user before their plugin may run. */
  readonly heldAccounts?: ReadonlyMap<string, string>;
}>("t3/provider/ProviderDriverCatalog", {
  defaultValue: () => ({ drivers: BUILT_IN_DRIVERS, usageDrivers: BUILT_IN_USAGE_DRIVERS }),
}) {}

export const layer = Layer.unwrap(
  Effect.gen(function* () {
    const { selection, installation, waiting } = yield* ProviderPluginSource.current;
    if (selection) {
      const owners = yield* reserveProviderOwnership(selection);
      restoreProviderSecretFields(owners);
      const { stateDir } = yield* ServerConfig.ServerConfig;
      const presetSource = { stateDir, fs: yield* FileSystem.FileSystem, path: yield* Path.Path };
      return Layer.effect(
        ProviderDriverCatalog,
        Effect.gen(function* () {
          const served = installation?.nodeFiles.size
            ? yield* serveInstalledNode(installation)
            : undefined;
          // Waiting plugins are not served, but they stay in the selection so accounts say why.
          const runtimeSelection = {
            ...selection,
            plugins: selection.plugins.map(
              (plugin) =>
                served?.plugins.find(
                  ({ release }) => release.pluginId === plugin.release.pluginId,
                ) ?? plugin,
            ),
          };
          const catalog = yield* loadProviderPlugins(
            runtimeSelection,
            undefined,
            owners,
            presetSource,
            new Map(
              waiting.map((request) => [request.pluginId, heldAccountReason(request)] as const),
            ),
          );
          // What a loaded artifact declared about its secrets must survive a later cold start.
          yield* reserveProviderOwnership(selection, catalog.owners);
          const active = new Set<string>(catalog.drivers.map(({ driverKind }) => driverKind));
          return {
            ...catalog,
            heldAccounts: new Map(
              waiting.flatMap((request) =>
                request.driverKinds
                  .filter((kind) => !active.has(kind))
                  .map((kind) => [kind, heldAccountReason(request)] as const),
              ),
            ),
          };
        }),
      );
    }
    // A newer host must not adopt an account ID reserved by an absent plugin.
    const owners = yield* reserveProviderOwnership({ format: 1, plugins: [] });
    restoreProviderSecretFields(owners);
    return Layer.succeed(ProviderDriverCatalog, ProviderDriverCatalog.defaultValue());
  }),
);
