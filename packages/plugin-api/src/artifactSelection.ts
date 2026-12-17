import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { canonicalArtifactJson, PluginArtifactLock } from "./artifacts.ts";
import { decodeFeaturePluginSelection } from "./featureRelease.ts";
import { decodeProviderPluginSelection } from "./release.ts";
import { decodeSecretProviderPluginSelection } from "./secretProviderRelease.ts";
import { decodeUiPluginSelection } from "./uiMetadata.ts";

const SelectionJson = Schema.String.check(Schema.isMaxLength(2_097_152));
const SelectionEnvironment = Schema.Struct({
  T3CODE_PROVIDER_PLUGINS: Schema.optionalKey(SelectionJson),
  T3CODE_FEATURE_PLUGINS: Schema.optionalKey(SelectionJson),
  T3CODE_UI_PLUGINS: Schema.optionalKey(SelectionJson),
  T3CODE_SECRET_PROVIDER_PLUGINS: Schema.optionalKey(SelectionJson),
});
export type SelectionEnvironment = typeof SelectionEnvironment.Type;

const ArtifactSelection = Schema.Struct({
  format: Schema.Literal(1),
  lockSha256: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)),
  environment: SelectionEnvironment,
});
const decodeSelectionJson = Schema.decodeUnknownSync(Schema.fromJsonString(ArtifactSelection));
const decodeLock = Schema.decodeUnknownSync(PluginArtifactLock);
const decodeLockJson = Schema.decodeUnknownSync(Schema.fromJsonString(PluginArtifactLock));

const decoders = {
  T3CODE_PROVIDER_PLUGINS: decodeProviderPluginSelection,
  T3CODE_FEATURE_PLUGINS: decodeFeaturePluginSelection,
  T3CODE_UI_PLUGINS: decodeUiPluginSelection,
  T3CODE_SECRET_PROVIDER_PLUGINS: decodeSecretProviderPluginSelection,
} as const;

export class PluginArtifactSelectionError extends Schema.TaggedError<
  PluginArtifactSelectionError,
  { readonly brand: unique symbol }
>()("PluginArtifactSelectionError", { cause: Schema.Defect() }) {
  override get message(): string {
    return "The packaged plugin selection does not match its verified artifact lock.";
  }
}
const isSelectionError = Schema.is(PluginArtifactSelectionError);

export function selectPluginEnvironment(
  environment: Readonly<Record<string, string | undefined>>,
): SelectionEnvironment {
  return Object.fromEntries(
    Object.entries(decoders).flatMap(([key, decode]) => {
      const configured = environment[key];
      if (configured === undefined) return [];
      return [
        [key, configured.trim() ? canonicalArtifactJson(decode(JSON.parse(configured))) : ""],
      ];
    }),
  );
}

export function selectedPluginReleases(environment: SelectionEnvironment) {
  return Object.entries(decoders).flatMap(([key, decode]) => {
    const configured = environment[key as keyof SelectionEnvironment]?.trim();
    return configured
      ? decode(JSON.parse(configured)).plugins.flatMap(({ enabled, release }) =>
          enabled ? [release] : [],
        )
      : [];
  });
}

/** An explicit empty selection disables packaged defaults just like an explicit nonempty one. */
export function resolvePluginEnvironment(
  defaults: SelectionEnvironment,
  environment: Readonly<Record<string, string | undefined>>,
): Readonly<Record<string, string | undefined>> {
  const resolved = { ...environment };
  for (const [key, value] of Object.entries(defaults))
    if (environment[key] === undefined) resolved[key] = value;
  return resolved;
}

const digestJson = Effect.fn("PluginArtifactSelection.digest")(function* (value: unknown) {
  const crypto = yield* Digest.Digest;
  return Hex.encode(
    yield* crypto.digest(Digest.sha256, new TextEncoder().encode(canonicalArtifactJson(value))),
  );
});

const validate = Effect.fn("PluginArtifactSelection.validate")(function* (
  environment: SelectionEnvironment,
  lock: PluginArtifactLock,
) {
  for (const release of selectedPluginReleases(environment)) {
    const digest = yield* digestJson(release);
    if (
      !lock.plugins.some(
        (entry) =>
          entry.pluginId === release.pluginId &&
          entry.releaseId === release.releaseId &&
          entry.descriptorSha256 === digest,
      )
    ) {
      return yield* new PluginArtifactSelectionError({
        cause: new Error("A selected release is absent from the packaged artifact lock."),
      });
    }
  }
});

export const prepareArtifactSelection = Effect.fn("PluginArtifactSelection.prepare")(
  function* (environment: Readonly<Record<string, string | undefined>>, input: unknown) {
    const { selection, lock } = yield* Effect.try({
      try: () => ({ selection: selectPluginEnvironment(environment), lock: decodeLock(input) }),
      catch: (cause) => new PluginArtifactSelectionError({ cause }),
    });
    yield* validate(selection, lock);
    return { format: 1 as const, lockSha256: yield* digestJson(lock), environment: selection };
  },
  Effect.mapError((cause) =>
    isSelectionError(cause) ? cause : new PluginArtifactSelectionError({ cause }),
  ),
);

export const readArtifactSelection = Effect.fn("PluginArtifactSelection.read")(
  function* (root: string) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const selectionPath = path.join(root, "selection.json");
    const stat = yield* fs.stat(selectionPath).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.undefined,
      ),
    );
    // Older packages and ordinary distributions have no persisted plugin selection.
    if (stat === undefined) return {} satisfies SelectionEnvironment;
    if (stat.type !== "File" || stat.size > 8_388_608n)
      return yield* new PluginArtifactSelectionError({
        cause: new Error("Invalid selection file."),
      });
    const selectionText = yield* fs.readFileString(selectionPath);
    const lockText = yield* fs.readFileString(path.join(root, "lock.json"));
    const { selection, lock } = yield* Effect.try({
      try: () => ({
        selection: decodeSelectionJson(selectionText, { onExcessProperty: "error" }),
        lock: decodeLockJson(lockText, { onExcessProperty: "error" }),
      }),
      catch: (cause) => new PluginArtifactSelectionError({ cause }),
    });
    if ((yield* digestJson(lock)) !== selection.lockSha256)
      return yield* new PluginArtifactSelectionError({
        cause: new Error("Artifact lock changed."),
      });
    const normalized = yield* Effect.try({
      try: () => selectPluginEnvironment(selection.environment),
      catch: (cause) => new PluginArtifactSelectionError({ cause }),
    });
    yield* validate(normalized, lock);
    return normalized;
  },
  Effect.mapError((cause) =>
    isSelectionError(cause) ? cause : new PluginArtifactSelectionError({ cause }),
  ),
);
