import type { ServerSettings, ServerSettingsPatch } from "@t3tools/contracts/settings";
import * as Predicate from "effect/Predicate";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import type { SecretProviderCatalog } from "./SecretProviderCatalog.ts";

export function publicSecretProviderConfigs(
  providers: ServerSettings["secretProviders"],
  catalog: typeof SecretProviderCatalog.Service,
): ServerSettings["secretProviders"] {
  return Object.fromEntries(
    Object.entries(providers).map(([id, entry]) => {
      const { config, ...envelope } = entry;
      const descriptor = catalog.descriptors.find((candidate) => candidate.kind === entry.kind);
      if (!descriptor?.available || !Predicate.isObject(config)) return [id, envelope];
      const visible = Object.fromEntries(
        descriptor.configFields.flatMap((field) => {
          const value = config[field.key];
          return typeof value === "string" && value.length <= field.maxLength
            ? [[field.key, value]]
            : [];
        }),
      );
      return [id, { ...envelope, config: visible }];
    }),
  );
}

/** A client edits only the public portion; omitted opaque fields remain server-owned. */
export function prepareSecretProviderPatch(
  current: ServerSettings,
  patch: ServerSettingsPatch,
  catalog: typeof SecretProviderCatalog.Service,
): ServerSettingsPatch {
  if (patch.secretProviders === undefined) return patch;
  const secretProviders = Object.fromEntries(
    Object.entries(patch.secretProviders).map(([id, entry]) => {
      if (entry === null) return [id, entry];
      const previous = Object.hasOwn(current.secretProviders, id)
        ? current.secretProviders[id as keyof typeof current.secretProviders]
        : undefined;
      if (previous !== undefined && previous.kind !== entry.kind)
        throw new Error("A configured secret provider cannot change its kind.");
      if (entry.config === undefined && previous !== undefined)
        return [
          id,
          { ...entry, ...(previous.config === undefined ? {} : { config: previous.config }) },
        ];
      const definition = catalog.definitions.find(entry.kind);
      const descriptor = catalog.descriptors.find((candidate) => candidate.kind === entry.kind);
      if (definition === undefined || !descriptor?.available || !catalog.isAvailable(entry.kind))
        throw new Error("This secret provider kind is unavailable.");
      if (!Predicate.isObject(entry.config))
        throw new Error("Invalid secret provider configuration.");
      const publicKeys = new Set(descriptor.configFields.map((field) => field.key));
      for (const key of Object.keys(entry.config))
        if (!publicKeys.has(key))
          throw new Error("A secret provider config field is not editable.");
      for (const field of descriptor.configFields) {
        const value = entry.config[field.key];
        if (value === undefined && !field.required) continue;
        if (
          typeof value !== "string" ||
          value.length > field.maxLength ||
          (field.required && value.trim().length === 0)
        )
          throw new Error("Invalid public secret provider configuration.");
      }
      const retained = Predicate.isObject(previous?.config)
        ? Object.fromEntries(
            Object.entries(previous.config).filter(([key]) => !publicKeys.has(key)),
          )
        : {};
      const config = { ...retained, ...entry.config };
      const valid = Result.try(
        // oxlint-disable-next-line t3code/no-inline-schema-compile -- Each loaded provider owns its configuration codec.
        () => Schema.is(definition.configSchema)(config),
      ).pipe(Result.getOrElse(() => false));
      if (!valid) throw new Error("Invalid secret provider configuration.");
      return [id, { ...entry, config }];
    }),
  );
  return { ...patch, secretProviders };
}
