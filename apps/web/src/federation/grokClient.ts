import {
  initializeProviderClients,
  providerClients,
} from "@t3tools/client-runtime/provider-clients";
import type {
  ProviderClientDefinition,
  ProviderSettingsSchema,
} from "@t3tools/provider-core/client";
import * as Schema from "effect/Schema";
import { loadRemoteModule } from "./host";

const IconFill = Schema.Struct({ light: Schema.String, dark: Schema.String });
const isGrokClient = Schema.is(
  Schema.Struct({
    driverKind: Schema.Literal("cursor"),
    label: Schema.NonEmptyString,
    settingsSchema: Schema.declare<ProviderSettingsSchema>(
      (value): value is ProviderSettingsSchema =>
        Schema.isSchema(value) &&
        "fields" in value &&
        typeof value.fields === "object" &&
        value.fields !== null &&
        !Array.isArray(value.fields) &&
        Object.values(value.fields).every(Schema.isSchema),
    ),
    modelFamilies: Schema.optional(Schema.Array(Schema.String)),
    acpRegistryAgentIds: Schema.optional(Schema.Array(Schema.String)),
    hasDefaultInstance: Schema.optional(Schema.Boolean),
    featured: Schema.optional(Schema.Boolean),
    badgeLabel: Schema.optional(Schema.String),
    environmentFields: Schema.optional(
      Schema.Array(
        Schema.Struct({
          name: Schema.String,
          label: Schema.String,
          description: Schema.optional(Schema.String),
          placeholder: Schema.optional(Schema.String),
          sensitive: Schema.optional(Schema.Boolean),
        }),
      ),
    ),
    icon: Schema.optional(
      Schema.Struct({
        viewBox: Schema.String,
        fill: IconFill,
        paths: Schema.Array(
          Schema.Struct({
            d: Schema.String,
            fillRule: Schema.optional(Schema.Literals(["evenodd", "nonzero"])),
            fill: Schema.optional(IconFill),
            gradient: Schema.optional(
              Schema.Struct({
                x1: Schema.Number,
                y1: Schema.Number,
                x2: Schema.Number,
                y2: Schema.Number,
                stops: Schema.Array(Schema.Struct({ offset: Schema.Number, color: Schema.String })),
              }),
            ),
          }),
        ),
      }),
    ),
  }),
);

export async function initializeFederatedGrokClient(entry: string) {
  const definitions = providerClients.definitions;
  let replacement: ProviderClientDefinition | undefined;
  try {
    const remote = await loadRemoteModule<{ readonly cursorClient: ProviderClientDefinition }>({
      entry,
      expose: "./provider",
    });
    const definition = remote?.cursorClient;
    if (!isGrokClient(definition) || definition.label.trim() === "") {
      throw new Error("The Grok remote did not export a valid cursorClient definition.");
    }
    replacement = definition;
  } catch (error) {
    console.error("Federated Grok client is unavailable; continuing without Grok.", error);
  }

  // A timed-out load may finish later, but only this awaited startup path publishes the catalog.
  initializeProviderClients(
    definitions.flatMap((definition) =>
      definition.driverKind === "cursor" ? (replacement ? [replacement] : []) : [definition],
    ),
  );
}
