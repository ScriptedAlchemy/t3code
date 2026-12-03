import { SecretProviderKind, SecretProviderPresentation } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

import { BUILT_IN_PROVIDER_PLUGIN_ID, ProviderPluginRelease } from "./release.ts";

export const SECRET_PROVIDER_PLUGIN_API_VERSION = "1";

export const SecretProviderOwnership = Schema.Struct({
  pluginId: ProviderPluginRelease.fields.pluginId,
  localId: ProviderPluginRelease.fields.releaseId.check(
    Schema.isPattern(/^[a-zA-Z][a-zA-Z0-9._-]*$/),
  ),
  kind: SecretProviderKind,
});
export type SecretProviderOwnership = typeof SecretProviderOwnership.Type;

export const SecretProviderPluginRelease = Schema.Struct({
  format: Schema.Literal(1),
  pluginId: ProviderPluginRelease.fields.pluginId,
  releaseId: ProviderPluginRelease.fields.releaseId,
  hostApiVersion: ProviderPluginRelease.fields.hostApiVersion,
  effectVersion: ProviderPluginRelease.fields.effectVersion,
  providers: Schema.NonEmptyArray(
    Schema.Struct({
      ...SecretProviderPresentation.fields,
      localId: SecretProviderOwnership.fields.localId,
    }),
  ).check(Schema.isMaxLength(32)),
  artifacts: Schema.Struct({ node: ProviderPluginRelease.fields.artifacts.fields.node }),
});
export type SecretProviderPluginRelease = typeof SecretProviderPluginRelease.Type;

export const SecretProviderPluginSelection = Schema.Struct({
  format: Schema.Literal(1),
  plugins: Schema.Array(
    Schema.Struct({ enabled: Schema.Boolean, release: SecretProviderPluginRelease }),
  ).check(Schema.isMaxLength(32)),
});
export type SecretProviderPluginSelection = typeof SecretProviderPluginSelection.Type;

const decodeSelection = Schema.decodeUnknownSync(SecretProviderPluginSelection);

export function decodeSecretProviderPluginSelection(input: unknown): SecretProviderPluginSelection {
  const selection = decodeSelection(input);
  if (selection.plugins.reduce((count, { release }) => count + release.providers.length, 0) > 127)
    throw new Error("Too many selected secret providers.");
  const plugins = new Set<string>();
  for (const { release } of selection.plugins) {
    if (plugins.has(release.pluginId)) throw new Error("A secret plugin is selected twice.");
    plugins.add(release.pluginId);
    for (const provider of release.providers) {
      const capabilities = provider.capabilities ?? [];
      if (new Set(capabilities).size !== capabilities.length)
        throw new Error("A secret provider declares a capability twice.");
      const fields = new Set<string>();
      for (const { key } of provider.configFields) {
        if (fields.has(key))
          throw new Error("A secret provider has an invalid public configuration field.");
        fields.add(key);
      }
    }
  }
  return selection;
}

export function planSecretProviderOwnership(
  selection: SecretProviderPluginSelection,
  retained: ReadonlyArray<SecretProviderOwnership>,
  builtInKinds: ReadonlyArray<SecretProviderKind>,
): ReadonlyArray<SecretProviderOwnership> {
  const kinds = new Map<SecretProviderKind, SecretProviderOwnership>();
  const owners = new Map<string, SecretProviderOwnership>();
  const register = (owner: SecretProviderOwnership) => {
    const key = JSON.stringify([owner.pluginId, owner.localId]);
    const previousOwner = owners.get(key);
    const previousKind = kinds.get(owner.kind);
    if (previousOwner !== undefined && previousOwner.kind !== owner.kind)
      throw new Error("A secret provider cannot change its owned kind.");
    if (
      previousKind !== undefined &&
      (previousKind.pluginId !== owner.pluginId || previousKind.localId !== owner.localId)
    )
      throw new Error("A secret provider kind is already owned.");
    const saved = previousOwner ?? Object.freeze({ ...owner });
    owners.set(key, saved);
    kinds.set(owner.kind, saved);
  };
  const builtInIds = new Set(builtInKinds);
  for (const kind of builtInIds)
    register({ pluginId: BUILT_IN_PROVIDER_PLUGIN_ID, localId: kind, kind });
  const retainedKeys = new Set<string>();
  for (const owner of retained) {
    const key = JSON.stringify([owner.pluginId, owner.localId]);
    if (retainedKeys.has(key)) throw new Error("A retained secret provider owner is duplicated.");
    retainedKeys.add(key);
    register(owner);
  }
  for (const { release } of selection.plugins) {
    const localIds = new Set<string>();
    const selectedKinds = new Set<string>();
    for (const { localId, kind } of release.providers) {
      if (localIds.has(localId) || selectedKinds.has(kind))
        throw new Error("A release declares a secret provider twice.");
      localIds.add(localId);
      selectedKinds.add(kind);
      if (
        release.pluginId === BUILT_IN_PROVIDER_PLUGIN_ID &&
        (!builtInIds.has(kind) || localId !== kind)
      )
        throw new Error(
          "The built-in secret provider namespace is reserved for existing host drivers.",
        );
      register({ pluginId: release.pluginId, localId, kind });
    }
  }
  return Object.freeze([...owners.values()]);
}
