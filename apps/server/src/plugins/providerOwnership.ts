import {
  ProviderOwnership,
  planProviderOwnership,
  type ProviderPluginSelection,
} from "@t3tools/plugin-api/release";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { BUILT_IN_DRIVERS } from "../provider/builtInDrivers.ts";
import { ProviderPluginError } from "./ProviderPluginError.ts";
import { reservePluginOwnership } from "./pluginOwnership.ts";

const OwnersJson = Schema.fromJsonString(Schema.Array(ProviderOwnership));
const decodeOwners = Schema.decodeEffect(OwnersJson);
const encodeOwners = Schema.encodeEffect(OwnersJson);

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
