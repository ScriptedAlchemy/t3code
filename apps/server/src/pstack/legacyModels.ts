import { pluginModelRoleId, type ServerFeaturePlugin } from "@t3tools/contracts/plugins";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ServerSettingsPatch, PluginModelRoleSeat } from "@t3tools/contracts/settings";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import { PSTACK_PLUGIN_ID } from "./providerContract.ts";

import { parseLegacyModels } from "./legacyPackV1.ts";
import type { PstackFeatureBinding } from "./PstackFeatureHost.ts";

const isInvalidLine = Schema.is(
  Schema.Struct({ invalidLine: Schema.Int.check(Schema.isGreaterThan(0)) }),
);
const decodeImport = Schema.decodeUnknownEffect(
  Schema.Struct({
    choices: Schema.Record(Schema.String, Schema.NonEmptyArray(PluginModelRoleSeat)),
    preferences: Schema.String,
  }),
);
const decodeChoices = Schema.decodeUnknownEffect(ServerSettingsPatch);

export const makeLegacyModelsImport = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const settings = yield* ServerSettings.ServerSettingsService;
  const modelsPath = path.join(stateDir, "pstack", "models.md");
  const markerPath = path.join(stateDir, "pstack", ".t3-models-imported");
  const lock = yield* Semaphore.make(1);
  let complete = false;

  return Effect.fn("PstackPack.importLegacyModels")(
    function* (
      runtime: PstackFeatureBinding["runtime"],
      catalog: ReadonlyArray<ServerFeaturePlugin>,
    ) {
      if (complete) return;
      const plugin = catalog.find(
        (entry) => entry.pluginId === PSTACK_PLUGIN_ID && entry.available,
      );
      if (!plugin) return;
      const roles = plugin.modelRoles;
      if (roles === undefined || roles.length === 0) return;
      if (yield* fs.exists(markerPath)) {
        complete = true;
        return;
      }
      const text = yield* fs.readFileString(modelsPath).pipe(
        Effect.catchIf(
          (error) => error.reason._tag === "NotFound",
          () => Effect.undefined,
        ),
      );
      if (text === undefined) {
        complete = true;
        return;
      }
      const declared = new Set(roles.map(({ localId }) => localId));
      const parsed =
        plugin.releaseId === "pstack-0.16.0-t3code.1"
          ? parseLegacyModels(text, declared)
          : runtime.parseLegacyModels?.(plugin, text);
      if (!parsed) return;
      if (isInvalidLine(parsed)) {
        yield* Effect.logWarning("Could not import malformed pstack model choices", {
          line: parsed.invalidLine,
        });
        return;
      }
      const { choices: imported, preferences } = yield* decodeImport(parsed);
      const choices: Record<string, ReadonlyArray<PluginModelRoleSeat>> = {};
      for (const [localId, seats] of Object.entries(imported)) {
        if (!declared.has(localId)) return;
        choices[pluginModelRoleId(PSTACK_PLUGIN_ID, localId)] = seats.map((seat) => {
          if (seat.kind !== "model") return seat;
          const successor = ServerSettings.retiredInstanceSuccessor(seat.selection.instanceId);
          return successor
            ? {
                ...seat,
                selection: { ...seat.selection, instanceId: ProviderInstanceId.make(successor) },
              }
            : seat;
        });
      }
      const patch = yield* decodeChoices({
        setPluginModelRoles: choices,
        setPluginModelPreferences: { [PSTACK_PLUGIN_ID]: preferences },
      });
      yield* Effect.uninterruptible(
        settings
          .updateSettings(patch, { preserveSavedPluginModelChoices: true })
          .pipe(Effect.andThen(fs.writeFileString(markerPath, "1\n"))),
      );
      complete = true;
    },
    lock.withPermits(1),
    Effect.catchCause(() => Effect.logWarning("Could not import legacy pstack model choices")),
  );
});
