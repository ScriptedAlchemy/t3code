import type { ProviderOptionSelection } from "@t3tools/contracts/model";
import { pluginModelRoleId, type ServerFeaturePlugin } from "@t3tools/contracts/plugins";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ServerSettingsPatch, type PluginModelRoleSeat } from "@t3tools/contracts/settings";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import { PSTACK_PLUGIN_ID } from "./providerContract.ts";

const decodeChoices = Schema.decodeUnknownEffect(ServerSettingsPatch);

function parseSeat(raw: string): PluginModelRoleSeat | undefined {
  const [target = "", ...tokens] = raw.trim().split(/\s+/);
  if (target === "inherit-parent" || target === "auto") return { kind: "inherit" };
  const slash = target.indexOf("/");
  if (slash <= 0 || slash === target.length - 1) return undefined;
  const instance = target.slice(0, slash);
  const options: ProviderOptionSelection[] = [];
  for (const token of tokens) {
    const equal = token.indexOf("=");
    if (equal <= 0 || equal === token.length - 1) return undefined;
    const value = token.slice(equal + 1);
    options.push({
      id: token.slice(0, equal),
      value: value === "true" ? true : value === "false" ? false : value,
    });
  }
  return {
    kind: "model",
    selection: {
      instanceId: ProviderInstanceId.make(
        ServerSettings.retiredInstanceSuccessor(instance) ?? instance,
      ),
      model: target.slice(slash + 1),
      ...(options.length === 0 ? {} : { options }),
    },
  };
}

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
    function* (catalog: ReadonlyArray<ServerFeaturePlugin>) {
      if (complete) return;
      const roles = catalog.find(
        (entry) => entry.pluginId === PSTACK_PLUGIN_ID && entry.available,
      )?.modelRoles;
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
      const choices: Record<string, ReadonlyArray<PluginModelRoleSeat>> = {};
      const preferences: string[] = [];
      for (const [index, raw] of text.split(/\r?\n/).entries()) {
        const hash = raw.indexOf("#");
        const line = hash < 0 ? raw : raw.slice(0, hash);
        const comment = hash < 0 ? "" : raw.slice(hash + 1).trim();
        if (
          comment &&
          comment !== "pstack model choices for this T3 environment." &&
          comment !== "Pools pick one model per task. Panels run every listed seat."
        ) {
          preferences.push(comment);
        }
        const colon = line.indexOf(":");
        if (colon <= 0) continue;
        const localId = line
          .slice(0, colon)
          .trim()
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, "-");
        if (!declared.has(localId)) continue;
        const id = pluginModelRoleId(PSTACK_PLUGIN_ID, localId);
        const values = line
          .slice(colon + 1)
          .split(",")
          .filter((value) => value.trim() !== "");
        if (values.length === 0) {
          delete choices[id];
          continue;
        }
        const seats = values.map(parseSeat);
        if (seats.some((seat) => seat === undefined)) {
          yield* Effect.logWarning("Could not import malformed pstack model choices", {
            line: index + 1,
          });
          return;
        }
        choices[id] = seats.filter((seat) => seat !== undefined);
      }
      const patch = yield* decodeChoices({
        setPluginModelRoles: choices,
        setPluginModelPreferences: { [PSTACK_PLUGIN_ID]: preferences.join("\n") },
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
