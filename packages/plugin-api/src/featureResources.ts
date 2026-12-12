import { PluginOperationDeclaration, type PluginOperationJson } from "@t3tools/contracts";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

/** Self-contained helper bytes staged with one immutable, selected feature release. */
export const FeatureResourceDeclaration = Schema.Struct({
  localId: PluginOperationDeclaration.fields.localId,
  kind: Schema.Literal("node-script"),
  path: Schema.String.check(
    Schema.isMaxLength(256),
    Schema.isPattern(/^[a-zA-Z0-9][a-zA-Z0-9._/-]*$/),
    Schema.makeFilter((value) =>
      value
        .split("/")
        .every(
          (segment) =>
            segment !== "" &&
            segment !== "." &&
            segment !== ".." &&
            segment.length <= 255 &&
            !segment.endsWith(".") &&
            !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(segment),
        ),
    ),
  ),
  sha256: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)),
  platforms: Schema.NonEmptyArray(Schema.Literals(["linux", "darwin", "win32"])),
  architectures: Schema.NonEmptyArray(Schema.Literals(["x64", "arm64"])),
  maxInputBytes: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65_536 })),
  /** Independent stdout and stderr limits; stdout must contain one JSON value. */
  maxOutputBytes: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65_536 })),
  timeoutMs: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 30_000 })),
});
export type FeatureResourceDeclaration = typeof FeatureResourceDeclaration.Type;

// UTF-16 preserves every valid identifier, including lone surrogates. Lowercase base32
// avoids filesystem case folding; prefixed, bounded components are legal on Windows.
const encodeIdentifier = (value: string): string => {
  const alphabet = "abcdefghijklmnopqrstuvwxyz234567";
  let encoded = "";
  let buffer = 0;
  let bits = 0;
  for (let index = 0; index < value.length; index += 1) {
    buffer = (buffer << 16) | value.charCodeAt(index);
    bits += 16;
    while (bits >= 5) {
      bits -= 5;
      encoded += alphabet[(buffer >>> bits) & 31];
    }
    buffer &= (1 << bits) - 1;
  }
  if (bits > 0) encoded += alphabet[(buffer << (5 - bits)) & 31];
  const components: string[] = [];
  for (let offset = 0; offset < encoded.length; offset += 200) {
    components.push(`id-${encoded.slice(offset, offset + 200)}`);
  }
  return components.length === 0 ? "id" : components.join("/");
};

export const featureResourceDirectory = (pluginId: string, releaseId: string): string =>
  `plugin/${encodeIdentifier(pluginId)}/release/${encodeIdentifier(releaseId)}`;

/** Reject aliases and file/directory conflicts before staging any declared files. */
export const assertFeatureResourcePaths = (
  resources: ReadonlyArray<FeatureResourceDeclaration>,
): void => {
  const paths: string[] = [];
  for (const resource of resources) {
    const current = resource.path.toLowerCase();
    if (
      paths.some(
        (previous) =>
          current === previous ||
          current.startsWith(`${previous}/`) ||
          previous.startsWith(`${current}/`),
      )
    ) {
      throw new Error("Feature resources must use distinct, non-overlapping portable paths.");
    }
    paths.push(current);
  }
};

export class FeatureResourceError extends Schema.TaggedError<
  FeatureResourceError,
  { readonly brand: unique symbol }
>()("FeatureResourceError", {
  code: Schema.Literals([
    "invalid-input",
    "unavailable",
    "incompatible",
    "integrity",
    "stale",
    "deadline",
    "output-limit",
    "process",
    "invalid-output",
    "internal",
  ]),
}) {}

/** Host-owned, release-bound helper execution; interruption closes the child process scope. */
export class FeatureResources extends Context.Service<
  FeatureResources,
  {
    readonly run: (
      localId: string,
      input: typeof PluginOperationJson.Type,
    ) => Effect.Effect<typeof PluginOperationJson.Type, FeatureResourceError>;
  }
>()("@t3tools/plugin-api/featureResources") {}
