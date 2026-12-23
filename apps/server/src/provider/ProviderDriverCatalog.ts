import type { AnyProviderDriver } from "@t3tools/provider-core/server/driver";
import type { ServerProviderPlugin } from "@t3tools/contracts";
import { readProviderPin } from "@t3tools/plugin-api/installation";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Layer from "effect/Layer";

import * as ServerConfig from "../config.ts";
import { serveInstalledNode } from "../plugins/installedNodeArtifacts.ts";
import * as ProviderPluginSource from "../plugins/ProviderPluginSource.ts";
import type { PreparedProviderInputs } from "../plugins/providerPreparation.ts";
import { heldAccountReason, holdUnapprovedProviders } from "../plugins/providerAccounts.ts";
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
    const { selection, installation } = yield* ProviderPluginSource.current;
    if (selection) {
      const owners = yield* reserveProviderOwnership(selection);
      restoreProviderSecretFields(owners);
      const { stateDir, providerActivation } = yield* ServerConfig.ServerConfig;
      const pointer = yield* providerActivation === undefined
        ? readProviderPin(stateDir).pipe(Effect.orElseSucceed(() => "unreadable" as const))
        : Effect.succeed(providerActivation);
      // The launch environment and the app's own packaged plugins are not the user's installs.
      const requests =
        installation === undefined || pointer === "none"
          ? []
          : yield* holdUnapprovedProviders(stateDir, {
              pointer: pointer === "unreadable" ? undefined : pointer,
              plugins: selection.plugins,
            });
      for (const { pluginId, source } of requests) {
        yield* Effect.logWarning("Provider plugin waits for permission to use saved accounts", {
          pluginId,
          source: source.key,
        });
      }
      const presetSource = { stateDir, fs: yield* FileSystem.FileSystem, path: yield* Path.Path };
      return Layer.effect(
        ProviderDriverCatalog,
        Effect.gen(function* () {
          const runtimeSelection = installation?.nodeFiles.size
            ? yield* serveInstalledNode(installation)
            : selection;
          const catalog = yield* loadProviderPlugins(
            runtimeSelection,
            undefined,
            owners,
            presetSource,
            new Set(requests.map(({ pluginId }) => pluginId)),
          );
          // What a loaded artifact declared about its secrets must survive a later cold start.
          yield* reserveProviderOwnership(selection, catalog.owners);
          const active = new Set<string>(catalog.drivers.map(({ driverKind }) => driverKind));
          return {
            ...catalog,
            heldAccounts: new Map(
              requests.flatMap((request) =>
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
