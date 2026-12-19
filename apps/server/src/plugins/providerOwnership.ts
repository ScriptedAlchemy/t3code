import {
  ProviderOwnership,
  planProviderOwnership,
  type ProviderPluginSelection,
} from "@t3tools/plugin-api/release";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { BUILT_IN_DRIVERS } from "../provider/builtInDrivers.ts";
import { ProviderPluginError } from "./ProviderPluginError.ts";
import { reservePluginOwnership } from "./pluginOwnership.ts";

const OwnersJson = Schema.fromJsonString(Schema.Array(ProviderOwnership));
const decodeOwners = Schema.decodeEffect(OwnersJson);
const encodeOwners = Schema.encodeEffect(OwnersJson);

const readOwnersFile = Effect.fn("ProviderPlugins.readOwnersFile")(function* (filePath: string) {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.readFileString(filePath).pipe(
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound",
      () => Effect.succeed("[]"),
    ),
    Effect.mapError((cause) => new ProviderPluginError({ stage: "ownership", cause })),
  );
});

const decodeRetainedOwners = (contents: string) =>
  decodeOwners(contents).pipe(
    Effect.mapError((cause) => new ProviderPluginError({ stage: "ownership", cause })),
  );

const planOwnership = (
  selection: ProviderPluginSelection,
  owners: ReadonlyArray<ProviderOwnership>,
) =>
  Effect.try({
    try: () =>
      planProviderOwnership(
        selection,
        owners,
        BUILT_IN_DRIVERS.map((driver) => driver.driverKind),
      ),
    catch: (cause) => new ProviderPluginError({ stage: "ownership", cause }),
  });

export const validateProviderOwnership = Effect.fn("ProviderPlugins.validateOwnership")(function* (
  stateDir: string,
  selection: ProviderPluginSelection,
) {
  const path = yield* Path.Path;
  const retained = yield* readOwnersFile(path.join(stateDir, "provider-plugin-owners.json")).pipe(
    Effect.flatMap(decodeRetainedOwners),
  );
  yield* planOwnership(selection, retained);
});

export const reserveProviderOwnership = Effect.fn("ProviderPlugins.reserveOwnership")(function* (
  selection: ProviderPluginSelection,
  /** Owners a loaded artifact just described; they replace what the ledger retained. */
  declaredOwners?: ReadonlyArray<ProviderOwnership>,
) {
  return yield* reservePluginOwnership({
    fileName: "provider-plugin-owners.json",
    decode: decodeOwners,
    encode: encodeOwners,
    plan: (retained) =>
      planProviderOwnership(
        selection,
        declaredOwners ?? retained,
        BUILT_IN_DRIVERS.map((driver) => driver.driverKind),
      ),
  }).pipe(Effect.mapError((cause) => new ProviderPluginError({ stage: "ownership", cause })));
});
